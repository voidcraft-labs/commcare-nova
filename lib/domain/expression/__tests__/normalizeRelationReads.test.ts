// lib/domain/expression/__tests__/normalizeRelationReads.test.ts
//
// Structural tests for the CSQL relation-read adapter. They exercise the
// transform at its own boundary; native consumer tests own wire acceptance.
// The shared evaluation-scope pass runs before this grammar adapter in public
// compilation, so direct candidate tests here need not represent full apps.

import { describe, expect, it } from "vitest";
import {
	ancestorPath,
	and,
	anyRelationPath,
	arith,
	between,
	eq,
	exists,
	gt,
	gte,
	isBlank,
	literal,
	lt,
	lte,
	match,
	multiSelectAll,
	prop,
	relationStep,
	subcasePath,
	term,
	within,
} from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";
import {
	normalizeRelationPropertyReads as normalizeReads,
	normalizeRelationPredicateSubjects as normalizeSubjects,
	type RelationReadNormalizationContext,
} from "../normalizeRelationReads";
import type { Expression } from "../types";

const context: RelationReadNormalizationContext = {
	caseTypes: [
		{ name: "household", properties: [] },
		{ name: "patient", parent_type: "household", properties: [] },
		{ name: "child", parent_type: "patient", properties: [] },
	],
	currentCaseType: "household",
};
const normalizeRelationPropertyReads = (
	expression: Expression,
	overrides: Partial<RelationReadNormalizationContext> = {},
) => normalizeReads(expression, { ...context, ...overrides });
const normalizeRelationPredicateSubjects = (expression: Expression) =>
	normalizeSubjects(expression, context);

