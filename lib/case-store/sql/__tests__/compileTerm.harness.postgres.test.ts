// Execute term values, SQL types, scalar metadata, and correlated reads.

import { sql } from "kysely";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	csqlRow,
	csqlVectorDoc,
	rowContext,
	rowEnv,
} from "@/lib/commcare/reader/expressions/__tests__/csqlVectors";
import { readSearchFilterRow } from "@/lib/commcare/reader/expressions/csqlRead";
import type { CaseType } from "@/lib/domain";
import {
	ancestorPath,
	between,
	dateCoerce,
	dateLiteral,
	datetimeCoerce,
	datetimeLiteral,
	double,
	eq,
	formField,
	gt,
	literal,
	lt,
	neq,
	prop,
	relationStep,
	selfPath,
	sessionUser,
	term,
	timeLiteral,
	valueList,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { compileIntervalText } from "../compileIntervalText";
import { compilePredicate } from "../compilePredicate";
import { compileTerm, type TermCompileContext } from "../compileTerm";
import { indexedSearchDate } from "../searchIndexedDate";
import { expect, makeCaseRow, test } from "./setup";

const APP_ID = "app-term-compiler";
const PROJECT_ID = "owner-term-compiler";

const PATIENT_CASE_ID = "10000000-0000-0000-0000-000000000001";
const HOUSEHOLD_CASE_ID = "10000000-0000-0000-0000-000000000002";

const PATIENT_SCHEMA: CaseType = {
	name: "patient",
	parent_type: "household",
	properties: [
		{ name: "untyped", label: proseText("Untyped") },
		{ name: "nickname", label: proseText("Nickname"), data_type: "text" },
		{ name: "age", label: proseText("Age"), data_type: "int" },
		{ name: "bmi", label: proseText("BMI"), data_type: "decimal" },
		{ name: "dob", label: proseText("DOB"), data_type: "date" },
		{
			name: "appointment_at",
			label: proseText("Appointment"),
			data_type: "time",
		},
		{ name: "registered_at", label: proseText("When"), data_type: "datetime" },
		{ name: "color", label: proseText("Color"), data_type: "single_select" },
		{ name: "tags", label: proseText("Tags"), data_type: "multi_select" },
		{ name: "home_location", label: proseText("Home"), data_type: "geopoint" },
	],
};

const HOUSEHOLD_SCHEMA: CaseType = {
	name: "household",
	properties: [{ name: "size", label: proseText("Size"), data_type: "int" }],
};

const SCHEMAS = new Map<string, CaseType>([
	["patient", PATIENT_SCHEMA],
	["household", HOUSEHOLD_SCHEMA],
]);

function makeCtx(
	db: TermCompileContext["db"],
	overrides: Partial<TermCompileContext> = {},
): TermCompileContext {
	return {
		reading: "search",
		db,
		appId: APP_ID,
		projectId: PROJECT_ID,
		anchorAlias: "c",
		caseTypeSchemas: SCHEMAS,
		bindings: {},
		...overrides,
	};
}

const properties = {
	nickname: "Alice",
	age: 30,
	bmi: 22.5,
	dob: "2000-06-15",
	appointment_at: "09:00:00",
	registered_at: "2026-01-01T17:30:00+05:30",
	color: "red",
	tags: ["urgent", "review"],
	home_location: "42.3739063 -71.1109113 0.0 886.0",
	untyped: "default text",
};

test("reads the typed values used by Search", async ({ db, pgClient }) => {
	await pgClient.query("SET LOCAL TIME ZONE 'UTC'");
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				case_id: PATIENT_CASE_ID,
				app_id: APP_ID,
				project_id: PROJECT_ID,
				properties: JSON.stringify(properties),
			}),
		)
		.execute();
	const rows = await db
		.selectFrom("cases as c")
		.select((eb) =>
			Object.keys(properties).flatMap((name) => {
				const expression = compileTerm(prop("patient", name), makeCtx(db));
				return [
					eb.fn("to_jsonb", [expression]).as(name),
					eb.cast(eb.fn("pg_typeof", [expression]), "text").as(`${name}_type`),
				];
			}),
		)
		.where("c.case_id", "=", PATIENT_CASE_ID)
		.execute();
	expect(rows).toEqual([
		{
			...properties,
			registered_at: "2026-01-01T12:00:00+00:00",
			nickname_type: "text",
			// A retained fractional answer still reads as fractional on a Whole Number property.
			age_type: "double precision",
			bmi_type: "double precision",
			dob_type: "date",
			appointment_at_type: "time without time zone",
			registered_at_type: "timestamp with time zone",
			color_type: "text",
			tags_type: "jsonb",
			home_location_type: "text",
			untyped_type: "text",
		},
	]);
});

test("search comparisons keep valid hits beside incompatible retained case text", async ({
	db,
}) => {
	await db
		.insertInto("cases")
		.values(
			[
				["valid", "007", "22.5", "2026-04-07"],
				["plain number", "7", "25", "2026-04-07T12:00:00.000000Z"],
				["fraction", "3.5", "2.5e1", "2026-04-06"],
				["old text", "not measured", "blue", "not supplied"],
				["invalid special values", "NaN", "Infinity", "2026-02-30"],
				["calendar text in a number", "2026-04-07", "2026-04-07", "2026-04-07"],
				["near decimal boundary", "not measured", "1.000000000000001", ""],
			].map(([case_id, age, bmi, dob]) =>
				makeCaseRow({
					case_id,
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ age, bmi, dob }),
				}),
			),
		)
		.execute();
	const search = makeCtx(db, { currentCaseType: "patient" });
	const age = term(prop("patient", "age"));
	const bmi = term(prop("patient", "bmi"));
	const dob = term(prop("patient", "dob"));
	for (const [reading, condition, expected] of [
		["search", gt(age, literal(3)), ["fraction", "plain number", "valid"]],
		["search", gt(bmi, literal(22)), ["fraction", "plain number", "valid"]],
		["search", eq(age, literal(7)), ["plain number"]],
		["search", eq(age, literal("7")), ["plain number"]],
		["search", eq(age, literal("007")), ["valid"]],
		["casedb", eq(age, literal("7")), ["plain number"]],
		["results", eq(literal("7"), age), ["plain number"]],
		["search", eq(bmi, literal(25)), ["plain number"]],
		[
			"search",
			neq(age, literal(7)),
			[
				"calendar text in a number",
				"fraction",
				"invalid special values",
				"near decimal boundary",
				"old text",
				"valid",
			],
		],
		[
			"search",
			eq(dob, term(dateLiteral("2026-04-07"))),
			["calendar text in a number", "valid"],
		],
		[
			"search",
			gt(dob, term(dateLiteral("2026-04-06"))),
			["calendar text in a number", "plain number", "valid"],
		],
		[
			"results",
			gt(age, literal(3)),
			["calendar text in a number", "fraction", "plain number", "valid"],
		],
		[
			"results",
			gt(bmi, literal(1)),
			[
				"calendar text in a number",
				"near decimal boundary",
				"plain number",
				"valid",
			],
		],
	] as const) {
		const result = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(compilePredicate(condition, { ...search, reading }))
			.orderBy("c.case_id")
			.execute();
		expect(result.map((row) => row.case_id)).toEqual(expected);
	}
});

