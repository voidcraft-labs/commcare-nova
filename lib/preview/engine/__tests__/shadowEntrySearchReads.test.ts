/** A second entry into a form (`shadowOf`) holds no questions of its own: it
 * runs its content form's. The signed opening decides which Searches to keep
 * and whether to evaluate the starting Search answers from what the entry
 * reads, so an entry reads every Search its content form reads. */
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { simpleSearchInputDef } from "@/lib/domain";
import { input, term } from "@/lib/domain/expression";
import { formNeedsStartingSearchAnswers } from "../openingSearchAnswers";
import { formSearchReads } from "../xpathInstances";

it("reads the Search answers of the form a second entry runs", () => {
	const visit = testUuid("shadow-search-visit");
	const second = testUuid("shadow-search-second-entry");
	const name = testUuid("shadow-search-name");
	const doc = buildDoc(
		{
			appId: "shadow-entry-search",
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							simpleSearchInputDef(name, "name", "Name", "text", "case_name"),
						],
					},
					forms: [
						{
							uuid: visit,
							name: "Visit",
							type: "followup",
							fields: [
								f({
									id: "searched_name",
									kind: "hidden",
									calculate: term(input(name)),
								}),
							],
						},
					],
				},
			],
		},
		(draft) => {
			const module = draft.moduleOrder[0];
			draft.forms[second] = {
				uuid: second,
				name: "Visit again",
				id: "visit_again",
				type: "followup",
				shadowOf: { form: visit, selections: [] },
			};
			draft.formOrder[module].push(second);
			draft.fieldOrder[second] = [];
		},
	);
	const module = doc.moduleOrder[0];
	const content = formSearchReads(doc, visit, module);
	expect(content.get(module)).toEqual({
		readsAnswers: true,
		readsResults: false,
	});
	expect(formSearchReads(doc, second, module)).toEqual(content);
	expect(formNeedsStartingSearchAnswers(doc, second, module)).toBe(true);
});
