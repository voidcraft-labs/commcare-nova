// The two emitters hold to the order plan. One admitted document goes
// through `expandDoc` and the local compiler as an export does, with a media
// manifest; for each field the HQ JSON's column and sort element and the
// local suite's `<sort>` are read from the emitted JSON and the parsed suite,
// never by pattern, and compared with the plan the readers build. That HQ's
// build then joins each element as the plan says is proof 3's, on
// `targeted-attribute-columns`.

import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	resolveCaseListConfig,
	workerPropertyUuid,
} from "@/lib/__tests__/docHelpers";
import type { HqApplication } from "@/lib/commcare";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import { moduleCaseListOrderPlan } from "@/lib/commcare/suite/case-list/orderPlanOptions";
import { hqColumnFieldText } from "@/lib/commcare/suite/wire";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CaseListConfig,
	type CaseListOrderPlan,
	type CaseListOrderRule,
	type Column,
	calculatedColumn,
	columnSort,
	dateColumn,
	effectiveCaseTypes,
	effectiveWorkerCaseType,
	idMappingColumn,
	idMappingEntry,
	imageMapColumn,
	imageMapEntry,
	linkColumn,
	plainColumn,
	printProseTemplate,
	proseText,
	tileCell,
} from "@/lib/domain";
import { prop, term } from "@/lib/domain/expression";
import {
	caseListFilterContext,
	caseListFilterFields,
} from "@/lib/preview/engine/caseListFilterFields";
import { previewCaseListOrderPlan } from "@/lib/preview/engine/caseListOrder";
import { relatedColumnProperties } from "@/lib/preview/localizedCaseProperties";
import { mediaIds, mediaManifest } from "./mediaWireFixtures";
import { TEST_RUNTIME_TARGET } from "./runtimeTargetFixture";
import { readXmlEvidence, type XmlEvidence, xmlChildren } from "./xmlEvidence";
import { xpathEvidence } from "./xpathEvidence";

const id = (name: string) => testUuid(`order-parity-${name}`);
const HIDDEN = { visibleInList: false } as const;
const ZONE = term(prop("client", "zone"));

/** One list per menu: the two equal-text joins an admitted document can
 *  hold, a list whose first field is hidden, an unsorted list, the two menus
 *  of `targeted-shared-property-sort` (a hidden order column joining a shown
 *  column over one property, and an image map carrying the rule beside a
 *  hidden plain column over its property), and the attribute-backed columns
 *  over `owner_id` and `status`, shown and hidden. */