test("Search refuses a resolved range value that HQ cannot order", ({ db }) => {
	const ctx = makeCtx(db, { currentCaseType: "patient" });
	const color = term(prop("patient", "color"));
	expect(() => compilePredicate(gt(color, literal("abc")), ctx)).toThrow(
		"The project space cannot search with this combination of values for “color”.",
	);
});

test("Search keeps the native floating keyword from an explicit double", async ({
	db,
}) => {
	await db
		.insertInto("cases")
		.values(
			[
				"3",
				"3.0",
				"0.0",
				"-0.0",
				"1.0",
				"2.0260407E7",
				"-1.1574074074074074E-11",
			].map((value) =>
				makeCaseRow({
					case_id: value,
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ registered_at: value }),
				}),
			),
		)
		.execute();
	const ctx = makeCtx(db, { currentCaseType: "patient" });
	const stamp = term(prop("patient", "registered_at"));
	for (const [input, expected] of [
		[term(literal("3")), "3.0"],
		[term(literal("-0")), "-0.0"],
		[term({ ...literal("-0"), serverNumber: true }), "0.0"],
		[term({ ...literal("-0.0"), serverNumber: true }), "-0.0"],
		[term({ ...literal("20260407.00"), serverNumber: true }), "2.0260407E7"],
		[term(literal("1970-01-02")), "1.0"],
		[double(term(literal("1970-01-02"))), "1.0"],
		[double(term(literal("-0"))), "-0.0"],
		[dateCoerce(term(literal("1970-01-02"))), "1.0"],
		[datetimeCoerce(term(literal("1970-01-02T00:00:00Z"))), "1.0"],
		[term(literal("1969-12-31T23:59:59.999999Z")), "-1.1574074074074074E-11"],
	] as const) {
		const condition = eq(stamp, double(input));
		const matches = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(compilePredicate(condition, ctx))
			.execute();
		expect(matches.map((row) => row.case_id)).toEqual([expected]);
	}
});

test("Search matches HQ’s exact UTC spelling for a datetime function on a text property", async ({
	db,
}) => {
	const values = [
		"2026-04-07T09:00:00+00:00",
		"2026-04-07T09:00:00.123000+00:00",
		"2026-04-07T09:00:00Z",
	];
	await db
		.insertInto("cases")
		.values(
			values.map((value) =>
				makeCaseRow({
					case_id: value,
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ nickname: value }),
				}),
			),
		)
		.execute();
	const ctx = makeCtx(db, { currentCaseType: "patient" });
	for (const [input, expected] of [
		["2026-04-07T09:00:00Z", values[0]],
		["2026-04-07T10:00:00.123+01:00", values[1]],
		["2026-04-07🕒09:00:00Z", values[0]],
		["2026-W15-2T09:00:00Z", values[0]],
	]) {
		const condition = eq(term(prop("patient", "nickname")), {
			kind: "datetime-coerce",
			value: term(literal(input)),
		});
		const matches = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(compilePredicate(condition, ctx))
			.execute();
		expect(matches.map((row) => row.case_id)).toEqual([expected]);
	}
	const computed = datetimeCoerce(term(literal("2026-04-07T09:00:00Z")));
	await db
		.updateTable("cases")
		.set({
			properties: sql`jsonb_build_object('registered_at', properties->>'nickname')`,
		})
		.where("app_id", "=", APP_ID)
		.execute();
	const condition = {
		...eq(term(prop("patient", "registered_at")), computed),
		searchMatch: "keyword" as const,
	};
	const rows = await db
		.selectFrom("cases as c")
		.select("c.case_id")
		.where("c.app_id", "=", APP_ID)
		.where(compilePredicate(condition, ctx))
		.execute();
	expect(rows.map((row) => row.case_id)).toEqual([values[0]]);
	expect(() =>
		compilePredicate(
			{
				...condition,
				right: datetimeCoerce(term(literal("2026-4-7"))),
			},
			ctx,
		),
	).toThrow("The project space cannot search");
});

test("Search date shifts keep the chosen result type and native argument forms", async ({
	db,
}) => {
	const cases = [
		"2026-04-08",
		"1970-01-03",
		"2022-04-01",
		"2026-04-08T00:00:00+00:00",
	];
	await db
		.insertInto("cases")
		.values(
			cases.map((value) =>
				makeCaseRow({
					case_id: value,
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ nickname: value }),
				}),
			),
		)
		.execute();
	const ctx = makeCtx(db, { currentCaseType: "patient" });
	for (const [date, interval, quantity, searchResult, expected] of [
		["2026-4-7", "days", 1, "date", cases[0]],
		[1, "days", "1", "date", cases[1]],
		["2022-01-01", "months", "3", "date", cases[2]],
		["2026-04-07", "days", 1, "datetime", cases[3]],
	] as const) {
		const shift: Expression = {
			kind: "date-add",
			date: term(literal(date)),
			interval,
			quantity: term(literal(quantity)),
			searchResult,
		};
		const rows = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(compilePredicate(eq(prop("patient", "nickname"), shift), ctx))
			.execute();
		expect(rows.map((row) => row.case_id)).toEqual([expected]);
	}
});

