// lib/domain/answers.ts
//
// The one table of answers derived from a document.
//
// An answer is what a derivation works out from a document or a part of one:
// which menu lists a form, a form's structure, the types inference gives every
// expression. A derivation is a pure function of its subjects (the document,
// or the parts it reads) and of the key parts its caller spells (a form's
// uuid, an option). The constructors here turn a derivation into a function
// that asks this table first, so each answer is derived once per subject and
// key and every later ask is a lookup.
//
// When an answer is kept. Only when every subject is settled all the way down
// (`settled.ts::isDeeplySettled`): frozen, no Immer draft, no `Map` or `Set`
// anywhere in it. Such a subject can never change, so neither can its answer.
// A draft, an open document, or a document frozen at its root around a part
// still open is derived for and keeps nothing: the asker gets the right answer
// for the subject as it stands, and the next ask derives again. The derivation
// receives exactly the object it was asked with. A part answer is kept for the
// part, so every document that holds the same part object shares it, and an
// unchanged part carries its answer to the next version of the document.
//
// An open subject that is a value. Some subjects are never frozen and never
// written either: an expression tree the parser has just made, a form's
// structure made for one inference pass. A walk over one asks about the same
// node many times, so a derivation may say its open subjects are such values
// (`heldWhileDeriving`): an answer for one, asked for inside another
// derivation, is then held until the outermost derivation ends and let go,
// unfrozen and never given out. The walk works each node out once, as it does
// for a settled tree, and keeps nothing past its own end. It is the
// derivation's author who vouches that nothing writes the subject while a
// derivation runs. That is false of a document a derivation is writing
// through an Immer recipe of its own, so nothing is ever held for a draft.
//
// A kept answer cannot be written. It is shared by every asker, so the table
// freezes it all the way down before keeping it, with Immer's `freeze`: a
// plain object or array is frozen; a `Map` or `Set` is frozen and its own
// `set`, `add`, `delete` and `clear` throw ("This object has been frozen and
// should not be mutated"; `Map.prototype.set.call` still reaches past it, as
// past any frozen `Map`), and its values are frozen while its keys are left
// as they are; a class instance, a function, a `Date` and anything else Immer
// cannot draft is left as it is, holding whatever it holds. Immer stops at an
// object already frozen; this table does not, so a frozen object around an
// open one has the open one frozen too, and it stops instead at what it knows
// can never change (a value settled all the way down, or another kept
// answer). Immer guards a frozen `Map` and `Set` through methods of their own,
// so one frozen with `Object.freeze` alone, whose entries can still be
// written, is refused. A derivation therefore returns only objects it made or
// objects already settled (document parts, other kept answers), never an open
// object someone else owns: that object would be frozen under its owner. An
// object the answer must refer to but does not own is a key part instead. The
// types follow as far as containers go (`Frozen`): a `Map`, `Set` or array a
// derivation returns comes back read-only, and an object's own properties are
// read-only as the derivation's declared type says. The type stops at objects
// because a mapped read-only type drops the settled document's mark and turns
// every document part an answer holds into a type no function that takes the
// part accepts.
//
// Where answers are kept. Each constructor owns one root in this module's
// store, and below it one level per subject and key part: primitives (strings,
// numbers, booleans, `undefined`, `null`) by value in a `Map`, objects by
// identity in a `WeakMap`. An object key part is one the caller vouches never
// changes for as long as it serves as a key (a lookup naming, a validation
// context), and a function is never one. Every level hangs from an object, so
// an answer goes when its subject goes, or when any object key part does,
// whatever outlives it; a view of primitives alone (`partsAnswer`) has no
// level and is derived for each time, since nothing would ever let it go. A
// sequence of parts (`partSequenceAnswer`, a form's slice) takes objects
// alone, `ABSENT_PART` where a part is absent, so each of its levels hangs
// from the part above it and goes once any part on its way does.
//
// A lookup costs one `WeakMap` read for the subject and one `Map` or
// `WeakMap` read per key part. No key is built: `keyOf` returns one part or a
// short tuple, read part by part, and an answer with no key reads no key at
// all. A hit does not ask whether the subject is settled: a kept answer exists
// only for a subject that was settled when it was kept, and settled is for
// ever. A miss asks once, then derives.
//
// Re-entry. While an answer is being derived, a second ask for the same
// answer (same constructor, same subjects, same key) would loop for ever. By
// default the table throws an error that names the answer. A derivation that
// legitimately asks for itself gives an `onReentry` value: the re-entrant
// asker receives it, and every derivation still in progress between that ask
// and the answer it re-entered may now hold the stand-in, so each finishes
// without being kept. The re-entered answer itself is kept when it finishes,
// since its derivation is the one the stand-in stood for. A derivation that
// throws leaves nothing behind; the next ask derives again.
//
// One exception to freezing: `documentWorkspace`, for the few objects that
// cannot be frozen. Its doc comment names each and says why.

