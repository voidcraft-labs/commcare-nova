// Real Postgres acceptance: tenant isolation, reads, writes, and submission effects.
// Pure projections and mocked action contracts live in the sibling files.
import { type Kysely, sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import {
	buildCaseTypeMap,
	type CaseOperationProgram,
	CasePropertiesValidationError,
	type CaseStore,
	type EnvelopeCaseOperation,
	type JsonObject,
	SubmissionRejectedError,
} from "@/lib/case-store";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import { workerLookupSchemas } from "@/lib/case-store/sql/compileLookup";
import type { Database } from "@/lib/case-store/sql/database";
import { SLEEP_NEGATIVE } from "@/lib/case-store/sql/sleepWait";
import { lookupAppFixture } from "@/lib/commcare/__tests__/lookupAppFixtures";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	type CaseListConfig,
	type CaseType,
	calculatedColumn,
	emptyCaseListConfig,
	exactMode,
	plainColumn,
	simpleSearchInputDef,
	startsWithMode,
	tileCell,
} from "@/lib/domain";
import { availableDetailTabs } from "@/lib/domain/detailTabs";
import {
	and,
	arith,
	coalesce,
	concat,
	count,
	dateLiteral,
	type Expression,
	eq,
	gt,
	ifExpr,
	input,
	literal,
	lt,
	match,
	matchAll,
	matchNone,
	not,
	now,
	or,
	prop,
	qualifiedLiteral,
	selfPath,
	sessionContext,
	sessionUser,
	tableColumn,
	tableLookup,
	term,
	today,
	whenInput,
} from "@/lib/domain/expression";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import { webAppsDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "../../../__tests__/docHelpers";
import { assertAdmittedPreviewDoc } from "../../__tests__/fixtures/admittedDoc";
import { workerListFor } from "../../workerModule";
import { validateCaptureSubmissionProjection } from "../captureSubmissionValidation";
import {
	caseRowToFormPreload,
	mapPopulateSampleCasesError,
	mapSubmitFormError,
} from "../caseDataBindingClient";
import {
	buildCaseOperationProgramFromDoc,
	readCaseData,
	readCases,
	readDetailRecordsPage,
	readFilterPreview,
	resetSampleCases,
	SAMPLE_CASE_DEFAULT_COUNT,
	seedSampleCases,
} from "../caseDataBindingHelpers";
import type { SubmissionMutation } from "../caseDataBindingTypes";
import { previewCaseStoreOrder } from "../caseListOrder";
import { previewAsMe } from "../identity";
import type { SearchInputValues } from "../runtimeBindings";
import { searchDraftKey } from "../searchDraftKeys";
import { serverPreviewDataRefusalOf } from "../serverDataRefusal";

afterEach(() => vi.restoreAllMocks());

const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "binding_test_",
	// The schema-race witness commits a writer while a reader keeps its snapshot.
	poolMax: 2,
});

beforeEach(async () => {
	await sql`
		INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES (
			${APP_ID},
			${OWNER_A},
			${PROJECT_A},
			${"Case data binding fixture"},
			${"case data binding fixture"}
		)
	`.execute(dbHandle.db);
});

const APP_ID = "app-binding";

const OWNER_A = "owner-a";

const OWNER_B = "owner-b";

const PROJECT_A = "project-a";

const PROJECT_B = "project-b";

const FINAL_FORM_UUID = testUuid("10000000-0000-4000-8000-000000000001");

const FINAL_ENTRY_KEY = "10000000-0000-4000-8000-000000000002";

const FINAL_SUBMISSION_PROTOCOL = {
	formUuid: FINAL_FORM_UUID,
	entryKey: FINAL_ENTRY_KEY,
	attachmentRefs: [],
} as const;

/**
 * A direct CaseStore envelope fixture: a submission plus the case changes its
 * form's own case and children make, as literal values. These exercise
 * persistence and rollback, not form-authority derivation. The extension case
 * below feeds the real producer; submissionProgramAcceptance owns the
 * complete committed-document journey.
 */
type CaseSubmissionFixture = SubmissionMutation & {
	/** A registration's own case. */
	readonly primary?: {
		readonly caseType: string;
		readonly caseName?: string;
		readonly properties: JsonObject;
	};
	/** A follow-up or close form's own case: a rename and writes. */
	readonly patch?: {
		readonly caseName?: string;
		readonly properties: JsonObject;
	};
	/** The children created under the own case. */
	readonly children?: ReadonlyArray<{
		readonly caseType: string;
		readonly caseName?: string;
		readonly properties: JsonObject;
	}>;
};

const FIXTURE_OWN_UUID = testUuid("case-data-binding-own-case");

function fixtureLiteral(value: JsonObject[string]) {
	if (
		typeof value !== "string" &&
		typeof value !== "number" &&
		typeof value !== "boolean" &&
		value !== null
	)
		throw new Error("A fixture write saves one scalar value.");
	return term(literal(value));
}

/** The fixture's program: its own case first, then each child's create. */
function fixtureProgram(
	fixture: CaseSubmissionFixture,
	blueprint: BlueprintDoc,
): CaseOperationProgram | undefined {
	if (fixture.kind === "survey") return undefined;
	const formType = fixture.kind;
	const caseType = fixture.primary?.caseType ?? "patient";
	const writes = (properties: JsonObject) =>
		Object.entries(properties).map(([property, value]) => ({
			property,
			value: fixtureLiteral(value),
		}));
	const named = fixture.primary?.caseName ?? fixture.patch?.caseName;
	const envelope = (operation: EnvelopeCaseOperation["operation"]) => ({
		operation,
		guardConditions: [],
		expressionSnapshotTypes: { links: new Map<number, string>() },
	});
	return {
		formUuid: testUuid(fixture.formUuid),
		operations: [
			envelope({
				uuid: FIXTURE_OWN_UUID,
				id: caseType,
				action: "own",
				...(named === undefined ? {} : { name: term(literal(named)) }),
				writes: writes(
					fixture.primary?.properties ?? fixture.patch?.properties ?? {},
				),
			}),
			...(fixture.children ?? []).map((child, index) =>
				envelope({
					uuid: testUuid(`case-data-binding-child-${index}`),
					id: `child_${index}`,
					action: "create",
					caseType: child.caseType,
					target: { kind: "new" },
					...(child.caseName === undefined
						? {}
						: { name: term(literal(child.caseName)) }),
					writes: writes(child.properties),
					links: [
						{
							identifier: "parent",
							targetType: caseType,
							target:
								formType === "registration"
									? { kind: "op", opUuid: FIXTURE_OWN_UUID }
									: { kind: "session" },
							relationship: "child",
						},
					],
				}),
			),
		],
		ownCase: { caseType, formType },
		scopes: [{ iterations: [{ formFields: new Map() }] }],
		...(fixture.kind === "registration"
			? {}
			: { sessionCaseIds: fixture.caseIds }),
		caseTypeSchemas: buildCaseTypeMap(blueprint),
	};
}

function submissionEnvelopeArgs(
	fixture: CaseSubmissionFixture,
	appId: string,
	blueprint: BlueprintDoc,
	built?: ReturnType<typeof buildCaseOperationProgramFromDoc>,
): Parameters<CaseStore["applySubmission"]>[0] {
	const ordinary =
		built?.ordinaryAction ??
		(fixture.kind === "registration"
			? { kind: "registration" as const }
			: fixture.kind === "survey"
				? { kind: "none" as const }
				: {
						kind: fixture.kind,
						caseIds: fixture.caseIds,
						caseType: "patient",
						selection: { kind: "single" as const, maximum: 1 as const },
					});
	const program =
		built === undefined ? fixtureProgram(fixture, blueprint) : built.program;
	const {
		primary: _primary,
		patch: _patch,
		children: _children,
		...mutation
	} = fixture;
	return {
		appId,
		ordinary,
		...(program === undefined ? {} : { operations: program }),
		submissionReceipt: {
			entryKey: mutation.entryKey,
			formUuid: testUuid(mutation.formUuid),
			expectedAppMutationSeq: 0,
			blueprintDigest: FINAL_BLUEPRINT_DIGEST,
			requestDigest: canonicalJsonDigest(fixture),
		},
	};
}

/** The ids of the children a submission's creates made, in order. */
function createdChildIds(
	result: Awaited<ReturnType<CaseStore["applySubmission"]>>,
): string[] {
	return result.operations
		.filter((record) => record.action === "create" && record.executed)
		.map((record) => record.caseId);
}

function finalSubmissionDoc() {
	return buildDoc({
		appName: "Final submission protocol",
		modules: [
			{
				uuid: "10000000-0000-4000-8000-000000000003",
				name: "Module",
				forms: [
					{
						uuid: FINAL_FORM_UUID,
						name: "Form",
						type: "survey",
						fields: [
							f({
								uuid: "10000000-0000-4000-8000-000000000004",
								kind: "text",
								id: "notes",
							}),
						],
					},
				],
			},
		],
	});
}

const FINAL_BLUEPRINT_DIGEST = canonicalJsonDigest(
	toPersistableDoc(finalSubmissionDoc()),
);

const ALICE_CASE_ID = "40000000-0000-0000-0000-000000000001";

const BOB_CASE_ID = "40000000-0000-0000-0000-000000000002";

const HOUSEHOLD_CASE_ID = "40000000-0000-0000-0000-000000000003";

const VISIT_CASE_ID = "40000000-0000-0000-0000-000000000004";

const PATIENT_CASE_TYPE: CaseType = {
	name: "patient",
	properties: [{ name: "age", label: proseText("Age"), data_type: "int" }],
};

const VISIT_CASE_TYPE: CaseType = {
	name: "visit",
	parent_type: "patient",
	properties: [{ name: "notes", label: proseText("Notes"), data_type: "text" }],
};

const HOUSEHOLD_CASE_TYPE: CaseType = {
	name: "household",
	properties: [{ name: "head_name", label: proseText("Head of household") }],
};

const FORMATTED_PROPS_CASE_TYPE: CaseType = {
	name: "patient",
	properties: [
		{ name: "age", label: proseText("Age"), data_type: "int" },
		{ name: "weight", label: proseText("Weight"), data_type: "decimal" },
		{ name: "dob", label: proseText("DOB"), data_type: "date" },
		{ name: "wake_time", label: proseText("Wake time"), data_type: "time" },
		{ name: "last_seen", label: proseText("Last seen"), data_type: "datetime" },
		{ name: "home_location", label: proseText("Home"), data_type: "geopoint" },
	],
};

