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
	concat,
	count,
	dateAdd,
	dateCoerce,
	datetimeCoerce,
	double,
	eq,
	formatDate,
	gt,
	ifExpr,
	isIn,
	literal,
	lte,
	match,
	matchAll,
	matchNone,
	now,
	prop,
	subcasePath,
	switchCase,
	switchExpr,
	tableColumn,
	tableLookup,
	term,
	today,
	within,
} from "@/lib/domain/expression/builders";
import type { CaseReading } from "@/lib/domain/expression/temporalType";
import {
	CALL_FUNCTIONS,
	type CallFunction,
	MATCH_MODES,
} from "@/lib/domain/expression/types";
import {
	FUNCTION_ROWS,
	type FunctionRow,
} from "@/lib/domain/expression/vocabulary/functions";
import type { CoreFunctionName } from "@/lib/domain/expression/vocabulary/names.generated";
import {
	FUNCTION_VECTORS,
	type VectorValue,
	vectorRepeat,
} from "@/lib/domain/expression/vocabulary/vectors";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { proseText } from "@/lib/domain/prose";
import type { SharedOperandScope } from "../bindOnce";
import {
	compileDeviceTextExpression,
	compileExpression,
	compileRecordColumnValue,
	type ExpressionCompileContext,
} from "../compileExpression";
import { compileIntervalText } from "../compileIntervalText";
import { compileListFilter, compilePredicate } from "../compilePredicate";
import { coreSortNumber } from "../coreSortNumber";
import type { Database } from "../database";
import { subqueriesOf } from "../statementDb";

const db = subqueriesOf(
	new Kysely<Database>({
		dialect: {
			createAdapter: () => new PostgresAdapter(),
			createDriver: () => new DummyDriver(),
			createIntrospector: (instance) => new PostgresIntrospector(instance),
			createQueryCompiler: () => new PostgresQueryCompiler(),
		},
	}),
);
afterAll(() => db.destroy());

const PROPERTIES = [
	"visited",
	"born",
	"note",
	"count",
	"slot",
	"tags",
] as const;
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
				{ name: "slot", label: proseText("Slot"), data_type: "time" },
				{ name: "tags", label: proseText("Tags"), data_type: "multi_select" },
				{ name: "place", label: proseText("Place"), data_type: "geopoint" },
				...[0, 1, 2, 3, 4, 5].map((position) => ({
					name: vectorRepeat(position),
					label: proseText(vectorRepeat(position)),
					data_type: "text" as const,
				})),
			],
		},
	],
	["visit", { name: "visit", parent_type: "patient", properties: [] }],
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

const read = (property: string) => term(prop("patient", property));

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

/** How many times one property read names its key: the restored text a
 *  device reads tests the leaf's JSON type, looks up its declared type,
 *  prints a decimal, strips a legacy clock's `Z` and joins a choice list,
 *  each from the leaf, and a selection's read tests for a stored list
 *  first. A fixed count per read, which `reads one property's key a fixed
 *  number of times` holds for every type in every reading. */
const MAX_KEY_NAMES_PER_READ = 12;
/** The same, for the date operands' properties. */
const KEY_NAMES_PER_READ = Math.max(
	...(["visited", "born", "note", "count"] as const).map((property) =>
		keyNames(compiled(compileExpression(read(property), contextIn("UTC")))),
	),
);
/** One comparison or sort term over one operand: the largest, every token
 *  formatted from a date plus a property's months and compared with a
 *  number, is about 14.5 KB, its two property reads restoring the device's
 *  text (about 1.4 KB each). Each further comparison of the same operand (an
 *  `in` item, a second bound, Core's second number term) adds what it
 *  compares the operand with, never the operand again. */
const MAX_BYTES = 15_000;
const MAX_PARAMETERS = 330;
const FURTHER_COMPARISON_BYTES = 3_000;
const FURTHER_COMPARISON_PARAMETERS = 60;

type CompiledSql = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
};

function compiled(expression: SqlExpression<unknown>): CompiledSql {
	return db.selectNoFrom(sql`${expression}`.as("v")).compile();
}

/** Ignore parameter numbers, but retain which property each read names.
 * A mapping can test a note and then sort on a stored date. Both leaves
 * read as text, so erasing their keys would count either read twice. */
