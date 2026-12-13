// lib/commcare/suite/case-list/shortDetail.ts
//
// Suite-XML emission for the case-list short detail —
// `<detail id="m{n}_<target>_short">`. Walks
// `module.caseListConfig.columns`, filters by `column.visibleInList`
// (absent ≡ visible), and concatenates one `<field>` per surviving
// column into the surrounding `<detail>` shell.
//
// One emitter, two targets. The `target` parameter
// (`"case"` / `"search"`) selects which of the two CCHQ wire ids
// the same `caseListConfig` projects onto. The emit content is
// identical between the two targets except for three load-bearing
// slots: the `<detail id>` attribute, the column header locale ids,
// and (when calc columns walk cross-case) the `<template>` xpath's
// instance reference. Driven by the orchestrator at
// `commcare-hq/corehq/apps/app_manager/tests/data/suite/search_command_detail.xml`,
// which pins the structural identity between `m0_case_short` and
// `m0_search_short` (same fields, same sort, same column ordering).
//
// The `<detail>` shell carries:
//
//   - `id="m{moduleIndex}_{target}_short"` — the canonical short-
//     detail identifier CCHQ binds entries against. CCHQ's
//     `commcare-hq/corehq/apps/app_manager/id_strings.py::detail`
//     helper returns the same `m{module.id}_{detail_type}` shape
//     for both targets; the surrounding entry's
//     `detail-select="m{N}_case_short"` attribute references the
//     case target, while `<remote-request>`'s `<datum>` references
//     the search target via `detail-select="m{N}_search_short"`.
//
//   - `<title>` references `<locale id="cchq.case"/>`. Nova's compiler
//     registers its value in every emitted app-string table. HQ independently
//     adds the same id when it generates its app strings.
//
//   - One `<field>` per field of the list's order plan
//     (`lib/domain/caseListOrder.ts::caseListOrderPlan`), in the config's
//     exact Results UUID permutation: every column of a list with no tile
//     layout, a column hidden from Results as HQ's `invisible` field, and
//     in a tile list the columns shown on Results. Then one field per
//     carrier, the hidden sort field HQ appends for a rule no stored column
//     takes.
//
// The `<sort>` blocks are resolved once from the plan by
// `sortKeys.ts::planSortNodes` and threaded through the per-column
// emitter via `CaseListEmitContext.sortByUuid`. The per-column emitter
// looks up its directive by `column.uuid` and emits the matching `<sort>`
// block on short detail.
//
// Position counter convention: the 1-based position passed to the
// per-column header-locale composer is the field's index in the short
// detail HQ JSON stores plus one (`CaseListShortField.position`), the
// `column.id + 1` of `commcare-hq/corehq/apps/app_manager/id_strings.py::detail_column_header_locale`,
// which `models/case_list.py::Detail.get_columns` numbers by the stored
// detail's own list. A column hidden from Results is a field of that detail
// and keeps its place; a column that is not on the list, or one a tile list
// hides from Results, is none, and counts in no field's position.
//
// The compiler owns the shared title locale; this emitter returns column
// strings only. Core has no ambient cchq.case mapping.
//
// Search-action element. When the parent module has a
// `caseSearchConfig`, the case-target short detail carries a
// `<action>` child after the `<field>` block — the affordance the
// runtime renders as the "Search Cases" button on top of the case
// list. The action's `auto_launch` attribute carries the wire
// expression CCHQ chooses based on `WireShape.autoLaunch`:
// `false()` when off; when on, the canonical
// `commcare-hq/corehq/apps/app_manager/suite_xml/sections/details.py::AUTO_LAUNCH_EXPRESSIONS`
// expression for a list that selects several cases or one. The `<action>` element only mounts on the
// case-target detail (the `m{N}_case_short` wire id); the search-
// target detail (`m{N}_search_short`) carries no `<action>` because
// the search results screen is itself the action's destination.
// Verified against
// `commcare-hq/corehq/apps/app_manager/tests/data/suite/search_command_detail.xml::detail[@id='m0_case_short']/action`
// (present) and the same fixture's `detail[@id='m0_search_short']`
// (no `<action>` child).

