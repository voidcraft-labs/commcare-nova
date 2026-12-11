import { expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { lookupAppFixture } from "@/lib/commcare/__tests__/lookupAppFixtures";
import { lookupSelectSourceRowFindings } from "@/lib/commcare/lookup/selectSourceRows";
import { tableColumn } from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";
import { circumstanceFinding } from "@/lib/publish/hqFindings";
import { type ReadingProjectData, readingChoiceFindings } from "../index";

/* A question offering the second row of a table whose fields' indexes
 * CommCare HQ never showed: indexed on `province`, the device sorts the
 * fixture so the second row is the one with a blank code; otherwise it is
 * not. Which it is depends on an index Nova did not read. */
function positionalChoice() {
	const { table, rows, context } = lookupAppFixture();
	const [code, name, province] = table.columns;
	const project = (id: typeof code.id): Expression => ({
		kind: "term",
		term: tableColumn(table.id, id),
	});
	const doc = buildDoc({
		modules: [
			{
				name: "Health",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [
							f({
								kind: "single_select",
								id: "village",
								optionsSource: {
									kind: "query",
									rows: {
										kind: "table-rows",
										tableId: table.id,
										where: [
											{ kind: "term", term: { kind: "literal", value: 2 } },
										],
									},
									rowLabel: project(name.id),
									rowValue: project(code.id),
								},
							}),
						],
					},
				],
			},
		],
	});
	for (const column of table.columns) column.index = "unobserved";
	const snapshot = {
		...context,
		definitions: [table],
		rowsByTable: new Map([
			[
				table.id,
				rows.map((row, i) => ({
					...row,
					values: {
						[code.id]: ["A", "B", ""][i],
						[name.id]: ["Alpha", "Beta", "Gamma"][i],
						[province.id]: ["a", "c", "b"][i],
					},
				})),
			],
		]),
	};
	return { doc, snapshot, table };
}

it("never words choices that depend on an index no read showed as rows to change: it is Nova's own defect", () => {
	const { doc, snapshot } = positionalChoice();
	/* The validator's own reason. No reading binds such a table: where each
	 * shape goes instead is in lookupTables.test.ts ("withdraws use-project
	 * where the Project's table, managed in another project space, ..."). */
	expect(
		lookupSelectSourceRowFindings(doc, snapshot).map((error) => error.code),
	).toEqual(["LOOKUP_CHOICE_INDEX_UNOBSERVED"]);
	const data = { gathered: { tables: [] } } as unknown as ReadingProjectData;
	expect(() => readingChoiceFindings(data, doc, snapshot)).toThrow(
		/A question's choices depend on a lookup index the reading never read\./,
	);
});

it("says CommCare HQ refused the read where it refused the index", () => {
	const { doc, snapshot, table } = positionalChoice();
	const data = {
		gathered: { tables: [] },
		deniedIndexTags: new Set([table.tag]),
	} as unknown as ReadingProjectData;
	expect(readingChoiceFindings(data, doc, snapshot)).toEqual([
		circumstanceFinding(
			"cannot-read-worker-data",
			{ kind: "lookup-table", tag: table.tag },
			{},
		),
	]);
});
