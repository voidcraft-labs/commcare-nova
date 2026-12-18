/**
 * Parity of the platform table and the gate.
 *
 * Contract: for every feature a declaration can refuse and every
 * declaration, the validator refuses a document holding one use exactly
 * when `platformRefusal` says the declaration refuses the feature, with the
 * same feature and platform: a structural feature as
 * `PLATFORM_FEATURE_UNAVAILABLE`, an expression leaf under its slot's own
 * code with the checker's `platform-unavailable`. `contentRunsOn` reads the
 * content alone, whatever the declaration, and the detector finds exactly the
 * planted use. So a detector that misses a use the gate should refuse (or the
 * reverse), a declaration read two ways, and a checker leaf that drifts from
 * the table each fail here; the builder's offering reads `platformRefusal`
 * too, so it cannot offer what the gate refuses.
 *
 * The Connect fixture holds `connect-location-capture` beside `connect-app`,
 * so no declaration that includes Web Apps admits a Connect app that records
 * its forms' location.
 */

import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	contentRunsOn,
	declaredPlatforms,
	intervalColumn,
	linkColumn,
	NEW_APP_SETTINGS,
	PLATFORM_FEATURE_IDS,
	PLATFORMS,
	type Platform,
	plainColumn,
	platformFeatureUses,
	platformRefusal,
	simpleSearchInputDef,
	unavailablePlatform,
} from "@/lib/domain";
import {
	PLATFORM_FEATURE_FIXTURES,
	plantedUse,
} from "@/lib/domain/__tests__/platformFeatureFixtures";
import { eq, literal, prop } from "@/lib/domain/expression";
import { runValidation } from "../runner";

const REFUSABLE = PLATFORM_FEATURE_IDS.filter(
	(id) => unavailablePlatform(id, PLATFORMS) !== undefined,
);
const DECLARATIONS = [undefined, "web-apps", "android"] as const;

function declared(doc: BlueprintDoc, runsOnlyOn: Platform | undefined) {
	return produce(doc, (draft) => {
		draft.appSettings = {
			...NEW_APP_SETTINGS,
			showSavedForms: doc.appSettings.showSavedForms,
			showIncompleteForms: doc.appSettings.showIncompleteForms,
			...(runsOnlyOn === undefined ? {} : { runsOnlyOn }),
		};
	});
}

describe.each(REFUSABLE)("%s", (feature) => {
	const fixture = PLATFORM_FEATURE_FIXTURES[feature];
	for (const runsOnlyOn of DECLARATIONS)
		it(`is refused exactly where the table refuses it, declaring ${runsOnlyOn ?? "both"}`, () => {
			const doc = declared(fixture.with(), runsOnlyOn);
			const expected = platformRefusal(feature, declaredPlatforms(doc));
			const found = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)
				.filter((error) => error.details?.feature === feature)
				.map((error) => ({
					structural: error.code === "PLATFORM_FEATURE_UNAVAILABLE",
					reason: error.details?.checkReason,
					feature: error.details?.feature,
					platform: error.details?.platform,
				}));
			const planted = plantedUse(fixture, doc);
			const structural = planted.site.kind === "slot";
			expect(found).toEqual(
				expected === undefined
					? []
					: [
							{
								structural,
								reason: structural ? undefined : "platform-unavailable",
								feature: expected.feature,
								platform: expected.platform,
							},
						],
			);
			const blocked = unavailablePlatform(feature, PLATFORMS);
			expect(contentRunsOn(doc)).toEqual(
				PLATFORMS.filter((platform) => platform !== blocked),
			);
			expect(
				platformFeatureUses(doc, { features: new Set([feature]) }),
			).toEqual([planted]);
		});
});

