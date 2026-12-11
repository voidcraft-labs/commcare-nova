/** Real app birth, authorization, worker materialization and form submission.
 * Only the authenticated request session is supplied at its external boundary. */
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildCaseTypeMap,
	CaseNotFoundError,
	type CaseOperationProgram,
	withProjectContext,
} from "@/lib/case-store";
import { createExplicitBlankApp } from "@/lib/db/appGenesis";
import { commitAppProjectMove } from "@/lib/db/apps";
import { updateCaseOperationMutations } from "@/lib/doc/caseOperationMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { planFieldCaseWrite } from "@/lib/doc/fieldCaseWriteMutations";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { Mutation } from "@/lib/doc/types";
import { type BlueprintDoc, USERCASE_CASE_TYPE } from "@/lib/domain";
import { SEARCH_READING } from "@/lib/domain/expression/temporalType";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { webAppsDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { submitFormAction } from "@/lib/preview/engine/caseDataBinding";
import type { SubmissionMutation } from "@/lib/preview/engine/caseDataBindingTypes";
import { FormEngine } from "@/lib/preview/engine/formEngine";
import { readFormOpeningAction } from "@/lib/preview/engine/formOpeningAction";
import { resolveAuthorizedPreviewContext } from "@/lib/preview/engine/previewAuthorization";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { syncUsercaseRow } from "../syncUsercaseRow";
import { applyBlueprintChangeProposal } from "./admittedWriterTestHelpers";
import { setupAppStateTestDb } from "./appStateTestDb";

const ACTOR = "worker-in-many-apps";
const PROJECT = "worker-project-one";
const OTHER_PROJECT = "worker-project-two";
const PROPERTY = testUuid("worker-identity-visits");
const WORKER = {
	id: ACTOR,
	username: "Amara",
	personName: "Amara",
	email: "",
	locationIds: [],
};
vi.mock("@/lib/auth-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: {
			id: "worker-in-many-apps",
			name: "Amara",
			email: "amara@dimagi.com",
		},
		session: { id: "worker-in-many-apps-session" },
	}),
}));
const h = setupAppStateTestDb("usercase_identity_", {
	authSchema: "migrated",
	poolMax: 4,
});
beforeEach(async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic worker opening secret");
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await h.seedProjectMember(ACTOR, OTHER_PROJECT, "owner");
	// The live browser session every Project data read locks.
	await sql`INSERT INTO auth_session(id,token,"userId","expiresAt","createdAt","updatedAt")
		VALUES ('worker-in-many-apps-session','usercase-token',${ACTOR},now()+interval '1 hour',now(),now())
		ON CONFLICT (id) DO NOTHING`.execute(h.db());
});
afterEach(() => {
	vi.unstubAllEnvs();
});

/** A form saving to the worker's record opens as the browser opens it: the
 * server signs the restore it read, and the submission carries that opening. */
async function openedSubmission(
	appId: string,
	doc: BlueprintDoc,
	fill: (engine: FormEngine) => void,
): Promise<SubmissionMutation> {
	const form = Object.values(doc.forms)[0];
	const module = moduleUuidOfForm(doc, form.uuid);
	if (!module) throw new Error("The starter form has no menu");
	const run = crypto.randomUUID();
	const entry = crypto.randomUUID();
	const opening = await readFormOpeningAction(
		{
			app: appId,
			module,
			form: form.uuid,
			run,
			entry,
			blueprintDigest: canonicalJsonDigest(toPersistableDoc(doc)),
		},
		webAppsDevice(),
	);
	if (opening.kind !== "opening")
		throw new Error(`Form opening failed: ${JSON.stringify(opening)}`);
	const preview = await resolveAuthorizedPreviewContext({
		appId,
		required: "edit",
		loadBlueprint: true,
	});
	if (preview.kind !== "ready")
		throw new Error(`Preview refused: ${preview.kind}`);
	const engine = new FormEngine(
		{
			doc,
			form,
			formUuid: form.uuid,
			fields: doc.fields,
			fieldOrder: doc.fieldOrder,
			caseTypes: doc.caseTypes ?? [],
			userProperties: doc.userProperties,
		},
		undefined,
		undefined,
		preview.identity,
	);
	fill(engine);
	return {
		...engine.computeSubmissionMutation({ entryKey: entry }),
		formOpening: { module, run, evidence: opening.evidence },
	};
}

function submitOpened(
	mutation: SubmissionMutation,
	appId: string,
	doc: BlueprintDoc,
) {
	return submitFormAction(
		mutation,
		appId,
		canonicalJsonDigest(toPersistableDoc(doc)),
		undefined,
		undefined,
		undefined,
		webAppsDevice(),
	);
}

