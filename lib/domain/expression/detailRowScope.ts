import type { BlueprintDoc } from "../blueprint";
import { detailTabForColumn, detailTabMembership } from "../detailTabs";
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
	column: Column,
	tables: LookupTypeIndex = new Map(),
): RowScope | undefined {
	const tab =
		detailTabForColumn(mod.caseListConfig, column.uuid) ??
		retainedWalkTab(mod, column);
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

/** A saved link walks from the row a reveal will supply. As in
 * withDetailFieldLayout, an item added back to Details joins the previous
 * visible field's tab, or the first tab if it comes before every field. */
function retainedWalkTab(mod: Module, column: Column) {
	const config = mod.caseListConfig;
	if (
		!config?.detailTabs ||
		column.kind === "calculated" ||
		!column.via ||
		!column.notOnList ||
		column.visibleInDetail !== false
	)
		return;
	const owners = detailTabMembership(config);
	let tab = config.detailTabs[0];
	for (const id of config.detailColumnOrder) {
		if (id === column.uuid) return tab;
		tab = owners.get(id) ?? tab;
	}
}

/** A shared property must exist in each of its row scopes. A Details-only
 * property of a child never becomes a property of its parent. A stored
 * walk needs an origin even when neither screen projects it. */
export function columnCaseScopes(
	doc: BlueprintDoc,
	mod: Module,
	column: Column,
) {
	const resultTypes = mod.caseType
		? menuRecordTypes(mod.caseType, mod.caseListConfig)
		: [];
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
			...(column.visibleInDetail !== false ||
			(!usedForResults && column.kind !== "calculated" && column.via)
				? detailTypes
				: []),
			...(usedForResults ? resultTypes : []),
		]),
	];
}
