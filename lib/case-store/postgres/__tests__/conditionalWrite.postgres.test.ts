import { randomUUID } from "node:crypto";
import {
	type Kysely,
	type KyselyPlugin,
	PostgresQueryCompiler,
	sql,
} from "kysely";
import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { withAppTestNamespace } from "@/lib/case-store/appTestNamespace";
import type { AppDatabase } from "@/lib/db/pg";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { BlueprintDoc, CaseType } from "@/lib/domain";
import {
	arith,
	concat,
	dateCoerce,
	datetimeCoerce,
	eq,
	formField,
	gt,
	ifExpr,
	isBlank,
	literal,
	matchAll,
	neq,
	tableLookup,
	term,
} from "@/lib/domain/expression";
import { SEARCH_READING } from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import { applyLookupAuthoringBatchInTransaction } from "@/lib/lookup/authoringBatch";
import { readLookupDefinitionsInTransaction } from "@/lib/lookup/definitionSnapshot";
import type { LookupFixtureRow } from "@/lib/lookup/types";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import { assertAdmittedPreviewDoc } from "@/lib/preview/__tests__/fixtures/admittedDoc";
import { seedAppTest } from "@/lib/preview/app-tests/seed";
import { webAppsDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { engineFor } from "@/lib/preview/engine/__tests__/fixtures/submissionProgram";
import { validateCaptureSubmissionProjection } from "@/lib/preview/engine/captureSubmissionValidation";
import {
	buildCaseOperationProgramFromDoc,
	buildCaseOperationProgramWithRuntime,
} from "@/lib/preview/engine/caseDataBindingHelpers";
import { EngineController } from "@/lib/preview/engine/engineController";
import { createInProcessXPathWorkerFactory } from "@/lib/preview/xpath/inProcessWorkerClient";
import { XPathRuntime } from "@/lib/preview/xpath/workerClient";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import { workerLookupSchemas } from "../../sql/compileLookup";
import type { Database } from "../../sql/database";
import { buildCaseTypeMap, type CaseRow } from "../../store";
import type { CaseOperationProgram } from "../../submission";
import { PostgresCaseStore } from "../store";

const APP_ID = "conditional-write-app";
const PROJECT_ID = "conditional-write-project";
const ACTOR = "worker-1";
const WRITER = { projectId: PROJECT_ID, actorId: ACTOR } as const;
const FORM_UUID = testUuid("conditional-write-form");
const OP_UUID = testUuid("conditional-write-create");
const FLAG_FIELD = testUuid("conditional-write-flag");
const VOLUME_FIELD = testUuid("conditional-write-volume");
const DURATION_FIELD = testUuid("conditional-write-duration");
const INSPECTION: CaseType = {
	name: "inspection",
	properties: [
		{ name: "flow", label: proseText("Flow"), data_type: "decimal" },
		{ name: "note", label: proseText("Note"), data_type: "text" },
		{ name: "tags", label: proseText("Tags"), data_type: "multi_select" },
	],
};
const SCHEMAS = buildCaseTypeMap(buildSimpleBlueprint([INSPECTION], APP_ID));

const fixture = setupPerTestDatabase({
	schema: "migrated",
	poolMax: 3,
	databaseNamePrefix: "conditional_write_",
	prepareTemplate: async (db) => {
		await sql`
			INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
			VALUES (${APP_ID}, ${ACTOR}, ${PROJECT_ID}, 'Inspection', 'inspection')
		`.execute(db);
		/* Every lookup writer reads its member's role on its own transaction,
		 * so the lookup data below is written by a member of the Project. */
		await sql`
			CREATE TABLE auth_member (
				id text PRIMARY KEY,
				"userId" text NOT NULL,
				"organizationId" text NOT NULL,
				role text NOT NULL,
				UNIQUE ("organizationId", "userId")
			)
		`.execute(db);
		await sql`
			INSERT INTO auth_member (id, "userId", "organizationId", role)
			VALUES ('conditional-write-member', ${ACTOR}, ${PROJECT_ID}, 'owner')
		`.execute(db);
		await makeStore(db as Kysely<Database>).applySchemaChange({
			appId: APP_ID,
			caseType: INSPECTION.name,
			caseTypeSchemas: SCHEMAS,
		});
	},
});

function makeStore(db: Kysely<Database> = fixture.db as Kysely<Database>) {
	return new PostgresCaseStore({
		projectId: PROJECT_ID,
		actorUserId: ACTOR,
		ownerId: ACTOR,
		db,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

function program(
	flag: string,
	volume: string,
	duration: string,
): CaseOperationProgram {
	return {
		formUuid: FORM_UUID,
		caseTypeSchemas: SCHEMAS,
		formFieldTypes: new Map([
			[FLAG_FIELD, "single_select"],
			[VOLUME_FIELD, "decimal"],
			[DURATION_FIELD, "decimal"],
		]),
		scopes: [
			{
				iterations: [
					{
						formFields: new Map([
							[FLAG_FIELD, flag],
							[VOLUME_FIELD, volume],
							[DURATION_FIELD, duration],
						]),
					},
				],
			},
		],
		operations: [
			{
				guardConditions: [],
				expressionSnapshotTypes: { links: new Map() },
				operation: {
					uuid: OP_UUID,
					id: "create_inspection",
					action: "create",
					caseType: INSPECTION.name,
					target: { kind: "new" },
					name: term(literal("Inspection")),
					writes: [
						{ property: "note", value: term(literal("retained")) },
						{
							property: "flow",
							condition: eq(formField(FLAG_FIELD), literal("yes")),
							value: arith(
								"div",
								arith("*", term(literal(60)), term(formField(VOLUME_FIELD))),
								term(formField(DURATION_FIELD)),
							),
						},
					],
				},
			},
		],
	};
}

function submit(
	store: PostgresCaseStore,
	operations: CaseOperationProgram,
	entryKey = "conditional-write-entry",
) {
	return store.applySubmission({
		appId: APP_ID,
		ordinary: { kind: "none" },
		operations,
		submissionReceipt: {
			entryKey,
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: "conditional-write-request",
		},
	});
}

describe("conditional numeric writes", () => {
	it("bounds captured lookup binds in successful and failing submission batches", async () => {
		const appDb = fixture.db as Kysely<AppDatabase>;
		const { tables } = await appDb.transaction().execute(async (tx) =>
			applyLookupAuthoringBatchInTransaction(
				tx,
				await authorizeLookupWriteInTransaction(tx, WRITER, "delete"),
				{
					createTables: [
						{
							key: "notes",
							name: "Notes",
							tag: "notes",
							columns: [],
							attributes: [{ wireName: "note", label: "Note" }],
							rows: ["Live first", "Live second"].map((note, index) => ({
								key: `row_${index}`,
								cells: [],
								content: { attributes: { note } },
							})),
						},
						{
							key: "empty",
							name: "Empty",
							tag: "empty",
							columns: [
								{
									key: "text",
									label: "Text",
									wireName: "text",
									dataType: "text",
								},
							],
							rows: [],
						},
					],
				},
			),
		);
		const [notes, empty] = tables;
		const [first, second] = notes.rowIds;
		const [column] = empty.columnIds;
		const { definitions } = await appDb
			.transaction()
			.execute((tx) =>
				readLookupDefinitionsInTransaction(tx, PROJECT_ID, [
					notes.tableId,
					empty.tableId,
				]),
			);
		const attribute = definitions.find((table) => table.id === notes.tableId)
			?.attributes?.[0];
		if (!attribute)
			throw new Error("The fixture did not retain its note attribute.");
		const capturedText = " Note ";
		const rows: LookupFixtureRow[] = [
			{
				id: second.id,
				values: {},
				attributes: { [attribute.id]: capturedText },
			},
			{
				id: first.id,
				values: {},
				attributes: { [attribute.id]: "Later in restore" },
			},
		];
		const rowsByTable = new Map([
			[notes.tableId, rows],
			[empty.tableId, []],
		]);
		const original = program("yes", "1", "1");
		const [create] = original.operations;
		const note = tableLookup(
			notes.tableId,
			{ attributeId: attribute.id },
			matchAll(),
		);
		const emptyCell = tableLookup(empty.tableId, column.id, matchAll());
		const reads = 24;
		const capturedProgram: CaseOperationProgram = {
			...original,
			openingReads: {
				cases: { rows: [], indices: [] },
				currentOwnerIds: [ACTOR],
			},
			lookupTableSchemas: workerLookupSchemas(PROJECT_ID, {
				definitions,
				rowsByTable,
			}),
			operations: [
				{
					...create,
					operation: {
						...create.operation,
						writes: [
							{
								property: "note",
								value: ifExpr(
									isBlank(emptyCell),
									concat(
										note,
										...Array.from({ length: reads - 1 }, () => note),
									),
									term(
										literal("A table without a matching row must read blank"),
									),
								),
							},
						],
					},
				},
			],
		};
		const compiler = new PostgresQueryCompiler();
		const observed: Array<{
			sql: string;
			richBinds: number;
			emptyBinds: number;
		}> = [];
		const watchBindings: KyselyPlugin = {
			transformQuery(args) {
				const query = compiler.compileQuery(args.node, args.queryId);
				const richBinds = query.parameters.filter(
					(value) => typeof value === "string" && value.includes(capturedText),
				).length;
				if (query.sql.includes("opening_case"))
					observed.push({
						sql: query.sql,
						richBinds,
						emptyBinds: query.parameters.filter((value) => value === "[]")
							.length,
					});
				return args.node;
			},
			async transformResult(args) {
				return args.result;
			},
		};
		const store = makeStore(
			(fixture.db as Kysely<Database>).withPlugin(watchBindings),
		);
		await submit(store, capturedProgram);
		const lookupQueries = observed.filter(({ richBinds }) => richBinds > 0);
		expect(lookupQueries).toHaveLength(1);
		const [{ sql: generated, richBinds, emptyBinds }] = lookupQueries;
		expect({ richBinds, emptyBinds }).toEqual({ richBinds: 1, emptyBinds: 3 });
		expect(generated.match(/AS MATERIALIZED/g)).toHaveLength(2);
		expect(
			generated.match(
				/jsonb_array_elements\([^)]*\) WITH ORDINALITY AS source/g,
			),
		).toHaveLength(2);
		expect(generated).not.toContain('"lookup_rows"');
		const saved = await (fixture.db as Kysely<Database>)
			.selectFrom("cases")
			.select("properties")
			.where("app_id", "=", APP_ID)
			.execute();
		expect(saved).toEqual([
			{ properties: { note: capturedText.repeat(reads) } },
		]);

		await expect(
			submit(
				store,
				{
					...capturedProgram,
					lookupTableSchemas: workerLookupSchemas(PROJECT_ID, {
						definitions,
						rowsByTable: new Map([[notes.tableId, rows]]),
					}),
				},
				"missing-captured-table",
			),
		).rejects.toThrow("This worker’s current lookup rows are unavailable.");
		expect(
			await (fixture.db as Kysely<Database>)
				.selectFrom("cases")
				.select("properties")
				.where("app_id", "=", APP_ID)
				.execute(),
		).toEqual(saved);
		const noteProperties = Array.from({ length: 32 }, (_, index) => ({
			name: `note_${index}`,
			label: proseText(`Note ${index + 1}`),
			data_type: "text" as const,
		}));
		const extendedInspection = {
			...INSPECTION,
			properties: [...INSPECTION.properties, ...noteProperties],
		};
		const caseTypeSchemas = buildCaseTypeMap(
			buildSimpleBlueprint([extendedInspection], APP_ID),
		);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: INSPECTION.name,
			caseTypeSchemas,
		});
		observed.length = 0;
		await expect(
			submit(
				store,
				{
					...capturedProgram,
					caseTypeSchemas,
					scopes: program("yes", "1", "invalid decimal").scopes,
					operations: [
						{
							...create,
							operation: {
								...create.operation,
								writes: [
									...noteProperties.map(({ name }, index) => ({
										property: name,
										value:
											index === 0
												? ifExpr(
														isBlank(emptyCell),
														note,
														term(literal("Unexpected row")),
													)
												: note,
									})),
									{
										property: "flow",
										value: arith(
											"div",
											term(literal(60)),
											term(formField(DURATION_FIELD)),
										),
									},
								],
							},
						},
					],
				},
				"late-failing-slot",
			),
		).rejects.toMatchObject({
			cause: { code: "22P02" },
			rejection: {
				kind: "expression",
				reason: "invalid-value",
				operationUuid: OP_UUID,
				slot: "property: flow",
				fieldUuids: [DURATION_FIELD],
			},
		});
		const failedBatch = observed.findIndex(({ sql }) =>
			sql.includes('as "e31"'),
		);
		expect(failedBatch).toBeGreaterThanOrEqual(0);
		const diagnostics = observed.slice(failedBatch);
		expect(diagnostics.length).toBeLessThanOrEqual(8);
		expect(
			diagnostics
				.map(({ richBinds }) => richBinds)
				.every((count) => count <= 1),
		).toBe(true);
		expect(
			diagnostics.filter(({ emptyBinds }) => emptyBinds === 3),
		).toHaveLength(2);
		expect(diagnostics.at(-1)).toMatchObject({ richBinds: 0, emptyBinds: 2 });
		expect(
			await (fixture.db as Kysely<Database>)
				.selectFrom("cases")
				.select("properties")
				.where("app_id", "=", APP_ID)
				.execute(),
		).toEqual(saved);
	});

	it("submits from captured lookup rows while a live writer holds the table lock", async () => {
		const appDb = fixture.db as Kysely<AppDatabase>;
		const seeded = await appDb.transaction().execute(async (tx) =>
			applyLookupAuthoringBatchInTransaction(
				tx,
				await authorizeLookupWriteInTransaction(tx, WRITER, "delete"),
				{
					createTables: [
						{
							key: "divisor",
							name: "Divisor",
							tag: "divisor",
							columns: [
								{
									key: "amount",
									wireName: "amount",
									label: "Amount",
									dataType: "decimal",
								},
							],
							rows: [
								{ key: "initial", cells: [{ columnKey: "amount", value: 2 }] },
							],
						},
					],
				},
			),
		);
		const table = seeded.tables[0];
		const columnId = table?.columnIds[0]?.id;
		const rowId = table?.rowIds[0]?.id;
		if (!table || !columnId || !rowId)
			throw new Error("Lookup seed is incomplete.");
		const testId = randomUUID();
		await sql`SELECT public.nova_create_app_test_namespace(${testId}::uuid)`.execute(
			appDb,
		);
		const testScope = {
			testId,
			appId: APP_ID,
			projectId: PROJECT_ID,
			actorUserId: ACTOR,
			blueprintSeq: 0,
		};
		await appDb.transaction().execute((tx) =>
			seedAppTest(
				tx,
				testScope,
				{
					purpose: "Use captured lookup data",
					blueprint: toPersistableDoc(
						buildSimpleBlueprint([INSPECTION], APP_ID),
					),
					user: { id: ACTOR, name: ACTOR, email: "worker@example.test" },
					projectSpace: null,
					lookup: {
						projectRevision: seeded.projectRevision,
						definitions: [
							{
								id: table.tableId,
								name: "Divisor",
								tag: "divisor",
								definitionRevision: seeded.projectRevision,
								columns: [
									{
										id: columnId,
										wireName: "amount",
										label: "Amount",
										dataType: "decimal",
									},
								],
							},
						],
						rows: [[table.tableId, [{ id: rowId, values: { [columnId]: 2 } }]]],
					},
					organizationRevision: "0",
					locations: [],
					testPlaceIds: [],
					testAssignmentPersonaIds: [],
				},
				{ purpose: "Use captured lookup data" },
			),
		);
		const divisor = tableLookup(table.tableId, columnId, matchAll());
		const original = program("yes", "1", "1");
		const create = original.operations[0];
		if (!create) throw new Error("Inspection program has no create operation.");
		const lookupProgram: CaseOperationProgram = {
			...original,
			lookupTableSchemas: new Map([
				[table.tableId, new Map([[columnId, "decimal"]])],
			]),
			operations: [
				{
					...create,
					operation: {
						...create.operation,
						writes: [
							{
								property: "flow",
								condition: gt(divisor, literal(0)),
								value: arith("div", term(literal(60)), divisor),
							},
						],
					},
				},
			],
		};
		let writerLocked = false;
		const releaseWriter = Promise.withResolvers<void>();
		const writer = Promise.allSettled([
			appDb.transaction().execute(async (tx) => {
				await tx
					.selectFrom("lookup_tables")
					.select("id")
					.where("project_id", "=", PROJECT_ID)
					.where("id", "=", table.tableId)
					.forUpdate()
					.execute();
				writerLocked = true;
				await releaseWriter.promise;
				await tx
					.updateTable("lookup_rows")
					.set({ values: JSON.stringify({ [columnId]: 0 }) })
					.where("project_id", "=", PROJECT_ID)
					.where("table_id", "=", table.tableId)
					.where("id", "=", rowId)
					.execute();
			}),
		]);
		let submitted = false;
		let submission: Promise<PromiseSettledResult<unknown>[]> | undefined;
		try {
			await vi.waitFor(() => expect(writerLocked).toBe(true));
			submission = Promise.allSettled([
				fixture.db.transaction().execute((tx) =>
					withAppTestNamespace(
						tx,
						{ ...testScope, ownerId: ACTOR },
						async (store, isolated) => {
							await store.applySubmission({
								appId: APP_ID,
								ordinary: { kind: "none" },
								operations: lookupProgram,
								submissionReceipt: {
									entryKey: "isolated-lookup",
									formUuid: FORM_UUID,
									expectedAppMutationSeq: 0,
									blueprintDigest: "0".repeat(64),
									requestDigest: "isolated-lookup",
								},
							});
							const rows = await isolated
								.selectFrom("cases")
								.select("properties")
								.execute();
							expect(rows).toEqual([{ properties: { flow: "30" } }]);
						},
					),
				),
			]).then((results) => {
				submitted = true;
				return results;
			});
			await vi.waitFor(() => expect(submitted).toBe(true));
			const [result] = await submission;
			if (result?.status === "rejected") throw result.reason;
			expect(result).toMatchObject({ status: "fulfilled" });
		} finally {
			releaseWriter.resolve();
			await submission;
			expect(await writer).toMatchObject([{ status: "fulfilled" }]);
		}
		expect(
			await (fixture.db as Kysely<Database>)
				.selectFrom("cases")
				.selectAll()
				.where("app_id", "=", APP_ID)
				.execute(),
		).toEqual([]);
		expect(
			(
				await appDb
					.selectFrom("lookup_rows")
					.select("values")
					.where("table_id", "=", table.tableId)
					.execute()
			)[0]?.values,
		).toEqual({ [columnId]: 0 });
	});

	it("keeps lookup guards and values consistent while a lookup writer is waiting", async () => {
		const appDb = fixture.db as Kysely<AppDatabase>;
		const seed = await appDb.transaction().execute(async (tx) =>
			applyLookupAuthoringBatchInTransaction(
				tx,
				await authorizeLookupWriteInTransaction(tx, WRITER, "delete"),
				{
					createTables: [
						{
							key: "divisor",
							name: "Divisor",
							tag: "divisor",
							columns: [
								{
									key: "amount",
									wireName: "amount",
									label: "Amount",
									dataType: "decimal",
								},
							],
							rows: [
								{ key: "initial", cells: [{ columnKey: "amount", value: 2 }] },
							],
						},
					],
				},
			),
		);
		const table = seed.tables[0];
		const columnId = table?.columnIds[0]?.id;
		const rowId = table?.rowIds[0]?.id;
		if (!table || !columnId || !rowId)
			throw new Error("Lookup seed did not return its identities.");
		const divisor = tableLookup(table.tableId, columnId, matchAll());
		const operations = program("yes", "1", "1");
		const create = operations.operations[0];
		if (!create) throw new Error("Inspection program has no create operation.");
		const lookupProgram: CaseOperationProgram = {
			...operations,
			lookupTableSchemas: new Map([
				[table.tableId, new Map([[columnId, "decimal"]])],
			]),
			operations: [
				{
					...create,
					operation: {
						...create.operation,
						writes: [
							{
								property: "flow",
								condition: gt(divisor, literal(0)),
								value: arith("div", term(literal(60)), divisor),
							},
						],
					},
				},
			],
		};
		let guardObserved = false;
		const releaseGuard = Promise.withResolvers<void>();
		const guardedQueries = new WeakSet<object>();
		const compiler = new PostgresQueryCompiler();
		const pauseActualGuardResult: KyselyPlugin = {
			transformQuery(args) {
				const query = compiler.compileQuery(args.node, args.queryId);
				if (
					query.sql.includes('"lookup_rows"') &&
					query.sql.includes("case when")
				)
					guardedQueries.add(args.queryId);
				return args.node;
			},
			async transformResult(args) {
				if (guardedQueries.has(args.queryId)) {
					guardObserved = true;
					await releaseGuard.promise;
				}
				return args.result;
			},
		};
		const submission = Promise.allSettled([
			submit(
				makeStore(
					(fixture.db as Kysely<Database>).withPlugin(pauseActualGuardResult),
				),
				lookupProgram,
			),
		]);
		let writerPid = 0;
		let writer: Promise<PromiseSettledResult<unknown>[]> | undefined;
		let writerFinished = false;
		try {
			await vi.waitFor(() => expect(guardObserved).toBe(true));
			writer = Promise.allSettled([
				appDb.transaction().execute(async (tx) => {
					const backend = await sql<{
						pid: number;
					}>`SELECT pg_backend_pid() AS pid`.execute(tx);
					writerPid = backend.rows[0]?.pid ?? 0;
					return applyLookupAuthoringBatchInTransaction(
						tx,
						await authorizeLookupWriteInTransaction(tx, WRITER, "delete"),
						{
							updateTables: [
								{
									tableId: table.tableId,
									expectedTableRevision: seed.projectRevision,
									rowOperations: [
										{ kind: "update", rowId, cells: [{ columnId, value: 0 }] },
									],
								},
							],
						},
					);
				}),
			]).then((result) => {
				writerFinished = true;
				return result;
			});
			await vi.waitFor(() => expect(writerPid).toBeGreaterThan(0));
			const writerState = await vi.waitFor(async () => {
				const blocked = await sql<{
					blocked: boolean;
				}>`SELECT cardinality(pg_blocking_pids(${writerPid})) > 0 AS blocked`.execute(
					fixture.db,
				);
				if (blocked.rows[0]?.blocked) return "blocked";
				if (writerFinished) return "committed";
				throw new Error("Waiting for the actual lookup writer's lock state.");
			});
			releaseGuard.resolve();
			const [submitted] = await submission;
			if (submitted?.status === "rejected") throw submitted.reason;
			expect(submitted).toMatchObject({ status: "fulfilled" });
			expect(writerState).toBe("blocked");
			expect(await writer).toMatchObject([{ status: "fulfilled" }]);
			const rows = await makeStore().query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: INSPECTION.name,
			});
			expect(rows[0]?.properties).toEqual({ flow: "30" });
			const changed = await sql<{
				values: Record<string, number>;
			}>`SELECT "values" FROM lookup_rows WHERE project_id = ${PROJECT_ID} AND table_id = ${table.tableId} AND id = ${rowId}`.execute(
				fixture.db,
			);
			expect(changed.rows[0]?.values[columnId]).toBe(0);
		} finally {
			releaseGuard.resolve();
			await submission;
			await writer;
		}
	});

	it.each([
		["", ""],
		["7.5", "0"],
	])(
		"does not evaluate a false-guarded calculation (%s, %s)",
		async (volume, duration) => {
			const store = makeStore();
			await submit(store, program("no", volume, duration));
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: INSPECTION.name,
			});
			expect(rows).toHaveLength(1);
			expect(rows[0]?.properties).toEqual({ note: "retained" });
		},
	);

	it.each([
		["7.5", "30", "15"],
		["20.5", "10.25", "120"],
		["0", "30", "0"],
	])(
		"evaluates a true-guarded calculation (%s, %s)",
		async (volume, duration, expected) => {
			const store = makeStore();
			await submit(store, program("yes", volume, duration));
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: INSPECTION.name,
			});
			expect(rows).toHaveLength(1);
			expect(rows[0]?.properties).toEqual({ note: "retained", flow: expected });
		},
	);

	it.each(["urgent review", ""])(
		"stores a calculated multi-select lexical answer (%s)",
		async (answer) => {
			const selected = testUuid("calculated-selected");
			const hidden = testUuid("calculated-hidden");
			const doc = buildDoc({
				appId: APP_ID,
				caseTypes: [INSPECTION],
				modules: [
					{
						name: "Inspection",
						forms: [
							{
								uuid: FORM_UUID,
								name: "Inspect",
								type: "survey",
								fields: [
									f({
										uuid: selected,
										id: "selected",
										kind: "multi_select",
										label: "Tags",
										options: [
											{ value: "urgent", label: "Urgent" },
											{ value: "review", label: "Review" },
										],
									}),
									f({
										uuid: hidden,
										id: "saved_tags",
										kind: "hidden",
										calculate: term(formField(selected)),
									}),
								],
							},
						],
					},
				],
			});
			doc.forms[FORM_UUID].caseOperations = [
				{
					uuid: OP_UUID,
					id: "create_inspection",
					action: "create",
					caseType: INSPECTION.name,
					target: { kind: "new" },
					name: term(literal("Inspection")),
					writes: [{ property: "tags", value: term(formField(hidden)) }],
				},
			];
			const engine = engineFor(doc, FORM_UUID);
			engine.setValue("/data/selected", answer);
			const mutation = engine.computeSubmissionMutation({
				caseIds: [],
				entryKey: "11111111-1111-4111-8111-111111111111",
			});
			const built = buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation,
				projection: validateCaptureSubmissionProjection(mutation),
				identity: {
					actorUserId: ACTOR,
					ownerId: ACTOR,
					session: {
						context: { userid: ACTOR, username: "worker" },
						user: {},
						userPropertySlugs: {},
					},
					usercase: {},
				},
			});
			expect(built.program?.formFieldTypes?.get(hidden)).toBe("multi_select");
			expect(
				built.program?.scopes[0]?.iterations[0]?.formFields.get(hidden),
			).toBe(answer);
			if (!built.program) throw new Error("Expected a submission program");
			const store = makeStore();
			await submit(store, built.program);
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: INSPECTION.name,
			});
			expect(rows).toHaveLength(1);
			expect(rows[0]?.properties).toEqual({
				tags: answer ? ["urgent", "review"] : [],
			});
		},
	);

	it.each([dateCoerce, datetimeCoerce])(
		"attributes malformed temporal values to their write and rolls back",
		async (coerce) => {
			const store = makeStore();
			const base = program("yes", "not-a-date", "30");
			const temporal = {
				...base,
				formFieldTypes: new Map(base.formFieldTypes).set(
					VOLUME_FIELD,
					"text" as const,
				),
				operations: base.operations.map((entry) => ({
					...entry,
					operation: {
						...entry.operation,
						writes: [
							{
								property: "note",
								value: coerce(term(formField(VOLUME_FIELD))),
							},
						],
					},
				})),
			};
			await expect(submit(store, temporal)).rejects.toMatchObject({
				name: "SubmissionRejectedError",
				cause: { code: "22007" },
				rejection: {
					kind: "expression",
					reason: "invalid-value",
					operationUuid: OP_UUID,
					slot: "property: note",
					fieldUuids: [VOLUME_FIELD],
				},
			});
			expect(
				await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: INSPECTION.name,
				}),
			).toEqual([]);
		},
	);

	it.each([
		["7.5", "0", "Infinity"],
		["-7.5", "0", "-Infinity"],
		["0", "0", ""],
	] as const)(
		"keeps the native result of %s divided by %s",
		async (volume, duration, written) => {
			const store = makeStore();
			await submit(store, program("yes", volume, duration));
			const [row] = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: INSPECTION.name,
			});
			expect(row.properties).toEqual({ flow: written, note: "retained" });
		},
	);

	it.each([
		["", "", "22P02"],
		["7.5", "invalid decimal", "22P02"],
	])(
		"retains real errors and rolls back when the guard is true (%s, %s)",
		async (volume, duration, code) => {
			const store = makeStore();
			await expect(
				submit(store, program("yes", volume, duration)),
			).rejects.toMatchObject({
				name: "SubmissionRejectedError",
				cause: { code },
				rejection: {
					kind: "expression",
					operationUuid: OP_UUID,
					slot: "property: flow",
					fieldUuids: [VOLUME_FIELD, DURATION_FIELD],
				},
			});
			expect(
				await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: INSPECTION.name,
				}),
			).toEqual([]);
			const intents = await sql<{ count: number }>`
				SELECT count(*)::int AS count FROM form_submission_intents
				WHERE app_id = ${APP_ID}
			`.execute(fixture.db);
			expect(intents.rows[0]?.count).toBe(0);
		},
	);
});

