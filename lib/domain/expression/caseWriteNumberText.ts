import type { Uuid } from "../uuid";
import type { Expression } from "./types";

type ReadNumber = (uuid: Uuid, type: "text" | "int" | "decimal") => number;
type Calculation = (answer: ReadNumber) => number;

/** The complete calculation of an untyped case property, using only answers
 * and numbers. XPathArithExpr, XPathNumNegExpr and XPathNumberFunc each read
 * their operands through FunctionUtils.toNumeric. Keep the tree's grouping
 * and convert answers once per read, then wrap only the final result. */
export function caseWriteNumberText(
	expression: Expression,
	fieldType: (uuid: Uuid) => string | undefined,
): { calculate: Calculation; answers: ReadonlySet<Uuid> } | undefined {
	if (expression.kind === "term") return;
	const answers = new Set<Uuid>();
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
					(source.spelling !== undefined && source.spelling !== "relative") ||
					source.rootWildcard
				)
					return;
				const type = fieldType(source.uuid);
				if (type !== "int" && type !== "decimal" && type !== "text") return;
				answers.add(source.uuid);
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
	const calculate = compile(expression);
	if (calculate && answers.size > 0 && converts) return { calculate, answers };
}
