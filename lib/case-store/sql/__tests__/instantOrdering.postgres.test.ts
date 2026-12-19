// Nova-authored comparisons order and equate date-and-time values by the
// instants they name, in every zone, over the operand and pair table Core's
// `InstantOrderingRuntimeTest` and Preview's lowering read. The table holds
// no expected value: as the native reader computes each verdict from
// `java.time`, this test computes it from each operand's instant, in integer
// microseconds.
//
// Not every row of the table can reach this boundary, and each exclusion is
// a property of the row, not of the result:
//
// - `control: "wall-clock"` rows compare `double(coalesce(x, ''))`, a number
//   of a temporal value, which no profile with a Postgres target admits.
// - The seven malformed spellings the device lowering reads as a number
//   (`lib/commcare/xpath/wire/instant.ts`: a space for `T`, an impossible calendar, a bare
//   trailing `+`, `-` or `.`, `T-4:30:00Z`, `04:30:00e5Z`) disagree by design:
//   Postgres reads no instant from them. None is a spelling Nova, HQ or a
//   device writes.
// - The nine-digit fraction is listed as malformed, yet both the lowering
//   and Postgres read it as an instant, so the table's "no instant" is not
//   its meaning here.
// - `now()` cannot be pinned to the table's fixed clock, so the rows of a
//   pair that reads `now` are moved by the transaction's own clock: every
//   operand of such a pair keeps its distance from the fixed clock.
//
// A device parses case XML before evaluating a custom property. A padded
// UTC timestamp becomes a valid instant there. HQ Search takes one indexed
// property and a request value, whose native timestamp windows have their own
// coverage in compileTerm.harness.postgres.test.ts and test_csql_payload.py.
import { sql } from "kysely";
import { describe } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	type InstantOperand,
	type InstantOperator,
	type InstantPair,
	instantFixedClock,
	instantOperators,
	instantOrderingPairs,
} from "@/lib/commcare/__tests__/instantOrderingTable";
import type { CaseType, Expression } from "@/lib/domain";
import {
	arith,
	coalesce,
	dateCoerce,
	dateLiteral,
	datetimeCoerce,
	datetimeLiteral,
	eq,
	formField,
	gt,
	gte,
	ifExpr,
	literal,
	lt,
	lte,
	neq,
	not,
	now,
	prop,
	term,
	today,
} from "@/lib/domain/expression/builders";
import type { CaseReading } from "@/lib/domain/expression/temporalType";
import type { ComparisonKind } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import {
	compileCaseDatumNodeTest,
	compileExpression,
} from "../compileExpression";
import {
	compilePredicate,
	expressionContextFor,
	type PredicateCompileContext,
} from "../compilePredicate";
import { expect, makeCaseRow, test } from "./setup";

const APP = "app-pred-compiler";
const PROJECT = "owner-pred-compiler";
const TYPE = "pair";
const SCHEMAS = new Map<string, CaseType>([
	[
		TYPE,
		{
			name: TYPE,
			properties: [
				{ name: "l", label: proseText("Left"), data_type: "datetime" },
				{ name: "r", label: proseText("Right"), data_type: "datetime" },
				{ name: "ld", label: proseText("Left day"), data_type: "date" },
				{ name: "rd", label: proseText("Right day"), data_type: "date" },
				{ name: "shape", label: proseText("Shape"), data_type: "text" },
			],
		},
	],
]);

const LOWERING_NUMERIC_MALFORMED = new Set([
	"2026-01-02 04:30:00Z",
	"2026-13-45T99:99:99Z",
	"2026-01-02T04:30:00+",
	"2026-01-02T04:30:00-",
	"2026-01-02T04:30:00.",
	"2026-01-02T-4:30:00Z",
	"2026-01-02T04:30:00e5Z",
]);
const NINE_DIGIT_FRACTION = "2026-01-02T04:30:00.123456789Z";

/** Viewer zone and a session zone apart from it, so neither decides. */
const ZONES = [
	["UTC", "Pacific/Kiritimati"],
	["America/New_York", "Asia/Kolkata"],
	["Asia/Kolkata", "UTC"],
	["Pacific/Kiritimati", "America/New_York"],
] as const;
const READINGS: readonly CaseReading[] = ["casedb", "results"];

const COMPARE: Record<
	InstantOperator,
	(left: Expression, right: Expression) => Expression
> = {
	"<": lt,
	"<=": lte,
	">": gt,
	">=": gte,
	"=": eq,
	"!=": neq,
};

