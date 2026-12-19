// A pick in the list's Sort by orders the rows in the case store, through the
// same read the running list makes (`readCases` over `previewCaseStoreOrder`),
// so every page follows it. Android breaks the pick's ties by the order the
// list held before it; Web Apps sorts by the pick alone, and Preview breaks
// its ties by case id.

import { Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	readFilteredPage,
	rowsMatchingFilterText,
} from "@/components/preview/shared/listFilter";
import { buildDoc, resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap } from "@/lib/case-store";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import type { Database } from "@/lib/case-store/sql/database";
import {
	LIST_REPLAY_LIMIT,
	SLEEP_NEGATIVE,
} from "@/lib/case-store/sql/sleepWait";
import { mixedClock } from "@/lib/commcare/__tests__/instantDraws";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import {
	type BlueprintDoc,
	type CalculatedSort,
	type CaseListConfig,
	type ColumnLoadBehavior,
	type ColumnSort,
	calculatedColumn,
	columnSort,
	dateColumn,
	NAMED_TILE_SLOTS,
	plainColumn,
	proseText,
	tileCell,
} from "@/lib/domain";
import {
	and,
	between,
	coalesce,
	concat,
	dateCoerce,
	dateLiteral,
	datetimeCoerce,
	datetimeLiteral,
	eq,
	ifExpr,
	literal,
	lt,
	now,
	or,
	prop,
	switchCase,
	switchExpr,
	term,
} from "@/lib/domain/expression/builders";
import { slotContext } from "@/lib/domain/expression/context";
import {
	CASEDB_READING,
	SEARCH_READING,
	type SearchResultStorage,
} from "@/lib/domain/expression/temporalType";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import { projectProseTemplate } from "@/lib/domain/prose";
import { choiceValueColumns } from "@/proof/targeted/documents/choiceValueColumns";
import {
	type CaseListSortChoice,
	caseListSortOptions,
	LIST_ORDER,
	pickCaseListSort,
} from "../../caseListSortMenu";
import { groupedPageRows, tileGroupCards } from "../../caseTileGrouping";
import type { ColumnDisplayContext } from "../../columnDisplay";
import { previewPlatformRules } from "../../platform";
import { dataRefusalCopy } from "../../runtimeMessages";
import { readCaseData, readCases } from "../caseDataBindingHelpers";
import type { CaseRowWithCalculated } from "../caseDataBindingTypes";
import {
	caseListFilterContext,
	caseListOrderTermsForChoice,
} from "../caseListFilterFields";
import {
	previewCaseListOrderPlan,
	previewCaseStoreOrder,
	previewWorkerCaseListOrderPlan,
} from "../caseListOrder";
import { previewDataRefusalSubject } from "../dataRefusal";
import { serverPreviewDataRefusalOf } from "../serverDataRefusal";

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
	members: typeof MEMBERS = MEMBERS,
	db = dbHandle.db as unknown as Kysely<Database>,
): Promise<PostgresCaseStore> {
	const store = new PostgresCaseStore({
		projectId: PROJECT_ID,
		actorUserId: "owner-a",
		ownerId: "owner-a",
		db,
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
	const terms = caseListOrderTermsForChoice(
		plan,
		caseListFilterContext(config.columns, display),
		textPick,
	);
	expect(textRows.map(terms)).toEqual([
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

async function memberSearch(
	names: Record<string, string>,
	calculation: CalculatedSort | CalculatedSort[],
	nameSort?: ColumnSort,
	{
		grouped,
		db,
		searchResultStorage,
		datetimes,
	}: {
		grouped?: boolean;
		db?: Kysely<Database>;
		searchResultStorage?: SearchResultStorage;
		datetimes?: readonly string[];
	} = {},
) {
	const name = plainColumn(NAME, "case_name", "Name", {
		sort: nameSort,
		...(grouped && { tile: tileCell(0, 0, 12, 1) }),
	});
	const code = calculatedColumn(
		testUuid("code"),
		"Code",
		term(prop(CASE_TYPE, "case_id")),
		grouped ? { tile: tileCell(0, 1, 12, 1) } : {},
	);
	const config = resolveCaseListConfig({
		columns: [name, code],
		optimizations: true,
		searchInputs: [],
		calculatedSorts: Array.isArray(calculation) ? calculation : [calculation],
		...(grouped && {
			tile: { grouping: { identifier: "parent", headerRows: 1 } },
		}),
	});
	const doc = buildDoc({
		appId: APP_ID,
		caseTypes: [
			{
				name: CASE_TYPE,
				properties: (datetimes ?? []).map((name) => ({
					name,
					label: proseText(name),
					data_type: "datetime" as const,
				})),
			},
		],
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
	const members: typeof MEMBERS = {};
	for (const [id, value] of Object.entries(names))
		members[id] = [value, "", undefined];
	const store = await seededStore(doc, members, db);
	const read = async (
		platform: "web-apps" | "android",
		loadBehavior?: ColumnLoadBehavior,
		choice = LIST_ORDER,
		page = { offset: 0, limit: 10 },
		drawLoad?: string,
		filterBeforeSort?: true,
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
			searchResultStorage,
			tileGrouping: previewPlatformRules(platform).tileGrouping,
			appId: APP_ID,
			caseType: CASE_TYPE,
			caseTypeSchemas: buildCaseTypeMap(doc),
			caseListConfig: list,
			order: { ...order, drawLoad },
			filterBeforeSort,
			searchPopulation: {
				heldBy: { ownerIds: ["owner-a"] },
				request: { maximum: 500 },
			},
			page,
		});
		if (result.kind !== "rows") throw new Error(result.kind);
		return {
			...result,
			ids: result.rows.map((row) => row.case_id),
			plan: order.plan,
			list,
		};
	};
	return { read, doc, config, store };
}

// On Web Apps a deferred list evaluates sort fields in EntitySorter.compare.
// A negative wait makes evaluating the calculation observable.
const negativeWait: CalculatedSort = {
	uuid: testUuid("independent-id-order"),
	expression: {
		kind: "call",
		fn: "sleep",
		args: [term(literal(-1)), term(prop(CASE_TYPE, "case_id"))],
	},
	direction: "desc",
	priority: 0,
};
const negativeWaitError = {
	code: "22P02",
	message: expect.stringContaining(SLEEP_NEGATIVE),
};

it("opens a deferred Web Apps Search with one hit without evaluating its only sort key", async () => {
	const { read } = await memberSearch({ one: "Ana" }, negativeWait);
	expect((await read("web-apps", "defer")).ids).toEqual(["one"]);
	for (const platform of ["web-apps", "android"] as const) {
		const failure = await read(platform).catch((error: unknown) => error);
		expect(failure).toMatchObject(negativeWaitError);
		const refusal = serverPreviewDataRefusalOf(failure);
		if (!refusal) throw new Error("Expected a refusal the case list can show.");
		const subject = previewDataRefusalSubject(refusal.reason, undefined);
		expect(dataRefusalCopy("eng", "list", subject)).toMatchObject({
			title: "A calculation stopped this case list",
			body: expect.stringContaining("negative wait"),
		});
		expect(dataRefusalCopy("spa", "list", subject)).toMatchObject({
			title: "Un cálculo detuvo esta lista de casos",
			body: expect.stringContaining("espera negativo"),
		});
	}
});

it("evaluates an eager wait beyond the page even when a Web Apps pick replaces Default order", async () => {
	const names = Object.fromEntries(
		Array.from({ length: 50 }, (_, i) => [`visit-${i}`, "Ana"]),
	);
	const { read, doc, config } = await memberSearch(
		{ ...names, last: "Zed" },
		{
			...negativeWait,
			priority: 1,
			expression: ifExpr(
				eq(prop(CASE_TYPE, "case_name"), literal("Zed")),
				negativeWait.expression,
				term(prop(CASE_TYPE, "case_id")),
			),
		},
		columnSort("asc", 0),
	);
	const byName = picks(doc, config, "web-apps", [NAME]);
	const page = { offset: 0, limit: 50 };
	// No independent rule breaks the ties after a pick. On a deferred
	// list no comparison reaches Zed, so the first page can still open.
	const first = await read("web-apps", "defer", byName, page);
	expect(first.ids).toEqual(Object.keys(names).sort());
	await expect(read("web-apps", undefined, byName, page)).rejects.toMatchObject(
		negativeWaitError,
	);
});

it.each(["android", "web-apps"] as const)(
	"%s Quick Filter matches the UTC opening day of an independent Search order",
	async (platform) => {
		const opened = term(prop(CASE_TYPE, "date_opened"));
		const rule: CalculatedSort = {
			uuid: testUuid("opening-day-order"),
			priority: 0,
			direction: "asc",
			expression: {
				kind: "call",
				fn: "sleep",
				args: [term(literal(0)), opened],
			},
		};
		const { read, store, doc, config } = await memberSearch({}, rule);
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: "one",
				case_type: CASE_TYPE,
				case_name: "Ana",
				status: "open",
				opened_on: new Date("2026-02-05T23:00:00-03:00"),
				properties: {},
			},
		});
		// Friday in UTC. The only field carrying the date is the order.
		// Web Apps skips a singleton's comparison and completes it for
		// filtering. Android projects the sort value itself. Without a
		// wait both platforms read a separate calculated projection.
		for (const expression of [rule.expression, opened]) {
			config.calculatedSorts = [{ ...rule, expression }];
			const { rows, list, plan } = await read(platform, "defer");
			const matches = (text: string) => {
				const page = readFilteredPage(
					list.columns,
					rows,
					text,
					searchDisplay(doc),
					plan,
					{
						optimizations: true,
						fuzzy: false,
						rules: previewPlatformRules(platform),
						edited: true,
						imageReference: () => undefined,
					},
				);
				expect(page.refusal).toBeUndefined();
				return page.rows.map(({ case_id }) => case_id);
			};
			expect(matches("2026-02-06")).toEqual(["one"]);
			expect(matches("2026-02-05")).toEqual([]);
			expect(matches("Fri")).toEqual([]);
			expect(rows[0].calculated[rule.uuid]).toBe("2026-02-06");
		}
	},
);

it.each(["and", "or"] as const)(
	"evaluates Search order %s left to right before folding a deciding comparison",
	async (kind) => {
		const name = term(prop(CASE_TYPE, "case_name"));
		const id = term(prop(CASE_TYPE, "case_id"));
		const waited = eq(
			{ kind: "call", fn: "sleep", args: [term(literal(-1)), name] },
			literal("Ana"),
		);
		const deciding =
			kind === "and" ? lt(literal(2), literal(1)) : lt(literal(1), literal(2));
		const join = (
			left: CalculatedSort["expression"],
			right: CalculatedSort["expression"],
		) => (kind === "and" ? and(left, right) : or(left, right));
		const order = (test: CalculatedSort["expression"]) => ({
			...negativeWait,
			expression: ifExpr(test, name, id),
		});
		const { read, config, store, doc } = await memberSearch(
			{ one: "Ana" },
			order(join(waited, deciding)),
		);
		for (const platform of ["android", "web-apps"] as const)
			await expect(read(platform)).rejects.toMatchObject(negativeWaitError);
		// For one hit Web Apps skips the comparison. Quick Filter still
		// needs its failure, whether completed later or on the whole page.
		for (const filterFirst of [undefined, true] as const) {
			const { rows } = await read(
				"web-apps",
				"defer",
				LIST_ORDER,
				{ offset: 0, limit: 10 },
				undefined,
				filterFirst,
			);
			expect(rows[0].invalidWaits).toEqual([negativeWait.uuid]);
			expect(rows[0].calculated[negativeWait.uuid]).toBeNull();
		}

		config.calculatedSorts = [order(join(deciding, waited))];
		for (const [platform, loading] of [
			["android", undefined],
			["web-apps", undefined],
			["web-apps", "defer"],
		] as const) {
			const { rows } = await read(platform, loading);
			expect(rows[0].invalidWaits ?? []).toEqual([]);
			expect(rows[0].calculated[negativeWait.uuid]).toBe(
				kind === "and" ? "one" : "Ana",
			);
		}

		// A blank comparison is false. Only OR reaches the next test.
		const missing = eq(prop(CASE_TYPE, "external_id"), literal("X"));
		config.calculatedSorts = [order(join(missing, waited))];
		const { rows } = await read("web-apps", "defer");
		expect(rows[0].invalidWaits ?? []).toEqual(
			kind === "and" ? [] : [negativeWait.uuid],
		);

		// The device's list filter can split out a constant conjunct to
		// keep it row-bound. Its position must survive that split.
		const filtered = (predicate: CalculatedSort["expression"]) =>
			store.query({
				appId: APP_ID,
				caseType: CASE_TYPE,
				caseTypeSchemas: buildCaseTypeMap(doc),
				reading: CASEDB_READING,
				predicate,
			});
		await expect(filtered(join(waited, deciding))).rejects.toMatchObject(
			negativeWaitError,
		);
		await expect(filtered(join(deciding, waited))).resolves.toHaveLength(
			kind === "and" ? 0 : 1,
		);
	},
);

it("keeps the wire order of Search range and selection tests containing waits", async () => {
	const wait = (value: string | number): CalculatedSort["expression"] => ({
		kind: "call",
		fn: "sleep",
		args: [term(literal(-1)), term(literal(value))],
	});
	const order = (test: CalculatedSort["expression"]) => ({
		...negativeWait,
		expression: ifExpr(test, term(literal("yes")), term(literal("no"))),
	});
	const { read, config } = await memberSearch(
		{ one: "Ana" },
		order(between(literal(2), { lower: wait(0), upper: literal(1) })),
	);
	await expect(read("android")).rejects.toMatchObject(negativeWaitError);
	for (const test of [
		between(literal(2), { lower: literal(3), upper: wait(4) }),
		{
			kind: "multi-select-contains",
			quantifier: "all",
			property: prop(CASE_TYPE, "case_name"),
			values: [literal("Ben"), wait("Ana")],
		},
	] satisfies CalculatedSort["expression"][]) {
		config.calculatedSorts = [order(test)];
		const { rows } = await read("web-apps", "defer");
		expect(rows[0].invalidWaits ?? []).toEqual([]);
		expect(rows[0].calculated[negativeWait.uuid]).toBe("no");
	}
});

it("evaluates every coalesce argument in a Search order but only the chosen if branch", async () => {
	// XPathFuncExpr evaluates both arguments before XpathCoalesceFunc picks
	// the nonblank ID. XPathIfFunc evaluates the selected branch alone.
	const id = term(prop(CASE_TYPE, "case_id"));
	const eager = coalesce(id, negativeWait.expression);
	const { read, config, store } = await memberSearch(
		{ a: "Ana" },
		{ ...negativeWait, expression: eager },
	);
	const singleton = await read("web-apps", "defer");
	expect(singleton.rows).toMatchObject([
		{
			case_id: "a",
			calculated: { [negativeWait.uuid]: null },
			invalidWaits: [negativeWait.uuid],
		},
	]);

	await store.insert({
		appId: APP_ID,
		row: {
			case_id: "b",
			case_type: CASE_TYPE,
			case_name: "Zora",
			status: "open",
			properties: {},
		},
	});
	const loaders = [
		["web-apps", undefined],
		["web-apps", "defer"],
		["android", undefined],
	] as const;
	for (const [platform, loading] of loaders)
		await expect(read(platform, loading)).rejects.toMatchObject(
			negativeWaitError,
		);

	config.calculatedSorts = [
		{ ...negativeWait, expression: ifExpr(eq(id, literal("")), eager, id) },
	];
	for (const [platform, loading] of loaders) {
		const { ids, rows } = await read(platform, loading);
		expect(ids).toEqual(["b", "a"]);
		for (const row of rows) {
			expect(row.calculated[negativeWait.uuid]).toBe(row.case_id);
			expect(row.invalidWaits ?? []).toEqual([]);
		}
	}
});

function randomWait(threshold: 0 | 0.5 | 1) {
	// The same calculation always succeeds at zero and fails on its
	// first wait at one, regardless of the random sequence.
	return {
		kind: "call" as const,
		fn: "sleep" as const,
		args: [
			ifExpr(
				lt({ kind: "call", fn: "random", args: [] }, literal(threshold)),
				term(literal(-1)),
				term(literal(0)),
			),
			term(prop(CASE_TYPE, "case_id")),
		],
	};
}

function nestedOrder(
	value: CalculatedSort["expression"],
	depth = 7,
): CalculatedSort {
	let expression = value;
	for (let level = 0; level < depth; level++)
		expression = coalesce(term(literal("")), expression);
	return { ...negativeWait, expression };
}

function replayOrder(threshold: 0 | 1) {
	return nestedOrder(randomWait(threshold));
}

it("charges only the reached arm of a stable choice inside repeated fallbacks", async () => {
	const id = term(prop(CASE_TYPE, "case_id"));
	const name = term(prop(CASE_TYPE, "case_name"));
	const visited = eq(name, literal("Visited"));
	const wait = randomWait(0.5);
	const rule = nestedOrder(ifExpr(visited, wait, id));
	const { read, config } = await memberSearch({ a: "Ana", b: "Ben" }, rule);
	for (const [platform, loading] of [
		["android", undefined],
		["web-apps", "defer"],
	] as const) {
		const { ids, rows } = await read(platform, loading);
		expect(ids).toEqual(["b", "a"]);
		for (const row of rows) {
			expect(row.calculated[rule.uuid]).toBe(row.case_id);
			expect(row.replayLimits ?? []).toEqual([]);
			expect(row.invalidWaits ?? []).toEqual([]);
		}
	}

	// The first test can decide a compound condition before the draw.
	// The returned value can also be stable because the duration uses
	// a different arm for these cases.
	const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
	for (const expression of [
		ifExpr(and(visited, draw), wait, id),
		ifExpr(or(eq(name, name), draw), id, wait),
		{ ...wait, args: [ifExpr(visited, wait.args[0], term(literal(0))), id] },
	]) {
		config.calculatedSorts = [nestedOrder(expression)];
		expect((await read("android")).ids).toEqual(["b", "a"]);
	}

	// With two hits only the first takes the guarded wait. Six actual
	// doublings are allowed. The seventh stops before another draw.
	const guarded = (threshold: 0 | 1) =>
		switchExpr(
			name,
			[switchCase(literal("Ben"), id)],
			ifExpr(visited, id, randomWait(threshold)),
		);
	config.calculatedSorts = [nestedOrder(guarded(0), 6)];
	expect((await read("android")).ids).toEqual(["b", "a"]);
	config.calculatedSorts = [nestedOrder(guarded(0))];
	const { rows } = await read(
		"web-apps",
		"defer",
		LIST_ORDER,
		{ offset: 0, limit: 10 },
		undefined,
		true,
	);
	const a = rows.find((row) => row.case_id === "a");
	const b = rows.find((row) => row.case_id === "b");
	expect(a?.replayLimits).toEqual([rule.uuid]);
	expect(b?.replayLimits ?? []).toEqual([]);
	expect(b?.calculated[rule.uuid]).toBe("b");
	await expect(read("android")).rejects.toMatchObject({
		code: "22P02",
		message: expect.stringContaining(LIST_REPLAY_LIMIT),
	});
	config.calculatedSorts = [nestedOrder(guarded(1))];
	await expect(read("web-apps", "defer")).rejects.toMatchObject(
		negativeWaitError,
	);
});

it.each(["literal", "current", "property"] as const)(
	"defers a clock replay limit without a wait until two names tie (%s)",
	async (source) => {
		const clock =
			source === "current"
				? now()
				: source === "property"
					? term(prop(CASE_TYPE, "last_modified"))
					: term(datetimeLiteral("2026-01-15T08:00:00Z"));
		const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
		let expression: CalculatedSort["expression"] =
			source === "literal" ? mixedClock(0.5) : ifExpr(draw, clock, clock);
		for (let level = 0; level < 7; level++)
			expression = coalesce(expression, clock);
		if (source !== "literal")
			expression = ifExpr(
				eq(expression, clock),
				term(literal("a")),
				term(literal("b")),
			);
		const rule = { ...negativeWait, priority: 1, expression };
		const { read, store } = await memberSearch(
			{ a: "Ana", b: "Ben" },
			rule,
			columnSort("asc", 0),
		);
		const page = () =>
			read("web-apps", "defer", LIST_ORDER, { offset: 0, limit: 1 });
		const { ids, rows } = await page();
		expect(ids).toEqual(["a"]);
		expect(rows[0].calculated[rule.uuid]).toBeNull();
		expect(rows[0].replayLimits).toEqual([rule.uuid]);
		expect(rows[0].invalidWaits ?? []).toEqual([]);
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: "c",
				case_type: CASE_TYPE,
				case_name: "Ben",
				status: "open",
				properties: {},
			},
		});
		await expect(page()).rejects.toMatchObject({
			code: "22P02",
			message: expect.stringContaining(LIST_REPLAY_LIMIT),
		});
	},
);

