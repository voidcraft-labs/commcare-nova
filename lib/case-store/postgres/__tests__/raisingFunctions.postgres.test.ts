// A case list whose filter, column or sort holds a call that fails for every
// case, such as `count-selected(5)` (held as CommCare holds it), read through
// the production compiler and the store's list read.
//
// CommCare evaluates those expressions once per case. Web Apps builds a list
// through `EntityScreenHelper.java::initEntities`, which evaluates each
// field and sort key of each case in `NodeEntityFactory.java::getEntity`
// and lets an `XPathException` leave the screen; Android's
// `EntityLoaderHelper.kt` builds the same factory for a list without faster
// loading. The filter is a predicate of the case nodeset, evaluated per case
// as the nodeset expands. So a list with no cases is empty, and a list with a
// case fails as a whole.
//
// Postgres decides when a call runs from the function's volatility, not from
// the rows: the first test holds the three classes to what each does with a
// call whose arguments are all decided before the query runs, and the list
// tests hold every device function family that can fail to CommCare's
// answer. The plan test compares the store's list read with the failing
// functions evaluated per row against the same read with them IMMUTABLE.
//
// Plausible failures: a device function that fails on an author's value left
// IMMUTABLE (the empty list fails), one made STABLE (a comparison or a bare
// condition still fails before the first row), one made VOLATILE that a
// row no longer reaches (a list with cases shows instead of failing), a
// failing call folded through a function or a branch around it, a filter
// condition that reads no case run once before the first row, an index,
// constraint or generated column over one of them (which Postgres requires
// to be IMMUTABLE), or a list read that loses an index scan.

import {
	type CompiledQuery,
	Kysely,
	PostgresDialect,
	type PostgresPool,
	sql,
} from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import {
	and,
	dateCoerce,
	dateLiteral,
	eq,
	exists,
	gt,
	ifExpr,
	literal,
	prop,
	subcasePath,
	term,
} from "@/lib/domain/expression/builders";
import { CASEDB_READING } from "@/lib/domain/expression/temporalType";
import type { CallFunction, Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { RAISING_DEVICE_FUNCTIONS } from "../../migrations/20261211032000_device_raising_functions_per_row";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import {
	buildCaseTypeMap,
	type CaseRowWithCalculated,
	type SortKey,
} from "../../store";
import { PostgresCaseStore } from "../store";

const database = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "raising_functions_",
});

const APP = "raising-app";
const PROJECT = "raising-project";
const OTHER_APP = "raising-other-app";
const OTHER_PROJECT = "raising-other-project";

beforeEach(async () => {
	await database.pool.query(
		`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES ($1, 'actor', $2, 'Raising', 'raising'),
			($3, 'actor', $4, 'Other', 'other')`,
		[APP, PROJECT, OTHER_APP, OTHER_PROJECT],
	);
});

function kysely(): Kysely<Database> {
	return database.db as unknown as Kysely<Database>;
}

