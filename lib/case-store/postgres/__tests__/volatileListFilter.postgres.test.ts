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

import type { Kysely } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import {
	arith,
	eq,
	gt,
	isIn,
	literal,
	lt,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import { CASEDB_READING } from "@/lib/domain/expression/temporalType";
import type { Expression } from "@/lib/domain/expression/types";
import { PREVIEW_UUID_LENGTH_LIMIT } from "@/lib/domain/expression/vocabulary/uuidLength";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import { SLEEP_NEGATIVE } from "../../sql/sleepWait";
import { isUuidLengthOverLimitError } from "../../sql/uuidLength";
import { buildCaseTypeMap } from "../../store";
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
	properties: [{ name: "code", label: proseText("code"), data_type: "text" }],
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
				properties: { code: String(index) },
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

/** The IDs one read of the list filtered by `predicate` holds, sorted. */
async function listed(
	store: PostgresCaseStore,
	predicate: Expression,
): Promise<string[]> {
	const rows = await store.query({ ...base, predicate, limit: CASES + 10 });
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
					predicate: gt(RANDOM, number(0.5)),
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
			"substr(uuid(), 0, 1)",
			{
				kind: "call",
				fn: "substr",
				args: [UUID, number(0), number(1)],
			},
		],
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
// Plausible failures: a wait in the database (`pg_sleep`), which a read of 40
// cases at ten seconds each would show; a value other than `value`; a wait
// read as Postgres reads it rather than as Core's `toInt` (a blank, text or NaN
// wait is 0, a fraction toward zero, -0.5 is no negative wait); a negative
// wait that passes, or one that fails a read of no cases.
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

	it("filters by the value without waiting, in the page and the count", async () => {
		const store = await seededStore();
		const kept = await listed(store, three);
		expect(kept).toHaveLength(1);
		expect(await timed(() => listed(store, sleep(LONG, three)))).toEqual(kept);
		expect(
			await timed(() =>
				listed(store, eq(sleep(LONG, code), term(literal("3")))),
			),
		).toEqual(kept);
		expect(
			await timed(() =>
				store.count({ ...base, predicate: sleep(LONG, three) }),
			),
		).toBe(1);
	}, 60_000);

	it("orders by the value without waiting", async () => {
		const store = await seededStore();
		const ordered = async (expression: Expression) =>
			(
				await store.query({
					...base,
					sort: [
						{
							kind: "expression",
							expression,
							comparator: "text",
							direction: "desc",
							blanks: "first",
						},
					],
					limit: CASES + 10,
				})
			).map((row) => row.case_id);
		const byCode = await ordered(code);
		expect(byCode).toHaveLength(CASES);
		expect(await timed(() => ordered(sleep(LONG, code)))).toEqual(byCode);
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
			expect(await timed(() => listed(store, sleep(wait, three)))).toEqual(
				await listed(store, three),
			);
		},
		60_000,
	);

	it.each([
		["-1", number(-1)],
		["-2.5", number(-2.5)],
		["a wait read from the case", arith("sub", code, number(20))],
	] satisfies [string, Expression][])(
		"fails a read that reaches a case with a negative wait of %s, and only then",
		async (_shape, wait) => {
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
			expect(await listed(emptyStore, sleep(wait, three))).toEqual([]);
			const store = await seededStore();
			const failure = await listed(store, sleep(wait, three)).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(failure).toMatchObject({
				code: "22P02",
				message: expect.stringContaining(SLEEP_NEGATIVE),
			});
		},
		60_000,
	);
});
