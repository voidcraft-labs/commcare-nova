import { type Kysely, sql } from "kysely";
import { expect, test } from "vitest";
import {
	eagerClockFilter,
	failingInstantFilters,
	freshClock,
	freshFraction,
	historicalDayFilters,
	instantBranchFilters,
	instantDrawFilters,
	instantProofFilters,
	leapLast,
	leapSelection,
	missingComparisonDay,
	missingLeapFilters,
	missingOffsetSign,
	mixedClock,
	mixedDrawClockFilter,
	mixedStableClockFilter,
	nanMidnightSwitch,
	nestedClockFilter,
	passedClockFilters,
	passedNumberFilters,
	savedClockOrCode,
	savedDayFilters,
	shortYearDay,
	stableFraction,
	typedClockFilter,
	wideClockFilter,
	yearWidthFilters,
} from "@/lib/commcare/__tests__/instantDraws";
import type { CaseType } from "@/lib/domain";
import {
	and,
	arith,
	between,
	coalesce,
	concat,
	dateAdd,
	dateCoerce,
	dateLiteral,
	datetimeCoerce,
	datetimeLiteral,
	eq,
	formatDate,
	ifExpr,
	isBlank,
	isIn,
	literal,
	lt,
	neq,
	now,
	prop,
	qualifiedLiteral,
	switchCase,
	switchExpr,
	term,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import {
	compileCaseDatumNodeTest,
	compileDeviceTextExpression,
	compileExpression,
	compileRecordColumnValue,
	compileSubmissionValue,
} from "../compileExpression";
import { compileListFilter, expressionContextFor } from "../compilePredicate";
import type { Database } from "../database";
import { LIST_REPLAY_LIMIT, SLEEP_NEGATIVE } from "../sleepWait";
import { subqueriesOf } from "../statementDb";
import { setupPerTestDatabase } from "./perTestDatabase";

// setseed affects its connection beyond rollback. Own the one session,
// including teardown, without sharing a pool or seeding any app records.
const database = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "instant_draws_",
});

// Postgres's own repeatable stream tells us how many calls the *executed*
// query reached. Two cases expose an uncorrelated subquery even when each
// row gives the same verdict. No replacement SQL functions or timing probes.
async function fixture(draws = 400) {
	const db = subqueriesOf(database.db as unknown as Kysely<Database>);
	const ctx = expressionContextFor({
		db,
		reading: "casedb",
		appId: "app-test",
		projectId: "project-test",
		anchorAlias: "c",
		currentCaseType: "visit",
		caseTypeSchemas: new Map<string, CaseType>([
			[
				"visit",
				{
					name: "visit",
					properties: [
						{
							name: "stamp",
							label: proseText("Visit time"),
							data_type: "datetime",
						},
						{
							name: "raw_text",
							label: proseText("Reported time"),
							data_type: "text",
						},
					],
				},
			],
		]),
		devicePropertyTypes: { visit: { stamp: "datetime", raw_text: "text" } },
		bindings: { viewerTimeZone: "UTC" },
	});
	const reset = () => sql`select setseed(0.476)`.execute(db);
	await reset();
	const baseline = (
		await sql<{
			draw: number;
		}>`select random() as draw from generate_series(0, ${draws}::int)`.execute(
			db,
		)
	).rows;
	async function check(
		label: string,
		expr: Expression,
		count: number,
		expected: boolean | string,
		mode: "filter" | "bracket" | "sort" | "list" = "filter",
		viewerTimeZone = "UTC",
		dayNumberEpoch: "device-zone" | "utc" = "device-zone",
	) {
		const context = {
			...ctx,
			bindings: { ...ctx.bindings, viewerTimeZone, dayNumberEpoch },
		};
		const value =
			mode === "bracket"
				? compileCaseDatumNodeTest(expr, {
						...context,
						caseDatumPosition: sql<number>`1`,
					})
				: mode === "sort"
					? compileDeviceTextExpression(expr, {
							...context,
							deviceCaseCalculation: true,
						})
					: mode === "list"
						? compileListFilter(expr, context)
						: compileExpression(expr, context);
		await reset();
		const actual = await sql<{ v: unknown }>`select (${value}) as v
			from (values ('a'), ('b')) as c(case_id)`.execute(db);
		const next = await sql<{ draw: number }>`select random() as draw`.execute(
			db,
		);
		expect(
			actual.rows.map(({ v }) => v),
			label,
		).toEqual([expected, expected]);
		expect(
			baseline.findIndex(({ draw }) => draw === next.rows[0].draw),
			label,
		).toBe(2 * count);
	}
	return { db, ctx, baseline, reset, check };
}

test("a wide clock fallback keeps eager waits and shares preceding decisions", async () => {
	const { db, ctx, check } = await fixture();
	// The first clock wins on both visits. Core reads its 23 fields twice.
	await check("wide clock", wideClockFilter(5), 46, true, "list");
	const failing = compileListFilter(
		instantProofFilters.single.wideNegative,
		ctx,
	);
	await expect(
		sql`select ${failing} from (values ('a')) as c(case_id)`.execute(db),
	).rejects.toMatchObject({
		code: "22P02",
		message: expect.stringContaining(SLEEP_NEGATIVE),
	});
	// Tripling the number of added arguments should triple the added
	// work. Repeating the prefix for each wait grows it ninefold.
	const sizes = [6, 18, 54].map((width) => {
		const filter = compileListFilter(wideClockFilter(width), ctx);
		const query =
			sql`select ${filter} from (values ('a')) as c(case_id)`.compile(db);
		return {
			blanks: query.sql.match(/\bis null\b/gi)?.length ?? 0,
			bytes: Buffer.byteLength(query.sql),
		};
	});
	for (const measure of ["blanks", "bytes"] as const) {
		const [small, medium, large] = sizes.map((size) => size[measure]);
		expect(large - medium, JSON.stringify(sizes)).toBeLessThan(
			3.6 * (medium - small),
		);
	}
});

