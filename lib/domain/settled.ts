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
// result of Immer's default `produce`, which deep-freezes what it returns
// (the doc store's documents and the commit gate's candidates), and the
// reader's working documents
// (`lib/commcare/reader/expressions/index.ts::cloned`, frozen whole).
// Documents made with Immer's freezing turned off are not. Acceptance's
// document under a declaration choice (`acceptance.ts::underDeclaration`) and
// `lib/doc/platformDeclaration.ts`'s keep an open root and open copies of
// what the choice changed. The reader's candidates
// (`lib/commcare/reader/candidate.ts`) freeze only what they made: a
// candidate of a settled document is settled, one of an open document is not.
//
// Many holders keep settled parts on an object that is not settled itself:
// the doc store's state (its document's keys beside its actions and
// bookkeeping), the candidate the commit gate checks before it, a copy that
// changes one key. Such a document stands at a settled value all the same,
// one value for every holder of the same parts, and every derivation that
// remembers an answer by document reads that value first (`documentValue`).
// So an answer derived for the gate's candidate is the answer the builder's
// hooks read after the commit, and a question asked once per form or slot is
// derived once whichever of them asks.
//
// A derivation that walks the whole app never takes the scan for it: handed a
// document with a part still open, it reads `settledCopyOf` it, where each
// answer is derived once.

import { current, freeze, isDraft } from "immer";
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
 * holder keeps beside it. A key held as `undefined` is a key not held: the
 * doc store blanks a key its next document drops. */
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
 * are the same document, whatever object each is held on: the doc store's
 * state and the candidate the commit gate checked before it, a copy made to
 * narrow a type, a document beside its holder's bookkeeping. They share one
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

/**
 * `doc` as the value a remembered answer is kept for: the settled document
 * it stands at where there is one without copying (`settledValueOf`), and
 * `doc` itself otherwise.
 *
 * Every derivation that remembers its answer by document reads this first,
 * so the answer is derived from, and kept for, a document nothing can
 * write. A document with a part still open, and a draft outside a hold,
 * come back as they are and get no remembered answer.
 */
export function documentValue<T extends object>(doc: T): T {
	if (isDraft(doc)) return heldReads.has(doc) ? settledCopyOf(doc) : doc;
	return settledValueOf(doc) ?? doc;
}

/**
 * The document `doc` stands at, settled: the value every holder of its
 * parts shares where they are all settled, and otherwise a frozen copy that
 * shares every settled part of it. Either holds the document's keys alone
 * (`documentKeys`): whatever else `doc` carries is its holder's own state.
 *
 * A derivation that walks the whole app asks its remembered questions once
 * per form, field or slot. Asked of a document that can still be written (a
 * draft inside a mutation batch, a document frozen only in part) none of
 * them is remembered, so the walk costs the square of the app's size; asked
 * of this copy each is derived once. The copy costs what the document holds
 * open: for a draft of a settled document, the records the batch wrote.
 *
 * It is the document at the moment of the call, its reference index
 * included. A later write to `doc` does not reach it, so each call of a
 * document that can still be written makes a new copy, with nothing yet
 * remembered for it, and a caller that asks once per mutation of a long
 * batch pays the batch's whole writes each time. Two kinds of document need
 * no new copy: one whose parts are all settled, which stands at the value
 * every holder of those parts shares (`settledValueOf`), and a draft while
 * its reads are held (`withHeldDraftReads`).
 */
export function settledCopyOf<T extends object>(doc: T): T {
	const value = settledValueOf(doc);
	if (value !== undefined) return value;
	const draft = isDraft(doc);
	const held = draft ? heldReads.get(doc) : undefined;
	if (held !== undefined) return held as T;
	const copy: Record<string, unknown> = {};
	for (const [key, part] of documentParts(doc)) copy[key] = detached(part);
	const settled = freeze(copy, true) as T;
	if (draft && heldReads.has(doc)) heldReads.set(doc, settled);
	return settled;
}

/** The drafts whose reads are held, each with its copy once one is made. */
const heldReads = new WeakMap<object, object | undefined>();

/**
 * Runs `work`, one derivation that walks the whole app over `draft` and
 * writes nothing to it: every settled copy asked of the draft meanwhile is
 * one copy, and it is the value every remembered answer is kept for
 * (`documentValue`). Outside it each `settledCopyOf(draft)` is a new copy,
 * because nothing says whether the draft was written since the last one.
 */
export function withHeldDraftReads<T>(draft: object, work: () => T): T {
	if (!isDraft(draft) || heldReads.has(draft)) return work();
	heldReads.set(draft, undefined);
	try {
		return work();
	} finally {
		heldReads.delete(draft);
	}
}
