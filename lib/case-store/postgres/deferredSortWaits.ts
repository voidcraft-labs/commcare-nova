import { randomUUID } from "node:crypto";
import { type Kysely, sql } from "kysely";
import type { Database, ExpressionCompileContext } from "../sql";
import type { CaseRowWithCalculated, QueryArgs } from "../store";
import { compileOrderCalculation } from "./sortKeys";

type Projection = NonNullable<QueryArgs["calculated"]>[number];

const BATCH_SIZE = 100;
const WAIT_FLAGS = "nova.list_filter_waits";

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
	// An evaluated blank returns empty text and a captured failure is final.
	// Only a skipped or replaced comparison still needs its value.
	// Keep one set per affected case. Several failed waits on one row
	// should neither rescan nor copy all previous failures for each field.
	const invalid = new Map<string, Set<string>>();
	const limited = new Map<string, Set<string>>();
	for (const row of rows) {
		if (row.invalidWaits) invalid.set(row.case_id, new Set(row.invalidWaits));
		if (row.replayLimits) limited.set(row.case_id, new Set(row.replayLimits));
	}
	const needsValue = (row: CaseRowWithCalculated, uuid: string) =>
		row.calculated[uuid] == null &&
		!invalid.get(row.case_id)?.has(uuid) &&
		!limited.get(row.case_id)?.has(uuid);
	if (!waits.some(({ uuid }) => rows.some((row) => needsValue(row, uuid))))
		return rows;
	const page = rows.map((row) => ({
		...row,
		calculated: { ...row.calculated },
	}));
	for (const { uuid, expression } of waits) {
		const needed = page.filter((row) => needsValue(row, uuid));
		if (!needed.length) continue;
		// One character per listed case. Keep the first failure even if
		// another nested predicate also marks the outer case.
		const status = sql<string>`substr(current_setting(${WAIT_FLAGS}), wait_page.slot + 1, 1)`;
		const mark = (reason: "W" | "R") => sql<string>`set_config(${WAIT_FLAGS},
			overlay(current_setting(${WAIT_FLAGS}) placing coalesce(nullif(${status}, '0'), ${reason}::text)
				from wait_page.slot + 1 for 1), true)`;
		const value = compileOrderCalculation(expression, {
			...context,
			nextSortDraw: () => `${randomUUID()}:`,
			deferredWait: {
				mark: mark("W"),
				markLimit: mark("R"),
				failed: sql<boolean>`${status} <> '0'`,
			},
		});
		// A single tile group can contain more cases than a whole flat page.
		for (let start = 0; start < needed.length; start += BATCH_SIZE) {
			const batch = needed.slice(start, start + BATCH_SIZE);
			const ids = batch.map((row) => row.case_id);
			const slots = sql<{ id: string; slot: number }>`(
				select id, ordinal::int - 1 as slot
				from unnest(${ids}::text[]) with ordinality as listed(id, ordinal)
			)`.as("wait_page");
			await sql`select set_config(${WAIT_FLAGS},
				${"0".repeat(batch.length)}, true)`.execute(context.db);
			const result = await statement
				.selectFrom("cases as c")
				.innerJoin(slots, "wait_page.id", "c.case_id")
				.where("c.app_id", "=", context.appId)
				.where("c.project_id", "=", context.projectId)
				.select("c.case_id")
				.select(sql<string>`coalesce(${value}, '')`.as("value"))
				.orderBy("wait_page.slot")
				.execute();
			// Read only after every value has been evaluated. No SELECT-list
			// evaluation order or physical scan order is required.
			const {
				rows: [state],
			} = await sql<{ flags: string }>`
				select current_setting(${WAIT_FLAGS}) as flags`.execute(context.db);
			if (state.flags.length !== batch.length || result.length !== batch.length)
				throw new Error("The deferred filter batch did not match its page.");
			for (const [slot, row] of batch.entries()) {
				if (result[slot].case_id !== row.case_id)
					throw new Error("A listed case disappeared from its snapshot.");
				const failed = state.flags[slot] !== "0";
				row.calculated[uuid] = failed ? null : result[slot].value;
				if (failed) {
					const flags = state.flags[slot] === "R" ? limited : invalid;
					const failures = flags.get(row.case_id) ?? new Set<string>();
					failures.add(uuid);
					flags.set(row.case_id, failures);
				}
			}
		}
	}
	await sql`select set_config(${WAIT_FLAGS}, '', true)`.execute(context.db);
	for (const row of page) {
		const failures = invalid.get(row.case_id);
		if (failures) row.invalidWaits = [...failures];
		const limits = limited.get(row.case_id);
		if (limits) row.replayLimits = [...limits];
	}
	return page;
}
