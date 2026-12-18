/**
 * Module-level validation rules.
 *
 * Each rule receives the `BlueprintDoc`, the module entity, and the module's
 * uuid so errors carry stable provenance. The runner invokes every rule on
 * every module.
 */

import { CASE_TYPE_REGEX, MAX_CASE_TYPE_LENGTH } from "@/lib/commcare";
import {
	advancedKindBlockerSentence,
	advancedKindBlockers,
	type BlueprintDoc,
	type Column,
	type Module,
	menuFormUuidsOf,
	moduleHasCaseListMenuItem,
	USERCASE_CASE_TYPE,
	type Uuid,
} from "@/lib/domain";
import { documentAnswerBy } from "@/lib/domain/answers";
import { caseParentSelectionVerdict } from "@/lib/domain/caseParentSelection";
import { columnRunsOnResults } from "@/lib/domain/expression/detailRowScope";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import { retainedNavigationPackageProblem } from "@/lib/domain/mediaPlacement";
import {
	menuMediaProblemDetails,
	navigationMediaProblem,
	navigationMediaProblemText,
} from "@/lib/domain/navigationPackaging";
import { moduleCaseListOrderPlan } from "../../suite/case-list/orderPlanOptions";
import { type ValidationError, validationError } from "../errors";
import type { LookupTypeIndex } from "../lookupTypeContext";
import { ancestorExistsCannotNestSubcase } from "./case-list/ancestorExistsCannotNestSubcase";
import { calculatedColumnTypeCheck } from "./case-list/calculatedColumnTypeCheck";
import { caseFormContext } from "./case-list/caseFormContext";
import { caseListDeviceLookup } from "./case-list/caseListDeviceLookup";
import { caseListLoadBehavior } from "./case-list/caseListLoadBehavior";
import { caseMapLayers } from "./case-list/caseMapLayers";
import { caseTileHiddenCalculatedSort } from "./case-list/caseTileHiddenCalculatedSort";
import { caseTileLayout } from "./case-list/caseTileLayout";
import { columnKindPropertyType } from "./case-list/columnKindPropertyType";
import { columnNotOnList } from "./case-list/columnNotOnList";
import { columnReferences } from "./case-list/columnReferences";
import {
	columnRelation,
	nativeDetailNames,
	orderChoiceNames,
} from "./case-list/columnRelation";
import { csqlPredicateRepresentability } from "./case-list/csqlPredicateRepresentability";
import { dateAddOnDeviceCompatibility } from "./case-list/dateAddOnDeviceCompatibility";
import { dateColumnPattern } from "./case-list/dateColumnPattern";
import { detailTabPartition } from "./case-list/detailTabPartition";
import { detailTabTypeCheck } from "./case-list/detailTabTypeCheck";
import { filterTypeCheck } from "./case-list/filterTypeCheck";
import { hiddenSearchField } from "./case-list/hiddenSearchField";
import { idMappingKeyCharacters } from "./case-list/idMappingKeyCharacters";
import { matchModeOnDeviceCompatibility } from "./case-list/matchModeOnDeviceCompatibility";
import { matchModeWhitespaceInValue } from "./case-list/matchModeWhitespaceInValue";
import { nativeSearchFilters } from "./case-list/nativeSearchFilters";
import { onDeviceExpressionCompatibility } from "./case-list/onDeviceExpressionCompatibility";
import { searchAddressReceiverCompatibility } from "./case-list/searchAddressReceiverCompatibility";
import { searchCheckMessage } from "./case-list/searchCheckMessage";
import { searchInputDefaultTypeCheck } from "./case-list/searchInputDefaultTypeCheck";
import { searchInputModeMatchesPropertyType } from "./case-list/searchInputModeMatchesPropertyType";
import { searchInputNameUniqueness } from "./case-list/searchInputNameUniqueness";
import { searchInputPredicateTypeCheck } from "./case-list/searchInputPredicateTypeCheck";
import { searchInputRefUsesWhenInputPresent } from "./case-list/searchInputRefUsesWhenInputPresent";
import { searchInputReservedName } from "./case-list/searchInputReservedName";
import { searchInputScreenPredicateTypeCheck } from "./case-list/searchInputScreenPredicateTypeCheck";
import { searchInputTypeMatchesPropertyType } from "./case-list/searchInputTypeMatchesPropertyType";
import { searchInputViaModeCompatibility } from "./case-list/searchInputViaModeCompatibility";
import { searchTitleLanguages } from "./case-list/searchTitleLanguages";
import { sortLabel } from "./case-list/sortLabel";
import { sortPriorityUniqueness } from "./case-list/sortPriorityUniqueness";
import { sortPropertyOwnership } from "./case-list/sortPropertyOwnership";
import {
	caseListActionVisibility,
	caseListRegistrationForm,
} from "./case-search/caseListRegistration";
import { caseSearchConfigRequiresCaseType } from "./case-search/caseSearchConfigRequiresCaseType";
import { excludedOwnerIdsTypeCheck } from "./case-search/excludedOwnerIdsTypeCheck";
import {
	formsReadSearchUniqueInstance,
	formsReadSearchWithListFirst,
} from "./case-search/formsReadSearch";
import { searchButtonDisplayConditionTypeCheck } from "./case-search/searchButtonDisplayConditionTypeCheck";
import { searchRelatedCalculationCompatibility } from "./case-search/searchRelatedCalculationCompatibility";
import { heldModuleKindInexpressible } from "./casePlacement";
import { moduleDisplayCondition } from "./displayConditions";
import { menuAboveEntryPoints, menuAboveSearch } from "./formsInMenuAbove";
import { hiddenMenuEntryPoints } from "./hiddenFromMenu";
import { imageMapValueUnique } from "./media/imageMapValueUnique";
import { multiSelectTopology } from "./multiSelect";

