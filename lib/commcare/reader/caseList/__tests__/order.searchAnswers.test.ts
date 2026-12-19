import { expect, it, vi } from "vitest";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import {
	MAX_SEPARATE_SORT_GROUP,
	simpleSearchInputDef,
} from "@/lib/domain/modules";
import { contentRunsOn } from "@/lib/domain/platformUses";
import * as projections from "../../../formLinkProjection";
import * as placements from "../../../suite/case-list/inlineResultPropertyPlacements";
import { moduleCaseListOrderPlan } from "../../../suite/case-list/orderPlanOptions";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import * as candidates from "../../candidate";
import * as catalogs from "../../caseManagement/catalog";
import { heldAppOf } from "../../held";
import { readHqApp } from "../../index";
import { sameXPathText } from "../../syntaxCompare";
import * as details from "../details";
import { uuid } from "./fixtures";
import type { AppJson, Detail } from "./listReading";

const rows = "instance('search-input:results:inline')/input/field";
const village = `${rows}[@name = 'village']`;
const guarded = `if(count(${rows}) > 0, ${village}, '')`;
const withName = (field: string) => `concat(case_name, ' / ', ${field})`;
const positionalSort = (position: number) => ({
	field: `_cc_calculated_${position}`,
	type: "plain",
	direction: "ascending",
	blanks: "first",
	display: { en: "" },
	sort_calculation: "",
});

