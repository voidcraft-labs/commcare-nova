import { isKeptAnswer, partAnswer } from "../answers";
import type { BlueprintDoc } from "../blueprint";
import { shortColumnDisplay } from "../caseListOrder";
import { formerTabs } from "../columnOptionOwners";
import {
	type DetailChoiceGuards,
	detailChoiceGuards,
} from "../detailChoiceGuards";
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
import {
	detailRecordsScope,
	type ExpressionContext,
	type LookupTypeIndex,
	type RowScope,
	slotContext,
} from "./context";

function rowsSlot(uuid: Uuid, tabUuid: Uuid) {
	return {
		entity: "module",
		uuid,
		slot: "case_detail_tab_rows",
		member: { tabUuid },
	} as const;
}

/** The data tab's fields read each item in the collection. Only its show/hide
 * rule reads the selected outer case. */
export function detailColumnRowScope(
	doc: BlueprintDoc,
	mod: Module,
	column: Column,
	tables?: LookupTypeIndex,
): RowScope | undefined {
	// A menu can borrow case settings while keeping its own tabs. The
	// derived config is open. Reuse the stored layout only while all three
	// inputs to membership are identical, including visibility and order.
	const saved = doc.modules[mod.uuid]?.caseListConfig;
	const list = mod.caseListConfig;
	const layout =
		list &&
		saved &&
		saved.columns === list.columns &&
		saved.detailTabs === list.detailTabs &&
		saved.detailColumnOrder === list.detailColumnOrder
			? saved
			: list;
	const tab =
		detailTabForColumn(layout, column.uuid) ??
		retainedWalkTab(doc, mod, layout, column);
	return detailTabRowScope(doc, mod, tab, tables);
}

export function detailTabRowScope(
	doc: BlueprintDoc,
	mod: Module,
	tab: DetailTab | undefined,
	tables?: LookupTypeIndex,
): RowScope | undefined {
	const source = tab?.rowSource;
	if (!source || !tab) return;
	if (source.kind === "children")
		return { kind: "case", caseType: source.caseType, root: "casedb" };
	const context = slotContext(doc, rowsSlot(mod.uuid, tab.uuid), tables);
	return context && detailRecordsScope(source.rows, context);
}

function rowCaseType(
	row: RowScope | undefined,
	listCaseType: string | undefined,
) {
	if (!row) return listCaseType;
	return row.kind === "case" ? row.caseType : undefined;
}

/** For one walk of a menu's own tabs, including during an unfinished
 * edit. Every records query starts with the same selected case and
 * earlier choices. On an open document, keep those facts for this walk
 * only, changing the address for each tab. */
export function detailTabCaseTypes(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	listCaseType: string | undefined,
) {
	const types = new Map<DetailTab, string | undefined>();
	let openContext: ExpressionContext | undefined;
	return (tab: DetailTab | undefined) => {
		const source = tab?.rowSource;
		if (!tab || !source) return listCaseType;
		if (source.kind === "children") return source.caseType;
		if (types.has(tab)) return types.get(tab);
		const slot = rowsSlot(moduleUuid, tab.uuid);
		const context = openContext
			? { ...openContext, slot }
			: slotContext(doc, slot);
		if (!openContext && context && !isKeptAnswer(context))
			openContext = context;
		const type = rowCaseType(
			context && detailRecordsScope(source.rows, context),
			listCaseType,
		);
		types.set(tab, type);
		return type;
	};
}

/** On Details even a field shared with Results reads its tab's row. */
export function detailColumnCaseType(
	doc: BlueprintDoc,
	stored: Module,
	column: Column,
	listCaseType: string | undefined,
): string | undefined {
	return rowCaseType(detailColumnRowScope(doc, stored, column), listCaseType);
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

/** A tile has no hidden Results field except the one its sort reads.
 * Hiding Details must keep an unsorted property on its own row. */
export function unsortedTilePropertyHiddenFromResults(
	tile: CaseListConfig["tile"],
	column: Column,
): boolean {
	return (
		!!tile &&
		column.visibleInList === false &&
		!column.sort &&
		column.kind !== "calculated" &&
		!column.readFrom
	);
}

export function columnRunsOnResults(mod: Module, column: Column) {
	return (
		column.notOnList !== true &&
		(column.visibleInList !== false || !mod.caseListConfig?.tile)
	);
}

const walkTabs = partAnswer(
	"detail tabs after revealing saved links",
	(config: CaseListConfig) => deriveWalkTabs(config),
	{ heldWhileDeriving: true },
);

/** As in withDetailFieldLayout, a restored field joins the preceding
 * visible field's tab, or the first surviving tab at the start. The Hide
 * control can omit a field to see which tabs will still have members. */
export function detailWalkTabs(
	config: CaseListConfig,
	omit?: Uuid,
): ReadonlyMap<Uuid, DetailTab> {
	return omit === undefined ? walkTabs(config) : deriveWalkTabs(config, omit);
}

function deriveWalkTabs(
	config: CaseListConfig,
	omit?: Uuid,
): ReadonlyMap<Uuid, DetailTab> {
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
	return tabs;
}

/** A property hidden from both screens still belongs to the row a reveal
 * will supply. Worker information has its own source in every layout. */
export function usesRetainedDetailTab(column: Column): boolean {
	return (
		column.kind !== "calculated" &&
		!column.readFrom &&
		column.notOnList === true &&
		column.visibleInDetail === false
	);
}

const possibleFirstFields = partAnswer(
	"hidden fields before a records tab",
	(config: CaseListConfig) => formerTabs(config, detailTabMembership(config)),
	{ heldWhileDeriving: true },
);

/** Use the same anchor as withDetailFieldLayout. Earlier apps could
 * retain the first field immediately before its own tab. Its saved
 * wording may be the only evidence that it belongs on that tab. */
export function tabOnReveal(
	config: CaseListConfig,
	id: Uuid,
	choices?: DetailChoiceGuards,
	walks = detailWalkTabs(config),
) {
	return (
		(choices?.get(id) === "former"
			? possibleFirstFields(config).get(id)
			: undefined) ?? walks.get(id)
	);
}

function retainedWalkTab(
	doc: BlueprintDoc,
	mod: Module,
	config: CaseListConfig | undefined,
	column: Column,
) {
	if (!config?.detailTabs || !usesRetainedDetailTab(column)) return;
	const choices =
		doc.localization && column.kind === "plain" && config.detailTabs.length > 1
			? detailChoiceGuards(doc, mod.uuid)
			: undefined;
	return tabOnReveal(config, column.uuid, choices);
}

/** A shared property must exist in each of its row scopes. A Details-only
 * property of a child never becomes a property of its parent. A stored
 * walk needs an origin even when neither screen projects it. */
export function columnCaseScopes(
	doc: BlueprintDoc,
	mod: Module,
	column: Column,
	resultTypes: readonly string[] = mod.caseType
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
	// Tiles don't render a hidden field, but an item still on the list
	// keeps its Results owner until it leaves the list or is shown again.
	const usedForResults =
		columnRunsOnResults(mod, column) ||
		(columnOnList(column) &&
			column.kind !== "calculated" &&
			(column.visibleInDetail === false ||
				(column.field !== "case_id" && column.sort !== undefined)));
	return [
		...new Set([
			...(column.visibleInDetail !== false || usesRetainedDetailTab(column)
				? detailTypes
				: []),
			...(usedForResults ? resultTypes : []),
		]),
	];
}
