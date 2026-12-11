import { type SqlBool, sql, type Transaction } from "kysely";
import { readCanonicalFoldInputs } from "@/lib/agent/change-set/baseLoader";
import { foldReadableAppChangeHistory } from "@/lib/db/canonicalMutationFold";
import type { AppDatabase } from "@/lib/db/pg";
import { readCutoverTargetIdentityRows } from "@/lib/deployment/store";
import {
	canonicalTargetIdentity,
	type TargetIdentity,
	targetIdentityReceiptDigest,
} from "@/lib/deployment/targetIdentity";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import type { BlueprintDoc } from "@/lib/domain";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import {
	caseKeyMember,
	heldKeyedScopes,
} from "../migrations/step7-keyed-cases";
import {
	type CaseKeyProjectAt,
	describeUnreadable,
	KeyedCaseEvidenceNeeded,
	projectKeyedCaseHistory,
	type UnreadableCaseKeyRange,
} from "./keyedCaseOriginHistory";
import { caseKeysFromImportReceipt } from "./keyedCaseOriginReceipt";

export function historicalCaseKeyImports(
	tx: Transaction<AppDatabase>,
	appId?: string,
) {
	// A Project move updates the deployment, while the receipt still names
	// the Project that authorized the write. The canonical fold checks that
	// historical Project at the admitted revision below.
	return tx
		.selectFrom("hq_remote_writes as w")
		.innerJoin("app_deployments as d", (join) =>
			join
				.onRef("d.id", "=", "w.deployment_id")
				.onRef("d.app_id", "=", "w.app_id")
				.onRef("d.server", "=", "w.server")
				.onRef("d.domain", "=", "w.domain"),
		)
		.innerJoin("apps as a", (join) =>
			join
				.onRef("a.id", "=", "d.app_id")
				.onRef("a.project_id", "=", "d.project_id"),
		)
		.innerJoin("app_deployment_resources as r", (join) =>
			join
				.onRef("r.deployment_id", "=", "d.id")
				.onRef("r.nova_resource_id", "=", "w.app_id")
				.onRef("r.server", "=", "w.server")
				.onRef("r.domain", "=", "w.domain")
				.onRef("r.remote_id", "=", "w.resource_id")
				.on(
					sql<SqlBool>`w.claim_generation IS NOT NULL AND (
						coalesce(r.claim_generation, r.id) = w.claim_generation OR
						(uuid_extract_timestamp(r.id) <= w.opened_at
						AND (r.superseded_at IS NULL OR w.opened_at <= r.superseded_at))
					)`,
				),
		)
		.leftJoin("app_deployment_baselines as b", "b.deployment_id", "d.id")
		.where("r.kind", "=", "app")
		.where("r.ownership", "in", ["adopted", "nova-created"])
		.where("w.resource_kind", "=", "app")
		.where("w.write_kind", "=", "import")
		.where("w.accepted_remote_revision", "is not", null)
		.where("w.identity_digest", "is not", null)
		.where((eb) =>
			eb.or([
				eb.and([
					eb("r.superseded_at", "is not", null),
					eb("r.ended_reason", "in", ["stopped", "claimed-elsewhere"]),
				]),
				eb.and([
					eb("r.superseded_at", "is", null),
					eb("b.source_digest", "is not", null),
					eb("b.nova_revision", "is not", null),
					eb("b.remote_app_id", "=", eb.ref("w.resource_id")),
					eb("w.opened_at", "<", eb.ref("b.observed_at")),
				]),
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
			"w.project_id as receiptProjectId",
			"d.id as deploymentId",
			"d.server",
			"r.id as mappingId",
			"r.push_token as mappingToken",
			"r.ownership",
			"r.superseded_at as endedAt",
			"w.id as receiptId",
			"w.identity_digest as identityDigest",
			sql<SqlBool>`w.review_generation IS NULL AND w.claim_generation = r.id`.as(
				"initialClaim",
			),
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
	projectAt: CaseKeyProjectAt,
	archivedIdentities: Readonly<Record<string, unknown>>,
) {
	const live = new Set(heldKeyedScopes(doc).map(caseKeyMember));
	const evidence = [];
	const scopes = new Map<string, ReturnType<typeof heldKeyedScopes>>();
	const unresolved = [];
	const receipts = [];
	const coordinates = new Map<
		number,
		Awaited<ReturnType<typeof publishedCaseKeyCandidates>>
	>();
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
		if (row.receiptProjectId !== projectAt(revision))
			throw new Error(
				"The prior case-key import belongs to a different Project.",
			);
		let candidates = coordinates.get(revision);
		if (candidates === undefined) {
			candidates = await publishedCaseKeyCandidates(
				tx,
				doc.appId,
				projectAt,
				revision,
			);
			coordinates.set(revision, candidates);
		}
		const { scopes: historical, gaps } = candidates;
		if (historical.length === 0 && !gaps.length) continue;
		const removed = historical.filter(
			(scope) => !live.has(caseKeyMember(scope)),
		);
		const archive = Object.hasOwn(archivedIdentities, row.receiptId)
			? archivedIdentities[row.receiptId]
			: undefined;
		if (!removed.length && archive === undefined && !gaps.length) continue;
		const identity = await readCutoverTargetIdentityRows(tx, row.deploymentId, {
			appId: doc.appId,
			server: row.server,
		});
		// A scope held only inside an unreadable segment is unknown. The
		// receipt still settles the claim when the target identity it
		// authenticated is the one held now: nothing was removed since.
		if (
			gaps.length &&
			targetIdentityReceiptDigest(canonicalTargetIdentity(identity)) ===
				row.identityDigest
		)
			continue;
		if (
			archive !== undefined &&
			canonicalJsonDigest(archive) !== row.identityDigest
		)
			throw new Error(
				`The archived target identities do not match HQ receipt ${row.receiptId}.`,
			);
		const witnessed = (key: { operationUuid: string; caseType: string }) =>
			historical.some(
				(scope) =>
					scope.operationUuid === key.operationUuid &&
					scope.caseType === key.caseType,
			);
		if (
			gaps.length &&
			archive !== undefined &&
			(archive as TargetIdentity).keyedCaseIds.some(
				(key) => !witnessed(key) && !live.has(caseKeyMember(key)),
			)
		)
			throw new KeyedCaseEvidenceNeeded({
				need: "unreadable-history",
				receiptId: row.receiptId,
				unreadable: gaps,
				detail: `App ${doc.appId}'s HQ import receipt ${row.receiptId} names a case change that only the edits saved in ${describeUnreadable(gaps)} could hold, and this version of Nova cannot read them. The repair leaves this app as it is.`,
			});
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
				: (archive as TargetIdentity).keyedCaseIds.filter(witnessed);
		if (keys === undefined) {
			// A reconstruction the receipt's digest proves needs no history
			// beyond what was read. Without one, a scope held only in an
			// unreadable segment could be what is missing.
			if (gaps.length)
				throw new KeyedCaseEvidenceNeeded({
					need: "identity-archive",
					receiptId: row.receiptId,
					unreadable: gaps,
					detail: `App ${doc.appId} needs the earlier target identities for HQ import receipt ${row.receiptId}: this version of Nova cannot read the edits saved in ${describeUnreadable(gaps)}, and the receipt's identities differ from today's. Use the identity archive from a matching checkpoint.`,
				});
			// A retired-only group can still be recovered from an exact receipt.
			// If its identities cannot be reconstructed, the removed-case scan
			// checks for stored case rows before requiring a checkpoint.
			if (removed.length !== historical.length)
				unresolved.push({
					receiptId: row.receiptId,
					mappingId: row.mappingId,
					removed,
				});
			continue;
		}
		if (!keys.length) continue;
		scopes.set(row.mappingId, [
			...(scopes.get(row.mappingId) ?? []),
			...historical,
		]);
		receipts.push({
			id: row.receiptId,
			identityDigest: row.identityDigest,
			currentSourceDigest: row.currentSourceDigest,
			revision,
		});
		for (const key of keys) {
			evidence.push({
				appId: doc.appId,
				projectId,
				deploymentId: row.deploymentId,
				mappingId: row.mappingId,
				mappingToken: row.mappingToken,
				ownership: row.ownership,
				...(row.endedAt !== null && { ended: true as const }),
				baselineDigest: row.identityDigest,
				priorObservedAt: new Date(row.admittedAt).toISOString(),
				...(row.initialClaim && { priorFromInitialClaim: true as const }),
				...key,
			});
		}
	}
	return { evidence, scopes, unresolved, receipts };
}

/** Admission follows compilation. An edit between them may already have
 * removed a member. The receipt digest selects the prior target identity;
 * an admission timestamp only bounds the local history it could have used.
 *
 * Every fold baseline's document and every stored edit this release can read
 * contributes its scopes. A segment it cannot read past is returned as a gap:
 * a scope held only inside it is unknown, and each caller decides whether its
 * claim depends on that. */
export async function publishedCaseKeyCandidates(
	tx: Transaction<AppDatabase>,
	appId: string,
	projectAt: CaseKeyProjectAt,
	revision: number,
	observe?: (
		doc: BlueprintDoc,
		scopes: readonly ReturnType<typeof heldKeyedScopes>[number][],
	) => void,
	firstRevision = 0,
): Promise<{
	readonly scopes: ReturnType<typeof heldKeyedScopes>;
	readonly gaps: readonly UnreadableCaseKeyRange[];
}> {
	const boundaries = await tx
		.selectFrom("app_change_fold_baselines")
		.where("app_id", "=", appId)
		.where("seq", "<=", revision)
		.select("seq")
		.orderBy("seq", "desc")
		.execute();
	const scopes = new Map<string, ReturnType<typeof heldKeyedScopes>[number]>();
	const gaps: UnreadableCaseKeyRange[] = [];
	let edge = revision;
	if (firstRevision > 0 && firstRevision <= revision) {
		// An unreadable start lies inside a segment the walk below reports.
		const start = foldReadableAppChangeHistory(
			await readCanonicalFoldInputs(tx, { appId, seq: firstRevision }),
			{ projectBaseline: projectKeyedCaseHistory(appId) },
		);
		if (start.kind === "read") {
			if (
				start.result.snapshot.appId !== appId ||
				start.result.projectId !== projectAt(firstRevision)
			)
				throw new Error(
					"The case-key claim begins in a different app or Project.",
				);
			const held = heldKeyedScopes(start.result.snapshot);
			observe?.(hydratePersistedBlueprint(start.result.snapshot), held);
			for (const scope of held) scopes.set(JSON.stringify(scope), scope);
		}
	}
	for (const { seq } of boundaries) {
		if (edge < firstRevision) break;
		let previous: BlueprintDoc["forms"] | undefined;
		const inputs = await readCanonicalFoldInputs(tx, { appId, seq: edge });
		if (inputs.baselineProjectId !== projectAt(safePersistedSequence(seq)))
			throw new Error(
				"The case-key fold baseline belongs to a different Project.",
			);
		const result = foldReadableAppChangeHistory(inputs, {
			projectBaseline: projectKeyedCaseHistory(appId),
			observe(snapshot, _project, seq) {
				if (seq < firstRevision) return;
				if (snapshot.appId !== appId)
					throw new Error("The case-key history belongs to a different app.");
				if (snapshot.forms === previous) return;
				previous = snapshot.forms;
				const heldScopes = heldKeyedScopes(snapshot);
				observe?.(snapshot, heldScopes);
				for (const scope of heldScopes)
					scopes.set(JSON.stringify(scope), scope);
			},
		});
		if (result.kind === "unreadable")
			gaps.push({
				from: Math.max(result.at.seq, firstRevision),
				through: edge,
				firstRefused: result.at,
			});
		else if (result.result.projectId !== projectAt(edge))
			throw new Error("The case-key fold ended in a different Project.");
		edge = safePersistedSequence(seq) - 1;
	}
	return { scopes: [...scopes.values()], gaps: gaps.reverse() };
}
