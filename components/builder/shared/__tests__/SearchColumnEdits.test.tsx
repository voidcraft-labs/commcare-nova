import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { columnExpressionOptions } from "@/lib/doc/hooks/predicateVerdicts";
import { columnSearchPlacement } from "@/lib/doc/hooks/useEntity";
import { calculatedColumn, simpleSearchInputDef } from "@/lib/domain";
import {
	ANY_CONSTRAINT,
	type Expression,
	input,
	literal,
	prop,
	slotContext,
	switchCase,
	switchExpr,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { expressionEditorErrors } from "../expressionEditorValidity";
import { workbenchRuleAdmission } from "../workbenchAdmission";

const query = simpleSearchInputDef(
	testUuid("query"),
	"query",
	"Name",
	"text",
	"case_name",
);
const name = prop("patient", "case_name");
const answer = term(input(query.uuid));
const number = term(literal(2));
const ada = switchCase(literal("Ada"), number);
const bea = switchCase(literal("Bea"), answer);

function columnAdmission(
	initial: Expression,
	slot: "search-result" | "distance" = "search-result",
) {
	const uuid = testUuid("result");
	const distance = slot === "distance";
	const column = distance
		? calculatedColumn(uuid, "Where", initial, {
				sort: { direction: "asc", priority: 0, comparator: "distance" },
			})
		: {
				...calculatedColumn(uuid, "Status", term(name)),
				searchResultCalculation: { expression: initial },
			};
	const searchInputs = distance ? [] : [query];
	const doc = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: distance
					? [{ name: "point", label: proseText("Home"), data_type: "geopoint" }]
					: [],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "patient",
				caseSearchConfig: distance ? undefined : { formsReadSearch: true },
				caseListConfig: {
					columns: [column],
					listColumnOrder: [uuid],
					detailColumnOrder: [uuid],
					searchInputs,
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [{ id: "note", kind: "text" }],
					},
				],
			},
		],
	});
	assertAdmittedDoc(doc);
	const moduleUuid = doc.moduleOrder[0];
	const placement = columnSearchPlacement(doc, moduleUuid, column);
	const context = slotContext(doc, {
		entity: "module",
		uuid: moduleUuid,
		slot: "case_list_column_expression",
		member: distance
			? { columnUuid: uuid }
			: { columnUuid: uuid, branch: "search-result" },
	});
	if (!context) throw new Error("Missing calculated column.");
	const { constraint = ANY_CONSTRAINT, candidateEditVerdict } =
		columnExpressionOptions(column, placement);
	return {
		admit: (next: Expression) =>
			workbenchRuleAdmission(next, context, candidateEditVerdict),
		errors: (next: Expression) =>
			expressionEditorErrors(next, context, constraint, candidateEditVerdict),
	};
}

it("rejects a Results rule that can only return a Search answer on Android", () => {
	const subject = term(name);
	const { admit, errors } = columnAdmission(
		switchExpr(subject, [ada, bea], answer),
	);
	const onlyAnswer = switchExpr(subject, [bea], answer);
	const mixed = switchExpr(subject, [ada], answer);
	const platform = {
		feature: "search-result-detail-text",
		platform: "android",
	};
	expect(admit(onlyAnswer)).toMatchObject({ admitted: false, platform });
	expect(admit(mixed)).toEqual({ admitted: true });

	// A rule supplied by the parent gets the same verdict as a proposed edit.
	expect(errors(onlyAnswer)).toMatchObject([
		{ path: [], code: "arm-unavailable", platform },
	]);
	expect(errors(mixed)).toEqual([]);
});

it("checks the selected fallback after removing a distance choice", () => {
	const subject = term(literal("Ada"));
	const point = switchCase(literal("Ada"), term(prop("patient", "point")));
	const coordinates = switchCase(literal("Bea"), term(literal("1 2")));
	const fallback = term(literal("pending"));
	const { admit } = columnAdmission(
		switchExpr(subject, [point, coordinates], fallback),
		"distance",
	);
	expect(admit(switchExpr(subject, [coordinates], fallback))).toMatchObject({
		admitted: false,
		reason: expect.stringContaining("orders cases by distance"),
	});
	expect(admit(switchExpr(subject, [point], fallback))).toEqual({
		admitted: true,
	});
});

it("uses the first matching choice to decide whether Android needs a Search answer", () => {
	const subject = term(literal("Ada"));
	const duplicate = switchCase(literal("Ada"), answer);
	const original = switchExpr(subject, [ada, duplicate], number);
	const { admit } = columnAdmission(original);
	expect(admit(original)).toEqual({ admitted: true });
	expect(admit(switchExpr(subject, [duplicate, ada], number))).toMatchObject({
		admitted: false,
		platform: { platform: "android" },
	});
});
