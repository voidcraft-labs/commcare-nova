/**
 * Preview's fold of a CSQL clause.
 *
 * On a device, Core evaluates every runtime piece of an `_xpath_query` value
 * before HQ sees the text: each runtime segment's value, each choice between
 * clauses, and the obligations that send the whole value as `match-none()`.
 * Preview evaluates the same pieces in the browser (`csqlRuntimeReads` names
 * them) and sends the results; `foldCsqlRuntime` then rewrites the clause so
 * that it holds only what HQ itself reads:
 *
 * - each runtime subtree in a value position becomes a literal, retaining
 *   the device spelling of quoted numbers (a `selected-any`/`selected-all` value its tokens, split on ASCII
 *   whitespace as HQ's analysed match splits them);
 * - each runtime choice becomes its chosen branch (`if` and `switch` between
 *   clauses, `when-input-present`, and a clause that reads no case row,
 *   which becomes `match-all` or `match-none`);
 * - a row whose obligations hold becomes `match-none`.
 *
 * Keys are the emitter's segment keys: checker paths (`csqlPositionKey`) in
 * the clause as `emitter.ts::prepareCsqlClause` prepares it, so the fold
 * prepares the clause the same way before it substitutes. A key the values
 * do not carry leaves its node as it is.
 */
import type { Uuid } from "@/lib/domain";
import {
	type ExpressionChild,
	expressionChildPath,
	expressionChildren,
} from "@/lib/domain/expression/children";
import type { ExpressionContext } from "@/lib/domain/expression/context";
import {
	type CsqlPositionMap,
	type CsqlRuntimeRoot,
	csqlPositionKey,
	csqlPositions,
	csqlRuntimeRoots,
} from "@/lib/domain/expression/csqlPositions";
import { DISTANCE_UNITS } from "@/lib/domain/expression/distance";
import { mapExpressionChildren } from "@/lib/domain/expression/mapAst";
import { literalShape } from "@/lib/domain/expression/ruleSets";
import {
	searchComparisonPropertyName,
	searchesIndexedPropertyRange,
} from "@/lib/domain/expression/searchIndexedComparison";
import {
	parseSearchJson,
	searchJsonLiteral,
} from "@/lib/domain/expression/searchJson";
import {
	type SearchCountSpelling,
	searchCountThreshold,
} from "@/lib/domain/expression/searchSubcaseCount";
import {
	expressionChildContext,
	scalarDataType,
	typeOf,
} from "@/lib/domain/expression/typeChecker";
import type {
	CheckPath,
	Expression,
	Literal,
	Term,
} from "@/lib/domain/expression/types";
import type { WireExpr } from "../xpath/wire/tree";
import {
	type CsqlEmissionContext,
	prepareCsqlClause,
	readsSuppliedAncestorIds,
} from "./emitter";
import { csqlClauseWrapper } from "./print";
import {
	type CsqlNumericValueClassification,
	classifySubcaseCountBound,
} from "./runtimeCsqlNumericSafety";
import type { RuntimeCsqlRejection } from "./segment";
import type { CsqlNode, CsqlRuntimeHole } from "./tree";

/** What Core gave each runtime piece of one `_xpath_query` row. */
export class InvalidSearchJsonError extends Error {}
export class InvalidSearchCountError extends Error {
	constructor(readonly inputUuid?: Uuid) {
		super();
	}
}

/** A generated child-count bound is a bare token. Record the printer's
 * actual zero even when the answer was a date at the device's epoch. */
export function csqlRuntimeSegment(hole: CsqlRuntimeHole): WireExpr {
	return hole.obligation?.kind === "nonnegative-whole-number" && hole.print
		? hole.print
		: hole.value;
}

function foldedCountBound(
	raw: string,
	kind: SearchCountSpelling["kind"],
	bound: CsqlNumericValueClassification,
): Expression {
	const threshold = searchCountThreshold({
		kind,
		text: kind === "number" ? raw.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "") : raw,
	});
	if (threshold === undefined)
		throw new InvalidSearchCountError(
			bound.kind === "runtime-input" ? bound.inputUuid : undefined,
		);
	return { kind: "term", term: { kind: "literal", value: threshold } };
}

/** The bound may come from a previous menu's named Search. Resolve it
 * with the same suppliers the request used, even if a local prompt has
 * exactly the same name. */
function countBound(value: Expression, types: ExpressionContext) {
	return classifySubcaseCountBound(
		value,
		types.profile.searchInputs,
		undefined,
		types.searchChoiceSuppliers,
	);
}

