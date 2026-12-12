// A pick in the list's Sort by orders the rows in the case store, through the
// same read the running list makes (`readCases` over `previewCaseStoreOrder`),
// so every page follows it. Android breaks the pick's ties by the order the
// list held before it; Web Apps sorts by the pick alone, and Preview breaks
// its ties by case id.

import type { Kysely } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { rowsMatchingFilterText } from "@/components/preview/shared/listFilter";
import { buildDoc, resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap } from "@/lib/case-store";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import type { Database } from "@/lib/case-store/sql/database";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import {
	type BlueprintDoc,
	type CaseListConfig,
	type ColumnLoadBehavior,
	calculatedColumn,
	columnSort,
	dateColumn,
	NAMED_TILE_SLOTS,
	plainColumn,
	proseText,
} from "@/lib/domain";
import { literal, prop, term } from "@/lib/domain/expression/builders";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import { projectProseTemplate } from "@/lib/domain/prose";
import { choiceValueColumns } from "@/proof/targeted/documents/choiceValueColumns";
import {
	type CaseListSortChoice,
	caseListSortOptions,
	LIST_ORDER,
	pickCaseListSort,
} from "../../caseListSortMenu";
import type { ColumnDisplayContext } from "../../columnDisplay";
import { previewPlatformRules } from "../../platform";
import { readCaseData, readCases } from "../caseDataBindingHelpers";
import type { CaseRowWithCalculated } from "../caseDataBindingTypes";
import { caseListOrderTerms } from "../caseListFilterFields";
import {
	previewCaseListOrderPlan,
	previewCaseStoreOrder,
	previewWorkerCaseListOrderPlan,
} from "../caseListOrder";

const APP_ID = "app-case-list-sort-pick";
const PROJECT_ID = "project-case-list-sort-pick";
const CASE_TYPE = "member";

const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "case_list_sort_pick_",
});

beforeEach(async () => {
	await dbHandle.pool.query(`
		INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES ('${APP_ID}', 'owner-a', '${PROJECT_ID}', 'Sort', 'sort')
	`);
});

const NAME = testUuid("sort-pick-name");
const VILLAGE = testUuid("sort-pick-village");
const AGE = testUuid("sort-pick-age");

/** Members listed by name, then village, with age hidden and sorted
 *  descending under a name in Sort by. */
function listDoc(): { doc: BlueprintDoc; config: CaseListConfig } {
	const columns = [
		plainColumn(NAME, "case_name", "Name", { sort: columnSort("asc", 1) }),
		plainColumn(VILLAGE, "village", "Village"),
		plainColumn(AGE, "age", "Age", {
			visibleInList: false,
			sort: columnSort("desc", 0, undefined, "Age"),
		}),
	];
	const config: CaseListConfig = {
		columns,
		searchInputs: [],
		listColumnOrder: columns.map((column) => column.uuid),
		detailColumnOrder: columns.map((column) => column.uuid),
	};
	const doc = buildDoc({
		appId: APP_ID,
		appName: "Sort",
		modules: [
			{
				name: "Members",
				caseType: CASE_TYPE,
				caseListMenuItem: {},
				caseListConfig: config,
			},
		],
		caseTypes: [
			{
				name: CASE_TYPE,
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "village", label: proseText("Village") },
					{ name: "age", label: proseText("Age"), data_type: "int" },
				],
			},
		],
	});
	return { doc, config };
}

/** Name, village, age. */
const MEMBERS: Record<string, readonly [string, string, string | undefined]> = {
	"m-1": ["Bea", "Hilltop", "30"],
	"m-2": ["Ana", "Riverside", "9"],
	"m-3": ["Cy", "Hilltop", undefined],
	"m-4": ["Dee", "Riverside", "30"],
	"m-5": ["Eli", "", "41"],
};

