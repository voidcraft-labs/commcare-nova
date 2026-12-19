import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { f } from "@/lib/__tests__/docHelpers";
import { calculatedColumn } from "@/lib/domain";
import { arith, prop, term } from "@/lib/domain/expression";
import {
	admittedCaseListDoc,
	findings,
	withColumns,
} from "./caseListRuleFixture";

const id = testUuid("calculated");
describe("calculated column type admission", () => {
	const base = () =>
		admittedCaseListDoc({
			fields: [
				f({
					kind: "int",
					id: "age",
					label: "Age",
					caseWrite: { caseType: "patient", property: "age" },
				}),
				f({
					kind: "text",
					id: "nickname",
					label: "Nickname",
					caseWrite: { caseType: "patient", property: "nickname" },
				}),
			],
		});
	it("accepts numeric arithmetic and writer-derived and standard properties", () => {
		for (const expression of [
			arith("+", term(prop("patient", "age")), term(prop("patient", "age"))),
			term(prop("patient", "nickname")),
			term(prop("patient", "case_name")),
		])
			expect(
				findings(
					withColumns(base(), [calculatedColumn(id, "Value", expression)]),
				),
			).toEqual([]);
	});
	it.each(["case_name", "nickname"])(
		"allows addition of %s but identifies both invalid operands of whole-number division",
		(property) => {
			const doc = base();
			const column = (op: "+" | "quotient") =>
				calculatedColumn(
					id,
					"Value",
					arith(
						op,
						term(prop("patient", property)),
						term(prop("patient", property)),
					),
					{ visibleInList: false, visibleInDetail: false },
				);
			expect(findings(withColumns(doc, [column("+")]))).toEqual([]);
			const errors = findings(withColumns(doc, [column("quotient")]));
			expect(errors.map((error) => error.code)).toEqual([
				"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
				"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
			]);
			expect(errors.map((error) => error.details)).toEqual([
				{
					index: "0",
					columnUuid: id,
					slot: "caseListConfig.columns[0].expression",
					registrySlot: "case_list_column_expression",
					checkCode: "number-value",
					path: "left",
				},
				{
					index: "0",
					columnUuid: id,
					slot: "caseListConfig.columns[0].expression",
					registrySlot: "case_list_column_expression",
					checkCode: "number-value",
					path: "right",
				},
			]);
		},
	);
	it("identifies an unknown property without a redundant ordinary-column error", () => {
		const errors = findings(
			withColumns(base(), [
				calculatedColumn(id, "Unknown", term(prop("patient", "ghost"))),
			]),
		);
		expect(errors.map((error) => error.code)).toEqual([
			"CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
		]);
		expect(errors[0].details?.columnUuid).toBe(id);
		expect(errors[0].message).toContain("Unknown property 'ghost'");
	});
});
