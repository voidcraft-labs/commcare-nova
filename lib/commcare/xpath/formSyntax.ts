import type { SyntaxNode } from "@lezer/common";
import { coreNameTokens, storedNameTokens } from "./coreNameTokens";
import { readHqSearchSyntax } from "./hqSearchSyntax";
import { parser } from "./parser";

interface Bounds {
	readonly from: number;
	readonly to: number;
}
export type FormSyntax = Bounds &
	(
		| { readonly kind: "string"; readonly value: string }
		| { readonly kind: "number"; readonly value: number }
		| {
				readonly kind: "name";
				/** The name test as written: `*` for any name, `ns:*` for a
				 *  namespace wildcard. */
				readonly name: string;
				/** True for `*` and for `ns:*`; `anyNameTest` tells them apart. */
				readonly wildcard: boolean;
		  }
		| {
				readonly kind: "hashtag";
				readonly namespace: string;
				readonly segments: readonly string[];
		  }
		| { readonly kind: "self" | "parent" | "root" }
		| { readonly kind: "variable"; readonly name: string }
		| { readonly kind: "group" | "negative"; readonly value: FormSyntax }
		| {
				readonly kind: "axis";
				readonly axis: string;
				readonly value: FormSyntax;
		  }
		| {
				readonly kind: "child";
				readonly left?: FormSyntax;
				readonly step: FormSyntax;
				readonly descendant: boolean;
		  }
		| {
				readonly kind: "filter";
				readonly base: FormSyntax;
				readonly where: FormSyntax;
		  }
		| {
				readonly kind: "binary";
				readonly op: string;
				readonly left: FormSyntax;
				readonly right: FormSyntax;
		  }
		| {
				readonly kind: "call";
				readonly name: string;
				readonly args: readonly FormSyntax[];
		  }
	);

/** A `*` step that matches any child name. Core's
 * XPathPathExpr.getReference addresses only this wildcard; a namespace
 * wildcard such as `ns:*` is an XPathUnsupportedException there, so it is
 * never read as "every child". */
export function anyNameTest(node: FormSyntax): boolean {
	return node.kind === "name" && node.wildcard && node.name === "*";
}

/** Equalities guaranteed by a row's predicates. Grouping either operand
 * does not change the test. An equality inside an alternative, another
 * query or a function does not identify this row. Keep the original test
 * for the binder, including its operand order and source positions. Only
 * form queries of the device's cases admit grouped identity operands. */
export function caseRowIdentities(
	predicates: readonly FormSyntax[],
	groupedOperands: boolean,
	checkOperand?: (node: FormSyntax) => void,
) {
	const found: (
		| { test: FormSyntax; caseType: string }
		| { test: FormSyntax; key: FormSyntax; attribute: FormSyntax }
	)[] = [];
	const ungroup = (node: FormSyntax) => {
		while (node.kind === "group") node = node.value;
		return node;
	};
	const collect = (node: FormSyntax): void => {
		const test = ungroup(node);
		if (test.kind !== "binary") return;
		if (test.op === "and") {
			collect(test.left);
			collect(test.right);
			return;
		}
		if (test.op !== "=") return;
		// A non-identity equality must still pass the binder's named-step
		// checks. In particular * cannot stand for a property comparison.
		checkOperand?.(ungroup(test.left));
		checkOperand?.(ungroup(test.right));
		const left = groupedOperands ? ungroup(test.left) : test.left;
		const right = groupedOperands ? ungroup(test.right) : test.right;
		for (const [target, value] of [
			[left, right],
			[right, left],
		] as const) {
			if (target.kind !== "axis" || target.axis !== "attribute") continue;
			const name = target.value;
			if (name.kind !== "name") continue;
			if (name.name === "case_id")
				found.push({ test, key: value, attribute: target });
			else if (name.name === "case_type" && value.kind === "string")
				found.push({ test, caseType: value.value });
			else continue;
			return;
		}
	};
	predicates.forEach(collect);
	return found;
}

/** Core takes precisely one XPathStringLiteral as an instance path root
 * (XPathPathExpr.getReference): parentheses around the literal do not supply
 * another argument. Return the literal itself to retain its source span. */
