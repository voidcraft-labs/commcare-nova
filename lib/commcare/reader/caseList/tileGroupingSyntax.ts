import {
	type CaseTileGrouping,
	caseTileGroupingIdentifierSchema,
} from "@/lib/domain";
import {
	type CaseTileConnectionField,
	type CaseTileConnectionPredicate,
	type CaseTileConnectionTest,
	type CaseTilePositionOperand,
	type CaseTileRowLeaf,
	type CaseTileTextOperand,
	caseTileRowLeafSchema,
	caseTileTextOperations,
	isTilePositionTest,
	tileConnectionPosition,
	tilePositionNumberFunctions,
	tilePositionOperators,
} from "@/lib/domain/caseTileConnectionTest";
import {
	FUNCTION_REGISTRY,
	functionArityIssue,
} from "@/lib/domain/expressionFunctions";
import {
	type FormSyntax,
	staticBoolean,
	visitSyntax,
} from "../../xpath/formSyntax";
import { sharedFormSyntax } from "../syntaxRead";
import { literalText } from "./literalText";

function connectionField(
	node: FormSyntax,
): CaseTileConnectionField | undefined {
	if (node.kind === "group") return connectionField(node.value);
	if (node.kind === "self") return "connected-case";
	if (
		node.kind !== "axis" ||
		node.axis !== "attribute" ||
		node.value.kind !== "name"
	)
		return;
	if (node.value.name === "case_type") return "case-type";
	if (node.value.name === "relationship") return "relationship";
}

function positionOperand(
	node: FormSyntax,
): CaseTilePositionOperand | undefined {
	if (node.kind === "group") return positionOperand(node.value);
	if (node.kind === "number" && Number.isFinite(node.value)) return node.value;
	if (node.kind === "negative") {
		const value = positionOperand(node.value);
		if (value !== undefined)
			return typeof value === "number" && value !== 0
				? -value
				: { operation: "negate", value };
	}
	if (node.kind === "binary") {
		const operation = tilePositionOperators.find((op) => op === node.op);
		if (operation) {
			const left = positionOperand(node.left);
			const right = positionOperand(node.right);
			if (left !== undefined && right !== undefined)
				return { operation, left, right };
		}
	}
	if (node.kind !== "call") return;
	if (node.name === "count" && node.args.length === 1) {
		const leaf = caseRowLeaf(node.args[0]);
		if (leaf) return { operation: "count-case-leaf", leaf };
	}
	if (node.name === "position" && node.args.length === 0) return node.name;
	if (node.args.length === 1) {
		if (node.name === "string-length") {
			const text = textOperand(node.args[0]);
			if (text !== undefined) return { operation: "string-length", text };
		}
		const operation = tilePositionNumberFunctions.find(
			(name) => name === node.name,
		);
		if (operation) {
			const value = positionOperand(node.args[0]);
			if (value !== undefined) return { operation, value };
		}
	}
	if (isChoiceCall(node)) return positionChoice(node.args);
}

function isChoiceCall(node: Extract<FormSyntax, { kind: "call" }>): boolean {
	return (
		(node.name === "if" && node.args.length === 3) ||
		(node.name === "cond" &&
			node.args.length >= 3 &&
			node.args.length % 2 === 1)
	);
}

function positionChoice(
	args: readonly FormSyntax[],
): CaseTilePositionOperand | undefined {
	if (args.length === 1) return positionOperand(args[0]);
	const when = booleanTest(args[0]);
	if (!when) return;
	const yes = positionOperand(args[1]);
	const no = positionChoice(args.slice(2));
	if (yes !== undefined && no !== undefined)
		return { operation: "choose", when, yes, no };
	const fixed = fixedTruth(args[0], when);
	if (fixed !== undefined) return fixed ? yes : no;
}

