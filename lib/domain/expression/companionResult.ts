import { isDeeplySettled } from "../settled";
import { expressionChildren } from "./children";
import type { ExpressionContext } from "./context";
import { type Expression, isRelationPath } from "./types";
import { walkExpressionNodes } from "./walk";

const unknownValue = Symbol("unknown");
const missingNode = Symbol("invalid companion result path");
const possiblyMissingNode = Symbol(
	"may return an invalid companion result path",
);
const missingValue = Symbol("missing companion result");
const possiblyMissing = Symbol("may need a companion result");
type Observed =
	| number
	| boolean
	| string
	| typeof unknownValue
	| typeof missingNode
	| typeof possiblyMissingNode
	| typeof missingValue
	| typeof possiblyMissing;

/** Where the ordered counts can be read: on the entry's frame (a form, its
 * opening values and its links, `SlotProfile.caseListLookupCounts`), and in
 * a case list lookup, which sees previous results before its own choice is
 * made. */
export function companionResultSequenceInScope({
	profile,
	slot,
}: ExpressionContext) {
	return (
		profile.caseListLookupCounts ||
		slot.slot === "device_lookup_extra_value" ||
		slot.slot === "device_lookup_result_key"
	);
}

type CountBounds = readonly [minimum: number, maximum: number];
const anyCount: CountBounds = [0, Number.POSITIVE_INFINITY];

/** Companion nodes stay fixed while a formula runs. Bounds can narrow a
 * scalar read on the branch where the native sequence has exactly one node. */
export function companionCountBounds(
	node: Expression,
	holds: boolean,
): CountBounds {
	if (node.kind === "not") return companionCountBounds(node.clause, !holds);
	if (node.kind === "and" || node.kind === "or") {
		const intersection = (node.kind === "and") === holds;
		const bounds = node.clauses.map((clause) =>
			companionCountBounds(clause, holds),
		);
		if (intersection)
			return bounds.reduce<CountBounds>(
				([lo, hi], [min, max]) => [Math.max(lo, min), Math.min(hi, max)],
				anyCount,
			);
		return bounds.reduce<CountBounds>(
			([lo, hi], [min, max]) => [Math.min(lo, min), Math.max(hi, max)],
			[Number.POSITIVE_INFINITY, -1],
		);
	}
	if (node.kind === "match-all" || node.kind === "match-none")
		return (node.kind === "match-all") === holds ? anyCount : [0, -1];
	if (
		node.kind !== "eq" &&
		node.kind !== "neq" &&
		node.kind !== "lt" &&
		node.kind !== "lte" &&
		node.kind !== "gt" &&
		node.kind !== "gte"
	)
		return anyCount;
	const { left, right, kind } = node;
	const count = left.kind === "count" ? left : right;
	const literal = left.kind === "count" ? right : left;
	if (
		count.kind !== "count" ||
		isRelationPath(count.via) ||
		count.via.kind !== "case-list-lookup-counts" ||
		count.via.position !== undefined ||
		literal.kind !== "term" ||
		literal.term.kind !== "literal" ||
		typeof literal.term.value !== "number" ||
		!Number.isSafeInteger(literal.term.value)
	)
		return anyCount;
	const limit = literal.term.value;
	const reversed = {
		eq: "eq",
		neq: "neq",
		lt: "gt",
		lte: "gte",
		gt: "lt",
		gte: "lte",
	} as const;
	const complement = {
		eq: "neq",
		neq: "eq",
		lt: "gte",
		lte: "gt",
		gt: "lte",
		gte: "lt",
	} as const;
	const operator = count === left ? kind : reversed[kind];
	switch (holds ? operator : complement[operator]) {
		case "eq":
			return [Math.max(0, limit), limit];
		case "neq":
			return limit === 0 ? [1, anyCount[1]] : anyCount;
		case "lt":
			return [0, limit - 1];
		case "lte":
			return [0, limit];
		case "gt":
			return [Math.max(0, limit + 1), anyCount[1]];
		case "gte":
			return [Math.max(0, limit), anyCount[1]];
	}
}

function missing(value: Observed) {
	return value === missingValue || value === possiblyMissing;
}

