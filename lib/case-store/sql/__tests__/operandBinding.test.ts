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
import { SORTED_ROWS, sortedBy } from "@/lib/case-store/postgres/sortKeys";
import type { SortKey } from "@/lib/case-store/store";
import type { CaseType } from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression";
import {
	arith,
	between,
	coalesce,
	dateAdd,
	dateCoerce,
	datetimeCoerce,
	eq,
	formatDate,
	gt,
	ifExpr,
	isIn,
	literal,
	now,
	prop,
	switchCase,
	switchExpr,
	term,
	today,
} from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";
import type { SharedOperandScope } from "../bindOnce";
import {
	compileDeviceTextExpression,
	compileExpression,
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
	[
		"a date plus a property's months",
		dateAdd(dateCoerce(read("visited")), "months", read("count")),
		2,
		2,
	],
	[
		"a date plus a property's years",
		dateAdd(dateCoerce(read("visited")), "years", read("count")),
		2,
		2,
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
/** One comparison or sort term over one operand: the largest, every token
 *  formatted from a date plus a property's months and compared with a
 *  number, is about 13 KB. Each further comparison of the same operand (an
 *  `in` item, a second bound, Core's second number term) adds what it
 *  compares the operand with, never the operand again. */
const MAX_BYTES = 14_000;
const MAX_PARAMETERS = 300;
const FURTHER_COMPARISON_BYTES = 3_000;
const FURTHER_COMPARISON_PARAMETERS = 60;

type CompiledSql = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
};

function compiled(expression: SqlExpression<unknown>): CompiledSql {
	return db.selectNoFrom(sql`${expression}`.as("v")).compile();
}

/** How many times `operand`'s own SQL stands in `query`, parameters aside. */
function embeddings(query: CompiledSql, operand: CompiledSql): number {
	const text = (of: CompiledSql) =>
		of.sql
			.replace(/\$\d+/g, "$")
			.replace(/^select /, "")
			.replace(/ as "v"$/, "");
	return text(query).split(text(operand)).length - 1;
}

function expectBounded(
	expression: SqlExpression<unknown>,
	reads: number,
	label: string,
	comparisons = 1,
	operand?: CompiledSql,
) {
	expectQueryBounded(compiled(expression), reads, label, comparisons, operand);
}

function expectQueryBounded(
	query: CompiledSql,
	reads: number,
	label: string,
	comparisons = 1,
	operand?: CompiledSql,
) {
	if (operand !== undefined)
		expect(embeddings(query, operand), `${label}: operand embedded`).toBe(1);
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
		MAX_BYTES + (comparisons - 1) * FURTHER_COMPARISON_BYTES,
	);
	expect(query.parameters.length, `${label}: parameters`).toBeLessThanOrEqual(
		MAX_PARAMETERS + (comparisons - 1) * FURTHER_COMPARISON_PARAMETERS,
	);
}

/** A formatted value as each filter shape reads it: compared with text and
 *  with a number (a year, a day of the month), in a list of each, and
 *  between two bounds. */
function filtersOver(
	value: Expression,
): readonly [Expression, string, number][] {
	return [
		[eq(value, term(literal("2026-03-01"))), "= text", 1],
		[eq(value, term(literal(2026))), "= a year", 1],
		[eq(value, term(literal(5))), "= a day", 1],
		[
			isIn(
				value,
				literal("01"),
				literal("02"),
				literal("03"),
				literal("04"),
				literal("05"),
				literal("06"),
			),
			"in six texts",
			6,
		],
		[isIn(value, literal(1), literal(2), literal(3)), "in three numbers", 3],
		[
			between(value, {
				lower: term(literal("2026-01-01")),
				upper: term(literal("2026-03-31")),
			}),
			"between two texts",
			2,
		],
	];
}

/** A value as every kind of sort key that orders by it. */
function sortKeysOver(value: Expression): readonly SortKey[] {
	const order = { direction: "asc", blanks: "last" } as const;
	return [
		...(["text", "integer", "decimal"] as const).map(
			(comparator): SortKey => ({
				kind: "expression",
				expression: value,
				comparator,
				...order,
			}),
		),
		{
			kind: "case-mapping",
			expression: value,
			rows: [
				{
					match: "condition",
					when: eq(read("note"), term(literal("urgent"))),
					result: "0",
				},
				{ match: "exact", value: "2026-03-01", result: "1" },
				{ match: "selected", value: "2026", result: "2" },
			],
			...order,
		},
	];
}

