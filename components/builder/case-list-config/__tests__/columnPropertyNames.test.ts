import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { expandDoc } from "@/lib/commcare/expander";
import { validateHqJson } from "@/lib/commcare/validator/hqJsonOracle";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type CaseType,
	type Column,
	calculatedColumn,
	columnSort,
	intervalColumn,
	linkColumn,
	plainColumn,
} from "@/lib/domain";
import { prop, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { columnCardSchemas } from "../columnEditorSchemas";
import { searchRequestProperties } from "../searchRequestProperties";
import {
	representedColumnProperties,
	seededColumnAddMutation,
	unrepresentedColumnProperties,
} from "../seeds";
import { canOrderSavedColumn } from "../sortPriority";
import { admittedWorkspace } from "./admittedWorkspace";

const unicode = "aΩprobe";
const native = "site_2-location";
const patient: CaseType = {
	name: "patient",
	properties: [unicode, "first.name", "_probe", native].map((name) => ({
		name,
		label: proseText(name),
	})),
};
const id = testUuid("location");

/** Expand the actual sort and column, including shapes the picker withholds. */
function sortedApp(column: Column) {
	return expandDoc(
		buildDoc({
			caseTypes: [patient],
			modules: [
				{
					name: "Patients",
					caseType: patient.name,
					caseListMenuItem: {},
					caseListConfig: {
						columns: [{ ...column, sort: columnSort("asc", 0) }],
						searchInputs: [],
					},
				},
			],
		}),
	);
}

describe("property fields and Default order", () => {
	it("offers only native names for new and repeat columns while Search keeps its own choices", () => {
		const context = { caseTypes: [patient], currentCaseType: patient.name };
		const offered = unrepresentedColumnProperties(caseListConfig([]), patient);
		expect(offered.map(({ name }) => name)).toEqual([native]);
		const saved = caseListConfig([
			{ field: unicode, header: "Other" },
			{ field: native, header: "Place" },
		]);
		expect(representedColumnProperties(saved, patient)).toEqual(offered);
		expect(
			searchRequestProperties([patient], [patient.name]).has(unicode),
		).toBe(true);
		const seed = columnCardSchemas.plain.defaultValue(context);
		if (!seed) throw new Error("Missing property column");
		expect(seed.field).toBe(native);
		expect(canOrderSavedColumn(seed, patient.properties)).toBe(true);
		const app = sortedApp(seed);
		expect(app.modules[0].case_details.short.sort_elements[0].field).toBe(
			native,
		);
		expect(validateHqJson(app)).toEqual([]);
	});

	it("keeps saved positional sorts without offering a raw property sort for the same name", () => {
		const columns = [
			plainColumn(id, unicode, "Location"),
			linkColumn(id, unicode, "Visit", "Open"),
			intervalColumn(id, unicode, "Time since", 7, "days", "always", ""),
			calculatedColumn(id, "Location", term(prop(patient.name, unicode))),
		];
		for (const column of columns) {
			const positional =
				column.kind === "calculated" || column.kind === "interval";
			expect(canOrderSavedColumn(column, patient.properties)).toBe(positional);
			const app = sortedApp(column);
			const short = app.modules[0].case_details.short;
			if (positional) {
				expect(short.columns[0].useXpathExpression).toBe(true);
				expect(short.sort_elements[0].field).toMatch(/^_cc_calculated_/);
				expect(validateHqJson(app)).toEqual([]);
			} else {
				expect(short.sort_elements[0].field).toBe(unicode);
				expect(validateHqJson(app).map(({ code }) => code)).toContain(
					"HQJSON_BAD_DETAIL_FIELD",
				);
			}
		}
	});
});

describe("translated fields ordered by distance", () => {
	function addDistance(name: string, link?: string) {
		const { doc, moduleUuid, config } = admittedWorkspace([patient]);
		doc.appSettings = { ...doc.appSettings, runsOnlyOn: "android" };
		const source = link
			? {
					...prop(patient.name, name, {
						kind: "ancestor",
						via: [{ identifier: link }],
					}),
					readReached: true as const,
				}
			: prop(patient.name, name);
		const column = {
			...calculatedColumn(id, "Place", term(source), {
				sort: columnSort("asc", 0, undefined, undefined, "distance"),
			}),
			texts: [{ uuid: testUuid("label"), label: "Home" }],
		};
		return mutationCommitVerdict(
			doc,
			[seededColumnAddMutation(moduleUuid, config, "list", column)],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
	}

	it.each([
		[native, undefined, native],
		[native, "site-2", `site-2/${native}`],
	] as const)(
		"emits a native distance key for %s via %s",
		(name, link, key) => {
			const result = addDistance(name, link);
			expect(result.ok ? [] : result.findings).toEqual([]);
			const app = expandDoc(result.nextDoc);
			expect(validateHqJson(app)).toEqual([]);
			const short = app.modules[0].case_details.short;
			expect(short.columns[1]).toMatchObject({
				field: key,
				useXpathExpression: false,
			});
			expect(short.sort_elements[0]).toMatchObject({
				field: key,
				type: "distance",
			});
		},
	);

	it.each([
		["first.name", undefined],
		["_probe", undefined],
		[unicode, undefined],
		[native, "site.2"],
		[native, "_site"],
		[native, "user"],
	] as const)(
		"refuses a non-native distance key for %s via %s",
		(name, link) => {
			const result = addDistance(name, link);
			expect(result.ok ? [] : result.findings).toContainEqual(
				expect.objectContaining({
					code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
					details: expect.objectContaining({ shape: "translated-labels" }),
				}),
			);
		},
	);
});
