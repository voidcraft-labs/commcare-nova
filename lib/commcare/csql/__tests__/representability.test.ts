import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { csqlStaticQuoteFixture } from "@/lib/commcare/__tests__/csqlStaticQuoteFixture";
import { searchEmissionFixture } from "@/lib/commcare/__tests__/searchEmissionFixture";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import {
	actingUser,
	ancestorPath,
	and,
	arith,
	between,
	coalesce,
	concat,
	count,
	dateAdd,
	dateCoerce,
	dateLiteral,
	datetimeCoerce,
	datetimeLiteral,
	double,
	type Expression,
	eq,
	exists,
	formatDate,
	formField,
	gt,
	gte,
	idOf,
	ifExpr,
	input,
	isBlank,
	isIn,
	literal,
	lt,
	lte,
	match,
	matchAll,
	matchesPattern,
	matchNone,
	missing,
	multiSelectAny,
	neq,
	not,
	now,
	or,
	prop,
	relationStep,
	selfPath,
	subcasePath,
	switchCase,
	switchExpr,
	term,
	today,
	unowned,
	whenInput,
	within,
} from "@/lib/domain/expression";
import {
	csqlFixtureContext,
	csqlFunctionFixture,
} from "../../__tests__/csqlFunctionFixture";
import {
	checkCsqlRepresentability,
	normalizeCsqlPredicate,
} from "../representability";

const field = (name: string) => prop("patient", name);
const query = input(testUuid("query"));
const badLiteral = literal(`it's "quoted"`);
const bad = term(badLiteral);
const safe = term(literal("safe"));
const dynamic = eq(query, literal("yes"));
// These diagnostics use a real Search carrier; complete admission and native
// execution evidence lives in the function, quote, and search corpora.
const issues = (predicate: Expression) =>
	checkCsqlRepresentability(predicate, csqlFixtureContext().types).map(
		({ reason, path }) => ({
			reason,
			path,
		}),
	);

it("rejects all four unsafe native branches and admits their safe counterparts through the full gate", () => {
	const unsafe = csqlStaticQuoteFixture("unsafe");
	const findings = runValidation(unsafe, LOOKUP_CONTEXT_UNAVAILABLE);
	expect(findings.map(({ code, details }) => ({ code, details }))).toEqual(
		[0, 1, 2, 3].map((index) => ({
			code: "CASE_LIST_CSQL_NOT_REPRESENTABLE",
			details: {
				reason: "csql-string-not-quotable",
				path: `and.[${index}].right`,
				slot: "caseListConfig.filter",
				surface: "filter",
			},
		})),
	);
	expect(
		runValidation(csqlStaticQuoteFixture("safe"), LOOKUP_CONTEXT_UNAVAILABLE),
	).toEqual([]);
});

