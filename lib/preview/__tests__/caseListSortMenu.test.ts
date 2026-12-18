// The running list's Sort by as each platform plays it: what it lists, the
// marks it shows, what a pick does to the choice and what lets a pick go, over
// the order plan the production list reads.

import { readFileSync } from "node:fs";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { columnSortMutations } from "@/lib/doc/caseListColumnMutations";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { appliedBatch } from "@/lib/doc/mutations";
import {
	type CaseListConfig,
	type Column,
	calculatedColumn,
	caseListOrderPlan,
	caseListPickedOrders,
	columnSort,
	dateColumn,
	NAMED_TILE_SLOTS,
	plainColumn,
	tileCell,
} from "@/lib/domain";
import { prop, term } from "@/lib/domain/expression";
import {
	makeTranslationUnitId,
	type TranslationUnitId,
} from "@/lib/domain/localization";
import { translationUnitsById } from "@/lib/domain/translationUnits";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";
import {
	caseListSortAfterFilterText,
	caseListSortOptions,
	LIST_ORDER,
	pickCaseListSort,
} from "../caseListSortMenu";
import { previewWorkerCaseListOrderPlan } from "../engine/caseListOrder";
import { previewPlatformRules } from "../platform";
import { projectWorkerModule } from "../workerModule";

const ANDROID = previewPlatformRules("android").sortMenu;
const WEB_APPS = previewPlatformRules("web-apps").sortMenu;

const NAME = testUuid("sort-menu-name");
const VILLAGE = testUuid("sort-menu-village");
const VISITED = testUuid("sort-menu-visited");
const FEELING = testUuid("sort-menu-feeling");
const SCORE = testUuid("sort-menu-score");
const MODULE = testUuid("sort-menu-module");

function config(columns: readonly Column[], tiled = false): CaseListConfig {
	return {
		columns: [...columns],
		searchInputs: [],
		listColumnOrder: columns.map((column) => column.uuid),
		detailColumnOrder: columns.map((column) => column.uuid),
		...(tiled && { tile: {} }),
	};
}

const plan = (list: CaseListConfig) =>
	caseListOrderPlan(list, [{ name: "score", data_type: "int" }], {
		mediaOn: true,
		calculatedType: () => undefined,
		expressionText: () => "",
	});

/** A list like CommCare HQ's health starter's: shown name and village, a
 *  date shown unsorted, and two hidden sorted values, one named in Sort by. */
function starterLike(tiled = false): CaseListConfig {
	const tile = (x: number) =>
		tiled ? { tile: tileCell(x, 0, 1, 1) } : undefined;
	return config(
		[
			plainColumn(NAME, "case_name", "Name", {
				sort: columnSort("asc", 1),
				...tile(0),
			}),
			plainColumn(VILLAGE, "village", "Village", { ...tile(1) }),
			dateColumn(VISITED, "visited", "Visited", "%d/%m/%Y", { ...tile(2) }),
			plainColumn(FEELING, "feeling_sick", "", {
				visibleInList: false,
				sort: columnSort("desc", 0, undefined, "Feeling Sick"),
			}),
			plainColumn(SCORE, "score", "", {
				visibleInList: false,
				sort: columnSort("asc", 2),
			}),
		],
		tiled,
	);
}

const listed = (
	list: CaseListConfig,
	rules: typeof ANDROID,
	choice = LIST_ORDER,
) =>
	caseListSortOptions({
		plan: plan(list),
		columns: list.columns,
		rules,
		tiled: list.tile !== undefined,
		choice,
	}).map((option) => ({
		column: option.column.uuid,
		name: option.name,
		...(option.arrow !== undefined && { arrow: option.arrow }),
		...(option.priority !== undefined && { priority: option.priority }),
	}));