function embeddings(query: CompiledSql, operand: CompiledSql): number {
	const text = (of: CompiledSql) =>
		of.sql
			.replace(/\$(\d+)/g, (_, index: string) => {
				const value = of.parameters[Number(index) - 1];
				return typeof value === "string" &&
					(PROPERTIES as readonly string[]).includes(value)
					? `$${value}`
					: "$";
			})
			.replace(/^select /, "")
			.replace(/ as "v"$/, "");
	return text(query).split(text(operand)).length - 1;
}

/** How many times `query` names a counted property's key. */
function keyNames(query: CompiledSql): number {
	return (
		PROPERTIES.reduce(
			(total, property) => total + query.sql.split(`'${property}'`).length - 1,
			0,
		) +
		query.parameters.filter((parameter) =>
			(PROPERTIES as readonly unknown[]).includes(parameter),
		).length
	);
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
	expect(keyNames(query), `${label}: property key named`).toBeLessThanOrEqual(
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
		{
			kind: "case-mapping",
			expression: value,
			allLabels: true,
			rows: [
				{ match: "exact", value: "2026-03-01", result: "1" },
				{ match: "selected", value: "2026", result: "2" },
			],
			...order,
		},
		{
			kind: "distance",
			valueId: "distance",
			expression: value,
			comparator: "decimal",
			...order,
		},
	];
}

/** A list's read, including the windows before the final order. */
function orderedBy(
	key: SortKey | SortKey[],
	ctx: ExpressionCompileContext,
	order?: Parameters<typeof sortedBy>[3],
) {
	const sorted = sortedBy(
		Array.isArray(key) ? key : [key],
		ctx,
		"patient",
		order,
	);
	let query = db
		.selectFrom(
			sorted.inputs(
				db
					.selectFrom("cases as c")
					.selectAll("c")
					.select(sorted.columns)
					.offset(sql.lit(0)),
			),
		)
		.selectAll(SORTED_ROWS);
	for (const part of sorted.terms)
		query = query.orderBy(part.expression, part.direction);
	return query.compile();
}

it("keeps the full deferred Search order linear as tie-breaks grow", () => {
	const compile = (size: number) => {
		const keys = Array.from(
			{ length: size },
			(_, index): SortKey => ({
				kind: "expression",
				expression: {
					kind: "call",
					fn: "sleep",
					args: [term(literal(0)), read("note")],
				},
				comparator: "integer",
				direction: "asc",
				blanks: "first",
				normalizeSort: true,
				orderCalculation: { uuid: `wait-${index}`, deferredWait: true },
			}),
		);
		return orderedBy(
			keys,
			{ ...contextIn("UTC"), reading: "results" },
			{
				filterWholeList: sql<boolean>`count(*) over () <= 50`,
			},
		);
	};
	// Reprinting all prior comparisons in each partition grows quadratically.
	// Allow for the first window's empty prefix and wider placeholder numbers.
	const few = compile(4);
	const many = compile(16);
	expect(many.parameters.length).toBeGreaterThan(few.parameters.length);
	expect(many.parameters.length).toBeLessThan(5 * few.parameters.length);
	expect(many.sql.length).toBeLessThan(5 * few.sql.length);
});