function independentSortErrors(doc: BlueprintDoc, rule: CalculatedSort) {
	const context = slotContext(doc, {
		entity: "module",
		uuid: doc.moduleOrder[0],
		slot: "case_list_sort_expression",
		member: { sortUuid: rule.uuid },
	});
	if (!context) throw new Error("Missing independent sort");
	return checkExpression(rule.expression, context).errors;
}

function nestedFallback(
	source: CalculatedSort["expression"],
	fallback: CalculatedSort["expression"],
	depth = 7,
) {
	let value = source;
	for (let level = 0; level < depth; level++) value = coalesce(value, fallback);
	return value;
}

it.each([
	["xml", "last_modified", true],
	["indexed", "last_modified", false],
	["xml", "date_opened", false],
] as const)(
	"replays a drawn Search timestamp only where the comparison reads one (%s, %s)",
	async (storage, property, replays) => {
		const clock = term(prop(CASE_TYPE, property));
		const name = term(prop(CASE_TYPE, "case_name"));
		const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
		const choice = ifExpr(
			eq(name, literal("Ana")),
			ifExpr(draw, clock, clock),
			clock,
		);
		// Keep the fresh operand on the right. The existing tie test puts it on the left.
		const comparison = eq(clock, nestedFallback(choice, clock));
		const rule = {
			...negativeWait,
			priority: 1,
			expression: ifExpr(
				comparison,
				term(literal("same")),
				term(literal("other")),
			),
		};
		const { read, doc } = await datedSearch(rule, storage);
		expect(independentSortErrors(doc, rule)).toEqual([]);
		const { rows } = await read(
			"web-apps",
			"defer",
			LIST_ORDER,
			{ offset: 0, limit: 10 },
			undefined,
			true,
		);
		expect(rows[0].calculated[rule.uuid]).toBe(replays ? null : "same");
		expect(rows[0].replayLimits ?? []).toEqual(replays ? [rule.uuid] : []);
		expect(rows[1].calculated[rule.uuid]).toBe("same");
		expect(rows[1].replayLimits ?? []).toEqual([]);
		if (replays)
			await expect(read("web-apps")).rejects.toMatchObject({
				code: "22P02",
				message: expect.stringContaining(LIST_REPLAY_LIMIT),
			});
	},
);

