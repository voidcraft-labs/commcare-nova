// lib/case-store/sql/__tests__/compileLookup.harness.postgres.test.ts
//
// Execute-against-real-Postgres tests for the lookup-carrier compiler
// arms. The lookup-carrier selection semantics are the contract under test:
// first matching row in authored `(order_key, id)` order; no match is
// SQL NULL (the wire's empty node-set), never manufactured empty
// text; a matched row's absent cell reads NULL while a stored empty
// string reads `''`; cells compare under the column's declared type
// with the same casts case properties use; and every subquery is
// bound to the caller's Project.
//
// Definition rows (`lookup_tables` / `lookup_columns`) seed through
// raw SQL — they are `lib/db` tables outside the case-store `Database`
// type, present in the harness because one Migrator owns every table.
// `lookup_rows` rides the typed handle (the compiler's read view).

import { sql } from "kysely";
import { describe } from "vitest";
import { lookupAppFixture } from "@/lib/commcare/__tests__/lookupAppFixtures";
import type { CaseType } from "@/lib/domain";
import {
	and,
	datetimeLiteral,
	eq,
	isBlank,
	literal,
	lt,
	prop,
	tableColumn,
	tableLookup,
	term,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import {
	type LookupColumnId,
	lookupColumnIdSchema,
	lookupMemberIdSchema,
	lookupRowIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import type { LookupRead } from "@/lib/domain/lookupRead";
import { proseText } from "@/lib/domain/prose";
import { parseLookupRevision } from "@/lib/lookup/schema";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import { lookupXPathInstances } from "@/lib/preview/engine/xpathInstances";
import { evaluate } from "@/lib/preview/xpath/evaluator";
import { compileExpression } from "../compileExpression";
import type { LookupTableSchemas } from "../compileLookup";
import { compileLookupCollection, workerLookupSchemas } from "../compileLookup";
import {
	compilePredicate,
	expressionContextFor,
	type PredicateCompileContext,
} from "../compilePredicate";
import { SLEEP_NEGATIVE } from "../sleepWait";
import { expect, makeCaseRow, test } from "./setup";

const APP_ID = "app-lookup-compiler";
const PROJECT_ID = "project-lookup-compiler";
const FOREIGN_PROJECT_ID = "project-lookup-foreign";

const REGIONS = lookupTableIdSchema.parse(
	"01920000-0000-7000-8000-00000000000a",
);
const COL_CODE = lookupColumnIdSchema.parse(
	"01920000-0000-7000-8000-0000000000c1",
);
const COL_LABEL = lookupColumnIdSchema.parse(
	"01920000-0000-7000-8000-0000000000c2",
);
const COL_RANK = lookupColumnIdSchema.parse(
	"01920000-0000-7000-8000-0000000000c3",
);
const COL_SINCE = lookupColumnIdSchema.parse(
	"01920000-0000-7000-8000-0000000000c4",
);

const OTHER_TABLE = lookupTableIdSchema.parse(
	"01920000-0000-7000-8000-00000000000b",
);
const OTHER_COL = lookupColumnIdSchema.parse(
	"01920000-0000-7000-8000-0000000000d1",
);

const PATIENT_SCHEMA: CaseType = {
	name: "patient",
	properties: [
		{ name: "region_code", label: proseText("Region code"), data_type: "text" },
	],
};

const CASE_SCHEMAS = new Map<string, CaseType>([["patient", PATIENT_SCHEMA]]);

const LOOKUP_SCHEMAS: LookupTableSchemas = new Map([
	[
		REGIONS,
		new Map([
			[COL_CODE, "text" as const],
			[COL_LABEL, "text" as const],
			[COL_RANK, "int" as const],
			[COL_SINCE, "date" as const],
		]),
	],
	[OTHER_TABLE, new Map([[OTHER_COL, "text" as const]])],
]);

function makeCtx(
	db: PredicateCompileContext["db"],
	overrides: Partial<PredicateCompileContext> = {},
): PredicateCompileContext {
	return {
		reading: "search",
		db,
		appId: APP_ID,
		projectId: PROJECT_ID,
		anchorAlias: "c",
		currentCaseType: "patient",
		caseTypeSchemas: CASE_SCHEMAS,
		lookupTableSchemas: LOOKUP_SCHEMAS,
		bindings: {},
		...overrides,
	};
}

/**
 * Seed one definition + rows fixture. Row cells deliberately cover the
 * semantic corners: absent keys, stored empty text, JSON-number cells.
 */
async function seedRegions(db: PredicateCompileContext["db"]): Promise<void> {
	for (const projectId of [PROJECT_ID, FOREIGN_PROJECT_ID]) {
		await sql`
			INSERT INTO lookup_tables
				(project_id, id, name, tag, definition_revision, rows_revision,
				 column_count, created_by, updated_by)
			VALUES (${projectId}, ${REGIONS}, 'Regions', 'regions', 1, 1, 4,
				'tester', 'tester')
		`.execute(db);
	}
	await sql`
		INSERT INTO lookup_tables
			(project_id, id, name, tag, definition_revision, rows_revision,
			 column_count, created_by, updated_by)
		VALUES (${PROJECT_ID}, ${OTHER_TABLE}, 'Other', 'other', 1, 1, 1,
			'tester', 'tester')
	`.execute(db);
	const columns: ReadonlyArray<readonly [LookupColumnId, string, string]> = [
		[COL_CODE, "code", "text"],
		[COL_LABEL, "label", "text"],
		[COL_RANK, "rank", "int"],
		[COL_SINCE, "since", "date"],
	];
	for (const [id, wireName, dataType] of columns) {
		await sql`
			INSERT INTO lookup_columns
				(project_id, table_id, id, wire_name, label, data_type, order_key)
			VALUES (${PROJECT_ID}, ${REGIONS}, ${id}, ${wireName}, ${wireName},
				${dataType}, ${`a${columns.findIndex(([cid]) => cid === id) + 1}`})
		`.execute(db);
	}

	// Authored order: east (a1) < west (a2) < north (b1). `north` has an
	// ABSENT label cell; `west` stores an EMPTY-STRING label.
	const rows: ReadonlyArray<{
		id: string;
		orderKey: string;
		values: Record<string, string | number>;
	}> = [
		{
			id: "01920000-0000-7000-8000-0000000000e1",
			orderKey: "a1",
			values: {
				[COL_CODE]: "east",
				[COL_LABEL]: "East",
				[COL_RANK]: 10,
				[COL_SINCE]: "2024-01-15",
			},
		},
		{
			id: "01920000-0000-7000-8000-0000000000e2",
			orderKey: "a2",
			values: {
				[COL_CODE]: "west",
				[COL_LABEL]: "",
				[COL_RANK]: 20,
				[COL_SINCE]: "2025-06-01",
			},
		},
		{
			id: "01920000-0000-7000-8000-0000000000e3",
			orderKey: "b1",
			values: { [COL_CODE]: "north", [COL_RANK]: 20 },
		},
	];
	for (const row of rows.toReversed()) {
		await sql`
			INSERT INTO lookup_rows
				(project_id, table_id, id, order_key, values, created_by, updated_by)
			VALUES (${PROJECT_ID}, ${REGIONS}, ${row.id}, ${row.orderKey},
				${JSON.stringify(row.values)}::jsonb, 'tester', 'tester')
		`.execute(db);
	}
	// The foreign Project carries a row that would win every match if
	// tenancy leaked: order_key sorts FIRST and its label distinguishes it from our row.
	await sql`
		INSERT INTO lookup_rows
			(project_id, table_id, id, order_key, values, created_by, updated_by)
		VALUES (${FOREIGN_PROJECT_ID}, ${REGIONS},
			'01920000-0000-7000-8000-0000000000e9', 'a01',
			${JSON.stringify({ [COL_CODE]: "east", [COL_LABEL]: "Foreign East" })}::jsonb,
			'tester', 'tester'),
			(${PROJECT_ID}, ${OTHER_TABLE},
			'01920000-0000-7000-8000-0000000000e8', 'a01',
			${JSON.stringify({ [COL_CODE]: "east", [COL_LABEL]: "Other table East" })}::jsonb,
			'tester', 'tester')
	`.execute(db);
}

/** SELECT the compiled scalar (no anchor row needed). */
async function selectScalar(
	db: PredicateCompileContext["db"],
	expr: ReturnType<typeof compileExpression>,
): Promise<unknown> {
	const row = await db.selectNoFrom(expr.as("out")).executeTakeFirstOrThrow();
	return row.out;
}

test("counts matching fixture rows in the worker's table and Project", async ({
	db,
}) => {
	await seedRegions(db);
	const ctx = expressionContextFor(makeCtx(db));
	const count = (where: Expression[] = []): Expression => ({
		kind: "count",
		via: { kind: "table-rows", tableId: REGIONS, where },
	});
	const rows = (expression: Expression) =>
		selectScalar(db, compileExpression(expression, ctx));
	expect(Number(await rows(count()))).toBe(3);
	expect(
		Number(
			await rows(count([eq(tableColumn(REGIONS, COL_RANK), literal(20))])),
		),
	).toBe(2);
	expect(
		Number(
			await rows(
				count([eq(tableColumn(REGIONS, COL_CODE), literal("missing"))]),
			),
		),
	).toBe(0);
});

describe("compileLookup — round-trip — first-match selection", () => {
	test("resolves the first matching row in authored (order_key, id) order", async ({
		db,
	}) => {
		await seedRegions(db);
		// rank = 20 matches BOTH west (a2) and north (b1); west wins on
		// order_key. The result column is `code`, proving the match and
		// the extraction address different columns.
		const expr = compileExpression(
			tableLookup(
				REGIONS,
				COL_CODE,
				eq(tableColumn(REGIONS, COL_RANK), literal(20)),
			),
			expressionContextFor(makeCtx(db)),
		);
		expect(await selectScalar(db, expr)).toBe("west");
		await db
			.updateTable("lookup_rows")
			.set({ order_key: "a2" })
			.where("project_id", "=", PROJECT_ID)
			.where("table_id", "=", REGIONS)
			.where(
				"id",
				"=",
				lookupRowIdSchema.parse("01920000-0000-7000-8000-0000000000e3"),
			)
			.execute();
		// The tied row was inserted first; the lower id still wins.
		expect(await selectScalar(db, expr)).toBe("west");
	});

	test("the where filters BEFORE the positional first-match", async ({
		db,
	}) => {
		await seedRegions(db);
		// Only the LAST authored row matches; the first-match must be the
		// first row of the FILTERED set, not require the first table row
		// to match.
		const expr = compileExpression(
			tableLookup(
				REGIONS,
				COL_CODE,
				eq(tableColumn(REGIONS, COL_CODE), literal("north")),
			),
			expressionContextFor(makeCtx(db)),
		);
		expect(await selectScalar(db, expr)).toBe("north");
	});

	test("no matching row resolves to SQL NULL, never empty text", async ({
		db,
	}) => {
		await seedRegions(db);
		const expr = compileExpression(
			tableLookup(
				REGIONS,
				COL_LABEL,
				eq(tableColumn(REGIONS, COL_CODE), literal("nowhere")),
			),
			expressionContextFor(makeCtx(db)),
		);
		expect(await selectScalar(db, expr)).toBeNull();
	});

	test("a matched row's absent cell reads NULL; stored empty text reads ''", async ({
		db,
	}) => {
		await seedRegions(db);
		const absent = compileExpression(
			tableLookup(
				REGIONS,
				COL_LABEL,
				eq(tableColumn(REGIONS, COL_CODE), literal("north")),
			),
			expressionContextFor(makeCtx(db)),
		);
		expect(await selectScalar(db, absent)).toBeNull();
		const storedEmpty = compileExpression(
			tableLookup(
				REGIONS,
				COL_LABEL,
				eq(tableColumn(REGIONS, COL_CODE), literal("west")),
			),
			expressionContextFor(makeCtx(db)),
		);
		expect(await selectScalar(db, storedEmpty)).toBe("");
	});

	test("int and date cells extract under their declared casts", async ({
		db,
	}) => {
		await seedRegions(db);
		const rank = compileExpression(
			tableLookup(
				REGIONS,
				COL_RANK,
				eq(tableColumn(REGIONS, COL_CODE), literal("east")),
			),
			expressionContextFor(makeCtx(db)),
		);
		const rankRows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<boolean>`${rank} + 5 = 15`.as("matches"))
			.execute();
		expect(rankRows).toEqual([{ matches: true }]);

		const since = compileExpression(
			tableLookup(
				REGIONS,
				COL_SINCE,
				eq(tableColumn(REGIONS, COL_CODE), literal("east")),
			),
			expressionContextFor(makeCtx(db)),
		);
		const sinceRows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<boolean>`${since} < date '2024-02-01'`.as("matches"))
			.execute();
		expect(sinceRows).toEqual([{ matches: true }]);
	});

	test("foreign Project and other-table rows cannot win the lookup", async ({
		db,
	}) => {
		await seedRegions(db);
		// The foreign 'east' row sorts first and carries label 'Foreign
		// East'; the bound Project must resolve its OWN 'east' row.
		const expr = compileExpression(
			tableLookup(
				REGIONS,
				COL_LABEL,
				eq(tableColumn(REGIONS, COL_CODE), literal("east")),
			),
			expressionContextFor(makeCtx(db)),
		);
		expect(await selectScalar(db, expr)).toBe("East");
	});
});

