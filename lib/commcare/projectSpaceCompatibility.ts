/**
 * BlueprintDoc → CommCare HQ project-space compatibility projection.
 *
 * Public consumers see only semantic capabilities from `lib/publish`. This
 * emission-boundary module is the private join between those capabilities and
 * the exact HQ settings/runtime probes that establish them.
 */

import {
	afterEmptySearchRegistrationFormOf,
	type BlueprintDoc,
	CONNECT_ROLE_LABELS,
	captureLinkSavedBy,
	caseListColumnTextShows,
	effectiveCaseSearchConfig,
	type Field,
	type Module,
	operationCaseType,
	operationSavesOnlyChanged,
	proseSurfaceReads,
	searchPromptHasInactiveStartingValue,
	searchPromptStartingExpression,
	targetConditionUses,
	tileCellFor,
	type Uuid,
} from "@/lib/domain";
import { caseContextLine } from "@/lib/domain/caseFormContext";
import { relationDestinationCaseType } from "@/lib/domain/expression/rewrite";
import type { Expression, Term } from "@/lib/domain/expression/types";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	firstAdditionalRecordTypeLostOnEditorSave,
	projectSearchOf,
	searchInputRequestKey,
	standaloneSearchResultTypeScope,
} from "@/lib/domain/modules";
import {
	type ProjectSpaceAdvisoryUse,
	type ProjectSpaceCapabilityUse,
	type ProjectSpaceCompatibilityReport,
	projectSpaceAdvisoryUse,
	projectSpaceCapabilityUse,
	projectSpaceCompatibilityForUnknownTarget,
} from "@/lib/publish/projectSpaceCompatibility";
import { hostLowersCaseListRegistration } from "./emissionPlan";
import { moduleExpressionContexts } from "./expressionContext";
import {
	caseListStepDatumId,
	moduleCaseTypeForActions,
	parentSelectModuleUuid,
} from "./formLinkProjection";
import { addressSearchFormReasons } from "./planPrivileges";
import { sameTypeBasicChildCases } from "./sameTypeChildCases";
import { moduleUsesInlineSearch } from "./suite/case-search/inlineSearch";
import { readSearchFilterTarget } from "./suite/case-search/nativeFilters";
import { includeSearchHierarchy } from "./suite/case-search/relatedCaseProjection";
import {
	searchInputIsSingleDate,
	searchInputSuppressesAutoMatch,
} from "./suite/case-search/searchPrompts";
import { xpathQueryUsesRelatedLookup } from "./suite/case-search/xpathQuery";
import { domainFeatureFlag } from "./surface/gates";

export * from "@/lib/publish/projectSpaceCompatibility";

export type HqPrivateFeatureFlagId =
	| "deep-links"
	| "case-search-base"
	| "advanced-case-search"
	| "project-search"
	| "commcare-connect"
	| "attachment-links"
	| "no-matches-registration"
	| "large-search-performance"
	| "related-case-lookups"
	| "case-tiles"
	| "detail-tab-rows"
	| "case-form-context"
	| "empty-case-list-text"
	| "case-list-optimizations"
	| "case-list-icon-actions"
	| "case-list-lookup"
	| "case-list-biometric-lookup"
	| "custom-case-tiles"
	| "calculated-case-order"
	| "save-only-edited-answers"
	| "same-type-links-dropped";

/** Private input to the low-level HQ probe. Never serialize this object. */
export interface HqPrivateFeatureFlagRequirement {
	readonly id: HqPrivateFeatureFlagId;
	readonly slug: string;
	readonly namespace: "domain";
}

/**
 * The HQ toggle (`corehq/toggles/__init__.py`) behind each flag the probe
 * checks. Each flag's slug and namespace come from that toggle's gate entry.
 * A plan names a flag the app needs on in `featureFlags` and one it needs off
 * in `featureFlagsOff`.
 */
