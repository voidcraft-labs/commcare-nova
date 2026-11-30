import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { classifyError } from "@/lib/commcare/validator/gate";
import { runValidation } from "@/lib/commcare/validator/runner";
import { verifyWorkerChoices } from "@/lib/deployment/workerChoiceProof";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import {
	type BlueprintDoc,
	blueprintDocSchema,
	type LookupOptionsSource,
	type SelectOptionsSource,
	simpleSearchInputDef,
} from "@/lib/domain";
import { eq, literal, matchNone, tableColumn } from "@/lib/domain/expression";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import {
	lookupMemberIdSchema,
	lookupRowIdSchema,
} from "@/lib/domain/lookupIds";
import { proseText } from "@/lib/domain/prose";
import { validateLookupRowValues } from "@/lib/lookup/coercion";
import type {
	LookupCellValue,
	LookupDataType,
	LookupFixtureDataSnapshot,
	LookupFixtureRow,
	LookupRevision,
	LookupRowValues,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { lookupSelectSourceRowFindings } from "../selectSourceRows";
import { wireUuid } from "./lookupWireCorpus";

const TABLE = "018f0000-0000-7000-8000-0000000000a1" as LookupTableId;
const OTHER_TABLE = "018f0000-0000-7000-8000-0000000000a2" as LookupTableId;
const VALUE_COL = "018f0000-0000-7000-8000-0000000000b1" as LookupColumnId;
const LABEL_COL = "018f0000-0000-7000-8000-0000000000b2" as LookupColumnId;
const ABSENT_COL = "018f0000-0000-7000-8000-0000000000bf" as LookupColumnId;

const SOURCE: LookupOptionsSource = {
	kind: "lookup",
	tableId: TABLE,
	valueColumnId: VALUE_COL,
	labelColumnId: LABEL_COL,
};

function carrierDoc(source: SelectOptionsSource = SOURCE): BlueprintDoc {
	return buildDoc({
		appName: "Lookup survey",
		modules: [
			{
				name: "Survey",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [
							f({
								kind: "single_select",
								id: "status",
								label: proseText("Status"),
								optionsSource: source,
							}),
						],
					},
				],
			},
		],
	});
}

/** A Search prompt carrying the same choice list a select field would. */
function searchPromptDoc(
	source: LookupOptionsSource = SOURCE,
	address = false,
	widget: "select" | "multi-select" | "checkboxes" = "select",
): BlueprintDoc {
	return buildDoc({
		appName: "Lookup search",
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "status", label: proseText("Status") }],
			},
		],
		modules: [
			{
				uuid: testUuid("module-lookup-search"),
				name: "Patients",
				caseType: "patient",
				caseListMenuItem: {},
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					searchInputs: [
						...(address
							? [
									{
										kind: "address" as const,
										type: "address" as const,
										uuid: testUuid("search-address"),
										name: "home",
										label: "Find an address",
									},
								]
							: []),
						simpleSearchInputDef(
							testUuid("search-status"),
							"status",
							"Status",
							widget,
							"status",
							{
								options: source,
								...(address && {
									addressReceiver: {
										kind: "address" as const,
										source: testUuid("search-address"),
										parts: ["region" as const],
									},
								}),
							},
						),
					],
				},
			},
		],
	});
}

function table(opts?: {
	valueType?: LookupDataType;
	labelType?: LookupDataType;
}): LookupTableDefinition {
	return {
		id: TABLE,
		name: "Statuses",
		tag: "statuses",
		definitionRevision: "1" as LookupRevision,
		columns: [
			{
				id: VALUE_COL,
				wireName: "value",
				label: "Value",
				dataType: opts?.valueType ?? "text",
			},
			{
				id: LABEL_COL,
				wireName: "label",
				label: "Label",
				dataType: opts?.labelType ?? "text",
			},
		],
	};
}

function vals(entries: Record<string, LookupCellValue>): LookupRowValues {
	return entries as LookupRowValues;
}

