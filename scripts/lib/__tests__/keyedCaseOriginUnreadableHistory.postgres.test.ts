/**
 * The case-key scan over history this release cannot read.
 *
 * Production's `app_changes` is permanent and holds edits saved under earlier
 * mutation schemas, behind each app's later fold baselines. The scan walks back
 * through those baselines to find the case keys a later publication removed.
 * Each app here has two fold baselines with a stored batch between them that
 * this release refuses (a retired mutation kind deep inside a large batch), and
 * an HQ import receipt admitted after the second baseline, or a publication
 * behind the second baseline that no certified comparison carries across it.
 * One scan over all of them completes: an app whose claim needs nothing from
 * the unreadable range is clean, a claim whose evidence lies in the readable
 * range is planned and repaired, and a claim that needs the unreadable range
 * (or whose receipt the readable range cannot rebuild) is named beside the
 * plan with that range and is never applied.
 */

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import {
	writeEarlierReleaseBatch,
	writeHorizonOverSavedApp,
} from "@/lib/agent/change-set/__tests__/foldHorizonFixture";
import { planPlacements } from "@/lib/commcare/placement";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { commitGuardedBatch, loadApp } from "@/lib/db/apps";
import { OWNERSHIP } from "@/lib/deployment/__tests__/adoptedBirth";
import { normalizeHqAppSource } from "@/lib/deployment/hqSourceBaseline";
import { servedHqApp } from "@/lib/deployment/reading/__tests__/servedHqApp";
import {
	admitAppWrite,
	readTargetIdentity,
	recordImportAcknowledgement,
	settleRemoteWrites,
} from "@/lib/deployment/store";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import type { BlueprintDoc } from "@/lib/domain";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import { literal, term } from "@/lib/domain/expression";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { keyedCaseOriginRepair } from "../keyedCaseOriginRepair";
import { repairAuthoringBaseline } from "../repairAuthoringBaselines";

const h = setupAppStateTestDb("hq_keyed_unreadable_", {
	authSchema: "migrated",
	poolMax: 2,
});
const actor = "keyed-history-builder";
const project = "keyed-history-project";
const target = { server: "production", domain: "synthetic-samples" } as const;
const forms = ["start", "continue"].map((id) => ({
	id,
	formUuid: testUuid(`history form ${id}`),
	fieldUuid: testUuid(`history answer ${id}`),
	operationUuid: testUuid(`history operation ${id}`),
}));
const scopeOf = ({ formUuid, operationUuid }: (typeof forms)[number]) => ({
	formUuid,
	operationUuid,
	caseType: "sample",
});
/** The refused mutation's position inside its stored batch. */
const REFUSED_INDEX = 23;

function fixture(): BlueprintDoc {
	const doc = buildDoc(
		{
			caseTypes: [{ name: "sample", properties: [] }],
			modules: [
				{
					name: "Samples",
					forms: forms.map(({ id, formUuid, fieldUuid }) => ({
						name: id,
						uuid: formUuid,
						type: "survey",
						fields: [
							f({
								uuid: fieldUuid,
								id: "key",
								kind: "text",
								label: "Sample code",
							}),
						],
					})),
				},
			],
		},
		(doc) => {
			for (const { formUuid, fieldUuid, operationUuid } of forms)
				doc.forms[formUuid].caseOperations = [
					{
						uuid: operationUuid,
						id: "save_sample",
						action: "create",
						caseType: "sample",
						target: { kind: "new", idFrom: fieldUuid },
						name: term(literal(doc.forms[formUuid].name)),
					},
				];
		},
	);
	for (const { formUuid, operationUuid } of forms) {
		const hold = planPlacements(doc, formUuid).placements.get(
			operationUuid,
		)?.placement;
		const operation = doc.forms[formUuid].caseOperations?.[0];
		if (!operation || hold?.kind !== "save-to-case")
			throw new Error("The history fixture needs a Save to Case placement.");
		operation.placement = hold;
	}
	return doc;
}