describe("case property names read by a form's choices", () => {
	const webName = "aაprobe";
	const sharedName = "aΩprobe";

	function choices(property: string) {
		const list = caseListConfig([{ field: "case_name", header: "Name" }]);
		list.searchInputs = [
			simpleSearchInputDef(
				testUuid("name"),
				"name",
				"Name",
				"text",
				"case_name",
			),
		];
		list.searchCondition = eq(prop("patient", webName), literal("x"));
		const cases = { kind: "cases", caseType: "patient" };
		const fields = [
			f({
				kind: "single_select",
				id: "patient",
				optionsSource: { ...cases, labelProperty: property },
			}),
			f({
				kind: "multi_select",
				id: "others",
				optionsSource: {
					...cases,
					labelProperty: "case_name",
					sortProperty: property,
				},
			}),
			f({
				kind: "single_select",
				id: "restored",
				optionsSource: {
					kind: "available-cases",
					labelProperty: property,
					sortProperty: property,
					propertyMatch: {
						property,
						text: webName,
						alternateProperty: `${property}_other`,
						alternateText: webName,
					},
				},
			}),
		];
		return buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: webName, label: "Region", data_type: "text" },
						{ name: sharedName, label: "Area", data_type: "text" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: list,
					caseSearchConfig: {},
					forms: [{ name: "Visit", type: "followup", fields }],
				},
			],
		});
	}

	it("keeps server Search keys and literal match values available on both platforms", () => {
		const doc = choices(sharedName);
		expect(contentRunsOn(doc)).toEqual(PLATFORMS);
		expect(
			runValidation(declared(doc, undefined), LOOKUP_CONTEXT_UNAVAILABLE),
		).toEqual([]);
	});

	it("refuses each name the worker cannot parse when the app includes Android", () => {
		const doc = choices(webName);
		expect(contentRunsOn(doc)).toEqual(["web-apps"]);
		expect(
			runValidation(declared(doc, "web-apps"), LOOKUP_CONTEXT_UNAVAILABLE),
		).toEqual([]);
		for (const declaration of [undefined, "android"] as const) {
			const findings = runValidation(
				declared(doc, declaration),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(findings).toMatchObject(
				[
					["patient", "labelProperty"],
					["others", "sortProperty"],
					["restored", "labelProperty"],
					["restored", "sortProperty"],
					["restored", "propertyMatch.property"],
					["restored", "propertyMatch.alternateProperty"],
				].map(([fieldId, slot]) => ({
					code: "PLATFORM_FEATURE_UNAVAILABLE",
					location: { fieldId },
					details: {
						feature: "web-case-property-read",
						platform: "android",
						slot: `optionsSource.${slot}`,
					},
				})),
			);
		}
	});
});

describe("column property names", () => {
	function columnDoc(property: string) {
		const date = `${property}_date`;
		const area = `${property}_area`;
		const archive = `${property}_archive`;
		const columns = [
			plainColumn(testUuid("name"), "case_name", "Name"),
			linkColumn(testUuid("link"), property, "Website", "Open"),
			intervalColumn(testUuid("due"), date, "Due", 7, "days", "flag", "Late", {
				visibleInList: false,
				notOnList: true,
			}),
			plainColumn(testUuid("area"), area, "Area"),
			linkColumn(testUuid("hidden"), archive, "Archive", "Open", {
				visibleInList: false,
				notOnList: true,
				visibleInDetail: false,
			}),
		];
		return buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: property, label: "Website", data_type: "text" },
						{ name: date, label: "Visit date", data_type: "date" },
						{
							name: area,
							label: "Area",
							data_type: "single_select",
							options: [{ value: "north", label: "North" }],
						},
						{ name: archive, label: "Archive", data_type: "text" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: { columns, searchInputs: [] },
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
	}

	it("allows names that both platforms can read", () => {
		const doc = columnDoc("aΩprobe");
		expect(contentRunsOn(doc)).toEqual(PLATFORMS);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("checks links, intervals and option labels even on a hidden column", () => {
		const doc = columnDoc("aაprobe");
		expect(contentRunsOn(doc)).toEqual(["web-apps"]);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		for (const declaration of [undefined, "android"] as const)
			expect(
				runValidation(declared(doc, declaration), LOOKUP_CONTEXT_UNAVAILABLE),
			).toMatchObject(
				["link", "due", "area", "hidden"].map((id, index) => ({
					code: "PLATFORM_FEATURE_UNAVAILABLE",
					details: {
						feature: "web-case-property-read",
						platform: "android",
						columnUuid: testUuid(id),
						slot: `caseListConfig.columns[${index + 1}].field`,
					},
				})),
			);
	});
});

describe("the search workflow's rows", () => {
	it("refuses list first in Web Apps and keeps the platform-specific Search routes", () => {
		expect(unavailablePlatform("list-first", PLATFORMS)).toBe("web-apps");
		expect(unavailablePlatform("forms-read-search", PLATFORMS)).toBeUndefined();
		expect(
			unavailablePlatform("register-after-empty-search", PLATFORMS),
		).toBeUndefined();
		expect(REFUSABLE).not.toContain("search-first");
	});

	/** Search first reads ignored on Android, never unavailable, so the menu
	 *  that holds it is admitted on every declaration. */
	for (const runsOnlyOn of DECLARATIONS)
		it(`admits a menu that searches first, declaring ${runsOnlyOn ?? "both"}`, () => {
			const doc = declared(
				PLATFORM_FEATURE_FIXTURES["search-first"].with(),
				runsOnlyOn,
			);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		});
});
