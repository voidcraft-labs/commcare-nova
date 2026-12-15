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
// document under a declaration choice (`acceptance.ts`, `gather.ts::docUnder`)
// and `lib/doc/platformDeclaration.ts`'s keep an open root and open copies of
// what the choice changed, so a question about the whole document always
// takes the scan, while a part shared unchanged with a settled document keeps
// that part's remembered answer. The reader's candidates
// (`lib/commcare/reader/candidate.ts`) freeze only what they made: a
// candidate of a settled document is settled, one of an open document is not.
//
// A derivation that walks the whole app never takes the scan for it: handed a
// document that can still be written, it reads `settledCopyOf` it, where each
// answer is derived once.

import { current, freeze, isDraft } from "immer";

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

/** Document data is JSON: a function, a `Map` or a `Set` on the object a
 * document is drafted on is its holder's own state (the doc store keeps its
 * actions and bookkeeping there). */
function isDocumentData(value: unknown): boolean {
	return (
		typeof value !== "function" &&
		!(value instanceof Map) &&
		!(value instanceof Set)
	);
}

/**
 * The document `doc` stands at, settled: `doc` itself where it is settled,
 * and otherwise a frozen copy that shares every settled part of it.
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
 * batch pays the batch's whole writes each time. Two kinds of document get
 * one copy for many calls: a frozen object around settled parts (the doc
 * store's document beside its bookkeeping), which can never differ from its
 * copy, and a draft while its reads are held (`withHeldDraftReads`).
 */
export function settledCopyOf<T extends object>(doc: T): T {
	if (isDeeplySettled(doc)) return doc;
	const draft = isDraft(doc);
	const known = draft ? heldReads.get(doc) : stableCopies.get(doc);
	if (known !== undefined) return known as T;
	const copy: Record<string, unknown> = {};
	// Whether the copy can never differ from `doc`: nothing can be written to
	// a frozen object whose every part is settled all the way down.
	let stable = !draft && Object.isFrozen(doc);
	for (const key of Object.keys(doc)) {
		const held = Object.getOwnPropertyDescriptor(doc, key)?.value;
		if (!isDocumentData(held)) continue;
		const part = detached(held);
		stable &&= part === held;
		copy[key] = part;
	}
	const settled = freeze(copy, true) as T;
	if (draft) {
		if (heldReads.has(doc)) heldReads.set(doc, settled);
	} else if (stable) stableCopies.set(doc, settled);
	return settled;
}

/** The copy of each document no write can reach: frozen itself, its parts
 * settled, and open only in what it holds beside the document. */
const stableCopies = new WeakMap<object, object>();

/** The drafts whose reads are held, each with its copy once one is made. */
const heldReads = new WeakMap<object, object | undefined>();

/**
 * Runs `work`, one derivation that walks the whole app over `draft` and
 * writes nothing to it: every settled copy asked of the draft meanwhile is
 * one copy. Outside it each `settledCopyOf(draft)` is a new copy, because
 * nothing says whether the draft was written since the last one.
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

/**
 * The settled copy of `doc` where it is a draft whose reads are held, and
 * nothing otherwise: for a question asked once per form or slot, which a
 * held walk asks many times and anything else asks too rarely to be worth a
 * copy.
 */
export function heldCopyOf<T extends object>(doc: T): T | undefined {
	return isDraft(doc) && heldReads.has(doc) ? settledCopyOf(doc) : undefined;
}
