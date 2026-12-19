import {
	CASE_DATUM_NUMERIC_CALLS,
	FUNCTION_REGISTRY,
} from "../expressionFunctions";
import { type Expression, isConditionArm, restoredCasePosition } from "./types";
import { walkExpressionNodes } from "./walk";

export function caseDatumTestAlwaysBoolean(expression: Expression): boolean {
	if (isConditionArm(expression)) return true;
	switch (expression.kind) {
		case "term":
			return (
				expression.term.kind === "literal" &&
				typeof expression.term.value === "boolean"
			);
		case "if":
			return (
				caseDatumTestAlwaysBoolean(expression.then) &&
				caseDatumTestAlwaysBoolean(expression.else)
			);
		case "switch":
			return (
				expression.cases.every(({ then }) =>
					caseDatumTestAlwaysBoolean(then),
				) && caseDatumTestAlwaysBoolean(expression.fallback)
			);
		case "call":
			return FUNCTION_REGISTRY.get(expression.fn)?.returnType === "boolean";
		default:
			return false;
	}
}

/** A Boolean test can share the query's WHERE clause when it has no positional
 * reads or held-value conversions. XPath arithmetic uses binary floating point
 * even inside an ordinary comparison. */
export function needsCaseDatumNodeTest(expression: Expression): boolean {
	if (!caseDatumTestAlwaysBoolean(expression)) return true;
	let evaluatesNodeTest = false;
	walkExpressionNodes(expression, (node) => {
		if (
			node.kind === "arith" ||
			node.kind === "negate" ||
			node.kind === "double" ||
			(node.kind === "call" &&
				(["boolean", "cond", "position"].includes(node.fn) ||
					CASE_DATUM_NUMERIC_CALLS.has(node.fn))) ||
			((node.kind === "and" || node.kind === "or") &&
				node.clauses.some((clause) => !caseDatumTestAlwaysBoolean(clause))) ||
			(node.kind === "not" && !caseDatumTestAlwaysBoolean(node.clause)) ||
			node.kind === "if" ||
			node.kind === "switch" ||
			node.kind === "coalesce" ||
			(node.kind === "cases" &&
				(node.source === "casedb" ||
					restoredCasePosition(node) !== undefined ||
					node.where.some((test) => !caseDatumTestAlwaysBoolean(test))))
		)
			evaluatesNodeTest = true;
	});
	return evaluatesNodeTest;
}
