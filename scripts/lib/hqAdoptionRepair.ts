import { sql, type Transaction } from "kysely";
import { z } from "zod";
import { loadCanonicalBlueprintAtSequence } from "@/lib/agent/change-set/baseLoader";
import { lockActorGenerationGateForAppHolder } from "@/lib/db/actorGenerationGate";
import { appendSyntheticBatchInTransaction } from "@/lib/db/apps";
import { LEASE_COLUMNS, leaseView } from "@/lib/db/leaseView";
import { type AppDatabase, getAppDb, withAppTx } from "@/lib/db/pg";
import { designSessionLeaseState, runLeaseState } from "@/lib/db/runLiveness";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc } from "@/lib/domain";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	nextPersistedSequence,
	safePersistedSequence,
} from "@/lib/utils/persistedSequence";
import { loadAuthoringMigrationApp } from "./repairAuthoringBaselines";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const entrySchema = z.strictObject({
	appId: z.string().min(1),
	projectId: z.string().min(1),
	baseSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
	baseDigest: hash,
	basisDigest: hash,
	targetDigest: hash,
	mutationDigest: hash,
});
type RepairEntry = z.infer<typeof entrySchema>;
interface RepairPolicy<Evidence> {
	format: string;
	actorId: `system:${string}`;
	batchPrefix: string;
	reason: string;
	appIds(
		tx: Transaction<AppDatabase>,
		appId?: string,
	): Promise<readonly string[]>;
	recover(
		tx: Transaction<AppDatabase>,
		coordinate: { appId: string; projectId: string; headSeq: number },
		before: BlueprintDoc,
	): Promise<{
		doc: BlueprintDoc;
		basisDigest: string;
		pendingEvidence?: Evidence;
	}>;
	recordEvidence?(
		tx: Transaction<AppDatabase>,
		appId: string,
		evidence: Evidence,
	): Promise<void>;
	checkMutations(mutations: readonly Mutation[]): void;
	lockEvidence(tx: Transaction<AppDatabase>): Promise<void>;
}

async function inspect<Evidence>(
	tx: Transaction<AppDatabase>,
	appId: string,
	policy: RepairPolicy<Evidence>,
) {
	const app = await loadAuthoringMigrationApp(tx, appId);
	if (!app) throw new Error("The scanned app is unavailable.");
	const before = hydratePersistedBlueprint(app.blueprint);
	const {
		doc: after,
		basisDigest,
		pendingEvidence,
	} = await policy.recover(
		tx,
		{ appId, projectId: app.project_id, headSeq: app.mutation_seq },
		before,
	);
	const target = toPersistableDoc(after);
	const mutations = diffDocsToMutations(before, after);
	const entry: RepairEntry = {
		appId,
		projectId: app.project_id,
		baseSeq: app.mutation_seq,
		baseDigest: canonicalJsonDigest(app.blueprint),
		basisDigest,
		targetDigest: canonicalJsonDigest(target),
		mutationDigest: canonicalJsonDigest(mutations),
	};
	const writesDoc = mutations.length > 0;
	if (!writesDoc && pendingEvidence === undefined)
		return { entry, target, writesDoc, pendingEvidence, changed: false };
	if (writesDoc) policy.checkMutations(mutations);
	await loadCanonicalBlueprintAtSequence(tx, {
		appId,
		seq: entry.baseSeq,
		expectedDigest: entry.baseDigest,
	});
	return { entry, target, writesDoc, pendingEvidence, changed: true };
}

