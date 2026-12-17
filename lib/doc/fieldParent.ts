/**
 * `rebuildFieldParent` utility — extracted from store.ts to avoid a
 * circular import between `lib/doc/store.ts` and
 * `lib/doc/mutations/fields.ts`.
 *
 * The store imports the mutation dispatcher, the dispatcher imports
 * `applyFieldMutation`, and `applyFieldMutation` needs `rebuildFieldParent`.
 * Putting it here breaks the cycle: mutations import from `fieldParent`,
 * store imports from both `mutations/` and `fieldParent`.
 */

import { freeze } from "immer";
import {
	asUuid,
	type BlueprintDoc,
	type BlueprintDocShape,
	type Uuid,
} from "@/lib/doc/types";
import {
	blueprintDocSchema,
	blueprintTopologyIssues,
	type PersistableDoc,
	recordFromEntries,
} from "@/lib/domain";
import { settledCopyOf } from "@/lib/domain/settled";
import { normalizeBlueprintOwnRecords } from "./ownRecords";

/**
 * Rebuild the fieldParent reverse index from fieldOrder.
 *
 * Called on load and after any structural change that touches ordering.
 * This is O(total fields) — acceptable on mutation because the number of
 * mutations per user interaction is small.
 *
 * Parents are either form uuids (for top-level fields) or container-field
 * uuids (for nested fields under group/repeat). Both are recorded in the
 * same `fieldOrder` map, keyed by parent uuid.
 *
 * Closed topology guarantees every field occurs exactly once under a form or
 * container. Rebuilding refuses an invalid document rather than manufacturing
 * an orphan sentinel that could survive into UI or persistence.
 */
export function rebuildFieldParent(doc: BlueprintDocShape): void {
	const topologyIssues = blueprintTopologyIssues(doc);
	if (topologyIssues.length > 0) {
		throw new Error(
			`[rebuildFieldParent] invalid blueprint topology: ${topologyIssues
				.map((issue) => issue.message)
				.join(" ")}`,
		);
	}
	const fieldParent = recordFromEntries<Uuid>([]) as Record<Uuid, Uuid>;

	// Every field uuid that appears as a child of some parent gets that
	// parent recorded.
	for (const [parentUuid, fieldUuids] of Object.entries(doc.fieldOrder)) {
		for (const fieldUuid of fieldUuids) {
			fieldParent[fieldUuid] = asUuid(parentUuid);
		}
	}
	doc.fieldParent = fieldParent;
}

/**
 * Strip the derived state from a doc (the `fieldParent` reverse index and
 * whatever else its holder keeps beside it), producing the persisted
 * `PersistableDoc` shape. `fieldParent` is rebuilt from the doc alone on
 * load (`rebuildFieldParent`), so persisting it would double-store the same
 * information and create drift risk if the copies ever diverged. Call at
 * every boundary that persists a doc or ships it over an SSE payload
 * consumed by clients that rebuild their own indexes.
 */
export function toPersistableDoc(doc: BlueprintDocShape): PersistableDoc {
	const source = doc as unknown as Record<string, unknown>;
	return Object.fromEntries(
		Object.keys(blueprintDocSchema.shape).flatMap((key) =>
			Object.hasOwn(source, key) && source[key] !== undefined
				? [[key, source[key]] as const]
				: [],
		),
	) as PersistableDoc;
}

/**
 * The single stored-blueprint → in-memory hydration chokepoint.
 *
 * Turn a final-schema `PersistableDoc` (the on-disk shape without derived
 * `fieldParent`) into a `BlueprintDoc`. EVERY boundary that reads a stored
 * blueprint into a doc it will display, diff, validate, or emit routes through
 * here, so record normalization and derived indexes are identical everywhere.
 *
 * Deep-clones its input so hydration never touches the caller's stored
 * snapshot. Persisted authoring identities are already canonical; hydration
 * never invents, normalizes, or repairs identity.
 *
 * The document it returns is frozen all the way down, so it is settled
 * (`lib/domain/settled.ts`), a `BlueprintDoc`: every answer derived from it is remembered by its
 * identity. A whole-document pass over a document that can still be written
 * (the commit gate, the reference index build, an export) derives each of
 * those answers again at every question, which costs the square of the app's
 * size. A document changes by a new document: an Immer `produce` over this
 * one. What a session holds beside the
 * blueprint goes in as `held`. A caller that builds a document by writing to
 * it takes `hydrateWritableBlueprint`.
 *
 * The reference index is no key of a document: it is derived from a settled
 * document on first use and remembered for the document's value
 * (`lib/doc/referenceIndex.ts`).
 */
export function hydratePersistedBlueprint(
	persisted: PersistableDoc,
	held: HeldBesideBlueprint = {},
): BlueprintDoc {
	const doc = hydrateWritableBlueprint(persisted);
	if (held.publishedQuestions !== undefined)
		doc.publishedQuestions = [...held.publishedQuestions];
	// Frozen whole first, so the settled document is this one, not a copy.
	return settledCopyOf(freeze(doc, true));
}

/** What a session holds beside the stored blueprint and reads off the
 * document: it is set while the document is hydrated, since the document
 * returned cannot be written to. */
export interface HeldBesideBlueprint {
	/** The questions a publish of this app has sent
	 * (`lib/deployment/publishedQuestions.ts`). */
	readonly publishedQuestions?: readonly Uuid[];
}

/**
 * The same hydration as an open working copy, for a caller that goes on
 * writing to the document before anything asks a question of the whole of it
 * (the reader's assembly). It is a `BlueprintDocShape`: nothing whole-app is
 * derived from it until it is settled (`settledCopyOf`, or `freeze(doc,
 * true)` then `settledCopyOf`, which then copies nothing).
 */
export function hydrateWritableBlueprint(
	persisted: PersistableDoc,
): BlueprintDocShape {
	const doc: BlueprintDocShape = {
		...structuredClone(persisted),
		fieldParent: recordFromEntries([]) as Record<Uuid, Uuid>,
	};
	normalizeBlueprintOwnRecords(doc);
	rebuildFieldParent(doc);
	return doc;
}
