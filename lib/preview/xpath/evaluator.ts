import type { SyntaxNode, Tree } from "@lezer/common";
import { orderedFixtureRows } from "@/lib/commcare/lookup/fixtureIteration";
import {
	JAVAROSA_PATH_INITIALIZERS,
	pathInitializerStringArgument,
} from "@/lib/commcare/xpath/functionCapabilities";
import { parser } from "@/lib/commcare/xpath/parser";
import { compareEqual, toBoolean, toNumber, xpathToString } from "./coerce";
import {
	compileXPathTranslation,
	expandPreviewDate,
	invokeFormTextFunction,
	invokeFunction,
} from "./functions";
import { blankXPathElement } from "./initializationContext";
import { expandJoinOperands } from "./nodeSetJavaRosaFunctions";
import {
	applyXPathBinaryOperation,
	isOrderedComparison,
	isXPathBinaryOperation,
	missingXPathBinaryOperand,
	prepareXPathLeftOperand,
} from "./operatorSemantics";
import {
	coreXPathMessage,
	isXPathCoreNull,
	isXPathNodeSet,
	isXPathSequence,
	unpackXPathRuntimeValue,
	XPathFixtureIndexTypeError,
	XPathFunctionArgumentError,
	XPathInvalidCaseOpenedDateError,
	XPathInvalidPathError,
	type XPathNode,
	XPathNodeSet,
	XPathNodesetCardinalityError,
	type XPathPathValidity,
	type XPathRuntimeValue,
} from "./runtimeValues";
import { selectCondArgument } from "./scalarJavaRosaFunctions";
import {
	dayNumberEpochOf,
	type EvalContext,
	type XPathResultCache,
	type XPathResultSlot,
	type XPathValue,
} from "./types";

/** Core's XPathPositionFunc refuses a reference with no relevant nodes. */
export class XPathEmptyPositionError extends XPathFunctionArgumentError {
	constructor() {
		super("Unable to evaluate position() on an empty reference.");
	}
}

/** Path initializers the structural evaluator executes. */
export const PREVIEW_EXECUTABLE_PATH_INITIALIZERS: ReadonlySet<string> =
	new Set(["current", "instance"]);

// Pre-resolve all node types from the parser — zero string comparisons at runtime
// Child and Descendant appear twice in the grammar (rootStep vs expr), so use many().
const T = (() => {
	const all = parser.nodeSet.types;
	const one = (name: string) => {
		const found = all.find((t) => t.name === name);
		if (!found) throw new Error(`Unknown node type: ${name}`);
		return found;
	};
	const many = (name: string) => new Set(all.filter((t) => t.name === name));
	return {
		XPath: one("XPath"),
		NumberLiteral: one("NumberLiteral"),
		StringLiteral: one("StringLiteral"),
		HashtagRef: one("HashtagRef"),
		VariableReference: one("VariableReference"),
		// Two distinct Child/Descendant types (rootStep + expr)
		Children: many("Child"),
		Descendants: many("Descendant"),
		RootPath: one("RootPath"),
		SelfStep: one("SelfStep"),
		ParentStep: one("ParentStep"),
		NameTest: one("NameTest"),
		AttrSpecified: one("AttrSpecified"),
		AxisSpecified: one("AxisSpecified"),
		Invoke: one("Invoke"),
		FunctionName: one("FunctionName"),
		ArgumentList: one("ArgumentList"),
		Filtered: one("Filtered"),
		// Binary expressions
		AddExpr: one("AddExpr"),
		SubtractExpr: one("SubtractExpr"),
		MultiplyExpr: one("MultiplyExpr"),
		DivideExpr: one("DivideExpr"),
		ModulusExpr: one("ModulusExpr"),
		UnaryNegativeExpr: one("UnaryNegativeExpr"),
		EqualsExpr: one("EqualsExpr"),
		NotEqualsExpr: one("NotEqualsExpr"),
		LessThanExpr: one("LessThanExpr"),
		LessEqualExpr: one("LessEqualExpr"),
		GreaterThanExpr: one("GreaterThanExpr"),
		GreaterEqualExpr: one("GreaterEqualExpr"),
		AndExpr: one("AndExpr"),
		OrExpr: one("OrExpr"),
		UnionExpr: one("UnionExpr"),
		// Tokens
		OpenParen: one("("),
		CloseParen: one(")"),
		Slash: one("/"),
		Comma: one(","),
		Error: one("⚠"),
	};
})();

/**
 * Evaluate an XPath expression string and return a value.
 * Empty source is the XPath blank value. A parse error is unreachable after
 * the commit gate and therefore fails closed so the Preview containment
 * boundary can report the product invariant violation.
 */
export function evaluate(expr: string, context: EvalContext): XPathValue {
	return unpackXPathRuntimeValue(evaluateRuntime(expr, context));
}

/** Evaluate without prematurely collapsing nodesets or provisional sequences. */
export function evaluateRuntime(
	expr: string,
	context: EvalContext,
): XPathRuntimeValue {
	const trimmed = expr.trim();
	if (!trimmed) return "";
	return evalNode(parseAdmittedXPath(trimmed).topNode, trimmed, context);
}

/** A Results field can contain a long, invariant piece of text between
 * row-specific values. Keep references at the actual argument boundaries
 * until the store sorts the field. Text assembly, literal translation and
 * a selected branch consume pieces. Comparisons, predicates and other function
 * arguments still receive the complete native XPath values. */
export type XPathTextPart = string | { readonly shared: string };
type TextOperand = XPathRuntimeValue | XPathTextPart[];
type TextArgument = XPathArgument | XPathTextPart[];

export function evaluateResultTextParts(
	expr: string,
	context: EvalContext,
): XPathTextPart[] {
	const source = expr.trim();
	if (!source) return [""];
	const [root] = directExpressionChildren(parseAdmittedXPath(source).topNode);
	if (!root) return [""];
	const value = evalTextArgument(root, source, context);
	return textParts(readTextArgument(value, source, context));
}

// Keep a cached singleton as a nodeset until the receiving operation
// consumes it. Reading a path, counting it, or skipping a fallback must
// never force the value. At a scalar boundary the same long text can then
// be referenced across rows, including inside a row-dependent concat.
const resultSingletons = new WeakMap<
	XPathNodeSet,
	{ scalar?: XPathValue | XPathTextPart[] }
>();

function textScalar(nodes: XPathNodeSet): XPathValue | XPathTextPart[] {
	const saved = resultSingletons.get(nodes);
	if (!saved) return unpackXPathRuntimeValue(nodes);
	if (saved.scalar !== undefined) return saved.scalar;
	const value = unpackXPathRuntimeValue(nodes);
	// coalesce still distinguishes a numeric NaN from the text "NaN".
	saved.scalar = typeof value === "string" ? [{ shared: value }] : value;
	return saved.scalar;
}

function textParts(value: TextOperand): XPathTextPart[] {
	const scalar = isXPathNodeSet(value) ? textScalar(value) : value;
	return Array.isArray(scalar) ? scalar : [xpathToString(scalar)];
}

// Keep literal maps and their translated rosters only as long as this
// column's bound response. Row text always passes through the map afresh.
const resultTranslations = new WeakMap<
	XPathResultCache,
	Map<string, (part: XPathTextPart) => XPathTextPart>
>();

function resultTranslation(
	calls: XPathResultCache,
	source: string,
	from: SyntaxNode,
	to: SyntaxNode,
) {
	let maps = resultTranslations.get(calls);
	if (!maps) {
		maps = new Map();
		resultTranslations.set(calls, maps);
	}
	const key = source.slice(from.from, to.to);
	const cached = maps.get(key);
	if (cached) return cached;
	const translate = compileXPathTranslation(
		stringLiteral(from, source),
		stringLiteral(to, source),
	);
	const shared = new Map<string, XPathTextPart>();
	const apply = (part: XPathTextPart): XPathTextPart => {
		if (typeof part === "string") return translate(part);
		const saved = shared.get(part.shared);
		if (saved) return saved;
		const result = { shared: translate(part.shared) };
		shared.set(part.shared, result);
		return result;
	};
	maps.set(key, apply);
	return apply;
}

