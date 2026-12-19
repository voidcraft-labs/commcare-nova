import { literal, term } from "./expression/builders";
import type { Expression } from "./expression/types";
import type { Column } from "./modules";
import {
	calculationForLocalCase,
	readsOnlySearchAnswers,
} from "./searchResultDetail";

/** Core counts the root at current()/../../results even for a case in
 * casedb. A guarded calculation over the case itself therefore uses its
 * Results value on that case too. The row still belongs to casedb. Never
 * synthesize a Search response or submitted answers for a local case.
 *
 * Inline Search prints a direct Results formula on the case list itself.
 * Advanced entries can draw that same list over restored cases. A sorted
 * answer formula lives in the ordinary slot but needs the same lazy read.
 * A separate Search has its own detail and leaves the case formula alone. */
export function searchResultCaseValue(
	column: Extract<Column, { kind: "calculated" }>,
	inlineSearch = false,
): Expression | undefined {
	const text = column.searchResultDetail;
	if (text && "text" in text) return term(literal(text.text));
	const result = column.searchResultCalculation;
	if (result && (inlineSearch || !result.searchOnly))
		return calculationForLocalCase(result.expression);
	if (inlineSearch && !result && readsOnlySearchAnswers(column.expression))
		return calculationForLocalCase(column.expression);
}