function unpack(value: Observed): Observed {
	if (value === missingNode) return missingValue;
	return value === possiblyMissingNode ? possiblyMissing : value;
}

function isEmptyCompanionPath(node: Expression): boolean {
	while (node.kind === "filtered-nodes") node = node.of;
	return node.kind === "case-list-lookup-counts" && !node.includesOpeningValue;
}

function truth(value: Observed): Observed {
	if (typeof value === "number") return Math.abs(value) > 1e-12;
	if (typeof value === "string") return value.length > 0;
	return unpack(value);
}

function numberIfKnown(value: Observed): number | undefined {
	if (typeof value === "number") return value;
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value !== "string") return undefined;
	let start = 0;
	let end = value.length;
	while (start < end && value.charCodeAt(start) <= 0x20) start++;
	while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
	const plain = value.slice(start, end);
	// A string that could be parsed as a date needs the worker's evaluation
	// context, whereas Core's ordinary decimal conversion is context free.
	if (/^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(plain)) return Number(plain);
	return /[0-9]-[0-9]/.test(plain) ? undefined : Number.NaN;
}

function compare(
	kind: "eq" | "neq" | "lt" | "lte" | "gt" | "gte",
	left: Observed,
	right: Observed,
): Observed {
	left = unpack(left);
	right = unpack(right);
	if (left === missingValue || right === missingValue) return missingValue;
	if (left === possiblyMissing || right === possiblyMissing)
		return possiblyMissing;
	if (left === unknownValue || right === unknownValue) return unknownValue;
	if (kind === "eq" || kind === "neq") {
		let equal: boolean;
		if (typeof left === "boolean" || typeof right === "boolean")
			equal = truth(left) === truth(right);
		else if (typeof left === "string" && typeof right === "string")
			equal = left === right;
		else {
			const a = numberIfKnown(left);
			const b = numberIfKnown(right);
			if (a === undefined || b === undefined) return unknownValue;
			equal = Math.abs(a - b) < 1e-12;
		}
		return kind === "eq" ? equal : !equal;
	}
	const a = numberIfKnown(left);
	const b = numberIfKnown(right);
	if (a === undefined || b === undefined) return unknownValue;
	switch (kind) {
		case "lt":
			return a < b;
		case "lte":
			return a <= b;
		case "gt":
			return a > b;
		case "gte":
			return a >= b;
	}
}

/** Evaluate only the part of a formula that depends on absent result nodes.
 * A node-set count inspects cardinality without unpacking a value. Core
 * only evaluates the selected if/cond branch and short-circuits and/or. */