import type { Element } from "domhandler";
import {
	el,
	type WireElementContext,
	xel,
} from "@/lib/commcare/elementBuilders";
import {
	type RewriteControl,
	rewriteWithheld,
} from "@/lib/commcare/emissionRewrites";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import { serializeXml } from "@/lib/commcare/serializeXml";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { toWire } from "@/lib/commcare/xpath/wire/fromExpression";
import {
	caseDbInstance,
	type InstanceDecl,
	InstanceSink,
} from "@/lib/commcare/xpath/wire/instances";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type BlueprintDoc,
	type CaseListConfig,
	type CaseListDeviceLookup,
	type CaseTileGrouping,
	type Column,
	caseListWordingUnitId,
	effectiveCaseTypes,
	imageMapShowsImages,
	type Module,
	moduleMountsCaseListFormAction,
	moduleShowsFormsInMenuAbove,
	type TranslationUnitId,
	type Uuid,
	workerCalculatedListSorts,
} from "@/lib/domain";
import { simplifyForEmission } from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";
import {
	calculatedSortWordingId,
	generatedWordingId,
} from "@/lib/domain/generatedWording";
import { makeTranslationUnitId } from "@/lib/domain/localization";
import {
	activeRetainedMediaPlacements,
	mediaSiteKey,
} from "@/lib/domain/mediaPlacement";
import { resolveSearchResultDetailText } from "@/lib/domain/searchResultDetail";
import {
	type ModuleExpressionContexts,
	moduleExpressionContexts,
} from "../../expressionContext";
import { caseListStepDatumId } from "../../formLinkProjection";
import { projectColumnToDetail } from "../../hqJson/caseList";
import { listIconEndpointId } from "../../listIconAction";
import { commCareLocalization } from "../../localization";
import {
	type AssetManifest,
	requireAssetRef,
} from "../../multimedia/assetWirePath";
import {
	buildActionDisplay,
	type NavigationAudioReference,
	type NavigationImageReference,
} from "../../multimedia/navMenuMedia";
import { placedMediaRef } from "../../multimedia/placedFiles";
import type { ColumnFieldWordOf } from "../../wireIdentity";
import type { WireTermBindings } from "../../xpath/wire/fromExpression";
import {
	buildCalculatedSortField,
	buildCarrierField,
	buildColumnField,
	imageDescriptions,
	instanceRootFor,
	mergeFieldStrings,
	namedTileImageOrderKey,
	rawColumnHeaderLocale,
	suiteMappingCondition,
} from "./columns";
import { detailBindings } from "./detailBindings";
import {
	EMPTY_CASE_LIST_TEXT,
	emptyCaseListTextLocaleId,
	SELECT_TEXT,
	selectTextLocaleId,
} from "./detailTexts";
import {
	deviceLookupArgumentRows,
	deviceLookupResultWire,
	lookupArgumentElement,
	lookupConfidenceColumn,
	lookupConfidenceLocaleId,
} from "./deviceLookup";
import { buildNamedTileFields, type NamedTileOrderField } from "./namedTile";
import { withDetailLoadBehavior } from "./optimizations";
import {
	moduleCaseListOrderPlan,
	shortListPropertyText,
} from "./orderPlanOptions";
import { planSortNodes } from "./sortKeys";
import { buildTileGroupElement } from "./tileGroup";
import type {
	CaseListEmission,
	CaseListEmitContext,
	DetailTarget,
} from "./types";
import { columnOutputWordings } from "./wording";

/**
 * Optional search-action context passed by the orchestrator at
 * `lib/commcare/compiler.ts` when the module has a
 * `caseSearchConfig`. Carries the `WireShape.autoLaunch` flag the
 * orchestrator already computed via `searchWireShape`, plus the
 * optional `searchButtonDisplayCondition` predicate the case-search
 * config carries. When this arg is present, the short-detail emitter
 * renders an `<action>` child after the `<field>` block on the
 * case-target detail; when absent, no `<action>` element is emitted
 * (the case-list-only path for modules without case search).
 *
 * `displayCondition` lands on the `<action relevant>` attribute when
 * set — CCHQ's
 * `commcare-hq/corehq/apps/app_manager/suite_xml/sections/details.py::DetailContributor._get_relevant_expression`
 * puts the search-config's display-condition predicate there to
 * gate visibility of the search affordance. When the predicate is
 * absent, the `relevant` attribute is omitted entirely (CCHQ's
 * default: action always visible).
 */
export interface SearchActionContext {
	readonly autoLaunch: boolean;
	/** The case list selects several cases, so an auto-launch reads the
	 * multi-select expression. */
	readonly multiSelect: boolean;
	readonly displayCondition?: Expression;
}

/**
 * The Register action CCHQ mounts on a module's short details for its
 * `case_list_form` (`DetailContributor.get_case_list_form_action`): it
 * pushes the target form's command, the target entry's computed datums,
 * and `return_to`. `relevant` is present only for a registration offered
 * after a search finds nothing, where it reads the inline results instance
 * (HQ writes it under `FOLLOWUP_FORMS_AS_CASE_LIST_FORM`, the capability the
 * publish path requires); a registration the list always offers has none.
 */