describe("numeric answer branches", () => {
	it("keeps a submitted blank event leaf and summary leaf, preserving zero and earlier events", async () => {
		const store = makeStore();
		const { caseId: summaryId } = await store.insert({
			appId: APP_ID,
			row: {
				case_type: INSPECTION.name,
				case_name: "Summary",
				properties: { flow: 42, note: "summary" },
			},
		});
		const events: CaseRow[] = [];
		const declarations = [
			["yes", "7.5", "30", "15"],
			["no", "", "", ""],
			["no", "0", "", "0"],
		] as const;
		for (const [
			index,
			[flag, volume, duration, expected],
		] of declarations.entries()) {
			const base = program(flag, volume, duration);
			const create = base.operations[0];
			if (!create) throw new Error("Inspection create operation is missing.");
			const value = ifExpr(
				eq(formField(FLAG_FIELD), literal("yes")),
				arith(
					"div",
					arith("*", term(literal(60)), term(formField(VOLUME_FIELD))),
					term(formField(DURATION_FIELD)),
				),
				term(formField(VOLUME_FIELD)),
			);
			const writes = [{ property: "flow", value }];
			await submit(
				store,
				{
					...base,
					sessionCaseIds: [summaryId],
					operations: [
						{
							...create,
							operation: { ...create.operation, writes },
						},
						{
							guardConditions: [],
							expressionSnapshotTypes: { links: new Map() },
							operation: {
								uuid: testUuid("numeric-branch-summary"),
								id: "update_summary",
								action: "update",
								caseType: INSPECTION.name,
								target: { kind: "session" },
								writes,
							},
						},
					],
				},
				`numeric-branch-${index}`,
			);
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: INSPECTION.name,
			});
			expect(rows).toHaveLength(index + 2);
			const currentSummary = rows.find((row) => row.case_id === summaryId);
			expect(currentSummary?.properties).toEqual({
				note: "summary",
				flow: expected,
			});
			for (const event of events) {
				expect(rows.find((row) => row.case_id === event.case_id)).toEqual(
					event,
				);
			}
			const event = rows.find(
				(row) =>
					row.case_id !== summaryId &&
					!events.some((prior) => prior.case_id === row.case_id),
			);
			expect(event?.properties).toEqual({ flow: expected });
			if (!event) throw new Error("Submitted inspection event is missing.");
			events.push(event);
		}
	});
});

