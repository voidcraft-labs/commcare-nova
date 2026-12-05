import { sql, type Transaction } from "kysely";
import { z } from "zod";
import { readCanonicalFoldInputs } from "@/lib/agent/change-set/baseLoader";
import { foldCanonicalAppChangeSuffixBounded } from "@/lib/db/canonicalMutationFold";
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
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import {
	convertKeyedCaseOrigins,
	heldKeyedScopes,
	keyedCaseOriginFactsSchema,
} from "../migrations/step7-keyed-cases";
import { hqAdoptionRepair } from "./hqAdoptionRepair";
import { projectKeyedCaseHistory } from "./keyedCaseOriginHistory";
import {
	historicalCaseKeyImports,
	keyedCaseOriginsFromImportHistory,
} from "./keyedCaseOriginImportHistory";
import {
	endedCaseKeySources,
	endedKeyedCaseOriginFacts,
	keyedCaseOriginFacts,
} from "./keyedCaseOriginScan";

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
async function findHistoricScopes(
	tx: Transaction<AppDatabase>,
	scope: { appId: string; projectId: string; revision: number },
	prefixes: Set<string>,
	members: Set<string>,
): Promise<KeyedCaseScope[]> {
	const complete = () => !prefixes.size && !members.size;
	if (complete()) return [];
	const rows = await tx
		.selectFrom("app_change_fold_baselines")
		.select([
			"seq",
			"project_id",
			sql<string>`snapshot ->> 'appId'`.as("snapshot_app_id"),
			sql<unknown>`snapshot -> 'forms'`.as("forms"),
		])
		.where("app_id", "=", scope.appId)
		.where("seq", "<", scope.revision)
		.orderBy("seq", "desc")
		.execute();
	const found = new Map<string, KeyedCaseScope>();
	const match = (keyScope: KeyedCaseScope) => {
		const prefix = authoredCaseIdPrefix({ appId: scope.appId, ...keyScope });
		const member = memberKey(keyScope);
		const anchorMatch = prefixes.delete(prefix);
		const memberMatch = members.delete(member);
		if (anchorMatch || memberMatch) found.set(member, keyScope);
	};
	for (const row of rows) {
		if (row.project_id !== scope.projectId) continue;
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
				match({
					formUuid: form.uuid,
					operationUuid: operation.data.uuid,
					caseType: operation.data.caseType,
				});
			}
		}
		if (complete()) break;
	}
	let end = scope.revision - 1;
	for (const row of rows) {
		if (complete()) break;
		const start = safePersistedSequence(row.seq);
		if (end > start) {
			const inputs = await readCanonicalFoldInputs(tx, {
				appId: scope.appId,
				seq: end,
			});
			let previousForms: BlueprintDoc["forms"] | undefined;
			foldCanonicalAppChangeSuffixBounded(inputs, {
				projectBaseline: projectKeyedCaseHistory(scope.appId),
				observe(doc, projectId) {
					if (projectId !== scope.projectId || complete()) return;
					if (doc.appId !== scope.appId)
						throw new Error(
							"The historical case-key fold belongs to a different app.",
						);
					if (previousForms === doc.forms) return;
					previousForms = doc.forms;
					for (const keyScope of heldKeyedScopes(doc)) match(keyScope);
				},
			});
		}
		end = start - 1;
	}
	return [...found.values()];
}

function memberKey(scope: Pick<KeyedCaseScope, "operationUuid" | "caseType">) {
	return JSON.stringify([scope.operationUuid, scope.caseType]);
}

