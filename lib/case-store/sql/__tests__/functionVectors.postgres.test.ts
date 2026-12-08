// The case store's compiler held to CommCare Core's answers to the function
// vectors (`lib/domain/expression/vocabulary/vectors.ts`), recorded by
// `proof/native/core/FunctionVectorRuntimeTest.java` in each zone it names
// (`proof/native/core/resources/function-vectors/<zone>.json`).
//
// A vector's call compiles as a calculated column of a case whose
// properties hold its nodes, in the device calculation the store compiles a
// calculated column in (`store.ts`, `deviceCaseCalculation`), and reads as
// Preview shows that column (`caseListFilterFields.ts::calculatedDeviceText`).
// A node test compiles as the bracket of a case list over cases holding its
// rows (`compileExpression.ts::compileCaseDatumNodeTest`).
//
// Which functions the case store evaluates comes from the function table
// alone: a call with a case-store group (`functions.ts`, `caseStore`), and
// a function stored as a value arm this file builds from a vector's
// arguments. Every other function is named, with the table's reason, in
// `NOT_COMPILED`, and that list is held to the table, so a function that
// gains a case-store arm joins the comparison. A vector whose argument the
// table refuses (`cells.ts::argumentCell`: a number where Core reads text)
// never reaches a case list, and is not compared.
//
// A column shows Core's `string()` of the value (`Text.java::ensureCacheIsParsed`),
// so a sequence Core answers is Core's failure there. Core can answer half a
// surrogate pair, which Postgres text cannot hold: the case store shows
// U+FFFD in its place, and that one presentation is applied to Core's answer
// before comparing (`presentable`).
//
// Plausible failures: a SQL arm that coerces an argument class differently
// from Core (a blank, NaN, a numeric-looking text, a date at a daylight
// saving change), counts text in other units than Core's UTF-16, answers
// where Core fails or fails where Core answers, or a bracket that keeps a
// row Core drops.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Expression as SqlExpression, sql } from "kysely";
import { testUuid } from "@/__tests__/helpers/uuid";
import type { CaseType } from "@/lib/domain";
import { COMMCARE_DATE_PATTERN_REGEX } from "@/lib/domain/commCareDatePattern";
import {
	arith,
	coalesce,
	concat,
	dateCoerce,
	double,
	eq,
	formatDate,
	ifExpr,
	literal,
	matchAll,
	matchNone,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import { fixedDatePattern } from "@/lib/domain/expression/datePattern";
import { resolveCaseListTemporalType } from "@/lib/domain/expression/temporalType";
import {
	CALL_FUNCTIONS,
	type CallFunction,
	type Expression,
} from "@/lib/domain/expression/types";
import {
	type ArgumentClass,
	argumentCell,
} from "@/lib/domain/expression/vocabulary/cells";
import {
	FUNCTION_ROWS,
	type FunctionRow,
} from "@/lib/domain/expression/vocabulary/functions";
import type { CoreFunctionName } from "@/lib/domain/expression/vocabulary/names.generated";
import {
	FUNCTION_VECTORS,
	type FunctionVector,
	NODE_TEST_VECTORS,
	type NodeTestTerm,
	type NodeTestVector,
	type VectorValue,
	vectorRepeat,
} from "@/lib/domain/expression/vocabulary/vectors";
import { proseText } from "@/lib/domain/prose";
import { calculatedDeviceText } from "@/lib/preview/engine/caseListFilterFields";
import {
	compileCaseDatumNodeTest,
	compileRecordColumnValue,
	type ExpressionCompileContext,
} from "../compileExpression";
import { compilePredicate } from "../compilePredicate";
import { recordQueryContextFor } from "../compileTerm";
import { expect, makeCaseRow, test } from "./setup";

const APP = "app-expression-compiler";
const PROJECT = "owner-expression-compiler";
const VECTOR_TYPE = "vector";
const ROW_TYPE = "row";
/** The session's own zone, apart from every golden's, so only the viewer's
 *  zone the compiler binds can decide a date. */
const SESSION_ZONE = "Pacific/Chatham";

const GOLDEN_DIRECTORY = join(
	process.cwd(),
	"proof/native/core/resources/function-vectors",
);

interface Answer {
	readonly id: string;
	readonly kind: string;
	readonly text?: string;
	readonly values?: readonly string[];
}

interface Golden {
	readonly zone: string;
	readonly jvm: string;
	readonly vectors: readonly Answer[];
}

const GOLDENS: readonly Golden[] = readdirSync(GOLDEN_DIRECTORY)
	.filter((name) => name.endsWith(".json"))
	.sort()
	.map(
		(name) =>
			JSON.parse(readFileSync(join(GOLDEN_DIRECTORY, name), "utf8")) as Golden,
	);

// ── Which functions the case store compiles ──────────────────────────

/** The value arms this file builds from a vector's arguments: a function the
 *  table stores as one of these arms is compiled through it. */
const VALUE_ARMS: Partial<
	Record<Expression["kind"], (args: readonly Expression[]) => Expression>
> = {
	concat: ([first, ...rest]) => {
		if (first === undefined) throw new Error("concat() holds no argument.");
		return concat(first, ...rest);
	},
	coalesce: ([first, ...rest]) => {
		if (first === undefined) throw new Error("coalesce() holds no argument.");
		return coalesce(first, ...rest);
	},
	double: ([value]) => double(argument(value)),
	"date-coerce": ([value]) => dateCoerce(argument(value)),
	"format-date": ([date, pattern]) =>
		formatDate(argument(date), argument(pattern)),
};

function argument(value: Expression | undefined): Expression {
	if (value === undefined)
		throw new Error("A vector's call holds fewer arguments than its arm.");
	return value;
}

/** Why the case store does not compile a function, from its row; none when
 *  it does. */
function notCompiledBecause(row: FunctionRow): string | undefined {
	if (row.surface.kind === "lowered")
		return "a lowering: its vectors are those of the Core functions it prints as";
	if (row.surface.kind === "handler")
		return "a handler: the site that installs it witnesses it";
	if (row.surface.kind === "path-initializer")
		return "a path's root: the paths every vector reads witness it";
	if (row.call === true)
		return row.caseStore === undefined
			? "a call with no case-store group"
			: undefined;
	const arms = row.arms ?? [];
	if (arms.length > 0 && arms.every((arm) => VALUE_ARMS[arm] !== undefined))
		return undefined;
	return `stored as ${arms.join(" or ") || "no arm"}, which takes no vector's arguments as they stand`;
}

const NOT_COMPILED: ReadonlyMap<string, string> = new Map(
	Object.entries(FUNCTION_ROWS).flatMap(([name, row]) => {
		const reason = notCompiledBecause(row as FunctionRow);
		return reason === undefined ? [] : [[name, reason] as const];
	}),
);

// ── A vector as a case's calculated column ───────────────────────────

/** Why a vector's value has no case-store reading, or its expression. */
type Built =
	| { readonly ok: true; readonly expression: Expression }
	| { readonly ok: false; readonly reason: string };

const unbuilt = (reason: string): Built => ({ ok: false, reason });

function callOf(fn: CoreFunctionName, args: readonly Expression[]): Built {
	const row = FUNCTION_ROWS[fn] as FunctionRow;
	const reason = NOT_COMPILED.get(fn);
	if (reason !== undefined) return unbuilt(`${fn}: ${reason}`);
	if (row.call === true) {
		if (!(CALL_FUNCTIONS as readonly string[]).includes(fn))
			return unbuilt(`${fn}: not a call function`);
		return {
			ok: true,
			expression: { kind: "call", fn: fn as CallFunction, args: [...args] },
		};
	}
	const arm = (row.arms ?? []).find((kind) => VALUE_ARMS[kind] !== undefined);
	const build = arm === undefined ? undefined : VALUE_ARMS[arm];
	if (build === undefined) return unbuilt(`${fn}: no value arm`);
	return { ok: true, expression: build(args) };
}

function builtValue(
	value: VectorValue,
	position: number,
	caseType: string,
): Built {
	switch (value.kind) {
		case "text":
		case "number":
			return { ok: true, expression: term(literal(value.value)) };
		case "boolean":
			return { ok: true, expression: value.value ? matchAll() : matchNone() };
		case "nan":
			return {
				ok: true,
				expression: arith("div", term(literal(0)), term(literal(0))),
			};
		case "nodes":
			// A case property is one value: a node-set of several or none is a
			// collection, which the case store reads through its own arms.
			return value.values.length === 1
				? {
						ok: true,
						expression: term(prop(caseType, vectorRepeat(position))),
					}
				: unbuilt(
						`a node-set of ${value.values.length} nodes: a case property holds one value`,
					);
		case "call": {
			const args: Expression[] = [];
			for (const arg of value.args) {
				const built = builtValue(arg, position, caseType);
				if (!built.ok) return built;
				args.push(built.expression);
			}
			return callOf(value.function, args);
		}
	}
}

/** What an argument holds once Core unpacks it, as the table reads it. */
function argumentClass(value: VectorValue): ArgumentClass {
	switch (value.kind) {
		case "text":
			return "text";
		case "number":
		case "nan":
			return "number";
		case "boolean":
			return "boolean";
		case "nodes":
			return "nodes";
		case "call": {
			const returns = (FUNCTION_ROWS[value.function] as FunctionRow).returnType;
			return returns === "string"
				? "text"
				: returns === "nodeset"
					? "nodes"
					: returns === "any"
						? "unknown"
						: returns;
		}
	}
}

/** The first argument of a call in `vector` the table refuses, if any. */
function refusedArgument(
	fn: CoreFunctionName,
	args: readonly VectorValue[],
): string | undefined {
	for (const [position, arg] of args.entries()) {
		if (argumentCell(fn, position, argumentClass(arg)).verdict === "refused")
			return `${fn} argument ${position + 1}`;
		if (arg.kind === "call") {
			const nested = refusedArgument(arg.function, arg.args);
			if (nested !== undefined) return nested;
		}
	}
	return undefined;
}

/** A vector's call; each argument's node-set reads the repeat named for its
 *  position (`vectorRepeat`), a nested call's that of the argument it
 *  stands in. */
function vectorExpression(vector: FunctionVector): Built {
	const refused = refusedArgument(vector.function, vector.args);
	if (refused !== undefined)
		return unbuilt(`the table refuses ${refused}: CommCare fails on it`);
	const args: Expression[] = [];
	for (const [position, arg] of vector.args.entries()) {
		const built = builtValue(arg, position, VECTOR_TYPE);
		if (!built.ok) return built;
		args.push(built.expression);
	}
	// The checker's `format-date-pattern-not-fixed` keeps every pattern but a
	// fixed one of CommCare's out of a case list, which compiles it to SQL.
	if (vector.function === "format-date") {
		const pattern = args[1] && fixedDatePattern(args[1]);
		if (
			pattern === undefined ||
			pattern.length === 0 ||
			!COMMCARE_DATE_PATTERN_REGEX.test(pattern)
		)
			return unbuilt(
				"the checker refuses a format-date pattern that is not a fixed one of CommCare's",
			);
	}
	return callOf(vector.function, args);
}

/** The properties a vector's case holds: each single node's value, none for
 *  a blank answer. */
function vectorProperties(vector: FunctionVector): Record<string, string> {
	const properties: Record<string, string> = {};
	const visit = (value: VectorValue, position: number) => {
		if (value.kind === "nodes" && value.values.length === 1) {
			const [held] = value.values;
			if (held !== undefined && held !== "")
				properties[vectorRepeat(position)] = held;
		} else if (value.kind === "call")
			for (const arg of value.args) visit(arg, position);
	};
	vector.args.forEach(visit);
	return properties;
}

// ── A node test as a case list's bracket ─────────────────────────────

function nodeTestExpression(test: NodeTestVector["test"]): Built {
	const row = term(prop(ROW_TYPE, "v"));
	const read = (part: NodeTestTerm | VectorValue): Built => {
		switch (part.kind) {
			case "row-value":
				return { ok: true, expression: row };
			case "row-position":
				return {
					ok: true,
					expression: { kind: "call", fn: "position", args: [] },
				};
			case "row-number":
				return callOf("number", [row]);
			case "row-equals":
				return { ok: true, expression: eq(row, term(literal(part.value))) };
			case "row-if": {
				const when = read(part.when);
				const yes = read(part.yes);
				const no = read(part.no);
				if (!when.ok) return when;
				if (!yes.ok) return yes;
				if (!no.ok) return no;
				return {
					ok: true,
					expression: ifExpr(when.expression, yes.expression, no.expression),
				};
			}
			default:
				return builtValue(part, 0, ROW_TYPE);
		}
	};
	return read(test);
}

// ── The comparison ───────────────────────────────────────────────────

const SCHEMAS = new Map<string, CaseType>([
	[
		VECTOR_TYPE,
		{
			name: VECTOR_TYPE,
			properties: [0, 1, 2, 3, 4, 5].map((position) => ({
				name: vectorRepeat(position),
				label: proseText(vectorRepeat(position)),
				data_type: "text" as const,
			})),
		},
	],
	[
		ROW_TYPE,
		{
			name: ROW_TYPE,
			properties: [
				{ name: "v", label: proseText("Value"), data_type: "text" },
				{ name: "vector", label: proseText("Vector"), data_type: "text" },
				{ name: "ord", label: proseText("Order"), data_type: "text" },
			],
		},
	],
]);

function context(
	db: ExpressionCompileContext["db"],
	caseType: string,
	zone: string,
): ExpressionCompileContext {
	return {
		reading: "casedb",
		db,
		appId: APP,
		projectId: PROJECT,
		anchorAlias: "c",
		currentCaseType: caseType,
		caseTypeSchemas: SCHEMAS,
		bindings: { viewerTimeZone: zone },
		compilePredicate: (predicate, ctx) => compilePredicate(predicate, ctx),
	};
}

/** What Core's answer reads as in a calculated column, or why it holds no
 *  one text. A column is `string()` of its value, and
 *  `FunctionUtils.java::toString` fails on a sequence. */
function expectedText(answer: Answer): string | { readonly unheld: string } {
	switch (answer.kind) {
		case "error":
		case "sequence":
			return "error";
		case "null":
			return "";
		case "nodeset": {
			const values = answer.values ?? [];
			if (values.length > 1)
				return { unheld: `Core answers ${values.length} values` };
			return presentable(values[0] ?? "");
		}
		default:
			return presentable(answer.text ?? "");
	}
}

/** Core's text as the case store can hold it: Postgres text holds no lone
 *  surrogate, so the case store shows U+FFFD, the character a browser draws
 *  for one, in its place (`nova_device_utf16_text`). This is the one value
 *  the case store cannot hold as Core does (`lib/case-store/sql/CLAUDE.md`). */
function presentable(text: string): string {
	return text.toWellFormed();
}

interface Compared {
	readonly id: string;
	readonly fn: string;
	readonly label: string;
	readonly read: (golden: Golden) => Promise<string>;
}

/** Each statement in a savepoint of its own: a statement Postgres refuses
 *  is Core's failure, and the transaction goes on. */
async function guarded<T>(
	db: ExpressionCompileContext["db"],
	run: () => Promise<T>,
): Promise<T | Failed> {
	await sql`savepoint function_vector`.execute(db);
	try {
		const value = await run();
		await sql`release savepoint function_vector`.execute(db);
		return value;
	} catch (error) {
		await sql`rollback to savepoint function_vector`.execute(db);
		return {
			failed:
				error instanceof Error
					? (error.message.split("\n")[0] ?? "")
					: String(error),
		};
	}
}

interface Failed {
	readonly failed: string;
}

const failed = (value: unknown): value is Failed =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as { failed?: unknown }).failed === "string";