describe("private CSQL boundary diagnostics", () => {
	it.each([
		[
			"two properties",
			eq(field("name"), field("nickname")),
			"case-property-on-value-side",
			["right"],
		],
		[
			"calculated anchor",
			eq(concat(term(field("name")), safe), safe),
			"comparison-needs-case-property",
			["left"],
		],
		[
			"nested property",
			eq(field("name"), concat(term(field("nickname")), safe)),
			"case-property-on-value-side",
			["right", "parts", 0],
		],
		[
			"parent count",
			gt(count(ancestorPath(relationStep("parent"))), literal(0)),
			"unsupported-related-count",
			["left"],
		],
		[
			"count as value",
			eq(field("name"), count(subcasePath("child"))),
			"related-count-on-value-side",
			["right"],
		],
		[
			"case condition in value",
			eq(
				field("name"),
				ifExpr(eq(field("status"), literal("active")), safe, safe),
			),
			"case-property-on-value-side",
			["right", "if", "cond", "left"],
		],
		[
			"relation in value",
			eq(field("name"), ifExpr(exists(subcasePath("child")), safe, safe)),
			"case-query-in-runtime-value",
			["right", "if", "cond"],
		],
		[
			"property match value",
			match(field("name"), field("nickname"), "starts-with"),
			"case-property-on-value-side",
			["value"],
		],
		[
			"property distance center",
			within(field("location"), field("other_location"), 5, "miles"),
			"case-property-on-value-side",
			["center"],
		],
		[
			"self relation",
			exists(selfPath()),
			"self-relation-not-queryable",
			["exists", "via"],
		],
		[
			"server regex",
			matchesPattern(field("name"), "^[A-Z]"),
			"pattern-match-not-csql",
			[],
		],
		[
			"form field",
			eq(field("name"), formField(testUuid("field"))),
			"form-context-value-not-csql",
			["right"],
		],
		[
			"operation ID",
			eq(field("name"), idOf(testUuid("operation"))),
			"form-context-value-not-csql",
			["right"],
		],
		[
			"acting user",
			eq(field("name"), actingUser()),
			"form-context-value-not-csql",
			["right"],
		],
		[
			"unowned",
			eq(field("name"), unowned()),
			"form-context-value-not-csql",
			["right"],
		],
	] as const)(
		"reports the complete violation for %s",
		(_name, predicate, reason, path) => {
			expect(issues(predicate)).toEqual([{ reason, path }]);
		},
	);

	it("reports independent violations in authored traversal order without mutating the AST", () => {
		const authored = and(
			not(eq(field("name"), bad)),
			whenInput(
				query,
				or(
					isIn(field("status"), literal("ok"), badLiteral),
					missing(selfPath(), multiSelectAny(field("tags"), badLiteral)),
				),
			),
			between(count(subcasePath("child")), {
				lower: literal(-1),
				upper: literal(1.5),
			}),
		);
		const before = structuredClone(authored);
		expect(issues(authored)).toEqual([
			{
				reason: "csql-string-not-quotable",
				path: ["and", 0, "not", "clause", "right"],
			},
			{
				reason: "csql-string-not-quotable",
				path: ["and", 1, "when-input-present", "clause", "or", 0, "values", 1],
			},
			{
				reason: "self-relation-not-queryable",
				path: [
					"and",
					1,
					"when-input-present",
					"clause",
					"or",
					1,
					"missing",
					"via",
				],
			},
			{
				reason: "csql-string-not-quotable",
				path: [
					"and",
					1,
					"when-input-present",
					"clause",
					"or",
					1,
					"missing",
					"where",
					"values",
					0,
				],
			},
			{
				reason: "subcase-count-needs-nonnegative-whole-number",
				path: ["and", 2, "lower"],
			},
			{
				reason: "subcase-count-needs-nonnegative-whole-number",
				path: ["and", 2, "upper"],
			},
		]);
		expect(authored).toEqual(before);
	});

	it("stops at conflicting row scopes, including range bounds", () => {
		const parent = prop(
			"patient",
			"status",
			ancestorPath(relationStep("parent")),
		);
		const household = prop(
			"patient",
			"status",
			ancestorPath(relationStep("household")),
		);
		for (const predicate of [
			eq(field("status"), parent),
			eq(parent, household),
			between(parent, { lower: household }),
		]) {
			expect(issues(predicate)).toEqual([
				{ reason: "multiple-property-scopes", path: [] },
			]);
		}
	});

	it("distinguishes integral calendar shifts from nonnegative child counts", () => {
		for (const value of [-2, 0, 2]) {
			expect(
				issues(
					eq(field("date"), dateAdd(today(), "months", term(literal(value)))),
				),
			).toEqual([]);
		}
		expect(
			issues(eq(field("date"), dateAdd(today(), "years", term(literal(1.5))))),
		).toEqual([
			{
				reason: "calendar-date-add-needs-whole-number",
				path: ["right", "quantity"],
			},
		]);
		for (const value of [
			term(literal(0)),
			term(literal(2)),
			double(term(query)),
		]) {
			expect(issues(gt(count(subcasePath("child")), value))).toEqual([]);
		}
	});
});