it("keeps Search clock visits through an explicit timestamp conversion", async () => {
	const modified = term(prop(CASE_TYPE, "last_modified"));
	const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
	const value = nestedFallback(ifExpr(draw, modified, modified), modified);
	const comparison = eq(modified, datetimeCoerce(value));
	const rule = {
		...negativeWait,
		priority: 1,
		expression: ifExpr(
			comparison,
			term(literal("same")),
			term(literal("other")),
		),
	};
	const { read, doc } = await datedSearch(rule);
	expect(independentSortErrors(doc, rule)).toEqual([]);
	await expect(read("web-apps")).rejects.toMatchObject({
		code: "22P02",
		message: expect.stringContaining(LIST_REPLAY_LIMIT),
	});
});

it("keeps Search clock visits out of comparisons with a calendar-only operand", async () => {
	const opened = term(prop(CASE_TYPE, "date_opened"));
	const modified = term(prop(CASE_TYPE, "last_modified"));
	const hidden = eq(prop(CASE_TYPE, "case_name"), literal("Hidden"));
	const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
	const day = ifExpr(draw, opened, opened);
	const rule = { ...negativeWait, priority: 1 };
	const { read, doc, config } = await datedSearch(rule);
	for (const [left, right, expected] of [
		[
			opened,
			nestedFallback(ifExpr(draw, modified, modified), modified),
			"other",
		],
		[opened, ifExpr(hidden, modified, nestedFallback(day, opened)), "same"],
		[modified, nestedFallback(ifExpr(hidden, modified, day), opened), "other"],
	] as const) {
		const comparison = eq(left, right);
		const order = {
			...rule,
			expression: ifExpr(
				comparison,
				term(literal("same")),
				term(literal("other")),
			),
		};
		expect(independentSortErrors(doc, order)).toEqual([]);
		config.calculatedSorts = [order];
		const { rows } = await read("web-apps");
		expect(rows.map((row) => row.calculated[rule.uuid])).toEqual([
			expected,
			expected,
		]);
	}
});

