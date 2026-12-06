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
import { deploymentFoldSchema } from "./deploymentFoldSchema";
import {
	type CaseKeyProjectAt,
	lastPublishedCaseKeyReference,
	projectKeyedCaseHistory,
} from "./keyedCaseOriginHistory";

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
			"a.mutation_seq as headSeq",
			"d.id as deploymentId",
			"d.server",
			"d.domain",
			"r.remote_id as remoteAppId",
			"r.id as mappingId",
			"r.push_token as mappingToken",
			"r.ownership",
			"r.pushed_revision as pushedRevision",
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

/** A Nova-created mapping begins with a shell containing no forms. Once
 * this release began authenticating imports, a pre-shell compiled change
 * can only reach that app through separate import receipt evidence. */
export async function authenticatedShellOpenedAt(
	tx: Transaction<AppDatabase>,
	claim: HistoricalCaseKeyClaim,
) {
	if (claim.ownership !== "nova-created" || claim.startedAt === null)
		return undefined;
	const {
		rows: [found],
	} = await sql<{ openedAt: string }>`
		SELECT w.opened_at::text AS "openedAt" FROM public.hq_remote_writes AS w
		JOIN public.kysely_migration AS migration ON migration.name = '20261204000000_deployment_fold_references'
		WHERE w.app_id = ${claim.appId} AND w.deployment_id = ${claim.deploymentId} AND w.server = ${claim.server}
			AND w.domain = ${claim.domain} AND w.resource_id = ${claim.remoteAppId}
			AND w.resource_kind = 'app' AND w.write_kind = 'create' AND w.settled_at IS NOT NULL
			AND w.opened_at >= migration.timestamp::timestamptz
			AND w.opened_at <= ${claim.startedAt}::timestamptz + interval '1 millisecond'
		ORDER BY w.opened_at ASC LIMIT 1
	`.execute(tx);
	return found?.openedAt;
}

/** Obtain old read-side identity from the separately verified physical
 * checkpoint selected by the release operator. Its data never becomes
 * publish authority. The live mapping and immutable Nova history must
 * identify the same historical revision before the source can be used. */
export async function keyedCaseOriginsFromCheckpoint(
	tx: Transaction<AppDatabase>,
	checkpoint: Kysely<AppDatabase>,
	claims: readonly HistoricalCaseKeyClaim[],
	headSeq: number,
	projectAt: CaseKeyProjectAt,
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
			const archived = await archive
				.selectFrom("app_deployments as d")
				.innerJoin("apps as a", (join) =>
					join
						.onRef("a.id", "=", "d.app_id")
						.onRef("a.project_id", "=", "d.project_id"),
				)
				.innerJoin("app_deployment_resources as r", (join) =>
					join
						.onRef("r.deployment_id", "=", "d.id")
						.onRef("r.nova_resource_id", "=", "a.id"),
				)
				.where("a.id", "=", claim.appId)
				.where("d.id", "=", claim.deploymentId)
				.where("d.server", "=", claim.server)
				.where("d.domain", "=", claim.domain)
				.where("r.id", "=", claim.mappingId)
				.where("r.kind", "=", "app")
				.where("r.remote_id", "=", claim.remoteAppId)
				.select([
					"a.id as appId",
					"a.project_id as projectId",
					"a.mutation_seq as headSeq",
					"r.pushed_revision as pushedRevision",
				])
				.executeTakeFirst();
			if (archived === undefined) return null;
			if (
				archived.projectId !==
				projectAt(safePersistedSequence(archived.headSeq))
			)
				throw new Error(
					"The checkpoint HQ claim belongs to a different Project.",
				);
			const schema = await deploymentFoldSchema(archive);
			const baseline = await readFoldOperatorBaseline(
				archive,
				archived,
				target,
				schema,
			);
			const readable = baseline?.origin === "unread" ? undefined : baseline;
			const binding = readable?.foldBinding;
			const certificate =
				binding && binding.sourceDigest === readable?.sourceDigest
					? await archive
							.selectFrom("app_deployment_fold_references")
							.select(["fold_seq", "original_source_digest"])
							.where("deployment_id", "=", claim.deploymentId)
							.where("app_id", "=", claim.appId)
							.where("mapping_id", "=", claim.mappingId)
							.where("fold_seq", "=", binding.foldSeq)
							.where("published_revision", "=", binding.novaRevision)
							.executeTakeFirst()
					: undefined;
			const comparison =
				schema === "certificates" && baseline?.origin === "changes"
					? await archive
							.selectFrom("app_deployment_baselines")
							.select("reviewed_remote_revision")
							.where("deployment_id", "=", claim.deploymentId)
							.where("remote_app_id", "=", claim.remoteAppId)
							.executeTakeFirst()
					: undefined;
			const initial =
				schema === "certificates"
					? await archive
							.selectFrom("app_deployment_resources")
							.select("id")
							.where("id", "=", claim.mappingId)
							.where("reviewed_nova_revision", "is", null)
							.where("review_generation", "is", null)
							.where("claim_generation", "is", null)
							.where("released_at", "is", null)
							.executeTakeFirst()
					: undefined;
			return {
				baseline,
				certificate,
				pushedRevision: archived.pushedRevision,
				initialClaim:
					initial !== undefined ||
					(schema === "prior" && baseline?.origin === "read"),
				version: comparison?.reviewed_remote_revision,
			};
		};
		const saved = checkpoint.isTransaction
			? await read(checkpoint as Transaction<AppDatabase>)
			: await checkpoint
					.transaction()
					.setAccessMode("read only")
					.setIsolationLevel("repeatable read")
					.execute(read);
		const baseline = saved?.baseline;
		const certificate = saved?.certificate;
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
			.select(["fold_seq", "original_source_digest"])
			.where("deployment_id", "=", claim.deploymentId)
			.where("app_id", "=", claim.appId)
			.where("mapping_id", "=", claim.mappingId)
			.where("published_revision", "=", baseline.novaRevision)
			.execute();
		if (
			found.length &&
			!found.some(
				({ fold_seq, original_source_digest }) =>
					original_source_digest === baseline.sourceDigest ||
					(certificate !== undefined &&
						safePersistedSequence(fold_seq) ===
							safePersistedSequence(certificate.fold_seq) &&
						original_source_digest === certificate.original_source_digest),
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
		if (
			folded.snapshot.appId !== claim.appId ||
			folded.projectId !== projectAt(baseline.novaRevision)
		)
			throw new Error("The checkpoint case keys belong to another Project.");
		const doc = hydratePersistedBlueprint(folded.snapshot);
		const source = sourceFromBaseline(baseline.source);
		for (const { operationUuid, caseType, prefix } of retainedKeyedCaseIds(
			doc,
			source,
			baseline.origin === "changes"
				? await lastPublishedCaseKeyReference(
						tx,
						claim.appId,
						saved?.pushedRevision ?? null,
						baseline.novaRevision,
						projectAt,
					)
				: undefined,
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
				priorObservedAt: baseline.observedAt,
				...(saved?.initialClaim && { priorFromInitialClaim: true as const }),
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