const LISTS: Record<string, CaseListConfig> = {
	"Record order": resolveCaseListConfig({
		columns: [
			plainColumn(id("name"), "case_name", "Name"),
			plainColumn(id("record"), "case_id", "Record ID"),
			plainColumn(id("order"), "case_id", "Record order", {
				...HIDDEN,
				sort: { direction: "asc", priority: 0 },
			}),
		],
		searchInputs: [],
	}),
	"Zone copies": resolveCaseListConfig({
		columns: [
			calculatedColumn(id("zone-1"), "Zone", ZONE),
			calculatedColumn(id("zone-2"), "Zone again", ZONE, {
				sort: { direction: "desc", priority: 0 },
			}),
			plainColumn(id("age"), "age", "Age", {
				sort: { direction: "asc", priority: 1 },
			}),
		],
		searchInputs: [],
	}),
	"Hidden first": resolveCaseListConfig({
		columns: [
			plainColumn(id("level-hidden"), "level", "Level", HIDDEN),
			dateColumn(id("visited"), "visit_date", "Visited", "%Y-%m-%d"),
			plainColumn(id("level"), "level", "Level label"),
		],
		searchInputs: [],
	}),
	Unsorted: resolveCaseListConfig({
		columns: [
			idMappingColumn(id("zone-name"), "zone", "Zone name", [
				idMappingEntry("2", "North"),
				idMappingEntry("10", "South"),
			]),
			plainColumn(id("name-2"), "case_name", "Name"),
		],
		searchInputs: [],
	}),
	"Shared phone": resolveCaseListConfig({
		columns: [
			plainColumn(id("phone-name"), "case_name", "Name"),
			plainColumn(id("phone"), "phone", "Phone"),
			plainColumn(id("phone-order"), "phone", "Phone order", {
				...HIDDEN,
				sort: { direction: "asc", priority: 0 },
			}),
		],
		searchInputs: [],
	}),
	"Shared code": resolveCaseListConfig({
		columns: [
			plainColumn(id("code-name"), "case_name", "Name"),
			imageMapColumn(
				id("code-image"),
				"code",
				"Code",
				[
					imageMapEntry("alpha", mediaIds.label),
					imageMapEntry("bravo", mediaIds.label),
				],
				{ sort: { direction: "asc", priority: 0 } },
			),
			plainColumn(id("code-order"), "code", "Code order", HIDDEN),
		],
		searchInputs: [],
	}),
	"Detail only": resolveCaseListConfig({
		columns: [
			plainColumn(id("detail-name"), "case_name", "Name"),
			plainColumn(id("detail-phone"), "phone", "Phone", {
				visibleInList: false,
				notOnList: true,
			}),
		],
		searchInputs: [],
	}),
	"Blanks against direction": resolveCaseListConfig({
		columns: [
			plainColumn(id("blanks-name"), "case_name", "Name", {
				sort: columnSort("asc", 0, "last"),
			}),
			plainColumn(id("blanks-age"), "age", "Age", {
				sort: columnSort("desc", 1, "first"),
			}),
		],
		searchInputs: [],
	}),
	"Named in Sort by": resolveCaseListConfig({
		columns: [
			plainColumn(id("named-name"), "case_name", "Name"),
			plainColumn(id("named-age"), "age", "Age", {
				...HIDDEN,
				sort: columnSort("desc", 0, undefined, "Oldest first"),
			}),
		],
		searchInputs: [],
	}),
	"Tile named in Sort by": resolveCaseListConfig({
		columns: [
			plainColumn(id("tile-named-name"), "case_name", "Name", {
				tile: tileCell(0, 0, 12, 1),
			}),
			plainColumn(id("tile-named-age"), "age", "Age", {
				visibleInList: false,
				visibleInDetail: false,
				sort: columnSort("asc", 0, undefined, "Youngest first"),
			}),
		],
		searchInputs: [],
		tile: {},
	}),
	Attributes: resolveCaseListConfig({
		columns: [
			plainColumn(id("attribute-name"), "case_name", "Name"),
			plainColumn(id("owner"), "owner_id", "Owner"),
			plainColumn(id("status"), "status", "Status", {
				sort: { direction: "desc", priority: 1 },
			}),
			plainColumn(id("owner-order"), "owner_id", "Owner order", {
				...HIDDEN,
				sort: { direction: "asc", priority: 0 },
			}),
			plainColumn(id("status-hidden"), "status", "Status again", HIDDEN),
		],
		searchInputs: [],
	}),
};

function parityDoc(): BlueprintDoc {
	return buildDoc({
		appName: "Order parity",
		modules: Object.entries(LISTS).map(([name, caseListConfig]) => ({
			name,
			caseType: "client",
			caseListMenuItem: {},
			caseListConfig,
		})),
		caseTypes: [
			{
				name: "client",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "age", label: proseText("Age"), data_type: "int" },
					{ name: "zone", label: proseText("Zone") },
					{ name: "phone", label: proseText("Phone"), data_type: "text" },
					{ name: "code", label: proseText("Code"), data_type: "text" },
					{
						name: "visit_date",
						label: proseText("Visited"),
						data_type: "date",
					},
					{
						name: "level",
						label: proseText("Level"),
						data_type: "single_select",
						options: [
							{ value: "2", label: proseText("Few") },
							{ value: "10", label: proseText("Many") },
						],
					},
				],
			},
		],
	});
}