function localizedMenuMedia(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	const app = effectiveAppLocalization(doc.localization);
	for (const carrier of [
		mod,
		mod.caseListMenuItem,
		mod.caseListRegistrationForm,
	]) {
		const problem =
			navigationMediaProblem(carrier, app, doc) ??
			retainedNavigationPackageProblem(doc, carrier);
		if (problem)
			return [
				validationError(
					"MENU_MEDIA_LANGUAGE",
					"module",
					navigationMediaProblemText(problem),
					{ moduleUuid, moduleName: mod.name },
					menuMediaProblemDetails(problem),
				),
			];
	}
	return [];
}
function formsOf(doc: BlueprintDoc, moduleUuid: Uuid) {
	return (doc.formOrder[moduleUuid] ?? []).map((uuid) => doc.forms[uuid]);
}

/**
 * The forms the wire lists on the module's menu. A case list registration
 * form lowers into its own hidden module, so the structural shapes CommCare
 * checks on a module (formless, a bare case list, cross-type root) see only
 * the menu forms.
 */
function menuFormsOf(doc: BlueprintDoc, moduleUuid: Uuid) {
	return menuFormUuidsOf(doc, moduleUuid).map((uuid) => doc.forms[uuid]);
}

function caseFormsNoCaseType(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	const forms = formsOf(doc, moduleUuid);
	const hasCaseForms = forms.some((f) => f.type !== "survey");
	if (!hasCaseForms || mod.caseType) return [];
	return [
		validationError(
			"NO_CASE_TYPE",
			"module",
			`Module "${mod.name}" has registration, followup, or close forms but no case_type. These form types require cases, so the module needs to know which case type to work with. Set case_type to the type of case this module manages (for example "patient" or "household").`,
			{ moduleUuid, moduleName: mod.name },
		),
	];
}

function caseListMenuItemNoCaseType(
	mod: Module,
	moduleUuid: Uuid,
	_doc: BlueprintDoc,
): ValidationError[] {
	if (!moduleHasCaseListMenuItem(mod) || mod.caseType) return [];
	return [
		validationError(
			"CASE_LIST_MENU_ITEM_NO_CASE_TYPE",
			"module",
			`Module "${mod.name}" lists its case list as a menu entry but has no case type, so the list has no cases to show. You can set the case type it lists, or take the entry off (case_list_menu_item null).`,
			{ moduleUuid, moduleName: mod.name },
		),
	];
}

