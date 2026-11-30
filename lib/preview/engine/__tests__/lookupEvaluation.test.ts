// Preview evaluator semantics over a finite fixture corpus. Native Core carrier
// acceptance is established separately by the CommCare wire fixtures.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import {
	coveringFixtureColumn,
	fixtureUsesIdSpans,
} from "@/lib/commcare/lookup/fixtureIteration";
import { lookupTypeIndexFromNaming } from "@/lib/commcare/lookup/naming";
import { lookupOptionsNodeset } from "@/lib/commcare/lookupOptions";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type {
	LookupColumnId,
	LookupOptionsSource,
	LookupTableId,
} from "@/lib/domain";
import {
	arith,
	eq,
	gt,
	isBlank,
	literal,
	tableColumn,
	term,
} from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import {
	lookupMemberIdSchema,
	lookupRowIdSchema,
} from "@/lib/domain/lookupIds";
import { parseLookupRevision } from "@/lib/lookup/schema";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { evaluateRuntimeAsync } from "@/lib/preview/xpath/asyncEvaluator";
import { evaluateRuntime } from "@/lib/preview/xpath/evaluator";
import { XPathNodeSet } from "@/lib/preview/xpath/runtimeValues";
import {
	lookupChoicesFromNodeset,
	type PreviewLookupData,
	previewLookupData,
} from "../lookupEvaluation";
import { lookupXPathInstances } from "../xpathInstances";

const TABLE = "018f0000-0000-7000-8000-000000000001" as LookupTableId;
const COL_CODE = "018f0000-0000-7000-8000-0000000000c1" as LookupColumnId;
const COL_NAME = "018f0000-0000-7000-8000-0000000000c2" as LookupColumnId;
const COL_STOCK = "018f0000-0000-7000-8000-0000000000c3" as LookupColumnId;
const COL_REGION = "018f0000-0000-7000-8000-0000000000c4" as LookupColumnId;

const DEFINITION: LookupTableDefinition = {
	id: TABLE,
	name: "Clinics",
	tag: "clinics",
	definitionRevision: parseLookupRevision("1"),
	columns: [
		{ id: COL_CODE, wireName: "code", label: "Code", dataType: "text" },
		{ id: COL_NAME, wireName: "clinic_name", label: "Name", dataType: "text" },
		{ id: COL_STOCK, wireName: "stock", label: "Stock", dataType: "int" },
		{ id: COL_REGION, wireName: "region", label: "Region", dataType: "text" },
	],
};

function row(
	id: string,
	values: Partial<
		Record<"code" | "clinic_name" | "stock" | "region", string | number>
	>,
): LookupFixtureRow {
	const byColumn: Record<string, string | number> = {};
	if (values.code !== undefined) byColumn[COL_CODE] = values.code;
	if (values.clinic_name !== undefined) byColumn[COL_NAME] = values.clinic_name;
	if (values.stock !== undefined) byColumn[COL_STOCK] = values.stock;
	if (values.region !== undefined) byColumn[COL_REGION] = values.region;
	return { id: lookupRowIdSchema.parse(id), values: byColumn };
}

const ROWS: readonly LookupFixtureRow[] = [
	row("018f0000-0000-7000-8000-0000000000a1", {
		code: "a1",
		clinic_name: "Arua Clinic",
		stock: 4,
		region: "north",
	}),
	row("018f0000-0000-7000-8000-0000000000a2", {
		code: "b2",
		clinic_name: "Bario Health Post",
		stock: 0,
		region: "south",
	}),
	// A stored-empty region is a missing answer to the region filter.
	row("018f0000-0000-7000-8000-0000000000a3", {
		code: "c3",
		clinic_name: "Cedar Clinic",
		stock: 9,
		region: "",
	}),
];

function data(rows: readonly LookupFixtureRow[] = ROWS): PreviewLookupData {
	return previewLookupData({
		projectRevision: parseLookupRevision("7"),
		definitions: [DEFINITION],
		rowsByTable: new Map([[TABLE, rows]]),
	});
}

