// lib/preview/engine/__tests__/searchPopulation.postgres.test.ts
//
// What a running read reads, against real Postgres through the reads the
// Server Actions call (`readCases`, `readCaseData`, `readCaseDatabaseSnapshot`).
//
// A search reads HQ's search population, the Project's open cases of the type
// (`case_search/utils.py::CaseSearchQueryBuilder._get_initial_search_es`), and
// says of each row whether the searching worker's device holds it. A browse
// list reads the worker's restore, and the restore holds the worker's claims:
// claim rows the worker owns (`CaseStore.claimCases`), each with a `host`
// extension index to the case it claims.

import { type Kysely, sql } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap, type CaseStore } from "@/lib/case-store";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import { searchConfigurationFromFacts } from "@/lib/case-store/searchConfiguration";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import type { Database } from "@/lib/case-store/sql/database";
import { readPreviewSearchFacts } from "@/lib/deployment/previewSearchSettings";
import {
	advancedSearchInputDef,
	CASE_CLAIM_CASE_TYPE,
	CASE_CLAIM_HOST_INDEX,
	type CaseType,
	NEW_APP_SETTINGS,
	simpleSearchInputDef,
} from "@/lib/domain";
import { chosenCase } from "@/lib/domain/__tests__/chosenCaseFixture";
import {
	eq,
	ifExpr,
	input,
	literal,
	matchesPattern,
	prop,
	sessionContext,
	term,
	whenInput,
} from "@/lib/domain/expression/builders";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { assertAdmittedPreviewDoc } from "../../__tests__/fixtures/admittedDoc";
import type { PreviewSearchFacts } from "../../searchSettings";
import {
	readCaseData,
	readCaseDatabaseSnapshot,
	readCases,
	runningCaseSelectionQuery,
} from "../caseDataBindingHelpers";
import { previewAsMe } from "../identity";
import { searchClaimMemberships } from "../searchClaimSelection";
import { SEARCH_CSQL_UNEVALUATED_MESSAGE } from "../searchCsqlRuntime";
import {
	type ServerSearchRequest,
	type ServerSearchWorld,
	serverRecordsRead,
} from "../serverSearchRead";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const APP_ID = "app-search-population";
const PROJECT = "project-search-population";
const WORKER = "worker-searching";
const OTHER_WORKER = "worker-other";

const MINE = "50000000-0000-0000-0000-000000000001";
const THEIRS = "50000000-0000-0000-0000-000000000002";
const CLOSED = "50000000-0000-0000-0000-000000000003";
const THEIR_VISIT = "50000000-0000-0000-0000-000000000004";

const PATIENT: CaseType = {
	name: "patient",
	properties: [
		{ name: "age", label: proseText("Age"), data_type: "int" },
		{ name: "phone", label: proseText("Phone"), data_type: "text" },
	],
};
const VISIT: CaseType = {
	name: "visit",
	parent_type: "patient",
	relationship: "extension",
	properties: [{ name: "notes", label: proseText("Notes"), data_type: "text" }],
};

const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "search_population_",
});

function storeAs(ownerId: string, facts?: PreviewSearchFacts): CaseStore {
	return new PostgresCaseStore({
		projectId: PROJECT,
		actorUserId: WORKER,
		ownerId,
		db: dbHandle.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
		// App Tests bind the selected project's matching rules to the store.
		readSearchConfiguration:
			facts &&
			(async (_tx, _scope, _selector, types) =>
				searchConfigurationFromFacts(facts, types)),
	});
}