describe("compileLookup — round-trip — case-list predicate integration", () => {
	test("a filter comparing a correlated lookup result to a literal selects the right cases", async ({
		db,
	}) => {
		await seedRegions(db);
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: "40000000-0000-0000-0000-000000000001",
					case_type: "patient",
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ region_code: "east" }),
				}),
				makeCaseRow({
					case_id: "40000000-0000-0000-0000-000000000002",
					case_type: "patient",
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ region_code: "north" }),
				}),
			])
			.execute();
		// label-of(region_code) = 'East' — the lookup's where reads the
		// ANCHOR case row (correlation) beside the fixture row's column.
		const pred = eq(
			tableLookup(
				REGIONS,
				COL_LABEL,
				eq(tableColumn(REGIONS, COL_CODE), prop("patient", "region_code")),
			),
			literal("East"),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where(compilePredicate(pred, makeCtx(db)))
			.where("c.app_id", "=", APP_ID)
			.where("c.project_id", "=", PROJECT_ID)
			.select("c.case_id")
			.execute();
		expect(rows).toEqual([{ case_id: "40000000-0000-0000-0000-000000000001" }]);
	});

	test("is-blank over a lookup result covers both no-match and the absent cell", async ({
		db,
	}) => {
		await seedRegions(db);
		const noMatch = compilePredicate(
			isBlank(
				tableLookup(
					REGIONS,
					COL_LABEL,
					eq(tableColumn(REGIONS, COL_CODE), literal("nowhere")),
				),
			),
			makeCtx(db),
		);
		const absentCell = compilePredicate(
			isBlank(
				tableLookup(
					REGIONS,
					COL_LABEL,
					eq(tableColumn(REGIONS, COL_CODE), literal("north")),
				),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<boolean>`${noMatch}`.as("no_match"))
			.select(sql<boolean>`${absentCell}`.as("absent_cell"))
			.execute();
		expect(rows).toEqual([{ no_match: true, absent_cell: true }]);
	});

	test("a compound where (same-table column AND anchor read) stays row-relative", async ({
		db,
	}) => {
		await seedRegions(db);
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: "40000000-0000-0000-0000-000000000003",
					case_type: "patient",
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ region_code: "north" }),
				}),
				makeCaseRow({
					case_id: "40000000-0000-0000-0000-000000000004",
					app_id: APP_ID,
					project_id: PROJECT_ID,
					case_type: "patient",
					properties: JSON.stringify({ region_code: "east" }),
				}),
			])
			.execute();
		// rank = 20 alone would match west AND north; ANDing the anchor
		// read pins the row to the case's own region.
		const expr = compileExpression(
			tableLookup(
				REGIONS,
				COL_CODE,
				and(
					eq(tableColumn(REGIONS, COL_RANK), literal(20)),
					eq(tableColumn(REGIONS, COL_CODE), prop("patient", "region_code")),
				),
			),
			expressionContextFor(makeCtx(db)),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.app_id", "=", APP_ID)
			.orderBy("c.case_id")
			.select(expr.as("out"))
			.execute();
		expect(rows).toEqual([{ out: "north" }, { out: null }]);
	});
});

