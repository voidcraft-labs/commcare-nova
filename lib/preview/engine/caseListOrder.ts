import type { Uuid } from "@/lib/domain/uuid";
// lib/preview/engine/caseListOrder.ts
//
// Preview's copy of a case list's order plan
// (`lib/domain/caseListOrder.ts::caseListOrderPlan`), the one statement of a
// list's fields and order that the HQ JSON and the local suite read too.
// Preview reads it in two places: the Results list's quick filter in the
// browser, which matches every field's text, and the case store's order on
// the server (`caseDataBindingHelpers.ts::buildCaseStoreSortKeys`).
//
// The plan is built with media on: Preview draws an image map's images and
// has no export to leave media out of, and the `mediaOn: true` plan is the
// plan of every production export. It passes no lookup naming, so join texts
// print under `identityLookupWireNaming()`, as the validator's do.

import { caseListOrderOptions } from "@/lib/commcare/suite/case-list/orderPlanOptions";
import { namedTileOrderFields } from "@/lib/commcare/suite/case-list/shortDetail";
import {
	type BlueprintDoc,
	type CaseListConfig,
	type CaseListOrderPlan,
	type CaseListSortLabel,
	type CaseProperty,
	type Column,
	caseListOrderPlan,
	casePropertyOptionOccurrence,
	casePropertyOptionTranslationUnitId,
	caseTypeIn,
	effectiveCaseTypes,
	type LanguageTag,
	type LocalizedValue,
	type Module,
	makeTranslationUnitId,
	printProseTemplate,
	resolveTranslationUnitValue,
	type TranslationUnitId,
} from "@/lib/domain";
import { caseMappingTextUnit } from "@/lib/domain/caseMappingRows";
import { columnRunsOnResults } from "@/lib/domain/expression/detailRowScope";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { moduleFormsReadSearch } from "@/lib/domain/modules";
import { declaredPlatforms, type Platform } from "@/lib/domain/platforms";
import { androidResultCalculation } from "@/lib/domain/searchResultDetail";
import type { CaseListSortChoice } from "../caseListSortMenu";
import { effectivePreviewPlatform, previewPlatformRules } from "../platform";
import type { CaseStoreOrder } from "./caseDataBindingHelpers";
import { caseListFilterLoading } from "./caseListFilterFields";

/**
 * The plan of `mod`'s list over the module's effective case type catalog,
 * with `caseListConfig` in place of the stored list where a caller holds a
 * live one.
 */
export function previewCaseListOrderPlan(
	mod: Module,
	doc: BlueprintDoc,
	caseListConfig: CaseListConfig,
): CaseListOrderPlan {
	const caseProperties = mod.caseType
		? (caseTypeIn(effectiveCaseTypes(doc), mod.caseType)?.properties ?? [])
		: [];
	return caseListOrderPlan(
		caseListConfig,
		caseProperties,
		caseListOrderOptions({ ...mod, caseListConfig }, doc, true),
	);
}

/** The calculations the built case list actually offers and orders by. */
export function previewWorkerCaseListOrderPlan(
	mod: Module,
	doc: BlueprintDoc,
	config: CaseListConfig,
	target: "case" | "search" = "case",
): CaseListOrderPlan {
	const menu = menuWithInheritedCaseSettings(doc, mod.uuid, mod) ?? mod;
	const plan = previewCaseListOrderPlan(menu, doc, config);
	const slots = config.tile?.namedSlots;
	if (slots === undefined) return plan;
	const physical = namedTileOrderFields({
		module: { ...menu, caseListConfig: config },
		moduleIndex: doc.moduleOrder.indexOf(menu.uuid),
		doc,
		target,
	});
	const orders = new Set(physical.map(({ rank }) => rank));
	// HQ stores a hidden field's sort label as its header. CaseTileHelper
	// fills the text slots before moving the sorts by their displayed XPath.
	const labels = new Map<Uuid, CaseListSortLabel>();
	for (const field of plan.fields)
		if (field.hidden && field.rule?.label)
			labels.set(field.column.uuid, field.rule.label);
	return {
		...plan,
		workerSortFields: physical.map(
			({ slot, column, ruleColumn, rank, hasHeading, hasSort }) => ({
				id: slot === undefined ? column : `tile:${slot}:${column}`,
				column,
				ruleColumn,
				rank,
				hasHeading,
				textHeading: slot?.endsWith("Text")
					? (labels.get(column) ?? "column")
					: undefined,
				hasSort,
			}),
		),
		fields: plan.fields.map((field) =>
			field.rule === undefined || orders.has(field.rule.order)
				? field
				: { ...field, rule: undefined },
		),
		carriers: plan.carriers.filter(({ rule }) => orders.has(rule.order)),
		calculations: plan.calculations.filter(({ order }) => orders.has(order)),
	};
}

