import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc, f } from "@/lib/__tests__/docHelpers";
import {
	caseListOrderChoiceRefusal,
	mutationCommitVerdict,
} from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	calculatedColumn,
	columnSort,
	dateColumn,
	plainColumn,
	proseText,
	tileCell,
} from "@/lib/domain";
import { prop, term } from "@/lib/domain/expression";
import {
	admittedCaseListDoc,
	findings,
	withColumns,
} from "./caseListRuleFixture";

const id = testUuid("column");
describe("column reference admission", () => {
	it("admits standard, declared-only, writer-derived and calculated references", () => {
		const base = admittedCaseListDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{
							name: "weight",
							label: proseText("Weight"),
							data_type: "decimal",
						},
					],
				},
			],
			fields: [
				f({
					kind: "int",
					id: "age",
					label: "Age",
					caseWrite: { caseType: "patient", property: "age" },
				}),
			],
		});
		const columns = [
			plainColumn(testUuid("name"), "case_name", "Name"),
			plainColumn(testUuid("weight"), "weight", "Weight"),
			plainColumn(testUuid("age"), "age", "Age"),
			calculatedColumn(
				testUuid("calc"),
				"Display name",
				term(prop("patient", "case_name")),
			),
		];
		expect(findings(withColumns(base, columns))).toEqual([]);
	});
	it("rejects an unresolved field carried by an ordinary list, even without a sort", () => {
		const base = admittedCaseListDoc();
		for (const sort of [
			undefined,
			{ direction: "asc" as const, priority: 0 },
		]) {
			const column = plainColumn(id, "missing", "Missing", {
				visibleInList: false,
				visibleInDetail: false,
				...(sort ? { sort } : {}),
			});
			const result = findings(withColumns(base, [column]));
			expect(result.map((error) => error.code)).toEqual([
				"CASE_LIST_COLUMN_UNKNOWN_FIELD",
			]);
			expect(result[0].details).toEqual({
				field: "missing",
				columnUuid: id,
				index: "0",
				caseType: "patient",
			});
		}
	});
	const dormant = { visibleInList: false, visibleInDetail: false } as const;
	it.each([
		{
			hidden: plainColumn(id, "former_site", "Site", dormant),
			code: "CASE_LIST_COLUMN_UNKNOWN_FIELD",
		},
		{
			hidden: dateColumn(id, "site", "Visit", "%Y-%m-%d", dormant),
			code: "CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH",
		},
	])(
		"retains an old tile field until a screen or a sort reads it ($code)",
		({ hidden, code }) => {
			const start = admittedCaseListDoc({
				caseTypes: [
					{
						name: "patient",
						properties: [
							{ name: "site", label: proseText("Site"), data_type: "text" },
						],
					},
				],
			});
			const base = withColumns(start, [hidden]);
			expect(findings(base)).toMatchObject([{ code }]);
			expect(
				findings(withColumns(start, [{ ...hidden, notOnList: true }])),
			).toEqual([]);
			const moduleUuid = base.moduleOrder[0];
			const doc = editDoc(base, (draft) => {
				const config = draft.modules[moduleUuid].caseListConfig;
				if (!config) throw new Error("Missing list");
				config.tile = {};
				config.columns[1].tile = tileCell(0, 0, 6, 1);
			});
			expect(findings(doc)).toEqual([]);
			const sort = columnSort("asc", 0);
			expect(
				caseListOrderChoiceRefusal(doc, moduleUuid, { ...hidden, sort }),
			).toBeDefined();
			const edit = { kind: "updateColumn", moduleUuid, uuid: id };
			for (const changes of [
				[{ ...edit, visibilityPatch: { surface: "detail", visible: true } }],
				[
					{ ...edit, tilePatch: tileCell(6, 0, 6, 1) },
					{ ...edit, visibilityPatch: { surface: "list", visible: true } },
				],
				[{ ...edit, sortPatch: sort }],
			]) {
				const result = mutationCommitVerdict(
					doc,
					changes,
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				expect(result.ok ? [] : result.findings).toMatchObject([
					{ code, details: { field: hidden.field, columnUuid: id } },
				]);
			}
		},
	);
	it("leaves unknown-date-property rejection to reference resolution alone", () => {
		const result = findings(
			withColumns(admittedCaseListDoc(), [
				dateColumn(id, "missing", "Missing", "%Y-%m-%d"),
			]),
		);
		expect(result.map((error) => error.code)).toEqual([
			"CASE_LIST_COLUMN_UNKNOWN_FIELD",
		]);
	});
});