it("does not charge an unselected case date to a draw of ordinary text", async () => {
	const name = term(prop(CASE_TYPE, "case_name"));
	const clock = term(prop(CASE_TYPE, "last_modified"));
	const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
	const chosenDay = ifExpr(draw, clock, clock);
	const chosenName = ifExpr(draw, name, name);
	const hidden = eq(name, literal("Hidden"));
	const rule = { ...negativeWait, priority: 1 };
	const { read, config, doc } = await datedSearch(rule);
	// Both arms draw, but the day comparison belongs only to a case
	// the list never contains. A nested fallback must not leak it either.
	const nested = coalesce(chosenDay, clock);
	for (const day of [chosenDay, nested]) {
		const text = ifExpr(hidden, ifExpr(eq(day, clock), name, name), chosenName);
		const order = { ...rule, expression: nestedFallback(text, name) };
		expect(independentSortErrors(doc, order)).toEqual([]);
		config.calculatedSorts = [order];
		const result = await read("web-apps");
		expect(result.rows.map((row) => row.calculated[rule.uuid])).toEqual([
			"Ana",
			"Ben",
		]);
	}
});

async function datedSearch(
	rule: CalculatedSort,
	searchResultStorage: SearchResultStorage = "xml",
) {
	const search = await memberSearch({}, rule, columnSort("asc", 0), {
		searchResultStorage,
		datetimes: ["scheduled"],
	});
	for (const [case_id, case_name] of [
		["a", "Ana"],
		["b", "Ben"],
	]) {
		await search.store.insert({
			appId: APP_ID,
			row: {
				case_id,
				case_type: CASE_TYPE,
				case_name,
				status: "open",
				opened_on: new Date("2026-02-05T23:00:00-03:00"),
				modified_on: new Date("2026-09-30T06:57:00.123Z"),
				properties: { scheduled: "2026-10-01T08:00:00.000Z" },
			},
		});
	}
	return search;
}

