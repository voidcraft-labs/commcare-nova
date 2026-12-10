/**
 * A lookup question's filter, as CommCare HQ's form builder keeps it in the
 * itemset's predicate.
 *
 * Contract: a filter the lookup filter slot holds is kept in
 * `optionsSource.filter` under `questions/itemset-filter-lifting-into-predicate`;
 * any other is read again as the question's choice query
 * (`provisional.ts::resolveFilteredChoices`), held under
 * `questions/queried-worker-choice-rows` or refused by its own expression's
 * entry. No filter reads as anything Nova cannot hold yet.
 *
 * The plausible failure: a filter the lookup slot cannot hold refused as a
 * filter outside Nova's predicate, where the full choice query holds it.
 */
import { describe, expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { wireTable } from "../../lookup/__tests__/lookupWireCorpus";
import { lookupWireNaming } from "../../lookup/naming";
import { readHqApp } from "../index";
import { exportedBody, inputFor } from "./novaExport";

const LIFTED = "questions/itemset-filter-lifting-into-predicate";
const QUERIED = "questions/queried-worker-choice-rows";

const table = wireTable("zones", [
	{ name: "code", type: "text" },
	{ name: "label", type: "text" },
]);
const doc = buildDoc({
	modules: [
		{
			name: "Visit",
			forms: [
				{
					name: "Site",
					type: "survey",
					fields: [
						f({ kind: "text", id: "district", label: "District" }),
						f({
							kind: "single_select",
							id: "site",
							label: "Site",
							optionsSource: {
								kind: "lookup",
								tableId: table.id,
								valueColumnId: table.columns[0].id,
								labelColumnId: table.columns[1].id,
							},
						}),
					],
				},
			],
		},
	],
});

/** The reading of the form with `filter` in the itemset's predicate. */
async function reading(filter: string) {
	const nodeset = "instance(&apos;zones&apos;)/zones_list/zones";
	const body = exportedBody(doc, {
		expand: { lookupNaming: lookupWireNaming([table]) },
		xml: (xml) => {
			if (!xml.includes(`nodeset="${nodeset}"`))
				throw new Error("The export holds no itemset over the zones table.");
			return xml.replace(
				`nodeset="${nodeset}"`,
				`nodeset="${nodeset}[${filter}]"`,
			);
		},
	});
	const input = await inputFor(body, {
		lookup: {
			definitions: new Map([[table.id, table]]),
			table: (name) =>
				name === table.tag
					? {
							tableId: table.id,
							column: (candidate) =>
								table.columns.find((column) => column.wireName === candidate)
									?.id,
						}
					: undefined,
		},
	});
	return readHqApp(input, { claims: "full" });
}

function siteSource(outcome: Awaited<ReturnType<typeof reading>>) {
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	const site = Object.values(outcome.draft.doc.fields).find(
		(field) => field.id === "site",
	);
	return site !== undefined && "optionsSource" in site
		? site.optionsSource
		: undefined;
}

function entries(outcome: Awaited<ReturnType<typeof reading>>): string[] {
	return [
		...[...outcome.claims.records()].map((record) => record.entry),
		...(outcome.kind === "account"
			? outcome.findings.map((one) => one.code)
			: []),
	];
}

/** The entries a reading reports as something Nova can't hold yet. */
function notYet(outcome: Awaited<ReturnType<typeof reading>>): string[] {
	return outcome.kind === "account"
		? outcome.findings
				.filter((one) => one.standing === "not-yet")
				.map((one) => one.code)
		: [];
}

describe("a lookup question's filter", () => {
	it.each(["code = /data/district", "position(/data/district) &lt; 3"])(
		"keeps %s in the lookup source",
		async (filter) => {
			const outcome = await reading(filter);
			expect(outcome.defects).toEqual([]);
			expect(siteSource(outcome)).toMatchObject({
				kind: "lookup",
				tableId: table.id,
				filter: expect.anything(),
			});
			expect(entries(outcome)).toContain(LIFTED);
			expect(notYet(outcome)).toEqual([]);
		},
	);

	it.each([
		"abs(code) &gt; 1",
		"count(/data/district) &gt; 0",
		"string-length(label) &gt; 2",
		"random() &gt; 0.5",
		"uuid() = code",
		"selected(/data/district, code)",
		"regex(code, &apos;^n&apos;)",
	])(
		"reads %s, which the lookup slot cannot hold, as the question's choice query",
		async (filter) => {
			const outcome = await reading(filter);
			expect(outcome.defects).toEqual([]);
			expect(siteSource(outcome)).toMatchObject({
				kind: "query",
				rows: { kind: "table-rows", tableId: table.id },
			});
			expect(entries(outcome)).toContain(QUERIED);
			expect(entries(outcome)).not.toContain(LIFTED);
			expect(notYet(outcome)).toEqual([]);
		},
	);

	it.each([
		["unknownfn(code)", "expressions-and-data/any-other-function-name"],
		["code = $x", "expressions-and-data/var-in-a-form-expression"],
	])(
		"refuses %s, which neither holds, under its expression's own entry",
		async (filter, entry) => {
			const outcome = await reading(filter);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error("A filter no slot holds was read.");
			expect(outcome.findings.map((one) => one.code)).toEqual([entry]);
		},
	);
});