describe("what the list's Sort by lists", () => {
	it.each([8, 64])(
		"finds each hidden tile field once across %i carriers and numbers them by priority",
		(size) => {
			const carriers = Array.from({ length: size }, (_, index) => {
				const name = `Rank ${index}`;
				return plainColumn(testUuid(name), `rank_${index}`, "", {
					visibleInList: false,
					sort: columnSort(
						"desc",
						size - index - 1,
						undefined,
						name,
						undefined,
						index,
					),
				});
			});
			const list = config(
				[
					plainColumn(NAME, "case_name", "Name", {
						tile: tileCell(0, 0, 12, 1),
					}),
					...carriers,
				],
				true,
			);
			let reads = 0;
			const columns = list.columns.map((column) => ({
				...column,
				get uuid() {
					reads++;
					return column.uuid;
				},
			}));
			const options = caseListSortOptions({
				plan: plan(list),
				columns,
				rules: ANDROID,
				tiled: true,
				choice: LIST_ORDER,
			});
			expect(options.map(({ name, priority }) => [name, priority])).toEqual([
				["Name", undefined],
				...carriers.map((_, index) => [`Rank ${index}`, size - index]),
			]);
			expect(reads).toBeLessThanOrEqual(3 * columns.length);
		},
	);

	it("lists every named field on Android, in the list's own field order, numbered by the list's order", () => {
		expect(listed(starterLike(), ANDROID)).toEqual([
			{ column: NAME, name: "Name", arrow: "up", priority: 2 },
			{ column: VILLAGE, name: "Village" },
			{ column: VISITED, name: "Visited" },
			{ column: FEELING, name: "Feeling Sick", arrow: "down", priority: 1 },
		]);
	});

	it("lists the shown sort fields of a list of columns on Web Apps, with no marks before a pick", () => {
		expect(listed(starterLike(), WEB_APPS)).toEqual([
			{ column: NAME, name: "Name" },
		]);
	});

	it("lists every sort field of a case tile list on Web Apps, in the list's order, an unnamed one with no name", () => {
		expect(listed(starterLike(true), WEB_APPS)).toEqual([
			{ column: FEELING, name: "Feeling Sick" },
			{ column: NAME, name: "Name" },
			{ column: SCORE, name: "" },
		]);
	});

	it("lists a named hidden sort field of a case tile list on Android, and no unnamed one", () => {
		expect(
			listed(starterLike(true), ANDROID).map((option) => option.column),
		).toEqual([NAME, VILLAGE, VISITED, FEELING]);
	});

	it("marks the pick alone once there is one", () => {
		const list = starterLike(true);
		const choice = pickCaseListSort(
			LIST_ORDER,
			FEELING,
			plan(list),
			list.columns,
			WEB_APPS,
		);
		expect(listed(list, WEB_APPS, choice).filter((o) => "arrow" in o)).toEqual([
			{ column: FEELING, name: "Feeling Sick", arrow: "down" },
		]);
		const android = pickCaseListSort(
			LIST_ORDER,
			FEELING,
			plan(list),
			list.columns,
			ANDROID,
		);
		// Android marks the direction the list now runs: Feeling Sick's own,
		// descending.
		expect(listed(list, ANDROID, android).filter((o) => "arrow" in o)).toEqual([
			{ column: FEELING, name: "Feeling Sick", arrow: "down" },
		]);
	});
});