function searchList(listed = false) {
	// A different property makes the listing menu own a derived Search clause.
	const property = listed ? "home_village" : "village";
	const list = caseListConfig([{ field: "case_name", header: "Name" }]);
	list.searchInputs.push(
		simpleSearchInputDef(uuid(1), "village", "Village", "text", property),
	);
	const doc = buildDoc({
		caseTypes: [
			{
				name: "client",
				properties: [{ name: property, label: "Village", data_type: "text" }],
			},
		],
		modules: [
			{
				name: "Clients",
				caseType: "client",
				caseListConfig: list,
				caseSearchConfig: { formsReadSearch: true },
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
	const app = listed
		? editDoc(doc, (draft) => {
				const owner = draft.moduleOrder[0];
				const route = uuid(2);
				draft.modules[route] = {
					uuid: route,
					id: "clinic",
					name: "Clinic",
					formsFromMenu: { menuUuid: owner },
					caseListConfig: list,
					caseSearchConfig: { formsReadSearch: true },
				};
				draft.formOrder[route] = [];
				draft.moduleOrder.unshift(route);
				delete draft.modules[owner].caseSearchConfig;
				draft.modules[owner].caseListConfig = caseListConfig([
					{ field: "case_name", header: "Client" },
				]);
			})
		: doc;
	return exportedBody(app, {
		root: { cloudcare_enabled: true },
	}) as AppJson;
}

async function readAnswers(
	first: string,
	second: string,
	sorts: readonly number[],
	layout: "ordinary" | "named-tile" | "listed" | "hidden-first" = "ordinary",
	edit?: (short: Detail, menu: AppJson["modules"][number]) => void,
) {
	const listed = layout === "listed";
	const body = searchList(listed);
	if (listed) body.modules[0].show_case_list_optimization_options = true;
	const { short } = body.modules[0].case_details;
	for (const [index, field] of [first, second].entries())
		short.columns.push({
			...short.columns[0],
			field,
			header: { en: index === 0 ? "Search" : "Selected village" },
			useXpathExpression: true,
			// These stay ordinary calculations even without a sort.
			...(listed && { optimization: "cache" }),
		});
	if (layout === "hidden-first") short.columns[0].format = "invisible";
	if (layout === "named-tile") {
		short.case_tile_template = "icon_text_grid";
		const cells = [
			"top_left",
			"top_right",
			"middle_left",
			"middle_right",
			"bottom_left",
		];
		short.columns = cells
			.flatMap((cell) => [`${cell}_image`, `${cell}_text`])
			.map((slot, index) => ({
				...(short.columns[index] ?? short.columns[0]),
				case_tile_field: slot,
			}));
	}
	short.sort_elements = sorts.map(positionalSort);
	edit?.(short, body.modules[0]);
	const result = readHqApp(
		await inputFor(body, { recordDialect: recordDialectRoundTrip }),
	);
	expect(result.defects).toEqual([]);
	return result;
}

it("settles projected properties and separate sort targets in batches across menus", async () => {
	async function count(size: number) {
		const source = buildDoc({
			caseTypes: [
				{
					name: "client",
					properties: [
						{ name: "village", label: "Village", data_type: "text" },
						...Array.from({ length: size }, (_, index) => ({
							name: `dob_${index}`,
							label: `Born ${index}`,
							data_type: "date" as const,
						})),
					],
				},
			],
			modules: Array.from({ length: size }, (_, index) => {
				const list = caseListConfig([{ field: "case_name", header: "Name" }]);
				list.searchInputs.push(
					simpleSearchInputDef(
						uuid(index + 1),
						"village",
						"Village",
						"text",
						"village",
					),
				);
				return {
					name: `Clients ${index}`,
					caseType: "client",
					caseListConfig: list,
					caseSearchConfig: { formsReadSearch: true },
					forms: [
						{
							name: "Visit",
							type: "followup" as const,
							fields: [{ id: "note", kind: "text" as const }],
						},
					],
				};
			}),
		});
		const body = exportedBody(source, {
			root: { cloudcare_enabled: true },
		}) as AppJson;
		// Each menu adds a new ordinary field and a new held date to
		// the same type. Only the Results column reads that date.
		const born =
			"instance('results:inline')/results/case[not(commcare_is_related_case = true())][@case_id = current()/@case_id]/dob";
		for (const [index, menu] of body.modules.entries()) {
			const { short } = menu.case_details;
			for (const [field, label] of [
				[guarded, "First"],
				[village, "Second"],
				[`${born}_${index}`, "Born"],
			])
				short.columns.push({
					...short.columns[0],
					field,
					header: { en: label },
					useXpathExpression: true,
				});
			short.columns.push({
				...short.columns[0],
				field: `district_${index}`,
				header: { en: "District" },
			});
			short.sort_elements = [1, 2, 3].map(positionalSort);
		}
		const input = await inputFor(body, {
			held: heldAppOf(source),
			recordDialect: recordDialectRoundTrip,
		});
		const proposals = vi.spyOn(candidates, "withCandidate");
		const menus = vi.spyOn(details, "readCaseDetails");
		const indexes = vi.spyOn(catalogs, "catalogEdit");
		const entries = vi.spyOn(projections, "entrySessionDatums");
		const routes = vi.spyOn(
			placements,
			"inlineResultPropertyPlacementsSupported",
		);
		let changes = 0;
		let visits = 0;
		let catalogBuilds = 0;
		try {
			const result = readHqApp(input, {
				onStage() {
					// Rebuilding an index per menu revisits every earlier
					// field and sorts a growing list of declarations.
					if (menus.mock.calls.length)
						catalogBuilds += indexes.mock.calls.length;
					menus.mockClear();
					indexes.mockClear();
					// Observe the real stage checking the inline routes, without
					// depending on a stage number or timing a busy CI worker.
					if (routes.mock.calls.length) {
						visits += entries.mock.calls.length;
						for (const [index, proposal] of proposals.mock.results.entries())
							if (
								proposal.type === "return" &&
								proposal.value.modules !==
									proposals.mock.calls[index][0].modules
							)
								changes++;
					}
					proposals.mockClear();
					entries.mockClear();
					routes.mockClear();
				},
			});
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const { doc } = result.draft;
			expect(doc.moduleOrder).toHaveLength(size);
			const properties =
				doc.caseTypes?.find((type) => type.name === "client")?.properties ?? [];
			expect(properties.map(({ name }) => name)).toEqual(
				[
					"village",
					...Array.from({ length: size }, (_, index) => [
						`dob_${index}`,
						`district_${index}`,
					]).flat(),
				].sort(),
			);
			expect(
				properties.filter(({ data_type }) => data_type === "date"),
			).toHaveLength(size);
			for (const [index, id] of doc.moduleOrder.entries()) {
				const menu = doc.modules[id];
				expect(menu.caseListConfig?.columns.slice(1)).toMatchObject([
					{ header: "First" },
					{ header: "Second", separateSortGroup: 1 },
					{
						header: "Born",
						searchResultCalculation: {
							expression: {
								kind: "project",
								value: { property: `dob_${index}` },
							},
						},
					},
					{ header: "District", field: `district_${index}` },
				]);
				expect(
					moduleCaseListOrderPlan(menu, doc, true).authored.map(
						({ landsOn }) => landsOn,
					),
				).toEqual([1, 2, 3]);
			}
			return { changes, visits, catalogBuilds };
		} finally {
			indexes.mockRestore();
			menus.mockRestore();
			routes.mockRestore();
			entries.mockRestore();
			proposals.mockRestore();
		}
	}
	const one = await count(1);
	expect(one.catalogBuilds).toBe(1);
	expect(one.changes).toBeGreaterThan(0);
	expect(one.visits).toBeGreaterThan(0);
	const many = await count(12);
	expect(many.catalogBuilds).toBe(one.catalogBuilds);
	expect(many.changes).toBe(one.changes);
	expect(many.visits).toBeLessThanOrEqual(one.visits * 12);
});

it.each([
	["the sorted answer", guarded, village, [2]],
	["the earlier answer", village, guarded, [2]],
	["an answer with a case name", withName(guarded), withName(village), [2]],
	["one of two sort rules", guarded, village, [2, 1]],
] as const)(
	"keeps the sort on the original header when guarding %s in Web Apps",
	async (_, first, second, sorts) => {
		const result = await readAnswers(first, second, sorts);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc } = result.draft;
		const menu = doc.modules[doc.moduleOrder[0]];
		const plan = moduleCaseListOrderPlan(menu, doc, true);
		expect(plan.authored.map((rule) => rule.landsOn).sort()).toEqual(
			[...sorts].sort(),
		);
		const published = servedExport(doc, { root: { cloudcare_enabled: true } });
		const short = (published.body as AppJson).modules[0].case_details.short;
		const [, earlier, sorted] = short.columns;
		expect(sorted.field).not.toBe(earlier.field);
		expect(sameXPathText(String(earlier.field), String(sorted.field))).toBe(
			true,
		);
		expect(short.sort_elements.map(({ field }) => field)).toEqual(
			sorts.map((i) => `_cc_calculated_${i}`),
		);
		const back = readHqApp(await readBackInput(doc, published));
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(back.draft.doc.modules[menu.uuid].caseListConfig).toEqual(
			menu.caseListConfig,
		);
		expect(back.draft.facts.rewrites).toEqual([]);
	},
);

it("keeps three independent order rules when Search and two spellings of its guard converge", async () => {
	const result = await readAnswers(
		guarded,
		village,
		[3, 1, 2],
		"ordinary",
		(short) => {
			short.columns.push({
				...short.columns[1],
				field: `(${guarded})`,
				header: { en: "Alternative" },
			});
		},
	);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { doc } = result.draft;
	const menu = doc.modules[doc.moduleOrder[0]];
	const plan = moduleCaseListOrderPlan(menu, doc, true);
	expect(plan.authored.map((rule) => rule.landsOn)).toEqual([3, 1, 2]);
	const published = servedExport(doc, { root: { cloudcare_enabled: true } });
	const short = (published.body as AppJson).modules[0].case_details.short;
	expect(short.columns.slice(1).map(({ field }) => field)).toEqual([
		guarded,
		`(${guarded})`,
		`((${guarded}))`,
	]);
	const back = readHqApp(await readBackInput(doc, published));
	if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
	expect(back.draft.doc.modules[menu.uuid].caseListConfig).toEqual(
		menu.caseListConfig,
	);
	expect(back.draft.facts.rewrites).toEqual([]);
});

it("refuses to collapse an order rule past the grouping budget for one calculation", async () => {
	const count = MAX_SEPARATE_SORT_GROUP + 2;
	const positions = Array.from({ length: count }, (_, index) => index + 1);
	const result = await readAnswers(
		guarded,
		village,
		positions,
		"ordinary",
		(short) => {
			for (const index of positions.slice(2))
				short.columns.push({
					...short.columns[1],
					field: village.replace(" = ", `${" ".repeat(index)}= `),
					header: { en: `Village ${index}` },
				});
		},
	);
	if (result.kind !== "account")
		throw new Error("The last sort would replace another rule.");
	expect(result.findings).toContainEqual(
		expect.objectContaining({
			code: "menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression",
			detail: expect.objectContaining({
				reason: "search-answer-sort-placement",
			}),
		}),
	);
});

it.each([
	["already share the first header", village, village, 2],
	["join after the sorted header", village, guarded, 1],
] as const)("keeps answers that %s", async (_, first, second, position) => {
	const result = await readAnswers(first, second, [position]);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { short } = (exportedBody(result.draft.doc) as AppJson).modules[0]
		.case_details;
	expect(short.columns.slice(1).map(({ field }) => field)).toEqual([
		guarded,
		guarded,
	]);
	expect(short.sort_elements.map(({ field }) => field)).toEqual([
		`_cc_calculated_${position}`,
	]);
});

it.each([
	["1 = 1", `string(${guarded})`, ["web-apps"]],
	["case_name = 'Ada'", guarded, ["web-apps", "android"]],
	["case_name = 'Ada'", `string(${guarded})`, ["web-apps", "android"]],
] as const)(
	"keeps the platform rule for a sorted inline Search column using %s and %s",
	async (guard, answer, platforms) => {
		const field = `if(${guard}, ${answer}, 2)`;
		const result = await readAnswers(field, "string-length(case_name)", [1]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc, facts } = result.draft;
		expect(contentRunsOn(doc)).toEqual(platforms);
		const column = doc.modules[doc.moduleOrder[0]].caseListConfig?.columns[1];
		expect(column).toMatchObject({
			kind: "calculated",
			expression: { kind: "if" },
			sort: { direction: "asc" },
		});
		expect(column).not.toHaveProperty("searchResultCalculation");
		const back = (exportedBody(doc) as AppJson).modules[0].case_details.short;
		expect(sameXPathText(field, String(back.columns[1].field))).toBe(true);
		expect(back.sort_elements).toMatchObject([{ field: "_cc_calculated_1" }]);
		expect(
			facts.rewrites.some((entry) => entry.id === "empty-rows-guard"),
		).toBe(false);
	},
);

it.each([false, true])(
	"discloses the guard added to string(answer) only for the ordinary slot, sorted %s",
	async (sorted) => {
		const formula = (answer: string) =>
			`if(case_name = 'Ada', string(${answer}), 2)`;
		const result = await readAnswers(
			formula(village),
			"'Local'",
			sorted ? [1] : [],
		);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc, facts } = result.draft;
		const back = (exportedBody(doc) as AppJson).modules[0].case_details.short;
		expect(
			sameXPathText(
				formula(sorted ? guarded : village),
				String(back.columns[1].field),
			),
		).toBe(true);
		expect(
			facts.rewrites
				.filter((entry) => entry.id === "empty-rows-guard")
				.map((entry) => entry.pointer),
		).toEqual(sorted ? ["/modules/0/case_details/short/columns/1/field"] : []);
	},
);

it.each([
	["implicit", village],
	["authored", guarded],
] as const)(
	"preserves the %s sort and string(answer) spelling after a hidden field",
	async (sort, answer) => {
		const field = `if(case_name = 'Ada', string(${answer}), 2)`;
		const result = await readAnswers(
			field,
			"string-length(case_name)",
			[1],
			"hidden-first",
		);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc, facts } = result.draft;
		const column = doc.modules[doc.moduleOrder[0]].caseListConfig?.columns[1];
		if (sort === "implicit") {
			expect(column).toMatchObject({
				searchResultCalculation: { searchOnly: true },
			});
			expect(column?.sort).toBeUndefined();
		} else {
			expect(column).toMatchObject({ sort: { direction: "asc" } });
			expect(column).not.toHaveProperty("searchResultCalculation");
		}
		const back = (exportedBody(doc) as AppJson).modules[0].case_details.short;
		expect(back.sort_elements).toMatchObject([{ field: "_cc_calculated_1" }]);
		expect(sameXPathText(field, String(back.columns[1].field))).toBe(true);
		expect(
			facts.rewrites.some((entry) => entry.id === "empty-rows-guard"),
		).toBe(false);
	},
);

it("keeps the ordinary answer guard when a case list menu item rules out Results even without the sort", async () => {
	const field = `string(${guarded})`;
	const result = await readAnswers(
		field,
		"'Local'",
		[1],
		"hidden-first",
		(_, menu) => {
			menu.case_list = { show: true, label: { en: "Directory" } };
		},
	);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { doc, facts } = result.draft;
	const menu = doc.modules[doc.moduleOrder[0]];
	expect(menu.caseListMenuItem).toBeDefined();
	const column = menu.caseListConfig?.columns[1];
	expect(column).toMatchObject({
		kind: "calculated",
		expression: { kind: "call", fn: "string" },
	});
	expect(column?.sort).toBeUndefined();
	expect(column).not.toHaveProperty("searchResultCalculation");
	const back = (exportedBody(doc) as AppJson).modules[0].case_details.short;
	expect(back.columns[1].field).toBe(field);
	expect(back.sort_elements).toMatchObject([{ field: "_cc_calculated_1" }]);
	expect(facts.rewrites.some((entry) => entry.id === "empty-rows-guard")).toBe(
		false,
	);
});

it("keeps the guard on the later answer in an implicit Results calculation", async () => {
	// Results guards only the last answer. The ordinary calculation
	// would add a guard inside every string() before reaching that one.
	const values = Array.from({ length: 12 }, () => `string(${village})`);
	const field = `concat(${values.join(", ' / ', ")}, ' / ', ${guarded})`;
	const result = await readAnswers(field, "'Local'", [1], "hidden-first");
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { doc, facts } = result.draft;
	const column = doc.modules[doc.moduleOrder[0]].caseListConfig?.columns[1];
	expect(column).toMatchObject({
		searchResultCalculation: { searchOnly: true },
	});
	expect(column?.sort).toBeUndefined();
	const back = (exportedBody(doc) as AppJson).modules[0].case_details.short;
	expect(back.columns[1].field).toBe(field);
	expect(back.sort_elements).toMatchObject([{ field: "_cc_calculated_1" }]);
	expect(facts.rewrites.some((entry) => entry.id === "empty-rows-guard")).toBe(
		false,
	);
});

it("recognizes the implicit Results calculation under its translated piece's new key", async () => {
	const field = (key: string) => `concat($${key}, ' ', string(${village}))`;
	const result = await readAnswers(
		field("greeting"),
		"'Local'",
		[1],
		"hidden-first",
		(short) => {
			Object.assign(short.columns[1], {
				format: "translatable-enum",
				enum: [{ key: "greeting", value: { en: "Hello" } }],
			});
		},
	);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { doc, facts } = result.draft;
	const column = doc.modules[doc.moduleOrder[0]].caseListConfig?.columns[1];
	expect(column).toMatchObject({
		searchResultCalculation: { searchOnly: true },
		texts: [{ label: "Hello" }],
	});
	expect(column?.sort).toBeUndefined();
	const back = (exportedBody(doc) as AppJson).modules[0].case_details.short;
	const keys = back.columns[1].enum;
	if (!Array.isArray(keys)) throw new Error("Missing translated wording");
	expect(keys).toMatchObject([
		{ key: expect.any(String), value: { en: "Hello" } },
	]);
	expect(back.columns[1].field).toBe(field(keys[0].key));
	expect(back.sort_elements).toMatchObject([{ field: "_cc_calculated_1" }]);
	expect(facts.rewrites.some((entry) => entry.id === "empty-rows-guard")).toBe(
		false,
	);
});

it.each([
	["keeps distinct", guarded, village, false],
	["separates", village, guarded, true],
] as const)(
	"%s a hidden calculation and the sorted answer",
	async (_, hidden, visible, grouped) => {
		const result = await readAnswers(
			`string(${visible})`,
			"'Local'",
			[1],
			"hidden-first",
			(short) => {
				Object.assign(short.columns[0], {
					field: `string(${hidden})`,
					useXpathExpression: true,
				});
			},
		);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc, facts } = result.draft;
		const back = (exportedBody(doc) as AppJson).modules[0].case_details.short;
		const first = back.columns[0].field;
		const sorted = back.columns[1].field;
		expect(first).not.toBe(sorted);
		expect(
			sameXPathText(String(first), `string(${grouped ? guarded : hidden})`),
		).toBe(true);
		expect(sameXPathText(String(sorted), `string(${visible})`)).toBe(true);
		expect(back.sort_elements).toMatchObject([{ field: "_cc_calculated_1" }]);
		expect(
			facts.rewrites.some((entry) => entry.id === "empty-rows-guard"),
		).toBe(grouped);
	},
);