function buildBlueprint(caseTypes: CaseType[]) {
	return assertAdmittedPreviewDoc(
		buildDoc({
			appId: APP_ID,
			caseTypes,
			modules: caseTypes.map((type) => ({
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
}

function makeStore(
	projectId: string,
	actorUserId: string = projectId,
	/** The CommCare worker rows are owned by — a persona, when Preview is
	 *  running as one. Defaults to the acting member. */
	ownerId: string = actorUserId,
): CaseStore {
	return new PostgresCaseStore({
		projectId,
		actorUserId,
		ownerId,
		db: dbHandle.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

async function seedSchema(
	store: CaseStore,
	blueprint: BlueprintDoc,
	caseType: string,
): Promise<void> {
	await store.applySchemaChange({
		appId: APP_ID,
		caseType,
		caseTypeSchemas: buildCaseTypeMap(blueprint),
	});
}

describe("a submission made while previewing as a persona", () => {
	const PERSONA = "aa000000-0000-4000-8000-00000000000a";

	it("owns every case it creates by the persona, not the signed-in member", async () => {
		const store = makeStore(PROJECT_A, OWNER_A, PERSONA);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		const result = await store.applySubmission(
			submissionEnvelopeArgs(
				{
					kind: "registration",
					...FINAL_SUBMISSION_PROTOCOL,
					primary: {
						caseType: "patient",
						caseName: "Alice",
						properties: {},
					},
					children: [],
				},
				APP_ID,
				blueprint,
			),
		);

		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		const created = rows.find((r) => r.case_id === result.primaryCaseIds[0]);
		expect(created?.owner_id).toBe(PERSONA);
		expect(created?.owner_id).not.toBe(OWNER_A);
	});

	it("owns sample data by the persona too — the bulk path agrees with the single-row one", async () => {
		const store = makeStore(PROJECT_A, OWNER_A, PERSONA);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		await store.generateSampleData({
			appId: APP_ID,
			caseType: PATIENT_CASE_TYPE,
			count: 2,
			seed: "persona-owner",
		});

		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) expect(row.owner_id).toBe(PERSONA);
	});

	it("owns rows by the member when no persona is acting", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		const result = await store.applySubmission(
			submissionEnvelopeArgs(
				{
					kind: "registration",
					...FINAL_SUBMISSION_PROTOCOL,
					primary: {
						caseType: "patient",
						caseName: "Alice",
						properties: {},
					},
					children: [],
				},
				APP_ID,
				blueprint,
			),
		);
		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(
			rows.find((r) => r.case_id === result.primaryCaseIds[0])?.owner_id,
		).toBe(OWNER_A);
	});
});

describe("readCases", () => {
	it("draws once per lookup row for each case ordered after Search", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const { table, rows } = lookupAppFixture();
		const code = table.columns[0].id;
		// Repeated source IDs make the restore position significant. The
		// first match must sometimes skip the first row, and the count must
		// sometimes be strictly between zero and the number of rows.
		const fixture = Array.from({ length: 64 }, (_, index) => ({
			...rows[0],
			values: { [code]: `item-${index}` },
		}));
		const samples = [
			lt({ kind: "call", fn: "random", args: [] }, literal(0.25)),
			match({ kind: "call", fn: "uuid", args: [] }, "a", "starts-with"),
			match(
				{ kind: "call", fn: "uuid", args: [term(literal(1))] },
				"A",
				"starts-with",
			),
		];
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		const rules = [
			...samples.map((test) =>
				count({ kind: "table-rows", tableId: table.id, where: [test] }),
			),
			tableLookup(table.id, code, samples[0]),
		].map((expression, priority) => ({
			uuid: testUuid(`lookup-draw-${priority}`),
			expression,
			direction: "asc" as const,
			priority,
		}));
		config.calculatedSorts = rules;
		const doc = buildDoc({
			appId: APP_ID,
			caseTypes: [PATIENT_CASE_TYPE],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListMenuItem: {},
					caseListConfig: config,
					caseSearchConfig: {},
				},
			],
		});
		await seedSchema(store, doc, "patient");
		await sql`insert into cases
			(case_id, case_name, case_type, app_id, project_id, owner_id, status,
			 opened_on, modified_on, properties)
			select n::text, n::text, 'patient', ${APP_ID}, ${PROJECT_A}, ${OWNER_A},
				'open', now(), now(), '{}' from generate_series(1, 40) n`.execute(
			dbHandle.db,
		);
		const order = previewCaseStoreOrder(
			{ ...doc.modules[doc.moduleOrder[0]], caseType: "patient" },
			doc,
			config,
			"eng",
			undefined,
			"search",
		);
		const read = async (drawLoad?: string) => {
			const result = await readCases(store, {
				appId: APP_ID,
				caseType: "patient",
				reading: SEARCH_READING,
				tileGrouping: "flat",
				caseTypeSchemas: buildCaseTypeMap(doc),
				caseListConfig: config,
				lookupTableSchemas: workerLookupSchemas(PROJECT_A, {
					definitions: [table],
					rowsByTable: new Map([[table.id, fixture]]),
				}),
				searchPopulation: {
					heldBy: { ownerIds: [OWNER_A] },
					request: { maximum: 500 },
				},
				order: { ...order, drawLoad },
				page: { offset: 0, limit: 50 },
			});
			if (result.kind !== "rows") throw new Error(result.kind);
			const values = rules.map(({ uuid }) =>
				result.rows.map(({ calculated }) => calculated[uuid]),
			);
			for (const counts of values.slice(0, -1)) {
				expect(
					counts.some((n) => Number(n) > 0 && Number(n) < fixture.length),
				).toBe(true);
				expect(new Set(counts).size).toBeGreaterThan(1);
			}
			const firstMatches = values[3];
			expect(firstMatches.some((v) => /^item-[1-9]/.test(String(v)))).toBe(
				true,
			);
			return values;
		};
		const load = testUuid("lookup-list");
		const held = await read(load);
		expect(await read(load)).toEqual(held);
		const web = await read();
		expect(await read()).not.toEqual(web);
	});

	it("counts an out-of-catalog case type within the worker's restore", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		const chosen = ["patient-a", "patient-b"];
		for (const id of chosen)
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: id,
					case_type: "patient",
					case_name: id,
					status: "open",
					properties: {},
				},
			});
		const addVisit = (id: string, worker: string) =>
			sql`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,opened_on,properties)
				VALUES (${APP_ID},${PROJECT_A},${id},'visit',${id},'open',${worker},now(),'{}')`.execute(
				dbHandle.db,
			);
		const countOf = (caseType: string) =>
			count({
				kind: "cases",
				source: "casedb",
				where: [eq({ kind: "case-row-type" }, { kind: "case-type", caseType })],
			});
		const offered = async (threshold: number) => {
			const result = await readCases(store, {
				appId: APP_ID,
				caseType: "patient",
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				restoreScope: { ownerIds: [OWNER_A] },
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					filter: gt(
						countOf("patient"),
						arith("div", term(literal(threshold)), countOf("visit")),
					),
				},
			});
			if (result.kind === "rows")
				return result.rows.map((row) => row.case_id).sort();
			expect(result.kind).toBe("empty");
			return [];
		};
		await addVisit("outside-restore", OWNER_B);
		expect(await offered(2)).toEqual([]);
		expect(await offered(0)).toEqual([]);
		expect(await offered(-2)).toEqual(chosen);
		await addVisit("restored-one", OWNER_A);
		expect(await offered(2)).toEqual([]);
		await addVisit("restored-two", OWNER_A);
		expect(await offered(2)).toEqual(chosen);
	});

	it("returns the empty arm when no rows exist", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(result.kind).toBe("empty");
	});

	it("returns the rows arm with the inserted rows", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "test-case",
				status: "open",
				properties: { age: 30 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "test-case",
				status: "open",
				properties: { age: 45 },
			},
		});

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(2);
		const ids = result.rows.map((r) => r.case_id).sort();
		expect(ids).toEqual([ALICE_CASE_ID, BOB_CASE_ID].sort());
	});

	it("checks selected device IDs against the filter without computing list order or display values", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const code = calculatedColumn(
			testUuid("code"),
			"Code",
			term(prop("patient", "case_id")),
		);
		const config = resolveCaseListConfig({
			columns: [plainColumn(testUuid("name"), "case_name", "Name"), code],
			searchInputs: [],
			filter: eq(prop("patient", "case_name"), literal("Alice")),
			calculatedSorts: [
				{
					uuid: testUuid("wait"),
					priority: 0,
					direction: "asc",
					expression: {
						kind: "call",
						fn: "sleep",
						args: [term(literal(-1)), term(prop("patient", "case_name"))],
					},
				},
			],
		});
		const doc = buildDoc({
			appId: APP_ID,
			caseTypes: [PATIENT_CASE_TYPE],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListMenuItem: {},
					caseListConfig: config,
				},
			],
		});
		await seedSchema(store, doc, "patient");
		for (const [id, name] of [
			[ALICE_CASE_ID, "Alice"],
			[BOB_CASE_ID, "Bob"],
		]) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: id,
					case_type: "patient",
					case_name: name,
					status: "open",
					properties: {},
				},
			});
		}
		const mod = { ...doc.modules[doc.moduleOrder[0]], caseType: "patient" };
		const args = {
			appId: APP_ID,
			caseType: "patient",
			tileGrouping: "flat" as const,
			reading: CASEDB_READING,
			caseIds: [ALICE_CASE_ID, BOB_CASE_ID],
			caseTypeSchemas: buildCaseTypeMap(doc),
			caseListConfig: config,
			order: previewCaseStoreOrder(
				mod,
				doc,
				config,
				"eng",
				undefined,
				"case",
				"android",
			),
		};
		const badWait = {
			code: "22P02",
			message: expect.stringContaining(SLEEP_NEGATIVE),
		};
		await expect(
			readCases(store, { ...args, page: { offset: 0, limit: 5 } }),
		).rejects.toMatchObject(badWait);
		const result = await readCases(store, args);
		if (result.kind !== "rows") throw new Error(JSON.stringify(result));
		expect(result.rows.map((row) => row.case_id)).toEqual([ALICE_CASE_ID]);
		expect(result.rows[0].calculated?.[code.uuid]).toBeUndefined();
		// Search shows a new registration by ID. Its row still needs its
		// calculated columns even though it has no submitted Search request.
		const registered = await readCases(store, {
			...args,
			caseIds: [ALICE_CASE_ID],
			reading: SEARCH_READING,
			searchPopulation: { heldBy: { ownerIds: [OWNER_A] } },
			caseListConfig: { ...config, calculatedSorts: undefined },
			order: undefined,
		});
		expect(registered).toMatchObject({
			kind: "rows",
			rows: [{ calculated: { [code.uuid]: ALICE_CASE_ID } }],
		});
	});

	it("returns only the exact overflow count for an automatic datum in the worker's restore", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const otherWorker = makeStore(PROJECT_A, OWNER_A, OWNER_B);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		const insert = async (worker: CaseStore, id: string, day: number) => {
			await worker.insert({
				appId: APP_ID,
				row: {
					case_id: id,
					case_type: "patient",
					case_name: id,
					opened_on: new Date(Date.UTC(2026, 0, day)),
					status: "open",
					properties: {},
				},
			});
		};
		await insert(store, ALICE_CASE_ID, 2);
		await insert(store, BOB_CASE_ID, 1);
		await insert(otherWorker, "outside-worker-restore", 3);

		const read = {
			tileGrouping: "flat" as const,
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			restoreScope: { ownerIds: [OWNER_A] },
			datumOrder: true as const,
		};
		expect(await readCases(store, { ...read, automaticMaximum: 1 })).toEqual({
			kind: "rows",
			constraintSource: "unconstrained",
			rows: [],
			totalCount: 2,
		});

		const selected = await readCases(store, { ...read, automaticMaximum: 2 });
		if (selected.kind !== "rows") throw new Error("Expected selected rows.");
		expect(selected.totalCount).toBe(2);
		expect(selected.rows.map(({ case_id }) => case_id)).toEqual([
			BOB_CASE_ID,
			ALICE_CASE_ID,
		]);
		expect(
			await readCases(store, {
				...read,
				restoreScope: { ownerIds: ["worker-with-no-cases"] },
				automaticMaximum: 2,
			}),
		).toMatchObject({ kind: "empty" });
	});

	it("constrains a child case list to the complete selected-parent set", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const relationship = "child" as const;
		const visitCaseType = { ...VISIT_CASE_TYPE, relationship };
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE, visitCaseType]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		for (const [caseId, name] of [
			[ALICE_CASE_ID, "Alice"],
			[BOB_CASE_ID, "Bob"],
		] as const) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: caseId,
					case_type: "patient",
					case_name: name,
					status: "open",
					properties: {},
				},
			});
		}
		await store.insert({
			appId: APP_ID,
			parentRelationship: relationship,
			row: {
				case_id: VISIT_CASE_ID,
				case_type: "visit",
				case_name: "Alice visit",
				status: "open",
				parent_case_id: ALICE_CASE_ID,
				properties: {},
			},
		});
		const bobVisitId = "40000000-0000-0000-0000-000000000005";
		await store.insert({
			appId: APP_ID,
			parentRelationship: relationship,
			row: {
				case_id: bobVisitId,
				case_type: "visit",
				case_name: "Bob visit",
				status: "open",
				parent_case_id: BOB_CASE_ID,
				properties: {},
			},
		});

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			parentCase: {
				caseType: "patient",
				caseIds: [BOB_CASE_ID, ALICE_CASE_ID],
			},
		});

		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows.map((row) => row.case_id).sort()).toEqual(
			[VISIT_CASE_ID, bobVisitId].sort(),
		);
		expect(result.constraintSource).toBe("authored-rules");
	});

	it("excludes extension links from selected-parent submenu rows and counts", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([
			PATIENT_CASE_TYPE,
			{ ...VISIT_CASE_TYPE, relationship: "child" },
		]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: {},
			},
		});
		await store.insert({
			appId: APP_ID,
			parentRelationship: "child",
			row: {
				case_id: VISIT_CASE_ID,
				case_type: "visit",
				case_name: "Alice child visit",
				status: "open",
				parent_case_id: ALICE_CASE_ID,
				properties: {},
			},
		});
		const extensionCaseId = "40000000-0000-0000-0000-000000000006";
		await store.insert({
			appId: APP_ID,
			parentRelationship: "extension",
			row: {
				case_id: extensionCaseId,
				case_type: "visit",
				case_name: "Alice host extension",
				status: "open",
				parent_case_id: ALICE_CASE_ID,
				properties: {},
			},
		});

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			parentCase: { caseType: "patient", caseIds: [ALICE_CASE_ID] },
			page: { offset: 0, limit: 50 },
		});

		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows.map((row) => row.case_id)).toEqual([VISIT_CASE_ID]);
		expect(result.totalCount).toBe(1);
		expect(result.constraintSource).toBe("authored-rules");
	});

	it("counts authored matches inside the selected parent when Search is empty", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([
			PATIENT_CASE_TYPE,
			{ ...VISIT_CASE_TYPE, relationship: "child" },
		]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		for (const [caseId, name] of [
			[ALICE_CASE_ID, "Alice"],
			[BOB_CASE_ID, "Bob"],
		] as const) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: caseId,
					case_type: "patient",
					case_name: name,
					status: "open",
					properties: {},
				},
			});
		}
		await store.insert({
			appId: APP_ID,
			parentRelationship: "child",
			row: {
				case_id: VISIT_CASE_ID,
				case_type: "visit",
				case_name: "Bob visit",
				status: "open",
				parent_case_id: BOB_CASE_ID,
				properties: {},
			},
		});

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			parentCase: { caseType: "patient", caseIds: [ALICE_CASE_ID] },
			caseListConfig: resolveCaseListConfig({
				columns: [],
				searchInputs: [
					simpleSearchInputDef(
						READCASES_PRIMARY_INPUT_UUID,
						"name",
						"Name",
						"text",
						"case_name",
						{ mode: exactMode() },
					),
				],
			}),
			inputValues: new Map([["name", "Bob visit"]]),
			page: { offset: 0, limit: 50 },
		});

		expect(result).toEqual({
			kind: "empty",
			constraintSource: "worker-search",
			authoredMatchingCount: 0,
		});
	});

	// The reveal beside Results is the ONLY consumer of the whole-tenant count
	// behind `outsideRestoreCount`. It is a second `store.count` over the same
	// predicate with the restriction lifted, so a path that draws nothing must
	// not pay for it.
	describe("the restore-scope reveal", () => {
		// Two rows in ONE tenant under two different owners. `owner_id` is
		// stamped by the store from the identity it is bound to, never named
		// on the insert, so the second row needs a second store — the same
		// member acting as a different worker.
		async function seedTwoOwners(): Promise<CaseStore> {
			const store = makeStore(PROJECT_A, OWNER_A);
			const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
			await seedSchema(store, blueprint, "patient");
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: ALICE_CASE_ID,
					case_type: "patient",
					case_name: "mine",
					status: "open",
					properties: { age: 30 },
				},
			});
			await makeStore(PROJECT_A, OWNER_A, OWNER_B).insert({
				appId: APP_ID,
				row: {
					case_id: BOB_CASE_ID,
					case_type: "patient",
					case_name: "theirs",
					status: "open",
					properties: { age: 45 },
				},
			});
			return store;
		}

		it("counts what a bounded read left out", async () => {
			const store = await seedTwoOwners();
			const result = await readCases(store, {
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "patient",
				page: { offset: 0, limit: 10 },
				restoreScope: { ownerIds: [OWNER_A] },
			});
			expect(result.kind).toBe("rows");
			if (result.kind !== "rows") return;
			expect(result.rows.map((row) => row.case_id)).toEqual([ALICE_CASE_ID]);
			expect(result.outsideRestoreCount).toBe(1);
		});

		it("counts what an empty bounded read left out", async () => {
			const store = await seedTwoOwners();
			const result = await readCases(store, {
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "patient",
				page: { offset: 0, limit: 10 },
				restoreScope: { ownerIds: ["owner-nobody"] },
			});
			expect(result.kind).toBe("empty");
			if (result.kind !== "empty") return;
			// The screen renders this INSTEAD of "no case data", which would be
			// the only other reading of an empty list over a populated project.
			expect(result.outsideRestoreCount).toBe(2);
		});

		it("stays silent on the unpaged read, which draws nothing", async () => {
			const store = await seedTwoOwners();
			const counts = vi.spyOn(store, "count");
			const result = await readCases(store, {
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "patient",
				restoreScope: { ownerIds: [OWNER_A] },
			});
			expect(result.kind).toBe("rows");
			if (result.kind !== "rows") return;
			// Still RESTRICTED — the form's auto-selection candidate read may
			// only offer a case the worker's device would hold.
			expect(result.rows.map((row) => row.case_id)).toEqual([ALICE_CASE_ID]);
			expect(result.outsideRestoreCount).toBeUndefined();
			expect(counts).not.toHaveBeenCalled();
			counts.mockRestore();
		});

		// The unpaged read that matches NOTHING. Its sibling above proves the
		// rows exit stays silent; this one pins the empty exit, which is the
		// easier of the two to lose — a reader returning empty has three
		// places to say why, and only one of them is on the paged path.
		it("stays silent on an unpaged read that matches nothing", async () => {
			const store = await seedTwoOwners();
			const counts = vi.spyOn(store, "count");
			const result = await readCases(store, {
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "patient",
				restoreScope: { ownerIds: ["owner-nobody"] },
			});
			expect(result.kind).toBe("empty");
			if (result.kind !== "empty") return;
			expect(result.outsideRestoreCount).toBeUndefined();
			// The whole point: a read that draws nothing must not pay a
			// whole-tenant count to populate a field no one renders.
			expect(counts).not.toHaveBeenCalled();
			counts.mockRestore();
		});

		it("stays silent when no restore is bound", async () => {
			const store = await seedTwoOwners();
			const result = await readCases(store, {
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "patient",
				page: { offset: 0, limit: 10 },
			});
			expect(result.kind).toBe("rows");
			if (result.kind !== "rows") return;
			expect(result.rows).toHaveLength(2);
			expect(result.outsideRestoreCount).toBeUndefined();
		});
	});

	it("returns stable bounded windows with honest totals and clamps a stale offset", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		// A read with no list to order sorts by the case id alone, which
		// fixes every page: the ids are inserted out of id order and out of
		// `opened_on` order, so neither insertion nor creation time leaks in.
		const caseIds = [
			"10000000-0000-0000-0000-000000000003",
			"10000000-0000-0000-0000-000000000001",
			"10000000-0000-0000-0000-000000000002",
		];
		for (const [index, caseId] of caseIds.entries()) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: caseId,
					case_type: "patient",
					case_name: `Patient ${index + 1}`,
					status: "open",
					opened_on: new Date(Date.UTC(2026, 0, index + 1)),
					properties: { age: 20 + index },
				},
			});
		}

		const firstPage = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			page: { offset: 0, limit: 2 },
		});
		expect(firstPage).toMatchObject({
			kind: "rows",
			totalCount: 3,
			pageOffset: 0,
			pageSize: 2,
		});
		if (firstPage.kind !== "rows") return;
		expect(firstPage.rows.map((row) => row.case_id)).toEqual([
			caseIds[1],
			caseIds[2],
		]);

		const staleFinalPage = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			page: { offset: 100, limit: 2 },
		});
		expect(staleFinalPage).toMatchObject({
			kind: "rows",
			totalCount: 3,
			pageOffset: 2,
			pageSize: 2,
		});
		if (staleFinalPage.kind !== "rows") return;
		expect(staleFinalPage.rows.map((row) => row.case_id)).toEqual([caseIds[0]]);
	});

	it("uses authored sort priorities independently of Results and Details column order", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		const CAROL_CASE_ID = "40000000-0000-0000-0000-000000000003";
		for (const row of [
			{ caseId: ALICE_CASE_ID, name: "A", age: 2 },
			{ caseId: BOB_CASE_ID, name: "A", age: 1 },
			{ caseId: CAROL_CASE_ID, name: "B", age: 0 },
		]) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: row.caseId,
					case_type: "patient",
					case_name: row.name,
					status: "open",
					properties: { age: row.age },
				},
			});
		}

		const resultsConfig = resolveCaseListConfig({
			columns: [
				plainColumn(NAME_COLUMN_UUID, "case_name", "Name", {
					sort: { direction: "asc", priority: 0 },
				}),
				plainColumn(
					testUuid("10000000-0000-0000-0000-000000000003"),
					"age",
					"Age",
					{
						sort: { direction: "asc", priority: 1 },
					},
				),
			],
			listColumnOrder: [
				testUuid("10000000-0000-0000-0000-000000000003"),
				NAME_COLUMN_UUID,
			],
			detailColumnOrder: [
				testUuid("10000000-0000-0000-0000-000000000003"),
				NAME_COLUMN_UUID,
			],
			searchInputs: [],
		});
		const moduleUuid = blueprint.moduleOrder[0];
		const mod = {
			...blueprint.modules[moduleUuid],
			caseType: "patient",
			caseListConfig: resultsConfig,
		};
		const candidate = assertAdmittedPreviewDoc(
			editDoc(blueprint, (draft) => {
				draft.modules[moduleUuid] = mod;
			}),
		);
		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: resultsConfig,
			order: previewCaseStoreOrder(mod, candidate, resultsConfig, "en"),
		});

		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		// Both views put Age first, but authored priorities make Name primary,
		// then Age: B, A, C. Either presentation order would yield C, B, A.
		expect(result.rows.map((row) => row.case_id)).toEqual([
			BOB_CASE_ID,
			ALICE_CASE_ID,
			CAROL_CASE_ID,
		]);
	});

	it("respects tenant scope — Project B sees an empty case-type that Project A populated", async () => {
		const storeA = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(storeA, blueprint, "patient");
		await storeA.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "test-case",
				status: "open",
				properties: { age: 30 },
			},
		});

		const storeB = makeStore(PROJECT_B, OWNER_B);
		const result = await readCases(storeB, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(result.kind).toBe("empty");
	});

	it("uses the same session bindings for the page count, filter, sort, and projection", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		const regionUuid = testUuid("00000000-0000-0000-0000-000000000b01");
		const bindings = {
			sessionContext: new Map([["userid", OWNER_A]]),
			sessionUser: new Map([["commcare_location_id", "north"]]),
			sessionUserAbsent: { readsBlank: new Set(["commcare_project"]) },
		};

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			bindings,
			caseListConfig: resolveCaseListConfig({
				columns: [
					calculatedColumn(
						regionUuid,
						"Place",
						term(sessionUser("commcare_location_id")),
						{
							visibleInList: true,
							sort: { direction: "asc", priority: 0 },
						},
					),
				],
				searchInputs: [],
				filter: eq(prop("patient", "owner_id"), sessionContext("userid")),
			}),
			page: { offset: 0, limit: 50 },
		});

		expect(result).toMatchObject({ kind: "rows", totalCount: 1 });
		if (result.kind !== "rows") return;
		expect(result.rows[0]?.calculated[regionUuid]).toBe("north");

		// A worker assigned nowhere holds no place key, so the list's read of
		// it is Core's refusal, never a blank column.
		await expect(
			readCases(store, {
				tileGrouping: "grouped",
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				caseTypeSchemas: buildCaseTypeMap(blueprint),
				bindings: { ...bindings, sessionUser: new Map() },
				caseListConfig: resolveCaseListConfig({
					columns: [
						calculatedColumn(
							regionUuid,
							"Place",
							term(sessionUser("commcare_location_id")),
							{ visibleInList: true },
						),
					],
					searchInputs: [],
				}),
				page: { offset: 0, limit: 50 },
			}),
		).rejects.toMatchObject({
			name: "AbsentWorkerFieldError",
			field: "commcare_location_id",
		});
	});
});

