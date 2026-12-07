import "server-only";

import { planLookupAssignmentWorkbook } from "@/lib/commcare/lookup/assignmentWorkbook";
import type { LookupTableWireNaming } from "@/lib/commcare/lookup/naming";
import { withAppTx } from "@/lib/db/pg";
import type { LookupRowId } from "@/lib/domain/lookupIds";
import type { LookupFixtureRow } from "@/lib/lookup/types";
import {
	type DestinationOwnerAccess,
	readDestinationRowOwners,
} from "./destinationRowOwners";
import type { LookupJsonLedger } from "./lookupJsonPlan";
import { readRetainedAssignmentChanges } from "./lookupJsonSourceAdoption";

export async function planRetainedLookupAssignmentChange(input: {
	access: DestinationOwnerAccess;
	table: LookupTableWireNaming;
	ledger: LookupJsonLedger;
	readRow(id: LookupRowId): Promise<LookupFixtureRow | undefined>;
}) {
	const { access, table, ledger, readRow } = input;
	const edits = await withAppTx((tx) =>
		readRetainedAssignmentChanges(
			tx,
			access.scope.projectId,
			table.tableId,
			access.target,
		),
	);
	if (edits.some(({ missing_binding }) => missing_binding)) return null;
	const rows = new Set(edits.map(({ row_id }) => row_id));
	if (!rows.size) return null;
	const options = { retainsNativeIds: true, namesForRows: rows } as const;
	const names = await readDestinationRowOwners(access, table.tableId, options);
	const nativeRows = ledger.rows.map(({ remoteId, sortKey, digest }) => ({
		id: remoteId,
		sortKey,
		digest,
	}));
	const identities = new Map(
		ledger.rows.map((row) => [row.novaRowId, row.remoteId]),
	);
	const changes = [];
	for (const rowId of rows) {
		const nativeId = identities.get(rowId);
		const row = nativeId ? await readRow(rowId) : undefined;
		if (!nativeId || !row) return null;
		changes.push({
			nativeId,
			row,
			owners: names.byRow.get(row.id) ?? {
				users: [],
				groups: [],
				locations: [],
			},
		});
	}
	const workbook = planLookupAssignmentWorkbook(table, nativeRows, changes);
	if (workbook.kind !== "ready") return null;
	const nativeAssignments = new Map(
		[...rows].map((id) => {
			const owners = names.idsByRow.get(id);
			return [
				id,
				{
					user: owners?.users ?? [],
					group: owners?.groups ?? [],
					location: owners?.locations ?? [],
				},
			] as const;
		}),
	);
	return {
		rows: [...rows],
		directoryDigest: names.digest,
		nativeAssignments,
		workbook,
		async namesUnchanged() {
			const current = await readDestinationRowOwners(
				access,
				table.tableId,
				options,
			);
			return current.digest === names.digest;
		},
	};
}

export type RetainedLookupAssignmentPlan = NonNullable<
	Awaited<ReturnType<typeof planRetainedLookupAssignmentChange>>
>;