export interface CsqlRuntimeValues {
	/** Each runtime segment's value, as text, by segment key. */
	readonly segments: Readonly<Record<string, string>>;
	/** Each runtime choice's condition, by its key. */
	readonly choices: Readonly<Record<string, boolean>>;
	/** The row's obligations hold: the device sends `match-none()`. */
	readonly rejected?: boolean;
}

/** The pieces of one row the device evaluates: the wire tree of each
 * runtime segment's value and of each choice's condition, by key. */
export interface CsqlRuntimeReads {
	readonly segments: readonly {
		readonly key: string;
		readonly value: WireExpr;
	}[];
	readonly choices: readonly {
		readonly key: string;
		readonly condition: WireExpr;
	}[];
}

/** One `_xpath_query` row: its CSQL tree, what the device evaluates in it,
 * and its obligations. */
export interface CsqlRuntimeRow {
	readonly reads: CsqlRuntimeReads;
	readonly rejections: readonly RuntimeCsqlRejection[];
}

/**
 * The runtime pieces of a CSQL tree, in tree order, each key once. A segment
 * inside a choice's branch is listed too: the device prints it only when the
 * branch is taken, and the fold reads it only then. A list item that reads
 * several nodes is read as the device splices it, its values joined by `","`.
 *
 * A row-reading `if` or `switch` prints its condition twice, once as it
 * stands and once negated (`emitter.ts::conditionChoice`), from one node:
 * CSQL has no way to name a clause and read it again. The pieces inside it
 * are one piece each, with one value.
 */
export function csqlRuntimeReads(tree: CsqlNode): CsqlRuntimeReads {
	const segments = new Map<string, { key: string; value: WireExpr }>();
	const choices = new Map<string, { key: string; condition: WireExpr }>();
	const segment = (key: string, value: WireExpr) => {
		if (!segments.has(key)) segments.set(key, { key, value });
	};
	const choice = (key: string, condition: WireExpr) => {
		if (!choices.has(key)) choices.set(key, { key, condition });
	};
	const visit = (node: CsqlNode): void => {
		switch (node.k) {
			case "cmp":
				visit(node.left);
				visit(node.right);
				return;
			case "and":
			case "or":
				for (const item of node.items) visit(item);
				return;
			case "not":
			case "group":
				visit(node.item);
				return;
			case "guarded":
				visit(node.item);
				return;
			case "query-call":
			case "value-call":
				for (const arg of node.args) visit(arg);
				return;
			case "step":
			case "literal":
			case "number":
				return;
			case "json-list":
				for (const item of node.items)
					if (item.k === "runtime")
						segment(item.hole.key, item.hole.print ?? item.hole.value);
				return;
			case "runtime":
				segment(node.hole.key, csqlRuntimeSegment(node.hole));
				return;
			case "choice":
				choice(node.key, node.condition);
				visit(node.then);
				visit(node.else);
				return;
			case "presence":
				choice(node.key, { k: "call", fn: "count", args: [node.trigger] });
				visit(node.clause);
				return;
			default: {
				const exhaustive: never = node;
				throw new Error(`Unknown CSQL node ${String(exhaustive)}.`);
			}
		}
	};
	visit(tree);
	return { segments: [...segments.values()], choices: [...choices.values()] };
}

/** The runtime row of one tree: its reads and its wrapper's obligations. */
export function csqlRuntimeRow(tree: CsqlNode): CsqlRuntimeRow {
	return {
		reads: csqlRuntimeReads(tree),
		rejections: csqlClauseWrapper(tree).runtimeRejections ?? [],
	};
}

/** Fold one `_xpath_query` row with what Core gave its runtime pieces. */
export function foldCsqlRuntime(
	expression: Expression,
	values: CsqlRuntimeValues,
	context: Pick<CsqlEmissionContext, "types">,
): Expression {
	if (values.rejected === true) return { kind: "match-none" };
	const prepared = prepareCsqlClause(expression, context);
	const runtimeRoots = new Map(
		csqlRuntimeRoots(prepared).map(
			(root) => [csqlPositionKey(root.path), root] as const,
		),
	);
	return new Fold(values, csqlPositions(prepared), runtimeRoots).expression(
		prepared,
		[],
		context.types,
	);
}

class Fold {
	constructor(
		private readonly values: CsqlRuntimeValues,
		private readonly positions: CsqlPositionMap,
		private readonly runtimeRoots: ReadonlyMap<string, CsqlRuntimeRoot>,
	) {}

	private segment(path: CheckPath): string | undefined {
		return ownValue(this.values.segments, csqlPositionKey(path));
	}