function isExcluded(pair: InstantPair): boolean {
	if (pair.control === "wall-clock") return true;
	return [pair.left, pair.right].some(
		(operand) =>
			operand.held === "malformed" &&
			(LOWERING_NUMERIC_MALFORMED.has(operand.value) ||
				operand.value === NINE_DIGIT_FRACTION),
	);
}

/** Integer microseconds of a UTC ISO instant with 0 to 6 fraction digits. */
function micros(iso: string): bigint {
	const match = /^(.*T\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/.exec(iso);
	if (match === null) throw new Error(`'${iso}' is no UTC instant.`);
	const seconds = BigInt(Date.parse(`${match[1]}Z`)) * BigInt(1_000);
	return seconds + BigInt((match[2] ?? "").padEnd(6, "0"));
}

/** `yyyy-MM-ddTHH:mm:ss.ffffffZ`. */
function utcText(value: bigint): string {
	const whole = new Date(Number(value / BigInt(1_000_000)) * 1_000)
		.toISOString()
		.slice(0, 19);
	const fraction = (value % BigInt(1_000_000)).toString().padStart(6, "0");
	return `${whole}.${fraction}Z`;
}

/** Core's datetime text written in a zone: `yyyy-MM-ddTHH:mm:ss.SSS±HH:MM`. */
function coreText(value: bigint, zone: string): string {
	const millis = Number(value / BigInt(1_000));
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		})
			.formatToParts(new Date(millis))
			.map((part) => [part.type, part.value]),
	);
	const wall = Date.UTC(
		Number(parts.year),
		Number(parts.month) - 1,
		Number(parts.day),
		Number(parts.hour),
		Number(parts.minute),
		Number(parts.second),
	);
	const offset = Math.round((wall - Math.floor(millis / 1000) * 1000) / 60_000);
	const sign = offset < 0 ? "-" : "+";
	const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
	const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
	const ms = String(millis % 1000).padStart(3, "0");
	return `${new Date(wall).toISOString().slice(0, 19)}.${ms}${sign}${hours}:${minutes}`;
}

type Side = "left" | "right";
type SideKind = "datetime" | "date" | "date-coerced" | "now";

function sideKind(operand: InstantOperand): SideKind {
	if (operand.held === "now") return "now";
	if (operand.held === "date" || operand.held === "date-text")
		return operand.datetimeCoerce ? "date-coerced" : "date";
	return "datetime";
}

/** The operand as its runtime holds it: stored text and its instant (none
 *  for text that names no instant). `shift` moves a `now` pair onto the
 *  transaction's clock. */
function resolve(
	operand: InstantOperand,
	shift: bigint,
): { readonly text?: string; readonly instant?: bigint } {
	switch (operand.held) {
		case "datetime":
		case "now": {
			const instant = micros(operand.instant) + shift;
			return { text: utcText(instant), instant };
		}
		case "text": {
			const instant = micros(operand.instant) + shift;
			return {
				text: shift === BigInt(0) ? operand.value : utcText(instant),
				instant,
			};
		}
		case "core-text": {
			const instant = micros(operand.instant);
			return { text: coreText(instant, operand.writerZone), instant };
		}
		case "date":
		case "date-text":
			// A day orders as its UTC midnight; a coerced day is that instant.
			return {
				text: operand.value,
				instant: micros(`${operand.value}T00:00:00Z`),
			};
		case "malformed":
			return { text: operand.value };
	}
}

function readInstant(value: ReturnType<typeof resolve>, reading: CaseReading) {
	if (value.instant !== undefined || reading !== "casedb" || !value.text)
		return value.instant;
	// CaseXmlParser applies Java String.trim() to XML element text. Of the
	// remaining malformed operands only padded UTC instants become valid.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: XML payload of Java String.trim(), excluding NUL which Postgres disallows.
	const text = value.text.replace(/^[\x01-\x20]+|[\x01-\x20]+$/g, "");
	return text !== value.text &&
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(text)
		? micros(text)
		: undefined;
}

function verdict(
	operator: InstantOperator,
	left: bigint | undefined,
	right: bigint | undefined,
): boolean {
	// No instant on either side: no ordering holds, `=` is false and `!=`
	// is its negation, as the device lowering's NaN gives.
	if (left === undefined || right === undefined) return operator === "!=";
	switch (operator) {
		case "<":
			return left < right;
		case "<=":
			return left <= right;
		case ">":
			return left > right;
		case ">=":
			return left >= right;
		case "=":
			return left === right;
		case "!=":
			return left !== right;
	}
}

