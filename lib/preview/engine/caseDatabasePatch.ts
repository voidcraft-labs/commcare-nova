import { USERCASE_CASE_TYPE } from "@/lib/domain";
import { caseRowToFormPreload } from "./caseDataBindingClient";
import type { CaseDatabaseSnapshot } from "./xpathInstances";

/** Project the rows whose identity, values or links differ between the test device
 * and its database. Ordinary test rows can still be queried directly. */
export function localDeviceCasePatch(
	snapshot: CaseDatabaseSnapshot,
): CaseDatabaseSnapshot | undefined {
	const identities = new Set(snapshot.unsyncedReceivedCaseIds);
	for (const row of snapshot.rows) {
		if (row.deviceDiffersFromRestore) identities.add(row.case_id);
		if (row.deviceReceivedCaseId === undefined) continue;
		identities.add(row.case_id);
		identities.add(row.deviceReceivedCaseId);
	}
	if (identities.size === 0) return undefined;
	const affected = new Set(identities);
	for (const edge of snapshot.indices) {
		if (identities.has(edge.ancestor_id)) affected.add(edge.case_id);
	}
	return {
		rows: snapshot.rows.filter((row) => affected.has(row.case_id)),
		indices: snapshot.indices.filter((edge) => affected.has(edge.case_id)),
		unsyncedReceivedCaseIds: snapshot.unsyncedReceivedCaseIds,
		...(snapshot.propertyTypes !== undefined && {
			propertyTypes: snapshot.propertyTypes,
		}),
		...(snapshot.legacyTimeTagsKnown && { legacyTimeTagsKnown: true }),
	};
}

/** A submission changes the local device database before the next sync.
 * Keep just-closed or reassigned rows for form links, and replace all edges
 * from affected cases with the transaction's exact post-write edges. */
export function overlayCaseDatabasePatch(
	entry: CaseDatabaseSnapshot,
	patch: CaseDatabaseSnapshot,
): CaseDatabaseSnapshot {
	const affected = new Map(patch.rows.map((row) => [row.case_id, row]));
	const unsynced = new Set([
		...(entry.unsyncedReceivedCaseIds ?? []),
		...(patch.unsyncedReceivedCaseIds ?? []),
	]);
	for (const caseId of affected.keys()) unsynced.delete(caseId);
	const visible = entry.rows.filter((row) => !unsynced.has(row.case_id));
	const existing = new Set(visible.map((row) => row.case_id));
	return {
		rows: [
			...visible.map((row) => affected.get(row.case_id) ?? row),
			...patch.rows.filter((row) => !existing.has(row.case_id)),
		],
		indices: [
			...entry.indices.filter(
				(index) => !affected.has(index.case_id) && !unsynced.has(index.case_id),
			),
			...patch.indices,
		],
		...(unsynced.size > 0 && { unsyncedReceivedCaseIds: [...unsynced] }),
		...(entry.propertyTypes !== undefined || patch.propertyTypes !== undefined
			? { propertyTypes: { ...entry.propertyTypes, ...patch.propertyTypes } }
			: {}),
		...((entry.legacyTimeTagsKnown || entry.rows.length === 0) &&
			(patch.legacyTimeTagsKnown || patch.rows.length === 0) &&
			(entry.rows.length > 0 || patch.rows.length > 0) && {
				legacyTimeTagsKnown: true,
			}),
		// A submission changes no place: the device keeps its fixture.
		...(entry.locations === undefined ? {} : { locations: entry.locations }),
	};
}

/** Case UUID and worker UUID are different identities. Match the same semantic
 * key used to materialize the worker record, never an arbitrary usercase. */
export function submissionWorkerValues(
	patch: CaseDatabaseSnapshot,
	workerId: string | undefined,
	previous: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
	const row =
		workerId === undefined
			? undefined
			: patch.rows.find(
					(row) =>
						row.case_type === USERCASE_CASE_TYPE &&
						row.properties.hq_user_id === workerId,
				);
	return row
		? { ...previous, ...Object.fromEntries(caseRowToFormPreload(row)) }
		: previous;
}
