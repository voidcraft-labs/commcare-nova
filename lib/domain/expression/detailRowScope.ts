import type { BlueprintDoc } from "../blueprint";
import { shortColumnDisplay } from "../caseListOrder";
import { detailTabForColumn } from "../detailTabs";
import {
	type Column,
	columnOnList,
	type Module,
	menuRecordTypes,
} from "../modules";
import { type LookupTypeIndex, type RowScope, slotContext } from "./context";
import { expressionRowScope } from "./typeChecker";

/** The data tab's fields read each item in the collection. Only its show/hide
 * rule reads the selected outer case. */
export function detailColumnRowScope(
	doc: BlueprintDoc,
	mod: Module,
	column: Pick<Column, "uuid">,
	tables?: LookupTypeIndex,
): RowScope | undefined {
	const tab = detailTabForColumn(mod.caseListConfig, column.uuid);
	const source = tab?.rowSource;
	if (!source || !tab) return;
	if (source.kind === "children")
		return { kind: "case", caseType: source.caseType, root: "casedb" };
	const context = slotContext(
		doc,
		{
			entity: "module",
			uuid: mod.uuid,
			slot: "case_detail_tab_rows",
			member: { tabUuid: tab.uuid },
		},
		tables,
	);
	return context && expressionRowScope(source.rows, context);
}

/** On Details even a field shared with Results reads its tab's row. */
export function detailColumnCaseType(
	doc: BlueprintDoc,
	stored: Module,
	column: Pick<Column, "uuid">,
	listCaseType: string | undefined,
): string | undefined {
	const row = detailColumnRowScope(doc, stored, column);
	if (!row) return listCaseType;
	return row.kind === "case" ? row.caseType : undefined;
}

/** A hidden Results field carries no display format. If only Details shows
 * the column, the tab's row supplies its display, even when the menu lists
 * another menu's forms. Tabs belong to the stored menu in both cases. */
export function columnDisplayCaseType(
	doc: BlueprintDoc,
	stored: Module,
	column: Column,
	listCaseType: string | undefined,
): string | undefined {
	return column.visibleInDetail !== false &&
		stored.caseListConfig &&
		shortColumnDisplay(stored.caseListConfig, column) !== "visible"
		? detailColumnCaseType(doc, stored, column, listCaseType)
		: listCaseType;
}

export function columnRunsOnResults(mod: Module, column: Column) {
	return (
		column.notOnList !== true &&
		(column.visibleInList !== false || !mod.caseListConfig?.tile)
	);
}

/** A shared property column must exist in every scope where it is printed.
 * A Details-only property of a child never becomes a property of its parent. */
export function columnCaseScopes(
	doc: BlueprintDoc,
	mod: Module,
	column: Column,
	resultTypes = mod.caseType
		? menuRecordTypes(mod.caseType, mod.caseListConfig)
		: [],
) {
	const row = detailColumnRowScope(doc, mod, column);
	const detailTypes =
		row?.kind === "case" && row.caseType !== undefined
			? [row.caseType]
			: row
				? []
				: resultTypes;
	// A tiled list can order by a property even when the column is hidden.
	const usedForResults =
		columnRunsOnResults(mod, column) ||
		(columnOnList(column) &&
			column.kind !== "calculated" &&
			column.field !== "case_id" &&
			column.sort !== undefined);
	return [
		...new Set([
			...(column.visibleInDetail !== false ? detailTypes : []),
			...(usedForResults ? resultTypes : []),
		]),
	];
}