export function literalInstanceId(
	node: FormSyntax | undefined,
): Extract<FormSyntax, { kind: "string" }> | undefined {
	if (
		node?.kind !== "call" ||
		node.name !== "instance" ||
		node.args.length !== 1
	)
		return undefined;
	let argument = node.args[0];
	while (argument.kind === "group") argument = argument.value;
	return argument.kind === "string" ? argument : undefined;
}

function literalNumber(node: FormSyntax): number | undefined {
	if (node.kind === "number") return node.value;
	if (node.kind === "group") return literalNumber(node.value);
	if (node.kind === "negative") {
		const value = literalNumber(node.value);
		return value === undefined ? undefined : -value;
	}
	return undefined;
}

/** Decide literal conditions that JavaRosa evaluates the same way for
 * every worker. A caller that also recognizes fixed text can settle
 * string equality (XPathEqExpr), never a mixed or ordered comparison. */
export function staticBoolean(
	node: FormSyntax,
	fixedText?: (value: FormSyntax) => string | undefined,
): boolean | undefined {
	return booleanValue(node, staticBoolean, fixedText);
}

function booleanValue(
	node: FormSyntax,
	read: typeof staticBoolean,
	fixedText?: (value: FormSyntax) => string | undefined,
): boolean | undefined {
	if (node.kind === "group") return read(node.value, fixedText);
	if (node.kind === "string") return node.value.length > 0;
	const number = literalNumber(node);
	if (number !== undefined) return Math.abs(number) > 1e-12;
	if (node.kind === "call") {
		if (node.args.length === 0 && node.name === "true") return true;
		if (node.args.length === 0 && node.name === "false") return false;
		if (node.args.length === 1 && node.name === "not") {
			const value = read(node.args[0], fixedText);
			return value === undefined ? undefined : !value;
		}
	}
	if (node.kind !== "binary") return undefined;
	if (node.op === "and" || node.op === "or") {
		const left = read(node.left, fixedText);
		if (left === undefined || left === (node.op === "or")) return left;
		return read(node.right, fixedText);
	}
	if (fixedText && (node.op === "=" || node.op === "!=")) {
		const a = fixedText(node.left);
		const b = fixedText(node.right);
		if (a !== undefined && b !== undefined)
			return (a === b) === (node.op === "=");
	}
	const left = literalNumber(node.left);
	const right = literalNumber(node.right);
	if (left === undefined || right === undefined) return undefined;
	switch (node.op) {
		case "=":
			return Math.abs(left - right) < 1e-12;
		case "!=":
			return !(Math.abs(left - right) < 1e-12);
		case "<":
			return left < right;
		case "<=":
			return left <= right;
		case ">":
			return left > right;
		case ">=":
			return left >= right;
		default:
			return undefined;
	}
}

/** An and/or chain asks about each left prefix in turn. Keep even an
 * unknown answer for this walk so the next prefix reads it in one step. */
function conditionReader() {
	const known = new Map<FormSyntax, boolean | undefined>();
	function read(node: FormSyntax): boolean | undefined {
		if (!known.has(node)) known.set(node, booleanValue(node, read));
		return known.get(node);
	}
	return read;
}

/** Every instance a companion expression has to read, before worker values
 * can choose a branch or a collection can supply a row for a predicate. */
export function alwaysReadLookupInstances(
	node: FormSyntax,
): ReadonlySet<string> {
	const found = new Set<string>();
	const conditionValue = conditionReader();
	const visitBranches = (
		args: readonly FormSyntax[],
		index: number,
		into: Set<string>,
	): void => {
		const condition = args[index];
		if (index === args.length - 1) {
			visit(condition, into);
			return;
		}
		visit(condition, into);
		const known = conditionValue(condition);
		if (known === true) visit(args[index + 1], into);
		else if (known === false) visitBranches(args, index + 2, into);
		else {
			const chosen = new Set<string>();
			const other = new Set<string>();
			visit(args[index + 1], chosen);
			visitBranches(args, index + 2, other);
			for (const id of chosen) if (other.has(id)) into.add(id);
		}
	};
	const visit = (part: FormSyntax, into: Set<string>): void => {
		const id = literalInstanceId(part);
		if (id !== undefined) {
			into.add(id.value);
			return;
		}
		switch (part.kind) {
			case "group":
			case "axis":
			case "negative":
				visit(part.value, into);
				break;
			case "child":
				if (part.left) visit(part.left, into);
				break;
			case "filter":
				visit(part.base, into);
				break;
			case "binary": {
				visit(part.left, into);
				if (
					part.op === "and"
						? conditionValue(part.left) === true
						: part.op === "or"
							? conditionValue(part.left) === false
							: true
				)
					visit(part.right, into);
				break;
			}
			case "call": {
				if (
					(part.name === "if" && part.args.length === 3) ||
					(part.name === "cond" &&
						part.args.length >= 3 &&
						part.args.length % 2 === 1)
				)
					visitBranches(part.args, 0, into);
				else for (const argument of part.args) visit(argument, into);
				break;
			}
		}
	};
	visit(node, found);
	return found;
}

