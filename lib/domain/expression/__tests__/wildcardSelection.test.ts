import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain/blueprint";
import type { CaseOperation } from "@/lib/domain/forms";
import { proseText } from "@/lib/domain/prose";
import { formField, literal, term } from "../builders";
import { slotContext } from "../context";
import { checkExpression } from "../typeChecker";
import type { Expression } from "../types";

const form = testUuid("wildcard-form");
const codes = testUuid("wildcard-codes");
const choice = testUuid("wildcard-choice");
const producer = testUuid("wildcard-producer");

const condition: Expression = {
	kind: "multi-select-contains",
	property: term(formField(codes)),
	values: [literal("1")],
	quantifier: "any",
};

function survey(fields: FieldSpec[]): BlueprintDoc {
	return buildDoc({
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
				forms: [{ uuid: form, name: "Visit", type: "survey", fields }],
			},
		],
	});
}

function selection(
	calculate: string | Expression,
	children: FieldSpec[],
	options: { writer?: CaseOperation; inferType?: boolean } = {},
): BlueprintDoc {
	const built = survey([
		f({ kind: "group", id: "amounts", children }),
		f({
			kind: "hidden",
			uuid: codes,
			id: "codes",
			...(!options.inferType && { answerType: "multi_select" }),
			calculate,
		}),
	]);
	const doc = editDoc(built, (doc) => {
		doc.forms[form].caseOperations = [
			...(options.writer ? [options.writer] : []),
			{
				uuid: testUuid("wildcard-consumer"),
				id: "create_visit",
				action: "create",
				caseType: "visit",
				target: { kind: "new" },
				name: term(literal("Visit")),
				condition,
			},
		];
	});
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

	it("counts the survivors of each predicate under their parent", () => {
		expectAdmittedDoc(
			selection("/data/amounts/*[position() = '2']", [amount, label]),
		);
		expectAdmittedDoc(selection("/data/amounts/*['1']", [amount]));
		expectAdmittedDoc(
			selection("/data/amounts/*[position() = 2]", [amount, label]),
		);
		expectNonText(selection("/data/amounts/*[. != ''][1]", [label, amount]));
	});

	it("follows a metadata clock unless its destination converts dates to text", () => {
		const copy = (position: number, inferType: boolean) =>
			selection(
				`if(#form/amounts/label = 'x', #form/amounts/choices, /data/meta/*[${position}])`,
				[
					label,
					f({
						kind: "multi_select",
						id: "choices",
						options: [
							{ value: "1", label: "One" },
							{ value: "2", label: "Two" },
						],
					}),
				],
				{ inferType },
			);
		expectAdmittedDoc(copy(1, true));
		expectAdmittedDoc(copy(2, false));
		expectNonText(copy(2, true));
	});

	it("checks generated validation counts beside questions", () => {
		const fields = [
			label,
			f({
				kind: "text",
				id: "gate",
				validate: "count(#form/amounts/label[. = 'yes']) = 1",
			}),
		];
		expectAdmittedDoc(selection("/data/amounts/*[2]", fields));
		expectNonText(selection("/data/amounts/*[3]", fields));
	});

	it("uses the installed query row order for case choices on a form without case changes", () => {
		const filter = (
			step: string,
			placement: "count" | "model-iteration" = "count",
		) =>
			survey([
				f({
					kind: "repeat",
					id: "visits",
					placement,
					repeat_mode: "query_bound",
					data_source: { ids_query: "'first second'" },
					children: [amount, label, f({ kind: "text", id: "other" })],
				}),
				// A named authoring path goes through the repeat's ID. A
				// wildcard path follows every step, including the row wrapper.
				f({
					kind: "hidden",
					uuid: codes,
					id: "codes",
					answerType: "multi_select",
					calculate:
						step === "@index"
							? "/data/visits[1]/@index"
							: `/data/visits/item[1]/${step}`,
				}),
				f({
					kind: "single_select",
					uuid: choice,
					id: "choice",
					optionsSource: {
						kind: "cases",
						caseType: "visit",
						labelProperty: "case_name",
						filter: condition,
					},
				}),
			]);
		const id = filter("*[1]");
		const context = slotContext(
			id,
			{ entity: "field", uuid: choice, slot: "lookup_options_source" },
			new Map(),
		);
		if (!context) throw new Error("Missing choice filter");
		// The first authored field is numeric. The first installed
		// child is the text ID, which also passes the commit gate.
		expect(checkExpression(condition, context).errors).toEqual([]);
		expectAdmittedDoc(id);
		expectAdmittedDoc(filter("*[4]"));
		expectAdmittedDoc(filter("@index", "model-iteration"));
		expectAdmittedDoc(filter("*[2]", "model-iteration"));
		for (const step of ["@index", "*[2]", "*[3]"])
			expect(
				runValidation(filter(step), LOOKUP_CONTEXT_UNAVAILABLE),
				step,
			).toMatchObject([
				{
					code: "CASE_SELECT_FILTER_INVALID",
					details: {
						checkCode:
							step === "@index"
								? "multi-select-property"
								: "incompatible-values",
						path: "property",
					},
				},
			]);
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
					writer: {
						uuid: producer,
						id: "save_amount",
						action: "create",
						caseType: "visit",
						target: { kind: "new" },
						name: term(literal("Total")),
						writes: [{ property: "total", value }],
					},
				},
			);
		expectAdmittedDoc(saved(term(literal("1"))));
		expectNonText(saved(term(literal(1))));
	});
});
