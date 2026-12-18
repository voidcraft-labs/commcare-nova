import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import {
	and,
	between,
	coalesce,
	count,
	type Expression,
	eq,
	ifExpr,
	input,
	literal,
	not,
	or,
	prop,
	switchCase,
	switchExpr,
	term,
} from "../expression";
import { calculatedColumn, simpleSearchInputDef } from "../modules";
import { contentRunsOn } from "../platformUses";
import {
	resolveSearchResultDetailText,
	searchResultAlwaysReadsAnswer,
	searchResultDetailColumns,
} from "../searchResultDetail";

const prompt = testUuid("result-detail-prompt");
const columnUuid = testUuid("result-detail-column");
const branch = { inputUuid: prompt, prefix: "entered=[", suffix: "]" };
const column = calculatedColumn(
	columnUuid,
	"Entered value",
	term(literal("local row")),
	{
		notOnList: true,
		visibleInList: false,
	},
);
const doc = buildDoc({
	modules: [
		{
			name: "Patients",
			caseType: "patient",
			caseSearchConfig: {},
			caseListConfig: {
				columns: [column],
				listColumnOrder: [column.uuid],
				detailColumnOrder: [column.uuid],
				searchInputs: [
					simpleSearchInputDef(prompt, "marker", "Marker", "text", "case_name"),
				],
			},
			forms: [
				{
					name: "Visit",
					type: "followup",
					fields: [{ id: "note", kind: "text" }],
				},
			],
		},
	],
});
const module = doc.modules[doc.moduleOrder[0]];
const config = module.caseListConfig;
if (!config) throw new Error("The fixture needs its own Search.");
const web = {
	appSettings: { ...doc.appSettings, runsOnlyOn: "web-apps" as const },
};

describe("Search result calculation platforms", () => {
	const answer = term(input(prompt));
	const two = term(literal(2));
	const selected = eq(literal(1), literal(1));
	const row = eq(prop("patient", "case_name"), literal("Ada"));
	const submitted = eq(input(prompt), literal("Ada"));

	it("follows the first matching if, cond or switch test before requiring an answer", () => {
		const choose = (on: Expression) =>
			switchExpr(
				on,
				[switchCase(literal("A"), two), switchCase(literal("B"), answer)],
				two,
			);
		expect(searchResultAlwaysReadsAnswer(ifExpr(selected, answer, two))).toBe(
			true,
		);
		expect(searchResultAlwaysReadsAnswer(ifExpr(selected, two, answer))).toBe(
			false,
		);
		expect(searchResultAlwaysReadsAnswer(choose(term(literal("B"))))).toBe(
			true,
		);
		expect(searchResultAlwaysReadsAnswer(choose(term(literal("A"))))).toBe(
			false,
		);
		expect(
			searchResultAlwaysReadsAnswer(choose(term(prop("patient", "case_name")))),
		).toBe(false);
		expect(
			searchResultAlwaysReadsAnswer({
				kind: "call",
				fn: "cond",
				args: [not(selected), two, selected, answer, two],
			}),
		).toBe(true);
		expect(
			searchResultAlwaysReadsAnswer({
				kind: "call",
				fn: "cond",
				args: [row, two, submitted, answer, two],
			}),
		).toBe(false);
	});

	it("short-circuits boolean tests but evaluates even unused coalesce arguments", () => {
		expect(searchResultAlwaysReadsAnswer(and(selected, submitted))).toBe(true);
		expect(searchResultAlwaysReadsAnswer(or(selected, submitted))).toBe(false);
		expect(searchResultAlwaysReadsAnswer(and(row, submitted))).toBe(false);
		expect(searchResultAlwaysReadsAnswer(or(not(selected), submitted))).toBe(
			true,
		);
		expect(searchResultAlwaysReadsAnswer(coalesce(two, answer))).toBe(true);
		const range = (lower: number) =>
			between(two, { lower: literal(lower), upper: answer });
		expect(searchResultAlwaysReadsAnswer(range(3))).toBe(false);
		expect(searchResultAlwaysReadsAnswer(range(1))).toBe(true);
		expect(
			searchResultAlwaysReadsAnswer({
				kind: "multi-select-contains",
				property: prop("patient", "tags"),
				quantifier: "any",
				values: [literal("local"), answer],
			}),
		).toBe(false);
	});

	it("requires a local value only when Android can open the list before Search", () => {
		const platforms = (
			expression: Expression,
			route: "standalone" | "inline" | "with-local",
		) =>
			contentRunsOn(
				editDoc(doc, (draft) => {
					const menu = draft.modules[module.uuid];
					if (route === "inline")
						menu.caseSearchConfig = { formsReadSearch: true };
					const detail = menu.caseListConfig?.columns[0];
					if (detail?.kind !== "calculated") throw new Error("Missing column.");
					detail.searchResultCalculation = {
						expression,
						...(route !== "with-local" && { searchOnly: true }),
					};
				}),
			);
		const mixed = ifExpr(row, answer, two);
		const roster = count({
			kind: "cases",
			source: "search-results",
			where: [],
		});
		for (const value of [
			mixed,
			roster,
			ifExpr(row, answer, term(literal("Other"))),
		]) {
			expect(platforms(value, "standalone")).toEqual(["web-apps"]);
			expect(platforms(value, "inline")).toEqual(["web-apps", "android"]);
			expect(platforms(value, "with-local")).toEqual(["web-apps", "android"]);
		}
		expect(platforms(ifExpr(selected, answer, two), "inline")).toEqual([
			"web-apps",
		]);
		expect(platforms(ifExpr(selected, answer, two), "with-local")).toEqual([
			"web-apps",
		]);
	});
});

