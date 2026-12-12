import { fixedChoiceText } from "./choiceValue";
import type { Expression } from "./types";

/** Literal guards in form calculations. Core tests a number with
 * FunctionUtils.toBoolean and compares doubles with XPathEqExpr. Keep
 * unknown conditions open, including any that need the worker's answer. */
export function calculationTruth(node: Expression): boolean | undefined {
	switch (node.kind) {
		case "match-all":
			return true;
		case "match-none":
			return false;
		case "term": {
			if (node.term.kind !== "literal") return;
			const value = node.term.value;
			if (typeof value === "number") return Math.abs(value) > 1e-12;
			if (typeof value === "string") return value !== "";
			return value ?? undefined;
		}
		case "negate": {
			const value = literalNumber(node);
			return value === undefined ? undefined : Math.abs(value) > 1e-12;
		}
		case "not": {
			const value = calculationTruth(node.clause);
			return value === undefined ? undefined : !value;
		}
		case "and":
		case "or":
			for (const clause of node.clauses) {
				const value = calculationTruth(clause);
				if (value === undefined || value === (node.kind === "or")) return value;
			}
			return node.kind === "and";
		case "eq":
		case "neq":
		case "lt":
		case "lte":
		case "gt":
		case "gte": {
			// XPathEqExpr compares two strings by their exact contents.
			// A mixed comparison can involve a date or a worker's answer.
			if (node.kind === "eq" || node.kind === "neq") {
				const a = fixedChoiceText(node.left);
				const b = fixedChoiceText(node.right);
				if (a !== undefined && b !== undefined)
					return (a === b) === (node.kind === "eq");
			}
			const left = literalNumber(node.left);
			const right = literalNumber(node.right);
			if (left === undefined || right === undefined) return;
			switch (node.kind) {
				case "eq":
					return Math.abs(left - right) < 1e-12;
				case "neq":
					return Math.abs(left - right) >= 1e-12;
				case "lt":
					return left < right;
				case "lte":
					return left <= right;
				case "gt":
					return left > right;
				case "gte":
					return left >= right;
			}
		}
	}
}

function literalNumber(node: Expression): number | undefined {
	if (node.kind === "negate") {
		const value = literalNumber(node.value);
		return value === undefined ? undefined : -value;
	}
	if (node.kind !== "term" || node.term.kind !== "literal") return;
	const value = node.term.value;
	return typeof value === "number" ? value : undefined;
}

/** A conditional ends a coalesce only if every possible result does.
 * The Basic reader has syntax before these expressions are bound. Both
 * stages use Core's ordered test/result pairs and final fallback. */
export function clockChoiceAlwaysPresent<T>(
	args: readonly T[],
	truth: (test: T) => boolean | undefined,
	present: (value: T) => boolean,
): boolean {
	if (args.length < 3 || args.length % 2 !== 1) return false;
	for (let index = 0; index < args.length - 1; index += 2) {
		const chosen = truth(args[index]);
		if (chosen !== false && !present(args[index + 1])) return false;
		if (chosen === true) return true;
	}
	return present(args[args.length - 1]);
}

/** Core accepts zero and false as present. Any guaranteed value inside
 * a nested coalesce ensures the nested result is also present. */
export function clockAnswerAlwaysPresent(value: Expression): boolean {
	switch (value.kind) {
		case "if":
			return clockChoiceAlwaysPresent(
				[value.cond, value.then, value.else],
				calculationTruth,
				clockAnswerAlwaysPresent,
			);
		case "call":
			return (
				value.fn === "cond" &&
				clockChoiceAlwaysPresent(
					value.args,
					calculationTruth,
					clockAnswerAlwaysPresent,
				)
			);
		case "coalesce":
			return value.values.some(clockAnswerAlwaysPresent);
		case "now":
		case "today":
			return value.clock === undefined;
		case "match-all":
		case "match-none":
			return true;
		default:
			return (
				literalNumber(value) !== undefined || Boolean(fixedChoiceText(value))
			);
	}
}