describe("readCases — grouped tile", () => {
	/**
	 * Two patients with two visits each, interleaved by name, plus one
	 * visit with no patient at all. Sorting by name puts Ada, Ben, Cal,
	 * Dot in that order, so a result that shows whole groups is really
	 * showing the clustering rather than the sort.
	 */
	async function seedVisits(store: CaseStore) {
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE, VISIT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		const parents: string[] = [];
		for (const name of ["North", "South"]) {
			const { caseId } = await store.insert({
				appId: APP_ID,
				row: {
					case_type: "patient",
					case_name: name,
					status: "open",
					properties: {},
				},
			});
			parents.push(caseId);
		}
		const visits = new Map<string, string>();
		for (const [name, parent] of [
			["Ada", parents[0]],
			["Ben", parents[1]],
			["Cal", parents[0]],
			["Dot", parents[1]],
		] as const) {
			const { caseId } = await store.insert({
				appId: APP_ID,
				row: {
					case_type: "visit",
					case_name: name,
					status: "open",
					parent_case_id: parent,
					properties: { notes: name },
				},
			});
			visits.set(name, caseId);
		}
		await store.insert({
			appId: APP_ID,
			row: {
				case_type: "visit",
				case_name: "Eve",
				status: "open",
				properties: { notes: "Eve" },
			},
		});
		return {
			blueprint,
			north: parents[0],
			south: parents[1],
			ada: visits.get("Ada"),
		};
	}

	const groupedConfig = (headerRows = 1, key?: "case-type") =>
		makeCaseListConfig({
			columns: [
				plainColumn(NAME_COLUMN_UUID, "case_name", "Visit", {
					sort: { direction: "asc", priority: 0 },
					tile: tileCell(0, 0, 6, 1),
				}),
			],
			tile: { grouping: { identifier: "parent", headerRows, key } },
		});

	it.each(["case property", "sibling text", "sibling attribute"] as const)(
		"groups only connections whose case matches the saved tile conditions (%s)",
		async (mode) => {
			const store = makeStore(PROJECT_A, OWNER_A);
			const { blueprint, north, south, ada } = await seedVisits(store);
			const caseListConfig = groupedConfig();
			const grouping = caseListConfig.tile?.grouping;
			if (!grouping || !ada)
				throw new Error("Expected a grouped tile and an Ada visit.");
			if (mode !== "case property")
				await store.update({
					appId: APP_ID,
					caseId: ada,
					parentIdentifier: "peer",
					parentRelationship: "child",
					patch: { parent_case_id: south },
				});
			const leaf =
				mode === "case property"
					? { name: "case_name" }
					: {
							connection: "peer",
							...(mode === "sibling attribute" && {
								indexAttribute: "case_type",
							}),
						};
			grouping.predicates = [
				{
					kind: "match-text",
					operation: "starts-with",
					value: { kind: "case-leaf", leaf },
					pattern: {
						kind: "text",
						value:
							mode === "case property"
								? "A"
								: mode === "sibling text"
									? south
									: "patient",
					},
				},
				{
					kind: "compare-position",
					operation: "=",
					left: { operation: "count-case-leaf", leaf: { name: "notes" } },
					right: 1,
				},
				{
					kind: "match-text",
					operation: "=",
					value: { kind: "case-leaf", leaf: { name: "not_recorded" } },
					pattern: { kind: "text", value: "" },
				},
			];
			const result = await readCases(store, {
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: buildCaseTypeMap(blueprint),
				caseListConfig,
				page: { offset: 0, limit: 2 },
			});
			if (result.kind !== "rows") throw new Error(JSON.stringify(result));
			expect(
				result.grouped?.groups.map(({ key, rows }) => [
					key,
					rows.map((row) => row.case_name),
				]),
			).toEqual([
				[north, ["Ada"]],
				["", ["Ben", "Cal", "Dot", "Eve"]],
			]);
		},
	);

	it.each([
		[true, undefined],
		[true, "relationship"],
		[true, "case_type"],
		[true, "never_written"],
		[false, undefined],
		[false, "case_type"],
	] as const)(
		"counts the restored connections that supply a tile key condition (original %s, attribute %s)",
		async (original, indexAttribute) => {
			const store = makeStore(PROJECT_A, OWNER_A);
			const { blueprint, north, south, ada } = await seedVisits(store);
			const caseListConfig = groupedConfig();
			const grouping = caseListConfig.tile?.grouping;
			if (!grouping || !ada)
				throw new Error("Expected a grouped tile and an Ada visit.");
			await store.update({
				appId: APP_ID,
				caseId: ada,
				parentIdentifier: "peer",
				parentRelationship: "extension",
				patch: { parent_case_id: south },
			});
			grouping.predicates = [
				{
					kind: "compare-position",
					operation: "=",
					left: {
						operation: "count-case-leaf",
						leaf: {
							connection: "*",
							indexAttribute,
							...(original && { fromCase: true }),
						},
					},
					right: original ? 2 : 1,
				},
			];
			const result = await readCases(store, {
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: buildCaseTypeMap(blueprint),
				caseListConfig,
				page: { offset: 0, limit: 10 },
			});
			if (result.kind !== "rows") throw new Error(JSON.stringify(result));
			expect(
				result.grouped?.groups.map(({ key, rows }) => [
					key,
					rows.map((row) => row.case_name),
				]),
			).toEqual(
				indexAttribute === "never_written"
					? [["", ["Ada", "Ben", "Cal", "Dot", "Eve"]]]
					: original
						? [
								[north, ["Ada"]],
								["", ["Ben", "Cal", "Dot", "Eve"]],
							]
						: [
								[north, ["Ada", "Cal"]],
								[south, ["Ben", "Dot"]],
								["", ["Eve"]],
							],
			);
		},
	);

	it.each(["unguarded", "and", "or"] as const)(
		"uses the case's scalar connection only when the tile condition reaches it (%s)",
		async (guard) => {
			const store = makeStore(PROJECT_A, OWNER_A);
			const { blueprint, north, south, ada } = await seedVisits(store);
			const caseListConfig = groupedConfig();
			const grouping = caseListConfig.tile?.grouping;
			if (!grouping || !ada) throw Error("Expected Ada and a grouped list.");
			await store.update({
				appId: APP_ID,
				caseId: ada,
				parentIdentifier: "peer",
				parentRelationship: "extension",
				patch: { parent_case_id: south },
			});
			const leaf = { connection: "*", fromCase: true } as const;
			const readsHost = {
				kind: "match-text",
				operation: "=",
				value: { kind: "case-leaf", leaf },
				pattern: { kind: "text", value: north },
			} as const;
			const cardinality = {
				kind: "compare-position" as const,
				operation: "=" as const,
				left: { operation: "count-case-leaf" as const, leaf },
				right: guard === "or" ? 2 : 1,
			};
			grouping.predicates = [
				guard === "unguarded"
					? readsHost
					: {
							kind: guard === "and" ? "all" : "any",
							tests: [cardinality, readsHost],
						},
			];
			const reading = readCases(store, {
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: buildCaseTypeMap(blueprint),
				caseListConfig,
				page: { offset: 0, limit: 10 },
			});
			if (guard === "unguarded") {
				await expect(reading).rejects.toThrow(
					/more than one connection matching its tile grouping/,
				);
				return;
			}
			const result = await reading;
			if (result.kind !== "rows") throw Error(JSON.stringify(result));
			expect(
				result.grouped?.groups
					.find(({ key }) => key === north)
					?.rows.map((row) => row.case_name),
			).toEqual(guard === "or" ? ["Ada", "Cal"] : ["Cal"]);
		},
	);

	it.each([false, true])(
		"evaluates tile connection filters before reading the selected field (extension first: %s)",
		async (extensionFirst) => {
			const store = makeStore(PROJECT_A, OWNER_A);
			const { blueprint, north, south, ada } = await seedVisits(store);
			const caseListConfig = groupedConfig();
			const grouping = caseListConfig.tile?.grouping;
			if (!grouping || !ada) throw Error("Expected Ada and a grouped list.");
			await store.update({
				appId: APP_ID,
				caseId: ada,
				parentIdentifier: "peer",
				parentRelationship: "extension",
				patch: { parent_case_id: south },
			});
			const first = { kind: "position", position: 1 } as const;
			const extension = {
				kind: "is",
				field: "relationship",
				value: "extension",
			} as const;
			grouping.predicates = [
				{
					kind: "match-text",
					operation: "=",
					value: {
						kind: "case-leaf",
						leaf: {
							connection: "*",
							fromCase: true,
							filters: extensionFirst ? [extension, first] : [first, extension],
						},
					},
					pattern: { kind: "text", value: south },
				},
			];
			const result = await readCases(store, {
				tileGrouping: "grouped",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: buildCaseTypeMap(blueprint),
				caseListConfig,
				page: { offset: 0, limit: 10 },
			});
			if (result.kind !== "rows") throw Error(JSON.stringify(result));
			expect(
				result.grouped?.groups
					.find(({ key }) => key === north)
					?.rows.map((row) => row.case_name),
			).toEqual(extensionFirst ? ["Ada"] : undefined);
		},
	);

	it("groups completed search results by connected type and retains the offered cases", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const { blueprint } = await seedVisits(store);
		let offered: readonly string[] = [];
		const result = await readCases(
			store,
			{
				tileGrouping: "grouped",
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: buildCaseTypeMap(blueprint),
				caseListConfig: groupedConfig(1, "case-type"),
				page: { offset: 0, limit: 2 },
				searchPopulation: {
					heldBy: { ownerIds: [OWNER_A] },
					request: { maximum: 500 },
				},
			},
			{
				keepDetail: async (caseIds) => {
					offered = caseIds;
					return "search-receipt";
				},
			},
		);
		expect(result).toMatchObject({
			kind: "rows",
			searchMatchCount: 5,
			resultReceipt: "search-receipt",
			grouped: { totalGroupCount: 2 },
		});
		if (result.kind !== "rows") return;
		expect(
			result.grouped?.groups
				.map(({ key, rows }) => ({
					key,
					names: rows.map((row) => row.case_name).sort(),
				}))
				.sort((a, b) => a.key.localeCompare(b.key)),
		).toEqual([
			{ key: "", names: ["Eve"] },
			{ key: "patient", names: ["Ada", "Ben", "Cal", "Dot"] },
		]);
		expect(offered).toEqual(result.rows.map((row) => row.case_id));
	});

	it("clusters the page, counts the window in groups, and keeps rows flat beside it", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const { blueprint, north, south } = await seedVisits(store);

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: groupedConfig(),
			page: { offset: 0, limit: 2 },
		});

		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		// Two GROUPS on the page, four cases in them: a grouped page is
		// unbounded in rows, exactly as `getEntitiesForCurrentPage` is.
		expect(result.grouped?.groups.map((group) => group.key)).toEqual([
			north,
			south,
		]);
		expect(
			result.grouped?.groups.map((group) =>
				group.rows.map((row) => row.case_name),
			),
		).toEqual([
			["Ada", "Cal"],
			["Ben", "Dot"],
		]);
		expect(result.grouped?.pageOffset).toBe(0);
		expect(result.grouped?.pageSize).toBe(2);
		// Three groups (North, South, and Eve's empty key) over five cases.
		expect(result.grouped?.totalGroupCount).toBe(3);
		expect(result.totalCount).toBe(5);
		// `totalCount` counts CASES in both shapes, and the flat `rows` slot
		// stays the page in clustered order so every row-reading consumer
		// keeps working unchanged.
		expect(result.rows.map((row) => row.case_name)).toEqual([
			"Ada",
			"Cal",
			"Ben",
			"Dot",
		]);
		// A grouped read reports no ROW window — its window counts groups.
		expect(result.pageOffset).toBeUndefined();
		expect(result.pageSize).toBeUndefined();
	});

	it("reads the same list flat on Android: sort order, paged and counted by cases", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const { blueprint } = await seedVisits(store);
		const page = (offset: number) =>
			readCases(store, {
				tileGrouping: "flat",
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: buildCaseTypeMap(blueprint),
				caseListConfig: groupedConfig(),
				page: { offset, limit: 2 },
			});
		const pages = [await page(0), await page(2), await page(4)];
		for (const result of pages) {
			expect(result.kind).toBe("rows");
			if (result.kind !== "rows") return;
			expect(result.grouped).toBeUndefined();
			expect(result.totalCount).toBe(5);
		}
		expect(
			pages.map((result) =>
				result.kind === "rows" ? result.rows.map((row) => row.case_name) : [],
			),
		).toEqual([["Ada", "Ben"], ["Cal", "Dot"], ["Eve"]]);
		expect(
			pages.map((result) => result.kind === "rows" && result.pageOffset),
		).toEqual([0, 2, 4]);
	});

	it("puts every case with no such connection in one group", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const { blueprint } = await seedVisits(store);

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: groupedConfig(),
			page: { offset: 2, limit: 2 },
		});

		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		// The empty key is what `string(./index/parent)` evaluates to on the
		// device for a parentless child, so the collapse is the runtime's,
		// not a synthetic bucket Nova invented.
		expect(result.grouped?.groups).toEqual([
			expect.objectContaining({ key: "" }),
		]);
		expect(result.rows.map((row) => row.case_name)).toEqual(["Eve"]);
	});

	it("reclamps a page past the last group instead of reporting an empty list", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const { blueprint } = await seedVisits(store);

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: groupedConfig(),
			page: { offset: 100, limit: 2 },
		});

		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.grouped?.pageOffset).toBe(2);
		expect(result.grouped?.totalGroupCount).toBe(3);
		expect(result.rows.map((row) => row.case_name)).toEqual(["Eve"]);
	});

	it("leaves an unpaged read flat, because grouping is a list's shape", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const { blueprint } = await seedVisits(store);

		// The form's auto-selection read wants the complete candidate set and
		// draws no list, so it stays on the ordinary path even here.
		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: groupedConfig(),
		});

		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.grouped).toBeUndefined();
		expect(result.rows).toHaveLength(5);
	});
});

const READCASES_PRIMARY_INPUT_UUID = testUuid(
	"60000000-0000-0000-0000-000000000001",
);

const READCASES_SECONDARY_INPUT_UUID = testUuid(
	"60000000-0000-0000-0000-000000000002",
);

const READCASES_ADVANCED_INPUT_UUID = testUuid(
	"60000000-0000-0000-0000-000000000003",
);

