import { partAnswer } from "../answers";
import { isCoreCalendarDate } from "../calendarDate";
import { expressionChildren } from "./children";
import { selectAnswerTokens } from "./choiceValue";
import {
	compileXPathTranslation,
	deviceChunkedText,
	deviceSubstring,
	deviceSubstringAt,
	javaIntValue,
	sortedDeviceText,
} from "./deviceText";
import { deviceNumberOrDateText, deviceNumberText } from "./numberLiteral";
import {
	type Choice,
	type ComparisonKind,
	type Expression,
	isConditionArm,
	isExpression,
	type Literal,
	type PropertyRef,
	type Term,
} from "./types";
import { functionRow } from "./vocabulary/functions";

/** A displayed result proves this Search has a row. Its size can still
 * vary, so it supplies neither a fixed number nor fixed display text. */
const nonemptyRosterSize = Symbol("nonempty Search roster size");

/** A value known for every case and worker. Keep the class Core compares
 * until a text operation requests its spelling. Undefined means unknown,
 * distinct from the blank string and the numeric result NaN. */
type Value =
	| string
	| number
	| boolean
	| { instantText: string }
	| typeof nonemptyRosterSize
	| undefined;
type ReadValue = (node: Expression) => Value;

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
	if (
		value === undefined ||
		value === nonemptyRosterSize ||
		typeof value === "object"
	)
		return;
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
	if (left === nonemptyRosterSize || right === nonemptyRosterSize) {
		// At a threshold of one or less every integer above one gives
		// the same answer. Compare one and two with Core's normal rules,
		// including its tolerance near one. Larger thresholds stay open.
		const threshold = numeric(left === nonemptyRosterSize ? right : left);
		if (threshold === undefined || threshold > 1) return;
		const at = (size: number) =>
			left === nonemptyRosterSize
				? compare(kind, size, threshold)
				: compare(kind, threshold, size);
		const one = at(1);
		return one === at(2) ? one : undefined;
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
export function fixedSwitchTest(on: Expression, read: ReadValue = fixed) {
	return switchTestFor(read(on));
}

function switchTestFor(value: Value) {
	const asNumber = typeof value === "string" ? numeric(value) : value;
	return (when: Literal | Choice) => {
		const right = literal(when);
		return compare("eq", typeof right === "number" ? asNumber : value, right);
	};
}

export function fixedColumnTruth(
	node: Expression,
	read: ReadValue = fixed,
): boolean | undefined {
	return truth(read(node));
}

/** A Boolean test has just two outcomes. A self count prints the same
 * choice as 1 or 0. A comparison with a fixed value can require one
 * specific outcome. Both operands still run, even the fixed one. */
export function comparedColumnGuard(node: Expression, read: ReadValue = fixed) {
	if (!isConditionArm(node) || !("right" in node)) return;
	for (const side of ["left", "right"] as const) {
		const guard = node[side];
		const count = guard.kind === "count" && guard.via.kind === "self";
		if (
			!count &&
			!isConditionArm(guard) &&
			!(guard.kind === "call" && guard.fn === "boolean")
		)
			continue;
		// A lone clause can retain its own value on the wire.
		if (
			(guard.kind === "and" || guard.kind === "or") &&
			guard.clauses.length === 1
		)
			continue;
		const other = side === "left" ? node.right : node.left;
		const value = read(other);
		if (value === undefined) continue;
		const result = (choice: boolean) => {
			const operand = count ? Number(choice) : choice;
			return side === "left"
				? compare(node.kind, operand, value)
				: compare(node.kind, value, operand);
		};
		const yes = result(true);
		const no = result(false);
		if (yes !== undefined && no !== undefined) return { guard, other, yes, no };
	}
}

function blankValue(value: Value) {
	return value === undefined ? undefined : value === "" || Number.isNaN(value);
}

/** Core skips a numeric NaN before asking for a coalesce result's text.
 * The literal word "NaN" is a present value. */
export function fixedColumnBlank(
	node: Expression,
	read: ReadValue = fixed,
): boolean | undefined {
	return blankValue(read(node));
}

export function fixedColumnText(
	node: Expression,
	read: ReadValue = fixed,
): string | undefined {
	return valueText(read(node));
}

function valueText(value: Value): string | undefined {
	if (value === undefined || value === nonemptyRosterSize) return;
	if (typeof value === "object") return value.instantText;
	return typeof value === "number" ? deviceNumberText(value) : String(value);
}

/** Core's CaseChildElement and HQ's CaseDBXMLGenerator both supply these
 * text nodes on every case. Don't infer identity for optional or related
 * nodes, conversions (NaN), or repeated calls that may return new values. */
function requiredRowText(
	node: Expression | PropertyRef,
): PropertyRef | undefined {
	const value = node.kind === "term" ? node.term : node;
	if (
		value.kind !== "prop" ||
		(value.via && value.via.kind !== "self") ||
		value.listedCase ||
		value.searchStoredKey ||
		value.searchNameAlias ||
		value.searchAncestorCaseId ||
		value.searchIndexKey
	)
		return;
	switch (value.property) {
		case "case_name":
		case "case_id":
		case "case_type":
		case "owner_id":
		case "status":
			return value;
	}
}

function sameRowText(
	left: Expression | PropertyRef,
	right: Expression,
): boolean {
	const a = requiredRowText(left);
	const b = requiredRowText(right);
	return !!a && !!b && a.property === b.property && a.caseType === b.caseType;
}

/** TreeUtilities.tryBatchChildFetch can evaluate a leading attribute
 * test's right path once against the displayed case, before visiting
 * candidates. In particular @case_id != @case_id can match other rows.
 * The usual exclusion of related cases ends the batch before any authored
 * test. A query including those related cases has no such exclusion. */
export function leadingResultAttributeTests(
	rows: Extract<Expression, { kind: "cases" }>,
): number {
	return resultAttributeComparisons(rows, "xml").length;
}

/** An attribute compared with itself can match fewer than all the
 * returned cases in a batch. Equality still keeps the displayed case.
 * Inequality can keep other rows, so it proves neither an empty roster
 * nor a nonempty one. */
export function keepsDisplayedResult(test: Expression): boolean {
	return (
		test.kind === "eq" &&
		(sameRowText(test.left, test.right) ||
			(test.left.kind === "term" &&
				test.left.term.kind === "case-row-type" &&
				test.right.kind === "term" &&
				test.right.term.kind === "case-row-type"))
	);
}

/** StorageBackedTreeRoot also evaluates a calculated right operand in
 * the enclosing context. The XML tree batches only paths and quoted text.
 * Each bracket after the first ordinary test reads the candidate instead. */
export function resultAttributeComparisons(
	rows: Extract<Expression, { kind: "cases" }>,
	storage: "xml" | "indexed",
) {
	const comparisons: {
		left: Expression;
		right: Expression;
		negate: boolean;
	}[] = [];
	if (rows.source !== "search-results" || !rows.includeRelatedSearchRows)
		return comparisons;
	for (const test of rows.where) {
		if (
			test.kind !== "eq" &&
			test.kind !== "neq" &&
			!(test.kind === "in" && test.values.length === 1)
		)
			break;
		// Core considers only a string literal or a path on the right.
		// A calculated operand starts ordinary row evaluation.
		const right =
			test.kind === "in"
				? test.values[0]
				: test.right.kind === "term"
					? test.right.term
					: test.right;
		if (
			storage === "xml" &&
			((right.kind === "literal" && typeof right.value !== "string") ||
				(isExpression(right) &&
					right.kind !== "project" &&
					right.kind !== "cases"))
		)
			break;
		const left = test.left;
		if (left.kind !== "term") break;
		const key = requiredRowText(left)?.property;
		if (left.term.kind !== "case-row-type" && (!key || key === "case_name"))
			break;
		comparisons.push({
			left,
			right:
				test.kind === "in"
					? { kind: "term", term: test.values[0] }
					: test.right,
			negate: test.kind === "neq",
		});
	}
	return comparisons;
}

/** Core matches Java strings as UTF-16 units. Even unknown text contains,
 * starts and ends with the empty string. This determines the outcome only:
 * both arguments still run, including any reads of submitted answers. */
function textMatch(
	mode: "contains" | "starts-with" | "ends-with",
	haystack: Expression | PropertyRef,
	needle: Expression,
	read: ReadValue,
): boolean | undefined {
	const value = fixedColumnText(needle, read);
	if (value === "" || sameRowText(haystack, needle)) return true;
	if (value === undefined || haystack.kind === "prop") return;
	const text = fixedColumnText(haystack, read);
	switch (mode) {
		case "contains":
			return text?.includes(value);
		case "starts-with":
			return text?.startsWith(value);
		case "ends-with":
			return text?.endsWith(value);
	}
}

/** A Search answer check also asks for the truth of the conditions it
 * just visited. Keep each fixed result through that walk, even on an open
 * expression supplied by an editor. No case, clock or session is read. */
const fixed: ReadValue = partAnswer(
	"fixed column value",
	(node: Expression) => readFixed(node, fixed),
	{
		heldWhileDeriving: true,
	},
);

type Alternative = Exclude<Value, undefined>;
type Alternatives = readonly Alternative[] | undefined;
const MAX_ALTERNATIVES = 16;

/** A switch, range or membership test can print its subject more than once.
 * The same row does not guarantee the same draw or clock reading. */
const changesWithinRow = partAnswer(
	"column can change within a row",
	(node: Expression | Term): boolean => {
		if (node.kind === "now" || node.kind === "today") return true;
		if (node.kind === "call") {
			const effect = functionRow(node.fn)?.effect;
			if (effect === "fresh" || effect === "clock") return true;
		}
		return expressionChildren(node).some(
			(child) => child.kind !== "relation" && changesWithinRow(child.value),
		);
	},
	{ heldWhileDeriving: true },
);

/** Values on the paths that finish without a submitted answer. Keep a
 * bounded union for each node, never the paths themselves. A value the
 * case can supply freely, or an over-budget union, stays unknown. The
 * caller still checks every required read in the original formula. */
export function columnValuesWithoutAnswers(
	requires: (node: Expression, use: "consume" | "true" | "false") => boolean,
) {
	function read(node: Expression): Value {
		const values = alternatives(node);
		return values?.length === 1 ? values[0] : undefined;
	}

	// Only subjects that missed earlier tests reach this comparison.
	// Prepare each subject once, including its numeric spelling in a switch.
	function repeatedTest<T>(
		on: Expression | PropertyRef,
		prepare: (value: Alternative) => (item: T) => boolean | undefined,
	) {
		const values = on.kind === "prop" ? undefined : alternatives(on);
		if (!values?.length) return (_items: readonly T[]) => undefined;
		const stable = values.length === 1 || !changesWithinRow(on);
		const remaining = values.map(prepare);
		return (options: readonly T[]) => {
			if (
				!options.length ||
				remaining.length * options.length > MAX_ALTERNATIVES
			)
				return;
			let possible = false;
			let certain = true;
			for (let i = remaining.length - 1; i >= 0; i--) {
				// An option can itself be a conditional value. A subject
				// stops here only if every possible option stops it.
				const check = remaining[i];
				const first = check(options[0]);
				const matched = options.every(
					(option, index) => index === 0 || check(option) === first,
				)
					? first
					: undefined;
				if (matched !== false) possible = true;
				if (matched !== true) certain = false;
				else if (stable) remaining.splice(i, 1);
			}
			return !possible ? false : certain ? true : undefined;
		};
	}

	function switchTest(on: Expression) {
		const test = repeatedTest(on, switchTestFor);
		return (when: Literal | Choice) => test([when]);
	}

	function selectionStops(
		node: Extract<Expression, { kind: "multi-select-contains" }>,
	) {
		// XPathSelectedFunc pads the unchanged answer and Java-trimmed
		// option with spaces. A hit ends 'any', a miss ends 'all'.
		const stop = repeatedTest<string>(node.property, (value) => {
			const text =
				typeof value === "string" && value.length <= MAX_FOLDED_UNITS
					? ` ${value} `
					: undefined;
			return (option) =>
				text === undefined
					? undefined
					: text.includes(option) === (node.quantifier === "any");
		});
		return (value: Literal | Choice | Expression) => {
			const choices = isExpression(value)
				? alternatives(value)
				: [literal(value)];
			if (!choices) return;
			const options: string[] = [];
			for (const option of choices) {
				if (typeof option !== "string") return;
				let start = 0;
				let end = option.length;
				while (start < end && option.charCodeAt(start) <= 0x20) start++;
				while (end > start && option.charCodeAt(end - 1) <= 0x20) end--;
				options.push(` ${option.slice(start, end)} `);
			}
			return stop(options);
		};
	}

	// Reuse Core's scalar operations for each small combination of
	// operands. Never infer that two occurrences of a repeated
	// calculation (possibly random) return the same value.
	function everyCombination(
		node: Expression,
		accept: (value: Value) => boolean,
	): boolean {
		const varying: {
			operand: Expression;
			choices: readonly Alternative[];
			stride: number;
		}[] = [];
		let count = 1;
		for (const child of expressionChildren(node)) {
			if (child.kind !== "expression") continue;
			const choices = alternatives(child.value);
			if (!choices || choices.length < 2) continue;
			if (
				count * choices.length > MAX_ALTERNATIVES ||
				varying.some((item) => item.operand === child.value)
			)
				return false;
			varying.push({ operand: child.value, choices, stride: count });
			count *= choices.length;
		}
		if (!varying.length) return false;
		for (let i = 0; i < count; i++) {
			const candidate = readFixed(node, (operand) => {
				const part = varying.find((item) => item.operand === operand);
				return part
					? part.choices[Math.floor(i / part.stride) % part.choices.length]
					: read(operand);
			});
			if (!accept(candidate)) return false;
		}
		return true;
	}

	const alternatives: (node: Expression) => Alternatives = partAnswer(
		"column values without a Search answer",
		(node: Expression): Alternatives => {
			const known = fixed(node);
			if (known !== undefined) return [known];
			// A short circuit can be the only path that avoids an answer.
			if (
				node.kind === "and" ||
				node.kind === "or" ||
				node.kind === "multi-select-contains" ||
				(node.kind === "between" && node.lower && node.upper)
			) {
				if (
					(node.kind === "and" || node.kind === "or") &&
					node.clauses.length === 1
				)
					return alternatives(node.clauses[0]);
				const yes = !requires(node, "true");
				return yes === !requires(node, "false") ? undefined : [yes];
			}

			const values: Alternative[] = [];
			let units = 0;
			function add(value: Value): boolean {
				if (value === undefined) return false;
				if (values.some((previous) => Object.is(previous, value))) return true;
				if (values.length === MAX_ALTERNATIVES) return false;
				if (typeof value === "string") units += value.length;
				if (values.length && units > MAX_FOLDED_UNITS) return false;
				values.push(value);
				return true;
			}
			if (
				node.kind !== "if" &&
				node.kind !== "switch" &&
				!(node.kind === "call" && node.fn === "cond")
			) {
				const result = readFixed(node, read);
				if (result !== undefined) return [result];
				if (
					node.kind === "in" &&
					node.values.length > 1 &&
					changesWithinRow(node.left)
				)
					return;
				return everyCombination(node, add) ? values : undefined;
			}

			function keep(branch: Expression): boolean {
				if (requires(branch, "consume")) return true;
				return alternatives(branch)?.every(add) ?? false;
			}
			if (node.kind === "switch") {
				if (requires(node.on, "consume")) return;
				const test = switchTest(node.on);
				for (const branch of node.cases) {
					const chosen = test(branch.when);
					if (chosen !== false && !keep(branch.then)) return;
					if (chosen === true) return values;
				}
				return keep(node.fallback) ? values : undefined;
			}
			const args =
				node.kind === "if" ? [node.cond, node.then, node.else] : node.args;
			if (args.length < 3 || args.length % 2 !== 1) return;
			for (let i = 0; i < args.length - 1; i += 2) {
				if (!requires(args[i], "true") && !keep(args[i + 1])) return;
				if (requires(args[i], "false")) return values;
			}
			return keep(args[args.length - 1]) ? values : undefined;
		},
		{ heldWhileDeriving: true },
	);

	function agrees(
		node: Expression,
		test: (value: Value) => boolean | undefined,
	) {
		const values = alternatives(node);
		if (!values?.length) return;
		const result = test(values[0]);
		return values.every((value) => test(value) === result) ? result : undefined;
	}

	return {
		read,
		switchTest,
		selectionStops,
		// Each bound may pass on its own even if no single subject
		// passes both. Leave the two reads independent for a fresh draw.
		missesRange(node: Extract<Expression, { kind: "between" }>) {
			const values = alternatives(node.left);
			return (
				values !== undefined &&
				values.length > 1 &&
				!changesWithinRow(node.left) &&
				everyCombination(node, (value) => value === false)
			);
		},
		truth: (node: Expression) => agrees(node, truth),
		blank: (node: Expression) => agrees(node, blankValue),
		hasText: (node: Expression) =>
			agrees(node, (value) => {
				const text = valueText(value);
				return text === undefined ? undefined : text !== "";
			}),
	};
}

/** An unknown result does not by itself show that a worker can change
 * the outcome. For example, a function of literals can be outside the
 * fixed operations below. Look for actual inputs to the result before
 * relying on either outcome of a guard. */
export const columnCanVary = partAnswer(
	"Column depends on a worker or row value",
	(node: Expression | Term): boolean => {
		if (!isExpression(node))
			return (
				node.kind !== "literal" &&
				node.kind !== "choice" &&
				node.kind !== "case-type" &&
				node.kind !== "fixed-location" &&
				node.kind !== "input" &&
				node.kind !== "search-field-nodes"
			);
		const value = fixed(node);
		if (value !== undefined) return value === nonemptyRosterSize;
		if (node.kind === "count" && node.via.kind === "self")
			return node.where !== undefined && columnCanVary(node.where);
		if (
			node.kind === "if" ||
			node.kind === "switch" ||
			(node.kind === "call" && node.fn === "cond")
		) {
			const selected = selectedArm(node);
			if (selected) return columnCanVary(selected);
		}
		if (node.kind === "call") {
			const effect = functionRow(node.fn)?.effect;
			if (effect === "fresh" || effect === "clock" || node.fn === "position")
				return true;
			if (node.fn === "sleep" && node.args.length === 2)
				return columnCanVary(node.args[1]);
		}
		if (
			node.kind === "cases" ||
			node.kind === "table-lookup" ||
			node.kind === "table-rows" ||
			node.kind === "worker-groups" ||
			node.kind === "locations" ||
			node.kind === "choice-name"
		)
			return true;
		const children = expressionChildren(node);
		// Other leaves are supplied outside the expression (a clock, the
		// list's language, a session value or the worker's location).
		return (
			(children.length === 0 &&
				node.kind !== "call" &&
				node.kind !== "value-list") ||
			children.some(
				(child) => child.kind === "relation" || columnCanVary(child.value),
			)
		);
	},
	{ heldWhileDeriving: true },
);

function selectedArm(
	node: Extract<Expression, { kind: "if" | "switch" | "call" }>,
): Expression | undefined {
	if (node.kind === "switch") {
		const test = fixedSwitchTest(node.on);
		for (const branch of node.cases) {
			const chosen = test(branch.when);
			if (chosen === undefined) return;
			if (chosen) return branch.then;
		}
		return node.fallback;
	}
	const args =
		node.kind === "if" ? [node.cond, node.then, node.else] : node.args;
	if (args.length < 3 || args.length % 2 !== 1) return;
	for (let index = 0; index < args.length - 1; index += 2) {
		const chosen = fixedColumnTruth(args[index]);
		if (chosen === undefined) return;
		if (chosen) return args[index + 1];
	}
	return args[args.length - 1];
}

function fixedIndex(node: Expression, read: ReadValue): number | undefined {
	const value = numeric(read(node));
	return value === undefined ? undefined : javaIntValue(value);
}

// A short formula with nested separators can expand exponentially. Stop
// folding before materializing a large join or sorting a large list. This
// limits only what is statically known, never what the worker receives.
const MAX_FOLDED_UNITS = 4096;

function fixedJoin(
	args: readonly Expression[],
	chunked: boolean,
	read: ReadValue,
) {
	if (args.length < (chunked ? 3 : 1)) return;
	const separator = fixedColumnText(args[0], read);
	if (separator === undefined) return;
	let units = chunked ? 0 : separator.length * Math.max(0, args.length - 2);
	const pieces: string[] = [];
	for (let index = chunked ? 2 : 1; index < args.length; index++) {
		const text = fixedColumnText(args[index], read);
		if (text === undefined) return;
		units += text.length;
		if (units > MAX_FOLDED_UNITS) return;
		pieces.push(text);
	}
	if (!chunked) return pieces.join(separator);
	const size = fixedIndex(args[1], read);
	if (size === undefined) return;
	return deviceChunkedText(pieces.join(""), separator, size, MAX_FOLDED_UNITS);
}

function fixedSort(args: readonly Expression[], by: boolean, read: ReadValue) {
	const required = by ? 2 : 1;
	if (args.length !== required && args.length !== required + 1) return;
	const text = fixedColumnText(args[0], read);
	if (text === undefined || text.length > MAX_FOLDED_UNITS) return;
	const values = selectAnswerTokens(text);
	if (!values.length) return;
	const ascending =
		args.length === required || fixedColumnTruth(args[required], read);
	if (ascending === undefined) return;
	let comparisons: readonly string[] | undefined;
	if (by) {
		const other = fixedColumnText(args[1], read);
		if (other === undefined || other.length > MAX_FOLDED_UNITS) return;
		comparisons = selectAnswerTokens(other);
		if (comparisons.length !== values.length) return;
	}
	return sortedDeviceText(values.slice(), ascending ? 1 : -1, comparisons);
}

function readFixed(node: Expression, read: ReadValue): Value {
	if (
		node.kind === "if" ||
		node.kind === "switch" ||
		(node.kind === "call" && node.fn === "cond")
	) {
		const selected = selectedArm(node);
		return selected && read(selected);
	}
	switch (node.kind) {
		case "term":
			return node.term.kind === "literal" ? literal(node.term) : undefined;
		case "match-all":
		case "match-none":
			return node.kind === "match-all";
		case "count": {
			// Projecting a required text node preserves the row count.
			const rows =
				node.via.kind === "project" &&
				node.via.value.kind === "prop" &&
				requiredRowText(node.via.value)
					? node.via.of
					: node.via;
			if (
				rows.kind === "cases" &&
				rows.source === "search-results" &&
				rows.supplier === undefined
			) {
				// In a Results column the displayed row belongs to this
				// Search's roster. A filter or later position can still
				// leave a query of that roster empty.
				const firstRowTest = leadingResultAttributeTests(rows);
				let nonempty = rows.restoredPosition === undefined;
				for (let i = 0; i < rows.where.length; i++) {
					if (i < firstRowTest) {
						nonempty &&= keepsDisplayedResult(rows.where[i]);
						continue;
					}
					const passed = read(rows.where[i]);
					if (passed === false) return 0;
					if (passed !== true) nonempty = false;
				}
				if (!nonempty) return;
				return rows.first || rows.currentSearchResultRow
					? 1
					: nonemptyRosterSize;
			}
			// A self count is 1 or if(condition, 1, 0). The condition
			// still runs, even if its result is known for every case.
			if (node.via.kind !== "self") return;
			if (node.where === undefined) return 1;
			const present = fixedColumnTruth(node.where, read);
			return present === undefined ? undefined : Number(present);
		}
		case "not": {
			const value = fixedColumnTruth(node.clause, read);
			return value === undefined ? undefined : !value;
		}
		case "and":
		case "or": {
			if (node.clauses.length === 1) return read(node.clauses[0]);
			// A later clause can decide the result on every row. Earlier
			// reads still run, even when the final value is known.
			let known = true;
			for (const clause of node.clauses) {
				const value = fixedColumnTruth(clause, read);
				if (value === (node.kind === "or")) return value;
				if (value === undefined) known = false;
			}
			return known ? node.kind === "and" : undefined;
		}
		case "eq":
		case "neq":
			if (sameRowText(node.left, node.right)) return node.kind === "eq";
			return compare(node.kind, read(node.left), read(node.right));
		case "lt":
		case "lte":
		case "gt":
		case "gte":
			return compare(node.kind, read(node.left), read(node.right));
		case "in": {
			const test = fixedSwitchTest(node.left, read);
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
			const left = read(node.left);
			const lower = node.lower
				? compare(node.lowerInclusive ? "gte" : "gt", left, read(node.lower))
				: true;
			if (lower === false || !node.upper) return node.lower ? lower : undefined;
			const upper = compare(
				node.upperInclusive ? "lte" : "lt",
				left,
				read(node.upper),
			);
			return upper === false ? false : lower && upper;
		}
		case "is-blank": {
			// A presence test needs the actual nodeset. The other two
			// spellings compare Core's string value, so even zero has text.
			if (node.spelling === "present-and-not-empty") return;
			const text = fixedColumnText(node.left, read);
			return text === undefined ? undefined : text === "";
		}
		case "match":
			if (node.mode !== "starts-with") return;
			return textMatch(node.mode, node.property, node.value, read);
		case "coalesce":
			// This is the value selected. Core still evaluates every argument
			// for the separate question of whether it reads a Search answer.
			for (const [index, branch] of node.values.entries()) {
				const value = read(branch);
				if (index === node.values.length - 1 || blankValue(value) !== true)
					return value;
			}
			return;
		case "concat": {
			const parts: string[] = [];
			for (const part of node.parts) {
				const text = fixedColumnText(part, read);
				if (text === undefined) return;
				parts.push(text);
			}
			return parts.join("");
		}
		case "call": {
			const { fn, args } = node;
			switch (fn) {
				case "substr": {
					if (args.length !== 2 && args.length !== 3) return;
					const text = fixedColumnText(args[0], read);
					if (text === undefined || text === "") return text;
					const start = fixedIndex(args[1], read);
					const end =
						args.length === 3 ? fixedIndex(args[2], read) : text.length;
					if (start === undefined || end === undefined) return;
					return deviceSubstring(text, start, end);
				}
				case "substring-before":
				case "substring-after": {
					if (args.length !== 2) return;
					const text = fixedColumnText(args[0], read);
					const marker = fixedColumnText(args[1], read);
					if (text === undefined || marker === undefined) return;
					return deviceSubstringAt(fn, text, marker);
				}
				case "translate": {
					if (args.length !== 3) return;
					const text = fixedColumnText(args[0], read);
					const from = fixedColumnText(args[1], read);
					const to = fixedColumnText(args[2], read);
					if (text === undefined || from === undefined || to === undefined)
						return;
					return compileXPathTranslation(from, to)(text);
				}
				case "join":
				case "join-chunked":
					return fixedJoin(args, fn === "join-chunked", read);
				case "sort":
				case "sort-by":
					return fixedSort(args, fn === "sort-by", read);
				case "selected-at":
				case "count-selected": {
					if (args.length !== (fn === "selected-at" ? 2 : 1)) return;
					const source = read(args[0]);
					if (typeof source !== "string") return;
					const entries = selectAnswerTokens(source);
					if (fn === "count-selected") return entries.length;
					const index = fixedIndex(args[1], read);
					return index === undefined ? undefined : entries[index];
				}
			}
			if (node.fn === "contains" || node.fn === "ends-with") {
				if (node.args.length !== 2) return;
				return textMatch(node.fn, node.args[0], node.args[1], read);
			}
			if (node.args.length !== 1) return;
			if (node.fn === "string") return fixedColumnText(node.args[0], read);
			if (node.fn === "string-length")
				return fixedColumnText(node.args[0], read)?.length;
			if (node.fn === "boolean") return fixedColumnTruth(node.args[0], read);
			const value = numeric(read(node.args[0]));
			if (value === undefined) return;
			switch (node.fn) {
				case "number":
					return value;
				case "int":
					return Math.trunc(value);
				case "abs":
					return Math.abs(value);
				case "ceiling":
					return Math.ceil(value);
				case "floor":
					return Math.floor(value);
				case "round":
					return Math.floor(value + 0.5);
				default:
					return;
			}
		}
		case "date-coerce": {
			// FunctionUtils.toDate preserves both empty text and numeric
			// NaN. They still differ when a later operation prints them.
			const value = read(node.value);
			return blankValue(value) ? value : undefined;
		}
		case "double":
			return numeric(read(node.value));
		case "negate": {
			const value = numeric(read(node.value));
			return value === undefined ? undefined : -value;
		}
		case "arith": {
			const left = numeric(read(node.left));
			const right = numeric(read(node.right));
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
