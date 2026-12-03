import { expect, it } from "vitest";
import { z } from "zod";
import { caseChoiceDoc, choiceUuid } from "@/lib/__tests__/caseChoiceFixture";
import { makeAuthoringHarness } from "@/lib/agent/__tests__/authoringHarness";
import { echoLookupDefinitions } from "@/lib/agent/__tests__/fixtures";
import { wireTable } from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { parseLookupRevision } from "@/lib/lookup/schema";

it("prepares default labels and keeps candidate and selected records distinct through shared-tool reads and edits", async () => {
	const h = makeAuthoringHarness({}, caseChoiceDoc());
	const result = await h.call("addFields", {
		formUuid: choiceUuid("attendance"),
		fields: [
			{
				kind: "single_select",
				id: "nearby",
				parentUuid: "entry",
				label: "Nearby clinic",
				optionsSource: {
					kind: "cases",
					caseType: "clinic",
					filter: "#row/region = #case/region",
				},
			},
		],
	});
	expect(result).not.toHaveProperty("error");
	const field = Object.values(h.currentDoc().fields).find(
		(f) => f.id === "nearby",
	);
	expect(field).toMatchObject({
		optionsSource: {
			kind: "cases",
			caseType: "clinic",
			labelProperty: "case_name",
			filter: {
				kind: "eq",
				left: {
					kind: "term",
					term: { kind: "prop", caseType: "clinic", property: "region" },
				},
				right: {
					kind: "term",
					term: { kind: "form-case", caseType: "clinic", property: "region" },
				},
			},
		},
	});
	const read = z
		.object({
			field: z.object({
				optionsSource: z.object({
					kind: z.literal("cases"),
					caseType: z.string(),
					labelProperty: z.string(),
					filter: z.string(),
				}),
			}),
		})
		.parse(await h.call("getField", { fieldUuid: "nearby" }));
	expect(read.field.optionsSource.filter).toBe("(#row/region = #case/region)");
	expect(
		await h.call("setFieldOptionsSource", {
			fieldUuid: "nearby",
			source: read.field.optionsSource,
		}),
	).not.toHaveProperty("error");
	expect(
		Object.values(h.currentDoc().fields).find((f) => f.id === "nearby"),
	).toEqual(field);
});

it("binds a newly added earlier answer in the same call and refuses a selected-record read in a survey", async () => {
	const h = makeAuthoringHarness({}, caseChoiceDoc());
	expect(
		await h.call("addFields", {
			formUuid: choiceUuid("directory"),
			fields: [
				{ kind: "text", id: "region", label: "Region" },
				{
					kind: "single_select",
					id: "regional_clinic",
					label: "Regional clinic",
					optionsSource: {
						kind: "cases",
						caseType: "clinic",
						filter: "#row/region = #form/region",
					},
				},
			],
		}),
	).not.toHaveProperty("error");
	const before = structuredClone(h.currentDoc());
	await expect(
		h.call("setFieldOptionsSource", {
			fieldUuid: "regional_clinic",
			source: {
				kind: "cases",
				caseType: "clinic",
				filter: "#row/region = #case/region",
			},
		}),
	).rejects.toThrow("no selected record");
	expect(h.currentDoc()).toEqual(before);
});

it("round-trips nested table row scopes inside a case choice filter", async () => {
	const table = wireTable("Locations", [{ name: "cód.2", type: "text" }]);
	const h = makeAuthoringHarness(
		{
			lookupCatalog: async () => ({
				projectId: "project-test",
				projectRevision: parseLookupRevision("1"),
				definitions: [table],
			}),
			lookupDefinitions: echoLookupDefinitions([table]),
		},
		caseChoiceDoc(),
	);
	const filter =
		"#row/region = lookup('Locations', 'cód.2', table-column('Locations', 'cód.2') = 'east')";
	expect(
		await h.call("setFieldOptionsSource", {
			fieldUuid: choiceUuid("clinic"),
			source: { kind: "cases", caseType: "clinic", filter },
		}),
	).not.toHaveProperty("error");
	const before = structuredClone(h.currentDoc());
	const read = z
		.object({ field: z.object({ optionsSource: z.unknown() }) })
		.parse(await h.call("getField", { fieldUuid: choiceUuid("clinic") }));
	expect(read.field.optionsSource).toMatchObject({
		filter:
			"(#row/region = lookup('Locations', 'cód.2', (table-column('Locations', 'cód.2') = 'east')))",
	});
	expect(
		await h.call("setFieldOptionsSource", {
			fieldUuid: choiceUuid("clinic"),
			source: read.field.optionsSource,
		}),
	).not.toHaveProperty("error");
	expect(h.currentDoc()).toEqual(before);
});

it("binds queried choices against a new form answer and carries their four expressions back through shared tools", async () => {
	const h = makeAuthoringHarness({}, caseChoiceDoc());
	const rows =
		"instance('casedb')/casedb/case[survey_ready = /data/entry/readiness]";
	const complete = {
		kind: "query",
		rows,
		rowLabel: "case_name",
		rowValue: "service_code",
		rowSort: "priority",
	};
	const added = await h.call("addFields", {
		formUuid: choiceUuid("attendance"),
		fields: [
			{
				kind: "text",
				parentUuid: "entry",
				id: "readiness",
				label: "Readiness",
			},
			{
				kind: "multi_select",
				parentUuid: "entry",
				id: "services",
				label: "Services",
				optionsSource: complete,
			},
		],
	});
	expect(added).not.toHaveProperty("error");
	const read = z
		.object({
			field: z.object({
				optionsSource: z.object({
					kind: z.literal("query"),
					rows: z.string(),
					rowLabel: z.string(),
					rowValue: z.string(),
					rowSort: z.string(),
				}),
			}),
		})
		.parse(await h.call("getField", { fieldUuid: "services" }));
	const before = Object.values(h.currentDoc().fields).find(
		(field) => field.id === "services",
	);
	// Only sort may read beyond the selected row (Core verifyItemsetBindings).
	for (const part of ["rowLabel", "rowValue"]) {
		const invalid = await h.call("setFieldOptionsSource", {
			fieldUuid: "services",
			source: { ...read.field.optionsSource, [part]: "/data/entry/readiness" },
		});
		expect(JSON.stringify(invalid)).toContain(
			"must come from the selected row",
		);
		expect(
			Object.values(h.currentDoc().fields).find(
				(field) => field.id === "services",
			),
		).toEqual(before);
	}
	expect(
		await h.call("setFieldOptionsSource", {
			fieldUuid: "services",
			source: { ...read.field.optionsSource, rowSort: "/data/entry/readiness" },
		}),
	).not.toHaveProperty("error");
	expect(before).toMatchObject({
		optionsSource: {
			rowValue: { term: { kind: "restored-property", name: "service_code" } },
		},
	});
	expect(
		await h.call("setFieldOptionsSource", {
			fieldUuid: "services",
			source: read.field.optionsSource,
		}),
	).not.toHaveProperty("error");
	expect(
		Object.values(h.currentDoc().fields).find(
			(field) => field.id === "services",
		),
	).toEqual(before);
	expect(
		await h.call("editField", {
			fieldUuid: "services",
			updates: {
				optionsSource: { ...read.field.optionsSource, rowSort: "case_name" },
			},
		}),
	).not.toHaveProperty("error");
	expect(
		Object.values(h.currentDoc().fields).find(
			(field) => field.id === "services",
		),
	).toMatchObject({
		optionsSource: {
			rowSort: { term: { kind: "prop", property: "case_name" } },
		},
	});
});
