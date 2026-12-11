import type { LookupFixtureRow } from "@/lib/lookup/types";
import { lookupJsonRowContent, lookupJsonRowDigest } from "./jsonRows";
import type { LookupTableWireNaming } from "./naming";
import { streamTextWorkbook } from "./streamWorkbook";
import { MAX_HQ_FIXTURE_WORKBOOK_ROWS, TYPES_SHEET } from "./workbook";
import {
	type LookupWorkbookOwners,
	lookupWorkbookDataHeader,
	lookupWorkbookDataRow,
	lookupWorkbookShape,
	lookupWorkbookTypesRows,
	observeLookupWorkbookRow,
} from "./workbookRows";

interface NativeRow {
	readonly id: string;
	readonly sortKey: number;
	readonly digest: string;
}

interface AssignmentRow {
	readRow(): Promise<LookupFixtureRow | undefined>;
	readonly owners: LookupWorkbookOwners;
}

interface AssignmentEdit extends AssignmentRow {
	readonly nativeId: string;
}

/** Ascending distinct ranks let HQ match every intended row by content and
 * order, even if its prior rank was tied or too high for worksheet padding. */
export function assignmentWorkbookNeedsDistinctRanks(
	rows: readonly NativeRow[],
	editedIds: ReadonlySet<string>,
): boolean {
	const edited = rows
		.filter(({ id }) => editedIds.has(id))
		.sort((a, b) => a.sortKey - b.sortKey);
	if (!edited.length || edited.length !== editedIds.size) return false;

	if (
		edited.some(
			({ sortKey }, index) =>
				sortKey < 0 || sortKey === edited[index - 1]?.sortKey,
		)
	)
		return true;

	const keys = new Set(
		edited.map(({ sortKey, digest }) => `${sortKey}:${digest}`),
	);
	if (
		rows.some(
			({ id, sortKey, digest }) =>
				!editedIds.has(id) && keys.has(`${sortKey}:${digest}`),
		)
	)
		return true;

	const implicit = edited.some(
		({ sortKey }, index) =>
			sortKey === Math.max(index, (edited[index - 1]?.sortKey ?? -1) + 1),
	);
	return (
		edited.length === rows.length &&
		!implicit &&
		edited[0].sortKey + edited.length + 3 > MAX_HQ_FIXTURE_WORKBOOK_ROWS
	);
}

/** Check the workbook cells independently of the native IDs and ranks a
 * preceding JSON update may assign. The exact upload plan checks both. */
export async function fitsLookupAssignmentWorkbook(
	table: LookupTableWireNaming,
	edits: readonly AssignmentRow[],
): Promise<boolean> {
	if (edits.length + 3 > MAX_HQ_FIXTURE_WORKBOOK_ROWS) return false;
	const shape = lookupWorkbookShape(table);
	for (const edit of edits) {
		const row = await edit.readRow();
		if (!row) return false;
		observeLookupWorkbookRow(shape, table, row, edit.owners);
		if (shape.issue) return false;
	}
	return true;
}

/**
 * Plan an append workbook that changes owners of existing rows only.
 *
 * The pinned importer matches by exact content and rank before it considers UID.
 * An unknown key or a different rank can replace even the row named by UID.
 * If the table definition differs, HQ prevents a whole-table replacement only
 * when at least one existing UID is absent. This also protects descriptions
 * which the workbook cannot carry. If editing every row, one row can
 * omit its UID when its rank follows the preceding rank or worksheet position.
 */
export async function planLookupAssignmentWorkbook(
	table: LookupTableWireNaming,
	nativeRows: readonly NativeRow[],
	edits: readonly AssignmentEdit[],
) {
	if (!edits.length) return { kind: "unchanged" } as const;
	const unavailable = { kind: "unrepresentable" } as const;
	const byId = new Map(nativeRows.map((row) => [row.id, row]));
	if (byId.size !== nativeRows.length) return unavailable;
	const keyOf = (row: NativeRow) => `${row.sortKey}:${row.digest}`;
	const keys = new Map<string, number>();
	for (const row of nativeRows) {
		const key = keyOf(row);
		keys.set(key, (keys.get(key) ?? 0) + 1);
	}

	const shape = lookupWorkbookShape(table);
	const seen = new Set<string>();
	const selected: (AssignmentEdit & { native: NativeRow })[] = [];
	for (const edit of edits) {
		const row = byId.get(edit.nativeId);
		if (
			!row ||
			!Number.isInteger(row.sortKey) ||
			row.sortKey < 0 ||
			seen.has(row.id) ||
			keys.get(keyOf(row)) !== 1
		)
			return unavailable;
		const carried = await edit.readRow();
		if (
			!carried ||
			lookupJsonRowDigest(lookupJsonRowContent(table, carried)) !== row.digest
		)
			return unavailable;
		observeLookupWorkbookRow(shape, table, carried, edit.owners);
		if (shape.issue) return unavailable;
		seen.add(row.id);
		selected.push({ ...edit, native: row });
	}
	selected.sort((a, b) => a.native.sortKey - b.native.sortKey);
	if (
		selected.some(
			(edit, index) =>
				index > 0 && edit.native.sortKey === selected[index - 1].native.sortKey,
		)
	)
		return unavailable;

	const all = selected.length === nativeRows.length;
	const implicit = all
		? selected.findIndex(({ native }, index) => {
				const prior = selected[index - 1]?.native.sortKey ?? -1;
				return native.sortKey === Math.max(index, prior + 1);
			})
		: -1;
	const padding = all && implicit === -1 ? selected[0].native.sortKey : 0;
	const omitUid = all && implicit === -1 ? 0 : implicit;
	const height = 1 + padding + selected.length;
	if (height + 2 > MAX_HQ_FIXTURE_WORKBOOK_ROWS)
		return { kind: "over-workbook-limit" } as const;

	const types = lookupWorkbookTypesRows([table]);
	const header = lookupWorkbookDataHeader(table, shape);
	return {
		kind: "ready",
		open: () =>
			streamTextWorkbook([
				{
					name: TYPES_SHEET,
					width: types[0].length,
					height: types.length,
					async *rows() {
						yield* types;
					},
				},
				{
					name: table.tag,
					width: header.length,
					height,
					async *rows() {
						yield header;
						// HQ enumerates these worksheet positions but skips deleted
						// rows with no UID. They affect only the implicit first rank.
						for (let i = 0; i < padding; i++) yield ["", "Y"];
						for (const [index, edit] of selected.entries()) {
							const row = await edit.readRow();
							if (
								!row ||
								lookupJsonRowDigest(lookupJsonRowContent(table, row)) !==
									edit.native.digest
							)
								throw new Error(
									"A lookup row changed before its assignment workbook was sent.",
								);
							const cells = lookupWorkbookDataRow(
								table,
								shape,
								row,
								edit.owners,
							);
							cells[0] = index === omitUid ? "" : edit.native.id;
							yield cells;
						}
					},
				},
			]),
	} as const;
}