it("keeps the default sort on an invisible first answer", async () => {
	const body = searchList();
	const { short } = body.modules[0].case_details;
	short.columns.unshift({
		...short.columns[0],
		field: guarded,
		format: "invisible",
		header: { en: "Village" },
		useXpathExpression: true,
	});
	short.sort_elements = [];
	const result = readHqApp(
		await inputFor(body, { recordDialect: recordDialectRoundTrip }),
	);
	expect(result.defects).toEqual([]);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const back = (exportedBody(result.draft.doc) as AppJson).modules[0]
		.case_details.short;
	expect(back.columns[0]).toMatchObject({
		format: "invisible",
		field: guarded,
	});
	expect(back.sort_elements).toMatchObject([
		{ field: "_cc_calculated_0", direction: "ascending" },
	]);
});

it.each(["cached", "formatted"])(
	"keeps the sort HQ already gives to the earlier %s case ID",
	async (display) => {
		const body = searchList();
		const route = body.modules[0];
		const { short } = route.case_details;
		const first = {
			...short.columns[0],
			field: "@case_id",
			format: "plain",
			useXpathExpression: true,
		};
		if (display === "cached") route.show_case_list_optimization_options = true;
		short.columns.push(
			{
				...first,
				header: { en: "Identifier" },
				...(display === "cached"
					? { optimization: "cache" }
					: { format: "markdown" }),
			},
			{ ...first, header: { en: "Reference" } },
		);
		short.sort_elements = [positionalSort(2)];
		const result = readHqApp(
			await inputFor(body, { recordDialect: recordDialectRoundTrip }),
		);
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc } = result.draft;
		const columns = doc.modules[doc.moduleOrder[0]].caseListConfig?.columns;
		expect(columns?.[1]).toMatchObject({
			kind: "calculated",
			sort: { priority: 0 },
		});
		expect(columns?.[2]).toMatchObject({ kind: "plain", field: "case_id" });
		expect(columns?.[2]?.sort).toBeUndefined();
		const published = (exportedBody(doc) as AppJson).modules[0].case_details
			.short;
		expect(published.sort_elements).toMatchObject([
			{ field: "_cc_calculated_1" },
		]);
		expect(published.columns[1].field).toBe("@case_id");
	},
);

