import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap, withProjectContext } from "@/lib/case-store";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { setPreviewSearchSettings } from "@/lib/deployment/previewSearchSettings";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import {
	calculatedColumn,
	NEW_APP_SETTINGS,
	proseText,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	concat,
	count,
	eq,
	gt,
	ifExpr,
	literal,
	mapExpressionAst,
	prop,
	input as searchInput,
	term,
} from "@/lib/domain/expression";
import { createManagedLookupTablesInTransaction } from "@/lib/lookup/managed";
import { createLookupTable, replaceLookupRows } from "@/lib/lookup/service";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	type LaneReadInput,
	type LaneReading,
	readForLane,
} from "@/proof/reader/laneReading";
import { resolvePreviewSearchFacts } from "../../searchSettings";
import {
	loadCaseDataAction,
	loadCasesAction,
	loadSearchResultsSnapshotAction,
} from "../caseDataBinding";
import { previewAsMe, previewSessionValues } from "../identity";
import { previewLookupData } from "../lookupEvaluation";
import { resolveAuthorizedPreviewContext } from "../previewAuthorization";
import { searchForBlankKey } from "../runtimeBindings";
import {
	keepSearchResultDetail,
	readKeptSearchResultDetail,
	readKeptSearchResultDetailFrame,
	SearchDetailFrameTooLarge,
} from "../searchResultReceipt";
import {
	changeSearchRunDraft,
	openSearchRunState,
	webSearchOpeningState,
} from "../searchRunState";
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
	const secondSession = "search-response-second-session";
	for (const session of [auth.sessionId, secondSession]) {
		await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
			VALUES (${session}, ${session}, ${ACTOR}, now()+interval '1 hour', now(), now())`.execute(
			h.db(),
		);
	}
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
					searchInputs: [
						simpleSearchInputDef(
							testUuid("search-response-name"),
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
						fields: [f({ id: "note", kind: "text" })],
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
		inputValues: {},
	};
	await store.insert({
		appId: APP,
		row: {
			case_id: "served",
			case_type: "patient",
			case_name: "Old name",
			properties: {},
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
	const fresh = await loadCasesAction({
		...request,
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
	"restores standalone Details with %s",
	{ timeout: 15_000 },
	testStandaloneDetails,
);

async function testStandaloneDetails(branch: (typeof detailVariants)[number]) {
	const fixed = branch === "fixed text";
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
	const resultCalculation = concat(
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
	const shown = (isAnswered: boolean) =>
		compound
			? isAnswered
				? explicitBlank
					? "Asha / Asha / "
					: "Asha / Asha / north"
				: "Asha /  / any district"
			: fixed || !isAnswered
				? "entered=[]"
				: `entered=[${submitted}]`;
	const column = {
		...calculatedColumn(
			columnUuid,
			"Entered name",
			term(literal(onList ? "" : "local row")),
			onList
				? { visibleInDetail: false }
				: compound
					? {}
					: { notOnList: true, visibleInList: false },
		),
		...(compound
			? { searchResultCalculation: { expression: resultCalculation } }
			: {
					searchResultDetail: fixed
						? { text: "entered=[]" }
						: onList
							? { inputUuid, prefix: "", suffix: "", onList: true as const }
							: { inputUuid, prefix: "entered=[", suffix: "]" },
				}),
	};
	const ordinaryList = caseListConfig([{ field: "case_name", header: "Name" }]);
	const fixture = buildDoc({
		appId,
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
				caseSearchConfig: {},
				caseListConfig: {
					columns: [...ordinaryList.columns, column],
					listColumnOrder: [...ordinaryList.listColumnOrder, columnUuid],
					detailColumnOrder: [columnUuid, ...ordinaryList.detailColumnOrder],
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
			[answers, submitted],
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
		expect(results.rows[0].calculated[columnUuid]).toBe(
			compound ? shown(Object.keys(inputValues).length > 0) : "local row",
		);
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
				[columnUuid]: shown(true),
			},
		},
	});

	expect(
		await reopen(answered.chosen, answered.opening, { wireLanguage: "es" }),
	).toMatchObject({
		kind: "row",
		row: {
			calculated: {
				[columnUuid]: shown(true),
			},
		},
	});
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
		const original = { ...reading.doc, appId };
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

it("keeps the submitted prompt in signed Search Details after editing a retained compound calculation", async () => {
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/compound-search-result-calculation.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...input, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const lookup = await seedRetainedDistricts(reading.lookup);
	const appId = "signed-compound-search-calculation";
	const original = { ...reading.doc, appId };
	const [moduleUuid] = original.moduleOrder;
	const source = original.modules[moduleUuid].caseListConfig;
	const detail = source?.columns.find(
		(column) =>
			column.kind === "calculated" && column.header === "Search inputs",
	);
	const short = source?.columns.find(
		(column) =>
			column.kind === "calculated" &&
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
						expression: concat(row, term(literal(" / ")), ...rest),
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
			page: { offset: 0, limit: 10 },
		});
		if (list.kind !== "rows" || !list.resultReceipt)
			throw new Error(JSON.stringify(list));
		const expected = district ?? "any district";
		expect(list.rows).toMatchObject([
			{
				case_id: "compound-search-client",
				calculated: { [short.uuid]: `Two Search inputs: north: ${expected}` },
			},
		]);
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
				calculated: { [detail.uuid]: `Two Search inputs / north: ${expected}` },
			},
		});
		await store.update({
			appId,
			caseId: "compound-search-client",
			patch: { case_name: "Two Search inputs" },
		});
	}
}, 20_000);

it.each([
	["default-visible", "Seeded on entry", "Seeded on entry"],
	["default-hidden", "Seeded on entry", "Seeded on entry"],
	["default-empty", "", "Present"],
] as const)(
	"keeps a pinned default Search field in signed Details (%s)",
	async (scenario, value, observed) => {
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
		const original = { ...reading.doc, appId };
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
						header: column.header,
						expression: column.expression,
						searchResultCalculation: {
							expression: concat(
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
				case_name: "Default Search client",
				properties: {
					village: "the default must not filter this out",
					last_visit: "2025-01-01",
				},
			},
		});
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
		expect(values.get("village")).toBe(value);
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
			defaultSearch: true,
			inputValues: Object.fromEntries(values),
			page: { offset: 0, limit: 50 },
		});
		if (list.kind !== "rows" || !list.resultReceipt)
			throw new Error(
				`The default Search did not offer a result Detail: ${JSON.stringify(list)}`,
			);
		expect(list.rows.map(({ case_id }) => case_id)).toEqual([
			"default-search-client",
		]);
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
			row: { calculated: { [column.uuid]: `Checked Found: ${observed}` } },
		});
	},
	25_000,
);