describe("readCases — running-app search-input composition", () => {
	it("excludes resolved owner ids inside the case-store query", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const excludedOwnerStore = makeStore(PROJECT_A, OWNER_A, "excluded-owner");
		const visibleOwnerStore = makeStore(PROJECT_A, OWNER_A, "visible-owner");
		const unownedCaseId = "40000000-0000-0000-0000-000000000003";
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await excludedOwnerStore.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		await visibleOwnerStore.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				properties: { age: 40 },
			},
		});
		await visibleOwnerStore.insert({
			appId: APP_ID,
			row: {
				case_id: unownedCaseId,
				case_type: "patient",
				case_name: "Unowned",
				status: "open",
				properties: { age: 50 },
			},
		});
		/* Historical/imported rows may carry no CommCare owner. SQL's
		 * three-valued logic makes `NOT (NULL IN (...))` unknown, so mutate
		 * this fixture to the nullable storage shape and pin that owner
		 * exclusion keeps it visible. */
		await (dbHandle.db as unknown as Kysely<Database>)
			.updateTable("cases")
			.set({ owner_id: null })
			.where("case_id", "=", unownedCaseId)
			.execute();

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: emptyCaseListConfig(),
			excludedOwnerIds: ["excluded-owner"],
		});

		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows.map((row) => [row.case_id, row.owner_id])).toEqual([
			[BOB_CASE_ID, "visible-owner"],
			[unownedCaseId, null],
		]);
	});

	it("reads as before when caseListConfig has no search inputs (filter alone)", async () => {
		// Pins the no-runtime-contribution short-circuit. The helper
		// MUST pass `caseListConfig.filter` through to `store.query`
		// verbatim when `searchInputs` is empty — the running-app
		// fallback when the author hasn't declared any inputs.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 25 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				properties: { age: 40 },
			},
		});

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: resolveCaseListConfig({
				columns: [],
				searchInputs: [],
				// `age > 30` — only Bob matches the always-on filter.
				filter: gt(prop("patient", "age"), literal(30)),
			}),
			// Even with `inputValues` defined, the helper must skip
			// `composeRuntimeFilter` because `searchInputs.length === 0`.
			inputValues: new Map(),
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]?.case_id).toBe(BOB_CASE_ID);
	});

	it("narrows the row set when a simple-arm exact input matches a single row", async () => {
		// Simple-arm dispatch with `exact` mode. Two cases differ on
		// the standard `case_name` scalar; typing one value into the input must
		// drop the other from the result.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				properties: { age: 40 },
			},
		});

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: resolveCaseListConfig({
				columns: [],
				searchInputs: [
					simpleSearchInputDef(
						READCASES_PRIMARY_INPUT_UUID,
						"name",
						"Name",
						"text",
						"case_name",
						{ mode: exactMode() },
					),
				],
			}),
			inputValues: new Map([["name", "Alice"]]),
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]?.case_id).toBe(ALICE_CASE_ID);
	});

	it("narrows the row set when an advanced-arm input substitutes its value", async () => {
		// Advanced-arm: the input's `predicate` AST carries an
		// `input(name)` term reference; `composeRuntimeFilter`'s
		// substituter walks the AST and binds the typed value at every
		// value-position match before the predicate reaches
		// `store.query(...)`.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				properties: { age: 40 },
			},
		});

		// `prop("name") starts-with input("name_prefix")` — the
		// `inputValues` map binds "Al" at the substitution site, so
		// only Alice survives.
		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: resolveCaseListConfig({
				columns: [],
				searchInputs: [
					advancedSearchInputDef(
						READCASES_ADVANCED_INPUT_UUID,
						"name_prefix",
						"Name starts with",
						"text",
						// Wire-shape: match(prop(...), "starts-with", input(...))
						{
							kind: "match",
							property: prop("patient", "case_name"),
							value: {
								kind: "term",
								term: input(READCASES_ADVANCED_INPUT_UUID),
							},
							mode: "starts-with",
						},
					),
				],
			}),
			inputValues: new Map([["name_prefix", "Al"]]),
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]?.case_id).toBe(ALICE_CASE_ID);
	});

	it("binds a wrapped input in the always-on filter and neutralizes its absent gate", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				properties: { age: 40 },
			},
		});
		const caseListConfig: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(
					READCASES_ADVANCED_INPUT_UUID,
					"name_filter",
					"Name",
					"text",
					matchAll(),
				),
			],
			filter: whenInput(
				input(READCASES_ADVANCED_INPUT_UUID),
				eq(prop("patient", "case_name"), input(READCASES_ADVANCED_INPUT_UUID)),
			),
		});

		const present = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig,
			inputValues: new Map([["name_filter", "Alice"]]),
		});
		expect(present.kind).toBe("rows");
		if (present.kind !== "rows") return;
		expect(present.rows.map((row) => row.case_id)).toEqual([ALICE_CASE_ID]);
		expect(present.constraintSource).toBe("worker-search");

		const absent = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig,
		});
		expect(absent.kind).toBe("rows");
		if (absent.kind !== "rows") return;
		expect(absent.rows).toHaveLength(2);
		expect(absent.constraintSource).toBe("unconstrained");
	});

	it("AND-composes multiple contributing inputs across simple-arm modes", async () => {
		// Mixed-arm composition: a `select` exact match on `status`
		// AND a `text` starts-with match on `name`. Each contributes
		// a clause; the helper folds them into one conjunction that
		// reaches `store.query`. Three cases sit in the store; only
		// the row matching BOTH inputs survives.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		const CAROL_CASE_ID = "40000000-0000-0000-0000-000000000003";
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				// Bob's status is closed — the status input drops him.
				status: "closed",
				properties: { age: 40 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: CAROL_CASE_ID,
				case_type: "patient",
				case_name: "Carol",
				// Carol matches the status input but not the name input.
				status: "open",
				properties: { age: 35 },
			},
		});

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: resolveCaseListConfig({
				columns: [],
				searchInputs: [
					// `case_name` starts-with — text-mode input the widget
					// would render as a text field with a starts-with
					// mode. Matches Alice (starts with "Al"); skips Bob
					// + Carol.
					simpleSearchInputDef(
						READCASES_PRIMARY_INPUT_UUID,
						"name",
						"Name starts with",
						"text",
						"case_name",
						{ mode: startsWithMode() },
					),
					// `status` exact — text input. Matches
					// Alice + Carol; drops Bob.
					simpleSearchInputDef(
						READCASES_SECONDARY_INPUT_UUID,
						"status",
						"Status",
						"text",
						"status",
						{ mode: exactMode() },
					),
				],
			}),
			// `name=Al, status=open` — the intersection is Alice
			// alone.
			inputValues: new Map([
				["name", "Al"],
				["status", "open"],
			]),
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]?.case_id).toBe(ALICE_CASE_ID);
	});

	it("short-circuits to filter-only results when every search-input value is empty", async () => {
		// All-empty `inputValues`: `composeRuntimeFilter` returns
		// `match-all` (the conjunction-identity element), the helper
		// drops it before AND-composing, and the case-store sees the
		// same predicate it would have seen with the no-input
		// passthrough. The always-on `caseListConfig.filter` still
		// applies.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 25 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				properties: { age: 40 },
			},
		});

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: resolveCaseListConfig({
				columns: [],
				searchInputs: [
					simpleSearchInputDef(
						READCASES_PRIMARY_INPUT_UUID,
						"name",
						"Name",
						"text",
						"case_name",
					),
				],
				// Filter only — `age > 30`. Bob alone survives.
				filter: gt(prop("patient", "age"), literal(30)),
			}),
			// Empty values bag — no runtime contribution. The
			// constructed predicate must equal the filter-only path.
			inputValues: new Map() satisfies SearchInputValues,
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]?.case_id).toBe(BOB_CASE_ID);
	});

	it("intersects an always-on rule and a search input on the same property", async () => {
		// Both halves deliberately target `case_name`. A compatible entered value
		// keeps Bob; a disagreeing value returns zero rows. That is ordinary AND
		// semantics, not an invalid configuration.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 25 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				properties: { age: 40 },
			},
		});

		const result = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: resolveCaseListConfig({
				columns: [],
				searchInputs: [
					simpleSearchInputDef(
						READCASES_PRIMARY_INPUT_UUID,
						"name",
						"Name",
						"text",
						"case_name",
						{ mode: exactMode() },
					),
				],
				filter: eq(prop("patient", "case_name"), literal("Bob")),
			}),
			inputValues: new Map([["name", "Bob"]]),
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]?.case_id).toBe(BOB_CASE_ID);

		const noMatch = await readCases(store, {
			tileGrouping: "grouped",
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: resolveCaseListConfig({
				columns: [],
				searchInputs: [
					simpleSearchInputDef(
						READCASES_PRIMARY_INPUT_UUID,
						"name",
						"Name",
						"text",
						"case_name",
						{ mode: exactMode() },
					),
				],
				filter: eq(prop("patient", "case_name"), literal("Bob")),
			}),
			inputValues: new Map([["name", "Alice"]]),
		});
		expect(noMatch).toEqual({
			kind: "empty",
			constraintSource: "worker-search",
			authoredMatchingCount: 1,
		});
	});

	it("keeps the selected final day for both date and UTC datetime range targets", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([FORMATTED_PROPS_CASE_TYPE]);
		const caseTypeSchemas = buildCaseTypeMap(blueprint);
		await seedSchema(store, blueprint, "patient");
		const beforeRangeId = "40000000-0000-0000-0000-000000000011";
		const finalDayId = "40000000-0000-0000-0000-000000000012";
		const afterRangeId = "40000000-0000-0000-0000-000000000013";
		for (const row of [
			{
				case_id: beforeRangeId,
				case_name: "Before",
				properties: {
					dob: "2025-05-31",
					last_seen: "2025-05-31T23:59:59Z",
				},
			},
			{
				case_id: finalDayId,
				case_name: "Final day late",
				properties: {
					dob: "2025-06-30",
					// The regression: an inclusive `<= 2025-06-30::date` cast
					// excluded this valid same-day instant after midnight.
					last_seen: "2025-06-30T23:59:59Z",
				},
			},
			{
				case_id: afterRangeId,
				case_name: "After",
				properties: {
					dob: "2025-07-01",
					last_seen: "2025-07-01T00:00:00Z",
				},
			},
		] as const) {
			await store.insert({
				appId: APP_ID,
				row: {
					...row,
					case_type: "patient",
					status: "open",
				},
			});
		}

		const inputValues = new Map([
			[searchDraftKey("window", "from"), "2025-06-01"],
			[searchDraftKey("window", "to"), "2025-06-30"],
		]);
		const query = async (
			property: "dob" | "last_seen",
			answers = inputValues,
		) =>
			readCases(store, {
				tileGrouping: "grouped",
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				caseTypeSchemas,
				caseListConfig: resolveCaseListConfig({
					columns: [],
					searchInputs: [
						simpleSearchInputDef(
							READCASES_PRIMARY_INPUT_UUID,
							"window",
							"Date window",
							"date-range",
							property,
							{ default: term(literal("2025-06-30")) },
						),
					],
				}),
				inputValues: answers,
			});

		for (const property of ["dob", "last_seen"] as const) {
			const result = await query(property);
			expect(result.kind).toBe("rows");
			if (result.kind !== "rows") continue;
			expect(result.rows.map((row) => row.case_id)).toEqual([finalDayId]);
		}
		const single = await query(
			"dob",
			new Map([[searchDraftKey("window", "starting"), "2025-06-30"]]),
		);
		expect(single.kind).toBe("rows");
		if (single.kind === "rows")
			expect(single.rows.map((row) => row.case_id)).toEqual([finalDayId]);
		const three = await query(
			"dob",
			new Map([
				[
					searchDraftKey("window", "starting"),
					"2025-05-31__2025-06-30__2025-07-01",
				],
			]),
		);
		expect(three.kind).toBe("empty");
	});
});

describe("resetSampleCases", () => {
	it("deletes the prior sample population and regenerates a fresh row set", async () => {
		// The helper wraps `CaseStore.resetSampleData` — the atomic
		// delete-then-regenerate path. After the call, the case-type
		// MUST hold `SAMPLE_CASE_DEFAULT_COUNT` rows with case_ids
		// that differ from the prior population (the store picks a
		// fresh seed at call time, so the regenerated rows have new
		// uuids and likely differ in property content).
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		// Seed the initial population so the reset has something to
		// drop. Snapshot the resulting case_ids — they're the
		// distinct-row check below.
		const seeded = await seedSampleCases(store, {
			appId: APP_ID,
			caseType: PATIENT_CASE_TYPE,
			parentIdentifier: "parent",
		});
		expect(seeded.kind).toBe("ok");
		if (seeded.kind !== "ok") return;
		expect(seeded.inserted).toBe(SAMPLE_CASE_DEFAULT_COUNT);
		const before = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		if (before.kind !== "rows") throw new Error("expected seeded rows");
		const beforeIds = new Set(before.rows.map((r) => r.case_id));

		const result = await resetSampleCases(store, {
			appId: APP_ID,
			caseType: PATIENT_CASE_TYPE,
			parentIdentifier: "parent",
		});
		expect(result.kind).toBe("ok");
		if (result.kind !== "ok") return;
		expect(result.inserted).toBe(SAMPLE_CASE_DEFAULT_COUNT);

		// Population after reset MUST equal the default count — the
		// helper deleted the old rows before regenerating.
		const after = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		if (after.kind !== "rows") throw new Error("expected regenerated rows");
		expect(after.rows).toHaveLength(SAMPLE_CASE_DEFAULT_COUNT);

		// Every regenerated row's case_id must be new — the reset
		// path generates fresh uuid v7 values, never reuses the
		// prior population's ids.
		for (const row of after.rows) {
			expect(beforeIds.has(row.case_id)).toBe(false);
		}
	});
});

