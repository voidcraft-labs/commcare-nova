import { FUNCTION_REGISTRY } from "../expressionFunctions";
import { CASE_NODE_ATTRIBUTE_PROPERTIES } from "../standardCaseProperties";
import { type ExpressionNode, expressionChildren } from "./children";
import { calculationTruth, clockAnswerAlwaysPresent } from "./clockCalculation";
import { countsRowChildren } from "./ruleSets";
import type { Expression } from "./types";

function countsChildren(node: ExpressionNode): boolean {
	if (node.kind === "count") return countsRowChildren(node);
	return expressionChildren(node).some(
		(child) => child.kind === "expression" && countsChildren(child.value),
	);
}

/** Counts share prefixes. A wide expression alternating reads and counts
 * stores each forced key once, not a succession of growing arrays. */
export type ChildReads = { name: string; previous: ChildReads } | null;
const NO_COUNTS: ReadonlyMap<Expression, ChildReads> = new Map();

function sameReads(a: ChildReads, b: ChildReads): boolean {
	if (a === b) return true;
	const names = new Set<string>();
	for (let at = a; at; at = at.previous) names.add(at.name);
	for (let at = b; at; at = at.previous)
		if (!names.delete(at.name)) return false;
	return names.size === 0;
}

/** Only the changes a branch makes. true means the key is certain to
 * have been read, false means it was read on some paths. */
class Reads {
	readonly changes = new Map<string, boolean>();
	head: ChildReads;
	uncertain: number;

	constructor(private readonly parent?: Reads) {
		this.head = parent?.head ?? null;
		this.uncertain = parent?.uncertain ?? 0;
	}

	private get(name: string): boolean | undefined {
		return this.changes.get(name) ?? this.parent?.get(name);
	}

	add(name: string, sure: boolean) {
		const known = this.get(name);
		if (known || known === sure) return;
		if (known === false) this.uncertain--;
		if (sure) this.head = { name, previous: this.head };
		else this.uncertain++;
		this.changes.set(name, sure);
	}

	join(a: Reads, b: Reads) {
		for (const [name, sure] of a.changes)
			this.add(name, sure && b.changes.get(name) === true);
		for (const name of b.changes.keys())
			if (!a.changes.has(name)) this.add(name, false);
	}
}

/** A scalar read of an absent child creates a blank in Core's case tree
 * (XPathLazyNodeset.unpack and StorageBackedChildElement.getChild).
 * Expansion for count() alone does not. Track which keys must have been
 * read before each count. Do not replay a branch to discover which path
 * it took: it may draw or wait. */
