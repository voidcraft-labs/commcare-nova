import { type SqlBool, sql, type Transaction } from "kysely";
import { readCanonicalFoldInputs } from "@/lib/agent/change-set/baseLoader";
import { foldCanonicalAppChangeSuffixBounded } from "@/lib/db/canonicalMutationFold";
import type { AppDatabase } from "@/lib/db/pg";
import { readCutoverTargetIdentityRows } from "@/lib/deployment/store";
import type { TargetIdentity } from "@/lib/deployment/targetIdentity";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import type { BlueprintDoc } from "@/lib/domain";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import { heldKeyedScopes } from "../migrations/step7-keyed-cases";
import { projectKeyedCaseHistory } from "./keyedCaseOriginHistory";
import { caseKeysFromImportReceipt } from "./keyedCaseOriginReceipt";

export function historicalCaseKeyImports(
	tx: Transaction<AppDatabase>,
	appId?: string,
) {
	return tx
		.selectFrom("hq_remote_writes as w")
		.innerJoin("app_deployments as d", (join) =>
			join
				.onRef("d.id", "=", "w.deployment_id")
				.onRef("d.app_id", "=", "w.app_id")
				.onRef("d.project_id", "=", "w.project_id")
				.onRef("d.server", "=", "w.server")
				.onRef("d.domain", "=", "w.domain"),
		)
		.innerJoin("apps as a", (join) =>
			join
				.onRef("a.id", "=", "w.app_id")
				.onRef("a.project_id", "=", "w.project_id"),
		)
		.innerJoin("app_deployment_resources as r", (join) =>
			join
				.onRef("r.deployment_id", "=", "d.id")
				.onRef("r.nova_resource_id", "=", "w.app_id")
				.onRef("r.server", "=", "w.server")
				.onRef("r.domain", "=", "w.domain")
				.onRef("r.remote_id", "=", "w.resource_id")
				.on(
					sql<SqlBool>`coalesce(r.claim_generation, r.id) = w.claim_generation`,
				),
		)
		.innerJoin("app_deployment_baselines as b", (join) =>
			join
				.onRef("b.deployment_id", "=", "d.id")
				.onRef("b.remote_app_id", "=", "w.resource_id"),
		)
		.where("r.kind", "=", "app")
		.where("r.ownership", "in", ["adopted", "nova-created"])
		.where("w.resource_kind", "=", "app")
		.where("w.write_kind", "=", "import")
		.where("w.accepted_remote_revision", "is not", null)
		.where("w.identity_digest", "is not", null)
		.where("b.source_digest", "is not", null)
		.where("b.nova_revision", "is not", null)
		.whereRef("w.opened_at", "<", "b.observed_at")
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
			"r.id as mappingId",
			"r.push_token as mappingToken",
			"r.ownership",
			"r.superseded_at as endedAt",
			"w.id as receiptId",
			"w.identity_digest as identityDigest",
			sql<string>`w.opened_at::text`.as("admittedAt"),
			"b.source_digest as currentSourceDigest",
		])
		.orderBy("w.opened_at", "desc")
		.orderBy("w.id");
}

/** Exact import receipts can authenticate a derived namespace after the
 * mutable baseline and its last keyed ledger row have been replaced. */
