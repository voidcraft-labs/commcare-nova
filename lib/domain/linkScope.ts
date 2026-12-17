// lib/domain/linkScope.ts
//
// The scope the case link analysis runs in. What the app's case operations
// write between two case types depends on the routes between forms, the
// routes depend on each menu's kind and each advanced form's loads, and a
// menu's kind and a form's loads depend on the index names those writes use.
// The one fact that passes all the way round is small: for each pair of case
// types, the identifiers of the child links the app writes between them (the
// chain indexes). So every derivation between the link facts and the index
// names (`advancedModule.ts::linkFactsUnder`, the kind and the loads under a
// scope, the route analysis in `caseLinkOwners.ts`) takes a scope in place of
// the document, and reads the indexes only through `chainIndexesIn`.
//
// A scope is one of three. An assumed scope takes given chain indexes; the
// link scope solve (`advancedModule.ts::linkSolution`) derives its rounds
// under them. The document scope takes the indexes the solve settles on, and
// runs the solve the first time something reads them, never sooner: every
// public form of these derivations answers in it. The unassumed scope takes
// none, and a read of the indexes under it stops the derivation.
//
// An answer derived under a scope without reading the indexes is the same
// under every scope of its document, so a kept answer under a scope
// (`scopeAnswer`, `scopeAnswerBy`) is first derived under the unassumed
// scope. Where that derivation reads no index, its answer is the document's
// under every scope; where it reads one, the answer is derived under the
// assumed scope of the indexes in hand and kept for the document and those
// indexes. Every round of the solve and the document scope share each answer
// that reads no index, and the document scope's indexes are the very object
// the solve's last round assumed, so each answer that reads them is that
// round's.

import { freeze } from "immer";
import { documentChainIndexes } from "./advancedModule";
import {
	type AnswerKey,
	documentAnswer,
	documentAnswerBy,
	type Frozen,
	type KeyPart,
} from "./answers";
import type { BlueprintDoc } from "./blueprint";

/**
 * For each `(child type, parent type)` pair, keyed as
 * `advancedModule.ts::pairKey` spells it, the identifiers of the `child`
 * links the app's case operations write from a case of the child type to
 * one of the parent type, in document order. A pair no such link joins has
 * no entry. Never written once made: it keys the answers derived under it.
 */
export type ChainIndexes = ReadonlyMap<string, readonly string[]>;

/** A document and how the link analysis takes its chain indexes. */
export type LinkScope =
	| { readonly doc: BlueprintDoc; readonly kind: "unassumed" }
	| { readonly doc: BlueprintDoc; readonly kind: "document" }
	| {
			readonly doc: BlueprintDoc;
			readonly kind: "assumed";
			readonly chain: ChainIndexes;
	  };

/** The scope of `doc` that takes no chain indexes. One per document. */
export const unassumedScope: (doc: BlueprintDoc) => LinkScope = documentAnswer(
	"unassumed link scope",
	(doc): LinkScope => ({ doc, kind: "unassumed" }),
);

/** The scope of `doc` that takes the chain indexes its solve settles on.
 *  One per document; making it solves nothing. */
export const documentScope: (doc: BlueprintDoc) => LinkScope = documentAnswer(
	"document link scope",
	(doc): LinkScope => ({ doc, kind: "document" }),
);

/** The scope of `doc` that takes `chain` as given. One per document and
 *  chain indexes. */
export const assumedScope: (
	doc: BlueprintDoc,
	chain: ChainIndexes,
) => LinkScope = documentAnswerBy(
	"assumed link scope",
	// The chain indexes are never written once made (`ChainIndexes`).
	(chain: ChainIndexes) => chain,
	(doc, chain): LinkScope => ({ doc, kind: "assumed", chain }),
);

/** Thrown by a read of the chain indexes under the unassumed scope and
 *  caught only by `scopeAnswerBy`'s derivation without them. Compared by
 *  identity. */
const READS_INDEXES: object = Object.freeze({ readsChainIndexes: true });

/** What an answer derived under the unassumed scope gives where it read
 *  the chain indexes. Never a derivation's own value. */
const READ_INDEXES: object = Object.freeze({ readChainIndexes: true });

/**
 * The chain indexes `scope` takes as given: an assumed scope's own, the ones
 * the document's solve settles on for the document scope (solved here, the
 * first time any derivation reads them), and none for the unassumed scope,
 * where reading them stops the derivation that asked.
 */
export function chainIndexesIn(scope: LinkScope): ChainIndexes {
	switch (scope.kind) {
		case "assumed":
			return scope.chain;
		case "document":
			return documentChainIndexes(scope.doc);
		case "unassumed":
			throw READS_INDEXES;
	}
}

/** The arguments a kept answer under a scope takes beside the scope. */
type ScopeArgs = [unknown?, unknown?, unknown?];

/** One kept answer under a scope, with no key. */
export function scopeAnswer<T>(
	name: string,
	derive: (scope: LinkScope) => T,
): (scope: LinkScope) => Frozen<T> {
	return scopeAnswerBy(name, () => [], derive);
}