it("keeps the sort a named tile already shadows and the order of repeated keys", async () => {
	const result = await readAnswers(guarded, guarded, [1, 2, 1], "named-tile");
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { short } = (exportedBody(result.draft.doc) as AppJson).modules[0]
		.case_details;
	expect(short.sort_elements.map(({ field }) => field)).toEqual([
		"_cc_calculated_1",
		"_cc_calculated_2",
		"_cc_calculated_1",
	]);
});

it("keeps the sorted Search header on a menu listing another menu's forms", async () => {
	const result = await readAnswers(guarded, village, [2], "listed");
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { doc } = result.draft;
	const { short } = (exportedBody(doc) as AppJson).modules[0].case_details;
	expect(short.columns[1].field).not.toBe(short.columns[2].field);
	expect(short.sort_elements).toMatchObject([{ field: "_cc_calculated_2" }]);
	expect(
		doc.modules[doc.moduleOrder[0]].caseListConfig?.columns[2],
	).toMatchObject({
		header: "Selected village",
		sort: { priority: 0 },
		separateSortGroup: 1,
	});
});

it("keeps a listing menu's sort on the first Search header when the second answer gains a guard", async () => {
	const result = await readAnswers(guarded, village, [1], "listed");
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const { doc } = result.draft;
	const route = doc.modules[doc.moduleOrder[0]];
	expect(route.caseType).toBeUndefined();
	expect(route.formsFromMenu?.menuUuid).toBe(doc.moduleOrder[1]);
	expect(route.caseListConfig?.searchInputs).toMatchObject([
		{ name: "village", kind: "simple", property: "home_village" },
	]);
	const { short } = (exportedBody(doc) as AppJson).modules[0].case_details;
	expect(short.columns.slice(1)).toMatchObject([
		{ header: { en: "Search" }, field: guarded, optimization: "cache" },
		{
			header: { en: "Selected village" },
			field: guarded,
			optimization: "cache",
		},
	]);
	expect(short.sort_elements).toMatchObject([{ field: "_cc_calculated_1" }]);
});