export interface RegisterActionContext {
	/** The offered form's command: `m{H}-f0` in the hidden module of a form
	 *  offered after an empty search, `m{M}-f{K}` in its own menu otherwise. */
	readonly commandId: string;
	/** The screen that lists the host’s forms. */
	readonly returnMenuId: string;
	/** The target entry's non-selection datums, in entry order. */
	readonly datums: readonly { readonly id: string; readonly value: WireExpr }[];
	/** The `<action relevant>` XPath. */
	readonly relevant?: WireExpr;
	/** `case_list_form.m{H}`, the label's locale and its media locales' base. */
	readonly labelLocaleId: string;
	readonly icon?: NavigationImageReference;
	readonly audioLabel?: NavigationAudioReference;
}

/**
 * The `auto_launch` XPath expression CCHQ uses for single-select
 * modules when auto-launch is enabled. Lifted verbatim from
 * `commcare-hq/corehq/apps/app_manager/suite_xml/sections/details.py::AUTO_LAUNCH_EXPRESSIONS["single-select"]`.
 * The `$next_input` reference is a session-scoped variable CCHQ's
 * runtime resolves at evaluation time; Nova represents the variable
 * with a closed tree arm because it is part of CCHQ's runtime
 * vocabulary, not Nova's authoring surface.
 */
const AUTO_LAUNCH_SINGLE_SELECT_EXPR = w.or(
	w.eq(w.nextInputVar(), w.str("")),
	w.eq(
		w.call("count", [
			w.instance(caseDbInstance(), [
				w.step("casedb"),
				w.step("case", [
					w.eq(w.context([w.attr("case_id")]), w.nextInputVar()),
				]),
			]),
		]),
		w.num(0),
	),
);

/**
 * The `auto_launch` XPath expression CCHQ uses for a module whose case
 * list selects several cases (`module.is_multi_select()`, which reads
 * `case_details.short.multi_select`, the flag `hqJson/caseList.ts` writes
 * for `selection.kind === "multiple"`). Lifted from
 * `commcare-hq/corehq/apps/app_manager/suite_xml/sections/details.py::AUTO_LAUNCH_EXPRESSIONS["multi-select"]`
 * and pinned by `tests/test_suite_multi_select_case_list.py::test_multi_select_case_list_auto_launch`.
 * A multi-select screen evaluates it with the chosen cases as the
 * `next_input` instance and sets no `$next_input` variable
 * (`commcare-core/src/cli/java/org/commcare/util/screen/MultiSelectEntityScreen.java::getAutoLaunchEvaluationContext`),
 * so the single-select expression would read an unbound variable there.
 */
const AUTO_LAUNCH_MULTI_SELECT_EXPR = (() => {
	const chosen = () => w.nextInput([w.step("results"), w.step("value")]);
	const unknownChosen = w.nextInput([
		w.step("results"),
		w.step("value", [
			w.eq(
				w.call("count", [
					w.instance(caseDbInstance(), [
						w.step("casedb"),
						w.step("case", [
							w.eq(w.context([w.attr("case_id")]), w.current([w.self()])),
						]),
					]),
				]),
				w.num(0),
			),
		]),
	]);
	return w.or(
		w.eq(w.call("count", [chosen()]), w.num(0)),
		w.gt(w.call("count", [unknownChosen]), w.num(0)),
	);
})();

/**
 * Compose the suite-XML `<detail>` block for one module's case-list
 * short detail. Returns the concatenated XML plus the locale-id →
 * header-string map the surrounding compiler threads into
 * `app_strings.txt`.
 *
 * `doc` is the source `BlueprintDoc`. The order plan reads its case-type
 * catalog for each property's data type and select options, and type
 * checks calculated columns against the same admission set as the
 * validator (declared properties + writer-derived + standard).
 *
 * `target` selects between the two wire ids the same
 * `caseListConfig` projects onto — `"case"` (the local case-list
 * detail) or `"search"` (the search-results detail; emitted only
 * when the parent module has `caseSearchConfig`). The orchestrator
 * at `lib/commcare/compiler.ts` calls this once per active target.
 * Defaults to `"case"` so existing callers (and tests) that don't
 * thread a target stay on the case-list path unchanged.
 *
 * When `module.caseListConfig` is absent OR the module has no case
 * type, the emitter returns a minimal title-only `<detail>` block.
 * The validator's `columnReferences` rule (and its sibling rules)
 * gate non-empty configs against presence of `mod.caseType`, so a
 * populated config without a case type would fail validation
 * upstream — the absence-arm here is the structural fallback.
 */