function storeOver(db: Kysely<Database> = kysely()): PostgresCaseStore {
	return new PostgresCaseStore({
		projectId: PROJECT,
		actorUserId: "actor",
		ownerId: "actor",
		db,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

const textProperty = (name: string) => ({
	name,
	label: proseText(name),
	data_type: "text" as const,
});

const HOUSEHOLD: CaseType = {
	name: "household",
	properties: [textProperty("tags"), textProperty("code")],
};
const VISIT: CaseType = {
	name: "visit",
	parent_type: "household",
	properties: [textProperty("tags")],
};
const SCHEMAS = buildCaseTypeMap(buildSimpleBlueprint([HOUSEHOLD, VISIT], APP));

async function applySchemas(store: PostgresCaseStore): Promise<void> {
	for (const caseType of [HOUSEHOLD, VISIT])
		await store.applySchemaChange({
			appId: APP,
			caseType: caseType.name,
			caseTypeSchemas: SCHEMAS,
		});
}

const call = (fn: CallFunction, ...args: Expression[]): Expression => ({
	kind: "call",
	fn,
	args,
});
const text = (value: string): Expression => term(literal(value));
const number = (value: number): Expression => term(literal(value));

/** Whether a read answered (its row count) or failed for the reason given. */
async function outcome(
	read: Promise<readonly unknown[] | number>,
	reason: RegExp,
): Promise<string> {
	try {
		const answer = await read;
		return `answers ${typeof answer === "number" ? answer : answer.length}`;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return reason.test(message) ? "fails" : `fails otherwise: ${message}`;
	}
}

interface Family {
	readonly name: string;
	/** The value, as a column and a sort key. */
	readonly value: Expression;
	/** A filter that evaluates the value. */
	readonly condition: Expression;
	/** Core's failure, or none where Core answers every value. */
	readonly reason: RegExp | undefined;
}

/** One call of each device function family a value can make fail, with
 *  every argument decided before the query runs. */
const FAMILIES: readonly Family[] = [
	{
		name: "an argument read as text (count-selected of a number)",
		value: call("count-selected", number(5)),
		condition: gt(call("count-selected", number(5)), number(0)),
		reason: /reads this value as text/,
	},
	{
		name: "a selection's position (selected-at past its end)",
		value: call("selected-at", text("a b"), number(5)),
		condition: eq(call("selected-at", text("a b"), number(5)), text("a")),
		reason: /select element 5 of a list with only 2 elements/,
	},
	{
		name: "a sort by keys (sort-by over lists of two lengths)",
		value: call("sort-by", text("a b"), text("x")),
		condition: eq(call("sort-by", text("a b"), text("x")), text("a")),
		reason: /same length/,
	},
	{
		name: "a chunked join (join-chunked by zero)",
		value: call("join-chunked", text("-"), number(0), text("abcd")),
		condition: eq(
			call("join-chunked", text("-"), number(0), text("abcd")),
			text("a"),
		),
		reason: /zero chunk size/,
	},
	{
		name: "a checksum (checksum of letters)",
		value: call("checksum", text("verhoeff"), text("abc")),
		condition: eq(call("checksum", text("verhoeff"), text("abc")), text("1")),
		reason: /decimal digits/,
	},
	{
		name: "a compressed ID (id-compress with shared symbols)",
		value: call(
			"id-compress",
			number(5),
			text("AB"),
			text("A"),
			text("CD"),
			number(1),
		),
		condition: eq(
			call(
				"id-compress",
				number(5),
				text("AB"),
				text("A"),
				text("CD"),
				number(1),
			),
			text("A"),
		),
		reason: /overlap/,
	},
	{
		name: "a weighted checklist (weighted-checklist with no factor)",
		value: call("weighted-checklist", number(1), number(2)),
		condition: call("weighted-checklist", number(1), number(2)),
		reason: /at least one factor/,
	},
	{
		name: "a date read from text (date of a word)",
		value: dateCoerce(text("abc")),
		condition: eq(dateCoerce(text("abc")), term(dateLiteral("2026-01-01"))),
		reason: /could not be converted to a date/,
	},
	{
		// Core answers the U+0000 its JSON reader decodes; Postgres text cannot
		// hold it, so the store fails a list with a case and shows one with
		// none empty.
		name: "a JSON property (json-property of a \\u0000 escape)",
		value: call("json-property", text('{"a":"\\u0000"}'), text("a")),
		condition: eq(
			call("json-property", text('{"a":"\\u0000"}'), text("a")),
			text("x"),
		),
		reason: /null character not permitted/,
	},
	{
		name: "a failing call inside a function that answers every value (string-length of selected-at)",
		value: call("string-length", call("selected-at", text("a b"), number(5))),
		condition: eq(
			call("string-length", call("selected-at", text("a b"), number(5))),
			number(1),
		),
		reason: /select element 5 of a list with only 2 elements/,
	},
	{
		name: "a property compared with a failing call (code = selected-at past its end)",
		value: call("selected-at", text("a b"), number(5)),
		condition: eq(
			term(prop("household", "code")),
			call("selected-at", text("a b"), number(5)),
		),
		reason: /select element 5 of a list with only 2 elements/,
	},
	{
		name: "a failing call in a branch the case chooses (if the code is 123, count-selected of a number)",
		value: ifExpr(
			eq(term(prop("household", "code")), text("123")),
			call("count-selected", number(5)),
			number(0),
		),
		condition: eq(
			ifExpr(
				eq(term(prop("household", "code")), text("123")),
				call("count-selected", number(5)),
				number(0),
			),
			number(1),
		),
		reason: /reads this value as text/,
	},
	{
		name: "case math (log of a negative number answers NaN)",
		value: call("log", number(-1)),
		condition: eq(call("log", number(-1)), number(0)),
		reason: undefined,
	},
];

const VALUE_COLUMN = "11111111-1111-4111-8111-111111111111";

/** The four reads of one list: a column, a filter, a sort key and the
 *  filter's count. */
async function listOutcomes(
	family: Family,
	store: PostgresCaseStore,
): Promise<Record<"column" | "filter" | "sort" | "count", string>> {
	const base = {
		appId: APP,
		caseType: "household",
		reading: CASEDB_READING,
		caseTypeSchemas: SCHEMAS,
	};
	const sort: SortKey = {
		kind: "expression",
		expression: family.value,
		comparator: "text",
		direction: "asc",
		blanks: "last",
	};
	const reason = family.reason ?? /^$/;
	return {
		column: await outcome(
			store.query({
				...base,
				calculated: [
					{ uuid: VALUE_COLUMN, expression: family.value, deviceText: true },
				],
				limit: 50,
			}),
			reason,
		),
		filter: await outcome(
			store.query({ ...base, predicate: family.condition, limit: 50 }),
			reason,
		),
		sort: await outcome(
			store.query({ ...base, sort: [sort], limit: 50 }),
			reason,
		),
		count: await outcome(
			store.count({
				appId: APP,
				caseType: "household",
				reading: CASEDB_READING,
				caseTypeSchemas: SCHEMAS,
				predicate: family.condition,
			}),
			reason,
		),
	};
}

describe("when Postgres evaluates a call whose arguments are decided before the query runs", () => {
	it("folds an IMMUTABLE call while planning, runs a STABLE one before the first row where it is compared or tested, and runs a VOLATILE one only for a row", async () => {
		const client = await database.pool.connect();
		try {
			await client.query("CREATE TABLE probe_rows (p text)");
			for (const volatility of ["immutable", "stable", "volatile"]) {
				await client.query(
					`CREATE FUNCTION probe_value_${volatility}(n integer) RETURNS text
					LANGUAGE plpgsql ${volatility} AS $$
					BEGIN RAISE EXCEPTION 'probe % fails', n; END $$`,
				);
				await client.query(
					`CREATE FUNCTION probe_test_${volatility}(n integer) RETURNS boolean
					LANGUAGE plpgsql ${volatility} AS $$
					BEGIN RAISE EXCEPTION 'probe % fails', n; END $$`,
				);
			}
			const read = async (statement: string, values: unknown[] = []) => {
				try {
					const { rowCount } = await client.query(statement, values);
					return `answers ${rowCount}`;
				} catch {
					return "fails";
				}
			};
			const positions = async (volatility: string) => ({
				column: await read(
					`SELECT probe_value_${volatility}(1) FROM probe_rows`,
				),
				// A bound parameter is decided before the query runs too: the
				// unnamed statement node-postgres sends is planned with its value.
				"bound column": await read(
					`SELECT probe_value_${volatility}($1) FROM probe_rows`,
					[1],
				),
				comparison: await read(
					`SELECT p FROM probe_rows WHERE p = probe_value_${volatility}(1)`,
				),
				condition: await read(
					`SELECT p FROM probe_rows WHERE probe_test_${volatility}(1)`,
				),
				sort: await read(
					`SELECT p FROM probe_rows ORDER BY probe_value_${volatility}(1)`,
				),
				// A derived table's output nothing reads becomes a null
				// (remove_unused_subquery_outputs), so the subquery reads no row,
				// runs once as an InitPlan, and its value is a one-time filter.
				"subquery over an unread row": await read(
					`SELECT p FROM probe_rows WHERE (SELECT probe_test_${volatility}(1)
					FROM (SELECT probe_rows.p OFFSET 0) AS listed)`,
				),
				"subquery over a read row": await read(
					`SELECT p FROM probe_rows WHERE (SELECT probe_test_${volatility}(1)
					FROM (SELECT probe_rows.p AS id OFFSET 0) AS listed
					WHERE listed.id IS NOT NULL)`,
				),
			});
			const empty = {
				immutable: await positions("immutable"),
				stable: await positions("stable"),
				volatile: await positions("volatile"),
			};
			await client.query("INSERT INTO probe_rows VALUES ('row')");
			const withRow = {
				stable: await positions("stable"),
				volatile: await positions("volatile"),
			};
			expect({ empty, withRow }).toEqual({
				empty: {
					// eval_const_expressions folds it while planning.
					immutable: {
						column: "fails",
						"bound column": "fails",
						comparison: "fails",
						condition: "fails",
						sort: "fails",
						"subquery over an unread row": "fails",
						"subquery over a read row": "fails",
					},
					// Selectivity estimation evaluates the side compared with a
					// column (estimate_expression_value), and a condition with no
					// column is a one-time filter run before the first row.
					stable: {
						column: "answers 0",
						"bound column": "answers 0",
						comparison: "fails",
						condition: "fails",
						sort: "answers 0",
						"subquery over an unread row": "fails",
						"subquery over a read row": "answers 0",
					},
					volatile: {
						column: "answers 0",
						"bound column": "answers 0",
						comparison: "answers 0",
						condition: "answers 0",
						sort: "answers 0",
						"subquery over an unread row": "fails",
						"subquery over a read row": "answers 0",
					},
				},
				withRow: {
					stable: {
						column: "fails",
						"bound column": "fails",
						comparison: "fails",
						condition: "fails",
						sort: "fails",
						"subquery over an unread row": "fails",
						"subquery over a read row": "fails",
					},
					volatile: {
						column: "fails",
						"bound column": "fails",
						comparison: "fails",
						condition: "fails",
						sort: "fails",
						"subquery over an unread row": "fails",
						"subquery over a read row": "fails",
					},
				},
			});
		} finally {
			client.release();
		}
	});
});

describe("a case list holding a call that fails for every case", () => {
	for (const family of FAMILIES) {
		it(`is empty with no cases and ${family.reason ? "fails" : "answers"} with one: ${family.name}`, async () => {
			const store = storeOver();
			await applySchemas(store);
			const empty = await listOutcomes(family, store);
			await store.insert({
				appId: APP,
				row: {
					case_type: "household",
					case_name: "Ana",
					properties: { tags: "a b", code: "123" },
				},
			});
			const withCase = await listOutcomes(family, store);
			expect({ empty, withCase }).toEqual({
				empty: {
					column: "answers 0",
					filter: "answers 0",
					sort: "answers 0",
					count: "answers 0",
				},
				withCase: family.reason
					? { column: "fails", filter: "fails", sort: "fails", count: "fails" }
					: {
							column: "answers 1",
							filter: "answers 0",
							sort: "answers 1",
							count: "answers 0",
						},
			});
		});
	}
});

describe("a list's sort value, computed only for the cases the list holds", () => {
	const WORKER = "actor";
	const list = {
		appId: APP,
		caseType: "household",
		reading: CASEDB_READING,
		caseTypeSchemas: SCHEMAS,
		restoreScope: { ownerIds: [WORKER] },
	};
	/** A checksum of the code: fails for a code that is not digits. */
	const byChecksum = (input: Expression): SortKey[] => [
		{
			kind: "expression",
			expression: call("checksum", text("verhoeff"), input),
			comparator: "text",
			direction: "asc",
			blanks: "last",
		},
	];
	const byName: SortKey[] = [
		{
			kind: "expression",
			expression: term(prop("household", "case_name")),
			comparator: "text",
			direction: "asc",
			blanks: "last",
		},
	];

	async function household(id: string, owner: string, code: string) {
		await database.pool.query(
			`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
			VALUES ($1, $2, $3, $4, 'household', $1, jsonb_build_object('code', $5::text))`,
			[id, APP, PROJECT, owner, code],
		);
	}
	async function hold(id: string) {
		await database.pool.query(
			`INSERT INTO parked_case_values
			(app_id, case_id, case_type, property, original_value, reason, from_type, to_type)
			VALUES ($1, $2, 'household', 'code', '"abc"', 'retype', 'text', 'integer')`,
			[APP, id],
		);
	}

	/** The page, the page of named cases, the grouped page and a detail's
	 *  case rows of one list, each as the cases it shows or how it failed.
	 *  A Preview selection of the same list is held in
	 *  `previewSelectionSort.postgres.test.ts`, beside the worker's session. */
	async function reads(store: PostgresCaseStore, sort: SortKey[]) {
		const shown = async (read: Promise<readonly { case_id: string }[]>) => {
			try {
				return (await read).map((row) => row.case_id).sort();
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		};
		return {
			page: await shown(store.query({ ...list, sort, limit: 50 })),
			named: await shown(
				store.query({
					...list,
					sort,
					caseIds: ["shown-1", "shown-2", "held", "elsewhere"],
				}),
			),
			grouped: await shown(
				store
					.queryGrouped({
						...list,
						sort,
						indexIdentifier: "parent",
						groupOffset: 0,
						groupLimit: 10,
					})
					.then((page) => page.groups.flatMap((group) => group.rows)),
			),
			detail: await shown(
				store.readDetailCaseRows({
					selected: list,
					caseId: "shown-1",
					caseType: "household",
					source: {
						kind: "cases",
						source: "casedb",
						where: [eq({ kind: "case-row-type" }, literal("household"))],
					},
					calculated: [],
					related: [],
					sort,
					offset: 0,
					limit: 50,
				}),
			),
		};
	}

	beforeEach(async () => {
		// Another tenant's households fill the table, analysed, so the planner
		// expects many rows where the list holds none.
		await sql`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
			SELECT 'other-' || n, ${OTHER_APP}, ${OTHER_PROJECT}, 'actor', 'household', 'Other',
				jsonb_build_object('code', 'abc')
			FROM generate_series(1, 2000) AS n`.execute(kysely());
	});

	it("shows a list beside a held case and a case the restore leaves out whose values fail", async () => {
		const store = storeOver();
		await applySchemas(store);
		await household("shown-1", WORKER, "123");
		await household("shown-2", WORKER, "456");
		await household("held", WORKER, "abc");
		await hold("held");
		await household("elsewhere", "someone-else", "abc");
		await sql`ANALYZE cases`.execute(kysely());
		const expected = await reads(store, byName);
		expect(expected).toEqual({
			page: ["shown-1", "shown-2"],
			named: ["shown-1", "shown-2"],
			grouped: ["shown-1", "shown-2"],
			detail: ["shown-1", "shown-2"],
		});
		await expect(
			reads(store, byChecksum(term(prop("household", "code")))),
		).resolves.toEqual(expected);
	});

	it("answers an empty list sorted by a value that reads no case and fails", async () => {
		const store = storeOver();
		await applySchemas(store);
		await household("shown-1", WORKER, "123");
		await hold("shown-1");
		await household("elsewhere", "someone-else", "123");
		await sql`ANALYZE cases`.execute(kysely());
		await expect(reads(store, byChecksum(text("abc")))).resolves.toEqual({
			page: [],
			named: [],
			grouped: [],
			detail: [],
		});
	});
});

describe("a page's display columns, computed only for the cases the page holds", () => {
	const WORKER = "actor";
	const list = {
		appId: APP,
		caseType: "household",
		reading: CASEDB_READING,
		caseTypeSchemas: SCHEMAS,
		restoreScope: { ownerIds: [WORKER] },
	};
	/** A checksum of the code: fails for a code that is not digits. */
	const calculated = [
		{
			uuid: VALUE_COLUMN,
			expression: call(
				"checksum",
				text("verhoeff"),
				term(prop("household", "code")),
			),
			deviceText: true as const,
		},
	];
	const byName: SortKey[] = [
		{
			kind: "expression",
			expression: term(prop("household", "case_name")),
			comparator: "text",
			direction: "asc",
			blanks: "last",
		},
	];
	const detail = (window: { offset: number; limit: number }) => ({
		selected: list,
		caseId: "a-first",
		caseType: "household",
		source: {
			kind: "cases" as const,
			source: "casedb" as const,
			where: [eq({ kind: "case-row-type" }, literal("household"))],
		},
		calculated,
		related: [],
		sort: byName,
		...window,
	});
	/** Each row's ID and whether its checksum column holds a value. */
	const shown = (rows: readonly CaseRowWithCalculated[]) =>
		rows.map((row) => [
			row.case_id,
			typeof row.calculated[VALUE_COLUMN] === "string" &&
				row.calculated[VALUE_COLUMN] !== "",
		]);

	beforeEach(async () => {
		// Named and opened in one order, so the sort and the default order
		// agree: the case whose code is not digits comes last.
		for (const [index, [id, code]] of [
			["a-first", "123"],
			["b-second", "456"],
			["z-letters", "abc"],
		].entries())
			await database.pool.query(
				`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, opened_on, properties)
				VALUES ($1, $2, $3, $4, 'household', $1, timestamp '2026-01-01' + $5 * interval '1 day', jsonb_build_object('code', $6::text))`,
				[id, APP, PROJECT, WORKER, index, code],
			);
		await sql`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
			SELECT 'other-' || n, ${OTHER_APP}, ${OTHER_PROJECT}, 'actor', 'household', 'Other',
				jsonb_build_object('code', 'abc')
			FROM generate_series(1, 2000) AS n`.execute(kysely());
		await sql`ANALYZE cases`.execute(kysely());
	});

	it.each([
		["sorted", byName],
		["in the default order", undefined],
	] as const)(
		"leaves a failing column to the cases past the page, %s",
		async (_, sort) => {
			const store = storeOver();
			await applySchemas(store);
			const page = (window: { offset: number; limit: number }) =>
				store.query({
					...list,
					sort: sort && [...sort],
					calculated,
					...window,
				});
			expect(shown(await page({ offset: 0, limit: 2 }))).toEqual([
				["a-first", true],
				["b-second", true],
			]);
			expect(shown(await page({ offset: 1, limit: 1 }))).toEqual([
				["b-second", true],
			]);
			await expect(page({ offset: 1, limit: 2 })).rejects.toThrow(
				/decimal digits/,
			);
		},
	);

	it.each([
		["sorted", true],
		["in the default order", false],
	] as const)(
		"leaves a failing column to the cases before the page, %s",
		async (_, sorted) => {
			const store = storeOver();
			await applySchemas(store);
			// The letters come first in either order.
			await database.pool.query(
				`UPDATE cases SET opened_on = timestamp '2025-12-31' WHERE case_id = 'z-letters'`,
			);
			const rows = await store.query({
				...list,
				...(sorted && {
					sort: [{ ...(byName[0] as SortKey), direction: "desc" as const }],
				}),
				calculated,
				offset: 1,
				limit: 2,
			});
			expect(shown(rows)).toEqual(
				sorted
					? [
							["b-second", true],
							["a-first", true],
						]
					: [
							["a-first", true],
							["b-second", true],
						],
			);
		},
	);

	it("leaves a failing column to the cases before a callout's page", async () => {
		const store = storeOver();
		await applySchemas(store);
		// The callout's own order: the letters first.
		const matched = await store.queryAndroidCalloutMatches(
			{ ...list, calculated, offset: 1, limit: 2 },
			{ kind: "record-id" },
			new Map([
				["z-letters", "1"],
				["a-first", "2"],
				["b-second", "3"],
			]),
		);
		expect(shown(matched.rows)).toEqual([
			["a-first", true],
			["b-second", true],
		]);
	});

	// Which shape each kind of read takes, from the statement the store
	// sends: a window of the list computes its display columns around the
	// page (`) as "c"`, the page under the case's alias), and a read that
	// shows every row keeps one level.
	it.each([
		["a list page", { limit: 2, offset: 2 }, "page"],
		["a first page", { limit: 2 }, "page"],
		["rows skipped with no limit", { offset: 1 }, "page"],
		[
			"a Search result read with no limit (offset 0)",
			{ offset: 0 },
			"one level",
		],
		["a read of named cases", {}, "one level"],
	] as const)("%s takes the %s shape", async (_, window, shape) => {
		const sent: string[] = [];
		const db = new Kysely<Database>({
			dialect: new PostgresDialect({
				// The harness owns the pool; this handle only borrows it.
				pool: {
					connect: () => (database.pool as unknown as PostgresPool).connect(),
					end: async () => {},
					options: (database.pool as unknown as PostgresPool).options,
				},
			}),
			log: (event) => {
				if (event.level === "query") sent.push(event.query.sql);
			},
		});
		try {
			const store = storeOver(db);
			await applySchemas(store);
			for (const sort of [byName, undefined]) {
				sent.length = 0;
				await store.query({
					...list,
					...window,
					sort: sort && [...sort],
					calculated: [
						{
							uuid: VALUE_COLUMN,
							expression: term(prop("household", "code")),
							deviceText: true,
						},
					],
				});
				const read = sent.find((statement) =>
					statement.includes(`__nova_calc__${VALUE_COLUMN}`),
				);
				expect(
					read !== undefined && /\) as "c"(?: order by [\s\S]*)?$/.test(read)
						? "page"
						: "one level",
					`${sort ? "sorted" : "unsorted"}: ${read}`,
				).toBe(shape);
			}
		} finally {
			await db.destroy();
		}
	});

	it("leaves a failing column to the groups past a grouped page", async () => {
		const store = storeOver();
		await applySchemas(store);
		await database.pool.query(
			`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
			SELECT id, village, 'village', 'parent', 'child', 1
			FROM (VALUES ('a-first', 'big'), ('b-second', 'big'), ('z-letters', 'small'))
				AS edge(id, village)`,
		);
		const grouped = (groupOffset: number) =>
			store.queryGrouped({
				...list,
				sort: byName,
				calculated,
				indexIdentifier: "parent",
				groupOffset,
				groupLimit: 1,
			});
		const page = await grouped(0);
		expect(page.groups.map((group) => [group.key, shown(group.rows)])).toEqual([
			[
				"big",
				[
					["a-first", true],
					["b-second", true],
				],
			],
		]);
		expect([page.totalGroups, page.totalRows]).toEqual([2, 3]);
		await expect(grouped(1)).rejects.toThrow(/decimal digits/);
	});

	// The device's own submitted cases are CTEs that shadow the case tables.
	// The page beneath a detail's display columns names them, and the query
	// around it declares them again, so the sort, the page and the column all
	// read the device's copy.
	it("reads a detail's page through the cases the device submitted", async () => {
		const store = storeOver();
		await applySchemas(store);
		const device = await store.readCaseDatabasePatch({
			appId: APP,
			caseIds: ["a-first"],
		});
		const rows = await store.readDetailCaseRows({
			...detail({ offset: 0, limit: 2 }),
			selected: {
				...list,
				deviceCasePatch: {
					...device,
					rows: device.rows.map((row) => ({
						...row,
						case_name: "Local before syncing",
					})),
				},
			},
			calculated: [
				{
					uuid: VALUE_COLUMN,
					expression: term(prop("household", "case_name")),
					deviceText: true,
				},
			],
		});
		expect(
			rows.map((row) => [row.case_id, row.calculated[VALUE_COLUMN]]),
		).toEqual([
			["b-second", "b-second"],
			["a-first", "Local before syncing"],
		]);
	});

	it("leaves a failing column to the cases past a detail's page", async () => {
		const store = storeOver();
		await applySchemas(store);
		expect(
			shown(await store.readDetailCaseRows(detail({ offset: 0, limit: 2 }))),
		).toEqual([
			["a-first", true],
			["b-second", true],
		]);
		await expect(
			store.readDetailCaseRows(detail({ offset: 2, limit: 1 })),
		).rejects.toThrow(/decimal digits/);
	});
});

describe("pages of cases that share a sort value", () => {
	const WORKER = "actor";
	const COUNT = 60;
	const list = {
		appId: APP,
		caseType: "household",
		reading: CASEDB_READING,
		caseTypeSchemas: SCHEMAS,
		restoreScope: { ownerIds: [WORKER] },
	};
	const byCode: SortKey[] = [
		{
			kind: "expression",
			expression: term(prop("household", "code")),
			comparator: "text",
			direction: "asc",
			blanks: "last",
		},
	];

	beforeEach(async () => {
		// One code for every household, each under a village of its own, all
		// opened at one moment: only the case ID tells them apart.
		await database.pool.query(
			`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, opened_on, properties)
			SELECT 'tie-' || md5(n::text), $1, $2, $3, 'household', 'Tie ' || n, timestamp '2026-01-01', '{"code": "5"}'::jsonb
			FROM generate_series(1, $4::int) AS n`,
			[APP, PROJECT, WORKER, COUNT],
		);
		await database.pool.query(
			`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
			SELECT case_id, 'village-' || case_id, 'village', 'parent', 'child', 1
			FROM cases WHERE app_id = $1`,
			[APP],
		);
		await sql`ANALYZE cases`.execute(kysely());
	});

	it("shows each case on exactly one page", async () => {
		const store = storeOver();
		await applySchemas(store);
		const seen: string[] = [];
		for (let offset = 0; offset < COUNT; offset += 7)
			for (const row of await store.query({
				...list,
				sort: byCode,
				offset,
				limit: 7,
			}))
				seen.push(row.case_id);
		expect(seen).toHaveLength(COUNT);
		expect(new Set(seen).size).toBe(COUNT);
		expect(seen).toEqual([...seen].sort());
	});

	it("shows each group on exactly one grouped page", async () => {
		const store = storeOver();
		await applySchemas(store);
		const seen: string[] = [];
		for (let groupOffset = 0; groupOffset < COUNT; groupOffset += 7)
			for (const group of (
				await store.queryGrouped({
					...list,
					sort: byCode,
					indexIdentifier: "parent",
					groupOffset,
					groupLimit: 7,
				})
			).groups)
				seen.push(...group.rows.map((row) => row.case_id));
		expect(seen).toHaveLength(COUNT);
		expect(new Set(seen).size).toBe(COUNT);
		expect(seen).toEqual([...seen].sort());
	});
});

describe("the device functions a value can make fail", () => {
	async function functionOids(): Promise<Map<string, string>> {
		const { rows } = await database.pool.query<{
			signature: string;
			oid: string;
		}>(
			`SELECT p.oid::text AS oid,
				p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature
			FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE n.nspname = 'public' AND p.proname LIKE 'nova\\_device\\_%'`,
		);
		return new Map(rows.map((row) => [row.signature, row.oid]));
	}

	/** `pg_get_function_identity_arguments` spells each argument with its name. */
	function unnamed(signature: string): string {
		return signature.replace(/\((.*)\)$/, (_, list: string) =>
			list === ""
				? "()"
				: `(${list
						.split(", ")
						.map((argument) => argument.replace(/^\w+ /, ""))
						.join(", ")})`,
		);
	}

	it("are evaluated only for a row, and every other device function is folded", async () => {
		const { rows } = await database.pool.query<{
			signature: string;
			volatility: string;
		}>(
			`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature,
				p.provolatile AS volatility
			FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE n.nspname = 'public'
				AND (p.proname LIKE 'nova\\_device\\_%' OR p.proname = 'nova_case_math')`,
		);
		const raising = new Set<string>(RAISING_DEVICE_FUNCTIONS);
		const held = Object.fromEntries(
			rows.map(({ signature, volatility }) => [unnamed(signature), volatility]),
		);
		expect(held).toEqual(
			Object.fromEntries(
				Object.keys(held).map((signature) => [
					signature,
					raising.has(signature) ? "v" : "i",
				]),
			),
		);
		for (const signature of raising) expect(held).toHaveProperty([signature]);
	});

	it("are used by no index, constraint or generated column", async () => {
		const oids = await functionOids();
		const raising = [...oids]
			.filter(([signature]) =>
				(RAISING_DEVICE_FUNCTIONS as readonly string[]).includes(
					unnamed(signature),
				),
			)
			.map(([, oid]) => oid);
		expect(raising).toHaveLength(RAISING_DEVICE_FUNCTIONS.length);
		const { rows } = await database.pool.query(
			`SELECT classid::regclass::text AS catalog, objid
			FROM pg_depend
			WHERE refclassid = 'pg_proc'::regclass
				AND refobjid = ANY($1::oid[])
				AND classid IN ('pg_class'::regclass, 'pg_constraint'::regclass, 'pg_attrdef'::regclass)`,
			[raising],
		);
		expect(rows).toEqual([]);
	});
});

interface PlanNode {
	readonly "Node Type": string;
	readonly "Relation Name"?: string;
	readonly "Index Name"?: string;
	readonly "Parent Relationship"?: string;
	readonly "Subplan Name"?: string;
	readonly Plans?: readonly PlanNode[];
}

/** Each node of a plan, indented, with the relation and index it reads. */
function planOutline(node: PlanNode, depth = 0): string[] {
	const reads = [
		node["Subplan Name"],
		node["Index Name"] && `using ${node["Index Name"]}`,
		node["Relation Name"] && `on ${node["Relation Name"]}`,
	]
		.filter(Boolean)
		.join(" ");
	return [
		`${"  ".repeat(depth)}${node["Node Type"]}${reads ? ` ${reads}` : ""}`,
		...(node.Plans ?? []).flatMap((child) => planOutline(child, depth + 1)),
	];
}

describe("the store's list read with every failing device function evaluated per row", () => {
	it("keeps the index scans it uses when those functions are folded", async () => {
		const statements: CompiledQuery[] = [];
		const logged = new Kysely<Database>({
			dialect: new PostgresDialect({
				pool: database.pool as unknown as PostgresPool,
			}),
			log: (event) => {
				if (event.level === "query") statements.push(event.query);
			},
		});
		const store = storeOver(logged);
		await applySchemas(store);
		// Another tenant's cases fill the table, so a read that loses its
		// tenant index scans all of them.
		await sql`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
			SELECT 'other-' || n, ${OTHER_APP}, ${OTHER_PROJECT}, 'actor',
				CASE WHEN n % 2 = 0 THEN 'household' ELSE 'visit' END, 'Other',
				jsonb_build_object('tags', 'a b', 'code', '123')
			FROM generate_series(1, 20000) AS n`.execute(kysely());
		await sql`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
			SELECT kind || '-' || n, ${APP}, ${PROJECT}, 'actor', kind, kind || ' ' || n,
				jsonb_build_object('tags', 'a b', 'code', (100 + n)::text)
			FROM generate_series(1, 200) AS n, (VALUES ('household'), ('visit')) AS kinds(kind)`.execute(
			kysely(),
		);
		await sql`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
			SELECT 'visit-' || n, 'household-' || n, 'household', 'parent', 'child', 1
			FROM generate_series(1, 200) AS n`.execute(kysely());
		// The other tenant's visits name their households too, so a per-case
		// read of the related visits that scans the index table scans all of them.
		await sql`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
			SELECT 'other-' || n, 'other-' || (n + 1), 'household', 'parent', 'child', 1
			FROM generate_series(1, 19999, 2) AS n`.execute(kysely());
		await sql`ANALYZE cases`.execute(kysely());
		await sql`ANALYZE case_indices`.execute(kysely());

		// Inside `exists`, a property reads the related case.
		const childTags = term(prop("visit", "tags"));
		const readList = () =>
			store.query({
				appId: APP,
				caseType: "household",
				reading: CASEDB_READING,
				caseTypeSchemas: SCHEMAS,
				// The second condition reads no case, so it runs per listed case
				// inside a subquery rather than once before the first row.
				predicate: and(
					exists(
						subcasePath("parent", "visit"),
						eq(call("selected-at", childTags, number(0)), text("a")),
					),
					eq(dateCoerce(text("2026-01-01")), term(dateLiteral("2026-01-01"))),
				),
				calculated: [
					{
						uuid: VALUE_COLUMN,
						expression: call(
							"join-chunked",
							text("-"),
							number(1),
							term(prop("household", "tags")),
						),
						deviceText: true,
					},
				],
				sort: [
					{
						kind: "expression",
						expression: call(
							"checksum",
							text("verhoeff"),
							term(prop("household", "code")),
						),
						comparator: "text",
						direction: "asc",
						blanks: "last",
					},
				],
				limit: 50,
			});

		const planWith = async (volatility: "VOLATILE" | "IMMUTABLE") => {
			for (const fn of RAISING_DEVICE_FUNCTIONS)
				await database.pool.query(`ALTER FUNCTION public.${fn} ${volatility}`);
			statements.length = 0;
			const rows = await readList();
			const read = statements.find(
				(statement) =>
					statement.sql.includes("nova_device_select_at") &&
					statement.sql.includes("nova_device_verhoeff"),
			);
			if (read === undefined)
				throw new Error("The list read was not among the logged statements.");
			const { rows: plan } = await database.pool.query<{
				"QUERY PLAN": readonly [{ Plan: PlanNode }];
			}>(`EXPLAIN (FORMAT JSON) ${read.sql}`, [...read.parameters]);
			const [root] = plan[0]["QUERY PLAN"];
			return { rows: rows.length, outline: planOutline(root.Plan) };
		};

		const perRow = await planWith("VOLATILE");
		const folded = await planWith("IMMUTABLE");
		console.log(
			[
				"List read, failing device functions VOLATILE:",
				...perRow.outline,
				"",
				"List read, failing device functions IMMUTABLE:",
				...folded.outline,
			].join("\n"),
		);
		expect(perRow.rows).toBe(50);
		expect(folded.rows).toBe(50);
		// The cases table holds every tenant's rows: the read reaches the
		// listed tenant's cases through its tenant index and never scans the
		// table. A per-row function inside `exists` keeps the relation from
		// becoming a semi-join, so the related cases are reached per listed
		// case through the primary key and the index table's indexes.
		const scansOfCases = (outline: readonly string[]) =>
			outline.filter((line) => /^\s*Seq Scan\b.* on cases$/.test(line)).length;
		const tenantIndexReads = (outline: readonly string[]) =>
			outline.some((line) => /cases_project_app_\w*idx/.test(line));
		expect(scansOfCases(folded.outline)).toBe(0);
		expect(tenantIndexReads(folded.outline)).toBe(true);
		expect(scansOfCases(perRow.outline)).toBe(0);
		expect(tenantIndexReads(perRow.outline)).toBe(true);
		// Per listed case, its related visits are reached through an index.
		expect(
			perRow.outline.filter((line) =>
				/^\s*Seq Scan\b.* on case_indices$/.test(line),
			),
		).toEqual([]);
	});
});
