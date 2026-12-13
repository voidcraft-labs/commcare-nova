// Execute compiled expressions against Postgres; assert values, types, and row correlation.

import { sql } from "kysely";
import { describe } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { toWire } from "@/lib/commcare/xpath/wire/fromExpression";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { CaseType } from "@/lib/domain";
import { unknownDeviceTimeZoneMessage } from "@/lib/domain/deviceTimeZone";
import {
	ancestorPath,
	anyRelationPath,
	arith,
	coalesce,
	concat,
	count,
	dateAdd,
	dateCoerce,
	datetimeCoerce,
	datetimeLiteral,
	double,
	eq,
	formatDate,
	formField,
	gt,
	ifExpr,
	input,
	isBlank,
	literal,
	matchNone,
	now,
	prop,
	qualifiedLiteral,
	relationStep,
	selfPath,
	subcasePath,
	switchCase,
	switchExpr,
	term,
	today,
} from "@/lib/domain/expression/builders";
import {
	recordQueryContext,
	slotContext,
} from "@/lib/domain/expression/context";
import { inferRecordQuery } from "@/lib/domain/expression/typeChecker";
import type {
	DateAddInterval,
	Expression as DomainExpression,
} from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import {
	CORE_DATE_PARITY,
	CORE_DATE_PARITY_ZONES,
	type CoreDateParityZone,
} from "@/lib/preview/xpath/__tests__/fixtures/coreDateParity";
import doubleTextOracle from "@/lib/preview/xpath/__tests__/fixtures/double-text-openjdk17.json";
import { evaluate } from "@/lib/preview/xpath/evaluator";
import type { EvalContext } from "@/lib/preview/xpath/types";
import {
	compileExpression,
	type ExpressionCompileContext,
} from "../compileExpression";
import { compilePredicate } from "../compilePredicate";
import { buildRestoreScope } from "../compileRestoreScope";
import { recordQueryContextFor } from "../compileTerm";
import { expect, makeCaseRow, test } from "./setup";

// ---------------------------------------------------------------
// Stable fixture IDs / schema
// ---------------------------------------------------------------

test("reads stored decimal numbers with the pinned OpenJDK spellings for the same binary64 values", async ({
	db,
}) => {
	const expected = doubleTextOracle.map(([, text]) => text);
	const { rows } = await sql<{
		text: string;
	}>`select public.nova_device_decimal_text(spelling::float8) as text
		from unnest(${expected}::text[]) with ordinality as sample(spelling, ordinal)
		order by ordinal`.execute(db);
	expect(rows.map((row) => row.text)).toEqual(expected);
});

test("reads a Decimal written by a case update with the untyped bind's native numeric answer text", async ({
	db,
}) => {
	const values = [
		"-0",
		"7",
		"2.5",
		"1.0000000005",
		"2147483648",
		"10000000.5",
		"9223372036854775808",
		"-9223372036854775808",
		"1e23",
	];
	const { rows } = await sql<{
		text: string;
	}>`select public.nova_case_number_text(v::float8) as text
		from unnest(${values}::text[]) with ordinality as sample(v,n) order by n`.execute(
		db,
	);
	expect(rows.map((row) => row.text)).toEqual([
		"0",
		"7",
		"2.5",
		"1",
		"2147483648",
		"1.00000005E7",
		"9223372036854775807",
		"-9223372036854775808",
		"9.999999999999999E22",
	]);
});

const APP_ID = "app-expression-compiler";
const OWNER_ID = "owner-expression-compiler";

const PATIENT_CASE_ID = "30000000-0000-0000-0000-000000000001";
const HOUSEHOLD_CASE_ID = "30000000-0000-0000-0000-000000000002";
const SECOND_HOUSEHOLD_CASE_ID = "30000000-0000-0000-0000-000000000003";
const GUARDIAN_CASE_ID = "30000000-0000-0000-0000-000000000004";

const PATIENT_SCHEMA: CaseType = {
	name: "patient",
	parent_type: "household",
	properties: [
		{ name: "nickname", label: proseText("Nickname"), data_type: "text" },
		{ name: "age", label: proseText("Age"), data_type: "int" },
		{ name: "registered_at", label: proseText("When"), data_type: "datetime" },
	],
};

const HOUSEHOLD_SCHEMA: CaseType = {
	name: "household",
	properties: [{ name: "size", label: proseText("Size"), data_type: "int" }],
};

const GUARDIAN_SCHEMA: CaseType = {
	name: "guardian",
	properties: [
		{ name: "rating", label: proseText("Rating"), data_type: "int" },
	],
};

const SCHEMAS = new Map<string, CaseType>([
	["patient", PATIENT_SCHEMA],
	["household", HOUSEHOLD_SCHEMA],
	["guardian", GUARDIAN_SCHEMA],
]);

function makeCtx(
	db: ExpressionCompileContext["db"],
	overrides: Partial<ExpressionCompileContext> = {},
): ExpressionCompileContext {
	return {
		reading: "search",
		db,
		appId: APP_ID,
		projectId: OWNER_ID,
		anchorAlias: "c",
		currentCaseType: "patient",
		caseTypeSchemas: SCHEMAS,
		bindings: {},
		compilePredicate: (predicate, context) =>
			compilePredicate(predicate, context),
		...overrides,
	};
}

function formPredicateContext(predicate: DomainExpression) {
	const uuid = testUuid("sql-coalesce-visible-field");
	const doc = buildDoc({
		modules: [
			{
				name: "Records",
				forms: [
					{
						name: "Collect",
						type: "survey",
						fields: [
							f({ uuid, id: "answer", kind: "text", relevant: predicate }),
						],
					},
				],
			},
		],
	});
	const context = slotContext(
		doc,
		{ entity: "field", uuid, slot: "relevant" },
		new Map(),
	);
	if (context === undefined)
		throw new Error("The form comparison fixture has no relevant carrier.");
	return context;
}

describe("compileExpression — round-trip — form bindings", () => {
	test("keeps hidden multi-select lexical bindings as typed arrays", async ({
		db,
	}) => {
		const uuid = testUuid("hidden-multi-answer");
		for (const [answer, expected] of [
			["urgent review", ["urgent", "review"]],
			["", []],
		] as const) {
			const ctx = makeCtx(db, {
				formFieldTypes: new Map([[uuid, "multi_select"]]),
				bindings: { formFields: new Map([[uuid, answer]]) },
			});
			expect(
				await db
					.selectNoFrom(
						compileExpression(term(formField(uuid)), ctx).as("value"),
					)
					.executeTakeFirstOrThrow(),
			).toEqual({ value: expected });
		}
	});

	test("keeps blank temporal coercions and date arithmetic blank in selected and unselected branches", async ({
		db,
	}) => {
		const uuid = testUuid("temporal-answer");
		for (const dataType of ["date", "datetime"] as const) {
			const fields = new Map([[uuid, ""]]);
			const ctx = makeCtx(db, {
				reading: "casedb",
				formFieldTypes: new Map([[uuid, dataType]]),
				bindings: { formFields: fields },
			});
			const coerce = dataType === "date" ? dateCoerce : datetimeCoerce;
			for (const expression of [
				coerce(term(literal(""))),
				coerce(term(formField(uuid))),
				dateAdd(term(formField(uuid)), "days", term(literal(1))),
			]) {
				expect(
					await db
						.selectNoFrom(compileExpression(expression, ctx).as("value"))
						.executeTakeFirstOrThrow(),
				).toEqual({ value: null });
			}
			fields.set(
				uuid,
				dataType === "date" ? "2026-11-06" : "2026-11-06T12:00:00Z",
			);
			for (const selected of [true, false]) {
				const expression = ifExpr(
					selected ? eq(literal(1), literal(1)) : eq(literal(1), literal(2)),
					coerce(term(formField(uuid))),
					coerce(term(literal(""))),
				);
				const row = await db
					.selectNoFrom(compileExpression(expression, ctx).as("value"))
					.executeTakeFirstOrThrow();
				expect(row.value === null).toBe(!selected);
			}
		}
	});

	test("preserves numeric types through nested answered and blank branches", async ({
		db,
	}) => {
		const flag = testUuid("nested-numeric-flag");
		const emptyAmount = testUuid("nested-numeric-empty");
		const primaryAmount = testUuid("nested-numeric-primary");
		const fallbackAmount = testUuid("nested-numeric-fallback");
		for (const type of ["int", "decimal"] as const) {
			const expected = type === "int" ? "15" : "15.5";
			const fields = new Map([
				[flag, "no"],
				[emptyAmount, ""],
				[primaryAmount, expected],
				[fallbackAmount, "20"],
			]);
			const ctx = makeCtx(db, {
				formFieldTypes: new Map([
					[flag, "single_select"],
					[emptyAmount, type],
					[primaryAmount, type],
					[fallbackAmount, type],
				]),
				bindings: { formFields: fields },
			});
			const primary = term(formField(primaryAmount));
			const fallback = term(formField(fallbackAmount));
			const nested = [
				coalesce(primary, fallback),
				ifExpr(eq(formField(flag), literal("no")), primary, fallback),
				switchExpr(
					term(formField(flag)),
					[switchCase(literal("no"), primary)],
					fallback,
				),
			];
			for (const branch of nested) {
				const expression = ifExpr(
					eq(formField(flag), literal("yes")),
					term(formField(emptyAmount)),
					branch,
				);
				for (const answer of ["no", "yes"]) {
					fields.set(flag, answer);
					const compiled = compileExpression(expression, ctx);
					const { rows } = await sql`
						SELECT ${compiled} AS value, pg_typeof(${compiled})::text AS type
					`.execute(db);
					expect(rows).toEqual([
						{ value: answer === "yes" ? null : expected, type: "numeric" },
					]);
				}
			}
		}
	});

	test("allows blank numeric branch values while keeping text blanks distinct", async ({
		db,
	}) => {
		const flag = testUuid("numeric-branch-flag");
		const amount = testUuid("numeric-branch-amount");
		const text = testUuid("numeric-branch-text");
		for (const type of ["int", "decimal"] as const) {
			const ctx = makeCtx(db, {
				reading: "casedb",
				formFieldTypes: new Map([
					[flag, "single_select"],
					[amount, type],
					[text, "text"],
				]),
				bindings: {
					formFields: new Map([
						[flag, "no"],
						[amount, ""],
						[text, ""],
					]),
				},
			});
			const numeric = term(formField(amount));
			const selected = compileExpression(
				switchExpr(
					term(formField(flag)),
					[switchCase(literal("yes"), double(numeric))],
					numeric,
				),
				ctx,
			);
			const fallback = compileExpression(
				coalesce(numeric, term(literal(15))),
				ctx,
			);
			const blankText = compileExpression(
				ifExpr(
					eq(formField(flag), literal("no")),
					term(formField(text)),
					term(literal("fallback")),
				),
				ctx,
			);
			const { rows } = await sql`
				SELECT ${selected} AS selected, pg_typeof(${selected})::text AS type,
				${fallback} AS fallback, pg_typeof(${fallback})::text AS fallback_type,
				${blankText} AS blank_text
			`.execute(db);
			// `double()` is a device's binary64 number in a `casedb` reading
			// (`compileArith`'s contract), so the switch over it is one too.
			expect(rows).toEqual([
				{
					selected: null,
					type: "double precision",
					fallback: "15",
					fallback_type: "numeric",
					blank_text: "",
				},
			]);
		}
	});

	test("preserves a multi-select answer as a JSONB array for operation writes", async ({
		db,
	}) => {
		const fieldUuid = testUuid("44444444-4444-4444-8444-444444444444");
		const expr = compileExpression(
			term(formField(fieldUuid)),
			makeCtx(db, {
				bindings: {
					formFields: new Map([[fieldUuid, ["urgent", "review"]]]),
				},
			}),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<unknown>`${expr}`.as("answer"))
			.execute();

		expect(rows).toEqual([{ answer: ["urgent", "review"] }]);
	});
});