import { freeze, isDraft, isDraftable } from "immer";
import type { BlueprintDoc } from "./blueprint";
import { isDeeplySettled } from "./settled";

/** A key part held by value. */
export type KeyPrimitive =
	| string
	| number
	| boolean
	| bigint
	| null
	| undefined;

/**
 * A key part held by identity: an object the caller vouches never changes
 * while it serves as a key. A function is never one (it has `call`): key by
 * what the function is a function of instead.
 */
export type IdentityKey = object & { readonly call?: never };

/** One part of an answer's key. */
export type KeyPart = KeyPrimitive | IdentityKey;

/**
 * What `keyOf` returns: one key part, or a short tuple of them read part by
 * part. An array returned is always read as a tuple; to key by an array's
 * identity, put it inside one.
 */
export type AnswerKey = KeyPart | readonly KeyPart[];

/**
 * The arguments an answer takes beside its subject: at most four. The table
 * passes them through one by one, so an ask builds no array for them.
 */
export type AnswerArgs = [unknown?, unknown?, unknown?, unknown?];

/**
 * A kept answer as its asker sees it: a `Map`, `Set` or array read-only, and
 * the same for every `Map` value, `Set` member and array element that is one
 * itself. An object's own properties are what the derivation declares; the
 * table freezes them all the same.
 */
export type Frozen<T> =
	T extends ReadonlyMap<infer K, infer V>
		? ReadonlyMap<K, Frozen<V>>
		: T extends ReadonlySet<infer V>
			? ReadonlySet<Frozen<V>>
			: T extends readonly unknown[]
				? { readonly [I in keyof T]: Frozen<T[I]> }
				: T;

/** What a derivation may give an ask that re-enters it while it runs. */
export interface AnswerOptions<S, A extends AnswerArgs, T> {
	/**
	 * The stand-in an ask for this same answer receives while the answer is
	 * being derived. Without it such an ask throws. Nothing derived while a
	 * stand-in stood is kept, except the answer it stood for.
	 */
	readonly onReentry?: (subject: S, ...args: A) => T;
	/**
	 * Says an open subject of this answer is a value nothing writes while a
	 * derivation runs, so an answer for one, asked for inside another
	 * derivation, is held until the outermost derivation ends. Never for an
	 * Immer draft.
	 */
	readonly heldWhileDeriving?: true;
}

/**
 * The parts a `partsAnswer` derivation reads, named as the keys of the view
 * it takes, every one of them: `{ forms: true, fields: true }`.
 */
export type PartsOf<V> = { readonly [P in keyof V]-?: true };

/** Nothing is kept here yet. Private, so no derivation can return it. */
const NOTHING: unique symbol = Symbol("no answer kept");

const IDLE = 0;
const DERIVING = 1;
/** Deriving while a re-entrant stand-in stood: finishes without being kept. */
const TAINTED = 2;

/**
 * One step of the store: the answers reached by one more part. Every level
 * has the same four properties from birth, so every read of one takes the
 * same path.
 */
interface Level {
	primitives: Map<unknown, Level> | undefined;
	objects: WeakMap<object, Level> | undefined;
	/** The kept answer, `NOTHING` when none is. `undefined` is an answer. */
	value: unknown;
	state: typeof IDLE | typeof DERIVING | typeof TAINTED;
}

