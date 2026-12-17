// lib/domain/settled.ts
//
// Whether a part of a document can still change.
//
// A whole-document pass (the validator run, the reference index build,
// acceptance, the reader's assembly) asks the same structural questions once
// per form, field or carrier: which menu lists a form, which form holds a
// field. Their answers are projections of a few document parts, so they can
// be derived once and remembered by those parts' identity, but only while no
// write can reach the part any more. An Immer draft can be written; so can an
// object that is not frozen. A remembered answer for a part that changed
// under it would be a wrong commit verdict, so a part that may still change
// gets no remembered answer: its caller scans.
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
// call settled and is not (one made before the type said so) costs a scan,
// never a wrong answer.
//
// Some holders keep settled parts on an object that is not settled itself: a
// copy that changes one key, a copy made to narrow a type, a document beside
// its holder's own keys. Such a document stands at a settled value all the
// same, one value for every holder of the same parts, and every derivation
// that remembers an answer by document reads that value first
// (`documentValue`). So a question asked once per form or slot is derived
// once whichever holder asks. The doc store is no such holder: its document
// is the candidate the commit gate checked, itself.
//
// A derivation that walks the whole app never takes the scan for it: handed a
// document with a part still open, it reads `settledCopyOf` it, where each
// answer is derived once and kept for the copy alone.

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
 * holder can still write. A draft is read as it stands. */
function detached(value: unknown): unknown {
	if (typeof value !== "object" || value === null) return value;
	const read: object = isDraft(value) ? current(value) : value;
	if (isDeeplySettled(read)) return read;
	if (Array.isArray(read)) return read.map(detached);
	const copy = Object.create(Object.getPrototypeOf(read));
	for (const [key, child] of Object.entries(read)) copy[key] = detached(child);
	return copy;
}

/** The document `doc` holds, by key (`documentKeys`), whatever else its
 * holder keeps beside it. A key held as `undefined` is a key not held. */
function documentParts(doc: object): Map<string, unknown> {
	const parts = new Map<string, unknown>();
	for (const key of documentKeys) {
		const held = (doc as Record<string, unknown>)[key];
		if (held !== undefined) parts.set(key, held);
	}
	return parts;
}

/** Whether `value` holds exactly the document `parts`: under each key the
 * same object or the same primitive, and nothing under any other. */
function holdsParts(value: object, parts: Map<string, unknown>): boolean {
	for (const key of documentKeys)
		if (!Object.is((value as Record<string, unknown>)[key], parts.get(key)))
			return false;
	return true;
}

/**
 * Where the document values that hold a run of parts are kept: under each
 * part in turn, and at the end the values themselves.
 */
interface ValueShelf {
	under?: WeakMap<object, ValueShelf>;
	values?: object[];
}

/**
 * Every document value, found by the objects it holds. A part settled all
 * the way down can never change, so two documents that hold the same parts
 * are the same document, whatever object each is held on: a copy that
 * changes one key, a copy made to narrow a type, a document beside its
 * holder's bookkeeping. They share one
 * value here, the first of them asked for, so what is remembered for one is
 * remembered for all of them.
 *
 * A value is kept only as long as its parts are: each shelf hangs from the
 * part above it. The values at one shelf differ only in their primitives
 * (an app's name), and the oldest gives way.
 */
const valueShelves: ValueShelf = {};

/** How many document values that differ only in primitives are kept. */
const VALUES_PER_SHELF = 4;

/** The value of each settled document. It can never change, so neither can
 * its value. */
const settledValues = new WeakMap<object, object>();

/** The value each open document was last found to stand at. The document
 * can be written again, so the value is compared before it is believed. */
const lastValues = new WeakMap<object, object>();

/** The shelf for `parts`: under each object among them, in key order. */
function shelfOf(parts: Map<string, unknown>): ValueShelf {
	let shelf = valueShelves;
	for (const part of parts.values()) {
		if (typeof part !== "object" || part === null) continue;
		shelf.under ??= new WeakMap();
		let next = shelf.under.get(part);
		if (next === undefined) {
			next = {};
			shelf.under.set(part, next);
		}
		shelf = next;
	}
	return shelf;
}

/**
 * The settled document `doc` stands at, where it stands at one that needs
 * no copying: every part it holds is settled all the way down, whether or
 * not the object that holds them is. One value answers for every object
 * that holds the same parts. Nothing for a document with a part still open,
 * or a draft: what such a document stands at is known only by copying it.
 */
function settledValueOf<T extends object>(doc: T): T | undefined {
	if (isDraft(doc)) return undefined;
	const known = settledValues.get(doc);
	if (known !== undefined) return known as T;
	const settled = isDeeplySettled(doc);
	const parts = documentParts(doc);
	if (!settled) {
		const last = lastValues.get(doc);
		if (last !== undefined && holdsParts(last, parts)) return last as T;
		for (const part of parts.values())
			if (!isDeeplySettled(part)) return undefined;
	}
	const shelf = shelfOf(parts);
	let value = shelf.values?.find((held) => holdsParts(held, parts));
	if (value === undefined) {
		value = settled ? doc : Object.freeze(Object.fromEntries(parts));
		shelf.values ??= [];
		shelf.values.push(value);
		if (shelf.values.length > VALUES_PER_SHELF) shelf.values.shift();
	}
	(settled ? settledValues : lastValues).set(doc, value);
	return value as T;
}