/** The HQ sort element a rule implies, in the Case List page's spelling. */
function impliedElement(
	plan: CaseListOrderPlan,
	rule: CaseListOrderRule,
	propertyType: (name: string) => string | undefined,
) {
	const field =
		rule.element.kind === "property"
			? hqColumnFieldText(rule.element.property)
			: `_cc_calculated_${rule.element.position}`;
	const ruled = [
		...plan.fields.flatMap((planned) =>
			planned.rule === rule ? [planned] : [],
		),
	];
	const comparator =
		ruled[0]?.comparator ??
		plan.carriers.find((carrier) => carrier.rule === rule)?.comparator;
	const dateKey =
		ruled[0]?.key?.kind === "property" &&
		["date", "datetime", "time"].includes(
			propertyType(ruled[0].key.property) ?? "",
		);
	const type = rule.implicit
		? "plain"
		: comparator === "integer"
			? "int"
			: comparator === "decimal"
				? "double"
				: dateKey
					? "date"
					: "plain";
	return {
		field,
		type,
		direction: rule.direction === "asc" ? "ascending" : "descending",
		blanks: rule.blanks,
		display: { en: rule.label?.text ?? "" },
		sort_calculation: "",
	};
}

function shortDetail(suite: XmlEvidence, moduleIndex: number): XmlEvidence {
	const detail = xmlChildren(suite, "detail").find(
		(candidate) => candidate.attributes.id === `m${moduleIndex}_case_short`,
	);
	if (detail === undefined) throw new Error(`Missing m${moduleIndex} detail`);
	return detail;
}

it("exports a menu without a case list without adding sort elements", () => {
	const doc = buildDoc({
		appName: "Intake",
		modules: [
			{
				name: "Surveys",
				forms: [{ name: "Intake", type: "survey", fields: [] }],
			},
		],
	});
	const menu = doc.modules[doc.moduleOrder[0]];
	expect(menu.caseListConfig).toBeUndefined();
	expect(moduleCaseListOrderPlan(menu, doc, true).introductionOrders).toEqual(
		[],
	);
	expect(expandDoc(doc).modules[0].case_details.short.sort_elements).toEqual(
		[],
	);
});

function workerList(columns: Column[]) {
	return buildDoc({
		workerProperties: ["area"],
		modules: [
			{
				name: "Clients",
				caseType: "client",
				caseListMenuItem: {},
				caseListConfig: { columns, searchInputs: [] },
			},
		],
		caseTypes: [
			{
				name: "client",
				properties: [
					...["area", "aΩarea"].map((name) => ({
						name,
						label: "Area",
						data_type: "single_select" as const,
						options: [{ value: "n", label: "North" }],
					})),
					{ name: "age", label: "Age", data_type: "int" },
					{ name: "visit_date", label: "Visited", data_type: "date" },
				],
			},
		],
	});
}