function operandExpression(kind: SideKind, side: Side): Expression {
	const name = side === "left" ? "l" : "r";
	switch (kind) {
		case "now":
			return now();
		case "datetime":
			return term(prop(TYPE, name));
		case "date":
			return term(prop(TYPE, `${name}d`));
		case "date-coerced":
			return datetimeCoerce(term(prop(TYPE, `${name}d`)));
	}
}

interface SeededPair {
	readonly id: string;
	readonly caseId: string;
	readonly shape: string;
	readonly left: SideKind;
	readonly right: SideKind;
	readonly leftInstant: ReturnType<typeof resolve>;
	readonly rightInstant: ReturnType<typeof resolve>;
}

async function seedPairs(
	db: PredicateCompileContext["db"],
): Promise<SeededPair[]> {
	const { nowMicros } = await sql<{
		nowMicros: string;
	}>`select (extract(epoch from now()) * 1000000)::bigint::text as "nowMicros"`
		.execute(db)
		.then((result) => result.rows[0]);
	const shift = BigInt(nowMicros) - micros(instantFixedClock);
	const byPair = new Map<string, InstantPair[]>();
	for (const pair of instantOrderingPairs()) {
		if (isExcluded(pair)) continue;
		const key = `${pair.group}/${pair.left.id}/${pair.right.id}`;
		byPair.set(key, [...(byPair.get(key) ?? []), pair]);
	}
	const seeded: SeededPair[] = [];
	const rows = [...byPair.entries()].map(([key, pairs], index) => {
		const [{ left, right }] = pairs;
		const pairShift =
			left.held === "now" || right.held === "now" ? shift : BigInt(0);
		const l = resolve(left, pairShift);
		const r = resolve(right, pairShift);
		const leftKind = sideKind(left);
		const rightKind = sideKind(right);
		const shape = `${leftKind}|${rightKind}`;
		const caseId = `pair-${index}`;
		if (pairs.length !== instantOperators.length)
			throw new Error(`Pair '${key}' does not carry all six operators.`);
		seeded.push({
			id: key,
			caseId,
			shape,
			left: leftKind,
			right: rightKind,
			leftInstant: l,
			rightInstant: r,
		});
		const properties: Record<string, string> = { shape };
		const store = (kind: SideKind, side: Side, text: string | undefined) => {
			if (kind === "now" || text === undefined) return;
			const name = side === "left" ? "l" : "r";
			properties[kind === "datetime" ? name : `${name}d`] = text;
		};
		store(leftKind, "left", l.text);
		store(rightKind, "right", r.text);
		return makeCaseRow({
			case_id: caseId,
			case_type: TYPE,
			app_id: APP,
			project_id: PROJECT,
			properties: JSON.stringify(properties),
		});
	});
	for (let start = 0; start < rows.length; start += 500)
		await db
			.insertInto("cases")
			.values(rows.slice(start, start + 500))
			.execute();
	return seeded;
}

function held(
	comparison: Extract<Expression, { kind: ComparisonKind }>,
): Expression {
	return { ...comparison, heldCoreComparison: true };
}

function deviceContext(
	db: PredicateCompileContext["db"],
	reading: CaseReading,
	viewerTimeZone: string,
): PredicateCompileContext {
	return {
		reading,
		db,
		appId: APP,
		projectId: PROJECT,
		anchorAlias: "c",
		currentCaseType: TYPE,
		caseTypeSchemas: SCHEMAS,
		bindings: { viewerTimeZone },
	};
}

