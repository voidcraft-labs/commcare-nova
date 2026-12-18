import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import {
	mapLocationColumn,
	NAMED_TILE_SLOTS,
	NEW_APP_SETTINGS,
	namedTileSlotsSchema,
	overdueMarkerColumn,
	type Platform,
	plainColumn,
	proseText,
	tileCell,
} from "@/lib/domain";
import type { CaseRowWithCalculated } from "../engine/caseDataBindingTypes";

/** One saved point. Ordinary lists and custom tiles suppress its heading.
 * The named tile puts it in a text slot next to a labelled overdue marker. */
export function mapTileFixture(
	platform: Platform,
	layout: "named" | "custom" | "ordinary" | "grouped",
) {
	const location = mapLocationColumn(
		testUuid("topLeftText"),
		"location",
		"Location",
	);
	const due = overdueMarkerColumn(
		testUuid("topRightText"),
		"date_opened",
		"Due",
		7,
	);
	const columns =
		layout === "named"
			? NAMED_TILE_SLOTS.map((slot) => {
					if (slot === "topLeftText") return location;
					if (slot === "topRightText") return due;
					return plainColumn(testUuid(slot), "case_name", "Clinic");
				})
			: layout === "grouped"
				? [
						{ ...due, tile: tileCell(0, 0, 6, 1) },
						plainColumn(testUuid("header"), "external_id", "Reference", {
							tile: tileCell(6, 0, 6, 1, { androidOnly: true }),
						}),
						{ ...location, tile: tileCell(0, 1, 6, 1) },
						plainColumn(testUuid("member"), "case_name", "Clinic", {
							tile: tileCell(6, 1, 6, 1, { androidOnly: true }),
						}),
					]
				: [location, due].map((column, index) => ({
						...column,
						...(layout === "custom" && { tile: tileCell(0, index, 6, 1) }),
					}));
	const config = resolveCaseListConfig({
		columns,
		searchInputs: [],
		tile:
			layout === "named"
				? {
						namedSlots: namedTileSlotsSchema.parse(
							Object.fromEntries(
								NAMED_TILE_SLOTS.map((slot) => [slot, testUuid(slot)]),
							),
						),
					}
				: layout === "grouped"
					? { grouping: { identifier: "parent", headerRows: 1 } }
					: layout === "custom"
						? {}
						: undefined,
	});
	const doc = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: platform },
		caseTypes: [
			{
				name: "clinic",
				properties: [
					{
						name: "location",
						label: proseText("Location"),
						data_type: "geopoint",
					},
				],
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
	const row: CaseRowWithCalculated = {
		app_id: "clinics",
		case_id: "clinic-1",
		case_name: "Hilltop",
		case_type: "clinic",
		owner_id: null,
		status: "open",
		opened_on: new Date("2020-01-01T00:00:00Z"),
		modified_on: null,
		closed_on: null,
		external_id: "ref-1",
		parent_case_id: null,
		properties: { location: "1.25 2.75" },
		calculated: {},
	};
	return { doc, row, config };
}
