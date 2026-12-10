/**
 * The grouping Core reads as no difference in a Search field's check, as the reader leaves it out
 * (`settings.ts::withoutGrouping`).
 *
 * Contract: the reader leaves out exactly what the lane's spelling rule `search-check-grouping`
 * leaves out (`proof/rules/search_check_grouping.py::without_grouping`, whose own test holds the
 * same texts): the parentheses around the whole check, and those around a conjunct of its `and`
 * chain while they hold no `or`, each with the whitespace inside it. The reader holds a check whose
 * publish differs from it by that grouping, so a text the reader ungroups otherwise than the rule
 * would be a respelling nothing records. The plausible failures: a group holding an `or` left out
 * (`(a or b) and c` is not `a or b and c`), a function's or a path's parentheses taken for a group,
 * two tokens joined where a cut stood between them, a text the rule's lexer leaves (a letter
 * outside ASCII outside a string literal) ungrouped, and a text it reads (such a letter inside a
 * string literal) left grouped.
 */
import { describe, expect, it } from "vitest";
import { withoutGrouping } from "../settings";

const ANSWER = "instance('search-input:results')/input/field[@name = 'n']";
const GUARD = `not(count(${ANSWER}) and contains(${ANSWER}, "'") and contains(${ANSWER}, '"'))`;
const OTHER = `not(starts-with(${ANSWER}, 'A'))`;

describe("the grouping a Search check holds that Core reads as no difference", () => {
	it.each([
		[`(${GUARD})`, GUARD],
		[`((${GUARD}))`, GUARD],
		[`( ${GUARD} )`, GUARD],
		[`(${GUARD}) and (${OTHER})`, `${GUARD} and ${OTHER}`],
		[`(${GUARD} and ${OTHER})`, `${GUARD} and ${OTHER}`],
		[`${GUARD} and (${OTHER})`, `${GUARD} and ${OTHER}`],
		[`((${GUARD}) and (${OTHER}))`, `${GUARD} and ${OTHER}`],
		[`true() and (${GUARD})`, `true() and ${GUARD}`],
		[`(true() and ${GUARD})`, `true() and ${GUARD}`],
		[`(true()) and (${GUARD})`, `true() and ${GUARD}`],
		[`(true() and (${GUARD}))`, `true() and ${GUARD}`],
		["(a or b)", "a or b"],
		["((a or b)) and c", "(a or b) and c"],
		["(a and b) and c", "a and b and c"],
		["x and(y)", "x and y"],
		["(x)and y", "x and y"],
		["(a)/b and (c)", "(a)/b and c"],
		["f(a) and (b)", "f(a) and b"],
		["x and ('é')", "x and 'é'"],
		["('é' = \"ü\") and (y)", "'é' = \"ü\" and y"],
	])("leaves out the grouping of %s", (text, left) => {
		expect(withoutGrouping(text)).toBe(left);
	});

	it.each([
		[GUARD],
		[`${GUARD} and ${OTHER}`],
		["(a or b) and c"],
		["a and (b or c)"],
		["a or (b) and (c)"],
		["(a)[1] and b"],
		["(a) = b"],
		["-(a) and b"],
		["f((a))"],
		["x and (é)"],
		["(x) and é = 'é'"],
	])("leaves %s as it stands", (text) => {
		expect(withoutGrouping(text)).toBe(text);
	});
});