it("keeps Search order parameters linear for a draw inside nested coalesce waits", () => {
	const compile = (depth: number, duration?: Expression) => {
		const wait: Expression = {
			kind: "call",
			fn: "sleep",
			args: [
				duration ?? term(literal(0)),
				{ kind: "call", fn: "uuid", args: [term(literal(1000))] },
			],
		};
		let expression: Expression = duration
			? concat(term(literal("ID")), wait)
			: wait;
		for (let i = 0; i < depth; i++)
			expression = coalesce(term(literal("")), expression);
		return orderedBy(
			{
				kind: "expression",
				expression,
				comparator: "text",
				direction: "asc",
				blanks: "first",
				orderCalculation: { uuid: "order", load: "search" },
			},
			{ ...contextIn("UTC"), reading: "results" },
		);
	};
	// Copying the fallback into both passes doubles it at every level.
	// Tripling the depth should at most triple the parameter count.
	const four = compile(4);
	const twelve = compile(12);
	expect(four.parameters.length).toBeGreaterThan(0);
	expect(twelve.parameters.length).toBeLessThanOrEqual(
		3 * four.parameters.length,
	);
	// Reusing the SQL but adding a second pass at each level still runs
	// 4096 series per case. Only the ID's own series should remain.
	expect(twelve.sql.match(/generate_series\(/g)).toHaveLength(1);
	// A text wrapper cannot make its draw control an earlier wait.
	// Even a duration known only at the row is stable across passes.
	for (const duration of [
		term(literal("0")),
		read("note"),
		{ kind: "call", fn: "random", args: [] },
	] satisfies Expression[])
		expect(compile(12, duration).sql.match(/generate_series\(/g)).toHaveLength(
			1,
		);
});

it("prints each stable choice a fixed number of times across nested replay checks", () => {
	const compile = (depth: number) => {
		let expression: Expression = {
			kind: "call",
			fn: "sleep",
			args: [
				ifExpr(
					gt({ kind: "call", fn: "random", args: [] }, literal(0.5)),
					term(literal(-1)),
					term(literal(0)),
				),
				read("case_id"),
			],
		};
		for (let i = 0; i < depth; i++)
			expression = coalesce(
				term(literal("")),
				ifExpr(
					eq(read("note"), literal(`skip-${i}`)),
					read("case_id"),
					expression,
				),
			);
		return orderedBy(
			{
				kind: "expression",
				expression,
				comparator: "text",
				direction: "asc",
				blanks: "first",
				orderCalculation: { uuid: "order", load: "search" },
			},
			{ ...contextIn("UTC"), reading: "results" },
		);
	};
	const four = compile(4);
	const twelve = compile(12);
	// One use in the original expression, at most one in its replay check.
	// Compiling the whole decision tree at each level repeats the deepest
	// selector twelve times, even if the random wait itself appears once.
	const deepest = twelve.parameters.filter((value) => value === "skip-0");
	expect(deepest.length).toBeGreaterThan(0);
	expect(deepest.length).toBeLessThanOrEqual(2);
	expect(twelve.parameters.length).toBeLessThan(4 * four.parameters.length);
	expect(twelve.sql.length).toBeLessThan(4 * four.sql.length);
});

it("reads one property's key a fixed number of times", () => {
	expect(KEY_NAMES_PER_READ).toBeGreaterThan(0);
	expect(KEY_NAMES_PER_READ).toBeLessThanOrEqual(MAX_KEY_NAMES_PER_READ);
	for (const reading of ["casedb", "results", "search"] as const)
		for (const property of PROPERTIES)
			expect(
				keyNames(
					compiled(
						compileExpression(read(property), {
							...contextIn("UTC"),
							reading,
						}),
					),
				),
				`${property} read in the ${reading} reading: property key named`,
			).toBeLessThanOrEqual(MAX_KEY_NAMES_PER_READ);
});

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
							valueReads +
								(key.kind === "case-mapping" &&
								key.rows.some((row) => row.match === "condition")
									? 1
									: 0),
							`${label} sorted as ${key.kind === "expression" ? key.comparator : key.kind}`,
							key.kind === "expression" && key.comparator !== "text" ? 2 : 1,
							compiled(compileDeviceTextExpression(value, ctx)),
						);
			},
		);

		it("reads each of the mapping condition and the mapped date once", () => {
			const key = sortKeysOver(read("born")).find(
				(key) =>
					key.kind === "case-mapping" &&
					key.rows.some((row) => row.match === "condition"),
			);
			if (!key) throw new Error("Expected a conditional mapping.");
			const query = orderedBy(key, ctx);
			for (const property of ["born", "note"]) {
				const operand = compiled(
					compileDeviceTextExpression(read(property), ctx),
				);
				expect(embeddings(query, operand), property).toBe(1);
			}
		});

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
						keyNames(compiled(compilePredicate(filter, ctx))),
						`${shape}: property keys named`,
					).toBe(keyNames(once));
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
			for (const display of ["always", "flag", "count"] as const)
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

// ── The other compile paths that read an operand ─────────────────────
//
// Each of these named its operand several times before it bound it: a
// division its dividend three times, a similar match its value twenty times,
// a distance its center eight, a calculated selection six, Search's ordered
// number test its property's text over a hundred. Every one is held here to
// one embedding of a formatted date, whose own SQL is the largest operand an
// author can write in one step.

