// What the compiler does with a date operand, not how fast Postgres runs it:
// each operand reaches the query once, however many helpers read it. A
// helper that names its operand twice and nests under another doubles it at
// every level; `format-date` over a stored date and time once compiled to
// 350 KB of SQL and 4,194 parameters, the stored property read 750 times,
// which Postgres planned and evaluated in full for every query. The values
// these shapes give are held by the Postgres harnesses
// (`compileExpression.harness.postgres.test.ts`,
// `viewerTimeZone.postgres.test.ts`, `readings.postgres.test.ts`).
import {
	DummyDriver,
	Kysely,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
	type Expression as SqlExpression,
	sql,
} from "kysely";
import { afterAll, describe, expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression";
import {
	dateAdd,
	dateCoerce,
	datetimeCoerce,
	eq,
	formatDate,
	literal,
	now,
	prop,
	term,
	today,
} from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";
import {
	compileDeviceTextExpression,
	type ExpressionCompileContext,
} from "../compileExpression";
import { compileIntervalText } from "../compileIntervalText";
import { compilePredicate } from "../compilePredicate";
import { coreSortNumber } from "../coreSortNumber";
import type { Database } from "../database";

const db = new Kysely<Database>({
	dialect: {
		createAdapter: () => new PostgresAdapter(),
		createDriver: () => new DummyDriver(),
		createIntrospector: (instance) => new PostgresIntrospector(instance),
		createQueryCompiler: () => new PostgresQueryCompiler(),
	},
});
afterAll(() => db.destroy());

const PROPERTIES = ["visited", "born", "note", "count"] as const;
const SCHEMAS = new Map<string, CaseType>([
	[
		"patient",
		{
			name: "patient",
			properties: [
				{ name: "visited", label: proseText("Visited"), data_type: "datetime" },
				{ name: "born", label: proseText("Born"), data_type: "date" },
				{ name: "note", label: proseText("Note"), data_type: "text" },
				{ name: "count", label: proseText("Count"), data_type: "int" },
			],
		},
	],
]);

function contextIn(zone: string): ExpressionCompileContext {
	return {
		reading: "casedb",
		db,
		appId: "app",
		projectId: "project",
		anchorAlias: "c",
		currentCaseType: "patient",
		caseTypeSchemas: SCHEMAS,
		bindings: { viewerTimeZone: zone },
		compilePredicate: (predicate, context) =>
			compilePredicate(predicate, context),
	};
}

const read = (property: (typeof PROPERTIES)[number]) =>
	term(prop("patient", property));

/** Every date operand the case store formats, with how many property reads
 *  it holds, and how many its own column holds: a stored date and time's
 *  column reads its instant and, where the text names none, the text itself. */
const OPERANDS: readonly [string, Expression, number, number][] = [
	["a stored date and time", read("visited"), 1, 2],
	[
		"datetime() of a stored date and time",
		datetimeCoerce(read("visited")),
		1,
		1,
	],
	["date() of a stored date and time", dateCoerce(read("visited")), 1, 1],
	["a stored date", read("born"), 1, 1],
	["date() of text", dateCoerce(read("note")), 1, 1],
	["datetime() of text", datetimeCoerce(read("note")), 1, 1],
	["date() of a whole number", dateCoerce(read("count")), 1, 1],
	[
		"a date and time plus days",
		dateAdd(datetimeCoerce(read("visited")), "days", term(literal(1))),
		1,
		1,
	],
	[
		"a date plus months",
		dateAdd(dateCoerce(read("visited")), "months", term(literal(2))),
		1,
		1,
	],
	["now()", now(), 0, 0],
	["today()", today(), 0, 0],
];

/** One pattern per family of `format-date` tokens. */
const PATTERNS = [
	"%Y-%m-%d",
	"%Y %y",
	"%m %n %B %b",
	"%d %e",
	"%H %h",
	"%M",
	"%S %3",
	"%A %a %w",
	"%Z",
	"%%",
	"%Y %y %m %n %B %b %d %e %H %h %M %S %3 %A %a %w %Z",
];

/** How many times one property read names its key: the JSON reads and the
 *  declared-type lookup of the text a worker reads. */
const KEY_NAMES_PER_READ = 4;
const MAX_BYTES = 12_000;
const MAX_PARAMETERS = 250;

function compiled(expression: SqlExpression<unknown>) {
	return db.selectNoFrom(sql`${expression}`.as("v")).compile();
}

function expectBounded(
	expression: SqlExpression<unknown>,
	reads: number,
	label: string,
) {
	const query = compiled(expression);
	const keyNames =
		PROPERTIES.reduce(
			(total, property) => total + query.sql.split(`'${property}'`).length - 1,
			0,
		) +
		query.parameters.filter((parameter) =>
			(PROPERTIES as readonly unknown[]).includes(parameter),
		).length;
	expect(keyNames, `${label}: property key named`).toBeLessThanOrEqual(
		reads * KEY_NAMES_PER_READ,
	);
	expect(query.sql.length, `${label}: SQL bytes`).toBeLessThanOrEqual(
		MAX_BYTES,
	);
	expect(query.parameters.length, `${label}: parameters`).toBeLessThanOrEqual(
		MAX_PARAMETERS,
	);
}

describe.each(["Asia/Kolkata", "America/New_York", "UTC"])(
	"date operands compiled in %s",
	(zone) => {
		const ctx = contextIn(zone);
		it.each(OPERANDS)(
			"reads %s once in a filter, a column and a sort",
			(name, operand, reads, columnReads) => {
				for (const pattern of PATTERNS) {
					const formatted = formatDate(operand, pattern);
					const label = `${name} as ${pattern}`;
					expectBounded(
						compilePredicate(eq(formatted, term(literal("2026-03-01"))), ctx),
						reads,
						`${label} in a filter`,
					);
					const column = compileDeviceTextExpression(formatted, ctx);
					expectBounded(column, reads, `${label} in a column`);
					const [number, positiveZero] = coreSortNumber(
						column,
						"decimal",
						zone,
					);
					expectBounded(number, reads, `${label} in a sort`);
					expectBounded(positiveZero, reads, `${label} in a sort's zero`);
				}
				const column = compileDeviceTextExpression(operand, ctx);
				expectBounded(column, columnReads, `${name} in a column`);
				const [number] = coreSortNumber(column, "integer", zone);
				expectBounded(number, columnReads, `${name} in a sort`);
			},
		);

		it("reads a time-since column's property once", () => {
			for (const display of ["always", "flag"] as const)
				expectBounded(
					compileIntervalText(
						{
							caseType: "patient",
							property: "visited",
							display,
							thresholdDays: 30.4375,
							divisorDays: 30.4375,
							text: "Overdue",
						},
						ctx,
					),
					1,
					`time since, ${display}`,
				);
		});
	},
);
