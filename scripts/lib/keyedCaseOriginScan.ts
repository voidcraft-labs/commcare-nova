import type { Transaction } from "kysely";
import { readCanonicalFoldInputs } from "@/lib/agent/change-set/baseLoader";
import { retainedKeyedCaseIds } from "@/lib/commcare/reader/caseManagement/retainedKeyedCaseIds";
import { foldCanonicalAppChangeSuffixBounded } from "@/lib/db/canonicalMutationFold";
import type { AppDatabase } from "@/lib/db/pg";
import { sourceFromBaseline } from "@/lib/deployment/hqChanges/baselineSource";
import { readFoldOperatorBaseline } from "@/lib/deployment/store";
import { isDeploymentServer } from "@/lib/deployment/types";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import type { BlueprintDoc } from "@/lib/domain";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { keyedCaseOriginFactsSchema } from "../migrations/step7-keyed-cases";
import {
	type CaseKeyProjectAt,
	lastPublishedCaseKeyReference,
	projectKeyedCaseHistory,
} from "./keyedCaseOriginHistory";

export function endedCaseKeySources(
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
		.innerJoin("app_deployment_baselines as b", "b.deployment_id", "d.id")
		.innerJoin("app_deployment_resources as r", (join) =>
			join
				.onRef("r.deployment_id", "=", "d.id")
				.onRef("r.remote_id", "=", "b.remote_app_id")
				.onRef("r.nova_resource_id", "=", "d.app_id")
				.onRef("r.server", "=", "d.server")
				.onRef("r.domain", "=", "d.domain"),
		)
		.where("r.kind", "=", "app")
		.where("r.ownership", "in", ["adopted", "nova-created"])
		.where("r.superseded_at", "is not", null)
		.where("r.ended_reason", "in", ["stopped", "claimed-elsewhere"])
		.where("b.nova_revision", "is not", null)
		.where("b.source_digest", "is not", null)
		.where((eb) =>
			eb.or([
				eb("a.deleted_at", "is", null),
				eb("a.recoverable_until", "is not", null),
			]),
		)
		.$if(appId !== undefined, (query) =>
			query.where("d.app_id", "=", appId as string),
		)
		.select([
			"d.app_id as appId",
			"d.project_id as projectId",
			"d.id as deploymentId",
			"d.server",
			"d.domain",
			"r.id as mappingId",
			"r.push_token as mappingToken",
			"r.ownership",
			"r.pushed_revision as pushedRevision",
			"b.nova_revision as novaRevision",
			"b.remote_app_id as remoteAppId",
			"b.source_digest as sourceDigest",
		])
		.orderBy("d.id")
		.orderBy("r.superseded_at", "desc");
}

/** Ending a publication removes the live lookup rows. Read the previous
 * app's own baseline, while it still holds that exact source and revision. */