test("evaluates worker lookup brackets in order when a wait can fail", async ({
	db,
}) => {
	const { table, rows } = lookupAppFixture();
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				app_id: APP_ID,
				project_id: PROJECT_ID,
			}),
		)
		.execute();
	const count = async (where: Expression[], restored = rows) => {
		const ctx = expressionContextFor(
			makeCtx(db, {
				reading: "results",
				lookupTableSchemas: workerLookupSchemas(PROJECT_ID, {
					definitions: [table],
					rowsByTable: new Map([[table.id, restored]]),
				}),
			}),
		);
		const expression = compileExpression(
			{
				kind: "count",
				via: { kind: "table-rows", tableId: table.id, where },
			},
			ctx,
		);
		const result = await db
			.selectFrom("cases as c")
			.where("c.app_id", "=", APP_ID)
			.select(expression.as("n"))
			.executeTakeFirstOrThrow();
		return Number(result.n);
	};
	const failing = eq(
		{
			kind: "call",
			fn: "sleep",
			args: [
				term(literal(-1)),
				term(tableColumn(table.id, table.columns[0].id)),
			],
		},
		literal("x"),
	);
	const excludes = lt(literal(2), literal(1));
	expect(await count([failing], [])).toBe(0);
	expect(await count([excludes, failing])).toBe(0);
	await expect(count([failing, excludes])).rejects.toMatchObject({
		code: "22P02",
		message: expect.stringContaining(SLEEP_NEGATIVE),
	});
});