export const HQ_PRIVATE_FEATURE_FLAG_SYMBOLS = {
	"deep-links": "SESSION_ENDPOINTS",
	"case-search-base": "SYNC_SEARCH_CASE_CLAIM",
	"advanced-case-search": "CASE_SEARCH_ADVANCED",
	"project-search": "CASE_SEARCH_ENDPOINTS",
	"commcare-connect": "COMMCARE_CONNECT",
	"attachment-links": "VIEW_FORM_ATTACHMENT",
	"no-matches-registration": "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
	"large-search-performance": "CUSTOM_PROPERTIES",
	"related-case-lookups": "CASE_SEARCH_RELATED_LOOKUPS",
	"case-tiles": "CASE_LIST_TILE",
	"detail-tab-rows": "DETAIL_LIST_TAB_NODESETS",
	"case-form-context": "SHOW_PERSIST_CASE_CONTEXT_SETTING",
	"empty-case-list-text": "USH_EMPTY_CASE_LIST_TEXT",
	"case-list-optimizations": "CASE_LIST_OPTIMIZATIONS",
	"case-list-icon-actions": "CASE_LIST_CLICKABLE_ICON",
	"case-list-lookup": "CASE_LIST_LOOKUP",
	"case-list-biometric-lookup": "BIOMETRIC_INTEGRATION",
	"custom-case-tiles": "CASE_LIST_TILE_CUSTOM",
	"calculated-case-order": "SORT_CALCULATION_IN_CASE_LIST",
	"save-only-edited-answers": "SAVE_ONLY_EDITED_FORM_FIELDS",
	"same-type-links-dropped": "DONT_INDEX_SAME_CASETYPE",
} as const satisfies Record<HqPrivateFeatureFlagId, string>;

/* Resolved when the module loads, so a flag whose gate entry is missing or
 * cannot be probed fails every importer (and its tests) at once, rather than
 * only the compile or publish route whose document happens to need it. */
const HQ_PRIVATE_FEATURE_FLAGS = Object.fromEntries(
	(
		Object.entries(HQ_PRIVATE_FEATURE_FLAG_SYMBOLS) as [
			HqPrivateFeatureFlagId,
			string,
		][]
	).map(([id, symbol]) => {
		const flag = domainFeatureFlag(symbol);
		return [id, { id, slug: flag.slug, namespace: flag.namespace }];
	}),
) as Readonly<Record<HqPrivateFeatureFlagId, HqPrivateFeatureFlagRequirement>>;

/**
 * The flag the publish probe names for `id`, with the slug and namespace of
 * its toggle's gate entry. A reader that needs one flag of a project space
 * asks for it here, so the request spells the flag exactly as the probe does.
 */
export function hqPrivateFeatureFlag(
	id: HqPrivateFeatureFlagId,
): HqPrivateFeatureFlagRequirement {
	return HQ_PRIVATE_FEATURE_FLAGS[id];
}

export type HqProjectSpaceRuntimeProbe = "case-search";

export interface HqProjectSpaceCapabilityProbePlan {
	readonly capability: ProjectSpaceCapabilityUse;
	/** Flags the project space must have on. */
	readonly featureFlags: readonly HqPrivateFeatureFlagRequirement[];
	/** Flags the project space must have off. */
	readonly featureFlagsOff: readonly HqPrivateFeatureFlagRequirement[];
	/** When supplied, at least one of these flags must be on. */
	readonly featureFlagsAny?: readonly HqPrivateFeatureFlagRequirement[];
	readonly runtimeProbes: readonly HqProjectSpaceRuntimeProbe[];
}

export interface HqProjectSpaceAdvisoryProbePlan {
	readonly advisory: ProjectSpaceAdvisoryUse;
	readonly featureFlags: readonly HqPrivateFeatureFlagRequirement[];
	readonly featureFlagsOff: readonly HqPrivateFeatureFlagRequirement[];
	/** When supplied, at least one of these flags must be on. */
	readonly featureFlagsAny?: readonly HqPrivateFeatureFlagRequirement[];
	readonly runtimeProbes: readonly HqProjectSpaceRuntimeProbe[];
}

export interface HqProjectSpaceCompatibilityProbePlan {
	readonly capabilities: readonly HqProjectSpaceCapabilityProbePlan[];
	readonly advisories: readonly HqProjectSpaceAdvisoryProbePlan[];
}

/**
 * Why a module's effective Search needs HQ's advanced case search setting,
 * one reason per shape; empty where it needs none. Without the setting HQ
 * omits `<prompt default>` (`feature_support.py::enable_default_value_expression`),
 * and its Case List page offers none of the other shapes
 * (`templates/app_manager/partials/modules/bootstrap5/case_search_properties.html`,
 * `case_search_property.html`). The same editor keeps an existing request
 * order with the setting off, and the build still sends that order.
 * A search's own filter (`_xpath_query`), the zero-input `match-all()`
 * included, adds nothing: HQ's Case List page offers and keeps a default
 * filter for every project space.
 */
