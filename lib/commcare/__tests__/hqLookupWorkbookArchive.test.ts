import { randomBytes } from "node:crypto";
import AdmZip from "adm-zip";
import { expect, it } from "vitest";
import { bufferBytes } from "@/lib/media/randomAccess";
import { LookupWorkbookMismatch } from "../hq/lookupWorkbook";
import { withSelectedLookupWorkbookArchive } from "../hq/lookupWorkbookArchive";

const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const office =
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const relationships =
	"http://schemas.openxmlformats.org/package/2006/relationships";

function sheet(rows: string[]) {
	return `<worksheet xmlns="${spreadsheet}"><sheetData>${rows.map((text, i) => `<row r="${i + 1}">${text}</row>`).join("")}</sheetData></worksheet>`;
}

function cell(coordinate: string, text: string) {
	return `<c r="${coordinate}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function archive(rows: string[], relationTarget = "/xl/worksheets/sheet2.xml") {
	const zip = new AdmZip();
	const add = (name: string, text: string) =>
		zip.addFile(name, Buffer.from(text));
	add(
		"xl/workbook.xml",
		`<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets><sheet name="types" sheetId="1" r:id="rId1"/><sheet name="district" sheetId="2" r:id="rId2"/></sheets></workbook>`,
	);
	add(
		"xl/_rels/workbook.xml.rels",
		`<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${office}/worksheet" Target="${relationTarget}"/></Relationships>`,
	);
	add(
		"xl/worksheets/sheet1.xml",
		sheet([cell("A1", "table_id"), cell("A2", "district")]),
	);
	add("xl/worksheets/sheet2.xml", sheet(rows));
	return zip.toBuffer();
}

const options = () => ({
	maxDecodedBytes: 8 * 1024 * 1024,
	signal: AbortSignal.timeout(10_000),
});

it("reads a native-style assignment workbook by range and preserves the row positions and text", async () => {
	const bytes = archive([
		cell("A1", "UID") + cell("B1", "Group owner"),
		cell("A2", "007") + cell("C2", " A &amp; B "),
		`<c r="A3" t="n"></c>${cell("B3", "North")}`,
		'<c r="A4"><f>1+1</f><v></v></c><c r="B4" t="e"><v>#REF!</v></c>',
	]);
	await withSelectedLookupWorkbookArchive(
		bufferBytes(bytes),
		"district",
		options(),
		async ({ definition, items }) => {
			expect(definition).toEqual([["table_id"], ["district"]]);
			const rows = [];
			for await (const row of items) rows.push(row);
			expect(rows).toEqual([
				["UID", "Group owner"],
				["007", "", " A & B "],
				["", "North"],
				["=1+1", "#REF!"],
			]);
		},
	);
});

it("reads a selected workbook past the inline body limit without requesting its bytes together", async () => {
	const values = Array.from({ length: 90 }, () =>
		randomBytes(11_000).toString("hex"),
	);
	const bytes = archive(values.map((value, i) => cell(`A${i + 1}`, value)));
	expect(bytes.length).toBeGreaterThan(768 * 1024);
	let largestRange = 0;
	let observed = 0;
	const source = bufferBytes(bytes);
	await withSelectedLookupWorkbookArchive(
		{
			size: source.size,
			read(start, length) {
				largestRange = Math.max(largestRange, length);
				return source.read(start, length);
			},
		},
		"district",
		options(),
		async ({ items }) => {
			for await (const [value] of items) expect(value).toBe(values[observed++]);
		},
	);
	expect(observed).toBe(values.length);
	expect(largestRange).toBeLessThanOrEqual(128 * 1024);
});

it.each([
	["numeric text coercion", ['<c r="A1" t="n"><v>7</v></c>'], undefined],
	["cached formula", ['<c r="A1"><f>1+1</f><v>2</v></c>'], undefined],
	["repeated column", [cell("A1", "first") + cell("A1", "second")], undefined],
	["wrong cell row", [cell("A2", "later")], undefined],
	["foreign sheet path", [cell("A1", "name")], "../sheet.xml"],
] as const)(
	"refuses %s before accepting the worksheet",
	async (_case, rows, target) => {
		const bytes = archive([...rows], target);
		await expect(
			withSelectedLookupWorkbookArchive(
				bufferBytes(bytes),
				"district",
				options(),
				async ({ items }) => {
					for await (const _row of items) {
						// Exhaust the worksheet, including archive validation.
					}
				},
			),
		).rejects.toThrow(LookupWorkbookMismatch);
	},
);

it("does not accept a partially consumed workbook", async () => {
	const bytes = archive([cell("A1", "UID"), cell("A2", "value")]);
	await expect(
		withSelectedLookupWorkbookArchive(
			bufferBytes(bytes),
			"district",
			options(),
			async ({ items }) => {
				for await (const _row of items) break;
			},
		),
	).rejects.toThrow(LookupWorkbookMismatch);
});

it("accepts a native cell measured in Unicode code points", async () => {
	const value = "🪷".repeat(20_000);
	const bytes = archive([cell("A1", value)]);
	await withSelectedLookupWorkbookArchive(
		bufferBytes(bytes),
		"district",
		options(),
		async ({ items }) => {
			const held = [];
			for await (const row of items) held.push(row);
			expect(held).toEqual([[value]]);
		},
	);
});

it.each([
	"<ignored>".repeat(130) + "</ignored>".repeat(130),
	`<!--${"a".repeat(530 * 1024)}-->`,
])(
	"bounds unfinished tokens and nesting in worksheet metadata",
	async (markup) => {
		const bytes = archive([cell("A1", "control")]);
		const zip = new AdmZip(bytes);
		const name = "xl/worksheets/sheet2.xml";
		const source = zip
			.readAsText(name)
			.replace("<sheetData>", `${markup}<sheetData>`);
		zip.updateFile(name, Buffer.from(source));
		await expect(
			withSelectedLookupWorkbookArchive(
				bufferBytes(zip.toBuffer()),
				"district",
				options(),
				async ({ items }) => {
					let rows = 0;
					for await (const _row of items) rows++;
					return rows;
				},
			),
		).rejects.toThrow(LookupWorkbookMismatch);
	},
);