	private choice(path: CheckPath): boolean | undefined {
		return ownValue(this.values.choices, csqlPositionKey(path));
	}

	expression(
		node: Expression,
		path: CheckPath,
		types: ExpressionContext,
	): Expression {
		const root = this.runtimeRoots.get(csqlPositionKey(path));
		if (root !== undefined) return this.runtimeRoot(node, path, root, types);
		switch (node.kind) {
			case "eq":
			case "neq":
			case "gt":
			case "gte":
			case "lt":
			case "lte": {
				if (node.searchCountRuntime === undefined) break;
				const raw = this.segment(operandPath(node, "right", path));
				if (raw === undefined) return node;
				return {
					kind: node.kind,
					left: this.expression(
						node.left,
						operandPath(node, "left", path),
						childTypes(node, "left", types),
					),
					right: foldedCountBound(
						raw,
						node.searchCountRuntime,
						countBound(node.right, types),
					),
				};
			}
			case "when-input-present": {
				const present = this.choice(path);
				const clausePath = operandPath(node, "clause", path);
				if (present === false) return { kind: "match-all" };
				const clause = this.expression(
					node.clause,
					clausePath,
					childTypes(node, "clause", types),
				);
				return present === true ? clause : { ...node, clause };
			}
			case "if": {
				if (
					!this.runtimeRoots.has(
						csqlPositionKey(operandPath(node, "cond", path)),
					)
				)
					break;
				const taken = this.choice(path);
				if (taken === undefined) break;
				const slot = taken ? "then" : "else";
				return this.expression(
					node[slot],
					operandPath(node, slot, path),
					childTypes(node, slot, types),
				);
			}
			case "switch": {
				if (this.positions.get(csqlPositionKey(path)) !== "query") break;
				const chosen = this.switchBranch(node, path, types);
				if (chosen !== undefined) return chosen;
				break;
			}
			case "multi-select-contains":
				return this.selection(node, path, types);
			case "within-distance":
				return this.distance(node, path, types);
			case "value-list":
				return this.valueList(node, path, types);
			case "exists": {
				const folded = this.children(node, path, types);
				if (
					node.via.kind !== "ancestor" ||
					node.where?.kind !== "eq" ||
					folded.where?.kind !== "eq" ||
					folded.where.left.kind !== "term" ||
					folded.where.left.term.kind !== "prop" ||
					folded.where.left.term.property !== "case_id" ||
					folded.where.left.term.searchStoredKey ||
					(folded.where.left.term.via &&
						folded.where.left.term.via.kind !== "self")
				)
					return folded;
				const wherePath = operandPath(node, "where", path);
				const rightPath = operandPath(node.where, "right", wherePath);
				if (
					!readsSuppliedAncestorIds(
						node.via.via,
						node.where,
						this.positions.get(csqlPositionKey(rightPath)),
						childTypes(node, "where", types),
					) &&
					node.via.via.some((step) => step.throughCaseType !== undefined)
				)
					return folded;
				return {
					...folded,
					where: {
						...folded.where,
						left: {
							kind: "term",
							term: { ...folded.where.left.term, searchAncestorCaseId: true },
						},
					},
				};
			}
			default:
				break;
		}
		return this.children(node, path, types);
	}

	private children<T extends Expression>(
		node: T,
		path: CheckPath,
		types: ExpressionContext,
	): T {
		return mapExpressionChildren(
			node,
			(child) => this.child(node, child, types),
			path,
		);
	}

	private child(
		parent: Expression,
		child: ExpressionChild,
		types: ExpressionContext,
	): Expression | Term | ExpressionChild["value"] {
		if (child.kind !== "expression") return child.value;
		// subcaseCountBound writes a prompted comparison or range bound as
		// one bare value at the bound's path, even for double(input(...)).
		if (
			"left" in parent &&
			parent.left.kind === "count" &&
			parent.left.via.kind === "subcase" &&
			child.value !== parent.left
		) {
			const bound = countBound(child.value, types);
			if (bound.kind === "runtime-input") {
				const text = this.segment(child.path);
				if (text !== undefined) return foldedCountBound(text, "number", bound);
			}
		}
		const comparisonProperty =
			(parent.kind === "eq" ||
				parent.kind === "neq" ||
				parent.kind === "gt" ||
				parent.kind === "gte" ||
				parent.kind === "lt" ||
				parent.kind === "lte") &&
			child.value === parent.right
				? searchComparisonPropertyName(parent.left)
				: undefined;
		const quotedComparison =
			comparisonProperty !== undefined &&
			searchesIndexedPropertyRange(comparisonProperty);
		if (
			(quotedComparison || parent.kind === "double") &&
			this.runtimeRoots.has(csqlPositionKey(child.path))
		) {
			// A custom-property comparison preserves Core’s spelling of
			// numbers. A device value directly inside a server double() is
			// also quoted, even if Core produced a number. HQ may parse
			// those digit strings as dates before it tries a decimal.
			const data = scalarDataType(typeOf(child.value, types)?.data);
			const text = this.segment(child.path);
			if (
				text !== undefined &&
				(parent.kind === "double" || data === "int" || data === "decimal")
			)
				return { kind: "term", term: { kind: "literal", value: text } };
		}
		return this.expression(
			child.value,
			child.path,
			expressionChildContext(parent, child, types),
		);
	}

