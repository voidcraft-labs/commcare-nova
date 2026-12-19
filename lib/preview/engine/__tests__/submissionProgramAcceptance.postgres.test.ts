import {
	linkedExamples,
	readLinkedExample,
} from "@/lib/commcare/reader/caseManagement/__tests__/linkedRecordExamples";
import { runValidation } from "@/lib/commcare/validator/runner";
import { proseText } from "@/lib/domain/prose";
import { findCaseTypeSchemaRetirementFindings } from "../../../../scripts/lib/caseTypeSchemaRetirement";
import { computeSchemaDrift } from "../../../../scripts/lib/schemaDrift";

// Submission-program acceptance: the ENGINE's collected answers flow
// through the PURE program builder into the REAL storage executor —
// proving the production supplier produces executor-compatible programs
// over a real committed-doc shape. Covers the form's own case (its
// creates under the ids its entry minted, its close under the committed
// close condition), the absent-value matrix (blank answer → absent JSONB
// key; blank authored key → typed whole-rollback rejection) and effect
// ordering (the own case first, as the array holds it; iteration-major
// repeat expansion).

import { readFileSync } from "node:fs";
import { findOne } from "domutils";
import { type Kysely, sql } from "kysely";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { parentUserWriteFixture } from "@/lib/__tests__/parentUserWriteFixture";
import { sharedWorkerEntry } from "@/lib/__tests__/sharedWorkerEntry";
import { sharedWorkerRepeat } from "@/lib/__tests__/sharedWorkerRepeat";
import {
	AuthoringScope,
	readScopeOptions,
} from "@/lib/agent/authoring/bindings";
import { parseQueryPredicate } from "@/lib/agent/authoring/queryExpressions";
import type { CaseStore, LookupTableSchemas } from "@/lib/case-store";
import { buildCaseTypeMap } from "@/lib/case-store";
import { readAliasLinkWitnesses } from "@/lib/case-store/aliasLinkWitness";
import {
	CaptureSubmissionRejectedError,
	SchemaNotSyncedError,
	SubmissionRejectedError,
} from "@/lib/case-store/errors";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import type { Database } from "@/lib/case-store/sql/database";
import {
	advancedFixture,
	choice,
	chosen,
	read,
	U,
	UNDER_TEST,
} from "@/lib/commcare/__tests__/advancedPlacementFixture";
import { arithmeticFixture } from "@/lib/commcare/__tests__/arithmeticFixture";
import {
	childCreate,
	OP,
	OPT,
	OWN,
	own,
	ownCaseLink,
	placementFixture,
} from "@/lib/commcare/__tests__/placementFixture";
import { planPlacements } from "@/lib/commcare/placement";
import { placementsToHold } from "@/lib/commcare/placementHolds";
import { serializeXml } from "@/lib/commcare/serializeXml";
import { buildXForm } from "@/lib/commcare/xform";
import { parseXml } from "@/lib/commcare/xmlParse";
import type { AppDatabase } from "@/lib/db/pg";
import { addCaseOperationMutations } from "@/lib/doc/caseOperationMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { parseFormExpressionForSlot } from "@/lib/doc/expressionText";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	blueprintDocSchema,
	type CaseOperation,
	type CaseOperationWrite,
	caseSelectionCardinality,
	type Expression,
	fieldSchema,
	reachableCaseTypes,
	type SaveToCasePlacement,
	type Uuid,
} from "@/lib/domain";
import {
	formCaseSelections,
	formEntryRecord,
} from "@/lib/domain/advancedEntryDatums";
import { appCaseRelationCatalog } from "@/lib/domain/appCaseRelations";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import { entryDatumCaseId } from "@/lib/domain/entryCaseIdentity";
import {
	entryDatumSupplies,
	loadedSearchModules,
} from "@/lib/domain/entryDatumSupplies";
import {
	ancestorPath,
	and,
	arith,
	type Choice,
	coalesce,
	concat,
	count,
	dateCoerce,
	dateLiteral,
	datetimeCoerce,
	datetimeLiteral,
	double,
	eq,
	formatDate,
	formExpressionFacts,
	formField,
	gt,
	ifExpr,
	isIn,
	literal,
	match,
	matchesPattern,
	matchNone,
	neq,
	now,
	or,
	prop,
	qualifiedLiteral,
	relationStep,
	switchCase,
	switchExpr,
	tableColumn,
	tableLookup,
	term,
	today,
} from "@/lib/domain/expression";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import { settledCopyOf } from "@/lib/domain/settled";
import { instantDatetimeValue } from "@/lib/domain/temporalValues";
import { applyLookupAuthoringBatchInTransaction } from "@/lib/lookup/authoringBatch";
import { readLookupFixtureDataInTransaction } from "@/lib/lookup/fixtureSnapshot";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import { assertAdmittedPreviewDoc } from "@/lib/preview/__tests__/fixtures/admittedDoc";
import {
	androidDevice,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { createInProcessXPathWorkerFactory } from "@/lib/preview/xpath/inProcessWorkerClient";
import { XPathRuntime } from "@/lib/preview/xpath/workerClient";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";
import { sharedVisitEntries } from "../../../../proof/targeted/documents/sharedVisitEntries";
import { validateCaptureSubmissionProjection } from "../captureSubmissionValidation";
import { caseDatabaseToFormPreloads } from "../caseDataBindingClient";
import {
	buildCaseOperationProgramFromDoc,
	buildCaseOperationProgramWithRuntime,
	buildSubmissionReceiptIdentity,
	readCaseData,
	readCases as readDeviceCaseList,
	submissionEnvelopeArgs,
} from "../caseDataBindingHelpers";
import { overlayCaseDatabasePatch } from "../caseDatabasePatch";
import { EngineController } from "../engineController";
import { buildEngineInput } from "../engineInput";
import { type EntrySessionInput, entrySessionData } from "../entrySessionData";
import { FormEngine } from "../formEngine";
import {
	type FormOpeningProjection,
	formNeedsOpeningEvidence,
	openingCaseData,
	restoreOpeningLookup,
} from "../formOpeningSnapshot";
import type { ResolvedPreviewIdentity } from "../identity";
import { openingCaseAssignments } from "../openingCaseAssignments";
import type { PreviewDevice } from "../previewDevice";
import {
	openingCarryScope,
	signFormOpening,
	verifyFormOpening,
} from "../signedFormOpening";
import {
	type CaseDatabaseSnapshot,
	caseDatabaseXPathInstance,
} from "../xpathInstances";
import {
	acceptanceDoc,
	conditionalCloseDoc,
	engineFor,
	operationRelevanceDoc,
	ordinaryAuthorityDoc,
	ordinaryAuthorityMutation,
} from "./fixtures/submissionProgram";

const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "program_acceptance_",
});

beforeEach(async () => {
	// Case rows are structurally tenant-bound to their authoritative app row.
	// Establish the real `(app, Project)` parent before materializing schemas
	// or data; bypassing it would exercise a state production cannot represent.
	await sql`
		INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES (
			${APP_ID},
			${ACTOR},
			${PROJECT},
			'Submission program acceptance',
			'submission program acceptance'
		)
	`.execute(dbHandle.db);
});

const APP_ID = "app-program-acceptance";
const PROJECT = "project-acceptance";
const ACTOR = "worker-1";
const SESSION_CASE = "50000000-0000-0000-0000-000000000001";
const SECOND_SESSION_CASE = "50000000-0000-0000-0000-000000000002";
const ENTRY_KEY = "11111111-1111-4111-8111-111111111111";

const IDENTITY: ResolvedPreviewIdentity = {
	actorUserId: ACTOR,
	ownerId: ACTOR,
	session: {
		context: { userid: ACTOR, username: "ada" },
		user: { role: "supervisor" },
		userPropertySlugs: {},
	},
	usercase: { role: "supervisor" },
};

function makeStore(checkAuthorizedSequence = false): CaseStore {
	return new PostgresCaseStore({
		projectId: PROJECT,
		actorUserId: ACTOR,
		ownerId: ACTOR,
		db: dbHandle.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
		...(checkAuthorizedSequence && {
			authorizeMutation: async () => ({ appMutationSeq: 0 }),
		}),
	});
}

const OP_ROOT = testUuid("60000000-0000-7000-8000-00000000a001");
const OP_REPEAT = testUuid("60000000-0000-7000-8000-00000000a002");

async function seedSessionCase(
	store: CaseStore,
	doc: BlueprintDoc,
	caseType = "patient",
	properties: Record<string, string> = {},
) {
	await store.applySchemaChange({
		appId: APP_ID,
		caseType,
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	await store.insert({
		appId: APP_ID,
		row: {
			case_id: SESSION_CASE,
			case_type: caseType,
			case_name: "Ada",
			external_id: "seed-external",
			status: "open",
			properties,
		},
	});
}

async function seedSecondSessionCase(store: CaseStore) {
	await store.insert({
		appId: APP_ID,
		row: {
			case_id: SECOND_SESSION_CASE,
			case_type: "patient",
			case_name: "Grace",
			external_id: "seed-external-2",
			status: "open",
			properties: {},
		},
	});
}

async function submit(
	doc: BlueprintDoc,
	engine: FormEngine,
	store: CaseStore,
	lookupTableSchemas?: LookupTableSchemas,
	viewerTimeZone?: string,
	opening?: FormOpeningProjection,
	entryKey = ENTRY_KEY,
) {
	const mutation = engine.computeSubmissionMutation({
		caseIds: [SESSION_CASE],
		entryKey,
	});
	return submitMutation(
		doc,
		store,
		mutation,
		lookupTableSchemas,
		viewerTimeZone,
		opening,
		engine.previewDevice,
	);
}

async function submitMutation(
	doc: BlueprintDoc,
	store: CaseStore,
	mutation: ReturnType<FormEngine["computeSubmissionMutation"]>,
	lookupTableSchemas?: LookupTableSchemas,
	viewerTimeZone?: string,
	opening?: FormOpeningProjection,
	device = webAppsDevice(),
	currentOwnerIds?: readonly string[],
) {
	const projection = validateCaptureSubmissionProjection(mutation);
	const buildProgram = mutation.operationAnswers?.workerHistory
		? buildCaseOperationProgramWithRuntime
		: buildCaseOperationProgramFromDoc;
	const built = await buildProgram({
		device,
		blueprint: doc,
		mutation,
		projection,
		identity: IDENTITY,
		viewerTimeZone,
		opening,
		currentOwnerIds,
	});
	expect(built.program?.ownCase?.caseType).toBe("patient");
	const withLookupSchemas =
		built.program === undefined || lookupTableSchemas === undefined
			? built
			: {
					...built,
					program: { ...built.program, lookupTableSchemas },
				};
	return store.applySubmission(
		submissionEnvelopeArgs(mutation, APP_ID, {
			...withLookupSchemas,
			submissionReceipt: {
				...buildSubmissionReceiptIdentity({
					appId: APP_ID,
					identity: IDENTITY,
					mutation,
					projection,
				}),
				expectedAppMutationSeq: 0,
				blueprintDigest: "0".repeat(64),
			},
		}),
	);
}

/** Run one entry through the Preview controller, which records the worker
 * history submission replays, and return the submission it prepares. */
async function recordWorkerSubmission(args: {
	readonly history?: "required" | "absent";
	readonly doc: BlueprintDoc;
	readonly form: Uuid;
	readonly entry: string;
	readonly device: PreviewDevice;
	readonly caseDatabase: CaseDatabaseSnapshot;
	readonly caseId: string;
	readonly boundCases?: EntrySessionInput["boundCases"];
	readonly entryChoices: EntrySessionInput["entryChoices"];
	readonly heldEntryValues: EntrySessionInput["heldEntryValues"];
	readonly answers?: Readonly<Record<string, string>>;
}) {
	const record = formEntryRecord(args.doc, args.form);
	const caseData =
		caseSelectionCardinality(record.menu ?? {}) === "single"
			? caseDatabaseToFormPreloads(
					args.caseDatabase,
					args.caseId,
					reachableCaseTypes(record.contentCaseType, args.doc.caseTypes ?? []),
				)
			: undefined;
	const docStore = createBlueprintDocStore();
	docStore.getState().load(args.doc);
	docStore.getState().startTracking();
	const controller = new EngineController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	try {
		controller.setDocStore(docStore);
		controller.setPreviewDevice(args.device);
		controller.setPreviewIdentity(IDENTITY);
		expect(
			await controller.activateFormAsync(
				args.form,
				caseData,
				args.caseDatabase,
				undefined,
				{
					appId: APP_ID,
					boundCases: args.boundCases ?? [],
					menuSelections: {},
					entryChoices: args.entryChoices,
					openedEntryKey: args.entry,
					heldEntryValues: args.heldEntryValues,
				},
			),
		).toBe(true);
		for (const [path, value] of Object.entries(args.answers ?? {}))
			expect(await controller.setValueAtAsync(path, value)).toBe(true);
		const checked = await controller.validateAllAsync();
		expect(checked.kind).toBe("valid");
		const submitted = await controller.computeSubmissionMutationAsync(
			{ caseIds: [args.caseId] },
			args.entry,
			checked,
		);
		if (!submitted) throw new Error("The worker could not submit the form.");
		if (args.history === "absent")
			expect(
				submitted.mutation.operationAnswers?.workerHistory,
			).toBeUndefined();
		else
			expect(submitted.mutation.operationAnswers?.workerHistory).toBeDefined();
		return submitted.mutation;
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
}

async function openPatientForm(
	doc: BlueprintDoc,
	formUuid: Uuid,
	store: CaseStore,
) {
	const snapshot = await store.readDeviceCaseDatabase({
		appId: APP_ID,
		restoreScope: { ownerIds: [ACTOR] },
	});
	const device = webAppsDevice();
	const audience = {
		app: APP_ID,
		project: PROJECT,
		actor: ACTOR,
		worker: ACTOR,
		session: "session",
		persona: null,
		device,
		module: doc.moduleOrder[0],
		form: formUuid,
		entry: ENTRY_KEY,
		run: ENTRY_KEY,
		revision: 0,
		blueprintDigest: "0".repeat(64),
	};
	const { selection } = formEntryRecord(doc, formUuid);
	const choice =
		selection?.source.kind === "choose" ? selection.uuid : undefined;
	const selected = { caseId: SESSION_CASE, caseName: "Ada" };
	const entry = entrySessionData(doc, formUuid, {
		appId: APP_ID,
		entryKey: ENTRY_KEY,
		caseDatabase: snapshot,
		session: IDENTITY.session,
		boundCases: selection ? [] : [selected],
		...(choice && {
			entryChoices: [{ selectionUuid: choice, ...selected }],
		}),
		menuSelections: {},
	});
	if (selection)
		expect(entry.reachedCaseIds.get(selection.uuid)).toBe(SESSION_CASE);
	const secret = "synthetic worker relationship opening key";
	const signed = await signFormOpening(secret, audience, {
		cases: openingCaseData(snapshot),
		lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
		choices: choice ? [{ selection: choice, caseId: SESSION_CASE }] : [],
		primaryCaseIds: [SESSION_CASE],
		datums: { ...entry.datumsByRef },
		resolvedEntries: { ...entry.resolvedEntryValues },
		sessionData: { ...entry.data },
		complete: true,
	});
	const input = buildEngineInput(doc, formUuid, null);
	if (!input) throw new Error("Expected the visit form");
	const engine = new FormEngine(
		input,
		"patient",
		undefined,
		IDENTITY,
		null,
		snapshot,
		{ device, sessionData: entry.data },
	);
	return { engine, opening: await verifyFormOpening(secret, audience, signed) };
}

async function loadCase(store: CaseStore, caseId: string) {
	const rows = await store.query({
		reading: SEARCH_READING,
		appId: APP_ID,
		caseType: "patient",
	});
	return rows.find((row) => row.case_id === caseId);
}

async function openSignedPatientForm(
	store: CaseStore,
	doc: BlueprintDoc,
	form: Uuid,
	lookup?: FormOpeningProjection["lookup"],
	{
		device = webAppsDevice(),
		viewerTimeZone,
		ownerIds = [ACTOR],
	}: {
		device?: PreviewDevice;
		viewerTimeZone?: string;
		ownerIds?: string[];
	} = {},
) {
	const snapshot = await store.readDeviceCaseDatabase({
		appId: APP_ID,
		restoreScope: { ownerIds },
	});
	const audience = {
		app: APP_ID,
		project: PROJECT,
		actor: ACTOR,
		worker: ACTOR,
		session: "session",
		persona: null,
		device,
		module: doc.moduleOrder[0],
		form,
		entry: ENTRY_KEY,
		run: ENTRY_KEY,
		revision: 0,
		blueprintDigest: "0".repeat(64),
	};
	const registration = doc.forms[form].type === "registration";
	const boundCases = registration
		? []
		: [{ caseId: SESSION_CASE, caseName: "Selected patient" }];
	const entry = entrySessionData(doc, form, {
		appId: APP_ID,
		entryKey: ENTRY_KEY,
		caseDatabase: snapshot,
		session: IDENTITY.session,
		boundCases,
		menuSelections: {},
	});
	const input = buildEngineInput(doc, form, null);
	if (!input) throw new Error("Expected the patient form");
	const createEngine = (tables?: FormOpeningProjection["lookup"]) =>
		new FormEngine(
			{
				...input,
				openingAssignments: openingCaseAssignments(
					doc,
					form,
					entry.reachedCaseIds,
					snapshot,
				),
			},
			"patient",
			undefined,
			IDENTITY,
			tables ? restoreOpeningLookup(tables) : null,
			snapshot,
			{
				device,
				viewerTimeZone,
				sessionData: entry.data,
				captureOpeningCaseIds: registration,
			},
		);
	// The signed opening includes the IDs a registration allocates on entry.
	const registrationEngine = registration ? createEngine(lookup) : undefined;
	const secret = "synthetic patient opening key";
	const signed = await signFormOpening(secret, audience, {
		cases: openingCaseData(snapshot),
		lookup: lookup ?? {
			projectRevision: "0",
			definitions: [],
			rowsByTable: {},
		},
		choices: [],
		primaryCaseIds: registration ? [] : [SESSION_CASE],
		reachedCaseIds: [...entry.reachedCaseIds],
		datums: { ...entry.datumsByRef },
		resolvedEntries: { ...entry.resolvedEntryValues },
		sessionData: { ...entry.data },
		caseCreateIds: registrationEngine?.initialCreateIds(),
		complete: true,
	});
	const opening = await verifyFormOpening(secret, audience, signed);
	const engine = registrationEngine ?? createEngine(lookup && opening.lookup);
	return { engine, opening, snapshot, boundCases };
}

describe("engine → builder → executor acceptance", () => {
	it.each([undefined, "no", "yes"])(
		"submits a signed case close that reads a bounded repeat (%s)",
		async (answer) => {
			const count = answer === undefined ? 0 : 1;
			const source = JSON.parse(
				readFileSync(
					`proof/hq-reads/worker-choice-journeys/bounded-repeat-reader-source-${count}.json`,
					"utf8",
				),
			) as LaneReadInput;
			const reading = await readForLane({ ...source, claims: "counts" });
			if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
			const original = editDoc(reading.doc, (draft) => {
				draft.appId = APP_ID;
			});
			const departure = Object.values(original.fields).find(
				(field) => field.id === "departed" && field.kind === "text",
			);
			if (!departure)
				throw new Error("The retained form needs a departure question.");
			const admitted = mutationCommitVerdict(
				original,
				[
					{
						kind: "updateField",
						uuid: departure.uuid,
						targetKind: "text",
						patch: { label: proseText("Did the member leave?") },
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
			const doc = admitted.nextDoc;
			const module = doc.moduleOrder[0];
			const form = doc.formOrder[module][1];
			const caseType = doc.modules[module].caseType;
			if (!caseType) throw new Error("The retained list needs a case type.");
			const store = makeStore(true);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType,
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			for (const [case_id, case_name] of [
				[SESSION_CASE, "Ada"],
				[SECOND_SESSION_CASE, "Grace"],
			]) {
				await store.insert({
					appId: APP_ID,
					row: {
						case_id,
						case_type: caseType,
						case_name,
						status: "open",
						properties: {},
					},
				});
			}
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const device = webAppsDevice();
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device,
				module,
				form,
				entry: ENTRY_KEY,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "bounded repeat opening";
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [SESSION_CASE],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			const input = buildEngineInput(doc, form, null);
			if (!input) throw new Error("Expected a case close form.");
			const engine = new FormEngine(
				input,
				caseType,
				undefined,
				IDENTITY,
				null,
				snapshot,
				{ device },
			);
			if (answer !== undefined)
				engine.setValue("/data/rounds[0]/departed", answer);
			const mutation = engine.computeSubmissionMutation({
				caseIds: [SESSION_CASE],
				entryKey: ENTRY_KEY,
			});
			expect(mutation.operationAnswers?.repeats[0]?.iterations).toHaveLength(
				answer === undefined ? 0 : 1,
			);
			const projection = validateCaptureSubmissionProjection(mutation);
			await store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...buildCaseOperationProgramFromDoc({
						device,
						blueprint: doc,
						mutation,
						projection,
						identity: IDENTITY,
						opening: await verifyFormOpening(secret, audience, signed),
					}),
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: audience.blueprintDigest,
					},
				}),
			);
			const cases = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType,
			});
			expect(cases.find((row) => row.case_id === SESSION_CASE)).toMatchObject({
				status: answer === "yes" ? "closed" : "open",
				case_name: "Ada",
			});
			expect(
				cases.find((row) => row.case_id === SECOND_SESSION_CASE),
			).toMatchObject({
				status: "open",
				case_name: "Grace",
			});
		},
	);

	it.each([
		{
			fixture: "",
			episodeSlot: "case_id_new_episode_1",
			contactSlot: "case_id_new_contact_2",
			contactType: "contact",
			index: "parent",
			shared: false,
		},
		{
			fixture: "-two-allocations",
			episodeSlot: "case_id_new_episode_2",
			contactSlot: "case_id_new_episode_1",
			contactType: "episode",
			index: "parent",
			shared: false,
		},
		{
			fixture: "-shared-allocation",
			episodeSlot: "case_id_new_episode_1",
			contactSlot: "case_id_new_episode_1",
			contactType: "episode",
			index: "child_ref",
			shared: true,
		},
		{
			fixture: "",
			episodeSlot: "case_id_new_episode_1",
			contactSlot: "case_id_new_contact_2",
			contactType: "contact",
			index: "parent",
			shared: false,
			blankCaseName: "  ",
		},
		{
			fixture: "",
			episodeSlot: "case_id_new_episode_1",
			contactSlot: "case_id_new_contact_2",
			contactType: "contact",
			index: "parent",
			shared: false,
			blankCaseName: "",
		},
		{
			fixture: "-external-id-required",
			episodeSlot: "case_id_new_episode_1",
			contactSlot: "case_id_new_contact_2",
			contactType: "contact",
			index: "parent",
			shared: false,
			externalId: true,
		},
	])(
		"uses the retained registration's allocated extension ID in signed Preview ($fixture, blank case name $blankCaseName)",
		async ({
			fixture,
			episodeSlot,
			contactSlot,
			contactType,
			index,
			shared,
			externalId,
			blankCaseName,
		}) => {
			const source = JSON.parse(
				readFileSync(
					`proof/hq-reads/worker-choice-journeys/legacy-extension-reader-source${fixture}.json`,
					"utf8",
				),
			) as LaneReadInput;
			const sourceApplication =
				blankCaseName !== undefined
					? (() => {
							if (
								source.source.body === undefined ||
								source.application.body === undefined
							)
								throw new Error(
									"Expected the saved HQ source and question summary.",
								);
							const application = JSON.parse(source.source.body) as {
								_attachments: Record<string, string>;
							};
							const [attachment] = Object.keys(application._attachments);
							const xml = parseXml(application._attachments[attachment]);
							const name = findOne(
								(node) =>
									node.name === "bind" &&
									node.attribs.nodeset === "/data/patient_name",
								xml.children,
							);
							if (!name) throw new Error("Expected the original HQ name bind.");
							const lengthCheck =
								"string-length(replace(., '^[\\x00-\\x20]+|[\\x00-\\x20]+$', '')) <= 255";
							expect(name.attribs.constraint).toContain(lengthCheck);
							// A builder kept the length check and added a different validation.
							name.attribs.constraint = `${lengthCheck} and . != 'blocked'`;
							if (blankCaseName === "") {
								delete name.attribs.required;
								delete name.attribs["vellum:requiredCondition"];
							}
							application._attachments[attachment] = serializeXml(xml);
							const summary = JSON.parse(source.application.body) as {
								modules: {
									forms: {
										questions: {
											value: string;
											required: boolean;
											constraint: string;
										}[];
									}[];
								}[];
							};
							const nameSummary = summary.modules[0].forms[0].questions.find(
								({ value }) => value === "/data/patient_name",
							);
							if (!nameSummary)
								throw new Error("Expected HQ’s visible name summary.");
							nameSummary.required = blankCaseName !== "";
							nameSummary.constraint = name.attribs.constraint;
							return {
								...source,
								source: { ...source.source, body: JSON.stringify(application) },
								application: {
									...source.application,
									body: JSON.stringify(summary),
								},
							};
						})()
					: source;
			const reading = await readForLane({
				...sourceApplication,
				claims: "counts",
			});
			if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
			const original = editDoc(reading.doc, (draft) => {
				draft.appId = APP_ID;
			});
			const question = Object.values(original.fields).find(
				(field) => field.id === "episode_name",
			);
			if (question?.kind !== "text")
				throw new Error("Expected the retained Episode name.");
			const edit = mutationCommitVerdict(
				original,
				[
					{
						kind: "updateField",
						uuid: question.uuid,
						targetKind: "text",
						patch: { label: proseText("Episode name reviewed in Nova") },
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
			const doc = edit.nextDoc;
			const module = doc.moduleOrder[0];
			const form = doc.formOrder[module][0];
			const catalog = buildCaseTypeMap(doc);
			const store = makeStore(true);
			for (const caseType of catalog.keys())
				await store.applySchemaChange({
					appId: APP_ID,
					caseType,
					caseTypeSchemas: catalog,
				});
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: SESSION_CASE,
					case_type: "patient",
					case_name: "Unrelated patient",
					status: "open",
					properties: {},
				},
			});
			const restore = () =>
				store.readDeviceCaseDatabase({
					appId: APP_ID,
					restoreScope: { ownerIds: [ACTOR] },
				});
			const snapshot = await restore();
			const device = webAppsDevice();
			const ready = entrySessionData(doc, form, {
				appId: APP_ID,
				entryKey: ENTRY_KEY,
				caseDatabase: snapshot,
				session: IDENTITY.session,
				boundCases: [],
				menuSelections: {},
			});
			const patientId = ready.data.case_id_new_patient_0;
			const episodeId = ready.data[episodeSlot];
			const contactId = ready.data[contactSlot];
			expect(new Set([patientId, episodeId, contactId]).size).toBe(
				shared ? 2 : 3,
			);
			expect([patientId, episodeId, contactId]).not.toContain(undefined);
			const input = buildEngineInput(doc, form, null);
			if (!input) throw new Error("Expected the retained registration.");
			const engine = new FormEngine(
				input,
				"patient",
				undefined,
				IDENTITY,
				null,
				snapshot,
				{ device, sessionData: ready.data, captureOpeningCaseIds: true },
			);
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device,
				module,
				form,
				entry: ENTRY_KEY,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "legacy extension registration opening";
			const opening = await signFormOpening(secret, audience, {
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [],
				datums: { ...ready.datumsByRef },
				resolvedEntries: { ...ready.resolvedEntryValues },
				sessionData: { ...ready.data },
				caseCreateIds: engine.initialCreateIds(),
				complete: true,
			});
			engine.setValue("/data/patient_name", blankCaseName ?? "New patient");
			engine.setValue("/data/contact_name", "Family contact");
			if (externalId) {
				expect(question.required).toMatchObject({ kind: "neq" });
				expect(engine.validateAll()).toBe(false);
				engine.setValue("/data/patient_name", "Skip");
				engine.setValue("/data/episode_name", "  ");
				expect(engine.validateAll()).toBe(false);
				engine.setValue("/data/patient_name", "New patient");
			}
			engine.setValue("/data/episode_name", "  First Visit  ");
			if (externalId || blankCaseName !== undefined)
				expect(engine.validateAll()).toBe(true);
			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const args = submissionEnvelopeArgs(mutation, APP_ID, {
				...buildCaseOperationProgramFromDoc({
					device,
					blueprint: doc,
					mutation,
					projection,
					identity: IDENTITY,
					opening: await verifyFormOpening(secret, audience, opening),
				}),
				submissionReceipt: {
					...buildSubmissionReceiptIdentity({
						appId: APP_ID,
						identity: IDENTITY,
						mutation,
						projection,
					}),
					expectedAppMutationSeq: 0,
					blueprintDigest: audience.blueprintDigest,
				},
			});
			await store.applySubmission(args);
			await store.applySubmission(args);
			const after = await restore();
			expect(after.rows).toHaveLength(shared ? 3 : 4);
			if (externalId)
				expect(
					after.rows.find((row) => row.case_id === patientId),
				).toMatchObject({
					external_id: "First Visit",
				});
			for (const [caseId, type, name] of [
				[
					patientId,
					"patient",
					blankCaseName === undefined ? "New patient" : "",
				],
				...(shared ? [] : [[episodeId, "episode", "First Visit"]]),
				[contactId, contactType, "Family contact"],
				[SESSION_CASE, "patient", "Unrelated patient"],
			])
				expect(after.rows.find((row) => row.case_id === caseId)).toMatchObject({
					case_type: type,
					case_name: name,
					owner_id: ACTOR,
					status: "open",
				});
			expect(after.indices).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						case_id: episodeId,
						ancestor_id: patientId,
						target_case_type: "patient",
						identifier: "parent",
						relationship: "extension",
					}),
					expect.objectContaining({
						case_id: contactId,
						ancestor_id: patientId,
						target_case_type: "patient",
						identifier: index,
						relationship: "child",
					}),
				]),
			);
		},
	);

	const modes = [
		"always",
		"edit",
		"case-name",
		"case-property",
		"close",
	] as const;
	it.each(modes)(
		"%s keeps the signed case facet's calendar day",
		async (mode) => {
			const closes = mode === "close";
			const rename = mode === "case-name";
			const property = mode === "case-property";
			const toggle = testUuid("datetime-external-id-toggle");
			const seen = testUuid("datetime-external-id-seen");
			const count = testUuid("datetime-mixed-member-count");
			const authored = buildDoc({
				caseTypes: [
					{
						name: "patient",
						properties: [
							{ name: "case_name", label: proseText("Name") },
							...(property
								? [
										{
											name: "members",
											label: proseText("Members"),
										},
									]
								: []),
						],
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
								name: closes ? "Finish visit" : "Follow up",
								type: closes ? "close" : "followup",
								fields: [
									f({ kind: "text", id: "toggle", uuid: toggle }),
									f({
										kind: "datetime",
										id: "seen",
										uuid: seen,
										relevant: eq(formField(toggle), literal("yes")),
									}),
								],
							},
							...(property
								? [
										{
											name: "Count members",
											type: "followup" as const,
											fields: [
												f({
													kind: "int",
													id: "number_of_members",
													uuid: count,
												}),
											],
										},
									]
								: []),
						],
					},
				],
			});
			const moduleUuid = authored.moduleOrder[0];
			const formUuid = authored.formOrder[moduleUuid][0];
			const doc = editDoc(authored, (doc) => {
				doc.appSettings.runsOnlyOn = "android";
				doc.forms[formUuid].caseOperations = [
					{
						uuid: OP_ROOT,
						id: "patient",
						action: "own",
						placement: {
							kind: "basic",
							slot: "own",
							...(!rename && !property && { externalIdCalendarDayField: seen }),
						},
						...(rename
							? {
									name: formatDate(
										dateCoerce(term(formField(seen))),
										"%Y-%m-%d",
									),
								}
							: {
									writes: [
										{
											property: property ? "members" : "external_id",
											value: dateCoerce(term(formField(seen))),
											...(mode === "edit" && { onlyIfChanged: true }),
										},
									],
								}),
					},
				];
				if (property) {
					const numberForm = doc.forms[doc.formOrder[moduleUuid][1]];
					numberForm.caseOperations = [
						{
							uuid: testUuid("mixed-member-count-write"),
							id: "patient",
							action: "own",
							writes: [{ property: "members", value: term(formField(count)) }],
						},
					];
				}
			});
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			await seedSecondSessionCase(store);
			const input = buildEngineInput(doc, formUuid, null);
			if (!input) throw new Error("Expected the ordinary follow-up form");
			const device = androidDevice();
			const answer = "2025-04-06T06:24:47.125Z";
			for (const [kind, externalId] of [
				["irrelevant", "seed-external"],
				["answered", "2025-04-05"],
				["same-day", mode === "edit" ? "concurrent-id" : "2025-04-05"],
				["retained-blank", ""],
				["untouched-picker", undefined],
			] as const) {
				if (closes && kind !== "answered") continue;
				const entryKey = testUuid(`external-id-${kind}`);
				const snapshot = await store.readDeviceCaseDatabase({
					appId: APP_ID,
					restoreScope: { ownerIds: [ACTOR] },
				});
				const audience = {
					app: APP_ID,
					project: PROJECT,
					actor: ACTOR,
					worker: ACTOR,
					session: "session",
					persona: null,
					device,
					module: moduleUuid,
					form: formUuid,
					entry: entryKey,
					run: ENTRY_KEY,
					revision: 0,
					blueprintDigest: "0".repeat(64),
				};
				const secret = "synthetic calendar day opening key";
				const signed = await signFormOpening(secret, audience, {
					cases: openingCaseData(snapshot),
					lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
					choices: [],
					primaryCaseIds: [SESSION_CASE],
					datums: {},
					resolvedEntries: {},
					sessionData: {},
					complete: true,
				});
				const engine = new FormEngine(
					input,
					"patient",
					undefined,
					IDENTITY,
					null,
					snapshot,
					{ device },
				);
				engine.setValue("/data/toggle", kind === "irrelevant" ? "no" : "yes");
				if (kind === "answered" || kind === "same-day")
					engine.setValue("/data/seen", answer);
				const zone = "America/Los_Angeles";
				let expectedExternalId: string | undefined = externalId;
				if (kind === "untouched-picker") {
					engine.enterScreen("/data/seen");
					const shown = engine.getState("/data/seen").androidPickerDatetime;
					if (shown === undefined)
						throw Error("The Android picker must show its clock");
					expect(engine.getState("/data/seen").value).toBe("");
					expect(engine.saveScreenAnswers()).toEqual(["/data/seen"]);
					expectedExternalId = instantDatetimeValue(
						Date.parse(shown),
						zone,
					).slice(0, 10);
				}
				expect(engine.getState("/data/seen").visible).toBe(
					kind !== "irrelevant",
				);
				expect(engine.validateAll()).toBe(true);
				const mutation = engine.computeSubmissionMutation({
					caseIds: [SESSION_CASE],
					entryKey,
				});
				const submitted = mutation.operationAnswers?.root.find(
					(entry) => entry.fieldUuid === seen,
				);
				expect(submitted).toBeDefined();
				expect(submitted?.absent === true).toBe(kind === "irrelevant");
				const projection = validateCaptureSubmissionProjection(mutation);
				const built = buildCaseOperationProgramFromDoc({
					device,
					blueprint: doc,
					mutation,
					projection,
					identity: IDENTITY,
					opening: await verifyFormOpening(secret, audience, signed),
					viewerTimeZone: zone,
				});
				if (kind === "same-day" && !rename && !property)
					await store.update({
						appId: APP_ID,
						caseId: SESSION_CASE,
						patch: { external_id: "concurrent-id" },
					});
				await store.applySubmission(
					submissionEnvelopeArgs(mutation, APP_ID, {
						...built,
						submissionReceipt: {
							...buildSubmissionReceiptIdentity({
								appId: APP_ID,
								identity: IDENTITY,
								mutation,
								projection,
							}),
							expectedAppMutationSeq: 0,
							blueprintDigest: audience.blueprintDigest,
						},
					}),
				);
				const row = await loadCase(store, SESSION_CASE);
				expect(row).toMatchObject({
					status: closes ? "closed" : "open",
					external_id:
						rename || property ? "seed-external" : expectedExternalId,
					case_name: rename
						? kind === "irrelevant"
							? "Ada"
							: expectedExternalId
						: "Ada",
				});
				if (property) {
					expect(row?.properties.members).toBe(
						kind === "irrelevant" ? undefined : expectedExternalId,
					);
				}
				expect(await loadCase(store, SECOND_SESSION_CASE)).toMatchObject({
					external_id: "seed-external-2",
					case_name: "Grace",
				});
			}
		},
	);

	describe("connections to a case created during the signed visit", () => {
		const form = testUuid("direct-link-visit");
		const note = testUuid("direct-link-note");
		const detail = testUuid("direct-link-detail");
		const answer = formField(note);
		const target = { kind: "op", opUuid: OP_ROOT } as const;
		const placement = (...path: string[]): SaveToCasePlacement => ({
			kind: "save-to-case",
			path: ["nova_operations", ...path],
		});

		async function submitVisit(
			operations: CaseOperation[],
			value: string,
			menu: "basic" | "advanced" = "basic",
		) {
			const doc = buildDoc(
				{
					appId: APP_ID,
					caseTypes: [
						{ name: "photo", properties: [] },
						...["patient", "pet", "member", "visit"].map((name) => ({
							name,
							properties: [{ name: "remark", label: "Remark" }],
						})),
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
									fields: [
										f({ kind: "text", id: "note", uuid: note }),
										f({
											kind: "text",
											id: "detail",
											uuid: detail,
											relevant: neq(answer, literal("join")),
										}),
									],
								},
							],
						},
					],
				},
				(draft) => {
					if (menu === "advanced")
						draft.modules[draft.moduleOrder[0]].heldKind = "advanced";
					draft.forms[form].caseOperations = operations;
				},
			);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const caseTypeSchemas = buildCaseTypeMap(doc);
			for (const caseType of caseTypeSchemas.keys())
				if (caseType !== "patient")
					await store.applySchemaChange({
						appId: APP_ID,
						caseType,
						caseTypeSchemas,
					});
			const { engine, opening } = await openPatientForm(doc, form, store);
			engine.setValue("/data/note", value);
			const saved = await submit(
				doc,
				engine,
				store,
				undefined,
				undefined,
				opening,
			);
			const created = saved.operations.find(
				(op) => op.operationUuid === OP_ROOT,
			);
			if (!created?.executed) throw new Error("Expected the new case.");
			const restored = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			return { created, saved, restored, doc };
		}

		async function checkCreatedCase(
			operations: CaseOperation[],
			value: string,
			expectedType: string,
			connections: readonly string[],
			properties: Record<string, string> = {},
		) {
			const { created, saved, restored } = await submitVisit(operations, value);
			for (const database of [saved.caseDatabasePatch, restored]) {
				const row = database?.rows.find(
					(one) => one.case_id === created.caseId,
				);
				expect(row?.case_type).toBe(expectedType);
				expect(row?.properties).toEqual(properties);
				expect(
					database?.indices
						.filter((link) => link.case_id === created.caseId)
						.sort((a, b) => a.identifier.localeCompare(b.identifier)),
				).toMatchObject(
					connections.map((identifier) => ({
						identifier,
						ancestor_id: SESSION_CASE,
						target_case_type: "patient",
					})),
				);
			}
			return saved.operations;
		}

		it.each([
			"new with link",
			"new literal on Advanced",
			"new answer on Advanced",
			"new answer on Basic",
			"saved",
			"no guard",
		] as const)(
			"links the selected case under the type its rename leaves behind (%s)",
			async (state) => {
				const advanced =
					state === "new literal on Advanced" ||
					state === "new answer on Advanced";
				const guarded =
					state !== "no guard" && state !== "new answer on Advanced";
				const savedRename = state === "saved" || state === "no guard";
				const linkOnRename = savedRename || state === "new with link";
				const session = { kind: "session" } as const;
				const rename = testUuid("connect-member");
				const links = [
					{
						identifier: "member",
						relationship: "child" as const,
						targetType: "member",
						target,
					},
				];
				const { created, saved, restored, doc } = await submitVisit(
					[
						{
							action: "create",
							uuid: OP_ROOT,
							id: "new_member",
							caseType: "member",
							placement: placement("new_member"),
							target: { kind: "new" },
							name: term(literal("New member")),
						},
						{
							action: "update",
							uuid: testUuid("reclassify"),
							id: "reclassify",
							caseType: "patient",
							target: session,
							retype: "pet",
							retypeCondition: eq(answer, literal("Pip")),
							placement: placement("reclassify"),
						},
						{
							action: "update",
							uuid: rename,
							id: "connect_member",
							caseType: "patient",
							target: session,
							rename:
								state === "new literal on Advanced"
									? term(literal("Pip"))
									: term(answer),
							...(savedRename && {
								placement: {
									...placement("connect_member"),
									...(!guarded && { noRenameGuard: true }),
								},
							}),
							...(linkOnRename && { links }),
						},
						{
							action: "update",
							uuid: testUuid("record-remark"),
							id: "record_remark",
							caseType: "patient",
							target: session,
							// This leaf keeps the link from adding an implicit type update.
							writes: [{ property: "remark", value: term(answer) }],
							...(!linkOnRename && { links }),
							placement: placement("record_remark"),
						},
					],
					"Pip",
					advanced ? "advanced" : "basic",
				);
				expect(
					planPlacements(doc, form).placements.get(rename)?.placement.kind,
				).toBe(
					state === "new answer on Advanced" ? "advanced" : "save-to-case",
				);
				const catalog = appCaseRelationCatalog(doc);
				expect(catalog.edges("patient", "member")).toHaveLength(1);
				expect(catalog.edges("pet", "member")).toHaveLength(guarded ? 0 : 1);
				for (const database of [saved.caseDatabasePatch, restored]) {
					expect(
						database?.rows.find((row) => row.case_id === SESSION_CASE),
					).toMatchObject({
						case_name: "Pip",
						case_type: guarded ? "patient" : "pet",
						properties: { remark: "Pip" },
					});
					expect(database?.indices).toContainEqual(
						expect.objectContaining({
							case_id: SESSION_CASE,
							identifier: "member",
							ancestor_id: created.caseId,
						}),
					);
				}
			},
		);

		it.each([
			"saved index only",
			"implicit type update",
			"earlier empty update",
			"property write",
			"absent answer",
			"session retype",
		] as const)(
			"keeps the guardian link when the conversion needs a skipped pet (%s)",
			async (change) => {
				const pet = testUuid("conditional-pet");
				const convert = testUuid("convert-member");
				const session = change === "session retype";
				const earlier = change === "earlier empty update";
				const indexOnly = session || earlier || change === "saved index only";
				const touch: CaseOperation = {
					uuid: testUuid("touch-visit"),
					id: "touch",
					action: "update",
					caseType: "visit",
					target,
					placement: placement("touch"),
				};
				const condition = neq(answer, literal("join"));
				const saved = await checkCreatedCase(
					[
						{
							action: "create",
							uuid: OP_ROOT,
							id: "new_member",
							caseType: "member",
							placement: placement("new_member"),
							target: { kind: "new" },
							name: term(answer),
						},
						session
							? {
									action: "update",
									uuid: pet,
									id: "pet",
									caseType: "patient",
									target: { kind: "session" },
									condition,
									retype: "pet",
									placement: placement("if_pet", "pet"),
								}
							: {
									action: "create",
									uuid: pet,
									id: "pet",
									caseType: "pet",
									target: { kind: "new" },
									name: term(answer),
									condition,
									placement: placement("pet"),
								},
						{
							action: "update",
							uuid: convert,
							id: "convert",
							caseType: "member",
							target,
							retype: "visit",
							links: [
								{
									identifier: "companion",
									relationship: "child",
									targetType: "pet",
									target: session
										? { kind: "session" }
										: { kind: "op", opUuid: pet },
								},
							],
						},
						...(earlier ? [touch] : []),
						{
							action: "update",
							uuid: testUuid("connect-guardian"),
							id: "connect",
							caseType: "visit",
							target,
							placement: {
								...placement("connect"),
								...(indexOnly && { noImplicitUpdate: true }),
							},
							...(change === "property write" && {
								writes: [{ property: "remark", value: term(answer) }],
							}),
							...(change === "absent answer" && {
								writes: [
									{
										property: "remark",
										value: term(formField(detail)),
										requiresPresentAnswer: true,
									},
								],
							}),
							links: [
								{
									identifier: "guardian",
									relationship: "child",
									targetType: "patient",
									target: { kind: "session" },
									...(session && { keepTargetId: true }),
								},
							],
						},
					],
					"join",
					earlier || change === "implicit type update" ? "visit" : "member",
					["guardian"],
					change === "property write" ? { remark: "join" } : {},
				);
				for (const id of [pet, convert])
					expect(saved.find((op) => op.operationUuid === id)?.executed).toBe(
						false,
					);
			},
		);

		it.each(["text", "type", "fixed type then text", "none"] as const)(
			"applies the saved check before a second connection to the same ID (%s)",
			async (guard) => {
				const connect = (id: "contact" | "alternate"): CaseOperation => {
					const checked = id === "contact";
					const both = checked && guard === "fixed type then text";
					const textGuard = both || (checked && guard === "text");
					const typeGuard = both || (checked && guard === "type");
					return {
						action: "update",
						uuid: testUuid(id),
						id,
						caseType: "photo",
						target,
						placement: {
							...placement(id),
							...(both && { fixedGuardTypes: { type: "patient" } }),
						},
						...(textGuard && { rename: term(answer) }),
						links: [
							{
								identifier: id,
								relationship: "child",
								targetType: "patient",
								target: { kind: "expression", expr: term(answer) },
								...(!typeGuard && { nativeIndex: "lookup" as const }),
							},
						],
					};
				};
				await checkCreatedCase(
					[
						{
							action: "create",
							uuid: OP_ROOT,
							id: "photo",
							caseType: "photo",
							target: { kind: "new" },
							name: term(answer),
							typeChoice: {
								condition: eq(answer, literal("picture")),
								otherwise: "patient",
							},
						},
						connect("contact"),
						connect("alternate"),
					],
					SESSION_CASE,
					guard === "none" ? "patient" : "photo",
					["alternate", "contact"],
				);
			},
		);
	});

	it("rejects a saved guard that would change a worker record's type", async () => {
		const { doc, formUuid } = acceptanceDoc(({ note }) => [
			{
				uuid: OP_ROOT,
				id: "assign_area",
				action: "update",
				caseType: "patient",
				target: { kind: "expression", expr: term(formField(note)) },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "assign_area"],
					keepTargetId: true,
				},
				writes: [{ property: "location_id", value: term(literal("north")) }],
			},
		]);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "commcare-user",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const workerId = "worker-record-for-guard";
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: workerId,
				case_type: "commcare-user",
				case_name: "Worker",
				status: "open",
				properties: { hq_user_id: ACTOR },
			},
		});
		const { engine, opening } = await openPatientForm(doc, formUuid, store);
		engine.setValue("/data/note", workerId);
		await expect(
			submit(doc, engine, store, undefined, undefined, opening),
		).rejects.toMatchObject({
			rejection: {
				kind: "target",
				operationUuid: OP_ROOT,
				slot: "target",
				reason: "managed-worker-record",
			},
		});
	});

	it("uses each saved index calculation on the signed cases and commits the other writes on a miss", async () => {
		const source = acceptanceDoc(({ note, extra }) => [
			{
				action: "update",
				uuid: OP_ROOT,
				id: "connections",
				caseType: "patient",
				target: { kind: "session" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "connections"],
				},
				writes: [{ property: "op_status", value: term(literal("checked")) }],
				links: [
					{
						identifier: "contact",
						relationship: "child",
						targetType: "patient",
						target: { kind: "expression", expr: term(formField(note)) },
						nativeIndex: "lookup",
					},
					{
						identifier: "clinic",
						relationship: "child",
						targetType: "clinic",
						target: { kind: "expression", expr: term(formField(note)) },
						nativeIndex: "lookup",
					},
					{
						identifier: "alternate",
						relationship: "child",
						targetType: "patient",
						target: { kind: "expression", expr: term(formField(extra)) },
						nativeIndex: "lookup",
					},
					{
						identifier: "direct",
						relationship: "child",
						targetType: "",
						target: { kind: "expression", expr: term(formField(note)) },
						keepTargetId: true,
					},
					{
						identifier: "labeled",
						relationship: "child",
						targetType: "clinic",
						target: { kind: "expression", expr: term(formField(note)) },
						nativeIndex: { lookupType: "patient" },
					},
					{
						identifier: "wrong",
						relationship: "child",
						targetType: "patient",
						target: { kind: "expression", expr: term(formField(note)) },
						nativeIndex: { lookupType: "clinic" },
					},
					{
						identifier: "unlabeled",
						relationship: "child",
						targetType: "",
						target: { kind: "expression", expr: term(formField(note)) },
						nativeIndex: { lookupType: "patient" },
					},
					{
						identifier: "former",
						relationship: "extension",
						targetType: "",
						target: null,
						nativeIndex: "empty",
					},
					{
						identifier: "prior",
						relationship: "child",
						targetType: "",
						target: null,
					},
				],
			},
			{
				action: "update",
				uuid: testUuid("copy-contact"),
				id: "copy_contact",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{
						property: "visit_note",
						value: term({
							kind: "form-node",
							node: {
								kind: "form-case-effect",
								operation: OP_ROOT,
								facet: { role: "link", name: "contact" },
							},
							spelling: "absolute",
						}),
					},
				],
			},
		]);
		const { formUuid } = source;
		const doc = editDoc(source.doc, (draft) => {
			draft.caseTypes = [
				...(source.doc.caseTypes ?? []),
				{ name: "clinic", properties: [] },
			];
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		await seedSecondSessionCase(store);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "clinic",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const db = dbHandle.db as unknown as Kysely<Database>;
		// A calculated case type can keep this spelling on the server.
		// Both the connection and a read of its calculated ID see the
		// type as restored on the device.
		await db
			.updateTable("cases")
			.set({ case_type: " patient " })
			.where("case_id", "=", SECOND_SESSION_CASE)
			.execute();
		const before = [
			"alternate",
			"clinic",
			"former",
			"prior",
			"untouched",
			"wrong",
		];
		await db
			.insertInto("case_indices")
			.values(
				before.map((identifier) => ({
					case_id: SESSION_CASE,
					ancestor_id: SECOND_SESSION_CASE,
					target_case_type: "patient",
					identifier,
					relationship: "child" as const,
					depth: 1,
				})),
			)
			.execute();
		const { engine, opening } = await openPatientForm(doc, formUuid, store);
		const late = "patient-added-while-form-open";
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: late,
				case_type: "patient",
				case_name: "Later",
				status: "open",
				properties: {},
			},
		});
		engine.setValue("/data/note", SECOND_SESSION_CASE);
		engine.setValue("/data/extra", late);
		const saved = await submit(
			doc,
			engine,
			store,
			undefined,
			undefined,
			opening,
		);
		const expected = [
			["contact", "patient"],
			["direct", ""],
			["labeled", "clinic"],
			["unlabeled", ""],
			["untouched", "patient"],
		].map(([identifier, target_case_type]) => ({
			identifier,
			ancestor_id: SECOND_SESSION_CASE,
			target_case_type,
		}));
		expect((await loadCase(store, SESSION_CASE))?.properties).toMatchObject({
			op_status: "checked",
			visit_note: SECOND_SESSION_CASE,
		});
		expect(
			await db
				.selectFrom("case_indices")
				.select(["identifier", "ancestor_id", "target_case_type"])
				.where("case_id", "=", SESSION_CASE)
				.orderBy("identifier")
				.execute(),
		).toEqual(expected);
		expect(
			saved.caseDatabasePatch?.indices
				.filter((link) => link.case_id === SESSION_CASE)
				.sort((a, b) => a.identifier.localeCompare(b.identifier)),
		).toMatchObject(expected);
	});

	it("a shared update saved without a lookup marker still removes a missed connection", async () => {
		const source = conditionalCloseDoc();
		const { formUuid, conditionFieldUuid } = source;
		const doc = editDoc(source.doc, (doc) => {
			doc.forms[formUuid].caseOperations = [
				{
					action: "own",
					uuid: OP_ROOT,
					id: "patient",
					links: [
						{
							identifier: "home",
							relationship: "child",
							targetType: "patient",
							target: {
								kind: "expression",
								expr: term(formField(conditionFieldUuid)),
							},
						},
					],
				},
			];
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		await seedSecondSessionCase(store);
		const db = dbHandle.db as unknown as Kysely<Database>;
		await db
			.insertInto("case_indices")
			.values({
				case_id: SESSION_CASE,
				ancestor_id: SECOND_SESSION_CASE,
				target_case_type: "patient",
				identifier: "home",
				relationship: "child",
				depth: 1,
			})
			.execute();
		const { engine, opening } = await openPatientForm(doc, formUuid, store);
		engine.setValue("/data/close_when", "done");
		await submit(doc, engine, store, undefined, undefined, opening);
		expect((await loadCase(store, SESSION_CASE))?.status).toBe("closed");
		expect(
			await db
				.selectFrom("case_indices")
				.select("identifier")
				.where("case_id", "=", SESSION_CASE)
				.execute(),
		).toEqual([]);
	});

	it("rejects a guarded lookup missing at opening beside a saved lookup", async () => {
		const { doc, formUuid } = acceptanceDoc(({ note, extra }) => [
			{
				action: "update",
				uuid: OP_ROOT,
				id: "connections",
				caseType: "patient",
				target: { kind: "session" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "connections"],
				},
				writes: [{ property: "op_status", value: term(literal("checked")) }],
				links: [
					{
						identifier: "other",
						relationship: "child",
						targetType: "patient",
						target: { kind: "expression", expr: term(formField(extra)) },
						nativeIndex: "lookup",
					},
					{
						identifier: "contact",
						relationship: "child",
						targetType: "patient",
						target: { kind: "expression", expr: term(formField(note)) },
					},
				],
			},
		]);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		const { engine, opening } = await openPatientForm(doc, formUuid, store);
		await seedSecondSessionCase(store);
		engine.setValue("/data/note", SECOND_SESSION_CASE);
		engine.setValue("/data/extra", "absent");
		await expect(
			submit(doc, engine, store, undefined, undefined, opening),
		).rejects.toMatchObject({
			rejection: {
				kind: "target",
				slot: "link:contact",
				reason: "not-found-or-out-of-scope",
			},
		});
		expect(
			(await loadCase(store, SESSION_CASE))?.properties.op_status,
		).toBeUndefined();
	});

	it.each([true, false])(
		"links a regular case to the worker record from its signed opening (%s)",
		async (workerAtOpening) => {
			const { doc, formUuid } = acceptanceDoc(({ note }) => [
				{
					action: "create",
					uuid: OP_ROOT,
					id: "record_visit",
					caseType: "patient",
					target: { kind: "new" },
					name: term(formField(note)),
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "record_visit"],
					},
					links: [
						{
							identifier: "worker_record",
							relationship: "child",
							targetType: "commcare-user",
							target: { kind: "worker-record" },
							keepTargetId: true,
						},
					],
				},
			]);
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "commcare-user",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			const workerCaseId = "present-worker-record";
			const addWorkerRecord = (caseId: string, worker: string) =>
				store.insert({
					appId: APP_ID,
					row: {
						case_id: caseId,
						case_type: "commcare-user",
						case_name: "Worker",
						status: "open",
						properties: { hq_user_id: worker },
					},
				});
			await addWorkerRecord("other-worker-record", "other-worker");
			if (workerAtOpening) await addWorkerRecord(workerCaseId, ACTOR);
			const { engine, opening } = await openPatientForm(doc, formUuid, store);
			if (!workerAtOpening) await addWorkerRecord(workerCaseId, ACTOR);
			engine.setValue("/data/note", "Clinic visit");
			const saved = await submit(
				doc,
				engine,
				store,
				undefined,
				undefined,
				opening,
			);
			const visit = saved.operations.find(
				(operation) => operation.operationUuid === OP_ROOT,
			)?.caseId;
			expect(visit).toBeTruthy();
			if (!visit) throw new Error("The visit was not created");
			expect((await loadCase(store, visit))?.case_name).toBe("Clinic visit");
			const db = dbHandle.db as unknown as Kysely<Database>;
			const links = await db
				.selectFrom("case_indices")
				.select(["identifier", "ancestor_id", "target_case_type"])
				.where("case_id", "=", visit)
				.execute();
			const expected = workerAtOpening
				? [
						{
							identifier: "worker_record",
							ancestor_id: workerCaseId,
							target_case_type: "commcare-user",
						},
					]
				: [];
			expect(links).toEqual(expected);
			expect(
				saved.caseDatabasePatch?.indices.filter(
					(link) => link.case_id === visit,
				),
			).toMatchObject(expected);
		},
	);

	it.each([false, true])(
		"keeps a generated opening day in a later Save to Case calculation (custom label %s)",
		async (labelled) => {
			const { doc: base, formUuid } = acceptanceDoc(() => [
				{
					action: "update",
					uuid: OP_ROOT,
					id: "record_day",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "record_day"],
					},
					writes: [
						{ property: "date_opened", value: today() },
						{
							property: "op_status",
							value: concat(
								term(literal("seen=")),
								savedUpdateLeaf("date_opened"),
							),
						},
					],
				},
			]);
			const doc = labelled
				? editDoc(base, (draft) => {
						draft.caseTypes?.[0].properties.push({
							name: "date_opened",
							label: proseText("Enrollment date"),
						});
					})
				: base;
			assertAdmittedPreviewDoc(doc);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
				undefined,
				{ viewerTimeZone: "UTC" },
			);
			const utcDay = () => new Date().toISOString().slice(0, 10);
			const before = utcDay();
			const result = await submit(
				doc,
				engine,
				store,
				undefined,
				"UTC",
				opening,
			);
			const saved = await loadCase(store, SESSION_CASE);
			const day = saved?.opened_on?.toISOString().slice(0, 10);
			expect([before, utcDay()]).toContain(day);
			// The second calculation reads the generated update leaf before
			// HQ receives the day as an instant at midnight.
			expect(saved?.properties.op_status).toBe(`seen=${day}`);
			const local = result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			);
			expect(local?.properties.op_status).toBe(`seen=${day}`);
			const xml = parseXml(
				buildXForm(doc, formUuid, {
					xmlns: "http://openrosa.org/formdesigner/opening-day",
					moduleCaseType: "patient",
				}),
			);
			const bind = findOne(
				(node) =>
					node.name === "bind" &&
					node.attribs.nodeset?.endsWith("/update/date_opened") === true,
				xml.children,
			);
			expect(bind?.attribs.calculate).toBe("today()");
		},
	);

	it.each([
		[
			"2024-02-29",
			"close",
			"2024-02-29T00:00:00.000Z",
			"2024-02-29T00:00:00.000Z",
			"text",
		],
		[
			"2024-02-29T00:10:15+05:30",
			"close",
			"2024-02-28T18:40:15.000Z",
			null,
			"text",
		],
		[
			"2024-02-29",
			"update",
			"2024-02-29T00:00:00.000Z",
			"2024-02-29T00:00:00.000Z",
			"text",
		],
		[
			"2024-02-29T00:10:15+05:30",
			"update",
			"2024-02-28T18:40:15.000Z",
			null,
			"text",
		],
		["002024", "close", "2024-01-01T00:00:00.000Z", null, "int"],
		["002024", "close", null, null, "text"],
		["42", "close", null, null, "int"],
		["", "close", null, null, "int"],
	] as const)(
		"keeps the server and local opened dates of a signed update (%s, %s, HQ %s, device %s, %s)",
		async (answer, action, serverDate, deviceDate, kind) => {
			const number = kind === "int";
			const savedLeaves = (field: Uuid): CaseOperationWrite[] =>
				(number
					? ["date_opened", "last_modified", "case_id", "status"]
					: ["date_opened"]
				).map((property) => ({
					property,
					reservedName: true,
					value: term(formField(field)),
				}));
			const {
				doc: base,
				formUuid,
				uuids,
			} = acceptanceDoc(({ note }) => [
				{
					action,
					uuid: OP_ROOT,
					id: "record_date",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "record_date"],
					},
					writes: [
						...savedLeaves(note),
						{ property: "op_status", value: term(literal("Reviewed")) },
					],
				},
			]);
			const doc = editDoc(base, (doc) => {
				if (!number) return;
				doc.fields[uuids.note] = fieldSchema.parse({
					...doc.fields[uuids.note],
					kind: "int",
				});
				// This block saves text to the same keys on another patient.
				doc.forms[formUuid].caseOperations?.push({
					uuid: OP_REPEAT,
					id: "other",
					action: "create",
					target: { kind: "new" },
					caseType: "patient",
					name: term(literal("Other patient")),
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "other"],
					},
					writes: savedLeaves(uuids.extra),
				});
			});
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			engine.setValue("/data/note", answer);
			if (number) engine.setValue("/data/extra", "2024-02-29");
			const submission = submit(
				doc,
				engine,
				store,
				undefined,
				"Asia/Kolkata",
				opening,
			);
			const db = dbHandle.db as unknown as Kysely<Database>;
			if (serverDate === null) {
				await expect(submission).rejects.toThrow("Date opened");
				expect(
					await db
						.selectFrom("cases")
						.select(["case_id", "status", "properties"])
						.where("app_id", "=", APP_ID)
						.execute(),
				).toEqual([{ case_id: SESSION_CASE, status: "open", properties: {} }]);
				return;
			}
			const result = await submission;
			const saved = await db
				.selectFrom("cases")
				.select(["opened_on", "status", "properties", "saved_case_properties"])
				.where("case_id", "=", SESSION_CASE)
				.executeTakeFirstOrThrow();
			expect(saved.opened_on?.toISOString()).toBe(serverDate);
			expect(saved.status).toBe(action === "close" ? "closed" : "open");
			expect(saved.properties).toEqual({ op_status: "Reviewed" });
			const local = result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			);
			expect(local?.opened_on?.toISOString() ?? null).toBe(deviceDate);
			expect(local?.deviceLocalOpenedOn).toBeUndefined();
			expect(local?.deviceInvalidOpenedOn).toBe(
				deviceDate === null ? true : undefined,
			);
			if (number) {
				expect(saved.saved_case_properties).toEqual({
					last_modified: "2024",
					status: "2024",
				});
				expect(local?.properties).toMatchObject({ case_id: "2024" });
				const other = result.caseDatabasePatch?.rows.find(
					(row) => row.case_name === "Other patient",
				);
				expect(other?.opened_on?.toISOString()).toBe(
					"2024-02-29T00:00:00.000Z",
				);
				expect(other?.saved_case_properties).toEqual({
					last_modified: "2024-02-29",
					status: "2024-02-29",
				});
			}
			if (action === "update") {
				const read = {
					appId: APP_ID,
					caseType: "patient",
					reading: CASEDB_READING,
					restoreScope: { ownerIds: [ACTOR] },
					deviceCasePatch: result.caseDatabasePatch,
				};
				const list = await readDeviceCaseList(store, {
					...read,
					tileGrouping: "flat",
					page: { offset: 0, limit: 10 },
				});
				const detail = await readCaseData(store, {
					...read,
					caseId: SESSION_CASE,
					ancestorDepth: 0,
				});
				if (deviceDate === null) {
					const refused = {
						kind: "data-refused",
						reason: { kind: "invalid-case-opened-date" },
					};
					expect(list).toEqual(refused);
					expect(detail).toEqual(refused);
				} else {
					expect(list).toMatchObject({
						kind: "rows",
						rows: [{ case_id: SESSION_CASE }],
					});
					expect(detail).toMatchObject({
						kind: "row",
						row: { case_id: SESSION_CASE },
					});
				}
				await expect(
					readDeviceCaseList(store, {
						...read,
						deviceCasePatch: undefined,
						tileGrouping: "flat",
						page: { offset: 0, limit: 10 },
					}),
				).resolves.toMatchObject({
					kind: "rows",
					rows: [{ case_id: SESSION_CASE, opened_on: new Date(serverDate) }],
				});
			}
		},
	);

	it.each([
		["Web Apps", "now"],
		["Android", "now"],
		["Web Apps", "automatic now"],
		["Android", "automatic now"],
		["Web Apps", "automatic copy"],
		["Android", "automatic copy"],
		["Web Apps", "today"],
		["Android", "today"],
		["Web Apps", "labelled today"],
		["Android", "labelled today"],
		["Web Apps", "mixed day"],
		["Android", "mixed day"],
		["Web Apps", "mixed text"],
		["Android", "mixed text"],
		["Web Apps", "conditional now"],
		["Android", "conditional now"],
		["Web Apps", "conditional day"],
		["Android", "conditional day"],
	] as const)(
		"submits an older unmarked opening day from a direct Hidden Value (%s, %s)",
		async (platform, source) => {
			const mixed = source === "mixed day" || source === "mixed text";
			const calendar =
				source === "today" || source === "labelled today" || mixed;
			const clock = !calendar && source !== "conditional day";
			const copy = source === "automatic copy";
			const conditional =
				copy || source === "conditional now" || source === "conditional day";
			const {
				doc: base,
				formUuid,
				uuids,
			} = acceptanceDoc(({ extra }) => [
				{
					action: "update",
					uuid: OP_ROOT,
					id: "record_date",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "record_date"],
					},
					writes: [
						{
							property: "date_opened",
							value:
								source === "conditional day"
									? dateCoerce(term(formField(extra)))
									: term(formField(extra)),
						},
						{
							property: "op_status",
							value: concat(
								term(literal("seen=")),
								savedUpdateLeaf("date_opened"),
							),
						},
					],
				},
			]);
			// Older saves could leave this direct assignment unmarked even
			// when the Hidden Value's bind preserved the clock.
			const doc = editDoc(base, (draft) => {
				if (source === "labelled today") {
					draft.caseTypes?.[0].properties.push({
						name: "date_opened",
						label: proseText("Enrollment date"),
					});
				}
				if (calendar && !mixed) {
					const value = term(formField(uuids.extra));
					const selected = ifExpr(
						eq(formField(uuids.note), literal("other")),
						today(),
						value,
					);
					const ops = draft.forms[formUuid].caseOperations;
					ops
						?.find((op) => op.uuid === OP_ROOT)
						?.writes?.push({
							property: "visit_note",
							value: source === "today" ? value : selected,
						});
					draft.caseTypes?.push({ name: "visit", properties: [] });
					ops?.push({
						action: "create",
						uuid: OP_REPEAT,
						id: "record_visit",
						caseType: "visit",
						name: term(literal("Visit")),
						target: { kind: "new" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "record_visit"],
						},
						writes: [{ property: "date_opened", value: selected }],
					});
				}
				const calculate = mixed
					? ifExpr(
							eq(formField(uuids.note), literal("text")),
							formatDate(today(), "%Y-%m-%d"),
							today(),
						)
					: conditional
						? ifExpr(
								eq(formField(uuids.note), literal("clock")),
								now(),
								today(),
							)
						: clock
							? now()
							: today();
				const relay = testUuid("clock-relay");
				if (copy) {
					const first = testUuid("clock-source");
					draft.fields[first] = {
						kind: "hidden",
						uuid: first,
						id: "source",
						answerType: "datetime",
						calculate,
					};
					draft.fields[relay] = {
						kind: "hidden",
						uuid: relay,
						id: "relay",
						answerType: "datetime",
						calculate: term(formField(first)),
					};
					draft.fieldParent[first] = formUuid;
					draft.fieldParent[relay] = formUuid;
					const order = draft.fieldOrder[formUuid];
					order.splice(order.indexOf(uuids.extra), 0, first, relay);
				}
				draft.fields[uuids.extra] = fieldSchema.parse({
					kind: "hidden",
					uuid: uuids.extra,
					id: "stamp",
					...((source === "now" ||
						source === "conditional now" ||
						source === "conditional day") && { answerType: "datetime" }),
					calculate: copy ? term(formField(relay)) : calculate,
				});
			});
			assertAdmittedPreviewDoc(doc);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			if (calendar && !mixed)
				await store.applySchemaChange({
					appId: APP_ID,
					caseType: "visit",
					caseTypeSchemas: buildCaseTypeMap(doc),
				});
			const device = platform === "Android" ? androidDevice() : webAppsDevice();
			const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
			const { opening, snapshot, boundCases } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
				undefined,
				{ device, viewerTimeZone: zone },
			);
			const instant = Date.parse("2025-04-05T23:24:47.125Z");
			const printed = instantDatetimeValue(instant, zone);
			const day = printed.slice(0, 10);
			const time = vi.spyOn(Date, "now").mockReturnValue(instant);
			let mutation: Awaited<ReturnType<typeof recordWorkerSubmission>>;
			try {
				mutation = await recordWorkerSubmission({
					history: mixed ? "required" : "absent",
					doc,
					form: formUuid,
					entry: ENTRY_KEY,
					device,
					caseDatabase: snapshot,
					caseId: SESSION_CASE,
					boundCases,
					entryChoices: [],
					heldEntryValues: opening.resolvedEntries,
					answers: conditional
						? { "/data/note": "clock" }
						: source === "mixed text"
							? { "/data/note": "text" }
							: undefined,
				});
			} finally {
				time.mockRestore();
			}
			const answer = mutation.operationAnswers?.root.find(
				(entry) => entry.fieldUuid === uuids.extra,
			);
			// The conditional took its now() branch. Its Hidden Value holds
			// the instant even when the update takes only its calendar day.
			// today() in the same date-and-time bind holds local midnight.
			// Its bare update must still save only the calendar day.
			const midnight = instantDatetimeValue(
				new Date(day + "T00:00:00").getTime(),
				zone,
			);
			expect(answer?.value).toBe(
				source === "mixed text" ? day : calendar ? midnight : printed,
			);
			const result = await submitMutation(
				doc,
				store,
				mutation,
				undefined,
				zone,
				opening,
				device,
			);
			// HQ accepts the full instant. Core needs a calendar day, so a
			// timestamp blocks the local read until the next restore.
			const received = clock ? new Date(instant) : new Date(day);
			const saved = await loadCase(store, SESSION_CASE);
			expect(saved?.opened_on).toEqual(received);
			const submitted = clock ? "2025-04-05T23:24:47.125000Z" : day;
			expect(saved?.properties.op_status).toBe(`seen=${submitted}`);
			if (calendar && !mixed) {
				expect(saved?.properties.visit_note).toBe(day);
				const created = result.caseDatabasePatch?.rows.find(
					(row) => row.case_type === "visit",
				);
				expect(created?.opened_on).toEqual(received);
				expect(created?.deviceInvalidOpenedOn).toBeUndefined();
			}
			const local = result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			);
			expect(local?.opened_on).toEqual(clock ? null : received);
			expect(local?.deviceInvalidOpenedOn).toBe(clock ? true : undefined);
			const read = {
				appId: APP_ID,
				caseType: "patient",
				reading: CASEDB_READING,
				restoreScope: { ownerIds: [ACTOR] },
				tileGrouping: "flat" as const,
				page: { offset: 0, limit: 10 },
			};
			const restored = {
				kind: "rows",
				rows: [{ case_id: SESSION_CASE, opened_on: received }],
			};
			await expect(
				readDeviceCaseList(store, {
					...read,
					deviceCasePatch: result.caseDatabasePatch,
				}),
			).resolves.toMatchObject(
				clock
					? {
							kind: "data-refused",
							reason: { kind: "invalid-case-opened-date" },
						}
					: restored,
			);
			await expect(readDeviceCaseList(store, read)).resolves.toMatchObject(
				restored,
			);
		},
	);

	it.each(["calendar", "copy"])(
		"selects restored calendar days or the original timestamp in a signed case update (%s)",
		async (answer) => {
			const prior = "2023-05-19T04:15:06.000000Z";
			const { doc: base, formUuid } = acceptanceDoc(({ note }) => {
				const select = (property: "date_opened" | "last_modified") =>
					ifExpr(
						eq(formField(note), literal("calendar")),
						term(prop("patient", property)),
						term(prop("patient", "prior_moment")),
					);
				return [
					{
						action: "update",
						uuid: OP_ROOT,
						id: "record_dates",
						caseType: "patient",
						target: { kind: "session" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "record_dates"],
						},
						writes: [
							{
								property: "status",
								reservedName: true,
								value: select("date_opened"),
							},
							{
								property: "last_modified",
								reservedName: true,
								value: select("last_modified"),
							},
						],
					},
				];
			});
			const doc = editDoc(base, (doc) => {
				doc.caseTypes?.[0].properties.push({
					name: "prior_moment",
					label: proseText("Prior moment"),
					data_type: "datetime",
				});
			});
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const store = makeStore(true);
			await seedSessionCase(store, doc, "patient", { prior_moment: prior });
			// A fresh restore supplies the UTC calendar dates. Both instants
			// would fall on the next day if viewed as clocks in Kolkata.
			const db = dbHandle.db as unknown as Kysely<Database>;
			await db
				.updateTable("cases")
				.set({
					opened_on: "2024-01-29T23:40:00Z",
					modified_on: "2024-02-29T23:40:00Z",
				})
				.where("app_id", "=", APP_ID)
				.where("project_id", "=", PROJECT)
				.where("case_id", "=", SESSION_CASE)
				.execute();
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			engine.setValue("/data/note", answer);
			const result = await submit(
				doc,
				engine,
				store,
				undefined,
				"Asia/Kolkata",
				opening,
			);
			const expected = {
				status: "open",
				saved_case_properties: {
					status: answer === "calendar" ? "2024-01-29" : prior,
					last_modified: answer === "calendar" ? "2024-02-29" : prior,
				},
			};
			expect(
				result.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				),
			).toMatchObject(expected);
			expect(await loadCase(store, SESSION_CASE)).toMatchObject(expected);
		},
	);

	it.each([
		["yes", "1"],
		["no", "0"],
	] as const)(
		"saves a Boolean Hidden Value and its copy on a signed visit (%s)",
		async (answer, text) => {
			const form = testUuid("visit-confirmation");
			const saved = (id: string, calculate: string) =>
				f({
					kind: "hidden",
					id,
					calculate,
					caseWrite: { caseType: "patient", property: id },
				});
			const doc = buildDoc({
				appId: APP_ID,
				caseTypes: [
					{
						name: "patient",
						properties: [
							{ name: "confirmed", label: "Confirmed" },
							{ name: "copied", label: "Copied" },
							{ name: "spelling", label: "Spelling" },
						],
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
								fields: [
									f({ kind: "text", id: "flag" }),
									saved("confirmed", "#form/flag = 'yes'"),
									saved("copied", "#form/confirmed"),
									saved("spelling", "if(#form/flag = 'yes', '1', '0')"),
								],
							},
						],
					},
				],
			});
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			// A Boolean supplies a digit without assigning a storage type
			// to an untyped property. Its transparent copy does the same.
			const catalog = buildCaseTypeMap(doc).get("patient")?.properties;
			expect(catalog).toMatchObject([
				{ name: "confirmed" },
				{ name: "copied" },
				{ name: "spelling", data_type: "text" },
			]);
			expect(catalog?.[0]).not.toHaveProperty("data_type");
			expect(catalog?.[1]).not.toHaveProperty("data_type");
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { opening, snapshot, boundCases } = await openSignedPatientForm(
				store,
				doc,
				form,
			);
			const mutation = await recordWorkerSubmission({
				doc,
				form,
				entry: ENTRY_KEY,
				device: webAppsDevice(),
				caseDatabase: snapshot,
				caseId: SESSION_CASE,
				boundCases,
				entryChoices: [],
				heldEntryValues: opening.resolvedEntries,
				answers: { "/data/flag": answer },
			});
			// All three answers reach submission with the same spelling.
			const answers = mutation.operationAnswers?.root ?? [];
			expect(
				Object.fromEntries(
					answers.map(({ fieldUuid, value, calculatedClass }) => [
						doc.fields[fieldUuid].id,
						{ value, calculatedClass },
					]),
				),
			).toMatchObject({
				confirmed: { value: text, calculatedClass: "boolean" },
				copied: { value: text, calculatedClass: "boolean" },
				spelling: { value: text, calculatedClass: "string" },
			});
			const result = await submitMutation(
				doc,
				store,
				mutation,
				undefined,
				undefined,
				opening,
			);
			const properties = { confirmed: text, copied: text, spelling: text };
			expect(
				result.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				)?.properties,
			).toEqual(properties);
			const savedCase = await loadCase(store, SESSION_CASE);
			expect(savedCase?.properties).toEqual(properties);
		},
	);

	function savedUpdateLeaf(name: string) {
		return term({
			kind: "form-node",
			spelling: "absolute",
			node: {
				kind: "form-case-effect",
				operation: OP_ROOT,
				facet: { role: "property", name },
			},
		});
	}

	it("reads a signed current() answer in a root Save to Case update", async () => {
		const formUuid = testUuid("current-visit");
		const quantity = term({ ...formField(U("quantity")), spelling: "current" });
		const base = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: "Name" },
						{ name: "visit_count", label: "Visit count", data_type: "int" },
						{ name: "seen_copy", label: "Submitted count", data_type: "text" },
					],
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
							uuid: formUuid,
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "int", id: "quantity", uuid: U("quantity") })],
						},
					],
				},
			],
		});
		const doc = editDoc(base, (doc) => {
			doc.forms[formUuid].caseOperations = [
				own(),
				{
					uuid: OP_ROOT,
					id: "save_visit",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "save_visit"],
					},
					writes: [
						{ property: "visit_count", value: quantity },
						{
							property: "seen_copy",
							value: concat(
								term(literal("quantity=")),
								quantity,
								term(literal("/saved=")),
								savedUpdateLeaf("visit_count"),
							),
						},
					],
				},
			];
		});
		assertAdmittedPreviewDoc(doc);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		const { engine, opening } = await openSignedPatientForm(
			store,
			doc,
			formUuid,
		);
		expect(engine.setValue("/data/quantity", "007")).toBe(true);
		expect(engine.validateAll()).toBe(true);
		const result = await submit(
			doc,
			engine,
			store,
			undefined,
			undefined,
			opening,
		);
		const expected = { visit_count: 7, seen_copy: "quantity=7/saved=7" };
		expect(
			result.caseDatabasePatch?.rows.find((row) => row.case_id === SESSION_CASE)
				?.properties,
		).toEqual(expected);
		expect((await loadCase(store, SESSION_CASE))?.properties).toEqual(expected);
	});

	it.each([
		["number", "3.0E9"],
		["string", "3000000000"],
	] as const)(
		"reads a selected Hidden Value in a marked status update (%s)",
		async (source, seen) => {
			const {
				doc: base,
				formUuid,
				uuids,
			} = acceptanceDoc(({ note, extra }) => [
				{
					action: "update",
					uuid: OP_ROOT,
					id: "record_status",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "record_status"],
					},
					writes: [
						{
							property: "status",
							reservedName: true,
							value: ifExpr(
								eq(formField(note), literal("other")),
								term(literal("fallback")),
								term(formField(extra)),
							),
						},
						{
							property: "op_status",
							value: {
								kind: "call",
								fn: "string",
								args: [savedUpdateLeaf("status")],
							},
						},
					],
				},
			]);
			const doc = editDoc(base, (doc) => {
				doc.fields[uuids.extra] = fieldSchema.parse({
					kind: "hidden",
					uuid: uuids.extra,
					id: "extra",
					calculate: ifExpr(
						eq(formField(uuids.note), literal("number")),
						term(literal(3_000_000_000)),
						term(literal("3000000000")),
					),
				});
			});
			assertAdmittedPreviewDoc(doc);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { opening, snapshot, boundCases } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			const mutation = await recordWorkerSubmission({
				doc,
				form: formUuid,
				entry: ENTRY_KEY,
				device: webAppsDevice(),
				caseDatabase: snapshot,
				caseId: SESSION_CASE,
				boundCases,
				entryChoices: [],
				heldEntryValues: opening.resolvedEntries,
				answers: { "/data/note": source },
			});
			expect(
				mutation.operationAnswers?.root.find(
					(entry) => entry.fieldUuid === uuids.extra,
				),
			).toMatchObject({
				value: "3000000000",
				calculatedClass: source,
				untypedAnswerClass: source,
			});
			const receipt = await submitMutation(
				doc,
				store,
				mutation,
				undefined,
				undefined,
				opening,
			);
			// Both answers submit the same digits. XPathPathExpr.unpackValue
			// turns LongData back into a Double for FunctionUtils.toString.
			const expected = {
				status: "open",
				saved_case_properties: { status: "3000000000" },
				properties: { op_status: seen },
			};
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				),
			).toMatchObject(expected);
			expect(await loadCase(store, SESSION_CASE)).toMatchObject(expected);
		},
	);

	it("reads the calendar day of today() and date() from marked case updates", async () => {
		const {
			doc: base,
			formUuid,
			uuids,
		} = acceptanceDoc(({ extra }) => [
			{
				action: "update",
				uuid: OP_ROOT,
				id: "record_days",
				caseType: "patient",
				target: { kind: "session" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "record_days"],
				},
				writes: [
					{
						property: "last_modified",
						reservedName: true,
						value: { kind: "today" },
					},
					{
						property: "status",
						reservedName: true,
						value: dateCoerce(term(datetimeLiteral("2024-02-29T00:10:15Z"))),
					},
					{
						property: "case_id",
						reservedName: true,
						value: term(formField(extra)),
					},
					{
						property: "op_status",
						value: concat(
							term(literal("seen=")),
							savedUpdateLeaf("last_modified"),
						),
					},
					{
						property: "visit_note",
						value: concat(
							savedUpdateLeaf("status"),
							term(literal("/")),
							savedUpdateLeaf("case_id"),
						),
					},
				],
			},
		]);
		const doc = editDoc(base, (doc) => {
			doc.fields[uuids.extra] = fieldSchema.parse({
				kind: "datetime",
				uuid: uuids.extra,
				id: "extra",
				label: proseText("Arrival"),
			});
			// This is an interactive Date and time question, available on Android.
			doc.appSettings.runsOnlyOn = "android";
		});
		assertAdmittedPreviewDoc(doc);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		const zone = "America/Los_Angeles";
		const { engine, opening } = await openSignedPatientForm(
			store,
			doc,
			formUuid,
			undefined,
			{ device: androidDevice(), viewerTimeZone: zone },
		);
		engine.setValue("/data/extra", "2024-03-07T00:10:15.000Z");
		const day = () => instantDatetimeValue(Date.now(), zone).slice(0, 10);
		const before = day();
		const receipt = await submit(doc, engine, store, undefined, zone, opening);
		const saved = await loadCase(store, SESSION_CASE);
		const today = saved?.saved_case_properties?.last_modified;
		expect([before, day()]).toContain(today);
		// DateData.uncast and FunctionUtils.toString both print the day.
		// Both UTC instants are still on the prior day in Los Angeles.
		const expected = {
			case_id: SESSION_CASE,
			status: "open",
			saved_case_properties: { last_modified: today, status: "2024-02-28" },
			properties: {
				op_status: `seen=${today}`,
				visit_note: "2024-02-28/2024-03-06",
			},
		};
		const local = receipt.caseDatabasePatch?.rows.find(
			(row) => row.case_id === SESSION_CASE,
		);
		expect(local).toMatchObject(expected);
		expect(local?.properties.case_id).toBe("2024-03-06");
		expect(saved).toMatchObject(expected);
	});

	it("keeps the supplied day and moves only the clock on a signed case preload", async () => {
		const prior = "2024-03-01T00:10:15.000000Z";
		const textCopy = testUuid("copy-preloaded-text");
		const {
			doc: base,
			formUuid,
			uuids,
		} = acceptanceDoc(({ extra }) => [
			{
				action: "update",
				uuid: OP_ROOT,
				id: "record_preload",
				caseType: "patient",
				target: { kind: "session" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "record_preload"],
				},
				writes: [
					{
						property: "status",
						reservedName: true,
						value: term(formField(extra)),
					},
					{
						property: "last_modified",
						reservedName: true,
						value: term({ ...formField(extra), spelling: "current" }),
					},
					{
						property: "case_id",
						reservedName: true,
						value: term(formField(textCopy)),
					},
					{
						property: "visit_note",
						value: concat(
							savedUpdateLeaf("last_modified"),
							term(literal("/")),
							savedUpdateLeaf("case_id"),
						),
					},
				],
			},
		]);
		const doc = editDoc(base, (doc) => {
			doc.caseTypes?.[0].properties.push({
				name: "prior_moment",
				label: proseText("Prior moment"),
				data_type: "datetime",
			});
			// The same case property seeds a clock and text through separate
			// ready actions. Neither Hidden Value has a default or calculation.
			const form = doc.forms[formUuid];
			form.heldBasicOpening = true;
			form.heldOpeningOrder = true;
			form.openingAssignments = [];
			for (const id of ["extra", "note"] as const) {
				doc.fields[uuids[id]] = fieldSchema.parse({
					kind: "hidden",
					uuid: uuids[id],
					id,
					answerType: id === "extra" ? "datetime" : "text",
				});
				form.openingAssignments.push({
					uuid: testUuid(`prior-moment-${id}`),
					source: { kind: "own" },
					field: uuids[id],
					property: "prior_moment",
				});
			}
			// The calculated copy makes submission replay the worker's form
			// from the signed opening, including both ready actions.
			addFixtureField(doc, formUuid, {
				uuid: textCopy,
				id: "text_copy",
				kind: "hidden",
				calculate: term(formField(uuids.note)),
			});
		});
		assertAdmittedPreviewDoc(doc);
		const store = makeStore(true);
		await seedSessionCase(store, doc, "patient", { prior_moment: prior });
		const zone = "America/Los_Angeles";
		const originalZone = process.env.TZ;
		try {
			process.env.TZ = "UTC";
			const { engine, opening, snapshot, boundCases } =
				await openSignedPatientForm(store, doc, formUuid, undefined, {
					viewerTimeZone: zone,
				});
			// The instant would be February 29 in Los Angeles. A raw HQ
			// preload keeps March 1 and takes only 16:10 from that instant.
			const clock = "2024-03-01T16:10:15.000-08:00";
			expect(engine.getState("/data/extra").value).toBe(clock);
			expect(engine.getState("/data/note").value).toBe(prior);
			process.env.TZ = zone;
			const mutation = await recordWorkerSubmission({
				doc,
				form: formUuid,
				entry: ENTRY_KEY,
				device: webAppsDevice(),
				caseDatabase: snapshot,
				caseId: SESSION_CASE,
				boundCases,
				entryChoices: [],
				heldEntryValues: opening.resolvedEntries,
			});
			expect(
				mutation.operationAnswers?.root.find(
					(answer) => answer.fieldUuid === uuids.extra,
				)?.value,
			).toBe(clock);
			process.env.TZ = "UTC";
			const receipt = await submitMutation(
				doc,
				store,
				mutation,
				undefined,
				zone,
				opening,
			);
			const expected = {
				status: "open",
				saved_case_properties: {
					status: "2024-03-01",
					last_modified: "2024-03-01",
				},
				properties: { visit_note: `2024-03-01/${prior}` },
			};
			const local = receipt.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			);
			expect(local).toMatchObject(expected);
			expect(local?.properties.case_id).toBe(prior);
			expect(await loadCase(store, SESSION_CASE)).toMatchObject(expected);
		} finally {
			if (originalZone === undefined) delete process.env.TZ;
			else process.env.TZ = originalZone;
		}
	});

	it("reads the generated datetime leaf in its typed and marked wire spellings", async () => {
		const instant = "2024-02-29T00:10:15+05:30";
		const normalized = "2024-02-28T18:40:15.000000Z";
		const seen = (name: string) =>
			concat(term(literal("seen=")), savedUpdateLeaf(name));
		const { doc: base, formUuid } = acceptanceDoc(({ note }) => [
			{
				action: "update",
				uuid: OP_ROOT,
				id: "record_visit",
				caseType: "patient",
				target: { kind: "session" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "record_visit"],
				},
				writes: [
					{ property: "visit_at", value: term(datetimeLiteral(instant)) },
					{
						property: "review_at",
						value: ifExpr(
							eq(formField(note), literal("same")),
							term(datetimeLiteral(instant)),
							term(datetimeLiteral("2024-03-02T12:00:00Z")),
						),
					},
					{
						property: "last_modified",
						reservedName: true,
						value: term(datetimeLiteral(instant)),
					},
					{ property: "visit_note", value: seen("visit_at") },
					{ property: "review_note", value: seen("review_at") },
					{ property: "op_status", value: seen("last_modified") },
				],
			},
		]);
		const doc = editDoc(base, (doc) => {
			doc.caseTypes?.[0].properties.push(
				{
					name: "visit_at",
					label: proseText("Visit date"),
					data_type: "datetime",
				},
				{
					name: "review_at",
					label: proseText("Review date"),
					data_type: "datetime",
				},
				{
					name: "review_note",
					label: proseText("Review note"),
					data_type: "text",
				},
			);
		});
		assertAdmittedPreviewDoc(doc);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		const { engine, opening } = await openSignedPatientForm(
			store,
			doc,
			formUuid,
		);
		engine.setValue("/data/note", "same");
		const result = await submit(doc, engine, store, undefined, "UTC", opening);
		// The later calculations read the submitted spelling of each
		// leaf, before HQ normalizes the raw metadata value on receipt.
		const properties = {
			visit_at: normalized,
			review_at: normalized,
			visit_note: `seen=${normalized}`,
			review_note: `seen=${normalized}`,
			op_status: `seen=${instant}`,
		};
		expect(
			result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			),
		).toMatchObject({
			properties,
			saved_case_properties: { last_modified: instant },
		});
		expect(await loadCase(store, SESSION_CASE)).toMatchObject({
			properties,
			saved_case_properties: { last_modified: normalized },
		});
	});

	it.each([0, 1] as const)(
		"saves a mixed datetime answer from a bounded repeat with %i rows",
		async (count) => {
			const {
				doc: base,
				formUuid,
				uuids,
			} = acceptanceDoc(({ visitNote }) => [
				{
					action: "update",
					uuid: OP_ROOT,
					id: "visit",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "visit"],
					},
					// The root update has no presence guard. An empty path
					// submits a blank leaf and clears the previous value.
					writes: [
						{
							property: "visit_note",
							value: term(formField(visitNote)),
							untypedAnswer: true,
						},
						{
							property: "op_status",
							value: concat(
								term(literal("seen=")),
								savedUpdateLeaf("visit_note"),
							),
						},
					],
				},
			]);
			const doc = editDoc(base, (doc) => {
				doc.fields[uuids.visits] = fieldSchema.parse({
					...doc.fields[uuids.visits],
					repeat_mode: "count_bound",
					repeat_count: term(literal(count)),
				});
				doc.fields[uuids.visitNote] = fieldSchema.parse({
					kind: "hidden",
					uuid: uuids.visitNote,
					id: "recorded_at",
					answerType: "datetime",
					calculate: ifExpr(
						eq(formField(uuids.note), literal("clock")),
						{ kind: "now" },
						term(formField(uuids.note)),
					),
				});
			});
			assertAdmittedPreviewDoc(doc);
			const store = makeStore(true);
			await seedSessionCase(store, doc, "patient", { visit_note: "prior" });
			const { opening, snapshot, boundCases } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			const text = "2025-04-06T04:54:47.125+05:30";
			const mutation = await recordWorkerSubmission({
				doc,
				form: formUuid,
				entry: ENTRY_KEY,
				device: webAppsDevice(),
				caseDatabase: snapshot,
				caseId: SESSION_CASE,
				boundCases,
				entryChoices: [],
				heldEntryValues: opening.resolvedEntries,
				answers: { "/data/note": text },
			});
			const rows = mutation.operationAnswers?.repeats[0]?.iterations;
			expect(rows).toHaveLength(count);
			if (count)
				expect(rows?.[0]).toContainEqual(
					expect.objectContaining({
						fieldUuid: uuids.visitNote,
						untypedAnswerClass: "string",
						value: text,
					}),
				);
			const receipt = await submitMutation(
				doc,
				store,
				mutation,
				undefined,
				Intl.DateTimeFormat().resolvedOptions().timeZone,
				opening,
			);
			const local = count ? text : "";
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				)?.properties,
			).toMatchObject({ visit_note: local, op_status: `seen=${local}` });
			expect((await loadCase(store, SESSION_CASE))?.properties).toMatchObject({
				visit_note: count ? "2025-04-05T23:24:47.125000Z" : "",
				op_status: `seen=${local}`,
			});
		},
	);

	it.each(["clock", "same text", "offset text"] as const)(
		"replays a signed mixed clock or literal in an ordinary Save to Case update (%s)",
		async (branch) => {
			// Only visit_mark reads the Hidden Value. A second metadata
			// writer would ask for replay independently of this update.
			const {
				doc: base,
				formUuid,
				uuids,
			} = acceptanceDoc(({ extra }) => [
				{
					action: "update",
					uuid: OP_ROOT,
					id: "visit",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "visit"],
					},
					writes: [
						{
							property: "visit_mark",
							value: term(formField(extra)),
							untypedAnswer: true,
						},
						{
							property: "seen_copy",
							value: concat(
								term(literal("seen=")),
								savedUpdateLeaf("visit_mark"),
							),
						},
					],
				},
			]);
			const doc = editDoc(base, (doc) => {
				doc.caseTypes?.[0].properties.push(
					{ name: "visit_mark", label: proseText("Visit mark") },
					{
						name: "seen_copy",
						label: proseText("Submitted value"),
						data_type: "text",
					},
				);
				doc.fields[uuids.extra] = fieldSchema.parse({
					kind: "hidden",
					uuid: uuids.extra,
					id: "recorded_at",
					answerType: "datetime",
					calculate: ifExpr(
						eq(formField(uuids.note), literal("clock")),
						{ kind: "now" },
						term(formField(uuids.note)),
					),
				});
			});
			assertAdmittedPreviewDoc(doc);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { opening, snapshot, boundCases } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			const device = webAppsDevice();
			const viewerTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
			const offset = "2025-04-06T04:54:47.125+05:30";
			const instant = Date.parse(offset);
			const printed = instantDatetimeValue(instant, viewerTimeZone);
			const clock = branch === "clock";
			const text = branch === "offset text" ? offset : printed;
			const now = vi.spyOn(Date, "now").mockReturnValue(instant);
			let mutation: Awaited<ReturnType<typeof recordWorkerSubmission>>;
			try {
				mutation = await recordWorkerSubmission({
					doc,
					form: formUuid,
					entry: ENTRY_KEY,
					device,
					caseDatabase: snapshot,
					caseId: SESSION_CASE,
					boundCases,
					entryChoices: [],
					heldEntryValues: opening.resolvedEntries,
					answers: { "/data/note": clock ? "clock" : text },
				});
			} finally {
				now.mockRestore();
			}
			const answers = mutation.operationAnswers;
			const stamp = answers?.root.find(
				(entry) => entry.fieldUuid === uuids.extra,
			);
			if (!answers?.workerHistory || !stamp)
				throw new Error("The saved clock answer needs the worker's history.");
			// The clock and the matching literal print identically. The
			// replay must prove their classes even with identical text.
			expect(stamp).toMatchObject({
				value: text,
				untypedAnswerClass: clock ? "date" : "string",
			});
			const forged = {
				...mutation,
				operationAnswers: {
					...answers,
					root: answers.root.map((entry) =>
						entry === stamp
							? {
									...entry,
									untypedAnswerClass: clock
										? ("string" as const)
										: ("date" as const),
								}
							: entry,
					),
				},
			};
			await expect(
				buildCaseOperationProgramWithRuntime({
					device,
					blueprint: doc,
					identity: IDENTITY,
					opening,
					viewerTimeZone,
					mutation: forged,
					projection: validateCaptureSubmissionProjection(forged),
				}),
			).rejects.toBeInstanceOf(CaptureSubmissionRejectedError);
			const result = await submitMutation(
				doc,
				store,
				mutation,
				undefined,
				viewerTimeZone,
				opening,
			);
			const local = clock ? printed.slice(0, 10) : text;
			const seen = `seen=${local}`;
			expect(
				result.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				)?.properties,
			).toMatchObject({ visit_mark: local, seen_copy: seen });
			expect((await loadCase(store, SESSION_CASE))?.properties).toMatchObject({
				visit_mark: clock ? local : "2025-04-05T23:24:47.125000Z",
				seen_copy: seen,
			});
		},
	);

	it.each([
		["direct", "clock"],
		["direct", "2024-02-29T00:10:15+05:30"],
		["branches", "clock"],
		["branches", "2024-02-29T00:10:15+05:30"],
		["branches", "other"],
	] as const)(
		"keeps quoted timestamps and replays the answer class of a marked value (%s, %s)",
		async (shape, answer) => {
			const instant = "2024-02-29T00:10:15+05:30";
			const received = "2024-02-28T18:40:15.000000Z";
			const prior = "2023-05-19T04:15:06.000000Z";
			const branches = shape === "branches";
			const {
				doc: base,
				formUuid,
				uuids,
			} = acceptanceDoc(({ note, extra }) => [
				{
					action: "update",
					uuid: OP_ROOT,
					id: "record_stamp",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "record_stamp"],
					},
					writes: [
						{
							property: "case_id",
							reservedName: true,
							value: term(datetimeLiteral(instant)),
						},
						{
							property: "status",
							reservedName: true,
							value: branches
								? ifExpr(
										eq(formField(note), literal("other")),
										term(prop("patient", "prior_moment")),
										term(formField(extra)),
									)
								: ifExpr(
										eq(formField(note), literal("clock")),
										term(datetimeLiteral(instant)),
										term(prop("patient", "prior_moment")),
									),
						},
						{
							property: "last_modified",
							reservedName: true,
							value: branches
								? ifExpr(
										eq(formField(note), literal("other")),
										term(literal("fallback")),
										term(formField(extra)),
									)
								: term(formField(extra)),
						},
						{
							property: "seen_copy",
							value: concat(
								term(literal("seen=")),
								savedUpdateLeaf("last_modified"),
							),
						},
					],
				},
			]);
			const doc = editDoc(base, (doc) => {
				doc.caseTypes?.[0].properties.push({
					name: "prior_moment",
					label: proseText("Prior moment"),
					data_type: "datetime",
				});
				doc.caseTypes?.[0].properties.push({
					name: "seen_copy",
					label: proseText("Submitted value"),
					data_type: "text",
				});
				doc.fields[uuids.extra] = fieldSchema.parse({
					kind: "hidden",
					uuid: uuids.extra,
					id: "extra",
					answerType: "datetime",
					calculate: ifExpr(
						eq(formField(uuids.note), literal("clock")),
						{ kind: "now" },
						term(formField(uuids.note)),
					),
				});
			});
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const store = makeStore(true);
			await seedSessionCase(store, doc, "patient", { prior_moment: prior });
			const { opening, snapshot, boundCases } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			const device = webAppsDevice();
			const mutation = await recordWorkerSubmission({
				doc,
				form: formUuid,
				entry: ENTRY_KEY,
				device,
				caseDatabase: snapshot,
				caseId: SESSION_CASE,
				boundCases,
				entryChoices: [],
				heldEntryValues: opening.resolvedEntries,
				answers: { "/data/note": answer },
			});
			const answers = mutation.operationAnswers;
			const stamp = answers?.root.find(
				(entry) => entry.fieldUuid === uuids.extra,
			);
			if (!answers || !stamp || typeof stamp.value !== "string")
				throw new Error("The visit did not supply the Hidden Value.");
			const clock = answer === "clock";
			expect(stamp.untypedAnswerClass).toBe(clock ? "date" : "string");
			if (clock) expect(stamp.value).toContain("T");
			else expect(stamp.value).toBe(answer);
			const options = {
				device,
				blueprint: doc,
				identity: IDENTITY,
				opening,
				viewerTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			};
			const forged = {
				...mutation,
				operationAnswers: {
					...answers,
					root: answers.root.map((entry) =>
						entry !== stamp
							? entry
							: {
									...entry,
									untypedAnswerClass: clock
										? ("string" as const)
										: ("date" as const),
								},
					),
				},
			};
			await expect(
				buildCaseOperationProgramWithRuntime({
					...options,
					mutation: forged,
					projection: validateCaptureSubmissionProjection(forged),
				}),
			).rejects.toMatchObject({ name: "CaptureSubmissionRejectedError" });
			const result = await submitMutation(
				doc,
				store,
				mutation,
				undefined,
				options.viewerTimeZone,
				opening,
			);
			const day = stamp.value.slice(0, 10);
			const localStamp = clock ? day : instant;
			const serverStamp = clock ? day : received;
			const other = answer === "other";
			// The next bind reads the submitted leaf, before HQ normalizes
			// a timestamp or Core replaces the built-in modification date.
			const seen = `seen=${other ? "fallback" : localStamp}`;
			const [localStatus, serverStatus] =
				other || (!branches && !clock)
					? [prior, prior]
					: branches
						? [localStamp, serverStamp]
						: [instant, received];
			expect(
				result.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				),
			).toMatchObject({
				status: "open",
				properties: { case_id: instant, seen_copy: seen },
				saved_case_properties: {
					status: localStatus,
					last_modified: other ? "fallback" : localStamp,
				},
			});
			expect(await loadCase(store, SESSION_CASE)).toMatchObject({
				case_id: SESSION_CASE,
				status: "open",
				properties: { seen_copy: seen },
				saved_case_properties: {
					status: serverStatus,
					last_modified: other ? "fallback" : serverStamp,
				},
			});
		},
	);

	it.each([
		// Answer, quantity, switch, = '1', != '1', in ('1','2'), selected('1'), = '1 2', quantity branch.
		["", "", "C", "no", "yes", "no", "no", "no", "B"],
		["1", "1", "A", "yes", "no", "yes", "yes", "no", "A"],
		["2", "2", "B", "no", "yes", "yes", "no", "no", "C"],
		["1 2", "3", "C", "no", "yes", "no", "yes", "yes", "D"],
		["2 1", "0", "C", "no", "yes", "no", "yes", "no", "D"],
		["01", "", "C", "no", "yes", "no", "no", "no", "B"],
	] as const)(
		"saves signed multi-select comparisons for %j and integer %j",
		async (answer, quantity, branch, equal, different, member, hasOne, pair, amount) => {
			const formUuid = testUuid("comparison-form");
			const choices = read("choices");
			const one: Choice = {
				kind: "choice",
				field: U("choices"),
				options: [OPT("1")],
			};
			const two: Choice = { ...one, options: [OPT("2")] };
			const text = (value: string) => term(literal(value));
			const flag = (condition: Expression) =>
				ifExpr(condition, text("yes"), text("no"));
			// The first branch gives this result Text type. The other holds
			// all choices in answer order, even beside a numeric literal.
			const mixed = ifExpr(
				eq(read("quantity"), literal(0)),
				text("none"),
				choices,
			);
			// The signed program resolves the choice UUIDs from the committed
			// form. Each switch case is an equality in the emitted if chain.
			const values = {
				branch: switchExpr(
					choices,
					[switchCase(one, text("A")), switchCase(two, text("B"))],
					text("C"),
				),
				equals_one: flag(eq(choices, one)),
				reversed: flag(eq(one, choices)),
				different: flag(neq(choices, one)),
				member: flag(isIn(choices, one, two)),
				has_one: flag({
					kind: "multi-select-contains",
					property: choices,
					values: [one],
					quantifier: "any",
				}),
				ordered_pair: flag(eq(choices, choice("choices", "1", "2"))),
				as_number: ifExpr(
					eq(mixed, literal(1)),
					text("A"),
					ifExpr(eq(mixed, literal(2)), text("B"), text("C")),
				),
				quantity_branch: ifExpr(
					eq(read("quantity"), literal("1")),
					text("A"),
					ifExpr(
						eq(read("quantity"), literal(null)),
						text("B"),
						ifExpr(eq(read("quantity"), literal(2)), text("C"), text("D")),
					),
				),
			};
			const authored = buildDoc({
				appId: APP_ID,
				caseTypes: [
					{
						name: "patient",
						properties: Object.keys(values).map((name) => ({
							name,
							label: name,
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
								uuid: formUuid,
								name: "Follow up",
								type: "followup",
								fields: [
									f({
										uuid: U("choices"),
										id: "choices",
										kind: "multi_select",
										optionsSource: {
											kind: "inline",
											options: ["1", "2", "01"].map((value) => ({
												uuid: OPT(value),
												value,
												label: value,
											})),
										},
									}),
									f({ uuid: U("quantity"), id: "quantity", kind: "int" }),
								],
							},
						],
					},
				],
			});
			const doc = editDoc(authored, (doc) => {
				doc.forms[formUuid].caseOperations?.push({
					action: "update",
					uuid: OP_ROOT,
					id: "record_answers",
					caseType: "patient",
					target: { kind: "expression", expr: chosen(doc.moduleOrder[0]) },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "record_answers"],
					},
					writes: Object.entries(values).map(([property, value]) => ({
						property,
						value,
					})),
				});
			});
			assertAdmittedPreviewDoc(doc);
			expect(formNeedsOpeningEvidence(doc, formUuid)).toBe(true);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			if (answer) expect(engine.setValue("/data/choices", answer)).toBe(true);
			if (quantity)
				expect(engine.setValue("/data/quantity", quantity)).toBe(true);
			expect(engine.validateAll()).toBe(true);
			await submit(doc, engine, store, undefined, undefined, opening);
			expect((await loadCase(store, SESSION_CASE))?.properties).toEqual({
				branch,
				equals_one: equal,
				reversed: equal,
				different,
				member,
				has_one: hasOne,
				ordered_pair: pair,
				as_number: answer === "01" ? "A" : branch,
				quantity_branch: amount,
			});
		},
	);

	async function submitRelativeComparisons(args: {
		fields: FieldSpec[];
		answers: Record<string, string>;
		values: Record<string, Expression>;
		history: "required" | "absent";
	}) {
		const fixture = placementFixture("followup", { extraRoot: args.fields });
		const { formUuid, moduleUuid } = fixture;
		const doc = editDoc(fixture.doc, (doc) => {
			for (const name of Object.keys(args.values))
				doc.caseTypes?.[0].properties.push({
					name,
					label: proseText(name),
					data_type: "text",
				});
			doc.forms[formUuid].caseOperations = [
				own(),
				{
					uuid: OP_ROOT,
					id: "compare_answers",
					action: "update",
					caseType: "patient",
					target: { kind: "expression", expr: chosen(moduleUuid) },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "compare_answers"],
					},
					writes: Object.entries(args.values).map(([property, value]) => ({
						property,
						value,
					})),
				},
			];
		});
		assertAdmittedPreviewDoc(doc);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		const { opening, snapshot } = await openSignedPatientForm(
			store,
			doc,
			formUuid,
		);
		const mutation = await recordWorkerSubmission({
			history: args.history,
			doc,
			form: formUuid,
			entry: ENTRY_KEY,
			device: webAppsDevice(),
			caseDatabase: snapshot,
			caseId: SESSION_CASE,
			entryChoices: formCaseSelections(doc, formUuid).map(({ uuid }) => ({
				selectionUuid: uuid,
				caseId: SESSION_CASE,
				caseName: "Ada",
			})),
			heldEntryValues: opening.resolvedEntries,
			answers: args.answers,
		});
		await submitMutation(doc, store, mutation, undefined, undefined, opening);
		const db = dbHandle.db as unknown as Kysely<Database>;
		const saved = await db
			.selectFrom("cases")
			.select("properties")
			.where("app_id", "=", APP_ID)
			.where("case_id", "=", SESSION_CASE)
			.executeTakeFirstOrThrow();
		return saved.properties;
	}

	it.each([
		["1.0000000000005", "first", "yes"],
		["1.000000000002", "other", "no"],
		["2", "second", "no"],
	] as const)(
		"uses Core equality for a signed relative Decimal in Save to Case at %s",
		async (answer, branch, equals_one) => {
			// A switch prints a chain of if tests. XPathEqExpr.testEquality
			// compares the original Decimal with each number within 1e-12.
			const amount = term({ ...formField(U("amount")), spelling: "relative" });
			const saved = await submitRelativeComparisons({
				fields: [f({ kind: "decimal", id: "amount" })],
				answers: { "/data/amount": answer },
				history: "absent",
				values: {
					branch: switchExpr(
						amount,
						[
							switchCase(literal(1), term(literal("first"))),
							switchCase(literal(2), term(literal("second"))),
						],
						term(literal("other")),
					),
					equals_one: ifExpr(
						eq(amount, literal(1)),
						term(literal("yes")),
						term(literal("no")),
					),
				},
			});
			expect(saved).toEqual({ branch, equals_one });
		},
	);

	it.each([
		["int", "1", "yes", "no", "01", "yes"],
		["decimal", "1.0000000000005", "yes", "no", "01 2", "no"],
		["decimal", "1.000000000002", "no", "yes", "2", "no"],
	] as const)(
		"submits an imported %s comparison with quoted numbers for %s",
		async (kind, answer, equal, different, choices, oneCode) => {
			const amount = term({ ...formField(U("amount")), spelling: "relative" });
			const code = term({ ...formField(U("code")), spelling: "relative" });
			const codes = term({ ...formField(U("codes")), spelling: "relative" });
			const flag = (test: ReturnType<typeof eq | typeof neq | typeof gt>) =>
				ifExpr(
					{ ...test, heldCoreComparison: true },
					term(literal("yes")),
					term(literal("no")),
				);
			const saved = await submitRelativeComparisons({
				fields: [
					f({ kind, id: "amount" }),
					f({ kind: "text", id: "code" }),
					f({
						id: "codes",
						kind: "multi_select",
						optionsSource: {
							kind: "inline",
							options: ["01", "2"].map((value) => ({
								uuid: OPT(value),
								value,
								label: value,
							})),
						},
					}),
				],
				answers: {
					"/data/amount": answer,
					"/data/code": "01",
					"/data/codes": choices,
				},
				history: "absent",
				values: {
					leading_zero: flag(eq(amount, literal("01"))),
					decimal_text: flag(neq(literal("1.0"), amount)),
					other_answer: flag(eq(code, amount)),
					ordered: flag(gt(literal("10"), amount)),
					invalid_number: flag(gt(amount, literal("unknown"))),
					joined_codes: flag(eq(codes, literal(1))),
					before_day: flag(gt(literal(200000), now())),
				},
			});
			expect(saved).toEqual({
				leading_zero: equal,
				decimal_text: different,
				other_answer: equal,
				ordered: "yes",
				invalid_number: "no",
				joined_codes: oneCode,
				before_day: "yes",
			});
		},
	);

	it("compares signed relative Text with numeric and quoted literals in Save to Case", async () => {
		const code = term({ ...formField(U("code")), spelling: "relative" });
		// The type annotation leaves the number unquoted on the wire.
		const numeric = qualifiedLiteral(1, "text");
		const quoted = literal("1");
		const flag = (condition: Expression) =>
			ifExpr(condition, term(literal("yes")), term(literal("no")));
		const saved = await submitRelativeComparisons({
			fields: [f({ kind: "text", id: "code" })],
			answers: { "/data/code": "01" },
			history: "absent",
			values: {
				equals_number: flag(eq(code, numeric)),
				equals_text: flag(eq(code, quoted)),
				in_numbers: flag(isIn(code, literal("2"), numeric)),
				in_text: flag(isIn(code, literal("2"), quoted)),
				branch: switchExpr(
					code,
					[
						switchCase(quoted, term(literal("quoted"))),
						switchCase(numeric, term(literal("numeric"))),
					],
					term(literal("other")),
				),
			},
		});
		expect(saved).toEqual({
			equals_number: "yes",
			equals_text: "no",
			in_numbers: "yes",
			in_text: "no",
			branch: "numeric",
		});
	});

	it("compares signed relative Hidden Values from wildcard children in Save to Case", async () => {
		// Recalculate.wrapData handles a number before the choice-list cast.
		// Both children submit "1", but only the number equals the text "01".
		const matches = (id: string) =>
			ifExpr(
				eq(term({ ...formField(U(id)), spelling: "relative" }), literal("01")),
				term(literal("yes")),
				term(literal("no")),
			);
		const saved = await submitRelativeComparisons({
			fields: [
				f({
					kind: "group",
					id: "amounts",
					// FormDef.initialize runs the wildcard after starting values.
					// Editing one named child does not trigger the wildcard path.
					children: [
						f({ kind: "int", id: "amount", default_value: "1" }),
						f({ kind: "text", id: "label", default_value: "'1'" }),
					],
				}),
				f({
					kind: "hidden",
					id: "codes",
					answerType: "multi_select",
					calculate: "/data/amounts/*[1]",
				}),
				f({
					kind: "hidden",
					id: "copy",
					answerType: "multi_select",
					calculate: "#form/codes",
				}),
				f({
					kind: "hidden",
					id: "text_codes",
					answerType: "multi_select",
					calculate: "/data/amounts/*[2]",
				}),
			],
			answers: {},
			history: "required",
			values: {
				direct: matches("codes"),
				copied: matches("copy"),
				as_text: matches("text_codes"),
			},
		});
		expect(saved).toEqual({ direct: "yes", copied: "yes", as_text: "no" });
	});

	// A record literal keeps its spelling on the wire (wireLiteral writes
	// the Boolean primitive as 'true'). Neither operand names a choice UUID.
	const conditionalChoice = (value: Expression) =>
		ifExpr(
			eq(read("choices"), literal("true 1")),
			term(literal("none")),
			value,
		);
	it.each([
		["Boolean", "true", term(literal(true)), "match"],
		["Boolean", "true 1", term(literal(true)), "other"],
		["typed", "1", term(qualifiedLiteral("1", "multi_select")), "match"],
		["typed", "true 1", term(qualifiedLiteral("1", "multi_select")), "other"],
		["typed code", "", term(qualifiedLiteral("01", "multi_select")), "other"],
		[
			"conditional Boolean",
			"",
			conditionalChoice(term(literal(true))),
			"other",
		],
		[
			"conditional Boolean",
			"true",
			conditionalChoice(term(literal(true))),
			"match",
		],
		[
			"conditional choice",
			"1",
			conditionalChoice(term(qualifiedLiteral("1", "multi_select"))),
			"match",
		],
	] as const)(
		"compares a signed multi-select with a %s record literal for %j",
		async (_kind, answer, operand, expected) => {
			const {
				doc: authored,
				formUuid,
				moduleUuid,
			} = placementFixture("followup", {
				extraRoot: [
					f({
						id: "choices",
						kind: "multi_select",
						optionsSource: {
							kind: "inline",
							options: ["true", "1"].map((value) => ({
								uuid: OPT(value),
								value,
								label: value,
							})),
						},
					}),
				],
			});
			const doc = editDoc(authored, (doc) => {
				doc.forms[formUuid].caseOperations = [
					own(),
					{
						action: "update",
						uuid: OP_ROOT,
						id: "record_match",
						caseType: "patient",
						target: { kind: "expression", expr: chosen(moduleUuid) },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "record_match"],
						},
						writes: [
							{
								property: "outcome",
								value: ifExpr(
									eq(read("choices"), operand),
									term(literal("match")),
									term(literal("other")),
								),
							},
						],
					},
				];
			});
			assertAdmittedPreviewDoc(doc);
			expect(formNeedsOpeningEvidence(doc, formUuid)).toBe(true);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			if (answer) expect(engine.setValue("/data/choices", answer)).toBe(true);
			expect(engine.validateAll()).toBe(true);
			await submit(doc, engine, store, undefined, undefined, opening);
			expect((await loadCase(store, SESSION_CASE))?.properties).toEqual({
				outcome: expected,
			});
		},
	);

	it.each([
		// The choice and Boolean true both submit "1". Only the Boolean
		// makes Core compare the other operand as a Boolean too.
		["x", "1", "string", "no"],
		["y", "1", "boolean", "yes"],
		["", "0", "boolean", "no"],
		["whole", "red  blue", "string", "no"],
		["whole", "red blue", "string", "yes"],
		["phrase", "red  blue", "string", "no"],
		["phrase", "red blue", "string", "yes"],
	] as const)(
		"compares a signed mixed choice, text or Boolean for note %j and value %j",
		async (note, value, calculatedClass, expected) => {
			const { doc: authored, formUuid, uuids } = acceptanceDoc(() => []);
			const doc = editDoc(authored, (doc) => {
				addFixtureField(doc, formUuid, {
					uuid: U("codes"),
					id: "codes",
					kind: "multi_select",
					label: proseText("Codes"),
					optionsSource: {
						kind: "inline",
						options: ["1", "other"].map((code) => ({
							uuid: OPT(code),
							value: code,
							label: proseText(code),
						})),
					},
				});
				// The fallback has no single field type. The final calculation
				// inherits the choice type from codes. Core still reads the
				// exact text or Boolean the fallback returned.
				addFixtureField(doc, formUuid, {
					uuid: U("fallback"),
					id: "fallback",
					kind: "hidden",
					calculate:
						note === "whole" || note === "phrase"
							? ifExpr(
									neq(formField(uuids.note), literal("")),
									term(literal(value)),
									note === "phrase"
										? read("codes")
										: neq(formField(uuids.note), literal("")),
								)
							: neq(formField(uuids.note), literal("")),
				});
				addFixtureField(doc, formUuid, {
					uuid: U("mixed"),
					id: "mixed",
					kind: "hidden",
					calculate: ifExpr(
						eq(formField(uuids.note), literal("x")),
						read("codes"),
						read("fallback"),
					),
				});
				// The status leaf exists for both "yes" and "no". Its filter
				// must compare the same exact answer as the direct calculation.
				const counts: CaseOperationWrite[] = [];
				if (note === "whole") {
					const status = {
						kind: "form-case-effect",
						operation: OP_ROOT,
						facet: { role: "property", name: "op_status" },
					} as const;
					for (const spelling of ["relative", "absolute"] as const) {
						const property = `${spelling}_matches`;
						doc.caseTypes?.[0].properties.push({
							name: property,
							label: proseText(property),
							data_type: "int",
						});
						const candidate = term({ ...formField(U("mixed")), spelling });
						counts.push({
							property,
							value: count(
								term({
									kind: "form-node",
									node: status,
									spelling,
									filters: [
										{
											step: status,
											where: [eq(candidate, literal("red blue"))],
										},
									],
								}),
							),
						});
					}
				}
				doc.forms[formUuid].caseOperations?.push({
					uuid: OP_ROOT,
					id: "compare_mixed",
					action: "update",
					caseType: "patient",
					target: { kind: "expression", expr: chosen(doc.moduleOrder[0]) },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "compare_mixed"],
					},
					writes: [
						{
							property: "op_status",
							value: ifExpr(
								note === "phrase"
									? {
											kind: "multi-select-contains",
											property: read("mixed"),
											quantifier: "any",
											values: [literal("red blue")],
										}
									: eq(
											read("mixed"),
											literal(note === "whole" ? "red blue" : "other"),
										),
								term(literal("yes")),
								term(literal("no")),
							),
						},
						...counts,
					],
				});
			});
			assertAdmittedPreviewDoc(doc);
			const fields = formExpressionFacts(doc, formUuid)?.fields;
			expect(fields?.get(U("mixed"))?.type).toBe("multi_select");
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { opening, snapshot, engine } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			// Both arms of the phrase comparison hold text, so there is no
			// ambiguous scalar class requiring a worker-history replay.
			if (note === "phrase") {
				expect(engine.setValue("/data/note", note)).toBe(true);
				expect(engine.validateAll()).toBe(true);
				expect(engine.getState("/data/mixed").value).toBe(value);
				await submit(doc, engine, store, undefined, undefined, opening);
				expect(
					(await loadCase(store, SESSION_CASE))?.properties.op_status,
				).toBe(expected);
				return;
			}
			const mutation = await recordWorkerSubmission({
				doc,
				form: formUuid,
				entry: ENTRY_KEY,
				device: webAppsDevice(),
				caseDatabase: snapshot,
				caseId: SESSION_CASE,
				entryChoices: formCaseSelections(doc, formUuid).map(({ uuid }) => ({
					selectionUuid: uuid,
					caseId: SESSION_CASE,
					caseName: "Ada",
				})),
				heldEntryValues: opening.resolvedEntries,
				answers: { "/data/codes": "1", "/data/note": note },
			});
			expect(
				mutation.operationAnswers?.root.find(
					(answer) => answer.fieldUuid === U("mixed"),
				),
			).toMatchObject({ value, calculatedClass });
			await submitMutation(doc, store, mutation, undefined, undefined, opening);
			const saved = (await loadCase(store, SESSION_CASE))?.properties;
			expect(saved?.op_status).toBe(expected);
			if (note === "whole") {
				const matches = expected === "yes" ? 1 : 0;
				expect(saved).toMatchObject({
					relative_matches: matches,
					absolute_matches: matches,
				});
			}
		},
	);

	const absoluteChoices = `field('${U("choices")}', 'absolute')`;
	const selectionSources = {
		pick: [read("pick")],
		literal: [literal(true)],
		"pick and literal": [read("pick"), literal(true)],
		"absolute literal": `${absoluteChoices}, '1'`,
		"absolute pick": `${absoluteChoices}, field('${U("pick")}', 'absolute')`,
		"conditional pick":
			"#form/choices, if(#form/pick = '1', #form/pick, true())",
	} satisfies Record<
		string,
		string | Extract<Expression, { kind: "multi-select-contains" }>["values"]
	>;
	it.each([
		// Core's selected('', '') matches. A nonempty answer has no blank token.
		["any", "pick", "", "", "yes"],
		["any", "pick", "1", "", "no"],
		["any", "pick", "true 1", "1", "yes"],
		["any", "pick", "11", "1", "no"],
		["any", "pick and literal", "true", "1", "yes"],
		["all", "pick and literal", "true", "1", "no"],
		["all", "pick and literal", "true 1", "1", "yes"],
		["any", "literal", "true 1", "", "yes"],
		["any", "literal", "1", "", "no"],
		["any", "absolute literal", "true 1", "", "yes"],
		["any", "absolute pick", "11", "1", "no"],
		["any", "absolute pick", "11", "11", "yes"],
		["any", "conditional pick", "1", "1", "yes"],
		["any", "conditional pick", "true", "11", "yes"],
	] as const)(
		"saves signed selected-%s using %s for %j with pick %j",
		async (quantifier, source, choices, pick, expected) => {
			const options = ["true", "1", "11"].map((value) => ({
				value,
				label: value,
			}));
			const {
				doc: authored,
				formUuid,
				moduleUuid,
			} = placementFixture("followup", {
				extraRoot: [
					f({ id: "choices", kind: "multi_select", options }),
					f({ id: "pick", kind: "single_select", options }),
				],
			});
			const operands = selectionSources[source];
			const selected: Expression =
				typeof operands === "string"
					? parseQueryPredicate(
							`selected-${quantifier}(${operands})`,
							new AuthoringScope({ doc: authored, formUuid }),
						)
					: {
							kind: "multi-select-contains",
							property: read("choices"),
							quantifier,
							values: operands,
						};
			const doc = editDoc(authored, (doc) => {
				doc.forms[formUuid].caseOperations = [
					own(),
					{
						action: "update",
						uuid: OP_ROOT,
						id: "record_selection",
						caseType: "patient",
						target: { kind: "expression", expr: chosen(moduleUuid) },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "record_selection"],
						},
						writes: [
							{
								property: "outcome",
								value: ifExpr(
									selected,
									term(literal("yes")),
									term(literal("no")),
								),
							},
						],
					},
				];
			});
			assertAdmittedPreviewDoc(doc);
			expect(formNeedsOpeningEvidence(doc, formUuid)).toBe(true);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			if (choices) expect(engine.setValue("/data/choices", choices)).toBe(true);
			if (pick) expect(engine.setValue("/data/pick", pick)).toBe(true);
			expect(engine.validateAll()).toBe(true);
			await submit(doc, engine, store, undefined, undefined, opening);
			expect((await loadCase(store, SESSION_CASE))?.properties).toEqual({
				outcome: expected,
			});
		},
	);

	it.each([
		["  Office name  ", true],
		["  Office name  ", false],
		["", true],
		["", false],
	] as const)(
		"keeps the HQ name and the device name leaf in a signed update (%j, rename %s)",
		async (answer, rename) => {
			const { doc, formUuid } = acceptanceDoc(({ note }) => [
				{
					action: "update",
					uuid: OP_ROOT,
					id: "record_name",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "record_name"],
					},
					...(rename && { rename: term(literal("Device name")) }),
					// Each reserved leaf is one a reading of CommCare HQ's Save to
					// Case block marks; the gate admits no other.
					writes: [
						{
							property: "name",
							reservedName: true,
							value: term(formField(note)),
						},
						{
							property: "case_id",
							reservedName: true,
							value: term(literal("  Custom id  ")),
						},
						{
							property: "date_modified",
							reservedName: true,
							value: term(literal("  Custom date  ")),
						},
						{
							property: "user_id",
							reservedName: true,
							value: term(literal("  Custom user  ")),
						},
						{
							property: "closed",
							reservedName: true,
							value: term(formField(note)),
						},
						{
							property: "status",
							reservedName: true,
							value: term(formField(note)),
						},
						{
							property: "last_modified",
							reservedName: true,
							value: ifExpr(
								{ kind: "is-blank", left: term(formField(note)) },
								term(literal(42)),
								term(literal("Roster updated")),
							),
						},
						{ property: "op_status", value: term(literal("Reviewed")) },
					],
				},
			]);
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const restore = { appId: APP_ID, restoreScope: { ownerIds: [ACTOR] } };
			const snapshot = await store.readDeviceCaseDatabase(restore);
			const device = webAppsDevice();
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device,
				module: doc.moduleOrder[0],
				form: formUuid,
				entry: ENTRY_KEY,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const entry = entrySessionData(doc, formUuid, {
				appId: APP_ID,
				entryKey: ENTRY_KEY,
				caseDatabase: snapshot,
				session: IDENTITY.session,
				boundCases: [{ caseId: SESSION_CASE, caseName: "Selected patient" }],
				menuSelections: {},
			});
			const secret = "synthetic signed name leaf key";
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [SESSION_CASE],
				datums: { ...entry.datumsByRef },
				resolvedEntries: { ...entry.resolvedEntryValues },
				sessionData: { ...entry.data },
				complete: true,
			});
			const input = buildEngineInput(doc, formUuid, null);
			if (!input) throw new Error("Expected the visit form");
			const engine = new FormEngine(
				input,
				"patient",
				undefined,
				IDENTITY,
				null,
				snapshot,
				{ device, sessionData: entry.data },
			);
			engine.setValue("/data/note", answer);
			const signedOpening = await verifyFormOpening(secret, audience, signed);
			const result = await submit(
				doc,
				engine,
				store,
				undefined,
				undefined,
				signedOpening,
			);
			const replay = await submit(
				doc,
				engine,
				store,
				undefined,
				undefined,
				signedOpening,
			);
			expect(replay.caseDatabasePatch).toEqual(result.caseDatabasePatch);
			const saved = await loadCase(store, SESSION_CASE);
			expect(saved?.case_name).toBe(answer);
			expect(saved?.case_id).toBe(SESSION_CASE);
			expect(saved?.status).toBe("open");
			const submitted = answer === "" ? "42" : "Roster updated";
			expect(saved?.saved_case_properties).toEqual({
				status: answer,
				last_modified: submitted,
			});
			expect(saved?.properties).toEqual({
				closed: answer,
				op_status: "Reviewed",
			});
			const local = result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			);
			expect(local?.case_name).toBe(rename ? "Device name" : "Ada");
			expect(local?.status).toBe("open");
			expect(local?.saved_case_properties).toEqual({
				status: answer,
				last_modified: submitted,
			});
			expect(local?.properties).toMatchObject({
				case_id: "Custom id",
				date_modified: "Custom date",
				user_id: "Custom user",
				op_status: "Reviewed",
				name: answer.trim(),
			});
			const afterSync = await store.readDeviceCaseDatabase(restore);
			const restoredRow = afterSync.rows.find(
				(row) => row.case_id === SESSION_CASE,
			);
			expect(restoredRow).toMatchObject({
				status: "open",
				properties: { closed: answer, op_status: "Reviewed" },
				saved_case_properties: {
					status: answer,
					last_modified: submitted,
				},
			});

			// Read the same saved leaf through the form runtime and signed SQL.
			const reviewing = acceptanceDoc(({ note }) => {
				const leaf = (attribute: boolean): Expression => ({
					kind: "project",
					of: {
						kind: "cases",
						source: "casedb",
						where: [eq(prop("patient", "case_id"), term(formField(note)))],
					},
					value: {
						kind: "restored-property",
						name: "status",
						...(attribute && { attribute: true }),
					},
				});
				return [
					{
						action: "update",
						uuid: OP_ROOT,
						id: "copy_status",
						caseType: "patient",
						target: { kind: "session" },
						condition: and(
							eq(leaf(true), literal("open")),
							eq(leaf(false), literal(answer.trim())),
						),
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "when_reviewing", "copy_status"],
						},
						writes: [
							{ property: "op_status", value: leaf(false) },
							{ property: "closed", reservedName: true, value: leaf(true) },
						],
					},
				];
			});
			const next = {
				...reviewing,
				doc: editDoc(reviewing.doc, (doc) => {
					doc.caseTypes?.[0].properties.push({
						name: "closed",
						label: proseText("Saved lifecycle"),
						data_type: "text",
					});
				}),
			};
			const nextVerdict = mutationCommitVerdict(
				next.doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(nextVerdict.ok ? [] : nextVerdict.findings).toEqual([]);
			const nextInput = buildEngineInput(next.doc, next.formUuid, null);
			if (!nextInput) throw new Error("Expected the case review form.");
			const localSnapshot = rename ? replay.caseDatabasePatch : afterSync;
			if (!localSnapshot) throw new Error("Expected the device case database.");
			const nextEntry = testUuid("saved-case-status-review-entry");
			const nextAudience = {
				...audience,
				form: next.formUuid,
				entry: nextEntry,
				run: nextEntry,
			};
			const nextSession = entrySessionData(next.doc, next.formUuid, {
				appId: APP_ID,
				entryKey: nextEntry,
				caseDatabase: localSnapshot,
				session: IDENTITY.session,
				boundCases: [{ caseId: SESSION_CASE, caseName: "Selected patient" }],
				menuSelections: {},
			});
			const nextOpening = await signFormOpening(secret, nextAudience, {
				cases: openingCaseData(localSnapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [SESSION_CASE],
				datums: { ...nextSession.datumsByRef },
				resolvedEntries: { ...nextSession.resolvedEntryValues },
				sessionData: { ...nextSession.data },
				complete: true,
			});
			const nextEngine = new FormEngine(
				nextInput,
				"patient",
				undefined,
				IDENTITY,
				null,
				localSnapshot,
				{ device, sessionData: nextSession.data },
			);
			nextEngine.setValue("/data/note", SESSION_CASE);
			nextEngine.setValue("/data/external_code", "seed-external");
			const nextReceipt = await submit(
				next.doc,
				nextEngine,
				store,
				undefined,
				undefined,
				await verifyFormOpening(secret, nextAudience, nextOpening),
				nextEntry,
			);
			expect(
				nextReceipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				)?.properties,
			).toMatchObject({
				closed: "open",
				op_status: answer.trim(),
			});
			const copied = await loadCase(store, SESSION_CASE);
			expect(copied?.properties).toMatchObject({ closed: "open" });
			expect(copied?.properties.op_status ?? "").toBe(answer.trim());
		},
	);

	it.each([
		{ assignment: "implicit worker", caseType: "commcare-user" },
		{ assignment: "implicit foreign", caseType: "patient" },
		{ assignment: "implicit blank", caseType: "" },
		{ assignment: "authored", caseType: "patient", retype: "patient" },
	])(
		"allows only a same-type ordering update on the worker record ($assignment)",
		async ({ caseType, retype }) => {
			const worker = {
				case_id: SECOND_SESSION_CASE,
				case_type: "commcare-user",
				case_name: "Worker",
				status: "open" as const,
				properties: { hq_user_id: ACTOR },
			};
			// A saved calculation can reach the same authenticated row by ID.
			// Its own block still supplies the type it would write there.
			const direct = caseType === worker.case_type;
			const { doc, formUuid } = acceptanceDoc(() => [
				{
					uuid: OP_ROOT,
					id: "check_worker",
					action: "update",
					caseType,
					...(retype !== undefined && { retype }),
					target: direct
						? { kind: "worker-record" }
						: { kind: "expression", expr: term(literal(worker.case_id)) },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "check_worker"],
						...(!direct && { keepTargetId: true as const }),
					},
				},
			]);
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/external_code", "visited");
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: worker.case_type,
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			await store.insert({ appId: APP_ID, row: worker });
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const pending = submit(doc, engine, store, undefined, undefined, {
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [SESSION_CASE],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			if (direct) {
				const receipt = await pending;
				expect(
					receipt.operations.find((op) => op.operationUuid === OP_ROOT),
				).toMatchObject({ executed: true, caseId: worker.case_id });
				expect(
					receipt.caseDatabasePatch?.rows.find(
						(row) => row.case_id === worker.case_id,
					),
				).toMatchObject(worker);
			} else {
				await expect(pending).rejects.toMatchObject({
					rejection: { kind: "target", reason: "managed-worker-record" },
				});
			}
			expect((await loadCase(store, SESSION_CASE))?.external_id).toBe(
				direct ? "visited" : "seed-external",
			);
			expect(
				await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: worker.case_type,
				}),
			).toMatchObject([worker]);
		},
	);

	it.each([
		"implicit update",
		"external ID guard",
		"worker alias",
		"ordinary answer",
	] as const)(
		"protects the patient selected by a shared worker form (%s)",
		async (change) => {
			// Exercise submission of an already committed form independently
			// of what the current authoring gate permits on the next edit.
			const alias = change === "worker alias";
			const {
				doc: entered,
				shared,
				selection,
				op,
			} = sharedWorkerEntry(APP_ID, alias ? "implicit update" : change);
			const doc = editDoc(entered, (doc) => {
				const replacement = doc.forms[shared].shadowOf?.selections[0];
				if (alias && replacement)
					replacement.source = {
						kind: "expression",
						value: term(literal(SESSION_CASE)),
					};
			});
			const input = buildEngineInput(doc, shared, null);
			if (!input) throw new Error("Expected the shared worker form.");
			const engine = new FormEngine(input);
			engine.setValue("/data/note", "Checked");
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "commcare-user",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			// A calculated ID can still point to the device's worker record
			// after another spelling of the ID changed the stored row.
			const cases = openingCaseData(snapshot);
			const pending = submit(doc, engine, store, undefined, undefined, {
				cases: alias
					? {
							...cases,
							rows: cases.rows.map((row) => ({
								...row,
								deviceReceivedCaseId: row.case_id,
								case_type: "commcare-user",
								properties: { hq_user_id: ACTOR },
							})),
						}
					: cases,
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: alias ? [] : [{ selection, caseId: SESSION_CASE }],
				primaryCaseIds: [SESSION_CASE],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			if (change === "ordinary answer") {
				const receipt = await pending;
				expect(receipt.caseDatabasePatch?.rows).toMatchObject([
					{
						case_id: SESSION_CASE,
						case_type: "patient",
						properties: { visit_note: "Checked" },
					},
				]);
			} else {
				await expect(pending).rejects.toMatchObject({
					rejection: {
						kind: "target",
						operationUuid: op,
						reason: "managed-worker-record",
					},
				});
			}
			const patient = await loadCase(store, SESSION_CASE);
			expect(patient?.case_type).toBe("patient");
			expect(patient?.external_id).toBe("seed-external");
			expect(patient?.properties).toEqual(
				change === "ordinary answer" ? { visit_note: "Checked" } : {},
			);
		},
	);

	it("applies an authored worker value before the signed Basic answer, including blank", async () => {
		const form = testUuid("ordered-worker-followup");
		const answer = testUuid("ordered-worker-answer");
		const property = testUuid("ordered-worker-property");
		const doc = buildDoc(
			{
				caseTypes: [{ name: "patient", properties: [] }],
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
								fields: [f({ kind: "text", uuid: answer, id: "note" })],
							},
						],
					},
				],
			},
			(draft) => {
				draft.userProperties = {
					[property]: { uuid: property, slug: "visit_note", label: "Note" },
				};
				draft.userPropertyOrder = [property];
				draft.forms[form].caseOperations = [
					{
						action: "own",
						uuid: OP_ROOT,
						id: "patient",
						placement: { kind: "basic", slot: "own" },
					},
					{
						action: "update",
						uuid: testUuid("authored-worker-overlap"),
						id: "first",
						caseType: "commcare-user",
						target: { kind: "worker-record" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "first"],
						},
						writes: [{ property: "visit_note", value: term(literal("yes")) }],
					},
					{
						action: "update",
						uuid: testUuid("managed-worker-overlap"),
						id: "second",
						caseType: "commcare-user",
						target: { kind: "worker-record" },
						placement: { kind: "basic", slot: "usercase" },
						writes: [
							{ property: "visit_note", value: term(formField(answer)) },
						],
					},
				];
			},
		);
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "commcare-user",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const workerCase = "worker-ordered-followup-case";
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: workerCase,
				case_type: "commcare-user",
				case_name: "Worker",
				status: "open",
				properties: { hq_user_id: ACTOR, visit_note: "before" },
			},
		});
		const input = buildEngineInput(doc, form, null);
		if (!input) throw new Error("Expected the worker follow-up form");
		const device = webAppsDevice();
		for (const value of ["later", ""]) {
			const entry = testUuid(`worker-order-${value}`);
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device,
				module: doc.moduleOrder[0],
				form,
				entry,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "synthetic ordered worker opening key";
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [SESSION_CASE],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			const engine = new FormEngine(
				input,
				"patient",
				undefined,
				IDENTITY,
				null,
				snapshot,
				{ device },
			);
			engine.setValue("/data/note", value);
			const mutation = engine.computeSubmissionMutation({
				entryKey: entry,
				caseIds: [SESSION_CASE],
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				device,
				blueprint: doc,
				mutation,
				projection,
				identity: IDENTITY,
				opening: await verifyFormOpening(secret, audience, signed),
			});
			await store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: audience.blueprintDigest,
					},
				}),
			);
			const [worker] = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "commcare-user",
			});
			expect(worker.case_id).toBe(workerCase);
			expect(worker.properties.visit_note).toBe(value);
		}
	});

	it.each([
		"Advanced",
		"held Save to Case",
		"confirmation",
		"banner",
		"preloaded",
	] as const)(
		"saves only a relevant root label on %s to the signed selected case",
		async (source) => {
			const held = source === "held Save to Case";
			const preloaded = source === "preloaded";
			const initialNotes = "Text from the selected case";
			const submittedText =
				source === "confirmation" || source === "banner" ? "" : "OK";
			const {
				doc: initial,
				formUuid,
				moduleUuid,
			} = advancedFixture({
				menu: "members",
				formType: "followup",
				configure(doc) {
					const label = doc.fields[U("note")];
					if (label.kind !== "label") throw new Error("Expected a label");
					doc.fields[U("note")] = {
						...label,
						...(source === "confirmation" && { askForConfirmation: true }),
						...(source === "banner" && { banner: "good" }),
						relevant: eq(read("name"), literal("Show the reminder")),
					};
					doc.forms[UNDER_TEST].caseSelections = [
						...formCaseSelections(settledCopyOf(doc), UNDER_TEST),
					];
					if (preloaded)
						doc.forms[UNDER_TEST].openingAssignments = [
							{
								uuid: testUuid("passive-label-starting-assignment"),
								source: { kind: "own" },
								field: U("note"),
								property: "notes",
							},
						];
				},
			});
			const operation: CaseOperation = {
				uuid: testUuid("passive-label-own"),
				id: "member",
				action: "own",
				writes: [
					{ property: "seen", value: read("note") },
					{ property: "notes", value: read("name") },
				],
			};
			const verdict = mutationCommitVerdict(
				initial,
				addCaseOperationMutations(initial, formUuid, operation),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			let doc = verdict.nextDoc;
			const heldPlacement = {
				kind: "save-to-case",
				path: ["nova_operations", "member"],
			} satisfies NonNullable<CaseOperation["placement"]>;
			if (held) {
				const form = doc.forms[formUuid];
				doc = editDoc(doc, (draft) => {
					draft.forms[formUuid] = {
						...form,
						caseOperations: form.caseOperations?.map((candidate) =>
							candidate.uuid === operation.uuid
								? { ...candidate, placement: heldPlacement }
								: candidate,
						),
					};
				});
			}
			const selections = formCaseSelections(doc, formUuid);
			const selected = selections[1];
			expect(selections).toHaveLength(2);
			const closeUuid = testUuid("held-passive-label-close");
			const closePlacement = {
				kind: "save-to-case",
				path: [
					"nova_operations",
					"nova_condition_finish_member",
					"finish_member",
				],
			};
			if (held) {
				const close: CaseOperation = {
					uuid: closeUuid,
					id: "finish_member",
					action: "close",
					caseType: "member",
					target: {
						kind: "expression",
						expr: term({
							kind: "session-datum",
							datum: { kind: "form-selection", selection: selected.uuid },
						}),
					},
					condition: eq(read("status"), choice("status", "yes")),
				};
				const edit = mutationCommitVerdict(
					doc,
					addCaseOperationMutations(doc, formUuid, close),
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
				doc = edit.nextDoc;
				expect(
					planPlacements(doc, formUuid).placements.get(closeUuid)?.placement,
				).toEqual(closePlacement);
			}
			expect(
				planPlacements(doc, formUuid).placements.get(operation.uuid)?.placement,
			).toEqual(
				held ? heldPlacement : { kind: "advanced", tag: "load_member1" },
			);
			const store = makeStore(true);
			const household = testUuid("label-parent");
			const unrelated = testUuid("label-unrelated-member");
			const catalog = buildCaseTypeMap(doc);
			for (const caseType of ["household", "member"])
				await store.applySchemaChange({
					appId: APP_ID,
					caseType,
					caseTypeSchemas: catalog,
				});
			for (const [caseId, caseType, previous] of [
				[household, "household", ""],
				[SESSION_CASE, "member", "before"],
				[unrelated, "member", "unrelated"],
			] as const) {
				await store.insert({
					appId: APP_ID,
					row: {
						case_id: caseId,
						case_type: caseType,
						case_name: caseType,
						status: "open",
						properties:
							caseId === SESSION_CASE
								? { seen: previous, notes: initialNotes }
								: caseType === "member"
									? { seen: previous }
									: {},
						...(caseType === "member" && { parent_case_id: household }),
					},
				});
			}
			if (held) {
				// The own note can save while open. The separate close attempt
				// fails after that write, which must roll back with the close.
				await sql`ALTER TABLE cases ADD CONSTRAINT label_close_rollback
				CHECK (status <> 'closed' OR properties->>'notes' IS DISTINCT FROM 'Refuse closing')`.execute(
					dbHandle.db,
				);
			}
			const device = androidDevice();
			const scenarios = [
				{
					visible: false,
					note: "The reminder is hidden",
					closes: false,
					fails: false,
				},
				...(held
					? [
							{
								visible: false,
								note: "Refuse closing",
								closes: true,
								fails: true,
							},
						]
					: []),
				{
					visible: true,
					note: "Show the reminder",
					closes: held,
					fails: false,
				},
			];
			for (const { visible, note, closes, fails } of scenarios) {
				const entryKey = testUuid(`label-entry-${note}`);
				const audience = {
					app: APP_ID,
					project: PROJECT,
					actor: ACTOR,
					worker: ACTOR,
					session: "session",
					persona: null,
					device,
					module: moduleUuid,
					form: formUuid,
					entry: entryKey,
					run: ENTRY_KEY,
					revision: 0,
					blueprintDigest: "0".repeat(64),
				};
				const snapshot = await store.readDeviceCaseDatabase({
					appId: APP_ID,
					restoreScope: { ownerIds: [ACTOR] },
				});
				const choices = selections.map((row, index) => ({
					selection: row.uuid,
					caseId: index === 0 ? household : SESSION_CASE,
				}));
				const ready = entrySessionData(doc, formUuid, {
					appId: APP_ID,
					entryKey,
					caseDatabase: snapshot,
					session: IDENTITY.session,
					boundCases: [],
					menuSelections: {},
					entryChoices: choices.map(({ selection, caseId }) => ({
						selectionUuid: selection,
						caseId,
						caseName: caseId === household ? "household" : "member",
					})),
				});
				expect(ready.nextSelection).toBeUndefined();
				expect(ready.reachedCaseIds.get(selected.uuid)).toBe(SESSION_CASE);
				const secret = "synthetic Advanced label opening key";
				const signed = await signFormOpening(secret, audience, {
					cases: openingCaseData(snapshot),
					lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
					choices,
					primaryCaseIds: [SESSION_CASE],
					datums: { ...ready.datumsByRef },
					resolvedEntries: { ...ready.resolvedEntryValues },
					sessionData: { ...ready.data },
					complete: true,
				});
				const input = buildEngineInput(doc, formUuid, null);
				if (!input) throw new Error("Expected the Advanced member form");
				const engine = new FormEngine(
					{
						...input,
						openingAssignments: openingCaseAssignments(
							doc,
							formUuid,
							ready.reachedCaseIds,
							snapshot,
						),
					},
					"member",
					undefined,
					IDENTITY,
					null,
					snapshot,
					{ device, sessionData: ready.data },
				);
				engine.setValue("/data/name", note);
				if (held) engine.setValue("/data/status", closes ? "yes" : "no");
				expect(engine.getState("/data/note").visible).toBe(visible);
				if (preloaded && visible)
					expect(engine.getState("/data/note").value).toBe(
						"The reminder is hidden",
					);
				expect(engine.validateAll()).toBe(true);
				const mutation = engine.computeSubmissionMutation({
					caseIds: [SESSION_CASE],
					entryKey,
				});
				const label = mutation.operationAnswers?.root.find(
					(answer) => answer.fieldUuid === U("note"),
				);
				expect(label).toMatchObject(
					visible ? { value: submittedText } : { absent: true },
				);
				const projection = validateCaptureSubmissionProjection(mutation);
				const built = buildCaseOperationProgramFromDoc({
					device,
					blueprint: doc,
					mutation,
					projection,
					identity: IDENTITY,
					opening: await verifyFormOpening(secret, audience, signed),
				});
				const applied = store.applySubmission(
					submissionEnvelopeArgs(mutation, APP_ID, {
						...built,
						submissionReceipt: {
							...buildSubmissionReceiptIdentity({
								appId: APP_ID,
								identity: IDENTITY,
								mutation,
								projection,
							}),
							expectedAppMutationSeq: 0,
							blueprintDigest: audience.blueprintDigest,
						},
					}),
				);
				if (fails) {
					await expect(applied).rejects.toMatchObject({
						code: "23514",
						constraint: "label_close_rollback",
					});
				} else {
					const result = await applied;
					if (held) {
						expect(
							result.operations.find((row) => row.operationUuid === closeUuid),
						).toMatchObject({
							executed: closes,
							caseId: closes ? SESSION_CASE : "",
						});
					}
				}
				const rows = await store.query({
					appId: APP_ID,
					caseType: "member",
					reading: SEARCH_READING,
				});
				expect(rows.find((row) => row.case_id === SESSION_CASE)).toMatchObject({
					status: closes && !fails ? "closed" : "open",
					properties: {
						seen: visible ? submittedText : "before",
						notes: fails ? "The reminder is hidden" : note,
					},
				});
				expect(
					rows.find((row) => row.case_id === unrelated)?.properties,
				).toEqual({ seen: "unrelated" });
			}
		},
	);

	it.each([
		["repeated-open", "child"],
		["repeated-open", "extension"],
		["explicit-owner", "extension"],
		["case-sharing", "child"],
		["calculated-hidden", "extension"],
		["single-checked-choice", "child"],
	] as const)(
		"submits the signed HQ relationship journey (%s, %s) with matching ownership",
		async (scenario, relationship) => {
			const input = JSON.parse(
				readFileSync(
					`proof/hq-reads/worker-choice-journeys/dynamic-relationship-${scenario}.json`,
					"utf8",
				),
			) as LaneReadInput;
			const reading = await readForLane({ ...input, claims: "counts" });
			if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
			const original = editDoc(reading.doc, (draft) => {
				draft.appId = APP_ID;
			});
			const moduleUuid = original.moduleOrder[1];
			const form = original.formOrder[moduleUuid][0];
			const notes = Object.values(original.fields).find(
				(field) => field.id === "notes" && field.kind === "text",
			);
			if (!notes) throw new Error("The retained form has a Notes question.");
			const edit = mutationCommitVerdict(
				original,
				[
					{
						kind: "updateField",
						uuid: notes.uuid,
						targetKind: "text",
						patch: { label: proseText("Visit notes") },
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
			const doc = edit.nextDoc;
			const catalog = buildCaseTypeMap(doc);
			const store = makeStore(true);
			for (const caseType of catalog.keys())
				await store.applySchemaChange({
					appId: APP_ID,
					caseType,
					caseTypeSchemas: catalog,
				});
			const household = "relationship-household";
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: household,
					case_type: "household",
					case_name: "Household",
					properties: {},
				},
			});
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: SESSION_CASE,
					case_type: "member",
					case_name: "Member",
					parent_case_id: household,
					properties: { age: "35", notes: "Previous visit" },
				},
			});
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const selections = formCaseSelections(doc, form);
			expect(selections).toHaveLength(2);
			const entry = testUuid(`relationship-${relationship}`);
			const choices = selections.map(({ uuid }, index) => ({
				selection: uuid,
				caseId: index === 0 ? household : SESSION_CASE,
			}));
			const ready = entrySessionData(doc, form, {
				appId: APP_ID,
				entryKey: entry,
				caseDatabase: snapshot,
				session: IDENTITY.session,
				boundCases: [],
				menuSelections: {},
				entryChoices: choices.map(({ selection, caseId }) => ({
					selectionUuid: selection,
					caseId,
					caseName: caseId === household ? "Household" : "Member",
				})),
			});
			expect(ready.nextSelection).toBeUndefined();
			const device = webAppsDevice();
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device,
				module: moduleUuid,
				form,
				entry,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "signed synthetic case-link test";
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData(snapshot),
				choices,
				primaryCaseIds: [SESSION_CASE],
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				datums: { ...ready.datumsByRef },
				resolvedEntries: { ...ready.resolvedEntryValues },
				sessionData: { ...ready.data },
				complete: true,
			});
			const engineInput = buildEngineInput(doc, form, null);
			if (!engineInput) throw new Error("Expected the retained Advanced form.");
			const engine = new FormEngine(
				{
					...engineInput,
					openingAssignments: openingCaseAssignments(
						doc,
						form,
						ready.reachedCaseIds,
						snapshot,
					),
				},
				"member",
				undefined,
				IDENTITY,
				null,
				snapshot,
				{ device, sessionData: ready.data },
			);
			expect(String(engine.getState("/data/age_seen").value)).toBe("35");
			engine.setValue("/data/visited_on", "2026-01-30");
			engine.setValue("/data/notes", "New note");
			if (scenario === "calculated-hidden")
				expect(engine.getState("/data/connection").value).toBe(relationship);
			else engine.setValue("/data/connection", relationship);
			if (scenario === "explicit-owner")
				engine.setValue("/data/assigned_owner", "assigned-worker");
			if (scenario === "repeated-open") {
				engine.addRepeat("/data/rounds");
				engine.addRepeat("/data/rounds");
				engine.setValue("/data/rounds[0]/detail", "Repeat member 1");
				engine.setValue("/data/rounds[1]/detail", "Repeat member 2");
			}
			expect(engine.validateAll()).toBe(true);
			const mutation = engine.computeSubmissionMutation({
				caseIds: [SESSION_CASE],
				entryKey: entry,
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				device,
				blueprint: doc,
				mutation,
				projection,
				identity: IDENTITY,
				opening: await verifyFormOpening(secret, audience, signed),
			});
			if (scenario === "case-sharing")
				expect(built.program?.groupDefaults).toBeUndefined();
			await store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: audience.blueprintDigest,
					},
				}),
			);
			const rows = await store.query({
				appId: APP_ID,
				caseType: "member",
				reading: SEARCH_READING,
			});
			expect(
				rows.find((row) => row.case_id === SESSION_CASE)?.properties,
			).toMatchObject({ age: "35", notes: "New note" });
			const opened = rows
				.filter((row) => row.case_id !== SESSION_CASE)
				.sort((left, right) => left.case_name.localeCompare(right.case_name));
			const names =
				scenario === "repeated-open"
					? ["Repeat member 1", "Repeat member 2"]
					: ["New note"];
			const owner =
				scenario === "explicit-owner"
					? "assigned-worker"
					: relationship === "extension"
						? "-"
						: ACTOR;
			expect(
				opened.map(({ case_name, owner_id }) => [case_name, owner_id]),
			).toEqual(names.map((name) => [name, owner]));
			for (const row of opened) {
				const db = dbHandle.db as unknown as Kysely<Database>;
				const links = await db
					.selectFrom("case_indices")
					.select(["identifier", "relationship", "ancestor_id"])
					.where("case_id", "=", row.case_id)
					.orderBy("identifier")
					.execute();
				expect(links).toEqual([
					{
						identifier: "attached_household",
						relationship,
						ancestor_id: household,
					},
					...(scenario === "case-sharing" ||
					scenario === "single-checked-choice"
						? []
						: [
								{
									identifier: "attached_member",
									relationship: "child",
									ancestor_id: SESSION_CASE,
								},
							]),
				]);
			}
		},
	);

	it.each(linkedExamples)(
		"submits the signed retained form %s to the exact linked row",
		async (id, menuIndex, formIndex, identifier, property, path, answer) => {
			const doc = await readLinkedExample(id, APP_ID);
			const moduleUuid = doc.moduleOrder[menuIndex];
			const form = doc.formOrder[moduleUuid][formIndex];
			const store = makeStore(true);
			const catalog = buildCaseTypeMap(doc);
			for (const caseType of catalog.keys())
				await store.applySchemaChange({
					appId: APP_ID,
					caseType,
					caseTypeSchemas: catalog,
				});
			const db = dbHandle.db as unknown as Kysely<Database>;
			const household = "selected-household",
				member = "selected-member";
			for (const [caseId, type] of [
				[household, "household"],
				[member, "member"],
				["worker", "commcare-user"],
			] as const)
				await store.insert({
					appId: APP_ID,
					row: {
						case_id: caseId,
						case_type: type,
						case_name: type,
						status: "open",
						properties: type === "commcare-user" ? { hq_user_id: ACTOR } : {},
						...(type === "member" && { parent_case_id: household }),
					},
				});
			const selected =
				doc.modules[moduleUuid].caseType === "member" ? member : household;
			const advanced = id.startsWith("hq-advanced/");
			const origin = advanced ? household : selected;

			for (const [caseId, type] of [
				["district-a", "district"],
				["district-b", "district"],
				["outreach-a", "outreach"],
			] as const)
				await sql`INSERT INTO cases(app_id,project_id,case_id,case_type,case_name,status,opened_on,modified_on,owner_id,properties) VALUES(${APP_ID},${PROJECT},${caseId},${type},${caseId},'open',now(),now(),${ACTOR},'{"contact":"keep"}'::jsonb)`.execute(
					db,
				);
			const route = identifier.split("/");
			const lastHop = route[route.length - 1];
			let finalOrigin = origin;
			for (const [position, hop] of route.slice(0, -1).entries()) {
				const waypoint = `waypoint-${position}`;
				await sql`INSERT INTO cases(app_id, project_id, case_id, case_type, case_name, status, opened_on, modified_on, owner_id, properties)
					VALUES (${APP_ID}, ${PROJECT}, ${waypoint}, 'waypoint', 'Waypoint', 'open', now(), now(), ${ACTOR}, '{}')`.execute(
					db,
				);
				await db
					.insertInto("case_indices")
					.values({
						case_id: finalOrigin,
						ancestor_id: waypoint,
						target_case_type: "waypoint",
						identifier: hop,
						relationship: "child",
						depth: 1,
					})
					.execute();
				finalOrigin = waypoint;
			}
			const connect = async (caseId: string, caseType: string) => {
				await db
					.deleteFrom("case_indices")
					.where("case_id", "=", finalOrigin)
					.where("identifier", "=", lastHop)
					.execute();
				await db
					.insertInto("case_indices")
					.values({
						case_id: finalOrigin,
						ancestor_id: caseId,
						target_case_type: caseType,
						identifier: lastHop,
						relationship: "child",
						depth: 1,
					})
					.execute();
			};
			const linkedDecimalSourceTypes = () => {
				const household = catalog.get("household");
				if (!household) throw new Error("Expected the imported household");
				const members = {
					name: property,
					label: proseText(property),
					data_type: "decimal" as const,
				};
				return [
					...(doc.caseTypes ?? []).filter(
						(type) => type.name !== household.name,
					),
					{
						...household,
						properties: [
							...household.properties.filter(
								(field) => field.name !== members.name,
							),
							members,
							{
								name: "retained_weight",
								label: proseText("Retained weight"),
								data_type: "decimal" as const,
							},
							{
								name: "use_reference_weight",
								label: proseText("Use reference weight"),
								data_type: "text" as const,
							},
						],
					},
				];
			};
			const submit = async (
				label: string,
				change?: () => Promise<void>,
				options: {
					omit?: boolean;
					answer?: { path: string; text: string };
					source?: BlueprintDoc;
					types?: string[];
					declaredType?: string;
					propertyType?: "time" | "text" | "int" | "date";
					decimalAnswer?: string;
					copySavedDecimal?: true;
					selectCaseWithQuery?: true;
					selectUsingPattern?: true;
					selectUsingVolatile?: true;
					forgedCalculatedText?: string;
					forgedCalculatedClass?: "number" | "string";
					omitCalculatedPrerequisite?: true;
					edited?: boolean;
					lexical?: true | "missing-witness";
					declaredRoute?: string;
					device?:
						| ReturnType<typeof androidDevice>
						| ReturnType<typeof webAppsDevice>;
				} = {},
			) => {
				const device = options.device ?? androidDevice();
				const sourceField = Object.values(doc.fields).find(
					(field) =>
						field.id === path.split("/").at(-1) &&
						doc.fieldParent[field.uuid] === form,
				);
				if (
					!sourceField ||
					(sourceField.kind !== "text" &&
						sourceField.kind !== "int" &&
						sourceField.kind !== "date")
				)
					throw new Error(
						"Expected the retained text, integer or date question",
					);
				const { types } = options;
				const { androidApp: _androidApp, ...convertedField } = sourceField;
				const scoped: BlueprintDocShape = {
					...(options.source ?? doc),
					...((options.omit ||
						options.decimalAnswer !== undefined ||
						options.copySavedDecimal) && {
						fields: {
							...doc.fields,
							[sourceField.uuid]: options.copySavedDecimal
								? {
										...convertedField,
										kind: "hidden",
										calculate: ifExpr(
											eq(
												term({
													kind: "form-case",
													caseType: "household",
													property: "use_reference_weight",
												}),
												term(literal("yes")),
											),
											term(literal(21.5)),
											term({
												kind: "form-case",
												caseType: "household",
												property: "retained_weight",
											}),
										),
									}
								: options.decimalAnswer === undefined
									? { ...sourceField, relevant: matchNone() }
									: { ...convertedField, kind: "decimal" },
						},
					}),
					...(types && {
						caseTypes: doc.caseTypes?.map((type) =>
							type.name !==
							(advanced ? "household" : doc.modules[moduleUuid].caseType)
								? type
								: {
										...type,
										relations: [
											...(type.relations ?? []),
											...types.map((targetType) => ({
												identifier: route[0],
												targetType,
											})),
										],
									},
						),
					}),
				};
				const declaredRoute = options.declaredRoute;
				if (declaredRoute !== undefined) {
					const targetForm = scoped.forms[form];
					scoped.forms = {
						...scoped.forms,
						[form]: {
							...targetForm,
							caseOperations: targetForm.caseOperations?.map((op) => ({
								...op,
								writes: op.writes?.map((write) =>
									write.fromLinkedRecord && write.via?.length === 1
										? {
												...write,
												fromLinkedRecord: undefined,
												via: [
													{ ...write.via[0], throughCaseType: declaredRoute },
												],
											}
										: write,
								),
							})),
						},
					};
				}

				if (options.edited)
					scoped.forms = {
						...doc.forms,
						[form]: {
							...doc.forms[form],
							caseOperations: doc.forms[form].caseOperations?.map((op) => ({
								...op,
								writes: op.writes?.map((write) =>
									write.fromLinkedRecord
										? { ...write, onlyIfChanged: true as const }
										: write,
								),
							})),
						},
					};
				if (options.decimalAnswer !== undefined || options.copySavedDecimal)
					scoped.caseTypes = linkedDecimalSourceTypes();
				if (options.declaredType)
					scoped.caseTypes = [
						...(scoped.caseTypes ?? []),
						{
							name: options.declaredType,
							properties: [
								{
									name: property,
									label: proseText(property),
									data_type: options.propertyType ?? "time",
								},
							],
						},
					];
				if (options.selectCaseWithQuery) {
					const field = scoped.fields[sourceField.uuid];
					if (field?.kind !== "hidden")
						throw new Error("Expected a Hidden Value for the saved case copy.");
					const parsed = parseFormExpressionForSlot(
						settledCopyOf(scoped),
						{ entity: "field", uuid: field.uuid, slot: "calculate" },
						"if(#household/use_reference_weight = 'yes', 21.5, instance('casedb')/casedb/case[@case_type = 'household'][@case_id = #household/case_id]/retained_weight)",
						"unavailable",
					);
					if (!parsed.ok || !parsed.expression)
						throw new Error(JSON.stringify(parsed));
					scoped.fields = {
						...scoped.fields,
						[field.uuid]: { ...field, calculate: parsed.expression },
					};
				}
				if (options.selectUsingPattern) {
					const field = scoped.fields[sourceField.uuid];
					if (field?.kind !== "hidden") throw new Error("Expected a case copy");
					scoped.fields = {
						...scoped.fields,
						[field.uuid]: {
							...field,
							calculate: ifExpr(
								matchesPattern(
									term({
										kind: "form-case",
										caseType: "household",
										property: "use_reference_weight",
									}),
									"^y(?:es)$",
								),
								term(literal(21.5)),
								term({
									kind: "form-case",
									caseType: "household",
									property: "retained_weight",
								}),
							),
						},
					};
				}
				if (options.selectUsingVolatile) {
					const field = scoped.fields[sourceField.uuid];
					if (field?.kind !== "hidden") throw new Error("Expected a case copy");
					const parsed = parseFormExpressionForSlot(
						settledCopyOf(scoped),
						{ entity: "field", uuid: field.uuid, slot: "calculate" },
						"if(format-date(now(), '%Y') = '2046' and random() >= 0 and string-length(uuid(4)) = 4 and starts-with(encrypt-string('proof', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'AES'), 'D'), 21.5, #household/retained_weight)",
						"unavailable",
					);
					if (!parsed.ok || !parsed.expression)
						throw new Error(JSON.stringify(parsed));
					scoped.fields = {
						...scoped.fields,
						[field.uuid]: { ...field, calculate: parsed.expression },
					};
				}
				const prerequisite = testUuid("case-copy-reference-prerequisite");
				if (options.omitCalculatedPrerequisite) {
					const field = scoped.fields[sourceField.uuid];
					if (field?.kind !== "hidden") throw new Error("Expected a case copy");
					scoped.fields = {
						...scoped.fields,
						[prerequisite]: {
							uuid: prerequisite,
							id: "reference_choice",
							kind: "hidden",
							calculate: term({
								kind: "form-case",
								caseType: "household",
								property: "use_reference_weight",
							}),
						},
						[field.uuid]: {
							...field,
							calculate: ifExpr(
								eq(term(formField(prerequisite)), term(literal("yes"))),
								term(literal(21.5)),
								term({
									kind: "form-case",
									caseType: "household",
									property: "retained_weight",
								}),
							),
						},
					};
					scoped.fieldParent = {
						...scoped.fieldParent,
						[prerequisite]: form,
					};
					scoped.fieldOrder = {
						...scoped.fieldOrder,
						[form]: [...(scoped.fieldOrder[form] ?? []), prerequisite],
					};
				}
				const scopedDoc = settledCopyOf(scoped);
				if (options.copySavedDecimal)
					expect(runValidation(scopedDoc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual(
						[],
					);
				const entry = testUuid(id + label);
				const restore = await store.readDeviceCaseDatabase({
					appId: APP_ID,
					restoreScope: { ownerIds: [ACTOR] },
				});
				const aliasId = "2013-03-09T06:30:09.007+03";
				const selectedId =
					options.lexical && selected === finalOrigin ? aliasId : selected;
				const snapshot = options.lexical
					? {
							...restore,
							rows: restore.rows.map((row) =>
								row.case_id === finalOrigin
									? {
											...row,
											case_id: aliasId,
											deviceReceivedCaseId: finalOrigin,
										}
									: row,
							),
							indices: restore.indices.map((edge) => ({
								...edge,
								...(edge.ancestor_id === finalOrigin && {
									ancestor_id: aliasId,
								}),
								...(edge.case_id === finalOrigin && {
									case_id: aliasId,
									...(edge.identifier === lastHop && {
										ancestor_id: "district-a",
										target_case_type: "district",
									}),
								}),
							})),
						}
					: restore;
				const aliasLinks =
					options.lexical === "missing-witness"
						? {}
						: options.lexical
							? await readAliasLinkWitnesses(store, APP_ID, snapshot)
							: undefined;
				const choices = formCaseSelections(doc, form).map((selection) => ({
					selection: selection.uuid,
					caseId: selection.caseType === "member" ? member : household,
				}));
				const ready = entrySessionData(doc, form, {
					appId: APP_ID,
					entryKey: entry,
					caseDatabase: snapshot,
					session: IDENTITY.session,
					boundCases: [],
					menuSelections: {},
					entryChoices: choices.map((row) => ({
						selectionUuid: row.selection,
						caseId: row.caseId,
						caseName: row.caseId,
					})),
				});
				const audience = {
					app: APP_ID,
					project: PROJECT,
					actor: ACTOR,
					worker: ACTOR,
					session: "session",
					persona: null,
					device,
					module: moduleUuid,
					form,
					entry,
					run: ENTRY_KEY,
					revision: 0,
					blueprintDigest: "0".repeat(64),
				};
				const secret = "synthetic retained linked write";
				const signed = await signFormOpening(secret, audience, {
					cases: openingCaseData(snapshot),
					lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
					choices,
					primaryCaseIds: [selectedId],
					...(aliasLinks && { aliasLinks, submittedCaseIds: [aliasId] }),
					datums: { ...ready.datumsByRef },
					resolvedEntries: { ...ready.resolvedEntryValues },
					sessionData: { ...ready.data },
					complete: true,
				});
				if (change) await change();
				let submitted: ReturnType<FormEngine["computeSubmissionMutation"]>;
				if (options.copySavedDecimal) {
					/* A copied numeric Hidden Value is checked only by replaying
					 * the worker history the running entry recorded. */
					const clock =
						options.selectUsingVolatile &&
						vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2046, 5, 1));
					try {
						submitted = await recordWorkerSubmission({
							doc: scopedDoc,
							form,
							entry,
							device,
							caseDatabase: snapshot,
							caseId: selectedId,
							entryChoices: choices.map((row) => ({
								selectionUuid: row.selection,
								caseId: row.caseId,
								caseName: row.caseId,
							})),
							heldEntryValues: ready.resolvedEntryValues,
						});
					} finally {
						if (clock) clock.mockRestore();
					}
				} else {
					const input = buildEngineInput(scopedDoc, form, null);
					if (!input) throw new Error("Missing imported form");
					const engine = new FormEngine(
						input,
						doc.modules[moduleUuid].caseType,
						undefined,
						IDENTITY,
						null,
						snapshot,
						{ device, sessionData: ready.data },
					);
					if (!options.omit)
						engine.setValue(
							options.answer?.path ?? path,
							options.answer?.text ?? options.decimalAnswer ?? String(answer),
						);
					submitted = engine.computeSubmissionMutation({
						caseIds: [selectedId],
						entryKey: entry,
					});
				}
				if (options.selectUsingVolatile) {
					const names =
						submitted.operationAnswers?.workerHistory?.reads.flatMap(
							({ values }) => values.map(({ name }) => name),
						) ?? [];
					expect(names.slice(0, 4)).toEqual([
						"now",
						"random",
						"uuid",
						"encrypt-iv",
					]);
					expect(new Set(names)).toEqual(
						new Set(["now", "random", "uuid", "encrypt-iv"]),
					);
				}
				const mutation =
					options.forgedCalculatedText === undefined ||
					!submitted.operationAnswers
						? submitted
						: {
								...submitted,
								operationAnswers: {
									...submitted.operationAnswers,
									root: submitted.operationAnswers.root.map((entry) =>
										entry.fieldUuid === sourceField.uuid
											? {
													...entry,
													value: options.forgedCalculatedText ?? "",
													calculatedClass:
														options.forgedCalculatedClass ??
														("string" as const),
												}
											: options.omitCalculatedPrerequisite &&
													entry.fieldUuid === prerequisite
												? {
														fieldUuid: prerequisite,
														value: "",
														absent: true as const,
													}
												: entry,
									),
								},
							};
				const projection = validateCaptureSubmissionProjection(mutation);
				const built = await buildCaseOperationProgramWithRuntime({
					device,
					blueprint: scopedDoc,
					mutation,
					projection,
					identity: IDENTITY,
					opening: await verifyFormOpening(secret, audience, signed),
				});
				if (declaredRoute !== undefined) {
					await store.applySchemaChange({
						appId: APP_ID,
						caseType: declaredRoute,
						caseTypeSchemas: buildCaseTypeMap(scopedDoc),
					});
				}
				try {
					return await store.applySubmission(
						submissionEnvelopeArgs(mutation, APP_ID, {
							...built,
							submissionReceipt: {
								...buildSubmissionReceiptIdentity({
									appId: APP_ID,
									identity: IDENTITY,
									mutation,
									projection,
								}),
								expectedAppMutationSeq: 0,
								blueprintDigest: audience.blueprintDigest,
							},
						}),
					);
				} finally {
					if (declaredRoute !== undefined)
						await db
							.deleteFrom("case_type_schemas")
							.where("app_id", "=", APP_ID)
							.where("case_type", "=", declaredRoute)
							.execute();
				}
			};
			await expect(submit("missing")).rejects.toBeInstanceOf(
				SubmissionRejectedError,
			);
			await expect(
				submit("missing-omitted", undefined, { omit: true }),
			).rejects.toBeInstanceOf(SubmissionRejectedError);
			await connect("district-a", "district");
			const omitted = await submit("omitted", undefined, { omit: true });
			expect(
				omitted.caseDatabasePatch?.rows.find(
					(row) => row.case_id === "district-a",
				)?.properties,
			).toEqual({ contact: "keep" });
			expect(
				await db
					.selectFrom("case_type_schemas")
					.select("case_type")
					.where("case_type", "=", "district")
					.execute(),
			).toEqual([]);

			await db
				.updateTable("cases")
				.set({ properties: JSON.stringify({ [property]: { invalid: true } }) })
				.where("case_id", "=", "district-a")
				.execute();
			await expect(submit("incompatible")).rejects.toThrow("different kind");
			expect(
				await db
					.selectFrom("case_type_schemas")
					.select("case_type")
					.where("case_type", "=", "district")
					.execute(),
			).toEqual([]);
			await db
				.updateTable("cases")
				.set({ properties: JSON.stringify({ contact: "keep" }) })
				.where("case_id", "=", "district-a")
				.execute();
			// The index declares outreach, while the row it names is a district.
			await connect("district-a", "outreach");
			const repointed = await submit(
				"repoint",
				() => connect("district-b", "district"),
				route.length === 1 && ["parent", "host"].includes(lastHop)
					? {
							types: ["outreach"],
							declaredRoute: "outreach",
							declaredType: "outreach",
							propertyType: advanced ? "date" : "int",
						}
					: { types: ["household", "outreach"] },
			);
			expect(
				repointed.caseDatabasePatch?.rows.find(
					(row) => row.case_id === "district-a",
				)?.properties,
			).toEqual({
				contact: "keep",
				[property]: answer,
			});
			expect(
				(
					await db
						.selectFrom("cases")
						.select("properties")
						.where("case_id", "=", "district-b")
						.executeTakeFirstOrThrow()
				).properties,
			).toEqual({ contact: "keep" });
			// Reset the first row so a later misdirected save is distinguishable.
			await db
				.updateTable("cases")
				.set({ properties: JSON.stringify({ contact: "keep" }) })
				.where("case_id", "=", "district-a")
				.execute();
			await expect(
				submit("lost-access", async () => {
					await connect("district-a", "district");
					await db
						.updateTable("cases")
						.set({ owner_id: "other-worker" })
						.where("case_id", "=", "district-b")
						.execute();
				}),
			).rejects.toBeInstanceOf(SubmissionRejectedError);
			await db
				.updateTable("cases")
				.set({ owner_id: ACTOR })
				.where("case_id", "=", "district-b")
				.execute();
			await connect("district-b", "district");
			await expect(
				submit("changed-type", async () => {
					await db
						.updateTable("cases")
						.set({ case_type: "outreach" })
						.where("case_id", "=", "district-b")
						.execute();
				}),
			).rejects.toBeInstanceOf(SubmissionRejectedError);
			await db
				.updateTable("cases")
				.set({ case_type: "district" })
				.where("case_id", "=", "district-b")
				.execute();
			await connect("district-b", "district");
			if (!advanced) {
				await expect(
					submit("received-linked-alias-absent-at-open", undefined, {
						lexical: "missing-witness",
					}),
				).rejects.toMatchObject({
					rejection: { reason: "missing-connection" },
				});
				const held = await submit("received-linked-alias", undefined, {
					lexical: true,
				});
				expect(
					held.caseDatabasePatch?.rows.find(
						(row) => row.case_id === "district-a",
					)?.properties[property],
				).toEqual(answer);
				await expect(
					submit(
						"received-linked-alias-repointed",
						() => connect("outreach-a", "district"),
						{ lexical: true },
					),
				).rejects.toBeInstanceOf(SubmissionRejectedError);
				await connect("district-b", "district");
				const linked = await db
					.selectFrom("cases")
					.select(["case_id", "properties"])
					.where("case_id", "in", ["district-a", "district-b", "outreach-a"])
					.orderBy("case_id")
					.execute();
				expect(linked).toEqual([
					{
						case_id: "district-a",
						properties: { contact: "keep", [property]: answer },
					},
					{ case_id: "district-b", properties: { contact: "keep" } },
					{ case_id: "outreach-a", properties: { contact: "keep" } },
				]);
				// The remaining controls use district-a as an untouched decoy.
				await db
					.updateTable("cases")
					.set({ properties: JSON.stringify({ contact: "keep" }) })
					.where("case_id", "=", "district-a")
					.execute();
			}
			await db
				.updateTable("cases")
				.set({ case_type: "  district  " })
				.where("case_id", "=", "district-b")
				.execute();
			const padded = await submit("restored-type-spelling");
			expect(
				padded.caseDatabasePatch?.rows.find(
					(row) => row.case_id === "district-b",
				),
			).toMatchObject({
				case_type: "  district  ",
				properties: { contact: "keep", [property]: answer },
			});
			const deviceCase = caseDatabaseXPathInstance(
				padded.caseDatabasePatch ?? null,
			)
				.root()
				.children("casedb")[0]
				?.children("case")
				.find(
					(node) => node.attributes("case_id")[0]?.value() === "district-b",
				);
			expect(deviceCase?.attributes("case_type")[0]?.value()).toBe("district");
			expect(
				await db
					.selectFrom("cases")
					.select("case_type")
					.where("case_id", "=", "district-b")
					.executeTakeFirstOrThrow(),
			).toEqual({
				case_type: "  district  ",
			});
			await db
				.updateTable("cases")
				.set({ case_type: "district" })
				.where("case_id", "=", "district-b")
				.execute();

			for (const [caseId, type] of [
				["district-b", "district"],
				["outreach-a", "outreach"],
			] as const) {
				await connect(caseId, "district");
				const applied = await submit(caseId);
				expect(
					applied.caseDatabasePatch?.rows.find((row) => row.case_id === caseId)
						?.properties[property],
				).toEqual(answer);
				expect(
					(
						await db
							.selectFrom("cases")
							.select("properties")
							.where("case_id", "=", caseId)
							.executeTakeFirstOrThrow()
					).properties,
				).toEqual({ contact: "keep", [property]: answer });
				expect(
					await findCaseTypeSchemaRetirementFindings(
						db,
						APP_ID,
						editDoc(doc, (draft) => {
							draft.caseTypes = [
								...(doc.caseTypes ?? []),
								...(type === "outreach"
									? [{ name: "district", properties: [] }]
									: []),
							];
						}),
					),
				).toEqual([]);
				// Synchronize after this type joins the blueprint. Its previously
				// learned declaration survives, and the normal drift scanner agrees.
				const adopted = { name: type, properties: [] };
				await store.applySchemaChange({
					appId: APP_ID,
					caseType: type,
					caseTypeSchemas: new Map([...catalog, [type, adopted]]),
				});
				await expect(
					submit(`${caseId}schema-drift`, undefined, { declaredType: type }),
				).rejects.toBeInstanceOf(SchemaNotSyncedError);
				const synced = await db
					.selectFrom("case_type_schemas")
					.select(["linked_properties", "linked_only"])
					.where("case_type", "=", type)
					.executeTakeFirstOrThrow();
				expect(synced).toEqual({
					linked_properties: [property],
					linked_only: false,
				});
				expect(
					await computeSchemaDrift(
						db,
						APP_ID,
						editDoc(doc, (draft) => {
							draft.caseTypes = [...(doc.caseTypes ?? []), adopted];
						}),
					),
				).toEqual([]);
				await expect(
					sql`UPDATE case_type_schemas SET schema = jsonb_set(schema,'{properties}','{}'::jsonb) WHERE app_id=${APP_ID} AND case_type=${type}`.execute(
						db,
					),
				).rejects.toThrow("linked_case_properties_declared");

				await db
					.updateTable("cases")
					.set({
						properties: JSON.stringify({
							contact: "keep",
							[property]: "retained text from before the type change",
						}),
					})
					.where("case_id", "=", caseId)
					.execute();
				await submit(`${caseId}replace-retained-text`);
				const repaired = await db
					.selectFrom("cases")
					.select("properties")
					.where("case_id", "=", caseId)
					.executeTakeFirstOrThrow();
				expect(repaired.properties).toMatchObject({
					contact: "keep",
					[property]: answer,
				});
				const decoy = await db
					.selectFrom("cases")
					.select("properties")
					.where("case_id", "=", "district-a")
					.executeTakeFirstOrThrow();
				expect(decoy.properties).not.toHaveProperty(property);
			}
			if (typeof answer === "number") {
				const type = {
					name: "district-text",
					properties: [
						{
							name: property,
							label: proseText(property),
							data_type: "text" as const,
						},
					],
				};
				await store.applySchemaChange({
					appId: APP_ID,
					caseType: type.name,
					caseTypeSchemas: new Map([[type.name, type]]),
				});
				await store.insert({
					appId: APP_ID,
					row: {
						case_id: "text-row",
						case_type: type.name,
						case_name: "District",
						status: "open",
						properties: { [property]: "07" },
					},
				});
				await connect("text-row", type.name);
				for (const edited of [true, false]) {
					const applied = await submit(`text-number-${edited}`, undefined, {
						declaredType: type.name,
						propertyType: "text",
						edited,
					});
					expect(
						applied.caseDatabasePatch?.rows.find(
							(row) => row.case_id === "text-row",
						)?.properties[property],
					).toBe(edited ? "07" : "7");
				}
				const numericType = {
					...type,
					name: "district-number",
					properties: [{ ...type.properties[0], data_type: "int" as const }],
				};
				await store.applySchemaChange({
					appId: APP_ID,
					caseType: numericType.name,
					caseTypeSchemas: new Map([[numericType.name, numericType]]),
				});
				// Stored as text on an earlier type, then kept when HQ retyped the case.
				await sql`update cases set case_type=${numericType.name},properties=${JSON.stringify({ [property]: "007" })}::jsonb
					where app_id=${APP_ID} and case_id='text-row'`.execute(db);
				await connect("text-row", numericType.name);
				for (const edited of [true, false]) {
					const applied = await submit(`numeric-retype-${edited}`, undefined, {
						declaredType: numericType.name,
						propertyType: "int",
						edited,
					});
					expect(
						applied.caseDatabasePatch?.rows.find(
							(row) => row.case_id === "text-row",
						)?.properties[property],
					).toBe(edited ? "007" : answer);
				}
				await sql`update cases set properties=${JSON.stringify({ [property]: "blue" })}::jsonb
					where app_id=${APP_ID} and case_id='text-row'`.execute(db);
				const replaced = await submit("numeric-retype-replacement", undefined, {
					declaredType: numericType.name,
					propertyType: "int",
					edited: true,
				});
				expect(
					replaced.caseDatabasePatch?.rows.find(
						(row) => row.case_id === "text-row",
					)?.properties[property],
				).toBe(answer);
			}
			if (id === "hq-advanced/first-load-writes-through-an-unbound-parent") {
				const source = await readLinkedExample(
					id,
					APP_ID,
					undefined,
					undefined,
					"hq-advanced/advanced-inline-search-with-an-excluded-prompt",
				);
				expect(source.modules[moduleUuid].heldKind).toBe("advanced");
				expect(source.modules[moduleUuid].caseSearchConfig).toMatchObject({
					formsReadSearch: true,
				});
				expect(
					loadedSearchModules(
						entryDatumSupplies(source, {
							kind: "form",
							module: moduleUuid,
							form,
						}),
					),
				).toEqual([]);
				const question = Object.values(source.fields).find(
					({ id }) => id === "visited_on",
				);
				if (question?.kind !== "date")
					throw new Error("Expected the retained visit date question.");
				const edit = mutationCommitVerdict(
					source,
					[
						{
							kind: "updateField",
							uuid: question.uuid,
							targetKind: "date",
							patch: { label: proseText("Visit date for the linked case") },
						},
					],
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
				const selection = "district-advanced-search";
				await store.insert({
					appId: APP_ID,
					row: {
						case_id: selection,
						case_type: "district",
						case_name: "District",
						status: "open",
						properties: {},
					},
				});
				await connect(selection, "district");
				const updated = await submit(
					"advanced-search-keeps-restored-choice",
					undefined,
					{
						source: edit.nextDoc,
						device: webAppsDevice(),
						answer: { path, text: "2027-02-01" },
					},
				);
				expect(
					updated.caseDatabasePatch?.rows.find(
						(row) => row.case_id === selection,
					)?.properties[property],
				).toBe("2027-02-01");
			}
			if (
				id === "hq-case-management/write-through-user-then-parent" ||
				id === "hq-advanced/first-load-writes-through-an-unbound-parent"
			) {
				for (const facet of [
					"name",
					"owner_id",
					"external_id",
					"location_id",
					"hq_user_id",
				] as const) {
					const target = `reached-${facet}`;
					await sql`INSERT INTO cases(app_id,project_id,case_id,case_type,case_name,status,opened_on,modified_on,owner_id,properties)
						VALUES(${APP_ID},${PROJECT},${target},'area',${target},'open',now(),now(),${ACTOR},'{"contact":"keep"}')`.execute(
						db,
					);
					await connect(target, "area");
					const source = await readLinkedExample(
						id,
						APP_ID,
						`${identifier}/${facet}`,
					);
					await submit(`linked-${facet}`, undefined, { source });
					const reached = await db
						.selectFrom("cases")
						.select([
							"case_name",
							"owner_id",
							"external_id",
							"location_id",
							"properties",
						])
						.where("app_id", "=", APP_ID)
						.where("case_id", "=", target)
						.executeTakeFirstOrThrow();
					expect(reached).toMatchObject({
						case_name: facet === "name" ? String(answer) : target,
						owner_id: facet === "owner_id" ? String(answer) : ACTOR,
						external_id:
							facet === "external_id" || facet === "hq_user_id"
								? String(answer)
								: null,
						location_id: facet === "location_id" ? String(answer) : null,
					});
					expect(reached.properties).toEqual({
						contact: "keep",
						...(facet === "hq_user_id" && { hq_user_id: String(answer) }),
					});
				}
				const nameQuestion = advanced ? "/data/notes" : path;
				const linkedName = "reached-name";
				await connect(linkedName, "area");
				const destinations = [[`${identifier}/name`, linkedName]];
				if (!advanced) destinations.push(["name", selected]);
				for (const [destination, reachedId] of destinations) {
					const source = await readLinkedExample(
						id,
						APP_ID,
						destination,
						nameQuestion,
					);
					expect(
						Object.values(source.fields).find(
							(field) =>
								source.fieldParent[field.uuid] === form &&
								`/data/${field.id}` === nameQuestion,
						),
					).toMatchObject({ caseNameUsesSavedValidation: true });
					const changed = await submit(`blank-name-${destination}`, undefined, {
						source,
						answer: { path: nameQuestion, text: "  " },
					});
					expect(
						changed.caseDatabasePatch?.rows.find(
							(row) => row.case_id === reachedId,
						)?.case_name,
					).toBe("");
					const stored = await db
						.selectFrom("cases")
						.select("case_name")
						.where("app_id", "=", APP_ID)
						.where("case_id", "=", reachedId)
						.executeTakeFirstOrThrow();
					expect(stored.case_name).toBe("");
				}
				const decimalCaseTypes = linkedDecimalSourceTypes();
				await store.applySchemaChange({
					appId: APP_ID,
					caseType: "household",
					caseTypeSchemas: buildCaseTypeMap(
						editDoc(doc, (draft) => {
							draft.caseTypes = decimalCaseTypes;
						}),
					),
				});
				const decimalTarget = "decimal-district";
				await sql`insert into cases(app_id,project_id,case_id,case_type,case_name,status,opened_on,modified_on,owner_id,properties)
					values(${APP_ID},${PROJECT},${decimalTarget},'district_decimal','District','open',now(),now(),${ACTOR},'{"contact":"keep"}'::jsonb)`.execute(
					db,
				);
				await connect(decimalTarget, "district_decimal");
				for (const decimal of ["7.5", "8.25"]) {
					const applied = await submit(`decimal-${decimal}`, undefined, {
						decimalAnswer: decimal,
					});
					expect(
						applied.caseDatabasePatch?.rows.find(
							(row) => row.case_id === decimalTarget,
						)?.properties[property],
					).toBe(decimal);
				}
				const copyTarget = "copied-decimal";
				await sql`insert into cases(app_id,project_id,case_id,case_type,case_name,status,opened_on,modified_on,owner_id,properties)
					values(${APP_ID},${PROJECT},${copyTarget},'copied_decimal','District','open',now(),now(),${ACTOR},'{"contact":"keep"}'::jsonb)`.execute(
					db,
				);
				await connect(copyTarget, "copied_decimal");
				for (const [saved, useReference, expected] of [
					["007", "no", "007"],
					["blue", "no", "blue"],
					["blue", "yes", "21.5"],
				]) {
					await sql`update cases set properties = properties || ${JSON.stringify({ retained_weight: saved, use_reference_weight: useReference })}::jsonb
						where app_id = ${APP_ID} and case_id = ${household}`.execute(db);
					await submit(`copied-decimal-${saved}-${useReference}`, undefined, {
						copySavedDecimal: true,
					});
					await submit(`queried-decimal-${saved}-${useReference}`, undefined, {
						copySavedDecimal: true,
						selectCaseWithQuery: true,
					});
					await submit(`pattern-decimal-${saved}-${useReference}`, undefined, {
						copySavedDecimal: true,
						selectUsingPattern: true,
					});
					const persisted = await db
						.selectFrom("cases")
						.select("properties")
						.where("case_id", "=", copyTarget)
						.executeTakeFirstOrThrow();
					expect(persisted.properties).toEqual({
						contact: "keep",
						[property]: expected,
					});
				}
				await submit("worker-held-clock-and-entropy", undefined, {
					copySavedDecimal: true,
					selectUsingVolatile: true,
				});
				expect(
					(
						await db
							.selectFrom("cases")
							.select("properties")
							.where("case_id", "=", copyTarget)
							.executeTakeFirstOrThrow()
					).properties[property],
				).toBe("21.5");
				// The saved copy exists in this same signed record, but the
				// committed guard selected the 21.5 branch.
				await expect(
					submit("forged-copy-from-untaken-branch", undefined, {
						copySavedDecimal: true,
						forgedCalculatedText: "blue",
					}),
				).rejects.toThrow(
					"This form’s earlier answers or calculated values no longer match.",
				);
				await expect(
					submit("forged-absence-of-calculated-prerequisite", undefined, {
						copySavedDecimal: true,
						forgedCalculatedText: "blue",
						omitCalculatedPrerequisite: true,
					}),
				).rejects.toThrow(
					"This form’s earlier answers or calculated values no longer match.",
				);
				await sql`update cases set properties = properties || ${JSON.stringify({
					retained_weight: "007",
					use_reference_weight: "no",
				})}::jsonb where app_id = ${APP_ID} and case_id = ${household}`.execute(
					db,
				);
				await expect(
					submit("forged-number-for-saved-text", undefined, {
						copySavedDecimal: true,
						forgedCalculatedText: "007",
						forgedCalculatedClass: "number",
					}),
				).rejects.toThrow(
					"This form’s earlier answers or calculated values no longer match.",
				);
				expect(
					(
						await db
							.selectFrom("cases")
							.select("properties")
							.where("case_id", "=", copyTarget)
							.executeTakeFirstOrThrow()
					).properties,
				).toEqual({ contact: "keep", [property]: "21.5" });
			}
		},
		20_000,
	);
	it("keeps the signed parent user block with omitted and present blank answers", async () => {
		const { doc, form } = parentUserWriteFixture(APP_ID);
		const middle = testUuid("parent-user-first-target");
		const terminal = testUuid("parent-user-terminal");
		const unrelated = testUuid("parent-user-unrelated-household");
		const store = makeStore(true);
		const catalog = buildCaseTypeMap(doc);
		for (const caseType of ["person", "family", "household"]) {
			await store.applySchemaChange({
				appId: APP_ID,
				caseType,
				caseTypeSchemas: catalog,
			});
		}
		for (const [id, type, properties] of [
			[middle, "family", {}],
			[terminal, "household", { linked_note: "before" }],
			[unrelated, "household", { linked_note: "unrelated" }],
		] as const) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: id,
					case_type: type,
					case_name: type,
					status: "open",
					properties,
				},
			});
		}
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: SESSION_CASE,
				case_type: "person",
				case_name: "Person",
				status: "open",
				parent_case_id: middle,
				properties: { local_note: "before" },
			},
		});
		const db = dbHandle.db as unknown as Kysely<Database>;
		await db
			.insertInto("case_indices")
			.values({
				case_id: middle,
				ancestor_id: terminal,
				target_case_type: "household",
				identifier: "user",
				relationship: "child",
				depth: 1,
			})
			.execute();
		await sql`UPDATE cases SET modified_on = '2024-01-01T00:00:00Z' WHERE app_id = ${APP_ID}`.execute(
			db,
		);
		const snapshot = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const read = async (type: string, id: string) =>
			(
				await store.query({
					appId: APP_ID,
					caseType: type,
					reading: SEARCH_READING,
				})
			).find((row) => row.case_id === id);
		const apply = async (
			entryKey: string,
			mode: string,
			answer: string,
			cases: typeof snapshot,
			without?: "opening" | "route-types",
			blueprint = doc,
		) => {
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device: webAppsDevice(),
				module: doc.moduleOrder[0],
				form,
				entry: entryKey,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "synthetic parent user opening key";
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData(cases),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [SESSION_CASE],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			const input = buildEngineInput(blueprint, form, null);
			if (!input) throw new Error("Expected the parent user form");
			const engine = new FormEngine(input);
			engine.setValue("/data/mode", mode);
			if (mode === "show") engine.setValue("/data/note", answer);
			const mutation = engine.computeSubmissionMutation({
				caseIds: [SESSION_CASE],
				entryKey,
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint,
				mutation,
				projection,
				identity: IDENTITY,
				opening:
					without === "opening"
						? undefined
						: await verifyFormOpening(secret, audience, signed),
			});
			const program = built.program;
			const supplied =
				without === "route-types" && program
					? {
							...built,
							program: {
								...program,
								operations: program.operations.map((step) => ({
									...step,
									parentUserCaseTypes: undefined,
								})),
							},
						}
					: built;
			return store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...supplied,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: audience.blueprintDigest,
					},
				}),
			);
		};
		const id = (name: string) => testUuid(`parent-user-submission-${name}`);
		for (const [label, broken] of [
			[
				"missing-first",
				{
					...snapshot,
					indices: snapshot.indices.filter(
						(edge) => edge.case_id !== SESSION_CASE,
					),
				},
			],
			[
				"missing-intermediate",
				{
					...snapshot,
					rows: snapshot.rows.filter((row) => row.case_id !== middle),
				},
			],
			[
				"missing-second",
				{
					...snapshot,
					indices: snapshot.indices.filter((edge) => edge.case_id !== middle),
				},
			],
			[
				"missing-terminal",
				{
					...snapshot,
					rows: snapshot.rows.filter((row) => row.case_id !== terminal),
				},
			],
		] as const) {
			await expect(apply(id(label), "omit", "", broken)).rejects.toBeInstanceOf(
				SubmissionRejectedError,
			);
			expect((await read("person", SESSION_CASE))?.properties.local_note).toBe(
				"before",
			);
			expect((await read("household", terminal))?.properties.linked_note).toBe(
				"before",
			);
		}
		for (const missing of ["opening", "route-types"] as const) {
			await expect(
				apply(id(missing), "show", "must not write", snapshot, missing),
			).rejects.toThrow(
				"Reopen the form to load the records this case change follows",
			);
			expect((await read("person", SESSION_CASE))?.properties.local_note).toBe(
				"before",
			);
			expect((await read("household", terminal))?.properties.linked_note).toBe(
				"before",
			);
		}
		// The same wire block rule applies with a single typed parent step.
		const oneStep = editDoc(doc, (doc) => {
			const parentWrite = doc.forms[form].caseOperations
				?.flatMap((op) => op.writes ?? [])
				.find((w) => w.via);
			if (!parentWrite?.via) throw new Error("Missing the linked answer");
			parentWrite.via = [parentWrite.via[0]];
		});
		const familySchema = buildCaseTypeMap(oneStep);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "family",
			caseTypeSchemas: familySchema,
		});
		const beforeParent = await read("family", middle);
		await expect(
			apply(
				id("missing typed parent"),
				"omit",
				"",
				{
					...snapshot,
					indices: snapshot.indices.filter(
						(edge) => edge.case_id !== SESSION_CASE,
					),
				},
				undefined,
				oneStep,
			),
		).rejects.toMatchObject({ rejection: { reason: "missing-connection" } });
		expect((await read("person", SESSION_CASE))?.properties.local_note).toBe(
			"before",
		);
		const parentStamp = await apply(
			id("present typed parent"),
			"omit",
			"",
			snapshot,
			undefined,
			oneStep,
		);
		expect(parentStamp.caseDatabasePatch?.rows.map((r) => r.case_id)).toContain(
			middle,
		);
		expect((await read("family", middle))?.properties).toEqual(
			beforeParent?.properties,
		);
		expect((await read("family", middle))?.modified_on).not.toEqual(
			beforeParent?.modified_on,
		);
		const before = await read("household", terminal);
		const omitted = await apply(id("omitted"), "omit", "", snapshot);
		expect(omitted.caseDatabasePatch?.rows.map((row) => row.case_id)).toContain(
			terminal,
		);
		expect((await read("household", terminal))?.properties.linked_note).toBe(
			"before",
		);
		expect((await read("household", terminal))?.modified_on).not.toEqual(
			before?.modified_on,
		);

		await db
			.updateTable("case_indices")
			.set({ ancestor_id: unrelated })
			.where("case_id", "=", middle)
			.where("identifier", "=", "user")
			.execute();
		await apply(id("held id"), "show", "from form", snapshot);
		expect((await read("household", terminal))?.properties.linked_note).toBe(
			"from form",
		);
		expect((await read("household", unrelated))?.properties.linked_note).toBe(
			"unrelated",
		);
		expect((await read("family", middle))?.properties).toEqual({});
		await apply(id("blank"), "show", "", snapshot);
		expect((await read("household", terminal))?.properties).toHaveProperty(
			"linked_note",
			"",
		);

		await db
			.updateTable("cases")
			.set({ case_type: "household" })
			.where("case_id", "=", middle)
			.execute();
		await expect(
			apply(id("current type changed"), "omit", "", snapshot),
		).rejects.toMatchObject({
			rejection: { reason: "case-type-mismatch" },
		});
		await db
			.updateTable("cases")
			.set({ case_type: "family" })
			.where("case_id", "in", [middle, terminal])
			.execute();
		await expect(
			apply(id("terminal type changed"), "omit", "", snapshot),
		).rejects.toMatchObject({
			rejection: { reason: "case-type-mismatch" },
		});
		expect((await read("person", SESSION_CASE))?.properties.local_note).toBe(
			"show",
		);
	});

	it.each([false, true])(
		"applies live repeat rows in order to the worker at opening, with condition %s",
		async (guarded) => {
			const form = testUuid("repeated-worker-form");
			const repeat = testUuid("repeated-worker-members");
			const answer = testUuid("repeated-worker-member-name");
			const showAnswer = testUuid("repeated-worker-show-member");
			const property = testUuid("repeated-worker-property");
			const gate = testUuid("repeated-worker-gate");
			const doc = buildDoc(
				{
					appId: APP_ID,
					modules: [
						{
							name: "Workers",
							forms: [
								{
									uuid: form,
									name: "Members",
									type: "survey",
									fields: [
										...(guarded
											? [f({ kind: "text", uuid: gate, id: "gate" })]
											: []),
										f({
											kind: "repeat",
											uuid: repeat,
											id: "members",
											repeat_mode: "user_controlled",
											children: [
												f({
													kind: "text",
													uuid: showAnswer,
													id: "show_member",
												}),
												f({
													kind: "text",
													uuid: answer,
													id: "member_name",
													relevant: eq(
														term(formField(showAnswer)),
														literal("yes"),
													),
												}),
											],
										}),
									],
								},
							],
						},
					],
				},
				(draft) => {
					draft.userProperties = {
						[property]: {
							uuid: property,
							slug: "visit_note",
							label: "Visit note",
						},
					};
					draft.userPropertyOrder = [property];
					draft.forms[form].caseOperations = [
						{
							uuid: OP_REPEAT,
							id: "worker",
							action: "update",
							caseType: "commcare-user",
							target: { kind: "worker-record" },
							forEach: { repeat },
							...(guarded && {
								condition: eq(term(formField(gate)), literal("yes")),
							}),
							writes: [
								{ property: "visit_note", value: term(formField(answer)) },
							],
						},
					];
				},
			);
			expect(formNeedsOpeningEvidence(doc, form)).toBe(true);
			const store = makeStore(true);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "commcare-user",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			const workerRows = () =>
				store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "commcare-user",
				});
			const apply = async (
				entryKey: string,
				rows: Awaited<ReturnType<typeof workerRows>>,
				members: readonly (string | null)[],
				save = true,
			) => {
				const audience = {
					app: APP_ID,
					project: PROJECT,
					actor: ACTOR,
					worker: ACTOR,
					session: "session",
					persona: null,
					device: webAppsDevice(),
					module: doc.moduleOrder[0],
					form,
					entry: entryKey,
					run: ENTRY_KEY,
					revision: 0,
					blueprintDigest: "0".repeat(64),
				};
				const secret = "synthetic repeat worker opening key";
				const signed = await signFormOpening(secret, audience, {
					cases: openingCaseData({ rows, indices: [] }),
					lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
					choices: [],
					primaryCaseIds: [],
					datums: {},
					resolvedEntries: {},
					sessionData: {},
					complete: true,
				});
				const opening = await verifyFormOpening(secret, audience, signed);
				const input = buildEngineInput(doc, form, null);
				if (!input) throw new Error("Expected the repeating worker survey");
				const engine = new FormEngine(input);
				if (guarded) engine.setValue("/data/gate", save ? "yes" : "no");
				for (const [index, member] of members.entries()) {
					engine.addRepeat("/data/members");
					const path = `/data/members[${index}]`;
					engine.setValue(
						`${path}/show_member`,
						member === null ? "no" : "yes",
					);
					if (member !== null) engine.setValue(`${path}/member_name`, member);
				}
				const mutation = engine.computeSubmissionMutation({ entryKey });
				expect(
					mutation.operationAnswers?.repeats[0].iterations.map((entries) =>
						entries.find((entry) => entry.fieldUuid === answer),
					),
				).toEqual(
					members.map((member) => ({
						fieldUuid: answer,
						value: member ?? "",
						...(member === null && { absent: true }),
					})),
				);
				const projection = validateCaptureSubmissionProjection(mutation);
				const built = buildCaseOperationProgramFromDoc({
					device: webAppsDevice(),
					blueprint: doc,
					mutation,
					projection,
					identity: IDENTITY,
					opening,
				});
				return store.applySubmission(
					submissionEnvelopeArgs(mutation, APP_ID, {
						...built,
						submissionReceipt: {
							...buildSubmissionReceiptIdentity({
								appId: APP_ID,
								identity: IDENTITY,
								mutation,
								projection,
							}),
							expectedAppMutationSeq: 0,
							blueprintDigest: audience.blueprintDigest,
						},
					}),
				);
			};
			const entry = (suffix: number) =>
				`11111111-1111-4111-8111-11111111111${suffix}`;
			const absentAtOpening = await workerRows();
			const skipped = await apply(entry(2), absentAtOpening, []);
			expect(skipped.operations).toEqual([]);
			expect(skipped.caseDatabasePatch?.rows).toEqual([]);
			if (guarded) {
				const inactive = await apply(
					entry(7),
					absentAtOpening,
					["first", "last"],
					false,
				);
				expect(inactive.operations).toMatchObject([
					{ executed: false },
					{ executed: false },
				]);
				expect(inactive.caseDatabasePatch?.rows).toEqual([]);
			}
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: SECOND_SESSION_CASE,
					case_type: "commcare-user",
					case_name: "Worker",
					status: "open",
					properties: { hq_user_id: ACTOR, visit_note: "before" },
				},
			});
			await expect(
				apply(entry(3), absentAtOpening, ["first", "last"]),
			).rejects.toThrow("worker's record is missing or has changed");
			expect(await workerRows()).toMatchObject([
				{
					case_id: SECOND_SESSION_CASE,
					properties: { visit_note: "before" },
				},
			]);
			const updated = await apply(entry(4), await workerRows(), [
				"first",
				"last",
			]);
			expect(updated.operations).toMatchObject([
				{ caseId: SECOND_SESSION_CASE, executed: true, iteration: 0 },
				{ caseId: SECOND_SESSION_CASE, executed: true, iteration: 1 },
			]);
			expect(updated.caseDatabasePatch?.rows).toMatchObject([
				{ case_id: SECOND_SESSION_CASE },
			]);
			expect(await workerRows()).toMatchObject([
				{
					case_id: SECOND_SESSION_CASE,
					properties: { visit_note: "last" },
				},
			]);
			await apply(entry(5), await workerRows(), ["retained", null]);
			expect(await workerRows()).toMatchObject([
				{
					case_id: SECOND_SESSION_CASE,
					properties: { visit_note: "retained" },
				},
			]);
			await apply(entry(6), await workerRows(), ["replaced", ""]);
			const [worker] = await workerRows();
			expect(worker.case_id).toBe(SECOND_SESSION_CASE);
			expect(worker.properties).toHaveProperty("visit_note", "");
		},
	);

	it("does not stamp the selected worker for a shared form with no live repeat rows", async () => {
		const { doc, shared } = sharedWorkerRepeat(false, APP_ID);
		const store = makeStore(true);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "commcare-user",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: SESSION_CASE,
				case_type: "commcare-user",
				case_name: "Worker",
				status: "open",
				properties: { hq_user_id: ACTOR, visit_note: "before" },
			},
		});
		await sql`UPDATE cases SET modified_on = '2024-01-01T00:00:00Z' WHERE app_id = ${APP_ID}`.execute(
			dbHandle.db,
		);
		const workers = () =>
			store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "commcare-user",
			});
		const baseline = await workers();
		const audience = {
			app: APP_ID,
			project: PROJECT,
			actor: ACTOR,
			worker: ACTOR,
			session: "shared-opening",
			persona: null,
			device: webAppsDevice(),
			module: doc.moduleOrder[1],
			form: shared,
			entry: ENTRY_KEY,
			run: ENTRY_KEY,
			revision: 0,
			blueprintDigest: "0".repeat(64),
		};
		const secret = "synthetic shared worker opening key";
		const signed = await signFormOpening(secret, audience, {
			cases: openingCaseData({ rows: baseline, indices: [] }),
			lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
			choices: [],
			primaryCaseIds: [SESSION_CASE],
			datums: {},
			resolvedEntries: {},
			sessionData: {},
			complete: true,
		});
		const input = buildEngineInput(doc, shared, null);
		if (!input) throw new Error("Expected the shared worker form");
		const mutation = new FormEngine(input).computeSubmissionMutation({
			caseIds: [SESSION_CASE],
			entryKey: ENTRY_KEY,
		});
		const projection = validateCaptureSubmissionProjection(mutation);
		const built = buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: doc,
			mutation,
			projection,
			identity: IDENTITY,
			opening: await verifyFormOpening(secret, audience, signed),
		});
		const result = await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, {
				...built,
				submissionReceipt: {
					...buildSubmissionReceiptIdentity({
						appId: APP_ID,
						identity: IDENTITY,
						mutation,
						projection,
					}),
					expectedAppMutationSeq: 0,
					blueprintDigest: audience.blueprintDigest,
				},
			}),
		);
		expect(result.primaryCaseIds).toEqual([SESSION_CASE]);
		expect(result.operations).toEqual([]);
		expect(await workers()).toEqual(baseline);
	});

	it.each([
		[0, "earlier write"],
		[2, "second"],
	] as const)(
		"applies a shared form's change of the worker it loads and its %i repeated worker rows in form order",
		async (rows, kept) => {
			const { doc, shared } = sharedWorkerRepeat(true, APP_ID);
			const store = makeStore(true);
			const otherProject = new PostgresCaseStore({
				projectId: "project-acceptance-other",
				actorUserId: ACTOR,
				ownerId: ACTOR,
				db: dbHandle.db as unknown as Kysely<Database>,
				sampleGenerator: new HeuristicCaseGenerator(),
			});
			// The same worker's record in another Project's app.
			const otherApp = "app-program-acceptance-other";
			await sql`
				INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
				VALUES (
					${otherApp},
					${ACTOR},
					'project-acceptance-other',
					'Another Project',
					'another project'
				)
			`.execute(dbHandle.db);
			for (const [each, appId] of [
				[store, APP_ID],
				[otherProject, otherApp],
			] as const)
				await each.applySchemaChange({
					appId,
					caseType: "commcare-user",
					caseTypeSchemas: buildCaseTypeMap(doc),
				});
			const worker = (caseId: string, hqUserId: string, appId = APP_ID) => ({
				appId,
				row: {
					case_id: caseId,
					case_type: "commcare-user",
					case_name: hqUserId,
					status: "open" as const,
					properties: { hq_user_id: hqUserId, visit_note: "before" },
				},
			});
			await store.insert(worker(SESSION_CASE, ACTOR));
			await store.insert(worker(SECOND_SESSION_CASE, "worker-2"));
			const elsewhere = "50000000-0000-0000-0000-000000000003";
			await otherProject.insert(worker(elsewhere, ACTOR, otherApp));
			const workers = () =>
				store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "commcare-user",
				});
			const baseline = await workers();
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "shared-opening",
				persona: null,
				device: webAppsDevice(),
				module: doc.moduleOrder[1],
				form: shared,
				entry: ENTRY_KEY,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "synthetic shared worker writes key";
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData({ rows: baseline, indices: [] }),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [SESSION_CASE],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			const input = buildEngineInput(doc, shared, null);
			if (!input) throw new Error("Expected the shared worker form");
			const engine = new FormEngine(input);
			for (const [index, answer] of ["first", "second"]
				.slice(0, rows)
				.entries()) {
				engine.addRepeat("/data/kids");
				engine.setValue(`/data/kids[${index}]/kid`, answer);
			}
			const mutation = engine.computeSubmissionMutation({
				caseIds: [SESSION_CASE],
				entryKey: ENTRY_KEY,
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation,
				projection,
				identity: IDENTITY,
				opening: await verifyFormOpening(secret, audience, signed),
			});
			await store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: audience.blueprintDigest,
					},
				}),
			);
			const after = new Map(
				(await workers()).map((row) => [row.case_id, row.properties]),
			);
			// The shared entry's change of the worker it loads comes first in
			// the form, then each live row's update of the same record: the
			// device and HQ keep the last value sent.
			expect(after.get(SESSION_CASE)).toHaveProperty("visit_note", kept);
			expect(after.get(SECOND_SESSION_CASE)).toHaveProperty(
				"visit_note",
				"before",
			);
			const [unrelated] = await otherProject.query({
				reading: SEARCH_READING,
				appId: otherApp,
				caseType: "commcare-user",
			});
			expect(unrelated?.case_id).toBe(elsewhere);
			expect(unrelated?.properties).toHaveProperty("visit_note", "before");
		},
	);

	it("applies a root worker update only on the committed condition to the scoped row", async () => {
		const field = testUuid("worker-condition-answer");
		const form = testUuid("worker-condition-form");
		const property = testUuid("worker-condition-property");
		const workerCaseId = SECOND_SESSION_CASE;
		const replacementId = SESSION_CASE;
		const doc = buildDoc(
			{
				appId: APP_ID,
				modules: [
					{
						name: "Worker notes",
						forms: [
							{
								uuid: form,
								name: "Review",
								type: "survey",
								fields: [f({ kind: "text", uuid: field, id: "decision" })],
							},
						],
					},
				],
			},
			(draft) => {
				draft.userProperties = {
					[property]: {
						uuid: property,
						slug: "visit_note",
						label: "Visit note",
					},
				};
				draft.userPropertyOrder = [property];
				draft.forms[form].caseOperations = [
					{
						uuid: OP_ROOT,
						id: "worker",
						action: "update",
						caseType: "commcare-user",
						target: { kind: "worker-record" },
						condition: or(
							eq(term(formField(field)), literal("save")),
							and(
								eq(term(formField(field)), literal("check")),
								eq(
									term({
										kind: "session-user-property",
										userPropertyUuid: property,
										source: "worker-record",
									}),
									literal("before"),
								),
							),
						),
						writes: [
							{ property: "visit_note", value: term(literal("updated")) },
						],
					},
				];
			},
		);
		expect(formNeedsOpeningEvidence(doc, form)).toBe(true);
		const identity = {
			...IDENTITY,
			session: {
				...IDENTITY.session,
				userPropertySlugs: { [property]: "visit_note" },
			},
		};
		const store = makeStore(true);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "commcare-user",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const apply = (
			decision: string,
			entryKey: string,
			expectedAppMutationSeq = 0,
			opening?: FormOpeningProjection,
		) => {
			const input = buildEngineInput(doc, form, null);
			if (!input) throw new Error("Expected the worker survey");
			const engine = new FormEngine(input);
			engine.setValue("/data/decision", decision);
			const mutation = engine.computeSubmissionMutation({ entryKey });
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation,
				projection,
				identity,
				opening,
			});
			return store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity,
							mutation,
							projection,
						}),
						expectedAppMutationSeq,
						blueprintDigest: "0".repeat(64),
					},
				}),
			);
		};
		const entry = (last: number) =>
			`11111111-1111-4111-8111-11111111111${last}`;
		const audienceFor = (entryKey: string) => ({
			app: APP_ID,
			project: PROJECT,
			actor: ACTOR,
			worker: ACTOR,
			session: "session",
			persona: null,
			device: webAppsDevice(),
			module: doc.moduleOrder[0],
			form,
			entry: entryKey,
			run: entry(7),
			revision: 0,
			blueprintDigest: "0".repeat(64),
		});
		const secret = "synthetic worker entry signing key";
		const openingFor = async (
			entryKey: string,
			rows: Parameters<typeof openingCaseData>[0]["rows"],
		) => {
			const audience = audienceFor(entryKey);
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData({ rows, indices: [] }),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			return {
				signed,
				projection: await verifyFormOpening(secret, audience, signed),
			};
		};
		const workerRows = () =>
			store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "commcare-user",
			});
		const noWorker = await openingFor(entry(1), []);
		const skipped = await apply("keep", entry(1), 0, noWorker.projection);
		expect(skipped.operations).toEqual([
			expect.objectContaining({ executed: false, caseId: "" }),
		]);
		expect(skipped.caseDatabasePatch?.rows).toEqual([]);
		await expect(
			apply("keep", entry(2), 99, (await openingFor(entry(2), [])).projection),
		).rejects.toThrow("The form changed");
		const absentAtOpening = (await openingFor(entry(3), [])).projection;
		await expect(apply("save", entry(3), 0, absentAtOpening)).rejects.toThrow(
			"worker's record is missing or has changed",
		);
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: workerCaseId,
				case_type: "commcare-user",
				case_name: "Worker",
				status: "open",
				properties: { hq_user_id: ACTOR, visit_note: "before" },
			},
		});
		// A newly synced row cannot become the target of that older form.
		await expect(apply("save", entry(3), 0, absentAtOpening)).rejects.toThrow(
			"worker's record is missing or has changed",
		);
		const before = await workerRows();
		const held = await apply(
			"keep",
			entry(4),
			0,
			(await openingFor(entry(4), before)).projection,
		);
		expect(held.caseDatabasePatch?.rows).toEqual([]);
		const { signed, projection: opening } = await openingFor(entry(6), before);
		await expect(
			verifyFormOpening(
				secret,
				{ ...audienceFor(entry(6)), worker: "another-worker" },
				signed,
			),
		).rejects.toThrow();
		const changed = await apply(
			"save",
			entry(5),
			0,
			(await openingFor(entry(5), before)).projection,
		);
		expect(changed.operations).toEqual([
			expect.objectContaining({ executed: true, caseId: workerCaseId }),
		]);
		expect(changed.caseDatabasePatch?.rows).toMatchObject([
			{ case_id: workerCaseId },
		]);
		const [row] = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "commcare-user",
		});
		expect(row?.properties).toEqual({
			hq_user_id: ACTOR,
			visit_note: "updated",
		});
		// Live now says "updated". The "check" condition is true only against
		// the worker property retained by the authorized opening.
		const fromOpening = await apply("check", entry(6), 0, opening);
		expect(fromOpening.operations).toEqual([
			expect.objectContaining({ executed: true, caseId: workerCaseId }),
		]);
		const earlier = (await openingFor(entry(8), before)).projection;
		await sql`UPDATE cases
			SET properties = jsonb_set(properties, '{hq_user_id}', to_jsonb('former-worker'::text))
			WHERE app_id = ${APP_ID} AND project_id = ${PROJECT} AND case_id = ${workerCaseId}
		`.execute(dbHandle.db);
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: replacementId,
				case_type: "commcare-user",
				case_name: "Replacement",
				status: "open",
				properties: { hq_user_id: ACTOR, visit_note: "replacement" },
			},
		});
		// Core keeps the opened record ID after the worker profile changes keys.
		const afterRekey = await apply("save", entry(8), 0, earlier);
		expect(afterRekey.operations).toEqual([
			expect.objectContaining({ executed: true, caseId: workerCaseId }),
		]);
		expect(
			afterRekey.caseDatabasePatch?.rows.map((row) => row.case_id),
		).toEqual([workerCaseId]);
		const current = new Map(
			(await workerRows()).map((row) => [
				row.case_id,
				row.properties.visit_note,
			]),
		);
		expect(current).toEqual(
			new Map([
				[workerCaseId, "updated"],
				[replacementId, "replacement"],
			]),
		);
	});

	it.each([
		["own", "guard", "hit", "patient", "doctor"],
		["session", "guard", "hit", "patient", "doctor"],
		["session", "guard", "hit", "doctor", "doctor"],
		["session", "guard", "hit", "nurse", "doctor"],
		["session", "guard", "lost access", "nurse", "nurse"],
		["session", "lookup", "hit", "nurse", "nurse"],
		["session", "fixed guard", "hit", "patient", "patient"],
		["session", "skipped guard", "hit", "patient", "patient"],
		["own", "guard", "miss", "patient", "patient"],
		["own", "lookup", "hit", "patient", "patient"],
		["own", "lookup", "miss", "patient", "patient"],
		["own", "implicit update", "hit", "patient", "doctor"],
	] as const)(
		"applies a shared form's %s connection (%s, %s) to a selected %s leaving a %s",
		async (target, mode, match, actualType, expectedType) => {
			const parent = testUuid("shared-contact-form");
			const shared = testUuid("patient-contact-entry");
			const selection = testUuid("contact-selection");
			const answer = testUuid("contact-id");
			const lists = () =>
				caseListConfig([{ field: "case_name", header: "Name" }]);
			const doc = buildDoc(
				{
					appId: APP_ID,
					caseTypes: ["doctor", "patient", "nurse"].map((name) => ({
						name,
						properties: [{ name: "contact_code", label: "Contact code" }],
					})),
					modules: [
						{
							name: "Doctors",
							caseType: "doctor",
							caseListConfig: lists(),
							forms: [
								{
									uuid: parent,
									name: "Doctor contact",
									type: "followup",
									fields: [f({ uuid: answer, kind: "text", id: "contact_id" })],
								},
								{
									uuid: shared,
									name: "Patient contact",
									type: "followup",
									fields: [],
								},
							],
						},
						{
							name: "Patients",
							caseType: "patient",
							caseListConfig: lists(),
							forms: [
								{
									name: "Review",
									type: "followup",
									fields: [f({ kind: "text", id: "note" })],
								},
							],
						},
					],
				},
				(draft) => {
					const [doctors, patients] = draft.moduleOrder;
					draft.forms[parent].caseSelections = [
						{
							uuid: selection,
							name: "Doctor",
							tag: "provider",
							caseType: "doctor",
							source: { kind: "choose", module: doctors },
						},
					];
					draft.forms[shared].shadowOf = {
						form: parent,
						selections: [
							{
								kind: "replace",
								selection,
								caseType: "patient",
								source:
									actualType === "patient"
										? { kind: "choose", module: patients }
										: {
												kind: "expression",
												value: term(literal(SESSION_CASE)),
											},
							},
						],
					};
					const value = term(formField(answer));
					draft.forms[parent].caseOperations = [
						{
							uuid: OP_ROOT,
							id: "connect",
							...(target === "own"
								? { action: "own" as const }
								: {
										action: "update" as const,
										caseType: "doctor",
										target: { kind: "session" as const },
										// The lookup has no guard. Only the physical doctor's
										// conditional change to patient supplies one.
										...((mode === "fixed guard" ||
											mode === "skipped guard") && {
											retype: "patient",
											retypeCondition: eq(formField(answer), literal("change")),
											placement: {
												kind: "save-to-case" as const,
												path: ["nova_operations", "connect"],
												...(mode === "fixed guard"
													? { fixedRetypeGuardType: "patient" }
													: { skippedRetypeGuardType: "patient" }),
											},
										}),
									}),
							// A property in the main block isolates the sibling guard.
							// With no property the block itself writes the doctor's type.
							...(mode !== "implicit update" && {
								writes: [{ property: "contact_code", value }],
							}),
							links: [
								{
									identifier: "contact",
									relationship: "child",
									targetType: "patient",
									target: { kind: "expression", expr: value },
									...(mode !== "guard" && { nativeIndex: "lookup" as const }),
								},
							],
						},
					];
				},
			);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const store = makeStore(true);
			await seedSessionCase(store, doc, actualType);
			if (actualType !== "patient")
				await store.applySchemaChange({
					appId: APP_ID,
					caseType: "patient",
					caseTypeSchemas: buildCaseTypeMap(doc),
				});
			await seedSecondSessionCase(store);
			const contact = {
				case_id: SESSION_CASE,
				identifier: "contact",
				ancestor_id: SECOND_SESSION_CASE,
				target_case_type: "patient",
			};
			if (match === "miss") {
				const db = dbHandle.db as unknown as Kysely<Database>;
				await db
					.insertInto("case_indices")
					.values({ ...contact, relationship: "child", depth: 1 })
					.execute();
			}
			const { engine, opening } = await openPatientForm(doc, shared, store);
			const id = match === "miss" ? "missing-contact" : SECOND_SESSION_CASE;
			engine.setValue("/data/contact_id", id);
			const save = () =>
				submit(doc, engine, store, undefined, undefined, opening);
			// A plain lookup can proceed without the doctor schema. An
			// assignment to doctor needs that schema locked as well.
			if (mode !== "lookup" && actualType !== "doctor") {
				if (match === "hit" && target === "own")
					await expect(save()).rejects.toMatchObject({
						name: "SchemaNotSyncedError",
						caseType: "doctor",
					});
				await store.applySchemaChange({
					appId: APP_ID,
					caseType: "doctor",
					caseTypeSchemas: buildCaseTypeMap(doc),
				});
			}
			if (match === "lost access") {
				const db = dbHandle.db as unknown as Kysely<Database>;
				await db
					.updateTable("cases")
					.set({ owner_id: "another-worker" })
					.where("app_id", "=", APP_ID)
					.where("project_id", "=", PROJECT)
					.where("case_id", "=", SESSION_CASE)
					.execute();
				await expect(save()).rejects.toMatchObject({
					rejection: {
						kind: "selection",
						caseId: SESSION_CASE,
						reason: "not-found-or-out-of-scope",
					},
				});
				const after = await store.readDeviceCaseDatabase({
					appId: APP_ID,
					restoreScope: { ownerIds: ["another-worker"] },
				});
				expect(after.rows).toMatchObject([
					{ case_id: SESSION_CASE, case_type: expectedType, properties: {} },
				]);
				expect(after.indices).toEqual([]);
				return;
			}
			const applied = save();
			const refused = mode === "guard" && match === "miss";
			if (refused)
				await expect(applied).rejects.toMatchObject({
					rejection: {
						kind: "target",
						slot: "link:contact",
						reason: "not-found-or-out-of-scope",
					},
				});
			const snapshots = refused ? [] : [(await applied).caseDatabasePatch];
			snapshots.push(
				await store.readDeviceCaseDatabase({
					appId: APP_ID,
					restoreScope: { ownerIds: [ACTOR] },
				}),
			);
			for (const snapshot of snapshots) {
				const row = snapshot?.rows.find((one) => one.case_id === SESSION_CASE);
				expect(row?.case_type).toBe(expectedType);
				expect(row?.properties).toEqual(
					refused || mode === "implicit update" ? {} : { contact_code: id },
				);
				expect(
					snapshot?.indices.filter((link) => link.case_id === SESSION_CASE),
				).toMatchObject(match === "hit" || refused ? [contact] : []);
			}
		},
	);

	it("submits a shared entry’s parent answers to the case selected by that entry", async () => {
		const doc = hydratePersistedBlueprint(sharedVisitEntries().doc);
		const entry = Object.values(doc.forms).find(
			(form) => form.name === "Follow a referral",
		);
		if (!entry?.shadowOf) throw new Error("Expected the referral entry.");
		const store = makeStore();
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "person",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		for (const id of [SESSION_CASE, SECOND_SESSION_CASE]) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: id,
					case_type: "person",
					case_name: id,
					external_id: "",
					status: "open",
					properties: {},
				},
			});
		}
		const input = buildEngineInput(doc, entry.uuid, null);
		if (!input) throw new Error("Expected the shared visit form.");
		const engine = new FormEngine(input);
		engine.setValue("/data/visit_note", "Reached at home");
		const mutation = engine.computeSubmissionMutation({
			caseIds: [SECOND_SESSION_CASE],
			entryKey: ENTRY_KEY,
		});
		const projection = validateCaptureSubmissionProjection(mutation);
		expect(projection.formUuid).toBe(entry.uuid);
		const built = buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: doc,
			mutation,
			projection,
			identity: IDENTITY,
		});
		expect(built.program?.formUuid).toBe(entry.shadowOf.form);
		await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, {
				...built,
				submissionReceipt: {
					...buildSubmissionReceiptIdentity({
						appId: APP_ID,
						identity: IDENTITY,
						mutation,
						projection,
					}),
					expectedAppMutationSeq: 0,
					blueprintDigest: "0".repeat(64),
				},
			}),
		);
		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "person",
		});
		expect(
			rows.find((row) => row.case_id === SESSION_CASE)?.properties,
		).toEqual({});
		expect(
			rows.find((row) => row.case_id === SECOND_SESSION_CASE)?.properties,
		).toEqual({ visit_note: "Reached at home" });
	});

	it("checks Connect's submitted delivery before case effects and replays the committed worker facts", async () => {
		const formUuid = testUuid("connect-visit-followup");
		const activity = testUuid("connect-visit-delivery");
		const doc = buildDoc({
			connectRoles: ["deliver"],
			appSettings: {
				runsOnlyOn: "android",
				showSavedForms: false,
				showIncompleteForms: false,
			},
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "visit_note", label: proseText("Visit note") }],
				},
			],
			modules: [
				{
					name: "Visits",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Follow up",
							uuid: formUuid,
							type: "followup",
							fields: [
								f({ kind: "text", id: "person", label: "Person" }),
								f({
									kind: "text",
									id: "note",
									label: "Visit note",
									caseWrite: { caseType: "patient", property: "visit_note" },
								}),
								f({
									kind: "connect_activity",
									id: "visit",
									uuid: activity,
									activity: {
										kind: "delivery",
										name: "Visit",
										entityId: "#form/person",
									},
								}),
							],
						},
					],
				},
			],
		});
		const store = makeStore();
		await seedSessionCase(store, doc);
		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/note", "Reached the household");
		engine.setValue("/data/person", "🌿".repeat(256));
		await expect(submit(doc, engine, store)).rejects.toThrow("255 characters");
		expect((await loadCase(store, SESSION_CASE))?.properties).toEqual({});
		const entries = await sql<{
			count: number;
		}>`SELECT count(*)::int AS count FROM form_submission_intents WHERE entry_key = ${ENTRY_KEY}`.execute(
			dbHandle.db,
		);
		expect(entries.rows[0]?.count).toBe(0);
		const entityId = "🌿".repeat(255);
		engine.setValue("/data/person", entityId);
		const result = await submit(doc, engine, store);
		expect(result.activities).toEqual([
			{
				fieldUuid: activity,
				rows: [],
				kind: "delivery",
				id: "visit",
				name: "Visit",
				entityId,
				entityName: "",
				workAreaId: "",
			},
		]);
		expect((await loadCase(store, SESSION_CASE))?.properties).toMatchObject({
			visit_note: "Reached the household",
		});
		const replay = await submit(doc, engine, store);
		expect(replay.activities).toEqual(result.activities);
	});

	it.each([false, true])(
		"operation reads and repeated effects inherit relevance: %s",
		async (participates) => {
			const { doc, formUuid } = operationRelevanceDoc();
			const store = makeStore();
			await seedSessionCase(store, doc);
			const engine = engineFor(doc, formUuid);
			engine.addRepeat("/data/visits");
			engine.setValue("/data/external_code", participates ? "yes" : "no");
			const result = await submit(doc, engine, store);
			expect((await loadCase(store, SESSION_CASE))?.properties).toEqual({
				visit_note: "kept",
				// The root update executes even when its input is irrelevant.
				op_status: participates ? "pending" : "",
			});
			// The own case, the root read, and the repeat's create when the
			// repeat participates.
			expect(result.operations.filter((op) => op.executed)).toHaveLength(
				participates ? 3 : 2,
			);
			expect(
				await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "patient",
				}),
			).toHaveLength(participates ? 2 : 1);
		},
	);

	it.each([
		["10", "3", 3, 1],
		["-10", "3", -3, -1],
		["10", "-3", -3, 1],
		["-10", "-3", 3, -1],
	] as const)(
		"stores admitted arithmetic from %s and %s with declared answer types",
		async (numerator, denominator, quotient, remainder) => {
			const { doc, formUuid } = arithmeticFixture();
			const store = makeStore();
			await seedSessionCase(store, doc);
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/numerator", numerator);
			engine.setValue("/data/denominator", denominator);
			engine.setValue("/data/decimal", "10");
			await submit(doc, engine, store);
			const row = await loadCase(store, SESSION_CASE);
			expect(row?.properties).toEqual({
				quotient,
				remainder,
				mixed:
					denominator === "3" ? "3.3333333333333335" : "-3.3333333333333335",
				large: 715827882,
			});
		},
	);
	it.each([
		["12", "7", "19", "19"],
		["12", "3.5", "15.5", "15.5"],
		["12", "Alice", "", "NaN"],
		["12", "", "", "NaN"],
		["", "7", "", "NaN"],
		["12x", "7", null, null],
	] as const)(
		"checks the whole-number answer %s independently of number() on Text %s",
		async (whole, answer, expected, expectedId) => {
			const formUuid = testUuid("case-write-number-form");
			const age = testUuid("case-write-number-age");
			const name = testUuid("case-write-number-name");
			const authored = buildDoc({
				caseTypes: [
					{
						name: "patient",
						properties: [{ name: "head", label: "Head", data_type: "text" }],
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
								uuid: formUuid,
								type: "followup",
								name: "Visit",
								fields: [
									f({ uuid: age, id: "age", kind: "int" }),
									f({ uuid: name, id: "full_name", kind: "text" }),
								],
							},
						],
					},
				],
			});
			const implicit = arith("+", term(formField(age)), term(formField(name)));
			const explicit = arith("+", term(formField(age)), {
				kind: "call",
				fn: "number",
				args: [term(formField(name))],
			});
			const doc = editDoc(authored, (doc) => {
				doc.forms[formUuid].caseOperations = [
					...(doc.forms[formUuid].caseOperations ?? []),
					{
						uuid: OP_ROOT,
						id: "save_answer",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [
							{ property: "head", value: explicit },
							{ property: "external_id", value: implicit },
							{ property: "location_id", value: explicit },
						],
					},
				];
			});
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const store = makeStore();
			await seedSessionCase(store, doc);
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/age", whole);
			engine.setValue("/data/full_name", answer);
			if (expected === null) {
				// Bypass client validation. An invalid whole-number operand must
				// reject even on a form with no Hidden Value to trigger replay.
				await expect(submit(doc, engine, store)).rejects.toThrow(
					CaptureSubmissionRejectedError,
				);
				expect(await loadCase(store, SESSION_CASE)).toMatchObject({
					external_id: "seed-external",
					location_id: null,
					properties: {},
				});
				return;
			}
			// Core's replace() converts the two IDs to text before wrapData
			// can turn a numeric NaN into a blank untyped update.
			const result = await submit(doc, engine, store);
			const saved = {
				external_id: expectedId,
				location_id: expectedId,
				properties: { head: expected },
			};
			expect(
				result.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				),
			).toMatchObject(saved);
			expect(await loadCase(store, SESSION_CASE)).toMatchObject(saved);
		},
	);
	it.each([
		["basic", "always", "  Ada  ", "Ada", 1],
		["basic", "edit", "  Ada  ", "", 0],
		["advanced", "edit", "  Ada  ", "", 0],
		["advanced", "edit", "  Grace  ", "Grace", 1],
	] as const)(
		"reads the generated %s rename and child name in Save to Case (%s, %j)",
		async (carrier, mode, answer, copied, present) => {
			// A rename is an update property. A new case has a create leaf.
			const nameOf = (operation: Uuid) =>
				term({
					kind: "form-node",
					node: {
						kind: "form-case-effect",
						operation,
						facet:
							operation === OWN
								? { role: "property", name: "case_name" }
								: { role: "case-name" },
					},
					spelling: "absolute",
				});
			const asString = (value: Expression): Expression => ({
				kind: "call",
				fn: "string",
				args: [value],
			});
			const {
				doc: authored,
				formUuid,
				moduleUuid,
			} = placementFixture("followup", {
				extraRoot: [f({ kind: "text", id: "child_name" })],
				operations: (type) => [
					own({
						name: read("name"),
						...(mode === "edit" && { nameOnlyIfChanged: true }),
					}),
					childCreate("child", type, { name: read("child_name") }),
					{
						uuid: OP_ROOT,
						id: "copy_names",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [
							{ property: "outcome", value: asString(nameOf(OWN)) },
							{ property: "name_count", value: count(nameOf(OWN)) },
							{ property: "child_name", value: asString(nameOf(OP("child"))) },
							{ property: "raw_name", value: read("name") },
						],
					},
				],
			});
			const doc = editDoc(authored, (doc) => {
				if (carrier === "advanced") doc.modules[moduleUuid].heldKind = carrier;
				doc.caseTypes?.[0].properties.push(
					{ name: "name_count", label: proseText("Renames"), data_type: "int" },
					{ name: "child_name", label: proseText("Child"), data_type: "text" },
					{ name: "raw_name", label: proseText("Answer"), data_type: "text" },
				);
			});
			assertAdmittedPreviewDoc(doc);
			const { placements } = planPlacements(doc, formUuid);
			expect(placements.get(OWN)?.placement.kind).toBe(carrier);
			expect(placements.get(OP("child"))?.placement.kind).toBe(carrier);
			expect(placements.get(OP_ROOT)?.placement.kind).toBe("save-to-case");
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "kid",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const entry = entrySessionData(doc, formUuid, {
				appId: APP_ID,
				entryKey: ENTRY_KEY,
				caseDatabase: snapshot,
				session: IDENTITY.session,
				boundCases: [{ caseId: SESSION_CASE, caseName: "Ada" }],
				menuSelections: {},
			});
			const input = buildEngineInput(doc, formUuid, null);
			if (!input) throw new Error("Expected the follow-up form.");
			const engine = new FormEngine(
				input,
				"patient",
				undefined,
				IDENTITY,
				null,
				snapshot,
				{ device: webAppsDevice(), sessionData: entry.data },
			);
			engine.setValue("/data/name", answer);
			engine.setValue("/data/child_name", "  Sam  ");
			expect(engine.validateAll()).toBe(true);
			await submit(doc, engine, store, undefined, undefined, {
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [SESSION_CASE],
				datums: { ...entry.datumsByRef },
				resolvedEntries: { ...entry.resolvedEntryValues },
				sessionData: entry.data,
				complete: true,
			});
			expect(await loadCase(store, SESSION_CASE)).toMatchObject({
				case_name: copied || "Ada",
				properties: {
					outcome: copied,
					name_count: present,
					child_name: "Sam",
					raw_name: answer,
				},
			});
		},
	);
	it.each([
		// Question, update mode, prior spelling, answer, submitted spelling,
		// and whether the name and identifier leaves should be present.
		["text", "always", "008", "007", "007", true],
		["int", "always", "008", "007", "7", true],
		["text", "edit", "007", "7", "7", true],
		["text", "edit", "007", "007", "007", false],
		["int", "edit", "007", "7", "7", false],
		["int", "edit", "007", "008", "8", true],
		["decimal", "edit", "007", "7.0", "7", false],
		["decimal", "edit", "007", "7.25", "7.25", true],
		// Core compares the Decimal before wrapping a near-integer leaf.
		["decimal", "edit", "007", "7.0000000001", "7", true],
		// Checkbox codes keep their spelling and order as space-separated text.
		["multi_select", "edit", "7", "007", "007", true],
		["multi_select", "edit", "008 007", "007 008", "007 008", true],
		["multi_select", "edit", "007 008", "007 008", "007 008", false],
	] as const)(
		"saves direct Basic question answers into signed case name and identifiers (%s, %s, prior %s, answer %s)",
		async (kind, mode, prior, answer, spelling, changed) => {
			const writesOwner = kind === "text" || kind === "int";
			const columns = ["case_name", "external_id", "location_id"];
			if (writesOwner) columns.push("owner_id");
			const edit = mode === "edit";
			const { doc: base, formUuid } = placementFixture("followup", {
				extraRoot: [
					f({
						kind,
						id: "digits",
						...(kind === "multi_select" && {
							options: ["007", "008"].map((value) => ({ value, label: value })),
						}),
					}),
				],
				operations: () => [
					own({
						placement: { kind: "basic", slot: "own" },
						name: read("digits"),
						...(edit && { nameOnlyIfChanged: true as const }),
						...(writesOwner && {
							owner: read("digits"),
							...(edit && { ownerOnlyIfChanged: true as const }),
						}),
						writes: ["external_id", "location_id"].map((property) => ({
							property,
							value: read("digits"),
							...(edit && { onlyIfChanged: true as const }),
						})),
					}),
					{
						uuid: OP_ROOT,
						id: "read_digits",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "read_digits"],
						},
						writes: columns.map((name) => {
							const leaf = term({
								kind: "form-node",
								spelling: "absolute",
								node: {
									kind: "form-case-effect",
									operation: OWN,
									facet: { role: "property", name },
								},
							});
							return {
								property: `seen_${name}`,
								value: ifExpr(
									eq(count(leaf), literal(0)),
									term(literal("omitted")),
									concat(term(literal("saved=")), leaf),
								),
							};
						}),
					},
				],
			});
			const doc = editDoc(base, (doc) => {
				for (const name of columns)
					doc.caseTypes?.[0].properties.push({
						name: `seen_${name}`,
						label: proseText(`Saved ${name}`),
						data_type: "text",
					});
			});
			assertAdmittedPreviewDoc(doc);
			expect(
				planPlacements(doc, formUuid).placements.get(OWN)?.placement,
			).toMatchObject({
				kind: "basic",
				slot: "own",
			});
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			// For owner updates, restore a shared case whose owner attribute
			// has the same spelling as the three ordinary children.
			await (dbHandle.db as unknown as Kysely<Database>)
				.updateTable("cases")
				.set({
					case_name: prior,
					external_id: prior,
					location_id: prior,
					owner_id: writesOwner ? prior : ACTOR,
				})
				.where("app_id", "=", APP_ID)
				.where("project_id", "=", PROJECT)
				.where("case_id", "=", SESSION_CASE)
				.executeTakeFirstOrThrow();
			const ownerIds = writesOwner ? [ACTOR, prior] : [ACTOR];
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
				undefined,
				{ ownerIds },
			);
			expect(engine.setValue("/data/digits", answer)).toBe(true);
			expect(engine.validateAll()).toBe(true);
			const mutation = engine.computeSubmissionMutation({
				caseIds: [SESSION_CASE],
				entryKey: ENTRY_KEY,
			});
			const save = (currentOwnerIds: readonly string[]) =>
				submitMutation(
					doc,
					store,
					mutation,
					undefined,
					undefined,
					opening,
					engine.previewDevice,
					currentOwnerIds,
				);
			// The signed opening cannot replace current group membership.
			if (kind === "text" && mode === "always")
				await expect(save([ACTOR])).rejects.toMatchObject({
					rejection: {
						kind: "selection",
						reason: "not-found-or-out-of-scope",
						caseId: SESSION_CASE,
					},
				});
			const receipt = await save(ownerIds);
			const value = changed ? spelling : prior;
			const seen = changed ? `saved=${spelling}` : "omitted";
			const expected = {
				case_name: value,
				external_id: value,
				location_id: value,
				// HQ compares the missing owner_id child. The matching
				// @owner_id attribute cannot suppress this nonblank answer.
				owner_id: writesOwner ? spelling : ACTOR,
				properties: {
					seen_case_name: seen,
					seen_external_id: seen,
					seen_location_id: seen,
					...(writesOwner && { seen_owner_id: `saved=${spelling}` }),
				},
			};
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				),
			).toMatchObject(expected);
			expect(await loadCase(store, SESSION_CASE)).toMatchObject(expected);
		},
	);

	it.each([
		// XPathEqExpr sees a change above 1e-12 before Recalculate.wrapData
		// narrows the generated update to an integer within 1e-9.
		["basic", "amount", "1.0000000001", "decimal", 1, "1"],
		["basic", "amount", "1", "decimal", 0, ""],
		["advanced", "amount", "1.0000000001", "decimal", 1, "1"],
		// The external ID compares the guarded text sibling of the numeric
		// Hidden Value. "007" and "7" differ even though both name seven.
		["basic", "external_id", "007", "number", 1, "7"],
		["basic", "external_id", "7", "number", 0, ""],
		// An ordinary property compares the Hidden Value itself. The number
		// 7 equals "007", true equals any nonempty string, and "7" differs.
		["basic", "code", "007", "number", 0, ""],
		["advanced", "code", "007", "number", 0, ""],
		["basic", "code", "2", "boolean", 0, ""],
		["advanced", "code", "2", "boolean", 0, ""],
		["basic", "code", "007", "string", 1, "7"],
		["advanced", "code", "007", "string", 1, "7"],
	] as const)(
		"counts the generated %s %s update with Save only if changed (%s, %s)",
		async (carrier, property, sample, source, present, seen) => {
			const external = property === "external_id";
			const blankName = eq(formField(U("name")), literal(""));
			const calculations = {
				number: ifExpr(blankName, term(literal(7)), term(literal("other"))),
				boolean: blankName,
				string: ifExpr(blankName, term(literal("7")), term(literal(8))),
			};
			const leaf = term({
				kind: "form-node",
				node: {
					kind: "form-case-effect",
					operation: OWN,
					facet: { role: "property", name: property },
				},
				spelling: "absolute",
			});
			const {
				doc: authored,
				formUuid,
				moduleUuid,
			} = placementFixture("followup", {
				extraRoot: [
					source === "decimal"
						? f({ kind: "decimal", id: "answer" })
						: f({
								kind: "hidden",
								id: "answer",
								calculate: calculations[source],
							}),
				],
				operations: () => [
					own({
						writes: [{ property, value: read("answer"), onlyIfChanged: true }],
					}),
					{
						uuid: OP_ROOT,
						id: "read_update",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [
							{ property: "updates", value: count(leaf) },
							{
								property: "outcome",
								value: { kind: "call", fn: "string", args: [leaf] },
							},
						],
					},
				],
			});
			const doc = editDoc(authored, (doc) => {
				if (carrier === "advanced") doc.modules[moduleUuid].heldKind = carrier;
				doc.caseTypes?.[0].properties.push(
					{ name: "amount", label: proseText("Amount"), data_type: "decimal" },
					{ name: "code", label: proseText("Code"), data_type: "text" },
					{ name: "updates", label: proseText("Updates"), data_type: "int" },
				);
			});
			assertAdmittedPreviewDoc(doc);
			const { placements } = planPlacements(doc, formUuid);
			expect(placements.get(OWN)?.placement.kind).toBe(carrier);
			expect(placements.get(OP_ROOT)?.placement.kind).toBe("save-to-case");
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			await store.update({
				appId: APP_ID,
				caseId: SESSION_CASE,
				patch: external
					? { external_id: sample }
					: { properties: { [property]: property === "amount" ? 1 : sample } },
			});
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const entry = entrySessionData(doc, formUuid, {
				appId: APP_ID,
				entryKey: ENTRY_KEY,
				caseDatabase: snapshot,
				session: IDENTITY.session,
				boundCases: [{ caseId: SESSION_CASE, caseName: "Ada" }],
				menuSelections: {},
			});
			const device = webAppsDevice();
			let mutation: ReturnType<FormEngine["computeSubmissionMutation"]>;
			if (source !== "decimal") {
				mutation = await recordWorkerSubmission({
					doc,
					form: formUuid,
					entry: ENTRY_KEY,
					device,
					caseDatabase: snapshot,
					caseId: SESSION_CASE,
					entryChoices: formCaseSelections(doc, formUuid).map(({ uuid }) => ({
						selectionUuid: uuid,
						caseId: SESSION_CASE,
						caseName: "Ada",
					})),
					heldEntryValues: entry.resolvedEntryValues,
				});
				expect(
					mutation.operationAnswers?.root.find(
						(answer) => answer.fieldUuid === U("answer"),
					)?.calculatedClass,
				).toBe(source);
			} else {
				const input = buildEngineInput(doc, formUuid, null);
				if (!input) throw new Error("Expected the follow-up form.");
				const engine = new FormEngine(
					input,
					"patient",
					undefined,
					IDENTITY,
					null,
					snapshot,
					{ device, sessionData: entry.data },
				);
				engine.setValue("/data/answer", sample);
				expect(engine.validateAll()).toBe(true);
				mutation = engine.computeSubmissionMutation({
					caseIds: [SESSION_CASE],
					entryKey: ENTRY_KEY,
				});
			}
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = await buildCaseOperationProgramWithRuntime({
				device,
				blueprint: doc,
				mutation,
				projection,
				identity: IDENTITY,
				opening: {
					cases: openingCaseData(snapshot),
					lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
					choices: [],
					primaryCaseIds: [SESSION_CASE],
					datums: { ...entry.datumsByRef },
					resolvedEntries: { ...entry.resolvedEntryValues },
					sessionData: entry.data,
					complete: true,
				},
			});
			const result = await store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: "0".repeat(64),
					},
				}),
			);
			const expected = {
				external_id: external ? "7" : "seed-external",
				properties: {
					...(property === "amount" && { amount: present ? "1" : 1 }),
					...(property === "code" && { code: present ? seen : sample }),
					updates: present,
					outcome: seen,
				},
			};
			expect(
				result.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				),
			).toMatchObject(expected);
			expect(await loadCase(store, SESSION_CASE)).toMatchObject(expected);
		},
	);
	it.each([
		"if",
		"switch",
		"date",
		"string",
		"choices",
		"skipped",
		"reached",
		"date-selected",
		"prefix",
		"selected-text",
		"always-text",
		"single",
		"guard",
	])(
		"checks a signed Hidden Value in a multi-select property (%s)",
		async (branch) => {
			const form = testUuid("calculated-choice");
			const useFallback = eq(formField(U("note")), literal("y"));
			const day = "2026-06-15";
			const multiple = [
				"string",
				"choices",
				"selected-text",
				"always-text",
			].includes(branch);
			const asDate = branch.startsWith("date");
			const verifiedText = multiple || branch === "single";
			const expected = multiple ? "1 other" : asDate ? day : "1";
			const stored = multiple ? ["1", "other"] : [expected];
			const mixedType = branch === "single" ? "single_select" : "multi_select";
			const rejects = branch === "reached" || branch === "date-selected";
			// Compare what Core reads before storage converts the choice
			// answer to tokens or an annotation supplies a SQL cast.
			const code = {
				kind: "form-case-effect",
				operation: OP_ROOT,
				facet: { role: "property", name: "visit_code" },
			} as const;
			const reference = {
				kind: "form-node",
				node: code,
				spelling: "absolute",
			} as const;
			const sibling = term(reference);
			const exact = eq(
				read("padded_mixed"),
				qualifiedLiteral("1", "multi_select"),
			);
			const filtered = term({
				...reference,
				filters: [{ step: code, where: [exact] }],
			});
			const check = (value: Expression) =>
				ifExpr(value, term(literal("yes")), term(literal("no")));
			const checks: CaseOperationWrite[] =
				branch === "choices"
					? [
							{ property: "visit_code", value: term(literal("01")) },
							{
								property: "by_number",
								value: check(eq(sibling, qualifiedLiteral(1, "text"))),
							},
							{
								property: "by_code",
								value: check(eq(sibling, qualifiedLiteral("1", "int"))),
							},
							{
								property: "by_filter",
								value: check(gt(count(filtered), literal(0))),
							},
						]
					: [];
			const selected = ifExpr(
				{
					kind: "multi-select-contains",
					property:
						branch === "guard"
							? ifExpr(
									eq(
										formField(U("mixed")),
										qualifiedLiteral("other", "multi_select"),
									),
									read("mixed"),
									read("codes"),
								)
							: read("mixed"),
					values: [literal(branch === "guard" ? "other" : "1")],
					quantifier: "any",
				},
				term(literal("yes")),
				term(literal("no")),
			);
			const compared = () => {
				if (
					rejects ||
					branch === "selected-text" ||
					branch === "always-text" ||
					branch === "guard"
				)
					return selected;
				if (branch === "skipped")
					return ifExpr(useFallback, term(literal("same")), selected);
				if (branch === "prefix")
					return ifExpr(
						match(
							coalesce(
								ifExpr(useFallback, read("codes"), read("mixed")),
								read("codes"),
							),
							"oth",
							"starts-with",
						),
						term(literal("same")),
						term(literal("different")),
					);
				return ifExpr(
					eq(formField(U("mixed")), formField(U("codes"))),
					term(literal("same")),
					term(literal("different")),
				);
			};
			const options = [
				{ value: day, label: "Visit day" },
				{ value: "1", label: "One" },
				{ value: "other", label: "Other" },
			];
			// The fallback has no single type. The next calculation takes its
			// type from codes but can hold a number or date at submission.
			const doc = buildDoc(
				{
					caseTypes: [
						{
							name: "patient",
							properties: [
								{
									name: "codes",
									label: "Codes",
									data_type: "multi_select",
									options,
								},
								{ name: "compared", label: "Comparison", data_type: "text" },
								...checks.map(({ property }) => ({
									name: property,
									label: property,
									data_type: "text" as const,
								})),
								{
									name: "padded",
									label: "Padded code",
									data_type: "multi_select",
									options,
								},
							],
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
									fields: [
										{ uuid: U("note"), id: "note", kind: "text" },
										{ uuid: U("visit_day"), id: "visit_day", kind: "date" },
										{
											uuid: U("codes"),
											id: "codes",
											kind: mixedType,
											options,
										},
										{
											uuid: U("padded"),
											id: "padded",
											kind: "hidden",
											calculate: ifExpr(
												useFallback,
												term(literal(" 1 ")),
												read("codes"),
											),
										},
										{
											uuid: U("padded_mixed"),
											id: "padded_mixed",
											kind: "hidden",
											calculate: ifExpr(
												eq(formField(U("note")), literal("x")),
												read("codes"),
												read("padded"),
											),
										},
										{
											uuid: U("fallback"),
											id: "fallback",
											kind: "hidden",
											calculate: ifExpr(
												useFallback,
												asDate
													? read("visit_day")
													: verifiedText
														? term(literal(expected))
														: term(literal(1)),
												asDate || verifiedText
													? term(literal(1))
													: term(literal("other")),
											),
										},
										{
											uuid: U("mixed"),
											id: "mixed",
											kind: "hidden",
											calculate: ifExpr(
												branch === "choices" || branch === "always-text"
													? useFallback
													: eq(formField(U("note")), literal("x")),
												read("codes"),
												branch === "always-text"
													? read("padded_mixed")
													: read("fallback"),
											),
										},
									],
								},
							],
						},
					],
				},
				(draft) => {
					draft.forms[form].caseOperations = [
						{
							uuid: OP_ROOT,
							id: "save_codes",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "save_codes"],
							},
							writes: [
								{
									property: "codes",
									value:
										branch !== "switch"
											? ifExpr(useFallback, read("mixed"), read("codes"))
											: switchExpr(
													read("mixed"),
													[switchCase(literal("other"), read("codes"))],
													read("mixed"),
												),
								},
								{
									property: "padded",
									value: ifExpr(
										useFallback,
										read("padded_mixed"),
										read("codes"),
									),
								},
								{
									property: "compared",
									value: compared(),
								},
								...checks,
							],
						},
					];
				},
			);
			if (
				rejects ||
				branch === "skipped" ||
				branch === "guard" ||
				branch === "selected-text"
			) {
				// These previously accepted forms include a numeric branch in
				// selected(). Refuse it on a new commit even when today's answer
				// skips it. Replay the same signed submissions below so existing
				// case updates still distinguish a skipped check from a failure.
				blueprintDocSchema.parse(toPersistableDoc(doc));
				expect(
					mutationCommitVerdict(
						doc,
						[{ kind: "setAppName", name: doc.appName }],
						LOOKUP_CONTEXT_UNAVAILABLE,
					),
				).toMatchObject({
					ok: false,
					findings: [
						{
							code: "CASE_OPERATION_EXPRESSION_TYPE",
							details: {
								operationUuid: OP_ROOT,
								checkCode: "incompatible-values",
								path:
									branch === "guard"
										? "if.cond.property.if.then"
										: branch === "skipped"
											? "if.else.if.cond.property"
											: "if.cond.property",
							},
						},
					],
				});
			} else assertAdmittedPreviewDoc(doc);
			const fields = formExpressionFacts(doc, form)?.fields;
			expect(fields?.get(U("mixed"))?.type).toBe(mixedType);
			expect(fields?.get(U("padded_mixed"))?.type).toBe(mixedType);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const device = webAppsDevice();
			const entryChoices = formCaseSelections(doc, form).map(({ uuid }) => ({
				selectionUuid: uuid,
				caseId: SESSION_CASE,
				caseName: "Ada",
			}));
			const entry = entrySessionData(doc, form, {
				appId: APP_ID,
				entryKey: ENTRY_KEY,
				caseDatabase: snapshot,
				session: IDENTITY.session,
				boundCases: [],
				menuSelections: {},
				entryChoices,
			});
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device,
				module: doc.moduleOrder[0],
				form,
				entry: ENTRY_KEY,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "synthetic calculated choice";
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: entryChoices.map(({ selectionUuid, caseId }) => ({
					selection: selectionUuid,
					caseId,
				})),
				primaryCaseIds: [SESSION_CASE],
				datums: { ...entry.datumsByRef },
				resolvedEntries: { ...entry.resolvedEntryValues },
				sessionData: entry.data,
				complete: true,
			});
			const mutation = await recordWorkerSubmission({
				// Only a calculation that can return a number or boolean
				// needs replay. Both arms of the text control are choices.
				history: branch === "always-text" ? "absent" : "required",
				doc,
				form,
				entry: ENTRY_KEY,
				device,
				caseDatabase: snapshot,
				caseId: SESSION_CASE,
				entryChoices,
				heldEntryValues: entry.resolvedEntryValues,
				answers: {
					"/data/codes":
						branch === "choices" || branch === "always-text"
							? "1 other"
							: branch === "switch"
								? "1"
								: "other",
					"/data/visit_day": day,
					"/data/note": "y",
				},
			});
			expect(
				mutation.operationAnswers?.root.find(
					({ fieldUuid }) => fieldUuid === U("mixed"),
				),
			).toMatchObject({
				value: expected,
				calculatedClass: verifiedText ? "string" : asDate ? "date" : "number",
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = await buildCaseOperationProgramWithRuntime({
				device,
				blueprint: doc,
				mutation,
				projection,
				identity: IDENTITY,
				opening: await verifyFormOpening(secret, audience, signed),
			});
			const submission = store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: audience.revision,
						blueprintDigest: audience.blueprintDigest,
					},
				}),
			);
			if (rejects) {
				await expect(submission).rejects.toMatchObject({
					rejection: {
						kind: "expression",
						reason: "invalid-value",
						operationUuid: OP_ROOT,
					},
				});
				return;
			}
			const result = await submission;
			expect(
				result.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				)?.properties.codes,
			).toEqual(stored);
			expect((await loadCase(store, SESSION_CASE))?.properties).toMatchObject({
				codes: stored,
				padded: ["1"],
				...(branch === "choices" && {
					visit_code: "01",
					by_number: "yes",
					by_code: "no",
					by_filter: "no",
				}),
				compared:
					branch === "selected-text" ||
					branch === "always-text" ||
					branch === "guard"
						? "yes"
						: ["switch", "skipped", "choices", "prefix"].includes(branch)
							? "same"
							: "different",
			});
		},
	);
	it.each([
		["absolute", qualifiedLiteral(1, "text"), "same"],
		["relative", qualifiedLiteral(1, "text"), "same"],
		["relative", literal(1), "same"],
		["relative", qualifiedLiteral("1", "int"), "different"],
		["relative", literal("1"), "different"],
	] as const)(
		"compares the %s sibling update with the literal printed in the form (%j)",
		async (spelling, value, expected) => {
			const { doc: authored, formUuid, uuids } = acceptanceDoc(() => []);
			const note = term({
				kind: "form-node",
				node: {
					kind: "form-case-effect",
					operation: OP_ROOT,
					facet: { role: "property", name: "visit_note" },
				},
				spelling,
			});
			const doc = editDoc(authored, (doc) => {
				doc.forms[formUuid].caseOperations?.push({
					uuid: OP_ROOT,
					id: "review",
					action: "update",
					caseType: "patient",
					target: { kind: "expression", expr: chosen(doc.moduleOrder[0]) },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "review"],
					},
					writes: [
						{ property: "visit_note", value: term(formField(uuids.note)) },
						{
							property: "op_status",
							value: ifExpr(
								eq(note, value),
								term(literal("same")),
								term(literal("different")),
							),
						},
					],
				});
			});
			assertAdmittedPreviewDoc(doc);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { opening, engine } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			expect(engine.setValue("/data/note", "01")).toBe(true);
			expect(engine.validateAll()).toBe(true);
			await submit(doc, engine, store, undefined, undefined, opening);
			expect((await loadCase(store, SESSION_CASE))?.properties).toMatchObject({
				visit_note: "01",
				op_status: expected,
			});
		},
	);
	it.each([
		["yes", "3.0E9"],
		["no", "3000000000"],
	] as const)(
		"reads a generated numeric case property as a wrapped number in a later Save to Case block (note = %s)",
		async (answer, seenChosen) => {
			const formUuid = testUuid("read-numeric-case-property");
			const divisor = testUuid("guard-divisor");
			const n = term(formField(divisor));
			const quantity = testUuid("quantity");
			const calculated = testUuid("calculated-quantity");
			const tiny = testUuid("tiny");
			const note = testUuid("note");
			const asNumber = (field: Uuid): Expression => ({
				kind: "call",
				fn: "number",
				args: [term(formField(field))],
			});
			const writes = [
				{ property: "total", value: asNumber(quantity) },
				{ property: "calculated", value: term(formField(calculated)) },
				{ property: "original", value: term(formField(quantity)) },
				{ property: "rounded", value: asNumber(tiny) },
				{ property: "invalid", value: asNumber(note) },
			];
			// /data/nova_operations/make_case/case/update/<name> by default.
			const leaf = (name: string, operation: Uuid = OP_ROOT) =>
				term({
					kind: "form-node",
					node: {
						kind: "form-case-effect",
						operation,
						facet: { role: "property", name },
					},
					spelling: "absolute",
				});
			const readCase = testUuid("read-case-properties");
			const asString = (value: Expression): Expression => ({
				kind: "call",
				fn: "string",
				args: [value],
			});
			const product = arith("*", leaf("total"), term(literal(1)));
			const scale = term(literal(10_000_000_000));
			const reads: CaseOperationWrite[] = [
				...writes.map(({ property }) => ({
					property: `seen_${property}`,
					value: asString(leaf(property)),
				})),
				{ property: "copy_total", value: leaf("total") },
				{
					property: "seen_copy",
					value: asString(leaf("copy_total", readCase)),
				},
				{ property: "repeated", value: product },
				{
					property: "seen_repeated",
					value: asString(leaf("repeated", readCase)),
				},
				{ property: "copy_product", value: leaf("repeated", readCase) },
				{
					property: "seen_product_copy",
					value: asString(leaf("copy_product", readCase)),
				},
				{
					property: "unit",
					value: arith("div", leaf("total"), leaf("total")),
				},
				{
					property: "fraction",
					value: arith("div", leaf("unit", readCase), scale),
				},
				{
					property: "seen_fraction",
					value: asString(leaf("fraction", readCase)),
				},
				{
					property: "zero",
					value: ifExpr(
						eq(formField(note), literal("yes")),
						leaf("fraction", readCase),
						term(literal("0")),
					),
				},
				{
					property: "zero_test",
					value: {
						kind: "call",
						fn: "cond",
						args: [
							leaf("zero", readCase),
							term(literal("Yes")),
							term(literal("No")),
						],
					},
				},
				{
					property: "scaled",
					value: arith("*", leaf("fraction", readCase), scale),
				},
				{
					property: "mixed",
					value: ifExpr(
						eq(formField(note), literal("yes")),
						product,
						leaf("original"),
					),
				},
				{ property: "seen_mixed", value: asString(leaf("mixed", readCase)) },
				{
					property: "code",
					value: ifExpr(
						eq(formField(note), literal("yes")),
						term(literal("01")),
						term(literal("")),
					),
				},
				{
					property: "matched",
					value: switchExpr(
						leaf("code", readCase),
						[
							switchCase(literal(0), term(literal("zero"))),
							switchCase(literal(1), term(literal("one"))),
						],
						term(literal("other")),
					),
				},
				{
					property: "chosen",
					value: ifExpr(
						eq(formField(note), literal("yes")),
						leaf("total"),
						leaf("original"),
					),
				},
				{ property: "seen_chosen", value: asString(leaf("chosen", readCase)) },
				{
					property: "label",
					value: concat(term(literal("ID-")), leaf("total")),
				},
				{
					property: "total_match",
					condition: eq(leaf("total"), literal("3000000000")),
					value: term(literal("yes")),
				},
				{
					property: "chosen_match",
					condition: eq(leaf("chosen", readCase), literal("03000000000")),
					value: term(literal("yes")),
				},
			];
			const authored = buildDoc({
				caseTypes: [
					{
						name: "patient",
						properties: [
							...[...writes, ...reads].map(({ property }) => ({
								name: property,
								label: property,
								data_type: "text" as const,
							})),
							{
								name: "invalid_count",
								label: "Invalid count",
								data_type: "int",
							},
							{ name: "ratio", label: "Ratio", data_type: "decimal" },
						],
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
								uuid: formUuid,
								type: "followup",
								name: "Visit",
								fields: [
									f({ uuid: quantity, id: "quantity", kind: "text" }),
									f({ uuid: divisor, id: "divisor", kind: "int" }),
									f({
										uuid: calculated,
										id: "computed_quantity",
										kind: "hidden",
										calculate: asNumber(quantity),
									}),
									f({ uuid: tiny, id: "tiny", kind: "text" }),
									f({ uuid: note, id: "note", kind: "text" }),
								],
							},
						],
					},
				],
			});
			const doc = editDoc(authored, (doc) => {
				doc.forms[formUuid].caseOperations = [
					...(doc.forms[formUuid].caseOperations ?? []),
					{
						uuid: OP_ROOT,
						id: "make_case",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "make_case"],
						},
						writes,
					},
					{
						uuid: readCase,
						id: "read_case",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "read_case"],
						},
						writes: [
							...reads,
							{ property: "external_id", value: leaf("total") },
							{
								property: "location_id",
								value: ifExpr(
									gt(arith("div", n, n), literal(0)),
									product,
									arith("*", leaf("total"), leaf("code", readCase)),
								),
							},
							{ property: "invalid_count", value: count(leaf("invalid")) },
							{
								property: "ratio",
								value: arith(
									"div",
									leaf("total"),
									term(literal(1_000_000_000)),
								),
							},
						],
					},
				];
			});
			assertAdmittedPreviewDoc(doc);
			const store = makeStore();
			await seedSessionCase(store, doc);
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const entry = entrySessionData(doc, formUuid, {
				appId: APP_ID,
				entryKey: ENTRY_KEY,
				caseDatabase: snapshot,
				session: IDENTITY.session,
				boundCases: [{ caseId: SESSION_CASE, caseName: "Ada" }],
				menuSelections: {},
			});
			const input = buildEngineInput(doc, formUuid, null);
			if (!input) throw new Error("Expected the visit form.");
			const engine = new FormEngine(
				input,
				"patient",
				undefined,
				IDENTITY,
				null,
				snapshot,
				{ device: webAppsDevice(), sessionData: entry.data },
			);
			engine.setValue("/data/quantity", "3000000000");
			engine.setValue("/data/divisor", answer === "yes" ? "2" : "0");
			engine.setValue("/data/tiny", "0.0000000001");
			engine.setValue("/data/note", answer);
			await submit(doc, engine, store);
			const saved = await loadCase(store, SESSION_CASE);
			expect(saved?.external_id).toBe("3.0E9");
			// Zero divided by zero is unordered, so it selects the last arm.
			// Only replace() reads that arm's NaN as text before wrapping.
			expect(saved?.location_id).toBe(answer === "yes" ? "3.0E9" : "NaN");
			// Both branches submit the same digits. Only the numeric branch
			// unpacks LongData to Double when a later calculation reads it.
			expect(saved?.properties).toEqual({
				total: "3000000000",
				calculated: "3000000000",
				seen_calculated: "3.0E9",
				copy_total: "3000000000",
				seen_copy: "3.0E9",
				repeated: "3000000000",
				seen_repeated: "3.0E9",
				copy_product: "3000000000",
				seen_product_copy: "3.0E9",
				// Each leaf wraps independently. Multiplying after the
				// division cannot recover the discarded fraction.
				unit: "1",
				fraction: "0",
				seen_fraction: "0",
				zero: "0",
				zero_test: answer === "yes" ? "No" : "Yes",
				scaled: "0",
				mixed: "3000000000",
				seen_mixed: seenChosen,
				code: answer === "yes" ? "01" : "",
				matched: answer === "yes" ? "one" : "other",
				chosen: "3000000000",
				seen_chosen: seenChosen,
				total_match: "yes",
				// Only a numeric comparison ignores the extra leading zero.
				...(answer === "yes" && { chosen_match: "yes" }),
				ratio: "3",
				label: "ID-3.0E9",
				seen_total: "3.0E9",
				original: "3000000000",
				seen_original: "3000000000",
				rounded: "0",
				seen_rounded: "0",
				invalid: "",
				seen_invalid: "",
				invalid_count: 1,
			});
		},
	);

	it.each([
		["basic", "always", "red", "red", "Updated"],
		["advanced", "edit", "red", "red", "Updated"],
		["basic", "always", "blue", "blue", undefined],
		["basic", "always", "", "", "Updated"],
		["basic", "edit", "", "-", "Omitted"],
		["advanced", "always", undefined, "-", "Omitted"],
		["save-to-case", "derived", "red", "red", "Assigned"],
		["save-to-case", "held", "red", "red", "Assigned"],
	] as const)(
		"reads the signed %s create's owner in selected-any (%s, %j)",
		async (carrier, mode, answer, owner, referral) => {
			const direct = carrier === "save-to-case";
			const formUuid = testUuid("register-patient");
			const options = ["red", "blue"].map((value) => ({ value, label: value }));
			const authored = buildDoc({
				appId: APP_ID,
				caseTypes: [
					{ name: "patient", properties: [] },
					{ name: "referral", properties: [] },
					...(direct ? [{ name: "assignment", properties: [] }] : []),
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
								uuid: formUuid,
								name: "Register",
								type: "registration",
								fields: [
									f({ uuid: U("name"), kind: "text", id: "name" }),
									f({
										uuid: U("next_owner"),
										kind: "text",
										id: "next_owner",
										...(answer === undefined && { relevant: matchNone() }),
									}),
									f({ kind: "text", id: "note" }),
									f({ kind: "single_select", id: "choice", options }),
									f({ kind: "multi_select", id: "codes", options }),
								],
							},
						],
					},
				],
			});
			const operations: CaseOperation[] = [
				own({
					name: read("name"),
					...(!direct && { owner: read("next_owner") }),
					...(mode === "edit" && { ownerOnlyIfChanged: true as const }),
				}),
			];
			if (direct)
				operations.push({
					uuid: OP("assignment"),
					id: "assignment",
					action: "create",
					caseType: "assignment",
					target: { kind: "new" },
					name: term(literal("Assignment")),
					owner: read("next_owner"),
				});
			const initial = editDoc(authored, (doc) => {
				if (carrier === "advanced")
					doc.modules[doc.moduleOrder[0]].heldKind = "advanced";
				doc.forms[formUuid].caseOperations = operations;
			});
			const scope = new AuthoringScope(
				readScopeOptions(initial, undefined, formUuid),
			);
			const source = direct
				? "case-change-owner('assignment', 'absolute')"
				: "case-change-property('patient', 'owner_id', 'absolute')";
			// Case Management puts '-' in create. The question supplies an
			// update whose presence distinguishes a blank from a skipped edit.
			const name = direct
				? term(literal("Assigned"))
				: ifExpr(
						parseQueryPredicate(
							"case-change-owner('patient', 'absolute') = '-'",
							scope,
						),
						ifExpr(
							parseQueryPredicate(`count(${source}) = 1`, scope),
							term(literal("Updated")),
							term(literal("Omitted")),
						),
						term(literal("Unexpected create owner")),
					);
			const reader = OP("referral");
			const verdict = mutationCommitVerdict(
				initial,
				addCaseOperationMutations(initial, formUuid, {
					uuid: reader,
					id: "referral",
					action: "create",
					caseType: "referral",
					target: { kind: "new" },
					name,
					condition: parseQueryPredicate(
						`selected-any(#form/codes, if(#form/note = 'yes', #form/choice, ${source}))`,
						scope,
					),
				}),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			let doc = verdict.nextDoc;
			if (mode === "held") {
				const held = mutationCommitVerdict(
					doc,
					[{ kind: "holdPlacements", holds: [...placementsToHold(doc)] }],
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				if (!held.ok) throw new Error(JSON.stringify(held.findings));
				doc = held.nextDoc;
			}
			assertAdmittedPreviewDoc(doc);
			const { placements } = planPlacements(doc, formUuid);
			expect(placements.get(OWN)?.placement.kind).toBe(
				carrier === "advanced" ? "advanced" : "basic",
			);
			if (direct)
				expect(placements.get(OP("assignment"))).toMatchObject({
					placement: { kind: "save-to-case" },
					held: mode === "held",
				});
			expect(placements.get(reader)?.placement.kind).toBe("save-to-case");
			expect(formNeedsOpeningEvidence(doc, formUuid)).toBe(true);
			const store = makeStore(true);
			const caseTypeSchemas = buildCaseTypeMap(doc);
			for (const { name: caseType } of doc.caseTypes ?? [])
				await store.applySchemaChange({
					appId: APP_ID,
					caseType,
					caseTypeSchemas,
				});
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			expect(engine.setValue("/data/name", "Ada")).toBe(true);
			expect(engine.getState("/data/next_owner").visible).toBe(
				answer !== undefined,
			);
			if (answer)
				expect(engine.setValue("/data/next_owner", answer)).toBe(true);
			// Route blank and irrelevant answers through the other branch so
			// the referral still reports whether the owner update was present.
			expect(engine.setValue("/data/note", answer ? "no" : "yes")).toBe(true);
			expect(
				engine.setValue("/data/choice", answer === "red" ? "blue" : "red"),
			).toBe(true);
			expect(engine.setValue("/data/codes", "red")).toBe(true);
			expect(engine.validateAll()).toBe(true);
			const receipt = await submitMutation(
				doc,
				store,
				engine.computeSubmissionMutation({ entryKey: ENTRY_KEY }),
				undefined,
				undefined,
				opening,
			);
			const rows = (caseType: string) =>
				store.query({ reading: SEARCH_READING, appId: APP_ID, caseType });
			const [created] = await rows(direct ? "assignment" : "patient");
			expect(created.owner_id).toBe(owner || ACTOR);
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === created.case_id,
				)?.owner_id,
			).toBe(owner);
			expect(
				receipt.operations.find((op) => op.operationUuid === reader)?.executed,
			).toBe(referral !== undefined);
			expect((await rows("referral")).map((row) => row.case_name)).toEqual(
				referral ? [referral] : [],
			);
		},
	);

	it.each(["yes", "no"])(
		"reads the signed Advanced extension's generated worker update (open %s)",
		async (answer) => {
			const {
				doc: authored,
				formUuid,
				moduleUuid,
			} = placementFixture("followup", {
				operations: (type) => [
					own(),
					childCreate("ext", type, {
						condition: eq(read("status"), choice("status", "yes")),
						links: [ownCaseLink(type, "extension")],
					}),
				],
			});
			const initial = editDoc(authored, (doc) => {
				doc.modules[moduleUuid].heldKind = "advanced";
			});
			const scope = new AuthoringScope(
				readScopeOptions(initial, undefined, formUuid),
			);
			// With only extension links, HQ leaves the create unowned. Nova
			// supplies the worker through the Advanced open action's update.
			const create = "case-change-owner('ext', 'absolute')";
			const update = "case-change-property('ext', 'owner_id', 'absolute')";
			const assigned = parseQueryPredicate(
				`${create} = '-' and count(${update}) = 1 and ${update} = '${ACTOR}'`,
				scope,
			);
			const omitted = parseQueryPredicate(
				`count(${create}) = 0 and count(${update}) = 0`,
				scope,
			);
			const reader: CaseOperation = {
				uuid: OP_ROOT,
				id: "read_extension",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{
						property: "outcome",
						value: ifExpr(
							assigned,
							term(literal("assigned")),
							ifExpr(omitted, term(literal("omitted")), term(literal("other"))),
						),
					},
				],
			};
			const verdict = mutationCommitVerdict(
				initial,
				addCaseOperationMutations(initial, formUuid, reader),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			const doc = verdict.nextDoc;
			assertAdmittedPreviewDoc(doc);
			const { placements } = planPlacements(doc, formUuid);
			expect(placements.get(OP("ext"))?.placement.kind).toBe("advanced");
			expect(placements.get(OP_ROOT)?.placement.kind).toBe("save-to-case");
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "kid",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			expect(engine.setValue("/data/name", "Sam")).toBe(true);
			expect(engine.setValue("/data/status", answer)).toBe(true);
			expect(engine.validateAll()).toBe(true);
			const receipt = await submit(
				doc,
				engine,
				store,
				undefined,
				undefined,
				opening,
			);
			const opened = answer === "yes";
			const expected = { outcome: opened ? "assigned" : "omitted" };
			expect((await loadCase(store, SESSION_CASE))?.properties).toEqual(
				expected,
			);
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				)?.properties,
			).toEqual(expected);
			const kids = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "kid",
			});
			expect(kids.map((row) => [row.case_name, row.owner_id])).toEqual(
				opened ? [["Sam", ACTOR]] : [],
			);
		},
	);

	it("creates a registration's case and its children from the committed form, each named case under the id its entry minted", async () => {
		const { doc, formUuid } = ordinaryAuthorityDoc();
		const store = makeStore();
		const schemas = buildCaseTypeMap(doc);
		for (const caseType of doc.caseTypes ?? []) {
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: caseType.name,
				caseTypeSchemas: schemas,
			});
		}

		const mutation = ordinaryAuthorityMutation(doc, formUuid);
		const projection = validateCaptureSubmissionProjection(mutation);
		const built = buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: doc,
			mutation,
			projection,
			identity: IDENTITY,
		});
		expect(built.ordinaryAction).toEqual({ kind: "registration" });
		const program = built.program;
		// The entry's session names the patient and its one visit, so both
		// are created with the ids the form read; the repeat's orders are
		// named by no datum.
		expect(
			program?.operations.map(({ operation }) => [
				operation.action,
				program.entryCaseKeys?.get(operation.uuid),
			]),
		).toEqual([
			["own", "new-case"],
			["create", "new-child-case:visit"],
			["create", undefined],
		]);
		const envelope = submissionEnvelopeArgs(mutation, APP_ID, {
			...built,
			submissionReceipt: {
				...buildSubmissionReceiptIdentity({
					appId: APP_ID,
					identity: IDENTITY,
					mutation,
					projection,
				}),
				expectedAppMutationSeq: 0,
				blueprintDigest: "0".repeat(64),
			},
		});

		const result = await store.applySubmission(envelope);
		const entryKey = envelope.submissionReceipt.entryKey;
		const patientId = entryDatumCaseId(APP_ID, entryKey, "new-case");
		const visitId = entryDatumCaseId(APP_ID, entryKey, "new-child-case:visit");
		expect(result.primaryCaseIds).toEqual([patientId]);
		expect(result.createdChildren).toEqual([]);
		const patients = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(
			patients.map((row) => [row.case_id, row.case_name, row.properties]),
		).toEqual([[patientId, "Ada", { age: 37 }]]);
		const [visit] = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visit).toMatchObject({
			case_id: visitId,
			case_name: "First visit",
			parent_case_id: patientId,
			properties: { notes: "Checkup" },
		});
		const orders = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "medication_order",
		});
		expect(orders.map((row) => row.case_name).sort()).toEqual([
			"Aspirin",
			"Hydrangea",
		]);
		for (const order of orders) {
			expect(order.parent_case_id).toBe(patientId);
		}
		const ids = new Set([
			patientId,
			visitId,
			...orders.map((row) => row.case_id),
		]);
		expect(ids.size).toBe(4);
	});

	it("names a held registration and its child from the calendar days of their date and time answers", async () => {
		const { doc: authored, formUuid } = ordinaryAuthorityDoc();
		const doc = editDoc(authored, (doc) => {
			const operations = doc.forms[formUuid].caseOperations ?? [];
			const own = operations.find((operation) => operation.action === "own");
			const visit = operations.find(
				(operation) =>
					operation.action === "create" && operation.caseType === "visit",
			);
			if (own?.action !== "own" || visit?.action !== "create")
				throw new Error("Expected the registration's own case and its visit");
			// HQ names each case from a date and time question, which the reader
			// holds as its calendar day on the held basic action.
			const dayOf = (id: string): Expression => {
				const field = Object.values(doc.fields).find((one) => one.id === id);
				if (field === undefined) throw new Error(`No ${id} question`);
				doc.fields[field.uuid] = { ...field, kind: "datetime" } as typeof field;
				return formatDate(dateCoerce(term(formField(field.uuid))), "%Y-%m-%d");
			};
			// Web Apps has no date and time entry, so the app runs only on Android.
			doc.appSettings = { ...doc.appSettings, runsOnlyOn: "android" };
			own.name = dayOf("patient_name");
			own.placement = { kind: "basic", slot: "own" };
			visit.name = dayOf("visit_name");
			visit.placement = { kind: "basic", slot: "subcase", index: 0 };
		});
		const operations = doc.forms[formUuid].caseOperations ?? [];
		const own = operations.find((operation) => operation.action === "own");
		const visit = operations.find(
			(operation) =>
				operation.action === "create" && operation.caseType === "visit",
		);
		if (own === undefined || visit === undefined)
			throw new Error("Expected the registration's own case and its visit");
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		const placements = planPlacements(doc, formUuid).placements;
		expect(placements.get(own.uuid)?.placement).toMatchObject({
			kind: "basic",
			slot: "own",
		});
		expect(placements.get(visit.uuid)?.placement).toMatchObject({
			kind: "basic",
			slot: "subcase",
		});
		const store = makeStore();
		const schemas = buildCaseTypeMap(doc);
		for (const caseType of doc.caseTypes ?? [])
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: caseType.name,
				caseTypeSchemas: schemas,
			});
		const input = buildEngineInput(doc, formUuid, null);
		if (!input) throw new Error("Expected the registration form");
		const device = androidDevice();
		const engine = new FormEngine(
			input,
			"patient",
			undefined,
			IDENTITY,
			null,
			null,
			{ device },
		);
		engine.setValue("/data/age", "37");
		engine.setValue("/data/visit_notes", "Checkup");
		// CommCare requires the question each created case is named from.
		expect(engine.validateAll()).toBe(false);
		expect(engine.getState("/data/patient_name").required).toBe(true);
		expect(engine.getState("/data/visit_name").required).toBe(true);
		engine.setValue("/data/patient_name", "2025-04-06T06:24:47.125Z");
		engine.setValue("/data/visit_name", "2025-04-07T06:24:47.125Z");
		expect(engine.validateAll()).toBe(true);
		const mutation = engine.computeSubmissionMutation({ entryKey: ENTRY_KEY });
		const projection = validateCaptureSubmissionProjection(mutation);
		const built = buildCaseOperationProgramFromDoc({
			device,
			blueprint: doc,
			mutation,
			projection,
			identity: IDENTITY,
			viewerTimeZone: "America/Los_Angeles",
		});
		const envelope = submissionEnvelopeArgs(mutation, APP_ID, {
			...built,
			submissionReceipt: {
				...buildSubmissionReceiptIdentity({
					appId: APP_ID,
					identity: IDENTITY,
					mutation,
					projection,
				}),
				expectedAppMutationSeq: 0,
				blueprintDigest: "0".repeat(64),
			},
		});
		await store.applySubmission(envelope);
		const [patient] = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		const [child] = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		// The worker's local calendar day, as Core's untyped create leaf keeps it.
		expect(patient?.case_name).toBe("2025-04-05");
		expect(child).toMatchObject({
			case_name: "2025-04-06",
			parent_case_id: patient?.case_id,
		});
	});

	it.each([
		["child", "explicit", "text"],
		["extension", "explicit", "text"],
		["child", "case sharing", "text"],
		["extension", "case sharing", "text"],
		["extension", "blank owner", "text"],
		["extension", "edited space", "text"],
		["extension", "edited empty", "text"],
		["extension", "explicit", "relocated answer"],
		["child", "explicit", "multiple choices"],
		["extension", "explicit", "multiple choices"],
		["child extension", "explicit", "multiple choices"],
	] as const)(
		"executes the signed Advanced relationship %s with %s and %s",
		async (relationship, owner, source) => {
			const {
				doc: initial,
				formUuid,
				moduleUuid,
			} = advancedFixture({
				menu: "members",
				formType: "followup",
				configure(doc) {
					doc.appSettings.caseSharing = owner === "case sharing";
					if (source === "relocated answer") {
						const stored = testUuid("relationship-storage-group");
						doc.fields[stored] = { uuid: stored, id: "storage", kind: "group" };
						doc.fieldOrder[UNDER_TEST] = [
							...doc.fieldOrder[UNDER_TEST],
							stored,
						];
						doc.fieldParent[stored] = UNDER_TEST;
						doc.fieldOrder[stored] = [];
						doc.fields[U("name")].submissionPlacement = { parent: stored };
					}
					if (source === "multiple choices") {
						const question = doc.fields[U("status")];
						if (question?.kind !== "single_select")
							throw new Error(
								"Expected the question to configure for the link",
							);
						doc.fields[U("status")] = {
							uuid: question.uuid,
							id: question.id,
							label: question.label,
							kind: "multi_select",
							optionsSource: {
								kind: "inline",
								options: ["child", "extension"].map((value) => ({
									uuid: testUuid(`link-answer-${value}`),
									value,
									label: proseText(value),
								})),
							},
						};
					}
					doc.forms[UNDER_TEST].caseSelections = [
						...formCaseSelections(settledCopyOf(doc), UNDER_TEST),
					];
					doc.forms[UNDER_TEST].caseOperations = [
						{
							uuid: testUuid("relationship-own"),
							id: "member",
							action: "own",
							writes: [{ property: "age", value: read("age") }],
						},
					];
				},
			});
			const selections = formCaseSelections(initial, formUuid);
			const parent = selections[0];
			const linked = testUuid("relationship-household");
			const create = {
				uuid: testUuid("relationship-child"),
				id: "linked_visit",
				action: "create",
				caseType: "visit",
				name: read("name"),
				...(owner !== "case sharing" && { owner: read("owner_q") }),
				...((owner === "edited space" || owner === "edited empty") && {
					ownerOnlyIfChanged: true,
				}),
				target: { kind: "new" },
				links: [
					{
						identifier: "sponsor",
						targetType: "household",
						relationship: "child",
						relationshipQuestion: U(
							source === "multiple choices" ? "status" : "name",
						),
						target: {
							kind: "expression",
							expr: term({
								kind: "session-datum",
								datum: { kind: "form-selection", selection: parent.uuid },
							}),
						},
					},
				],
			} satisfies CaseOperation;
			const verdict = mutationCommitVerdict(
				initial,
				addCaseOperationMutations(initial, formUuid, create),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			const doc = verdict.nextDoc;
			const store = makeStore(true);
			const catalog = buildCaseTypeMap(doc);
			for (const caseType of ["household", "member", "visit"])
				await store.applySchemaChange({
					appId: APP_ID,
					caseType,
					caseTypeSchemas: catalog,
				});
			for (const [caseId, type] of [
				[linked, "household"],
				[SESSION_CASE, "member"],
			] as const)
				await store.insert({
					appId: APP_ID,
					row: {
						case_id: caseId,
						case_type: type,
						case_name: type,
						status: "open",
						properties: {},
						...(type === "member" && { parent_case_id: linked }),
					},
				});
			const device = webAppsDevice();
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const choices = selections.map(({ uuid: selection }, index) => ({
				selection,
				caseId: index === 0 ? linked : SESSION_CASE,
			}));
			const ready = entrySessionData(doc, formUuid, {
				appId: APP_ID,
				entryKey: ENTRY_KEY,
				caseDatabase: snapshot,
				session: IDENTITY.session,
				boundCases: [],
				menuSelections: {},
				entryChoices: choices.map(({ selection, caseId }) => ({
					selectionUuid: selection,
					caseId,
					caseName: caseId === linked ? "household" : "member",
				})),
			});
			expect(ready.nextSelection).toBeUndefined();
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device,
				module: moduleUuid,
				form: formUuid,
				entry: ENTRY_KEY,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "synthetic relationship opening key";
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices,
				primaryCaseIds: [SESSION_CASE],
				datums: { ...ready.datumsByRef },
				resolvedEntries: { ...ready.resolvedEntryValues },
				sessionData: { ...ready.data },
				complete: true,
			});
			const input = buildEngineInput(doc, formUuid, null);
			if (!input) throw new Error("Expected the linked visit form");
			const engine = new FormEngine(
				input,
				"member",
				undefined,
				IDENTITY,
				null,
				snapshot,
				{ device, sessionData: ready.data },
			);
			expect(
				engine.setValue(
					source === "relocated answer" ? "/data/storage/name" : "/data/name",
					source === "multiple choices" ? "New visit" : relationship,
				),
			).toBe(true);
			if (source === "multiple choices")
				engine.setValue("/data/status", relationship);
			engine.setValue(
				"/data/owner_q",
				owner === "edited space"
					? " "
					: owner === "blank owner" || owner === "edited empty"
						? ""
						: " assigned-owner ",
			);
			expect(engine.validateAll()).toBe(true);
			const mutation = engine.computeSubmissionMutation({
				caseIds: [SESSION_CASE],
				entryKey: ENTRY_KEY,
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				device,
				blueprint: doc,
				mutation,
				projection,
				identity: IDENTITY,
				opening: await verifyFormOpening(secret, audience, signed),
				...(owner === "case sharing" && {
					workerGroups: [],
					workerScopeRevision: { project: "0", places: "0" },
				}),
			});
			const submission = store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: audience.blueprintDigest,
					},
				}),
			);
			const db = dbHandle.db as unknown as Kysely<Database>;
			if (relationship === "child extension") {
				await expect(submission).rejects.toMatchObject({
					rejection: {
						kind: "expression",
						slot: "linked case relationship",
						reason: "invalid-value",
					},
				});
				expect(
					await db
						.selectFrom("cases")
						.select("case_id")
						.where("app_id", "=", APP_ID)
						.where("case_type", "=", "visit")
						.execute(),
				).toEqual([]);
				return;
			}
			const receipt = await submission;
			const stored = await db
				.selectFrom("cases")
				.select(["owner_id", "case_id"])
				.where("app_id", "=", APP_ID)
				.where("case_type", "=", "visit")
				.executeTakeFirstOrThrow();
			const receivedOwner = {
				explicit: " assigned-owner ",
				"case sharing": relationship === "extension" ? "-" : ACTOR,
				"blank owner": ACTOR,
				"edited space": " ",
				"edited empty": "-",
			}[owner];
			expect(stored.owner_id).toBe(receivedOwner);
			expect(
				receipt.caseDatabasePatch?.rows.find(
					({ case_id }) => case_id === stored.case_id,
				)?.owner_id,
			).toBe(owner === "blank owner" ? "" : receivedOwner.trim());
			const edge = await db
				.selectFrom("case_indices")
				.select(["identifier", "relationship", "ancestor_id"])
				.where("case_id", "=", stored.case_id)
				.executeTakeFirstOrThrow();
			expect(edge).toEqual({
				identifier: "sponsor",
				relationship,
				ancestor_id: linked,
			});
		},
	);

	it("refuses zero or multiple eligible groups and writes the single restored owner to the actual case rows", async () => {
		const { doc, formUuid } = ordinaryAuthorityDoc();
		const sharing = editDoc(doc, (draft) => {
			draft.appSettings.caseSharing = true;
		});
		const owners = [{ id: "north-circle", name: "North", details: [] }];
		expect(() => ordinaryAuthorityMutation(sharing, formUuid, [])).toThrow();
		expect(() =>
			ordinaryAuthorityMutation(sharing, formUuid, [...owners, ...owners]),
		).toThrow();
		const store = makeStore();
		for (const type of doc.caseTypes ?? [])
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: type.name,
				caseTypeSchemas: buildCaseTypeMap(sharing),
			});
		const mutation = ordinaryAuthorityMutation(sharing, formUuid, owners),
			projection = validateCaptureSubmissionProjection(mutation);
		const built = buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: sharing,
			identity: IDENTITY,
			projection,
			mutation,
			workerGroups: owners,
			workerScopeRevision: { project: "0", places: "0" },
		});
		const expectedOperations = built.program?.groupDefaults?.operations;
		expect(expectedOperations?.length).toBeGreaterThan(0);
		const submission = submissionEnvelopeArgs(mutation, APP_ID, {
			...built,
			submissionReceipt: {
				...buildSubmissionReceiptIdentity({
					appId: APP_ID,
					identity: IDENTITY,
					mutation,
					projection,
				}),
				expectedAppMutationSeq: 0,
				blueprintDigest: "0".repeat(64),
			},
		});
		await sql`INSERT INTO lookup_project_state(project_id,revision) VALUES (${PROJECT},1) ON CONFLICT(project_id) DO UPDATE SET revision=1`.execute(
			dbHandle.db,
		);
		await expect(store.applySubmission(submission)).rejects.toThrow(
			/groups or places changed/,
		);
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			}),
		).toEqual([]);
		const fresh = buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: sharing,
			identity: IDENTITY,
			projection,
			mutation,
			workerGroups: owners,
			workerScopeRevision: { project: "1", places: "0" },
		});
		await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, {
				...fresh,
				submissionReceipt: submission.submissionReceipt,
			}),
		);
		const [patient] = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(patient.owner_id).toBe(owners[0].id);
	});

	it.each([
		["no", 0, undefined],
		["yes", 1, "open"],
		["yes and close", 1, "closed"],
	] as const)(
		"runs a registration's own case under its open and close conditions (%s)",
		async (answer, created, status) => {
			const doc = buildDoc(
				{
					appName: "Conditional registration",
					caseTypes: [{ name: "patient", properties: [] }],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									name: "Register",
									type: "registration",
									fields: [
										f({
											kind: "text",
											id: "name",
											caseWrite: {
												caseType: "patient",
												property: "case_name",
											},
										}),
										f({ kind: "text", id: "consent" }),
									],
								},
							],
						},
					],
				},
				(draft) => {
					const [formUuid] = Object.keys(draft.forms);
					const consent = Object.values(draft.fields).find(
						(field) => field.id === "consent",
					);
					if (formUuid === undefined || consent === undefined) return;
					draft.forms[formUuid] = {
						...draft.forms[formUuid],
						// Create the case on consent; close it again at once when
						// the answer also says to close it.
						openCondition: or(
							eq(formField(consent.uuid), literal("yes")),
							eq(formField(consent.uuid), literal("yes and close")),
						),
						closeCondition: eq(
							formField(consent.uuid),
							literal("yes and close"),
						),
					};
				},
			);
			const formUuid = Object.keys(doc.forms)[0] as Uuid;
			const store = makeStore();
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "patient",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/name", "Amina");
			engine.setValue("/data/consent", answer);
			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation,
				projection,
				identity: IDENTITY,
			});
			await store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: "0".repeat(64),
					},
				}),
			);
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				includeHeld: true,
			});
			expect(rows).toHaveLength(created);
			if (status !== undefined) {
				expect(rows[0]).toMatchObject({ case_name: "Amina", status });
			}
		},
	);

	it.each([false, true])(
		"uses the captured answer to resolve a dynamic create type through Preview (primary guard label %s)",
		async (keepPrimaryGuardLabel) => {
			const answer = testUuid("case-type-answer");
			const doc = buildDoc(
				{
					appId: APP_ID,
					caseTypes: [
						{ name: "person", properties: [] },
						{ name: "visitor", properties: [] },
					],
					modules: [
						{
							name: "Intake",
							forms: [
								{
									name: "Check in",
									type: "survey",
									fields: [f({ kind: "text", id: "selection", uuid: answer })],
								},
							],
						},
					],
				},
				(draft) => {
					const form = Object.values(draft.forms)[0];
					if (form === undefined) throw new Error("Expected the intake form.");
					form.caseOperations = [
						{
							uuid: OP_ROOT,
							id: "new_record",
							action: "create",
							caseType: "person",
							target: { kind: "new" },
							...(keepPrimaryGuardLabel && {
								placement: {
									kind: "save-to-case" as const,
									path: ["nova_operations", "new_record"] as [string, string],
								},
							}),
							name: term(literal("Checked in")),
							typeChoice: {
								condition: eq(formField(answer), literal("person")),
								otherwise: "visitor",
								...(keepPrimaryGuardLabel && {
									keepPrimaryGuardLabel: true as const,
								}),
							},
							writes: [
								{ property: "selection", value: term(formField(answer)) },
							],
						},
					];
				},
			);
			const formUuid = Object.keys(doc.forms)[0] as Uuid;
			const store = makeStore();
			const caseTypeSchemas = buildCaseTypeMap(doc);
			for (const caseType of ["person", "visitor"])
				await store.applySchemaChange({
					appId: APP_ID,
					caseType,
					caseTypeSchemas,
				});
			const input = buildEngineInput(doc, formUuid, null);
			if (input === undefined) throw new Error("Expected the intake form.");
			const engine = new FormEngine(input);
			engine.setValue("/data/selection", "guest");
			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation,
				projection,
				identity: IDENTITY,
			});
			await store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: "0".repeat(64),
					},
				}),
			);
			const readCases = (caseType: string) =>
				store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType,
				});
			expect(await readCases("person")).toEqual([]);
			expect(await readCases("visitor")).toEqual([
				expect.objectContaining({
					case_type: "visitor",
					case_name: "Checked in",
					properties: { selection: "guest" },
				}),
			]);
		},
	);

	it("closes the complete ordered selection when the committed close condition holds", async () => {
		const { doc, formUuid } = conditionalCloseDoc();
		const store = makeStore();
		await seedSessionCase(store, doc);
		await seedSecondSessionCase(store);

		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/close_when", "done");
		const mutation = engine.computeSubmissionMutation({
			caseIds: [SECOND_SESSION_CASE, SESSION_CASE],
			entryKey: ENTRY_KEY,
		});
		const projection = validateCaptureSubmissionProjection(mutation);
		const built = buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: doc,
			mutation,
			projection,
			identity: IDENTITY,
		});
		expect(built).toMatchObject({
			ordinaryFormType: "close",
			ordinaryAction: {
				kind: "close",
				caseIds: [SECOND_SESSION_CASE, SESSION_CASE],
				caseType: "patient",
				selection: { kind: "multiple", maximum: 4 },
			},
		});
		expect(built.program?.ownCase).toEqual({
			caseType: "patient",
			formType: "close",
			closeCondition: doc.forms[formUuid]?.closeCondition,
		});
		const envelope = submissionEnvelopeArgs(mutation, APP_ID, {
			...built,
			submissionReceipt: {
				...buildSubmissionReceiptIdentity({
					appId: APP_ID,
					identity: IDENTITY,
					mutation,
					projection,
				}),
				expectedAppMutationSeq: 0,
				blueprintDigest: "0".repeat(64),
			},
		});

		const result = await store.applySubmission(envelope);
		expect(result.primaryCaseIds).toEqual([SECOND_SESSION_CASE, SESSION_CASE]);
		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(
			rows
				.filter((row) =>
					[SESSION_CASE, SECOND_SESSION_CASE].includes(row.case_id),
				)
				.map((row) => row.status),
		).toEqual(["closed", "closed"]);
	});

	it("keeps every selected case open when the committed close condition is false", async () => {
		const { doc, formUuid } = conditionalCloseDoc();
		const store = makeStore();
		await seedSessionCase(store, doc);
		await seedSecondSessionCase(store);

		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/close_when", "not yet");
		const mutation = engine.computeSubmissionMutation({
			caseIds: [SESSION_CASE, SECOND_SESSION_CASE],
			entryKey: ENTRY_KEY,
		});
		const projection = validateCaptureSubmissionProjection(mutation);
		const built = buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: doc,
			mutation,
			projection,
			identity: IDENTITY,
		});
		const envelope = submissionEnvelopeArgs(mutation, APP_ID, {
			...built,
			submissionReceipt: {
				...buildSubmissionReceiptIdentity({
					appId: APP_ID,
					identity: IDENTITY,
					mutation,
					projection,
				}),
				expectedAppMutationSeq: 0,
				blueprintDigest: "0".repeat(64),
			},
		});
		expect(envelope.ordinary.kind).toBe("close");

		await store.applySubmission(envelope);
		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(
			rows
				.filter((row) =>
					[SESSION_CASE, SECOND_SESSION_CASE].includes(row.case_id),
				)
				.map((row) => row.status),
		).toEqual(["open", "open"]);
	});

	const sharedOwn = testUuid("shared-calculation-own");
	const sharedText = testUuid("shared-calculation-text");
	const sharedAge = testUuid("shared-calculation-age");
	const sharedWeight = testUuid("shared-calculation-weight");
	function sharedCalculationDoc(
		writes: CaseOperationWrite[],
		...later: CaseOperation[]
	) {
		const form = testUuid("shared-calculation-form");
		const doc = buildDoc(
			{
				caseTypes: [
					{
						name: "patient",
						properties: [
							{ name: "outcome", label: "Outcome", data_type: "text" },
							{ name: "ratio", label: "Ratio", data_type: "decimal" },
							{ name: "seen", label: "Seen", data_type: "text" },
							{ name: "updates", label: "Updates", data_type: "int" },
						],
					},
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: { kind: "multiple", maximum: 4 },
						},
						forms: [
							{
								uuid: form,
								name: "Review",
								type: "followup",
								fields: [
									{ uuid: sharedText, kind: "text", id: "text" },
									{ uuid: sharedAge, kind: "int", id: "age" },
									{ uuid: sharedWeight, kind: "decimal", id: "weight" },
								],
							},
						],
					},
				],
			},
			(draft) => {
				draft.appSettings.runsOnlyOn = "web-apps";
				draft.forms[form].caseOperations = [
					{ uuid: sharedOwn, action: "own", id: "patient", writes },
					...later,
				];
			},
		);
		return { doc, form };
	}

	// Both blocks run inside one selected row. Filter that row's update
	// leaf, as in .../update/ratio[1].
	function sharedUpdateLeaf(
		property: string,
		predicate: Expression = term(literal(1)),
	) {
		const leaf = {
			kind: "form-case-effect",
			operation: sharedOwn,
			facet: { role: "property", name: property },
		} as const;
		return term({
			kind: "form-node",
			spelling: "absolute",
			node: leaf,
			filters: [{ step: leaf, where: [predicate] }],
		});
	}

	it("reads the trimmed shared external ID in a later Save to Case update", async () => {
		const externalId = sharedUpdateLeaf("external_id");
		const { doc, form } = sharedCalculationDoc(
			[{ property: "external_id", value: term(formField(sharedText)) }],
			{
				uuid: testUuid("copy-shared-id"),
				id: "copy_id",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{
						property: "outcome",
						value: { kind: "call", fn: "string", args: [externalId] },
					},
				],
			},
		);
		const engine = engineFor(doc, form);
		const store = makeStore();
		await seedSessionCase(store, doc);
		await seedSecondSessionCase(store);
		const caseIds = [SESSION_CASE, SECOND_SESSION_CASE];
		expect(engine.setValue("/data/text", "  A-007  ")).toBe(true);
		await submitMutation(
			doc,
			store,
			engine.computeSubmissionMutation({ caseIds, entryKey: ENTRY_KEY }),
		);
		for (const caseId of caseIds)
			expect(await loadCase(store, caseId)).toMatchObject({
				external_id: "A-007",
				properties: { outcome: "A-007" },
			});
	});

	async function seedSharedSelection(
		store: CaseStore,
		doc: BlueprintDoc,
		properties: Record<string, string | number> = { outcome: "old" },
	) {
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const selected = [SESSION_CASE, SECOND_SESSION_CASE];
		const neighbor = "unselected";
		for (const caseId of [...selected, neighbor]) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: caseId,
					case_type: "patient",
					case_name: caseId,
					status: "open",
					external_id: caseId,
					properties,
				},
			});
		}
		return { selected, neighbor };
	}

	const sharedAnswer = term(formField(sharedText));
	const sharedWrites = {
		number: {
			property: "outcome",
			value: { kind: "call", fn: "number", args: [sharedAnswer] },
			condition: neq(sharedAnswer, literal("")),
		},
		text: {
			property: "outcome",
			value: sharedAnswer,
			condition: eq(sharedAnswer, literal("approved")),
		},
		division: {
			property: "ratio",
			value: arith(
				"div",
				term(formField(sharedAge)),
				term(formField(sharedWeight)),
			),
			condition: eq(sharedAnswer, literal("approved")),
		},
	} satisfies Record<string, CaseOperationWrite>;
	const priorValues = { outcome: "old", ratio: 3.5 };
	const clearedRatio = { outcome: "old", ratio: "" };
	it.each([
		["number", {}, true, priorValues],
		["text", { text: "pending" }, true, priorValues],
		["text", {}, false, priorValues],
		["division", { text: "pending", age: "12", weight: "" }, true, priorValues],
		["division", { text: "pending", age: "0", weight: "0" }, true, priorValues],
		[
			"division",
			{ text: "approved", age: "12", weight: "" },
			true,
			clearedRatio,
		],
		[
			"division",
			{ text: "approved", age: "0", weight: "0" },
			true,
			clearedRatio,
		],
	] as const)(
		"stamps a signed shared update only for a present source and applies the leaf condition separately (%s, %j)",
		async (source, answers, present, properties) => {
			const { doc, form } = sharedCalculationDoc([sharedWrites[source]]);
			const store = makeStore(true);
			const { selected, neighbor } = await seedSharedSelection(
				store,
				doc,
				priorValues,
			);
			const before = new Date("2024-01-01T00:00:00Z");
			await sql`
				UPDATE cases SET opened_on = ${before}, modified_on = ${before}
				WHERE app_id = ${APP_ID} AND project_id = ${PROJECT}
			`.execute(dbHandle.db);
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device: webAppsDevice(),
				module: doc.moduleOrder[0],
				form,
				entry: ENTRY_KEY,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "synthetic shared update opening";
			const signed = await signFormOpening(secret, audience, {
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: selected,
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			const engine = engineFor(doc, form);
			for (const [id, answer] of Object.entries<string>(answers))
				if (answer) expect(engine.setValue(`/data/${id}`, answer)).toBe(true);
			const result = await submitMutation(
				doc,
				store,
				engine.computeSubmissionMutation({
					caseIds: selected,
					entryKey: ENTRY_KEY,
				}),
				undefined,
				undefined,
				await verifyFormOpening(secret, audience, signed),
			);

			// Blank Text omits the group. number(blank), 12 div blank and
			// 0 div 0 give NaN. Its nonempty string keeps the update, and
			// only an approved division sends a blank ratio leaf.
			const patch = result.caseDatabasePatch;
			expect(patch?.unchangedCaseIds).toBe(present ? undefined : "all");
			expect(patch?.rows).toHaveLength(selected.length);
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			});
			for (const caseId of selected) {
				const saved = rows.find((row) => row.case_id === caseId);
				expect(saved?.properties).toEqual(properties);
				if (present)
					expect(saved?.modified_on?.getTime()).toBeGreaterThan(
						before.getTime(),
					);
				else expect(saved?.modified_on).toEqual(before);
				const local = patch?.rows.find((row) => row.case_id === caseId);
				expect(local).toMatchObject({
					modified_on: saved?.modified_on,
					properties,
				});
			}
			expect(rows.find((row) => row.case_id === neighbor)).toMatchObject({
				modified_on: before,
				properties: priorValues,
			});
		},
	);

	// The end is still negative after counting back from the end of "x".
	// Core and the submission calculator both fail if this test runs.
	const invalidSubstringTest = eq(
		{
			kind: "call",
			fn: "substr",
			args: [term(literal("x")), term(literal(0)), term(literal(-2))],
		},
		literal("x"),
	);
	it.each([
		["ratio", { text: "approved", age: "12", weight: "" }, 1, ""],
		["ratio", { text: "approved", age: "0", weight: "0" }, 1, ""],
		["ratio", { text: "pending", age: "0", weight: "0" }, 0, ""],
		["outcome", { text: "" }, 0, ""],
		["outcome", { text: "ready" }, 1, "ready"],
	] as const)(
		"counts a blank shared update separately from an omitted leaf in a later Save to Case update (%s, %j)",
		async (property, answers, updates, seen) => {
			const leaf = sharedUpdateLeaf(property);
			const reader = testUuid("read-shared-update");
			const { doc, form } = sharedCalculationDoc(
				[
					property === "ratio"
						? sharedWrites.division
						: {
								property,
								value: sharedAnswer,
								// A blank shared answer omits this row without
								// evaluating its condition, even for a later read.
								condition: or(
									eq(sharedAnswer, literal("ready")),
									invalidSubstringTest,
								),
							},
				],
				{
					uuid: reader,
					id: "read_update",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{ property: "updates", value: count(leaf) },
						{
							property: "seen",
							value: { kind: "call", fn: "string", args: [leaf] },
						},
					],
				},
			);
			const engine = engineFor(doc, form);
			const { placements } = planPlacements(doc, form);
			expect(placements.get(reader)?.placement.kind).toBe("save-to-case");
			const store = makeStore();
			const { selected, neighbor } = await seedSharedSelection(
				store,
				doc,
				priorValues,
			);
			for (const [id, answer] of Object.entries<string>(answers))
				if (answer) expect(engine.setValue(`/data/${id}`, answer)).toBe(true);
			const result = await submitMutation(
				doc,
				store,
				engine.computeSubmissionMutation({
					caseIds: selected,
					entryKey: ENTRY_KEY,
				}),
			);
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			});
			for (const caseId of selected) {
				const stored = rows.find((row) => row.case_id === caseId);
				const local = result.caseDatabasePatch?.rows.find(
					(row) => row.case_id === caseId,
				);
				expect(stored?.properties).toMatchObject({ updates, seen });
				expect(local?.properties).toMatchObject({ updates, seen });
			}
			expect(rows.find((row) => row.case_id === neighbor)?.properties).toEqual(
				priorValues,
			);
		},
	);

	it.each(["", "pending"])(
		"runs a shared condition's generated leaf filter only for a present answer, even on a later read (%j)",
		async (answer) => {
			// The sibling is always present. Filtering it would fail, so only
			// the absence of the outcome answer can skip that condition.
			const sibling = sharedUpdateLeaf("seen", invalidSubstringTest);
			const { doc, form } = sharedCalculationDoc(
				[
					{ property: "seen", value: term(literal("marker")) },
					{
						property: "outcome",
						value: sharedAnswer,
						condition: gt(count(sibling), literal(0)),
					},
				],
				{
					uuid: testUuid("read-filtered-shared-update"),
					id: "read_update",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{ property: "updates", value: count(sharedUpdateLeaf("outcome")) },
					],
				},
			);
			const engine = engineFor(doc, form);
			if (answer) expect(engine.setValue("/data/text", answer)).toBe(true);
			const store = makeStore();
			const { selected } = await seedSharedSelection(store, doc);
			const submission = submitMutation(
				doc,
				store,
				engine.computeSubmissionMutation({
					caseIds: selected,
					entryKey: ENTRY_KEY,
				}),
			);
			if (answer) {
				await expect(submission).rejects.toMatchObject({
					name: "SubmissionRejectedError",
					cause: { code: "22011" },
					rejection: { kind: "expression", reason: "invalid-value" },
				});
			} else {
				await submission;
			}
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			});
			for (const caseId of selected)
				expect(rows.find((row) => row.case_id === caseId)?.properties).toEqual(
					answer
						? { outcome: "old" }
						: { outcome: "old", seen: "marker", updates: 0 },
				);
		},
	);

	it("clears a shared calculated property and external ID on just the selected cases when number() returns NaN", async () => {
		const number: Expression = {
			kind: "call",
			fn: "number",
			args: [term(formField(sharedText))],
		};
		const { doc, form } = sharedCalculationDoc([
			{ property: "outcome", value: number },
			{ property: "external_id", value: number },
		]);
		const store = makeStore();
		const { selected, neighbor } = await seedSharedSelection(store, doc);
		const engine = engineFor(doc, form);
		expect(engine.setValue("/data/text", "Alice")).toBe(true);
		const result = await submitMutation(
			doc,
			store,
			engine.computeSubmissionMutation({
				caseIds: selected,
				entryKey: ENTRY_KEY,
			}),
		);
		// string(NaN) makes the shared group and both rows present. Core
		// wraps each untyped result as blank, including the external ID.
		const cleared = { external_id: "", properties: { outcome: "" } };
		for (const caseId of selected) {
			expect(
				result.caseDatabasePatch?.rows.find((row) => row.case_id === caseId),
			).toMatchObject(cleared);
		}
		const { rows } =
			await sql`SELECT case_id, external_id, properties FROM cases
			WHERE app_id=${APP_ID} AND project_id=${PROJECT} AND case_type='patient'
			ORDER BY case_id`.execute(dbHandle.db);
		expect(rows).toEqual([
			{ case_id: SESSION_CASE, ...cleared },
			{ case_id: SECOND_SESSION_CASE, ...cleared },
			{
				case_id: neighbor,
				external_id: neighbor,
				properties: { outcome: "old" },
			},
		]);
	});

	// The own change of a form whose menu chooses several cases is a Save to
	// Case block of its own, and so is a follow-up's own write under a
	// condition Case Management cannot state. A later block of the same case
	// that saves the same property, and a block that closes it, run after it
	// on a device and on HQ's server (`casexml/apps/case/xform.py::
	// order_updates` keeps one case's updates in submitted order and moves a
	// close after them), on every selected case.
	it.each([
		["several selected cases", true],
		["a guarded own write", false],
	] as const)(
		"keeps the later block's value and closes the case beside an own change in a block of its own (%s)",
		async (_name, severalCases) => {
			const base = caseListConfig([{ field: "case_name", header: "Name" }]);
			const doc = buildDoc(
				{
					appName: "Own case beside",
					caseTypes: [
						{
							name: "patient",
							properties: [
								{
									name: "outcome",
									label: proseText("Outcome"),
									data_type: "text",
								},
							],
						},
					],
					modules: [
						{
							uuid: "60000000-0000-4000-8000-00000000a030",
							name: "Patients",
							caseType: "patient",
							caseListConfig: severalCases
								? { ...base, selection: { kind: "multiple", maximum: 4 } }
								: base,
							forms: [
								{
									uuid: "60000000-0000-4000-8000-00000000a031",
									name: "Review",
									type: "followup",
									fields: [
										f({
											kind: "text",
											id: "note",
											label: proseText("Note"),
										}),
									],
								},
							],
						},
					],
				},
				(draft) => {
					const [form] = Object.keys(draft.forms);
					const note = Object.values(draft.fields).find(
						(field) => field.id === "note",
					);
					if (form === undefined || note === undefined) return;
					const answer = term(formField(note.uuid));
					draft.forms[form].caseOperations = [
						{
							uuid: testUuid("own-beside-own"),
							id: "patient",
							action: "own",
							writes: [
								{
									property: "outcome",
									value: answer,
									...(!severalCases && {
										condition: eq(answer, literal("seen")),
									}),
								},
							],
						},
						{
							uuid: testUuid("own-beside-again"),
							id: "again",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{
									property: "outcome",
									value: term(literal("From the later change")),
								},
							],
						},
						{
							uuid: testUuid("own-beside-shut"),
							id: "shut",
							action: "close",
							caseType: "patient",
							target: { kind: "session" },
						},
					];
					if (severalCases) draft.appSettings.runsOnlyOn = "web-apps";
				},
			);
			const formUuid = Object.keys(doc.forms)[0] as Uuid;
			const { placements } = planPlacements(doc, formUuid);
			expect(
				[...placements.values()].map(({ placement }) => placement.kind),
			).toEqual(["save-to-case", "save-to-case", "save-to-case"]);
			const store = makeStore();
			await seedSessionCase(store, doc);
			await seedSecondSessionCase(store);
			const selected = severalCases
				? [SECOND_SESSION_CASE, SESSION_CASE]
				: [SESSION_CASE];

			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/note", "seen");
			const mutation = engine.computeSubmissionMutation({
				caseIds: selected,
				entryKey: ENTRY_KEY,
			});
			await submitMutation(doc, store, mutation);
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			});
			expect(
				[SESSION_CASE, SECOND_SESSION_CASE].map((caseId) => {
					const row = rows.find((one) => one.case_id === caseId);
					return [row?.status, row?.properties.outcome];
				}),
			).toEqual([
				["closed", "From the later change"],
				severalCases
					? ["closed", "From the later change"]
					: ["open", undefined],
			]);
		},
	);

	// A create whose case ID an answer keys can name the case the worker
	// chose, and gives that case its own type and name on a device
	// (`CaseXmlParser.createCase` under `acceptCreateOverwrites`) and on HQ's
	// server (`update_strategy.py::_apply_create_action`). The later update
	// of the chosen case then writes to that case as the new type; a text
	// answer stays its text where the new type keeps the property as a
	// number. Under another key the create makes a separate visit and the
	// update writes the chosen patient.
	it.each([
		["names the chosen case", "m1"],
		["names a case of its own", "other"],
	] as const)(
		"saves a later update of the chosen case as the type a create of its ID gives it (%s)",
		async (_name, key) => {
			const createUuid = testUuid("type-met-create");
			const doc = buildDoc(
				{
					appName: "Type met",
					caseTypes: [
						{
							name: "patient",
							properties: [
								{
									name: "outcome",
									label: proseText("Outcome"),
									data_type: "text",
								},
							],
						},
						{
							name: "visit",
							properties: [
								{
									name: "outcome",
									label: proseText("Outcome"),
									data_type: "int",
								},
							],
						},
					],
					modules: [
						{
							uuid: "60000000-0000-4000-8000-00000000a040",
							name: "Patients",
							caseType: "patient",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									uuid: "60000000-0000-4000-8000-00000000a041",
									name: "Review",
									type: "followup",
									fields: [
										f({ kind: "text", id: "note", label: proseText("Note") }),
										f({ kind: "text", id: "key", label: proseText("Key") }),
									],
								},
							],
						},
					],
				},
				(draft) => {
					const [form] = Object.keys(draft.forms);
					const field = (id: string) =>
						Object.values(draft.fields).find((one) => one.id === id);
					const note = field("note");
					const keyField = field("key");
					if (form === undefined || note === undefined || !keyField) return;
					draft.forms[form].caseOperations = [
						{ uuid: testUuid("type-met-own"), id: "patient", action: "own" },
						{
							uuid: createUuid,
							id: "mk",
							action: "create",
							caseType: "visit",
							name: term(literal("Visit")),
							target: { kind: "new", idFrom: keyField.uuid },
						},
						{
							uuid: testUuid("type-met-later"),
							id: "later",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{ property: "outcome", value: term(formField(note.uuid)) },
							],
						},
					];
				},
			);
			const formUuid = Object.keys(doc.forms)[0] as Uuid;
			const prefix = authoredCaseIdPrefix({
				appId: APP_ID,
				formUuid,
				operationUuid: createUuid,
				caseType: "visit",
			});
			const chosen = `${prefix}m1`;
			const store = makeStore();
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: chosen,
					case_type: "patient",
					case_name: "Ada",
					status: "open",
					properties: {},
				},
			});
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/note", "007");
			engine.setValue("/data/key", key);
			const mutation = engine.computeSubmissionMutation({
				caseIds: [chosen],
				entryKey: ENTRY_KEY,
			});
			const projection = validateCaptureSubmissionProjection(mutation);
			const built = buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation,
				projection,
				identity: IDENTITY,
			});
			await store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: "0".repeat(64),
					},
				}),
			);
			const rows = (
				await Promise.all(
					["patient", "visit"].map((caseType) =>
						store.query({ reading: SEARCH_READING, appId: APP_ID, caseType }),
					),
				)
			).flat();
			const row = (caseId: string) => {
				const one = rows.find((candidate) => candidate.case_id === caseId);
				return [one?.case_type, one?.case_name, one?.properties.outcome];
			};
			if (key === "m1") expect(row(chosen)).toEqual(["visit", "Visit", "007"]);
			else {
				expect(row(chosen)).toEqual(["patient", "Ada", "007"]);
				expect(row(`${prefix}other`)).toEqual(["visit", "Visit", undefined]);
			}
		},
	);

	it("applies the authored update before the appended Case Management update", async () => {
		const { doc, formUuid } = acceptanceDoc((ids) => [
			{
				uuid: OP_ROOT,
				id: "op_root",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					// Written from the free root answer.
					{ property: "op_status", value: term(formField(ids.note)) },
					// The running operation emits its update leaf even for a blank answer.
					{ property: "visit_note", value: term(formField(ids.extra)) },
				],
			} satisfies CaseOperation,
		]);
		const store = makeStore();
		await seedSessionCase(store, doc);

		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/note", "from-operation");
		engine.setValue("/data/external_code", "from-own-case");

		const result = await submit(doc, engine, store);
		expect(result.primaryCaseIds).toEqual([SESSION_CASE]);
		// HQ appends the Case Management block after the authored source.
		expect(
			result.operations.map(({ action, executed }) => [action, executed]),
		).toEqual([
			["update", true],
			["own", true],
		]);

		const row = await loadCase(store, SESSION_CASE);
		expect(row?.properties.op_status).toBe("from-operation");
		expect(row?.properties).toHaveProperty("visit_note", "");
		expect(row?.external_id).toBe("from-own-case");
		expect(row?.properties).not.toHaveProperty("external_id");
	});

	it.each([
		["direct", undefined, "always", 0],
		["direct", "before", "edit", 0],
		["direct", "after", "edit", 1],
		["parent", "after", "always", 1],
	] as const)(
		"uses only the last source of a shared Advanced update in both the case and a later read (%s, %j, %s)",
		async (path, answer, mode, present) => {
			const last = OP("last_note");
			const {
				doc: authored,
				formUuid,
				uuids,
			} = acceptanceDoc(({ note, extra }) => [
				{
					uuid: OP_ROOT,
					id: "first_note",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [{ property: "visit_note", value: term(formField(note)) }],
				},
				{
					uuid: last,
					id: "last_note",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{
							property: "visit_note",
							value: term(formField(extra)),
							...(mode === "edit" && { onlyIfChanged: true as const }),
						},
					],
				},
			]);
			const linked = path === "parent";
			let doc = editDoc(authored, (doc) => {
				doc.modules[doc.moduleOrder[0]].heldKind = "advanced";
				const extra = doc.fields[uuids.extra];
				if (extra.kind !== "text") throw new Error("Missing extra question");
				if (answer === undefined) extra.relevant = matchNone();
				const changes = doc.forms[formUuid].caseOperations;
				const primary = changes?.[0];
				if (!changes || primary?.action !== "own")
					throw new Error("Missing the own change");
				if (linked) {
					// Both changes contribute to the parent's transaction while
					// the direct visit_note on the selected case stays independent.
					const patient = doc.caseTypes?.[0];
					const final = changes[2];
					if (!patient || final.action !== "update")
						throw new Error("Missing the patient update");
					patient.parent_type = "patient";
					primary.writes?.push({
						property: "visit_note",
						value: term(formField(uuids.note)),
						via: [{ identifier: "parent" }],
					});
					final.target = {
						kind: "expression",
						expr: chosen(doc.moduleOrder[0]),
					};
					final.writes = [
						{
							property: "visit_note",
							value: term(formField(uuids.extra)),
							via: [{ identifier: "parent" }],
						},
					];
				}
			});
			const primary = doc.forms[formUuid].caseOperations?.[0];
			if (primary?.action !== "own") throw new Error("Missing the own change");
			const via = linked ? ", 'parent'" : "";
			const leaf = `case-change-property('${primary.id}', 'visit_note', 'absolute'${via})`;
			const comparison = parseQueryPredicate(
				present ? `${leaf} = '${answer}'` : `count(${leaf}) = 0`,
				new AuthoringScope(readScopeOptions(doc, undefined, formUuid)),
			);
			const reader = OP("read_note");
			doc = editDoc(doc, (doc) => {
				doc.forms[formUuid].caseOperations?.push({
					uuid: reader,
					id: "read_note",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{
							property: "op_status",
							value: ifExpr(
								comparison,
								term(literal("match")),
								term(literal("other")),
							),
						},
					],
				});
			});
			assertAdmittedPreviewDoc(doc);
			const { placements } = planPlacements(doc, formUuid);
			expect(placements.get(primary.uuid)?.placement.kind).toBe("advanced");
			expect(placements.get(OP_ROOT)?.sharesWith).toBe(primary.uuid);
			expect(placements.get(last)?.sharesWith).toBe(primary.uuid);
			expect(placements.get(reader)?.placement.kind).toBe("save-to-case");
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			if (linked) {
				await seedSecondSessionCase(store);
				await store.update({
					appId: APP_ID,
					caseId: SESSION_CASE,
					patch: { parent_case_id: SECOND_SESSION_CASE },
					parentRelationship: "child",
				});
			} else {
				await store.update({
					appId: APP_ID,
					caseId: SESSION_CASE,
					patch: { properties: { visit_note: "before" } },
				});
			}
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			expect(engine.setValue("/data/external_code", "new-code")).toBe(true);
			expect(engine.setValue("/data/note", "first")).toBe(true);
			expect(engine.getState("/data/extra").visible).toBe(answer !== undefined);
			if (answer) expect(engine.setValue("/data/extra", answer)).toBe(true);
			expect(engine.validateAll()).toBe(true);
			const receipt = await submit(
				doc,
				engine,
				store,
				undefined,
				undefined,
				opening,
			);
			if (linked)
				expect(
					(await loadCase(store, SECOND_SESSION_CASE))?.properties,
				).toEqual({
					visit_note: answer,
				});
			const expected = {
				external_id: "new-code",
				properties: {
					visit_note: linked ? "first" : (answer ?? "before"),
					op_status: "match",
				},
			};
			expect(await loadCase(store, SESSION_CASE)).toMatchObject(expected);
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				),
			).toMatchObject(expected);
		},
	);

	it.each([
		["owner_id", "always", "question", "worker-2", 1],
		["owner_id", "always", "question", "  worker-2  ", 1],
		// HQ compares the missing owner_id child, even for the current owner.
		["owner_id", "edit", "question", ACTOR, 1],
		["owner_id", "edit", "question", "", 0],
		["owner_id", "always", "question", "", 1],
		["owner_id", "always", "question", undefined, 0],
		["case_name", "always", "question", undefined, 0],
		["case_name", "always", "question", "  Pat  ", 1],
		["case_name", "edit", "question", "  Ada  ", 1],
		["case_name", "edit", "question", "Ada", 0],
		// Only Boolean false equals the missing child. Both branches submit "0".
		["owner_id", "edit", "boolean", "0", 0],
		["owner_id", "edit", "string", "0", 1],
	] as const)(
		"reads a signed shared load's %s through the primary case change (%s, %s, %j)",
		async (property, mode, source, answer, present) => {
			const calculated = source !== "question";
			const {
				doc: authored,
				formUuid,
				uuids,
			} = acceptanceDoc(({ note }) => [
				{
					uuid: OP_ROOT,
					id: property === "owner_id" ? "assign_owner" : "rename_patient",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					...(property === "case_name"
						? { rename: term(formField(note)) }
						: {
								owner: calculated ? read("next_owner") : term(formField(note)),
							}),
					...(mode === "edit" &&
						(property === "case_name"
							? { renameOnlyIfChanged: true as const }
							: { ownerOnlyIfChanged: true as const })),
				},
			]);
			const initial = editDoc(authored, (initial) => {
				if (answer === undefined) {
					const note = initial.fields[uuids.note];
					if (note.kind !== "text") throw new Error("Missing note question");
					note.relevant = matchNone();
				}
				if (calculated)
					addFixtureField(initial, formUuid, {
						uuid: U("next_owner"),
						id: "next_owner",
						kind: "hidden",
						calculate: ifExpr(
							eq(formField(uuids.note), literal("string")),
							term(literal("0")),
							matchNone(),
						),
					});
				initial.modules[initial.moduleOrder[0]].heldKind = "advanced";
				const primary = initial.forms[formUuid].caseOperations?.[0];
				if (primary?.action !== "own")
					throw new Error("Missing the own change");
				// An omitted final name or owner must not uncover an earlier
				// assignment in the same Advanced load.
				if (!calculated && !present) {
					if (property === "case_name")
						primary.name = term(formField(uuids.extra));
					else primary.owner = term(formField(uuids.extra));
				}
			});
			const primary = initial.forms[formUuid].caseOperations?.[0];
			if (primary?.action !== "own") throw new Error("Missing the own change");
			const leaf = `case-change-property('${primary.id}', '${property}', 'absolute')`;
			const comparison = parseQueryPredicate(
				present && answer && !calculated
					? `${leaf} = '${answer}'`
					: `count(${leaf}) = ${present}`,
				new AuthoringScope(readScopeOptions(initial, undefined, formUuid)),
			);
			const reader = OP("read_change");
			const verdict = mutationCommitVerdict(
				initial,
				addCaseOperationMutations(initial, formUuid, {
					uuid: reader,
					id: "read_change",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{
							property: "op_status",
							value: ifExpr(
								comparison,
								term(literal("match")),
								term(literal("other")),
							),
						},
					],
				}),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			const doc = verdict.nextDoc;
			const { placements } = planPlacements(doc, formUuid);
			expect(placements.get(primary.uuid)?.placement.kind).toBe("advanced");
			expect(placements.get(OP_ROOT)?.sharesWith).toBe(primary.uuid);
			expect(placements.get(reader)?.placement.kind).toBe("save-to-case");
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const { engine, opening, snapshot } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			let mutation: ReturnType<FormEngine["computeSubmissionMutation"]>;
			if (calculated) {
				mutation = await recordWorkerSubmission({
					doc,
					form: formUuid,
					entry: ENTRY_KEY,
					device: webAppsDevice(),
					caseDatabase: snapshot,
					caseId: SESSION_CASE,
					entryChoices: formCaseSelections(doc, formUuid).map(({ uuid }) => ({
						selectionUuid: uuid,
						caseId: SESSION_CASE,
						caseName: "Ada",
					})),
					heldEntryValues: opening.resolvedEntries,
					answers: { "/data/external_code": "new-code", "/data/note": source },
				});
				expect(
					mutation.operationAnswers?.root.find(
						(entry) => entry.fieldUuid === U("next_owner"),
					),
				).toMatchObject({ value: answer, calculatedClass: source });
			} else {
				expect(engine.setValue("/data/external_code", "new-code")).toBe(true);
				expect(engine.getState("/data/note").visible).toBe(
					answer !== undefined,
				);
				if (!present)
					expect(engine.setValue("/data/extra", "shadowed")).toBe(true);
				if (answer) expect(engine.setValue("/data/note", answer)).toBe(true);
				expect(engine.validateAll()).toBe(true);
				mutation = engine.computeSubmissionMutation({
					caseIds: [SESSION_CASE],
					entryKey: ENTRY_KEY,
				});
			}
			const receipt = await submitMutation(
				doc,
				store,
				mutation,
				undefined,
				undefined,
				opening,
			);
			const owner = property === "owner_id" && present ? answer : ACTOR;
			const name = property === "case_name" && present ? answer : "Ada";
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				),
			).toMatchObject({ owner_id: owner?.trim(), case_name: name?.trim() });
			expect(await loadCase(store, SESSION_CASE)).toMatchObject({
				external_id: "new-code",
				owner_id: owner || ACTOR,
				case_name: name,
				properties: { op_status: "match" },
			});
		},
	);

	it.each([
		["basic", "answer", "  Pat  "],
		["basic", "trimmed", "Pat"],
		["advanced", "answer", "  Pat  "],
		["advanced", "trimmed", "Pat"],
	] as const)(
		"reads the signed %s worker rename from the planned %s source",
		async (carrier, source, expected) => {
			// The patient's external ID supplies a trimmed sibling. Extra
			// has the same answer but no other action generates one for it.
			const bracketed = (name: "case_name" | "owner_id") =>
				concat(
					term(literal("[")),
					term({
						kind: "form-node",
						node: {
							kind: "form-case-effect",
							operation: OP_ROOT,
							facet: { role: "property", name },
						},
						spelling: "absolute",
					}),
					term(literal("]")),
				);
			const { doc: authored, formUuid } = acceptanceDoc(
				({ externalCode, extra, note }) => [
					{
						uuid: OP_ROOT,
						id: "rename_worker",
						action: "update",
						caseType: "commcare-user",
						target: { kind: "worker-record" },
						rename: term(
							formField(source === "trimmed" ? externalCode : extra),
						),
						owner: term(formField(note)),
					},
					{
						uuid: OP("copy_worker_name"),
						id: "copy_worker_name",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [
							{ property: "op_status", value: bracketed("case_name") },
							{ property: "visit_note", value: bracketed("owner_id") },
						],
					},
				],
			);
			const doc = editDoc(authored, (doc) => {
				if (carrier === "advanced")
					doc.modules[doc.moduleOrder[0]].heldKind = carrier;
			});
			assertAdmittedPreviewDoc(doc);
			const { placements } = planPlacements(doc, formUuid);
			expect(placements.get(OP_ROOT)?.placement.kind).toBe(carrier);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "commcare-user",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: SECOND_SESSION_CASE,
					case_type: "commcare-user",
					case_name: "Worker",
					status: "open",
					properties: { hq_user_id: ACTOR },
				},
			});
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			expect(engine.setValue("/data/external_code", "  Pat  ")).toBe(true);
			expect(engine.setValue("/data/extra", "  Pat  ")).toBe(true);
			expect(engine.setValue("/data/note", "  worker-2  ")).toBe(true);
			expect(engine.validateAll()).toBe(true);
			const receipt = await submit(
				doc,
				engine,
				store,
				undefined,
				undefined,
				opening,
			);
			expect(await loadCase(store, SESSION_CASE)).toMatchObject({
				external_id: "Pat",
				properties: {
					op_status: `[${expected}]`,
					visit_note: "[  worker-2  ]",
				},
			});
			const [worker] = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "commcare-user",
			});
			expect(worker).toMatchObject({
				case_name: expected,
				owner_id: "  worker-2  ",
			});
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SECOND_SESSION_CASE,
				),
			).toMatchObject({ case_name: "Pat", owner_id: "worker-2" });
		},
	);

	it.each(["  worker-2  ", ""])(
		"keeps the signed parent owner answer %j intact for a later case update",
		async (submitted) => {
			const { doc: authored, formUuid, uuids } = acceptanceDoc(() => []);
			const doc = editDoc(authored, (doc) => {
				const patient = doc.caseTypes?.[0];
				if (!patient) throw new Error("Expected the patient case type");
				patient.parent_type = "patient";
				const text = (value: string) => term(literal(value));
				addFixtureField(doc, formUuid, {
					uuid: U("next_owner"),
					id: "next_owner",
					kind: "hidden",
					calculate:
						submitted === ""
							? text("")
							: concat(text("  "), term(formField(uuids.note)), text("  ")),
				});
				const owner = term({
					kind: "form-node",
					node: {
						kind: "form-case-effect",
						operation: OWN,
						via: ["parent"],
						facet: { role: "property", name: "owner_id" },
					},
					spelling: "absolute",
				});
				doc.forms[formUuid].caseOperations = [
					own({
						writes: [
							{
								property: "owner_id",
								via: [{ identifier: "parent" }],
								value: read("next_owner"),
							},
						],
					}),
					{
						uuid: OP_ROOT,
						id: "read_owner",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [
							{
								property: "op_status",
								value: ifExpr(
									eq(owner, literal("  worker-2  ")),
									text("original"),
									ifExpr(
										eq(owner, literal("worker-2")),
										text("trimmed"),
										text("other"),
									),
								),
							},
							{
								property: "visit_note",
								value: concat(text("["), owner, text("]")),
							},
						],
					},
				];
			});
			assertAdmittedPreviewDoc(doc);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			await seedSecondSessionCase(store);
			await store.update({
				appId: APP_ID,
				caseId: SESSION_CASE,
				patch: { parent_case_id: SECOND_SESSION_CASE },
				parentRelationship: "child",
			});
			const { engine, opening } = await openSignedPatientForm(
				store,
				doc,
				formUuid,
			);
			expect(engine.setValue("/data/note", "worker-2")).toBe(true);
			expect(engine.validateAll()).toBe(true);
			const receipt = await submit(
				doc,
				engine,
				store,
				undefined,
				undefined,
				opening,
			);
			expect((await loadCase(store, SESSION_CASE))?.properties).toEqual({
				op_status: submitted ? "original" : "other",
				visit_note: `[${submitted}]`,
			});
			expect((await loadCase(store, SECOND_SESSION_CASE))?.owner_id).toBe(
				submitted || ACTOR,
			);
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SECOND_SESSION_CASE,
				)?.owner_id,
			).toBe(submitted.trim());
		},
	);

	// The own change's write through the selected case's `parent` link is a
	// block of its own under `/data/parents`, which HQ's build appends after
	// the authored content (`app_manager/xform.py::XForm._add_case_updates`).
	// A Save to Case update of that parent among the questions stands before
	// it; both are updates, which a device and HQ's server apply in submitted
	// order (`casexml/apps/case/xform.py::order_updates`), so the parent
	// keeps the own change's value.
	it("keeps the own change's write through its link after a positioned update of the case the link reaches", async () => {
		const HOUSEHOLD = "50000000-0000-0000-0000-000000000003";
		const POSITION = testUuid("parent-positioned-update");
		const built = acceptanceDoc(() => [
			{
				uuid: OP_ROOT,
				id: "household_status",
				action: "update",
				caseType: "patient",
				target: { kind: "expression", expr: term(literal(HOUSEHOLD)) },
				writes: [
					{
						property: "op_status",
						value: term(literal("From the positioned block")),
					},
				],
			} satisfies CaseOperation,
		]);
		const { formUuid } = built;
		const form = built.doc.forms[formUuid];
		const doc: BlueprintDoc = editDoc(built.doc, (draft) => {
			draft.caseTypes = (built.doc.caseTypes ?? []).map((caseType) =>
				caseType.name === "patient"
					? { ...caseType, parent_type: "patient" }
					: caseType,
			);
			draft.fields[POSITION] = {
				kind: "case_change",
				id: "save_household",
				uuid: POSITION,
				operationUuid: OP_ROOT,
			};
			draft.fieldParent[POSITION] = formUuid;
			draft.fieldOrder[formUuid] = [
				POSITION,
				...(built.doc.fieldOrder[formUuid] ?? []),
			];
			draft.forms[formUuid] = {
				...form,
				caseOperations: form.caseOperations?.map((operation) =>
					operation.action === "own"
						? {
								...operation,
								writes: [
									...(operation.writes ?? []),
									{
										property: "op_status",
										value: term(formField(built.uuids.note)),
										via: [{ identifier: "parent" }],
									},
								],
							}
						: operation,
				),
			};
		});
		expect(
			[...planPlacements(doc, formUuid).placements.values()].map(
				({ placement }) => placement.kind,
			),
		).toEqual(["basic", "save-to-case"]);
		const store = makeStore();
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		for (const row of [
			{ case_id: HOUSEHOLD, case_name: "Household" },
			{ case_id: SESSION_CASE, case_name: "Ada", parent_case_id: HOUSEHOLD },
		])
			await store.insert({
				appId: APP_ID,
				row: { ...row, case_type: "patient", status: "open", properties: {} },
			});

		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/note", "From the own change");
		const result = await submit(doc, engine, store);
		expect(
			result.operations.map(({ action, executed }) => [action, executed]),
		).toEqual([
			["update", true],
			["own", true],
		]);
		expect((await loadCase(store, HOUSEHOLD))?.properties.op_status).toBe(
			"From the own change",
		);
		expect(
			(await loadCase(store, SESSION_CASE))?.properties,
		).not.toHaveProperty("op_status");
	});

	it.each([
		["number", "6.25"],
		["calendar", "2025-04-05"],
		["text", "007"],
		["literal-nan", "NaN"],
		["numeric-nan", "007"],
		["cond-number", "6.25"],
		["cond-day", "2025-04-05"],
		["cond-string-zero", "6.25"],
		["cond-numeric-zero", "2025-04-05"],
	] as const)(
		"keeps the selected %s branch when one write saves mixed values",
		async (answer, expected) => {
			const { doc, formUuid } = acceptanceDoc((ids) => {
				const source = term(formField(ids.note));
				const day = datetimeCoerce(term(literal("2025-04-06T02:00:00.000Z")));
				const number = term(literal(6.25));
				const blank = term(literal(""));
				const words = term(literal("007"));
				const nanText = term(literal("NaN"));
				const condition = (mode: string) => eq(source, term(literal(mode)));
				return [
					{
						uuid: OP_ROOT,
						id: "op_root",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [
							{
								property: "op_status",
								value: coalesce(
									ifExpr(condition("number"), number, blank),
									ifExpr(condition("numeric-nan"), double(nanText), blank),
									ifExpr(
										condition("cond-string-zero"),
										{
											kind: "call",
											fn: "cond",
											args: [term(literal("0")), number, blank],
										},
										blank,
									),
									ifExpr(
										condition("cond-numeric-zero"),
										{
											kind: "call",
											fn: "cond",
											args: [
												term(literal(1e-12)),
												number,
												double(nanText),
												number,
												arith("-", term(literal(0.5)), term(literal(0.25))),
												day,
												words,
											],
										},
										blank,
									),
									{
										kind: "call",
										fn: "cond",
										args: [
											condition("cond-number"),
											number,
											condition("cond-day"),
											day,
											blank,
										],
									},
									switchExpr(
										source,
										[
											switchCase(literal("calendar"), day),
											switchCase(literal("literal-nan"), nanText),
										],
										words,
									),
								),
							},
						],
					},
				];
			});
			const store = makeStore();
			await seedSessionCase(store, doc);
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/note", answer);
			await submit(doc, engine, store, undefined, "America/Los_Angeles");
			expect((await loadCase(store, SESSION_CASE))?.properties.op_status).toBe(
				expected,
			);
		},
	);

	it.each([
		{ caseType: "patient", accepted: true },
		{ caseType: "outreach-followup", accepted: true },
		{ caseType: "  patient  ", accepted: true, deviceType: "patient" },
		{ caseType: "east region", accepted: true },
		{ caseType: "équipe", accepted: true },
		{ caseType: "   ", accepted: true, deviceType: "" },
		{ caseType: "", accepted: true },
		{ caseType: "x".repeat(255), accepted: true },
		{ caseType: "x".repeat(256), accepted: false },
		{ caseType: "commcare-user", accepted: true },
		{
			caseType: "  commcare-user  ",
			accepted: true,
			deviceType: "commcare-user",
		},
	])(
		"keeps the computed create type $caseType only when valid",
		async ({ caseType, accepted, deviceType }) => {
			const { doc, formUuid } = acceptanceDoc(({ note }) => [
				{
					uuid: OP_ROOT,
					id: "op_root",
					action: "create",
					caseType: "",
					typeExpression: term(formField(note)),
					target: { kind: "new" },
					name: term(literal("Created from type answer")),
					writes: [
						{
							property: "op_status",
							value: concat(term(literal("Category: ")), term(formField(note))),
						},
						{
							property: "source_notice",
							value: term(literal("original form")),
						},
					],
				},
			]);
			const store = makeStore();
			await seedSessionCase(store, doc);
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/note", caseType);
			const pending = submit(doc, engine, store);
			if (accepted) {
				const receipt = await pending;
				const local = receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_name === "Created from type answer",
				);
				expect(local?.case_type).toBe(deviceType ?? caseType);
				if (caseType.trim() === "commcare-user") {
					expect(local?.external_id).toBeNull();
					expect(local?.properties).not.toHaveProperty("hq_user_id");
				}
			} else
				await expect(pending).rejects.toMatchObject({
					rejection: {
						kind: "expression",
						reason: "invalid-value",
						slot: "case type",
					},
				});
			const rows =
				await sql`SELECT case_type, properties->>'op_status' AS value,
				properties->>'source_notice' AS notice
			FROM cases WHERE app_id=${APP_ID} AND case_name='Created from type answer'`.execute(
					dbHandle.db,
				);
			expect(rows.rows).toEqual(
				accepted
					? [
							{
								case_type: caseType,
								value: `Category: ${caseType}`,
								notice: "original form",
							},
						]
					: [],
			);
			if (caseType !== "patient") {
				const schemas = await sql`SELECT case_type FROM case_type_schemas
				WHERE app_id=${APP_ID} AND case_type=${caseType}`.execute(dbHandle.db);
				if (caseType !== "commcare-user") expect(schemas.rows).toEqual([]);
			}
		},
	);

	it("lets a follow-up write only its submitted leaves after a case retains nonnumeric text on a number property", async () => {
		const { doc: authored, formUuid } = acceptanceDoc(({ note }) => [
			{
				uuid: OP_ROOT,
				id: "visit_write",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [{ property: "visit_note", value: term(formField(note)) }],
			},
		]);
		const doc = editDoc(authored, (doc) => {
			const type = doc.caseTypes?.find(({ name }) => name === "patient");
			if (type === undefined) throw new Error("Expected a patient type");
			type.properties.push({
				name: "score",
				label: proseText("Score"),
				data_type: "int",
			});
		});
		const store = makeStore();
		await seedSessionCase(store, doc);
		await sql`UPDATE cases SET properties = '{"score":"not measured"}'::jsonb
			WHERE app_id=${APP_ID} AND case_id=${SESSION_CASE}`.execute(dbHandle.db);
		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/note", "ordinary follow-up");
		const receipt = await submit(doc, engine, store);
		expect(
			receipt.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			)?.properties,
		).toMatchObject({
			score: "not measured",
			visit_note: "ordinary follow-up",
		});
		expect(
			(
				await sql`SELECT properties FROM cases WHERE app_id=${APP_ID} AND case_id=${SESSION_CASE}`.execute(
					dbHandle.db,
				)
			).rows,
		).toEqual([
			{
				properties: { score: "not measured", visit_note: "ordinary follow-up" },
			},
		]);
	});

	it.each([
		{ nextType: "patient", deviceType: "patient" },
		{ nextType: "outreach-followup", deviceType: "outreach-followup" },
		{ nextType: "  east region  ", deviceType: "east region" },
		{ nextType: "", deviceType: "" },
		{ nextType: "x".repeat(255), deviceType: "x".repeat(255) },
		{ nextType: "x".repeat(256), deviceType: undefined },
		{ nextType: "commcare-user", deviceType: undefined },
	])(
		"keeps existing values on a computed retype to $nextType",
		async ({ nextType, deviceType }) => {
			const { doc: authored, formUuid } = acceptanceDoc(({ note }) => [
				{
					uuid: OP_ROOT,
					id: "op_root",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					retypeExpression: term(formField(note)),
					writes: [{ property: "new_notice", value: term(literal("Retyped")) }],
				},
			]);
			const doc = editDoc(authored, (doc) => {
				const form = doc.forms[formUuid];
				form.caseOperations = form.caseOperations?.map((operation) =>
					operation.action === "own" ? { ...operation, writes: [] } : operation,
				);
			});
			const store = makeStore();
			await seedSessionCase(store, doc);
			await sql`UPDATE cases SET properties = properties || '{"old_code":"007"}'::jsonb
		WHERE app_id=${APP_ID} AND case_id=${SESSION_CASE}`.execute(dbHandle.db);
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/note", nextType);
			const pending = submit(doc, engine, store);
			if (deviceType !== undefined) {
				const receipt = await pending;
				expect(
					receipt.caseDatabasePatch?.rows.find(
						(row) => row.case_id === SESSION_CASE,
					),
				).toMatchObject({
					case_type: deviceType,
					properties: { old_code: "007", new_notice: "Retyped" },
				});
			} else {
				await expect(pending).rejects.toMatchObject({
					rejection: {
						kind: "expression",
						reason: "invalid-value",
						slot: "case type",
					},
				});
			}
			const stored =
				await sql`SELECT case_type, properties->>'old_code' AS code,
				properties->>'new_notice' AS notice
		FROM cases WHERE app_id=${APP_ID} AND case_id=${SESSION_CASE}`.execute(
					dbHandle.db,
				);
			expect(stored.rows).toEqual([
				{
					case_type: deviceType === undefined ? "patient" : nextType,
					code: "007",
					notice: deviceType === undefined ? null : "Retyped",
				},
			]);
		},
	);

	it.each([
		{ inline: false, changesType: false, finalType: "patient" },
		{ inline: false, changesType: true, finalType: "outreach" },
		{ inline: true, changesType: false, finalType: "initial outreach" },
		{ inline: true, changesType: true, finalType: "outreach" },
	])(
		"keeps sibling writes when a calculated type change is conditional (inline=$inline, applies=$changesType)",
		async ({ inline, changesType, finalType }) => {
			const { doc: authored, formUuid } = acceptanceDoc(({ note, extra }) => {
				const shared = {
					uuid: OP_ROOT,
					id: "record_outreach",
					retypeExpression: term(formField(note)),
					retypeCondition: eq(formField(extra), literal("change type")),
					writes: [{ property: "op_status", value: term(literal("007")) }],
				};
				return inline
					? [
							{
								...shared,
								action: "create",
								caseType: "",
								typeExpression: concat(
									term(literal("initial ")),
									term(formField(note)),
								),
								target: { kind: "new" },
								name: term(literal("Outreach case")),
							},
						]
					: [
							{
								...shared,
								action: "update",
								caseType: "patient",
								target: { kind: "session" },
							},
						];
			});
			const doc = editDoc(authored, (doc) => {
				if (!inline) {
					const form = doc.forms[formUuid];
					form.caseOperations = form.caseOperations?.map((operation) =>
						operation.action === "own"
							? { ...operation, writes: [] }
							: operation,
					);
				}
			});
			const store = makeStore();
			await seedSessionCase(store, doc);
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/note", "outreach");
			engine.setValue("/data/extra", changesType ? "change type" : "keep type");
			const result = await submit(doc, engine, store);
			const device = result.caseDatabasePatch?.rows.find((row) =>
				inline
					? row.case_name === "Outreach case"
					: row.case_id === SESSION_CASE,
			);
			expect(device).toMatchObject({
				case_type: finalType,
				properties: { op_status: "007" },
			});
			const stored =
				await sql`SELECT case_type, properties->>'op_status' AS status
			FROM cases WHERE app_id=${APP_ID} AND case_id=${device?.case_id}`.execute(
					dbHandle.db,
				);
			expect(stored.rows).toEqual([{ case_type: finalType, status: "007" }]);
		},
	);

	// A conditional type change to a type that declares the written property
	// nowhere: the catalog declares it there as the write's own text, and a
	// device and HQ's server save a case change's text as written whatever
	// the case's type (Core's `CaseXmlParser.updateCase`, HQ's
	// `update_strategy.py::_apply_update_action`). A number declaration on
	// the new type holds the text as written too (the test below).
	it.each(["007", "blue"])(
		"saves the text answer %s as written beside a conditional change to a type that takes the property as text",
		async (answer) => {
			const built = acceptanceDoc(({ note, extra }) => [
				{
					uuid: OP_ROOT,
					id: "record_outreach",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					retype: "outreach",
					retypeCondition: eq(formField(extra), literal("change type")),
					writes: [{ property: "op_status", value: term(formField(note)) }],
				},
			]);
			const { formUuid } = built;
			const form = built.doc.forms[formUuid];
			const doc: BlueprintDoc = editDoc(built.doc, (draft) => {
				draft.caseTypes = [
					...(built.doc.caseTypes ?? []),
					{
						name: "outreach",
						properties: [{ name: "op_status", label: proseText("Op status") }],
					},
				];
				draft.forms[formUuid] = {
					...form,
					caseOperations: form.caseOperations?.map((operation) =>
						operation.action === "own"
							? { ...operation, writes: [] }
							: operation,
					),
				};
			});
			expect(
				runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
			).toEqual([]);
			const store = makeStore();
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "outreach",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/note", answer);
			engine.setValue("/data/extra", "change type");
			await submit(doc, engine, store);
			const stored =
				await sql`SELECT case_type, properties->>'op_status' AS status
			FROM cases WHERE app_id=${APP_ID} AND case_id=${SESSION_CASE}`.execute(
					dbHandle.db,
				);
			expect(stored.rows).toEqual([{ case_type: "outreach", status: answer }]);
		},
	);

	// A text write in the block of a conditional or calculated type change to
	// a type that declares the property a number, beside `patient` that holds
	// it as text: held as written (decided 2026-12-10,
	// `caseTypeFormula.ts::textHeldBesideNumber`). A device and HQ's server
	// save the block's text whatever the case's type, so Preview keeps the
	// text as written, whether a text question gives it or a calculation.
	it.each([
		{ spelling: "conditional", value: "answer", answer: "007", saved: "007" },
		{ spelling: "conditional", value: "answer", answer: "blue", saved: "blue" },
		{ spelling: "conditional", value: "literal", answer: "x", saved: "blue" },
		{ spelling: "conditional", value: "joined", answer: "007", saved: "007!" },
		{ spelling: "calculated", value: "answer", answer: "blue", saved: "blue" },
		{ spelling: "calculated", value: "literal", answer: "x", saved: "blue" },
		{ spelling: "calculated", value: "joined", answer: "007", saved: "007!" },
	] as const)(
		"saves a $value text ($saved) as written beside a $spelling change to a type that declares the property a number",
		async ({ spelling, value, answer, saved }) => {
			const built = acceptanceDoc(({ note, extra }) => [
				{
					uuid: OP_ROOT,
					id: "record_outreach",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					...(spelling === "conditional"
						? {
								retype: "outreach",
								retypeCondition: eq(formField(extra), literal("change type")),
							}
						: {
								retypeExpression: ifExpr(
									eq(formField(extra), literal("change type")),
									term(literal("outreach")),
									term(literal("patient")),
								),
							}),
					writes: [
						{
							property: "op_status",
							value:
								value === "answer"
									? term(formField(note))
									: value === "literal"
										? term(literal("blue"))
										: concat(term(formField(note)), term(literal("!"))),
						},
					],
				},
			]);
			const { formUuid } = built;
			const form = built.doc.forms[formUuid];
			const doc: BlueprintDoc = editDoc(built.doc, (draft) => {
				draft.caseTypes = [
					...(built.doc.caseTypes ?? []),
					{
						name: "outreach",
						properties: [
							{
								name: "op_status",
								label: proseText("Op status"),
								data_type: "int",
							},
						],
					},
				];
				draft.forms[formUuid] = {
					...form,
					caseOperations: form.caseOperations?.map((operation) =>
						operation.action === "own"
							? { ...operation, writes: [] }
							: operation,
					),
				};
			});
			expect(
				runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
			).toEqual([]);
			const store = makeStore();
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "outreach",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/note", answer);
			engine.setValue("/data/extra", "change type");
			const receipt = await submit(doc, engine, store);
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				),
			).toMatchObject({
				case_type: "outreach",
				properties: { op_status: saved },
			});
			const stored =
				await sql`SELECT case_type, properties->>'op_status' AS status
			FROM cases WHERE app_id=${APP_ID} AND case_id=${SESSION_CASE}`.execute(
					dbHandle.db,
				);
			expect(stored.rows).toEqual([{ case_type: "outreach", status: saved }]);
		},
	);

	// A text write of a create whose own type a calculation or a condition
	// chooses, to a property the type it makes declares a number: held as
	// written as the same block's type change holds it (`caseTypeFormula.ts::
	// severalTypesOfBlockWrites`). Preview keeps the text, whether a text
	// question gives it or a calculation.
	it.each([
		{ chooser: "calculated", value: "answer", answer: "007", saved: "007" },
		{ chooser: "calculated", value: "answer", answer: "blue", saved: "blue" },
		{ chooser: "calculated", value: "literal", answer: "x", saved: "blue" },
		{ chooser: "calculated", value: "joined", answer: "007", saved: "007!" },
		{ chooser: "conditional", value: "answer", answer: "007", saved: "007" },
		{ chooser: "conditional", value: "answer", answer: "blue", saved: "blue" },
		{ chooser: "conditional", value: "literal", answer: "x", saved: "blue" },
		{ chooser: "conditional", value: "joined", answer: "007", saved: "007!" },
	] as const)(
		"saves a $value text ($saved) as written in a create whose $chooser type declares the property a number",
		async ({ chooser, value, answer, saved }) => {
			const built = acceptanceDoc(({ note, extra }) => [
				{
					uuid: OP_ROOT,
					id: "made_outreach",
					action: "create",
					...(chooser === "calculated"
						? {
								caseType: "",
								typeExpression: ifExpr(
									eq(formField(extra), literal("change type")),
									term(literal("outreach")),
									term(literal("patient")),
								),
							}
						: {
								caseType: "outreach",
								typeChoice: {
									condition: eq(formField(extra), literal("change type")),
									otherwise: "patient",
								},
							}),
					target: { kind: "new" },
					name: term(literal("Created with a chosen type")),
					writes: [
						{
							property: "op_status",
							value:
								value === "answer"
									? term(formField(note))
									: value === "literal"
										? term(literal("blue"))
										: concat(term(formField(note)), term(literal("!"))),
						},
					],
				},
				{
					uuid: OP_REPEAT,
					id: "other_outreach",
					action: "create",
					caseType: "outreach",
					target: { kind: "new" },
					name: term(literal("Created with a number")),
					writes: [{ property: "op_status", value: term(literal(12)) }],
				},
			]);
			const { formUuid } = built;
			const doc: BlueprintDoc = editDoc(built.doc, (draft) => {
				draft.caseTypes = [
					...(built.doc.caseTypes ?? []),
					{
						name: "outreach",
						properties: [
							{
								name: "op_status",
								label: proseText("Op status"),
								data_type: "int",
							},
						],
					},
				];
			});
			expect(
				runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
			).toEqual([]);
			const store = makeStore();
			await seedSessionCase(store, doc);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: "outreach",
				caseTypeSchemas: buildCaseTypeMap(doc),
			});
			const engine = engineFor(doc, formUuid);
			engine.setValue("/data/note", answer);
			engine.setValue("/data/extra", "change type");
			const receipt = await submit(doc, engine, store);
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_name === "Created with a number",
				),
			).toMatchObject({
				case_type: "outreach",
				properties: { op_status: 12 },
			});
			expect(
				receipt.caseDatabasePatch?.rows.find(
					(row) => row.case_name === "Created with a chosen type",
				),
			).toMatchObject({
				case_type: "outreach",
				properties: { op_status: saved },
			});
			const stored =
				await sql`SELECT case_type, properties->>'op_status' AS status
			FROM cases WHERE app_id=${APP_ID} AND case_name='Created with a chosen type'`.execute(
					dbHandle.db,
				);
			expect(stored.rows).toEqual([{ case_type: "outreach", status: saved }]);
		},
	);

	it("closes the same case after a calculated change to an unlisted type", async () => {
		const { doc, formUuid } = acceptanceDoc(({ note }) => [
			{
				uuid: OP_ROOT,
				id: "opened_visit",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Retyped and closed")),
				writes: [{ property: "op_status", value: term(literal("007")) }],
			},
			{
				uuid: OP_REPEAT,
				id: "finish_visit",
				action: "update",
				caseType: "patient",
				target: { kind: "op", opUuid: OP_ROOT },
				retypeExpression: term(formField(note)),
				closeAfter: true,
			},
		]);
		const store = makeStore();
		await seedSessionCase(store, doc);
		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/note", "completed visit");
		const result = await submit(doc, engine, store);
		const device = result.caseDatabasePatch?.rows.find(
			(row) => row.case_name === "Retyped and closed",
		);
		expect(device).toMatchObject({
			case_type: "completed visit",
			status: "closed",
		});
		const stored =
			await sql`SELECT case_id, case_type, status, closed_on, properties->>'op_status' AS code
		FROM cases WHERE app_id=${APP_ID} AND case_name='Retyped and closed'`.execute(
				dbHandle.db,
			);
		expect(stored.rows).toEqual([
			{
				case_id: device?.case_id,
				case_type: "completed visit",
				status: "closed",
				closed_on: expect.any(Date),
				code: "007",
			},
		]);
	});

	it("keeps submitted datetime-shaped text on the device and normalizes it on restore", async () => {
		const { doc, formUuid } = acceptanceDoc((ids) => [
			{
				uuid: OP_ROOT,
				id: "op_root",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				rename: term(formField(ids.note)),
				writes: [{ property: "op_status", value: term(formField(ids.note)) }],
			},
		]);
		const store = makeStore();
		await seedSessionCase(store, doc);
		const input = "2025-04-06T00:24:47.125+05:30";
		const server = "2025-04-05T18:54:47.125000Z";
		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/note", input);
		engine.setValue("/data/external_code", input);
		const result = await submit(doc, engine, store);
		const shape = (value: string) => ({
			case_name: value,
			external_id: value,
			properties: { op_status: value },
		});
		expect(
			result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			),
		).toMatchObject(shape(input));
		expect(await loadCase(store, SESSION_CASE)).toMatchObject(shape(server));
		expect(
			result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			),
		).toMatchObject({ deviceDiffersFromRestore: true });
		const scope = { ownerIds: [ACTOR] };
		const query = {
			reading: { filter: "casedb", columns: "casedb" } as const,
			appId: APP_ID,
			caseType: "patient",
			restoreScope: scope,
			predicate: eq(prop("patient", "case_name"), literal(input)),
		};
		const journal = result.caseDatabasePatch;
		if (!journal)
			throw new Error("The case write did not produce a device patch.");
		expect(await store.query(query)).toEqual([]);
		expect(
			await store.query({ ...query, deviceCasePatch: journal }),
		).toMatchObject([
			{
				case_id: SESSION_CASE,
				case_name: input,
				deviceLocalModifiedOn: true,
			},
		]);
		const localDay = {
			...query,
			bindings: { viewerTimeZone: "America/Los_Angeles" },
			predicate: eq(
				prop("patient", "last_modified"),
				dateLiteral("2026-12-02"),
			),
		};
		const boundary = new Date("2026-12-03T04:00:00Z");
		const rows = journal.rows.map((row) => ({ ...row, modified_on: boundary }));
		expect(
			await store.query({
				...localDay,
				deviceCasePatch: { ...journal, rows },
			}),
		).toMatchObject([
			{
				case_id: SESSION_CASE,
				modified_on: boundary,
				deviceLocalModifiedOn: true,
			},
		]);
		expect(
			await store.query({
				...localDay,
				deviceCasePatch: {
					...journal,
					rows: rows.map(({ deviceLocalModifiedOn: _local, ...row }) => row),
				},
			}),
		).toEqual([]);
		const restored = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		expect(
			restored.rows.find((row) => row.case_id === SESSION_CASE),
		).toMatchObject(shape(server));
	});

	it("keeps the native fixed-column spelling on HQ and the trimmed value on the device", async () => {
		const {
			doc: authored,
			formUuid,
			uuids,
		} = acceptanceDoc((ids) => [
			{
				uuid: OP_ROOT,
				id: "native_columns",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{
						property: "external_id",
						value: term(formField(ids.note)),
						nativeScalar: "raw",
					},
					{
						property: "location_id",
						value: term(formField(ids.note)),
						nativeScalar: "raw",
					},
				],
			},
		]);
		const doc = editDoc(authored, (doc) => {
			const form = doc.forms[formUuid];
			form.caseOperations = form.caseOperations?.map((operation) =>
				operation.action === "own"
					? {
							...operation,
							writes: [
								{ property: "op_status", value: term(formField(uuids.extra)) },
							],
						}
					: operation,
			);
		});
		const store = makeStore();
		await seedSessionCase(store, doc);
		const engine = engineFor(doc, formUuid);
		const submittedText = "  district-007  ";
		engine.setValue("/data/note", submittedText);
		const result = await submit(doc, engine, store);
		expect(
			result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE,
			),
		).toMatchObject({
			external_id: "district-007",
			location_id: "district-007",
		});
		expect(await loadCase(store, SESSION_CASE)).toMatchObject({
			external_id: submittedText,
			location_id: submittedText,
		});
	});

	it.each([
		{ utcType: "patient", canonicalFirst: false },
		{ utcType: "recorded", canonicalFirst: false },
		{ utcType: "recorded", canonicalFirst: true },
	])(
		"keeps separate submitted datetime IDs until the HQ case sync ($utcType, canonical first: $canonicalFirst)",
		async ({ utcType, canonicalFirst }) => {
			const receivedId = "2013-03-09T03:30:09.007000Z";
			const offsetId = "2013-03-09T06:30:09.007+03";
			const localId = canonicalFirst ? receivedId : offsetId;
			const utcId = canonicalFirst ? offsetId : "2013-03-09T03:30:09.007Z";
			const visitId = "visit-with-datetime-index";
			const laterVisitId = "visit-with-restored-datetime-index";
			const laterVisit = testUuid(laterVisitId);
			const heldLinkId = "visit-with-unsynced-datetime-index";
			const heldLink = testUuid(heldLinkId);
			const enteredId = "2013-03-08T22:30:09.007-05:00";
			const visit = testUuid("visit-with-datetime-index");
			const mark = testUuid("update-local-datetime-id");
			const touchUnseen = testUuid("update-not-yet-synced-datetime-id");
			const createReceived = testUuid("create-local-normalized-datetime-id");
			const { doc: authored, formUuid } = acceptanceDoc(({ note }) => {
				const register = eq(formField(note), literal("register"));
				const visitFor = (
					uuid: Uuid,
					id: string,
					caseId: string,
					answer: string,
				): CaseOperation => ({
					uuid,
					id,
					action: "create",
					caseType: "patient",
					placement: { kind: "save-to-case", path: ["nova_operations", id] },
					condition: eq(formField(note), literal(answer)),
					target: { kind: "new", expr: term(literal(caseId)) },
					name: term(literal("Another visit")),
					links: [
						{
							identifier: "parent",
							relationship: "child",
							targetType: utcType,
							target: { kind: "expression", expr: term(formField(note)) },
							keepTargetId: true,
						},
						{
							identifier: "origin",
							relationship: "child",
							targetType: utcType,
							target: { kind: "session" },
							keepTargetId: true,
						},
					],
				});
				return [
					{
						uuid: OP_ROOT,
						id: "local_clock",
						action: "create",
						caseType: "patient",
						condition: register,
						target: { kind: "new", expr: term(literal(localId)) },
						name: term(literal("Local clock")),
						writes: [{ property: "op_status", value: term(literal("local")) }],
					},
					{
						uuid: OP_REPEAT,
						id: "utc_clock",
						action: "create",
						caseType: utcType,
						condition: register,
						target: { kind: "new", expr: term(literal(utcId)) },
						name: term(literal("UTC clock")),
						writes: [{ property: "visit_note", value: term(literal("utc")) }],
					},
					{
						uuid: visit,
						id: "clock_visit",
						action: "create",
						caseType: "patient",
						condition: register,
						target: { kind: "new", expr: term(literal(visitId)) },
						name: term(literal("Visit")),
						links: [
							{
								identifier: "parent",
								relationship: "child",
								targetType: utcType,
								target: { kind: "op", opUuid: OP_REPEAT },
							},
						],
					},
					visitFor(
						laterVisit,
						"link_to_restored_clock",
						laterVisitId,
						enteredId,
					),
					visitFor(heldLink, "link_to_held_clock", heldLinkId, utcId),
					{
						uuid: mark,
						id: "mark_local",
						action: "update",
						caseType: "patient",
						target: { kind: "expression", expr: term(literal(localId)) },
						condition: eq(formField(note), literal("follow up")),
						writes: [
							{ property: "op_status", value: term(literal("followed")) },
						],
					},
					...(!canonicalFirst
						? [
								{
									uuid: touchUnseen,
									id: "touch_unseen",
									action: "update" as const,
									caseType: utcType,
									target: {
										kind: "expression" as const,
										expr: term(literal(receivedId)),
									},
									condition: eq(formField(note), literal("touch unseen")),
									writes: [
										{
											property: "visit_note",
											value: term(literal("incorrectly touched")),
										},
									],
								},
							]
						: []),
					{
						uuid: createReceived,
						id: "local_received_clock",
						action: "create",
						caseType: utcType,
						target: { kind: "new", expr: term(literal(receivedId)) },
						name: term(literal("Local normalized clock")),
						condition: eq(formField(note), literal("register exact UTC")),
						writes: [
							{
								property: "visit_note",
								value: term(literal("third spelling")),
							},
						],
					},
				];
			});
			const doc = editDoc(authored, (doc) => {
				const form = doc.forms[formUuid];
				// The selected case only opens the form. The clock records are the
				// cases written by the retained HQ workflow and the follow-up modes.
				form.caseOperations = form.caseOperations?.map((operation) =>
					operation.action === "own" ? { ...operation, writes: [] } : operation,
				);
				if (utcType !== "patient") {
					doc.caseTypes = [
						...(doc.caseTypes ?? []),
						{
							name: utcType,
							properties: [
								{
									name: "visit_note",
									label: proseText("Visit note"),
									data_type: "text",
								},
							],
						},
					];
				}
			});
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			if (utcType !== "patient") {
				await store.applySchemaChange({
					appId: APP_ID,
					caseType: utcType,
					caseTypeSchemas: buildCaseTypeMap(doc),
				});
			}
			const fresh = () =>
				store.readDeviceCaseDatabase({
					appId: APP_ID,
					restoreScope: { ownerIds: [ACTOR] },
				});
			const device = webAppsDevice();
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "datetime-case-id-session",
				persona: null,
				device,
				module: doc.moduleOrder[0],
				form: formUuid,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const initial = await fresh();
			const apply = async (
				mode: string,
				cases: Awaited<ReturnType<typeof fresh>>,
				submittedCaseIds?: readonly string[],
			) => {
				const entry = testUuid(`datetime-case-id-${mode}`);
				const scoped = { ...audience, entry };
				const selectedId =
					canonicalFirst && mode === "follow up" ? localId : SESSION_CASE;
				const secret = "synthetic datetime case ID opening proof";
				const signed = await signFormOpening(secret, scoped, {
					cases: openingCaseData(cases),
					lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
					choices: [],
					primaryCaseIds: [selectedId],
					caseCreateIds: {
						[OP_ROOT]: localId,
						[OP_REPEAT]: utcId,
						[visit]: visitId,
						[laterVisit]: laterVisitId,
						[heldLink]: heldLinkId,
						[createReceived]: receivedId,
					},
					datums: {},
					resolvedEntries: {},
					sessionData: {},
					submittedCaseIds,
					complete: true,
				});
				const engine = engineFor(doc, formUuid);
				engine.setValue("/data/note", mode);
				const mutation = engine.computeSubmissionMutation({
					entryKey: entry,
					caseIds: [selectedId],
				});
				const projection = validateCaptureSubmissionProjection(mutation);
				const built = buildCaseOperationProgramFromDoc({
					device,
					blueprint: doc,
					mutation,
					projection,
					identity: IDENTITY,
					opening: await verifyFormOpening(secret, scoped, signed),
				});
				const scope = openingCarryScope(scoped);
				await store.applySubmission(
					submissionEnvelopeArgs(mutation, APP_ID, {
						...built,
						submissionReceipt: {
							...buildSubmissionReceiptIdentity({
								appId: APP_ID,
								identity: IDENTITY,
								mutation,
								projection,
							}),
							expectedAppMutationSeq: 0,
							blueprintDigest: scoped.blueprintDigest,
							openingCarryScope: scope,
						},
					}),
				);
				const patch = await store.readSubmittedCaseDatabasePatch({
					appId: APP_ID,
					entryKey: entry,
					openingCarryScope: scope,
				});
				if (!patch)
					throw new Error("Expected the device patch scoped to this run");
				return patch;
			};
			await expect(apply(enteredId, initial)).rejects.toMatchObject({
				rejection: {
					kind: "target",
					slot: "link:parent",
					reason: "not-found-or-out-of-scope",
				},
			});
			const registered = await apply("register", initial);
			const read = (snapshot: typeof initial, id: string) =>
				snapshot.rows.find((row) => row.case_id === id);
			expect(read(registered, localId)).toMatchObject({
				deviceReceivedCaseId: receivedId,
				properties: { op_status: "local" },
			});
			expect(read(registered, localId)?.properties).not.toHaveProperty(
				"visit_note",
			);
			expect(read(registered, utcId)).toMatchObject({
				deviceReceivedCaseId: receivedId,
				properties: { visit_note: "utc" },
			});
			expect(read(registered, utcId)?.properties).not.toHaveProperty(
				"op_status",
			);
			expect(read(registered, visitId)?.parent_case_id).toBe(utcId);
			expect(registered.unsyncedReceivedCaseIds).toEqual(
				canonicalFirst ? undefined : [receivedId],
			);
			const synced = await fresh();
			expect(read(synced, receivedId)?.properties).toMatchObject({
				op_status: "local",
				visit_note: "utc",
			});
			expect(read(synced, visitId)?.parent_case_id).toBe(receivedId);
			if (!canonicalFirst) expect(read(synced, localId)).toBeUndefined();
			expect(read(synced, utcId)).toBeUndefined();
			const beforeFollowUp = overlayCaseDatabasePatch(synced, registered);
			if (canonicalFirst) {
				expect(read(beforeFollowUp, receivedId)).toMatchObject({
					case_type: "patient",
					properties: { op_status: "local" },
				});
				const entryKey = testUuid("selection-only-datetime-id");
				const scope = openingCarryScope(audience);
				await store.applySubmission({
					appId: APP_ID,
					ordinary: {
						kind: "followup",
						caseIds: [receivedId],
						caseType: "patient",
						selection: { kind: "single", maximum: 1 },
					},
					selectionOpening: {
						cases: beforeFollowUp,
						currentOwnerIds: [ACTOR],
						submittedCaseIds: registered.rows.map((row) => row.case_id),
					},
					submissionReceipt: {
						entryKey,
						formUuid,
						requestDigest: "1".repeat(64),
						blueprintDigest: audience.blueprintDigest,
						expectedAppMutationSeq: 0,
						openingCarryScope: scope,
					},
				});
				const noWrite = await store.readSubmittedCaseDatabasePatch({
					appId: APP_ID,
					entryKey,
					openingCarryScope: scope,
				});
				expect(noWrite?.unchangedCaseIds).toBe("all");
				if (!noWrite) throw new Error("Expected the selection-only receipt");
				const afterNoWrite = overlayCaseDatabasePatch(beforeFollowUp, noWrite);
				expect(read(afterNoWrite, receivedId)).toMatchObject({
					case_type: "patient",
					properties: { op_status: "local" },
				});
				expect(read(afterNoWrite, receivedId)?.properties).not.toHaveProperty(
					"visit_note",
				);
			} else {
				expect(read(beforeFollowUp, receivedId)).toBeUndefined();
			}
			const list = {
				appId: APP_ID,
				caseType: "patient",
				...(utcType === "patient" ? {} : { additionalCaseTypes: [utcType] }),
				restoreScope: { ownerIds: [ACTOR] },
				deviceCasePatch: registered,
			};
			expect(
				(
					await store.query({
						...list,
						reading: CASEDB_READING,
					})
				).map((row) => row.case_id),
			).toEqual(
				expect.arrayContaining([localId, utcId, visitId, SESSION_CASE]),
			);
			expect(
				await store.count({
					...list,
					reading: CASEDB_READING,
				}),
			).toBe(4);
			expect(
				(
					await store.query({
						...list,
						reading: CASEDB_READING,
						parentCases: { caseType: utcType, caseIds: [utcId] },
					})
				).map((row) => row.case_id),
			).toEqual([visitId]);
			const parent = await store.traverse({
				appId: APP_ID,
				caseId: visitId,
				via: ancestorPath(relationStep("parent", utcType)),
				deviceCasePatch: registered,
			});
			expect(parent).toMatchObject([
				{
					case_id: utcId,
					deviceLocalOpenedOn: true,
					deviceLocalModifiedOn: true,
				},
			]);
			const fixedInstant = new Date("2026-12-03T04:00:00Z");
			const weekdayRows = registered.rows.map((row) => ({
				...row,
				opened_on: fixedInstant,
				modified_on: fixedInstant,
			}));
			const parentDays = ["date_opened", "last_modified"] as const;
			for (const property of parentDays) {
				const predicate = eq(
					prop(
						"patient",
						property,
						ancestorPath(relationStep("parent", utcType)),
					),
					dateLiteral("2026-12-02"),
				);
				const matching = await store.query({
					...list,
					additionalCaseTypes: [],
					reading: CASEDB_READING,
					caseTypeSchemas: buildCaseTypeMap(doc),
					bindings: { viewerTimeZone: "America/Los_Angeles" },
					predicate,
					deviceCasePatch: { ...registered, rows: weekdayRows },
				});
				expect(matching.map((row) => row.case_id)).toEqual([visitId]);
			}

			const beforeSession = read(initial, SESSION_CASE);
			const afterSession = read(await fresh(), SESSION_CASE);
			// Basic Case Management sends its usual modified timestamp for the
			// selected case even when its own block writes no properties.
			expect(afterSession?.modified_on).not.toEqual(beforeSession?.modified_on);
			expect(afterSession).toEqual({
				...beforeSession,
				modified_on: afterSession?.modified_on,
				// HQ supplies the submitting worker if this older case has
				// never recorded who first opened it.
				opened_by: beforeSession?.opened_by || ACTOR,
			});

			const submittedIds = registered.rows.map((row) => row.case_id);
			if (!canonicalFirst) {
				await expect(
					apply("touch unseen", beforeFollowUp, submittedIds),
				).rejects.toMatchObject({
					rejection: { kind: "target", reason: "not-found-or-out-of-scope" },
				});
			}
			const followed = await apply("follow up", beforeFollowUp, submittedIds);
			const carried = overlayCaseDatabasePatch(beforeFollowUp, followed);
			expect(read(carried, localId)?.properties).toMatchObject({
				op_status: "followed",
			});
			expect(read(carried, utcId)?.properties).toEqual({ visit_note: "utc" });
			expect(read(await fresh(), receivedId)).toMatchObject({
				case_type: utcType,
				properties: { op_status: "followed", visit_note: "utc" },
			});
			const third = await apply("register exact UTC", carried, submittedIds);
			const allLocal = overlayCaseDatabasePatch(carried, third);
			expect(allLocal.unsyncedReceivedCaseIds).toBeUndefined();
			expect(read(allLocal, receivedId)?.properties).toEqual({
				...(canonicalFirst && { op_status: "followed" }),
				visit_note: "third spelling",
			});
			expect(read(allLocal, utcId)?.properties).toEqual({ visit_note: "utc" });
			expect(read(await fresh(), receivedId)?.properties).toMatchObject({
				op_status: "followed",
				visit_note: "third spelling",
			});
			// A new opening has the server spelling and has never submitted the local aliases.
			const restored = await fresh();
			expect(read(restored, receivedId)).toBeDefined();
			expect(read(restored, enteredId)).toBeUndefined();
			const freshLink = await apply(enteredId, restored);
			expect(read(freshLink, laterVisitId)?.parent_case_id).toBe(enteredId);
			expect(freshLink.indices).toContainEqual(
				expect.objectContaining({
					case_id: laterVisitId,
					ancestor_id: enteredId,
					identifier: "parent",
				}),
			);
			expect(freshLink.indices).toContainEqual(
				expect.objectContaining({
					case_id: laterVisitId,
					ancestor_id: SESSION_CASE,
					identifier: "origin",
					target_case_type: utcType,
				}),
			);
			const syncedLink = await fresh();
			expect(read(syncedLink, laterVisitId)?.parent_case_id).toBe(receivedId);
			expect(syncedLink.indices).toContainEqual(
				expect.objectContaining({
					case_id: laterVisitId,
					ancestor_id: receivedId,
					identifier: "parent",
				}),
			);

			if (!canonicalFirst && utcType === "recorded") {
				const db = dbHandle.db as Kysely<Database>;
				await db
					.updateTable("cases")
					.set({ owner_id: "another-worker" })
					.where("app_id", "=", APP_ID)
					.where("project_id", "=", PROJECT)
					.where("case_id", "in", [receivedId, visitId, laterVisitId])
					.execute();

				const current = await fresh();
				expect(read(current, receivedId)).toBeUndefined();
				const workerOpening = overlayCaseDatabasePatch(current, registered);
				expect(read(workerOpening, utcId)?.deviceReceivedCaseId).toBe(
					receivedId,
				);
				const heldResult = await apply(utcId, workerOpening, submittedIds);
				expect(read(heldResult, heldLinkId)?.parent_case_id).toBe(utcId);
				const edges = await db
					.selectFrom("case_indices")
					.select(["case_id", "ancestor_id"])
					.where("case_id", "=", heldLinkId)
					.where("identifier", "=", "parent")
					.execute();
				expect(edges).toEqual([
					{ case_id: heldLinkId, ancestor_id: receivedId },
				]);
			}
		},
	);

	it("a repeat-scoped create runs per live iteration with that iteration's answers", async () => {
		const { doc, formUuid } = acceptanceDoc((ids) => [
			{
				uuid: OP_REPEAT,
				id: "op_repeat",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				forEach: { repeat: ids.visits },
				name: term(formField(ids.visitNote)),
				writes: [
					{ property: "visit_note", value: term(formField(ids.visitNote)) },
				],
			} satisfies CaseOperation,
		]);
		const store = makeStore();
		await seedSessionCase(store, doc);

		const engine = engineFor(doc, formUuid);
		engine.addRepeat("/data/visits");
		engine.addRepeat("/data/visits");
		engine.setValue("/data/visits[0]/visit_note", "first visit");
		engine.setValue("/data/visits[1]/visit_note", "second visit");

		const result = await submit(doc, engine, store);
		const executed = result.operations.filter(
			(op) => op.executed && op.operationUuid === OP_REPEAT,
		);
		expect(executed).toHaveLength(2);
		expect(executed.map((op) => op.iteration)).toEqual([0, 1]);

		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		const created = rows.filter((row) => row.case_id !== SESSION_CASE);
		expect(created.map((row) => row.case_name).sort()).toEqual([
			"first visit",
			"second visit",
		]);
	});

	it("saves only the matching visit's note for a signed relative selected-any condition", async () => {
		const { doc: authored, formUuid, uuids } = acceptanceDoc(() => []);
		let doc = editDoc(authored, (doc) => {
			addFixtureField(doc, uuids.visits, {
				kind: "multi_select",
				uuid: U("codes"),
				id: "codes",
				label: proseText("Codes"),
				optionsSource: {
					kind: "inline",
					options: ["red", "blue"].map((value) => ({
						uuid: OPT(value),
						value,
						label: proseText(value),
					})),
				},
			});
		});
		const condition = parseQueryPredicate(
			"selected-any(field('visits/codes', 'relative'), 'red')",
			new AuthoringScope({ doc, formUuid }),
		);
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations?.push({
				uuid: OP_REPEAT,
				id: "record_visit",
				action: "update",
				caseType: "patient",
				target: { kind: "expression", expr: chosen(doc.moduleOrder[0]) },
				forEach: { repeat: uuids.visits },
				condition,
				writes: [
					{ property: "visit_note", value: term(formField(uuids.visitNote)) },
				],
			});
		});
		assertAdmittedPreviewDoc(doc);
		expect(formNeedsOpeningEvidence(doc, formUuid)).toBe(true);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		const { engine, opening } = await openSignedPatientForm(
			store,
			doc,
			formUuid,
		);
		for (const [index, color] of ["red", "blue"].entries()) {
			engine.addRepeat("/data/visits");
			const row = `/data/visits[${index}]`;
			expect(engine.setValue(`${row}/codes`, color)).toBe(true);
			const note = `Visit ${index + 1}`;
			expect(engine.setValue(`${row}/visit_note`, note)).toBe(true);
		}
		expect(engine.validateAll()).toBe(true);
		const result = await submit(
			doc,
			engine,
			store,
			undefined,
			undefined,
			opening,
		);
		expect(
			result.operations.filter((op) => op.operationUuid === OP_REPEAT),
		).toMatchObject([
			{ iteration: 0, executed: true },
			{ iteration: 1, executed: false },
		]);
		expect((await loadCase(store, SESSION_CASE))?.properties).toEqual({
			visit_note: "Visit 1",
		});
	});

	it("a blank authored key rejects before the own case's write can commit", async () => {
		const { doc, formUuid } = acceptanceDoc((ids) => [
			{
				uuid: OP_ROOT,
				id: "op_keyed",
				action: "create",
				caseType: "patient",
				target: { kind: "new", idFrom: ids.note },
				name: term(literal("Keyed case")),
			} satisfies CaseOperation,
		]);
		const store = makeStore();
		await seedSessionCase(store, doc);

		const engine = engineFor(doc, formUuid);
		// The authored key's source answer stays BLANK; the own case still
		// saves a scalar that must not survive the rollback.
		engine.setValue("/data/external_code", "should-roll-back");

		await expect(submit(doc, engine, store)).rejects.toThrow(
			SubmissionRejectedError,
		);
		const row = await loadCase(store, SESSION_CASE);
		expect(row?.external_id).toBe("seed-external");
		expect(row?.properties).not.toHaveProperty("external_id");
	});

	it.each([
		[term(literal("A😀B")), 1, 3, /^household-😀$/u],
		[term(literal("A😀B")), -1, undefined, /^household-B$/],
		[term(literal("A😀B")), 1, 5, /^household-$/],
		[
			concat(
				{
					kind: "call",
					fn: "substr",
					args: [term(literal("😀")), term(literal(0)), term(literal(1))],
				},
				{
					kind: "call",
					fn: "substr",
					args: [term(literal("😀")), term(literal(1)), term(literal(2))],
				},
			),
			0,
			2,
			/^household-😀$/u,
		],
		[
			{ kind: "call", fn: "uuid", args: [term(literal(300))] },
			295,
			300,
			/^household-[0-9A-Z]{5}$/,
		],
		[
			{ kind: "call", fn: "uuid", args: [term(literal(300))] },
			-5,
			undefined,
			/^household-[0-9A-Z]{5}$/,
		],
	] as const satisfies readonly (readonly [
		Expression,
		number,
		number | undefined,
		RegExp,
	])[])(
		"uses CommCare substring offsets when a repeat creates a case (%j, %j, %j)",
		async (value, from, to, expected) => {
			const { doc, formUuid } = acceptanceDoc(({ visits, visitNote }) => [
				{
					uuid: OP_REPEAT,
					id: "from_substring",
					action: "create",
					caseType: "patient",
					target: {
						kind: "new",
						expr: concat(term(literal("household-")), {
							kind: "call",
							fn: "substr",
							args: [
								value,
								term(literal(from)),
								...(to === undefined ? [] : [term(literal(to))]),
							],
						}),
					},
					forEach: { repeat: visits },
					name: term(formField(visitNote)),
				},
			]);
			const gate = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
			expect(gate.ok ? [] : gate.findings).toEqual([]);
			const store = makeStore();
			await seedSessionCase(store, doc);
			const engine = engineFor(doc, formUuid);
			engine.addRepeat("/data/visits");
			engine.setValue(
				"/data/visits[0]/visit_note",
				"Visit from a calculated key",
			);
			await submit(doc, engine, store);
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			});
			const created = rows.filter(
				(row) => row.case_name === "Visit from a calculated key",
			);
			expect(created).toHaveLength(1);
			expect(created[0].case_id).toMatch(expected);
		},
	);

	it.each([
		["basic", "Completed", false, false, false],
		["basic", "", false, false, false],
		["basic", "Completed", true, false, false],
		["basic", "", true, false, false],
		["basic", "", true, true, false],
		["basic", "Completed", true, true, false],
		["advanced", "", true, false, false],
		["advanced", "Completed", true, false, false],
		["basic", "Completed", true, false, "literal"],
		["basic", "Completed", true, false, "unpadded"],
		["basic", "Completed", true, false, "crossing-offset"],
		["basic", "Completed", true, false, "microseconds"],
		["basic", "Completed", true, false, "start"],
		["basic", "Completed", true, false, "start-branch"],
		["advanced", "Completed", true, false, "unzoned"],
	] as const)(
		"stores the later %s managed answer %j with an authored close (%j), managed close (%j) and custom attribution (%j)",
		async (carrier, answer, canClose, managedClose, customAttribution) => {
			const { doc: authored, formUuid, uuids } = acceptanceDoc(() => []);
			const [module] = authored.moduleOrder;
			const originalTime = "2026-04-05T12:34:56.000Z";
			const attributedWorker = "worker-on-the-case-block";
			const startClock = { kind: "now", clock: "form-start" } as const;
			const caseCloses = eq(
				term(formField(uuids.note)),
				term(literal("Completed")),
			);
			const attributionDates = {
				start: startClock,
				"start-branch": ifExpr(caseCloses, startClock, {
					kind: "now",
					clock: "form-completion",
				}),
				literal: term(literal(originalTime)),
				unpadded: term(literal("2026-4-5T12:34:56.000Z")),
				"crossing-offset": term(literal("2026-04-05T01:34:56.000+05:30")),
				microseconds: term(literal("2026-04-05T12:34:56.9999999Z")),
				unzoned: term(literal(originalTime.slice(0, -1))),
			} as const;
			const doc = editDoc(authored, (doc) => {
				if (carrier === "advanced") doc.modules[module].heldKind = "advanced";
				const form = doc.forms[formUuid];
				if (managedClose) {
					form.type = "close";
					form.closeCondition = eq(
						term(formField(uuids.extra)),
						term(literal("Yes")),
					);
				}
				const managed = form.caseOperations?.find(
					(operation) => operation.action === "own",
				);
				if (managed === undefined)
					throw Error("Missing the Case Management update");
				form.caseOperations = [
					{
						...managed,
						placement:
							carrier === "basic"
								? { kind: "basic", slot: "own" }
								: { kind: "advanced", tag: "load_patient0" },
						writes: [
							{ property: "op_status", value: term(formField(uuids.note)) },
						],
					},
					{
						uuid: OP_ROOT,
						id: "fixed_status",
						action: canClose ? "close" : "update",
						caseType: "patient",
						target: { kind: "session" },
						...(canClose && { closeCondition: caseCloses }),
						...(customAttribution && {
							modifiedAt: attributionDates[customAttribution],
							modifiedBy: term(literal(attributedWorker)),
						}),
						writes: [{ property: "op_status", value: term(literal("fixed")) }],
					},
				];
			});
			const gate = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
			expect(gate.ok ? [] : gate.findings).toEqual([]);
			const store = makeStore(true);
			await seedSessionCase(store, doc);
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "session",
				persona: null,
				device: webAppsDevice(),
				module: doc.moduleOrder[0],
				form: formUuid,
				entry: ENTRY_KEY,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "0".repeat(64),
			};
			const secret = "synthetic managed update and close opening";
			const snapshot = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const signed = await signFormOpening(secret, audience, {
				startedAt: originalTime,
				cases: openingCaseData(snapshot),
				lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
				choices: [],
				primaryCaseIds: [SESSION_CASE],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			});
			const engine = engineFor(doc, formUuid);
			if (answer !== "") engine.setValue("/data/note", answer);
			if (managedClose) engine.setValue("/data/extra", "Yes");

			const opening = await verifyFormOpening(secret, audience, signed);
			const result = await submit(
				doc,
				engine,
				store,
				undefined,
				"America/Los_Angeles",
				opening,
			);
			expect(result.operations).toContainEqual(
				expect.objectContaining({ operationUuid: OP_ROOT, executed: true }),
			);
			const row = await loadCase(store, SESSION_CASE);
			expect(row?.status).toBe(
				managedClose || (canClose && answer) ? "closed" : "open",
			);
			expect(row?.properties.op_status).toBe(answer);
			if (customAttribution) {
				const db = dbHandle.db as unknown as Kysely<Database>;
				const stored = await db
					.selectFrom("cases")
					.select(["closed_on", "closed_by", "modified_by"])
					.where("app_id", "=", APP_ID)
					.where("case_id", "=", SESSION_CASE)
					.executeTakeFirstOrThrow();
				expect(stored).toEqual({
					closed_on: new Date(
						customAttribution === "crossing-offset"
							? "2026-04-04T20:04:56.000Z"
							: customAttribution === "microseconds"
								? "2026-04-05T12:34:56.999Z"
								: originalTime,
					),
					closed_by: attributedWorker,
					modified_by: ACTOR,
				});
				const sameDevice = result.caseDatabasePatch?.rows.find(
					(row) => row.case_id === SESSION_CASE,
				);
				expect(sameDevice?.closed_on).toEqual(
					new Date(
						customAttribution === "unzoned"
							? "2026-04-05T19:34:56.000Z"
							: customAttribution === "crossing-offset"
								? "2026-04-05T20:04:56.000Z"
								: customAttribution === "microseconds"
									? "2026-04-05T12:34:56.999Z"
									: originalTime,
					),
				);
				if (customAttribution === "microseconds") {
					const { rows } = await sql<{ precise: string }>`
						SELECT to_char(closed_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS precise
						FROM cases WHERE app_id = ${APP_ID} AND case_id = ${SESSION_CASE}
					`.execute(db);
					expect(rows).toEqual([{ precise: "2026-04-05T12:34:56.999999" }]);
				}
			}
		},
	);

	it("a false condition skips the effect and records executed: false", async () => {
		const { doc, formUuid } = acceptanceDoc((ids) => [
			{
				uuid: OP_ROOT,
				id: "op_gated",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				condition: matchNone(),
				writes: [{ property: "op_status", value: term(formField(ids.note)) }],
			} satisfies CaseOperation,
		]);
		const store = makeStore();
		await seedSessionCase(store, doc);

		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/note", "never-lands");

		const result = await submit(doc, engine, store);
		expect(
			result.operations.find((op) => op.operationUuid === OP_ROOT)?.executed,
		).toBe(false);
		const row = await loadCase(store, SESSION_CASE);
		// The gated operation is skipped, while the own case's blank
		// `external_id` write still executes under scalar semantics: blank
		// explicitly clears that optional scalar rather than preserving it.
		expect(row?.external_id).toBe("");
		expect(row?.properties).not.toHaveProperty("external_id");
	});

	async function seedLookupCodes(codes: readonly string[]) {
		const appDb = dbHandle.db as Kysely<AppDatabase>;
		/* A lookup writer reads its member's role on its own transaction, so the
		 * table below is written by a member of the Project. */
		await sql`
			CREATE TABLE auth_member (
				id text PRIMARY KEY,
				"userId" text NOT NULL,
				"organizationId" text NOT NULL,
				role text NOT NULL,
				UNIQUE ("organizationId", "userId")
			)
		`.execute(appDb);
		await sql`
			INSERT INTO auth_member (id, "userId", "organizationId", role)
			VALUES ('program-acceptance-member', ${ACTOR}, ${PROJECT}, 'owner')
		`.execute(appDb);
		const seeded = await appDb.transaction().execute(async (tx) =>
			applyLookupAuthoringBatchInTransaction(
				tx,
				await authorizeLookupWriteInTransaction(
					tx,
					{ projectId: PROJECT, actorId: ACTOR },
					"edit",
				),
				{
					createTables: [
						{
							key: "operation_gate",
							name: "Operation gate",
							tag: "operation_gate",
							columns: [
								{
									key: "status",
									wireName: "status",
									label: "Status",
									dataType: "text",
								},
							],
							rows: codes.map((value, index) => ({
								key: `code_${index}`,
								cells: [{ columnKey: "status", value }],
							})),
						},
					],
				},
			),
		);
		const table = seeded.tables[0];
		const columnId = table?.columnIds[0]?.id;
		if (!table || !columnId) throw new Error("Lookup seed is incomplete.");
		const lookupSnapshot = await appDb
			.transaction()
			.execute((tx) =>
				readLookupFixtureDataInTransaction(tx, PROJECT, [table.tableId]),
			);
		return { table, columnId, lookupSnapshot };
	}

	it("keeps a nonbreaking space inside one signed lookup choice when saving and testing selected-any", async () => {
		const code = "a\u00a0b";
		const codes = [code, "a", "b"];
		const { table, columnId, lookupSnapshot } = await seedLookupCodes(codes);
		const { doc: authored, formUuid, uuids } = acceptanceDoc(() => []);
		const doc = editDoc(authored, (doc) => {
			doc.fields[uuids.extra] = {
				uuid: uuids.extra,
				id: "codes",
				label: proseText("Codes"),
				kind: "multi_select",
				optionsSource: {
					kind: "lookup",
					tableId: table.tableId,
					valueColumnId: columnId,
					labelColumnId: columnId,
				},
			};
			doc.caseTypes?.[0].properties.push(
				{ name: "codes", label: proseText("Codes"), data_type: "multi_select" },
				{ name: "has_code", label: proseText("Whole code"), data_type: "text" },
				{
					name: "has_part",
					label: proseText("Either part"),
					data_type: "text",
				},
			);
			const answer = term(formField(uuids.extra));
			const selectedAny = (first: string, ...rest: string[]) =>
				ifExpr(
					{
						kind: "multi-select-contains",
						property: answer,
						values: [literal(first), ...rest.map(literal)],
						quantifier: "any",
					},
					term(literal("yes")),
					term(literal("no")),
				);
			doc.forms[formUuid].caseOperations?.push({
				uuid: OP_ROOT,
				id: "record_codes",
				action: "update",
				caseType: "patient",
				target: { kind: "expression", expr: chosen(doc.moduleOrder[0]) },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "record_codes"],
				},
				writes: [
					{ property: "codes", value: answer },
					{ property: "has_code", value: selectedAny(code) },
					{ property: "has_part", value: selectedAny("a", "b") },
				],
			});
		});
		assertAdmittedPreviewDoc(doc, { kind: "available", ...lookupSnapshot });
		expect(formNeedsOpeningEvidence(doc, formUuid)).toBe(true);
		const store = makeStore(true);
		await seedSessionCase(store, doc);
		const { engine, opening } = await openSignedPatientForm(
			store,
			doc,
			formUuid,
			{
				projectRevision: lookupSnapshot.projectRevision,
				definitions: lookupSnapshot.definitions,
				rowsByTable: Object.fromEntries(lookupSnapshot.rowsByTable),
			},
		);
		expect(engine.getState("/data/codes").choices?.map((c) => c.value)).toEqual(
			codes,
		);
		expect(engine.setValue("/data/codes", code)).toBe(true);
		expect(engine.validateAll()).toBe(true);
		await submit(doc, engine, store, undefined, undefined, opening);
		expect((await loadCase(store, SESSION_CASE))?.properties).toEqual({
			codes: [code],
			has_code: "yes",
			has_part: "no",
		});
	});

	it("a lookup-backed false condition skips its operation while the own case's write commits", async () => {
		const { table, columnId, lookupSnapshot } = await seedLookupCodes([]);
		const { doc, formUuid } = acceptanceDoc((ids) => [
			{
				uuid: OP_ROOT,
				id: "op_lookup_gated",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				condition: eq(
					tableLookup(
						table.tableId,
						columnId,
						eq(tableColumn(table.tableId, columnId), literal("enabled")),
					),
					literal("enabled"),
				),
				writes: [{ property: "op_status", value: term(formField(ids.note)) }],
			} satisfies CaseOperation,
		]);
		const store = makeStore();
		await seedSessionCase(store, doc);

		const engine = engineFor(doc, formUuid, {
			kind: "available",
			...lookupSnapshot,
		});
		engine.setValue("/data/note", "never-lands");
		engine.setValue("/data/external_code", "own-case-landed");
		const lookupTableSchemas: LookupTableSchemas = new Map(
			lookupSnapshot.definitions.map((definition) => [
				definition.id,
				new Map(
					definition.columns.map((column) => [column.id, column.dataType]),
				),
			]),
		);

		const result = await submit(doc, engine, store, lookupTableSchemas);
		expect(
			result.operations.find((op) => op.operationUuid === OP_ROOT),
		).toMatchObject({ executed: false });
		const row = await loadCase(store, SESSION_CASE);
		expect(row?.external_id).toBe("own-case-landed");
		expect(row?.properties).not.toHaveProperty("external_id");
		expect("op_status" in (row?.properties ?? {})).toBe(false);
	});
});

it.each([
	"user-controlled",
	"count-bound",
	"query-model",
	"query-count",
	"resumed",
] as const)(
	"verifies the calculations retained when the worker added each %s Android repeat row",
	async (repeatKind) => {
		const form = testUuid("historical-repeat-form");
		const repeat = testUuid("historical-repeat");
		const value = testUuid("historical-repeat-value");
		const total = testUuid("historical-repeat-total");
		const countQuestion = testUuid("historical-repeat-count");
		const resumed = repeatKind === "resumed";
		const meter = testUuid("repeat-history-android-app");
		const reading = testUuid("repeat-history-android-app-reading");
		const clock = testUuid("repeat-history-widget-clock");
		const observedDay = testUuid("repeat-history-observed-day");
		const repeatSchedule =
			repeatKind === "user-controlled" || resumed
				? { repeat_mode: "user_controlled" as const }
				: repeatKind === "count-bound"
					? {
							repeat_mode: "count_bound" as const,
							repeat_count: term(formField(countQuestion)),
						}
					: {
							repeat_mode: "query_bound" as const,
							placement:
								repeatKind === "query-model"
									? ("model-iteration" as const)
									: ("count" as const),
							data_source: {
								ids_query:
									repeatKind === "query-model"
										? term(literal("a b c"))
										: ifExpr(
												eq(term(formField(countQuestion)), term(literal(3))),
												term(literal("a b c")),
												term(literal("")),
											),
							},
						};
		const doc = buildDoc(
			{
				appId: APP_ID,
				...(resumed && {
					appSettings: {
						showSavedForms: true,
						showIncompleteForms: true,
						runsOnlyOn: "android" as const,
					},
				}),
				caseTypes: [
					{
						name: "patient",
						properties: [
							{
								name: "row_when_added",
								label: proseText("Row when added"),
								data_type: "int",
							},
						],
					},
				],
				modules: [
					{
						name: "Visits",
						forms: [
							{
								uuid: form,
								name: "Count visits",
								type: "survey",
								fields: [
									...(resumed
										? [
												f({ kind: "datetime", uuid: clock, id: "observed" }),
												f({
													kind: "hidden",
													uuid: observedDay,
													id: "observed_day",
													calculate: term(formField(clock)),
												}),
												f({
													kind: "text",
													uuid: meter,
													id: "meter",
													androidApp: {
														kind: "open-app",
														action: "org.example.READING",
														send: [],
														receive: [{ name: "reading", question: reading }],
													},
												}),
												f({ kind: "int", uuid: reading, id: "reading" }),
											]
										: []),
									f({
										kind: "int",
										uuid: countQuestion,
										id: "ordinary_answer",
									}),
									f({
										kind: "repeat",
										uuid: repeat,
										id: "visits",
										...repeatSchedule,

										children: [
											f({ kind: "text", id: "note" }),
											f({
												kind: "hidden",
												uuid: value,
												id: "when_added",
												calculate: resumed
													? {
															kind: "arith",
															op: "+",
															left: term(formField(total)),
															right: {
																kind: "call",
																fn: "round",
																args: [
																	{ kind: "call", fn: "random", args: [] },
																],
															},
														}
													: term(formField(total)),
											}),
										],
									}),
									f({
										kind: "hidden",
										uuid: total,
										id: "total",
										calculate: count(term(formField(repeat))),
									}),
								],
							},
						],
					},
				],
			},
			(draft) => {
				draft.forms[form].caseOperations = [
					{
						uuid: OP_REPEAT,
						id: "new_visit",
						action: "create",
						caseType: "patient",
						target: { kind: "new" },
						forEach: { repeat },
						name: term(literal("Visit")),
						writes: [
							{ property: "row_when_added", value: term(formField(value)) },
						],
					},
				];
			},
		);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const store = makeStore(true);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const cases = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const opening = {
			cases: openingCaseData(cases),
			lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
			choices: [],
			primaryCaseIds: [],
			datums: {},
			resolvedEntries: {},
			sessionData: {},
			complete: true,
		} satisfies FormOpeningProjection;
		const docStore = createBlueprintDocStore();
		docStore.getState().load(doc);
		docStore.getState().startTracking();
		const device = androidDevice();
		const controller = new EngineController(
			new XPathRuntime({
				workerFactory: createInProcessXPathWorkerFactory(),
			}),
		);
		const originalZone = process.env.TZ;
		if (resumed) process.env.TZ = "America/Los_Angeles";
		const deviceClock = resumed
			? vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2046, 5, 2, 6, 30))
			: undefined;
		try {
			controller.setDocStore(docStore);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(IDENTITY);
			await controller.activateFormAsync(form);
			const entry = controller.entryKey;
			if (!entry) throw new Error("The form did not open.");
			if (resumed) {
				expect(await controller.leaveScreenAsync("/data/observed")).toBe(true);
				expect(await controller.enterScreenAsync("/data/meter")).toBe(true);
				const scope = new AbortController();
				const openedApp = await controller.openAndroidApp(
					entry,
					"/data/meter",
					scope.signal,
				);
				if (!openedApp) throw new Error("The Android meter did not open.");
				expect(
					await controller.commitAndroidAppResult(
						entry,
						"/data/meter",
						openedApp.signature,
						{
							primary: "device meter",
							extras: new Map([["reading", { value: "007" }]]),
						},
						new Map(),
						() => undefined,
					),
				).toBe(true);
				expect(await controller.enterScreenAsync("/data/ordinary_answer")).toBe(
					true,
				);
			}
			if (repeatKind === "user-controlled" || resumed) {
				for (let index = 0; index < 3; index++) {
					await controller.addRepeatAsync(repeat);
					await controller.enterScreenAsync(`/data/visits[${index}]/note`);
				}
			} else if (repeatKind !== "query-model") {
				await controller.onValueChangeAsync(countQuestion, "3");
			}
			expect(controller.getRepeatCount(repeat)).toBe(3);
			if (resumed) {
				const save = await controller.snapshotAndroidSave(entry, "incomplete");
				if (!save) throw new Error("The Android entry was not saved.");
				deviceClock?.mockReturnValue(Date.UTC(2046, 5, 2, 6, 35));
				controller.deactivate();
				expect(
					await controller.activateFormAsync(
						form,
						undefined,
						cases,
						undefined,
						{
							appId: APP_ID,
							boundCases: [],
							menuSelections: {},
							openedEntryKey: entry,
							resumedCheckpoint: save.checkpoint,
						},
					),
				).toBe(true);
			}
			const complete = await controller.validateAllAsync();
			expect(complete.kind).toBe("valid");
			const authored = await controller.computeSubmissionMutationAsync(
				{},
				entry,
				complete,
			);
			const submitted = authored?.mutation;
			if (!submitted?.operationAnswers)
				throw new Error("Expected the worker's answers.");
			const rows = submitted.operationAnswers.repeats[0].iterations;
			const retained = rows.map(
				(row) => row.find((answer) => answer.fieldUuid === value)?.value,
			);
			if (resumed) {
				expect(
					submitted.operationAnswers.workerHistory?.actions.some(
						(action) => action.kind === "resumed",
					),
				).toBe(true);
				expect(retained).toHaveLength(3);
				expect(
					submitted.operationAnswers.root.find(
						(answer) => answer.fieldUuid === clock,
					)?.value,
				).toBe("2046-06-01T23:30:00.000-07:00");
				expect(
					submitted.operationAnswers.root.find(
						(answer) => answer.fieldUuid === observedDay,
					)?.value,
				).toBe("2046-06-01");
				expect(
					submitted.operationAnswers.root.find(
						(answer) => answer.fieldUuid === meter,
					)?.value,
				).toBe("device meter");
			} else {
				expect(retained).toEqual(["1", "2", "3"]);
			}
			const projection = validateCaptureSubmissionProjection(submitted);
			const audience = {
				app: APP_ID,
				project: PROJECT,
				actor: ACTOR,
				worker: ACTOR,
				session: "worker-history-test",
				persona: null,
				device,
				module: doc.moduleOrder[0],
				form,
				entry,
				run: ENTRY_KEY,
				revision: 0,
				blueprintDigest: "a".repeat(64),
			};
			const secret = "synthetic repeat history";
			const signedOpening = await verifyFormOpening(
				secret,
				audience,
				await signFormOpening(secret, audience, opening),
			);
			if (resumed) process.env.TZ = "UTC";
			const built = await buildCaseOperationProgramWithRuntime({
				mutation: submitted,
				projection,
				device,
				blueprint: doc,
				identity: IDENTITY,
				opening: signedOpening,
				...(resumed && { viewerTimeZone: "America/Los_Angeles" }),
			});
			const forged = {
				...submitted,
				operationAnswers: {
					...submitted.operationAnswers,
					repeats: submitted.operationAnswers.repeats.map((scope) => ({
						...scope,
						iterations: scope.iterations.map((row) =>
							row.map((answer) =>
								answer.fieldUuid === value
									? { ...answer, value: "99" }
									: answer,
							),
						),
					})),
				},
			};
			await expect(
				buildCaseOperationProgramWithRuntime({
					mutation: forged,
					projection: validateCaptureSubmissionProjection(forged),
					device,
					blueprint: doc,
					identity: IDENTITY,
					opening: signedOpening,
				}),
			).rejects.toMatchObject({ name: "CaptureSubmissionRejectedError" });
			await store.applySubmission(
				submissionEnvelopeArgs(submitted, APP_ID, {
					...built,
					submissionReceipt: {
						...buildSubmissionReceiptIdentity({
							appId: APP_ID,
							identity: IDENTITY,
							mutation: submitted,
							projection,
						}),
						expectedAppMutationSeq: 0,
						blueprintDigest: audience.blueprintDigest,
					},
				}),
			);
			const created = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			});
			expect(
				created.map((row) => row.properties.row_when_added).sort(),
			).toEqual(retained.map(Number).sort());
		} finally {
			deviceClock?.mockRestore();
			if (resumed) {
				if (originalZone === undefined) delete process.env.TZ;
				else process.env.TZ = originalZone;
			}
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);