beforeEach(async () => {
	await sql`
		INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES (${APP_ID}, ${WORKER}, ${PROJECT}, 'Search population', 'search population')
	`.execute(dbHandle.db);
	const doc = assertAdmittedPreviewDoc(
		buildDoc({
			appId: APP_ID,
			caseTypes: [PATIENT, VISIT],
			modules: [PATIENT, VISIT].map((type) => ({
				name: type.name,
				caseType: type.name,
				caseListMenuItem: {},
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [],
			})),
		}),
	);
	const mine = storeAs(WORKER);
	for (const caseType of [PATIENT.name, VISIT.name, CASE_CLAIM_CASE_TYPE])
		await mine.applySchemaChange({
			appId: APP_ID,
			caseType,
			caseTypeSchemas: buildCaseTypeMap(doc),
		});
	const row = (caseId: string, caseName: string, status = "open") => ({
		appId: APP_ID,
		row: {
			case_id: caseId,
			case_type: "patient",
			case_name: caseName,
			status,
			properties: {},
		},
	});
	await mine.insert(row(MINE, "Mine"));
	const theirs = storeAs(OTHER_WORKER);
	await theirs.insert(row(THEIRS, "Theirs"));
	await theirs.insert(row(CLOSED, "Closed", "closed"));
	await theirs.insert({
		appId: APP_ID,
		row: {
			case_id: THEIR_VISIT,
			case_type: "visit",
			case_name: "Their visit",
			status: "open",
			parent_case_id: THEIRS,
			properties: {},
		},
		parentRelationship: "extension",
	});
});

const OWNED = { ownerIds: [WORKER] } as const;

/** The searching worker claims another worker's case, as choosing it from a
 *  search does (`claimSearchedCasesAction`). */
async function claimTheirs(): Promise<void> {
	const claimed = await storeAs(WORKER).claimCases({
		appId: APP_ID,
		caseIds: [THEIRS],
	});
	expect(claimed).toEqual({ created: [THEIRS], alreadyClaimed: [] });
}

function heldById(
	rows: readonly { case_id: string; heldOnDevice?: boolean }[],
) {
	return Object.fromEntries(rows.map((row) => [row.case_id, row.heldOnDevice]));
}

function runningWorld(doc: ServerSearchWorld["doc"]): ServerSearchWorld {
	const identity = previewAsMe({ id: WORKER, name: "Current worker" }, doc);
	if (!identity) throw new Error("Missing worker");
	return {
		appId: APP_ID,
		projectId: PROJECT,
		doc,
		language: "eng",
		device: webAppsDevice(),
		identity,
		deviceCases: { rows: [], indices: [] },
		lookup: {
			projectRevision: parseLookupRevision("1"),
			definitions: [],
			rowsByTable: new Map(),
		},
		caseTypeSchemas: buildCaseTypeMap(doc),
		timeZone: "UTC",
		restoreScope: OWNED,
		selections: {},
	};
}

async function recordIds(
	world: ServerSearchWorld,
	request: ServerSearchRequest,
) {
	const result = await serverRecordsRead(
		world,
		request,
		(reason) => new Error(reason),
	);
	if (!result.read) throw new Error("No record list");
	const resultRows = await readCases(storeAs(WORKER), {
		...result.read,
		page: { offset: 0, limit: 10 },
	});
	if (resultRows.kind === "empty") return [];
	if (resultRows.kind !== "rows")
		throw new Error("Could not read the record list");
	return resultRows.rows.map((row) => row.case_id).sort();
}

const list = (name: string) => ({
	name,
	caseType: "patient",
	caseListMenuItem: {},
	caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
	forms: [],
});

