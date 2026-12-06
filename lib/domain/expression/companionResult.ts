import { expressionChildren } from "./children";
import { type Expression, isRelationPath } from "./types";
import { walkExpressionNodes } from "./walk";

const unknownValue = Symbol("unknown");
const missingValue = Symbol("missing companion result");
type Observed =
	| number
	| boolean
	| string
	| typeof unknownValue
	| typeof missingValue;

function isEmptyCompanionPath(node: Expression): boolean {
	while (node.kind === "filtered-nodes") node = node.of;
	return node.kind === "case-list-lookup-counts" && !node.includesOpeningValue;
}

function truth(value: Observed): Observed {
	if (typeof value === "number") return Math.abs(value) > 1e-12;
	if (typeof value === "string") return value.length > 0;
	return value;
}

/** Evaluate only the part of a formula that depends on absent result nodes.
 * A node-set count inspects cardinality without unpacking a value. Core
 * only evaluates the selected if/cond branch and short-circuits and/or. */
function withoutCompanion(node: Expression): Observed {
	switch (node.kind) {
		case "case-list-lookup-counts":
			return node.includesOpeningValue ? unknownValue : missingValue;
		case "match-all":
			return true;
		case "match-none":
			return false;
		case "term":
			if (node.term.kind === "literal") return node.term.value ?? unknownValue;
			break;
		case "count":
			if (!isRelationPath(node.via) && isEmptyCompanionPath(node.via)) return 0;
			break;
		case "if": {
			const condition = truth(withoutCompanion(node.cond));
			if (condition === missingValue) return missingValue;
			if (typeof condition === "boolean")
				return withoutCompanion(condition ? node.then : node.else);
			return optionalBranches(node.then, node.else);
		}
		case "and":
		case "or": {
			const finish = node.kind === "or";
			let dependsOnAnotherAnswer = false;
			for (const child of node.clauses) {
				const value = truth(withoutCompanion(child));
				if (value === missingValue || value === finish) return value;
				if (typeof value !== "boolean") dependsOnAnotherAnswer = true;
			}
			return dependsOnAnotherAnswer ? unknownValue : !finish;
		}
		case "not": {
			const value = truth(withoutCompanion(node.clause));
			return typeof value === "boolean" ? !value : value;
		}
		case "eq":
		case "neq":
		case "lt":
		case "lte":
		case "gt":
		case "gte": {
			const left = withoutCompanion(node.left);
			const right = withoutCompanion(node.right);
			if (left === missingValue || right === missingValue) return missingValue;
			if (typeof left !== "number" || typeof right !== "number")
				return unknownValue;
			switch (node.kind) {
				case "eq":
					return Math.abs(left - right) < 1e-12;
				case "neq":
					return !(Math.abs(left - right) < 1e-12);
				case "lt":
					return left < right;
				case "lte":
					return left <= right;
				case "gt":
					return left > right;
				case "gte":
					return left >= right;
			}
			break;
		}
		case "call":
			if (node.fn === "cond") return choose(node.args);
			break;
	}
	return expressionChildren(node).some(
		(child) =>
			child.kind === "expression" &&
			withoutCompanion(child.value) === missingValue,
	)
		? missingValue
		: unknownValue;
}

function optionalBranches(yes: Expression, no: Expression): Observed {
	const left = withoutCompanion(yes);
	const right = withoutCompanion(no);
	if (left === missingValue || right === missingValue) return missingValue;
	return left === right ? left : unknownValue;
}

function choose(args: readonly Expression[]): Observed {
	const [test, branch, ...later] = args;
	if (!test) return unknownValue;
	if (!branch) return withoutCompanion(test);
	const condition = truth(withoutCompanion(test));
	if (condition === missingValue) return missingValue;
	if (condition === true) return withoutCompanion(branch);
	if (condition === false) return choose(later);
	const first = withoutCompanion(branch);
	const remaining = choose(later);
	if (first === missingValue || remaining === missingValue) return missingValue;
	return first === remaining ? first : unknownValue;
}

const modes = new WeakMap<
	Expression,
	"optional" | "requires-result" | undefined
>();

/** Ordered result nodes remain usable on a platform with no companion for
 * formulas that can run without unpacking a missing node on any branch. */
export function orderedCompanionResultUse(
	expression: Expression,
): "optional" | "requires-result" | undefined {
	if (modes.has(expression)) return modes.get(expression);
	let reads = false;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "case-list-lookup-counts" && !node.includesOpeningValue)
			reads = true;
	});
	const mode = reads
		? withoutCompanion(expression) === missingValue
			? "requires-result"
			: "optional"
		: undefined;
	modes.set(expression, mode);
	return mode;
}