describe("static branch reachability", () => {
	it.each([
		["reachable conditional", ifExpr(dynamic, bad, safe), true],
		["dead conditional", ifExpr(matchNone(), bad, safe), false],
		[
			"fixed conjunction",
			ifExpr(and(matchAll(), not(matchNone())), safe, bad),
			false,
		],
		[
			"fixed disjunction",
			ifExpr(or(matchNone(), matchAll()), safe, bad),
			false,
		],
		[
			"single styles in separate branches",
			ifExpr(dynamic, term(literal("'")), term(literal('"'))),
			false,
		],
		["fixed concat", concat(term(literal("'")), term(literal('"'))), true],
		[
			"common quote plus suffix",
			concat(
				ifExpr(dynamic, term(literal("'a")), term(literal("'b"))),
				term(literal('"')),
			),
			true,
		],
		[
			"nonempty prefix",
			coalesce(concat(term(literal("prefix:")), term(query)), bad),
			false,
		],
		["unknown coalesce", coalesce(term(query), bad), true],
		["empty coalesce", coalesce(term(literal("")), bad), true],
		["formatted date", coalesce(formatDate(today(), "%Y"), bad), false],
		["quoted date pattern", formatDate(today(), `yyyy ' "`), true],
		[
			"null is empty text",
			ifExpr(eq(literal(null), literal("")), safe, bad),
			false,
		],
		[
			"boolean literal is text",
			ifExpr(eq(literal(false), literal("false")), safe, bad),
			false,
		],
		[
			"numeric tolerance",
			ifExpr(eq(literal(0), literal(1e-13)), safe, bad),
			false,
		],
		[
			"numeric tolerance boundary",
			ifExpr(eq(literal(0), literal(1e-12)), bad, safe),
			false,
		],
		[
			"unknown mixed equality",
			ifExpr(eq(literal(1), literal("1")), bad, safe),
			true,
		],
		[
			"unknown mixed inequality",
			ifExpr(neq(literal(1), literal("1")), safe, bad),
			true,
		],
		[
			"switch first match",
			switchExpr(
				term(literal(null)),
				[switchCase(literal(""), safe), switchCase(literal(null), bad)],
				bad,
			),
			false,
		],
		[
			"switch uncertain earlier match",
			switchExpr(
				term(literal(1)),
				[switchCase(literal("1"), bad), switchCase(literal(1), safe)],
				safe,
			),
			true,
		],
	] satisfies readonly (readonly [string, Expression, boolean])[])(
		"handles %s",
		(_name, value, rejected) => {
			expect(issues(eq(field("name"), value))).toEqual(
				rejected
					? [{ reason: "csql-string-not-quotable", path: ["right"] }]
					: [],
			);
		},
	);
});

it.each([
	[eq, eq],
	[neq, neq],
	[gt, lt],
	[gte, lte],
	[lt, gt],
	[lte, gte],
])(
	"canonicalizes each comparison direction recursively without rewriting runtime conditionals (%#)",
	(authoredComparison, normalizedComparison) => {
		for (const anchor of [term(field("age")), count(subcasePath("child"))]) {
			const runtime = ifExpr(
				gt(literal(2), literal(1)),
				term(literal(3)),
				term(literal(4)),
			);
			const authored = whenInput(
				query,
				not(
					exists(
						ancestorPath(relationStep("parent")),
						authoredComparison(runtime, anchor),
					),
				),
			);
			const before = structuredClone(authored);
			expect(normalizeCsqlPredicate(authored)).toEqual(
				whenInput(
					query,
					not(
						exists(
							ancestorPath(relationStep("parent")),
							normalizedComparison(anchor, runtime),
						),
					),
				),
			);
			expect(authored).toEqual(before);
		}
	},
);

describe("the three system dates", () => {
	const system = ["date_opened", "closed_on", "last_modified"] as const;

	it.each(system)("refuses is-blank on %s", (name) => {
		expect(
			checkCsqlRepresentability(
				isBlank(field(name)),
				csqlFixtureContext().types,
			),
		).toEqual([
			expect.objectContaining({
				reason: "system-datetime-value",
				details: { property: name, shape: "is-blank" },
			}),
		]);
	});

	it.each(system)(
		"refuses the null literal compared with %s by every operator",
		(name) => {
			const nullValue = literal(null);
			for (const predicate of [
				eq(field(name), nullValue),
				neq(field(name), nullValue),
				gt(field(name), nullValue),
				gte(nullValue, field(name)),
				lt(field(name), nullValue),
				lte(field(name), nullValue),
				isIn(field(name), nullValue),
				between(field(name), { lower: nullValue }),
			]) {
				expect(
					checkCsqlRepresentability(predicate, csqlFixtureContext().types).map(
						(issue) => [issue.reason, issue.details],
					),
				).toEqual([
					["system-datetime-value", { property: name, shape: "null-value" }],
				]);
			}
		},
	);

	it.each(system)(
		"accepts a date turned into a date and time, a date and time literal and now() on %s",
		(name) => {
			for (const value of [
				datetimeCoerce(term(dateLiteral("2026-01-01"))),
				datetimeLiteral("2026-01-01T00:00:00"),
				now(),
			]) {
				expect(
					checkCsqlRepresentability(
						gte(field(name), value),
						csqlFixtureContext().types,
					),
				).toEqual([]);
			}
		},
	);

	it("leaves is-blank and the null literal on any other property", () => {
		const context = csqlFixtureContext().types;
		expect(
			checkCsqlRepresentability(isBlank(field("visit_date")), context),
		).toEqual([]);
		expect(
			checkCsqlRepresentability(
				eq(field("visit_date"), literal(null)),
				context,
			),
		).toEqual([]);
	});
});

