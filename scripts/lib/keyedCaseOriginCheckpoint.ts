import {
	Kysely,
	PostgresDialect,
	type PostgresPool,
	sql,
	type Transaction,
} from "kysely";
import { Pool } from "pg";
import { readCanonicalFoldInputs } from "@/lib/agent/change-set/baseLoader";
import type { HqAppSource } from "@/lib/commcare/hq/appSource";
import { retainedKeyedCaseIds } from "@/lib/commcare/reader/caseManagement/retainedKeyedCaseIds";
import { foldCanonicalAppChangeSuffixBounded } from "@/lib/db/canonicalMutationFold";
import type { AppDatabase } from "@/lib/db/pg";
import { sourceFromBaseline } from "@/lib/deployment/hqChanges/baselineSource";
import { readFoldOperatorBaseline } from "@/lib/deployment/store";
import { isDeploymentServer } from "@/lib/deployment/types";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import type { BlueprintDoc } from "@/lib/domain";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import { projectKeyedCaseHistory } from "./keyedCaseOriginHistory";

export function caseKeyCheckpointConnection() {
	const connectionString = process.env.NOVA_KEY_ORIGIN_CHECKPOINT_URL;
	if (!connectionString) return undefined;
	const pool = new Pool({ connectionString, max: 1 });
	return new Kysely<AppDatabase>({
		dialect: new PostgresDialect({ pool: pool as unknown as PostgresPool }),
	});
}

export function historicalCaseKeyClaims(
	tx: Transaction<AppDatabase>,
	appId?: string,
) {
	return tx
		.selectFrom("app_deployments as d")
		.innerJoin("apps as a", (join) =>
			join
				.onRef("a.id", "=", "d.app_id")
				.onRef("a.project_id", "=", "d.project_id"),
		)
		.innerJoin("app_deployment_resources as r", (join) =>
			join
				.onRef("r.deployment_id", "=", "d.id")
				.onRef("r.nova_resource_id", "=", "a.id")
				.onRef("r.server", "=", "d.server")
				.onRef("r.domain", "=", "d.domain"),
		)
		.leftJoin("app_deployment_baselines as b", (join) =>
			join
				.onRef("b.deployment_id", "=", "d.id")
				.onRef("b.remote_app_id", "=", "r.remote_id"),
		)
		.where("r.kind", "=", "app")
		.where("r.ownership", "in", ["adopted", "nova-created"])
		.where((eb) =>
			eb.or([
				eb("r.superseded_at", "is", null),
				eb("r.ended_reason", "in", ["stopped", "claimed-elsewhere"]),
			]),
		)
		.where((eb) =>
			eb.or([
				eb("a.deleted_at", "is", null),
				eb("a.recoverable_until", "is not", null),
			]),
		)
		.$if(appId !== undefined, (query) =>
			query.where("a.id", "=", appId as string),
		)
		.select([
			"a.id as appId",
			"a.project_id as projectId",
			"d.id as deploymentId",
			"d.server",
			"d.domain",
			"r.remote_id as remoteAppId",
			"r.id as mappingId",
			"r.push_token as mappingToken",
			"r.ownership",
			sql<Date | null>`uuid_extract_timestamp(r.id)`.as("startedAt"),
			sql<Date | null>`uuid_extract_timestamp(r.claim_generation)`.as(
				"rotatedAt",
			),
			"b.origin as baselineOrigin",
			"b.nova_revision as baselineRevision",
			"r.reviewed_nova_revision as reviewedNovaRevision",
			"b.reviewed_remote_revision as baselineReviewedVersion",
			"r.superseded_at as endedAt",
		])
		.orderBy("r.id");
}

export type HistoricalCaseKeyClaim = Awaited<
	ReturnType<ReturnType<typeof historicalCaseKeyClaims>["execute"]>
>[number];