test("Search exact matching uses the keyword index’s UTF-16 length boundary", async ({
	db,
}) => {
	const allowed = `${"🧺".repeat(4095)}a`;
	const asciiOverflow = "a".repeat(8192);
	const astralOverflow = "🧺".repeat(4096);
	const entries = [
		["allowed", allowed],
		["ascii", asciiOverflow],
		["astral", astralOverflow],
	];
	await db
		.insertInto("cases")
		.values(
			entries.map(([case_id, value]) =>
				makeCaseRow({
					case_id,
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ nickname: value, dob: value }),
				}),
			),
		)
		.execute();
	for (const property of ["nickname", "dob"]) {
		const leaf = term(prop("patient", property));
		const ctx = makeCtx(db, { currentCaseType: "patient" });
		for (const [value, expected] of [
			[allowed, ["allowed"]],
			[asciiOverflow, []],
			[astralOverflow, []],
		] as const) {
			const result = (
				predicate: ReturnType<typeof eq> | ReturnType<typeof neq>,
			) =>
				db
					.selectFrom("cases as c")
					.select("c.case_id")
					.where("c.app_id", "=", APP_ID)
					.where(compilePredicate(predicate, ctx))
					.orderBy("c.case_id")
					.execute();
			expect(
				(await result(eq(leaf, literal(value)))).map((row) => row.case_id),
			).toEqual(expected);
			expect(
				(await result(eq(leaf, valueList(term(literal(value)))))).map(
					(row) => row.case_id,
				),
			).toEqual(expected);
			expect(
				(await result(neq(leaf, literal(value)))).map((row) => row.case_id),
			).toEqual(
				["allowed", "ascii", "astral"].filter(
					(id) => !expected.some((match) => match === id),
				),
			);
		}
	}
});

test("Search keyword equality treats an empty bound as blank or missing", async ({
	db,
}) => {
	const records = [
		["missing", {}],
		["blank", { nickname: "" }],
		["value", { nickname: "Ada" }],
	] as const;
	await db
		.insertInto("cases")
		.values(
			records.map(([case_id, props]) =>
				makeCaseRow({
					case_id,
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify(props),
				}),
			),
		)
		.execute();
	const ctx = makeCtx(db, { currentCaseType: "patient" });
	const leaf = prop("patient", "nickname");
	for (const [make, expected] of [
		[eq, ["blank", "missing"]],
		[neq, ["value"]],
	] as const) {
		const predicate = {
			...make(leaf, literal("")),
			searchMatch: "keyword" as const,
		};
		const rows = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(compilePredicate(predicate, ctx))
			.orderBy("c.case_id")
			.execute();
		expect(rows.map((row) => row.case_id)).toEqual(expected);
	}
});

test("Search uses exact header keywords for equality and indexed header values for ordering", async ({
	db,
}) => {
	const values = [
		["missing", null],
		["blank", ""],
		["seven", "7"],
		["padded", "007"],
		["seven-decimal", "7.0"],
		["scientific", "1.0E-4"],
		["fraction", "0.0001"],
		["zero", "0"],
		["eight", "8"],
		["day", "2026-04-07"],
	] as const;
	await db
		.insertInto("cases")
		.values(
			values.map(([case_id, external_id]) =>
				makeCaseRow({
					case_id,
					app_id: APP_ID,
					project_id: PROJECT_ID,
					external_id,
				}),
			),
		)
		.execute();
	const ctx = makeCtx(db, { currentCaseType: "patient" });
	const external = prop("patient", "external_id");
	for (const [predicate, expected] of [
		[eq(external, literal(7)), ["seven"]],
		[
			eq(external, { ...literal("7.0"), serverNumber: true }),
			["seven-decimal"],
		],
		[eq(external, literal(0)), ["blank", "missing"]],
		[eq(external, literal("0")), ["zero"]],
		[eq(external, literal(0.0001)), ["scientific"]],
		[eq(external, literal("0.0001")), ["fraction"]],
		[gt(external, literal(7)), ["eight"]],
		[gt(external, term(dateLiteral("2026-04-06"))), ["day"]],
	] as const) {
		const rows = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(compilePredicate(predicate, ctx))
			.orderBy("c.case_id")
			.execute();
		expect(rows.map((row) => row.case_id)).toEqual(expected);
	}
});

test("Search distinguishes stored keys from case header attributes", async ({
	db,
}) => {
	const seed = { app_id: APP_ID, project_id: PROJECT_ID };
	await db
		.insertInto("cases")
		.values([
			makeCaseRow({
				...seed,
				case_id: "201",
				case_type: "patient",
				case_name: "ward",
				external_id: "unknown",
				properties: JSON.stringify({
					case_name: "9",
					name: "4",
					external_id: "9",
					status: "older shadow value",
					case_id: "19",
					case_type: "19",
					owner_id: "19",
				}),
				saved_case_properties: JSON.stringify({ status: "9" }),
			}),
			makeCaseRow({ ...seed, case_id: "19", case_type: "patient" }),
		])
		.execute();
	const ctx = makeCtx(db, { currentCaseType: "patient" });
	const saved = (property: string) =>
		term({ kind: "prop", property, searchStoredKey: true });
	for (const [predicate, expected] of [
		[eq(saved("status"), literal("9")), ["201"]],
		[eq(saved("status"), literal(9)), ["201"]],
		[gt(saved("status"), literal(7)), ["201"]],
		[eq(prop("patient", "status"), literal("closed")), []],
		[eq(saved("case_id"), literal("19")), ["201"]],
		[eq(prop("patient", "case_id"), literal("19")), ["19"]],
		[gt(saved("case_type"), literal(18)), ["201"]],
		[eq(saved("owner_id"), literal("19")), ["201"]],
		[gt(prop("patient", "case_name"), literal(7)), ["201"]],
		[gt(prop("patient", "external_id"), literal(7)), ["201"]],
		[eq(prop("patient", "case_name"), literal("9")), []],
		[eq(prop("patient", "external_id"), literal("9")), []],
		[
			gt(
				term({ kind: "prop", property: "case_name", searchNameAlias: true }),
				literal(7),
			),
			[],
		],
		[
			lt(
				term({ kind: "prop", property: "case_name", searchNameAlias: true }),
				literal(7),
			),
			["201"],
		],
	] as const) {
		const rows = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(compilePredicate(predicate, ctx))
			.orderBy("c.case_id")
			.execute();
		expect(rows.map((row) => row.case_id)).toEqual(expected);
	}
});