async function seededStore(
	doc: BlueprintDoc,
	members: Record<
		string,
		readonly [string, string, string | undefined]
	> = MEMBERS,
): Promise<PostgresCaseStore> {
	const store = new PostgresCaseStore({
		projectId: PROJECT_ID,
		actorUserId: "owner-a",
		ownerId: "owner-a",
		db: dbHandle.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	await store.applySchemaChange({
		appId: APP_ID,
		caseType: CASE_TYPE,
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
	for (const [caseId, [name, village, age]] of Object.entries(members))
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: caseId,
				case_type: CASE_TYPE,
				case_name: name,
				status: "open",
				properties: {
					...(village !== "" && { village }),
					...(age !== undefined && { age: Number(age) }),
				},
			},
		});
	return store;
}

async function listed(
	store: PostgresCaseStore,
	doc: BlueprintDoc,
	config: CaseListConfig,
	choice: CaseListSortChoice,
	page?: { offset: number; limit: number },
): Promise<string[]> {
	return (await listedRows(store, doc, config, choice, page)).map(
		(row) => row.case_id,
	);
}

async function listedRows(
	store: PostgresCaseStore,
	doc: BlueprintDoc,
	config: CaseListConfig,
	choice: CaseListSortChoice,
	page?: { offset: number; limit: number },
): Promise<readonly CaseRowWithCalculated[]> {
	const mod = Object.values(doc.modules)[0];
	if (mod?.caseType === undefined) throw new Error("Expected the module.");
	const result = await readCases(store, {
		reading: CASEDB_READING,
		tileGrouping: "flat",
		appId: APP_ID,
		caseType: CASE_TYPE,
		caseTypeSchemas: buildCaseTypeMap(doc),
		caseListConfig: config,
		order: previewCaseStoreOrder(
			{ ...mod, caseType: mod.caseType },
			doc,
			config,
			"eng",
			choice,
		),
		...(page !== undefined && { page }),
	});
	if (result.kind !== "rows")
		throw new Error(`Expected rows, got ${result.kind}.`);
	return result.rows;
}

function picks(
	doc: BlueprintDoc,
	config: CaseListConfig,
	platform: "android" | "web-apps",
	columns: readonly string[],
): CaseListSortChoice {
	const mod = Object.values(doc.modules)[0];
	if (mod === undefined) throw new Error("Expected the module.");
	const plan = previewCaseListOrderPlan(mod, doc, config);
	return columns.reduce(
		(choice, column) =>
			pickCaseListSort(
				choice,
				column,
				plan,
				config.columns,
				previewPlatformRules(platform).sortMenu,
			),
		LIST_ORDER,
	);
}

describe("a pick in the list's Sort by orders the rows in the case store", () => {
	it("orders and pages independent saved value and choice label columns", async () => {
		const doc = hydratePersistedBlueprint(choiceValueColumns().doc);
		const { caseListConfig: config } = doc.modules[doc.moduleOrder[0]];
		if (!config) throw new Error("The worker needs a case list.");
		const store = await seededStore(doc, {
			"cv-ana": ["Ana", "a", undefined],
			"cv-bea": ["Bea", "z", undefined],
			"cv-cy": ["Cy", "past", undefined],
		});
		expect(await listed(store, doc, config, LIST_ORDER)).toEqual([
			"cv-ana",
			"cv-cy",
			"cv-bea",
		]);
		const label = {
			picks: [{ column: config.columns[1].uuid, reversed: false }],
			thenListOrder: false,
		};
		expect(
			await listed(store, doc, config, label, { offset: 0, limit: 1 }),
		).toEqual(["cv-bea"]);
	});

	it("keeps the list's own order with no pick: age descending, blanks last, then name", async () => {
		const { doc, config } = listDoc();
		const store = await seededStore(doc);
		expect(await listed(store, doc, config, LIST_ORDER)).toEqual([
			"m-5",
			"m-1",
			"m-4",
			"m-2",
			"m-3",
		]);
	});

	it("orders by an unsorted shown field alone on Web Apps, blanks first, ties by case id", async () => {
		const { doc, config } = listDoc();
		const store = await seededStore(doc);
		// Web Apps lists only sort fields, but the store orders whatever the
		// choice names; village has no `<sort>`, so it is ascending text with
		// blanks first.
		const choice: CaseListSortChoice = {
			picks: [{ column: VILLAGE, reversed: false }],
			thenListOrder: false,
		};
		expect(await listed(store, doc, config, choice)).toEqual([
			"m-5",
			"m-1",
			"m-3",
			"m-2",
			"m-4",
		]);
	});

	it("breaks a pick's ties on Android by the order the list held before it", async () => {
		const { doc, config } = listDoc();
		const store = await seededStore(doc);
		// Village, ties by the list's own order: Hilltop holds m-1 (30) before
		// m-3 (no age); Riverside m-4 (30) before m-2 (9).
		expect(
			await listed(
				store,
				doc,
				config,
				picks(doc, config, "android", [VILLAGE]),
			),
		).toEqual(["m-5", "m-1", "m-3", "m-4", "m-2"]);
		// Then name: the earlier village pick no longer decides anything.
		expect(
			await listed(
				store,
				doc,
				config,
				picks(doc, config, "android", [VILLAGE, NAME]),
			),
		).toEqual(["m-2", "m-1", "m-3", "m-4", "m-5"]);
	});

	it("turns a hidden field around when picked again, keeping its blanks last", async () => {
		const { doc, config } = listDoc();
		const store = await seededStore(doc);
		const once = picks(doc, config, "web-apps", [AGE]);
		expect(once.picks).toEqual([{ column: AGE, reversed: false }]);
		expect(await listed(store, doc, config, once)).toEqual([
			"m-5",
			"m-1",
			"m-4",
			"m-2",
			"m-3",
		]);
		const twice = picks(doc, config, "web-apps", [AGE, AGE]);
		expect(twice.picks).toEqual([{ column: AGE, reversed: true }]);
		// Ascending now, an integer comparison, and the blank stays last
		// whatever the direction (commcare-core `EntitySorter.getCmp`).
		expect(await listed(store, doc, config, twice)).toEqual([
			"m-2",
			"m-1",
			"m-4",
			"m-5",
			"m-3",
		]);
	});

	it("orders every page by the pick", async () => {
		const { doc, config } = listDoc();
		const store = await seededStore(doc);
		const choice = picks(doc, config, "web-apps", [NAME, NAME]);
		const first = await listed(store, doc, config, choice, {
			offset: 0,
			limit: 2,
		});
		const second = await listed(store, doc, config, choice, {
			offset: 2,
			limit: 2,
		});
		const third = await listed(store, doc, config, choice, {
			offset: 4,
			limit: 2,
		});
		expect([...first, ...second, ...third]).toEqual([
			"m-5",
			"m-4",
			"m-3",
			"m-1",
			"m-2",
		]);
	});

	it("orders nothing by a pick the list no longer holds", async () => {
		const { doc, config } = listDoc();
		const store = await seededStore(doc);
		const stale: CaseListSortChoice = {
			picks: [{ column: testUuid("sort-pick-gone"), reversed: true }],
			thenListOrder: false,
		};
		expect(await listed(store, doc, config, stale)).toEqual([
			"m-5",
			"m-1",
			"m-4",
			"m-2",
			"m-3",
		]);
	});
});

it("opens Details without running a sort dropped from a named tile", async () => {
	const placed = NAMED_TILE_SLOTS.map((slot) =>
		plainColumn(testUuid(`order-${slot}`), "case_name", slot),
	);
	const detail = calculatedColumn(
		testUuid("detail-name"),
		"Member",
		term(prop(CASE_TYPE, "case_name")),
		{ notOnList: true, visibleInList: false },
	);
	const kept = testUuid("first-calculation");
	const dropped = testUuid("second-calculation");
	const columns = [...placed, detail];
	const config: CaseListConfig = {
		columns,
		listColumnOrder: columns.map(({ uuid }) => uuid),
		detailColumnOrder: columns.map(({ uuid }) => uuid),
		searchInputs: [],
		tile: {
			namedSlots: Object.fromEntries(
				NAMED_TILE_SLOTS.map((slot, index) => [slot, placed[index].uuid]),
			) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>,
		},
		calculatedSorts: [
			{
				uuid: kept,
				direction: "asc",
				priority: 0,
				expression: term(literal("fixed")),
			},
			{
				uuid: dropped,
				direction: "asc",
				priority: 1,
				expression: {
					kind: "call",
					fn: "sleep",
					args: [term(literal(-1)), term(prop(CASE_TYPE, "case_name"))],
				},
			},
		],
	};
	const doc = buildDoc({
		appId: APP_ID,
		caseTypes: [{ name: CASE_TYPE, properties: [] }],
		modules: [
			{
				name: "Members",
				caseType: CASE_TYPE,
				caseListMenuItem: {},
				caseListConfig: config,
			},
		],
	});
	const store = await seededStore(doc, { one: ["Bea", "", undefined] });
	const [listedCase] = await listedRows(store, doc, config, LIST_ORDER);
	expect(listedCase.calculated[kept]).toBe("fixed");
	expect(listedCase.calculated).not.toHaveProperty(dropped);
	const opened = await readCaseData(store, {
		reading: CASEDB_READING,
		appId: APP_ID,
		caseType: CASE_TYPE,
		caseTypeSchemas: buildCaseTypeMap(doc),
		caseListConfig: config,
		caseId: listedCase.case_id,
		ancestorDepth: 0,
	});
	if (opened.kind !== "row") throw new Error(opened.kind);
	expect(opened.row.calculated).toEqual({ [detail.uuid]: "Bea" });
});

it("uses the displayed date when a named tile slot lost its native sort node", async () => {
	const first = dateColumn(
		testUuid("tile-visit-first"),
		"visited",
		"Visit date",
		"%d/%m/%y",
	);
	const second = dateColumn(
		testUuid("tile-visit-second"),
		"visited",
		"Visit day text",
		"%d/%m/%y",
	);
	const extra = dateColumn(
		testUuid("tile-visit-extra"),
		"next_visit",
		"Next visit",
		"%d/%m/%y",
	);
	const placed = NAMED_TILE_SLOTS.map((slot) =>
		slot === "topLeftText"
			? first
			: slot === "topRightText"
				? second
				: plainColumn(testUuid(`tile-visit-${slot}`), "case_name", slot),
	);
	const config = {
		searchInputs: [],
		columns: [...placed, extra],
		listColumnOrder: [...placed, extra].map(({ uuid }) => uuid),
		detailColumnOrder: [...placed, extra].map(({ uuid }) => uuid),
		tile: {
			namedSlots: Object.fromEntries(
				NAMED_TILE_SLOTS.map((slot, index) => [slot, placed[index].uuid]),
			) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>,
		},
	} satisfies CaseListConfig;
	const doc = buildDoc({
		appId: APP_ID,
		appName: "Visit dates",
		modules: [
			{
				name: "Members",
				caseType: CASE_TYPE,
				caseListMenuItem: {},
				caseListConfig: config,
			},
		],
		caseTypes: [
			{
				name: CASE_TYPE,
				properties: ["visited", "next_visit"].map((name) => ({
					name,
					data_type: "date",
					label: proseText(name),
				})),
			},
		],
	});
	const store = await seededStore(doc, {});
	for (const [case_id, visited, next_visit] of [
		["jan", "2026-01-31", "2026-02-03"],
		["feb", "2026-02-01", "2026-02-02"],
	]) {
		await store.insert({
			appId: APP_ID,
			row: {
				case_id,
				case_type: CASE_TYPE,
				case_name: case_id,
				properties: { visited, next_visit },
			},
		});
	}
	const module = doc.modules[doc.moduleOrder[0]];
	const plan = previewWorkerCaseListOrderPlan(module, doc, config);
	const pick = (column: string): CaseListSortChoice => ({
		picks: [{ column, reversed: false }],
		thenListOrder: false,
	});
	expect(plan.workerSortFields).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: `tile:topLeftText:${first.uuid}`,
				hasSort: true,
			}),
			expect.objectContaining({
				id: `tile:topRightText:${second.uuid}`,
				hasSort: false,
			}),
			expect.objectContaining({
				id: extra.uuid,
				hasSort: true,
				hasHeading: true,
				rank: undefined,
			}),
		]),
	);
	expect(
		await listed(store, doc, config, pick(`tile:topLeftText:${first.uuid}`)),
	).toEqual(["jan", "feb"]);
	const textPick = pick(`tile:topRightText:${second.uuid}`);
	const textRows = await listedRows(store, doc, config, textPick);
	expect(textRows.map(({ case_id }) => case_id)).toEqual(["feb", "jan"]);
	const display: ColumnDisplayContext = {
		calculatedTemporalTypes: new Map(),
		caseProperties: doc.caseTypes?.[0].properties ?? [],
		today: new Date("2026-05-06T12:00:00Z"),
		projectProse: (template) => projectProseTemplate(template, doc).text,
	};
	expect(
		textRows.map((row) => caseListOrderTerms(row, display, plan, textPick)),
	).toEqual([
		[{ text: "01/02/26", comparator: "text" }],
		[{ text: "31/01/26", comparator: "text" }],
	]);
	const rules = previewPlatformRules("android").sortMenu;
	const extraChoice = caseListSortOptions({
		plan,
		columns: config.columns,
		rules,
		tiled: true,
		choice: LIST_ORDER,
	}).find(({ name }) => name === "Next visit");
	expect(extraChoice?.id).toBe(extra.uuid);
	if (!extraChoice?.id) throw new Error("Expected Next visit in Sort by.");
	const chosen = pickCaseListSort(
		LIST_ORDER,
		extraChoice.id,
		plan,
		config.columns,
		rules,
	);
	expect(await listed(store, doc, config, chosen)).toEqual(["feb", "jan"]);
});