let rowSeq = 0;
function row(values: LookupRowValues): LookupFixtureRow {
	rowSeq += 1;
	return {
		id: lookupRowIdSchema.parse(wireUuid(`source-row-${rowSeq}`)),
		values,
	};
}

function snapshot(
	definition: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
	rowsTableId: LookupTableId = definition.id,
): LookupFixtureDataSnapshot {
	return {
		projectId: "project-1",
		projectRevision: "1" as LookupRevision,
		definitions: [definition],
		rowsByTable: new Map([[rowsTableId, rows]]),
	};
}

function findings(
	definition: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
) {
	const doc = carrierDoc();
	blueprintDocSchema.parse(toPersistableDoc(doc));
	expect(
		runValidation(doc, {
			kind: "available",
			projectId: "project-1",
			projectRevision: "1" as LookupRevision,
			definitions: [definition],
		}),
	).toEqual([]);
	for (const row of rows)
		expect(
			validateLookupRowValues(definition.columns, row.values).success,
		).toBe(true);
	return lookupSelectSourceRowFindings(doc, snapshot(definition, rows));
}

it.each(["rowValue", "rowLabel", "rowSort"] as const)(
	"checks the known lookup's %s after multiple row filters",
	(slot) => {
		const member = lookupMemberIdSchema.parse(
			"018f0000-0000-7000-8000-0000000000d1",
		);
		const definition = table();
		const definitions = [
			{
				...definition,
				columns: definition.columns.map((col) => ({
					...col,
					properties: [{ id: member, wireName: "lang", label: "Language" }],
				})),
			},
		];
		const rowCol = (columnId: LookupOptionsSource["valueColumnId"]) =>
			({
				kind: "term",
				term: { kind: "table-column", tableId: TABLE, columnId },
			}) as const;
		const rows = {
			kind: "table-rows" as const,
			tableId: TABLE,
			where: [matchNone(), matchNone()],
		};
		for (const [read, problem] of [
			[{ columnId: LABEL_COL, propertyId: member }, "value-detail"],
			[
				{ columnId: LABEL_COL, where: { propertyId: member, equals: "[en]" } },
				"bracket-filter",
			],
			[
				{ columnId: LABEL_COL, where: { propertyId: member, equals: "en" } },
				undefined,
			],
		] as const) {
			const doc = carrierDoc({
				kind: "query",
				rows,
				rowValue: rowCol(VALUE_COL),
				rowLabel: rowCol(LABEL_COL),
				[slot]: rowCol(read),
			});
			const errors = runValidation(doc, {
				kind: "available",
				projectId: "p",
				projectRevision: "1" as LookupRevision,
				definitions,
			}).filter((error) => error.code === "LOOKUP_QUESTION_READ_UNEDITABLE");
			expect(errors.map((error) => error.details?.problem)).toEqual(
				problem ? [problem] : [],
			);
		}
	},
);

it("checks the same worker-facing values for queried and direct Project columns", () => {
	const column = (columnId: LookupColumnId) =>
		({
			kind: "term",
			term: { kind: "table-column", tableId: TABLE, columnId },
		}) as const;
	const query = carrierDoc({
		kind: "query",
		rows: { kind: "table-rows", tableId: TABLE, where: [] },
		rowLabel: column(LABEL_COL),
		rowValue: column(VALUE_COL),
	});
	for (const rows of [
		[],
		[
			row(vals({ [VALUE_COL]: "same key" })),
			row(vals({ [VALUE_COL]: "same key", [LABEL_COL]: "Second" })),
		],
	]) {
		const data = snapshot(table(), rows);
		const findings = (doc: BlueprintDoc) =>
			lookupSelectSourceRowFindings(doc, data).map(({ code, details }) => [
				code,
				details,
			]);
		const direct = findings(carrierDoc());
		expect(direct.length).toBeGreaterThan(0);
		expect(findings(query)).toEqual(direct);
	}
});