describe("compileExpression — round-trip — row-backed branch arithmetic", () => {
	test("preserves contextual numeric and date fallback inputs", async ({
		db,
	}) => {
		const primary = testUuid("typed-fallback-primary");
		const fallback = testUuid("typed-fallback-input");
		for (const [type, expected] of [
			["int", "7"],
			["decimal", "7.5"],
			["date", "2026-05-01"],
		] as const) {
			const expression = coalesce(
				type === "date"
					? term(qualifiedLiteral("", "date"))
					: term(formField(primary)),
				term(input(fallback)),
			);
			const fields = new Map([[primary, type]]);
			const inputs = [{ uuid: fallback, name: "fallback", data_type: type }];
			expect(
				inferRecordQuery(
					expression,
					recordQueryContext({
						caseTypes: [],
						formFieldTypes: fields,
						knownInputs: inputs,
					}),
				).errors,
			).toEqual([]);
			const compiled = compileExpression(
				expression,
				makeCtx(db, {
					formFieldTypes: fields,
					knownInputs: inputs,
					bindings: {
						formFields: new Map([[primary, ""]]),
						searchInputs: new Map([[fallback, expected]]),
					},
				}),
			);
			const { rows } = await sql`
				SELECT CAST(${compiled} AS text) AS value,
				pg_typeof(${compiled})::text AS type
			`.execute(db);
			expect(rows).toEqual([
				{ value: expected, type: type === "date" ? "date" : "numeric" },
			]);
		}
	});

	test("executes numeric and null switch selectors", async ({ db }) => {
		const selector = testUuid("numeric-switch-selector");
		for (const type of ["int", "decimal"] as const) {
			const value = type === "int" ? 2 : 2.5;
			const ctx = makeCtx(db, {
				formFieldTypes: new Map([[selector, type]]),
				bindings: { formFields: new Map([[selector, String(value)]]) },
			});
			for (const on of [term(formField(selector)), term(literal(null))]) {
				const expression = switchExpr(
					on,
					[switchCase(literal(value), term(literal("matched")))],
					term(literal("fallback")),
				);
				const result = await db
					.selectNoFrom(compileExpression(expression, ctx).as("value"))
					.executeTakeFirstOrThrow();
				expect(result.value).toBe(
					on.term.kind === "literal" ? "fallback" : "matched",
				);
			}
		}
	});

	test("a device switch takes the first match within tolerance while server Search uses exact numbers", async ({
		db,
	}) => {
		const near = 1.0000000000005;
		const expression = switchExpr(
			term(literal(near)),
			[
				switchCase(literal(1), term(literal("near"))),
				switchCase(literal(near), term(literal("exact"))),
			],
			term(literal("missing")),
		);
		for (const reading of ["casedb", "search"] as const) {
			const value = compileExpression(expression, makeCtx(db, { reading }));
			const result = await db
				.selectNoFrom(value.as("value"))
				.executeTakeFirstOrThrow();
			expect(result.value).toBe(reading === "casedb" ? "near" : "exact");
		}
	});

	test("keeps numeric and quoted switch cases distinct without a form binding", async ({
		db,
	}) => {
		const expression = switchExpr(
			term(literal("01")),
			[
				switchCase(literal("1"), term(literal("quoted"))),
				switchCase(qualifiedLiteral(1, "text"), term(literal("number"))),
			],
			term(literal("missing")),
		);
		const value = compileExpression(
			expression,
			makeCtx(db, { reading: "casedb" }),
		);
		const result = await db
			.selectNoFrom(value.as("value"))
			.executeTakeFirstOrThrow();
		expect(result.value).toBe("number");
	});

	test("retains the result type of a null switch discriminator", async ({
		db,
	}) => {
		for (const value of [1, 1.5]) {
			const expression = switchExpr(
				term(literal(null)),
				[switchCase(literal("x"), term(literal(value)))],
				term(literal(null)),
			);
			const selected = compileExpression(expression, makeCtx(db));
			const expectedType = value === 1 ? "integer" : "numeric";
			const standalone = await sql`
				SELECT ${selected} AS value, pg_typeof(${selected})::text AS type
			`.execute(db);
			expect(standalone.rows).toEqual([{ value: null, type: expectedType }]);
			const fallback = compileExpression(
				coalesce(expression, term(literal(7))),
				makeCtx(db),
			);
			const nested = await sql`
				SELECT CAST(${fallback} AS text) AS value,
				pg_typeof(${fallback})::text AS type
			`.execute(db);
			expect(nested.rows).toEqual([{ value: "7", type: expectedType }]);
		}
	});

	test("executes a ten-value numeric fallback chain with ordinary bind counts", async ({
		db,
	}) => {
		const ids = Array.from({ length: 10 }, (_, index) =>
			testUuid(`fallback-chain-${index}`),
		);
		const last = ids[ids.length - 1];
		for (const type of ["int", "decimal"] as const) {
			const fields = new Map(ids.map((id) => [id, "1"]));
			const ctx = makeCtx(db, {
				formFieldTypes: new Map(ids.map((id) => [id, type])),
				bindings: { formFields: fields },
			});
			const expression = coalesce(
				term(formField(ids[0])),
				term(formField(ids[1])),
				...ids.slice(2).map((id) => term(formField(id))),
			);
			const read = () =>
				db
					.selectNoFrom(compileExpression(expression, ctx).as("value"))
					.executeTakeFirstOrThrow();
			expect(await read()).toEqual({ value: "1" });
			for (const id of ids) fields.set(id, "");
			fields.set(last, type === "int" ? "7" : "7.5");
			expect(await read()).toEqual({ value: type === "int" ? "7" : "7.5" });
			fields.set(last, "");
			expect(await read()).toEqual({ value: null });
		}
	});

	test("executes a switch relation-count discriminator once", async ({
		db,
	}) => {
		const children = [
			testUuid("switch-child-one"),
			testUuid("switch-child-two"),
		];
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: HOUSEHOLD_CASE_ID,
					case_type: "household",
					app_id: APP_ID,
					project_id: OWNER_ID,
				}),
				...children.map((case_id) =>
					makeCaseRow({
						case_id,
						case_type: "patient",
						app_id: APP_ID,
						project_id: OWNER_ID,
					}),
				),
			])
			.execute();
		await db
			.insertInto("case_indices")
			.values(
				children.map((case_id) => ({
					case_id,
					ancestor_id: HOUSEHOLD_CASE_ID,
					target_case_type: "household",
					identifier: "parent",
					relationship: "child",
					depth: 1,
				})),
			)
			.execute();
		const expression = switchExpr(
			count(subcasePath("parent", "patient")),
			[
				switchCase(literal(0), arith("+", term(literal(0)), term(literal(1)))),
				...[1, 2].map((value) =>
					switchCase(
						literal(value),
						arith("+", term(literal(value)), term(literal(1))),
					),
				),
			],
			term(literal(0)),
		);
		const value = compileExpression(
			expression,
			makeCtx(db, { currentCaseType: "household" }),
		);
		const query = db
			.selectFrom("cases as c")
			.where("c.app_id", "=", APP_ID)
			.where("c.project_id", "=", OWNER_ID)
			.where("c.case_id", "=", HOUSEHOLD_CASE_ID)
			.select(value.as("value"));
		expect(await query.executeTakeFirstOrThrow()).toEqual({ value: "3" });
		const result = await sql<{
			"QUERY PLAN": [{ Plan: Record<string, unknown> }];
		}>`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`.execute(db);
		const aggregates: Record<string, unknown>[] = [];
		const visit = (node: Record<string, unknown>) => {
			if (node["Node Type"] === "Aggregate") aggregates.push(node);
			for (const child of (node.Plans ?? []) as Record<string, unknown>[])
				visit(child);
		};
		visit(result.rows[0]["QUERY PLAN"][0].Plan);
		expect(aggregates).toHaveLength(1);
		expect(aggregates[0]["Actual Loops"]).toBe(1);
	});

	for (const kind of ["if", "switch", "coalesce"] as const) {
		test(`evaluates arithmetic only in the selected ${kind} branch`, async ({
			db,
			pgClient,
		}) => {
			await db
				.insertInto("cases")
				.values(
					makeCaseRow({
						case_id: PATIENT_CASE_ID,
						case_type: "patient",
						app_id: APP_ID,
						project_id: OWNER_ID,
						properties: JSON.stringify({ nickname: "skip", age: 15 }),
					}),
				)
				.execute();
			const volume = testUuid("row-branch-volume");
			const duration = testUuid("row-branch-duration");
			for (const type of ["int", "decimal"] as const) {
				const fields = new Map([
					[volume, ""],
					[duration, ""],
				]);
				const ctx = makeCtx(db, {
					formFieldTypes: new Map([
						[volume, type],
						[duration, type],
					]),
					bindings: { formFields: fields },
				});
				const arithmetic = arith(
					"div",
					arith("*", term(literal(60)), term(formField(volume))),
					term(formField(duration)),
				);
				const expression =
					kind === "if"
						? ifExpr(
								eq(prop("patient", "nickname"), literal("run")),
								arithmetic,
								term(formField(volume)),
							)
						: kind === "switch"
							? switchExpr(
									term(prop("patient", "nickname")),
									[switchCase(literal("run"), arithmetic)],
									term(formField(volume)),
								)
							: coalesce(term(prop("patient", "age")), arithmetic);
				const read = async () => {
					const value = compileExpression(expression, ctx);
					return db
						.selectFrom("cases as c")
						.where("c.app_id", "=", APP_ID)
						.where("c.project_id", "=", OWNER_ID)
						.where("c.case_id", "=", PATIENT_CASE_ID)
						.select([
							value.as("value"),
							sql<string>`pg_typeof(${value})::text`.as("type"),
						])
						.executeTakeFirstOrThrow();
				};
				const setProperties = async (properties: Record<string, unknown>) => {
					await db
						.updateTable("cases")
						.set({ properties: JSON.stringify(properties) })
						.where("case_id", "=", PATIENT_CASE_ID)
						.execute();
				};
				const expectError = async (code: string) => {
					await pgClient.query("SAVEPOINT expected_arithmetic_error");
					try {
						await expect(read()).rejects.toMatchObject({ code });
					} finally {
						await pgClient.query(
							"ROLLBACK TO SAVEPOINT expected_arithmetic_error",
						);
						await pgClient.query("RELEASE SAVEPOINT expected_arithmetic_error");
					}
				};

				await setProperties({ nickname: "skip", age: 15 });
				const skipped = await read();
				expect(skipped.type).toBe("numeric");
				expect(skipped.value).toBe(kind === "coalesce" ? "15" : null);

				fields.set(volume, "0");
				await setProperties({ nickname: "skip", age: 0 });
				expect(await read()).toEqual({ value: "0", type: "numeric" });

				if (kind !== "coalesce") {
					fields.set(volume, "5");
					await setProperties({ age: 15 });
					expect(await read()).toEqual({ value: "5", type: "numeric" });
				}

				await setProperties({ nickname: "run" });
				fields.set(volume, type === "int" ? "7" : "7.5");
				fields.set(duration, "30");
				const selected = await read();
				expect(selected.type).toBe("numeric");
				expect(Number(selected.value)).toBe(type === "int" ? 14 : 15);

				// The selected branch divides by zero as Core does
				// (`XPathArithExpr.java::evalRaw`): an infinity, and NaN (null in
				// SQL) for zero by zero, where an unselected branch would give the
				// fallback.
				fields.set(duration, "0");
				expect(await read()).toEqual({ value: "Infinity", type: "numeric" });
				fields.set(volume, "0");
				expect(await read()).toEqual({ value: null, type: "numeric" });
				fields.set(volume, "");
				fields.set(duration, "");
				await expectError("22P02");
			}
		});
	}
});

