// lib/domain/expression/functionAvailability.ts
//
// Where each function stands, in words, computed from the admission cells
// (`functionOffers.ts::functionSites`): the authoring guide's function
// reference and the public function reference both read it, so
// neither keeps an inventory of its own that could drift from what the
// commit gate admits.

import { functionSites } from "./functionOffers";
import { type FunctionName, functionRow } from "./vocabulary/functions";
import type { ExpressionSite } from "./vocabulary/sites";

/** Each site as an author knows it. */
export const SITE_LABELS: { readonly [S in ExpressionSite]: string } = {
	form: "form logic and form text",
	"form-default": "a question's starting value",
	"form-choice-filter": "a queried choice list's filter",
	session: "a form's entry values and form links",
	menu: "a menu's or form's display condition and badge",
	"case-operation": "a case change's conditions and targets",
	"case-write-value": "the value a case change writes",
	"detail-column": "a case list's calculated column",
	"detail-row": "a case list's ID mapping",
	"detail-order": "a case list's calculated sort",
	"detail-node-test": "the case list filter",
	"detail-action": "a case list button's condition",
	"search-button": "the Search button's condition",
	"detail-tab": "a case detail tab's condition, rows and filter",
	"callout-result": "a device lookup's result key",
	"callout-extra": "a value a device lookup sends",
	"search-prompt-check": "a Search field's required condition and check",
	"search-prompt-value": "a Search field's default and hidden value",
	"search-prompt-options": "a Search field's table choice filter",
	"search-prompt-choices": "a Search field's queried choices",
	"search-request": "a search filter's value and a project search's parameter",
	"owner-exclusion": "the owners a search leaves out",
	"server-search": "a Search field's own condition and the search condition",
};

/** Where `name` stands: the sites whose cell holds it (some only inside a
 *  scope the checker finds) and the sites that refuse it. CommCare HQ's
 *  case search settles what it reads by its own rules, so a function it
 *  holds is listed there with that caveat. */
export function functionAvailability(name: FunctionName): {
	readonly held: readonly string[];
	readonly refused: readonly string[];
} {
	const held: string[] = [];
	const refused: string[] = [];
	for (const { site, cell, withSearch } of functionSites(name)) {
		const label = SITE_LABELS[site];
		if (cell.verdict !== "held") {
			refused.push(label);
			continue;
		}
		const within =
			site === "server-search"
				? `${label}, where CommCare HQ's case search reads it`
				: cell.within === "row-position"
					? `${label}, reading the source row`
					: cell.within === "datetime-starting-value"
						? `${label}, for a Date and time question`
						: cell.within === "search-results"
							? `${label}, over Search results`
							: label;
		// A menu's Search sends the list filter as its search condition when it
		// has none of its own, and CommCare HQ's case search refuses it. A
		// calculated sort holds a draw only on a menu without Search.
		held.push(
			withSearch !== undefined && withSearch.verdict !== "held"
				? site === "detail-order"
					? `${within}, on a menu without Search`
					: `${within}, unless the menu's Search also uses it as the search condition`
				: within,
		);
	}
	return { held, refused };
}

/** One paragraph saying where `name` stands, for the authoring guide. */
export function functionAvailabilitySentence(name: FunctionName): string {
	const { held, refused } = functionAvailability(name);
	if (held.length === 0) return "No expression slot holds it.";
	if (refused.length === 0) return "Every expression slot holds it.";
	return `Stands in ${held.join("; ")}. Not in ${refused.join("; ")}; there the check says why.`;
}

/** The argument positions of `name` Core reads as text and nothing else
 *  (`functions.ts`, `textArguments`). */
export function textArgumentPositions(name: FunctionName): readonly number[] {
	return functionRow(name)?.textArguments ?? [];
}

/** What CommCare does with a number, a yes or no or a date at the named
 *  text arguments: it holds the expression and stops with an error when it
 *  runs, so Nova holds it too and says so. `code` spells `string()` for the
 *  surface the sentence stands in. */
export function textArgumentSentence(
	names: readonly string[],
	code: (text: string) => string = (text) => text,
): string | undefined {
	if (names.length === 0) return undefined;
	const listed =
		names.length === 1
			? names[0]
			: `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
	return `CommCare stops with an error when ${listed} is a number, a yes or no or a date. You can wrap such a value in ${code("string()")}.`;
}
