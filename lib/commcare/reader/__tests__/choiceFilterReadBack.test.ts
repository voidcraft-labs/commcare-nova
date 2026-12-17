/**
 * A choice filter Nova's own emitter prints as a function call reads back as
 * the filter Nova wrote: the reader puts a predicate that can only be true or
 * false through the compact slot, on a lookup source and on a cases source.
 *
 * Contract: what Nova writes, Nova reads (`lib/commcare/reader/CLAUDE.md`,
 * "The bar and the canonical rows"). A predicate Core may read as a row
 * position (`EvaluationContext.java::expandReferenceAccumulator` compares a
 * `Double` with the position) is still read as the question's choice query;
 * that half is held by `xform/__tests__/kinds.test.ts`.
 *
 * The plausible failure: the reader sends every predicate that is not a
 * comparison to the choice query, so `not(...)`, `starts-with(...)` and
 * `selected(...)` come back as a query in place of the table or case type,
 * columns and filter the builder authored.
 */
import { describe, expect, it } from "vitest";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { parseFormExpressionForSlot } from "@/lib/doc/expressionText";
import type { LookupValidationContext } from "@/lib/doc/lookupReferences";
import { type BlueprintDoc, proseText } from "@/lib/domain";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { wireTable } from "../../lookup/__tests__/lookupWireCorpus";
import { lookupWireNaming } from "../../lookup/naming";
import { runValidation } from "../../validator/runner";
import { readHqApp } from "../index";
import { exportedBody, inputFor } from "./novaExport";

const table = wireTable("zones", [
	{ name: "code", type: "text" },
	{ name: "label", type: "text" },
]);
const naming = lookupWireNaming([table]);
const tables: LookupValidationContext = {
	kind: "available",
	projectId: "project-1",
	projectRevision: parseLookupRevision("0"),
	definitions: [table],
};
const lookup = {
	definitions: new Map([[table.id, table]]),
	table: (name: string) =>
		name === table.tag
			? {
					tableId: table.id,
					column: (candidate: string) =>
						table.columns.find((column) => column.wireName === candidate)?.id,
				}
			: undefined,
};

const formFields = [
	f({ kind: "text", id: "district", label: "District" }),
	f({
		kind: "single_select",
		id: "zone",
		label: "Zone",
		options: [
			{ value: "north", label: "North" },
			{ value: "south", label: "South" },
		],
	}),
];

/** A survey whose `site` question lists the zones table, filtered by `text`. */
function lookupDoc(text: string): BlueprintDoc {
	const doc = buildDoc({
		modules: [
			{
				name: "Visit",
				forms: [
					{
						name: "Site",
						type: "survey",
						fields: [
							...formFields,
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
	const site = Object.values(doc.fields).find((field) => field.id === "site");
	if (site?.kind !== "single_select" || site.optionsSource?.kind !== "lookup")
		throw new Error("The fixture holds no lookup question.");
	const parsed = parseFormExpressionForSlot(
		doc,
		{ entity: "field", uuid: site.uuid, slot: "lookup_options_source" },
		text,
		new Map([[table.id, table]]),
	);
	if (!parsed.ok || parsed.expression === undefined)
		throw new Error(`The filter ${text} does not parse.`);
	const optionsSource = { ...site.optionsSource, filter: parsed.expression };
	return editDoc(doc, (doc) => {
		doc.fields[site.uuid] = { ...site, optionsSource };
	});
}

/** A survey on clinics whose `clinic` question lists clinic cases, filtered by `text`. */
function casesDoc(text: string): BlueprintDoc {
	return buildDoc({
		caseTypes: [
			{
				name: "clinic",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "region", label: proseText("Region") },
					{
						name: "tags",
						label: proseText("Tags"),
						data_type: "multi_select",
					},
				],
			},
		],
		modules: [
			{
				name: "Clinics",
				caseType: "clinic",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Refer",
						type: "survey",
						fields: [
							...formFields,
							f({
								kind: "single_select",
								id: "clinic",
								label: "Clinic",
								optionsSource: {
									kind: "cases",
									caseType: "clinic",
									labelProperty: "case_name",
									filter: text,
								},
							}),
						],
					},
				],
			},
		],
	});
}

/** The nodeset of the one itemset of `doc`'s export. */
function itemsetNodeset(doc: BlueprintDoc) {
	const body = exportedBody(doc, { expand: { lookupNaming: naming } });
	const xml = Object.values(body._attachments as Record<string, string>).join(
		"",
	);
	return { body, nodeset: /<itemset nodeset="([^"]*)"/.exec(xml)?.[1] };
}

/** Reads Nova's export of `doc` and holds the question `id` to the source
 * Nova wrote: the same kind of source, the same table or case type and
 * columns, and the same itemset when the reading is exported again. */
async function expectReadBack(doc: BlueprintDoc, id: string, printed: string) {
	expect(runValidation(doc, tables)).toEqual([]);
	const { body, nodeset } = itemsetNodeset(doc);
	expect(nodeset).toContain(printed);
	const outcome = readHqApp(await inputFor(body, { lookup }), {
		claims: "full",
	});
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	const source = (of: BlueprintDoc) => {
		const field = Object.values(of.fields).find((one) => one.id === id);
		if (field === undefined || !("optionsSource" in field))
			throw new Error(`No question ${id}.`);
		const { filter, ...rest } = field.optionsSource as {
			filter?: unknown;
		};
		return { ...rest, filtered: filter !== undefined };
	};
	expect(source(outcome.draft.doc)).toEqual(source(doc));
	expect(itemsetNodeset(outcome.draft.doc).nodeset).toBe(nodeset);
}

describe("a choice filter Nova prints as a function call", () => {
	// The gate admits these calls in a choice filter. It refuses `regex`
	// there (`pattern-match-unavailable`), `contains`, `ends-with` and
	// `is-selected` (not in a record rule), and `selected` over a lookup
	// table (no column holds several choices, and a form answer that does
	// is refused), so a reading of those stays the choice query's
	// (`filteredLookupChoices.test.ts`).
	it.each([
		["not(starts-with(code, /data/district))", "[not("],
		["starts-with(code, /data/district)", "[starts-with("],
	])(
		"reads %s on a lookup table back as the filter Nova wrote",
		async (text, printed) => {
			await expectReadBack(lookupDoc(text), "site", printed);
		},
	);

	it.each([
		["not(starts-with(region, /data/district))", "[not("],
		["starts-with(region, /data/district)", "[starts-with("],
		["selected(tags, /data/zone)", "[selected("],
		["not(selected(tags, /data/zone))", "[not(selected("],
	])(
		"reads %s on the worker's cases back as the filter Nova wrote",
		async (text, printed) => {
			await expectReadBack(casesDoc(text), "clinic", printed);
		},
	);
});
