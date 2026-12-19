import { partAnswer } from "../answers";
import { isCoreCalendarDate } from "../calendarDate";
import { deviceNumberOrDateText, deviceNumberText } from "./numberLiteral";
import type { Choice, ComparisonKind, Expression, Literal } from "./types";

/** A value known for every case and worker. Keep the class Core compares
 * until a text operation requests its spelling. Undefined means unknown,
 * distinct from the blank string and the numeric result NaN. */
type Value = string | number | boolean | { instantText: string } | undefined;

function literal(node: Literal | Choice): Value {
	if (node.kind !== "literal") return;
	// A record Boolean literal is quoted. Only a condition supplies a Boolean.
	const value = node.value;
	if (typeof value === "number") return value;
	const text = String(value ?? "");
	// A typed instant prints its literal text inside concat but a comparison
	// can use its moment. Leave that comparison to the temporal rules.
	return node.data_type === "datetime" && text ? { instantText: text } : text;
}

function numeric(value: Value): number | undefined {
	if (value === undefined || typeof value === "object") return;
	if (typeof value !== "string") return Number(value);
	const parsed = deviceNumberOrDateText(value);
	if (typeof parsed === "number") return parsed;
	// A date can depend on the worker's day-number epoch. Other failed
	// conversions are known NaN, including malformed decimal text.
	// Only digits, dots and dashes survived toNumeric. DateUtils splits
	// on dashes, drops trailing empty fields and parses three Java ints.
	const fields = /^(\d+)-(\d+)-(\d+)-*$/.exec(parsed);
	if (!fields) return Number.NaN;
	const year = Number(fields[1]);
	return year <= 2_147_483_647 &&
		isCoreCalendarDate(year, Number(fields[2]), Number(fields[3]))
		? undefined
		: Number.NaN;
}

function truth(value: Value): boolean | undefined {
	if (value === undefined) return;
	return typeof value === "number" ? Math.abs(value) > 1e-12 : Boolean(value);
}

/** XPathEqExpr compares Booleans before numbers and numbers before text.
 * XPathCmpExpr always orders numbers. NaN is unequal even to itself. */
