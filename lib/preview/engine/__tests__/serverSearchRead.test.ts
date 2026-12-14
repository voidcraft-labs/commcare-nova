import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap } from "@/lib/case-store/store";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { hiddenSearchInputDef, simpleSearchInputDef } from "@/lib/domain";
import { today } from "@/lib/domain/expression";
import { declaredPlatforms } from "@/lib/domain/platforms";
import { previewAsMe } from "../identity";
import { serverRecordsRead } from "../serverSearchRead";
import { webAppsDevice } from "./fixtures/previewDevices";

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
	const zones =
		now.getUTCHours() < 11
			? { "Etc/GMT+12": -12, "Etc/GMT-12": 12 }
			: { "Pacific/Honolulu": -10, "Pacific/Kiritimati": 14 };
	for (const [timeZone, hours] of Object.entries(zones)) {
		const day = new Date(now.getTime() + hours * 3_600_000)
			.toISOString()
			.slice(0, 10);
		const { search, read } = await serverRecordsRead(
			{
				doc: { ...doc, caseTypes: doc.caseTypes ?? [] },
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