export function advancedCaseSearchReasons(module: Module): string[] {
	const config = effectiveCaseSearchConfig(module);
	if (config === undefined) return [];
	const inputs = module.caseListConfig?.searchInputs ?? [];
	const reasons: string[] = [];
	if (config.searchOnClear === true)
		reasons.push(
			"Clearing Search requests fresh results on a desktop Web Apps screen.",
		);
	if (effectiveCaseSearchConfig(module)?.relatedRecordIdProperty) {
		reasons.push(
			"A search includes the record named by a property of each match.",
		);
	}
	if (
		inputs.some(
			(input) =>
				input.kind !== "address" &&
				input.kind !== "hidden" &&
				searchPromptStartingExpression(input) !== undefined,
		)
	) {
		reasons.push("A Search field starts with a suggested value.");
	}
	if (
		inputs.some(
			(input) =>
				input.kind === "address" &&
				searchPromptStartingExpression(input) !== undefined,
		)
	) {
		reasons.push(
			"An address field has a starting value for Search calculations.",
		);
	}
	if (
		inputs.some(
			(input) =>
				input.kind === "hidden" &&
				searchPromptStartingExpression(input) !== undefined,
		)
	) {
		reasons.push(
			"A Search screen carries a hidden value worked out when it opens.",
		);
	}
	if (moduleUsesInlineSearch(module)) {
		reasons.push("The menu's forms read the search.");
	}
	if (
		inputs.some(
			(input) => input.kind !== "hidden" && input.type === "checkboxes",
		)
	)
		reasons.push("A Search field lets workers tick several choices.");
	if (inputs.some(searchInputIsSingleDate)) {
		reasons.push("A Search field takes one date.");
	}
	if (
		inputs.some(
			(input) =>
				input.kind !== "hidden" && searchInputSuppressesAutoMatch(input),
		)
	) {
		reasons.push("A Search field is matched by a rule Nova writes.");
	}
	return reasons;
}

/**
 * Why a module's effective Search needs HQ's related-case lookups, one
 * reason per arm; empty where it needs none. Without the setting HQ's case
 * search refuses a query that reads related cases
 * (`case_search/filter_dsl.py::_require_related_lookups_flag`), and HQ's
 * build adds such a query itself for a menu whose forms read the search
 * (CommCare's inline search) and that follows a
 * parent case chosen first
 * (`util.py::module_uses_inline_search_with_parent_relationship_parent_select`).
 */
function relatedCaseSearchReasons(doc: BlueprintDoc, module: Module): string[] {
	const list = module.caseListConfig;
	if (effectiveCaseSearchConfig(module) === undefined || list === undefined) {
		return [];
	}
	const expressions = moduleExpressionContexts(doc, module.uuid);
	const reasons: string[] = [];
	const service = projectSearchOf(
		menuWithInheritedCaseSettings(doc, module.uuid) ?? module,
	);
	const nativeTargets = [
		...(list.searchFilters ?? []).flatMap((row) =>
			"target" in row ? [row.target] : [],
		),
		...list.searchInputs.flatMap((input) => {
			if (
				service !== undefined ||
				searchInputSuppressesAutoMatch(input) ||
				("type" in input && input.type === "date-range" && !input.allowBlank)
			)
				return [];
			const target = readSearchFilterTarget(searchInputRequestKey(input));
			return target ? [target] : [];
		}),
	];
	if (
		nativeTargets.some(
			(target) =>
				"ancestors" in target &&
				target.ancestors &&
				!(target.kind === "attribute" && target.attribute === "id"),
		) ||
		xpathQueryUsesRelatedLookup(
			list,
			module.caseType,
			expressions,
			caseListStepDatumId(doc, module.uuid),
		)
	) {
		reasons.push("A Search filter looks at related cases.");
	}
	if (
		includeSearchHierarchy(
			list,
			expressions,
			effectiveCaseSearchConfig(module)?.relatedRecords,
		)
	) {
		reasons.push("A case list shows values from related cases.");
	}
	if (
		moduleUsesInlineSearch(module) &&
		parentSelectModuleUuid(doc, module.uuid) !== undefined
	) {
		reasons.push(
			"A menu whose forms read the search follows a parent case chosen first.",
		);
	}
	return reasons;
}

/**
 * Whether a case list draws each case as a tile: some column has a cell,
 * the test the HQ JSON emitter makes before it writes `case_tile_template`.
 * Every Nova tile is `custom`, which HQ's Case List page offers and keeps
 * only under both tile settings
 * (`static/app_manager/js/details/bootstrap5/screen.js`).
 */
function moduleHasCaseTiles(module: Module): boolean {
	const list = module.caseListConfig;
	if (list?.tile === undefined) return false;
	return list.columns.some(
		(column) => tileCellFor(column, list.tile) !== undefined,
	);
}

/** Where a link write lands. Null means the worker's restored link determines the type. */
export interface LinkWriteDestination {
	readonly caseType: string | null;
	readonly property: string;
}

