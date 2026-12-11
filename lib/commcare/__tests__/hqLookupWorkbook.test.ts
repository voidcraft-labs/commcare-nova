import { expect, it } from "vitest";
import * as XLSX from "xlsx";
import { selectedWorkbookGrids } from "@/lib/agent/officeConversion";
import { selectedLookupItemSheet } from "@/lib/commcare/lookup/selectedWorkbookNames";
import asymmetricNativeWorkbook from "@/proof/hq-reads/worker-choice-journeys/asymmetric-lookup-native-workbook.json";
import {
	bindWorkbookOwners,
	lookupWorkbookCandidates,
	observeLookupWorkbook,
	observeOrderedLookupWorkbookRows,
	selectedLookupSheets,
} from "../hq/lookupWorkbook";

const rowId = "1".repeat(32);
const table = {
	id: "2".repeat(32),
	tag: "clinics",
	isGlobal: false,
	fields: ["code", "name"],
	fieldProperties: { code: [], name: ["lang"] },
	itemAttributes: ["region"],
};
const row: import("../hq/lookupTables").HqFixtureRow = {
	id: rowId,
	itemAttributes: { region: "north" },
	fields: {
		code: [
			{ value: " 007 ", properties: {} },
			{ value: "another", properties: {} },
		],
		name: [
			{ value: "", properties: { lang: "sw" } },
			{ value: " North ", properties: {} },
		],
	},
};
const def = [
	[
		"Delete(Y/N)",
		"table_id",
		"is_global?",
		"field 1",
		"field 2",
		"field 2: is_indexed?",
		"property 1",
		"field 2 : property 1",
	],
	["N", "clinics", "no", "code", "name", "yes", "region", "lang"],
];
const items = [
	[
		"UID",
		"Delete(Y/N)",
		"field: code",
		"name: lang 1",
		"field: name 1",
		"name: lang 2",
		"field: name 2",
		"property: region",
		"group 1",
	],
	[rowId, "N", " 007 ", "sw", "", "", " North ", "north", "Clinic team"],
];
function bytes(
	definition: string[][],
	values: string[][],
	alter?: (book: XLSX.WorkBook) => void,
) {
	const book = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(
		book,
		XLSX.utils.aoa_to_sheet(definition),
		"types",
	);
	XLSX.utils.book_append_sheet(
		book,
		XLSX.utils.aoa_to_sheet(values),
		"clinics",
	);
	alter?.(book);
	return XLSX.write(book, { bookType: "xlsx", type: "buffer" });
}
it("joins the selected native workbook facts to exact ordered source identities without flattening the independent occurrence data", () => {
	const selected = selectedLookupSheets.parse(
		selectedWorkbookGrids(bytes(def, items), "clinics"),
	);
	const observed = observeLookupWorkbook(table, [row], selected);
	expect(lookupWorkbookCandidates(selected)).toEqual([rowId]);
	expect(observed).toMatchObject({
		indexedFields: ["name"],
		owners: [
			{ rowId, owners: { group: ["Clinic team"], user: [], location: [] } },
		],
	});
	expect(
		bindWorkbookOwners(observed, [
			{ id: "group-id", kind: "group", name: "Clinic team" },
		])[0].owners.group,
	).toEqual([{ id: "group-id", name: "Clinic team" }]);
	expect(() => bindWorkbookOwners(observed, [])).toThrow();
	expect(() =>
		bindWorkbookOwners(
			observed,
			["a", "b"].map((id) => ({ id, kind: "group", name: "Clinic team" })),
		),
	).toThrow();
});
it("reads the exact selected workbook exported by HQ for asymmetric declarations", () => {
	const { table, rows, workbook } = asymmetricNativeWorkbook;
	expect(observeLookupWorkbook(table, rows, workbook)).toEqual({
		indexedFields: ["name"],
		indexedDeclarations: [0],
		workbookDigest:
			"b76d85eac4ce6c870e476133b95221252a48a2b2a41a2fd765671164899069fa",
		owners: [
			{ rowId: rows[0].id, owners: { group: [], user: [], location: [] } },
		],
	});
});

it("verifies asymmetric field declarations and their physical index flags", () => {
	const source = {
		...table,
		fields: ["name", "name"],
		fieldProperties: { name: ["lang"] },
		exactFieldDeclarations: [
			{ name: "name", properties: [] },
			{ name: "name", properties: ["lang"] },
		],
		itemAttributes: [],
	};
	const definition = [
		[
			"Delete(Y/N)",
			"table_id",
			"is_global?",
			"field 1",
			"field 1: is_indexed?",
			"field 2",
			"field 2 : property 1",
		],
		["N", "clinics", "no", "name", "yes", "name", "lang"],
	];
	const sourceRow = {
		id: rowId,
		fields: { name: [{ value: "North", properties: { lang: "en" } }] },
	};
	const grid = [
		[
			"UID",
			"Delete(Y/N)",
			"field: name",
			"name: lang 1",
			"field: name 1",
			"group 1",
		],
		[rowId, "N", "North", "en", "North", "Clinic team"],
	];
	expect(
		observeLookupWorkbook(source, [sourceRow], { definition, items: grid }),
	).toMatchObject({
		indexedFields: ["name"],
		indexedDeclarations: [0],
		owners: [
			{ rowId, owners: { group: ["Clinic team"], user: [], location: [] } },
		],
	});
});

