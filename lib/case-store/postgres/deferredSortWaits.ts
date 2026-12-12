import { randomUUID } from "node:crypto";
import { type Kysely, sql } from "kysely";
import {
	compileDeferredWaitFilterValue,
	type Database,
	type ExpressionCompileContext,
} from "../sql";
import { SLEEP_NEGATIVE } from "../sql/sleepWait";
import type { CaseRowWithCalculated, QueryArgs } from "../store";

type Projection = NonNullable<QueryArgs["calculated"]>[number];

export function isDeferredWait(column: Projection): column is Extract<
	Projection,
	{ deviceText: true }
> & {
	deferredWait: true;
} {
	return "deferredWait" in column && column.deferredWait === true;
}

/**
 * AsyncEntity.getNormalizedField can reach a wait the comparison skipped.
 * Keep the quick filter on the exact page the worker sees. Only those
 * authorized IDs and only their missing fields are read again, over the same
 * transaction snapshot, device overlay and expression scope. Replaying the
 * list predicate or order could choose a different page.
 */
export async function withDeferredFilterValues(
	rows: CaseRowWithCalculated[],
	calculated: QueryArgs["calculated"],
	statement: Kysely<Database>,
	context: ExpressionCompileContext,
): Promise<CaseRowWithCalculated[]> {
	const waits = calculated?.filter(isDeferredWait);
	if (!waits?.length || !rows.length) return rows;
	// The sort returns an empty string for a blank. Only a skipped comparison
	// returns NULL, or no column at all when Sort by replaced the list order.
	const missing = waits.filter(({ uuid }) =>
		rows.some((row) => row.calculated[uuid] == null),
	);
	if (!missing.length) return rows;
	const page = rows.map((row) => ({
		...row,
		calculated: { ...row.calculated },
	}));
	await sql`savepoint list_filter_wait`.execute(context.db);
	for (const { uuid, expression } of missing) {
		// A failed batch may need smaller reads. Give each printed draw a
		// fresh seed for this page so retrying a cell never changes its value.
		const value = compileDeferredWaitFilterValue(expression, {
			...context,
			nextSortDraw: () => `${randomUUID()}:`,
		});
		const record = (row: (typeof page)[number], text: string | null) => {
			row.calculated[uuid] = text;
			if (text === null) row.invalidWaits = [...(row.invalidWaits ?? []), uuid];
		};
		const fill = async (batch: typeof page): Promise<void> => {
			try {
				const result = await statement
					.selectFrom("cases as c")
					.where("c.app_id", "=", context.appId)
					.where("c.project_id", "=", context.projectId)
					.where(
						"c.case_id",
						"in",
						batch.map((row) => row.case_id),
					)
					.select("c.case_id")
					.select(value.as("value"))
					.execute();
				const values = new Map(result.map((row) => [row.case_id, row.value]));
				for (const row of batch) {
					const text = values.get(row.case_id);
					if (text === undefined)
						throw new Error("A listed case disappeared from its snapshot.");
					record(row, text);
				}
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!("code" in error) ||
					error.code !== "22P02" ||
					!error.message.endsWith(`"${SLEEP_NEGATIVE}"`)
				)
					throw error;
				// Isolate the cells with negative nested waits. The filter fails
				// only if a term must read one of them to decide the match.
				await sql`rollback to savepoint list_filter_wait`.execute(context.db);
				if (batch.length === 1) {
					record(batch[0], null);
					return;
				}
				const half = Math.floor(batch.length / 2);
				await fill(batch.slice(0, half));
				await fill(batch.slice(half));
			}
		};
		const needed = page.filter((row) => row.calculated[uuid] == null);
		// A single tile group can contain more cases than a whole flat page.
		for (let start = 0; start < needed.length; start += 100)
			await fill(needed.slice(start, start + 100));
	}
	await sql`release savepoint list_filter_wait`.execute(context.db);
	return page;
}
