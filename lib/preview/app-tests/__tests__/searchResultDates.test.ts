import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import {
	type BlueprintDoc,
	calculatedColumn,
	NEW_APP_SETTINGS,
	type Platform,
	plainColumn,
	simpleSearchInputDef,
} from "@/lib/domain";
import { prop, term } from "@/lib/domain/expression";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import { mapTileFixture } from "../../__tests__/caseMapTileFixture";
import { columnDeviceText } from "../../engine/caseListFilterFields";
import { previewLookupData } from "../../engine/lookupEvaluation";
import { searchedReading } from "../../engine/serverSearchRead";
import { previewPlatformRules } from "../../platform";
import { appTestCellProjector } from "../details";

function contextFor(doc: BlueprintDoc, platform: Platform) {
	return {
		doc,
		language: effectiveAppLocalization(doc.localization).defaultLanguage,
		rules: previewPlatformRules(platform),
		lookup: previewLookupData({
			projectRevision: "dates",
			definitions: [],
			rowsByTable: new Map(),
		}),
	};
}

it("keeps the modification day or XML timestamp in a raw named tile slot and Quick Filter", () => {
	const fixture = mapTileFixture("web-apps", "named");
	const owner = fixture.doc.moduleOrder[0];
	const uuid = testUuid("topLeftText");
	const calculation = calculatedColumn(
		uuid,
		"Changed",
		term(prop("clinic", "last_modified")),
	);
	const doc = editDoc(fixture.doc, (draft) => {
		const menu = draft.modules[owner];
		const config = menu.caseListConfig;
		if (!config?.tile?.namedSlots) throw new Error("Missing named tile");
		config.tile.rawSlots = ["topLeftText"];
		config.tile.persistOnForms = true;
		config.columns[config.columns.findIndex((column) => column.uuid === uuid)] =
			calculation;
		config.searchInputs.push(
			simpleSearchInputDef(
				testUuid("name"),
				"name",
				"Name",
				"text",
				"case_name",
			),
		);
		menu.caseSearchConfig = {};
	});
	const xml = editDoc(doc, (draft) => {
		draft.appSettings.searchResultMode = "unindexed";
	});
	const modified = new Date("2026-09-30T06:57:00.123Z");
	const timestamp = "2026-09-30T06:57:00.123000Z";
	const previousZone = process.env.TZ;
	try {
		process.env.TZ = "America/Los_Angeles";
		for (const [source, held, expected] of [
			[doc, new Date("2026-09-30T00:00:00Z"), "2026-09-30"],
			[xml, timestamp, timestamp],
		] as const) {
			const context = contextFor(source, "web-apps");
			const row = {
				...fixture.row,
				modified_on: modified,
				calculated: { [uuid]: held },
			};
			for (const surface of ["list", "persistent"] as const) {
				const project = appTestCellProjector(
					context,
					owner,
					surface,
					searchedReading(true),
					surface === "list",
				);
				expect(project(row).find((cell) => cell.uuid === uuid)?.text).toBe(
					expected,
				);
				if (surface === "list") {
					expect(
						columnDeviceText(
							calculation,
							row,
							project.display,
							() => undefined,
						),
					).toBe(expected);
				}
			}
		}
	} finally {
		if (previousZone === undefined) delete process.env.TZ;
		else process.env.TZ = previousZone;
	}
});

it.each([
	["web-apps", undefined, true],
	["web-apps", "unindexed", false],
	["web-apps", "indexing-unavailable", false],
	["android", undefined, false],
] as const)(
	"shows the modification date held by %s Results (mode %s) in the list and Details",
	(platform, searchResultMode, indexed) => {
		const calculation = calculatedColumn(
			testUuid("changed"),
			"Changed",
			term(prop("patient", "last_modified")),
		);
		const doc = buildDoc({
			appSettings: {
				...NEW_APP_SETTINGS,
				runsOnlyOn: platform,
				searchResultMode,
			},
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseSearchConfig: {},
					caseListConfig: {
						columns: [
							plainColumn(testUuid("modified"), "last_modified", "Modified"),
							calculation,
						],
						searchInputs: [
							simpleSearchInputDef(
								testUuid("name"),
								"name",
								"Name",
								"text",
								"case_name",
							),
						],
					},
				},
			],
		});
		const context = contextFor(doc, platform);
		const modified = new Date("2026-09-30T06:57:00.123Z");
		const timestamp = "2026-09-30T06:57:00.123000Z";
		const day = new Date("2026-09-30T00:00:00Z");
		for (const surface of ["list", "detail"] as const) {
			const cells = appTestCellProjector(
				context,
				doc.moduleOrder[0],
				surface,
				searchedReading(true),
				true,
			)({
				app_id: "app",
				case_type: "patient",
				case_id: "record",
				case_name: "Ada",
				owner_id: null,
				status: "open",
				opened_on: null,
				modified_on: modified,
				closed_on: null,
				external_id: null,
				parent_case_id: null,
				properties: {},
				calculated: { [calculation.uuid]: indexed ? day : timestamp },
			});
			expect(cells[0].text).toBe(indexed ? "2026-09-30" : timestamp);
			expect(cells[1].text).toBe(
				indexed
					? day.toLocaleDateString(undefined, {
							year: "numeric",
							month: "long",
							day: "numeric",
							timeZone: "UTC",
						})
					: modified.toLocaleString(undefined, {
							year: "numeric",
							month: "long",
							day: "numeric",
							hour: "numeric",
							minute: "2-digit",
						}),
			);
		}
	},
);
