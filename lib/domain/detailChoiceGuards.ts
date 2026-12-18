import { documentAnswer, documentAnswerBy, partAnswer } from "./answers";
import type { BlueprintDoc } from "./blueprint";
import { casePropertyIn } from "./caseTypes";
import { caseOptionNames, columnOptionOwners } from "./columnOptionOwners";
import { effectiveCaseTypes } from "./effectiveCaseTypes";
import {
	type AppLocalization,
	makeTranslationUnitId,
	translationUnitIdSegments,
} from "./localization";
import type { CaseListConfig, Column } from "./modules";
import {
	casePropertyOptionOccurrences,
	casePropertyOptionTranslationUnitId,
} from "./translationUnits";
import type { Uuid } from "./uuid";

export type DetailChoiceGuard =
	| "restorable"
	| "choice"
	| "saved"
	| "former"
	| "both";
export type DetailChoiceGuards = ReadonlyMap<Uuid, DetailChoiceGuard>;

// An ordinary translation follows the property everywhere. A Details
// override follows just the column and option occurrence that owns it.
const savedDetailLabels = partAnswer(
	"saved Details labels by option",
	(localization: AppLocalization) => {
		const ordinary = new Set<string>();
		const ordinaryNames = new Set<string>();
		const overrides = new Map<string, Set<string>>();
		for (const entries of [
			...Object.values(localization.translations),
			localization.generatedSourceWording,
		]) {
			if (!entries) continue;
			for (const id of Object.keys(entries)) {
				const parts = translationUnitIdSegments(id);
				if (parts?.[0] === "case-property-option") {
					ordinary.add(id);
					ordinaryNames.add(parts[2]);
				}
				if (parts?.length !== 4 || parts[0] !== "generated") continue;
				const [, column, role, base] = parts;
				if (role !== "caseDetails" && role !== "searchDetails") continue;
				const columns = overrides.get(base);
				if (!columns) overrides.set(base, new Set([column]));
				else columns.add(column);
			}
		}
		return { ordinary, ordinaryNames, overrides };
	},
);

// A translation shared across columns cannot identify which field once
// started the following tab. Only consult the other menus for this older
// layout when there's no override that names the column itself.
const soleOptionColumn = documentAnswer(
	"only column retaining a property’s choice labels",
	(doc) => {
		const columns = new Map<string, Uuid | null>();
		const owners = columnOptionOwners(doc);
		const names = caseOptionNames(doc.caseTypes ?? []);
		for (const menu of Object.values(doc.modules)) {
			for (const column of menu.caseListConfig?.columns ?? []) {
				if (column.kind !== "plain" || !names.has(column.field)) continue;
				const { results, details, former } = owners(menu, column, true);
				for (const type of new Set([results, details, former])) {
					if (!type) continue;
					const key = makeTranslationUnitId(type, column.field);
					columns.set(key, columns.has(key) ? null : column.uuid);
				}
			}
		}
		return columns;
	},
);

/** An ordinary choice reads its tab's labels even without a link. A
 * Results-only link can transfer to a selected-case tab unless doing so
 * would leave saved wording behind on a different option owner. */
export function detailChoiceGuards(
	doc: BlueprintDoc,
	moduleUuid: Uuid | undefined,
	incomingTabs?: CaseListConfig["detailTabs"],
): DetailChoiceGuards {
	if (moduleUuid === undefined) return new Map();
	const config = doc.modules[moduleUuid]?.caseListConfig;
	// A first records tab can take over a hidden field's position. Resolve
	// its labels on the original selected case, before the new tabs exist.
	if (!config?.detailTabs && !incomingTabs?.some((tab) => tab.rowSource))
		return new Map();
	return menuChoiceGuards(doc, moduleUuid).guards;
}

export const menuChoiceGuards = documentAnswerBy(
	"Details choice guards by menu",
	(moduleUuid: Uuid) => moduleUuid,
	deriveMenuChoiceGuards,
);

// Menus often read the same property. Its saved options need one
// inventory regardless of the number of places where they are shown.
const labelsForProperty = documentAnswerBy(
	"saved labels by case type and property",
	(type: string, field: string) => makeTranslationUnitId(type, field),
	(doc, type, field) => {
		if (!doc.localization) return;
		const saved = savedDetailLabels(doc.localization);
		if (!saved.ordinary.size && !saved.overrides.size) return;
		const options = casePropertyIn(
			effectiveCaseTypes(doc),
			type,
			field,
		)?.options;
		if (!options?.length) return;
		let ordinary = false;
		const overrides = new Set<string>();
		const occurrences = casePropertyOptionOccurrences(options);
		for (const [index, option] of options.entries()) {
			const base = casePropertyOptionTranslationUnitId(
				type,
				field,
				option.value,
				occurrences[index],
			);
			ordinary ||= saved.ordinary.has(base);
			for (const uuid of saved.overrides.get(base) ?? []) overrides.add(uuid);
		}
		return { ordinary, overrides };
	},
);