async function readSortedLength(listed: boolean, type: "plain" | "int") {
	const body = searchList(listed);
	const { short, long } = body.modules[0].case_details;
	for (const [screen, field] of [
		[short, `string-length(${guarded})`],
		[long, `string-length(${village})`],
	] as const)
		screen.columns.push({
			...screen.columns[0],
			field,
			header: { en: "Search" },
			useXpathExpression: true,
		});
	short.sort_elements = [{ ...positionalSort(1), type }];
	const result = readHqApp(
		await inputFor(body, { recordDialect: recordDialectRoundTrip }),
		{ claims: "full" },
	);
	expect(result.defects).toEqual([]);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	return result;
}

it.each([
	["a menu with its own forms", false],
	["a listing menu", true],
] as const)(
	"derives an integer sort for a numeric Search answer on %s",
	async (_, listed) => {
		const { doc } = (await readSortedLength(listed, "int")).draft;
		const columns = doc.modules[doc.moduleOrder[0]].caseListConfig?.columns;
		expect(columns?.[1].sort).toMatchObject({ priority: 0 });
		expect(columns?.[1].sort).not.toHaveProperty("comparator");
		const { short } = (exportedBody(doc) as AppJson).modules[0].case_details;
		expect(short.sort_elements).toMatchObject([
			{ field: "_cc_calculated_1", type: "int" },
		]);
	},
);