function evalTextArgument(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
): TextArgument {
	return node.type === T.Invoke
		? evalInvoke(node, source, ctx, "text")
		: evaluateArgument(node, source, ctx);
}

function readTextArgument(
	value: TextArgument,
	source: string,
	ctx: EvalContext,
): TextOperand {
	return Array.isArray(value) ? value : readArgument(value, source, ctx);
}

/** Entries the parse cache holds per JavaScript realm (the main thread and
 * each XPath worker keep their own). */
export const XPATH_PARSE_CACHE_ENTRIES = 2048;

/** Admitted trees by their exact source, least recently used first. A Map
 * keeps insertion order, so a hit is re-inserted at the end and the first key
 * is the eviction candidate. */
const admittedTrees = new Map<string, Tree>();

/**
 * The Lezer tree of one source text that passed admission, parsed once and
 * reused while it stays among the most recently evaluated sources. The key is
 * the exact text the tree's offsets index, because evaluation slices that
 * source. A tree holding a parse error is refused every time and never kept:
 * the commit gate makes it unreachable, so its refusal is the product
 * invariant's report and not something to remember.
 */
export function parseAdmittedXPath(source: string): Tree {
	const cached = admittedTrees.get(source);
	if (cached !== undefined) {
		admittedTrees.delete(source);
		admittedTrees.set(source, cached);
		return cached;
	}
	const tree = parser.parse(source);
	let hasError = false;
	tree.iterate({
		enter(n) {
			if (n.type === T.Error) hasError = true;
		},
	});
	if (hasError) {
		throw new Error("Preview received XPath that did not pass admission.");
	}
	admittedTrees.set(source, tree);
	if (admittedTrees.size > XPATH_PARSE_CACHE_ENTRIES) {
		const oldest = admittedTrees.keys().next();
		if (!oldest.done) admittedTrees.delete(oldest.value);
	}
	return tree;
}

function stringLiteral(node: SyntaxNode, source: string): string {
	return source.slice(node.from + 1, node.to - 1);
}

// A shared if, cond or final coalesce argument can return a path. Cache
// the choice separately from its expansion. Even a cached expansion
// failure is visible only to a consumer that actually needs the nodes.
// Slots span fields, so a chosen node keeps the source its offsets index.
const resultReferences = new WeakMap<
	XPathResultSlot,
	{ path: SyntaxNode; source: string }
>();

function readSharedResult(
	slot: XPathResultSlot,
	read: () => XPathRuntimeValue,
): XPathRuntimeValue;
function readSharedResult(
	slot: XPathResultSlot,
	read: () => XPathArgument,
): XPathArgument;
function readSharedResult(
	slot: XPathResultSlot,
	read: () => XPathArgument,
): XPathArgument {
	if (slot.failure) throw slot.failure;
	if (slot.value !== undefined) return slot.value;
	try {
		const value = read();
		if (
			isXPathNodeSet(value) &&
			value.validPath &&
			value.size === 1 &&
			!resultSingletons.has(value)
		)
			resultSingletons.set(value, {});
		if (!(value instanceof DeferredCasePath)) slot.value = value;
		return value;
	} catch (error) {
		// Optimized lists continue after a failed cell. Each field still
		// supplies its own template when it presents that failure.
		if (error instanceof Error && coreXPathMessage(error) !== undefined)
			slot.failure = error;
		throw error;
	}
}

/** Recursively evaluate a Lezer CST node. */
function evalNode(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
	cacheable = true,
): XPathRuntimeValue {
	// A bare path can select the first case in a response without an
	// enclosing call. Keep its native nodeset for the receiving operation.
	if (
		cacheable &&
		ctx.result?.cache &&
		ctx.originalContextNode === undefined &&
		(T.Children.has(node.type) || node.type === T.Filtered)
	) {
		const slot = ctx.result.cache.get(source.slice(node.from, node.to));
		if (slot)
			return readSharedResult(slot, () => evalNode(node, source, ctx, false));
	}
	const type = node.type;

	// ── XPath root — evaluate its single child expression ──
	if (type === T.XPath) {
		// The grammar splices grouping parens flat into the parent — `(expr)`
		// parses as `XPath → "(" expr ")"` with no wrapper node — so the
		// root's first child can be the `(` TOKEN. Skip paren tokens to reach
		// the inner expression; evaluating the token would fall through every
		// dispatch branch and return blank for any fully-parenthesized root.
		let child = node.firstChild;
		while (child && child.type === T.OpenParen) {
			child = child.nextSibling;
		}
		if (!child || child.type === T.CloseParen) return "";
		return evalNode(child, source, ctx);
	}

	// ── Literals ──
	if (type === T.NumberLiteral) {
		return parseFloat(source.slice(node.from, node.to));
	}
	if (type === T.StringLiteral) return stringLiteral(node, source);

	// ── Hashtag references ──
	// Every surface prints its text from the stored tree through the Preview
	// target, which spells each reference as the path the device reads, so no
	// printed source holds a hashtag.
	if (type === T.HashtagRef) {
		throw new Error(
			`Preview received the hashtag "${source.slice(node.from, node.to)}" to evaluate. Preview evaluates only the text it prints from a stored expression, and that print spells every reference as a path, so the text came from somewhere other than the Preview print.`,
		);
	}

	// ── Variable references ($var) ──
	if (type === T.VariableReference) {
		throw new Error("Preview received an unbound XPath variable.");
	}

	// ── Self step (.) ──
	if (type === T.SelfStep) {
		if (ctx.contextNode) return new XPathNodeSet([ctx.contextNode]);
		return ctx.getValue(ctx.contextPath) ?? "";
	}

	// ── Parent step (..) ──
	if (type === T.ParentStep) {
		if (ctx.contextNode) {
			const parent = ctx.contextNode.parent();
			return new XPathNodeSet(parent ? [parent] : []);
		}
		const parentPath = ctx.contextPath.replace(/\/[^/]+$/, "");
		return ctx.getValue(parentPath) ?? "";
	}

	// ── NameTest (bare name like 'data' or 'question_id') ──
	if (type === T.NameTest) {
		const name = source.slice(node.from, node.to);
		if (ctx.contextNode) {
			return selectChildren(
				new XPathNodeSet([ctx.contextNode]),
				name,
				false,
				ctx.result,
			);
		}
		// Try as a path relative to context
		const path = `${ctx.contextPath}/${name}`;
		return ctx.getValue(path) ?? "";
	}

	// ── Root path (bare /) ──
	if (type === T.RootPath) {
		if (ctx.mainInstance) return new XPathNodeSet([ctx.mainInstance.root()]);
		return "";
	}

	if (type === T.AttrSpecified || type === T.AxisSpecified) {
		if (ctx.contextNode) {
			return applyStructuralStep(
				new XPathNodeSet([ctx.contextNode]),
				node,
				source,
				ctx.result,
			);
		}
		return "";
	}

	// ── Path expressions (Child: expr/step, Descendant: expr//step) ──
	if (T.Children.has(type) || T.Descendants.has(type)) {
		if (T.Descendants.has(type) && hasStructuralContext(ctx)) {
			throw new Error("Unsupported XPath descendant axis in JavaRosa: //");
		}
		if (hasStructuralContext(ctx)) {
			const projection = caseProjection(node, source, ctx);
			if (projection)
				return evalStructuralFilter(
					projection.filtered,
					source,
					ctx,
					projection.expand,
				);
			return evalStructuralPath(node, source, ctx);
		}
		const reference = buildPath(node, source);
		if (reference?.instanceId !== undefined) {
			const resolution = ctx.resolveInstance?.(
				reference.instanceId,
				reference.path,
			);
			if (resolution?.kind !== "supported") {
				throw new Error(
					`Unsupported XPath instance in Preview: instance('${reference.instanceId}')`,
				);
			}
			return resolution.value ?? "";
		}
		if (reference) return ctx.getValue(reference.path) ?? "";
		return "";
	}

	// ── Unary negative ──
	if (type === T.UnaryNegativeExpr) {
		// The operand is the first expression child, not the last child: a
		// parenthesized operand (`-(2)`) splices its `)` token flat as the
		// last child.
		const [operand] = getBinaryOperands(node);
		return operand
			? -toNumber(evalNode(operand, source, ctx), dayNumberEpochOf(ctx))
			: 0;
	}

	// ── Binary arithmetic and comparison ──
	if (isXPathBinaryOperation(type.name)) {
		const [left, right] = getBinaryOperands(node);
		if (!left || !right) return missingXPathBinaryOperand(type.name);
		const lhs = isOrderedComparison(type.name)
			? evaluateArgument(left, source, ctx)
			: prepareXPathLeftOperand(evalNode(left, source, ctx));
		const rhs = evaluateArgument(right, source, ctx);
		return applyXPathBinaryOperation(
			type.name,
			lhs instanceof DeferredCasePath
				? prepareXPathLeftOperand(evalNode(lhs.path, source, ctx))
				: lhs,
			readArgument(rhs, source, ctx),
			dayNumberEpochOf(ctx),
		);
	}

	// ── Logical (short-circuit) ──
	if (type === T.AndExpr) {
		const [left, right] = getBinaryOperands(node);
		if (!left || !right) return false;
		return (
			toBoolean(evalNode(left, source, ctx)) &&
			toBoolean(evalNode(right, source, ctx))
		);
	}
	if (type === T.OrExpr) {
		const [left, right] = getBinaryOperands(node);
		if (!left || !right) return false;
		return (
			toBoolean(evalNode(left, source, ctx)) ||
			toBoolean(evalNode(right, source, ctx))
		);
	}

	// ── Union ──
	if (type === T.UnionExpr) {
		throw new Error("Unsupported XPath nodeset union operation in JavaRosa.");
	}

	// ── Function invocation ──
	if (type === T.Invoke) {
		return readArgument(evalInvoke(node, source, ctx, "expand"), source, ctx);
	}

	// ── Filtered (predicate) — expr[pred] ──
	if (type === T.Filtered) {
		if (hasStructuralContext(ctx)) {
			return evalStructuralFilter(node, source, ctx);
		}
		throw new Error(
			"Preview cannot evaluate a filtered XPath without structural context.",
		);
	}

	// ── Parenthesized expression ──
	// The grammar splices grouping parens flat into the PARENT node, so a
	// binary node's first child can be the `(` token: `(a) and b` parses as
	// `AndExpr → "(" a ")" and b`. Every typed branch above already skips
	// paren tokens when it collects operands, which is why this branch sits
	// BELOW them — placed first, it returned the inner expression alone and
	// silently dropped the rest of the binary expression (`(a) and b` → a,
	// `(1 + 2) * 3` → 3).
	const first = node.firstChild;
	if (first && first.type === T.OpenParen) {
		const inner = first.nextSibling;
		if (inner && inner.type !== T.CloseParen) {
			return evalNode(inner, source, ctx);
		}
		return "";
	}

	throw new Error("Preview reached unsupported admitted XPath syntax.");
}