const LOOKUP_TABLE = lookupTableIdSchema.parse(
	"01920000-0000-7000-8000-00000000000a",
);
const LOOKUP_CODE = lookupColumnIdSchema.parse(
	"01920000-0000-7000-8000-0000000000c1",
);
const LOOKUP_LABEL = lookupColumnIdSchema.parse(
	"01920000-0000-7000-8000-0000000000c2",
);

function readingContext(
	reading: CaseReading,
	extra: Partial<ExpressionCompileContext> = {},
): ExpressionCompileContext {
	const ctx = contextIn("Asia/Kolkata");
	return {
		...ctx,
		reading,
		bindings: {
			...ctx.bindings,
			projectTimeZone: "Asia/Kolkata",
			viewerLocation: "12.5 77.5",
		},
		lookupTableSchemas: new Map([
			[
				LOOKUP_TABLE,
				new Map([
					[LOOKUP_CODE, "text" as const],
					[LOOKUP_LABEL, "text" as const],
				]),
			],
		]),
		...extra,
	};
}

/** A stored date and time formatted as a day: one property read. */
const FORMATTED = formatDate(datetimeCoerce(read("visited")), "%Y-%m-%d");
const L = (value: string | number) => term(literal(value));

/** Value arms over the operand, by the readings that compile each. */
const VALUE_SHAPES: readonly [string, Expression, readonly CaseReading[]][] = [
	[
		"a division of it",
		arith("div", FORMATTED, L(2)),
		["casedb", "results", "search"],
	],
	[
		"a division by it",
		arith("div", L(2), FORMATTED),
		["casedb", "results", "search"],
	],
	[
		"its remainder",
		arith("mod", FORMATTED, L(2)),
		["casedb", "results", "search"],
	],
	["its double", double(FORMATTED), ["casedb", "results", "search"]],
	[
		"a lookup on it",
		tableLookup(
			LOOKUP_TABLE,
			LOOKUP_LABEL,
			eq(term(tableColumn(LOOKUP_TABLE, LOOKUP_CODE)), FORMATTED),
		),
		["casedb", "results", "search"],
	],
	[
		"a count of lookup rows matching it",
		count({
			kind: "table-rows",
			tableId: LOOKUP_TABLE,
			where: [eq(term(tableColumn(LOOKUP_TABLE, LOOKUP_CODE)), FORMATTED)],
		}),
		["casedb", "results"],
	],
];

/** Conditions over an operand, by the readings that compile each, and how
 *  many times each names it: once, but a similar match also counts the
 *  Project's terms within reach of the query as written, so that the count
 *  of a query that reads no row runs once per query rather than per row. */
const CONDITION_SHAPES: readonly [
	string,
	(operand: Expression) => Expression,
	readonly CaseReading[],
	number?,
][] = [
	...MATCH_MODES.flatMap(
		(
			mode,
		): [
			string,
			(operand: Expression) => Expression,
			CaseReading[],
			number,
		][] => [
			[
				`a ${mode} match of it`,
				(operand) => match(operand, "2026-03-01", mode),
				["casedb", "results", "search"],
				1,
			],
			[
				`a ${mode} match against it`,
				(operand) => match(prop("patient", "note"), operand, mode),
				["casedb", "results", "search"],
				mode === "fuzzy" ? 2 : 1,
			],
		],
	),
	[
		"a distance from it",
		(operand) => within(prop("patient", "place"), operand, 10, "kilometers"),
		["casedb", "results", "search"],
	],
	[
		"a selection test of it",
		(operand) => ({
			kind: "multi-select-contains",
			property: operand,
			values: [literal("2026"), literal("03"), literal("01")],
			quantifier: "any",
		}),
		["casedb", "results"],
	],
	[
		"a text equal to it",
		(operand) => eq(read("note"), operand),
		["casedb", "results", "search"],
	],
	[
		"a number equal to it",
		(operand) => eq(read("count"), operand),
		["casedb", "results", "search"],
	],
	[
		"a case name equal to its number",
		(operand) => eq(read("case_name"), double(operand)),
		["search"],
	],
	...(["eq", "gt", "lte"] as const).flatMap(
		(
			operator,
		): [string, (operand: Expression) => Expression, CaseReading[]][] => {
			const compare = { eq, gt, lte }[operator];
			return [
				[
					`a date and time ${operator} its date and time`,
					(operand) => compare(read("visited"), datetimeCoerce(operand)),
					["casedb", "results", "search"],
				],
				[
					`a date ${operator} its date`,
					(operand) => compare(read("born"), dateCoerce(operand)),
					["casedb", "results", "search"],
				],
				[
					`a system date ${operator} its date`,
					(operand) =>
						compare(term(prop("patient", "date_opened")), dateCoerce(operand)),
					["casedb", "results", "search"],
				],
			];
		},
	),
	[
		"a subcase count above its number",
		(operand) => gt(count(subcasePath("parent", "visit")), double(operand)),
		["search"],
	],
	[
		"a fuzzy match against its double",
		(operand) => match(prop("patient", "note"), double(operand), "fuzzy"),
		["search"],
		2,
	],
	[
		"a phonetic match of a case name against it",
		(operand) => match(prop("patient", "case_name"), operand, "phonetic"),
		["search"],
	],
];

