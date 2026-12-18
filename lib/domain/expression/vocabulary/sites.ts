/**
 * Where CommCare evaluates each slot's expression, as far as admission needs
 * it. Every slot names its site in {@link SLOT_SITES}, a map the compiler
 * holds total over the slot names, and each site states what its evaluator
 * gives an expression: the rule set the slot starts in, whether Core
 * installs the `here()` handler, whether the device's Java Pattern engine
 * reads a pattern, whether the device chooses between clauses before a
 * search is sent, whether CommCare HQ's case search also reads the slot, and
 * which calls a record rule there holds (`cells.ts`).
 */
import type { SlotContextRef } from "../types";

export type ExpressionSlotName = SlotContextRef["slot"];

export type ExpressionSite =
	/** Form logic and form text, evaluated in the form's own context
	 *  (`FormDef.java::initEvalContext`). */
	| "form"
	/** A question's starting value: form logic, where a Date and time answer
	 *  can also take `device-datetime-default()`. */
	| "form-default"
	/** A queried choice list's filter, evaluated for each candidate row of
	 *  the form's itemset. */
	| "form-choice-filter"
	/** An entry's datums and a form's links, evaluated by the session
	 *  (`SessionWrapper.getEvaluationContext`). */
	| "session"
	/** A menu's or a form's display condition and badge
	 *  (`MenuLoader.getMenuDisplayables`). */
	| "menu"
	/** A member of a form's case change other than a write's value. */
	| "case-operation"
	/** The value a case change writes. */
	| "case-write-value"
	/** A case list's calculated column, which the case store compiles over
	 *  each listed case. */
	| "detail-column"
	/** An ID mapping's condition, evaluated on each entity row. */
	| "detail-row"
	/** A case list's calculated sort, evaluated once for each entity row as
	 *  the list loads (`NodeEntityFactory.getEntity`), then compared
	 *  (`EntitySorter`). */
	| "detail-order"
	/** The case list filter, a test of each device case row
	 *  (`EvaluationContext.expandReferenceAccumulator`). */
	| "detail-node-test"
	/** A list button's condition, evaluated on the entity list before a row
	 *  is chosen (`Detail.getCustomActions`). */
	| "detail-action"
	/** The Search button's condition: a list action the worker's device
	 *  evaluates with the Search settings. */
	| "search-button"
	/** A Details tab's condition, rows and filter, and the case line above a
	 *  form, evaluated on the entity detail. */
	| "detail-tab"
	/** The key a device lookup's callout result is read by, evaluated in the
	 *  entity list's context. */
	| "callout-result"
	/** A value a device lookup sends with its callout. */
	| "callout-extra"
	/** A Search field's required condition or check, which the device
	 *  evaluates with its Java Pattern engine before the query is sent. */
	| "search-prompt-check"
	/** A Search field's default or hidden value, which the device evaluates
	 *  before the query is sent. */
	| "search-prompt-value"
	/** A Search field's table choices' filter, evaluated by the device. */
	| "search-prompt-options"
	/** A Search field's queried choices, evaluated by the device's itemset
	 *  (`ItemSetUtils`). */
	| "search-prompt-choices"
	/** A search filter's value and a project search's parameter, which the
	 *  device works out before the request is sent. */
	| "search-request"
	/** The owners a search leaves out, which the device works out before the
	 *  request and CommCare HQ's case search reads. */
	| "owner-exclusion"
	/** A Search field's own condition and the separate Search condition.
	 *  Core works out the runtime subtrees before HQ reads the query. */
	| "server-search";

/** Which calls a record rule holds at a site (`cells.ts::CALL_READINGS`). */
export type SiteCallReading =
	| "none"
	| "column"
	| "operation"
	| "write-value"
	| "worker-search"
	| "server-search";

/** Whether Core installs the `here()` handler where the site evaluates:
 *  `installed` names the registrations (`jr-handler:here` in
 *  `lib/commcare/surface/surface.json`) whose evaluator is this site's;
 *  `unverified` is a site an entity screen may evaluate with the handler that
 *  no native walk has shown; `absent` is a site none of the handler's
 *  registrations evaluates; `server` is CommCare HQ's case search, which
 *  registers no such function. */
export type SiteHere =
	| { readonly kind: "installed"; readonly by: readonly string[] }
	| { readonly kind: "unverified"; readonly by: readonly string[] }
	| { readonly kind: "absent" }
	| { readonly kind: "server" };

