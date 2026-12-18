// Stored AST grammar: raw payloads, exact preservation, and isolated malformed
// neighbours. Schema admission is not type checking, carrier compatibility, or
// provider acceptance. Those are exercised at their owning boundaries.
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	expressionSchema,
	formFieldRefSchema,
	idOfSchema,
	relationPathSchema,
	termSchema,
} from "../types";

const inputUuid = testUuid("search-name");
const property = { kind: "prop", caseType: "patient", property: "case_name" };
const input = { kind: "input", searchInputUuid: inputUuid };
const literal = { kind: "literal", value: "Alice" };
const value = (term: unknown) => ({ kind: "term", term });
const comparison = { kind: "eq", left: value(property), right: value(literal) };
const path = {
	kind: "ancestor",
	via: [
		{ identifier: "parent", throughCaseType: "household" },
		{ identifier: "host" },
	],
};
const tableId = "018f3e8a-7b2c-7def-8abc-1234567890ab";
const columnId = "018f3e8a-7b2c-7def-8abc-1234567890ad";

// Each table contains concrete public payloads rather than a generated list of
// the schema's kinds. The values retain different operands and nested identity.
const terms = [
	property,
	input,
	literal,
	{ kind: "literal", value: null },
	{ kind: "literal", value: true },
	{ kind: "literal", value: 1.25 },
	{ kind: "literal", value: "2024-02-29", data_type: "date" },
	{ kind: "session-user", field: "assigned-region" },
	...[
		"userid",
		"username",
		"deviceid",
		"appversion",
		"drift",
		"window_width",
		"applanguage",
	].map((field) => ({
		kind: "session-context",
		field,
	})),
	{
		kind: "session-user-property",
		userPropertyUuid: testUuid("worker-region"),
	},
	{ kind: "field", uuid: testUuid("answer") },
	{ kind: "table-column", tableId, columnId },
	{ kind: "fixed-location", locationUuid: testUuid("clinic") },
	{
		kind: "owner-location-at-level",
		levelUuid: testUuid("district"),
		ownerCaseType: "patient",
	},
	{ ...property, via: path },
];
const relations = [
	{ kind: "self" },
	path,
	{ kind: "subcase", identifier: "parent" },
	{ kind: "subcase", identifier: "parent", ofCaseType: "visit" },
	{ kind: "any-relation", identifier: "linked", ofCaseType: "referral" },
	{ kind: "any-relation", identifier: "linked" },
];
const predicates = [
	...["eq", "neq", "gt", "gte", "lt", "lte"].map((kind) => ({
		...comparison,
		kind,
	})),
	{ kind: "and", clauses: [comparison, { kind: "not", clause: comparison }] },
	{ kind: "or", clauses: [comparison] },
	{ kind: "not", clause: comparison },
	{ kind: "when-input-present", input, clause: comparison },
	{
		kind: "in",
		left: value(property),
		values: [{ kind: "literal", value: null }, literal],
	},
	{
		kind: "within-distance",
		property,
		center: value(input),
		distance: 50,
		unit: "miles",
	},
	...["fuzzy", "phonetic", "fuzzy-date", "starts-with"].map((mode) => ({
		kind: "match",
		property,
		value: value(literal),
		mode,
	})),
	...["any", "all"].map((quantifier) => ({
		kind: "multi-select-contains",
		property,
		values: [literal, { kind: "literal", value: null }],
		quantifier,
	})),
	{ kind: "match-all" },
	{ kind: "match-none" },
	{ kind: "is-blank", left: value(input) },
	{ kind: "matches-pattern", left: value(input), pattern: "^[A-Z]\\d+$" },
	{
		kind: "between",
		left: value(property),
		lower: value(input),
		lowerInclusive: true,
		upperInclusive: false,
	},
	{
		kind: "between",
		left: value(property),
		upper: value(literal),
		lowerInclusive: false,
		upperInclusive: true,
	},
	{
		kind: "between",
		left: value(property),
		lower: value(input),
		upper: value(literal),
		lowerInclusive: false,
		upperInclusive: true,
	},
	...["exists", "missing"].flatMap((kind) =>
		relations.flatMap((via) => [
			{ kind, via },
			{ kind, via, where: comparison },
		]),
	),
];
const expressions = [
	value(property),
	{ kind: "today" },
	{ kind: "now" },
	{ kind: "id-of", opUuid: testUuid("create") },
	{ kind: "acting-user" },
	{ kind: "unowned" },
	{
		kind: "table-lookup",
		tableId,
		resultColumnId: columnId,
		where: comparison,
	},
	...["seconds", "minutes", "hours", "days", "weeks", "months", "years"].map(
		(interval) => ({
			kind: "date-add",
			date: { kind: "today" },
			interval,
			quantity: value({ kind: "literal", value: 2 }),
		}),
	),
	...["date-coerce", "datetime-coerce", "double"].map((kind) => ({
		kind,
		value: value(literal),
	})),
	...["+", "-", "*", "div", "mod"].map((op) => ({
		kind: "arith",
		op,
		left: value(property),
		right: value(literal),
	})),
	{ kind: "concat", parts: [value(literal)] },
	{
		kind: "concat",
		parts: [
			value(literal),
			value(input),
			{ kind: "concat", parts: [value(property)] },
		],
	},
	{
		kind: "coalesce",
		values: [value({ kind: "literal", value: null }), value(literal)],
	},
	{
		kind: "if",
		cond: comparison,
		// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
		then: value(literal),
		else: {
			kind: "if",
			cond: { kind: "match-none" },
			// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
			then: value(input),
			else: value(property),
		},
	},
	{
		kind: "switch",
		on: value(input),
		cases: [
			// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
			{ when: literal, then: value(property) },
			// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
			{ when: { kind: "literal", value: "Bob" }, then: value(input) },
		],
		fallback: value(literal),
	},
	{ kind: "count", via: path },
	{ kind: "count", via: path, where: comparison },
	...["short", "long", "iso", "%Y-%m-%d %H:%M:%S"].map((pattern) => ({
		kind: "format-date",
		date: { kind: "today" },
		pattern,
	})),
];