/** Every instance an expression can read when Core evaluates it: each one it
 * names, in a predicate or a branch alike, except in a branch no worker can
 * reach. Core evaluates `if` and `cond` lazily (`XPathIfFunc::evalBody`,
 * `XPathCondFunc::evalBody`) and `and` / `or` short-circuit
 * (`XPathBoolExpr::evalRaw`), and an instance path fails only when it is
 * evaluated (`XPathPathExpr::eval`), so a read behind a literal condition
 * that never chooses it is never made. */
export function evaluableInstances(node: FormSyntax): ReadonlySet<string> {
	const found = new Set<string>();
	const conditionValue = conditionReader();
	const visitBranches = (args: readonly FormSyntax[], index: number): void => {
		const condition = args[index];
		visit(condition);
		if (index === args.length - 1) return;
		const known = conditionValue(condition);
		if (known !== false) visit(args[index + 1]);
		if (known !== true) visitBranches(args, index + 2);
	};
	const visit = (part: FormSyntax): void => {
		const id = literalInstanceId(part);
		if (id !== undefined) {
			found.add(id.value);
			return;
		}
		switch (part.kind) {
			case "group":
			case "axis":
			case "negative":
				visit(part.value);
				break;
			case "child":
				if (part.left) visit(part.left);
				visit(part.step);
				break;
			case "filter":
				visit(part.base);
				visit(part.where);
				break;
			case "binary": {
				visit(part.left);
				if (
					!(
						(part.op === "and" && conditionValue(part.left) === false) ||
						(part.op === "or" && conditionValue(part.left) === true)
					)
				)
					visit(part.right);
				break;
			}
			case "call": {
				if (
					(part.name === "if" && part.args.length === 3) ||
					(part.name === "cond" &&
						part.args.length >= 3 &&
						part.args.length % 2 === 1)
				)
					visitBranches(part.args, 0);
				else for (const argument of part.args) visit(argument);
				break;
			}
		}
	};
	visit(node);
	return found;
}

/** The root instance of a path, including paths which select descendants
 * of a filtered row. The expression binder decides what each step reads. */
export function rootInstance(node: FormSyntax): string | undefined {
	switch (node.kind) {
		case "group":
			return rootInstance(node.value);
		case "filter":
			return rootInstance(node.base);
		case "child":
			return node.left && rootInstance(node.left);
		default:
			return literalInstanceId(node)?.value;
	}
}

/** HQ's scanner requires the call's opening parenthesis immediately after
 * its name, and a literal directly inside it. Core ignores both distinctions. */
export function needsInstanceDeclaration(
	node: FormSyntax,
	text: string,
): boolean {
	const id = literalInstanceId(node);
	return (
		node.kind === "call" &&
		id !== undefined &&
		(node.args[0] !== id || !text.startsWith("instance(", node.from))
	);
}

export interface FormSyntaxIssue extends Bounds {
	readonly message: string;
}
export type FormSyntaxResult =
	| { readonly ok: true; readonly node: FormSyntax | undefined }
	| { readonly ok: false; readonly issues: readonly FormSyntaxIssue[] };

const BINARY_OPERATORS: Readonly<Record<string, string>> = {
	MultiplyExpr: "*",
	DivideExpr: "div",
	ModulusExpr: "mod",
	AddExpr: "+",
	SubtractExpr: "-",
	GreaterThanExpr: ">",
	GreaterEqualExpr: ">=",
	LessThanExpr: "<",
	LessEqualExpr: "<=",
	NotEqualsExpr: "!=",
	EqualsExpr: "=",
	AndExpr: "and",
	OrExpr: "or",
	UnionExpr: "|",
};