async function create(projectId = PROJECT) {
	const birth = await createExplicitBlankApp(
		ACTOR,
		projectId,
		crypto.randomUUID(),
	);
	const field = Object.values(birth.blueprint.fields)[0];
	if (field.kind !== "text") throw new Error("Expected canonical text starter");
	// The worker property, then the question's "Saves to" the worker's record,
	// planned as the builder plans it: an update of the worker's record.
	const property: Mutation = {
		kind: "addUserProperty",
		property: { uuid: PROPERTY, slug: "visits", label: "Visits" },
	};
	const withProperty = mutationCommitVerdict(
		hydratePersistedBlueprint(birth.blueprint),
		[property],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!withProperty.ok) throw new Error("The worker property was refused.");
	const write = planFieldCaseWrite(withProperty.nextDoc, field.uuid, {
		caseType: USERCASE_CASE_TYPE,
		property: "visits",
	});
	if (!write.ok) throw new Error(write.message);
	const edited = await applyBlueprintChangeProposal({
		appId: birth.appId,
		userId: ACTOR,
		expectedProjectId: projectId,
		batchId: crypto.randomUUID(),
		kind: "autosave",
		guard: { mutations: [property, ...write.mutations] },
	});
	return {
		appId: birth.appId,
		projectId,
		doc: edited.committedDoc,
		fieldUuid: field.uuid,
	};
}
async function ensure(app: Awaited<ReturnType<typeof create>>) {
	const store = await withProjectContext(app.projectId, ACTOR, ACTOR);
	return syncUsercaseRow(store, {
		appId: app.appId,
		worker: WORKER,
		authored: {},
		doc: app.doc,
		projectSpace: null,
		ensureOnly: true,
	});
}
async function rows(appId: string) {
	return (
		await h
			.pool()
			.query(
				"SELECT case_id, owner_id, project_id, status, properties FROM cases WHERE app_id=$1 AND case_type='commcare-user' ORDER BY case_id",
				[appId],
			)
	).rows;
}
async function workerSubmissionArgs(app: Awaited<ReturnType<typeof create>>) {
	const row = await h
		.db()
		.selectFrom("apps")
		.select("mutation_seq")
		.where("id", "=", app.appId)
		.executeTakeFirstOrThrow();
	const formUuid = Object.values(app.doc.forms)[0].uuid;
	const visits = {
		kind: "term",
		term: { kind: "literal", value: "must-not-land" },
	} as const;
	const operations: CaseOperationProgram = {
		formUuid,
		operations: [
			{
				operation: {
					uuid: testUuid("usercase-identity-worker-record"),
					id: "worker_record",
					action: "update",
					caseType: USERCASE_CASE_TYPE,
					target: { kind: "worker-record" },
					writes: [{ property: "visits", value: visits }],
				},
				guardConditions: [],
				expressionSnapshotTypes: { links: new Map() },
			},
		],
		scopes: [{ iterations: [{ formFields: new Map() }] }],
		caseTypeSchemas: buildCaseTypeMap(app.doc),
	};
	return {
		appId: app.appId,
		ordinary: { kind: "none" as const },
		operations,
		submissionReceipt: {
			entryKey: crypto.randomUUID(),
			formUuid: Object.values(app.doc.forms)[0].uuid,
			expectedAppMutationSeq: Number(row.mutation_seq),
			blueprintDigest: canonicalJsonDigest(toPersistableDoc(app.doc)),
			requestDigest: canonicalJsonDigest({ visits: "must-not-land" }),
		},
	};
}

async function submit(app: Awaited<ReturnType<typeof create>>, answer: string) {
	const field = app.doc.fields[app.fieldUuid];
	const mutation = await openedSubmission(app.appId, app.doc, (engine) =>
		engine.setValue(`/data/${field.id}`, answer),
	);
	const result = await submitOpened(mutation, app.appId, app.doc);
	expect(result.kind).toBe("survey");
	if (result.kind !== "survey") throw new Error(JSON.stringify(result));
	expect(result.caseDatabasePatch?.rows).toHaveLength(1);
	const [saved] = await rows(app.appId);
	expect(result.caseDatabasePatch?.rows[0]).toMatchObject({
		case_id: saved.case_id,
		properties: { visits: answer, hq_user_id: ACTOR },
	});
	expect(saved.properties.visits).toBe(answer);
	const refreshed = await resolveAuthorizedPreviewContext({
		appId: app.appId,
		required: "edit",
		loadBlueprint: true,
	});
	if (refreshed.kind !== "ready") throw new Error("Preview reload refused");
	expect(refreshed.identity.usercase.visits).toBe(answer);
	return { saved, result, mutation };
}

