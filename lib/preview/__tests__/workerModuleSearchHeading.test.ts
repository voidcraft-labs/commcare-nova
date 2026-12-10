// A Search heading brought in from HQ can keep its grouping key and its
// wording key apart. The device reads the heading's text from its wording
// key's language-table entry, and the last row with that key writes it.
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { searchPromptFixture } from "@/lib/commcare/__tests__/searchPromptFixture";
import { advancedSearchInputDef } from "@/lib/domain";
import { matchAll } from "@/lib/domain/expression";
import { projectWorkerModule } from "../workerModule";

const HEADING = testUuid("split-key-heading");

function headingWithField(fieldKey: string, fieldLabel: string) {
	const doc = searchPromptFixture("prompt-widgets");
	const menu = doc.moduleOrder[0];
	const config = doc.modules[menu].caseListConfig;
	if (!config) throw new Error("The fixture menu has a case list.");
	config.searchInputGroups = [
		{
			uuid: HEADING,
			label: "Location",
			savedGroupKey: "grp",
			savedLabelKey: "village",
		},
	];
	config.searchInputs = [
		{
			...advancedSearchInputDef(
				testUuid(`split-key-${fieldKey}`),
				fieldKey,
				fieldLabel,
				"text",
				matchAll(),
			),
			group: HEADING,
		},
	];
	const heading = projectWorkerModule(
		doc,
		"eng",
		menu,
	)?.caseListConfig?.searchInputGroups?.find(({ uuid }) => uuid === HEADING);
	return heading?.label;
}

it("shows the later field's label where it writes the heading's wording key", () => {
	expect(headingWithField("village", "Village")).toBe("Village");
});

it("keeps the heading's own label where a field writes only its grouping key", () => {
	expect(headingWithField("grp", "Group field")).toBe("Location");
});