it("keeps a direct sort value out of the comparison replay budget", async () => {
	const name = term(prop(CASE_TYPE, "case_name"));
	const clock = term(prop(CASE_TYPE, "last_modified"));
	const scheduled = term(prop(CASE_TYPE, "scheduled"));
	const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
	// An ordinary sort can show either stored value. It has no clock
	// comparison, date conversion or wait that would require a replay.
	const optional = ifExpr(draw, term(literal(null)), scheduled);
	const value = ifExpr(eq(name, literal("Ana")), optional, term(literal(null)));
	const rule = {
		...negativeWait,
		priority: 1,
		expression: nestedFallback(value, clock),
	};
	const { read, doc } = await datedSearch(rule);
	expect(independentSortErrors(doc, rule)).toEqual([]);
	const { rows } = await read("web-apps");
	expect(rows[0].calculated[rule.uuid]).toMatch(
		/^(2026-09-30T06:57:00|2026-10-01T08:00:00)/,
	);
	expect(rows[1].calculated[rule.uuid]).toBe("2026-09-30T06:57:00.123000Z");
});

it.each(["first", "middle"] as const)(
	"keeps an eager-only date fallback behind a populated %s field out of the replay limit",
	async (position) => {
		const clock = term(prop(CASE_TYPE, "last_modified"));
		const scheduled = term(prop(CASE_TYPE, "scheduled"));
		const draw = lt({ kind: "call", fn: "random", args: [] }, literal(0.5));
		const optional = ifExpr(draw, term(literal(null)), scheduled);
		// The first calculation cannot reach the optional result. In the
		// second, the schedule always wins before the modification time.
		const expression =
			position === "first"
				? nestedFallback(coalesce(clock, optional), clock)
				: nestedFallback(coalesce(optional, scheduled, clock), scheduled, 6);
		const rule = { ...negativeWait, priority: 1, expression };
		const { read, doc } = await datedSearch(rule);
		expect(independentSortErrors(doc, rule)).toEqual([]);
		const { rows } = await read("web-apps");
		expect(rows.map((row) => row.case_id)).toEqual(["a", "b"]);
		for (const row of rows) {
			expect(row.calculated[rule.uuid]).toMatch(
				position === "first" ? /^2026-09-30T06:57:00/ : /^2026-10-01T08:00:00/,
			);
			expect(row.replayLimits ?? []).toEqual([]);
		}
	},
);

it("a deferred wait stays ahead of a later calendar selector", async () => {
	const name = prop(CASE_TYPE, "case_name");
	const early = term(datetimeLiteral("2026-01-15T05:00:00Z"));
	const wait: CalculatedSort["expression"] = {
		kind: "call",
		fn: "sleep",
		args: [term(literal(-1)), early],
	};
	const first = ifExpr(eq(name, literal("Draw")), mixedClock(0.5), wait);
	const later = ifExpr(
		eq(dateCoerce(term(name)), dateLiteral("2026-01-15")),
		mixedClock(0.5),
		early,
	);
	const rule = {
		...negativeWait,
		priority: 1,
		expression: coalesce(first, later),
	};
	const { read, store } = await memberSearch(
		{ a: "Ana", b: "Ben" },
		rule,
		columnSort("asc", 0),
	);
	const page = () =>
		read("web-apps", "defer", LIST_ORDER, { offset: 0, limit: 1 });
	const { rows } = await page();
	expect(rows[0].invalidWaits).toEqual([rule.uuid]);
	expect(rows[0].replayLimits ?? []).toEqual([]);
	await store.insert({
		appId: APP_ID,
		row: {
			case_id: "c",
			case_type: CASE_TYPE,
			case_name: "Ben",
			status: "open",
			properties: {},
		},
	});
	await expect(page()).rejects.toMatchObject(negativeWaitError);
});

it("keeps a deferred replay limit separate from a negative wait until Web Apps needs the key", async () => {
	const rule = replayOrder(0);
	const { read, config, store } = await memberSearch({ a: "Ana" }, rule);
	const page = (filterFirst?: true) =>
		read(
			"web-apps",
			"defer",
			LIST_ORDER,
			{ offset: 0, limit: 1 },
			undefined,
			filterFirst,
		);
	// With one hit only Quick Filter might ask for this value. It comes
	// from a later projection or from the whole page's comparison.
	for (const filterFirst of [undefined, true] as const) {
		const { ids, rows } = await page(filterFirst);
		expect(ids).toEqual(["a"]);
		expect(rows[0].calculated[rule.uuid]).toBeNull();
		expect(rows[0].replayLimits).toEqual([rule.uuid]);
		expect(rows[0].invalidWaits ?? []).toEqual([]);
	}
	await store.insert({
		appId: APP_ID,
		row: {
			case_id: "b",
			case_type: CASE_TYPE,
			case_name: "Ben",
			status: "open",
			properties: {},
		},
	});
	// Picking the first page now requires a comparison before filtering.
	await expect(page(true)).rejects.toMatchObject({
		code: "22P02",
		message: expect.stringContaining(LIST_REPLAY_LIMIT),
	});
	config.calculatedSorts = [replayOrder(1)];
	await expect(page(true)).rejects.toMatchObject(negativeWaitError);
});