export interface SiteFacts {
	/** The rule set the slot's expression starts in (`context.ts::slotContext`). */
	readonly ruleSet: "record" | "form";
	readonly here: SiteHere;
	/** The device's Java Pattern engine reads `regex()` throughout a record
	 * rule, only in the pieces Core evaluates before Search, or nowhere. */
	readonly pattern: boolean | "search-runtime";
	/** The device evaluates the rule before a search is sent, so it chooses
	 *  between clauses itself. */
	readonly devicePrompt: boolean;
	/** Whether the slot's profile includes Search (`CS`). This can mean a
	 *  filter shared with HQ's case search, or a device expression evaluated
	 *  against the records that search supplies. */
	readonly serverSearch: "never" | "always" | "when-searchable";
	/** The calls a record rule holds at the site. */
	readonly calls: SiteCallReading;
	/** `position()` reads a row the checker finds in scope: a choice
	 *  candidate, a repeat entry, a case row or a restored record
	 *  (`typeChecker.ts::rowPositionInScope`). `device` holds it only while
	 *  CommCare HQ's case search does not read the slot. */
	readonly rowPosition: "never" | "in-scope" | "device";
	/** `random()` and `uuid()` as tests of each device case row: the device
	 *  draws once per case it tests (Core's `XPathRandomFunc` and
	 *  `XPathUuidFunc`, which nothing caches), and the case store draws once
	 *  per listed row (`compileExpression.ts::compileCaseRowDraw`,
	 *  `compileCaseRowUuid` and `randomBase36`, each of which reads the listed
	 *  row). `sleep()` stands where they do: the device waits once per case
	 *  it tests (`XPathSleepFunc.evalBody`) and the case store returns its
	 *  second argument without waiting (`compileExpression.ts::compileSleep`). */
	readonly caseRowDraw: boolean;
	/** `random()` and `uuid()` as the value of each device case row: the
	 *  device draws once per entity as the list loads and sorts by what it
	 *  drew (`NodeEntityFactory.getEntity`, `EntitySorter`), Formplayer again
	 *  on each request (`EntityScreenHelper.initEntities`) and Android again
	 *  on each load. The case store holds Android draws across page reads
	 *  (`sortKeys.ts::sortedBy` computes each key once per row). `sleep()`
	 *  stands here too: the device waits once per entity as the list loads,
	 *  and the case store returns the value without waiting. */
	readonly caseRowValueDraw: boolean;
}

/** The Android and CLI registrations of `here()` on an entity list. */
const ENTITY_LIST_INSTALLERS = [
	"commcare-android/app/src/org/commcare/activities/EntitySelectActivity.java::EntitySelectActivity.evalContext",
	"commcare-android/app/src/org/commcare/tasks/EntityLoaderHelper.kt::EntityLoaderHelper",
	"commcare-android/app/src/org/commcare/gis/EntityMapUtils.kt::EntityMapUtils.getEntities",
	"commcare-core/src/cli/java/org/commcare/util/screen/EntityScreen.java::EntityScreen.initReferences",
] as const;
/** Android's entity detail. Formplayer evaluates details and persistent
 *  tiles with the handler too (`MenuSession.java::getEvalContextWithHereFuncHandler`),
 *  which the surface does not extract yet. */
const ENTITY_DETAIL_INSTALLERS = [
	"commcare-android/app/src/org/commcare/fragments/EntityDetailFragment.java::EntityDetailFragment.getFactoryContextForRef",
] as const;

const site = (
	facts: Partial<SiteFacts> & Pick<SiteFacts, "ruleSet">,
): SiteFacts => ({
	here: { kind: "absent" },
	pattern: false,
	devicePrompt: false,
	serverSearch: "never",
	calls: "none",
	rowPosition: "never",
	caseRowDraw: false,
	caseRowValueDraw: false,
	...facts,
});

export const SITE_FACTS: Readonly<Record<ExpressionSite, SiteFacts>> = {
	form: site({ ruleSet: "form" }),
	"form-default": site({ ruleSet: "form" }),
	"form-choice-filter": site({ ruleSet: "record", rowPosition: "in-scope" }),
	session: site({ ruleSet: "form" }),
	menu: site({ ruleSet: "record" }),
	"case-operation": site({
		ruleSet: "record",
		calls: "operation",
		rowPosition: "in-scope",
	}),
	"case-write-value": site({
		ruleSet: "record",
		calls: "write-value",
		rowPosition: "in-scope",
	}),
	"detail-column": site({
		ruleSet: "record",
		here: { kind: "installed", by: ENTITY_LIST_INSTALLERS },
		serverSearch: "when-searchable",
		calls: "column",
	}),
	"detail-row": site({
		ruleSet: "record",
		here: { kind: "installed", by: ENTITY_LIST_INSTALLERS },
		serverSearch: "when-searchable",
	}),
	"detail-order": site({
		ruleSet: "record",
		here: { kind: "installed", by: ENTITY_LIST_INSTALLERS },
		serverSearch: "when-searchable",
		caseRowValueDraw: true,
	}),
	"detail-node-test": site({
		ruleSet: "record",
		here: { kind: "unverified", by: [] },
		serverSearch: "when-searchable",
		rowPosition: "device",
		caseRowDraw: true,
	}),
	"detail-action": site({
		ruleSet: "record",
		here: { kind: "unverified", by: [] },
	}),
	"search-button": site({
		ruleSet: "record",
		here: { kind: "unverified", by: [] },
		calls: "worker-search",
	}),
	"detail-tab": site({
		ruleSet: "record",
		here: { kind: "unverified", by: ENTITY_DETAIL_INSTALLERS },
	}),
	"callout-result": site({
		ruleSet: "form",
		here: { kind: "installed", by: ENTITY_LIST_INSTALLERS },
	}),
	"callout-extra": site({
		ruleSet: "form",
		here: { kind: "unverified", by: [] },
	}),
	"search-prompt-check": site({
		ruleSet: "record",
		pattern: true,
		devicePrompt: true,
		calls: "worker-search",
		rowPosition: "in-scope",
	}),
	"search-prompt-value": site({
		ruleSet: "record",
		devicePrompt: true,
		calls: "worker-search",
		rowPosition: "in-scope",
	}),
	"search-prompt-options": site({ ruleSet: "record", calls: "worker-search" }),
	"search-prompt-choices": site({ ruleSet: "form" }),
	"search-request": site({ ruleSet: "record", calls: "worker-search" }),
	"owner-exclusion": site({
		ruleSet: "record",
		serverSearch: "always",
		calls: "worker-search",
	}),
	"server-search": site({
		ruleSet: "record",
		here: { kind: "server" },
		pattern: "search-runtime",
		serverSearch: "always",
		calls: "server-search",
	}),
};

