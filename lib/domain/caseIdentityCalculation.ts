import type { Expression } from "./expression/types";

/** A conditional owner is safe when every realized case ID still contains a
 * fresh unmodified UUID. Operations that can crop or replace it never count. */
export function createsFreshCaseId(
	expression: Expression | undefined,
): boolean {
	if (!expression) return true;
	switch (expression.kind) {
		case "call":
			return expression.fn === "uuid" && expression.args.length === 0;
		case "concat":
			return expression.parts.some(createsFreshCaseId);
		case "if":
			return (
				createsFreshCaseId(expression.then) &&
				createsFreshCaseId(expression.else)
			);
		case "switch":
			return (
				expression.cases.every(({ then }) => createsFreshCaseId(then)) &&
				createsFreshCaseId(expression.fallback)
			);
		case "coalesce":
			return createsFreshCaseId(expression.values[0]);
		default:
			return false;
	}
}