function noFormsOrCaseList(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	const forms = menuFormsOf(doc, moduleUuid);
	// A module with no menu forms is valid only where its case list is a menu
	// entry of its own. Every other module, case-typed OR a plain survey
	// menu, needs at least one form: CommCare rejects a menu with no forms
	// and no case list as a HARD, build-blocking error, regardless of case
	// type (`ModuleValidator.validate_with_raise` in commcare-hq's
	// app_manager/helpers/validators.py: `if not module.forms and not
	// module.case_list.show`). A case list registration form lowers into a
	// hidden module of its own, so it is no form of this one. So the check
	// must NOT be gated on caseType: a typeless, formless menu is just as
	// invalid, and Nova would emit the exact wire CommCare then refuses to
	// build.
	// A shared menu needs a source. HQ’s ShadowModuleValidator also accepts a route with every form hidden.
	if (mod.formsFromMenu || moduleHasCaseListMenuItem(mod) || forms.length > 0)
		return [];
	// One finding, two contexts: creating a module without a form, and removing
	// a module's LAST form. So the wording can't just say "add a form" — that
	// reads backwards when you're deleting. It states the rule, then names the
	// resolutions for both directions (a module always keeps ≥1 form, so to drop
	// the last one you either add another first or remove the whole module).
	const message = mod.caseType
		? `Module "${mod.name}" has a case type ("${mod.caseType}") but no forms. CommCare needs forms that work with its cases or a case list entry, so you can add a form, give it a case list menu entry, or, if you're removing its last form, delete the whole menu.`
		: `Module "${mod.name}" needs at least one form. CommCare won't build a menu with no forms and no case list. Add a form, or, if you're removing its last one, add another form first or delete the whole module.`;
	return [
		validationError("NO_FORMS_OR_CASE_LIST", "module", message, {
			moduleUuid,
			moduleName: mod.name,
		}),
	];
}

function invalidCaseTypeFormat(
	mod: Module,
	moduleUuid: Uuid,
	_doc: BlueprintDoc,
): ValidationError[] {
	if (!mod.caseType || CASE_TYPE_REGEX.test(mod.caseType)) return [];
	return [
		validationError(
			"INVALID_CASE_TYPE_FORMAT",
			"module",
			`Module "${mod.name}" has case_type "${mod.caseType}", which holds a character a case type can't. A case type holds only letters, digits, underscores and hyphens (for example "patient", "home_visit" or "1st-visit").`,
			{ moduleUuid, moduleName: mod.name },
			{ caseType: mod.caseType },
		),
	];
}

/**
 * A menu whose list chooses the worker's own record, or opens a single
 * match automatically, is one CommCare HQ holds only as an advanced menu
 * (`lib/domain/advancedEntryDatums.ts::advancedKindTriggers`, the
 * `list-entry` reason): HQ's menu settings page marks `commcare-user` an
 * error on an ordinary menu, and only an advanced menu writes
 * `auto_select_case`. Where something keeps the menu from being advanced
 * (`advancedKindBlockers`), the menu would reach HQ as an ordinary one that
 * Nova cannot read back, with automatic selection silently off, so the
 * first blocker is named here. A held advanced menu's blockers are
 * `HELD_PLACEMENT_INEXPRESSIBLE`'s.
 */
function listEntryNeedsAdvancedMenu(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	const workerRecord = mod.caseType === USERCASE_CASE_TYPE;
	if (!workerRecord && !mod.autoSelectSingle) return [];
	if (mod.heldKind === "advanced") return [];
	const [first] = advancedKindBlockers(doc, moduleUuid);
	if (first === undefined) return [];
	const what = workerRecord
		? "lists the worker’s own record"
		: "opens a single match automatically";
	const remedy = workerRecord
		? "choose another record type for it"
		: "turn off opening a single match automatically";
	const sentence = `The menu “${mod.name}” ${what}, which only an advanced menu in CommCare HQ can do. ${advancedKindBlockerSentence(first.kind)} You can ${remedy}, or change that setting so the menu can be advanced.`;
	return [
		validationError(
			"MENU_LIST_ENTRY_NEEDS_ADVANCED",
			"module",
			sentence,
			{ moduleUuid, moduleName: mod.name },
			{
				reason: workerRecord ? "worker-record" : "auto-select-single",
				blocker: first.kind,
				sentence,
			},
		),
	];
}

function caseTypeTooLong(
	mod: Module,
	moduleUuid: Uuid,
	_doc: BlueprintDoc,
): ValidationError[] {
	if (!mod.caseType || mod.caseType.length <= MAX_CASE_TYPE_LENGTH) return [];
	return [
		validationError(
			"CASE_TYPE_TOO_LONG",
			"module",
			`Module "${mod.name}" has a case_type that is ${mod.caseType.length} characters long. CommCare limits case type names to ${MAX_CASE_TYPE_LENGTH} characters. Use a shorter, more descriptive name.`,
			{ moduleUuid, moduleName: mod.name },
			{ caseType: mod.caseType },
		),
	];
}