/** A list's read ordered by `key`, as the store composes it. */
function orderedBy(key: SortKey, ctx: ExpressionCompileContext) {
	const sorted = sortedBy([key], ctx, "patient");
	let query = db
		.selectFrom(
			db
				.selectFrom("cases as c")
				.selectAll("c")
				.select(sorted.columns)
				.offset(sql.lit(0))
				.as(SORTED_ROWS),
		)
		.selectAll(SORTED_ROWS);
	for (const part of sorted.terms)
		query = query.orderBy(part.expression, part.direction);
	return query.compile();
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
					const value = compiled(compileExpression(formatted, ctx));
					for (const [filter, shape, comparisons] of filtersOver(formatted))
						expectBounded(
							compilePredicate(filter, ctx),
							reads,
							`${label} in a filter ${shape}`,
							comparisons,
							value,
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

		it.each(OPERANDS)(
			"reads %s once in a list's whole order",
			(name, operand, reads, columnReads) => {
				for (const [value, valueReads, label] of [
					[operand, columnReads, name],
					[formatDate(operand, "%Y-%m-%d"), reads, `${name} formatted`],
				] as const)
					for (const key of sortKeysOver(value))
						expectQueryBounded(
							orderedBy(key, ctx),
							valueReads + (key.kind === "case-mapping" ? 1 : 0),
							`${label} sorted as ${key.kind === "expression" ? key.comparator : key.kind}`,
							key.kind === "expression" && key.comparator !== "text" ? 2 : 1,
							compiled(compileDeviceTextExpression(value, ctx)),
						);
			},
		);

		it("reads a text property once where a number is compared with it", () => {
			for (const number of [5, 2026, 1.5])
				expectBounded(
					compilePredicate(eq(read("note"), term(literal(number))), ctx),
					1,
					`note = ${number}`,
				);
		});

		it("reads each of two formatted operands once where they are compared", () => {
			const left = formatDate(datetimeCoerce(read("visited")), "%Y-%m-%d");
			const right = formatDate(dateCoerce(read("born")), "%Y-%m-%d");
			const filter = compiled(compilePredicate(eq(left, right), ctx));
			expectQueryBounded(filter, 2, "two formatted operands", 2);
			for (const operand of [left, right])
				expect(
					embeddings(filter, compiled(compileExpression(operand, ctx))),
					"each formatted operand embedded",
				).toBe(1);
		});

		it.each([
			[
				"if",
				ifExpr(
					eq(read("note"), term(literal("urgent"))),
					read("count"),
					term(literal(0)),
				),
			],
			["coalesce", coalesce(read("count"), term(literal(0)))],
			[
				"switch",
				switchExpr(
					read("note"),
					[switchCase(literal("urgent"), read("count"))],
					term(literal(0)),
				),
			],
		])(
			"reads a selection by %s that can give a case's number once for every item it is compared with",
			(_, selection) => {
				const once = compiled(
					compilePredicate(eq(selection, term(literal(1))), ctx),
				);
				const keys = (query: CompiledSql) =>
					PROPERTIES.reduce(
						(total, property) =>
							total + query.sql.split(`'${property}'`).length - 1,
						0,
					) +
					query.parameters.filter((parameter) =>
						(PROPERTIES as readonly unknown[]).includes(parameter),
					).length;
				for (const [filter, shape] of [
					[isIn(selection, literal(1), literal(2), literal(3)), "in"],
					[
						between(selection, {
							lower: term(literal(1)),
							upper: term(literal(3)),
						}),
						"between",
					],
				] as const)
					expect(
						keys(compiled(compilePredicate(filter, ctx))),
						`${shape}: property keys named`,
					).toBe(keys(once));
			},
		);

		it("reads a computed day once where a system date equals it", () => {
			const search: ExpressionCompileContext = {
				...ctx,
				reading: "search",
				bindings: { ...ctx.bindings, projectTimeZone: zone },
			};
			const day = dateAdd(today(), "days", read("count"));
			const filter = compiled(
				compilePredicate(eq(term(prop("patient", "date_opened")), day), search),
			);
			expect(
				embeddings(filter, compiled(compileExpression(day, search))),
				"day embedded",
			).toBe(1);
		});

		// A value a search bound reads only where the stored text is certain
		// is never bound around the arms: a binding would compute it for an
		// uncertain row too. No predicate shares such a value today, so the
		// scope is built here as `compileSharingOperands` builds it.
		it("leaves a value a search bound may skip out of every shared binding", () => {
			const value = arith("+", read("count"), term(literal(1)));
			for (const searchBound of ["certain", "possible"] as const) {
				const scope: SharedOperandScope = {
					parent: undefined,
					aliases: new Map([[value, "shared_operand_guard"]]),
					row: ["c", 0, undefined],
					elsewhere: new Set(),
					arm: 0,
					reads: new Map(),
				};
				const filter = compiled(
					compilePredicate(gt(read("note"), value), {
						...ctx,
						reading: "search",
						searchBound,
						sharedOperands: scope,
					}),
				);
				expect(scope.reads.has(value), `${searchBound}: recorded`).toBe(false);
				expect(filter.sql, `${searchBound}: bound`).not.toContain(
					"shared_operand_guard",
				);
			}
		});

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