it.each([PROJECT, OTHER_PROJECT])(
	"one signed-in worker gets independent records and form values across apps in %s",
	async (secondProject) => {
		const first = await create(),
			second = await create(secondProject);
		await ensure(first);
		await ensure(second);
		const a = await submit(first, "7"),
			b = await submit(second, "19");
		expect(a.saved.case_id).not.toBe(b.saved.case_id);
		expect(a.saved.owner_id).toBe(ACTOR);
		expect(b.saved.owner_id).toBe(ACTOR);
		expect(a.saved.project_id).toBe(PROJECT);
		expect(b.saved.project_id).toBe(secondProject);
		expect((await rows(first.appId))[0].properties.visits).toBe("7");
		expect(await submitOpened(a.mutation, first.appId, first.doc)).toEqual(
			a.result,
		);
	},
);

it("concurrent first resolutions converge on one persisted row", async () => {
	const app = await create();
	const results = await Promise.allSettled(
		Array.from({ length: 6 }, () => ensure(app)),
	);
	expect(results.map((result) => result.status)).toEqual(
		Array(6).fill("fulfilled"),
	);
	expect(await rows(app.appId)).toHaveLength(1);
	expect(
		results.filter(
			(result) => result.status === "fulfilled" && result.value.created,
		),
	).toHaveLength(1);
	await submit(app, "23");
});

it.each([ACTOR, "retained-worker-case"])(
	"preserves existing worker row %s through ensure, Project move, and form write",
	async (legacyId) => {
		const app = await create();
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.insert({
			appId: app.appId,
			row: {
				case_id: legacyId,
				case_type: USERCASE_CASE_TYPE,
				case_name: "Amara",
				status: "open",
				properties: { hq_user_id: ACTOR, visits: "legacy" },
			},
		});
		await ensure(app);
		expect(await rows(app.appId)).toHaveLength(1);
		expect((await rows(app.appId))[0].case_id).toBe(legacyId);
		await store.update({
			appId: app.appId,
			caseId: legacyId,
			patch: { properties: { visits: "before-move" } },
		});
		expect(
			await commitAppProjectMove(app.appId, {
				toProjectId: OTHER_PROJECT,
				expectedFromProjectId: PROJECT,
				actorUserId: ACTOR,
				assetIdMap: new Map(),
			}),
		).toEqual({ kind: "moved" });
		const moved = { ...app, projectId: OTHER_PROJECT };
		await ensure(moved);
		expect((await rows(app.appId))[0]).toMatchObject({
			case_id: legacyId,
			project_id: OTHER_PROJECT,
			properties: { visits: "before-move" },
		});
		await submit(moved, "31");
	},
);

it("keeps copied persona identities separate and closes only the removed app's record", async () => {
	const first = await create(),
		second = await create();
	const personaUuid = testUuid("shared-worker-blueprint-identity");
	for (const app of [first, second])
		await applyBlueprintChangeProposal({
			appId: app.appId,
			userId: ACTOR,
			expectedProjectId: app.projectId,
			batchId: crypto.randomUUID(),
			kind: "autosave",
			guard: {
				mutations: [
					{ kind: "addPersona", persona: { uuid: personaUuid, name: "Asha" } },
				],
			},
		});
	const [a] = await rows(first.appId),
		[b] = await rows(second.appId);
	expect(a.case_id).not.toBe(b.case_id);
	expect(a.properties.hq_user_id).toBe(personaUuid);
	expect(b.properties.hq_user_id).toBe(personaUuid);
	await applyBlueprintChangeProposal({
		appId: first.appId,
		userId: ACTOR,
		expectedProjectId: first.projectId,
		batchId: crypto.randomUUID(),
		kind: "autosave",
		guard: { mutations: [{ kind: "removePersona", uuid: personaUuid }] },
	});
	expect((await rows(first.appId))[0].status).toBe("closed");
	expect((await rows(second.appId))[0]).toEqual(b);
});