// ---------------------------------------------------------------
// `today` / `now` constants
// ---------------------------------------------------------------

describe("compileExpression — round-trip — today / now", () => {
	test("today follows the viewer's calendar across midnight, independent of the database zone", async ({
		db,
	}) => {
		for (const sessionZone of ["UTC", "America/Los_Angeles"]) {
			await sql`select set_config('TimeZone', ${sessionZone}, true)`.execute(
				db,
			);
			const { rows: clock } = await sql<{
				instant: Date;
			}>`select now() as instant`.execute(db);
			const instant = clock[0].instant;
			// These two viewer zones are 25 hours apart, so at least one
			// disagrees with UTC at every time of day, without a clock mock.
			// A fixed offset is the worker's zone too; no zone is UTC. A zone
			// no reader can read refuses (`viewerTimeZone.postgres.test.ts`).
			for (const viewerZone of [
				"Pacific/Kiritimati",
				"Pacific/Pago_Pago",
				undefined,
				"+05:30",
			]) {
				const validZone = viewerZone ?? "UTC";
				const parts = new Intl.DateTimeFormat("en-US", {
					timeZone: validZone,
					year: "numeric",
					month: "2-digit",
					day: "2-digit",
				}).formatToParts(instant);
				const part = (name: string) =>
					parts.find((item) => item.type === name)?.value;
				const expected = `${part("year")}-${part("month")}-${part("day")}`;
				const expr = compileExpression(
					today(),
					makeCtx(db, {
						bindings: { viewerTimeZone: viewerZone },
					}),
				);
				const { rows } = await sql<{
					day: string;
					overdue: boolean;
					type: string;
				}>`
					select cast(${expr} as text) as day,
					cast(${expected} as date) < ${expr} as overdue,
					pg_typeof(${expr})::text as type
				`.execute(db);
				expect(rows).toEqual([{ day: expected, overdue: false, type: "date" }]);
			}
		}
	});

	test("now resolves to the current timestamp", async ({ db }) => {
		// `now()` returns `timestamptz`; the comparison `now() <=
		// CURRENT_TIMESTAMP + 1s` rules out a constant-folded
		// regression that returned a fixed clock value.
		const expr = compileExpression(now(), makeCtx(db));
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(
				sql<boolean>`${expr} <= current_timestamp + interval '1 second' and ${expr} >= current_timestamp - interval '1 second'`.as(
					"in_window",
				),
			)
			.execute();
		expect(rows).toEqual([{ in_window: true }]);
	});
});

// ---------------------------------------------------------------
// Coercion arms
// ---------------------------------------------------------------