	private runtimeRoot(
		node: Expression,
		path: CheckPath,
		root: CsqlRuntimeRoot,
		types: ExpressionContext,
	): Expression {
		if (root.within === "query") {
			// A clause that reads no case row: the device chose `match-all()`
			// or `match-none()`.
			const holds = this.choice(path);
			if (holds === undefined) return node;
			return { kind: holds ? "match-all" : "match-none" };
		}
		const text = this.segment(path);
		if (text === undefined) return node;
		return { kind: "term", term: literalOf(text, node, types) };
	}

	/** The case a `switch` between clauses takes: the first whose `when` the
	 * device found equal, else the fallback once every case is decided. */
	private switchBranch(
		node: Extract<Expression, { kind: "switch" }>,
		path: CheckPath,
		types: ExpressionContext,
	): Expression | undefined {
		for (const [index, entry] of node.cases.entries()) {
			const whenPath = expressionChildPath(
				"switch",
				{ kind: "switch-case", index, slot: "when" },
				path,
			);
			const taken = this.choice(whenPath);
			if (taken === undefined) return undefined;
			if (!taken) continue;
			const thenPath = expressionChildPath(
				"switch",
				{ kind: "switch-case", index, slot: "then" },
				path,
			);
			return this.expression(
				entry.then,
				thenPath,
				switchCaseTypes(node, index, types),
			);
		}
		const fallbackPath = operandPath(node, "fallback", path);
		return this.expression(
			node.fallback,
			fallbackPath,
			childTypes(node, "fallback", types),
		);
	}

	/** Each emitted selection call matches one indexed value at a time.
	 * A runtime all-words call keeps its own grouping when several calls
	 * are joined by the same condition. */
	private selection(
		node: Extract<Expression, { kind: "multi-select-contains" }>,
		path: CheckPath,
		types: ExpressionContext,
	): Expression {
		const calls = node.values.map((entry, index): Expression => {
			if (entry.kind === "literal" || entry.kind === "choice")
				return { ...node, values: [entry] };
			const entryPath = expressionChildPath(
				node.kind,
				{ kind: "item", slot: "values", index },
				path,
			);
			const text = this.runtimeRoots.has(csqlPositionKey(entryPath))
				? this.segment(entryPath)
				: undefined;
			if (text === undefined) return { ...node, values: [entry] };
			if (text === "") return { kind: "match-none" };
			return {
				...node,
				values: [{ kind: "literal", value: text }],
				...(node.quantifier === "all" && { searchGrouped: true as const }),
			};
		});
		if (
			!node.values.some((entry, index) => {
				const call = calls[index];
				return (
					call?.kind !== "multi-select-contains" || call.values[0] !== entry
				);
			})
		)
			return this.children(node, path, types);
		const [first, second, ...rest] = calls;
		if (first === undefined) return { kind: "match-none" };
		return second === undefined
			? first
			: {
					kind: node.quantifier === "any" ? "or" : "and",
					clauses: [first, second, ...rest],
				};
	}

	/** A runtime radius and unit become a number and one of HQ's nine units;
	 * a value that is neither stays text, which matches no case. */
	private distance(
		node: Extract<Expression, { kind: "within-distance" }>,
		path: CheckPath,
		types: ExpressionContext,
	): Expression {
		let result = this.children(node, path, types);
		if (typeof node.distance !== "number") {
			const text = this.segment(operandPath(node, "distance", path));
			if (text !== undefined) {
				const radius = Number(text.trim());
				result = {
					...result,
					distance:
						node.radiusSpelling !== "as-written" &&
						text.trim() !== "" &&
						Number.isFinite(radius) &&
						radius > 0
							? radius
							: { kind: "term", term: { kind: "literal", value: text } },
				};
			}
		}
		if (typeof node.unit !== "string") {
			const text = this.segment(operandPath(node, "unit", path));
			if (text !== undefined)
				result = {
					...result,
					unit: (DISTANCE_UNITS as readonly string[]).includes(text)
						? (text as (typeof DISTANCE_UNITS)[number])
						: { kind: "term", term: { kind: "literal", value: text } },
				};
		}
		return result;
	}

