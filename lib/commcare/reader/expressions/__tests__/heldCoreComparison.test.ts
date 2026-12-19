/**
 * An HQ comparison can have the same operands as a Nova-authored comparison
 * and a different result. Exercise both through the reader and production
 * printer, including folds that would otherwise discard the operator.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { parseFormExpression } from "@/lib/commcare/xpath/expressionAst";
import { slotContext } from "@/lib/domain/expression/context";
import {
	type Expression,
	expressionSchema,
	type SlotContextRef,
} from "@/lib/domain/expression/types";
import { calculatedColumn } from "@/lib/domain/modules";
import { sameXPathText } from "../../syntaxCompare";
import { canonicalExpression } from "../canonical";
import { readExpressions } from "../index";
import { printSlot } from "../readExpression";
import { fieldNamed, readEnv, registration } from "./expressionReadFixture";

const FIRST = "'2020-01-01T00:00:00.000Z'";
const LAST = "'2020-01-02T00:00:00.000Z'";
const column = testUuid("comparison-column");
const doc = buildDoc({
	caseTypes: [
		{
			name: "visit",
			properties: [{ name: "seen", label: "Seen", data_type: "datetime" }],
		},
	],
	modules: [
		{
			name: "Visits",
			caseType: "visit",
			caseListConfig: {
				columns: [
					calculatedColumn(column, "Timing", {
						kind: "term",
						term: { kind: "literal", value: "" },
					}),
				],
				searchInputs: [],
			},
			forms: [
				{
					name: "Visit",
					type: "followup",
					fields: [
						f({ kind: "datetime", id: "start", label: "Start" }),
						f({ kind: "text", id: "note", label: "Note" }),
					],
				},
			],
		},
	],
});
const moduleUuid = doc.moduleOrder[0] as (typeof doc.moduleOrder)[number];
const filter = {
	entity: "module",
	uuid: moduleUuid,
	slot: "case_list_filter",
} as const;
const calculated = {
	entity: "module",
	uuid: moduleUuid,
	slot: "case_list_column_expression",
	member: { columnUuid: column },
} as const;
const relevant = {
	entity: "field",
	uuid: fieldNamed(doc, "note"),
	slot: "relevant",
} as const;

function roundTrip(ref: SlotContextRef, text: string) {
	const env = readEnv({ recordDialect: recordDialectRoundTrip });
	const first = readExpressions(doc, [registration(doc, ref, text)], env);
	expect(first.circumstances).toEqual([]);
	expect(first.rewrites).toEqual([]);
	const tree = expressionSchema.parse(first.bound[0]);
	const context = slotContext(first.doc, ref, new Map());
	if (!context) throw new Error("Missing expression context");
	expect(canonicalExpression(tree, context)).toEqual(tree);
	const wire = printSlot(first.doc, ref, tree, env);
	expect(sameXPathText(wire, text, { ruleSet: context.ruleSet }), wire).toBe(
		true,
	);
	const next = readExpressions(
		first.doc,
		[registration(first.doc, ref, wire)],
		env,
	);
	expect(next.bound[0]).toEqual(tree);
	return tree;
}

describe("bare date and time comparisons read from a device expression", () => {
	it.each([
		[filter, `now() > ${FIRST}`, "gt"],
		[filter, `${FIRST} < ${LAST}`, "lt"],
		[filter, `${FIRST} <= now()`, "lte"],
		[filter, "now() = today()", "eq"],
		[filter, `seen != ${FIRST}`, "neq"],
		[filter, `now() < if(seen = '', ${FIRST}, ${LAST})`, "lt"],
		[relevant, "/data/start >= now()", "gte"],
		[relevant, `now() = ${FIRST}`, "eq"],
		[relevant, "/data/start > '2020-01-01T10:00:00.1234'", "gt"],
		[relevant, "'2020-01-01T10:00:00.123456Z' < /data/start", "lt"],
		[relevant, "/data/start = '2020-01-01T10:00:00.123456Z'", "eq"],
		[
			relevant,
			"now() < coalesce(/data/start, '2020-01-01T10:00:00.1234Z')",
			"lt",
		],
	] as const)("keeps the incoming test in %s for %s", (ref, text, kind) => {
		expect(roundTrip(ref, text)).toMatchObject({
			kind,
			heldCoreComparison: true,
		});
	});

	it.each(["=", "!="])(
		"compares two quoted values as their original text under %s",
		(operator) => {
			const sameInstant = "'2019-12-31T19:00:00.000-05:00'";
			const test = roundTrip(filter, `${FIRST} ${operator} ${sameInstant}`);
			expect(test).not.toHaveProperty("heldCoreComparison");
			expect(test).not.toHaveProperty("left.term.data_type");
			expect(test).not.toHaveProperty("right.term.data_type");
		},
	);

	it.each(["=", "!="])(
		"keeps bare %s when both sides supply date-shaped branches",
		(operator) => {
			const literals = `if(seen = '', ${FIRST}, ${LAST})`;
			const known = `coalesce(seen, ${FIRST})`;
			const test = roundTrip(filter, `${literals} ${operator} ${known}`);
			expect(test).toHaveProperty("heldCoreComparison", true);
			expect(test).toHaveProperty("left.then.term.data_type", "datetime");
			expect(test).toHaveProperty("left.else.term.data_type", "datetime");
			expect(
				roundTrip(filter, `${known} ${operator} ${literals}`),
			).toHaveProperty("heldCoreComparison", true);
		},
	);

	it("keeps the individual operators in ranges, memberships and nested tests", () => {
		const held = { heldCoreComparison: true };
		expect(
			roundTrip(filter, `now() >= ${FIRST} and now() < ${LAST}`),
		).toMatchObject({ kind: "and", clauses: [held, held] });
		expect(
			roundTrip(filter, `now() = ${FIRST} or now() = ${LAST}`),
		).toMatchObject({ kind: "or", clauses: [held, held] });
		expect(
			roundTrip(
				calculated,
				`if(now() = ${FIRST}, 'one', if(now() = ${LAST}, 'two', 'other'))`,
			),
		).toMatchObject({ kind: "if", cond: held, else: { cond: held } });
	});

	it.each([FIRST, LAST])(
		"keeps only the original test when adding a test against %s",
		(added) => {
			const current = roundTrip(relevant, `now() > ${FIRST}`);
			const edited = parseFormExpression(
				`not(now() > ${FIRST}) or now() > ${added}`,
				{ doc, slot: relevant, current, lookup: "unavailable" },
			);
			if (!edited.ok || edited.expression?.kind !== "or")
				throw new Error(JSON.stringify(edited));
			const [kept, authored] = edited.expression.clauses;
			expect(kept).toEqual({ kind: "not", clause: current });
			if (!authored) throw new Error("Missing new comparison");
			expect(authored).not.toHaveProperty("heldCoreComparison");
			const wire = printSlot(doc, relevant, authored, readEnv());
			expect(wire).toContain("substr(");
			expect(roundTrip(relevant, wire)).not.toHaveProperty(
				"heldCoreComparison",
			);
		},
	);

	it("reserves the original position of identical bare and lowered tests on an unrelated edit", () => {
		const held = roundTrip(relevant, `now() > ${FIRST}`);
		if (held.kind !== "gt") throw new Error("Missing incoming test");
		const { heldCoreComparison: _, ...authored } = held;
		const current = {
			kind: "or",
			clauses: [authored, held],
		} satisfies Expression;
		const edited = parseFormExpression(
			`now() > ${FIRST} or now() > ${FIRST} or now() > ${LAST}`,
			{ doc, slot: relevant, current, lookup: "unavailable" },
		);
		if (!edited.ok || edited.expression?.kind !== "or")
			throw new Error(JSON.stringify(edited));
		expect(edited.expression.clauses.slice(0, 2)).toEqual(current.clauses);
	});

	it("keeps a form comparison inside its moved group before assigning a new copy", () => {
		const value = `now() > ${FIRST}`;
		const group = `${value} and 1 = 1`;
		const current = roundTrip(relevant, group);
		const edited = parseFormExpression(`${value} or (${group})`, {
			doc,
			slot: relevant,
			current,
			lookup: "unavailable",
		});
		if (!edited.ok || edited.expression?.kind !== "or")
			throw new Error(JSON.stringify(edited));
		const [added, moved] = edited.expression.clauses;
		expect(added).not.toHaveProperty("heldCoreComparison");
		expect(moved).toEqual(current);
	});

	it("keeps bare equalities inside the operand of a newly lowered comparison", () => {
		const left = roundTrip(
			calculated,
			`if(seen = ${FIRST}, now(), if(seen = ${LAST}, now(), seen))`,
		);
		expect(left).toMatchObject({
			kind: "if",
			cond: { heldCoreComparison: true },
			else: { cond: { heldCoreComparison: true } },
		});
		const edited: Expression = {
			kind: "if",
			cond: { kind: "gt", left, right: { kind: "now" } },
			// biome-ignore lint/suspicious/noThenProperty: The persisted branch is data, not a callable thenable.
			then: { kind: "term", term: { kind: "literal", value: "yes" } },
			else: { kind: "term", term: { kind: "literal", value: "no" } },
		};
		const wire = printSlot(doc, calculated, edited, readEnv());
		expect(wire).toContain("substr(");
		expect(roundTrip(calculated, wire)).toEqual(edited);
	});

	it("recognizes an already lowered record comparison as an instant comparison", () => {
		const authored: Expression = {
			kind: "gt",
			left: { kind: "now" },
			right: {
				kind: "term",
				term: {
					kind: "literal",
					value: "2020-01-01T00:00:00.000Z",
					data_type: "datetime",
				},
			},
		};
		const wire = printSlot(doc, filter, authored, readEnv());
		expect(wire).toContain("substr(");
		expect(roundTrip(filter, wire)).toEqual(authored);
	});
});