export function buildShortDetail(args: {
	readonly module: Module;
	readonly moduleIndex: number;
	readonly doc: BlueprintDoc;
	readonly target?: DetailTarget;
	readonly searchAction?: SearchActionContext;
	/** The Register action of a host whose case list offers a registration
	 *  form. HQ writes it on every short detail of the host
	 *  (`DetailContributor.build_detail`), so on both targets. */
	readonly registerAction?: RegisterActionContext;
	/** The case-target rows' source; see `CaseListEmitContext.caseSource`. */
	readonly caseSource?: "casedb" | `results:${string}`;
	readonly assets?: AssetManifest;
	readonly imageMappingLocales?: CaseListEmitContext["imageMappingLocales"];
	/** Preview reads only physical sort fields, without loading any assets. */
	readonly namedTileOrderOnly?: true;
	readonly lookupNaming?: LookupWireNaming;
	/**
	 * The target project space holds `USH_EMPTY_CASE_LIST_TEXT`, so the
	 * detail carries the empty-list text, as HQ's build of the same app
	 * there does.
	 */
	readonly emptyCaseListText?: boolean;
	/** The word the archive's target keeps each column's property under (`CaseListEmitContext.columnFieldWord`). */
	readonly columnFieldWord?: ColumnFieldWordOf;
}): {
	readonly element: Element;
	readonly strings: Record<string, string>;
	readonly translationUnits: Record<string, TranslationUnitId>;
	readonly wordingUnits: Record<string, TranslationUnitId>;
	readonly instances: readonly InstanceDecl[];
	readonly tileOrderFields?: readonly NamedTileOrderField[];
} {
	const { module: mod, moduleIndex, doc } = args;
	const target: DetailTarget = args.target ?? "case";
	const detailId = `m${moduleIndex}_${target}_short`;
	const instances = new InstanceSink();
	const wire: WireElementContext = { mode: { target: "suite" }, instances };
	const expressions = moduleExpressionContexts(
		doc,
		mod.uuid,
		args.lookupNaming,
	);

	// `<action>` lives only on the case-target detail per the
	// canonical fixture. A `searchAction` arg passed alongside
	// `target: "search"` would be a logic error at the orchestrator
	// (the search-target detail is the action's destination, not
	// its host); the emitter ignores the arg defensively.
	const showsActions = !moduleShowsFormsInMenuAbove(mod);
	const searchAction =
		target === "case" && showsActions ? args.searchAction : undefined;
	const register =
		!moduleMountsCaseListFormAction(mod) || args.registerAction === undefined
			? undefined
			: buildRegisterActionBlock(args.registerAction, wire, args.assets);
	const texts = detailTexts(
		moduleIndex,
		args.emptyCaseListText === true,
		mod.caseType ? mod.caseListConfig : undefined,
		mod.uuid,
	);

	// Early-exit shape: no caseListConfig OR no case type. The
	// resulting detail still carries a title — CCHQ's
	// `commcare-hq/corehq/apps/app_manager/suite_xml/xml_models.py::Detail`
	// model declares `title` as a non-optional `NodeField`, so a
	// zero-field detail still emits the `<title>` element.
	if (!mod.caseType || !mod.caseListConfig) {
		return {
			element: buildDetailShell(
				detailId,
				[],
				searchAction,
				register?.element,
				undefined,
				texts.elements,
				moduleIndex,
				expressions,
				wire,
				args.lookupNaming,
			),
			strings: { ...texts.strings, ...register?.strings },
			translationUnits: { ...texts.translationUnits },
			wordingUnits: {},
			instances: instances.declarations(),
		};
	}

	const config = mod.caseListConfig;
	const alternateColumns = new Map(
		config.columns.flatMap((column) =>
			column.kind !== "calculated" &&
			config.tile?.alternatePropertyColumns?.includes(column.uuid)
				? [
						[
							column.uuid,
							shortListPropertyText(mod, column, column.field),
						] as const,
					]
				: [],
		),
	);
	const columnFieldWord: ColumnFieldWordOf = (column, screen) =>
		args.columnFieldWord?.(column, screen) ??
		(screen === "short" ? alternateColumns.get(column) : undefined);
	const caseTypes = effectiveCaseTypes(doc);
	const caseProperties =
		caseTypes.find((type) => type.name === mod.caseType)?.properties ?? [];
	const mediaInOrder =
		args.assets !== undefined || args.namedTileOrderOnly === true;
	const plan = moduleCaseListOrderPlan(
		mod,
		doc,
		mediaInOrder,
		args.lookupNaming,
		args.columnFieldWord,
	);

	const ctx: CaseListEmitContext = {
		searchResultModule: mod,
		detailBindings: detailBindings(doc, mod),
		wire,
		moduleIndex,
		sortByUuid: new Map(),
		detailKind: "short",
		optimizations: mod.caseListConfig?.optimizations === true,
		target,
		...(args.caseSource !== undefined && { caseSource: args.caseSource }),
		caseProperties,
		caseType: mod.caseType,
		caseTypes,
		proseDoc: doc,
		listIconEndpointId: (uuid) => listIconEndpointId(doc, uuid),
		resultDetailText: (column) => {
			const branch = column.searchResultDetail;
			if (target === "search" && branch && "onList" in branch && branch.onList)
				return resolveSearchResultDetailText(doc, mod, column, branch);
		},
		expressions,
		...(config.tile !== undefined && { tileLayout: config.tile }),
		...(args.assets && { assets: args.assets }),
		...(args.imageMappingLocales && {
			imageMappingLocales: args.imageMappingLocales,
		}),
		...(args.lookupNaming && { lookupNaming: args.lookupNaming }),
		columnFieldWord,
	};

	const sortNodes = planSortNodes(
		plan,
		instanceRootFor({ target, caseSource: args.caseSource }),
		(uuid, row, field) => suiteMappingCondition(uuid, row, field, ctx),
	);
	const fieldContext = { ...ctx, sortByUuid: sortNodes.byUuid };
	const fields: Element[] = [];
	const namedFields: {
		uuid: Column["uuid"];
		element: Element;
		format: string;
		rawHeader?: string;
		sortKey?: string;
	}[] = [];
	const localization = config.tile?.namedSlots && commCareLocalization(doc);
	const strings: Record<string, string> = {
		...texts.strings,
		...register?.strings,
	};
	const translationUnits: Record<string, TranslationUnitId> = {
		...texts.translationUnits,
	};
	const wordingUnits: Record<string, TranslationUnitId> = {};

	// Walk the plan's fields, which keep the config's exact Results UUID
	// permutation. A shown field's header locale takes its 1-based position
	// in the short detail HQ JSON stores, as HQ's build numbers it; a field
	// hidden from Results has no locale. Long detail numbers its own stored
	// detail instead.
	for (const field of plan.fields) {
		const emission = buildColumnField({
			column: field.column,
			position: field.position + 1,
			ctx: fieldContext,
			hidden: field.hidden,
			...(field.hidden &&
				field.rule?.label !== undefined && { sortLabel: field.rule.label }),
		});
		if (localization) {
			const format = projectColumnToDetail(
				field.column,
				{
					doc,
					mod,
					localization,
					expressions,
					caseTypes,
					caseProperties,
					assets: args.assets,
					mediaOn: args.assets !== undefined,
					lookupNaming: args.lookupNaming,
					columnFieldWord: args.columnFieldWord,
				},
				"results",
			).format;
			const rawHeader =
				field.hidden &&
				config.tile?.rawSlots?.some(
					(slot) => config.tile?.namedSlots?.[slot] === field.column.uuid,
				)
					? rawColumnHeaderLocale(field.column, field.position + 1, ctx)
					: undefined;
			if (rawHeader && !field.rule?.label) {
				strings[rawHeader] = field.column.header;
				const base = makeTranslationUnitId(
					"column",
					field.column.uuid,
					"header",
				);
				translationUnits[rawHeader] = base;
				// The named template prints this locale even though the stored
				// Results field is invisible. Image positions never print it.
				if (
					config.tile?.rawSlots?.some(
						(slot) =>
							slot.endsWith("Text") &&
							config.tile?.namedSlots?.[slot] === field.column.uuid,
					)
				)
					Object.assign(
						wordingUnits,
						columnOutputWordings(field.column.uuid, target, "short", {
							[rawHeader]: base,
						}),
					);
			}
			namedFields.push({
				...(rawHeader && { rawHeader }),
				uuid: field.column.uuid,
				element: emission.element,
				format: field.hidden ? "invisible" : format,
				...(!field.hidden &&
					field.column.kind === "image-map" &&
					imageMapShowsImages(field.column, mediaInOrder) && {
						sortKey: namedTileImageOrderKey(field.column, ctx),
					}),
			});
		}
		fields.push(emission.element);
		if (!field.hidden)
			for (const key of imageDescriptions(
				field.column,
				field.position + 1,
				ctx,
			)) {
				wordingUnits[key.localeId] = key.id;
				ctx.imageMappingLocales?.set(key.imageLocaleId, key.imageLocale);
			}
		mergeFieldStrings(strings, translationUnits, emission);
		Object.assign(
			wordingUnits,
			columnOutputWordings(
				field.rule?.label?.column ?? field.column.uuid,
				target,
				"short",
				emission.translationUnits,
			),
		);
	}
	for (const { carrier, directive } of sortNodes.carriers) {
		const emission = buildCarrierField(
			carrier,
			directive,
			{ target, moduleIndex, caseSource: args.caseSource },
			wire,
		);
		if (localization)
			namedFields.push({
				uuid: carrier.column,
				element: emission.element,
				format: "invisible",
			});
		fields.push(emission.element);
		mergeFieldStrings(strings, translationUnits, emission);
		if (carrier.rule.label)
			Object.assign(
				wordingUnits,
				columnOutputWordings(
					carrier.rule.label.column,
					target,
					"short",
					emission.translationUnits,
				),
			);
	}

	if (config.deviceLookup?.resultHeading !== undefined) {
		const locale = lookupConfidenceLocaleId(moduleIndex);
		strings[locale] = config.deviceLookup.resultHeading;
		translationUnits[locale] = caseListWordingUnitId(mod.uuid, "lookup");
		wordingUnits[locale] = generatedWordingId(mod.uuid, "lookupResultHeading");
	}

	const tileCalculations = new Set(workerCalculatedListSorts(config, plan));
	for (const calc of plan.calculations) {
		const emission = buildCalculatedSortField(calc, ctx);
		fields.push(emission.element);
		if (localization && tileCalculations.has(calc))
			namedFields.push({
				uuid: calc.sort.uuid,
				element: emission.element,
				format: "invisible",
				sortKey: "",
			});
		mergeFieldStrings(strings, translationUnits, emission);
		for (const key of Object.keys(emission.translationUnits))
			wordingUnits[key] = calculatedSortWordingId(
				calc.sort.uuid,
				target === "search",
			);
	}

	const tile =
		config.tile?.namedSlots &&
		buildNamedTileFields(config.tile.namedSlots, namedFields);
	return {
		element: withDetailLoadBehavior(
			buildDetailShell(
				detailId,
				tile?.elements ?? fields,
				searchAction,
				register?.element,
				config.tile?.grouping,
				texts.elements,
				moduleIndex,
				expressions,
				wire,
				args.lookupNaming,
				config.deviceLookup,
				args.assets,
				caseListStepDatumId(doc, mod.uuid),
				config.deviceLookup?.icon &&
					activeRetainedMediaPlacements(doc).get(
						mediaSiteKey({ kind: "lookup", owner: mod.uuid }),
					)?.sourcePath,
			),
			config,
			config.columns.filter(
				(column) => column.visibleInList !== false && column.notOnList !== true,
			),
		),
		strings,
		translationUnits,
		wordingUnits,
		instances: instances.declarations(),
		...(tile && { tileOrderFields: tile.workerFields }),
	};
}