/** The node a word operator's token makes. A symbol operator's node is named
 *  by its own text; a word operator's is not, and a step named like the word
 *  (`mod mod 2`) is a NameTest, never the operator. */
const WORD_OPERATOR_TOKENS: Readonly<Record<string, string>> = {
	div: "DivOp",
	mod: "ModOp",
	and: "AndOp",
	or: "OrOp",
};

function children(node: SyntaxNode): SyntaxNode[] {
	const result: SyntaxNode[] = [];
	for (let child = node.firstChild; child !== null; child = child.nextSibling)
		result.push(child);
	return result;
}

/** One structural reading of the production Lezer grammar. Grouping is kept
 * here for semantic chain boundaries and occurrence matching, never stored. */
const storedNameParser = parser.configure({
	tokenizers: [{ from: coreNameTokens, to: storedNameTokens }],
});

export function readFormSyntax(
	source: string,
	names: "runtime" | "stored-xml" | "hq-search" = "runtime",
): FormSyntaxResult {
	if (names === "hq-search") return readHqSearchSyntax(source);
	if (source.trim().length === 0) return { ok: true, node: undefined };
	const dialect = names === "runtime" ? parser : storedNameParser;
	const tree = dialect.parse(source);
	const issues: FormSyntaxIssue[] = [];
	tree.iterate({
		enter(node) {
			if (node.type.isError)
				issues.push({
					from: node.from,
					to: node.to,
					message: `This expression can't be read near character ${node.from + 1}. A bracket, a quote or an operator may be missing there.`,
				});
		},
	});
	if (issues.length > 0) return { ok: false, issues };
	const text = (node: SyntaxNode) => source.slice(node.from, node.to);

	function sequence(nodes: readonly SyntaxNode[]): FormSyntax {
		const first = nodes[0];
		const last = nodes.at(-1);
		if (first === undefined || last === undefined)
			throw new Error("The XPath grammar produced an empty expression.");
		if (first.name === "(" && last.name === ")") {
			return {
				kind: "group",
				value: sequence(nodes.slice(1, -1)),
				from: first.from,
				to: last.to,
			};
		}
		if (nodes.length !== 1)
			throw new Error(
				`The XPath grammar produced an unclassified expression at ${first.from}.`,
			);
		return read(first);
	}
	/** The nodes on each side of every separator token named `separator`. */
	function split(
		nodes: readonly SyntaxNode[],
		separator: string,
	): SyntaxNode[][] {
		const result: SyntaxNode[][] = [[]];
		let depth = 0;
		for (const node of nodes) {
			if (node.name === "(") depth++;
			if (node.name === ")") depth--;
			if (depth === 0 && node.name === separator) result.push([]);
			else result[result.length - 1].push(node);
		}
		return result;
	}
	function read(node: SyntaxNode): FormSyntax {
		const bounds = { from: node.from, to: node.to };
		const nodes = children(node);
		const op = BINARY_OPERATORS[node.name];
		if (op !== undefined) {
			const [left, right] = split(nodes, WORD_OPERATOR_TOKENS[op] ?? op);
			if (left === undefined || right === undefined)
				throw new Error("The XPath grammar omitted a binary operand.");
			return {
				...bounds,
				kind: "binary",
				op,
				left: sequence(left),
				right: sequence(right),
			};
		}
		switch (node.name) {
			case "XPath":
				return sequence(nodes);
			case "StringLiteral":
				return { ...bounds, kind: "string", value: text(node).slice(1, -1) };
			case "NumberLiteral":
				return { ...bounds, kind: "number", value: Number(text(node)) };
			case "NameTest":
				return {
					...bounds,
					kind: "name",
					name: text(node),
					wildcard: nodes.some(
						(child) =>
							child.name === "Wildcard" || child.name === "QualifiedWildcard",
					),
				};
			case "HashtagRef":
				return {
					...bounds,
					kind: "hashtag",
					namespace: nodes
						.filter((child) => child.name === "HashtagType")
						.map(text)
						.join(""),
					segments: nodes
						.filter((child) => child.name === "HashtagSegment")
						.map(text),
				};
			case "SelfStep":
				return { ...bounds, kind: "self" };
			case "ParentStep":
				return { ...bounds, kind: "parent" };
			case "RootPath":
				return { ...bounds, kind: "root" };
			case "VariableReference":
				return { ...bounds, kind: "variable", name: text(node).slice(1) };
			case "UnaryNegativeExpr":
				return { ...bounds, kind: "negative", value: sequence(nodes.slice(1)) };
			case "AttrSpecified":
				return {
					...bounds,
					kind: "axis",
					axis: "attribute",
					value: sequence(nodes.slice(1)),
				};
			case "AxisSpecified":
				return {
					...bounds,
					kind: "axis",
					axis: text(nodes[0]),
					value: sequence(nodes.slice(2)),
				};
			case "Child":
			case "Descendant": {
				const separator = node.name === "Child" ? "/" : "//";
				const [left, right] = split(nodes, separator);
				if (right === undefined)
					throw new Error("The XPath grammar omitted a path step.");
				return {
					...bounds,
					kind: "child",
					...(left.length === 0 ? {} : { left: sequence(left) }),
					step: sequence(right),
					descendant: node.name === "Descendant",
				};
			}
			case "Filtered": {
				const delimiter = nodes.findIndex((child) => child.name === "[");
				return {
					...bounds,
					kind: "filter",
					base: sequence(nodes.slice(0, delimiter)),
					where: sequence(nodes.slice(delimiter + 1, -1)),
				};
			}
			case "Invoke": {
				const name = nodes.find((child) => child.name === "FunctionName");
				const argumentList = nodes.find(
					(child) => child.name === "ArgumentList",
				);
				if (name === undefined || argumentList === undefined)
					throw new Error(
						"The XPath grammar omitted a function name or arguments.",
					);
				const args = children(argumentList).slice(1, -1);
				return {
					...bounds,
					kind: "call",
					name: text(name),
					args: args.length === 0 ? [] : split(args, ",").map(sequence),
				};
			}
			default:
				throw new Error(
					`The XPath grammar produced an unsupported node ${node.name}.`,
				);
		}
	}
	return { ok: true, node: read(tree.topNode) };
}

