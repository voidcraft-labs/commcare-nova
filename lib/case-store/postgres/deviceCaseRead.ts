import {
	type Expression,
	type Kysely,
	type RawBuilder,
	type Selectable,
	sql,
} from "kysely";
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

/**
 * The overlay's rows with one key, read by that key in both of their sources:
 * the table's rows by its index, the device's own by a key of the patch's JSON.
 * Each relation holds exactly the rows of the overlay's view that carry the key,
 * with the view's columns.
 *
 * The views themselves cannot be read this way. A lookup into a view pushes its
 * key into both arms, and the device arm is a scan of the whole patch, so a
 * read that looks a key up once per case costs its cases times the patch.
 */
export interface DeviceCaseKeys {
	/** The overlay's `cases` row whose `case_id` is the key, if any. */
	readonly caseWithId: (
		key: Expression<string>,
	) => RawBuilder<Selectable<CasesTable>>;
	/** The overlay's `case_indices` rows whose `case_id` is the key. */
	readonly edgesFrom: (
		key: Expression<string>,
	) => RawBuilder<Selectable<CaseIndicesTable>>;
	/** The overlay's `case_indices` rows whose `ancestor_id` is the key. */
	readonly edgesTo: (
		key: Expression<string>,
	) => RawBuilder<Selectable<CaseIndicesTable>>;
	/** The overlay's `case_indices` rows whose `case_id` or `ancestor_id` is
	 * the key; an edge from a case to itself appears twice. */
	readonly edgesTouching: (
		key: Expression<string>,
	) => RawBuilder<Selectable<CaseIndicesTable>>;
}

/** Only readers over the submitted-device CTE have virtual restore metadata. */
const submittedCaseReads = new WeakMap<Kysely<Database>, DeviceCaseKeys>();

export function readsSubmittedDeviceCases(db: Kysely<Database>): boolean {
	return submittedCaseReads.has(db);
}

/** The keyed reads of the overlay `db` reads over, if it reads over one. */
export function deviceCaseKeys(
	db: Kysely<Database>,
): DeviceCaseKeys | undefined {
	return submittedCaseReads.get(db);
}