/** Results and Sort by use the physical fields of a built named tile.
 * The same displayed XPath can move a sort to an earlier slot. */
export function namedTileOrderFields(
	args: Parameters<typeof buildShortDetail>[0],
): readonly NamedTileOrderField[] {
	return (
		buildShortDetail({ ...args, namedTileOrderOnly: true }).tileOrderFields ??
		[]
	);
}

/**
 * String adapter — serializes `buildShortDetail`'s Element for callers
 * that assert against the rendered XML string (the test surface).
 * `compileCcz` itself calls `buildShortDetail` directly.
 */
export function emitShortDetail(args: {
	readonly module: Module;
	readonly moduleIndex: number;
	readonly doc: BlueprintDoc;
	readonly target?: DetailTarget;
	readonly searchAction?: SearchActionContext;
}): CaseListEmission {
	const { element, strings, translationUnits, instances } =
		buildShortDetail(args);
	return { xml: serializeXml(element), strings, translationUnits, instances };
}

/**
 * The texts HQ's build gives a short detail, with their app strings: the
 * select button's on every short detail, the empty list's where the target
 * holds `USH_EMPTY_CASE_LIST_TEXT`. A case list's own text is its unit's in
 * each language; otherwise HQ's model default, Nova's own system copy, which
 * every language takes verbatim.
 */
