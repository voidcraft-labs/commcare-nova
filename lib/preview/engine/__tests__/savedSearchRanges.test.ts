/**
 * A Search's starting dates are checked against the committed menu before
 * its cases are read. A menu that lists another menu's forms stores no case
 * type of its own: it lists the other menu's (`listedForms.ts::
 * menuWithInheritedCaseSettings`), and the list sends that type. The
 * failure: the check reads the listing menu's stored type, finds none, and
 * tells the worker the starting dates changed on every Search it runs.
 */
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { simpleSearchInputDef } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { matchesSavedSearchRanges } from "../savedSearchRanges";
import { searchDraftKey } from "../searchDraftKeys";
import { webAppsDevice } from "./fixtures/previewDevices";

it.each([
	["its own", false],
	["another menu's", true],
] as const)(
	"admits the starting dates of a Search on a menu listing %s forms",
	(_menu, listing) => {
		const range = simpleSearchInputDef(
			testUuid("saved-range-input"),
			"dob",
			"Visit dates",
			"date-range",
			"dob",
			{ default: term(literal("2024-01-01")) },
		);
		const built = buildDoc({
			appId: "saved-range",
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "dob", label: "Born", data_type: "date" }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [{ kind: "text", id: "note", label: "Note" }],
						},
					],
				},
			],
		});
		const owner = built.moduleOrder[0];
		const searched = listing ? testUuid("saved-range-listing") : owner;
		const config = {
			...caseListConfig([{ field: "case_name", header: "Name" }]),
			searchInputs: [range],
		};
		const doc = editDoc(built, (doc) => {
			doc.modules[searched] = listing
				? {
						...doc.modules[owner],
						uuid: searched,
						name: "Patients again",
						caseType: undefined,
						formsFromMenu: { menuUuid: owner },
						caseListConfig: config,
					}
				: { ...doc.modules[owner], caseListConfig: config };
			if (listing) {
				doc.moduleOrder.push(searched);
				doc.formOrder[searched] = [];
			}
		});
		const context = {
			blueprint: doc,
			device: webAppsDevice(),
		} as unknown as Parameters<typeof matchesSavedSearchRanges>[1];
		expect(
			matchesSavedSearchRanges(
				{ appId: doc.appId, moduleUuid: searched, caseType: "patient" },
				context,
				[range],
				new Map([[searchDraftKey("dob", "starting"), "2024-01-01"]]),
			),
		).toBe(true);
	},
);