test("Search functions match the written key and honor each nested index value", async ({
	db,
}) => {
	const cases = [
		["one-value", "Alpha Blue", { status: "Cedar-red", case_id: "19" }],
		[
			"split-values",
			"Alpha",
			{ case_name: "Blue", name: "Evergreen", status: "Cedar" },
		],
		["stored-value", "Other", { case_name: "Alpha Blue", status: "Red" }],
		["no-saved-value", "Empty", {}],
		["spaced-value", "Independent", { status: "Cedar RED" }],
		["blank-shadow", "Nonempty", { case_name: "", status: "", case_id: "" }],
		["unicode", "Other", { status: `${"a".repeat(254)}😀blue` }],
		["java-whitespace", "Other", { status: "Alpha blue" }],
		["no-break-space", "Other", { status: "Alpha blue" }],
		["new-case-pair", "Other", { status: "Ᲊ" }],
		[
			"dated-text",
			"Other",
			{ note: "DOB 2026-4-7", home_location: "1 2", closed_on: "custom" },
		],
		["scalar-choice-words", "Other", { status: "7 true" }],
		["apostrophe", "Other", { family_name: "O'Connor" }],
		["connor", "Other", { family_name: "Connor" }],
		["soundex", "Other", { family_name: "Ashcraft" }],
		["accent-preserved", "Other", { family_name: "Élan" }],
		["accent-free", "Other", { family_name: "Elan" }],
		["greek", "Other", { family_name: "Ελένη" }],
		[
			"index-step-keys",
			"Other",
			{
				"status[/None]": "ok",
				"processing-instruction(data source)": "ok",
				"status[a/b[1]]": "ok",
				"status[𝒜]": "ok",
				"status[the:property]": "ok",
				"foo::status[1]": "ok",
				"status[19]": "ok",
				"status[$pref:row]": "ok",
				"status[$row/a/b]": "ok",
				'status[@id="O\'Neil"]': "ok",
				"status[🫩='\\U0001fae9']": "ok",
				"home_location[1]": "1 2",
			},
		],
		["scientific-prefix", "Other", { case_id: "1e-05 remainder" }],
		["java-exponent", "Other", { case_id: "1.0E-5 remainder" }],
		["numeric-status", "Other", { status: "19" }],
		["python-halfway-double", "Other", { status: "1e+23" }],
		["indexed-distance-cutoff", "Other", { home_location: "0.0000006 2" }],
		["outside-distance-cutoff", "Other", { home_location: "0.000002 2" }],
		["negative-status", "Other", { status: "-19" }],
		["decimal-status", "Other", { status: "19.0" }],
		["scientific-location", "Other", { "home_location[1]": "+١E0 2 Inf NaN" }],
		["rounded-location", "Other", { "home_location[1]": "1E-8 2" }],
	] as const;
	await db
		.insertInto("cases")
		.values(
			cases.map(([case_id, case_name, properties]) =>
				makeCaseRow({
					case_id,
					case_name,
					case_type: "patient",
					opened_on: new Date("2026-04-07T09:00:00.000Z"),
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify(properties),
				}),
			),
		)
		.execute();
	const ctx = makeCtx(db, { currentCaseType: "patient" });
	const doc = csqlVectorDoc();
	const all = cases.map(([id]) => id).sort();
	const indexedCaseIds = [
		"blank-shadow",
		"java-exponent",
		"one-value",
		"scientific-prefix",
	];
	for (const [query, expected] of [
		["starts-with(case_id, '19')", ["one-value"]],
		["starts-with(case_id, 19)", ["one-value"]],
		["starts-with(case_id, '')", indexedCaseIds],
		[
			"not(starts-with(case_id, ''))",
			all.filter((id) => !indexedCaseIds.includes(id)),
		],
		["starts-with('case_id', '19')", ["one-value"]],
		["starts-with('@case_id', 'one-')", ["one-value"]],
		["starts-with(@case_type, 'pa')", all],
		["starts-with('@case_type', 'pa')", all],
		["starts-with('parent/clinic', 'north')", []],
		["starts-with(name, 'Ever')", ["split-values"]],
		["starts-with(case_name, 'Ever')", []],
		[
			"starts-with('case_name', 'Al')",
			["one-value", "split-values", "stored-value"],
		],
		["selected(status, 'red')", ["spaced-value", "stored-value"]],
		["selected('status', 'red')", ["spaced-value", "stored-value"]],
		["selected(status, 'cedar-red')", ["one-value"]],
		[
			"selected(status, '')",
			cases
				.filter((item) => !("status" in item[2]) || !item[2].status)
				.map(([id]) => id)
				.sort(),
		],
		["selected-any(status, '   ')", []],
		[
			"selected-any(status, '')",
			cases
				.filter((item) => !("status" in item[2]) || !item[2].status)
				.map(([id]) => id)
				.sort(),
		],
		["selected(@name, '')", all],
		["selected(status[1], '')", all],
		["selected(status[1], 'red')", []],
		["selected(status[/], 'ok')", ["index-step-keys"]],
		["selected(status[a/b[1]], 'ok')", ["index-step-keys"]],
		["selected(status[𝒜], 'ok')", ["index-step-keys"]],
		["selected(status[the : property], 'ok')", ["index-step-keys"]],
		["selected(foo::status[1], 'ok')", ["index-step-keys"]],
		["selected(status[١٩], 'ok')", ["index-step-keys"]],
		["selected(status[$ pref : row], 'ok')", ["index-step-keys"]],
		["selected(status[$row/a/b], 'ok')", ["index-step-keys"]],
		[`selected(status[@id = "O'Neil"], 'ok')`, ["index-step-keys"]],
		["selected(status[🫩='🫩'], 'ok')", ["index-step-keys"]],
		["selected(status, 19)", ["numeric-status"]],
		["selected-any(status, 19)", ["numeric-status"]],
		["selected-all(status, 19)", ["numeric-status"]],
		["fuzzy-match(status, 19)", ["numeric-status"]],
		["fuzzy-match(status, (double('1e23')))", ["python-halfway-double"]],
		["fuzzy-match(status, -19)", ["negative-status"]],
		["fuzzy-match(status, (double('19')))", ["decimal-status"]],
		["starts-with(case_id, 0.00001)", ["scientific-prefix"]],
		[
			"within-distance(home_location[1], '1 2', 10, 'kilometers')",
			["index-step-keys", "scientific-location"],
		],
		[
			"within-distance(home_location[1], '+١E0 2 Inf NaN', 10, 'kilometers')",
			["index-step-keys", "scientific-location"],
		],
		[
			"selected(processing-instruction('data source'), 'ok')",
			["index-step-keys"],
		],
		["phonetic-match(family_name[1], 'Connor')", []],
		["selected('parent/clinic', 'north')", []],
		["selected(status, 'Ᲊ')", ["new-case-pair"]],
		["selected(status, 'ᲊ')", []],
		["selected(date_opened, '2026-04-07T09:00:00.000000Z')", all],
		["starts-with(date_opened, '2026-04-07T09:00:00.000000Z')", all],
		[
			"within-distance(home_location, '0 2', '1e-2', 'meters')",
			["indexed-distance-cutoff"],
		],
		[
			"within-distance('home_location', '1 2', 10, 'kilometers')",
			["dated-text"],
		],
		["fuzzy-date('note', '2026-4-7')", ["dated-text"]],
		["selected(closed_on, '')", all],
		["starts-with(closed_on, '')", all],
		["phonetic-match('family_name', 'Connor')", ["connor"]],
		["phonetic-match(case_id, 19)", ["one-value"]],
		["phonetic-match(case_id, 19.0)", []],
		["phonetic-match(status, '')", []],
		["not(phonetic-match(status, ''))", all],
		[`phonetic-match('family_name', "O'Conner")`, ["apostrophe"]],
		["phonetic-match('family_name', 'Ashcroft')", ["soundex"]],
		["phonetic-match('family_name', 'élan')", ["accent-preserved"]],
		["phonetic-match('family_name', 'elan')", ["accent-free"]],
		["phonetic-match('family_name', 'ελένη')", ["greek"]],
		["selected(case_name, '')", ["blank-shadow"]],
		["fuzzy-match(case_name, '')", ["blank-shadow"]],
		["selected(status, 'blue')", ["java-whitespace", "unicode"]],
		["selected-all(case_name, 'alpha blue')", ["one-value", "stored-value"]],
		[
			"(selected(case_name, 'alpha') and selected(case_name, 'blue'))",
			["one-value", "split-values", "stored-value"],
		],
		[
			"selected-any(case_name, 'alpha blue')",
			["one-value", "split-values", "stored-value"],
		],
	] as const) {
		const read = readSearchFilterRow(
			csqlRow(query),
			rowContext(doc),
			rowEnv(doc),
		);
		if (!read.ok) throw new Error(`${query}: ${JSON.stringify(read)}`);
		const condition = compilePredicate(read.predicate, ctx);
		const rows = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(condition)
			.orderBy("c.case_id")
			.execute();
		expect(
			rows.map((row) => row.case_id),
			query,
		).toEqual(expected);
	}
});