describe("lookupSelectSourceRowFindings — blank values", () => {
	it("flags a missing key and a stored empty text as blank values", () => {
		const errors = findings(table(), [
			row(vals({ [LABEL_COL]: "L1" })), // value key absent
			row(vals({ [VALUE_COL]: "", [LABEL_COL]: "L2" })), // stored empty text
			row(vals({ [VALUE_COL]: "ok", [LABEL_COL]: "L3" })),
		]);
		expect(errors.map((e) => e.code)).toEqual([
			"LOOKUP_SELECT_SOURCE_VALUE_BLANK",
		]);
		expect(errors[0].details).toMatchObject({
			offendingRowCount: "2",
			offendingRowPositions: "1,2",
		});
	});
});

describe("lookupSelectSourceRowFindings — whitespace values", () => {
	it("flags space, tab, and newline values while keeping a blank value out of the whitespace set", () => {
		const errors = findings(table(), [
			row(vals({ [VALUE_COL]: "a b", [LABEL_COL]: "L1" })),
			row(vals({ [VALUE_COL]: "a\tb", [LABEL_COL]: "L2" })),
			row(vals({ [VALUE_COL]: "a\nb", [LABEL_COL]: "L3" })),
			row(vals({ [VALUE_COL]: "", [LABEL_COL]: "L4" })), // blank, not whitespace
		]);
		const byCode = new Map(errors.map((e) => [e.code, e]));
		expect(
			byCode.get("LOOKUP_SELECT_SOURCE_VALUE_WHITESPACE")?.details,
		).toMatchObject({ offendingRowCount: "3", offendingRowPositions: "1,2,3" });
		expect(
			byCode.get("LOOKUP_SELECT_SOURCE_VALUE_BLANK")?.details,
		).toMatchObject({ offendingRowCount: "1", offendingRowPositions: "4" });
	});
});

describe("lookupSelectSourceRowFindings — duplicate values", () => {
	it("flags duplicate int values after lexicalization", () => {
		const errors = findings(table({ valueType: "int" }), [
			row(vals({ [VALUE_COL]: 7, [LABEL_COL]: "L1" })),
			row(vals({ [VALUE_COL]: 7, [LABEL_COL]: "L2" })),
			row(vals({ [VALUE_COL]: 8, [LABEL_COL]: "L3" })),
		]);
		expect(errors.map((e) => e.code)).toEqual([
			"LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE",
		]);
		expect(errors[0].details).toMatchObject({
			firstDuplicateValue: "7",
			duplicateValueCount: "1",
			offendingRowCount: "2",
			offendingRowPositions: "1,2",
		});
	});

	it("treats distinct code points as distinct values (uppercase A is not lowercase a)", () => {
		const errors = findings(table(), [
			row(vals({ [VALUE_COL]: "A", [LABEL_COL]: "L1" })),
			row(vals({ [VALUE_COL]: "a", [LABEL_COL]: "L2" })),
		]);
		expect(errors).toEqual([]);
	});

	it("reports the duplicate token a worker sees after Core trims the element", () => {
		const errors = findings(table(), [
			row(vals({ [VALUE_COL]: "x ", [LABEL_COL]: "L1" })),
			row(vals({ [VALUE_COL]: "x", [LABEL_COL]: "L2" })),
		]);
		expect(errors.map((e) => e.code)).toEqual([
			"LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE",
		]);
		expect(errors[0].details).toMatchObject({
			firstDuplicateValue: "x",
			offendingRowPositions: "1,2",
		});
	});

	it("keeps duplicate labels valid when their values are distinct", () => {
		const errors = findings(table(), [
			row(vals({ [VALUE_COL]: "v1", [LABEL_COL]: "Same" })),
			row(vals({ [VALUE_COL]: "v2", [LABEL_COL]: "Same" })),
		]);
		expect(errors).toEqual([]);
	});
});

