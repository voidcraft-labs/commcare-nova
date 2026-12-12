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

/** Return the surviving tests by their occurrence in the same projected
 * source. The prior and proposed documents may name a field differently,
 * so compare each against that source printed under its own bindings. */
export function loweredTests(
	doc: BlueprintDoc,
	{ ref, expression }: ExpressionSlotValue,
	earlier: Expression,
	actual: Expression | undefined,
	naming: LookupWireNaming,
): ReadonlySet<number | "whole"> {
	const matches = new Set<number | "whole">();
	if (!actual) return matches;
	const print = (value: Expression) =>
		printSlotWithComparisons(doc, ref, value, naming);
	const sent = print(actual);
	if (!sent) return matches;
	const source = print(expression);
	if (!source || source.text === sent.text) return matches;
	const projected = print(earlier);
	if (!projected || projected.text === source.text) return matches;

	// A pair of literal instants can be stored as two microsecond counts.
	// Reserve ordinary tests already present in HQ, then compare the
	// remaining occurrences against only the projected instant tests.
	const survives = remainingTests([...sent.instants, ...sent.other]);
	for (const test of source.other) survives(test);
	const existing = remainingTests(source.instants);
	const exact = sent.text === projected.text;
	for (const [index, test] of projected.instants.entries()) {
		const present = exact || survives(test);
		if (!existing(test) && present) matches.add(index);
	}
	// The whole print can prove a match even for expanded arithmetic.
	if (exact) matches.add("whole");
	return matches;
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
