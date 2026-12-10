import { type Kysely, type Selectable, sql } from "kysely";
import type { CaseIndicesTable, CasesTable, Database } from "../sql/database";
import type { CaseRow, DeviceCaseDatabase } from "../store";

export type DeviceCaseReadMetadata = Pick<
	CaseRow,
	| "deviceLocalOpenedOn"
	| "deviceInvalidOpenedOn"
	| "deviceLocalModifiedOn"
	| "deviceReceivedCaseId"
	| "deviceDiffersFromRestore"
	| "deviceEmptyExternalId"
	| "deviceEmptyLocationId"
>;

/** Only readers over the submitted-device CTE have virtual restore metadata. */
const submittedCaseReads = new WeakSet<Kysely<Database>>();

export function readsSubmittedDeviceCases(db: Kysely<Database>): boolean {
	return submittedCaseReads.has(db);
}

/** Give all parts of a list read, including each relation walk and sort,
 * the same authenticated view of the records the device has before sync. */
export async function withSubmittedDeviceCases(
	db: Kysely<Database>,
	appId: string,
	projectId: string,
	patch: DeviceCaseDatabase,
): Promise<Kysely<Database>> {
	// Resolve the active tables before shadowing them. Cases may be in the
	// runtime schema and App Test gives all three tables its own namespace.
	const relations = ["cases", "case_indices", "parked_case_values"] as const;
	const namespaces = await sql<{
		name: (typeof relations)[number];
		schema: string;
	}>`
		SELECT relation.name, n.nspname AS schema
		FROM unnest(${relations}::text[]) AS relation(name)
		JOIN pg_class AS c ON c.oid = to_regclass(relation.name)
		JOIN pg_namespace AS n ON n.oid = c.relnamespace
	`.execute(db);
	const physicalTable = (name: (typeof relations)[number]) => {
		const match = namespaces.rows.find((row) => row.name === name);
		if (match === undefined)
			throw new Error(`The case store cannot resolve ${name}.`);
		return sql.id(match.schema, name);
	};
	const physical = physicalTable("cases");
	const indices = physicalTable("case_indices");
	const parked = physicalTable("parked_case_values");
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
	const metadata = Object.fromEntries(
		patch.rows.map((row) => [
			row.case_id,
			{
				deviceLocalOpenedOn: row.deviceLocalOpenedOn,
				deviceInvalidOpenedOn: row.deviceInvalidOpenedOn,
				deviceLocalModifiedOn: row.deviceLocalModifiedOn,
				deviceEmptyExternalId: row.deviceEmptyExternalId,
				deviceEmptyLocationId: row.deviceEmptyLocationId,
				deviceReceivedCaseId: row.deviceReceivedCaseId,
				deviceDiffersFromRestore: row.deviceDiffersFromRestore,
			},
		]),
	);
	// Both views are inlined into each read of them, so every read keeps the
	// physical tables' indexes: a materialized view is one unindexed copy of
	// the tenant, and a restore's read of each case by id would scan it once
	// per restored case. `withRecursive` only so the restore closure's own
	// recursive views compile under the same `WITH RECURSIVE`; neither view
	// refers to itself.
	const scoped = db
		.withRecursive(
			(cte) => cte("cases").notMaterialized(),
			() => sql<Selectable<CasesTable>>`(
			SELECT base.*, null::jsonb AS __nova_device_case_metadata FROM ${physical} AS base
			WHERE base.app_id = ${appId} AND base.project_id = ${projectId}
				AND base.case_id <> ALL(${suppressedIds}::text[])
			UNION ALL
			SELECT local.*, (${JSON.stringify(metadata)}::jsonb -> local.case_id) AS __nova_device_case_metadata
			FROM jsonb_populate_recordset(NULL::${physical}, ${JSON.stringify(rows)}::jsonb) AS local
			WHERE local.app_id = ${appId} AND local.project_id = ${projectId}
				AND NOT EXISTS (
					SELECT 1 FROM ${parked} AS held
					WHERE held.case_id = (${JSON.stringify(receivedAliases)}::jsonb ->> local.case_id)
						AND held.app_id = ${appId}
						AND held.dismissed_at IS NULL
				)
		)`,
		)
		.with(
			(cte) => cte("case_indices").notMaterialized(),
			() => sql<Selectable<CaseIndicesTable>>`(
			SELECT base.* FROM ${indices} AS base
			WHERE base.case_id <> ALL(${suppressedIds}::text[])
				/* The source row's tenant, read from the table by its key: a
				   join to the shadowing view could not use the table's index. */
				AND EXISTS (
					SELECT 1 FROM ${physical} AS source
					WHERE source.case_id = base.case_id
						AND source.app_id = ${appId} AND source.project_id = ${projectId}
				)
			UNION ALL
			SELECT local.* FROM jsonb_populate_recordset(
				NULL::${indices}, ${JSON.stringify(patch.indices)}::jsonb
			) AS local
			WHERE local.case_id = ANY(${patchedIds}::text[])
		)`,
		);
	// The CTEs expose the same columns under the names the read compiler uses.
	const read = scoped as unknown as Kysely<Database>;
	submittedCaseReads.add(read);
	return read;
}
