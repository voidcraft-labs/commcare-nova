import { FUNCTION_REGISTRY } from "../expressionFunctions";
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

/** A boolean test that never reads position can share the query's WHERE
 * clause. Every other test needs the case datum before display narrowing. */
export function needsCaseDatumNodeTest(expression: Expression): boolean {
	if (!caseDatumTestAlwaysBoolean(expression)) return true;
	let evaluatesNodeTest = false;
	walkExpressionNodes(expression, (node) => {
		if (
			(node.kind === "call" &&
				node.fn === "position" &&
				node.args.length === 0) ||
			(node.kind === "call" &&
				node.fn === "boolean" &&
				node.args.some((argument) => !caseDatumTestAlwaysBoolean(argument))) ||
			((node.kind === "and" || node.kind === "or") &&
				node.clauses.some((clause) => !caseDatumTestAlwaysBoolean(clause))) ||
			(node.kind === "not" && !caseDatumTestAlwaysBoolean(node.clause)) ||
			(node.kind === "if" && !caseDatumTestAlwaysBoolean(node.cond)) ||
			(node.kind === "cases" &&
				(restoredCasePosition(node) !== undefined ||
					node.where.some((test) => !caseDatumTestAlwaysBoolean(test))))
		)
			evaluatesNodeTest = true;
	});
	return evaluatesNodeTest;
}