describe("bare device comparisons brought in from CommCare HQ", () => {
	test("now is a Date but an explicit date and time conversion supplies timestamp text", async ({
		db,
	}) => {
		await sql`set local time zone 'America/New_York'`.execute(db);
		const answer = testUuid("appointment");
		const visit = term(formField(answer));
		const ctx = expressionContextFor({
			...deviceContext(db, "casedb", "UTC"),
			formFieldTypes: new Map([[answer, "datetime"]]),
			bindings: {
				viewerTimeZone: "UTC",
				formFields: new Map([[answer, "2026-01-02T02:00:00Z"]]),
			},
		});
		const stamp = datetimeLiteral("2026-01-02T02:00:00.000Z");
		const converted = datetimeCoerce(visit);
		const midnight = datetimeCoerce(term(dateLiteral("2026-01-02")));
		const matches = (condition: Parameters<typeof held>[0]) =>
			compileExpression(held(condition), ctx);
		expect(
			await db
				.selectNoFrom([
					matches(eq(now(), today())).as("today"),
					// Core orders 2026-01-02 by its whole day (20455),
					// even though 02:00 is later than 0.01 of a day.
					matches(lt(visit, literal(20455.01))).as("byDay"),
					matches(lt(converted, literal(20455.01))).as("byText"),
					matches(eq(visit, stamp)).as("dateMatchesText"),
					matches(eq(converted, stamp)).as("convertedMatchesText"),
					matches(lt(midnight, converted)).as("ordered"),
					matches(eq(midnight, datetimeLiteral("2026-01-02T00:00:00.000Z"))).as(
						"midnight",
					),
				])
				.executeTakeFirstOrThrow(),
		).toEqual({
			today: true,
			byDay: true,
			byText: false,
			dateMatchesText: false,
			convertedMatchesText: true,
			ordered: false,
			midnight: true,
		});
	});

	test("ISO text is unordered and equality keeps the spelling on the device", async ({
		db,
	}) => {
		const utc = "2026-01-02T02:00:00.000000Z";
		const offset = "2026-01-01T21:00:00-05:00";
		await db
			.insertInto("cases")
			.values(
				[
					{ id: "same", l: utc, r: utc },
					{ id: "offset", l: offset, r: utc },
					{ id: "earlier", l: "2026-01-01T03:00:00Z", r: utc },
					{ id: "absent-temporal" },
				].map(({ id, ...properties }) =>
					makeCaseRow({
						case_id: id,
						case_type: TYPE,
						app_id: APP,
						project_id: PROJECT,
						opened_on: new Date("2026-01-01T00:00:00Z"),
						modified_on: new Date(utc),
						properties: JSON.stringify(properties),
					}),
				),
			)
			.execute();
		const l = prop(TYPE, "l");
		const r = prop(TYPE, "r");
		const zero = term(literal(0));
		const nan = arith("div", zero, zero);
		const noDay = dateCoerce(nan);
		const fallbackDay = dateCoerce(coalesce(nan, zero));
		for (const reading of READINGS) {
			const ctx = deviceContext(db, reading, "America/New_York");
			const kept = async (predicate: Expression) => {
				const rows = await db
					.selectFrom("cases as c")
					.where("c.app_id", "=", APP)
					.where("c.project_id", "=", PROJECT)
					.where(compilePredicate(predicate, ctx))
					.orderBy("c.case_id")
					.select("c.case_id")
					.execute();
				return rows.map((row) => row.case_id);
			};
			for (const order of [lt, lte, gt, gte])
				expect(await kept(held(order(l, r)))).toEqual([]);
			const all = ["absent-temporal", "earlier", "offset", "same"];
			expect(await kept(not(held(lt(l, r))))).toEqual(all);
			// date(0 div 0) stays numeric NaN, even in an ordinary WHERE.
			// It never equals the absent value. Coalesce skips it.
			expect(await kept(held(eq(l, noDay)))).toEqual([]);
			expect(await kept(held(neq(noDay, l)))).toEqual(all);
			// A restored custom property retains its case text. The results
			// instance supplies HQ's UTC text. Neither rewrites the literal.
			const restored = reading === "casedb";
			expect(await kept(held(eq(l, r)))).toEqual(
				restored
					? ["absent-temporal", "same"]
					: ["absent-temporal", "offset", "same"],
			);
			expect(await kept(held(neq(l, r)))).toEqual(
				restored ? ["earlier", "offset"] : ["earlier"],
			);
			expect(await kept(held(eq(datetimeLiteral(offset), l)))).toEqual(
				restored ? ["offset"] : [],
			);
			// The same stored modification time reaches a restored case as a
			// DateData day and an inline result as a timestamp string.
			const modified = prop(TYPE, "last_modified");
			expect(await kept(held(lt(fallbackDay, modified)))).toEqual(
				restored ? all : [],
			);
			expect(await kept(held(eq(modified, datetimeLiteral(utc))))).toEqual(
				restored ? [] : all,
			);
			expect(
				await kept(held(lte(modified, dateLiteral("2026-01-02")))),
			).toEqual(restored ? all : []);
			expect(await kept(lt(l, r))).toEqual(["earlier"]);
			expect(await kept(eq(l, r))).toEqual(["offset", "same"]);
		}
	});

	test("a selected Date compares by viewer day, a selected timestamp stays text, even inside a case bracket", async ({
		db,
	}) => {
		await sql`set local time zone 'Asia/Kolkata'`.execute(db);
		const stamp = "2026-01-02T02:00:00Z";
		const answer = testUuid("visit");
		const visit = term(formField(answer));
		const prior = testUuid("prior");
		const earlier = term(formField(prior));
		const day = dateLiteral("2026-01-01");
		await db
			.insertInto("cases")
			.values(
				[
					{ shape: "answer", l: stamp },
					{ shape: "empty" },
					{ shape: "text", l: stamp },
				].map((properties) =>
					makeCaseRow({
						app_id: APP,
						project_id: PROJECT,
						case_type: TYPE,
						case_id: properties.shape,
						properties: JSON.stringify(properties),
					}),
				),
			)
			.execute();
		const selected = ifExpr(
			eq(prop(TYPE, "shape"), literal("answer")),
			visit,
			coalesce(term(prop(TYPE, "l")), visit),
		);
		for (const zone of ["America/New_York", "UTC"]) {
			const ctx = expressionContextFor({
				...deviceContext(db, "casedb", zone),
				formFieldTypes: new Map([
					[answer, "datetime"],
					[prior, "datetime"],
				]),
				bindings: {
					viewerTimeZone: zone,
					formFields: new Map([
						[answer, stamp],
						[prior, "2026-01-01T20:00:00Z"],
					]),
				},
			});
			const onDay = held(eq(selected, day));
			const rows = await db
				.selectFrom("cases as c")
				.where("c.app_id", "=", APP)
				.where("c.project_id", "=", PROJECT)
				.select([
					"c.case_id",
					compileExpression(onDay, ctx).as("day"),
					compileCaseDatumNodeTest(onDay, {
						...ctx,
						caseDatumPosition: sql<number>`1`,
					}).as("bracket"),
					compileExpression(held(eq(selected, earlier)), ctx).as("equal"),
					compileExpression(held(gt(selected, earlier)), ctx).as("later"),
					compileExpression(held(gte(selected, earlier)), ctx).as("atLeast"),
					compileExpression(held(lt(earlier, selected)), ctx).as("before"),
					compileExpression(held(eq(selected, datetimeLiteral(stamp))), ctx).as(
						"exact",
					),
				])
				.orderBy("c.case_id")
				.execute();
			const sameDay = zone === "America/New_York";
			const date = {
				day: sameDay,
				bracket: sameDay,
				equal: sameDay,
				later: !sameDay,
				atLeast: true,
				before: !sameDay,
				exact: false,
			};
			expect(rows).toEqual([
				{ case_id: "answer", ...date },
				{ case_id: "empty", ...date },
				{
					case_id: "text",
					day: false,
					bracket: false,
					equal: false,
					later: false,
					atLeast: false,
					before: false,
					exact: true,
				},
			]);
		}
	});
});