test("keeps held lookup draws by row ID and occurrence", async ({ db }) => {
	const {
		table,
		rows: [north, south, east],
	} = lookupAppFixture();
	const draws = async (rows: LookupFixtureRow[]) => {
		const context = expressionContextFor(
			makeCtx(db, {
				reading: "results",
				lookupTableSchemas: workerLookupSchemas(PROJECT_ID, {
					definitions: [table],
					rowsByTable: new Map([[table.id, rows]]),
				}),
			}),
		);
		const { query, rowAlias, rowContext } = compileLookupCollection(
			{ kind: "table-rows", tableId: table.id, where: [] },
			{ ...context, nextSortDraw: () => "load:rule:0:" },
		);
		const draw = compileExpression(
			{ kind: "call", fn: "uuid", args: [] },
			rowContext,
		);
		const values = query
			.select(sql.ref(`${rowAlias}.order_key`).as("ordinal"))
			.select(draw.as("value"))
			.as("draws");
		const result = await db
			.selectFrom(
				sql<{ case_id: string }>`(select 'case'::text as case_id)`.as("c"),
			)
			.innerJoinLateral(values, (join) => join.onTrue())
			.select("draws.value")
			.orderBy("draws.ordinal")
			.execute();
		return result.map((row) => row.value);
	};
	const initial = await draws([north, north, south]);
	const [first, second, other] = initial;
	expect(new Set(initial).size).toBe(3);
	expect(await draws([south, north, east, north])).toEqual([
		other,
		first,
		expect.any(String),
		second,
	]);
	expect(await draws([north])).toEqual([first]);
});