/** Grouping may affect an and/or chain's stored shape, so keys retain it.
 *  The key is one serialization of the whole tree (`keyTree`), so its length
 *  grows with the tree's size and never with its depth. */
export function formSyntaxKey(node: FormSyntax): string {
	return JSON.stringify(keyTree(node, false));
}

/** A row keeps its identity when parentheses leave the parsed operators
 *  and operands in place. This key never determines the stored expression. */
export function rowBindingKey(node: FormSyntax): string {
	return JSON.stringify(keyTree(node, true));
}

/** A JSON value for one syntax tree: two trees give the same value exactly
 *  where they have the same structure. */
type KeyTree = string | number | boolean | null | readonly KeyTree[];
function keyTree(node: FormSyntax, ignoreGrouping: boolean): KeyTree {
	const child = (value: FormSyntax) => keyTree(value, ignoreGrouping);
	switch (node.kind) {
		case "string":
		case "number":
			return [node.kind, node.value];
		case "name":
			return [node.kind, node.name, node.wildcard];
		case "hashtag":
			return [node.kind, node.namespace, node.segments];
		case "self":
		case "parent":
		case "root":
			return node.kind;
		case "variable":
			return [node.kind, node.name];
		case "group":
			return ignoreGrouping
				? child(node.value)
				: [node.kind, child(node.value)];
		case "negative":
			return [node.kind, child(node.value)];
		case "axis":
			return [node.kind, node.axis, child(node.value)];
		case "child":
			return [
				node.kind,
				node.left === undefined ? null : child(node.left),
				child(node.step),
				node.descendant,
			];
		case "filter":
			return [node.kind, child(node.base), child(node.where)];
		case "binary":
			return [node.kind, node.op, child(node.left), child(node.right)];
		case "call":
			return [node.kind, node.name, node.args.map(child)];
	}
}

/** Match only observable structural occurrences. Changed repeated array
 * members deliberately receive no hint instead of borrowing a neighbour's identity. */
