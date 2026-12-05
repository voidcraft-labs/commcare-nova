import { sql, type Transaction } from "kysely";
import { z } from "zod";
import type { AppDatabase } from "@/lib/db/pg";
import { loadFoldOperatorReference } from "@/lib/deployment/hqChanges/reference";
import type { BlueprintDoc } from "@/lib/domain";
import {
	authoredCaseIdPrefix,
	KEYED_CASE_ORIGIN_REPAIR_ACTOR,
	KEYED_CASE_ORIGIN_REPAIR_BATCH,
} from "@/lib/domain/caseOperationIdentity";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import { uuidSchema } from "@/lib/domain/uuid";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import {
	convertKeyedCaseOrigins,
	heldKeyedScopes,
} from "../migrations/step7-keyed-cases";
import { hqAdoptionRepair } from "./hqAdoptionRepair";
import { keyedCaseOriginFacts } from "./keyedCaseOriginScan";

const historicForms = z.record(
	uuidSchema,
	z.object({
		uuid: uuidSchema,
		caseOperations: z.array(z.unknown()).optional(),
	}),
);
const historicKeyedOperation = z.object({
	uuid: uuidSchema,
	caseType: z.string().min(1),
	action: z.literal("create"),
	target: z.object({ kind: z.literal("new"), idFrom: uuidSchema }),
	placement: z.object({ kind: z.literal("save-to-case") }),
});

/** Compare just the identity fields. Older fold starts may store a document
 * dialect that the current authoring schema no longer accepts. */
async function findHistoricAnchors(
	tx: Transaction<AppDatabase>,
	scope: { appId: string; projectId: string; revision: number },
	prefixes: ReadonlySet<string>,
): Promise<KeyedCaseScope[]> {
	if (prefixes.size === 0) return [];
	const rows = await tx
		.selectFrom("app_change_fold_baselines")
		.select([
			sql<string>`snapshot ->> 'appId'`.as("snapshot_app_id"),
			sql<unknown>`snapshot -> 'forms'`.as("forms"),
		])
		.where("app_id", "=", scope.appId)
		.where("project_id", "=", scope.projectId)
		.where("seq", "<", scope.revision)
		.orderBy("seq", "desc")
		.execute();
	const anchors = new Map<string, KeyedCaseScope>();
	for (const row of rows) {
		if (row.snapshot_app_id !== scope.appId)
			throw new Error(
				"The historical case-key snapshot belongs to a different app.",
			);
		for (const [formUuid, form] of Object.entries(
			historicForms.parse(row.forms),
		)) {
			if (formUuid !== form.uuid)
				throw new Error(
					"The historical case-key form has inconsistent identity.",
				);
			for (const candidate of form.caseOperations ?? []) {
				const operation = historicKeyedOperation.safeParse(candidate);
				if (!operation.success) continue;
				const keyScope = {
					formUuid: form.uuid,
					operationUuid: operation.data.uuid,
					caseType: operation.data.caseType,
				};
				const prefix = authoredCaseIdPrefix({
					appId: scope.appId,
					...keyScope,
				});
				if (prefixes.has(prefix) && !anchors.has(prefix))
					anchors.set(prefix, keyScope);
			}
		}
		if (anchors.size === prefixes.size) break;
	}
	return [...anchors.values()];
}