describe("what a pick does", () => {
	const onlyName = config([
		plainColumn(NAME, "case_name", "Name", { sort: columnSort("asc", 0) }),
		plainColumn(VILLAGE, "village", "Village"),
	]);

	it("turns the list's only sort field around at once on Android, and not on Web Apps", () => {
		const pick = (rules: typeof ANDROID) =>
			pickCaseListSort(
				LIST_ORDER,
				NAME,
				plan(onlyName),
				onlyName.columns,
				rules,
			).picks;
		expect(pick(ANDROID)).toEqual([{ column: NAME, reversed: true }]);
		expect(pick(WEB_APPS)).toEqual([{ column: NAME, reversed: false }]);
	});

	it("turns a pick around when it is picked again, and starts another in its own direction", () => {
		const list = starterLike();
		const step = (
			choice: typeof LIST_ORDER,
			column: string,
			rules: typeof ANDROID,
		) => pickCaseListSort(choice, column, plan(list), list.columns, rules);
		const once = step(LIST_ORDER, NAME, WEB_APPS);
		const twice = step(once, NAME, WEB_APPS);
		const thrice = step(twice, NAME, WEB_APPS);
		expect([once, twice, thrice].map((c) => c.picks)).toEqual([
			[{ column: NAME, reversed: false }],
			[{ column: NAME, reversed: true }],
			[{ column: NAME, reversed: false }],
		]);
		expect(step(twice, VILLAGE, WEB_APPS)).toEqual({
			picks: [{ column: VILLAGE, reversed: false }],
			thenListOrder: false,
		});
	});

	it("keeps the earlier picks on Android to break ties, each column once, newest first", () => {
		const list = starterLike();
		const android = (choice: typeof LIST_ORDER, column: string) =>
			pickCaseListSort(choice, column, plan(list), list.columns, ANDROID);
		// Village again after name is a new pick, in its own direction: only
		// a pick of the field picked last turns around.
		const choice = android(
			android(android(LIST_ORDER, VILLAGE), NAME),
			VILLAGE,
		);
		expect(choice).toEqual({
			picks: [
				{ column: VILLAGE, reversed: false },
				{ column: NAME, reversed: false },
			],
			thenListOrder: true,
		});
		expect(android(choice, VILLAGE).picks[0]).toEqual({
			column: VILLAGE,
			reversed: true,
		});
	});

	it("lets the pick go when the filter's text changes on Web Apps, and keeps it on Android", () => {
		const choice = {
			picks: [{ column: NAME, reversed: true }],
			thenListOrder: false,
		};
		expect(caseListSortAfterFilterText(choice, WEB_APPS)).toBe(LIST_ORDER);
		expect(caseListSortAfterFilterText(choice, ANDROID)).toBe(choice);
	});
});

it("uses the first physical named slot for a sort that shares a displayed value", () => {
	const columns = NAMED_TILE_SLOTS.map((slot): Column => {
		switch (slot) {
			case "topLeftText":
				return plainColumn(NAME, "external_id", "Assigned ID", {
					sort: columnSort("asc", 0),
				});
			case "topRightText":
				return calculatedColumn(
					SCORE,
					"Computed ID",
					term(prop("patient", "external_id")),
					{ sort: columnSort("desc", 1) },
				);
			default:
				return plainColumn(testUuid(slot), "case_name", slot);
		}
	});
	const list = config(columns);
	list.tile = {
		namedSlots: Object.fromEntries(
			NAMED_TILE_SLOTS.map((slot, i) => [slot, columns[i].uuid]),
		) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>,
	};
	list.savedNamedTileSortRows = [...Array<typeof NAME>(9).fill(NAME), SCORE];
	const doc = buildDoc({
		appName: "Clinic",
		modules: [
			{
				uuid: MODULE,
				name: "Patients",
				caseType: "patient",
				caseListConfig: list,
				forms: [],
			},
		],
	});
	const worker = previewWorkerCaseListOrderPlan(doc.modules[MODULE], doc, list);
	const options = caseListSortOptions({
		plan: worker,
		columns,
		rules: ANDROID,
		tiled: true,
		choice: LIST_ORDER,
	});
	const first = options.find((option) => option.name === "Assigned ID");
	const second = options.find((option) => option.name === "Computed ID");
	if (!first?.id || !second?.id)
		throw new Error("Expected both named slots in Sort by.");
	expect(first?.arrow).toBe("down");
	expect(second?.arrow).toBeUndefined();
	const [ranked, unranked] = caseListPickedOrders(worker, [
		{ column: first.id, reversed: false },
		{ column: second.id, reversed: false },
	]);
	expect(ranked.order).toMatchObject({
		key: { kind: "property", property: "external_id" },
		direction: "desc",
	});
	expect(unranked.order).toMatchObject({
		key: { kind: "calculated", column: SCORE },
		direction: "asc",
	});
	expect(
		pickCaseListSort(LIST_ORDER, first.id, worker, columns, ANDROID).picks,
	).toEqual([{ column: first.id, reversed: true }]);
});

