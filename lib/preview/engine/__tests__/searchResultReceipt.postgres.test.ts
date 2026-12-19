import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { sql } from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap, withProjectContext } from "@/lib/case-store";
import { appTestNamespace } from "@/lib/case-store/appTestNamespace";
import { applyBlueprintChangeProposal } from "@/lib/db/__tests__/admittedWriterTestHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	claimAndroidPreviewCallout,
	completeAndroidPreviewCallout,
	createAndroidPreviewCallout,
} from "@/lib/db/androidPreviewCallouts";
import { setPreviewSearchSettings } from "@/lib/deployment/previewSearchSettings";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	calculatedColumn,
	NEW_APP_SETTINGS,
	proseText,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	concat,
	count,
	type Expression,
	eq,
	gt,
	ifExpr,
	literal,
	mapExpressionAst,
	matchNone,
	prop,
	input as searchInput,
	sessionContext,
	term,
	whenInput,
} from "@/lib/domain/expression";
import {
	hiddenSearchInputDef,
	moduleFormsReadSearch,
	searchOwnerOverride,
} from "@/lib/domain/modules";
import { createManagedLookupTablesInTransaction } from "@/lib/lookup/managed";
import { createLookupTable, replaceLookupRows } from "@/lib/lookup/service";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import { continueAppTest, startAppTest } from "@/lib/preview/app-tests/service";
import type { AppTestAction } from "@/lib/preview/app-tests/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	type LaneReadInput,
	type LaneReading,
	readForLane,
} from "@/proof/reader/laneReading";
import { projectCalculatedValue } from "../../columnDisplay";
import { pinnedTileSearchReading } from "../../pinnedCaseTile";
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
	keepStandingSearchAction,
	loadCaseDataAction,
	loadCaseDatabaseSnapshotAction,
	loadCasesAction,
	loadSearchResultsSnapshotAction,
	openPreviewSelectionAction,
	submitFormAction,
	updatePreviewSelectionAction,
} from "../caseDataBinding";
import {
	blueprintRevisionDigest,
	caseRowDisplayValue,
} from "../caseDataBindingClient";
import type { SearchResultDetailOpening } from "../caseDataBindingTypes";
import { EngineController } from "../engineController";
import { appReadsPlaces } from "../expressionCaseReads";
import { readFormOpeningAction } from "../formOpeningAction";
import {
	restoreOpeningCases,
	restoreOpeningLookup,
} from "../formOpeningSnapshot";
import { previewAsMe, previewSessionValues } from "../identity";
import { previewLookupData } from "../lookupEvaluation";
import { resolveAuthorizedPreviewContext } from "../previewAuthorization";
import { searchForBlankKey } from "../runtimeBindings";
import {
	evaluateSearchCsqlRuntime,
	moduleSearchReadsCaseDatabase,
} from "../searchCsqlRuntime";
import { manualSearchSubmission } from "../searchInputValidation";
import {
	keepSearchResultDetail,
	readKeptSearchResultDetail,
	readKeptSearchResultDetailFrame,
	SearchDetailFrameTooLarge,
} from "../searchResultReceipt";
import {
	applySearchAddressMessage,
	changeSearchRunDraft,
	clearSearchRun,
	openSearchRunState,
	refreshSearchChoices,
	restoreSearchRun,
	webSearchOpeningState,
	withHiddenValues,
} from "../searchRunState";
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
afterEach(() => {
	vi.unstubAllEnvs();
});