export function keyedCaseOriginRepair(
	archivedIdentities: Readonly<Record<string, unknown>> = {},
) {
	return hqAdoptionRepair({
		format: "hq-keyed-case-origin-1",
		actorId: KEYED_CASE_ORIGIN_REPAIR_ACTOR,
		batchPrefix: KEYED_CASE_ORIGIN_REPAIR_BATCH,
		reason: "Preserve the same keyed case across adopted forms",
		async appIds(tx, appId) {
			const live = await keyedCaseOriginFacts(tx, { appId });
			const ended = await endedCaseKeySources(tx, appId).execute();
			const historic = await historicalCaseKeyImports(tx, appId)
				.clearSelect()
				.clearOrderBy()
				.select("a.id as appId")
				.distinct()
				.execute();
			return [...live.rows, ...ended, ...historic].map((row) => row.appId);
		},
		async recover(tx, coordinate, before) {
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
			if (![...scopes.values()].some(({ needed }) => needed))
				return { doc: before, basisDigest: canonicalJsonDigest([]) };
			const live = await keyedCaseOriginFacts(tx, coordinate);
			const ended = await endedKeyedCaseOriginFacts(tx, coordinate);
			const current = [...live.rows, ...ended.rows];
			const imports = await keyedCaseOriginsFromImportHistory(
				tx,
				before,
				coordinate.projectId,
				coordinate.headSeq,
				archivedIdentities,
			);
			const known = new Set(
				current.map(({ deploymentId, operationUuid }) =>
					JSON.stringify([deploymentId, operationUuid]),
				),
			);
			const rows = [
				...current,
				...imports.evidence.filter(
					({ deploymentId, operationUuid }) =>
						!known.has(JSON.stringify([deploymentId, operationUuid])),
				),
			];
			const facts = keyedCaseOriginFactsSchema.parse({
				rows,
				digest: canonicalJsonDigest({ rows, receipts: imports.receipts }),
			});
			const originRows = facts.rows;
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
			const published = ended.published;
			const olderScopes = new Map<string, readonly KeyedCaseScope[]>(
				imports.scopes,
			);
			const inspected = new Set<string>();
			for (const row of originRows) {
				if (
					!row.baselineRevision ||
					inspected.has(row.deploymentId) ||
					!unknownLegacyRoots.has(targetPrefix(row))
				)
					continue;
				inspected.add(row.deploymentId);
				const novaRevision = safePersistedSequence(row.baselineRevision);
				let referenceDoc = published.get(row.deploymentId);
				if (referenceDoc === undefined) {
					const binding =
						row.referenceFoldSeq &&
						row.baselineDigest &&
						row.baselineRemoteAppId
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
					referenceDoc = reference.doc;
					published.set(row.deploymentId, referenceDoc);
				}
				const referenceScopes = heldKeyedScopes(referenceDoc);
				const visiblePrefixes = new Set(
					referenceScopes.map((scope) =>
						authoredCaseIdPrefix({ appId: row.appId, ...scope }),
					),
				);
				const visibleMembers = new Set(
					[...referenceScopes, ...heldKeyedScopes(before)].map(memberKey),
				);
				const relatedRows = originRows.filter(
					(other) =>
						other.deploymentId === row.deploymentId &&
						unknownLegacyRoots.has(targetPrefix(other)),
				);
				const missingPrefixes = new Set(
					relatedRows
						.filter(
							(other) =>
								!visiblePrefixes.has(other.prefix) &&
								!currentPrefixes.has(other.prefix),
						)
						.map((other) => other.prefix),
				);
				const missingMembers = new Set(
					relatedRows.map(memberKey).filter((key) => !visibleMembers.has(key)),
				);
				olderScopes.set(row.deploymentId, [
					...(olderScopes.get(row.deploymentId) ?? []),
					...(await findHistoricScopes(
						tx,
						{
							appId: row.appId,
							projectId: row.projectId,
							revision: novaRevision,
						},
						missingPrefixes,
						missingMembers,
					)),
				]);
			}
			const unresolved = imports.unresolved.find(({ deploymentId, removed }) =>
				removed.some(
					({ operationUuid, caseType }) =>
						!rows.some(
							(row) =>
								row.deploymentId === deploymentId &&
								row.operationUuid === operationUuid &&
								row.caseType === caseType,
						),
				),
			);
			if (unresolved !== undefined)
				throw new Error(
					`App ${coordinate.appId} needs the earlier target identities for HQ import receipt ${unresolved.receiptId}. Use the identity archive from a matching checkpoint.`,
				);
			return {
				doc: convertKeyedCaseOrigins(
					before,
					facts,
					coordinate,
					published,
					olderScopes,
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
			await sql`LOCK TABLE public.app_deployments, public.app_deployment_resources, public.hq_remote_writes,
			public.app_deployment_baselines, public.app_deployment_keyed_case_ids,
			public.app_deployment_fold_references IN SHARE MODE`.execute(tx);
		},
	});
}

export const {
	apply: applyKeyedCaseOriginRepair,
	scan: scanKeyedCaseOriginRepair,
	verify: verifyKeyedCaseOriginRepair,
} = keyedCaseOriginRepair();