for (const [name, schema, samples] of [
	["term", termSchema, terms],
	["relation", relationPathSchema, relations],
	["predicate", expressionSchema, predicates],
	["expression", expressionSchema, expressions],
] as const) {
	describe(`${name} payload preservation`, () => {
		it.each(samples)("preserves $kind", (payload) => {
			expect(schema.parse(payload)).toStrictEqual(payload);
			expect(
				schema.safeParse({ ...payload, unrecognized: "must not disappear" })
					.success,
			).toBe(false);
		});
		it("refuses unknown and absent discriminators", () => {
			expect(schema.safeParse({ kind: "unrecognized" }).success).toBe(false);
			expect(schema.safeParse({}).success).toBe(false);
		});
	});
}

describe("isolated predicate slot failures", () => {
	const match = {
		kind: "match",
		property,
		value: value(literal),
		mode: "fuzzy",
	};
	it.each([
		[comparison, "right", undefined],
		[{ kind: "not", clause: comparison }, "clause", undefined],
		[
			{ kind: "when-input-present", input, clause: comparison },
			"clause",
			undefined,
		],
		[
			{ kind: "when-input-present", input, clause: comparison },
			"input",
			property,
		],
		[match, "property", input],
		[match, "mode", "regex"],
		[match, "mode", undefined],
		[match, "value", "Alice"],
		[
			{
				kind: "within-distance",
				property,
				center: value(input),
				distance: 50,
				unit: "miles",
			},
			"property",
			literal,
		],
		[
			{
				kind: "within-distance",
				property,
				center: value(input),
				distance: 50,
				unit: "miles",
			},
			"unit",
			"parsecs",
		],
		[
			{
				kind: "multi-select-contains",
				property,
				values: [literal],
				quantifier: "any",
			},
			"property",
			input,
		],
		[
			{
				kind: "multi-select-contains",
				property,
				values: [literal],
				quantifier: "any",
			},
			"quantifier",
			"majority",
		],
		[{ kind: "exists", via: path }, "via", undefined],
		[{ kind: "missing", via: path }, "via", { kind: "cousin" }],
		[{ kind: "is-blank", left: value(input) }, "left", undefined],
	] as const)("refuses %j with malformed %s", (valid, key, invalid) => {
		expect(expressionSchema.parse(valid)).toStrictEqual(valid);
		expect(
			expressionSchema.safeParse({ ...valid, [key]: invalid }).success,
		).toBe(false);
	});
	it("keeps empty literal match values structural, for the checker to refuse", () => {
		const payload = { ...match, value: value({ kind: "literal", value: "" }) };
		expect(expressionSchema.parse(payload)).toStrictEqual(payload);
	});
	it("keeps literal absence and self relations structural", () => {
		for (const payload of [
			{ kind: "is-blank", left: value(literal) },
			{ kind: "exists", via: { kind: "self" } },
		]) {
			expect(expressionSchema.parse(payload)).toStrictEqual(payload);
		}
	});
	it.each(["lowerInclusive", "upperInclusive"])(
		"requires %s independently",
		(flag) => {
			const payload = {
				kind: "between",
				left: value(property),
				lower: value(literal),
				lowerInclusive: true,
				upperInclusive: false,
			};
			expect(expressionSchema.parse(payload)).toStrictEqual(payload);
			expect(
				expressionSchema.safeParse({ ...payload, [flag]: undefined }).success,
			).toBe(false);
		},
	);
	it("requires a bound and preserves both mixed inclusivity flags", () => {
		expect(
			expressionSchema.safeParse({
				kind: "between",
				left: value(property),
				lowerInclusive: false,
				upperInclusive: true,
			}).success,
		).toBe(false);
	});
	it.each([
		0,
		-1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
	])("refuses nonpositive/nonfinite radius %s", (distance) => {
		expect(
			expressionSchema.safeParse({
				kind: "within-distance",
				property,
				center: value(input),
				distance,
				unit: "miles",
			}).success,
		).toBe(false);
	});
	it.each([
		[3, false],
		[0, false],
		[-3, true],
	])(
		"refuses a radius spelled as the negation of %s unless it is more than zero",
		(radius, admitted) => {
			expect(
				expressionSchema.safeParse({
					kind: "within-distance",
					property,
					center: value(input),
					distance: {
						kind: "negate",
						value: { kind: "term", term: { kind: "literal", value: radius } },
					},
					unit: "miles",
				}).success,
			).toBe(admitted);
		},
	);
	it.each(["miles", "kilometers"])(
		"refuses meter conversion overflow for %s",
		(unit) => {
			const payload = {
				kind: "within-distance",
				property,
				center: value(input),
				distance: 1,
				unit,
			};
			expect(expressionSchema.parse(payload)).toStrictEqual(payload);
			const result = expressionSchema.safeParse({
				...payload,
				distance: Number.MAX_VALUE,
			});
			expect(result.success).toBe(false);
			if (!result.success)
				expect(result.error.issues).toContainEqual(
					expect.objectContaining({
						path: ["distance"],
						message: "Distance is too large to convert to meters.",
					}),
				);
		},
	);
	it.each(["in", "multi-select-contains"])(
		"requires a non-null value in %s",
		(kind) => {
			const base =
				kind === "in"
					? { kind, left: value(property) }
					: { kind, property, quantifier: "any" };
			for (const values of [
				[],
				[{ kind: "literal", value: null }],
				[
					{ kind: "literal", value: null },
					{ kind: "literal", value: null },
				],
			]) {
				expect(expressionSchema.safeParse({ ...base, values }).success).toBe(
					false,
				);
			}
			expect(
				expressionSchema.parse({
					...base,
					values: [{ kind: "literal", value: null }, literal],
				}),
			).toStrictEqual({
				...base,
				values: [{ kind: "literal", value: null }, literal],
			});
		},
	);
	it.each(["and", "or"])("refuses an empty %s", (kind) => {
		expect(expressionSchema.safeParse({ kind, clauses: [] }).success).toBe(
			false,
		);
	});
	it("stores Java pattern text without pretending to compile it", () => {
		const payload = {
			kind: "matches-pattern",
			left: value(input),
			pattern: "[",
		};
		expect(expressionSchema.parse(payload)).toStrictEqual(payload);
	});
});