test("a stored date range leaves the other case filter visible to the planner", async () => {
	const { db, ctx } = await fixture();
	const active = eq(prop("visit", "raw_text"), literal("active"));
	const before = lt(
		prop("visit", "stamp"),
		datetimeLiteral("2026-01-15T00:00:00Z"),
	);
	const filter = compileListFilter(and(active, before), ctx);
	const query = sql`select c.case_id from cases as c where ${filter}`;
	// Wrapping the two comparisons in one ordered CASE makes the
	// equality unavailable as an index condition.
	expect(query.compile(db).sql).not.toMatch(/is not true then false/i);
	const plan = await sql<{ "QUERY PLAN": string }>`explain ${query}`.execute(
		db,
	);
	const clause = plan.rows
		.map((r) => r["QUERY PLAN"])
		.find((line) => line.includes("active"));
	expect(clause).toBeDefined();
	expect(clause).not.toMatch(/Filter: \(?CASE WHEN/i);
});

test("a case with no draw in the selected arm keeps its calendar and fallback budget", async () => {
	const { db, ctx, reset, baseline } = await fixture(23 * 66);
	const choose = eq(prop("visit", "raw_text"), literal("use-draw"));
	const random: Expression = { kind: "call", fn: "random", args: [] };
	const early = term(datetimeLiteral("2026-01-15T05:00:00Z"));
	const run = async (
		expression: Expression,
		expected: boolean,
		count: number,
		raw_text = "stable",
	) => {
		const value = compileCaseDatumNodeTest(expression, {
			...ctx,
			caseDatumPosition: sql<number>`1`,
		});
		const row = {
			case_id: "case",
			case_type: "visit",
			properties: { raw_text },
		};
		await reset();
		const result =
			await sql`select ${value} as matched from jsonb_populate_record(null::cases,${JSON.stringify(row)}::jsonb) as c`.execute(
				db,
			);
		expect(result.rows).toEqual([{ matched: expected }]);
		const next = await sql`select random() as draw`.execute(db);
		expect(next.rows[0]).toEqual(baseline[count]);
	};
	await run(
		nestedClockFilter(
			ifExpr(choose, lt(random, literal(1)), lt(literal(1), literal(0))),
		),
		false,
		0,
	);
	const onDay = eq(
		dateCoerce(term(prop("visit", "raw_text"))),
		dateLiteral("2026-01-15"),
	);
	await run(
		nestedClockFilter(
			ifExpr(onDay, lt(random, literal(1)), lt(literal(1), literal(0))),
		),
		false,
		0,
		"2026-01-16",
	);
	await run(
		nestedClockFilter(
			between(ifExpr(choose, random, term(literal(1))), {
				lower: literal(0),
				upper: literal(2),
			}),
		),
		true,
		0,
	);
	const repeated = (value: Expression) =>
		coalesce(coalesce(coalesce(value, early), early), early);
	const tail = repeated(repeated(mixedClock(0.5)));
	// The first value may change, but it cannot become blank. Its
	// eager and selected draws surround a single 64-draw fallback.
	await run(eq(coalesce(mixedClock(1), tail), early), true, 23 * 66);
	await run(
		eq(coalesce(datetimeCoerce(mixedClock(1)), tail), early),
		true,
		23 * 66,
	);
	// The outer calendar and the second argument's replay guard have
	// different decisions, even at the same expression depth.
	const held = ifExpr(
		eq(prop("visit", "raw_text"), literal("stable")),
		early,
		term(prop("visit", "stamp")),
	);
	const first = ifExpr(choose, mixedClock(0.5), held);
	const later = ifExpr(
		eq(prop("visit", "raw_text"), literal("stable")),
		tail,
		early,
	);
	await run(
		eq(coalesce(term(prop("visit", "stamp")), first, later), early),
		true,
		23 * 64,
	);
	let clock: Expression = freshClock("06:00:00Z");
	for (let level = 0; level < 7; level++)
		clock = coalesce(ifExpr(choose, mixedClock(0.5), early), clock);
	await run(eq(clock, early), true, 23 * 2);
});

test("a stable row selects neither draw across two guarded clock choices", async () => {
	const { db, ctx, reset, baseline } = await fixture();
	const early = term(datetimeLiteral("2026-01-15T05:00:00Z"));
	const choose = eq(prop("visit", "raw_text"), literal("use-draw"));
	const choice = (n: number) => ifExpr(choose, mixedClock(n), early);
	const expression = nestedClockFilter(
		eq(coalesce(choice(0.5), choice(0.6)), early),
	);
	const value = compileCaseDatumNodeTest(expression, {
		...ctx,
		caseDatumPosition: sql<number>`1`,
	});
	const row = {
		case_id: "case",
		case_type: "visit",
		properties: { raw_text: "stable" },
	};
	const query = sql`select ${value} as matched from jsonb_populate_record(null::cases,${JSON.stringify(row)}::jsonb) as c`;
	// A single case must stay below the default JIT threshold, even
	// with the inner comparison inside three more calendar readings.
	interface Plan {
		"Total Cost": number;
	}
	const explained = await sql<{
		"QUERY PLAN": [{ Plan: Plan }];
	}>`explain (format json) ${query}`.execute(db);
	const root = explained.rows[0]["QUERY PLAN"][0].Plan;
	expect(root["Total Cost"]).toBeLessThan(100_000);
	await reset();
	expect((await query.execute(db)).rows).toEqual([{ matched: true }]);
	expect((await sql`select random() as draw`.execute(db)).rows[0]).toEqual(
		baseline[0],
	);
});

test("each stable pair reads one row through nested conversions", async () => {
	const { db, ctx } = await fixture();
	const choose = eq(prop("visit", "raw_text"), literal("use-draw"));
	const random: Expression = { kind: "call", fn: "random", args: [] };
	let clock: Expression = freshClock(
		"06:00:00Z",
		ifExpr(choose, lt(random, literal(1)), lt(literal(1), literal(0))),
	);
	for (let level = 0; level < 6; level++)
		clock = datetimeCoerce(concat(clock, term(literal(""))));
	const value = compileDeviceTextExpression(clock, {
		...ctx,
		deviceCaseCalculation: true,
	});
	const query = (
		raw_text: string,
	) => sql`select ${value} from jsonb_populate_record(null::cases,
		${JSON.stringify({ case_id: "case", case_type: "visit", properties: { raw_text } })}::jsonb) as c`;
	interface Node {
		"Node Type": string;
		"Actual Loops": number;
		"Actual Rows": number;
		Plans?: Node[];
	}
	const plan = await sql<{
		"QUERY PLAN": [{ Plan: Node }];
	}>`explain (analyze,format json,timing off) ${query("stable")}`.execute(db);
	const reads: number[] = [];
	const count = (node: Node) => {
		// These are the only VALUES sources. PostgreSQL can replace
		// their aliases while planning a correlated expression.
		if (node["Node Type"] === "Values Scan")
			reads.push(node["Actual Loops"] * node["Actual Rows"]);
		node.Plans?.forEach(count);
	};
	count(plan.rows[0]["QUERY PLAN"][0].Plan);
	expect(reads).toEqual(Array.from({ length: 7 }, () => 1));
	await expect(query("use-draw").execute(db)).rejects.toMatchObject({
		code: "22P02",
		message: expect.stringContaining(LIST_REPLAY_LIMIT),
	});
});

test("selected fallbacks and calendar parses spend one budget in either order", async () => {
	const { db, ctx, reset, baseline } = await fixture();
	const early = term(datetimeLiteral("2026-01-15T05:00:00Z"));
	const wrap = (condition: Expression) =>
		eq(
			ifExpr(condition, early, term(datetimeLiteral("2026-01-15T06:00:00Z"))),
			early,
		);
	const repeat = (clock: Expression) =>
		coalesce(coalesce(coalesce(clock, early), early), early);
	const random: Expression = { kind: "call", fn: "random", args: [] };
	const calculations = [
		wrap(eq(repeat(mixedClock(0.5)), early)),
		eq(repeat(ifExpr(wrap(lt(random, literal(1))), early, early)), early),
	];
	for (const calculation of calculations) {
		const value = compileCaseDatumNodeTest(calculation, {
			...ctx,
			caseDatumPosition: sql<number>`1`,
		});
		await reset();
		await expect(
			sql`select ${value} from (values ('row')) as c(case_id)`.execute(db),
		).rejects.toMatchObject({
			code: "22P02",
			message: expect.stringContaining(LIST_REPLAY_LIMIT),
		});
		const next = await sql`select random() as draw`.execute(db);
		expect(next.rows[0]).toEqual(baseline[1]);
	}
});

test("a stable clock prefix spends no replay budget on an eager fallback", async () => {
	const { check } = await fixture();
	const early = term(datetimeLiteral("2026-01-15T05:00:00Z"));
	let clock: Expression = freshClock("06:00:00Z");
	for (let level = 0; level < 12; level++) clock = coalesce(early, clock);
	// Each parse reads the final fallback only in its eager pass.
	await check("stable clock prefix", eq(clock, early), 23 * 2, true, "bracket");
});

test("a device reads the text for each calendar, clock, offset and fraction field", async () => {
	const { db, check, ctx, baseline, reset } = await fixture();
	for (const { clock, filter, draws } of instantDrawFilters)
		await check(clock, filter, draws, true, "bracket");

	// Put the threshold between the two draws. Neither branch on its own
	// can give the expected mixed clock.
	const hour = baseline[16].draw;
	const minute = baseline[17].draw;
	const mixed = mixedClock((hour + minute) / 2);
	const clock = hour < minute ? "05:30" : "06:00";
	const match = eq(mixed, datetimeLiteral(`2026-01-15T${clock}:00Z`));
	await reset();
	expect(
		(
			await sql<{
				matched: boolean;
			}>`select (${compileExpression(match, ctx)}) as matched
		from (values ('row')) as c(case_id)`.execute(db)
		).rows,
	).toEqual([{ matched: true }]);
});

test("a held Android draw follows both clock reads across pages for the same case", async () => {
	const { db, ctx } = await fixture();
	const random: Expression = { kind: "call", fn: "random", args: [] };
	// Neither branch says 05:45. The comparison can match only when
	// the hour and minute use distinct positions in the outer parse,
	// even though the nested conversion is on its second read for both.
	const match = eq(
		freshClock("05:00:00Z", lt(random, literal(0.5))),
		datetimeLiteral("2026-01-15T05:45:00Z"),
	);
	async function page(first: number, last: number) {
		const value = compileExpression(match, {
			...ctx,
			nextSortDraw: () => "visit-list-clock",
		});
		return (
			await sql<{ matched: boolean }>`select ${value} as matched
			from (select n, n::text as case_id from generate_series(${first}::int, ${last}::int) as g(n)) as c
			order by c.n`.execute(db)
		).rows;
	}
	const full = await page(1, 32);
	expect(full).toContainEqual({ matched: true });
	expect(full).toContainEqual({ matched: false });
	expect(await page(8, 19)).toEqual(full.slice(7, 19));
});

test("membership, bounds and switch dispatch reach the right prints", async () => {
	const { check } = await fixture();
	const value = mixedClock(1);
	const earlier = datetimeLiteral("2026-01-15T04:00:00Z");
	const same = datetimeLiteral("2026-01-15T06:00:00+01:00");
	const later = datetimeLiteral("2026-01-15T06:00:00Z");
	await check("membership", isIn(value, earlier, same, later), 46, true);
	await check(
		"two bounds",
		between(value, { lower: earlier, upper: later }),
		46,
		true,
	);
	await check(
		"first match",
		switchExpr(
			value,
			[
				switchCase(earlier, term(literal("early"))),
				switchCase(same, term(literal("same"))),
				switchCase(later, term(literal("late"))),
			],
			term(literal("other")),
		),
		46,
		"same",
		"sort",
	);
});

test("membership, bounds and switch read a stable clock once across their arms", async () => {
	const { db, ctx } = await fixture();
	const stamp: Expression = {
		kind: "call",
		fn: "sleep",
		args: [term(literal(0)), term(prop("visit", "stamp"))],
	};
	const hour = (n: number) =>
		datetimeLiteral(`2026-01-15T${String(n).padStart(2, "0")}:00:00Z`);
	const times = Array.from({ length: 12 }, (_, index) => hour(index + 1));
	const row = {
		case_id: "row",
		case_type: "visit",
		properties: { stamp: "2026-01-15T05:00:00.000000Z" },
	};
	const read = async (expr: Expression, expected: string | boolean) => {
		const query = sql<{
			result: string | boolean;
		}>`select ${compileExpression(expr, ctx)} as result
			from jsonb_populate_record(null::cases, ${JSON.stringify(row)}::jsonb) as c`;
		const { sql: statement, parameters } = query.compile(db);
		expect((await query.execute(db)).rows).toEqual([{ result: expected }]);
		expect(parameters.filter((p) => p === SLEEP_NEGATIVE)).toHaveLength(1);
		return {
			keys:
				statement.split("'stamp'").length -
				1 +
				parameters.filter((p) => p === "stamp").length,
			bytes: Buffer.byteLength(statement),
			binds: parameters.length,
		};
	};
	const single = await read(eq(stamp, hour(5)), true);
	expect(single.keys).toBeGreaterThan(0);
	const check = async (
		expr: Expression,
		expected: string | boolean,
		comparisons: number,
	) => {
		const size = await read(expr, expected);
		expect(size.keys).toBe(single.keys);
		// Each additional literal and test costs far less than a field
		// parse. Sharing only the property would still clone that parse.
		expect(size.bytes).toBeLessThan(single.bytes + comparisons * 3000);
		expect(size.binds).toBeLessThan(single.binds + comparisons * 20);
	};
	await check(between(stamp, { lower: hour(4), upper: hour(6) }), true, 2);
	for (const count of [2, times.length]) {
		const [first, ...rest] = times.slice(0, count);
		await check(isIn(stamp, first, ...rest), count > 2, count);
		await check(
			isIn(stamp, literal(null), first, ...rest),
			count > 2,
			count + 1,
		);
		const branch = (when: ReturnType<typeof hour>) =>
			switchCase(when, term(literal(when.value)));
		await check(
			switchExpr(
				stamp,
				[branch(first), ...rest.map(branch)],
				term(literal("other")),
			),
			count > 2 ? "2026-01-15T05:00:00Z" : "other",
			count,
		);
		await check(
			switchExpr(
				stamp,
				[
					switchCase(literal(null), term(literal("blank"))),
					branch(first),
					...rest.map(branch),
				],
				term(literal("other")),
			),
			count > 2 ? "2026-01-15T05:00:00Z" : "other",
			count + 1,
		);
	}
});

test("membership with a blank reads one stable source and parses the clock once", async () => {
	const { db, ctx } = await fixture();
	const value = datetimeCoerce(
		concat(term(prop("visit", "raw_text")), term(literal(""))),
	);
	const blank = literal(null);
	const same = datetimeLiteral("2026-01-15T05:00:00Z");
	const misses = Array.from({ length: 12 }, (_, i) =>
		datetimeLiteral(`2026-01-15T${i + 10}:00:00Z`),
	);
	const rows = [
		"pending",
		"",
		"2026-01-15T06:00:00+01:00",
		undefined,
		"2026-01-15T05:00Z",
	].map((raw_text, index) => ({
		case_id: String(index),
		case_type: "visit",
		properties: { raw_text },
	}));
	const read = async (expr: Expression) => {
		const query = sql<{
			result: boolean;
		}>`select ${compileListFilter(expr, ctx)} as result
			from jsonb_populate_recordset(null::cases, ${JSON.stringify(rows)}::jsonb) as c order by c.case_id`;
		const { sql: statement, parameters } = query.compile(db);
		expect((await query.execute(db)).rows.map((row) => row.result)).toEqual([
			false,
			true,
			true,
			true,
			false,
		]);
		return {
			keys:
				statement.split("'raw_text'").length -
				1 +
				parameters.filter((p) => p === "raw_text").length,
			bytes: Buffer.byteLength(statement),
			binds: parameters.length,
		};
	};
	const once = await read(isIn(value, blank, same));
	expect(once.keys).toBeGreaterThan(0);
	for (const expr of [
		isIn(value, blank, ...misses, same),
		isIn(value, misses[0], blank, ...misses.slice(1), same),
		isIn(value, same, ...misses, blank),
	]) {
		const many = await read(expr);
		expect(many.keys).toBe(once.keys);
		expect(many.bytes).toBeLessThan(once.bytes + misses.length * 3000);
		expect(many.binds).toBeLessThan(once.binds + misses.length * 20);
	}
});

test("a bracket switch shares a stored moment across offsets and keeps a blank arm", async () => {
	const { db, ctx, reset, baseline } = await fixture();
	const rows = [
		"2026-01-15T05:00:00.000000Z",
		"2026-01-15T05:00:00.000001Z",
		undefined,
		"pending",
		"",
	].map((stamp, i) => ({
		case_id: String(i),
		case_type: "visit",
		properties: { stamp },
	}));
	const yes = term(literal("yes"));
	const no = term(literal("no"));
	const equal = datetimeLiteral("2026-01-15T06:00:00+01:00");
	const missed = Array.from({ length: 12 }, (_, i) =>
		switchCase(datetimeLiteral(`2026-01-15T${i + 10}:00:00Z`), no),
	);
	const random: Expression = { kind: "call", fn: "random", args: [] };
	const read = async (many: boolean) => {
		const selected = switchExpr(
			term(prop("visit", "stamp")),
			[
				switchCase(equal, ifExpr(lt(random, literal(1)), yes, no)),
				...(many ? [...missed, switchCase(literal(null), yes)] : []),
			],
			no,
		);
		const matches = compileCaseDatumNodeTest(eq(selected, literal("yes")), {
			...ctx,
			caseDatumPosition: sql<number>`1`,
		});
		const query = sql<{ matched: boolean }>`select ${matches} as matched
			from jsonb_populate_recordset(null::cases, ${JSON.stringify(rows)}::jsonb) as c order by c.case_id`;
		const { sql: statement, parameters } = query.compile(db);
		await reset();
		expect((await query.execute(db)).rows.map((r) => r.matched)).toEqual([
			true,
			false,
			many,
			false,
			many,
		]);
		// Only the offset match reaches its draw. A malformed clock
		// matches neither the instant nor the blank.
		const next = await sql<{ draw: number }>`select random() as draw`.execute(
			db,
		);
		expect(next.rows[0]).toEqual(baseline[1]);
		return (
			statement.split("'stamp'").length -
			1 +
			parameters.filter((p) => p === "stamp").length
		);
	};
	const once = await read(false);
	expect(once).toBeGreaterThan(0);
	expect(await read(true)).toBe(once);
});

test("stable datetime conversions use device fields in switch and bracket comparisons", async () => {
	const { check } = await fixture();
	const same = datetimeLiteral("2026-01-15T05:00:00Z");
	for (const [prefix, suffix, expected] of [
		["pen", "ding", "other"],
		// Core's fixed seconds slice is empty even though SQL accepts the clock.
		["2026-01-15T", "05:00Z", "other"],
		["2026-01-15T", "06:00:00+01:00", "same"],
		["", "", "blank"],
	] as const) {
		const value = datetimeCoerce(
			concat(term(literal(prefix)), term(literal(suffix))),
		);
		const selected = switchExpr(
			value,
			[
				switchCase(literal(null), term(literal("blank"))),
				switchCase(same, term(literal("same"))),
			],
			term(literal("other")),
		);
		await check("switch", selected, 0, expected, "sort");
		const blank = literal(null);
		await check("absence", isBlank(value), 0, expected === "blank");
		await check("blank equality", eq(value, blank), 0, expected === "blank");
		await check("blank inequality", neq(blank, value), 0, expected !== "blank");
		await check(
			"blank membership",
			isIn(value, blank),
			0,
			expected === "blank",
		);
		await check(
			"bracket membership",
			isIn(value, same, blank),
			0,
			expected !== "other",
			"bracket",
		);
		await check(
			"bracket switch",
			eq(selected, literal(expected)),
			0,
			true,
			"bracket",
		);
		await check(
			"bracket equality",
			eq(value, same),
			0,
			expected === "same",
			"bracket",
		);
		await check(
			"bracket inequality",
			neq(same, value),
			0,
			expected !== "same",
			"bracket",
		);
	}
});

test("a blank switch arm preserves folded instants and reads nullable epoch days once", async () => {
	const { db, ctx, check } = await fixture();
	const viewerTimeZone = "Pacific/Kiritimati";
	const same = switchCase(
		datetimeLiteral("2000-01-01T00:00:00Z"),
		term(literal("same")),
	);
	const blank = switchCase(literal(null), term(literal("blank")));
	const select = (on: Expression, mixed = true) =>
		switchExpr(on, mixed ? [blank, same] : [same], term(literal("other")));
	// A worker's calendar can move this day. A comparison scales it
	// from the UTC epoch even with a preceding blank test.
	const day = datetimeCoerce(term(literal(10957)));
	await check("one arm", select(day, false), 0, "same", "sort", viewerTimeZone);
	await check("blank first", select(day), 0, "same", "sort", viewerTimeZone);
	const offset = term(datetimeLiteral("2000-01-01T14:00:00+14:00"));
	await check(
		"folded offset",
		eq(select(offset), literal("same")),
		0,
		true,
		"bracket",
		viewerTimeZone,
	);

	const days: Expression = {
		kind: "call",
		fn: "sleep",
		args: [term(literal(0)), term(prop("visit", "days"))],
	};
	const visit: CaseType = {
		name: "visit",
		properties: [{ name: "days", label: proseText("Days"), data_type: "int" }],
	};
	const context = {
		...ctx,
		caseTypeSchemas: new Map([["visit", visit]]),
		devicePropertyTypes: { visit: { days: "int" as const } },
		bindings: { ...ctx.bindings, viewerTimeZone },
	};
	const answer = compileExpression(
		select(datetimeCoerce(days), false),
		context,
	);
	const rows = [
		{ case_id: "a", case_type: "visit", properties: { days: 10957 } },
		{ case_id: "b", case_type: "visit", properties: {} },
		{ case_id: "c", case_type: "visit", properties: { days: 0 } },
		{ case_id: "d", case_type: "visit", properties: { days: "pending" } },
	];
	const query = sql<{ result: string }>`select ${answer} as result
		from jsonb_populate_recordset(null::cases, ${JSON.stringify(rows)}::jsonb) as c order by c.case_id`;
	expect(
		query.compile(db).parameters.filter((p) => p === SLEEP_NEGATIVE),
	).toHaveLength(1);
	expect((await query.execute(db)).rows.map((row) => row.result)).toEqual([
		"same",
		"other",
		"other",
		"other",
	]);
	// A bare comparison calls date() on present text. A matching
	// lowered comparison first must skip that conversion altogether.
	for (const [name, filter] of Object.entries(savedDayFilters)) {
		const read = async (row: (typeof rows)[number]) => {
			const query = sql<{
				matched: boolean;
			}>`select ${compileListFilter(filter, context)} as matched
				from jsonb_populate_record(null::cases, ${JSON.stringify(row)}::jsonb) as c`;
			expect(
				query.compile(db).parameters.filter((p) => p === SLEEP_NEGATIVE),
			).toHaveLength(1);
			return (await query.execute(db)).rows[0].matched;
		};
		if (name.endsWith("MomentFirst"))
			expect(await read(rows[0]), name).toBe(true);
		else
			await expect(read(rows[0]), name).rejects.toMatchObject({
				code: "22007",
			});
		expect(await read(rows[1]), name).toBe(name.startsWith("in"));
		await expect(read(rows[3]), name).rejects.toMatchObject({ code: "22007" });
	}
});

test("an integer and a decimal keep numeric tolerance and epoch days in a row test", async () => {
	const { check } = await fixture();
	const choose = (n: number) =>
		ifExpr(
			eq(literal("a"), literal("a")),
			term(literal(n)),
			term(literal(1.5)),
		);
	const value = choose(7);
	const near = literal(7.0000000000005);
	const selected = switchExpr(
		value,
		[switchCase(near, term(literal("yes")))],
		term(literal("no")),
	);
	for (const mode of ["list", "bracket"] as const) {
		await check("numeric equality", eq(value, near), 0, true, mode);
		await check(
			"numeric membership",
			isIn(value, literal(1), near),
			0,
			true,
			mode,
		);
		await check("numeric switch", eq(selected, literal("yes")), 0, true, mode);
		await check(
			"epoch day",
			eq(dateCoerce(choose(10957)), dateLiteral("2000-01-01")),
			0,
			true,
			mode,
		);
	}
});

test("a pass-through number keeps the printed clock conversion", async () => {
	const { check } = await fixture();
	for (const mode of ["list", "bracket"] as const)
		for (const [name, filter] of Object.entries(passedNumberFilters))
			await check(name, filter, 0, false, mode);
});

test("a comparison reads the chosen text or number even without a property", async () => {
	const { check } = await fixture();
	const yes = eq(literal("a"), literal("a"));
	const nested = ifExpr(
		yes,
		ifExpr(yes, term(literal("pending")), term(literal(7))),
		term(literal(8)),
	);
	await check("nested text", eq(nested, literal(7)), 0, false, "list");
	for (const first of [true, false]) {
		const value = ifExpr(
			eq(literal("a"), literal(first ? "a" : "b")),
			term(literal(7)),
			term(literal("007")),
		);
		const delayed: Expression = {
			kind: "call",
			fn: "sleep",
			args: [term(literal(0)), value],
		};
		const day = ifExpr(
			value.cond,
			term(literal("2000-01-01")),
			term(literal(10957)),
		);
		for (const mode of ["list", "bracket"] as const) {
			await check(
				"mixed day",
				eq(dateCoerce(day), dateLiteral("2000-01-01")),
				0,
				true,
				mode,
			);
			await check("numeric match", eq(value, literal(7)), 0, true, mode);
			await check("text comparison", eq(value, literal("7")), 0, first, mode);
			await check(
				"membership",
				isIn(delayed, literal(1), literal(7)),
				0,
				true,
				mode,
			);
			const selected = switchExpr(
				value,
				[switchCase(literal(7), term(literal("yes")))],
				term(literal("no")),
			);
			await check("switch", eq(selected, literal("yes")), 0, true, mode);
		}
	}
});

test("a choice and plain text keep their spelling until compared with a number", async () => {
	const { check } = await fixture();
	for (const first of [true, false]) {
		const value = ifExpr(
			eq(literal("a"), literal(first ? "a" : "b")),
			term(literal("007")),
			term(qualifiedLiteral("7", "single_select")),
		);
		await check("numeric match", eq(value, literal(7)), 0, true, "list");
		await check("text comparison", eq(value, literal("7")), 0, !first, "list");
		await check(
			"membership",
			isIn(value, literal(1), literal(7)),
			0,
			true,
			"list",
		);
	}
});

test("bare comparisons preserve quoted dates and times selected alongside text", async () => {
	const { check } = await fixture();
	for (const timestamp of [
		dateLiteral("2026-01-15"),
		qualifiedLiteral("05:00:00", "time"),
		datetimeLiteral("2026-01-15T05:00:00Z"),
	]) {
		for (const first of [true, false]) {
			const value: Expression = {
				kind: "call",
				fn: "cond",
				args: [
					eq(literal("a"), literal(first ? "a" : "b")),
					term(literal("007")),
					term(timestamp),
				],
			};
			await check("numeric match", eq(value, literal(7)), 0, first, "list");
			await check(
				"membership",
				isIn(value, literal(1), literal(7)),
				0,
				first,
				"list",
			);
		}
	}
});

test("a bare comparison reads a custom timestamp as text like a quoted timestamp", async () => {
	const { db, ctx } = await fixture();
	const rows = ["go", "wait"].map((raw_text) => ({
		case_id: raw_text,
		case_type: "visit",
		properties: { raw_text, stamp: "2026-01-15T05:00:00.000000Z" },
	}));
	const value = savedClockOrCode;
	const read = async (predicate: Expression) => {
		const query = sql<{
			matched: boolean;
		}>`select ${compileListFilter(predicate, ctx)} as matched
			from jsonb_populate_recordset(null::cases, ${JSON.stringify(rows)}::jsonb) as c order by c.case_id`;
		expect((await query.execute(db)).rows.map((row) => row.matched)).toEqual([
			true,
			false,
		]);
		const { sql: statement, parameters } = query.compile(db);
		return (
			statement.split("'stamp'").length -
			1 +
			parameters.filter((p) => p === "stamp").length
		);
	};
	const once = await read(eq(value, literal(7)));
	expect(once).toBeGreaterThan(0);
	expect(await read(isIn(value, literal(5), literal(6), literal(7)))).toBe(
		once,
	);
	await read(
		eq(
			switchExpr(
				value,
				[switchCase(literal(7), term(literal("yes")))],
				term(literal("no")),
			),
			literal("yes"),
		),
	);
});

test("a nested midnight reads a restored day as text and a calculated day as a number", async () => {
	const { db, ctx } = await fixture();
	const visit: CaseType = {
		name: "visit",
		properties: [{ name: "days", label: proseText("Days"), data_type: "int" }],
	};
	const days = term(prop("visit", "days"));
	const zero = term(literal(0));
	const fallback = datetimeLiteral("2026-01-15T05:00:00Z");
	const target = datetimeLiteral("2000-01-01T00:00:00Z");
	for (const guarded of [true, false]) {
		const read = async (
			value: Expression,
			expected: typeof target,
			stored?: string | number,
		) => {
			const date = datetimeCoerce(value);
			const nested = guarded
				? coalesce(date, term(fallback))
				: ifExpr(eq(zero, zero), date, term(fallback));
			const result = compileExpression(eq(nested, expected), {
				...ctx,
				caseTypeSchemas: new Map([["visit", visit]]),
				devicePropertyTypes: { visit: { days: "int" } },
			});
			const row = {
				case_id: "v",
				case_type: "visit",
				properties: { days: stored },
			};
			const query = sql<{ matches: boolean }>`select ${result} as matches
				from jsonb_populate_record(null::cases, ${JSON.stringify(row)}::jsonb) as c`;
			return (await query.execute(db)).rows[0].matches;
		};
		// date(days) parses the restored spelling. Arithmetic first converts
		// the same leaf to a number, which date() counts from the epoch.
		await expect(read(days, target, 10957)).rejects.toMatchObject({
			code: "22007",
		});
		expect(await read(days, target, "2000-01-01")).toBe(true);
		expect(await read(arith("+", days, zero), target, 10957)).toBe(true);
		// Only a guarded blank falls back. NaN always leaves the suffix.
		expect(await read(days, fallback)).toBe(guarded);
		expect(await read(arith("quotient", zero, zero), fallback)).toBe(false);
	}
});

test("a branch reads a numeric test once and coalesce runs both passes", async () => {
	const { check } = await fixture();
	for (const { clock, filter, draws, reader } of instantBranchFilters) {
		try {
			await check(clock, filter, draws, true, "bracket", reader);
		} catch (cause) {
			throw new Error(`Failed to check ${clock}`, { cause });
		}
	}
	await check("typed clock in UTC", typedClockFilter, 2 * 23, true, "bracket");
});

test.each([
	{ mode: "bracket" as const, filter: mixedDrawClockFilter, draws: 21 },
	{ mode: "list" as const, filter: mixedStableClockFilter, draws: 0 },
])(
	"mixed clock branches give a day with no time in a $mode test",
	async ({ mode, filter, draws }) => {
		const { check } = await fixture();
		await check("mixed clock branches", filter, draws, false, mode);
	},
);

test("a New York evening has a fractional day on Android and reaches midnight on Web Apps", async () => {
	const { check } = await fixture();
	for (const [epoch, expected] of [
		["device-zone", true],
		["utc", false],
	] as const) {
		await check(
			"stable evening",
			stableFraction,
			0,
			expected,
			"bracket",
			"America/New_York",
			epoch,
		);
		await check(
			"fresh evening",
			freshFraction,
			12,
			expected,
			"bracket",
			"America/New_York",
			epoch,
		);
	}
});

test("stable calendar correction starts from the written day", async () => {
	const { db, ctx } = await fixture();
	const raw = term(prop("visit", "raw_text"));
	const random: Expression = { kind: "call", fn: "random", args: [] };
	// Force the field-by-field reader without changing the selected value.
	const fresh = ifExpr(lt(random, literal(1)), raw, term(literal("")));
	const day = (text: Expression) =>
		compileExpression(dateCoerce(datetimeCoerce(text)), ctx);
	const rows = [
		"1500-12-25T05:00:00Z",
		"1500-03-01T00:15:00+01:00",
		"0000-01-01T05:00:00Z",
		"1582-10-15T00:15:00+01:00",
		"2024-12-31T23:45:00-01:00",
	].map((raw_text, index) => ({
		case_type: "visit",
		case_id: String(index),
		properties: { raw_text },
	}));
	const result =
		await sql`select (${day(raw)})::text as stable, (${day(fresh)})::text as fresh
		from jsonb_populate_recordset(null::cases, ${JSON.stringify(rows)}::jsonb) as c
		order by c.case_id`.execute(db);
	// SQL dates name the absolute day. Core validates the corrected date
	// in the Gregorian calendar and applies its Julian adjustment once.
	expect(result.rows).toEqual(
		[
			"1501-01-04",
			"1500-03-09",
			"0002-12-30 BC",
			"1582-10-24",
			"2025-01-01",
		].map((date) => ({ stable: date, fresh: date })),
	);
});

test("stable calendar correction displays Core’s date and the absolute weekday", async () => {
	const { check } = await fixture();
	for (const [date, expected] of [
		["1500-12-25", "1500-12-25 Fri"],
		["1500-03-01", "1500-03-01 Sun"],
		["0000-06-15", "0001-06-15 Tue"],
		["1582-10-04", "1582-10-04 Thu"],
		["1582-10-05", "1582-10-15 Fri"],
		["1582-10-15", "1582-10-15 Fri"],
	] as const) {
		const clock = datetimeCoerce(
			concat(term(literal(`${date}T`)), term(literal("05:00:00Z"))),
		);
		await check(date, formatDate(clock, "%Y-%m-%d %a"), 0, expected);
	}
});

test("a missing leap day cannot displace the selected day in a case update", async () => {
	const { db, ctx } = await fixture();
	const result = await sql`select
		${compileSubmissionValue(leapSelection, ctx, true)} as selected,
		${compileSubmissionValue(leapLast, ctx, true)} as first,
		${compileRecordColumnValue(leapSelection, ctx)} as displayed
		from (values ('row')) as c(case_id)`.execute(db);
	expect(result.rows).toEqual([
		{ selected: "1500-03-01", first: "1500-02-28", displayed: "1500-03-01" },
	]);
});

test("a missing leap day fails when compared but yields to a fallback", async () => {
	const { check } = await fixture();
	for (const mode of ["list", "bracket"] as const)
		for (const [name, filter] of Object.entries(missingLeapFilters))
			await expect(
				check(name, filter, 0, false, mode),
				name,
			).rejects.toMatchObject({ code: "22007" });
});

test("a calculated day and a quoted bound use the same calendar in a range", async () => {
	const { check } = await fixture();
	for (const mode of ["list", "bracket"] as const) {
		for (const [name, filter] of Object.entries(historicalDayFilters))
			await check(name, filter, 0, true, mode);
		const day = dateCoerce(term(datetimeLiteral("1500-12-25T05:00:00Z")));
		await check(
			"strict bound",
			lt(dateLiteral("1500-12-25"), day),
			0,
			false,
			mode,
		);
	}
});

test("a calculated day compares and prints on Core’s calendar while arithmetic keeps the absolute day", async () => {
	const { db, ctx, check } = await fixture();
	const day = dateCoerce(term(datetimeLiteral("1500-12-25T05:00:00Z")));
	const written = dateLiteral("1500-12-25");
	const absolute = dateLiteral("1501-01-04");
	const selected = ifExpr(eq(literal(1), literal(1)), day, term(absolute));
	const zero = term(literal(0));
	const noDay = dateCoerce(arith("div", zero, zero));
	for (const mode of ["list", "bracket"] as const) {
		await check(mode, eq(day, written), 0, true, mode);
		await check(mode, eq(absolute, selected), 0, false, mode);
		await check(mode, eq(noDay, literal("")), 0, false, mode);
	}
	await check("joined", concat(day, term(literal(""))), 0, "1500-12-25");
	await check("sorted", selected, 0, "1500-12-25", "sort");
	await check(
		"switch",
		switchExpr(
			day,
			[switchCase(written, term(literal("yes")))],
			term(literal("no")),
		),
		0,
		"yes",
	);
	const number: Expression = { kind: "call", fn: "number", args: [day] };
	const next = dateAdd(day, "days", term(literal(1)));
	const result = await sql`select
		${compileRecordColumnValue(next, { ...ctx, reading: "results" })} as tomorrow,
		${compileRecordColumnValue(dateCoerce(term(literal(-171296))), ctx)} as elapsed,
		${compileSubmissionValue(day, ctx, true)} as direct,
		${compileSubmissionValue(selected, ctx, true)} as selected,
		${compileExpression(number, ctx)} as days
		from (values ('a')) as c(case_id)`.execute(db);
	expect(result.rows).toEqual([
		{
			tomorrow: "1500-12-26",
			elapsed: "1500-12-25",
			direct: "1500-12-25",
			selected: "1500-12-25",
			days: -171296,
		},
	]);
});

test("a calculated year keeps the spelling of its consumer", async () => {
	const { db, ctx, check } = await fixture();
	for (const mode of ["list", "bracket"] as const)
		for (const [name, filter] of Object.entries(yearWidthFilters))
			await check(name, filter, 0, true, mode);
	const quoted = term(dateLiteral("0021-06-15"));
	const result = await sql`select
		${compileRecordColumnValue(shortYearDay, ctx)} as displayed,
		${compileSubmissionValue(shortYearDay, ctx, true)} as direct,
		${compileSubmissionValue(coalesce(shortYearDay, quoted), ctx, true)} as calculated,
		${compileSubmissionValue(coalesce(quoted, shortYearDay), ctx, true)} as quoted
		from (values ('a')) as c(case_id)`.execute(db);
	expect(result.rows).toEqual([
		{
			displayed: "21-06-15",
			direct: "21-06-15",
			calculated: "21-06-15",
			quoted: "0021-06-15",
		},
	]);
});

test("a typed date supplies its displayed day to a UTC midnight comparison", async () => {
	const { check } = await fixture();
	const day = dateCoerce(term(datetimeLiteral("1500-12-25T05:00:00Z")));
	// SQL stores the absolute day as 1501-01-04. Core formats the Date
	// before appending midnight, so the comparison still reads December 25.
	await check(
		"typed date at midnight",
		eq(datetimeCoerce(day), datetimeLiteral("1500-12-25T00:00:00Z")),
		0,
		true,
		"bracket",
	);
});

test("a calculated sort keeps the midnight suffix of a numeric NaN", async () => {
	const { check } = await fixture();
	await check("mixed switch", nanMidnightSwitch, 0, "other", "sort");
});

test("a day number in a fallback supplies the same displayed day at midnight", async () => {
	const { check } = await fixture();
	// 171296 days before the epoch is 1501-01-04 in PostgreSQL and
	// 1500-12-25 on Core's calendar. A fallback prints format-date(date(n)).
	const first = datetimeCoerce(term(literal(-171296)));
	const later = term(datetimeLiteral("2000-01-01T00:00:00Z"));
	await check(
		"day number at midnight",
		eq(coalesce(first, later), datetimeLiteral("1500-12-25T00:00:00Z")),
		0,
		true,
		"bracket",
	);
});

test("a bare comparison reads the same calendar spelling of midnight", async () => {
	const { check } = await fixture();
	const day = dateCoerce(term(datetimeLiteral("1500-12-25T05:00:00Z")));
	for (const value of [day, term(literal(-171296))]) {
		await check(
			"formatted midnight",
			{
				...eq(
					datetimeCoerce(value),
					datetimeLiteral("1500-12-25T00:00:00.000Z"),
				),
				heldCoreComparison: true,
			},
			0,
			true,
		);
	}
});

test("stable calendar correction preserves written dates through selections", async () => {
	const { check } = await fixture();
	const written = term(dateLiteral("1500-12-25"));
	const elapsed = dateCoerce(term(literal(-171655)));
	for (const value of [
		written,
		dateCoerce(written),
		dateCoerce(dateCoerce(written)),
		dateCoerce(ifExpr(eq(literal(1), literal(1)), written, elapsed)),
		dateCoerce(
			switchExpr(term(literal(1)), [switchCase(literal(1), written)], elapsed),
		),
		dateCoerce(coalesce(term(literal(null)), written, elapsed)),
	])
		await check(
			value.kind,
			formatDate(value, "%Y-%m-%d %a"),
			0,
			"1500-12-25 Fri",
		);
	await check(
		"year zero",
		formatDate(term(dateLiteral("0000-06-15")), "%Y-%m-%d %a"),
		0,
		"0001-06-15 Tue",
	);
	// Arithmetic already gives an absolute day. Re-reading those fields
	// as a written date would move the result a second time.
	const tomorrow = (date: Expression): Expression => ({
		kind: "date-add",
		date,
		interval: "days",
		quantity: term(literal(1)),
	});
	await check(
		"elapsed day",
		formatDate(tomorrow(elapsed), "%Y-%m-%d"),
		0,
		"1500-01-02",
	);
	await check(
		"written day",
		formatDate(tomorrow(written), "%Y-%m-%d"),
		0,
		"1500-12-26",
	);
	const before = term(dateLiteral("1582-10-04"));
	await check(
		"calendar change",
		formatDate(tomorrow(before), "%Y-%m-%d"),
		0,
		"1582-10-15",
	);
	await check(
		"next day",
		formatDate(tomorrow(tomorrow(before)), "%Y-%m-%d"),
		0,
		"1582-10-16",
	);
});

test("stable calendar correction distinguishes restored dates from elapsed days", async () => {
	const { db, ctx } = await fixture();
	const visit: CaseType = {
		name: "visit",
		properties: [
			{ name: "born", label: proseText("Birth date"), data_type: "date" },
		],
	};
	const rows = ["1500-12-25", "pending", undefined].map((born, i) => ({
		case_id: String(i),
		case_type: "visit",
		properties: { born },
		opened_on: "1500-03-01T02:00:00Z",
		modified_on: "1500-03-01T03:00:00Z",
	}));
	for (const reading of ["casedb", "results"] as const) {
		const label = (value: Expression) =>
			compileExpression(formatDate(value, "%Y-%m-%d %a"), {
				...ctx,
				reading,
				caseTypeSchemas: new Map([["visit", visit]]),
				devicePropertyTypes: { visit: { born: "date" } },
				bindings: { ...ctx.bindings, viewerTimeZone: "America/New_York" },
			});
		const born = term(prop("visit", "born"));
		const fallback = dateCoerce(
			coalesce(born, dateCoerce(term(literal(-171655)))),
		);
		// Restored DateData and the opened day in a Search result both
		// start from the UTC date fields, even before local midnight.
		const metadata = term(
			prop("visit", reading === "casedb" ? "last_modified" : "date_opened"),
		);
		const result =
			await sql`select ${label(born)} as born, ${label(fallback)} as fallback,
			${label(term(prop("visit", "date_opened")))} as opened, ${label(dateCoerce(metadata))} as restored
			from jsonb_populate_recordset(null::cases, ${JSON.stringify(rows)}::jsonb) as c
			order by c.case_id`.execute(db);
		expect(result.rows, reading).toEqual(
			["1500-12-25 Fri", null, null].map((born) => ({
				born,
				fallback: born ?? "1500-01-01 Wed",
				opened: "1500-03-01 Sun",
				restored: "1500-03-01 Sun",
			})),
		);
	}
});

test("a held clock can display a Julian leap day", async () => {
	const { db, ctx } = await fixture();
	// A Date already holds an instant. Its Julian February 29 can be
	// formatted even when the same day entered as text fails validation.
	const start: Expression = { kind: "now", clock: "form-start" };
	for (const [formStartedAt, viewerTimeZone, expected] of [
		[
			"2023-01-01T00:00:00Z",
			"UTC",
			"2023 23 01 1 January Jan 01 1 Sunday Sun 0 00:00 Z",
		],
		[
			"2023-12-30T23:59:00Z",
			"UTC",
			"2023 23 12 12 December Dec 30 30 Saturday Sat 6 23:59 Z",
		],
		[
			"1500-03-10T07:00:00Z",
			"UTC",
			"1500 00 02 2 February Feb 29 29 Saturday Sat 6 07:00 Z",
		],
		[
			"1582-10-15T00:30:00Z",
			"America/New_York",
			"1582 82 10 10 October Oct 04 4 Thursday Thu 4 19:30 -05",
		],
		[
			"1582-10-15T00:30:00Z",
			"UTC",
			"1582 82 10 10 October Oct 15 15 Friday Fri 5 00:30 Z",
		],
	] as const) {
		const value = compileExpression(
			formatDate(start, "%Y %y %m %n %B %b %d %e %A %a %w %H:%M %Z"),
			{
				...ctx,
				bindings: { ...ctx.bindings, formStartedAt, viewerTimeZone },
			},
		);
		expect((await sql`select ${value} as label`.execute(db)).rows).toEqual([
			{ label: expected },
		]);
	}
});

test("stable calendar correction rejects a day that Core reads as NaN", async () => {
	const { db, ctx } = await fixture();
	// Integer.parseInt accepts these digits for the initial clock. The
	// expression's numeric day slice does not, so the next parse must fail.
	const value = datetimeCoerce(
		concat(term(literal("2026-01-")), term(literal("١٥T05:00:00Z"))),
	);
	const day = compileExpression(dateCoerce(value), ctx);
	await expect(sql`select ${day}`.execute(db)).rejects.toMatchObject({
		code: "22007",
	});
});

test("stable calendar correction leaves an invalid leap day to Core", async () => {
	const { db, ctx } = await fixture();
	const text = concat(term(literal("1500-02-")), term(literal("29T05:00:00Z")));
	const day = compileExpression(dateCoerce(datetimeCoerce(text)), ctx);
	await expect(
		sql`select ${day} where false`.execute(db),
	).resolves.toMatchObject({ rows: [] });
	// DateFields.check uses Gregorian leap years before Calendar places
	// the date. A helper's make_date error would have SQLSTATE 22008.
	await expect(sql`select ${day}`.execute(db)).rejects.toMatchObject({
		code: "22007",
		message: "The saved case value could not be converted to a date.",
	});
});

test("stable timestamp spellings survive if, switch and coalesce", async () => {
	const { db, ctx } = await fixture();
	const compact = term(datetimeLiteral("2026-01-15T05:00:00+0530"));
	const stored = term(prop("visit", "stamp"));
	const choice = prop("visit", "raw_text");
	const rows = [
		{ case_id: "a", case_type: "visit", properties: { raw_text: "quoted" } },
		{
			case_id: "b",
			case_type: "visit",
			properties: { raw_text: "stored", stamp: "2026-01-16T00:00:00Z" },
		},
	];
	for (const selection of [
		ifExpr(eq(choice, literal("quoted")), compact, stored),
		switchExpr(term(choice), [switchCase(literal("quoted"), compact)], stored),
		coalesce(stored, compact),
	]) {
		const day = compileExpression(dateCoerce(selection), ctx);
		const result = await sql`select (${day})::text as day
			from jsonb_populate_recordset(null::cases, ${JSON.stringify(rows)}::jsonb) as c
			order by c.case_id`.execute(db);
		expect(result.rows, selection.kind).toEqual([
			{ day: "2026-01-15" },
			{ day: "2026-01-16" },
		]);
	}
});

test("stable timestamp spellings use Core's offset, fraction and repeated hour", async () => {
	const { check, db, ctx } = await fixture();
	for (const [stamp, zone, expected] of [
		["2026-01-15T05:00:00+0530", "UTC", "00:00:00.000 Z"],
		["2026-01-15T05:00:01.001", "UTC", "05:00:01.000 Z"],
		["2026-11-01T05:30:00Z", "America/New_York", "01:30:00.000 -05"],
	] as const) {
		const literalClock = term(datetimeLiteral(stamp));
		for (const value of [literalClock, dateCoerce(literalClock)])
			await check(
				stamp,
				formatDate(value, "%H:%M:%S.%3 %Z"),
				0,
				expected,
				"filter",
				zone,
			);
	}
	const day = compileExpression(
		dateCoerce(term(datetimeLiteral("2026-01-15T05:00:00+0530"))),
		ctx,
	);
	expect((await sql`select (${day})::text as day`.execute(db)).rows).toEqual([
		{ day: "2026-01-15" },
	]);
});

test("a stable conversion reads the source once and uses Core's clock for each case", async () => {
	const { db, ctx } = await fixture();
	const start = "2026-01-15T";
	const value = datetimeCoerce(
		concat(term(literal(start)), term(prop("visit", "raw_text"))),
	);
	const rows = ["05:00:01.001", "06:00:00+0530"].map((raw_text, index) => ({
		case_type: "visit",
		case_id: String(index),
		properties: { raw_text },
	}));
	for (const input of [value, dateCoerce(value)]) {
		const formatted = compileExpression(formatDate(input, "%H:%M:%S.%3"), ctx);
		const query = sql<{ clock: string }>`select ${formatted} as clock
		from jsonb_populate_recordset(null::cases, ${JSON.stringify(rows)}::jsonb) as c
		order by c.case_id`;
		const { sql: statement, parameters } = query.compile(db);
		expect(
			statement.split(`'${start}'`).length -
				1 +
				parameters.filter((p) => p === start).length,
		).toBe(1);
		expect((await query.execute(db)).rows).toEqual([
			{ clock: "05:00:01.000" },
			{ clock: "01:00:00.000" },
		]);
	}
});

test("a typed call returns its value before the bare formatter reads it", async () => {
	const { check, baseline } = await fixture();
	for (const { reader, clock, filter, draws } of passedClockFilters)
		await check(`${reader} ${clock}`, filter, draws, true, "bracket", reader);
	await check(
		"only the second read reaches format-date",
		eagerClockFilter(baseline[16].draw),
		46,
		true,
		"bracket",
	);
});

test("a bracket compares a stored moment by its instant and formats only the selected text", async () => {
	const { db, ctx } = await fixture();
	const early = datetimeLiteral("2026-01-15T05:00:00Z");
	const later = datetimeLiteral("2027-01-15T05:00:00Z");
	const same = eq(prop("visit", "stamp"), early);
	const year = (value: Expression) =>
		eq(formatDate(value, "%Y"), literal("2026"));
	const bracket = (expression: Expression) =>
		compileCaseDatumNodeTest(expression, {
			...ctx,
			caseDatumPosition: sql<number>`1`,
		});
	const selected = coalesce(
		term(early),
		datetimeCoerce(term(prop("visit", "raw_text"))),
	);
	const local = coalesce(
		datetimeCoerce(
			concat(term(literal("2026-01-15T")), term(literal("05:00:00"))),
		),
		datetimeCoerce(term(prop("visit", "raw_text"))),
	);
	const rows = [
		"2026-01-15T05:00:00.000000Z",
		"2027-01-15T05:00:00.000000Z",
	].map((stamp) => ({
		case_type: "visit",
		properties: { stamp, raw_text: "pending" },
	}));
	const result = await sql`select
		${bracket(year(ifExpr(same, term(early), term(later))))} as matches,
		${bracket(year(selected))} as formatted,
		${compileExpression(eq(selected, early), ctx)} as compared,
		${compileExpression(formatDate(local, "%H:%M"), { ...ctx, bindings: { viewerTimeZone: "America/New_York" } })} as local_time
		from jsonb_populate_recordset(null::cases, ${JSON.stringify(rows)}::jsonb) as c
		order by c.properties->>'stamp'`.execute(db);
	expect(result.rows).toEqual([
		{ matches: true, formatted: true, compared: true, local_time: "05:00" },
		{ matches: false, formatted: true, compared: true, local_time: "05:00" },
	]);
});

test("a selected Date keeps its instant during a repeated hour beside text", async () => {
	const { db, ctx } = await fixture();
	const formStartedAt = "2026-11-01T05:30:00Z";
	const start: Expression = { kind: "now", clock: "form-start" };
	const stamp = term(datetimeLiteral(formStartedAt));
	const context = {
		...ctx,
		bindings: { viewerTimeZone: "America/New_York", formStartedAt },
	};
	const show = (value: Expression) =>
		compileExpression(formatDate(value, "%H:%M %Z"), context);
	const selected = ifExpr(eq(literal(1), literal(1)), start, stamp);
	const query =
		await sql`select ${show(selected)} as kept, ${show(dateCoerce(selected))} as day,
		${show(coalesce(start, stamp))} as chosen, ${show(stamp)} as parsed`.execute(
			db,
		);
	expect(query.rows).toEqual([
		{
			kept: "01:30 -04",
			day: "00:00 -04",
			chosen: "01:30 -04",
			parsed: "01:30 -05",
		},
	]);
});

test("a fresh choice of a Date keeps the first occurrence of a repeated hour", async () => {
	const { db, ctx, baseline, reset } = await fixture(2);
	const formStartedAt = "2026-11-01T05:30:00Z";
	const random: Expression = { kind: "call", fn: "random", args: [] };
	const selected = ifExpr(
		lt(random, literal(1)),
		{ kind: "now", clock: "form-start" },
		term(datetimeLiteral(formStartedAt)),
	);
	const value = compileExpression(formatDate(selected, "%H:%M %Z"), {
		...ctx,
		bindings: { viewerTimeZone: "America/New_York", formStartedAt },
	});
	await reset();
	const result = await sql`select ${value} as clock
		from (values ('row')) as c(case_id)`.execute(db);
	expect(result.rows).toEqual([{ clock: "01:30 -04" }]);
	// The first read sees a day without a T. The fallback takes the
	// selected Date directly, without parsing its ambiguous wall time.
	const next = await sql`select random() as draw`.execute(db);
	expect(next.rows[0]).toEqual(baseline[2]);
});

test("an unreadable day in a month guard cannot move January into February", async () => {
	const { db, ctx, baseline, reset } = await fixture(59);
	const predicate = compileListFilter(
		missingComparisonDay(baseline[12].draw),
		ctx,
	);
	await reset();
	const result =
		await sql`select ${predicate} as matches from (values ('row')) as c(case_id)`.execute(
			db,
		);
	expect(result.rows).toEqual([{ matches: true }]);
	const next = await sql`select random() as draw`.execute(db);
	expect(next.rows[0]).toEqual(baseline[59]);
});

test("an empty zone sign does not negate a later positive offset", async () => {
	const { db, ctx, baseline, reset } = await fixture(59);
	const predicate = compileListFilter(missingOffsetSign(baseline[3].draw), {
		...ctx,
		bindings: { ...ctx.bindings, viewerTimeZone: "Pacific/Kiritimati" },
	});
	await reset();
	const result =
		await sql`select ${predicate} as matches from (values ('row')) as c(case_id)`.execute(
			db,
		);
	expect(result.rows).toEqual([{ matches: true }]);
	expect((await sql`select random() as draw`.execute(db)).rows[0]).toEqual(
		baseline[59],
	);
});

test("a fresh clock fails its first zone parse before the next draw can wait", async () => {
	const { db, ctx, baseline, reset } = await fixture(8);
	const random: Expression = { kind: "call", fn: "random", args: [] };
	const stamp = term(datetimeLiteral("2026-01-15T05:00:00Z"));
	const wait: Expression = {
		kind: "call",
		fn: "sleep",
		args: [term(literal(-1)), stamp],
	};
	const pending = datetimeCoerce(
		concat(term(literal("pen")), term(literal("ding"))),
	);
	// Two draws per read for the T, the zone marker and the day. The
	// first %Z then selects pending on draw eight. Draw nine would fail
	// the wait if the reader collected more fields before parsing %Z.
	const selected = ifExpr(
		eq(random, literal(baseline[8].draw)),
		wait,
		ifExpr(eq(random, literal(baseline[7].draw)), pending, stamp),
	);
	const value = compileCaseDatumNodeTest(
		eq(formatDate(selected, "%H:%M %Z"), literal("05:00 Z")),
		{ ...ctx, caseDatumPosition: sql<number>`1` },
	);
	await reset();
	await expect(
		sql`select ${value} from (values ('row')) as c(case_id)`.execute(db),
	).rejects.toMatchObject({
		code: "22007",
		message: expect.stringContaining("could not be converted to a date"),
	});
	const next = await sql`select random() as draw`.execute(db);
	expect(next.rows[0]).toEqual(baseline[8]);
});

test("sleep evaluates its arguments in order before rejecting the wait or letting its caller parse the result", async () => {
	const { db, ctx } = await fixture();
	const input = prop("visit", "raw_text");
	const early = term(datetimeLiteral("2026-01-15T05:00:00Z"));
	const sleep = (
		value: Expression,
		duration: Expression = term(literal(-1)),
	): Expression => ({
		kind: "call",
		fn: "sleep",
		args: [duration, value],
	});
	const first = ifExpr(
		eq(input, literal("draw")),
		mixedClock(0.5),
		sleep(early),
	);
	const later = ifExpr(
		eq(dateCoerce(term(input)), dateLiteral("2026-01-15")),
		mixedClock(0.5),
		early,
	);
	const row = {
		case_type: "visit",
		case_id: "case",
		properties: { raw_text: "bad" },
	};
	const read = (expression: Expression) => {
		const filter = compileCaseDatumNodeTest(expression, {
			...ctx,
			caseDatumPosition: sql<number>`1`,
		});
		return sql`select ${filter} from jsonb_populate_record(null::cases,${JSON.stringify(row)}::jsonb) as c`.execute(
			db,
		);
	};
	// A failing sibling or a failure inside the duration stops before the
	// selector. A parser around the whole call must also wait for its result.
	for (const expression of [
		eq(coalesce(first, later), early),
		eq(sleep(later, sleep(term(literal(0)))), early),
		instantProofFilters.single.negativeBeforeParse,
	]) {
		await expect(read(expression)).rejects.toMatchObject({
			code: "22P02",
			message: expect.stringContaining(SLEEP_NEGATIVE),
		});
	}
	// A negative number alone still reaches that same selector.
	const nested = coalesce(sleep(later), early);
	await expect(read(eq(nested, early))).rejects.toMatchObject({
		code: "22007",
		message: expect.stringContaining("could not be converted to a date"),
	});
});

test("a single case fails only when it reaches a negative wait", async () => {
	const { db, ctx } = await fixture();
	const wait = (ms: number): Expression => ({
		kind: "call",
		fn: "sleep",
		args: [term(literal(ms)), term(datetimeLiteral("2026-01-15T05:00:00Z"))],
	});
	const read = (stamp: Expression) => {
		const value = compileCaseDatumNodeTest(
			eq(formatDate(stamp, "%Y"), literal("2026")),
			{ ...ctx, caseDatumPosition: sql<number>`1` },
		);
		// Keep a single constant row. With two, the case ID cannot fold
		// into the sentinel cast when PostgreSQL plans a skipped arm.
		return sql<{ matches: boolean }>`select ${value} as matches
			from (values ('row')) as c(case_id)`.execute(db);
	};
	const random: Expression = { kind: "call", fn: "random", args: [] };
	expect((await read(wait(0))).rows).toEqual([{ matches: true }]);
	const skipped = ifExpr(lt(random, literal(1)), wait(0), wait(-1));
	expect((await read(skipped)).rows).toEqual([{ matches: true }]);
	await expect(read(wait(-1))).rejects.toMatchObject({
		code: "22P02",
		message: expect.stringContaining(SLEEP_NEGATIVE),
	});
});

test("a selected timestamp and any explicit date call must parse", async () => {
	const { db, ctx, baseline, reset } = await fixture();
	for (const { clock, filter, draws } of failingInstantFilters) {
		const value = compileCaseDatumNodeTest(filter, {
			...ctx,
			caseDatumPosition: sql<number>`1`,
		});
		await reset();
		await expect(
			sql`select ${value} from (values ('row')) as c(case_id)`.execute(db),
			clock,
		).rejects.toMatchObject({
			code: "22007",
			// The parser reports a fixed error without disclosing case text.
			message: expect.stringContaining("could not be converted to a date"),
		});
		const next = await sql<{ draw: number }>`select random() as draw`.execute(
			db,
		);
		expect(next.rows[0], clock).toEqual(baseline[draws]);
	}
});

test("native comparisons retain their text and only the conversion repeats a read", async () => {
	const { check } = await fixture();
	const stamp = freshClock("06:00:00+01:00");
	const utc = datetimeLiteral("2026-01-15T05:00:00Z");
	await check("same moment", eq(stamp, utc), 62, true);
	await check(
		"native coalesce selects its second read",
		{
			...eq(coalesce(stamp, freshClock("05:00:00Z")), utc),
			heldCoreComparison: true,
		},
		6,
		false,
		"bracket",
	);
	await check(
		"different strings",
		{ ...eq(stamp, utc), heldCoreComparison: true },
		2,
		false,
		"bracket",
	);
	await check(
		"unordered text",
		{
			...lt(stamp, datetimeLiteral("2026-01-16T05:00:00Z")),
			heldCoreComparison: true,
		},
		2,
		false,
	);
	const local = datetimeCoerce(
		concat(term(literal("2026-01-15T")), term(literal("05:00:00"))),
	);
	const passed = (value: Expression): Expression => ({
		kind: "call",
		fn: "sleep",
		args: [{ kind: "call", fn: "random", args: [] }, value],
	});
	const matches = (value: Expression, text: string): Expression => ({
		...eq(value, datetimeLiteral(text)),
		heldCoreComparison: true,
	});
	const formatted = "2026-01-15T05:00:00.000Z";
	await check("raw call", matches(passed(local), formatted), 1, false);
	// The conversion checks the call for blank, then coalesce reads it
	// eagerly and again to select the value that format-date receives.
	const converted = datetimeCoerce(passed(local));
	await check("converted call", matches(converted, formatted), 3, true);
	await check(
		"same moment without milliseconds",
		matches(converted, "2026-01-15T05:00:00Z"),
		3,
		false,
		"bracket",
	);
	const day = passed(dateCoerce(local));
	await check("plain day", eq(day, dateLiteral("2026-01-15")), 1, true);
	await check(
		"converted day",
		matches(datetimeCoerce(day), "2026-01-15T00:00:00.000Z"),
		3,
		true,
	);
	const chosen: Expression = {
		kind: "call",
		fn: "cond",
		args: [term(literal(1)), local, term(utc)],
	};
	await check(
		"stable conditional formats the selected clock in the worker's zone",
		matches(datetimeCoerce(chosen), "2026-01-15T05:00:00.000+05:30"),
		0,
		true,
		"bracket",
		"Asia/Kolkata",
	);
	// uuid(1) consumes one base-36 digit from the same Postgres stream.
	const uuid: Expression = {
		kind: "call",
		fn: "uuid",
		args: [term(literal(1))],
	};
	const one = eq(
		{ kind: "call", fn: "string-length", args: [uuid] },
		literal(1),
	);
	await check("uuid", eq(freshClock("05:00:00Z", one), utc), 44, true);
});

test("a blank guard and the conversion that follows share one printed source", async () => {
	const { db, ctx, check } = await fixture();
	const wrapper = (value: Expression) =>
		datetimeCoerce({
			kind: "call",
			fn: "sleep",
			args: [{ kind: "call", fn: "random", args: [] }, value],
		});
	const local = datetimeCoerce(
		concat(term(literal("2026-01-15T")), term(literal("05:00:00"))),
	);
	const twice = wrapper(wrapper(local));
	// Three reads of the outer wait. Each triggers three inner visits.
	await check("two guards", twice, 12, "2026-01-15T05:00:00.000Z", "sort");
	const statement = (levels: number) => {
		let v: Expression = now();
		for (let i = 0; i < levels; i++) v = wrapper(v);
		const field = compileDeviceTextExpression(v, {
			...ctx,
			deviceCaseCalculation: true,
		});
		return sql`select ${field} from (values ('row')) as c(case_id)`.compile(db);
	};
	const short = statement(4);
	const long = statement(8);
	expect(long.parameters.length).toBeLessThan(3 * short.parameters.length);
	expect(long.sql.length).toBeLessThan(3 * short.sql.length);
});

test("a worker's calendar reads the zone guard, then only the chosen spelling", async () => {
	const { check } = await fixture();
	await check(
		"no offset",
		eq(dateCoerce(freshClock("05:00:00")), dateLiteral("2026-01-15")),
		6,
		true,
	);
	// Two zone checks, 34 date reads in January away from a month boundary,
	// four clock reads, three for seconds and milliseconds, 16 for the
	// offset. Each reads the conversion's length and then its chosen text.
	await check(
		"zoned",
		formatDate(freshClock("06:00:00+01:00"), "%H:%M"),
		118,
		"05:00",
		"sort",
	);
});

test("only a reached third calendar parse stops before its second draw", async () => {
	const { db, ctx, reset, baseline, check } = await fixture();
	const fresh = nestedClockFilter();
	const stable = nestedClockFilter(lt(literal(1), literal(0)));
	const random: Expression = { kind: "call", fn: "random", args: [] };
	const skipped = ifExpr(lt(random, literal(1)), stable, fresh);
	await check(
		"stable branch with a skipped draw",
		skipped,
		1,
		false,
		"bracket",
	);

	const value = compileCaseDatumNodeTest(fresh, {
		...ctx,
		caseDatumPosition: sql<number>`1`,
	});
	await reset();
	await expect(
		sql`select ${value} from (values ('row')) as c(case_id)`.execute(db),
	).rejects.toMatchObject({
		code: "22P02",
		message: expect.stringContaining(LIST_REPLAY_LIMIT),
	});
	const next = await sql<{ draw: number }>`select random() as draw`.execute(db);
	expect(next.rows[0]).toEqual(baseline[1]);
});

test("a nested calendar conversion compiles each fresh source once and reevaluates it at every field", async () => {
	const { db, ctx, reset } = await fixture();
	const day = formatDate(freshClock("06:00:00+01:00"), "%Y-%m-%d");
	const comparison = eq(
		datetimeCoerce(day),
		datetimeLiteral("2026-01-15T00:00:00Z"),
	);
	const value = compileCaseDatumNodeTest(comparison, {
		...ctx,
		caseDatumPosition: sql<number>`1`,
	});
	const query = sql<{
		matched: boolean;
	}>`select ${value} as matched from (values ('row')) as c(case_id)`;
	const compiled = query.compile(db);
	// Inlining even the inner parse once per outer field used to exceed
	// PostgreSQL's 65,535 bind parameters. Hold both parameters and bytes
	// so replacing binds by literals cannot conceal that multiplication.
	expect(compiled.parameters.length).toBeLessThan(2048);
	expect(Buffer.byteLength(compiled.sql)).toBeLessThan(256 * 1024);
	// A single case should stay below PostgreSQL's default JIT threshold.
	// A worktable for each two-read conversion multiplied the estimated
	// work even with a compact statement. Check the plan before executing.
	const explained = await sql<{
		"QUERY PLAN": [{ Plan: { "Total Cost": number } }];
	}>`explain (format json) ${query}`.execute(db);
	expect(explained.rows[0]["QUERY PLAN"][0].Plan["Total Cost"]).toBeLessThan(
		100_000,
	);
	// Midnight with a Z and no fraction takes 22 reads, each evaluating
	// the day for length and for value. The zoned source takes 118 draws.
	await reset();
	const expected = await sql<{
		draw: number;
	}>`select random() as draw from generate_series(0, ${22 * 2 * 118}::int)`.execute(
		db,
	);
	await reset();
	expect((await query.execute(db)).rows).toEqual([{ matched: true }]);
	const next = await sql<{ draw: number }>`select random() as draw`.execute(db);
	expect(next.rows[0]).toEqual(expected.rows.at(-1));
});
