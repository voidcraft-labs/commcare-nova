// lib/domain/settled.ts
//
// Whether a part of a document can still change, and the one door that gives
// a document the settled type.
//
// The answer table (`lib/domain/answers.ts`) keeps an answer only for a
// subject no write can reach any more: frozen all the way down, no Immer
// draft, no `Map` or `Set` anywhere in it (`isDeeplySettled`). A remembered
// answer for a part that changed under it would be a wrong commit verdict, so
// a subject that may still change is derived for at every ask and keeps
// nothing.
//
// Which documents are settled: every document read from storage
// (`lib/doc/fieldParent.ts::hydratePersistedBlueprint`, frozen whole), every
// result of Immer's default `produce` over a settled document, which
// deep-freezes what it writes (the doc store's documents, the commit gate's
// candidates, the reader's candidates), and every copy `settledCopyOf`
// makes. The compiler holds this: `BlueprintDoc` carries a mark no literal,
// spread, clone or draft has (`lib/domain/blueprint.ts`), and `settledCopyOf`
// is the one function that gives the mark to a `BlueprintDocShape`. No Immer
// with freezing turned off makes a document anywhere.
//
// The checks below still look at the value itself, so a document the types
// call settled and is not costs a derivation at each ask, never a wrong
// answer.

import { current, freeze, isDraft } from "immer";
import type { BlueprintDoc, BlueprintDocShape } from "./blueprint";
import { documentKeys } from "./documentKeys";

/** An object no write can reach directly: frozen, and no Immer draft. */
export function isSettled(value: object): boolean {
	return !isDraft(value) && Object.isFrozen(value);
}

/**
 * Objects found settled all the way down. Being frozen is permanent, so once
 * a value and everything it holds is found frozen, it stays so, and the next
 * question about it is answered without a walk.
 */
const deeplySettled = new WeakSet<object>();

/**
 * Each frozen object found to hold something open, with the open object the
 * walk met: a `Map` or `Set`, or an object that is not frozen. The way down to
 * it runs through frozen objects only, so it stays where it was; while it is
 * still open the answer is still no, and once it is frozen the object is
 * walked afresh. A document frozen at its root around parts still open (a
 * reader's candidate of an open document) is then asked in one look, not
 * walked again at every question.
 */
const openBeneath = new WeakMap<object, object>();

/** Whether `value`, found open beneath a frozen object, is open still. */
function stillOpen(value: object): boolean {
	return (
		!Object.isFrozen(value) || value instanceof Map || value instanceof Set
	);
}

/** The first object `value` holds, itself included, that is not settled,
 *  as a walk in key order meets it; nothing where all of it is settled. */
function firstOpen(value: unknown): object | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	if (deeplySettled.has(value)) return undefined;
	const remembered = openBeneath.get(value);
	if (remembered !== undefined) {
		if (stillOpen(remembered)) return remembered;
		openBeneath.delete(value);
	}
	if (!isSettled(value) || value instanceof Map || value instanceof Set)
		return value;
	for (const child of Object.values(value)) {
		const open = firstOpen(child);
		if (open !== undefined) {
			/* A draft is never remembered: it is no object to look at again. */
			if (!isDraft(open)) openBeneath.set(value, open);
			return open;
		}
	}
	deeplySettled.add(value);
	return undefined;
}

/**
 * Whether `value` and every object it holds are settled. A `Map` or `Set` is
 * never settled: freezing one leaves its entries writable.
 */
export function isDeeplySettled(value: unknown): boolean {
	return firstOpen(value) === undefined;
}

/** A copy of `value` that shares every part of it that is settled all the
 * way down and copies every other, so freezing the copy freezes nothing its
 * holder can still write. A draft held inside an open object is read as it
 * stands (`current`). */
function detached(value: unknown): unknown {
	if (typeof value !== "object" || value === null) return value;
	const read: object = isDraft(value) ? current(value) : value;
	if (isDeeplySettled(read)) return read;
	if (Array.isArray(read)) return read.map(detached);
	const copy = Object.create(Object.getPrototypeOf(read));
	for (const [key, child] of Object.entries(read)) copy[key] = detached(child);
	return copy;
}

/**
 * `value` as something its taker may freeze: every part of it settled all
 * the way down is shared, and every other is a copy, a draft read as it
 * stands. An answer that must hold a value a caller handed in holds this
 * (`answers.ts`: a kept answer is frozen, and never around an object someone
 * else owns open).
 */
export function detachedCopyOf<T>(value: T): T {
	return detached(value) as T;
}

/**
 * `doc` settled: frozen all the way down, so every answer derived from it is
 * kept for it (`lib/domain/answers.ts`).
 *
 * - A document settled all the way down is its own settled copy.
 * - A draft is read with Immer's `current`, as it stands. A draft nothing
 *   has written, drawn from a settled document, reads as that very document,
 *   so it reads that document's kept answers.
 * - Whatever is still open after that is copied (`detached`) down to the
 *   parts settled all the way down, which the copy shares: the records a
 *   batch wrote, an open object a recipe assigned into a draft, a frozen
 *   object around an open one, a draft's base that was itself open, any open
 *   part of a document that is no draft. Only the copy is frozen, so nothing
 *   a caller still owns is (`settledCopy.test.ts` shows each).
 *
 * The copy holds the document's keys alone (`documentKeys`): whatever else
 * the holder carries is its own state. A copy is made at each call and held
 * by nothing but its caller, so a caller that asks many questions of one
 * open document settles it once and asks them of the copy.
 */
export function settledCopyOf(doc: BlueprintDocShape): BlueprintDoc {
	const read: object = isDraft(doc) ? current(doc) : doc;
	if (isDeeplySettled(read)) return asSettled(read);
	const copy: Record<string, unknown> = {};
	for (const key of documentKeys) {
		const part = (read as Record<string, unknown>)[key];
		if (part !== undefined) copy[key] = detached(part);
	}
	return asSettled(freeze(copy, true));
}

/** The one place a document is given the settled type: `value` is frozen
 * all the way down, as `settledCopyOf` has just checked or made it. */
function asSettled(value: object): BlueprintDoc {
	return value as BlueprintDoc;
}