/** Obtain old read-side identity from the separately verified physical
 * checkpoint selected by the release operator. Its data never becomes
 * publish authority. The live mapping and immutable Nova history must
 * identify the same historical revision before the source can be used. */
export async function keyedCaseOriginsFromCheckpoint(
	tx: Transaction<AppDatabase>,
	checkpoint: Kysely<AppDatabase>,
	claims: readonly HistoricalCaseKeyClaim[],
	headSeq: number,
) {
	const rows = [];
	const published = new Map<string, BlueprintDoc>();
	const comparisons = new Map<
		string,
		{
			readonly revision: number;
			readonly version: number;
			readonly digest: string;
			readonly source: HqAppSource;
		}
	>();
	for (const claim of claims) {
		if (!isDeploymentServer(claim.server)) continue;
		const target = { server: claim.server, domain: claim.domain } as const;
		const read = async (archive: Transaction<AppDatabase>) => {
			const archived = await historicalCaseKeyClaims(archive, claim.appId)
				.where("d.id", "=", claim.deploymentId)
				.where("r.id", "=", claim.mappingId)
				.where("r.remote_id", "=", claim.remoteAppId)
				.where("d.project_id", "=", claim.projectId)
				.executeTakeFirst();
			if (archived === undefined) return null;
			const baseline = await readFoldOperatorBaseline(
				archive,
				claim,
				target,
				"certificates",
			);
			return { baseline, version: archived.baselineReviewedVersion };
		};
		const saved = checkpoint.isTransaction
			? await read(checkpoint as Transaction<AppDatabase>)
			: await checkpoint
					.transaction()
					.setAccessMode("read only")
					.setIsolationLevel("repeatable read")
					.execute(read);
		const baseline = saved?.baseline;
		if (
			!baseline ||
			baseline.origin === "unread" ||
			baseline.novaRevision === null ||
			baseline.remoteAppId !== claim.remoteAppId ||
			baseline.novaRevision > headSeq
		)
			continue;
		const found = await tx
			.selectFrom("app_deployment_fold_references")
			.select("original_source_digest")
			.where("app_id", "=", claim.appId)
			.where("mapping_id", "=", claim.mappingId)
			.where("published_revision", "=", baseline.novaRevision)
			.execute();
		if (
			found.length &&
			!found.some(
				({ original_source_digest }) =>
					original_source_digest === baseline.sourceDigest,
			)
		)
			throw new Error(
				"The checkpoint source differs from the certified HQ publication.",
			);
		const folded = foldCanonicalAppChangeSuffixBounded(
			await readCanonicalFoldInputs(tx, {
				appId: claim.appId,
				seq: baseline.novaRevision,
			}),
			{ projectBaseline: projectKeyedCaseHistory(claim.appId) },
		);
		if (folded.projectId !== claim.projectId)
			throw new Error("The checkpoint case keys belong to another Project.");
		const doc = hydratePersistedBlueprint(folded.snapshot);
		const source = sourceFromBaseline(baseline.source);
		for (const { operationUuid, caseType, prefix } of retainedKeyedCaseIds(
			doc,
			source,
		)) {
			rows.push({
				appId: claim.appId,
				projectId: claim.projectId,
				deploymentId: claim.deploymentId,
				mappingId: claim.mappingId,
				mappingToken: claim.mappingToken,
				ownership: claim.ownership,
				...(claim.endedAt !== null && { ended: true as const }),
				baselineDigest: baseline.sourceDigest,
				baselineRevision: String(baseline.novaRevision),
				baselineRemoteAppId: baseline.remoteAppId,
				operationUuid,
				caseType,
				prefix,
			});
		}
		published.set(claim.mappingId, doc);
		if (baseline.origin === "changes" && saved?.version != null)
			comparisons.set(claim.mappingId, {
				revision: baseline.novaRevision,
				version: safePersistedSequence(saved.version),
				digest: baseline.sourceDigest,
				source,
			});
	}
	return { rows, published, comparisons };
}