test.for([false, true])(
	"SQL reads the worker’s actual occurrence sequence (repeated declarations %s)",
	async (copies, { db }) => {
		const { table, rows } = lookupAppFixture(false, true);
		const attr = table.attributes?.[0];
		const label = table.columns[1];
		const lang = label.properties?.[0];
		if (!attr || !lang)
			throw new Error("The rich witness has no row or field details.");
		const row = rows[1];
		const items = row.occurrences?.[label.id];
		if (!items?.length) throw new Error("The witness has no labels.");
		const restored = {
			...row,
			occurrences: {
				...row.occurrences,
				[label.id]: items.map((item) =>
					item.properties[lang.id] === "fr"
						? { ...item, restoredAttributes: { zone: " valley " } }
						: item,
				),
			},
		};
		const schemas = workerLookupSchemas(PROJECT_ID, {
			definitions: [
				copies
					? {
							...table,
							hq: {
								server: "india",
								domain: "clinic",
								remoteId: "synthetic",
								managedBy: "commcare-hq",
								source: {
									distribution: "global",
									inventory: "complete",
									indexEvidence: "unobserved",
									fieldLayout: [
										{ name: label.wireName, properties: [lang.wireName] },
										{ name: table.columns[0].wireName, properties: [] },
										{ name: label.wireName, properties: [lang.wireName] },
									],
								},
								broughtInAt: "2026-01-01",
								refreshedAt: "2026-01-01",
								goneColumnIds: [],
								takenOverAt: null,
								takenOverBy: null,
							},
						}
					: table,
			],
			rowsByTable: new Map([[table.id, [restored]]]),
		});
		const context = expressionContextFor(
			makeCtx(db, { lookupTableSchemas: schemas }),
		);
		const byRegion = (read: LookupRead, code: string) =>
			compileExpression(
				tableLookup(
					table.id,
					read,
					eq(tableColumn(table.id, { attributeId: attr.id }), literal(code)),
				),
				context,
			);
		const fr = {
			columnId: label.id,
			where: { propertyId: lang.id, equals: "fr" },
			occurrence: 1,
		};
		expect(await selectScalar(db, byRegion(fr, "south"))).toBe(
			"Choix Southland",
		);
		expect(
			await selectScalar(db, byRegion({ ...fr, propertyId: lang.id }, "south")),
		).toBe("fr");
		expect(await selectScalar(db, byRegion(fr, "north"))).toBeNull();
		expect(
			await selectScalar(db, byRegion({ ...fr, occurrence: 2 }, "south")),
		).toBe(copies ? "Choix Southland" : null);
		expect(
			await selectScalar(db, byRegion({ ...fr, occurrence: 3 }, "south")),
		).toBeNull();
		expect(
			await selectScalar(
				db,
				byRegion(
					{
						columnId: label.id,
						where: { propertyId: { sourceName: "zone" }, equals: " valley " },
						propertyId: { sourceName: "zone" },
						occurrence: 1,
					},
					"south",
				),
			),
		).toBe(" valley ");
		expect(
			await selectScalar(
				db,
				byRegion(
					{
						...fr,
						where: { propertyId: { sourceName: "lang" }, equals: "fr" },
						propertyId: { sourceName: "lang" },
					},
					"south",
				),
			),
		).toBe("fr");
		await expect(selectScalar(db, byRegion(label.id, "south"))).rejects.toThrow(
			/more than one row/,
		);
	},
);