it("keeps a worker's values and sort keys separate from same-named client properties", () => {
	const area = workerPropertyUuid("area");
	const worker = plainColumn(id("worker-area"), "area", "Worker area", {
		readFrom: "worker-record",
		workerPropertyUuid: area,
		sort: columnSort("asc", 0),
	});
	const doc = workerList([
		worker,
		plainColumn(id("client-area"), "area", "Client area", {
			sort: columnSort("asc", 1),
		}),
		calculatedColumn(
			id("worker-calculation"),
			"Worker area calculation",
			term({
				kind: "session-user-property",
				source: "worker-record",
				userPropertyUuid: area,
			}),
		),
		plainColumn(id("worker-age"), "age", "Worker age", {
			readFrom: "worker-record",
			sort: columnSort("asc", 2),
		}),
		plainColumn(id("worker-date"), "visit_date", "Worker visit", {
			readFrom: "worker-record",
			sort: columnSort("asc", 3),
		}),
		linkColumn(id("worker-page"), "profile", "Worker profile", "Open", {
			readFrom: "worker-record",
			sort: columnSort("asc", 4),
		}),
	]);
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const menu = doc.modules[doc.moduleOrder[0]];
	const config = menu.caseListConfig;
	if (!config) throw new Error("Missing case list");
	const related = relatedColumnProperties(
		config,
		menu.caseType,
		[...effectiveCaseTypes(doc), effectiveWorkerCaseType(doc)],
		new Map(),
	);
	expect(related.get(worker.uuid)).toMatchObject({ data_type: "text" });
	const plan = previewCaseListOrderPlan(menu, doc, config);
	expect(plan.fields[0].key).toEqual({
		kind: "property",
		property: "area",
		readFrom: "worker-record",
		workerPropertyUuid: area,
	});
	expect(plan.fields[1].key).toEqual({
		kind: "option-label",
		property: "area",
	});
	const profile = "https://example.org/worker";
	const filtered = caseListFilterFields(
		{
			case_id: "client",
			case_type: "client",
			case_name: "Client",
			app_id: doc.appId,
			owner_id: "worker",
			status: "open",
			opened_on: null,
			modified_on: null,
			closed_on: null,
			external_id: null,
			parent_case_id: null,
			properties: { area: "n" },
			calculated: { [worker.uuid]: "west", [id("worker-page")]: profile },
		},
		caseListFilterContext(config.columns, {
			caseProperties: effectiveCaseTypes(doc)[0].properties,
			relatedProperties: related,
			calculatedTemporalTypes: new Map(),
			today: new Date(0),
			projectProse: (value) => printProseTemplate(value, doc),
		}),
		plan,
		() => undefined,
	);
	expect(filtered[0]).toEqual({ text: "west", sortText: "west" });
	expect(filtered[1]).toEqual({ text: "North", sortText: "North" });
	expect(filtered.at(-1)).toEqual({ text: profile, sortText: profile });

	const hq = expandDoc(doc);
	const { short, long } = hq.modules[0].case_details;
	const workerPath =
		"instance('casedb')/casedb/case[@case_type = 'commcare-user'][hq_user_id = instance('commcaresession')/session/context/userid]";
	for (const detail of [short, long]) {
		expect(detail.columns[0]).toMatchObject({
			field: "user/area",
			useXpathExpression: false,
			enum: [],
		});
		expect(detail.columns[1]).toMatchObject({
			format: "translatable-enum",
			enum: [{ value: { en: "North" } }],
		});
		expect(xpathEvidence(detail.columns[2].field)).toEqual(
			xpathEvidence(`${workerPath}/area`),
		);
	}
	expect(short.sort_elements).toMatchObject([
		{ field: "user/area", type: "plain" },
		{ field: "_cc_calculated_1", type: "plain" },
		{ field: "user/age", type: "plain" },
		{ field: "user/visit_date", type: "plain" },
		{ field: "user/profile", type: "plain" },
	]);

	const archive = new AdmZip(
		compileCcz(hq, doc.appName, doc, { runtimeTarget: TEST_RUNTIME_TARGET }),
	);
	const suite = readXmlEvidence(archive.readAsText("suite.xml"));
	const fields = xmlChildren(shortDetail(suite, 0), "field");
	for (const [index, property] of [
		[0, "area"],
		[config.columns.length, "profile"],
	] as const) {
		for (const block of ["template", "sort"]) {
			const node = xmlChildren(fields[index], block)[0];
			const xpath = xmlChildren(xmlChildren(node, "text")[0], "xpath")[0];
			expect(xpathEvidence(xpath.attributes.function)).toEqual(
				xpathEvidence(`${workerPath}/${property}`),
			);
		}
	}
});

it("refuses a raw worker field even when the client field can display labels", () => {
	const raw = plainColumn(id("raw-worker"), "aΩarea", "Worker area", {
		readFrom: "worker-record",
	});
	const doc = workerList([
		plainColumn(id("client-label"), "aΩarea", "Client area"),
		raw,
	]);
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toMatchObject([
		{
			code: "CASE_LIST_COLUMN_RELATION_INVALID",
			details: { columnUuid: raw.uuid, reason: "property-name" },
		},
	]);
});