describe("a yes or no answer as a case change's condition", () => {
	// Core holds a Hidden Value calculated by a condition as `BooleanData`
	// and reads it back as its truth (`Recalculate.wrapData`,
	// `XPathPathExpr.unpackValue`), so the referral opens exactly when the
	// calculation holds. Preview's form submits the text Core's serializer
	// writes for it, `1` or `0` (`XFormAnswerDataSerializer.serializeAnswerData
	// (BooleanData)`), and only the answer's held class keeps `0` from reading
	// true.
	it.each([
		["a note given", "needs work", 1],
		["no note given", "", 0],
	])("opens the referral by its truth (%s)", async (_, note, opened) => {
		const noteField = testUuid("yes-no-note");
		const flag = testUuid("yes-no-flag");
		const doc = buildDoc({
			appId: APP_ID,
			caseTypes: [INSPECTION],
			modules: [
				{
					name: "Inspection",
					forms: [
						{
							uuid: FORM_UUID,
							name: "Inspect",
							type: "survey",
							fields: [
								f({
									uuid: noteField,
									id: "note",
									kind: "text",
									label: "Note",
								}),
								f({
									uuid: flag,
									id: "create_referral",
									kind: "hidden",
									calculate: neq(formField(noteField), literal("")),
								}),
							],
						},
					],
				},
			],
		});
		doc.forms[FORM_UUID].caseOperations = [
			{
				uuid: OP_UUID,
				id: "create_inspection",
				action: "create",
				caseType: INSPECTION.name,
				target: { kind: "new" },
				name: term(literal("Referral")),
				condition: term(formField(flag)),
			},
		];
		const engine = engineFor(doc, FORM_UUID);
		engine.setValue("/data/note", note);
		const mutation = engine.computeSubmissionMutation({
			caseIds: [],
			entryKey: "22222222-2222-4222-8222-222222222222",
		});
		const built = buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: doc,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
			identity: {
				actorUserId: ACTOR,
				ownerId: ACTOR,
				session: {
					context: { userid: ACTOR, username: "worker" },
					user: {},
					userPropertySlugs: {},
				},
				usercase: {},
			},
		});
		if (!built.program) throw new Error("Expected a submission program");
		expect(built.program.formFieldHeld?.get(flag)).toBe("boolean");
		expect(built.program.scopes[0]?.iterations[0]?.formFields.get(flag)).toBe(
			note === "" ? "0" : "1",
		);
		const store = makeStore();
		await submit(store, built.program);
		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: INSPECTION.name,
		});
		expect(rows).toHaveLength(opened);
	});
});