function compare(
	kind: ComparisonKind,
	left: Value,
	right: Value,
): boolean | undefined {
	if (left === undefined || right === undefined) return;
	if (typeof left === "object" || typeof right === "object") return;
	if (kind === "eq" || kind === "neq") {
		if (typeof left === "boolean" || typeof right === "boolean")
			return (truth(left) === truth(right)) === (kind === "eq");
		if (typeof left === "string" && typeof right === "string")
			return (left === right) === (kind === "eq");
	}
	const a = numeric(left);
	const b = numeric(right);
	if (a === undefined || b === undefined) return;
	switch (kind) {
		case "eq":
		case "neq":
			return Math.abs(a - b) < 1e-12 === (kind === "eq");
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

/** Switch and membership use the same chain of equalities. Work out the
 * subject once, including its numeric reading for a number on the right. */
export function fixedSwitchTest(on: Expression) {
	const value = fixed(on);
	const asNumber = typeof value === "string" ? numeric(value) : value;
	return (when: Literal | Choice) => {
		const right = literal(when);
		return compare("eq", typeof right === "number" ? asNumber : value, right);
	};
}

export function fixedColumnTruth(node: Expression): boolean | undefined {
	return truth(fixed(node));
}

export function fixedColumnText(node: Expression): string | undefined {
	const value = fixed(node);
	if (value === undefined) return;
	if (typeof value === "object") return value.instantText;
	return typeof value === "number" ? deviceNumberText(value) : String(value);
}

/** A Search answer check also asks for the truth of the conditions it
 * just visited. Keep each fixed result through that walk, even on an open
 * expression supplied by an editor. No case, clock or session is read. */
const fixed = partAnswer("fixed column value", readFixed, {
	heldWhileDeriving: true,
});

function readFixed(node: Expression): Value {
	switch (node.kind) {
		case "term":
			return node.term.kind === "literal" ? literal(node.term) : undefined;
		case "match-all":
		case "match-none":
			return node.kind === "match-all";
		case "not": {
			const value = fixedColumnTruth(node.clause);
			return value === undefined ? undefined : !value;
		}
		case "and":
		case "or": {
			if (node.clauses.length === 1) return fixed(node.clauses[0]);
			// A later clause can decide the result on every row. Earlier
			// reads still run, even when the final value is known.
			let known = true;
			for (const clause of node.clauses) {
				const value = fixedColumnTruth(clause);
				if (value === (node.kind === "or")) return value;
				if (value === undefined) known = false;
			}
			return known ? node.kind === "and" : undefined;
		}
		case "eq":
		case "neq":
		case "lt":
		case "lte":
		case "gt":
		case "gte":
			return compare(node.kind, fixed(node.left), fixed(node.right));
		case "in": {
			const test = fixedSwitchTest(node.left);
			let known = true;
			for (const value of node.values) {
				const equal = test(value);
				if (equal) return true;
				if (equal === undefined) known = false;
			}
			return known ? false : undefined;
		}
		case "between": {
			// The lower comparison runs first. A failed bound skips the
			// upper one even if that bound would read a case or a prompt.
			const left = fixed(node.left);
			const lower = node.lower
				? compare(node.lowerInclusive ? "gte" : "gt", left, fixed(node.lower))
				: true;
			if (lower === false || !node.upper) return node.lower ? lower : undefined;
			const upper = compare(
				node.upperInclusive ? "lte" : "lt",
				left,
				fixed(node.upper),
			);
			return upper === false ? false : lower && upper;
		}
		case "is-blank": {
			// A presence test needs the actual nodeset. The other two
			// spellings compare Core's string value, so even zero has text.
			if (node.spelling === "present-and-not-empty") return;
			const text = fixedColumnText(node.left);
			return text === undefined ? undefined : text === "";
		}
		case "if": {
			const chosen = fixedColumnTruth(node.cond);
			if (chosen === undefined) return;
			return fixed(chosen ? node.then : node.else);
		}
		case "switch": {
			const test = fixedSwitchTest(node.on);
			for (const branch of node.cases) {
				const chosen = test(branch.when);
				if (chosen === undefined) return;
				if (chosen) return fixed(branch.then);
			}
			return fixed(node.fallback);
		}
		case "coalesce":
			// This is the value selected. Core still evaluates every argument
			// for the separate question of whether it reads a Search answer.
			for (const [index, branch] of node.values.entries()) {
				const value = fixed(branch);
				if (
					index === node.values.length - 1 ||
					(value !== "" && !Number.isNaN(value))
				)
					return value;
			}
			return;
		case "concat": {
			const parts: string[] = [];
			for (const part of node.parts) {
				const text = fixedColumnText(part);
				if (text === undefined) return;
				parts.push(text);
			}
			return parts.join("");
		}
		case "call": {
			if (node.fn === "cond") {
				if (node.args.length < 3 || node.args.length % 2 !== 1) return;
				for (let index = 0; index < node.args.length - 1; index += 2) {
					const chosen = fixedColumnTruth(node.args[index]);
					if (chosen === undefined) return;
					if (chosen) return fixed(node.args[index + 1]);
				}
				return fixed(node.args[node.args.length - 1]);
			}
			if (node.args.length !== 1) return;
			if (node.fn === "string") return fixedColumnText(node.args[0]);
			if (node.fn === "string-length")
				return fixedColumnText(node.args[0])?.length;
			if (node.fn === "boolean") return fixedColumnTruth(node.args[0]);
			if (node.fn === "number") return numeric(fixed(node.args[0]));
			if (node.fn !== "int") return;
			const value = numeric(fixed(node.args[0]));
			return value === undefined ? undefined : Math.trunc(value);
		}
		case "double":
			return numeric(fixed(node.value));
		case "negate": {
			const value = numeric(fixed(node.value));
			return value === undefined ? undefined : -value;
		}
		case "arith": {
			const left = numeric(fixed(node.left));
			const right = numeric(fixed(node.right));
			if (left === undefined || right === undefined) return;
			switch (node.op) {
				case "+":
					return left + right;
				case "-":
					return left - right;
				case "*":
					return left * right;
				case "div":
					return left / right;
				case "mod":
					return left % right;
				case "quotient":
					// Whole division uses a zero check and a signed remainder.
					return compare("eq", right, 0)
						? left / right
						: (left - (left % right)) / right;
			}
		}
	}
}
