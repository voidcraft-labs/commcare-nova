import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { produce } from "immer";
import { type Kysely, sql } from "kysely";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { writeHorizonInTransaction } from "@/lib/agent/change-set/__tests__/foldHorizonFixture";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import type { Database } from "@/lib/case-store/sql/database";
import { buildCaseTypeMap } from "@/lib/case-store/store";
import { planPlacements } from "@/lib/commcare/placement";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	commitAppProjectMoveInTransaction,
	commitGuardedBatch,
	loadApp,
	restoreApp,
	softDeleteApp,
} from "@/lib/db/apps";
import {
	claimHqAppInTransaction,
	endDeploymentInTransaction,
} from "@/lib/db/hqAppClaims";
import {
	appMappingToken,
	birthAdoptedApp,
	OWNERSHIP,
} from "@/lib/deployment/__tests__/adoptedBirth";
import { readRetainedKeyNamespaces } from "@/lib/deployment/hqChanges/keyedCaseHistory";
import { loadReferenceDocument } from "@/lib/deployment/hqChanges/reference";
import {
	hqSourceBaselineText,
	normalizeHqAppSource,
} from "@/lib/deployment/hqSourceBaseline";
import { recordPublishPlacements } from "@/lib/deployment/placements";
import { servedHqApp } from "@/lib/deployment/reading/__tests__/servedHqApp";
import {
	admitAppCreate,
	admitAppWrite,
	applyDeploymentObservation,
	foldDeploymentAttempt,
	readAppBaseline,
	readTargetIdentity,
	recordCreatedRemoteApp,
	recordImportAcknowledgement,
	recordRefreshedAppBaseline,
	recordRemoteResource,
	settleReleasedClaims,
	settleRemoteWrites,
} from "@/lib/deployment/store";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { applyMutations } from "@/lib/doc/mutations";
import {
	authoredCaseIdPrefix,
	caseIdScopeWithOrigin,
	deriveAuthoredCaseId,
} from "@/lib/domain/caseOperationIdentity";
import { literal, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { webAppsDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { validateCaptureSubmissionProjection } from "@/lib/preview/engine/captureSubmissionValidation";
import {
	buildCaseOperationProgramFromDoc,
	buildSubmissionReceiptIdentity,
	submissionEnvelopeArgs,
} from "@/lib/preview/engine/caseDataBindingHelpers";
import { buildEngineInput } from "@/lib/preview/engine/engineInput";
import { FormEngine } from "@/lib/preview/engine/formEngine";
import { openingCaseData } from "@/lib/preview/engine/formOpeningSnapshot";
import type { ResolvedPreviewIdentity } from "@/lib/preview/engine/identity";
import {
	signFormOpening,
	verifyFormOpening,
} from "@/lib/preview/engine/signedFormOpening";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	scanDeploymentFold,
	writeDeploymentAwareFold,
} from "../deploymentFold";
import { sameRepresentationFold } from "../deploymentFoldArtifacts";
import { exportKeyedCaseIdentityArchive } from "../keyedCaseIdentityArchive";
import { keyedCaseOriginRepair } from "../keyedCaseOriginRepair";
import { repairAuthoringBaseline } from "../repairAuthoringBaselines";

const h = setupAppStateTestDb("hq_keyed_origins_", {
	authSchema: "migrated",
	poolMax: 2,
});
const actor = "keyed-case-builder";
const project = "keyed-case-project";
const identity: ResolvedPreviewIdentity = {
	actorUserId: actor,
	ownerId: actor,
	session: {
		context: { userid: actor, username: "builder" },
		user: {},
		userPropertySlugs: {},
	},
	usercase: {},
};
const prefix = `nova-case-v1:${testUuid("kept HQ key")}:`;
const forms = ["start", "continue"].map((id) => ({
	id,
	formUuid: testUuid(`key form ${id}`),
	fieldUuid: testUuid(`key answer ${id}`),
	operationUuid: testUuid(`key operation ${id}`),
}));

/** The scan names an app it cannot plan beside an empty plan, with the
 * sentence that says what evidence settles it, and goes on. */
async function expectEvidenceNeed(
	scan: ReturnType<ReturnType<typeof keyedCaseOriginRepair>["scan"]>,
	appId: string,
	detail: string,
) {
	const plan = await scan;
	expect(plan.entries).toEqual([]);
	expect(plan.needsEvidence).toEqual([
		expect.objectContaining({
			appId,
			evidence: expect.objectContaining({
				detail: expect.stringContaining(detail),
			}),
		}),
	]);
}

function fixture(entries = forms, separateCaseType = false) {
	const separateOperation = separateCaseType
		? forms[1].operationUuid
		: undefined;
	const doc = buildDoc(
		{
			caseTypes: [
				{ name: "sample", properties: [] },
				...(separateCaseType ? [{ name: "visit", properties: [] }] : []),
			],
			modules: [
				{
					name: "Samples",
					forms: entries.map(({ id, formUuid, fieldUuid }) => ({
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
			for (const { formUuid, fieldUuid, operationUuid } of entries) {
				doc.forms[formUuid].caseOperations = [
					{
						uuid: operationUuid,
						id: "save_sample",
						action: "create",
						caseType: operationUuid === separateOperation ? "visit" : "sample",
						target: { kind: "new", idFrom: fieldUuid },
						name: term(literal(doc.forms[formUuid].name)),
					},
				];
			}
		},
	);
	for (const { formUuid, operationUuid } of entries) {
		const hold = planPlacements(doc, formUuid).placements.get(
			operationUuid,
		)?.placement;
		const operation = doc.forms[formUuid].caseOperations?.[0];
		if (!operation || hold?.kind !== "save-to-case")
			throw new Error(
				"The case-key repair fixture needs a Save to Case placement.",
			);
		operation.placement = hold;
	}
	return doc;
}

it.each(["local removal", "ended claim"] as const)(
	"repairs the original HQ group independently of a form from another target: %s",
	async (mode) => {
		const local = {
			id: "another_space",
			formUuid: testUuid("another space form"),
			fieldUuid: testUuid("another space key answer"),
			operationUuid: testUuid("another space case change"),
		};
		const appId = await h.seedAppWithBlueprint(fixture([...forms, local]), {
			owner: actor,
			projectId: project,
		});
		await h.seedProjectMember(actor, project, "owner");
		await repairAuthoringBaseline(appId);
		const before = await loadApp(appId);
		if (!before) throw new Error("The original app is missing.");
		const deployment = await adopted(
			appId,
			before.mutation_seq,
			prefix,
			publishedSource({ ...fixture(), appId }, prefix),
		);
		const old = deriveAuthoredCaseId(
			{ appId, ...local, caseType: "sample" },
			"C1",
		);
		if (!old.ok) throw new Error("The local form's case ID is missing.");
		await h.pool().query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,owner_id,status,properties)
			 VALUES ($1,$2,$3,'sample','An independent sample',$4,'open','{}')`,
			[appId, project, old.caseId, actor],
		);
		if (mode === "local removal") {
			await commitGuardedBatch({
				appId,
				actorUserId: actor,
				expectedProjectId: project,
				kind: "autosave",
				batchId: testUuid("remove the unrelated form in Nova"),
				mutations: admitMutationBatch([
					{ kind: "removeForm", uuid: local.formUuid },
				]),
			});
		} else {
			await h
				.db()
				.transaction()
				.execute(async (tx) => {
					await tx
						.selectFrom("apps")
						.select("id")
						.where("id", "=", appId)
						.forUpdate()
						.executeTakeFirstOrThrow();
					await tx
						.selectFrom("app_deployments")
						.select("id")
						.where("id", "=", deployment)
						.forUpdate()
						.executeTakeFirstOrThrow();
					expect(
						await endDeploymentInTransaction(tx, {
							appId,
							deploymentId: deployment,
							remoteAppId: "b".repeat(32),
							byUserId: actor,
							reason: "stopped",
							at: new Date(),
						}),
					).toEqual({ ended: true });
				});
		}
		const repair = keyedCaseOriginRepair();
		const [plan] = repair.verify(await repair.scan(appId)).entries;
		if (!plan) throw new Error("The shared HQ group is missing.");
		expect(await repair.apply(plan)).toBe("repaired");
		const result = await loadApp(appId);
		for (const { formUuid } of forms)
			expect(
				result?.blueprint.forms[formUuid]?.caseOperations?.[0].placement,
			).toMatchObject({
				keyedCaseOrigin: {
					prefix,
					legacyScopes: expect.arrayContaining(
						forms.map(({ formUuid, operationUuid }) => ({
							formUuid,
							operationUuid,
							caseType: "sample",
						})),
					),
				},
			});
		const localForm = result?.blueprint.forms[local.formUuid];
		if (mode === "local removal") expect(localForm).toBeUndefined();
		else
			expect(localForm?.caseOperations?.[0].placement).not.toHaveProperty(
				"keyedCaseOrigin",
			);
	},
);

it.each([
	{ location: "a new form", reviewedVersion: 2, occupied: false },
	{ location: "a new form", reviewedVersion: 3, occupied: false },
	{ location: "an existing form", reviewedVersion: 2, occupied: false },
	{ location: "an existing form", reviewedVersion: 2, occupied: true },
] as const)(
	"rules out a Nova-only operation in $location (HQ version $reviewedVersion, path occupied $occupied)",
	async ({ location, reviewedVersion, occupied }) => {
		const newForm = location === "a new form";
		const local = {
			id: "local_visit",
			formUuid: newForm ? testUuid("local visit form") : forms[0].formUuid,
			fieldUuid: testUuid("local visit code"),
			operationUuid: testUuid("local visit case change"),
		};
		const appId = await h.seedAppWithBlueprint(fixture(), {
			owner: actor,
			projectId: project,
		});
		await h.seedProjectMember(actor, project, "owner");
		await repairAuthoringBaseline(appId);
		const birth = await loadApp(appId);
		if (!birth) throw new Error("The original app is missing.");
		const original = hydratePersistedBlueprint(birth.blueprint);
		const deployment = await adopted(
			appId,
			birth.mutation_seq,
			prefix,
			publishedSource(original, prefix),
		);
		const recordComparison = async (
			seq: number,
			version: number,
			sourceDoc?: ReturnType<typeof fixture>,
		) => {
			const app = await loadApp(appId);
			if (!app) throw new Error("The comparison app is missing.");
			const source = publishedSource(
				sourceDoc ?? hydratePersistedBlueprint(app.blueprint),
				prefix,
			);
			await h
				.db()
				.transaction()
				.execute(async (tx) => {
					await tx
						.updateTable("app_deployment_baselines")
						.set({
							origin: "changes",
							nova_revision: seq,
							reviewed_remote_revision: version,
							source_gzip: gzipSync(source),
							source_bytes: Buffer.byteLength(source),
							source_digest: createHash("sha256").update(source).digest("hex"),
						})
						.where("deployment_id", "=", deployment)
						.execute();
					await tx
						.updateTable("app_deployment_resources")
						.set({
							reviewed_nova_revision: seq,
							reviewed_remote_revision: version,
						})
						.where("deployment_id", "=", deployment)
						.where("kind", "=", "app")
						.execute();
				});
		};
		await recordComparison(birth.mutation_seq, 1);
		const checkpoint = await h
			.db()
			.startTransaction()
			.setAccessMode("read only")
			.setIsolationLevel("repeatable read")
			.execute();
		try {
			await checkpoint
				.selectFrom("app_deployment_baselines")
				.select("source_digest")
				.where("deployment_id", "=", deployment)
				.executeTakeFirstOrThrow();
			const localSource = fixture([local]);
			const added = localSource.forms[local.formUuid].caseOperations?.[0];
			if (
				added?.action !== "create" ||
				added.placement?.kind !== "save-to-case"
			)
				throw new Error("The local change needs a physical block.");
			const { placement: _placement, ...newOperation } = added;
			const draft = produce(original, (doc) => {
				if (newForm) {
					doc.forms[local.formUuid] = {
						...localSource.forms[local.formUuid],
						caseOperations: [newOperation],
					};
					doc.fields[local.fieldUuid] = localSource.fields[local.fieldUuid];
					doc.formOrder[doc.moduleOrder[0]].push(local.formUuid);
					doc.fieldOrder[local.formUuid] = [local.fieldUuid];
				} else {
					doc.forms[local.formUuid].caseOperations?.push({
						...newOperation,
						id: "save_independent",
						target: { kind: "new" as const, idFrom: forms[0].fieldUuid },
					});
				}
			});
			const saved = await commitGuardedBatch({
				appId,
				actorUserId: actor,
				expectedProjectId: project,
				kind: "autosave",
				batchId: testUuid("author an independent case change"),
				mutations: admitMutationBatch(diffDocsToMutations(original, draft)),
			});
			const placement = planPlacements(
				saved.committedDoc,
				local.formUuid,
			).placements.get(local.operationUuid)?.placement;
			if (placement?.kind !== "save-to-case")
				throw new Error("The case change is missing its Save to Case block.");
			const staged = await recordPublishPlacements({
				scope: { appId, projectId: project, actorUserId: actor, role: "owner" },
				expectedHeadSeq: saved.seq,
				holds: [
					{
						target: "case-operation",
						formUuid: local.formUuid,
						operationUuid: local.operationUuid,
						placement,
					},
				],
			});
			if (staged.kind !== "recorded")
				throw new Error("Could not stage the change for another HQ target.");
			const edited = staged.doc;
			const old = deriveAuthoredCaseId(
				{ appId, ...local, caseType: "sample" },
				"C1",
			);
			if (!old.ok) throw new Error("The local form's case ID is missing.");
			await h.pool().query(
				`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,owner_id,status,properties)
				 VALUES ($1,$2,$3,'sample','An independent sample',$4,'open','{}')`,
				[appId, project, old.caseId, actor],
			);
			const renamed = produce(original, (doc) => {
				doc.appName = "Samples for this year";
			});
			const removed = await commitGuardedBatch({
				appId,
				actorUserId: actor,
				expectedProjectId: project,
				kind: "autosave",
				batchId: testUuid("remove the independent case change"),
				mutations: admitMutationBatch(diffDocsToMutations(edited, renamed)),
			});
			await recordComparison(
				removed.seq,
				reviewedVersion,
				occupied ? edited : undefined,
			);
			const repair = keyedCaseOriginRepair({}, checkpoint);
			if (reviewedVersion !== 2 || occupied) {
				await expectEvidenceNeed(
					repair.scan(appId),
					appId,
					"original HQ source",
				);
				return;
			}
			const [plan] = repair.verify(await repair.scan(appId)).entries;
			if (!plan)
				throw new Error("The original HQ group should survive repair.");
			expect(await repair.apply(plan)).toBe("repaired");
			const updated = await loadApp(appId);
			expect(
				updated?.blueprint.forms[forms[0].formUuid]?.caseOperations?.[0]
					.placement,
			).toMatchObject({
				keyedCaseOrigin: {
					prefix,
					legacyScopes: expect.not.arrayContaining([
						expect.objectContaining({
							operationUuid: local.operationUuid,
						}),
					]),
				},
			});
		} finally {
			await checkpoint.rollback().execute();
		}
	},
);

it("leaves a removed local case out of a target that started with an empty shell later", async () => {
	const previous = {
		id: "previous_visit",
		formUuid: testUuid("previous visit form"),
		fieldUuid: testUuid("previous visit code"),
		operationUuid: testUuid("previous visit case change"),
	};
	const appId = await h.seedAppWithBlueprint(fixture([...forms, previous]), {
		owner: actor,
		projectId: project,
	});
	await h.seedProjectMember(actor, project, "owner");
	await repairAuthoringBaseline(appId);
	const legacy = deriveAuthoredCaseId(
		{ appId, ...previous, caseType: "sample" },
		"L17",
	);
	if (!legacy.ok) throw new Error("Expected the old Nova case ID.");
	await h.pool().query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,owner_id,status,properties)
		 VALUES ($1,$2,$3,'sample','An earlier sample',$4,'open','{}')`,
		[appId, project, legacy.caseId, actor],
	);
	const removed = await commitGuardedBatch({
		appId,
		actorUserId: actor,
		expectedProjectId: project,
		kind: "autosave",
		batchId: testUuid("remove the local change before creating another target"),
		mutations: admitMutationBatch([
			{ kind: "removeForm", uuid: previous.formUuid },
		]),
	});
	const scope = {
		appId,
		projectId: project,
		actorUserId: actor,
		role: "owner",
	} as const;
	const target = { server: "production", domain: "a-second-target" } as const;
	const remoteAppId = "e".repeat(32);
	const at = new Date().toISOString();
	await foldDeploymentAttempt(
		scope,
		target,
		"preflight",
		{ status: "succeeded", at },
		{ ensure: true, expectedEndings: 0 },
	);
	const start = await admitAppCreate(scope, target, { expectedEndings: 0 });
	await recordCreatedRemoteApp(
		scope,
		target,
		{
			remoteId: remoteAppId,
			expectedEndings: 0,
			baseline: {
				origin: "unread",
				remoteAppId,
				novaRevision: null,
				ownership: null,
				observedAt: at,
				sourceGzip: null,
				sourceBytes: null,
				sourceDigest: null,
				discard: null,
				mediaFiles: { kind: "keep" },
				firstPublish: { kind: "set", list: null },
			},
		},
		{
			writeIds: [start],
			settle: [
				{
					writeIds: [start],
					how: { kind: "settled", resourceId: remoteAppId },
				},
			],
		},
	);
	const deployment = await h
		.db()
		.selectFrom("app_deployments")
		.select("id")
		.where("app_id", "=", appId)
		.where("domain", "=", target.domain)
		.executeTakeFirstOrThrow();
	const newRead = await commitGuardedBatch({
		appId,
		actorUserId: actor,
		expectedProjectId: project,
		kind: "autosave",
		batchId: testUuid("change the name in both editors"),
		mutations: admitMutationBatch([
			{ kind: "setAppName", name: "Second site observations" },
		]),
	});
	expect(newRead.seq).toBeGreaterThan(removed.seq);
	const source = publishedSource(newRead.committedDoc, prefix);
	await h
		.db()
		.updateTable("app_deployment_baselines")
		.set({
			origin: "changes",
			nova_revision: newRead.seq,
			ownership: JSON.stringify(OWNERSHIP),
			source_gzip: gzipSync(source),
			source_bytes: Buffer.byteLength(source),
			source_digest: createHash("sha256").update(source).digest("hex"),
		})
		.where("deployment_id", "=", deployment.id)
		.execute();
	await h
		.db()
		.insertInto("app_deployment_keyed_case_ids")
		.values(
			forms.map(({ operationUuid }) => ({
				deployment_id: deployment.id,
				nova_operation_uuid: operationUuid,
				case_type: "sample",
				case_id_prefix: prefix,
			})),
		)
		.execute();
	const repair = keyedCaseOriginRepair();
	const [plan] = repair.verify(await repair.scan(appId)).entries;
	if (!plan) throw new Error("Expected the second target's own shared key.");
	expect(await repair.apply(plan)).toBe("repaired");
	const saved = await loadApp(appId);
	expect(
		saved?.blueprint.forms[forms[0].formUuid]?.caseOperations?.[0].placement,
	).toMatchObject({
		keyedCaseOrigin: {
			prefix,
			legacyScopes: expect.not.arrayContaining([
				expect.objectContaining({ operationUuid: previous.operationUuid }),
			]),
		},
	});
	const { rows } = await h
		.pool()
		.query("SELECT case_id FROM cases WHERE app_id = $1", [appId]);
	expect(rows).toEqual([{ case_id: legacy.caseId }]);
});

function publishedSource(
	doc: ReturnType<typeof fixture>,
	caseIdPrefix: string | ReadonlyMap<string, string>,
) {
	const { source } = servedHqApp(doc, 1, (xml) =>
		Object.values(doc.forms).reduce((text, form) => {
			const change = form.caseOperations?.[0];
			if (!change?.caseType) return text;
			const prefix =
				typeof caseIdPrefix === "string"
					? caseIdPrefix
					: caseIdPrefix.get(change.uuid);
			if (prefix === undefined) return text;
			return text.replaceAll(
				authoredCaseIdPrefix({
					appId: doc.appId,
					formUuid: form.uuid,
					operationUuid: change.uuid,
					caseType: change.caseType,
				}),
				prefix,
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

it.each([
	{ ownership: "adopted", baselineAfterRemoval: "changes", caseType: "sample" },
	{
		ownership: "nova-created",
		baselineAfterRemoval: "changes",
		caseType: "sample",
	},
	{ ownership: "adopted", baselineAfterRemoval: "push", caseType: "sample" },
	{
		ownership: "adopted",
		baselineAfterRemoval: "push and restore",
		caseType: "sample",
	},
	{
		ownership: "adopted",
		baselineAfterRemoval: "push and restore with a lost coordinate",
		caseType: "sample",
	},
	{ ownership: "adopted", baselineAfterRemoval: "changes", caseType: "visit" },
	{
		ownership: "adopted",
		baselineAfterRemoval: "changes and move",
		caseType: "sample",
	},
	{
		ownership: "adopted",
		baselineAfterRemoval: "changes in the runtime schema",
		caseType: "sample",
	},
	{
		ownership: "adopted",
		baselineAfterRemoval: "changes after an identity-only certificate refresh",
		caseType: "sample",
	},
] as const)(
	"recovers the removed $caseType member of an $ownership HQ claim after $baselineAfterRemoval",
	async ({ ownership, baselineAfterRemoval, caseType }) => {
		const appId = await h.seedAppWithBlueprint(
			fixture(forms, caseType === "visit"),
			{
				owner: actor,
				projectId: project,
			},
		);
		await h.seedProjectMember(actor, project, "owner");
		await repairAuthoringBaseline(appId);
		const before = await loadApp(appId);
		if (!before) throw new Error("The adoption fixture is missing.");
		const original = hydratePersistedBlueprint(before.blueprint);
		const heldPrefix =
			ownership === "adopted"
				? prefix
				: authoredCaseIdPrefix({
						appId,
						...forms[0],
						caseType: "sample",
					});
		const deployment = await adopted(
			appId,
			before.mutation_seq,
			heldPrefix,
			publishedSource(original, heldPrefix),
		);
		if (ownership === "nova-created") {
			await h
				.db()
				.updateTable("app_deployment_resources")
				.set({ ownership, adopted_at: null, adopted_by: null })
				.where("deployment_id", "=", deployment)
				.where("kind", "=", "app")
				.execute();
			await h
				.db()
				.deleteFrom("app_deployment_keyed_case_ids")
				.where("deployment_id", "=", deployment)
				.where("nova_operation_uuid", "=", forms[0].operationUuid)
				.execute();
		}
		const member = forms[1];
		if (caseType === "visit")
			await h
				.db()
				.updateTable("app_deployment_keyed_case_ids")
				.set({ case_type: caseType })
				.where("deployment_id", "=", deployment)
				.where("nova_operation_uuid", "=", member.operationUuid)
				.execute();
		const old = deriveAuthoredCaseId({ appId, ...member, caseType }, "A17");
		if (!old.ok) throw new Error("The old submission lost its case ID.");
		await h.pool().query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,owner_id,status,properties)
		 VALUES ($1,$2,$3,$4,'Original sample',$5,'open','{}')`,
			[appId, project, old.caseId, caseType, actor],
		);
		if (
			baselineAfterRemoval ===
			"changes after an identity-only certificate refresh"
		) {
			const input = {
				appId,
				projectId: project,
				headSeq: before.mutation_seq,
				migration: sameRepresentationFold,
			};
			const inventory = await h
				.db()
				.transaction()
				.setAccessMode("read only")
				.setIsolationLevel("repeatable read")
				.execute((tx) => scanDeploymentFold(tx, input));
			await h
				.db()
				.transaction()
				.execute((tx) =>
					writeDeploymentAwareFold(tx, input, inventory, (doc, seq) =>
						writeHorizonInTransaction(
							tx,
							appId,
							doc,
							seq,
							"hq-round-trip-expressions",
						),
					),
				);
			const scope = {
				appId,
				projectId: project,
				actorUserId: actor,
				role: "owner",
			} as const;
			const target = {
				server: "production",
				domain: "synthetic-samples",
			} as const;
			const bound = await readAppBaseline(scope, target);
			if (!bound || bound.origin === "unread" || !bound.foldBinding)
				throw new Error(
					"The original comparison must have a fold certificate.",
				);
			const rebound = hqSourceBaselineText({
				...(bound.source as Record<string, unknown>),
				name: "Refreshed HQ source",
			});
			const sourceDigest = createHash("sha256").update(rebound).digest("hex");
			const saved = await recordRefreshedAppBaseline(scope, target, {
				remoteAppId: bound.remoteAppId,
				expectedEndings: 0,
				comparedDigest: bound.sourceDigest,
				comparedPushToken: bound.foldBinding.mappingToken,
				comparedRevision: bound.novaRevision,
				comparedFold: bound.foldBinding.foldSeq,
				read: {
					sourceGzip: gzipSync(rebound),
					sourceBytes: Buffer.byteLength(rebound),
					sourceDigest,
					observedAt: new Date(Date.parse(bound.observedAt) + 1).toISOString(),
				},
			});
			expect(saved.outcome).toBe("current");
			expect(await readAppBaseline(scope, target)).toMatchObject({
				sourceDigest,
				foldBinding: { foldSeq: bound.foldBinding.foldSeq, sourceDigest },
			});
		}
		const checkpoint = await h
			.db()
			.startTransaction()
			.setAccessMode("read only")
			.setIsolationLevel("repeatable read")
			.execute();
		try {
			await checkpoint
				.selectFrom("app_deployment_baselines")
				.select("source_digest")
				.where("deployment_id", "=", deployment)
				.executeTakeFirstOrThrow();
			const saved = await commitGuardedBatch({
				appId,
				actorUserId: actor,
				expectedProjectId: project,
				kind: "autosave",
				batchId: testUuid("remove the same source form in HQ and in Nova"),
				mutations: admitMutationBatch([
					{ kind: "removeForm", uuid: member.formUuid },
				]),
			});
			if (baselineAfterRemoval.startsWith("push")) {
				// A no-mutation take still sets this coordinate. A subsequent
				// same-claim publish replaces the baseline without clearing it.
				await h
					.db()
					.updateTable("app_deployment_resources")
					.set({ reviewed_nova_revision: saved.seq })
					.where("deployment_id", "=", deployment)
					.where("kind", "=", "app")
					.execute();
				expect(
					await h
						.db()
						.selectFrom("app_changes")
						.select("seq")
						.where("app_id", "=", appId)
						.where("kind", "=", "hq-changes")
						.execute(),
				).toEqual([]);
			}
			const later = await loadApp(appId);
			if (!later) throw new Error("The adopted app should still be present.");
			const newSource = publishedSource(
				hydratePersistedBlueprint(later.blueprint),
				heldPrefix,
			);
			await h
				.db()
				.updateTable("app_deployment_baselines")
				.set({
					origin: baselineAfterRemoval.startsWith("changes")
						? "changes"
						: "push",
					nova_revision: saved.seq,
					reference_fold_seq: null,
					reference_source_digest: null,
					source_gzip: gzipSync(newSource),
					source_bytes: Buffer.byteLength(newSource),
					source_digest: createHash("sha256").update(newSource).digest("hex"),
				})
				.where("deployment_id", "=", deployment)
				.execute();
			await h
				.db()
				.deleteFrom("app_deployment_keyed_case_ids")
				.where("deployment_id", "=", deployment)
				.where("nova_operation_uuid", "=", member.operationUuid)
				.execute();
			if (baselineAfterRemoval.startsWith("push and restore")) {
				await softDeleteApp(appId, actor);
				await h
					.db()
					.transaction()
					.execute((tx) =>
						claimHqAppInTransaction(tx, {
							server: "production",
							domain: "synthetic-samples",
							remoteAppId: "b".repeat(32),
						}),
					);
				await expect(restoreApp(appId, actor)).resolves.toEqual({
					stoppedPublishing: [],
				});
				const restored = await h
					.db()
					.selectFrom("app_deployment_resources")
					.select(["claim_generation", "reviewed_nova_revision", "released_at"])
					.where("deployment_id", "=", deployment)
					.where("kind", "=", "app")
					.executeTakeFirstOrThrow();
				expect(restored.claim_generation).not.toBeNull();
				expect(Number(restored.reviewed_nova_revision)).toBe(saved.seq);
				expect(restored.released_at).toBeNull();
				if (
					baselineAfterRemoval === "push and restore with a lost coordinate"
				) {
					await h
						.db()
						.updateTable("app_deployment_resources")
						.set({ reviewed_nova_revision: null })
						.where("deployment_id", "=", deployment)
						.where("kind", "=", "app")
						.execute();
				}
			}
			if (baselineAfterRemoval === "changes and move") {
				const destination = "moved-keyed-case-project";
				await h.seedProjectMember(actor, destination, "owner");
				const moved = await h
					.db()
					.transaction()
					.execute((tx) =>
						commitAppProjectMoveInTransaction(
							tx,
							{
								appId,
								expectedFromProjectId: project,
								toProjectId: destination,
								actorUserId: actor,
								assetIdMap: new Map(),
							},
							{
								batchId: testUuid(
									"move the same keyed cases and HQ deployment",
								),
							},
						),
					);
				expect(moved).toMatchObject({ kind: "moved" });
				const { rows } = await h
					.pool()
					.query(
						"SELECT project_id FROM cases WHERE app_id = $1 AND case_id = $2",
						[appId, old.caseId],
					);
				expect(rows).toEqual([{ project_id: destination }]);
			}
			if (baselineAfterRemoval === "changes in the runtime schema") {
				await sql`CREATE SCHEMA IF NOT EXISTS nova_case_runtime`.execute(
					h.db(),
				);
				await sql`ALTER TABLE public.cases SET SCHEMA nova_case_runtime`.execute(
					h.db(),
				);
			}
			await expectEvidenceNeed(
				keyedCaseOriginRepair().scan(appId),
				appId,
				"original HQ source",
			);
			const repair = keyedCaseOriginRepair({}, checkpoint);
			const [plan] = repair.verify(await repair.scan(appId)).entries;
			if (!plan)
				throw new Error(
					"The trusted checkpoint should prove the original group.",
				);
			expect(await repair.apply(plan)).toBe("repaired");
			const repaired = await loadApp(appId);
			const placement =
				repaired?.blueprint.forms[forms[0].formUuid]?.caseOperations?.[0]
					.placement;
			expect(placement).toMatchObject({
				keyedCaseOrigin: {
					prefix: heldPrefix,
					legacyScopes: expect.arrayContaining([
						{
							formUuid: member.formUuid,
							operationUuid: member.operationUuid,
							caseType,
						},
					]),
				},
			});
		} finally {
			await checkpoint.rollback().execute();
			if (baselineAfterRemoval === "changes in the runtime schema")
				await sql`ALTER TABLE IF EXISTS nova_case_runtime.cases SET SCHEMA public`.execute(
					h.db(),
				);
		}
	},
);

async function adopted(
	appId: string,
	novaRevision: number,
	caseIdPrefix: string,
	source: string,
) {
	const db = h.db();
	const remoteAppId = "b".repeat(32);
	const deployment = await db
		.insertInto("app_deployments")
		.values({
			app_id: appId,
			project_id: project,
			server: "production",
			domain: "synthetic-samples",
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
	await db
		.insertInto("app_deployment_keyed_case_ids")
		.values(
			forms.map(({ operationUuid }) => ({
				deployment_id: deployment.id,
				nova_operation_uuid: operationUuid,
				case_type: "sample",
				case_id_prefix: caseIdPrefix,
			})),
		)
		.execute();
	return deployment.id;
}

it.each([
	"both-forms",
	"restored-with-a-pending-write",
	"removed-locally",
	"published-removal",
	"between-snapshots",
	"removed-non-anchor",
	"removed-last-row-after-import",
	"removed-last-row-with-archive",
	"removed-every-writer-with-archive",
	"removed-last-row-with-archive-and-move",
	"joined-a-different-key-while-both-forms-survived",
	"changed-one-key-without-joining",
	"changed-one-key-to-its-derived-prefix",
	"stopped-origin",
	"displaced-origin",
	"stopped-preflight",
	"stopped-after-republish",
	"stopped-and-published-to-another-app",
	"displaced-after-republish",
	"remote-missing",
] as const)(
	"recovers shared keys across upgrade and restore: %s",
	async (history) => {
		const withBoth = fixture();
		const initial =
			history === "between-snapshots"
				? produce(withBoth, (draft) => {
						applyMutations(draft, [
							{ kind: "removeForm", uuid: forms[0].formUuid },
						]);
					})
				: withBoth;
		const appId = await h.seedAppWithBlueprint(initial, {
			owner: actor,
			projectId: project,
		});
		await h.seedProjectMember(actor, project, "owner");
		await repairAuthoringBaseline(appId);
		if (history === "between-snapshots") {
			const addedForm = withBoth.forms[forms[0].formUuid];
			const operation = addedForm.caseOperations?.[0];
			if (!operation?.placement)
				throw new Error("The original form has no publication placement.");
			const edited = produce(withBoth, (draft) => {
				const create = draft.forms[addedForm.uuid].caseOperations?.[0];
				if (create) delete create.placement;
			});
			const saved = await commitGuardedBatch({
				appId,
				actorUserId: actor,
				expectedProjectId: project,
				kind: "autosave",
				batchId: testUuid("add the registration between snapshots"),
				mutations: admitMutationBatch(
					diffDocsToMutations({ ...initial, appId }, { ...edited, appId }),
				),
			});
			expect(
				await recordPublishPlacements({
					scope: {
						appId,
						projectId: project,
						actorUserId: actor,
						role: "owner",
					},
					expectedHeadSeq: saved.seq,
					holds: [
						{
							target: "case-operation",
							formUuid: addedForm.uuid,
							operationUuid: operation.uuid,
							placement: operation.placement,
						},
					],
				}),
			).toMatchObject({ kind: "recorded" });
		}
		const base = await loadApp(appId);
		if (!base) throw new Error("The app fixture is missing.");
		const replacing = history === "stopped-and-published-to-another-app";
		const endedReason =
			history === "stopped-origin" ||
			history === "stopped-after-republish" ||
			history === "stopped-preflight" ||
			replacing
				? "stopped"
				: history === "displaced-origin" ||
						history === "displaced-after-republish"
					? "claimed-elsewhere"
					: undefined;
		const stopped = endedReason !== undefined;
		const pendingRestore = history === "restored-with-a-pending-write";
		const joinedDifferentKey =
			history === "joined-a-different-key-while-both-forms-survived";
		const changedToDerived =
			history === "changed-one-key-to-its-derived-prefix";
		const singleKeyChange =
			changedToDerived || history === "changed-one-key-without-joining";
		const removeFirstForm =
			history !== "both-forms" &&
			!joinedDifferentKey &&
			!singleKeyChange &&
			!pendingRestore &&
			history !== "remote-missing" &&
			(!stopped || history.endsWith("-after-republish") || replacing);
		const publishedRemoval = removeFirstForm && history !== "removed-locally";
		const moving = history === "removed-last-row-with-archive-and-move";
		const removedEveryWriter = history === "removed-every-writer-with-archive";
		const recoverFromArchive =
			history === "removed-last-row-with-archive" ||
			removedEveryWriter ||
			moving ||
			replacing ||
			joinedDifferentKey;
		const recoverFromImport =
			history === "removed-last-row-after-import" || recoverFromArchive;
		const removedMember =
			history === "removed-non-anchor" || recoverFromImport
				? forms[1]
				: forms[0];
		const survivingForms = removedEveryWriter
			? []
			: removeFirstForm
				? forms.filter((form) => form !== removedMember)
				: forms;
		const firstScope = {
			formUuid: forms[0].formUuid,
			operationUuid: forms[0].operationUuid,
			caseType: "sample",
		};
		const heldPrefix = publishedRemoval
			? authoredCaseIdPrefix({ appId, ...firstScope })
			: prefix;
		let publishedRevision = base.mutation_seq;
		let source = stopped
			? publishedSource(hydratePersistedBlueprint(base.blueprint), heldPrefix)
			: JSON.stringify({ name: "Samples", modules: [] });
		const deployment = await adopted(
			appId,
			publishedRevision,
			heldPrefix,
			source,
		);
		let archived: Awaited<ReturnType<typeof exportKeyedCaseIdentityArchive>> =
			{};
		const originalSecondKey = `nova-case-v1:${testUuid("the original second namespace")}:`;
		if (joinedDifferentKey)
			await h
				.db()
				.updateTable("app_deployment_keyed_case_ids")
				.set({
					case_id_prefix: originalSecondKey,
				})
				.where("deployment_id", "=", deployment)
				.where("nova_operation_uuid", "=", removedMember.operationUuid)
				.execute();
		if (recoverFromImport) {
			// A released publisher omitted the operation whose namespace was
			// already its derivation. Its sibling still had a ledger override.
			if (!joinedDifferentKey)
				await h
					.db()
					.deleteFrom("app_deployment_keyed_case_ids")
					.where("deployment_id", "=", deployment)
					.where("nova_operation_uuid", "=", firstScope.operationUuid)
					.execute();
			const beforeImport = await h
				.db()
				.selectFrom("app_deployment_resources")
				.select(["remote_id", "push_token"])
				.where("deployment_id", "=", deployment)
				.where("kind", "=", "app")
				.executeTakeFirstOrThrow();
			const scope = {
				appId,
				projectId: project,
				actorUserId: actor,
				role: "owner",
			} as const;
			const target = {
				server: "production",
				domain: "synthetic-samples",
			} as const;
			const admitted = await admitAppWrite(scope, target, {
				remoteAppId: beforeImport.remote_id,
				observedPushToken: beforeImport.push_token,
				compiledIdentity: await readTargetIdentity(scope, target),
				compiledAtSeq: publishedRevision,
				expectedEndings: 0,
				writeKind: "import",
			});
			if (admitted.kind !== "admitted")
				throw new Error(`The original import was ${admitted.kind}.`);
			await recordImportAcknowledgement(
				scope,
				target,
				admitted.writeId,
				beforeImport.remote_id,
				{
					version: 5,
					acceptedVersion: 5,
					managesInstallations: false,
				},
			);
			await settleRemoteWrites([admitted.writeId], { kind: "settled" });
			if (recoverFromArchive)
				archived = await exportKeyedCaseIdentityArchive(admitted.writeId);
		}
		let appMutationSeq = base.mutation_seq;
		const caseDb = h.db() as unknown as Kysely<Database>;
		let activeProject: string = project;
		const caseStore = () =>
			new PostgresCaseStore({
				projectId: activeProject,
				actorUserId: actor,
				ownerId: actor,
				db: caseDb,
				sampleGenerator: new HeuristicCaseGenerator(),
				authorizeMutation: async () => ({ appMutationSeq }),
			});
		await caseStore().applySchemaChange({
			appId,
			caseType: "sample",
			caseTypeSchemas: buildCaseTypeMap(
				hydratePersistedBlueprint(base.blueprint),
			),
		});
		const device = webAppsDevice();
		const secret = "synthetic migrated shared case key";
		async function submit(
			snapshot: NonNullable<Awaited<ReturnType<typeof loadApp>>>,
			{ formUuid, id }: (typeof forms)[number],
		) {
			const doc = hydratePersistedBlueprint(snapshot.blueprint);
			appMutationSeq = snapshot.mutation_seq;
			const entry = testUuid(
				`migrated case key entry ${id} revision ${snapshot.mutation_seq}`,
			);
			const audience = {
				app: appId,
				project: activeProject,
				actor,
				worker: actor,
				session: "test-session",
				persona: null,
				device,
				module: doc.moduleOrder[0],
				form: formUuid,
				entry,
				run: testUuid("migrated case key run"),
				revision: snapshot.mutation_seq,
				blueprintDigest: canonicalJsonDigest(snapshot.blueprint),
			};
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData({ rows: [], indices: [] }),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			const input = buildEngineInput(doc, formUuid, null);
			if (!input) throw new Error("Missing the recovered form.");
			const engine = new FormEngine(input);
			engine.setValue("/data/key", "A17");
			const mutation = engine.computeSubmissionMutation({ entryKey: entry });
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				blueprint: doc,
				device,
				mutation,
				projection,
				identity,
				opening: await verifyFormOpening(secret, audience, signed),
			});
			const result = await caseStore().applySubmission(
				submissionEnvelopeArgs(mutation, appId, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId,
							identity,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: snapshot.mutation_seq,
						blueprintDigest: audience.blueprintDigest,
					},
				}),
			);
			return result.operations[0]?.caseId;
		}

		const created = [];
		if (moving) {
			// Use a row from before submission intents existed. The current move
			// endpoint correctly refuses apps that have captured submissions.
			const old = deriveAuthoredCaseId(
				{ appId, ...removedMember, caseType: "sample" },
				"A17",
			);
			if (!old.ok) throw new Error("The older keyed case needs an ID.");
			await h.pool().query(
				`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,owner_id,status,properties)
				 VALUES ($1,$2,$3,'sample','Original sample',$4,'open','{}')`,
				[appId, project, old.caseId, actor],
			);
			created.push(old.caseId);
		} else if (
			stopped ||
			joinedDifferentKey ||
			singleKeyChange ||
			removeFirstForm ||
			pendingRestore ||
			history === "remote-missing"
		)
			created.push(await submit(base, removedMember));
		if (joinedDifferentKey || singleKeyChange) {
			const changedKey = changedToDerived
				? authoredCaseIdPrefix({ appId, ...removedMember, caseType: "sample" })
				: `nova-case-v1:${testUuid("a new key for just one form")}:`;
			const newSource = publishedSource(
				hydratePersistedBlueprint(base.blueprint),
				singleKeyChange
					? new Map(
							forms.map(({ operationUuid }) => [
								operationUuid,
								operationUuid === removedMember.operationUuid
									? changedKey
									: heldPrefix,
							]),
						)
					: heldPrefix,
			);
			source = newSource;
			const saved = await commitGuardedBatch({
				appId,
				actorUserId: actor,
				expectedProjectId: project,
				kind: "autosave",
				batchId: testUuid("a later edit to a form using the joined namespace"),
				mutations: admitMutationBatch([
					{
						kind: "renameForm",
						uuid: removedMember.formUuid,
						newId: "Confirm the sample",
					},
				]),
			});
			publishedRevision = saved.seq;
			await h
				.db()
				.updateTable("app_deployment_resources")
				.set({
					review_generation: testUuid("HQ review joined keyed namespaces"),
					reviewed_nova_revision: publishedRevision,
				})
				.where("deployment_id", "=", deployment)
				.where("kind", "=", "app")
				.execute();
			if (changedToDerived)
				await h
					.db()
					.deleteFrom("app_deployment_keyed_case_ids")
					.where("deployment_id", "=", deployment)
					.where("nova_operation_uuid", "=", removedMember.operationUuid)
					.execute();
			else
				await h
					.db()
					.updateTable("app_deployment_keyed_case_ids")
					.set({ case_id_prefix: singleKeyChange ? changedKey : heldPrefix })
					.where("deployment_id", "=", deployment)
					.$if(singleKeyChange, (query) =>
						query.where(
							"nova_operation_uuid",
							"=",
							removedMember.operationUuid,
						),
					)
					.execute();
			await h
				.db()
				.updateTable("app_deployment_baselines")
				.set({
					origin: "changes",
					nova_revision: publishedRevision,
					source_gzip: gzipSync(source),
					source_bytes: Buffer.byteLength(source),
					source_digest: createHash("sha256").update(source).digest("hex"),
					observed_at: new Date(),
				})
				.where("deployment_id", "=", deployment)
				.execute();
		}
		if (removeFirstForm) {
			const informationForm = testUuid(
				"survey after stopping sample collection",
			);
			await commitGuardedBatch({
				appId,
				actorUserId: actor,
				expectedProjectId: project,
				kind: "autosave",
				batchId: testUuid("remove a published keyed form"),
				mutations: admitMutationBatch([
					{ kind: "removeForm", uuid: removedMember.formUuid },
					...(removedEveryWriter
						? [
								{ kind: "removeForm" as const, uuid: forms[0].formUuid },
								{
									kind: "addForm" as const,
									moduleUuid: withBoth.moduleOrder[0],
									form: {
										uuid: informationForm,
										id: "read_information",
										name: "Read information",
										type: "survey" as const,
									},
								},
								{
									kind: "addField" as const,
									parentUuid: informationForm,
									field: f({
										uuid: testUuid("read information comment"),
										id: "comment",
										kind: "text",
										label: proseText("Comment"),
									}),
								},
							]
						: []),
				]),
			});
		}
		if (publishedRemoval) {
			const newer = await loadApp(appId);
			if (!newer)
				throw new Error("The app with one remaining form is missing.");
			publishedRevision = newer.mutation_seq;
			if (stopped || recoverFromImport)
				source = publishedSource(
					hydratePersistedBlueprint(newer.blueprint),
					heldPrefix,
				);
			await h
				.db()
				.updateTable("app_deployment_baselines")
				.set({
					nova_revision: publishedRevision,
					source_gzip: gzipSync(source),
					source_bytes: Buffer.byteLength(source),
					source_digest: createHash("sha256").update(source).digest("hex"),
					...(recoverFromImport && {
						observed_at: new Date(),
						origin: "changes",
					}),
				})
				.where("deployment_id", "=", deployment)
				.execute();
			if (history !== "removed-non-anchor")
				await h
					.db()
					.deleteFrom("app_deployment_keyed_case_ids")
					.where("deployment_id", "=", deployment)
					.$if(!removedEveryWriter, (query) =>
						query.where(
							"nova_operation_uuid",
							"=",
							removedMember.operationUuid,
						),
					)
					.execute();
			if (recoverFromArchive && !replacing) {
				await h
					.db()
					.insertInto("app_deployment_identities")
					.values({
						deployment_id: deployment,
						entity_kind: "form",
						nova_entity_uuid: firstScope.formUuid,
						unique_id: "a".repeat(32),
						xmlns: null,
					})
					.execute();
				await expectEvidenceNeed(
					keyedCaseOriginRepair().scan(appId),
					appId,
					removedEveryWriter ? "verified checkpoint" : "identity archive",
				);
				const [receipt] = Object.keys(archived);
				await expect(
					keyedCaseOriginRepair({ [receipt]: {} }).scan(appId),
				).rejects.toThrow("do not match HQ receipt");
			}
		}
		if (stopped) {
			await h
				.db()
				.transaction()
				.execute(async (tx) => {
					await tx
						.selectFrom("apps")
						.select("id")
						.where("id", "=", appId)
						.forUpdate()
						.executeTakeFirstOrThrow();
					await tx
						.selectFrom("app_deployments")
						.select("id")
						.where("id", "=", deployment)
						.forUpdate()
						.executeTakeFirstOrThrow();
					expect(
						await endDeploymentInTransaction(tx, {
							appId,
							deploymentId: deployment,
							remoteAppId: "b".repeat(32),
							byUserId: actor,
							reason: endedReason,
							at: new Date(),
						}),
					).toEqual({ ended: true });
				});
			expect(
				await h
					.db()
					.selectFrom("app_deployment_keyed_case_ids")
					.select("deployment_id")
					.where("deployment_id", "=", deployment)
					.execute(),
			).toEqual([]);
		}
		if (replacing) {
			const scope = {
				appId,
				projectId: project,
				actorUserId: actor,
				role: "owner",
			} as const;
			const target = {
				server: "production",
				domain: "synthetic-samples",
			} as const;
			const shell = "d".repeat(32);
			const now = new Date().toISOString();
			const writeId = await admitAppCreate(scope, target, {
				expectedEndings: 1,
			});
			await recordCreatedRemoteApp(
				scope,
				target,
				{
					remoteId: shell,
					expectedEndings: 1,
					baseline: {
						origin: "unread",
						remoteAppId: shell,
						novaRevision: null,
						sourceGzip: null,
						sourceBytes: null,
						sourceDigest: null,
						ownership: null,
						discard: null,
						observedAt: now,
						mediaFiles: { kind: "keep" },
						firstPublish: { kind: "set", list: null },
					},
				},
				{
					writeIds: [writeId],
					settle: [
						{
							writeIds: [writeId],
							how: { kind: "settled", resourceId: shell },
						},
					],
				},
			);
			const upload = await h
				.db()
				.selectFrom("app_deployment_resources")
				.select("push_token")
				.where("deployment_id", "=", deployment)
				.where("kind", "=", "app")
				.where("remote_id", "=", shell)
				.executeTakeFirstOrThrow();
			const importWrite = await admitAppWrite(scope, target, {
				remoteAppId: shell,
				expectedEndings: 1,
				observedPushToken: upload.push_token,
				compiledAtSeq: publishedRevision,
				compiledIdentity: await readTargetIdentity(scope, target),
				writeKind: "import",
			});
			if (importWrite.kind !== "admitted")
				throw new Error(`The replacement upload was ${importWrite.kind}.`);
			await recordImportAcknowledgement(
				scope,
				target,
				importWrite.writeId,
				shell,
				{
					version: 2,
					acceptedVersion: 2,
					managesInstallations: false,
				},
			);
			await recordRemoteResource(
				scope,
				target,
				{
					kind: "app",
					novaResourceId: appId,
					remoteId: shell,
					ownership: "nova-created",
					pushedRevision: publishedRevision,
					remoteRevision: 2,
					uploadedAt: now,
					expectedEndings: 1,
					baseline: {
						origin: "push",
						remoteAppId: shell,
						novaRevision: publishedRevision,
						sourceGzip: gzipSync(source),
						sourceBytes: Buffer.byteLength(source),
						sourceDigest: createHash("sha256").update(source).digest("hex"),
						ownership: OWNERSHIP,
						observedAt: now,
						discard: null,
						mediaFiles: { kind: "keep" },
						firstPublish: { kind: "set", list: null },
					},
				},
				{
					writeIds: [importWrite.writeId],
					settle: [
						{ writeIds: [importWrite.writeId], how: { kind: "settled" } },
					],
				},
			);
			expect(
				(
					await h
						.db()
						.selectFrom("app_deployment_baselines")
						.select("remote_app_id")
						.where("deployment_id", "=", deployment)
						.executeTakeFirstOrThrow()
				).remote_app_id,
			).toBe(shell);
		}
		if (history === "stopped-preflight") {
			await foldDeploymentAttempt(
				{ appId, projectId: project, role: "owner", actorUserId: actor },
				{ server: "production", domain: "synthetic-samples" },
				"preflight",
				{ status: "succeeded", at: new Date().toISOString() },
				{ ensure: true, expectedEndings: 1 },
			);
		}
		if (history === "remote-missing") {
			const mapping = await h
				.db()
				.selectFrom("app_deployment_resources")
				.select(["remote_id", "push_token"])
				.where("deployment_id", "=", deployment)
				.where("kind", "=", "app")
				.executeTakeFirstOrThrow();
			const at = new Date().toISOString();
			const observed = await applyDeploymentObservation(
				{ appId, projectId: project, role: "owner", actorUserId: actor },
				{ server: "production", domain: "synthetic-samples" },
				{
					observedRemoteId: mapping.remote_id,
					observedPushToken: mapping.push_token,
					remoteRevision: null,
					outcomes: [
						[
							"upload",
							{
								status: "failed",
								at,
								failure: {
									code: "remote_app_missing",
									message: "The HQ app is missing.",
									details: [],
								},
							},
						],
					],
				},
			);
			expect(observed.applied).toBe(true);
			expect(observed.view.active[0]?.remoteMissingAt).toBeTruthy();
		}
		if (moving) {
			const destination = "project-with-older-publish-receipt";
			await h.seedProjectMember(actor, destination, "owner");
			const moved = await h
				.db()
				.transaction()
				.execute((tx) =>
					commitAppProjectMoveInTransaction(
						tx,
						{
							appId,
							expectedFromProjectId: project,
							toProjectId: destination,
							actorUserId: actor,
							assetIdMap: new Map(),
						},
						{
							batchId: testUuid(
								"move beyond an older accepted publish receipt",
							),
						},
					),
				);
			expect(moved).toMatchObject({ kind: "moved" });
			const [receiptId] = Object.keys(archived);
			const oldReceipt = await h
				.db()
				.selectFrom("hq_remote_writes")
				.select("project_id")
				.where("id", "=", receiptId)
				.executeTakeFirstOrThrow();
			expect(oldReceipt.project_id).toBe(project);
			activeProject = destination;
		}
		const {
			apply: applyKeyedCaseOriginRepair,
			scan: scanKeyedCaseOriginRepair,
			verify: verifyKeyedCaseOriginRepair,
		} = keyedCaseOriginRepair(archived);
		if (joinedDifferentKey || singleKeyChange) {
			await expectEvidenceNeed(
				keyedCaseOriginRepair().scan(appId),
				appId,
				"whose HQ key may have changed",
			);
			const afterJoin = await h
				.db()
				.startTransaction()
				.setAccessMode("read only")
				.setIsolationLevel("repeatable read")
				.execute();
			try {
				await expectEvidenceNeed(
					keyedCaseOriginRepair({}, afterJoin).scan(appId),
					appId,
					"whose HQ key may have changed",
				);
			} finally {
				await afterJoin.rollback().execute();
			}
		}
		if (singleKeyChange) return;
		await softDeleteApp(appId, actor);
		const target = {
			server: "production",
			domain: "synthetic-samples",
		} as const;
		const originalScope = {
			appId,
			projectId: project,
			actorUserId: actor,
			role: "owner",
		} as const;
		let pendingWrite: string | undefined;
		if (pendingRestore) {
			const other = await birthAdoptedApp(h, {
				appId: testUuid("second app awaiting a remote write"),
				projectId: project,
				actorUserId: actor,
				target,
				remoteAppId: "b".repeat(32),
			});
			const write = await admitAppWrite(other.scope, target, {
				remoteAppId: other.remoteAppId,
				observedPushToken: appMappingToken(other.deployment),
				compiledIdentity: other.targetIdentity,
				expectedEndings: 0,
				writeKind: "media",
			});
			if (write.kind !== "admitted")
				throw new Error("The second app could not start a write.");
			pendingWrite = write.writeId;
			await softDeleteApp(other.scope.appId, actor);
			await restoreApp(appId, actor);
			expect(await settleReleasedClaims(originalScope)).toMatchObject({
				waiting: [target],
			});
		}
		const {
			entries: [stale],
		} = verifyKeyedCaseOriginRepair(await scanKeyedCaseOriginRepair(appId));
		if (!stale) throw new Error("The released app must still be in the scan.");
		const revisedSource = hqSourceBaselineText({
			...JSON.parse(source),
			name: "Updated HQ title",
		});
		await h
			.db()
			.updateTable("app_deployment_baselines")
			.set({
				source_gzip: gzipSync(revisedSource),
				source_bytes: Buffer.byteLength(revisedSource),
				source_digest: createHash("sha256").update(revisedSource).digest("hex"),
			})
			.where("deployment_id", "=", deployment)
			.execute();
		await expect(applyKeyedCaseOriginRepair(stale)).rejects.toThrow(
			"evidence changed",
		);
		await h
			.db()
			.updateTable("app_deployment_baselines")
			.set({
				source_gzip: gzipSync(source),
				source_bytes: Buffer.byteLength(source),
				source_digest: createHash("sha256").update(source).digest("hex"),
			})
			.where("deployment_id", "=", deployment)
			.execute();
		const {
			entries: [reviewed],
		} = verifyKeyedCaseOriginRepair(await scanKeyedCaseOriginRepair(appId));
		if (!reviewed) throw new Error("The rescanned app is missing.");
		expect(await applyKeyedCaseOriginRepair(reviewed)).toBe("repaired");
		expect(await applyKeyedCaseOriginRepair(reviewed)).toBe("already-applied");
		expect((await scanKeyedCaseOriginRepair(appId)).entries).toEqual([]);
		if (pendingWrite === undefined) {
			await restoreApp(appId, actor);
		} else {
			expect(await settleReleasedClaims(originalScope)).toMatchObject({
				waiting: [target],
			});
			await settleRemoteWrites([pendingWrite], { kind: "settled" });
			expect(await settleReleasedClaims(originalScope)).toMatchObject({
				waiting: [],
			});
		}
		const repaired = await loadApp(appId);
		if (!repaired) throw new Error("The repaired app is missing.");
		const doc = hydratePersistedBlueprint(repaired.blueprint);
		if (removedEveryWriter) {
			const retired = await h
				.db()
				.transaction()
				.execute((tx) =>
					readRetainedKeyNamespaces(tx, appId, repaired.mutation_seq),
				);
			expect(retired.scopes.get(heldPrefix)).toEqual(
				expect.arrayContaining(
					forms.map(({ formUuid, operationUuid }) => ({
						formUuid,
						operationUuid,
						caseType: "sample",
					})),
				),
			);
			expect(retired.anchors.get(heldPrefix)).toEqual(firstScope);
			const cases = await caseDb
				.selectFrom("cases")
				.select("case_id")
				.where("app_id", "=", appId)
				.where("case_type", "=", "sample")
				.execute();
			expect(new Set(cases.map(({ case_id }) => case_id))).toEqual(
				new Set(created),
			);
			return;
		}
		const reference = await loadReferenceDocument({
			appId,
			novaRevision: publishedRevision,
			head: { doc, seq: repaired.mutation_seq },
		});
		expect(reference.kind).toBe("ok");
		if (reference.kind !== "ok")
			throw new Error("The HQ comparison became unavailable.");
		expect(reference.doc.forms[removedMember.formUuid] !== undefined).toBe(
			!publishedRemoval,
		);
		if (removeFirstForm)
			expect(doc.forms[removedMember.formUuid]).toBeUndefined();
		if (joinedDifferentKey) {
			const retired = await h
				.db()
				.transaction()
				.execute((tx) =>
					readRetainedKeyNamespaces(tx, appId, repaired.mutation_seq),
				);
			const restoredScope = {
				formUuid: removedMember.formUuid,
				operationUuid: removedMember.operationUuid,
				caseType: "sample",
			};
			expect(retired.scopes.get(originalSecondKey)).toEqual([restoredScope]);
			expect(retired.anchors.get(originalSecondKey)).toEqual(restoredScope);
			expect(
				deriveAuthoredCaseId({ appId, ...restoredScope }, "A17"),
			).toMatchObject({
				ok: true,
				caseId: created[0],
			});
			for (const { formUuid } of survivingForms)
				expect(
					doc.forms[formUuid].caseOperations?.[0]?.placement,
				).toMatchObject({
					keyedCaseOrigin: { prefix: heldPrefix, legacyScopes: [firstScope] },
				});
		}
		for (const form of survivingForms)
			created.push(await submit(repaired, form));
		const saved = await caseDb
			.selectFrom("cases")
			.select(["case_id", "case_name"])
			.where("app_id", "=", appId)
			.where("project_id", "=", activeProject)
			.where("case_type", "=", "sample")
			.execute();
		if (joinedDifferentKey) {
			expect(created[1]).not.toBe(created[0]);
			expect(created[2]).toBe(created[1]);
			expect(new Set(saved.map(({ case_id }) => case_id))).toEqual(
				new Set(created),
			);
		} else {
			expect(saved).toEqual([
				{ case_id: created[0], case_name: survivingForms.at(-1)?.id },
			]);
			expect(created[1]).toBe(created[0]);
		}
		for (const snapshot of [doc, reference.doc]) {
			const identities = survivingForms.map(({ formUuid, operationUuid }) => {
				const placement =
					snapshot.forms[formUuid].caseOperations?.[0].placement;
				if (placement?.kind !== "save-to-case")
					throw new Error("The original case block is missing.");
				expect(placement.keyedCaseOrigin?.prefix).toBe(heldPrefix);
				if (publishedRemoval)
					expect(placement.keyedCaseOrigin?.legacyAnchor).toEqual(firstScope);
				expect(placement.keyedCaseOrigin?.legacyScopes).toEqual(
					joinedDifferentKey
						? [firstScope]
						: expect.arrayContaining(
								forms.map(({ formUuid, operationUuid }) => ({
									formUuid,
									operationUuid,
									caseType: "sample",
								})),
							),
				);
				return deriveAuthoredCaseId(
					caseIdScopeWithOrigin(
						{
							appId,
							formUuid,
							operationUuid,
							caseType: "sample",
						},
						placement.keyedCaseOrigin,
					),
					"A17",
				);
			});
			expect(identities[0]).toMatchObject({ ok: true });
			if (identities.length > 1) expect(identities[1]).toEqual(identities[0]);
		}
	},
);