function level(): Level {
	return {
		primitives: undefined,
		objects: undefined,
		value: NOTHING,
		state: IDLE,
	};
}

/** The level under `from` for `part`, made where there is none yet. */
function step(from: Level, part: unknown): Level {
	if (isObject(part)) {
		let objects = from.objects;
		if (objects === undefined) {
			objects = new WeakMap();
			from.objects = objects;
		}
		let next = objects.get(part);
		if (next === undefined) {
			next = level();
			objects.set(part, next);
		}
		return next;
	}
	let primitives = from.primitives;
	if (primitives === undefined) {
		primitives = new Map();
		from.primitives = primitives;
	}
	let next = primitives.get(part);
	if (next === undefined) {
		next = level();
		primitives.set(part, next);
	}
	return next;
}

function isTuple(key: AnswerKey): key is readonly KeyPart[] {
	return Array.isArray(key);
}

/** The level `key` reaches from `from`, part by part. */
function keyStep(from: Level, key: AnswerKey): Level {
	if (!isTuple(key)) return step(from, key);
	let at = from;
	for (const part of key) at = step(at, part);
	return at;
}

/** A function of a subject and up to four arguments, taken one by one. */
type Spread<R> = (
	subject?: unknown,
	a?: unknown,
	b?: unknown,
	c?: unknown,
	d?: unknown,
) => R;

/**
 * `f` as the table calls it: with exactly the subject and arguments its asker
 * passed, one by one. Every function its constructor accepts takes no more
 * than those, so reading it as taking `unknown` at each place is a reading of
 * the asker's own values.
 */
function spread<R>(f: (...args: never) => R): Spread<R> {
	return f as Spread<R>;
}

/** One constructor's answers: its own root in the store and how to fill it. */
interface Slot {
	readonly name: string;
	readonly root: Level;
	readonly derive: Spread<unknown>;
	readonly onReentry: Spread<unknown> | undefined;
	/** False for a `documentWorkspace` alone. */
	readonly freezes: boolean;
	/** Whether an answer for an open subject is held while deriving. */
	readonly holds: boolean;
}

function slot(
	name: string,
	derive: (...args: never) => unknown,
	options: {
		readonly onReentry?: (...args: never) => unknown;
		readonly heldWhileDeriving?: true;
	},
	freezes = true,
): Slot {
	return {
		name,
		root: level(),
		derive: spread(derive),
		onReentry:
			options.onReentry === undefined ? undefined : spread(options.onReentry),
		freezes,
		holds: options.heldWhileDeriving === true,
	};
}

/** Every root value of a kept answer that is an object: `answerOver`'s
 * subjects. */
const givenOut = new WeakSet<object>();

/** Finish a freshly built value owned by the caller, such as the lookup
 * catalog a reader supplies to every slot. Check and freeze it once, so
 * answers that contain it do not walk the whole catalog again. Never pass
 * borrowed state: this freezes the value and its contents in place. */
export function ownedSnapshot<T extends object>(
	name: string,
	value: T,
): Frozen<T> {
	freezeAnswer(name, value, new Set());
	givenOut.add(value);
	return value as Frozen<T>;
}

/** The levels being derived, innermost last. */
const deriving: Level[] = [];

/** The levels that hold an answer for an open subject until the outermost
 * derivation ends (`heldWhileDeriving`). */
const heldForNow: Level[] = [];

/**
 * Derive the answer at `at`, which holds none, and keep it if `keep` (every
 * subject settled) and nothing re-entered while it ran. An answer not kept
 * that was asked for inside another derivation is held until the outermost
 * one ends, where its derivation says its open subjects are values
 * (`heldWhileDeriving`).
 */