/**
 * Every reachable case list needs at least one visible Results field so a
 * person has something to scan before choosing a case. A definition that is
 * Details-only (or otherwise kept off Results) does not satisfy that floor.
 * This applies equally to form-bearing case modules and to a case list
 * menu entry: a bare case list has no other screen through which a case can be picked.
 */
function missingCaseListColumns(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	const forms = menuFormsOf(doc, moduleUuid);
	const columns = mod.caseListConfig?.columns ?? [];
	const hasVisibleResult = columns.some(
		(column) => column.visibleInList !== false,
	);
	const needsColumns =
		!!mod.caseType &&
		(moduleHasCaseListMenuItem(mod) || forms.length > 0) &&
		!hasVisibleResult;
	if (!needsColumns) return [];
	return [
		validationError(
			"MISSING_CASE_LIST_COLUMNS",
			"module",
			`Module "${mod.name}" shows "${mod.caseType}" cases but its Results screen has no visible fields. Every case list needs at least one visible Results field so users can tell rows apart and pick which case to open. Add or restore an identifying field such as "case_name" on Results.`,
			{ moduleUuid, moduleName: mod.name },
		),
	];
}

type ModuleRule = (
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
	lookupTables?: LookupTypeIndex,
) => ValidationError[];

function parentCaseSelection(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
): ValidationError[] {
	if (mod.parentCaseModuleUuid === undefined) return [];
	const verdict = caseParentSelectionVerdict(
		doc,
		moduleUuid,
		mod.parentCaseModuleUuid,
	);
	return verdict.ok
		? []
		: [
				validationError(
					"CASE_PARENT_SELECTION_INVALID",
					"module",
					verdict.message,
					{ moduleUuid, moduleName: mod.name },
				),
			];
}

/**
 * The rules that read a column's order rule. The commit gate runs them in
 * `MODULE_RULES`. Default order's Add menu checks the same rules on the
 * fields each choice can affect, with the unchanged Details layout.
 */
function listOrderRules(names: ModuleRule): readonly ModuleRule[] {
	return [
		names,
		sortPriorityUniqueness,
		sortPropertyOwnership,
		caseTileHiddenCalculatedSort,
		columnNotOnList,
		sortLabel,
	];
}

export const CASE_LIST_ORDER_RULES = listOrderRules(nativeDetailNames);

/** The Add menu offers independent choices. The list is already admitted.
 * Adding a last, unnamed rule can only compete with elements of the same
 * join text and the first Results field with that text (caseListOrderPlan,
 * rules 4 and 5). In particular two choices aren't competing order rules.
 * Keep the real order plan's first field and rule owners for each value. */
const orderChoices = documentAnswerBy(
	"Default order choices by menu",
	(uuid: Uuid) => uuid,
	(doc, uuid: Uuid) => {
		const mod = menuWithInheritedCaseSettings(doc, uuid);
		const config = mod?.caseListConfig;
		if (!config) return;
		const rules = listOrderRules(orderChoiceNames(mod, doc));
		const plan = moduleCaseListOrderPlan(mod, doc, true);
		const byId = new Map(config.columns.map((column) => [column.uuid, column]));
		const first = new Map<string, Column>();
		for (const { joinText, column } of plan.fields)
			if (!first.has(joinText)) first.set(joinText, column);

		// An admitted list has only one rule per text, except for a named
		// tile's positional rows. Keep the winning position, any direct
		// element, and the position that also owns a saved field sort.
		const occupied = new Map<string, Map<string, Column>>();
		for (const rule of plan.authored) {
			const column = byId.get(rule.column);
			if (!column) continue;
			const group = occupied.get(rule.joinText) ?? new Map<string, Column>();
			if (rule.element.kind === "property") group.set("property", column);
			else if (rule.landsOn !== undefined) group.set("position", column);
			if (column.sort?.savedFieldSort) group.set("saved", column);
			occupied.set(rule.joinText, group);
		}

		// Independent calculations have no column join. The composer
		// renumbers them with all the columns, putting this choice last.
		// The plan above has already read any repeated physical tile rows.
		const {
			calculatedSorts: _calculations,
			savedNamedTileSortRows: _rows,
			...layout
		} = config;
		const view = (columns: Column[]): Module => {
			const order = columns.map((column) => column.uuid);
			return {
				...mod,
				caseListConfig: {
					...layout,
					columns,
					listColumnOrder: order,
					detailColumnOrder: order,
				},
			};
		};
		return (choice: Column) => {
			if (!choice.sort) return;
			// A Details field can be valid on its tab's records but
			// reach another case when a tile starts sorting by it.
			// Its original placement is still valid. Check the new
			// Results origin with the same rules as a full commit.
			const previous = byId.get(choice.uuid);
			if (
				previous &&
				!columnRunsOnResults(mod, previous) &&
				!choice.notOnList &&
				choice.kind !== "calculated"
			) {
				const result = view([choice]);
				if (result.caseListConfig) delete result.caseListConfig.detailTabs;
				for (const rule of [
					columnRelation,
					columnReferences,
					columnKindPropertyType,
				]) {
					const [finding] = rule(result, uuid, doc);
					if (finding) return finding;
				}
			}
			const own = moduleCaseListOrderPlan(view([choice]), doc, true)
				.authored[0];
			const peers = new Map<Uuid, Column>();
			if (own) {
				const landing = first.get(own.joinText);
				if (landing) {
					// A shown link can display one text but sort by another.
					const { sort: _sort, ...field } = landing;
					peers.set(landing.uuid, field as Column);
				}
				for (const column of occupied.get(own.joinText)?.values() ?? [])
					peers.set(column.uuid, column);
			}
			let priority = 0;
			for (const peer of peers.values())
				priority = Math.max(priority, (peer.sort?.priority ?? -1) + 1);
			peers.set(choice.uuid, {
				...choice,
				sort: { ...choice.sort, priority },
			} as Column);
			const candidate = view([...peers.values()]);
			for (const rule of rules) {
				const [finding] = rule(candidate, uuid, doc);
				if (finding) return finding;
			}
		};
	},
);

