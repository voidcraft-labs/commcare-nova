import { type Kysely, sql, type Transaction } from "kysely";
import { z } from "zod";
import { readCanonicalFoldInputs } from "@/lib/agent/change-set/baseLoader";
import {
	heldKeyedCasePath,
	retainedKeyedCaseChangeAbsent,
	retainedKeyedCaseIds,
} from "@/lib/commcare/reader/caseManagement/retainedKeyedCaseIds";
import { foldReadableAppChangeHistory } from "@/lib/db/canonicalMutationFold";
import type { AppDatabase } from "@/lib/db/pg";
import { sourceFromBaseline } from "@/lib/deployment/hqChanges/baselineSource";
import {
	DeploymentFoldBindingChangedError,
	loadFoldOperatorReference,
} from "@/lib/deployment/hqChanges/reference";
import { readFoldOperatorBaseline } from "@/lib/deployment/store";
import { isDeploymentServer } from "@/lib/deployment/types";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import type { BlueprintDoc } from "@/lib/domain";
import {
	AUTHORED_CASE_ID_PREFIX_LENGTH,
	authoredCaseIdPrefix,
	isAuthoredCaseIdPrefix,
	KEYED_CASE_ORIGIN_REPAIR_ACTOR,
	KEYED_CASE_ORIGIN_REPAIR_BATCH,
} from "@/lib/domain/caseOperationIdentity";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import { uuidSchema } from "@/lib/domain/uuid";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import {
	caseKeyMember,
	convertKeyedCaseOrigins,
	heldKeyedScopes,
	keyedCaseOriginFactsSchema,
	type RecoveredLegacyCaseKey,
} from "../migrations/step7-keyed-cases";
import { hqAdoptionRepair } from "./hqAdoptionRepair";
import {
	authenticatedShellOpenedAt,
	historicalCaseKeyClaims,
	keyedCaseOriginsFromCheckpoint,
} from "./keyedCaseOriginCheckpoint";
import {
	type CaseKeyProjectAt,
	caseKeyProjectTimeline,
	describeUnreadable,
	KeyedCaseEvidenceNeeded,
	lastPublishedCaseKeyReference,
	projectKeyedCaseHistory,
	readKeyedCaseHistoryAt,
	type UnreadableCaseKeyRange,
} from "./keyedCaseOriginHistory";
import {
	historicalCaseKeyImports,
	keyedCaseOriginsFromImportHistory,
	publishedCaseKeyCandidates,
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
	caseType: z.string(),
	action: z.literal("create"),
	target: z.object({ kind: z.literal("new"), idFrom: uuidSchema }),
	placement: z.object({ kind: z.literal("save-to-case") }),
});

/** Compare just the identity fields. Older fold starts may store a document
 * dialect that the current authoring schema no longer accepts: a start whose
 * forms do not even carry these fields, and a segment of stored edits this
 * release cannot read, leave a gap. A prefix still unfound beside a gap could
 * be held there, so the claim is reported instead of guessed. */
async function findHistoricScopes(
	tx: Transaction<AppDatabase>,
	scope: { appId: string; revision: number },
	projectAt: CaseKeyProjectAt,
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
	const gaps: UnreadableCaseKeyRange[] = [];
	const match = (keyScope: KeyedCaseScope) => {
		const prefix = authoredCaseIdPrefix({ appId: scope.appId, ...keyScope });
		const member = caseKeyMember(keyScope);
		const anchorMatch = prefixes.delete(prefix);
		const memberMatch = members.delete(member);
		if (anchorMatch || memberMatch) found.set(member, keyScope);
	};
	for (const row of rows) {
		const seq = safePersistedSequence(row.seq);
		if (row.project_id !== projectAt(seq))
			throw new Error(
				"The historical case-key snapshot belongs to a different Project.",
			);
		if (row.snapshot_app_id !== scope.appId)
			throw new Error(
				"The historical case-key snapshot belongs to a different app.",
			);
		const snapshotForms = historicForms.safeParse(row.forms);
		if (!snapshotForms.success) {
			gaps.push({
				from: seq,
				through: seq,
				firstRefused: { seq, part: "snapshot", mutationIndex: null },
			});
			continue;
		}
		for (const [formUuid, form] of Object.entries(snapshotForms.data)) {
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
			const outcome = foldReadableAppChangeHistory(inputs, {
				projectBaseline: projectKeyedCaseHistory(scope.appId),
				observe(doc) {
					if (complete()) return;
					if (doc.appId !== scope.appId)
						throw new Error(
							"The historical case-key fold belongs to a different app.",
						);
					if (previousForms === doc.forms) return;
					previousForms = doc.forms;
					for (const keyScope of heldKeyedScopes(doc)) match(keyScope);
				},
			});
			if (outcome.kind === "unreadable")
				gaps.push({
					from: outcome.at.seq,
					through: end,
					firstRefused: outcome.at,
				});
		}
		end = start - 1;
	}
	if (!complete() && gaps.length) {
		const unreadable = mergedRanges(gaps);
		throw new KeyedCaseEvidenceNeeded({
			need: "unreadable-history",
			unreadable,
			detail: `App ${scope.appId} keeps an HQ case key whose original case change Nova could not find before sequence ${scope.revision}, and this version of Nova cannot read the history saved in ${describeUnreadable(unreadable)}. The repair leaves this app as it is.`,
		});
	}
	return [...found.values()];
}