/**
 * Every link write's landing `(caseType, property)`, in document order and
 * each once. A link write is a case operation's write whose value is the
 * `capture-link` of a capture question, directly or through a Hidden Value. It lands on the operation's case
 * type (the module's, for the own arm) or on the ancestor its `via` reaches.
 * A write that follows the worker's saved link without assuming its type
 * can deliver the URL to any retained case with that connection.
 */
export function linkWriteDestinations(
	doc: BlueprintDoc,
): readonly LinkWriteDestination[] {
	const caseTypes = doc.caseTypes ?? [];
	const seen = new Set<string>();
	const destinations: LinkWriteDestination[] = [];
	for (const moduleUuid of doc.moduleOrder) {
		for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
			const form = doc.forms[formUuid];
			for (const operation of form?.caseOperations ?? []) {
				const operationType =
					operation.retype ?? operationCaseType(doc, formUuid, operation);
				for (const write of operation.writes ?? []) {
					if (captureLinkSavedBy(doc, write.value) === undefined) continue;
					const caseType = write.fromLinkedRecord
						? null
						: relationDestinationCaseType(
								write.via === undefined
									? undefined
									: { kind: "ancestor", via: write.via },
								operationType,
								caseTypes,
							);
					if (caseType === undefined) continue;
					const key = JSON.stringify([caseType, write.property]);
					if (seen.has(key)) continue;
					seen.add(key);
					destinations.push({ caseType, property: write.property });
				}
			}
		}
	}
	return destinations;
}

/**
 * Whether some case list or detail column shows, or some form's prose
 * prints, the link a write lands. HQ reads `VIEW_FORM_ATTACHMENT` only when
 * someone opens such a link (`reports/views.py::_can_view_form_attachment`),
 * so a link nothing shows asks nothing of the project space.
 *
 * - A column shown on Results or Details reads the destination: a plain
 *   column of a module of that case type naming the property, or a
 *   calculated column, in a module of any case type, with a `prop` read
 *   landing there through its relation.
 * - A question's prose (every slot `proseSurfaceReads` lists) holds a
 *   `case-ref` to the destination, or a `field-ref` to a question whose
 *   `calculate` or `default_value` reads it, or a calculated value one of
 *   whose terms is such a read. The prose walk includes the current
 *   translations with independently chosen values. Prose is not parsed as markdown: a markdown link is
 *   what a worker taps (Web Apps' `markdown.js::initMd`, Android's
 *   `QuestionWidget.setQuestionText`), and a printed address the worker
 *   copies reaches the same view, so every printed reference counts.
 */
export function linkWriteIsShown(
	doc: BlueprintDoc,
	destination: LinkWriteDestination,
): boolean {
	const { caseType, property } = destination;
	const caseTypes = doc.caseTypes ?? [];
	const matchesType = (actual: string | undefined) =>
		caseType === null || actual === caseType;
	const readsDestination = (expression: Expression | undefined): boolean => {
		if (expression === undefined) return false;
		let reads = false;
		walkExpressionTerms(expression, (term: Term) => {
			if (
				(term.kind === "prop" &&
					term.property === property &&
					matchesType(
						relationDestinationCaseType(term.via, term.caseType, caseTypes),
					)) ||
				(term.kind === "form-case" &&
					matchesType(term.caseType) &&
					term.property === property)
			) {
				reads = true;
			}
		});
		return reads;
	};

	const columnShows = Object.values(doc.modules).some((module) =>
		(module.caseListConfig?.columns ?? []).some((column) => {
			if (!caseListColumnTextShows(column)) return false;
			if (column.kind === "calculated") {
				return readsDestination(column.expression);
			}
			return matchesType(module.caseType) && column.field === property;
		}),
	);
	if (columnShows) return true;

	const fieldLogicReads = (uuid: Uuid): boolean => {
		const field: Field | undefined = Object.hasOwn(doc.fields, uuid)
			? doc.fields[uuid]
			: undefined;
		if (field === undefined) return false;
		return (
			("calculate" in field && readsDestination(field.calculate)) ||
			("default_value" in field && readsDestination(field.default_value))
		);
	};
	// A calculated value prints what its expression reads: the same two
	// tests, over each of its terms.
	const valueReads = (expression: Expression): boolean => {
		let reads = false;
		walkExpressionTerms(expression, (term: Term) => {
			if (
				(term.kind === "form-case" &&
					matchesType(term.caseType) &&
					term.property === property) ||
				(term.kind === "field" && fieldLogicReads(term.uuid))
			)
				reads = true;
		});
		return reads;
	};
	return Object.values(doc.fields).some((field) =>
		proseSurfaceReads(field, doc).some((read) =>
			read.template.parts.some(
				(part) =>
					(part.kind === "case-ref" &&
						matchesType(part.caseType) &&
						part.property === property) ||
					(part.kind === "field-ref" && fieldLogicReads(part.uuid)) ||
					(part.kind === "value" && valueReads(part.expression)),
			),
		),
	);
}