it("preserves a closed worker row and refuses duplicate semantic identities", async () => {
	const app = await create(),
		store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.insert({
		appId: app.appId,
		row: {
			case_id: ACTOR,
			case_type: USERCASE_CASE_TYPE,
			case_name: "Closed worker",
			status: "closed",
			closed_on: new Date(),
			properties: { hq_user_id: ACTOR, visits: "retained" },
		},
	});
	const before = await rows(app.appId);
	expect((await ensure(app)).stored?.visits).toBe("retained");
	await expect(
		store.applySubmission(await workerSubmissionArgs(app)),
	).rejects.toBeInstanceOf(CaseNotFoundError);
	expect(await rows(app.appId)).toEqual(before);
	await store.insert({
		appId: app.appId,
		row: {
			case_id: "duplicate-worker-identity",
			case_type: USERCASE_CASE_TYPE,
			case_name: "Duplicate",
			status: "open",
			properties: { hq_user_id: ACTOR, visits: "other" },
		},
	});
	const duplicated = await rows(app.appId);
	expect(await ensure(app)).toEqual({ created: false, changed: 0, stored: {} });
	await expect(
		store.applySubmission(await workerSubmissionArgs(app)),
	).rejects.toThrow("More than one worker record");
	expect(await rows(app.appId)).toEqual(duplicated);
});

it("reopens the same worker case on active profile sync", async () => {
	const app = await create();
	await ensure(app);
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	const [original] = await rows(app.appId);
	await store.closeWorkerProfile?.(app.appId);
	expect((await rows(app.appId))[0]).toMatchObject({
		case_id: original.case_id,
		status: "closed",
	});
	await ensure(app);
	expect((await rows(app.appId))[0].status).toBe("closed");
	const synced = await syncUsercaseRow(store, {
		appId: app.appId,
		worker: WORKER,
		authored: {},
		doc: app.doc,
		projectSpace: null,
	});
	expect(synced.created).toBe(false);
	expect(await rows(app.appId)).toEqual([
		expect.objectContaining({ case_id: original.case_id, status: "open" }),
	]);
});

it.each(["external_id", "hq_user_id"] as const)(
	"keeps the signed worker case when a profile save replaces it after opening (%s)",
	async (property) => {
		const app = await create();
		await ensure(app);
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		const [original] = await rows(app.appId);
		const field = app.doc.fields[app.fieldUuid];
		const note = "Saved after the profile changed";
		const oldForm = await openedSubmission(app.appId, app.doc, (engine) =>
			engine.setValue(`/data/${field.id}`, note),
		);

		const changedId = "alternate-worker-id";
		await store.update({
			appId: app.appId,
			caseId: original.case_id,
			patch: {
				external_id: changedId,
				...(property === "hq_user_id" && {
					properties: { hq_user_id: changedId },
				}),
			},
		});
		const replacement = await syncUsercaseRow(store, {
			appId: app.appId,
			worker: WORKER,
			authored: {},
			doc: app.doc,
			projectSpace: null,
		});
		expect(replacement.created).toBe(true);
		const saved = await submitOpened(oldForm, app.appId, app.doc);
		expect(saved.kind, JSON.stringify(saved)).toBe("survey");
		const retained = await rows(app.appId);
		expect(retained).toHaveLength(2);
		expect(
			retained.find(({ case_id }) => case_id === original.case_id)?.properties
				.visits,
		).toBe(note);
		expect(
			retained.find(({ case_id }) => case_id !== original.case_id)?.properties
				.visits,
		).toBe("");
	},
);

it.each(["external_id", "hq_user_id"] as const)(
	"keeps a signed %s write and creates the replacement only when the profile syncs",
	async (property) => {
		const app = await create();
		await ensure(app);
		const [initial] = await rows(app.appId);
		const [form] = Object.values(app.doc.forms);
		const [operation] = form.caseOperations ?? [];
		const [write] = operation?.writes ?? [];
		if (!operation || !write)
			throw new Error("The form needs a worker update.");
		const saved = await applyBlueprintChangeProposal({
			appId: app.appId,
			userId: ACTOR,
			expectedProjectId: PROJECT,
			batchId: crypto.randomUUID(),
			kind: "autosave",
			guard: {
				mutations: updateCaseOperationMutations(app.doc, form.uuid, {
					...operation,
					writes: [{ ...write, property }],
				}),
			},
		});
		const doc = saved.committedDoc;
		const answer = "alternate-worker-key";
		const mutation = await openedSubmission(app.appId, doc, (engine) =>
			engine.setValue(`/data/${doc.fields[app.fieldUuid].id}`, answer),
		);
		const result = await submitOpened(mutation, app.appId, doc);
		if (result.kind !== "survey")
			throw new Error(
				`Worker rekey submission failed: ${JSON.stringify(result)}`,
			);
		const physical = async () =>
			(
				await h
					.pool()
					.query(
						"SELECT case_id, external_id, worker_profile_origin_id, properties FROM cases WHERE app_id=$1 AND case_type='commcare-user'",
						[app.appId],
					)
			).rows;
		const [updated] = await physical();
		expect(updated).toMatchObject({
			case_id: initial.case_id,
			external_id: answer,
			worker_profile_origin_id: ACTOR,
			properties: { hq_user_id: property === "hq_user_id" ? answer : ACTOR },
		});
		const ensured = await ensure({ ...app, doc });
		expect(ensured.created).toBe(false);
		expect(ensured.stored?.external_id).toBe(
			property === "external_id" ? answer : undefined,
		);
		expect(await physical()).toEqual([updated]);
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		const args = {
			appId: app.appId,
			worker: WORKER,
			authored: {},
			doc,
			projectSpace: null,
		};
		const synced = await Promise.all([
			syncUsercaseRow(store, args),
			syncUsercaseRow(store, args),
		]);
		expect(synced.filter(({ created }) => created)).toHaveLength(1);
		const after = await physical();
		expect(after).toHaveLength(2);
		expect(after.find(({ case_id }) => case_id === initial.case_id)).toEqual(
			updated,
		);
		const replacement = after.find(
			({ case_id }) => case_id !== initial.case_id,
		);
		expect(replacement).toMatchObject({
			external_id: ACTOR,
			worker_profile_origin_id: ACTOR,
			properties: { hq_user_id: ACTOR },
		});
		const deviceRecord = await store.readWorkerRecord?.(app.appId);
		expect(deviceRecord?.hasHistory).toBe(true);
		expect(deviceRecord?.case?.case_id).toBe(
			property === "external_id" ? undefined : replacement.case_id,
		);
		expect((await ensure({ ...app, doc })).stored?.external_id).toBe(
			property === "external_id" ? undefined : ACTOR,
		);
	},
);