describe("readCaseData", () => {
	it("returns the row arm for an existing case-id", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "test-case",
				status: "open",
				properties: { age: 30 },
			},
		});

		const result = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: ALICE_CASE_ID,
			ancestorDepth: 5,
		});
		expect(result.kind).toBe("row");
		if (result.kind !== "row") return;
		expect(result.row.case_id).toBe(ALICE_CASE_ID);
		expect(result.row.properties).toEqual({ age: 30 });
		// A root case (no parent link) carries an empty ancestor chain.
		expect(result.ancestors).toEqual([]);
	});

	it("constrains an identity read through any direct non-extension index", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([
			PATIENT_CASE_TYPE,
			{ ...VISIT_CASE_TYPE, relationship: "child" },
		]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: {},
			},
		});
		await store.insert({
			appId: APP_ID,
			parentRelationship: "child",
			row: {
				case_id: VISIT_CASE_ID,
				case_type: "visit",
				case_name: "Custom-index visit",
				status: "open",
				parent_case_id: ALICE_CASE_ID,
				properties: {},
			},
		});
		const extensionCaseId = "40000000-0000-0000-0000-000000000006";
		await store.insert({
			appId: APP_ID,
			parentRelationship: "extension",
			row: {
				case_id: extensionCaseId,
				case_type: "visit",
				case_name: "Hosted visit",
				status: "open",
				parent_case_id: ALICE_CASE_ID,
				properties: {},
			},
		});
		/* Imported CommCare data may use a non-`parent` identifier. Keep the
		 * direct case index authoritative even when the compatibility column does
		 * not describe that edge. */
		await sql`
			UPDATE case_indices
			SET identifier = 'guardian'
			WHERE case_id = ${VISIT_CASE_ID}
		`.execute(dbHandle.db);
		await sql`
			UPDATE cases
			SET parent_case_id = NULL
			WHERE case_id = ${VISIT_CASE_ID}
		`.execute(dbHandle.db);

		const customIndex = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseId: VISIT_CASE_ID,
			parentCase: { caseType: "patient", caseIds: [ALICE_CASE_ID] },
			ancestorDepth: 0,
		});
		expect(customIndex.kind).toBe("row");

		const extension = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseId: extensionCaseId,
			parentCase: { caseType: "patient", caseIds: [ALICE_CASE_ID] },
			ancestorDepth: 0,
		});
		expect(extension).toEqual({ kind: "missing" });
	});

	it("projects calculated display values for an identity-loaded Details row", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		const calculatedUuid = testUuid("00000000-0000-0000-0000-000000000d01");
		const caseListConfig: CaseListConfig = resolveCaseListConfig({
			columns: [
				calculatedColumn(
					calculatedUuid,
					"Age from calculation",
					term(prop("patient", "age")),
					{ visibleInList: false, visibleInDetail: true },
				),
			],
			searchInputs: [],
			// This filter deliberately excludes Alice. Identity-backed Details
			// enriches the selected row but must never inherit Results filtering.
			filter: matchNone(),
		});

		const result = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: ALICE_CASE_ID,
			ancestorDepth: 0,
			caseListConfig,
			caseTypeSchemas: buildCaseTypeMap(blueprint),
		});

		expect(result.kind).toBe("row");
		if (result.kind !== "row") return;
		expect(result.row.case_id).toBe(ALICE_CASE_ID);
		expect(Number(result.row.calculated[calculatedUuid])).toBe(30);
	});

	it("keeps ordinary and Results comparisons distinct on the same case", async () => {
		const modified = prop("patient", "last_modified");
		const same = ifExpr(
			eq(modified, modified),
			term(literal("Z")),
			term(literal("A")),
		);
		const rank = ifExpr(
			eq(prop("patient", "case_name"), literal("Alice")),
			same,
			term(literal("M")),
		);
		const regular = testUuid("regular-day");
		const guarded = testUuid("guarded-instant");
		const direct = testUuid("direct-instant");
		const doc = assertAdmittedPreviewDoc(
			buildDoc({
				appId: APP_ID,
				caseTypes: [PATIENT_CASE_TYPE],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseSearchConfig: { formsReadSearch: true },
						caseListConfig: {
							columns: [
								plainColumn(NAME_COLUMN_UUID, "case_name", "Name"),
								calculatedColumn(regular, "Regular", rank),
								{
									...calculatedColumn(
										guarded,
										"Guarded",
										term(literal("Default")),
									),
									searchResultCalculation: { expression: rank },
								},
								{
									...calculatedColumn(direct, "Direct", term(literal(""))),
									searchResultCalculation: {
										expression: rank,
										searchOnly: true,
									},
								},
							],
							contextAboveForm: { kind: "line", expression: same },
							searchInputs: [
								simpleSearchInputDef(
									testUuid("find-patient"),
									"query",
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
			}),
		);
		const menu = doc.modules[doc.moduleOrder[0]];
		const config = menu.caseListConfig;
		if (!config) throw new Error("Missing list");
		const store = makeStore(PROJECT_A, OWNER_A);
		await seedSchema(store, doc, "patient");
		for (const [id, name] of [
			[ALICE_CASE_ID, "Alice"],
			[BOB_CASE_ID, "Bob"],
		]) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: id,
					case_type: "patient",
					case_name: name,
					status: "open",
					modified_on: new Date("2026-09-30T06:57:00.123Z"),
					properties: {},
				},
			});
		}
		const common = {
			appId: APP_ID,
			caseType: "patient",
			caseListConfig: config,
			caseTypeSchemas: buildCaseTypeMap(doc),
			bindings: { viewerTimeZone: "America/Los_Angeles" },
		};
		const indexed = {
			...common,
			reading: SEARCH_READING,
			searchResultStorage: "indexed" as const,
			searchPopulation: {
				heldBy: { ownerIds: [OWNER_A] },
				request: { maximum: 500 },
			},
			resultSearchAnswers: new Map(),
		};
		const local = { ...common, reading: CASEDB_READING };
		// Both sources supply a day. Only the Results slot prints a
		// comparison of numeric clock fields. Missing fields yield NaN.
		const expected = { [regular]: "Z", [guarded]: "A", [direct]: "A" };
		for (const read of [indexed, local]) {
			for (const column of [regular, guarded]) {
				const order = previewCaseStoreOrder(
					{ ...menu, caseType: "patient" },
					doc,
					config,
					"en",
					{ picks: [{ column, reversed: false }], thenListOrder: false },
					"case",
					"web-apps",
				);
				const result = await readCases(store, {
					...read,
					tileGrouping: "flat",
					order,
				});
				if (result.kind !== "rows") throw new Error(result.kind);
				expect(
					result.rows.find((row) => row.case_id === ALICE_CASE_ID)?.calculated,
				).toMatchObject(expected);
				expect(result.rows.map((row) => row.case_name)).toEqual(
					column === regular ? ["Bob", "Alice"] : ["Alice", "Bob"],
				);
			}
		}
		const selected = { caseId: ALICE_CASE_ID, ancestorDepth: 0 };
		const line = await readCaseData(store, {
			...indexed,
			...selected,
			contextModuleUuid: menu.uuid,
			pinned: "line",
			searchPopulation: { heldBy: { ownerIds: [OWNER_A] } },
		});
		if (line.kind !== "row") throw new Error(line.kind);
		expect(line.row.calculated[menu.uuid]).toBe("Z");
		const advanced = workerListFor(menu, "form-selection");
		const detail = await readCaseData(store, {
			...local,
			...selected,
			caseListConfig: advanced?.caseListConfig,
		});
		if (detail.kind !== "row") throw new Error(detail.kind);
		expect(detail.row.calculated).toMatchObject(expected);
	});

	it("shows the modification day or XML timestamp in a line above the form and supplies the raw named tile slot text", async () => {
		const modified = term(prop("patient", "last_modified"));
		const isAlice = eq(prop("patient", "case_name"), literal("Alice"));
		const changed = testUuid("changed");
		const selected = testUuid("selected-clock");
		const calculated = testUuid("calculated-clock");
		const doc = assertAdmittedPreviewDoc(
			buildDoc({
				appId: APP_ID,
				caseTypes: [PATIENT_CASE_TYPE],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseSearchConfig: { formsReadSearch: true },
						caseListConfig: {
							columns: [
								plainColumn(NAME_COLUMN_UUID, "case_name", "Name"),
								calculatedColumn(changed, "Changed", modified),
								calculatedColumn(
									selected,
									"Selected",
									ifExpr(isAlice, modified, now()),
								),
								calculatedColumn(
									calculated,
									"Calculated",
									ifExpr(isAlice, now(), modified),
								),
							],
							contextAboveForm: { kind: "line", expression: modified },
							searchInputs: [
								simpleSearchInputDef(
									testUuid("find-patient"),
									"query",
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
			}),
		);
		const menu = doc.modules[doc.moduleOrder[0]];
		const store = makeStore(PROJECT_A, OWNER_A);
		await seedSchema(store, doc, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				modified_on: new Date("2026-09-30T06:57:00.123Z"),
				properties: {},
			},
		});
		for (const searchResultStorage of ["indexed", "xml"] as const) {
			const read = {
				appId: APP_ID,
				caseType: "patient",
				caseId: ALICE_CASE_ID,
				ancestorDepth: 0,
				contextModuleUuid: menu.uuid,
				caseListConfig: menu.caseListConfig,
				caseTypeSchemas: buildCaseTypeMap(doc),
				bindings: { viewerTimeZone: "America/Los_Angeles" },
				reading: SEARCH_READING,
				searchPopulation: { heldBy: { ownerIds: [OWNER_A] } },
				searchResultStorage,
			};
			const result = await readCaseData(store, { ...read, pinned: "line" });
			if (result.kind !== "row") throw new Error(result.kind);
			expect(result.row.calculated[menu.uuid]).toBe(
				searchResultStorage === "indexed"
					? "2026-09-30"
					: "2026-09-30T06:57:00.123000Z",
			);
			if (searchResultStorage === "xml") {
				// Raw slots and Quick Filter read these values directly. Both
				// branches are datetime, but only now() holds a Core Date.
				const detail = await readCaseData(store, read);
				if (detail.kind !== "row") throw new Error(detail.kind);
				expect(detail.row.calculated).toMatchObject({
					[changed]: "2026-09-30T06:57:00.123000Z",
					[selected]: "2026-09-30T06:57:00.123000Z",
					[calculated]: expect.any(Date),
				});
			}
		}
	});

	it("projects a session-backed Details value every device holds as blank before Preview knows it", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		const calculatedUuid = testUuid("00000000-0000-0000-0000-000000000d02");
		const result = await readCaseData(store, {
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: ALICE_CASE_ID,
			ancestorDepth: 0,
			caseListConfig: resolveCaseListConfig({
				columns: [
					calculatedColumn(
						calculatedUuid,
						"Project space",
						term(sessionUser("commcare_project")),
						{ visibleInDetail: true },
					),
				],
				searchInputs: [],
			}),
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			bindings: {
				sessionUser: new Map(),
				sessionUserAbsent: { readsBlank: new Set(["commcare_project"]) },
			},
		});

		// Every device holds its project space; before a publish Preview knows
		// none, so the read is blank rather than refused.
		expect(result.kind).toBe("row");
		if (result.kind !== "row") return;
		expect(result.row.calculated[calculatedUuid]).toBe("");
	});

	it("walks the ancestor chain nearest-first onto the row arm", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([
			HOUSEHOLD_CASE_TYPE,
			PATIENT_CASE_TYPE,
			VISIT_CASE_TYPE,
		]);
		await seedSchema(store, blueprint, "household");
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: HOUSEHOLD_CASE_ID,
				case_type: "household",
				case_name: "Smith household",
				status: "open",
				external_id: "HH-42",
				properties: { head_name: "John Smith" },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				parent_case_id: HOUSEHOLD_CASE_ID,
				properties: { age: 30 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: VISIT_CASE_ID,
				case_type: "visit",
				case_name: "Visit 1",
				status: "open",
				parent_case_id: ALICE_CASE_ID,
				properties: { notes: "initial" },
			},
		});

		const result = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseId: VISIT_CASE_ID,
			ancestorDepth: 5,
		});
		expect(result.kind).toBe("row");
		if (result.kind !== "row") return;
		expect(result.ancestors.map((a) => a.case_id)).toEqual([
			ALICE_CASE_ID,
			HOUSEHOLD_CASE_ID,
		]);
		// The rows are full `CaseRow`s — the form engine flattens them
		// per type, so the property bags must arrive intact.
		expect(result.ancestors[1]?.properties).toEqual({
			head_name: "John Smith",
		});
		// `external_id` rides the traverse projection like every other
		// reserved scalar — an ancestor's `#<type>/external_id` must
		// preview the same value the wire's casedb walk returns.
		expect(result.ancestors[1]?.external_id).toBe("HH-42");
	});

	it("walks only as deep as the requested ancestorDepth", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([
			HOUSEHOLD_CASE_TYPE,
			PATIENT_CASE_TYPE,
			VISIT_CASE_TYPE,
		]);
		await seedSchema(store, blueprint, "household");
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: HOUSEHOLD_CASE_ID,
				case_type: "household",
				case_name: "Smith household",
				status: "open",
				properties: {},
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				parent_case_id: HOUSEHOLD_CASE_ID,
				properties: {},
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: VISIT_CASE_ID,
				case_type: "visit",
				case_name: "Visit 1",
				status: "open",
				parent_case_id: ALICE_CASE_ID,
				properties: {},
			},
		});

		// Depth 1: only the direct parent — the caller's blueprint says
		// no ref can address deeper, so no deeper hop is paid for.
		const shallow = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseId: VISIT_CASE_ID,
			ancestorDepth: 1,
		});
		expect(shallow.kind).toBe("row");
		if (shallow.kind !== "row") return;
		expect(shallow.ancestors.map((a) => a.case_id)).toEqual([ALICE_CASE_ID]);

		// Depth 0 (and any non-finite/negative garbage a crafted request
		// could send) clamps to no walk at all.
		const none = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseId: VISIT_CASE_ID,
			ancestorDepth: Number.NaN,
		});
		expect(none.kind).toBe("row");
		if (none.kind !== "row") return;
		expect(none.ancestors).toEqual([]);
	});

	it.each(["list", "traverse"] as const)(
		"reads stored %s rows and their declarations in one snapshot",
		async (path) => {
			const store = makeStore(PROJECT_A, OWNER_A);
			const earlier: CaseType = {
				name: "household",
				properties: [
					{ name: "score", label: proseText("Score"), data_type: "decimal" },
				],
			};
			const later: CaseType = {
				...earlier,
				properties: [{ ...earlier.properties[0], data_type: "date" }],
			};
			await seedSchema(store, buildBlueprint([earlier]), "household");
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: HOUSEHOLD_CASE_ID,
					case_type: "household",
					case_name: "Household",
					status: "open",
					properties: { score: 7 },
				},
			});
			let changed = false;
			const db = (dbHandle.db as Kysely<Database>).withPlugin({
				transformQuery: ({ node }) => node,
				async transformResult({ result }) {
					if (
						!changed &&
						result.rows.some((row) => row.case_id === HOUSEHOLD_CASE_ID)
					) {
						changed = true;
						// The read already fetched the old device row. Change its
						// declaration and park the old value before metadata is read.
						await seedSchema(store, buildBlueprint([later]), "household");
					}
					return result;
				},
			});
			const snapshot = new PostgresCaseStore({
				projectId: PROJECT_A,
				actorUserId: OWNER_A,
				ownerId: OWNER_A,
				db,
				sampleGenerator: new HeuristicCaseGenerator(),
			});
			const args = {
				appId: APP_ID,
				caseType: "household",
				reading: CASEDB_READING,
				includeHeld: true,
			} as const;
			const [oldRow] =
				path === "list"
					? await snapshot.query(args)
					: await snapshot.traverse({
							appId: APP_ID,
							caseId: HOUSEHOLD_CASE_ID,
							via: selfPath(),
						});
			expect(changed).toBe(true);
			expect(caseRowToFormPreload(oldRow).get("score")).toBe("7.0");
			const [newRow] = await store.query(args);
			expect(newRow.properties).not.toHaveProperty("score");
		},
	);

	it("preloads a parent's number using its stored declaration while the blueprint changes", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const parent: CaseType = {
			name: "household",
			properties: [
				{ name: "score", label: proseText("Score"), data_type: "int" },
			],
		};
		const child: CaseType = {
			name: "patient",
			parent_type: "household",
			properties: [],
		};
		const blueprint = buildBlueprint([parent, child]);
		await seedSchema(store, blueprint, "household");
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: HOUSEHOLD_CASE_ID,
				case_type: "household",
				case_name: "Household",
				status: "open",
				properties: { score: 7 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				parent_case_id: HOUSEHOLD_CASE_ID,
				properties: {},
			},
		});
		const authored: CaseType = {
			...parent,
			properties: [{ ...parent.properties[0], data_type: "decimal" }],
		};
		const loaded = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: ALICE_CASE_ID,
			ancestorDepth: 1,
			caseTypeSchemas: new Map([
				["household", authored],
				["patient", child],
			]),
		});
		if (loaded.kind !== "row")
			throw new Error("Expected the child and its parent.");
		expect(caseRowToFormPreload(loaded.ancestors[0]).get("score")).toBe("7");
	});

	it("degrades to the partial chain when a hop throws mid-walk", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([
			HOUSEHOLD_CASE_TYPE,
			PATIENT_CASE_TYPE,
			VISIT_CASE_TYPE,
		]);
		await seedSchema(store, blueprint, "household");
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: HOUSEHOLD_CASE_ID,
				case_type: "household",
				case_name: "Smith household",
				status: "open",
				properties: {},
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				parent_case_id: HOUSEHOLD_CASE_ID,
				properties: {},
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: VISIT_CASE_ID,
				case_type: "visit",
				case_name: "Visit 1",
				status: "open",
				parent_case_id: ALICE_CASE_ID,
				properties: {},
			},
		});

		// The chain is enrichment: the second hop's failure must not
		// fail a load whose essential row (and first ancestor) already
		// succeeded — the unreached namespace just reads blank. Explicit
		// per-method delegation (a spread would miss the class
		// prototype's methods), same shape as `schemaHealingCaseStore`.
		let calls = 0;
		const flaky: CaseStore = {
			query: (a) => store.query(a),
			readDetailCaseRows: (a) => store.readDetailCaseRows(a),
			readDetailFixtureRows: (a) => store.readDetailFixtureRows(a),
			holdsDeviceCases: (a) => store.holdsDeviceCases(a),
			readHeldDeviceCaseIds: (a) => store.readHeldDeviceCaseIds(a),
			readDeviceCaseDatabase: (a) => store.readDeviceCaseDatabase(a),
			readCaseDatabasePatch: (a) => store.readCaseDatabasePatch(a),
			readPhysicalCaseLinks: (a) => store.readPhysicalCaseLinks(a),
			readSearchResultInstance: (a) => store.readSearchResultInstance(a),
			readEndpointCaseFixture: (a) => store.readEndpointCaseFixture(a),
			querySearchResults: (...args) => store.querySearchResults(...args),
			readSubmittedCaseDatabaseJournal: (a) =>
				store.readSubmittedCaseDatabaseJournal(a),
			readSubmittedCaseDatabasePatch: (a) =>
				store.readSubmittedCaseDatabasePatch(a),
			queryGrouped: (a) => store.queryGrouped(a),
			readFlatCloseSelection: (a) => store.readFlatCloseSelection(a),
			queryAutomaticSelection: (...args) =>
				store.queryAutomaticSelection(...args),
			count: (a) => store.count(a),
			insert: (a) => store.insert(a),
			applySubmission: (a) => store.applySubmission(a),
			update: (a) => store.update(a),
			close: (a) => store.close(a),
			traverse: (a) => {
				calls += 1;
				if (calls > 1) throw new Error("connection dropped mid-walk");
				return store.traverse(a);
			},
			applySchemaChange: (a) => store.applySchemaChange(a),
			unparkValues: (a) => store.unparkValues(a),
			conversionImpact: (a) => store.conversionImpact(a),
			listParkedValues: (a) => store.listParkedValues(a),
			restoreParkedValues: (a) => store.restoreParkedValues(a),
			setParkedValuesDismissed: (a) => store.setParkedValuesDismissed(a),
			replaceParkedValue: (a) => store.replaceParkedValue(a),
			generateSampleData: (a) => store.generateSampleData(a),
			resetSampleData: (a) => store.resetSampleData(a),
			claimCases: (a) => store.claimCases(a),
			releaseClaims: (a) => store.releaseClaims(a),
			countClaims: (a) => store.countClaims(a),
		};
		const result = await readCaseData(flaky, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
			caseId: VISIT_CASE_ID,
			ancestorDepth: 5,
		});
		expect(result.kind).toBe("row");
		if (result.kind !== "row") return;
		expect(result.ancestors.map((a) => a.case_id)).toEqual([ALICE_CASE_ID]);
	});

	it("ends the walk at a dangling parent link without erroring", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		const deletedParentId = "40000000-0000-0000-0000-00000000dead";
		/* Relationship writes now require a live, tenant-local parent. Create a
		 * valid relationship first, then delete the parent below the store
		 * boundary to reproduce a legacy/imported dangling edge. The read path
		 * must remain defensive even though new writes are valid by construction. */
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: deletedParentId,
				case_type: "patient",
				case_name: "Deleted parent",
				status: "open",
				properties: { age: 60 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				parent_case_id: deletedParentId,
				properties: { age: 30 },
			},
		});
		await (dbHandle.db as unknown as Kysely<Database>)
			.deleteFrom("cases")
			.where("case_id", "=", deletedParentId)
			.execute();

		const result = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: ALICE_CASE_ID,
			ancestorDepth: 5,
		});
		expect(result.kind).toBe("row");
		if (result.kind !== "row") return;
		expect(result.ancestors).toEqual([]);
	});

	it("terminates on a parent-link cycle", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				parent_case_id: ALICE_CASE_ID,
				properties: { age: 60 },
			},
		});
		// Close the loop: Alice's parent becomes Bob. The seen-set must
		// stop the walk after one full lap instead of spinning.
		await store.update({
			appId: APP_ID,
			caseId: ALICE_CASE_ID,
			parentRelationship: "child",
			patch: { parent_case_id: BOB_CASE_ID },
		});

		const result = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: BOB_CASE_ID,
			ancestorDepth: 5,
		});
		expect(result.kind).toBe("row");
		if (result.kind !== "row") return;
		expect(result.ancestors.map((a) => a.case_id)).toEqual([ALICE_CASE_ID]);
	});

	it("returns the missing arm for an absent case-id", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		const result = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: "does-not-exist",
			ancestorDepth: 5,
		});
		expect(result.kind).toBe("missing");
	});

	it("loads a case by an authored URL-significant opaque id (no UUID shape gate)", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		const authoredId =
			"nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:external/1 %x:y+z";
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: authoredId,
				case_type: "patient",
				case_name: "Authored",
				status: "open",
				properties: { age: 30 },
			},
		});

		const result = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: authoredId,
			ancestorDepth: 5,
		});
		expect(result.kind).toBe("row");
		if (result.kind !== "row") return;
		expect(result.row.case_id).toBe(authoredId);
	});

	it("returns the missing arm for a cross-tenant case-id (tenant boundary stays structural)", async () => {
		const storeA = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(storeA, blueprint, "patient");
		await storeA.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "test-case",
				status: "open",
				properties: { age: 30 },
			},
		});

		// Project B's store cannot see Project A's case — the binding
		// returns `missing` rather than leaking a row across the
		// tenant boundary.
		const storeB = makeStore(PROJECT_B, OWNER_B);
		const result = await readCaseData(storeB, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: ALICE_CASE_ID,
			ancestorDepth: 5,
		});
		expect(result.kind).toBe("missing");
	});
});