function detailTexts(
	moduleIndex: number,
	emptyCaseListText: boolean,
	config: CaseListConfig | undefined,
	moduleUuid: Uuid,
): {
	readonly elements: readonly Element[];
	readonly strings: Readonly<Record<string, string>>;
	readonly translationUnits: Readonly<Record<string, TranslationUnitId>>;
} {
	const selectId = selectTextLocaleId(moduleIndex);
	const emptyId = emptyCaseListTextLocaleId(moduleIndex);
	const translationUnits: Record<string, TranslationUnitId> = {};
	if (config?.selectButtonText !== undefined)
		translationUnits[selectId] = caseListWordingUnitId(moduleUuid, "select");
	if (emptyCaseListText && config?.emptyText !== undefined)
		translationUnits[emptyId] = caseListWordingUnitId(moduleUuid, "empty");
	return {
		elements: [
			el("select_text", {}, [el("text", {}, [el("locale", { id: selectId })])]),
			...(emptyCaseListText
				? [
						el("no_items_text", {}, [
							el("text", {}, [el("locale", { id: emptyId })]),
						]),
					]
				: []),
		],
		strings: {
			[selectId]: config?.selectButtonText ?? SELECT_TEXT,
			...(emptyCaseListText && {
				[emptyId]: config?.emptyText ?? EMPTY_CASE_LIST_TEXT,
			}),
		},
		translationUnits,
	};
}

