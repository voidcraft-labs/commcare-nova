/**
 * Contract: a Details tab's child case type (a children tab's, or the type a records tab asks a
 * search for) is one CommCare HQ's Case Detail page offers that menu: a type a basic form of a
 * menu of the list's case type adds as a child case (`Application.get_subcase_types`). The page
 * lists only those, and its next save clears any other, so the gate refuses one on every editor.
 * The plausible failure: Nova writes `nodeset_case_type` for a type no form adds, and HQ's
 * editors lose it on the first save there.
 */

import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { tileFixture } from "@/lib/commcare/__tests__/tileFixture";
import {
	closedCodes,
	listOf,
	readLists,
} from "@/lib/commcare/reader/caseList/__tests__/listReading";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { calculatedColumn, proseText } from "@/lib/domain";
import type { DetailTabRowSource } from "@/lib/domain/detailTabs";
import {
	ancestorPath,
	eq,
	literal,
	prop,
	relationStep,
	term,
} from "@/lib/domain/expression";

function childTypeFindings(doc: ReturnType<typeof tileFixture>) {
	return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)
		.filter((error) => error.details?.reason === "child-type-not-added")
		.map((error) => [error.code, error.details?.caseType]);
}

describe("a Details tab's child case type", () => {
	it("refuses a period HQ interpolates only in the child filter, keeping custom rows and displayed calculations", async () => {
		const matches = (name: string) =>
			eq(prop("contact", name), literal("#user"));
		const base = tileFixture("conditional-search-children");
		const withRows = (source: DetailTabRowSource) =>
			editDoc(base, (doc) => {
				const contacts = doc.caseTypes?.find((type) => type.name === "contact");
				const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
				const tab = config?.detailTabs?.[1];
				if (!contacts || !config || !tab)
					throw new Error("The fixture needs a tab for contacts.");
				for (const name of ["first.name", "part.1"])
					contacts.properties.push({ name, label: proseText(name) });
				tab.rowSource = source;
				const index = config.columns.findIndex(
					(column) => column.uuid === tab.startColumnUuid,
				);
				config.columns[index] = calculatedColumn(
					tab.startColumnUuid,
					"First name",
					term(prop("contact", "first.name")),
					{ notOnList: true, visibleInList: false },
				);
			});
		// DetailContributor._get_detail_tab_nodeset returns an explicit
		// nodeset unchanged and calls interpolate_xpath on nodeset_filter.
		const custom = withRows({
			kind: "records",
			rows: {
				kind: "cases",
				source: "casedb",
				where: [
					eq(
						{ kind: "case-row-type" },
						{ kind: "case-type", caseType: "contact" },
					),
					matches("first.name"),
				],
			},
		});
		expect(runValidation(custom, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const children = (name: string) =>
			withRows({
				kind: "children",
				caseType: "contact",
				condition: matches(name),
			});
		const safe = children("part.1");
		expect(runValidation(safe, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(
			runValidation(children("first.name"), LOOKUP_CONTEXT_UNAVAILABLE),
		).toMatchObject([
			{
				code: "CASE_DETAIL_TAB_ROWS_INVALID",
				details: {
					registrySlot: "case_detail_tab_filter",
					checkReason: "interpolated-period",
					path: "left",
				},
			},
		]);
		// HQ expands #user even in a quoted literal in the filter.
		const reading = await readLists(safe);
		expect(reading.app.modules[0].case_details.long).toHaveProperty(
			"tabs.1.nodeset_filter",
			"part.1 = concat('#', 'user')",
		);
		expect(closedCodes(reading)).toEqual([]);
		expect(listOf(reading).detailTabs?.[1]?.rowSource).toEqual({
			kind: "children",
			caseType: "contact",
			condition: matches("part.1"),
		});

		// A saved relationship keeps its identifier. HQ still sees an
		// unquoted dot there, so its filter cannot come back as a clean read.
		const linked = withRows({
			kind: "children",
			caseType: "contact",
			condition: eq(
				prop(
					"contact",
					"case_name",
					ancestorPath(relationStep("my.link", "visit")),
				),
				literal("North"),
			),
		});
		expect(runValidation(linked, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const unsupported = await readLists(linked);
		expect(unsupported.app.modules[0].case_details.long).toHaveProperty(
			"tabs.1.nodeset_filter",
			expect.stringContaining("index/my.link"),
		);
		expect(unsupported.ctx.close().findings).toContainEqual(
			expect.objectContaining({
				detail: expect.objectContaining({ reason: "parse:case-reference" }),
			}),
		);
	});

	it("is admitted where a form of a menu of the list's case type adds that child", () => {
		expect(
			childTypeFindings(tileFixture("conditional-search-children")),
		).toEqual([]);
	});

	it("is refused where no form adds it, which HQ's Case Detail page would clear", () => {
		const doc = produce(tileFixture("conditional-search-children"), (draft) => {
			const adds = draft.moduleOrder.find(
				(uuid) => draft.modules[uuid]?.name === "Visit contacts",
			);
			if (adds === undefined) throw new Error("Missing the contacts menu.");
			for (const form of draft.formOrder[adds] ?? []) delete draft.forms[form];
			delete draft.formOrder[adds];
			delete draft.modules[adds];
			draft.moduleOrder = draft.moduleOrder.filter((uuid) => uuid !== adds);
		});
		expect(childTypeFindings(doc)).toEqual([
			["CASE_DETAIL_TAB_ROWS_INVALID", "contact"],
		]);
	});

	// Staged work holds a registration before its name field (createForm, then addFields): the
	// rule reads every form of the list's case type, and one whose case wire does not build yet
	// adds no child, while that form's own finding is what the validator reports.
	it("reads past a registration that does not yet name its case", () => {
		const doc = produce(tileFixture("conditional-search-children"), (draft) => {
			const registration = Object.values(draft.forms).find(
				(form) => form.name === "New visit",
			);
			if (registration === undefined)
				throw new Error("Missing the registration form.");
			for (const operation of registration.caseOperations ?? [])
				if (operation.action === "own") delete operation.name;
		});
		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
		expect(findings.map((error) => error.code)).toContain(
			"CASE_CREATE_NAME_MISSING",
		);
		expect(
			findings.filter(
				(error) => error.details?.reason === "child-type-not-added",
			),
		).toEqual([]);
	});
});
