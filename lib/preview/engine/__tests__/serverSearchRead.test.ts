import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap } from "@/lib/case-store/store";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	advancedSearchInputDef,
	declaredPlatforms,
	hiddenSearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	dateAdd,
	double,
	eq,
	ifExpr,
	input,
	literal,
	prop,
	term,
	today,
	whenInput,
} from "@/lib/domain/expression";
import { previewAsMe, previewSessionValues } from "../identity";
import {
	evaluateSearchCsqlRuntime,
	searchCsqlForRead,
	searchCsqlRejected,
} from "../searchCsqlRuntime";
import { searchFindsNothing } from "../searchInputValidation";
import { type ServerSearchWorld, serverRecordsRead } from "../serverSearchRead";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

it("uses the same Android month calculation for Results, App Tests and a claim", async () => {
	const id = testUuid("months");
	const months = input(id);
	const predicate = whenInput(
		months,
		ifExpr(
			eq(months, literal("unknown")),
			eq(prop("person", "case_name"), literal("Unknown")),
			eq(
				prop("person", "visit_day"),
				dateAdd(today(), "months", double(term(months))),
			),
		),
	);
	const doc = buildDoc({
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "visit_day", label: "Visit day", data_type: "date" },
				],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListMenuItem: {},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						advancedSearchInputDef(id, "months", "Months", "text", predicate),
					],
				},
				forms: [],
			},
		],
	});
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const moduleUuid = doc.moduleOrder[0];
	const config = doc.modules[moduleUuid].caseListConfig;
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity || !config) throw new Error("Missing Search or worker.");
	const world: ServerSearchWorld = {
		doc,
		language: "eng",
		appId: doc.appId,
		projectId: "project",
		identity,
		device: androidDevice(),
		deviceCases: { rows: [], indices: [] },
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		caseTypeSchemas: buildCaseTypeMap(doc),
		timeZone: "UTC",
		restoreScope: { ownerIds: ["worker"] },
		selections: {},
	};
	const session = previewSessionValues(identity, world.device);
	for (const [value, rejected] of [
		["unknown", false],
		["1.5", true],
		["2026-01-01", false],
	] as const) {
		const answers = new Map([["months", value]]);
		const screen = { doc, moduleUuid, caseListConfig: config };
		expect(searchFindsNothing(config, "person", answers, session, screen)).toBe(
			rejected,
		);
		const wire = await evaluateSearchCsqlRuntime({
			...screen,
			answers,
			session,
			viewerTimeZone: world.timeZone,
			caseDatabase: world.deviceCases,
		});
		if (!wire) throw new Error("Missing Android Search request.");
		expect(searchCsqlRejected(wire)).toBe(rejected);
		const results = searchCsqlForRead({ ...screen, keyed: false, wire });
		expect(results.query.kind).toBe(rejected ? "match-none" : "eq");
		const request = { moduleUuid, answers: [{ name: "months", value }] };
		const { read } = await serverRecordsRead(
			world,
			request,
			(reason) => new Error(reason),
		);
		expect(read?.searchCsql?.query).toEqual(results.query);
		if (value === "2026-01-01") {
			const claim = await serverRecordsRead(
				world,
				{ ...request, submittedForChoice: true },
				(reason) => new Error(reason),
			);
			expect(claim.read?.searchCsql?.query).toEqual(results.query);
		}
	}
});

it("uses the Web Apps worker's day for both a hidden Search answer and the Results filter", async () => {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "visit_day", label: "Visit day", data_type: "date" },
				],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						simpleSearchInputDef(
							testUuid("name"),
							"case_name",
							"Name",
							"text",
							"case_name",
						),
						hiddenSearchInputDef(testUuid("day"), "day", "Day", today()),
					],
					searchFilters: [
						{
							uuid: testUuid("visits-today"),
							target: { kind: "property", property: "visit_day" },
							value: today(),
						},
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	expect(declaredPlatforms(doc)).toContain("web-apps");
	const identity = previewAsMe({ id: "worker", name: "Worker" }, doc);
	if (!identity) throw new Error("Missing worker.");

	// Each pair is a day apart. Choose one at least an hour from midnight
	// so the real evaluation worker can run across a UTC date change.
	const now = new Date();
	const zones: Record<string, number> =
		now.getUTCHours() < 11
			? { "Etc/GMT+12": -12, "Etc/GMT-12": 12 }
			: { "Pacific/Honolulu": -10, "Pacific/Kiritimati": 14 };
	for (const [timeZone, hours] of Object.entries(zones)) {
		const day = new Date(now.getTime() + hours * 3_600_000)
			.toISOString()
			.slice(0, 10);
		const { search, read } = await serverRecordsRead(
			{
				doc: doc,
				language: "eng",
				appId: doc.appId,
				projectId: "project",
				identity,
				device: webAppsDevice(),
				deviceCases: { rows: [], indices: [] },
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
				caseTypeSchemas: buildCaseTypeMap(doc),
				timeZone,
				restoreScope: { ownerIds: ["worker"] },
				selections: {},
			},
			{ moduleUuid: doc.moduleOrder[0], answers: [] },
			(reason) => new Error(reason),
		);
		expect(search.inputValues.get("day")).toBe(day);
		expect(read?.searchPopulation?.request?.parameters).toMatchObject([
			{ key: "visit_day", values: [day] },
		]);
	}
});