it.each(["literal", "property", "all types", "linked validation"] as const)(
	"checks a Search prompt (%s) against the authorized worker restore",
	async (match) => {
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		const validatesLink = match === "linked validation";
		const allTypes = match === "all types" || validatesLink;
		const condition = gt(
			count({
				kind: "cases",
				source: "casedb",
				where: validatesLink
					? [
							eq(
								{ kind: "case-index", identifier: "visit.ref" },
								literal("clinic-a"),
							),
							eq(
								{
									kind: "restored-property",
									name: "external_id",
									attribute: true,
								},
								literal("external-visit"),
							),
						]
					: allTypes
						? []
						: [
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
		const message = validatesLink
			? "Give a name with a restored visiting record."
			: "Give a patient name.";
		const doc = buildDoc({
			appId: APP,
			caseTypes: [
				{ name: "visitor", properties: [] },
				{ name: "clinic", properties: [] },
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
								validatesLink
									? { validation: { rule: condition, message } }
									: { required: { when: condition, message } },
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
		const schemas = buildCaseTypeMap(doc);
		await store.applySchemaChange({
			appId: APP,
			caseType: "patient",
			caseTypeSchemas: schemas,
		});
		if (allTypes)
			await store.applySchemaChange({
				appId: APP,
				caseType: "visitor",
				caseTypeSchemas: schemas,
			});
		if (match === "all types") {
			await resolveAuthorizedPreviewContext({
				appId: APP,
				required: "view",
				loadBlueprint: true,
			});
			expect(await store.readWorkerRecord?.(APP)).toMatchObject({
				hasHistory: true,
			});
		}
		const saved = await setPreviewSearchSettings(
			{ appId: APP, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{
				maximum: 500,
				...(allTypes && { workerRecords: false }),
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
			caseType = "patient",
			externalId?: string,
		) =>
			caseStore.insert({
				appId: APP,
				row: {
					case_id: id,
					case_type: caseType,
					case_name: id,
					...(externalId !== undefined && { external_id: externalId }),
					properties:
						caseType === "patient" ? { standing, village: "active" } : {},
				},
			});
		const other = await withProjectContext(PROJECT, ACTOR, "other-case-owner");
		if (validatesLink) {
			await store.applySchemaChange({
				appId: APP,
				caseType: "clinic",
				caseTypeSchemas: schemas,
			});
			await insert(store, "clinic-a", "active", "clinic");
			await insert(store, "clinic-b", "active", "clinic");
			await insert(store, "Amina");
			const link = (visitor: string, clinic: string) =>
				sql`INSERT INTO case_indices (case_id, ancestor_id, identifier, relationship, depth, target_case_type)
					VALUES (${visitor}, ${clinic}, 'visit.ref', 'child', 1, 'clinic')`.execute(
					h.db(),
				);
			for (const [owner, id, key, clinic] of [
				[other, "visitor-outside-restore", "external-visit", "clinic-a"],
				[store, "visitor-wrong-clinic", "external-visit", "clinic-b"],
				[store, "visitor-wrong-id", "another-visit", "clinic-a"],
			] as const) {
				await insert(owner, id, "active", "visitor", key);
				await link(id, clinic);
			}
			const values = { patient_name: "Amina" };
			expect(await search()).toMatchObject({ kind: "rows" });
			expect(await search(webAppsDevice(), values)).toMatchObject({
				kind: "invalid-search",
				repair: "inputs",
				message,
			});
			expect(await search(androidDevice(), values)).toMatchObject({
				kind: "rows",
				rows: [{ case_id: "Amina" }],
			});
			await insert(
				store,
				"visitor-matching",
				"active",
				"visitor",
				"external-visit",
			);
			await link("visitor-matching", "clinic-a");
			expect(await search(webAppsDevice(), values)).toMatchObject({
				kind: "rows",
				rows: [{ case_id: "Amina" }],
			});
			return;
		}
		await insert(
			other,
			"outside-the-restore",
			"active",
			allTypes ? "visitor" : "patient",
		);
		if (!allTypes) await insert(store, "inactive", "inactive");
		expect(await search()).toMatchObject({ kind: allTypes ? "empty" : "rows" });
		if (allTypes)
			await insert(store, "a-restored-visitor", "active", "visitor");
		if (!allTypes) await insert(store, "Amina");
		expect(await search()).toMatchObject({
			kind: "invalid-search",
			repair: "inputs",
			message,
		});
		if (allTypes) await insert(store, "Amina");
		expect(
			await search(webAppsDevice(), { patient_name: "Amina" }),
		).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "Amina" }],
		});
		expect(await search(androidDevice())).toMatchObject({ kind: "rows" });
	},
);

it("runs signed Search with a native calendar bound that has a final line feed", async () => {
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const from = testUuid("native-search-date-bound");
	const doc = buildDoc({
		appId: APP,
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListMenuItem: {},
				caseSearchConfig: {},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						advancedSearchInputDef(
							from,
							"from_day",
							"Opened on",
							"text",
							whenInput(
								searchInput(from),
								eq(prop("patient", "date_opened"), searchInput(from)),
							),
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
	for (const [case_id, day] of [
		["earlier", 6],
		["matched", 7],
		["later", 8],
	] as const)
		await store.insert({
			appId: APP,
			row: {
				case_id,
				case_type: "patient",
				case_name: case_id,
				opened_on: new Date(Date.UTC(2026, 3, day, 12)),
				properties: {},
			},
		});
	const settings = await setPreviewSearchSettings(
		{ appId: APP, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (settings.kind !== "saved") throw new Error(settings.kind);
	const moduleUuid = doc.moduleOrder[0];
	const found = await loadCasesAction({
		appId: APP,
		caseType: "patient",
		moduleUuid,
		blueprint: toRscSerializableDoc(doc),
		caseListConfig: doc.modules[moduleUuid].caseListConfig,
		search: true,
		searchSubmission: crypto.randomUUID(),
		device: {
			...webAppsDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(settings.catalog, LOCAL).revision,
			},
		},
		inputValues: { from_day: "2026-4-7\n" },
		page: { offset: 0, limit: 10 },
	});
	expect(found).toMatchObject({ kind: "rows", rows: [{ case_id: "matched" }] });
});

it.each(["indexed", "unindexed", "indexing-unavailable"] as const)(
	"opens a form on the same %s search response that supplied Results",
	checkKeptSearchResponse,
);

async function checkKeptSearchResponse(
	mode: "indexed" | "unindexed" | "indexing-unavailable",
) {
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
		appSettings: {
			...NEW_APP_SETTINGS,
			runsOnlyOn: "web-apps",
			...(mode !== "indexed" && { searchResultMode: mode }),
		},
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
								calculate: term(searchInput(namePrompt)),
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
								calculate: term(searchInput(namePrompt)),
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
	expect(opening.snapshot.indexed).toBe(mode === "indexed" ? true : undefined);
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

	const rows = Array.from({ length: 100 }, (_, index) => ({
		caseId: `page-case-${index}`,
		values: [{ columnUuid: prompt, value: `${index}:${"🟦".repeat(800)}` }],
	}));
	expect(Buffer.byteLength(JSON.stringify(rows))).toBeGreaterThan(256 * 1024);
	const largePage = await keepSearchResultDetail(resultScope, context, {
		visibleCaseIds: rows.map((row) => row.caseId),
		answers: frame.answers,
		calculations: rows,
	});
	const last = rows[99];
	expect(
		await readKeptSearchResultDetailFrame(
			resultScope,
			context,
			largePage,
			last.caseId,
		),
	).toMatchObject({ calculations: [last] });
	expect(
		await readKeptSearchResultDetailFrame(
			resultScope,
			context,
			largePage,
			"not-on-this-page",
		),
	).toBeUndefined();
	// Old frames with inline calculations or without the language of their
	// linked response require the worker to run Search again.
	const keptFrame = (
		await sql<{
			audience_sha256: string;
			app_id: string;
			project_id: string;
			session_id: string;
		}>`SELECT audience_sha256, app_id, project_id, session_id
			FROM form_opening_data WHERE content_sha256 = ${largePage}`.execute(
			h.db(),
		)
	).rows[0];
	if (!keptFrame) throw new Error("The kept Details frame should be stored.");
	for (const previous of [
		{ calculations: [last] },
		{
			resultInstanceReceipt: results.resultReceipt,
			resultDocument: await blueprintRevisionDigest(doc),
		},
	]) {
		const oldFrame = gzipSync(
			JSON.stringify({
				visibleCaseIds: [last.caseId],
				answers: frame.answers,
				...previous,
			}),
		);
		const oldDigest = createHash("sha256").update(oldFrame).digest("hex");
		await sql`INSERT INTO form_opening_data
		(audience_sha256, content_sha256, app_id, project_id, session_id, data, expires_at)
		VALUES (${keptFrame.audience_sha256}, ${oldDigest}, ${keptFrame.app_id},
			${keptFrame.project_id}, ${keptFrame.session_id}, ${oldFrame},
			now() + interval '1 hour')`.execute(h.db());
		expect(
			await readKeptSearchResultDetailFrame(
				resultScope,
				context,
				oldDigest,
				last.caseId,
			),
		).toBeUndefined();
	}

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
}

it("uses an entire sealed parent search when claiming a child", async () => {
	const appId = "sealed-search-parent";
	const parent = testUuid("search-parent");
	const child = testUuid("search-child");
	const cap = 105;
	const list = (key: string) => ({
		...caseListConfig([{ field: "case_name", header: "Name" }]),
		selection: { kind: "multiple" as const, maximum: cap },
		searchInputs: [
			simpleSearchInputDef(testUuid(key), "region", "Region", "text", "region"),
		],
	});
	const doc = buildDoc({
		appId,
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [
			{ name: "household", properties: [{ name: "region", label: "Region" }] },
			{ name: "patient", properties: [{ name: "region", label: "Region" }] },
		],
		modules: [
			{
				uuid: parent,
				name: "Households",
				caseType: "household",
				caseSearchConfig: {},
				caseListConfig: list("parent-region"),
				forms: [
					{
						name: "Review households",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
			{
				uuid: child,
				name: "Patients",
				caseType: "patient",
				parentCaseModuleUuid: parent,
				caseSearchConfig: {},
				caseListConfig: list("child-region"),
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: ACTOR,
		projectId: PROJECT,
	});
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId,
		caseType: "household",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	await sql`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
		SELECT ${appId},${PROJECT},'household-' || i,'household','Household ' || i,'open',
			'other-worker',now() + i * interval '1 second','{"region":"north"}'::jsonb
		FROM generate_series(1,${cap}::int) i
		UNION ALL SELECT ${appId},${PROJECT},'selected-child','patient','Cedar','open',
			'other-worker',now(),'{"region":"north"}'::jsonb`.execute(h.db());
	await sql`INSERT INTO case_indices(case_id,ancestor_id,identifier,relationship,depth,target_case_type)
		VALUES ('selected-child',${`household-${cap}`},'parent','child',1,'household')`.execute(
		h.db(),
	);
	const saved = await setPreviewSearchSettings(
		{ appId, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (saved.kind !== "saved")
		throw new Error("Expected a saved search configuration.");
	const revision = resolvePreviewSearchFacts(saved.catalog, LOCAL).revision;
	const previewRun = testUuid("parent-search-run");
	const common = {
		appId,
		previewRun,
		blueprintDigest: await blueprintRevisionDigest(doc),
		device: {
			...webAppsDevice(),
			searchConfiguration: { target: LOCAL, revision },
		},
	};
	async function seal(moduleUuid: typeof parent, caseType: string) {
		const args = {
			...common,
			moduleUuid,
			caseType,
			blueprint: doc,
			caseListConfig: doc.modules[moduleUuid].caseListConfig,
			search: true,
			inputValues: { region: "north" },
			...(moduleUuid === child && {
				parentCase: {
					caseType: "household",
					caseIds: Array.from({ length: cap }, (_, i) => `household-${i + 1}`),
				},
			}),
		};
		const first = await openPreviewSelectionAction(args);
		if (first.kind !== "selection") throw new Error(JSON.stringify(first));
		expect(first.selection.offered).toBe(moduleUuid === parent ? cap : 1);
		const all = await updatePreviewSelectionAction({
			...args,
			selection: first.selection.id,
			editRevision: first.selection.editRevision,
			operation: { kind: "all" },
		});
		if (all.kind !== "selection") throw new Error(JSON.stringify(all));
		const snapshot = await openPreviewSelectionAction({
			...args,
			snapshotOf: {
				id: all.selection.id,
				editRevision: all.selection.editRevision,
			},
		});
		if (snapshot.kind !== "selection" || !snapshot.selection.revision)
			throw new Error(JSON.stringify(snapshot));
		return {
			id: snapshot.selection.id,
			revision: snapshot.selection.revision,
			previewRun,
		};
	}
	const parentSeal = await seal(parent, "household");
	const childSeal = await seal(child, "patient");
	const answers = [{ name: "region", value: "north" }];
	const claim = (withParent: boolean) =>
		claimSearchedCasesAction({
			appId,
			device: common.device,
			caseIds: [],
			sources: [],
			prior: [],
			selection: { ...childSeal, source: { moduleUuid: child, answers } },
			...(withParent && {
				priorSelections: [
					{ ...parentSeal, moduleUuid: parent, sourceModule: parent, answers },
				],
			}),
		});
	expect(await claim(false)).toEqual({
		kind: "refused",
		message:
			"These records are no longer available from this search. Search again to choose the records to open.",
	});
	expect(await store.countClaims({ appId })).toBe(0);

	const drift = (region: string) =>
		sql`UPDATE cases SET properties = jsonb_build_object('region',${region}::text)
		WHERE app_id=${appId} AND case_id=${`household-${cap}`}`.execute(h.db());
	await drift("south");
	expect(await claim(true)).toMatchObject({ kind: "case-gone" });
	expect(await store.countClaims({ appId })).toBe(0);

	await drift("north");
	expect(await claim(true)).toEqual({ kind: "claimed-selection", created: 1 });
	const restored = await store.readDeviceCaseDatabase({
		appId,
		restoreScope: { ownerIds: [ACTOR] },
	});
	expect(restored.rows.map(({ case_id }) => case_id)).toContain(
		"selected-child",
	);
	expect(await store.countClaims({ appId })).toBe(1);
}, 20_000);

it("claims a sealed Search selection of more than a thousand records atomically", {
	timeout: 30_000,
}, async () => {
	const appId = "many-search-claims";
	const maximum = 1_003;
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const doc = buildDoc({
		appId,
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [
			{ name: "patient", properties: [{ name: "region", label: "Region" }] },
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseSearchConfig: {},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					selection: { kind: "multiple", maximum },
					searchInputs: [
						simpleSearchInputDef(
							testUuid("claim-region"),
							"region",
							"Region",
							"text",
							"region",
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: ACTOR,
		projectId: PROJECT,
	});
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId,
		caseType: "patient",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	const outside = maximum + 1;
	await sql`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
		SELECT ${appId},${PROJECT},'patient-' || i,'patient','Patient ' || i,'open',
			CASE WHEN i=1 THEN ${ACTOR} ELSE 'another-worker' END,
			now() + i * interval '1 second', jsonb_build_object('region', CASE WHEN i=${outside} THEN 'south' ELSE 'north' END)
		FROM generate_series(1,${outside}::int) i`.execute(h.db());
	const saved = await setPreviewSearchSettings(
		{ appId, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 1500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (saved.kind !== "saved") throw new Error("Expected saved Search settings");
	const revision = resolvePreviewSearchFacts(saved.catalog, LOCAL).revision;
	const moduleUuid = doc.moduleOrder[0];
	const previewRun = testUuid("paged-search-claim-run");
	const args = {
		appId,
		moduleUuid,
		previewRun,
		blueprintDigest: await blueprintRevisionDigest(doc),
		device: {
			...webAppsDevice(),
			searchConfiguration: { target: LOCAL, revision },
		},
	};
	const open = (
		snapshotOf?: { id: string; editRevision: string },
		region = "north",
	) =>
		openPreviewSelectionAction({
			...args,
			caseType: "patient",
			blueprint: doc,
			caseListConfig: doc.modules[moduleUuid].caseListConfig,
			search: true,
			inputValues: { region },
			snapshotOf,
		});
	const opened = await open();
	if (opened.kind !== "selection") throw new Error(JSON.stringify(opened));
	expect(opened.selection).toMatchObject({ offered: maximum, selected: 0 });
	const selected = await updatePreviewSelectionAction({
		...args,
		selection: opened.selection.id,
		editRevision: opened.selection.editRevision,
		operation: { kind: "all" },
	});
	if (selected.kind !== "selection") throw new Error(JSON.stringify(selected));
	const snapped = await open({
		id: selected.selection.id,
		editRevision: selected.selection.editRevision,
	});
	if (snapped.kind !== "selection" || !snapped.selection.revision)
		throw new Error(JSON.stringify(snapped));
	const handle = {
		id: snapped.selection.id,
		revision: snapped.selection.revision,
		previewRun,
		source: { moduleUuid, answers: [{ name: "region", value: "north" }] },
	};
	const claim = (selection = handle) =>
		claimSearchedCasesAction({
			appId,
			caseIds: [],
			sources: [],
			prior: [],
			device: args.device,
			selection,
		});
	expect(
		await claim({ ...handle, previewRun: testUuid("other-preview-run") }),
	).toMatchObject({ kind: "case-gone" });

	const south = await open(undefined, "south");
	if (south.kind !== "selection") throw new Error(JSON.stringify(south));
	expect(south.selection).toMatchObject({ offered: 1, selected: 0 });
	const pickedSouth = await updatePreviewSelectionAction({
		...args,
		selection: south.selection.id,
		editRevision: south.selection.editRevision,
		operation: { kind: "all" },
	});
	if (pickedSouth.kind !== "selection")
		throw new Error(JSON.stringify(pickedSouth));
	const snappedSouth = await open(
		{
			id: pickedSouth.selection.id,
			editRevision: pickedSouth.selection.editRevision,
		},
		"south",
	);
	if (snappedSouth.kind !== "selection" || !snappedSouth.selection.revision)
		throw new Error(JSON.stringify(snappedSouth));
	const southRevision = snappedSouth.selection.revision;
	const claimBoth = () =>
		claimSearchedCasesAction({
			appId,
			caseIds: [],
			sources: [],
			prior: [],
			device: args.device,
			selections: [
				{
					id: snappedSouth.selection.id,
					revision: southRevision,
					previewRun,
					source: { moduleUuid, answers: [{ name: "region", value: "south" }] },
				},
				handle,
			],
		});

	const changeLast = (region: string) =>
		sql`UPDATE cases SET properties = jsonb_build_object('region', ${region}::text)
		WHERE app_id=${appId} AND case_id=${`patient-${maximum}`}`.execute(h.db());
	await changeLast("south");
	expect(await claimBoth()).toMatchObject({ kind: "case-gone" });
	expect(await store.countClaims({ appId })).toBe(0);
	await changeLast("north");

	expect(await claimBoth()).toEqual({
		kind: "claimed-selection",
		created: maximum,
	});
	expect(await claimBoth()).toEqual({ kind: "claimed-selection", created: 0 });
	const restored = await store.readDeviceCaseDatabase({
		appId,
		restoreScope: { ownerIds: [ACTOR] },
	});
	expect(
		restored.rows
			.filter((row) => row.case_type === "patient")
			.map((row) => row.case_id)
			.sort(),
	).toEqual(
		Array.from({ length: outside }, (_, i) => `patient-${i + 1}`).sort(),
	);
});

it.each([
	["web-apps", "standalone"],
	["android", "standalone"],
	["web-apps", "inline"],
	["android", "inline"],
] as const)(
	"orders local cases and opens Details using Core's roster test on %s (%s)",
	async (platform, route) => {
		const inline = route === "inline";
		const rank = testUuid("case-root-rank");
		const detail = testUuid("case-root-detail");
		const row = testUuid("case-root-label");
		const name = prop("patient", "case_name");
		const zoe = eq(name, literal("Zoe"));
		const priority = ifExpr(zoe, term(literal("A")), term(literal("Z")));
		const size = count({ kind: "cases", source: "search-results", where: [] });
		const prompt = testUuid("name");
		// Both case ID and the saved alternative order Ben first. The
		// displayed calculation puts Zoe first on the ordinary list too.
		const base = buildDoc({
			appId: APP,
			appSettings: NEW_APP_SETTINGS,
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseSearchConfig: inline
						? { formsReadSearch: true }
						: { searchButtonDisplayCondition: matchNone() },
					caseListConfig: {
						columns: [
							// Sorting an inline formula over answers puts it in the
							// ordinary slot. Neither SQL sort nor display needs an answer.
							inline
								? calculatedColumn(
										rank,
										"Priority",
										ifExpr(
											eq(literal(1), literal(1)),
											priority,
											term(searchInput(prompt)),
										),
										{ sort: { direction: "asc", priority: 0 } },
									)
								: {
										...calculatedColumn(rank, "Priority", term(name)),
										searchResultCalculation: { expression: priority },
									},
							{
								...calculatedColumn(
									row,
									"Person",
									term(literal(inline ? "" : "Unused")),
								),
								searchResultCalculation: {
									...(inline && { searchOnly: true as const }),
									// Core never opens this instance. Even compiling the missing
									// roster into the local SQL read would stop both rows.
									expression: inline
										? ifExpr(eq(literal(1), literal(1)), term(name), size)
										: ifExpr(eq(literal(1), literal(0)), size, term(name)),
								},
							},
							{
								...calculatedColumn(detail, "Visit", term(literal("Unused")), {
									notOnList: true,
									visibleInList: false,
								}),
								searchResultCalculation: {
									// Ben's Details would fail. His list row must still open.
									expression: ifExpr(
										zoe,
										concat(term(literal("Visit ")), term(name)),
										{
											kind: "call",
											fn: "count-selected",
											args: [term(literal(5))],
										},
									),
								},
							},
						],
						listColumnOrder: [rank, row, detail],
						detailColumnOrder: [rank, row, detail],
						searchInputs: [
							simpleSearchInputDef(prompt, "name", "Name", "text", "case_name"),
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
		// An Advanced form chooses a restored case without running the
		// Search that supplies this same list on a Basic entry.
		const doc = inline
			? editDoc(base, (draft) => {
					draft.modules[draft.moduleOrder[0]].heldKind = "advanced";
				})
			: base;
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		const [moduleUuid] = verdict.nextDoc.moduleOrder;
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		await h.seedAppWithBlueprint(verdict.nextDoc, {
			id: APP,
			owner: ACTOR,
			projectId: PROJECT,
		});
		const saved = await setPreviewSearchSettings(
			{ appId: APP, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
		);
		if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
		const scope = { appId: APP, projectId: PROJECT, actorUserId: ACTOR };
		let current = await startAppTest(scope, {
			requestId: "roster-start",
			expectedBlueprintSeq: 0,
			input: {
				purpose: "Check local priorities before running Search",
				platform,
				searchTarget: LOCAL,
				scenario: {
					records: [
						{ id: "ben", caseType: "patient", name: "Ben" },
						{ id: "zoe", caseType: "patient", name: "Zoe" },
					],
				},
			},
		});
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				expectedStep: current.step,
				requestId: `roster-step-${current.step}`,
				action,
			});
			return current.observation;
		};
		try {
			if (platform === "android") await step({ kind: "continue" });
			const list = await step({ kind: "menu", moduleUuid });
			expect(list).toMatchObject({
				screen: "browse",
				results: {
					rows: [
						{ case_id: "zoe", calculated: { [rank]: "A", [row]: "Zoe" } },
						{ case_id: "ben", calculated: { [rank]: "Z", [row]: "Ben" } },
					],
				},
			});
			expect(list).not.toHaveProperty([
				"results",
				"rows",
				"0",
				"calculated",
				detail,
			]);
			expect(await step({ kind: "select", caseIds: ["zoe"] })).toMatchObject({
				screen: "details",
				record: {
					calculated: { [rank]: "A", [row]: "Zoe", [detail]: "Visit Zoe" },
				},
			});
		} finally {
			await step({ kind: "finish" });
		}
	},
	15_000,
);

const detailVariants = [
	"submitted answer",
	"a count of returned records in an app on both platforms",
	"a Results-only count on Android",
	"Android Search bindings",
	"a paged Android companion lookup",
	"a calculation using two submitted fields with a value",
	"a calculation using two submitted fields with an explicit blank",
	"submitted hidden Text value",
	"submitted date",
	"submitted date range",
	"submitted dropdown choices",
	"submitted checkbox choices",
	"fixed text",
	"a Results-only answer",
	"a Results-only dropdown answer",
	"a Results-only checkbox answer",
] as const;
it.each(detailVariants)(
	"restores Search Details with %s",
	{ timeout: 15_000 },
	testSearchDetails,
);

const rosterSort = testUuid("companion-roster-order");
const rosterDisplay = testUuid("companion-roster-display");

function companionRosterColumns() {
	const name = prop("patient", "case_name");
	const names: Expression = {
		kind: "call",
		fn: "join",
		args: [
			term(literal(" | ")),
			{
				kind: "project",
				of: { kind: "cases", source: "search-results", where: [] },
				value: name,
			},
		],
	};
	// The first visible field supplies the list order. Put Person 4 first
	// in the unfiltered list, independently of the companion's ranking.
	return [
		{
			...calculatedColumn(rosterSort, "Priority", term(literal("Local"))),
			searchResultCalculation: {
				expression: concat(
					ifExpr(
						eq(name, literal("Person 4")),
						term(literal("First ")),
						term(literal("Other ")),
					),
					term(name),
					term(literal(" / ")),
					names,
				),
			},
		},
		{
			...calculatedColumn(rosterDisplay, "Roster", term(literal("Local list"))),
			searchResultCalculation: {
				expression: concat(names, term(literal(" / ")), term(name)),
			},
		},
	];
}

async function testSearchDetails(branch: (typeof detailVariants)[number]) {
	const fixed = branch === "fixed text";
	const androidList = branch === "a Results-only count on Android";
	const androidBindings = branch === "Android Search bindings";
	const companion = branch === "a paged Android companion lookup";
	const returned =
		androidList ||
		companion ||
		branch === "a count of returned records in an app on both platforms";
	const compound = branch.startsWith(
		"a calculation using two submitted fields",
	);
	const explicitBlank = branch.endsWith("with an explicit blank");
	const hidden = branch === "submitted hidden Text value";
	const range = branch === "submitted date range";
	const date = range || branch === "submitted date";
	const multiple =
		branch === "submitted dropdown choices" ||
		branch === "a Results-only dropdown answer"
			? "multi-select"
			: branch === "submitted checkbox choices" ||
					branch === "a Results-only checkbox answer"
				? "checkboxes"
				: undefined;
	const inputName = multiple ? "district" : date ? "dob" : "name";
	const birthday = "2025-03-09";
	const submitted = range
		? "__range__2025-03-01__2025-03-31"
		: date
			? birthday
			: multiple
				? "south#,#north"
				: "Asha";
	const answers: Record<string, string> = compound
		? explicitBlank
			? { [inputName]: submitted, [searchForBlankKey("district")]: "true" }
			: { [inputName]: submitted, district: "north" }
		: range
			? { "dob:from": "2025-03-01", "dob:to": "2025-03-31" }
			: { [inputName]: submitted };
	const onList = branch.startsWith("a Results-only");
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
	const label = date ? "Born on" : multiple ? "District" : "Name";
	const property = date ? "dob" : multiple ? "district" : "case_name";
	let prompt = simpleSearchInputDef(
		inputUuid,
		inputName,
		label,
		range ? "date-range" : date ? "date" : "text",
		property,
		hidden
			? {
					hidden: true,
					matching: "project-space",
					default: term(literal("Asha")),
				}
			: undefined,
	);
	if (multiple) {
		const scope = {
			projectId: PROJECT,
			actorId: actor,
			role: "owner" as const,
		};
		const table = await createLookupTable(scope, {
			name: "Districts",
			tag: "districts",
			columns: [
				{ wireName: "code", label: "Code", dataType: "text" },
				{ wireName: "label", label: "Label", dataType: "text" },
			],
		});
		const [code, wording] = table.columns;
		if (!code || !wording)
			throw new Error("The district table needs both columns.");
		await replaceLookupRows(scope, {
			tableId: table.id,
			expectedTableRevision: table.tableRevision,
			rows: [
				{ [code.id]: "north", [wording.id]: "Upper valley" },
				{ [code.id]: "south", [wording.id]: "Lower valley" },
			],
		});
		prompt = simpleSearchInputDef(
			inputUuid,
			inputName,
			label,
			multiple,
			property,
			{
				options: {
					kind: "lookup",
					tableId: table.id,
					valueColumnId: code.id,
					labelColumnId: wording.id,
				},
			},
		);
	}
	const columnUuid = testUuid("standalone-detail-column");
	const districtUuid = testUuid("standalone-detail-district");
	const district = term(searchInput(districtUuid));
	const submittedCalculation = concat(
		term(prop("patient", "case_name")),
		term(literal(" / ")),
		{ kind: "call", fn: "string", args: [term(searchInput(inputUuid))] },
		term(literal(" / ")),
		ifExpr(
			gt(count(district), literal(0)),
			{ kind: "call", fn: "string", args: [district] },
			term(literal("any district")),
		),
	);
	// Search returns two matches but only offers one on this page. This
	// calculation reads neither the submitted name nor the local row.
	const calculation = androidBindings
		? ifExpr(
				eq(prop("patient", "case_name"), literal("Asha")),
				concat({ kind: "here" }, term(literal("|")), {
					kind: "detail-language",
				}),
				count({ kind: "cases", source: "search-results", where: [] }),
			)
		: returned
			? concat(
					count({ kind: "cases", source: "search-results", where: [] }),
					term(literal(" matches")),
				)
			: compound
				? submittedCalculation
				: undefined;
	const shown = (isAnswered: boolean) => {
		if (androidBindings) return "|en";
		if (returned) return "2 matches";
		if (compound) {
			if (!isAnswered) return "Asha /  / any district";
			return explicitBlank ? "Asha / Asha / " : "Asha / Asha / north";
		}
		return fixed || !isAnswered ? "entered=[]" : `entered=[${submitted}]`;
	};
	const column = {
		...calculatedColumn(
			columnUuid,
			returned ? "Matches" : "Entered name",
			term(literal(onList && !androidList ? "" : "local row")),
			onList
				? { visibleInDetail: false }
				: calculation
					? {}
					: { notOnList: true, visibleInList: false },
		),
		...(calculation
			? { searchResultCalculation: { expression: calculation } }
			: {
					searchResultDetail: fixed
						? { text: "entered=[]" }
						: onList
							? { inputUuid, prefix: "", suffix: "", onList: true as const }
							: { inputUuid, prefix: "entered=[", suffix: "]" },
				}),
	};
	const ordinaryList = caseListConfig([{ field: "case_name", header: "Name" }]);
	const rosterColumns = companion ? companionRosterColumns() : [];
	const rosterOrder = rosterColumns.map(({ uuid }) => uuid);
	const fixture = buildDoc({
		appId,
		appSettings:
			androidBindings || companion
				? { ...NEW_APP_SETTINGS, runsOnlyOn: "android" }
				: returned
					? NEW_APP_SETTINGS
					: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [
			{
				name: "patient",
				properties: date
					? [{ name: "dob", label: proseText("Born on"), data_type: "date" }]
					: multiple || compound
						? [{ name: "district", label: "District", data_type: "text" }]
						: [],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				...(onList ? {} : { caseListMenuItem: {} }),
				// Android needs the response before it opens the list.
				caseSearchConfig:
					returned || androidBindings ? { formsReadSearch: true } : {},
				caseListConfig: {
					columns: [...rosterColumns, ...ordinaryList.columns, column],
					listColumnOrder: [
						...rosterOrder,
						...ordinaryList.listColumnOrder,
						columnUuid,
					],
					detailColumnOrder: [
						columnUuid,
						...ordinaryList.detailColumnOrder,
						...rosterOrder,
					],
					...(companion && {
						deviceLookup: {
							action: "org.example.MATCH",
							label: "Match",
							resultHeading: "Match",
							resultProperty: "case_name",
							extras: [{ name: "purpose", value: "Visit" }],
							responses: ["match"],
						},
					}),
					searchInputs: [
						prompt,
						...(compound
							? [
									simpleSearchInputDef(
										districtUuid,
										"district",
										"District",
										"text",
										"district",
										{ allowBlank: true },
									),
								]
							: []),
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
	const doc = editDoc(fixture, (draft) => {
		draft.localization = {
			sourceLanguage: "eng" as const,
			defaultLanguage: "eng" as const,
			languageOrder: ["eng", "spa"] as ("eng" | "spa")[],
			wireCodes: { eng: "en", spa: "es" },
			translations: { spa: {} },
		};
	});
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
				properties: date
					? { dob: birthday }
					: multiple || compound
						? { district: explicitBlank ? "" : "north" }
						: {},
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
		...(androidList || androidBindings || companion
			? androidDevice()
			: webAppsDevice()),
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
	const countReceipts = async () =>
		(
			await sql<{
				count: number;
			}>`SELECT COUNT(*)::int AS count FROM form_opening_data
			WHERE session_id = ${sessionId}`.execute(h.db())
		).rows[0].count;
	if (onList) {
		const before = await countReceipts();
		for (const [inputValues, expected] of [
			[answers, androidList ? "2 matches" : submitted],
			[{}, androidList ? "2 matches" : ""],
		] as const) {
			const result = await loadCasesAction({
				...request,
				...(!androidList && { searchSubmission: crypto.randomUUID() }),
				inputValues,
			});
			expect(result).toMatchObject({
				kind: "rows",
				searchMatchCount: 2,
				rows: [{ calculated: { [columnUuid]: expected } }],
			});
			expect(result).not.toHaveProperty("resultReceipt");
			expect(result).not.toHaveProperty("resultDetailReceipt");
		}
		if (androidList) {
			const keyed = await loadCasesAction({ ...request, caseIds: ["one"] });
			expect(keyed).toMatchObject({
				kind: "rows",
				rows: [{ case_id: "one", calculated: { [columnUuid]: "local row" } }],
			});
		}
		expect(await countReceipts()).toBe(before);
		return;
	}

	const fix = {
		latitude: 40,
		longitude: -74,
		altitude: 12.349,
		accuracy: 7.999,
	};
	const run = async (
		inputValues: Record<string, string>,
		viewerLocation?: typeof fix,
	) => {
		const submission = crypto.randomUUID();
		const previewRun = crypto.randomUUID();
		const runScope = { previewRun };
		const results = await loadCasesAction({
			...request,
			...runScope,
			searchSubmission: submission,
			inputValues,
			viewerLocation,
		});
		expect(results).toMatchObject({ kind: "rows", searchMatchCount: 2 });
		if (
			results.kind !== "rows" ||
			!results.resultDetailReceipt ||
			!results.rows[0]
		)
			throw new Error("The Results page did not offer a signed case.");
		expect(results.rows[0].calculated[columnUuid]).toBe(
			viewerLocation
				? "40.0 -74.0 12.34 7.99|en"
				: calculation
					? shown(Object.keys(inputValues).length > 0)
					: "local row",
		);
		return {
			chosen: results.rows[0].case_id,
			resultReceipt: results.resultReceipt,
			opening: {
				...runScope,
				submission,
				receipt: results.resultDetailReceipt,
			},
		};
	};
	const reopen = (
		caseId: string,
		opening?: SearchResultDetailOpening,
		options: {
			includeHeld?: boolean;
			wireLanguage?: string;
			viewerLocation?: typeof fix;
		} = {},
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
			options.viewerLocation ?? null,
			{ ...device, appLanguage: options.wireLanguage ?? device.appLanguage },
			{ [inputName]: date ? "2024-11-03" : "edited draft" },
			options.wireLanguage === "es" ? "spa" : "eng",
			undefined,
			opening,
		);
	if (companion) {
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic companion page");
		await sql`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
			SELECT ${appId}, ${PROJECT}, 'person-' || n, 'patient', 'Person ' || n, 'open', ${actor}, '{}'::jsonb
			FROM generate_series(3,60) AS n`.execute(h.db());
		const lookup = config?.deviceLookup;
		if (!lookup) throw new Error("The Search has no companion lookup.");
		const previewRun = testUuid("android-companion-page");
		const command = { kind: "search", module: moduleUuid } as const;
		const frame = await androidCompanionListFrame(
			...androidCompanionListFrameTexts(
				moduleUuid,
				undefined,
				undefined,
				lookup,
				command,
			),
		);
		const reply = async (keys: string[]) => {
			const callout = await createAndroidPreviewCallout(
				{
					appId,
					projectId: PROJECT,
					actorId: actor,
					sessionId,
					previewRun,
					frame,
				},
				{
					kind: "case-list",
					protocol: ANDROID_COMPANION_VERSION,
					action: lookup.action,
					extras: [["purpose", "Visit"]],
					responseKeys: lookup.responses,
				},
				moduleUuid,
			);
			const claim = await claimAndroidPreviewCallout(callout.claim);
			if (!claim) throw new Error("The companion could not claim the lookup.");
			expect(
				await completeAndroidPreviewCallout(claim.reply, {
					kind: "case-list",
					matches: keys.map((key, rank) => ({
						key,
						strength: rank === 0 ? "strong" : rank === 1 ? "medium" : "weak",
					})),
				}),
			).toBe(true);
			return callout.id;
		};
		const submission = crypto.randomUUID();
		const search = {
			...request,
			previewRun,
			searchSubmission: submission,
			inputValues: {},
		};
		// The inline Search still supplies a form. An empty companion
		// page cannot authorize Details for any of the returned cases.
		const before = await countReceipts();
		const empty = await loadCasesAction({
			...search,
			androidLookupCommand: command,
			androidLookupReceipt: await reply(["Absent"]),
			androidLookupDisplay: "matches",
		});
		expect(empty).toMatchObject({ kind: "empty" });
		expect(empty).toHaveProperty("resultReceipt", expect.any(String));
		expect(empty).not.toHaveProperty("resultDetailReceipt");
		expect(await countReceipts()).toBe(before + 1);

		// The companion orders three matches. Only the second is on the page.
		const ranked = {
			...search,
			androidLookupCommand: command,
			androidLookupReceipt: await reply(["Person 60", "Person 4", "Person 30"]),
		};
		const page = await loadCasesAction({
			...ranked,
			androidLookupDisplay: "matches",
			page: { offset: 1, limit: 1 },
		});
		if (
			page.kind !== "rows" ||
			!page.resultDetailReceipt ||
			!page.resultReceipt
		)
			throw new Error(JSON.stringify(page));
		// The form has an independent read of the original Search order.
		// Include both copies of Asha and every name outside the three matches.
		const kept = await loadSearchResultsSnapshotAction({
			...search,
			resultReceipt: page.resultReceipt,
		});
		if (kept.kind !== "data") throw new Error(JSON.stringify(kept));
		const names = kept.snapshot.rows.map((row) => row.case_name);
		expect([...names].sort()).toEqual(
			[
				"Asha",
				"Asha",
				...Array.from({ length: 58 }, (_, i) => `Person ${i + 3}`),
			].sort(),
		);
		const roster = names.join(" | ");
		expect(roster.length).toBeGreaterThan(128);
		const cells = {
			[columnUuid]: "60 matches",
			[rosterSort]: `First Person 4 / ${roster}`,
			[rosterDisplay]: `${roster} / Person 4`,
		};
		const visible = {
			case_id: "person-4",
			calculated: { ...cells, "android-callout-strength": "medium" },
		};
		expect(page).toMatchObject({
			totalCount: 3,
			pageOffset: 1,
			searchMatchCount: 60,
			rows: [visible],
		});
		expect(
			await loadCasesAction({ ...ranked, androidLookupDisplay: "all" }),
		).toMatchObject({ kind: "rows", totalCount: 60, rows: [visible] });
		const opening = {
			previewRun,
			submission,
			receipt: page.resultDetailReceipt,
		};
		const context = await resolveAuthorizedPreviewContext({
			appId,
			required: "view",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready") throw new Error("Missing companion session.");
		const details = await readKeptSearchResultDetailFrame(
			{ appId, moduleUuid, caseType: "patient", previewRun, submission },
			context,
			opening.receipt,
			"person-4",
		);
		expect(details?.visibleCaseIds).toEqual(["person-4"]);
		expect(details?.resultInstanceReceipt).toBe(page.resultReceipt);
		// Details must still read the original roster after a case changes
		// outside both this page and the companion's matches.
		await store.update({
			appId,
			caseId: "person-3",
			patch: { case_name: "Renamed after Search" },
		});
		expect(await reopen("person-4", opening)).toMatchObject({
			kind: "row",
			row: { case_id: "person-4", calculated: cells },
		});
		for (const id of ["person-60", "person-30", "person-3"]) {
			expect(await reopen(id, opening)).toMatchObject({ kind: "error" });
		}
		return;
	}
	const answered = await run(answers, androidBindings ? fix : undefined);
	const unanswered = await run({});
	expect(await reopen(answered.chosen, answered.opening)).toMatchObject({
		kind: "row",
		row: {
			calculated: {
				[columnUuid]: shown(true),
			},
		},
	});

	if (androidBindings) {
		// Search keeps the row it offered even if that case changes later.
		await store.update({
			appId,
			caseId: answered.chosen,
			patch: { case_name: "Changed after Search" },
		});
	}
	const translated = await reopen(answered.chosen, answered.opening, {
		wireLanguage: "es",
		...(androidBindings && { viewerLocation: { ...fix, latitude: 41 } }),
	});
	if (translated.kind !== "row") throw new Error(JSON.stringify(translated));
	expect(translated).toMatchObject({
		kind: "row",
		row: {
			case_name: "Asha",
			calculated: {
				[columnUuid]: androidBindings
					? "41.0 -74.0 12.34 7.99|es"
					: shown(true),
			},
		},
	});
	if (androidBindings) {
		// Only Details can reopen this response after a language change.
		const form = {
			...request,
			searchSubmission: answered.opening.submission,
			resultReceipt: answered.resultReceipt,
		};
		expect(await loadSearchResultsSnapshotAction(form)).toMatchObject({
			kind: "data",
		});
		expect(
			await loadSearchResultsSnapshotAction({
				...form,
				device: { ...device, appLanguage: "es" },
			}),
		).toMatchObject({ kind: "invalid-search" });
	}
	expect(await reopen(unanswered.chosen, unanswered.opening)).toMatchObject({
		kind: "row",
		row: { calculated: { [columnUuid]: shown(false) } },
	});
	expect(
		await reopen(answered.chosen, {
			...answered.opening,
			previewRun: unanswered.opening.previewRun,
		}),
	).toMatchObject({ kind: "error" });
	expect(await reopen(answered.chosen)).toMatchObject({
		kind: "row",
		row: { calculated: { [columnUuid]: fixed ? "entered=[]" : "local row" } },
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
	expect(empty).not.toHaveProperty("resultDetailReceipt");
	if (returned || androidBindings) {
		// Only the inline form can reopen this empty response.
		expect(empty).toHaveProperty("resultReceipt", expect.any(String));
		expect(await countReceipts()).toBe(beforeEmpty + 1);
	} else {
		expect(empty).not.toHaveProperty("resultReceipt");
		expect(await countReceipts()).toBe(beforeEmpty);
	}

	await sql`INSERT INTO parked_case_values
		(app_id, case_id, case_type, property, original_value, reason)
		VALUES (${appId}, ${answered.chosen}, 'patient', 'old_value', '"held"'::jsonb, 'fixture hold')`.execute(
		h.db(),
	);
	expect(
		await reopen(answered.chosen, undefined, { includeHeld: true }),
	).toMatchObject({
		kind: "row",
		row: { case_name: androidBindings ? "Changed after Search" : "Asha" },
	});
	expect(
		await reopen(answered.chosen, answered.opening, { includeHeld: true }),
	).toEqual({ kind: "missing" });
	if (androidBindings) {
		// Expiring only the English response invalidates the Spanish Details.
		await sql`UPDATE form_opening_data SET expires_at = now() - interval '1 second'
			WHERE session_id = ${sessionId} AND content_sha256 = ${answered.resultReceipt}`.execute(
			h.db(),
		);
		expect(
			await reopen(answered.chosen, answered.opening, { wireLanguage: "es" }),
		).toEqual({
			kind: "error",
			message:
				"This Search result is no longer available. You can run Search again.",
		});
	}
}

it.each([
	{
		widget: "text",
		fixture: "related-search-detail-prompt",
		property: "village",
		answer: "north",
		other: "south",
		hidden: false,
	},
	{
		widget: "select",
		fixture: "related-search-detail-lookup-prompt",
		property: "district",
		answer: "d1",
		other: "d2",
		hidden: false,
	},
	{
		widget: "multi-select",
		fixture: "related-search-detail-multi-select-prompt",
		property: "district",
		answer: "d2#,#d1",
		other: "different",
		hidden: false,
	},
	{
		widget: "checkboxes",
		fixture: "related-search-detail-checkboxes-prompt",
		property: "district",
		answer: "d2#,#d1",
		other: "different",
		hidden: false,
	},
	{
		widget: "text",
		fixture: "physical-related-prompt-compound-text",
		property: "village",
		answer: "north",
		other: "south",
		hidden: false,
	},
	{
		widget: "multi-select",
		fixture: "physical-related-prompt-compound-multi-select",
		property: "district",
		answer: "d2#,#d1",
		other: "different",
		hidden: false,
	},
	{
		widget: "select",
		fixture: "hidden-select1-choice-results",
		property: "district",
		answer: "d1",
		other: "d1",
		hidden: true,
	},
	{
		widget: "multi-select",
		fixture: "hidden-select-choice-results",
		property: "district",
		answer: "d1#,#d2",
		other: "d1",
		hidden: true,
	},
	{
		widget: "checkboxes",
		fixture: "hidden-checkbox-choice-results",
		property: "district",
		answer: "d1#,#d2",
		other: "d1",
		hidden: true,
	},
] as const)(
	"keeps the submitted prompt in signed Search Details ($fixture)",
	async ({ widget, fixture, property, answer, other, hidden }) => {
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${fixture}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const appId = `signed-${fixture}`;
		const original = editDoc(reading.doc, (draft) => {
			draft.appId = appId;
		});
		const [moduleUuid] = original.moduleOrder;
		const config = original.modules[moduleUuid].caseListConfig;
		const column = config?.columns.find(
			(item) =>
				item.kind === "calculated" &&
				item.notOnList &&
				(item.searchResultCalculation ||
					(item.searchResultDetail && "inputUuid" in item.searchResultDetail)),
		);
		if (column?.kind !== "calculated")
			throw new Error("The HQ detail must read the submitted village prompt.");
		const compound = column.searchResultCalculation;
		const plain = column.searchResultDetail;
		const prompt = config?.searchInputs.find(
			(item) =>
				item.kind === "simple" &&
				(compound === undefined && plain && "inputUuid" in plain
					? plain.inputUuid === item.uuid
					: item.property === property && item.via?.kind === "ancestor"),
		);
		const namePrompt = config?.searchInputs?.[0];
		if (prompt?.kind !== "simple" || namePrompt?.kind !== "simple" || !config) {
			throw new Error(
				"Expected the client's name and related village prompts.",
			);
		}
		expect(prompt.property).toBe(property);
		expect(prompt.type).toBe(widget);
		expect(prompt.hidden === true).toBe(hidden);
		const lookup = reading.lookup;
		const admittedLookup = await seedRetainedDistricts(lookup);
		const edit = mutationCommitVerdict(
			original,
			[
				{
					kind: "updateColumn",
					moduleUuid,
					uuid: column.uuid,
					column: {
						kind: column.kind,
						header: column.header,
						expression: column.expression,
						...(compound !== undefined && {
							searchResultCalculation: {
								...compound,
								expression: mapExpressionAst(compound.expression, {
									mapExpression: (node) =>
										node.kind === "term" &&
										node.term.kind === "literal" &&
										node.term.value === " Entered ["
											? term(literal(" Searched ["))
											: undefined,
								}),
							},
						}),
						...(plain &&
							"inputUuid" in plain && {
								searchResultDetail: { ...plain, prefix: "Searched [" },
							}),
					},
				},
			],
			{ kind: "available", ...admittedLookup, projectId: PROJECT },
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		const doc = edit.nextDoc;
		const editedConfig = doc.modules[moduleUuid].caseListConfig;
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		await h.seedAppWithBlueprint(doc, {
			id: appId,
			owner: ACTOR,
			projectId: PROJECT,
		});
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.applySchemaChange({
			appId,
			caseType: "client",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const workerName = "Search details witness";
		await sql`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES (${appId},${PROJECT},'detail-parent','household','Upper village','open',${ACTOR},${JSON.stringify({ [property]: answer.split("#,#").at(-1) })}::jsonb),
		(${appId},${PROJECT},'detail-client','client',${workerName},'open',${ACTOR},${JSON.stringify({ [property]: other, last_visit: "2025-01-01" })}::jsonb)`.execute(
			h.db(),
		);
		await sql`INSERT INTO case_indices(case_id,ancestor_id,identifier,relationship,depth,target_case_type)
		VALUES ('detail-client','detail-parent','parent','child',1,'household')`.execute(
			h.db(),
		);
		const saved = await setPreviewSearchSettings(
			{ appId, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{
				maximum: 500,
				propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
			},
		);
		if (saved.kind !== "saved")
			throw new Error("Could not configure Preview Search.");
		const device = {
			...webAppsDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
			},
		};
		const blueprint = toRscSerializableDoc(doc);
		const previewRun = crypto.randomUUID();
		const submission = crypto.randomUUID();
		let inputValues: Record<string, string> = { [namePrompt.name]: workerName };
		if (hidden) {
			const session = previewSessionValues(
				previewAsMe({ id: ACTOR, name: "Amara", email: "amara@dimagi.com" }),
				device,
			);
			const environment = {
				doc,
				moduleUuid,
				lookup: previewLookupData({
					definitions: admittedLookup.definitions,
					rowsByTable: admittedLookup.rowsByTable,
					projectRevision: "1",
				}),
			};
			const inputs = config.searchInputs;
			const opened = webSearchOpeningState(
				inputs,
				openSearchRunState(moduleUuid, inputs, session, environment),
			);
			const answers = new Map(opened.draft);
			answers.set(namePrompt.name, workerName);
			const sent = changeSearchRunDraft(opened, opened, answers, true);
			expect(sent.submitted.get(prompt.name)).toBe(answer);
			inputValues = Object.fromEntries(sent.submitted);
		} else {
			inputValues[prompt.name] = answer;
		}
		const results = await loadCasesAction({
			appId,
			moduleUuid,
			caseType: "client",
			blueprint,
			caseListConfig: editedConfig,
			search: true,
			previewRun,
			searchSubmission: submission,
			device,
			inputValues,
			page: { offset: 0, limit: 10 },
		});
		if (results.kind !== "rows" || !results.resultReceipt)
			throw new Error(JSON.stringify(results));
		expect(results.rows.map(({ case_id }) => case_id)).toEqual([
			"detail-client",
		]);
		if (hidden) {
			const listColumn = config.columns.find(
				(item) =>
					item.kind === "calculated" &&
					item.searchResultDetail &&
					"onList" in item.searchResultDetail &&
					item.searchResultDetail.onList,
			);
			if (!listColumn) throw Error("The HQ form needs a Results column");
			expect(results.rows[0].calculated[listColumn.uuid]).toBe(
				`Choices [${answer}]`,
			);
		}
		const detail = await loadCaseDataAction(
			appId,
			"client",
			"detail-client",
			1,
			editedConfig,
			undefined,
			undefined,
			undefined,
			undefined,
			true,
			undefined,
			blueprint,
			moduleUuid,
			true,
			undefined,
			device,
			{ [prompt.name]: "edited draft" },
			undefined,
			undefined,
			{ previewRun, submission, receipt: results.resultReceipt },
		);
		expect(detail).toMatchObject({
			kind: "row",
			row: {
				calculated: {
					[column.uuid]: `${compound ? `${workerName} ` : ""}Searched [${answer}]`,
				},
			},
		});
	},
	20_000,
);

async function seedRetainedDistricts(
	lookup: Extract<LaneReading, { kind: "read" }>["lookup"],
) {
	const districts = lookup?.definitions.find(({ tag }) => tag === "districts");
	if (!lookup || !districts?.hq) {
		throw new Error(
			"Expected the HQ app's district table alongside its Search prompts.",
		);
	}
	const rows = lookup.rowsByTable.get(districts.id);
	if (!rows) throw new Error("Expected retained district lookup rows.");
	const content = {
		fields: districts.columns.map(({ wireName }) => wireName),
		rows: rows.map(({ values }) =>
			Object.fromEntries(
				districts.columns.flatMap(({ id, wireName }) => {
					const cell = values[id];
					return typeof cell === "string" ? [[wireName, cell]] : [];
				}),
			),
		),
	};
	const origin = {
		...districts.hq,
		canonical: {
			fields: content.fields.map((name) => ({ name })),
			digest: canonicalJsonDigest(content),
		},
	};
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await h
		.db()
		.transaction()
		.execute(async (tx) => {
			const scope = await authorizeLookupWriteInTransaction(
				tx,
				{ actorId: ACTOR, projectId: PROJECT },
				"edit",
			);
			await createManagedLookupTablesInTransaction(
				tx,
				scope,
				[
					{
						binding: {
							tag: districts.tag,
							tableId: districts.id,
							columns: Object.fromEntries(
								districts.columns.map(({ id, wireName }) => [wireName, id]),
							),
						},
						name: districts.name,
						content,
						origin,
					},
				],
				new Date(origin.broughtInAt),
			);
		});
	return lookup;
}

it.each([
	{
		shape: "lookup-row-wildcard",
		choices: [
			{ label: "Lower valley", value: "d2" },
			{ label: "Upper valley", value: "d1" },
		],
	},
	{
		shape: "lookup-value-wildcard",
		choices: [{ label: "d2", value: "d2" }],
	},
	{
		shape: "search-input-collection",
		choices: [{ label: "seed", value: "d2" }],
	},
	{
		shape: "case-write",
		choices: [
			{ label: "Lower valley", value: "d2" },
			{ label: "Upper valley", value: "d1" },
		],
	},
])(
	"searches real cases from the HQ $shape choices after a Nova edit",
	async ({ shape, choices }) => {
		const writesVisit = shape === "case-write";
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/search-choice-${shape}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const lookup = await seedRetainedDistricts(reading.lookup);
		const appId = `signed-search-choice-${shape}`;
		const original = editDoc(reading.doc, (draft) => {
			draft.appId = appId;
		});
		const [moduleUuid] = original.moduleOrder;
		const prompt = original.modules[
			moduleUuid
		].caseListConfig?.searchInputs.find((input) => input.name === "district");
		if (!prompt || !("options" in prompt) || prompt.options.kind !== "query")
			throw new Error(
				"The HQ Search field should keep a calculated choice source.",
			);
		const { uuid, ...searchInput } = prompt;
		const label = "District for this visit";
		const edit = mutationCommitVerdict(
			original,
			[
				{
					kind: "updateSearchInput",
					moduleUuid,
					uuid,
					searchInput: { ...searchInput, label },
				},
				...(writesVisit
					? [
							{
								kind: "renameModule" as const,
								uuid: moduleUuid,
								newId: "Clients with device choices",
							},
						]
					: []),
			],
			{ kind: "available", ...lookup, projectId: PROJECT },
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		const doc = edit.nextDoc;
		const config = doc.modules[moduleUuid].caseListConfig;
		if (!config) throw new Error("The imported list has no Search settings.");
		expect(config.searchInputs.find((input) => input.uuid === uuid)).toEqual({
			...prompt,
			label,
		});

		vi.stubEnv(
			"BETTER_AUTH_SECRET",
			"synthetic calculated search choice secret",
		);
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
	VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		await h.seedAppWithBlueprint(doc, {
			id: appId,
			owner: ACTOR,
			projectId: PROJECT,
		});
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.applySchemaChange({
			appId,
			caseType: "client",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		for (const [id, district] of [
			["selected-district-client", "d2"],
			["other-district-client", "d1"],
		]) {
			await store.insert({
				appId,
				row: {
					case_id: id,
					case_type: "client",
					case_name: "Amina",
					status: "open",
					properties: {
						district,
						last_visit: "2025-01-01",
						...(writesVisit && { visit_note: "Original" }),
					},
				},
			});
		}
		const saved = await setPreviewSearchSettings(
			{ appId, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{
				maximum: 500,
				propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
			},
		);
		if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
		const device = {
			...webAppsDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
			},
		};
		const session = previewSessionValues(
			previewAsMe({ id: ACTOR, name: "Amara", email: "amara@dimagi.com" }),
			device,
		);
		const environment = {
			doc,
			moduleUuid,
			lookup: previewLookupData({
				definitions: lookup.definitions,
				rowsByTable: lookup.rowsByTable,
				projectRevision: "1",
			}),
		};
		const inputs = config.searchInputs;
		const opened = webSearchOpeningState(
			inputs,
			openSearchRunState(moduleUuid, inputs, session, environment),
		);
		const draft = new Map(opened.draft).set(prompt.name, "d2");
		const refreshed = refreshSearchChoices(inputs, draft, session, environment);
		expect(
			refreshed.choices
				.get(uuid)
				?.map(({ label, value }) => ({ label, value })),
		).toEqual(choices);
		const searched = changeSearchRunDraft(
			opened,
			opened,
			refreshed.answers,
			true,
		);
		expect(searched.submitted.get(prompt.name)).toBe("d2");
		const blueprint = toRscSerializableDoc(doc);
		const previewRun = crypto.randomUUID();
		const result = await loadCasesAction({
			appId,
			moduleUuid,
			caseType: "client",
			blueprint,
			caseListConfig: config,
			search: true,
			previewRun,
			searchSubmission: crypto.randomUUID(),
			device,
			inputValues: Object.fromEntries(searched.submitted),
			page: { offset: 0, limit: 10 },
		});
		if (result.kind !== "rows") throw new Error(JSON.stringify(result));
		expect(result.rows.map(({ case_id }) => case_id)).toEqual([
			"selected-district-client",
		]);
		const [, form] = doc.formOrder[moduleUuid];
		const entry = crypto.randomUUID();
		const digest = await blueprintRevisionDigest(doc);
		const opening = await readFormOpeningAction(
			{
				app: appId,
				module: moduleUuid,
				form,
				run: previewRun,
				entry,
				bound: ["selected-district-client"],
				blueprintDigest: digest,
			},
			device,
		);
		expect(opening).toMatchObject({
			kind: "opening",
			projection: {
				complete: true,
				primaryCaseIds: ["selected-district-client"],
			},
			evidence: { signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
		});
		if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
		const snapshot = restoreOpeningCases(opening.projection.cases);
		expect(snapshot.rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					case_id: "selected-district-client",
					properties: expect.objectContaining({ district: "d2" }),
				}),
			]),
		);
		if (!writesVisit) return;
		const selected = snapshot.rows.find(
			({ case_id }) => case_id === "selected-district-client",
		);
		if (!selected)
			throw new Error("The signed opening omitted the selected client.");
		const authorized = await resolveAuthorizedPreviewContext({
			appId,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorized.kind !== "ready")
			throw new Error(JSON.stringify(authorized));
		const documents = createBlueprintDocStore();
		documents.getState().load(doc);
		const controller = new EngineController();
		const note = "Follow-up from the republished app";
		try {
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorized.identity);
			controller.setDocStore(documents);
			const faults: unknown[] = [];
			controller.setFaultReporter((_, error) => faults.push(error));
			await controller.activateFormAsync(form, undefined, snapshot, undefined, {
				appId,
				boundCases: [previewCaseChoiceOf(selected)],
				menuSelections: {},
				openedEntryKey: entry,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(await controller.setValueAtAsync("/data/visit_note", note)).toBe(
				true,
			);
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: [selected.case_id] },
				entry,
			);
			if (faults.length) throw faults[0];
			if (!ready) throw new Error("Preview did not prepare the visit.");
			const submitted = await submitFormAction(
				{
					...ready.mutation,
					formOpening: {
						run: previewRun,
						module: moduleUuid,
						evidence: opening.evidence,
					},
				},
				appId,
				digest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				previewRun,
			);
			expect(submitted.kind, JSON.stringify(submitted)).toBe("followup");
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
		const effects =
			await sql`SELECT case_id, properties->>'visit_note' AS note FROM cases
			WHERE app_id=${appId} AND project_id=${PROJECT} AND case_type='client' ORDER BY case_id`.execute(
				h.db(),
			);
		expect(effects.rows).toEqual([
			{ case_id: "other-district-client", note: "Original" },
			{ case_id: "selected-district-client", note },
		]);
	},
	20_000,
);

it.each([
	[1, false],
	[50, false],
	[1, true],
] as const)(
	"keeps submitted prompts in signed Search Details after a Nova edit (%s results, Search-only Details %s)",
	async (pageSize, searchOnly) => {
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${
					searchOnly
						? "search-only-details-calculation"
						: "compound-search-result-calculation"
				}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const lookup = await seedRetainedDistricts(reading.lookup);
		const appId = `signed-compound-search-calculation-${pageSize}-${searchOnly}`;
		const suffix = pageSize === 50 ? ` ${"x".repeat(6200)}` : "";
		const original = editDoc(reading.doc, (draft) => {
			draft.appId = appId;
		});
		const [moduleUuid] = original.moduleOrder;
		const source = original.modules[moduleUuid].caseListConfig;
		const detail = source?.columns.find(
			(column) =>
				column.kind === "calculated" && column.header === "Search inputs",
		);
		const short = source?.columns.find(
			(column) =>
				column.kind === "calculated" &&
				column.visibleInList !== false &&
				column.notOnList !== true &&
				column.searchResultCalculation?.searchOnly,
		);
		if (
			detail?.kind !== "calculated" ||
			short?.kind !== "calculated" ||
			detail.searchResultCalculation?.expression.kind !== "concat"
		)
			throw new Error(
				"The retained app needs its original Results and Details calculations.",
			);
		expect(detail.searchResultCalculation.searchOnly === true).toBe(searchOnly);
		const [row, separator, ...rest] =
			detail.searchResultCalculation.expression.parts;
		expect(separator).toEqual(term(literal(": ")));
		const edit = mutationCommitVerdict(
			original,
			[
				{
					kind: "updateColumn",
					moduleUuid,
					uuid: detail.uuid,
					column: {
						kind: "calculated",
						header: detail.header,
						expression: detail.expression,
						searchResultCalculation: {
							expression: concat(
								row,
								term(literal(" / ")),
								...rest,
								...(suffix ? [term(literal(suffix))] : []),
							),
							...(searchOnly && { searchOnly: true }),
						},
					},
				},
			],
			{ kind: "available", ...lookup, projectId: PROJECT },
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		const doc = edit.nextDoc;
		const config = doc.modules[moduleUuid].caseListConfig;
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "updatedAt")
	VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now())`.execute(
			h.db(),
		);
		await h.seedAppWithBlueprint(doc, {
			id: appId,
			owner: ACTOR,
			projectId: PROJECT,
		});
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.applySchemaChange({
			appId,
			caseType: "client",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		await store.insert({
			appId,
			row: {
				case_id: "compound-search-client",
				case_type: "client",
				case_name: "Two Search inputs",
				properties: {
					village: "north",
					district: "d1",
					last_visit: "2025-01-01",
				},
			},
		});
		if (pageSize > 1)
			await sql`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
		SELECT ${appId}, ${PROJECT}, 'compound-page-' || n, 'client', 'Two Search inputs', 'open', ${ACTOR},
			'{"village":"north","district":"d1","last_visit":"2025-01-01"}'::jsonb
		FROM generate_series(1, ${pageSize - 1}) AS series(n)`.execute(h.db());
		const saved = await setPreviewSearchSettings(
			{ appId, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{
				maximum: 500,
				propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
			},
		);
		if (saved.kind !== "saved")
			throw new Error("Could not configure Preview Search.");
		const device = {
			...webAppsDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
			},
		};
		const blueprint = toRscSerializableDoc(doc);
		for (const district of [undefined, "d1"]) {
			const submission = crypto.randomUUID(),
				previewRun = crypto.randomUUID();
			const list = await loadCasesAction({
				appId,
				moduleUuid,
				caseType: "client",
				blueprint,
				caseListConfig: config,
				search: true,
				previewRun,
				searchSubmission: submission,
				device,
				inputValues: {
					client_name: "Two Search inputs",
					village: "north",
					...(district && { district }),
				},
				page: { offset: 0, limit: pageSize },
			});
			if (list.kind !== "rows" || !list.resultReceipt)
				throw new Error(JSON.stringify(list));
			const expected = district ?? "any district";
			expect(list.rows).toHaveLength(pageSize);
			expect(
				list.rows.find(({ case_id }) => case_id === "compound-search-client"),
			).toMatchObject({
				calculated: { [short.uuid]: `Two Search inputs: north: ${expected}` },
			});
			await store.update({
				appId,
				caseId: "compound-search-client",
				patch: { case_name: "Renamed after Search" },
			});
			const opened = await loadCaseDataAction(
				appId,
				"client",
				"compound-search-client",
				0,
				config,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				blueprint,
				moduleUuid,
				true,
				undefined,
				device,
				{ district: "changed after Search", village: "changed after Search" },
				undefined,
				undefined,
				{ previewRun, submission, receipt: list.resultReceipt },
			);
			expect(opened).toMatchObject({
				kind: "row",
				row: {
					calculated: {
						[detail.uuid]: `Two Search inputs / north: ${expected}${suffix}`,
					},
				},
			});
			await store.update({
				appId,
				caseId: "compound-search-client",
				patch: { case_name: "Two Search inputs" },
			});
		}
	},
	25_000,
);

it.each([
	["default-visible", "Seeded on entry", "Seeded on entry"],
	["default-hidden", "Seeded on entry", "Seeded on entry"],
	["default-empty", "", "Present"],
	["standalone-result-count", "", "1"],
	["standalone-result-record", "", "Default Search client"],
	[
		"standalone-result-order",
		"",
		"Another client → Input occurrence witness → 0 / Another client → Input occurrence witness / 2.5–7 / Input occurrence witness",
	],
] as const)(
	"keeps a pinned Search calculation in signed Details (%s)",
	async (scenario, value, observed) => {
		const readsRoster = scenario.startsWith("standalone-");
		const orderedRoster = scenario === "standalone-result-order";
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${scenario}-search-result-calculation.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const lookup = await seedRetainedDistricts(reading.lookup);
		const appId = `signed-${scenario}-calculation`;
		const original = editDoc(reading.doc, (draft) => {
			draft.appId = appId;
		});
		const [moduleUuid] = original.moduleOrder;
		const column = original.modules[moduleUuid].caseListConfig?.columns.find(
			(candidate) =>
				candidate.kind === "calculated" &&
				candidate.header === "Submitted village",
		);
		if (column?.kind !== "calculated" || !column.searchResultCalculation)
			throw new Error(
				"The HQ editor must supply the default Search calculation.",
			);
		const changed = mutationCommitVerdict(
			original,
			[
				{
					kind: "updateColumn",
					moduleUuid,
					uuid: column.uuid,
					column: {
						kind: column.kind,
						header: readsRoster ? "Search calculation checked" : column.header,
						expression: column.expression,
						searchResultCalculation: {
							...column.searchResultCalculation,
							expression: readsRoster
								? column.searchResultCalculation.expression
								: concat(
										term(literal("Checked ")),
										column.searchResultCalculation.expression,
									),
						},
					},
				},
			],
			{ kind: "available", ...lookup, projectId: PROJECT },
		);
		if (!changed.ok) throw new Error(JSON.stringify(changed.findings));
		const doc = changed.nextDoc;
		const config = doc.modules[moduleUuid].caseListConfig;
		if (config === undefined) throw new Error("Missing Search configuration.");
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now())`.execute(
			h.db(),
		);
		await h.seedAppWithBlueprint(doc, {
			id: appId,
			owner: ACTOR,
			projectId: PROJECT,
		});
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.applySchemaChange({
			appId,
			caseType: "client",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		await store.insert({
			appId,
			row: {
				case_id: "default-search-client",
				case_type: "client",
				case_name: orderedRoster
					? "Input occurrence witness"
					: "Default Search client",
				properties: {
					village: orderedRoster
						? "2.5"
						: "the default must not filter this out",
					last_visit: "2025-01-01",
				},
			},
		});
		if (readsRoster) {
			await store.insert({
				appId,
				row: {
					case_id: "not-offered",
					case_type: "client",
					case_name: orderedRoster ? "Another client" : "Another case",
					properties: orderedRoster
						? { village: "7", last_visit: "2025-03-01" }
						: { village: "A different village" },
				},
			});
		}
		const saved = await setPreviewSearchSettings(
			{ appId, projectId: PROJECT },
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
		const device = {
			...webAppsDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
			},
		};
		const session = previewSessionValues(
			previewAsMe({ id: ACTOR, name: "Amara", email: "amara@dimagi.com" }),
			device,
		);
		const environment = {
			doc,
			moduleUuid,
			lookup: previewLookupData({
				definitions: lookup.definitions,
				rowsByTable: lookup.rowsByTable,
				projectRevision: "1",
			}),
		};
		const inputs = config.searchInputs;
		const opened = webSearchOpeningState(
			inputs,
			openSearchRunState(moduleUuid, inputs, session, environment),
		);
		const values = new Map([...opened.defaults, ...opened.resolveHidden(true)]);
		if (readsRoster && !orderedRoster)
			values.set("client_name", "Default Search client");
		else if (!readsRoster) expect(values.get("village")).toBe(value);
		const previewRun = crypto.randomUUID();
		const submission = crypto.randomUUID();
		const blueprint = toRscSerializableDoc(doc);
		const list = await loadCasesAction({
			appId,
			moduleUuid,
			caseType: "client",
			blueprint,
			caseListConfig: config,
			search: true,
			previewRun,
			searchSubmission: submission,
			device,
			defaultSearch: !readsRoster,
			inputValues: Object.fromEntries(values),
			page: { offset: 0, limit: 50 },
		});
		if (list.kind !== "rows" || !list.resultReceipt)
			throw new Error(
				`The default Search did not offer a result Detail: ${JSON.stringify(list)}`,
			);
		const returned = orderedRoster
			? ["default-search-client", "not-offered"]
			: ["default-search-client"];
		expect(list.rows.map(({ case_id }) => case_id).sort()).toEqual(returned);
		if (readsRoster)
			for (const caseId of returned)
				await store.update({
					appId,
					caseId,
					patch: { case_name: `Renamed ${caseId} after Search` },
				});
		const detail = await loadCaseDataAction(
			appId,
			"client",
			"default-search-client",
			0,
			config,
			undefined,
			undefined,
			undefined,
			undefined,
			true,
			undefined,
			blueprint,
			moduleUuid,
			true,
			undefined,
			device,
			{},
			undefined,
			undefined,
			{ previewRun, submission, receipt: list.resultReceipt },
		);
		expect(detail).toMatchObject({
			kind: "row",
			row: {
				calculated: {
					[column.uuid]: `${readsRoster ? "" : "Checked "}Found: ${observed}`,
				},
			},
		});
	},
	25_000,
);

it("keeps the saved address in sorted Details only for the automatic Search", {
	timeout: 20_000,
}, async () => {
	const address = testUuid("sorted-address");
	const region = testUuid("sorted-region");
	const district = testUuid("sorted-district");
	const column = testUuid("sorted-address-column");
	const presence = testUuid("sorted-district-column");
	const candidate = buildDoc({
		appId: APP,
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "district", label: "District", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseSearchConfig: { formsReadSearch: true, workflow: "skipToResults" },
				caseListConfig: {
					// A sort keeps this an ordinary calculated column. No Search-only
					// calculation supplies its value from a signed Details frame.
					columns: [
						calculatedColumn(
							column,
							"Area",
							concat(
								term(searchInput(region)),
								term(literal(" [")),
								term(searchInput(address)),
								term(literal("]")),
							),
							{ sort: { direction: "asc", priority: 0 } },
						),
						calculatedColumn(
							presence,
							"District answer",
							ifExpr(
								whenInput(searchInput(district), matchNone()),
								term(literal("missing")),
								term(literal("present")),
							),
							{ sort: { direction: "asc", priority: 1 } },
						),
					],
					searchInputs: [
						simpleSearchInputDef(
							district,
							"district",
							"District",
							"text",
							"district",
							{ allowBlank: true, default: term(literal("")) },
						),
						{
							uuid: address,
							kind: "address",
							type: "address",
							name: "home",
							label: "Home",
							savedDefault: "Market street",
							excludeFromRequest: true,
						},
						hiddenSearchInputDef(
							region,
							"region",
							"Region",
							term(literal("North")),
						),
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
	const verdict = mutationCommitVerdict(
		candidate,
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const doc = verdict.nextDoc;
	const [moduleUuid] = doc.moduleOrder;
	const menu = doc.modules[moduleUuid];
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await h.seedAppWithBlueprint(doc, {
		id: APP,
		owner: ACTOR,
		projectId: PROJECT,
	});
	const saved = await setPreviewSearchSettings(
		{ appId: APP, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
	);
	if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
	const device = {
		...webAppsDevice(),
		searchConfiguration: {
			target: LOCAL,
			revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
		},
	};
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId: APP,
		caseType: "patient",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	await store.insert({
		appId: APP,
		row: {
			case_id: "amina",
			case_type: "patient",
			case_name: "Amina",
			properties: { district: "" },
		},
	});
	const scope = { appId: APP, projectId: PROJECT, actorUserId: ACTOR };
	let current = await startAppTest(scope, {
		requestId: "sorted-address-start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Check the address on Results and Details",
			platform: "web-apps",
			searchTarget: LOCAL,
			scenario: {
				records: [
					{
						id: "amina",
						caseType: "patient",
						name: "Amina",
						properties: { district: "" },
					},
				],
			},
		},
	});
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			expectedStep: current.step,
			requestId: `sorted-address-${current.step}`,
			action,
		});
		return current.observation;
	};
	try {
		for (const mode of ["automatic", "omitted", "checked"]) {
			const automatic = mode === "automatic";
			const checked = mode === "checked";
			if (!automatic) await step({ kind: "back" });
			const results = automatic
				? await step({ kind: "menu", moduleUuid })
				: await step({
						kind: "search",
						answers: checked ? [{ name: "district:blank", value: "true" }] : [],
					});
			const calculated = {
				[column]: automatic ? "North [Market street]" : "North []",
				[presence]: mode === "omitted" ? "missing" : "present",
			};
			expect(results).toMatchObject({
				screen: "results",
				results: { rows: [{ case_id: "amina", calculated }] },
			});
			const selected = await step({ kind: "select", caseIds: ["amina"] });
			expect(selected).toMatchObject({
				screen: "details",
				record: { case_id: "amina", calculated },
			});

			// The browser and pinned tile project the same completed Search.
			// A stale picker value cannot survive a manual widget post.
			const inputValues = {
				region: "North",
				district: "",
				...(automatic && { home: "Market street" }),
				...(checked && { [searchForBlankKey("district")]: "true" }),
			};
			const listed = await loadCasesAction({
				appId: APP,
				moduleUuid,
				caseType: "patient",
				blueprint: toRscSerializableDoc(doc),
				caseListConfig: menu.caseListConfig,
				search: true,
				device,
				inputValues,
				defaultSearch: automatic,
				page: { offset: 0, limit: 10 },
			});
			expect(listed).toMatchObject({
				kind: "rows",
				rows: [{ case_id: "amina", calculated }],
			});
			const reading = pinnedTileSearchReading(menu, {
				kind: "completed",
				attempt: current.step,
				submission: crypto.randomUUID(),
				answers: { ...inputValues, home: "Market street" },
				...(automatic && { automatic: true as const }),
				matchCount: 1,
			});
			const detail = await loadCaseDataAction(
				APP,
				"patient",
				"amina",
				0,
				menu.caseListConfig,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				toRscSerializableDoc(doc),
				moduleUuid,
				true,
				undefined,
				device,
				reading?.answers,
			);
			expect(detail).toMatchObject({ kind: "row", row: { calculated } });
		}
	} finally {
		await step({ kind: "finish" });
	}
});

/* A standing Search run again for an edited app keeps its Details frame
 * again beside the new response (`keepStandingSearchAction`), so Details and
 * a pinned tile read the cases that run found. The frame kept before the
 * edit names only the cases its own run offered. */
it("keeps the Details of an inline Search again when the Search runs again after an edit", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "standing search details run again");
	try {
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
			VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		const namePrompt = testUuid("details-run-again-name");
		const searched = testUuid("details-run-again-column");
		const list = caseListConfig([{ field: "case_name", header: "Name" }]);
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
						...list,
						columns: [
							...list.columns,
							{
								...calculatedColumn(
									searched,
									"Searched",
									term(literal("Local")),
									{ notOnList: true, visibleInList: false },
								),
								searchResultCalculation: {
									expression: concat(
										term(literal("[")),
										term(searchInput(namePrompt)),
										term(literal("]")),
									),
								},
							},
						],
						listColumnOrder: [...list.listColumnOrder, searched],
						detailColumnOrder: [...list.detailColumnOrder, searched],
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
									calculate: term(searchInput(namePrompt)),
								}),
							],
						},
					],
				},
			],
		});
		const moduleUuid = doc.moduleOrder[0];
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
		const insert = (caseId: string) =>
			store.insert({
				appId: APP,
				row: {
					case_id: caseId,
					case_type: "patient",
					case_name: "Esi",
					properties: {},
				},
			});
		await insert("first-esi");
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
		const device = {
			...webAppsDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
			},
		};
		const previewRun = crypto.randomUUID();
		const submission = crypto.randomUUID();
		const listed = await loadCasesAction({
			appId: APP,
			caseType: "patient",
			moduleUuid,
			blueprint: toRscSerializableDoc(doc),
			caseListConfig: doc.modules[moduleUuid].caseListConfig,
			device,
			inputValues: { name: "Esi" },
			search: true,
			searchSubmission: submission,
			previewRun,
			page: { offset: 0, limit: 10 },
		});
		if (listed.kind !== "rows" || !listed.resultDetailReceipt)
			throw new Error(
				`The inline Search did not keep its Details: ${JSON.stringify(listed)}`,
			);
		const details = (
			blueprint: BlueprintDoc,
			caseId: string,
			receipt: string,
		) =>
			loadCaseDataAction(
				APP,
				"patient",
				caseId,
				0,
				blueprint.modules[moduleUuid].caseListConfig,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				toRscSerializableDoc(blueprint),
				moduleUuid,
				true,
				undefined,
				device,
				{},
				undefined,
				undefined,
				{ previewRun, submission, receipt },
			);
		expect(
			await details(doc, "first-esi", listed.resultDetailReceipt),
		).toMatchObject({
			kind: "row",
			row: { calculated: { [searched]: "[Esi]" } },
		});
		// A second Esi registers, and the builder edits the app.
		await insert("second-esi");
		const edited = createBlueprintDocStore();
		edited.getState().load(doc);
		edited.getState().applyMany([{ kind: "setAppName", name: "Home visits" }]);
		const after = edited.getState().doc;
		const again = await keepStandingSearchAction({
			appId: APP,
			caseType: "patient",
			moduleUuid,
			blueprint: toRscSerializableDoc(after),
			caseListConfig: after.modules[moduleUuid].caseListConfig,
			device,
			inputValues: { name: "Esi" },
			searchSubmission: submission,
			previewRun,
		});
		if (again.kind !== "kept") throw new Error(JSON.stringify(again));
		expect(again.matchCount).toBe(2);
		if (again.resultDetailReceipt === undefined)
			throw new Error("The run again kept no Details frame.");
		expect(again.resultDetailReceipt).not.toBe(listed.resultDetailReceipt);
		for (const caseId of ["first-esi", "second-esi"])
			expect(
				await details(after, caseId, again.resultDetailReceipt),
			).toMatchObject({
				kind: "row",
				row: { calculated: { [searched]: "[Esi]" } },
			});
		// The frame kept before the edit offers only what its run found.
		expect(
			await details(after, "second-esi", listed.resultDetailReceipt),
		).toEqual({
			kind: "error",
			message:
				"This Search result is no longer available. You can run Search again.",
		});
	} finally {
		vi.unstubAllEnvs();
	}
}, 25_000);

it("keeps HQ-authored case column calculations in the signed list and Details after an edit", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/case-view-calculations.json",
			"utf8",
		),
	) as LaneReadInput;
	const imported = await readForLane(source);
	if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
	const appId = "signed-hq-case-view-calculations";
	const moduleUuid = imported.doc.moduleOrder.find(
		(id) => imported.doc.modules[id].name === "Households",
	);
	if (!moduleUuid)
		throw new Error("Expected the household menu captured in HQ.");
	const edit = mutationCommitVerdict(
		editDoc(imported.doc, (draft) => {
			draft.appId = appId;
		}),
		[
			{
				kind: "renameModule",
				uuid: moduleUuid,
				newId: "Household numeric values",
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
	const doc = edit.nextDoc;
	const config = doc.modules[moduleUuid].caseListConfig;
	const listColumn = config?.columns.find((column) => column.header === "List");
	const detailColumn = config?.columns.find(
		(column) => column.header === "Details",
	);
	if (
		!config ||
		listColumn?.kind !== "calculated" ||
		detailColumn?.kind !== "calculated"
	)
		throw new Error(
			"Expected both calculated columns from the HQ Case List and Case Details editors.",
		);
	expect(doc.modules[moduleUuid].name).toBe("Household numeric values");
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "updatedAt")
			VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now())`.execute(
		h.db(),
	);
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: ACTOR,
		projectId: PROJECT,
	});
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId,
		caseType: "household",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	const math =
		"-8|3|9|3|1|0|2|0|1|0|0|0|0|0|3142|NaN|-Infinity|Infinity|NaN|-Infinity";
	const cases = [
		["whole", "007", `7|7|7|7|7|7|3|${math}||007|xxy|😀|`],
		["fraction", "-7.5", `-7.5|-7|7.5|-7|-8|-7|4|${math}|-7|5|-y.5|😀|`],
		["text", "blue", `NaN|NaN|NaN|NaN|NaN|NaN|4|${math}||blue|blue|😀|`],
		["exponent", "1.0E7", `NaN|NaN|NaN|NaN|NaN|NaN|5|${math}|1|0E7|1.xEy|😀|`],
		["absent", undefined, `NaN|NaN|NaN|NaN|NaN|NaN|0|${math}||||😀|`],
	] as const;
	for (const [id, spelling] of cases) {
		await store.insert({
			appId,
			row: {
				case_id: `numeric-${id}`,
				case_type: "household",
				case_name: id,
				properties: spelling === undefined ? {} : { phone_number: spelling },
			},
		});
	}
	const device = webAppsDevice();
	const blueprint = toRscSerializableDoc(doc);
	const listed = await loadCasesAction({
		appId,
		caseType: "household",
		moduleUuid,
		blueprint,
		caseListConfig: config,
		device,
		page: { offset: 0, limit: 50 },
	});
	if (listed.kind !== "rows") throw new Error(JSON.stringify(listed));
	for (const [id, spelling, expected] of cases) {
		const caseId = `numeric-${id}`;
		const unique = spelling ? `before/${spelling}/after` : "before/after";
		const jsonValue = spelling === "007" || spelling === "blue" ? spelling : "";
		const code = ["AA", "", "", "AD", "AE", "BA"][(spelling ?? "").length];
		const selectedOnce = !!spelling && !spelling.includes("0");
		const digit = spelling ? "3" : "0";
		const composed = `${expected}|2|${spelling ?? ""}|b b a c|😀/AB|${unique}|2||${Boolean(spelling)}|true|${spelling?.includes("0") ?? false}|true|${jsonValue}||${code}|${selectedOnce}|${digit}`;
		expect(
			listed.rows.find(({ case_id }) => case_id === caseId)?.calculated[
				listColumn.uuid
			],
		).toBe(`List: ${composed}`);
		const detail = await loadCaseDataAction(
			appId,
			"household",
			caseId,
			0,
			config,
			undefined,
			"UTC",
			undefined,
			undefined,
			true,
			undefined,
			blueprint,
			moduleUuid,
			false,
			undefined,
			device,
		);
		expect(detail).toMatchObject({
			kind: "row",
			row: { calculated: { [detailColumn.uuid]: `Details: ${composed}` } },
		});
		const stored = await sql<{
			phone_number: string | null;
		}>`SELECT properties ->> 'phone_number' AS phone_number FROM cases WHERE app_id = ${appId} AND case_id = ${caseId}`.execute(
			h.db(),
		);
		expect(stored.rows).toEqual([{ phone_number: spelling ?? null }]);
	}
}, 25_000);

it("reads an HQ inline Search answer directly in the signed result list after renaming the menu", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/inline-short-search-answer.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...source, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const lookup = await seedRetainedDistricts(reading.lookup);
	const appId = "signed-inline-short-search-answer";
	const original = editDoc(reading.doc, (draft) => {
		draft.appId = appId;
	});
	const moduleUuid = original.moduleOrder.find(
		(uuid) => original.modules[uuid].name === "Visits",
	);
	if (!moduleUuid) throw new Error("Missing the HQ Visits menu.");
	const edit = mutationCommitVerdict(
		original,
		[{ kind: "renameModule", uuid: moduleUuid, newId: "Visits by village" }],
		{ kind: "available", ...lookup, projectId: PROJECT },
	);
	if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
	const doc = edit.nextDoc;
	const config = doc.modules[moduleUuid].caseListConfig;
	const column = config?.columns.find(
		({ header }) => header === "Village searched",
	);
	if (
		column?.kind !== "calculated" ||
		!column.searchResultCalculation?.searchOnly
	)
		throw new Error("Missing the column that reads the submitted village.");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now())`.execute(
		h.db(),
	);
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: ACTOR,
		projectId: PROJECT,
	});
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId,
		caseType: "client",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	await store.insert({
		appId,
		row: {
			case_id: "inline-short-answer",
			case_type: "client",
			case_name: "Juniper",
			properties: { village: "north", standing: "open" },
		},
	});
	const settings = await setPreviewSearchSettings(
		{ appId, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (settings.kind !== "saved")
		throw new Error("Could not configure Preview Search.");
	const revision = resolvePreviewSearchFacts(settings.catalog, LOCAL).revision;
	const device = {
		...webAppsDevice(),
		searchConfiguration: { target: LOCAL, revision },
	};
	const blueprint = toRscSerializableDoc(doc);
	for (const village of ["north", ""]) {
		const result = await loadCasesAction({
			appId,
			moduleUuid,
			caseType: "client",
			blueprint,
			caseListConfig: config,
			search: true,
			previewRun: crypto.randomUUID(),
			searchSubmission: crypto.randomUUID(),
			device,
			inputValues: village ? { village } : {},
			page: { offset: 0, limit: 25 },
		});
		if (result.kind !== "rows" || !result.resultReceipt)
			throw new Error(JSON.stringify(result));
		expect(result.rows).toMatchObject([
			{ case_id: "inline-short-answer", case_name: "Juniper" },
		]);
		expect(
			projectCalculatedValue(result.rows[0].calculated[column.uuid]),
		).toMatchObject({ text: village });
	}
}, 25_000);

it.each([
	["held case", "android-inline-result-roster.json"],
	["guarded answers", "android-inline-result-roster-guarded.json"],
	["unloaded answers", "android-inline-result-roster-missing-answers.json"],
	["guarded Results column", "android-inline-result-roster-guarded-short.json"],
	["guarded Details column", "android-inline-result-roster-guarded-long.json"],
	[
		"conditional Results column",
		"android-inline-result-roster-conditional-short.json",
	],
] as const)(
	"opens only a held Android inline Search result in signed Preview (%s)",
	async (scenario, fixture) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic Android inline Search secret");
		const source = JSON.parse(
			readFileSync(`proof/hq-reads/worker-choice-journeys/${fixture}`, "utf8"),
		) as LaneReadInput;
		const imported = await readForLane({ ...source, claims: "counts" });
		if (imported.kind !== "read") throw new Error(JSON.stringify(imported));
		const app = "signed-hq-android-inline-search";
		const original = editDoc(imported.doc, (draft) => {
			draft.appId = app;
		});
		const [module] = original.moduleOrder;
		const form = original.formOrder[module].find(
			(uuid) => original.forms[uuid].type === "followup",
		);
		if (!form) throw new Error("Expected the HQ follow-up form.");
		const edit = mutationCommitVerdict(
			original,
			[{ kind: "renameForm", uuid: form, newId: "Record the roster visit" }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		const doc = edit.nextDoc;
		const config = doc.modules[module].caseListConfig;
		if (!config) throw new Error("Expected the HQ inline Search list.");
		const conditionalColumn = scenario === "conditional Results column";
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		await h.seedAppWithBlueprint(doc, {
			id: app,
			owner: ACTOR,
			projectId: PROJECT,
		});
		await sql`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
		VALUES (${app}, ${PROJECT}, 'roster-alpha', 'client', 'Alpha clinic', 'open', ${conditionalColumn ? ACTOR : "other-worker"}, '{"client_name":"Alpha clinic","last_visit":"2025-01-01"}'),
		       (${app}, ${PROJECT}, 'roster-beta', 'client', 'Beta clinic', 'open', ${ACTOR}, '{"client_name":"Beta clinic","last_visit":"2025-01-01"}')`.execute(
			h.db(),
		);
		const saved = await setPreviewSearchSettings(
			{ appId: app, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{ propertyMatchers: { ignoredText: [], fuzzyProperties: [] } },
		);
		if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
		const device = {
			...androidDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
			},
		};
		const run = crypto.randomUUID();
		const request = {
			appId: app,
			moduleUuid: module,
			caseType: "client",
			blueprint: toRscSerializableDoc(doc),
			caseListConfig: config,
			previewRun: run,
			searchSubmission: crypto.randomUUID(),
			...(scenario === "held case"
				? {}
				: {
						inputValues: {
							client_name: conditionalColumn ? "Alpha clinic" : "Beta clinic",
						},
					}),
			device,
		};
		const list = await loadCasesAction({
			...request,
			search: true,
			page: { offset: 0, limit: 10 },
		});
		if (list.kind !== "rows" || !list.resultReceipt)
			throw new Error(JSON.stringify(list));
		if (conditionalColumn) {
			const column = config.columns.find(
				({ header }) => header === "Returned matches",
			);
			if (!column) throw new Error("Expected the conditional Results column.");
			expect(list.rows).toMatchObject([
				{
					case_id: "roster-alpha",
					calculated: { [column.uuid]: "Roster 1 for 1" },
				},
			]);
			const missing = await loadCasesAction({
				...request,
				search: true,
				searchSubmission: crypto.randomUUID(),
				inputValues: { client_name: "Beta clinic" },
				page: { offset: 0, limit: 10 },
			});
			expect(missing).toMatchObject({
				kind: "data-refused",
				reason: { kind: "search-answers-not-loaded" },
			});
			return;
		}
		expect(
			Object.fromEntries(
				list.rows.map(({ case_id, heldOnDevice }) => [case_id, heldOnDevice]),
			),
		).toEqual(
			scenario === "held case"
				? { "roster-alpha": false, "roster-beta": true }
				: { "roster-beta": true },
		);
		const observeAppTest = async (
			screen: "list" | "detail",
			columnUuid: string,
			expected: string,
		) => {
			const scope = { appId: app, projectId: PROJECT, actorUserId: ACTOR };
			let current = await startAppTest(scope, {
				requestId: "android-search-columns-start",
				expectedBlueprintSeq: 0,
				input: {
					purpose: "Read the calculated Android Search column",
					platform: "android",
					searchTarget: LOCAL,
					scenario: {
						records: [
							{
								id: "roster-beta",
								caseType: "client",
								name: "Beta clinic",
								properties: {
									client_name: "Beta clinic",
									last_visit: "2025-01-01",
								},
							},
						],
					},
				},
			});
			let next = 0;
			const step = async (action: AppTestAction) => {
				current = await continueAppTest(scope, {
					testId: current.testId,
					expectedStep: current.step,
					requestId: `android-search-columns-${++next}`,
					action,
				});
				expect(current.observation.error).toBeUndefined();
				return current.observation;
			};
			try {
				if (current.observation.screen === "device-home")
					await step({ kind: "continue" });
				const opened = await step({ kind: "menu", moduleUuid: module });
				if (opened.screen === "menu")
					await step({ kind: "form", formUuid: form });
				const results = await step({
					kind: "search",
					answers: [{ name: "client_name", value: "Beta clinic" }],
				});
				if (screen === "list") {
					expect(results).toMatchObject({
						results: {
							kind: "rows",
							rows: [
								{
									case_id: "roster-beta",
									calculated: { [columnUuid]: expected },
								},
							],
						},
					});
				} else {
					const details = await step({
						kind: "select",
						caseIds: ["roster-beta"],
					});
					expect(details).toMatchObject({
						screen: "details",
						record: {
							case_id: "roster-beta",
							calculated: { [columnUuid]: expected },
						},
					});
				}
			} finally {
				await step({ kind: "finish" });
			}
		};
		if (scenario === "guarded Results column") {
			const column = config.columns.find(
				({ header }) => header === "Returned matches",
			);
			if (!column) throw new Error("Expected the guarded Results column.");
			expect(list.rows[0].calculated[column.uuid]).toBe("Roster 1 for 1");
			await observeAppTest("list", column.uuid, "Roster 1 for 1");
			return;
		}
		if (scenario === "guarded Details column") {
			const column = config.columns.find(
				({ header }) => header === "Result record name",
			);
			if (!column || !list.resultDetailReceipt)
				throw new Error(
					"Expected the guarded Details column and signed result.",
				);
			const detail = await loadCaseDataAction(
				app,
				"client",
				"roster-beta",
				0,
				config,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				request.blueprint,
				module,
				true,
				undefined,
				device,
				{ client_name: "This must not become a submitted answer" },
				undefined,
				undefined,
				{
					previewRun: run,
					submission: request.searchSubmission,
					receipt: list.resultDetailReceipt,
				},
			);
			expect(detail).toMatchObject({
				kind: "row",
				row: { calculated: { [column.uuid]: "Picked Beta clinic" } },
			});
			/* An edit after the Search: the Details frame names the document
			 * its response was kept for, and reads that response under it, so
			 * the same Details still show what the Search returned. */
			const later = mutationCommitVerdict(
				doc,
				[{ kind: "renameForm", uuid: form, newId: "Record the later visit" }],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!later.ok) throw new Error(JSON.stringify(later.findings));
			const afterEdit = await loadCaseDataAction(
				app,
				"client",
				"roster-beta",
				0,
				later.nextDoc.modules[module].caseListConfig,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				toRscSerializableDoc(later.nextDoc),
				module,
				true,
				undefined,
				device,
				{},
				undefined,
				undefined,
				{
					previewRun: run,
					submission: request.searchSubmission,
					receipt: list.resultDetailReceipt,
				},
			);
			expect(afterEdit).toMatchObject({
				kind: "row",
				row: { calculated: { [column.uuid]: "Picked Beta clinic" } },
			});
			await observeAppTest("detail", column.uuid, "Picked Beta clinic");
			return;
		}
		const entry = crypto.randomUUID();
		const digest = await blueprintRevisionDigest(doc);
		const open = async (caseId: string) =>
			readFormOpeningAction(
				{
					app,
					module,
					form,
					run,
					bound: [caseId],
					entry: caseId === "roster-beta" ? entry : crypto.randomUUID(),
					blueprintDigest: digest,
				},
				device,
			);
		const opened = await open("roster-beta");
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		expect(opened.projection).toMatchObject({
			complete: true,
			primaryCaseIds: ["roster-beta"],
		});
		if (scenario !== "held case") {
			const results = await loadSearchResultsSnapshotAction({
				...request,
				formUuid: form,
				resultReceipt: list.resultReceipt,
			});
			if (results.kind !== "data") throw new Error(JSON.stringify(results));
			expect(results.snapshot.rows.map(({ case_id }) => case_id)).toEqual([
				"roster-beta",
			]);
			const context = await resolveAuthorizedPreviewContext({
				appId: app,
				required: "edit",
				loadBlueprint: true,
				device,
			});
			if (context.kind !== "ready") throw new Error(JSON.stringify(context));
			const database = restoreOpeningCases(opened.projection.cases);
			const selected = database.rows.find(
				(row) => row.case_id === "roster-beta",
			);
			if (!selected)
				throw new Error("The signed opening omitted the chosen case.");
			const documents = createBlueprintDocStore();
			documents.getState().load(doc);
			const controller = new EngineController();
			try {
				controller.setDocStore(documents);
				controller.setPreviewDevice(device);
				controller.setPreviewIdentity(context.identity);
				await controller.activateFormAsync(
					form,
					undefined,
					database,
					new Map([["client_name", "Beta clinic"]]),
					{
						appId: app,
						boundCases: [previewCaseChoiceOf(selected)],
						menuSelections: {},
						openedEntryKey: entry,
						openingLookup: restoreOpeningLookup(opened.projection.lookup),
						searchResults: results.snapshot,
					},
				);
				if (scenario === "unloaded answers") {
					expect(controller.entryStore.getState().refusal).toMatchObject({
						kind: "data",
						reason: { kind: "search-answers-not-loaded" },
					});
					expect(controller.entryStore.getState().ready).toBe(false);
				} else {
					expect(controller.entryStore.getState()).toMatchObject({
						ready: true,
						refusal: undefined,
					});
					for (const [id, visible] of [
						["visit_note", true],
						["note_again", false],
					] as const) {
						const field = doc.fieldOrder[form].find(
							(uuid) => doc.fields[uuid].id === id,
						);
						if (!field) throw new Error(`The HQ form has no ${id} question.`);
						expect(controller.store.getState()[field]?.visible).toBe(visible);
					}
				}
			} finally {
				controller.dispose();
				await controller.awaitSettled();
			}
			return;
		}
		expect(await open("roster-alpha")).toEqual({ kind: "record-unavailable" });
		expect(
			await claimSearchedCasesAction({
				appId: app,
				caseIds: ["roster-alpha"],
				sources: [
					{ moduleUuid: module, answers: [], caseIds: ["roster-alpha"] },
				],
				prior: [],
				device,
			}),
		).toEqual({ kind: "refused", message: "Session refresh required" });
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		expect(await store.countClaims({ appId: app })).toBe(0);
	},
);

it.each(["opening", "submission"])(
	"keeps the assigned case on the imported list and excludes its owner from signed Search through %s",
	async (journey) => {
		const writesNote = journey === "submission";
		const sourceFile = writesNote
			? "search-only-owner-rule-write-source.json"
			: "search-only-owner-rule-source.json";
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic search opening secret");
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${sourceFile}`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const appId = `signed-hq-search-owner-rule-${journey}`;
		const original = editDoc(reading.doc, (draft) => {
			draft.appId = appId;
		});
		const moduleUuid = original.moduleOrder[1];
		const form = original.formOrder[moduleUuid][0];
		const question = original.fieldOrder[form].find(
			(uuid) => original.fields[uuid]?.id === "check_note",
		);
		if (!question) throw new Error("The HQ form has no check note question.");
		const label = proseText("Record the visit for the linked case");
		const owner = searchOwnerOverride(
			original.modules[moduleUuid].caseListConfig,
		);
		if (!owner) throw new Error("Expected a separate HQ Search owner rule.");
		const lookup = await seedRetainedDistricts(reading.lookup);
		const value = mapExpressionAst(owner.value, {
			mapExpression: (node) =>
				node.kind === "term" &&
				node.term.kind === "literal" &&
				typeof node.term.value === "string" &&
				node.term.value.includes("proof-worker-id")
					? term(literal(node.term.value.replace("proof-worker-id", ACTOR)))
					: undefined,
		});
		expect(value).not.toEqual(owner.value);
		const changed = mutationCommitVerdict(
			original,
			[
				{
					kind: "updateField",
					uuid: question,
					targetKind: "text",
					patch: { label },
				},
				{
					kind: "setCaseListMeta",
					uuid: moduleUuid,
					patch: {
						searchFilterEdit: {
							operation: "edit",
							uuid: owner.uuid,
							patch: { value },
						},
					},
				},
			],
			{ kind: "available", ...lookup, projectId: PROJECT },
		);
		if (!changed.ok) throw new Error(JSON.stringify(changed.findings));
		const doc = changed.nextDoc;
		const list = doc.modules[moduleUuid].caseListConfig;
		if (!list) throw new Error("Expected the imported list.");
		await h.seedAppWithBlueprint(doc, {
			id: appId,
			owner: ACTOR,
			projectId: PROJECT,
		});
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.applySchemaChange({
			appId,
			caseType: "client",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const rows = [
			{ id: "search-owner-assigned", owner: ACTOR },
			{ id: "search-owner-other-blocked", owner: "other-blocked" },
			{ id: "search-owner-visible", owner: "visible-owner" },
		];
		for (const row of rows) {
			await sql`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
			VALUES (${appId}, ${PROJECT}, ${row.id}, 'client', ${row.id}, 'open', ${row.owner},
				jsonb_build_object('standing', 'active', 'district', 'd1'))`.execute(
				h.db(),
			);
		}
		const saved = await setPreviewSearchSettings(
			{ appId, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{
				maximum: 500,
				propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
			},
		);
		if (saved.kind !== "saved")
			throw new Error("Could not configure Preview Search.");
		const device = {
			...webAppsDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
			},
		};
		const blueprint = toRscSerializableDoc(doc);
		const previewRun = crypto.randomUUID();
		const request = {
			appId,
			moduleUuid,
			caseType: "client",
			blueprint,
			caseListConfig: list,
			previewRun,
			device,
			page: { offset: 0, limit: 10 },
		};
		const assigned = await loadCasesAction(request);
		expect(assigned).toMatchObject({
			kind: "rows",
			rows: [{ case_id: rows[0].id }],
		});
		const submission = crypto.randomUUID();
		const csqlRuntime = await evaluateSearchCsqlRuntime({
			doc,
			moduleUuid,
			caseListConfig: list,
			answers: new Map(),
			session: previewSessionValues(
				previewAsMe({ id: ACTOR, name: "Amara", email: "amara@dimagi.com" }),
				device,
			),
			sessionData: {},
			caseDatabase: null,
			lookup: previewLookupData({
				definitions: lookup.definitions,
				rowsByTable: lookup.rowsByTable,
				projectRevision: "1",
			}),
		});
		expect(csqlRuntime?.filterValues?.[owner.uuid]).toBe(
			`${ACTOR} other-blocked`,
		);
		const result = await loadCasesAction({
			...request,
			search: true,
			searchSubmission: submission,
			inputValues: {},
			csqlRuntime,
		});
		if (result.kind !== "rows") throw new Error(JSON.stringify(result));
		expect(result.rows.map(({ case_id }) => case_id)).toEqual([rows[2].id]);
		const claim = (caseId: string) =>
			claimSearchedCasesAction({
				appId,
				device,
				caseIds: [caseId],
				sources: [{ moduleUuid, answers: [], caseIds: [caseId] }],
				prior: [],
			});
		expect(await claim(rows[1].id)).toMatchObject({ kind: "case-gone" });
		expect(await claim(rows[2].id)).toMatchObject({
			kind: "claimed",
			created: [rows[2].id],
		});
		const entry = crypto.randomUUID();
		const digest = await blueprintRevisionDigest(doc);
		const opening = await readFormOpeningAction(
			{
				app: appId,
				module: moduleUuid,
				form,
				run: previewRun,
				entry,
				bound: [rows[2].id],
				blueprintDigest: digest,
			},
			device,
		);
		expect(opening).toMatchObject({
			kind: "opening",
			projection: { complete: true, primaryCaseIds: [rows[2].id] },
			evidence: { signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
		});
		if (!writesNote) return;
		if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
		expect(doc.fields[question]).toMatchObject({ label });
		const snapshot = restoreOpeningCases(opening.projection.cases);
		const selected = snapshot.rows.find((row) => row.case_id === rows[2].id);
		if (!selected)
			throw new Error("The signed entry omitted the Search result.");
		const documents = createBlueprintDocStore();
		documents.getState().load(doc);
		const authorized = await resolveAuthorizedPreviewContext({
			appId,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorized.kind !== "ready")
			throw new Error(JSON.stringify(authorized));
		const controller = new EngineController();
		try {
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorized.identity);
			controller.setDocStore(documents);
			const faults: unknown[] = [];
			controller.setFaultReporter((_, error) => faults.push(error));
			await controller.activateFormAsync(form, undefined, snapshot, undefined, {
				appId,
				boundCases: [previewCaseChoiceOf(selected)],
				menuSelections: {},
				openedEntryKey: entry,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			const note = "Checked client from the republished app";
			expect(await controller.setValueAtAsync("/data/check_note", note)).toBe(
				true,
			);
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: [rows[2].id] },
				entry,
			);
			if (faults.length) throw faults[0];
			if (!ready) throw new Error("Preview did not prepare the check.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: {
						run: previewRun,
						module: moduleUuid,
						evidence: opening.evidence,
					},
				},
				appId,
				digest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				previewRun,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("followup");
			const effects =
				await sql`SELECT case_id, properties->>'check_note' AS note FROM cases
			WHERE app_id=${appId} AND project_id=${PROJECT} AND case_type='client' ORDER BY case_id`.execute(
					h.db(),
				);
			expect(effects.rows).toEqual([
				{ case_id: rows[0].id, note: null },
				{ case_id: rows[1].id, note: null },
				{ case_id: rows[2].id, note },
			]);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
	20_000,
);

it.each([
	{ name: "a count of the worker’s places", workerRule: undefined },
	{ name: "the worker’s code rule", workerRule: "code" },
	{ name: "the worker’s status rule", workerRule: "status" },
] as const)(
	"uses $name from imported Search to update the matching case in signed Preview",
	async ({ workerRule }) => {
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic search opening secret");
		const usesPlaces = workerRule === undefined;
		const fixture = usesPlaces
			? "search-count-of-worker-places"
			: "search-finite-property-source";
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/${fixture}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const lookup = await seedRetainedDistricts(reading.lookup);
		const appId = `signed-hq-search-worker-${workerRule ?? "places"}`;
		const personaUuid = testUuid("search-places-worker");
		const location = testUuid("search-places-district");
		const ruleProperty = Object.values(reading.doc.userProperties ?? {}).find(
			(property) => property.slug === "matching_rule",
		);
		if (!usesPlaces && !ruleProperty)
			throw new Error("Expected the worker’s matching rule from HQ.");
		const original = editDoc(reading.doc, (draft) => {
			draft.appId = appId;
			draft.personas ??= {};
			draft.personas[personaUuid] = {
				uuid: personaUuid,
				name: "District worker",
				...(usesPlaces && { locations: { primaryUuid: location } }),
				...(workerRule !== undefined &&
					ruleProperty !== undefined && {
						values: { [ruleProperty.uuid]: workerRule },
					}),
			};
			draft.personaOrder = [...(reading.doc.personaOrder ?? []), personaUuid];
		});
		const district = Object.values(original.organizationLevels ?? {}).find(
			(level) => level.code === "district",
		);
		const moduleUuid = original.moduleOrder[1];
		const form = original.formOrder[moduleUuid][0];
		const question = original.fieldOrder[form].find(
			(uuid) => original.fields[uuid]?.id === "check_note",
		);
		if (!question) throw new Error("Expected the HQ follow-up question.");
		const label = proseText("Record the visit for the linked case");
		const changed = mutationCommitVerdict(
			original,
			[
				{
					kind: "updateField",
					uuid: question,
					targetKind: "text",
					patch: { label },
				},
			],
			{ kind: "available", ...lookup, projectId: PROJECT },
		);
		if (!changed.ok) throw new Error(JSON.stringify(changed.findings));
		const doc = changed.nextDoc;
		const list = doc.modules[moduleUuid].caseListConfig;
		if (!list) throw new Error("Expected an imported Search list.");
		expect(doc.fields[question]).toMatchObject({ label });
		expect(appReadsPlaces(doc)).toBe(usesPlaces);
		expect(moduleSearchReadsCaseDatabase(doc.modules[moduleUuid])).toBe(
			usesPlaces,
		);
		await h.seedAppWithBlueprint(doc, {
			id: appId,
			owner: ACTOR,
			projectId: PROJECT,
		});
		if (usesPlaces) {
			if (!district) throw new Error("Expected the HQ district level.");
			await h
				.db()
				.insertInto("app_locations")
				.values({
					id: location,
					app_id: appId,
					level_uuid: district.uuid,
					parent_id: null,
					site_code: "main-district",
					name: "Main district",
					external_id: null,
					latitude: null,
					longitude: null,
					values: "{}",
					order_key: "a1",
					created_by: ACTOR,
					updated_by: ACTOR,
					hq_location_id: null,
				})
				.execute();
		}
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		const target = "device-query-target";
		const control = "device-query-control";
		const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
		await store.applySchemaChange({
			appId,
			caseType: "client",
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
		const targetProperties = {
			client_code: usesPlaces
				? "1"
				: workerRule === "code"
					? "source"
					: "unmatched",
			standing: workerRule === "code" ? "other" : "source",
		};
		const controlProperties = {
			client_code: workerRule === "status" ? "source" : "unmatched",
			standing: workerRule === "code" ? "source" : "other",
		};
		await sql`INSERT INTO cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
		VALUES
		(${appId}, ${PROJECT}, ${target}, 'client', 'Search match', 'open', ${personaUuid}, ${JSON.stringify(targetProperties)}::jsonb),
		(${appId}, ${PROJECT}, ${control}, 'client', 'Another client', 'open', ${personaUuid}, ${JSON.stringify(controlProperties)}::jsonb)`.execute(
			h.db(),
		);
		const configured = await setPreviewSearchSettings(
			{ appId, projectId: PROJECT },
			ACTOR,
			LOCAL,
			"0",
			{
				maximum: 500,
				propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
			},
		);
		if (configured.kind !== "saved")
			throw new Error(JSON.stringify(configured));
		const device = {
			...webAppsDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(configured.catalog, LOCAL).revision,
			},
		};
		const authorized = await resolveAuthorizedPreviewContext({
			appId,
			personaUuid,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorized.kind !== "ready")
			throw new Error(JSON.stringify(authorized));
		const restore = await loadCaseDatabaseSnapshotAction(
			appId,
			personaUuid,
			appReadsPlaces(doc),
			device,
		);
		if (restore.kind !== "data") throw new Error(JSON.stringify(restore));
		if (usesPlaces) expect(restore.snapshot.locations).toHaveLength(1);
		const csqlRuntime = await evaluateSearchCsqlRuntime({
			doc,
			moduleUuid,
			caseListConfig: list,
			answers: new Map(),
			session: previewSessionValues(authorized.identity, device),
			sessionData: {},
			caseDatabase: restore.snapshot,
			lookup: previewLookupData({ ...lookup, projectRevision: "1" }),
		});
		const previewRun = crypto.randomUUID();
		const result = await loadCasesAction({
			appId,
			moduleUuid,
			caseType: "client",
			blueprint: toRscSerializableDoc(doc),
			caseListConfig: list,
			previewRun,
			device,
			personaUuid,
			page: { offset: 0, limit: 10 },
			search: true,
			searchSubmission: crypto.randomUUID(),
			inputValues: {},
			csqlRuntime,
		});
		if (result.kind !== "rows") throw new Error(JSON.stringify(result));
		expect(result.rows.map(({ case_id }) => case_id)).toEqual([target]);
		const entry = crypto.randomUUID();
		const digest = await blueprintRevisionDigest(doc);
		const opening = await readFormOpeningAction(
			{
				app: appId,
				module: moduleUuid,
				form,
				run: previewRun,
				entry,
				bound: [target],
				blueprintDigest: digest,
				persona: personaUuid,
			},
			device,
		);
		expect(opening).toMatchObject({
			kind: "opening",
			projection: { complete: true, primaryCaseIds: [target] },
			evidence: { signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
		});
		if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
		const snapshot = restoreOpeningCases(opening.projection.cases);
		const selected = snapshot.rows.find((row) => row.case_id === target);
		if (!selected)
			throw new Error("The signed opening omitted the matching case.");
		const documents = createBlueprintDocStore();
		documents.getState().load(doc);
		const controller = new EngineController();
		try {
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorized.identity);
			controller.setDocStore(documents);
			const faults: unknown[] = [];
			controller.setFaultReporter((_, error) => faults.push(error));
			await controller.activateFormAsync(form, undefined, snapshot, undefined, {
				appId,
				boundCases: [previewCaseChoiceOf(selected)],
				menuSelections: {},
				openedEntryKey: entry,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			const note = "Reviewed from signed Preview";
			expect(await controller.setValueAtAsync("/data/check_note", note)).toBe(
				true,
			);
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: [target] },
				entry,
			);
			if (faults.length) throw faults[0];
			if (!ready) throw new Error("Preview did not prepare the follow-up.");
			const saved = await submitFormAction(
				{
					...ready.mutation,
					formOpening: {
						run: previewRun,
						module: moduleUuid,
						evidence: opening.evidence,
					},
				},
				appId,
				digest,
				undefined,
				personaUuid,
				usesPlaces ? [location] : undefined,
				device,
				undefined,
				previewRun,
			);
			expect(saved.kind, JSON.stringify(saved)).toBe("followup");
			const effects = await sql`SELECT case_id, properties FROM cases
			WHERE app_id = ${appId} AND project_id = ${PROJECT} AND case_type = 'client' ORDER BY case_id`.execute(
				h.db(),
			);
			expect(effects.rows).toEqual([
				{
					case_id: control,
					properties: controlProperties,
				},
				{
					case_id: target,
					properties: { ...targetProperties, check_note: note },
				},
			]);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
	20_000,
);

it("lets either imported address picker find and open the same signed Postgres case after a Nova edit", async () => {
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/shared-address-subscription.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...input, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const lookup = await seedRetainedDistricts(reading.lookup);
	const appId = "signed-shared-address-subscription";
	const original = editDoc(reading.doc, (draft) => {
		draft.appId = appId;
	});
	const [moduleUuid] = original.moduleOrder;
	const [, form] = original.formOrder[moduleUuid];
	const configBefore = original.modules[moduleUuid].caseListConfig;
	const home = configBefore?.searchInputs.find((item) => item.name === "home");
	const office = configBefore?.searchInputs.find(
		(item) => item.name === "office",
	);
	if (home?.kind !== "address" || office?.kind !== "address")
		throw new Error("The source should have two address pickers.");
	const { uuid: homeId, ...editedHome } = home;
	const changed = mutationCommitVerdict(
		original,
		[
			{
				kind: "updateSearchInput",
				moduleUuid,
				uuid: homeId,
				searchInput: { ...editedHome, name: "home_address" },
			},
		],
		{ kind: "available", ...lookup, projectId: PROJECT },
	);
	if (!changed.ok) throw new Error(JSON.stringify(changed.findings));
	const doc = changed.nextDoc;
	const config = doc.modules[moduleUuid].caseListConfig;
	if (!config) throw new Error("The source should have a case list.");

	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic search opening secret");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now())`.execute(
		h.db(),
	);
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: ACTOR,
		projectId: PROJECT,
	});
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId,
		caseType: "client",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	for (const [id, village] of [
		["upper-valley-client", "Upper valley"],
		["other-village-client", "Lower valley"],
	]) {
		await store.insert({
			appId,
			row: {
				case_id: id,
				case_type: "client",
				case_name: id,
				properties: { village, district: "d1", last_visit: "2025-01-01" },
			},
		});
	}
	const saved = await setPreviewSearchSettings(
		{ appId, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
	const device = {
		...webAppsDevice(),
		searchConfiguration: {
			target: LOCAL,
			revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
		},
	};
	const blueprint = toRscSerializableDoc(doc);
	const digest = await blueprintRevisionDigest(doc);
	for (const picker of [homeId, office.uuid]) {
		const filled = applySearchAddressMessage(
			new Map([["village", "Lower valley"]]),
			config.searchInputs,
			picker,
			{ region: "Upper valley" },
			undefined,
			previewPlatformRules("web-apps"),
		);
		expect(filled).toEqual({
			answers: new Map([["village", "Upper valley"]]),
			changedField: true,
		});
		const previewRun = crypto.randomUUID();
		const result = await loadCasesAction({
			appId,
			moduleUuid,
			caseType: "client",
			blueprint,
			caseListConfig: config,
			search: true,
			previewRun,
			searchSubmission: crypto.randomUUID(),
			device,
			inputValues: Object.fromEntries(filled.answers),
			page: { offset: 0, limit: 10 },
		});
		expect(result).toMatchObject({
			kind: "rows",
			rows: [{ case_id: "upper-valley-client" }],
		});
		const entry = crypto.randomUUID();
		const opening = await readFormOpeningAction(
			{
				app: appId,
				module: moduleUuid,
				form,
				run: previewRun,
				entry,
				bound: ["upper-valley-client"],
				blueprintDigest: digest,
			},
			device,
		);
		expect(opening).toMatchObject({
			kind: "opening",
			projection: { complete: true, primaryCaseIds: ["upper-valley-client"] },
			evidence: { signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
		});
		if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
		const snapshot = restoreOpeningCases(opening.projection.cases);
		const selected = snapshot.rows.find(
			({ case_id }) => case_id === "upper-valley-client",
		);
		if (!selected)
			throw new Error("The signed opening omitted the selected client.");
		const authorized = await resolveAuthorizedPreviewContext({
			appId,
			required: "edit",
			loadBlueprint: true,
			device,
		});
		if (authorized.kind !== "ready")
			throw new Error(JSON.stringify(authorized));
		const documents = createBlueprintDocStore();
		documents.getState().load(doc);
		const controller = new EngineController();
		const note = `Confirmed the visit using ${picker === homeId ? "the renamed home picker" : "the office picker"}`;
		try {
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(authorized.identity);
			controller.setDocStore(documents);
			const faults: unknown[] = [];
			controller.setFaultReporter((_, error) => faults.push(error));
			await controller.activateFormAsync(form, undefined, snapshot, undefined, {
				appId,
				boundCases: [previewCaseChoiceOf(selected)],
				menuSelections: {},
				openedEntryKey: entry,
				openingLookup: restoreOpeningLookup(opening.projection.lookup),
			});
			expect(await controller.setValueAtAsync("/data/visit_note", note)).toBe(
				true,
			);
			const ready = await controller.computeSubmissionMutationAsync(
				{ caseIds: [selected.case_id] },
				entry,
			);
			if (faults.length) throw faults[0];
			if (!ready) throw new Error("Preview did not prepare the visit.");
			const submitted = await submitFormAction(
				{
					...ready.mutation,
					formOpening: {
						run: previewRun,
						module: moduleUuid,
						evidence: opening.evidence,
					},
				},
				appId,
				digest,
				undefined,
				undefined,
				undefined,
				device,
				undefined,
				previewRun,
			);
			expect(submitted.kind, JSON.stringify(submitted)).toBe("followup");
		} finally {
			controller.dispose();
		}
		const effects =
			await sql`SELECT case_id, properties->>'visit_note' AS note FROM cases
			WHERE app_id=${appId} AND project_id=${PROJECT} AND case_type='client' ORDER BY case_id`.execute(
				h.db(),
			);
		expect(effects.rows).toEqual([
			{ case_id: "other-village-client", note: null },
			{ case_id: "upper-valley-client", note },
		]);
	}
});

it("shows the HQ-authored Date answer in signed Results and updates only the selected case", async () => {
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/standalone-results-date-answer.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...input, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const appId = "signed-standalone-results-date";
	const original = editDoc(reading.doc, (draft) => {
		draft.appId = appId;
	});
	const [moduleUuid] = original.moduleOrder;
	const [form] = original.formOrder[moduleUuid];
	const [question] = original.fieldOrder[form];
	const label = proseText("Record the visit for the linked case");
	const change = mutationCommitVerdict(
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
	if (!change.ok) throw new Error(JSON.stringify(change.findings));
	const doc = change.nextDoc;
	const config = doc.modules[moduleUuid].caseListConfig;
	const column = config?.columns.find(
		(item) =>
			item.kind === "calculated" &&
			item.searchResultDetail &&
			"onList" in item.searchResultDetail &&
			item.searchResultDetail.onList,
	);
	if (!config || !column)
		throw new Error("The imported app lacks its Results column.");

	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic search opening secret");
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
	VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: ACTOR,
		projectId: PROJECT,
	});
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId,
		caseType: "patient",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	const candidates = ["birth-before", "birth-after"];
	for (const caseId of candidates)
		await store.insert({
			appId,
			row: {
				case_id: caseId,
				case_type: "patient",
				case_name: caseId,
				properties: { visit_note: "Before visit" },
			},
		});
	const settings = await setPreviewSearchSettings(
		{ appId, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (settings.kind !== "saved") throw new Error(JSON.stringify(settings));
	const device = {
		...webAppsDevice(),
		searchConfiguration: {
			target: LOCAL,
			revision: resolvePreviewSearchFacts(settings.catalog, LOCAL).revision,
		},
	};
	const previewRun = crypto.randomUUID();
	const date = "2025-04-06";
	const results = await loadCasesAction({
		appId,
		moduleUuid,
		caseType: "patient",
		blueprint: toRscSerializableDoc(doc),
		caseListConfig: config,
		device,
		previewRun,
		search: true,
		searchSubmission: crypto.randomUUID(),
		inputValues: { dob: date },
		page: { offset: 0, limit: 10 },
	});
	if (results.kind !== "rows") throw new Error(JSON.stringify(results));
	expect(
		results.rows
			.map(({ case_id, calculated }) => [case_id, calculated[column.uuid]])
			.sort(),
	).toEqual([
		["birth-after", date],
		["birth-before", date],
	]);
	const caseId = "birth-after";
	const entry = crypto.randomUUID();
	const digest = await blueprintRevisionDigest(doc);
	const opening = await readFormOpeningAction(
		{
			app: appId,
			module: moduleUuid,
			form,
			run: previewRun,
			entry,
			bound: [caseId],
			blueprintDigest: digest,
		},
		device,
	);
	if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
	expect(opening).toMatchObject({
		projection: { complete: true, primaryCaseIds: [caseId] },
		evidence: { signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
	});
	const snapshot = restoreOpeningCases(opening.projection.cases);
	const selected = snapshot.rows.find(({ case_id }) => case_id === caseId);
	if (!selected)
		throw new Error("The signed entry omitted the selected patient.");
	const authorization = await resolveAuthorizedPreviewContext({
		appId,
		device,
		required: "edit",
		loadBlueprint: true,
	});
	if (authorization.kind !== "ready")
		throw new Error(JSON.stringify(authorization));
	const documents = createBlueprintDocStore();
	documents.getState().load(doc);
	const controller = new EngineController();
	try {
		controller.setDocStore(documents);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(authorization.identity);
		const faults: unknown[] = [];
		controller.setFaultReporter((_where, error) => faults.push(error));
		await controller.activateFormAsync(form, undefined, snapshot, undefined, {
			appId,
			boundCases: [previewCaseChoiceOf(selected)],
			menuSelections: {},
			openedEntryKey: entry,
			openingLookup: restoreOpeningLookup(opening.projection.lookup),
		});
		expect(doc.fields[question]).toMatchObject({ label });
		const note = "Verified the visit";
		expect(await controller.setValueAtAsync("/data/visit_note", note)).toBe(
			true,
		);
		const ready = await controller.computeSubmissionMutationAsync(
			{ caseIds: [caseId] },
			entry,
		);
		if (faults.length) throw faults[0];
		if (!ready) throw new Error("Preview did not prepare the visit.");
		const submitted = await submitFormAction(
			{
				...ready.mutation,
				formOpening: {
					run: previewRun,
					module: moduleUuid,
					evidence: opening.evidence,
				},
			},
			appId,
			digest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			previewRun,
		);
		expect(submitted.kind, JSON.stringify(submitted)).toBe("followup");
		const effects = await sql<{
			case_id: string;
			case_type: string;
			note: string | null;
		}>`
			SELECT case_id, case_type, properties->>'visit_note' AS note FROM cases
			WHERE app_id=${appId} AND project_id=${PROJECT} ORDER BY case_id`.execute(
			h.db(),
		);
		const patients = effects.rows
			.filter(({ case_type }) => case_type === "patient")
			.map(({ case_id, note }) => ({ case_id, note }));
		for (const row of effects.rows.filter(
			({ case_type }) => case_type !== "patient",
		))
			expect(row).toMatchObject({ case_type: "commcare-user", note: null });
		expect(patients).toEqual([
			{ case_id: caseId, note },
			{ case_id: "birth-before", note: "Before visit" },
		]);
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
}, 20_000);

it("preserves each signed Preview device’s first-seen case order across restores", async () => {
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const name = simpleSearchInputDef(
		testUuid("first-restored-case"),
		"name",
		"Name",
		"text",
		"case_name",
		{
			default: {
				kind: "project",
				of: {
					kind: "cases",
					source: "casedb",
					where: [
						eq(
							{ kind: "case-row-type" },
							{ kind: "case-type", caseType: "patient" },
						),
					],
					first: true,
				},
				value: { kind: "restored-property", name: "case_name" },
			},
		},
	);
	const doc = buildDoc({
		appId: APP,
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListMenuItem: {},
				caseSearchConfig: {},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [name],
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
	async function insert(caseId: string, person: string, opened: string) {
		await store.insert({
			appId: APP,
			row: {
				case_id: caseId,
				case_type: "patient",
				case_name: person,
				opened_on: new Date(opened),
				properties: {},
			},
		});
	}
	await insert("record-a", "Amina", "2025-10-03T09:00:00Z");
	await insert("record-b", "Bea", "2025-10-04T09:00:00Z");
	const device = webAppsDevice();
	const other = { ...device, androidDeviceId: crypto.randomUUID() };
	const moduleUuid = doc.moduleOrder[0];
	const inputs = doc.modules[moduleUuid].caseListConfig?.searchInputs ?? [];
	async function opened(on = device) {
		const response = await loadCaseDatabaseSnapshotAction(
			APP,
			undefined,
			false,
			on,
		);
		if (response.kind !== "data") throw new Error(JSON.stringify(response));
		const session = previewSessionValues(
			previewAsMe({ id: ACTOR, name: "Amara", email: "amara@dimagi.com" }),
			on,
		);
		const search = webSearchOpeningState(
			inputs,
			openSearchRunState(moduleUuid, inputs, session, {
				doc,
				moduleUuid,
				caseDatabase: response.snapshot,
			}),
		);
		return {
			ids: response.snapshot.rows
				.filter((row) => row.case_type === "patient")
				.map((row) => row.case_id),
			first: search.draft.get("name"),
		};
	}
	const first = { ids: ["record-a", "record-b"], first: "Amina" };
	expect(await Promise.all([opened(), opened()])).toEqual([first, first]);
	await sql`UPDATE cases SET opened_on = CASE WHEN case_id = 'record-a' THEN '2026-10-03'::timestamptz
		ELSE '2024-10-03'::timestamptz END WHERE app_id = ${APP} AND project_id = ${PROJECT} AND case_type = 'patient'`.execute(
		h.db(),
	);
	await insert("record-c", "Cleo", "2023-10-03T09:00:00Z");
	expect(await opened()).toEqual({
		ids: ["record-a", "record-b", "record-c"],
		first: "Amina",
	});
	expect(await opened(other)).toEqual({
		ids: ["record-c", "record-b", "record-a"],
		first: "Cleo",
	});
	await sql`UPDATE cases SET owner_id = 'another-worker' WHERE case_id = 'record-a' AND app_id = ${APP}`.execute(
		h.db(),
	);
	expect(await opened()).toEqual({
		ids: ["record-b", "record-c"],
		first: "Bea",
	});
	await sql`UPDATE cases SET owner_id = ${ACTOR} WHERE case_id = 'record-a' AND app_id = ${APP}`.execute(
		h.db(),
	);
	expect(await opened()).toEqual({
		ids: ["record-b", "record-c", "record-a"],
		first: "Bea",
	});
}, 20_000);

it("gives a viewer the worker profile in the signed restore without saving a case", async () => {
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const doc = buildDoc({
		appId: APP,
		caseTypes: [{ name: "patient", properties: [] }],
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
							testUuid("viewer-worker-profile-search"),
							"name",
							"Name",
							"text",
							"case_name",
							{
								required: {
									when: gt(
										count({ kind: "cases", source: "casedb", where: [] }),
										term(literal(1)),
									),
									message: "Enter a name",
								},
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
	await store.insert({
		appId: APP,
		row: {
			case_id: "restore-patient",
			case_type: "patient",
			case_name: "Geeta",
			properties: {},
		},
	});
	let revision = "0";
	for (const workerRecords of [true, false]) {
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		const saved = await setPreviewSearchSettings(
			{ appId: APP, projectId: PROJECT },
			ACTOR,
			LOCAL,
			revision,
			{
				maximum: 500,
				workerRecords,
				propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
			},
		);
		if (saved.kind !== "saved")
			throw new Error(`Search settings refused: ${saved.kind}`);
		revision = saved.savedRevision;
		await h.seedProjectMember(ACTOR, PROJECT, "viewer");
		const device = {
			...webAppsDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
			},
		};
		const restore = await loadCaseDatabaseSnapshotAction(
			APP,
			undefined,
			false,
			device,
		);
		if (restore.kind !== "data") throw new Error(JSON.stringify(restore));
		expect(
			restore.snapshot.rows.map(({ case_type }) => case_type).sort(),
		).toEqual(workerRecords ? ["commcare-user", "patient"] : ["patient"]);
		if (workerRecords)
			expect(restore.snapshot.rows).toContainEqual(
				expect.objectContaining({
					case_type: "commcare-user",
					external_id: ACTOR,
					owner_id: ACTOR,
					properties: expect.objectContaining({ hq_user_id: ACTOR }),
				}),
			);
		const moduleUuid = doc.moduleOrder[0];
		expect(
			await loadCasesAction({
				appId: APP,
				moduleUuid,
				caseType: "patient",
				blueprint: toRscSerializableDoc(doc),
				caseListConfig: doc.modules[moduleUuid].caseListConfig,
				device,
				search: true,
				searchSubmission: crypto.randomUUID(),
				inputValues: {},
				page: { offset: 0, limit: 10 },
			}),
		).toMatchObject(
			workerRecords
				? { kind: "invalid-search", message: "Enter a name" }
				: { kind: "rows", rows: [{ case_id: "restore-patient" }] },
		);
		expect(await store.readWorkerRecord?.(APP)).toEqual({
			case: undefined,
			hasHistory: false,
		});
	}
});

it("matches literal HQ Search property keys without treating them as record metadata", async () => {
	const keys = ["_x", "date-opened", "external-id"] as const;
	const doc = buildDoc({
		appId: APP,
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseSearchConfig: {},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: keys.map((name) => ({
						uuid: testUuid(`literal-case-search-${name}`),
						kind: "parameter",
						name,
						label: "Stored reference",
						type: "text",
						sendAnswer: true,
					})),
				},
				forms: [
					{
						name: "Follow-up",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	await h.seedProjectMember(ACTOR, PROJECT, "owner");
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic literal search property secret");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
	VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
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
	for (const id of ["literal-search-wanted", "literal-search-neighbor"]) {
		await store.insert({
			appId: APP,
			row: {
				case_id: id,
				case_type: "patient",
				case_name: "Same patient name",
				external_id:
					id === "literal-search-neighbor" ? "answer-2" : "metadata-only",
				properties: {},
			},
		});
	}
	// The exact keys were stored in HQ case transactions as data. Loading that
	// shape is independent of Nova's ordinary case-property naming controls.
	for (const [i, key] of keys.entries())
		await sql`update cases
			set properties = properties || jsonb_build_object(${key}::text, ${`answer-${i}`}::text)
			where app_id = ${APP} and project_id = ${PROJECT} and case_id = 'literal-search-wanted'`.execute(
			h.db(),
		);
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
	if (saved.kind !== "saved") throw new Error(JSON.stringify(saved));
	const [moduleUuid] = doc.moduleOrder;
	const previewRun = crypto.randomUUID();
	const device = {
		...webAppsDevice(),
		searchConfiguration: {
			target: LOCAL,
			revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
		},
	};
	for (const [index, key] of keys.entries()) {
		const result = await loadCasesAction({
			appId: APP,
			moduleUuid,
			caseType: "patient",
			blueprint: toRscSerializableDoc(doc),
			caseListConfig: doc.modules[moduleUuid].caseListConfig,
			search: true,
			previewRun,
			searchSubmission: crypto.randomUUID(),
			device,
			inputValues: { [key]: `answer-${index}` },
			page: { offset: 0, limit: 10 },
		});
		if (result.kind !== "rows") throw new Error(JSON.stringify(result));
		expect(result.rows.map((row) => row.case_id)).toEqual([
			"literal-search-wanted",
		]);
	}
	const [form] = doc.formOrder[moduleUuid];
	const opening = await readFormOpeningAction(
		{
			app: APP,
			module: moduleUuid,
			form,
			run: previewRun,
			entry: crypto.randomUUID(),
			bound: ["literal-search-wanted"],
			blueprintDigest: await blueprintRevisionDigest(doc),
		},
		device,
	);
	expect(opening).toMatchObject({
		kind: "opening",
		projection: { complete: true, primaryCaseIds: ["literal-search-wanted"] },
		evidence: { signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
	});
});

it("records a signed visit after choosing from the HQ child Search’s named parent answer", {
	timeout: 30_000,
}, async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/named-parent-search-choice.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...source, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const lookup = await seedRetainedDistricts(reading.lookup);
	const appId = "named-parent-search-choice";
	const original = editDoc(reading.doc, (draft) => {
		draft.appId = appId;
	});
	const [parent, child] = original.moduleOrder;
	const [parentForm] = original.formOrder[parent];
	const [visit] = original.formOrder[child];
	const edit = mutationCommitVerdict(
		original,
		[
			{
				kind: "renameModule",
				uuid: child,
				newId: "Household visits by cohort",
			},
		],
		{ kind: "available", ...lookup, projectId: PROJECT },
	);
	if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
	await h.seedAppWithBlueprint(edit.nextDoc, {
		id: appId,
		owner: ACTOR,
		projectId: PROJECT,
	});
	const proofScope = { appId, projectId: PROJECT, actorUserId: ACTOR };
	const settings = await setPreviewSearchSettings(
		{ appId, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (settings.kind !== "saved") throw new Error(JSON.stringify(settings));
	const started = await startAppTest(proofScope, {
		requestId: "named-parent-start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Record a visit from the parent’s chosen cohort",
			platform: "web-apps",
			searchTarget: LOCAL,
			scenario: {
				records: [
					{
						id: "district-1",
						caseType: "district",
						name: "District 1",
						properties: { region: "North" },
					},
					{
						id: "district-2",
						caseType: "district",
						name: "District 2",
						properties: { region: "West" },
					},
					{
						id: "household-1",
						caseType: "household",
						name: "Pilot Zinnia",
						parentId: "district-1",
						properties: { cohort: "Pilot" },
					},
					{
						id: "household-2",
						caseType: "household",
						name: "Pilot Aster",
						parentId: "district-2",
						properties: { cohort: "Pilot" },
					},
					{
						id: "person-1",
						caseType: "person",
						name: "Zinnia resident",
						parentId: "household-1",
						properties: { visit_note: "Original Zinnia" },
					},
					{
						id: "person-2",
						caseType: "person",
						name: "Aster resident",
						parentId: "household-2",
						properties: { visit_note: "Original Aster" },
					},
				],
			},
		},
	});
	let current = started;
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(proofScope, {
			testId: started.testId,
			expectedStep: current.step,
			requestId: `named-parent-${++request}`,
			action,
		});
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	const parentMenu = await step({ kind: "menu", moduleUuid: parent });
	if (parentMenu.screen === "menu")
		await step({ kind: "form", formUuid: parentForm });
	expect(
		await step({
			kind: "search",
			answers: [{ name: "cohort", value: "Pilot" }],
		}),
	).toMatchObject({ results: { kind: "rows" } });
	const household = await step({ kind: "select", caseIds: ["household-2"] });
	if (household.screen === "details") await step({ kind: "continue" });
	const childMenu = await step({ kind: "menu", moduleUuid: child });
	if (childMenu.screen === "menu")
		await step({ kind: "form", formUuid: visit });
	expect(
		await step({
			kind: "search",
			answers: [{ name: "parent_cohort", value: "Pilot" }],
		}),
	).toMatchObject({
		results: { kind: "rows", rows: [{ case_id: "person-2" }] },
	});
	const chosen = await step({ kind: "select", caseIds: ["person-2"] });
	const next =
		chosen.screen === "details" ? await step({ kind: "continue" }) : chosen;
	if (next.screen === "menu") await step({ kind: "form", formUuid: visit });
	const note = "Visit recorded from the parent’s Search";
	await step({ kind: "answer", answers: [{ path: "note", value: note }] });
	expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
	const cases = await sql<{ case_id: string; note: string }>`
		select case_id, properties ->> 'visit_note' as note
		from ${sql.id(appTestNamespace(started.testId), "cases")}
		where case_type = 'person' order by case_id
	`.execute(h.db());
	expect(cases.rows).toEqual([
		{ case_id: "person-1", note: "Original Zinnia" },
		{ case_id: "person-2", note },
	]);
	await step({ kind: "finish" });
});

it("writes the visit chosen by a related case name in an HQ-authored Search", {
	timeout: 30_000,
}, async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic related Search signing secret");
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/related-name-search-write-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...input, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const lookup = await seedRetainedDistricts(reading.lookup);
	const appId = "signed-related-name-search";
	const original = editDoc(reading.doc, (draft) => {
		draft.appId = appId;
	});
	const [moduleUuid] = original.moduleOrder;
	const form = original.formOrder[moduleUuid][1];
	const prompt = original.modules[moduleUuid].caseListConfig?.searchInputs.find(
		({ name }) => name === "parent/name",
	);
	if (prompt?.kind !== "parameter")
		throw new Error("Expected the Search field on the related case name.");
	const { uuid, ...searchInput } = prompt;
	const label = "Household name";
	const edited = mutationCommitVerdict(
		original,
		[
			{
				kind: "updateSearchInput",
				moduleUuid,
				uuid,
				searchInput: { ...searchInput, label },
			},
		],
		{ kind: "available", ...lookup, projectId: PROJECT },
	);
	if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
	const doc = edited.nextDoc;
	const caseListConfig = doc.modules[moduleUuid].caseListConfig;
	if (!caseListConfig) throw new Error("The Search menu lost its case list.");
	expect(
		caseListConfig.searchInputs.find((one) => one.uuid === uuid),
	).toMatchObject({ name: "parent/name", label });
	await h.seedAppWithBlueprint(doc, {
		id: appId,
		owner: ACTOR,
		projectId: PROJECT,
	});
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.applySchemaChange({
		appId,
		caseType: "client",
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	for (const [side, type, name] of [
		["north", "household", "North household"],
		["south", "clinic", "South clinic"],
	]) {
		const parentId = `prompt-key-${side}`;
		const clientId = `client-at-${side}`;
		await sql`insert into cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
			values (${appId}, ${PROJECT}, ${parentId}, ${type}, ${name}, 'open', ${ACTOR}, '{}'::jsonb),
			(${appId}, ${PROJECT}, ${clientId}, 'client', 'Shared client name', 'open', ${ACTOR},
			jsonb_build_object('visit_note', ${`Original ${side}`}::text, 'last_visit', '2025-01-01'))`.execute(
			h.db(),
		);
		await sql`insert into case_indices(case_id, ancestor_id, identifier, depth, relationship, target_case_type)
			values (${clientId}, ${parentId}, 'parent', 1, 'child', ${type})`.execute(
			h.db(),
		);
	}
	const settings = await setPreviewSearchSettings(
		{ appId, projectId: PROJECT },
		ACTOR,
		LOCAL,
		"0",
		{
			maximum: 500,
			propertyMatchers: { ignoredText: [], fuzzyProperties: [] },
		},
	);
	if (settings.kind !== "saved") throw new Error(JSON.stringify(settings));
	const device = {
		...webAppsDevice(),
		searchConfiguration: {
			target: LOCAL,
			revision: resolvePreviewSearchFacts(settings.catalog, LOCAL).revision,
		},
	};
	const authorized = await resolveAuthorizedPreviewContext({
		appId,
		required: "edit",
		loadBlueprint: true,
		device,
	});
	if (authorized.kind !== "ready") throw new Error(JSON.stringify(authorized));
	const inputValues = {
		client_name: "Shared client name",
		"parent/name": "North household",
	};
	const csqlRuntime = await evaluateSearchCsqlRuntime({
		doc,
		moduleUuid,
		caseListConfig,
		answers: new Map(Object.entries(inputValues)),
		session: previewSessionValues(
			previewAsMe({ id: ACTOR, name: "Amara", email: "amara@dimagi.com" }),
			device,
		),
		sessionData: {},
		caseDatabase: null,
		lookup: previewLookupData({
			definitions: lookup.definitions,
			rowsByTable: lookup.rowsByTable,
			projectRevision: "1",
		}),
	});
	const run = crypto.randomUUID();
	const search = await loadCasesAction({
		appId,
		moduleUuid,
		caseType: "client",
		blueprint: toRscSerializableDoc(doc),
		caseListConfig,
		previewRun: run,
		device,
		search: true,
		searchSubmission: crypto.randomUUID(),
		inputValues,
		csqlRuntime,
		page: { offset: 0, limit: 10 },
	});
	expect(search).toMatchObject({
		kind: "rows",
		rows: [{ case_id: "client-at-north" }],
	});
	const entry = crypto.randomUUID();
	const digest = await blueprintRevisionDigest(doc);
	const opening = await readFormOpeningAction(
		{
			app: appId,
			module: moduleUuid,
			form,
			run,
			entry,
			bound: ["client-at-north"],
			blueprintDigest: digest,
		},
		device,
	);
	if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
	expect(opening).toMatchObject({
		projection: { complete: true, primaryCaseIds: ["client-at-north"] },
		evidence: { signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
	});
	const cases = restoreOpeningCases(opening.projection.cases);
	const selected = cases.rows.find(
		({ case_id }) => case_id === "client-at-north",
	);
	if (!selected)
		throw new Error(
			"Expected the signed Search result in the form's snapshot.",
		);
	const docs = createBlueprintDocStore();
	docs.getState().load(doc);
	const controller = new EngineController();
	try {
		controller.setPreviewIdentity(authorized.identity);
		controller.setPreviewDevice(device);
		controller.setDocStore(docs);
		await controller.activateFormAsync(form, undefined, cases, undefined, {
			appId,
			boundCases: [previewCaseChoiceOf(selected)],
			menuSelections: {},
			openedEntryKey: entry,
			openingLookup: restoreOpeningLookup(opening.projection.lookup),
		});
		const note = "Visit after reopened Search";
		expect(await controller.setValueAtAsync("/data/visit_note", note)).toBe(
			true,
		);
		const prepared = await controller.computeSubmissionMutationAsync(
			{ caseIds: [selected.case_id] },
			entry,
		);
		if (!prepared) throw new Error("Expected a signed form submission.");
		const saved = await submitFormAction(
			{
				...prepared.mutation,
				formOpening: { run, module: moduleUuid, evidence: opening.evidence },
			},
			appId,
			digest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
		);
		expect(saved.kind, JSON.stringify(saved)).toBe("followup");
		const effects =
			await sql`select case_id, properties ->> 'visit_note' as note from cases
			where app_id = ${appId} and project_id = ${PROJECT} and case_type = 'client' order by case_id`.execute(
				h.db(),
			);
		expect(effects.rows).toEqual([
			{ case_id: "client-at-north", note },
			{ case_id: "client-at-south", note: "Original south" },
		]);
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
});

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
									calculate: term(searchInput(namePrompt)),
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
								calculate: term(searchInput(namePrompt)),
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
											calculate: term(searchInput(namePrompt)),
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

it("keeps a cleared hidden Region absent when Results rechecks Name", async () => {
	const { doc, moduleUuid, device, search } = await seedSearchingApp();
	vi.stubEnv("BETTER_AUTH_SECRET", "cleared search widget test");
	const region = testUuid("cleared-region");
	const blueprint = editDoc(doc, (draft) => {
		const config = draft.modules[moduleUuid].caseListConfig;
		const name = config?.searchInputs[0];
		if (!config || name?.kind !== "simple")
			throw new Error("Expected the Name prompt.");
		name.validation = {
			rule: eq(count(term(searchInput(region))), literal(0)),
			message: "Leave Region blank.",
		};
		config.searchInputs.unshift(
			hiddenSearchInputDef(region, "region", "Region", term(literal("north"))),
		);
	});
	const config = blueprint.modules[moduleUuid].caseListConfig;
	if (!config) throw new Error("Expected the Search configuration.");
	const session = previewSessionValues(
		previewAsMe({ id: ACTOR, name: "Amara", email: "amara@dimagi.com" }),
		device,
	);
	const environment = { doc: blueprint, moduleUuid };
	const opened = webSearchOpeningState(
		config.searchInputs,
		openSearchRunState(moduleUuid, config.searchInputs, session, environment),
	);
	const check = (draft: ReadonlyMap<string, string>) =>
		manualSearchSubmission(
			previewPlatformRules(device.platform),
			config,
			"patient",
			opened.widgetAnswers(new Map(draft).set("name", "Old name")),
			session,
			environment,
			{},
		);
	expect((await check(opened.draft)).errors.get("name")).toBe(
		"Leave Region blank.",
	);
	const cleared = clearSearchRun(opened, opened);
	const checked = await check(cleared.draft);
	expect(checked.errors.size).toBe(0);
	const sent = changeSearchRunDraft(cleared, opened, checked.values, true);
	const answers = withHiddenValues(sent.submitted, sent.submittedHidden);
	expect(answers).toEqual(new Map([["name", "Old name"]]));
	const { result } = await search(blueprint, Object.fromEntries(answers));
	expect(result).toMatchObject({ kind: "rows", rows: [{ case_id: "served" }] });
	const restored = restoreSearchRun(opened, opened, answers);
	expect((await check(restored.draft)).errors.size).toBe(0);
});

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
		const forged = editDoc(doc, (draft) => {
			const searched = draft.modules[moduleUuid].caseListConfig;
			if (!searched) throw new Error("Expected the Search settings.");
			searched.searchInputs = searched.searchInputs.map((field) => ({
				...field,
				name: "nickname",
			}));
		});
		const config = forged.modules[moduleUuid].caseListConfig;
		if (!config) throw new Error("Expected the Search settings.");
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
		const unsaved = edited.getState().doc;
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
		const saved = edited.getState().doc;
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
		const copy = editDoc(saved, (draft) => {
			const copied = draft.modules[moduleUuid].caseListConfig;
			if (!copied) throw new Error("Expected the Search settings.");
			copied.searchInputs = copied.searchInputs.map((field) => ({
				...field,
				name: "nickname",
			}));
		});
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

/* Android keeps the response its step got (`platform.ts::formSearchRerun`
 * is false there). A companion whose arguments read the Search's results
 * reads that response, so the list keeps it for the document it ran on even
 * where no form reads the Search; after an edit it reads nothing, and the
 * worker is asked to search again. */
it("keeps the Search response an Android companion's arguments read, for the app it ran on", async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "android companion search results");
	try {
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
			VALUES (${auth.sessionId}, ${auth.sessionId}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
		const namePrompt = testUuid("companion-results-name");
		const doc = buildDoc({
			appId: APP,
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListMenuItem: {},
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							simpleSearchInputDef(
								namePrompt,
								"name",
								"Name",
								"text",
								"case_name",
							),
							hiddenSearchInputDef(
								testUuid("companion-region"),
								"region",
								"Region",
								term(literal("")),
							),
						],
						deviceLookup: {
							action: "org.example.MATCH",
							label: "Match",
							responses: ["match"],
							extras: [
								{
									name: "found",
									uuid: testUuid("companion-results-found"),
									formula: {
										kind: "project",
										of: {
											kind: "cases",
											source: "search-results",
											where: [],
										},
										value: prop("patient", "case_name"),
									},
								},
							],
						},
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
		const moduleUuid = doc.moduleOrder[0];
		expect(moduleFormsReadSearch(doc.modules[moduleUuid])).toBe(false);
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
		await store.insert({
			appId: APP,
			row: {
				case_id: "matched",
				case_type: "patient",
				case_name: "Esi",
				properties: {},
			},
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
		const device = {
			...androidDevice(),
			searchConfiguration: {
				target: LOCAL,
				revision: resolvePreviewSearchFacts(saved.catalog, LOCAL).revision,
			},
		};
		const submission = crypto.randomUUID();
		const list = await loadCasesAction({
			appId: APP,
			caseType: "patient",
			moduleUuid,
			blueprint: toRscSerializableDoc(doc),
			caseListConfig: doc.modules[moduleUuid].caseListConfig,
			device,
			inputValues: { name: "Esi", region: "" },
			search: true,
			searchSubmission: submission,
			previewRun: crypto.randomUUID(),
			page: { offset: 0, limit: 10 },
		});
		if (list.kind !== "rows") throw new Error(JSON.stringify(list));
		expect(list.resultReceipt).toBeDefined();
		expect(list.resultReceipt).not.toBe(list.resultDetailReceipt);
		expect(list.resultDocument).toBe(await blueprintRevisionDigest(doc));
		const companion = (blueprint: BlueprintDoc) =>
			loadSearchResultsSnapshotAction({
				appId: APP,
				caseType: "patient",
				moduleUuid,
				blueprint: toRscSerializableDoc(blueprint),
				caseListConfig: blueprint.modules[moduleUuid].caseListConfig,
				device,
				inputValues: { name: "Esi" },
				searchSubmission: submission,
				resultReceipt: list.resultReceipt,
			});
		const before = await companion(doc);
		if (before.kind !== "data") throw new Error(JSON.stringify(before));
		// The companion request omits the field. Its signed response still
		// holds the empty answer Android sent alongside the edited name.
		expect(before.snapshot.formSearchAnswers).toEqual([
			["name", "Esi"],
			["region", ""],
		]);
		expect(before.snapshot.rows.map(({ case_id }) => case_id)).toEqual([
			"matched",
		]);
		const edit = mutationCommitVerdict(
			doc,
			[{ kind: "setAppName", name: "Home visits" }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		expect(await companion(edit.nextDoc)).toMatchObject({
			kind: "invalid-search",
		});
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