describe("lookupSelectSourceRowFindings — blank labels", () => {
	it("flags a missing label and a whitespace-only label, but not a padded nonblank label", () => {
		const errors = findings(table(), [
			row(vals({ [VALUE_COL]: "v1" })), // label key absent
			row(vals({ [VALUE_COL]: "v2", [LABEL_COL]: "  " })), // whitespace-only
			row(vals({ [VALUE_COL]: "v3", [LABEL_COL]: "  ok  " })), // valid
		]);
		expect(errors.map((e) => e.code)).toEqual([
			"LOOKUP_SELECT_SOURCE_LABEL_BLANK",
		]);
		expect(errors[0].details).toMatchObject({
			offendingRowCount: "2",
			offendingRowPositions: "1,2",
		});
	});
});

describe("lookupSelectSourceRowFindings — absent from snapshot", () => {
	it("yields no findings when the table is absent from the definitions", () => {
		const otherDefinition: LookupTableDefinition = {
			...table(),
			id: OTHER_TABLE,
		};
		const errors = lookupSelectSourceRowFindings(
			carrierDoc(),
			snapshot(otherDefinition, [
				row(vals({ [LABEL_COL]: "L1" })), // would be blank if it were checked
			]),
		);
		expect(errors).toEqual([]);
	});

	it("holds a source when its worker rows are unavailable", () => {
		const errors = lookupSelectSourceRowFindings(
			carrierDoc(),
			snapshot(table(), [], OTHER_TABLE), // rows keyed under a different id
		);
		expect(errors.map((error) => error.code)).toEqual([
			"LOOKUP_WORKER_SOURCE_UNAVAILABLE",
		]);
	});

	it("yields no findings when the referenced value column is absent from the table", () => {
		const errors = lookupSelectSourceRowFindings(
			carrierDoc({ ...SOURCE, valueColumnId: ABSENT_COL }),
			snapshot(table(), [row(vals({ [LABEL_COL]: "L1" }))]),
		);
		expect(errors).toEqual([]);
	});
});

describe("lookupSelectSourceRowFindings — reported-position cap", () => {
	it("caps reported positions at five while offendingRowCount reports the true total", () => {
		const rows = Array.from({ length: 7 }, () =>
			row(vals({ [LABEL_COL]: "L" })),
		); // seven blank values, valid labels
		const errors = findings(table(), rows);
		expect(errors.map((e) => e.code)).toEqual([
			"LOOKUP_SELECT_SOURCE_VALUE_BLANK",
		]);
		expect(errors[0].details?.offendingRowCount).toBe("7");
		expect(errors[0].details?.offendingRowPositions).toBe("1,2,3,4,5");
		expect(errors[0].details?.offendingRowIds).toBe(
			rows
				.slice(0, 5)
				.map((row) => row.id)
				.join(","),
		);
	});
});