/** Whether some case operation of the form saves a write only when the
 *  worker changed its answer. */
function formSavesOnlyEditedAnswers(
	form: BlueprintDoc["forms"][string],
): boolean {
	return (form.caseOperations ?? []).some(operationSavesOnlyChanged);
}

/**
 * Whether the module's Results offer a registration form after an empty
 * search. HQ emits the Register action's `relevant` only under its private
 * `followup_forms_as_case_list_form` setting
 * (`details.py::get_case_list_form_action`); without it the action shows on
 * every Results screen, so the setting is required, not advisory. The
 * predicate is the emitter's own lowering gate so the check and the wire
 * cannot disagree.
 */
function moduleRequiresCaseListRegistration(
	doc: BlueprintDoc,
	module: Module,
): boolean {
	return (
		hostLowersCaseListRegistration(module) &&
		afterEmptySearchRegistrationFormOf(doc, module.uuid) !== undefined
	);
}

/**
 * One reason per create `sameTypeBasicChildCases` lists, in document order:
 * the form, the case type, and whether the form registers the case the new
 * one links to or works on one it loads.
 */
export function sameTypeChildReasons(doc: BlueprintDoc): string[] {
	return sameTypeBasicChildCases(doc).map((child) => {
		const form = doc.forms[child.formUuid];
		const formName = form.name.trim() || form.id;
		return child.ownCase === "registers"
			? `${formName} makes a ${child.caseType} case linked to the ${child.caseType} case it registers.`
			: `${formName} makes a ${child.caseType} case linked to the ${child.caseType} case it works on.`;
	});
}