function textOperand(node: FormSyntax): CaseTileTextOperand | undefined {
	if (node.kind === "group") {
		const value = literalText(node.value, true);
		if (value?.includes("'") && value.includes('"'))
			return { kind: "text", value };
		return textOperand(node.value);
	}
	if (
		node.kind === "call" &&
		node.name === "string" &&
		node.args.length === 1
	) {
		const operand = textOperand(node.args[0]);
		return operand?.kind === "case-leaf"
			? { ...operand, asText: true }
			: operand;
	}
	const leaf = caseRowLeaf(node);
	if (leaf) return { kind: "case-leaf", leaf };
	const field = connectionField(node);
	if (field !== undefined) return { kind: "connection", field };
	if (node.kind === "string") return { kind: "text", value: node.value };
	if (node.kind === "call" && node.name === "concat") {
		const parts = node.args.map(textOperand);
		if (parts.every((part) => part !== undefined))
			return { kind: "concat", parts };
	}
}

/** One parent reaches the index; two reach the case carrying it. */
function caseRowLeaf(node: FormSyntax): CaseTileRowLeaf | undefined {
	if (node.kind === "group") return caseRowLeaf(node.value);
	if (node.kind !== "child") return;
	const steps = connectionSteps(node);
	if (!steps?.[1]) return;
	const [head, index, tail, ...rest] = steps;
	if (
		head.kind === "call" &&
		head.name === "current" &&
		head.args.length === 0 &&
		nameOn(index, "child") === "index"
	) {
		const connection = siblingLeaf(steps.slice(2));
		const parsed = caseTileRowLeafSchema.safeParse({
			...connection,
			fromCase: true,
		});
		return parsed.success ? parsed.data : undefined;
	}
	if (head.kind !== "parent") return;
	let leaf: unknown;
	if (index.kind === "parent") {
		if (!tail) return;
		const attribute = nameOn(tail, "attribute");
		const property = nameOn(tail, "child");
		if (property === "index") leaf = siblingLeaf(rest);
		else if (rest.length !== 0) return;
		else if (attribute) leaf = { name: attribute, attribute: true };
		else if (property && property !== "attachment") leaf = { name: property };
	} else {
		leaf = siblingLeaf(steps.slice(1));
	}
	const parsed = caseTileRowLeafSchema.safeParse(leaf);
	return parsed.success ? parsed.data : undefined;
}

function nameOn(step: FormSyntax, axis: "child" | "attribute") {
	if (step.kind === "axis" ? step.axis !== axis : axis === "attribute") return;
	const named = step.kind === "axis" ? step.value : step;
	return named.kind === "name" && !named.wildcard ? named.name : undefined;
}

function siblingLeaf([source, attribute, ...rest]: readonly FormSyntax[]) {
	if (!source || rest.length !== 0) return;
	const { step, filters } = unpackFilters(source);
	const named =
		step.kind === "axis" && step.axis === "child" ? step.value : step;
	const connection =
		named.kind === "name" && named.wildcard ? "*" : nameOn(step, "child");
	const indexAttribute = attribute && nameOn(attribute, "attribute");
	const predicates = readPredicates(filters);
	if (connection && predicates && (!attribute || indexAttribute))
		return {
			connection,
			...(indexAttribute && { indexAttribute }),
			...(predicates.length > 0 && { filters: predicates }),
		};
}

/** These operands are converted even when the same operand would be ignored
 * as the result of an entire filter. */
function booleanTest(node: FormSyntax): CaseTileConnectionTest | undefined {
	const test = connectionTest(node);
	if (test) return test;
	const value = textOperand(node);
	if (value) return { kind: "text-present", value };
	const position = positionOperand(node);
	if (position !== undefined) {
		if (typeof position === "object")
			return { kind: "position-truth", value: position };
		return {
			kind: "constant",
			matches: position === "position" || Math.abs(position) > 1e-12,
		};
	}
}

function fixedTruth(
	node: FormSyntax,
	parsed: CaseTileConnectionTest | undefined,
) {
	return (
		staticBoolean(node) ??
		(parsed?.kind === "constant" ? parsed.matches : undefined)
	);
}

