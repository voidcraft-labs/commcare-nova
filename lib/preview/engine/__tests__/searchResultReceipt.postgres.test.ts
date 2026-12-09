import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap, withProjectContext } from "@/lib/case-store";
import { applyBlueprintChangeProposal } from "@/lib/db/__tests__/admittedWriterTestHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { setPreviewSearchSettings } from "@/lib/deployment/previewSearchSettings";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	type BlueprintDoc,
	calculatedColumn,
	proseText,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	concat,
	count,
	eq,
	gt,
	input,
	literal,
	prop,
	sessionContext,
	term,
} from "@/lib/domain/expression";
import { resolvePreviewSearchFacts } from "../../searchSettings";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import { XPathRuntime } from "../../xpath/workerClient";
import {
	keepStandingSearchAction,
	loadCaseDataAction,
	loadCasesAction,
	loadSearchResultsSnapshotAction,
	submitFormAction,
} from "../caseDataBinding";
import {
	blueprintRevisionDigest,
	caseRowDisplayValue,
	pickBlueprintDoc,
} from "../caseDataBindingClient";
import { EngineController } from "../engineController";
import { readFormOpeningAction } from "../formOpeningAction";
import { restoreOpeningCases } from "../formOpeningSnapshot";
import { previewSessionValues } from "../identity";
import { resolveAuthorizedPreviewContext } from "../previewAuthorization";
import {
	keepSearchResultDetail,
	readKeptSearchResultDetail,
	SearchDetailFrameTooLarge,
} from "../searchResultReceipt";
import {
	readSubmissionSearchFrames,
	SEARCH_CASE_NOT_IN_RESULTS,
	SEARCH_FRAME_UNAVAILABLE,
	SEARCH_NOW_FINDS_CASES,
} from "../submissionSearchFrames";
import { packSubmissionWorkerHistory } from "../workerHistoryTransport";
import { secondaryXPathInstances } from "../xpathInstances";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const ACTOR = "search-response-worker";
const PROJECT = "search-response-project";
const APP = "search-response-app";
const LOCAL = { kind: "local" } as const;
const auth = vi.hoisted(() => ({ sessionId: "search-response-first-session" }));
vi.mock("@/lib/auth-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: ACTOR, name: "Amara", email: "amara@dimagi.com" },
		session: { id: auth.sessionId },
	}),
}));
vi.mock("../caseDataBindingTelemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../caseDataBindingTelemetry")>()),
	reportUnexpectedActionError: (_action: string, error: unknown) => {
		throw error;
	},
}));
const h = setupAppStateTestDb("preview_search_response_", {
	authSchema: "migrated",
	poolMax: 4,
});

it.each(["literal", "property"] as const)(
	"checks a Search requirement comparing a %s against the authorized worker restore",
	async (match) => {
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		const required = gt(
			count({
				kind: "cases",
				source: "casedb",
				where: [
					eq(
						{ kind: "case-row-type" },
						{ kind: "case-type", caseType: "patient" },
					),
					eq(
						prop("patient", "standing"),
						match === "literal"
							? literal("active")
							: prop("patient", "village"),
					),
				],
			}),
			literal(0),
		);
		const doc = buildDoc({
			appId: APP,
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "standing", label: "Standing", data_type: "text" },
						{ name: "village", label: "Village", data_type: "text" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListMenuItem: {},
					caseSearchConfig: {},
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							simpleSearchInputDef(
								testUuid("required-worker-restore-name"),
								"patient_name",
								"Patient name",
								"text",
								"case_name",
								{
									required: { when: required, message: "Give a patient name." },
								},
							),
						],
					},
				},
			],
		});
		await h.seedAppWithBlueprint(doc, {
			id: APP,
			owner: ACTOR,
			projectId: PROJECT,
		});
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.applySchemaChange({
			appId: APP,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const saved = await setPreviewSearchSettings(
			{ appId: APP, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{
				maximum: 500,
				propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
			},
		);
		if (saved.kind !== "saved")
			throw new Error(`Search settings refused: ${saved.kind}`);
		const revision = resolvePreviewSearchFacts(saved.catalog, LOCAL).revision;
		const moduleUuid = doc.moduleOrder[0];
		const search = (
			device = webAppsDevice(),
			inputValues: Record<string, string> = {},
		) =>
			loadCasesAction({
				appId: APP,
				caseType: "patient",
				moduleUuid,
				blueprint: toRscSerializableDoc(doc),
				caseListConfig: doc.modules[moduleUuid].caseListConfig,
				search: true,
				searchSubmission: crypto.randomUUID(),
				device: { ...device, searchConfiguration: { target: LOCAL, revision } },
				inputValues,
				page: { offset: 0, limit: 10 },
			});
		const insert = async (
			caseStore: typeof store,
			id: string,
			standing = "active",
		) =>
			caseStore.insert({
				appId: APP,
				row: {
					case_id: id,
					case_type: "patient",
					case_name: id,
					properties: { standing, village: "active" },
				},
			});
		const other = await withProjectContext(PROJECT, ACTOR, "other-case-owner");
		await insert(other, "outside-the-restore");
		await insert(store, "inactive", "inactive");
		expect(await search()).toMatchObject({ kind: "rows" });
		await insert(store, "Amina");
		expect(await search()).toMatchObject({
			kind: "invalid-search",
			repair: "inputs",
			message: "Give a patient name.",
		});
		expect(
			await search(webAppsDevice(), { patient_name: "Amina" }),
		).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "Amina" }],
		});
		expect(await search(androidDevice())).toMatchObject({ kind: "rows" });
	},
);