/**
 * Build the surrounding `<detail>` Element. The title routes through
 * the compiler-registered `cchq.case` locale; the field Elements slot in between
 * the title and the optional `<action>`.
 *
 * When `searchAction` is supplied (the case-target detail of a
 * search-enabled module), an `<action>` Element is appended after the
 * `<field>` block. The action mounts only on the case target;
 * search-target details never carry an action child, so the caller
 * passes `searchAction: undefined` for the search target.
 *
 * `texts` (`detailTexts`) close the detail, where HQ's built suites hold
 * them: HQ assigns both after it builds the detail's fields, actions and
 * tile group (`DetailContributor.build_detail`).
 */
function buildDetailShell(
	detailId: string,
	fields: readonly Element[],
	searchAction: SearchActionContext | undefined,
	registerAction: Element | undefined,
	grouping: CaseTileGrouping | undefined,
	texts: readonly Element[],
	moduleIndex: number,
	expressions: ModuleExpressionContexts,
	wire: WireElementContext,
	lookupNaming?: LookupWireNaming,
	deviceLookup?: CaseListDeviceLookup,
	assets?: AssetManifest,
	lookupDatumId?: WireTermBindings["datumId"],
	lookupImageSource?: string,
): Element {
	const titleEl = el("title", {}, [
		el("text", {}, [el("locale", { id: "cchq.case" })]),
	]);
	const children: Element[] = [titleEl];
	if (deviceLookup !== undefined) {
		// HQ writes lookup arguments and result keys into this detail without
		// using either to declare instances on the entry that opens it.
		const lookupWire: WireElementContext = {
			mode: wire.mode,
			instances: new InstanceSink(),
		};
		children.push(
			el(
				"lookup",
				{
					action: deviceLookup.action,
					name: deviceLookup.label,
					...(deviceLookup.icon !== undefined &&
						assets !== undefined && {
							image:
								placedMediaRef(deviceLookup.icon, lookupImageSource, assets) ??
								requireAssetRef(
									deviceLookup.icon,
									assets,
									"case-list lookup icon",
								),
						}),
					auto_launch: String(deviceLookup.automatic === true),
				},
				[
					...deviceLookupArgumentRows(
						deviceLookup,
						expressions,
						"suite",
						lookupNaming,
						lookupDatumId,
					).map((row) => lookupArgumentElement(row, lookupWire)),
					...deviceLookup.responses.map((key) => el("response", { key })),
					...(deviceLookup.resultHeading === undefined
						? []
						: [
								lookupConfidenceColumn(
									moduleIndex,
									lookupWire,
									deviceLookupResultWire(
										deviceLookup,
										expressions,
										"suite",
										lookupNaming,
										lookupDatumId,
									),
								),
							]),
				],
			),
		);
	}
	children.push(...fields);
	// HQ adds the register action before the search action
	// (`DetailContributor.build_detail`: `add_register_action`, then
	// `get_case_search_action`).
	if (registerAction !== undefined) children.push(registerAction);
	if (searchAction !== undefined) {
		children.push(
			buildSearchActionBlock(
				searchAction,
				moduleIndex,
				expressions,
				wire,
				lookupNaming,
			),
		);
	}
	if (grouping !== undefined)
		children.push(buildTileGroupElement(grouping, wire));
	children.push(...texts);
	return el("detail", { id: detailId }, children);
}

/**
 * The Register action's bytes, pinned to
 * `commcare-hq/corehq/apps/app_manager/tests/data/case_list_form/case-list-form-suite.xml`
 * plus the `relevant` partial of `tests/test_case_list_form.py`:
 * `<action relevant?><display><text><locale id="case_list_form.m{H}"/></text>
 * <text form="image">…</text>?<text form="audio">…</text>?</display>
 * <stack><push><command/><datum…/><datum id="return_to"/></push></stack></action>`,
 * with the media locales it adds to the app strings. `return_to` is the
 * host's menu id (`id_strings.py::menu_id`). A tiled list can display the
 * action even when its forms stand on the menu above.
 */