describe.each(["casedb", "results", "search"] as const)(
	"operands of every other compile path in the %s reading",
	(reading) => {
		const ctx = readingContext(reading);
		const operand = compiled(compileExpression(FORMATTED, ctx));

		it.each(
			VALUE_SHAPES.filter(([, , readings]) => readings.includes(reading)),
		)("reads the operand once in %s", (label, shape) => {
			expectBounded(compileExpression(shape, ctx), 1, label, 1, operand);
		});

		it.each(
			CONDITION_SHAPES.filter(([, , readings]) => readings.includes(reading)),
		)("reads the operand once in %s", (label, shape, _readings, names = 1) => {
			for (const [compile, form] of [
				[compilePredicate, "a condition"],
				[compileListFilter, "a list filter"],
			] as const) {
				const query = compiled(compile(shape(FORMATTED), ctx));
				expect(
					embeddings(query, operand),
					`${label} as ${form}: operand embedded`,
				).toBe(names);
				// The same condition over the same operand of an uncounted
				// property names each counted key as often: the operand adds
				// its one read.
				const plain = compiled(
					compile(
						shape(
							formatDate(datetimeCoerce(read(vectorRepeat(0))), "%Y-%m-%d"),
						),
						ctx,
					),
				);
				expect(
					keyNames(query),
					`${label} as ${form}: property key named`,
				).toBeLessThanOrEqual(keyNames(plain) + names * keyNames(operand));
			}
		});
	},
);

it("reads the operand once in the device's division", () => {
	const ctx = readingContext("casedb", { deviceCaseCalculation: true });
	for (const shape of [
		arith("div", FORMATTED, L(2)),
		arith("div", L(2), FORMATTED),
	])
		expectBounded(compileRecordColumnValue(shape, ctx), 1, "device division");
});

describe("Search's ordered tests of a stored property", () => {
	const ctx = readingContext("search");
	it.each([
		["a text property above a number", gt(read("note"), L(5)), 1],
		["a whole number above a number", gt(read("count"), L(5)), 1],
		[
			"a text property between two numbers",
			between(read("note"), { lower: L(1), upper: L(9) }),
			2,
		],
		[
			"a whole number between two numbers",
			between(read("count"), { lower: L(1), upper: L(9) }),
			2,
		],
	] as const)(
		"names the property once per test in %s",
		(label, shape, tests) => {
			const property = shape.left.kind === "term" ? shape.left : read("note");
			const once = keyNames(
				compiled(compilePredicate(eq(property, L("x")), ctx)),
			);
			expect(
				keyNames(compiled(compilePredicate(shape, ctx))),
				`${label}: property key named`,
			).toBeLessThanOrEqual(once * tests);
		},
	);
});

// ── The function table ───────────────────────────────────────────────

/** Arms a vector's call is stored as, beside the `call` arm. */
const VALUE_ARMS: Partial<
	Record<Expression["kind"], (args: readonly Expression[]) => Expression>
> = {
	concat: ([first, ...rest]) => concat(first as Expression, ...rest),
	coalesce: ([first, ...rest]) => coalesce(first as Expression, ...rest),
	double: ([value]) => double(value as Expression),
	"date-coerce": ([value]) => dateCoerce(value as Expression),
};

