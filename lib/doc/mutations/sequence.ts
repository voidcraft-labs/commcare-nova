/**
 * The one sequence primitive every collection shares.
 *
 * Sequence is array position, so every add and every move is the same
 * operation: put this uuid after that one. There is no key to mint, no interval
 * to widen, and no tie to break — which is why this is the whole of it.
 *
 * `spliceAfter` is TOTAL and IDEMPOTENT, and both properties are load-bearing
 * because reducers replay:
 *
 *   - It removes the uuid before re-inserting, so applying the same move twice
 *     lands the same sequence rather than duplicating the entry.
 *   - An `after` naming something absent leaves the sequence unchanged rather
 *     than translating the authored placement into append. Live admission
 *     rejects the missing anchor before reduction; replay remains total.
 *
 * `null` means first, `undefined` means append. They are distinct on purpose: a
 * command that says "put this at the top" and one that says "put this wherever
 * it goes" are different intents, and collapsing them would silently move new
 * entities to the top of every collection.
 */
export function spliceAfter<Id extends string>(
	sequence: readonly Id[] | undefined,
	uuid: Id,
	after: Id | null | undefined,
): Id[] {
	const without = (sequence ?? []).filter((entry) => entry !== uuid);
	if (after === null) return [uuid, ...without];
	if (after === undefined) return [...without, uuid];
	const at = without.indexOf(after);
	if (at < 0) return [...(sequence ?? [])];
	return [...without.slice(0, at + 1), uuid, ...without.slice(at + 1)];
}

/**
 * `spliceAfter` for a collection whose ENTRIES are the sequence.
 *
 * `columns` has a separate array of uuids per screen, but `options` and
 * `searchInputs` are their own order — the objects sit in the array in the
 * order they display. Same operation, same totality and idempotence, one
 * element type down.
 *
 * Every final entry has identity. Missing UUIDs are rejected at the domain
 * boundary rather than skipped or repaired by this reducer helper.
 */
export function spliceEntryAfter<T extends { readonly uuid: string }>(
	entries: readonly T[],
	entry: T,
	after: string | null | undefined,
): T[] {
	const without = entries.filter((held) => held.uuid !== entry.uuid);
	if (after === null) return [entry, ...without];
	if (after === undefined) return [...without, entry];
	const at = without.findIndex((held) => held.uuid === after);
	if (at < 0) return [...entries];
	return [...without.slice(0, at + 1), entry, ...without.slice(at + 1)];
}

/**
 * The uuid a given entry currently follows — `null` when it is first, and
 * `undefined` when the sequence does not hold it at all.
 *
 * This is what makes a move's inverse trivial: undoing "put X after Y" is
 * "put X after whatever it followed before", read off the document the move was
 * about to be applied to.
 */
export function predecessorOf<Id extends string>(
	sequence: readonly Id[] | undefined,
	uuid: Id,
): Id | null | undefined {
	const at = (sequence ?? []).indexOf(uuid);
	if (at < 0) return undefined;
	if (at === 0) return null;
	return (sequence as readonly Id[])[at - 1];
}

/**
 * The anchor for landing something at a DISPLAY INDEX in a sequence it is not
 * yet part of — `null` for the top, the sibling at `index - 1` otherwise, and
 * `undefined` (append) when the index is absent or past the end.
 *
 * This is the batch-building layer's translator: the SA and MCP speak display
 * indexes ("add this module second"), while a mutation carries an anchor so it
 * survives a peer's concurrent insert. Resolving here, once, against the live
 * document is what keeps an index out of the durable event.
 */
export function anchorForIndex<Id extends string>(
	sequence: readonly Id[],
	index: number | undefined,
): Id | null | undefined {
	if (index === undefined || index >= sequence.length) return undefined;
	if (index <= 0) return null;
	return sequence[index - 1];
}