/** Internal syntax-node entrypoint used by the async companion. The async
 * evaluator delegates every subtree without an async call here, so ordinary
 * XPath semantics continue to have one implementation. */
export function evaluateSyntaxNode(
	node: SyntaxNode,
	source: string,
	context: EvalContext,
): XPathRuntimeValue {
	return evalNode(node, source, context);
}

/** XPathPathExpr.evalRaw builds a reference. Its consumer expands it.
 * Keep this distinction local to the argument list and the operators
 * which can observe case reads between evaluation and expansion. */
export class DeferredCasePath {
	constructor(readonly path: SyntaxNode) {}
}

export type XPathArgument = XPathRuntimeValue | DeferredCasePath;

export function evaluateArgument(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
): XPathArgument {
	if (casePath(node, source, ctx, "argument"))
		return new DeferredCasePath(node);
	return node.type === T.Invoke
		? evalInvoke(node, source, ctx)
		: evalNode(node, source, ctx);
}

function readArgument(
	value: XPathArgument,
	source: string,
	ctx: EvalContext,
): XPathRuntimeValue {
	return value instanceof DeferredCasePath
		? evalNode(value.path, source, ctx)
		: value;
}

/** TreeReference spells an instance id without quotes. Take the entire
 * path from this invocation, even if an early step missed its template. */
function instanceReference(
	node: SyntaxNode,
	source: string,
	id: string,
): string {
	let path = node;
	while (
		path.parent?.from === node.from &&
		(T.Children.has(path.parent.type) || path.parent.type === T.Filtered)
	)
		path = path.parent;
	return `instance(${id})${source.slice(node.to, path.to)}`;
}

/** Evaluate a function invocation node. */
function evalInvoke(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
	mode?: "expand",
): XPathArgument;
function evalInvoke(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
	mode: "text",
): TextArgument;
function evalInvoke(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
	mode?: "text" | "expand",
): TextArgument {
	// Nested calls can enter directly from evaluateArgument. Consult the
	// response here, before either text assembly or ordinary argument reads.
	const slot =
		ctx.originalContextNode === undefined
			? ctx.result?.cache?.get(source.slice(node.from, node.to))
			: undefined;
	if (!slot) return invokeBody(node, source, ctx, mode === "text");
	let reference = resultReferences.get(slot);
	if (!reference) {
		const value = readSharedResult(slot, () =>
			invokeBody(node, source, ctx, false),
		);
		if (!(value instanceof DeferredCasePath))
			return mode === "text" && typeof value === "string"
				? [{ shared: value }]
				: value;
		reference = { path: value.path, source };
		resultReferences.set(slot, reference);
	}
	if (mode !== "expand") return new DeferredCasePath(node);
	const { path, source: original } = reference;
	return readSharedResult(slot, () => evalNode(path, original, ctx));
}