describe("a search's population", () => {
	it("checks a worker pattern in both Search results and the claim of an unheld case", async () => {
		const alternate = testUuid("alternate-patient");
		await storeAs(OTHER_WORKER).insert({
			appId: APP_ID,
			row: {
				case_id: alternate,
				case_type: PATIENT.name,
				case_name: "Alternate",
				status: "open",
				properties: {},
			},
		});
		const people = list("People");
		const field = testUuid("worker-pattern");
		const pattern = input(field);
		const named = (name: string) =>
			eq(prop(PATIENT.name, "case_name"), literal(name));
		people.caseListConfig.searchInputs = [
			advancedSearchInputDef(
				field,
				"pattern",
				"Worker pattern",
				"text",
				whenInput(
					pattern,
					ifExpr(
						eq(pattern, literal("[")),
						named("Mine"),
						ifExpr(
							matchesPattern(sessionContext("username"), term(pattern)),
							named("Theirs"),
							named("Alternate"),
						),
					),
				),
			),
		];
		const doc = assertAdmittedPreviewDoc(
			buildDoc({ appId: APP_ID, caseTypes: [PATIENT], modules: [people] }),
		);
		const store = storeAs(WORKER);
		const restore = { appId: APP_ID, restoreScope: OWNED };
		const world = {
			...runningWorld(doc),
			deviceCases: await store.readDeviceCaseDatabase(restore),
		};
		const request = (value: string) => ({
			moduleUuid: doc.moduleOrder[0],
			answers: [{ name: "pattern", value }],
		});
		const results = async (value: string) => {
			const { read, refusal } = await serverRecordsRead(
				world,
				request(value),
				(reason) => new Error(reason),
			);
			if (!read) throw new Error(refusal ?? "No Search results read");
			const page = await readCases(store, {
				...read,
				page: { offset: 0, limit: 10 },
			});
			if (page.kind !== "rows") throw new Error(page.kind);
			return heldById(page.rows);
		};
		// "[" would fail to compile if Search evaluated both branches. Java's
		// inline flag lets the next answer match the username "Current worker".
		const matching = "(?i)^current";
		expect(await results("[")).toEqual({ [MINE]: true });
		expect(await results(matching)).toEqual({ [THEIRS]: false });
		expect(await results("(?i)^other")).toEqual({ [alternate]: false });
		// A malformed pattern that the worker does reach must never
		// open the full population.
		await expect(results("(")).rejects.toThrow(SEARCH_CSQL_UNEVALUATED_MESSAGE);

		const claim = async (caseId: string) => {
			const caseIds = [caseId];
			const fromSearches = await searchClaimMemberships(
				world,
				[{ ...request(matching), caseIds }],
				[],
			);
			return store.claimCases({ appId: APP_ID, caseIds, fromSearches });
		};
		await expect(claim(alternate)).rejects.toMatchObject({
			name: "CaseNotFoundError",
			caseId: alternate,
		});
		expect(await store.countClaims({ appId: APP_ID })).toBe(0);
		expect(await claim(THEIRS)).toEqual({
			created: [THEIRS],
			alreadyClaimed: [],
		});
		const snapshot = await store.readDeviceCaseDatabase(restore);
		expect(snapshot.indices).toContainEqual(
			expect.objectContaining({
				identifier: CASE_CLAIM_HOST_INDEX,
				ancestor_id: THEIRS,
			}),
		);
	});

	it("sends Android answers as written and honors a rejected generated match", async () => {
		const target = { kind: "local" } as const;
		const facts = await readPreviewSearchFacts(
			dbHandle.db,
			{ appId: APP_ID, projectId: PROJECT },
			target,
		);
		const reader = storeAs(WORKER, facts);
		const quoted = `O'Brien said "hello"`;
		const plain = "12345";
		const store = storeAs(OTHER_WORKER);
		const quotedId = testUuid("quoted-phone");
		const plainId = testUuid("plain-phone");
		for (const [caseId, phone] of [
			[quotedId, quoted],
			[plainId, plain],
		] as const)
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: caseId,
					case_type: PATIENT.name,
					case_name: caseId,
					status: "open",
					properties: { phone },
				},
			});
		const search = async (
			name: string,
			value: string,
			menu: "own" | "listing" = "own",
		) => {
			const people = list("People");
			people.caseListConfig.searchInputs = [
				simpleSearchInputDef(
					testUuid("phone-field"),
					name,
					"Phone",
					"text",
					"phone",
				),
			];
			const doc = assertAdmittedPreviewDoc(
				buildDoc(
					{
						appId: APP_ID,
						appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
						caseTypes: [PATIENT],
						modules:
							menu === "own"
								? [people]
								: [
										{
											name: "Find by phone",
											caseListConfig: people.caseListConfig,
										},
										{
											...list("People"),
											forms: [
												{
													name: "Visit",
													type: "followup",
													fields: [
														f({ kind: "text", id: "note", label: "Note" }),
													],
												},
											],
										},
									],
					},
					({ modules, moduleOrder: [route, source] }) => {
						if (menu === "listing")
							modules[route].formsFromMenu = { menuUuid: source };
					},
				),
			);
			const { read } = await serverRecordsRead(
				{
					...runningWorld(doc),
					device: {
						...androidDevice(),
						searchConfiguration: { target, revision: facts.revision },
					},
				},
				{ moduleUuid: doc.moduleOrder[0], answers: [{ name, value }] },
				(reason) => new Error(reason),
			);
			if (!read) throw new Error("The phone did not send the Search request.");
			return readCases(reader, {
				...read,
				page: { offset: 0, limit: 10 },
			});
		};
		expect(await search("phone", quoted)).toMatchObject({
			kind: "rows",
			rows: [{ case_id: quotedId }],
		});
		expect(await search("lookup", plain)).toMatchObject({
			kind: "rows",
			rows: [{ case_id: plainId }],
		});
		expect(await search("lookup", quoted)).toMatchObject({ kind: "empty" });
		// The listing menu owns Search. Its source supplies the patient type.
		expect(await search("lookup", plain, "listing")).toMatchObject({
			kind: "rows",
			rows: [{ case_id: plainId }],
		});
		expect(await search("lookup", quoted, "listing")).toMatchObject({
			kind: "empty",
		});
	});

	it.each([undefined, "primary-only"] as const)(
		"requests additional record types before applying the Search selection scope %s",
		async (resultRecordTypes) => {
			const people = list("People");
			people.caseListConfig.additionalCaseTypes = [VISIT.name];
			const doc = assertAdmittedPreviewDoc(
				buildDoc({
					appId: APP_ID,
					caseTypes: [PATIENT, VISIT],
					modules: [{ ...people, caseSearchConfig: { resultRecordTypes } }],
				}),
			);
			const { read } = await serverRecordsRead(
				runningWorld(doc),
				{ moduleUuid: doc.moduleOrder[0], answers: [] },
				(reason) => new Error(reason),
			);
			if (!read) throw new Error("No Search results read");
			const store = storeAs(WORKER);
			const rows = await readCases(store, {
				...read,
				page: { offset: 0, limit: 10 },
			});
			if (rows.kind !== "rows") throw new Error(rows.kind);
			expect(rows.searchMatchCount).toBe(3);
			expect(rows.rows.map((row) => row.case_id).sort()).toEqual(
				resultRecordTypes ? [MINE, THEIRS] : [MINE, THEIRS, THEIR_VISIT],
			);
		},
	);

	it("keeps an Android browse inside the restore until the worker submits the default-results Search action", async () => {
		const moduleUuid = testUuid("search-population-list-first");
		const list = caseListConfig([{ field: "case_name", header: "Name" }]);
		list.searchInputs = [
			simpleSearchInputDef(
				testUuid("search-population-name"),
				"name_query",
				"Name",
				"text",
				"case_name",
			),
		];
		const doc = assertAdmittedPreviewDoc(
			buildDoc({
				appId: APP_ID,
				appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
				caseTypes: [PATIENT],
				modules: [
					{
						uuid: moduleUuid,
						name: "Patients",
						caseType: PATIENT.name,
						caseListMenuItem: {},
						caseListConfig: list,
						caseSearchConfig: { workflow: "listFirstWithDefaultResults" },
						forms: [],
					},
				],
			}),
		);
		const identity = previewAsMe({ id: WORKER, name: "Worker" }, doc);
		if (!identity) throw new Error("The app has no worker.");
		const world: ServerSearchWorld = {
			projectId: PROJECT,
			doc: doc,
			appId: APP_ID,
			language: "eng",
			identity,
			device: androidDevice(),
			deviceCases: { rows: [], indices: [] },
			lookup: { projectRevision: "1", definitions: [], rowsByTable: new Map() },
			caseTypeSchemas: buildCaseTypeMap(doc),
			timeZone: "UTC",
			restoreScope: OWNED,
			selections: {},
		};
		const store = storeAs(WORKER);
		const rowsAt = async (
			answers?: readonly { name: string; value: string }[],
		) => {
			const { read } = await serverRecordsRead(
				world,
				{ moduleUuid, answers },
				(reason) => new Error(reason),
			);
			if (!read) throw new Error("The worker cannot read this screen.");
			const rows = await readCases(store, {
				...read,
				page: { offset: 0, limit: 10 },
			});
			if (rows.kind !== "rows") throw new Error(rows.kind);
			return rows.rows;
		};
		expect(heldById(await rowsAt())).toEqual({ [MINE]: undefined });
		expect(
			heldById(await rowsAt([{ name: "name_query", value: "Theirs" }])),
		).toEqual({ [THEIRS]: false });
		expect(heldById(await rowsAt())).toEqual({ [MINE]: undefined });
	});

	it("rechecks a carried ID with the owner rule in the form list's filter bracket", async () => {
		await claimTheirs();
		const recheck = async (excludedOwner?: string) => {
			const people = list("People");
			people.caseListConfig.filter = term(literal(2));
			const doc = assertAdmittedPreviewDoc(
				buildDoc({
					appId: APP_ID,
					caseTypes: [PATIENT],
					modules: [
						{
							...people,
							...(excludedOwner && {
								caseSearchConfig: {
									searchActionEnabled: false,
									excludedOwnerIds: term(literal(excludedOwner)),
								},
							}),
						},
					],
				}),
			);
			const { read } = await serverRecordsRead(
				runningWorld(doc),
				{
					moduleUuid: doc.moduleOrder[0],
					formEntry: { chosenCaseIds: {}, sessionData: {} },
				},
				(reason) => new Error(reason),
			);
			if (!read?.restoreScope) throw new Error("Expected a local form list");
			const query = runningCaseSelectionQuery(read);
			const selected = await storeAs(WORKER).query({
				...query,
				caseIds: [MINE],
			});
			return selected.map((row) => row.case_id);
		};
		// MINE is the first restored row. [2] selects the second row, while
		// [2 and owner-test] selects either row whose owner passes.
		expect(await recheck()).toEqual([]);
		expect(await recheck("unrelated-owner")).toEqual([MINE]);
		expect(await recheck(WORKER)).toEqual([]);
	});

	it("requires and applies the menu parent on an implicit Advanced form choice", async () => {
		await claimTheirs();
		const built = buildDoc({
			appId: APP_ID,
			caseTypes: [PATIENT, VISIT],
			modules: [
				list("People"),
				{
					name: "Visits",
					caseType: "visit",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Visit" },
					]),
					forms: ["Review", "Update"].map((name) => ({
						name,
						type: "followup" as const,
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					})),
				},
			],
		});
		const [people, visits] = built.moduleOrder;
		const doc = editDoc(built, (doc) => {
			doc.modules[visits].heldKind = "advanced";
			doc.modules[visits].parentCaseModuleUuid = people;
		});
		const world = runningWorld(doc);
		const request = {
			moduleUuid: visits,
			listPurpose: "form-selection" as const,
		};
		await expect(recordIds(world, request)).rejects.toThrow("parent-required");
		const visitsOf = (caseId: string) =>
			recordIds(
				{
					...world,
					selections: {
						[people]: { caseType: "patient", cases: [{ caseId }] },
					},
				},
				request,
			);
		expect(await visitsOf(MINE)).toEqual([]);
		expect(await visitsOf(THEIRS)).toEqual([THEIR_VISIT]);
	});

	it("keeps a restored case out of a form choice when its owner is excluded, while the standalone advanced list still offers it", async () => {
		await claimTheirs();
		const built = buildDoc({
			appId: APP_ID,
			caseTypes: [PATIENT],
			modules: [list("People")],
		});
		const moduleUuid = built.moduleOrder[0];
		const doc = editDoc(built, (doc) => {
			doc.modules[moduleUuid] = {
				...doc.modules[moduleUuid],
				heldKind: "advanced",
				caseSearchConfig: {
					searchActionEnabled: false,
					excludedOwnerIds: term(literal(OTHER_WORKER)),
				},
			};
		});
		const world = runningWorld(doc);
		expect(
			await recordIds(world, {
				moduleUuid,
				formEntry: { chosenCaseIds: {}, sessionData: {} },
			}),
		).toEqual([MINE]);
		expect(
			await recordIds(world, { moduleUuid, listPurpose: "advanced-list-item" }),
		).toEqual([MINE, THEIRS]);
	});

	it("retains a restored case on the standalone list while its separate remote Search excludes that owner", async () => {
		await claimTheirs();
		const built = buildDoc({
			appId: APP_ID,
			caseTypes: [PATIENT],
			modules: [list("People")],
		});
		const moduleUuid = built.moduleOrder[0];
		const doc = editDoc(built, (doc) => {
			doc.modules[moduleUuid] = {
				...doc.modules[moduleUuid],
				heldKind: "advanced",
				caseSearchConfig: {
					workflow: "listFirst",
					excludedOwnerIds: term(literal(OTHER_WORKER)),
				},
			};
		});
		const world = runningWorld(doc);
		expect(
			await recordIds(world, { moduleUuid, listPurpose: "advanced-list-item" }),
		).toEqual([MINE, THEIRS]);
		expect(
			await recordIds(world, {
				moduleUuid,
				listPurpose: "advanced-list-item",
				answers: [],
			}),
		).toEqual([MINE]);
	});
	it("filters a later form choice using the earlier list in this entry, even when the menu last selected a different case", async () => {
		await claimTheirs();
		const built = buildDoc({
			appId: APP_ID,
			caseTypes: [PATIENT],
			modules: [list("People"), list("Confirm person")],
		});
		const [source, later] = built.moduleOrder;
		const config = built.modules[later].caseListConfig;
		if (!config) throw new Error("Missing case list");
		const doc = editDoc(built, (doc) => {
			doc.modules[later] = {
				...doc.modules[later],
				caseListConfig: {
					...config,
					filter: eq(prop("patient", "case_id"), chosenCase(source)),
				},
			};
		});
		const world = {
			...runningWorld(doc),
			selections: {
				[source]: {
					caseType: "patient",
					cases: [{ caseId: THEIRS, caseName: "Theirs" }],
				},
			},
		};
		for (const caseId of [MINE, THEIRS]) {
			expect(
				await recordIds(world, {
					moduleUuid: later,
					formEntry: {
						chosenCaseIds: { [source]: caseId },
						sessionData: {},
					},
				}),
			).toEqual([caseId]);
		}
	});

	it("reads the Project's open cases past the restore and says which the device holds", async () => {
		const result = await readCases(storeAs(WORKER), {
			tileGrouping: "grouped",
			appId: APP_ID,
			caseType: "patient",
			reading: SEARCH_READING,
			page: { offset: 0, limit: 10 },
			searchPopulation: { heldBy: OWNED },
		});
		if (result.kind !== "rows")
			throw new Error(`expected rows, got ${result.kind}`);
		// A case another worker owns is found; a closed one is not.
		expect(heldById(result.rows)).toEqual({ [MINE]: true, [THEIRS]: false });
		// HQ's search is not a restore, so Results say nothing is left out.
		expect(result.outsideRestoreCount).toBeUndefined();
		expect(result.totalCount).toBe(2);
	});

	it("reads a case as one the device holds once its claim row exists", async () => {
		const search = () =>
			readCases(storeAs(WORKER), {
				tileGrouping: "grouped",
				appId: APP_ID,
				caseType: "patient",
				reading: SEARCH_READING,
				page: { offset: 0, limit: 10 },
				searchPopulation: { heldBy: OWNED },
			});
		const before = await search();
		if (before.kind !== "rows")
			throw new Error(`expected rows, got ${before.kind}`);
		expect(heldById(before.rows)).toEqual({ [MINE]: true, [THEIRS]: false });
		await claimTheirs();
		const after = await search();
		if (after.kind !== "rows")
			throw new Error(`expected rows, got ${after.kind}`);
		expect(heldById(after.rows)).toEqual({ [MINE]: true, [THEIRS]: true });
	});

	it("checks a several-case selection against the same population", async () => {
		const result = await readCases(storeAs(WORKER), {
			tileGrouping: "grouped",
			appId: APP_ID,
			caseType: "patient",
			reading: CASEDB_READING,
			caseIds: [THEIRS, CLOSED],
			searchPopulation: { heldBy: OWNED },
		});
		if (result.kind !== "rows")
			throw new Error(`expected rows, got ${result.kind}`);
		expect(result.rows.map((row) => row.case_id)).toEqual([THEIRS]);
	});

	it("opens Details of a searched case another worker owns", async () => {
		const searched = await readCaseData(storeAs(WORKER), {
			appId: APP_ID,
			caseType: "patient",
			caseId: THEIRS,
			reading: SEARCH_READING,
			ancestorDepth: 0,
			searchPopulation: { heldBy: OWNED },
		});
		expect(searched).toMatchObject({
			kind: "row",
			row: { case_id: THEIRS, heldOnDevice: false },
		});
		const onDevice = await readCaseData(storeAs(WORKER), {
			appId: APP_ID,
			caseType: "patient",
			caseId: THEIRS,
			reading: CASEDB_READING,
			ancestorDepth: 0,
			restoreScope: OWNED,
		});
		expect(onDevice).toEqual({ kind: "missing" });
	});
});

