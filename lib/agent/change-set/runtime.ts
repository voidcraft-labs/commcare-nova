/**
 * Overlay rehydration — the private candidate derived from the exact base
 * plus the durable admitted steps.
 *
 * Replay is deterministic and total: every step holds exact admitted
 * canonical mutations whose reducers are deterministic, so any process at
 * any time reconstructs byte-identical state (`§20.6`). A reducer throw
 * during replay is corruption — steps were proved replayable before they
 * appended — and surfaces as an integrity error, never a silent skip.
 *
 * Cache discipline: callers may memoize `(changeSetId, revision) → overlay`
 * (the workspace does), but every cache miss rehydrates from the durable
 * base and steps, and cache contents are discardable — never correctness
 * authorities.
 */

import type { Kysely, Transaction } from "kysely";
import { parsePersistedMutationBatchText } from "@/lib/db/persistedJson";
import { type AppDatabase, getAppDb } from "@/lib/db/pg";
import { publishedQuestions } from "@/lib/deployment/publishedQuestions";
import { PendingEdits } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { encodeAdmittedMutationEnvelope } from "@/lib/doc/mutationAdmission";
import type { BlueprintDoc, PersistableDoc } from "@/lib/domain";
import { settledEditOf } from "@/lib/domain/settled";
import { emptyGenesisBase, loadPrivateEditBase } from "./baseLoader";
import { canonicalJsonDigest } from "./digest";
import { ChangeSetIntegrityError } from "./errors";
import { loadChangeSetSteps } from "./store";
import type { ChangeSetStep, DesignChangeSet } from "./types";

export interface RehydratedOverlay {
	readonly doc: BlueprintDoc;
	readonly snapshot: PersistableDoc;
	readonly candidateDigest: string;
}

/** Apply the admitted steps over one base document. Pure. */
export function replayStepsOverBase(
	base: BlueprintDoc,
	steps: readonly ChangeSetStep[],
): RehydratedOverlay {
	return restoreSteps(base, steps).overlay;
}

function restoreSteps(base: BlueprintDoc, steps: readonly ChangeSetStep[]) {
	// Staging and checkpoint commits reduce one complete batch. In particular,
	// reducer cleanup (such as pruning translations) must run at that same
	// boundary, not once per historical tool invocation.
	const batch = parsePersistedMutationBatchText(
		encodeAdmittedMutationEnvelope(steps.flatMap((step) => [...step.mutations]))
			.json,
		"private authoring replay batch",
	);
	let restored: ReturnType<typeof PendingEdits.restore>;
	try {
		restored = PendingEdits.restore(base, batch);
	} catch (error) {
		throw new ChangeSetIntegrityError(
			`The pending authoring batch no longer replays over its base: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	const { doc, pending } = restored;
	const snapshot = toPersistableDoc(doc);
	return {
		pending,
		overlay: { doc, snapshot, candidateDigest: canonicalJsonDigest(snapshot) },
	};
}

export interface RehydratedChangeSet {
	readonly overlay: RehydratedOverlay;
	readonly pending: PendingEdits;
	readonly baseDoc: BlueprintDoc;
	readonly steps: readonly ChangeSetStep[];
}

/**
 * Rehydrate one change set from durable state: exact base (digest-proved)
 * plus its ordered mutation batches. A mutable candidate must be read and
 * rehydrated under the same authority/workspace transaction lock.
 */
export async function rehydrateChangeSet(
	changeSet: DesignChangeSet,
	handle?: Kysely<AppDatabase> | Transaction<AppDatabase>,
): Promise<RehydratedChangeSet> {
	const db = handle ?? (await getAppDb());
	const steps = await loadChangeSetSteps(changeSet.id, db);
	if (steps.length !== changeSet.nextOrdinal) {
		throw new ChangeSetIntegrityError(
			`Change set ${changeSet.id} records ${changeSet.nextOrdinal} step(s) but ${steps.length} are stored.`,
		);
	}
	let baseDoc: BlueprintDoc;
	if (changeSet.kind === "app-edit") {
		if (changeSet.appId === null || changeSet.baseSeq === null) {
			throw new ChangeSetIntegrityError(
				`Change set ${changeSet.id} is app-edit but carries no app/base sequence.`,
			);
		}
		const base = await loadPrivateEditBase(db, changeSet.id, {
			appId: changeSet.appId,
			seq: changeSet.baseSeq,
			expectedDigest: changeSet.baseSnapshotDigest,
		});
		if (base.projectId !== changeSet.baseProjectId) {
			throw new ChangeSetIntegrityError(
				`Change set ${changeSet.id} recorded base Project ${changeSet.baseProjectId}, but the fold at sequence ${changeSet.baseSeq} arrives in ${base.projectId}.`,
			);
		}
		const published = await publishedQuestions(
			db,
			changeSet.appId,
			base.projectId,
			changeSet.baseSeq,
			base.snapshot,
		);
		baseDoc = settledEditOf(base.doc, (draft) => {
			draft.publishedQuestions = published;
		});
	} else {
		if (changeSet.proposedAppId === null) {
			throw new ChangeSetIntegrityError(
				`Change set ${changeSet.id} is genesis but carries no proposed app id.`,
			);
		}
		const base = emptyGenesisBase(changeSet.proposedAppId);
		if (base.digest !== changeSet.baseSnapshotDigest) {
			throw new ChangeSetIntegrityError(
				`Change set ${changeSet.id} recorded genesis base digest ${changeSet.baseSnapshotDigest}, but the canonical empty base derives ${base.digest}.`,
			);
		}
		baseDoc = base.doc;
	}
	return {
		...restoreSteps(baseDoc, steps),
		baseDoc,
		steps,
	};
}
