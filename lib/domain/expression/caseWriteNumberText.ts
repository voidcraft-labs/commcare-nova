import { isCaseScalarTextProperty } from "../caseScalarTextGuard";
import type { Uuid } from "../uuid";
import type { Expression } from "./types";

type ReadNumber = (uuid: Uuid, type: "text" | "int" | "decimal") => number;
type Calculation = (answer: ReadNumber) => number;

/** The complete calculation of an untyped case property, using only answers
 * and numbers. XPathArithExpr, XPathNumNegExpr and XPathNumberFunc each read
 * their operands through FunctionUtils.toNumeric. Keep the tree's grouping
 * and convert answers once per read, then wrap only the final result. */
export function caseWriteNumberText(
	property: string,
	expression: Expression,
	fieldType: (uuid: Uuid) => string | undefined,
): Calculation | undefined {
	if (expression.kind === "term" || isCaseScalarTextProperty(property)) return;
	let readsAnswer = false;
	let converts = false;
	function compile(value: Expression): Calculation | undefined {
		switch (value.kind) {
			case "term": {
				const source = value.term;
				if (source.kind === "literal") {
					const number = source.value;
					if (typeof number === "number" && source.data_type === undefined)
						return () => number;
					return;
				}
				if (
					source.kind !== "field" ||
					source.role !== undefined ||
					source.filters !== undefined ||
					source.spelling !== undefined ||
					source.rootWildcard
				)
					return;
				const type = fieldType(source.uuid);
				if (type !== "int" && type !== "decimal" && type !== "text") return;
				readsAnswer = true;
				converts ||= type === "text";
				return (answer) => answer(source.uuid, type);
			}
			case "call":
				if (value.fn !== "number" || value.args.length !== 1) return;
				converts = true;
				return compile(value.args[0]);
			case "negate": {
				const operand = compile(value.value);
				return operand && ((answer) => -operand(answer));
			}
			case "arith": {
				if (value.op === "quotient") return;
				const left = compile(value.left);
				const right = compile(value.right);
				if (!left || !right) return;
				switch (value.op) {
					case "+":
						return (answer) => left(answer) + right(answer);
					case "-":
						return (answer) => left(answer) - right(answer);
					case "*":
						return (answer) => left(answer) * right(answer);
					case "div":
						return (answer) => left(answer) / right(answer);
					case "mod":
						return (answer) => left(answer) % right(answer);
				}
			}
		}
	}
	// Plain numeric arithmetic keeps its existing numeric writer opinion.
	const result = compile(expression);
	return readsAnswer && converts ? result : undefined;
}
