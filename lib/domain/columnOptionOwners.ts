import { partAnswer } from "./answers";
import { caseTypesWithRelations } from "./appCaseRelations";
import type { BlueprintDoc, CaseType } from "./blueprint";
import { columnPropertyCaseType } from "./columnRelation";
import { type DetailTab, detailTabMembership } from "./detailTabs";
import {
	detailTabCaseTypes,
	detailWalkTabs,
} from "./expression/detailRowScope";
import { menuWithInheritedCaseSettings } from "./listedForms";
import type { CaseListConfig, Column, Module } from "./modules";
import type { Uuid } from "./uuid";

export const caseOptionNames = partAnswer(
	"property names with declared options",
	(types: readonly CaseType[]): ReadonlySet<string> => {
		const names = new Set<string>();
		for (const type of types)
			for (const property of type.properties)
				if (property.options?.length) names.add(property.name);
		return names;
	},
);

/** A hidden field immediately before a different tab may once have been
 * its first field. Keep that possibility only for wording already saved. */
export function formerTabs(
	list: CaseListConfig,
	membership: ReadonlyMap<Uuid, DetailTab>,
	restored = detailWalkTabs(list),
	omit?: Uuid,
) {
	const former = new Map<Uuid, DetailTab>();
	let next: DetailTab | undefined;
	for (let i = list.detailColumnOrder.length - 1; i >= 0; i--) {
		const uuid = list.detailColumnOrder[i];
		const shown = uuid === omit ? undefined : membership.get(uuid);
		if (shown) next = shown;
		else if (next && next !== restored.get(uuid)) former.set(uuid, next);
	}
	return former;
}

function menuSources(doc: BlueprintDoc, mod: Module) {
	// A menu can inherit its case type, but always owns its tab layout.
	const listing = menuWithInheritedCaseSettings(doc, mod.uuid, mod) ?? mod;
	const list = mod.caseListConfig;
	if (!list?.detailTabs) return { listing, tabs: undefined };
	const membership = detailTabMembership(list);
	const caseType = detailTabCaseTypes(doc, mod.uuid, listing.caseType);
	const ordered = new Set<Uuid>();
	for (const tab of list.detailTabs)
		for (const uuid of tab.orderFields ?? [])
			if (membership.get(uuid) === tab) ordered.add(uuid);
	let restored: ReadonlyMap<Uuid, DetailTab> | undefined;
	let former: ReadonlyMap<Uuid, DetailTab> | undefined;
	return {
		listing,
		tabs: {
			ordered,
			origin(uuid: Uuid) {
				const visible = membership.get(uuid);
				if (visible) return caseType(visible);
				restored ??= detailWalkTabs(list);
				return caseType(restored.get(uuid));
			},
			former(uuid: Uuid) {
				restored ??= detailWalkTabs(list);
				former ??= formerTabs(list, membership, restored);
				const tab = former.get(uuid);
				return tab && caseType(tab);
			},
		},
	};
}

/** One walk of the app's plain columns. Results starts at the menu case.
 * Details starts at its tab's row, including the row a reveal will restore.
 * Both must follow any link from that origin before looking up labels. */
export function columnOptionOwners(doc: BlueprintDoc) {
	let relations: ReturnType<typeof caseTypesWithRelations> | undefined;
	const menus = new Map<Module, ReturnType<typeof menuSources>>();
	return (
		mod: Module,
		column: Extract<Column, { kind: "plain" }>,
		includeFormer = false,
		detailPosition = column.uuid,
	) => {
		let sources = menus.get(mod);
		if (!sources) {
			sources = menuSources(doc, mod);
			menus.set(mod, sources);
		}
		const { listing, tabs } = sources;
		if (column.via) relations ??= caseTypesWithRelations(doc);
		const types = relations ?? doc.caseTypes ?? [];
		const results = columnPropertyCaseType(column, listing.caseType, types);
		const owner = (origin: string | undefined) =>
			origin === listing.caseType
				? results
				: columnPropertyCaseType(column, origin, types);
		const previous =
			includeFormer && column.visibleInDetail === false
				? tabs?.former(column.uuid)
				: undefined;
		return {
			listing,
			results,
			details: tabs ? owner(tabs.origin(detailPosition)) : results,
			former: previous === undefined ? undefined : owner(previous),
			ordered: tabs?.ordered.has(column.uuid) ?? false,
		};
	};
}
