// A case list whose filter draws `random()`, read through the production
// compiler and the store's list read.
//
// CommCare tests each case of a list with a fresh draw as the list loads:
// the filter is a predicate of the case nodeset, and `XPathRandomFunc`
// draws a new value in [0, 1) each time it is evaluated (nothing caches it,
// `rootExpressionTypeIsCacheable` is false). Preview reads the list from the
// store, so the store draws once per listed case, and again on every read:
// a list's page and its count are separate reads and need not agree, as
// they need not on a device that loads the list again.
//
// Plausible failures: the draw made once for the whole read (Postgres runs a
// subquery that reads nothing of the row once, as an InitPlan), which keeps
// every case or none; or a draw outside [0, 1).

import {
	type CompiledQuery,
	Kysely,
	PostgresDialect,
	type PostgresPool,
} from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import {
	arith,
	coalesce,
	concat,
	dateCoerce,
	double,
	eq,
	gt,
	ifExpr,
	isIn,
	literal,
	lt,
	prop,
	qualifiedLiteral,
	switchCase,
	switchExpr,
	term,
	within,
} from "@/lib/domain/expression/builders";
import { needsCaseDatumNodeTest } from "@/lib/domain/expression/caseDatumNodeTest";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import type { Expression } from "@/lib/domain/expression/types";
import { PREVIEW_UUID_LENGTH_LIMIT } from "@/lib/domain/expression/vocabulary/uuidLength";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import { isInvalidDistanceCenterError } from "../../sql/compileCaseDistance";
import type { Database } from "../../sql/database";
import { SLEEP_NEGATIVE } from "../../sql/sleepWait";
import { isUuidLengthOverLimitError } from "../../sql/uuidLength";
import { buildCaseTypeMap, type QueryArgs, type SortKey } from "../../store";
import { PostgresCaseStore } from "../store";

const database = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "volatile_filter_",
});

const APP = "volatile-app";
const PROJECT = "volatile-project";
const CASES = 40;

beforeEach(async () => {
	await database.pool.query(
		`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES ($1, 'actor', $2, 'Volatile', 'volatile')`,
		[APP, PROJECT],
	);
});

const HOUSEHOLD: CaseType = {
	name: "household",
	properties: [
		{ name: "code", label: proseText("code"), data_type: "text" },
		{ name: "visit_at", label: proseText("Visit"), data_type: "datetime" },
		{ name: "home", label: proseText("Home"), data_type: "geopoint" },
		{ name: "colors", label: proseText("Colors"), data_type: "multi_select" },
		{ name: "shapes", label: proseText("Shapes"), data_type: "multi_select" },
	],
};
const SCHEMAS = buildCaseTypeMap(buildSimpleBlueprint([HOUSEHOLD], APP));