describe("a number or a date saved to a text property", () => {
	// A device computes a number as a Java double and submits the text
	// `Recalculate.wrapData` holds for it: `IntegerData` for a whole number in
	// `int`'s range, `LongData` past it, else `DecimalData`'s
	// `Double.toString`; a date as `yyyy-MM-dd`
	// (`XFormAnswerDataSerializer.serializeAnswerData`). The case store keeps
	// that same text.
	it.each([
		["a whole number", arith("+", term(literal(3)), term(literal(4))), "7"],
		["a whole double", arith("+", term(literal(1.5)), term(literal(1.5))), "3"],
		[
			"a double within a billionth of a whole number",
			arith("*", term(literal(1.0000000001)), term(literal(1))),
			"1",
		],
		[
			"a whole number past int's range",
			arith("*", term(literal(3000000000)), term(literal(1))),
			"3000000000",
		],
		["a decimal", arith("*", term(literal(2.5)), term(literal(1))), "2.5"],
		[
			"a third",
			arith("div", term(literal(1)), term(literal(3))),
			"0.3333333333333333",
		],
		["a date", dateCoerce(term(literal("2024-05-01"))), "2024-05-01"],
	])("keeps %s as the text a device submits", async (_, value, text) => {
		const original = program("no", "1", "1");
		const create = original.operations[0];
		if (!create) throw new Error("Inspection program has no create operation.");
		const store = makeStore();
		await submit(store, {
			...original,
			operations: [
				{
					...create,
					operation: {
						...create.operation,
						writes: [{ property: "note", value }],
					},
				},
			],
		});
		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: INSPECTION.name,
		});
		expect(rows.map((row) => row.properties.note)).toEqual([text]);
	});

	// These surveys have no opening cases or lookup tables. Record the edits
	// so submission can check which class the calculated answer actually held.
	async function saveEstimate(
		doc: BlueprintDoc,
		entered: Record<string, string>,
	) {
		assertAdmittedPreviewDoc(doc);
		const device = webAppsDevice();
		const identity = {
			actorUserId: ACTOR,
			ownerId: ACTOR,
			session: {
				context: { userid: ACTOR, username: "worker" },
				user: {},
				userPropertySlugs: {},
			},
			usercase: {},
		};
		const entry = randomUUID();
		const docs = createBlueprintDocStore();
		docs.getState().load(doc);
		const controller = new EngineController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		try {
			controller.setDocStore(docs);
			controller.setPreviewDevice(device);
			controller.setPreviewIdentity(identity);
			expect(
				await controller.activateFormAsync(
					FORM_UUID,
					undefined,
					{ rows: [], indices: [] },
					undefined,
					{
						appId: APP_ID,
						boundCases: [],
						menuSelections: {},
						openedEntryKey: entry,
					},
				),
			).toBe(true);
			for (const [id, value] of Object.entries(entered))
				expect(await controller.setValueAtAsync(`/data/${id}`, value)).toBe(
					true,
				);
			const checked = await controller.validateAllAsync();
			expect(checked.kind).toBe("valid");
			const ready = await controller.computeSubmissionMutationAsync(
				{},
				entry,
				checked,
			);
			if (!ready?.mutation.operationAnswers?.workerHistory)
				throw new Error("Expected the estimate's worker history.");
			const { mutation } = ready;
			const built = await buildCaseOperationProgramWithRuntime({
				device,
				blueprint: doc,
				mutation,
				projection: validateCaptureSubmissionProjection(mutation),
				identity,
				opening: {
					cases: { rows: [], indices: [] },
					lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
					choices: [],
					primaryCaseIds: [],
					datums: {},
					resolvedEntries: {},
					sessionData: {},
					workerIdentity: identity,
					complete: true,
				},
			});
			if (!built.program) throw new Error("Expected a submission program");
			const store = makeStore();
			await submit(store, built.program, entry);
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: INSPECTION.name,
			});
			return rows.map((row) => row.properties.note);
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	}

	// A Hidden Value whose results are a whole number in one branch and a date
	// in another, as CommCare HQ's agriculture starter app writes its expected
	// harvest date: each answer is saved as the text the device submits.
	it.each([
		["year", "2024"],
		["day", "2024-05-01"],
	])("saves a Hidden Value's %s result as its text", async (kind, text) => {
		const kindField = testUuid("text-join-kind");
		const yearField = testUuid("text-join-year");
		const estimate = testUuid("text-join-estimate");
		const doc = buildDoc({
			appId: APP_ID,
			caseTypes: [INSPECTION],
			modules: [
				{
					name: "Inspection",
					forms: [
						{
							uuid: FORM_UUID,
							name: "Inspect",
							type: "survey",
							fields: [
								f({
									uuid: kindField,
									id: "estimate_kind",
									kind: "text",
									label: "Kind",
								}),
								f({
									uuid: yearField,
									id: "year",
									kind: "int",
									label: "Year",
								}),
								f({
									uuid: estimate,
									id: "estimate",
									kind: "hidden",
									calculate: ifExpr(
										eq(formField(kindField), literal("year")),
										term(formField(yearField)),
										ifExpr(
											eq(formField(kindField), literal("day")),
											dateCoerce(
												concat(
													term(formField(yearField)),
													term(literal("-05-01")),
												),
											),
											term(literal("")),
										),
									),
								}),
							],
						},
					],
				},
			],
		});
		doc.forms[FORM_UUID].caseOperations = [
			{
				uuid: OP_UUID,
				id: "create_inspection",
				action: "create",
				caseType: INSPECTION.name,
				target: { kind: "new" },
				name: term(literal("Inspection")),
				writes: [{ property: "note", value: term(formField(estimate)) }],
			},
		];
		expect(
			await saveEstimate(doc, { year: "2024", estimate_kind: kind }),
		).toEqual([text]);
	});

	// The same Hidden Value with a number branch the form works out: the
	// form holds the number as `Recalculate.wrapData` does and submits that
	// holding's text, which is not XPath's string of the double past `int`'s
	// range or for a fraction within a billionth of a whole number.
	it.each([
		["3000000000", "3000000000"],
		// Within a billionth of a whole number, Core holds the whole number.
		["0.0000000001", "0"],
		["0.000000002", "2.0E-9"],
		["2.0000000001", "2"],
		["-0.5", "-0.5"],
		["1e21", "1.0E21"],
		["0.001", "0.001"],
	])("keeps the number %s as %s", async (amount, text) => {
		const kindField = testUuid("text-join-number-kind");
		const amountField = testUuid("text-join-number-amount");
		const estimate = testUuid("text-join-number-estimate");
		const doc = buildDoc({
			appId: APP_ID,
			caseTypes: [INSPECTION],
			modules: [
				{
					name: "Inspection",
					forms: [
						{
							uuid: FORM_UUID,
							name: "Inspect",
							type: "survey",
							fields: [
								f({
									uuid: kindField,
									id: "estimate_kind",
									kind: "text",
									label: "Kind",
								}),
								f({
									uuid: amountField,
									id: "amount",
									kind: "decimal",
									label: "Amount",
								}),
								f({
									uuid: estimate,
									id: "estimate",
									kind: "hidden",
									calculate: ifExpr(
										eq(formField(kindField), literal("day")),
										dateCoerce(term(literal("2024-05-01"))),
										arith("*", term(formField(amountField)), term(literal(1))),
									),
								}),
							],
						},
					],
				},
			],
		});
		doc.forms[FORM_UUID].caseOperations = [
			{
				uuid: OP_UUID,
				id: "create_inspection",
				action: "create",
				caseType: INSPECTION.name,
				target: { kind: "new" },
				name: term(literal("Inspection")),
				writes: [{ property: "note", value: term(formField(estimate)) }],
			},
		];
		expect(
			await saveEstimate(doc, { estimate_kind: "amount", amount }),
		).toEqual([text]);
	});
});