/** A picker uses the first finding's builder line. A real commit checks
 * the complete module, with positions in the full list. */
export function caseListOrderChoiceFinding(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	column: Column,
): ValidationError | undefined {
	return orderChoices(doc, moduleUuid)?.(column);
}

export const MODULE_RULES: readonly ModuleRule[] = [
	localizedMenuMedia,
	parentCaseSelection,
	caseFormsNoCaseType,
	caseListMenuItemNoCaseType,
	noFormsOrCaseList,
	invalidCaseTypeFormat,
	caseTypeTooLong,
	missingCaseListColumns,
	multiSelectTopology,
	heldModuleKindInexpressible,
	listEntryNeedsAdvancedMenu,
	moduleDisplayCondition,
	hiddenMenuEntryPoints,
	menuAboveEntryPoints,
	menuAboveSearch,
	// Case-list-config rules (sit at module scope; the cross-form
	// kind-vs-property-type rule lives at app scope in `app.ts`).
	columnRelation,
	columnReferences,
	columnKindPropertyType,
	caseMapLayers,
	filterTypeCheck,
	calculatedColumnTypeCheck,
	detailTabTypeCheck,
	detailTabPartition,
	caseListLoadBehavior,
	caseListDeviceLookup,
	caseFormContext,
	imageMapValueUnique,
	idMappingKeyCharacters,
	dateColumnPattern,
	matchModeWhitespaceInValue,
	matchModeOnDeviceCompatibility,
	onDeviceExpressionCompatibility,
	dateAddOnDeviceCompatibility,
	ancestorExistsCannotNestSubcase,
	...CASE_LIST_ORDER_RULES,
	caseTileLayout,
	searchInputNameUniqueness,
	searchInputReservedName,
	searchInputModeMatchesPropertyType,
	searchInputTypeMatchesPropertyType,
	searchInputDefaultTypeCheck,
	searchInputPredicateTypeCheck,
	searchInputScreenPredicateTypeCheck,
	csqlPredicateRepresentability,
	searchInputRefUsesWhenInputPresent,
	nativeSearchFilters,
	searchInputViaModeCompatibility,
	searchAddressReceiverCompatibility,
	hiddenSearchField,
	searchCheckMessage,
	searchTitleLanguages,
	// Case-search-config rules. Slot-specific checks read authored config;
	// structural/conflict checks use `effectiveCaseSearchConfig`, so legacy
	// markerless inputs receive the same validation as the remote request they
	// still emit.
	caseListActionVisibility,
	searchButtonDisplayConditionTypeCheck,
	excludedOwnerIdsTypeCheck,
	searchRelatedCalculationCompatibility,
	caseSearchConfigRequiresCaseType,
	// Forms read the search lowers to CommCare's inline search; these are
	// the shapes it cannot carry.
	formsReadSearchUniqueInstance,
	formsReadSearchWithListFirst,
	caseListRegistrationForm,
];