/** The choice question's slot context in a one-form app. */
function choiceContext(
	choices: LookupOptionsSource,
	fixtureData: PreviewLookupData,
) {
	const CHOICE = testUuid("lookup-choice");
	const doc = buildDoc({
		modules: [
			{
				name: "Clinics",
				forms: [
					{
						uuid: testUuid("lookup-form"),
						name: "Visit",
						type: "survey",
						fields: [
							{
								kind: "single_select" as const,
								id: "choice",
								uuid: CHOICE,
								optionsSource: choices,
							},
						],
					},
				],
			},
		],
	});
	const context = slotContext(
		doc,
		{ entity: "field", uuid: CHOICE, slot: "lookup_options_source" },
		lookupTypeIndexFromNaming(fixtureData.naming) ?? new Map(),
	);
	if (context === undefined)
		throw new Error("The lookup fixture has no owning slot.");
	return context;
}

/** The choices as Preview computes them: the form's itemset nodeset printed
 * at the Preview target and evaluated over the fixture instance. */
function evaluateLookupChoices(
	source: LookupOptionsSource,
	fixtureData: PreviewLookupData,
	sortColumn?: LookupColumnId,
) {
	const nodeset = serializeWire(
		lookupOptionsNodeset(source, {
			target: "preview",
			types: choiceContext(source, fixtureData),
			naming: fixtureData.naming,
			instanceScope: "xform",
		}),
		{ target: "preview" },
	).text;
	const instances = lookupXPathInstances(fixtureData);
	return lookupChoicesFromNodeset(
		source,
		fixtureData,
		evaluateRuntime(nodeset, {
			contextPath: "",
			position: undefined,
			getValue: () => undefined,
			resolveXPathInstance: (id) => instances.get(id),
		}),
		sortColumn,
	);
}

function source(filter?: LookupOptionsSource["filter"]): LookupOptionsSource {
	return {
		kind: "lookup",
		tableId: TABLE,
		valueColumnId: COL_CODE,
		labelColumnId: COL_NAME,
		...(filter !== undefined && { filter }),
	};
}