function publishedSource(doc: BlueprintDoc, caseIdPrefix: string) {
	const { source } = servedHqApp(doc, 1, (xml) =>
		Object.values(doc.forms).reduce((text, form) => {
			const change = form.caseOperations?.[0];
			if (!change?.caseType) return text;
			return text.replaceAll(
				authoredCaseIdPrefix({
					appId: doc.appId,
					formUuid: form.uuid,
					operationUuid: change.uuid,
					caseType: change.caseType,
				}),
				caseIdPrefix,
			);
		}, xml),
	);
	if (typeof source.body !== "string")
		throw new Error("Missing the HQ source.");
	const normalized = normalizeHqAppSource(JSON.parse(source.body));
	if ("malformed" in normalized)
		throw new Error(`The published source is missing ${normalized.malformed}.`);
	return normalized.text;
}

/**
 * The app's history: its first fold baseline, a readable edit, then one
 * stored batch this release refuses, then a second fold baseline at the head.
 * Returns the refused batch's sequence and the second baseline's.
 */
async function historyWithUnreadableSegment(appId: string) {
	await repairAuthoringBaseline(appId);
	await commitGuardedBatch({
		appId,
		actorUserId: actor,
		expectedProjectId: project,
		kind: "autosave",
		batchId: testUuid(`readable edit ${appId}`),
		mutations: admitMutationBatch([
			{ kind: "setAppName", name: "Samples in the field" },
		]),
	});
	const refused = await writeEarlierReleaseBatch(
		h.db(),
		appId,
		Array.from({ length: 30 }, (_, index) =>
			index === REFUSED_INDEX
				? { kind: "setConnectType", connectType: "learn" }
				: { kind: "setAppName", name: "Samples in the field" },
		),
		actor,
	);
	const horizon = await writeHorizonOverSavedApp(h.db(), appId);
	return { refused, horizon };
}

