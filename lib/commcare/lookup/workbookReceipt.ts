import type {
	LookupFixtureDataSnapshot,
	LookupFixtureRow,
} from "@/lib/lookup/types";
import type { HqFixtureRow } from "../hq/lookupTables";
import { lookupDeclarationProperties } from "./declarations";
import { lookupJsonRowContent } from "./jsonRows";
import {
	type LookupTableWireNaming,
	lookupCarrierDeclarations,
	lookupWireNaming,
} from "./naming";
import { streamingLookupRowsDigest } from "./rowsDigest";

export interface ExpectedLookupData {
	count: number;
	digest: string;
	isGlobal: boolean;
	fields: readonly string[];
	fieldProperties: Readonly<Record<string, readonly string[]>>;
	exactFieldDeclarations?: readonly {
		readonly name: string;
		readonly properties: readonly string[];
	}[];
	attributes: readonly string[];
}

/** HQ's inventory spells the same field occurrences and details that
 * the worker fixture contains. Database and HQ resource IDs differ. */
export function intendedHqRow(
	naming: LookupTableWireNaming,
	row: LookupFixtureRow,
): HqFixtureRow {
	return { id: row.id, ...lookupJsonRowContent(naming, row) };
}

export function expectedLookupData(
	naming: LookupTableWireNaming,
	count: number,
	digest: string,
): ExpectedLookupData {
	const declarations = lookupCarrierDeclarations(naming);
	return {
		count,
		digest,
		isGlobal: naming.distribution !== "assigned",
		fields: declarations.fields.map(({ name }) => name),
		fieldProperties: lookupDeclarationProperties(declarations.fields),
		...(naming.sourceDeclarations?.fields && {
			exactFieldDeclarations: declarations.fields.map(
				({ name, properties }) => ({ name, properties }),
			),
		}),
		attributes: declarations.rowAttributes,
	};
}

export function inlineWorkbookReceipts(
	snapshot: LookupFixtureDataSnapshot,
	ids: ReadonlySet<string>,
) {
	const receipts = new Map<string, ExpectedLookupData>();
	const naming = lookupWireNaming(snapshot.definitions);
	for (const table of naming.tables) {
		if (!ids.has(table.tableId)) continue;
		const rows = snapshot.rowsByTable.get(table.tableId);
		if (!rows)
			throw new Error("The workbook lost its source rows before publication.");
		const state = streamingLookupRowsDigest();
		for (const row of rows) state.row(intendedHqRow(table, row));
		const { count, digest } = state.finish();
		receipts.set(table.tableId, expectedLookupData(table, count, digest));
	}
	return receipts;
}