function callOf(
	fn: CoreFunctionName,
	args: readonly Expression[],
): Expression | undefined {
	const row = FUNCTION_ROWS[fn] as FunctionRow;
	if (row.surface.kind !== "core") return undefined;
	if (row.call === true)
		return row.caseStore !== undefined &&
			(CALL_FUNCTIONS as readonly string[]).includes(fn)
			? { kind: "call", fn: fn as CallFunction, args: [...args] }
			: undefined;
	const arm = (row.arms ?? []).find((kind) => VALUE_ARMS[kind] !== undefined);
	return arm === undefined ? undefined : VALUE_ARMS[arm]?.(args);
}

function vectorArgument(
	value: VectorValue,
	position: number,
): Expression | undefined {
	switch (value.kind) {
		case "text":
		case "number":
			return L(value.value);
		case "boolean":
			return value.value ? matchAll() : matchNone();
		case "nan":
			return arith("div", L(0), L(0));
		case "nodes":
			return value.values.length === 1
				? term(prop("patient", vectorRepeat(position)))
				: undefined;
		case "call": {
			const args = value.args.map((arg) => vectorArgument(arg, position));
			return args.every((arg) => arg !== undefined)
				? callOf(value.function, args as Expression[])
				: undefined;
		}
	}
}

/** Every reading `compileExpression` compiles a call differently for. */
const CALL_READINGS: readonly [
	string,
	ExpressionCompileContext,
	(shape: Expression, ctx: ExpressionCompileContext) => SqlExpression<unknown>,
][] = [
	["casedb", readingContext("casedb"), compileExpression],
	[
		"a device calculation",
		readingContext("casedb", { deviceCaseCalculation: true }),
		compileRecordColumnValue,
	],
	["results", readingContext("results"), compileExpression],
	["search", readingContext("search"), compileExpression],
];

/** A call a Search folds in the browser before its query is built, which
 *  the case store's compiler refuses. */
function refusedInSearch(
	call: Expression,
	ctx: ExpressionCompileContext,
): boolean {
	if (ctx.reading !== "search") return false;
	try {
		compileExpression(call, ctx);
		return false;
	} catch (error) {
		return /reached a server record query/.test(String(error));
	}
}

/** The functions the case store compiles that take an argument, from the
 *  function table alone. */
function caseStoreFunctions(): ReadonlySet<string> {
	return new Set(
		(Object.entries(FUNCTION_ROWS) as [string, FunctionRow][])
			.filter(([, row]) => row.caseStore !== undefined && row.maxArgs !== 0)
			.map(([fn]) => fn),
	);
}

describe.each(CALL_READINGS)(
	"every function the case store compiles, in the %s reading",
	(reading, ctx, compile) => {
		it("reads the operand once at every argument of each", () => {
			const expected = caseStoreFunctions();
			const operandNames = keyNames(compiled(compile(FORMATTED, ctx)));
			const held = new Set<string>();
			const refused = new Set<string>();
			for (const vector of FUNCTION_VECTORS) {
				if (vector.class !== "base" || !expected.has(vector.function)) continue;
				const args = vector.args.map(vectorArgument);
				if (args.some((arg) => arg === undefined)) continue;
				for (const position of args.keys()) {
					// A pattern is a fixed text: the operand stands only in the date.
					if (vector.function === "format-date" && position > 0) continue;
					const at = (operand: Expression) =>
						callOf(
							vector.function,
							args.map((arg, index) =>
								index === position ? operand : (arg as Expression),
							),
						);
					const once = at(FORMATTED);
					const twice = once && at(once);
					if (once === undefined || twice === undefined) continue;
					const constant = callOf(vector.function, args as Expression[]);
					if (constant && refusedInSearch(constant, ctx)) {
						refused.add(vector.function);
						continue;
					}
					const label = `${vector.function}(…) at argument ${position + 1} of ${args.length}`;
					for (const [shape, depth] of [
						[once, "once"],
						[twice, "nested in itself"],
					] as const)
						expect(
							keyNames(compiled(compile(shape, ctx))),
							`${reading}: ${label}, ${depth}: property key named`,
						).toBeLessThanOrEqual(operandNames);
					held.add(vector.function);
				}
			}
			expect(expected.size).toBeGreaterThan(40);
			expect(
				[...expected].filter((fn) => !held.has(fn) && !refused.has(fn)),
				`${reading}: functions neither held at an argument nor refused`,
			).toEqual([]);
			expect(held.size, `${reading}: functions held`).toBeGreaterThan(0);
		});
	},
);