function invokeBody(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
	keepTextParts: false,
): XPathArgument;
function invokeBody(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
	keepTextParts: boolean,
): TextArgument;
function invokeBody(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
	keepTextParts: boolean,
): TextArgument {
	let fnName = "";
	let argNodes: SyntaxNode[] = [];

	let child = node.firstChild;
	while (child) {
		if (child.type === T.FunctionName) {
			fnName = source.slice(child.from, child.to);
		} else if (child.type === T.ArgumentList) {
			argNodes = argumentNodes(child);
		}
		child = child.nextSibling;
	}

	if (fnName === "current") {
		if (argNodes.length !== 0) {
			throw new Error("current() requires zero arguments.");
		}
		const original = ctx.originalContextNode ?? ctx.contextNode;
		if (!original) {
			throw new Error("current() has no original XPath context node.");
		}
		return new XPathNodeSet([original]);
	}

	if (fnName === "instance" && ctx.resolveXPathInstance) {
		const instanceId = pathInitializerStringArgument(node, source);
		if (instanceId === undefined) {
			throw new Error("instance() requires one string-literal instance id.");
		}
		const instance = ctx.resolveXPathInstance(instanceId);
		if (!instance) {
			if (
				instanceId === "search-input" ||
				instanceId.startsWith("search-input:")
			) {
				throw new XPathInvalidPathError(
					instanceId,
					true,
					undefined,
					instanceReference(node, source, instanceId),
				);
			}
			throw new Error(
				`Unsupported XPath instance in Preview: instance('${instanceId}')`,
			);
		}
		return new XPathNodeSet([instance.root()]);
	}

	// JavaRosa evaluates only the selected branch of these functions. Preserve
	// that laziness so an unsupported call in an unreachable branch cannot make
	// Preview reject an expression the device evaluates successfully.
	const resultOf = keepTextParts ? evalTextArgument : evaluateArgument;
	if (fnName === "if") {
		const condition = argNodes[0];
		const selected = toBoolean(
			condition ? evalNode(condition, source, ctx) : "",
		)
			? argNodes[1]
			: argNodes[2];
		return selected ? resultOf(selected, source, ctx) : "";
	}
	if (fnName === "cond") {
		const selectedIndex = selectCondArgument(argNodes.length, (index) => {
			const predicate = argNodes[index];
			return predicate ? evalNode(predicate, source, ctx) : false;
		});
		const selected = argNodes[selectedIndex];
		return selected ? resultOf(selected, source, ctx) : "";
	}
	if (fnName === "coalesce") {
		// Pinned Core's coalesce() is unusual: XPathFuncExpr first evaluates every
		// argument eagerly, then XpathCoalesceFunc evaluates candidate arms again
		// while selecting the first nonblank scalar. Only immutable Results
		// arguments reuse the first pass. A path can still be deferred until
		// selection, and an eager failure in any arm still wins.
		const result = ctx.result;
		const scope =
			result && !ctx.inResultFallback
				? { ...ctx, inResultFallback: true }
				: ctx;
		const eager = result
			? argNodes.map((arg) => {
					const { observations, caseVersion } = result;
					const value = resultOf(arg, source, scope);
					return observations === result.observations
						? { value, caseVersion }
						: undefined;
				})
			: undefined;
		if (!eager) for (const arg of argNodes) evaluateArgument(arg, source, ctx);
		const select = (i: number) => {
			const saved = eager?.[i];
			return saved && saved.caseVersion === result?.caseVersion
				? saved.value
				: resultOf(argNodes[i], source, scope);
		};
		for (let i = 0; i + 1 < argNodes.length; i++) {
			const raw = readTextArgument(select(i), source, scope);
			const candidate =
				keepTextParts && isXPathNodeSet(raw) ? textScalar(raw) : raw;
			if (Array.isArray(candidate)) {
				if (
					candidate.some(
						(part) => (typeof part === "string" ? part : part.shared) !== "",
					)
				)
					return candidate;
				continue;
			}
			// `XpathCoalesceFunc.isNull` skips Java's null as it skips a blank.
			if (isXPathCoreNull(candidate)) continue;
			if (isXPathSequence(candidate)) return candidate;
			const scalar = unpackXPathRuntimeValue(candidate);
			if (
				scalar !== "" &&
				!(typeof scalar === "number" && Number.isNaN(scalar))
			) {
				return scalar;
			}
		}
		return argNodes.length ? select(argNodes.length - 1) : "";
	}

	// Core maps one UTF-16 unit at a time, so a literal translation can
	// keep boundaries even inside a surrogate pair. A computed map still
	// needs the ordinary argument evaluation and conversion order below.
	if (
		keepTextParts &&
		ctx.result?.cache &&
		fnName === "translate" &&
		argNodes.length === 3 &&
		argNodes[1].type === T.StringLiteral &&
		argNodes[2].type === T.StringLiteral
	) {
		const [input, from, to] = argNodes;
		const raw = evalTextArgument(input, source, ctx);
		const parts = textParts(readTextArgument(raw, source, ctx));
		return parts.map(resultTranslation(ctx.result.cache, source, from, to));
	}

	// The chosen branch determines whether a single operand is a collection
	// or a scalar. Evaluate it once, keeping a scalar's text boundaries.
	if (
		keepTextParts &&
		(fnName === "concat" ||
			fnName === "join" ||
			(fnName === "string" && argNodes.length === 1))
	) {
		const raw = argNodes.map((arg) => evalTextArgument(arg, source, ctx));
		let values: TextOperand[];
		if (
			raw.every((arg): arg is TextOperand => !(arg instanceof DeferredCasePath))
		) {
			values = raw;
		} else {
			const walk = expandArguments<XPathTextPart[]>(fnName, raw, textScalar);
			let step = walk.next();
			while (!step.done) step = walk.next(evalNode(step.value, source, ctx));
			values = step.value;
		}
		if (fnName === "string") return textParts(values[0]);
		const inputs = fnName === "join" ? values.slice(1) : values;
		// toArgList on a valid singleton yields exactly its scalar. Keep
		// every other nodeset and sequence on Core's collection overload.
		const only = inputs.length === 1 ? inputs[0] : undefined;
		const operands =
			isXPathNodeSet(only) && resultSingletons.has(only)
				? [textScalar(only)]
				: expandJoinOperands(fnName, inputs);
		const between = fnName === "join" ? textParts(values[0] ?? "") : [];
		return operands.flatMap((value, i) =>
			i === 0 ? textParts(value) : [...between, ...textParts(value)],
		);
	}

	// Preview can preserve the context form of position(), but its scalar path
	// model cannot represent JavaRosa's optional nodeset argument.
	if (fnName === "position") {
		if (argNodes.length > 1) {
			throw new Error("position() accepts zero or one argument.");
		}
		if (argNodes.length === 1) {
			if (!ctx.mainInstance && !ctx.contextNode) {
				throw new Error(
					"Unsupported XPath function signature in Preview: position(nodeset)",
				);
			}
			const selected = evalNode(argNodes[0], source, ctx);
			if (!isXPathNodeSet(selected)) {
				throw new XPathFunctionArgumentError(
					"position(reference) requires a nodeset.",
				);
			}
			const first = selected.nodes[0];
			if (!first) throw new XPathEmptyPositionError();
			return first.multiplicity;
		}
		ctx.checkPosition?.();
		if (ctx.position !== undefined) return ctx.position;
		// Core reads the context reference's last step
		// (`XPathPositionFunc.java::position`); a context with no node has
		// none, and Core fails there.
		if (ctx.contextNode === undefined)
			throw new Error("position() has no row or node to count here.");
		return ctx.contextNode.multiplicity;
	}

	const raw = argNodes.map((arg) => evaluateArgument(arg, source, ctx));
	if (fnName === "depend") return raw[0] ?? "";
	const walk = functionArguments(fnName, raw);
	let step = walk.next();
	while (!step.done) step = walk.next(evalNode(step.value, source, ctx));
	const args = step.value;
	if (fnName === "upper-case" || fnName === "lower-case")
		ctx.checkCaseConversion?.(fnName, xpathToString(args[0]));

	/* Built-ins such as count() consume nodesets structurally. Try them before
	 * projecting arguments onto the scalar-only generated-function boundary;
	 * otherwise an unrelated generated dispatcher would eagerly unpack a
	 * multi-node argument before count() can observe it. */
	const formTextInvocation = invokeFormTextFunction(fnName, args, ctx.formText);
	if (formTextInvocation.kind === "handled") return formTextInvocation.value;
	const fallback = ctx.inResultFallback && ctx.result;
	const invocation = invokeFunction(fnName, args, {
		locale: ctx.locale,
		dayNumberEpoch: dayNumberEpochOf(ctx),
		observeVolatile: fallback
			? (name, values, read) => {
					fallback.observe(node.from, ctx.contextNode?.path ?? ctx.contextPath);
					return ctx.observeVolatile?.(name, values, read) ?? read();
				}
			: ctx.observeVolatile,
	});
	if (invocation.kind === "handled") return invocation.value;
	const generatedInvocation = ctx.invokeGeneratedFunction?.(
		fnName,
		args.map(unpackXPathRuntimeValue),
		node.from,
	);
	if (generatedInvocation?.kind === "handled") {
		return generatedInvocation.value;
	}

	throw new Error(`Unsupported XPath function in Preview: ${fnName}()`);
}
function argumentNodes(argumentList: SyntaxNode): SyntaxNode[] {
	const args: SyntaxNode[] = [];
	let arg = argumentList.firstChild;
	while (arg) {
		if (
			arg.type !== T.OpenParen &&
			arg.type !== T.CloseParen &&
			arg.type !== T.Comma
		) {
			args.push(arg);
		}
		arg = arg.nextSibling;
	}
	return args;
}

