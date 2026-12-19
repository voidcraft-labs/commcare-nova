import { describe, expect, it } from "vitest";
import {
	asUuid,
	type CaseListConfig,
	type ColumnCommonSlots,
	calculatedColumn,
	caseListOrderPlan,
	emptyCaseListConfig,
	NAMED_TILE_SLOTS,
	plainColumn,
	simpleSearchInputDef,
	type Uuid,
	workerCalculatedListSorts,
} from "@/lib/domain";
import {
	eq,
	ifExpr,
	input,
	literal,
	prop,
	term,
} from "@/lib/domain/expression";
import { javaRosaPointDistance } from "@/lib/preview/xpath/javaRosaGeo";
import {
	columnsReadHere,
	positionSettles,
	shouldReReadForPosition,
	type ViewerLocation,
} from "../viewerLocation";

/* Moves due north along the prime meridian from the equator, where Core's
 * haversine (radius 6,371,009 m) measures a latitude step of `d / R` radians
 * as `d` metres. */
const ORIGIN: ViewerLocation = {
	latitude: 0,
	longitude: 0,
	altitude: null,
	accuracy: 0,
};
const EARTH_RADIUS_METERS = 6_371_009;
function north(metres: number): ViewerLocation {
	return {
		latitude: ((metres / EARTH_RADIUS_METERS) * 180) / Math.PI,
		longitude: 0,
		altitude: null,
		accuracy: 0,
	};
}

describe("shouldReReadForPosition", () => {
	it("re-reads for the first position a list has", () => {
		expect(shouldReReadForPosition(undefined, ORIGIN)).toBe(true);
	});

	it("keeps the list for a move of 29 metres", () => {
		const next = north(29);
		expect(javaRosaPointDistance(ORIGIN, next)).toBeCloseTo(29, 9);
		expect(shouldReReadForPosition(ORIGIN, next)).toBe(false);
	});

	it("keeps the list for a move of exactly 30 metres", () => {
		/* No pair of doubles on this meridian measures 30 exactly; this is
		 * the nearest one that does not exceed it. Android re-reads only
		 * past 30 (`distanceFromLastLocation > REFRESH_METER_DELTA`). */
		const next = { ...ORIGIN, latitude: 0.00026979610064786747 };
		const measured = javaRosaPointDistance(ORIGIN, next);
		expect(measured).toBeLessThanOrEqual(30);
		expect(measured).toBeCloseTo(30, 9);
		expect(shouldReReadForPosition(ORIGIN, next)).toBe(false);
	});

	it("re-reads for a move of 31 metres", () => {
		const next = north(31);
		expect(javaRosaPointDistance(ORIGIN, next)).toBeCloseTo(31, 9);
		expect(shouldReReadForPosition(ORIGIN, next)).toBe(true);
	});

	it("measures from the shown position, not the origin of the walk", () => {
		expect(shouldReReadForPosition(north(20), north(45))).toBe(false);
		expect(shouldReReadForPosition(north(20), north(55))).toBe(true);
	});
});

describe("positionSettles", () => {
	it("stops on 1,600 metres of accuracy or better", () => {
		expect(positionSettles(1600)).toBe(true);
		expect(positionSettles(5)).toBe(true);
	});

	it("keeps watching past 1,600 metres", () => {
		expect(positionSettles(1600.0001)).toBe(false);
		expect(positionSettles(2000)).toBe(false);
	});

	it("keeps watching when the accuracy is unknown", () => {
		expect(positionSettles(Number.NaN)).toBe(false);
		expect(positionSettles(undefined)).toBe(false);
		expect(positionSettles(Number.POSITIVE_INFINITY)).toBe(false);
	});
});

