// The list's filter box over production columns and the list's own order
// plan: which fields fuzzy search reads (a field's sort text, which a field
// with no sort key lacks and a carrier holds as its raw value), the order each
// platform shows the matches in, and what an empty or all-space box does.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	type ListFilterOptions,
	readFilteredPage,
	rowsMatchingFilterText,
} from "@/components/preview/shared/listFilter";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import {
	type CalculatedSort,
	type CaseListConfig,
	type CaseProperty,
	type Column,
	type ColumnLoadBehavior,
	calculatedColumn,
	dateColumn,
	linkColumn,
	makeTranslationUnitId,
	mapLayerColumn,
	mapLocationColumn,
	NAMED_TILE_SLOTS,
	namedTileSlotsSchema,
	overdueMarkerColumn,
	phoneColumn,
	plainColumn,
	proseText,
	simpleSearchInputDef,
	tileCell,
} from "@/lib/domain";
import {
	coalesce,
	eq,
	ifExpr,
	input,
	literal,
	lt,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { projectProseTemplate } from "@/lib/domain/prose";
import { assertAdmittedPreviewDoc } from "@/lib/preview/__tests__/fixtures/admittedDoc";
import {
	caseListSortOptions,
	LIST_ORDER,
} from "@/lib/preview/caseListSortMenu";
import { ordinaryCaseResultCell } from "@/lib/preview/caseMap";
import { tileResultsColumns } from "@/lib/preview/caseTileRendering";
import type { ColumnDisplayContext } from "@/lib/preview/columnDisplay";
import type { CaseRowWithCalculated } from "@/lib/preview/engine/caseDataBindingTypes";
import { previewWorkerCaseListOrderPlan } from "@/lib/preview/engine/caseListOrder";
import { previewDataRefusalSubject } from "@/lib/preview/engine/dataRefusal";
import { previewPlatformRules } from "@/lib/preview/platform";
import { dataRefusalCopy } from "@/lib/preview/runtimeMessages";
import { projectWorkerColumn } from "@/lib/preview/workerModule";

const NAME = testUuid("list-filter-name");
const VILLAGE = testUuid("list-filter-village");

const DISPLAY: ColumnDisplayContext = {
	calculatedTemporalTypes: new Map(),
	caseProperties: [],
	today: new Date("2026-05-06T12:00:00Z"),
	projectProse: (template) =>
		projectProseTemplate(template, { fields: {}, forms: {}, fieldOrder: {} })
			.text,
};

const NO_IMAGES = () => undefined;
const WEB_APPS = previewPlatformRules("web-apps");
const ANDROID = previewPlatformRules("android");

function client(
	id: string,
	name: string,
	village?: string,
): CaseRowWithCalculated {
	return {
		case_id: id,
		case_type: "client",
		case_name: name,
		app_id: "app",
		owner_id: "worker",
		status: "open",
		opened_on: null,
		modified_on: null,
		closed_on: null,
		external_id: null,
		parent_case_id: null,
		properties: village === undefined ? {} : { village },
		calculated: {},
	} as CaseRowWithCalculated;
}

type ListSettings = Partial<
	Pick<
		CaseListConfig,
		"optimizations" | "calculatedSorts" | "tile" | "searchInputs"
	>
>;

/** The list's shown columns and its order plan, as the running list reads them. */
function listOf(
	columns: Column[],
	settings: ListSettings = {},
	properties: CaseProperty[] = [],
) {
	const config: CaseListConfig = {
		columns,
		listColumnOrder: columns.map((column) => column.uuid),
		detailColumnOrder: columns.map((column) => column.uuid),
		searchInputs: [],
		...settings,
	};
	const doc = buildDoc({
		appName: "Clients",
		caseTypes: [
			{
				name: "client",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "village", label: proseText("Village"), data_type: "text" },
					{ name: "client_code", label: proseText("Code"), data_type: "text" },
					{
						name: "visit_date",
						label: proseText("Visit date"),
						data_type: "date",
					},
					...properties,
				],
			},
		],
		modules: [
			{
				name: "Clients",
				caseType: "client",
				caseListMenuItem: {},
				caseListConfig: config,
				...(config.searchInputs.length > 0 && { caseSearchConfig: {} }),
			},
		],
	});
	const mod = doc.modules[doc.moduleOrder[0]];
	return {
		doc,
		shown: columns.filter((column) => column.visibleInList !== false),
		optimizations: config.optimizations,
		display: config.searchInputs.length
			? { ...DISPLAY, reading: "results" as const }
			: DISPLAY,
		plan: previewWorkerCaseListOrderPlan(
			mod,
			doc,
			config,
			config.searchInputs.length ? "search" : "case",
		),
	};
}

/** A list of names, ordered by name, and a shown village with no sort key. */
const namesAndVillages = () =>
	listOf([
		plainColumn(NAME, "case_name", "Name", {
			sort: { direction: "asc", priority: 0 },
		}),
		plainColumn(VILLAGE, "village", "Village"),
	]);

function filtered(
	list: ReturnType<typeof listOf>,
	rows: readonly CaseRowWithCalculated[],
	text: string,
	options: ListFilterOptions,
): string[] {
	return rowsMatchingFilterText(
		list.shown,
		rows,
		text,
		list.display,
		list.plan,
		{ ...options, optimizations: list.optimizations },
	).map((row) => row.case_id);
}