function choiceTest(
	args: readonly FormSyntax[],
): CaseTileConnectionTest | undefined {
	if (args.length === 1) return connectionTest(args[0]);
	const when = booleanTest(args[0]);
	if (!when) return;
	const yes = connectionTest(args[1]);
	const no = choiceTest(args.slice(2));
	if (yes && no) return { kind: "choose", when, yes, no };
	const fixed = fixedTruth(args[0], when);
	if (fixed !== undefined) return fixed ? yes : no;
}

function connectionTest(node: FormSyntax): CaseTileConnectionTest | undefined {
	if (node.kind === "group") return connectionTest(node.value);
	if (node.kind === "call") {
		if (
			node.args.length === 0 &&
			(node.name === "true" || node.name === "false")
		)
			return { kind: "constant", matches: node.name === "true" };
		if (node.name === "boolean" && node.args.length === 1)
			return booleanTest(node.args[0]);
		if (isChoiceCall(node)) return choiceTest(node.args);
		const operation = caseTileTextOperations.find(
			(match) => match === node.name,
		);
		if (operation && node.args.length === 2) {
			const value = textOperand(node.args[0]);
			const pattern = textOperand(node.args[1]);
			return (
				value && pattern && { kind: "match-text", operation, value, pattern }
			);
		}
		if (node.name !== "not" || node.args.length !== 1) return;
		const test = booleanTest(node.args[0]);
		return test && { kind: "not", test };
	}
	if (node.kind !== "binary") return;
	if (node.op === "and" || node.op === "or") {
		const left = booleanTest(node.left);
		const right = booleanTest(node.right);
		const fixed = fixedTruth(node.left, left);
		if (!right && fixed === (node.op === "or"))
			return { kind: "constant", matches: fixed };
		const kind = node.op === "and" ? "all" : "any";
		return left && right && combineTests(kind, [left, right]);
	}
	if (
		node.op === "=" ||
		node.op === "!=" ||
		node.op === "<" ||
		node.op === "<=" ||
		node.op === ">" ||
		node.op === ">="
	) {
		const left = positionOperand(node.left);
		const right = positionOperand(node.right);
		if (left !== undefined && right !== undefined)
			return { kind: "compare-position", operation: node.op, left, right };
	}
	if (node.op !== "=" && node.op !== "!=") return;
	const value = textOperand(node.left);
	const pattern = textOperand(node.right);
	if (!value || !pattern) return;
	const simple =
		value.kind === "connection" &&
		connectionField(node.left) &&
		pattern.kind === "text"
			? { field: value.field, value: pattern.value }
			: pattern.kind === "connection" &&
					connectionField(node.right) &&
					value.kind === "text"
				? { field: pattern.field, value: value.value }
				: undefined;
	return simple
		? { kind: node.op === "=" ? "is" : "is-not", ...simple }
		: { kind: "match-text", operation: node.op, value, pattern };
}

function combineTests(
	kind: "all" | "any",
	tests: CaseTileConnectionTest[],
): CaseTileConnectionTest {
	return {
		kind,
		tests: tests.flatMap((test) => (test.kind === kind ? test.tests : [test])),
	};
}

function predicate(
	node: FormSyntax,
	at: 1 | "position" = "position",
): CaseTileConnectionPredicate | undefined {
	if (node.kind === "group") return predicate(node.value, at);
	const selected = positionOperand(node);
	if (selected === "position") return { kind: "each-position" };
	if (typeof selected === "number")
		return { kind: "position", position: selected };
	if (selected !== undefined)
		return { kind: "calculate-position", value: selected };
	const condition = connectionTest(node);
	if (!condition) {
		const value = textOperand(node);
		if (value?.kind === "case-leaf") return { kind: "ignore-text", value };
	}
	if (condition || node.kind !== "call" || !isChoiceCall(node))
		return condition;
	return predicateChoice(node.args, at);
}