function evalStructuralPath(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
): XPathNodeSet {
	if (T.Descendants.has(node.type)) {
		throw new Error("Unsupported XPath descendant axis in JavaRosa: //");
	}
	const expressions = directExpressionChildren(node);
	const beginsAtRoot = node.firstChild?.type === T.Slash;
	let base: XPathRuntimeValue;
	let step: SyntaxNode | undefined;
	if (beginsAtRoot) {
		if (!ctx.mainInstance) {
			throw new Error("Absolute XPath path has no main instance.");
		}
		base = new XPathNodeSet([ctx.mainInstance.root()]);
		step = expressions[0];
	} else {
		const baseNode = expressions[0];
		step = expressions[1];
		base = baseNode ? evalNode(baseNode, source, ctx) : new XPathNodeSet([]);
	}
	if (!isXPathNodeSet(base)) {
		throw new Error("XPath path root did not evaluate to a nodeset.");
	}
	return step ? applyContextualPathStep(base, node, step, source, ctx) : base;
}

function pathRoot(node: SyntaxNode) {
	let root: SyntaxNode | undefined = node;
	let filtered = false;
	while (root !== undefined) {
		if (root.type === T.Filtered) filtered = true;
		if (
			!T.Children.has(root.type) &&
			root.type !== T.Filtered &&
			root.firstChild?.type !== T.OpenParen
		)
			break;
		if (root.firstChild?.type === T.Slash) break;
		root = directExpressionChildren(root)[0];
	}
	return { root, filtered };
}

function isPath(node: SyntaxNode) {
	return (
		T.Children.has(node.type) ||
		node.type === T.Filtered ||
		node.type === T.NameTest
	);
}

export function casePath(
	node: SyntaxNode,
	source: string,
	context: EvalContext,
	purpose?: "argument",
) {
	if (!isPath(node) || !hasStructuralContext(context)) return false;
	const { root, filtered } = pathRoot(node);
	if (!root || root.firstChild?.type === T.Slash) return false;
	// XPathPathExpr.evalRaw checks the instance before returning an
	// XPathLazyNodeset. The current Results row proves this response is
	// loaded. Its predicates run on expansion, while a reference rooted
	// at an unloaded Search prompt still fails during argument evaluation.
	// CaseDB's special filter traversal stays specific to the restore.
	const original = context.originalContextNode ?? context.contextNode;
	const matches = (id: string | null | undefined) =>
		id === "casedb" ||
		(purpose === "argument" &&
			filtered &&
			context.result !== undefined &&
			id === original?.instanceId &&
			(id === "results" || id?.startsWith("results:") === true));
	if (root.type !== T.Invoke) return matches(context.contextNode?.instanceId);
	const fn = root.getChild(T.FunctionName.id);
	if (!fn) return false;
	const name = source.slice(fn.from, fn.to);
	return name === "current"
		? matches(original?.instanceId)
		: name === "instance" &&
				matches(pathInitializerStringArgument(root, source));
}

/** XPathFuncExpr evaluates argument expressions first. Nested calls like
 * count() consume their inputs during that pass. The outer function reads
 * its own remaining references only now, in the order its body uses them. */
export function* functionArguments(
	name: string,
	raw: XPathArgument[],
): Generator<SyntaxNode, XPathRuntimeValue[], XPathRuntimeValue> {
	if (
		raw.every(
			(arg): arg is XPathRuntimeValue => !(arg instanceof DeferredCasePath),
		)
	)
		return raw;
	// XPathFormatDateFunc only reads the pattern for an actual date.
	// Its calendar variant reads the optional pattern first.
	if (name === "format-date" || name === "format-date-for-calendar") {
		function* read(
			index: number,
		): Generator<SyntaxNode, XPathRuntimeValue, XPathRuntimeValue> {
			const arg = raw[index];
			return arg instanceof DeferredCasePath ? yield arg.path : arg;
		}
		const pattern = raw.length > 2 ? xpathToString(yield* read(2)) : undefined;
		const date = expandPreviewDate(yield* read(0), name);
		if (!date) return [""];
		const format = yield* read(1);
		return pattern === undefined ? [date, format] : [date, format, pattern];
	}
	return yield* expandArguments<never>(name, raw);
}

/** Keep the same order for text assembly. A scalar held in pieces is
 * already evaluated and never participates in a nodeset overload. */
function* expandArguments<T extends XPathTextPart[]>(
	name: string,
	raw: (XPathArgument | T)[],
	readScalar: (value: XPathNodeSet) => XPathValue | T = unpackXPathRuntimeValue,
): Generator<SyntaxNode, (XPathRuntimeValue | T)[], XPathRuntimeValue> {
	function* read(
		index: number,
	): Generator<SyntaxNode, XPathRuntimeValue | T, XPathRuntimeValue> {
		const arg = raw[index];
		return arg instanceof DeferredCasePath ? yield arg.path : arg;
	}
	const args: (XPathRuntimeValue | T)[] = [];
	const nodeset = (arg: XPathArgument | T) =>
		arg instanceof DeferredCasePath || isXPathNodeSet(arg);
	// These overloads call toArgList() before converting the separator,
	// chunk size or bounds. Preserve the nodeset for overload selection.
	let listStart = raw.length;
	if (name === "join" && raw.length === 2 && nodeset(raw[1])) listStart = 1;
	if (
		(name === "join-chunked" || name === "checklist") &&
		raw.length === 3 &&
		nodeset(raw[2])
	)
		listStart = 2;
	if (
		name === "weighted-checklist" &&
		raw.length === 4 &&
		nodeset(raw[2]) &&
		nodeset(raw[3])
	)
		listStart = 2;
	for (let i = listStart; i < raw.length; i++) args[i] = yield* read(i);
	for (let i = 0; i < listStart; i++) {
		const value = yield* read(i);
		// A scalar read may create a child that the next path counts. A
		// collection read (including index-of's first argument) never does.
		// Leave dates wrapped for toDouble in pow() and round().
		args[i] =
			i + 1 < listStart &&
			name !== "index-of" &&
			isXPathNodeSet(value) &&
			(value.onEmptyScalar || (name !== "pow" && name !== "round"))
				? readScalar(value)
				: value;
		if (i === 0 && name === "substr" && args[i] === "") return [""];
	}
	return args;
}

function childStepName(step: SyntaxNode, source: string) {
	const syntax = source.slice(step.from, step.to);
	if (step.type === T.NameTest) return syntax;
	if (
		step.type === T.AxisSpecified &&
		syntax.split("::", 1)[0].trim() === "child"
	)
		return source.slice(step.getChild(T.NameTest.id)?.from ?? step.to, step.to);
}

/** Across instances TreeReference.contextualize leaves an absolute reference
 * unchanged. Save it on the invalid nodeset for unpack() and toArgList().
 * A count of that same path still returns zero. */
export function applyContextualPathStep(
	base: XPathNodeSet,
	path: SyntaxNode,
	step: SyntaxNode,
	source: string,
	context: EvalContext,
): XPathNodeSet {
	const selection = selectPathStep(base, path, step, source, context);
	const miss = selection.validity;
	if (
		miss === true ||
		miss.reference ||
		miss.missedIn === null ||
		miss.missedIn === context.contextNode?.instanceId
	)
		return selection;
	const { root } = pathRoot(path);
	const fn = root?.getChild(T.FunctionName.id);
	if (!root || !fn || source.slice(fn.from, fn.to) !== "instance")
		return selection;
	return new XPathNodeSet(
		selection.candidates,
		{ ...miss, reference: instanceReference(root, source, miss.missedIn) },
		selection.schemaNodes,
	);
}

/** Core fills in a wildcard from the evaluating reference while their named
 * prefixes still match. The same prefix binds named steps to a repeat row.
 * A predicate leaves its own multiplicity open, but cannot prevent a later
 * unfiltered step from taking the evaluating row's position. */
