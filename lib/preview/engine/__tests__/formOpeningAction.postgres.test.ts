/** Real Project membership, worker restore, authenticated opening/submit and
 * entry receipt. The request session is the only external identity supplied. */
import { readFileSync } from "node:fs";
import { createDraft, type Draft, finishDraft } from "immer";
import { v7 } from "uuid";
import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	listIconVisits,
	visitActionForm,
	visitActionModule,
} from "@/lib/__tests__/listIconVisits";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { restoredCaseValue } from "@/lib/case-store/restoredCaseValue";
import { projectPreviousTask } from "@/lib/commcare";
import {
	ENDPOINT_FORM,
	ENDPOINT_MODULE,
	endpointWireFixture,
} from "@/lib/commcare/__tests__/endpointWireFixture";
import { mediaIds } from "@/lib/commcare/__tests__/mediaWireFixtures";
import {
	onlyXml,
	readXmlEvidence,
	xmlChildren,
} from "@/lib/commcare/__tests__/xmlEvidence";
import { xpathEvidence } from "@/lib/commcare/__tests__/xpathEvidence";
import { expandDoc } from "@/lib/commcare/expander";
import {
	formFrameChildren,
	formLinkProjectionContext,
} from "@/lib/commcare/formLinkProjection";
import { evaluateCommit } from "@/lib/commcare/validator/gate";
import { runValidation } from "@/lib/commcare/validator/runner";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	claimAndroidPreviewCallout,
	completeAndroidPreviewCallout,
	createAndroidPreviewCallout,
} from "@/lib/db/androidPreviewCallouts";
import { commitGuardedBatch } from "@/lib/db/apps";
import { reclaimExpiredFormOpeningData } from "@/lib/db/formOpeningData";
import { setPreviewSearchSettings } from "@/lib/deployment/previewSearchSettings";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	rebuildFieldParent,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	type CalculatedSort,
	type CaseOperation,
	type CaseOperationWrite,
	type Expression,
	effectiveCaseTypes,
	type FormSelectionSource,
	hiddenSearchInputDef,
	NEW_APP_SETTINGS,
	proseText,
	reachableCaseTypes,
	simpleSearchInputDef,
	type Uuid,
} from "@/lib/domain";
import { ownFormChoice } from "@/lib/domain/advancedEntryDatums";
import type { CalloutCommand } from "@/lib/domain/calloutCommand";
import { deriveAuthoredCaseId } from "@/lib/domain/caseOperationIdentity";
import {
	arith,
	caseListSearchText,
	coalesce,
	concat,
	count,
	dateCoerce,
	eq,
	formatDate,
	formField,
	idOf,
	ifExpr,
	input,
	literal,
	lt,
	matchAll,
	matchNone,
	neq,
	now,
	prop,
	switchCase,
	switchExpr,
	tableLookup,
	term,
} from "@/lib/domain/expression";
import { formOfField } from "@/lib/domain/fieldForm";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { settledCopyOf } from "@/lib/domain/settled";
import { instantDatetimeValue } from "@/lib/domain/temporalValues";
import { uuidSchema } from "@/lib/domain/uuid";
import { log } from "@/lib/logger";
import { applyLookupAuthoringBatchInTransaction } from "@/lib/lookup/authoringBatch";
import { getLookupTable, updateLookupRow } from "@/lib/lookup/service";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import { workerListDocument } from "@/lib/preview/workerModule";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";
import { independentChoicesBlueprint } from "@/proof/targeted/documents/independentFormChoices";
import { previewMenuSelectionsAfterTargetCases } from "../../afterSubmitRouting";
import { allocatedChildDoc } from "../../app-tests/__tests__/allocatedChild";
import {
	launchEntryPointAction,
	updateEndpointCaseArgumentsAction,
} from "../../entryPointLaunchAction";
import {
	previewMenuCaseContext,
	previewMenuSourceOf,
} from "../../menuProjection";
import { previewPlatformRules } from "../../platform";
import { previewCaseChoiceOf } from "../../searchClaims";
import { resolvePreviewSearchFacts } from "../../searchSettings";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import { XPathRuntime } from "../../xpath/workerClient";
import {
	ANDROID_COMPANION_VERSION,
	androidCompanionListFrame,
	androidCompanionListFrameTexts,
} from "../androidCompanionProtocol";
import {
	claimSearchedCasesAction,
	loadCasesAction,
	openPreviewSelectionAction,
	submitFormAction,
	updatePreviewSelectionAction,
} from "../caseDataBinding";
import {
	blueprintRevisionDigest,
	caseDatabaseToFormPreloads,
} from "../caseDataBindingClient";
import type { SubmissionAnswerEntry } from "../caseDataBindingTypes";
import { overlayCaseDatabasePatch } from "../caseDatabasePatch";
import {
	caseListActionReturns,
	registeredCaseOnDevice,
	selectionsAfterRegistrationReturn,
} from "../caseListRegisterAction";
import { EngineController } from "../engineController";
import { caseListStepSession } from "../entrySessionData";
import {
	evaluateAfterSubmit,
	frameChoiceEntry,
	projectTargetCaseSelections,
} from "../formLinkEvaluation";
import {
	authorizeSavedFormReceiptRun,
	claimFormSearchResultAction,
	readFormOpeningAction,
} from "../formOpeningAction";
import { FORM_RECORDS_CHANGED } from "../formOpeningMessages";
import {
	formNeedsOpeningEvidence,
	restoreOpeningCases,
	restoreOpeningLookup,
} from "../formOpeningSnapshot";
import { formNeedsWorkerHistory } from "../formWorkerHistory";
import { firstMenuCases, firstMenuSelections } from "../frameLanding";
import { previewAsPersona, previewSessionValues } from "../identity";
import { resolveAuthorizedPreviewContext } from "../previewAuthorization";
import type { PreviewDevice } from "../previewDevice";
import {
	openingEntryChoices,
	resolvePreviousTask,
	selectionsForStaticModuleTask,
} from "../previousTask";
import { openingCarryScope, signFormOpening } from "../signedFormOpening";
import { packSubmissionWorkerHistory } from "../workerHistoryTransport";
import { caseDatabaseXPathInstance } from "../xpathInstances";
import { endpointWorkerCalendar } from "./fixtures/endpointWorkerCalendar";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const member = vi.hoisted(() => ({
	id: "signed-entry-member",
	session: "signed-entry-auth-session",
	email: "worker@example.invalid",
}));
vi.mock("@/lib/auth-utils", async (original) => ({
	...(await original<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: {
			id: member.id,
			name: "Practice worker",
			email: member.email,
		},
		session: { id: member.session },
	}),
}));
const h = setupAppStateTestDb("signed_worker_opening_", {
	authSchema: "migrated",
	poolMax: 4,
});
const project = "signed-entry-project";
afterEach(() => {
	vi.unstubAllEnvs();
});

it.each([
	{
		name: "wildcards",
		slug: "wildcards",
		fixture: "wildcard-paths-source.json",
		label: "Patient name for the wildcard visit",
	},
	{
		name: "repeat count",
		slug: "repeat-count",
		fixture: "generated-repeat-count-source.json",
		label: "Patient name for the visit",
	},
	{
		name: "case ID",
		slug: "case-id",
		fixture: "generated-case-id-reader-source.json",
		label: "Patient name for the case review",
	},
	{
		name: "case name",
		slug: "case-name",
		fixture: "generated-case-name-reader-source.json",
		label: "Patient name for the case review",
	},
] as const)(
	"submits the retained HQ registration with $name through signed Preview",
	async ({ name, slug, fixture, label }) => {
		vi.stubEnv(
			"BETTER_AUTH_SECRET",
			"synthetic signed generated instance proof",
		);
		const retained = JSON.parse(
			readFileSync(`proof/hq-reads/worker-choice-journeys/${fixture}`, "utf8"),
		) as LaneReadInput;
		const imported = await readForLane({ ...retained, claims: "counts" });
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = `signed-generated-instance-${slug}`;
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [form] = source.formOrder[module];
		const roots = new Map(
			source.fieldOrder[form].map((uuid) => [source.fields[uuid].id, uuid]),
		);
		const question = roots.get("patient_name");
		if (question === undefined)
			throw new Error("Missing the adopted name question.");
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: question,
					targetKind: "text",
					patch: { label: proseText(label) },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "editor");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'prior-patient','patient','Previously registered','open',$3,'{"unrelated":"retained"}')`,
			[app, project, member.id],
		);
		const device = webAppsDevice();
		const authorization = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorization.kind !== "ready" || !authorization.blueprint)
			throw new Error(JSON.stringify(authorization));
		const doc = hydratePersistedBlueprint(authorization.blueprint);
		expect(doc.fields[question]).toMatchObject({ label: proseText(label) });
		const run = v7();
		const entry = v7();
		const digest = await blueprintRevisionDigest(doc);
		const opening = await readFormOpeningAction(
			{ app, module, form, run, entry, blueprintDigest: digest },
			device,
		);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw new Error(JSON.stringify(opening));
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		const patientName = "Patient seen by the signed Preview worker";
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorization.identity);
			await controller.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(opening.projection.cases),
				undefined,
				{
					appId: app,
					boundCases: [],
					openedEntryKey: entry,
					menuSelections: {},
					heldEntryValues: opening.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opening.projection.lookup),
				},
			);
			expect(
				await controller.setValueAtAsync("/data/patient_name", patientName),
			).toBe(true);
			const value = (id: string) => {
				const uuid = roots.get(id);
				if (uuid === undefined)
					throw new Error(`Missing imported form value ${id}.`);
				return controller.store.getState()[uuid]?.value;
			};
			if (name === "wildcards") {
				expect(
					Object.fromEntries(
						[
							"context_count",
							"context_position",
							"outside_count",
							"outside_first",
							"outside_missing",
							"outside_reindexed",
							"outside_second",
							"outside_third",
							"relative_position",
							"root_with_false_predicate",
							"root_with_position",
							"root_with_zero_position",
						].map((id) => [id, value(id)]),
					),
				).toEqual({
					context_count: "1",
					context_position: "0",
					outside_count: "2",
					outside_first: "",
					outside_missing: "0",
					outside_reindexed: "third",
					outside_second: "second",
					outside_third: "third",
					relative_position: "1",
					root_with_false_predicate: "2",
					root_with_position: "2",
					root_with_zero_position: "2",
				});
			} else if (name === "repeat count") {
				const repeat = roots.get("visit_rows");
				if (repeat === undefined)
					throw new Error("Missing the adopted visit rows.");
				expect(await controller.setValueAtAsync("/data/wanted", "2")).toBe(
					true,
				);
				expect(controller.getRepeatCount(repeat)).toBe(2);
				expect(
					await controller.setValueAtAsync(
						"/data/visit_rows[1]/note",
						"Second visit",
					),
				).toBe(true);
				expect(await controller.setValueAtAsync("/data/wanted", "-2")).toBe(
					true,
				);
				expect(value("requested_visits")).toBe("-2");
				expect(controller.getRepeatCount(repeat)).toBe(2);
				expect(
					controller.store.getState()["/data/visit_rows[1]/note"]?.value,
				).toBe("Second visit");
			}
			const readsCase = name === "case ID" || name === "case name";
			if (readsCase) expect(value("opening_observed")).toBe("");
			if (name === "case name") expect(value("observed")).toBe(patientName);
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: [] },
				entry,
			);
			if (!ready) throw new Error("The signed registration could not submit.");
			const result = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { module, run, evidence: opening.evidence },
				},
				app,
				digest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				run,
			);
			if (result.kind !== "registration")
				throw new Error(JSON.stringify(result));
			if (name === "case ID") expect(value("observed")).toBe(result.caseId);
			const { rows } = await pool.query(
				`SELECT case_id, case_name, properties->>'requested_visits' AS requested,
			        properties->>'unrelated' AS unrelated, properties->>'observed_value' AS observed
			   FROM cases WHERE app_id=$1 AND project_id=$2 AND case_type='patient'`,
				[app, project],
			);
			expect(rows).toEqual(
				expect.arrayContaining([
					{
						case_id: "prior-patient",
						case_name: "Previously registered",
						requested: null,
						unrelated: "retained",
						observed: null,
					},
					{
						case_id: result.caseId,
						case_name: patientName,
						requested: name === "repeat count" ? "-2" : null,
						unrelated: null,
						observed: readsCase
							? name === "case ID"
								? result.caseId
								: patientName
							: null,
					},
				]),
			);
			expect(rows).toHaveLength(2);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);

it.each([false, true])(
	"restores a differently owned household through an adopted form's claim (physical reads: %s)",
	async (physicalReads) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed form claim secret");
		const input = JSON.parse(
			readFileSync(
				"proof/hq-reads/worker-choice-journeys/form-creates-a-claim.json",
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(input);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = physicalReads
			? "signed-claim-with-physical-reads"
			: "signed-form-case-claim";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [form] = source.formOrder[module];
		const question = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "full_name",
		);
		if (!question) throw new Error("The adopted name question is missing.");
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: question,
					targetKind: "text",
					patch: { label: proseText("Name of the household to refer") },
				},
				...(physicalReads
					? [
							{
								kind: "addField" as const,
								parentUuid: form,
								field: {
									uuid: testUuid("signed physical claim read"),
									kind: "hidden" as const,
									id: "physical_nodes",
									calculate: count(
										term({
											kind: "form-node",
											spelling: "absolute",
											node: {
												kind: "form-child-path",
												anchor: { kind: "form-root", form },
												steps: [{ kind: "children" }],
											},
										}),
									),
								},
							},
						]
					: []),
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "editor");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready") throw new Error(JSON.stringify(context));
		const run = testUuid("adopted form claim run");
		const entry = testUuid("adopted form claim entry");
		const digest = await blueprintRevisionDigest(edited.nextDoc);
		const opening = await readFormOpeningAction(
			{ app, module, form, run, entry, blueprintDigest: digest },
			device,
		);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw new Error(JSON.stringify(opening));
		const restoredBefore = opening.projection.cases.rows.map(
			({ case_id }) => case_id,
		);
		const docs = createBlueprintDocStore();
		docs.getState().load(edited.nextDoc);
		const engine = new EngineController();
		try {
			engine.setDocStore(docs);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			const restore = restoreOpeningCases(opening.projection.cases);
			await engine.activateFormAsync(form, undefined, restore, undefined, {
				appId: app,
				boundCases: [],
				openedEntryKey: entry,
				menuSelections: {},
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
				...(physicalReads && {
					resumedCheckpoint: opening.projection.openingCheckpoint,
				}),
			});
			expect(
				await engine.setValueAtAsync("/data/full_name", "Referred household"),
			).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [] },
				entry,
			);
			if (!ready)
				throw new Error("Preview could not prepare the adopted form.");
			const result = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { module, run, evidence: opening.evidence },
				},
				app,
				digest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				run,
			);
			expect(result, JSON.stringify(result)).toMatchObject({ kind: "survey" });
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
		const { rows } = await pool.query(
			`SELECT claim.case_id AS claim, claim.owner_id AS claim_owner,
			host.case_id AS host, host.owner_id AS host_owner, host.case_name,
			link.identifier, link.relationship
		FROM cases claim JOIN case_indices link ON link.case_id=claim.case_id
		JOIN cases host ON host.case_id=link.ancestor_id
		WHERE claim.app_id=$1 AND host.app_id=$1
			AND claim.case_type='commcare-case-claim' AND host.case_type='household'`,
			[app],
		);
		expect(rows).toEqual([
			{
				claim: expect.any(String),
				claim_owner: context.identity.ownerId,
				host: expect.any(String),
				host_owner: "0000000000000000000000000000002a",
				case_name: "Referred household",
				identifier: "host",
				relationship: "extension",
			},
		]);
		const [relationship] = rows;
		if (physicalReads) {
			const operations = edited.nextDoc.forms[form].caseOperations ?? [];
			const host = operations.find(
				(operation) =>
					operation.action === "create" && operation.caseType === "household",
			);
			const claim = operations.find(
				(operation) =>
					operation.action === "create" &&
					operation.caseType === "commcare-case-claim",
			);
			if (host === undefined || claim === undefined)
				throw new Error("Missing an adopted case operation.");
			expect(opening.projection.caseCreateIds).toMatchObject({
				[host.uuid]: relationship.host,
				[claim.uuid]: relationship.claim,
			});
			expect(opening.projection.openingCheckpoint?.instance.values).toEqual(
				expect.arrayContaining([
					[
						"/data/nova_operations/make_household/case/@case_id",
						relationship.host,
					],
					[
						"/data/nova_operations/claim_host/case/@case_id",
						relationship.claim,
					],
				]),
			);
		}
		expect(restoredBefore).not.toContain(relationship.host);
		const restoredAfter = await context.store.readDeviceCaseDatabase({
			appId: app,
			restoreScope: context.restoreScope,
		});
		expect(restoredAfter.rows.map(({ case_id }) => case_id)).toEqual(
			expect.arrayContaining([relationship.host, relationship.claim]),
		);
	},
);

it.each<{
	fixture: string;
	linked: boolean;
	perSelected: boolean;
	answer?: string;
	createdName?: string;
	commonPrefix?: string;
	createType?: string;
	reuseSelectedCase?: boolean;
}>([
	{ fixture: "batch-case-id-per-selection", linked: true, perSelected: true },
	{
		fixture: "batch-case-id-unlinked-per-selection",
		linked: false,
		perSelected: true,
	},
	{
		fixture: "batch-case-id-after-selection",
		linked: false,
		perSelected: false,
	},
	{
		fixture: "batch-case-id-in-group",
		linked: false,
		perSelected: true,
	},
	{
		fixture: "batch-case-id-with-trimmed-name",
		linked: false,
		perSelected: true,
		answer: " Checked ",
		createdName: "Checked",
	},
	{
		fixture: "batch-case-id-with-custom-length-check",
		linked: false,
		perSelected: true,
		answer: `${"🏥".repeat(102)}A`,
		commonPrefix: "nova-case-v1:5f94d90d-9e8c-45b5-888e-8370cbbec356:",
	},
	...([false, true] as const).map((reuseSelectedCase) => ({
		fixture: "batch-case-id-with-another-case-type",
		linked: false,
		perSelected: true,
		answer: "Recalled",
		commonPrefix: "nova-case-v1:5f94d90d-9e8c-55b5-888e-8370cbbec356:",
		createType: "sample_note",
		reuseSelectedCase,
	})),
])(
	"runs the adopted case keys and changes in a signed selection ($fixture, existing key $reuseSelectedCase)",
	async ({
		fixture,
		linked,
		perSelected,
		answer = "Checked",
		createdName = "Batch witness",
		commonPrefix,
		createType = "sample",
		reuseSelectedCase = false,
	}) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic selected case identity secret");
		const source = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${fixture}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(source);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = `signed-${fixture}${reuseSelectedCase ? "-existing" : ""}`;
		const original = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = original.moduleOrder;
		const [form] = original.formOrder[module];
		const field = original.fieldOrder[form].find(
			(uuid) => original.fields[uuid]?.id === "batch_village",
		);
		if (field === undefined)
			throw new Error("The adopted question is missing.");
		const edit = mutationCommitVerdict(
			original,
			[
				{
					kind: "updateField",
					uuid: field,
					targetKind: "text",
					patch: { label: proseText("Record this group visit") },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		const doc = edit.nextDoc;
		await h.seedProjectMember(member.id, project, "editor");
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		let caseIdForAnswer = commonPrefix && commonPrefix + answer;
		if (createType === "sample_note") {
			const create = doc.forms[form].caseOperations?.find(
				(op) => op.action === "create",
			);
			if (create?.placement?.kind !== "save-to-case")
				throw new Error("The keyed create did not survive import.");
			expect(create.placement.keyedCaseOrigin?.prefix).toBe(commonPrefix);
			// Preview owns its own case namespace. Seed the row from this
			// app's namespace so the second scenario exercises the same ID.
			const derived = deriveAuthoredCaseId(
				{
					appId: app,
					formUuid: form,
					operationUuid: create.uuid,
					caseType: createType,
				},
				answer,
			);
			if (!derived.ok) throw new Error(JSON.stringify(derived));
			caseIdForAnswer = derived.caseId;
		}
		if (reuseSelectedCase && !caseIdForAnswer)
			throw new Error("The fixture needs an answer-derived case ID to reuse.");
		const selected = [
			"second-visit",
			reuseSelectedCase && caseIdForAnswer ? caseIdForAnswer : "first-visit",
		];
		await pool.query(
			`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
		SELECT $1, $2, id, 'sample', id, 'open', $3, '{"village":"Original"}'::jsonb
		FROM unnest($4::text[]) id`,
			[app, project, member.id, [...selected, "untouched"]],
		);
		const device = webAppsDevice();
		const run = testUuid("native case keys for several records");
		const entry = testUuid("native case keys for several records entry");
		const digest = await blueprintRevisionDigest(doc);
		const request = {
			appId: app,
			moduleUuid: module,
			caseType: "sample",
			blueprint: doc,
			caseListConfig: doc.modules[module].caseListConfig,
			previewRun: run,
			device,
			blueprintDigest: digest,
		};
		const listed = await openPreviewSelectionAction(request);
		if (listed.kind !== "selection") throw new Error(JSON.stringify(listed));
		let editRevision = listed.selection.editRevision;
		for (const caseId of selected) {
			const changed = await updatePreviewSelectionAction({
				...request,
				selection: listed.selection.id,
				editRevision,
				operation: { kind: "choose", caseId, checked: true },
			});
			if (changed.kind !== "selection")
				throw new Error(JSON.stringify(changed));
			editRevision = changed.selection.editRevision;
		}
		const sealed = await openPreviewSelectionAction({
			...request,
			snapshotOf: { id: listed.selection.id, editRevision },
		});
		if (sealed.kind !== "selection" || !sealed.selection.revision)
			throw new Error(JSON.stringify(sealed));
		const opening = await readFormOpeningAction(
			{
				app,
				module,
				form,
				run,
				entry,
				blueprintDigest: digest,
				recordSelection: {
					id: sealed.selection.id,
					revision: sealed.selection.revision,
				},
			},
			device,
		);
		if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
		expect(opening.projection.primaryCaseIds).toEqual(selected);
		const processed = await submitFormAction(
			{
				kind: "followup",
				selectionFromOpening: true,
				formUuid: form,
				entryKey: entry,
				attachmentRefs: [],
				formOpening: { module, run, evidence: opening.evidence },
				operationAnswers: {
					root: [{ fieldUuid: field, value: answer }],
					repeats: [],
				},
			},
			app,
			digest,
			undefined,
			undefined,
			undefined,
			device,
		);
		expect(processed, JSON.stringify(processed)).toMatchObject({
			kind: "followup",
			caseIds: selected,
		});
		const createdIds =
			caseIdForAnswer !== undefined
				? [caseIdForAnswer]
				: perSelected
					? selected.map((caseId) => `sample-note-${caseId}`)
					: ["batch-summary"];
		const expectedRows = [
			...createdIds.map((caseId) => ({
				case_id: caseId,
				case_type: createType,
				case_name: createdName,
				village: selected.includes(caseId) ? caseId : null,
			})),
			...selected
				.filter((caseId) => !createdIds.includes(caseId))
				.map((caseId) => ({
					case_id: caseId,
					case_type: "sample",
					case_name: caseId,
					village: caseId,
				})),
			{
				case_id: "untouched",
				case_type: "sample",
				case_name: "untouched",
				village: "Original",
			},
		].sort((a, b) => a.case_id.localeCompare(b.case_id, "en"));
		expect(
			(
				await pool.query(
					`SELECT case_id, case_type, case_name, properties->>'village' AS village
		FROM cases WHERE app_id=$1 AND case_type<>'commcare-user' ORDER BY case_id`,
					[app],
				)
			).rows,
		).toEqual(expectedRows);
		expect(
			(
				await pool.query(
					`SELECT edge.case_id, edge.ancestor_id FROM case_indices edge
		JOIN cases source USING (case_id) WHERE source.app_id=$1 AND edge.identifier='source' ORDER BY edge.case_id`,
					[app],
				)
			).rows,
		).toEqual(
			linked
				? [
						{ case_id: "sample-note-first-visit", ancestor_id: "first-visit" },
						{
							case_id: "sample-note-second-visit",
							ancestor_id: "second-visit",
						},
					]
				: [],
		);
	},
);

it("runs the HQ-authored mixed case list filter after a Nova edit in signed Preview", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic HQ case datum");
	const fixture = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/mixed-case-list-filter-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const read = await readForLane(fixture);
	if (read.kind !== "read") throw new Error(JSON.stringify(read));
	const app = "signed-hq-mixed-case-list-filter";
	const source = editDoc(read.doc, (draft) => {
		draft.appId = app;
	});
	const [module] = source.moduleOrder;
	const [form] = source.formOrder[module];
	const title = "Review the clinic visit";
	const edited = mutationCommitVerdict(
		source,
		[{ kind: "renameForm", uuid: form, newId: title }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(edited.nextDoc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
		SELECT $1,$2,id,'visit',name,status,owner_id,opened_on::timestamptz,jsonb_build_object('village', village)
		FROM (VALUES ('closed','Closed','closed',$3::text,'2026-01-01','Hilltop'),
		('outside','Outside','open','unrelated-owner','2026-01-02','Riverside'),
		('targeted-amina-visit','Amina','open',$3,'2026-01-03','Riverside'),
		('targeted-baraka-visit','Baraka','open',$3,'2026-01-04','Hilltop'),
		('third','Third','open',$3,'2026-01-05','Hilltop')) AS held(id,name,status,owner_id,opened_on,village)`,
		[app, project, member.id],
	);
	const device = webAppsDevice();
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw new Error(JSON.stringify(context));
	const doc = hydratePersistedBlueprint(context.blueprint);
	expect(doc.forms[form].name).toBe(title);
	const listed = await loadCasesAction({
		appId: app,
		moduleUuid: module,
		caseType: "visit",
		device,
		blueprint: doc,
		caseListConfig: doc.modules[module].caseListConfig,
		page: { offset: 0, limit: 1 },
	});
	if (listed.kind !== "rows") throw new Error(JSON.stringify(listed));
	expect(listed.totalCount).toBe(2);
	expect(listed.rows.map(({ case_id }) => case_id)).toEqual([
		"targeted-amina-visit",
	]);
	await pool.query(
		`UPDATE cases SET opened_on = '2025-12-25T00:00:00Z'
		WHERE app_id = $1 AND project_id = $2 AND case_id = 'third'`,
		[app, project],
	);
	const next = await loadCasesAction({
		appId: app,
		moduleUuid: module,
		caseType: "visit",
		device,
		blueprint: doc,
		caseListConfig: doc.modules[module].caseListConfig,
		page: { offset: 1, limit: 1 },
	});
	if (next.kind !== "rows") throw new Error(JSON.stringify(next));
	const [baraka] = next.rows;
	expect(baraka.case_id).toBe("targeted-baraka-visit");
	const opening = await readFormOpeningAction(
		{
			app,
			module,
			form,
			bound: [baraka.case_id],
			run: testUuid("signed-case-datum-run"),
			entry: testUuid("signed-case-datum-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		},
		device,
	);
	if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
	expect(restoreOpeningCases(opening.projection.cases).rows).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				case_id: baraka.case_id,
				properties: { village: "Hilltop" },
			}),
		]),
	);
});

it.each([
	{
		fixture: "close-before-keyed-case-type-replacement",
		keyField: "name",
		existing: true,
	},
	{
		fixture: "repeat-rows-close-shared-case-key",
		keyField: "age",
		existing: true,
	},
	{
		fixture: "repeat-rows-close-shared-case-key",
		keyField: "age",
		existing: false,
	},
	{
		fixture: "repeat-shared-key-weight",
		keyField: "weight",
		existing: true,
	},
	{
		fixture: "generated-case-id-standard",
		keyField: "standard-uuid",
		existing: false,
	},
	{
		fixture: "generated-case-id-short",
		keyField: "short-uuid",
		existing: false,
	},
	{
		fixture: "generated-case-id-past-end",
		keyField: "substring-past-end",
		existing: false,
	},
	{
		fixture: "case-id-after-ready-assignment",
		keyField: "ready-calculation",
		existing: false,
	},
	{
		fixture: "case-id-between-ready-groups",
		keyField: "ready-calculation",
		existing: false,
	},
	{
		fixture: "case-id-after-volatile-answer",
		keyField: "ready-calculation",
		existing: false,
	},
])(
	"runs a signed keyed case submission from $fixture (existing=$existing)",
	async ({ fixture: sourceName, keyField, existing }) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic keyed case opening");
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${sourceName}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(fixture);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = `signed-hq-${sourceName}-${existing ? "existing" : "fresh"}`;
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [form] = source.formOrder[module];
		const name = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "full_name",
		);
		if (!name) throw new Error("The HQ question was not imported.");
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: name,
					targetKind: "text",
					patch: {
						label: { parts: [{ kind: "text", text: "Name for this visit" }] },
					},
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "editor");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		// Preview's Project case store has its own namespace. The adopted HQ app
		// keeps its original one in the target ledger when Nova publishes to it.
		const generated = [
			"standard-uuid",
			"short-uuid",
			"substring-past-end",
			"ready-calculation",
		].includes(keyField);
		const create = edited.nextDoc.forms[form].caseOperations?.find(
			(operation) =>
				operation.action === "create" &&
				operation.target.kind === "new" &&
				(generated
					? operation.target.expr !== undefined
					: operation.target.idFrom !== undefined),
		);
		if (create?.action !== "create")
			throw new Error("Missing the case create.");
		const key = deriveAuthoredCaseId(
			{
				appId: app,
				formUuid: form,
				operationUuid: create.uuid,
				caseType: create.caseType,
			},
			keyField === "age" ? "7" : keyField === "weight" ? "1.25" : "New name",
		);
		if (!key.ok) throw new Error(JSON.stringify(key));
		const { caseId } = key;
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
		SELECT $1,$2,$3,'household','Earlier name','open',$4,now(),'{}'::jsonb WHERE $5::boolean
		UNION ALL
		SELECT $1,$2,'unrelated','household','Unrelated','open',$4,now(),'{}'::jsonb`,
			[app, project, caseId, member.id, existing],
		);
		const volatile = sourceName === "case-id-after-volatile-answer";
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const saved = hydratePersistedBlueprint(context.blueprint);
		const opening = {
			app,
			module,
			form,
			run: testUuid("signed-keyed-case-run"),
			entry: testUuid("signed-keyed-case-entry"),
			blueprintDigest: await blueprintRevisionDigest(saved),
		};
		const opened = await readFormOpeningAction(opening, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const docs = createBlueprintDocStore();
		docs.getState().load(saved);
		const engine = new EngineController();
		try {
			engine.setDocStore(docs);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(opened.projection.cases),
				undefined,
				{
					appId: app,
					boundCases: [],
					openedEntryKey: opening.entry,
					resumedCheckpoint: opened.projection.openingCheckpoint,
					menuSelections: {},
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				},
			);
			const startingName =
				opened.projection.openingCheckpoint?.state["/data/full_name"]?.value;
			const generatedName =
				/^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
			if (volatile) expect(startingName).toMatch(generatedName);
			else if (keyField === "ready-calculation")
				expect(startingName).toBe("Clinic");
			const answers = generated
				? volatile
					? []
					: [["/data/full_name", "Named household"]]
				: keyField !== "name"
					? [
							["/data/full_name", "Two rows"],
							keyField === "age"
								? ["/data/age", "7"]
								: ["/data/weight", "1.2500"],
							["/data/household_size", "2"],
							["/data/members[0]/member_name", "Same member"],
							["/data/members[1]/member_name", "Same member"],
						]
					: [
							["/data/full_name", caseId],
							["/data/weight", "2.5"],
							["/data/household_size", "1"],
							["/data/members[0]/member_name", "New name"],
						];
			for (const [path, value] of answers)
				expect(await engine.setValueAtAsync(path, value)).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [] },
				opening.entry,
			);
			if (!ready)
				throw new Error("Preview could not prepare the keyed case submission.");
			const submitted = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: opening.run, module, evidence: opened.evidence },
				},
				app,
				opening.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				opening.run,
			);
			if (submitted.kind !== "survey")
				throw new Error(JSON.stringify(submitted));
			const added = submitted.caseDatabasePatch?.rows.find((row) =>
				keyField === "ready-calculation"
					? row.case_id === `${startingName}-assigned`
					: row.case_id.startsWith("household-"),
			);
			if (keyField === "ready-calculation")
				expect(added?.case_id).toBe(`${startingName}-assigned`);
			else if (keyField === "substring-past-end")
				expect(added?.case_id).toBe("household-");
			else if (generated)
				expect(added?.case_id).toMatch(
					keyField === "short-uuid"
						? /^household-[0-9A-Z]{8}$/
						: /^household-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
				);
			const savedCase = generated
				? {
						case_id: added?.case_id,
						case_type: "household",
						case_name: volatile ? startingName : "Named household",
						status: "open",
						properties: { head: volatile ? startingName : "Named household" },
					}
				: {
						case_id: caseId,
						case_type: "visit",
						case_name: keyField !== "name" ? "Same member" : "New name",
						status: keyField === "weight" ? "open" : "closed",
						properties:
							keyField === "age"
								? { closed_reason: "Reached the same case" }
								: keyField === "weight"
									? {}
									: { note: "Unrelated note from the create" },
					};
			expect(submitted.caseDatabasePatch?.rows).toEqual(
				expect.arrayContaining([expect.objectContaining(savedCase)]),
			);
			const observed = await pool.query(
				`SELECT case_id,case_type,case_name,status,properties FROM cases
			WHERE app_id=$1 AND case_type <> 'commcare-user' ORDER BY case_id`,
				[app],
			);
			const betweenGroups = sourceName === "case-id-between-ready-groups";
			const earlier = betweenGroups
				? submitted.caseDatabasePatch?.rows.find((row) =>
						row.case_id.startsWith("household-"),
					)
				: undefined;
			if (betweenGroups) {
				expect(earlier?.case_id).toMatch(
					/^household-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
				);
				expect(Object.values(opened.projection.caseCreateIds ?? {})).toEqual([
					earlier?.case_id,
					added?.case_id,
				]);
			}
			expect(observed.rows).toEqual([
				savedCase,
				...(betweenGroups ? [{ ...savedCase, case_id: earlier?.case_id }] : []),
				{
					case_id: "unrelated",
					case_type: "household",
					case_name: "Unrelated",
					status: "open",
					properties: {},
				},
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	"basic-computed-overlap",
	"basic-computed-hidden-overlap",
	"basic-calculated-case-id",
	"basic-leaf-relevance-overlap",
	"basic-group-relevance-overlap",
])(
	"submits authored and managed updates in a signed HQ follow-up (%s)",
	async (fixture) => {
		vi.stubEnv(
			"BETTER_AUTH_SECRET",
			"synthetic computed Basic overlap opening",
		);
		const source = await readForLane(
			JSON.parse(
				readFileSync(
					`proof/hq-reads/worker-choice-journeys/${fixture}-source.json`,
					"utf8",
				),
			) as LaneReadInput,
		);
		if (source.kind !== "read")
			throw new Error(
				JSON.stringify(source.kind === "account" ? source.findings : source),
			);
		const app = `signed-${fixture}`;
		const computedTarget = fixture === "basic-calculated-case-id";
		const hidesNote = fixture === "basic-computed-hidden-overlap";
		const doc = editDoc(source.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = doc.moduleOrder;
		const [, , form] = doc.formOrder[module];
		const edited = mutationCommitVerdict(
			doc,
			[{ kind: "renameForm", uuid: form, newId: "Review this visit" }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "editor");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
		 VALUES ($1,$2,'selected-household','household','Selected household','open',$3,now(),'{"note":"Original"}'),
		        ($1,$2,'untouched-household','household','Untouched household','open',$3,now(),'{"note":"Unrelated"}'),
		        ($1,$2,'overlap-other','household','Second household','open',$3,now(),'{"note":"Original"}'),
		        ($1,$2,'overlap-different-type','retired_type','Retired case','open',$3,now(),'{"note":"Original"}')`,
			[app, project, member.id],
		);
		const device =
			doc.appSettings?.runsOnlyOn === "android"
				? androidDevice()
				: webAppsDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw Error(JSON.stringify(context));
		const committed = hydratePersistedBlueprint(context.blueprint);
		const caseId = "selected-household";
		const branches = computedTarget
			? ([
					["yes", "same", "Managed note"],
					["yes", "other", "Managed note"],
					["yes", "different", "Managed note"],
					["yes", "skip", "Managed note"],
				] as const)
			: ([
					["yes", "New member for yes", "Managed note"],
					[
						"no",
						"New member for no",
						hidesNote ? "Member: New member for no" : "",
					],
				] as const);
		for (const [visited, answer, expected] of branches) {
			await pool.query(
				"UPDATE cases SET properties = jsonb_build_object('note', 'Original') WHERE app_id=$1 AND case_id LIKE 'overlap-%'",
				[app],
			);
			const opening = {
				app,
				module,
				form,
				bound: [caseId],
				run: testUuid(`computed-own-overlap-run-${answer}`),
				entry: testUuid(`computed-own-overlap-entry-${answer}`),
				blueprintDigest: await blueprintRevisionDigest(committed),
			};
			const opened = await readFormOpeningAction(opening, device);
			if (opened.kind !== "opening" || !opened.projection.complete)
				throw Error(JSON.stringify(opened));
			const snapshot = restoreOpeningCases(opened.projection.cases);
			const row = snapshot.rows.find(
				(candidate) => candidate.case_id === caseId,
			);
			if (!row)
				throw Error("The signed restore must include the selected household.");
			const docs = createBlueprintDocStore();
			docs.getState().load(committed);
			const engine = new EngineController();
			try {
				engine.setDocStore(docs);
				engine.setPreviewDevice(device);
				engine.setPreviewIdentity(context.identity);
				await engine.activateFormAsync(form, undefined, snapshot, undefined, {
					appId: app,
					boundCases: [previewCaseChoiceOf(row)],
					openedEntryKey: opening.entry,
					menuSelections: {},
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				});
				for (const [field, value] of [
					["visited", visited],
					["new_member", answer],
					["member_left", "no"],
				])
					expect(await engine.setValueAtAsync(`/data/${field}`, value)).toBe(
						true,
					);
				if (visited === "yes")
					expect(
						await engine.setValueAtAsync("/data/visit_note", expected),
					).toBe(true);
				const ready = await engine.computeSubmissionMutationAsync(
					{ caseIds: [caseId] },
					opening.entry,
				);
				if (!ready)
					throw Error(
						"Preview refused to prepare the authored and managed updates.",
					);
				const submitted = await submitFormAction(
					{
						...ready.mutation,
						formOpening: {
							run: opening.run,
							module,
							evidence: opened.evidence,
						},
					},
					app,
					opening.blueprintDigest,
					undefined,
					undefined,
					undefined,
					device,
					undefined,
					opening.run,
				);
				expect(submitted).toMatchObject({
					kind: "followup",
					caseDatabasePatch: {
						rows: expect.arrayContaining([
							expect.objectContaining({
								case_id: caseId,
								properties: { note: expected },
							}),
						]),
					},
				});
				const saved = await pool.query(
					`SELECT case_id, properties->>'note' AS note FROM cases
				 WHERE app_id=$1 AND (case_id LIKE 'overlap-%' OR case_type='household')
				 ORDER BY case_id`,
					[app],
				);
				expect(saved.rows).toEqual([
					{
						case_id: "overlap-different-type",
						note: answer === "different" ? "Authored: different" : "Original",
					},
					{
						case_id: "overlap-other",
						note: answer === "other" ? "Authored: other" : "Original",
					},
					{ case_id: caseId, note: expected },
					{ case_id: "untouched-household", note: "Unrelated" },
				]);
			} finally {
				engine.dispose();
				await engine.awaitSettled();
			}
		}
	},
);

it.each([
	["int", "317", "319"],
	["double", "3.25", "3.75"],
	["date", "2025-12-02", "2025-12-03"],
	["string", "existing-worker-labeled-case", "newly-synced-case"],
] as const)(
	"updates the restored case named by the HQ %s answer in signed Preview",
	async (kind, target, lateTarget) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic typed case ID opening");
		const imported = await readForLane(
			JSON.parse(
				readFileSync(
					`proof/hq-reads/worker-choice-journeys/basic-case-id-${kind}-source.json`,
					"utf8",
				),
			) as LaneReadInput,
		);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = `signed-hq-case-id-${kind}`;
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [, , form] = source.formOrder[module];
		const edited = mutationCommitVerdict(
			source,
			[{ kind: "renameForm", uuid: form, newId: "Review this visit" }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "editor");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		const selected = "household-order";
		const put = (id: string, type: string) =>
			pool.query(
				`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
			 VALUES ($1,$2,$3,$4,$3,'open',$5,now(),'{"note":"Original"}')`,
				[app, project, id, type, member.id],
			);
		await put(selected, "household");
		await put(target, "retired_type");
		const device = webAppsDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.forms[form].name).toBe("Review this visit");
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		for (const id of [target, lateTarget]) {
			const late = id === lateTarget;
			const request = {
				app,
				module,
				form,
				bound: [selected],
				run: testUuid(`typed-case-id-${kind}-${late}-run`),
				entry: testUuid(`typed-case-id-${kind}-${late}-entry`),
				blueprintDigest: await blueprintRevisionDigest(doc),
			};
			const opened = await readFormOpeningAction(request, device);
			if (opened.kind !== "opening" || !opened.projection.complete)
				throw new Error(JSON.stringify(opened));
			const cases = restoreOpeningCases(opened.projection.cases);
			const row = cases.rows.find(({ case_id }) => case_id === selected);
			if (!row)
				throw new Error("The device did not restore its selected household.");
			expect(cases.rows.some(({ case_id }) => case_id === id)).toBe(!late);
			if (late) await put(id, "retired_type");
			const engine = new EngineController();
			try {
				engine.setDocStore(store);
				engine.setPreviewDevice(device);
				engine.setPreviewIdentity(context.identity);
				await engine.activateFormAsync(form, undefined, cases, undefined, {
					appId: app,
					boundCases: [previewCaseChoiceOf(row)],
					menuSelections: {},
					openedEntryKey: request.entry,
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				});
				for (const [path, value] of [
					["target_id", id],
					["visited", "no"],
					["new_member", "Related member"],
					["member_left", "no"],
				])
					expect(await engine.setValueAtAsync(`/data/${path}`, value)).toBe(
						true,
					);
				const ready = await engine.computeSubmissionMutationAsync(
					{ caseIds: [selected] },
					request.entry,
				);
				if (!ready)
					throw new Error("Preview could not prepare the case update.");
				const result = await submitFormAction(
					{
						...ready.mutation,
						formOpening: {
							module,
							run: request.run,
							evidence: opened.evidence,
						},
					},
					app,
					request.blueprintDigest,
					undefined,
					undefined,
					undefined,
					device,
					undefined,
					request.run,
				);
				if (late)
					expect(result, JSON.stringify(result)).toMatchObject({
						kind: "submission-rejected",
						rejection: { kind: "target", reason: "not-found-or-out-of-scope" },
					});
				else
					expect(result, JSON.stringify(result)).toMatchObject({
						kind: "followup",
						caseDatabasePatch: {
							rows: expect.arrayContaining([
								expect.objectContaining({
									case_id: id,
									case_type: "retired_type",
									properties: { note: "Updated by the identifier" },
								}),
							]),
						},
					});
			} finally {
				engine.dispose();
				await engine.awaitSettled();
			}
		}
		const { rows } = await pool.query(
			`SELECT case_id, properties->>'note' AS note FROM cases
			 WHERE app_id=$1 AND case_id IN ($2,$3,$4)`,
			[app, target, lateTarget, selected],
		);
		expect(
			Object.fromEntries(rows.map(({ case_id, note }) => [case_id, note])),
		).toEqual({
			[target]: "Updated by the identifier",
			[lateTarget]: "Original",
			[selected]: "",
		});
		expect(
			(
				await pool.query(
					`SELECT case_name, parent_case_id FROM cases WHERE app_id=$1 AND case_type='member'`,
					[app],
				)
			).rows,
		).toEqual([{ case_name: "Related member", parent_case_id: selected }]);
	},
);

it.each([
	["an ordinary case", "native-unkeyed-visit", "yes", "case", webAppsDevice],
	[
		"a keyed case",
		"nova-case-v1:synthetic-keyed:seed",
		"no",
		"visit",
		androidDevice,
	],
	[
		"a case with a datetime-shaped type",
		"native-unkeyed-visit",
		"yes",
		"2024-01-02T03:04:05+02:00",
		webAppsDevice,
	],
] as const)(
	"applies the independent HQ type calculation to %s in signed Preview",
	async (_description, caseId, decision, finalType, makeDevice) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed case type calculation");
		const fixture = JSON.parse(
			readFileSync(
				"proof/hq-reads/worker-choice-journeys/independent-guard-case-type.json",
				"utf8",
			),
		) as LaneReadInput;
		const usesOpenType = finalType.includes("T");
		const takeTypeFromAnswer = (body: string | undefined) => {
			if (body === undefined) throw new Error("Expected the HQ response.");
			return body
				.replaceAll(
					"if(/data/guard_choice = 'visit', 'visit', 'case')",
					"/data/guard_choice",
				)
				.replaceAll(
					"if(#form/guard_choice = 'visit', 'visit', 'case')",
					"#form/guard_choice",
				);
		};
		// Keep the same HQ-owned guard and make it read the answer verbatim.
		const imported = await readForLane(
			usesOpenType
				? {
						...fixture,
						application: {
							...fixture.application,
							body: takeTypeFromAnswer(fixture.application.body),
						},
						source: {
							...fixture.source,
							body: takeTypeFromAnswer(fixture.source.body),
						},
					}
				: fixture,
		);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = "signed-independent-case-type";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [, form] = source.formOrder[module];
		const decisionField = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid].id === "decision",
		);
		if (!decisionField) throw new Error("Expected the HQ decision question.");
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: decisionField,
					targetKind: "text",
					patch: { label: proseText("Apply the second change?") },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "editor");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,$3,'case','Selected case','open',$4,'{"original":"Keep me"}'),
			($1,$2,'unrelated','case','Unrelated case','open',$4,'{"original":"Untouched"}')`,
			[app, project, caseId, member.id],
		);
		const device = makeDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		const request = {
			app,
			module,
			form,
			bound: [caseId],
			run: testUuid("independent-retype-run"),
			entry: testUuid("independent-retype-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		expect(opened.evidence.signature).toMatch(/^[0-9a-f]{64}$/);
		const docs = createBlueprintDocStore();
		docs.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(docs);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(opened.projection.cases),
				undefined,
				{
					appId: app,
					boundCases: [{ caseId, caseName: "Selected case" }],
					openedEntryKey: request.entry,
					menuSelections: {},
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				},
			);
			expect(await engine.setValueAtAsync("/data/decision", decision)).toBe(
				true,
			);
			expect(
				await engine.setValueAtAsync("/data/guard_choice", finalType),
			).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [caseId] },
				request.entry,
			);
			if (!ready) throw new Error("Preview could not prepare the visit.");
			const sent = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opened.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			if (sent.kind !== "followup") throw new Error(JSON.stringify(sent));
			const expected = {
				case_id: caseId,
				case_type: finalType,
				case_name: "Selected case",
				properties: { original: "Keep me", source_note: "Kept sibling" },
			};
			expect(
				sent.caseDatabasePatch?.rows.find((row) => row.case_id === caseId),
			).toMatchObject(expected);
			const { rows } = await pool.query(
				`SELECT case_id, case_type, case_name, properties FROM cases
				WHERE app_id=$1 AND project_id=$2 AND case_id IN ($3, 'unrelated')
				ORDER BY case_id`,
				[app, project, caseId],
			);
			expect(rows).toEqual([
				{
					...expected,
					case_type: usesOpenType ? "2024-01-02T01:04:05.000000Z" : finalType,
				},
				{
					case_id: "unrelated",
					case_type: "case",
					case_name: "Unrelated case",
					properties: { original: "Untouched" },
				},
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
	20_000,
);

it.each([
	["Android", androidDevice],
	["Web Apps", webAppsDevice],
])(
	"keeps HQ's case order and %s's form order over a repeated key",
	(_platform, makeDevice) => checkRepeatedCaseBlockOrder(makeDevice),
);

async function checkRepeatedCaseBlockOrder(makeDevice: typeof androidDevice) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic case block order opening");
	const fixture = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/repeated-key-native-case-order.json",
			"utf8",
		),
	) as LaneReadInput;
	const imported = await readForLane(fixture);
	if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
	const app = "signed-repeated-native-case-order";
	const source = editDoc(imported.doc, (draft) => {
		draft.appId = app;
	});
	const [module] = source.moduleOrder;
	const [, form] = source.formOrder[module];
	const decision = source.fieldOrder[form].find(
		(uuid) => source.fields[uuid].id === "decision",
	);
	if (!decision)
		throw new Error("The source did not retain its decision question.");
	const edited = mutationCommitVerdict(
		source,
		[
			{
				kind: "updateField",
				uuid: decision,
				targetKind: "text",
				patch: {
					label: {
						parts: [{ kind: "text", text: "Apply the second change?" }],
					},
				},
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
	const create = edited.nextDoc.forms[form].caseOperations?.find(
		(operation) =>
			operation.action === "create" && operation.id === "first_change",
	);
	if (create?.action !== "create")
		throw new Error("Expected a retained keyed create.");
	const key = deriveAuthoredCaseId(
		{
			appId: app,
			formUuid: form,
			operationUuid: create.uuid,
			caseType: create.caseType,
		},
		"one",
	);
	if (!key.ok) throw new Error(JSON.stringify(key));
	const { caseId } = key;
	const anchor = "selected-existing-case";
	await h.seedProjectMember(member.id, project, "editor");
	await h.seedAppWithBlueprint(edited.nextDoc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
	 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
	 VALUES ($1,$2,$3,'case','Before the keyed create','open',$4,now(),'{"retained_text":"Kept from the previous type"}'),
		($1,$2,$5,'case','Selected anchor','open',$4,now(),'{}'),
		($1,$2,'untouched','case','Independent record','open',$4,now(),'{}')`,
		[app, project, caseId, member.id, anchor],
	);
	const device = makeDevice();
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw new Error(JSON.stringify(context));
	const saved = hydratePersistedBlueprint(context.blueprint);
	const opening = {
		app,
		module,
		form,
		bound: [anchor],
		run: testUuid("signed-repeated-order-run"),
		entry: testUuid("signed-repeated-order-entry"),
		blueprintDigest: await blueprintRevisionDigest(saved),
	};
	const opened = await readFormOpeningAction(opening, device);
	if (opened.kind !== "opening" || !opened.projection.complete)
		throw new Error(JSON.stringify(opened));
	const docs = createBlueprintDocStore();
	docs.getState().load(saved);
	const engine = new EngineController();
	try {
		engine.setDocStore(docs);
		engine.setPreviewDevice(device);
		engine.setPreviewIdentity(context.identity);
		await engine.activateFormAsync(
			form,
			undefined,
			restoreOpeningCases(opened.projection.cases),
			undefined,
			{
				appId: app,
				boundCases: [{ caseId: anchor, caseName: "Selected anchor" }],
				openedEntryKey: opening.entry,
				menuSelections: {},
				heldEntryValues: opened.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opened.projection.lookup),
			},
		);
		for (const [path, answer] of [
			["/data/decision", "yes"],
			["/data/row_count", "2"],
			["/data/changes[0]/seed_key", "one"],
			["/data/changes[1]/seed_key", "one"],
		])
			expect(await engine.setValueAtAsync(path, answer)).toBe(true);
		const ready = await engine.computeSubmissionMutationAsync(
			{ caseIds: [anchor] },
			opening.entry,
		);
		if (!ready)
			throw new Error(
				"Preview could not prepare the repeated case submission.",
			);
		const sent = await submitFormAction(
			{
				...ready.mutation,
				formOpening: { run: opening.run, module, evidence: opened.evidence },
			},
			app,
			opening.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			opening.run,
		);
		if (sent.kind !== "followup") throw new Error(JSON.stringify(sent));
		const deviceCase = {
			case_id: caseId,
			case_type: "visit",
			case_name: "New record",
			properties: {
				retained_text: "Kept from the previous type",
				priority_note: "Value from the create block",
			},
		};
		expect(
			sent.caseDatabasePatch?.rows.find((row) => row.case_id === caseId),
		).toMatchObject(deviceCase);
		const continued = await readFormOpeningAction(
			{
				...opening,
				entry: testUuid("signed-repeated-order-next-entry"),
				receiptRange: { first: opening.entry, last: opening.entry },
			},
			device,
		);
		if (continued.kind !== "opening")
			throw new Error(JSON.stringify(continued));
		expect(
			continued.projection.cases.rows.find((row) => row.case_id === caseId),
		).toMatchObject(deviceCase);
		const serverCase = {
			case_id: caseId,
			case_type: "case",
			case_name: "Name from the update block",
			properties: {
				retained_text: "Kept from the previous type",
				priority_note: "Value from the update block",
			},
		};
		const stored = await pool.query(
			`SELECT case_id,case_type,case_name,properties FROM cases WHERE app_id = $1 AND case_id IN ($2,'untouched') ORDER BY case_id`,
			[app, caseId],
		);
		expect(stored.rows).toEqual([
			serverCase,
			{
				case_id: "untouched",
				case_type: "case",
				case_name: "Independent record",
				properties: {},
			},
		]);
		const fresh = await readFormOpeningAction(
			{
				...opening,
				run: testUuid("signed-repeated-order-fresh-run"),
				entry: testUuid("signed-repeated-order-fresh-entry"),
			},
			device,
		);
		if (fresh.kind !== "opening") throw new Error(JSON.stringify(fresh));
		expect(
			fresh.projection.cases.rows.find((row) => row.case_id === caseId),
		).toMatchObject(serverCase);
	} finally {
		engine.dispose();
		await engine.awaitSettled();
	}
}

it.each(["family", "member"])(
	"runs the retained HQ clock-ID journey in signed Preview (second type %s)",
	async (secondType) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic clock IDs signed opening");
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/datetime-shaped-case-identities-${secondType}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(fixture);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = "signed-hq-datetime-case-ids";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [form] = source.formOrder[module];
		const question = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "full_name",
		);
		if (!question)
			throw new Error("The HQ registration question was not imported.");
		const label = {
			parts: [{ kind: "text" as const, text: "Name for this visit" }],
		};
		const edited = mutationCommitVerdict(
			source,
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
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		await h.pool().query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const saved = hydratePersistedBlueprint(context.blueprint);
		expect(saved.fields[question]).toMatchObject({ label });
		const opening = {
			app,
			module,
			form,
			run: testUuid("retained-hq-clock-id-run"),
			entry: testUuid("retained-hq-clock-id-entry"),
			blueprintDigest: await blueprintRevisionDigest(saved),
		};
		const opened = await readFormOpeningAction(opening, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const docs = createBlueprintDocStore();
		docs.getState().load(saved);
		const engine = new EngineController();
		try {
			engine.setDocStore(docs);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			const restored = restoreOpeningCases(opened.projection.cases);
			await engine.activateFormAsync(form, undefined, restored, undefined, {
				appId: app,
				boundCases: [],
				openedEntryKey: opening.entry,
				menuSelections: {},
				heldEntryValues: opened.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opened.projection.lookup),
			});
			expect(
				await engine.setValueAtAsync(
					"/data/full_name",
					"Independent registration",
				),
			).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [] },
				opening.entry,
			);
			if (!ready)
				throw new Error("Preview could not prepare the registration.");
			const result = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: opening.run, module, evidence: opened.evidence },
				},
				app,
				opening.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				opening.run,
			);
			if (!("caseDatabasePatch" in result) || !result.caseDatabasePatch)
				throw new Error(JSON.stringify(result));
			const [localId, utcId, receivedId] = [
				"2013-03-09T06:30:09.007+03",
				"2013-03-09T03:30:09.007Z",
				"2013-03-09T03:30:09.007000Z",
			];
			const visitId = "visit-with-datetime-index";
			expect(
				result.caseDatabasePatch.rows.find((row) => row.case_id === localId),
			).toMatchObject({
				case_type: "family",
				properties: { local_seen: "local" },
			});
			expect(
				result.caseDatabasePatch.rows.find((row) => row.case_id === utcId),
			).toMatchObject({
				case_type: secondType,
				properties: { utc_seen: "utc" },
			});
			expect(
				result.caseDatabasePatch.rows.find((row) => row.case_id === visitId)
					?.parent_case_id,
			).toBe(utcId);
			expect(result.caseDatabasePatch.unsyncedReceivedCaseIds).toEqual([
				receivedId,
			]);
			const fresh = await context.store.readDeviceCaseDatabase({
				appId: app,
				restoreScope: context.restoreScope,
			});
			expect(
				fresh.rows.filter((row) =>
					[localId, utcId, receivedId].includes(row.case_id),
				),
			).toMatchObject([
				{
					case_id: receivedId,
					case_type: secondType,
					properties: { local_seen: "local", utc_seen: "utc" },
				},
			]);
			expect(
				fresh.rows.find((row) => row.case_id === visitId)?.parent_case_id,
			).toBe(receivedId);
		} finally {
			engine.dispose();
		}
	},
);

it.each([
	["always", "before", true],
	["always", "2025-04-06", true],
	["always", "before", false],
	["edit", "before", true],
	["edit", "before", false],
	["edit", "2025-04-06", true],
] as const)(
	"saves the Basic worker calendar day in signed Preview with %s, opening value %s and relevance %s",
	async (mode, previous, relevant) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic Basic worker calendar day");
		const sourceInput = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/worker-day-${mode}-source.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(sourceInput);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = `signed-worker-day-${mode}-${previous}-${relevant}`;
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const form = source.formOrder[module][3];
		const question = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "seen_at",
		);
		if (!question)
			throw new Error("The retained form needs its Date and Time question.");
		const label = {
			parts: [
				{ kind: "text" as const, text: "Date and time of the household visit" },
			],
		};
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: question,
					targetKind: "datetime",
					patch: { label, ...(!relevant && { relevant: matchNone() }) },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'visited-household','household','Visited household','open',$3,'{"kept":"original note"}'),
				($1,$2,'own-worker','commcare-user','Practice worker','open',$3,
					jsonb_build_object('hq_user_id',$3::text,'visits',$4::text)),
				($1,$2,'other-worker','commcare-user','Other worker','open','other',
					'{"hq_user_id":"other","visits":"untouched"}')`,
			[app, project, member.id, previous],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const saved = hydratePersistedBlueprint(context.blueprint);
		expect(saved.fields[question]).toMatchObject({ label });
		const request = {
			app,
			module,
			form,
			run: v7(),
			entry: v7(),
			blueprintDigest: await blueprintRevisionDigest(saved),
			bound: ["visited-household"],
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw new Error(JSON.stringify(opening));
		const cases = restoreOpeningCases(opening.projection.cases);
		const household = cases.rows.find(
			({ case_id }) => case_id === "visited-household",
		);
		if (!household)
			throw new Error("The signed restore omitted the visited household.");
		expect(
			cases.rows.find(({ case_id }) => case_id === "own-worker")?.properties
				.visits,
		).toBe(previous);
		await pool.query(
			`UPDATE cases SET properties = properties || '{"visits":"changed after opening"}'
			WHERE app_id=$1 AND project_id=$2 AND case_id='own-worker'`,
			[app, project],
		);
		const docs = createBlueprintDocStore();
		docs.getState().load(saved);
		const engine = new EngineController();
		try {
			engine.setDocStore(docs);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(household)],
				menuSelections: {},
				openedEntryKey: request.entry,
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			const instant = "2025-04-06T06:24:47.125Z";
			if (relevant)
				expect(await engine.setValueAtAsync("/data/seen_at", instant)).toBe(
					true,
				);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: request.bound },
				request.entry,
			);
			if (!ready)
				throw new Error("Preview could not prepare the signed visit.");
			const result = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(result.kind, JSON.stringify(result)).toBe("followup");
			const { rows } = await pool.query(
				`SELECT case_id, properties->>'visits' AS day, properties->>'kept' AS kept,
					(properties->>'seen_at')::timestamptz = $3::timestamptz AS full_clock
				FROM cases WHERE app_id=$1 AND project_id=$2 ORDER BY case_id`,
				[app, project, instant],
			);
			expect(rows).toEqual([
				{
					case_id: "other-worker",
					day: "untouched",
					kept: null,
					full_clock: null,
				},
				{
					case_id: "own-worker",
					day:
						!relevant || (mode === "edit" && previous === "2025-04-06")
							? "changed after opening"
							: "2025-04-06",
					kept: null,
					full_clock: null,
				},
				{
					case_id: "visited-household",
					day: null,
					kept: "original note",
					full_clock: relevant ? true : null,
				},
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	["calculation", "clock", "date", "prior", undefined],
	["two-case-properties", "clock", "date", "prior", undefined],
	["calculation", "pending", "string", "prior", "pending"],
	["calculation", "007", "string", "7", "007"],
	[
		"calculation",
		"2025-04-06T01:30:00.000Z",
		"string",
		"prior",
		"2025-04-06T01:30:00.000000Z",
	],
	["edited-only", "number", "number", "007", "007"],
	["edited-only", "number", "number", "8", "7"],
	["edited-only", "true", "boolean", "pending", "pending"],
	["edited-only", "true", "boolean", "", "1"],
	["edited-only", "false", "boolean", "", ""],
	["edited-only", "false", "boolean", "pending", "0"],
	["edited-only", "007", "string", "7", "007"],
	["basic-parent", "clock", "date", "prior", undefined],
	["basic-parent", "007", "string", "7", "007"],
	["advanced-parent", "clock", "date", "prior", undefined],
	["advanced-parent", "007", "string", "7", "007"],
] as const)(
	"keeps the native Hidden Value result class in signed Preview with %s, answer %s (%s), and prior value %s",
	async (sourceKind, note, scalar, prior, receivedText) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic typed Hidden Value opening");
		const storesBoth = sourceKind === "two-case-properties";
		const advanced = sourceKind === "advanced-parent";
		const linked = advanced || sourceKind === "basic-parent";
		const inputName = storesBoth
			? "hidden-timestamp-source-one-clock-two-properties"
			: linked
				? `linked-case-update-${sourceKind}-hidden-clock-source`
				: `typed-hidden-mixed-${sourceKind}-source`;
		const property = advanced
			? "last_member_visit"
			: linked
				? "status_note"
				: "visit_day";
		const questionId = advanced ? "notes" : linked ? "status_note" : "note";
		const destination = advanced
			? "selected-district"
			: linked
				? "selected-household"
				: "visited-person";
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${inputName}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(input);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = "signed-native-hidden-scalar";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const module = source.moduleOrder[linked ? 1 : 0];
		const [form] = source.formOrder[module];
		const field = (id: string) =>
			source.fieldOrder[form].find((uuid) => source.fields[uuid]?.id === id);
		const question = field(questionId);
		const hidden = field("recorded_at");
		if (!question || !hidden) throw new Error("The HQ form lost a question.");
		const label = {
			parts: [{ kind: "text" as const, text: "Record the household visit" }],
		};
		const edited = mutationCommitVerdict(
			source,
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
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'visited-person',$4,'Visited person','open',$3,'{"kept":"original note"}')`,
			[app, project, member.id, linked ? "member" : "person"],
		);
		if (linked) {
			await pool.query(
				`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
				VALUES ($1,$2,'selected-household','household','Selected household','open',$3,'{"kept":"original note"}'),
				 ($1,$2,'other-household','household','Another household','open',$3,'{}'),
				 ($1,$2,'selected-district','district','Selected district','open',$3,'{"kept":"original note"}'),
				 ($1,$2,'other-district','outreach','Another district','open',$3,'{}')`,
				[app, project, member.id],
			);
			await pool.query(
				`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
				VALUES ('visited-person','selected-household','household','parent','child',1),
				 ('selected-household','selected-district','district','parent','child',1)`,
			);
		}
		await pool.query(
			`UPDATE cases SET properties=properties||jsonb_build_object($4::text,$5::text)
			WHERE app_id=$1 AND project_id=$2 AND case_id=$3`,
			[app, project, destination, property, prior],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const saved = hydratePersistedBlueprint(context.blueprint);
		expect(saved.fields[question]).toMatchObject({ label });
		const parent = saved.modules[module].parentCaseModuleUuid;
		const request = {
			app,
			module,
			form,
			run: v7(),
			entry: v7(),
			blueprintDigest: await blueprintRevisionDigest(saved),
			bound: ["visited-person"],
			...(parent && { parentChoices: { [parent]: ["selected-household"] } }),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw new Error(JSON.stringify(opening));
		const cases = restoreOpeningCases(opening.projection.cases);
		const person = cases.rows.find(
			({ case_id }) => case_id === "visited-person",
		);
		if (!person)
			throw new Error("The signed restore omitted the visited person.");
		const household = cases.rows.find(
			({ case_id }) => case_id === "selected-household",
		);
		if (linked) {
			await pool.query(
				`UPDATE case_indices SET ancestor_id=$2,target_case_type=$3
				WHERE case_id=$1 AND identifier='parent'`,
				advanced
					? ["selected-household", "other-district", "outreach"]
					: ["visited-person", "other-household", "household"],
			);
		}
		const docs = createBlueprintDocStore();
		docs.getState().load(saved);
		const engine = new EngineController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		try {
			engine.setDocStore(docs);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(person)],
				menuSelections:
					parent && household
						? {
								[parent]: {
									caseType: "household",
									cases: [previewCaseChoiceOf(household)],
								},
							}
						: {},
				openedEntryKey: request.entry,
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(await engine.setValueAtAsync(`/data/${questionId}`, note)).toBe(
				true,
			);
			if (advanced)
				expect(
					await engine.setValueAtAsync("/data/visited_on", "2026-01-30"),
				).toBe(true);
			const checked = await engine.validateAllAsync();
			expect(checked.kind).toBe("valid");
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: request.bound },
				request.entry,
				checked,
			);
			if (!ready)
				throw new Error("Preview could not prepare the signed visit.");
			const answer = ready.mutation.operationAnswers?.root.find(
				({ fieldUuid }) => fieldUuid === hidden,
			);
			if (!storesBoth) expect(answer?.untypedAnswerClass).toBe(scalar);
			expect(typeof answer?.value).toBe("string");
			const deviceValue =
				scalar === "date" ? String(answer?.value).slice(0, 10) : answer?.value;
			const submit = async (mutation: typeof ready.mutation) => {
				const packed = await packSubmissionWorkerHistory({
					...mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				});
				return submitFormAction(
					packed.mutation,
					app,
					request.blueprintDigest,
					Intl.DateTimeFormat().resolvedOptions().timeZone,
					undefined,
					undefined,
					device,
					undefined,
					request.run,
					undefined,
					undefined,
					packed.historyData,
				);
			};
			if (
				sourceKind === "edited-only" &&
				note === "number" &&
				prior === "007"
			) {
				const answers = ready.mutation.operationAnswers;
				if (!answers?.workerHistory)
					throw new Error("Expected the signed visit's worker history.");
				// The Save only if changed comparison also reads the class
				// on the untyped answer. It must agree with the replay.
				expect(
					await submit({
						...ready.mutation,
						operationAnswers: {
							...answers,
							root: answers.root.map((entry) =>
								entry.fieldUuid === hidden
									? { ...entry, untypedAnswerClass: "string" as const }
									: entry,
							),
						},
					}),
				).toEqual({
					kind: "error",
					message:
						"This form’s earlier answers or calculated values no longer match. You can reopen the form and try again.",
				});
			}
			const result = await submit(ready.mutation);
			if (result.kind !== "followup") throw new Error(JSON.stringify(result));
			const expected = receivedText ?? deviceValue;
			const effects = {
				kept: "original note",
				[property]: deviceValue,
				...(storesBoth && { checked_day: deviceValue }),
			};
			if (expected !== prior)
				expect(
					result.caseDatabasePatch?.rows.find(
						({ case_id }) => case_id === destination,
					)?.properties,
				).toMatchObject(effects);
			const { rows } = await pool.query(
				"SELECT properties FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id=$3",
				[app, project, destination],
			);
			expect(rows).toEqual([
				{
					properties: {
						...effects,
						[property]: expected,
					},
				},
			]);
			if (linked) {
				const untouched = await pool.query(
					"SELECT properties FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id=$3",
					[app, project, advanced ? "other-district" : "other-household"],
				);
				expect(untouched.rows).toEqual([{ properties: {} }]);
			}
			if (advanced) {
				const householdWrite = await pool.query(
					"SELECT properties->>'last_member_visit' AS visit FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id='selected-household'",
					[app, project],
				);
				expect(householdWrite.rows).toEqual([{ visit: "2026-01-30" }]);
			}
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

function shortcutVisits(app: string) {
	const list = (name?: string) => ({
		...caseListConfig([{ field: "case_name", header: "Name" }]),
		...(name && { filter: eq(prop("visit", "case_name"), literal(name)) }),
	});
	const built = buildDoc({
		appId: app,
		caseTypes: [
			{ name: "visit", properties: [{ name: "note", label: "Note" }] },
		],
		modules: [
			{
				name: "Open visits",
				caseType: "visit",
				caseListConfig: list("Open"),
				forms: [
					{
						name: "Review",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "note",
								caseWrite: { caseType: "visit", property: "note" },
							}),
						],
					},
					{
						name: "Inspect",
						type: "followup",
						fields: [f({ kind: "text", id: "comment" })],
					},
				],
			},
			{ name: "All visits", caseListConfig: list() },
			{ name: "Completed visits", caseListConfig: list("Done") },
		],
	});
	const [owner, all, completed] = built.moduleOrder;
	const [form] = built.formOrder[owner];
	const doc = editDoc(built, (doc) => {
		doc.modules[owner].heldKind = "advanced";
		for (const shortcut of [all, completed])
			doc.modules[shortcut].formsFromMenu = { menuUuid: owner };
		const write = doc.forms[form].caseOperations?.find(
			(operation) => operation.action === "own",
		)?.writes?.[0];
		if (!write) throw new Error("Expected a visit note write");
		write.onlyIfChanged = true;
	});
	return { doc, owner, all, completed, form };
}

// Changing the row after display makes a second evaluation fail deterministically.
// A sort drawing random() could fail on the second evaluation without an edit.
function orderThatCanFail(caseType: string, property: string): CalculatedSort {
	return {
		uuid: testUuid("changing-sort-wait"),
		direction: "asc",
		priority: 0,
		expression: {
			kind: "call",
			fn: "sleep",
			args: [
				ifExpr(
					eq(prop(caseType, property), literal("Changed")),
					term(literal(-1)),
					term(literal(0)),
				),
				term(prop(caseType, "case_name")),
			],
		},
	};
}

async function orderedAndroidVisits(app: string, order: CalculatedSort) {
	const { doc, owner, form } = shortcutVisits(app);
	const candidate = editDoc(doc, (draft) => {
		const config = draft.modules[owner].caseListConfig;
		if (!config) throw new Error("Expected a visit list");
		config.calculatedSorts = [order];
	});
	const admitted = mutationCommitVerdict(
		candidate,
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
	const { committed, device } = await seedSignedApp(
		app,
		candidate,
		androidDevice(),
	);
	await h.pool().query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'visit-1','visit','Open','open',$3,'{}')`,
		[app, project, member.id],
	);
	const blueprint = workerListDocument(committed, owner);
	const list = () =>
		loadCasesAction({
			appId: app,
			moduleUuid: owner,
			caseType: "visit",
			device,
			blueprint,
			caseListConfig: blueprint.modules[owner].caseListConfig,
			page: { offset: 0, limit: 10 },
		});
	return { list, owner, form, device, committed };
}

it("reports the Preview replay limit for an admitted Android list without a negative wait", async () => {
	let expression: Expression = {
		kind: "call",
		fn: "sleep",
		args: [
			ifExpr(
				lt({ kind: "call", fn: "random", args: [] }, literal(0)),
				term(literal(-1)),
				term(literal(0)),
			),
			term(prop("visit", "case_name")),
		],
	};
	for (let i = 0; i < 7; i++)
		expression = coalesce(term(literal("")), expression);
	const { list } = await orderedAndroidVisits("replay-limit", {
		uuid: testUuid("replay-sort"),
		direction: "asc",
		priority: 0,
		expression,
	});
	expect(await list()).toMatchObject({
		kind: "data-refused",
		reason: { kind: "list-replay-limit" },
	});
});

it("opens the case chosen on Android without evaluating its list order again", async () => {
	const app = "chosen-device-case";
	const { list, owner, form, device, committed } = await orderedAndroidVisits(
		app,
		orderThatCanFail("visit", "note"),
	);
	expect(await list()).toMatchObject({
		kind: "rows",
		rows: [{ case_id: "visit-1" }],
	});
	await h.pool().query(
		`UPDATE cases SET properties = '{"note":"Changed"}'
		 WHERE app_id=$1 AND project_id=$2 AND case_id='visit-1'`,
		[app, project],
	);
	const opened = await readFormOpeningAction(
		{
			app,
			module: owner,
			form,
			run: testUuid("chosen-visit"),
			entry: v7(),
			blueprintDigest: await blueprintRevisionDigest(committed),
			bound: ["visit-1"],
		},
		device,
	);
	expect(opened).toMatchObject({
		kind: "opening",
		projection: { complete: true, primaryCaseIds: ["visit-1"] },
	});
	expect(await list()).toMatchObject({
		kind: "data-refused",
		reason: { kind: "negative-list-wait" },
	});
});

it("checks an ordinary Advanced opening against the list that supplied the case on a shortcut", async () => {
	const app = "signed-shortcut-choice";
	const { doc, owner, all, completed, form } = shortcutVisits(app);
	const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
	const { committed, device } = await seedSignedApp(app, doc);
	expect(formNeedsOpeningEvidence(committed, form)).toBe(true);
	await h.pool().query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'visit-1','visit','Open','open',$3,'{}'),
		       ($1,$2,'visit-2','visit','Done','open',$3,'{}')`,
		[app, project, member.id],
	);
	const run = testUuid("shortcut-list-run");
	const blueprintDigest = await blueprintRevisionDigest(committed);
	for (const [module, expected] of [
		[all, ["visit-1", "visit-2"]],
		[owner, ["visit-1"]],
		[completed, ["visit-2"]],
	] as const) {
		const blueprint = workerListDocument(committed, module);
		const listed = await loadCasesAction({
			appId: app,
			moduleUuid: module,
			caseType: "visit",
			device,
			blueprint,
			caseListConfig: blueprint.modules[module].caseListConfig,
			page: { offset: 0, limit: 10 },
		});
		if (listed.kind !== "rows") throw new Error(JSON.stringify(listed));
		expect(listed.rows.map((row) => row.case_id).sort()).toEqual(expected);
		for (const caseId of ["visit-1", "visit-2"]) {
			const result = await readFormOpeningAction(
				{
					app,
					module,
					form,
					run,
					entry: v7(),
					blueprintDigest,
					bound: [caseId],
				},
				device,
			);
			if (listed.rows.some((row) => row.case_id === caseId))
				expect(result).toMatchObject({
					kind: "opening",
					projection: { complete: true, primaryCaseIds: [caseId] },
				});
			else
				expect(result).toMatchObject({
					kind: "record-not-selectable",
					refused: "own",
					menu: module,
				});
		}
	}
	// After a rewind, the shared picker belongs to the original menu.
	// It offers Open even when the shortcut's own list offers only Done.
	const own = ownFormChoice(committed, form);
	if (!own) throw new Error("Expected the implicit visit choice");
	const carried = (caseId: string) =>
		readFormOpeningAction(
			{
				app,
				module: completed,
				form,
				run,
				entry: v7(),
				blueprintDigest,
				carried: [{ selection: own.uuid, caseId }],
			},
			device,
		);
	expect(await carried("visit-1")).toMatchObject({
		kind: "opening",
		projection: { complete: true, primaryCaseIds: ["visit-1"] },
	});
	expect(await carried("visit-2")).toMatchObject({
		kind: "record-not-selectable",
		refused: "form-step",
		menu: owner,
	});
});

it("verifies the Android lookup on the original picker after Previous on a shortcut", async () => {
	const app = "shortcut-visit-companion";
	const shortcut = shortcutVisits(app);
	const { owner, all, form } = shortcut;
	const doc = editDoc(shortcut.doc, (doc) => {
		doc.appSettings.runsOnlyOn = "android";
		const list = doc.modules[owner].caseListConfig;
		if (!list) throw Error("Missing owner list");
		list.deviceLookup = {
			action: "org.nova.proof.VISIT",
			label: "Find the visit",
			extras: [{ name: "purpose", value: "Visit" }],
			responses: ["match"],
			resultHeading: "Match",
		};
	});
	const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
	const { committed, device } = await seedSignedApp(
		app,
		admitted.nextDoc,
		androidDevice(),
	);
	const lookup = committed.modules[owner].caseListConfig?.deviceLookup;
	const own = ownFormChoice(committed, form);
	if (!lookup || !own) throw Error("Expected the visit picker and its lookup.");
	await h.pool().query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'visit-1','visit','Open','open',$3,'{}')`,
		[app, project, member.id],
	);
	const run = testUuid("shortcut-companion-run");
	const blueprintDigest = await blueprintRevisionDigest(committed);
	const command = { kind: "form", module: all, form } satisfies CalloutCommand;
	const frame = await androidCompanionListFrame(
		...androidCompanionListFrameTexts(owner, undefined, {}, lookup, command),
	);
	const created = await createAndroidPreviewCallout(
		{
			appId: app,
			projectId: project,
			actorId: member.id,
			sessionId: member.session,
			previewRun: run,
			frame,
		},
		{
			kind: "case-list",
			protocol: ANDROID_COMPANION_VERSION,
			action: lookup.action,
			extras: [["purpose", "Visit"]],
			responseKeys: lookup.responses,
		},
		owner,
	);
	const claimed = await claimAndroidPreviewCallout(created.claim);
	if (!claimed) throw Error("The companion could not claim the lookup.");
	expect(
		await completeAndroidPreviewCallout(claimed.reply, {
			kind: "case-list",
			matches: [{ key: "visit-1", strength: "strong" }],
		}),
	).toBe(true);
	const receipt = {
		command,
		moduleUuid: owner,
		receipt: uuidSchema.parse(created.id),
	};
	const open = (via: CalloutCommand, twice = false) =>
		readFormOpeningAction(
			{
				app,
				module: all,
				form,
				run,
				entry: v7(),
				blueprintDigest,
				androidLookup: [{ ...receipt, command: via }],
				carried: [
					{
						selection: own.uuid,
						caseId: "visit-1",
						...(twice && { androidLookup: receipt }),
					},
				],
			},
			device,
		);
	expect(await open({ ...command, module: owner })).toMatchObject({
		kind: "record-unavailable",
	});
	expect(await open(command, true)).toMatchObject({
		kind: "record-unavailable",
	});
	expect(await open(command)).toMatchObject({
		kind: "opening",
		projection: {
			complete: true,
			primaryCaseIds: ["visit-1"],
			caseListLookupCounts: [1],
		},
	});
});

it("opens the secondary type offered by an ordinary menu in signed Preview", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic secondary record type");
	const app = "signed-secondary-menu-type";
	const doc = buildDoc({
		appId: app,
		caseTypes: ["family", "member", "office"].map((name) => ({
			name,
			properties: [],
		})),
		modules: [
			{
				name: "People",
				caseType: "family",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					additionalCaseTypes: ["member"],
				},
				forms: [
					{
						type: "followup",
						name: "Follow up",
						fields: [{ kind: "text", id: "note", label: "Note" }],
					},
				],
			},
			{
				name: "Members",
				caseType: "member",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						type: "followup",
						name: "Review a member",
						fields: [{ kind: "text", id: "comment", label: "Comment" }],
					},
				],
			},
		],
	});
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	await h.pool().query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await h.pool().query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		SELECT $1,$2,'case-'||type,type,type,'open',$3,'{}'::jsonb
		FROM unnest(ARRAY['family','member','office']) AS type`,
		[app, project, member.id],
	);
	const [module] = doc.moduleOrder;
	const [form] = doc.formOrder[module];
	const device = webAppsDevice();
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "view",
		loadBlueprint: true,
		device,
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw new Error("The case list needs its saved app.");
	const blueprintDigest = await blueprintRevisionDigest(
		hydratePersistedBlueprint(context.blueprint),
	);
	const open = (type: string) =>
		readFormOpeningAction(
			{
				app,
				module,
				form,
				run: testUuid("secondary-menu-run"),
				entry: testUuid(`secondary-menu-${type}`),
				blueprintDigest,
				bound: [`case-${type}`],
			},
			device,
		);
	for (const type of ["family", "member"]) {
		expect(await open(type)).toMatchObject({
			kind: "opening",
			projection: { complete: true, primaryCaseIds: [`case-${type}`] },
		});
	}
	expect((await open("office")).kind).toBe("record-unavailable");
});

const recordedTypeAnswer = "  east region  ";
const typeFormulaCases: {
	fixture: string;
	answer: string;
	storedType: string;
	note?: string;
	total?: number;
	savedTotal?: number | string;
	closed?: true;
	linked?: true;
	linkedCaseType?: string;
	explicitId?: string;
	existingType?: string;
	owner?: string;
	answerLinkType?: string;
	answerLinkId?: string;
	seedExactLinkId?: true;
	statusChoice?: string;
	savedName?: string;
	selected?: true;
	rounds?: number;
	repeatNote?: string;
	firstRowIrrelevant?: true;
	repeatNoteProperty?: "source_note" | "visit_note";
}[] = [
	{
		fixture: "open-case-type-from-answer",
		answer: recordedTypeAnswer,
		storedType: recordedTypeAnswer,
	},
	{
		fixture: "open-case-retype-from-answer",
		answer: recordedTypeAnswer,
		storedType: recordedTypeAnswer,
	},
	{
		fixture: "open-case-same-block-from-answer",
		answer: recordedTypeAnswer,
		storedType: recordedTypeAnswer,
	},
	{
		fixture: "open-case-conditional-from-answer",
		answer: recordedTypeAnswer,
		storedType: recordedTypeAnswer,
		note: "Still saved",
	},
	{
		fixture: "open-case-conditional-from-answer",
		answer: "same",
		storedType: "visit",
		note: "Still saved",
	},
	...[
		["house", "household"],
		["field", "outreach"],
		["other", "facility"],
	].map(([answer, storedType]) => ({
		fixture: "open-case-typed-branches",
		answer,
		storedType,
		total: 21,
	})),
	...[
		["house", "household"],
		["field", "outreach"],
	].map(([answer, storedType]) => ({
		fixture: "open-case-typed-closed",
		answer,
		storedType,
		total: 21,
		closed: true as const,
	})),
	...[
		["house", "household"],
		["field", "outreach"],
	].map(([answer, storedType]) => ({
		fixture: "open-case-typed-linked",
		answer,
		storedType,
		total: 21,
		linked: true as const,
	})),
	{
		fixture: "open-case-typed-authored-id",
		answer: "house",
		storedType: "household",
		total: 21,
		explicitId: "visit-assigned-code",
	},
	{
		fixture: "open-case-typed-authored-id",
		answer: "field",
		storedType: "outreach",
		total: 21,
		explicitId: "visit-assigned-code",
		existingType: "  household  ",
	},
	{
		fixture: "open-case-fixed-after-calculated",
		answer: "house",
		storedType: "facility",
		total: 21,
	},
	{
		fixture: "open-case-outside-catalog-constant",
		answer: "house",
		storedType: "east region",
	},
	{
		fixture: "open-case-grouped-constant",
		answer: "house",
		storedType: "household",
	},
	{
		fixture: "open-case-typed-owner-condition",
		answer: "house",
		storedType: "household",
		total: 21,
	},
	{
		fixture: "open-case-typed-owner-condition",
		answer: "field",
		storedType: "outreach",
		total: 21,
		owner: "outreach-peer",
	},
	{
		fixture: "open-case-typed-choice-write",
		answer: "house",
		storedType: "household",
		total: 21,
		statusChoice: "active",
	},
	{
		fixture: "open-case-typed-choice-write",
		answer: "field",
		storedType: "outreach",
		total: 21,
		statusChoice: "ended",
	},
	{
		fixture: "open-case-typed-answer-link",
		answer: "house",
		storedType: "household",
		total: 21,
		answerLinkType: "test_case",
	},
	{
		fixture: "open-case-typed-answer-link",
		answer: "field",
		storedType: "outreach",
		total: 21,
		answerLinkType: "outreach",
	},
	{
		fixture: "open-case-typed-answer-link",
		answer: "field",
		storedType: "refused padded ID",
		total: 21,
		answerLinkType: "outreach",
		answerLinkId: "  case_one  ",
	},
	{
		fixture: "open-case-typed-answer-link",
		answer: "field",
		storedType: "outreach",
		total: 21,
		answerLinkType: "outreach",
		answerLinkId: "  case_one  ",
		seedExactLinkId: true,
	},
	{
		fixture: "open-case-typed-linked-saved-label",
		answer: "house",
		storedType: "household",
		total: 21,
		linked: true,
		linkedCaseType: "household",
	},
	{
		fixture: "open-case-typed-linked-saved-label",
		answer: "field",
		storedType: "outreach",
		total: 21,
		linked: true,
		linkedCaseType: "outreach",
	},
	{
		fixture: "open-case-typed-later-write",
		answer: "house",
		storedType: "household",
		total: 21,
		savedTotal: 42,
	},
	{
		fixture: "open-case-typed-later-write",
		answer: "field",
		storedType: "outreach",
		total: 21,
		savedTotal: 42,
	},
	{
		fixture: "open-case-typed-later-close",
		answer: "house",
		storedType: "household",
		total: 21,
		closed: true,
	},
	{
		fixture: "open-case-typed-later-close",
		answer: "field",
		storedType: "outreach",
		total: 21,
		closed: true,
	},
	{
		fixture: "open-case-typed-close-then-write",
		answer: "house",
		storedType: "household",
		total: 21,
		savedTotal: 42,
		closed: true,
	},
	{
		fixture: "open-case-typed-close-then-write",
		answer: "field",
		storedType: "outreach",
		total: 21,
		savedTotal: 42,
		closed: true,
	},
	{
		fixture: "open-case-typed-later-index",
		answer: "house",
		storedType: "household",
		total: 21,
		linked: true,
		linkedCaseType: "household",
	},
	{
		fixture: "open-case-typed-later-index",
		answer: "field",
		storedType: "outreach",
		total: 21,
		linked: true,
		linkedCaseType: "household",
	},
	{
		fixture: "open-case-open-later-rename",
		answer: "  east region  ",
		storedType: "  east region  ",
		savedName: "  Reviewed visit  ",
	},
	{
		fixture: "selected-retype-rename",
		answer: "  Reviewed visit  ",
		storedType: "visit",
		savedName: "  Reviewed visit  ",
		selected: true,
		explicitId: "selected-before-type-change",
		existingType: "case",
	},
	{
		fixture: "selected-repeat-retype-rename",
		answer: "  Reviewed visit  ",
		storedType: "visit",
		savedName: "  Reviewed visit  ",
		selected: true,
		explicitId: "selected-before-type-change",
		existingType: "case",
		rounds: 2,
	},
	{
		fixture: "selected-repeat-first-retype",
		answer: "  Reviewed visit  ",
		storedType: "visit",
		savedName: "  Reviewed visit  ",
		selected: true,
		explicitId: "selected-before-type-change",
		existingType: "case",
		rounds: 2,
	},
	{
		fixture: "selected-repeat-write-conditional-retype",
		answer: "  Reviewed visit  ",
		storedType: "visit",
		savedName: "  Reviewed visit  ",
		selected: true,
		explicitId: "selected-before-type-change",
		existingType: "case",
		rounds: 2,
		repeatNote: "Round 2 completed",
	},
	{
		fixture: "selected-repeat-absolute-position-retype",
		answer: "  Reviewed visit  ",
		storedType: "case",
		savedName: "  Reviewed visit  ",
		selected: true,
		explicitId: "selected-before-type-change",
		existingType: "case",
		rounds: 2,
		firstRowIrrelevant: true,
		repeatNote: "Round 2 completed",
	},
	...[
		"selected-repeat-absolute-position-retype",
		"selected-repeat-enclosing-position-retype",
		"selected-repeat-write-before-retype",
		"selected-repeat-write-after-retype",
	].map((fixture) => ({
		fixture,
		answer: "  Reviewed visit  ",
		storedType: "visit",
		savedName: "  Reviewed visit  ",
		selected: true as const,
		explicitId: "selected-before-type-change",
		existingType: "case",
		rounds: 2,
		repeatNote: "Round 2 completed",
		repeatNoteProperty:
			fixture === "selected-repeat-write-after-retype"
				? ("visit_note" as const)
				: ("source_note" as const),
	})),
	...[0, 2].map((rounds) => ({
		fixture: "selected-repeat-then-property",
		answer: "  Reviewed visit  ",
		storedType: rounds === 0 ? "case" : "visit",
		savedName: "  Reviewed visit  ",
		selected: true as const,
		explicitId: "selected-before-type-change",
		existingType: "case",
		rounds,
		repeatNote: "  Reviewed visit  ",
	})),
	{
		fixture: "selected-repeat-write-retype",
		answer: "  Reviewed visit  ",
		storedType: "visit",
		savedName: "  Reviewed visit  ",
		selected: true,
		explicitId: "selected-before-type-change",
		existingType: "case",
		rounds: 2,
		repeatNote: "Round 2 completed",
	},
];
it.each([
	["keep", member.id],
	["transfer", "new-owner"],
])(
	"keeps the authored Save to Case target through signed Preview and its owner rule (%s)",
	async (answer, owner) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic catalog-owner signed opening");
		const input = JSON.parse(
			readFileSync(
				"proof/hq-reads/worker-choice-journeys/save-to-case-owner-catalog.json",
				"utf8",
			),
		) as LaneReadInput;
		const read = await readForLane({ ...input, claims: "counts" });
		if (read.kind !== "read") throw new Error(JSON.stringify(read));
		const app = "signed-hq-catalog-owner";
		const doc = editDoc(read.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = doc.moduleOrder;
		const [form] = doc.formOrder[module];
		const title = "Transfer ownership of a selected person";
		const edited = mutationCommitVerdict(
			doc,
			[{ kind: "renameForm", uuid: form, newId: title }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'owner-condition-case','person','Selected person','open',$3,'{"keep":"007"}'),
		 ($1,$2,'other-case','visit','Other case','open',$3,'{"keep":"blue"}')`,
			[app, project, member.id],
		);
		const device = webAppsDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const saved = hydratePersistedBlueprint(context.blueprint);
		expect(saved.forms[form].name).toBe(title);
		const request = {
			app,
			module,
			form,
			run: testUuid("catalog-owner-run"),
			entry: testUuid("catalog-owner-entry"),
			blueprintDigest: await blueprintRevisionDigest(saved),
		};
		const opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const { projection, evidence } = opened;
		const store = createBlueprintDocStore();
		store.getState().load(saved);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(projection.cases),
				undefined,
				{
					appId: app,
					boundCases: [],
					openedEntryKey: request.entry,
					menuSelections: {},
					heldEntryValues: projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(projection.lookup),
				},
			);
			expect(await engine.setValueAtAsync("/data/decision", answer)).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [] },
				request.entry,
			);
			if (!ready)
				throw new Error("Preview did not prepare the form submission.");
			const result = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(result.kind, JSON.stringify(result)).toBe("survey");
			const { rows } = await pool.query(
				`SELECT case_id, case_type, owner_id, properties FROM cases
			 WHERE app_id=$1 AND project_id=$2 AND case_id=ANY($3::text[]) ORDER BY case_id`,
				[app, project, ["other-case", "owner-condition-case"]],
			);
			expect(rows).toEqual([
				{
					case_id: "other-case",
					case_type: "visit",
					owner_id: member.id,
					properties: { keep: "blue" },
				},
				{
					case_id: "owner-condition-case",
					case_type: "person",
					owner_id: owner,
					properties: { keep: "007", visits: "2" },
				},
			]);
		} finally {
			engine.dispose();
		}
	},
);

it.each(typeFormulaCases)(
	"runs an HQ type formula in signed Preview and keeps the received spelling ($fixture, result=$storedType)",
	{
		timeout: 15_000,
	},
	async ({
		fixture,
		answer,
		storedType,
		note,
		total,
		savedTotal,
		closed,
		linked,
		linkedCaseType = "household",
		explicitId,
		existingType,
		owner,
		answerLinkType,
		answerLinkId,
		seedExactLinkId,
		statusChoice,
		savedName = "Case from calculation",
		selected,
		rounds,
		repeatNote,
		firstRowIrrelevant,
		repeatNoteProperty = "source_note",
	}) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic computed type signed opening");
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${fixture}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane({ ...input, claims: "counts" });
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = "signed-hq-computed-type";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const form = source.formOrder[module][selected ? 1 : 0];
		const fieldName = selected ? "visit_name" : "selection";
		const question = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === fieldName,
		);
		if (!question)
			throw new Error(
				"The selected type question is missing from the imported form.",
			);
		const label = {
			parts: [
				{
					kind: "text" as const,
					text: "What kind of visit are you recording?",
				},
			],
		};
		const edited = mutationCommitVerdict(
			source,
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
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		if (existingType !== undefined) {
			await pool.query(
				`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
				VALUES ($1,$2,$3,$4,'Previous visit','open',$5,'{"older_value":"007"}')`,
				[app, project, explicitId, existingType, member.id],
			);
		}
		if (answerLinkType !== undefined) {
			await pool.query(
				`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
				VALUES ($1,$2,'case_one',$3,'Existing case','open',$4,'{}')`,
				[app, project, answerLinkType, member.id],
			);
			if (seedExactLinkId) {
				await pool.query(
					`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
					VALUES ($1,$2,$3,$4,'Case with spaces in its ID','open',$5,'{}')`,
					[app, project, answerLinkId, answerLinkType, member.id],
				);
			}
		}
		const device = androidDevice();
		const bound = selected && explicitId ? [explicitId] : [];
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const savedDoc = hydratePersistedBlueprint(context.blueprint);
		expect(savedDoc.fields[question]).toMatchObject({ label });
		const request = {
			app,
			module,
			form,
			run: testUuid("computed-type-run"),
			entry: testUuid("computed-type-entry"),
			...(selected && { bound }),
			blueprintDigest: await blueprintRevisionDigest(savedDoc),
		};
		const opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const { projection, evidence } = opened;
		const readCases = async () => {
			const { rows } = await pool.query(
				`SELECT case_id, case_type, case_name, properties->>'source_category' AS category,
				       properties->>'retype_note' AS note, properties->'visit_total' AS total,
				       closed_on IS NOT NULL AS closed
			FROM cases WHERE app_id=$1 AND project_id=$2 ORDER BY case_id`,
				[app, project],
			);
			return rows;
		};
		const before = (await readCases()).filter(
			(row) => row.case_type === "commcare-user",
		);
		expect(before).toMatchObject([
			{ case_type: "commcare-user", case_name: member.email, category: null },
		]);
		const restored = restoreOpeningCases(projection.cases);
		const boundCases = restored.rows
			.filter((row) => bound.includes(row.case_id))
			.map((row) => previewCaseChoiceOf(row));
		expect(boundCases).toHaveLength(bound.length);
		const store = createBlueprintDocStore();
		store.getState().load(savedDoc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, restored, undefined, {
				appId: app,
				boundCases,
				openedEntryKey: request.entry,
				menuSelections: {},
				heldEntryValues: projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(projection.lookup),
			});
			expect(await engine.setValueAtAsync(`/data/${fieldName}`, answer)).toBe(
				true,
			);
			if (total !== undefined)
				expect(await engine.setValueAtAsync("/data/total", String(total))).toBe(
					true,
				);
			if (statusChoice !== undefined)
				expect(
					await engine.setValueAtAsync("/data/status_choice", statusChoice),
				).toBe(true);
			if (rounds !== undefined) {
				expect(
					await engine.setValueAtAsync("/data/row_count", String(rounds)),
				).toBe(true);
				for (let row = 0; row < rounds; row++) {
					expect(
						await engine.setValueAtAsync(
							`/data/changes[${row}]/row_note`,
							`Round ${row + 1} completed`,
						),
					).toBe(true);
				}
			}
			if (answerLinkType !== undefined)
				expect(
					await engine.setValueAtAsync(
						"/data/existing_link",
						answerLinkId ?? "case_one",
					),
				).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: bound },
				request.entry,
			);
			if (!ready)
				throw new Error("Preview did not prepare the form submission.");
			const answers = ready.mutation.operationAnswers;
			// The engine's relevant repeat projection omits the hidden first row
			// while keeping positions in the original form instance.
			const operationAnswers =
				firstRowIrrelevant && answers
					? {
							...answers,
							repeats: answers.repeats.map((scope) => ({
								...scope,
								iterations: scope.iterations.slice(1),
								instancePositions: [1],
							})),
						}
					: answers;
			const result = await submitFormAction(
				{
					...ready.mutation,
					operationAnswers,
					formOpening: { run: request.run, module, evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			if (answerLinkId !== undefined && !seedExactLinkId) {
				expect(result).toMatchObject({
					kind: "submission-rejected",
					rejection: {
						kind: "target",
						reason: "not-found-or-out-of-scope",
						slot: "link:chosen_record",
					},
				});
				expect((await readCases()).map((row) => row.case_id)).toEqual(
					[...before.map((row) => row.case_id), "case_one"].sort(),
				);
				return;
			}
			if (result.kind !== "survey" && result.kind !== "followup")
				throw new Error(JSON.stringify(result));
			expect(result.kind).toBe(selected ? "followup" : "survey");
			const workerRows = result.caseDatabasePatch?.rows ?? [];
			expect(
				workerRows.filter(
					(row) => row.case_id !== "case_one" && row.case_id !== answerLinkId,
				),
			).toHaveLength(linked ? 2 : 1);
			const created = workerRows.find(
				(row) => row.case_name === savedName.trim(),
			);
			expect(created).toMatchObject({
				...(explicitId && { case_id: explicitId }),
				case_type: storedType.trim(),
				case_name: savedName.trim(),
				owner_id: owner ?? member.id,
				...(closed && { status: "closed" }),
			});
			const stored = await readCases();
			if (statusChoice !== undefined) {
				const result = await pool.query(
					"SELECT properties->>'status_choice' AS choice FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id=$3",
					[app, project, created?.case_id],
				);
				expect(result.rows).toEqual([{ choice: statusChoice }]);
			}
			expect(stored.filter((row) => row.case_type === "commcare-user")).toEqual(
				before,
			);
			expect(
				stored.filter(
					(row) =>
						row.case_type !== "commcare-user" &&
						row.case_id !== "case_one" &&
						row.case_id !== answerLinkId,
				),
			).toHaveLength(linked ? 2 : 1);
			expect(stored.find((row) => row.case_name === savedName)).toEqual({
				case_id: created?.case_id,
				case_type: storedType,
				case_name: savedName,
				category: selected ? null : `Category: ${answer}`,
				note: note ?? null,
				total: savedTotal ?? total ?? null,
				closed: closed ?? false,
			});
			if (linked) {
				const parent = workerRows.find(
					(row) => row.case_name === "Earlier household",
				);
				expect(parent).toMatchObject({ case_type: linkedCaseType });
				expect(
					stored.find((row) => row.case_id === parent?.case_id),
				).toMatchObject({
					case_type: linkedCaseType,
					case_name: "Earlier household",
				});
				const links = await pool.query(
					`SELECT idx.ancestor_id, idx.target_case_type, idx.relationship FROM case_indices AS idx
					JOIN cases AS source ON source.case_id = idx.case_id
					WHERE source.app_id=$1 AND source.project_id=$2 AND idx.case_id=$3
					AND idx.identifier='linked_parent' AND idx.depth=1`,
					[app, project, created?.case_id],
				);
				expect(links.rows).toEqual([
					{
						ancestor_id: parent?.case_id,
						target_case_type: "household",
						relationship: "child",
					},
				]);
			}
			if (existingType !== undefined) {
				const retained = await pool.query(
					"SELECT properties->>'older_value' AS older_value FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id=$3",
					[app, project, explicitId],
				);
				expect(retained.rows).toEqual([{ older_value: "007" }]);
			}
			if (repeatNote !== undefined) {
				const saved = await pool.query(
					"SELECT properties->>$4 AS note FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id=$3",
					[app, project, explicitId, repeatNoteProperty],
				);
				expect(saved.rows).toEqual([{ note: repeatNote }]);
			}
			if (answerLinkType !== undefined) {
				expect(stored.find((row) => row.case_id === "case_one")).toMatchObject({
					case_type: answerLinkType,
					case_name: "Existing case",
				});
				const edges = await pool.query(
					`SELECT idx.ancestor_id, idx.target_case_type, idx.relationship FROM case_indices AS idx
					JOIN cases AS source ON source.case_id = idx.case_id
					WHERE source.app_id=$1 AND source.project_id=$2 AND idx.case_id=$3
					AND idx.identifier='chosen_record' AND idx.depth=1`,
					[app, project, created?.case_id],
				);
				expect(edges.rows).toEqual([
					{
						ancestor_id: answerLinkId ?? "case_one",
						target_case_type: "test_case",
						relationship: "child",
					},
				]);
				const workerCase = caseDatabaseXPathInstance(
					result.caseDatabasePatch ?? null,
				)
					.root()
					.children("casedb")[0]
					?.children("case")
					.find(
						(node) =>
							node.attributes("case_id")[0]?.value() === created?.case_id,
					);
				expect(
					workerCase
						?.children("index")[0]
						?.children("chosen_record")[0]
						?.value(),
				).toBe("case_one");
			}
			const schema = await pool.query(
				"SELECT case_type FROM case_type_schemas WHERE app_id=$1 AND case_type=$2",
				[app, answer],
			);
			expect(schema.rows).toEqual([]);
		} finally {
			engine.dispose();
		}
	},
);

it.each(["household", "\t household  "])(
	"runs the imported mixed-writer form against the signed record (%j)",
	{
		timeout: 15_000,
	},
	(storedType) => runMixedWriterForm(storedType, "case-management"),
);

it.each(["case-property", "decimal-formula"] as const)(
	"casts the imported XForm starting value in signed Preview (%s)",
	{ timeout: 15_000 },
	(source) => runMixedWriterForm("household", source),
);

async function runMixedWriterForm(
	storedType: string,
	source: "case-management" | "case-property" | "decimal-formula",
) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic mixed writer signed opening");
	const input = JSON.parse(
		readFileSync(
			source === "case-management"
				? "proof/hq-reads/worker-choice-journeys/mixed-member-writes.json"
				: "proof/hq-reads/worker-choice-journeys/integer-starting-value-" +
						source +
						".json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({
		...input,
		...(source === "case-management" && {
			declaration: { runsOnlyOn: "web-apps", splitDatetime: false },
		}),
		claims: "counts",
	});
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const app = "signed-mixed-writer-opening";
	const doc = editDoc(reading.doc, (draft) => {
		draft.appId = app;
	});
	const module = doc.moduleOrder.find(
		(id) => doc.modules[id].name === "Households",
	);
	const form =
		module &&
		doc.formOrder[module].find((id) => doc.forms[id].name === "Followup Form");
	if (!module || !form)
		throw new Error("Expected the case management form in the HQ source");
	const members = doc.fieldOrder[form].find(
		(id) => doc.fields[id]?.id === "members",
	);
	if (!members)
		throw new Error("Expected the whole-number question in the HQ source");
	const label = "People in this household";
	const edited = mutationCommitVerdict(
		doc,
		[
			{
				kind: "updateField",
				uuid: members,
				targetKind: "int",
				patch: { label: { parts: [{ kind: "text", text: label }] } },
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(edited.nextDoc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
	VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	const caseId = "signed-household";
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
	VALUES ($1,$2,$3,$5,'Cedar','open',$4,'{"members":"007","village":"west"}')`,
		[app, project, caseId, member.id, storedType],
	);
	const device = webAppsDevice();
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw new Error(JSON.stringify(context));
	const savedDoc = hydratePersistedBlueprint(context.blueprint);
	const editedQuestion = savedDoc.fields[members];
	if (editedQuestion?.kind !== "int")
		throw new Error("The edited question lost its answer type");
	expect(editedQuestion.label).toEqual({
		parts: [{ kind: "text", text: label }],
	});
	const request = {
		app,
		module,
		form,
		run: testUuid("mixed-writer-run"),
		blueprintDigest: await blueprintRevisionDigest(savedDoc),
		bound: [caseId],
	};
	const caseValue = async () =>
		(
			await pool.query(
				"SELECT properties->>'members' AS members FROM cases WHERE app_id=$1 AND case_id=$2",
				[app, caseId],
			)
		).rows[0]?.members;
	const observations: ReadonlyArray<{
		sample: string;
		answer: string | null;
		submit?: true;
		update?: string;
	}> = [
		{ sample: "007", answer: "7", submit: true },
		{ sample: "007", answer: "7", submit: true, update: "8" },
		{ sample: "several", answer: source === "decimal-formula" ? "" : null },
		...(source === "case-management"
			? []
			: [
					{ sample: "7.0", answer: source === "decimal-formula" ? "7" : null },
					{
						sample: "-7.75",
						answer: source === "decimal-formula" ? "-7" : null,
					},
					{
						sample: "2147483648",
						answer: source === "decimal-formula" ? "2147483647" : null,
					},
				]),
	];
	for (const { sample, answer, submit, update } of observations) {
		await pool.query(
			"UPDATE cases SET properties=jsonb_set(properties, '{members}', to_jsonb($3::text)) WHERE app_id=$1 AND case_id=$2",
			[app, caseId, sample],
		);
		const entry = testUuid(`mixed-writer-entry-${sample}-${update}`);
		const opened = await readFormOpeningAction({ ...request, entry }, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const { projection, evidence } = opened;
		const rows = restoreOpeningCases(projection.cases);
		const row = rows.rows.find((one) => one.case_id === caseId);
		if (!row)
			throw new Error("The signed opening omitted the selected household");
		const store = createBlueprintDocStore();
		store.getState().load(savedDoc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, rows, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(row)],
				openedEntryKey: entry,
				menuSelections: {},
				heldEntryValues: projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(projection.lookup),
			});
			if (answer === null) {
				expect(engine.entryStore.getState().refusal).toMatchObject({
					kind: "setvalue",
					details: {
						path: "/data/members",
						value: sample,
						answerType: "int",
					},
				});
				expect(await caseValue()).toBe(sample);
				continue;
			}
			expect(engine.entryStore.getState()).toMatchObject({
				ready: true,
				refusal: undefined,
			});
			expect(String(engine.store.getState()[members]?.value ?? "")).toBe(
				answer,
			);
			if (!submit) {
				expect(await caseValue()).toBe(sample);
				continue;
			}
			if (update !== undefined)
				expect(await engine.setValueAtAsync("/data/members", update)).toBe(
					true,
				);
			const assembled = await engine.computeSubmissionMutationAsync(
				{ caseIds: [caseId] },
				entry,
			);
			if (!assembled)
				throw new Error("Expected the signed worker to prepare a submission");
			const saved = await submitFormAction(
				{
					...assembled.mutation,
					formOpening: { run: request.run, module, evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("followup");
			expect(await caseValue()).toBe(update ?? sample);
			const { rows: actual } = await pool.query(
				"select case_type from cases where app_id = $1 and project_id = $2 and case_id = $3",
				[app, project, caseId],
			);
			expect(actual).toEqual([{ case_type: storedType }]);
		} finally {
			engine.dispose();
		}
	}
}

it.each([
	["web-apps", "select1"],
	["web-apps", "select"],
	["android", "select1"],
	["android", "select"],
] as const)(
	"keeps a case-loaded choice separate from the case after a signed %s %s follow-up",
	async (platform, control) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic saved choices signed opening");
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/case-loaded-choice-${platform}-${control}-source.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const app = `signed-case-loaded-${platform}-${control}`;
		const original = editDoc(reading.doc, (draft) => {
			draft.appId = app;
		});
		const module = original.moduleOrder[0];
		const form = original.formOrder[module][0];
		const question = original.fieldOrder[form].find(
			(id) => original.fields[id]?.id === "status",
		);
		const note = original.fieldOrder[form].find(
			(id) => original.fields[id]?.id === "note",
		);
		if (!question || !note) throw new Error("Expected both questions from HQ.");
		const label = proseText("Record the visit for the linked case");
		const changed = mutationCommitVerdict(
			original,
			[
				{
					kind: "updateField",
					uuid: note,
					targetKind: "text",
					patch: { label },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!changed.ok) throw new Error(JSON.stringify(changed.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(changed.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		const caseId = "choice-starting-patient";
		const stage = control === "select1" ? "retired" : "current retired";
		const before = { stage, untouched: "original" };
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,$3,'patient','Retained patient','open',$4,$5)`,
			[app, project, caseId, member.id, before],
		);
		const properties = async () =>
			(
				await pool.query(
					"SELECT properties FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id=$3",
					[app, project, caseId],
				)
			).rows[0]?.properties;
		const device = platform === "android" ? androidDevice() : webAppsDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.fields[note]).toMatchObject({ label });
		const digest = await blueprintRevisionDigest(doc);
		const run = crypto.randomUUID();
		const entry = crypto.randomUUID();
		const opened = await readFormOpeningAction(
			{
				app,
				module,
				form,
				run,
				entry,
				blueprintDigest: digest,
				bound: [caseId],
			},
			device,
		);
		expect(opened).toMatchObject({
			kind: "opening",
			projection: { complete: true, primaryCaseIds: [caseId] },
			evidence: { signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
		});
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const { projection, evidence } = opened;
		const snapshot = restoreOpeningCases(projection.cases);
		const selected = snapshot.rows.find(({ case_id }) => case_id === caseId);
		if (!selected)
			throw new Error("Expected the selected case in the signed restore.");
		const documents = createBlueprintDocStore();
		documents.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(documents);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			const faults: unknown[] = [];
			engine.setFaultReporter((_, error) => faults.push(error));
			await engine.activateFormAsync(form, undefined, snapshot, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(selected)],
				openedEntryKey: entry,
				menuSelections: {},
				heldEntryValues: projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(projection.lookup),
			});
			expect(engine.entryStore.getState()).toMatchObject({
				ready: true,
				refusal: undefined,
			});
			expect(await properties()).toEqual(before);
			if (platform === "android") {
				expect(engine.store.getState()[question]?.value).toBe(stage);
				expect(await engine.setValueAtAsync("/data/status", "other")).toBe(
					true,
				);
				expect(engine.store.getState()[question]?.value).toBe("other");
			} else {
				expect(engine.choiceAnswerDiagnostic()).toBeUndefined();
			}
			const answer = "Reviewed from signed Preview";
			expect(await engine.setValueAtAsync("/data/note", answer)).toBe(true);
			const prepared = await engine.computeSubmissionMutationAsync(
				{ caseIds: [caseId] },
				entry,
			);
			if (faults.length) throw faults[0];
			if (!prepared)
				throw new Error("Expected the signed follow-up submission.");
			const saved = await submitFormAction(
				{ ...prepared.mutation, formOpening: { run, module, evidence } },
				app,
				digest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("followup");
			expect(await properties()).toEqual({ ...before, review_note: answer });
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
	20_000,
);

it("replays signed answers before saving mixed numeric calculations to the chosen case", async () => {
	const ageId = testUuid("arithmetic-age");
	const weightId = testUuid("arithmetic-weight");
	const wholeId = testUuid("arithmetic-whole");
	const decimalId = testUuid("arithmetic-decimal");
	const textId = testUuid("arithmetic-text");
	const rateId = testUuid("arithmetic-rate");
	const smallId = testUuid("arithmetic-small");
	const emptyId = testUuid("arithmetic-empty");
	const invalidId = testUuid("arithmetic-invalid");
	const hiddenCount = testUuid("arithmetic-hidden-count");
	const age = term(formField(ageId));
	const weight = term(formField(weightId));
	const whole = term(formField(wholeId));
	const decimal = term(formField(decimalId));
	const convertedAge: Expression = { kind: "call", fn: "number", args: [age] };
	const text = term(formField(textId));
	const converted: Expression = { kind: "call", fn: "number", args: [text] };
	const writes: CaseOperationWrite[] = [
		{ property: "head", value: arith("+", age, converted) },
		{ property: "implicit_sum", value: arith("+", age, text) },
		{ property: "backwards", value: arith("-", text, age) },
		{ property: "decimal_sum", value: arith("+", weight, text) },
		{
			property: "weighted",
			value: arith("*", arith("-", age, converted), weight),
		},
		{ property: "ratio", value: arith("div", age, weight) },
		// IntegerData loses the sign of zero, DecimalData keeps it.
		// A conversion of the numerator must not affect either denominator.
		{ property: "whole_zero", value: arith("div", age, whole) },
		{
			property: "converted_whole_zero",
			value: arith("div", convertedAge, whole),
		},
		{ property: "decimal_zero", value: arith("div", age, decimal) },
		{
			property: "converted_decimal_zero",
			value: arith("div", convertedAge, decimal),
		},
		{ property: "remainder", value: arith("mod", text, weight) },
		{ property: "adjustment", value: { kind: "negate", value: converted } },
		{ property: "unbounded", value: arith("div", text, arith("-", age, age)) },
		{
			property: "negative_infinity",
			value: arith("div", text, {
				kind: "negate",
				value: arith("-", age, age),
			}),
		},
		{
			property: "small",
			value: arith("*", text, term(formField(smallId))),
		},
		{
			property: "fee",
			value: arith("*", term(literal(3)), term(formField(rateId))),
		},
		{
			property: "invalid",
			value: arith("+", weight, term(formField(invalidId))),
		},
		{
			property: "missing",
			value: arith("+", weight, term(formField(emptyId))),
		},
		{
			property: "guarded",
			value: arith("+", weight, term(formField(emptyId))),
			condition: neq(formField(emptyId), literal("")),
		},
		// Reading a numeric Hidden Value makes Preview replay the worker's
		// answers against the signed opening before applying the case change.
		{
			property: "held_total",
			value: arith("+", text, {
				kind: "call",
				fn: "number",
				args: [term(formField(hiddenCount))],
			}),
		},
	];
	await checkSignedCaseArithmetic({
		writes,
		fields: [
			{ uuid: ageId, kind: "int", id: "age" },
			{ uuid: weightId, kind: "decimal", id: "weight" },
			{ uuid: wholeId, kind: "int", id: "whole" },
			{ uuid: decimalId, kind: "decimal", id: "fraction" },
			{ uuid: textId, kind: "text", id: "full_name" },
			{ uuid: rateId, kind: "text", id: "rate" },
			{ uuid: smallId, kind: "decimal", id: "factor" },
			{ uuid: emptyId, kind: "text", id: "optional_amount" },
			{ uuid: invalidId, kind: "text", id: "note" },
			{
				uuid: hiddenCount,
				kind: "hidden",
				id: "hidden_count",
				answerType: "int",
				calculate: arith("+", age, term(literal(2))),
			},
		],
		entered: {
			age: "12",
			weight: "2.5",
			whole: "-0",
			fraction: "-0",
			full_name: "3.5",
			rate: "0.07",
			factor: "1.0E-4",
			note: "Alice",
		},
		tamper: (answer) =>
			answer.fieldUuid === textId ? { ...answer, value: "7" } : answer,
		expected: {
			head: "15.5",
			implicit_sum: "15.5",
			backwards: "-8.5",
			weighted: "21.25",
			ratio: "4.8",
			whole_zero: "Infinity",
			converted_whole_zero: "Infinity",
			decimal_zero: "-Infinity",
			converted_decimal_zero: "-Infinity",
			remainder: "1",
			adjustment: "-3.5",
			unbounded: "Infinity",
			negative_infinity: "-Infinity",
			small: "3.5E-4",
			fee: "0.21000000000000002",
			decimal_sum: "6",
			held_total: "17.5",
			invalid: "",
			missing: "",
			guarded: "old",
		},
	});
});

it.each([
	["Web Apps", "with scaling", webAppsDevice(), "number", "1", 0.0001],
	["Android", "with scaling", androidDevice(), "string", "", 0.0001],
	["Web Apps", "without scaling", webAppsDevice(), "number", undefined, 0.0001],
	["Android", "without scaling", androidDevice(), "string", undefined, 0.0001],
	["Web Apps", "against '01'", webAppsDevice(), "number", undefined, "01"],
	["Android", "against '01'", androidDevice(), "string", undefined, "01"],
] as const)(
	"replays the %s read of a missing property before comparing a Hidden Value %s",
	async (_, _comparison, device, held, scaled, threshold) => {
		const selected =
			"instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]";
		const mixed = testUuid("arithmetic-mixed");
		// Web Apps runs the display condition first, caching a blank scaled
		// child. Android counts before that read. Both branches submit the
		// same text. Only the double equals 0.0001 or turns '01' into 1.
		const original = threshold === "01" ? "1" : "1.0E-4";
		const number = threshold === "01" ? "1" : "0.0001";
		const writes: CaseOperationWrite[] = [
			{ property: "original", value: term(formField(mixed)) },
			{
				property: "comparison",
				value: ifExpr(
					eq(formField(mixed), literal(threshold)),
					term(literal("A")),
					ifExpr(
						eq(formField(mixed), literal(2)),
						term(literal("B")),
						term(literal("C")),
					),
				),
			},
		];
		if (scaled !== undefined)
			writes.push({
				property: "scaled",
				value: arith(
					"*",
					{ kind: "call", fn: "number", args: [term(formField(mixed))] },
					term(literal(10000)),
				),
			});
		await checkSignedCaseArithmetic({
			device,
			before: { original: "old" },
			reads: ["scaled"],
			fields: [
				{
					uuid: mixed,
					kind: "hidden",
					id: "mixed",
					calculate: `if(count(${selected}[@status = 'open']/scaled) = 1, ${number}, '${original}')`,
				},
				{ kind: "text", id: "note" },
				{
					kind: "text",
					id: "reason",
					relevant: `count(${selected}[scaled = 'yes']) > 0`,
				},
			],
			writes,
			entered: { note: "Visited" },
			tamper: (answer) => {
				if (answer.fieldUuid !== mixed) return answer;
				expect(answer).toMatchObject({
					value: original,
					calculatedClass: held,
				});
				return {
					...answer,
					calculatedClass: held === "number" ? "string" : "number",
				};
			},
			expected: {
				original,
				comparison: held === "number" ? "A" : "C",
				...(scaled !== undefined && { scaled }),
			},
		});
	},
);

it.each([
	["", ""],
	["0", "0"],
	["2.5", "7.5"],
] as const)(
	"multiplies a generated amount by an optional Decimal (%s)",
	async (price, cost) => {
		const amount = testUuid("cost-amount");
		const quantity = testUuid("cost-quantity");
		const rate = testUuid("cost-price");
		const total = term({
			kind: "form-node",
			node: {
				kind: "form-case-effect",
				operation: amount,
				facet: { role: "property", name: "total" },
			},
			spelling: "absolute",
		});
		await checkSignedCaseArithmetic({
			fields: [
				{ uuid: quantity, kind: "text", id: "quantity" },
				{ uuid: rate, kind: "decimal", id: "price" },
			],
			entered: { quantity: "3", ...(price !== "" && { price }) },
			producer: {
				uuid: amount,
				id: "save_quantity",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{
						property: "total",
						value: {
							kind: "call",
							fn: "number",
							args: [term(formField(quantity))],
						},
					},
				],
			},
			writes: [
				{ property: "cost", value: arith("*", total, term(formField(rate))) },
			],
			expected: { total: "3", cost },
		});
	},
);

it.each([
	["1", "ID-1", "yes"],
	["3000000000", "ID-3.0E9", "no"],
	["0.0001", "ID-1.0E-4", "no"],
] as const)(
	"replays a Hidden Value copying a generated update of %s before formatting and comparing it",
	async (entered, label, matched) => {
		const amount = testUuid("generated-amount");
		const copy = testUuid("copied-update");
		const producer = testUuid("make-case");
		const decimal = entered === "0.0001";
		const submitted = decimal ? "1.0E-4" : entered;
		await checkSignedCaseArithmetic({
			...(decimal && {
				otherCase: {
					existingId: submitted,
					alternateIds: [entered],
					expectedName: "Other",
				},
				links: [
					{
						identifier: "parent",
						relationship: "child",
						targetType: "patient",
						keepTargetId: true,
						target: {
							kind: "expression",
							expr: ifExpr(
								eq(formField(amount), literal(entered)),
								term(formField(copy)),
								term(literal("other")),
							),
						},
					},
				],
			}),
			producer: {
				uuid: producer,
				id: "make_case",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "make_case"],
				},
				writes: [
					{
						property: "total",
						value: {
							kind: "call",
							fn: "number",
							args: [term(formField(amount))],
						},
					},
				],
			},
			fields: [
				{ uuid: amount, kind: "text", id: "amount" },
				{
					uuid: copy,
					kind: "hidden",
					id: "copy",
					calculate: term({
						kind: "form-node",
						node: {
							kind: "form-case-effect",
							operation: producer,
							facet: { role: "property", name: "total" },
						},
						spelling: "absolute",
					}),
				},
			],
			writes: [
				{
					property: "label",
					value: concat(term(literal("ID-")), term(formField(copy))),
				},
				{
					property: "matched",
					value: ifExpr(
						eq(formField(copy), literal("01")),
						term(literal("yes")),
						term(literal("no")),
					),
				},
			],
			entered: { amount: entered },
			tamper: (answer) => {
				if (answer.fieldUuid !== copy) return answer;
				expect(answer).toMatchObject({
					value: submitted,
					calculatedClass: "number",
				});
				return { ...answer, calculatedClass: "string" };
			},
			expected: { total: submitted, label, matched },
		});
		if (decimal) {
			const links = await h
				.pool()
				.query(
					`SELECT ancestor_id FROM case_indices WHERE case_id='selected' AND identifier='parent'`,
				);
			expect(links.rows).toEqual([{ ancestor_id: submitted }]);
		}
	},
);

it.each(["name", "ID"] as const)(
	"replays a Hidden Value copying a raw case %s before formatting and comparing it",
	async (facet) => {
		const amount = testUuid("raw-case-amount");
		const total = testUuid("raw-case-total");
		const other = testUuid("raw-case-change");
		const copy = testUuid("raw-case-copy");
		// The case leaf and its copy submit the digits. Only the number formats
		// in scientific notation and compares equal to the zero-padded spelling.
		const digits = "3000000000";
		const generatedTotal = term({
			kind: "form-node",
			node: {
				kind: "form-case-effect",
				operation: total,
				facet: { role: "property", name: "total" },
			},
			spelling: "absolute",
		});
		const operation: CaseOperation =
			facet === "name"
				? {
						uuid: other,
						id: "make_case",
						action: "create",
						caseType: "patient",
						target: { kind: "new" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "make_case"],
							createScalars: { rawName: true },
						},
						name: generatedTotal,
					}
				: {
						uuid: other,
						id: "update_case",
						action: "update",
						caseType: "patient",
						target: { kind: "expression", expr: generatedTotal },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "update_case"],
							keepTargetId: true,
						},
						rename: term(literal("Visited")),
					};
		await checkSignedCaseArithmetic({
			producer: {
				uuid: total,
				id: "save_total",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "save_total"],
				},
				writes: [
					{
						property: "total",
						value: {
							kind: "call",
							fn: "number",
							args: [term(formField(amount))],
						},
					},
				],
			},
			otherCase: {
				operation,
				...(facet === "ID" && { existingId: digits }),
				expectedName: facet === "name" ? digits : "Visited",
			},
			fields: [
				{ uuid: amount, kind: "text", id: "amount" },
				{
					uuid: copy,
					kind: "hidden",
					id: "copy",
					calculate: term({
						kind: "form-node",
						node: {
							kind: "form-case-effect",
							operation: other,
							facet: { role: facet === "name" ? "case-name" : "case-id" },
						},
						spelling: "absolute",
					}),
				},
			],
			writes: [
				{
					property: "label",
					value: concat(term(literal("ID-")), term(formField(copy))),
				},
				{
					property: "matched",
					value: ifExpr(
						eq(formField(copy), literal("03000000000")),
						term(literal("yes")),
						term(literal("no")),
					),
				},
			],
			entered: { amount: digits },
			tamper: (answer) => {
				if (answer.fieldUuid !== copy) return answer;
				expect(answer).toMatchObject({
					value: digits,
					calculatedClass: "number",
				});
				return { ...answer, calculatedClass: "string" };
			},
			expected: { total: digits, label: "ID-3.0E9", matched: "yes" },
		});
	},
);

it.each([
	["typed", "3000000000", "3000000000", "3000000000"],
	["direct", "3000000000", "3000000000", "3.0E9"],
	["typed", "317", "0317", "0317"],
	["typed link only", "317", "0317", "0317"],
	["text", "317", "317", "317"],
	["direct", "317", "317", "317"],
	["ambiguous target", "317", "317", undefined],
	["ambiguous link", "317", "317", undefined],
] as const)(
	"resolves a generated case ID for a target and parent link (%s, %s against %s)",
	async (mode, digits, existingId, formatted) => {
		const selection = testUuid("link-selection");
		const total = testUuid("link-total");
		const generatedTotal = term({
			kind: "form-node",
			node: {
				kind: "form-case-effect",
				operation: total,
				facet: { role: "property", name: "total" },
			},
			spelling: "absolute",
		});
		const parent = term({
			kind: "form-node",
			node: {
				kind: "form-case-effect",
				operation: arithmeticSave,
				facet: { role: "link", name: "parent" },
			},
			spelling: "absolute",
		});
		const lookup: Expression =
			mode === "text"
				? { kind: "call", fn: "string", args: [generatedTotal] }
				: generatedTotal;
		const renameParent: CaseOperation = {
			uuid: testUuid("rename-parent"),
			id: "rename_parent",
			action: "update",
			caseType: "patient",
			target: { kind: "expression", expr: lookup },
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "rename_parent"],
				...((mode === "direct" || mode === "ambiguous link") && {
					keepTargetId: true as const,
				}),
			},
			rename: term(literal("Visited")),
		};
		// A typed lookup returns the matched ID as text. A direct calculation
		// keeps the number and submits its exact digits. With both 317 and 0317
		// restored, prepare a valid submission for 3170 before trying 317.
		const controlId = formatted === undefined ? "3170" : undefined;
		await checkSignedCaseArithmetic({
			fields: [{ uuid: selection, kind: "text", id: "selection" }],
			entered: { selection: controlId ?? digits },
			producer: {
				uuid: total,
				id: "save_total",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "save_total"],
				},
				writes: [
					{
						property: "total",
						value: {
							kind: "call",
							fn: "number",
							args: [term(formField(selection))],
						},
					},
				],
			},
			otherCase: {
				existingId,
				// Core trims the type on restore. The ID keeps its spelling.
				...((mode === "text" || mode === "typed link only") && {
					storedType: "  patient  ",
				}),
				alternateIds: [
					...(existingId === "317" ? ["0317"] : []),
					...(controlId ? [controlId] : []),
				],
				expectedName: mode === "typed link only" ? "Other" : "Visited",
				operation: mode === "typed link only" ? undefined : renameParent,
			},
			links: [
				{
					identifier: "parent",
					relationship: "child",
					targetType: "patient",
					target: { kind: "expression", expr: lookup },
					...((mode === "direct" || mode === "ambiguous target") && {
						keepTargetId: true as const,
					}),
				},
			],
			writes:
				formatted === undefined
					? [{ property: "note", value: term(literal("Visited")) }]
					: [
							{
								property: "parent_label",
								value: { kind: "call", fn: "string", args: [parent] },
							},
						],
			expected:
				formatted === undefined
					? {
							rejectedSlot: mode === "ambiguous target" ? "target" : "link: 0",
							fieldId: "selection",
							fieldUuid: selection,
							ambiguousValue: digits,
						}
					: { total: digits, parent_label: formatted },
		});
		const saved = await h.pool().query(
			`SELECT ancestor_id, target_case_type, relationship FROM case_indices
			 WHERE case_id='selected' AND identifier='parent'`,
		);
		if (formatted === undefined) expect(saved.rows).toEqual([]);
		else
			expect(saved.rows).toEqual([
				{
					ancestor_id: existingId,
					target_case_type: "patient",
					relationship: "child",
				},
			]);
	},
);

const arithmeticSave = testUuid("arithmetic-save");

it("preserves a repeated case ID through a Hidden Value, id-of and a parent link", async () => {
	const size = testUuid("row-count");
	const repeat = testUuid("row-repeat");
	const amount = testUuid("row-amount");
	const total = testUuid("row-total");
	const create = testUuid("row-create");
	const copy = testUuid("row-copy");
	const digits = "3000000000";
	const generatedTotal = term({
		kind: "form-node",
		node: {
			kind: "form-case-effect",
			operation: total,
			facet: { role: "property", name: "total" },
		},
		spelling: "absolute",
	});
	const parent = term({
		kind: "form-node",
		node: {
			kind: "form-case-effect",
			operation: arithmeticSave,
			facet: { role: "link", name: "parent" },
		},
		spelling: "absolute",
	});
	// A repeat calculates the ID in the row. Core keeps the number when
	// other nodes read it, but the new case and its link submit the digits.
	await checkSignedCaseArithmetic({
		fields: [
			{ kind: "int", id: "size", uuid: size },
			{
				kind: "repeat",
				id: "rows",
				uuid: repeat,
				repeat_mode: "count_bound",
				repeat_count: term(formField(size)),
				children: [
					{ kind: "text", id: "amount", uuid: amount },
					{
						kind: "hidden",
						id: "copy",
						uuid: copy,
						calculate: term({
							kind: "form-node",
							node: {
								kind: "form-case-effect",
								operation: create,
								facet: { role: "case-id" },
							},
							spelling: "relative",
						}),
					},
				],
			},
		],
		entered: { size: "1", "rows[0]/amount": digits },
		producer: {
			uuid: total,
			id: "save_total",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			forEach: { repeat },
			writes: [
				{
					property: "total",
					value: {
						kind: "call",
						fn: "number",
						args: [term(formField(amount))],
					},
				},
			],
		},
		otherCase: {
			operation: {
				uuid: create,
				id: "make_parent",
				action: "create",
				caseType: "patient",
				target: { kind: "new", expr: generatedTotal },
				forEach: { repeat },
				name: term(literal("Parent")),
			},
			expectedId: digits,
			expectedName: "Parent",
		},
		links: [
			{
				identifier: "parent",
				relationship: "child",
				targetType: "patient",
				target: { kind: "op", opUuid: create },
			},
		],
		writes: [
			{
				property: "label",
				value: concat(term(literal("ID-")), term(formField(copy))),
			},
			{
				property: "matched",
				value: ifExpr(
					eq(formField(copy), literal("03000000000")),
					term(literal("yes")),
					term(literal("no")),
				),
			},
			{
				property: "created_label",
				value: concat(term(literal("ID-")), idOf(create)),
			},
			{
				property: "parent_label",
				value: { kind: "call", fn: "string", args: [parent] },
			},
		],
		tamper: (answer) => {
			if (answer.fieldUuid !== copy) return answer;
			expect(answer).toMatchObject({
				value: digits,
				calculatedClass: "number",
			});
			return { ...answer, calculatedClass: "string" };
		},
		expected: {
			total: digits,
			label: "ID-3.0E9",
			matched: "yes",
			created_label: "ID-3.0E9",
			parent_label: "3.0E9",
		},
	});
	const saved = await h.pool().query(
		`SELECT ancestor_id FROM case_indices
		 WHERE case_id='selected' AND identifier='parent'`,
	);
	expect(saved.rows).toEqual([{ ancestor_id: digits }]);
});

it.each([
	["boolean", "2", "1", "same", 1],
	["number", "2", "1", "different", 1],
	["boolean", "0", "1", "different", 1],
	["boolean", "0", "0", "same", 1],
	["boolean", "2", "0", "different", 1],
	["boolean", "2", "1", "same", "1"],
	["string", "2", "1", "different", "1"],
] as const)(
	"compares a signed %s Hidden Value with a generated case number of %s before and after copying %s (%s beside %j)",
	async (held, amount, spelling, comparison, alternative) => {
		const source = testUuid("amount-source");
		const flag = testUuid("amount-flag");
		const mixed = testUuid("amount-mixed");
		const save = testUuid("save-amount");
		const generated = (name: string) =>
			term({
				kind: "form-node",
				node: {
					kind: "form-case-effect",
					operation: save,
					facet: { role: "property", name },
				},
				spelling: "absolute",
			});
		const hidden = term(formField(mixed));
		const number = generated("amount");
		const copy = generated("flag_copy");
		const secondCopy = generated("second_copy");
		const label = (value: Expression): Expression => ({
			kind: "concat",
			parts: [term(literal("flag=")), value],
		});
		const flagLabel = `flag=${held === "boolean" ? String(spelling === "1") : spelling}`;
		const compare = (left: Expression, right: Expression) =>
			ifExpr(
				eq(left, right),
				term(literal("same")),
				term(literal("different")),
			);
		// Core compares true() with the truth of 2 even though both true()
		// and numeric 1 submit "1". A copied false() takes the fallback in
		// cond() even though the submitted "0" would be truthy as text.
		await checkSignedCaseArithmetic({
			fields: [
				{ uuid: source, kind: "text", id: "source" },
				{ uuid: flag, kind: "text", id: "flag" },
				{
					uuid: mixed,
					kind: "hidden",
					id: "mixed",
					calculate: ifExpr(
						neq(formField(flag), literal("boolean")),
						term(literal(alternative)),
						spelling === "1" ? matchAll() : matchNone(),
					),
				},
			],
			producer: {
				uuid: save,
				id: "save_amount",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{
						property: "amount",
						value: {
							kind: "call",
							fn: "number",
							args: [term(formField(source))],
						},
					},
					{ property: "flag_copy", value: hidden },
					{ property: "second_copy", value: copy },
				],
			},
			writes: [
				{ property: "comparison", value: compare(number, hidden) },
				{ property: "copied", value: compare(number, copy) },
				{ property: "copied_twice", value: compare(number, secondCopy) },
				{ property: "matches_original", value: compare(copy, hidden) },
				{ property: "label", value: label(hidden) },
				{ property: "copied_label", value: label(secondCopy) },
				{
					property: "compared_blank",
					value: compare(secondCopy, term(literal(null))),
				},
				{
					property: "compared_empty",
					value: compare(term(literal("")), secondCopy),
				},
				{
					property: "truth",
					value: {
						kind: "call",
						fn: "cond",
						args: [secondCopy, term(literal("yes")), term(literal("no"))],
					},
				},
			],
			entered: { source: amount, flag: held },
			tamper: (answer) => {
				if (answer.fieldUuid !== mixed) return answer;
				expect(answer).toMatchObject({
					value: spelling,
					calculatedClass: held,
				});
				return {
					...answer,
					calculatedClass: held === "boolean" ? "number" : "boolean",
				};
			},
			expected: {
				amount,
				flag_copy: spelling,
				second_copy: spelling,
				comparison,
				copied: comparison,
				copied_twice: comparison,
				matches_original: "same",
				label: flagLabel,
				copied_label: flagLabel,
				compared_blank: spelling === "0" ? "same" : "different",
				compared_empty: spelling === "0" ? "same" : "different",
				truth: spelling === "1" ? "yes" : "no",
			},
		});
	},
);

it.each([
	["blue", "direct save"],
	["01", "direct save"],
	["01", "filter only"],
] as const)(
	"counts generated case updates with each repeat row's Hidden Value class (1 and %s, %s)",
	async (text, mode) => {
		const size = testUuid("visit-count");
		const repeat = testUuid("visit-rows");
		const flag = testUuid("visit-flag");
		const hidden = testUuid("visit-hidden");
		const save = testUuid("save-label");
		const direct = mode === "direct save";
		const candidate = term({ ...formField(hidden), spelling: "relative" });
		const current = term({ ...formField(hidden), spelling: "current" });
		const labels = (where: Expression) =>
			count(
				term({
					kind: "form-node",
					node: {
						kind: "form-case-effect",
						operation: save,
						facet: { role: "property", name: "label" },
					},
					spelling: "absolute",
					filters: [{ step: { kind: "field", uuid: repeat }, where: [where] }],
				}),
			);
		const numericRow = eq(formField(flag), literal("number"));
		// Both rows update the selected case. Keep each row's count separately
		// so the second update cannot hide a wrong count in the first.
		const writes: CaseOperationWrite[] = [
			{
				property: "from_number",
				value: labels(eq(candidate, literal("1"))),
				condition: numericRow,
			},
			{
				property: "from_text",
				value: labels(eq(candidate, literal("1"))),
				condition: eq(formField(flag), literal("text")),
			},
			{ property: "padded", value: labels(eq(candidate, literal("01"))) },
		];
		if (direct)
			writes.push(
				{ property: "matching_origin", value: labels(eq(candidate, current)) },
				{ property: "origin_is_one", value: labels(eq(current, literal("1"))) },
			);
		await checkSignedCaseArithmetic({
			producer: {
				uuid: save,
				id: "save_label",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				forEach: { repeat },
				writes: [
					{ property: "label", value: term(formField(direct ? hidden : flag)) },
				],
			},
			fields: [
				{ kind: "int", id: "size", uuid: size },
				{
					kind: "repeat",
					id: "rows",
					uuid: repeat,
					repeat_mode: "count_bound",
					repeat_count: term(formField(size)),
					children: [
						{ kind: "text", id: "flag", uuid: flag },
						{
							kind: "hidden",
							id: "mixed",
							uuid: hidden,
							calculate: ifExpr(
								numericRow,
								term(literal(1)),
								term(literal(text)),
							),
						},
					],
				},
			],
			writes,
			entered: { size: "2", "rows[0]/flag": "number", "rows[1]/flag": "text" },
			tamper: (answer) =>
				answer.fieldUuid === size ? { ...answer, value: "1" } : answer,
			expected: {
				label: direct ? text : "text",
				from_number: "1",
				from_text: "1",
				padded: text === "01" ? "2" : "1",
				...(direct && {
					matching_origin: text === "01" ? "2" : "1",
					origin_is_one: "0",
				}),
			},
		});
	},
);

it.each([
	["", "blank"],
	["2", "two"],
	["3", "other"],
] as const)(
	"uses the Whole Number answer %j to choose the %s switch result",
	async (answer, expected) => {
		const countId = testUuid("switch-count");
		await checkSignedCaseArithmetic({
			fields: [{ uuid: countId, kind: "int", id: "count" }],
			writes: [
				{
					property: "result",
					value: switchExpr(
						term(formField(countId)),
						[
							switchCase(literal(null), term(literal("blank"))),
							switchCase(literal(2), term(literal("two"))),
						],
						term(literal("other")),
					),
				},
			],
			entered: answer === "" ? {} : { count: answer },
			expected: { result: expected },
		});
	},
);

it.each([
	["date", dateCoerce(term(literal("1970-01-08"))), "1970-01-08", "7"],
	["boolean", matchNone(), "0", "0"],
] as const)(
	"replays a Hidden Value holding a %s before saving both its text and its number",
	async (held, alternative, original, converted) => {
		const flag = testUuid("mixed-flag");
		const mixed = testUuid("mixed-value");
		// A fixed date keeps the day count independent of the test clock.
		// In UTC, Core counts 8 January 1970 as seven days after the epoch.
		await checkSignedCaseArithmetic({
			fields: [
				{ uuid: flag, kind: "text", id: "flag" },
				{
					uuid: mixed,
					kind: "hidden",
					id: "mixed",
					calculate: ifExpr(
						eq(formField(flag), literal("yes")),
						term(literal(1)),
						alternative,
					),
				},
			],
			writes: [
				{ property: "original", value: term(formField(mixed)) },
				{
					property: "converted",
					value: { kind: "call", fn: "number", args: [term(formField(mixed))] },
				},
			],
			entered: { flag: "no" },
			tamper: (answer) => {
				if (answer.fieldUuid !== mixed) return answer;
				expect(answer).toMatchObject({
					value: original,
					calculatedClass: held,
				});
				return { ...answer, calculatedClass: "number" };
			},
			expected: { original, converted },
		});
	},
);

async function checkSignedCaseArithmetic({
	fields,
	producer,
	otherCase,
	links,
	writes,
	reads = [],
	device = webAppsDevice(),
	before = Object.fromEntries(writes.map(({ property }) => [property, "old"])),
	entered,
	tamper,
	expected,
}: {
	fields: FieldSpec[];
	producer?: CaseOperation;
	otherCase?: {
		operation?: CaseOperation;
		existingId?: string;
		alternateIds?: string[];
		storedType?: string;
		expectedId?: string;
		expectedName: string;
	};
	links?: CaseOperation["links"];
	writes: CaseOperationWrite[];
	reads?: string[];
	device?: PreviewDevice;
	before?: Record<string, string>;
	entered: Record<string, string>;
	tamper?: (answer: SubmissionAnswerEntry) => SubmissionAnswerEntry;
	expected:
		| Record<string, string>
		| {
				rejectedSlot: "target" | "link: 0";
				fieldId: string;
				fieldUuid: string;
				ambiguousValue: string;
		  };
}) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic case arithmetic opening");
	const app = "signed-case-arithmetic";
	const form = testUuid("arithmetic-visit");
	const properties = new Set([
		...(producer?.writes ?? []).map(({ property }) => property),
		...writes.map(({ property }) => property),
		...reads,
	]);
	const source = buildDoc(
		{
			appId: app,
			caseTypes: [
				{
					name: "patient",
					properties: [...properties].map((property) => ({
						name: property,
						label: property,
						data_type: "text" as const,
					})),
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: form,
							name: "Visit",
							type: "followup",
							fields,
						},
					],
				},
			],
		},
		(draft) => {
			draft.forms[form].caseOperations = [
				...(producer ? [producer] : []),
				...(otherCase?.operation ? [otherCase.operation] : []),
				{
					uuid: arithmeticSave,
					id: "save_results",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					...(producer?.forEach && { forEach: producer.forEach }),
					...(links && { links }),
					writes,
				},
			];
		},
	);
	expect(runValidation(source, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	if (
		links?.some(
			({ target, keepTargetId }) =>
				target?.kind === "expression" && !keepTargetId,
		)
	)
		expect(formNeedsOpeningEvidence(source, form)).toBe(true);
	await h.seedAppWithBlueprint(source, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	const neighbor = { [writes[0].property]: "unchanged" };
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'selected','patient','Selected','open',$3,$4),
		        ($1,$2,'unrelated','patient','Unrelated','open',$3,$5)`,
		[app, project, member.id, before, neighbor],
	);
	const existing = otherCase?.existingId;
	const existingIds = [...(otherCase?.alternateIds ?? []), existing]
		.filter((id) => id !== undefined)
		.sort();
	const restoredOthers = existingIds.map((case_id) => ({
		case_id,
		case_name: "Other",
		properties: {},
	}));
	if (existingIds.length)
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			 SELECT $1,$2,id,$5,'Other','open',$4,'{}' FROM unnest($3::text[]) AS id`,
			[
				app,
				project,
				existingIds,
				member.id,
				otherCase?.storedType ?? "patient",
			],
		);
	const savedCases = async () =>
		(
			await pool.query(
				`SELECT case_id, case_name, properties FROM cases
				 WHERE app_id=$1 AND project_id=$2 AND btrim(case_type)='patient' ORDER BY case_id`,
				[app, project],
			)
		).rows;
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		device,
		loadBlueprint: true,
		required: "edit",
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw new Error(JSON.stringify(context));
	const doc = hydratePersistedBlueprint(context.blueprint);
	const [module] = doc.moduleOrder;
	const blueprintDigest = await blueprintRevisionDigest(doc);
	const run = v7();
	const entry = v7();
	const opened = await readFormOpeningAction(
		{ app, module, form, run, entry, blueprintDigest, bound: ["selected"] },
		device,
	);
	if (opened.kind !== "opening" || !opened.projection.complete)
		throw new Error(JSON.stringify(opened));
	const snapshot = restoreOpeningCases(opened.projection.cases);
	const selected = snapshot.rows.find(({ case_id }) => case_id === "selected");
	if (!selected)
		throw new Error("The selected case is missing from the restore.");
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	const engine = new EngineController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	try {
		engine.setDocStore(store);
		engine.setPreviewDevice(device);
		engine.setPreviewIdentity(context.identity);
		await engine.activateFormAsync(form, undefined, snapshot, undefined, {
			appId: app,
			boundCases: [previewCaseChoiceOf(selected)],
			openedEntryKey: entry,
			openingCheckpoint: opened.projection.openingCheckpoint,
			openingIdentity: opened.projection.workerIdentity,
			menuSelections: {},
			heldEntryValues: opened.projection.resolvedEntries,
			openingLookup: restoreOpeningLookup(opened.projection.lookup),
		});
		for (const [id, value] of Object.entries(entered)) {
			expect(await engine.setValueAtAsync(`/data/${id}`, value)).toBe(true);
		}
		const checked = await engine.validateAllAsync();
		expect(checked.kind).toBe("valid");
		const ready = await engine.computeSubmissionMutationAsync(
			{ caseIds: ["selected"] },
			entry,
			checked,
		);
		if (!ready?.mutation.operationAnswers)
			throw new Error("Expected the answers for the case change.");
		const answers = ready.mutation.operationAnswers;
		const submit = async (operationAnswers: typeof answers) => {
			const packed = await packSubmissionWorkerHistory({
				...ready.mutation,
				formOpening: { module, run, evidence: opened.evidence },
				operationAnswers,
			});
			return submitFormAction(
				packed.mutation,
				app,
				blueprintDigest,
				"UTC",
				undefined,
				undefined,
				device,
				undefined,
				run,
				undefined,
				undefined,
				packed.historyData,
			);
		};
		const expectUnchanged = async () => {
			expect(await savedCases()).toEqual([
				...restoredOthers,
				{ case_id: "selected", case_name: "Selected", properties: before },
				{ case_id: "unrelated", case_name: "Unrelated", properties: neighbor },
			]);
		};
		if (tamper) {
			expect(answers.workerHistory).toBeDefined();
			const changed = {
				...answers,
				root: answers.root.map(tamper),
				repeats: answers.repeats.map((scope) => ({
					...scope,
					iterations: scope.iterations.map((row) => row.map(tamper)),
				})),
			};
			expect(await submit(changed)).toEqual({
				kind: "error",
				message:
					"This form’s earlier answers or calculated values no longer match. You can reopen the form and try again.",
			});
			await expectUnchanged();
		} else {
			expect(answers.workerHistory).toBeUndefined();
		}
		if ("rejectedSlot" in expected) {
			const { fieldId, fieldUuid, ambiguousValue } = expected;
			expect(answers.root).toContainEqual(
				expect.objectContaining({ fieldUuid, value: entered[fieldId] }),
			);
			// The engine stops on the ambiguous lookup. Check the server guard
			// independently by changing just that answer in the valid request.
			expect(
				await engine.setValueAtAsync(`/data/${fieldId}`, ambiguousValue),
			).toBe(false);
			const result = await submit({
				...answers,
				root: answers.root.map((answer) =>
					answer.fieldUuid === fieldUuid
						? { ...answer, value: ambiguousValue }
						: answer,
				),
			});
			expect(result, JSON.stringify(result)).toMatchObject({
				kind: "submission-rejected",
				rejection: {
					kind: "expression",
					reason: "several-values",
					slot: expected.rejectedSlot,
				},
			});
			await expectUnchanged();
			const receipts = await pool.query(
				"SELECT 1 FROM form_submission_intents WHERE app_id=$1 AND entry_key=$2",
				[app, entry],
			);
			expect(receipts.rows).toEqual([]);
			return;
		}
		const result = await submit(answers);
		if (result.kind !== "followup") throw new Error(JSON.stringify(result));
		expect(
			result.caseDatabasePatch?.rows.find((row) => row.case_id === "selected")
				?.properties,
		).toEqual(expected);
		expect(await savedCases()).toEqual([
			...restoredOthers.filter((row) => row.case_id !== existing),
			...(otherCase
				? [
						{
							case_id:
								existing ??
								otherCase.expectedId ??
								(otherCase.operation &&
									opened.projection.caseCreateIds?.[otherCase.operation.uuid]),
							case_name: otherCase.expectedName,
							properties: {},
						},
					]
				: []),
			{ case_id: "selected", case_name: "Selected", properties: expected },
			{ case_id: "unrelated", case_name: "Unrelated", properties: neighbor },
		]);
	} finally {
		engine.dispose();
		await engine.awaitSettled();
	}
}

const EARLIER_PREVIEW =
	"This form was opened in an earlier version of Preview, so we couldn't check its calculated values. You can refresh the page and open the form again to submit it.";

it.each([
	"static",
	"default",
	"blank",
	"available-cases",
	"cases",
	"random",
] as const)(
	"accepts a signed numeric Hidden Value only through its recorded worker history with %s",
	async (mode) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic worker history rollout secret");
		const form = testUuid("rollout-survey");
		const field = testUuid("rollout-score");
		const module = testUuid("rollout-module");
		const app = "worker-history-rollout";
		const question = testUuid("rollout-case-choice");
		const hasCaseChoice = mode === "available-cases" || mode === "cases";
		const volatile = mode === "random";
		const score = volatile ? "0.25" : mode === "blank" ? "" : "7";
		const doc = buildDoc(
			{
				appId: app,
				caseTypes: [
					{
						name: "patient",
						properties: [
							{
								name: "score",
								label: "Score",
								data_type: volatile ? "decimal" : "int",
							},
						],
					},
				],
				modules: [
					{
						uuid: module,
						name: "Visits",
						forms: [
							{
								uuid: form,
								name: "Score a visit",
								type: "survey",
								fields: [
									{
										uuid: field,
										kind: "hidden",
										id: "score",
										...(volatile
											? {
													calculate: {
														kind: "call" as const,
														fn: "random" as const,
														args: [],
													},
												}
											: mode === "default"
												? { default_value: term(literal(7)) }
												: mode === "blank"
													? {}
													: { calculate: term(literal(7)) }),
									},
									...(hasCaseChoice
										? [
												f({
													uuid: question,
													id: "case_choice",
													kind: "single_select",
													label: "Patient",
													optionsSource:
														mode === "cases"
															? {
																	kind: "cases",
																	caseType: "patient",
																	labelProperty: "case_name",
																}
															: { kind: "available-cases" },
												}),
											]
										: []),
								],
							},
						],
					},
				],
			},
			(draft) => {
				draft.forms[form].caseOperations = [
					{
						uuid: testUuid("rollout-create"),
						id: "score_visit",
						action: "create",
						caseType: "patient",
						target: { kind: "new" },
						name: term(literal("Visit")),
						writes: [{ property: "score", value: term(formField(field)) }],
					},
				];
			},
		);
		await h.seedProjectMember(member.id, project, "owner");
		await h.pool().query(
			`INSERT INTO auth_session (id, "userId", token, "createdAt", "updatedAt", "expiresAt")
		VALUES ($1, $2, $1, now(), now(), now() + interval '1 day')`,
			[member.session, member.id],
		);
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		await h.pool().query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'unrelated-worker-case','patient','Unrelated','open',$3,'{}')`,
			[app, project, member.id],
		);
		const device = webAppsDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			device,
			loadBlueprint: true,
			required: "edit",
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error("Expected the committed visit.");
		const blueprintDigest = await blueprintRevisionDigest(
			hydratePersistedBlueprint(context.blueprint),
		);
		const run = v7();
		const currentEntryKey = v7();
		const current = await readFormOpeningAction(
			{ app, module, form, blueprintDigest, run, entry: currentEntryKey },
			device,
		);
		if (current.kind !== "opening")
			throw new Error(`Expected the entry to open, got ${current.kind}.`);
		expect(current.projection.workerIdentity).toMatchObject({
			ownerId: member.id,
		});
		if (!hasCaseChoice) expect(current.projection.cases.rows).toEqual([]);
		const historyless = {
			kind: "survey" as const,
			formUuid: form,
			entryKey: currentEntryKey,
			attachmentRefs: [],
			operationAnswers: {
				root: [{ fieldUuid: field, value: score }],
				repeats: [],
			},
		};
		const submit = (
			mutation: Parameters<typeof submitFormAction>[0],
			archive?: string,
		) =>
			submitFormAction(
				mutation,
				app,
				blueprintDigest,
				"UTC",
				undefined,
				undefined,
				device,
				undefined,
				undefined,
				undefined,
				undefined,
				archive,
			);
		const signed = {
			...historyless,
			formOpening: { run, module, evidence: current.evidence },
		};
		/* A tab opened before Preview recorded worker history submits its
		 * answers with no history, with or without a signed opening, and
		 * with or without the earlier runtime's marker or its retained
		 * clock and entropy readings. Each reaches the worker as the same
		 * notice, and none is checked any other way. */
		const refusedEntries: Parameters<typeof submitFormAction>[0][] = [
			historyless,
			signed,
			{ ...signed, workerHistoryProtocol: true } as Parameters<
				typeof submitFormAction
			>[0],
			{
				...signed,
				operationAnswers: {
					...signed.operationAnswers,
					observations: [
						{
							path: "/data/score",
							slot: "calculate",
							readings: [{ name: "random", value: 0.25 }],
						},
					],
				},
			} as Parameters<typeof submitFormAction>[0],
		];
		for (const refused of refusedEntries)
			expect(await submit(refused)).toEqual({
				kind: "error",
				message: EARLIER_PREVIEW,
			});
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		store.getState().startTracking();
		const controller = new EngineController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		let currentScore: string;
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(context.identity);
			await controller.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(current.projection.cases),
				undefined,
				{
					appId: app,
					boundCases: [],
					menuSelections: {},
					openedEntryKey: currentEntryKey,
					heldEntryValues: current.projection.resolvedEntries,
				},
			);
			if (hasCaseChoice) {
				const choices = controller.store.getState()[question].choices;
				expect(choices).toHaveLength(mode === "available-cases" ? 2 : 1);
				expect(choices).toContainEqual(
					expect.objectContaining({
						value: "unrelated-worker-case",
						label: "Unrelated",
					}),
				);
				expect(
					await controller.setValueAtAsync(
						"/data/case_choice",
						"unrelated-worker-case",
					),
				).toBe(true);
			}
			const checked = await controller.validateAllAsync();
			expect(checked.kind).toBe("valid");
			const submitted = await controller.computeSubmissionMutationAsync(
				{},
				currentEntryKey,
				checked,
			);
			if (!submitted) throw new Error("The validated form could not submit.");
			const { operationAnswers } = submitted.mutation;
			const calculated = operationAnswers?.root.find(
				({ fieldUuid }) => fieldUuid === field,
			)?.value;
			if (typeof calculated !== "string")
				throw new Error("The form did not supply its score.");
			expect(
				operationAnswers?.workerHistory,
				"Every numeric Hidden Value a case change reads, blank or default included, records the worker's history.",
			).toBeDefined();
			currentScore = calculated;
			if (volatile) {
				expect(Number(currentScore)).toBeGreaterThanOrEqual(0);
				expect(Number(currentScore)).toBeLessThan(1);
			} else expect(currentScore).toBe(score);
			if (!operationAnswers) throw new Error("The form supplied no answers.");
			const forged = await packSubmissionWorkerHistory({
				...signed,
				operationAnswers: {
					...operationAnswers,
					root: operationAnswers.root.map((answer) =>
						answer.fieldUuid === field ? { ...answer, value: "8" } : answer,
					),
				},
			});
			expect(await submit(forged.mutation, forged.historyData)).toEqual({
				kind: "error",
				message:
					"This form’s earlier answers or calculated values no longer match. You can reopen the form and try again.",
			});
			const packed = await packSubmissionWorkerHistory({
				...signed,
				operationAnswers,
			});
			/* The replay reads only the Search receipts the signed opening
			 * names. This survey reads no Search, so its opening names none and
			 * a receipt the submission names itself is never read. */
			const result = await submit(
				{
					...packed.mutation,
					calculationSearches: [
						{ menu: module, submission: "unsigned", resultReceipt: "unsigned" },
					],
				} as Parameters<typeof submitFormAction>[0],
				packed.historyData,
			);
			expect(result, JSON.stringify(result)).toMatchObject({ kind: "survey" });
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
		const saved = await h
			.pool()
			.query(
				"SELECT properties->>'score' AS score FROM cases WHERE app_id = $1 AND case_name = 'Visit'",
				[app],
			);
		// A blank write saves a present empty value, as the device's empty
		// leaf does and HQ stores it (lib/case-store/CLAUDE.md: an emitted
		// blank custom-property leaf stays present).
		expect(saved.rows.map((row) => row.score)).toEqual([currentScore]);
	},
	20_000,
);

it("opens a case-sharing registration with the worker’s group and writes its calculated value", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed group registration");
	const app = "worker-history-group-registration";
	const module = testUuid("group-registration-menu");
	const form = testUuid("group-registration-form");
	const score = testUuid("group-registration-score");
	const group = testUuid("group-registration-group");
	const persona = { uuid: testUuid("group-registration-worker"), name: "Jo" };
	const blueprint = buildDoc({
		appId: app,
		appSettings: { ...NEW_APP_SETTINGS, caseSharing: true },
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "score", label: "Score", data_type: "int" }],
			},
		],
		modules: [
			{
				uuid: module,
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: form,
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "name",
								label: "Name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							f({
								uuid: score,
								kind: "hidden",
								id: "score",
								calculate: term(literal(12)),
								caseWrite: { caseType: "patient", property: "score" },
							}),
						],
					},
				],
			},
		],
	});
	const doc = {
		...blueprint,
		personas: { [persona.uuid]: persona },
		personaOrder: [persona.uuid],
	};
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id, "userId", token, "createdAt", "updatedAt", "expiresAt")
		 VALUES ($1, $2, $1, now(), now(), now() + interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		"INSERT INTO worker_groups (project_id,id,name,shares_cases) VALUES ($1,$2,$3,true)",
		[project, group, "North team"],
	);
	await pool.query(
		"INSERT INTO worker_group_members (project_id,group_id,app_id,persona_id) VALUES ($1,$2,$3,$4)",
		[project, group, app, persona.uuid],
	);
	const device = webAppsDevice();
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		device,
		personaUuid: persona.uuid,
		loadBlueprint: true,
		required: "edit",
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw new Error("Expected the assigned worker.");
	const blueprintDigest = await blueprintRevisionDigest(
		hydratePersistedBlueprint(context.blueprint),
	);
	const run = v7();
	const entry = v7();
	const opened = await readFormOpeningAction(
		{
			app,
			module,
			form,
			run,
			entry,
			blueprintDigest,
			persona: persona.uuid,
		},
		device,
	);
	if (opened.kind !== "opening" || !opened.projection.complete)
		throw new Error(JSON.stringify(opened));
	expect(opened.projection.workerIdentity).toBeDefined();
	expect(opened.projection.cases.workerGroups).toMatchObject([
		{ id: group, name: "North team" },
	]);
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().startTracking();
	const controller = new EngineController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(context.identity);
		await controller.activateFormAsync(
			form,
			undefined,
			restoreOpeningCases(opened.projection.cases),
			undefined,
			{
				appId: app,
				boundCases: [],
				menuSelections: {},
				openedEntryKey: entry,
				heldEntryValues: opened.projection.resolvedEntries,
			},
		);
		expect(await controller.setValueAtAsync("/data/name", "New patient")).toBe(
			true,
		);
		const checked = await controller.validateAllAsync();
		expect(checked.kind).toBe("valid");
		const submitted = await controller.computeSubmissionMutationAsync(
			{},
			entry,
			checked,
		);
		if (!submitted) throw new Error("The registration did not submit.");
		const packed = await packSubmissionWorkerHistory({
			...submitted.mutation,
			formOpening: { module, run, evidence: opened.evidence },
		});
		const result = await submitFormAction(
			packed.mutation,
			app,
			blueprintDigest,
			"UTC",
			persona.uuid,
			undefined,
			device,
			group,
			run,
			undefined,
			undefined,
			packed.historyData,
		);
		expect(result, JSON.stringify(result)).toMatchObject({
			kind: "registration",
		});
		const kept = await pool.query(
			"SELECT owner_id, case_name, properties->>'score' AS score FROM cases WHERE app_id = $1 AND case_type = 'patient'",
			[app],
		);
		expect(kept.rows).toEqual([
			{ owner_id: group, case_name: "New patient", score: "12" },
		]);
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
}, 20_000);

it("evaluates a ready activity title in the worker's calendar after the final case choice", async () => {
	const day = testUuid("choice-opening-day");
	const at = new Date();
	const zone = at.getUTCHours() < 11 ? "Etc/GMT+12" : "Pacific/Kiritimati";
	const local = new Intl.DateTimeFormat("en", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(at);
	const expectedDay = ["year", "month", "day"]
		.map((kind) => local.find(({ type }) => type === kind)?.value)
		.join("-");
	expect(expectedDay).not.toBe(at.toISOString().slice(0, 10));
	const title = testUuid("choice-opening-title");
	const key = testUuid("choice-opening-key");
	const window = testUuid("choice-opening-window");
	const { device, request, first } = await openPracticeForm(2, (doc) => {
		const form = Object.values(doc.forms).find(
			(candidate) => candidate.name === "Visit two people",
		);
		if (!form) throw new Error("Expected the case choice form.");
		doc.fields[day] = {
			uuid: day,
			id: "opening_day",
			kind: "hidden",
			calculate: formatDate(now(), "%Y-%m-%d"),
		};
		doc.fields[title] = {
			uuid: title,
			id: "opening_title",
			kind: "text",
			label: { parts: [{ kind: "field-ref", uuid: day }] },
		};
		doc.fields[key] = {
			uuid: key,
			id: "opening_key",
			kind: "text",
			label: proseText("Visit"),
		};
		doc.fields[window] = {
			uuid: window,
			id: "opening_window",
			kind: "text",
			label: proseText("90"),
		};
		doc.fieldOrder[form.uuid].push(day, title, key, window);
		doc.forms[form.uuid] = {
			...form,
			activityKeyText: { carrier: { field: key, role: "field-label" } },
			activityTitleText: { carrier: { field: title, role: "field-label" } },
			activityWindowText: { carrier: { field: window, role: "field-label" } },
		};
		rebuildFieldParent(doc);
		expect(
			evaluateCommit({
				nextDoc: settledCopyOf(doc),
				lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
			}),
		).toEqual({ ok: true });
	});
	let pending = first;
	for (const caseId of ["training-1", "training-2"]) {
		if (!pending.next) throw new Error("Expected a manual case choice.");
		const next = await readFormOpeningAction(
			{
				...request,
				previous: pending.evidence,
				viewerTimeZone: zone,
				choice: { selection: pending.next.selectionUuid, caseId },
			},
			device,
		);
		if (next.kind !== "opening")
			throw new Error(`The case choice was refused: ${next.kind}.`);
		pending = next;
	}
	expect(pending.projection.webActivity).toMatchObject({
		title: expectedDay,
		windowSeconds: 90,
	});
}, 20_000);

it("opens assigned lookup choices for the signed Preview worker", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed lookup opening secret");
	const app = "signed-worker-lookup";
	const first = { uuid: testUuid("lookup-first-persona"), name: "Bea" };
	const second = { uuid: testUuid("lookup-second-persona"), name: "Paz" };
	const workers = [
		{ persona: first, value: "north", label: "North Clinic" },
		{ persona: second, value: "south", label: "South Clinic" },
	] as const;
	await h.seedProjectMember(member.id, project, "owner");
	const saveLookup = (
		input: Parameters<typeof applyLookupAuthoringBatchInTransaction>[2],
	) =>
		h.withTransaction(async (tx) =>
			applyLookupAuthoringBatchInTransaction(
				tx,
				await authorizeLookupWriteInTransaction(
					tx,
					{ projectId: project, actorId: member.id },
					"edit",
				),
				input,
			),
		);
	const created = await saveLookup({
		createTables: [
			{
				key: "clinics",
				tag: "clinics",
				name: "Clinics",
				columns: [
					{ key: "code", wireName: "code", label: "Code", dataType: "text" },
					{ key: "name", wireName: "name", label: "Name", dataType: "text" },
				],
				rows: workers.map(({ value, label }) => ({
					key: value,
					cells: [
						{ columnKey: "code", value },
						{ columnKey: "name", value: label },
					],
				})),
			},
		],
	});
	const table = created.tables[0];
	const tableId = lookupTableIdSchema.parse(table.tableId);
	const valueColumnId = lookupColumnIdSchema.parse(table.columnIds[0].id);
	const labelColumnId = lookupColumnIdSchema.parse(table.columnIds[1].id);
	const question = testUuid("signed-worker-clinic");
	const team = testUuid("signed-worker-team");
	const blueprint = buildDoc({
		appId: app,
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Log visit",
						type: "survey",
						fields: [
							{
								kind: "single_select",
								id: "clinic",
								uuid: question,
								label: "Clinic",
								optionsSource: {
									kind: "lookup",
									tableId,
									valueColumnId,
									labelColumnId,
								},
							},
							{
								kind: "single_select",
								id: "team",
								uuid: team,
								label: "Team",
								optionsSource: {
									kind: "query",
									rows: { kind: "worker-groups", where: [] },
									rowLabel: {
										kind: "term",
										term: { kind: "worker-group-field", field: "name" },
									},
									rowValue: {
										kind: "term",
										term: { kind: "worker-group-field", field: "id" },
									},
								},
							},
						],
					},
				],
			},
		],
	});
	const doc = editDoc(blueprint, (draft) => {
		draft.personas = { [first.uuid]: first, [second.uuid]: second };
		draft.personaOrder = [first.uuid, second.uuid];
	});
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	for (const { persona, value } of workers) {
		const id = testUuid(`signed-team-${value}`);
		await h
			.pool()
			.query(
				"INSERT INTO worker_groups (project_id,id,name,shares_cases) VALUES ($1,$2,$3,true)",
				[project, id, `Team ${value}`],
			);
		await h
			.pool()
			.query(
				"INSERT INTO worker_group_members (project_id,group_id,app_id,persona_id) VALUES ($1,$2,$3,$4)",
				[project, id, app, persona.uuid],
			);
	}
	const expectedTableRevision = table.revisions?.tableRevision;
	if (!expectedTableRevision) throw new Error("Missing lookup table revision");
	await saveLookup({
		operationId: v7(),
		updateTables: [
			{
				tableId,
				expectedTableRevision,
				workerAccess: "assigned",
				rowOperations: table.rowIds.map(({ id }, index) => ({
					kind: "assign",
					rowId: id,
					assignments: [
						{ kind: "worker", appId: app, id: workers[index].persona.uuid },
					],
				})),
			},
		],
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	const module = doc.moduleOrder[0];
	const form = doc.formOrder[module][0];
	expect(formNeedsOpeningEvidence(doc, form)).toBe(true);
	const request = {
		app,
		module,
		form,
		run: testUuid("assigned-lookup-run"),
		entry: testUuid("assigned-lookup-entry"),
		blueprintDigest: await blueprintRevisionDigest(doc),
	};
	const device = webAppsDevice();
	for (const { persona, value, label } of workers) {
		await h.seedProjectMember(member.id, project, "viewer");
		const entry = testUuid(`worker-opening-${value}`);
		const opened = await readFormOpeningAction(
			{ ...request, entry, persona: persona.uuid },
			device,
		);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(`Could not open the lookup form: ${opened.kind}`);
		expect(
			opened.projection.lookup.rowsByTable[tableId]?.map(
				(row) => row.values[valueColumnId],
			),
		).toEqual([value]);
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			const faults: unknown[] = [];
			controller.setFaultReporter((_, error) => faults.push(error));
			controller.setPreviewIdentity(
				previewAsPersona(
					{ id: member.id, name: "Builder", email: "builder@example.invalid" },
					persona,
					doc,
				),
			);
			await controller.activateFormAsync(
				form,
				undefined,
				restoreOpeningCases(opened.projection.cases),
				undefined,
				{
					appId: app,
					boundCases: [],
					menuSelections: {},
					openedEntryKey: entry,
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				},
			);
			if (faults.length) throw faults[0];
			expect(controller.entryStore.getState()).toMatchObject({
				ready: true,
				fault: undefined,
				refusal: undefined,
			});
			expect(controller.store.getState()[question].choices).toEqual([
				expect.objectContaining({ value, label }),
			]);
			expect(controller.store.getState()[team].choices).toEqual([
				expect.objectContaining({
					label: `Team ${value}`,
					value: testUuid(`signed-team-${value}`),
				}),
			]);
			expect(await controller.setValueAtAsync("/data/clinic", value)).toBe(
				true,
			);
			expect(
				await controller.setValueAtAsync(
					"/data/team",
					testUuid(`signed-team-${value}`),
				),
			).toBe(true);
			const ready = await controller.computeSubmissionMutationAsync({}, entry);
			if (!ready) throw new Error("The worker's form could not be submitted");
			await h.seedProjectMember(member.id, project, "editor");
			const submitted = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opened.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				persona.uuid,
				undefined,
				device,
			);
			expect(submitted, JSON.stringify(submitted)).toMatchObject({
				kind: "survey",
			});
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
		if (persona.uuid === first.uuid)
			expect(
				await readFormOpeningAction(
					{
						...request,
						entry,
						persona: second.uuid,
						previous: opened.evidence,
						restore: true,
					},
					device,
				),
			).toMatchObject({ kind: "reopen" });
	}

	await pool.query(
		'UPDATE auth_session SET "expiresAt" = now() WHERE id = $1',
		[member.session],
	);
	expect(
		await readFormOpeningAction({ ...request, persona: first.uuid }, device),
	).toMatchObject({
		kind: "error",
		message:
			"This data is no longer available with this connection. You can sign in and refresh it.",
	});
});

it.each([
	"inherited parent",
	"replacement parent",
	"replacement screen with a different type",
	"HQ-authored source",
] as const)(
	"opens and submits a listed Basic form through its %s",
	async (variant) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed listed form");
		const app = "signed-basic-listed-form";
		let imported: Awaited<ReturnType<typeof readForLane>> | undefined;
		if (variant === "HQ-authored source") {
			const source = JSON.parse(
				readFileSync(
					"proof/hq-reads/worker-choice-journeys/shared-basic-parent-source.json",
					"utf8",
				),
			) as LaneReadInput;
			imported = await readForLane({ ...source, claims: "counts" });
			if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		}
		const authored =
			imported?.kind === "read"
				? editDoc(imported.doc, (draft) => {
						draft.appId = app;
					})
				: undefined;
		const owner = authored?.moduleOrder[1] ?? testUuid("basic-listed-owner");
		const ownerParent =
			authored?.moduleOrder[0] ?? testUuid("basic-listed-original-parent");
		const routeParent =
			authored?.moduleOrder[2] ?? testUuid("basic-listed-route-parent");
		const chosenParent =
			variant === "inherited parent" ? ownerParent : routeParent;
		const otherParent =
			chosenParent === ownerParent ? routeParent : ownerParent;
		const module = authored?.moduleOrder[3] ?? testUuid("basic-listed-route");
		const form =
			authored?.formOrder[owner][0] ?? testUuid("basic-listed-visit");
		const property = authored === undefined ? "visit_note" : "status_note";
		const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
		const initial =
			authored ??
			buildDoc(
				{
					caseTypes: [
						{ name: "household", properties: [] },
						{ name: "workplace", properties: [] },
						{
							name: "member",
							parent_type: "household",
							properties: [{ name: "visit_note", label: "Visit note" }],
						},
					],
					modules: [
						{
							uuid: "basic-listed-original-parent",
							name: "Households",
							caseType: "household",
							caseListMenuItem: { label: "Households" },
							caseListConfig: list(),
						},
						{
							uuid: "basic-listed-route-parent",
							name: "Reviewed households",
							caseType:
								variant === "replacement screen with a different type"
									? "workplace"
									: "household",
							caseListMenuItem: { label: "Reviewed households" },
							caseListConfig: list(),
						},
						{
							uuid: "basic-listed-owner",
							name: "Visits",
							caseType: "member",
							parentCaseModuleUuid: "basic-listed-original-parent",
							caseListConfig: list(),
							forms: [
								{
									uuid: "basic-listed-visit",
									name: "Review visit",
									type: "followup",
									fields: [
										f({
											kind: "text",
											id: "notes",
											label: proseText("Review notes"),
											caseWrite: { caseType: "member", property: "visit_note" },
										}),
									],
								},
							],
						},
						{
							uuid: "basic-listed-route",
							name: "Listed visits",
							caseListConfig: list(),
						},
					],
				},
				(doc) => {
					doc.modules[module].formsFromMenu = { menuUuid: owner };
					if (chosenParent === routeParent)
						doc.modules[module].parentCaseModuleUuid = routeParent;
				},
			);
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(initial, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		if (authored) {
			const field = authored.fieldOrder[form]
				.map((uuid) => authored.fields[uuid])
				.find(({ id }) => id === property);
			if (field?.kind !== "text")
				throw new Error("The HQ form has no visit note.");
			await commitGuardedBatch({
				appId: app,
				actorUserId: member.id,
				expectedProjectId: project,
				kind: "autosave",
				batchId: testUuid("make the same meaningful Nova edit"),
				mutations: admitMutationBatch([
					{
						kind: "updateField",
						uuid: field.uuid,
						targetKind: "text",
						patch: { label: proseText("Record the visit for the linked case") },
					},
				]),
			});
		}
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'household-a','household','Cedar','open',$3,'{}'),
		 ($1,$2,'household-b','household','Maple','open',$3,'{}'),
		 ($1,$2,'member-a','member','Juniper','open',$3,'{}'),
		 ($1,$2,'member-b','member','Willow','open',$3,'{}')`,
			[app, project, member.id],
		);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
		 VALUES ('member-a','household-a','household','parent','child',1),
		        ('member-b','household-b','household','parent','child',1)`,
		);
		const device = webAppsDevice();
		const authorization = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorization.kind !== "ready" || !authorization.blueprint)
			throw new Error("Could not authorize the listed visit.");
		const doc = hydratePersistedBlueprint(authorization.blueprint);
		if (authored) {
			const field = doc.fieldOrder[form]
				.map((uuid) => doc.fields[uuid])
				.find(({ id }) => id === property);
			if (field?.kind !== "text")
				throw new Error("Preview did not retain the visit question.");
			expect(field.label).toEqual(
				proseText("Record the visit for the linked case"),
			);
		}
		const request = {
			app,
			module,
			form,
			run: testUuid("listed-basic-run"),
			entry: testUuid("listed-basic-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
			bound: ["member-a"],
			parentChoices: { [chosenParent]: ["household-a"] },
		};
		expect(
			await readFormOpeningAction(
				{
					...request,
					parentChoices: { [otherParent]: ["household-a"] },
				},
				device,
			),
		).toMatchObject({ kind: "reopen" });
		expect(
			await readFormOpeningAction(
				{
					...request,
					parentChoices: { [chosenParent]: ["household-b"] },
				},
				device,
			),
		).toEqual(
			/* HQ's replacement parent list keeps only Cedar
			 * (`case_name = 'Cedar'`): Web Apps walks the chosen parent again
			 * and answers "Could not select case" for Maple. The other lists
			 * keep it, and Maple holds no chosen member. The worker chose
			 * Maple on the listing menu's parent screen, which lists the
			 * source's households, and chooses there again on the way to the
			 * listing menu's own list (`laterLists`). */
			authored
				? {
						kind: "record-not-selectable",
						filterDraws: false,
						refused: "parent",
						menu: chosenParent,
						laterLists: [module],
					}
				: { kind: "record-unavailable" },
		);
		const reached = await readFormOpeningAction(request, device);
		if (reached.kind !== "opening" || !reached.projection.complete)
			throw new Error(
				`Could not reach the listed visit: ${JSON.stringify(reached)}`,
			);
		const cases = restoreOpeningCases(reached.projection.cases);
		const chose = (id: string) => {
			const row = cases.rows.find(({ case_id }) => case_id === id);
			if (!row) throw new Error(`The signed restore omitted ${id}.`);
			return previewCaseChoiceOf(row);
		};
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorization.identity);
			await controller.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				routeModuleUuid: module,
				boundCases: [chose("member-a")],
				menuSelections: {
					[chosenParent]: {
						caseType: "household",
						cases: [chose("household-a")],
					},
				},
				openedEntryKey: request.entry,
				heldEntryValues: reached.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(reached.projection.lookup),
			});
			const note = "Reviewed through the shared menu";
			expect(
				await controller.setValueAtAsync(
					authored ? "/data/status_note" : "/data/notes",
					note,
				),
			).toBe(true);
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: ["member-a"] },
				request.entry,
			);
			if (!ready) throw new Error("Preview did not prepare the listed visit.");
			const result = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: reached.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(result.kind, JSON.stringify(result)).toBe("followup");
			const { rows } = await pool.query(
				`SELECT case_id, case_type, properties->>$3::text AS note FROM cases
			 WHERE app_id = $1 AND project_id = $2 ORDER BY case_id`,
				[app, project, property],
			);
			expect(
				rows.filter(({ case_type }) => case_type === "commcare-user"),
			).toEqual([
				{ case_id: expect.any(String), case_type: "commcare-user", note: null },
			]);
			expect(
				rows.filter(({ case_type }) => case_type !== "commcare-user"),
			).toEqual([
				{ case_id: "household-a", case_type: "household", note: null },
				{ case_id: "household-b", case_type: "household", note: null },
				{ case_id: "member-a", case_type: "member", note },
				{ case_id: "member-b", case_type: "member", note: null },
			]);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);

it("keeps the opening value in the companion result slot during signed Preview", {
	timeout: 15_000,
}, async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed companion proof");
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/companion-result-with-opening-value.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...input, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const app = "signed-companion-opening";
	const adopted = editDoc(reading.doc, (draft) => {
		draft.appId = app;
	});
	const module = adopted.moduleOrder.find(
		(id) => adopted.modules[id].name === "Member visits",
	);
	const observed = Object.values(adopted.fields).find(
		(field) => field.id === "observed",
	);
	const form = module && adopted.formOrder[module][0];
	if (!module || !form || !observed)
		throw new Error("The HQ source is missing its visit calculation.");
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(adopted, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'collision-household','household','Cedar','open',$3,'{}'),
		 ($1,$2,'collision-member','member','Juniper','open',$3,'{}')`,
		[app, project, member.id],
	);
	await pool.query(
		`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
		 VALUES ('collision-member','collision-household','household','parent','child',1)`,
	);
	const device = androidDevice();
	const authorization = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (authorization.kind !== "ready" || !authorization.blueprint)
		throw new Error(
			`Could not load the imported app: ${JSON.stringify(authorization)}`,
		);
	const doc = hydratePersistedBlueprint(authorization.blueprint);
	const independent = doc.forms[form].caseSelections !== undefined;
	const parent = doc.modules[module].parentCaseModuleUuid;
	const request = {
		app,
		module,
		form,
		run: testUuid("companion-opening-run"),
		entry: testUuid("companion-opening-entry"),
		blueprintDigest: await blueprintRevisionDigest(doc),
	};
	let reached = await readFormOpeningAction(
		independent
			? request
			: {
					...request,
					bound: ["collision-member"],
					...(parent && {
						parentChoices: { [parent]: ["collision-household"] },
					}),
				},
		device,
	);
	for (const caseId of independent
		? ["collision-household", "collision-member"]
		: []) {
		if (reached.kind !== "opening" || !reached.next)
			throw new Error(`Preview could not offer ${caseId}: ${reached.kind}`);
		reached = await readFormOpeningAction(
			{
				...request,
				previous: reached.evidence,
				choice: { selection: reached.next.selectionUuid, caseId },
			},
			device,
		);
	}
	if (reached.kind !== "opening" || !reached.projection.complete)
		throw new Error(`Preview could not open the visit: ${reached.kind}`);
	const { projection, evidence } = reached;
	expect(projection.primaryCaseIds).toEqual(["collision-member"]);
	const cases = restoreOpeningCases(projection.cases);
	const held = (id: string) => {
		const row = cases.rows.find((caseRow) => caseRow.case_id === id);
		if (!row) throw new Error(`The signed restore did not include ${id}.`);
		return previewCaseChoiceOf(row);
	};
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	const controller = new EngineController();
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(authorization.identity);
		const faults: unknown[] = [];
		controller.setFaultReporter((_, error) => faults.push(error));
		await controller.activateFormAsync(form, undefined, cases, undefined, {
			appId: app,
			boundCases: projection.primaryCaseIds.map(held),
			entryChoices: projection.choices.map(({ selection, caseId }) => ({
				...held(caseId),
				selectionUuid: selection,
			})),
			menuSelections: parent
				? {
						[parent]: {
							caseType: "household",
							cases: [held("collision-household")],
						},
					}
				: {},
			openedEntryKey: request.entry,
			heldEntryValues: projection.resolvedEntries,
			openingLookup: restoreOpeningLookup(projection.lookup),
		});
		if (faults.length) throw faults[0];
		expect(controller.store.getState()[observed.uuid]?.value).toBe(
			"1:Clinic A:",
		);
		const note = "An ordinary Preview visit";
		expect(await controller.setValueAtAsync("/data/notes", note)).toBe(true);
		const ready = await controller
			.computeSubmissionMutationAsync(
				{ caseIds: projection.primaryCaseIds },
				request.entry,
			)
			.catch((error: unknown) => {
				throw faults[0] ?? error;
			});
		if (!ready) throw new Error("Preview did not prepare the visit.");
		const saved = await submitFormAction(
			{
				...ready.mutation,
				formOpening: { run: request.run, module, evidence },
			},
			app,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			request.run,
		);
		expect(saved.kind, JSON.stringify(saved)).toBe("followup");
		const { rows } = await pool.query(
			"SELECT properties->>'notes' AS note FROM cases WHERE app_id = $1 AND project_id = $2 AND case_id = 'collision-member'",
			[app, project],
		);
		expect(rows).toEqual([{ note }]);
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
});

it.each([
	["Android", "guarded-count-without-companion-source.json", androidDevice],
	[
		"Web Apps",
		"guarded-count-without-companion-web-source.json",
		webAppsDevice,
	],
] as const)(
	"keeps a guarded companion count empty during a signed %s selected-case visit",
	(_platform, file, makeDevice) => checkGuardedCountVisit(file, makeDevice),
);

async function checkGuardedCountVisit(
	file: string,
	makeDevice: typeof androidDevice,
) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed guard and selected case");
	const source = JSON.parse(
		readFileSync(`proof/hq-reads/worker-choice-journeys/${file}`, "utf8"),
	) as LaneReadInput;
	const imported = await readForLane(source);
	if (imported.kind !== "read") throw Error(JSON.stringify(imported));
	const app = "signed-guarded-count-visit";
	const household = "guarded-count-household";
	const [module] = imported.doc.moduleOrder;
	const [, , form] = imported.doc.formOrder[module];
	const fields = imported.doc.fieldOrder[form].map(
		(id) => imported.doc.fields[id],
	);
	const observed = fields.find((field) => field.id === "observed_lookup");
	const note = fields.find((field) => field.id === "visit_note");
	if (!note || !observed)
		throw Error("The HQ source is missing its visit fields.");
	const response = "Reviewed during this visit";
	const label = proseText("Record the household visit");
	const edited = mutationCommitVerdict(
		editDoc(imported.doc, (draft) => {
			draft.appId = app;
		}),
		[
			{
				kind: "updateField",
				uuid: note.uuid,
				targetKind: "text",
				patch: { label },
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edited.ok) throw Error(JSON.stringify(edited.findings));
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(edited.nextDoc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,$3,'household','Cedar','open',$4,'{"note":"Original","village":"Retained village"}'),
		        ($1,$2,'unrelated-household','household','Other household','open',$4,'{"note":"Untouched"}')`,
		[app, project, household, member.id],
	);
	const device = makeDevice();
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw Error(JSON.stringify(context));
	const doc = hydratePersistedBlueprint(context.blueprint);
	expect(doc.fields[note.uuid]).toMatchObject({ label });
	const request = {
		app,
		module,
		form,
		bound: [household],
		run: testUuid("guarded count selected case run"),
		entry: testUuid("guarded count selected case entry"),
		blueprintDigest: await blueprintRevisionDigest(doc),
	};
	const opening = await readFormOpeningAction(request, device);
	if (opening.kind !== "opening" || !opening.projection.complete)
		throw Error(JSON.stringify(opening));
	expect(opening.projection.primaryCaseIds).toEqual([household]);
	const restored = restoreOpeningCases(opening.projection.cases);
	const selected = restored.rows.find((row) => row.case_id === household);
	if (!selected)
		throw Error("The signed opening omitted the selected household.");
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	const engine = new EngineController();
	try {
		engine.setDocStore(store);
		engine.setPreviewDevice(device);
		engine.setPreviewIdentity(context.identity);
		const faults: unknown[] = [];
		engine.setFaultReporter((_, error) => faults.push(error));
		await engine.activateFormAsync(form, undefined, restored, undefined, {
			appId: app,
			boundCases: [previewCaseChoiceOf(selected)],
			openedEntryKey: request.entry,
			menuSelections: {},
			heldEntryValues: opening.projection.resolvedEntries,
			openingLookup: restoreOpeningLookup(opening.projection.lookup),
		});
		if (faults.length) throw faults[0];
		expect(engine.store.getState()[observed.uuid]?.value).toBe(
			"Results: 0 / none",
		);
		expect(await engine.setValueAtAsync("/data/visit_note", response)).toBe(
			true,
		);
		expect(await engine.setValueAtAsync("/data/visited", "yes")).toBe(true);
		expect(await engine.setValueAtAsync("/data/new_member", "Juniper")).toBe(
			true,
		);
		expect(await engine.setValueAtAsync("/data/member_left", "yes")).toBe(true);
		const ready = await engine.computeSubmissionMutationAsync(
			{ caseIds: [household] },
			request.entry,
		);
		if (!ready) throw Error("Preview could not prepare the visit.");
		const saved = await submitFormAction(
			{
				...ready.mutation,
				formOpening: { run: request.run, module, evidence: opening.evidence },
			},
			app,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			request.run,
		);
		expect(saved.kind, JSON.stringify(saved)).toBe("followup");
		const { rows: households } = await pool.query(
			`SELECT case_id, case_name, properties FROM cases
			 WHERE app_id=$1 AND project_id=$2 AND case_type='household' ORDER BY case_id`,
			[app, project],
		);
		expect(households).toEqual([
			{
				case_id: household,
				case_name: "Cedar",
				properties: { note: response, village: "Retained village" },
			},
			{
				case_id: "unrelated-household",
				case_name: "Other household",
				properties: { note: "Untouched" },
			},
		]);
		const { rows: children } = await pool.query(
			`SELECT c.case_name, c.status, i.ancestor_id, i.identifier FROM cases c
			 JOIN case_indices i USING (case_id)
			 WHERE c.app_id=$1 AND c.project_id=$2 AND c.case_type='member'`,
			[app, project],
		);
		expect(children).toEqual([
			{
				case_name: "Juniper",
				status: "closed",
				ancestor_id: household,
				identifier: "parent",
			},
		]);
	} finally {
		engine.dispose();
		await engine.awaitSettled();
	}
}

it.each([
	["advanced-direct-selection-source.json", "manual"],
	["named-opening-value-source.json", "named opening value"],
	[
		"advanced-direct-manual-retype-and-native-link-source.json",
		"manual retype",
	],
	["advanced-direct-automatic-native-update-and-link-source.json", "automatic"],
	...(
		["int", "date", "datetime", "time", "geopoint", "multi_select"] as const
	).map(
		(type) =>
			[
				"advanced-direct-automatic-native-update-and-link-source.json",
				type,
			] as const,
	),
	[
		"advanced-direct-automatic-native-link-shadowed-by-parent-source.json",
		"root shadow",
	],
	[
		"advanced-direct-automatic-native-link-shadowed-by-parent-worker-source.json",
		"root worker",
	],
] as const)(
	"saves to the earlier Advanced choice in %s with a %s route",
	{ timeout: 15_000 },
	async (file, variant) => {
		const namedOpening = variant === "named opening value";
		const manualRetype = variant === "manual retype";
		const automatic = variant !== "manual" && !manualRetype && !namedOpening;
		const workerLink = variant === "root worker";
		const shadowed = variant === "root shadow" || workerLink;
		const inheritedId = workerLink
			? "worker-actual-case-id"
			: "first-load-household";
		const typedDestination =
			variant !== "manual" &&
			variant !== "automatic" &&
			variant !== "manual retype" &&
			!namedOpening &&
			!shadowed;
		const note = shadowed ? "review_note" : "notes";
		vi.stubEnv(
			"BETTER_AUTH_SECRET",
			"synthetic signed Advanced selection proof",
		);
		const input = JSON.parse(
			readFileSync(`proof/hq-reads/worker-choice-journeys/${file}`, "utf8"),
		) as LaneReadInput;
		const imported = await readForLane({ ...input, claims: "counts" });
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = `signed-advanced-direct-selection-${variant.replace(" ", "-")}`;
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const module = source.moduleOrder[shadowed ? 2 : 1];
		const form = source.formOrder[module][0];
		const notes = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === note,
		);
		if (!notes) throw new Error("The HQ visit has no notes question.");
		const label = {
			parts: [
				{ kind: "text" as const, text: "Record the visit for the linked case" },
			],
		};
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: notes,
					targetKind: "text",
					patch: { label },
				},
				...(typedDestination
					? [
							{
								kind: "declareCaseType" as const,
								caseType: "district",
							},
							{
								kind: "addCaseProperty" as const,
								caseType: "district",
								property: {
									name: "native_area",
									data_type: variant,
									label,
								},
							},
						]
					: []),
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		  VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'cedar','household','Cedar','open',$3,'{"recorded_area":"North"}'),
		 ($1,$2,'fern','household','Fern','open',$3,'{"recorded_area":"South"}'),
		 ($1,$2,'juniper','member','Juniper','open',$3,'{"notes":"Earlier visit"}'),
		 ($1,$2,'first-load-unrelated-district','district','Unrelated district','open',$3,'{}')`,
			[app, project, member.id],
		);
		if (shadowed)
			await pool.query(
				`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
				 VALUES ($1,$2,$4,$5,'Parent route record','open',$3,jsonb_build_object(
				 'native_area','original','hq_user_id', $3::text))`,
				[
					app,
					project,
					member.id,
					inheritedId,
					workerLink ? "commcare-user" : "household",
				],
			);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
		  VALUES ('juniper','cedar','household','parent','child',1)`,
		);
		const device = androidDevice();
		const authorized = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorized.kind !== "ready" || !authorized.blueprint)
			throw new Error(JSON.stringify(authorized));
		const doc = hydratePersistedBlueprint(authorized.blueprint);
		expect(doc.fields[notes]).toMatchObject({ label });
		if (!automatic && !namedOpening)
			expect(doc.forms[form].caseOperations).toEqual(
				expect.arrayContaining([
					expect.objectContaining(
						manualRetype
							? {
									retype: "district",
									placement: expect.objectContaining({ kind: "save-to-case" }),
								}
							: {
									placement: expect.objectContaining({
										kind: "save-to-case",
										directSelectionId: true,
										editorCaseType: "member",
									}),
								},
					),
				]),
			);
		const request = {
			app,
			module,
			form,
			run: testUuid("advanced-direct-selection-run"),
			entry: testUuid("advanced-direct-selection-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const independent = doc.forms[form].caseSelections !== undefined;
		const parent = doc.modules[module].parentCaseModuleUuid;
		let reached = await readFormOpeningAction(
			independent
				? request
				: {
						...request,
						bound: ["juniper"],
						...(parent && { parentChoices: { [parent]: ["cedar"] } }),
					},
			device,
		);
		// The signed opening may resolve the raw automatic datum before or after
		// the manual choices. Answer only prompts the worker actually receives.
		const choices = new Map<string, string>();
		while (reached.kind === "opening" && reached.next) {
			const { selectionUuid } = reached.next;
			const selection = doc.forms[form].caseSelections?.find(
				(row) => row.uuid === selectionUuid,
			);
			const choice = selection?.caseType === "household" ? "cedar" : "juniper";
			if (!selection || choices.has(selection.uuid))
				throw new Error(
					`Unexpected Advanced prompt: ${JSON.stringify(reached)}`,
				);
			choices.set(selection.uuid, choice);
			const caseId = choice;
			if (reached.kind !== "opening" || !reached.next)
				throw new Error(
					`Preview could not offer ${caseId}: ${JSON.stringify(reached)}`,
				);
			reached = await readFormOpeningAction(
				{
					...request,
					previous: reached.evidence,
					choice: { selection: reached.next.selectionUuid, caseId },
				},
				device,
			);
		}
		if (reached.kind !== "opening" || !reached.projection.complete)
			throw new Error(JSON.stringify(reached));
		const { projection, evidence } = reached;
		expect(projection.primaryCaseIds).toEqual(["juniper"]);
		const restored = restoreOpeningCases(projection.cases);
		const held = (caseId: string) => {
			const row = restored.rows.find((row) => row.case_id === caseId);
			if (!row)
				throw new Error(`The signed restore did not include ${caseId}.`);
			return previewCaseChoiceOf(row);
		};
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorized.identity);
			const faults: unknown[] = [];
			controller.setFaultReporter((_, error) => faults.push(error));
			await controller.activateFormAsync(form, undefined, restored, undefined, {
				appId: app,
				boundCases: projection.primaryCaseIds.map(held),
				entryChoices: projection.choices.map(({ selection, caseId }) => ({
					...held(caseId),
					selectionUuid: selection,
				})),
				menuSelections: parent
					? { [parent]: { caseType: "household", cases: [held("cedar")] } }
					: {},
				openedEntryKey: request.entry,
				heldEntryValues: projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(projection.lookup),
			});
			if (namedOpening) {
				const fields = Object.fromEntries(
					doc.fieldOrder[form].map((uuid) => [doc.fields[uuid].id, uuid]),
				);
				expect(controller.store.getState()[fields.observed]?.value).toBe(
					"1:Clinic A:",
				);
				expect(controller.store.getState()[fields.chosen_opening]?.value).toBe(
					"1",
				);
			}
			expect(
				await controller.setValueAtAsync(`/data/${note}`, "Completed visit"),
			).toBe(true);
			if (!shadowed)
				expect(
					await controller.setValueAtAsync("/data/visited_on", "2026-01-30"),
				).toBe(true);
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: projection.primaryCaseIds },
				request.entry,
			);
			if (faults.length) throw faults[0];
			if (!ready) throw new Error("Preview did not prepare the visit.");
			const submitted = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(submitted.kind, JSON.stringify(submitted)).toBe("followup");
			const { rows } = await pool.query(
				`SELECT case_id, case_type, properties->>'recorded_area' AS area,
			        properties->>'native_area' AS native_area, properties->>'notes' AS notes
			  FROM cases WHERE app_id=$1 AND project_id=$2
			  AND case_id IN ('cedar','fern','juniper','first-load-unrelated-district')
			  ORDER BY case_id`,
				[app, project],
			);
			expect(rows).toEqual([
				{
					case_id: "cedar",
					case_type: "household",
					area:
						automatic || manualRetype || namedOpening
							? "North"
							: "Cedar district",
					native_area: null,
					notes: null,
				},
				{
					case_id: "fern",
					case_type: "household",
					area: "South",
					native_area: null,
					notes: null,
				},
				{
					case_id: "first-load-unrelated-district",
					case_type: "district",
					area: null,
					native_area: automatic ? "Cedar district" : null,
					notes: null,
				},
				{
					case_id: "juniper",
					case_type: manualRetype ? "district" : "member",
					area: null,
					native_area: null,
					notes: shadowed ? "Earlier visit" : "Completed visit",
				},
			]);
			if (shadowed) {
				const effects = await pool.query(
					`SELECT case_id, properties->>'native_area' AS area, properties->>'review_note' AS review
					FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id IN ($3,'juniper')
					ORDER BY CASE WHEN case_id = $3 THEN 0 ELSE 1 END`,
					[app, project, inheritedId],
				);
				expect(effects.rows).toEqual([
					{ case_id: inheritedId, area: "original", review: null },
					{ case_id: "juniper", area: null, review: "Completed visit" },
				]);
			}
			if (automatic || manualRetype) {
				const link = await pool.query(
					`SELECT c.case_type, ci.ancestor_id, ci.target_case_type, ci.relationship FROM cases c
				 JOIN case_indices ci ON ci.case_id=c.case_id
				 WHERE c.app_id=$1 AND c.project_id=$2 AND c.case_name='Cedar district'
				 AND ci.identifier='observed' AND ci.depth=1`,
					[app, project],
				);
				expect(link.rows).toEqual([
					{
						case_type: "member",
						ancestor_id: manualRetype
							? "juniper"
							: shadowed
								? inheritedId
								: "first-load-unrelated-district",
						target_case_type: manualRetype ? "member" : "household",
						relationship: "child",
					},
				]);
			}
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);

it.each([
	["root", "keep"],
	["root", "save"],
	["repeat", "keep"],
	["repeat", "save"],
] as const)(
	"Advanced routes apply a worker-only guard at %s when the answer is %s",
	async (scope, decision) => {
		const repeated = scope === "repeat";
		const document = repeated
			? "advanced-worker-guard-repeat-source.json"
			: "advanced-worker-guard-source.json";
		const questionId = repeated ? "gate" : "decision";
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed opening secret");
		const imported = await readForLane({
			...(JSON.parse(
				readFileSync(
					`proof/hq-reads/worker-choice-journeys/${document}`,
					"utf8",
				),
			) as LaneReadInput),
			claims: "counts",
		});
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = `signed-advanced-worker-guard-${scope}-${decision}`;
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const module = source.moduleOrder[1];
		const form = source.formOrder[module][0];
		const question = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === questionId,
		);
		if (!question) throw new Error("The HQ visit has no decision question.");
		const label = {
			parts: [{ kind: "text" as const, text: "Save the worker's visit?" }],
		};
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: question,
					targetKind: repeated ? "int" : "text",
					patch: { label },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'own-worker','commcare-user','Practice worker','open',$3,
				jsonb_build_object('hq_user_id',$3::text,'visits','before')),
				($1,$2,'other-worker','commcare-user','Another worker','open','another-user',
				'{"hq_user_id":"another-user","visits":"untouched"}')`,
			[app, project, member.id],
		);
		const device = androidDevice();
		const authorized = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorized.kind !== "ready" || !authorized.blueprint)
			throw new Error(JSON.stringify(authorized));
		const doc = hydratePersistedBlueprint(authorized.blueprint);
		expect(doc.fields[question]).toMatchObject({ label });
		const request = {
			app,
			module,
			form,
			run: v7(),
			entry: v7(),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw new Error(JSON.stringify(opening));
		const { projection, evidence } = opening;
		const restored = restoreOpeningCases(projection.cases);
		expect(
			restored.rows.some(({ case_id }) => case_id === "other-worker"),
		).toBe(false);
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorized.identity);
			const faults: unknown[] = [];
			controller.setFaultReporter((_, error) => faults.push(error));
			const choiceOf = (caseId: string) => {
				const row = restored.rows.find(({ case_id }) => case_id === caseId);
				if (!row) throw new Error(`Missing restored case: ${caseId}`);
				return previewCaseChoiceOf(row);
			};
			await controller.activateFormAsync(form, undefined, restored, undefined, {
				appId: app,
				boundCases: projection.primaryCaseIds.map(choiceOf),
				entryChoices: projection.choices.map(({ selection, caseId }) => ({
					...choiceOf(caseId),
					selectionUuid: selection,
				})),
				menuSelections: {},
				openedEntryKey: request.entry,
				heldEntryValues: projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(projection.lookup),
			});
			const answer = repeated ? (decision === "save" ? "1" : "0") : decision;
			expect(
				await controller.setValueAtAsync(`/data/${questionId}`, answer),
			).toBe(true);
			if (repeated) {
				const repeat = doc.fieldOrder[form].find(
					(uuid) => doc.fields[uuid]?.id === "members",
				);
				if (!repeat) throw new Error("The HQ visit has no members repeat.");
				expect(doc.fields[repeat]).toMatchObject({ kind: "repeat" });
				for (const count of [1, 2]) {
					if (count === 2) {
						const note = controller
							.formScreens()
							.find(
								({ path }) =>
									path.endsWith("/note") && path.startsWith("/data/members["),
							);
						if (!note) throw new Error("The worker has no first member page.");
						expect(await controller.enterScreenAsync(note.path)).toBe(true);
					}
					await controller.addRepeatAsync(repeat);
					if (faults.length) throw faults[0];
					expect(controller.getRepeatCount(repeat)).toBe(count);
				}
			}
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: projection.primaryCaseIds },
				request.entry,
			);
			if (faults.length) throw faults[0];
			if (!ready) throw new Error("Preview did not prepare the visit.");
			const submitted = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(submitted.kind, JSON.stringify(submitted)).toBe("survey");
			const { rows } = await pool.query(
				`SELECT case_id, properties->>'visits' AS visits FROM cases
				WHERE app_id=$1 AND project_id=$2 AND case_type='commcare-user' ORDER BY case_id`,
				[app, project],
			);
			expect(rows).toEqual([
				{ case_id: "other-worker", visits: "untouched" },
				{
					case_id: "own-worker",
					visits:
						decision === "save"
							? repeated
								? "member-1"
								: "updated"
							: "before",
				},
			]);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);

it("keeps a mixed standalone Search separate from typed Advanced case choices", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed mixed results proof");
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/mixed-search-advanced-visit.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...input, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const app = "signed-mixed-search-advanced";
	const doc = editDoc(reading.doc, (draft) => {
		draft.appId = app;
	});
	const [households, visits] = doc.moduleOrder;
	const form = doc.formOrder[visits][0];
	const lookup = doc.modules[households].caseListConfig?.deviceLookup;
	expect(lookup?.resultProperty).toBe("scan_id");
	expect(doc.modules[households].caseListConfig?.additionalCaseTypes).toEqual([
		"member",
	]);
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'cedar','household','Cedar','open',$3,'{"scan_id":"007"}'),
		 ($1,$2,'juniper','member','Juniper','open',$3,'{"scan_id":"007"}'),
		 ($1,$2,'maple','household','Maple','open',$3,'{"scan_id":"7"}')`,
		[app, project, member.id],
	);
	await pool.query(
		`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
		 VALUES ('juniper','cedar','household','parent','child',1)`,
	);
	const device = androidDevice();
	const auth = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "view",
		loadBlueprint: true,
		device,
	});
	if (auth.kind !== "ready" || !auth.blueprint)
		throw new Error("Expected the committed Advanced app.");
	const saved = hydratePersistedBlueprint(auth.blueprint);
	const request = {
		app,
		module: visits,
		form,
		run: testUuid("mixed-search-advanced-run"),
		entry: testUuid("mixed-search-advanced-entry"),
		blueprintDigest: await blueprintRevisionDigest(saved),
	};
	if (saved.forms[form].caseSelections === undefined) {
		expect(saved.modules[visits].parentCaseModuleUuid).toBe(households);
		const open = (parentId: string, memberId: string) =>
			readFormOpeningAction(
				{
					...request,
					parentChoices: { [households]: [parentId] },
					bound: [memberId],
				},
				device,
			);
		expect(await open("juniper", "juniper")).toMatchObject({ kind: "reopen" });
		expect(await open("cedar", "maple")).toMatchObject({
			kind: "record-unavailable",
		});
		expect(await open("cedar", "juniper")).toMatchObject({
			kind: "opening",
			projection: { complete: true, primaryCaseIds: ["juniper"] },
		});
		return;
	}
	const first = await readFormOpeningAction(request, device);
	if (first.kind !== "opening" || !first.next)
		throw new Error(
			`Expected the household choice, got ${JSON.stringify(first)}`,
		);
	const choose = (previous: typeof first, caseId: string) => {
		if (!previous.next) throw new Error("The form has no next choice");
		return readFormOpeningAction(
			{
				...request,
				previous: previous.evidence,
				choice: { selection: previous.next.selectionUuid, caseId },
			},
			device,
		);
	};
	expect(await choose(first, "juniper")).toMatchObject({ kind: "reopen" });
	const second = await choose(first, "cedar");
	if (second.kind !== "opening" || !second.next)
		throw new Error(
			`Expected the member choice, got ${JSON.stringify(second)}`,
		);
	expect(await choose(second, "maple")).toMatchObject({ kind: "reopen" });
	expect(await choose(second, "juniper")).toMatchObject({
		kind: "opening",
		projection: {
			complete: true,
			primaryCaseIds: ["juniper"],
			choices: [
				{ selection: first.next.selectionUuid, caseId: "cedar" },
				{ selection: second.next.selectionUuid, caseId: "juniper" },
			],
		},
	});
});

async function openPracticeForm(
	count: number,
	configure?: (blueprint: Draft<BlueprintDocShape>) => void | Promise<void>,
	withOpeningValues = false,
	device = webAppsDevice(),
	seedBeforeOpening?: (
		pool: ReturnType<typeof h.pool>,
		app: string,
	) => Promise<unknown>,
) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed opening secret");
	await h.seedProjectMember(member.id, project, "owner");
	const built = independentChoicesBlueprint("field-visits", withOpeningValues);
	// `configure` may await (a lookup table it creates first), so its edit is
	// an immer draft finished once it settles: a new frozen document.
	let blueprint = built;
	if (configure !== undefined) {
		const draft = createDraft(built);
		await configure(draft);
		blueprint = settledCopyOf(finishDraft(draft));
	}
	const app = await h.seedAppWithBlueprint(blueprint, {
		id: "signed-opening-practice",
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	// Distinct synthetic note values survive ordinary transport compression.
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		SELECT $1,$2,'training-'||i,'person','Member '||i,'open',$3,
			jsonb_build_object('first_note',(SELECT string_agg(md5(i::text||'/'||j::text),'') FROM generate_series(1,40) AS j))
		FROM generate_series(1,$4::int) AS i`,
		[app, project, member.id, count],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'worker-record','commcare-user','Practice worker','open',$3,jsonb_build_object('hq_user_id',$3::text)),
			($1,$2,'protected-other-worker','person','Unavailable','open','another-worker','{"first_note":"outside this restore"}')`,
		[app, project, member.id],
	);
	await seedBeforeOpening?.(pool, app);
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw new Error("Fixture has no authorized document");
	const doc = context.blueprint;
	const form = Object.values(doc.forms).find(
		(form) => form.name === "Visit two people",
	);
	if (!form) throw new Error("Fixture is missing the worker form");
	const module = doc.moduleOrder[0];
	const request = {
		app,
		module,
		form: form.uuid,
		blueprintDigest: await blueprintRevisionDigest(
			hydratePersistedBlueprint(doc),
		),
		run: testUuid("visit-run"),
		entry: testUuid("visit-entry"),
	};
	const first = await readFormOpeningAction(request, device);
	if (first.kind !== "opening" || !first.next)
		throw new Error(`Could not open first choice: ${first.kind}`);
	return { app, pool, device, doc, module, request, first, next: first.next };
}

it("answers a case chosen on one of the form's own steps that the step's list filter now refuses as Web Apps does", async () => {
	/* The worker chose Member 1 on the step's People list, and the list's
	 * filter now refuses it (as after its name changed): Web Apps walks the
	 * choice again and answers "Could not select case", naming the step's
	 * list as where the worker chooses again. Another member opens. */
	const { request, device, first } = await openPracticeForm(2, (blueprint) => {
		const people = blueprint.modules[blueprint.moduleOrder[0]];
		if (!people.caseListConfig) throw new Error("People needs its list.");
		people.caseListConfig.filter = neq(
			prop("person", "case_name"),
			literal("Member 1"),
		);
	});
	if (!first.next) throw new Error("The visit needs its first choice.");
	expect(
		await readFormOpeningAction(
			{
				...request,
				previous: first.evidence,
				choice: { selection: first.next.selectionUuid, caseId: "training-1" },
			},
			device,
		),
	).toEqual({
		kind: "record-not-selectable",
		filterDraws: false,
		refused: "form-step",
		menu: first.next.moduleUuid,
		laterLists: [],
	});
	expect(
		await readFormOpeningAction(
			{
				...request,
				previous: first.evidence,
				choice: { selection: first.next.selectionUuid, caseId: "training-2" },
			},
			device,
		),
	).toMatchObject({ kind: "opening" });
});

it("matches the native Android results for an HQ case-list lookup whose mapping was cleared", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic cleared Android lookup");
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/empty-lookup-reader-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const imported = await readForLane(input);
	if (imported.kind !== "read") throw Error(JSON.stringify(imported));
	const app = "signed-cleared-android-lookup";
	const source = editDoc(imported.doc, (draft) => {
		draft.appId = app;
	});
	const [module] = source.moduleOrder;
	const [form] = source.formOrder[module];
	const field = source.fieldOrder[form].find(
		(uuid) => source.fields[uuid].id === "visit_note",
	);
	if (!field) throw Error("The HQ visit question is missing.");
	const wording = "Record the visit for the linked case";
	const edit = mutationCommitVerdict(
		source,
		[
			{
				kind: "updateField",
				uuid: field,
				targetKind: "text",
				patch: { label: { parts: [{ kind: "text", text: wording }] } },
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edit.ok) throw Error(JSON.stringify(edit.findings));
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(edit.nextDoc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'lookup-cedar','visit','Cedar','open',$3,'{}'),
		        ($1,$2,'lookup-juniper','visit','Juniper','open',$3,'{}')`,
		[app, project, member.id],
	);
	const device = androidDevice();
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw Error(JSON.stringify(context));
	const doc = hydratePersistedBlueprint(context.blueprint);
	expect(doc.fields[field]).toMatchObject({
		label: { parts: [{ kind: "text", text: wording }] },
	});
	const caseListConfig = doc.modules[module].caseListConfig;
	const lookup = caseListConfig?.deviceLookup;
	if (!lookup) throw Error("The HQ lookup is missing.");
	expect(lookup.resultFormula).toEqual(term(literal("")));
	const previewRun = testUuid("cleared Android case-list lookup run");
	const frame = await androidCompanionListFrame(
		...androidCompanionListFrameTexts(module, undefined, undefined, lookup),
	);
	const read = {
		appId: app,
		moduleUuid: module,
		caseType: "visit",
		device,
		blueprint: doc,
		caseListConfig,
		previewRun,
	};
	const replyWith = async (
		key: string,
		deviceJournal?: { run: string; last: string },
	) => {
		const callout = await createAndroidPreviewCallout(
			{
				appId: app,
				projectId: project,
				actorId: member.id,
				sessionId: member.session,
				previewRun,
				frame,
			},
			{
				kind: "case-list",
				protocol: ANDROID_COMPANION_VERSION,
				action: lookup.action,
				extras: [
					["visit_mode", "followup"],
					["visit_limit", "3"],
				],
				responseKeys: lookup.responses,
			},
			module,
		);
		const claim = await claimAndroidPreviewCallout(callout.claim);
		if (!claim) throw Error("The companion could not claim the lookup.");
		expect(
			await completeAndroidPreviewCallout(claim.reply, {
				kind: "case-list",
				matches: [{ key, strength: "strong" }],
			}),
		).toBe(true);
		return loadCasesAction({
			...read,
			androidLookupReceipt: callout.id,
			deviceJournal,
		});
	};
	expect(await replyWith("lookup-juniper")).toMatchObject({ kind: "empty" });
	const matches = await replyWith("");
	if (matches.kind !== "rows") throw Error(JSON.stringify(matches));
	expect(matches.rows.map(({ case_id }) => case_id)).toEqual([
		"lookup-juniper",
		"lookup-cedar",
	]);

	// HQ normalized this case ID when the previous form reached the server.
	// The worker's current frame still holds its original spelling until Sync.
	const beforeSync = "2013-03-09T06:30:09.007+03";
	const received = "2013-03-09T03:30:09.007000Z";
	await pool.query(
		"UPDATE cases SET case_id=$2 WHERE app_id=$1 AND case_id='lookup-cedar'",
		[app, received],
	);
	const saved = await context.store.readCaseDatabasePatch({
		appId: app,
		caseIds: [received],
	});
	const [row] = saved.rows;
	if (!row || !context.sessionId)
		throw Error("The prior case submission could not be restored.");
	const entry = testUuid("case lookup prior submitted entry");
	const carry = openingCarryScope({
		app,
		project,
		actor: member.id,
		session: context.sessionId,
		worker: context.identity.ownerId,
		persona: null,
		device: context.device,
		run: previewRun,
	});
	await pool.query(
		`INSERT INTO form_submission_intents
		(app_id,project_id,created_by,entry_key,form_uuid,app_mutation_seq,request_digest,result,device_journal_order)
		VALUES ($1,$2,$3,$4,$5,0,$6,$7,1)`,
		[
			app,
			project,
			member.id,
			entry,
			form,
			"0".repeat(64),
			{
				openingCarryScope: carry,
				primaryCaseIds: [],
				createdChildren: [],
				operations: [],
				caseDatabasePatch: {
					...saved,
					rows: [
						{ ...row, case_id: beforeSync, deviceReceivedCaseId: received },
					],
					unsyncedReceivedCaseIds: [received],
				},
			},
		],
	);
	const fromDevice = await replyWith("", { run: previewRun, last: entry });
	if (fromDevice.kind !== "rows") throw Error(JSON.stringify(fromDevice));
	expect(fromDevice.rows.map(({ case_id }) => case_id)).toEqual([
		"lookup-juniper",
		beforeSync,
	]);
});

it.each([false, true])(
	"binds an Android Search companion receipt to its Advanced opening and choice (prior result: %s)",
	async (withPriorLookup) => {
		const lookup: import("@/lib/domain/modules").CaseListDeviceLookup = {
			action: "org.nova.proof.LOOKUP",
			label: "Find the member",
			extras: [{ name: "purpose", value: "Visit" }],
			responses: ["match"],
			resultHeading: "Match",
			...(withPriorLookup && {
				resultFormula: concat(
					term(prop("person", "case_name")),
					term(literal("-")),
					{ kind: "count", via: { kind: "case-list-lookup-counts" } },
				),
			}),
		};
		const { app, device, doc, module, request, first, next } =
			await openPracticeForm(
				3,
				(blueprint) => {
					blueprint.appSettings.runsOnlyOn = "android";
					const menu = blueprint.modules[blueprint.moduleOrder[0]];
					const list = menu.caseListConfig;
					if (!list) throw new Error("The Advanced choices need a list.");
					menu.caseSearchConfig = { workflow: "listFirst" };
					list.searchInputs = [
						simpleSearchInputDef(
							testUuid("training-search"),
							"case_name",
							"Member",
							"text",
							"case_name",
						),
					];
					list.deviceLookup = lookup;
				},
				false,
				androidDevice(),
			);
		const args = {
			appId: app,
			projectId: project,
			actorId: member.id,
			sessionId: member.session,
			previewRun: uuidSchema.parse(request.run),
		};
		const makeLookup = async (
			frame: string,
			owner: typeof module,
			keys: readonly string[],
		) => {
			const made = await createAndroidPreviewCallout(
				{ ...args, frame },
				{
					kind: "case-list",
					protocol: ANDROID_COMPANION_VERSION,
					action: lookup.action,
					extras: [["purpose", "Visit"]],
					responseKeys: lookup.responses,
				},
				owner,
			);
			const claimed = await claimAndroidPreviewCallout(made.claim);
			if (!claimed)
				throw new Error("The companion could not claim the lookup.");
			expect(
				await completeAndroidPreviewCallout(claimed.reply, {
					kind: "case-list",
					matches: keys.map((key) => ({ key, strength: "strong" })),
				}),
			).toBe(true);
			return made.id;
		};
		const initialCommand = {
			kind: "form",
			module,
			form: request.form,
		} satisfies CalloutCommand;
		const initialReceipt = withPriorLookup
			? await makeLookup(
					await androidCompanionListFrame(
						...androidCompanionListFrameTexts(
							next.moduleUuid,
							undefined,
							next.chosenCaseIds,
							lookup,
							initialCommand,
							first.projection.selectedCases,
						),
					),
					next.moduleUuid,
					["Member 1-0", "unlisted"],
				)
			: undefined;
		const second = await readFormOpeningAction(
			{
				...request,
				previous: first.evidence,
				choice: {
					selection: next.selectionUuid,
					caseId: "training-1",
					...(initialReceipt && {
						androidLookup: {
							command: initialCommand,
							moduleUuid: next.moduleUuid,
							receipt: initialReceipt,
						},
					}),
				},
			},
			device,
		);
		if (second.kind !== "opening" || !second.next)
			throw new Error(JSON.stringify(second));
		const { moduleUuid: list, selectionUuid } = second.next;
		const command = {
			kind: "search",
			module: list,
			forForm: { module, form: request.form },
		} satisfies CalloutCommand;
		expect(second.projection.caseListLookupCounts).toEqual(
			withPriorLookup ? [2] : undefined,
		);
		const receipt = await makeLookup(
			await androidCompanionListFrame(
				...androidCompanionListFrameTexts(
					list,
					undefined,
					second.next.chosenCaseIds,
					lookup,
					command,
					second.projection.selectedCases,
					second.projection.caseListLookupCounts,
				),
			),
			list,
			[withPriorLookup ? "Member 2-1" : "training-2"],
		);
		const blueprint = hydratePersistedBlueprint(doc);
		const read = {
			appId: app,
			caseType: "person",
			moduleUuid: list,
			blueprint,
			caseListConfig: blueprint.modules[list].caseListConfig,
			search: true,
			inputValues: {},
			device,
			previewRun: request.run,
			chosenCaseIds: second.next.chosenCaseIds,
			androidLookupReceipt: receipt,
			androidLookupCommand: command,
		};
		const androidLookupOpening = {
			entry: request.entry,
			blueprintDigest: request.blueprintDigest,
			evidence: second.evidence,
		};
		expect(await loadCasesAction(read)).toMatchObject({ kind: "error" });
		expect(
			await loadCasesAction({
				...read,
				androidLookupOpening: {
					...androidLookupOpening,
					entry: testUuid("another-entry"),
				},
			}),
		).toMatchObject({ kind: "error" });
		const results = await loadCasesAction({ ...read, androidLookupOpening });
		if (results.kind !== "rows") throw new Error(JSON.stringify(results));
		expect(results).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "training-2" }],
		});
		const choose = (route: CalloutCommand) =>
			readFormOpeningAction(
				{
					...request,
					previous: second.evidence,
					choice: {
						selection: selectionUuid,
						caseId: "training-2",
						androidLookup: { command: route, moduleUuid: list, receipt },
					},
				},
				device,
			);
		expect(await choose({ kind: "search", module: list })).toMatchObject({
			kind: "record-unavailable",
		});
		expect(await choose(command)).toMatchObject({
			kind: "opening",
			projection: {
				complete: true,
				caseListLookupCounts: withPriorLookup ? [2, 1] : [1],
			},
		});
	},
);

it.each([
	["basic", true],
	["basic", false],
	["advanced", true],
	["advanced", false],
] as const)(
	"verifies earlier companion receipts on the HQ-authored %s child case list (child result: %s)",
	async (kind, childResult) => {
		vi.stubEnv(
			"BETTER_AUTH_SECRET",
			"synthetic ordinary parent Android lookup",
		);
		const app = `signed-${kind}-child-lookup-${childResult}`;
		const source = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/child-lookup-reads-prior-${kind}-reader-source.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(source);
		if (imported.kind !== "read") throw Error(JSON.stringify(imported));
		const [parent, child] = imported.doc.moduleOrder;
		const [form] = imported.doc.formOrder[child];
		const fields = imported.doc.fieldOrder[form].map(
			(id) => imported.doc.fields[id],
		);
		const report = fields.find((field) => field.id === "report");
		if (report?.kind !== "hidden" || !report.calculate)
			throw Error("The HQ form is missing its companion summary.");
		const edited = mutationCommitVerdict(
			editDoc(imported.doc, (draft) => {
				draft.appId = app;
			}),
			[
				{
					kind: "updateField",
					uuid: report.uuid,
					targetKind: "hidden",
					patch: {
						calculate: concat(term(literal("Result ")), report.calculate),
					},
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw Error(JSON.stringify(edited.findings));
		const doc = edited.nextDoc;
		const parentList = doc.modules[parent].caseListConfig;
		const childList = doc.modules[child].caseListConfig;
		const parentLookup = parentList?.deviceLookup;
		const childLookup = childList?.deviceLookup;
		if (!parentLookup || !childLookup)
			throw Error("The HQ app is missing one of its two companion lookups.");
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'companion-parent','visit','Cedar','open',$3,'{}'),
		        ($1,$2,'companion-child','member','Juniper','open',$3,'{}'),
		        ($1,$2,'unmatched-child','member','Other child','open',$3,'{}')`,
			[app, project, member.id],
		);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
		 VALUES ('companion-child','companion-parent','visit','parent','child',1),
		        ('unmatched-child','companion-parent','visit','parent','child',1)`,
		);
		const previewRun = testUuid("ordinary Android lookup sequence");
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw Error(JSON.stringify(context));
		const saved = hydratePersistedBlueprint(context.blueprint);
		const request = {
			app,
			module: child,
			form,
			run: previewRun,
			entry: testUuid("ordinary Android lookup signed visit"),
			blueprintDigest: await blueprintRevisionDigest(saved),
		};
		const createReceipt = async (
			owner: typeof parent,
			frame: string,
			keys: readonly string[],
			extras: [string, string][] = [],
		) => {
			const lookup = owner === parent ? parentLookup : childLookup;
			const created = await createAndroidPreviewCallout(
				{
					appId: app,
					projectId: project,
					actorId: member.id,
					sessionId: member.session,
					previewRun,
					frame,
				},
				{
					kind: "case-list",
					protocol: ANDROID_COMPANION_VERSION,
					action: lookup.action,
					extras,
					responseKeys: lookup.responses,
				},
				owner,
			);
			const claimed = await claimAndroidPreviewCallout(created.claim);
			if (!claimed) throw Error("The companion could not claim the lookup.");
			expect(
				await completeAndroidPreviewCallout(claimed.reply, {
					kind: "case-list",
					matches: keys.map((key) => ({ key, strength: "strong" })),
				}),
			).toBe(true);
			return uuidSchema.parse(created.id);
		};
		const parentCommand = {
			kind: "menu",
			module: parent,
		} satisfies CalloutCommand;
		const parentReceipt = await createReceipt(
			parent,
			await androidCompanionListFrame(
				...androidCompanionListFrameTexts(
					parent,
					undefined,
					{},
					parentLookup,
					parentCommand,
				),
			),
			["companion-parent", "unlisted"],
		);
		const step = caseListStepSession(doc, child, {
			caseDatabase: null,
			session: { context: {}, user: {}, userPropertySlugs: {} },
			menuSelections: {
				[parent]: {
					caseType: "visit",
					cases: [
						{
							caseId: "companion-parent",
							androidLookupCount: 2,
							androidLookup: {
								receipt: parentReceipt,
								command: parentCommand,
								moduleUuid: parent,
							},
						},
					],
				},
			},
		});
		expect(step.caseListLookupCounts).toEqual([2]);
		const command = { kind: "menu", module: child } satisfies CalloutCommand;
		const receipt = await createReceipt(
			child,
			await androidCompanionListFrame(
				...androidCompanionListFrameTexts(
					child,
					undefined,
					step.chosenCaseIds,
					childLookup,
					command,
					step.selectedCases,
					step.caseListLookupCounts,
				),
			),
			["companion-child-1"],
			[
				["prior_steps", "1"],
				["prior_size", "2"],
			],
		);
		const args = {
			appId: app,
			blueprint: doc,
			moduleUuid: child,
			caseType: "member",
			caseListConfig: childList,
			device: androidDevice(),
			previewRun,
			chosenCaseIds: step.chosenCaseIds,
			androidLookupReceipt: receipt,
			androidLookupCommand: command,
			androidLookupSelectedCases: step.selectedCases,
		};
		expect(await loadCasesAction(args)).toMatchObject({ kind: "error" });
		const result = await loadCasesAction({
			...args,
			androidPriorLookupReceipts: step.priorLookupReceipts,
		});
		if (result.kind !== "rows") throw Error(JSON.stringify(result));
		expect(result.rows.map(({ case_id }) => case_id)).toEqual([
			"companion-child",
		]);
		const opening = await readFormOpeningAction(
			{
				...request,
				bound: ["companion-child"],
				parentChoices: { [parent]: ["companion-parent"] },
				androidLookup: [
					{
						moduleUuid: parent,
						receipt: parentReceipt,
						command: parentCommand,
					},
					...(childResult ? [{ moduleUuid: child, receipt, command }] : []),
				],
			},
			device,
		);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		expect(opening.projection.caseListLookupCounts).toEqual(
			childResult ? [2, 1] : [2],
		);
		const cases = restoreOpeningCases(opening.projection.cases);
		const chosen = cases.rows.find(
			({ case_id }) => case_id === "companion-child",
		);
		if (!chosen) throw Error("The signed opening omitted the selected member.");
		const store = createBlueprintDocStore();
		store.getState().load(saved);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			const faults: unknown[] = [];
			engine.setFaultReporter((_, error) => faults.push(error));
			await engine.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(chosen)],
				menuSelections: {
					[parent]: {
						caseType: "visit",
						cases: [{ caseId: "companion-parent" }],
					},
				},
				openedEntryKey: request.entry,
				heldEntryValues: opening.projection.resolvedEntries,
				caseListLookupCounts: opening.projection.caseListLookupCounts,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			if (faults.length) throw faults[0];
			expect(engine.store.getState()[report.uuid]?.value).toBe(
				childResult ? "Result 2:2:1" : "Result 1:2:-",
			);
			for (const [id, value] of [
				["unmatched_position", childResult ? "1" : ""],
				["matching_results", "1"],
				["one_result", childResult ? "-" : "2"],
			]) {
				const field = fields.find((item) => item.id === id);
				if (!field) throw Error(`The HQ form is missing ${id}.`);
				expect(String(engine.store.getState()[field.uuid]?.value ?? "")).toBe(
					value,
				);
			}
			expect(await engine.setValueAtAsync("/data/note", "Checked")).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: ["companion-child"] },
				request.entry,
			);
			if (!ready) throw Error("Preview could not prepare the visit.");
			const submitted = await submitFormAction(
				{
					...ready.mutation,
					formOpening: {
						run: request.run,
						module: child,
						evidence: opening.evidence,
					},
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(submitted.kind, JSON.stringify(submitted)).toBe("followup");
			const { rows: roster } = await pool.query(
				`SELECT case_id, case_name FROM cases
			 WHERE app_id=$1 AND project_id=$2 AND case_type IN ('visit', 'member')
			 ORDER BY case_id`,
				[app, project],
			);
			expect(roster).toEqual([
				{ case_id: "companion-child", case_name: "Juniper" },
				{ case_id: "companion-parent", case_name: "Cedar" },
				{ case_id: "unmatched-child", case_name: "Other child" },
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	["manual", "visitor", "held", "android", "open"],
	["calculated", "visitor", "held", "android", "open"],
	["calculated", "outreach", "held", "android", "open"],
	["calculated", "outreach_external", "held", "android", "open"],
	["Search", "outreach", "held", "android", "open"],
	["Search", "outreach", "claim", "android", "open"],
	["primary-only Search", "outreach", "held", "android", "refuse"],
	["Search", "outreach", "held", "web-apps", "list"],
	["Search", "outreach", "claim", "web-apps", "list"],
	["Search", "visitor", "claim", "web-apps", "claim refusals"],
	["Search", "visitor", "claim", "web-apps", "open"],
	["cleared Search", "visitor", "held", "web-apps", "open"],
	["cleared Search", "visitor", "claim", "android", "open"],
	["hidden Search", "visitor", "held", "web-apps", "open"],
	["empty starting Search", "visitor", "held", "android", "open"],
	["shortcut Search", "visitor", "held", "android", "open"],
] as const)(
	"a shared Advanced form's %s replacement of its primary record (%s, %s, %s) reaches %s",
	async (source, actualType, access, platform, outcome) => {
		const shared = testUuid("shared-primary-replacement");
		const replacement = "visitor-replacement";
		const shortcut = testUuid("shortcut-to-visits");
		const searching = source !== "manual" && source !== "calculated";
		const {
			app,
			pool,
			request,
			device: initialDevice,
			doc,
		} = await openPracticeForm(
			2,
			(blueprint) => {
				const [menu, visitorMenu] = blueprint.moduleOrder;
				const visit = blueprint.forms[blueprint.formOrder[menu][0]];
				const selections = visit.caseSelections;
				const primary = selections?.findLast(
					({ source }) => source.kind === "choose",
				);
				if (!selections || !primary)
					throw new Error("The visit needs its own choice.");
				const visitors = blueprint.modules[visitorMenu];
				visitors.caseType = "visitor";
				visitors.caseListConfig = caseListConfig([
					{ field: "case_name", header: "Visitor" },
				]);
				blueprint.caseTypes?.push({ name: "visitor", properties: [] });
				if (searching || actualType === "outreach")
					blueprint.caseTypes?.push({ name: "outreach", properties: [] });
				if (searching) {
					blueprint.appSettings.runsOnlyOn = platform;
					if (source === "cleared Search" && access === "held")
						visitors.caseListConfig.calculatedSorts = [
							orderThatCanFail("visitor", "case_name"),
						];
					if (source === "Search" && actualType === "visitor") {
						// This list normally asks for a person first. The shared
						// form uses it directly after its own independent choice.
						visitors.caseListMenuItem = { label: "All visitors" };
						visitors.parentCaseModuleUuid = menu;
					}
					const defaults = new Map([
						["cleared Search", "other-visitor"],
						["hidden Search", replacement],
						["empty starting Search", ""],
					]);
					const start = defaults.get(source);
					visitors.caseListConfig.additionalCaseTypes = ["outreach"];
					visitors.caseListConfig.searchInputs = [
						simpleSearchInputDef(
							testUuid("visitor-id"),
							"case_id",
							"Visitor ID",
							"text",
							"case_id",
							{
								...(start !== undefined && { default: term(literal(start)) }),
								...(source === "hidden Search" && {
									hidden: true,
									matching: "project-space",
								}),
							},
						),
					];
					if (source === "hidden Search")
						visitors.caseListConfig.searchInputs.push(
							simpleSearchInputDef(
								testUuid("hidden-visitor-name"),
								"name",
								"Name",
								"text",
								"case_name",
								{
									default: term(literal("Replacement visitor")),
									hidden: true,
									matching: "project-space",
								},
							),
						);
					if (source === "empty starting Search")
						visitors.caseListConfig.searchInputs.push(
							hiddenSearchInputDef(
								testUuid("visitor-note"),
								"visitor_note",
								"Note",
								term(literal("")),
							),
						);
					visitors.caseSearchConfig = {
						// Web Apps opens Search first when the workflow is omitted.
						...(platform === "android" && { workflow: "listFirst" }),
						...(source === "primary-only Search" && {
							resultRecordTypes: "primary-only",
						}),
					};
				}
				blueprint.forms[shared] = {
					uuid: shared,
					id: "shared_primary_replacement",
					name: "Visit a visitor",
					type: visit.type,
					shadowOf: {
						form: visit.uuid,
						selections: selections.map((choice) => ({
							kind: "replace",
							selection: choice.uuid,
							caseType: choice === primary ? "visitor" : choice.caseType,
							source:
								choice !== primary
									? choice.source
									: source === "manual" || searching
										? { kind: "choose", module: visitorMenu }
										: { kind: "expression", value: term(literal(replacement)) },
						})),
					},
				};
				blueprint.formOrder[menu].push(shared);
				blueprint.fieldOrder[shared] = [];
				if (source === "shortcut Search") {
					blueprint.modules[shortcut] = {
						uuid: shortcut,
						id: "visit_shortcut",
						name: "Visit shortcut",
						formsFromMenu: { menuUuid: menu },
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Person" },
						]),
					};
					blueprint.moduleOrder.push(shortcut);
					blueprint.formOrder[shortcut] = [];
				}
			},
			false,
			platform === "web-apps" ? webAppsDevice() : androidDevice(),
			(pool, app) =>
				pool.query(
					`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
					 VALUES ($1,$2,$3,$4,'Replacement visitor','open',$5,'{}')`,
					[
						app,
						project,
						replacement,
						actualType,
						access === "held" ? member.id : "another-worker",
					],
				),
		);
		let device = initialDevice;
		if (source === "hidden Search") {
			// The project space supplies the hidden name field's matcher.
			const target = { kind: "local" } as const;
			const settings = await setPreviewSearchSettings(
				{ appId: app, projectId: project },
				member.id,
				target,
				"0",
				{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
			);
			if (settings.kind !== "saved") throw new Error(JSON.stringify(settings));
			device = {
				...initialDevice,
				searchConfiguration: {
					target,
					revision: resolvePreviewSearchFacts(settings.catalog, target)
						.revision,
				},
			};
		}
		const launch = {
			...request,
			form: shared,
			module: source === "shortcut Search" ? shortcut : request.module,
			entry: testUuid("replacement-entry"),
		};
		const initial = await readFormOpeningAction(launch, device);
		let opened = initial;
		for (const caseId of source === "manual"
			? ["training-1", replacement]
			: ["training-1"]) {
			if (opened.kind !== "opening" || !opened.next)
				throw new Error(JSON.stringify(opened));
			opened = await readFormOpeningAction(
				{
					...launch,
					previous: opened.evidence,
					choice: { selection: opened.next.selectionUuid, caseId },
				},
				device,
			);
		}
		if (searching) {
			if (opened.kind !== "opening" || !opened.next)
				throw new Error("Expected the replacement choice.");
			const previous = opened.evidence;
			const selection = opened.next.selectionUuid;
			const moduleUuid = opened.next.moduleUuid;
			expect(moduleUuid).toBe(doc.moduleOrder[1]);
			const answers: { name: string; value: string }[] =
				source === "cleared Search"
					? []
					: source === "empty starting Search"
						? [{ name: "visitor_note", value: "" }]
						: [{ name: "case_id", value: replacement }];
			if (source === "hidden Search")
				answers.push({ name: "name", value: "Replacement visitor" });
			const result = { moduleUuid, answers, caseType: actualType };
			const choose = (search?: typeof result) =>
				readFormOpeningAction(
					{
						...launch,
						previous,
						choice: { selection, caseId: replacement, search },
					},
					device,
				);
			if (
				source === "cleared Search" ||
				source === "hidden Search" ||
				source === "empty starting Search"
			) {
				// Verify the screen offers this row before handing it to the form.
				const blueprint = hydratePersistedBlueprint(doc);
				const chosenCaseIds = opened.next.chosenCaseIds;
				const search = (submitted: typeof answers, submission: string) =>
					loadCasesAction({
						appId: app,
						moduleUuid,
						caseType: "visitor",
						blueprint,
						caseListConfig: blueprint.modules[moduleUuid].caseListConfig,
						device,
						search: true,
						previewRun: launch.run,
						searchSubmission: testUuid(submission),
						inputValues: Object.fromEntries(
							submitted.map(({ name, value }) => [name, value]),
						),
						chosenCaseIds,
						page: { offset: 0, limit: 10 },
					});
				if (source === "empty starting Search") {
					// Android counts the untouched ID node. No visitor has an
					// empty ID, so even a case on the device cannot be picked.
					const untouched = [{ name: "case_id", value: "" }, ...answers];
					expect(await search(untouched, "visitor-untouched")).toMatchObject({
						kind: "empty",
						constraintSource: "worker-search",
					});
					expect(await choose({ ...result, answers: untouched })).toEqual({
						kind: "reopen",
						message: FORM_RECORDS_CHANGED,
					});
					// Clearing just the ID drops that node. The worker can
					// choose the visitor with the untouched blank note.
				}
				const results = await search(answers, "visitor-search");
				if (results.kind !== "rows") throw new Error(JSON.stringify(results));
				expect(results.rows).toMatchObject([
					{ case_id: replacement, heldOnDevice: access === "held" },
				]);
				if (source === "cleared Search" && access === "held") {
					// Rechecking this choice must still apply the submitted Search
					// without evaluating its display order again.
					await pool.query(
						`UPDATE cases SET case_name='Changed'
						 WHERE app_id=$1 AND project_id=$2 AND case_id=$3`,
						[app, project, replacement],
					);
					expect(await search(answers, "changed-visitor")).toMatchObject({
						kind: "data-refused",
						reason: { kind: "negative-list-wait" },
					});
				}
			}
			if (source === "cleared Search") {
				expect(
					await choose({
						...result,
						answers: [{ name: "case_id", value: "other-visitor" }],
					}),
				).toMatchObject({ kind: "reopen" });
			}
			if (source === "hidden Search") {
				const refused = { kind: "reopen", message: FORM_RECORDS_CHANGED };
				expect(await choose({ ...result, answers: [answers[0]] })).toEqual(
					refused,
				);
				expect(
					await choose({
						...result,
						answers: [answers[0], { name: "name", value: "Another" }],
					}),
				).toEqual(refused);
				// Web Apps' Clear button resets every hidden widget together.
				expect(await choose({ ...result, answers: [] })).toMatchObject({
					kind: "opening",
					projection: { primaryCaseIds: [replacement] },
				});
			}
			if (access === "claim") {
				// Seeing a result doesn't bring it into the worker's restore.
				expect(await choose(result)).toMatchObject({ kind: "reopen" });
				const choice = { selection, caseId: replacement, search: result };
				const claimRequest = { ...launch, previous, choice };
				// Prove that rejected requests leave the same opening usable.
				// The other journey carries a first-time claim through submission.
				if (outcome === "claim refusals") {
					// The ordinary menu still needs its parent. Only the signed
					// picker can supply this Search without a menu selection.
					expect(
						await claimSearchedCasesAction({
							appId: app,
							device,
							caseIds: [replacement],
							sources: [{ moduleUuid, answers, caseIds: [replacement] }],
							prior: [],
						}),
					).toMatchObject({ kind: "refused" });
					if (initial.kind !== "opening" || !initial.next)
						throw new Error("Expected the earlier person choice.");
					const differentChoice = (change: Partial<typeof choice>) => ({
						...claimRequest,
						choice: { ...choice, ...change },
					});
					for (const invalid of [
						{ ...claimRequest, run: testUuid("stale-run") },
						{ ...claimRequest, previous: initial.evidence },
						differentChoice({ selection: initial.next.selectionUuid }),
						differentChoice({ caseId: "protected-other-worker" }),
						differentChoice({
							search: {
								...result,
								answers: [{ name: "case_id", value: "other-visitor" }],
							},
						}),
						differentChoice({ search: { ...result, caseType: "outreach" } }),
						differentChoice({
							search: { ...result, moduleUuid: launch.module },
						}),
					]) {
						expect(
							await claimFormSearchResultAction(invalid, device),
						).toMatchObject({ kind: "refused" });
					}
					const claims = await pool.query(
						`SELECT case_id FROM cases WHERE app_id=$1 AND case_type='commcare-case-claim'`,
						[app],
					);
					expect(claims.rows).toEqual([]);
				}
				const claim = await claimFormSearchResultAction(claimRequest, device);
				expect(claim, JSON.stringify(claim)).toMatchObject({
					kind: "claimed",
					created: [replacement],
				});
				if (outcome === "claim refusals") return;
			}
			if (actualType === "outreach")
				expect(await choose()).toMatchObject({ kind: "reopen" });
			if (access === "held" && outcome === "open" && source === "Search") {
				expect(
					await choose({ ...result, moduleUuid: launch.module }),
				).toMatchObject({ kind: "reopen" });
				expect(await choose({ ...result, caseType: "visitor" })).toMatchObject({
					kind: "reopen",
				});
				expect(
					await choose({
						...result,
						answers: [{ name: "case_id", value: "other-visitor" }],
					}),
				).toMatchObject({ kind: "reopen" });
			}
			opened = await choose(result);
			if (outcome === "refuse") {
				expect(opened).toMatchObject({ kind: "reopen" });
				return;
			}
			if (outcome === "list") {
				expect(opened).toMatchObject({
					kind: "record-not-selectable",
					refused: "form-step",
					menu: moduleUuid,
					searchRewind: true,
				});
				return;
			}
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
			// Restore from the signature alone. Reusing the pre-claim data
			// section would lose the new record when the form submits.
			opened = await readFormOpeningAction(
				{ ...launch, previous: opened.evidence, restore: true },
				device,
			);
			expect(opened).toMatchObject({
				kind: "opening",
				projection: {
					choices: [
						{ caseId: "training-1" },
						{ caseId: replacement, selection },
					],
					cases: {
						rows: expect.arrayContaining([
							expect.objectContaining({
								case_id: replacement,
								case_type: actualType,
							}),
						]),
					},
				},
			});
		}
		if (opened.kind !== "opening" || opened.next)
			throw new Error(JSON.stringify(opened));
		expect(opened.projection.primaryCaseIds).toEqual([replacement]);
		const note = Object.values(doc.fields).find((field) => field.id === "note");
		if (!note) throw new Error("The visit needs a note.");
		expect(
			await submitFormAction(
				{
					kind: "followup",
					caseIds: [replacement],
					entryKey: launch.entry,
					formUuid: shared,
					attachmentRefs: [],
					formOpening: {
						run: launch.run,
						module: launch.module,
						evidence: opened.evidence,
					},
					operationAnswers: {
						root: [{ fieldUuid: note.uuid, value: "Visit completed" }],
						repeats: [],
					},
				},
				app,
				launch.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
			),
		).toMatchObject({ kind: "followup" });
		const result = await pool.query(
			`SELECT case_id, properties->>'second_note' AS note
			 FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id IN ('training-2', $3)
			 ORDER BY case_id`,
			[app, project, replacement],
		);
		expect(result.rows).toEqual([
			{ case_id: "training-2", note: null },
			{ case_id: replacement, note: "Visit completed" },
		]);
	},
);

it.each([
	["automatic", "close"],
	["shared", "close"],
	["automatic", "close-only"],
	["shared", "close-only"],
	["automatic", "property"],
	["shared", "property"],
	["automatic", "native-property"],
	["shared", "native-property"],
	["automatic", "native-absent"],
	["shared", "native-absent"],
	["automatic", "retype"],
	["shared", "retype"],
] as const)(
	"signed %s Advanced routes apply a %s to the actual opening record of another type",
	async (route, change) => {
		const shared = testUuid("shared-direct-selection");
		const closes = change === "close" || change === "close-only";
		const readsCloseType = route === "shared" && change === "close";
		const alternate = "visitor";
		const actual = "visitor-opened";
		const { app, pool, request, device, doc } = await openPracticeForm(
			3,
			(blueprint) => {
				const [menu, another] = blueprint.moduleOrder;
				const visit = blueprint.forms[blueprint.formOrder[menu][0]];
				const choices = visit.caseSelections;
				const first = choices?.find((row) => row.tag === "first");
				const earlier = visit.caseOperations?.find(
					(action) =>
						action.action === "update" && action.id === "update_first",
				);
				if (
					!choices ||
					!first ||
					earlier?.action !== "update" ||
					earlier.target.kind !== "expression"
				)
					throw new Error(
						"The Advanced visit needs two choices and two writes.",
					);
				const target = earlier.target;
				const absent = testUuid("native-irrelevant-first-note");
				if (change === "native-absent") {
					const note = Object.values(blueprint.fields).find(
						(field) => field.id === "note",
					);
					if (note?.kind !== "text")
						throw new Error("Expected the visit's Notes question.");
					blueprint.fields[absent] = {
						...note,
						uuid: absent,
						id: "absent_note",
						relevant: matchNone(),
					};
					blueprint.fieldOrder[visit.uuid].push(absent);
				}
				visit.caseOperations = visit.caseOperations?.map((action) => {
					if (action !== earlier) return action;
					if (change.startsWith("native-")) {
						return {
							...earlier,
							placement: { kind: "advanced", tag: first.tag },
							...(change === "native-absent" && {
								writes: [
									{
										property: "first_note",
										value: term({ kind: "field", uuid: absent }),
									},
								],
							}),
						};
					}
					const id = closes ? "close_first" : "update_first";
					const placement = {
						kind: "save-to-case",
						path: ["nova_operations", id],
						directSelectionId: true,
						...(change === "close-only" && { noImplicitUpdate: true as const }),
						...(change === "retype" && { noRetypeKeyGuard: true as const }),
					} as const;
					if (closes)
						return {
							action: "close",
							id,
							uuid: earlier.uuid,
							caseType: earlier.caseType,
							target,
							placement: { ...placement, path: [...placement.path] },
						};
					return {
						...earlier,
						placement: { ...placement, path: [...placement.path] },
						...(change === "retype" && {
							retype: earlier.caseType,
							writes: [],
						}),
					};
				});

				if (readsCloseType) {
					// A later block on the second person reads the first block's
					// generated update, even though the first choice was a visitor.
					const person = blueprint.caseTypes?.find(
						({ name }) => name === "person",
					);
					if (!person) throw new Error("Missing the person case type.");
					person.properties.push({
						name: "closed_case_type",
						label: proseText("Closed case type"),
					});
					const leaf = term({
						kind: "form-node",
						node: {
							kind: "form-case-effect",
							operation: earlier.uuid,
							facet: { role: "property", name: "case_type" },
						},
						spelling: "absolute",
					});
					visit.caseOperations?.push({
						action: "update",
						id: "record_type",
						uuid: testUuid("record-first-close-type"),
						caseType: "person",
						target: { kind: "session" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "record_type"],
						},
						writes: [
							{
								property: "closed_case_type",
								value: concat(
									{ kind: "call", fn: "string", args: [leaf] },
									term(literal("/")),
									count(leaf),
								),
							},
						],
					});
				}
				blueprint.caseTypes?.push({ name: alternate, properties: [] });
				const incoming = Object.values(blueprint.forms).find(
					(form) => form.name === "Open the assigned pair",
				)?.formLinks?.[0];
				if (route === "automatic" && incoming?.datums)
					incoming.datums = incoming.datums.filter(
						({ name }) =>
							name.kind !== "form-selection" || name.selection !== first.uuid,
					);
				if (route === "automatic") {
					first.source = { kind: "expression", value: term(literal(actual)) };
				} else {
					blueprint.modules[another].caseType = alternate;
					blueprint.modules[another].caseListConfig = caseListConfig([
						{ field: "case_name", header: "Visitor" },
					]);
					blueprint.forms[shared] = {
						uuid: shared,
						name: "Shared visits",
						id: "shared_visits",
						type: visit.type,
						shadowOf: {
							form: visit.uuid,
							selections: choices.map((choice) => ({
								kind: "replace",
								selection: choice.uuid,
								caseType: choice === first ? alternate : choice.caseType,
								source:
									choice === first
										? { kind: "choose", module: another }
										: choice.source,
							})),
						},
					};
					blueprint.formOrder[menu].push(shared);
					blueprint.fieldOrder[shared] = [];
				}
			},
			false,
			androidDevice(),
			(pool, app) =>
				pool.query(
					`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
				 VALUES ($1,$2,$3,$4,'Visitor reached through the entry','open',$5,
						 CASE WHEN $6 THEN '{"first_note":"Prior note"}'::jsonb ELSE '{}'::jsonb END),
				 ($1,$2,'visitor-absent',$4,'Visitor outside the entry','open',$5,'{}')`,
					[
						app,
						project,
						actual,
						alternate,
						member.id,
						change === "native-absent",
					],
				),
		);
		if (closes) {
			// The close can also write the original form's type. Check the
			// physical form, including when a shared choice supplies another ID.
			const nextDoc = hydratePersistedBlueprint(doc);
			if (readsCloseType)
				expect(
					evaluateCommit({
						nextDoc,
						lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
					}),
				).toEqual({ ok: true });
			const hq = expandDoc(nextDoc);
			const source = hq._attachments[`${hq.modules[0].forms[0].unique_id}.xml`];
			if (typeof source !== "string") throw new Error("Missing visit XForm");
			const head = onlyXml(xmlChildren(readXmlEvidence(source), "head"));
			const model = onlyXml(
				head.children.filter((node) => node.name === "model"),
			);
			const binds = xmlChildren(model, "bind").map((node) => node.attributes);
			const block = "/data/nova_operations/close_first/case";
			expect(binds.some((row) => row.nodeset === `${block}/@case_id`)).toBe(
				true,
			);
			expect(
				binds
					.filter((row) => row.nodeset === `${block}/update/case_type`)
					.map((row) => xpathEvidence(row.calculate)),
			).toEqual(change === "close" ? [xpathEvidence("'person'")] : []);
			if (readsCloseType) {
				const leaf = `${block}/update/case_type`;
				const saved =
					"/data/nova_operations/record_type/case/update/closed_case_type";
				expect(
					binds
						.filter((row) => row.nodeset === saved)
						.map((row) => xpathEvidence(row.calculate)),
				).toEqual([
					xpathEvidence(`concat(string(${leaf}), '/', count(${leaf}))`),
				]);
			}
		}
		const launch = {
			...request,
			entry: testUuid("named-direct-selection-entry"),
			form: route === "shared" ? shared : request.form,
		};
		let opened = await readFormOpeningAction(launch, device);
		for (const id of route === "shared"
			? [actual, "training-2"]
			: ["training-2"]) {
			if (opened.kind !== "opening" || !opened.next)
				throw new Error(JSON.stringify(opened));
			opened = await readFormOpeningAction(
				{
					...launch,
					previous: opened.evidence,
					choice: { selection: opened.next.selectionUuid, caseId: id },
				},
				device,
			);
		}
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const note = Object.values(doc.fields).find((field) => field.id === "note");
		if (!note) throw new Error("The visit needs a note.");
		const readEarlier = async () =>
			(
				await pool.query<{ earlier: string }>(
					"SELECT properties->>'first_note' AS earlier FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id='training-2'",
					[app, project],
				)
			).rows[0].earlier;
		const finalCaseEarlier = await readEarlier();
		const submitted = await submitFormAction(
			{
				kind: "followup",
				caseIds: ["training-2"],
				entryKey: launch.entry,
				formUuid: launch.form,
				attachmentRefs: [],
				formOpening: {
					run: launch.run,
					module: launch.module,
					evidence: opened.evidence,
				},
				operationAnswers: {
					root: [
						{ fieldUuid: note.uuid, value: "Visit completed" },
						...(change === "native-absent"
							? [
									{
										fieldUuid: testUuid("native-irrelevant-first-note"),
										value: "",
										absent: true as const,
									},
								]
							: []),
					],
					repeats: [],
				},
			},
			app,
			launch.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			launch.run,
		);
		expect(submitted.kind, JSON.stringify(submitted)).toBe("followup");
		const { rows } = await pool.query(
			`SELECT case_id, status, case_type, properties->>'second_note' AS note, properties->>'first_note' AS earlier,
			 properties->>'closed_case_type' AS observed FROM cases
			 WHERE app_id=$1 AND project_id=$2 AND case_id IN ('training-2', $3, 'visitor-absent') ORDER BY case_id`,
			[app, project, actual],
		);
		expect(rows).toEqual([
			{
				case_id: "training-2",
				status: "open",
				case_type: "person",
				note: "Visit completed",
				earlier: finalCaseEarlier,
				observed: readsCloseType ? "person/1" : null,
			},
			{
				case_id: "visitor-absent",
				status: "open",
				case_type: alternate,
				note: null,
				earlier: null,
				observed: null,
			},
			{
				case_id: actual,
				status: closes ? "closed" : "open",
				case_type:
					change === "retype" || change === "close" ? "person" : alternate,
				note: null,
				observed: null,
				earlier: change.endsWith("property")
					? "Visit completed"
					: change === "native-absent"
						? "Prior note"
						: null,
			},
		]);
	},
);

it("rejects an over-limit bound selection before reading the signed worker restore", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed selection secret");
	const app = "signed-bound-selection";
	const doc = buildDoc({
		appId: app,
		caseTypes: ["person", "visitor", "facility"].map((name) => ({
			name,
			properties: [],
		})),
		modules: [
			{
				name: "Visits",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					additionalCaseTypes: ["visitor"],
				},
				forms: [
					{
						name: "Follow up",
						type: "followup",
						fields: [{ kind: "text", id: "note", label: "Note" }],
					},
				],
			},
			{
				name: "Visitors",
				caseType: "visitor",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit visitor",
						type: "followup",
						fields: [{ kind: "text", id: "name", label: "Name" }],
					},
				],
			},
		],
	});
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	await h.seedProjectMember(member.id, project, "viewer");
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'training-1','person','First record','open',$3,'{}'),
		       ($1,$2,'training-2','person','Second record','open',$3,'{}'),
		       ($1,$2,'visiting','visitor','Visitor','open',$3,'{}'),
		       ($1,$2,'building','facility','Building','open',$3,'{}')`,
		[app, project, member.id],
	);
	const module = doc.moduleOrder[0];
	const opening = {
		app,
		module,
		form: doc.formOrder[module][0],
		entry: testUuid("review-with-a-bound-selection"),
		run: testUuid("bound-selection-run"),
		blueprintDigest: await blueprintRevisionDigest(doc),
	};
	const device = webAppsDevice();
	const readRestore = vi.spyOn(
		PostgresCaseStore.prototype,
		"readDeviceCaseDatabase",
	);
	try {
		expect(
			await readFormOpeningAction(
				{ ...opening, bound: ["training-1", "training-2"] },
				device,
			),
		).toEqual({ kind: "record-unavailable" });
		expect(readRestore).not.toHaveBeenCalled();
		const allowed = await readFormOpeningAction(
			{ ...opening, bound: ["training-2"] },
			device,
		);
		expect(allowed.kind).toBe("opening");
		if (allowed.kind !== "opening")
			throw new Error("Expected a signed opening.");
		expect(allowed.projection.primaryCaseIds).toEqual(["training-2"]);
		expect(readRestore).toHaveBeenCalledTimes(1);
		const visitor = await readFormOpeningAction(
			{ ...opening, bound: ["visiting"] },
			device,
		);
		expect(visitor).toMatchObject({
			kind: "opening",
			projection: { primaryCaseIds: ["visiting"] },
		});
		expect(
			await readFormOpeningAction({ ...opening, bound: ["building"] }, device),
		).toEqual({ kind: "record-unavailable" });
	} finally {
		readRestore.mockRestore();
	}
});

async function signedPatientClosures(
	committed: BlueprintDoc,
	device: PreviewDevice,
	module: Uuid,
	close: Uuid,
	parentChoices?: Record<string, string[]>,
) {
	const app = committed.appId;
	const run = v7();
	const generation = v7();
	const blueprintDigest = await blueprintRevisionDigest(committed);
	const request = { app, module, run, blueprintDigest };
	const closePatient = async (caseId: string, previous?: string) => {
		const entry = v7();
		const opened = await readFormOpeningAction(
			{
				...request,
				entry,
				parentChoices,
				form: close,
				bound: [caseId],
				...(previous && { receiptRange: { generation, last: previous } }),
			},
			device,
		);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const saved = await submitFormAction(
			{
				kind: "close",
				formUuid: close,
				caseIds: [caseId],
				entryKey: entry,
				formOpening: { module, run, evidence: opened.evidence },
				attachmentRefs: [],
				operationAnswers: { root: [], repeats: [] },
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			undefined,
			generation,
		);
		if (saved.kind !== "close" || !saved.caseDatabasePatch)
			throw new Error(JSON.stringify(saved));
		expect(saved.caseDatabasePatch.rows).toContainEqual(
			expect.objectContaining({ case_id: caseId, status: "closed" }),
		);
		return {
			entry,
			opening: opened.projection,
			caseIds: saved.caseIds,
			patch: saved.caseDatabasePatch,
		};
	};
	return { generation, request, closePatient };
}

it.each(["android", "web-apps"] as const)(
	"checks the Home selection after Previous closes the selected patient on %s",
	async (platform) => {
		const app = "signed-previous-home";
		const built = buildDoc({
			appId: app,
			caseTypes: [{ name: "patient", properties: [] }],
			modules: (["close", "followup"] as const).map((type) => ({
				name: type === "close" ? "Closures" : "Visits",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: type === "close" ? "Close patient" : "Follow up",
						type,
						postSubmit: type === "close" ? "previous" : "app_home",
						fields: [{ kind: "text", id: "notes", label: "Notes" }],
					},
				],
			})),
		});
		const [supplier, visits] = built.moduleOrder;
		const listing = testUuid("visits-shortcut");
		const doc = editDoc(built, (doc) => {
			doc.modules[supplier].formsInMenuAbove = true;
			doc.modules[visits].formsInMenuAbove = true;
			doc.modules[listing] = {
				uuid: listing,
				id: "visit_shortcut",
				name: "Visit shortcut",
				formsFromMenu: { menuUuid: visits },
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
			};
			doc.moduleOrder.push(listing);
			doc.formOrder[listing] = [];
		});
		const [close] = doc.formOrder[supplier];
		const [followup] = doc.formOrder[visits];
		const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
		const { device, committed } = await seedSignedApp(
			app,
			doc,
			platform === "android" ? androidDevice() : webAppsDevice(),
		);
		expect(projectPreviousTask(committed, close)).toMatchObject({
			destination: { kind: "home" },
			retainedSelections: [
				{
					moduleUuid: supplier,
					cardinality: "one",
					source: "form-records",
					alsoSupplies: [visits, listing],
				},
			],
		});
		await h.pool().query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'earlier','patient','Earlier patient','open',$3,'{}'),
			       ($1,$2,'selected','patient','Selected patient','open',$3,'{}'),
			       ($1,$2,'available','patient','Available patient','open',$3,'{}')`,
			[app, project, member.id],
		);
		const { generation, request, closePatient } = await signedPatientClosures(
			committed,
			device,
			supplier,
			close,
		);
		const earlier =
			platform === "android" ? await closePatient("earlier") : undefined;
		const {
			entry: last,
			opening,
			caseIds,
			patch,
		} = await closePatient("selected", earlier?.entry);
		const task = resolvePreviousTask({
			doc: committed,
			formUuid: close,
			platform,
			submittedCaseIds: caseIds,
			selections: {},
			entryChoices: openingEntryChoices(opening),
			caseDatabase: overlayCaseDatabasePatch(
				restoreOpeningCases(opening.cases),
				patch,
			),
		});
		expect(task.destination).toEqual({ kind: "home" });
		const selection = previewMenuCaseContext(
			previewMenuSourceOf(committed),
			visits,
			task.selections,
		).selectedCase;
		const next = {
			...request,
			module: visits,
			form: followup,
			receiptRange: { generation, last },
		};
		const unavailable = { kind: "record-unavailable" };
		if (platform === "web-apps") {
			expect(selection).toBeUndefined();
			const open = (caseId: string, firstMenuSupplier?: Uuid) =>
				readFormOpeningAction(
					{ ...next, entry: v7(), bound: [caseId], firstMenuSupplier },
					device,
				);
			expect(await open("selected")).toMatchObject(unavailable);
			expect(await open("selected", supplier)).toMatchObject(unavailable);
			expect(await open("available")).toMatchObject({
				kind: "opening",
				projection: { complete: true, primaryCaseIds: ["available"] },
			});
			return;
		}
		expect(selection).toMatchObject({
			firstMenuSupplier: supplier,
			cases: [{ caseId: "selected" }],
		});
		if (!selection || !earlier)
			throw new Error(
				"Expected the retained Home selection and both receipts.",
			);
		const resume = (bound: string[], receiptRange = next.receiptRange) =>
			readFormOpeningAction(
				{
					...next,
					entry: v7(),
					firstMenuSupplier: selection.firstMenuSupplier,
					bound,
					receiptRange,
				},
				device,
			);
		// Both closed records exist in the journal. Only the last submission
		// can supply Home, even if the request stops at a real earlier receipt.
		expect(await resume(["earlier"])).toMatchObject(unavailable);
		expect(
			await resume(["earlier"], { generation, last: earlier.entry }),
		).toMatchObject(unavailable);
		const bound = selection.cases.map(({ caseId }) => caseId);
		expect(await resume(bound, { generation: v7(), last })).toMatchObject({
			kind: "reopen",
		});
		const expected = {
			kind: "opening",
			projection: {
				complete: true,
				firstMenuSupplier: supplier,
				primaryCaseIds: ["selected"],
			},
		};
		expect(await resume(bound)).toMatchObject(expected);
		// The shortcut lists the same form using its own case list.
		const listed = previewMenuCaseContext(
			previewMenuSourceOf(committed),
			listing,
			task.selections,
		).selectedCase;
		if (!listed) throw new Error("The shortcut lost the Home selection.");
		expect(
			await readFormOpeningAction(
				{
					...next,
					module: listing,
					entry: v7(),
					firstMenuSupplier: listed.firstMenuSupplier,
					bound: listed.cases.map(({ caseId }) => caseId),
				},
				device,
			),
		).toMatchObject(expected);
	},
);

it.each([
	"Previous on Home",
	"Previous on a parent menu",
	"module",
	"automatic link",
	"app_home",
	"firstMenu",
] as const)(
	"checks the retained menu case after a patient closes on Android (%s)",
	async (route) => {
		const app = "signed-menu-case";
		const root = testUuid("patient-menu");
		const visits = testUuid("visit-menu");
		const close = testUuid("patient-close");
		const review = testUuid("patient-review");
		const followup = testUuid("patient-followup");
		const source = route === "module" ? visits : root;
		const built = buildDoc({
			appId: app,
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [root, visits].map((uuid) => ({
				uuid,
				name: uuid === root ? "Patients" : "Visits",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					...(uuid === source
						? [
								{
									uuid: close,
									name: "Close patient",
									type: "close" as const,
									fields: [
										{ kind: "text" as const, id: "reason", label: "Reason" },
									],
								},
							]
						: []),
					{
						uuid: uuid === root ? review : followup,
						name: uuid === root ? "Review patient" : "Follow up",
						type: "followup",
						postSubmit: "app_home",
						fields: [{ kind: "text", id: "note", label: "Note" }],
					},
				],
			})),
		});
		const doc = editDoc(built, (doc) => {
			if (route !== "Previous on a parent menu")
				doc.modules[root].formsInMenuAbove = true;
			if (
				route === "automatic link" ||
				route === "app_home" ||
				route === "firstMenu"
			)
				doc.modules[visits].formsInMenuAbove = true;
			else doc.modules[visits].parentModuleUuid = root;
			if (route === "automatic link")
				doc.forms[close].formLinks = [
					{
						uuid: testUuid("open-followup"),
						target: { type: "form", moduleUuid: visits, formUuid: followup },
					},
				];
			else
				doc.forms[close].postSubmit =
					route === "Previous on Home" || route === "Previous on a parent menu"
						? "previous"
						: route;
		});
		const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
		const { device, committed, context } = await seedSignedApp(
			app,
			doc,
			androidDevice(),
		);
		await h.pool().query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'selected','patient','Selected patient','open',$3,'{}')`,
			[app, project, member.id],
		);
		const { generation, request, closePatient } = await signedPatientClosures(
			committed,
			device,
			source,
			close,
		);
		const {
			entry: last,
			opening,
			patch,
			caseIds,
		} = await closePatient("selected");
		const caseDatabase = overlayCaseDatabasePatch(
			restoreOpeningCases(opening.cases),
			patch,
		);
		const input = {
			doc: committed,
			formUuid: close,
			routeMenuUuid: source,
			session: previewSessionValues(context.identity, device),
			usercase: context.identity.usercase,
			sessionDatums: new Map(
				Object.entries(opening.sessionData).map(([id, value]) => [
					id,
					{ value },
				]),
			),
			caseDatabase,
		};
		const frame = evaluateAfterSubmit({ input }).at(-1);
		const open = (module: Uuid, bound: string[], firstMenuSupplier?: Uuid) =>
			readFormOpeningAction(
				{
					...request,
					module,
					form: module === root ? review : followup,
					entry: v7(),
					bound,
					firstMenuSupplier,
					receiptRange: { generation, last },
				},
				device,
			);
		if (route === "app_home" || route === "firstMenu") {
			// No frame and a fresh first menu both let the selection go.
			expect(frame).toEqual(
				route === "app_home"
					? undefined
					: { kind: "post-submit", destination: "firstMenu" },
			);
			const refused = { kind: "record-unavailable" };
			expect(await open(root, caseIds.slice())).toMatchObject(refused);
			expect(await open(visits, caseIds.slice(), root)).toMatchObject(refused);
			return;
		}
		const menus = previewMenuSourceOf(committed);
		let selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
		if (route === "automatic link") {
			const link = frame && frameChoiceEntry(frame);
			if (!link) throw new Error("Expected the follow-up link.");
			const projected = projectTargetCaseSelections(input, close, link);
			expect(projected).toMatchObject([
				{
					moduleUuid: root,
					caseId: "selected",
					destinationConsumers: [visits],
				},
			]);
			selections = previewMenuSelectionsAfterTargetCases(menus, {}, projected);
		} else if (route === "module") {
			expect(frame).toEqual({ kind: "post-submit", destination: "module" });
			selections = selectionsForStaticModuleTask(
				committed,
				visits,
				{},
				input.sessionDatums,
				caseDatabase,
			);
		} else {
			expect(frame).toEqual({ kind: "post-submit", destination: "previous" });
			const task = resolvePreviousTask({
				doc: committed,
				formUuid: close,
				platform: device.platform,
				submittedCaseIds: caseIds,
				selections: {},
				caseDatabase,
			});
			expect(task.destination).toEqual(
				route === "Previous on Home"
					? { kind: "home" }
					: { kind: "menu", moduleUuid: root },
			);
			selections = task.selections;
		}
		const resume = async (module: Uuid, supplier?: Uuid) => {
			const held = previewMenuCaseContext(
				menus,
				module,
				selections,
			).selectedCase;
			if (!held) throw new Error("Expected the retained patient.");
			expect(held.firstMenuSupplier).toBe(supplier);
			const bound = held.cases.map(({ caseId }) => caseId);
			expect(bound).toEqual(["selected"]);
			expect(await open(module, bound, held.firstMenuSupplier)).toMatchObject({
				kind: "opening",
				projection: { complete: true, primaryCaseIds: ["selected"] },
			});
		};
		if (route === "Previous on Home") await resume(root);
		// A regular submenu inherits from its parent. A shared Home datum
		// names the menu that supplied it, including on a static return.
		await resume(
			visits,
			route === "Previous on a parent menu" ? undefined : root,
		);
	},
);

it("keeps the Android Register return after closing a patient only on the list that opened the form", async () => {
	await signedRegisterReturn("list");
});

it("keeps the Android Register return after closing a patient through Back to a sibling form on Home", async () => {
	await signedRegisterReturn("home");
});

async function signedRegisterReturn(route: "list" | "home") {
	const app = "signed-register-return";
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const built = buildDoc({
		appId: app,
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Intake",
				caseType: "patient",
				caseListConfig: list(),
				forms: [
					{
						name: "Register patient",
						type: "registration",
						closeCondition: matchAll(),
						postSubmit: "app_home",
						fields: [
							{
								kind: "text",
								id: "patient_name",
								label: "Name",
								caseWrite: { caseType: "patient", property: "case_name" },
							},
						],
					},
				],
			},
			...["Visits", "Check-ins", "Reviews"].map((name) => ({
				name,
				caseType: "patient",
				caseListConfig: list(),
				forms: [
					{
						name: "Follow up",
						type: "followup" as const,
						fields: [
							{
								kind: "text" as const,
								id: "patient_name",
								label: "Patient",
								default_value: "#patient/case_name",
							},
						],
					},
				],
			})),
		],
	});
	const [intake, visits, checkIns, reviews] = built.moduleOrder;
	const [form] = built.formOrder[intake];
	const [fieldUuid] = built.fieldOrder[form];
	const doc = editDoc(built, (doc) => {
		doc.modules[checkIns].parentModuleUuid = visits;
		if (route === "home") {
			doc.modules[visits].formsInMenuAbove = true;
			doc.modules[reviews].formsInMenuAbove = true;
		}
		for (const host of route === "home" ? [checkIns] : [visits, reviews])
			doc.modules[host].caseListRegistrationForm = {
				kind: "always",
				formUuid: form,
				afterSubmit: "new-case",
			};
	});
	const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
	const { device, committed } = await seedSignedApp(app, doc, androidDevice());
	const run = v7();
	const generation = v7();
	const blueprintDigest = await blueprintRevisionDigest(committed);
	const request = { app, run, blueprintDigest };
	const register = async (registrationHost?: Uuid, previous?: string) => {
		const entry = v7();
		const opened = await readFormOpeningAction(
			{
				...request,
				module: intake,
				form,
				entry,
				registrationHost,
				...(previous && { receiptRange: { generation, last: previous } }),
			},
			device,
		);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		expect(opened.projection.registrationHost).toBe(registrationHost);
		const saved = await submitFormAction(
			{
				kind: "registration",
				formUuid: form,
				entryKey: entry,
				formOpening: { module: intake, run, evidence: opened.evidence },
				attachmentRefs: [],
				operationAnswers: {
					root: [{ fieldUuid, value: registrationHost ? "Ada" : "Ben" }],
					repeats: [],
				},
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			undefined,
			generation,
		);
		if (saved.kind !== "registration") throw new Error(JSON.stringify(saved));
		expect(saved.caseDatabasePatch?.rows).toContainEqual(
			expect.objectContaining({ case_id: saved.caseId, status: "closed" }),
		);
		const frames = caseListActionReturns(
			committed,
			form,
			registrationHost ? { hostModuleUuid: registrationHost } : undefined,
			(id, type) =>
				registeredCaseOnDevice(
					saved.caseDatabasePatch,
					opened.projection.sessionData[id],
					type,
				)?.caseId,
		);
		return {
			entry,
			caseId: saved.caseId,
			frames,
			patch: saved.caseDatabasePatch,
		};
	};
	const followUp = (
		module: Uuid,
		last: string,
		caseId: string,
		firstMenuSupplier?: Uuid,
	) =>
		readFormOpeningAction(
			{
				...request,
				module,
				form: committed.formOrder[module][0],
				entry: v7(),
				bound: [caseId],
				firstMenuSupplier,
				receiptRange: { generation, last },
			},
			device,
		);
	const unavailable = { kind: "record-unavailable" };
	if (route === "home") {
		const { entry, caseId, frames, patch } = await register(checkIns);
		expect(frames).toMatchObject([
			{ landing: { screen: { kind: "menu", moduleUuid: checkIns } } },
		]);
		const [{ landing, hostModuleUuid, caseType }] = frames;
		const returned = selectionsAfterRegistrationReturn(
			{},
			landing,
			hostModuleUuid,
			caseType,
			registeredCaseOnDevice(patch, caseId, caseType),
		);
		// Register lands in Check-ins under Visits. Back exposes the Reviews
		// form on Home with the same patient originally supplied by Visits.
		expect(returned[reviews]).toBeUndefined();
		const home = firstMenuSelections(
			landing.firstMenuCases,
			returned,
			previewPlatformRules(device.platform),
		);
		const selected = previewMenuCaseContext(
			previewMenuSourceOf(committed),
			reviews,
			home ?? {},
		).selectedCase;
		if (!selected) throw new Error("Expected the registered patient on Home.");
		expect(selected).toMatchObject({
			firstMenuSupplier: visits,
			cases: [{ caseId }],
		});
		expect(await followUp(reviews, entry, caseId)).toMatchObject(unavailable);
		expect(
			await followUp(
				reviews,
				entry,
				selected.cases[0].caseId,
				selected.firstMenuSupplier,
			),
		).toMatchObject({
			kind: "opening",
			projection: {
				complete: true,
				firstMenuSupplier: visits,
				primaryCaseIds: [caseId],
			},
		});
		return;
	}
	// The same form is available from Intake and from two Register buttons.
	// Only the button pressed supplies a return with the newly created ID.
	const direct = await register();
	expect(direct.frames).toEqual([]);
	expect(await followUp(visits, direct.entry, direct.caseId)).toMatchObject(
		unavailable,
	);
	const { entry, caseId, frames } = await register(visits, direct.entry);
	expect(frames).toMatchObject([
		{
			landing: {
				screen: { kind: "menu", moduleUuid: visits },
				registeredSelectionModules: [visits],
			},
		},
	]);
	expect(await followUp(reviews, entry, caseId)).toMatchObject(unavailable);
	expect(await followUp(visits, entry, direct.caseId)).toMatchObject(
		unavailable,
	);
	// A submenu can inherit its parent's selection. An unrelated list
	// with an identical Register action above cannot.
	expect(await followUp(checkIns, entry, caseId)).toMatchObject({
		kind: "opening",
		projection: { complete: true, primaryCaseIds: [caseId] },
	});
	expect(await followUp(visits, entry, caseId)).toMatchObject({
		kind: "opening",
		projection: { complete: true, primaryCaseIds: [caseId] },
	});
}

it("submits the case retained before the first command after Back on Android", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic first menu case secret");
	const app = "signed-first-menu-case";
	const built = buildDoc({
		appId: app,
		caseTypes: [
			{ name: "alpha", properties: [] },
			{ name: "beta", properties: [{ name: "notes", label: "Notes" }] },
		],
		modules: ["alpha", "beta", "beta"].map((caseType, index) => ({
			name: ["Alpha checks", "Beta checks", "Beta visits"][index],
			caseType,
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
			forms: [
				{
					name: "Complete",
					type: "close",
					postSubmit: "app_home",
					fields: [
						{
							kind: "text",
							id: "notes",
							label: "Notes",
							...(index === 2 && {
								caseWrite: { caseType: "beta", property: "notes" },
							}),
						},
					],
				},
			],
		})),
	});
	const [supplier, sibling, module] = built.moduleOrder;
	const doc = editDoc(built, (doc) => {
		doc.modules[supplier].formsInMenuAbove = true;
		doc.modules[sibling].formsInMenuAbove = true;
	});
	const form = doc.formOrder[module][0];
	const [notes] = doc.fieldOrder[form];
	const ctx = formLinkProjectionContext(doc);
	const root = firstMenuCases(
		ctx,
		formFrameChildren(doc, ctx, supplier, doc.formOrder[supplier][0]),
	);
	const choices = {
		[supplier]: {
			caseType: "alpha",
			cases: [{ caseId: "first", caseName: "First case" }],
		},
	};
	const android = androidDevice();
	const carried = firstMenuSelections(
		root,
		choices,
		previewPlatformRules(android.platform),
	);
	const fresh = firstMenuSelections(
		root,
		choices,
		previewPlatformRules("web-apps"),
	);
	expect(fresh).toEqual({});
	const selection = previewMenuCaseContext(
		previewMenuSourceOf(doc),
		module,
		carried ?? {},
	).selectedCase;
	expect(selection).toMatchObject({
		caseType: "beta",
		firstMenuSupplier: supplier,
		cases: [{ caseId: "first" }],
	});
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	await h.seedProjectMember(member.id, project, "editor");
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases(app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'first','alpha','First case','open',$3,'{}'),($1,$2,'second','beta','Second case','open',$3,'{}'),
		($1,$2,'outside','alpha','Outside','open','another-worker','{}')`,
		[app, project, member.id],
	);
	const request = {
		app,
		module,
		form,
		entry: testUuid("first-menu-android-entry"),
		run: testUuid("first-menu-android-run"),
		blueprintDigest: await blueprintRevisionDigest(doc),
	};
	if (!selection) throw new Error("Expected the selected Home case");
	const bound = selection.cases.map((choice) => choice.caseId);
	expect(
		await readFormOpeningAction({ ...request, bound }, android),
	).toMatchObject({ kind: "record-unavailable" });
	expect(
		await readFormOpeningAction(
			{ ...request, bound, firstMenuSupplier: supplier },
			webAppsDevice(),
		),
	).toMatchObject({ kind: "record-unavailable" });
	expect(
		await readFormOpeningAction(
			{ ...request, bound: ["outside"], firstMenuSupplier: supplier },
			android,
		),
	).toMatchObject({ kind: "record-unavailable" });
	const opened = await readFormOpeningAction(
		{ ...request, bound, firstMenuSupplier: supplier },
		android,
	);
	if (opened.kind !== "opening")
		throw new Error(`Expected a signed first-menu opening, got ${opened.kind}`);
	const submit = (caseIds: string[]) =>
		submitFormAction(
			{
				kind: "close",
				caseIds,
				formUuid: form,
				entryKey: request.entry,
				attachmentRefs: [],
				formOpening: { module, run: request.run, evidence: opened.evidence },
				operationAnswers: {
					root: [{ fieldUuid: notes, value: "Reviewed at home" }],
					repeats: [],
				},
			},
			app,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			android,
		);
	expect(await submit(["second"])).toMatchObject({ kind: "error" });
	expect(await submit(bound)).toMatchObject({
		kind: "close",
		caseIds: ["first"],
	});
	const cases = await pool.query(
		"SELECT case_id,case_type,status,properties->>'notes' AS notes FROM cases WHERE app_id=$1 ORDER BY case_id",
		[app],
	);
	expect(cases.rows).toHaveLength(4);
	expect(cases.rows).toEqual(
		expect.arrayContaining([
			{
				case_id: "first",
				case_type: "alpha",
				status: "closed",
				notes: "Reviewed at home",
			},
			{ case_id: "outside", case_type: "alpha", status: "open", notes: null },
			{ case_id: "second", case_type: "beta", status: "open", notes: null },
			{
				case_id: expect.any(String),
				case_type: "commcare-user",
				status: "open",
				notes: null,
			},
		]),
	);
});

it.each([
	{ maximum: 101, retype: false },
	{ maximum: 501, retype: false },
	{ maximum: 101, retype: true },
])(
	"materializes an authorized selection of $maximum records, follows links and commits atomically (changes type: $retype)",
	{ timeout: 15_000 },
	async ({ maximum, retype }) => {
		const offered = maximum + 29;
		const hidden = offered + 1;
		const lastSelected = `visit-${maximum}`;
		vi.stubEnv(
			"BETTER_AUTH_SECRET",
			"synthetic paged selection signing secret",
		);
		const app = `signed-selection-pages-${maximum}`;
		const doc = buildDoc(
			{
				appId: app,
				appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
				caseTypes: [
					{
						name: "person",
						properties: [{ name: "visit_note", label: "Visit note" }],
					},
					...(retype
						? [
								{
									name: "visit",
									properties: [{ name: "visit_note", label: "Visit note" }],
								},
							]
						: []),
				],
				modules: [
					{
						uuid: "sealed-selection-menu",
						name: "Visits",
						caseType: "person",
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: { kind: "multiple", maximum },
							filter: neq(
								prop("person", "case_name"),
								literal("Removed from the list"),
							),
						},
						forms: [
							{
								name: "Close visits",
								type: "close",
								postSubmit: "app_home",
								fields: [{ kind: "hidden", id: "done", calculate: "'yes'" }],
							},
						],
					},
					...["Review visits", "Independent visits"].map((name) => ({
						name,
						caseType: "person",
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: { kind: "multiple" as const, maximum: maximum + 1 },
						},
						forms: [
							{
								name: "Add visit note",
								type: "followup" as const,
								postSubmit: "app_home" as const,
								fields: [
									{
										kind: "text" as const,
										id: "note",
										label: "Note",
										...((!retype || name !== "Review visits") && {
											caseWrite: { caseType: "person", property: "visit_note" },
										}),
									},
								],
							},
						],
					})),
					{
						name: "Shared visit forms",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
					},
				],
			},
			(candidate) => {
				const [parent, source, destination, shared] = candidate.moduleOrder;
				candidate.modules[source].parentModuleUuid = parent;
				candidate.modules[shared].formsFromMenu = { menuUuid: destination };
				const form = candidate.forms[candidate.formOrder[source][0]];
				delete form.postSubmit;
				if (retype) {
					const targetList = candidate.modules[destination].caseListConfig;
					if (!targetList)
						throw new Error("The linked form needs a case list.");
					targetList.additionalCaseTypes = ["visit"];
					form.caseOperations = [
						...(form.caseOperations ?? []),
						{
							uuid: testUuid("retype all checked records"),
							id: "retype_checked_records",
							action: "update",
							caseType: "person",
							target: { kind: "session" },
							retype: "visit",
						},
					];
				}
				const destinationForm = candidate.formOrder[destination][0];
				candidate.forms[destinationForm].activityKeyText = {
					carrier: {
						field: candidate.fieldOrder[destinationForm][0],
						role: "field-label",
					},
				};
				form.formLinks = [
					{
						uuid: testUuid("large-selection-link"),
						target: {
							type: "form",
							moduleUuid: destination,
							formUuid: candidate.formOrder[destination][0],
						},
					},
				];
			},
		);
		const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		await h.seedProjectMember(member.id, project, "editor");
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
		SELECT $1,$2,'visit-' || i,'person','Visit ' || lpad(i::text,3,'0'),'open',
			CASE WHEN i=$4 THEN 'another-worker' ELSE $3 END,
			now() + i * interval '1 second','{}' FROM generate_series(1,$4::int) i`,
			[app, project, member.id, hidden],
		);
		const moduleUuid = doc.moduleOrder[0];
		const args = {
			appId: app,
			moduleUuid,
			previewRun: testUuid("preview-selection-pages"),
			device: webAppsDevice(),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "view",
			loadBlueprint: true,
			device: args.device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(`Expected a committed app, got ${context.kind}`);
		const storedDoc = hydratePersistedBlueprint(context.blueprint);
		expect(await blueprintRevisionDigest(storedDoc)).toBe(args.blueprintDigest);
		const open = (snapshotOf?: { id: string; editRevision: string }) =>
			openPreviewSelectionAction({
				...args,
				caseType: "person",
				blueprint: doc,
				caseListConfig: doc.modules[moduleUuid].caseListConfig,
				snapshotOf,
			});
		const shared = doc.moduleOrder[3];
		const sharedForm = doc.formOrder[doc.moduleOrder[2]][0];
		const sharedDoc = workerListDocument(doc, shared);
		const sharedScope = { ...args, moduleUuid: shared };
		const readShared = {
			...sharedScope,
			blueprint: sharedDoc,
			caseType: "person",
			caseListConfig: sharedDoc.modules[shared].caseListConfig,
		};
		const sharedDraft = await openPreviewSelectionAction(readShared);
		if (sharedDraft.kind !== "selection")
			throw new Error(JSON.stringify(sharedDraft));
		expect(sharedDraft.selection.maximum).toBe(maximum + 1);
		const sharedChecked = await updatePreviewSelectionAction({
			...sharedScope,
			selection: sharedDraft.selection.id,
			editRevision: sharedDraft.selection.editRevision,
			operation: { kind: "choose", caseId: "visit-1", checked: true },
		});
		if (sharedChecked.kind !== "selection")
			throw new Error(JSON.stringify(sharedChecked));
		const sharedSeal = await openPreviewSelectionAction({
			...readShared,
			snapshotOf: {
				id: sharedChecked.selection.id,
				editRevision: sharedChecked.selection.editRevision,
			},
		});
		if (sharedSeal.kind !== "selection" || !sharedSeal.selection.revision)
			throw new Error(JSON.stringify(sharedSeal));
		const sharedEntry = testUuid("shared menu large selection entry");
		const sharedOpening = await readFormOpeningAction(
			{
				app,
				form: sharedForm,
				module: shared,
				run: args.previewRun,
				entry: sharedEntry,
				blueprintDigest: args.blueprintDigest,
				recordSelection: {
					id: sharedSeal.selection.id,
					revision: sharedSeal.selection.revision,
				},
			},
			args.device,
		);
		if (sharedOpening.kind !== "opening")
			throw new Error(JSON.stringify(sharedOpening));
		expect(sharedOpening.projection.primaryCaseIds).toEqual(["visit-1"]);
		expect(
			await submitFormAction(
				{
					kind: "followup",
					selectionFromOpening: true,
					formUuid: sharedForm,
					entryKey: sharedEntry,
					attachmentRefs: [],
					operationAnswers: {
						root: [
							{
								fieldUuid: doc.fieldOrder[sharedForm][0],
								value: "Recorded through the shared menu",
							},
						],
						repeats: [],
					},
					formOpening: {
						module: shared,
						run: args.previewRun,
						evidence: sharedOpening.evidence,
					},
				},
				app,
				args.blueprintDigest,
				undefined,
				undefined,
				undefined,
				args.device,
			),
		).toMatchObject({
			kind: "followup",
			caseIds: ["visit-1"],
		});

		const opened = await open();
		if (opened.kind !== "selection")
			throw new Error(
				`Expected the ordered case list: ${JSON.stringify(opened)}`,
			);
		expect(opened).toMatchObject({
			kind: "selection",
			selection: { offered, selected: 0, maximum },
		});
		const run = { ...args, selection: opened.selection.id };
		let editRevision = opened.selection.editRevision;
		const update = async (
			operation: Parameters<
				typeof updatePreviewSelectionAction
			>[0]["operation"],
		) => {
			const result = await updatePreviewSelectionAction({
				...run,
				editRevision,
				operation,
			});
			if (result.kind === "selection")
				editRevision = result.selection.editRevision;
			return result;
		};
		expect(
			await update({ kind: "page", after: offered - 2, size: 10 }),
		).toMatchObject({
			kind: "page",
			items: [
				{
					caseId: `visit-${offered - 1}`,
					ordinal: offered - 1,
					checked: false,
				},
				{ caseId: `visit-${offered}`, ordinal: offered, checked: false },
			],
		});
		expect(await update({ kind: "all" })).toMatchObject({ kind: "error" });
		expect(
			await update({
				kind: "choose",
				caseId: `visit-${hidden}`,
				checked: true,
			}),
		).toMatchObject({ kind: "error" });
		for (const id of [`visit-${offered}`, "visit-1"])
			expect(
				await update({ kind: "choose", caseId: id, checked: true }),
			).toMatchObject({ kind: "selection" });
		await pool.query(
			"UPDATE cases SET case_name='Removed from the list' WHERE app_id=$1 AND case_id='visit-1'",
			[app],
		);
		expect(await open({ id: run.selection, editRevision })).toMatchObject({
			kind: "error",
		});
		await pool.query(
			"UPDATE cases SET case_name='Visit 001' WHERE app_id=$1 AND case_id='visit-1'",
			[app],
		);
		const [selectionSnapshot, concurrent] = await Promise.all([
			open({ id: run.selection, editRevision }),
			open({ id: run.selection, editRevision }),
		]);
		if (
			selectionSnapshot.kind !== "selection" ||
			!selectionSnapshot.selection.revision
		)
			throw new Error("Expected an immutable selection snapshot");
		expect(selectionSnapshot.selection.id).not.toBe(run.selection);
		expect(concurrent).toEqual(selectionSnapshot);
		expect(await open({ id: run.selection, editRevision })).toEqual(
			selectionSnapshot,
		);
		const snapshotPage = () =>
			updatePreviewSelectionAction({
				...run,
				selection: selectionSnapshot.selection.id,
				operation: { kind: "page", after: 0, size: 2, chosenOnly: true },
			});
		const chosenBeforeEdit = await snapshotPage();
		expect(chosenBeforeEdit).toMatchObject({
			kind: "page",
			items: [
				{ caseId: `visit-${offered}`, ordinal: 1, checked: true },
				{ caseId: "visit-1", ordinal: 2, checked: true },
			],
		});
		const removed = await updatePreviewSelectionAction({
			...run,
			editRevision,
			operation: { kind: "choose", caseId: "visit-1", checked: false },
		});
		if (removed.kind !== "selection")
			throw new Error("Expected the draft edit to commit.");
		expect(removed.selection.selected).toBe(1);
		// The caller lost the committed response and still sends the earlier revision.
		expect(
			await update({ kind: "choose", caseId: "visit-2", checked: true }),
		).toMatchObject({ kind: "error" });
		expect(await open({ id: run.selection, editRevision })).toMatchObject({
			kind: "error",
		});
		editRevision = removed.selection.editRevision;
		expect(
			await update({ kind: "page", after: 0, size: 2, chosenOnly: true }),
		).toMatchObject({
			kind: "page",
			items: [{ caseId: `visit-${offered}`, ordinal: 1 }],
		});
		expect(await snapshotPage()).toEqual(chosenBeforeEdit);
		expect(
			await update({ kind: "choose", caseId: "visit-1", checked: true }),
		).toMatchObject({ kind: "selection", selection: { selected: 2 } });
		expect(
			await updatePreviewSelectionAction({
				...run,
				selection: selectionSnapshot.selection.id,
				editRevision: selectionSnapshot.selection.editRevision,
				operation: { kind: "choose", caseId: "visit-2", checked: true },
			}),
		).toMatchObject({ kind: "error" });

		const stored = await pool.query(
			`SELECT case_id FROM preview_case_selection_items
		WHERE selection_id=$1 AND selected_ordinal IS NOT NULL ORDER BY selected_ordinal`,
			[run.selection],
		);
		expect(stored.rows).toEqual([
			{ case_id: `visit-${offered}` },
			{ case_id: "visit-1" },
		]);
		expect(
			await updatePreviewSelectionAction({
				...run,
				previewRun: testUuid("another-run"),
				operation: { kind: "page", after: 0, size: 100 },
			}),
		).toMatchObject({ kind: "error" });
		for (let start = 2; start <= maximum; start += 100) {
			const caseIds = Array.from(
				{ length: Math.min(100, maximum - start + 1) },
				(_, index) => `visit-${start + index}`,
			);
			expect(await update({ kind: "choose-page", caseIds })).toMatchObject({
				kind: "selection",
			});
		}
		expect(await open({ id: run.selection, editRevision })).toMatchObject({
			kind: "error",
		});
		expect(
			await update({
				kind: "choose",
				caseId: `visit-${offered}`,
				checked: false,
			}),
		).toMatchObject({
			kind: "selection",
			selection: { selected: maximum },
		});
		expect(await open({ id: run.selection, editRevision })).toMatchObject({
			kind: "selection",
			selection: { selected: maximum, revision: expect.any(String) },
		});
		const otherApp = `another-project-selection-${maximum}`;
		const otherProject = "other-selection-project";
		const otherDoc = editDoc(doc, (draft) => {
			draft.appId = otherApp;
		});
		await h.seedAppWithBlueprint(otherDoc, {
			id: otherApp,
			owner: member.id,
			projectId: otherProject,
		});
		await h.seedProjectMember(member.id, otherProject, "editor");
		expect(
			await updatePreviewSelectionAction({
				...run,
				appId: otherApp,
				blueprintDigest: await blueprintRevisionDigest(otherDoc),
				operation: { kind: "page", after: 0, size: 100 },
			}),
		).toMatchObject({ kind: "error" });
		await pool.query(
			"UPDATE preview_case_selections SET expires_at=now() WHERE id=$1",
			[run.selection],
		);
		expect(await update({ kind: "page", after: 0, size: 100 })).toMatchObject({
			kind: "error",
		});
		await pool.query(
			`UPDATE cases SET owner_id='another-worker' WHERE app_id=$1
		AND case_id IN (SELECT 'visit-'||i FROM generate_series($2::int + 1,$3::int) i)`,
			[app, maximum, offered],
		);
		const next = await open();
		expect(next).toMatchObject({
			kind: "selection",
			selection: { offered: maximum },
		});
		if (next.kind !== "selection")
			throw new Error("Expected the full authorized selection");
		const newRun = { ...run, selection: next.selection.id };
		const chosen = await updatePreviewSelectionAction({
			...newRun,
			editRevision: next.selection.editRevision,
			operation: { kind: "all" },
		});
		if (chosen.kind !== "selection")
			throw new Error("Expected to choose the full list.");
		expect(chosen.selection.selected).toBe(maximum);
		const finalized = await open({
			id: newRun.selection,
			editRevision: chosen.selection.editRevision,
		});
		if (finalized.kind !== "selection" || !finalized.selection.revision)
			throw new Error("Expected the sealed ordered selection");
		const form = doc.formOrder[moduleUuid][0];
		const openingRequest = {
			app,
			module: moduleUuid,
			form,
			run: args.previewRun,
			entry: testUuid("paged-close-entry"),
			blueprintDigest: args.blueprintDigest,
			recordSelection: {
				id: finalized.selection.id,
				revision: finalized.selection.revision,
			},
		};
		const opening = await readFormOpeningAction(openingRequest, args.device);
		if (opening.kind !== "opening")
			throw new Error("Expected the signed case collection");
		const expectedIds = Array.from(
			{ length: maximum },
			(_, i) => `visit-${i + 1}`,
		);
		expect(opening.projection.primaryCaseIds).toEqual(expectedIds);
		const child = doc.moduleOrder[1];
		const unrelated = doc.moduleOrder[2];
		const childForm = doc.formOrder[child][0];
		const childRequest = {
			...openingRequest,
			module: child,
			form: childForm,
			entry: testUuid("inherited-paged-followup"),
			recordSelection: {
				...openingRequest.recordSelection,
				sourceModule: moduleUuid,
			},
		};
		expect(
			await readFormOpeningAction(
				{
					...childRequest,
					module: unrelated,
					form: doc.formOrder[unrelated][0],
				},
				args.device,
			),
		).toMatchObject({ kind: "reopen" });
		const linkedRequest = {
			...childRequest,
			module: unrelated,
			form: doc.formOrder[unrelated][0],
			entry: testUuid("linked-large-selection"),
			recordSelection: {
				...childRequest.recordSelection,
				linkedFrom: { entry: childRequest.entry, form: childForm },
			},
		};
		expect(
			await readFormOpeningAction(linkedRequest, args.device),
		).toMatchObject({
			kind: "record-unavailable",
		});

		const childOpening = await readFormOpeningAction(childRequest, args.device);
		if (childOpening.kind !== "opening")
			throw new Error(
				`Expected the inherited collection, got ${childOpening.kind}`,
			);
		expect(childOpening.projection.primaryCaseIds).toEqual(expectedIds);
		const generation = testUuid("large selection device journal generation");
		const childReceipt = await submitFormAction(
			{
				kind: "followup",
				selectionFromOpening: true,
				formUuid: childForm,
				entryKey: childRequest.entry,
				attachmentRefs: [],
				operationAnswers: {
					root: [
						{ fieldUuid: doc.fieldOrder[childForm][0], value: "Followed up" },
					],
					repeats: [],
				},
				formOpening: {
					module: child,
					run: args.previewRun,
					evidence: childOpening.evidence,
				},
			},
			app,
			args.blueprintDigest,
			undefined,
			undefined,
			undefined,
			args.device,
			undefined,
			args.previewRun,
			undefined,
			generation,
		);
		expect(childReceipt).toMatchObject({
			kind: "followup",
			caseIds: expectedIds,
			deviceJournal: { order: expect.any(String) },
		});
		expect(
			(
				await pool.query(
					`SELECT count(*)::integer AS count FROM cases WHERE app_id=$1
		 AND properties->>'visit_note'='Followed up'`,
					[app],
				)
			).rows,
		).toEqual([{ count: retype ? 0 : maximum }]);

		expect(
			await readFormOpeningAction(linkedRequest, args.device),
		).toMatchObject({
			kind: "record-unavailable",
		});
		const linkedOpening = await readFormOpeningAction(
			{
				...linkedRequest,
				receiptRange: { generation, last: childRequest.entry },
			},
			args.device,
		);
		if (linkedOpening.kind !== "opening")
			throw new Error(
				`Expected the linked case collection, got ${linkedOpening.kind}`,
			);
		expect(linkedOpening.projection.primaryCaseIds).toEqual(expectedIds);
		expect(linkedOpening.projection.webActivity).toMatchObject({
			digest: expect.any(String),
			caseIds: expectedIds,
			windowSeconds: 300,
		});
		expect(
			await submitFormAction(
				{
					kind: "followup",
					selectionFromOpening: true,
					formUuid: linkedRequest.form,
					entryKey: linkedRequest.entry,
					attachmentRefs: [],
					operationAnswers: {
						root: [
							{
								fieldUuid: doc.fieldOrder[linkedRequest.form][0],
								value: "Received from link",
							},
						],
						repeats: [],
					},
					formOpening: {
						module: unrelated,
						run: args.previewRun,
						evidence: linkedOpening.evidence,
					},
				},
				app,
				args.blueprintDigest,
				undefined,
				undefined,
				undefined,
				args.device,
			),
		).toMatchObject({ kind: "followup", caseIds: expectedIds });
		expect(
			(
				await pool.query(
					`SELECT count(*)::integer AS count FROM cases WHERE app_id=$1
		 AND properties->>'visit_note'='Received from link'`,
					[app],
				)
			).rows,
		).toEqual([{ count: maximum }]);

		expect(
			(
				await pool.query(
					"SELECT kind FROM public.preview_form_activity WHERE app_id=$1",
					[app],
				)
			).rows,
		).toEqual([{ kind: "submitted" }]);

		if (retype) {
			const typed = await pool.query(
				`SELECT case_type, count(*)::int AS count FROM cases
				 WHERE app_id = $1 AND properties->>'visit_note' = 'Received from link'
				 GROUP BY case_type`,
				[app],
			);
			expect(typed.rows).toEqual([{ case_type: "visit", count: maximum }]);
			const unrelatedCases = await pool.query(
				`SELECT count(*)::int AS count FROM cases
				 WHERE app_id = $1 AND case_type = 'person' AND status = 'open'`,
				[app],
			);
			expect(unrelatedCases.rows).toEqual([{ count: hidden - maximum }]);
			return;
		}
		const submit = () =>
			submitFormAction(
				{
					kind: "close",
					selectionFromOpening: true,
					formUuid: form,
					entryKey: openingRequest.entry,
					attachmentRefs: [],
					operationAnswers: { root: [], repeats: [] },
					formOpening: {
						module: moduleUuid,
						run: args.previewRun,
						evidence: opening.evidence,
					},
				},
				app,
				args.blueprintDigest,
				undefined,
				undefined,
				undefined,
				args.device,
			);
		await pool.query(
			"UPDATE cases SET owner_id='another-worker' WHERE app_id=$1 AND case_id=$2",
			[app, lastSelected],
		);
		expect(await submit()).toMatchObject({
			kind: "submission-rejected",
			rejection: {
				kind: "selection",
				reason: "not-found-or-out-of-scope",
				caseId: lastSelected,
			},
		});
		expect(
			(
				await pool.query(
					"SELECT count(*)::integer AS count FROM cases WHERE app_id=$1 AND status='closed'",
					[app],
				)
			).rows,
		).toEqual([{ count: 0 }]);
		await pool.query(
			"UPDATE cases SET owner_id=$2 WHERE app_id=$1 AND case_id=$3",
			[app, member.id, lastSelected],
		);
		// Simulate the last case write failing after the earlier writes ran.
		// Inside the single transaction the trigger can see the earlier closes.
		await pool.query(`CREATE SEQUENCE sealed_close_attempt;
		CREATE FUNCTION fail_last_sealed_close() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF NEW.case_id = '${lastSelected}' AND NEW.status = 'closed' THEN
				PERFORM setval('sealed_close_attempt',
					(SELECT count(*) + 1 FROM cases WHERE app_id = NEW.app_id AND status = 'closed'));
				RAISE EXCEPTION 'synthetic final case write failure';
			END IF;
			RETURN NEW;
		END $$;
		CREATE TRIGGER fail_last_sealed_close BEFORE UPDATE OF status ON cases
		FOR EACH ROW EXECUTE FUNCTION fail_last_sealed_close()`);
		try {
			expect(await submit()).toMatchObject({ kind: "error" });
			expect(
				(
					await pool.query(
						"SELECT last_value::integer AS earlier_writes_plus_one FROM sealed_close_attempt",
					)
				).rows,
			).toEqual([{ earlier_writes_plus_one: maximum }]);
			expect(
				(
					await pool.query(
						"SELECT count(*)::integer AS count FROM cases WHERE app_id=$1 AND status='closed'",
						[app],
					)
				).rows,
			).toEqual([{ count: 0 }]);
		} finally {
			await pool.query("DROP TRIGGER fail_last_sealed_close ON cases");
			await pool.query("DROP FUNCTION fail_last_sealed_close()");
			await pool.query("DROP SEQUENCE sealed_close_attempt");
		}
		const submitted = await submit();
		expect(submitted).toMatchObject({ kind: "close", caseIds: expectedIds });
		await pool.query(
			"UPDATE preview_case_selections SET expires_at=now() WHERE id=$1",
			[finalized.selection.id],
		);
		expect(await submit()).toMatchObject({
			kind: "close",
			caseIds: expectedIds,
		});
		expect(
			(
				await pool.query(
					"SELECT count(*)::integer AS count FROM cases WHERE app_id=$1 AND status='closed'",
					[app],
				)
			).rows,
		).toEqual([{ count: maximum }]);
	},
);

it.each([
	{ automatic: false, lexical: false },
	{ automatic: true, lexical: false },
	{ automatic: false, lexical: true },
	{ automatic: true, lexical: true },
])(
	"signs and atomically closes an ordered flat selection (automatic: $automatic, lexical ID: $lexical)",
	async ({ automatic, lexical }) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic flat close secret");
		const app = "bounded-flat-close-app";
		const doc = buildDoc({
			appId: app,
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
			caseTypes: [{ name: "person", properties: [] }],
			modules: [
				{
					name: "Visits",
					caseType: "person",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						selection: {
							kind: "multiple",
							maximum: 101,
							...(automatic && { autoSelect: true }),
						},
					},
					forms: [
						{
							name: "Close these visits",
							type: "close",
							postSubmit: "app_home",
							fields: [{ kind: "hidden", id: "done", calculate: "'yes'" }],
						},
					],
				},
			],
		});
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		await h.seedProjectMember(member.id, project, "editor");
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'training-1','person','First record','open',$3,'{}'),
		       ($1,$2,'training-2','person','Second record','open',$3,'{}'),
		       ($1,$2,'unrelated','person','Large unrelated record','open',$4,jsonb_build_object('payload',repeat('Ω',200000))),
		       ($1,$2,'other-type','household','A household','open',$3,'{}')`,
			[app, project, member.id, automatic ? "another-worker" : member.id],
		);
		const module = doc.moduleOrder[0];
		const request = {
			app,
			module,
			form: doc.formOrder[module][0],
			entry: testUuid("bounded-flat-close-entry"),
			run: testUuid("bounded-flat-close-run"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const device = webAppsDevice();
		const lexicalId = "2013-03-09T06:30:09.007+03";
		const receivedId = "2013-03-09T03:30:09.007000Z";
		const first = lexical ? lexicalId : "training-1";
		const selected = automatic ? [first, "training-2"] : ["training-2", first];
		let receiptRange: { first: string; last: string } | undefined;
		if (lexical) {
			await pool.query(
				"UPDATE cases SET case_id=$2, opened_on='2026-01-01' WHERE app_id=$1 AND case_id='training-1'",
				[app, receivedId],
			);
			const context = await resolveAuthorizedPreviewContext({
				appId: app,
				device,
				required: "edit",
			});
			if (context.kind !== "ready" || !context.sessionId)
				throw new Error("The bounded selection has no authorized worker.");
			const stored = await context.store.readCaseDatabasePatch({
				appId: app,
				caseIds: [receivedId],
			});
			const row = stored.rows[0];
			if (!row)
				throw new Error("The case server did not receive the test case.");
			const carry = openingCarryScope({
				app,
				project,
				actor: member.id,
				session: context.sessionId,
				worker: context.identity.ownerId,
				persona: null,
				device: context.device,
				run: request.run,
			});
			const patch = {
				...stored,
				rows: [
					{ ...row, case_id: lexicalId, deviceReceivedCaseId: receivedId },
				],
				unsyncedReceivedCaseIds: [receivedId],
			};
			const entries = Array.from({ length: 36 }, (_, i) =>
				testUuid(`flat-close-journal-${i}`),
			);
			for (const [i, id] of entries.entries()) {
				await pool.query(
					`INSERT INTO form_submission_intents
					(app_id,project_id,created_by,entry_key,form_uuid,app_mutation_seq,request_digest,result,device_journal_order)
					VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8)`,
					[
						app,
						project,
						member.id,
						id,
						request.form,
						"0".repeat(64),
						{
							openingCarryScope: carry,
							primaryCaseIds: [],
							createdChildren: [],
							operations: [],
							caseDatabasePatch: i === 0 ? patch : { rows: [], indices: [] },
						},
						i + 1,
					],
				);
			}
			receiptRange = { first: entries[0], last: entries.at(-1) ?? entries[0] };
			const noJournal = await readFormOpeningAction(
				{ ...request, bound: selected },
				device,
			);
			expect(noJournal.kind).toBe("record-unavailable");
			// Place both endpoints after the first receipt, as Sync would.
			expect(
				(
					await readFormOpeningAction(
						{
							...request,
							bound: selected,
							receiptRange: { ...receiptRange, first: entries[1] },
						},
						device,
					)
				).kind,
			).toBe("record-unavailable");
		}
		const readRestore = vi.spyOn(
			PostgresCaseStore.prototype,
			"readDeviceCaseDatabase",
		);
		try {
			const opened = await readFormOpeningAction(
				{ ...request, bound: selected, receiptRange },
				device,
			);
			if (opened.kind !== "opening")
				throw new Error(`Expected a bounded opening, got ${opened.kind}.`);
			expect(opened.projection.boundedFlatClose).toBeDefined();
			expect(opened.projection.startedAt).toEqual(expect.any(String));
			expect(opened.projection.primaryCaseIds).toEqual(selected);
			expect(
				opened.projection.cases.rows.map((row) => row.case_id).toSorted(),
			).toEqual(selected.toSorted());
			if (automatic) {
				const listed = await loadCasesAction({
					appId: app,
					caseType: "person",
					device,
					moduleUuid: module,
					blueprint: doc,
					caseListConfig: doc.modules[module].caseListConfig,
					automaticSelection: true,
					...(receiptRange && {
						deviceJournal: { run: request.run, ...receiptRange },
					}),
				});
				expect(listed.kind).toBe("rows");
				if (listed.kind === "rows")
					expect(listed.rows.map((row) => row.case_id)).toEqual(selected);
				await pool.query(
					`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
				VALUES ($1,$2,'later','person','Newly available','open',$3,'{}')`,
					[app, project, member.id],
				);
				expect(
					await readFormOpeningAction(
						{ ...request, bound: selected, receiptRange },
						device,
					),
				).toMatchObject({ kind: "record-unavailable" });
			}
			expect(
				await readFormOpeningAction(
					{ ...request, previous: opened.evidence, restore: true },
					device,
				),
			).toMatchObject({
				kind: "opening",
				projection: { startedAt: opened.projection.startedAt },
			});
			const submit = (caseIds: string[], evidence?: typeof opened.evidence) =>
				submitFormAction(
					{
						kind: "close",
						caseIds,
						formUuid: request.form,
						entryKey: request.entry,
						attachmentRefs: [],
						...(evidence && {
							formOpening: { module, run: request.run, evidence },
						}),
						operationAnswers: { root: [], repeats: [] },
					},
					app,
					request.blueprintDigest,
					undefined,
					undefined,
					undefined,
					device,
				);
			expect(await submit(selected)).toMatchObject({
				kind: "error",
				message:
					"Reopen this form to load its opening records before submitting.",
			});
			if (!automatic) {
				const context = await resolveAuthorizedPreviewContext({
					appId: app,
					device,
					required: "view",
				});
				if (
					context.kind !== "ready" ||
					context.baseSeq === undefined ||
					!context.sessionId
				)
					throw new Error("Expected the fixture's authorized session.");
				const { boundedFlatClose: _bounded, ...ordinary } = opened.projection;
				const ordinaryEvidence = await signFormOpening(
					"synthetic flat close secret",
					{
						app,
						project: context.scope.projectId,
						actor: context.identity.actorUserId,
						session: context.sessionId,
						worker: context.identity.ownerId,
						persona: context.identity.personaUuid ?? null,
						device: context.device,
						run: request.run,
						module,
						form: request.form,
						entry: request.entry,
						revision: context.baseSeq,
						blueprintDigest: request.blueprintDigest,
					},
					ordinary,
				);
				expect(
					await readFormOpeningAction(
						{ ...request, previous: ordinaryEvidence, restore: true },
						device,
					),
				).toMatchObject({ kind: "reopen" });
				expect(await submit(selected, ordinaryEvidence)).toMatchObject({
					kind: "error",
					message: "Reopen this form to choose the records again.",
				});
			}
			expect(
				(await submit(selected.toReversed(), opened.evidence)).kind,
			).not.toBe("close");
			/* The signed opening holds the worker's exact choice: a submission
			 * closing part of it, more than it, another record in its place or
			 * one record twice closes nothing. */
			for (const forged of [
				[selected[0]],
				[...selected, "unrelated"],
				[selected[0], "unrelated"],
				[selected[0], selected[0]],
			])
				expect(await submit(forged, opened.evidence), forged.join()).toEqual({
					kind: "error",
					message:
						"The selected records changed. Reopen the form to choose them again.",
				});
			/* Nor does an opening sign a choice the list could not have given:
			 * one record twice, a record that does not exist, or one of another
			 * type. */
			for (const bound of [
				[selected[0], selected[0]],
				[selected[0], "missing"],
				[selected[0], "other-type"],
			])
				expect(
					await readFormOpeningAction({ ...request, bound }, device),
					bound.join(),
				).toMatchObject({ kind: "record-unavailable" });
			const closed = await submit(selected, opened.evidence);
			expect(closed).toMatchObject({ kind: "close", caseIds: selected });
			expect(await submit(selected, opened.evidence)).toEqual(closed);
			const stored = await pool.query<{ case_id: string; status: string }>(
				"SELECT case_id,status FROM cases WHERE app_id=$1 AND case_id=ANY($2) ORDER BY case_id",
				[app, [lexical ? receivedId : first, "training-2", "unrelated"]],
			);
			expect(stored.rows).toEqual([
				{ case_id: lexical ? receivedId : first, status: "closed" },
				{ case_id: "training-2", status: "closed" },
				{ case_id: "unrelated", status: "open" },
			]);
			expect(readRestore).not.toHaveBeenCalled();
		} finally {
			readRestore.mockRestore();
		}
	},
);

it("restores a signed projection above one MiB only for the original entry, run and device", async () => {
	const { pool, device, request, first, app } = await openPracticeForm(1850);
	expect(Buffer.byteLength(JSON.stringify(first.projection))).toBeGreaterThan(
		1024 * 1024,
	);
	expect(JSON.parse(first.evidence.content).data.kind).toBe("stored");
	const bytes = await pool.query(
		"SELECT octet_length(data) AS bytes,encode(sha256(data),'hex') AS digest FROM form_opening_data",
	);
	expect(bytes.rows).toHaveLength(1);
	expect(bytes.rows[0].bytes).toBeGreaterThan(1024 * 1024);
	expect(bytes.rows[0].digest).toBe(
		JSON.parse(first.evidence.content).data.digest,
	);
	expect(
		first.projection.cases.rows.some(
			(row) => row.case_id === "protected-other-worker",
		),
	).toBe(false);
	expect(JSON.stringify(first.evidence).length).toBeLessThan(4096);
	const restored = await readFormOpeningAction(
		{ ...request, previous: first.evidence, restore: true },
		device,
	);
	expect(restored.kind).toBe("opening");
	if (restored.kind === "opening")
		expect(restored.evidence).toEqual(first.evidence);
	for (const change of [
		{ entry: testUuid("other-entry") },
		{ run: testUuid("other-run") },
	])
		expect(
			(
				await readFormOpeningAction(
					{ ...request, ...change, previous: first.evidence, restore: true },
					device,
				)
			).kind,
		).toBe("reopen");
	expect(
		(
			await readFormOpeningAction(
				{ ...request, previous: first.evidence, restore: true },
				{ ...device, androidDeviceId: testUuid("new-device") },
			)
		).kind,
	).toBe("reopen");
	await pool.query(
		"UPDATE cases SET owner_id='another-worker' WHERE app_id=$1 AND case_id='training-3'",
		[app],
	);
	expect(
		(
			await readFormOpeningAction(
				{ ...request, previous: first.evidence, restore: true },
				device,
			)
		).kind,
	).toBe("reopen");
	await pool.query("DELETE FROM auth_session WHERE id=$1", [member.session]);
	expect(
		(await pool.query("SELECT count(*)::int AS n FROM form_opening_data"))
			.rows[0],
	).toEqual({ n: 0 });
});

it("checks current project membership and restored record access on every entry continuation", async () => {
	const { pool, device, request, first, app, next } = await openPracticeForm(3);
	expect(
		(
			await readFormOpeningAction(
				{
					...request,
					previous: first.evidence,
					choice: {
						selection: next.selectionUuid,
						caseId: "protected-other-worker",
					},
				},
				device,
			)
		).kind,
	).toBe("reopen");
	// Returning a previous projection requires membership now. Even the
	// author loses its historical contents when their Project access ends.
	await pool.query(
		'DELETE FROM auth_member WHERE "organizationId"=$1 AND "userId"=$2',
		[project, member.id],
	);
	expect(
		await readFormOpeningAction(
			{ ...request, previous: first.evidence, restore: true },
			device,
		),
	).toMatchObject({ kind: "error" });
	await h.seedProjectMember(member.id, project, "owner");
	const otherApp = await h.seedAppWithBlueprint(
		independentChoicesBlueprint("foreign-practice"),
		{ owner: "another-member", projectId: "another-project" },
	);
	expect(
		await readFormOpeningAction(
			{ ...request, app: otherApp, previous: first.evidence, restore: true },
			device,
		),
	).toMatchObject({ kind: "error" });
	// Losing even one formerly visible row must not re-deliver its old
	// values to the browser. The current worker can reopen normally.
	await pool.query(
		"UPDATE cases SET owner_id='another-worker' WHERE app_id=$1 AND case_id='training-3'",
		[app],
	);
	expect(
		(
			await readFormOpeningAction(
				{ ...request, previous: first.evidence, restore: true },
				device,
			)
		).kind,
	).toBe("reopen");
	await pool.query(
		"UPDATE cases SET owner_id=$2 WHERE app_id=$1 AND case_id='training-3'",
		[app, member.id],
	);
	const nextDevice = {
		...device,
		androidDeviceId: testUuid("next-preview-device"),
	};
	const nextRun = {
		...request,
		entry: testUuid("next-working-form"),
		run: testUuid("next-preview-run"),
	};
	const current = await readFormOpeningAction(nextRun, nextDevice);
	if (current.kind !== "opening")
		throw new Error(
			`Current session could not reopen the form: ${current.kind}`,
		);
	expect(
		(
			await readFormOpeningAction(
				{ ...nextRun, previous: current.evidence, restore: true },
				nextDevice,
			)
		).kind,
	).toBe("opening");
});

it.each([false, true])(
	"claims a child before replaying its ancestor Search and checks the ordinary child list (%s)",
	async (filtered) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed mixed endpoint");
		const app = "signed-mixed-endpoint";
		const fixture = endpointWireFixture("child");
		const parent = fixture.moduleOrder[0];
		const endpoint = fixture.forms[ENDPOINT_FORM].entryPoint;
		if (!endpoint)
			throw new Error("The route needs both case lists and a form link.");
		const doc = editDoc(fixture, (doc) => {
			doc.appId = app;
			doc.appSettings.runsOnlyOn = "web-apps";
			const parentList = doc.modules[parent].caseListConfig;
			const childList = doc.modules[ENDPOINT_MODULE].caseListConfig;
			if (!parentList || !childList)
				throw new Error("The route needs both case lists and a form link.");
			doc.modules[parent].caseSearchConfig = { formsReadSearch: true };
			doc.modules[parent].searchResultsName = "parent_results";
			parentList.searchInputs = [
				simpleSearchInputDef(
					testUuid("mother-name"),
					"name",
					"Name",
					"text",
					"case_name",
				),
			];
			parentList.searchFilters = [
				{
					uuid: testUuid("mother-id"),
					target: { kind: "record-id" },
					value: term(literal("case-arg-mother")),
				},
			];
			if (filtered)
				childList.filter = eq(
					prop("baby", "case_name"),
					literal("Child control"),
				);
		});
		const verdict = evaluateCommit({
			nextDoc: doc,
			lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
		});
		if (!verdict.ok) throw new Error(JSON.stringify(verdict));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			 VALUES ($1,$2,'case-arg-mother','mother','Mother','open',$3,'{}'),
			        ($1,$2,'case-arg-child','baby','Linked child','open','other-worker','{}'),
			        ($1,$2,'case-arg-control','baby','Child control','open',$3,'{}')`,
			[app, project, member.id],
		);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
			VALUES ('case-arg-child','case-arg-mother','mother','parent','child',1),
			       ('case-arg-control','case-arg-mother','mother','parent','child',1)`,
		);
		const searchTarget = { kind: "local" } as const;
		const settings = await setPreviewSearchSettings(
			{ appId: app, projectId: project },
			member.id,
			searchTarget,
			"0",
			{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
		);
		if (settings.kind !== "saved") throw new Error(JSON.stringify(settings));
		const device = {
			...webAppsDevice(),
			searchConfiguration: {
				target: searchTarget,
				revision: resolvePreviewSearchFacts(settings.catalog, searchTarget)
					.revision,
			},
		};
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "view",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || context.baseSeq === undefined)
			throw new Error(JSON.stringify(context));
		const result = await launchEntryPointAction({
			appId: app,
			entryPointUuid: endpoint.uuid,
			expectedSeq: context.baseSeq,
			device,
			selections: [
				{ moduleUuid: parent, caseIds: ["case-arg-mother"] },
				{ moduleUuid: ENDPOINT_MODULE, caseIds: ["case-arg-child"] },
			],
		});
		if (result.kind !== "ready") throw new Error(JSON.stringify(result));
		expect(result.claimCaseIds).toEqual(["case-arg-child"]);
		expect(await context.store.countClaims({ appId: app })).toBe(1);
		if (filtered) {
			expect(result.launch).toMatchObject({
				location: { kind: "cases", moduleUuid: ENDPOINT_MODULE },
				menuSelections: {
					[parent]: { cases: [{ caseId: "case-arg-mother" }] },
				},
			});
			expect(result.launch.formTarget).toBeUndefined();
		} else {
			expect(result.launch).toMatchObject({
				location: {
					kind: "form",
					moduleUuid: ENDPOINT_MODULE,
					formUuid: ENDPOINT_FORM,
				},
				formTarget: { cases: [{ caseId: "case-arg-child" }] },
			});
		}
	},
);

it.each([
	["same", "training-1", "training-1", false, false],
	["different", "training-1", "training-2", false, false],
	["first unheld", "protected-other-worker", "training-2", true, false],
	["second unheld", "training-1", "protected-other-worker", true, false],
	["read first unheld", "protected-other-worker", "training-2", true, true],
	["read second unheld", "training-1", "protected-other-worker", true, true],
] as const)(
	"keeps two independently addressed cases from one list through a signed link (%s)",
	async (_variant, firstId, secondId, android, readOnly) => {
		const endpoint = { uuid: testUuid("signed-linked-pair"), id: "two_people" };
		const { app, pool, request, device, doc, module } = await openPracticeForm(
			3,
			(blueprint) => {
				const form = Object.values(blueprint.forms).find(
					({ name }) => name === "Visit two people",
				);
				if (!form) throw new Error("Missing visit form");
				form.entryPoint = endpoint;
				if (readOnly) {
					form.caseOperations = form.caseOperations?.flatMap((operation) =>
						operation.action === "own"
							? [{ ...operation, writes: undefined }]
							: [],
					);
				}
			},
			true,
			android ? androidDevice() : webAppsDevice(),
		);
		const form = doc.forms[request.form];
		const choices = form.caseSelections?.filter(
			({ source }) => source.kind === "choose",
		);
		if (choices?.length !== 2)
			throw new Error("Missing the two independent choices");
		const [first, second] = choices;
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "view",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || context.baseSeq === undefined)
			throw new Error("No signed Preview context");
		const result = await launchEntryPointAction({
			appId: app,
			entryPointUuid: endpoint.uuid,
			expectedSeq: context.baseSeq,
			device,
			selections: [
				{ moduleUuid: module, selectionUuid: second.uuid, caseIds: [secondId] },
				{
					moduleUuid: module,
					selectionUuid: first.uuid,
					caseIds: [firstId],
				},
			],
		});
		if (result.kind !== "ready" || !result.launch.formTarget?.entryChoices)
			throw new Error(JSON.stringify(result));
		const carried = result.launch.formTarget.entryChoices.map(
			({ selectionUuid, caseId }) => ({
				selection: selectionUuid,
				caseId,
			}),
		);
		expect(carried).toEqual([
			{ selection: first.uuid, caseId: firstId },
			{ selection: second.uuid, caseId: secondId },
		]);
		const opening = {
			...request,
			run: result.launch.run ?? request.run,
			entry: testUuid("visit-from-two-arguments"),
			carried,
		};
		if (android) {
			expect(result.blankCaseIds).toEqual(["protected-other-worker"]);
			expect(result.launch.androidOpening).toBeDefined();
			expect(await readFormOpeningAction(opening, device)).toMatchObject({
				kind: "reopen",
			});
			expect(
				await readFormOpeningAction(
					{
						...opening,
						androidEntryPoint: result.launch.androidOpening,
						carried: carried.map(({ selection, caseId }) => ({
							selection,
							caseId:
								caseId === "training-1" || caseId === "training-2"
									? "training-3"
									: caseId,
						})),
					},
					device,
				),
			).toMatchObject({ kind: "reopen" });
		}
		const opened = await readFormOpeningAction(
			{ ...opening, androidEntryPoint: result.launch.androidOpening },
			device,
		);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		expect(opened.next).toBeUndefined();
		expect(opened.projection.choices).toEqual(carried);
		expect(opened.projection.primaryCaseIds).toEqual([secondId]);
		const fieldUuid = doc.fieldOrder[request.form].find(
			(id) => doc.fields[id].id === "note",
		);
		if (!fieldUuid) throw new Error("The visit needs a notes question");
		const answer = "Linked visit review";
		const sent = await submitFormAction(
			{
				kind: "followup",
				caseIds: [secondId],
				formUuid: request.form,
				entryKey: testUuid("visit-from-two-arguments"),
				attachmentRefs: [],
				operationAnswers: { root: [{ fieldUuid, value: answer }], repeats: [] },
				formOpening: { module, run: opening.run, evidence: opened.evidence },
			},
			app,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			opening.run,
		);
		if (android) {
			expect(
				opened.projection.cases.rows.map(({ case_id }) => case_id),
			).not.toContain("protected-other-worker");
			if (readOnly) {
				expect(sent.kind, JSON.stringify(sent)).toBe("followup");
				expect(
					sent.kind === "followup" &&
						sent.caseDatabasePatch?.rows.map(({ case_id }) => case_id),
				).not.toContain("protected-other-worker");
			} else {
				expect(sent).toMatchObject({
					kind: "submission-rejected",
					rejection: { reason: "not-found-or-out-of-scope" },
				});
			}
			const { rows } = await pool.query(
				`SELECT case_id FROM cases WHERE app_id = $1
					AND (properties->>'first_note' = $2 OR properties->>'second_note' = $2
						OR (case_id = 'protected-other-worker' AND properties->>'first_note' <> 'outside this restore'))`,
				[app, answer],
			);
			expect(rows).toEqual([]);
			return;
		}
		expect(sent.kind, JSON.stringify(sent)).toBe("followup");
		const { rows } = await pool.query(
			`SELECT case_id, properties->>'first_note' = $2 AS first,
					properties->>'second_note' = $2 AS second
				FROM cases WHERE app_id = $1 AND case_id LIKE 'training-%' ORDER BY case_id`,
			[app, answer],
		);
		expect(rows).toEqual(
			["training-1", "training-2", "training-3"].map((case_id) => ({
				case_id,
				first: case_id === "training-1",
				second: case_id === secondId ? true : null,
			})),
		);
	},
);

it("asks again for later choices when Web Apps stops replaying Previous at a filtered record", async () => {
	const middle = testUuid("middle-person");
	const { app, device, doc, request, first } = await openPracticeForm(
		4,
		(blueprint) => {
			const [people, notes] = blueprint.moduleOrder;
			const list = blueprint.modules[people].caseListConfig;
			const visit = blueprint.forms[blueprint.formOrder[people][0]];
			const [earlier, own] =
				visit.caseSelections?.filter((row) => row.source.kind === "choose") ??
				[];
			if (!list || !earlier || !own)
				throw new Error("Missing the visit choices.");
			// The visit writes first_note only to the first person. The middle
			// person stays eligible even after that first person leaves the list.
			list.filter = neq(prop("person", "first_note"), literal("Done"));
			visit.caseSelections = [
				earlier,
				{ ...earlier, uuid: middle, name: "Middle person", tag: "middle" },
				own,
			];
			visit.postSubmit = "previous";
			// The fixture's incoming link only supplies two people.
			delete blueprint.forms[blueprint.formOrder[notes][1]].formLinks;
			expect(
				evaluateCommit({
					nextDoc: settledCopyOf(blueprint),
					lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
				}),
			).toEqual({ ok: true });
		},
	);
	let opened = first;
	for (const caseId of ["training-1", "training-2", "training-3"]) {
		if (!opened.next) throw new Error("Expected another visit choice.");
		const step = await readFormOpeningAction(
			{
				...request,
				previous: opened.evidence,
				choice: { selection: opened.next.selectionUuid, caseId },
			},
			device,
		);
		if (step.kind !== "opening") throw new Error(JSON.stringify(step));
		opened = step;
	}
	const note = doc.fieldOrder[request.form].find(
		(id) => doc.fields[id].id === "note",
	);
	if (!note) throw new Error("Missing the visit note.");
	const generation = testUuid("previous-visit-generation");
	const result = await submitFormAction(
		{
			kind: "followup",
			caseIds: ["training-3"],
			formUuid: request.form,
			entryKey: request.entry,
			attachmentRefs: [],
			formOpening: {
				module: request.module,
				run: request.run,
				evidence: opened.evidence,
			},
			operationAnswers: {
				root: [{ fieldUuid: note, value: "Done" }],
				repeats: [],
			},
		},
		app,
		request.blueprintDigest,
		undefined,
		undefined,
		undefined,
		device,
		undefined,
		request.run,
		undefined,
		generation,
	);
	if (result.kind !== "followup" || !result.caseDatabasePatch)
		throw new Error(JSON.stringify(result));
	expect(
		result.caseDatabasePatch.rows.find((row) => row.case_id === "training-1")
			?.properties.first_note,
	).toBe("Done");
	const task = resolvePreviousTask({
		doc: hydratePersistedBlueprint(doc),
		formUuid: request.form,
		platform: device.platform,
		submittedCaseIds: result.caseIds,
		selections: {},
		entryChoices: openingEntryChoices(opened.projection),
		caseDatabase: overlayCaseDatabasePatch(
			restoreOpeningCases(opened.projection.cases),
			result.caseDatabasePatch,
		),
	});
	expect(task.destination).toMatchObject({
		kind: "record-selection",
		formUuid: request.form,
	});
	const carried = task.entryChoices.map(({ selectionUuid, caseId }) => ({
		selection: selectionUuid,
		caseId,
	}));
	const [earlier, second, own] = opened.projection.choices;
	expect(carried).toEqual([earlier, second]);
	const again = { ...request, entry: testUuid("next-visit") };
	const retry = await readFormOpeningAction(
		{ ...again, carried, receiptRange: { generation, last: request.entry } },
		device,
	);
	if (retry.kind !== "opening") throw new Error(JSON.stringify(retry));
	expect(retry.next?.selectionUuid).toBe(earlier.selection);
	const replacement = { selection: earlier.selection, caseId: "training-4" };
	const resumed = await readFormOpeningAction(
		{ ...again, previous: retry.evidence, choice: replacement },
		device,
	);
	if (resumed.kind !== "opening") throw new Error(JSON.stringify(resumed));
	expect(resumed.next?.selectionUuid).toBe(middle);
	expect(resumed.projection.choices).toEqual([replacement]);
	expect(
		await readFormOpeningAction(
			{ ...again, previous: resumed.evidence, choice: second },
			device,
		),
	).toMatchObject({
		kind: "opening",
		next: { selectionUuid: own.selection },
		projection: { choices: [replacement, second] },
	});
});

it("holds a later linked choice until the worker picks the earlier record from the same list", async () => {
	const { request, device, doc, next } = await openPracticeForm(3);
	const manual = doc.forms[request.form].caseSelections?.filter(
		(choice) => choice.source.kind === "choose",
	);
	if (manual?.length !== 2) throw new Error("Missing the two opening choices");
	const second = manual[1].uuid;
	const link = {
		...request,
		entry: testUuid("linked-form-entry"),
		carried: [{ selection: second, caseId: "training-2" }],
	};
	const opening = await readFormOpeningAction(link, device);
	if (opening.kind !== "opening")
		throw new Error("Could not start the linked form");
	expect(opening.next?.selectionUuid).toBe(next.selectionUuid);
	const completed = await readFormOpeningAction(
		{
			...request,
			entry: link.entry,
			previous: opening.evidence,
			choice: { selection: next.selectionUuid, caseId: "training-1" },
		},
		device,
	);
	if (completed.kind !== "opening")
		throw new Error("Could not continue the linked form");
	expect(completed.next).toBeUndefined();
	expect(completed.projection.choices).toEqual([
		{ selection: next.selectionUuid, caseId: "training-1" },
		...link.carried,
	]);
	expect(completed.projection.primaryCaseIds).toEqual(["training-2"]);
});

it.each(["text", "calendar day"] as const)(
	"writes %s through the signed link of an independently chosen earlier case",
	async (kind) => {
		const calendarDay = kind === "calendar day";
		const clock = testUuid("visit-time");
		const { app, pool, request, device, doc } = await openPracticeForm(
			4,
			(blueprint) => {
				const form = Object.values(blueprint.forms).find(
					(form) => form.name === "Visit two people",
				);
				const write = form?.caseOperations?.find(
					(operation) => operation.id === "update_first",
				)?.writes?.[0];
				if (!form || !write)
					throw new Error("The form needs a write on its earlier case.");
				if (calendarDay) {
					blueprint.appSettings.runsOnlyOn = "android";
					blueprint.fields[clock] = {
						uuid: clock,
						id: "visit_time",
						kind: "datetime",
						label: { parts: [{ kind: "text", text: "When was the visit?" }] },
					};
					blueprint.fieldOrder[form.uuid].push(clock);
					blueprint.fieldParent[clock] = form.uuid;
					write.value = dateCoerce(term(formField(clock)));
				}
				write.via = [{ identifier: "host" }];
				write.fromLinkedRecord = true;
				expect(
					evaluateCommit({
						nextDoc: settledCopyOf(blueprint),
						lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
					}),
				).toEqual({ ok: true });
			},
			false,
			calendarDay ? androidDevice() : webAppsDevice(),
		);
		await pool.query(
			`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		VALUES ('training-1', 'training-3', 'person', 'host', 'extension', 1)`,
		);
		const initial = await readFormOpeningAction(request, device);
		if (initial.kind !== "opening" || !initial.next)
			throw new Error(`Could not restore the linked case: ${initial.kind}`);
		expect(initial.projection.cases.indices).toContainEqual(
			expect.objectContaining({
				case_id: "training-1",
				ancestor_id: "training-3",
				identifier: "host",
				depth: 1,
			}),
		);
		const second = await readFormOpeningAction(
			{
				...request,
				previous: initial.evidence,
				choice: { selection: initial.next.selectionUuid, caseId: "training-1" },
			},
			device,
		);
		if (second.kind !== "opening" || !second.next)
			throw new Error(`Could not choose the earlier case: ${second.kind}`);
		const opened = await readFormOpeningAction(
			{
				...request,
				previous: second.evidence,
				choice: { selection: second.next.selectionUuid, caseId: "training-2" },
			},
			device,
		);
		if (opened.kind !== "opening" || opened.next)
			throw new Error(`Could not choose the form's own case: ${opened.kind}`);
		expect(opened.projection.primaryCaseIds).toEqual(["training-2"]);
		await pool.query(`UPDATE case_indices SET ancestor_id='training-4'
		WHERE case_id='training-1' AND identifier='host' AND depth=1`);
		const fieldUuid = doc.fieldOrder[request.form].find(
			(uuid) => doc.fields[uuid].id === "note",
		);
		if (!fieldUuid) throw new Error("The form needs its visit note.");
		const note = "The selected record's clinic was reviewed";
		const instant = "2025-04-05T23:24:47.125Z";
		const result = await submitFormAction(
			{
				kind: "followup",
				caseIds: ["training-2"],
				formUuid: request.form,
				entryKey: request.entry,
				attachmentRefs: [],
				formOpening: {
					module: request.module,
					run: request.run,
					evidence: opened.evidence,
				},
				operationAnswers: {
					root: [
						{ fieldUuid, value: note },
						...(calendarDay ? [{ fieldUuid: clock, value: instant }] : []),
					],
					repeats: [],
				},
			},
			app,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			request.run,
		);
		expect(result.kind, JSON.stringify(result)).toBe("followup");
		const { rows } = await pool.query<{
			case_id: string;
			earlier: boolean;
			own: boolean;
		}>(
			`SELECT case_id, properties->>'first_note' IS NOT DISTINCT FROM $3 AS earlier,
			properties->>'second_note' IS NOT DISTINCT FROM $4 AS own
		FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id LIKE 'training-%' ORDER BY case_id`,
			[app, project, calendarDay ? "2025-04-05" : note, note],
		);
		expect(rows).toEqual([
			{ case_id: "training-1", earlier: false, own: false },
			{ case_id: "training-2", earlier: false, own: true },
			{ case_id: "training-3", earlier: true, own: false },
			{ case_id: "training-4", earlier: false, own: false },
		]);
	},
);

it("rechecks a restored linked record against the list's excluded owners at its own step", async () => {
	const { pool, request, app, device, next } = await openPracticeForm(3);
	await pool.query(
		"UPDATE cases SET owner_id=$3 WHERE app_id=$1 AND case_id=$2",
		[app, "training-2", "proof-excluded-person-owner"],
	);
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		device,
	});
	if (context.kind !== "ready") throw new Error("Practice worker is missing");
	await context.store.claimCases({ appId: app, caseIds: ["training-2"] });
	const reissued = {
		...request,
		entry: testUuid("after-restoring-the-claimed-case"),
	};
	const snapshot = await readFormOpeningAction(reissued, device);
	if (snapshot.kind !== "opening")
		throw new Error("Could not open the worker's restored cases");
	expect(
		snapshot.projection.cases.rows.some((row) => row.case_id === "training-2"),
	).toBe(true);
	const selection = next.selectionUuid;
	expect(
		(
			await readFormOpeningAction(
				{
					...reissued,
					previous: snapshot.evidence,
					choice: { selection, caseId: "training-2" },
				},
				device,
			)
		).kind,
	).toBe("reopen");
	expect(
		(
			await readFormOpeningAction(
				{ ...reissued, carried: [{ selection, caseId: "training-2" }] },
				device,
			)
		).kind,
	).toBe("reopen");
	const allowed = await readFormOpeningAction(
		{ ...reissued, carried: [{ selection, caseId: "training-1" }] },
		device,
	);
	if (allowed.kind !== "opening")
		throw new Error("Could not open the allowed linked record");
	expect(allowed.projection.choices).toEqual([
		{ selection, caseId: "training-1" },
	]);
});

// A menu's own list cannot read another menu's choice (it is reachable on its
// own), so a later choice depends on an earlier one through `under`.
async function assignedContactUnderPerson(device = webAppsDevice()) {
	const { request, doc, pool } = await openPracticeForm(
		3,
		(blueprint) => {
			const assigned = Object.values(blueprint.modules).find(
				(menu) => menu.name === "Assigned contacts",
			);
			if (!assigned?.caseListConfig) throw new Error("Missing contact list");
			delete assigned.caseListConfig.filter;
			delete assigned.autoSelectSingle;
			blueprint.appSettings.runsOnlyOn = device.platform;
			assigned.caseSearchConfig =
				device.platform === "android" ? { workflow: "listFirst" } : {};
			assigned.caseListConfig.searchInputs = [
				simpleSearchInputDef(
					testUuid("assigned-contact-id"),
					"case_id",
					"Contact ID",
					"text",
					"case_id",
				),
			];
			const quick = Object.values(blueprint.forms).find(
				(form) => form.name === "Visit with assigned contact",
			);
			const [person, contact] = quick?.caseSelections ?? [];
			if (!person || contact?.source.kind !== "choose")
				throw new Error("Missing assigned contact route");
			contact.source = {
				...contact.source,
				under: { selection: person.uuid, identifier: "parent" },
			};
		},
		false,
		device,
	);
	await pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		VALUES ('training-2','training-1','person','parent','child',1)`,
	);
	const form = Object.values(doc.forms).find(
		(form) => form.name === "Visit with assigned contact",
	);
	const choices = form?.caseSelections;
	if (!form || choices?.length !== 2)
		throw new Error("Missing assigned contact route");
	const launch = {
		...request,
		form: form.uuid,
		entry: testUuid("link-under-the-earlier-choice"),
	};
	const first = await readFormOpeningAction(
		{
			...launch,
			carried: [{ selection: choices[0].uuid, caseId: "training-1" }],
		},
		device,
	);
	if (first.kind !== "opening" || !first.next)
		throw new Error("Could not start contact selection");
	expect(first.next.chosenCaseIds[request.module]).toBe("training-1");
	expect(first.next.under?.caseId).toBe("training-1");
	const moduleUuid = first.next.moduleUuid;
	const choose = (caseId: string, fromSearch = false) =>
		readFormOpeningAction(
			{
				...launch,
				previous: first.evidence,
				choice: {
					selection: choices[1].uuid,
					caseId,
					...(fromSearch && {
						search: {
							moduleUuid,
							caseType: "person",
							answers: [{ name: "case_id", value: caseId }],
						},
					}),
				},
			},
			device,
		);
	return { choose, choices, moduleUuid };
}

it.each(["android", "web-apps"] as const)(
	"applies the earlier choice to the contact list and checks Search on rewind as %s does",
	async (platform) => {
		const { choose, choices, moduleUuid } = await assignedContactUnderPerson(
			platform === "android" ? androidDevice() : webAppsDevice(),
		);
		expect((await choose("training-3")).kind).toBe("reopen");
		const approved = await choose("training-2");
		if (approved.kind !== "opening")
			throw new Error("Could not choose the contact under the first person");
		expect(approved.projection.choices).toEqual([
			{ selection: choices[0].uuid, caseId: "training-1" },
			{ selection: choices[1].uuid, caseId: "training-2" },
		]);

		// Search offers a held match outside the local parent link. Only
		// Web Apps rebuilds the linked list to select the matching ID.
		const searched = await choose("training-3", true);
		if (platform === "web-apps") {
			expect(searched).toMatchObject({
				kind: "record-not-selectable",
				refused: "form-step",
				searchRewind: true,
				menu: moduleUuid,
			});
			return;
		}
		expect(searched).toMatchObject({
			kind: "opening",
			projection: {
				complete: true,
				choices: [
					{ selection: choices[0].uuid, caseId: "training-1" },
					{ selection: choices[1].uuid, caseId: "training-3" },
				],
			},
		});
	},
);

it("writes each chosen record and replays the committed receipt after the saved snapshot expires", async () => {
	const { pool, device, request, first, app, next, doc, module } =
		await openPracticeForm(420);
	expect(JSON.parse(first.evidence.content).data.kind).toBe("stored");
	const second = await readFormOpeningAction(
		{
			...request,
			previous: first.evidence,
			choice: { selection: next.selectionUuid, caseId: "training-1" },
		},
		device,
	);
	if (second.kind !== "opening" || !second.next)
		throw new Error(`Could not open second choice: ${second.kind}`);
	const opened = await readFormOpeningAction(
		{
			...request,
			previous: second.evidence,
			choice: { selection: second.next.selectionUuid, caseId: "training-2" },
		},
		device,
	);
	if (opened.kind !== "opening" || opened.next)
		throw new Error(`Could not finish choices: ${opened.kind}`);
	expect(opened.projection.primaryCaseIds).toEqual(["training-2"]);
	const field = Object.values(doc.fields).find((field) => field.id === "note");
	if (!field) throw new Error("Fixture is missing its visit note");
	const mutation = {
		kind: "followup" as const,
		caseIds: ["training-2"],
		entryKey: request.entry,
		formUuid: request.form,
		attachmentRefs: [],
		formOpening: { run: request.run, module, evidence: opened.evidence },
		operationAnswers: {
			root: [{ fieldUuid: field.uuid, value: "Both visits confirmed" }],
			repeats: [],
		},
	};
	const submit = (payload = mutation) =>
		submitFormAction(
			payload,
			app,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
		);
	expect((await submit({ ...mutation, caseIds: ["training-3"] })).kind).toBe(
		"error",
	);
	const result = await submit();
	expect(result.kind).toBe("followup");
	const rows = await pool.query(
		`SELECT case_id, properties->>'first_note' AS first, properties->>'second_note' AS second
		FROM cases WHERE app_id=$1 AND case_id IN ('training-1','training-2','protected-other-worker') ORDER BY case_id`,
		[app],
	);
	expect(rows.rows).toEqual([
		{
			case_id: "protected-other-worker",
			first: "outside this restore",
			second: null,
		},
		{ case_id: "training-1", first: "Both visits confirmed", second: null },
		{
			case_id: "training-2",
			first: expect.not.stringMatching(/confirmed/),
			second: "Both visits confirmed",
		},
	]);
	expect(
		(await pool.query("SELECT count(*)::int AS n FROM form_opening_data"))
			.rows[0],
	).toEqual({ n: 1 });
	await pool.query(
		"UPDATE form_opening_data SET expires_at=clock_timestamp()-interval '1 second'",
	);
	expect(
		(
			await readFormOpeningAction(
				{ ...request, previous: opened.evidence, restore: true },
				device,
			)
		).kind,
	).toBe("reopen");
	expect(await reclaimExpiredFormOpeningData()).toBe(1);
	expect(await submit()).toEqual(result);
});

it("saves the rich lookup value from the signed opening after its live row changes", async () => {
	const scope = { projectId: project, actorId: member.id, role: "owner" };
	const liveEdit: { apply?: () => Promise<unknown> } = {};
	const { pool, device, request, first, app, next, doc, module } =
		await openPracticeForm(3, async (blueprint) => {
			const { tables } = await h
				.db()
				.transaction()
				.execute(async (tx) =>
					applyLookupAuthoringBatchInTransaction(
						tx,
						await authorizeLookupWriteInTransaction(tx, scope, "edit"),
						{
							createTables: [
								{
									key: "visits",
									name: "Visits",
									tag: "visits",
									columns: [],
									attributes: [{ wireName: "note", label: "Note" }],
									rows: [
										{
											key: "row",
											cells: [],
											content: { attributes: { note: "At form opening" } },
										},
									],
								},
							],
						},
					),
				);
			const [created] = tables;
			const { tableId } = created;
			const table = await getLookupTable(scope, tableId);
			const attribute = table.attributes?.[0];
			const row = created.rowIds[0];
			const visit = Object.values(blueprint.forms).find(
				(form) => form.name === "Visit two people",
			);
			const write = visit?.caseOperations?.[0].writes?.[0];
			if (!attribute || !row || !write)
				throw new Error("Missing the signed lookup fixture.");
			write.value = tableLookup(
				tableId,
				{ attributeId: attribute.id },
				matchAll(),
			);
			liveEdit.apply = () =>
				updateLookupRow(scope, {
					tableId,
					rowId: row.id,
					expectedTableRevision: table.tableRevision,
					values: {},
					content: { attributes: { [attribute.id]: "Edited while open" } },
				});
		});
	const second = await readFormOpeningAction(
		{
			...request,
			previous: first.evidence,
			choice: { selection: next.selectionUuid, caseId: "training-1" },
		},
		device,
	);
	if (second.kind !== "opening" || !second.next)
		throw new Error("Could not open the second case choice.");
	const opened = await readFormOpeningAction(
		{
			...request,
			previous: second.evidence,
			choice: { selection: second.next.selectionUuid, caseId: "training-2" },
		},
		device,
	);
	const note = Object.values(doc.fields).find((field) => field.id === "note");
	if (opened.kind !== "opening" || opened.next || !note || !liveEdit.apply)
		throw new Error("Could not finish the form opening.");
	await liveEdit.apply();
	const result = await submitFormAction(
		{
			kind: "followup",
			caseIds: ["training-2"],
			entryKey: request.entry,
			formUuid: request.form,
			attachmentRefs: [],
			formOpening: { run: request.run, module, evidence: opened.evidence },
			operationAnswers: {
				root: [{ fieldUuid: note.uuid, value: "Seen today" }],
				repeats: [],
			},
		},
		app,
		request.blueprintDigest,
		undefined,
		undefined,
		undefined,
		device,
	);
	expect(result).toMatchObject({ kind: "followup" });
	const saved = await pool.query(
		"SELECT properties->>'second_note' AS note FROM cases WHERE app_id=$1 AND case_id='training-2'",
		[app],
	);
	expect(saved.rows).toEqual([{ note: "At form opening" }]);
});

it("pins the original form's write with each entry's own lookup choice", async () => {
	const scope = { projectId: project, actorId: member.id, role: "owner" };
	const shared = testUuid("shared-lookup-entry");
	const tableIds: string[] = [];
	const { pool, device, request, first, app, doc, module } =
		await openPracticeForm(3, async (blueprint) => {
			const { tables } = await h
				.db()
				.transaction()
				.execute(async (tx) =>
					applyLookupAuthoringBatchInTransaction(
						tx,
						await authorizeLookupWriteInTransaction(tx, scope, "edit"),
						{
							createTables: [
								["write", "Pinned write"],
								["original", "training-1"],
								["shared", "training-3"],
								["next_step", "enabled"],
							].map(([key, value]) => ({
								key,
								name: key,
								tag: key,
								columns: [
									{
										key: "value",
										wireName: "value",
										label: "Value",
										dataType: "text",
									},
								],
								rows: [{ key: "row", cells: [{ columnKey: "value", value }] }],
							})),
						},
					),
				);
			const definitions = await Promise.all(
				tables.map(({ tableId }) => getLookupTable(scope, tableId)),
			);
			const [writeTable, originalTable, sharedTable, linkTable] = definitions;
			tableIds.push(...definitions.map((table) => table.id));
			const uses = (table: typeof originalTable): FormSelectionSource => ({
				kind: "table",
				table: table.id,
				column: table.columns[0].id,
			});
			const visit = Object.values(blueprint.forms).find(
				(form) => form.name === "Visit two people",
			);
			const choices = visit?.caseSelections;
			const firstPerson = choices?.find((row) => row.tag === "first");
			const write = visit?.caseOperations?.[0].writes?.[0];
			if (!visit || !choices || !firstPerson || !write)
				throw new Error("Missing the form shared by both lookup routes.");
			firstPerson.source = uses(originalTable);
			// The base fixture supplies this choice through a link. Once it
			// comes from a table, that link can carry only the other choice.
			const incoming = Object.values(blueprint.forms).find(
				(form) => form.name === "Open the assigned pair",
			)?.formLinks?.[0];
			if (incoming?.datums === undefined)
				throw new Error("Missing the original form's incoming link.");
			incoming.datums = incoming.datums.filter(
				({ name }) =>
					name.kind !== "form-selection" || name.selection !== firstPerson.uuid,
			);
			write.value = tableLookup(
				writeTable.id,
				writeTable.columns[0].id,
				matchAll(),
			);
			const menu = blueprint.moduleOrder[0];
			visit.formLinks = [
				{
					uuid: testUuid("original-lookup-next-step"),
					target: { type: "module", moduleUuid: menu },
					condition: eq(
						tableLookup(linkTable.id, linkTable.columns[0].id, matchAll()),
						literal("enabled"),
					),
				},
			];
			blueprint.forms[shared] = {
				uuid: shared,
				name: "Shared visits",
				id: "shared_visits",
				type: visit.type,
				shadowOf: {
					form: visit.uuid,
					selections: choices.map((row) => ({
						kind: "replace",
						selection: row.uuid,
						caseType: row.caseType,
						source:
							row === firstPerson
								? {
										kind: "expression",
										value: tableLookup(
											sharedTable.id,
											sharedTable.columns[0].id,
											matchAll(),
										),
									}
								: row.source,
					})),
				},
			};
			blueprint.formOrder[menu].push(shared);
			blueprint.fieldOrder[shared] = [];
		});
	const sharedRequest = {
		...request,
		form: shared,
		entry: testUuid("the-shared-lookup-visit"),
	};
	const sharedOpening = await readFormOpeningAction(sharedRequest, device);
	if (sharedOpening.kind !== "opening")
		throw new Error(`Could not open the shared form: ${sharedOpening.kind}`);
	const note = Object.values(doc.fields).find((field) => field.id === "note");
	if (!note) throw new Error("Missing the shared form's original question.");
	const [writeTableId, originalTableId, sharedTableId, linkTableId] = tableIds;
	const firstSelection = doc.forms[request.form].caseSelections?.find(
		(row) => row.tag === "first",
	);
	if (!firstSelection) throw new Error("Missing the route's automatic choice.");
	let originalEvidence: typeof first.evidence | undefined;
	for (const [launch, opening, routeTables, firstCase, ownCase, answer] of [
		[
			request,
			first,
			[originalTableId, linkTableId],
			"training-1",
			"training-2",
			"Original route",
		],
		[
			sharedRequest,
			sharedOpening,
			[sharedTableId],
			"training-3",
			"training-1",
			"Shared route",
		],
	] as const) {
		expect(Object.keys(opening.projection.lookup.rowsByTable).sort()).toEqual(
			[writeTableId, ...routeTables].sort(),
		);
		if (!opening.next) throw new Error("Missing the remaining manual choice.");
		const completed = await readFormOpeningAction(
			{
				...launch,
				previous: opening.evidence,
				choice: { selection: opening.next.selectionUuid, caseId: ownCase },
			},
			device,
		);
		if (completed.kind !== "opening" || completed.next)
			throw new Error("Could not complete the form's route.");
		expect(completed.projection.resolvedEntries[firstSelection.uuid]).toBe(
			firstCase,
		);
		const submit = (evidence: typeof completed.evidence) =>
			submitFormAction(
				{
					kind: "followup",
					caseIds: [ownCase],
					entryKey: launch.entry,
					formUuid: launch.form,
					attachmentRefs: [],
					formOpening: { run: launch.run, module, evidence },
					operationAnswers: {
						root: [{ fieldUuid: note.uuid, value: answer }],
						repeats: [],
					},
				},
				app,
				launch.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
			);
		if (originalEvidence)
			expect(await submit(originalEvidence)).toEqual({
				kind: "error",
				message:
					"This form's opening records could not be verified. Reopen the form to load them again.",
			});
		expect(await submit(completed.evidence)).toMatchObject({
			kind: "followup",
		});
		originalEvidence = completed.evidence;
	}
	const saved = await pool.query(
		`SELECT case_id, properties->>'first_note' AS first, properties->>'second_note' AS second
		FROM cases WHERE app_id=$1 AND case_id IN ('training-1','training-2','training-3')
		ORDER BY case_id`,
		[app],
	);
	expect(saved.rows.map((row) => [row.case_id, row.second])).toEqual([
		["training-1", "Pinned write"],
		["training-2", "Pinned write"],
		["training-3", null],
	]);
	expect(saved.rows[0].first).toBe("Original route");
	expect(saved.rows[2].first).toBe("Shared route");
});

it.each([false, true])(
	"keeps the childless Basic case clock and access only when a Save to Case update is present (%s)",
	async (heldUpdate) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic childless opening secret");
		const app = "signed-childless-case";
		const built = buildDoc({
			appId: app,
			caseTypes: [
				{
					name: "person",
					properties: [
						{ name: "old_clock", label: "Old clock", data_type: "time" },
						{ name: "utc_clock", label: "UTC clock", data_type: "time" },
					],
				},
			],
			modules: [
				{
					name: "Visits",
					caseType: "person",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Record a visit",
							type: "followup",
							fields: [{ kind: "text", id: "note", label: "Note" }],
						},
						{
							name: "Review a visit",
							type: "followup",
							fields: [{ kind: "text", id: "review", label: "Review" }],
						},
					],
				},
			],
		});
		const module = built.moduleOrder[0];
		const [form, review] = built.formOrder[module];
		const doc = editDoc(built, (doc) => {
			if (heldUpdate) {
				const own = doc.forms[form].caseOperations?.find(
					(operation) => operation.action === "own",
				);
				if (own === undefined)
					throw new Error("The fixture has no own case operation.");
				own.placement = {
					kind: "save-to-case",
					path: ["nova_operations", "patient"],
				};
			}
		});
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		await h.seedProjectMember(member.id, project, "editor");
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		const before = new Date("2025-09-30T10:00:00Z");
		const caseId = "training-childless";
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,modified_on,properties,legacy_time_tags)
		VALUES ($1,$2,$3,'person','Training case','open',$4,$5,
			'{"old_clock":"10:00:00.000Z","utc_clock":"10:00:00.000Z"}',
			'{"old_clock":"10:00:00.000Z"}')`,
			[app, project, caseId, member.id, before],
		);
		const blueprintDigest = await blueprintRevisionDigest(doc);
		const device = webAppsDevice();
		const run = testUuid("childless-device-run");
		const entry = testUuid("childless-device-entry");
		const bind = { app, module, run, blueprintDigest, bound: [caseId] };
		const opening = await readFormOpeningAction(
			{ ...bind, form, entry },
			device,
		);
		if (opening.kind !== "opening")
			throw new Error(`Expected an opening, got ${opening.kind}`);
		const result = await submitFormAction(
			{
				kind: "followup",
				caseIds: [caseId],
				entryKey: entry,
				formUuid: form,
				attachmentRefs: [],
				formOpening: { module, run, evidence: opening.evidence },
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
		);
		expect(result.kind).toBe("followup");
		const history = await pool.query<{ modified_on: Date }>(
			"SELECT modified_on FROM cases WHERE app_id=$1 AND case_id=$2",
			[app, caseId],
		);
		expect(history.rows[0].modified_on.getTime()).toBeGreaterThan(
			before.getTime(),
		);
		const next = {
			...bind,
			form: review,
			entry: testUuid("childless-signed-review"),
			receiptRange: { first: entry, last: entry },
		};
		const carried = await readFormOpeningAction(next, device);
		if (carried.kind !== "opening")
			throw new Error(`Expected a continuing opening, got ${carried.kind}`);
		const deviceCase = carried.projection.cases.rows.find(
			(row) => row.case_id === caseId,
		);
		expect(deviceCase?.modified_on).toBe(
			(heldUpdate ? history.rows[0].modified_on : before).toISOString(),
		);
		expect(deviceCase?.deviceLocalModifiedOn).toBe(
			heldUpdate ? true : undefined,
		);
		expect(deviceCase?.deviceLocalOpenedOn).toBeUndefined();
		const restored = restoreOpeningCases(carried.projection.cases);
		const clocks = restored.rows.find((row) => row.case_id === caseId);
		if (!clocks)
			throw new Error("The next form should keep its worker's case.");
		expect(clocks.properties).toEqual({
			old_clock: "10:00:00.000Z",
			utc_clock: "10:00:00.000Z",
		});
		expect(
			restoredCaseValue(clocks, "old_clock", clocks.properties.old_clock),
		).toBe("10:00:00.000");
		expect(
			restoredCaseValue(clocks, "utc_clock", clocks.properties.utc_clock),
		).toBe("10:00:00.000Z");
		expect(carried.projection.submittedCaseIds ?? []).toEqual(
			heldUpdate ? [caseId] : [],
		);
		await pool.query(
			"UPDATE cases SET owner_id='another-worker' WHERE app_id=$1 AND case_id=$2",
			[app, caseId],
		);
		expect((await readFormOpeningAction(next, device)).kind).toBe(
			heldUpdate ? "opening" : "record-unavailable",
		);
	},
);

it("carries the submission into its continuing device run even when the signed entry ran separately", async () => {
	const otherWorker = testUuid("carry-other-worker");
	const continuingRun = testUuid("carry-continuing-run");
	const { pool, device, request, first, app, next, doc, module } =
		await openPracticeForm(
			3,
			(blueprint) => {
				blueprint.personas = {
					[otherWorker]: { uuid: otherWorker, name: "Another worker" },
				};
				blueprint.personaOrder = [otherWorker];
			},
			true,
			androidDevice(),
		);
	const second = await readFormOpeningAction(
		{
			...request,
			previous: first.evidence,
			choice: { selection: next.selectionUuid, caseId: "training-1" },
		},
		device,
	);
	if (second.kind !== "opening" || !second.next)
		throw new Error(`Could not open second choice: ${second.kind}`);
	const opened = await readFormOpeningAction(
		{
			...request,
			previous: second.evidence,
			choice: { selection: second.next.selectionUuid, caseId: "training-2" },
		},
		device,
	);
	if (opened.kind !== "opening") throw new Error("Could not finish choices");
	const note = Object.values(doc.fields).find((field) => field.id === "note");
	if (!note) throw new Error("Fixture is missing its visit note");
	const resumed = await authorizeSavedFormReceiptRun(
		{
			...request,
			previous: opened.evidence,
			restore: true,
			resumeInto: continuingRun,
		},
		device,
	);
	if (!resumed)
		throw new Error("Could not authorize the saved entry's new device run");
	const mutation = {
		kind: "followup" as const,
		caseIds: ["training-2"],
		entryKey: request.entry,
		formUuid: request.form,
		attachmentRefs: [],
		formOpening: { run: request.run, module, evidence: opened.evidence },
		operationAnswers: {
			root: [{ fieldUuid: note.uuid, value: "Seen today" }],
			repeats: [],
		},
	};
	const submit = (run: string, transition?: typeof resumed) =>
		submitFormAction(
			mutation,
			app,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			transition,
		);
	expect(
		(await submit(continuingRun, { ...resumed, to: request.run })).kind,
	).not.toBe("followup");
	const result = await submit(continuingRun, resumed);
	expect(result.kind).toBe("followup");
	if (result.kind !== "followup")
		throw new Error("The receipt did not record a follow-up.");
	expect(result.deviceJournal).toMatchObject({ order: "1" });
	expect(await submit(continuingRun, resumed)).toEqual(result);
	const { deviceJournal: _journal, ...beforeTransition } = result;
	expect(await submit(request.run)).toEqual({
		...beforeTransition,
		receiptOutsideRun: true,
	});
	// The case leaves this worker's restore, as a case the entry closed does;
	// the device keeps it until it syncs.
	await pool.query(
		"UPDATE cases SET owner_id='another-worker' WHERE app_id=$1 AND case_id='training-2'",
		[app],
	);
	// A follow-up of the review menu, which opens on the case it is given.
	const review = Object.values(doc.forms).find(
		(form) => form.name === "Review a visit",
	);
	const reviewMenu = doc.moduleOrder.find((uuid) =>
		doc.formOrder[uuid]?.includes(review?.uuid as never),
	);
	if (!review || !reviewMenu) throw new Error("Fixture is missing its review");
	const following = {
		...request,
		run: continuingRun,
		module: reviewMenu,
		form: review.uuid,
		entry: testUuid("following-entry"),
		bound: ["training-2"],
	};
	expect((await readFormOpeningAction(following, device)).kind).toBe(
		"record-unavailable",
	);
	const afterSubmission = await readFormOpeningAction(
		{
			...following,
			receiptRange: { first: request.entry, last: request.entry },
		},
		device,
	);
	if (afterSubmission.kind !== "opening")
		throw new Error(
			`Could not open after the submission: ${afterSubmission.kind}`,
		);
	expect(afterSubmission.projection.primaryCaseIds).toEqual(["training-2"]);
	expect(afterSubmission.projection.submittedCaseIds).toContain("training-2");
	for (const wrongScope of [
		{ run: request.run },
		{ run: testUuid("new-run") },
		{ persona: otherWorker },
	]) {
		expect(
			(
				await readFormOpeningAction(
					{
						...following,
						...wrongScope,
						receiptRange: { first: request.entry, last: request.entry },
					},
					device,
				)
			).kind,
		).toBe("reopen");
	}
	const originalSession = member.session;
	try {
		member.session = "separate-signed-entry-auth-session";
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		expect(
			(
				await readFormOpeningAction(
					{
						...following,
						receiptRange: { first: request.entry, last: request.entry },
					},
					device,
				)
			).kind,
		).toBe("reopen");
	} finally {
		member.session = originalSession;
	}
	const anotherVisit = await readFormOpeningAction(
		{
			...following,
			entry: testUuid("following-entry-in-same-form"),
			receiptRange: { first: request.entry, last: request.entry },
		},
		device,
	);
	expect(anotherVisit).toMatchObject({
		kind: "opening",
		projection: { primaryCaseIds: ["training-2"], complete: true },
	});
	const linkedChoices = await readFormOpeningAction(
		{
			...request,
			run: continuingRun,
			entry: testUuid("linked-entry-to-the-same-form"),
			carried: [...opened.projection.choices],
			receiptRange: { first: request.entry, last: request.entry },
		},
		device,
	);
	expect(linkedChoices).toMatchObject({
		kind: "opening",
		projection: {
			choices: opened.projection.choices,
			primaryCaseIds: ["training-2"],
			complete: true,
		},
	});
	await pool.query(
		"UPDATE cases SET case_name='Standalone list only' WHERE app_id=$1 AND case_id IN ('training-1','training-3')",
		[app],
	);
	const newChoice = {
		...request,
		run: continuingRun,
		entry: testUuid("new-choice-after-submission"),
	};
	const newChoiceOpening = await readFormOpeningAction(
		{
			...newChoice,
			receiptRange: { first: request.entry, last: request.entry },
		},
		device,
	);
	if (newChoiceOpening.kind !== "opening" || !newChoiceOpening.next)
		throw new Error("Could not open a new choice after the submission");
	const { selectionUuid } = newChoiceOpening.next;
	const choose = (caseId: string) =>
		readFormOpeningAction(
			{
				...newChoice,
				previous: newChoiceOpening.evidence,
				choice: { selection: selectionUuid, caseId },
			},
			device,
		);
	// A worker's submission kept the first person on the device. A
	// different case that neither choice wrote still obeys the current list.
	expect(await choose("training-1")).toMatchObject({
		kind: "opening",
		projection: { choices: [{ caseId: "training-1" }] },
	});
	expect((await choose("training-3")).kind).toBe("reopen");
	// Restoring that entry keeps the case its submission left.
	expect(
		(
			await readFormOpeningAction(
				{
					...following,
					bound: undefined,
					previous: afterSubmission.evidence,
					restore: true,
				},
				device,
			)
		).kind,
	).toBe("opening");
	// Another entry's key opens nothing this actor did not commit.
	expect(
		(
			await readFormOpeningAction(
				{
					...following,
					receiptRange: {
						first: request.entry,
						last: testUuid("never-submitted"),
					},
				},
				device,
			)
		).kind,
	).toBe("reopen");
});

it("matches the device's numeric only-if-changed write onto a retained text property", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic numeric edit opening secret");
	const app = "mixed-text-numeric-edit";
	const number = testUuid("mixed-members-number");
	const text = testUuid("mixed-members-text");
	const built = buildDoc({
		appId: app,
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [{ name: "household", properties: [] }],
		modules: [
			{
				name: "Households",
				caseType: "household",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Count members",
						type: "followup",
						fields: [
							{
								kind: "int",
								id: "count",
								uuid: number,
								label: "Members",
								caseWrite: { caseType: "household", property: "members" },
							},
						],
					},
					{
						name: "Describe members",
						type: "followup",
						fields: [
							{
								kind: "text",
								id: "description",
								uuid: text,
								label: "Members",
								caseWrite: { caseType: "household", property: "members" },
							},
						],
					},
				],
			},
		],
	});
	const module = built.moduleOrder[0];
	const [count, describe] = built.formOrder[module];
	const doc = editDoc(built, (doc) => {
		// The fixture planner normally preloads an existing case field when
		// adding its write. Both actual HQ questions start blank in this slice.
		for (const field of [doc.fields[number], doc.fields[text]]) {
			if ("default_value" in field) delete field.default_value;
		}
		const write = doc.forms[count].caseOperations?.find(
			(operation) => operation.action === "own",
		)?.writes?.[0];
		if (!write) throw new Error("Expected the numeric own-case write");
		write.onlyIfChanged = true;
	});
	expect(doc.forms[count].openingAssignments ?? []).toEqual([]);
	expect(
		evaluateCommit({ nextDoc: doc, lookupContext: LOOKUP_CONTEXT_UNAVAILABLE }),
	).toEqual({ ok: true });
	expect(
		effectiveCaseTypes(doc).find((type) => type.name === "household")
			?.properties,
	).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ name: "members", data_type: "text" }),
		]),
	);

	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	await h.seedProjectMember(member.id, project, "editor");
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	// The prior writer keeps these lexical strings. The typed count compares
	// as a number even though the property stores text.
	const cases = [
		{ id: "date-text", before: "1970-01-08", answer: "7", after: "1970-01-08" },
		{ id: "decimal", before: "007.0", answer: "7", after: "007.0" },
		{ id: "leading-zero", before: "007", answer: "7", after: "007" },
		{ id: "missing", before: null, answer: "0", after: "0" },
		{ id: "negative-trim", before: " -007 ", answer: "-7", after: " -007 " },
		{ id: "ordinary-text", before: "several", answer: "7", after: "7" },
		{ id: "plus-sign", before: "+007", answer: "7", after: "7" },
	];
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		SELECT $1,$2,id,'household',id,'open',$3,'{}'::jsonb FROM unnest($4::text[]) AS id`,
		[app, project, member.id, cases.map(({ id }) => id)],
	);
	const blueprintDigest = await blueprintRevisionDigest(doc);
	const device = webAppsDevice();
	const run = testUuid("mixed-members-edit-run");
	const submit = async (
		form: typeof count,
		fieldUuid: typeof number,
		caseId: string,
		value: string,
	) => {
		const entry = testUuid(`${caseId}-${form}`);
		const opening = await readFormOpeningAction(
			{ app, module, form, entry, run, blueprintDigest, bound: [caseId] },
			device,
		);
		if (opening.kind !== "opening")
			throw new Error(`Expected a signed opening, got ${opening.kind}`);
		expect(opening.projection.primaryCaseIds).toEqual([caseId]);
		const result = await submitFormAction(
			{
				kind: "followup",
				caseIds: [caseId],
				formUuid: form,
				entryKey: entry,
				attachmentRefs: [],
				formOpening: { module, run, evidence: opening.evidence },
				operationAnswers: { root: [{ fieldUuid, value }], repeats: [] },
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
		);
		expect(result).toMatchObject({ kind: "followup" });
	};
	const read = async () =>
		(
			await pool.query<{ case_id: string; members: string | null }>(
				"SELECT case_id, properties->>'members' AS members FROM cases WHERE app_id = $1 AND project_id = $2 AND case_type = 'household' ORDER BY case_id",
				[app, project],
			)
		).rows;
	for (const { id, before } of cases) {
		if (before !== null) await submit(describe, text, id, before);
	}
	expect(await read()).toEqual(
		cases.map(({ id, before }) => ({ case_id: id, members: before })),
	);
	for (const { id, answer } of cases) {
		await submit(count, number, id, answer);
	}
	expect(await read()).toEqual(
		cases.map(({ id, after }) => ({ case_id: id, members: after })),
	);
});

it("keeps a Unicode property through a signed Android opening and submission", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed Unicode opening secret");
	const app = "unicode-case-property";
	const property = "aЖ١";
	const fieldUuid = testUuid("unicode-property-answer");
	const built = buildDoc({
		appId: app,
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		caseTypes: [{ name: "household", properties: [] }],
		modules: [
			{
				name: "Households",
				caseType: "household",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Review household",
						type: "followup",
						fields: [
							{
								kind: "text",
								id: "visit_note",
								uuid: fieldUuid,
								label: "Visit note",
								caseWrite: { caseType: "household", property },
							},
						],
					},
				],
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		doc.modules[doc.moduleOrder[0]].heldKind = "advanced";
	});
	expect(
		evaluateCommit({ nextDoc: doc, lookupContext: LOOKUP_CONTEXT_UNAVAILABLE }),
	).toEqual({ ok: true });
	expect(
		evaluateCommit({
			nextDoc: editDoc(doc, (draft) => {
				draft.appSettings.runsOnlyOn = "web-apps";
			}),
			lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
		}),
	).toMatchObject({
		ok: false,
		findings: expect.arrayContaining([
			expect.objectContaining({
				code: "PLATFORM_FEATURE_UNAVAILABLE",
				details: expect.objectContaining({
					feature: "advanced-case-property-name-requires-android",
				}),
			}),
		]),
	});
	const module = doc.moduleOrder[0];
	const [form] = doc.formOrder[module];
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	await h.seedProjectMember(member.id, project, "editor");
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	const caseId = "unicode-property-household";
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,$3,'household','Oak','open',$4,jsonb_build_object($5::text,'Before'))`,
		[app, project, caseId, member.id, property],
	);
	const device = androidDevice();
	const blueprintDigest = await blueprintRevisionDigest(doc);
	const run = testUuid("unicode-property-run");
	const entry = testUuid("unicode-property-entry");
	const opened = await readFormOpeningAction(
		{ app, module, form, entry, run, blueprintDigest, bound: [caseId] },
		device,
	);
	if (opened.kind !== "opening")
		throw new Error(`Could not open form: ${opened.kind}`);
	expect(opened.projection.primaryCaseIds).toEqual([caseId]);
	expect(
		await submitFormAction(
			{
				kind: "followup",
				caseIds: [caseId],
				formUuid: form,
				entryKey: entry,
				attachmentRefs: [],
				formOpening: { module, run, evidence: opened.evidence },
				operationAnswers: {
					root: [{ fieldUuid, value: "Cedar reviewed" }],
					repeats: [],
				},
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
		),
	).toMatchObject({ kind: "followup" });
	const stored = await pool.query<{ properties: unknown }>(
		"SELECT properties FROM cases WHERE app_id = $1 AND project_id = $2 AND case_id = $3",
		[app, project, caseId],
	);
	expect(stored.rows).toEqual([
		{ properties: { [property]: "Cedar reviewed" } },
	]);
});

it.each([
	{ variant: "parent", initialSeen: "before", checked: true },
	{ variant: "host", initialSeen: "before", checked: true },
	{ variant: "confirmation-to-parent", initialSeen: "before", checked: true },
	{ variant: "passive-message-to-host", initialSeen: "before", checked: true },
	{ variant: "combined", initialSeen: "before", checked: true },
	{ variant: "combined", initialSeen: "OK", checked: true },
	{ variant: "combined", initialSeen: "before", checked: false },
	{ variant: "combined-group", initialSeen: "before", checked: true },
	{ variant: "combined-fieldlist", initialSeen: "OK", checked: true },
	{ variant: "combined-fieldlist", initialSeen: "before", checked: false },
] as const)(
	"uses the signed automatic load for $variant with a previous answer of $initialSeen and checked=$checked",
	{ timeout: 15_000 },
	async ({ variant, initialSeen, checked }) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed case-load proof");
		const combined = variant.startsWith("combined");
		const grouped = combined && variant !== "combined";
		const writesLabelThroughLink = variant.includes("-to-");
		const interactive = combined || variant === "confirmation-to-parent";
		const fixture = writesLabelThroughLink
			? `automatic-load-${variant}`
			: combined
				? `automatic-load-confirmation-preload-edited-only-close${variant.slice("combined".length)}`
				: `automatic-load-${variant}-and-confirmation`;
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${fixture}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const app = `signed-automatic-load-${variant}-${initialSeen}-${checked}`;
		const source = editDoc(reading.doc, (draft) => {
			draft.appId = app;
		});
		const confirmation = Object.values(source.fields).find(
			(field) => field.id === "seen_label" && field.kind === "label",
		);
		const form = confirmation && formOfField(source, confirmation.uuid);
		const module =
			form &&
			source.moduleOrder.find((uuid) => source.formOrder[uuid]?.includes(form));
		if (!confirmation || !module || !form)
			throw new Error("The imported app must have the case review message.");
		const edit = "Did the worker review this visit?";
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: confirmation.uuid,
					targetKind: "label",
					patch: { label: { parts: [{ kind: "text", text: edit }] } },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const household = "label-witness-household";
		const chosen = "label-witness-member";
		const clinic = "clinic-holding-the-member";
		const unrelated = "label-witness-other";
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,$4,'household','Chosen household','open',$3,'{}'),
				($1,$2,$5,'member','Automatic member','open',$3,jsonb_build_object('seen',$8::text,'notes','From the selected member')),
				($1,$2,$6,'clinic','Host clinic','open',$3,'{}'),
				($1,$2,$7,'member','Unrelated member','open',$3,'{"seen":"unrelated"}')`,
			[
				app,
				project,
				member.id,
				household,
				chosen,
				clinic,
				unrelated,
				initialSeen,
			],
		);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
			VALUES ($1,$2,'household','parent','child',1),
				($2,$3,'clinic','host','extension',1)`,
			[chosen, household, clinic],
		);
		const device = androidDevice();
		const authorization = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorization.kind !== "ready" || !authorization.blueprint)
			throw new Error(`Could not load the edited app: ${authorization.kind}`);
		const doc = hydratePersistedBlueprint(authorization.blueprint);
		const request = {
			app,
			module,
			form,
			run: testUuid(`automatic-${variant}-run`),
			entry: testUuid(`automatic-${variant}-entry`),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const offered = await readFormOpeningAction(request, device);
		if (offered.kind !== "opening" || !offered.next)
			throw new Error(`Could not choose the household: ${offered.kind}`);
		const opened = await readFormOpeningAction(
			{
				...request,
				previous: offered.evidence,
				choice: { selection: offered.next.selectionUuid, caseId: household },
			},
			device,
		);
		if (opened.kind !== "opening" || opened.next || !opened.projection.complete)
			throw new Error(`Could not load the automatic record: ${opened.kind}`);
		const { projection, evidence } = opened;
		expect(projection.choices.map(({ caseId }) => caseId)).toEqual([household]);
		expect(Object.values(projection.resolvedEntries)).toContain(chosen);
		const cases = restoreOpeningCases(projection.cases);
		const byId = new Map(
			cases.rows.map((row) => [row.case_id, previewCaseChoiceOf(row)]),
		);
		const choice = (id: string) => {
			const row = byId.get(id);
			if (!row) throw new Error(`The signed restore is missing ${id}.`);
			return row;
		};
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorization.identity);
			await controller.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: projection.primaryCaseIds.map(choice),
				entryChoices: projection.choices.map(({ selection, caseId }) => ({
					...choice(caseId),
					selectionUuid: selection,
				})),
				openedEntryKey: request.entry,
				menuSelections: {},
				heldEntryValues: projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(projection.lookup),
			});
			const editedMessage = doc.fields[confirmation.uuid];
			if (editedMessage?.kind !== "label")
				throw new Error("The saved question must be a confirmation message.");
			expect(editedMessage.label.parts).toEqual([{ kind: "text", text: edit }]);
			expect(editedMessage.askForConfirmation === true).toBe(interactive);
			if (interactive && checked) {
				const path = grouped
					? "/data/visit_details/seen_label"
					: "/data/seen_label";
				expect(await controller.setValueAtAsync(path, "OK")).toBe(true);
			}
			const note = "Notes from the worker";
			expect(await controller.setValueAtAsync("/data/notes", note)).toBe(true);
			const validation = await controller.validateAllAsync();
			expect(validation.kind).toBe("valid");
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: projection.primaryCaseIds },
				request.entry,
				validation,
			);
			if (!ready) throw new Error("Preview must prepare the linked write.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe(ready.mutation.kind);
			const target = variant.endsWith("parent") ? household : clinic;
			const { rows } = await pool.query(
				`SELECT case_id, status, properties->>'seen' AS seen,
					properties->>'notes' AS notes, properties->>'last_visit' AS last_visit
				FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id=ANY($3::text[])`,
				[app, project, [household, chosen, clinic, unrelated]],
			);
			expect(rows).toHaveLength(4);
			if (combined) {
				expect(rows).toEqual(
					expect.arrayContaining([
						{
							case_id: chosen,
							status: "closed",
							seen: checked ? "OK" : "From the selected member",
							notes: note,
							last_visit: null,
						},
						{
							case_id: unrelated,
							status: "open",
							seen: "unrelated",
							notes: null,
							last_visit: null,
						},
						{
							case_id: household,
							status: "open",
							seen: null,
							notes: null,
							last_visit: null,
						},
						{
							case_id: clinic,
							status: "open",
							seen: null,
							notes: null,
							last_visit: null,
						},
					]),
				);
				return;
			}
			expect(rows).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						case_id: chosen,
						seen: writesLabelThroughLink ? initialSeen : "OK",
						last_visit: null,
					}),
					expect.objectContaining({
						case_id: unrelated,
						seen: "unrelated",
						last_visit: null,
					}),
					expect.objectContaining({
						case_id: target,
						seen: writesLabelThroughLink ? "OK" : null,
						last_visit: note,
					}),
					expect.objectContaining({
						case_id: target === household ? clinic : household,
						seen: null,
						last_visit: null,
					}),
				]),
			);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);

const submittedMixedValues = [
	{
		source: "multiple-choices-and-text",
		answers: [
			{ field: "clock", value: "evening morning", expected: "evening morning" },
			{ field: "note", value: "Before sunrise", expected: "Before sunrise" },
		],
	},
	{
		source: "instant-and-day",
		answers: [
			{
				field: "seen_at",
				value: "2025-04-06T06:24:47.125Z",
				expected: "2025-04-06T06:24:47.125000Z",
			},
			{
				field: "note",
				value: "2025-04-06T06:24:47.125Z",
				expected: "2025-04-06",
			},
		],
	},
] as const;
it.each(submittedMixedValues)(
	"keeps each writer's submitted value in the signed $source journey",
	{ timeout: 18_000 },
	async ({ source, answers }) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed mixed case property");
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/mixed-${source}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...fixture, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const app = `signed-${source}`;
		const caseId = "imported-person";
		const blueprint = editDoc(reading.doc, (draft) => {
			draft.appId = app;
		});
		const module = blueprint.moduleOrder.find(
			(id) => blueprint.modules[id].name === "People",
		);
		const note = Object.values(blueprint.fields).find(
			(field) => field.id === "note",
		);
		if (!module || (note?.kind !== "datetime" && note?.kind !== "text"))
			throw new Error("The captured HQ app must have its original note.");
		const edit = "Describe the arrival";
		const edited = mutationCommitVerdict(
			blueprint,
			[
				{
					kind: "updateField",
					uuid: note.uuid,
					targetKind: note.kind,
					patch: { label: { parts: [{ kind: "text", text: edit }] } },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,$3,'person','Person','open',$4,'{"arrival":"before"}')`,
			[app, project, caseId, member.id],
		);
		const device = androidDevice();
		const authorization = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorization.kind !== "ready" || !authorization.blueprint)
			throw new Error(`Could not load the edited app: ${authorization.kind}`);
		const doc = hydratePersistedBlueprint(authorization.blueprint);
		const request = {
			app,
			module,
			run: testUuid(`run-${source}`),
			blueprintDigest: await blueprintRevisionDigest(doc),
			bound: [caseId],
		};
		for (const { field, value, expected } of answers) {
			const question = Object.values(doc.fields).find(
				(value) => value.id === field,
			);
			const form = question && doc.fieldParent[question.uuid];
			if (!question || !form)
				throw new Error(`Missing ${field} in the imported app.`);
			const entry = testUuid(`entry-${source}-${field}`);
			const opened = await readFormOpeningAction(
				{ ...request, form, entry },
				device,
			);
			if (opened.kind !== "opening" || !opened.projection.complete)
				throw new Error(`Could not open ${field}: ${opened.kind}`);
			const snapshot = restoreOpeningCases(opened.projection.cases);
			const row = snapshot.rows.find((one) => one.case_id === caseId);
			if (!row)
				throw new Error("The signed restore must contain the original case.");
			const store = createBlueprintDocStore();
			store.getState().load(doc);
			const controller = new EngineController();
			try {
				controller.setDocStore(store);
				controller.setPreviewDevice(device);
				controller.setPreviewIdentity(authorization.identity);
				await controller.activateFormAsync(
					form,
					undefined,
					snapshot,
					undefined,
					{
						appId: app,
						boundCases: [previewCaseChoiceOf(row)],
						openedEntryKey: entry,
						menuSelections: {},
						heldEntryValues: opened.projection.resolvedEntries,
						openingLookup: restoreOpeningLookup(opened.projection.lookup),
					},
				);
				expect(await controller.setValueAtAsync(`/data/${field}`, value)).toBe(
					true,
				);
				const ready = await controller.computeSubmissionMutationAsync(
					{ caseIds: [caseId] },
					entry,
				);
				if (!ready) throw new Error("Preview must prepare the case write.");
				const saved = await submitFormAction(
					{
						...ready.mutation,
						formOpening: {
							run: request.run,
							module,
							evidence: opened.evidence,
						},
					},
					app,
					request.blueprintDigest,
					undefined,
					undefined,
					undefined,
					device,
					undefined,
					request.run,
				);
				expect(saved.kind, JSON.stringify(saved)).toBe("followup");
				const stored = await pool.query(
					`SELECT case_name, properties->'arrival' AS arrival FROM cases
					WHERE app_id=$1 AND project_id=$2 AND case_id=$3`,
					[app, project, caseId],
				);
				expect(stored.rows).toEqual([
					{ case_name: "Person", arrival: expected },
				]);
			} finally {
				controller.dispose();
				await controller.awaitSettled();
			}
		}
	},
);

it.each([
	["tile-group-key-filter-source.json", "connection-key"],
	["tile-group-case-field-source.json", "case-property"],
	["tile-group-sibling-connection-source.json", "sibling-connection"],
	["tile-group-current-count-source.json", "original-context"],
] as const)(
	"keeps the HQ grouped list's key and selected case through a signed visit (%s)",
	async (file, groupingSource) => {
		const readsCaseField = groupingSource !== "connection-key";
		const readsOriginalContext = groupingSource === "original-context";
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic HQ group key opening");
		const fixture = JSON.parse(
			readFileSync(`proof/hq-reads/worker-choice-journeys/${file}`, "utf8"),
		) as LaneReadInput;
		const read = await readForLane(fixture);
		if (read.kind !== "read") throw new Error(JSON.stringify(read));
		const app = "signed-tile-group-key";
		const source = editDoc(read.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [form] = source.formOrder[module];
		const connection = readsCaseField ? "parent" : "my.parent";
		const title = "Review the visit";
		const notes = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "notes",
		);
		if (!notes) throw new Error("The grouped visit has no notes question.");
		const edited = mutationCommitVerdict(
			source,
			[
				{ kind: "renameForm", uuid: form, newId: title },
				...(readsOriginalContext
					? [
							{
								kind: "updateField",
								uuid: notes,
								targetKind: "text",
								patch: {
									label: {
										parts: [
											{ kind: "text", text: "Grouping target " },
											{
												kind: "value",
												expression: term({
													kind: "session-datum",
													datum: { kind: "tile-group-parents", module },
												}),
											},
										],
									},
								},
							} as const,
						]
					: []),
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		SELECT $1,$2,id,kind,name,'open',$3,jsonb_build_object('outcome', 'Referred')
		FROM (VALUES ('ada','visit','Ada'), ('ben','visit','Ben'), ('cal','visit','Cal'),
		('eve','visit','Eve'), ('h1','household','First home'), ('h2','household','Second home')) AS cases(id,kind,name)`,
			[app, project, member.id],
		);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,identifier,relationship,depth,target_case_type)
		VALUES ('ada','h1',$1,'child',1,'household'),
		('ben','h2',$1,'extension',1,'household'), ('cal','h1',$1,'child',1,'household')`,
			[connection],
		);
		if (groupingSource === "sibling-connection" || readsOriginalContext)
			await pool.query(
				`INSERT INTO case_indices (case_id,ancestor_id,identifier,relationship,depth,target_case_type)
				VALUES ('ada','h2','peer','child',1,'household')`,
			);
		const device = webAppsDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.forms[form].name).toBe(title);
		const listed = await loadCasesAction({
			appId: app,
			moduleUuid: module,
			caseType: "visit",
			device,
			blueprint: doc,
			caseListConfig: doc.modules[module].caseListConfig,
			page: { offset: 0, limit: 10 },
		});
		if (listed.kind !== "rows" || !listed.grouped)
			throw new Error(JSON.stringify(listed));
		expect(
			listed.grouped.groups.map(({ key, rows }) => [
				key,
				rows.map((row) => row.case_id),
			]),
		).toEqual(
			readsCaseField
				? [
						["h1", ["ada"]],
						["", ["ben", "cal", "eve"]],
					]
				: [
						["child", ["ada", "cal"]],
						["", ["ben", "eve"]],
					],
		);
		const request = {
			app,
			module,
			form,
			bound: ["ada"],
			run: testUuid("signed-group-list-run"),
			entry: testUuid("signed-group-list-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw new Error(JSON.stringify(opening));
		const snapshot = restoreOpeningCases(opening.projection.cases);
		const selected = snapshot.rows.find((row) => row.case_id === "ada");
		if (!selected) throw new Error("The group card case was not restored.");
		await pool.query(
			`UPDATE case_indices SET ancestor_id='h2', relationship='extension'
		WHERE case_id='ada' AND identifier=$1 AND depth=1`,
			[connection],
		);
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, snapshot, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(selected)],
				menuSelections: {},
				openedEntryKey: request.entry,
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			if (!readsCaseField)
				expect(engine.store.getState()[notes]?.resolvedLabel).toBe(
					"Grouping target child",
				);
			if (readsOriginalContext)
				expect(engine.store.getState()[notes]?.resolvedLabel?.trim()).toBe(
					"Grouping target",
				);
			const note = "Visited and reviewed";
			expect(await engine.setValueAtAsync("/data/notes", note)).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: ["ada"] },
				request.entry,
			);
			if (!ready)
				throw new Error("Preview could not submit the grouped visit.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("followup");
			const actual = await pool.query(
				"SELECT case_id, properties->>'outcome' AS outcome FROM cases WHERE app_id=$1 AND project_id=$2 AND case_type='visit' ORDER BY case_id",
				[app, project],
			);
			expect(actual.rows).toEqual([
				{ case_id: "ada", outcome: readsCaseField ? "Referred" : note },
				{ case_id: "ben", outcome: "Referred" },
				{ case_id: "cal", outcome: "Referred" },
				{ case_id: "eve", outcome: "Referred" },
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	["case", "no", "with-secondary-menu"],
	["case", "yes", "with-secondary-menu"],
	["household", "no", "with-secondary-menu"],
	["household", "yes", "with-secondary-menu"],
	["case", "no", "kept-origins"],
	["case", "yes", "kept-origins"],
	["household", "no", "kept-origins"],
	["household", "yes", "kept-origins"],
	["case", "no", "without-secondary-menu"],
	["case", "yes", "without-secondary-menu"],
	["household", "no", "without-secondary-menu"],
	["household", "yes", "without-secondary-menu"],
	["facility", "no", "mixed-settings-hidden"],
	["facility", "yes", "mixed-settings-hidden"],
	["household", "no", "mixed-settings-hidden"],
	["household", "yes", "mixed-settings-hidden"],
] as const)(
	"keeps later case writes after optional HQ group retype of %s (%s, %s)",
	async (selectedType, decision, sourceType) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic scoped case changes");
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/scoped-group-retype-${sourceType}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(fixture);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = "signed-scoped-case-changes";
		const [module] = imported.doc.moduleOrder;
		const [, form] = imported.doc.formOrder[module];
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		expect(source.modules[module].caseListConfig?.additionalCaseTypes).toEqual(
			sourceType === "mixed-settings-hidden"
				? ["facility", "household"]
				: ["household"],
		);
		expect(
			Object.values(source.modules).some(
				(menu) => menu.caseType === "household",
			),
		).toBe(
			sourceType === "with-secondary-menu" || sourceType === "kept-origins",
		);
		const sourceProperties =
			sourceType !== "kept-origins"
				? {}
				: selectedType === "case"
					? { quantity: "007" }
					: { classification: "blue" };
		if (sourceType === "kept-origins")
			expect(
				source.caseTypes?.find(({ name }) => name === "visit")?.properties,
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ name: "quantity", data_type: "int" }),
					expect.objectContaining({
						name: "classification",
						data_type: "text",
					}),
				]),
			);
		const group = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "departure",
		);
		if (!group)
			throw new Error("The imported form is missing the Departure group.");
		const label = {
			parts: [{ kind: "text" as const, text: "Notes when leaving" }],
		};
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: group,
					targetKind: "group",
					patch: { label },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));

		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		const caseId = "scoped-notes";
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,$3,$5,'Earlier name','open',$4,$6)`,
			[
				app,
				project,
				caseId,
				member.id,
				selectedType,
				JSON.stringify({ ...sourceProperties, prior_note: "Keep this" }),
			],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw new Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.fields[group]).toMatchObject({ label });
		const request = {
			app,
			module,
			form,
			bound: [caseId],
			run: testUuid(`scoped-case-changes-${decision}`),
			entry: testUuid(`scoped-case-changes-entry-${decision}`),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const restored = restoreOpeningCases(opened.projection.cases);
		const row = restored.rows.find((one) => one.case_id === caseId);
		if (!row) throw new Error("Preview did not restore the selected record.");

		const readRows = () =>
			pool.query(
				"SELECT case_id, case_type, case_name, properties FROM cases WHERE app_id=$1 AND project_id=$2 ORDER BY case_id",
				[app, project],
			);
		const otherCases = (await readRows()).rows.filter(
			(caseRow) => caseRow.case_id !== caseId,
		);
		expect(otherCases).toEqual([
			expect.objectContaining({
				case_type: "commcare-user",
				properties: expect.objectContaining({ hq_user_id: member.id }),
			}),
		]);

		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, restored, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(row)],
				openedEntryKey: request.entry,
				menuSelections: {},
				heldEntryValues: opened.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opened.projection.lookup),
			});
			expect(await engine.setValueAtAsync("/data/decision", decision)).toBe(
				true,
			);
			if (decision === "yes")
				expect(
					await engine.setValueAtAsync("/data/arrival/note", "Checked in"),
				).toBe(true);
			expect(
				await engine.setValueAtAsync("/data/departure/note", "Going home"),
			).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [caseId] },
				request.entry,
			);
			if (!ready) throw new Error("Preview could not prepare the visit.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opened.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("followup");
			const { rows } = await readRows();
			expect(rows.filter((caseRow) => caseRow.case_id !== caseId)).toEqual(
				otherCases,
			);
			expect(rows.filter((caseRow) => caseRow.case_id === caseId)).toEqual([
				{
					case_id: caseId,
					case_type: decision === "yes" ? "visit" : selectedType,
					case_name: "Earlier name",
					properties: {
						...sourceProperties,
						prior_note: "Keep this",
						departure_note: "Going home",
						...(decision === "yes" && { arrival_note: "Checked in" }),
					},
				},
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	["owner", "keep", androidDevice],
	["owner", "save", androidDevice],
	["owner", "keep", webAppsDevice],
	["owner", "save", webAppsDevice],
	["name", "keep", androidDevice],
	["name", "save", androidDevice],
	["name", "keep", webAppsDevice],
	["name", "save", webAppsDevice],
] as const)(
	"keeps a worker's record identity through signed Preview for %s on %s",
	async (facet, decision, previewDevice) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic worker record owner proof");
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/worker-record-${facet}-reader-source.json`,
				"utf8",
			),
		) as LaneReadInput;
		const device = previewDevice();
		const imported = await readForLane({
			...fixture,
			declaration: { runsOnlyOn: device.platform, splitDatetime: false },
		});
		if (imported.kind !== "read") throw Error(JSON.stringify(imported));
		const app = "signed-worker-owner";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [form] = source.formOrder[module];
		const field = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "decision",
		);
		if (!field) throw Error("The imported decision question is missing.");
		const label = {
			parts: [{ kind: "text" as const, text: "Review the worker record" }],
		};
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: field,
					targetKind: "text",
					patch: { label },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'worker-actual-case-id','commcare-user','Test worker','open',$3,
		         jsonb_build_object('hq_user_id',$3::text,'visits','Before','kept','Keep this')),
		        ($1,$2,'other-worker','commcare-user','Other worker','open','other',
		         '{"hq_user_id":"other","visits":"Other worker stays"}')`,
			[app, project, member.id],
		);
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.fields[field]).toMatchObject({ label });
		const request = {
			app,
			module,
			form,
			run: testUuid("worker-owner-run"),
			entry: testUuid("worker-owner-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		const restored = restoreOpeningCases(opening.projection.cases);
		expect(restored.rows.map(({ case_id }) => case_id)).toEqual([
			"worker-actual-case-id",
		]);
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, restored, undefined, {
				appId: app,
				boundCases: [],
				openedEntryKey: request.entry,
				menuSelections: {},
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(await engine.setValueAtAsync("/data/decision", decision)).toBe(
				true,
			);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [] },
				request.entry,
			);
			if (!ready) throw Error("Preview did not prepare the worker update.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("survey");
			const { rows } = await pool.query(
				`SELECT case_id, case_name, owner_id, properties FROM cases
			 WHERE app_id=$1 AND project_id=$2 ORDER BY case_id`,
				[app, project],
			);
			expect(rows).toEqual([
				{
					case_id: "other-worker",
					case_name: "Other worker",
					owner_id: "other",
					properties: { hq_user_id: "other", visits: "Other worker stays" },
				},
				{
					case_id: "worker-actual-case-id",
					case_name:
						facet === "name" && decision === "save"
							? "Reviewed worker"
							: "Test worker",
					owner_id:
						facet === "owner" && decision === "save"
							? "next-worker"
							: member.id,
					properties: {
						hq_user_id: member.id,
						visits: "updated",
						kept: "Keep this",
					},
				},
			]);
			const reopened = await readFormOpeningAction(
				{
					...request,
					run: testUuid("worker-owner-reopened-run"),
					entry: testUuid("worker-owner-reopened-entry"),
				},
				device,
			);
			if (reopened.kind !== "opening") throw Error(JSON.stringify(reopened));
			expect(
				restoreOpeningCases(reopened.projection.cases).rows.map(
					({ case_id }) => case_id,
				),
			).toEqual(
				facet === "owner" && decision === "save"
					? []
					: ["worker-actual-case-id"],
			);
			if (facet === "owner" && decision === "save") {
				const following = {
					...request,
					entry: testUuid("continue-after-worker-owner-change"),
					receiptRange: { first: request.entry, last: request.entry },
				};
				const next = await readFormOpeningAction(following, device);
				if (next.kind !== "opening") throw Error(JSON.stringify(next));
				const deviceCases = restoreOpeningCases(next.projection.cases);
				expect(deviceCases.rows).toMatchObject([
					{
						case_id: "worker-actual-case-id",
						owner_id: "next-worker",
						properties: { hq_user_id: member.id },
					},
				]);
				expect(next.projection.submittedCaseIds).toEqual([
					"worker-actual-case-id",
				]);
				await engine.activateFormAsync(
					form,
					undefined,
					deviceCases,
					undefined,
					{
						appId: app,
						boundCases: [],
						openedEntryKey: following.entry,
						menuSelections: {},
						heldEntryValues: next.projection.resolvedEntries,
						openingLookup: restoreOpeningLookup(next.projection.lookup),
					},
				);
				expect(await engine.setValueAtAsync("/data/decision", "keep")).toBe(
					true,
				);
				const prepared = await engine.computeSubmissionMutationAsync(
					{ caseIds: [] },
					following.entry,
				);
				if (!prepared) throw Error("Expected a second worker update.");
				const submit = () =>
					submitFormAction(
						{
							...prepared.mutation,
							formOpening: {
								run: following.run,
								module,
								evidence: next.evidence,
							},
						},
						app,
						following.blueprintDigest,
						undefined,
						undefined,
						undefined,
						device,
						undefined,
						following.run,
					);
				// A row whose worker identity changed after opening must not
				// become another worker's record through the old receipt.
				await pool.query(
					"UPDATE cases SET properties = properties || '{\"hq_user_id\":\"another\"}'::jsonb WHERE app_id=$1 AND case_id='worker-actual-case-id'",
					[app],
				);
				const refused = await submit();
				expect(refused.kind, JSON.stringify(refused)).not.toBe("survey");
				await pool.query(
					"UPDATE cases SET properties = properties || jsonb_build_object('hq_user_id',$2::text,'visits','Between changes') WHERE app_id=$1 AND case_id='worker-actual-case-id'",
					[app, member.id],
				);
				const accepted = await submit();
				expect(accepted.kind, JSON.stringify(accepted)).toBe("survey");
				const { rows: continued } = await pool.query(
					"SELECT case_id, owner_id, properties FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id='worker-actual-case-id'",
					[app, project],
				);
				expect(continued).toMatchObject([
					{
						case_id: "worker-actual-case-id",
						owner_id: "next-worker",
						properties: {
							hq_user_id: member.id,
							visits: "updated",
							kept: "Keep this",
						},
					},
				]);
			}
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

const filteredRepeatCaseFixtures = new Map([
	["second-repeat-row", "root-worker-reads-case_name-members-2"],
	["first-case-name-at-each-row", "root-worker-reads-case_name-1-members"],
	["fractional-position", "root-worker-reads-fractional-position"],
	["filter-then-rank", "root-worker-reads-filter-then-rank"],
	["rerank-single-row", "root-worker-reads-rerank-single-row"],
	["filter-leaf-value", "root-worker-reads-filter-leaf-value"],
	["empty-first-parent", "root-worker-reads-first-parent-with-no-children"],
	[
		"second-after-empty-first",
		"root-worker-reads-second-parent-after-empty-first",
	],
	["absolute-candidate-answer", "root-worker-reads-absolute-candidate-answer"],
	[
		"candidate-and-original-answer",
		"root-worker-reads-candidate-and-original-answer",
	],
]);

it.each(
	[0, 2]
		.flatMap((repeatRows) =>
			[
				undefined,
				"visible-in-data",
				"case_name",
				"visit_reason",
				"owner_id",
				"case_type",
				"count-blank-property",
				"worker",
				"worker-index-attributes",
				"@user_id",
				"@date_modified",
			].map((facet) => ({ repeatRows, facet })),
		)
		.concat(
			[1, 2].flatMap((repeatRows) =>
				[...filteredRepeatCaseFixtures.keys()].map((facet) => ({
					repeatRows,
					facet,
				})),
			),
			[{ repeatRows: 3, facet: "first-case-name-at-each-row" }],
		),
)(
	"keeps a conditional repeat's generated value on the worker record through signed Preview ($repeatRows rows, facet $facet)",
	async ({ repeatRows, facet }) => {
		const showId = facet === "visible-in-data";
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic repeat visit identity proof");
		const filteredFixture = filteredRepeatCaseFixtures.get(facet ?? "");
		const file =
			filteredFixture ??
			`worker-write-from-conditional-repeat-create${facet === undefined ? "" : `-${facet}`}`;
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${file}-reader-source.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane({ ...fixture, claims: "counts" });
		if (imported.kind !== "read") throw Error(JSON.stringify(imported));
		const app = `signed-conditional-worker-repeat-${repeatRows}-${facet ?? "id"}`;
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [form] = source.formOrder[module];
		const title = "Review today’s worker visits";
		const edited = mutationCommitVerdict(
			source,
			[{ kind: "renameForm", uuid: form, newId: title }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		const viewerTimeZone =
			facet === "@date_modified"
				? new Date().getUTCHours() < 10
					? "Pacific/Honolulu"
					: "Pacific/Kiritimati"
				: undefined;
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'worker','commcare-user','Test worker','open',$3,jsonb_build_object('hq_user_id',$3::text,'kept','Original value','visits','before')),
		       ($1,$2,'other-worker','commcare-user','Other worker','open','other','{"hq_user_id":"other","visits":"other before"}')`,
			[app, project, member.id],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.forms[form].name).toBe(title);
		const request = {
			app,
			module,
			form,
			run: testUuid("conditional-worker-repeat-run"),
			entry: testUuid("conditional-worker-repeat-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		const cases = restoreOpeningCases(opening.projection.cases);
		expect(cases.rows.map((row) => row.case_id)).toEqual(["worker"]);
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: [],
				menuSelections: {},
				openedEntryKey: request.entry,
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			const faults: unknown[] = [];
			engine.setFaultReporter((_, error) => faults.push(error));
			const entered = await engine.setValueAtAsync(
				"/data/count",
				String(repeatRows),
			);
			if (repeatRows === 3) {
				expect(entered).toBe(false);
				expect(faults.map(String)).toEqual([
					expect.stringContaining("XPath nodeset has more than one node"),
				]);
				expect(
					await engine.computeSubmissionMutationAsync(
						{ caseIds: [] },
						request.entry,
					),
				).toBeUndefined();
				const { rows } = await pool.query(
					"SELECT case_id, properties ->> 'visits' AS visits FROM cases WHERE app_id=$1 ORDER BY case_id",
					[app],
				);
				expect(rows).toEqual([
					{ case_id: "other-worker", visits: "other before" },
					{ case_id: "worker", visits: "before" },
				]);
				return;
			}
			expect(entered).toBe(true);
			expect(faults).toEqual([]);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [] },
				request.entry,
			);
			if (!ready) throw Error("Preview did not prepare the repeat submission.");
			const observer = Object.values(doc.fields).find(
				({ id }) => id === "observed_case_id",
			);
			const values =
				ready.mutation.operationAnswers?.repeats.flatMap(({ iterations }) =>
					iterations.flatMap((answers) =>
						answers
							.filter(({ fieldUuid }) => fieldUuid === observer?.uuid)
							.map(({ value }) => value),
					),
				) ?? [];
			const [observed, hidden] = values;
			if (showId && repeatRows === 2) {
				expect(values).toHaveLength(2);
				expect(observed).toMatch(/^[a-f0-9-]{36}$/);
				expect(hidden).toBe("");
			}

			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				},
				app,
				request.blueprintDigest,
				viewerTimeZone,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			if (saved.kind !== "survey") throw Error(JSON.stringify(saved));
			const { rows: visits } = await pool.query(
				`SELECT case_id, case_name, owner_id, modified_on FROM cases
			  WHERE app_id=$1 AND project_id=$2 AND case_type='visit'`,
				[app, project],
			);
			expect(visits).toHaveLength(repeatRows === 2 ? 1 : 0);
			const visitId = visits[0]?.case_id;
			const visitName = filteredFixture ? "member-1" : "member-0";
			const copiedValues: Record<string, string> = {
				case_name: "member-0",
				visit_reason: "Initial: member-0",
				owner_id: member.id,
				case_type: "visit",
				"count-blank-property": "1:",
				worker: "worker",
				"worker-index-attributes": "commcare-user:child",
				"@user_id": member.id,
			};
			if (viewerTimeZone && visits[0])
				copiedValues["@date_modified"] = instantDatetimeValue(
					visits[0].modified_on.getTime(),
					viewerTimeZone,
				).slice(0, 10);
			const workerValue = filteredFixture
				? visitId === undefined ||
					facet === "rerank-single-row" ||
					facet === "empty-first-parent"
					? "0:"
					: "1:member-1"
				: visitId === undefined
					? "before"
					: (copiedValues[facet ?? ""] ?? visitId);
			if (repeatRows === 2) {
				expect(visitId).toEqual(expect.any(String));
				if (showId) expect(visitId).toBe(observed);
				expect(visits).toMatchObject([
					{ case_id: visitId, case_name: visitName, owner_id: member.id },
				]);
				if (facet === "worker" || facet === "worker-index-attributes") {
					const { rows } = await pool.query(
						`SELECT edge.ancestor_id, edge.target_case_type, edge.relationship
						 FROM case_indices edge JOIN cases source ON source.case_id=edge.case_id
						 WHERE source.app_id=$1 AND source.project_id=$2 AND edge.case_id=$3
						 AND edge.identifier='worker' AND edge.depth=1`,
						[app, project, visitId],
					);
					expect(rows).toEqual([
						{
							ancestor_id: "worker",
							target_case_type: "commcare-user",
							relationship: "child",
						},
					]);
				}
				expect(saved.caseDatabasePatch?.rows).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							case_id: visitId,
							case_name: visitName,
						}),
						expect.objectContaining({
							case_id: "worker",
							properties: expect.objectContaining({ visits: workerValue }),
						}),
					]),
				);
			}
			const { rows: workers } = await pool.query(
				`SELECT case_id, properties FROM cases
			  WHERE app_id=$1 AND project_id=$2 AND case_type='commcare-user' ORDER BY case_id`,
				[app, project],
			);
			expect(workers).toEqual([
				{
					case_id: "other-worker",
					properties: { hq_user_id: "other", visits: "other before" },
				},
				{
					case_id: "worker",
					properties: {
						hq_user_id: member.id,
						kept: "Original value",
						visits: workerValue,
					},
				},
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	{ key: "notaЖ", file: "unicode-basic-worker-reader-source.json" },
	{ key: "hq_user_id", file: "basic-worker-hq-user-id-source.json" },
])(
	"keeps an imported worker case property through signed Preview ($key)",
	async ({ key, file }) => {
		vi.stubEnv(
			"BETTER_AUTH_SECRET",
			"synthetic case-only worker property proof",
		);
		const fixture = JSON.parse(
			readFileSync(`proof/hq-reads/worker-choice-journeys/${file}`, "utf8"),
		) as LaneReadInput;
		const imported = await readForLane(fixture);
		if (imported.kind !== "read") throw Error(JSON.stringify(imported));
		const app = "signed-hq-worker-case-only";
		const rekeys = key === "hq_user_id";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const form = source.formOrder[module][1];
		const field = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "visit_note",
		);
		if (!field) throw Error("The authored visit note is missing.");
		const label = {
			parts: [{ kind: "text" as const, text: "Review the household visit" }],
		};
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: field,
					targetKind: "text",
					patch: { label },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw Error(JSON.stringify(edited.findings));
		expect(
			Object.values(edited.nextDoc.userProperties ?? {}).map(
				({ slug }) => slug,
			),
		).not.toContain(key);
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'household','household','Household','open',$3,'{"members":2,"village":"Saved village"}'),
		        ($1,$2,'worker','commcare-user','Test worker','open',$3,
		         jsonb_build_object($4::text, 'Before', 'hq_user_id',$3::text,'kept','Original')),
		        ($1,$2,'other','commcare-user','Other worker','open','unrelated',
		         jsonb_build_object($4::text,'Other worker’s note','hq_user_id','unrelated'))`,
			[app, project, member.id, key],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.fields[field]).toMatchObject({ label });
		const request = {
			app,
			module,
			form,
			bound: ["household"],
			run: testUuid("worker-case-only-run"),
			entry: testUuid("worker-case-only-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		const cases = restoreOpeningCases(opening.projection.cases);
		const household = cases.rows.find(({ case_id }) => case_id === "household");
		if (!household) throw Error("The visit lost its household.");
		expect(
			cases.rows.find(({ case_id }) => case_id === "worker")?.properties[key],
		).toBe(rekeys ? member.id : "Before");
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(household)],
				openedEntryKey: request.entry,
				menuSelections: {},
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(
				await engine.setValueAtAsync("/data/visit_note", "Completed"),
			).toBe(true);
			expect(await engine.setValueAtAsync("/data/members", "7")).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: ["household"] },
				request.entry,
			);
			if (!ready) throw Error("Preview could not prepare the visit.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			if (saved.kind !== "followup") throw Error(JSON.stringify(saved));
			expect(
				(
					await pool.query(
						`SELECT case_id, external_id, properties FROM cases WHERE app_id=$1 AND project_id=$2 ORDER BY case_id`,
						[app, project],
					)
				).rows,
			).toEqual([
				{
					case_id: "household",
					external_id: null,
					properties: expect.objectContaining({
						members: 7,
						village: "Saved village",
					}),
				},
				{
					case_id: "other",
					external_id: null,
					properties: { [key]: "Other worker’s note", hq_user_id: "unrelated" },
				},
				{
					case_id: "worker",
					external_id: rekeys ? "Completed" : null,
					properties: {
						hq_user_id: member.id,
						kept: "Original",
						last_visit_note: "Completed",
						[key]: "Completed",
					},
				},
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

// The Advanced worker load's own update of the worker's record beside a
// repeat's Save to Case updates of it. The app made in CommCare HQ's editor
// reads whole (`proof/reader/__tests__/workerBesideAdvanced.test.ts`) and its
// rows run with no alias; the `managed` rows run the same shape as a Nova
// document: the retained alias reading with its alias block given to the
// Advanced worker load.
function withManagedWorkerLoad(doc: BlueprintDoc): BlueprintDoc {
	const [, module] = doc.moduleOrder;
	const [form] = doc.formOrder[module];
	const operations = doc.forms[form].caseOperations ?? [];
	const alias = operations.find((op) => op.id === "worker_alias");
	if (alias?.action !== "update" || alias.placement?.kind !== "save-to-case")
		throw Error("The retained alias reading has no worker alias block.");
	const managed: CaseOperation = {
		uuid: testUuid("advanced-worker-managed-load"),
		id: "commcare_user",
		placement: { kind: "advanced", tag: "autoload_commcare_user0" },
		action: "update",
		caseType: "commcare-user",
		target: alias.target,
		writes: alias.writes,
	};
	const located = new Set<string>(
		Object.values(doc.fields)
			.filter(
				(field) =>
					field.kind === "case_change" && field.operationUuid === alias.uuid,
			)
			.map((field) => field.uuid),
	);
	return editDoc(doc, (draft) => {
		draft.fields = Object.fromEntries(
			Object.entries(doc.fields).filter(([uuid]) => !located.has(uuid)),
		) as BlueprintDoc["fields"];
		draft.fieldOrder = Object.fromEntries(
			Object.entries(doc.fieldOrder).map(([parent, order]) => [
				parent,
				order.filter((uuid) => !located.has(uuid)),
			]),
		) as BlueprintDoc["fieldOrder"];
		draft.forms[form] = {
			...doc.forms[form],
			// Advanced actions stand in the form's root scope, ahead of the
			// repeat's blocks; HQ's build appends their case blocks after.
			caseOperations: operations.flatMap((op) =>
				op === alias ? [] : op.id === "worker" ? [managed, op] : [op],
			),
		};
	});
}

it.each([
	["name", "always", "New worker name"],
	["name", "edit", "New worker name"],
	["owner_id", "always", "another-owner"],
	["owner_id", "edit", "another-owner"],
	["name", "always", ""],
	["name", "edit", ""],
	["owner_id", "always", ""],
	["owner_id", "edit", ""],
	["name", "always", "  "],
	["name", "edit", "  "],
	["owner_id", "always", "  "],
	["owner_id", "edit", "  "],
	["visits", "always", "Final note from the worker load", 0],
	["visits", "always", "Final note from the worker load", 2],
	["visits", "always", "", 0],
	["visits", "always", "", 2],
	["visits", "always", "Final note from the worker load", 0, "managed"],
	["visits", "always", "Final note from the worker load", 2, "managed"],
	["visits", "always", "", 0, "managed"],
	["visits", "always", "", 2, "managed"],
	["visits", "always", "Final note from the worker load", 0, "selected-worker"],
	["visits", "always", "Final note from the worker load", 2, "selected-worker"],
	[
		"visits",
		"always",
		"Final note from the worker load",
		2,
		"conditional-selected-worker",
	],
	["visits", "always", "", 0, "conditional-selected-worker"],
	["visits", "always", "", 2, "conditional-selected-worker"],
] as const)(
	"runs the retained Advanced worker %s write (%s, %j, repeat rows %s, alias %s) through signed Preview",
	async (facet, mode, note, repeatRows?: 0 | 2, alias?:
		| "managed"
		| "selected-worker"
		| "conditional-selected-worker") => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic advanced worker opening proof");
		const fixtureName =
			facet === "visits"
				? alias === undefined
					? "repeat-and-advanced-worker-source"
					: `repeat-and-advanced-worker-${alias === "managed" ? "selected-worker" : alias}-reader-source`
				: `advanced-worker-${facet}-${mode}-source`;
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${fixtureName}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(fixture);
		if (imported.kind !== "read") throw Error(JSON.stringify(imported));
		const app = "signed-hq-advanced-worker";
		const read =
			alias === "managed" ? withManagedWorkerLoad(imported.doc) : imported.doc;
		expect(
			runValidation(read, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
		).toEqual([]);
		const source = editDoc(read, (draft) => {
			draft.appId = app;
		});
		const [households, module] = source.moduleOrder;
		const [form] = source.formOrder[module];
		const field = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "notes",
		);
		if (!field) throw Error("The imported notes question is missing.");
		const label = {
			parts: [{ kind: "text" as const, text: "Check the worker record" }],
		};
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: field,
					targetKind: "text",
					patch: { label },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'district','district','District','open',$3,'{}'),
		       ($1,$2,'household','household','Household','open',$3,'{}'),
		       ($1,$2,'member','member','Member','open',$3,'{"notes":"Earlier note"}'),
		       ($1,$2,'worker','commcare-user','Test worker','open',$3,jsonb_build_object('hq_user_id',$3::text,'kept','Original value','visits','before')),
		       ($1,$2,'other-worker','commcare-user','Other worker','open','other','{"hq_user_id":"other"}')`,
			[app, project, member.id],
		);
		await pool.query(`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
		VALUES ('household','district','district','parent','child',1),
		       ('member','household','household','parent','child',1)`);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.fields[field]).toMatchObject({ label });
		const request = {
			app,
			module,
			form,
			run: testUuid("advanced-worker-run"),
			entry: testUuid("advanced-worker-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const independent = doc.forms[form].caseSelections !== undefined;
		let opening = await readFormOpeningAction(
			independent
				? request
				: {
						...request,
						bound: ["member"],
						parentChoices: { [households]: ["household"] },
					},
			device,
		);
		for (const caseId of independent ? ["household", "member"] : []) {
			if (opening.kind !== "opening" || !opening.next)
				throw Error(JSON.stringify(opening));
			opening = await readFormOpeningAction(
				{
					...request,
					previous: opening.evidence,
					choice: { selection: opening.next.selectionUuid, caseId },
				},
				device,
			);
		}
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		const { projection, evidence } = opening;
		expect(projection.primaryCaseIds).toEqual(["member"]);
		const cases = restoreOpeningCases(projection.cases);
		const held = (id: string) => {
			const row = cases.rows.find((candidate) => candidate.case_id === id);
			if (!row) throw Error(`The signed opening did not include ${id}.`);
			return previewCaseChoiceOf(row);
		};
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: projection.primaryCaseIds.map(held),
				entryChoices: projection.choices.map(({ selection, caseId }) => ({
					...held(caseId),
					selectionUuid: selection,
				})),
				menuSelections: independent
					? {}
					: {
							[households]: {
								caseType: "household",
								cases: [held("household")],
							},
						},
				openedEntryKey: request.entry,
				heldEntryValues: projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(projection.lookup),
			});
			expect(
				await engine.setValueAtAsync("/data/visited_on", "2026-01-30"),
			).toBe(true);
			if (note)
				expect(await engine.setValueAtAsync("/data/notes", note)).toBe(true);
			if (repeatRows !== undefined)
				expect(
					await engine.setValueAtAsync(
						"/data/profile_repeat_count",
						String(repeatRows),
					),
				).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: projection.primaryCaseIds },
				request.entry,
			);
			if (!ready) throw Error("Preview did not prepare the Advanced visit.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			if (saved.kind !== "followup") throw Error(JSON.stringify(saved));
			const changedWorker = saved.caseDatabasePatch?.rows.find(
				(row) => row.case_id === "worker",
			);
			const ownerWasSent =
				facet === "owner_id" && (mode === "always" || note !== "");
			if (facet === "name" || ownerWasSent) {
				expect(changedWorker).toMatchObject({
					case_name: facet === "name" ? note.trim() : "Test worker",
					owner_id: ownerWasSent ? note.trim() : member.id,
				});
			}
			const { rows } = await pool.query(
				`SELECT case_id, case_name, owner_id, properties FROM cases
			WHERE app_id=$1 AND project_id=$2 AND case_type='commcare-user' ORDER BY case_id`,
				[app, project],
			);
			expect(rows).toEqual([
				{
					case_id: "other-worker",
					case_name: "Other worker",
					owner_id: "other",
					properties: { hq_user_id: "other" },
				},
				{
					case_id: "worker",
					case_name: facet === "name" ? note : "Test worker",
					owner_id: facet === "owner_id" && note ? note : member.id,
					properties: {
						hq_user_id: member.id,
						kept: "Original value",
						// The Advanced load saves its answer whenever its question
						// exists, a blank one too, after the repeat's updates
						// (`test_repeated_save_to_case_and_advanced_worker_load_update_one_profile`);
						// a conditional alias saves only a filled answer.
						visits:
							facet !== "visits"
								? "before"
								: alias === undefined || alias === "managed"
									? note
									: note || (repeatRows === 2 ? "member-1" : "before"),
					},
				},
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	{
		scenario: "overlapping worker updates with a filled answer",
		fixture: "worker-overlap-two-with-conditional-source",
		answer: "Followed up",
		createsVisit: false,
		usesSelectedId: false,
	},
	{
		scenario: "overlapping worker updates with a blank answer",
		fixture: "worker-overlap-two-with-conditional-source",
		answer: "",
		createsVisit: false,
		usesSelectedId: false,
	},
	{
		scenario: "authored create of the same selected ID",
		fixture: "basic-create-before-selected-write-source",
		answer: "Followed up",
		createsVisit: true,
		usesSelectedId: true,
	},
	{
		scenario: "authored create of a distinct ID",
		fixture: "basic-create-before-selected-write-source",
		answer: "Followed up",
		createsVisit: true,
		usesSelectedId: false,
	},
])(
	"matches ordered Basic case effects in signed Preview ($scenario)",
	async ({ fixture: sourceName, answer, createsVisit, usesSelectedId }) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic worker update order");
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${sourceName}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(fixture);
		if (imported.kind !== "read") throw Error(JSON.stringify(imported));
		const app = "signed-worker-write-order";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [, form] = source.formOrder[module];
		const field = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "visit_note",
		);
		if (!field) throw Error("The imported worker note is missing.");
		const label = {
			parts: [{ kind: "text" as const, text: "What happened on this visit?" }],
		};
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: field,
					targetKind: "text",
					patch: { label },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		const createdId = "alias-proof-visit";
		const household = usesSelectedId ? createdId : "kept-household";
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			 VALUES ($1,$2,$3,'household','Household','open',$4,'{"members":2,"village":"Retained village"}')`,
			[app, project, household, member.id],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.fields[field]).toMatchObject({ label });
		const request = {
			app,
			module,
			form,
			bound: [household],
			run: testUuid("worker-overlap-proof-run"),
			entry: testUuid("worker-overlap-proof-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		const restored = restoreOpeningCases(opening.projection.cases);
		const selected = restored.rows.find((row) => row.case_id === household);
		const worker = restored.rows.find(
			(row) => row.properties.hq_user_id === member.id,
		);
		if (!selected || !worker)
			throw Error("The household or worker record is missing.");
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, restored, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(selected)],
				openedEntryKey: request.entry,
				menuSelections: {},
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(await engine.setValueAtAsync("/data/visit_note", answer)).toBe(
				true,
			);
			expect(await engine.setValueAtAsync("/data/members", "7")).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [household] },
				request.entry,
			);
			if (!ready) throw Error("Preview could not prepare the visit.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("followup");
			const { rows } = await pool.query(
				`SELECT case_id,case_type,case_name,properties FROM cases
				 WHERE app_id=$1 AND project_id=$2 ORDER BY case_id`,
				[app, project],
			);
			expect(rows).toHaveLength(createsVisit && !usesSelectedId ? 3 : 2);
			const selectedAfter = rows.find(({ case_id }) => case_id === household);
			expect(String(selectedAfter?.properties.members)).toBe("7");
			if (createsVisit) {
				expect(rows.find(({ case_id }) => case_id === createdId)).toMatchObject(
					{
						case_type: "visit",
						case_name: "Authored visit",
					},
				);
			}
			expect(rows).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						case_id: household,
						case_type: usesSelectedId ? "visit" : "household",
						case_name: usesSelectedId ? "Authored visit" : "Household",
						properties: expect.objectContaining({
							village: "Retained village",
						}),
					}),
					expect.objectContaining({
						case_id: worker.case_id,
						case_type: "commcare-user",
						properties: expect.objectContaining({
							hq_user_id: member.id,
							last_visit_note: answer,
						}),
					}),
				]),
			);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	{ count: 0, managed: false, final: "", expected: "Before" },
	{ count: 2, managed: false, final: "", expected: "1-1" },
	{ count: 0, managed: true, final: "Final", expected: "Final" },
	{ count: 2, managed: true, final: "", expected: "" },
])(
	"matches HQ’s nested worker writes in signed Preview ($count rows, Basic $managed)",
	async ({ count, managed, final, expected }) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic nested worker visit");
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/nested-worker-${managed ? "basic" : "authored"}-source.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(fixture);
		if (imported.kind !== "read") throw Error(JSON.stringify(imported));
		const app = "signed-nested-worker-write-order";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [form] = source.formOrder[module];
		const field = source.fieldOrder[form].find(
			(uuid) => source.fields[uuid]?.id === "count",
		);
		if (!field) throw Error("The visit’s count question is missing.");
		const label = {
			parts: [
				{ kind: "text" as const, text: "How many members were visited?" },
			],
		};
		const edited = mutationCommitVerdict(
			source,
			[
				{
					kind: "updateField",
					uuid: field,
					targetKind: "int",
					patch: { label },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			 VALUES ($1,$2,'signed-worker','commcare-user','Test worker','open',$3,
			 jsonb_build_object('hq_user_id',$3::text,'visits','Before','kept','Keep this')),
			 ($1,$2,'other-worker','commcare-user','Other worker','open','other',
			 '{"hq_user_id":"other","visits":"Other worker stays"}')`,
			[app, project, member.id],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.fields[field]).toMatchObject({ label });
		const request = {
			app,
			module,
			form,
			run: testUuid("nested-worker-proof-run"),
			entry: testUuid("nested-worker-proof-entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		const restored = restoreOpeningCases(opening.projection.cases);
		expect(restored.rows.map(({ case_id }) => case_id)).toEqual([
			"signed-worker",
		]);
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, restored, undefined, {
				appId: app,
				boundCases: [],
				openedEntryKey: request.entry,
				menuSelections: {},
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(await engine.setValueAtAsync("/data/count", String(count))).toBe(
				true,
			);
			if (managed)
				expect(await engine.setValueAtAsync("/data/final_note", final)).toBe(
					true,
				);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [] },
				request.entry,
			);
			if (!ready) throw Error("Preview did not prepare the nested updates.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("survey");
			const { rows } = await pool.query(
				`SELECT case_id, case_type, properties FROM cases
				 WHERE app_id=$1 AND project_id=$2 ORDER BY case_id`,
				[app, project],
			);
			expect(rows).toEqual([
				{
					case_id: "other-worker",
					case_type: "commcare-user",
					properties: { hq_user_id: "other", visits: "Other worker stays" },
				},
				{
					case_id: "signed-worker",
					case_type: "commcare-user",
					properties: {
						hq_user_id: member.id,
						visits: expected,
						kept: "Keep this",
					},
				},
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	["same", "Previous visit", "Previous visit", "0:"],
	["changed", "Previous visit", "New visit", "1:New visit"],
	["missing", undefined, "New visit", "1:New visit"],
] as const)(
	"reads an HQ update saved only if changed during signed Preview (%s)",
	async (scenario, previous, answer, expected) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed case update relevance");
		const fixture = JSON.parse(
			readFileSync(
				"proof/hq-reads/worker-choice-journeys/read-update-only-if-changed-reader-source.json",
				"utf8",
			),
		) as { input: LaneReadInput };
		const imported = await readForLane(fixture.input);
		if (imported.kind !== "read") throw Error(JSON.stringify(imported));
		const app = `signed-hq-update-if-changed-${scenario}`;
		const caseId = `proof-visit-${scenario}`;
		const [module] = imported.doc.moduleOrder;
		const [, form] = imported.doc.formOrder[module];
		const fields = imported.doc.fieldOrder[form].map(
			(uuid) => imported.doc.fields[uuid],
		);
		const note = fields.find(({ id }) => id === "visit_note");
		const observer = fields.find(({ id }) => id === "update_observed");
		if (!note || !observer) throw Error("The HQ calculation did not import.");
		const edited = mutationCommitVerdict(
			editDoc(imported.doc, (draft) => {
				draft.appId = app;
			}),
			[
				{
					kind: "updateField",
					uuid: note.uuid,
					targetKind: "text",
					patch: { label: proseText("Record the note from this visit") },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw Error(JSON.stringify(edited.findings));
		const doc = edited.nextDoc;
		await h.seedProjectMember(member.id, project, "editor");
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			 VALUES ($1,$2,$3,'patient','Synthetic patient','open',$4,$5::jsonb)`,
			[
				app,
				project,
				caseId,
				member.id,
				JSON.stringify({
					dob: "2001-01-02",
					kept: "Unrelated property",
					...(previous !== undefined && { visit_note: previous }),
				}),
			],
		);
		const device = webAppsDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			device,
		});
		if (context.kind !== "ready") throw Error(JSON.stringify(context));
		const request = {
			app,
			module,
			form,
			bound: [caseId],
			run: testUuid(`signed-update-if-changed-run-${scenario}`),
			entry: testUuid(`signed-update-if-changed-entry-${scenario}`),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		const cases = restoreOpeningCases(opening.projection.cases);
		const row = cases.rows.find((row) => row.case_id === caseId);
		if (!row) throw Error("The signed opening did not restore the patient.");
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(row)],
				menuSelections: {},
				openedEntryKey: request.entry,
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(await engine.setValueAtAsync("/data/visit_note", answer)).toBe(
				true,
			);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [caseId] },
				request.entry,
			);
			if (!ready) throw Error("Preview could not prepare the visit.");
			expect(engine.store.getState()[observer.uuid]?.value).toBe(expected);
			const result = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(result.kind, JSON.stringify(result)).toBe("followup");
			const { rows } = await pool.query(
				"SELECT properties FROM cases WHERE app_id=$1 AND project_id=$2 AND case_id=$3",
				[app, project, caseId],
			);
			expect(rows).toEqual([
				{
					properties: {
						dob: "2001-01-02",
						kept: "Unrelated property",
						update_observed: expected,
						visit_note: answer,
					},
				},
			]);
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it.each([
	["guarded-selected-case-facets", false, undefined],
	["guarded-selected-case-editor-label", false, "archived-sample"],
	["own-selected-case-id", true, undefined],
	["batch-fresh-hidden-case-ids", false, undefined],
	["batch-fresh-hidden-case-ids-in-group", false, undefined],
	["batch-fresh-hidden-case-ids-before-authored-repeat", false, undefined],
	["batch-fresh-hidden-case-ids-after-authored-repeat", false, undefined],
	["batch-delimited-case-keys", true, undefined, "visible"],
	["batch-delimited-case-keys", true, undefined, "missing"],
	["batch-delimited-case-keys", true, undefined, "revoked"],
] as const)(
	"runs HQ-authored row-local case changes in signed Preview (%s, %s, %s, %s)",
	async (witness, ownId, editorCaseType, delimiter?:
		| "visible"
		| "missing"
		| "revoked") => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic selected case facet signing");
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${witness}.json`,
				"utf8",
			),
		) as { input: LaneReadInput; owner?: string };
		const imported = await readForLane(fixture.input);
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const fresh = witness.startsWith("batch-fresh-hidden-case-ids");
		const app = `signed-hq-${witness}${delimiter ? `-${delimiter}` : ""}`;
		const original = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = original.moduleOrder;
		const [form] = original.formOrder[module];
		if (editorCaseType !== undefined)
			expect(original.forms[form].caseOperations).toContainEqual(
				expect.objectContaining({
					placement: expect.objectContaining({
						kind: "save-to-case",
						editorCaseType,
					}),
				}),
			);
		const question = original.fieldOrder[form].find(
			(uuid) => original.fields[uuid]?.id === "batch_village",
		);
		if (!question) throw new Error("The batch question did not import.");
		const label = {
			parts: [
				{ kind: "text" as const, text: "Record the village after this visit" },
			],
		};
		const edited = mutationCommitVerdict(
			original,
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
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		const doc = edited.nextDoc;
		await h.seedProjectMember(member.id, project, "editor");
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'sample-1','sample','First','open',$3,'{}'),
		       ($1,$2,'sample-2','sample','Second','open',$3,'{}'),
		       ($1,$2,'sample-3','sample','Third','open',$3,'{}')`,
			[app, project, member.id],
		);
		if (delimiter) {
			await pool.query(
				`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
				 SELECT $1,$2,id,'sample',id,'open',$3,'{}' FROM unnest($4::text[]) id`,
				[
					app,
					project,
					member.id,
					[
						"proof left",
						"proof",
						"proof–neighbor",
						...(delimiter === "missing" ? [] : ["left"]),
					],
				],
			);
		}
		const device = webAppsDevice();
		const authorization = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			device,
		});
		if (authorization.kind !== "ready")
			throw new Error(JSON.stringify(authorization));
		const bound = delimiter
			? ["proof–neighbor", "proof left"]
			: ["sample-2", "sample-1"];
		const request = {
			app,
			module,
			form,
			bound,
			run: testUuid(`signed-hq-${witness}-run`),
			entry: testUuid(`signed-hq-${witness}-entry`),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		expect(opened.projection.primaryCaseIds).toEqual(bound);
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorization.identity);
			const cases = restoreOpeningCases(opened.projection.cases);
			const choices = opened.projection.primaryCaseIds.map((id) => {
				const row = cases.rows.find(({ case_id }) => case_id === id);
				if (!row) throw new Error(`Preview did not restore ${id}.`);
				return previewCaseChoiceOf(row);
			});
			await controller.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: choices,
				menuSelections: {},
				openedEntryKey: request.entry,
				heldEntryValues: opened.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opened.projection.lookup),
			});
			expect(doc.fields[question]).toMatchObject({ label });
			expect(
				await controller.setValueAtAsync("/data/batch_village", "Recalled"),
			).toBe(true);
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: bound },
				request.entry,
			);
			if (!ready) throw new Error("The batch form could not submit.");
			let generatedIds: string[] = [];
			if (fresh) {
				const answer = (id: string) => {
					const uuid = doc.fieldOrder[form].find(
						(field) => doc.fields[field]?.id === id,
					);
					return ready.mutation.operationAnswers?.root.find(
						({ fieldUuid }) => fieldUuid === uuid,
					)?.value;
				};
				expect(answer("opening_ids")).toBe("");
				const calculated = answer("calculated_ids");
				if (typeof calculated !== "string")
					throw new Error("No calculated IDs in the submitted form.");
				generatedIds = calculated.split(" ");
				expect(new Set(generatedIds).size).toBe(bound.length);
				expect(generatedIds).toHaveLength(bound.length);
				for (const id of generatedIds) expect(id).toMatch(/^[a-f0-9-]{36}$/);
				if (witness.endsWith("-authored-repeat")) {
					const observer = Object.values(doc.fields).find(
						({ id }) => id === "open_records",
					);
					const captured = ready.mutation.operationAnswers?.repeats.flatMap(
						({ iterations }) =>
							iterations.flatMap((values) =>
								values.filter(({ fieldUuid }) => fieldUuid === observer?.uuid),
							),
					);
					const selectedFirst = witness.includes("-before-authored-repeat");
					expect(captured?.map(({ value }) => value)).toEqual([
						selectedFirst ? "2" : "0",
					]);
				}
			}
			if (delimiter === "revoked") {
				await pool.query(
					`UPDATE cases SET owner_id='another-worker'
					 WHERE app_id=$1 AND project_id=$2 AND case_id='left'`,
					[app, project],
				);
			}
			const result = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opened.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			if (delimiter) {
				if (delimiter === "visible")
					expect(result).toMatchObject({ kind: "followup", caseIds: bound });
				else expect(result.kind, JSON.stringify(result)).not.toBe("followup");
				const { rows } = await pool.query(
					`SELECT case_id,properties->>'village' AS village
					 FROM cases WHERE app_id=$1 AND project_id=$2`,
					[app, project],
				);
				const kept =
					delimiter === "visible"
						? new Set(["left", "proof", "proof–neighbor"])
						: new Set();
				for (const { case_id, village } of rows)
					expect(village, case_id).toBe(kept.has(case_id) ? case_id : null);
				return;
			}
			expect(result.kind, JSON.stringify(result)).toBe("followup");
			const { rows } = await pool.query(
				`SELECT case_id,case_name,owner_id,properties->>'village' AS village
			FROM cases WHERE app_id=$1 AND project_id=$2 AND case_type='sample' ORDER BY case_id`,
				[app, project],
			);
			if (fresh) {
				const { rows: edges } = await pool.query(
					`SELECT edge.case_id, edge.ancestor_id FROM case_indices edge
					 JOIN cases source USING (case_id) WHERE source.app_id=$1
					 AND source.project_id=$2 AND edge.identifier='source'`,
					[app, project],
				);
				expect(edges).toHaveLength(bound.length);
				for (const [index, id] of generatedIds.entries()) {
					expect(edges).toContainEqual({
						case_id: id,
						ancestor_id: bound[index],
					});
				}
			}
			expect(rows).toEqual([
				...generatedIds.toSorted().map((case_id) => ({
					case_id,
					case_name: "Batch witness",
					owner_id: member.id,
					village: null,
				})),
				{
					case_id: "sample-1",
					case_name: ownId || fresh ? "First" : "Updated sample",
					owner_id: ownId || fresh ? member.id : fixture.owner,
					village: ownId || fresh ? "sample-1" : "Recalled",
				},
				{
					case_id: "sample-2",
					case_name: "Second",
					owner_id: member.id,
					village: ownId || fresh ? "sample-2" : "Recalled",
				},
				{
					case_id: "sample-3",
					case_name: "Third",
					owner_id: member.id,
					village: null,
				},
			]);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);

it.each(["form", "linked", "menu"] as const)(
	"launches ordered direct-link case arguments through signed Preview and HQ-style claims (%s)",
	async (route) => {
		const linked = route === "linked";
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic endpoint selection proof");
		const app = `signed-supplied-case-arguments-${route}`;
		const generation = testUuid("direct-case-arguments-generation");
		const endpoint = testUuid("direct-case-arguments");
		const doc = buildDoc(
			{
				appId: app,
				appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
				caseTypes: [{ name: "person", properties: [] }],
				modules: [
					{
						name: "Visits",
						caseType: "person",
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: { kind: "multiple", maximum: 2 },
						},
						forms: [
							{
								name: "Visit selection",
								type: linked ? "followup" : "close",
								postSubmit: "app_home",
								fields: [{ kind: "hidden", id: "done", calculate: "'yes'" }],
							},
							...(linked
								? [
										{
											name: "Close visits",
											type: "close" as const,
											postSubmit: "app_home" as const,
											fields: [
												{
													kind: "hidden" as const,
													id: "closed",
													calculate: "'yes'",
												},
											],
										},
									]
								: []),
						],
					},
				],
			},
			(candidate) => {
				const [module] = candidate.moduleOrder;
				const [form, next] = candidate.formOrder[module];
				if (linked) {
					delete candidate.forms[form].postSubmit;
					candidate.forms[form].formLinks = [
						{
							uuid: testUuid("direct-selection-to-close-form"),
							target: { type: "form", moduleUuid: module, formUuid: next },
						},
					];
				}
				const holder =
					route === "menu" ? candidate.modules[module] : candidate.forms[form];
				holder.entryPoint = { uuid: endpoint, id: "close_visits" };
			},
		);
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		await h.seedProjectMember(member.id, project, "editor");
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
		SELECT $1,$2,'visit-' || i,'person','Visit ' || i,'open',
		CASE WHEN i=3 THEN 'another-worker' ELSE $3 END, now(),'{}'
		FROM generate_series(1,4) i`,
			[app, project, member.id],
		);
		const [moduleUuid] = doc.moduleOrder;
		const [form, next] = doc.formOrder[moduleUuid];
		const device = webAppsDevice();
		const run = testUuid("direct-case-arguments-run");
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "view",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || context.baseSeq === undefined)
			throw new Error("No authenticated Preview context");
		const blueprintDigest = await blueprintRevisionDigest(doc);
		const args = {
			appId: app,
			entryPointUuid: endpoint,
			moduleUuid,
			run,
			expectedSeq: context.baseSeq,
			device,
		};
		const started = await updateEndpointCaseArgumentsAction({
			...args,
			edit: { kind: "begin" },
		});
		if (started.kind !== "argument-selection") throw new Error(started.message);
		const { id, editRevision } = started.selection;
		const ordered = ["visit-3", "visit-1", "visit-3", "visit-2"];
		const appended = await updateEndpointCaseArgumentsAction({
			...args,
			edit: {
				kind: "append",
				id,
				editRevision,
				caseIds: [...ordered, "visit-4"],
			},
		});
		if (appended.kind !== "argument-selection")
			throw new Error(appended.message);
		expect(appended.selection.appendedAt).toBe("1");
		const removeLast = await updateEndpointCaseArgumentsAction({
			...args,
			edit: {
				kind: "remove",
				id,
				editRevision: appended.selection.editRevision,
				ordinal: "5",
			},
		});
		if (removeLast.kind !== "argument-selection")
			throw new Error(removeLast.message);
		/* A revision the server no longer holds names a draft the deep link
		 * panel forgets, on an edit and on a launch alike. */
		const draftChanged = { kind: "refused", reason: "arguments-changed" };
		expect(
			await updateEndpointCaseArgumentsAction({
				...args,
				edit: { kind: "remove", id, editRevision, ordinal: "1" },
			}),
		).toMatchObject(draftChanged);
		expect(
			await launchEntryPointAction({
				appId: app,
				entryPointUuid: endpoint,
				expectedSeq: args.expectedSeq,
				device,
				argumentRun: run,
				selections: [{ moduleUuid, argumentDraft: { id, editRevision } }],
			}),
		).toMatchObject(draftChanged);
		/* A failure that says nothing about the draft keeps the listed
		 * cases: a request the panel cannot send, and an app this member
		 * cannot read, answer without the reason. */
		expect(
			await updateEndpointCaseArgumentsAction({
				...args,
				edit: {
					kind: "remove",
					id,
					editRevision: removeLast.selection.editRevision,
					ordinal: "0",
				},
			}),
		).toEqual({
			kind: "refused",
			message: "We could not update these cases. Try again.",
		});
		expect(
			await updateEndpointCaseArgumentsAction({
				...args,
				appId: `${app}-missing`,
				edit: {
					kind: "remove",
					id,
					editRevision: removeLast.selection.editRevision,
					ordinal: "1",
				},
			}),
		).toEqual({ kind: "refused", message: "App not found." });
		const launchRequest = {
			appId: app,
			entryPointUuid: endpoint,
			expectedSeq: args.expectedSeq,
			device,
			argumentRun: run,
			selections: [
				{
					moduleUuid,
					argumentDraft: {
						id,
						editRevision: removeLast.selection.editRevision,
					},
				},
			],
		};
		const launch = await launchEntryPointAction(launchRequest);
		if (launch.kind !== "ready") throw new Error(JSON.stringify(launch));
		const recordSelection =
			launch.launch.menuSelections[moduleUuid]?.recordSelection;
		if (!recordSelection)
			throw new Error("The endpoint did not hold the ordered case arguments.");
		expect(launch.launch.location.kind).toBe(
			route === "menu" ? "module" : "form",
		);
		expect(launch.launch.run).toBe(run);
		expect(launch.claimCaseIds).toEqual(["visit-3"]);
		expect(
			(
				await pool.query(
					`SELECT e.ancestor_id FROM case_indices e JOIN cases c USING (case_id)
				WHERE c.app_id=$1 AND e.depth=1 AND e.identifier='host' AND relationship='extension'`,
					[app],
				)
			).rows,
		).toEqual([{ ancestor_id: "visit-3" }]);
		await h.seedProjectMember(member.id, project, "viewer");
		const retry = await launchEntryPointAction(launchRequest);
		expect(
			retry.kind === "ready" &&
				retry.launch.menuSelections[moduleUuid]?.recordSelection,
		).toEqual(recordSelection);
		expect(retry.kind === "ready" && retry.claimCaseIds).toEqual([]);
		await h.seedProjectMember(member.id, project, "editor");
		const request = {
			app,
			form,
			module: moduleUuid,
			run,
			entry: testUuid("direct-case-arguments-entry"),
			blueprintDigest,
			recordSelection,
		};
		expect(
			await readFormOpeningAction(
				{
					...request,
					run: testUuid("other-direct-case-arguments-run"),
				},
				device,
			),
		).toMatchObject({ kind: "record-unavailable" });
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
		expect(opening.projection.primaryCaseIds).toEqual(ordered);
		expect(
			await submitFormAction(
				{
					...(linked
						? { kind: "followup" as const }
						: { kind: "close" as const }),
					selectionFromOpening: true,
					formUuid: form,
					entryKey: request.entry,
					attachmentRefs: [],
					operationAnswers: { root: [], repeats: [] },
					formOpening: { module: moduleUuid, run, evidence: opening.evidence },
				},
				app,
				blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				run,
				undefined,
				generation,
			),
		).toMatchObject({
			kind: linked ? "followup" : "close",
			caseIds: ordered,
		});
		if (linked) {
			const nextRequest = {
				...request,
				form: next,
				entry: testUuid("direct-case-arguments-close-entry"),
				receiptRange: { generation, last: request.entry },
				recordSelection: {
					...recordSelection,
					linkedFrom: { module: moduleUuid, form, entry: request.entry },
				},
			};
			const following = await readFormOpeningAction(nextRequest, device);
			if (following.kind !== "opening")
				throw new Error(JSON.stringify(following));
			expect(following.projection.primaryCaseIds).toEqual(ordered);
			expect(
				await submitFormAction(
					{
						kind: "close",
						selectionFromOpening: true,
						formUuid: next,
						entryKey: nextRequest.entry,
						attachmentRefs: [],
						operationAnswers: { root: [], repeats: [] },
						formOpening: {
							module: moduleUuid,
							run,
							evidence: following.evidence,
						},
					},
					app,
					blueprintDigest,
					undefined,
					undefined,
					undefined,
					device,
					undefined,
					run,
					undefined,
					generation,
				),
			).toMatchObject({ kind: "close", caseIds: ordered });
		}

		expect(
			(
				await pool.query(
					`SELECT case_id, status FROM cases WHERE app_id=$1 AND case_type='person' ORDER BY case_id`,
					[app],
				)
			).rows,
		).toEqual([
			{ case_id: "visit-1", status: "closed" },
			{ case_id: "visit-2", status: "closed" },
			{ case_id: "visit-3", status: "closed" },
			{ case_id: "visit-4", status: "open" },
		]);
	},
);

it.each([
	{ caseIds: ["outside"] },
	{ caseIds: ["outside"], hiddenButton: true },
	{ caseIds: ["outside"], startingCasePrompt: true },
	{ caseIds: ["held"], filter: "results" },
	{ caseIds: ["held"], filter: "results", defaultResults: true },
	{ caseIds: ["held"], filter: "request" },
	{ caseIds: ["held"], savedCaseId: "outside" },
	{ caseIds: ["outside", "held", "outside"] },
	{ caseIds: [...Array<string>(100).fill("outside"), "held"] },
	{ caseIds: ["outside", "held", "outside"], filter: "request" },
	{ caseIds: ["outside", "held", "outside"], filter: "results" },
	{ caseIds: ["control"], calendar: "id", initialStop: true },
	{ caseIds: ["outside"], calendar: "id" },
	{ caseIds: ["held"], calendar: "owner", initialStop: true },
	{ caseIds: ["outside"], calendar: "menu" },
])(
	"signs the rebuilt Search before opening a form from its link (%#)",
	async ({
		caseIds,
		filter,
		hiddenButton,
		startingCasePrompt,
		defaultResults,
		savedCaseId,
		calendar,
		initialStop,
	}) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic inline endpoint");
		const app = `signed-case-fixture-${filter ?? caseIds.length}-${caseIds[0]}-${hiddenButton ? "hidden" : startingCasePrompt ? "prompt" : (savedCaseId ?? "ordinary")}-${defaultResults ? "default" : "ask"}`;
		const several = caseIds.length > 1;
		const seesHeld = several || startingCasePrompt;
		const endpoint = testUuid("inline-case-fixture-entry-point");
		const region = testUuid("inline-case-fixture-region-prompt");
		const worker = calendar ? endpointWorkerCalendar() : undefined;
		const doc = buildDoc(
			{
				appId: app,
				appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
				caseTypes: [
					{
						name: "person",
						properties: [
							{
								name: "region",
								label: { parts: [{ kind: "text", text: "Region" }] },
								data_type: "text",
							},
						],
					},
					{ name: "household", properties: [] },
				],
				modules: [
					{
						name: "Visit",
						caseType: "person",
						...(worker &&
							calendar === "menu" && {
								displayCondition: worker.onWorkerDay(),
							}),
						caseSearchConfig: {
							formsReadSearch: true,
							...(worker &&
								calendar === "owner" && {
									excludedOwnerIds: worker.value(member.id, "unrelated"),
								}),
							...(defaultResults && { workflow: "skipToResults" }),
							...(hiddenButton && {
								searchButtonDisplayCondition: { kind: "match-none" },
							}),
						},
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							...(several && { selection: { kind: "multiple", maximum: 2 } }),
							// Both northern cases would match a replay that adds the
							// supplied ID. Only "outside" passes the worker's first lookup.
							...(worker &&
								calendar === "id" && {
									searchFilters: [
										{
											uuid: testUuid("inline-case-fixture-day-id"),
											target: { kind: "record-id" },
											value: worker.value("outside", "control"),
										},
										{
											uuid: testUuid("inline-case-fixture-day-region"),
											target: { kind: "property", property: "region" },
											value: worker.value("north", "south"),
										},
									],
								}),
							...(filter === "request" && {
								searchFilters: [
									{
										uuid: testUuid("inline-case-fixture-region"),
										target: { kind: "property", property: "region" },
										value: term(literal("north")),
									},
								],
							}),
							...(savedCaseId && {
								searchFilters: [
									{
										uuid: testUuid("inline-case-fixture-explicit-id"),
										target: { kind: "record-id" },
										value: term(literal(savedCaseId)),
									},
								],
							}),
							...(filter === "results" && {
								filter: eq(
									prop("person", "case_name"),
									literal("Snapshot name"),
								),
							}),
							searchInputs: [
								simpleSearchInputDef(
									testUuid("inline-case-fixture-name"),
									"name",
									"Name",
									"text",
									"case_name",
									startingCasePrompt
										? {
												required: {
													when: eq(count(term(input(region))), literal(0)),
												},
											}
										: undefined,
								),
								...(startingCasePrompt
									? [
											// A link supplies only case IDs. A widget post would lose
											// both answers and make the empty Name prompt required.
											hiddenSearchInputDef(
												region,
												"region",
												"Region",
												term(literal("")),
											),
											{
												uuid: testUuid("inline-case-fixture-village"),
												kind: "address" as const,
												type: "address" as const,
												name: "village",
												label: "Village",
												savedDefault: "Market street",
												excludeFromRequest: true as const,
											},
											simpleSearchInputDef(
												testUuid("inline-case-fixture-default-id"),
												"case_id",
												"Starting case",
												"text",
												"case_id",
												{
													matching: "project-space",
													default: term(literal("held")),
												},
											),
										]
									: []),
							],
						},
						forms: [
							{
								name: "Visit",
								type: "close",
								fields: [
									{
										kind: "hidden",
										id: "held_in_search",
										calculate: "count(instance('results:inline')/results/case)",
									},
								],
							},
						],
					},
				],
			},
			(candidate) => {
				const [module] = candidate.moduleOrder;
				const [form] = candidate.formOrder[module];
				candidate.forms[form].entryPoint = {
					uuid: endpoint,
					id: "visit_fixture",
				};
			},
		);
		if (worker || startingCasePrompt)
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		await h.seedProjectMember(member.id, project, "editor");
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
			VALUES ($1,$2,'outside','person','Snapshot name','open','other-worker',now(),'{"region":"north"}'),
				($1,$2,'held','person','Other chosen record','open',$3,now(),'{"region":"south"}'),
				($1,$2,'control','person','Never chosen','open',$3,now(),'{"region":"north"}'),
				($1,$2,'home','household','Related household','open','other-worker',now(),'{}')`,
			[app, project, member.id],
		);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
			VALUES ('outside','home','household','parent','child',1)`,
		);
		const [moduleUuid] = doc.moduleOrder;
		const [form] = doc.formOrder[moduleUuid];
		const device = webAppsDevice();
		const searchTarget = { kind: "local" } as const;
		const configuration =
			filter === "request" || calendar === "id"
				? await setPreviewSearchSettings(
						{ appId: app, projectId: project },
						member.id,
						searchTarget,
						"0",
						{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
					)
				: undefined;
		if (configuration && configuration.kind !== "saved")
			throw new Error("Could not confirm the Search matcher.");
		const linkDevice = configuration
			? {
					...device,
					searchConfiguration: {
						target: searchTarget,
						revision: resolvePreviewSearchFacts(
							configuration.catalog,
							searchTarget,
						).revision,
					},
				}
			: device;
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "view",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || context.baseSeq === undefined)
			throw new Error("No authenticated Preview context");
		const expectedSeq = context.baseSeq;
		const launched = await launchEntryPointAction({
			appId: app,
			entryPointUuid: endpoint,
			expectedSeq,
			device: linkDevice,
			viewerTimeZone: worker?.viewerTimeZone,
			selections: [{ moduleUuid, caseIds }],
		});
		const droppedBeforeReplay =
			initialStop ||
			savedCaseId !== undefined ||
			(!several && filter === "results");
		if (filter !== undefined || droppedBeforeReplay) {
			if (launched.kind !== "ready")
				throw new Error(JSON.stringify(launched), {
					cause: vi.mocked(log.error).mock.lastCall?.[1],
				});
			expect(launched).toMatchObject({
				kind: "ready",
				claimCaseIds: [],
				launch: {
					location: { kind: "cases", moduleUuid },
					formTarget: undefined,
					searchRecovery: droppedBeforeReplay
						? undefined
						: {
								moduleUuid,
								state: {
									kind: "completed",
									listsNoRow: true,
									unavailableEndpointCaseId: "held",
								},
							},
				},
			});
			expect(
				(
					await pool.query(
						`SELECT case_id, status FROM cases WHERE app_id=$1
						AND case_type <> 'commcare-user' ORDER BY case_id`,
						[app],
					)
				).rows,
			).toEqual(
				["control", "held", "home", "outside"].map((case_id) => ({
					case_id,
					status: "open",
				})),
			);
			return;
		}
		if (
			launched.kind !== "ready" ||
			!launched.launch.run ||
			!launched.launch.formTarget?.recordSelection
		) {
			const reported = vi.mocked(log.error).mock.lastCall?.[1];
			throw new Error(JSON.stringify(launched), { cause: reported });
		}
		expect(launched.claimCaseIds).toEqual([]);
		const { run } = launched.launch;
		const { recordSelection } = launched.launch.formTarget;
		const request = {
			app,
			form,
			module: moduleUuid,
			run,
			entry: testUuid("inline-snapshot-preview-form"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		if (worker) {
			const opened = await readFormOpeningAction(
				{ ...request, recordSelection, viewerTimeZone: worker.viewerTimeZone },
				linkDevice,
			);
			expect(opened).toMatchObject({
				kind: "opening",
				projection: {
					primaryCaseIds: ["outside"],
					endpointSearches: [{ results: { rows: [{ case_id: "outside" }] } }],
				},
			});
			return;
		}
		expect(
			await readFormOpeningAction(
				{
					...request,
					recordSelection: {
						...recordSelection,
						fixtureDigest: "0".repeat(64),
					},
				},
				device,
			),
		).toMatchObject({ kind: "record-unavailable" });
		await h.seedProjectMember(member.id, project, "viewer");
		expect(
			await readFormOpeningAction({ ...request, recordSelection }, device),
		).toMatchObject({
			kind: "error",
			message:
				"This form claims a case for the Preview worker. You can open it with Project edit access.",
		});
		await h.seedProjectMember(member.id, project, "editor");
		expect(
			(
				await pool.query(
					`SELECT case_id FROM cases WHERE app_id=$1 AND case_type='commcare-case-claim'`,
					[app],
				)
			).rows,
		).toEqual([]);
		await pool.query(
			`UPDATE cases SET case_name='After the link was opened' WHERE app_id=$1 AND case_id='outside'`,
			[app],
		);
		const opened = await readFormOpeningAction(
			{ ...request, recordSelection },
			device,
		);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		expect(opened.projection.primaryCaseIds).toEqual(caseIds);
		if (startingCasePrompt)
			expect(opened.projection.endpointSearches?.[0]?.answers).toEqual(
				expect.arrayContaining([
					["region", ""],
					["village", "Market street"],
					["case_id", "held"],
				]),
			);
		expect(opened.projection.endpointSearches?.[0]?.results?.rows).toHaveLength(
			seesHeld ? 2 : 1,
		);
		expect(opened.projection.endpointSearches?.[0]?.results?.rows).toEqual(
			expect.arrayContaining([
				...(seesHeld ? [expect.objectContaining({ case_id: "held" })] : []),
				expect.objectContaining({
					case_id: "outside",
					case_name: "Snapshot name",
				}),
			]),
		);
		const cases = restoreOpeningCases(opened.projection.cases);
		expect(cases.rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					case_id: "outside",
					case_name: "After the link was opened",
				}),
			]),
		);
		const observed = Object.values(doc.fields).find(
			({ id }) => id === "held_in_search",
		);
		if (!observed) throw new Error("Missing fixture-reading question");
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(context.identity);
			const faults: unknown[] = [];
			controller.setFaultReporter((_, error) => faults.push(error));
			await controller.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				boundCases: caseIds.map((caseId) => {
					const row = cases.rows.find(
						(candidate) => candidate.case_id === caseId,
					);
					if (!row) throw new Error(`Missing opened case ${caseId}`);
					return previewCaseChoiceOf(row);
				}),
				menuSelections: {},
				openedEntryKey: request.entry,
				heldEntryValues: opened.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opened.projection.lookup),
				searchResults: opened.projection.endpointSearches?.[0]?.results,
			});
			if (faults.length) throw faults[0];
			expect(Number(controller.store.getState()[observed.uuid]?.value)).toBe(
				seesHeld ? 2 : 1,
			);
			const submitted = await submitFormAction(
				{
					kind: "close",
					selectionFromOpening: true,
					formUuid: form,
					entryKey: request.entry,
					attachmentRefs: [],
					operationAnswers: { root: [], repeats: [] },
					formOpening: { module: moduleUuid, run, evidence: opened.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				run,
			);
			if (submitted.kind !== "close")
				throw new Error(JSON.stringify(submitted), {
					cause: vi.mocked(log.error).mock.lastCall?.[1],
				});
			expect(submitted.caseIds).toEqual(caseIds);
			expect(
				(
					await pool.query(
						`SELECT case_id,status FROM cases WHERE app_id=$1
					AND case_type IN ('person','household') ORDER BY case_id`,
						[app],
					)
				).rows,
			).toEqual([
				{ case_id: "control", status: "open" },
				{ case_id: "held", status: several ? "closed" : "open" },
				{ case_id: "home", status: "open" },
				{ case_id: "outside", status: "closed" },
			]);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);

it.each(["open", "initial", "replay"] as const)(
	"carries a list icon's inline Search through signed Preview (%s)",
	async (phase) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic list icon opening");
		const app = `signed-inline-search-list-icon-${phase}`;
		const fixture = listIconVisits(app, mediaIds.icon);
		const module = visitActionModule;
		const form = visitActionForm;
		const target = fixture.modules[module];
		const list = target.caseListConfig;
		const action = list?.columns.find(({ kind }) => kind === "image-map");
		const endpoint = fixture.forms[form].entryPoint;
		if (!list || !action || !endpoint)
			throw new Error("Missing list icon fixture");
		const doc = editDoc(fixture, (doc) => {
			doc.forms[visitActionForm] = {
				...doc.forms[visitActionForm],
				postSubmit: "firstMenu",
			};
			doc.modules[module] = {
				...target,
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					...list,
					...(phase === "initial" && {
						filter: eq(prop("visit", "case_name"), literal("Held")),
					}),
					...(phase === "replay" && {
						searchFilters: [
							{
								uuid: testUuid("icon-open-held-only"),
								target: { kind: "property", property: "case_name" },
								value: term(literal("Held")),
							},
						],
					}),
					searchInputs: [
						simpleSearchInputDef(
							testUuid("icon-name"),
							"name",
							"Name",
							"text",
							"case_name",
						),
					],
				},
			};
		});
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		await h.seedProjectMember(member.id, project, "editor");
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
		VALUES ($1,$2,'first','visit','Held','open',$3,now(),'{"visit_state":"ready"}'),
			($1,$2,'second','visit','Click this one','open',$3,now(),'{"visit_state":"ready"}')`,
			[app, project, member.id],
		);
		const local = { kind: "local" } as const;
		const configuration =
			phase === "replay"
				? await setPreviewSearchSettings(
						{ appId: app, projectId: project },
						member.id,
						local,
						"0",
						{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
					)
				: undefined;
		if (configuration && configuration.kind !== "saved")
			throw new Error("The native Search matchers were not saved.");
		const device = {
			...webAppsDevice(),
			...(configuration && {
				searchConfiguration: {
					target: local,
					revision: resolvePreviewSearchFacts(configuration.catalog, local)
						.revision,
				},
			}),
		};
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "view",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || context.baseSeq === undefined)
			throw new Error("No authenticated Preview context");
		const listRun = testUuid("signed-inline-icon-list-run");
		const launched = await launchEntryPointAction({
			appId: app,
			entryPointUuid: endpoint.uuid,
			listIcon: { moduleUuid: module, columnUuid: action.uuid },
			listIconRun: listRun,
			expectedSeq: context.baseSeq,
			selections: [{ moduleUuid: module, caseIds: ["second"] }],
			device,
		});
		if (phase !== "open") {
			expect(launched).toEqual({ kind: "list-icon-stopped", caseId: "second" });
			expect(
				(
					await pool.query(
						`SELECT case_id, properties->>'visit_state' AS state FROM cases
			WHERE app_id=$1 AND case_type='visit' ORDER BY case_id`,
						[app],
					)
				).rows,
			).toEqual([
				{ case_id: "first", state: "ready" },
				{ case_id: "second", state: "ready" },
			]);
			return;
		}
		if (launched.kind !== "ready")
			throw new Error(JSON.stringify(launched), {
				cause: vi.mocked(log.error).mock.lastCall?.[1],
			});
		const { receiptRunTransition, run, formTarget } = launched.launch;
		if (!run || !receiptRunTransition || !formTarget?.recordSelection)
			throw new Error(
				"List icon did not retain the opening in its temporary run",
			);
		expect(receiptRunTransition.from).toBe(run);
		expect(receiptRunTransition.to).toBe(listRun);
		const request = {
			app,
			module,
			form,
			run,
			entry: testUuid("signed-inline-icon-form"),
			blueprintDigest: await blueprintRevisionDigest(doc),
			recordSelection: formTarget.recordSelection,
		};
		const opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		expect(
			opened.projection.endpointSearches?.[0]?.results?.rows.map(
				({ case_id }) => case_id,
			),
		).toEqual(["second"]);
		const result = await submitFormAction(
			{
				kind: "followup",
				selectionFromOpening: true,
				formUuid: form,
				entryKey: request.entry,
				attachmentRefs: [],
				operationAnswers: {
					root: [{ fieldUuid: doc.fieldOrder[form][0], value: "visited" }],
					repeats: [],
				},
				formOpening: { module, run, evidence: opened.evidence },
			},
			app,
			request.blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			receiptRunTransition,
		);
		if (result.kind !== "followup")
			throw new Error(JSON.stringify(result), {
				cause: vi.mocked(log.error).mock.lastCall?.[1],
			});
		expect(result.caseIds).toEqual(["second"]);
		expect(
			(
				await pool.query(
					`SELECT case_id, properties->>'visit_state' AS state FROM cases
				WHERE app_id=$1 AND case_type <> 'commcare-user' ORDER BY case_id`,
					[app],
				)
			).rows,
		).toEqual([
			{ case_id: "first", state: "ready" },
			{ case_id: "second", state: "visited" },
		]);
	},
);

it.each([
	["name", "yes", "Name from Case Management", "Name from Case Management"],
	["name", "yes", "", ""],
	["name", "no", "", "Name from Save to Case"],
	["owner_id", "yes", "case-management-owner", "case-management-owner"],
	["owner_id", "yes", "", member.id],
	["owner_id", "no", "", "save-to-case-owner"],
] as const)(
	"matches the pinned HQ selected case %s after a %s visit with %j",
	async (facet, visited, answer, final) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic selected case facet order");
		const fixture = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/authored-and-managed-${facet}-reader-source.json`,
				"utf8",
			),
		) as LaneReadInput;
		const imported = await readForLane(fixture);
		if (imported.kind !== "read") throw Error(JSON.stringify(imported));
		const app = "signed-selected-case-facets";
		const source = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = source.moduleOrder;
		const [, , form] = source.formOrder[module];
		const edited = mutationCommitVerdict(
			source,
			[{ kind: "renameForm", uuid: form, newId: "Review this visit" }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw Error(JSON.stringify(edited.findings));
		await h.seedProjectMember(member.id, project, "owner");
		await h.seedAppWithBlueprint(edited.nextDoc, {
			id: app,
			owner: member.id,
			projectId: project,
		});
		const pool = h.pool();
		await pool.query(
			`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
			 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
			[member.session, member.id],
		);
		const household = "household-order";
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			 VALUES ($1,$2,$3,'household','Household','open',$4,'{"note":"Original","village":"Retained village"}'),
			        ($1,$2,'unrelated-household','household','Other household','open',$4,'{"note":"Untouched"}')`,
			[app, project, household, member.id],
		);
		const device = androidDevice();
		const context = await resolveAuthorizedPreviewContext({
			appId: app,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready" || !context.blueprint)
			throw Error(JSON.stringify(context));
		const doc = hydratePersistedBlueprint(context.blueprint);
		expect(doc.forms[form].name).toBe("Review this visit");
		const request = {
			app,
			module,
			form,
			bound: [household],
			run: testUuid("selected case facet proof run"),
			entry: testUuid("selected case facet proof entry"),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const opening = await readFormOpeningAction(request, device);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		const restored = restoreOpeningCases(opening.projection.cases);
		const selected = restored.rows.find((row) => row.case_id === household);
		if (!selected) throw Error("The original household is missing.");
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, restored, undefined, {
				appId: app,
				boundCases: [previewCaseChoiceOf(selected)],
				openedEntryKey: request.entry,
				menuSelections: {},
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(await engine.setValueAtAsync("/data/visited", visited)).toBe(true);
			expect(
				await engine.setValueAtAsync("/data/new_member", "New member"),
			).toBe(true);
			expect(await engine.setValueAtAsync("/data/member_left", "no")).toBe(
				true,
			);
			if (answer !== "")
				expect(await engine.setValueAtAsync("/data/visit_note", answer)).toBe(
					true,
				);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [household] },
				request.entry,
			);
			if (!ready) throw Error("Preview could not prepare the visit.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run: request.run, module, evidence: opening.evidence },
				},
				app,
				request.blueprintDigest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				request.run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("followup");
			const { rows } = await pool.query(
				`SELECT case_id,case_name,owner_id,properties FROM cases
				 WHERE app_id=$1 AND project_id=$2 AND case_type='household' ORDER BY case_id`,
				[app, project],
			);
			expect(rows).toHaveLength(2);
			expect(rows[0]).toMatchObject({
				case_id: household,
				case_name: facet === "name" ? final : "Household",
				owner_id: facet === "owner_id" ? final : member.id,
				properties: { village: "Retained village" },
			});
			expect(rows[1]).toEqual({
				case_id: "unrelated-household",
				case_name: "Other household",
				owner_id: member.id,
				properties: { note: "Untouched" },
			});
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	},
);

it("searches and saves through both routes of the same HQ-authored visit", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic HQ searched shared visit");
	const fixture = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/searched-shared-visit-hq-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const imported = await readForLane(fixture);
	if (imported.kind !== "read") throw Error(JSON.stringify(imported));
	const app = "signed-searched-shared-visit";
	const source = editDoc(imported.doc, (draft) => {
		draft.appId = app;
	});
	const menus = new Map(
		Object.values(source.modules).map((menu) => [menu.name, menu.uuid]),
	);
	const root = menus.get("Households");
	const visits = menus.get("Visits");
	const clinic = menus.get("Clinic");
	if (!root || !visits || !clinic)
		throw Error("The HQ app is missing a route.");
	const [form] = source.formOrder[visits];
	const fields = new Map(
		source.fieldOrder[form].map((uuid) => [source.fields[uuid].id, uuid]),
	);
	const note = fields.get("note");
	if (!note) throw Error("The shared visit is missing its note.");
	const label = proseText("Record the visit for the linked case");
	const edited = mutationCommitVerdict(
		source,
		[
			{ kind: "updateField", uuid: note, targetKind: "text", patch: { label } },
			{ kind: "moveModule", uuid: clinic, parentModuleUuid: root, after: null },
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edited.ok) throw Error(JSON.stringify(edited.findings));
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(edited.nextDoc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'district-1','district','North','open',$3,'{"region":"North"}'),
		        ($1,$2,'district-2','district','West','open',$3,'{"region":"West"}'),
		        ($1,$2,'household-1','household','Pilot Zinnia','open',$3,'{"cohort":"Pilot"}'),
		        ($1,$2,'household-2','household','Pilot Aster','open',$3,'{"cohort":"Pilot"}'),
		        ($1,$2,'household-3','household','Outside Willow','open',$3,'{"cohort":"Outside"}'),
		        ($1,$2,'person-1','person','Zinnia resident','open',$3,'{"visit_note":"Original Zinnia"}'),
		        ($1,$2,'person-2','person','Aster resident','open',$3,'{"visit_note":"Original Aster"}'),
		        ($1,$2,'person-3','person','Outside resident','open',$3,'{"visit_note":"Original Outside"}')`,
		[app, project, member.id],
	);
	await pool.query(
		`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
		 VALUES ('household-1','district-1','district','parent','child',1),
		        ('household-2','district-2','district','parent','child',1),
		        ('household-3','district-1','district','parent','child',1),
		        ('person-1','household-1','household','parent','child',1),
		        ('person-2','household-2','household','parent','child',1),
		        ('person-3','household-3','household','parent','child',1)`,
	);
	const target = { kind: "local" } as const;
	const settings = await setPreviewSearchSettings(
		{ appId: app, projectId: project },
		member.id,
		target,
		"0",
		{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
	);
	if (settings.kind !== "saved") throw Error(JSON.stringify(settings));
	const device = {
		...webAppsDevice(),
		searchConfiguration: {
			target,
			revision: resolvePreviewSearchFacts(settings.catalog, target).revision,
		},
	};
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (context.kind !== "ready" || !context.blueprint)
		throw Error(JSON.stringify(context));
	const doc = hydratePersistedBlueprint(context.blueprint);
	expect(doc.fields[note]).toMatchObject({ label });
	expect(doc.forms[form].name).toBe("Record visit");
	for (const [module, household, person, message] of [
		[clinic, "household-2", "person-2", "Clinic completed visit"],
		[visits, "household-1", "person-1", "Visits completed visit"],
	] as const) {
		const run = testUuid(`searched shared visit run ${module}`);
		const entry = testUuid(`searched shared visit entry ${module}`);
		const results = await loadCasesAction({
			appId: app,
			moduleUuid: root,
			caseType: "household",
			device,
			blueprint: doc,
			caseListConfig: doc.modules[root].caseListConfig,
			search: true,
			previewRun: run,
			searchSubmission: testUuid(`cohort search ${module}`),
			inputValues: { cohort: "Pilot" },
			page: { offset: 0, limit: 10 },
		});
		if (results.kind !== "rows") throw Error(JSON.stringify(results));
		expect(results.rows.map(({ case_id }) => case_id)).toEqual([
			"household-2",
			"household-1",
		]);
		const digest = await blueprintRevisionDigest(doc);
		const opening = await readFormOpeningAction(
			{
				app,
				module,
				form,
				run,
				entry,
				blueprintDigest: digest,
				bound: [person],
				parentChoices: { [root]: [household] },
			},
			device,
		);
		if (opening.kind !== "opening" || !opening.projection.complete)
			throw Error(JSON.stringify(opening));
		const cases = restoreOpeningCases(opening.projection.cases);
		const choose = (id: string) => {
			const found = cases.rows.find((row) => row.case_id === id);
			if (!found) throw Error(`The signed restore omitted ${id}.`);
			return previewCaseChoiceOf(found);
		};
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		const engine = new EngineController();
		try {
			engine.setDocStore(store);
			engine.setPreviewDevice(device);
			engine.setPreviewIdentity(context.identity);
			await engine.activateFormAsync(form, undefined, cases, undefined, {
				appId: app,
				routeModuleUuid: module,
				boundCases: [choose(person)],
				openedEntryKey: entry,
				menuSelections: {
					[root]: { caseType: "household", cases: [choose(household)] },
				},
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(await engine.setValueAtAsync("/data/note", message)).toBe(true);
			const ready = await engine.computeSubmissionMutationAsync(
				{ caseIds: [person] },
				entry,
			);
			if (!ready) throw Error("The shared visit could not be submitted.");
			expect(ready.mutation.operationAnswers?.root).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						fieldUuid: fields.get("selected_household"),
						value: household,
					}),
					expect.objectContaining({
						fieldUuid: fields.get("selected_person"),
						value: person,
					}),
				]),
			);
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: { run, module, evidence: opening.evidence },
				},
				app,
				digest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				run,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("followup");
		} finally {
			engine.dispose();
			await engine.awaitSettled();
		}
	}
	const { rows } = await pool.query(
		`SELECT case_id, properties->>'visit_note' AS note FROM cases
		 WHERE app_id=$1 AND project_id=$2 AND case_type='person' ORDER BY case_id`,
		[app, project],
	);
	expect(rows).toEqual([
		{ case_id: "person-1", note: "Visits completed visit" },
		{ case_id: "person-2", note: "Clinic completed visit" },
		{ case_id: "person-3", note: "Original Outside" },
	]);
});

it("reaches the new household through both authored registration blocks in signed Preview", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic two-block registration");
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/authored-registration-overlap-reader-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const imported = await readForLane(input);
	if (imported.kind !== "read") throw Error(JSON.stringify(imported));
	const app = "signed-authored-registration-order";
	const source = editDoc(imported.doc, (draft) => {
		draft.appId = app;
	});
	const [module] = source.moduleOrder;
	const [form] = source.formOrder[module];
	const edited = mutationCommitVerdict(
		source,
		[{ kind: "renameForm", uuid: form, newId: "Review this visit" }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edited.ok) throw Error(JSON.stringify(edited.findings));
	const doc = edited.nextDoc;
	expect(doc.forms[form].name).toBe("Review this visit");
	await h.seedProjectMember(member.id, project, "owner");
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		 VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		 VALUES ($1,$2,'household-already-there','household','Existing household','open',$3,'{"note":"Keep this note"}')`,
		[app, project, member.id],
	);
	const device = androidDevice();
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (context.kind !== "ready") throw Error(JSON.stringify(context));
	const run = testUuid("two block registration run");
	const entry = testUuid("two block registration entry");
	const digest = await blueprintRevisionDigest(doc);
	const opening = await readFormOpeningAction(
		{ app, module, form, run, entry, blueprintDigest: digest },
		device,
	);
	if (opening.kind !== "opening" || !opening.projection.complete)
		throw Error(JSON.stringify(opening));
	const docs = createBlueprintDocStore();
	docs.getState().load(doc);
	const engine = new EngineController();
	try {
		engine.setDocStore(docs);
		engine.setPreviewDevice(device);
		engine.setPreviewIdentity(context.identity);
		await engine.activateFormAsync(
			form,
			undefined,
			restoreOpeningCases(opening.projection.cases),
			undefined,
			{
				appId: app,
				boundCases: [],
				openedEntryKey: entry,
				menuSelections: {},
				heldEntryValues: opening.projection.resolvedEntries,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			},
		);
		for (const [path, value] of [
			["/data/head_name", "New household"],
			["/data/household_ref", "Checked by registration"],
			["/data/first_member", "First member"],
		])
			expect(await engine.setValueAtAsync(path, value)).toBe(true);
		const ready = await engine.computeSubmissionMutationAsync(
			{ caseIds: [] },
			entry,
		);
		if (!ready) throw Error("The registration could not be submitted.");
		const result = await submitFormAction(
			{
				...ready.mutation,
				formOpening: { run, module, evidence: opening.evidence },
			},
			app,
			digest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
		);
		expect(result, JSON.stringify(result)).toMatchObject({
			kind: doc.forms[form].type,
		});
	} finally {
		engine.dispose();
		await engine.awaitSettled();
	}
	const { rows } = await pool.query(
		`SELECT case_name, properties ->> 'note' AS note, owner_id FROM cases
		 WHERE app_id=$1 AND project_id=$2 AND case_type='household'
		 ORDER BY case_name`,
		[app, project],
	);
	expect(rows).toEqual([
		{
			case_name: "Existing household",
			note: "Keep this note",
			owner_id: member.id,
		},
		{
			case_name: "New household",
			note: "Checked by registration",
			owner_id: context.identity.ownerId,
		},
	]);
});

it("replays a calculation over the case list's search text the signed opening holds", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic case list search text replay");
	const app = "case-list-search-text-replay";
	const typed = testUuid("search-text-typed");
	const doc = buildDoc({
		appId: app,
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "typed", label: "Typed", data_type: "int" }],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Note the search",
						type: "followup",
						fields: [
							{
								kind: "hidden",
								id: "typed",
								uuid: typed,
								calculate: {
									kind: "call",
									fn: "string-length",
									args: [caseListSearchText()],
								},
								caseWrite: { caseType: "patient", property: "typed" },
							},
						],
					},
				],
			},
		],
	});
	const module = doc.moduleOrder[0];
	const [form] = doc.formOrder[module];
	expect(
		evaluateCommit({ nextDoc: doc, lookupContext: LOOKUP_CONTEXT_UNAVAILABLE }),
	).toEqual({ ok: true });
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	await h.seedProjectMember(member.id, project, "editor");
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'smith','patient','Smith','open',$3,'{}'::jsonb)`,
		[app, project, member.id],
	);
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		device: androidDevice(),
		loadBlueprint: true,
		required: "edit",
	});
	if (context.kind !== "ready") throw new Error("Expected the saved app.");
	const blueprintDigest = await blueprintRevisionDigest(doc);
	const device = androidDevice();
	const run = v7();
	const entry = v7();
	const opening = await readFormOpeningAction(
		{
			app,
			module,
			form,
			entry,
			run,
			blueprintDigest,
			bound: ["smith"],
			caseListSearchText: "Smi",
		},
		device,
	);
	if (opening.kind !== "opening")
		throw new Error(`Expected a signed opening, got ${opening.kind}`);
	// Android keeps the list's search text on the frame as `stringquery`.
	expect(opening.projection.sessionData).toMatchObject({ stringquery: "Smi" });
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().startTracking();
	const controller = new EngineController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	const caseDatabase = restoreOpeningCases(opening.projection.cases);
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(context.identity);
		expect(
			await controller.activateFormAsync(
				form,
				caseDatabaseToFormPreloads(
					caseDatabase,
					"smith",
					reachableCaseTypes("patient", doc.caseTypes ?? []),
				),
				caseDatabase,
				undefined,
				{
					appId: app,
					boundCases: [{ caseId: "smith", caseName: "Smith" }],
					menuSelections: {},
					openedEntryKey: entry,
					heldEntryValues: opening.projection.resolvedEntries,
					caseListSearchText: "Smi",
				},
			),
		).toBe(true);
		const checked = await controller.validateAllAsync();
		expect(checked.kind).toBe("valid");
		const submitted = await controller.computeSubmissionMutationAsync(
			{ caseIds: ["smith"] },
			entry,
			checked,
		);
		const answers = submitted?.mutation.operationAnswers;
		expect(
			answers?.root.find(({ fieldUuid }) => fieldUuid === typed)?.value,
		).toBe("3");
		if (!submitted || !answers?.workerHistory)
			throw new Error("The entry did not record the worker's history.");
		const packed = await packSubmissionWorkerHistory({
			...submitted.mutation,
			formOpening: { module, run, evidence: opening.evidence },
		});
		const result = await submitFormAction(
			packed.mutation,
			app,
			blueprintDigest,
			"UTC",
			undefined,
			undefined,
			device,
			undefined,
			undefined,
			undefined,
			undefined,
			packed.historyData,
		);
		expect(result, JSON.stringify(result)).toMatchObject({ kind: "followup" });
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
	const saved = await pool.query(
		"SELECT properties->>'typed' AS typed FROM cases WHERE app_id = $1 AND case_id = 'smith'",
		[app],
	);
	expect(saved.rows).toEqual([{ typed: "3" }]);
}, 20_000);

async function seedSignedApp(
	app: string,
	doc: BlueprintDoc,
	device = webAppsDevice(),
) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed form opening");
	await h.seedProjectMember(member.id, project, "owner");
	await h.pool().query(
		`INSERT INTO auth_session (id, "userId", token, "createdAt", "updatedAt", "expiresAt")
		VALUES ($1, $2, $1, now(), now(), now() + interval '1 day')`,
		[member.session, member.id],
	);
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	const context = await resolveAuthorizedPreviewContext({
		appId: app,
		device,
		loadBlueprint: true,
		required: "edit",
	});
	if (
		context.kind !== "ready" ||
		!context.blueprint ||
		context.baseSeq === undefined
	)
		throw new Error("Expected the committed app.");
	const committed = hydratePersistedBlueprint(context.blueprint);
	return { device, context, committed, expectedSeq: context.baseSeq };
}

it.each([
	["linked Basic patient", "open"],
	["linked Basic patient", "closed"],
	["linked Basic patient", "detached"],
	["retained menu case after Previous", "open"],
] as const)(
	"checks the %s against the selected household on Android (household %s)",
	async (route, household) => {
		const app = "linked-basic-patient";
		const households = testUuid("households");
		const patients = testUuid("patients");
		const close = testUuid("close-patient");
		const visit = testUuid("visit-patient");
		const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
		const built = buildDoc({
			appId: app,
			caseTypes: [
				{ name: "household", properties: [] },
				{
					name: "patient",
					parent_type: "household",
					properties: [{ name: "visits", label: "Visits", data_type: "int" }],
				},
			],
			modules: [
				{
					uuid: households,
					name: "Households",
					caseType: "household",
					caseListConfig: list(),
					forms: [
						{
							name: "Review household",
							type: "followup",
							fields: [{ kind: "text", id: "notes", label: "Notes" }],
						},
					],
				},
				{
					uuid: patients,
					name: "Patients",
					caseType: "patient",
					parentCaseModuleUuid: households,
					caseListConfig: list(),
					forms: [
						{
							uuid: close,
							name: "Close patient",
							type: "close",
							fields: [{ kind: "text", id: "reason", label: "Reason" }],
							formLinks: [
								{
									target: {
										type: "form",
										moduleUuid: patients,
										formUuid: visit,
									},
								},
							],
						},
						{
							uuid: visit,
							name: "Visit",
							type: "followup",
							fields: [
								{
									kind: "hidden",
									id: "visits",
									answerType: "int",
									calculate: "1",
									caseWrite: { caseType: "patient", property: "visits" },
								},
							],
						},
					],
				},
			],
		});
		const previous = route === "retained menu case after Previous";
		const doc = editDoc(built, (doc) => {
			if (previous) {
				delete doc.forms[close].formLinks;
				doc.forms[close].postSubmit = "previous";
			}
			const operations = doc.forms[close].caseOperations;
			if (operations?.[0]?.action !== "own")
				throw new Error("Expected the patient close.");
			if (household === "closed")
				operations.push({
					uuid: testUuid("close-household"),
					id: "close_household",
					action: "close",
					caseType: "household",
					target: {
						kind: "expression",
						expr: term({
							kind: "session-datum",
							datum: { kind: "selected-case", module: households },
						}),
					},
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "close_household"],
						noImplicitUpdate: true,
					},
				});
			if (household === "detached")
				operations[0].links = [
					{
						identifier: "parent",
						relationship: "child",
						targetType: "household",
						target: null,
					},
				];
		});
		const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
		const { device, committed } = await seedSignedApp(
			app,
			doc,
			androidDevice(),
		);
		expect(formNeedsOpeningEvidence(committed, visit)).toBe(true);
		const pool = h.pool();
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'home','household','Home','open',$3,'{}'),
			       ($1,$2,'second','household','Second home','open',$3,'{}'),
			       ($1,$2,'away','household','Away','open',$3,'{}'),
			       ($1,$2,'patient','patient','Patient','open',$3,'{}'),
			       ($1,$2,'earlier','patient','Earlier patient','open',$3,'{}')`,
			[app, project, member.id],
		);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
			VALUES ('patient','home','household','parent','child',1),
			       ('patient','second','household','other','child',1),
			       ('patient','home','household','host','extension',1),
			       ('earlier','home','household','parent','child',1)`,
		);
		const { generation, request, closePatient } = await signedPatientClosures(
			committed,
			device,
			patients,
			close,
			{ [households]: ["home"] },
		);
		const earlier =
			household === "open" ? await closePatient("earlier") : undefined;
		const {
			entry: last,
			patch,
			caseIds,
			opening,
		} = await closePatient("patient", earlier?.entry);
		if (previous) {
			const parents = opening.parentChoices?.[households];
			if (!parents) throw new Error("Expected the signed household choice.");
			const task = resolvePreviousTask({
				doc: committed,
				formUuid: close,
				platform: device.platform,
				submittedCaseIds: caseIds,
				selections: {
					[households]: {
						caseType: "household",
						cases: parents.map((caseId) => ({ caseId })),
					},
				},
				caseDatabase: overlayCaseDatabasePatch(
					restoreOpeningCases(opening.cases),
					patch,
				),
			});
			expect(task.destination).toEqual({ kind: "menu", moduleUuid: patients });
			expect(task.selections).toMatchObject({
				[households]: { cases: [{ caseId: "home" }] },
				[patients]: { cases: [{ caseId: "patient" }] },
			});
		}
		if (household === "closed")
			expect(patch.rows).toContainEqual(
				expect.objectContaining({ case_id: "home", status: "closed" }),
			);
		if (household === "detached")
			expect(
				patch.indices.filter(
					(edge) => edge.case_id === "patient" && edge.ancestor_id === "home",
				),
			).toMatchObject([{ relationship: "extension", depth: 1 }]);
		const open = (parent: string, patient: string) =>
			readFormOpeningAction(
				{
					...request,
					entry: v7(),
					form: visit,
					parentChoices: { [households]: [parent] },
					bound: [patient],
					receiptRange: { generation, last },
				},
				device,
			);
		const unavailable = { kind: "record-unavailable" };
		if (household === "detached") {
			// The matching IDs remain in the receipt, but only an extension
			// connects them after the close. A Basic list excludes that edge.
			expect(await open("home", "patient")).toMatchObject(unavailable);
			return;
		}
		if (earlier) {
			// Both closed patients are still on this device, and the selected
			// patient has two households. Only the submitted pair can continue.
			expect(await open("home", "earlier")).toMatchObject(unavailable);
			expect(await open("away", "patient")).toMatchObject(unavailable);
			expect(await open("second", "patient")).toMatchObject(unavailable);
		}
		expect(await open("home", "patient")).toMatchObject({
			kind: "opening",
			projection: {
				complete: true,
				parentChoices: { [households]: ["home"] },
				primaryCaseIds: ["patient"],
			},
		});
	},
);

/* A deep link that supplies the new case's ID opens a form whose signed
 * session names that ID. Its submission creates the case under the ID the
 * opening signed and no other, whatever else the form's opening needs. */
it("creates a deep link's case only under the ID its signed opening holds", async () => {
	const app = "deep-link-supplied-id";
	const { device, context, committed } = await seedSignedApp(
		app,
		endpointWireFixture("registration-supplied"),
	);
	// The form records no worker history, so nothing else ties the IDs.
	expect(formNeedsWorkerHistory(committed, ENDPOINT_FORM)).toBe(false);
	const blueprintDigest = await blueprintRevisionDigest(committed);
	const own = committed.forms[ENDPOINT_FORM].caseOperations?.find(
		(operation) => operation.action === "own",
	);
	const entryPointUuid = committed.forms[ENDPOINT_FORM].entryPoint?.uuid;
	if (!own || !entryPointUuid) throw new Error("Expected the deep link.");
	const supplies = (caseId: string) => ({
		entryPointUuid,
		creations: [{ operationUuid: own.uuid, caseId }],
	});
	const run = v7();
	const entry = v7();
	const opened = await readFormOpeningAction(
		{
			app,
			module: ENDPOINT_MODULE,
			form: ENDPOINT_FORM,
			blueprintDigest,
			run,
			entry,
			entrySupplies: supplies("planned-visit"),
		},
		device,
	);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	expect(opened.projection.entrySupplies).toEqual(supplies("planned-visit"));
	const store = createBlueprintDocStore();
	store.getState().load(committed);
	store.getState().startTracking();
	const controller = new EngineController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	let mutation: Parameters<typeof submitFormAction>[0];
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(context.identity);
		await controller.activateFormAsync(
			ENDPOINT_FORM,
			undefined,
			restoreOpeningCases(opened.projection.cases),
			undefined,
			{
				appId: app,
				boundCases: [],
				menuSelections: {},
				openedEntryKey: entry,
				heldEntryValues: opened.projection.resolvedEntries,
			},
		);
		expect(await controller.setValueAtAsync("/data/notes", "Planned")).toBe(
			true,
		);
		const checked = await controller.validateAllAsync();
		expect(checked.kind).toBe("valid");
		const submitted = await controller.computeSubmissionMutationAsync(
			{},
			entry,
			checked,
		);
		if (!submitted) throw new Error("The validated form could not submit.");
		mutation = {
			...submitted.mutation,
			formOpening: { run, module: ENDPOINT_MODULE, evidence: opened.evidence },
		};
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
	const submit = (entrySupplies?: ReturnType<typeof supplies>) =>
		submitFormAction(
			{ ...mutation, ...(entrySupplies && { entrySupplies }) },
			app,
			blueprintDigest,
			"UTC",
			undefined,
			undefined,
			device,
		);
	const changed = {
		kind: "error",
		message:
			"The deep link values changed. You can open the link again to use its values.",
	};
	expect(await submit(supplies("another-visit"))).toEqual(changed);
	expect(await submit()).toEqual(changed);
	const accepted = await submit(supplies("planned-visit"));
	expect(accepted.kind, JSON.stringify(accepted)).not.toBe("error");
	const saved = await h
		.pool()
		.query(
			"SELECT case_id FROM cases WHERE app_id = $1 AND case_type = 'patient'",
			[app],
		);
	expect(saved.rows).toEqual([{ case_id: "planned-visit" }]);
}, 20_000);

it("reopens the Web Apps episode list when Save to Case changes the type of a child named by a deep link", async () => {
	const app = "deep-link-supplied-child-id";
	const allocated = allocatedChildDoc(app);
	const { households, episodes, start, finish, name } = allocated;
	const child = allocated.doc.forms[start].caseOperations?.find(
		(op) => op.action === "create" && op.placement?.kind === "basic",
	);
	if (!child) throw new Error("Expected a Basic child case.");
	const entryPointUuid = testUuid("review-episode-link");
	const doc = editDoc(allocated.doc, (doc) => {
		const form = doc.forms[start];
		form.entryPoint = { uuid: entryPointUuid, id: "review_episode" };
		form.entryCaseCreations = [child.uuid];
	});
	const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
	const { device, committed, expectedSeq } = await seedSignedApp(app, doc);
	await h.pool().query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'home','household','Home','open',$3,'{}'),
		       ($1,$2,'eligible','episode','Eligible','open',$3,'{}')`,
		[app, project, member.id],
	);
	const caseId = "planned-episode";
	const entrySupplies = {
		entryPointUuid,
		creations: [{ operationUuid: child.uuid, caseId }],
	};
	const launched = await launchEntryPointAction({
		appId: app,
		device,
		expectedSeq,
		selections: [{ moduleUuid: households, caseIds: ["home"] }],
		...entrySupplies,
	});
	if (launched.kind !== "ready") throw new Error(JSON.stringify(launched));
	const target = launched.launch.formTarget;
	expect(target).toMatchObject({ formUuid: start, entrySupplies });
	const run = launched.launch.run ?? v7();
	const entry = v7();
	const generation = v7();
	const blueprintDigest = await blueprintRevisionDigest(committed);
	const request = { app, blueprintDigest, run };
	const opened = await readFormOpeningAction(
		{
			...request,
			module: households,
			form: start,
			entry,
			bound: target?.cases?.map((choice) => choice.caseId),
			entrySupplies,
		},
		device,
	);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	const saved = await submitFormAction(
		{
			kind: "followup",
			formUuid: start,
			entryKey: entry,
			caseIds: ["home"],
			entrySupplies,
			formOpening: { run, module: households, evidence: opened.evidence },
			attachmentRefs: [],
			operationAnswers: {
				root: [{ fieldUuid: name, value: "New episode" }],
				repeats: [],
			},
		},
		app,
		blueprintDigest,
		undefined,
		undefined,
		undefined,
		device,
		undefined,
		run,
		undefined,
		generation,
	);
	if (saved.kind !== "followup") throw new Error(JSON.stringify(saved));
	expect(saved.caseDatabasePatch?.rows).toContainEqual(
		expect.objectContaining({ case_id: caseId, case_type: "reviewed" }),
	);

	const next = { ...request, module: episodes, form: finish, entry: v7() };
	const linked = {
		...next,
		bound: [caseId],
		receiptRange: { generation, last: entry },
	};
	expect(
		await readFormOpeningAction({ ...linked, bound: ["home"] }, device),
	).toMatchObject({ kind: "record-unavailable" });
	const retry = await readFormOpeningAction(linked, device);
	if (retry.kind !== "opening" || !retry.next)
		throw new Error(JSON.stringify(retry));
	expect(retry.next.moduleUuid).toBe(episodes);
	expect(retry.projection.primaryCaseIds).toEqual([]);
	expect(
		await readFormOpeningAction(
			{
				...next,
				previous: retry.evidence,
				choice: { selection: retry.next.selectionUuid, caseId: "eligible" },
			},
			device,
		),
	).toMatchObject({
		kind: "opening",
		projection: { primaryCaseIds: ["eligible"], complete: true },
	});
});
