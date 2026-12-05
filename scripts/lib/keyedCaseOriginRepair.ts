import { sql } from "kysely";
import { loadFoldOperatorReference } from "@/lib/deployment/hqChanges/reference";
import type { BlueprintDoc } from "@/lib/domain";
import {
	authoredCaseIdPrefix,
	KEYED_CASE_ORIGIN_REPAIR_ACTOR,
	KEYED_CASE_ORIGIN_REPAIR_BATCH,
} from "@/lib/domain/caseOperationIdentity";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import { convertKeyedCaseOrigins } from "../migrations/step7-keyed-cases";
import { hqAdoptionRepair } from "./hqAdoptionRepair";
import { keyedCaseOriginFacts } from "./keyedCaseOriginScan";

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
		}
		return {
			doc: convertKeyedCaseOrigins(before, facts, coordinate, published),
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