export async function endedKeyedCaseOriginFacts(
	tx: Transaction<AppDatabase>,
	scope: {
		readonly appId: string;
		readonly projectId: string;
		readonly headSeq: number;
	},
	projectAt: CaseKeyProjectAt,
) {
	const evidence = [];
	const published = new Map<string, BlueprintDoc>();
	for (const row of await endedCaseKeySources(tx, scope.appId).execute()) {
		if (published.has(row.mappingId)) continue;
		if (row.projectId !== scope.projectId)
			throw new Error(
				"The stopped case-key publication belongs to a different Project.",
			);
		if (!isDeploymentServer(row.server))
			throw new Error(
				"The stopped case-key publication has an invalid HQ server.",
			);
		const baseline = await readFoldOperatorBaseline(
			tx,
			scope,
			{ server: row.server, domain: row.domain },
			"certificates",
		);
		if (
			baseline === null ||
			baseline.origin === "unread" ||
			baseline.remoteAppId !== row.remoteAppId ||
			baseline.sourceDigest !== row.sourceDigest ||
			String(baseline.novaRevision) !== String(row.novaRevision) ||
			baseline.novaRevision === null ||
			baseline.novaRevision > scope.headSeq
		)
			throw new Error(
				"The stopped publication's original HQ source cannot be verified.",
			);
		const inputs = await readCanonicalFoldInputs(tx, {
			appId: scope.appId,
			seq: baseline.novaRevision,
		});
		const reference = foldCanonicalAppChangeSuffixBounded(inputs, {
			projectBaseline: projectKeyedCaseHistory(scope.appId),
		});
		if (
			reference.snapshot.appId !== scope.appId ||
			reference.projectId !== projectAt(baseline.novaRevision)
		)
			throw new Error(
				"The stopped case-key revision belongs to a different app or Project.",
			);
		const doc = hydratePersistedBlueprint(reference.snapshot);
		published.set(row.mappingId, doc);
		const keyedIds = retainedKeyedCaseIds(
			doc,
			sourceFromBaseline(baseline.source),
			baseline.origin === "changes"
				? await lastPublishedCaseKeyReference(
						tx,
						scope.appId,
						row.pushedRevision,
						baseline.novaRevision,
						projectAt,
					)
				: undefined,
		);
		for (const { operationUuid, caseType, prefix } of keyedIds) {
			evidence.push({
				appId: row.appId,
				projectId: row.projectId,
				deploymentId: row.deploymentId,
				mappingId: row.mappingId,
				mappingToken: row.mappingToken,
				ownership: row.ownership,
				baselineDigest: baseline.sourceDigest,
				baselineRevision: String(baseline.novaRevision),
				baselineRemoteAppId: baseline.remoteAppId,
				ended: true as const,
				operationUuid,
				caseType,
				prefix,
			});
		}
	}
	return { rows: evidence, published };
}

/** The live target baseline fences the keyed prefixes used by the cutover. */
export async function keyedCaseOriginFacts(
	tx: Transaction<AppDatabase>,
	forward?: { readonly appId?: string },
) {
	let query = tx
		.selectFrom("app_deployment_keyed_case_ids as k")
		.innerJoin("app_deployments as d", "d.id", "k.deployment_id")
		.innerJoin("apps as a", (join) =>
			join
				.onRef("a.id", "=", "d.app_id")
				.onRef("a.project_id", "=", "d.project_id"),
		)
		.innerJoin("app_deployment_resources as r", (join) =>
			join
				.onRef("r.deployment_id", "=", "d.id")
				.onRef("r.nova_resource_id", "=", "d.app_id")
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
		.where("r.superseded_at", "is", null)
		.where("d.state", "!=", "ended")
		.select([
			"d.app_id as appId",
			"d.project_id as projectId",
			"d.id as deploymentId",
			"r.id as mappingId",
			"r.push_token as mappingToken",
			"r.ownership",
			"b.source_digest as baselineDigest",
			"b.nova_revision as baselineRevision",
			"b.remote_app_id as baselineRemoteAppId",
			"b.reference_fold_seq as referenceFoldSeq",
			"k.nova_operation_uuid as operationUuid",
			"k.case_type as caseType",
			"k.case_id_prefix as prefix",
		])
		.orderBy("d.id")
		.orderBy("k.nova_operation_uuid");
	if (forward === undefined) {
		query = query
			.where("r.released_at", "is", null)
			.where("a.deleted_at", "is", null);
	} else {
		// A restored Nova app can have a dormant HQ claim while another app's
		// remote write settles. Its own immutable scope still binds these rows.
		query = query.where((eb) =>
			eb.or([
				eb("a.deleted_at", "is", null),
				eb("a.recoverable_until", "is not", null),
			]),
		);
		if (forward.appId !== undefined)
			query = query.where("a.id", "=", forward.appId);
	}
	const rows = await query.execute();
	const evidence = rows.map(
		({ baselineRevision, referenceFoldSeq, ...row }) => ({
			...row,
			baselineRevision:
				baselineRevision === null ? null : String(baselineRevision),
			referenceFoldSeq:
				referenceFoldSeq === null ? null : String(referenceFoldSeq),
		}),
	);
	return keyedCaseOriginFactsSchema.parse({
		rows: evidence,
		digest: canonicalJsonDigest(evidence),
	});
}
