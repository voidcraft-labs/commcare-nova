import type { BlueprintDoc } from "../blueprint";
import {
	type DetailTab,
	detailTabForColumn,
	detailTabMembership,
} from "../detailTabs";
import {
	type CaseListConfig,
	type Column,
	columnOnList,
	type Module,
	menuRecordTypes,
} from "../modules";
import type { Uuid } from "../uuid";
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
	return detailTabRowScope(doc, mod, tab, tables);
}

export function detailTabRowScope(
	doc: BlueprintDoc,
	mod: Module,
	tab: DetailTab | undefined,
	tables: LookupTypeIndex = new Map(),
): RowScope | undefined {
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

const heldWalkTabs = new WeakMap<
	CaseListConfig,
	ReadonlyMap<Uuid, DetailTab>
>();

/** As in withDetailFieldLayout, a restored field joins the preceding
 * visible field's tab, or the first surviving tab at the start. The Hide
 * control can omit a field to see which tabs will still have members. */
export function detailWalkTabs(
	config: CaseListConfig,
	omit?: Uuid,
): ReadonlyMap<Uuid, DetailTab> {
	const held = omit === undefined && heldWalkTabs.get(config);
	if (held) return held;
	const owners = detailTabMembership(config);
	const tabs = new Map<Uuid, DetailTab>();
	const first = config.detailColumnOrder.find(
		(id) => id !== omit && owners.has(id),
	);
	if (!first) return tabs;
	let tab = owners.get(first);
	for (const id of config.detailColumnOrder) {
		if (id !== omit) tab = owners.get(id) ?? tab;
		if (tab) tabs.set(id, tab);
	}
	if (omit === undefined && Object.isFrozen(config))
		heldWalkTabs.set(config, tabs);
	return tabs;
}

/** A saved link walks from the row a reveal will supply. */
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
	return detailWalkTabs(config).get(column.uuid);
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