function withoutCompanion(node: Expression): Observed {
	switch (node.kind) {
		case "case-list-lookup-counts":
			return node.includesOpeningValue ? unknownValue : missingNode;
		case "filtered-nodes":
			if (isEmptyCompanionPath(node)) return missingNode;
			break;
		case "match-all":
			return true;
		case "match-none":
			return false;
		case "term":
			if (node.term.kind === "literal") return node.term.value ?? unknownValue;
			break;
		case "count":
			if (!isRelationPath(node.via)) {
				const rows = withoutCompanion(node.via);
				return rows === missingNode ? 0 : missing(rows) ? rows : unknownValue;
			}
			break;
		case "coalesce":
			return coalesced(node.values);
		case "if": {
			const condition = truth(withoutCompanion(node.cond));
			if (missing(condition)) return condition;
			if (typeof condition === "boolean")
				return withoutCompanion(condition ? node.then : node.else);
			return optionalBranches(node.then, node.else);
		}
		case "and":
		case "or": {
			const finish = node.kind === "or";
			let dependsOnAnotherAnswer = false;
			let mayFail = false;
			for (const child of node.clauses) {
				const value = truth(withoutCompanion(child));
				if (value === missingValue)
					return dependsOnAnotherAnswer ? possiblyMissing : missingValue;
				if (value === finish) return mayFail ? possiblyMissing : value;
				if (value === possiblyMissing) mayFail = true;
				if (typeof value !== "boolean") dependsOnAnotherAnswer = true;
			}
			if (mayFail) return possiblyMissing;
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
		case "gte":
			return compare(
				node.kind,
				withoutCompanion(node.left),
				withoutCompanion(node.right),
			);
		case "negate": {
			const value = unpack(withoutCompanion(node.value));
			if (missing(value)) return value;
			const number = numberIfKnown(value);
			return number === undefined ? unknownValue : -number;
		}
		case "arith": {
			const left = unpack(withoutCompanion(node.left));
			const right = unpack(withoutCompanion(node.right));
			if (left === missingValue || right === missingValue) return missingValue;
			if (left === possiblyMissing || right === possiblyMissing)
				return possiblyMissing;
			const a = numberIfKnown(left);
			const b = numberIfKnown(right);
			if (a === undefined || b === undefined) return unknownValue;
			switch (node.op) {
				case "+":
					return a + b;
				case "-":
					return a - b;
				case "*":
					return a * b;
				case "div":
					return a / b;
				case "mod":
					return a % b;
				default:
					return unknownValue;
			}
		}
		case "call":
			if (node.fn === "cond") return choose(node.args);
			if (node.fn === "boolean" && node.args[0])
				return truth(withoutCompanion(node.args[0]));
			break;
	}
	let result: Observed = unknownValue;
	for (const child of expressionChildren(node)) {
		if (child.kind !== "expression") continue;
		const value = unpack(withoutCompanion(child.value));
		if (value === missingValue) return missingValue;
		if (value === possiblyMissing) result = possiblyMissing;
	}
	return result;
}

function optionalBranches(yes: Expression, no: Expression): Observed {
	const left = withoutCompanion(yes);
	const right = withoutCompanion(no);
	return mergeOutcomes(left, right);
}

function mergeOutcomes(left: Observed, right: Observed): Observed {
	if (left === right) return left;
	if (missing(left) || missing(right)) return possiblyMissing;
	return missing(unpack(left)) || missing(unpack(right))
		? possiblyMissingNode
		: unknownValue;
}

function choose(args: readonly Expression[]): Observed {
	const [test, branch, ...later] = args;
	if (!test) return unknownValue;
	if (!branch) return withoutCompanion(test);
	const condition = truth(withoutCompanion(test));
	if (missing(condition)) return condition;
	if (condition === true) return withoutCompanion(branch);
	if (condition === false) return choose(later);
	const first = withoutCompanion(branch);
	const remaining = choose(later);
	return mergeOutcomes(first, remaining);
}

function coalesced(args: readonly Expression[]): Observed {
	// Core evaluates every argument once before its body inspects any value.
	// A path can yield an invalid nodeset harmlessly, until it is unpacked.
	const evaluated = args.map(withoutCompanion);
	if (evaluated.includes(missingValue)) return missingValue;
	if (evaluated.includes(possiblyMissing)) return possiblyMissing;
	return firstPresent(evaluated);
}

function firstPresent(args: readonly Observed[]): Observed {
	const [first, ...rest] = args;
	if (first === undefined) return unknownValue;
	if (!rest.length) return first;
	const value = unpack(first);
	if (missing(value)) return value;
	if (value === unknownValue)
		return mergeOutcomes(unknownValue, firstPresent(rest));
	if (value === "" || (typeof value === "number" && Number.isNaN(value)))
		return firstPresent(rest);
	return value;
}

/** A calculated value always unpacks an absent node, independent of answers. */
export function alwaysUnpacksAbsentCompanionResult(expression: Expression) {
	return unpack(withoutCompanion(expression)) === missingValue;
}

/** Each settled expression's answer. An expression that can still be
 * written keeps none. */
const modes = new WeakMap<
	Expression,
	"optional" | "requires-result" | undefined
>();

/** Ordered result nodes remain usable on a platform with no companion for
 * formulas that can run without unpacking a missing node on any branch. */
export function orderedCompanionResultUse(
	expression: Expression,
): "optional" | "requires-result" | undefined {
	const kept = isDeeplySettled(expression);
	if (kept && modes.has(expression)) return modes.get(expression);
	let reads = false;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "case-list-lookup-counts" && !node.includesOpeningValue)
			reads = true;
	});
	const mode = reads
		? missing(unpack(withoutCompanion(expression)))
			? "requires-result"
			: "optional"
		: undefined;
	if (kept) modes.set(expression, mode);
	return mode;
}