describe("seedSampleCases", () => {
	it("returns the ok arm with the default insert count", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		const result = await seedSampleCases(store, {
			appId: APP_ID,
			caseType: PATIENT_CASE_TYPE,
			parentIdentifier: "parent",
		});
		expect(result.kind).toBe("ok");
		if (result.kind !== "ok") return;
		expect(result.inserted).toBe(SAMPLE_CASE_DEFAULT_COUNT);

		// The seeded rows should land in the same case-type's table.
		const after = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(after.kind).toBe("rows");
		if (after.kind !== "rows") return;
		expect(after.rows).toHaveLength(SAMPLE_CASE_DEFAULT_COUNT);
	});
});

describe("mapPopulateSampleCasesError through Postgres", () => {
	it("maps a typed SchemaNotSyncedError thrown by the real seed flow", async () => {
		// End-to-end mapping for the schema-sync-skipped path. The
		// blueprint declares the case type but `applySchemaChange`
		// hasn't run, so the case-store's `getValidator` reaches a
		// missing `case_type_schemas` row and throws.
		const store = makeStore(PROJECT_A, OWNER_A);
		// Skip `seedSchema` on purpose — that's the precondition the
		// error covers.
		try {
			await seedSampleCases(store, {
				appId: APP_ID,
				caseType: PATIENT_CASE_TYPE,
				parentIdentifier: "parent",
			});
			throw new Error("seedSampleCases should have thrown");
		} catch (err) {
			const result = mapPopulateSampleCasesError(err);
			expect(result).toEqual({
				kind: "schema-not-synced",
				caseType: "patient",
			});
		}
	});

	it("maps a typed CasePropertiesValidationError thrown by the real seed flow", async () => {
		// End-to-end mapping for the AJV-rejection path. A stub
		// `SampleCaseGenerator` emits a schema-violating row (`age`
		// declared as `int` but the generator returns the string
		// "not-a-number"); the case-store's bulk-insert path runs
		// AJV inside its transaction and throws
		// `CasePropertiesValidationError`. `seedSampleCases`
		// propagates; the mapping helper translates to the
		// structured `validation-failure` arm with the per-field
		// failure list intact.
		const stubGenerator = {
			generate: () => [
				{
					case_type: "patient",
					case_name: "Alice",
					status: "open",
					// `age` as a non-numeric string fails the int schema.
					properties: { age: "not-a-number" },
				},
			],
		};
		const store = new PostgresCaseStore({
			projectId: PROJECT_A,
			actorUserId: OWNER_A,
			ownerId: OWNER_A,
			db: dbHandle.db as unknown as Kysely<Database>,
			sampleGenerator: stubGenerator,
		});
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		// Schema sync runs so the validator fetch succeeds; the
		// failure is on the candidate payload, not on the schema
		// row.
		await seedSchema(store, blueprint, "patient");

		try {
			await seedSampleCases(store, {
				appId: APP_ID,
				caseType: PATIENT_CASE_TYPE,
				parentIdentifier: "parent",
			});
			throw new Error("seedSampleCases should have thrown");
		} catch (err) {
			const result = mapPopulateSampleCasesError(err);
			expect(result.kind).toBe("validation-failure");
			if (result.kind !== "validation-failure") return;
			expect(result.caseType).toBe("patient");
			// The failure list carries at least the `/age` entry —
			// AJV may surface multiple failures depending on the
			// schema's strictness, so pin the load-bearing entry by
			// substring rather than locking the full array shape.
			expect(result.failures.length).toBeGreaterThan(0);
			const ageFailure = result.failures.find((f) => f.path === "/age");
			expect(ageFailure).toBeDefined();
			expect(ageFailure?.message).toMatch(/integer/);
		}
	});
});

function makeCaseListConfig(
	overrides: Partial<CaseListConfig> = {},
): CaseListConfig {
	return resolveCaseListConfig({
		columns: [],
		searchInputs: [],
		...overrides,
	});
}

const NAME_COLUMN_UUID = testUuid("50000000-0000-0000-0000-000000000001");

const NOTE_CALC_COLUMN_UUID = testUuid("50000000-0000-0000-0000-000000000002");

describe("applySubmission — registration", () => {
	it("lands the own case and a child through the envelope and records each in order", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE, VISIT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");

		const mutation: CaseSubmissionFixture = {
			kind: "registration",
			...FINAL_SUBMISSION_PROTOCOL,
			primary: {
				caseType: "patient",
				caseName: "Alice",
				properties: { age: 30 },
			},
			children: [
				{
					caseType: "visit",
					caseName: "First visit",
					properties: { notes: "checkup" },
				},
			],
		};

		const result = await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, blueprint),
		);

		// The own case's generated id surfaces on `primaryCaseIds[0]`, and
		// each change is recorded in the program's order, own case first.
		expect(result.primaryCaseIds[0]).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		);
		expect(result.createdChildren).toEqual([]);
		expect(
			result.operations.map(({ action, caseId }) => [action, caseId]),
		).toEqual([
			["own", result.primaryCaseIds[0]],
			["create", expect.any(String)],
		]);

		// Read-back through the store confirms the rows landed open with
		// the right column values + JSONB document; the visit row's
		// `parent_case_id` is threaded from the primary's generated id.
		const patients = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(patients.kind).toBe("rows");
		if (patients.kind !== "rows") return;
		expect(patients.rows).toHaveLength(1);
		expect(patients.rows[0]?.case_name).toBe("Alice");
		expect(patients.rows[0]?.status).toBe("open");
		expect(patients.rows[0]?.properties).toEqual({ age: 30 });

		const visits = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits.kind).toBe("rows");
		if (visits.kind !== "rows") return;
		expect(visits.rows).toHaveLength(1);
		expect(visits.rows[0]?.case_name).toBe("First visit");
		expect(visits.rows[0]?.status).toBe("open");
		expect(visits.rows[0]?.parent_case_id).toBe(result.primaryCaseIds[0]);
	});

	it("derives and persists a child's extension host from the committed case catalog", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const extensionVisit: CaseType = {
			...VISIT_CASE_TYPE,
			relationship: "extension",
		};
		const blueprint = buildDoc({
			appName: "Extension submission",
			caseTypes: [PATIENT_CASE_TYPE, extensionVisit],
			modules: [
				{
					name: "Visits",
					caseType: "visit",
					caseListMenuItem: {},
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [],
				},
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: FINAL_FORM_UUID,
							name: "Register patient",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "patient_name",
									caseWrite: {
										caseType: "patient",
										property: "case_name",
									},
								}),
								f({
									kind: "int",
									id: "age",
									caseWrite: { caseType: "patient", property: "age" },
								}),
								f({
									kind: "text",
									id: "visit_name",
									caseWrite: { caseType: "visit", property: "case_name" },
								}),
								f({
									kind: "text",
									id: "visit_notes",
									caseWrite: { caseType: "visit", property: "notes" },
								}),
							],
						},
					],
				},
			],
		});
		assertAdmittedPreviewDoc(blueprint);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");

		const answers: Record<string, string> = {
			patient_name: "Alice",
			age: "30",
			visit_name: "Hosted visit",
			visit_notes: "checkup",
		};
		const mutation: SubmissionMutation = {
			kind: "registration",
			...FINAL_SUBMISSION_PROTOCOL,
			operationAnswers: {
				root: (blueprint.fieldOrder[FINAL_FORM_UUID] ?? []).map(
					(fieldUuid) => ({
						fieldUuid,
						value: answers[blueprint.fields[fieldUuid]?.id ?? ""] ?? "",
					}),
				),
				repeats: [],
			},
		};
		const projection = validateCaptureSubmissionProjection(mutation);
		const identity = previewAsMe({ id: OWNER_A });
		if (identity === null) throw new Error("expected preview identity");
		const built = buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint,
			mutation,
			projection,
			identity,
		});
		// The visit's create links its host as the catalog says it is held.
		expect(
			built.program?.operations
				.flatMap(({ operation }) => operation.links ?? [])
				.map((link) => link.relationship),
		).toEqual(["extension"]);

		const result = await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, blueprint, built),
		);
		const childCaseId = createdChildIds(result)[0];
		expect(childCaseId).toBeDefined();
		const edge = await sql<{
			identifier: string;
			relationship: string;
			ancestor_id: string;
		}>`
			SELECT identifier, relationship, ancestor_id
			FROM case_indices
			WHERE case_id = ${childCaseId ?? ""}
		`.execute(dbHandle.db);
		expect(edge.rows[0]).toEqual({
			identifier: "parent",
			relationship: "extension",
			ancestor_id: result.primaryCaseIds[0],
		});
	});

	it("admits zero children and lands the primary alone", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		const mutation: CaseSubmissionFixture = {
			kind: "registration",
			...FINAL_SUBMISSION_PROTOCOL,
			primary: {
				caseType: "patient",
				caseName: "Solo",
				properties: { age: 25 },
			},
			children: [],
		};

		const result = await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, blueprint),
		);
		expect(result.createdChildren).toEqual([]);

		const patients = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(patients.kind).toBe("rows");
		if (patients.kind !== "rows") return;
		expect(patients.rows).toHaveLength(1);
	});

	it("stores omitted optional formatted properties as an empty object", async () => {
		// Store-level optional-property admission; form-engine omission has separate tests.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([FORMATTED_PROPS_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		const mutation: CaseSubmissionFixture = {
			kind: "registration",
			...FINAL_SUBMISSION_PROTOCOL,
			primary: {
				caseType: "patient",
				caseName: "Alice",
				// Every formatted property left absent — `format: date`
				// would crash on `""`, the geopoint pattern would
				// reject `""`, the `integer` / `number` types would
				// reject `null`. Omission is the only shape that lands.
				properties: {},
			},
			children: [],
		};

		const result = await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, blueprint),
		);
		expect(result.createdChildren).toEqual([]);

		const patients = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		if (patients.kind !== "rows") throw new Error("expected rows");
		expect(patients.rows).toHaveLength(1);
		// JSONB document is empty; `case_name` lands on the column.
		expect(patients.rows[0]?.case_name).toBe("Alice");
		expect(patients.rows[0]?.properties).toEqual({});
	});

	it("refuses a registration whose own case has no name, inserting nothing", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		// A new case's name is blank without a name; the envelope refuses a
		// blank name before the first insert, as the device's guard refuses
		// it.
		const mutation: CaseSubmissionFixture = {
			kind: "registration",
			...FINAL_SUBMISSION_PROTOCOL,
			primary: {
				caseType: "patient",
				properties: { age: 30 },
			},
			children: [],
		};

		await expect(
			store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, blueprint),
			),
		).rejects.toBeInstanceOf(SubmissionRejectedError);

		// The envelope threw before its first insert — nothing landed.
		const patients = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(patients.kind).toBe("empty");
	});

	it("refuses a child create with no name, rolling the own case's insert back", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE, VISIT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");

		const mutation: CaseSubmissionFixture = {
			kind: "registration",
			...FINAL_SUBMISSION_PROTOCOL,
			primary: {
				caseType: "patient",
				caseName: "Alice",
				properties: { age: 30 },
			},
			children: [
				{
					caseType: "visit",
					properties: { notes: "checkup" },
				},
			],
		};

		await expect(
			store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, blueprint),
			),
		).rejects.toBeInstanceOf(SubmissionRejectedError);

		// The child's blank name is refused before any effect, so the whole
		// submission writes nothing — neither row persists.
		const patients = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(patients.kind).toBe("empty");
		const visits = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits.kind).toBe("empty");
	});
});

describe("applySubmission — followup", () => {
	it("merges the own case's writes, renames it, and lands a child under it", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE, VISIT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		// Pre-seed the bound primary case so the followup has a row
		// to update.
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});

		const mutation: CaseSubmissionFixture = {
			kind: "followup",
			...FINAL_SUBMISSION_PROTOCOL,
			caseIds: [ALICE_CASE_ID],
			patch: { caseName: "Alice R", properties: { age: 31 } },
			children: [
				{
					caseType: "visit",
					caseName: "Followup visit",
					properties: { notes: "stable" },
				},
			],
		};

		const result = await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, blueprint),
		);
		expect(result.primaryCaseIds).toEqual([ALICE_CASE_ID]);
		expect(createdChildIds(result)).toHaveLength(1);

		// Primary's `age` updated; `name` preserved (JSONB merge, not
		// replace); the new display name lands on the `case_name` column.
		const patients = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		if (patients.kind !== "rows") throw new Error("expected rows");
		expect(patients.rows[0]?.properties).toEqual({ age: 31 });
		expect(patients.rows[0]?.case_name).toBe("Alice R");

		// Child row's `parent_case_id` matches the bound caseId.
		const visits = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		if (visits.kind !== "rows") throw new Error("expected rows");
		expect(visits.rows[0]?.parent_case_id).toBe(ALICE_CASE_ID);
	});

	it("rolls the whole envelope back when a child fails validation — the own case's update never lands", async () => {
		// The envelope is ONE Postgres transaction: the own case's update
		// runs first, then each child insert. A child that fails AJV
		// validation must roll the own case's update back with it,
		// so partial success is unobservable — the running-app view
		// re-queries one settled state on resolve.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE, VISIT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});

		const mutation: CaseSubmissionFixture = {
			kind: "followup",
			...FINAL_SUBMISSION_PROTOCOL,
			caseIds: [ALICE_CASE_ID],
			patch: { properties: { age: 31 } },
			children: [
				{
					caseType: "visit",
					caseName: "Doomed visit",
					// `unknown_prop` is undeclared on the `visit` schema, so
					// the child insert fails AJV validation.
					properties: { unknown_prop: "x" },
				},
			],
		};

		await expect(
			store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, blueprint),
			),
		).rejects.toBeInstanceOf(CasePropertiesValidationError);

		// The primary's `age` update rolled back with the failed child —
		// the row still reads its pre-submission state, and no visit row
		// landed.
		const patients = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		if (patients.kind !== "rows") throw new Error("expected rows");
		expect(patients.rows[0]?.properties).toEqual({ age: 30 });
		expect(patients.rows[0]?.case_name).toBe("Alice");
		const visits = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits.kind).toBe("empty");
	});
});