describe("isolated expression slot failures", () => {
	it.each([
		[value(literal), "term", undefined],
		[
			{
				kind: "date-add",
				date: { kind: "today" },
				interval: "days",
				quantity: value(literal),
			},
			"interval",
			"fortnights",
		],
		[
			{ kind: "arith", op: "+", left: value(property), right: value(literal) },
			"op",
			"**",
		],
		[
			{ kind: "arith", op: "+", left: value(property), right: value(literal) },
			"right",
			undefined,
		],
		[{ kind: "concat", parts: [value(literal)] }, "parts", []],
		[{ kind: "coalesce", values: [value(literal)] }, "values", []],
		[
			{
				kind: "switch",
				on: value(input),
				// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
				cases: [{ when: literal, then: value(property) }],
				fallback: value(literal),
			},
			"cases",
			[],
		],
		[
			{
				kind: "switch",
				on: value(input),
				// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
				cases: [{ when: literal, then: value(property) }],
				fallback: value(literal),
			},
			"fallback",
			undefined,
		],
		[
			{
				kind: "if",
				cond: comparison,
				// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
				then: value(property),
				else: value(input),
			},
			"cond",
			undefined,
		],
		[
			{
				kind: "if",
				cond: comparison,
				// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
				then: value(property),
				else: value(input),
			},
			"else",
			undefined,
		],
	] as const)("refuses %j with malformed %s", (valid, key, invalid) => {
		expect(expressionSchema.parse(valid)).toStrictEqual(valid);
		expect(
			expressionSchema.safeParse({ ...valid, [key]: invalid }).success,
		).toBe(false);
	});
	it("refuses removed stored discriminators", () => {
		expect(
			expressionSchema.safeParse({ kind: "is-null", left: value(property) })
				.success,
		).toBe(false);
		expect(
			expressionSchema.safeParse({
				kind: "unwrap-list",
				value: value(property),
			}).success,
		).toBe(false);
	});
	it("validates both recursive families down to the nested leaf", () => {
		const payload = {
			kind: "eq",
			left: {
				kind: "if",
				cond: {
					kind: "exists",
					via: path,
					where: { kind: "when-input-present", input, clause: comparison },
				},
				// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
				then: {
					kind: "count",
					via: path,
					where: { kind: "not", clause: comparison },
				},
				else: {
					kind: "switch",
					on: value(input),
					// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
					cases: [{ when: literal, then: value(property) }],
					fallback: value(literal),
				},
			},
			right: value(literal),
		};
		expect(expressionSchema.parse(payload)).toStrictEqual(payload);
		const malformed = structuredClone(payload);
		malformed.left.else.cases[0].when.kind = "prop";
		expect(expressionSchema.safeParse(malformed).success).toBe(false);
	});
});