test("Search treats system dates as project days and case types as indexed keywords", async ({
	db,
}) => {
	const cases = [
		["before", "008", "2026-04-07T06:59:59Z"],
		["first", "8", "2026-04-07T07:00:00Z"],
		["last", "event", "2026-04-08T06:59:59Z"],
		["after", "event", "2026-04-08T07:00:00Z"],
		["beyond", "event", "2026-04-08T07:00:00.001Z"],
		["next-second", "event", "2026-04-08T07:00:01Z"],
	] as const;
	await db
		.insertInto("cases")
		.values(
			cases.map(([case_id, case_type, opened]) =>
				makeCaseRow({
					case_id,
					case_type,
					opened_on: new Date(opened),
					app_id: APP_ID,
					project_id: PROJECT_ID,
				}),
			),
		)
		.execute();
	const ctx = makeCtx(db, {
		currentCaseType: "patient",
		bindings: { projectTimeZone: "America/Los_Angeles" },
	});
	const doc = csqlVectorDoc();
	const type = term({ kind: "case-row-type" });
	const date = prop("patient", "date_opened");
	for (const [predicate, expected] of [
		[eq(type, literal(8)), ["first"]],
		[gt(type, literal(7)), ["before", "first"]],
		[eq(date, literal("2026-4-7")), ["first", "last"]],
		[eq(date, literal("2026-W15-2")), ["first", "last"]],
		[gt(date, literal("20260407")), ["next-second"]],
		["date_opened = '2026-04-08T07:00:00Z'", ["after", "beyond"]],
		["date_opened = '2026-04-08T07:00:00.000001Z'", ["after"]],
		["date_opened > '2026-04-08T07:00:00Z'", ["next-second"]],
		["date_opened > '2026-04-08🕒07:00:00Z'", ["next-second"]],
		["@case_type > '7'", ["before", "first"]],
		["@case_type = 'unregistered'", []],
	] as const) {
		const read =
			typeof predicate === "string"
				? readSearchFilterRow(`"${predicate}"`, rowContext(doc), rowEnv(doc))
				: undefined;
		if (read?.ok === false) throw new Error(JSON.stringify(read));
		const condition =
			typeof predicate === "string" ? read?.predicate : predicate;
		if (condition === undefined) throw new Error("The reader lost the query.");
		const rows = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(compilePredicate(condition, ctx))
			.orderBy("c.case_id")
			.execute();
		expect(rows.map((row) => row.case_id)).toEqual(expected);
	}
	expect(() =>
		compilePredicate(eq(date, literal("2026-04-08🕒07:00:00Z")), ctx),
	).toThrow();
});

test("Search's legacy date window matches the indexing formatter's current year", async ({
	db,
}) => {
	const cases = [
		["03/12/46 10:15:30", "1946-01-12", "2046-01-12"],
		["59/12/45 10:15:30", "2045-01-12", "2045-01-12"],
		["3/12/47 10:15:30", "1947-01-12", "1947-01-12"],
		["03/12/+46 10:15:30", "0046-01-12", "0046-01-12"],
		["03/12/046 10:15:30", "0046-01-12", "0046-01-12"],
		["03/32/46 10:15:30", null, null],
	] as const;
	const criteria = cases.map(
		([stored]) => sql`(
		${stored},
		${indexedSearchDate(sql`${stored}`, sql`2026`)},
		${indexedSearchDate(sql`${stored}`, sql`2027`)}
	)`,
	);
	const result = await sql<{
		stored: string;
		year_2026: string | null;
		year_2027: string | null;
	}>`
		select * from (values ${sql.join(criteria)}) as dates(stored, year_2026, year_2027)
	`.execute(db);
	const millis = (date: string | null) =>
		date === null ? null : String(Date.parse(`${date}T10:15:30Z`));
	expect(result.rows).toEqual(
		cases.map(([stored, at2026, at2027]) => ({
			stored,
			year_2026: millis(at2026),
			year_2027: millis(at2027),
		})),
	);
});

