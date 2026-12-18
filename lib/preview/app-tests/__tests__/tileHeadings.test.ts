import { expect, it } from "vitest";
import { type PlatformFeatureId, platformFeatureUses } from "@/lib/domain";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import { mapTileFixture } from "../../__tests__/caseMapTileFixture";
import { previewLookupData } from "../../engine/lookupEvaluation";
import { searchedReading } from "../../engine/serverSearchRead";
import { previewPlatformRules } from "../../platform";
import { appTestCellProjector } from "../details";

function listProjection(
	layout: "named" | "ordinary" | "custom" | "grouped",
	surface: "list" | "persistent",
	platform: "web-apps" | "android" = "web-apps",
) {
	const { doc, row } = mapTileFixture(platform, layout);
	const project = appTestCellProjector(
		{
			doc,
			language: effectiveAppLocalization(doc.localization).defaultLanguage,
			rules: previewPlatformRules(platform),
			lookup: previewLookupData({
				projectRevision: "map",
				definitions: [],
				rowsByTable: new Map(),
			}),
		},
		doc.moduleOrder[0],
		surface,
		searchedReading(false),
	);
	return project(row);
}

it("reports named location and overdue headings in app test rows and persistent tiles", () => {
	for (const surface of ["list", "persistent"] as const) {
		const cells = listProjection("named", surface);
		expect(cells.find(({ format }) => format === "map-location")).toMatchObject(
			{
				label: "Location",
				text: "1.25 2.75",
			},
		);
		expect(
			cells.find(({ format }) => format === "overdue-marker"),
		).toMatchObject({
			label: "Due",
			text: "*",
		});
	}
	const ordinary = listProjection("ordinary", "list");
	expect(ordinary).toMatchObject([{ format: "overdue-marker", label: "" }]);
});

it("shows a custom tile location only in Android results and above Android forms", () => {
	for (const surface of ["list", "persistent"] as const) {
		expect(listProjection("custom", surface)).toMatchObject([
			{ format: "overdue-marker" },
		]);
		expect(listProjection("custom", surface, "android")).toMatchObject([
			{ format: "map-location", text: "1.25 2.75" },
			{ format: "overdue-marker" },
		]);
	}
});

it("shows raw locations and Search Only values in each Web Apps group member but not the heading or pinned tile", () => {
	expect(listProjection("grouped", "list")).toMatchObject([
		{ format: "overdue-marker" },
		{ format: "map-location", text: "1.25 2.75" },
		{ format: "plain", text: "Hilltop" },
	]);
	expect(listProjection("grouped", "persistent")).toMatchObject([
		{ format: "overdue-marker" },
	]);
	expect(listProjection("grouped", "list", "android")).toMatchObject([
		{ format: "overdue-marker" },
		{ format: "plain", text: "ref-1" },
		{ format: "map-location", text: "1.25 2.75" },
		{ format: "plain", text: "Hilltop" },
	]);
});

it("reserves the Android-only location disclosure for a custom tile", () => {
	const uses = (layout: "named" | "custom") =>
		platformFeatureUses(mapTileFixture("web-apps", layout).doc, {
			features: new Set<PlatformFeatureId>(["raw-custom-tile-field"]),
		});
	expect(uses("named")).toEqual([]);
	expect(uses("custom")).toHaveLength(1);
});