describe("compileExpression — round-trip — coercion arms", () => {
	test("date-coerce parses a wire string into a date", async ({ db }) => {
		const expr = compileExpression(
			dateCoerce(term(literal("2026-01-01"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<boolean>`${expr} = date '2026-01-01'`.as("matches"))
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("datetime-coerce parses a wire string into a timestamptz", async ({
		db,
	}) => {
		const expr = compileExpression(
			datetimeCoerce(term(literal("2026-01-01T12:00:00Z"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(
				sql<boolean>`${expr} = timestamptz '2026-01-01 12:00:00+00'`.as(
					"matches",
				),
			)
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("datetime-coerce treats a date-only value as UTC midnight in a non-UTC session", async ({
		db,
		pgClient,
	}) => {
		// CCHQ's CSQL `datetime('2026-01-01')` is explicitly UTC. A bare
		// Postgres text→timestamptz cast would instead use this session zone
		// and shift the instant to 08:00Z.
		await pgClient.query("SET LOCAL TIME ZONE 'America/Los_Angeles'");
		const expr = compileExpression(
			datetimeCoerce(term(literal("2026-01-01"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(
				sql<boolean>`${expr} = timestamptz '2026-01-01 00:00:00+00'`.as(
					"matches",
				),
			)
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("datetime-coerce treats a naive datetime-with-time as UTC in a non-UTC session", async ({
		db,
		pgClient,
	}) => {
		// CCHQ resolves a zone-less datetime on its UTC servers; the bare
		// `timestamptz` cast this arm previously fell to would instead read
		// 20:00 as Los Angeles wall time and shift the instant to 04:00Z.
		await pgClient.query("SET LOCAL TIME ZONE 'America/Los_Angeles'");
		const expr = compileExpression(
			datetimeCoerce(term(literal("2026-01-01 20:00:00"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(
				sql<boolean>`${expr} = timestamptz '2026-01-01 20:00:00+00'`.as(
					"matches",
				),
			)
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("datetime-coerce uses the HQ grammar for non-padded naive dates and clocks", async ({
		db,
		pgClient,
	}) => {
		// HQ's datetime parser accepts a non-padded clock or a datetime
		// with non-padded date components. It refuses a non-padded date
		// alone and a doubled date/time separator.
		await pgClient.query("SET LOCAL TIME ZONE 'America/Los_Angeles'");
		const spellings: ReadonlyArray<[spelling: string, expected: string]> = [
			["2026-01-01 20:00", "2026-01-01 20:00:00+00"],
			["2026-01-01 8:00:00", "2026-01-01 08:00:00+00"],
			["2026-1-1T20:0:0", "2026-01-01 20:00:00+00"],
		];
		for (const [spelling, expected] of spellings) {
			const expr = compileExpression(
				datetimeCoerce(term(literal(spelling))),
				makeCtx(db),
			);
			const rows = await db
				.selectFrom(sql`(values (1))`.as("v"))
				.select(
					sql<boolean>`${expr} = timestamptz ${sql.lit(expected)}`.as(
						"matches",
					),
				)
				.execute();
			expect(rows, spelling).toEqual([{ matches: true }]);
		}
		for (const spelling of ["2026-1-1", "2026-01-01  20:00:00"])
			expect(() =>
				compileExpression(datetimeCoerce(term(literal(spelling))), makeCtx(db)),
			).toThrow(
				expect.objectContaining({
					reason: expect.objectContaining({ kind: "query-value-invalid" }),
				}),
			);
	});

	test("a naive datetime literal is UTC in a non-UTC session", async ({
		db,
		pgClient,
	}) => {
		// The `data_type: "datetime"` literal cast shares CSQL's naive→UTC
		// contract; the decision is static because the value is known at
		// compile time.
		await pgClient.query("SET LOCAL TIME ZONE 'America/Los_Angeles'");
		const expr = compileExpression(
			term(datetimeLiteral("2026-01-01T20:00:00")),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(
				sql<boolean>`${expr} = timestamptz '2026-01-01 20:00:00+00'`.as(
					"matches",
				),
			)
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("datetime-coerce preserves an explicit datetime offset in a non-UTC session", async ({
		db,
		pgClient,
	}) => {
		await pgClient.query("SET LOCAL TIME ZONE 'America/Los_Angeles'");
		const expr = compileExpression(
			datetimeCoerce(term(literal("2026-01-01T12:00:00-05:00"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(
				sql<boolean>`${expr} = timestamptz '2026-01-01 17:00:00+00'`.as(
					"matches",
				),
			)
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("date-coerce over a date-shaped operand is identity", async ({ db }) => {
		// The redundant-but-sound shape derived property typing keeps
		// legal: an explicit coerce around a value that's already a
		// date. `date::date` is identity in Postgres, matching the
		// on-device evaluator (JavaRosa `date()` of a date is itself).
		const expr = compileExpression(
			dateCoerce(dateCoerce(term(literal("2026-01-01")))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<boolean>`${expr} = date '2026-01-01'`.as("matches"))
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("datetime-coerce over a datetime-shaped operand is identity", async ({
		db,
	}) => {
		const expr = compileExpression(
			datetimeCoerce(datetimeCoerce(term(literal("2026-01-01T12:00:00Z")))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(
				sql<boolean>`${expr} = timestamptz '2026-01-01 12:00:00+00'`.as(
					"matches",
				),
			)
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("date-coerce over a datetime-shaped operand truncates to the date", async ({
		db,
	}) => {
		// `timestamptz::date` truncates time-of-day. The on-device arm
		// agrees observationally: JavaRosa comparisons coerce every
		// date to whole days (`XPathCmpExpr` → `FunctionUtils::
		// toNumeric` → `DateUtils::daysSinceEpoch`), so a device
		// filter comparing this coercion sees the same day-granular
		// value Postgres computes here. The expected side re-runs the
		// same cast in the same session (a `timestamptz → date`
		// truncation is session-time-zone-relative, so a calendar-day
		// literal would flip on far-east-of-UTC servers); the
		// assertion still proves the compiled expression parses,
		// yields a DATE, and equals the truncation.
		const expr = compileExpression(
			dateCoerce(datetimeCoerce(term(literal("2026-01-01T12:00:00Z")))),
			makeCtx(db, { reading: "casedb" }),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(
				sql<boolean>`${expr} = (timestamptz '2026-01-01 12:00:00+00')::date`.as(
					"matches",
				),
			)
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("date-coerce of a date and time is the viewer's day of the moment where a device reads it, and rejects that input to HQ's date()", async ({
		db,
	}) => {
		// A device reads the stored text in its own date and clock before
		// `date()` parses it (`instant.ts::deviceInstantText`), so 03:30 UTC on
		// 2 January is 1 January in New York and 2 January in Kolkata. HQ applies the date-only parser to
		// that written instant string and refuses it.
		const day = async (overrides: Partial<ExpressionCompileContext>) => {
			const compiled = compileExpression(
				dateCoerce(term(datetimeLiteral("2026-01-02T03:30:00Z"))),
				makeCtx(db, overrides),
			);
			const rows = await db
				.selectFrom(sql`(values (1))`.as("v"))
				.select(sql<string>`(${compiled})::text`.as("day"))
				.execute();
			return rows[0]?.day;
		};
		expect(
			await day({
				reading: "casedb",
				bindings: { viewerTimeZone: "America/New_York" },
			}),
		).toBe("2026-01-01");
		expect(
			await day({
				reading: "casedb",
				bindings: { viewerTimeZone: "Asia/Kolkata" },
			}),
		).toBe("2026-01-02");
		await expect(
			day({
				reading: "search",
				bindings: { viewerTimeZone: "America/New_York" },
			}),
		).rejects.toMatchObject({ reason: { kind: "query-value-invalid" } });
	});

	test("double casts a numeric string to numeric", async ({ db }) => {
		// `42.5::numeric > 42` rules out a regression that emitted
		// `::int` (which would truncate) or `::text` (which would
		// fail at the comparison operator).
		const expr = compileExpression(double(term(literal("42.5"))), makeCtx(db));
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<boolean>`${expr} = 42.5`.as("matches"))
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});
});

// ---------------------------------------------------------------
// `arith` arm — every op
// ---------------------------------------------------------------
//
// Each op resolves to a known numeric value. A regression that
// swapped `*` for `+` would surface immediately because the
// expected value differs.

describe("compileExpression — epoch numbers, positions and conditions as values", () => {
	test("datetime-coerce of a number is that many days of elapsed time after the UTC epoch, in every reading and session zone", async ({
		db,
		pgClient,
	}) => {
		// Hours, not '1 day': a day interval would follow the session zone's
		// daylight saving, and HQ adds `timedelta(days=n)` to the UTC epoch.
		for (const zone of ["America/New_York", "Pacific/Kiritimati"]) {
			await pgClient.query(`SET LOCAL TIME ZONE '${zone}'`);
			for (const reading of ["casedb", "results", "search"] as const) {
				const expr = compileExpression(
					datetimeCoerce(term(literal(20453.5))),
					makeCtx(db, {
						reading,
						bindings: { viewerTimeZone: "Asia/Kolkata" },
					}),
				);
				const rows = await db
					.selectFrom(sql`(values (1))`.as("v"))
					.select(
						sql<boolean>`${expr} = timestamptz '2025-12-31 12:00:00+00'`.as(
							"matches",
						),
					)
					.execute();
				expect(rows, `${zone} ${reading}`).toEqual([{ matches: true }]);
			}
		}
	});

	test("here reads the bound position as one text parameter, and '' before a fix", async ({
		db,
	}) => {
		for (const [viewerLocation, expected] of [
			["42.3736 -71.1097 0.0 12.0", "42.3736 -71.1097 0.0 12.0"],
			// Preview's two-value browser spelling, Java's E-notation kept.
			["5.0E-4 -0.187", "5.0E-4 -0.187"],
			// Never interpolated: a quote is data, not SQL.
			["1' or '1'='1", "1' or '1'='1"],
			[null, ""],
			[undefined, ""],
		] as const) {
			const expr = compileExpression(
				{ kind: "here" },
				makeCtx(db, {
					bindings: viewerLocation === undefined ? {} : { viewerLocation },
				}),
			);
			const row = await db
				.selectFrom(sql`(values (1))`.as("v"))
				.select([
					expr.as("value"),
					sql<string>`pg_typeof(${expr})::text`.as("type"),
				])
				.executeTakeFirstOrThrow();
			expect(row, String(viewerLocation)).toEqual({
				value: expected,
				type: "text",
			});
		}
	});

	test("a condition read as a value is false, never blank, for a row that lacks the property", async ({
		db,
	}) => {
		await db
			.insertInto("cases")
			.values(
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({}),
				}),
			)
			.execute();
		const alice = eq(prop("patient", "nickname"), literal("Alice"));
		const row = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select([
				compileExpression(alice, makeCtx(db)).as("isAlice"),
				compileExpression(
					gt(prop("patient", "age"), literal(18)),
					makeCtx(db),
				).as("isAdult"),
			])
			.executeTakeFirstOrThrow();
		expect(row).toEqual({ isAlice: false, isAdult: false });
	});
});

describe("compileExpression — arithmetic", () => {
	test("bound numeric answers keep declared types for all operators", async ({
		db,
	}) => {
		const left = testUuid("arithmetic-left");
		const right = testUuid("arithmetic-right");
		for (const [type, a, b, quotient, remainder] of [
			["int", "10", "3", 3, 1],
			["int", "-10", "3", -3, -1],
			["int", "10", "-3", -3, 1],
			["int", "-10", "-3", 3, -1],
			["int", "2147483648", "3", 715827882, 2],
			["decimal", "10", "3", 3, 1],
			["decimal", "10.5", "3", 3, 1.5],
		] as const) {
			const ctx = {
				...makeCtx(db),
				formFieldTypes: new Map([
					[left, type],
					[right, "int" as const],
				]),
				bindings: {
					formFields: new Map([
						[left, a],
						[right, b],
					]),
				},
			};
			for (const [op, expected] of [
				["quotient", quotient],
				["div", Number(a) / Number(b)],
				["mod", remainder],
				["+", Number(a) + Number(b)],
				["-", Number(a) - Number(b)],
				["*", Number(a) * Number(b)],
			] as const) {
				const expression = arith(
					op,
					term(formField(left)),
					term(formField(right)),
				);
				const row = await db
					.selectNoFrom(compileExpression(expression, ctx).as("value"))
					.executeTakeFirstOrThrow();
				expect(typeof row.value).not.toBe("boolean");
				expect(Number(row.value)).toBe(expected);
			}
		}
	});
	test("evaluates literals with real division and explicit integer quotient", async ({
		db,
	}) => {
		const cases: ReadonlyArray<[DomainExpression, number | null]> = [
			[arith("+", term(literal(10)), term(literal(3))), 13],
			[arith("-", term(literal(10)), term(literal(3))), 7],
			[arith("*", term(literal(10)), term(literal(3))), 30],
			[arith("div", term(literal(10)), term(literal(3))), 10 / 3],
			[arith("quotient", term(literal(10)), term(literal(3))), 3],
			[arith("mod", term(literal(10)), term(literal(3))), 1],
			[arith("div", term(literal(10.5)), term(literal(3))), 3.5],
			[
				arith("div", term(literal(2147483648)), term(literal(3))),
				2147483648 / 3,
			],
			[
				arith("quotient", term(literal(2147483648)), term(literal(3))),
				715827882,
			],
			[
				arith("div", term(qualifiedLiteral(10, "decimal")), term(literal(3))),
				10 / 3,
			],
			[arith("+", term(literal(10)), term(literal(0.5))), 10.5],
			[arith("-", term(literal(-2147483649)), term(literal(1))), -2147483650],
			[arith("+", term(literal(2147483648)), term(literal(1))), 2147483649],
			[
				arith(
					"*",
					arith("+", term(literal(2)), term(literal(3))),
					term(literal(4)),
				),
				20,
			],
			[
				arith(
					"-",
					term(literal(10)),
					arith("-", term(literal(5)), term(literal(2))),
				),
				7,
			],
			[
				arith(
					"+",
					coalesce(term(literal(null)), term(literal(2))),
					term(literal(3)),
				),
				5,
			],
			[arith("+", term(literal(null)), term(literal(1))), null],
		];
		for (const [expression, expected] of cases) {
			const row = await db
				.selectNoFrom(compileExpression(expression, makeCtx(db)).as("value"))
				.executeTakeFirstOrThrow();
			expect(
				row.value === null ? null : Number(row.value),
				JSON.stringify(expression),
			).toBe(expected);
		}
	});
});

// ---------------------------------------------------------------
// `concat` arm
// ---------------------------------------------------------------

describe("compileExpression — round-trip — concat arm", () => {
	test("single bare literal part executes with an inferred text parameter type", async ({
		db,
	}) => {
		// This is the exact default shape authored by Combined text before the
		// user fills its first part. PostgreSQL cannot infer the type of a lone
		// prepared parameter in `concat($1)`; the compiler must emit the AST's
		// declared per-part text cast rather than requiring UI-authored literals
		// to carry a redundant data_type annotation.
		const expr = compileExpression(concat(term(literal(""))), makeCtx(db));
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();

		expect(rows).toEqual([{ v: "" }]);
	});

	test("concat joins string parts in order", async ({ db }) => {
		const expr = compileExpression(
			concat(
				term(literal("Hello, ")),
				term(literal("World")),
				term(literal("!")),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("Hello, World!");
	});

	test("concat treats SQL NULL parts as empty (Postgres `concat()` semantic)", async ({
		db,
	}) => {
		// Insert a row with `name` ABSENT from the JSONB document.
		// `properties->>'nickname'` returns SQL `NULL`; Postgres's
		// `concat(...)` coerces that to empty string. A regression to
		// `||` (NULL-propagating string concatenation) would return
		// `NULL` and the assertion below would fail.
		await db
			.insertInto("cases")
			.values(
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({}),
				}),
			)
			.execute();

		const expr = compileExpression(
			concat(
				term(literal("[")),
				term(prop("patient", "nickname")),
				term(literal("]")),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("[]");
	});
});

// ---------------------------------------------------------------
// `coalesce` arm
// ---------------------------------------------------------------

describe("compileExpression — round-trip — coalesce arm", () => {
	test("blank values, literals and computed values agree with form evaluation", async ({
		db,
	}) => {
		for (const [value, fallback, blank] of [
			[null, "fallback", true],
			["", "fallback", true],
			[" ", "fallback", false],
			["text", "fallback", false],
			[0, 4, false],
			[false, true, false],
		] as const) {
			const ctx = makeCtx(db);
			const valueExpression = term(literal(value));
			const predicate = isBlank(valueExpression);
			expect(
				inferRecordQuery(predicate, recordQueryContextFor(ctx), "condition")
					.errors,
			).toEqual([]);
			const expression = compileExpression(
				coalesce(valueExpression, term(literal(fallback))),
				ctx,
			);
			const condition = compilePredicate(predicate, ctx);
			const rows = await db
				.selectNoFrom([
					expression.as("value"),
					sql<boolean>`${condition}`.as("blank"),
				])
				.execute();
			expect(rows).toEqual([{ value: blank ? fallback : value, blank }]);
			const formContext = EMPTY_PREVIEW_CONTEXT;
			expect(
				evaluate(
					serializeWire(
						toWire(predicate, {
							target: "xform",
							types: formPredicateContext(predicate),
						}),
						{
							target: "xform",
							constraint: false,
						},
					).text,
					formContext,
				),
			).toBe(blank);
			const source =
				value === null
					? "''"
					: typeof value === "string"
						? `'${value}'`
						: typeof value === "boolean"
							? `${value}()`
							: String(value);
			expect(evaluate(`is-blank(${source})`, formContext)).toBe(blank);
			expect(evaluate(`coalesce(${source}, '${fallback}')`, formContext)).toBe(
				blank ? fallback : value,
			);
		}
	});

	test("coalesce skips stored and computed empty strings", async ({ db }) => {
		await db
			.insertInto("cases")
			.values(
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ nickname: "" }),
				}),
			)
			.execute();
		const expression = compileExpression(
			coalesce(
				term(prop("patient", "nickname")),
				concat(term(literal(""))),
				term(literal("fallback")),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select(expression.as("value"))
			.execute();
		expect(rows).toEqual([{ value: "fallback" }]);
	});

	test("coalesce returns the first non-null value", async ({ db }) => {
		await db
			.insertInto("cases")
			.values(
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					// `name` ABSENT → null in SQL; coalesce should pick
					// the fallback literal.
					properties: JSON.stringify({}),
				}),
			)
			.execute();

		const expr = compileExpression(
			coalesce(term(prop("patient", "nickname")), term(literal("default"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("default");
	});

	test("coalesce returns the first value when it is non-null", async ({
		db,
	}) => {
		await db
			.insertInto("cases")
			.values(
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ nickname: "Alice" }),
				}),
			)
			.execute();

		const expr = compileExpression(
			coalesce(term(prop("patient", "nickname")), term(literal("default"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("Alice");
	});
});

// ---------------------------------------------------------------
// `format-date` arm
// ---------------------------------------------------------------

describe("compileExpression — round-trip — format-date arm", () => {
	// Shared fixture datetime — every preset test runs against the
	// same wall-clock instant so per-preset rendering can be compared
	// against a single expected calendar date (Saturday, 2 May 2026).
	const FIXTURE_DATETIME = "2026-05-02T12:00:00Z";

	test("format-date renders the iso preset", async ({ db }) => {
		// `iso` → `YYYY-MM-DD` per the compiler's preset map.
		const expr = compileExpression(
			formatDate(datetimeCoerce(term(literal(FIXTURE_DATETIME))), "iso"),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("2026-05-02");
	});

	test("format-date renders the short preset", async ({ db }) => {
		// `short` → `MM/DD/YYYY` (locale-default short form, US
		// month/day/year ordering, slash separator). The fixture
		// datetime falls on May 2, 2026 — the rendered string is
		// the calendar-date interpretation of the timestamptz in
		// UTC (Postgres's `to_char` honors the session timezone;
		// the harness boots in UTC so the day boundary matches the
		// wire string's day component).
		const expr = compileExpression(
			formatDate(datetimeCoerce(term(literal(FIXTURE_DATETIME))), "short"),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("05/02/2026");
	});

	test("format-date renders the long preset", async ({ db }) => {
		// `long` → `FMMonth FMDD, YYYY`. `FMMonth` strips Postgres's
		// fixed-width month-name fill spaces (bare `Month` would
		// return `"May       "` filled out to 9 chars); `FMDD`
		// strips the day-of-month leading zero.
		const expr = compileExpression(
			formatDate(datetimeCoerce(term(literal(FIXTURE_DATETIME))), "long"),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("May 2, 2026");
	});

	test("a custom JavaRosa pattern renders identically in Preview and Postgres", async ({
		db,
		pgClient,
	}) => {
		await pgClient.query("SET LOCAL TIME ZONE 'UTC'");
		const customDatetime = "2026-08-05T03:04:05.123Z";
		const pattern =
			"%Y|%y|%m|%n|%B|%b|%d|%e|%H|%h|%M|%S|%3|%A|%a|%w|%Z|%%|Day DD";
		const expr = compileExpression(
			formatDate(datetimeCoerce(term(literal(customDatetime))), pattern),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		const previousTimeZone = process.env.TZ;
		process.env.TZ = "UTC";
		try {
			const previewValue = evaluate(
				`format-date('${customDatetime}', '${pattern}')`,
				EMPTY_PREVIEW_CONTEXT,
			);
			expect(rows[0].v).toBe(previewValue);
			expect(rows[0].v).toBe(
				"2026|26|08|8|August|Aug|05|5|03|3|04|05|123|Wednesday|Wed|3|Z|%|Day DD",
			);
		} finally {
			if (previousTimeZone === undefined) {
				delete process.env.TZ;
			} else {
				process.env.TZ = previousTimeZone;
			}
		}
	});

	test("format-date renders viewer-zone wall time, independent of the session zone", async ({
		db,
		pgClient,
	}) => {
		// 12:00Z on 2 May 2026 is 05:00 in Los Angeles (PDT, UTC-7). The
		// session zone is deliberately somewhere else entirely — rendering
		// must read the viewer binding, never the connection `TimeZone`.
		await pgClient.query("SET LOCAL TIME ZONE 'Asia/Tokyo'");
		const expr = compileExpression(
			formatDate(
				datetimeCoerce(term(literal(FIXTURE_DATETIME))),
				"%Y-%m-%d %H:%M %Z",
			),
			makeCtx(db, {
				bindings: { viewerTimeZone: "America/Los_Angeles" },
			}),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("2026-05-02 05:00 -07");
	});

	test("format-date reads a naive stored value as viewer wall time (stable round-trip)", async ({
		db,
		pgClient,
	}) => {
		// A zone-less stored string means wall time on the device; parsing
		// AND rendering in the viewer zone keeps it stable (09:30 in,
		// 09:30 out) instead of shifting by session-vs-viewer offsets.
		await pgClient.query("SET LOCAL TIME ZONE 'Asia/Tokyo'");
		const expr = compileExpression(
			formatDate(term(literal("2026-05-02 09:30:00")), "%H:%M"),
			makeCtx(db, {
				bindings: { viewerTimeZone: "America/Los_Angeles" },
			}),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("09:30");
	});

	test("format-date falls back to UTC when no viewer timezone is bound", async ({
		db,
		pgClient,
	}) => {
		await pgClient.query("SET LOCAL TIME ZONE 'Asia/Tokyo'");
		const expr = compileExpression(
			formatDate(datetimeCoerce(term(literal(FIXTURE_DATETIME))), "%H:%M %Z"),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("12:00 Z");
	});

	test("format-date refuses a viewer time zone Preview cannot read, with Preview's words", ({
		db,
	}) => {
		expect(() =>
			compileExpression(
				formatDate(datetimeCoerce(term(literal(FIXTURE_DATETIME))), "%H:%M"),
				makeCtx(db, { bindings: { viewerTimeZone: "Not/AZone" } }),
			),
		).toThrow(unknownDeviceTimeZoneMessage("Not/AZone"));
	});

	test("format-date reads an offset viewer time zone east of UTC, as Preview does", async ({
		db,
	}) => {
		// Postgres `timezone(...)` reads a bare "+05:30" with the POSIX sign
		// (5½ hours WEST, 06:30). The worker's browser means 5½ hours east.
		const expr = compileExpression(
			formatDate(datetimeCoerce(term(literal(FIXTURE_DATETIME))), "%H:%M %Z"),
			makeCtx(db, { bindings: { viewerTimeZone: "+05:30" } }),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("17:30 +05:30");
	});

	test("format-date renders a half-hour viewer zone with the paired %Z offset", async ({
		db,
		pgClient,
	}) => {
		await pgClient.query("SET LOCAL TIME ZONE 'Asia/Tokyo'");
		const expr = compileExpression(
			formatDate(datetimeCoerce(term(literal(FIXTURE_DATETIME))), "%H:%M %Z"),
			makeCtx(db, { bindings: { viewerTimeZone: "Asia/Kolkata" } }),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("17:30 +05:30");
	});

	// Java's zone history begins at 1900-01-01T00:00Z, and a device reads every
	// earlier instant at the zone's standard offset where Postgres's tzdb reads
	// local mean time. The expected text is Core's, from the date parity rows
	// `CoreDateParityRuntimeTest` holds Core to in each zone.
	test("format-date reads a case's date and time either side of 1900 as a device does", async ({
		db,
		pgClient,
	}) => {
		const cases = [
			{
				id: "cutoff-before-clock",
				caseId: "30000000-0000-0000-0000-0000000000a1",
				value: "1899-12-31T23:59:59Z",
			},
			{
				id: "cutoff-after-clock",
				caseId: "30000000-0000-0000-0000-0000000000a2",
				value: "1900-01-01T00:00:01Z",
			},
		];
		await db
			.insertInto("cases")
			.values(
				cases.map(({ caseId, value }) =>
					makeCaseRow({
						case_id: caseId,
						case_type: "patient",
						app_id: APP_ID,
						project_id: OWNER_ID,
						properties: JSON.stringify({ registered_at: value }),
					}),
				),
			)
			.execute();
		for (const { id, caseId } of cases) {
			const expected = coreParityColumns(id);
			for (const [label, zone] of parityZones()) {
				await pgClient.query(
					`SET LOCAL TIME ZONE '${zone === "UTC" ? "Asia/Tokyo" : "UTC"}'`,
				);
				const expr = compileExpression(
					formatDate(
						term(prop("patient", "registered_at")),
						"%Y-%m-%d %H:%M:%S%Z",
					),
					makeCtx(db, {
						reading: "casedb",
						bindings: { viewerTimeZone: zone },
					}),
				);
				const row = await db
					.selectFrom("cases as c")
					.where("c.case_id", "=", caseId)
					.select(sql<string>`${expr}`.as("v"))
					.executeTakeFirstOrThrow();
				expect(row.v, `${id} ${label}`).toBe(expected[label]);
			}
		}
		// The Kolkata reading the review names, spelled out.
		expect(coreParityColumns("cutoff-before-clock").kolkata).toBe(
			"1900-01-01 05:29:59+05:30",
		);
	});

	test("format-date reads a zone-less wall clock at 1900 as java.util.Calendar does", async ({
		db,
		pgClient,
	}) => {
		// The reverse direction: a wall clock with no offset becomes an instant
		// in the viewer's zone. Before the cutoff the zone's standard offset
		// holds; where the cutoff repeats a wall clock (Kolkata's 8m50s,
		// Kiritimati's whole day) the later reading wins.
		await pgClient.query("SET LOCAL TIME ZONE 'Asia/Tokyo'");
		for (const id of [
			"cutoff-cast-kolkata-repeated",
			"cutoff-cast-kiritimati-repeated",
		]) {
			const row = CORE_DATE_PARITY.rows.find(
				(candidate) => candidate.id === id,
			);
			const wall = row?.nodes?.[0]?.value;
			if (wall === undefined)
				throw new Error(`The Core date parity row '${id}' has no wall clock.`);
			const expected = coreParityColumns(id);
			for (const [label, zone] of parityZones()) {
				const expr = compileExpression(
					formatDate(term(literal(wall)), "%Y-%m-%dT%H:%M%Z"),
					makeCtx(db, {
						reading: "casedb",
						bindings: { viewerTimeZone: zone },
					}),
				);
				const rows = await db
					.selectFrom(sql`(values (1))`.as("v"))
					.select(sql<string>`${expr}`.as("v"))
					.execute();
				expect(rows[0].v, `${id} ${label}`).toBe(expected[label]);
			}
		}
	});
});

test("a fresh restore keeps the UTC modification day across historical local offsets", async ({
	db,
	pgClient,
}) => {
	// The date in HQ's restore is 31 December. At this instant, Java's
	// standard offset would give 1 January and tzdb would give 30 December.
	await pgClient.query("SET LOCAL TIME ZONE 'UTC'");
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				case_id: PATIENT_CASE_ID,
				case_type: "patient",
				app_id: APP_ID,
				project_id: OWNER_ID,
				modified_on: new Date("1899-12-31T10:00:00Z"),
			}),
		)
		.execute();
	const expr = compileExpression(
		term(prop("patient", "last_modified")),
		makeCtx(db, {
			reading: "casedb",
			bindings: { viewerTimeZone: "Pacific/Kiritimati" },
		}),
	);
	const row = await db
		.selectFrom("cases as c")
		.where("c.case_id", "=", PATIENT_CASE_ID)
		.select(sql<string>`${expr}::text`.as("v"))
		.executeTakeFirstOrThrow();
	expect(row.v).toBe("1899-12-31");
});

/** The four device zones of the Core date parity table. */
function parityZones(): [CoreDateParityZone, string][] {
	return Object.entries(CORE_DATE_PARITY_ZONES) as [
		CoreDateParityZone,
		string,
	][];
}

/** A Core date parity row's expected text in each zone. */
function coreParityColumns(
	id: string,
): Readonly<Record<CoreDateParityZone, string>> {
	const row = CORE_DATE_PARITY.rows.find((candidate) => candidate.id === id);
	if (row === undefined || !("expect" in row))
		throw new Error(
			`The Core date parity fixture has no row '${id}' with a value.`,
		);
	return row.expect;
}

const EMPTY_PREVIEW_CONTEXT: EvalContext = {
	getValue: () => undefined,
	contextPath: "/data/current",
	position: 1,
};

// ---------------------------------------------------------------
// `date-add` arm — every interval
// ---------------------------------------------------------------

describe("compileExpression — round-trip — date-add arm", () => {
	const intervals: ReadonlyArray<{
		interval: DateAddInterval;
		expectedDelta: string; // Postgres interval literal for the assertion
	}> = [
		{ interval: "seconds", expectedDelta: "1 second" },
		{ interval: "minutes", expectedDelta: "1 minute" },
		{ interval: "hours", expectedDelta: "1 hour" },
		{ interval: "days", expectedDelta: "1 day" },
		{ interval: "weeks", expectedDelta: "1 week" },
		{ interval: "months", expectedDelta: "1 month" },
		{ interval: "years", expectedDelta: "1 year" },
	];

	for (const { interval, expectedDelta } of intervals) {
		test(`date-add adds 1 ${interval} to a base datetime`, async ({ db }) => {
			const base = "2026-05-02T12:00:00Z";
			const expr = compileExpression(
				dateAdd(
					datetimeCoerce(term(literal(base))),
					interval,
					term(literal(1)),
				),
				makeCtx(db),
			);
			const rows = await db
				.selectFrom(sql`(values (1))`.as("v"))
				.select(
					sql<boolean>`${expr} = (timestamptz '${sql.raw(base)}') + interval '${sql.raw(expectedDelta)}'`.as(
						"matches",
					),
				)
				.execute();
			expect(rows).toEqual([{ matches: true }]);
		});
	}

	test("date-add accepts a negative quantity", async ({ db }) => {
		// `-1` quantity through the `arith` quantity slot exercises a
		// negative interval expression. The quantity expression's
		// value is multiplied into the interval literal at the SQL
		// layer.
		const base = "2026-05-02T12:00:00Z";
		const expr = compileExpression(
			dateAdd(datetimeCoerce(term(literal(base))), "days", term(literal(-1))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(
				sql<boolean>`${expr} = (timestamptz '${sql.raw(base)}') - interval '1 day'`.as(
					"matches",
				),
			)
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("date-add keeps a date result and floors a negative fractional day", async ({
		db,
	}) => {
		const expr = compileExpression(
			dateAdd(
				dateCoerce(term(literal("2026-05-02"))),
				"days",
				term(literal(-0.5)),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select([
				sql<boolean>`${expr} = date '2026-05-01'`.as("matches"),
				sql<boolean>`pg_typeof(${expr}) = 'date'::regtype`.as("is_date"),
			])
			.execute();
		expect(rows).toEqual([{ matches: true, is_date: true }]);
	});

	test("date-add preserves a pre-epoch date after a sub-day addition", async ({
		db,
	}) => {
		const expr = compileExpression(
			dateAdd(
				dateCoerce(term(literal("1969-12-31"))),
				"hours",
				term(literal(12)),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<boolean>`${expr} = date '1969-12-31'`.as("matches"))
			.execute();
		expect(rows).toEqual([{ matches: true }]);
	});

	test("date-add keeps a datetime result and its time of day", async ({
		db,
	}) => {
		const expr = compileExpression(
			dateAdd(
				datetimeCoerce(term(literal("2026-05-02T12:30:00Z"))),
				"minutes",
				term(literal(30)),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select([
				sql<boolean>`${expr} = timestamptz '2026-05-02T13:00:00Z'`.as(
					"matches",
				),
				sql<boolean>`pg_typeof(${expr}) = 'timestamp with time zone'::regtype`.as(
					"is_datetime",
				),
			])
			.execute();
		expect(rows).toEqual([{ matches: true, is_datetime: true }]);
	});

	for (const [interval, expected] of [
		["months", "2024-02-29T12:30:00Z"],
		["years", "2025-01-31T12:30:00Z"],
	] as const) {
		test(`date-add accepts an integral decimal runtime binding for ${interval}`, async ({
			db,
		}) => {
			const expr = compileExpression(
				dateAdd(
					datetimeCoerce(term(literal("2024-01-31T12:30:00Z"))),
					interval,
					double(term(input(testUuid("calendar_quantity")))),
				),
				makeCtx(db, {
					bindings: {
						searchInputs: new Map([[testUuid("calendar_quantity"), "1.0"]]),
					},
				}),
			);
			const rows = await db
				.selectFrom(sql`(values (1))`.as("v"))
				.select(
					sql<boolean>`${expr} = timestamptz '${sql.raw(expected)}'`.as(
						"matches",
					),
				)
				.execute();
			expect(rows).toEqual([{ matches: true }]);
		});
	}

	for (const interval of ["months", "years"] as const) {
		test(`date-add rejects a non-integral decimal runtime binding for ${interval}`, async ({
			db,
		}) => {
			const expr = compileExpression(
				dateAdd(
					datetimeCoerce(term(literal("2024-01-31T12:30:00Z"))),
					interval,
					double(term(input(testUuid("calendar_quantity")))),
				),
				makeCtx(db, {
					bindings: {
						searchInputs: new Map([[testUuid("calendar_quantity"), "1.5"]]),
					},
				}),
			);
			await expect(
				db
					.selectFrom(sql`(values (1))`.as("v"))
					.select(expr.as("shifted"))
					.execute(),
			).rejects.toThrow(/invalid input syntax for type integer/i);
		});
	}
});

// ---------------------------------------------------------------
// `count` arm
// ---------------------------------------------------------------

describe("compileExpression — round-trip — count arm", () => {
	test("related counts correlate each row, including filtered and nested counts", async ({
		db,
	}) => {
		const [empty, one, two, childOne, childTwo, childThree] = Array.from(
			{ length: 6 },
			() => crypto.randomUUID(),
		);
		await db
			.insertInto("cases")
			.values([
				...[
					[empty, 0],
					[one, 4],
					[two, 7],
				].map(([id, size]) =>
					makeCaseRow({
						case_id: String(id),
						case_type: "household",
						app_id: APP_ID,
						project_id: OWNER_ID,
						properties: JSON.stringify({ size }),
					}),
				),
				...[
					[childOne, 10],
					[childTwo, 5],
					[childThree, 20],
				].map(([id, age]) =>
					makeCaseRow({
						case_id: String(id),
						case_type: "patient",
						app_id: APP_ID,
						project_id: OWNER_ID,
						properties: JSON.stringify({ age }),
					}),
				),
			])
			.execute();
		await db
			.insertInto("case_indices")
			.values(
				[
					[childOne, one],
					[childTwo, two],
					[childThree, two],
				].map(([child, parent]) => ({
					case_id: child,
					ancestor_id: parent,
					target_case_type: "household",
					identifier: "parent",
					relationship: "child",
					depth: 1,
				})),
			)
			.execute();
		const ctx = makeCtx(db, { currentCaseType: "household" });
		const children = subcasePath("parent", "patient");
		const all = compileExpression(count(children), ctx);
		const older = compileExpression(
			count(children, gt(prop("patient", "age"), literal(9))),
			ctx,
		);
		const nested = compileExpression(
			count(
				children,
				gt(
					count(
						ancestorPath(relationStep("parent", "household")),
						eq(prop("household", "size"), literal(4)),
					),
					literal(0),
				),
			),
			ctx,
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "in", [empty, one, two])
			.select([
				"c.case_id",
				all.as("all"),
				older.as("older"),
				nested.as("nested"),
			])
			.execute();
		expect(
			Object.fromEntries(
				rows.map((row) => [
					row.case_id,
					[Number(row.all), Number(row.older), Number(row.nested)],
				]),
			),
		).toEqual({ [empty]: [0, 0, 0], [one]: [1, 1, 1], [two]: [2, 1, 0] });

		// Reverse the same graph: an unrelated patient's parent must not
		// increase another patient's ancestor count.
		const ancestors = compileExpression(
			count(ancestorPath(relationStep("parent", "household"))),
			makeCtx(db),
		);
		const parentCounts = await db
			.selectFrom("cases as c")
			.where("c.case_id", "in", [childOne, childTwo, childThree])
			.select(ancestors.as("n"))
			.execute();
		expect(parentCounts.map((row) => Number(row.n))).toEqual([1, 1, 1]);

		const [guardianOne, guardianTwo] = [
			crypto.randomUUID(),
			crypto.randomUUID(),
		];
		await db
			.insertInto("cases")
			.values(
				[guardianOne, guardianTwo].map((id) =>
					makeCaseRow({
						case_id: id,
						case_type: "guardian",
						app_id: APP_ID,
						project_id: OWNER_ID,
					}),
				),
			)
			.execute();
		await db
			.insertInto("case_indices")
			.values(
				[
					{
						case_id: childOne,
						ancestor_id: guardianOne,
						target_case_type: "guardian",
					},
					{
						case_id: guardianTwo,
						ancestor_id: childOne,
						target_case_type: "patient",
					},
					{
						case_id: one,
						ancestor_id: guardianOne,
						target_case_type: "guardian",
					},
				].map((edge) => ({
					...edge,
					identifier: "guardian_link",
					relationship: "child",
					depth: 1,
				})),
			)
			.execute();
		const bothDirections = compileExpression(
			count(anyRelationPath("guardian_link", "guardian")),
			makeCtx(db),
		);
		const twoHops = compileExpression(
			count(
				ancestorPath(
					relationStep("parent", "household"),
					relationStep("guardian_link", "guardian"),
				),
			),
			makeCtx(db),
		);
		const walked = await db
			.selectFrom("cases as c")
			.where("c.case_id", "in", [childOne, childTwo])
			.select([
				"c.case_id",
				bothDirections.as("either"),
				twoHops.as("two_hops"),
			])
			.execute();
		expect(
			Object.fromEntries(
				walked.map((row) => [
					row.case_id,
					[Number(row.either), Number(row.two_hops)],
				]),
			),
		).toEqual({ [childOne]: [2, 1], [childTwo]: [0, 0] });
	});

	test("correlated counts retain tenant, hold, relation and device visibility", async ({
		db,
		pgClient,
	}) => {
		const [
			parent,
			otherParent,
			visible,
			sibling,
			held,
			foreignProject,
			foreignApp,
			wrongType,
			wrongIndex,
			transitive,
		] = Array.from({ length: 10 }, () => crypto.randomUUID());
		// These two rows intentionally violate the composite tenant FK to
		// prove each compiler filter independently. They never commit.
		await pgClient.query(
			"SET CONSTRAINTS cases_project_app_tenant_fk DEFERRED",
		);
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: parent,
					case_type: "household",
					app_id: APP_ID,
					project_id: OWNER_ID,
				}),
				makeCaseRow({
					case_id: otherParent,
					case_type: "household",
					app_id: APP_ID,
					project_id: OWNER_ID,
				}),
				...[visible, sibling, held, wrongIndex, transitive].map((id) =>
					makeCaseRow({
						case_id: id,
						case_type: "patient",
						app_id: APP_ID,
						project_id: OWNER_ID,
						owner_id: id === sibling ? "other-worker" : "worker-count",
					}),
				),
				makeCaseRow({
					case_id: foreignProject,
					case_type: "patient",
					app_id: APP_ID,
					project_id: "foreign-project",
				}),
				makeCaseRow({
					case_id: foreignApp,
					case_type: "patient",
					app_id: "foreign-app",
					project_id: OWNER_ID,
				}),
				makeCaseRow({
					case_id: wrongType,
					case_type: "guardian",
					app_id: APP_ID,
					project_id: OWNER_ID,
				}),
			])
			.execute();
		await db
			.insertInto("case_indices")
			.values(
				[
					visible,
					sibling,
					held,
					foreignProject,
					foreignApp,
					wrongType,
					wrongIndex,
					transitive,
				].map((id) => ({
					case_id: id,
					ancestor_id: parent,
					target_case_type: "household",
					identifier: id === wrongIndex ? "guardian" : "parent",
					relationship: "child",
					depth: id === transitive ? 2 : 1,
				})),
			)
			.execute();
		await pgClient.query(
			`INSERT INTO parked_case_values
			(app_id, case_id, case_type, property, original_value, reason, from_type, to_type)
			VALUES ($1, $2, 'patient', 'age', '"unknown"', 'retype', 'text', 'integer')`,
			[APP_ID, held],
		);
		const children = subcasePath("parent", "patient");
		const countAll = compileExpression(
			count(children),
			makeCtx(db, { currentCaseType: "household" }),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "in", [parent, otherParent])
			.select(["c.case_id", countAll.as("n")])
			.execute();
		expect(
			Object.fromEntries(rows.map((row) => [row.case_id, Number(row.n)])),
		).toEqual({ [parent]: 2, [otherParent]: 0 });

		const restore = buildRestoreScope(db, {
			appId: APP_ID,
			projectId: OWNER_ID,
			ownerIds: ["worker-count"],
		});
		const deviceCount = compileExpression(
			count(children),
			// The statement `restore.creator` starts declares the closure; the
			// count's subqueries read it by name.
			makeCtx(db, {
				currentCaseType: "household",
				restrictToRestoreScope: restore.restrict,
			}),
		);
		const deviceRows = await restore.creator
			.selectFrom("cases as c")
			.where("c.case_id", "=", parent)
			.select(deviceCount.as("n"))
			.execute();
		expect(Number(deviceRows[0].n)).toBe(1);
	});

	test("count(self) is one and its where clause gates that one row", async ({
		db,
	}) => {
		const one = compileExpression(count(selfPath()), makeCtx(db));
		const falseCount = compileExpression(
			count(selfPath(), matchNone()),
			makeCtx(db),
		);
		const trueCount = compileExpression(
			count(selfPath(), { kind: "match-all" }),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select([
				sql<number>`${one}`.as("one"),
				sql<number>`${falseCount}`.as("zero"),
				sql<number>`${trueCount}`.as("filtered_one"),
			])
			.execute();
		expect(Number(rows[0].one)).toBe(1);
		expect(Number(rows[0].zero)).toBe(0);
		expect(Number(rows[0].filtered_one)).toBe(1);
	});

	test("count returns the cardinality of the ancestor walk", async ({ db }) => {
		// Graph: patient --[parent]--> household. Insert one ancestor
		// edge; the count should return 1.
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({}),
				}),
				makeCaseRow({
					case_id: HOUSEHOLD_CASE_ID,
					case_type: "household",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ size: 4 }),
				}),
			])
			.execute();
		await db
			.insertInto("case_indices")
			.values({
				case_id: PATIENT_CASE_ID,
				ancestor_id: HOUSEHOLD_CASE_ID,
				target_case_type: "household",
				identifier: "parent",
				relationship: "child",
				depth: 1,
			})
			.execute();

		const expr = compileExpression(
			count(ancestorPath(relationStep("parent", "household"))),
			makeCtx(db),
		);
		const arithmeticCount = compileExpression(
			arith(
				"div",
				arith(
					"*",
					count(
						ancestorPath(relationStep("parent")),
						eq(prop("household", "size"), literal(4)),
					),
					term(literal(10)),
				),
				term(literal(3)),
			),
			{ ...makeCtx(db), currentCaseType: "patient" },
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select([
				sql<number>`${expr}`.as("v"),
				arithmeticCount.as("arithmetic_count"),
			])
			.execute();
		expect(Number(rows[0].v)).toBe(1);
		expect(Number(rows[0].arithmetic_count)).toBe(10 / 3);
	});

	test("count returns zero when no ancestor matches", async ({ db }) => {
		// Same graph as above but the patient has no `case_indices`
		// row at all — the relation walk returns the empty leaf set;
		// `COUNT(*)` over the empty set returns zero.
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({}),
				}),
				makeCaseRow({
					case_id: HOUSEHOLD_CASE_ID,
					case_type: "household",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ size: 4 }),
				}),
			])
			.execute();

		const expr = compileExpression(
			count(ancestorPath(relationStep("parent", "household"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select(sql<number>`${expr}`.as("v"))
			.execute();
		expect(Number(rows[0].v)).toBe(0);
	});

	test("count threads the predicate thunk and filters leaf rows", async ({
		db,
	}) => {
		// Graph: patient with two parent households of different
		// sizes. The predicate thunk emits `(size = 4)` so only the
		// matching household is counted. Without the thunk routing,
		// the count would return 2.
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({}),
				}),
				makeCaseRow({
					case_id: HOUSEHOLD_CASE_ID,
					case_type: "household",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ size: 4 }),
				}),
				makeCaseRow({
					case_id: SECOND_HOUSEHOLD_CASE_ID,
					case_type: "household",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ size: 7 }),
				}),
			])
			.execute();
		await db
			.insertInto("case_indices")
			.values([
				{
					case_id: PATIENT_CASE_ID,
					ancestor_id: HOUSEHOLD_CASE_ID,
					target_case_type: "household",
					identifier: "parent",
					relationship: "child",
					depth: 1,
				},
				{
					case_id: PATIENT_CASE_ID,
					ancestor_id: SECOND_HOUSEHOLD_CASE_ID,
					target_case_type: "household",
					identifier: "parent",
					relationship: "child",
					depth: 1,
				},
			])
			.execute();

		const expr = compileExpression(
			count(
				ancestorPath(relationStep("parent", "household")),
				eq(prop("household", "size"), literal(4)),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select(sql<number>`${expr}`.as("v"))
			.execute();
		expect(Number(rows[0].v)).toBe(1);
	});
});

// ---------------------------------------------------------------
// Relational property reads used by calculated columns / sort keys
// ---------------------------------------------------------------

describe("compileExpression — round-trip — relational term arm", () => {
	test("an unqualified either-direction read resolves its unique parent", async ({
		db,
	}) => {
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
				}),
				makeCaseRow({
					case_id: HOUSEHOLD_CASE_ID,
					case_type: "household",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ size: 7 }),
				}),
			])
			.execute();
		await db
			.insertInto("case_indices")
			.values({
				case_id: PATIENT_CASE_ID,
				ancestor_id: HOUSEHOLD_CASE_ID,
				target_case_type: "household",
				identifier: "parent",
				relationship: "child",
				depth: 1,
			})
			.execute();

		const expression = compileExpression(
			term(prop("patient", "size", anyRelationPath("parent"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select(sql<number>`${expression}`.as("v"))
			.execute();
		expect(Number(rows[0].v)).toBe(7);
	});

	test("a custom ancestor read uses its explicit destination instead of the parent graph", async ({
		db,
	}) => {
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: PATIENT_CASE_ID,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
				}),
				makeCaseRow({
					case_id: GUARDIAN_CASE_ID,
					case_type: "guardian",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ rating: 9 }),
				}),
			])
			.execute();
		await db
			.insertInto("case_indices")
			.values({
				case_id: PATIENT_CASE_ID,
				ancestor_id: GUARDIAN_CASE_ID,
				target_case_type: "guardian",
				identifier: "guardian_link",
				relationship: "child",
				depth: 1,
			})
			.execute();

		const expression = compileExpression(
			term(
				prop(
					"patient",
					"rating",
					ancestorPath(relationStep("guardian_link", "guardian")),
				),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select(sql<number>`${expression}`.as("v"))
			.execute();
		expect(Number(rows[0].v)).toBe(9);
	});
});

// ---------------------------------------------------------------
// `if` / `switch` — predicate-bearing arms (stub thunk)
// ---------------------------------------------------------------

describe("compileExpression — round-trip — if / switch arms", () => {
	test("if branches by the predicate thunk's verdict", async ({ db }) => {
		const expr = compileExpression(
			ifExpr(matchNone(), term(literal("then")), term(literal("else"))),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<string>`${expr}`.as("v"))
			.execute();
		expect(rows[0].v).toBe("else");
	});

	test("switch picks the first matching case's then value", async ({ db }) => {
		const expr = compileExpression(
			switchExpr(
				term(literal("medium")),
				[
					switchCase(literal("low"), term(literal(1))),
					switchCase(literal("medium"), term(literal(5))),
					switchCase(literal("high"), term(literal(10))),
				],
				term(literal(0)),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<number>`${expr}`.as("v"))
			.execute();
		expect(Number(rows[0].v)).toBe(5);
	});

	test("switch falls back when no case matches", async ({ db }) => {
		const expr = compileExpression(
			switchExpr(
				term(literal("unknown")),
				[
					switchCase(literal("low"), term(literal(1))),
					switchCase(literal("medium"), term(literal(5))),
				],
				term(literal(99)),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom(sql`(values (1))`.as("v"))
			.select(sql<number>`${expr}`.as("v"))
			.execute();
		expect(Number(rows[0].v)).toBe(99);
	});

	test("switch dispatches simple CASE end-to-end against an outer-row property discriminator", async ({
		db,
	}) => {
		const PATIENT_LOW = "60000000-0000-0000-0000-000000000001";
		const PATIENT_MEDIUM = "60000000-0000-0000-0000-000000000002";
		const PATIENT_HIGH = "60000000-0000-0000-0000-000000000003";
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({
					case_id: PATIENT_LOW,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ age: 5 }),
				}),
				makeCaseRow({
					case_id: PATIENT_MEDIUM,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ age: 30 }),
				}),
				makeCaseRow({
					case_id: PATIENT_HIGH,
					case_type: "patient",
					app_id: APP_ID,
					project_id: OWNER_ID,
					properties: JSON.stringify({ age: 80 }),
				}),
			])
			.execute();
		const expr = compileExpression(
			switchExpr(
				term(prop("patient", "age")),
				[
					switchCase(literal(5), term(literal("low"))),
					switchCase(literal(30), term(literal("medium"))),
					switchCase(literal(30), term(literal("duplicate"))),
				],
				term(literal("high")),
			),
			makeCtx(db),
		);
		const rows = await db
			.selectFrom("cases as c")
			.where("c.case_id", "in", [PATIENT_LOW, PATIENT_MEDIUM, PATIENT_HIGH])
			.select(["c.case_id", sql<string>`${expr}`.as("category")])
			.orderBy("c.case_id")
			.execute();
		// Each patient resolves to its expected switch branch.
		expect(rows).toEqual([
			{ case_id: PATIENT_LOW, category: "low" },
			{ case_id: PATIENT_MEDIUM, category: "medium" },
			{ case_id: PATIENT_HIGH, category: "high" },
		]);
	});
});

test("date arithmetic resolves property and nullable-wrapper types, including scalar metadata", async ({
	db,
}) => {
	const schemas = new Map(SCHEMAS);
	schemas.set("patient", {
		...PATIENT_SCHEMA,
		properties: [
			...PATIENT_SCHEMA.properties,
			{ name: "dob", label: proseText("Birth date"), data_type: "date" },
		],
	});
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				case_id: PATIENT_CASE_ID,
				app_id: APP_ID,
				project_id: OWNER_ID,
				case_type: "patient",
				opened_on: new Date("2026-01-01T12:30:00Z"),
				properties: JSON.stringify({
					dob: "2026-01-01",
					registered_at: "2026-01-01T12:30:00Z",
				}),
			}),
		)
		.execute();
	const ctx = makeCtx(db, { caseTypeSchemas: schemas });
	const cases: ReadonlyArray<[DomainExpression, string, string]> = [
		[term(prop("patient", "dob")), "date", "2026-01-02"],
		[
			coalesce(term(literal(null)), term(prop("patient", "dob"))),
			"date",
			"2026-01-02",
		],
		[
			term(prop("patient", "registered_at")),
			"timestamp with time zone",
			"2026-01-02T12:30:00+00:00",
		],
		[
			term(prop("patient", "date_opened")),
			"timestamp with time zone",
			"2026-01-02T12:30:00+00:00",
		],
	];
	for (const [base, type, expected] of cases) {
		const expr = compileExpression(
			dateAdd(base, "days", term(literal(1))),
			ctx,
		);
		const row = await db
			.selectFrom("cases as c")
			.where("c.case_id", "=", PATIENT_CASE_ID)
			.select([
				sql<string>`pg_typeof(${expr})::text`.as("type"),
				sql<string>`to_jsonb(${expr})`.as("value"),
			])
			.executeTakeFirstOrThrow();
		expect(row).toEqual({ type, value: expected });
	}
});

test("date formatting propagates null even with surrounding literal text", async ({
	db,
}) => {
	const row = await db
		.selectNoFrom([
			compileExpression(
				formatDate(term(literal(null)), "Recorded: %Y"),
				makeCtx(db),
			).as("missing"),
			compileExpression(
				formatDate(term(literal("2026-01-01")), ""),
				makeCtx(db),
			).as("emptyPattern"),
		])
		.executeTakeFirstOrThrow();
	expect(row).toEqual({ missing: null, emptyPattern: "" });
});