/** Every slot's site. */
export const SLOT_SITES: {
	readonly [Slot in ExpressionSlotName]: ExpressionSite;
} = {
	// A question's form logic and texts.
	relevant: "form",
	validate: "form",
	calculate: "form",
	default_value: "form-default",
	required: "form",
	repeat_count: "form",
	ids_query: "form",
	lookup_options_source: "form-choice-filter",
	choice_rows: "form",
	choice_row_label: "form",
	choice_row_value: "form",
	choice_row_sort: "form",
	assessment_user_score: "form",
	deliver_entity_id: "form",
	deliver_entity_name: "form",
	deliver_work_area_id: "form",
	android_app_input: "form",
	addFirstLabel: "form",
	addLabel: "form",
	label: "form",
	hint: "form",
	help: "form",
	validate_msg: "form",
	extended_text: "form",
	extended_hint: "form",
	extended_help: "form",
	extended_validate_msg: "form",
	qr_code: "form",
	spoken_text: "form",
	option_label: "form",
	option_extended_text: "form",
	// A form's menu entry, session and links.
	form_selection_source: "session",
	form_entry_value: "session",
	form_display_condition: "menu",
	form_badge: "menu",
	form_open_condition: "form",
	form_close_condition: "form",
	form_link_condition: "session",
	form_link_datum_xpath: "session",
	// A form's case changes.
	case_operation_target_expression: "case-operation",
	case_operation_condition: "case-operation",
	case_operation_close_condition: "case-operation",
	case_operation_name: "case-operation",
	case_operation_owner: "case-operation",
	case_operation_type_condition: "case-operation",
	case_operation_type_expression: "case-operation",
	case_operation_retype_expression: "case-operation",
	case_operation_retype_condition: "case-operation",
	case_operation_owner_condition: "case-operation",
	case_operation_later_owner: "case-operation",
	case_operation_later_owner_condition: "case-operation",
	case_operation_rename: "case-operation",
	case_operation_rename_condition: "case-operation",
	case_operation_modified_at: "case-operation",
	case_operation_modified_by: "case-operation",
	case_operation_write_value: "case-write-value",
	case_operation_write_condition: "case-operation",
	case_operation_guard_type_expression: "case-operation",
	case_operation_link_target_expression: "case-operation",
	// A menu and its case list.
	module_display_condition: "menu",
	module_badge: "menu",
	case_list_filter: "detail-node-test",
	case_list_action_condition: "detail-action",
	search_button_display_condition: "search-button",
	case_list_column_expression: "detail-column",
	case_list_sort_expression: "detail-order",
	case_list_mapping_condition: "detail-row",
	case_detail_tab_condition: "detail-tab",
	case_detail_tab_rows: "detail-tab",
	case_detail_tab_filter: "detail-tab",
	case_form_context_line: "detail-tab",
	device_lookup_result_key: "callout-result",
	device_lookup_extra_value: "callout-extra",
	// Its Search.
	search_input_required_when: "search-prompt-check",
	search_input_validation_rule: "search-prompt-check",
	search_input_default: "search-prompt-value",
	search_input_hidden_value: "search-prompt-value",
	search_input_options: "search-prompt-options",
	search_choice_rows: "search-prompt-choices",
	search_choice_label: "search-prompt-choices",
	search_choice_value: "search-prompt-choices",
	search_choice_sort: "search-prompt-choices",
	search_filter_value: "search-request",
	project_search_parameter: "search-request",
	excluded_owner_ids: "owner-exclusion",
	search_input_predicate: "server-search",
	case_search_filter: "server-search",
};

export function slotSite(slot: ExpressionSlotName): ExpressionSite {
	return SLOT_SITES[slot];
}

export function siteFacts(slot: ExpressionSlotName): SiteFacts {
	return SITE_FACTS[slotSite(slot)];
}
