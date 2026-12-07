import { sql } from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap, withProjectContext } from "@/lib/case-store";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { readSubmittedFormAttachment } from "@/lib/db/formAttachments";
import { createBlueprintDocStore } from "@/lib/doc/store";
import { proseText } from "@/lib/domain";
import { formField, literal, term } from "@/lib/domain/expression";
import { previewAttachmentUrlPrefix } from "@/lib/hostnames";
import { submitFormAction } from "../caseDataBinding";
import { blueprintRevisionDigest } from "../caseDataBindingClient";
import { EngineController } from "../engineController";
import { readFormOpeningAction } from "../formOpeningAction";
import {
	restoreOpeningCases,
	restoreOpeningLookup,
} from "../formOpeningSnapshot";
import { resolveAuthorizedPreviewContext } from "../previewAuthorization";
import { webAppsDevice } from "./fixtures/previewDevices";

const ACTOR = "preview-link-editor";
const PROJECT = "preview-link-project";
const APP = "preview-link-app";
const SESSION = "preview-link-session";
const PHOTO = testUuid("preview-saved-photo");
const ADDRESS = testUuid("preview-saved-photo-address");
const COPY = testUuid("preview-saved-photo-address-copy");
const COMPOSED = testUuid("preview-saved-photo-address-composed");
vi.mock("@/lib/auth-utils", async (original) => ({
	...(await original<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: ACTOR, name: "Amara", email: "amara@dimagi.com" },
		session: { id: SESSION },
	}),
}));
const h = setupAppStateTestDb("preview_capture_case_link_", {
	authSchema: "migrated",
	poolMax: 4,
});
afterEach(() => vi.unstubAllEnvs());