it("pads native repeated values row by row and checks the final widest occurrence", () => {
	const shortId = "3".repeat(32);
	const shortRow = {
		...row,
		id: shortId,
		fields: { code: "short", name: [] },
	};
	const [headers, wide] = items;
	const short = [shortId, "N", "short", "", "", "", "", "north", ""];
	const matching = { definition: def, items: [headers, short, wide] };
	expect(
		observeLookupWorkbook(table, [shortRow, row], matching).owners,
	).toEqual([
		{ rowId: shortId, owners: { user: [], group: [], location: [] } },
		{ rowId, owners: { user: [], group: ["Clinic team"], location: [] } },
	]);
	expect(() =>
		observeLookupWorkbook(table, [shortRow], {
			...matching,
			items: [headers, short],
		}),
	).toThrow();
	expect(() =>
		observeLookupWorkbook(table, [row, shortRow], matching),
	).toThrow();
	expect(() =>
		observeLookupWorkbook(table, [shortRow, row], {
			...matching,
			items: matching.items.map((cells) =>
				cells.filter((_, i) => i !== 5 && i !== 6),
			),
		}),
	).toThrow();
});

it("keeps the inline receipt for sparse workbook rows and preserves ordered assignments across source pages", async () => {
	const shortId = "3".repeat(32);
	const shortRow = {
		...row,
		id: shortId,
		fields: { code: "short", name: [] },
	};
	const [headers, wide] = items;
	const short = [shortId, "N", "short", "", "", "", "", "north"];
	const inline = observeLookupWorkbook(table, [shortRow, row], {
		definition: def,
		items: [headers, [...short, ""], wide],
	});
	const staged: unknown[] = [];
	const observed = await observeOrderedLookupWorkbookRows(
		table,
		{
			definition: def,
			items: (async function* () {
				yield headers;
				yield short;
				yield wide;
			})(),
		},
		async (verifyPage) => {
			await verifyPage([shortRow]);
			expect(staged).toEqual([[0, inline.owners[0]]]);
			await verifyPage([row]);
			return "verified inventory";
		},
		async (owner, ordinal) => {
			staged.push([ordinal, owner]);
		},
	);
	expect(staged).toEqual(inline.owners.map((owner, i) => [i, owner]));
	expect(observed).toEqual({
		count: 2,
		indexedFields: inline.indexedFields,
		workbookDigest: inline.workbookDigest,
		inventory: "verified inventory",
	});
});

it.each(["unverified inventory", "trailing row", "missing row"] as const)(
	"issues no streamed receipt with %s",
	async (fault) => {
		await expect(
			observeOrderedLookupWorkbookRows(
				table,
				{
					definition: def,
					items: (async function* () {
						yield items[0];
						if (fault !== "missing row") yield items[1];
						if (fault === "trailing row") yield items[1];
					})(),
				},
				async (verifyPage) => {
					await verifyPage([row]);
					if (fault === "unverified inventory") throw new Error(fault);
				},
				async () => {},
			),
		).rejects.toThrow();
	},
);

it.each([
	"extra-sheet",
	"formula",
	"typed-number",
	"stale-id",
	"duplicate-row",
	"stale-value",
	"schema",
] as const)("refuses %s before issuing an attestation", (fault) => {
	const data = structuredClone(items),
		schema = structuredClone(def);
	if (fault === "stale-id") data[1][0] = "3".repeat(32);
	if (fault === "duplicate-row") data.push(data[1]);
	if (fault === "stale-value") data[1][2] = "007";
	if (fault === "schema") schema[1][7] = "other";
	const workbook = bytes(schema, data, (book) => {
		if (fault === "extra-sheet")
			XLSX.utils.book_append_sheet(
				book,
				XLSX.utils.aoa_to_sheet([["unrelated"]]),
				"unrelated",
			);
		if (fault === "formula")
			book.Sheets.clinics.C2 = { f: "1+1", v: " 007 ", t: "s" };
		if (fault === "typed-number") book.Sheets.clinics.C2 = { v: 7, t: "n" };
	});
	expect(() =>
		observeLookupWorkbook(
			table,
			[row],
			selectedLookupSheets.parse(selectedWorkbookGrids(workbook, "clinics")),
		),
	).toThrow();
});

it.each([
	["Sheet", "Sheet"],
	["sheet", "sheet1"],
	["SHEET", "SHEET1"],
])("opens the named worksheet HQ wrote for a table tagged %s", (tag, title) => {
	expect(selectedLookupItemSheet(["types", title], tag)).toBe(title);
	expect(
		selectedLookupItemSheet(["types", title, "unrelated"], tag),
	).toBeUndefined();
	expect(selectedLookupItemSheet(["types", "elsewhere"], tag)).toBeUndefined();
});

it("checks HQ's case-distinct worksheet and column aliases using the full source definition", async () => {
	expect(selectedLookupItemSheet(["types", "Types1"], "Types")).toBe("Types1");
	const source = {
		...table,
		tag: "Types",
		fields: ["code", "Code"],
		fieldProperties: { code: [], Code: [] },
		itemAttributes: [],
	};
	const administrative = {
		id: rowId,
		fields: { code: "first", Code: "second" },
		itemAttributes: {},
	};
	const group = `long native name\t${"a".repeat(256)}`;
	const held: string[] = [];
	const receipt = await observeOrderedLookupWorkbookRows(
		source,
		{
			definition: [
				["Delete(Y/N)", "table_id", "is_global?", "field 1", "field 2"],
				["N", "Types", "no", "code", "Code"],
			],
			items: (async function* () {
				yield ["UID", "Delete(Y/N)", "field: code", "field: Code1", "group 1"];
				yield [rowId, "N", "first", "second", group];
			})(),
		},
		(verifyPage) => verifyPage([administrative]),
		async (entry) => {
			held.push(...entry.owners.group);
		},
	);
	expect(receipt.count).toBe(1);
	expect(held).toEqual([group]);
});