function settle(
	owner: Slot,
	at: Level,
	keep: boolean,
	subject: unknown,
	a?: unknown,
	b?: unknown,
	c?: unknown,
	d?: unknown,
): unknown {
	if (at.state !== IDLE) return reenter(owner, at, subject, a, b, c, d);
	const depth = deriving.length;
	deriving.push(at);
	at.state = DERIVING;
	try {
		const value = owner.derive(subject, a, b, c, d);
		if (at.state === DERIVING) {
			if (keep) {
				if (owner.freezes && isObject(value)) ownedSnapshot(owner.name, value);
				at.value = value;
			} else if (depth > 0 && owner.holds && !isDraft(subject)) {
				at.value = value;
				heldForNow.push(at);
			}
		}
		return value;
	} finally {
		deriving.length = depth;
		at.state = IDLE;
		if (depth === 0 && heldForNow.length > 0) {
			for (const held of heldForNow) held.value = NOTHING;
			heldForNow.length = 0;
		}
	}
}

function reenter(
	owner: Slot,
	at: Level,
	subject: unknown,
	a?: unknown,
	b?: unknown,
	c?: unknown,
	d?: unknown,
): unknown {
	if (owner.onReentry === undefined)
		throw new Error(
			`"${owner.name}" was asked for again while it was still being worked out for the same subject and key, so answering would loop for ever. Look at what its derivation asks for while it runs; if it means to read its own answer, give "${owner.name}" an onReentry value for such an ask to receive.`,
		);
	for (
		let index = deriving.lastIndexOf(at) + 1;
		index < deriving.length;
		index++
	)
		deriving[index].state = TAINTED;
	return owner.onReentry(subject, a, b, c, d);
}

/**
 * Freeze `value` all the way down, as Immer's `freeze` does, except that a
 * frozen object is looked into too, and what is settled all the way down or
 * already a kept answer is not. `seen` holds what this freeze has reached, so
 * an answer that refers to itself is walked once.
 */
function freezeAnswer(name: string, value: unknown, seen: Set<object>): void {
	if (typeof value !== "object" || value === null) return;
	if (seen.has(value) || givenOut.has(value)) return;
	seen.add(value);
	if (isDraft(value))
		throw new Error(
			`"${name}" returned an Immer draft inside its answer. A kept answer is frozen and shared with every asker, and a draft is still being written. Return the settled copy of what the draft holds (settledCopyOf, or Immer's current) instead.`,
		);
	if (!isDraftable(value)) return;
	const collection = value instanceof Map || value instanceof Set;
	if (!Object.isFrozen(value)) freeze(value, false);
	else if (collection) {
		if (!Object.hasOwn(value, value instanceof Map ? "set" : "add"))
			throw new Error(
				`"${name}" returned a ${value instanceof Map ? "Map" : "Set"} frozen with Object.freeze, which leaves its entries writable. A kept answer refuses every write: return it unfrozen and the table freezes it with Immer, which refuses set, add, delete and clear.`,
			);
	} else if (isDeeplySettled(value)) return;
	const children = collection ? value.values() : Object.values(value);
	for (const child of children) freezeAnswer(name, child, seen);
}

/**
 * One answer per document: `derive(doc)`, kept for `doc` where it is settled
 * all the way down.
 */
export function documentAnswer<T>(
	name: string,
	derive: (doc: BlueprintDoc) => T,
	options: AnswerOptions<BlueprintDoc, [], T> = {},
): (doc: BlueprintDoc) => Frozen<T> {
	const owner = slot(name, derive, options);
	const ask = (doc: BlueprintDoc): Frozen<T> => {
		const at = step(owner.root, doc);
		if (at.value !== NOTHING) return at.value as Frozen<T>;
		return settle(owner, at, isDeeplySettled(doc), doc) as Frozen<T>;
	};
	documentAnswers.set(ask, owner);
	return ask;
}

/** Each `documentAnswer`'s own answers, found by the function it returned. */
const documentAnswers = new WeakMap<object, Slot>();

/**
 * Lets the answer kept for `from` stand as the answer of `to`, without
 * deriving it for `to`. The caller vouches that the derivation would give
 * `to` this very answer: it knows what differs between the two documents and
 * has shown the derivation reads none of it. That proof is the caller's, so a
 * call of this is a claim to read with care, and the only place one
 * document's answer is written under another. `answer` is a function
 * `documentAnswer` returned.
 *
 * Nothing is carried, and `false` comes back, where `to` already has its
 * answer or is being derived, where `to` is not settled all the way down, or
 * where `from`'s answer is not kept.
 */
