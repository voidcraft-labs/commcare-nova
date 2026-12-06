/** Real Project membership, worker restore, authenticated opening/submit and
 * entry receipt. The request session is the only external identity supplied. */
import { readFileSync } from "node:fs";
import { v7 } from "uuid";
import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { restoredCaseValue } from "@/lib/case-store/restoredCaseValue";
import { evaluateCommit } from "@/lib/commcare/validator/gate";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { reclaimExpiredFormOpeningData } from "@/lib/db/formOpeningData";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	effectiveCaseTypes,
	type FormSelectionSource,
	NEW_APP_SETTINGS,
} from "@/lib/domain";
import { deriveAuthoredCaseId } from "@/lib/domain/caseOperationIdentity";
import { eq, literal, matchAll, tableLookup } from "@/lib/domain/expression";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { applyLookupAuthoringBatchInTransaction } from "@/lib/lookup/authoringBatch";
import { getLookupTable, updateLookupRow } from "@/lib/lookup/service";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";
import { independentChoicesBlueprint } from "@/proof/targeted/documents/independentFormChoices";
import { previewCaseChoiceOf } from "../../searchClaims";
import { loadCasesAction, submitFormAction } from "../caseDataBinding";
import { blueprintRevisionDigest } from "../caseDataBindingClient";
import { EngineController } from "../engineController";
import {
	authorizeSavedFormReceiptRun,
	readFormOpeningAction,
} from "../formOpeningAction";
import {
	formNeedsOpeningEvidence,
	restoreOpeningCases,
	restoreOpeningLookup,
} from "../formOpeningSnapshot";
import { previewAsPersona } from "../identity";
import { resolveAuthorizedPreviewContext } from "../previewAuthorization";
import { openingCarryScope, signFormOpening } from "../signedFormOpening";
import { caseDatabaseXPathInstance } from "../xpathInstances";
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
		fixture: "close-before-keyed-case-type-replacement",
		ageKey: false,
		existing: true,
	},
	{
		fixture: "repeat-rows-close-shared-case-key",
		ageKey: true,
		existing: true,
	},
	{
		fixture: "repeat-rows-close-shared-case-key",
		ageKey: true,
		existing: false,
	},
])(
	"runs signed keyed case closure from $fixture (existing=$existing)",
	async ({ fixture: sourceName, ageKey, existing }) => {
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
		const source = { ...imported.doc, appId: app };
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
		const create = edited.nextDoc.forms[form].caseOperations?.find(
			(operation) =>
				operation.action === "create" &&
				operation.target.kind === "new" &&
				operation.target.idFrom !== undefined,
		);
		if (create?.action !== "create")
			throw new Error("Missing the keyed create.");
		const key = deriveAuthoredCaseId(
			{
				appId: app,
				formUuid: form,
				operationUuid: create.uuid,
				caseType: create.caseType,
			},
			ageKey ? "7" : "New name",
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
				restoreOpeningCases(opened.projection.cases, saved.caseTypes),
				undefined,
				{
					appId: app,
					boundCases: [],
					openedEntryKey: opening.entry,
					menuSelections: {},
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				},
			);
			const answers = ageKey
				? [
						["/data/full_name", "Two rows"],
						["/data/age", "7"],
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
			const savedCase = {
				case_id: caseId,
				case_type: "visit",
				case_name: ageKey ? "Same member" : "New name",
				status: "closed",
				properties: ageKey
					? { closed_reason: "Reached the same case" }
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
			expect(observed.rows).toEqual([
				savedCase,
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

it("keeps HQ's case block order and the device's physical order over a repeated key", async () => {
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
	const source = { ...imported.doc, appId: app };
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
			restoreOpeningCases(opened.projection.cases, saved.caseTypes),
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
				afterSubmission: [opening.entry],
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
});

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
		const source = { ...imported.doc, appId: app };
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
			const restored = restoreOpeningCases(
				opened.projection.cases,
				saved.caseTypes,
			);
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
		const doc = { ...read.doc, appId: app };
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
				restoreOpeningCases(projection.cases, saved.caseTypes),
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
		const source = { ...imported.doc, appId: app };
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
		const restored = restoreOpeningCases(projection.cases, savedDoc.caseTypes);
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
	runMixedWriterForm,
);

async function runMixedWriterForm(storedType: string) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic mixed writer signed opening");
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/mixed-member-writes.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({
		...input,
		declaration: { runsOnlyOn: "web-apps", splitDatetime: false },
		claims: "counts",
	});
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const app = "signed-mixed-writer-opening";
	const doc = { ...reading.doc, appId: app };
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
	for (const [sample, update] of [
		["007", undefined],
		["007", "8"],
		["several", undefined],
	] as const) {
		await pool.query(
			"UPDATE cases SET properties=jsonb_set(properties, '{members}', to_jsonb($3::text)) WHERE app_id=$1 AND case_id=$2",
			[app, caseId, sample],
		);
		const entry = testUuid(`mixed-writer-entry-${sample}-${update}`);
		const opened = await readFormOpeningAction({ ...request, entry }, device);
		if (opened.kind !== "opening" || !opened.projection.complete)
			throw new Error(JSON.stringify(opened));
		const { projection, evidence } = opened;
		const rows = restoreOpeningCases(projection.cases, savedDoc.caseTypes);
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
			if (sample === "several") {
				expect(engine.entryStore.getState().refusal).toMatchObject({
					kind: "setvalue",
					details: {
						path: "/data/members",
						value: "several",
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
			expect(String(engine.store.getState()[members]?.value)).toBe("7");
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
						],
					},
				],
			},
		],
	});
	const doc = {
		...blueprint,
		personas: { [first.uuid]: first, [second.uuid]: second },
		personaOrder: [first.uuid, second.uuid],
	};
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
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
	await h.seedProjectMember(member.id, project, "viewer");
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
		const opened = await readFormOpeningAction(
			{ ...request, persona: persona.uuid },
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
					openedEntryKey: request.entry,
					heldEntryValues: opened.projection.resolvedEntries,
					openingLookup: restoreOpeningLookup(opened.projection.lookup),
				},
			);
			expect(controller.entryStore.getState()).toMatchObject({
				ready: true,
				fault: undefined,
				refusal: undefined,
			});
			expect(controller.store.getState()[question].choices).toEqual([
				expect.objectContaining({ value, label }),
			]);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
		if (persona.uuid === first.uuid)
			expect(
				await readFormOpeningAction(
					{
						...request,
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

async function openPracticeForm(
	count: number,
	configure?: (
		blueprint: ReturnType<typeof independentChoicesBlueprint>,
	) => void | Promise<void>,
	withOpeningValues = false,
	device = webAppsDevice(),
) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed opening secret");
	await h.seedProjectMember(member.id, project, "owner");
	const blueprint = independentChoicesBlueprint(
		"field-visits",
		withOpeningValues,
	);
	await configure?.(blueprint);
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

it("rejects an over-limit bound selection before reading the signed worker restore", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic signed selection secret");
	const app = "signed-bound-selection";
	const doc = buildDoc({
		appId: app,
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "Visits",
				caseType: "person",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Follow up",
						type: "followup",
						fields: [{ kind: "text", id: "note", label: "Note" }],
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
		       ($1,$2,'training-2','person','Second record','open',$3,'{}')`,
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
	} finally {
		readRestore.mockRestore();
	}
});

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
		       ($1,$2,'unrelated','person','Large unrelated record','open',$4,jsonb_build_object('payload',repeat('Ω',200000)))`,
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
				(
					await readFormOpeningAction(
						{ ...request, previous: opened.evidence, restore: true },
						device,
					)
				).kind,
			).toBe("opening");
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
it("rechecks a linked later choice against the earlier choice it is chosen under", async () => {
	const { request, device, doc, pool } = await openPracticeForm(
		3,
		(blueprint) => {
			const assigned = Object.values(blueprint.modules).find(
				(menu) => menu.name === "Assigned contacts",
			);
			if (!assigned?.caseListConfig) throw new Error("Missing contact list");
			delete assigned.caseListConfig.filter;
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
	if (first.kind !== "opening")
		throw new Error("Could not start contact selection");
	expect(first.next?.chosenCaseIds[request.module]).toBe("training-1");
	const choose = (caseId: string) =>
		readFormOpeningAction(
			{
				...launch,
				previous: first.evidence,
				choice: { selection: choices[1].uuid, caseId },
			},
			device,
		);
	expect((await choose("training-3")).kind).toBe("reopen");
	const approved = await choose("training-2");
	if (approved.kind !== "opening")
		throw new Error("Could not choose the contact under the first person");
	expect(approved.projection.choices).toEqual([
		{ selection: choices[0].uuid, caseId: "training-1" },
		{ selection: choices[1].uuid, caseId: "training-2" },
	]);
});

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
		const doc = buildDoc({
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
		const module = doc.moduleOrder[0];
		const [form, review] = doc.formOrder[module];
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
			afterSubmission: [entry],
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
		expect(carried.projection.cases.legacyTimeTagsKnown).toBe(true);
		const restored = restoreOpeningCases(
			carried.projection.cases,
			doc.caseTypes,
		);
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
		{ ...following, afterSubmission: [request.entry] },
		device,
	);
	const orderedReceipt = await readFormOpeningAction(
		{
			...following,
			receiptRange: { first: request.entry, last: request.entry },
		},
		device,
	);
	expect(orderedReceipt.kind).toBe("opening");
	if (orderedReceipt.kind === "opening")
		expect(orderedReceipt.projection.primaryCaseIds).toEqual(["training-2"]);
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
						afterSubmission: [request.entry],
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
					{ ...following, afterSubmission: [request.entry] },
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
			afterSubmission: [request.entry],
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
			afterSubmission: [request.entry],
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
		{ ...newChoice, afterSubmission: [request.entry] },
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
				{ ...following, afterSubmission: [request.entry, "never-submitted"] },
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
	const doc = buildDoc({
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
	const module = doc.moduleOrder[0];
	const [count, describe] = doc.formOrder[module];
	const numberForm = doc.forms[count];
	// The fixture planner normally preloads an existing case field when
	// adding its write. Both actual HQ questions start blank in this slice.
	for (const field of [doc.fields[number], doc.fields[text]]) {
		if ("default_value" in field) delete field.default_value;
	}
	const write = numberForm.caseOperations?.find(
		(operation) => operation.action === "own",
	)?.writes?.[0];
	if (!write) throw new Error("Expected the numeric own-case write");
	write.onlyIfChanged = true;
	expect(numberForm.openingAssignments ?? []).toEqual([]);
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
		const blueprint = { ...reading.doc, appId: app };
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
			const snapshot = restoreOpeningCases(
				opened.projection.cases,
				doc.caseTypes,
			);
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
	["case", "no", "with-secondary-menu"],
	["case", "yes", "with-secondary-menu"],
	["household", "no", "with-secondary-menu"],
	["household", "yes", "with-secondary-menu"],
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
		const source = { ...imported.doc, appId: app };
		expect(source.modules[module].caseListConfig?.additionalCaseTypes).toEqual(
			sourceType === "mixed-settings-hidden"
				? ["facility", "household"]
				: ["household"],
		);
		expect(
			Object.values(source.modules).some(
				(menu) => menu.caseType === "household",
			),
		).toBe(sourceType === "with-secondary-menu");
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
		VALUES ($1,$2,$3,$5,'Earlier name','open',$4,'{"prior_note":"Keep this"}')`,
			[app, project, caseId, member.id, selectedType],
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
		const restored = restoreOpeningCases(
			opened.projection.cases,
			doc.caseTypes,
		);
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