describe("Search result Detail text", () => {
	it("loads submitted answers on Web Apps alone when a calculation runs on both platforms", () => {
		const calculation = {
			...column,
			searchResultCalculation: {
				expression: ifExpr(
					eq(prop("patient", "case_name"), literal("Ada")),
					term(input(prompt)),
					term(literal(2)),
				),
			},
		};
		const menu = {
			...module,
			caseListConfig: { ...config, columns: [calculation] },
		};
		expect(searchResultDetailColumns(doc, menu, "web-apps")).toMatchObject([
			{ columnUuid, inputUuids: [prompt], onList: false, onDetail: true },
		]);
		expect(searchResultDetailColumns(doc, menu, "android")).toMatchObject([
			{ columnUuid, inputUuids: [], onList: false, onDetail: true },
		]);
		expect(searchResultDetailColumns(web, menu, "android")).toEqual([]);
	});

	it("rechecks a changed prompt list and refuses a shared request key", () => {
		const searchInputs = [
			simpleSearchInputDef(prompt, "tag", "Tag", "text", "case_name"),
		];
		const menu = { ...module, caseListConfig: { ...config, searchInputs } };
		const resolve = () =>
			resolveSearchResultDetailText(web, menu, column, branch);
		expect(resolve()).toMatchObject({ inputName: "tag", inputUuid: prompt });
		searchInputs[0].name = "code";
		expect(resolve()).toMatchObject({ inputName: "code", inputUuid: prompt });
		searchInputs.push(
			simpleSearchInputDef(
				testUuid("other"),
				"code",
				"Code",
				"text",
				"external_id",
			),
		);
		expect(resolve()).toBeUndefined();
	});

	it("binds the stable prompt ID against its current wire name", () => {
		expect(resolveSearchResultDetailText(web, module, column, branch)).toEqual({
			inputName: "marker",
			inputUuid: prompt,
			prefix: "entered=[",
			suffix: "]",
			localText: "local row",
		});
		expect(
			resolveSearchResultDetailText(
				web,
				{
					...module,
					caseListConfig: {
						...config,
						searchInputs: [
							simpleSearchInputDef(
								prompt,
								"renamed",
								"Marker",
								"text",
								"case_name",
							),
						],
					},
				},
				column,
				branch,
			),
		).toMatchObject({ inputName: "renamed" });
	});
	it("addresses a related-property Search prompt by its physical path", () => {
		const related = simpleSearchInputDef(
			prompt,
			"clinic_village",
			"Clinic village",
			"text",
			"village",
			{
				matching: "project-space",
				via: { kind: "ancestor", via: [{ identifier: "host" }] },
			},
		);
		expect(
			resolveSearchResultDetailText(
				web,
				{ ...module, caseListConfig: { ...config, searchInputs: [related] } },
				column,
				branch,
			),
		).toMatchObject({ inputName: "host/village", inputUuid: prompt });
	});
	it("withholds ordinary list, inline and both-platform cases", () => {
		expect(
			resolveSearchResultDetailText(doc, module, column, branch),
		).toBeUndefined();
		expect(
			resolveSearchResultDetailText(
				web,
				{ ...module, caseSearchConfig: { workflow: "listFirst" } },
				column,
				branch,
			),
		).toBeUndefined();
		expect(
			resolveSearchResultDetailText(
				web,
				{ ...module, caseSearchConfig: { formsReadSearch: true } },
				column,
				branch,
			),
		).toBeUndefined();
		expect(
			resolveSearchResultDetailText(
				web,
				module,
				{ ...column, notOnList: undefined },
				branch,
			),
		).toBeUndefined();
		expect(
			resolveSearchResultDetailText(web, module, column, {
				...branch,
				inputUuid: testUuid("other"),
			}),
		).toBeUndefined();
	});
});