describe("lookupSelectSourceRowFindings — Search prompt owner", () => {
	it("reports an empty Search answer on its module and accepts two labels for the same saved answer", () => {
		// The carrier list names the prompt as its owner, so the finding
		// lands on the module (there is no field) and says "Search field".
		const doc = searchPromptDoc();
		doc.appSettings.runsOnlyOn = "web-apps";
		const errors = lookupSelectSourceRowFindings(
			doc,
			snapshot(table(), [
				row(vals({ [VALUE_COL]: "", [LABEL_COL]: "Open" })),
				row(vals({ [VALUE_COL]: "closed", [LABEL_COL]: "Closed" })),
				row(vals({ [VALUE_COL]: "closed", [LABEL_COL]: "Archived" })),
			]),
		);

		expect(errors.map((e) => e.code)).toEqual([
			"LOOKUP_SELECT_SOURCE_VALUE_BLANK",
		]);
		for (const error of errors) {
			expect(error.scope).toBe("module");
			expect(error.message).toMatch(
				/^Search field "Status" builds its choices/,
			);
			expect(error.location).toEqual({
				scope: "module",
				moduleUuid: testUuid("module-lookup-search"),
				moduleName: "Patients",
				field: `caseListConfig.searchInputs[${testUuid("search-status")}].options`,
			});
		}
	});

	it.each([
		["web-apps", "select", false],
		["android", "select", true],
		[undefined, "select", true],
		["android", "checkboxes", false],
		["web-apps", "multi-select", false],
	] as const)(
		"judges repeated saved values on %s for %s",
		async (platform, widget, refused) => {
			const doc = searchPromptDoc(SOURCE, false, widget);
			doc.appSettings.runsOnlyOn = platform;
			const definition = table();
			const rows = ["Open", "Closed", "Archived"].map((label, i) =>
				row(vals({ [VALUE_COL]: i ? "closed" : "open", [LABEL_COL]: label })),
			);
			const findings = lookupSelectSourceRowFindings(
				doc,
				snapshot(definition, rows),
			);
			expect(
				findings.map((e) => [e.code, e.details?.offendingRowPositions]),
			).toEqual(refused ? [["LOOKUP_SEARCH_ANDROID_DUPLICATE", "2,3"]] : []);
			const receipt = await verifyWorkerChoices(
				doc,
				definition,
				async function* () {
					for (const row of rows) yield { row };
				},
				{
					workerBinding: "search worker",
					rowCount: rows.length,
					reopenRow: async (i) => ({ row: rows[i - 1] }),
				},
			);
			expect(receipt.issues.map((i) => [i.kind, i.firstPositions])).toEqual(
				refused ? [["android-spinner-duplicate", [2, 3]]] : [],
			);
		},
	);

	it("passes a Search prompt whose rows are clean", () => {
		expect(
			lookupSelectSourceRowFindings(
				searchPromptDoc(),
				snapshot(table(), [
					row(vals({ [VALUE_COL]: "open", [LABEL_COL]: "Open" })),
					row(vals({ [VALUE_COL]: "closed", [LABEL_COL]: "Closed" })),
				]),
			),
		).toEqual([]);
	});
});

it.each(
	["plain", "value", "district"].flatMap((index) =>
		["absent", "first", "later"].map((present) => ({ index, present })),
	),
)(
	"reads sparse scalar fields from the physical fixture in forms and Search ($index index, field $present)",
	async ({ index, present }) => {
		const base = table();
		const district = ABSENT_COL;
		const definition: LookupTableDefinition = {
			...base,
			columns: [
				...base.columns,
				{
					id: district,
					wireName: "district",
					label: "District",
					dataType: "text",
				},
			],
		};
		for (const c of definition.columns)
			if (c.wireName === index) c.index = "indexed";
		const source = {
			...SOURCE,
			filter: eq(tableColumn(TABLE, district), literal("north")),
		};
		const rows = ["first", "later"].map((at) => ({
			...row(
				vals({
					[VALUE_COL]: at,
					[LABEL_COL]: at,
					...(at === present && { [district]: "north" }),
				}),
			),
			occurrences: at === present ? {} : { [district]: [] },
		}));
		const data = snapshot(definition, rows);
		const refused =
			index !== "district" &&
			(present === "absent" || (index === "value" && present === "later"));
		for (const doc of [carrierDoc(source), searchPromptDoc(source)]) {
			expect(
				lookupSelectSourceRowFindings(doc, data).map((e) => e.code),
			).toEqual(refused ? ["LOOKUP_CHOICE_FILTER_INVALID_PATH"] : []);
			const result = await verifyWorkerChoices(
				doc,
				definition,
				async function* () {
					for (const row of rows) yield { row };
				},
				{
					rowCount: rows.length,
					workerBinding: "sparse districts",
					reopenRow: async (p) => ({ row: rows[p - 1] }),
				},
			);
			expect(result.issues.map((e) => e.kind)).toEqual(
				refused ? ["invalid-filter-path"] : [],
			);
		}
	},
);