describe("instant ordering over the shared operand table", () => {
	test.for(ZONES)(
		"viewer %s, session %s: every pair orders and equates by its instants on restored and returned rows",
		// About 4,200 pairs, seeded once per zone, then 12 statements.
		{ timeout: 60_000 },
		async ([viewerZone, sessionZone], { db }) => {
			const seeded = await seedPairs(db);
			await sql`select set_config('TimeZone', ${sessionZone}, true)`.execute(
				db,
			);
			const shapes = new Map<string, SeededPair[]>();
			for (const pair of seeded)
				shapes.set(pair.shape, [...(shapes.get(pair.shape) ?? []), pair]);
			for (const reading of READINGS) {
				const ctx = deviceContext(db, reading, viewerZone);
				for (const [shape, pairs] of shapes) {
					const [{ left, right }] = pairs;
					const leftExpr = operandExpression(left, "left");
					const rightExpr = operandExpression(right, "right");
					// Each verdict as a WHERE clause decides it: unknown is false.
					const rows = await db
						.selectFrom("cases as c")
						.where("c.app_id", "=", APP)
						.where("c.project_id", "=", PROJECT)
						.where("c.case_type", "=", TYPE)
						.where(sql<boolean>`c.properties->>'shape' = ${shape}`)
						.select([
							"c.case_id",
							...instantOperators.map((operator, index) =>
								sql<boolean>`coalesce((${compilePredicate(
									COMPARE[operator](leftExpr, rightExpr),
									ctx,
								)}), false)`.as(`v${index}`),
							),
						])
						.execute();
					const actual = new Map(
						rows.map((row) => [
							row.case_id,
							Object.fromEntries(
								instantOperators.map((operator, index) => [
									operator,
									(row as Record<string, unknown>)[`v${index}`],
								]),
							),
						]),
					);
					const mismatches = pairs.flatMap((pair) =>
						instantOperators
							.filter(
								(operator) =>
									actual.get(pair.caseId)?.[operator] !==
									verdict(
										operator,
										readInstant(pair.leftInstant, reading),
										readInstant(pair.rightInstant, reading),
									),
							)
							.map((operator) => `${pair.id} ${operator}`),
					);
					expect(mismatches, `${reading} ${shape}`).toEqual([]);
				}
			}
		},
	);
});