describe("evaluateLookupChoices", () => {
	it("uses the one-based fixture position and offers no choice past the last row", () => {
		const at = (ordinal: number) =>
			source(eq({ kind: "call", fn: "position", args: [] }, literal(ordinal)));
		expect(
			evaluateLookupChoices(at(2), data()).map(({ value }) => value),
		).toEqual(["b2"]);
		expect(evaluateLookupChoices(at(4), data())).toEqual([]);
		// An explicit fractional equality is different from a bare Core index,
		// which Nova reads as its truncated integral position.
		expect(evaluateLookupChoices(at(2.5), data())).toEqual([]);
	});

	it("returns every row in authored order when unfiltered", () => {
		const choices = evaluateLookupChoices(source(), data());
		expect(choices).toEqual([
			{
				key: "018f0000-0000-7000-8000-0000000000a1",
				value: "a1",
				label: "Arua Clinic",
			},
			{
				key: "018f0000-0000-7000-8000-0000000000a2",
				value: "b2",
				label: "Bario Health Post",
			},
			{
				key: "018f0000-0000-7000-8000-0000000000a3",
				value: "c3",
				label: "Cedar Clinic",
			},
		]);
	});

	it("filters by same-table column comparison against a literal", () => {
		const choices = evaluateLookupChoices(
			source(eq(term(tableColumn(TABLE, COL_REGION)), literal("north"))),
			data(),
		);
		expect(choices).toEqual([
			{
				key: "018f0000-0000-7000-8000-0000000000a1",
				value: "a1",
				label: "Arua Clinic",
			},
		]);
	});

	it("compares int cells numerically", () => {
		const choices = evaluateLookupChoices(
			source(gt(term(tableColumn(TABLE, COL_STOCK)), literal(2))),
			data(),
		);
		expect(choices.map((c) => c.value)).toEqual(["a1", "c3"]);
	});

	it("distinguishes quotient from real division in the row filter", () => {
		for (const [op, expected] of [
			["quotient", ["a1"]],
			["div", []],
		] as const) {
			const choices = evaluateLookupChoices(
				source(
					eq(
						arith(op, term(tableColumn(TABLE, COL_STOCK)), term(literal(3))),
						literal(1),
					),
				),
				data(),
			);
			expect(choices.map((c) => c.value)).toEqual(expected);
		}
	});

	it("refuses the question when its table has no rows, as Core does", () => {
		// Core's itemset over a table with no rows is an invalid path
		// (emptyInstanceParity.test.ts), and `ItemSetUtils.populateDynamicChoices`
		// throws for it instead of offering no choices.
		const empty = previewLookupData({
			projectRevision: parseLookupRevision("7"),
			definitions: [DEFINITION],
			rowsByTable: new Map([[TABLE, []]]),
		});
		for (const filter of [
			undefined,
			eq(term(tableColumn(TABLE, COL_REGION)), literal("north")),
		])
			expect(() => evaluateLookupChoices(source(filter), empty)).toThrow(
				expect.objectContaining({
					name: "PreviewDataRefusal",
					reason: { kind: "empty-choice-table", tableId: TABLE },
				}),
			);
	});

	it("is-blank matches missing cells and stored-empty cells alike", () => {
		const choices = evaluateLookupChoices(
			source(isBlank(term(tableColumn(TABLE, COL_REGION)))),
			data([
				...ROWS,
				row("018f0000-0000-7000-8000-0000000000a4", {
					code: "d4",
					clinic_name: "Dari Clinic",
				}),
			]),
		);
		expect(choices.map((c) => c.value)).toEqual(["c3", "d4"]);
	});

	it("checks blank labels and duplicate codes only among the rows offered together", () => {
		const invalid = row("018f0000-0000-7000-8000-0000000000a4", {
			code: "d4",
			region: "west",
		});
		const other = row("018f0000-0000-7000-8000-0000000000a5", {
			code: "a1",
			region: "east",
			clinic_name: "East Clinic",
		});
		const same = row("018f0000-0000-7000-8000-0000000000a6", {
			code: "a1",
			region: "north",
			clinic_name: "North Clinic",
		});
		const filtered = (region: string) =>
			source(eq(term(tableColumn(TABLE, COL_REGION)), literal(region)));
		const start = data([...ROWS, invalid, other]);
		expect(
			evaluateLookupChoices(filtered("north"), start).some(
				(c) => c.value === "a1",
			),
		).toBe(true);
		expect(evaluateLookupChoices(filtered("east"), start)).toContainEqual(
			expect.objectContaining({ label: "East Clinic", value: "a1" }),
		);
		expect(() => evaluateLookupChoices(filtered("west"), start)).toThrow(
			/leave that column blank \(row 4 first\)/,
		);
		expect(() =>
			evaluateLookupChoices(
				filtered("north"),
				data([...ROWS, invalid, other, same]),
			),
		).toThrow(/appear in more than one row/);
	});

	it("labels and sorts choices by their text trimmed, as Core builds them from the restored fixture", () => {
		// commcare-core TreeElementParser.parse trims every element's text, and
		// ItemSetUtils.buildSelectChoice reads the label off that tree.
		const padded = [
			row("018f0000-0000-7000-8000-0000000000b1", {
				code: "  z9\t",
				clinic_name: " Zeta Clinic\t",
			}),
			row("018f0000-0000-7000-8000-0000000000b2", {
				code: "a1",
				clinic_name: "Alpha Clinic",
			}),
		];
		const choices = evaluateLookupChoices(
			source(),
			previewLookupData({
				projectRevision: parseLookupRevision("7"),
				definitions: [DEFINITION],
				rowsByTable: new Map([[TABLE, padded]]),
			}),
			COL_NAME,
		);
		expect(choices.map(({ value }) => value)).toEqual(["a1", "z9"]);
		// Untrimmed, " Zeta Clinic" would sort before "Alpha Clinic".
		expect(choices.map(({ label }) => label)).toEqual([
			"Alpha Clinic",
			"Zeta Clinic",
		]);
	});

	describe("with a sort column", () => {
		// Labels whose code unit order differs from a locale's, with ties.
		const labels = ["b", "B", "a", "é", "Z", "a", "10", "9", "a"];
		const sortRows = labels.map((label, index) =>
			row(
				`018f0000-0000-7000-8000-0000000001${String(index).padStart(2, "0")}`,
				{
					code: `r${index + 1}`,
					clinic_name: label,
				},
			),
		);
		const sortData = () =>
			previewLookupData({
				projectRevision: parseLookupRevision("7"),
				definitions: [DEFINITION],
				rowsByTable: new Map([[TABLE, sortRows]]),
			});

		it("orders by the column's text code unit by code unit, ties in row order", () => {
			const choices = evaluateLookupChoices(source(), sortData(), COL_NAME);
			expect(choices.map((c) => c.label)).toEqual([
				"10",
				"9",
				"B",
				"Z",
				"a",
				"a",
				"a",
				"b",
				"é",
			]);
			expect(
				choices.filter((c) => c.label === "a").map((c) => c.value),
			).toEqual(["r3", "r6", "r9"]);
		});

		it("keeps the table's row order without one", () => {
			const choices = evaluateLookupChoices(source(), sortData());
			expect(choices.map((c) => c.label)).toEqual(labels);
		});

		it("orders by a column other than the label", () => {
			const choices = evaluateLookupChoices(source(), data(), COL_STOCK);
			expect(choices.map((c) => c.value)).toEqual(["b2", "a1", "c3"]);
		});
	});

	it("throws the validation-bypass invariant for an unknown table", () => {
		const orphan = {
			...source(),
			tableId: "018f0000-0000-7000-8000-00000000dead" as LookupTableId,
		};
		// Printing the itemset already refuses a table the naming lacks; the
		// read-back refuses one the snapshot lacks.
		expect(() =>
			lookupChoicesFromNodeset(orphan, data(), new XPathNodeSet([])),
		).toThrow(/not in the loaded fixture snapshot/);
	});

	it("throws the validation-bypass invariant for an unknown column", () => {
		const orphan = {
			...source(),
			valueColumnId: "018f0000-0000-7000-8000-00000000dead" as LookupColumnId,
		};
		expect(() => evaluateLookupChoices(orphan, data())).toThrow(
			/not declared on lookup table/,
		);
	});
});