it("keeps filtered-out invalid codes and still checks the same code when offered", () => {
	const doc = carrierDoc({ ...SOURCE, filter: matchNone() });
	const definition = table();
	expect(
		runValidation(doc, {
			kind: "available",
			projectId: "project-1",
			projectRevision: "1" as LookupRevision,
			definitions: [definition],
		}),
	).toEqual([]);
	const data = snapshot(definition, [
		row(vals({ [VALUE_COL]: "bad value", [LABEL_COL]: "Label" })),
	]);
	expect(lookupSelectSourceRowFindings(doc, data)).toEqual([]);
	expect(
		lookupSelectSourceRowFindings(carrierDoc(), data).map(
			(error) => error.code,
		),
	).toEqual(["LOOKUP_SELECT_SOURCE_VALUE_WHITESPACE"]);
});
it("keeps distinct Unicode spellings and non-XML whitespace inside saved values", () => {
	expect(
		findings(table(), [
			row(vals({ [VALUE_COL]: "é", [LABEL_COL]: "Same" })),
			row(vals({ [VALUE_COL]: "e\u0301", [LABEL_COL]: "Same" })),
			row(vals({ [VALUE_COL]: "a\u00a0b", [LABEL_COL]: "Same" })),
		]),
	).toEqual([]);
});

it.each([
	{
		cells: [
			["1", "Upper"],
			["0", "Plain"],
		],
		wrong: [],
	},
	{
		cells: [
			["1", "Upper"],
			["3", "Plain"],
		],
		wrong: [1, 2],
	},
	{
		cells: [
			["0", "Plain"],
			["2", "Upper"],
		],
		wrong: [2],
	},
	{
		cells: [
			["3", "Same"],
			["2", "Same"],
		],
		wrong: [],
	},
	{
		cells: [
			["-1", "Same"],
			["2", "Same"],
		],
		wrong: [1],
	},
	{
		cells: [
			["0", "Plain"],
			["2", "Upper"],
			["0", "Upper"],
		],
		wrong: [],
	},
	{
		cells: [
			["00", "Leading zero"],
			["0", "Plain"],
		],
		wrong: [1],
	},
	{
		cells: [
			["__proto__", "Hidden"],
			["0", "Plain"],
		],
		wrong: [],
	},
])(
	"judges the unique labels and saved positions on a Search picker, including streamed rows: $cells",
	async ({ cells, wrong }) => {
		const doc = searchPromptDoc(SOURCE, true);
		doc.appSettings.runsOnlyOn = "web-apps";
		const definition = table();
		const rows = cells.map(([value, label]) =>
			row(vals({ [VALUE_COL]: value, [LABEL_COL]: label })),
		);
		const findings = lookupSelectSourceRowFindings(
			doc,
			snapshot(definition, rows),
		);
		expect(
			findings.map((e) => [e.code, e.details?.offendingRowPositions]),
		).toEqual(
			wrong.length ? [["LOOKUP_SEARCH_ADDRESS_POSITION", wrong.join(",")]] : [],
		);
		const result = await verifyWorkerChoices(
			doc,
			definition,
			async function* () {
				for (const row of rows) yield { row };
			},
			{
				rowCount: rows.length,
				workerBinding: "address worker",
				reopenRow: async (p) => ({ row: rows[p - 1] }),
			},
		);
		expect(
			result.issues.map((i) => [
				i.kind,
				i.firstPositions.toSorted((a, b) => a - b),
			]),
		).toEqual(wrong.length ? [["address-position", wrong]] : []);
	},
);

