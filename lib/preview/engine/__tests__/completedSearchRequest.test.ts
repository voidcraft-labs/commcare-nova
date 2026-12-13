/**
 * Contract: the request a completed search sends under each Search field that
 * CommCare HQ matches by its own key carries the values Core sends for that
 * key (`RemoteQuerySessionManager.getRawQueryParams` splits each answer on
 * `#,#`). A ticked "search for blank" is a blank value before the answer
 * (`query.js::encodeValue`), and checkboxes send each ticked choice. The
 * failure it catches: a blank the worker asked for dropped from the request,
 * or several checked choices sent as one joined value that matches nothing.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	calculatedColumn,
	type Module,
	type SearchInputDef,
} from "@/lib/domain";
import { concat, literal, prop, term } from "@/lib/domain/expression";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import { completedSearchRequest } from "../completedSearchRequest";

function moduleWith(
	searchInputs: SearchInputDef[],
): Pick<Module, "caseListConfig" | "caseSearchConfig"> {
	return {
		caseListConfig: { columns: [], searchInputs },
	} as unknown as Pick<Module, "caseListConfig" | "caseSearchConfig">;
}

function sent(
	searchInputs: SearchInputDef[],
	answers: Record<string, string>,
): [string, readonly string[]][] {
	return (
		completedSearchRequest(
			moduleWith(searchInputs),
			new Map(Object.entries(answers)),
		).parameters ?? []
	).map((one) => [one.key, one.values]);
}

const village: SearchInputDef = {
	uuid: testUuid("village"),
	name: "village",
	label: "Village",
	kind: "simple",
	type: "text",
	property: "village",
	allowBlank: true,
};

describe("completedSearchRequest", () => {
	it("requires a native hit score read only by a result calculation", () => {
		const module = moduleWith([village]);
		if (!module.caseListConfig) throw new Error("Missing Search configuration");
		const column = calculatedColumn(
			testUuid("native-search-score"),
			"Match score",
			term(literal("Case list")),
		);
		const configured = {
			...module,
			caseListConfig: {
				...module.caseListConfig,
				columns: [
					{
						...column,
						searchResultCalculation: {
							expression: concat(
								term(literal("Score ")),
								term(prop("patient", "commcare_search_score")),
							),
						},
					},
				],
			},
		};
		expect(completedSearchRequest(configured, new Map()).readsHitScore).toBe(
			true,
		);
	});

	it("uses the evaluated sort, including a worker reset after a calculated row", () => {
		const mod = moduleWith([
			{ ...village, name: "commcare_sort", property: "commcare_sort" },
		]);
		if (!mod.caseListConfig) throw new Error("Missing Search configuration");
		const uuid = testUuid("calculated-order");
		const module = {
			...mod,
			caseListConfig: {
				...mod.caseListConfig,
				searchFilters: [
					{
						uuid,
						target: { kind: "result-order" as const },
						value: {
							kind: "term" as const,
							term: { kind: "literal" as const, value: "+first:numeric" },
						},
					},
				],
			},
		};
		const defaults = { [uuid]: "+first:numeric" };
		expect(completedSearchRequest(module, new Map(), defaults).order).toEqual([
			{ key: "first", type: "number", direction: "asc" },
		]);
		expect(
			completedSearchRequest(
				module,
				new Map([["commcare_sort", "-opened:,district:exact"]]),
				defaults,
			).order,
		).toEqual([
			{ key: "opened", type: "number", direction: "desc", missing: "last" },
			{ key: "opened", type: "date", direction: "desc", missing: "last" },
			{ key: "opened", type: "text", direction: "desc", missing: "last" },
			{ key: "district", type: "text", direction: "asc" },
		]);
	});
	it("sends a parent text answer by its typed request key and Core's delimiter semantics", () => {
		const parent: SearchInputDef = {
			uuid: testUuid("parent-village"),
			name: "parent_village",
			label: "Parent village",
			kind: "simple",
			type: "text",
			property: "village",
			matching: "project-space",
			via: { kind: "ancestor", via: [{ identifier: "parent" }] },
		};
		expect(
			completedSearchRequest(
				moduleWith([parent]),
				new Map([["parent_village", "#,#Kibera#,#West#,#"]]),
			).parameters,
		).toEqual([
			{
				key: "parent/village",
				field: "Parent village",
				parentPathPrompt: true,
				readsAnswers: true,
				target: {
					kind: "property",
					property: "village",
					ancestors: [{ identifier: "parent" }],
				},
				values: ["", "Kibera", "West"],
			},
		]);
		const unsent = completedSearchRequest(
			moduleWith([parent]),
			new Map([["parent_village", "#,#"]]),
		);
		expect(unsent.parameters).toEqual([]);
		expect(unsent.unsentPrompts).toEqual(["parent_village"]);
	});

	it.each([1, 2])(
		"keeps one calendar day on the native path over %i parent links",
		(hops) => {
			const parent: SearchInputDef = {
				uuid: testUuid("parent-village-date"),
				name: "parent_village",
				label: "Parent date",
				kind: "simple",
				type: "date",
				property: "village",
				matching: "project-space",
				via: {
					kind: "ancestor",
					via: [
						{ identifier: "parent" },
						...(hops === 2 ? [{ identifier: "parent" }] : []),
					],
				},
			};
			expect(sent([parent], { parent_village: "2024-03-10" })).toEqual([
				[`${"parent/".repeat(hops)}village`, ["2024-03-10"]],
			]);
			expect(sent([parent], { parent_village: "" })).toEqual([]);
			expect(
				sent([{ ...parent, allowBlank: true }], {
					parent_village: "2024-03-10",
					"=blank:parent_village": "true",
				}),
			).toEqual([[`${"parent/".repeat(hops)}village`, ["", "2024-03-10"]]]);
			expect(() =>
				sent([parent], { parent_village: "2024-03-10#,#2024-03-11" }),
			).toThrow(
				expect.objectContaining({
					reason: { kind: "query-value-invalid", field: "Parent date" },
				}),
			);
		},
	);

	it("sends the blank before the answer where the box is ticked", () => {
		expect(
			sent([village], { village: "Kibera", "=blank:village": "true" }),
		).toEqual([["village", ["", "Kibera"]]]);
	});

	it("sends a blank alone where the box is ticked with no answer", () => {
		expect(sent([village], { "=blank:village": "true" })).toEqual([
			["village", [""]],
		]);
	});

	it("sends only nonexcluded initialized answers on a Search-first replay", () => {
		const address: SearchInputDef = {
			kind: "address",
			type: "address",
			name: "home",
			uuid: testUuid("home"),
			label: "Home",
			savedDefault: "West#,#East#,#",
		};
		const prompts: SearchInputDef[] = [
			address,
			{
				...address,
				uuid: testUuid("work"),
				name: "work",
				excludeFromRequest: true,
			},
			village,
		];
		const answers = new Map([
			["home", "West#,#East#,#"],
			["work", "North"],
			["village", ""],
		]);
		const request = (openingSearch: boolean, defaultSearch = false) =>
			completedSearchRequest(
				moduleWith(prompts),
				answers,
				undefined,
				{},
				undefined,
				{ openingSearch, defaultSearch },
			).parameters;
		expect(request(true)).toMatchObject([
			{ key: "home", values: ["West", "East"] },
			{ key: "village", values: [""] },
		]);
		expect(request(false)).toEqual([]);
		expect(request(true, true)).toEqual([]);
	});

	it("sends no prompt's answer on the menu's default search, and names the prompts it left out", () => {
		const request = completedSearchRequest(
			moduleWith([village]),
			new Map([["village", "Kibera"]]),
			undefined,
			{},
			undefined,
			{ defaultSearch: true },
		);
		expect(request.parameters ?? []).toEqual([]);
		expect(request.unsentPrompts).toEqual(["village"]);
	});

	it("sends nothing for a field with neither an answer nor the box", () => {
		expect(sent([village], {})).toEqual([]);
	});

	it("sends no blank for a field that does not allow it", () => {
		const { allowBlank: _allowBlank, ...plain } = village as SearchInputDef & {
			allowBlank?: true;
		};
		expect(
			sent([plain as SearchInputDef], {
				village: "Kibera",
				"=blank:village": "true",
			}),
		).toEqual([["village", ["Kibera"]]]);
	});

	it("sends each checked choice of a checkbox field", () => {
		const district: SearchInputDef = {
			uuid: testUuid("district"),
			name: "district",
			label: "District",
			kind: "simple",
			type: "checkboxes",
			property: "district",
			options: {
				kind: "lookup",
				tableId: testUuid("table") as unknown as LookupTableId,
				valueColumnId: testUuid("value") as unknown as LookupColumnId,
				labelColumnId: testUuid("label") as unknown as LookupColumnId,
			},
		};
		expect(sent([district], { district: "north#,#south" })).toEqual([
			["district", ["north", "south"]],
		]);
	});
});
