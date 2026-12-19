import { describe, expect, it } from "vitest";
import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
import {
	ANY_CONSTRAINT,
	arith,
	comparisonObjectConstraint,
	gt,
	ifExpr,
	literal,
	matchAll,
	prop,
	term,
	today,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { expressionEditorErrors } from "../expressionEditorValidity";

const vocabulary = {
	caseTypes: [
		{
			name: "patient",
			properties: [
				{ name: "age", label: proseText("Age"), data_type: "int" as const },
			],
		},
	],
	knownInputs: [],
	currentCaseType: "patient",
};
const context = expressionEditorFixture("calculated-column", vocabulary).context
	.expressionContext;
const menu = expressionEditorFixture("global-condition", vocabulary).context
	.expressionContext;
describe("expression editor error projection", () => {
	it("keeps precise nested checker paths and adds no second operator finding", () => {
		const errors = expressionEditorErrors(
			gt(arith("+", term(literal("text")), term(literal(1))), literal(0)),
			menu,
			ANY_CONSTRAINT,
		);
		expect(errors.map(({ code, path }) => ({ code, path }))).toEqual([
			{ code: "number-value", path: ["left", "left"] },
		]);
	});
	it("reports root slot mismatch and accepts the corresponding numeric value", () => {
		const constraint = comparisonObjectConstraint("eq", "int");
		expect(
			expressionEditorErrors(today(), context, constraint).map(
				({ code, path }) => ({ code, path }),
			),
		).toEqual([{ code: "constraint-value", path: [] }]);
		expect(
			expressionEditorErrors(term(prop("patient", "age")), context, constraint),
		).toEqual([]);
	});
	it("accepts mixed arithmetic in a column but keeps branch errors in a menu condition", () => {
		const choice = ifExpr(matchAll(), term(literal(1)), term(literal("text")));
		expect(expressionEditorErrors(choice, context, ANY_CONSTRAINT)).toEqual([]);
		const sum = arith("+", choice, term(literal(2)));
		expect(expressionEditorErrors(sum, context, ANY_CONSTRAINT)).toEqual([]);
		const errors = expressionEditorErrors(
			gt(sum, literal(0)),
			menu,
			ANY_CONSTRAINT,
		);
		expect(errors.map(({ code, path }) => ({ code, path }))).toContainEqual({
			code: "branch-values",
			path: ["left", "left", "if"],
		});
	});
	it("does not invent a root type diagnostic when the referenced type is unavailable", () => {
		const errors = expressionEditorErrors(
			term(prop("patient", "missing")),
			context,
			comparisonObjectConstraint("eq", "int"),
		);
		expect(errors.map(({ code }) => code)).toEqual(["unknown-property"]);
	});
});