it.each([true, false])(
	"reports the first required comparison when both errors affect matches (limit first: %s)",
	async (limitFirst) => {
		const limited = { ...replayOrder(0), uuid: testUuid("limited-order") };
		const first = limitFirst ? limited : negativeWait;
		// Keep the physical fields in the same order. Only priority changes.
		const rules = [negativeWait, limited].map((key) => ({
			...key,
			priority: key === first ? 0 : 1,
		}));
		const { read, doc } = await memberSearch(
			{ a: "Clinic A", b: "Clinic B" },
			rules,
		);
		// With a cache the name matches before the filter needs any sort.
		const { rows, list, plan } = await read(
			"web-apps",
			"cache-and-defer",
			LIST_ORDER,
			{ offset: 0, limit: 10 },
			undefined,
			true,
		);
		expect(rows).toHaveLength(2);
		for (const row of rows)
			expect(Object.keys(row.sortPeers ?? {})[0]).toBe(first.uuid);
		const filter = (page: typeof rows) =>
			readFilteredPage(list.columns, page, "clinic", searchDisplay(doc), plan, {
				optimizations: true,
				fuzzy: false,
				rules: previewPlatformRules("web-apps"),
				edited: true,
				imageReference: () => undefined,
			});
		for (const row of rows) expect(filter([row]).rows).toEqual([row]);
		expect(filter(rows).refusal?.reason.kind).toBe(
			limitFirst ? "list-replay-limit" : "negative-sort-wait",
		);
	},
);

it("keeps a selected coalesce draw across Android Search pages and evaluates a hidden wait containing a draw", async () => {
	const draw = (wait: number): CalculatedSort["expression"] => ({
		kind: "call",
		fn: "sleep",
		args: [term(literal(wait)), { kind: "call", fn: "uuid", args: [] }],
	});
	const blank = term(literal(""));
	const rule: CalculatedSort = {
		uuid: testUuid("coalesce-draw"),
		priority: 0,
		direction: "asc",
		// Both selection passes reach their fallback after the eager pass.
		expression: coalesce(blank, coalesce(blank, draw(0))),
	};
	const { read, config } = await memberSearch(
		{ a: "Ana", b: "Ben", c: "Cal", d: "Dee" },
		rule,
	);
	const page = async (load: string, offset: number, limit: number) => {
		const { rows } = await read(
			"android",
			undefined,
			LIST_ORDER,
			{ offset, limit },
			load,
		);
		return rows.map((row) => ({
			id: row.case_id,
			key: String(row.calculated[rule.uuid]),
		}));
	};
	const load = testUuid("first-search-draw");
	const first = await page(load, 0, 2);
	const second = await page(load, 2, 2);
	expect(first).toHaveLength(2);
	expect(second).toHaveLength(2);
	const rows = [...first, ...second];
	expect(rows.map(({ id }) => id).sort()).toEqual(["a", "b", "c", "d"]);
	const keys = rows.map(({ key }) => key);
	expect(new Set(keys).size).toBe(4);
	for (const key of keys)
		expect(key).toMatch(
			/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
		);
	expect(keys).toEqual([...keys].sort());
	expect(await page(load, 0, 4)).toEqual(rows);
	expect(await page(testUuid("next-search-draw"), 0, 4)).not.toEqual(rows);

	config.calculatedSorts = [
		{
			...rule,
			expression: coalesce(term(prop(CASE_TYPE, "case_id")), draw(-1)),
		},
	];
	await expect(page(load, 0, 2)).rejects.toMatchObject(negativeWaitError);
	await expect(read("web-apps", "defer")).rejects.toMatchObject(
		negativeWaitError,
	);
});

it("skips a deferred Web Apps Search calculation when names already decide the order", async () => {
	const { read } = await memberSearch(
		{ a: "Ana", b: "Zora", c: "Ben" },
		{ ...negativeWait, priority: 1 },
		columnSort("asc", 0),
	);
	expect((await read("web-apps", "defer")).ids).toEqual(["a", "c", "b"]);
	await expect(read("web-apps")).rejects.toMatchObject(negativeWaitError);
	await expect(read("web-apps", "cache")).rejects.toMatchObject(
		negativeWaitError,
	);
});

it("compares deferred keys only within surviving numeric ties on a complete Web Apps Search", async () => {
	const name = term(prop(CASE_TYPE, "case_name"));
	const { read, doc, config } = await memberSearch(
		{ a: "001", b: "1", c: "012", d: "011" },
		{
			...negativeWait,
			priority: 1,
			label: "Next visit",
			expression: concat(
				term(literal("Visit ")),
				ifExpr(
					eq(prop(CASE_TYPE, "case_id"), literal("a")),
					negativeWait.expression,
					name,
				),
			),
		},
		columnSort("asc", 0, undefined, undefined, "integer"),
	);
	const filtered = async (choice: CaseListSortChoice, limit = 4) => {
		const { rows, list, plan } = await read(
			"web-apps",
			"defer",
			choice,
			{ offset: 0, limit },
			undefined,
			true,
		);
		return (text: string) =>
			readFilteredPage(list.columns, rows, text, searchDisplay(doc), plan, {
				optimizations: true,
				fuzzy: false,
				rules: previewPlatformRules("web-apps"),
				edited: true,
				imageReference: () => undefined,
				sortChoice: choice,
			});
	};
	const failed = {
		rows: [],
		refusal: { reason: { kind: "negative-sort-wait" } },
	};
	const own = await filtered(LIST_ORDER);
	// Name matches before the wait. Filtering out 1 breaks the numeric
	// tie with 001, even when two other rows are still present.
	expect(own("0").rows.map((row) => row.case_id)).toEqual(["a", "d", "c"]);
	expect(own("1")).toMatchObject(failed);
	expect(own("")).toMatchObject(failed);
	expect(own("missing")).toMatchObject(failed);
	const pick = picks(doc, config, "web-apps", [negativeWait.uuid]);
	const picked = await filtered(pick);
	expect(picked("00").rows.map((row) => row.case_id)).toEqual(["a"]);
	expect(picked("0")).toMatchObject(failed);
	// The same choice fails unfiltered and on a partial page, whose
	// comparisons have to run before the local filter.
	await expect(read("web-apps", "defer", pick)).rejects.toMatchObject(
		negativeWaitError,
	);
	await expect(filtered(pick, 1)).rejects.toMatchObject(negativeWaitError);
});

it("shares a deferred draw with Quick Filter when a whole Search tile group fits", async () => {
	const { read, doc, config } = await memberSearch(
		{ a: "Ana", b: "Cal", c: "Ben" },
		{
			...negativeWait,
			label: "Next visit",
			priority: 1,
			comparator: "text",
			expression: ifExpr(
				eq(prop(CASE_TYPE, "case_id"), literal("a")),
				negativeWait.expression,
				{ kind: "call", fn: "uuid", args: [] },
			),
		},
		columnSort("asc", 0),
		{ grouped: true },
	);
	const choice = picks(doc, config, "web-apps", [negativeWait.uuid]);
	const { rows, list, plan, grouped } = await read(
		"web-apps",
		"defer",
		choice,
		{ offset: 0, limit: 1 },
		undefined,
		true,
	);
	expect(grouped?.totalGroupCount).toBe(1);
	const keys = rows.map((row) => row.calculated[negativeWait.uuid]);
	expect(keys).toEqual([expect.any(String), expect.any(String), null]);
	expect(keys[0]).not.toBe(keys[1]);
	expect(keys.slice(0, 2)).toEqual(keys.slice(0, 2).sort().reverse());
	const matches = readFilteredPage(
		list.columns,
		rows,
		"Ana",
		searchDisplay(doc),
		plan,
		{
			optimizations: true,
			fuzzy: false,
			rules: previewPlatformRules("web-apps"),
			edited: true,
			imageReference: () => undefined,
			sortChoice: choice,
		},
	);
	expect(matches.rows.map((row) => row.case_id)).toEqual(["a"]);
});

