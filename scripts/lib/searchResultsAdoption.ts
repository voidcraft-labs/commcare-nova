import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { Transaction } from "kysely";
import { HQ_APP_SOURCE_MAX_BYTES } from "@/lib/commcare/hq/bounds";
import { parseHqJsonText } from "@/lib/commcare/hq/jsonText";
import { offersSearch } from "@/lib/commcare/reader/menus/modules";
import type { AppDatabase } from "@/lib/db/pg";
import { sourceFromBaseline } from "@/lib/deployment/hqChanges/baselineSource";

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Every adopted HQ target whose retained source can say how Search was
 * indexed: a live claim (including one an app awaiting restoration holds) and
 * an ended publication whose original source stays. */
export async function searchResultModeAdoptions(
	tx: Transaction<AppDatabase>,
	scope: { readonly appId?: string },
) {
	let query = tx
		.selectFrom("app_deployments as d")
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
		.leftJoin("app_deployment_baselines as b", "b.deployment_id", "d.id")
		.where("r.ownership", "=", "adopted")
		.where("r.kind", "=", "app")
		.where("r.remote_missing_at", "is", null)
		.select([
			"d.id",
			"r.id as mapping_id",
			"d.app_id",
			"d.project_id",
			"d.server",
			"d.domain",
			"r.remote_id",
			"r.push_token",
			"r.adopted_by",
			"r.pushed_revision",
			"b.remote_app_id",
			"b.origin",
			"b.source_bytes",
			"b.source_digest",
			"b.nova_revision",
			"b.observed_by",
			"r.ended_reason",
		])
		.orderBy("d.id")
		.where((eb) =>
			eb.or([
				eb.and([
					eb("d.state", "!=", "ended"),
					eb("r.superseded_at", "is", null),
					eb.or([
						eb("r.released_at", "is", null),
						eb.and([
							eb("a.deleted_at", "is not", null),
							eb("a.recoverable_until", "is not", null),
						]),
					]),
				]),
				// Stopping publication keeps the original source and removes menu identities.
				eb.and([
					eb("r.ended_reason", "=", "stopped"),
					eb("r.superseded_at", "is not", null),
					eb("b.remote_app_id", "=", eb.ref("r.remote_id")),
				]),
			]),
		);
	if (scope.appId !== undefined) query = query.where("a.id", "=", scope.appId);
	const targets = await query.execute();
	const evidence = [];
	for (const target of targets) {
		if (
			target.remote_app_id !== target.remote_id ||
			target.adopted_by === null ||
			target.observed_by === null ||
			target.origin === null ||
			!["read", "changes", "push"].includes(target.origin) ||
			target.nova_revision === null ||
			(target.origin === "push" &&
				target.pushed_revision !== target.nova_revision)
		)
			throw new Error(
				`The active adopted target ${target.id} needs a verified source for its current app before this repair.`,
			);
		const count = target.source_bytes;
		if (!count || count > HQ_APP_SOURCE_MAX_BYTES)
			throw new Error("An adopted source has an invalid byte count.");
		const body = await tx
			.selectFrom("app_deployment_baselines")
			.select("source_gzip")
			.where("deployment_id", "=", target.id)
			.executeTakeFirstOrThrow();
		if (!body.source_gzip) throw new Error("An adopted source is missing.");
		const bytes = gunzipSync(body.source_gzip, {
			maxOutputLength: HQ_APP_SOURCE_MAX_BYTES,
		});
		if (
			bytes.length !== count ||
			createHash("sha256").update(bytes).digest("hex") !== target.source_digest
		)
			throw new Error(
				"An adopted source failed its retained byte or digest check.",
			);
		const source = sourceFromBaseline(parseHqJsonText(bytes.toString("utf8")));
		evidence.push({
			...target,
			resultMode:
				Array.isArray(source.raw.modules) &&
				source.raw.modules.some(
					(module) => object(module) && offersSearch(module),
				)
					? source.profile.custom_properties?.[
							"cc-index-case-search-results"
						] === "yes"
						? ("requested" as const)
						: ("unindexed" as const)
					: null,
		});
	}
	return { targets: evidence };
}