it("chooses positional precedence from the order authored after import", () => {
	const columns = NAMED_TILE_SLOTS.map((slot): Column => {
		if (slot === "topLeftText" || slot === "topRightText") {
			const first = slot === "topLeftText";
			return calculatedColumn(
				first ? NAME : SCORE,
				slot,
				term(prop("patient", "external_id")),
				{
					sort: columnSort(first ? "asc" : "desc", first ? 0 : 1),
				},
			);
		}
		return plainColumn(testUuid(slot), "case_name", slot);
	});
	const list = config(columns);
	list.tile = {
		namedSlots: Object.fromEntries(
			NAMED_TILE_SLOTS.map((slot, i) => [slot, columns[i].uuid]),
		) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>,
	};
	list.savedNamedTileSortRows = [...Array<typeof NAME>(9).fill(NAME), SCORE];
	const doc = buildDoc({
		appName: "Clinic",
		modules: [
			{
				uuid: MODULE,
				name: "Patients",
				caseType: "patient",
				caseListConfig: list,
				forms: [],
			},
		],
	});
	const sorted = (config: CaseListConfig) =>
		previewWorkerCaseListOrderPlan(doc.modules[MODULE], doc, config);
	const original = sorted(list);
	expect(original.savedRows).toEqual([...Array<number>(9).fill(9), 10]);
	expect(
		original.fields.find(({ column }) => column.uuid === NAME)?.rule,
	).toMatchObject({
		order: 10,
		direction: "desc",
		element: { position: 3 },
	});
	const reversed = produce(list, (draft) => {
		for (const column of draft.columns) {
			if (column.sort)
				column.sort.priority = column.sort.priority === 0 ? 1 : 0;
		}
	});
	const edited = sorted(reversed);
	expect(edited.savedRows).toBeUndefined();
	expect(
		edited.fields.find(({ column }) => column.uuid === NAME)?.rule,
	).toMatchObject({
		order: 2,
		direction: "asc",
		element: { position: 1 },
	});
});

describe("how the list orders by one field alone", () => {
	const list = plan(starterLike());
	const picked = (column: string, reversed = false) =>
		caseListPickedOrders(list, [{ column, reversed }])[0].order;

	it("orders a sort field in its own direction and blanks, and turns only the direction around", () => {
		expect(picked(FEELING)).toEqual({
			key: { kind: "property", property: "feeling_sick" },
			comparator: "text",
			direction: "desc",
			blanks: "last",
		});
		expect(picked(FEELING, true)).toMatchObject({
			direction: "asc",
			blanks: "last",
		});
		expect(picked(SCORE)).toMatchObject({
			comparator: "integer",
		});
	});

	it("orders a field with a sort key and no rule ascending with blanks last", () => {
		expect(picked(VISITED)).toEqual({
			key: { kind: "property", property: "visited" },
			comparator: "text",
			direction: "asc",
			blanks: "last",
		});
	});

	it("orders a field with no sort key by the text it shows, ascending with blanks first", () => {
		expect(picked(VILLAGE)).toEqual({
			key: { kind: "property", property: "village" },
			templateFallback: true,
			comparator: "text",
			direction: "asc",
			blanks: "first",
		});
	});

	it("orders by a carrier of a case tile list, and by nothing the plan does not hold", () => {
		const orders = caseListPickedOrders(plan(starterLike(true)), [
			{ column: testUuid("sort-menu-gone"), reversed: false },
			{ column: FEELING, reversed: false },
		]);
		expect(orders).toHaveLength(1);
		expect(orders[0].carrier?.column).toBe(FEELING);
		expect(orders[0].order).toEqual({
			key: { kind: "property", property: "feeling_sick" },
			comparator: "text",
			direction: "desc",
			blanks: "last",
		});
	});
});

