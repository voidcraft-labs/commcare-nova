/**
 * The reference index: who references X, and who declares X, answered
 * without walking the document. The target-key vocabulary is
 * `lib/domain/referenceKeys.ts`'s.
 *
 * The write path's planners and verdicts ask through the queries here: the
 * case-type retirement planner (`caseTypeRetirement.ts`), the unwritten- and
 * unused-property derivations (`unwrittenProperties.ts`,
 * `unusedCaseProperty.ts`), the dependents of a menu, a shared form or a
 * search read, and the removals of an option, a user property or a place.
 * Edges carry (carrier uuid, slot id), never character positions: a
 * consumer that needs structure walks the named slot's typed tree.
 *
 * ## A function of the document
 *
 * The index is an answer of the document, as any other whole-app answer
 * is. `referenceIndexDefinition.ts::buildReferenceIndex` is its definition,
 * and no document holds one. Every question goes through one accessor
 * (`referenceIndexOf`), which builds once per settled document value and
 * remembers the frozen result for that value; a draft or a document still
 * open gets a build over its settled copy, remembered nowhere. A mutation
 * batch asks no index question while it runs.
 */

import { freeze } from "immer";
import {
	type BlueprintDoc,
	casePropertyDeclKey,
	ownRecordValue,
	USER_PROPERTY_TARGET_PREFIX,
} from "@/lib/domain";
import { documentValue, isDeeplySettled } from "@/lib/domain/settled";
import {
	buildReferenceIndex,
	type ReferenceIndex,
} from "./referenceIndexDefinition";

// ── Accessor ────────────────────────────────────────────────────────

/**
 * The index of each settled document value, built on its first question and
 * frozen. A settled value cannot change, so neither can its index.
 */
const rememberedIndexes = new WeakMap<BlueprintDoc, ReferenceIndex>();

/**
 * The index every question below reads. Asked of a document whose value
 * (`settled.ts::documentValue`) is settled all the way down, it is built once
 * and remembered for that value, whatever object holds it. Asked of a draft
 * or a document with a part still open, it is built over the settled copy of
 * the document as it stands (`buildReferenceIndex` reads `settledCopyOf`)
 * and remembered nowhere, because the document can still change under it.
 */
function referenceIndexOf(given: BlueprintDoc): ReferenceIndex {
	const doc = documentValue(given);
	if (!isDeeplySettled(doc)) return buildReferenceIndex(doc);
	const known = rememberedIndexes.get(doc);
	if (known !== undefined) return known;
	const index = freeze(buildReferenceIndex(doc), true);
	rememberedIndexes.set(doc, index);
	return index;
}

// ── Queries ─────────────────────────────────────────────────────────

/** Carrier uuids holding ≥1 edge to `targetKey` ("who references X?"). */
export function referencingCarrierUuids(
	doc: BlueprintDoc,
	targetKey: string,
): string[] {
	return Object.keys(ownRecordValue(referenceIndexOf(doc).in, targetKey) ?? {});
}

/**
 * The slot-level flavor of `referencingCarrierUuids`: carrier uuid →
 * the registry slot ids its edges to `targetKey` live on. For
 * consumers that dispatch on WHERE a reference sits, not just who
 * holds it — the unwritten-property derivation
 * (`unwrittenProperties.ts`) reads a property's read edges through
 * this to phrase each one by its slot.
 */
export function referencingSlotsOf(
	doc: BlueprintDoc,
	targetKey: string,
): ReadonlyMap<string, readonly string[]> {
	const byCarrier = ownRecordValue(referenceIndexOf(doc).in, targetKey) ?? {};
	const result = new Map<string, readonly string[]>();
	for (const [carrier, slots] of Object.entries(byCarrier)) {
		result.set(carrier, Object.keys(slots));
	}
	return result;
}

/** Every custom worker-information UUID referenced by any indexed AST slot. */
export function referencedUserPropertyUuids(doc: BlueprintDoc): string[] {
	return Object.keys(referenceIndexOf(doc).in)
		.filter((key) => key.startsWith(USER_PROPERTY_TARGET_PREFIX))
		.map((key) => key.slice(USER_PROPERTY_TARGET_PREFIX.length));
}

/** Form uuids whose case operations write the `(caseType, property)` pair.
 *  A field writes nothing itself; the fields a form saves to the pair are
 *  `lib/domain/caseWriteViews.ts::formCaseWriteViews` of each form. */
export function declarersOf(
	doc: BlueprintDoc,
	caseType: string,
	property: string,
): string[] {
	return Object.keys(
		ownRecordValue(
			referenceIndexOf(doc).decl,
			casePropertyDeclKey(caseType, property),
		) ?? {},
	);
}
