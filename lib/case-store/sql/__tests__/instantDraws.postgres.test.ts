import { type Kysely, sql } from "kysely";
import { expect, test } from "vitest";
import {
	eagerClockFilter,
	failingInstantFilters,
	freshClock,
	freshFraction,
	instantBranchFilters,
	instantDrawFilters,
	mixedClock,
	passedClockFilters,
	stableFraction,
	typedClockFilter,
} from "@/lib/commcare/__tests__/instantDraws";
import type { CaseType } from "@/lib/domain";
import {
	between,
	coalesce,
	concat,
	dateCoerce,
	dateLiteral,
	datetimeCoerce,
	datetimeLiteral,
	eq,
	formatDate,
	ifExpr,
	isIn,
	literal,
	lt,
	prop,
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
} from "../compileExpression";
import { expressionContextFor } from "../compilePredicate";
import type { Database } from "../database";
import { SLEEP_NEGATIVE } from "../sleepWait";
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
async function fixture() {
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
		}>`select random() as draw from generate_series(0, 400)`.execute(db)
	).rows;
	async function check(
		label: string,
		expr: Expression,
		count: number,
		expected: boolean | string,
		mode: "filter" | "bracket" | "sort" = "filter",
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
	}
});

test("a branch reads a numeric test once and coalesce runs both passes", async () => {
	const { check } = await fixture();
	for (const { clock, filter, draws, reader } of instantBranchFilters)
		await check(clock, filter, draws, true, "bracket", reader);
	await check("typed clock in UTC", typedClockFilter, 2 * 23, true, "bracket");
});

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

test("a stable conversion reads the source once and uses Core's clock for each case", async () => {
	const { db, ctx } = await fixture();
	const start = "2026-01-15T";
	const value = datetimeCoerce(
		concat(term(literal(start)), term(prop("visit", "raw_text"))),
	);
	const formatted = compileExpression(
		formatDate(dateCoerce(value), "%H:%M:%S.%3"),
		ctx,
	);
	const rows = ["05:00:01.001", "06:00:00+0530"].map((raw_text, index) => ({
		case_type: "visit",
		case_id: String(index),
		properties: { raw_text },
	}));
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
	for (const {
		clock,
		filter,
		draws,
		invalidText,
		timestampCast,
	} of failingInstantFilters) {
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
			// The date() parser reports a fixed error without disclosing
			// case text. A selected timestamp fails its own database cast.
			message: expect.stringContaining(
				timestampCast ? invalidText : "could not be converted to a date",
			),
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