describe("the name in Sort by in the language Preview shows", () => {
	it("reads a hidden field's name from its translation, as the list's headers do", () => {
		const list = starterLike();
		const built = buildDoc({
			appName: "Clinic",
			modules: [
				{
					uuid: MODULE,
					name: "Patients",
					caseType: "patient",
					caseListConfig: list,
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "note", label: "Note" })],
						},
					],
				},
			],
		});
		const units = translationUnitsById(built);
		const entry = (id: TranslationUnitId, value: string) => {
			const unit = units.get(id);
			if (unit === undefined) throw new Error(`Expected the unit ${id}.`);
			return {
				value,
				sourceFingerprint: unit.sourceFingerprint,
				origin: "human" as const,
				review: "reviewed" as const,
				translatedFrom: "eng" as const,
			};
		};
		const sortLabel = makeTranslationUnitId("column", FEELING, "sort-label");
		const header = makeTranslationUnitId("column", NAME, "header");
		const doc = editDoc(built, (doc) => {
			doc.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "spa"],
				wireCodes: { eng: "en", spa: "es" },
				translations: {
					spa: {
						[sortLabel]: entry(sortLabel, "Se siente mal"),
						[header]: entry(header, "Nombre"),
					},
				},
			};
		});
		const projected = projectWorkerModule(doc, "spa", MODULE)?.caseListConfig;
		if (projected === undefined) throw new Error("Expected the list.");
		expect(listed(projected, ANDROID).map((option) => option.name)).toEqual([
			"Nombre",
			"Village",
			"Visited",
			"Se siente mal",
		]);
	});
});

it.each([
	"distinct-source-keys",
	"same-source-key",
	"two-keys-on-one-column",
] as const)(
	"imports the editor-saved named tile with colliding sorts over %s",
	async (keys) => {
		const input = JSON.parse(
			readFileSync(
				`proof/hq-reads/worker-choice-journeys/named-tile-colliding-sort-${keys}.json`,
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...input, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const doc = reading.doc;
		const menu = doc.modules[doc.moduleOrder[0]];
		const list = menu.caseListConfig;
		if (!list) throw new Error("The named tile needs a list.");
		const order = previewWorkerCaseListOrderPlan(menu, doc, list);
		expect(
			order.fields.flatMap(({ rule }) =>
				rule ? [[rule.order, rule.direction]] : [],
			),
		).toEqual([[10, "desc"]]);
	},
);

it("keeps a saved field sort through an author edit and accepts its later removal in HQ", async () => {
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/named-tile-colliding-sort-two-keys-on-one-column.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...input, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const doc = reading.doc;
	const menuUuid = doc.moduleOrder[0];
	const list = doc.modules[menuUuid].caseListConfig;
	const column = list?.columns.find(({ sort }) => sort?.savedFieldSort);
	if (!column?.sort?.savedFieldSort || !list?.savedNamedTileSortRows)
		throw new Error("The original HQ app has two saved keys on one column.");
	const changed = appliedBatch(
		doc,
		columnSortMutations(
			column,
			{
				...column,
				sort: columnSort("asc", column.sort?.priority ?? 0),
			},
			menuUuid,
		),
	).doc;
	const changedList = changed.modules[menuUuid].caseListConfig;
	expect(changedList?.savedNamedTileSortRows).toEqual(
		list.savedNamedTileSortRows,
	);
	expect(
		changedList?.columns.find(({ uuid }) => uuid === column.uuid)?.sort,
	).toMatchObject({
		direction: "asc",
		savedFieldSort: column.sort.savedFieldSort,
	});
	const later = produce(changed, (draft) => {
		const one = draft.modules[menuUuid].caseListConfig;
		const sort = one?.columns.find(({ uuid }) => uuid === column.uuid)?.sort;
		if (!sort || !one) throw new Error("The case list lost its sort.");
		delete sort.savedFieldSort;
		sort.priority = 0;
		delete one.savedNamedTileSortRows;
	});
	const replayed = appliedBatch(
		changed,
		diffDocsToMutations(changed, later),
	).doc;
	expect(replayed.modules[menuUuid].caseListConfig).toEqual(
		later.modules[menuUuid].caseListConfig,
	);
});