function selectPathStep(
	base: XPathNodeSet,
	path: SyntaxNode,
	step: SyntaxNode,
	source: string,
	context: EvalContext,
): XPathNodeSet {
	const childName = childStepName(step, source);
	if (childName === undefined)
		return applyStructuralStep(base, step, source, context.result);
	const { root, filtered } = pathRoot(path);
	const rootName = root?.getChild(T.FunctionName.id);
	const contextualNode =
		rootName && source.slice(rootName.from, rootName.to) === "current"
			? (context.originalContextNode ?? context.contextNode)
			: context.contextNode;
	const parent = base.candidates[0] ?? base.schemaNodes[0];
	if (
		!parent ||
		!contextualNode ||
		contextualNode.instanceId !== parent.instanceId
	)
		return selectChildren(base, childName, filtered, context.result);
	const prefix = indexedPathSegments(parent.path);
	const coordinates = indexedPathSegments(contextualNode.path);
	const child = coordinates[prefix.length];
	if (
		!child ||
		!prefix.every((segment, index) => segment.name === coordinates[index]?.name)
	)
		return selectChildren(base, childName, filtered, context.result);
	const localName = child.name.startsWith("@")
		? child.name.slice(1)
		: child.name;
	const selectedName = childName === "*" ? localName : childName;
	// An unfiltered absolute Results path names the current case. Its
	// instance root and row are already in hand. Expanding the roster
	// (including its schema) first would scan every case for every cell.
	// A filtered step, even [true()], must still open the whole roster.
	if (
		path.parent?.type !== T.Filtered &&
		context.result &&
		selectedName === "case" &&
		contextualNode.name === "case" &&
		base.candidates.length === 1 &&
		parent.path === "/results" &&
		contextualNode.parent()?.path === parent.path &&
		contextualNode.parent()?.parent() === parent.parent()
	)
		return new XPathNodeSet([contextualNode], base.validity);
	const selected = selectChildren(base, selectedName, filtered, context.result);
	return path.parent?.type === T.Filtered || selectedName !== child.name
		? selected
		: selectMultiplicity(selected, child.multiplicity ?? 0);
}

function selectMultiplicity(
	selection: XPathNodeSet,
	multiplicity: number,
): XPathNodeSet {
	const bound = selection.candidates.filter(
		(candidate) => candidate.multiplicity === multiplicity,
	);
	return bound.length === selection.candidates.length
		? selection
		: new XPathNodeSet(
				bound,
				selection.validity,
				bound.length ? bound : selection.schemaNodes,
			);
}

export function applyStructuralStep(
	base: XPathNodeSet,
	step: SyntaxNode,
	source: string,
	result?: EvalContext["result"],
): XPathNodeSet {
	if (step.type === T.NameTest) {
		return selectChildren(
			base,
			source.slice(step.from, step.to),
			false,
			result,
		);
	}
	if (step.type === T.SelfStep) return base;
	if (step.type === T.ParentStep) {
		return selectParents(base);
	}
	if (step.type === T.AttrSpecified) {
		const name = step.getChild(T.NameTest.id);
		return selectAttributes(
			base,
			name ? source.slice(name.from, name.to) : "*",
		);
	}
	if (step.type === T.AxisSpecified) {
		const separator = source.slice(step.from, step.to).indexOf("::");
		const axis = source.slice(step.from, step.from + separator).trim();
		const nameNode = step.getChild(T.NameTest.id);
		const name = nameNode ? source.slice(nameNode.from, nameNode.to) : "*";
		switch (axis) {
			case "child":
				return selectChildren(base, name, false, result);
			case "attribute":
				return selectAttributes(base, name);
			case "self":
				return selectNamedNodes(base, name);
			case "parent":
				return selectNamedNodes(selectParents(base), name);
			default:
				throw new Error(`Unsupported XPath axis in JavaRosa: ${axis}::`);
		}
	}
	throw new Error(
		`Unsupported XPath path step: ${source.slice(step.from, step.to)}`,
	);
}

function selectNamedNodes(base: XPathNodeSet, name: string): XPathNodeSet {
	if (name === "*") return base;
	return new XPathNodeSet(
		base.candidates.filter((node) => node.name === name),
		base.validity,
		base.schemaNodes.filter((node) => node.name === name),
	);
}

function selectParents(base: XPathNodeSet): XPathNodeSet {
	const uniqueParents = (nodes: readonly XPathNode[]) => {
		const parents: XPathNode[] = [];
		const seen = new Set<string>();
		for (const node of nodes) {
			const parent = node.parent();
			if (!parent) continue;
			const key = `${parent.instanceId ?? "main"}:${parent.path}`;
			if (!seen.has(key)) {
				seen.add(key);
				parents.push(parent);
			}
		}
		return parents;
	};
	return new XPathNodeSet(
		uniqueParents(base.candidates),
		base.validity,
		uniqueParents(base.schemaNodes),
	);
}

/** Row positions refer to the immutable restore. Only names of absent
 * properties cross the worker boundary, never synthesized nodes or values. */
export type CaseBlank = readonly [row: number, name: string];
export type CaseBlanks = Map<number, Set<string>>;
const caseBlanks = new WeakMap<XPathNode, CaseBlanks>();
const observedBlanks = new WeakMap<XPathNode, CaseBlank[]>();

export function casePropertyBlanks(root: XPathNode): CaseBlanks {
	let rows = caseBlanks.get(root);
	if (!rows) {
		rows = new Map();
		caseBlanks.set(root, rows);
	}
	return rows;
}

export function setCasePropertyBlanks(
	root: XPathNode,
	rows?: CaseBlanks,
	changes?: CaseBlank[],
) {
	if (rows) caseBlanks.set(root, rows);
	if (changes) observedBlanks.set(root, changes);
	else observedBlanks.delete(root);
}

function caseRoot(parent: XPathNode): XPathNode | undefined {
	if (parent.instanceId !== "casedb" || parent.name !== "case") return;
	const database = parent.parent();
	return database?.name === "casedb" ? database.parent() : undefined;
}

export function cacheBlank(
	root: XPathNode,
	row: number,
	name: string,
	result?: EvalContext["result"],
) {
	const rows = casePropertyBlanks(root);
	const blanks = rows.get(row) ?? new Set<string>();
	if (blanks.has(name)) return;
	blanks.add(name);
	if (result) result.caseVersion++;
	rows.set(row, blanks);
	observedBlanks.get(root)?.push([row, name]);
}

function selectChildren(
	base: XPathNodeSet,
	name: string,
	filtered = false,
	result?: EvalContext["result"],
): XPathNodeSet {
	// Core materializes a case's children together. Checking the schema or a
	// case's id through an indexed predicate does not read the opening date.
	if (base.candidates.some((node) => node.invalidCaseOpenedDate))
		throw new XPathInvalidCaseOpenedDateError();
	const nodes = base.candidates.flatMap((node) => {
		const children = node.children(name);
		const root = caseRoot(node);
		const blanks = root && caseBlanks.get(root)?.get(node.multiplicity);
		if (!blanks) return children;
		if (name === "*")
			return [
				...children,
				...Array.from(blanks, (key) => blankXPathElement(node, key)),
			];
		return blanks.has(name) ? [blankXPathElement(node, name)] : children;
	});
	const schemaNodes = base.schemaNodes.flatMap((node) => [
		...(node.templateChildren?.(name) ?? node.children(name)),
	]);
	const templateExists = base.schemaNodes.some((node) =>
		node.hasChildTemplate(name),
	);
	const selection = new XPathNodeSet(
		nodes,
		stepValidity(base, templateExists),
		schemaNodes,
	);
	// XPathLazyNodeset.unpack resolves an unambiguous, predicate-free path
	// through getChild(name, 0), even at zero multiplicity. Expansion alone
	// (including count) asks for multiplicity first and leaves the row alone.
	if (
		!filtered &&
		nodes.length === 0 &&
		base.candidates.length === 1 &&
		name !== "*"
	) {
		const parent = base.candidates[0];
		const root = caseRoot(parent);
		if (root)
			selection.onEmptyScalar = () =>
				cacheBlank(root, parent.multiplicity, name, result);
	}
	return selection;
}

function selectAttributes(base: XPathNodeSet, name: string): XPathNodeSet {
	const nodes = base.candidates.flatMap((node) => [...node.attributes(name)]);
	const schemaNodes = base.schemaNodes.flatMap((node) => [
		...(node.templateAttributes?.(name) ?? node.attributes(name)),
	]);
	// DataInstance.hasTemplatePathRec accepts a terminal attribute on a
	// known element even when getAttribute returns null. CaseDataInstance
	// instead checks its static case schema and requires a known attribute.
	const templateExists = base.schemaNodes.some(
		(node) =>
			node.kind === "element" &&
			(!node.strictAttributeTemplate || node.hasAttributeTemplate(name)),
	);
	return new XPathNodeSet(
		nodes,
		stepValidity(base, templateExists),
		schemaNodes,
	);
}