describe("a browse list and the device", () => {
	it("reads the restore and counts what it leaves out", async () => {
		const result = await readCases(storeAs(WORKER), {
			tileGrouping: "grouped",
			appId: APP_ID,
			caseType: "patient",
			reading: CASEDB_READING,
			page: { offset: 0, limit: 10 },
			restoreScope: OWNED,
		});
		if (result.kind !== "rows")
			throw new Error(`expected rows, got ${result.kind}`);
		expect(result.rows.map((row) => row.case_id)).toEqual([MINE]);
		expect(result.rows[0]?.heldOnDevice).toBeUndefined();
		expect(result.outsideRestoreCount).toBeGreaterThan(0);
	});

	it("holds a claimed case in the list, the preload and the device snapshot", async () => {
		await claimTheirs();
		const list = await readCases(storeAs(WORKER), {
			tileGrouping: "grouped",
			appId: APP_ID,
			caseType: "patient",
			reading: CASEDB_READING,
			page: { offset: 0, limit: 10 },
			restoreScope: OWNED,
		});
		if (list.kind !== "rows")
			throw new Error(`expected rows, got ${list.kind}`);
		expect(list.rows.map((row) => row.case_id).sort()).toEqual([MINE, THEIRS]);
		expect(
			await readCaseData(storeAs(WORKER), {
				appId: APP_ID,
				caseType: "patient",
				caseId: THEIRS,
				reading: CASEDB_READING,
				ancestorDepth: 0,
				restoreScope: OWNED,
			}),
		).toMatchObject({ kind: "row", row: { case_id: THEIRS } });
		const snapshot = await readCaseDatabaseSnapshot(storeAs(WORKER), {
			appId: APP_ID,
			restoreScope: OWNED,
		});
		// The claimed case is live, so its open extension comes with it, as
		// it would through HQ's claim, and the device holds the claim row.
		const claims = snapshot.rows.filter(
			(row) => row.case_type === CASE_CLAIM_CASE_TYPE,
		);
		expect(claims).toHaveLength(1);
		expect(
			snapshot.rows
				.filter((row) => row.case_type !== CASE_CLAIM_CASE_TYPE)
				.map((row) => row.case_id)
				.sort(),
		).toEqual([MINE, THEIRS, THEIR_VISIT].sort());
		expect(snapshot.indices).toContainEqual(
			expect.objectContaining({ case_id: THEIR_VISIT, ancestor_id: THEIRS }),
		);
		expect(snapshot.indices).toContainEqual(
			expect.objectContaining({
				case_id: claims[0]?.case_id,
				ancestor_id: THEIRS,
				identifier: CASE_CLAIM_HOST_INDEX,
				relationship: "extension",
			}),
		);
	});
});
