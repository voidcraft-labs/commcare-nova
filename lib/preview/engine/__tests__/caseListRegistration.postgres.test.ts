import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap, withProjectContext } from "@/lib/case-store";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import { createBlueprintDocStore } from "@/lib/doc/store";
import { proseText, workerModuleOrder } from "@/lib/domain";
import { workerListDocument } from "@/lib/preview/workerModule";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";
import { loadCasesAction, submitFormAction } from "../caseDataBinding";
import { blueprintRevisionDigest } from "../caseDataBindingClient";
import {
	caseListActionReturns,
	previewRegisterAction,
} from "../caseListRegisterAction";
import { EngineController } from "../engineController";
import { readFormOpeningAction } from "../formOpeningAction";
import {
	restoreOpeningCases,
	restoreOpeningLookup,
} from "../formOpeningSnapshot";
import { resolveAuthorizedPreviewContext } from "../previewAuthorization";
import { webAppsDevice } from "./fixtures/previewDevices";

const ACTOR = "tiled-register-worker";
const PROJECT = "tiled-register-project";
const APP = "tiled-register-app";
const SESSION = "tiled-register-session";
vi.mock("@/lib/auth-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: ACTOR, name: "Amara", email: "amara@dimagi.com" },
		session: { id: SESSION },
	}),
}));
const h = setupAppStateTestDb("preview_tiled_register_", {
	authSchema: "migrated",
	poolMax: 4,
});
afterEach(() => {
	vi.unstubAllEnvs();
});

it.each([
	{ fixture: "tiled-register-source", actionLabel: "Register from this tile" },
	{
		fixture: "shortcut-moved-source",
		actionLabel: "Register from the shortcut",
	},
])(
	"edits, opens and submits the HQ registration button from $fixture",
	{
		timeout: 30_000,
	},
	async ({ fixture, actionLabel }) => {
		vi.stubEnv(
			"BETTER_AUTH_SECRET",
			"synthetic tile registration signing secret",
		);
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${fixture}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const [parent, second] = reading.doc.moduleOrder;
		let host = second;
		if (fixture === "shortcut-moved-source") {
			const [, source, shortcut, other] = workerModuleOrder(reading.doc);
			expect(reading.doc.moduleOrder).toEqual([
				parent,
				shortcut,
				other,
				source,
			]);
			expect(reading.doc.modules[shortcut]).toMatchObject({
				parentModuleUuid: parent,
				formsFromMenu: { menuUuid: source },
			});
			expect(reading.doc.modules[source].parentModuleUuid).toBe(other);
			host = shortcut;
		}
		const [form] = reading.doc.formOrder[parent];
		const question = reading.doc.fieldOrder[form].find(
			(uuid) => reading.doc.fields[uuid].id === "patient_name",
		);
		if (!question)
			throw new Error("Expected the original patient name question.");
		const label = proseText("Patient’s name for follow-up");
		const edit = mutationCommitVerdict(
			editDoc(reading.doc, (draft) => {
				draft.appId = APP;
			}),
			[
				{
					kind: "updateField",
					uuid: question,
					targetKind: "text",
					patch: { label },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		const doc = edit.nextDoc;
		expect(doc.fields[question]).toMatchObject({ kind: "text", label });
		expect(doc.modules[host].formsInMenuAbove).toBe(true);
		const action = previewRegisterAction(doc, host, "web-apps");
		expect(action).toMatchObject({
			label: actionLabel,
			formUuid: form,
			formModuleUuid: parent,
		});

		await h.seedAppWithBlueprint(doc, {
			id: APP,
			owner: ACTOR,
			projectId: PROJECT,
		});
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
		await sql`insert into cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
		values (${APP}, ${PROJECT}, 'existing-patient', 'patient', 'Existing patient', 'open', ${ACTOR},
		jsonb_build_object('status', 'active'))`.execute(h.db());

		const device = webAppsDevice();
		const authorized = await resolveAuthorizedPreviewContext({
			appId: APP,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorized.kind !== "ready")
			throw new Error(JSON.stringify(authorized));
		const run = crypto.randomUUID();
		const listDoc = workerListDocument(doc, host, "form-selection", false);
		const cases = await loadCasesAction({
			appId: APP,
			moduleUuid: host,
			caseType: "patient",
			blueprint: toRscSerializableDoc(listDoc),
			caseListConfig: listDoc.modules[host].caseListConfig,
			previewRun: run,
			device,
			page: { offset: 0, limit: 10 },
		});
		if (cases.kind !== "rows") throw new Error(JSON.stringify(cases));
		expect(cases).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "existing-patient" }],
		});
		const entry = crypto.randomUUID();
		const digest = await blueprintRevisionDigest(doc);
		const opening = await readFormOpeningAction(
			{
				app: APP,
				module: parent,
				form,
				run,
				entry,
				bound: [],
				blueprintDigest: digest,
			},
			device,
		);
		if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
		expect(opening.evidence.signature).toMatch(/^[0-9a-f]{64}$/);

		const docs = createBlueprintDocStore();
		docs.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setPreviewIdentity(authorized.identity);
			controller.setPreviewDevice(device);
			controller.setDocStore(docs);
			await controller.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(opening.projection.cases),
				undefined,
				{
					appId: APP,
					boundCases: [],
					menuSelections: {},
					openedEntryKey: entry,
					openingLookup: restoreOpeningLookup(opening.projection.lookup),
				},
			);
			const patient = "New patient from a tile";
			expect(
				await controller.setValueAtAsync("/data/patient_name", patient),
			).toBe(true);
			const prepared = await controller.computeSubmissionMutationAsync(
				{},
				entry,
			);
			if (!prepared) throw new Error("Expected a signed form submission.");
			const readStoredCases = () =>
				sql<{
					case_id: string;
					case_name: string;
					standing: string | null;
				}>`select case_id, case_name, properties ->> 'status' as standing from cases
			where app_id = ${APP} and project_id = ${PROJECT} order by case_id`.execute(
					h.db(),
				);
			const before = await readStoredCases();
			const saved = await submitFormAction(
				{
					...prepared.mutation,
					formOpening: { run, module: parent, evidence: opening.evidence },
				},
				APP,
				digest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				run,
			);
			if (saved.kind !== "registration") throw new Error(JSON.stringify(saved));
			const returns = caseListActionReturns(
				doc,
				form,
				{ hostModuleUuid: host },
				() => saved.caseId,
			);
			expect(returns.map(({ landing }) => landing)).toEqual([
				{
					screen: { kind: "menu", moduleUuid: parent },
					selectingModuleUuids: [],
					newCaseSearchModuleUuids: [],
				},
			]);
			const stored = await readStoredCases();
			expect(
				stored.rows.filter(({ case_id }) => case_id !== saved.caseId),
			).toEqual(before.rows);
			expect(stored.rows).toContainEqual(
				expect.objectContaining({ case_id: saved.caseId, case_name: patient }),
			);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);