/** A read that failed, with what failed; it matches Core's failure. */
const failure = (why: Failed) => `error: ${why.failed.slice(0, 160)}`;

const LANES: Readonly<Record<string, string>> = {
	tan: "Decision: Core's Math.tan answers the JVM's intrinsic, not Postgres's libm",
};

/** Fidelity the vectors show Nova lacks, each owned by the lane that fixes
 *  it. A function named here must still differ from Core somewhere, so the
 *  fix that closes it removes its line; every other function must not. */
function heldToLanes(
	differences: readonly { fn: string; line: string }[],
	lanes: Readonly<Record<string, string>>,
): { readonly unexpected: string; readonly closed: readonly string[] } {
	const differing = new Set(differences.map(({ fn }) => fn));
	return {
		unexpected: summary(differences.filter(({ fn }) => !(fn in lanes))),
		closed: Object.keys(lanes).filter((fn) => !differing.has(fn)),
	};
}

/** The differences by function: each function's count and first few, so
 *  one report names every function that disagrees. */
function summary(differences: readonly { fn: string; line: string }[]): string {
	const byFunction = new Map<string, string[]>();
	for (const { fn, line } of differences)
		byFunction.set(fn, [...(byFunction.get(fn) ?? []), line]);
	return [...byFunction]
		.map(
			([fn, lines]) =>
				`${fn} (${lines.length}):\n${lines.slice(0, 3).join("\n")}`,
		)
		.join("\n");
}