/** Drop an entry from a sequence, preserving the order of everything else. */
export function withoutEntry<Id extends string>(
	sequence: readonly Id[] | undefined,
	uuid: Id,
): Id[] {
	return (sequence ?? []).filter((entry) => entry !== uuid);
}

/** One entity's landing: where it goes, and what it follows when it gets there. */
export interface SequenceMove<Id extends string> {
	readonly uuid: Id;
	readonly after: Id | null;
}

/** A run of moves on one screen. Keep each member's neighbors for the
 * duration of the run so each move relinks only its two ends. As in
 * spliceAfter, a stale or self anchor leaves the member where it was. */
export function moveMembers<Id extends string>(
	sequence: readonly Id[],
	moves: readonly SequenceMove<Id>[],
): Id[] {
	const left = new Map<Id, Id | null>();
	const right = new Map<Id | null, Id | undefined>();
	let previous: Id | null = null;
	for (const id of sequence) {
		left.set(id, previous);
		right.set(previous, id);
		previous = id;
	}
	// Keep the single-command behavior even on malformed prior state.
	if (
		left.size !== sequence.length ||
		moves.some((move) => move.after === undefined)
	)
		return moves.reduce(
			(order, move) => spliceAfter(order, move.uuid, move.after),
			[...sequence],
		);
	for (const { uuid, after } of moves) {
		if (after === uuid || (after !== null && !left.has(after))) continue;
		const prior = left.get(uuid);
		if (prior !== undefined) {
			const next = right.get(uuid);
			right.set(prior, next);
			if (next !== undefined) left.set(next, prior);
		}
		const next = right.get(after);
		right.set(after, uuid);
		left.set(uuid, after);
		right.set(uuid, next);
		if (next !== undefined) left.set(next, uuid);
	}
	const result: Id[] = [];
	for (let id = right.get(null); id !== undefined; id = right.get(id))
		result.push(id);
	return result;
}

/**
 * The moves that turn one sequence into another.
 *
 * Used where a sequence has to be derived from two states rather than read
 * from the gesture that produced it — the authoritative diff writer, which is
 * handed a target document and has to derive the batch that reaches it. The
 * builder does not use this: it knows what the author did and says so directly,
 * which is the entire point of the change this lives inside.
 *
 * The result is correct, not minimal. It simulates forward, emitting a move
 * only when the next expected entity is not already in place, so a sequence
 * that only had one entity moved yields one move rather than a rewrite of every
 * position after it. Entities absent from `before` are treated as already
 * present at their landing, because their own add carries that placement.
 */
export function sequenceMovesTo<Id extends string>(
	before: readonly Id[],
	after: readonly Id[],
): SequenceMove<Id>[] {
	const target = new Set(after);
	// Only entities that survive into `after` can be moved; a removal is its own
	// mutation and must not be mistaken for a reorder.
	const working = before.filter((uuid) => target.has(uuid));
	const known = new Set(working);
	const moves: SequenceMove<Id>[] = [];

	if (known.size === before.length && before.length === after.length) {
		// A permutation, including the inverse of moving hidden fields
		// between tabs. Each step fixes the next output position. The
		// untouched suffix is still in its original relative order.
		let cursor = 0;
		let previous: Id | null = null;
		for (const uuid of after) {
			while (cursor < before.length && !known.has(before[cursor])) cursor++;
			if (before[cursor] !== uuid) moves.push({ uuid, after: previous });
			known.delete(uuid);
			previous = uuid;
		}
		return moves;
	}

	after.forEach((uuid, index) => {
		if (working[index] === uuid) return;
		const previous = index === 0 ? null : (after[index - 1] as Id);
		// A newcomer's placement rides its add, so it needs no move — but it does
		// have to enter the simulation, or every later comparison is off by one.
		if (known.has(uuid)) moves.push({ uuid, after: previous });
		else known.add(uuid);
		const from = working.indexOf(uuid);
		if (from !== -1) working.splice(from, 1);
		working.splice(index, 0, uuid);
	});

	return moves;
}