it("keeps valid quick filter values beside failed waits on the same deferred Search page", async () => {
	const id = term(prop(CASE_TYPE, "case_id"));
	const name = term(prop(CASE_TYPE, "case_name"));
	const direct = testUuid("direct-wait");
	const nested = testUuid("nested-wait");
	const { read } = await memberSearch(
		{
			a: "Max",
			b: "Ana",
			c: "Lana",
			d: "Bea",
			e: "Nia",
			f: "Cal",
			g: "Zora",
		},
		[
			{
				uuid: direct,
				priority: 1,
				direction: "asc",
				expression: {
					kind: "call",
					fn: "sleep",
					args: [
						ifExpr(
							eq(name, literal("Lana")),
							term(literal(-1)),
							term(literal(0)),
						),
						ifExpr(eq(name, literal("Max")), term(literal("")), id),
					],
				},
			},
			{
				uuid: nested,
				priority: 2,
				direction: "asc",
				expression: {
					kind: "call",
					fn: "sleep",
					args: [
						term(literal(1)),
						ifExpr(eq(name, literal("Max")), negativeWait.expression, name),
					],
				},
			},
		],
		columnSort("asc", 0),
	);
	const page = await read("web-apps", "defer", LIST_ORDER, {
		offset: 3,
		limit: 3,
	});
	expect(page).toMatchObject({
		searchMatchCount: 7,
		totalCount: 7,
		pageOffset: 3,
		pageSize: 3,
	});
	// Max has a genuine blank in the first key. Its nested wait fails in
	// the second key, where the same batch must recover both neighbors.
	expect(
		page.rows.map(({ case_id, calculated, invalidWaits }) => [
			case_id,
			calculated[direct],
			calculated[nested],
			invalidWaits ?? [],
		]),
	).toEqual([
		["c", null, "Lana", [direct]],
		["a", "", null, [nested]],
		["e", "e", "Nia", []],
	]);
});

it("batches a full deferred Search page of negative waits without retrying individual cells", async () => {
	let statements = 0;
	let errors = 0;
	const pool = new Pool({ connectionString: dbHandle.uri, max: 1 });
	const db = new Kysely<Database>({
		dialect: new PostgresDialect({ pool }),
		log: (event) => {
			statements++;
			if (event.level === "error") errors++;
		},
	});
	try {
		const id = term(prop(CASE_TYPE, "case_id"));
		const prefix = term(literal("Code "));
		const nested = testUuid("concat-negative-wait");
		const mixed = testUuid("concat-conditional-wait");
		const { read } = await memberSearch(
			{},
			[
				{ ...negativeWait, priority: 1 },
				{
					uuid: nested,
					priority: 2,
					direction: "asc",
					expression: concat(prefix, negativeWait.expression),
				},
				{
					uuid: mixed,
					priority: 3,
					direction: "asc",
					expression: concat(
						prefix,
						ifExpr(eq(id, literal("member-25")), negativeWait.expression, {
							kind: "call",
							fn: "sleep",
							args: [term(literal(1)), id],
						}),
					),
				},
			],
			columnSort("asc", 0),
			{ db },
		);
		await dbHandle.pool.query(
			`insert into cases
				(case_id, case_name, case_type, app_id, project_id, owner_id, status,
				 opened_on, modified_on, properties)
			select 'member-' || n, 'Name ' || n, $1, $2, $3, 'owner-a', 'open',
				now(), now(), '{}'
			from generate_series(1, 50) n`,
			[CASE_TYPE, APP_ID, PROJECT_ID],
		);
		const page = (limit: number) =>
			read("web-apps", "defer", LIST_ORDER, { offset: 0, limit });
		statements = 0;
		errors = 0;
		expect((await page(1)).rows).toHaveLength(1);
		const oneRow = statements;
		expect(oneRow).toBeGreaterThan(0);
		statements = 0;
		const { rows } = await page(50);
		expect(rows).toHaveLength(50);
		const ids = new Set(rows.map((row) => row.case_id));
		expect(ids.size).toBe(50);
		expect(ids.has("member-25")).toBe(true);
		for (const row of rows) {
			// A failed argument fails the whole concat, without leaving its
			// prefix. Only one row takes the negative branch of the last key.
			const failed = row.case_id === "member-25";
			const invalid = [negativeWait.uuid, nested];
			if (failed) invalid.push(mixed);
			expect(row.invalidWaits).toHaveLength(invalid.length);
			expect(row.invalidWaits).toEqual(expect.arrayContaining(invalid));
			expect(row.calculated[negativeWait.uuid]).toBeNull();
			expect(row.calculated[nested]).toBeNull();
			expect(row.calculated[mixed]).toBe(failed ? null : `Code ${row.case_id}`);
		}
		expect(errors).toBe(0);
		expect(statements).toBeLessThanOrEqual(oneRow);
		expect(statements).toBeLessThan(rows.length);
	} finally {
		await db.destroy();
	}
});

it("compares only folded name ties in deferred Search before paging the results", async () => {
	// Émile ties Emile. Their descending IDs reverse Preview's final tie-break.
	// Zora has no tie, so its negative wait must never run, even on its page.
	const id = term(prop(CASE_TYPE, "case_id"));
	const wait = ifExpr(
		eq(id, literal("c")),
		term(literal(-1)),
		term(literal(0)),
	);
	const { read } = await memberSearch(
		{ a: "Émile", b: "Emile", c: "Zora" },
		{
			...negativeWait,
			priority: 1,
			expression: { kind: "call", fn: "sleep", args: [wait, id] },
		},
		columnSort("asc", 0),
	);
	const page = (offset: number) =>
		read("web-apps", "defer", LIST_ORDER, { offset, limit: 1 });
	expect((await page(0)).ids).toEqual(["b"]);
	expect((await page(2)).ids).toEqual(["c"]);
});