describe("the order plan's two emitters", () => {
	const doc = parityDoc();
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const assets = mediaManifest();
	const hq: HqApplication = expandDoc(doc, { assets });
	const archive = new AdmZip(
		compileCcz(hq, doc.appName, doc, {
			assets,
			runtimeTarget: TEST_RUNTIME_TARGET,
		}),
	);
	const suite = readXmlEvidence(archive.readAsText("suite.xml"));
	const strings = archive.readAsText("en/app_strings.txt").split("\n");
	const propertyType = (name: string) =>
		doc.caseTypes
			?.find((type) => type.name === "client")
			?.properties.find((property) => property.name === name)?.data_type;

	it.each(Object.keys(LISTS).map((name, index) => [name, index] as const))(
		"%s: the HQ columns and sort elements, and the local sorts, are the plan's",
		(_name, index) => {
			const mod = doc.modules[doc.moduleOrder[index]];
			const plan = moduleCaseListOrderPlan(mod, doc, true);
			const short = hq.modules[index].case_details.short;

			// HQ JSON: one stored column per field, its `field` the join text, a
			// property in HQ's word.
			expect(
				short.columns.map((column) => [
					column.field,
					column.useXpathExpression,
				]),
			).toEqual(
				plan.fields.map((field) => [
					field.wire === "expression"
						? field.joinText
						: hqColumnFieldText(field.joinText),
					field.wire === "expression",
				]),
			);
			// Two fields have equal join text exactly when their HQ fields are equal.
			for (const a of plan.fields)
				for (const b of plan.fields)
					expect(a.joinText === b.joinText).toBe(
						short.columns[a.position].field === short.columns[b.position].field,
					);
			// One element per written rule, in order.
			const written = [
				...plan.fields.flatMap((field) => (field.rule ? [field.rule] : [])),
				...plan.carriers.map((carrier) => carrier.rule),
			]
				.filter((rule) => rule.written)
				.sort((a, b) => a.order - b.order);
			expect(short.sort_elements).toEqual(
				written.map((rule) => impliedElement(plan, rule, propertyType)),
			);

			// The local suite: the plan's fields, then one per carrier; a `<sort>`
			// exactly where a key is kept, and `@order` exactly where a rule lands.
			const fields = xmlChildren(shortDetail(suite, index), "field");
			expect(fields).toHaveLength(plan.fields.length + plan.carriers.length);
			const sorts = fields.map((field) => xmlChildren(field, "sort")[0]);
			expect(sorts.map((sort) => sort !== undefined)).toEqual([
				...plan.fields.map((field) => field.key !== undefined),
				...plan.carriers.map(() => true),
			]);
			expect(sorts.map((sort) => sort?.attributes.order)).toEqual([
				...plan.fields.map((field) =>
					field.rule === undefined ? undefined : String(field.rule.order),
				),
				...plan.carriers.map((carrier) => String(carrier.rule.order)),
			]);
			expect(sorts.map((sort) => sort?.attributes.blanks)).toEqual([
				...plan.fields.map((field) =>
					field.rule?.written === true ? field.rule.blanks : undefined,
				),
				...plan.carriers.map((carrier) => carrier.rule.blanks),
			]);
		},
	);

	it("writes a hidden column's name in Sort by as its header and its element's display, and as its locale in the local suite", () => {
		const index = Object.keys(LISTS).indexOf("Named in Sort by");
		const short = hq.modules[index].case_details.short;
		expect(short.columns[1]).toMatchObject({
			field: "age",
			format: "invisible",
			header: { en: "Oldest first" },
		});
		expect(short.sort_elements).toMatchObject([
			{ field: "age", display: { en: "Oldest first" } },
		]);
		const header = xmlChildren(
			xmlChildren(shortDetail(suite, index), "field")[1],
			"header",
		)[0];
		const localeId = `m${index}.case_short.case_age_2.header`;
		expect(header?.attributes.width).toBe("0");
		expect(
			xmlChildren(xmlChildren(header, "text")[0], "locale")[0]?.attributes.id,
		).toBe(localeId);
		expect(strings).toContain(`${localeId}=Oldest first`);
	});

	it("writes a tile list's name in Sort by as its sort row's display, and as the appended field's locale", () => {
		const index = Object.keys(LISTS).indexOf("Tile named in Sort by");
		const short = hq.modules[index].case_details.short;
		expect(short.columns.map((column) => column.field)).toEqual(["name"]);
		expect(short.sort_elements).toMatchObject([
			{ field: "age", display: { en: "Youngest first" } },
		]);
		const carrier = xmlChildren(shortDetail(suite, index), "field")[1];
		const header = xmlChildren(carrier, "header")[0];
		// HQ's appended column is numbered by its row's order, 1, then one more.
		const localeId = `m${index}.case_short.case_age_2.header`;
		expect(
			xmlChildren(xmlChildren(header, "text")[0], "locale")[0]?.attributes.id,
		).toBe(localeId);
		expect(strings).toContain(`${localeId}=Youngest first`);
	});

	it("writes a rule's own blanks, against its direction, to both emitters", () => {
		const index = Object.keys(LISTS).indexOf("Blanks against direction");
		const short = hq.modules[index].case_details.short;
		expect(
			short.sort_elements.map((element) => [
				element.field,
				element.direction,
				element.blanks,
			]),
		).toEqual([
			["name", "ascending", "last"],
			["age", "descending", "first"],
		]);
		const sorts = xmlChildren(shortDetail(suite, index), "field").map(
			(field) => xmlChildren(field, "sort")[0]?.attributes,
		);
		expect(
			sorts.map((sort) => [sort?.order, sort?.direction, sort?.blanks]),
		).toEqual([
			["1", "ascending", "last"],
			["2", "descending", "first"],
		]);
	});

	it("holds a column that is not on the list in neither short detail and in both long details, and Preview reads the same plan", () => {
		const index = Object.keys(LISTS).indexOf("Detail only");
		const mod = doc.modules[doc.moduleOrder[index]];
		const { short, long } = hq.modules[index].case_details;
		expect(short.columns.map((column) => column.field)).toEqual(["name"]);
		expect(long.columns.map((column) => column.field)).toEqual([
			"name",
			"phone",
		]);

		const localShort = xmlChildren(shortDetail(suite, index), "field");
		expect(localShort).toHaveLength(1);
		const longDetail = xmlChildren(suite, "detail").find(
			(candidate) => candidate.attributes.id === `m${index}_case_long`,
		);
		if (longDetail === undefined) throw new Error("Missing long detail");
		expect(xmlChildren(longDetail, "field")).toHaveLength(2);

		const plan = moduleCaseListOrderPlan(mod, doc, true);
		const config = mod.caseListConfig;
		if (config === undefined) throw new Error("Missing case list");
		expect(previewCaseListOrderPlan(mod, doc, config)).toEqual(plan);
		expect(plan.fields.map((field) => field.column.uuid)).toEqual([
			id("detail-name"),
		]);
		expect(plan.carriers).toEqual([]);
	});

	it("puts the hidden case_id rule on the shown case_id field on both paths", () => {
		const short = hq.modules[0].case_details.short;
		expect(short.sort_elements.map((element) => element.field)).toEqual([
			"_cc_calculated_2",
		]);
		expect(short.columns[1].field).toBe("@case_id");
		expect(short.columns[2]).toMatchObject({
			field: "@case_id",
			format: "invisible",
			useXpathExpression: true,
		});
		const sorts = xmlChildren(shortDetail(suite, 0), "field").map(
			(field) => xmlChildren(field, "sort")[0]?.attributes.order,
		);
		expect(sorts).toEqual([undefined, "1", undefined]);
	});

	it("puts the rule authored on the second equal calculation on the first", () => {
		const short = hq.modules[1].case_details.short;
		expect(short.sort_elements[0]?.field).toBe("_cc_calculated_1");
		const sorts = xmlChildren(shortDetail(suite, 1), "field").map(
			(field) => xmlChildren(field, "sort")[0]?.attributes.order,
		);
		expect(sorts).toEqual(["1", undefined, "2"]);
	});

	it("gives the image map the rule and its key, and the hidden column over its property none", () => {
		const index = Object.keys(LISTS).indexOf("Shared code");
		const short = hq.modules[index].case_details.short;
		expect(short.sort_elements.map((element) => element.field)).toEqual([
			"code",
		]);
		const sorts = xmlChildren(shortDetail(suite, index), "field").map(
			(field) => xmlChildren(field, "sort")[0]?.attributes.order ?? null,
		);
		expect(sorts.slice(1)).toEqual(["1", null]);
		expect(
			xmlChildren(xmlChildren(shortDetail(suite, index), "field")[2], "sort"),
		).toEqual([]);
	});

	it("writes owner_id and status columns, shown and hidden, as HQ's property fields read as attributes", () => {
		const index = Object.keys(LISTS).indexOf("Attributes");
		const short = hq.modules[index].case_details.short;
		// HQ's Case List page stores `status` and `owner_id` as property
		// fields, and HQ's build reads each through `CASE_PROPERTY_MAP` as the
		// case's attribute (`detail_screen.py::PropertyXpathGenerator.xpath`),
		// so an app made in HQ keeps its columns' fields and their app string
		// ids (`id_strings.py::detail_column_header_locale`).
		expect(
			short.columns.map((column) => [column.field, column.useXpathExpression]),
		).toEqual([
			["name", false],
			["owner_id", false],
			["status", false],
			["owner_id", false],
			["status", false],
		]);
		expect(short.sort_elements.map((element) => element.field)).toEqual([
			"owner_id",
			"status",
		]);
		// The local suite writes what HQ's build of the same columns gives:
		// each template reads the attribute itself, under the field's own
		// header id where the column is shown.
		const detail = shortDetail(suite, index);
		const xpaths = xmlChildren(detail, "field").map(
			(field) =>
				xmlChildren(
					xmlChildren(xmlChildren(field, "template")[0], "text")[0],
					"xpath",
				)[0]?.attributes.function,
		);
		expect(xpaths).toEqual([
			"case_name",
			"@owner_id",
			"@status",
			"@owner_id",
			"@status",
		]);
		const headers = xmlChildren(detail, "field").map(
			(field) =>
				xmlChildren(
					xmlChildren(xmlChildren(field, "header")[0], "text")[0],
					"locale",
				)[0]?.attributes.id,
		);
		expect(headers.slice(0, 3)).toEqual([
			`m${index}.case_short.case_name_1.header`,
			`m${index}.case_short.case_owner_id_2.header`,
			`m${index}.case_short.case_status_3.header`,
		]);
	});

	it("writes a hidden select column as its raw value under an empty header", () => {
		const short = hq.modules[2].case_details.short;
		expect(short.columns[0]).toMatchObject({
			field: "level",
			format: "invisible",
			useXpathExpression: false,
		});
		const [hidden] = xmlChildren(shortDetail(suite, 2), "field");
		const header = xmlChildren(hidden, "header")[0];
		expect(header?.attributes.width).toBe("0");
		expect(xmlChildren(xmlChildren(header, "text")[0], "locale")).toEqual([]);
		const template = xmlChildren(hidden, "template")[0];
		expect(template?.attributes.width).toBe("0");
		const xpath = xmlChildren(xmlChildren(template, "text")[0], "xpath")[0];
		expect(xpath?.attributes.function).toBe("level");
		expect(xmlChildren(xpath, "variable")).toEqual([]);
	});
});