test("compares every Core function the table says the case store compiles", () => {
	// A Core function is compiled unless the table gives a reason it is not,
	// and every compiled one has vectors the case store reads.
	const compared = new Set(
		FUNCTION_VECTORS.filter((vector) => vectorExpression(vector).ok).map(
			(vector) => vector.function,
		),
	);
	const missing = Object.keys(FUNCTION_ROWS).filter(
		(name) =>
			!NOT_COMPILED.has(name) && !compared.has(name as CoreFunctionName),
	);
	expect(missing).toEqual([]);
	expect(NOT_COMPILED.size).toBeLessThan(Object.keys(FUNCTION_ROWS).length);
});

test("answers every vector of a function it compiles as Core does in each zone", async ({
	db,
}) => {
	expect(GOLDENS.length).toBeGreaterThan(0);
	await sql`set local timezone = ${sql.lit(SESSION_ZONE)}`.execute(db);

	const compared: Compared[] = [];
	const vectorCases: ReturnType<typeof makeCaseRow>[] = [];
	const rowCases: ReturnType<typeof makeCaseRow>[] = [];

	FUNCTION_VECTORS.forEach((vector, index) => {
		const built = vectorExpression(vector);
		if (!built.ok) return;
		const caseId = testUuid(`function-vector-${index}`);
		vectorCases.push(
			makeCaseRow({
				case_id: caseId,
				case_type: VECTOR_TYPE,
				app_id: APP,
				project_id: PROJECT,
				properties: JSON.stringify(vectorProperties(vector)),
			}),
		);
		const expression = built.expression;
		compared.push({
			id: vector.id,
			fn: vector.function,
			label: `${vector.function} ${vector.id}`,
			read: async (golden) => {
				const ctx = {
					...context(db, VECTOR_TYPE, golden.jvm),
					deviceCaseCalculation: true as const,
				};
				const temporal = resolveCaseListTemporalType(
					expression,
					recordQueryContextFor(ctx),
					"casedb",
				);
				const row = await guarded(db, () =>
					db
						.selectFrom("cases as c")
						.select(compileRecordColumnValue(expression, ctx).as("value"))
						.where("c.app_id", "=", APP)
						.where("c.case_id", "=", caseId)
						.executeTakeFirstOrThrow(),
				);
				if (failed(row)) return failure(row);
				return calculatedDeviceText(
					(row as { value: Parameters<typeof calculatedDeviceText>[0] }).value,
					temporal,
				);
			},
		});
	});

	for (const vector of NODE_TEST_VECTORS) {
		const built = nodeTestExpression(vector.test);
		if (!built.ok) throw new Error(`${vector.id}: ${built.reason}`);
		for (const [index, value] of vector.rows.entries())
			rowCases.push(
				makeCaseRow({
					case_id: testUuid(`${vector.id}-row-${index}`),
					case_type: ROW_TYPE,
					app_id: APP,
					project_id: PROJECT,
					properties: JSON.stringify({
						v: value,
						vector: vector.id,
						ord: String(index + 1),
					}),
				}),
			);
		const expression = built.expression;
		compared.push({
			id: vector.id,
			fn: "node test",
			label: `node test ${vector.id}`,
			read: async (golden) => {
				const position: SqlExpression<number> = sql<number>`(c.properties->>'ord')::int`;
				const ctx = {
					...context(db, ROW_TYPE, golden.jvm),
					caseDatumPosition: position,
				};
				const rows = await guarded(db, () =>
					db
						.selectFrom("cases as c")
						.select(sql<string>`c.properties->>'v'`.as("v"))
						.where("c.app_id", "=", APP)
						.where("c.case_type", "=", ROW_TYPE)
						.where(sql<boolean>`c.properties->>'vector' = ${vector.id}`)
						.where(compileCaseDatumNodeTest(expression, ctx))
						.orderBy(position)
						.execute(),
				);
				if (failed(rows)) return failure(rows);
				const values = (rows as { v: string }[]).map((row) => row.v);
				return values.length > 1 ? JSON.stringify(values) : (values[0] ?? "");
			},
		});
	}

	for (let start = 0; start < vectorCases.length; start += 500)
		await db
			.insertInto("cases")
			.values(vectorCases.slice(start, start + 500))
			.execute();
	if (rowCases.length > 0)
		await db.insertInto("cases").values(rowCases).execute();

	const differences: { fn: string; line: string }[] = [];
	for (const golden of GOLDENS) {
		const answers = new Map(
			golden.vectors.map((answer) => [answer.id, answer]),
		);
		for (const vector of compared) {
			const answer = answers.get(vector.id);
			if (answer === undefined) {
				differences.push({
					fn: vector.fn,
					line: `${golden.zone} ${vector.label}: the golden holds no answer. Run FunctionVectorRuntimeTest in the proof lane and copy its core-${golden.zone}.json over the golden.`,
				});
				continue;
			}
			const node = vector.id.startsWith("node-test-");
			const want = node
				? answer.kind === "error"
					? "error"
					: (answer.values ?? []).length > 1
						? JSON.stringify(answer.values)
						: (answer.values?.[0] ?? "")
				: expectedText(answer);
			if (typeof want !== "string") continue;
			const got = await vector.read(golden);
			const same = want === "error" ? got.startsWith("error: ") : got === want;
			if (!same)
				differences.push({
					fn: vector.fn,
					line: `  ${golden.zone} ${vector.label}\n    core:       ${JSON.stringify(want)}\n    case store: ${JSON.stringify(got)}`,
				});
		}
	}
	const { unexpected, closed } = heldToLanes(differences, LANES);
	expect(unexpected, unexpected).toBe("");
	expect(
		closed,
		"These functions now answer as Core does; remove their lane lines.",
	).toEqual([]);
}, 600_000);