describe("compileLookup — a cell's text read as a device reads it", () => {
	test("bare timestamp comparisons preserve both the tested cell and the selected cell as fixture text", async ({
		db,
	}) => {
		const stamp = "2026-01-02T00:30:00-05:00";
		const table: LookupTableDefinition = {
			id: REGIONS,
			name: "Regions",
			tag: "regions",
			definitionRevision: parseLookupRevision("1"),
			columns: [
				{
					id: COL_SINCE,
					wireName: "since",
					label: "Since",
					dataType: "datetime",
				},
			],
		};
		const row: LookupFixtureRow = {
			id: lookupRowIdSchema.parse("01920000-0000-7000-8000-0000000000e1"),
			values: { [COL_SINCE]: stamp },
		};
		const ctx = expressionContextFor(
			makeCtx(db, {
				reading: "casedb",
				lookupTableSchemas: workerLookupSchemas(PROJECT_ID, {
					definitions: [table],
					rowsByTable: new Map([[REGIONS, [row]]]),
				}),
			}),
		);
		const selected = tableLookup(REGIONS, COL_SINCE, {
			...eq(tableColumn(REGIONS, COL_SINCE), datetimeLiteral(stamp)),
			heldCoreComparison: true,
		});
		const matches = (value: string) =>
			selectScalar(
				db,
				compileExpression(
					{ ...eq(selected, datetimeLiteral(value)), heldCoreComparison: true },
					ctx,
				),
			);
		expect(await matches(stamp)).toBe(true);
		expect(await matches("2026-01-02T05:30:00Z")).toBe(false);
	});

	// commcare-core `TreeElementParser.parse` sets an element's value to
	// `parser.getText().trim()` and keeps each attribute as written, so a
	// device reads a padded cell or repeated value trimmed and a row detail
	// or value detail untrimmed. The SQL that decides a list's rows reads them
	// the same way, and so does Preview's form engine.
	test("a padded cell compared with a case property lists the case, as a device does", async ({
		db,
	}) => {
		await seedRegions(db);
		await sql`
			INSERT INTO lookup_rows
				(project_id, table_id, id, order_key, values, created_by, updated_by)
			VALUES (${PROJECT_ID}, ${REGIONS}, '01920000-0000-7000-8000-0000000000e4', 'c1',
				${JSON.stringify({ [COL_CODE]: " 007 ", [COL_LABEL]: "\t Seven\n" })}::jsonb,
				'tester', 'tester')
		`.execute(db);
		await db
			.insertInto("cases")
			.values(
				["007", " 007 "].map((code, index) =>
					makeCaseRow({
						case_id: `40000000-0000-0000-0000-00000000010${index}`,
						case_type: "patient",
						app_id: APP_ID,
						project_id: PROJECT_ID,
						properties: JSON.stringify({ region_code: code }),
					}),
				),
			)
			.execute();
		const pred = eq(
			tableLookup(
				REGIONS,
				COL_LABEL,
				eq(tableColumn(REGIONS, COL_CODE), prop("patient", "region_code")),
			),
			literal("Seven"),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where(compilePredicate(pred, makeCtx(db)))
			.where("c.app_id", "=", APP_ID)
			.where("c.project_id", "=", PROJECT_ID)
			.select("c.case_id")
			.execute();
		expect(rows).toEqual([{ case_id: "40000000-0000-0000-0000-000000000100" }]);
	});

	test("SQL and Preview's form read a worker's padded cell, repeated value, row detail and value detail alike", async ({
		db,
	}) => {
		const tableId = lookupTableIdSchema.parse(
			"01920000-0000-7000-8000-0000000000f1",
		);
		const plainId = lookupColumnIdSchema.parse(
			"01920000-0000-7000-8000-0000000000f2",
		);
		const nameId = lookupColumnIdSchema.parse(
			"01920000-0000-7000-8000-0000000000f3",
		);
		const codeId = lookupMemberIdSchema.parse(
			"01920000-0000-7000-8000-0000000000f4",
		);
		const langId = lookupMemberIdSchema.parse(
			"01920000-0000-7000-8000-0000000000f5",
		);
		const table: LookupTableDefinition = {
			id: tableId,
			name: "T",
			tag: "t",
			definitionRevision: parseLookupRevision("1"),
			attributes: [{ id: codeId, wireName: "code", label: "Code" }],
			columns: [
				{ id: plainId, wireName: "plain", label: "Plain", dataType: "text" },
				{
					id: nameId,
					wireName: "name",
					label: "Name",
					dataType: "text",
					repeated: true,
					properties: [{ id: langId, wireName: "lang", label: "Lang" }],
				},
			],
		};
		const row: LookupFixtureRow = {
			id: lookupRowIdSchema.parse("01920000-0000-7000-8000-0000000000f6"),
			values: { [plainId]: " 007 " },
			attributes: { [codeId]: " east " },
			occurrences: {
				[nameId]: [{ text: "\t Est\n", properties: { [langId]: " fr " } }],
			},
		};
		const snapshot = {
			projectRevision: "1",
			definitions: [table],
			rowsByTable: new Map([[tableId, [row]]]),
		};
		const context = expressionContextFor(
			makeCtx(db, {
				lookupTableSchemas: workerLookupSchemas(PROJECT_ID, snapshot),
			}),
		);
		const sqlRead = (
			read: LookupRead,
			where: Parameters<typeof eq>[0],
			value: string,
		) =>
			selectScalar(
				db,
				compileExpression(
					tableLookup(tableId, read, eq(where, literal(value))),
					context,
				),
			);
		const byCode = tableColumn(tableId, { attributeId: codeId });
		const first = { columnId: nameId, occurrence: 1 };
		const fromSql = {
			code: await sqlRead(
				{ attributeId: codeId },
				tableColumn(tableId, plainId),
				"007",
			),
			name: await sqlRead(first, byCode, " east "),
			lang: await sqlRead({ ...first, propertyId: langId }, byCode, " east "),
		};
		const instance = lookupXPathInstances(previewLookupData(snapshot), {
			includeFixtureAliases: true,
		}).get("item-list:t");
		if (instance === undefined)
			throw new Error("Preview built no instance for t.");
		const rows = "instance('item-list:t')/t_list/t";
		const preview = (expression: string) =>
			evaluate(expression, {
				contextPath: "/data",
				position: undefined,
				getValue: () => undefined,
				mainInstance: instance,
				resolveXPathInstance: (id: string) =>
					id === "item-list:t" ? instance : undefined,
			});
		const fromPreview = {
			code: preview(`${rows}[plain = '007']/@code`),
			name: preview(`${rows}[@code = ' east ']/name[1]`),
			lang: preview(`${rows}[@code = ' east ']/name[1]/@lang`),
		};
		expect(fromSql).toEqual({ code: " east ", name: "Est", lang: " fr " });
		expect(fromPreview).toEqual(fromSql);
	});
});