/** Only fields the worker's short detail kept can read a missing answer.
 * A named layout can drop an unplaced column, append it for sorting or
 * move its sort to a different slot displaying the same formula. */
export function androidSearchListColumns(
	doc: BlueprintDoc,
	menu: Module,
	plan?: CaseListOrderPlan,
) {
	const config = menu.caseListConfig;
	const candidates = (config?.columns ?? []).filter(
		(column): column is Extract<Column, { kind: "calculated" }> =>
			column.kind === "calculated" &&
			columnRunsOnResults(menu, column) &&
			androidResultCalculation(menu, column) !== undefined,
	);
	if (!config?.tile?.namedSlots || !candidates.length) return candidates;
	const fields =
		plan?.workerSortFields ??
		previewWorkerCaseListOrderPlan(
			menu,
			doc,
			config,
			moduleFormsReadSearch(menu) ? "case" : "search",
		).workerSortFields;
	const kept = new Set<Uuid>();
	for (const field of fields ?? []) {
		kept.add(field.column);
		if (field.ruleColumn) kept.add(field.ruleColumn);
	}
	return candidates.filter((column) => kept.has(column.uuid));
}

/**
 * The text a sort key reads in the language Preview shows: an option's
 * label, from its option's translation unit, and an interval column's text,
 * from the column's `text` unit, as the suite's locale variables read them.
 * A unit the committed document does not hold (a live column not yet
 * committed) reads its stored text.
 */
export interface CaseListOrderLocale {
	calculationText(
		column: Extract<Column, { kind: "calculated" }>,
		piece: { uuid: Uuid; label: string },
	): string;
	mappingLabel(
		column: Extract<Column, { kind: "id-mapping" }>,
		index: number,
	): string;
	/** `caseType` is the type whose catalog holds the property, the list's own
	 *  where absent. */
	optionLabel(property: CaseProperty, index: number, caseType?: string): string;
	intervalText(column: Extract<Column, { kind: "interval" }>): string;
}

export function previewCaseListOrderLocale(
	doc: BlueprintDoc,
	caseType: string,
	language: LanguageTag,
): CaseListOrderLocale {
	const textOf = (value: LocalizedValue): string =>
		typeof value === "string" ? value : printProseTemplate(value, doc);
	const translated = (id: TranslationUnitId, stored: LocalizedValue) => {
		try {
			return textOf(resolveTranslationUnitValue(doc, language, id));
		} catch {
			return textOf(stored);
		}
	};
	return {
		calculationText: (column, piece) =>
			translated(
				makeTranslationUnitId(
					"column",
					column.uuid,
					"calculation-text",
					piece.uuid,
				),
				piece.label,
			),
		mappingLabel: (column, index) => {
			const row = column.mapping[index];
			return row
				? translated(
						caseMappingTextUnit(column.uuid, row, "mapping"),
						row.label,
					)
				: "";
		},
		optionLabel: (property, index, optionType = caseType) => {
			const options = property.options ?? [];
			const option = options[index];
			if (option === undefined) return "";
			return translated(
				casePropertyOptionTranslationUnitId(
					optionType,
					property.name,
					option.value,
					casePropertyOptionOccurrence(options, index),
				),
				option.label,
			);
		},
		intervalText: (column) =>
			translated(
				makeTranslationUnitId("column", column.uuid, "text"),
				column.text,
			),
	};
}

/**
 * The order a case store read of `mod`'s list takes: the plan over the live
 * `caseListConfig`, the case type's catalog, and the text its sort keys read
 * in `language`. The Results list's server read and the app test runtime
 * both read their cases in this order, the Results list with the worker's
 * picks in its Sort by (`choice`) first. The worker's platform chooses
 * the entity loader for both ordering and the quick filter.
 */
export function previewCaseStoreOrder(
	mod: Module & { readonly caseType: string },
	doc: BlueprintDoc,
	caseListConfig: CaseListConfig,
	language: LanguageTag,
	choice?: CaseListSortChoice,
	target?: "case" | "search",
	platform: Platform = effectivePreviewPlatform(
		declaredPlatforms(doc),
		undefined,
	),
): CaseStoreOrder {
	const caseTypes = effectiveCaseTypes(doc);
	const plan = previewWorkerCaseListOrderPlan(mod, doc, caseListConfig, target);
	const { sortTextWhen, sortWaits } = previewPlatformRules(platform).listFilter;
	const loading = caseListFilterLoading(plan, caseListConfig, sortTextWhen);
	return {
		plan,
		...(moduleFormsReadSearch(mod) && { inlineSearch: true }),
		...(loading && { normalizeSort: true as const }),
		...(loading &&
			sortWaits === "on-comparison" && { deferSortWaits: true as const }),
		caseProperties: caseTypeIn(caseTypes, mod.caseType)?.properties ?? [],
		caseTypes,
		locale: previewCaseListOrderLocale(doc, mod.caseType, language),
		...(choice !== undefined && { choice }),
	};
}