describe("columnsReadHere", () => {
	let next = 0;
	const uuid = () =>
		asUuid(`00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`);
	const hereColumn = (slots: ColumnCommonSlots = {}) =>
		calculatedColumn(uuid(), "Where I am", { kind: "here" }, slots);
	/* Only `tile`'s presence matters here; its cells never reach the rule. */
	const TILE = {} as NonNullable<CaseListConfig["tile"]>;
	function config(
		columns: CaseListConfig["columns"],
		tile?: CaseListConfig["tile"],
	): CaseListConfig {
		const order = columns.map((column) => column.uuid);
		return {
			...emptyCaseListConfig(),
			columns,
			listColumnOrder: [...order],
			detailColumnOrder: [...order],
			...(tile === undefined ? {} : { tile }),
		};
	}

	it("reads nothing without a list or without a here() column", () => {
		expect(columnsReadHere(undefined, "list")).toBe(false);
		expect(
			columnsReadHere(config([plainColumn(uuid(), "name", "Name")]), "list"),
		).toBe(false);
	});

	it("finds here() inside another expression", () => {
		const nested = calculatedColumn(uuid(), "Where I am", {
			kind: "concat",
			parts: [{ kind: "here" }, term(literal(" (you)"))],
		});
		expect(columnsReadHere(config([nested]), "list")).toBe(true);
	});

	it("watches the case calculation that Core selects on either roster", () => {
		const results = config([
			{
				...calculatedColumn(uuid(), "Where I am", term(literal(""))),
				searchResultCalculation: {
					expression: {
						kind: "concat",
						parts: [{ kind: "here" }, term(literal("!"))],
					},
				},
			},
		]);
		const browse = config([
			{
				...hereColumn(),
				searchResultCalculation: { expression: term(literal("Match")) },
			},
		]);
		for (const screen of ["list", "detail"] as const) {
			expect(columnsReadHere(results, screen)).toBe(true);
			expect(columnsReadHere(results, screen, undefined, true)).toBe(true);
			expect(columnsReadHere(browse, screen)).toBe(false);
			expect(columnsReadHere(browse, screen, undefined, true)).toBe(false);
		}
		results.columns[0].notOnList = true;
		results.columns[0].visibleInList = false;
		expect(columnsReadHere(results, "list", undefined, true)).toBe(false);
		expect(columnsReadHere(results, "detail", undefined, true)).toBe(true);
	});

	it.each([true, false])(
		"watches a restored inline case only when its formula can run without Search (answer reachable %s)",
		(reachable) => {
			const prompt = simpleSearchInputDef(
				uuid(),
				"name",
				"Name",
				"text",
				"case_name",
			);
			const name = reachable ? prop("person", "case_name") : literal("Ben");
			const expression = ifExpr(
				eq(name, literal("Ada")),
				term(input(prompt.uuid)),
				{ kind: "here" },
			);
			const search = config([
				{
					...calculatedColumn(uuid(), "Where I am", term(literal(""))),
					searchResultCalculation: { searchOnly: true, expression },
				},
			]);
			search.searchInputs = [prompt];
			for (const screen of ["list", "detail"] as const) {
				expect(columnsReadHere(search, screen, undefined, false, true)).toBe(
					!reachable,
				);
				expect(columnsReadHere(search, screen, undefined, true, true)).toBe(
					true,
				);
			}
		},
	);

	it("checks just the case line for a position above a form", () => {
		const cells = config([hereColumn()]);
		cells.contextAboveForm = {
			kind: "line",
			expression: term(literal("Name")),
		};
		expect(columnsReadHere(cells, "line")).toBe(false);
		const line = config([]);
		line.contextAboveForm = { kind: "line", expression: { kind: "here" } };
		expect(columnsReadHere(line, "line")).toBe(true);
	});

	it("requests position only if the named tile keeps the location calculation", () => {
		const columns = NAMED_TILE_SLOTS.map((_, index) =>
			plainColumn(uuid(), "case_name", `Name ${index}`),
		);
		const named = config(columns, {
			...TILE,
			namedSlots: Object.fromEntries(
				NAMED_TILE_SLOTS.map((slot, index) => [slot, columns[index].uuid]),
			) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>,
		});
		const offTile = calculatedColumn(
			uuid(),
			"Off-tile position",
			{ kind: "here" },
			{
				visibleInDetail: false,
			},
		);
		named.columns.push(offTile);
		named.listColumnOrder.push(offTile.uuid);
		named.detailColumnOrder.push(offTile.uuid);
		expect(columnsReadHere(named, "list")).toBe(false);

		const distant = uuid();
		const fixed = uuid();
		named.calculatedSorts = [
			{
				uuid: distant,
				priority: 0,
				direction: "asc",
				expression: { kind: "here" },
			},
			{
				uuid: fixed,
				priority: 1,
				direction: "asc",
				expression: term(literal("fixed")),
			},
		];
		named.savedNamedTileSortRows = [...Array<Uuid>(9).fill(distant), fixed];
		const options = {
			mediaOn: false,
			calculatedType: () => undefined,
			expressionText: () => "",
		};
		const native = caseListOrderPlan(named, [], options);
		expect(native.calculations.map(({ order }) => order)).toEqual([9, 10]);
		expect(
			workerCalculatedListSorts(named, native).map(({ sort }) => sort.uuid),
		).toEqual([fixed]);
		expect(
			columnsReadHere(named, "list", {
				...native,
				calculations: workerCalculatedListSorts(named, native),
			}),
		).toBe(false);
		const plainWorkerPlan = caseListOrderPlan(
			{ ...named, tile: undefined },
			[],
			options,
		);
		expect(columnsReadHere(named, "list", plainWorkerPlan)).toBe(true);
		// Adding a constant tiebreaker at the end does not move the two
		// existing calculations out of their original lexical rank boundary.
		named.columns[0].sort = { direction: "asc", priority: 2 };
		const withTiebreaker = caseListOrderPlan(named, [], options);
		expect(withTiebreaker.calculations.map(({ order }) => order)).toEqual([
			9, 10,
		]);
		expect(withTiebreaker.fields[0].rule?.order).toBe(11);
		expect(
			workerCalculatedListSorts(named, withTiebreaker).map(
				({ sort }) => sort.uuid,
			),
		).toEqual([fixed]);
	});

	it("reintroduces a saved named tile Sort by choice when the author moves it ahead", () => {
		const columns = NAMED_TILE_SLOTS.map((_, index) =>
			plainColumn(uuid(), "case_name", `Name ${index}`),
		);
		const age = plainColumn(uuid(), "age", "Age", {
			visibleInList: false,
			visibleInDetail: false,
			sort: { direction: "asc", priority: 0, label: "Age", menuPosition: 0 },
		});
		const zone = plainColumn(uuid(), "zone", "Zone", {
			visibleInList: false,
			visibleInDetail: false,
			sort: { direction: "desc", priority: 1, label: "Zone", menuPosition: 1 },
		});
		const named = config([...columns, age, zone], {
			...TILE,
			namedSlots: Object.fromEntries(
				NAMED_TILE_SLOTS.map((slot, index) => [slot, columns[index].uuid]),
			) as NonNullable<NonNullable<CaseListConfig["tile"]>["namedSlots"]>,
		});
		named.savedNamedTileSortRows = [age.uuid, age.uuid, zone.uuid];
		const options = {
			mediaOn: false,
			calculatedType: () => undefined,
			expressionText: () => "",
		};
		const original = caseListOrderPlan(named, [], options);
		expect(original.savedRows).toEqual([2, 2, 3]);
		age.sort = { direction: "asc", priority: 0, label: "Age", menuPosition: 1 };
		zone.sort = {
			direction: "desc",
			priority: 1,
			label: "Zone",
			menuPosition: 0,
		};
		const edited = caseListOrderPlan(named, [], options);
		expect(edited.savedRows).toBeUndefined();
		expect(edited.introductionOrders).toEqual([3]);
		expect(
			edited.carriers.map(({ rule }) => [rule.label?.text, rule.order]),
		).toEqual([
			["Zone", 3],
			["Age", 2],
		]);
	});

	it("follows what each screen shows", () => {
		const detailOnly = hereColumn({ visibleInList: false });
		expect(columnsReadHere(config([detailOnly]), "detail")).toBe(true);
		/* A list without a tile computes every column. */
		expect(columnsReadHere(config([detailOnly]), "list")).toBe(true);
		/* A tile list's Results never show a Details-only column. */
		expect(columnsReadHere(config([detailOnly], TILE), "list")).toBe(false);
		expect(
			columnsReadHere(
				config([hereColumn({ visibleInDetail: false })]),
				"detail",
			),
		).toBe(false);
	});
});