test("Search orders legacy numeric and clock spellings the way HQ indexes them", async ({
	db,
}) => {
	const values = [
		["01-plain", "8", "2026-04-07T12:00:00.500Z"],
		["02-java-suffix", "8d", "2026-4-7t15:0:0.1+03"],
		["03-hexadecimal", "0x1.0p3", "2026-04-08T11:59:59.999+23:59:59.999"],
		["04-next-second", "8e0", "2026-04-07T12:00:01.000000Z"],
		["05-invalid-offset", "0x1.0.0p3", "2026-04-08T12:00:01+24"],
		["06-early-year", "not measured", "999-4-7"],
		["07-underflow", "1e-999", "03/12/2026 10:15:30"],
		["08-hex-underflow", "-0x1p-9999", "2026-04-07T12:00:00ZZ"],
		["09-overflow", "-1e999", "+2026-04-07"],
		["10-hex-overflow", "0x1p9999", "2/12/-001 10:15:30"],
		["11-year-zero", "not measured", "0000-04-07"],
	] as const;
	await db
		.insertInto("cases")
		.values(
			values.map(([case_id, bmi, registered_at]) =>
				makeCaseRow({
					case_id,
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ bmi, registered_at }),
				}),
			),
		)
		.execute();
	await db
		.insertInto("cases")
		.values(
			[
				["12-far-past", "-5000-01-01"],
				["13-far-future", "+400000-01-01"],
				["14-padded-year", "00/10/+0000002026 00:00:00"],
				["15-invalid-year", "+400000000-01-01"],
				["16-wrapped-future", "+292278994-08-18"],
				["17-wrapped-past", "-292275055-01-01"],
			].map(([case_id, dob]) =>
				makeCaseRow({
					case_id,
					app_id: APP_ID,
					project_id: PROJECT_ID,
					properties: JSON.stringify({ dob }),
				}),
			),
		)
		.execute();
	const context = makeCtx(db, { currentCaseType: "patient" });
	const clock = term(prop("patient", "registered_at"));
	for (const [filter, expected] of [
		[
			gt(prop("patient", "dob"), term(dateLiteral("9999-01-01"))),
			["13-far-future", "17-wrapped-past"],
		],
		[
			gt(prop("patient", "dob"), term(dateLiteral("2026-01-09"))),
			["13-far-future", "14-padded-year", "17-wrapped-past"],
		],
		[
			{
				kind: "lt",
				left: term(prop("patient", "dob")),
				right: term(dateLiteral("0001-01-01")),
			},
			["12-far-past", "16-wrapped-future"],
		],
		[
			eq(clock, term(datetimeLiteral("2026-04-07T12:00:00.000Z"))),
			["01-plain", "02-java-suffix", "03-hexadecimal", "08-hex-underflow"],
		],
		[
			gt(prop("patient", "bmi"), literal(7)),
			values.slice(0, 4).map(([id]) => id),
		],
		[
			gt(prop("patient", "bmi"), literal("٧_٠e-1")),
			values.slice(0, 4).map(([id]) => id),
		],
		[
			between(prop("patient", "bmi"), { lower: literal(0), upper: literal(0) }),
			["07-underflow"],
		],
		[
			between(prop("patient", "bmi"), {
				lower: literal("-0.0"),
				upper: literal("-0.0"),
			}),
			["08-hex-underflow"],
		],
		[
			between(prop("patient", "bmi"), {
				lower: literal(-1),
				upper: literal(1),
			}),
			["07-underflow", "08-hex-underflow"],
		],
		[
			eq(clock, term(datetimeLiteral("2026-01-12T10:15:30.000Z"))),
			["07-underflow"],
		],
		[
			between(clock, {
				lower: term(dateLiteral("2026-04-07")),
				upper: term(dateLiteral("2026-04-07")),
			}),
			[
				"01-plain",
				"02-java-suffix",
				"03-hexadecimal",
				"04-next-second",
				"08-hex-underflow",
				"09-overflow",
			],
		],
		[gt(clock, literal("2026-04-08 06:00:00+18:00")), ["04-next-second"]],
		[gt(clock, literal("2026-4-7")), []],
		[
			gt(clock, literal("2026-W15-1")),
			[
				"01-plain",
				"02-java-suffix",
				"03-hexadecimal",
				"04-next-second",
				"08-hex-underflow",
				"09-overflow",
			],
		],
		[
			gt(clock, term(datetimeLiteral("2026-04-07T12:00:00.000Z"))),
			["04-next-second"],
		],
		[
			gt(clock, term(datetimeLiteral("2026-04-07T12:00:00.100Z"))),
			["01-plain", "04-next-second"],
		],
		[
			gt(clock, literal("2026-04-07T120000100Z")),
			["01-plain", "04-next-second"],
		],
		[gt(clock, literal("2026-04-07T12Z")), ["04-next-second"]],
		[
			gt(clock, term(datetimeLiteral("0999-04-06T23:59:59.000Z"))),
			[
				"01-plain",
				"02-java-suffix",
				"03-hexadecimal",
				"04-next-second",
				"06-early-year",
				"07-underflow",
				"08-hex-underflow",
				"09-overflow",
			],
		],
	] as const) {
		const matched = await db
			.selectFrom("cases as c")
			.select("c.case_id")
			.where("c.app_id", "=", APP_ID)
			.where(compilePredicate(filter, context))
			.orderBy("c.case_id")
			.execute();
		expect(matched.map(({ case_id }) => case_id)).toEqual(expected);
	}
});

for (const { name, term } of [
	{ name: "date", term: dateLiteral },
	{ name: "time", term: timeLiteral },
	{ name: "datetime", term: datetimeLiteral },
]) {
	test(`unset ${name} is null while malformed nonempty text is rejected`, async ({
		db,
	}) => {
		expect(
			await db
				.selectNoFrom(compileTerm(term(""), makeCtx(db)).as("v"))
				.executeTakeFirstOrThrow(),
		).toEqual({ v: null });
		await expect(
			db
				.selectNoFrom(compileTerm(term("malformed"), makeCtx(db)).as("v"))
				.execute(),
		).rejects.toMatchObject({ code: "22007" });
	});
}

test("reserved metadata reads its scalar column through a custom anchor alias", async ({
	db,
}) => {
	const expected = {
		case_id: PATIENT_CASE_ID,
		case_type: "patient",
		owner_id: "case-owner",
		status: "open",
		case_name: "Actual name",
		external_id: "Actual external id",
		date_opened: new Date("2026-01-01T08:00:00Z"),
		last_modified: new Date("2026-02-02T09:00:00Z"),
	};
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				case_id: PATIENT_CASE_ID,
				app_id: APP_ID,
				project_id: PROJECT_ID,
				case_type: "patient",
				owner_id: expected.owner_id,
				case_name: expected.case_name,
				external_id: expected.external_id,
				opened_on: expected.date_opened,
				modified_on: expected.last_modified,
				properties: JSON.stringify(
					Object.fromEntries(
						Object.keys(expected).map((key) => [key, "wrong JSON value"]),
					),
				),
			}),
		)
		.execute();
	expect(
		await db
			.selectFrom("cases as selected_case")
			.select(
				Object.keys(expected).map((name) =>
					compileTerm(
						prop("patient", name),
						makeCtx(db, { anchorAlias: "selected_case" }),
					).as(name),
				),
			)
			.where("selected_case.case_id", "=", PATIENT_CASE_ID)
			.execute(),
	).toEqual([expected]);
});