/**
 * One kept answer under a scope and key: derived under the unassumed scope
 * and kept for the document where that derivation reads no chain index,
 * else derived under the assumed scope of the asking scope's indexes and
 * kept for the document and those indexes (the header above). Asked under
 * the unassumed scope, an answer that reads the indexes stops its asker.
 */
export function scopeAnswerBy<A extends ScopeArgs, T>(
	name: string,
	keyOf: (...args: A) => AnswerKey,
	derive: (scope: LinkScope, ...args: A) => T,
): (scope: LinkScope, ...args: A) => Frozen<T> {
	const run = derive as (
		scope: LinkScope,
		a?: unknown,
		b?: unknown,
		c?: unknown,
	) => T;
	const key = keyOf as (a?: unknown, b?: unknown, c?: unknown) => AnswerKey;
	const withoutIndexes = documentAnswerBy(
		`${name}, read without chain indexes`,
		key,
		(doc, a?: unknown, b?: unknown, c?: unknown): T | typeof READ_INDEXES => {
			try {
				return run(unassumedScope(doc), a, b, c);
			} catch (thrown) {
				if (thrown === READS_INDEXES) return READ_INDEXES;
				throw thrown;
			}
		},
	);
	const withIndexes = documentAnswerBy(
		name,
		(chain: ChainIndexes, a?: unknown, b?: unknown, c?: unknown) => {
			const parts = key(a, b, c);
			return Array.isArray(parts)
				? [chain, ...(parts as readonly KeyPart[])]
				: [chain, parts as KeyPart];
		},
		(doc, chain: ChainIndexes, a?: unknown, b?: unknown, c?: unknown): T =>
			run(assumedScope(doc, chain), a, b, c),
	);
	const ask = (scope: LinkScope, a?: unknown, b?: unknown, c?: unknown) => {
		const read = withoutIndexes(scope.doc, a, b, c);
		if (read !== READ_INDEXES) return read;
		if (scope.kind === "unassumed") throw READS_INDEXES;
		return withIndexes(scope.doc, chainIndexesIn(scope), a, b, c);
	};
	return ask as (scope: LinkScope, ...args: A) => Frozen<T>;
}

/** The chain indexes of a document that reads none: no pair has a name. */
export const NO_CHAIN: ChainIndexes = freeze(
	new Map<string, readonly string[]>(),
	true,
);

/** Whether `a` and `b` give each pair the same names in the same order. */
export function sameChainIndexes(a: ChainIndexes, b: ChainIndexes): boolean {
	if (a.size !== b.size) return false;
	for (const [key, identifiers] of a) {
		const other = b.get(key);
		if (
			other === undefined ||
			other.length !== identifiers.length ||
			other.some((identifier, index) => identifier !== identifiers[index])
		)
			return false;
	}
	return true;
}

/** Each pair's names in `a`, then the names `b` adds, in order. */
function joinChainIndexes(a: ChainIndexes, b: ChainIndexes): ChainIndexes {
	const joined = new Map(a);
	for (const [key, identifiers] of b) {
		const known = joined.get(key) ?? [];
		const added = identifiers.filter((name) => !known.includes(name));
		if (added.length > 0) joined.set(key, [...known, ...added]);
	}
	return joined;
}

/**
 * The chain indexes the link analysis settles on from `start`, where
 * `given(assumed)` is what the analysis gives when it takes `assumed` as
 * given, and how many times it asked. It asks again with what each answer
 * gave until an answer gives back what it assumed, by value, and returns
 * that assumption, the very object it last passed to `given`.
 *
 * Where the answers alternate (one gives back an assumption an earlier round
 * took, other than the one it was given) or the rounds pass the number of
 * pairs named plus two, no one reading settles. It then joins instead: each
 * further assumption holds, for each pair, every name the assumption before
 * it held and every name its answer gave, and it stops at the first round
 * whose answer adds no name. Names only accumulate and an app writes finitely
 * many, so it ends. A pair the readings disagree on then holds every name
 * any reading gave it, so a menu that chooses its case under that pair reads
 * it as `several` and keeps the `chain-index` blocker: the person sees the
 * menu stay basic, and the validator's statement that its cases link to
 * their parent case under more than one name, with a remedy to link them
 * under one. No known document reaches the join.
 */
export function settleChainIndexes(
	start: ChainIndexes,
	given: (assumed: ChainIndexes) => ChainIndexes,
): { readonly chain: ChainIndexes; readonly rounds: number } {
	let chain = start;
	const assumed: ChainIndexes[] = [start];
	const pairs = new Set(start.keys());
	let joining = false;
	for (let rounds = 1; ; rounds++) {
		const result = given(chain);
		if (joining) {
			const next = joinChainIndexes(chain, result);
			if (sameChainIndexes(next, chain)) return { chain, rounds };
			chain = next;
			continue;
		}
		if (sameChainIndexes(result, chain)) return { chain, rounds };
		for (const key of result.keys()) pairs.add(key);
		if (
			assumed.some((earlier) => sameChainIndexes(earlier, result)) ||
			rounds >= pairs.size + 2
		) {
			joining = true;
			chain = joinChainIndexes(chain, result);
			continue;
		}
		assumed.push(result);
		chain = result;
	}
}