describe("the quick filter on Search results ordered by a calculation", () => {
	const ORDER = testUuid("filter-order");
	const CODE = testUuid("filter-code");
	const name = plainColumn(NAME, "case_name", "Name");
	const code = (loadBehavior?: ColumnLoadBehavior): Column => ({
		...calculatedColumn(CODE, "Code", term(prop("client", "client_code"))),
		...(loadBehavior && { loadBehavior }),
	});
	const wait: CalculatedSort = {
		uuid: ORDER,
		direction: "asc",
		priority: 0,
		expression: {
			kind: "call",
			fn: "sleep",
			args: [term(literal(0)), term(prop("client", "case_id"))],
		},
	};
	const negativeWait: CalculatedSort = {
		uuid: testUuid("negative-wait"),
		direction: "asc",
		priority: 1,
		expression: {
			kind: "call",
			fn: "sleep",
			args: [term(literal(-1)), term(prop("client", "case_id"))],
		},
	};
	const settings: ListSettings = {
		optimizations: true,
		searchInputs: [
			simpleSearchInputDef(
				testUuid("village-search"),
				"village",
				"Village",
				"text",
				"village",
			),
		],
		calculatedSorts: [wait],
	};
	const row = {
		...client("result-04", "Clinic"),
		properties: {
			village: "north",
			client_code: "code04",
			visit_date: "2026-01-23",
		},
		calculated: { [ORDER]: "result-04", [CODE]: "code04", [VILLAGE]: "north" },
	};
	const options = (rules: ListFilterOptions["rules"], fuzzy = false) => ({
		rules,
		fuzzy,
		imageReference: NO_IMAGES,
		edited: true,
	});

	it.each([
		["web-apps", undefined, ["code04", "Clinic"]],
		["android", undefined, ["code04", "Clinic"]],
		["web-apps", "cache", ["code04", "Clinic"]],
		["android", "cache", ["result-04", "Clinic"]],
		["web-apps", "defer", ["result-04"]],
		["android", "defer", ["result-04"]],
		["web-apps", "cache-and-defer", ["result-04", "Clinic"]],
		["android", "cache-and-defer", ["result-04", "Clinic"]],
	] as const)(
		"%s with Code loading set to %s reads the order value or the templates",
		(platform, behavior, expected) => {
			const list = listOf([name, code(behavior)], settings);
			const exact = options(previewPlatformRules(platform));
			const terms = ["result-04", "code04", "Clinic", "result-00"];
			expect(
				terms.filter((text) => filtered(list, [row], text, exact).length > 0),
			).toEqual(expected);
		},
	);

	it("keeps the ordinary order value available only to fuzzy search", () => {
		const list = listOf([name, code()], settings);
		expect(filtered(list, [row], "result", options(ANDROID))).toEqual([]);
		expect(filtered(list, [row], "result-05", options(ANDROID, true))).toEqual([
			row.case_id,
		]);
	});

	it("keeps deferred Search matches in numeric order across the list and within a page", () => {
		const list = listOf([name, code("cache-and-defer")], {
			...settings,
			calculatedSorts: [
				{
					...wait,
					comparator: "decimal",
					expression: {
						kind: "call",
						fn: "sleep",
						args: [term(literal(0)), term(prop("client", "client_code"))],
					},
				},
			],
		});
		// A raw name template gives the near match a higher score. Only
		// values tied by EntitySorter can move the exact match ahead of it.
		const result = (id: string, value: string, name: string) => ({
			...client(id, name),
			properties: { client_code: value },
			calculated: { [ORDER]: value, [CODE]: value },
		});
		const rows = [
			result("a", "-0", "anax"),
			result("b", "0", "anaya"),
			result("c", "0.1", "anax"),
			result("d", "0.10000000000000000001", "anaya"),
			result("e", ".2", "anax"),
			result("f", ".8", "anaya"),
			result("g", "2026-01-02", "anax"),
			result("h", "2026-01-03", "anaya"),
		];
		const read = (page: typeof rows) =>
			readFilteredPage(list.shown, page, "anaya", list.display, list.plan, {
				...options(WEB_APPS, true),
				optimizations: list.optimizations,
			}).rows.map(({ case_id }) => case_id);
		expect(read(rows)).toEqual(["a", "b", "d", "c", "e", "f", "g", "h"]);
		expect(read(rows.slice(4, 6))).toEqual(["e", "f"]);
		expect(read(rows.slice(0, 3))).toEqual(["a", "b", "c"]);
		expect(
			read([result("i", "0000-02-29", "anax"), result("j", "none", "anaya")]),
		).toEqual(["j", "i"]);
	});

	it("stops a deferred Web Apps filter only when a term reaches a negative wait", () => {
		const sortedName = plainColumn(NAME, "case_name", "Name", {
			sort: { direction: "asc", priority: 0 },
		});
		const list = listOf([sortedName, code("defer")], {
			...settings,
			calculatedSorts: [negativeWait],
		});
		// The names already decide the order. Both cases can open even
		// though the second rule would fail on either of them.
		const page = ["Hilltop", "Riverside"].map((place) => ({
			...client(place, `Clinic ${place}`),
			calculated: { [negativeWait.uuid]: null },
			invalidWaits: [negativeWait.uuid],
		}));
		const read = (text: string, fuzzy = false) =>
			readFilteredPage(list.shown, page, text, list.display, list.plan, {
				...options(WEB_APPS, fuzzy),
				optimizations: list.optimizations,
			});
		const stopped = {
			rows: [],
			refusal: { reason: { kind: "negative-sort-wait" } },
		};
		// Hilltop matched, but Riverside reached the wait. Neither can be shown.
		expect(read("clinic hilltop")).toMatchObject(stopped);
		expect(read("hilltop clinic", true)).toMatchObject(stopped);
		expect(read("clnic")).toMatchObject(stopped);
		expect(read("clnic", true)).toEqual({ rows: page, refusal: undefined });
		expect(read("clinic")).toEqual({ rows: page, refusal: undefined });
		expect(read("")).toEqual({ rows: page, refusal: undefined });
	});

	function replayList() {
		const village = plainColumn(VILLAGE, "village", "Village", {
			sort: { direction: "asc", priority: 0 },
		});
		let expression: CalculatedSort["expression"] = {
			kind: "call",
			fn: "sleep",
			args: [
				ifExpr(
					lt({ kind: "call", fn: "random", args: [] }, literal(0)),
					term(literal(-1)),
					term(literal(0)),
				),
				term(prop("client", "case_id")),
			],
		};
		for (let i = 0; i < 7; i++)
			expression = coalesce(term(literal("")), expression);
		const list = listOf([name, village, code("cache-and-defer")], {
			...settings,
			calculatedSorts: [{ ...wait, priority: 1, expression }],
		});
		const limited = {
			...client("a", "Clinic Hilltop", "North"),
			calculated: { [ORDER]: null },
			replayLimits: [ORDER],
		};
		const read = (rows: CaseRowWithCalculated[], text: string) =>
			readFilteredPage(list.shown, rows, text, list.display, list.plan, {
				...options(WEB_APPS),
				optimizations: list.optimizations,
			});
		return { limited, read };
	}

	it("reports the replay limit only when a quick filter term reaches the deferred field", () => {
		const { limited, read } = replayList();
		const page = [limited];
		expect(read(page, "")).toEqual({ rows: page, refusal: undefined });
		expect(read(page, "hilltop")).toEqual({ rows: page, refusal: undefined });
		expect(read(page, "hilltop missing")).toMatchObject({
			rows: [],
			refusal: { reason: { kind: "list-replay-limit" } },
		});
	});

	it("reports the replay limit only when two matches tie on the preceding comparison", () => {
		const { limited, read } = replayList();
		const first = { ...limited, sortPeers: { [ORDER]: "a" } };
		const twin = {
			...client("b", "Clinic Riverside", "North"),
			calculated: { [ORDER]: "b" },
			sortPeers: { [ORDER]: "a" },
		};
		const other = {
			...client("c", "Clinic Hilltop South", "South"),
			calculated: { [ORDER]: "c" },
			sortPeers: { [ORDER]: "c" },
		};
		const page = [first, twin, other];
		// All terms match on names alone. Only a surviving North tie
		// needs the calculation that reached the limit.
		expect(read(page, "hilltop")).toEqual({
			rows: [first, other],
			refusal: undefined,
		});
		expect(read(page, "clinic")).toMatchObject({
			rows: [],
			refusal: { reason: { kind: "list-replay-limit" } },
		});
	});

	it("checks deferred calculations in field order even when their sort priorities differ", () => {
		const page = [
			{
				...row,
				calculated: { ...row.calculated, [negativeWait.uuid]: null },
				invalidWaits: [negativeWait.uuid],
			},
		];
		const read = (calculatedSorts: CalculatedSort[]) => {
			const list = listOf([name, code("defer")], {
				...settings,
				calculatedSorts,
			});
			return readFilteredPage(
				list.shown,
				page,
				"result",
				list.display,
				list.plan,
				{ ...options(WEB_APPS), optimizations: list.optimizations },
			);
		};
		expect(read([wait, negativeWait])).toEqual({
			rows: page,
			refusal: undefined,
		});
		expect(read([negativeWait, wait])).toMatchObject({
			rows: [],
			refusal: { reason: { kind: "negative-sort-wait" } },
		});
	});

	it("matches the value returned with the row when the order draws a UUID", () => {
		const list = listOf([name, code("defer")], {
			...settings,
			calculatedSorts: [
				{
					uuid: ORDER,
					direction: "asc",
					priority: 0,
					expression: { kind: "call", fn: "uuid", args: [] },
				},
			],
		});
		const returned = "f1e06fd2-24b0-4f70-a525-e0769a44cad9";
		const rows = [{ ...row, calculated: { [ORDER]: returned } }];
		expect(filtered(list, rows, "F1E06", options(ANDROID))).toEqual([
			row.case_id,
		]);
		expect(filtered(list, rows, row.case_id, options(ANDROID))).toEqual([]);
	});

	it("uses the kept date key even without a date rule and skips a keyless neighbor", () => {
		const date = dateColumn(
			testUuid("visit"),
			"visit_date",
			"Visit",
			"%d/%m/%Y",
		);
		const list = listOf([name, code("defer"), date], settings);
		expect(filtered(list, [row], "result 2026-01", options(WEB_APPS))).toEqual([
			row.case_id,
		]);
		expect(filtered(list, [row], "23/01", options(WEB_APPS))).toEqual([]);
		expect(filtered(list, [row], "Clinic", options(WEB_APPS, true))).toEqual(
			[],
		);
	});

	it("uses a raw template only for uncached neighbors on a mixed list", () => {
		const village: Column = {
			...calculatedColumn(VILLAGE, "Village", term(prop("client", "village"))),
			loadBehavior: "cache",
		};
		const list = listOf([name, code("defer"), village], settings);
		const rows = [{ ...row, case_name: "José RIVERSIDE market" }];
		for (const rules of [WEB_APPS, ANDROID]) {
			const exact = options(rules);
			expect(filtered(list, rows, "river code04 result-04", exact)).toEqual([
				row.case_id,
			]);
			expect(filtered(list, rows, "north", exact)).toEqual([]);
			expect(filtered(list, rows, "jose", exact)).toEqual([]);
			expect(filtered(list, rows, "rivrside", options(rules, true))).toEqual(
				[],
			);
			expect(filtered(list, rows, "markt", options(rules, true))).toEqual([
				row.case_id,
			]);
		}
	});

	it("does not switch the Results filter for a hidden or Details-only choice", () => {
		for (const notOnList of [false, true]) {
			const hidden = {
				...code("defer"),
				visibleInList: false,
				...(notOnList && { notOnList: true as const }),
			};
			const list = listOf([name, hidden], settings);
			expect(filtered(list, [row], "Clinic", options(ANDROID))).toEqual([
				row.case_id,
			]);
			expect(filtered(list, [row], "result-04", options(WEB_APPS))).toEqual([]);
		}
	});

	it("keeps a named tile's detail flag when its rebuilt slots lose their field flags", () => {
		const columns = NAMED_TILE_SLOTS.map((slot) =>
			slot === "topLeftText"
				? code("defer")
				: plainColumn(testUuid(slot), "case_name", slot),
		);
		const namedSlots = Object.fromEntries(
			NAMED_TILE_SLOTS.map((slot, index) => [slot, columns[index].uuid]),
		) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>;
		const list = listOf(columns, { ...settings, tile: { namedSlots } });
		expect(filtered(list, [row], "result-04", options(WEB_APPS))).toEqual([
			row.case_id,
		]);
		expect(filtered(list, [row], "result-04", options(ANDROID))).toEqual([]);
		expect(filtered(list, [row], "code04", options(ANDROID))).toEqual([
			row.case_id,
		]);
	});
});

