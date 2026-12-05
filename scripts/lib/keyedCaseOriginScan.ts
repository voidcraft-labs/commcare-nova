import type { Transaction } from "kysely";
import type { AppDatabase } from "@/lib/db/pg";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { keyedCaseOriginFactsSchema } from "../migrations/step7-keyed-cases";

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
		.where("r.remote_missing_at", "is", null)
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
		query = query.where((eb) =>
			eb.or([
				eb("r.released_at", "is", null),
				eb.and([
					eb("a.deleted_at", "is not", null),
					eb("a.recoverable_until", "is not", null),
				]),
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