it("normalizes Search sort values only when the platform loads asynchronous entities", async () => {
	const sort = testUuid("independent-name-order");
	const name = plainColumn(NAME, "case_name", "Name");
	const code = calculatedColumn(
		testUuid("code"),
		"Code",
		term(prop(CASE_TYPE, "case_id")),
	);
	const config = resolveCaseListConfig({
		columns: [name, code],
		optimizations: true,
		searchInputs: [],
		calculatedSorts: [
			{
				uuid: sort,
				expression: {
					kind: "call",
					fn: "sleep",
					args: [term(literal(0)), term(prop(CASE_TYPE, "case_name"))],
				},
				direction: "asc",
				comparator: "text",
				blanks: "last",
				priority: 0,
			},
		],
	});
	const doc = buildDoc({
		appId: APP_ID,
		caseTypes: [{ name: CASE_TYPE, properties: [] }],
		modules: [
			{
				name: "Members",
				caseType: CASE_TYPE,
				caseListMenuItem: {},
				caseSearchConfig: {},
				caseListConfig: config,
			},
		],
	});
	const store = await seededStore(doc, {
		a: ["Émile", "", undefined],
		b: ["Emile", "", undefined],
		c: ["Zora", "", undefined],
		d: ["\u0301", "", undefined],
		e: ["\u1ab0", "", undefined],
	});
	const read = async (
		platform: "web-apps" | "android",
		loadBehavior?: ColumnLoadBehavior,
		choice = LIST_ORDER,
	) => {
		const list = { ...config, columns: [name, { ...code, loadBehavior }] };
		const order = previewCaseStoreOrder(
			{ ...doc.modules[doc.moduleOrder[0]], caseType: CASE_TYPE },
			doc,
			list,
			"eng",
			choice,
			"search",
			platform,
		);
		const result = await readCases(store, {
			reading: SEARCH_READING,
			tileGrouping: previewPlatformRules(platform).tileGrouping,
			appId: APP_ID,
			caseType: CASE_TYPE,
			caseTypeSchemas: buildCaseTypeMap(doc),
			caseListConfig: list,
			order,
			searchPopulation: {
				heldBy: { ownerIds: ["owner-a"] },
				request: { maximum: 500 },
			},
			page: { offset: 0, limit: 10 },
		});
		if (result.kind !== "rows") throw new Error(result.kind);
		return {
			ids: result.rows.map((row) => row.case_id),
			rows: result.rows,
			plan: order.plan,
			list,
		};
	};
	const raw = ["b", "c", "a", "d", "e"];
	// U+0301 becomes blank and goes last. The mark outside the block stays.
	const folded = ["a", "b", "c", "e", "d"];
	for (const platform of ["web-apps", "android"] as const) {
		expect((await read(platform)).ids).toEqual(raw);
		const deferred = await read(platform, "defer");
		expect(deferred.ids).toEqual(folded);
		expect(deferred.rows[0].calculated[sort]).toBe("Émile");
	}
	// Name has no sort of its own, so a pick reads the raw template.
	const picked = await read("android", "defer", {
		picks: [{ column: NAME, reversed: false }],
		thenListOrder: true,
	});
	expect(picked.ids).toEqual(raw);
	expect((await read("web-apps", "cache")).ids).toEqual(raw);
	expect((await read("android", "cache")).ids).toEqual(folded);
	// Name is uncached. Its raw template matches Emile exactly and Émile
	// fuzzily. Formplayer retains that score order within the folded tie.
	const { rows, list, plan, ids } = await read("web-apps", "cache-and-defer");
	expect(ids).toEqual(folded);
	const matches = rowsMatchingFilterText(
		list.columns,
		rows,
		"emile",
		{
			reading: "results",
			calculatedTemporalTypes: new Map(),
			caseProperties: [],
			today: new Date("2026-05-06T12:00:00Z"),
			projectProse: (template) => projectProseTemplate(template, doc).text,
		},
		plan,
		{
			optimizations: true,
			fuzzy: true,
			rules: previewPlatformRules("web-apps").listFilter,
			edited: true,
			imageReference: () => undefined,
			sortChoice: LIST_ORDER,
		},
	);
	expect(matches.map(({ case_id }) => case_id)).toEqual(["b", "a"]);
});