/** Rows grouped under one of their keys, for a keyed read of the patch. */
function groupedBy<Row>(
	rows: readonly Row[],
	key: (row: Row) => string,
): Record<string, Row[]> {
	const grouped = new Map<string, Row[]>();
	for (const row of rows) {
		const group = grouped.get(key(row));
		if (group) group.push(row);
		else grouped.set(key(row), [row]);
	}
	return Object.fromEntries(grouped);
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
	const patched = new Set(patchedIds);
	const localIndices = patch.indices.filter((edge) =>
		patched.has(edge.case_id),
	);
	/** One value of the device's patch, read from the one-row CTE that holds
	 * the patch once for the whole statement. */
	const patchValue = (column: string) =>
		sql`(SELECT ${sql.ref(`__nova_device_patch.${column}`)} FROM __nova_device_patch)`;

	// Each source of the overlay once, so the views and the keyed reads of
	// them hold the same rows.
	const tableCases = (where: RawBuilder<boolean>) => sql`
		SELECT base.*, null::jsonb AS __nova_device_case_metadata FROM ${physical} AS base
		WHERE base.app_id = ${appId} AND base.project_id = ${projectId}
			AND base.case_id <> ALL(${suppressedIds}::text[])
			AND ${where}`;
	const deviceCases = (source: RawBuilder<unknown>) => sql`
		SELECT local.*, (${patchValue("metadata")} -> local.case_id) AS __nova_device_case_metadata
		FROM jsonb_populate_recordset(NULL::${physical}, ${source}) AS local
		WHERE local.app_id = ${appId} AND local.project_id = ${projectId}
			AND NOT EXISTS (
				SELECT 1 FROM ${parked} AS held
				WHERE held.case_id = (${patchValue("aliases")} ->> local.case_id)
					AND held.app_id = ${appId}
					AND held.dismissed_at IS NULL
			)`;
	const tableIndices = (where: RawBuilder<boolean>) => sql`
		SELECT base.* FROM ${indices} AS base
		WHERE base.case_id <> ALL(${suppressedIds}::text[])
			/* The source row's tenant, read from the table by its key: a
			   join to the shadowing view could not use the table's index. */
			AND EXISTS (
				SELECT 1 FROM ${physical} AS source
				WHERE source.case_id = base.case_id
					AND source.app_id = ${appId} AND source.project_id = ${projectId}
			)
			AND ${where}`;
	const deviceIndices = (source: RawBuilder<unknown>) => sql`
		SELECT local.* FROM jsonb_populate_recordset(NULL::${indices}, ${source}) AS local`;
	const everything = sql<boolean>`true`;
	const underKey = (grouped: string, key: Expression<string>) =>
		sql`coalesce(${patchValue(grouped)} -> ${key}, '[]'::jsonb)`;
	const keys: DeviceCaseKeys = {
		caseWithId: (key) =>
			sql<Selectable<CasesTable>>`(
				${tableCases(sql<boolean>`base.case_id = ${key}`)}
				UNION ALL
				${deviceCases(underKey("rows_by_id", key))}
			)`,
		edgesFrom: (key) =>
			sql<Selectable<CaseIndicesTable>>`(
				${tableIndices(sql<boolean>`base.case_id = ${key}`)}
				UNION ALL
				${deviceIndices(underKey("edges_from", key))}
			)`,
		edgesTo: (key) =>
			sql<Selectable<CaseIndicesTable>>`(
				${tableIndices(sql<boolean>`base.ancestor_id = ${key}`)}
				UNION ALL
				${deviceIndices(underKey("edges_to", key))}
			)`,
		edgesTouching: (key) =>
			sql<Selectable<CaseIndicesTable>>`(
				${tableIndices(sql<boolean>`base.case_id = ${key}`)}
				UNION ALL
				${tableIndices(sql<boolean>`base.ancestor_id = ${key}`)}
				UNION ALL
				${deviceIndices(underKey("edges_from", key))}
				UNION ALL
				${deviceIndices(underKey("edges_to", key))}
			)`,
	};

	// Both views are inlined into each read of them, so every read keeps the
	// physical tables' indexes: a materialized view is one unindexed copy of
	// the tenant, and a restore's read of each case by id would scan it once
	// per restored case. A read that looks a key up per case uses
	// `DeviceCaseKeys` instead. `withRecursive` only so the restore closure's
	// own recursive views compile under the same `WITH RECURSIVE`; neither view
	// refers to itself. The patch is sent once, in `__nova_device_patch`.
	const scoped = db
		.withRecursive(
			(cte) => cte("__nova_device_patch").materialized(),
			() => sql`(
			SELECT ${JSON.stringify(rows)}::jsonb AS rows,
				${JSON.stringify(localIndices)}::jsonb AS indices,
				${JSON.stringify(groupedBy(rows, (row) => row.case_id))}::jsonb AS rows_by_id,
				${JSON.stringify(groupedBy(localIndices, (edge) => edge.case_id))}::jsonb AS edges_from,
				${JSON.stringify(groupedBy(localIndices, (edge) => edge.ancestor_id))}::jsonb AS edges_to,
				${JSON.stringify(metadata)}::jsonb AS metadata,
				${JSON.stringify(receivedAliases)}::jsonb AS aliases
		)`,
		)
		.with(
			(cte) => cte("cases").notMaterialized(),
			() => sql<Selectable<CasesTable>>`(
			${tableCases(everything)}
			UNION ALL
			${deviceCases(patchValue("rows"))}
		)`,
		)
		.with(
			(cte) => cte("case_indices").notMaterialized(),
			() => sql<Selectable<CaseIndicesTable>>`(
			${tableIndices(everything)}
			UNION ALL
			${deviceIndices(patchValue("indices"))}
		)`,
		);
	// The CTEs expose the same columns under the names the read compiler uses.
	const read = scoped as unknown as Kysely<Database>;
	submittedCaseReads.set(read, keys);
	return read;
}
