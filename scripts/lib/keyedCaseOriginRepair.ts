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
import {
	KEYED_CASE_ORIGIN_REPAIR_ACTOR,
	KEYED_CASE_ORIGIN_REPAIR_BATCH,
} from "@/lib/domain/caseOperationIdentity";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	nextPersistedSequence,
	safePersistedSequence,
} from "@/lib/utils/persistedSequence";
import { convertKeyedCaseOrigins } from "../migrations/step7-keyed-cases";
import { keyedCaseOriginFacts } from "./keyedCaseOriginScan";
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
const planBody = z.strictObject({
	format: z.literal("hq-keyed-case-origin-1"),
	entries: z.array(entrySchema),
});
const planSchema = planBody.extend({ digest: hash });

async function inspect(tx: Transaction<AppDatabase>, appId: string) {
	const app = await loadAuthoringMigrationApp(tx, appId);
	if (!app) throw new Error("The scanned app is unavailable.");
	const facts = await keyedCaseOriginFacts(tx, { appId });
	const before = hydratePersistedBlueprint(app.blueprint);
	const after = convertKeyedCaseOrigins(before, facts, {
		appId,
		projectId: app.project_id,
	});
	const target = toPersistableDoc(after);
	const mutations = diffDocsToMutations(before, after);
	const entry: RepairEntry = {
		appId,
		projectId: app.project_id,
		baseSeq: app.mutation_seq,
		baseDigest: canonicalJsonDigest(app.blueprint),
		basisDigest: facts.digest,
		targetDigest: canonicalJsonDigest(target),
		mutationDigest: canonicalJsonDigest(mutations),
	};
	if (mutations.length === 0) return { entry, target, changed: false };
	if (
		mutations.length !== 1 ||
		mutations[0].kind !== "holdPlacements" ||
		mutations[0].holds.some(
			(hold) =>
				hold.target !== "case-operation" ||
				hold.placement?.kind !== "save-to-case" ||
				hold.placement.keyedCaseOrigin === undefined,
		)
	)
		throw new Error(
			"The repair would change more than retained case-key origins.",
		);
	await loadCanonicalBlueprintAtSequence(tx, {
		appId,
		seq: entry.baseSeq,
		expectedDigest: entry.baseDigest,
	});
	return { entry, target, changed: true };
}

export async function scanKeyedCaseOriginRepair(appId?: string) {
	const db = await getAppDb();
	const entries = await db
		.transaction()
		.setIsolationLevel("repeatable read")
		.setAccessMode("read only")
		.execute(async (tx) => {
			const { rows } = await keyedCaseOriginFacts(tx, { appId });
			const changes: RepairEntry[] = [];
			for (const id of new Set(rows.map((row) => row.appId))) {
				const result = await inspect(tx, id);
				if (result.changed) changes.push(result.entry);
			}
			return changes;
		});
	const body = planBody.parse({ format: "hq-keyed-case-origin-1", entries });
	return { ...body, digest: canonicalJsonDigest(body) };
}

export function verifyKeyedCaseOriginRepair(input: unknown) {
	const { digest, ...body } = planSchema.parse(input);
	if (canonicalJsonDigest(body) !== digest)
		throw new Error("The case-key repair plan differs from the scan.");
	if (
		new Set(body.entries.map(({ appId }) => appId)).size !== body.entries.length
	)
		throw new Error("The case-key repair plan repeats an app.");
	return { ...body, digest };
}

export async function applyKeyedCaseOriginRepair(entry: RepairEntry) {
	return withAppTx(async (tx) => {
		await sql`SET LOCAL lock_timeout = '5s'`.execute(tx);
		await lockActorGenerationGateForAppHolder(tx, entry.appId);
		const app = await tx
			.selectFrom("apps")
			.select(LEASE_COLUMNS)
			.where("id", "=", entry.appId)
			.forUpdate()
			.executeTakeFirstOrThrow();
		const batchId = KEYED_CASE_ORIGIN_REPAIR_BATCH + canonicalJsonDigest(entry);
		const receipt = await tx
			.selectFrom("app_changes")
			.select(["actor_id", "kind", "seq", "mutations"])
			.where("app_id", "=", entry.appId)
			.where("batch_id", "=", batchId)
			.executeTakeFirst();
		if (receipt !== undefined) {
			const seq = nextPersistedSequence(entry.baseSeq);
			if (
				receipt.actor_id !== KEYED_CASE_ORIGIN_REPAIR_ACTOR ||
				receipt.kind !== "blueprint-migration" ||
				safePersistedSequence(receipt.seq) !== seq ||
				canonicalJsonDigest(receipt.mutations) !== entry.mutationDigest
			)
				throw new Error("The case-key repair receipt differs from the scan.");
			const historical = await loadCanonicalBlueprintAtSequence(tx, {
				appId: entry.appId,
				seq,
				expectedDigest: entry.targetDigest,
			});
			if (historical.projectId !== entry.projectId)
				throw new Error(
					"The case-key repair receipt belongs to another Project.",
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
		await sql`LOCK TABLE public.app_deployments, public.app_deployment_resources,
			public.app_deployment_baselines, public.app_deployment_keyed_case_ids IN SHARE MODE`.execute(
			tx,
		);
		const checked = await inspect(tx, entry.appId);
		if (
			!checked.changed ||
			canonicalJsonDigest(checked.entry) !== canonicalJsonDigest(entry)
		)
			throw new Error(
				"The app or its HQ case-key evidence changed after the scan.",
			);
		const written = await appendSyntheticBatchInTransaction(tx, {
			appId: entry.appId,
			expectedBaseSeq: entry.baseSeq,
			batchId,
			targetDoc: checked.target,
			authority: {
				kind: "system",
				actorId: KEYED_CASE_ORIGIN_REPAIR_ACTOR,
				reason: "Preserve the same keyed case across adopted forms",
			},
		});
		if (written.kind !== "committed")
			throw new Error("The reviewed case-key repair did not commit.");
		return "repaired" as const;
	});
}
