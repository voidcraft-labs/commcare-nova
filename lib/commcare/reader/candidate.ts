/**
 * One proposal of the reader, as a document of its own: the document it was
 * made from with the proposal applied by Immer's `produce`, frozen all the way
 * down, and the document it was made from never changed. The projections the
 * reader judges a proposal by remember their answers by the document object
 * (`casePlacementPlan.ts`, `placement.ts`, `basicCaseSlots.ts`, each a
 * `WeakMap` keyed by the document), and each answer is a function of the
 * document alone, so a proposal that changes nothing is the document it was
 * made from and has its answers. Each candidate charges the work meter
 * (`workMeter.ts`, kind `propose`) one unit and one an object the proposal
 * made.
 */
import type { Draft } from "immer";
import { appliedBatch } from "@/lib/doc/mutations";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc, BlueprintDocShape } from "@/lib/domain";
import { settledEditOf } from "@/lib/domain/settled";
import { chargeWork, metering } from "../workMeter";

/** How many objects of `after` the proposal made: those that are not the
 *  object `before` holds at the same place, nor, in a list, an element the
 *  list held before at another place. Walked only where the two differ, so
 *  the count costs what a proposal changed, never the size of the app. */
function madeObjects(before: unknown, after: unknown): number {
	if (after === before || typeof after !== "object" || after === null) return 0;
	let made = 1;
	if (Array.isArray(after)) {
		const old: readonly unknown[] = Array.isArray(before) ? before : [];
		const kept = new Set(old);
		after.forEach((child, index) => {
			if (!kept.has(child)) made += madeObjects(old[index], child);
		});
		return made;
	}
	const old =
		typeof before === "object" && before !== null && !Array.isArray(before)
			? (before as Readonly<Record<string, unknown>>)
			: undefined;
	for (const [key, child] of Object.entries(after))
		made += madeObjects(old?.[key], child);
	return made;
}

/** `doc` with `patch` applied, and then the batch `mutations` where one is
 *  given (`appliedBatch`), as one proposal: `doc` itself where neither
 *  changes anything, else a new document sharing every part they left
 *  alone. An empty batch applies nothing. */
export function withCandidate(
	doc: BlueprintDoc,
	patch: (draft: Draft<BlueprintDocShape>) => void,
	mutations: readonly Mutation[] = [],
): BlueprintDoc {
	const patched = settledEditOf(doc, patch);
	return charged(
		doc,
		mutations.length === 0 ? patched : appliedBatch(patched, mutations).doc,
	);
}

/** `doc` with the batch `mutations` applied (`appliedBatch`), and then
 *  `patch` where one is given, as one proposal: `doc` itself where neither
 *  changes anything. An empty batch applies nothing. */
export function withBatchCandidate(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
	patch?: (draft: Draft<BlueprintDocShape>) => void,
): BlueprintDoc {
	const applied =
		mutations.length === 0 ? doc : appliedBatch(doc, mutations).doc;
	return charged(
		doc,
		patch === undefined ? applied : settledEditOf(applied, patch),
	);
}

/** `next`, a proposal made from `doc`, charged to the work meter. */
function charged(doc: BlueprintDoc, next: BlueprintDoc): BlueprintDoc {
	if (metering()) chargeWork("propose", 1 + madeObjects(doc, next));
	return next;
}