it("compares leading plain fixture attributes with Core’s numeric inference until a scalar predicate intervenes", async () => {
	const area = lookupMemberIdSchema.parse(
		"018f0000-0000-7000-8000-0000000000d1",
	);
	const rows = ROWS.map((row, i) => ({
		...row,
		attributes: { [area]: ["01", "1", "3"][i] },
	}));
	const fixture = previewLookupData({
		projectRevision: "1",
		rowsByTable: new Map([[TABLE, rows]]),
		definitions: [
			{
				...DEFINITION,
				attributes: [{ id: area, wireName: "area", label: "Area" }],
			},
		],
	});
	const instances = lookupXPathInstances(fixture);
	const context = {
		contextPath: "",
		position: undefined,
		getValue: () => undefined,
		resolveXPathInstance: (id: string) => instances.get(id),
	};
	for (const [predicates, expected] of [
		["[@area = '1']", 2],
		["[@area = '01'][@area != '1']", 0],
		["[@area = '1' and true()]", 1],
		["[true()][@area = '1']", 1],
		["['1' = @area]", 1],
		["[@area != '3']", 2],
	] as const) {
		const expression = `count(instance('clinics')/clinics_list/clinics${predicates})`;
		expect(evaluateRuntime(expression, context)).toBe(expected);
		expect(await evaluateRuntimeAsync(expression, context, {})).toBe(expected);
	}
});