it("commits the same submitted attachment to both case properties and authorizes access against the Project", {
	timeout: 30_000,
}, async () => {
	vi.stubEnv(
		"BETTER_AUTH_SECRET",
		"synthetic attachment preview signing secret",
	);
	const doc = buildDoc({
		appId: APP,
		caseTypes: [
			{
				name: "patient",
				properties: [
					"case_name",
					"photo_link",
					"copied_link",
					"composed_link",
				].map((name) => ({
					name,
					label: proseText(name),
				})),
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Patient name" },
				]),
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							f({
								id: "patient_name",
								kind: "text",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							f({
								id: "photo",
								kind: "image",
								uuid: PHOTO,
								caseWrite: { caseType: "patient", property: "photo_link" },
							}),
							f({
								id: "address",
								kind: "hidden",
								uuid: ADDRESS,
								calculate: term({ kind: "capture-link", field: PHOTO }),
							}),
							f({
								id: "copy",
								kind: "hidden",
								uuid: COPY,
								calculate: term(formField(ADDRESS)),
								caseWrite: { caseType: "patient", property: "copied_link" },
							}),
							f({
								id: "composed",
								kind: "hidden",
								uuid: COMPOSED,
								calculate: {
									kind: "concat",
									parts: [term(literal("")), term(formField(ADDRESS))],
								},
								caseWrite: { caseType: "patient", property: "composed_link" },
							}),
						],
					},
				],
			},
		],
	});
	await h.seedAppWithBlueprint(doc, {
		id: APP,
		owner: ACTOR,
		projectId: PROJECT,
	});
	await h.seedProjectMember("preview-link-viewer", PROJECT, "viewer");
	await sql`insert into auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		values (${SESSION}, ${SESSION}, ${ACTOR}, now() + interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId: APP,
		caseType: "patient",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});

	const [module] = doc.moduleOrder;
	const [form] = doc.formOrder[module];
	const device = webAppsDevice();
	const authorized = await resolveAuthorizedPreviewContext({
		appId: APP,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (authorized.kind !== "ready") throw new Error(JSON.stringify(authorized));
	const run = crypto.randomUUID();
	const entry = crypto.randomUUID();
	const digest = await blueprintRevisionDigest(doc);
	const opened = await readFormOpeningAction(
		{ app: APP, module, form, run, entry, bound: [], blueprintDigest: digest },
		device,
	);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	expect(opened.evidence.signature).toMatch(/^[0-9a-f]{64}$/);

	const readCases = async () =>
		(
			await sql<{ case_id: string; properties: Record<string, string> }>`
		select case_id, properties from cases where app_id = ${APP} and project_id = ${PROJECT} order by case_id
	`.execute(h.db())
		).rows;
	const otherCases = await readCases();

	const attachmentId = crypto.randomUUID();
	const name = `${attachmentId}.png`;
	const address = previewAttachmentUrlPrefix(APP) + name;
	await h
		.db()
		.insertInto("form_attachments")
		.values({
			attachment_id: attachmentId,
			attachment_name: name,
			app_id: APP,
			project_id: PROJECT,
			created_by: ACTOR,
			entry_key: entry,
			field_uuid: PHOTO,
			instance_path: "/data/photo",
			original_filename: "photo.png",
			extension: ".png",
			content_type: "image/png",
			size_bytes: 24,
			gcs_object_key: `captures-staged/${PROJECT}/${name}`,
			object_generation: "56",
			object_checksum: "synthetic-checksum",
			prepared_generation: "57",
			status: "prepared",
			next_preparation_at: null,
			expires_at: new Date(Date.now() + 60_000),
		})
		.execute();
	const readAs = (actorUserId: string) =>
		readSubmittedFormAttachment({
			appId: APP,
			actorUserId,
			attachmentName: name,
		});
	await expect(readAs("preview-link-viewer")).resolves.toBeUndefined();

	const docs = createBlueprintDocStore();
	docs.getState().load(doc);
	const engine = new EngineController();
	try {
		engine.setDocStore(docs);
		engine.setPreviewDevice(device);
		engine.setPreviewIdentity(authorized.identity);
		await engine.activateFormAsync(
			form,
			undefined,
			restoreOpeningCases(opened.projection.cases),
			undefined,
			{
				appId: APP,
				boundCases: [],
				menuSelections: {},
				openedEntryKey: entry,
				openingLookup: restoreOpeningLookup(opened.projection.lookup),
			},
		);
		expect(
			await engine.setValueAtAsync(
				"/data/patient_name",
				"Registered with attachment",
			),
		).toBe(true);
		const withoutFile = await engine.computeSubmissionMutationAsync({}, entry);
		expect(withoutFile).toBeDefined();
		expect(withoutFile?.mutation.attachmentRefs ?? []).toEqual([]);
		expect(
			withoutFile?.mutation.operationAnswers?.root.find(
				({ fieldUuid }) => fieldUuid === COMPOSED,
			)?.value,
		).toBe("");
		expect(await engine.setValueAtAsync("/data/photo", name)).toBe(true);
		const computed = await engine.computeSubmissionMutationAsync({}, entry);
		if (!computed) throw new Error("Expected a valid submission.");
		expect(computed.mutation.attachmentRefs).toEqual([
			{ attachmentName: name, fieldUuid: PHOTO, instancePath: "/data/photo" },
		]);
		expect(
			computed.mutation.operationAnswers?.root.find(
				({ fieldUuid }) => fieldUuid === COPY,
			)?.value,
		).toBe(address);
		const mutation = {
			...computed.mutation,
			formOpening: { run, module, evidence: opened.evidence },
		};
		const save = () =>
			submitFormAction(
				mutation,
				APP,
				digest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				run,
			);
		const accepted = await save();
		if (accepted.kind !== "registration")
			throw new Error(JSON.stringify(accepted));
		await expect(save()).resolves.toMatchObject({
			kind: "registration",
			caseId: accepted.caseId,
		});
		const stored = await readCases();
		expect(stored.filter(({ case_id }) => case_id !== accepted.caseId)).toEqual(
			otherCases,
		);
		expect(stored.find(({ case_id }) => case_id === accepted.caseId)).toEqual({
			case_id: accepted.caseId,
			properties: {
				photo_link: address,
				copied_link: address,
				composed_link: address,
			},
		});
		await expect(readAs("preview-link-viewer")).resolves.toMatchObject({
			object_generation: "57",
			gcs_object_key: `projects/${PROJECT}/captures/${name}`,
		});
		await expect(readAs("another-project-editor")).rejects.toMatchObject({
			name: "AppAccessError",
		});
	} finally {
		engine.dispose();
		await engine.awaitSettled();
	}
});