function buildRegisterActionBlock(
	action: RegisterActionContext,
	wire: WireElementContext,
	assets: AssetManifest | undefined,
): { readonly element: Element; readonly strings: Record<string, string> } {
	const display = buildActionDisplay(
		action.labelLocaleId,
		action.icon,
		action.audioLabel,
		assets,
		`register action ${action.labelLocaleId}`,
	);
	const element = xel(
		"action",
		{
			xpath: action.relevant === undefined ? {} : { relevant: action.relevant },
		},
		wire,
		[
			display.node,
			el("stack", {}, [
				el("push", {}, [
					xel("command", { xpath: { value: w.str(action.commandId) } }, wire),
					...action.datums.map((datum) =>
						xel(
							"datum",
							{ attributes: { id: datum.id }, xpath: { value: datum.value } },
							wire,
						),
					),
					xel(
						"datum",
						{
							attributes: { id: "return_to" },
							xpath: { value: w.str(action.returnMenuId) },
						},
						wire,
					),
				]),
			]),
		],
	);
	return { element, strings: display.strings };
}

/**
 * Build the `<action>` Element CCHQ mounts on `m{N}_case_short` when
 * the module has a case-search config. The element renders as the
 * search button at the top of the case list. CCHQ's runtime fires the
 * action's `<stack>` push frame to navigate into the search command
 * (`search_command.{m}`) when the user activates the action.
 *
 * The `auto_launch` attribute carries an XPath expression. CCHQ's
 * convention from `details.py::AUTO_LAUNCH_EXPRESSIONS`: `false()`
 * when off; when on, the multi-select expression for a case list that
 * selects several cases and the single-select expression `$next_input = '' or
 * count(instance('casedb')/casedb/case[@case_id=$next_input]) = 0`
 * otherwise, as `_get_auto_launch_expression` chooses by
 * `module.is_multi_select()`.
 *
 * `redo_last="false"` ships unconditionally. CCHQ's
 * `commcare-hq/corehq/apps/app_manager/suite_xml/sections/details.py::DetailContributor._get_action_kwargs`
 * binds `redo_last` to its `in_search` parameter; the `<action>` here
 * mounts only on the case-target detail (`m{N}_case_short`), where
 * `in_search=False`. Verified against
 * `commcare-hq/corehq/apps/app_manager/tests/data/suite/search_command_detail.xml::detail[@id='m0_case_short']/action`.
 *
 * `relevant` carries the search-button display-condition predicate
 * when authored. The on-device XPath emitter produces the wire string
 * the runtime evaluates against the casedb / session instances; the
 * serializer handles attribute-value escaping at render time so the
 * raw XPath flows straight through.
 */
function buildSearchActionBlock(
	searchAction: SearchActionContext,
	moduleIndex: number,
	expressions: ModuleExpressionContexts,
	wire: WireElementContext,
	lookupNaming?: LookupWireNaming,
): Element {
	const moduleId = `m${moduleIndex}`;
	const autoLaunchExpr = !searchAction.autoLaunch
		? w.call("false", [])
		: searchAction.multiSelect
			? AUTO_LAUNCH_MULTI_SELECT_EXPR
			: AUTO_LAUNCH_SINGLE_SELECT_EXPR;

	// The single-select action's XPath attributes are distinct from its
	// literal redo_last flag.
	const actionExpressions: { auto_launch: WireExpr; relevant?: WireExpr } = {
		auto_launch: autoLaunchExpr,
	};
	if (searchAction.displayCondition !== undefined) {
		actionExpressions.relevant = searchActionRelevant(
			searchAction.displayCondition,
			expressions,
			lookupNaming,
		);
	}

	return xel(
		"action",
		{ attributes: { redo_last: "false" }, xpath: actionExpressions },
		wire,
		[
			el("display", {}, [
				el("text", {}, [el("locale", { id: `case_search.${moduleId}` })]),
			]),
			el("stack", {}, [
				el("push", {}, [
					el("mark", {}),
					xel(
						"command",
						{ xpath: { value: w.str(`search_command.${moduleId}`) } },
						wire,
					),
				]),
			]),
		],
	);
}

/**
 * The search action's `relevant`, the search button's condition.
 * `simplifyForEmission` strips any redundant boolean identity (a `match-all`
 * left inside an authored `and`) so the expression carries no `true() and …`
 * conjunct, the same normalization the filter surfaces and the HQ JSON
 * `search_button_display_condition` apply; where `rewrites` withholds
 * `filter-identities-dropped`, it prints as stored.
 */
export function searchActionRelevant(
	condition: Expression,
	expressions: ModuleExpressionContexts,
	lookupNaming?: LookupWireNaming,
	rewrites?: RewriteControl,
): WireExpr {
	return toWire(
		rewriteWithheld(rewrites, "filter-identities-dropped")
			? condition
			: simplifyForEmission(condition),
		{
			target: "suite",
			types: expressions({ slot: "search_button_display_condition" }),
			bindings:
				lookupNaming === undefined
					? {}
					: { lookup: { naming: lookupNaming, instanceScope: "suite" } },
			...(rewrites === undefined ? {} : { rewrites }),
		},
	);
}
