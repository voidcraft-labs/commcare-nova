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
	intervalColumn,
	linkColumn,
	plainColumn,
	proseText,
	tileCell,
} from "@/lib/domain";
import { prop, term } from "@/lib/domain/expression";
import { admittedCaseListDoc } from "./caseListRuleFixture";

const id = testUuid("property");
const field = "aΩprobe";
const sort = columnSort("asc", 0);
const link = linkColumn(id, field, "Website", "Open");

function add(column: Column, tiled = false) {
	const doc = admittedCaseListDoc({
		...(tiled && {
			columns: [
				plainColumn(testUuid("name"), "case_name", "Name", {
					tile: tileCell(0, 0, 6, 1),
				}),
			],
		}),
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: field, label: proseText("Website"), data_type: "text" },
					{ name: "district", label: proseText("District"), data_type: "text" },
					{ name: "aΩdate", label: proseText("Visit"), data_type: "date" },
					{
						name: "aΩarea",
						label: proseText("Area"),
						data_type: "single_select",
						options: [{ value: "n", label: proseText("North") }],
					},
				],
			},
		],
	});
	return mutationCommitVerdict(
		doc,
		[
			...(tiled
				? [
						{
							kind: "setCaseListMeta",
							uuid: doc.moduleOrder[0],
							patch: { tile: {} },
						},
					]
				: []),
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

describe("hidden native name", () => {
	const hidden = { visibleInList: false, visibleInDetail: false } as const;
	const off = { ...hidden, notOnList: true } as const;

	it("refuses a stored property even when neither screen nor a sort emits it", () => {
		for (const result of [
			add(plainColumn(id, field, "Website", off)),
			add(
				plainColumn(id, field, "Website", {
					...off,
					readFrom: "worker-record",
				}),
			),
			add(plainColumn(id, field, "Website", hidden), true),
			add(
				plainColumn(id, "aΩarea", "Area", {
					...off,
					showChoice: "saved-value",
				}),
			),
		]) {
			expect(result.ok ? [] : result.findings).toMatchObject([
				{
					code: "CASE_LIST_COLUMN_RELATION_INVALID",
					details: { columnUuid: id, reason: "property-name" },
				},
			]);
			expect(validateHqJson(expandDoc(result.nextDoc))).toEqual([]);
		}
	});

	it("keeps links, labels and intervals that can be shown again as expressions", () => {
		for (const column of [
			link,
			plainColumn(id, "aΩarea", "Area"),
			intervalColumn(id, "aΩdate", "Last visit", 7, "days", "always", "Due"),
		]) {
			const saved = add({ ...column, ...off });
			expect(saved.ok ? [] : saved.findings).toEqual([]);
			const doc = saved.nextDoc;
			const edit = {
				kind: "updateColumn",
				moduleUuid: doc.moduleOrder[0],
				uuid: id,
			};
			const revealed = mutationCommitVerdict(
				doc,
				[
					{ ...edit, visibilityPatch: { surface: "list", visible: true } },
					...(column.kind === "link" ? [] : [{ ...edit, sortPatch: sort }]),
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(revealed.ok ? [] : revealed.findings).toEqual([]);
			const app = expandDoc(revealed.nextDoc);
			const short = app.modules[0].case_details.short;
			expect(short.columns[0].useXpathExpression).toBe(true);
			if (column.kind !== "link")
				expect(short.sort_elements[0].field).toBe("_cc_calculated_0");
			expect(validateHqJson(app)).toEqual([]);
		}
	});
});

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

	it("refuses a hidden tile sort carrier that can only keep one saved key", () => {
		const district = plainColumn(id, "district", "District", {
			visibleInList: false,
			sort,
		});
		const one = add(district, true);
		expect(one.ok ? [] : one.findings).toEqual([]);
		const two = add(
			{
				...district,
				sort: { ...sort, savedFieldSort: columnSort("desc", 1) },
			},
			true,
		);
		expect(two.ok ? [] : two.findings).toContainEqual(
			expect.objectContaining({
				code: "CASE_LIST_COLUMN_RELATION_INVALID",
				details: expect.objectContaining({
					columnUuid: id,
					reason: "saved-sort",
				}),
			}),
		);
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