export async function keyedCaseOriginsFromImportHistory(
	tx: Transaction<AppDatabase>,
	doc: BlueprintDoc,
	projectId: string,
	headSeq: number,
	archivedIdentities: Readonly<Record<string, unknown>>,
) {
	const live = new Set(
		heldKeyedScopes(doc).map(({ operationUuid }) => operationUuid),
	);
	const evidence = [];
	const scopes = new Map<string, ReturnType<typeof heldKeyedScopes>>();
	const unresolved = [];
	const receipts = [];
	const witnessed = new Map<string, Set<string>>();
	const coordinates = new Map<number, ReturnType<typeof heldKeyedScopes>>();
	for (const row of await historicalCaseKeyImports(tx, doc.appId).execute()) {
		if (row.projectId !== projectId || row.identityDigest === null)
			throw new Error(
				"The prior case-key import belongs to a different Project.",
			);
		const coordinate = await tx
			.selectFrom((eb) =>
				eb
					.selectFrom("app_changes")
					.select("seq")
					.where("app_id", "=", doc.appId)
					.where("seq", "<=", headSeq)
					.where("ts", "<=", sql<Date>`${row.admittedAt}::timestamptz`)
					.unionAll(
						eb
							.selectFrom("app_change_fold_baselines")
							.select("seq")
							.where("app_id", "=", doc.appId)
							.where("seq", "<=", headSeq)
							.where(
								"created_at",
								"<=",
								sql<Date>`${row.admittedAt}::timestamptz`,
							),
					)
					.as("prior"),
			)
			.select(({ fn }) => fn.max("seq").as("seq"))
			.executeTakeFirstOrThrow();
		if (coordinate.seq == null) continue;
		const revision = safePersistedSequence(coordinate.seq);
		let historical = coordinates.get(revision);
		if (historical === undefined) {
			const folded = foldCanonicalAppChangeSuffixBounded(
				await readCanonicalFoldInputs(tx, { appId: doc.appId, seq: revision }),
				{ projectBaseline: projectKeyedCaseHistory(doc.appId) },
			);
			historical =
				folded.projectId !== projectId
					? []
					: heldKeyedScopes(hydratePersistedBlueprint(folded.snapshot));
			coordinates.set(revision, historical);
		}
		if (!historical.some(({ operationUuid }) => live.has(operationUuid)))
			continue;
		const removed = historical.filter(
			({ operationUuid }) => !live.has(operationUuid),
		);
		if (!removed.length) continue;
		const identity = await readCutoverTargetIdentityRows(tx, row.deploymentId, {
			appId: doc.appId,
			server: row.server,
		});
		const archive = Object.hasOwn(archivedIdentities, row.receiptId)
			? archivedIdentities[row.receiptId]
			: undefined;
		if (
			archive !== undefined &&
			canonicalJsonDigest(archive) !== row.identityDigest
		)
			throw new Error(
				`The archived target identities do not match HQ receipt ${row.receiptId}.`,
			);
		// The receipt authenticated the original canonical TargetIdentity. Keep
		// only operations also witnessed in this app's immutable history.
		const keys =
			archive === undefined
				? caseKeysFromImportReceipt(
						doc.appId,
						identity,
						historical,
						removed,
						row.identityDigest,
					)
				: (archive as TargetIdentity).keyedCaseIds.filter((key) =>
						historical.some(
							(scope) =>
								scope.operationUuid === key.operationUuid &&
								scope.caseType === key.caseType,
						),
					);
		if (keys === undefined) {
			unresolved.push({
				receiptId: row.receiptId,
				deploymentId: row.deploymentId,
				removed,
			});
			continue;
		}
		const prior = witnessed.get(row.deploymentId) ?? new Set<string>();
		const additions = keys.filter(
			({ operationUuid }) => !prior.has(operationUuid),
		);
		if (!additions.length) continue;
		scopes.set(row.deploymentId, [
			...(scopes.get(row.deploymentId) ?? []),
			...historical,
		]);
		receipts.push({
			id: row.receiptId,
			identityDigest: row.identityDigest,
			currentSourceDigest: row.currentSourceDigest,
			revision,
		});
		for (const key of additions) {
			prior.add(key.operationUuid);
			evidence.push({
				appId: doc.appId,
				projectId,
				deploymentId: row.deploymentId,
				mappingId: row.mappingId,
				mappingToken: row.mappingToken,
				ownership: row.ownership,
				...(row.endedAt !== null && { ended: true as const }),
				baselineDigest: row.identityDigest,
				...key,
			});
		}
		witnessed.set(row.deploymentId, prior);
	}
	return { evidence, scopes, unresolved, receipts };
}
