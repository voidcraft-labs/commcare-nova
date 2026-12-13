import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import type { ReadDraft } from "@/lib/commcare/reader";
import { withCandidate } from "@/lib/commcare/reader/candidate";
import {
	printSlotUnder,
	printSlotWithComparisons,
} from "@/lib/commcare/reader/expressions/readExpression";
import {
	externalKeyText,
	type IdentityMapEntry,
} from "@/lib/commcare/reader/identity";
import { entriesAsPrinted } from "@/lib/commcare/reader/identityMap";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import {
	type ExpressionChildRole,
	type ExpressionNode,
	expressionChildren,
} from "@/lib/domain/expression/children";
import { mapExpressionAst } from "@/lib/domain/expression/mapAst";
import { type Expression, isExpression } from "@/lib/domain/expression/types";
import {
	type ExpressionSlotValue,
	rewriteExpressionSlotValues,
} from "@/lib/domain/referenceSlots";

/** Project the spelling an earlier reading would have emitted. Never written
 * to a document. A comparison already printed as instants has no marker. */
export function earlierComparison(expression: Expression): Expression {
	return mapExpressionAst(expression, {
		mapExpression(node) {
			if (!("heldCoreComparison" in node) || !node.heldCoreComparison)
				return undefined;
			const { heldCoreComparison: _held, ...rest } = node;
			return earlierComparison(rest);
		},
	});
}

/** Count identical comparisons by occurrence, including ones contained in
 * a range, membership or switch. */
function remainingTests(tests: readonly string[]) {
	const counts = new Map<string, number>();
	for (const test of tests) counts.set(test, (counts.get(test) ?? 0) + 1);
	return (test: string) => {
		const count = counts.get(test) ?? 0;
		if (!count) return false;
		counts.set(test, count - 1);
		return true;
	};
}

type Print = NonNullable<ReturnType<typeof printSlotWithComparisons>>;
interface Projection {
	readonly source: Print;
	readonly projected: Print;
}

/** Count across the entire slot, even when we had to print it in parts.
 * A lowering already in HQ in another branch still reserves its copy. */
function loweredTests(
	sent: Print,
	parts: readonly Projection[],
	whole: boolean,
): ReadonlySet<number | "whole"> {
	const matches = new Set<number | "whole">();
	if (whole) {
		const { source, projected } = parts[0];
		if (source.text === sent.text || projected.text === source.text)
			return matches;
	}
	const exact = whole && parts[0].projected.text === sent.text;

	// A pair of literal instants can be stored as two microsecond counts.
	// Reserve ordinary tests already present in HQ, then compare the
	// remaining occurrences against only the projected instant tests.
	const survives = remainingTests([...sent.instants, ...sent.other]);
	for (const { source } of parts)
		for (const test of source.other) survives(test);
	const existing = remainingTests(
		parts.flatMap(({ source }) => source.instants),
	);
	const tests = parts.flatMap(({ projected }) => projected.instants);
	for (const [index, test] of tests.entries()) {
		const present = exact || survives(test);
		if (!existing(test) && present) matches.add(index);
	}
	// The whole print can prove a match even for expanded arithmetic.
	if (exact) matches.add("whole");
	return matches;
}

interface Edition {
	readonly doc: BlueprintDoc;
	readonly actual: Expression | undefined;
}

type InScope = (test: Expression) => Expression;

/** Keep the path or row that binds a predicate, even if the predicate
 * itself must be split. A relative read starts at that step, and a table
 * column or related case property needs its own row. */
function predicateScope(
	parent: ExpressionNode,
	role: ExpressionChildRole,
	outer: InScope,
	queries: WeakMap<Expression, Expression>,
): InScope {
	if (role.kind === "form-step-filter" && "filters" in parent)
		return (test) =>
			outer({
				kind: "term",
				term: { ...parent, filters: [{ step: role.step, where: [test] }] },
			});
	if (role.kind !== "operand" && role.kind !== "item") return outer;
	if (role.slot !== "where") return outer;
	switch (parent.kind) {
		case "cases":
			return (test) => {
				const query = { ...parent, where: [test] };
				queries.set(query, parent);
				return outer(query);
			};
		case "table-rows":
		case "worker-groups":
		case "locations":
		case "filtered-nodes":
			return (test) => {
				const where: [Expression] = [test];
				return outer({ ...parent, where });
			};
		case "exists":
		case "missing":
		case "count":
		case "table-lookup":
			return (test) => outer({ ...parent, where: test });
		default:
			return outer;
	}
}

/** Compare the same source occurrences under both documents' bindings.
 * A deleted question can make the old slot unprintable in just one of
 * them. Split the source at the same edges on both sides so a lost test
 * cannot shift the remaining occurrences. Always print each actual slot
 * whole, under its own bindings, including any renamed questions. */