describe("the system dates at the gate", () => {
	function searchFiltering(filter: Expression) {
		const doc = produce(searchEmissionFixture("remote"), (draft) => {
			const config = draft.modules[draft.moduleOrder[0]].caseListConfig;
			if (!config) throw new Error("Search fixture needs a case list");
			config.filter = filter;
		});
		return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
			(error) => error.details?.reason === "system-datetime-value",
		);
	}

	it("refuses is-blank on date_opened in a search's Cases available rule, and says so", () => {
		const [error, ...rest] = searchFiltering(
			not(isBlank(prop("patient", "date_opened"))),
		);
		expect(rest).toEqual([]);
		expect(error?.code).toBe("CASE_LIST_CSQL_NOT_REPRESENTABLE");
		expect(error === undefined ? "" : userFacingError(error)).toBe(
			`CommCare's search can't ask whether "Date opened" is blank. Every case has one. Remove that check from "Followup"'s Cases available rule.`,
		);
	});

	it("refuses the null literal compared with last_modified, and admits a date and time", () => {
		const [error] = searchFiltering(
			eq(prop("patient", "last_modified"), literal(null)),
		);
		expect(error === undefined ? "" : userFacingError(error)).toBe(
			`"Last modified" is compared with a date and time. Give it a date and time in "Followup"'s Cases available rule, or remove that check.`,
		);
		expect(
			searchFiltering(
				gte(
					prop("patient", "date_opened"),
					datetimeCoerce(term(dateLiteral("2026-01-01"))),
				),
			),
		).toEqual([]);
	});
});

describe("positions decide what HQ reads", () => {
	const valueList = (...items: Expression[]): Expression => ({
		kind: "value-list",
		items: [items[0] ?? safe, ...items.slice(1)],
	});

	it.each([
		[
			"a fractional day count HQ's date() refuses",
			eq(field("dob"), dateCoerce(term(literal(1.5)))),
			[{ reason: "epoch-days-not-whole", path: ["right", "value"] }],
		],
		[
			"a decimal day count HQ itself would work out",
			eq(field("dob"), dateCoerce(double(term(literal("19000"))))),
			[{ reason: "epoch-days-not-whole", path: ["right", "value"] }],
		],
		[
			"a value only HQ computes, in an argument HQ reads as written",
			match(
				field("name"),
				datetimeCoerce(term(literal("2026-01-01"))),
				"starts-with",
			),
			[{ reason: "raw-argument-not-evaluated", path: ["value"] }],
		],
		[
			"a list ordered against a property",
			gt(field("name"), valueList(safe)),
			[{ reason: "value-list-placement", path: ["right"] }],
		],
		[
			"a list compared with the case status",
			eq(field("status"), valueList(safe)),
			[{ reason: "value-list-placement", path: ["right"] }],
		],
	] as const)("refuses %s", (_label, predicate, expected) => {
		expect(issues(predicate)).toEqual(expected);
	});

	it.each([
		["a whole day count", eq(field("dob"), dateCoerce(term(literal(19000))))],
		[
			"a decimal day count the device works out, held to a whole number there",
			eq(
				field("dob"),
				dateCoerce(arith("+", term(literal(18990)), double(term(query)))),
			),
		],
		["a list compared for equality", eq(field("name"), valueList(safe, bad))],
		["a clause that reads no case row", eq(literal("a"), literal("b"))],
		["an unanswered input's emptiness", isBlank(query)],
		[
			"a choice between clauses the device makes",
			ifExpr(dynamic, eq(field("name"), safe), matchAll()),
		],
		[
			"a choice whose condition reads the row",
			ifExpr(
				eq(field("age"), literal(1)),
				eq(field("name"), safe),
				matchNone(),
			),
		],
		[
			"a runtime radius and unit",
			within(field("location"), literal("1 2"), term(query), term(query)),
		],
		[
			"a selected value the device works out",
			{
				kind: "multi-select-contains",
				property: field("tags"),
				values: [literal("a"), term(query)],
				quantifier: "any",
			} satisfies Expression,
		],
		[
			"the record's case type",
			eq(
				term({ kind: "case-row-type" }),
				term({ kind: "case-type", caseType: "patient" }),
			),
		],
		["today as the worker's day", gte(field("dob"), today())],
	] as const)("admits %s", (_label, predicate) => {
		expect(issues(predicate)).toEqual([]);
	});
});