describe("identity and identifier boundaries", () => {
	it.each([
		"",
		"bad name",
		"name/slash",
		"name'); injected",
		"9name",
		"date-opened",
		"external-id",
	])("refuses a read of property %s", (propertyName) => {
		expect(
			termSchema.safeParse({ ...property, property: propertyName }).success,
		).toBe(false);
	});
	it("admits a read of a saved `name` leaf, which a device keeps as its own property", () => {
		// `casePropertyName.ts::readCasePropertyNameSchema`: a saved form can
		// write `name` beside the display name, and a read reaches that value.
		expect(termSchema.parse({ ...property, property: "name" })).toStrictEqual({
			...property,
			property: "name",
		});
	});
	it.each(["case_name", "A", "a-b", "a_b9", "_name", "Ωprobe", "first.name"])(
		"admits a read of property %s",
		(propertyName) => {
			expect(
				termSchema.parse({ ...property, property: propertyName }),
			).toStrictEqual({ ...property, property: propertyName });
		},
	);
	it.each(["9patient", "_patient", "1st-visit"])(
		"admits case-type identifier %s",
		(caseType) => {
			expect(termSchema.parse({ ...property, caseType })).toStrictEqual({
				...property,
				caseType,
			});
		},
	);
	it.each(["", "patient' or 1=1", "with whitespace", "visité"])(
		"refuses case-type identifier %s",
		(caseType) => {
			expect(termSchema.safeParse({ ...property, caseType }).success).toBe(
				false,
			);
		},
	);
	// A case index is a single XML child name: HQ's page saves `site-link`
	// and `site.link`, and Core's lexer reads each as one name step.
	it.each(["parent", "_custom", "host9", "site-link", "site.link"])(
		"admits relation identifier %s",
		(identifier) => {
			const payload = { kind: "ancestor", via: [{ identifier }] };
			expect(relationPathSchema.parse(payload)).toStrictEqual(payload);
		},
	);
	it.each([
		"parent') or 1=1",
		"with whitespace",
		"parent/*",
		"9parent",
		"-parent",
		".parent",
	])("refuses relation identifier %s", (identifier) => {
		expect(
			relationPathSchema.safeParse({
				kind: "ancestor",
				via: [{ identifier }],
			}).success,
		).toBe(false);
	});
	it("rejects empty paths and malformed destination qualifiers independently", () => {
		expect(
			relationPathSchema.safeParse({ kind: "ancestor", via: [] }).success,
		).toBe(false);
		expect(
			relationPathSchema.safeParse({
				kind: "ancestor",
				via: [{ identifier: "parent", throughCaseType: "with whitespace" }],
			}).success,
		).toBe(false);
		expect(
			relationPathSchema.safeParse({
				kind: "subcase",
				identifier: "parent",
				ofCaseType: "ref/erral",
			}).success,
		).toBe(false);
	});
	it.each(["assigned-region", "_district", "district9"])(
		"admits external worker field %s",
		(field) => {
			expect(termSchema.parse({ kind: "session-user", field })).toStrictEqual({
				kind: "session-user",
				field,
			});
		},
	);
	it.each(["field/with/slashes", "field space", "9field"])(
		"refuses external worker field %s",
		(field) => {
			expect(
				termSchema.safeParse({ kind: "session-user", field }).success,
			).toBe(false);
		},
	);
	it.each(["not_a_metadata_key"])(
		"refuses unexposed context field %s",
		(field) => {
			expect(
				termSchema.safeParse({ kind: "session-context", field }).success,
			).toBe(false);
		},
	);
	it("requires search identity and refuses a second mutable name beside it", () => {
		expect(termSchema.parse(input)).toStrictEqual(input);
		expect(
			termSchema.safeParse({ ...input, name: "name_search" }).success,
		).toBe(false);
		expect(
			termSchema.safeParse({ kind: "input", name: "name_search" }).success,
		).toBe(false);
		expect(
			termSchema.safeParse({ ...input, searchInputUuid: "name_search" })
				.success,
		).toBe(false);
	});
	it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
		"refuses nonfinite literal %s",
		(number) => {
			expect(
				termSchema.safeParse({ kind: "literal", value: number }).success,
			).toBe(false);
		},
	);
});

describe("operation identity JSON Schema", () => {
	it.each([
		[
			formFieldRefSchema,
			{ kind: "field", uuid: testUuid("form-answer") },
			"uuid",
		],
		[
			idOfSchema,
			{ kind: "id-of", opUuid: testUuid("create-operation") },
			"opUuid",
		],
	] as const)(
		"preserves admission after schema conversion",
		(schema, valid, key) => {
			const ajv = new Ajv2020({ strict: false });
			addFormats(ajv);
			const validate = ajv.compile(z.toJSONSchema(schema));
			expect(validate(valid)).toBe(true);
			for (const invalid of [
				{ ...valid, [key]: "" },
				{ ...valid, [key]: "mutable-name" },
				{ ...valid, extra: true },
			]) {
				expect(schema.safeParse(invalid).success).toBe(false);
				expect(validate(invalid)).toBe(false);
			}
		},
	);
});