export function matchFormSyntax(
	before: FormSyntax,
	after: FormSyntax,
	matched: (before: FormSyntax, after: FormSyntax) => void,
): void {
	if (before.kind !== after.kind) {
		if (before.kind === "group") matchFormSyntax(before.value, after, matched);
		if (after.kind === "group") matchFormSyntax(before, after.value, matched);
		return;
	}
	matched(before, after);
	function arrays(
		left: readonly FormSyntax[],
		right: readonly FormSyntax[],
	): void {
		const leftKeys = left.map(rowBindingKey);
		const rightKeys = right.map(rowBindingKey);
		if (
			leftKeys.length === rightKeys.length &&
			leftKeys.every((key, index) => key === rightKeys[index])
		) {
			left.forEach((item, index) => {
				matchFormSyntax(item, right[index], matched);
			});
			return;
		}
		// A save can edit several arguments. Look inside corresponding
		// positions for unchanged references while every surviving member
		// stays in place. After an insertion or move, use exact matches only.
		const samePositions =
			left.length === right.length &&
			leftKeys.every(
				(key, i) =>
					key === rightKeys[i] ||
					(!rightKeys.includes(key) && !leftKeys.includes(rightKeys[i])),
			);
		let previous = -1;
		for (const [index, key] of leftKeys.entries()) {
			// A separate argument can change while both occurrences of a
			// repeated read stay at exactly the same positions.
			if (samePositions && key === rightKeys[index]) {
				matchFormSyntax(left[index], right[index], matched);
				continue;
			}
			if (
				leftKeys.indexOf(key) !== index ||
				leftKeys.lastIndexOf(key) !== index
			)
				continue;
			const target = samePositions ? index : rightKeys.indexOf(key);
			if (
				target <= previous ||
				rightKeys.indexOf(rightKeys[target]) !== target ||
				rightKeys.lastIndexOf(rightKeys[target]) !== target
			)
				continue;
			previous = target;
			matchFormSyntax(left[index], right[target], matched);
		}
	}
	switch (before.kind) {
		case "group":
		case "negative":
			if (after.kind === before.kind)
				matchFormSyntax(before.value, after.value, matched);
			break;
		case "axis":
			if (after.kind === "axis" && before.axis === after.axis)
				matchFormSyntax(before.value, after.value, matched);
			break;
		case "child":
			if (after.kind === "child" && before.descendant === after.descendant) {
				if (before.left !== undefined && after.left !== undefined)
					matchFormSyntax(before.left, after.left, matched);
				matchFormSyntax(before.step, after.step, matched);
			}
			break;
		case "filter":
			if (after.kind === "filter") {
				const collect = (
					node: FormSyntax,
				): { base: FormSyntax; where: FormSyntax[] } => {
					if (node.kind !== "filter") return { base: node, where: [] };
					const nested = collect(node.base);
					return { base: nested.base, where: [...nested.where, node.where] };
				};
				const left = collect(before);
				const right = collect(after);
				matchFormSyntax(left.base, right.base, matched);
				arrays(left.where, right.where);
			}
			break;
		case "binary":
			if (after.kind === "binary" && before.op === after.op) {
				if (before.op === "and" || before.op === "or") {
					// The binder keeps the author's grouping. The corresponding
					// operands of the same operator can still supply their hints.
					const collect = (node: FormSyntax): FormSyntax[] => {
						while (node.kind === "group") node = node.value;
						return node.kind === "binary" && node.op === before.op
							? [...collect(node.left), ...collect(node.right)]
							: [node];
					};
					arrays(collect(before), collect(after));
				} else {
					matchFormSyntax(before.left, after.left, matched);
					matchFormSyntax(before.right, after.right, matched);
				}
			}
			break;
		case "call":
			if (after.kind === "call" && before.name === after.name)
				arrays(before.args, after.args);
			break;
	}
}

/** Every node of a syntax tree, pre-order. */
export function visitSyntax(
	node: FormSyntax,
	visit: (node: FormSyntax) => void,
): void {
	visit(node);
	switch (node.kind) {
		case "group":
		case "negative":
		case "axis":
			visitSyntax(node.value, visit);
			return;
		case "child":
			if (node.left !== undefined) visitSyntax(node.left, visit);
			visitSyntax(node.step, visit);
			return;
		case "filter":
			visitSyntax(node.base, visit);
			visitSyntax(node.where, visit);
			return;
		case "binary":
			visitSyntax(node.left, visit);
			visitSyntax(node.right, visit);
			return;
		case "call":
			for (const arg of node.args) visitSyntax(arg, visit);
			return;
		default:
			return;
	}
}
