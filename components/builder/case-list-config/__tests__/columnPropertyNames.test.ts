import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	caseListConfig,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import { expandDoc } from "@/lib/commcare/expander";
import { validateHqJson } from "@/lib/commcare/validator/hqJsonOracle";
import {
	caseListOrderChoiceRefusal,
	mutationCommitVerdict,
} from "@/lib/doc/commitVerdicts";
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
import { proseTemplateText, proseText } from "@/lib/domain/prose";
import {
	type ColumnEditContext,
	canReuseColumnProperty,
	canSeedColumnKind,
	columnCardSchemas,
} from "../columnEditorSchemas";
import { searchRequestProperties } from "../searchRequestProperties";
import {
	columnPropertyIssue,
	representedColumnProperties,
	seedColumnForProperty,
	seededColumnAddMutation,
	unrepresentedColumnProperties,
} from "../seeds";
import { orderChoiceColumn, orderChoiceSources } from "../sortPriority";
import { admittedWorkspace, commitWorkspace } from "./admittedWorkspace";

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

/** Check the offered rule and expand the same candidate, including refusals. */
function sortedApp(column: Column, allowed: boolean) {
	const { doc, moduleUuid, config } = admittedWorkspace([patient]);
	const rule = { ...column, sort: columnSort("asc", 0) };
	const result = mutationCommitVerdict(
		doc,
		[seededColumnAddMutation(moduleUuid, config, "list", rule)],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	const refusal = caseListOrderChoiceRefusal(doc, moduleUuid, rule);
	expect(refusal === undefined).toBe(allowed);
	expect(result.ok).toBe(allowed);
	return expandDoc(result.nextDoc);
}

describe("property fields and Default order", () => {
	it("offers only native names for raw columns while Search keeps its own choices", () => {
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
		const app = sortedApp(seed, true);
		expect(app.modules[0].case_details.short.sort_elements[0].field).toBe(
			native,
		);
		expect(validateHqJson(app)).toEqual([]);
	});

	it.each([
		["link", "text"],
		["interval", "date"],
	] as const)(
		"offers a visible %s over an expression property",
		(kind, type) => {
			const property = {
				name: unicode,
				label: proseText("Value"),
				data_type: type,
			};
			const record = { name: patient.name, properties: [property] };
			const ctx: ColumnEditContext = {
				caseTypes: [record],
				currentCaseType: record.name,
			};
			expect(canSeedColumnKind(ctx, kind)).toBe(true);
			const seed = columnCardSchemas[kind].defaultValue(ctx);
			if (!seed) throw new Error("Missing expression field");
			expect(seed.field).toBe(unicode);
			expect(columnPropertyIssue(property, seed, ctx)).toBeUndefined();
			expect(canReuseColumnProperty(ctx, seed, property, "plain")).toBe(false);
			expect(canSeedColumnKind({ ...ctx, needsRawField: true }, kind)).toBe(
				false,
			);
			expect(
				canSeedColumnKind({ ...ctx, sort: columnSort("asc", 0) }, kind),
			).toBe(kind === "interval");
			const { doc, moduleUuid, config } = admittedWorkspace([record]);
			const app = expandDoc(
				commitWorkspace(doc, [
					seededColumnAddMutation(moduleUuid, config, "list", seed),
				]),
			);
			expect(app.modules[0].case_details.short.columns[1]).toMatchObject({
				field: expect.stringContaining(unicode),
				useXpathExpression: true,
			});
			expect(validateHqJson(app)).toEqual([]);
		},
	);

	it("limits an expression property to the platforms that can read it", () => {
		const property = { name: "aაprobe", label: proseText("Address") };
		const record = { ...patient, properties: [property] };
		const ctx = { caseTypes: [record], currentCaseType: record.name };
		expect(canSeedColumnKind(ctx, "link")).toBe(false);
		expect(columnPropertyIssue(property, { kind: "link" }, {})).toMatchObject({
			feature: "web-case-property-read",
			platform: "android",
		});
		expect(canSeedColumnKind({ ...ctx, platforms: ["web-apps"] }, "link")).toBe(
			true,
		);
	});

	it("creates and repeats a label expression property only where no raw field is needed", () => {
		const property = {
			name: unicode,
			label: proseText("Area"),
			data_type: "single_select" as const,
			options: [{ value: "north", label: proseText("North") }],
		};
		const record = { ...patient, properties: [property] };
		const { doc, moduleUuid, config } = admittedWorkspace([record]);
		expect(unrepresentedColumnProperties(config, record)).toEqual([property]);
		expect(
			unrepresentedColumnProperties(config, record, { needsRawField: true }),
		).toEqual([]);
		const seed = seedColumnForProperty(property, proseTemplateText, {
			visibleInDetail: false,
		});
		const next = commitWorkspace(doc, [
			seededColumnAddMutation(moduleUuid, config, "list", seed),
		]);
		const saved = next.modules[moduleUuid].caseListConfig;
		if (!saved) throw new Error("Missing list");
		expect(representedColumnProperties(saved, record)).toEqual([property]);
		expect(validateHqJson(expandDoc(next))).toEqual([]);
	});

	it("offers linked labels when only the parent holds the choice property", () => {
		const child: CaseType = {
			name: "visit",
			parent_type: patient.name,
			properties: [],
		};
		const parent: CaseType = {
			name: patient.name,
			properties: [
				{
					name: unicode,
					label: proseText("Area"),
					data_type: "single_select",
					options: [{ value: "north", label: proseText("North") }],
				},
			],
		};
		const linked = plainColumn(id, unicode, "Area", {
			via: [{ identifier: "parent" }],
		});
		const property = parent.properties[0];
		expect(
			columnPropertyIssue(property, linked, {}, linked.via),
		).toBeUndefined();
		expect(
			columnPropertyIssue(
				property,
				linked,
				{ searchIsEffective: true },
				linked.via,
			),
		).toBe("field");
		expect(
			columnPropertyIssue(
				property,
				{ ...linked, showChoice: "saved-value" },
				{},
				linked.via,
			),
		).toBe("field");
		const { doc, moduleUuid, config } = admittedWorkspace(
			[child, parent],
			resolveCaseListConfig({ columns: [linked], searchInputs: [] }),
		);
		const { saved } = orderChoiceSources(config.columns, child);
		expect(saved).toEqual([linked]);
		const sort = columnSort("asc", 0);
		const choice = { ...orderChoiceColumn(saved[0], false), sort };
		expect(caseListOrderChoiceRefusal(doc, moduleUuid, choice)).toBeUndefined();
		const app = expandDoc(
			commitWorkspace(doc, [
				{ kind: "updateColumn", moduleUuid, uuid: id, sortPatch: sort },
			]),
		);
		const short = app.modules[0].case_details.short;
		expect(short.columns[0]).toMatchObject({
			format: "translatable-enum",
			useXpathExpression: true,
		});
		expect(short.sort_elements[0].field).toBe("_cc_calculated_0");
		expect(validateHqJson(app)).toEqual([]);
	});

	it("keeps saved positional sorts and refuses a raw property sort for the same name", () => {
		const columns = [
			plainColumn(id, unicode, "Location"),
			linkColumn(id, unicode, "Visit", "Open"),
			intervalColumn(id, unicode, "Time since", 7, "days", "always", ""),
			calculatedColumn(id, "Location", term(prop(patient.name, unicode))),
		];
		for (const column of columns) {
			const positional =
				column.kind === "calculated" || column.kind === "interval";
			const app = sortedApp(column, positional);
			const short = app.modules[0].case_details.short;
			if (positional) {
				expect(short.columns[1].useXpathExpression).toBe(true);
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