/** Semantic capabilities and private proof inputs required by this app. */
export function projectSpaceCompatibilityProbePlan(
	doc: BlueprintDoc,
): HqProjectSpaceCompatibilityProbePlan {
	const reasonsByCapability = new Map<string, Set<string>>();
	let advancedSearchRequired = false;
	let advancedSearchMustStayOff = false;
	let mixedTypesNeedAdvancedSearch = false;
	let mixedTypesNeedOriginalSettings = false;
	let hasSearchAction = false;
	const menuTypes = new Set(
		Object.values(doc.modules).map((menu) => menu.caseType),
	);
	const addReason = (id: string, reason: string): void => {
		const reasons = reasonsByCapability.get(id) ?? new Set<string>();
		reasons.add(reason);
		reasonsByCapability.set(id, reasons);
	};

	/* A list action's condition and a selected parent's follow-up reach HQ's
	 * build only under FOLLOWUP_FORMS_AS_CASE_LIST_FORM, whether or not the
	 * menu searches (`details.py::get_case_list_form_action`,
	 * `validators.py`'s case list form check). */
	for (const module of Object.values(doc.modules)) {
		const action = module.caseListRegistrationForm;
		if (action?.kind !== "always") continue;
		if (action.showWhen !== undefined)
			addReason(
				"registration-after-empty-search",
				"A case list shows its form button when a condition holds.",
			);
		if (action.target?.kind === "chosen-parent")
			addReason(
				"registration-after-empty-search",
				"A case list offers a form for its selected parent record.",
			);
	}

	for (const module of Object.values(doc.modules)) {
		if (module.searchResultsName !== undefined) {
			advancedSearchRequired = true;
			addReason(
				"case-search",
				`“${module.name}” names its search results so forms can distinguish them from other searches.`,
			);
		}
		const effectiveMenu = menuWithInheritedCaseSettings(doc, module.uuid);
		const additionalTypes = effectiveMenu?.caseListConfig?.additionalCaseTypes;
		const listsCases = moduleCaseTypeForActions(doc, module.uuid) !== "";
		const config = effectiveCaseSearchConfig(module);
		if (additionalTypes?.length && listsCases) {
			addReason(
				"mixed-record-case-lists",
				"A case list offers more than one record type.",
			);
			if (
				!module.formsFromMenu &&
				firstAdditionalRecordTypeLostOnEditorSave(
					additionalTypes,
					menuTypes,
				) !== undefined
			) {
				mixedTypesNeedOriginalSettings = true;
				addReason(
					"mixed-record-case-lists",
					`“${module.name}” keeps record types that its CommCare HQ Settings page would otherwise drop on save.`,
				);
			}
			const resultTypes =
				effectiveMenu && standaloneSearchResultTypeScope(effectiveMenu);
			if (resultTypes === "primary") {
				mixedTypesNeedOriginalSettings = true;
				addReason(
					"mixed-record-case-lists",
					`“${module.name}” lists several record types and offers only its main type in Search results.`,
				);
			} else if (resultTypes === "all") {
				mixedTypesNeedAdvancedSearch = true;
			}
		}
		if (config === undefined) continue;
		hasSearchAction = true;
		if (
			listsCases &&
			module.caseListConfig?.searchInputs.some(
				searchPromptHasInactiveStartingValue,
			)
		) {
			advancedSearchMustStayOff = true;
			addReason(
				"case-search",
				`“${module.name}” keeps saved Search starting values inactive.`,
			);
		}
		if (listsCases && config.searchOnClear === "inactive") {
			advancedSearchMustStayOff = true;
			addReason(
				"case-search",
				`“${module.name}” keeps the current behavior when workers clear Search.`,
			);
		}
		addReason(
			"case-search",
			"The app searches for cases that may not already be available.",
		);
		/* What HQ's editors offer only under a flag lands only where the
		 * module's search does: a module that has cases
		 * (`moduleCaseTypeForActions`, the gate `expandDoc` reads). */
		const searchLands = listsCases;
		if (searchLands && config?.projectSearch) {
			const name =
				doc.appSettings.projectSearches?.[config.projectSearch.searchUuid]
					?.name;
			addReason(
				"project-search",
				`“${module.name}” uses the search “${name ?? module.name}” supplied by this project space. Its results can change whenever the project space updates it.`,
			);
		}
		const advancedReasons = searchLands
			? advancedCaseSearchReasons(module)
			: [];
		if (advancedReasons.length > 0) advancedSearchRequired = true;
		for (const reason of advancedReasons) addReason("case-search", reason);
		for (const reason of searchLands
			? relatedCaseSearchReasons(doc, module)
			: []) {
			addReason("related-case-search", reason);
		}
		if (moduleRequiresCaseListRegistration(doc, module)) {
			addReason(
				"registration-after-empty-search",
				"A search that finds nothing offers to register a new case.",
			);
		}
	}

	let customTile = false;
	for (const module of Object.values(doc.modules)) {
		/* A case list reaches HQ only for a module that has cases: one with
		 * a case type and a form that is not a survey, or a case list alone
		 * (`moduleCaseTypeForActions`, the gate `expandDoc` reads). */
		if (moduleCaseTypeForActions(doc, module.uuid) === "") continue;
		if (module.caseListConfig?.calculatedSorts?.length)
			addReason(
				"calculated-case-order",
				`${module.name} orders cases using a calculation.`,
			);
		if (module.caseListConfig?.selection?.kind === "multiple") {
			addReason(
				"multi-select-case-lists",
				"A case list lets workers choose several cases.",
			);
		}
		if (module.caseListConfig?.detailTabs?.some((tab) => tab.rowSource))
			addReason(
				"detail-tab-rows",
				"Workers see a collection of records in case details.",
			);
		/* HQ writes a list's empty text only where the project space holds
		 * the flag (`feature_support.py::supports_empty_case_list_text`). */
		if (module.caseListConfig?.emptyText !== undefined)
			addReason(
				"empty-case-list-text",
				`The ${module.name} case list has its own words for an empty list.`,
			);
		/* HQ writes a load behavior only where the project space holds the
		 * flag (`feature_support.py::supports_case_list_optimizations`). */
		if (module.caseListConfig?.optimizations === true)
			addReason(
				"case-list-optimizations",
				`The ${module.name} case list loads some values faster on phones.`,
			);
		if (module.caseListConfig?.deviceLookup !== undefined)
			addReason(
				"case-list-android-lookup",
				`The ${module.name} case list opens another Android app to look up cases.`,
			);
		if (caseContextLine(module.caseListConfig?.contextAboveForm))
			addReason(
				"case-form-context",
				"A form shows a one-line value from its selected case.",
			);
		if (
			module.caseListConfig?.columns.some(
				(column) =>
					column.kind === "image-map" && column.entryPointUuid !== undefined,
			)
		)
			addReason(
				"case-list-icon-actions",
				`An icon on the ${module.name} case list submits a form for the tapped case.`,
			);
		if (moduleHasCaseTiles(module) || module.caseListConfig?.detailTile) {
			customTile ||=
				module.caseListConfig?.detailTile !== undefined ||
				!module.caseListConfig?.tile?.namedSlots;
			addReason("case-tiles", "A case list or its details use a tile layout.");
		}
	}

	if (
		linkWriteDestinations(doc).some((destination) =>
			linkWriteIsShown(doc, destination),
		)
	) {
		addReason(
			"attachment-links",
			"The app shows a link to a captured file in a case list, its details or a form.",
		);
	}

	/* Without the flag HQ's build writes an `update_mode: edit` row every
	 * time (`xform.py::XFormCaseBlock.add_case_updates` compares only under
	 * the `save_only_if_edited` that `XForm.__init__` reads from
	 * `SAVE_ONLY_EDITED_FORM_FIELDS`), and its Case Management page shows
	 * the setting only under it (`case_config_ko_templates.html`). */
	if (Object.values(doc.forms).some(formSavesOnlyEditedAnswers)) {
		addReason(
			"save-only-edited-answers",
			"A form saves an answer to a case only when the worker changed it.",
		);
	}

	const usesConnectAutomation = Object.values(doc.automations ?? {}).some(
		(automation) =>
			automation.kind === "conditional-alert" &&
			automation.schedule.events.some(
				(event) =>
					event.content.kind === "connect-message" ||
					event.content.kind === "connect-survey",
			),
	);
	if (doc.connectRoles.length > 0) {
		addReason(
			"commcare-connect",
			`The app uses CommCare Connect ${doc.connectRoles.map((role) => CONNECT_ROLE_LABELS[role]).join(" and ")}.`,
		);
	}
	if (usesConnectAutomation) {
		addReason(
			"commcare-connect",
			"An alert sends a CommCare Connect message or survey.",
		);
	}

	const capabilities: HqProjectSpaceCapabilityProbePlan[] = [];
	if (
		Object.values(doc.modules).some(
			(module) => module.entryPoint || module.caseListEntryPoint,
		) ||
		Object.values(doc.forms).some((form) => form.entryPoint)
	) {
		capabilities.push({
			capability: projectSpaceCapabilityUse("deep-links", [
				"The app has named entry points for authenticated links.",
			]),
			featureFlags: [HQ_PRIVATE_FEATURE_FLAGS["deep-links"]],
			featureFlagsOff: [],
			runtimeProbes: [],
		});
	}
	const searchReasons = reasonsByCapability.get("case-search");
	if (searchReasons) {
		capabilities.push({
			capability: projectSpaceCapabilityUse("case-search", [...searchReasons]),
			featureFlags: [
				...(hasSearchAction
					? [HQ_PRIVATE_FEATURE_FLAGS["case-search-base"]]
					: []),
				...(advancedSearchRequired
					? [HQ_PRIVATE_FEATURE_FLAGS["advanced-case-search"]]
					: []),
			],
			featureFlagsOff: advancedSearchMustStayOff
				? [HQ_PRIVATE_FEATURE_FLAGS["advanced-case-search"]]
				: [],
			runtimeProbes: hasSearchAction ? ["case-search"] : [],
		});
	}
	const mixedLists = reasonsByCapability.get("mixed-record-case-lists");
	if (mixedLists) {
		const flag = HQ_PRIVATE_FEATURE_FLAGS["advanced-case-search"];
		capabilities.push({
			capability: projectSpaceCapabilityUse("mixed-record-case-lists", [
				...mixedLists,
			]),
			featureFlags: mixedTypesNeedAdvancedSearch ? [flag] : [],
			featureFlagsOff: mixedTypesNeedOriginalSettings ? [flag] : [],
			runtimeProbes: [],
		});
	}

	for (const [capability, flags] of [
		["multi-select-case-lists", ["advanced-case-search"]],
		["project-search", ["project-search"]],
		["related-case-search", ["related-case-lookups"]],
		["case-tiles", ["case-tiles", "custom-case-tiles"]],
		["case-form-context", ["case-form-context"]],
		["empty-case-list-text", ["empty-case-list-text"]],
		["case-list-optimizations", ["case-list-optimizations"]],
		["case-list-icon-actions", ["case-list-icon-actions"]],
		["detail-tab-rows", ["detail-tab-rows"]],
		["commcare-connect", ["commcare-connect"]],
		["attachment-links", ["attachment-links"]],
		["calculated-case-order", ["calculated-case-order"]],
		["save-only-edited-answers", ["save-only-edited-answers"]],
	] as const) {
		const reasons = reasonsByCapability.get(capability);
		if (!reasons) continue;
		capabilities.push({
			capability: projectSpaceCapabilityUse(capability, [...reasons]),
			featureFlags: flags
				.filter((flag) => flag !== "custom-case-tiles" || customTile)
				.map((flag) => HQ_PRIVATE_FEATURE_FLAGS[flag]),
			featureFlagsOff: [],
			runtimeProbes: [],
		});
	}
	const deviceLookupReasons = reasonsByCapability.get(
		"case-list-android-lookup",
	);
	if (deviceLookupReasons) {
		capabilities.push({
			capability: projectSpaceCapabilityUse("case-list-android-lookup", [
				...deviceLookupReasons,
			]),
			featureFlags: [],
			featureFlagsOff: [],
			featureFlagsAny: [
				HQ_PRIVATE_FEATURE_FLAGS["case-list-lookup"],
				HQ_PRIVATE_FEATURE_FLAGS["case-list-biometric-lookup"],
			],
			runtimeProbes: [],
		});
	}
	const noMatchesReasons = reasonsByCapability.get(
		"registration-after-empty-search",
	);
	if (noMatchesReasons) {
		capabilities.push({
			capability: projectSpaceCapabilityUse("registration-after-empty-search", [
				...noMatchesReasons,
			]),
			featureFlags: [HQ_PRIVATE_FEATURE_FLAGS["no-matches-registration"]],
			featureFlagsOff: [],
			runtimeProbes: [],
		});
	}
	/* Web Apps searches for an address only where the project space has
	 * `CASE_SEARCH_ADVANCED` and the `geocoder` privilege
	 * (`cloudcare/views.py::has_geocoder_privs`). The flag is checked here;
	 * the privilege, which no API key reads, is the `geocoder` plan feature a
	 * person confirms (`planPrivileges.ts::requiredPlanPrivileges`). An app
	 * that runs only on Android meets no condition. */
	const addressUses = targetConditionUses(doc).flatMap(({ condition, uses }) =>
		condition.capability === "address-search" ? uses : [],
	);
	if (addressUses.length > 0) {
		capabilities.push({
			capability: projectSpaceCapabilityUse(
				"address-search",
				addressSearchFormReasons(doc, addressUses),
			),
			featureFlags: [HQ_PRIVATE_FEATURE_FLAGS["advanced-case-search"]],
			featureFlagsOff: [],
			runtimeProbes: [],
		});
	}
	/* HQ's build writes a basic subcase's parent index only where
	 * `DONT_INDEX_SAME_CASETYPE` is off or the child's type differs from the
	 * form's (`corehq/apps/app_manager/xform.py::XForm._create_casexml`,
	 * `index_same_casetype`), so a same-type basic child needs the flag off. */
	const sameTypeReasons = sameTypeChildReasons(doc);
	if (sameTypeReasons.length > 0) {
		capabilities.push({
			capability: projectSpaceCapabilityUse(
				"same-type-child-links",
				sameTypeReasons,
			),
			featureFlags: [],
			featureFlagsOff: [HQ_PRIVATE_FEATURE_FLAGS["same-type-links-dropped"]],
			runtimeProbes: [],
		});
	}

	const advisories: HqProjectSpaceAdvisoryProbePlan[] =
		searchReasons && doc.appSettings.searchResultMode !== "unindexed"
			? [
					{
						advisory: projectSpaceAdvisoryUse("large-search-performance", [
							...searchReasons,
						]),
						featureFlags: [
							HQ_PRIVATE_FEATURE_FLAGS["large-search-performance"],
						],
						featureFlagsOff: [],
						runtimeProbes: [],
					},
				]
			: [];

	return { capabilities, advisories };
}

export function requiredProjectSpaceCapabilities(
	doc: BlueprintDoc,
): ProjectSpaceCapabilityUse[] {
	return projectSpaceCompatibilityProbePlan(doc).capabilities.map(
		(plan) => plan.capability,
	);
}

export function projectSpaceCompatibilityForDownload(
	doc: BlueprintDoc,
): ProjectSpaceCompatibilityReport {
	const plan = projectSpaceCompatibilityProbePlan(doc);
	return projectSpaceCompatibilityForUnknownTarget(
		plan.capabilities.map((item) => item.capability),
		plan.advisories.map((item) => item.advisory),
		"download",
	);
}

export function projectSpaceCompatibilityForPrepublish(
	doc: BlueprintDoc,
): ProjectSpaceCompatibilityReport {
	const plan = projectSpaceCompatibilityProbePlan(doc);
	return projectSpaceCompatibilityForUnknownTarget(
		plan.capabilities.map((item) => item.capability),
		plan.advisories.map((item) => item.advisory),
		"prepublish",
	);
}
