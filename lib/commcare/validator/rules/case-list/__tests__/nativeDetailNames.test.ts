import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { expandDoc } from "@/lib/commcare/expander";
import { validateHqJson } from "@/lib/commcare/validator/hqJsonOracle";
import {
	caseListOrderChoiceRefusal,
	mutationCommitVerdict,
} from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import {
	type Column,
	calculatedColumn,
	columnSort,
	linkColumn,
	plainColumn,
	proseText,
} from "@/lib/domain";
import { prop, term } from "@/lib/domain/expression";
import { admittedCaseListDoc } from "./caseListRuleFixture";

const id = testUuid("property");
const field = "aΩprobe";
const sort = columnSort("asc", 0);
const link = linkColumn(id, field, "Website", "Open");

function add(column: Column) {
	const doc = admittedCaseListDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: field, label: proseText("Website"), data_type: "text" },
				],
			},
		],
	});
	return mutationCommitVerdict(
		doc,
		[
			{
				kind: "addColumn",
				moduleUuid: doc.moduleOrder[0],
				column,
				afterInList: null,
				afterInDetail: null,
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
}

function expectRefusal(
	result: ReturnType<typeof add>,
	reason: "property-name" | "sort-name",
) {
	expect(result.ok ? [] : result.findings).toMatchObject([
		{
			code: "CASE_LIST_COLUMN_RELATION_INVALID",
			details: { columnUuid: id, reason },
		},
	]);
	expect(
		validateHqJson(expandDoc(result.nextDoc)).map((error) => error.code),
	).toContain("HQJSON_BAD_DETAIL_FIELD");
}

describe("names saved by the Case List editor", () => {
	it("refuses a direct property on either screen and a hidden link stored as a raw field", () => {
		for (const column of [
			plainColumn(id, field, "Website", { visibleInDetail: false }),
			plainColumn(id, field, "Website", {
				visibleInList: false,
				notOnList: true,
			}),
			{ ...link, visibleInList: false },
		]) {
			expectRefusal(add(column), "property-name");
		}
	});

	it("checks a link name separately from the property a calculation reads", () => {
		const result = add({ ...link, via: [{ identifier: "contact" }] });
		expect(result.ok ? [] : result.findings).toEqual([]);
		expect(validateHqJson(expandDoc(result.nextDoc))).toEqual([]);
	});

	it("admits the link expression but withholds and refuses its direct sort", () => {
		const added = add(link);
		expect(added.ok ? [] : added.findings).toEqual([]);
		const doc = added.nextDoc;
		expect(validateHqJson(expandDoc(doc))).toEqual([]);
		const moduleUuid = doc.moduleOrder[0];
		const sorted = mutationCommitVerdict(
			doc,
			[{ kind: "updateColumn", moduleUuid, uuid: id, sortPatch: sort }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expectRefusal(sorted, "sort-name");
		if (!sorted.ok) {
			const choice = caseListOrderChoiceRefusal(doc, moduleUuid, {
				...link,
				sort,
			});
			expect(choice).toBe(userFacingError(sorted.findings[0]));
		}
	});

	it("keeps an expression's positional sort but refuses a second saved direct key", () => {
		const column = calculatedColumn(
			id,
			"Website",
			term(prop("patient", field)),
			{
				sort,
			},
		);
		const accepted = add(column);
		expect(accepted.ok ? [] : accepted.findings).toEqual([]);
		const app = expandDoc(accepted.nextDoc);
		expect(app.modules[0].case_details.short.sort_elements[0].field).toBe(
			"_cc_calculated_0",
		);
		expect(validateHqJson(app)).toEqual([]);
		expectRefusal(
			add({
				...column,
				sort: { ...sort, savedFieldSort: columnSort("desc", 1) },
			}),
			"sort-name",
		);
	});
});