/** The settled copy each open document was last read as. The document can
 * be written again, so the copy is compared with it before it is believed
 * (`standsAt`). */
const lastCopies = new WeakMap<object, object>();

/** Whether `value` still holds what `copy`, made of it by `detached`, holds:
 * the same object wherever the copy shares one, which is settled and cannot
 * have changed, and otherwise the same keys over values that hold the same.
 * A draft, a `Map` and a `Set` are never read as unchanged. */
function sameAsCopied(value: unknown, copy: unknown): boolean {
	if (value === copy) return true;
	if (
		typeof value !== "object" ||
		value === null ||
		typeof copy !== "object" ||
		copy === null
	)
		return Object.is(value, copy);
	if (isDraft(value) || value instanceof Map || value instanceof Set)
		return false;
	if (Array.isArray(value)) {
		if (!Array.isArray(copy) || copy.length !== value.length) return false;
		for (let index = 0; index < value.length; index++)
			if (!sameAsCopied(value[index], copy[index])) return false;
		return true;
	}
	if (Array.isArray(copy)) return false;
	const keys = Object.keys(value);
	if (keys.length !== Object.keys(copy).length) return false;
	for (const key of keys)
		if (
			!Object.hasOwn(copy, key) ||
			!sameAsCopied(
				(value as Record<string, unknown>)[key],
				(copy as Record<string, unknown>)[key],
			)
		)
			return false;
	return true;
}

/** Whether a document that holds `parts` still stands at `copy`, the settled
 * copy last made of it. The walk reads what the document holds open and
 * stops at each settled object the copy shares. */
function standsAt(parts: Map<string, unknown>, copy: object): boolean {
	for (const key of documentKeys)
		if (!sameAsCopied(parts.get(key), (copy as Record<string, unknown>)[key]))
			return false;
	return true;
}

/**
 * `doc` as the value a remembered answer is kept for: the settled document
 * it stands at where there is one without copying (`settledValueOf`), and
 * `doc` itself otherwise.
 *
 * A derivation that remembers its answer by document reads this first and
 * keeps the answer only where the value is settled all the way down
 * (`isDeeplySettled`). A draft, or a document with a part still open, comes
 * back as it is and keeps nothing.
 */
export function documentValue<T extends object>(doc: T): T {
	if (isDraft(doc)) return doc;
	return settledValueOf(doc) ?? doc;
}

/**
 * The document `doc` stands at, settled: the value every holder of its
 * parts shares where they are all settled, and otherwise a frozen copy that
 * shares every settled part of it. Either holds the document's keys alone
 * (`documentKeys`): whatever else `doc` carries is its holder's own state.
 *
 * Every whole-app answer is derived from, and kept for, this document. It
 * cannot change, so an answer kept for it never goes stale, and within one
 * derivation each per-form, per-field or per-slot answer is derived once.
 *
 * A draft a batch has written is copied at each question, as it stands
 * then, and the copy is held by nothing but its caller: no answer is kept
 * that the next question finds. The copy costs the records the batch wrote.
 * A draft no write has reached stands at the value of the document it was
 * drawn from, and reads that document's answers.
 *
 * An open document that is no draft is read as the copy last made of it for
 * as long as it holds what that copy holds (`standsAt`). So a pass that asks
 * many questions of one open document copies it once, and walks what it
 * holds open at each question after.
 */
export function settledCopyOf(doc: BlueprintDocShape): BlueprintDoc {
	// The one place a document is given the settled type: what comes back is
	// frozen all the way down.
	return settledHolderOf(doc) as BlueprintDoc;
}

/**
 * `settledCopyOf` for a holder that is no whole document: some of a
 * document's keys (the `Pick` a narrow derivation takes), or a test's sample.
 * Its type comes back as it went in, so it gives the settled type to nothing
 * that did not have it.
 */
export function settledHolderOf<T extends object>(holder: T): T {
	const value = settledValueOf(holder);
	if (value !== undefined) return value;
	const parts = documentParts(holder);
	const open = !isDraft(holder);
	if (open) {
		const last = lastCopies.get(holder);
		if (last !== undefined && standsAt(parts, last)) return last as T;
	}
	const copy: Record<string, unknown> = {};
	for (const [key, part] of parts) copy[key] = detached(part);
	// A draft nothing has written yet, and a document whose open parts hold
	// nothing open, copy to the very parts a settled document holds: the copy
	// stands at that document's value, and so reads what it remembers.
	const settled = settledValueOf(freeze(copy, true)) ?? copy;
	if (open) lastCopies.set(holder, settled);
	return settled as T;
}