describe("normalizeRelationPropertyReads", () => {
	// CCHQ's CSQL grammar exposes relational reads only through
	// `ancestor-exists` / `subcase-exists` query functions. The
	// via-lift rewrites every operator-direct `prop(via)` reference
	// into an enclosing `exists` envelope before the value-expression
	// emitter runs. These tests pin the AST shape the rewrite
	// produces; the wire-form assertions live in
	// `lib/commcare/csql/__tests__/emitter.test.ts`.

	it("rewrites eq with ancestor via on LHS into exists envelope", () => {
		const result = normalizeRelationPropertyReads(
			eq(
				prop("patient", "case_name", ancestorPath(relationStep("parent"))),
				literal("Alice"),
			),
		);
		// The outer predicate is an `exists` with the via attached;
		// the inner `where` carries the same comparison shape with
		// the property's via stripped.
		expect(result).toEqual(
			exists(
				ancestorPath(relationStep("parent")),
				eq(prop("household", "case_name"), literal("Alice")),
			),
		);
	});

	it("keeps physical Search keys distinct when lifting related reads", () => {
		const via = ancestorPath(relationStep("parent"));
		const savedKey = {
			kind: "prop",
			caseType: "household",
			property: "case_id",
			searchStoredKey: true,
		} as const;
		expect(
			normalizeRelationPropertyReads(
				eq(term({ ...savedKey, caseType: "patient", via }), literal("19")),
			),
		).toEqual(exists(via, eq(term(savedKey), literal("19"))));
	});

	it("keeps the native step a lifted Search index key was written with", () => {
		const via = ancestorPath(relationStep("parent"));
		const indexKey = {
			kind: "prop",
			caseType: "household",
			property: "region[1]",
			searchIndexKey: "step",
			searchIndexSource: "region[ 1 ]",
		} as const;
		expect(
			normalizeRelationPropertyReads(
				eq(term({ ...indexKey, caseType: "patient", via }), literal("north")),
			),
		).toEqual(exists(via, eq(term(indexKey), literal("north"))));
	});

	it("reverses an ordered comparison when lifting its right operand", () => {
		const via = subcasePath("parent", "patient");
		const authored = gt(literal(18), prop("household", "age", via));
		const before = structuredClone(authored);
		expect(normalizeRelationPropertyReads(authored)).toEqual(
			exists(via, lt(prop("patient", "age"), literal(18))),
		);
		expect(authored).toEqual(before);
	});

	it("rewrites is-blank with subcase via on its left operand into exists envelope", () => {
		const result = normalizeRelationPropertyReads(
			isBlank(prop("patient", "case_name", subcasePath("child", "child"))),
		);
		expect(result).toEqual(
			exists(
				subcasePath("child", "child"),
				isBlank(prop("child", "case_name")),
			),
		);
	});

	it("rewrites any-relation via into an OR of direction-specific envelopes", () => {
		const result = normalizeRelationPropertyReads(
			eq(
				prop("household", "case_name", anyRelationPath("rel", "patient")),
				literal("Alice"),
			),
		);
		// `any-relation` has no direct CCHQ wire form; the rewrite
		// expands to OR-of-direction-specific envelopes, mirroring
		// the wire lowering's any-relation expansion at
		// `xpath/wire/rowScope.ts::immediateRelationPresence`.
		const inner = eq(prop("patient", "case_name"), literal("Alice"));
		expect(result).toEqual({
			kind: "or",
			clauses: [
				exists(ancestorPath(relationStep("rel", "patient")), inner),
				exists(subcasePath("rel", "patient"), inner),
			],
		});
	});

	it("resolves an unqualified destination case type from schema context", () => {
		const result = normalizeRelationPropertyReads(
			eq(
				prop("household", "case_name", subcasePath("parent")),
				literal("Alice"),
			),
			{
				caseTypes: [
					{ name: "household", properties: [] },
					{
						name: "patient",
						parent_type: "household",
						properties: [
							{
								name: "case_name",
								label: proseText("Case name"),
								data_type: "text",
							},
						],
					},
				],
			},
		);
		expect(result).toEqual(
			exists(
				subcasePath("parent"),
				eq(prop("patient", "case_name"), literal("Alice")),
			),
		);
	});

	it("uses independent relation quantifiers for generic between bounds", () => {
		const via = subcasePath("parent", "patient");
		const result = normalizeRelationPropertyReads(
			between(prop("household", "age", via), {
				lower: literal(20),
				upper: literal(25),
			}),
		);
		expect(result).toEqual(
			and(
				exists(via, gte(prop("patient", "age"), literal(20))),
				exists(via, lte(prop("patient", "age"), literal(25))),
			),
		);
	});

	it("preserves relational reads below non-native scalar expressions", () => {
		const viaProperty = prop(
			"household",
			"age",
			subcasePath("parent", "patient"),
		);
		const predicate = eq(
			arith("+", term(viaProperty), term(literal(1))),
			literal(22),
		);
		expect(normalizeRelationPropertyReads(predicate)).toEqual(predicate);
	});

	it("preserves mixed scopes for on-device and SQL-specific compilation", () => {
		const predicate = eq(
			prop("household", "region"),
			prop("household", "case_name", subcasePath("parent", "patient")),
		);
		expect(normalizeRelationPropertyReads(predicate)).toBe(predicate);
		expect(() =>
			normalizeRelationPropertyReads(predicate, {
				unsupportedPropertyOperands: "throw",
			}),
		).toThrow(/multiple-property-scopes/);
	});

	it("keeps same-relation property pairs for on-device but fails closed for CSQL", () => {
		const via = subcasePath("parent", "patient");
		const predicate = eq(
			prop("household", "case_name", via),
			prop("household", "nickname", via),
		);
		expect(normalizeRelationPropertyReads(predicate)).toBe(predicate);
		expect(() =>
			normalizeRelationPropertyReads(predicate, {
				unsupportedPropertyOperands: "throw",
			}),
		).toThrow(/case-property-on-value-side/);
	});

	it("rewrites nested vias inside an authored exists envelope's where clause", () => {
		// The authored `exists` envelope walks one relation; the
		// inner predicate carries a further via on `prop`. The
		// rewrite nests envelopes so each via emits its own
		// direction-specific query function call.
		const result = normalizeRelationPropertyReads(
			exists(
				subcasePath("child", "child"),
				eq(
					prop("child", "label", ancestorPath(relationStep("parent"))),
					literal("Alice"),
				),
			),
		);
		expect(result).toEqual(
			exists(
				subcasePath("child", "child"),
				exists(
					ancestorPath(relationStep("parent")),
					eq(prop("patient", "label"), literal("Alice")),
				),
			),
		);
	});

	it("is idempotent — second pass produces the same AST", () => {
		const p = eq(
			prop("patient", "case_name", ancestorPath(relationStep("parent"))),
			literal("Alice"),
		);
		const first = normalizeRelationPropertyReads(p, {
			currentCaseType: "patient",
		});
		const second = normalizeRelationPropertyReads(first, {
			currentCaseType: "patient",
		});
		expect(second).toEqual(first);
	});

	it("preserves a predicate with no relation walk", () => {
		const p = eq(prop("patient", "case_name"), literal("Alice"));
		const result = normalizeRelationPropertyReads(p);
		expect(result).toEqual(p);
	});
});