export function sharesLoweredTest(
	{ ref, expression }: ExpressionSlotValue,
	earlier: Expression,
	prior: Edition,
	taken: Edition,
	naming: LookupWireNaming,
): boolean {
	const queries = new WeakMap<Expression, Expression>();
	const print = (doc: BlueprintDoc, value: Expression) =>
		printSlotWithComparisons(doc, ref, value, naming, queries);
	if (!prior.actual || !taken.actual) return false;
	const same = prior.doc === taken.doc;
	const previous = print(prior.doc, prior.actual);
	const outgoing = same ? previous : print(taken.doc, taken.actual);
	if (!previous || !outgoing) return false;

	const before: Projection[] = [];
	const after: Projection[] = [];
	function collect(
		value: ExpressionNode,
		former: ExpressionNode,
		inScope: InScope,
	): boolean {
		if (isExpression(value) && isExpression(former)) {
			const current = inScope(value);
			const old = value === former ? current : inScope(former);
			const project = (doc: BlueprintDoc) => {
				const source = print(doc, current);
				if (!source) return undefined;
				const projected = old === current ? source : print(doc, old);
				return projected && { source, projected };
			};
			const left = project(prior.doc);
			const right = same ? left : project(taken.doc);
			if (
				left &&
				right &&
				left.projected.instants.length === right.projected.instants.length
			) {
				before.push(left);
				after.push(right);
				return true;
			}
		}
		// Removing the marker leaves the child edges in place. A form path
		// stores its predicates one edge below the term expression.
		const children = expressionChildren(former);
		for (const [index, child] of expressionChildren(value).entries()) {
			const old = children[index];
			if (child.kind === "relation" || old.kind === "relation") continue;
			const scope = predicateScope(value, child.role, inScope, queries);
			collect(child.value, old.value, scope);
		}
		return false;
	}
	const whole = collect(expression, earlier, (value) => value);
	const adopted = loweredTests(previous, before, whole);
	if (same || !adopted.size) return adopted.size > 0;
	const publishing = loweredTests(outgoing, after, whole);
	for (const test of adopted) if (publishing.has(test)) return true;
	return false;
}

/** Compute ordinals under a single spelling on each side. After taking a
 * change, the reference can hold both an old lowered sort and a newly read
 * bare sort over the same calculation. Each is the first of its own spelling. */
function earlierEntries(
	source: BlueprintDoc,
	entries: readonly IdentityMapEntry[],
	naming: LookupWireNaming,
): readonly IdentityMapEntry[] {
	let changed = false;
	const earlier = withCandidate(source, (doc) => {
		for (const uuid of doc.moduleOrder) {
			rewriteExpressionSlotValues(
				doc,
				{ entity: "module", uuid },
				(value, ref) => {
					if (
						(ref.slot !== "case_list_sort_expression" &&
							ref.slot !== "case_list_mapping_condition") ||
						!isExpression(value)
					)
						return value;
					const former = earlierComparison(value);
					if (
						former === value ||
						printSlotUnder(source, ref, former, naming) === undefined
					)
						return value;
					changed = true;
					return former;
				},
			);
		}
	});
	return changed ? entriesAsPrinted(entries, earlier, naming) : entries;
}

/** A calculated sort or a conditional mapping row is keyed by its expression
 * in HQ. Recover the association from the verified baseline alone, including
 * the owner and the ordinal among equal prints. Never match a change in HQ
 * by its position. */
export function earlierComparisonKeys(
	base: ReadDraft,
	reference: BlueprintDoc,
	known: readonly IdentityMapEntry[],
	naming: LookupWireNaming,
): ReadonlyMap<Uuid, IdentityMapEntry> {
	const keys = new Map<Uuid, IdentityMapEntry>();
	const entries = base.identities.entries;
	const projected = earlierEntries(base.doc, entries, naming);
	if (projected === entries) return keys;
	const prior = new Map(
		earlierEntries(reference, known, naming).map((entry) => [
			externalKeyText(entry),
			entry.uuid,
		]),
	);
	const current = new Map(entries.map((entry) => [entry.uuid, entry]));
	for (const printed of projected) {
		if (printed.kind !== "caseListSort" && printed.kind !== "caseMappingRow")
			continue;
		const original = prior.get(externalKeyText(printed));
		const incoming = current.get(printed.uuid);
		if (
			original &&
			incoming &&
			original !== incoming.uuid &&
			externalKeyText(printed) !== externalKeyText(incoming)
		)
			keys.set(original, { ...incoming, uuid: original });
	}
	// A spelling still owned by another row can't be taken from it. Reject
	// only that chain of claims. Independent rows keep their own evidence.
	const owners = new Map(
		known.map((entry) => [externalKeyText(entry), entry.uuid]),
	);
	const claimant = new Map<Uuid, Uuid>();
	for (const entry of keys.values()) {
		const owner = owners.get(externalKeyText(entry));
		if (owner) claimant.set(owner, entry.uuid);
	}
	for (const owner of claimant.keys()) {
		if (keys.has(owner)) continue;
		let blocked = claimant.get(owner);
		while (blocked && keys.delete(blocked)) blocked = claimant.get(blocked);
	}
	return keys;
}