function predicateChoice(
	args: readonly FormSyntax[],
	at: 1 | "position",
): CaseTileConnectionTest | undefined {
	if (args.length === 1)
		return positionPredicateCondition(predicate(args[0], at), at);
	const when = booleanTest(args[0]);
	if (!when) return;
	const yes = positionPredicateCondition(predicate(args[1], at), at);
	const no = predicateChoice(args.slice(2), at);
	if (yes && no) return { kind: "choose", when, yes, no };
	const fixed = fixedTruth(args[0], when);
	if (fixed !== undefined) return fixed ? yes : no;
}

function positionPredicateCondition(
	test: CaseTileConnectionPredicate | undefined,
	at: 1 | "position" = "position",
): CaseTileConnectionTest | undefined {
	if (test?.kind === "each-position")
		return { kind: "constant", matches: true };
	if (test?.kind === "position" && at === 1)
		return {
			kind: "constant",
			matches: tileConnectionPosition(test.position) === 1,
		};
	if (test?.kind === "calculate-position" || test?.kind === "position")
		return {
			kind: "compare-position",
			operation: "=",
			right: at,
			left:
				test.kind === "position"
					? tileConnectionPosition(test.position)
					: { operation: "int", value: test.value },
		};
	return test;
}

function selectsNoConnections(predicate: CaseTileConnectionPredicate): boolean {
	return (
		(predicate.kind === "constant" && !predicate.matches) ||
		(predicate.kind === "position" &&
			tileConnectionPosition(predicate.position) === 0)
	);
}

function readPredicates(
	nodes: readonly FormSyntax[],
): CaseTileConnectionPredicate[] | undefined {
	const predicates: CaseTileConnectionPredicate[] = [];
	let candidates = true;
	for (const node of nodes) {
		const parsed = predicate(node);
		if (parsed === undefined) {
			if (candidates) return;
			continue;
		}
		predicates.push(parsed);
		// A later filter receives no candidates, so Core never evaluates it.
		candidates &&=
			!selectsNoConnections(parsed) && staticBoolean(node) !== false;
	}
	return predicates;
}

function unpackFilters(node: FormSyntax): {
	step: FormSyntax;
	filters: FormSyntax[];
} {
	const filters: FormSyntax[] = [];
	while (node.kind === "filter") {
		filters.unshift(node.where);
		node = node.base;
	}
	return { step: node, filters };
}

/** Each connection supplies one attribute of the selected kind. Its filter
 * sees the attribute text and position one. */
function projectKeyTest(
	node: FormSyntax,
	attribute: string,
): FormSyntax | undefined {
	switch (node.kind) {
		case "self":
			return {
				...node,
				kind: "axis",
				axis: "attribute",
				value: { ...node, kind: "name", name: attribute, wildcard: false },
			};
		case "parent":
			return { from: node.from, to: node.to, kind: "self" };
		case "binary": {
			const left = projectKeyTest(node.left, attribute);
			const right = projectKeyTest(node.right, attribute);
			return left && right && { ...node, left, right };
		}
		case "child": {
			const steps = connectionSteps(node);
			const head = steps?.[0];
			if (
				head?.kind === "call" &&
				head.name === "current" &&
				head.args.length === 0
			)
				return node;
			if (head?.kind !== "parent" || !steps) return;
			const [, first, ...rest] = steps;
			if (!first) return { from: node.from, to: node.to, kind: "self" };
			return rest.reduce<FormSyntax>(
				(left, step) => ({
					...node,
					left,
					step,
					descendant: false,
				}),
				first,
			);
		}
		case "call": {
			if (node.name === "current" && node.args.length === 0) return node;
			if (node.name === "position" && node.args.length === 0)
				return { from: node.from, to: node.to, kind: "number", value: 1 };
			const args = node.args.map((part) => projectKeyTest(part, attribute));
			if (args.every((part) => part !== undefined)) return { ...node, args };
			return;
		}
		case "group":
		case "negative": {
			const value = projectKeyTest(node.value, attribute);
			return value && { ...node, value };
		}
		case "number":
		case "string":
			return node;
	}
}