it("checks address positions within each answer a Search field can send, in memory and in a worker restore", async () => {
	const district = ABSENT_COL;
	const definition = {
		...table(),
		columns: [
			...table().columns,
			{
				id: district,
				wireName: "district",
				label: "District",
				dataType: "text" as const,
			},
		],
	};
	const region = testUuid("search-region");
	const doc = searchPromptDoc(
		{
			...SOURCE,
			filter: eq(tableColumn(TABLE, district), {
				kind: "term",
				term: { kind: "input", searchInputUuid: region },
			}),
		},
		true,
	);
	const menu = doc.modules[doc.moduleOrder[0]];
	if (!menu.caseListConfig) throw new Error("Missing Search screen");
	menu.caseListConfig.searchInputs.unshift({
		uuid: region,
		name: "region",
		label: "Region",
		kind: "parameter",
		sendAnswer: true,
		type: "text",
	});
	for (const [last, wrong] of [
		["0", []],
		["1", [3]],
	] as const) {
		const rows = [
			["0", "First", "north"],
			["1", "Second", "north"],
			[last, "Other", "south"],
		].map(([v, l, d]) =>
			row(vals({ [VALUE_COL]: v, [LABEL_COL]: l, [district]: d })),
		);
		const findings = lookupSelectSourceRowFindings(
			doc,
			snapshot(definition, rows),
		);
		expect(
			findings.map((e) => [e.code, e.details?.offendingRowPositions]),
		).toEqual(wrong.length ? [["LOOKUP_SEARCH_ADDRESS_POSITION", "3"]] : []);
		const verified = await verifyWorkerChoices(
			doc,
			definition,
			async function* () {
				for (const row of rows) yield { row };
			},
			{
				rowCount: rows.length,
				workerBinding: "search regions",
				reopenRow: async (p) => ({ row: rows[p - 1] }),
			},
		);
		expect(verified.issues.map((i) => [i.kind, i.firstPositions])).toEqual(
			wrong.length ? [["address-position", [3]]] : [],
		);
	}
});

describe("lookupSelectSourceRowFindings — a table with no rows", () => {
	// Core refuses an itemset whose path reaches no row
	// (`ItemSetUtils.populateDynamicChoices`), so the question never opens.
	it("refuses a select whose table has no rows, naming the question and the table", () => {
		const errors = findings(table(), []);
		expect(errors.map((e) => e.code)).toEqual(["LOOKUP_SELECT_SOURCE_EMPTY"]);
		expect(errors[0].message).toBe(
			`Field "status" builds its choices from lookup table "Statuses", which has no rows, so a device won't open the question. Add rows to "Statuses" in Project data, or choose another table for its choices.`,
		);
		expect(userFacingError(errors[0])).toBe(
			`The question "status" in "Visit" gets its choices from "Statuses", which has no rows, so a phone won't open it. You can add rows to "Statuses" in Project data, or choose another table for its choices.`,
		);
		expect(classifyError(errors[0].code)).toBe("environment");
	});

	it("refuses a Search prompt whose table has no rows", () => {
		const errors = lookupSelectSourceRowFindings(
			searchPromptDoc(),
			snapshot(table(), []),
		);
		expect(errors.map((e) => e.code)).toEqual(["LOOKUP_SELECT_SOURCE_EMPTY"]);
		expect(userFacingError(errors[0])).toBe(
			`Search field "Status" gets its choices from "Statuses", which has no rows, so a phone won't open its Search screen. You can add rows to "Statuses" in Project data, or choose another table for its choices.`,
		);
	});

	it("refuses an empty table even when a column is stale, beside the stale column's own finding", () => {
		const doc = carrierDoc({ ...SOURCE, valueColumnId: ABSENT_COL });
		expect(
			lookupSelectSourceRowFindings(doc, snapshot(table(), [])).map(
				(e) => e.code,
			),
		).toEqual(["LOOKUP_SELECT_SOURCE_EMPTY"]);
		expect(
			runValidation(doc, {
				kind: "available",
				projectId: "project-1",
				projectRevision: "1" as LookupRevision,
				definitions: [table()],
			}).map((e) => e.code),
		).toContain("LOOKUP_COLUMN_NOT_AVAILABLE");
	});

	it("passes a filter that leaves no choice over rows that exist", () => {
		const doc = carrierDoc({ ...SOURCE, filter: matchNone() });
		expect(
			lookupSelectSourceRowFindings(
				doc,
				snapshot(table(), [
					row(vals({ [VALUE_COL]: "open", [LABEL_COL]: "Open" })),
				]),
			),
		).toEqual([]);
	});
});

