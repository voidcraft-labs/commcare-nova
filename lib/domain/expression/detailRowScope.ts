import type { BlueprintDoc } from "../blueprint";
import { detailTabForColumn } from "../detailTabs";
import {
	type Column,
	columnOnList,
	type Module,
	menuRecordTypes,
} from "../modules";
import { USERCASE_CASE_TYPE } from "../usercase";
import { type LookupTypeIndex, type RowScope, slotContext } from "./context";
import { expressionRowScope } from "./typeChecker";

/** The data tab's fields read each item in the collection. Only its show/hide
 * rule reads the selected outer case. */
export function detailColumnRowScope(
	doc: BlueprintDoc,
	mod: Module,
	column: Column,
	tables: LookupTypeIndex = new Map(),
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

export function columnRunsOnResults(mod: Module, column: Column) {
	return (
		column.notOnList !== true &&
		(column.visibleInList !== false || !mod.caseListConfig?.tile)
	);
}

/** A shared property must exist in each of its row scopes. A Details-only
 * property of a child never becomes a property of its parent. A column
 * hidden on both screens has no tab but still owns its original menu
 * reference, including through a rename. */
export function columnCaseScopes(
	doc: BlueprintDoc,
	mod: Module,
	column: Column,
) {
	if (column.kind !== "calculated" && column.readFrom === "worker-record")
		return [USERCASE_CASE_TYPE];
	const resultTypes = mod.caseType
		? menuRecordTypes(mod.caseType, mod.caseListConfig)
		: [];
	if (column.visibleInList === false && column.visibleInDetail === false)
		return [...resultTypes];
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
