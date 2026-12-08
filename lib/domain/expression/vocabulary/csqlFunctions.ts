/**
 * The functions CommCare HQ's case search registers
 * (`corehq/apps/case_search/xpath_functions/__init__.py`, the `csql-fn:*`
 * keys of `lib/commcare/surface/surface.json`): a value function computes an
 * operand, a query function is a filter node of its own. Held equal to the
 * surface by `__tests__/surfaceParity.test.ts`.
 */
export const CSQL_FUNCTION_ROWS = {
	date: "value",
	"date-add": "value",
	datetime: "value",
	"datetime-add": "value",
	double: "value",
	now: "value",
	today: "value",
	"unwrap-list": "value",
	"ancestor-exists": "query",
	"fuzzy-date": "query",
	"fuzzy-match": "query",
	"match-all": "query",
	"match-none": "query",
	not: "query",
	"phonetic-match": "query",
	selected: "query",
	"selected-all": "query",
	"selected-any": "query",
	"starts-with": "query",
	"subcase-count": "query",
	"subcase-exists": "query",
	"within-distance": "query",
} as const satisfies Record<string, "value" | "query">;

export type CsqlFunctionName = keyof typeof CSQL_FUNCTION_ROWS;

/** The registered names of one kind, in table order. */
export function csqlFunctionNames(kind: "value" | "query"): string[] {
	return Object.entries(CSQL_FUNCTION_ROWS)
		.filter(([, held]) => held === kind)
		.map(([name]) => name);
}