/**
 * A step keeps its base's validity, or, where no template or node of that
 * name exists below the base, misses in the base's instance.
 */
export function stepValidity(
	base: XPathNodeSet,
	templateExists: boolean,
): XPathPathValidity {
	if (base.validity !== true || templateExists) return base.validity;
	const representative = base.schemaNodes[0] ?? base.candidates[0];
	// SessionInstanceBuilder puts choices under /session/data and worker
	// keys under /session/user/data. Keep the distinction without the key.
	if (
		representative?.instanceId === "commcaresession" &&
		representative.path === "/session/data"
	)
		return { missedIn: representative.instanceId, missingSessionDatum: true };
	return { missedIn: representative?.instanceId ?? null };
}

function indexedPathSegments(
	path: string,
): readonly { name: string; multiplicity?: number }[] {
	return path
		.split("/")
		.filter(Boolean)
		.map((segment) => {
			const match = /^([^[]+)(?:\[(\d+)\])?$/.exec(segment);
			if (!match) return { name: segment };
			const name = match[1] ?? segment;
			return match[2] === undefined
				? { name }
				: { name, multiplicity: Number.parseInt(match[2], 10) };
		});
}

function hasStructuralContext(ctx: EvalContext): boolean {
	return (
		ctx.mainInstance !== undefined ||
		ctx.contextNode !== undefined ||
		ctx.resolveXPathInstance !== undefined
	);
}

/** TreeUtilities.tryBatchChildFetch compares a leading attribute predicate on a
 * plain fixture before evaluating the remaining predicates for each row.
 * InferType is applied only to the stored attribute, never to the right side. */
export function inferredAttributeMatches(
	raw: string,
	other: string,
	context: EvalContext,
) {
	const number = raw === "" || /[^0-9.-]/.test(raw) ? Number.NaN : Number(raw);
	return compareEqual(
		Number.isNaN(number) ? raw : number,
		other,
		dayNumberEpochOf(context),
	);
}

/** Core evaluates an index operand once in the outer context. Remaining
 * predicates run for each row. The async evaluator supplies its own operand
 * so a yielding function has the same result on either evaluation path. */
export function planFixtureComparison(
	base: XPathNodeSet,
	eligible: boolean,
	predicate: SyntaxNode,
	source: string,
	context: EvalContext,
) {
	if (
		!eligible ||
		!base.size ||
		(predicate.type !== T.EqualsExpr && predicate.type !== T.NotEqualsExpr)
	)
		return;
	const [left, right] = directExpressionChildren(predicate);
	if (!right) return;
	const equal = predicate.type === T.EqualsExpr;
	const result = (rows: XPathNode[]) =>
		new XPathNodeSet(rows, base.validity, base.schemaNodes, true);
	if (left?.type === T.NameTest) {
		const field = source.slice(left.from, left.to);
		const fixture = base.candidates[0]?.parent();
		if (!fixture?.indexedFixtureFields?.includes(field)) return;
		const inequalityField =
			!equal &&
			(base.fixtureInequalityField === undefined ||
				base.fixtureInequalityField === field)
				? field
				: null;
		const key = (row: XPathNode) =>
			xpathToString(row.children(field)[0]?.value() ?? "");
		return {
			right,
			fallbackOnInvalidPath: false,
			select(value: XPathRuntimeValue) {
				const other = unpackXPathRuntimeValue(value);
				if (typeof other !== "string") throw new XPathFixtureIndexTypeError();
				const matches = base.candidates.filter(
					(row) => (key(row) === other) === equal,
				);
				// JDBC selects all columns, and Android selects IDs. SQLite
				// can satisfy Android’s single-field inequality from that
				// index alone. Equal-key ties follow insertion order.
				matches.sort(
					(a, b) =>
						(a.fixtureSourceIndex ?? a.multiplicity) -
						(b.fixtureSourceIndex ?? b.multiplicity),
				);
				const ordered =
					fixture.fixtureIndexOnlyQuery && inequalityField
						? orderedFixtureRows(matches, key)
						: matches;
				return new XPathNodeSet(
					ordered,
					base.validity,
					base.schemaNodes,
					true,
					inequalityField,
				);
			},
		};
	}
	if (!base.candidates[0]?.plainFixtureElement) return;
	const name = left?.type === T.AttrSpecified && left.getChild(T.NameTest.id);
	const resultAttribute =
		right.type === T.AttrSpecified &&
		base.candidates[0].name === "case" &&
		base.candidates[0].parent()?.name === "results";
	if (
		!name ||
		(!resultAttribute &&
			right.type !== T.StringLiteral &&
			right.type !== T.NameTest &&
			!T.Children.has(right.type))
	)
		return;
	const attr = source.slice(name.from, name.to);
	const parents = new Set(
		base.candidates.map((candidate) => candidate.parent()),
	);
	const rowName = base.candidates[0].name;
	for (const parent of parents)
		if (!parent?.children(rowName)[0]?.attributes(attr).length) return;
	return {
		right,
		fallbackOnInvalidPath: true,
		select(value: XPathRuntimeValue) {
			const other = xpathToString(value);
			return result(
				base.candidates.filter((candidate) => {
					const raw = candidate.attributes(attr)[0]?.value() ?? "";
					return (
						inferredAttributeMatches(xpathToString(raw), other, context) ===
						equal
					);
				}),
			);
		},
	};
}
export function fixtureComparisonFallback(error: unknown) {
	return (
		error instanceof XPathNodesetCardinalityError ||
		error instanceof XPathInvalidPathError
	);
}
export function batchFixtureComparison(
	base: XPathNodeSet,
	eligible: boolean,
	predicate: SyntaxNode,
	source: string,
	context: EvalContext,
) {
	const plan = planFixtureComparison(
		base,
		eligible,
		predicate,
		source,
		context,
	);
	if (!plan) return;
	try {
		return plan.select(evalNode(plan.right, source, context));
	} catch (error) {
		if (!plan.fallbackOnInvalidPath || !fixtureComparisonFallback(error))
			throw error;
	}
}

/** Core starts expansion at the actual instance root's reference.
 * Predicates at that depth are retained in the path but never run
 * (EvaluationContext.expandReference). More filters on the same root
 * still belong to that depth. */
export function isInstanceRootFilter(
	base: SyntaxNode,
	source: string,
): boolean {
	let path: SyntaxNode | undefined = base;
	while (path?.type === T.Filtered) path = directExpressionChildren(path)[0];
	if (path === undefined || !T.Children.has(path.type)) return false;
	if (path.firstChild?.type === T.Slash) return true;
	const [head] = directExpressionChildren(path);
	const fn = head?.type === T.Invoke ? head.getChild(T.FunctionName.id) : null;
	return fn != null && source.slice(fn.from, fn.to) === "instance";
}

function evalStructuralFilter(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
	project?: (row: XPathNodeSet) => XPathNodeSet,
): XPathNodeSet {
	const [baseNode, ...predicates] = filterSteps(node, source, ctx);
	const predicate = predicates[0];
	if (!baseNode || !predicate) return new XPathNodeSet([]);
	const base = evalNode(baseNode, source, ctx);
	if (!isXPathNodeSet(base)) {
		throw new Error(
			"Unsupported standalone XPath filter expression in JavaRosa.",
		);
	}
	if (isInstanceRootFilter(baseNode, source)) return base;
	const batch = batchFixtureComparison(
		base,
		baseNode.type.name !== "Filtered" || base.batchedFixturePredicate,
		predicate,
		source,
		ctx,
	);
	if (batch) return batch;
	const walk = filterCandidates(base, predicates, ctx, project);
	let step = walk.next();
	while (!step.done)
		step = walk.next(evalNode(step.value.test, source, step.value.context));
	return step.value;
}

/** Adjacent case predicates belong to one step. Keep the existing indexed
 * fixture batch planning for other instances. */
export function filterSteps(
	node: SyntaxNode,
	source: string,
	ctx: EvalContext,
) {
	const [base, test] = directExpressionChildren(node);
	if (base?.type !== T.Filtered || !casePath(base, source, ctx))
		return [base, test];
	const tests = [test];
	let path = base;
	while (path.type === T.Filtered) {
		const [parent, predicate] = directExpressionChildren(path);
		tests.push(predicate);
		path = parent;
	}
	return [path, ...tests.reverse()];
}

/** EvaluationContext.expandReferenceAccumulator descends into a matched
 * row before testing the next one. A later predicate can read an absent
 * property on an earlier row, but can't add it to an earlier projection. */
export function caseProjection(
	path: SyntaxNode,
	source: string,
	ctx: EvalContext,
) {
	const first = path.firstChild?.type;
	if (first !== T.Filtered && first !== T.OpenParen) return;
	const [filtered, step] = directExpressionChildren(path);
	if (
		filtered?.type !== T.Filtered ||
		!step ||
		childStepName(step, source) === undefined ||
		!casePath(filtered, source, ctx) ||
		isInstanceRootFilter(filtered, source)
	)
		return;
	return {
		filtered,
		expand: (row: XPathNodeSet) =>
			applyContextualPathStep(row, path, step, source, ctx),
	};
}

/** EvaluationContext.expandReferenceAccumulator finishes a row before
 * starting the next one. Each predicate counts only the rows reaching it
 * under the current parent. An inner query can see the reads so far. */
export function* filterCandidates(
	base: XPathNodeSet,
	predicates: readonly SyntaxNode[],
	ctx: EvalContext,
	project?: (row: XPathNodeSet) => XPathNodeSet,
): Generator<
	{ test: SyntaxNode; context: EvalContext },
	XPathNodeSet,
	XPathRuntimeValue
> {
	const selected: XPathNode[] = [];
	const positions = new Map<string | undefined, number[]>();
	for (const candidate of base.candidates) {
		const parent = candidate.parent()?.path;
		const counts = positions.get(parent) ?? [];
		positions.set(parent, counts);
		let passed = true;
		for (const [i, test] of predicates.entries()) {
			const index = counts[i] ?? 0;
			counts[i] = index + 1;
			const value = yield {
				test,
				context: xpathPredicateContext(ctx, candidate, index),
			};
			if (!xpathPredicateMatches(value, index)) {
				passed = false;
				break;
			}
		}
		if (!passed) continue;
		if (!project) selected.push(candidate);
		else
			for (const node of project(new XPathNodeSet([candidate])).candidates)
				selected.push(node);
	}
	const schema = project
		? project(new XPathNodeSet([], base.validity, base.schemaNodes))
		: base;
	return new XPathNodeSet(selected, schema.validity, schema.schemaNodes);
}

export function directExpressionChildren(node: SyntaxNode): SyntaxNode[] {
	const expressions: SyntaxNode[] = [];
	let child = node.firstChild;
	while (child) {
		if (
			child.type === T.NumberLiteral ||
			child.type === T.StringLiteral ||
			child.type === T.HashtagRef ||
			child.type === T.VariableReference ||
			child.type === T.NameTest ||
			child.type === T.SelfStep ||
			child.type === T.ParentStep ||
			child.type === T.RootPath ||
			child.type === T.Invoke ||
			child.type === T.Filtered ||
			child.type === T.AttrSpecified ||
			child.type === T.AxisSpecified ||
			T.Children.has(child.type) ||
			T.Descendants.has(child.type) ||
			child.firstChild !== null
		) {
			expressions.push(child);
		}
		child = child.nextSibling;
	}
	return expressions;
}

export function xpathPredicateContext(
	context: EvalContext,
	candidate: XPathNode,
	zeroBasedIndex: number,
): EvalContext {
	return {
		...context,
		contextNode: candidate,
		contextPath: candidate.path,
		position: zeroBasedIndex + 1,
		checkPosition: undefined,
		originalContextNode:
			context.originalContextNode ?? context.contextNode ?? candidate,
	};
}

export function xpathPredicateMatches(
	value: XPathRuntimeValue,
	zeroBasedIndex: number,
): boolean {
	const test = xpathPredicateTest(value);
	return typeof test === "boolean" ? test : test === zeroBasedIndex + 1;
}

/** Core interprets a numeric predicate as a one-based rank. */
export function xpathPredicateTest(value: XPathRuntimeValue): boolean | number {
	const scalar = unpackXPathRuntimeValue(value);
	return typeof scalar === "boolean"
		? scalar
		: typeof scalar === "number"
			? javaIntValue(scalar)
			: false;
}

/** Java's Double.intValue() narrowing used by numeric predicates. */
function javaIntValue(value: number): number {
	if (Number.isNaN(value)) return 0;
	if (value >= 2_147_483_647) return 2_147_483_647;
	if (value <= -2_147_483_648) return -2_147_483_648;
	return Math.trunc(value);
}

/**
 * Build an absolute path string from a path expression CST node.
 * Walks left-recursive Child/Descendant nodes to collect segments.
 */
interface PreviewPathReference {
	readonly path: string;
	readonly instanceId?: string;
}

function buildPath(
	node: SyntaxNode,
	source: string,
): PreviewPathReference | null {
	const segments: string[] = [];
	const root: { instanceId?: string } = {};
	collectSegments(node, source, segments, root);
	if (segments.length === 0) return null;
	return {
		path: `/${segments.join("/")}`,
		...(root.instanceId === undefined ? {} : { instanceId: root.instanceId }),
	};
}

function collectSegments(
	node: SyntaxNode,
	source: string,
	segments: string[],
	root: { instanceId?: string },
): void {
	let child = node.firstChild;
	while (child) {
		if (T.Children.has(child.type) || T.Descendants.has(child.type)) {
			collectSegments(child, source, segments, root);
		} else if (child.type === T.Invoke) {
			const nameNode = child.getChild(T.FunctionName.id);
			const name = nameNode
				? source.slice(nameNode.from, nameNode.to)
				: "unknown";
			if (!JAVAROSA_PATH_INITIALIZERS.has(name)) {
				throw new Error(
					`Unsupported XPath path initializer in Preview: ${name}()`,
				);
			}
			if (name !== "instance") {
				throw new Error(
					`Unsupported XPath path initializer in Preview: ${name}()`,
				);
			}
			const instanceId = pathInitializerStringArgument(child, source);
			if (instanceId === undefined) {
				throw new Error(
					`Unsupported XPath instance in Preview: instance('${instanceId ?? "?"}')`,
				);
			}
			root.instanceId = instanceId;
		} else if (child.type === T.NameTest) {
			segments.push(source.slice(child.from, child.to));
		} else if (child.type === T.RootPath || child.type === T.Slash) {
			// Skip slash tokens
		}
		child = child.nextSibling;
	}
}

/** Get left and right operands of a binary expression (skipping operator tokens). */
export function getBinaryOperands(
	node: SyntaxNode,
): [SyntaxNode | null, SyntaxNode | null] {
	const children: SyntaxNode[] = [];
	let child = node.firstChild;
	while (child) {
		// Skip operator tokens (they have no children and are single-char/keyword tokens)
		if (child.firstChild || isExpressionNode(child)) {
			children.push(child);
		}
		child = child.nextSibling;
	}
	return [children[0] ?? null, children[1] ?? null];
}

/** Check if a leaf node is an expression value (literal, ref, nametest, self, etc.) */
function isExpressionNode(node: SyntaxNode): boolean {
	return (
		node.type === T.NumberLiteral ||
		node.type === T.StringLiteral ||
		node.type === T.HashtagRef ||
		node.type === T.VariableReference ||
		node.type === T.NameTest ||
		node.type === T.SelfStep ||
		node.type === T.ParentStep ||
		node.type === T.RootPath ||
		T.Children.has(node.type) ||
		T.Descendants.has(node.type)
	);
}
