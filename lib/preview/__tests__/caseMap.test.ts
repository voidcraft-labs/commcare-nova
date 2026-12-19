import { describe, expect, it } from "vitest";
import { buildDoc, resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import {
	type Column,
	columnSort,
	makeTranslationUnitId,
	mapLayerColumn,
	mapLocationColumn,
	NAMED_TILE_SLOTS,
	type NamedTileSlot,
	namedTileSlotsSchema,
	plainColumn,
	proseText,
	tileCell,
} from "@/lib/domain";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { asUuid } from "@/lib/domain/uuid";
import {
	caseMapRows,
	projectCaseMap,
	workerMapFields,
	workerMapOffered,
} from "../caseMap";
import type { CaseRowWithCalculated } from "../engine/caseDataBindingTypes";
import { previewWorkerCaseListOrderPlan } from "../engine/caseListOrder";
import { projectWorkerColumn } from "../workerModule";

const id = (index: number) =>
	asUuid(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
const sources = {
	locations: [id(1), id(2)],
	layers: {
		boundary: [id(3)],
		"boundary-color": [id(4)],
		points: [id(5)],
		"point-colors": [id(6)],
	},
};
const values = new Map([
	[id(1), ""],
	[id(2), "12 24 5 8"],
	[id(3), "12 24 15 24 15 20"],
	[id(4), "#80CBA018"],
	[id(5), "12 24 14 22"],
	[id(6), "#AA2211,blue"],
]);
const read = (key: ReturnType<typeof id>) => values.get(key) ?? "";

const clinic: CaseRowWithCalculated = {
	app_id: "map",
	case_id: "clinic",
	case_type: "clinic",
	case_name: "Hilltop",
	status: "open",
	owner_id: "worker",
	parent_case_id: null,
	external_id: null,
	opened_on: null,
	modified_on: null,
	closed_on: null,
	calculated: {},
	properties: {
		location: "1.25 2.75",
		entrance: "3 4",
		points: "5 6 7 8",
		colors: "red,blue",
		boundary: "1 2 3 4 5 6",
		color: "green",
	},
};

function namedMap(
	positions: Partial<Record<NamedTileSlot, Column>>,
	options: {
		rawSlots?: NamedTileSlot[];
		additional?: Column[];
		wording?: Map<string, string>;
	} = {},
) {
	const fields = NAMED_TILE_SLOTS.map(
		(slot, index) =>
			positions[slot] ?? plainColumn(id(index + 20), "case_name", slot),
	);
	const config = resolveCaseListConfig({
		// Stored in reverse to distinguish template order from column order.
		columns: [...fields, ...(options.additional ?? [])].reverse(),
		tile: {
			namedSlots: namedTileSlotsSchema.parse(
				Object.fromEntries(
					NAMED_TILE_SLOTS.map((slot, index) => [slot, fields[index].uuid]),
				),
			),
			rawSlots: options.rawSlots,
		},
		searchInputs: [],
	});
	const doc = buildDoc({
		caseTypes: [
			{
				name: "clinic",
				properties: Object.keys(clinic.properties).map((name) => ({
					name,
					label: proseText(name),
				})),
			},
		],
		modules: [
			{
				name: "Clinics",
				caseType: "clinic",
				caseListMenuItem: {},
				caseListConfig: config,
			},
		],
	});
	const plan = previewWorkerCaseListOrderPlan(
		doc.modules[doc.moduleOrder[0]],
		doc,
		config,
	);
	return workerMapFields(
		config.columns.map((column) =>
			projectWorkerColumn(column, false, false, options.wording ?? new Map()),
		),
		plan,
	);
}

function geometry(
	fields: ReturnType<typeof workerMapFields>,
	platform: "android" | "web-apps",
) {
	return caseMapRows(platform, fields, [clinic], { reading: "casedb" })[0]
		.geometry;
}

describe("case maps in the worker app", () => {
	it("reads the translated named text slot including the space after a blank heading", () => {
		const location = mapLocationColumn(id(1), "location", "Location");
		const text = namedMap({ topLeftText: location });
		for (const platform of ["web-apps", "android"] as const) {
			const point = geometry(text, platform);
			expect(point.location).toBeUndefined();
			expect(point.invalid).toBe(true);
		}
		const header = makeTranslationUnitId("column", location.uuid, "header");
		const blank = namedMap(
			{ topLeftText: location },
			{
				wording: new Map([
					[generatedWordingId(location.uuid, "caseRows", header), ""],
				]),
			},
		);
		// JavaScript accepts the two leading Unicode spaces. Core's
		// Double.parseDouble rejects them even without visible wording.
		expect(geometry(blank, "web-apps").location).toEqual({
			lat: 1.25,
			lng: 2.75,
		});
		expect(geometry(blank, "android").invalid).toBe(true);
	});
	it("checks named addresses in physical slot order and only Android tries a later image slot", () => {
		const fields = namedMap({
			topLeftText: mapLocationColumn(id(1), "location", "Location"),
			topRightImage: mapLocationColumn(id(2), "entrance", "Entrance"),
		});
		expect(geometry(fields, "web-apps").location).toBeUndefined();
		expect(geometry(fields, "android")).toMatchObject({
			invalid: true,
			location: { lat: 3, lng: 4 },
		});
	});
	it("uses the address appended for the implicit sort even without a named slot", () => {
		const fields = namedMap(
			{ topLeftText: mapLocationColumn(id(1), "location", "Location") },
			{
				rawSlots: ["topLeftText"],
				// Stored first, this supplies the default order.
				additional: [mapLocationColumn(id(2), "entrance", "Entrance")],
			},
		);
		expect(fields.locations).toEqual([id(2)]);
		for (const platform of ["web-apps", "android"] as const)
			expect(geometry(fields, platform).location).toEqual({ lat: 3, lng: 4 });
	});
	it("does not offer a named map for an invisible slot or an unplaced address", () => {
		const fields = namedMap(
			{
				topLeftText: mapLocationColumn(id(1), "location", "Location"),
				topRightText: plainColumn(id(3), "case_name", "Name", {
					sort: columnSort("asc", 0),
				}),
			},
			{
				rawSlots: ["topLeftText"],
				additional: [mapLocationColumn(id(2), "entrance", "Entrance")],
			},
		);
		expect(fields.locations).toEqual([]);
	});
	it("uses an image slot's address but skips the named template's unrecognized layer formats", () => {
		const fields = namedMap({
			topLeftImage: mapLocationColumn(id(1), "location", "Location"),
			topLeftText: mapLayerColumn(id(2), "points", "Visits", "points"),
			topRightImage: mapLayerColumn(id(3), "colors", "Colors", "point-colors"),
			middleLeftImage: mapLayerColumn(id(4), "boundary", "Region", "boundary"),
			middleLeftText: mapLayerColumn(id(5), "color", "Color", "boundary-color"),
		});
		for (const platform of ["web-apps", "android"] as const)
			expect(geometry(fields, platform)).toMatchObject({
				location: { lat: 1.25, lng: 2.75 },
				invalid: false,
				boundary: [],
				boundaryColor: "#ffffff",
				points: [],
				pointColors: [],
			});
	});
	it("keeps ordinary layer values for custom tiles and fields appended after the named slots", () => {
		const point = mapLocationColumn(id(1), "location", "Location", {
			tile: tileCell(0, 0, 1, 1),
		});
		const layer = mapLayerColumn(id(2), "points", "Visits", "points", {
			sort: columnSort("asc", 0),
		});
		const custom = workerMapFields(
			[point, { ...layer, tile: tileCell(1, 0, 1, 1) }],
			undefined,
		);
		const named = namedMap(
			{ topLeftImage: mapLocationColumn(id(1), "location", "Location") },
			{
				additional: [layer],
			},
		);
		for (const fields of [custom, named])
			expect(geometry(fields, "android")).toMatchObject({
				location: { lat: 1.25, lng: 2.75 },
				invalid: false,
				points: [
					{ lat: 5, lng: 6 },
					{ lat: 7, lng: 8 },
				],
			});
	});
	it("offers a Web Apps map only for a confirmed destination and a populated list with a location", () => {
		expect(workerMapOffered("web-apps", true, true, true)).toBe(true);
		for (const confirmed of [null, undefined, false])
			expect(workerMapOffered("web-apps", true, true, confirmed)).toBe(false);
		expect(workerMapOffered("android", true, true, undefined)).toBe(true);
		expect(workerMapOffered("web-apps", true, false, true)).toBe(false);
		expect(workerMapOffered("android", false, true, true)).toBe(false);
	});
	it("keeps a blank first Web Apps location while Android finds the next saved location and draws its layers", () => {
		const web = projectCaseMap("web-apps", sources, read);
		expect(web.location).toBeUndefined();
		expect(web).toMatchObject({ boundary: [], points: [] });
		expect(projectCaseMap("android", sources, read)).toMatchObject({
			location: { lat: 12, lng: 24 },
			boundary: [
				{ lat: 12, lng: 24 },
				{ lat: 15, lng: 24 },
				{ lat: 15, lng: 20 },
				{ lat: 12, lng: 24 },
			],
			boundaryColor: "#CBA018",
			points: [
				{ lat: 12, lng: 24 },
				{ lat: 14, lng: 22 },
			],
			pointColors: ["#AA2211", "#0000ff"],
			invalid: false,
		});
	});
	it("keeps usable Android sources after malformed coordinates and falls back to white when the number of colors differs", () => {
		const readChanged = (key: ReturnType<typeof id>) =>
			key === id(1) ? "bad" : key === id(6) ? "red" : read(key);
		expect(projectCaseMap("android", sources, readChanged)).toMatchObject({
			location: { lat: 12, lng: 24 },
			invalid: true,
			pointColors: [],
		});
	});
});