it.each(["plain", "code", "region"])(
	"reads repeated fixture fields with the delivered %s index on both evaluators",
	async (index) => {
		const fixture = previewLookupData({
			projectRevision: "1",
			definitions: [
				{
					...DEFINITION,
					columns: DEFINITION.columns.map((c) => ({
						...c,
						...(c.id === COL_REGION && { repeated: true as const }),
						...(c.wireName === index && { index: "indexed" as const }),
					})),
				},
			],
			rowsByTable: new Map([
				[
					TABLE,
					ROWS.map((row, i) => ({
						...row,
						occurrences: {
							[COL_REGION]: [["west"], [], ["south", "east"]][i].map(
								(text) => ({ text, properties: {} }),
							),
						},
					})),
				],
			]),
		});
		const instances = lookupXPathInstances(fixture);
		const scope = {
			contextPath: "",
			position: undefined,
			getValue: () => undefined,
			resolveXPathInstance: (id: string) => instances.get(id),
		};
		for (const [predicate, expected] of [
			["[region = 'south']", index === "region" ? 1 : "multiple"],
			["[region = 'east']", index === "region" ? 0 : "multiple"],
			["[region = 'east' and true()]", "multiple"],
			["[code != 'c3'][region = '']", 1],
			["[region[2] = 'east']", 1],
		] as const) {
			const expression = `count(instance('clinics')/clinics_list/clinics${predicate})`;
			if (expected === "multiple") {
				expect(() => evaluateRuntime(expression, scope)).toThrow(/multiple/);
				await expect(evaluateRuntimeAsync(expression, scope)).rejects.toThrow(
					/multiple/,
				);
			} else {
				expect(evaluateRuntime(expression, scope)).toBe(expected);
				expect(await evaluateRuntimeAsync(expression, scope)).toBe(expected);
			}
		}
		if (index === "region") {
			const expression =
				"count(instance('clinics')/clinics_list/clinics[region = replace('south!', '!', '')])";
			expect(await evaluateRuntimeAsync(expression, scope)).toBe(1);
		}
	},
);

it.each([
	["dense-id-spans", [1, 2, 0]],
	["covering-index", [1, 2, 0]],
] as const)(
	"resolves ordered indexed choices back to their signed rows under %s",
	async (fixtureIteration, order) => {
		const fixture = previewLookupData({
			projectRevision: "1",
			definitions: [
				{
					...DEFINITION,
					columns: DEFINITION.columns.map((c) =>
						c.id === COL_REGION
							? { ...c, repeated: true, index: "indexed" }
							: c,
					),
				},
			],
			rowsByTable: new Map([
				[
					TABLE,
					ROWS.map((row, i) => ({
						...row,
						occurrences: {
							[COL_REGION]: [["west"], [], ["south", "east"]][i].map(
								(text) => ({ text, properties: {} }),
							),
						},
					})),
				],
			]),
		});
		const instances = lookupXPathInstances(fixture, { fixtureIteration });
		const context = {
			contextPath: "",
			position: undefined,
			getValue: () => undefined,
			resolveXPathInstance: (id: string) => instances.get(id),
		};
		for (const [suffix, indices] of [
			["[true()]", order],
			["[2]", [order[1]]],
		] as const) {
			const path = `instance('clinics')/clinics_list/clinics${suffix}`;
			for (const rows of [
				evaluateRuntime(path, context),
				await evaluateRuntimeAsync(path, context, {}),
			]) {
				expect(lookupChoicesFromNodeset(source(), fixture, rows)).toEqual(
					indices.map((i) => ({
						key: ROWS[i].id,
						value: ROWS[i].values[COL_CODE],
						label: ROWS[i].values[COL_NAME],
					})),
				);
			}
		}
	},
);

it.each([
	[1000, false],
	[1001, true],
	[99999, true],
	[100000, false],
] as const)(
	"uses Android's dense record spans at %i rows: %s",
	(count, expected) => {
		expect(fixtureUsesIdSpans("dense-id-spans", count)).toBe(expected);
		expect(fixtureUsesIdSpans("covering-index", count)).toBe(false);
	},
);

it("keeps the pinned JVM's covering index with colliding fixture names and resized buckets", () => {
	const colliding = Array.from({ length: 128 }, (_, i) =>
		i
			.toString(2)
			.padStart(7, "0")
			.split("")
			.map((bit) => (bit === "0" ? "Aa" : "BB"))
			.join(""),
	);
	expect(coveringFixtureColumn(["alias", "id"])).toBe("alias");
	expect(coveringFixtureColumn(colliding.slice(0, 12))).toBe("AaAaAaBBAaBBBB");
	expect(coveringFixtureColumn(colliding.slice(0, 31))).toBe("AaAaBBBBBBBBAa");
	expect(coveringFixtureColumn(colliding.slice(0, 90))).toBe("AaAaAaBBBBBBAa");
});