function readKeyTests(
	filters: readonly FormSyntax[],
	attribute: string,
	room: CaseTileConnectionPredicate[],
): boolean {
	for (const filter of filters) {
		const projected = projectKeyTest(filter, attribute);
		const test = projected && predicate(projected, 1);
		if (!test) {
			if (room.some(selectsNoConnections)) continue;
			return false;
		}
		const condition = positionPredicateCondition(test, 1);
		if (condition) room.push(condition);
	}
	return true;
}

type TileGroupSelector = Pick<
	CaseTileGrouping,
	"identifier" | "key" | "test" | "predicates"
>;

function abbreviatedSelfAtTail(node: FormSyntax): boolean {
	if (node.kind === "child") return abbreviatedSelfAtTail(node.step);
	if (node.kind === "filter") return abbreviatedSelfAtTail(node.base);
	return node.kind === "self";
}

function connectionSteps(node: FormSyntax): FormSyntax[] | undefined {
	if (
		node.kind === "self" ||
		(node.kind === "axis" &&
			node.axis === "self" &&
			node.value.kind === "call" &&
			node.value.name === "node" &&
			node.value.args.length === 0)
	)
		return [];
	if (node.kind === "filter") {
		// Core only accepts the abbreviated self axis as a whole path step.
		if (abbreviatedSelfAtTail(node.base)) return;
		const steps = connectionSteps(node.base);
		const last = steps?.pop();
		if (steps && last) return [...steps, { ...node, base: last }];
		return;
	}
	if (node.kind !== "child") return [node];
	if (!node.left || node.descendant) return;
	const prefix = connectionSteps(node.left);
	const suffix = connectionSteps(node.step);
	return prefix && suffix && [...prefix, ...suffix];
}

/** HQ places the setting inside this function, which Core tokenizes before install. */
export function hasUnbalancedTileGroupingPath(identifier: string): boolean {
	const endings: string[] = [];
	let quote: string | undefined;
	for (const character of `string(./index/${identifier})`) {
		if (quote !== undefined) {
			if (character === quote) quote = undefined;
		} else if (character === "'" || character === '"') {
			quote = character;
		} else if (character === "(" || character === "[") {
			endings.push(character === "(" ? ")" : "]");
		} else if (
			(character === ")" || character === "]") &&
			endings.pop() !== character
		) {
			return true;
		}
	}
	return quote !== undefined || endings.length > 0;
}

/** Core constructs each function before evaluating any filter or branch. */
function knownGroupingCalls(node: FormSyntax): boolean {
	let known = true;
	visitSyntax(node, (part) => {
		if (part.kind !== "call") return;
		if (part.name === "last" || part.name === "node") {
			known &&= part.args.length === 0;
			return;
		}
		const signature = FUNCTION_REGISTRY.get(part.name);
		known &&=
			signature !== undefined &&
			functionArityIssue(part.name, part.args.length, signature) === undefined;
	});
	return known;
}

/** Read a direct connection selector and the attribute the last step names. */
function readTileGroupIdentifier(
	value: unknown,
): (TileGroupSelector & { missingAttribute?: string }) | undefined {
	if (typeof value !== "string") return;
	const read = sharedFormSyntax(value);
	if (!read.ok || !read.node || !knownGroupingCalls(read.node)) return;
	const steps = connectionSteps(read.node);
	if (!steps || steps.length < 1 || steps.length > 2) return;
	let [selection, attributeStep] = steps;
	let key: CaseTileGrouping["key"];
	let missingAttribute: string | undefined;
	let keyFilters: FormSyntax[] = [];
	if (attributeStep) {
		const { step, filters } = unpackFilters(attributeStep);
		keyFilters = filters;
		const attribute = connectionField(step);
		if (attribute === "case-type" || attribute === "relationship")
			key = attribute;
		else {
			if (
				step.kind !== "axis" ||
				step.axis !== "attribute" ||
				step.value.kind !== "name" ||
				!caseTileGroupingIdentifierSchema.safeParse(step.value.name).success
			)
				return;
			missingAttribute = step.value.name;
		}
	}
	const { step, filters } = unpackFilters(selection);
	selection = step;
	const predicates = readPredicates(filters);
	if (!predicates) return;
	if (
		key !== undefined &&
		!readKeyTests(
			keyFilters,
			key === "case-type" ? "case_type" : "relationship",
			predicates,
		)
	)
		return;
	if (selection.kind === "axis" && selection.axis === "child")
		selection = selection.value;
	if (
		selection.kind !== "name" ||
		(selection.name !== "*" &&
			!caseTileGroupingIdentifierSchema.safeParse(selection.name).success)
	)
		return;
	const tests = predicates.filter(
		(step): step is CaseTileConnectionTest =>
			step.kind !== "position" &&
			step.kind !== "each-position" &&
			step.kind !== "calculate-position" &&
			!isTilePositionTest(step),
	);
	return {
		identifier: selection.name,
		...(key && { key }),
		...(missingAttribute && { missingAttribute }),
		...(tests.length !== predicates.length
			? { predicates }
			: tests.length > 0 && {
					test: tests.length === 1 ? tests[0] : combineTests("all", tests),
				}),
	};
}