export function carryAnswer(
	answer: (doc: BlueprintDoc) => unknown,
	from: BlueprintDoc,
	to: BlueprintDoc,
): boolean {
	const owner = documentAnswers.get(answer);
	if (owner === undefined)
		throw new Error(
			"An answer was to be carried from one document to another, but the function given is not one documentAnswer returned. Only an answer kept per document, with no key, can be carried.",
		);
	const target = step(owner.root, to);
	if (target.value !== NOTHING || target.state !== IDLE) return false;
	if (!isDeeplySettled(to)) return false;
	answer(from);
	const source = step(owner.root, from);
	if (source.value === NOTHING || heldForNow.includes(source)) return false;
	target.value = source.value;
	return true;
}

/**
 * One answer per document and key. `keyOf` receives the arguments beside the
 * document and spells every one the answer depends on.
 */
export function documentAnswerBy<A extends AnswerArgs, T>(
	name: string,
	keyOf: (...args: A) => AnswerKey,
	derive: (doc: BlueprintDoc, ...args: A) => T,
	options: AnswerOptions<BlueprintDoc, A, T> = {},
): (doc: BlueprintDoc, ...args: A) => Frozen<T> {
	const owner = slot(name, derive, options);
	const key = spread(keyOf);
	return (
		doc: BlueprintDoc,
		a?: unknown,
		b?: unknown,
		c?: unknown,
		d?: unknown,
	) => {
		const at = keyStep(step(owner.root, doc), key(a, b, c, d));
		if (at.value !== NOTHING) return at.value as Frozen<T>;
		return settle(
			owner,
			at,
			isDeeplySettled(doc),
			doc,
			a,
			b,
			c,
			d,
		) as Frozen<T>;
	};
}

/**
 * One answer per part of a document (a form, a module, the `modules` record,
 * a case list config, an expression tree, `fieldOrder`), kept for the part,
 * so every document that holds the same part shares it.
 */
export function partAnswer<P extends object, T>(
	name: string,
	derive: (part: P) => T,
	options: AnswerOptions<P, [], T> = {},
): (part: P) => Frozen<T> {
	const owner = slot(name, derive, options);
	return (part) => {
		const at = step(owner.root, part);
		if (at.value !== NOTHING) return at.value as Frozen<T>;
		return settle(owner, at, isDeeplySettled(part), part) as Frozen<T>;
	};
}