describe("the fields fuzzy search reads", () => {
	const amina = client("amina", "Amina", "Riverside");

	it("never matches a near miss on a field that keeps no sort key", () => {
		// The village is shown, holds no rule and keeps no key, so the device
		// has no sort text to read a near miss against.
		expect(
			filtered(namesAndVillages(), [amina], "rivrside", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual([]);
		// Its shown text still matches the exact term.
		expect(
			filtered(namesAndVillages(), [amina], "riverside", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina"]);
	});

	it("matches a near miss on a carrier's raw value", () => {
		// In a tile list an order rule on a column hidden from Results is a
		// carrier, whose raw value is its own sort text.
		const tileList = listOf(
			[
				plainColumn(NAME, "case_name", "Name", { tile: tileCell(0, 0, 12, 1) }),
				plainColumn(VILLAGE, "village", "Village", {
					visibleInList: false,
					sort: { direction: "asc", priority: 0 },
				}),
			],
			{ tile: {} },
		);
		expect(tileList.plan.carriers.map((carrier) => carrier.property)).toEqual([
			"village",
		]);
		expect(
			filtered(tileList, [amina], "rivrside", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina"]);
		expect(
			filtered(tileList, [amina], "rivrside", {
				fuzzy: false,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual([]);
	});

	it("matches a near miss on a sorted field's words", () => {
		expect(
			filtered(namesAndVillages(), [client("a", "Amina Smyth")], "smith", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["a"]);
	});
});

describe("an optimized Android Search column with an unloaded answer", () => {
	const prompt = testUuid("list-filter-prompt");
	const status = testUuid("list-filter-status");
	const note = testUuid("list-filter-note");
	const ready = { uuid: testUuid("list-filter-ready"), label: "Ready" };
	// Search calculations cannot carry an authored sort. A translated
	// calculation has its own key even when Name orders the list. Deferring
	// Note selects Android's optimized reader for every column.
	const list = (translated: boolean) =>
		listOf(
			[
				plainColumn(NAME, "case_name", "Name", {
					sort: { direction: "asc", priority: 0 },
				}),
				{
					...calculatedColumn(
						status,
						"Status",
						translated
							? { kind: "case-text", textUuid: ready.uuid }
							: term(literal(ready.label)),
						{ visibleInDetail: false },
					),
					...(translated && { texts: [ready] }),
					searchResultCalculation: {
						expression: ifExpr(
							eq(prop("client", "case_name"), literal("Zara")),
							term(input(prompt)),
							term(literal("Riverside")),
						),
					},
				},
				plainColumn(VILLAGE, "village", "Village", {
					sort: { direction: "asc", priority: 1 },
				}),
				{
					...calculatedColumn(note, "Note", term(literal("Open"))),
					loadBehavior: "defer",
				},
			],
			{
				optimizations: true,
				searchInputs: [
					simpleSearchInputDef(prompt, "village", "Village", "text", "village"),
				],
			},
		);
	const withKey = list(true);
	const withoutKey = list(false);
	const options = {
		fuzzy: true,
		rules: ANDROID,
		optimizations: withKey.optimizations,
		edited: true,
		imageReference: NO_IMAGES,
	};
	const earlier = {
		...client("a", "Adele"),
		calculated: { [status]: "Riverside", [note]: "Open" },
	};
	const diagnosticText = {
		...client("z", "Zara", "Riverside"),
		calculated: {
			[status]: "<invalid xpath: Montréal has not been loaded>",
			[note]: "Open",
		},
	};
	const failed = { ...diagnosticText, androidSearchCellErrors: [status] };
	const page = [earlier, failed];
	const read = (text: string) =>
		readFilteredPage(
			withKey.shown,
			page,
			text,
			withKey.display,
			withKey.plan,
			options,
		);

	it("admits both lists and gives only the translated Status a sort key", () => {
		for (const { doc, plan } of [withKey, withoutKey]) {
			assertAdmittedPreviewDoc(doc);
			expect(plan.fields[0].key).toMatchObject({ property: "case_name" });
			expect(plan.fields[1].column.uuid).toBe(status);
			expect(plan.fields[1].rule).toBeUndefined();
			expect(plan.fields[2].key).toMatchObject({ property: "village" });
		}
		expect(withKey.plan.fields[1].key).toEqual({
			kind: "calculated",
			column: status,
		});
		expect(withoutKey.plan.fields[1].key).toBeUndefined();
	});

	it.each([
		"Instance referenced by instance(search-input:results) has not been loaded",
		"Attempting to select element 1 of a list with only 1 elements.",
		"unsupported construct [Bad algorithm key Ada.]",
	])(
		"explains the failed Android sort without guessing the cause for %s",
		(message) => {
			const row = {
				...failed,
				calculated: {
					...failed.calculated,
					[status]: `<invalid xpath: ${message}>`,
				},
			};
			const { refusal } = readFilteredPage(
				withKey.shown,
				[row],
				"riverside",
				withKey.display,
				withKey.plan,
				options,
			);
			if (!refusal) throw new Error("Expected a stopped filter");
			const subject = previewDataRefusalSubject(refusal.reason, null);
			expect(dataRefusalCopy("eng", "filter", subject).body).toContain("sort");
			expect(dataRefusalCopy("spa", "filter", subject).body).toContain(
				"ordenar",
			);
		},
	);

	it("withholds partial matches and recovers on editing or clearing the same page", () => {
		// The second row stops before its village, even though that would match.
		const stopped = read("riverside");
		expect(stopped.rows).toEqual([]);
		if (!stopped.refusal) throw new Error("Expected a stopped filter");
		const subject = previewDataRefusalSubject(stopped.refusal.reason, null);
		expect(subject.kind).toBe("android-result-calculation");
		expect(dataRefusalCopy("eng", "filter", subject)).toMatchObject({
			title: "Android couldn’t filter these results",
			body: expect.stringContaining("change or clear the filter"),
		});
		expect(dataRefusalCopy("spa", "filter", subject)).toMatchObject({
			title: "Android no pudo filtrar estos resultados",
			body: expect.stringContaining("cambiar o borrar el filtro"),
		});
		expect(read("zara")).toEqual({ rows: [failed], refusal: undefined });
		expect(read("")).toEqual({ rows: page, refusal: undefined });
	});

	it("stops on the first fuzzy miss, even for a short second term", () => {
		expect(read("Zara q").refusal?.reason).toEqual({
			kind: "android-result-calculation",
		});
		expect(filtered(withKey, [failed], "Zora XPATH", options)).toEqual(["z"]);
	});

	it("requires a failed sort key and fuzzy search on Android", () => {
		const exact = { ...options, fuzzy: false };
		const web = { ...options, rules: WEB_APPS };
		expect(filtered(withoutKey, [failed], "riverside", options)).toEqual(["z"]);
		expect(filtered(withKey, [failed], "riverside", exact)).toEqual(["z"]);
		expect(filtered(withKey, [failed], "riverside", web)).toEqual(["z"]);
	});

	it("folds accents in ordinary text even when it looks like the diagnostic", () => {
		expect(
			filtered(withKey, [failed], "montreal", { ...options, fuzzy: false }),
		).toEqual([]);
		for (const rules of [ANDROID, WEB_APPS])
			expect(
				filtered(withKey, [diagnosticText], "montreal", { ...options, rules }),
			).toEqual(["z"]);
	});
});

describe("the order of the matches", () => {
	// The near miss comes first in the list's own order.
	const rows = [client("smyth", "Ann Smyth"), client("smith", "Ann Smith")];

	it.each([8, 48])(
		"binds an open option catalog once across %i matching rows",
		(size) => {
			const area: CaseProperty = {
				name: "area",
				label: proseText("Area"),
				data_type: "single_select",
				options: [
					{ value: "a", label: proseText("North") },
					{ value: "b", label: proseText("NORTH") },
				],
			};
			const list = listOf(
				[
					plainColumn(VILLAGE, "area", "Area", {
						sort: { direction: "asc", priority: 0 },
					}),
					plainColumn(NAME, "case_name", "Name", {
						sort: { direction: "asc", priority: 1 },
					}),
				],
				{},
				[area],
			);
			let reads = 0;
			const catalog: CaseProperty[] = Array.from({ length: size }, (_, i) => ({
				get name() {
					reads++;
					return `other_${i}`;
				},
				label: proseText("Other"),
			}));
			catalog.push(area, { name: "area", label: proseText("Duplicate") });
			const page = Array.from({ length: size }, (_, i) => ({
				...client(String(i), i % 2 ? "Ann Smith" : "Ann Smyth"),
				properties: { area: i % 2 ? "b" : "a" },
			}));
			// The cell's own wording differs, but the two catalog labels
			// still tie. The first declaration wins.
			const columnProperties = new Map([
				[
					VILLAGE,
					{
						...area,
						options: [
							{ value: "a", label: proseText("Place one") },
							{ value: "b", label: proseText("Place two") },
						],
					},
				],
			]);
			const display = { ...DISPLAY, caseProperties: catalog, columnProperties };
			const result = filtered({ ...list, display }, page, "place smith", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
				sortChoice: {
					picks: [{ column: VILLAGE, reversed: false }],
					thenListOrder: false,
				},
			});
			expect(result).toEqual([
				...page.filter((_, i) => i % 2).map((row) => row.case_id),
				...page.filter((_, i) => i % 2 === 0).map((row) => row.case_id),
			]);
			expect(reads).toBeLessThanOrEqual(2 * size);
		},
	);

	it.each([4, 32])(
		"resolves the Web Apps pick once across %i groups of tied matches",
		(size) => {
			const list = listOf([
				plainColumn(NAME, "case_name", "Name", {
					sort: { direction: "asc", priority: 0 },
				}),
				plainColumn(VILLAGE, "village", "Village", {
					sort: { direction: "asc", priority: 1 },
				}),
			]);
			const groups = Array.from({ length: size }, (_, i) =>
				String(i).padStart(2, "0"),
			);
			const page = groups.flatMap((village) => [
				client(`${village}-a`, "Ann Smyth", village),
				client(`${village}-b`, "Ann Smith", village),
			]);
			let reads = 0;
			const pick = {
				get column() {
					reads++;
					return VILLAGE;
				},
				reversed: false,
			};
			// Picking Village replaces the name order. Exact matches move
			// ahead of near misses only within each village.
			expect(
				filtered(list, page, "smith", {
					fuzzy: true,
					rules: WEB_APPS,
					edited: true,
					imageReference: NO_IMAGES,
					sortChoice: { picks: [pick], thenListOrder: false },
				}),
			).toEqual(groups.flatMap((village) => [`${village}-b`, `${village}-a`]));
			expect(reads).toBeLessThanOrEqual(3);
		},
	);

	it("keeps the given order with fuzzy search off", () => {
		expect(
			filtered(namesAndVillages(), rows, "ann", {
				fuzzy: false,
				rules: ANDROID,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["smyth", "smith"]);
	});

	it("puts an exact match first on Android, closest first", () => {
		expect(
			filtered(namesAndVillages(), rows, "smith", {
				fuzzy: true,
				rules: ANDROID,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["smith", "smyth"]);
	});

	it("leaves the list's own order in Web Apps", () => {
		expect(
			filtered(namesAndVillages(), rows, "smith", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["smyth", "smith"]);
	});

	it("falls back to the list's own ties after the picked field disappears", () => {
		expect(
			filtered(namesAndVillages(), rows, "smith", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
				sortChoice: {
					picks: [{ column: testUuid("removed"), reversed: false }],
					thenListOrder: false,
				},
			}),
		).toEqual(["smyth", "smith"]);
	});
});

describe("closeness among the rows the list's order ties", () => {
	const VISIT = testUuid("list-filter-visit");
	/* Ordered by village alone; the visit date is shown and keeps a sort key
	 * with no rule, which fuzzy search reads. */
	const byVillage = () =>
		listOf([
			plainColumn(VILLAGE, "village", "Village", {
				sort: { direction: "asc", priority: 0 },
			}),
			dateColumn(VISIT, "visit_date", "Visit", "%Y-%m-%d"),
		]);
	const visit = (id: string, village: string, date: string) =>
		({
			...client(id, id),
			properties: { village, visit_date: date },
		}) as CaseRowWithCalculated;
	/* "2024-05-03" holds the typed text; "2024-05-01" is a near miss of it. */
	const tied = [
		visit("a", "Kano", "2024-05-01"),
		visit("b", "Kano", "2024-05-03"),
	];

	it("keeps the visit date's sort key without a rule", () => {
		const plan = byVillage().plan;
		expect(plan.fields.map((field) => field.rule !== undefined)).toEqual([
			true,
			false,
		]);
		expect(plan.fields[1]?.key).toBeDefined();
	});

	it("puts the closer of two tied rows first in Web Apps, as Formplayer's stable sort leaves them", () => {
		expect(
			filtered(byVillage(), tied, "2024-05-03", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["b", "a"]);
	});

	it("keeps the list's order between rows its order tells apart in Web Apps", () => {
		const apart = [
			visit("a", "Abuja", "2024-05-01"),
			visit("b", "Kano", "2024-05-03"),
		];
		expect(
			filtered(byVillage(), apart, "2024-05-03", {
				fuzzy: true,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["a", "b"]);
		expect(
			filtered(byVillage(), apart, "2024-05-03", {
				fuzzy: true,
				rules: ANDROID,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["b", "a"]);
	});

	it("leaves tied rows in the list's order with fuzzy search off", () => {
		expect(
			filtered(byVillage(), tied, "2024-05", {
				fuzzy: false,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["a", "b"]);
	});
});

describe("an empty or all-space box", () => {
	const rows = [client("amina", "Amina", "Riverside"), client("blank", "")];
	const picked = (column: string): ListFilterOptions => ({
		fuzzy: false,
		rules: ANDROID,
		edited: false,
		imageReference: NO_IMAGES,
		sortChoice: {
			picks: [{ column, reversed: false }],
			thenListOrder: true,
		},
	});

	it("keeps map and hidden values after an Android pick with the box untouched", () => {
		const list = listOf(
			[
				phoneColumn(NAME, "phone", "Phone"),
				mapLocationColumn(testUuid("location"), "location", "Location"),
				mapLayerColumn(testUuid("points"), "points", "Points", "points"),
				plainColumn(VILLAGE, "village", "Village", { visibleInList: false }),
			],
			{},
			[
				{ name: "phone", label: proseText("Phone") },
				{
					name: "location",
					label: proseText("Location"),
					data_type: "geopoint",
				},
				{ name: "points", label: proseText("Points") },
			],
		);
		const page = [
			{ ...client("map", ""), properties: { location: "1.25 2.75" } },
			{ ...client("layer", ""), properties: { points: "2.5 3.5;3.5 4.5" } },
			client("hidden", "", "North"),
			client("blank", ""),
		];
		// The plan determines which fields exist even when the UI only
		// supplies ordinary cells to the filter.
		const cells = { ...list, shown: list.shown.filter(ordinaryCaseResultCell) };
		expect(filtered(cells, page, "", picked(NAME))).toEqual([
			"map",
			"layer",
			"hidden",
		]);
		expect(filtered(list, page, "1.25", picked(NAME))).toEqual(["map"]);
		expect(filtered(list, page, "north", picked(NAME))).toEqual(["hidden"]);
		expect(filtered(list, page, "location", picked(NAME))).toEqual([]);
	});

	it("reads only the named tile's text slot headings after an Android pick", () => {
		const columns = NAMED_TILE_SLOTS.map((slot) =>
			plainColumn(
				testUuid(slot),
				"case_name",
				slot.endsWith("Image") ? "Badge" : "Visit",
			),
		);
		const namedSlots = Object.fromEntries(
			NAMED_TILE_SLOTS.map((slot, index) => [slot, columns[index].uuid]),
		) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>;
		const extra = linkColumn(testUuid("extra"), "village", "Site", "Open", {
			sort: { direction: "asc", priority: 0 },
		});
		const list = listOf([...columns, extra], { tile: { namedSlots } });
		const pick = picked(`tile:topLeftText:${namedSlots.topLeftText}`);
		const page = [client("blank", "")];
		expect(filtered(list, page, "", pick)).toEqual(["blank"]);
		expect(filtered(list, page, "visit", pick)).toEqual(["blank"]);
		expect(filtered(list, page, "badge", pick)).toEqual([]);
		// The link itself is off the tile. Its raw sort carrier remains.
		const linked = [client("site", "", "https://example.org/clinic")];
		expect(filtered(list, linked, "clinic", pick)).toEqual(["site"]);
		expect(filtered(list, linked, "open", pick)).toEqual([]);
	});

	it("keeps the raw tile slot's localized label when its sort moves to an earlier slot", () => {
		const namedSlots = namedTileSlotsSchema.parse(
			Object.fromEntries(
				NAMED_TILE_SLOTS.map((slot) => [slot, testUuid(slot)]),
			),
		);
		const tile = { namedSlots, rawSlots: ["topRightText" as const] };
		const source = testUuid("area-order");
		// The first stored Village field holds the sort's label. The
		// first tile slot with that XPath gets the sort itself.
		const columns = [
			plainColumn(namedSlots.topRightText, "village", "Village"),
			plainColumn(namedSlots.topLeftText, "village", "Zone"),
			...NAMED_TILE_SLOTS.filter(
				(slot) => slot !== "topRightText" && slot !== "topLeftText",
			).map((slot) => plainColumn(namedSlots[slot], "case_name", "Name")),
			plainColumn(source, "village", "District", {
				visibleInList: false,
				sort: { direction: "asc", priority: 0, label: "Area" },
			}),
		];
		const list = listOf(columns, { tile });
		const page = [client("a", "", "North")];
		const pick = picked(`tile:topLeftText:${namedSlots.topLeftText}`);
		expect(filtered(list, page, "area north", pick)).toEqual(["a"]);
		expect(filtered(list, page, "village", pick)).toEqual([]);
		const values = new Map([
			[
				generatedWordingId(
					source,
					"caseRows",
					makeTranslationUnitId("column", source, "sort-label"),
				),
				"Ward",
			],
		]);
		const shown = columns.map((column) =>
			projectWorkerColumn(column, false, false, values),
		);
		const localized = { ...list, shown };
		expect(filtered(localized, page, "ward zone", pick)).toEqual(["a"]);
		expect(filtered(localized, page, "area", pick)).toEqual([]);
		const cells = tileResultsColumns(shown, tile, list.plan);
		expect(cells.slice(0, 2).map((cell) => cell.prefixLabel)).toEqual([
			"Ward",
			"Zone",
		]);
		const menu = caseListSortOptions({
			plan: list.plan,
			columns: shown,
			rules: previewPlatformRules("android").sortMenu,
			tiled: true,
			choice: LIST_ORDER,
		});
		expect(menu.slice(0, 2).map(({ name, arrow }) => [name, arrow])).toEqual([
			["Zone", "up"],
			["Ward", undefined],
		]);
	});

	it("keeps the assigned link and the labels hidden on ordinary rows in named text slots", () => {
		const namedSlots = namedTileSlotsSchema.parse(
			Object.fromEntries(
				NAMED_TILE_SLOTS.map((slot) => [slot, testUuid(slot)]),
			),
		);
		const columns = NAMED_TILE_SLOTS.map((slot) => {
			const id = namedSlots[slot];
			switch (slot) {
				case "topLeftText":
					return linkColumn(id, "client_code", "Site", "Open", {
						sort: { direction: "asc", priority: 0 },
					});
				case "topRightText":
					return overdueMarkerColumn(id, "visit_date", "Due", 1);
				case "middleLeftText":
					return mapLocationColumn(id, "location", "Location");
				case "middleRightText":
					return mapLayerColumn(id, "points", "Points", "points");
				default:
					return plainColumn(id, "case_name", "");
			}
		});
		const list = listOf(columns, { tile: { namedSlots } }, [
			{ name: "location", label: proseText("Location"), data_type: "geopoint" },
			{ name: "points", label: proseText("Points") },
		]);
		const page = [
			{
				...client("site", ""),
				properties: {
					client_code: "https://example.org/clinic",
					visit_date: "2050-01-01",
				},
			},
		];
		for (const rules of [ANDROID, WEB_APPS]) {
			const options = {
				fuzzy: false,
				rules,
				edited: true,
				imageReference: NO_IMAGES,
			};
			expect(filtered(list, page, "site open clinic", options)).toEqual([
				"site",
			]);
			expect(filtered(list, page, "due location points", options)).toEqual([
				"site",
			]);
			expect(filtered(list, page, "\u00a0\u2005", options)).toEqual(["site"]);
			expect(filtered(list, page, "name", options)).toEqual([]);
		}
		const cells = tileResultsColumns(columns, { namedSlots }, list.plan);
		expect(cells[0].prefixLabel).toBeUndefined();
		const labels = ["Site", "Due", "Location", "Points", "\u00a0"];
		expect(cells.flatMap((cell) => cell.prefixLabel ?? [])).toEqual(labels);
		const menu = caseListSortOptions({
			plan: list.plan,
			columns,
			rules: previewPlatformRules("android").sortMenu,
			tiled: true,
			choice: LIST_ORDER,
		});
		expect(menu.map(({ name }) => name)).toEqual(labels);
		// The sort stays on its own appended raw URL, outside the tile.
		expect(list.plan.workerSortFields?.at(-1)).toMatchObject({
			id: namedSlots.topLeftText,
			hasHeading: false,
			rank: 1,
		});
		expect(menu[0].arrow).toBeUndefined();
	});

	it("keeps every row for text of spaces alone, on both platforms", () => {
		for (const rules of [WEB_APPS, ANDROID])
			expect(
				filtered(namesAndVillages(), rows, "   ", {
					fuzzy: false,
					rules,
					edited: true,
					imageReference: NO_IMAGES,
				}),
			).toEqual(["amina", "blank"]);
	});

	it("keeps every row for an empty text in Web Apps, edited or not", () => {
		expect(
			filtered(namesAndVillages(), rows, "", {
				fuzzy: false,
				rules: WEB_APPS,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina", "blank"]);
	});

	it("keeps every row on Android until the worker has edited the box", () => {
		expect(
			filtered(namesAndVillages(), rows, "", {
				fuzzy: false,
				rules: ANDROID,
				edited: false,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina", "blank"]);
	});

	it("drops a row whose every field is blank on Android once the box was edited and emptied", () => {
		expect(
			filtered(namesAndVillages(), rows, "", {
				fuzzy: false,
				rules: ANDROID,
				edited: true,
				imageReference: NO_IMAGES,
			}),
		).toEqual(["amina"]);
	});
});