it("does not write a normal case whose id happens to equal the worker id", async () => {
	const app = await create();
	const changed = await applyBlueprintChangeProposal({
		appId: app.appId,
		userId: ACTOR,
		expectedProjectId: PROJECT,
		batchId: crypto.randomUUID(),
		kind: "autosave",
		guard: {
			mutations: [
				{ kind: "declareCaseType", caseType: "patient" },
				{
					kind: "addCaseProperty",
					caseType: "patient",
					property: {
						name: "visits",
						label: { parts: [{ kind: "text", text: "Visits" }] },
					},
				},
			],
		},
	});
	const doc = changed.committedDoc,
		store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.insert({
		appId: app.appId,
		row: {
			case_id: ACTOR,
			case_type: "patient",
			case_name: "Patient with colliding id",
			status: "open",
			properties: { visits: "unchanged" },
		},
	});
	const mutation = await openedSubmission(app.appId, doc, (engine) =>
		engine.setValue(`/data/${doc.fields[app.fieldUuid].id}`, "must-not-land"),
	);
	// Opening the form materializes the worker's record. Without it, the
	// write has no target, and the patient whose id is the worker's is no
	// stand-in for it.
	await h
		.pool()
		.query("DELETE FROM cases WHERE app_id=$1 AND case_type='commcare-user'", [
			app.appId,
		]);
	const result = await submitOpened(mutation, app.appId, doc);
	expect(result).toMatchObject({
		kind: "error",
		message:
			"The worker's record is missing or has changed. Reopen the form to load the current record.",
	});
	expect(await rows(app.appId)).toEqual([]);
	const actual = await store.query({
		reading: SEARCH_READING,
		appId: app.appId,
		caseType: "patient",
	});
	expect(actual).toHaveLength(1);
	expect(actual[0].properties.visits).toBe("unchanged");
});

it("refuses a matching worker record owned by another worker", async () => {
	const app = await create(),
		otherOwner = await withProjectContext(PROJECT, ACTOR, "different-worker");
	await otherOwner.insert({
		appId: app.appId,
		row: {
			case_id: "wrong-owner-usercase",
			case_type: USERCASE_CASE_TYPE,
			case_name: "Wrong owner",
			status: "open",
			properties: { hq_user_id: ACTOR, visits: "retained" },
		},
	});
	const before = await rows(app.appId);
	expect(await ensure(app)).toMatchObject({
		created: false,
		changed: 0,
		stored: {},
	});
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await expect(
		store.applySubmission(await workerSubmissionArgs(app)),
	).rejects.toBeInstanceOf(CaseNotFoundError);
	expect(await rows(app.appId)).toEqual(before);
	const synced = await syncUsercaseRow(store, {
		appId: app.appId,
		worker: WORKER,
		authored: {},
		doc: app.doc,
		projectSpace: null,
	});
	expect(synced.created).toBe(false);
	expect(await rows(app.appId)).toMatchObject([
		{
			case_id: "wrong-owner-usercase",
			owner_id: ACTOR,
			properties: { hq_user_id: ACTOR },
		},
	]);
});
