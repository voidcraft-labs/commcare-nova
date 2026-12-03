import type { Transaction } from "kysely";
import type { AppDatabase } from "@/lib/db/pg";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";

/** Only the live adopted HQ app supplies the original case namespaces. */
export async function keyedCaseOriginFacts(tx: Transaction<AppDatabase>) {
	const rows = await tx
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
		.where("r.kind", "=", "app")
		.where("r.ownership", "=", "adopted")
		.where("r.superseded_at", "is", null)
		.where("r.released_at", "is", null)
		.where("r.remote_missing_at", "is", null)
		.where("d.state", "!=", "ended")
		.where("a.deleted_at", "is", null)
		.select([
			"d.app_id as appId",
			"d.project_id as projectId",
			"d.id as deploymentId",
			"r.id as mappingId",
			"r.push_token as mappingToken",
			"k.nova_operation_uuid as operationUuid",
			"k.case_type as caseType",
			"k.case_id_prefix as prefix",
		])
		.orderBy("d.id")
		.orderBy("k.nova_operation_uuid")
		.execute();
	return { rows, digest: canonicalJsonDigest(rows) };
}