	/** A runtime list item becomes its text; one that reads several nodes
	 * becomes one item per node, as the device splices them `","`-joined
	 * (the `list-item` obligation keeps a `"` out of every value). A node-set
	 * that reads no node joins to `''`, so the device sends `[""]` there: one
	 * blank item, exactly as it does for one blank node. */
	private valueList(
		node: Extract<Expression, { kind: "value-list" }>,
		path: CheckPath,
		types: ExpressionContext,
	): Expression {
		if (node.jsonParts) {
			let text = node.jsonParts[0] ?? "";
			for (let i = 0; i < node.items.length; i++) {
				const key = expressionChildPath(
					node.kind,
					{ kind: "item", slot: "items", index: i },
					path,
				);
				const part = this.segment(key);
				if (part === undefined)
					throw new InvalidSearchJsonError(
						"Search has no value for a JSON substitution.",
					);
				text += part + (node.jsonParts[i + 1] ?? "");
			}
			try {
				const data = parseSearchJson(text);
				const array =
					data !== null && typeof data === "object" && data.kind === "array"
						? data
						: undefined;
				return {
					kind: "value-list",
					nativeJson: array ? "array" : "scalar",
					items: (array?.items ?? [data]).map((value) => ({
						kind: "term",
						term: searchJsonLiteral(value),
					})),
				};
			} catch {
				throw new InvalidSearchJsonError(
					"CommCare Search cannot read the JSON sent by this answer.",
				);
			}
		}
		const items: Expression[] = [];
		for (const [index, item] of node.items.entries()) {
			const itemPath = expressionChildPath(
				node.kind,
				{ kind: "item", slot: "items", index },
				path,
			);
			const text = this.runtimeRoots.has(csqlPositionKey(itemPath))
				? this.segment(itemPath)
				: undefined;
			if (text === undefined) {
				items.push(item);
				continue;
			}
			const data = typeOf(item, types)?.data;
			const many =
				typeof data === "object" &&
				data !== null &&
				data.cardinality === "many";
			if (!many) {
				items.push({ kind: "term", term: { kind: "literal", value: text } });
				continue;
			}
			for (const value of text.split('","'))
				items.push({ kind: "term", term: { kind: "literal", value } });
		}
		// Every authored item gave at least one item above.
		const [first, ...rest] = items;
		if (first === undefined) return node;
		return { ...node, items: [first, ...rest] };
	}
}

function ownValue<T>(record: Readonly<Record<string, T>>, key: string) {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

function operandPath(
	parent: Expression,
	slot: string,
	path: CheckPath,
): CheckPath {
	return expressionChildPath(parent.kind, { kind: "operand", slot }, path);
}

function childTypes(
	parent: Expression,
	slot: string,
	types: ExpressionContext,
): ExpressionContext {
	const child = expressionChildren(parent).find(
		(entry) => entry.role.kind === "operand" && entry.role.slot === slot,
	);
	return child === undefined
		? types
		: expressionChildContext(parent, child, types);
}

function switchCaseTypes(
	parent: Extract<Expression, { kind: "switch" }>,
	index: number,
	types: ExpressionContext,
): ExpressionContext {
	const child = expressionChildren(parent).find(
		(entry) =>
			entry.role.kind === "switch-case" &&
			entry.role.index === index &&
			entry.role.slot === "then",
	);
	return child === undefined
		? types
		: expressionChildContext(parent, child, types);
}

/**
 * A runtime value as a literal of its node's type: a number for a numeric
 * node whose text is one, a typed date, date and time or time where the text
 * has that shape, and text otherwise, which is how HQ reads the spliced
 * value.
 */
function literalOf(
	text: string,
	node: Expression,
	types: ExpressionContext,
): Literal {
	const data = scalarDataType(typeOf(node, types)?.data);
	switch (data) {
		case "int":
		case "decimal": {
			const trimmed = text.trim();
			const number = Number(trimmed);
			return trimmed !== "" && Number.isFinite(number)
				? { kind: "literal", value: number, data_type: data }
				: { kind: "literal", value: text };
		}
		case "date":
		case "datetime":
		case "time": {
			const shape = literalShape(text)?.type;
			return shape === data
				? { kind: "literal", value: text, data_type: data }
				: { kind: "literal", value: text };
		}
		default:
			return { kind: "literal", value: text };
	}
}
