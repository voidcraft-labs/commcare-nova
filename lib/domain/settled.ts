// lib/domain/settled.ts
//
// Whether a part of a document can still change, and the doors that give a
// document the settled type.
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
// copy `settledCopyOf` makes, and every edit `settledEditOf` makes of a
// settled document (the doc store's documents, the commit gate's candidates,
// the reader's candidates). The compiler holds this: `BlueprintDoc` carries a
// mark no literal, spread, clone or draft has (`lib/domain/blueprint.ts`),
// and `settledCopyOf` is the one function that gives the mark to a
// `BlueprintDocShape`.
//
// Immer's `produce` is no door. It deep-freezes what it writes only where no
// other recipe is running; called inside one, it hands back an open document.
// So production code takes `produce` from `./produce.ts`, which types its
// result over a document as a `BlueprintDocShape`, and edits a settled
// document into a settled one with `settledEditOf`
// (`lib/lint/immerProduce.grit`). No Immer with freezing turned off makes a
// document anywhere.
//
// The checks below still look at the value itself, so a document the types
// call settled and is not costs a derivation at each ask, never a wrong
// answer.

import { current, type Draft, freeze, isDraft } from "immer";
import type { BlueprintDoc, BlueprintDocShape } from "./blueprint";
import { documentKeys } from "./documentKeys";
import { produce } from "./produce";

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

/** While settling a replacement record, compare the very entries
 * that must be checked for deep settlement. An unchanged key sequence lets a
 * reader rule out unrelated edits by looking at just the changed keys.
 * Never retain history or a large diff. */
interface RecordEdit {
	readonly previous: object;
	readonly changed: readonly string[];
}
const edits = new WeakMap<object, RecordEdit>();
const recordKeys = new WeakMap<object, object>();

/** Each record asked for by the slice table gets a unique, empty key.
 * Keeping the key alive keeps neither the record nor its own edit alive.
 * In particular, a synchronous replay may discard every intermediate
 * dictionary immediately, even when each step asked for a slice. */
export function recordKeyOf(record: object): object {
	let key = recordKeys.get(record);
	if (key === undefined) {
		key = Object.freeze({});
		recordKeys.set(record, key);
	}
	return key;
}
export function recordEditOf(record: object): RecordEdit | undefined {
	return edits.get(record);
}

function settleRecordEdit(
	before: Readonly<Record<string, unknown>>,
	after: Readonly<Record<string, unknown>>,
) {
	if (
		before === after ||
		deeplySettled.has(after) ||
		!isSettled(after) ||
		after instanceof Map ||
		after instanceof Set ||
		!deeplySettled.has(before)
	)
		return;
	// A record never asked for cannot have reusable answers. Leave its
	// settlement to the ordinary walk and allocate no diff.
	const previous = recordKeys.get(before);
	if (previous === undefined) return;
	const keys = Object.keys(after);
	const priorKeys = Object.keys(before);
	if (keys.length !== priorKeys.length) return;
	const changed: string[] = [];
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		const value = after[key];
		if (
			firstOpen(value) !== undefined ||
			priorKeys[i] !== key ||
			before[key] == null ||
			value == null
		)
			return;
		if (before[key] !== value) {
			// Comparing a large change against every form could cost more than
			// simply finding the slice again.
			if (changed.length === 8) return;
			changed.push(key);
		}
	}
	deeplySettled.add(after);
	edits.set(
		after,
		Object.freeze({ previous, changed: Object.freeze(changed) }),
	);
}

/**
 * `doc` as `recipe` edits it, settled wherever the edit runs.
 *
 * Immer's `produce` freezes what it writes only where no other recipe is
 * running. Called at the outermost level, its result is settled all the way
 * down (Immer deep-freezes what the recipe wrote, and every other part is
 * `doc`'s own), and `settledCopyOf` hands it back as it is. Called while
 * another recipe is on the stack, its result is open, and `settledCopyOf`
 * copies only the open parts and freezes only the copy: a draft of the outer
 * recipe that `recipe` put into the result is read as it stands and never
 * frozen, so the outer recipe goes on writing it. A recipe that changes
 * nothing hands back `doc` itself. The walk that finds a result settled is
 * the one the table of answers makes before it keeps an answer, remembered
 * per object (`isDeeplySettled`), so it is paid once.
 *
 * A function that edits a settled document and wants a settled one calls
 * this; `produce` (`./produce.ts`) types its result over a document as an
 * open `BlueprintDocShape`.
 */
export function settledEditOf(
	doc: BlueprintDoc,
	recipe: (draft: Draft<BlueprintDoc>) => void,
): BlueprintDoc {
	const result = produce(doc, recipe);
	settleRecordEdit(doc.forms, result.forms);
	settleRecordEdit(doc.modules, result.modules);
	settleRecordEdit(doc.fields, result.fields);
	settleRecordEdit(doc.fieldOrder, result.fieldOrder);
	return settledCopyOf(result);
}

/** The one place a document is given the settled type: `value` is frozen
 * all the way down, as `settledCopyOf` has just checked or made it. */
function asSettled(value: object): BlueprintDoc {
	return value as BlueprintDoc;
}
