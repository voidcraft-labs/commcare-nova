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

/** Each path contains a name at most once. Compare just the changes
 * since the shared prefix, allowing reads in a different order. */
function sameReads(a: ChildReads, b: ChildReads): boolean {
	const unmatched = new Set<string>();
	while (a !== b) {
		if (!a || !b) return false;
		if (a.name !== b.name) {
			if (!unmatched.delete(a.name)) unmatched.add(a.name);
			if (!unmatched.delete(b.name)) unmatched.add(b.name);
		}
		a = a.previous;
		b = b.previous;
	}
	return unmatched.size === 0;
}

type Answer = { immediate: Reads; lazy?: Reads };

/** Only the changes a branch makes. true means the key is certain to
 * have been read, false means it was read on some paths. */
class Reads {
	readonly changes = new Map<string, boolean>();
	readonly start: ChildReads;
	head: ChildReads;
	uncertain: number;

	constructor(private readonly parent?: Reads) {
		this.start = parent?.head ?? null;
		this.head = this.start;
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

	/** Every answer inherits the tests reached before that answer. Count
	 * each new test key once for the entire suffix, and each answer's own
	 * reads once. No answer visits or copies an earlier answer's keys. */
	join(answers: readonly Answer[], pending?: Reads, tests?: Reads) {
		const reached = new Map<string, number>();
		const tested = new Set<string>();
		const onUnpack = new Map<string, number>();
		let previous = this.head;
		for (const [index, { immediate, lazy }] of answers.entries()) {
			for (let at = immediate.start; at && at !== previous; at = at.previous) {
				tested.add(at.name);
				reached.set(
					at.name,
					(reached.get(at.name) ?? 0) + answers.length - index,
				);
			}
			previous = immediate.start;
			for (const [name, sure] of immediate.changes)
				reached.set(name, (reached.get(name) ?? 0) + Number(sure));
			// string(if(test, string(phone), phone)) forces the same child
			// on both paths, but only one arm forces it before unpacking.
			// Credit each path once, even when it reads the child twice.
			if (lazy)
				for (const [name, sure] of lazy.changes) {
					if (tested.has(name) || immediate.changes.get(name)) continue;
					onUnpack.set(name, (onUnpack.get(name) ?? 0) + Number(sure));
				}
		}
		for (const [name, visits] of reached)
			this.add(name, visits === answers.length);
		if (pending)
			for (const [name, visits] of onUnpack)
				pending.add(name, visits + (reached.get(name) ?? 0) === answers.length);
		if (tests)
			for (const [name, sure] of tests.changes)
				if (!sure && !reached.has(name)) this.add(name, false);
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
	const equivalent = new Map<ChildReads, Set<ChildReads>>();
	let read = new Reads();
	let ambiguous = false;
	let coalescePass: "eager" | "selected" | undefined;
	const presence = new Map<Expression, boolean>();

	// A compound fallback can revisit many counts with the same pair
	// of paths. Compare their keys only once for the entire calculation.
	function agrees(earlier: ChildReads, current: ChildReads): boolean {
		if (earlier === current) return true;
		const known = equivalent.get(earlier);
		if (known?.has(current)) return true;
		if (!sameReads(earlier, current)) return false;
		if (known) known.add(current);
		else equivalent.set(earlier, new Set([current]));
		return true;
	}

	function alwaysPresent(value: Expression): boolean {
		const known = presence.get(value);
		if (known !== undefined) return known;
		const result =
			value.kind === "coalesce"
				? value.values.some(alwaysPresent)
				: clockAnswerAlwaysPresent(value);
		presence.set(value, result);
		return result;
	}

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
		read.join(
			[
				{ immediate: a, lazy: laterA },
				{ immediate: b, lazy: laterB },
			],
			pending,
		);
	}

	function choose(args: readonly Expression[], pending?: Reads) {
		const parent = read;
		const tests = new Reads(parent);
		const answers: Answer[] = [];
		for (let i = 0; i < args.length; i += 2) {
			if (ambiguous) break;
			read = tests;
			const fallback = i === args.length - 1;
			if (!fallback) visit(args[i]);
			const chosen = fallback || calculationTruth(args[i]);
			if (chosen === false) continue;
			read = new Reads(tests);
			const later = pending && new Reads(pending);
			visit(args[fallback ? i : i + 1], later);
			answers.push({ immediate: read, lazy: later });
			if (chosen) break;
		}
		read = parent;
		if (!ambiguous) read.join(answers, pending, tests);
	}

	function visit(node: ExpressionNode, pending?: Reads): void {
		if (ambiguous) return;
		if (node.kind === "count") {
			if (countsRowChildren(node)) {
				const earlier = before.get(node);
				if (
					read.uncertain ||
					(earlier !== undefined && !agrees(earlier, read.head))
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
			// XpathCoalesceFunc sets evaluateArgsFirst. All arguments
			// evaluate, even after a known answer. Bare paths can still be
			// lazy. The body then unpacks the prefix and passes the last
			// value back to its consumer. During the eager pass a nested
			// fallback can consume the lazy reads already collected for it.
			// On the selected pass visit only the prefix. A scalar read that
			// already created a blank can't create the same blank twice.
			const outer = coalescePass;
			let deferred: Reads[] | undefined;
			if (outer !== "selected") {
				coalescePass = "eager";
				deferred = values.map((value) => {
					const later = new Reads();
					visit(value, later);
					return later;
				});
			}
			if (!outer) coalescePass = "selected";
			function consume(i: number, later?: Reads) {
				if (outer === "eager" && deferred) {
					for (const [name, sure] of deferred[i].changes)
						(later ?? read).add(name, sure);
				} else visit(values[i], later);
			}
			function prefix(
				start: number,
				later: Reads | undefined,
				optional: boolean,
			) {
				for (let i = start; i < values.length - 1; i++) {
					const value = values[i];
					consume(i);
					if (ambiguous || alwaysPresent(value)) return;
					if (
						optional ||
						(value.kind === "term" &&
							value.term.kind === "literal" &&
							value.term.value === "")
					)
						continue;
					either(
						(out) => prefix(i + 1, out, true),
						() => {},
						later,
					);
					return;
				}
				consume(values.length - 1, later);
			}
			prefix(0, pending, false);
			coalescePass = outer;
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
			for (const [index, arg] of args.entries()) {
				if (ambiguous) return;
				if (pass?.has(index)) visit(arg, pending);
				else if (!many?.has(index) || scalar) visit(arg, unpack);
				else visit(arg, whole ? new Reads() : possible);
			}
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