it("keeps a listing menu's text sort on a numeric Search answer and accounts for each screen's guard", async () => {
	const result = await readSortedLength(true, "plain");
	const { doc, facts } = result.draft;
	const route = doc.modules[doc.moduleOrder[0]];
	const columns = route.caseListConfig?.columns;
	expect(columns).toHaveLength(2);
	expect(columns?.[1]).toMatchObject({
		expression: {
			kind: "call",
			fn: "string-length",
			args: [{ kind: "term", term: { kind: "input" } }],
		},
		sort: { priority: 0, comparator: "text" },
	});
	expect(columns?.[1]).not.toHaveProperty("searchResultCalculation");
	const { short, long } = (exportedBody(doc) as AppJson).modules[0]
		.case_details;
	expect(short.sort_elements).toMatchObject([
		{ field: "_cc_calculated_1", type: "plain" },
	]);
	for (const screen of [short, long])
		expect(screen.columns[1].field).toBe(`string-length(${guarded})`);
	const paths = ["long", "short"].map(
		(screen) => `/modules/0/case_details/${screen}/columns/1/field`,
	);
	expect(
		[...result.claims.records()]
			.filter(
				(record) =>
					record.key === "schema:DetailColumn.field" &&
					paths.includes(record.where) &&
					record.standing === "held",
			)
			.map((record) => record.where)
			.sort(),
	).toEqual(paths);
	expect(
		facts.rewrites
			.filter(
				(entry) =>
					entry.id === "empty-rows-guard" &&
					entry.key === "schema:DetailColumn.field",
			)
			.map((entry) => entry.pointer),
	).toEqual([paths[0]]);
});