/** Parse a connection step the worker can read. */
export function parseTileGroupSourceIdentifier(
	value: unknown,
): TileGroupSelector | undefined {
	const selection = readTileGroupIdentifier(value);
	return selection?.missingAttribute === undefined ? selection : undefined;
}

/** HQ adds `./index/` before the stored path. Core forbids a parent
 * step after that child step. A predicate starts its own relative path. */
export function tileGroupPathBacktracks(identifier: string): boolean {
	const parsed = sharedFormSyntax(`./index/${identifier}`);
	const steps =
		parsed.ok && parsed.node ? connectionSteps(parsed.node) : undefined;
	return (steps ?? []).some((value) => {
		const { step } = unpackFilters(value);
		return (
			step.kind === "parent" ||
			(step.kind === "axis" &&
				step.axis === "parent" &&
				step.value.kind === "call" &&
				step.value.name === "node" &&
				step.value.args.length === 0)
		);
	});
}

/** Core's case indexes expose just case_type and relationship. */
export function tileGroupMissingAttribute(
	identifier: string,
): string | undefined {
	return readTileGroupIdentifier(identifier)?.missingAttribute;
}

/** Match the native unsupported selector, using the same XPath grammar as
 * the held selectors. A string mentioning "last()" is still just text. */
export function tileGroupUsesLastPosition(value: string): boolean {
	const read = sharedFormSyntax(value);
	if (!read.ok || !read.node || !knownGroupingCalls(read.node)) return false;
	const callsLast = (node: FormSyntax): boolean => {
		if (node.kind === "call") {
			const { name, args } = node;
			if (name === "last" && args.length === 0) return true;
			if (
				(name === "if" && args.length === 3) ||
				(name === "cond" && args.length >= 3 && args.length % 2 === 1)
			) {
				for (let index = 0; index < args.length - 1; index += 2) {
					if (callsLast(args[index])) return true;
					const condition = booleanTest(args[index]);
					const fixed = fixedTruth(args[index], condition);
					if (fixed === false) continue;
					if (callsLast(args[index + 1])) return true;
					if (fixed === true) return false;
				}
				return callsLast(args[args.length - 1]);
			}
			return args.some(callsLast);
		}
		if (node.kind === "group" || node.kind === "negative")
			return callsLast(node.value);
		if (node.kind === "binary") {
			const left = booleanTest(node.left);
			if (
				(node.op === "and" || node.op === "or") &&
				fixedTruth(node.left, left) === (node.op === "or")
			)
				return false;
			return callsLast(node.left) || callsLast(node.right);
		}
		return false;
	};
	for (const step of connectionSteps(read.node) ?? []) {
		for (const node of unpackFilters(step).filters) {
			if (callsLast(node)) return true;
			const test = predicate(node);
			if (test && (selectsNoConnections(test) || staticBoolean(node) === false))
				return false;
		}
	}
	return false;
}