describe("lookupSelectSourceRowFindings — a table CommCare HQ manages", () => {
	// Project data refuses every edit to a table CommCare HQ manages, so a
	// finding over one ends where its rows are changed, never in Project data.
	const managed = (
		managedBy: "commcare-hq" | "nova" = "commcare-hq",
	): LookupTableDefinition => ({
		...table(),
		hq: {
			server: "www",
			domain: "acme-health",
			remoteId: "0a1b2c3d4e5f",
			managedBy,
			broughtInAt: "2026-11-01T09:00:00.000Z",
			refreshedAt: "2026-11-03T22:15:00.000Z",
			takenOverAt: managedBy === "nova" ? "2026-11-04T10:00:00.000Z" : null,
			takenOverBy: managedBy === "nova" ? "user-1" : null,
			goneColumnIds: [],
		},
	});

	it("sends the person to CommCare HQ for a table with no rows", () => {
		const [error] = lookupSelectSourceRowFindings(
			carrierDoc(),
			snapshot(managed(), []),
		);
		expect(error.code).toBe("LOOKUP_SELECT_SOURCE_EMPTY");
		expect(error.details).toMatchObject({ managedInDomain: "acme-health" });
		expect(error.message).toBe(
			`Field "status" builds its choices from lookup table "Statuses", which has no rows, so a device won't open the question. CommCare HQ manages this table in acme-health. You can add rows to it there, then refresh Nova's copy on the table's page, or choose another table for its choices.`,
		);
		expect(userFacingError(error)).toBe(
			`The question "status" in "Visit" gets its choices from "Statuses", which has no rows, so a phone won't open it. CommCare HQ manages this table in acme-health. You can add rows to it there, then refresh Nova's copy on the table's page, or choose another table for its choices.`,
		);
	});

	it("ends every row finding with the managed remedy, in the finding and in the person's words", () => {
		const errors = lookupSelectSourceRowFindings(
			carrierDoc(),
			snapshot(managed(), [
				row(vals({ [LABEL_COL]: "Blank value" })),
				row(vals({ [VALUE_COL]: "a b", [LABEL_COL]: "Spaced" })),
				row(vals({ [VALUE_COL]: "x", [LABEL_COL]: "One" })),
				row(vals({ [VALUE_COL]: "x", [LABEL_COL]: " " })),
			]),
		);
		expect(errors.map((e) => e.code)).toEqual([
			"LOOKUP_SELECT_SOURCE_VALUE_BLANK",
			"LOOKUP_SELECT_SOURCE_VALUE_WHITESPACE",
			"LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE",
			"LOOKUP_SELECT_SOURCE_LABEL_BLANK",
		]);
		const remedy = (alternative: string) =>
			`CommCare HQ manages this table in acme-health. You can change those rows there, then refresh Nova's copy on the table's page, or choose ${alternative}.`;
		const expected = [
			remedy("another value column"),
			remedy("another value column"),
			remedy("another value column"),
			remedy("another label column"),
		];
		for (const [index, error] of errors.entries()) {
			expect(error.details).toMatchObject({ managedInDomain: "acme-health" });
			expect(error.message.endsWith(expected[index])).toBe(true);
			expect(userFacingError(error).endsWith(expected[index])).toBe(true);
			expect(userFacingError(error)).not.toContain("Project data");
		}
	});

	it("keeps the Project data remedy for a table taken over to be managed in Nova", () => {
		const [error] = lookupSelectSourceRowFindings(
			carrierDoc(),
			snapshot(managed("nova"), []),
		);
		expect(error.details?.managedInDomain).toBeUndefined();
		expect(userFacingError(error)).toContain(
			`You can add rows to "Statuses" in Project data`,
		);
	});
});