/** Ranges in sequence order, each reported once. */
function mergedRanges(
	ranges: readonly UnreadableCaseKeyRange[],
): UnreadableCaseKeyRange[] {
	const sorted = [...ranges].sort(
		(left, right) => left.from - right.from || left.through - right.through,
	);
	const merged: UnreadableCaseKeyRange[] = [];
	for (const range of sorted) {
		const last = merged.at(-1);
		if (last !== undefined && range.from <= last.through + 1)
			merged[merged.length - 1] = {
				...last,
				through: Math.max(last.through, range.through),
			};
		else merged.push(range);
	}
	return merged;
}

/** The app's recorded legacy case keys. A read-only scan can run before the
 * case-key history schema is installed, as the cutover's identity reader
 * can: a table that does not exist yet holds no recorded keys. */
async function recoveredCaseKeys(tx: Transaction<AppDatabase>, appId: string) {
	const {
		rows: [installed],
	} = await sql<{ exists: boolean }>`
		SELECT to_regclass('public.app_recovered_case_keys') IS NOT NULL AS "exists"
	`.execute(tx);
	if (!installed?.exists) return [];
	return tx
		.selectFrom("app_recovered_case_keys")
		.select([
			"prefix",
			"form_uuid as formUuid",
			"operation_uuid as operationUuid",
			"case_type as caseType",
			"anchor",
		])
		.where("app_id", "=", appId)
		.execute();
}