export function priorCaseChildren(
	expression: Expression,
): ReadonlyMap<Expression, ChildReads> | undefined {
	if (!countsChildren(expression)) return NO_COUNTS;
	const before = new Map<Expression, ChildReads>();
	let read = new Reads();
	let ambiguous = false;

	// A branch can return a lazy nodeset. If its consumer unpacks only
	// after evaluating other operands, keep that read separate until then.
	type Branch = (pending?: Reads) => void;
	function either(left: Branch, right: Branch, pending?: Reads) {
		const parent = read;
		const a = new Reads(parent);
		const b = new Reads(parent);
		const laterA = pending && new Reads(pending);
		const laterB = pending && new Reads(pending);
		read = a;
		left(laterA);
		read = b;
		right(laterB);
		read = parent;
		read.join(a, b);
		if (pending && laterA && laterB) pending.join(laterA, laterB);
	}

	function choose(args: readonly Expression[], pending?: Reads) {
		function next(i: number, later?: Reads): void {
			visit(args[i]);
			const chosen = calculationTruth(args[i]);
			if (chosen === true) visit(args[i + 1], later);
			else if (chosen === false) step(later);
			else either((out) => visit(args[i + 1], out), step, later);

			function step(out?: Reads) {
				if (i + 2 < args.length - 1) next(i + 2, out);
				else visit(args[i + 2], out);
			}
		}
		next(0, pending);
	}

	function visit(node: ExpressionNode, pending?: Reads): void {
		if (node.kind === "count") {
			if (countsRowChildren(node)) {
				const earlier = before.get(node);
				if (
					read.uncertain ||
					(earlier !== undefined && !sameReads(earlier, read.head))
				)
					ambiguous = true;
				before.set(node, read.head);
			}
			return;
		}
		if (node.kind === "term") {
			visit(node.term, pending);
			return;
		}
		if (node.kind === "prop") {
			const name = node.property;
			if (
				(!node.via || node.via.kind === "self") &&
				!CASE_NODE_ATTRIBUTE_PROPERTIES.has(name) &&
				![
					"case_name",
					"date_opened",
					"last_modified",
					"index",
					"attachment",
				].includes(name)
			)
				(pending ?? read).add(name, true);
			return;
		}
		// A different row has its own child cache.
		if (
			node.kind === "project" ||
			node.kind === "table-lookup" ||
			node.kind === "exists" ||
			node.kind === "missing"
		)
			return;
		if (node.kind === "and" || node.kind === "or") {
			const clauses = node.clauses;
			const stop = node.kind === "or";
			for (let i = 0; i < clauses.length; i++) {
				visit(clauses[i]);
				const truth = calculationTruth(clauses[i]);
				if (truth === stop) break;
				if (truth === undefined && i + 1 < clauses.length) {
					either(
						() => {
							for (const next of clauses.slice(i + 1)) {
								visit(next);
								if (calculationTruth(next) === stop) break;
							}
						},
						() => {},
					);
					break;
				}
			}
			return;
		}
		if (node.kind === "if") {
			choose([node.cond, node.then, node.else], pending);
			return;
		}
		if (
			node.kind === "call" &&
			node.fn === "cond" &&
			node.args.length >= 3 &&
			node.args.length % 2 === 1
		) {
			choose(node.args, pending);
			return;
		}
		if (node.kind === "switch") {
			// Each arm compares the same value to a fixed literal.
			choose(
				[
					...node.cases.flatMap(({ when, then }) => [
						{
							kind: "eq" as const,
							left: node.on,
							right: { kind: "term" as const, term: when },
						},
						then,
					]),
					node.fallback,
				],
				pending,
			);
			return;
		}
		if (node.kind === "coalesce") {
			const { values } = node;
			for (let i = 0; i < values.length - 1; i++) {
				const value = values[i];
				visit(value);
				if (clockAnswerAlwaysPresent(value)) return;
				if (
					value.kind === "term" &&
					value.term.kind === "literal" &&
					value.term.value === ""
				)
					continue;
				either(
					(out) => {
						for (let j = i + 1; j < values.length - 1; j++) {
							visit(values[j]);
							if (clockAnswerAlwaysPresent(values[j])) return;
						}
						visit(values[values.length - 1], out);
					},
					() => {},
					pending,
				);
				return;
			}
			visit(values[values.length - 1], pending);
			return;
		}
		// Ordinary function arguments are evaluated before consumption.
		// A whole node-set is expanded, so an absent child stays absent.
		// A call like sleep() passes a lazy value back to its consumer.
		if (node.kind === "call" || node.kind === "concat") {
			const args = node.kind === "call" ? node.args : node.parts;
			const spec = FUNCTION_REGISTRY.get(
				node.kind === "call" ? node.fn : "concat",
			);
			const many = spec?.manyArguments?.(args.length);
			const pass = spec?.passThrough?.(args.length);
			const joint =
				many?.size && spec?.manyArgumentsJointly
					? [...many].map((i) => args[i])
					: undefined;
			const scalar = joint?.some(
				(arg) =>
					(arg.kind === "term" && arg.term.kind === "literal") ||
					arg.kind === "count" ||
					arg.kind === "arith",
			);
			const whole =
				!joint ||
				joint.every(
					(arg) =>
						arg.kind === "project" ||
						(arg.kind === "term" && arg.term.kind === "prop"),
				);
			const unpack = new Reads();
			const possible = new Reads();
			args.forEach((arg, index) => {
				if (pass?.has(index)) visit(arg, pending);
				else if (!many?.has(index) || scalar) visit(arg, unpack);
				else visit(arg, whole ? new Reads() : possible);
			});
			// weighted-checklist reads two whole node-sets together or
			// unpacks both values. Keep a conditional result uncertain.
			for (const name of possible.changes.keys()) read.add(name, false);
			for (const [name, sure] of unpack.changes) read.add(name, sure);
			return;
		}
		// XPathCmpExpr evaluates both operands before unpacking either.
		// Equality and arithmetic instead unpack the left side first.
		const delayed =
			node.kind === "lt" ||
			node.kind === "lte" ||
			node.kind === "gt" ||
			node.kind === "gte"
				? new Reads()
				: undefined;
		for (const child of expressionChildren(node))
			if (child.kind !== "relation") visit(child.value, delayed);
		if (delayed)
			for (const [name, sure] of delayed.changes) read.add(name, sure);
	}
	visit(expression);
	return ambiguous ? undefined : before;
}