describe("applySubmission — close", () => {
	it("commits updated properties, a child, and the closed lifecycle together", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE, VISIT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});

		const mutation: CaseSubmissionFixture = {
			kind: "close",
			...FINAL_SUBMISSION_PROTOCOL,
			caseIds: [ALICE_CASE_ID],
			patch: { properties: { age: 32 } },
			children: [
				{
					caseType: "visit",
					caseName: "Closing visit",
					properties: { notes: "discharged" },
				},
			],
		};

		const result = await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, blueprint),
		);
		expect(result.primaryCaseIds).toEqual([ALICE_CASE_ID]);
		expect(createdChildIds(result)).toHaveLength(1);

		const patients = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		if (patients.kind !== "rows") throw new Error("expected rows");
		// Property update + both halves of the built-in lifecycle
		// transition landed atop the same row, close applied after the
		// property write. The envelope passes no status value; the
		// CaseStore close operation owns it.
		expect(patients.rows[0]?.properties).toEqual({ age: 32 });
		expect(patients.rows[0]?.closed_on).not.toBeNull();
		expect(patients.rows[0]?.status).toBe("closed");
	});

	it("preserves properties when a close form's own case writes nothing, and commits its child", async () => {
		// A close form whose only effect on its case is the closure stamp
		// itself (no property writes) writes no property but MUST still
		// land `closed_on` + the built-in `status = "closed"`: properties
		// unchanged and the lifecycle stamped.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE, VISIT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await seedSchema(store, blueprint, "visit");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});

		const mutation: CaseSubmissionFixture = {
			kind: "close",
			...FINAL_SUBMISSION_PROTOCOL,
			caseIds: [ALICE_CASE_ID],
			patch: { properties: {} },
			children: [
				{
					caseType: "visit",
					caseName: "Closing visit",
					properties: { notes: "discharged" },
				},
			],
		};

		const result = await store.applySubmission(
			submissionEnvelopeArgs(mutation, APP_ID, blueprint),
		);
		expect(result.primaryCaseIds).toEqual([ALICE_CASE_ID]);
		expect(createdChildIds(result)).toHaveLength(1);

		const patients = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		if (patients.kind !== "rows") throw new Error("expected rows");
		// Properties unchanged (no property write ran); the closure stamp
		// landed regardless.
		expect(patients.rows[0]?.properties).toEqual({ age: 30 });
		expect(patients.rows[0]?.closed_on).not.toBeNull();
		expect(patients.rows[0]?.status).toBe("closed");
	});
});

describe("mapSubmitFormError through Postgres", () => {
	it("keeps an unavailable selected case in the non-disclosing submission rejection arm", async () => {
		// End-to-end mapping: selected-case validation deliberately combines a
		// missing id and an out-of-Project id in one rejection reason. That keeps
		// the action from turning an authoritative batch lookup into a foreign-case
		// existence probe. Direct `CaseNotFoundError` mapping remains independently
		// covered above for store operations that genuinely throw that class.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");

		const mutation: CaseSubmissionFixture = {
			kind: "followup",
			...FINAL_SUBMISSION_PROTOCOL,
			caseIds: [ALICE_CASE_ID],
			patch: { properties: { age: 31 } },
			children: [],
		};

		try {
			await store.applySubmission(
				submissionEnvelopeArgs(mutation, APP_ID, blueprint),
			);
			throw new Error("applySubmission should have thrown");
		} catch (err) {
			const result = mapSubmitFormError(err);
			expect(result).toEqual({
				kind: "submission-rejected",
				rejection: {
					kind: "selection",
					reason: "not-found-or-out-of-scope",
					caseId: ALICE_CASE_ID,
				},
			});
		}
	});
});

describe("readFilterPreview", () => {
	it("uses the native Boolean bracket when a saved owner rule accompanies a position", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		for (const [index, caseId] of [ALICE_CASE_ID, BOB_CASE_ID].entries()) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: caseId,
					case_type: "patient",
					case_name: caseId,
					status: "open",
					opened_on: new Date(Date.UTC(2026, 0, index + 1)),
					properties: {},
				},
			});
		}
		const args = {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: makeCaseListConfig({
				columns: [],
				filter: term(literal(2)),
			}),
		};
		const positional = await readFilterPreview(store, args);
		expect(positional).toMatchObject({
			kind: "rows",
			rows: [{ case_id: BOB_CASE_ID }],
			totalCount: 1,
		});
		for (const excludedOwnerIds of [[], ["unrelated-owner"]]) {
			const combined = await readFilterPreview(store, {
				...args,
				listOwnerClause: true,
				excludedOwnerIds,
			});
			expect(combined).toMatchObject({ kind: "rows", totalCount: 2 });
		}
		const excluded = await readFilterPreview(store, {
			...args,
			listOwnerClause: true,
			excludedOwnerIds: [OWNER_A],
		});
		expect(excluded).toEqual({ kind: "rows", rows: [], totalCount: 0 });
	});

	it("returns the rows arm with empty rows + totalCount: 0 when no cases exist", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		const result = await readFilterPreview(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: makeCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
			}),
		});
		// Single `rows` arm covers both populated and empty success
		// paths — the empty case is `rows: []` + `totalCount: 0`.
		expect(result).toEqual({ kind: "rows", rows: [], totalCount: 0 });
	});

	it("returns the rows arm with the row sample + total matching count when no filter is applied", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				properties: { age: 40 },
			},
		});

		const result = await readFilterPreview(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: makeCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
			}),
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(2);
		expect(result.totalCount).toBe(2);
	});

	it("samples the list's first rows, in the list's order", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		for (const [caseId, name] of [
			[ALICE_CASE_ID, "Alice"],
			[BOB_CASE_ID, "Bob"],
		] as const) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: caseId,
					case_type: "patient",
					case_name: name,
					status: "open",
					properties: {},
				},
			});
		}
		// Newest name first: the case id alone would put Alice first.
		const config = makeCaseListConfig({
			columns: [
				plainColumn(NAME_COLUMN_UUID, "case_name", "Name", {
					sort: { direction: "desc", priority: 0 },
				}),
			],
		});
		const moduleUuid = blueprint.moduleOrder[0];
		const mod = {
			...blueprint.modules[moduleUuid],
			caseType: "patient",
			caseListConfig: config,
		};
		const candidate = assertAdmittedPreviewDoc(
			editDoc(blueprint, (draft) => {
				draft.modules[moduleUuid] = mod;
			}),
		);
		const result = await readFilterPreview(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: config,
			limit: 1,
			order: previewCaseStoreOrder(mod, candidate, config, "en"),
		});
		expect(result).toMatchObject({ kind: "rows", totalCount: 2 });
		if (result.kind !== "rows") return;
		expect(result.rows.map((row) => row.case_id)).toEqual([BOB_CASE_ID]);
	});

	it("narrows to the predicate-matching subset and reports the matching totalCount", async () => {
		// Editing the filter must update BOTH the row sample and
		// the totalCount, identically — applying a predicate
		// affects both surfaces or neither.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 25 },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB_CASE_ID,
				case_type: "patient",
				case_name: "Bob",
				status: "open",
				properties: { age: 40 },
			},
		});

		// `age > 30` — only Bob matches.
		const result = await readFilterPreview(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: makeCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
				filter: gt(prop("patient", "age"), literal(30)),
			}),
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]?.case_id).toBe(BOB_CASE_ID);
		expect(result.totalCount).toBe(1);
	});

	it("counts a nested filter whose Combined text value still has one blank part", async () => {
		// Acceptance coverage for the full Results authoring path: the row
		// sample and match count both compile this same predicate immediately
		// after a user chooses Combined text, before they fill its first part.
		// PostgreSQL's variadic concat cannot infer the type of a lone prepared
		// parameter unless the SQL compiler supplies the AST's text coercion.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});

		const result = await readFilterPreview(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: makeCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
				filter: and(
					eq(prop("patient", "case_name"), literal("")),
					or(
						eq(prop("patient", "case_name"), literal("")),
						eq(prop("patient", "case_name"), literal("")),
						not(eq(prop("patient", "case_name"), concat(term(literal(""))))),
					),
				),
			}),
		});

		expect(result).toEqual({ kind: "rows", rows: [], totalCount: 0 });
	});

	it("treats an unset typed date in a live filter as no matches, not a database error", async () => {
		// The predicate editor commits `dateLiteral("")` while its optional
		// native date control is empty. Both the sample query and count query
		// execute immediately, so this acceptance test pins the whole live-
		// preview boundary against PostgreSQL's `invalid input syntax for type
		// date: ""` failure rather than only checking the cold SQL string.
		const store = makeStore(PROJECT_A, OWNER_A);
		const datePatient: CaseType = {
			...PATIENT_CASE_TYPE,
			properties: [
				...PATIENT_CASE_TYPE.properties,
				{ name: "dob", label: proseText("Date of birth"), data_type: "date" },
			],
		};
		const blueprint = buildBlueprint([datePatient]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30, dob: "2000-06-15" },
			},
		});

		const result = await readFilterPreview(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: makeCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
				filter: eq(prop("patient", "dob"), dateLiteral("")),
			}),
		});
		expect(result).toEqual({ kind: "rows", rows: [], totalCount: 0 });
	});

	it("applies assigned-case exclusions to both the sample and total count", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});

		const result = await readFilterPreview(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: makeCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
			}),
			excludedOwnerIds: [OWNER_A],
		});

		expect(result).toEqual({ kind: "rows", rows: [], totalCount: 0 });
	});

	it("populates calculated columns inline when the filter passes", async () => {
		// Pins the cross-feature shape: filter narrowing AND
		// calculated-column projection compose. The structural query
		// returns the same calculated row shape as the running Preview,
		// so the two compiler paths cannot drift.
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});

		const result = await readFilterPreview(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: makeCaseListConfig({
				columns: [
					plainColumn(NAME_COLUMN_UUID, "case_name", "Name"),
					calculatedColumn(
						NOTE_CALC_COLUMN_UUID,
						"Note",
						term(literal("hello")),
					),
				],
				filter: eq(prop("patient", "case_name"), literal("Alice")),
			}),
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows[0]?.calculated[NOTE_CALC_COLUMN_UUID]).toBe("hello");
		expect(result.totalCount).toBe(1);
	});

	it("threads session bindings through both filter-preview reads", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		const result = await readFilterPreview(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			bindings: {
				sessionContext: new Map([["userid", OWNER_A]]),
			},
			caseListConfig: makeCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
				filter: eq(prop("patient", "owner_id"), sessionContext("userid")),
			}),
		});

		expect(result).toMatchObject({ kind: "rows", totalCount: 1 });
	});
});

