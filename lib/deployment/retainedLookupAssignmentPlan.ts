import "server-only";

import {
	fitsLookupAssignmentWorkbook,
	planLookupAssignmentWorkbook,
} from "@/lib/commcare/lookup/assignmentWorkbook";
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
	readRow(id: LookupRowId): Promise<LookupFixtureRow | undefined>;
}) {
	const { access, table, readRow } = input;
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
	const options = {
		retainsNativeIds: true,
		namesForRows: rows,
		includeDormant: true,
	} as const;
	const names = await readDestinationRowOwners(access, table.tableId, options);
	const selected = [...rows].map((rowId) => ({
		rowId,
		readRow: () => readRow(rowId),
		owners: names.byRow.get(rowId) ?? { users: [], groups: [], locations: [] },
	}));
	if (!(await fitsLookupAssignmentWorkbook(table, selected))) return null;
	const compileWorkbook = async (
		{ rows: destinationRows }: LookupJsonLedger,
		nativeGlobal: boolean,
	) => {
		const nativeRows = destinationRows.map(({ remoteId, sortKey, digest }) => ({
			id: remoteId,
			sortKey,
			digest,
		}));
		const identities = new Map(
			destinationRows.map((row) => [row.novaRowId, row.remoteId]),
		);
		const changes = [];
		for (const { rowId, ...row } of selected) {
			const nativeId = identities.get(rowId);
			if (!nativeId) return null;
			changes.push({ nativeId, ...row });
		}
		const workbook = await planLookupAssignmentWorkbook(
			{ ...table, distribution: nativeGlobal ? "global" : "assigned" },
			nativeRows,
			changes,
		);
		return workbook.kind === "ready" ? workbook : null;
	};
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
		compileWorkbook,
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