describe("a pick and the filter's closeness on Web Apps with fuzzy search", () => {
	// Formplayer filters the list, closest matches first, then sorts the
	// matches again with a stable sort by the order it shows
	// (`EntityScreenHelper.initEntities`: `filterEntities`, `sortEntities`):
	// by the pick alone where there is one. So the matches the pick ties keep
	// their closeness, whatever the list's own rules say of them.
	const NEAR: Record<string, readonly [string, string, string | undefined]> = {
		// The pick (village) ties the two; the list's own order (age
		// descending) holds them apart. Case ids put the farther first.
		"t-1": ["Anay", "Hilltop", "40"],
		"t-2": ["Anaya", "Hilltop", "20"],
	};
	const DISPLAY: ColumnDisplayContext = {
		calculatedTemporalTypes: new Map(),
		caseProperties: [],
		today: new Date("2026-05-06T12:00:00Z"),
		projectProse: (template) =>
			projectProseTemplate(template, { fields: {}, forms: {}, fieldOrder: {} })
				.text,
	};

	async function shown(choice: CaseListSortChoice): Promise<string[]> {
		const { doc, config } = listDoc();
		const store = await seededStore(doc, NEAR);
		const mod = Object.values(doc.modules)[0];
		if (mod === undefined) throw new Error("Expected the module.");
		const rows = await listedRows(store, doc, config, choice);
		return rowsMatchingFilterText(
			config.columns.filter((column) => column.visibleInList !== false),
			rows,
			"anaya",
			DISPLAY,
			previewCaseListOrderPlan(mod, doc, config),
			{
				fuzzy: true,
				rules: previewPlatformRules("web-apps").listFilter,
				edited: true,
				imageReference: () => undefined,
				sortChoice: choice,
			},
		).map((row) => row.case_id);
	}

	it("keeps the list's order where its rules hold the matches apart", async () => {
		expect(await shown(LIST_ORDER)).toEqual(["t-1", "t-2"]);
	});

	it("puts the closer match first where the pick ties them", async () => {
		const choice: CaseListSortChoice = {
			picks: [{ column: VILLAGE, reversed: false }],
			thenListOrder: false,
		};
		expect(await shown(choice)).toEqual(["t-2", "t-1"]);
	});
});