it("opens a form on the same search response that supplied Results", async () => {
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	const registration = testUuid("search-response-register");
	const namePrompt = testUuid("search-response-name");
	const secondSession = "search-response-second-session";
	for (const session of [auth.sessionId, secondSession]) {
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
			VALUES (${session}, ${session}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
	}
	const doc = buildDoc({
		appId: APP,
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "recorded_weight", label: "Weight", data_type: "decimal" },
					{ name: "recorded_count", label: "Count", data_type: "int" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListMenuItem: {},
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						simpleSearchInputDef(
							namePrompt,
							"name",
							"Name",
							"text",
							"case_name",
							{ default: concat(term(sessionContext("window_width"))) },
						),
					],
				},
				caseListRegistrationForm: { formUuid: registration },
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							f({ id: "note", kind: "text" }),
							f({
								id: "search_name",
								kind: "hidden",
								calculate: term(input(namePrompt)),
							}),
						],
					},
					{
						uuid: registration,
						name: "Register",
						type: "registration",
						fields: [
							f({
								id: "name",
								kind: "text",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							f({
								id: "search_name",
								kind: "hidden",
								calculate: term(input(namePrompt)),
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
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId: APP,
		caseType: "patient",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	const saved = await setPreviewSearchSettings(
		{ appId: APP, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (saved.kind !== "saved")
		throw new Error(`Search settings refused: ${saved.kind}`);
	const revision = resolvePreviewSearchFacts(saved.catalog, LOCAL).revision;
	const moduleUuid = doc.moduleOrder[0];
	const { caseListConfig: config } = doc.modules[moduleUuid];
	const request = {
		appId: APP,
		caseType: "patient",
		moduleUuid,
		blueprint: toRscSerializableDoc(doc),
		caseListConfig: config,
		searchSubmission: crypto.randomUUID(),
		device: {
			...webAppsDevice(),
			searchConfiguration: { target: LOCAL, revision },
		},
		inputValues: { name: "Old name" },
	};
	await store.insert({
		appId: APP,
		row: {
			case_id: "served",
			case_type: "patient",
			case_name: "Old name",
			properties: { recorded_weight: 7, recorded_count: 7 },
		},
	});
	const results = await loadCasesAction({
		...request,
		search: true,
		page: { offset: 0, limit: 10 },
	});
	expect(results).toMatchObject({
		kind: "rows",
		rows: [{ case_id: "served", case_name: "Old name" }],
	});
	if (results.kind !== "rows" || results.resultReceipt === undefined)
		throw new Error("Search did not issue a response receipt.");
	expect({
		row: results.rows[0],
		kept: await loadSearchResultsSnapshotAction({
			...request,
			formUuid: Object.values(doc.forms)[0].uuid,
			resultReceipt: results.resultReceipt,
		}),
	}).toMatchObject({
		row: { decimalProperties: ["recorded_weight"] },
		kept: {
			kind: "data",
			snapshot: {
				propertyTypes: {
					patient: { recorded_weight: "decimal", recorded_count: "int" },
				},
			},
		},
	});

	expect(
		caseRowDisplayValue(results.rows[0], "recorded_weight", "results"),
	).toBe("7.0");
	expect(
		caseRowDisplayValue(results.rows[0], "recorded_count", "results"),
	).toBe("7");
	const otherSearchKey = crypto.randomUUID();
	const other = await loadCasesAction({
		...request,
		inputValues: {},
		search: true,
		searchSubmission: otherSearchKey,
		page: { offset: 0, limit: 10 },
	});
	if (other.kind !== "rows" || other.resultReceipt === undefined)
		throw new Error("Expected another authorized Search for the same record.");
	const calculationSearches = [
		{
			menu: moduleUuid,
			submission: request.searchSubmission,
			resultReceipt: results.resultReceipt,
		},
	];
	const audience = {
		app: APP,
		module: moduleUuid,
		form: Object.values(doc.forms)[0].uuid,
		run: crypto.randomUUID(),
		entry: crypto.randomUUID(),
		blueprintDigest: await blueprintRevisionDigest(doc),
	};
	vi.stubEnv("BETTER_AUTH_SECRET", "isolated search opening proof");
	try {
		const opened = await readFormOpeningAction(
			{ ...audience, bound: ["served"], calculationSearches },
			request.device,
		);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		expect(opened.projection.calculationSearches).toEqual(calculationSearches);
		const resume = {
			...audience,
			previous: opened.evidence,
			restore: true as const,
		};
		expect(await readFormOpeningAction(resume, request.device)).toMatchObject({
			kind: "opening",
			projection: { calculationSearches },
		});
		expect(
			await readFormOpeningAction(
				{
					...resume,
					calculationSearches: [
						{
							menu: moduleUuid,
							submission: otherSearchKey,
							resultReceipt: other.resultReceipt,
						},
					],
				},
				request.device,
			),
		).toMatchObject({ kind: "reopen" });
		const directRequest = {
			...audience,
			entry: crypto.randomUUID(),
			bound: ["served"],
		};
		const direct = await readFormOpeningAction(
			{ ...directRequest, navigationWidth: 1179 },
			request.device,
		);
		if (direct.kind !== "opening") throw new Error(JSON.stringify(direct));
		expect(direct.projection.startingSearchAnswers).toEqual([["name", "1179"]]);
		expect(
			await readFormOpeningAction(
				{
					...audience,
					entry: directRequest.entry,
					previous: direct.evidence,
					restore: true,
					navigationWidth: 876,
				},
				request.device,
			),
		).toMatchObject({
			kind: "opening",
			projection: { startingSearchAnswers: [["name", "1179"]] },
		});
		const replayed = await loadSearchResultsSnapshotAction({
			...request,
			searchSubmission: undefined,
			inputValues: { name: "Never registered" },
			replayedSearch: calculationSearches[0],
			replayedSelection: ["served"],
			formUuid: audience.form,
		});
		if (replayed.kind !== "data" || !replayed.keptFrame)
			throw new Error(JSON.stringify(replayed));
		expect(replayed.snapshot).toMatchObject({
			totalMatches: 0,
			rows: [],
			confirmedSelectionIds: ["served"],
			formSearchAnswers: [["name", "Never registered"]],
		});
		expect(
			await readFormOpeningAction(
				{
					...audience,
					entry: crypto.randomUUID(),
					bound: ["served"],
					calculationSearches: [replayed.keptFrame],
				},
				request.device,
			),
		).toMatchObject({
			kind: "opening",
			projection: {
				complete: true,
				primaryCaseIds: ["served"],
				calculationSearches: [replayed.keptFrame],
			},
		});
		/* A rerun stands only on its own menu's kept response in this
		 * session, on Web Apps, and never beside a keyed or claimed read. */
		const replay = {
			...request,
			searchSubmission: undefined,
			inputValues: { name: "Never registered" },
			formUuid: audience.form,
		};
		const rerunRefused = {
			kind: "invalid-search",
			message:
				"The search that supplied this form changed. You can run Search again to open it.",
		};
		const chosen = { replayedSelection: ["served"] };
		for (const forged of [
			{
				...chosen,
				replayedSearch: { ...calculationSearches[0], menu: registration },
			},
			{
				...chosen,
				replayedSearch: { ...calculationSearches[0], resultReceipt: "forged" },
			},
			{ ...chosen, replayedSearch: { menu: moduleUuid } },
			{
				...chosen,
				replayedSearch: calculationSearches[0],
				startingSearch: { menu: moduleUuid },
			},
			{
				...chosen,
				replayedSearch: calculationSearches[0],
				searchSubmission: request.searchSubmission,
			},
			{
				...chosen,
				replayedSearch: calculationSearches[0],
				caseIds: ["served"],
			},
			{ startingSearch: { menu: registration } },
			{ startingSearch: { menu: "not a menu" } },
			{ startingSearch: { menu: moduleUuid }, ...chosen },
		])
			expect(
				await loadSearchResultsSnapshotAction({
					...replay,
					...(forged as unknown as Partial<
						Parameters<typeof loadSearchResultsSnapshotAction>[0]
					>),
				}),
			).toEqual(rerunRefused);
		// This app runs only in Web Apps, so an Android device's rerun stops
		// before any kept response is read.
		expect(
			await loadSearchResultsSnapshotAction({
				...replay,
				...chosen,
				replayedSearch: calculationSearches[0],
				device: {
					...androidDevice(),
					searchConfiguration: request.device.searchConfiguration,
				},
			}),
		).toMatchObject({ kind: "platform-unavailable" });
		expect(
			await loadSearchResultsSnapshotAction({
				...replay,
				...chosen,
				replayedSearch: {
					...calculationSearches[0],
					submission: otherSearchKey,
				},
			}),
		).toEqual(rerunRefused);
		auth.sessionId = secondSession;
		try {
			expect(
				await loadSearchResultsSnapshotAction({
					...replay,
					...chosen,
					replayedSearch: calculationSearches[0],
				}),
			).toEqual(rerunRefused);
		} finally {
			auth.sessionId = "search-response-first-session";
		}

		/* After a registration's return, Web Apps runs the search again from
		 * its starting values and looks the chosen case up in what it finds.
		 * A rerun named for the starting values but answered otherwise opens
		 * nothing ("opens a form past a registration's return only on the
		 * Search from its starting values" holds the honest rerun). */
		const fromStart = await loadSearchResultsSnapshotAction({
			...replay,
			inputValues: { name: "Old name" },
			startingSearch: { menu: moduleUuid },
		});
		if (fromStart.kind !== "data" || !fromStart.keptFrame)
			throw new Error(JSON.stringify(fromStart));
		expect(fromStart.snapshot).toMatchObject({
			totalMatches: 1,
			primaryIds: ["served"],
			formSearchAnswers: [["name", "Old name"]],
			fromStart: true,
		});
		expect(fromStart.snapshot.confirmedSelectionIds).toBeUndefined();
		expect(
			await readFormOpeningAction(
				{
					...audience,
					entry: crypto.randomUUID(),
					navigationWidth: 1179,
					bound: ["served"],
					calculationSearches: [fromStart.keptFrame],
				},
				request.device,
			),
		).toMatchObject({ kind: "reopen" });
		const missing = await loadSearchResultsSnapshotAction({
			...replay,
			inputValues: { name: "1179" },
			startingSearch: { menu: moduleUuid },
		});
		if (missing.kind !== "data" || !missing.keptFrame)
			throw new Error(JSON.stringify(missing));
		expect(missing.snapshot).toMatchObject({ totalMatches: 0, rows: [] });
		expect(
			await readFormOpeningAction(
				{
					...audience,
					entry: crypto.randomUUID(),
					navigationWidth: 1179,
					bound: ["served"],
					calculationSearches: [missing.keptFrame],
				},
				request.device,
			),
		).toMatchObject({ kind: "search-unavailable", menu: moduleUuid });
		expect(
			await readFormOpeningAction(
				{
					...audience,
					form: registration,
					entry: crypto.randomUUID(),
					calculationSearches: [replayed.keptFrame],
				},
				request.device,
			),
		).toMatchObject({ kind: "search-unavailable", menu: moduleUuid });
		const registrationOpening = {
			...audience,
			form: registration,
			entry: crypto.randomUUID(),
		};
		expect(
			await readFormOpeningAction(
				{
					...registrationOpening,
					calculationSearches,
				},
				request.device,
			),
		).toMatchObject({ kind: "search-unavailable", menu: moduleUuid });
		const emptySubmission = crypto.randomUUID();
		const empty = await loadCasesAction({
			...request,
			inputValues: { name: "Never registered" },
			search: true,
			searchSubmission: emptySubmission,
			page: { offset: 0, limit: 10 },
		});
		if (empty.kind !== "empty" || !empty.resultReceipt)
			throw new Error("The empty Search did not return a receipt.");
		expect(empty.searchMatchCount).toBe(0);
		const emptyFrames = [
			{
				menu: moduleUuid,
				submission: emptySubmission,
				resultReceipt: empty.resultReceipt,
			},
		];
		expect(
			await readFormOpeningAction(
				{
					...registrationOpening,
					calculationSearches: emptyFrames,
				},
				request.device,
			),
		).toMatchObject({
			kind: "opening",
			projection: { complete: true, calculationSearches: emptyFrames },
		});
	} finally {
		vi.unstubAllEnvs();
	}
	await store.update({
		appId: APP,
		caseId: "served",
		patch: { status: "closed", case_name: "New name" },
	});
	await store.insert({
		appId: APP,
		row: {
			case_id: "replacement",
			case_type: "patient",
			case_name: "Replacement",
			properties: {},
		},
	});
	const form = {
		...request,
		formUuid: Object.values(doc.forms)[0].uuid,
		resultReceipt: results.resultReceipt,
	};
	expect(await loadSearchResultsSnapshotAction(form)).toMatchObject({
		kind: "data",
		snapshot: {
			totalMatches: 1,
			rows: [{ case_id: "served", case_name: "Old name", status: "open" }],
		},
	});
	const exactFrames = {
		doc,
		appId: APP,
		formUuid: form.formUuid,
		moduleUuid,
		device: request.device,
		references: [
			{
				menu: moduleUuid,
				submission: request.searchSubmission,
				resultReceipt: results.resultReceipt,
			},
		],
	};
	expect(await readSubmissionSearchFrames(exactFrames)).toMatchObject([
		{ menu: moduleUuid, answers: [["name", "Old name"]] },
	]);
	await expect(
		readSubmissionSearchFrames({
			...exactFrames,
			references: [
				{ ...exactFrames.references[0], submission: crypto.randomUUID() },
			],
		}),
	).rejects.toThrow(
		"The Search that supplied this form is no longer available",
	);
	const fresh = await loadCasesAction({
		...request,
		inputValues: {},
		search: true,
		searchSubmission: crypto.randomUUID(),
		page: { offset: 0, limit: 10 },
	});
	expect(fresh).toMatchObject({
		kind: "rows",
		searchMatchCount: 1,
		rows: [{ case_id: "replacement" }],
	});
	expect(
		await loadSearchResultsSnapshotAction({
			...form,
			searchSubmission: crypto.randomUUID(),
		}),
	).toMatchObject({ kind: "invalid-search" });
	const opening = await loadSearchResultsSnapshotAction(form);
	if (opening.kind !== "data")
		throw new Error("The original results were lost.");
	expect(opening.snapshot.propertyTypes?.patient).toMatchObject({
		recorded_weight: "decimal",
		recorded_count: "int",
	});
	const instances = secondaryXPathInstances({
		session: previewSessionValues(null, webAppsDevice()),
		lookupData: null,
		caseDatabase: null,
		caseTypes: [
			{
				name: "patient",
				properties: [
					{
						name: "recorded_weight",
						label: proseText("Weight"),
						data_type: "int",
					},
					{
						name: "recorded_count",
						label: proseText("Count"),
						data_type: "decimal",
					},
				],
			},
		],
		searchResults: opening.snapshot,
	});
	const row = instances
		.get("results:inline")
		?.root()
		.children("results")[0]
		?.children("case")[0];
	expect(row?.children("recorded_weight")[0]?.value()).toBe("7.0");
	expect(row?.children("recorded_count")[0]?.value()).toBe("7");
	const resolveDetailContext = async () => {
		const context = await resolveAuthorizedPreviewContext({
			appId: APP,
			required: "view",
			loadBlueprint: true,
			device: request.device,
		});
		if (context.kind !== "ready")
			throw new Error("The fixture worker did not open.");
		return context;
	};
	const context = await resolveDetailContext();
	const resultScope = {
		appId: APP,
		moduleUuid,
		caseType: "patient",
		submission: request.searchSubmission,
		previewRun: crypto.randomUUID(),
	};
	const prompt = testUuid("search-response-name");
	const unanswered = testUuid("search-response-unanswered");
	const frame = {
		visibleCaseIds: ["served"],
		answers: [
			{ inputUuid: prompt, answer: "original typed text" },
			{ inputUuid: unanswered, answer: null },
		],
	};
	const detailReceipt = await keepSearchResultDetail(
		resultScope,
		context,
		frame,
	);
	const countReceipts = async () =>
		(
			await sql<{
				count: number;
			}>`SELECT COUNT(*)::int AS count FROM form_opening_data
			WHERE session_id = ${auth.sessionId}`.execute(h.db())
		).rows[0].count;
	const beforeOverflow = await countReceipts();
	await expect(
		keepSearchResultDetail(resultScope, context, {
			visibleCaseIds: ["served"],
			answers: [{ inputUuid: prompt, answer: "🟦".repeat(80_000) }],
		}),
	).rejects.toBeInstanceOf(SearchDetailFrameTooLarge);
	expect(await countReceipts()).toBe(beforeOverflow);

	frame.answers[0].answer = "later draft";
	frame.visibleCaseIds.push("filtered-by-device");
	expect(
		await readKeptSearchResultDetail(
			resultScope,
			context,
			detailReceipt,
			"served",
			prompt,
		),
	).toEqual({ answer: "original typed text" });
	expect(
		await readKeptSearchResultDetail(
			resultScope,
			context,
			detailReceipt,
			"served",
			unanswered,
		),
	).toEqual({ answer: null });
	expect(
		await readKeptSearchResultDetail(
			resultScope,
			context,
			detailReceipt,
			"replacement",
			prompt,
		),
	).toBeUndefined();
	expect(
		await readKeptSearchResultDetail(
			resultScope,
			context,
			detailReceipt,
			"served",
			testUuid("other-prompt"),
		),
	).toBeUndefined();
	expect(
		await readKeptSearchResultDetail(
			resultScope,
			context,
			results.resultReceipt,
			"served",
			prompt,
		),
	).toBeUndefined();
	expect(
		await readKeptSearchResultDetail(
			{ ...resultScope, submission: crypto.randomUUID() },
			context,
			detailReceipt,
			"served",
			prompt,
		),
	).toBeUndefined();
	expect(
		await loadSearchResultsSnapshotAction({
			...form,
			resultReceipt: detailReceipt,
		}),
	).toMatchObject({ kind: "invalid-search" });

	expect(
		await readKeptSearchResultDetail(
			resultScope,
			context,
			detailReceipt,
			"filtered-by-device",
			prompt,
		),
	).toBeUndefined();

	const firstSession = auth.sessionId;
	try {
		auth.sessionId = secondSession;
		expect(
			await readKeptSearchResultDetail(
				resultScope,
				await resolveDetailContext(),
				detailReceipt,
				"served",
				prompt,
			),
		).toBeUndefined();
		expect(await loadSearchResultsSnapshotAction(form)).toMatchObject({
			kind: "invalid-search",
		});
	} finally {
		auth.sessionId = firstSession;
	}
	await sql`UPDATE auth_session SET "expiresAt" = now() - interval '1 second'
		WHERE id = ${firstSession}`.execute(h.db());
	expect(
		await readKeptSearchResultDetail(
			resultScope,
			context,
			detailReceipt,
			"served",
			prompt,
		),
	).toBeUndefined();
	await sql`UPDATE auth_session SET "expiresAt" = now() + interval '1 hour'
		WHERE id = ${firstSession}`.execute(h.db());

	expect(
		await setPreviewSearchSettings(
			{ appId: APP, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"1",
			{ maximum: 1500 },
		),
	).toMatchObject({ kind: "saved" });
	expect(await loadSearchResultsSnapshotAction(form)).toMatchObject({
		kind: "invalid-search",
		reason: { kind: "search-settings-changed" },
	});
});

const detailVariants = [
	"submitted answer",
	"submitted hidden Text value",
	"submitted date",
	"submitted date range",
	"fixed text",
	"a Results-only answer",
] as const;
it.each(detailVariants)(
	"restores standalone Details with %s",
	testStandaloneDetails,
);

async function testStandaloneDetails(branch: (typeof detailVariants)[number]) {
	const fixed = branch === "fixed text";
	const hidden = branch === "submitted hidden Text value";
	const range = branch === "submitted date range";
	const date = range || branch === "submitted date";
	const inputName = date ? "dob" : "name";
	const birthday = "2025-03-09";
	const submitted = range
		? "__range__2025-03-01__2025-03-31"
		: date
			? birthday
			: "Asha";
	const answers: Record<string, string> = range
		? { "dob:from": "2025-03-01", "dob:to": "2025-03-31" }
		: { [inputName]: submitted };
	const onList = branch === "a Results-only answer";
	const actor = ACTOR;
	const appId = "search-detail-restored-app";
	const sessionId = "search-detail-restored-session";
	auth.sessionId = sessionId;
	await h.seedProjectMember(actor, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${sessionId}, ${sessionId}, ${actor}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const inputUuid = testUuid("standalone-detail-name");
	const columnUuid = testUuid("standalone-detail-column");
	const column = {
		...calculatedColumn(
			columnUuid,
			"Entered name",
			term(literal(onList ? "" : "local row")),
			onList
				? { visibleInDetail: false }
				: { notOnList: true, visibleInList: false },
		),
		searchResultDetail: fixed
			? { text: "entered=[]" }
			: onList
				? { inputUuid, prefix: "", suffix: "", onList: true as const }
				: { inputUuid, prefix: "entered=[", suffix: "]" },
	};
	const ordinaryList = caseListConfig([{ field: "case_name", header: "Name" }]);
	const fixture = buildDoc({
		appId,
		caseTypes: [
			{
				name: "patient",
				properties: date
					? [{ name: "dob", label: proseText("Born on"), data_type: "date" }]
					: [],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				...(onList ? {} : { caseListMenuItem: {} }),
				caseSearchConfig: {},
				caseListConfig: {
					columns: [...ordinaryList.columns, column],
					listColumnOrder: [...ordinaryList.listColumnOrder, columnUuid],
					detailColumnOrder: [columnUuid, ...ordinaryList.detailColumnOrder],
					searchInputs: [
						{
							...simpleSearchInputDef(
								inputUuid,
								inputName,
								date ? "Born on" : "Name",
								range ? "date-range" : date ? "date" : "text",
								date ? "dob" : "case_name",
							),
							...(hidden && {
								hidden: true as const,
								matching: "project-space" as const,
								default: term(literal("Asha")),
							}),
						},
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const doc = {
		...fixture,
		appSettings: { ...fixture.appSettings, runsOnlyOn: "web-apps" as const },
		localization: {
			sourceLanguage: "eng" as const,
			defaultLanguage: "eng" as const,
			languageOrder: ["eng", "spa"] as ("eng" | "spa")[],
			wireCodes: { eng: "en", spa: "es" },
			translations: { spa: {} },
		},
	};
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: actor,
		projectId: PROJECT,
	});
	const store = await withProjectContext(PROJECT, actor, actor);
	await store.applySchemaChange({
		appId,
		caseType: "patient",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	for (const caseId of ["one", "two"]) {
		await store.insert({
			appId,
			row: {
				case_id: caseId,
				case_type: "patient",
				case_name: "Asha",
				properties: date ? { dob: birthday } : {},
			},
		});
	}
	const saved = await setPreviewSearchSettings(
		{ appId, projectId: PROJECT },
		actor,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (saved.kind !== "saved")
		throw new Error("Search settings were not saved.");
	const revision = resolvePreviewSearchFacts(saved.catalog, LOCAL).revision;
	const moduleUuid = doc.moduleOrder[0];
	const config = doc.modules[moduleUuid].caseListConfig;
	const device = {
		...webAppsDevice(),
		searchConfiguration: { target: LOCAL, revision },
	};
	const request = {
		appId,
		caseType: "patient",
		moduleUuid,
		blueprint: toRscSerializableDoc(doc),
		caseListConfig: config,
		device,
		search: true,
		page: { offset: 0, limit: 1 },
	};
	if (onList) {
		for (const [inputValues, expected] of [
			[{ name: "Asha" }, "Asha"],
			[{}, ""],
		] as const) {
			expect(
				await loadCasesAction({
					...request,
					searchSubmission: crypto.randomUUID(),
					inputValues,
				}),
			).toMatchObject({
				kind: "rows",
				searchMatchCount: 2,
				rows: [{ calculated: { [columnUuid]: expected } }],
			});
		}
		return;
	}

	const run = async (inputValues: Record<string, string>) => {
		const submission = crypto.randomUUID();
		const previewRun = crypto.randomUUID();
		const runScope = { previewRun };
		const results = await loadCasesAction({
			...request,
			...runScope,
			searchSubmission: submission,
			inputValues,
		});
		expect(results).toMatchObject({ kind: "rows", searchMatchCount: 2 });
		if (results.kind !== "rows" || !results.resultReceipt || !results.rows[0])
			throw new Error("The Results page did not offer a signed case.");
		expect(results.rows[0].calculated[columnUuid]).toBe("local row");
		return {
			chosen: results.rows[0].case_id,
			opening: { ...runScope, submission, receipt: results.resultReceipt },
		};
	};
	const answered = await run(answers);
	const unanswered = await run({});
	const reopen = (
		caseId: string,
		opening?: typeof answered.opening,
		options: { includeHeld?: boolean; wireLanguage?: string } = {},
	) =>
		loadCaseDataAction(
			appId,
			"patient",
			caseId,
			0,
			config,
			undefined,
			undefined,
			options.includeHeld,
			undefined,
			true,
			undefined,
			request.blueprint,
			moduleUuid,
			false,
			null,
			{ ...device, appLanguage: options.wireLanguage ?? device.appLanguage },
			{ [inputName]: date ? "2024-11-03" : "edited draft" },
			undefined,
			undefined,
			opening,
		);
	expect(await reopen(answered.chosen, answered.opening)).toMatchObject({
		kind: "row",
		row: {
			calculated: {
				[columnUuid]: fixed ? "entered=[]" : `entered=[${submitted}]`,
			},
		},
	});

	expect(
		await reopen(answered.chosen, answered.opening, { wireLanguage: "es" }),
	).toMatchObject({
		kind: "row",
		row: {
			calculated: {
				[columnUuid]: fixed ? "entered=[]" : `entered=[${submitted}]`,
			},
		},
	});
	expect(await reopen(unanswered.chosen, unanswered.opening)).toMatchObject({
		kind: "row",
		row: { calculated: { [columnUuid]: "entered=[]" } },
	});
	expect(
		await reopen(answered.chosen, {
			...answered.opening,
			previewRun: unanswered.opening.previewRun,
		}),
	).toMatchObject({ kind: "error" });
	expect(await reopen(answered.chosen)).toMatchObject({
		kind: "row",
		row: { calculated: { [columnUuid]: "local row" } },
	});
	expect(
		await reopen(answered.chosen === "one" ? "two" : "one", answered.opening),
	).toMatchObject({
		kind: "error",
	});
	expect(
		await reopen(answered.chosen, {
			...answered.opening,
			submission: unanswered.opening.submission,
		}),
	).toMatchObject({
		kind: "error",
	});
	const countReceipts = async () =>
		(
			await sql<{
				count: number;
			}>`SELECT COUNT(*)::int AS count FROM form_opening_data
			WHERE session_id = ${sessionId}`.execute(h.db())
		).rows[0].count;
	const beforeEmpty = await countReceipts();
	expect(
		await loadCasesAction({
			...request,
			previewRun: answered.opening.previewRun,
			searchSubmission: crypto.randomUUID(),
			inputValues: {
				[inputName]: { value: "crafted non-text" },
			} as unknown as Record<string, string>,
		}),
	).toMatchObject({ kind: "invalid-search", repair: "inputs" });
	expect(await countReceipts()).toBe(beforeEmpty);

	const empty = await loadCasesAction({
		...request,
		previewRun: answered.opening.previewRun,
		searchSubmission: crypto.randomUUID(),
		inputValues: range
			? { "dob:from": "2024-11-01", "dob:to": "2024-11-30" }
			: { [inputName]: date ? "2024-11-03" : "Nobody on this page" },
	});
	expect(empty).toMatchObject({ kind: "empty" });
	expect(empty).not.toHaveProperty("resultReceipt");
	expect(await countReceipts()).toBe(beforeEmpty);

	await sql`INSERT INTO parked_case_values
		(app_id, case_id, case_type, property, original_value, reason)
		VALUES (${appId}, ${answered.chosen}, 'patient', 'old_value', '"held"'::jsonb, 'fixture hold')`.execute(
		h.db(),
	);
	expect(
		await reopen(answered.chosen, undefined, { includeHeld: true }),
	).toMatchObject({ kind: "row" });
	expect(
		await reopen(answered.chosen, answered.opening, { includeHeld: true }),
	).toEqual({ kind: "missing" });
}

it.each(["single", "several"] as const)(
	"confirms only the %s case choice the worker made when history runs the search again past its list",
	async (selection) => {
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
			VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		const namePrompt = testUuid("replayed-choice-name");
		const doc = buildDoc({
			appId: APP,
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListMenuItem: {},
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						...(selection === "several" && {
							selection: { kind: "multiple" as const, maximum: 4 },
						}),
						searchInputs: [
							simpleSearchInputDef(
								namePrompt,
								"name",
								"Name",
								"text",
								"case_name",
							),
						],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({ id: "note", kind: "text" }),
								f({
									id: "search_name",
									kind: "hidden",
									calculate: term(input(namePrompt)),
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
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.applySchemaChange({
			appId: APP,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const saved = await setPreviewSearchSettings(
			{ appId: APP, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{
				maximum: 500,
				propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
			},
		);
		if (saved.kind !== "saved")
			throw new Error(`Search settings refused: ${saved.kind}`);
		const revision = resolvePreviewSearchFacts(saved.catalog, LOCAL).revision;
		for (const [caseId, name] of [
			["chosen", "Amina"],
			["second", "Amina"],
			["third", "Amina"],
			["outside", "Berta"],
		])
			await store.insert({
				appId: APP,
				row: {
					case_id: caseId,
					case_type: "patient",
					case_name: name,
					properties: {},
				},
			});
		const moduleUuid = doc.moduleOrder[0];
		const formUuid = doc.formOrder[moduleUuid][0];
		const request = {
			appId: APP,
			caseType: "patient",
			moduleUuid,
			blueprint: toRscSerializableDoc(doc),
			caseListConfig: doc.modules[moduleUuid].caseListConfig,
			device: {
				...webAppsDevice(),
				searchConfiguration: { target: LOCAL, revision },
			},
		};
		const submission = crypto.randomUUID();
		const served = await loadCasesAction({
			...request,
			search: true,
			searchSubmission: submission,
			inputValues: { name: "Amina" },
			page: { offset: 0, limit: 10 },
		});
		if (served.kind !== "rows" || served.resultReceipt === undefined)
			throw new Error(JSON.stringify(served));
		expect(served.rows.map((row) => row.case_id).toSorted()).toEqual([
			"chosen",
			"second",
			"third",
		]);
		const original = {
			menu: moduleUuid,
			submission,
			resultReceipt: served.resultReceipt,
		};
		/* The worker chose on the list Amina's search served, then history
		 * gave the search back with Berta's answer past that list. */
		const chosen = selection === "single" ? ["chosen"] : ["chosen", "second"];
		// Another case the same list served, standing in for the choice.
		const substitute =
			selection === "single" ? ["second"] : ["chosen", "third"];
		// Part of a several-case choice.
		const reshaped = ["chosen"];
		const replay = (
			replayedSearch: typeof original,
			replayedSelection?: readonly string[],
		) =>
			loadSearchResultsSnapshotAction({
				...request,
				formUuid,
				inputValues: { name: "Berta" },
				replayedSearch,
				...(replayedSelection && { replayedSelection }),
			});
		const rerunRefused = {
			kind: "invalid-search",
			message:
				"The search that supplied this form changed. You can run Search again to open it.",
		};
		for (const forged of [
			undefined,
			[],
			["outside"],
			["chosen", "outside"],
			["chosen", "chosen"],
		])
			expect(await replay(original, forged)).toEqual(rerunRefused);
		const replayed = await replay(original, chosen);
		if (replayed.kind !== "data" || !replayed.keptFrame)
			throw new Error(JSON.stringify(replayed));
		expect(replayed.snapshot).toMatchObject({
			totalMatches: 1,
			primaryIds: ["outside"],
			confirmedSelectionIds: chosen,
			formSearchAnswers: [["name", "Berta"]],
		});
		const audience = {
			app: APP,
			module: moduleUuid,
			form: formUuid,
			run: crypto.randomUUID(),
			blueprintDigest: await blueprintRevisionDigest(doc),
		};
		const open = (bound: readonly string[], frame = replayed.keptFrame) =>
			readFormOpeningAction(
				{
					...audience,
					entry: crypto.randomUUID(),
					bound: [...bound],
					calculationSearches: frame ? [frame] : [],
				},
				request.device,
			);
		vi.stubEnv("BETTER_AUTH_SECRET", "isolated replayed choice proof");
		try {
			/* The replay's receipt confirms the choice alone: another case
			 * the earlier list served, a case the new run found, or part of
			 * the choice opens nothing. */
			for (const forged of [
				substitute,
				["outside"],
				...(selection === "several" ? [reshaped] : []),
			])
				expect(await open(forged)).toMatchObject({
					kind: "search-unavailable",
					menu: moduleUuid,
				});
			/* Nor does more than the choice, or the choice twice over, which
			 * an opening refuses before it reads the Search: the receipt's
			 * own check refuses them as well. */
			const frames = (opened: readonly string[]) =>
				readSubmissionSearchFrames({
					doc,
					appId: APP,
					formUuid,
					moduleUuid,
					device: request.device,
					references: [replayed.keptFrame],
					openedCases: { [moduleUuid]: opened },
				});
			for (const forged of [[...chosen, "third"], ["chosen", "chosen"], []])
				await expect(frames(forged)).rejects.toThrow(
					"The Search that supplied this form is no longer available",
				);
			expect(await frames(chosen.toReversed())).toMatchObject([
				{ menu: moduleUuid, answers: [["name", "Berta"]] },
			]);
			expect(await open(chosen.toReversed())).toMatchObject({
				kind: "opening",
				projection: {
					primaryCaseIds: chosen.toReversed(),
					calculationSearches: [replayed.keptFrame],
				},
			});
			/* History running it again from the replay keeps the same
			 * confirmed choice, as no list served the replay. */
			expect(await replay(replayed.keptFrame, substitute)).toEqual(
				rerunRefused,
			);
			if (selection === "several")
				expect(await replay(replayed.keptFrame, ["chosen"])).toEqual(
					rerunRefused,
				);
			const again = await replay(replayed.keptFrame, chosen.toReversed());
			if (again.kind !== "data" || !again.keptFrame)
				throw new Error(JSON.stringify(again));
			expect(again.snapshot.confirmedSelectionIds).toEqual(chosen.toReversed());
			expect(await open(substitute, again.keptFrame)).toMatchObject({
				kind: "search-unavailable",
				menu: moduleUuid,
			});
			expect(await open(chosen, again.keptFrame)).toMatchObject({
				kind: "opening",
				projection: { primaryCaseIds: chosen },
			});
		} finally {
			vi.unstubAllEnvs();
		}
	},
);

/** A Patients menu whose forms read its Search, offering Register when a
 * Search finds nothing, with the worker's session, the Search settings and
 * the case table in place. `registrationReads` says whether Register reads
 * the Search's answer. */
async function seedSearchingApp(
	registrationReads = true,
	workflow?: "skipToResults",
) {
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const namePrompt = testUuid("document-bound-name");
	const visit = testUuid("document-bound-visit");
	const registration = testUuid("document-bound-register");
	const doc = buildDoc({
		appId: APP,
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListMenuItem: {},
				caseSearchConfig: {
					formsReadSearch: true,
					...(workflow && { workflow }),
				},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						simpleSearchInputDef(
							namePrompt,
							"name",
							"Name",
							"text",
							"case_name",
							{ default: concat(term(sessionContext("window_width"))) },
						),
					],
				},
				caseListRegistrationForm: { formUuid: registration },
				forms: [
					{
						uuid: visit,
						name: "Visit",
						type: "followup",
						fields: [
							f({ id: "note", kind: "text" }),
							f({
								id: "search_name",
								kind: "hidden",
								calculate: term(input(namePrompt)),
							}),
						],
					},
					{
						uuid: registration,
						name: "Register",
						type: "registration",
						fields: [
							f({
								id: "name",
								kind: "text",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							...(registrationReads
								? [
										f({
											id: "search_name",
											kind: "hidden",
											calculate: term(input(namePrompt)),
										}),
									]
								: []),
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
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId: APP,
		caseType: "patient",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	const saved = await setPreviewSearchSettings(
		{ appId: APP, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (saved.kind !== "saved")
		throw new Error(`Search settings refused: ${saved.kind}`);
	const revision = resolvePreviewSearchFacts(saved.catalog, LOCAL).revision;
	for (const [caseId, name] of [
		["served", "Old name"],
		["registered", "1179"],
	])
		await store.insert({
			appId: APP,
			row: {
				case_id: caseId,
				case_type: "patient",
				case_name: name,
				properties: {},
			},
		});
	const moduleUuid = doc.moduleOrder[0];
	const device = {
		...webAppsDevice(),
		searchConfiguration: { target: LOCAL, revision },
	};
	/** Run the menu's Search as Preview's list does, on `blueprint`. */
	const search = async (
		blueprint: BlueprintDoc,
		inputValues: Record<string, string>,
	) => {
		const submission = crypto.randomUUID();
		const result = await loadCasesAction({
			appId: APP,
			caseType: "patient",
			moduleUuid,
			blueprint: toRscSerializableDoc(blueprint),
			caseListConfig: blueprint.modules[moduleUuid].caseListConfig,
			device,
			inputValues,
			search: true,
			searchSubmission: submission,
			page: { offset: 0, limit: 10 },
		});
		if (
			(result.kind !== "rows" && result.kind !== "empty") ||
			result.resultReceipt === undefined
		)
			throw new Error(JSON.stringify(result));
		return {
			result,
			frame: {
				menu: moduleUuid,
				submission,
				resultReceipt: result.resultReceipt,
			},
		};
	};
	return { doc, moduleUuid, visit, registration, device, search };
}

/* A Search response is evidence for the document it ran on. Preview lists
 * the app as the builder has it, saved or not; a form opens on a Search only
 * where the saved app is the document that Search ran on. */
it("opens a form only on a Search run on the saved app", async () => {
	const { doc, moduleUuid, visit, device, search } = await seedSearchingApp();
	vi.stubEnv("BETTER_AUTH_SECRET", "document-bound search responses");
	try {
		const committed = await blueprintRevisionDigest(doc);
		const open = (
			frame: { menu: string; submission: string; resultReceipt: string },
			blueprintDigest = committed,
		) =>
			readFormOpeningAction(
				{
					app: APP,
					module: moduleUuid,
					form: visit,
					run: crypto.randomUUID(),
					entry: crypto.randomUUID(),
					blueprintDigest,
					navigationWidth: 1179,
					bound: ["served"],
					calculationSearches: [frame],
				},
				device,
			);
		const honest = await search(doc, { name: "Old name" });
		expect(await open(honest.frame)).toMatchObject({
			kind: "opening",
			projection: {
				completedSearchAnswers: { [moduleUuid]: [["name", "Old name"]] },
			},
		});

		/* A copy of the app whose Search answers under a name the saved app's
		 * Search does not have: Preview runs it, and no form opens on it. */
		const forged = structuredClone(doc);
		const config = forged.modules[moduleUuid].caseListConfig;
		if (!config) throw new Error("Expected the Search settings.");
		config.searchInputs = config.searchInputs.map((field) => ({
			...field,
			name: "nickname",
		}));
		const copied = await search(forged, { nickname: "Old name" });
		expect(copied.result).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "served" }],
		});
		expect(await open(copied.frame)).toMatchObject({
			kind: "search-unavailable",
			menu: moduleUuid,
		});
		await expect(
			readSubmissionSearchFrames({
				doc,
				appId: APP,
				formUuid: visit,
				moduleUuid,
				device,
				references: [copied.frame],
			}),
		).rejects.toThrow(
			"The Search that supplied this form is no longer available",
		);
		// The response still reads for the document it ran on, and only there.
		const display = (blueprint: BlueprintDoc) =>
			loadSearchResultsSnapshotAction({
				appId: APP,
				caseType: "patient",
				moduleUuid,
				formUuid: visit,
				blueprint: toRscSerializableDoc(blueprint),
				caseListConfig: blueprint.modules[moduleUuid].caseListConfig,
				device,
				searchSubmission: copied.frame.submission,
				resultReceipt: copied.frame.resultReceipt,
			});
		expect(await display(forged)).toMatchObject({ kind: "data" });
		expect(await display(doc)).toMatchObject({ kind: "invalid-search" });
		// History run again past the list on the copy reads no response.
		expect(
			await loadSearchResultsSnapshotAction({
				appId: APP,
				caseType: "patient",
				moduleUuid,
				formUuid: visit,
				blueprint: toRscSerializableDoc(forged),
				caseListConfig: config,
				device,
				inputValues: { nickname: "1179" },
				replayedSearch: honest.frame,
				replayedSelection: ["served"],
			}),
		).toMatchObject({ kind: "invalid-search" });

		/* An edit the builder has not saved yet: Preview lists it, and a form
		 * opens on that Search once the edit is the saved app. */
		const edited = createBlueprintDocStore();
		edited.getState().load(doc);
		const rename = { kind: "setAppName" as const, name: "Home visits" };
		edited.getState().applyMany([rename]);
		const unsaved = pickBlueprintDoc(edited.getState());
		const ahead = await search(unsaved, { name: "Old name" });
		expect(ahead.result).toMatchObject({ kind: "rows" });
		expect(await open(ahead.frame)).toMatchObject({
			kind: "search-unavailable",
			menu: moduleUuid,
		});
		const editedDigest = await blueprintRevisionDigest(unsaved);
		expect(await open(ahead.frame, editedDigest)).toMatchObject({
			kind: "reopen",
		});
		await applyBlueprintChangeProposal({
			appId: APP,
			userId: ACTOR,
			expectedProjectId: PROJECT,
			batchId: crypto.randomUUID(),
			kind: "autosave",
			guard: { mutations: [rename] },
		});
		const saved = await resolveAuthorizedPreviewContext({
			appId: APP,
			required: "view",
			loadBlueprint: true,
			device,
		});
		if (saved.kind !== "ready" || !saved.blueprint)
			throw new Error("Expected the saved app.");
		expect(
			await blueprintRevisionDigest(hydratePersistedBlueprint(saved.blueprint)),
		).toBe(editedDigest);
		expect(await open(ahead.frame, editedDigest)).toMatchObject({
			kind: "opening",
		});
		/* A Search run before the edit is no evidence for the saved edit.
		 * Reopening would name it again, so the worker is asked to run the
		 * menu's Search again, not to reopen the form. */
		expect(await open(honest.frame, editedDigest)).toEqual({
			kind: "search-unavailable",
			menu: moduleUuid,
			reason: "unavailable",
			message: SEARCH_FRAME_UNAVAILABLE,
		});
	} finally {
		vi.unstubAllEnvs();
	}
});

/* After a saved edit, the Search a worker stands on runs again on the server
 * for the edited app with the same answers (`keepStandingSearchAction`), and
 * a form opens on what that run finds. The run is a Search like any other,
 * kept for the document it ran on: the response kept before the edit still
 * opens nothing on the edited app. */
it("opens a form on the Search run again for the saved edit", async () => {
	const { doc, moduleUuid, visit, registration, device, search } =
		await seedSearchingApp();
	vi.stubEnv("BETTER_AUTH_SECRET", "standing search run again");
	try {
		const honest = await search(doc, { name: "Old name" });
		const empty = await search(doc, { name: "Nobody" });
		const edited = createBlueprintDocStore();
		edited.getState().load(doc);
		const rename = { kind: "setAppName" as const, name: "Home visits" };
		edited.getState().applyMany([rename]);
		const saved = pickBlueprintDoc(edited.getState());
		await applyBlueprintChangeProposal({
			appId: APP,
			userId: ACTOR,
			expectedProjectId: PROJECT,
			batchId: crypto.randomUUID(),
			kind: "autosave",
			guard: { mutations: [rename] },
		});
		const savedDigest = await blueprintRevisionDigest(saved);
		const open = (
			form: string,
			frame: { menu: string; submission: string; resultReceipt: string },
			bound?: string[],
		) =>
			readFormOpeningAction(
				{
					app: APP,
					module: moduleUuid,
					form,
					run: crypto.randomUUID(),
					entry: crypto.randomUUID(),
					blueprintDigest: savedDigest,
					navigationWidth: 1179,
					...(bound && { bound }),
					calculationSearches: [frame],
				},
				device,
			);
		const runAgain = (
			blueprint: BlueprintDoc,
			submission: string,
			inputValues: Record<string, string>,
			onDevice = device,
		) =>
			keepStandingSearchAction({
				appId: APP,
				caseType: "patient",
				moduleUuid,
				blueprint: toRscSerializableDoc(blueprint),
				caseListConfig: blueprint.modules[moduleUuid].caseListConfig,
				device: onDevice,
				inputValues,
				searchSubmission: submission,
			});

		// The response kept before the edit opens nothing on the edited app.
		expect(await open(visit, honest.frame, ["served"])).toEqual({
			kind: "search-unavailable",
			menu: moduleUuid,
			reason: "unavailable",
			message: SEARCH_FRAME_UNAVAILABLE,
		});

		const again = await runAgain(saved, honest.frame.submission, {
			name: "Old name",
		});
		expect(again).toMatchObject({
			kind: "kept",
			resultDocument: savedDigest,
			matchCount: 1,
		});
		if (again.kind !== "kept") throw new Error(JSON.stringify(again));
		const frame = { ...honest.frame, resultReceipt: again.resultReceipt };
		expect(await open(visit, frame, ["served"])).toMatchObject({
			kind: "opening",
			projection: {
				completedSearchAnswers: { [moduleUuid]: [["name", "Old name"]] },
			},
		});
		// The run is kept under its own search alone.
		expect(
			await open(visit, { ...frame, submission: crypto.randomUUID() }, [
				"served",
			]),
		).toMatchObject({ kind: "search-unavailable", reason: "unavailable" });
		// A run on a copy of the app the builder does not hold is kept for
		// that copy, and opens nothing on the saved app.
		const copy = structuredClone(saved);
		const copied = copy.modules[moduleUuid].caseListConfig;
		if (!copied) throw new Error("Expected the Search settings.");
		copied.searchInputs = copied.searchInputs.map((field) => ({
			...field,
			name: "nickname",
		}));
		const onCopy = await runAgain(copy, honest.frame.submission, {
			nickname: "Old name",
		});
		expect(onCopy).toMatchObject({ kind: "kept", matchCount: 1 });
		if (onCopy.kind !== "kept") throw new Error(JSON.stringify(onCopy));
		expect(onCopy.resultDocument).not.toBe(savedDigest);
		expect(
			await open(
				visit,
				{ ...honest.frame, resultReceipt: onCopy.resultReceipt },
				["served"],
			),
		).toMatchObject({ kind: "search-unavailable", reason: "unavailable" });

		// Results that no longer hold the chosen case say so.
		const elsewhere = await runAgain(saved, honest.frame.submission, {
			name: "1179",
		});
		if (elsewhere.kind !== "kept") throw new Error(JSON.stringify(elsewhere));
		expect(
			await open(
				visit,
				{ ...honest.frame, resultReceipt: elsewhere.resultReceipt },
				["served"],
			),
		).toEqual({
			kind: "search-unavailable",
			menu: moduleUuid,
			reason: "case-not-in-results",
			message: SEARCH_CASE_NOT_IN_RESULTS,
		});

		/* The registration offered after an empty Search opens on the empty
		 * Search run again for the edited app, and on no run that finds a
		 * case. */
		expect(await open(registration, empty.frame)).toMatchObject({
			kind: "search-unavailable",
			reason: "unavailable",
		});
		const stillEmpty = await runAgain(saved, empty.frame.submission, {
			name: "Nobody",
		});
		expect(stillEmpty).toMatchObject({ kind: "kept", matchCount: 0 });
		if (stillEmpty.kind !== "kept") throw new Error(JSON.stringify(stillEmpty));
		expect(
			await open(registration, {
				...empty.frame,
				resultReceipt: stillEmpty.resultReceipt,
			}),
		).toMatchObject({ kind: "opening" });
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.insert({
			appId: APP,
			row: {
				case_id: "nobody",
				case_type: "patient",
				case_name: "Nobody",
				properties: {},
			},
		});
		const nowFinds = await runAgain(saved, empty.frame.submission, {
			name: "Nobody",
		});
		expect(nowFinds).toMatchObject({ kind: "kept", matchCount: 1 });
		if (nowFinds.kind !== "kept") throw new Error(JSON.stringify(nowFinds));
		expect(
			await open(registration, {
				...empty.frame,
				resultReceipt: nowFinds.resultReceipt,
			}),
		).toEqual({
			kind: "search-unavailable",
			menu: moduleUuid,
			reason: "finds-cases",
			message: SEARCH_NOW_FINDS_CASES,
		});

		// A search identity that is not one Preview gives keeps nothing.
		expect(
			await runAgain(saved, "not-a-search", { name: "Old name" }),
		).toMatchObject({ kind: "invalid-search" });
		// Android keeps the response its step got, and this app runs only in
		// Web Apps: no run is kept there.
		expect(
			await runAgain(
				saved,
				honest.frame.submission,
				{ name: "Old name" },
				{
					...androidDevice(),
					searchConfiguration: device.searchConfiguration,
				},
			),
		).not.toMatchObject({ kind: "kept" });
	} finally {
		vi.unstubAllEnvs();
	}
});

/* A standing Search run again keeps only what the server's run of that
 * Search found. A read of named cases (the case a no-matches form
 * registered) skips the Search's checks and rows, so the action reads none:
 * a hand-made call that names cases keeps what the Search itself finds,
 * neither a case the Search would not return nor an empty set standing in
 * for a Search that finds cases. */
it("keeps no Search run again for a read that names its cases", async () => {
	const { doc, moduleUuid, device } = await seedSearchingApp();
	vi.stubEnv("BETTER_AUTH_SECRET", "standing search names no cases");
	try {
		const run = (inputValues?: Record<string, string>, caseIds?: string[]) =>
			keepStandingSearchAction({
				appId: APP,
				caseType: "patient",
				moduleUuid,
				blueprint: toRscSerializableDoc(doc),
				caseListConfig: doc.modules[moduleUuid].caseListConfig,
				device,
				...(inputValues && { inputValues }),
				searchSubmission: crypto.randomUUID(),
				// The action's type leaves case ids out; a caller can still send them.
				...(caseIds && ({ caseIds } as object)),
			});
		const found = async (
			inputValues: Record<string, string> | undefined,
			caseIds: string[],
		) => {
			const [named, searched] = [
				await run(inputValues, caseIds),
				await run(inputValues),
			];
			if (named.kind !== "kept" || searched.kind !== "kept")
				throw new Error(JSON.stringify({ named, searched }));
			expect(named.resultDocument).toBe(searched.resultDocument);
			return [named.matchCount, searched.matchCount];
		};
		expect(await found(undefined, ["no-such-case"])).toEqual([2, 2]);
		// The Search finds no one named Nobody, whatever case the call names.
		expect(await found({ name: "Nobody" }, ["served"])).toEqual([0, 0]);
		// Nor does an empty set stand in for a Search that finds cases.
		expect(await found(undefined, [])).toEqual([2, 2]);
	} finally {
		vi.unstubAllEnvs();
	}
});

/* Register is offered only on a Search that found nothing, and no link or
 * entry point opens it, so its opening stands on that empty Search whether
 * or not the form reads it. */
it.each([true, false])(
	"opens the registration offered after an empty Search only on that Search, when it reads the Search: %s",
	async (reads) => {
		const { doc, moduleUuid, registration, device, search } =
			await seedSearchingApp(reads);
		vi.stubEnv("BETTER_AUTH_SECRET", "empty search registration");
		try {
			const blueprintDigest = await blueprintRevisionDigest(doc);
			const open = (calculationSearches?: unknown[]) =>
				readFormOpeningAction(
					{
						app: APP,
						module: moduleUuid,
						form: registration,
						run: crypto.randomUUID(),
						entry: crypto.randomUUID(),
						blueprintDigest,
						...(calculationSearches && {
							calculationSearches: calculationSearches as never,
						}),
					},
					device,
				);
			const matched = await search(doc, { name: "Old name" });
			const empty = await search(doc, { name: "Nobody" });
			expect(empty.result).toMatchObject({ kind: "empty" });
			expect(await open()).toMatchObject({
				kind: "search-unavailable",
				menu: moduleUuid,
			});
			expect(await open([])).toMatchObject({
				kind: "search-unavailable",
				menu: moduleUuid,
			});
			expect(await open([matched.frame])).toMatchObject({
				kind: "search-unavailable",
				menu: moduleUuid,
			});
			const opened = await open([empty.frame]);
			expect(opened).toMatchObject({
				kind: "opening",
				projection: { calculationSearches: [empty.frame] },
			});
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));

			/* It submits only on that opening too: a submission that carries
			 * none, and so no empty Search, saves nothing. */
			const run = crypto.randomUUID();
			const entry = crypto.randomUUID();
			const signed = await readFormOpeningAction(
				{
					app: APP,
					module: moduleUuid,
					form: registration,
					run,
					entry,
					blueprintDigest,
					calculationSearches: [empty.frame],
				},
				device,
			);
			if (signed.kind !== "opening") throw new Error(JSON.stringify(signed));
			const context = await resolveAuthorizedPreviewContext({
				appId: APP,
				device,
				loadBlueprint: true,
				required: "edit",
			});
			if (context.kind !== "ready") throw new Error(context.kind);
			const store = createBlueprintDocStore();
			store.getState().load(doc);
			store.getState().startTracking();
			const controller = new EngineController(
				new XPathRuntime({
					workerFactory: createInProcessXPathWorkerFactory(),
				}),
			);
			try {
				controller.setDocStore(store);
				controller.setPreviewDevice(device);
				controller.setPreviewIdentity(context.identity);
				await controller.activateFormAsync(
					registration,
					undefined,
					restoreOpeningCases(signed.projection.cases),
					undefined,
					{
						appId: APP,
						boundCases: [],
						menuSelections: {},
						openedEntryKey: entry,
						heldEntryValues: signed.projection.resolvedEntries,
					},
				);
				expect(await controller.setValueAtAsync("/data/name", "Nobody")).toBe(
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
				const send = async (withOpening: boolean) => {
					const packed = await packSubmissionWorkerHistory({
						...submitted.mutation,
						...(withOpening && {
							formOpening: {
								module: moduleUuid,
								run,
								evidence: signed.evidence,
							},
						}),
					});
					return submitFormAction(
						packed.mutation,
						APP,
						blueprintDigest,
						"UTC",
						undefined,
						undefined,
						device,
						undefined,
						undefined,
						undefined,
						packed.historyData,
					);
				};
				const registered = async () =>
					(
						await sql<{ case_id: string }>`SELECT case_id FROM cases
							WHERE app_id = ${APP} AND case_type = 'patient'
							AND case_name = 'Nobody'`.execute(h.db())
					).rows;
				/* This file hands every refusal the action reports back as the
				 * thrown error (`reportUnexpectedActionError` above). */
				await expect(send(false)).rejects.toThrow(
					"Reopen this form to load its opening records before submitting.",
				);
				expect(await registered()).toEqual([]);
				/* The submission signed on the empty Search saves, where the
				 * form reads nothing of it. One that reads it is held to that
				 * Search's answers, which the engine here does not hold. */
				if (!reads) {
					const saved = await send(true);
					expect(saved, JSON.stringify(saved)).toMatchObject({
						kind: "registration",
					});
					expect(await registered()).toHaveLength(1);
				}
			} finally {
				controller.dispose();
				await controller.awaitSettled();
			}
		} finally {
			vi.unstubAllEnvs();
		}
	},
);

/* Past a registration's return, Web Apps runs the Search again from its
 * starting values, so the form opens on a rerun whose answers are those
 * values: here the window's width, 1179. */
/* On a menu that skips to results the rerun is its default search
 * (`registrationReturnSearch.ts::startingSearchRequest`); the opening holds
 * it to the same starting values. */
it.each([
	["opens on", undefined],
	["skips to results from", "skipToResults"],
] as const)(
	"opens a form past a registration's return only on the Search from its starting values, on a menu that %s its Search",
	async (_shape, workflow) => {
		const { doc, moduleUuid, visit, device } = await seedSearchingApp(
			true,
			workflow,
		);
		vi.stubEnv("BETTER_AUTH_SECRET", "starting search rerun");
		try {
			const rerun = (name: string) =>
				loadSearchResultsSnapshotAction({
					appId: APP,
					caseType: "patient",
					moduleUuid,
					formUuid: visit,
					blueprint: toRscSerializableDoc(doc),
					caseListConfig: doc.modules[moduleUuid].caseListConfig,
					device,
					inputValues: { name },
					startingSearch: { menu: moduleUuid },
					...(workflow && { defaultSearch: true }),
				});
			const open = async (
				frame: { menu: string; submission: string; resultReceipt: string },
				bound: string,
			) =>
				readFormOpeningAction(
					{
						app: APP,
						module: moduleUuid,
						form: visit,
						run: crypto.randomUUID(),
						entry: crypto.randomUUID(),
						blueprintDigest: await blueprintRevisionDigest(doc),
						navigationWidth: 1179,
						bound: [bound],
						calculationSearches: [frame],
					},
					device,
				);
			const starting = await rerun("1179");
			if (starting.kind !== "data" || !starting.keptFrame)
				throw new Error(JSON.stringify(starting));
			expect(starting.snapshot).toMatchObject({
				fromStart: true,
				primaryIds: ["registered"],
				formSearchAnswers: [["name", "1179"]],
			});
			expect(await open(starting.keptFrame, "registered")).toMatchObject({
				kind: "opening",
				projection: {
					completedSearchAnswers: { [moduleUuid]: [["name", "1179"]] },
				},
			});
			// A "starting" rerun answered with what the worker typed instead.
			const typed = await rerun("Old name");
			if (typed.kind !== "data" || !typed.keptFrame)
				throw new Error(JSON.stringify(typed));
			expect(typed.snapshot.primaryIds).toEqual(["served"]);
			expect(await open(typed.keptFrame, "served")).toMatchObject({
				kind: "reopen",
			});
		} finally {
			vi.unstubAllEnvs();
		}
	},
);
