/**
 * Where CommCare evaluates a slot's expression, as far as admission needs
 * it: the site decides which handlers Core installs and which engine reads
 * the rule. A slot not named here evaluates at no site that installs a
 * handler or reads a pattern.
 */
export type ExpressionSite =
	/** A case list's or detail's entity row: a calculated column, a sort
	 *  calculation, an ID mapping's condition. Android
	 *  (`EntitySelectActivity.evalContext`) and Formplayer
	 *  (`MenuSessionRunnerService.java::addHereFuncHandler`) install `here()`
	 *  while they evaluate the row. */
	| "detail-row"
	/** The key a device lookup's callout result is read by, evaluated in the
	 *  entity list's context with the same `here()` handler. */
	| "callout-result"
	/** A Search field's required condition or check, which the device
	 *  evaluates with its Java Pattern engine before the query is sent. */
	| "search-prompt-check"
	/** A Search field's default or hidden value, which the device evaluates
	 *  before the query is sent. */
	| "search-prompt-value"
	| "elsewhere";

const SLOT_SITES: Readonly<Record<string, ExpressionSite>> = {
	case_list_column_expression: "detail-row",
	case_list_sort_expression: "detail-row",
	case_list_mapping_condition: "detail-row",
	device_lookup_result_key: "callout-result",
	search_input_required_when: "search-prompt-check",
	search_input_validation_rule: "search-prompt-check",
	search_input_default: "search-prompt-value",
	search_input_hidden_value: "search-prompt-value",
};

export function slotSite(slot: string): ExpressionSite {
	return Object.hasOwn(SLOT_SITES, slot) ? SLOT_SITES[slot] : "elsewhere";
}

/** What each site gives an expression. */
export const SITE_FACTS: Readonly<
	Record<
		ExpressionSite,
		{
			/** Core installs the `here()` handler (`functions.ts`, an `entity`
			 *  handler). */
			readonly here: boolean;
			/** The device's Java Pattern engine reads `regex()`. */
			readonly pattern: boolean;
			/** The device evaluates the rule before a search is sent, so it
			 *  chooses between clauses itself. */
			readonly devicePrompt: boolean;
		}
	>
> = {
	"detail-row": { here: true, pattern: false, devicePrompt: false },
	"callout-result": { here: true, pattern: false, devicePrompt: false },
	"search-prompt-check": { here: false, pattern: true, devicePrompt: true },
	"search-prompt-value": { here: false, pattern: false, devicePrompt: true },
	elsewhere: { here: false, pattern: false, devicePrompt: false },
};

export function siteFacts(slot: string) {
	return SITE_FACTS[slotSite(slot)];
}
