import {
	and,
	ifExpr,
	isMatchAll,
	isMatchNone,
	matchAll,
	matchNone,
	not,
	or,
} from "./builders";
import { caseDatumTestAlwaysBoolean } from "./caseDatumNodeTest";
import { readsSearchRow } from "./csqlPositions";
import { literalInstantText } from "./instantOperand";
import { mapExpressionAst } from "./mapAst";
import type { Expression } from "./types";

type FilterSlot = "case-datum" | "case-search";

/** Record emission's boolean simplifier. Authored trees remain untouched. */
export function simplifyForEmission(
	expression: Expression,
	slot?: FilterSlot,
): Expression {
	return mapExpressionAst(expression, {
		mapExpression: (node) => {
			switch (node.kind) {
				case "if":
					// The device evaluates this test as one XPath before sending
					// the chosen clause to HQ. Keep its short-circuit order and
					// any dormant reads it guards, even beside a fixed Boolean.
					if (slot === "case-search" && !readsSearchRow(node.cond))
						return ifExpr(
							node.cond,
							simplifyForEmission(node.then, slot),
							simplifyForEmission(node.else, slot),
						);
					return undefined;
				case "and":
					return simplifyLogical(node.clauses, "and", slot);
				case "or":
					return simplifyLogical(node.clauses, "or", slot);
				case "not":
					return not(simplifyForEmission(node.clause, slot));
				case "is-blank": {
					if (node.left.kind === "term" && node.left.term.kind === "literal")
						return node.left.term.value === null || node.left.term.value === ""
							? matchAll()
							: matchNone();
					// A negated number is a number, never blank.
					let negated: Expression = node.left;
					while (negated.kind === "negate") negated = negated.value;
					if (
						negated !== node.left &&
						negated.kind === "term" &&
						negated.term.kind === "literal" &&
						typeof negated.term.value === "number"
					)
						return matchNone();
					// A date and time made of a literal that names a moment is that
					// moment's text (`instantOperand.ts::literalInstantText`).
					const coerced =
						node.left.kind === "datetime-coerce" ? node.left.value : undefined;
					if (
						coerced?.kind === "term" &&
						coerced.term.kind === "literal" &&
						typeof coerced.term.value === "string" &&
						literalInstantText(coerced.term.value) !== undefined
					)
						return matchNone();
					return undefined;
				}
				default:
					return undefined;
			}
		},
	});
}
function simplifyLogical(
	clauses: readonly Expression[],
	kind: "and" | "or",
	slot: FilterSlot | undefined,
): Expression {
	// Removing an identity from `number and true()` could expose the number
	// as the result of a native XPath bracket, changing which rows it selects.
	if (
		slot === "case-datum" &&
		clauses.length > 1 &&
		clauses.some((clause) => !caseDatumTestAlwaysBoolean(clause))
	)
		return kind === "and"
			? and(clauses[0], clauses[1], ...clauses.slice(2))
			: or(clauses[0], clauses[1], ...clauses.slice(2));
	const kept: Expression[] = [];
	for (const clause of clauses) {
		const simple = simplifyForEmission(clause, slot);
		if (kind === "and" ? isMatchNone(simple) : isMatchAll(simple))
			return kind === "and" ? matchNone() : matchAll();
		if (kind === "and" ? isMatchAll(simple) : isMatchNone(simple)) continue;
		if (simple.kind === kind) kept.push(...simple.clauses);
		else kept.push(simple);
	}
	if (kept.length === 0) return kind === "and" ? matchAll() : matchNone();
	if (kept.length === 1) return kind === "and" ? and(kept[0]) : or(kept[0]);
	return kind === "and"
		? and(kept[0], kept[1], ...kept.slice(2))
		: or(kept[0], kept[1], ...kept.slice(2));
}
export function effectiveFilterForEmission(
	filter: Expression | undefined,
	slot?: FilterSlot,
): Expression | undefined {
	if (filter === undefined) return undefined;
	const simplified = simplifyForEmission(filter, slot);
	return isMatchAll(simplified) ? undefined : simplified;
}
export function displayConditionForEmission(
	condition: Expression | undefined,
): Expression | undefined {
	return condition === undefined || isMatchAll(condition)
		? undefined
		: condition;
}
export function displayConditionStartsWithNever(
	condition: Expression | undefined,
): boolean {
	return (
		condition?.kind === "match-none" ||
		(condition?.kind === "and" && condition.clauses[0].kind === "match-none")
	);
}