describe("normalizeRelationPredicateSubjects", () => {
	const via = subcasePath("parent", "patient");

	it("wraps related match, multi-select, and distance subjects", () => {
		expect(
			normalizeRelationPredicateSubjects(
				match(prop("household", "case_name", via), "Ali", "starts-with"),
			),
		).toEqual(
			exists(via, match(prop("patient", "case_name"), "Ali", "starts-with")),
		);
		expect(
			normalizeRelationPredicateSubjects(
				multiSelectAll(
					prop("household", "tags", via),
					literal("urgent"),
					literal("review"),
				),
			),
		).toEqual(
			exists(
				via,
				multiSelectAll(
					prop("patient", "tags"),
					literal("urgent"),
					literal("review"),
				),
			),
		);
		expect(
			normalizeRelationPredicateSubjects(
				within(
					prop("household", "location", via),
					literal("42 -71"),
					10,
					"miles",
				),
			),
		).toEqual(
			exists(
				via,
				within(prop("patient", "location"), literal("42 -71"), 10, "miles"),
			),
		);
	});

	it("leaves general comparison and between node-set operands authored", () => {
		const comparison = eq(
			prop("household", "case_name", via),
			literal("Alice"),
		);
		const range = between(prop("household", "age", via), {
			lower: literal(18),
			upper: literal(65),
		});
		expect(normalizeRelationPredicateSubjects(comparison)).toBe(comparison);
		expect(normalizeRelationPredicateSubjects(range)).toBe(range);
	});
});

describe("authoritative relation destinations", () => {
	it("resolves an unqualified inner property from its quantifier's row", () => {
		const authored = exists(
			subcasePath("parent", "patient"),
			eq(
				{
					kind: "prop",
					property: "name",
					via: ancestorPath(relationStep("parent")),
				},
				literal("A"),
			),
		);
		expect(normalizeRelationPropertyReads(authored)).toEqual(
			exists(
				subcasePath("parent", "patient"),
				exists(
					ancestorPath(relationStep("parent")),
					eq(prop("household", "name"), literal("A")),
				),
			),
		);
	});
	it("rejects an invalid path instead of retaining its origin as the inner row", () => {
		expect(() =>
			normalizeRelationPropertyReads(
				eq(
					prop("household", "name", ancestorPath(relationStep("parent"))),
					literal("A"),
				),
			),
		).toThrow("has no parent_type");
	});
	it("leaves a query-local expression outside native CSQL relation lifting", () => {
		const expression: Expression = {
			kind: "project",
			of: {
				kind: "cases",
				source: "casedb",
				where: [eq(prop("patient", "name"), literal("A"))],
			},
			value: prop("patient", "name"),
		};
		expect(normalizeRelationPropertyReads(expression)).toBe(expression);
	});
});