export const {
	apply: applyKeyedCaseOriginRepair,
	scan: scanKeyedCaseOriginRepair,
	verify: verifyKeyedCaseOriginRepair,
} = hqAdoptionRepair({
	format: "hq-keyed-case-origin-1",
	actorId: KEYED_CASE_ORIGIN_REPAIR_ACTOR,
	batchPrefix: KEYED_CASE_ORIGIN_REPAIR_BATCH,
	reason: "Preserve the same keyed case across adopted forms",
	async appIds(tx, appId) {
		return (await keyedCaseOriginFacts(tx, { appId })).rows.map(
			(row) => row.appId,
		);
	},
	async recover(tx, coordinate, before) {
		const facts = await keyedCaseOriginFacts(tx, coordinate);
		const scopes = new Map(
			Object.values(before.forms).flatMap((form) =>
				(form.caseOperations ?? []).flatMap((operation) =>
					operation.action === "create" &&
					operation.target.kind === "new" &&
					operation.target.idFrom !== undefined &&
					operation.placement?.kind === "save-to-case"
						? [
								[
									operation.uuid,
									{
										needed: operation.placement.keyedCaseOrigin === undefined,
										prefix: authoredCaseIdPrefix({
											appId: coordinate.appId,
											formUuid: form.uuid,
											operationUuid: operation.uuid,
											caseType: operation.caseType,
										}),
									},
								] as const,
							]
						: [],
				),
			),
		);
		const originRows = facts.rows.some((row) => row.ownership === "adopted")
			? facts.rows.filter((row) => row.ownership === "adopted")
			: facts.rows;
		const targetPrefix = (row: (typeof originRows)[number]) =>
			JSON.stringify([row.deploymentId, row.prefix]);
		const currentPrefixes = new Set(
			[...scopes.values()].map(({ prefix }) => prefix),
		);
		const missing = new Set(
			originRows
				.filter((row) => !scopes.has(row.operationUuid))
				.map(targetPrefix),
		);
		const unknownLegacyRoots = new Set(
			originRows
				.filter(
					(row) =>
						scopes.get(row.operationUuid)?.needed &&
						(missing.has(targetPrefix(row)) ||
							!currentPrefixes.has(row.prefix)),
				)
				.map(targetPrefix),
		);
		const published = new Map<string, BlueprintDoc>();
		const olderAnchors = new Map<string, readonly KeyedCaseScope[]>();
		for (const row of originRows) {
			if (
				!row.baselineRevision ||
				published.has(row.deploymentId) ||
				!unknownLegacyRoots.has(targetPrefix(row))
			)
				continue;
			const novaRevision = safePersistedSequence(row.baselineRevision);
			const binding =
				row.referenceFoldSeq && row.baselineDigest && row.baselineRemoteAppId
					? {
							appId: row.appId,
							projectId: row.projectId,
							deploymentId: row.deploymentId,
							mappingToken: row.mappingToken,
							remoteAppId: row.baselineRemoteAppId,
							sourceDigest: row.baselineDigest,
							novaRevision,
							foldSeq: safePersistedSequence(row.referenceFoldSeq),
						}
					: undefined;
			const reference = await loadFoldOperatorReference(tx, {
				appId: row.appId,
				novaRevision,
				headSeq: coordinate.headSeq,
				binding,
			});
			if (reference.kind !== "ok" || reference.projectId !== row.projectId)
				throw new Error(
					"The original case-key publication cannot be compared.",
				);
			published.set(row.deploymentId, reference.doc);
			const visiblePrefixes = new Set(
				heldKeyedScopes(reference.doc).map((scope) =>
					authoredCaseIdPrefix({ appId: row.appId, ...scope }),
				),
			);
			const missingPrefixes = new Set(
				originRows
					.filter(
						(other) =>
							other.deploymentId === row.deploymentId &&
							unknownLegacyRoots.has(targetPrefix(other)) &&
							!visiblePrefixes.has(other.prefix) &&
							!currentPrefixes.has(other.prefix),
					)
					.map((other) => other.prefix),
			);
			olderAnchors.set(
				row.deploymentId,
				await findHistoricAnchors(
					tx,
					{
						appId: row.appId,
						projectId: row.projectId,
						revision: novaRevision,
					},
					missingPrefixes,
				),
			);
		}
		return {
			doc: convertKeyedCaseOrigins(
				before,
				facts,
				coordinate,
				published,
				olderAnchors,
			),
			basisDigest: facts.digest,
		};
	},
	checkMutations(mutations) {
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
	},
	async lockEvidence(tx) {
		await sql`LOCK TABLE public.app_deployments, public.app_deployment_resources,
			public.app_deployment_baselines, public.app_deployment_keyed_case_ids,
			public.app_deployment_fold_references IN SHARE MODE`.execute(tx);
	},
});
