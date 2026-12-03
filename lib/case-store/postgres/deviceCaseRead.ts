import { type Kysely, type Selectable, sql } from "kysely";
import type { CaseIndicesTable, CasesTable, Database } from "../sql/database";
import type { DeviceCaseDatabase } from "../store";

/** Give all parts of a list read, including each relation walk and sort,
 * the same authenticated view of the records the device has before sync. */
export async function withSubmittedDeviceCases(
	db: Kysely<Database>,
	appId: string,
	projectId: string,
	patch: DeviceCaseDatabase,
): Promise<Kysely<Database>> {
	// The case table lives in public on a local database and in the runtime
	// schema after production privilege convergence. Resolve before shadowing.
	const table = await db
		.selectNoFrom(
			sql<string>`(SELECT n.nspname FROM pg_class AS c
				JOIN pg_namespace AS n ON n.oid = c.relnamespace
				WHERE c.oid = to_regclass('cases'))`.as("schema"),
		)
		.executeTakeFirstOrThrow();
	const physical = sql.table(`${table.schema}.cases`);
	const rows = patch.rows.map((row) => ({
		...row,
		project_id: projectId,
		index_history_complete: true,
		cleared_index_identifiers: [],
		legacy_time_tags: row.legacy_time_tags ?? {},
	}));
	const patchedIds = rows.map((row) => row.case_id);
	const suppressedIds = [
		...patchedIds,
		...(patch.unsyncedReceivedCaseIds ?? []),
	];
	const receivedAliases = Object.fromEntries(
		rows.flatMap(({ case_id, deviceReceivedCaseId }) =>
			deviceReceivedCaseId === undefined
				? []
				: [[case_id, deviceReceivedCaseId]],
		),
	);
	const scoped = db
		.withRecursive(
			"cases",
			() => sql<Selectable<CasesTable>>`(
			SELECT base.* FROM ${physical} AS base
			WHERE base.app_id = ${appId} AND base.project_id = ${projectId}
				AND base.case_id <> ALL(${suppressedIds}::text[])
			UNION ALL
			SELECT local.* FROM jsonb_populate_recordset(NULL::${physical}, ${JSON.stringify(rows)}::jsonb) AS local
			WHERE local.app_id = ${appId} AND local.project_id = ${projectId}
				AND NOT EXISTS (
					SELECT 1 FROM public.parked_case_values AS held
					WHERE held.case_id = (${JSON.stringify(receivedAliases)}::jsonb ->> local.case_id)
						AND held.dismissed_at IS NULL
				)
		)`,
		)
		.with(
			"case_indices",
			() => sql<Selectable<CaseIndicesTable>>`(
			SELECT base.* FROM public.case_indices AS base
			JOIN cases AS source ON source.case_id = base.case_id
			WHERE base.case_id <> ALL(${patchedIds}::text[])
			UNION ALL
			SELECT local.* FROM jsonb_populate_recordset(
				NULL::public.case_indices, ${JSON.stringify(patch.indices)}::jsonb
			) AS local
			WHERE local.case_id = ANY(${patchedIds}::text[])
		)`,
		);
	// The CTEs expose the same columns under the names the read compiler uses.
	return scoped as unknown as Kysely<Database>;
}