/** One answer per part of a document and key. */
export function partAnswerBy<P extends object, A extends AnswerArgs, T>(
	name: string,
	keyOf: (...args: A) => AnswerKey,
	derive: (part: P, ...args: A) => T,
	options: AnswerOptions<P, A, T> = {},
): (part: P, ...args: A) => Frozen<T> {
	const owner = slot(name, derive, options);
	const key = spread(keyOf);
	return (part: P, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => {
		const at = keyStep(step(owner.root, part), key(a, b, c, d));
		if (at.value !== NOTHING) return at.value as Frozen<T>;
		return settle(
			owner,
			at,
			isDeeplySettled(part),
			part,
			a,
			b,
			c,
			d,
		) as Frozen<T>;
	};
}

function isObject(part: unknown): part is object {
	return (
		(typeof part === "object" && part !== null) || typeof part === "function"
	);
}

/**
 * The level `view`'s parts reach: under the first part that is an object,
 * every part in the order `keys` names them. So each level hangs from an
 * object and goes when that object does, wherever a primitive part stands
 * among the keys. Nothing for a view of primitives alone: no part's end would
 * ever let a level for it go, so it has none.
 */
function partsStep<V>(
	root: Level,
	keys: readonly (keyof V)[],
	view: V,
): Level | undefined {
	let at: Level | undefined;
	for (const key of keys) {
		const part = view[key];
		if (isObject(part)) {
			at = step(root, part);
			break;
		}
	}
	if (at === undefined) return undefined;
	for (const key of keys) at = step(at, view[key]);
	return at;
}

/** Whether `view`'s answer can be kept: every part is settled all the way
 * down. */
function partsSettled<V>(keys: readonly (keyof V)[], view: V): boolean {
	for (const key of keys) if (!isDeeplySettled(view[key])) return false;
	return true;
}

/**
 * One answer per several parts of a document, read as subjects off whatever
 * holds them: the document itself, or a view of some of its keys made fresh
 * for the call. Each part named in `parts` is a subject (a part that is a
 * primitive is held as a key part), so the holder's own identity does not
 * matter, and the answer is kept only where every part is settled. `parts`
 * names every key of the view `derive` takes, and `derive` reads no other. A
 * view whose parts are all primitives is derived for each time.
 */
export function partsAnswer<V extends object, T>(
	name: string,
	parts: PartsOf<NoInfer<V>>,
	derive: (view: V) => T,
	options: AnswerOptions<V, [], T> = {},
): (view: V) => Frozen<T> {
	const owner = slot(name, derive, options);
	const keys = Object.keys(parts) as (keyof V)[];
	return (view) => {
		const at = partsStep(owner.root, keys, view);
		if (at === undefined) return owner.derive(view) as Frozen<T>;
		if (at.value !== NOTHING) return at.value as Frozen<T>;
		return settle(owner, at, partsSettled(keys, view), view) as Frozen<T>;
	};
}

/** One answer per several parts of a document and key. */
export function partsAnswerBy<V extends object, A extends AnswerArgs, T>(
	name: string,
	parts: PartsOf<NoInfer<V>>,
	keyOf: (...args: A) => AnswerKey,
	derive: (view: V, ...args: A) => T,
	options: AnswerOptions<V, A, T> = {},
): (view: V, ...args: A) => Frozen<T> {
	const owner = slot(name, derive, options);
	const keys = Object.keys(parts) as (keyof V)[];
	const key = spread(keyOf);
	return (view: V, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => {
		const under = partsStep(owner.root, keys, view);
		if (under === undefined) return owner.derive(view, a, b, c, d) as Frozen<T>;
		const at = keyStep(under, key(a, b, c, d));
		if (at.value !== NOTHING) return at.value as Frozen<T>;
		return settle(
			owner,
			at,
			partsSettled(keys, view),
			view,
			a,
			b,
			c,
			d,
		) as Frozen<T>;
	};
}

/**
 * The part a sequence holds where a part is absent: a uuid a form's order
 * names with no field record, a field with no order entry. Frozen, holds
 * nothing, and lives as long as this module, so it is settled for ever and
 * keys nothing on its own.
 */
export const ABSENT_PART: IdentityKey = Object.freeze(Object.create(null));

/**
 * One answer per sequence of parts of a document, of any length, each part
 * taken by identity (`ABSENT_PART` where one is absent): a form's own
 * content, part by part (`formSlice.ts`). The answer is kept only where every
 * part is settled all the way down, and every document whose parts are the
 * very same objects, in the same order, shares it. `derive` reads the parts
 * it is given and nothing else; it receives the asker's array, which it never
 * returns.
 *
 * A part is an object, never a primitive: so every level below the root
 * hangs from an object. The level for the parts `[0..k]` is held only by the
 * `WeakMap` of the level for `[0..k-1]`, keyed by part `k`, and a `WeakMap`
 * holds a value only while its key lives; so the level is reachable only
 * while every one of parts `0` to `k` lives, and once any of them goes, the
 * level and everything below it goes too. `ABSENT_PART` never goes, so a
 * level under it lives as long as the level above it, and no longer. A
 * sequence with no parts, or whose first part is `ABSENT_PART`, would hang
 * from the root for ever, so it is derived for at each ask and keeps nothing.
 */
export function partSequenceAnswer<T>(
	name: string,
	derive: (parts: readonly IdentityKey[]) => T,
	options: AnswerOptions<readonly IdentityKey[], [], T> = {},
): (parts: readonly IdentityKey[]) => Frozen<T> {
	const owner = slot(name, derive, options);
	return (parts) => {
		if (parts.length === 0 || parts[0] === ABSENT_PART)
			return owner.derive(parts) as Frozen<T>;
		let at = owner.root;
		for (const part of parts) at = step(at, part);
		if (at.value !== NOTHING) return at.value as Frozen<T>;
		return settle(owner, at, sequenceSettled(parts), parts) as Frozen<T>;
	};
}

/** Whether every part of a sequence is settled all the way down. */
function sequenceSettled(parts: readonly IdentityKey[]): boolean {
	for (const part of parts) if (!isDeeplySettled(part)) return false;
	return true;
}

/**
 * One answer per answer this table gave out (a form's structure, a plan).
 * Kept only where the subject is the very value a kept answer returned: an
 * object nested inside one, or any other object, is derived for each time.
 */
export function answerOver<S extends object, T>(
	name: string,
	derive: (answer: S) => T,
	options: AnswerOptions<S, [], T> = {},
): (answer: S) => Frozen<T> {
	const owner = slot(name, derive, options);
	return (answer) => {
		const at = step(owner.root, answer);
		if (at.value !== NOTHING) return at.value as Frozen<T>;
		return settle(owner, at, givenOut.has(answer), answer) as Frozen<T>;
	};
}

/** One answer per answer this table gave out and key. */
export function answerOverBy<S extends object, A extends AnswerArgs, T>(
	name: string,
	keyOf: (...args: A) => AnswerKey,
	derive: (answer: S, ...args: A) => T,
	options: AnswerOptions<S, A, T> = {},
): (answer: S, ...args: A) => Frozen<T> {
	const owner = slot(name, derive, options);
	const key = spread(keyOf);
	return (answer: S, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => {
		const at = keyStep(step(owner.root, answer), key(a, b, c, d));
		if (at.value !== NOTHING) return at.value as Frozen<T>;
		return settle(
			owner,
			at,
			givenOut.has(answer),
			answer,
			a,
			b,
			c,
			d,
		) as Frozen<T>;
	};
}

/**
 * A workspace kept per document and key: an object that cannot be frozen, so
 * it is no answer. It is kept, unfrozen, for a settled document, and it is
 * never an `answerOver` subject. Re-entry throws. It serves exactly these,
 * each until it is replaced by answers of its own:
 *
 * - the form link projection context (`lib/commcare/formLinkProjection.ts::
 *   formLinkProjectionContext`), one per document and every option it depends
 *   on, which fills its maps of entry datums and searches as it is asked;
 * - a form's plan of generated nodes (`lib/commcare/xform/generatedNodes.ts::
 *   planGeneratedNodes`), one per document and form, which takes a clock
 *   node's name the first time the emitter asks for it and records it among
 *   the plan's nodes.
 *
 * Each caller asks for the one kept object instead of making its own.
 * `whenOpen` says what an ask with a document still open gets: "fresh", a
 * new workspace at each ask, right where the workspace only saves work (the
 * contexts); "refuse", an error, where its askers read what each other left
 * in it (the plan, whose recorded nodes one asker allocates and another
 * lists), so a new one at each ask would be a wrong answer.
 */
export function documentWorkspace<A extends AnswerArgs, W extends object>(
	name: string,
	keyOf: (...args: A) => AnswerKey,
	make: (doc: BlueprintDoc, ...args: A) => W,
	whenOpen: "fresh" | "refuse",
): (doc: BlueprintDoc, ...args: A) => W {
	const owner = slot(name, make, {}, false);
	const key = spread(keyOf);
	return (
		doc: BlueprintDoc,
		a?: unknown,
		b?: unknown,
		c?: unknown,
		d?: unknown,
	) => {
		const at = keyStep(step(owner.root, doc), key(a, b, c, d));
		if (at.value !== NOTHING) return at.value as W;
		const keep = isDeeplySettled(doc);
		if (!keep && whenOpen === "refuse")
			throw new Error(
				`"${name}" was asked for a document that can still be written. Its askers share what it holds, so there is one only for a settled document, and a new one at each ask would give each asker a different answer. Settle the document first (settledCopyOf) and ask with that.`,
			);
		return settle(owner, at, keep, doc, a, b, c, d) as W;
	};
}