function searchDisplay(doc: BlueprintDoc): ColumnDisplayContext {
	return {
		reading: "results",
		calculatedTemporalTypes: new Map(),
		caseProperties: [],
		today: new Date("2026-05-06T12:00:00Z"),
		projectProse: (template) => projectProseTemplate(template, doc).text,
	};
}

it("keeps deferred waits with their cases across batches in one Web Apps Search tile group", async () => {
	const id = term(prop(CASE_TYPE, "case_id"));
	const { read, doc } = await memberSearch(
		{},
		{
			...negativeWait,
			priority: 1,
			expression: ifExpr(
				or(eq(id, literal("member-2")), eq(id, literal("member-1"))),
				negativeWait.expression,
				{ kind: "call", fn: "sleep", args: [term(literal(0)), id] },
			),
		},
		columnSort("asc", 0),
		{ grouped: true },
	);
	// All 101 cases lack a parent. Name orders them by descending number,
	// with failed waits in the last slot of one batch and the first of the next.
	await dbHandle.pool.query(
		`insert into cases
			(case_id, case_name, case_type, app_id, project_id, owner_id, status,
			 opened_on, modified_on, properties)
		select 'member-' || n,
			case when n = 1 then 'South Clinic'
				else 'North Clinic ' || lpad((101 - n)::text, 3, '0') end,
			$1, $2, $3, 'owner-a', 'open', now(), now(), '{}'
		from generate_series(1, 101) n`,
		[CASE_TYPE, APP_ID, PROJECT_ID],
	);
	const { grouped, list, plan } = await read("web-apps", "defer", LIST_ORDER, {
		offset: 0,
		limit: 1,
	});
	if (!grouped) throw new Error("Expected grouped Search results.");
	expect(grouped.totalGroupCount).toBe(1);
	const { rows, keyOf } = groupedPageRows(grouped);
	expect(rows).toHaveLength(101);
	for (const [index, row] of rows.entries()) {
		const failed = index >= 99;
		expect(row.case_id).toBe(`member-${101 - index}`);
		expect(row.invalidWaits ?? []).toEqual(failed ? [negativeWait.uuid] : []);
		expect(row.calculated[negativeWait.uuid]).toBe(failed ? null : row.case_id);
	}
	const display = searchDisplay(doc);
	const filter = (text: string) =>
		readFilteredPage(list.columns, rows, text, display, plan, {
			optimizations: true,
			fuzzy: false,
			rules: previewPlatformRules("web-apps"),
			edited: true,
			imageReference: () => undefined,
		});
	// Only South Clinic reaches the failed wait. Clear restores the whole card.
	expect(filter("Clinic").rows).toEqual(rows);
	expect(filter("North")).toMatchObject({
		rows: [],
		refusal: { reason: { kind: "negative-sort-wait" } },
	});
	const cleared = filter("");
	expect(cleared.refusal).toBeUndefined();
	expect(tileGroupCards(cleared.rows, keyOf)).toEqual(grouped.groups);
});

it("fails a deferred Web Apps Search when a tie beyond the first page needs the calculation", async () => {
	const { read, doc, config } = await memberSearch(
		{ a: "Ana", b: "Émile", c: "Emile" },
		{ ...negativeWait, priority: 1 },
		columnSort("asc", 0),
	);
	// The worker's pick replaces the whole order, even for tied names.
	const byName = picks(doc, config, "web-apps", [NAME, NAME]);
	const picked = await read("web-apps", "defer", byName);
	expect(picked.ids).toEqual(["b", "c", "a"]);
	await expect(
		read("web-apps", "defer", LIST_ORDER, { offset: 0, limit: 1 }),
	).rejects.toMatchObject(negativeWaitError);
});

it("normalizes Search sort values only when the platform loads asynchronous entities", async () => {
	const sort = testUuid("independent-name-order");
	const { read, doc } = await memberSearch(
		{ a: "Émile", b: "Emile", c: "Zora", d: "\u0301", e: "\u1ab0" },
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
	);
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
		searchDisplay(doc),
		plan,
		{
			optimizations: true,
			fuzzy: true,
			rules: previewPlatformRules("web-apps"),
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
				rules: previewPlatformRules("web-apps"),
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

it("stops deferred Search calculations at a failed wait but reports a chosen fallback's error", async () => {
	const name = term(prop(CASE_TYPE, "case_name"));
	const wait = (
		value: CalculatedSort["expression"],
	): CalculatedSort["expression"] => ({
		kind: "call",
		fn: "sleep",
		args: [
			ifExpr(eq(name, literal("Ana")), term(literal(-1)), term(literal(0))),
			value,
		],
	});
	const rule: CalculatedSort = {
		...negativeWait,
		priority: 1,
		expression: ifExpr(eq(wait(name), literal("Ben")), term(literal("ok")), {
			kind: "call",
			fn: "uuid",
			args: [term(literal(10_001))],
		}),
	};
	// The failed argument would leave a date with no day if concat kept
	// running and its result reached the date parser.
	const date: CalculatedSort = {
		uuid: testUuid("deferred-date-with-wait"),
		priority: 2,
		direction: "asc",
		expression: {
			kind: "date-coerce",
			value: concat(term(literal("2026-02-")), wait(term(literal("10")))),
		},
	};
	const localDay = ifExpr(
		lt({ kind: "call", fn: "random", args: [] }, literal(1)),
		term(literal("10T12:00:00")),
		term(literal("11T12:00:00")),
	);
	const clock: CalculatedSort = {
		...date,
		uuid: testUuid("deferred-clock-with-wait"),
		priority: 3,
		expression: dateCoerce(
			datetimeCoerce(concat(term(literal("2026-02-")), wait(localDay))),
		),
	};
	const { read } = await memberSearch(
		{ a: "Ana", b: "Ben", c: "Cal" },
		[rule, date, clock],
		columnSort("asc", 0),
	);
	const page = (offset: number) =>
		read("web-apps", "defer", LIST_ORDER, { offset, limit: 2 });
	const { rows } = await page(0);
	expect(
		rows.map((row) => [
			row.case_id,
			row.calculated[rule.uuid],
			row.calculated[date.uuid],
			row.calculated[clock.uuid],
			row.invalidWaits ?? [],
		]),
	).toEqual([
		[
			"a",
			null,
			null,
			null,
			expect.arrayContaining([rule.uuid, date.uuid, clock.uuid]),
		],
		["b", "ok", "2026-02-10", "2026-02-10", []],
	]);
	// Cal really is a false comparison, so its oversized uuid must fail.
	await expect(page(2)).rejects.toMatchObject({
		code: "22P02",
		message: expect.stringContaining("nova_uuid_length_over_limit"),
	});
});