it("refuses a switch on a row value HQ can't compare, naming the selector", () => {
	const selector = switchExpr(
		concat(term(field("name")), term(literal("-x"))),
		[switchCase(literal("a-x"), { kind: "match-all" })],
		{ kind: "match-none" },
	);
	expect(issues(selector)).toEqual([
		{ reason: "comparison-needs-case-property", path: ["switch", "on"] },
	]);
	expect(
		issues(
			switchExpr(
				term(field("name")),
				[switchCase(literal("a"), { kind: "match-all" })],
				{ kind: "match-none" },
			),
		),
	).toEqual([]);
});

it("checks each case of a row-reading switch as the comparison it is written as", () => {
	// Each case is HQ's `on = when` (`emitter.ts::switchChoice`), so it gets
	// every check an authored `eq` of the two gets.
	const children = count(subcasePath("child"));
	const cases = (...whens: Parameters<typeof switchCase>[0][]) =>
		switchExpr(
			children,
			whens.map((when) => switchCase(when, matchAll())) as [
				ReturnType<typeof switchCase>,
				...ReturnType<typeof switchCase>[],
			],
			matchNone(),
		);
	expect(issues(cases(literal(2), literal(1.5), literal("many")))).toEqual(
		[1, 2].map((index) => ({
			reason: "subcase-count-needs-nonnegative-whole-number",
			path: ["switch", "cases", index, "when"],
		})),
	);
	expect(issues(eq(children, literal(1.5)))).toEqual([
		{
			reason: "subcase-count-needs-nonnegative-whole-number",
			path: ["right"],
		},
	]);
	expect(
		checkCsqlRepresentability(
			switchExpr(
				term(field("date_opened")),
				[switchCase(literal(null), matchAll())],
				matchNone(),
			),
			csqlFixtureContext().types,
		).map((issue) => [issue.reason, issue.path, issue.details]),
	).toEqual([
		[
			"system-datetime-value",
			["switch", "cases", 0, "when"],
			{ property: "date_opened", shape: "null-value" },
		],
	]);
});

it("refuses a list compared with a date and time, which HQ matches by text", () => {
	// HQ's `terms` on a custom property matches stored text, so a list can't
	// mean the moments its items name (finding 75); a system date is refused
	// as any list placement on one is. A date keeps its typed comparison.
	const types = csqlFixtureContext(csqlFunctionFixture()).types;
	const list: Expression = {
		kind: "value-list",
		items: [term(literal("2026-01-01T09:30:00Z"))],
	};
	const reasons = (predicate: Expression) =>
		checkCsqlRepresentability(predicate, types).map(({ reason, path }) => ({
			reason,
			path,
		}));
	for (const property of ["last_seen", "date_opened", "last_modified"])
		expect(reasons(eq(field(property), list))).toEqual([
			{ reason: "value-list-placement", path: ["right"] },
		]);
	expect(
		reasons(
			eq(field("visit_date"), {
				kind: "value-list",
				items: [term(literal("2026-01-01"))],
			}),
		),
	).toEqual([]);
	// The builder's line names the cause, which beside "is" is never the verb.
	const details = (predicate: Expression) =>
		checkCsqlRepresentability(predicate, types).map((issue) => issue.details);
	expect(details(eq(field("last_seen"), list))).toEqual([
		{ placement: "moment", property: "last_seen" },
	]);
	expect(details(neq(field("status"), list))).toEqual([
		{ placement: "anchor", property: "status" },
	]);
	expect(details(gt(field("visit_date"), list))).toEqual([undefined]);
});

it("refuses a case property among a list's values, which HQ's list can't hold", () => {
	// A case read keeps the value position, where the emitter has no print
	// for it.
	expect(
		issues(
			eq(field("name"), {
				kind: "value-list",
				items: [term(literal("north")), term(field("nickname"))],
			}),
		),
	).toEqual([
		{ reason: "case-property-on-value-side", path: ["right", "items", 1] },
	]);
});