describe("a Details tab that lists records", () => {
	it("pages and calculates the selected case's open children through its exact parent index", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const otherWorker = makeStore(PROJECT_A, OWNER_A, OWNER_B);
		const memberType: CaseType = {
			name: "member",
			parent_type: "patient",
			properties: [
				{ name: "rank", label: proseText("Rank") },
				{ name: "show", label: proseText("Show") },
			],
		};
		const doc = buildBlueprint([PATIENT_CASE_TYPE, memberType]);
		await seedSchema(store, doc, "patient");
		await seedSchema(store, doc, "member");
		for (const [id, owner] of [
			["selected-household", store],
			["other-household", otherWorker],
		] as const) {
			await owner.insert({
				appId: APP_ID,
				row: {
					case_id: id,
					case_type: "patient",
					case_name: id,
					status: "open",
					properties: {},
				},
			});
		}
		for (const child of [
			{ id: "later", parent: "selected-household", rank: "zulu" },
			{ id: "earlier", parent: "selected-household", rank: "alpha" },
			{ id: "blank", parent: "selected-household", rank: "" },
			{ id: "filtered", parent: "selected-household", rank: "a", show: "no" },
			{
				id: "closed",
				parent: "selected-household",
				rank: "b",
				status: "closed",
			},
			{
				id: "other-link",
				parent: "selected-household",
				rank: "c",
				index: "visited_at",
			},
			{
				id: "other-parent",
				parent: "other-household",
				rank: "d",
				owner: otherWorker,
			},
		]) {
			await (child.owner ?? store).insert({
				appId: APP_ID,
				parentIdentifier: child.index,
				row: {
					case_id: child.id,
					case_type: "member",
					case_name: child.id,
					status: child.status ?? "open",
					parent_case_id: child.parent,
					properties: { rank: child.rank, show: child.show ?? "yes" },
				},
			});
		}
		const calculation = testUuid("detail-case-row-rank");
		const read = (caseId: string, offset = 0, omitBlank = true) =>
			store.readDetailCaseRows({
				selected: {
					appId: APP_ID,
					caseType: "patient",
					reading: CASEDB_READING,
					caseTypeSchemas: buildCaseTypeMap(doc),
					restoreScope: { ownerIds: [OWNER_A] },
				},
				caseId,
				caseType: "member",
				source: {
					kind: "children",
					caseType: "member",
					condition: eq(prop("member", "show"), literal("yes")),
				},
				calculated: [
					{ uuid: calculation, expression: term(prop("member", "rank")) },
				],
				related: [],
				...(omitBlank && {
					visibleWhenAny: [
						{ uuid: calculation, expression: term(prop("member", "rank")) },
					],
				}),
				sort: [
					{
						kind: "expression",
						expression: term(prop("member", "rank")),
						comparator: "text",
						direction: "asc",
						blanks: "last",
					},
				],
				offset,
				limit: 1,
			});
		expect(await read("selected-household")).toMatchObject([
			{ case_id: "earlier", calculated: { [calculation]: "alpha" } },
		]);
		expect(await read("selected-household", 1)).toMatchObject([
			{ case_id: "later", calculated: { [calculation]: "zulu" } },
		]);
		expect(await read("selected-household", 2)).toEqual([]);
		expect(await read("selected-household", 2, false)).toMatchObject([
			{ case_id: "blank", calculated: { [calculation]: "" } },
		]);
		expect(await read("other-household")).toEqual([]);
	});

	it("filters the worker’s lookup rows against the selected case and keeps their restore order", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const { doc, table, rows } = lookupAppFixture(true);
		const [, label, province] = table.columns;
		await seedSchema(store, doc, "patient");
		for (const [caseId, region, owner] of [
			["first-case", "p1", store],
			["second-case", "p2", store],
			["other-worker-case", "p1", makeStore(PROJECT_A, OWNER_A, OWNER_B)],
		] as const) {
			await owner.insert({
				appId: APP_ID,
				row: {
					case_id: caseId,
					case_type: "patient",
					case_name: caseId,
					status: "open",
					properties: { region },
				},
			});
		}
		const title = testUuid("fixture-detail-title");
		const read = (
			caseId: string,
			workerRows = rows,
			offset = 0,
			projectId = PROJECT_A,
		) =>
			store.readDetailFixtureRows({
				selected: {
					appId: APP_ID,
					caseType: "patient",
					reading: CASEDB_READING,
					caseTypeSchemas: buildCaseTypeMap(doc),
					restoreScope: { ownerIds: [OWNER_A] },
					lookupTableSchemas: workerLookupSchemas(projectId, {
						definitions: [table],
						rowsByTable: new Map([[table.id, workerRows]]),
					}),
				},
				caseId,
				source: {
					kind: "table-rows",
					tableId: table.id,
					where: [
						eq(tableColumn(table.id, province.id), prop("patient", "region")),
					],
				},
				calculated: [
					{ uuid: title, expression: term(tableColumn(table.id, label.id)) },
				],
				sort: [],
				offset,
				limit: 1,
			});
		expect(await read("first-case")).toMatchObject([
			{ calculated: { [title]: "Eastland" } },
		]);
		expect(await read("first-case", rows, 1)).toMatchObject([
			{ calculated: { [title]: "Northland" } },
		]);
		expect(await read("second-case", [rows[0], rows[2]])).toEqual([]);
		expect(await read("second-case")).toMatchObject([
			{ calculated: { [title]: "Southland" } },
		]);
		expect(await read("other-worker-case")).toEqual([]);
		await expect(read("first-case", rows, 0, PROJECT_B)).rejects.toThrow(
			"lookup data belongs to another Project",
		);
	});

	it.each([
		"direct",
		"Date in if",
		"Date first in coalesce",
		"Date last in coalesce",
		"nested mixed coalesce",
		"nested text coalesce",
		"middle coalesce",
		"index-of on an empty sequence",
		"join on an empty sequence",
		"later page",
	] as const)(
		"reaches a submitted inline Search answer only on the selected patient's matching visit (%s)",
		async (variant) => {
			const query = testUuid("patient-query");
			const status = testUuid("visit-status");
			const visitName = testUuid("visit-name");
			const tabId = testUuid("patient-visits");
			const laterPage = variant === "later page";
			const datePrompt =
				variant === "Date in if" ||
				variant === "Date first in coalesce" ||
				variant === "Date last in coalesce";
			const field = datePrompt
				? ({
						name: "visit_day",
						label: "Visit day",
						data_type: "date",
					} as const)
				: ({ name: "district", label: "District", data_type: "text" } as const);
			const submitted = datePrompt ? "2024-02-29" : "West";
			const matches = eq(prop("visit", "case_name"), literal("Ada"));
			const answer = term(input(query));
			const plain = variant === "direct" || laterPage;
			const first = term(literal("ok"));
			const suffix = term(literal("!"));
			const empty = term(literal(""));
			const onMatch = (): Expression => {
				switch (variant) {
					case "Date in if":
						return answer;
					case "Date first in coalesce":
						return coalesce(answer, today());
					case "Date last in coalesce":
						return coalesce(today(), answer);
					case "index-of on an empty sequence":
						return concat(
							first,
							{ kind: "call", fn: "index-of", args: [empty, answer] },
							suffix,
						);
					case "join on an empty sequence":
						return concat(
							first,
							{
								kind: "call",
								fn: "join",
								args: [
									answer,
									{ kind: "call", fn: "distinct-values", args: [empty] },
								],
							},
							suffix,
						);
					default:
						return plain ? answer : concat(coalesce(first, answer), suffix);
				}
			};
			const expression =
				variant === "middle coalesce"
					? concat(
							coalesce(
								first,
								ifExpr(matches, answer, term(literal("unused"))),
								term(literal("last")),
							),
							suffix,
						)
					: ifExpr(
							matches,
							onMatch(),
							datePrompt
								? today()
								: term(
										literal(variant === "nested text coalesce" ? "other" : 2),
									),
						);
			const doc = assertAdmittedPreviewDoc(
				buildDoc({
					appId: APP_ID,
					caseTypes: [
						{ name: "patient", properties: [field] },
						VISIT_CASE_TYPE,
					],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							caseSearchConfig: { formsReadSearch: true },
							caseListConfig: {
								columns: [
									plainColumn(NAME_COLUMN_UUID, "case_name", "Name"),
									...(laterPage
										? [
												plainColumn(visitName, "case_name", "Visit", {
													notOnList: true,
													visibleInList: false,
												}),
											]
										: []),
									{
										...calculatedColumn(status, "Status", expression),
										rowField: true,
										notOnList: true,
										visibleInList: false,
									},
								],
								searchInputs: [
									simpleSearchInputDef(
										query,
										datePrompt ? "visit_day" : "query",
										field.label,
										field.data_type,
										field.name,
										{ mode: datePrompt ? exactMode() : startsWithMode() },
									),
								],
								detailTabs: [
									{
										uuid: testUuid("patient-info"),
										title: "Patient",
										startColumnUuid: NAME_COLUMN_UUID,
									},
									{
										uuid: tabId,
										title: "Visits",
										startColumnUuid: laterPage ? visitName : status,
										rowSource: { kind: "children", caseType: "visit" },
									},
								],
							},
							forms: [
								{
									name: "Add visit",
									type: "followup",
									fields: [
										f({
											id: "visit_name",
											kind: "text",
											caseWrite: { caseType: "visit", property: "case_name" },
										}),
									],
								},
							],
						},
						{
							name: "Visits",
							caseType: "visit",
							caseListMenuItem: {},
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [],
						},
					],
				}),
			);
			const menu = doc.modules[doc.moduleOrder[0]];
			const store = makeStore(PROJECT_A, OWNER_A);
			await seedSchema(store, doc, "patient");
			await seedSchema(store, doc, "visit");
			// The parent's name and the matching child's name choose opposite arms.
			// The first page reads one extra row, so Ada must come third.
			const cases = [
				["p1", "Ada"],
				["p2", "Bob"],
				["v1", "Bob", "p1"],
				["v2", "Ada", "p2"],
				...(laterPage
					? [
							["v3", "Aaron", "p2"],
							["v4", "Abel", "p2"],
						]
					: []),
			];
			for (const [case_id, case_name, parent] of cases) {
				await store.insert({
					appId: APP_ID,
					row: {
						case_id,
						case_name,
						status: "open",
						...(parent
							? { case_type: "visit", parent_case_id: parent, properties: {} }
							: {
									case_type: "patient",
									properties: { [field.name]: submitted },
								}),
					},
				});
			}
			const snapshot = {
				restoreScope: { ownerIds: [OWNER_A] },
				...(await store.readCaseDatabasePatch({
					appId: APP_ID,
					caseIds: cases.map(([id]) => id),
				})),
			};
			async function visits(
				caseId: string,
				platform: "android" | "web-apps",
				offset = 0,
				value = submitted,
			) {
				const selected = {
					appId: APP_ID,
					caseType: "patient",
					reading: SEARCH_READING,
					caseTypeSchemas: buildCaseTypeMap(doc),
					bindings: { searchInputs: new Map([[query, value]]) },
				};
				const opening = await readCaseData(store, {
					...selected,
					caseId,
					ancestorDepth: 0,
					caseListConfig: menu.caseListConfig,
					detailResultSnapshot: snapshot,
				});
				if (opening.kind !== "row")
					throw new Error("Missing selected patient.");
				expect(opening.row.calculated).not.toHaveProperty(status);
				return readDetailRecordsPage(store, {
					doc,
					module: menu,
					language: "eng",
					platform,
					selected,
					resultSnapshot: snapshot,
					row: opening.row,
					tabId,
					offset,
					limit: laterPage ? 1 : 40,
				});
			}
			if (datePrompt) {
				// The viewer's day is UTC here. pg returns a date at local
				// midnight. Allow the run to cross UTC midnight.
				const viewerDay = () => {
					const instant = new Date();
					return new Date(
						instant.getUTCFullYear(),
						instant.getUTCMonth(),
						instant.getUTCDate(),
					);
				};
				const before = viewerDay();
				const checkDay = async (
					patient: "p1" | "p2",
					platform: "android" | "web-apps",
					expected: "today" | Date | null,
					value = submitted,
				) => {
					const page = await visits(patient, platform, 0, value);
					if (page?.kind !== "cases") throw new Error("Missing visit rows.");
					expect(page.rows.map((row) => row.case_id)).toEqual([
						patient === "p1" ? "v1" : "v2",
					]);
					const day = page.rows[0].calculated[status];
					if (expected === "today")
						expect([before, viewerDay()]).toContainEqual(day);
					else expect(day).toEqual(expected);
				};
				await checkDay("p1", "android", "today");
				await checkDay("p1", "web-apps", "today");
				await checkDay(
					"p2",
					"web-apps",
					variant === "Date last in coalesce" ? "today" : new Date(2024, 1, 29),
				);
				await checkDay(
					"p2",
					"web-apps",
					variant === "Date in if" ? null : "today",
					"",
				);
			} else {
				await expect(visits("p1", "android")).resolves.toMatchObject({
					kind: "cases",
					rows: [
						{
							case_id: "v1",
							calculated: {
								[status]:
									variant === "middle coalesce"
										? "ok!"
										: variant === "nested text coalesce"
											? "other"
											: "2",
							},
						},
					],
				});
				if (laterPage) {
					await expect(visits("p2", "web-apps")).resolves.toMatchObject({
						kind: "cases",
						hasMore: true,
						rows: [
							{
								case_id: "v3",
								case_name: "Aaron",
								calculated: { [status]: "2" },
							},
						],
					});
				}
				await expect(
					visits("p2", "web-apps", laterPage ? 2 : 0),
				).resolves.toMatchObject({
					kind: "cases",
					rows: [
						{ case_id: "v2", calculated: { [status]: plain ? "West" : "ok!" } },
					],
				});
			}
			await expect(
				visits("p2", "android").catch((error: unknown) => {
					throw serverPreviewDataRefusalOf(error) ?? error;
				}),
			).rejects.toMatchObject({
				reason: { kind: "search-answers-not-loaded" },
			});
		},
	);

	it("uses the sealed Results records and indices while a tab over casedb uses the restore", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const otherWorker = makeStore(PROJECT_A, OWNER_A, OWNER_B);
		const doc = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, doc, "patient");
		const ids = await Promise.all(
			(
				[
					["remote-selected", "Original search value", otherWorker],
					["remote-neighbor", "Second search value", otherWorker],
					["local-only", "Local restore value", store],
				] as const
			).map(([id, name, owner]) =>
				owner.insert({
					appId: APP_ID,
					row: {
						case_id: id,
						case_type: "patient",
						case_name: name,
						status: "open",
						properties: {},
					},
				}),
			),
		);
		const [selected, neighbor, local] = ids.map(({ caseId }) => caseId);
		const patch = await store.readCaseDatabasePatch({
			appId: APP_ID,
			caseIds: [selected, neighbor],
		});
		await sql`update cases set case_name = 'Updated since that search' where case_id in ('remote-selected', 'remote-neighbor')`.execute(
			dbHandle.db,
		);
		const snapshot = {
			restoreScope: { ownerIds: [OWNER_A] },
			...patch,
			rows: [selected, neighbor].map((id) => {
				const row = patch.rows.find(({ case_id }) => case_id === id);
				if (!row) throw new Error(`The Search fixture is missing ${id}.`);
				return row;
			}),
		};
		const base = {
			selected: {
				appId: APP_ID,
				caseType: "patient",
				reading: SEARCH_READING,
				caseTypeSchemas: buildCaseTypeMap(doc),
			},
			resultSnapshot: snapshot,
			caseId: selected,
			caseType: "patient",
			offset: 0,
			limit: 40,
			calculated: [],
			related: [],
			sort: [],
		};
		const localCount = testUuid("sealed-detail-restore-count");
		const countWorkerCases = count({
			kind: "cases",
			source: "casedb",
			where: [eq({ kind: "case-row-type" }, literal("patient"))],
		});
		const opened = await store.query({
			...base.selected,
			detailResultSnapshot: snapshot,
			caseIds: [selected],
			calculated: [{ uuid: localCount, expression: countWorkerCases }],
		});
		expect(opened).toMatchObject([
			{
				case_id: selected,
				case_name: "Original search value",
				heldOnDevice: false,
				calculated: { [localCount]: "1" },
			},
		]);
		const search = await store.readDetailCaseRows({
			...base,
			calculated: [{ uuid: localCount, expression: countWorkerCases }],
			source: {
				kind: "cases",
				source: "search-results",
				where: [eq({ kind: "case-row-type" }, literal("patient"))],
			},
		});
		expect(search.map(({ case_name }) => case_name)).toEqual([
			"Original search value",
			"Second search value",
		]);
		expect(search.map(({ calculated }) => calculated[localCount])).toEqual([
			"1",
			"1",
		]);
		const device = await store.readCaseDatabasePatch({
			appId: APP_ID,
			caseIds: [local],
		});
		const restored = await store.readDetailCaseRows({
			...base,
			selected: {
				...base.selected,
				bindings: { viewerTimeZone: "America/Los_Angeles" },
				deviceCasePatch: {
					...device,
					rows: device.rows.map((row) => ({
						...row,
						case_name: "Local before syncing",
						opened_on: new Date("2026-01-02T01:00:00Z"),
						deviceLocalOpenedOn: true,
					})),
				},
			},
			source: {
				kind: "cases",
				source: "casedb",
				where: [
					eq({ kind: "case-row-type" }, literal("patient")),
					eq(prop("patient", "date_opened"), dateLiteral("2026-01-01")),
				],
			},
		});
		expect(restored).toMatchObject([
			{ case_id: local, case_name: "Local before syncing" },
		]);
		expect(
			await store.readDetailCaseRows({
				...base,
				caseId: local,
				source: { kind: "cases", source: "search-results", where: [] },
			}),
		).toEqual([]);
	});

	it("renders only the places carried by the worker with stored coordinates and lineage", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const doc = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, doc, "patient");
		const { caseId } = await store.insert({
			appId: APP_ID,
			row: {
				case_type: "patient",
				case_name: "North",
				status: "open",
				properties: {},
			},
		});
		const region = testUuid("details-place-region");
		const clinic = testUuid("details-place-clinic");
		const label = testUuid("details-place-title");
		const coordinates = testUuid("details-place-coordinates");
		const ancestor = testUuid("details-place-ancestor");
		const identifier = { kind: "location-field", field: "name" } as const;
		const read = (rootOnly = false) =>
			store.readDetailFixtureRows({
				selected: {
					appId: APP_ID,
					caseType: "patient",
					reading: CASEDB_READING,
					caseTypeSchemas: buildCaseTypeMap(doc),
					restoreScope: { ownerIds: [OWNER_A] },
				},
				caseId,
				source: {
					kind: "places",
					expression: {
						kind: "locations",
						...(rootOnly && { rootOnly: true }),
						where: [],
					},
					levels: {
						[region]: {
							uuid: region,
							name: "Region",
							code: "region",
							caseFlow: { workers: "none", ownsCases: false },
							addressBook: { reach: "own-branch" },
						},
						[clinic]: {
							uuid: clinic,
							name: "Clinic",
							code: "clinic",
							parentLevelUuid: region,
							caseFlow: { workers: "none", ownsCases: false },
							addressBook: { reach: "own-branch" },
						},
					},
					rows: [
						{
							id: "n",
							levelUuid: region,
							name: "North",
							siteCode: "z-north",
							externalId: null,
							latitude: null,
							longitude: null,
							values: {},
							lineage: {},
						},
						{
							id: "clinic-a",
							levelUuid: clinic,
							name: "Clinic A",
							siteCode: "clinic-a",
							externalId: null,
							latitude: "-10.25",
							longitude: null,
							values: {},
							lineage: { [region]: "n" },
						},
					],
					properties: [],
				},
				calculated: [
					{ uuid: label, expression: term(identifier) },
					{
						uuid: coordinates,
						expression: term({ kind: "location-field", field: "latitude" }),
					},
					{
						uuid: ancestor,
						expression: term({
							kind: "location-field",
							field: { level: region },
						}),
					},
				],
				sort: [],
				offset: 0,
				limit: 5,
			});
		expect((await read()).map(({ calculated }) => calculated)).toEqual([
			{ [label]: "Clinic A", [coordinates]: "-10.2500000000", [ancestor]: "n" },
			{ [label]: "North", [coordinates]: "", [ancestor]: "n" },
		]);
		expect((await read(true)).map(({ calculated }) => calculated)).toEqual([
			{ [label]: null, [coordinates]: null, [ancestor]: null },
		]);
	});

	// A field made for a table tab gets its row context on the separate
	// records read. Opening the enclosing case or list must not evaluate it.
	it("reads the list and the case without the fields of its rows", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		const table = "018f0000-0000-7000-8000-0000000000c1" as never;
		const rowField = testUuid("50000000-0000-0000-0000-0000000000c2");
		const config = resolveCaseListConfig({
			columns: [
				plainColumn(NAME_COLUMN_UUID, "case_name", "Name"),
				{
					kind: "calculated",
					uuid: rowField,
					header: "Clinic",
					expression: term({
						kind: "table-column",
						tableId: table,
						columnId: "018f0000-0000-7000-8000-0000000000c3" as never,
					}),
					rowField: true,
					visibleInList: false,
					notOnList: true,
				},
			],
			searchInputs: [],
			detailTabs: [
				{
					uuid: testUuid("50000000-0000-0000-0000-0000000000c4"),
					title: "Case",
					startColumnUuid: NAME_COLUMN_UUID,
				},
				{
					uuid: testUuid("50000000-0000-0000-0000-0000000000c5"),
					title: "Clinics",
					startColumnUuid: rowField,
					rowSource: {
						kind: "records",
						rows: { kind: "table-rows", tableId: table, where: [] },
					},
				},
			],
		});
		const list = await readCases(store, {
			tileGrouping: "grouped",
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			caseListConfig: config,
		});
		expect(list.kind).toBe("rows");
		const detail = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: ALICE_CASE_ID,
			ancestorDepth: 5,
			caseListConfig: config,
		});
		expect(detail.kind).toBe("row");
		if (detail.kind !== "row") return;
		expect(detail.row.calculated[rowField]).toBeUndefined();
	});
});

// A tab whose display condition orders now() against a moment, as a tab
// brought in from CommCare HQ holds it
// (`reader/caseList/__tests__/momentComparison.retained.test.ts`). Nova's
// publish prints the comparison of moments, which Core runs for the chosen
// case to decide which tabs Details shows (`Detail.getDisplayableChildDetails`
// through `EntityScreen.getLongDetailList`); the walk
// `proof/formplayer/test_case_list_moments.py` opens Details in Web Apps.
describe("a Details tab shown while now() is after a moment", () => {
	it("shows the tab whose moment has passed and hides the one still to come", async () => {
		const store = makeStore(PROJECT_A, OWNER_A);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		await seedSchema(store, blueprint, "patient");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ALICE_CASE_ID,
				case_type: "patient",
				case_name: "Alice",
				status: "open",
				properties: { age: 30 },
			},
		});
		const nowPassed = (moment: string) =>
			gt(now(), term(qualifiedLiteral(moment, "datetime")));
		const passed = testUuid("50000000-0000-0000-0000-0000000000d1");
		const coming = testUuid("50000000-0000-0000-0000-0000000000d2");
		const always = testUuid("50000000-0000-0000-0000-0000000000d3");
		// Each tab starts at a column of its own, as tabs partition Details.
		const ageSince = testUuid("50000000-0000-0000-0000-0000000000d4");
		const ageFrom = testUuid("50000000-0000-0000-0000-0000000000d5");
		const config = resolveCaseListConfig({
			columns: [
				plainColumn(NAME_COLUMN_UUID, "case_name", "Name"),
				plainColumn(ageSince, "age", "Age"),
				plainColumn(ageFrom, "age", "Age later"),
			],
			searchInputs: [],
			detailTabs: [
				{ uuid: always, title: "Case", startColumnUuid: NAME_COLUMN_UUID },
				{
					uuid: passed,
					title: "Since 2020",
					startColumnUuid: ageSince,
					displayCondition: nowPassed("2020-01-01T00:00:00.000Z"),
				},
				{
					uuid: coming,
					title: "From 2999",
					startColumnUuid: ageFrom,
					displayCondition: nowPassed("2999-01-01T00:00:00.000Z"),
				},
			],
		});
		const detail = await readCaseData(store, {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseId: ALICE_CASE_ID,
			ancestorDepth: 5,
			caseListConfig: config,
		});
		expect(detail.kind).toBe("row");
		if (detail.kind !== "row") return;
		expect(detail.row.calculated[passed]).toBe(true);
		expect(detail.row.calculated[coming]).toBe(false);
		expect(
			availableDetailTabs(config, config.columns, detail.row.calculated)?.map(
				({ tab }) => tab.uuid,
			),
		).toEqual([always, passed]);
	});
});