it("keeps a typed hidden clock in Preview and saves its local day in Postgres", async () => {
	const recorded = testUuid("hidden-day-source");
	const visitDay = {
		name: "visit_day",
		label: proseText("Visit day"),
		data_type: "date" as const,
	};
	const doc = buildDoc({
		caseTypes: [
			{ ...INSPECTION, properties: [...INSPECTION.properties, visitDay] },
		],
		modules: [
			{
				name: "Inspections",
				caseType: INSPECTION.name,
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: FORM_UUID,
						name: "Visit",
						type: "followup",
						fields: [
							f({
								uuid: recorded,
								id: "recorded_at",
								kind: "hidden",
								answerType: "datetime",
								calculate: { kind: "now" },
								caseWrite: {
									caseType: INSPECTION.name,
									property: visitDay.name,
								},
							}),
						],
					},
				],
			},
		],
	});
	const store = makeStore();
	await store.applySchemaChange({
		appId: APP_ID,
		caseType: INSPECTION.name,
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	const { caseId } = await store.insert({
		appId: APP_ID,
		row: {
			case_type: INSPECTION.name,
			case_name: "Inspection",
			properties: {},
		},
	});
	const zone = "Asia/Tokyo";
	const savedZone = process.env.TZ;
	const submitted = () => {
		try {
			vi.useFakeTimers({ toFake: ["Date"] });
			process.env.TZ = zone;
			vi.setSystemTime(new Date("2025-04-05T23:24:47.321Z"));
			const engine = engineFor(doc, FORM_UUID);
			expect(engine.getState("/data/recorded_at").value).toBe(
				"2025-04-06T08:24:47.321+09:00",
			);
			return engine.computeSubmissionMutation({
				caseIds: [caseId],
				entryKey: "44444444-4444-4444-8444-444444444445",
			});
		} finally {
			vi.useRealTimers();
			if (savedZone === undefined) delete process.env.TZ;
			else process.env.TZ = savedZone;
		}
	};
	const mutation = submitted();
	expect(mutation.operationAnswers?.root).toContainEqual({
		fieldUuid: recorded,
		value: "2025-04-06T08:24:47.321+09:00",
		calculatedClass: "date",
	});
	const built = buildCaseOperationProgramFromDoc({
		device: webAppsDevice(),
		blueprint: doc,
		mutation,
		projection: validateCaptureSubmissionProjection(mutation),
		identity: {
			actorUserId: ACTOR,
			ownerId: ACTOR,
			session: {
				context: { userid: ACTOR, username: "worker" },
				user: {},
				userPropertySlugs: {},
			},
			usercase: {},
		},
		viewerTimeZone: zone,
	});
	if (!built.program) throw new Error("Expected a submission program");
	expect(built.program.formFieldTypes?.get(recorded)).toBe("datetime");
	await submit(store, built.program);
	const rows = await store.query({
		reading: SEARCH_READING,
		appId: APP_ID,
		caseType: INSPECTION.name,
	});
	expect(rows.find((row) => row.case_id === caseId)?.properties).toEqual({
		visit_day: "2025-04-06",
	});
});