test("ancestor scalar reads correlate without a caller-supplied join and leave unrelated anchors null", async ({
	db,
}) => {
	await db
		.insertInto("cases")
		.values([
			makeCaseRow({
				case_id: PATIENT_CASE_ID,
				app_id: APP_ID,
				project_id: PROJECT_ID,
				case_type: "patient",
				properties: JSON.stringify({ size: 999 }),
			}),
			makeCaseRow({
				case_id: HOUSEHOLD_CASE_ID,
				app_id: APP_ID,
				project_id: PROJECT_ID,
				case_type: "household",
				properties: JSON.stringify({ size: "5.5" }),
			}),
			makeCaseRow({
				case_id: "unrelated",
				app_id: APP_ID,
				project_id: PROJECT_ID,
				case_type: "patient",
				properties: JSON.stringify({ size: 888 }),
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
	const via = ancestorPath(relationStep("parent", "household"));
	expect(
		await db
			.selectFrom("cases as c")
			.select([
				"c.case_id",
				compileTerm(prop("patient", "size", via), makeCtx(db)).as("size"),
				compileTerm(prop("patient", "case_id", via), makeCtx(db)).as(
					"parent_id",
				),
			])
			.where("c.app_id", "=", APP_ID)
			.where("c.case_type", "=", "patient")
			.orderBy("c.case_id")
			.execute(),
	).toEqual([
		// Search reads a numeric leaf as HQ's index does, as a double.
		{ case_id: PATIENT_CASE_ID, size: 5.5, parent_id: HOUSEHOLD_CASE_ID },
		{ case_id: "unrelated", size: null, parent_id: null },
	]);
});

test("explicit self reads preserve the distinction between absent and blank", async ({
	db,
}) => {
	await db
		.insertInto("cases")
		.values([
			makeCaseRow({
				case_id: "absent",
				app_id: APP_ID,
				project_id: PROJECT_ID,
			}),
			makeCaseRow({
				case_id: "blank",
				app_id: APP_ID,
				project_id: PROJECT_ID,
				properties: JSON.stringify({ nickname: "" }),
			}),
		])
		.execute();
	expect(
		await db
			.selectFrom("cases as c")
			.select([
				"c.case_id",
				compileTerm(prop("patient", "nickname", selfPath()), makeCtx(db)).as(
					"nickname",
				),
			])
			.where("c.app_id", "=", APP_ID)
			.orderBy("c.case_id")
			.execute(),
	).toEqual([
		{ case_id: "absent", nickname: null },
		{ case_id: "blank", nickname: "" },
	]);
});

test("form multi-select answers remain JSON arrays, an explicit null stays null, and a worker key the device lacks refuses", async ({
	db,
}) => {
	const uuid = testUuid("answer");
	const ctx = makeCtx(db, {
		bindings: {
			formFields: new Map([[uuid, ["alpha", "O'Brien"]]]),
			sessionUser: new Map([["region", null]]),
			sessionUserAbsent: { readsBlank: new Set(["commcare_project"]) },
		},
	});
	expect(
		await db
			.selectNoFrom([
				compileTerm(formField(uuid), ctx).as("answer"),
				compileTerm(sessionUser("region"), ctx).as("present"),
				compileTerm(sessionUser("commcare_project"), ctx).as("unknown"),
			])
			.executeTakeFirstOrThrow(),
	).toEqual({ answer: ["alpha", "O'Brien"], present: null, unknown: "" });
	// A place key of a worker assigned nowhere: Core refuses the read
	// (`XPathNodeset.unpack`), so the compile does too, by name.
	expect(() => compileTerm(sessionUser("commcare_location_id"), ctx)).toThrow(
		expect.objectContaining({
			name: "AbsentWorkerFieldError",
			field: "commcare_location_id",
		}),
	);
});

test("worker-record reads use the current worker's visible record in the bound tenant", async ({
	db,
	pgClient,
}) => {
	// Intentionally invalid foreign-tenant rows prove the compiler's own
	// filters independently of storage constraints. The harness rolls back.
	await pgClient.query("SET CONSTRAINTS cases_project_app_tenant_fk DEFERRED");
	await db
		.insertInto("cases")
		.values([
			makeCaseRow({
				case_id: "worker",
				app_id: APP_ID,
				project_id: PROJECT_ID,
				owner_id: "current-worker",
				case_type: "commcare-user",
				case_name: "Current worker",
				properties: JSON.stringify({
					hq_user_id: "current-worker",
					case_name: "Shadow name",
					region: "North",
				}),
			}),
			makeCaseRow({
				case_id: "foreign-project-worker",
				app_id: APP_ID,
				project_id: "other-project",
				case_type: "commcare-user",
				properties: JSON.stringify({
					hq_user_id: "current-worker",
					region: "Foreign project",
				}),
			}),
			makeCaseRow({
				case_id: "foreign-app-worker",
				app_id: "other-app",
				project_id: PROJECT_ID,
				case_type: "commcare-user",
				properties: JSON.stringify({
					hq_user_id: "current-worker",
					region: "Foreign app",
				}),
			}),
			makeCaseRow({
				case_id: "other-worker",
				app_id: APP_ID,
				project_id: PROJECT_ID,
				case_type: "commcare-user",
				properties: JSON.stringify({
					hq_user_id: "other-worker",
					region: "Other worker",
				}),
			}),
		])
		.execute();
	const ctx = makeCtx(db, {
		bindings: {
			sessionContext: new Map([["userid", "current-worker"]]),
			sessionUser: new Map([["region", "Session value"]]),
		},
	});
	const read = () =>
		db
			.selectNoFrom([
				compileTerm(
					{ kind: "session-user", field: "region", source: "worker-record" },
					ctx,
				).as("record"),
				compileTerm(
					{ kind: "session-user", field: "case_name", source: "worker-record" },
					ctx,
				).as("name"),
				compileTerm(sessionUser("region"), ctx).as("session"),
			])
			.executeTakeFirstOrThrow();
	expect(await read()).toEqual({
		record: "North",
		name: "Current worker",
		session: "Session value",
	});
	await db
		.insertInto("parked_case_values")
		.values({
			app_id: APP_ID,
			case_id: "worker",
			case_type: "commcare-user",
			property: "region",
			original_value: JSON.stringify("North"),
			reason: "Held for review",
			from_type: "text",
			to_type: "text",
		})
		.execute();
	expect(await read()).toEqual({
		record: "",
		name: "",
		session: "Session value",
	});
});

test("a worker-record read answers from the derived record only where the worker has no row", async ({
	db,
}) => {
	const derived = {
		hq_user_id: "current-worker",
		region: "Derived",
		case_name: "Derived name",
	};
	const ctx = makeCtx(db, {
		bindings: {
			sessionContext: new Map([["userid", "current-worker"]]),
			workerRecordWithoutRow: derived,
		},
	});
	const read = () =>
		db
			.selectNoFrom([
				compileTerm(
					{ kind: "session-user", field: "region", source: "worker-record" },
					ctx,
				).as("region"),
				compileTerm(
					{ kind: "session-user", field: "case_name", source: "worker-record" },
					ctx,
				).as("name"),
				compileTerm(
					{ kind: "session-user", field: "phone", source: "worker-record" },
					ctx,
				).as("undeclared"),
			])
			.executeTakeFirstOrThrow();
	expect(await read()).toEqual({
		region: "Derived",
		name: "Derived name",
		undeclared: "",
	});
	// Once the row exists it answers alone, a property it lacks reading blank.
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				case_id: "worker",
				app_id: APP_ID,
				project_id: PROJECT_ID,
				owner_id: "current-worker",
				case_type: "commcare-user",
				case_name: "Stored name",
				properties: JSON.stringify({ hq_user_id: "current-worker" }),
			}),
		)
		.execute();
	expect(await read()).toEqual({
		region: "",
		name: "Stored name",
		undeclared: "",
	});
});

test("a worker-record read answers from a row only where the worker owns exactly one record, as a form reads it", async ({
	db,
}) => {
	// The store's form read (`PostgresCaseStore.readWorkerRecord`) answers from
	// the worker's record only when exactly one row carries the worker's
	// `hq_user_id` and the worker owns it; otherwise a form reads the derived
	// record, which is empty once the worker has history. A list reads the same.
	const record = (caseId: string, ownerId: string, region: string) =>
		makeCaseRow({
			case_id: caseId,
			app_id: APP_ID,
			project_id: PROJECT_ID,
			owner_id: ownerId,
			case_type: "commcare-user",
			properties: JSON.stringify({ hq_user_id: "current-worker", region }),
		});
	const ctx = makeCtx(db, {
		bindings: {
			sessionContext: new Map([["userid", "current-worker"]]),
			workerRecordWithoutRow: {},
		},
	});
	const read = async () =>
		(
			await db
				.selectNoFrom([
					compileTerm(
						{ kind: "session-user", field: "region", source: "worker-record" },
						ctx,
					).as("region"),
				])
				.executeTakeFirstOrThrow()
		).region;
	await db
		.insertInto("cases")
		.values(record("given-away", "someone-else", "Given away"))
		.execute();
	expect(await read()).toBe("");
	await db
		.updateTable("cases")
		.set({ owner_id: "current-worker" })
		.where("case_id", "=", "given-away")
		.execute();
	expect(await read()).toBe("Given away");
	// A replacement made after a form changed the first record's external ID
	// leaves two records for one worker. Neither answers, whichever Postgres
	// would return first.
	await db
		.insertInto("cases")
		.values(record("replacement", "current-worker", "Replacement"))
		.execute();
	for (let attempt = 0; attempt < 3; attempt++) expect(await read()).toBe("");
});

test("native property columns read the actual linked case across mixed and historical types", async ({
	db,
}) => {
	const column = "x".repeat(256);
	const types: CaseType[] = [
		{
			name: "visit",
			relations: [
				{ identifier: "site", targetType: "clinic", relationship: "child" },
				{ identifier: "site", targetType: "home", relationship: "extension" },
			],
			properties: [],
		},
		{
			name: "clinic",
			properties: [
				{ name: "checked", label: proseText("Last check"), data_type: "date" },
				{
					name: column,
					label: proseText("Notes"),
					data_type: "multi_select",
				},
			],
		},
		{
			name: "home",
			properties: [
				{ name: "checked", label: proseText("Last check"), data_type: "date" },
				{ name: column, label: proseText("Notes"), data_type: "text" },
			],
		},
	];
	const rows = [
		["visit-1", "visit", {}],
		["visit-2", "visit", {}],
		["visit-3", "visit", {}],
		["visit-4", "visit", {}],
		[
			"clinic-a",
			"clinic",
			{ [column]: ["cold", "dry"], checked: "2000-01-01" },
		],
		["home-b", "home", { [column]: "next week", checked: "written on paper" }],
		["older-c", "former_site", { [column]: "archived", checked: "1999-04-12" }],
	] as const;
	await db
		.insertInto("cases")
		.values(
			rows.map(([case_id, case_type, properties]) =>
				makeCaseRow({
					case_id,
					case_type,
					properties: JSON.stringify(properties),
					app_id: APP_ID,
					project_id: PROJECT_ID,
				}),
			),
		)
		.execute();
	await db
		.insertInto("case_indices")
		.values(
			[
				{
					case_id: "visit-1",
					ancestor_id: "clinic-a",
					target_case_type: "clinic",
					relationship: "child" as const,
				},
				{
					case_id: "visit-2",
					ancestor_id: "home-b",
					target_case_type: "home",
					relationship: "extension" as const,
				},
				{
					case_id: "visit-3",
					ancestor_id: "older-c",
					target_case_type: "former_site",
					relationship: "child" as const,
				},
			].map((link) => ({ ...link, identifier: "site", depth: 1 })),
		)
		.execute();
	const read = {
		kind: "prop" as const,
		caseType: "visit",
		property: column,
		readReached: true as const,
		via: ancestorPath(relationStep("site")),
	};
	const ctx = makeCtx(db, {
		currentCaseType: "visit",
		caseTypeSchemas: new Map(types.map((type) => [type.name, type])),
	});
	const answer = await db
		.selectFrom("cases as c")
		.select([
			"c.case_id",
			compileTerm(read, ctx).as("answer"),
			compileIntervalText(
				{
					caseType: "visit",
					property: "checked",
					via: [{ identifier: "site" }],
					display: "always",
					thresholdDays: 7,
					divisorDays: 1,
					text: "Due",
				},
				ctx,
			).as("interval"),
		])
		.where("c.app_id", "=", APP_ID)
		.where("c.project_id", "=", PROJECT_ID)
		.where("c.case_type", "=", "visit")
		.orderBy("c.case_id")
		.execute();
	expect(answer).toEqual([
		{ case_id: "visit-1", answer: "cold dry", interval: "Due" },
		{ case_id: "visit-2", answer: "next week", interval: "written on paper" },
		{ case_id: "visit-3", answer: "archived", interval: "Due" },
		{ case_id: "visit-4", answer: null, interval: "" },
	]);
});
