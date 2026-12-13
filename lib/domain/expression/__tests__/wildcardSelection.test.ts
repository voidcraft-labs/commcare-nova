import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, type FieldSpec, f } from "@/lib/__tests__/docHelpers";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain/blueprint";
import type { CaseOperation } from "@/lib/domain/forms";
import { proseText } from "@/lib/domain/prose";
import { formField, literal, term } from "../builders";
import type { Expression } from "../types";

const form = testUuid("wildcard-form");
const codes = testUuid("wildcard-codes");
const producer = testUuid("wildcard-producer");

function selection(
	calculate: string | Expression,
	children: FieldSpec[],
	writer?: CaseOperation,
): BlueprintDoc {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "visit",
				properties: [
					{ name: "total", data_type: "text", label: proseText("Total") },
				],
			},
		],
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: form,
						name: "Visit",
						type: "survey",
						fields: [
							f({ kind: "group", id: "amounts", children }),
							f({
								kind: "hidden",
								uuid: codes,
								id: "codes",
								answerType: "multi_select",
								calculate,
							}),
						],
					},
				],
			},
		],
	});
	doc.forms[form].caseOperations = [
		...(writer ? [writer] : []),
		{
			uuid: testUuid("wildcard-consumer"),
			id: "create_visit",
			action: "create",
			caseType: "visit",
			target: { kind: "new" },
			name: term(literal("Visit")),
			condition: {
				kind: "multi-select-contains",
				property: term(formField(codes)),
				values: [literal("1")],
				quantifier: "any",
			},
		},
	];
	return { ...doc };
}

function expectNonText(doc: BlueprintDoc) {
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toMatchObject([
		{
			code: "CASE_OPERATION_EXPRESSION_TYPE",
			details: { checkCode: "incompatible-values", path: "property" },
		},
	]);
}

describe("selection through wildcard children", () => {
	const amount = f({ kind: "int", id: "amount" });
	const label = f({ kind: "text", id: "label" });

	it.each(["/data/amounts/*", "/data/amounts/*[1]"])(
		"checks the answer at %s",
		(path) => {
			expectAdmittedDoc(selection(path, [label]));
			expectNonText(selection(path, [amount]));
		},
	);

	it("narrows by position after a filter and resolves a named child under each group", () => {
		const fields = [
			f({ kind: "group", id: "first", children: [label, amount] }),
			f({ kind: "group", id: "second", children: [amount, label] }),
		];
		expectAdmittedDoc(selection("/data/amounts/*[1]/*[1]", fields));
		expectAdmittedDoc(selection("/data/amounts/*[2]/label", fields));
		expectNonText(selection("/data/amounts/*[2]/*[1]", fields));
		expectNonText(selection("/data/amounts/*[1]/amount", fields));
	});

	it("checks a generated update in its own calculation slot", () => {
		const saved = (value: Expression) =>
			selection(
				term({
					kind: "form-node",
					node: {
						kind: "form-child-path",
						anchor: {
							kind: "form-case-effect",
							operation: producer,
							facet: { role: "update" },
						},
						steps: [{ kind: "children" }],
					},
					spelling: "absolute",
				}),
				[label],
				{
					uuid: producer,
					id: "save_amount",
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: term(literal("Total")),
					writes: [{ property: "total", value }],
				},
			);
		expectAdmittedDoc(saved(term(literal("1"))));
		expectNonText(saved(term(literal(1))));
	});
});