function deriveMenuChoiceGuards(doc: BlueprintDoc, moduleUuid: Uuid) {
	const guards = new Map<Uuid, DetailChoiceGuard>();
	const retained = new Map<Uuid, readonly string[]>();
	const mod = doc.modules[moduleUuid];
	const config = mod?.caseListConfig;
	if (!config || !doc.caseTypes) return { guards, retained };
	const optionNames = caseOptionNames(doc.caseTypes);
	if (!optionNames.size) return { guards, retained };
	let types: ReturnType<typeof effectiveCaseTypes> | undefined;
	const owners = columnOptionOwners(doc);
	const previousTab = new Map<Uuid, Uuid>();
	const tabs = config.detailTabs ?? [];
	for (let i = 1; i < tabs.length; i++)
		previousTab.set(tabs[i].startColumnUuid, tabs[i - 1].startColumnUuid);
	let sole: ReturnType<typeof soleOptionColumn> | undefined;
	function hasLabels(
		type: string,
		column: Extract<Column, { kind: "plain" }>,
		former: boolean,
	) {
		const labels = labelsForProperty(doc, type, column.field);
		if (!labels) return false;
		if (labels.overrides.has(column.uuid)) return true;
		if (!labels.ordinary || !former) return labels.ordinary;
		sole ??= soleOptionColumn(doc);
		return sole.get(makeTranslationUnitId(type, column.field)) === column.uuid;
	}
	for (const column of config.columns) {
		// A worker field never changes source with the tab.
		if (
			column.kind !== "plain" ||
			column.readFrom === "worker-record" ||
			!optionNames.has(column.field)
		)
			continue;
		const hidden = column.visibleInDetail === false;
		const above = !hidden && !column.notOnList && previousTab.get(column.uuid);
		if (column.via && !doc.localization) continue;
		const { details, results, former } = owners(
			mod,
			column,
			hidden && !!doc.localization,
		);
		// Ordinary choice labels on a screen removed from the list
		// still need their old property name when the field comes back.
		const dormant: string[] = [];
		if (results && results !== details && hasLabels(results, column, false))
			dormant.push(results);
		if (
			hidden &&
			details &&
			details !== results &&
			hasLabels(details, column, false)
		)
			dormant.push(details);
		if (
			former &&
			former !== results &&
			former !== details &&
			hasLabels(former, column, true)
		)
			dormant.push(former);
		if (dormant.length) retained.set(column.uuid, dormant);
		if (column.via && !hidden && !above) continue;
		// Hide can leave the field just before its own tab. Offer that
		// move only when the saved labels can identify the way back.
		if (
			above &&
			details &&
			details !== results &&
			hasLabels(details, column, true)
		) {
			const prior = owners(mod, column, false, above).details;
			if (
				prior !== details &&
				(!prior || prior === results || !hasLabels(prior, column, true))
			) {
				guards.set(column.uuid, "restorable");
				continue;
			}
		}
		// Older hides could leave the first field just before its tab.
		// Restore that tab only when its wording would otherwise disappear.
		if (
			former &&
			former !== results &&
			former !== details &&
			hasLabels(former, column, true)
		) {
			// If the preceding tab has its own wording too, neither may
			// displace the other. Results can keep its own labels separately.
			const both =
				details && details !== results && hasLabels(details, column, true);
			guards.set(column.uuid, both ? "both" : "former");
			continue;
		}
		if (!details || (column.via && details === results)) continue;
		types ??= effectiveCaseTypes(doc);
		const property = casePropertyIn(types, details, column.field);
		if (
			!property?.options?.length ||
			(property.data_type !== "single_select" &&
				property.data_type !== "multi_select")
		)
			continue;
		if (!column.via && column.showChoice !== "saved-value") {
			guards.set(column.uuid, "choice");
			if (column.visibleInDetail !== false) continue;
		}
		// Showing saved values leaves earlier labels dormant. Moving a
		// hidden field to a different owner would still lose those labels.
		if (details !== results && hasLabels(details, column, false)) {
			guards.set(column.uuid, hidden ? "saved" : "choice");
		}
	}
	return { guards, retained };
}

/** An ordinary translation can be the last evidence of a hidden field's
 * original tab. Adding a second column anywhere can make that ambiguous. */
export function includeSharedChoiceMenus(
	before: BlueprintDoc,
	after: BlueprintDoc,
	layouts: Set<Uuid>,
) {
	if (!before.localization) return;
	// A translation can be the only evidence that a hidden field was
	// first on its tab. Dropping its language must not change the row.
	if (
		before.localization !== after.localization ||
		before.caseTypes !== after.caseTypes
	) {
		for (const mod of Object.values(before.modules)) {
			const list = mod.caseListConfig;
			if (!list?.detailTabs?.[1] || layouts.has(mod.uuid)) continue;
			if (
				list.columns.some(
					(column) =>
						column.kind === "plain" && column.visibleInDetail === false,
				)
			)
				layouts.add(mod.uuid);
		}
		return;
	}
	// The first extra menu can share a label with the original one.
	// Only skip the lookup when neither layout can have another use.
	if (
		!layouts.size ||
		(before.moduleOrder.length < 2 && after.moduleOrder.length < 2)
	)
		return;
	const names = savedDetailLabels(before.localization).ordinaryNames;
	if (!names.size) return;
	const touched = new Set<string>();
	for (const uuid of layouts) {
		for (const doc of [before, after]) {
			for (const c of doc.modules[uuid]?.caseListConfig?.columns ?? [])
				if (c.kind === "plain" && !c.readFrom && names.has(c.field))
					touched.add(c.field);
		}
	}
	if (!touched.size) return;
	for (const menu of Object.values(before.modules)) {
		const list = menu.caseListConfig;
		if (!list?.detailTabs?.[1] || layouts.has(menu.uuid)) continue;
		if (
			list.columns.some(
				(c) =>
					c.kind === "plain" &&
					!c.readFrom &&
					c.visibleInDetail === false &&
					touched.has(c.field),
			)
		)
			layouts.add(menu.uuid);
	}
}