export function keyedCaseOriginRepair(
	archivedIdentities: Readonly<Record<string, unknown>> = {},
	checkpoint?: Kysely<AppDatabase>,
) {
	return hqAdoptionRepair<readonly RecoveredLegacyCaseKey[]>({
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
			const claims = await historicalCaseKeyClaims(tx, appId)
				.clearSelect()
				.clearOrderBy()
				.select("a.id as appId")
				.distinct()
				.execute();
			return [...live.rows, ...ended, ...historic, ...claims].map(
				(row) => row.appId,
			);
		},
		async recover(tx, coordinate, before) {
			try {
				const scopes = new Map(
					Object.values(before.forms).flatMap((form) =>
						(form.caseOperations ?? []).flatMap((operation) =>
							operation.action === "create" &&
							operation.target.kind === "new" &&
							operation.target.idFrom !== undefined &&
							operation.placement?.kind === "save-to-case"
								? [
										[
											caseKeyMember({
												operationUuid: operation.uuid,
												caseType: operation.caseType,
											}),
											{
												needed:
													operation.placement.keyedCaseOrigin === undefined,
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
				const projectAt = await caseKeyProjectTimeline(tx, coordinate);
				const live = await keyedCaseOriginFacts(tx, coordinate);
				const ended = await endedKeyedCaseOriginFacts(
					tx,
					coordinate,
					projectAt,
				);
				const claims = await historicalCaseKeyClaims(
					tx,
					coordinate.appId,
				).execute();
				const current = [...live.rows, ...ended.rows];
				// The old target ledger omitted a block when HQ used Nova's
				// derived prefix. The confirmed source can still prove it is the
				// currently published key, even when an older prefix was different.
				const observedDerived = new Set<string>();
				const needsPlacement = [...scopes.values()].some(
					({ needed }) => needed,
				);
				for (const claim of claims) {
					if (
						claim.endedAt !== null ||
						claim.baselineOrigin !== "changes" ||
						claim.baselineRevision === null ||
						!isDeploymentServer(claim.server) ||
						!needsPlacement
					)
						continue;
					const revision = safePersistedSequence(claim.baselineRevision);
					if (revision > coordinate.headSeq) continue;
					const baseline = await readFoldOperatorBaseline(
						tx,
						coordinate,
						{ server: claim.server, domain: claim.domain },
						"certificates",
					);
					if (
						baseline?.origin !== "changes" ||
						baseline.novaRevision !== revision ||
						baseline.remoteAppId !== claim.remoteAppId
					)
						continue;
					const reference = await readKeyedCaseHistoryAt(
						tx,
						coordinate.appId,
						revision,
					);
					if (
						reference.snapshot.appId !== coordinate.appId ||
						reference.projectId !== projectAt(revision)
					)
						throw new Error(
							"The reviewed source belongs to a different app or Project.",
						);
					const observed = retainedKeyedCaseIds(
						hydratePersistedBlueprint(reference.snapshot),
						sourceFromBaseline(baseline.source),
						await lastPublishedCaseKeyReference(
							tx,
							coordinate.appId,
							claim.pushedRevision,
							revision,
							projectAt,
						),
					);
					for (const { operationUuid, caseType, prefix } of observed) {
						const member = caseKeyMember({ operationUuid, caseType });
						if (
							scopes.get(member)?.prefix !== prefix ||
							current.some(
								(row) =>
									row.mappingId === claim.mappingId &&
									caseKeyMember(row) === member,
							)
						)
							continue;
						observedDerived.add(JSON.stringify([claim.mappingId, member]));
						current.push({
							appId: coordinate.appId,
							projectId: coordinate.projectId,
							deploymentId: uuidSchema.parse(claim.deploymentId),
							mappingId: uuidSchema.parse(claim.mappingId),
							mappingToken: uuidSchema.parse(claim.mappingToken),
							ownership:
								claim.ownership === "nova-created" ? "nova-created" : "adopted",
							baselineDigest: baseline.sourceDigest,
							baselineRevision: String(revision),
							baselineRemoteAppId: baseline.remoteAppId,
							referenceFoldSeq: null,
							operationUuid,
							caseType,
							prefix,
						});
					}
				}

				const checkpointFacts =
					checkpoint && claims.length
						? await keyedCaseOriginsFromCheckpoint(
								tx,
								checkpoint,
								claims,
								coordinate.headSeq,
								projectAt,
							)
						: undefined;
				const imports = await keyedCaseOriginsFromImportHistory(
					tx,
					before,
					coordinate.projectId,
					coordinate.headSeq,
					projectAt,
					archivedIdentities,
				);
				const witnesses = new Set<string>();
				const additionalRows = [];
				for (const row of [
					...imports.evidence,
					...(checkpointFacts?.rows ?? []),
				].sort((left, right) =>
					right.priorObservedAt.localeCompare(left.priorObservedAt),
				)) {
					const key = JSON.stringify([
						row.mappingId,
						caseKeyMember(row),
						row.prefix,
						row.priorObservedAt,
					]);
					if (witnesses.has(key)) continue;
					witnesses.add(key);
					additionalRows.push(row);
				}
				const rows = [...current, ...additionalRows];
				const known = new Set(
					rows.map((row) =>
						JSON.stringify([row.mappingId, caseKeyMember(row)]),
					),
				);
				const facts = keyedCaseOriginFactsSchema.parse({
					rows,
					digest: canonicalJsonDigest({ rows, receipts: imports.receipts }),
				});
				const originRows = facts.rows;
				const targetPrefix = (row: (typeof originRows)[number]) =>
					JSON.stringify([row.mappingId, row.prefix]);
				const currentPrefixes = new Set(
					[...scopes.values()].map(({ prefix }) => prefix),
				);
				const missing = new Set(
					originRows
						.filter((row) => !scopes.has(caseKeyMember(row)))
						.map(targetPrefix),
				);
				const unknownLegacyRoots = new Set(
					originRows
						.filter(
							(row) =>
								scopes.get(caseKeyMember(row))?.needed &&
								(missing.has(targetPrefix(row)) ||
									!currentPrefixes.has(row.prefix)),
						)
						.map(targetPrefix),
				);
				const published = ended.published;
				const olderScopes = new Map<string, readonly KeyedCaseScope[]>(
					imports.scopes,
				);
				for (const [mappingId, doc] of checkpointFacts?.published ?? [])
					olderScopes.set(mappingId, [
						...(olderScopes.get(mappingId) ?? []),
						...heldKeyedScopes(doc),
					]);
				const inspected = new Set<string>();
				for (const row of originRows) {
					if (
						!row.baselineRevision ||
						inspected.has(row.mappingId) ||
						!unknownLegacyRoots.has(targetPrefix(row))
					)
						continue;
					inspected.add(row.mappingId);
					const novaRevision = safePersistedSequence(row.baselineRevision);
					let referenceDoc = published.get(row.mappingId);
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
						// The certified comparison carries the publication across a
						// later fold baseline. Where none does (no certificate at the
						// app's latest baseline, a Project move, or a later migration
						// the comparison cannot take), the publication's keyed case
						// changes are the document at its own revision, read as far
						// as this release can: unreadable history there is reported.
						const reference = await loadFoldOperatorReference(tx, {
							appId: row.appId,
							novaRevision,
							headSeq: coordinate.headSeq,
							binding,
						}).catch((error: unknown) => {
							if (error instanceof DeploymentFoldBindingChangedError)
								return undefined;
							throw error;
						});
						if (reference?.kind === "ok") {
							if (reference.projectId !== row.projectId)
								throw new Error(
									"The original case-key publication cannot be compared.",
								);
							referenceDoc = reference.doc;
						} else {
							const historical = await readKeyedCaseHistoryAt(
								tx,
								row.appId,
								novaRevision,
							);
							if (
								historical.snapshot.appId !== row.appId ||
								historical.projectId !== projectAt(novaRevision)
							)
								throw new Error(
									"The original case-key publication belongs to a different app or Project.",
								);
							referenceDoc = hydratePersistedBlueprint(historical.snapshot);
						}
						published.set(row.mappingId, referenceDoc);
					}
					const referenceScopes = heldKeyedScopes(referenceDoc);
					const visiblePrefixes = new Set(
						referenceScopes.map((scope) =>
							authoredCaseIdPrefix({ appId: row.appId, ...scope }),
						),
					);
					const visibleMembers = new Set(
						[...referenceScopes, ...heldKeyedScopes(before)].map(caseKeyMember),
					);
					const relatedRows = originRows.filter(
						(other) =>
							other.mappingId === row.mappingId &&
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
						relatedRows
							.map(caseKeyMember)
							.filter((key) => !visibleMembers.has(key)),
					);
					olderScopes.set(row.mappingId, [
						...(olderScopes.get(row.mappingId) ?? []),
						...(await findHistoricScopes(
							tx,
							{
								appId: row.appId,
								revision: novaRevision,
							},
							projectAt,
							missingPrefixes,
							missingMembers,
						)),
					]);
				}
				const unresolved = imports.unresolved.find(({ mappingId, removed }) =>
					removed.some(
						({ operationUuid, caseType }) =>
							!rows.some(
								(row) =>
									row.mappingId === mappingId &&
									row.operationUuid === operationUuid &&
									row.caseType === caseType,
							),
					),
				);
				if (unresolved !== undefined)
					throw new KeyedCaseEvidenceNeeded({
						need: "identity-archive",
						receiptId: unresolved.receiptId,
						detail: `App ${coordinate.appId} needs the earlier target identities for HQ import receipt ${unresolved.receiptId}. Use the identity archive from a matching checkpoint.`,
					});
				// A take from HQ can replace a claim's source without sending an import.
				// Local edits after its last possible read cannot supply its membership.
				const readRevisions = new Map<string, number>();
				for (const claim of claims) {
					if (claim.reviewedNovaRevision !== null) {
						readRevisions.set(
							claim.mappingId,
							safePersistedSequence(claim.reviewedNovaRevision),
						);
						continue;
					}
					if (claim.baselineOrigin === "read") continue;
					if (
						claim.baselineOrigin === "changes" &&
						claim.baselineRevision !== null
					) {
						readRevisions.set(
							claim.mappingId,
							safePersistedSequence(claim.baselineRevision),
						);
						continue;
					}
					if (claim.rotatedAt !== null) {
						// Older binaries erased the exact taken revision at release.
						// The last rotation bounds that lost read, including one
						// that kept the already matching local app revision.
						const endOfRotationMillisecond = sql<Date>`${claim.rotatedAt}::timestamptz + interval '1 millisecond'`;
						const lastBeforeRelease = await tx
							.selectFrom((eb) =>
								eb
									.selectFrom("app_changes")
									.select("seq")
									.where("app_id", "=", coordinate.appId)
									.where("ts", "<", endOfRotationMillisecond)
									.unionAll(
										eb
											.selectFrom("app_change_fold_baselines")
											.select("seq")
											.where("app_id", "=", coordinate.appId)
											.where("created_at", "<", endOfRotationMillisecond),
									)
									.as("before_rotation"),
							)
							.where("seq", "<=", coordinate.headSeq)
							.select(({ fn }) => fn.max("seq").as("seq"))
							.executeTakeFirstOrThrow();
						if (lastBeforeRelease.seq !== null) {
							readRevisions.set(
								claim.mappingId,
								safePersistedSequence(lastBeforeRelease.seq),
							);
							continue;
						}
					}
					if (claim.startedAt === null) continue;
					const earliest = claim.startedAt;
					const latest = claim.endedAt;
					const lastTake = await tx
						.selectFrom("app_changes")
						.select("seq")
						.where("app_id", "=", coordinate.appId)
						.where("kind", "=", "hq-changes")
						.where("ts", ">=", earliest)
						.where(
							"seq",
							"<=",
							claim.baselineRevision === null
								? coordinate.headSeq
								: Math.min(
										coordinate.headSeq,
										safePersistedSequence(claim.baselineRevision),
									),
						)
						.$if(latest !== null, (query) =>
							query.where("ts", "<=", latest as Date),
						)
						.orderBy("seq", "desc")
						.executeTakeFirst();
					if (lastTake !== undefined)
						readRevisions.set(
							claim.mappingId,
							safePersistedSequence(lastTake.seq),
						);
				}
				const excluded = [];
				if (readRevisions.size) {
					const anchored = new Set(
						originRows.map(({ mappingId, prefix }) =>
							JSON.stringify([mappingId, prefix]),
						),
					);
					const histories = new Map<
						string,
						Awaited<ReturnType<typeof publishedCaseKeyCandidates>>
					>();
					const walkedPrefixes = new Set<string>();
					const claimGaps: UnreadableCaseKeyRange[] = [];
					const prefixes = new Set<string>();
					const unprovenKeys = new Set<string>();
					const liveScopes = heldKeyedScopes(before);
					for (const claim of claims) {
						const { mappingId } = claim;
						const revision = readRevisions.get(mappingId);
						if (revision === undefined) continue;
						const mapped = current.filter((row) => row.mappingId === mappingId);
						for (const scope of liveScopes) {
							const member = caseKeyMember(scope);
							const historical = scopes.get(member);
							const override = mapped.find(
								(row) => caseKeyMember(row) === member,
							);
							if (
								!historical?.needed ||
								override === undefined ||
								(override.prefix === historical.prefix &&
									!observedDerived.has(JSON.stringify([mappingId, member]))) ||
								additionalRows.some(
									(row) =>
										row.mappingId === mappingId &&
										caseKeyMember(row) === member &&
										row.priorFromInitialClaim,
								)
							)
								continue;
							// The current ledger records what HQ uses now. An older
							// Preview case could belong to a different namespace.
							unprovenKeys.add(historical.prefix);
						}
						const shellOpenedAt = await authenticatedShellOpenedAt(tx, claim);
						const first =
							shellOpenedAt === undefined
								? undefined
								: await tx
										.selectFrom("app_changes")
										.select("seq")
										.where("app_id", "=", coordinate.appId)
										.where("ts", "<", sql<Date>`${shellOpenedAt}::timestamptz`)
										.where("seq", "<=", revision)
										.orderBy("seq", "desc")
										.executeTakeFirst();
						const firstRevision =
							first === undefined ? 0 : safePersistedSequence(first.seq);
						const comparison = checkpointFacts?.comparisons.get(mappingId);
						const earlierOperations = new Set<string>();
						let currentSource:
							| ReturnType<typeof sourceFromBaseline>
							| undefined;
						let currentDigest: string | undefined;
						// An older Nova-only case change can be ruled out only when the two
						// observed HQ saves cover its lifetime without an unseen save.
						if (
							comparison !== undefined &&
							comparison.revision < revision &&
							claim.baselineOrigin === "changes" &&
							claim.baselineRevision !== null &&
							safePersistedSequence(claim.baselineRevision) === revision &&
							claim.baselineReviewedVersion !== null &&
							safePersistedSequence(claim.baselineReviewedVersion) ===
								comparison.version + 1 &&
							isDeploymentServer(claim.server)
						) {
							const baseline = await readFoldOperatorBaseline(
								tx,
								coordinate,
								{ server: claim.server, domain: claim.domain },
								"certificates",
							);
							if (
								baseline?.origin === "changes" &&
								baseline.remoteAppId === claim.remoteAppId &&
								baseline.novaRevision === revision
							) {
								const earlier = await publishedCaseKeyCandidates(
									tx,
									coordinate.appId,
									projectAt,
									comparison.revision,
									(doc) => {
										for (const form of Object.values(doc.forms))
											for (const operation of form.caseOperations ?? [])
												earlierOperations.add(operation.uuid);
									},
									firstRevision,
								);
								// A case change held only in an unreadable segment could
								// be older than it looks: rule nothing out beside one.
								if (!earlier.gaps.length) {
									currentSource = sourceFromBaseline(baseline.source);
									currentDigest = baseline.sourceDigest;
								}
							}
						}
						const historyKey = JSON.stringify([firstRevision, revision]);
						let candidates = histories.get(historyKey);
						if (candidates === undefined) {
							candidates = await publishedCaseKeyCandidates(
								tx,
								coordinate.appId,
								projectAt,
								revision,
								undefined,
								firstRevision,
							);
							histories.set(historyKey, candidates);
						}
						const historical = candidates.scopes;
						for (const scope of historical)
							walkedPrefixes.add(
								authoredCaseIdPrefix({ appId: coordinate.appId, ...scope }),
							);
						claimGaps.push(...candidates.gaps);
						if (candidates.gaps.length) currentSource = undefined;
						const missingScopes = historical.filter((scope) => {
							const member = caseKeyMember(scope);
							return (
								!scopes.has(member) &&
								!known.has(JSON.stringify([mappingId, member]))
							);
						});
						const paths = new Map<
							string,
							Map<string, readonly string[] | undefined>
						>();
						if (currentSource !== undefined) {
							for (const scope of missingScopes)
								if (!earlierOperations.has(scope.operationUuid))
									paths.set(JSON.stringify(scope), new Map());
							if (paths.size) {
								const traced = await publishedCaseKeyCandidates(
									tx,
									coordinate.appId,
									projectAt,
									revision,
									(doc, held) => {
										for (const scope of held) {
											const found = paths.get(JSON.stringify(scope));
											if (!found) continue;
											const path = heldKeyedCasePath(doc, scope);
											found.set(JSON.stringify(path ?? null), path);
										}
									},
									firstRevision,
								);
								if (traced.gaps.length) paths.clear();
							}
						}
						for (const scope of missingScopes) {
							const found = paths.get(JSON.stringify(scope));
							if (
								comparison !== undefined &&
								currentSource !== undefined &&
								found !== undefined &&
								!found.has("null")
							) {
								const exact = [...found.values()].filter(
									(path) => path !== undefined,
								);
								if (
									exact.length > 0 &&
									[comparison.source, currentSource].every((source) =>
										retainedKeyedCaseChangeAbsent(
											source,
											coordinate.appId,
											scope.formUuid,
											exact,
										),
									)
								) {
									excluded.push({
										mappingId,
										scope,
										paths: [...found.keys()].sort(),
										revision,
										digest: currentDigest,
										version: comparison.version + 1,
										previousRevision: comparison.revision,
										previousDigest: comparison.digest,
										previousVersion: comparison.version,
									});
									continue;
								}
							}
							const prefix = authoredCaseIdPrefix({
								appId: coordinate.appId,
								...scope,
							});
							if (!anchored.has(JSON.stringify([mappingId, prefix])))
								prefixes.add(prefix);
						}
					}
					const unreadable = mergedRanges(claimGaps);
					if (prefixes.size || unprovenKeys.size || unreadable.length) {
						const {
							rows: [ledger],
						} = await sql<{ schema: string }>`
							SELECT n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
							WHERE c.oid = coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'))
						`.execute(tx);
						if (!ledger)
							throw new Error(
								"The case-key recovery scan could not find the case table.",
							);
						// Beside an unreadable segment every stored prefix is read, so
						// one that no known case change accounts for can be counted.
						const { rows: stored } = await sql<{ prefix: string }>`
							SELECT DISTINCT left(case_id, ${AUTHORED_CASE_ID_PREFIX_LENGTH}) AS prefix
								FROM ${sql.id(ledger.schema, "cases")}
								WHERE app_id = ${coordinate.appId} AND project_id = ${coordinate.projectId}
								AND (${unreadable.length > 0} OR left(case_id, ${AUTHORED_CASE_ID_PREFIX_LENGTH}) = ANY(${[...new Set([...prefixes, ...unprovenKeys])]}::text[]))
						`.execute(tx);
						if (stored.some(({ prefix }) => unprovenKeys.has(prefix)))
							throw new KeyedCaseEvidenceNeeded({
								need: "original-source",
								detail: `App ${coordinate.appId} has existing cases for a form whose HQ key may have changed. Supply the original HQ source or a verified identity archive before repairing its case identity.`,
							});
						if (stored.some(({ prefix }) => prefixes.has(prefix)))
							throw new KeyedCaseEvidenceNeeded({
								need: "checkpoint",
								detail: `App ${coordinate.appId} has cases written by a removed case change. Supply a verified checkpoint with its original HQ source.`,
							});
						if (unreadable.length) {
							const recoveredPrefixes = await recoveredCaseKeys(
								tx,
								coordinate.appId,
							);
							const attributed = new Set([
								...currentPrefixes,
								...walkedPrefixes,
								...originRows.map((row) => row.prefix),
								...recoveredPrefixes.map((row) => row.prefix),
								...[...imports.scopes.values()].flatMap((held) =>
									held.map((scope) =>
										authoredCaseIdPrefix({ appId: coordinate.appId, ...scope }),
									),
								),
								...Object.values(before.forms).flatMap((form) =>
									(form.caseOperations ?? []).flatMap((operation) =>
										operation.action === "create" &&
										operation.placement?.kind === "save-to-case" &&
										operation.placement.keyedCaseOrigin !== undefined
											? [operation.placement.keyedCaseOrigin.prefix]
											: [],
									),
								),
							]);
							const unattributed = stored.filter(
								({ prefix }) =>
									isAuthoredCaseIdPrefix(prefix) && !attributed.has(prefix),
							).length;
							// A case change held only in the unreadable segment matters
							// here only through cases written under a prefix that no
							// case change Nova can read accounts for.
							if (unattributed > 0)
								throw new KeyedCaseEvidenceNeeded({
									need: "unreadable-history",
									unreadable,
									unattributedCasePrefixes: unattributed,
									detail: `App ${coordinate.appId} has existing cases under ${unattributed} case-ID ${unattributed === 1 ? "prefix" : "prefixes"} that no case change Nova can read accounts for, and this version of Nova cannot read the history saved in ${describeUnreadable(unreadable)}. The repair leaves this app as it is.`,
								});
						}
					}
				}
				let recovered: readonly RecoveredLegacyCaseKey[] = [];
				const doc = convertKeyedCaseOrigins(
					before,
					facts,
					coordinate,
					published,
					olderScopes,
					(keys) => {
						recovered = keys;
					},
				);
				const stored = recovered.length
					? await recoveredCaseKeys(tx, coordinate.appId)
					: [];
				const storedKeys = new Set(
					stored.map((row) =>
						JSON.stringify([
							row.prefix,
							row.formUuid,
							row.operationUuid,
							row.caseType,
						]),
					),
				);
				const pending = recovered.filter(
					({ prefix, scope }) =>
						!storedKeys.has(
							JSON.stringify([
								prefix,
								scope.formUuid,
								scope.operationUuid,
								scope.caseType,
							]),
						),
				);
				return {
					doc,
					basisDigest: canonicalJsonDigest({
						originFacts: facts.digest,
						excluded,
						recovered,
					}),
					...(pending.length && { pendingEvidence: pending }),
				};
			} catch (error) {
				// One app's missing evidence is reported beside the plan; the scan
				// goes on to the next app.
				if (error instanceof KeyedCaseEvidenceNeeded)
					return { needsEvidence: error.need };
				throw error;
			}
		},
		async recordEvidence(tx, appId, recovered) {
			await tx
				.insertInto("app_recovered_case_keys")
				.values(
					recovered.map(({ prefix, scope, anchor }) => ({
						app_id: appId,
						prefix,
						anchor,
						form_uuid: scope.formUuid,
						operation_uuid: scope.operationUuid,
						case_type: scope.caseType,
					})),
				)
				.onConflict((conflict) => conflict.doNothing())
				.execute();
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