/** An adopted HQ app claim with its read baseline and keyed ledger rows. */
async function adopted(
	appId: string,
	novaRevision: number,
	remoteAppId: string,
	keyed: ReadonlyMap<string, string>,
) {
	const db = h.db();
	const source = JSON.stringify({ name: "Samples", modules: [] });
	const deployment = await db
		.insertInto("app_deployments")
		.values({
			app_id: appId,
			project_id: project,
			server: target.server,
			domain: target.domain,
			state: "uploaded",
			phases: "{}",
			created_by: actor,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	await db
		.insertInto("app_deployment_resources")
		.values({
			deployment_id: deployment.id,
			kind: "app",
			nova_resource_id: appId,
			remote_id: remoteAppId,
			ownership: "adopted",
			adopted_by: actor,
			adopted_at: new Date(),
		})
		.execute();
	await db
		.insertInto("app_deployment_baselines")
		.values({
			deployment_id: deployment.id,
			remote_app_id: remoteAppId,
			origin: "read",
			nova_revision: novaRevision,
			source_gzip: gzipSync(source),
			source_bytes: Buffer.byteLength(source),
			source_digest: createHash("sha256").update(source).digest("hex"),
			ownership: JSON.stringify(OWNERSHIP),
			observed_by: actor,
			observed_at: new Date(),
			discarded_digest: null,
		})
		.execute();
	if (keyed.size)
		await db
			.insertInto("app_deployment_keyed_case_ids")
			.values(
				[...keyed].map(([operationUuid, prefix]) => ({
					deployment_id: deployment.id,
					nova_operation_uuid: operationUuid,
					case_type: "sample",
					case_id_prefix: prefix,
				})),
			)
			.execute();
	return deployment.id;
}

/** A settled HQ import of the target identity the ledger holds now. */
async function importReceipt(appId: string, compiledAtSeq: number) {
	const scope = {
		appId,
		projectId: project,
		actorUserId: actor,
		role: "owner",
	} as const;
	const claim = await h
		.db()
		.selectFrom("app_deployment_resources as r")
		.innerJoin("app_deployments as d", "d.id", "r.deployment_id")
		.select(["r.remote_id", "r.push_token"])
		.where("d.app_id", "=", appId)
		.where("r.kind", "=", "app")
		.executeTakeFirstOrThrow();
	const admitted = await admitAppWrite(scope, target, {
		remoteAppId: claim.remote_id,
		observedPushToken: claim.push_token,
		compiledIdentity: await readTargetIdentity(scope, target),
		compiledAtSeq,
		expectedEndings: 0,
		writeKind: "import",
	});
	if (admitted.kind !== "admitted")
		throw new Error(`The HQ import was ${admitted.kind}.`);
	await recordImportAcknowledgement(
		scope,
		target,
		admitted.writeId,
		claim.remote_id,
		{ version: 5, acceptedVersion: 5, managesInstallations: false },
	);
	await settleRemoteWrites([admitted.writeId], { kind: "settled" });
	return admitted.writeId;
}

/** After the import, a later publication removed the second form from the
 * shared key: Nova removed it, and the ledger and baseline moved with HQ. */
async function laterPublicationRemovesSecondForm(
	appId: string,
	deployment: string,
	sharedPrefix: string,
	alsoRetired: readonly string[] = [],
) {
	await commitGuardedBatch({
		appId,
		actorUserId: actor,
		expectedProjectId: project,
		kind: "autosave",
		batchId: testUuid(`remove the second keyed form ${appId}`),
		mutations: admitMutationBatch([
			{ kind: "removeForm", uuid: forms[1].formUuid },
		]),
	});
	const newer = await loadApp(appId);
	if (!newer) throw new Error("The app with one form is missing.");
	const source = publishedSource(
		hydratePersistedBlueprint(newer.blueprint),
		sharedPrefix,
	);
	await h
		.db()
		.updateTable("app_deployment_baselines")
		.set({
			origin: "changes",
			nova_revision: newer.mutation_seq,
			source_gzip: gzipSync(source),
			source_bytes: Buffer.byteLength(source),
			source_digest: createHash("sha256").update(source).digest("hex"),
			observed_at: new Date(),
		})
		.where("deployment_id", "=", deployment)
		.execute();
	await h
		.db()
		.deleteFrom("app_deployment_keyed_case_ids")
		.where("deployment_id", "=", deployment)
		.where("nova_operation_uuid", "in", [
			forms[1].operationUuid,
			...alsoRetired,
		])
		.execute();
}

async function seedApp() {
	const appId = await h.seedAppWithBlueprint(fixture(), {
		owner: actor,
		projectId: project,
	});
	await h.seedProjectMember(actor, project, "owner");
	return appId;
}

it("completes over apps with unreadable history and names only the claims that need it", async () => {
	// Clean: the receipt's identity is the one held now, so nothing was
	// removed since and no scope behind the unreadable batch can matter.
	const clean = await seedApp();
	const cleanHistory = await historyWithUnreadableSegment(clean);
	const cleanDeployment = await adopted(
		clean,
		cleanHistory.horizon,
		"c".repeat(32),
		new Map(),
	);
	await importReceipt(clean, cleanHistory.horizon);
	// HQ's app was read again after the import, so the receipt is evidence.
	await h
		.db()
		.updateTable("app_deployment_baselines")
		.set({ observed_at: new Date() })
		.where("deployment_id", "=", cleanDeployment)
		.execute();

	// Found: the removed form is held in readable states (the second fold
	// baseline and after), and the receipt's digest proves its old key.
	const found = await seedApp();
	const foundHistory = await historyWithUnreadableSegment(found);
	const foundPrefix = authoredCaseIdPrefix({
		appId: found,
		...scopeOf(forms[0]),
	});
	const foundDeployment = await adopted(
		found,
		foundHistory.horizon,
		"d".repeat(32),
		new Map([[forms[1].operationUuid, foundPrefix]]),
	);
	await importReceipt(found, foundHistory.horizon);
	await laterPublicationRemovesSecondForm(found, foundDeployment, foundPrefix);

	// Needs evidence: the receipt also named a case change no readable state
	// holds. Only the unreadable batch could have held it.
	const needed = await seedApp();
	const neededHistory = await historyWithUnreadableSegment(needed);
	const neededPrefix = authoredCaseIdPrefix({
		appId: needed,
		...scopeOf(forms[0]),
	});
	const unseen = testUuid("a case change only the unreadable batch held");
	const neededDeployment = await adopted(
		needed,
		neededHistory.horizon,
		"e".repeat(32),
		new Map([
			[forms[1].operationUuid, neededPrefix],
			[unseen, neededPrefix],
		]),
	);
	const neededReceipt = await importReceipt(needed, neededHistory.horizon);
	await laterPublicationRemovesSecondForm(
		needed,
		neededDeployment,
		neededPrefix,
		[unseen],
	);

	// Cases written under a prefix no readable case change accounts for: the
	// unreadable batch could have held the change that wrote them.
	const occupied = await seedApp();
	const occupiedHistory = await historyWithUnreadableSegment(occupied);
	const occupiedPrefix = authoredCaseIdPrefix({
		appId: occupied,
		...scopeOf(forms[0]),
	});
	const occupiedDeployment = await adopted(
		occupied,
		occupiedHistory.horizon,
		"f".repeat(32),
		new Map([[forms[1].operationUuid, occupiedPrefix]]),
	);
	await importReceipt(occupied, occupiedHistory.horizon);
	await laterPublicationRemovesSecondForm(
		occupied,
		occupiedDeployment,
		occupiedPrefix,
	);
	const strayPrefix = authoredCaseIdPrefix({
		appId: occupied,
		formUuid: testUuid("a form only the unreadable batch held"),
		operationUuid: testUuid("its case change"),
		caseType: "sample",
	});
	await h.pool().query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,owner_id,status,properties)
		 VALUES ($1,$2,$3,'sample','An older sample',$4,'open','{}')`,
		[occupied, project, `${strayPrefix}A17`, actor],
	);

	// Different: the receipt's identities differ from today's for a reason no
	// case key shares (a form's recorded HQ id), and nothing was removed. The
	// scan cannot rebuild the receipt from readable history, so it cannot rule
	// out a keyed case change held only in the unreadable batch: it asks for
	// the identity archive rather than reporting the app clean.
	const different = await seedApp();
	const differentHistory = await historyWithUnreadableSegment(different);
	const differentDeployment = await adopted(
		different,
		differentHistory.horizon,
		"a".repeat(32),
		new Map(),
	);
	const differentReceipt = await importReceipt(
		different,
		differentHistory.horizon,
	);
	await h
		.db()
		.updateTable("app_deployment_baselines")
		.set({ observed_at: new Date() })
		.where("deployment_id", "=", differentDeployment)
		.execute();
	await h
		.db()
		.insertInto("app_deployment_identities")
		.values({
			deployment_id: differentDeployment,
			entity_kind: "form",
			nova_entity_uuid: forms[0].formUuid,
			unique_id: "9".repeat(32),
			xmlns: null,
		})
		.execute();

	// Published behind the latest fold baseline, with no certified comparison
	// carrying the publication across it: both forms share an HQ key. Read at
	// the publication's own revision, which is readable, the claim is planned.
	const sharedKey = `nova-case-v1:${testUuid("an HQ key both forms share")}:`;
	const behindReadable = await seedApp();
	const behindReadableHistory =
		await historyWithUnreadableSegment(behindReadable);
	await adopted(
		behindReadable,
		behindReadableHistory.refused - 1,
		"b".repeat(32),
		new Map(forms.map(({ operationUuid }) => [operationUuid, sharedKey])),
	);
	// The same, published at the revision of the batch this release refuses:
	// the publication's own document is unreadable, and the app is named.
	const behindUnreadable = await seedApp();
	const behindUnreadableHistory =
		await historyWithUnreadableSegment(behindUnreadable);
	await adopted(
		behindUnreadable,
		behindUnreadableHistory.refused,
		"0".repeat(32),
		new Map(forms.map(({ operationUuid }) => [operationUuid, sharedKey])),
	);

	const unreadableAt = (history: { refused: number; horizon: number }) => [
		{
			from: history.refused,
			through: history.horizon - 1,
			firstRefused: {
				seq: history.refused,
				part: "change",
				mutationIndex: REFUSED_INDEX,
				mutationKind: "setConnectType",
			},
		},
	];

	const repair = keyedCaseOriginRepair();
	const plan = repair.verify(await repair.scan());
	expect(plan.entries.map(({ appId }) => appId).sort()).toEqual(
		[found, behindReadable].sort(),
	);
	expect(
		[...(plan.needsEvidence ?? [])].sort((left, right) =>
			left.appId.localeCompare(right.appId),
		),
	).toEqual(
		[
			{
				appId: different,
				projectId: project,
				headSeq: expect.any(Number),
				evidence: {
					need: "identity-archive",
					receiptId: differentReceipt,
					unreadable: unreadableAt(differentHistory),
					detail: expect.stringContaining(
						`sequence ${differentHistory.refused}`,
					),
				},
			},
			{
				appId: behindUnreadable,
				projectId: project,
				headSeq: expect.any(Number),
				evidence: {
					need: "unreadable-history",
					unreadable: [
						{
							from: behindUnreadableHistory.refused,
							through: behindUnreadableHistory.refused,
							firstRefused: {
								seq: behindUnreadableHistory.refused,
								part: "change",
								mutationIndex: REFUSED_INDEX,
								mutationKind: "setConnectType",
							},
						},
					],
					detail: expect.stringContaining(
						`sequence ${behindUnreadableHistory.refused}`,
					),
				},
			},
			{
				appId: needed,
				projectId: project,
				headSeq: expect.any(Number),
				evidence: {
					need: "identity-archive",
					receiptId: neededReceipt,
					unreadable: unreadableAt(neededHistory),
					detail: expect.stringContaining(`sequence ${neededHistory.refused}`),
				},
			},
			{
				appId: occupied,
				projectId: project,
				headSeq: expect.any(Number),
				evidence: {
					need: "unreadable-history",
					unreadable: unreadableAt(occupiedHistory),
					unattributedCasePrefixes: 1,
					detail: expect.stringContaining(
						`sequence ${occupiedHistory.refused}`,
					),
				},
			},
		].sort((left, right) => left.appId.localeCompare(right.appId)),
	);
	// The shared output carries identifiers, counts and sequences only.
	expect(JSON.stringify(plan)).not.toContain("Sample code");
	expect(JSON.stringify(plan)).not.toContain("Samples in the field");

	// A plan may never name an app both as an entry and as a need.
	const entry = plan.entries.find(({ appId }) => appId === found);
	if (!entry) throw new Error("The found claim is not planned.");
	const tampered = {
		format: plan.format,
		entries: plan.entries,
		needsEvidence: [
			...(plan.needsEvidence ?? []),
			{
				appId: entry.appId,
				projectId: entry.projectId,
				headSeq: entry.baseSeq,
				evidence: { need: "unreadable-history", detail: "tampered" },
			},
		],
	};
	expect(() =>
		repair.verify({ ...tampered, digest: canonicalJsonDigest(tampered) }),
	).toThrow("repeats an app");

	// The found claim repairs with the removed form's membership from the
	// readable range.
	expect(await repair.apply(entry)).toBe("repaired");
	const repaired = await loadApp(found);
	expect(
		repaired?.blueprint.forms[forms[0].formUuid]?.caseOperations?.[0].placement,
	).toMatchObject({
		keyedCaseOrigin: {
			prefix: foundPrefix,
			legacyScopes: expect.arrayContaining([
				scopeOf(forms[0]),
				scopeOf(forms[1]),
			]),
		},
	});
	// The publication behind the fold baseline repairs both forms onto the
	// key they share.
	const behindEntry = plan.entries.find(
		({ appId }) => appId === behindReadable,
	);
	if (!behindEntry) throw new Error("The readable publication is not planned.");
	expect(await repair.apply(behindEntry)).toBe("repaired");
	const behindRepaired = await loadApp(behindReadable);
	for (const { formUuid } of forms)
		expect(
			behindRepaired?.blueprint.forms[formUuid]?.caseOperations?.[0].placement,
		).toMatchObject({
			keyedCaseOrigin: {
				prefix: sharedKey,
				legacyScopes: expect.arrayContaining(forms.map(scopeOf)),
			},
		});
	const rescanned = repair.verify(await repair.scan());
	expect(rescanned.entries).toEqual([]);
	expect(rescanned.needsEvidence?.map(({ appId }) => appId).sort()).toEqual(
		[needed, occupied, different, behindUnreadable].sort(),
	);
	// The apps that need evidence were never changed.
	for (const appId of [needed, occupied, different, behindUnreadable]) {
		const app = await loadApp(appId);
		expect(
			app?.blueprint.forms[forms[0].formUuid]?.caseOperations?.[0].placement,
		).not.toHaveProperty("keyedCaseOrigin");
	}
});