async function seededStore(): Promise<PostgresCaseStore> {
	const store = new PostgresCaseStore({
		projectId: PROJECT,
		actorUserId: "actor",
		ownerId: "actor",
		db: database.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	await store.applySchemaChange({
		appId: APP,
		caseType: HOUSEHOLD.name,
		caseTypeSchemas: SCHEMAS,
	});
	for (let index = 0; index < CASES; index += 1)
		await store.insert({
			appId: APP,
			row: {
				case_type: HOUSEHOLD.name,
				case_name: `Household ${index}`,
				// About 5.6 km east of `0 0`.
				properties: {
					code: String(index),
					home: "0 0.05 0 0",
					colors: ["red"],
					shapes: ["square"],
				},
			},
		});
	return store;
}

const RANDOM: Expression = { kind: "call", fn: "random", args: [] };
const number = (value: number): Expression => term(literal(value));

const base = {
	appId: APP,
	caseType: HOUSEHOLD.name,
	reading: CASEDB_READING,
	caseTypeSchemas: SCHEMAS,
};

/**
 * A list filter as Preview's list read sends it to the store
 * (`caseDataBindingHelpers.ts`, `needsCaseDatumNodeTest`): a test that is not
 * always a Boolean, or that reads positions or held-value conversions, is the
 * case datum's node test (`compileCaseDatumNodeTest`, in the ranked read);
 * any other shares the read's WHERE clause (`compilePredicate`).
 */
function filtered(
	filter: Expression,
): { datumNodeTest: Expression } | { predicate: Expression } {
	return needsCaseDatumNodeTest(filter)
		? { datumNodeTest: filter }
		: { predicate: filter };
}

/** The IDs one read of the list filtered by `filter` holds, sorted. */
async function listed(
	store: PostgresCaseStore,
	filter: Expression,
): Promise<string[]> {
	const rows = await store.query({
		...base,
		...filtered(filter),
		limit: CASES + 10,
	});
	return rows.map((row) => row.case_id).sort();
}

describe("a case list filter that draws random()", () => {
	it("draws once for each case on each read, in [0, 1)", async () => {
		const store = await seededStore();
		const all = await listed(store, gt(number(1), number(0)));
		expect(all).toHaveLength(CASES);
		// Every draw is below 1 and none below 0.
		expect(await listed(store, lt(RANDOM, number(1)))).toEqual(all);
		expect(await listed(store, lt(RANDOM, number(0)))).toEqual([]);
		// One draw for the whole read keeps all 40 cases or none: the chance a
		// read of 40 fair draws does is 2 in 2^40, and the chance that five reads
		// keep the same cases is 2^-160.
		const reads: string[][] = [];
		for (let read = 0; read < 5; read += 1) {
			const kept = await listed(store, gt(RANDOM, number(0.5)));
			expect(kept.every((id) => all.includes(id))).toBe(true);
			expect(kept.length).toBeGreaterThan(0);
			expect(kept.length).toBeLessThan(CASES);
			reads.push(kept);
		}
		expect(new Set(reads.map((kept) => kept.join())).size).toBeGreaterThan(1);
		// The count is a read of its own and draws again.
		const counts: number[] = [];
		for (let read = 0; read < 5; read += 1)
			counts.push(
				await store.count({
					appId: APP,
					caseType: HOUSEHOLD.name,
					reading: CASEDB_READING,
					caseTypeSchemas: SCHEMAS,
					...filtered(gt(RANDOM, number(0.5))),
				}),
			);
		expect(counts.every((count) => count > 0 && count < CASES)).toBe(true);
	});
});

const UUID: Expression = { kind: "call", fn: "uuid", args: [] };
const length = (value: Expression): Expression => ({
	kind: "call",
	fn: "string-length",
	args: [value],
});

// `uuid()` names a new identifier each time Core evaluates it
// (`XPathUuidFunc.evalBody`), never blank: a filter that reads one keeps the
// cases its test of a fresh identifier passes. The plausible failure: a read
// the store cannot compile, or a blank identifier that keeps no case.
describe("a case list filter that reads uuid()", () => {
	it("keeps every case whose test of a fresh identifier passes", async () => {
		const store = await seededStore();
		const all = await listed(store, gt(number(1), number(0)));
		expect(await listed(store, gt(length(UUID), number(0)))).toEqual(all);
		expect(
			await listed(store, {
				kind: "eq",
				left: length({ kind: "call", fn: "uuid", args: [number(8)] }),
				right: number(8),
			}),
		).toEqual(all);
		expect(
			await listed(store, {
				kind: "eq",
				left: UUID,
				right: term(literal("")),
			}),
		).toEqual([]);
	});

	// `uuid(n)` and a slice of `uuid()` or `uuid(n)` are drawn per case too.
	// The plausible failure: the draw made once for the whole read (a subquery
	// that reads nothing of the row is an InitPlan), which keeps every case or
	// none. A test that passes for 18 of Core's 36 upper-case base-36
	// characters keeps about half of 40 cases on each read, and a different
	// half each time; for the first, lower-case hexadecimal character of
	// `uuid()` (`PropertyUtils.genUUID`) it passes for the 10 digits of 16.
	it.each([
		[
			"substr(uuid(), 0, 1)",
			{
				kind: "call",
				fn: "substr",
				args: [UUID, number(0), number(1)],
			},
		],
		["uuid(1)", { kind: "call", fn: "uuid", args: [number(1)] }],
		[
			"substr(uuid(8), 0, 1)",
			{
				kind: "call",
				fn: "substr",
				args: [
					{ kind: "call", fn: "uuid", args: [number(8)] },
					number(0),
					number(1),
				],
			},
		],
	] satisfies [string, Expression][])(
		"draws %s again for each case on each read",
		async (_name, drawn) => {
			const store = await seededStore();
			const all = await listed(store, gt(number(1), number(0)));
			const half: Expression = {
				kind: "call",
				fn: "contains",
				args: [term(literal("0123456789ABCDEFGH")), drawn],
			};
			const reads: string[][] = [];
			for (let read = 0; read < 5; read += 1) {
				const kept = await listed(store, half);
				expect(kept.every((id) => all.includes(id))).toBe(true);
				expect(kept.length).toBeGreaterThan(0);
				expect(kept.length).toBeLessThan(CASES);
				reads.push(kept);
			}
			expect(new Set(reads.map((kept) => kept.join())).size).toBeGreaterThan(1);
		},
	);
});

// `in` and `between` read their left side in each arm: the wire prints it in
// each (`random() >= 0.6 and random() <= 0.4`, `uuid(1) = '0' or uuid(1) =
// '1' or ...`), and Core draws again each time it evaluates a call. The
// plausible failure: the store compiles the left side once for all the arms
// (`compileSharingOperands`), so one draw decides every arm.
describe("in and between over a draw", () => {
	it("draws the left side of a range again for each bound", async () => {
		const store = await seededStore();
		// A range no one number falls in keeps a case only where the first
		// draw is at least 0.6 and the second at most 0.4 (0.16 each case). One
		// draw for both bounds keeps none; the chance that 200 checks of two
		// draws keep none is below 10^-15.
		let kept = 0;
		for (let read = 0; read < 5; read += 1)
			kept += (
				await listed(store, {
					kind: "between",
					left: RANDOM,
					lower: number(0.6),
					upper: number(0.4),
					lowerInclusive: true,
					upperInclusive: true,
				})
			).length;
		expect(kept).toBeGreaterThan(0);
	});

	it("draws the left side of a list of values again for each value", async () => {
		const store = await seededStore();
		const all = await listed(store, gt(number(1), number(0)));
		// Every character `uuid(1)` can draw is listed: one draw for all 36
		// equalities keeps every case, and 36 draws keep a case with chance
		// 1 - (35/36)^36, about 0.64, so a read keeps all 40 with chance below
		// 10^-7.
		const characters = [..."0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
		const [first, ...rest] = characters.map((character) => literal(character));
		for (let read = 0; read < 5; read += 1) {
			const kept = await listed(
				store,
				isIn({ kind: "call", fn: "uuid", args: [number(1)] }, first, ...rest),
			);
			expect(kept.every((id) => all.includes(id))).toBe(true);
			expect(kept.length).toBeLessThan(CASES);
		}
	});
});

// A calculated sort that draws: Core works out each entity's sort value once
// as the list loads (`NodeEntityFactory.getEntity`) and sorts by it, drawing
// afresh on each load, and Formplayer loads the list again on each request.
// The store computes each sort key once per listed row on each read
// (`sortKeys.ts::sortedBy`), so each read is a new order of every case and a
// page is a window of that read's order. Plausible failures: one draw for the
// whole read (an InitPlan), which leaves the list in its tie-break order on
// every read; or a read that loses or repeats a case.
describe("a case list ordered by a draw", () => {
	it.each([
		["random()", RANDOM, "decimal"],
		["uuid()", UUID, "text"],
	] as const)(
		"orders every case by a fresh %s on each read",
		async (_name, drawn, comparator) => {
			const store = await seededStore();
			const all = await listed(store, gt(number(1), number(0)));
			const orders: string[][] = [];
			for (let read = 0; read < 5; read += 1) {
				const rows = await store.query({
					...base,
					sort: [
						{
							kind: "expression",
							expression: drawn,
							comparator,
							direction: "asc",
							blanks: "first",
						},
					],
					limit: CASES + 10,
				});
				const order = rows.map((row) => row.case_id);
				expect([...order].sort()).toEqual(all);
				orders.push(order);
			}
			// Five reads of 40 cases in one order by chance: below 40!^-4.
			expect(new Set(orders.map((order) => order.join())).size).toBeGreaterThan(
				1,
			);
		},
	);
});

// `uuid(n)` costs work that grows with `n` for every case it is read for
// (Core builds the identifier one character at a time,
// `PropertyUtils.java::genGUID`). The store makes identifiers of up to
// `PREVIEW_UUID_LENGTH_LIMIT` characters and stops a longer one with an
// error Preview turns into its own sentence. Plausible failures: no bound
// (the read builds two billion rows per case), a bound checked before any
// row (a list with no cases fails), or a bound off by one.
describe("a case list filter that reads a long uuid(n)", () => {
	const longest = (n: number): Expression => ({
		kind: "eq",
		left: length({ kind: "call", fn: "uuid", args: [number(n)] }),
		right: number(n),
	});

	it("makes the longest identifier and stops past it, only for a case", async () => {
		const emptyStore = new PostgresCaseStore({
			projectId: PROJECT,
			actorUserId: "actor",
			ownerId: "actor",
			db: database.db as unknown as Kysely<Database>,
			sampleGenerator: new HeuristicCaseGenerator(),
		});
		await emptyStore.applySchemaChange({
			appId: APP,
			caseType: HOUSEHOLD.name,
			caseTypeSchemas: SCHEMAS,
		});
		expect(
			await listed(emptyStore, longest(PREVIEW_UUID_LENGTH_LIMIT + 1)),
		).toEqual([]);
		const store = await seededStore();
		const all = await listed(store, gt(number(1), number(0)));
		expect(await listed(store, longest(PREVIEW_UUID_LENGTH_LIMIT))).toEqual(
			all,
		);
		const failure = await listed(
			store,
			longest(PREVIEW_UUID_LENGTH_LIMIT + 1),
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(isUuidLengthOverLimitError(failure)).toBe(true);
		const huge = await listed(store, longest(2_000_000_000)).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(isUuidLengthOverLimitError(huge)).toBe(true);
	});
});

// `sleep(ms, value)` in a list's filter and calculated sort. Core evaluates
// both arguments, waits `FunctionUtils.toInt(ms).intValue()` milliseconds and
// returns `value` (`XPathSleepFunc.evalBody`), once for each case a filter
// tests and once for each case's sort value; `Thread.sleep` throws for a
// negative wait. The store gives `value` without waiting, since its lists run
// in the database every Project shares (`compileExpression.ts::compileSleep`).
// A filter whose root is `sleep(...)` is no Boolean test, so Preview sends it
// as the case datum's node test; one under a comparison shares the WHERE
// clause. `listed` routes each as Preview does, and each case below states
// which route it takes.
// Plausible failures: a wait in the database (`pg_sleep`), which a read of 40
// cases at ten seconds each would show; a value other than `value`; a wait
// read as Postgres reads it rather than as Core's `toInt` (a blank, text or NaN
// wait is 0, a fraction toward zero, -0.5 is no negative wait); a negative
// wait that passes, or one that fails a read of no cases; a sort value that
// is not the text the device reads for `value`.
describe("a case list that calls sleep()", () => {
	const code = term(prop(HOUSEHOLD.name, "code"));
	const sleep = (wait: Expression, value: Expression): Expression => ({
		kind: "call",
		fn: "sleep",
		args: [wait, value],
	});
	const three = eq(code, term(literal("3")));
	/** Ten seconds a case: a device waits 400 seconds to list these 40. */
	const LONG = number(10_000);
	/** A read that waited even once took ten seconds; one that never waits
	 *  takes well under one. */
	const NO_WAIT_MS = 5_000;

	async function timed<T>(read: () => Promise<T>): Promise<T> {
		const started = performance.now();
		const value = await read();
		expect(performance.now() - started).toBeLessThan(NO_WAIT_MS);
		return value;
	}

	function emptyStore(
		db = database.db as unknown as Kysely<Database>,
	): Promise<PostgresCaseStore> {
		const store = new PostgresCaseStore({
			projectId: PROJECT,
			actorUserId: "actor",
			ownerId: "actor",
			db,
			sampleGenerator: new HeuristicCaseGenerator(),
		});
		return store
			.applySchemaChange({
				appId: APP,
				caseType: HOUSEHOLD.name,
				caseTypeSchemas: SCHEMAS,
			})
			.then(() => store);
	}

	// This fixture owns one Postgres session. Replay the same draws without
	// assuming a particular seed produces any particular sequence.
	const resetDraws = () => database.pool.query("select setseed(0.31)");
	const draw = async () =>
		(await database.pool.query<{ value: number }>("select random() as value"))
			.rows[0].value;
	const calculation = async (
		store: PostgresCaseStore,
		expression: Expression,
		bindings?: QueryArgs["bindings"],
		deferredWait?: true,
	) => {
		const [row] = await store.query({
			...base,
			reading: SEARCH_READING,
			bindings,
			filterBeforeSort: deferredWait,
			sort: [
				{
					kind: "expression",
					expression,
					comparator: "text",
					direction: "asc",
					blanks: "first",
					orderCalculation: { uuid: "key", deferredWait },
				},
			],
			limit: 1,
		});
		return row.calculated.key;
	};

	it("does not multiply deterministic waits inside a text wrapper", async () => {
		const store = await emptyStore();
		await store.insert({
			appId: APP,
			row: {
				case_type: HOUSEHOLD.name,
				case_name: "Family",
				properties: { code: "12" },
			},
		});
		await resetDraws();
		for (let i = 0; i < 4; i++) await draw();
		const next = await draw();
		for (const wait of [term(literal("0")), code]) {
			let value: Expression = concat(
				term(literal("ID")),
				sleep(wait, { kind: "call", fn: "uuid", args: [number(4)] }),
			);
			for (let i = 0; i < 6; i++) value = coalesce(term(literal("")), value);
			await resetDraws();
			expect(await calculation(store, value)).toMatch(/^ID[0-9A-Z]{4}$/);
			expect(await draw()).toBe(next);
		}
	});

	it("uses the runtime epoch for numeric waits on dates and date text", async () => {
		const store = await emptyStore();
		await store.insert({
			appId: APP,
			row: {
				case_type: HOUSEHOLD.name,
				case_name: "2026-01-01",
				properties: {},
			},
		});
		const name = term(prop(HOUSEHOLD.name, "case_name"));
		const epochDay = term(literal("1970-01-01"));
		// Midnight on the first day in UTC+13 rounds to -1 from the JVM's
		// UTC epoch, and 0 from the local epoch. Auckland January 2026 uses
		// that same offset. The day number is 20453 or 20454 respectively.
		for (const [viewerTimeZone, duration] of [
			["Etc/GMT-13", epochDay],
			["Etc/GMT-13", dateCoerce(epochDay)],
			["Pacific/Auckland", arith("-", double(name), number(20454))],
		] as const) {
			const key = sleep(duration, name);
			expect(
				await calculation(store, key, {
					viewerTimeZone,
					dayNumberEpoch: "device-zone",
				}),
			).toBe("2026-01-01");
			await expect(
				calculation(store, key, {
					viewerTimeZone,
					dayNumberEpoch: "utc",
				}),
			).rejects.toMatchObject({
				code: "22P02",
				message: expect.stringContaining(SLEEP_NEGATIVE),
			});
		}
	});

	it("keeps the selected Search timestamp in the device spelling", async () => {
		const store = await emptyStore();
		await store.insert({
			appId: APP,
			row: {
				case_type: HOUSEHOLD.name,
				case_name: "Family",
				properties: { visit_at: "2026-01-02T03:00:00.000Z" },
			},
		});
		await database.pool.query(
			"update cases set modified_on = '2026-01-02T03:00:00Z' where app_id = $1",
			[APP],
		);
		await resetDraws();
		await draw();
		const next = await draw();
		for (const field of ["last_modified", "visit_at"]) {
			const timestamp = term(prop(HOUSEHOLD.name, field));
			const key = ifExpr(
				lt(RANDOM, number(0.5)),
				timestamp,
				sleep(number(0), timestamp),
			);
			const stamp = "2026-01-02T03:00:00.000000Z";
			const prefix = term(literal("Changed "));
			const changed = concat(prefix, key);
			// A substring routes the entire text through the UTF-16 compiler.
			const short = concat(
				{
					kind: "call",
					fn: "substr",
					args: [prefix, number(0), number(1)],
				},
				key,
			);
			for (const [value, expected] of [
				[key, stamp],
				[changed, `Changed ${stamp}`],
				[short, `C${stamp}`],
				[length(key), String(stamp.length)],
			] as const) {
				await resetDraws();
				expect(await calculation(store, value, undefined, true)).toBe(expected);
				expect(await draw()).toBe(next);
			}
		}
	});

	it("keeps quoted temporal literals verbatim in a calculated Search order", async () => {
		const store = await emptyStore();
		await store.insert({
			appId: APP,
			row: {
				case_type: HOUSEHOLD.name,
				case_name: "Visited",
				properties: { visit_at: "2026-01-02T03:00:00.000Z" },
			},
		});
		const zone = (
			await database.pool.query<{ zone: string }>(
				"select current_setting('TimeZone') as zone",
			)
		).rows[0].zone;
		try {
			await database.pool.query("set time zone 'America/New_York'");
			await resetDraws();
			const first = await draw();
			const next = await draw();
			const visit = term(prop(HOUSEHOLD.name, "visit_at"));
			const late = "2026-01-02T18:00:00Z";
			const fallback = term(qualifiedLiteral(late, "datetime"));
			const chooseSecond = lt(RANDOM, number(first / 2));
			const mixed = ifExpr(chooseSecond, visit, fallback);
			const prefix = term(literal("Visit "));
			const quoted = (
				type: "datetime" | "time" | "date" | "int",
				a: string,
				b: string,
			) =>
				[
					ifExpr(
						lt(RANDOM, number(0.5)),
						term(qualifiedLiteral(a, type)),
						term(qualifiedLiteral(b, type)),
					),
					first < 0.5 ? a : b,
				] as const;
			// Core receives each literal as quoted text, even when both arms
			// have the same declared type. A SQL time cast adds seconds.
			for (const [value, expected] of [
				[mixed, late],
				[sleep(number(0), mixed), late],
				[concat(prefix, mixed), `Visit ${late}`],
				quoted("datetime", "2026-01-02T12:00:00Z", late),
				quoted("time", "12:00", "18:00"),
				quoted("date", "2026-01-01", "2026-01-02"),
				quoted("int", "02", "03"),
			] as const) {
				await resetDraws();
				expect(await calculation(store, value)).toBe(expected);
				expect(await draw()).toBe(next);
			}

			await store.insert({
				appId: APP,
				row: {
					case_type: HOUSEHOLD.name,
					case_name: "Planned",
					properties: {},
				},
			});
			// Choose by row regardless of scan order. A space in place of T
			// would put the 18:00 fallback before the actual 03:00 visit.
			const visited = eq(
				term(prop(HOUSEHOLD.name, "case_name")),
				term(literal("Visited")),
			);
			const key = ifExpr(
				lt(RANDOM, ifExpr(visited, number(1), number(0))),
				visit,
				fallback,
			);
			expect(await calculation(store, key)).toBe("2026-01-02T03:00:00.000000Z");
		} finally {
			await database.pool.query("select set_config('TimeZone', $1, false)", [
				zone,
			]);
		}
	});

	it("returns the distance key from the same printed choice that orders the worker's list", async () => {
		const store = await emptyStore();
		for (const name of ["Far", "Here"]) {
			await store.insert({
				appId: APP,
				row: { case_type: HOUSEHOLD.name, case_name: name, properties: {} },
			});
		}
		const missing = arith("div", number(0), number(0));
		const coordinates = concat(coalesce(missing, term(literal("2"))), {
			kind: "call",
			fn: "substr",
			args: [term(literal("3 5")), number(0), number(3)],
		});
		const expression = ifExpr(
			eq(prop(HOUSEHOLD.name, "case_name"), literal("Here")),
			coordinates,
			term(literal("24 5")),
		);
		const page = await store.query({
			...base,
			bindings: { viewerLocation: "23 5" },
			sort: [
				{
					kind: "distance",
					valueId: "metres",
					expression,
					comparator: "integer",
					direction: "asc",
					blanks: "last",
				},
			],
		});
		expect(page.map((row) => [row.case_name, row.calculated.metres])).toEqual([
			["Here", "0"],
			["Far", "111195"],
		]);
	});

	it("chooses a quoted fallback for numeric NaN but keeps the word NaN", async () => {
		const store = await emptyStore();
		await store.insert({
			appId: APP,
			row: { case_type: HOUSEHOLD.name, case_name: "Planned", properties: {} },
		});
		const missing = arith("div", number(0), number(0));
		const digits = term(qualifiedLiteral("02", "decimal"));
		const day = term(qualifiedLiteral("2026-01-02", "date"));
		const choices = term(qualifiedLiteral("red blue", "multi_select"));
		const word = term(literal("NaN"));
		const fallback = coalesce(missing, digits);
		for (const [value, expected] of [
			[fallback, "02"],
			[sleep(number(0), fallback), "02"],
			[concat(term(literal("Code ")), fallback), "Code 02"],
			[coalesce(dateCoerce(missing), day), "2026-01-02"],
			[coalesce(word, choices), "NaN"],
			[coalesce(term(literal("")), choices), "red blue"],
		] as const)
			expect(await calculation(store, value)).toBe(expected);
	});

	it("uses one draw to choose and unpack a list of choices", async () => {
		const store = await emptyStore();
		await store.insert({
			appId: APP,
			row: {
				case_type: HOUSEHOLD.name,
				case_name: "Household",
				properties: { colors: ["red", "blue"] },
			},
		});
		await resetDraws();
		const first = await draw();
		const next = await draw();
		const colors = term(prop(HOUSEHOLD.name, "colors"));
		const name = term(prop(HOUSEHOLD.name, "case_name"));
		const prefix = term(literal("Colors "));
		const blank = term(qualifiedLiteral(null, "multi_select"));
		const other = term(qualifiedLiteral("amber green", "multi_select"));
		for (const threshold of [first / 2, (first + 1) / 2]) {
			const condition = lt(RANDOM, number(threshold));
			const choices = ifExpr(
				condition,
				colors,
				term(prop(HOUSEHOLD.name, "shapes")),
			);
			const text = first < threshold ? "red blue" : null;
			for (const [value, expected] of [
				[choices, text],
				[concat(prefix, choices), `Colors ${text ?? ""}`],
				[length(choices), String(text?.length ?? 0)],
				[
					concat(prefix, ifExpr(condition, colors, name)),
					`Colors ${text ?? "Household"}`,
				],
				[
					concat(prefix, ifExpr(condition, colors, blank)),
					`Colors ${text ?? ""}`,
				],
				[
					concat(prefix, ifExpr(condition, colors, other)),
					`Colors ${text ?? "amber green"}`,
				],
				[
					ifExpr(condition, name, colors),
					first < threshold ? "Household" : "red blue",
				],
			] as const) {
				await resetDraws();
				expect(await calculation(store, value)).toBe(expected);
				expect(await draw()).toBe(next);
			}
		}
	});

	it("draws one ID beneath nested fixed waits and still fails a discarded wait", async () => {
		const store = await emptyStore();
		await store.insert({
			appId: APP,
			row: {
				case_type: HOUSEHOLD.name,
				case_name: "Household",
				properties: {},
			},
		});
		let value = sleep(number(0), {
			kind: "call",
			fn: "uuid",
			args: [number(4)],
		});
		for (let i = 0; i < 6; i++) value = coalesce(term(literal("")), value);
		// One base-36 draw per character, independent of the number of
		// fallbacks enclosing a wait that always succeeds.
		await resetDraws();
		for (let i = 0; i < 4; i++) await draw();
		const next = await draw();
		await resetDraws();
		expect(await calculation(store, value)).toMatch(/^[0-9A-Z]{4}$/);
		expect(await draw()).toBe(next);

		const discarded = ifExpr(
			lt(RANDOM, number(1)),
			sleep(number(-1), value),
			term(literal("unreachable")),
		);
		await expect(
			calculation(store, coalesce(term(literal("first")), discarded)),
		).rejects.toMatchObject({
			code: "22P02",
			message: expect.stringContaining(SLEEP_NEGATIVE),
		});

		// A draw that steers the wait needs both passes. Arrange for only
		// the second evaluation of the selected argument to reach it.
		await resetDraws();
		const first = await draw();
		const second = await draw();
		const selected = ifExpr(
			(first < second ? gt : lt)(RANDOM, number((first + second) / 2)),
			sleep(number(-1), term(literal("failed"))),
			term(literal("accepted")),
		);
		await resetDraws();
		await expect(
			calculation(store, coalesce(term(literal("")), selected)),
		).rejects.toMatchObject({
			code: "22P02",
			message: expect.stringContaining(SLEEP_NEGATIVE),
		});
	});

	function nest(depth: number, first: string, threshold: number) {
		const duration = ifExpr(
			lt(RANDOM, number(threshold)),
			number(-1),
			number(0),
		);
		let value = sleep(duration, term(literal("ready")));
		for (let i = 0; i < depth; i++)
			value = coalesce(term(literal(first)), value);
		return value;
	}

	it("plans nested fallback visits for one case without compiling an oversized query", async () => {
		const statements: CompiledQuery[] = [];
		const db = new Kysely<Database>({
			dialect: new PostgresDialect({
				pool: database.pool as unknown as PostgresPool,
			}),
			log(event) {
				if (event.level === "query") statements.push(event.query);
			},
		});
		const store = await emptyStore(db);
		await store.insert({
			appId: APP,
			row: { case_type: HOUSEHOLD.name, case_name: "Family", properties: {} },
		});
		statements.length = 0;
		// An unknown upper bound can make Postgres estimate 1,000 visits
		// per fallback even when the first answer always wins.
		expect(await calculation(store, nest(12, "kept", 0))).toBe("kept");
		const reads = statements.filter(({ sql }) => sql.includes("cases"));
		expect(reads.length).toBeGreaterThan(0);
		for (const read of reads) {
			const explained = await database.pool.query<{
				"QUERY PLAN": [{ Plan: { "Total Cost": number }; JIT?: unknown }];
			}>(`EXPLAIN (FORMAT JSON) ${read.sql}`, [...read.parameters]);
			const [{ Plan: plan, JIT: jit }] = explained.rows[0]["QUERY PLAN"];
			expect(jit, `Estimated cost ${plan["Total Cost"]}`).toBeUndefined();
		}
	});

	it("bounds only reached fallback replays when a draw controls a wait", async () => {
		const store = await emptyStore();
		const costly = nest(7, "", 0);
		const condition = eq(costly, term(literal("ready")));
		expect(await listed(store, condition)).toEqual([]);
		await store.insert({
			appId: APP,
			row: { case_type: HOUSEHOLD.name, case_name: "Family", properties: {} },
		});
		expect(
			await calculation(
				store,
				ifExpr(lt(RANDOM, number(0)), costly, term(literal("other"))),
			),
		).toBe("other");
		// Six selected levels execute exactly 64 draws.
		await resetDraws();
		for (let i = 0; i < 64; i++) await draw();
		const next = await draw();
		await resetDraws();
		expect(await calculation(store, nest(6, "", 0))).toBe("ready");
		expect(await draw()).toBe(next);
		for (const read of [
			() => calculation(store, costly),
			() => listed(store, condition),
		]) {
			await expect(read()).rejects.toMatchObject({
				code: "22P02",
				message: expect.stringContaining("nova_list_replay_limit"),
			});
		}
		// Even at the boundary, an actual first-pass failure wins.
		await expect(calculation(store, nest(7, "", 1))).rejects.toMatchObject({
			code: "22P02",
			message: expect.stringContaining(SLEEP_NEGATIVE),
		});
	});

	it("filters by the value without waiting, in the page and the count", async () => {
		const store = await seededStore();
		const kept = await listed(store, three);
		expect(kept).toHaveLength(1);
		// The whole filter: the node test, in the ranked read.
		expect(filtered(sleep(LONG, three))).toEqual({
			datumNodeTest: sleep(LONG, three),
		});
		expect(await timed(() => listed(store, sleep(LONG, three)))).toEqual(kept);
		expect(
			await timed(() =>
				store.count({ ...base, ...filtered(sleep(LONG, three)) }),
			),
		).toBe(1);
		// The value under a comparison: the WHERE clause.
		const compared = eq(sleep(LONG, code), term(literal("3")));
		expect(filtered(compared)).toEqual({ predicate: compared });
		expect(await timed(() => listed(store, compared))).toEqual(kept);
		expect(
			await timed(() => store.count({ ...base, ...filtered(compared) })),
		).toBe(1);
		// A number is a position in the case datum: the fourth case.
		const position = sleep(LONG, number(4));
		expect(filtered(position)).toEqual({ datumNodeTest: position });
		expect(await timed(() => listed(store, position))).toHaveLength(1);
	}, 60_000);

	const ordered = async (
		store: PostgresCaseStore,
		expression: Expression,
		direction: "asc" | "desc",
	) =>
		(
			await store.query({
				...base,
				sort: [
					{
						kind: "expression",
						expression,
						comparator: "text",
						direction,
						blanks: "first",
					},
				],
				limit: CASES + 10,
			})
		).map((row) => row.case_id);

	it("orders by the value without waiting", async () => {
		const store = await seededStore();
		const byCode = await ordered(store, code, "desc");
		expect(byCode).toHaveLength(CASES);
		expect(
			await timed(() => ordered(store, sleep(LONG, code), "desc")),
		).toEqual(byCode);
	}, 60_000);

	it("orders Search date text and groups Quick Filter ties from the runtime epoch in UTC+13", async () => {
		const store = await emptyStore();
		// Auckland midnight is 11:00 UTC on the preceding day. Relative
		// to UTC midnight in 1970 that rounds to 20453 days. Relative to
		// Auckland's 1970 midnight it rounds to 20454. The code breaks ties.
		for (const [name, value] of [
			["2026-01-01", "b"],
			["20453", "c"],
			["20454", "a"],
		])
			await store.insert({
				appId: APP,
				row: {
					case_type: HOUSEHOLD.name,
					case_name: name,
					properties: { code: value },
				},
			});
		const read = (
			dayNumberEpoch: "utc" | "device-zone",
			comparator: "decimal" | "integer",
		) => {
			const key = (uuid: string, value: Expression) =>
				({
					kind: "expression",
					expression: sleep(number(0), value),
					direction: "asc",
					blanks: "first",
					normalizeSort: true,
					orderCalculation: {
						uuid,
						...(dayNumberEpoch === "utc" && { deferredWait: true as const }),
					},
				}) as const;
			return store.query({
				...base,
				reading: SEARCH_READING,
				bindings: { viewerTimeZone: "Pacific/Auckland", dayNumberEpoch },
				sort: [
					{
						...key("rank", term(prop(HOUSEHOLD.name, "case_name"))),
						comparator,
					},
					{ ...key("tie", code), comparator: "text" },
				],
				filterBeforeSort: true,
				limit: 3,
			});
		};
		for (const comparison of ["decimal", "integer"] as const) {
			const web = await read("utc", comparison);
			expect(web.map((row) => row.calculated.rank)).toEqual([
				"2026-01-01",
				"20453",
				"20454",
			]);
			const first = web
				.slice(0, 2)
				.map((row) => row.case_id)
				.sort()[0];
			expect(web.map((row) => row.sortPeers?.tie)).toEqual([
				first,
				first,
				web[2].case_id,
			]);
			const android = await read("device-zone", comparison);
			expect(android.map((row) => row.calculated.rank)).toEqual([
				"20453",
				"20454",
				"2026-01-01",
			]);
		}
	});

	it("refines deferred peer groups across folded, numeric and ordinary keys before paging", async () => {
		const store = await emptyStore();
		for (const [name, value, color] of [
			["Émil", "01", "blue"],
			["émil", "2", "blue"],
			["EMIL", "1", "red"],
			["Emma", "1", "blue"],
			["Emil", "1", "blue"],
		])
			await store.insert({
				appId: APP,
				row: {
					case_type: HOUSEHOLD.name,
					case_name: name,
					properties: { code: value, colors: [color] },
				},
			});
		const text = {
			kind: "expression",
			direction: "asc",
			blanks: "first",
			normalizeSort: true,
			comparator: "text",
		} as const;
		const deferred = (uuid: string) => ({ uuid, deferredWait: true as const });
		const sort: SortKey[] = [
			{ ...text, expression: term(prop(HOUSEHOLD.name, "case_name")) },
			{
				...text,
				comparator: "integer",
				expression: sleep(number(0), code),
				orderCalculation: deferred("numeric"),
			},
			{ ...text, expression: term(prop(HOUSEHOLD.name, "colors")) },
			{
				...text,
				direction: "desc",
				expression: sleep(number(0), code),
				orderCalculation: deferred("spelling"),
			},
			{
				...text,
				expression: sleep(number(-1), code),
				orderCalculation: deferred("failure"),
			},
		];
		const read = (limit: number) =>
			store.query({ ...base, sort, limit, filterBeforeSort: true });
		// No row ties on all four keys. The failed comparison stays asleep
		// on a partial page and its internal partition ID must stay private.
		const partial = await read(4);
		expect(partial.map((row) => row.case_name)).toEqual([
			"Emil",
			"Émil",
			"EMIL",
			"émil",
		]);
		expect(partial.map((row) => row.calculated.spelling)).toEqual([
			"1",
			"01",
			null,
			null,
		]);
		for (const row of partial) {
			expect(row.sortPeers).toBeUndefined();
			expect(row.invalidWaits).toBeUndefined();
		}
		// Quick Filter can inspect every value when the list fits one page.
		// The first two records tie until the text comparison of their codes.
		const full = await read(5);
		const ids = full.map((row) => row.case_id);
		expect(full.map((row) => row.case_name)).toEqual([
			...partial.map((row) => row.case_name),
			"Emma",
		]);
		const first = ids.slice(0, 2).sort()[0];
		expect(full.map((row) => row.sortPeers?.spelling)).toEqual([
			first,
			first,
			...ids.slice(2),
		]);
		expect(full.map((row) => row.sortPeers?.failure)).toEqual(ids);
		for (const row of full) expect(row.invalidWaits).toEqual(["failure"]);
	});

	it.each([
		["a blank wait", term(literal(""))],
		["a wait that is no number", term(literal("soon"))],
		["NaN", arith("div", number(0), number(0))],
		["a fraction above -1", number(-0.5)],
		["a wait read from the case", code],
	] satisfies [string, Expression][])(
		"orders by the value for %s",
		async (_shape, wait) => {
			const store = await seededStore();
			expect(
				await timed(() => ordered(store, sleep(wait, code), "desc")),
			).toEqual(await ordered(store, code, "desc"));
		},
		60_000,
	);

	// A device's sort value for a date and time property is the text the case
	// holds (`compileDeviceTextExpression`), and `sleep` hands that node back
	// unchanged. The plausible failure: the value read as an instant, so a
	// case whose text names no instant sorts as blank.
	it("orders a date and time by the text the device reads for it", async () => {
		const store = await seededStore();
		await database.pool.query(
			`UPDATE cases SET properties = properties || jsonb_build_object(
				'visit_at',
				case when properties->>'code' = '0' then 'soon'
				else to_char(timestamp '2024-03-01' + (properties->>'code')::int * interval '7 hours',
					'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end)
			WHERE app_id = $1`,
			[APP],
		);
		const visit = term(prop(HOUSEHOLD.name, "visit_at"));
		const byVisit = await ordered(store, visit, "asc");
		expect(byVisit).toHaveLength(CASES);
		// The case with no instant sorts by its text, after every date.
		const [soon] = await listed(store, eq(code, term(literal("0"))));
		expect(byVisit.at(-1)).toBe(soon);
		expect(
			await timed(() => ordered(store, sleep(LONG, visit), "asc")),
		).toEqual(byVisit);
	}, 60_000);

	it.each([
		["0", number(0)],
		["a blank wait", term(literal(""))],
		["a wait that is no number", term(literal("soon"))],
		["NaN", arith("div", number(0), number(0))],
		["a fraction", number(2.5)],
		["text with spaces", term(literal(" 7 "))],
		["a fraction above -1", number(-0.5)],
		["a wait read from the case", code],
		["a wait past the 32-bit range", number(1e12)],
	] satisfies [string, Expression][])(
		"gives the value for %s",
		async (_shape, wait) => {
			const store = await seededStore();
			expect(filtered(sleep(wait, three))).toHaveProperty("datumNodeTest");
			expect(await timed(() => listed(store, sleep(wait, three)))).toEqual(
				await listed(store, three),
			);
		},
		60_000,
	);

	it.each([
		["-1", number(-1)],
		["-2.5", number(-2.5)],
		["a wait read from the case", arith("-", code, number(20))],
	] satisfies [string, Expression][])(
		"fails a read that reaches a case with a negative wait of %s, and only then",
		async (_shape, wait) => {
			const failing = sleep(wait, three);
			expect(filtered(failing)).toHaveProperty("datumNodeTest");
			const empty = await emptyStore();
			expect(await listed(empty, failing)).toEqual([]);
			expect(await empty.count({ ...base, ...filtered(failing) })).toBe(0);
			const store = await seededStore();
			for (const read of [
				() => listed(store, failing),
				() => store.count({ ...base, ...filtered(failing) }),
				() => ordered(store, sleep(wait, code), "asc"),
			]) {
				const failure = await read().then(
					() => undefined,
					(error: unknown) => error,
				);
				expect(failure).toMatchObject({
					code: "22P02",
					message: expect.stringContaining(SLEEP_NEGATIVE),
				});
			}
		},
		60_000,
	);
});

// The wire prints some operands more than once: a `switch`'s subject in each
// case's test (`if(on = w1, t1, if(on = w2, t2, f))`) and `quotient`'s
// operands as `if(r = 0, l div r, (l - (l mod r)) div r)`
// (`fromExpression.ts`). Core evaluates the tests of the chain in order and
// then one branch (`XPathIfFunc.evalBody`), drawing again at each printed
// draw it reaches. The plausible failure: the store draws such an operand
// once, so a filter over it keeps cases at a rate no device keeps them at.
// Each test counts the cases several reads keep, against bounds that hold
// the device's rate and exclude the rate of one draw.
describe("a case list filter over a draw the wire prints more than once", () => {
	const READS = 10;

	/** Cases kept over `READS` reads of the list filtered by `filter`. */
	async function keptOverReads(
		store: PostgresCaseStore,
		filter: { datumNodeTest: Expression } | { predicate: Expression },
	): Promise<number> {
		let kept = 0;
		for (let read = 0; read < READS; read += 1)
			kept += (await store.query({ ...base, ...filter, limit: CASES + 10 }))
				.length;
		return kept;
	}

	const round = (value: Expression): Expression => ({
		kind: "call",
		fn: "round",
		args: [value],
	});
	const drawnDigit = (scale: number) =>
		round(arith("*", RANDOM, number(scale)));

	it("draws quotient's operands as often as its print evaluates them", async () => {
		const store = await seededStore();
		// Each draw is a whole number from 0 to 10, 0 and 10 half as likely as
		// the rest. Drawn once, quotient(A, 3) = 1 holds for A in 3, 4 and 5,
		// 30% of cases. A device holds (A1 - (A2 mod 3)) div 3 = 1, A1 = 3 + m
		// for m = A2 mod 3, 10% of cases.
		const filter = eq(arith("quotient", drawnDigit(10), number(3)), number(1));
		expect(filtered(filter)).toHaveProperty("datumNodeTest");
		const kept = await keptOverReads(store, filtered(filter));
		const trials = READS * CASES;
		expect(kept).toBeGreaterThan(0.03 * trials);
		expect(kept).toBeLessThan(0.18 * trials);
	}, 60_000);

	// Core's `uuid(1)` is one of 36 upper-case base-36 characters. A switch
	// with a case for each of them always matches its subject drawn once. A
	// device draws the subject again in each test it reaches and matches none
	// with probability (35/36)^36, about 36%, so it keeps about 64% of cases.
	const characters = [..."0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
	const everyCharacter = eq(
		switchExpr(
			{ kind: "call", fn: "uuid", args: [number(1)] },
			characters.map((character) =>
				switchCase(literal(character), term(literal("x"))),
			) as [ReturnType<typeof switchCase>, ...ReturnType<typeof switchCase>[]],
			term(literal("y")),
		),
		term(literal("x")),
	);
	// round(random() * 2) is 0, 1 or 2 with 25%, 50% and 25%. A switch over
	// all three always matches its subject drawn once; a device misses all
	// three tests with probability 0.75 * 0.5 * 0.75, about 28%.
	const everyNumber = eq(
		switchExpr(
			drawnDigit(2),
			[
				switchCase(literal(0), term(literal("x"))),
				switchCase(literal(1), term(literal("x"))),
				switchCase(literal(2), term(literal("x"))),
			],
			term(literal("y")),
		),
		term(literal("x")),
	);
	it.each([
		[
			"text, as the case datum's node test",
			"datumNodeTest",
			everyCharacter,
			0.64,
		],
		["text, in the read's WHERE clause", "predicate", everyCharacter, 0.64],
		[
			"a number, as the case datum's node test",
			"datumNodeTest",
			everyNumber,
			0.72,
		],
		["a number, in the read's WHERE clause", "predicate", everyNumber, 0.72],
	] satisfies [string, "datumNodeTest" | "predicate", Expression, number][])(
		"draws a switch's subject of %s again in each test a device reaches",
		async (_shape, slot, filter, rate) => {
			const store = await seededStore();
			const kept = await keptOverReads(
				store,
				slot === "datumNodeTest"
					? { datumNodeTest: filter }
					: { predicate: filter },
			);
			const trials = READS * CASES;
			expect(kept).toBeGreaterThan((rate - 0.15) * trials);
			expect(kept).toBeLessThan((rate + 0.12) * trials);
		},
		60_000,
	);

	it("draws a distance's unit again in each of the nine tests a device reaches", async () => {
		const store = await seededStore();
		// Each case is about 5.6 km from the center: within 10 kilometers and
		// not within 10 feet. The unit is feet or kilometers, half each. The
		// wire tests it against the nine names in turn, feet before
		// kilometers, drawing it again in each test: a device reads
		// kilometers only where the test for feet missed and the test for
		// kilometers matched, 25% of cases. Drawn once, it reads kilometers
		// for 50%.
		const filter = within(
			prop(HOUSEHOLD.name, "home"),
			term(literal("0 0")),
			10,
			ifExpr(
				lt(RANDOM, number(0.5)),
				term(literal("feet")),
				term(literal("kilometers")),
			),
		);
		const kept = await keptOverReads(store, filtered(filter));
		const trials = READS * CASES;
		expect(kept).toBeGreaterThan(0.14 * trials);
		expect(kept).toBeLessThan(0.37 * trials);
	}, 60_000);

	// Each case holds colors `red` and shapes `square`, and the selection is
	// one or the other, half each. The wire prints it in each value's
	// `selected(P, v)`, joined by `or` or `and`, and a device draws it again
	// in each it reaches. Drawn once, the selection holds one of `red` and
	// `square`: `any` keeps every case and `all` none. A device keeps 75% for
	// `any` (the first test fails half the time, the second then holds half
	// the time) and 25% for `all`.
	const coloredOrShaped: Expression = ifExpr(
		lt(RANDOM, number(0.5)),
		term(prop(HOUSEHOLD.name, "colors")),
		term(prop(HOUSEHOLD.name, "shapes")),
	);
	it.each([
		["any", 0.75],
		["all", 0.25],
	] as const)(
		"draws a calculated selection again for each value a device tests, with %s",
		async (quantifier, rate) => {
			const store = await seededStore();
			const filter: Expression = {
				kind: "multi-select-contains",
				property: coloredOrShaped,
				values: [literal("red"), literal("square")],
				quantifier,
			};
			const kept = await keptOverReads(store, filtered(filter));
			const trials = READS * CASES;
			expect(kept).toBeGreaterThan((rate - 0.1) * trials);
			expect(kept).toBeLessThan((rate + 0.1) * trials);
		},
		60_000,
	);

	it("draws a distance's radius once, as the wire prints it", async () => {
		const store = await seededStore();
		// Each case is about 5.6 km from the center, and the radius is 0 or 10
		// kilometers, half each. A device reads the radius once, as
		// `number(<radius>)`, and keeps half the cases. A store that tests one
		// draw for a radius above zero and uses another as the radius keeps a
		// quarter.
		const filter = within(
			prop(HOUSEHOLD.name, "home"),
			term(literal("0 0")),
			arith("*", round(RANDOM), number(10)),
			"kilometers",
		);
		const kept = await keptOverReads(store, filtered(filter));
		const trials = READS * CASES;
		expect(kept).toBeGreaterThan(0.37 * trials);
		expect(kept).toBeLessThan(0.63 * trials);
	}, 60_000);

	/** A center that is `first` with probability `share`, `second` otherwise. */
	const drawnCenter = (share: number, first: string, second: string) =>
		ifExpr(
			lt(RANDOM, number(share)),
			term(literal(first)),
			term(literal(second)),
		);
	const withinOf = (center: Expression) =>
		within(prop(HOUSEHOLD.name, "home"), center, 10, "kilometers");

	it("draws a distance's center again at each of its eight prints a device reaches", async () => {
		const store = await seededStore();
		// The center is `0 0` (about 5.6 km from each case) or `100 0`, a
		// latitude past the pole, half each. Every print but two accepts both:
		// the test of the latitude against 90 and the last distance, each half
		// the time, so a device keeps a quarter of the cases. Drawn once, the
		// center keeps half.
		const kept = await keptOverReads(
			store,
			filtered(withinOf(drawnCenter(0.5, "0 0", "100 0"))),
		);
		const trials = READS * CASES;
		expect(kept).toBeGreaterThan(0.14 * trials);
		expect(kept).toBeLessThan(0.37 * trials);
	}, 60_000);

	it("fails the list where a print of the center has no item selected-at reads, as a device does", async () => {
		const store = await seededStore();
		// The center is `0 0` or blank, half each. A case whose first two
		// prints read `0 0` reaches `selected-at(<center>, 0)`, which fails on
		// a blank center (`XPathSelectedAtFunc.selectedAt`); a device fails the
		// list there. About one case in four reaches a failing print, so a read
		// of 40 cases fails but for a chance near 1 in 40,000. The failing print
		// is the first or second item of a blank center. Drawn once, the
		// center keeps half the cases and fails nothing.
		await expect(
			store.query({
				...base,
				...filtered(withinOf(drawnCenter(0.5, "0 0", ""))),
				limit: CASES + 10,
			}),
		).rejects.toThrow(
			/Attempting to select element [01] of a list with only 0 elements/,
		);
	}, 60_000);

	it("fails the list where a distance reads a print of the center it cannot cast to a point, as a device does", async () => {
		const store = await seededStore();
		// The center is `0 0` six times in seven, or `x y`. A case whose first
		// six prints read `0 0` and whose seventh reads `x y` reaches a
		// `distance()` Core cannot cast (`XPathDistanceFunc.distance`), about
		// 1 case in 18, and one read of 40 cases does so 9 times in 10. Drawn
		// once, `x y` fails the center's shape and nothing fails.
		const failures: unknown[] = [];
		for (let read = 0; read < READS; read += 1)
			await store
				.query({
					...base,
					...filtered(withinOf(drawnCenter(6 / 7, "0 0", "x y"))),
					limit: CASES + 10,
				})
				.catch((error: unknown) => {
					failures.push(error);
				});
		expect(failures.length).toBeGreaterThan(0);
		for (const error of failures)
			expect(isInvalidDistanceCenterError(error), String(error)).toBe(true);
	}, 60_000);
});