export function hqAdoptionRepair<Evidence>(policy: RepairPolicy<Evidence>) {
	const planBody = z.strictObject({
		format: z.literal(policy.format),
		entries: z.array(entrySchema),
	});
	const planSchema = planBody.extend({ digest: hash });

	async function scan(appId?: string) {
		const db = await getAppDb();
		const entries = await db
			.transaction()
			.setIsolationLevel("repeatable read")
			.setAccessMode("read only")
			.execute(async (tx) => {
				const changes: RepairEntry[] = [];
				for (const id of new Set(await policy.appIds(tx, appId))) {
					const result = await inspect(tx, id, policy);
					if (result.changed) changes.push(result.entry);
				}
				return changes;
			});
		const body = planBody.parse({ format: policy.format, entries });
		return { ...body, digest: canonicalJsonDigest(body) };
	}

	function verify(input: unknown) {
		const { digest, ...body } = planSchema.parse(input);
		if (canonicalJsonDigest(body) !== digest)
			throw new Error("The HQ repair plan differs from the scan.");
		if (
			new Set(body.entries.map(({ appId }) => appId)).size !==
			body.entries.length
		)
			throw new Error("The HQ repair plan repeats an app.");
		return { ...body, digest };
	}

	async function apply(entry: RepairEntry) {
		return withAppTx(async (tx) => {
			await sql`SET LOCAL lock_timeout = '5s'`.execute(tx);
			await lockActorGenerationGateForAppHolder(tx, entry.appId);
			const app = await tx
				.selectFrom("apps")
				.select(LEASE_COLUMNS)
				.where("id", "=", entry.appId)
				.forUpdate()
				.executeTakeFirstOrThrow();
			const batchId = policy.batchPrefix + canonicalJsonDigest(entry);
			const receipt = await tx
				.selectFrom("app_changes")
				.select(["actor_id", "kind", "seq", "mutations"])
				.where("app_id", "=", entry.appId)
				.where("batch_id", "=", batchId)
				.executeTakeFirst();
			if (receipt !== undefined) {
				const seq = nextPersistedSequence(entry.baseSeq);
				if (
					receipt.actor_id !== policy.actorId ||
					receipt.kind !== "blueprint-migration" ||
					safePersistedSequence(receipt.seq) !== seq ||
					canonicalJsonDigest(receipt.mutations) !== entry.mutationDigest
				)
					throw new Error(
						"The reviewed HQ repair receipt differs from the scan.",
					);
				const historical = await loadCanonicalBlueprintAtSequence(tx, {
					appId: entry.appId,
					seq,
					expectedDigest: entry.targetDigest,
				});
				if (historical.projectId !== entry.projectId)
					throw new Error(
						"The reviewed HQ repair receipt belongs to another Project.",
					);
				return "already-applied" as const;
			}
			const lease = runLeaseState(leaseView(app));
			const sessions = await tx
				.selectFrom("design_sessions")
				.selectAll()
				.where("app_id", "=", entry.appId)
				.orderBy("id")
				.forUpdate()
				.execute();
			if (
				lease.present ||
				lease.markerSettleable ||
				sessions.some((session) => {
					const state = designSessionLeaseState(session);
					return state.present || state.markerSettleable;
				})
			)
				throw new Error(
					"Wait for the app's admitted work to finish before retrying the repair.",
				);
			// The app lock fences ordinary commits. Keep the deployment evidence
			// stable even if a remote publish callback is already in flight.
			await policy.lockEvidence(tx);
			const checked = await inspect(tx, entry.appId, policy);
			if (canonicalJsonDigest(checked.entry) !== canonicalJsonDigest(entry))
				throw new Error("The app or its HQ evidence changed after the scan.");
			if (!checked.changed) return "already-applied" as const;
			if (checked.pendingEvidence !== undefined) {
				if (policy.recordEvidence === undefined)
					throw new Error("The HQ repair cannot record its verified evidence.");
				await policy.recordEvidence(tx, entry.appId, checked.pendingEvidence);
			}
			if (!checked.writesDoc) return "repaired" as const;
			const written = await appendSyntheticBatchInTransaction(tx, {
				appId: entry.appId,
				expectedBaseSeq: entry.baseSeq,
				batchId,
				targetDoc: checked.target,
				authority: {
					kind: "system",
					actorId: policy.actorId,
					reason: policy.reason,
				},
			});
			if (written.kind !== "committed")
				throw new Error("The reviewed HQ repair did not commit.");
			return "repaired" as const;
		});
	}

	return { scan, verify, apply };
}
