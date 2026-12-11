import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import type {
	ArchiveRow,
	StreamingLookupTable,
} from "@/lib/lookup/archiveRows";
import { planLargeWorkbooks } from "../archiveWorkbooks";
import {
	buildLookupFixtures,
	MAX_LOOKUP_FIXTURE_BYTES,
	MAX_LOOKUP_FIXTURE_CELLS,
} from "../fixtures";
import { lookupWireNaming } from "../naming";
import { stagePagedLookupJson } from "../pagedJsonRows";
import { lookupRuntimeRowFindings } from "../runtimeStrings";
import {
	measureStreamedLookupFixtures,
	plannedLookupFixtureBudget,
	suiteWithStreamedRows,
} from "../streamSuite";
import { wireRow, wireTable } from "./lookupWireCorpus";

function data(tag: string, value: string): StreamingLookupTable {
	const definition = wireTable(tag, [{ name: "code", type: "text" }]);
	const row = wireRow(definition, "row", { code: value });
	const item: ArchiveRow = { row, external: new Map(), read: () => undefined };
	return {
		definition,
		count: 1,
		reader: {
			check: async () => {},
			async *rows() {
				yield item;
			},
			reopenRowById: async () => item,
			reopenRow: async (position: number) => {
				if (position !== 1) throw new Error("Unexpected row.");
				return item;
			},
		},
	};
}

it("stages a continued JSON lookup above the former whole-table limits without retaining row bodies", async () => {
	const definition = wireTable("villages", [{ name: "code", type: "text" }]);
	const naming = lookupWireNaming([definition]).tableFor(definition.id);
	const count = 10_001;
	const value = "x".repeat(2048);
	const rowAt = (index: number): ArchiveRow => ({
		row: wireRow(definition, `village-${index}`, { code: `${value}${index}` }),
		external: new Map(),
		read: () => undefined,
	});
	const reopened: string[] = [];
	const last = rowAt(count - 1);
	const staged = await stagePagedLookupJson(
		{
			definition,
			count,
			reader: {
				check: async () => {},
				async *rows() {
					for (let i = 0; i < count; i++) yield rowAt(i);
				},
				reopenRow: async (position) => rowAt(position - 1),
				async reopenRowById(id) {
					reopened.push(id);
					if (last.row.id !== id)
						throw new Error("Unexpected row being transmitted.");
					return last;
				},
			},
		},
		naming,
	);
	if ("issue" in staged) throw new Error(staged.issue);
	expect(staged.rows).toHaveLength(count);
	expect(staged.bytes).toBeGreaterThan(16 * 1024 * 1024);
	expect(reopened).toEqual([]);
	const tail = staged.rows.at(-1);
	expect(tail).toEqual({
		novaRowId: last.row.id,
		contentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
		readContent: expect.any(Function),
	});
	await expect(tail?.readContent()).resolves.toMatchObject({
		fields: { code: [{ value: `${value}${count - 1}` }] },
	});
	expect(reopened).toEqual([last.row.id]);
});

it("emits complete text-only workbook sheets and a suite fixture read by independent XML and ZIP parsers", async () => {
	const one = data("areas", "<007>"),
		two = data("schools", "李 & María");
	const plan = await planLargeWorkbooks([two, one]);
	expect(plan.alternatives).toEqual([]);
	expect(plan.files).toHaveLength(1);
	const [file] = plan.files;
	expect(file.totalWorkbookRows).toBe(7);
	const blob = [];
	for await (const piece of file.open()) blob.push(piece);
	const program =
		"import io,sys,json,zipfile,xml.etree.ElementTree as ET\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nassert z.testzip() is None\nns={'s':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}\nnames=[s.attrib['name'] for s in ET.fromstring(z.read('xl/workbook.xml')).findall('.//s:sheet',ns)]\nprint(json.dumps([[name,[v.text or '' for v in ET.fromstring(z.read('xl/worksheets/sheet%d.xml'%i)).findall('.//s:row[last()]/s:c/s:is/s:t',ns)]] for i,name in enumerate(names,1)]))";
	const read = spawnSync("python3", ["-c", program], {
		input: Buffer.concat(blob),
	});
	expect(read.status, read.stderr.toString()).toBe(0);
	expect(JSON.parse(read.stdout.toString())).toMatchObject([
		["types", expect.any(Array)],
		["areas", ["", "N", "<007>"]],
		["schools", ["", "N", "李 & María"]],
	]);
	const naming = lookupWireNaming([one.definition, two.definition]);
	const empty = buildLookupFixtures(
		naming,
		new Map([
			[one.definition.id, []],
			[two.definition.id, []],
		]),
	);
	const suite = `<suite>${empty.fixtures.map((fixture) => fixture.xml).join("")}</suite>`;
	const chunks = [];
	for await (const part of suiteWithStreamedRows(suite, [two, one]).open())
		chunks.push(part);
	const measured = await measureStreamedLookupFixtures(empty, [two, one]);
	expect(measured.incomplete).toBe(false);
	expect(measured.budget).toMatchObject({
		totalRows: 2,
		totalCells: 2,
		totalBytes:
			Buffer.concat(chunks).byteLength - Buffer.byteLength("<suite></suite>"),
	});
	const parse = spawnSync(
		"python3",
		[
			"-c",
			"import sys,json,xml.etree.ElementTree as ET;print(json.dumps([n.text for n in ET.fromstring(sys.stdin.buffer.read()).iter('code')]))",
		],
		{ input: Buffer.concat(chunks) },
	);
	expect(parse.status, parse.stderr.toString()).toBe(0);
	expect(JSON.parse(parse.stdout.toString())).toEqual(["<007>", "李 & María"]);
});

it("streams a single assigned workbook larger than a worker fixture", async () => {
	const definition = {
		...wireTable("clinics", [{ name: "name", type: "text" }]),
		workerAccess: "assigned" as const,
	};
	const count = 1100;
	const payload = "x".repeat(31_995);
	const rows = Array.from({ length: count }, (_, index) => {
		const suffix = String(index).padStart(5, "0");
		return wireRow(definition, `clinic-${index}`, { name: payload + suffix });
	});
	const rowAt = (index: number): ArchiveRow => ({
		row: rows[index],
		external: new Map(),
		read: () => undefined,
	});
	const table: StreamingLookupTable = {
		definition,
		count,
		reader: {
			check: async () => {},
			async *rows() {
				for (let index = 0; index < count; index++) yield rowAt(index);
			},
			reopenRow: async (position) => rowAt(position - 1),
			reopenRowById: async (id) =>
				rowAt(rows.findIndex((row) => row.id === id)),
		},
	};
	const owners = new Map(
		rows.map(({ id }, i) => [
			id,
			{
				users: [i < count / 2 ? "north" : "south"],
				groups: [],
				locations: [],
			},
		]),
	);
	const plan = await planLargeWorkbooks(
		[table],
		new Map([[definition.id, owners]]),
	);
	expect(plan.alternatives).toEqual([]);
	expect(plan.files).toHaveLength(1);
	const [file] = plan.files;
	expect(file.totalWorkbookRows).toBe(1103);
	expect(file.expected.get(definition.id)).toMatchObject({
		count,
		isGlobal: false,
	});
	const chunks = [];
	for await (const chunk of file.open()) chunks.push(chunk);
	const parsed = spawnSync(
		"python3",
		[
			"-c",
			`
import io, json, sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as book:
    assert book.testzip() is None
    ns = {'s':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
    with book.open('xl/worksheets/sheet2.xml') as data:
        observed = {}
        for _, row in ET.iterparse(data, events=['end']):
            if row.tag != '{' + ns['s'] + '}row' or row.attrib['r'] == '1':
                continue
            _, _, value, user = [text.text or '' for text in row.findall('s:c/s:is/s:t', ns)]
            assert len(value) == 32000
            witness = observed.setdefault(user, [0, value[-5:], value[-5:]])
            witness[0] += 1
            witness[2] = value[-5:]
            row.clear()
    print(json.dumps(observed))
`,
		],
		{ input: Buffer.concat(chunks) },
	);
	expect(parsed.status, parsed.stderr.toString()).toBe(0);
	expect(JSON.parse(parsed.stdout.toString())).toEqual({
		north: [550, "00000", "00549"],
		south: [550, "00550", "01099"],
	});
}, 30_000);

it("keeps the native string limit separate from aggregate fixture and workbook limits", async () => {
	const accepted = data("valid", `${"s".repeat(65_535)} `);
	// This cell fits Excel, but its Java modified UTF-8 representation does not.
	const refused = data("too_long", "🌱".repeat(10_923));
	const naming = lookupWireNaming([accepted.definition, refused.definition]);
	const empty = buildLookupFixtures(
		naming,
		new Map([
			[accepted.definition.id, []],
			[refused.definition.id, []],
		]),
	);
	expect(
		await measureStreamedLookupFixtures(empty, [accepted], true),
	).toMatchObject({ incomplete: false });
	expect(
		await measureStreamedLookupFixtures(empty, [accepted, refused], true),
	).toMatchObject({
		incomplete: true,
		runtimeValueTable: { id: refused.definition.id },
	});
	const workbook = await planLargeWorkbooks([refused]);
	expect(workbook.files).toEqual([]);
	expect(workbook.alternatives).toMatchObject([{ runtimeValueTooLong: true }]);
});

it.each([
	{
		description: "workbook",
		text: "界".repeat(10922) + "\r\n\r\n" + "界".repeat(10922),
	},
	{
		description: "JSON",
		text: "a".repeat(32766) + "\r\n\r\n" + "z".repeat(32766),
	},
])(
	"checks the actual worker string for a Nova-managed table delivered through $description",
	async ({ description, text }) => {
		const table = data("districts", text);
		const { row } = await table.reader.reopenRow(1);
		expect(lookupRuntimeRowFindings(table.definition, [row])).toMatchObject([
			{ code: "LOOKUP_CELL_TEXT_UNREPRESENTABLE" },
		]);
		expect(lookupRuntimeRowFindings(table.definition, [row], true)).toEqual([]);
		const { files, alternatives } = await planLargeWorkbooks([table]);
		if (description === "workbook") {
			expect(files).toHaveLength(1);
			expect(alternatives).toEqual([]);
		} else {
			expect(files).toEqual([]);
			expect(
				alternatives.map((a) => [a.carrier.kind, a.runtimeValueTooLong]),
			).toEqual([["json", undefined]]);
		}
	},
);

it("retains the exact reason when a destination workbook would change a row", async () => {
	const table = data("areas", " 007 ");
	const plan = await planLargeWorkbooks([table]);
	expect(plan.files).toEqual([]);
	expect(plan.alternatives[0].carrier).toEqual({
		kind: "json",
		reason: expect.stringContaining("trim"),
	});
});

it("emits a segmented cell with the identical native bytes and row receipt as its inline spelling", async () => {
	const text = '李&"\\u0000xlsx:0"🍊'.repeat(80);
	const ordinary = data("districts", text),
		segment = data("districts", "");
	const id = segment.definition.columns[0].id;
	const stored = await segment.reader.reopenRow(1);
	const bytes = Buffer.from(text);
	const external: ArchiveRow = {
		row: stored.row,
		external: new Map([
			[JSON.stringify(["cell", id]), { bytes: bytes.length }],
		]),
		read: ({ slot }) => {
			if (slot.kind !== "cell" || slot.columnId !== id) return undefined;
			return (async function* () {
				for (let i = 0; i < bytes.length; i += 11)
					yield bytes.subarray(i, i + 11);
			})();
		},
	};
	segment.reader = {
		...segment.reader,
		async *rows() {
			yield external;
		},
		reopenRow: async () => external,
	};
	const a = await planLargeWorkbooks([ordinary]),
		b = await planLargeWorkbooks([segment]);
	expect(b.alternatives).toEqual([]);
	expect(b.files[0].expected).toEqual(a.files[0].expected);
	const bytesOf = async (input: AsyncIterable<Uint8Array>) => {
		const chunks = [];
		for await (const chunk of input) chunks.push(chunk);
		return Buffer.concat(chunks);
	};
	expect(await bytesOf(b.files[0].open())).toEqual(
		await bytesOf(a.files[0].open()),
	);
});

it("keeps assigned or indexed tables on their verified destination when the workbook would trim a value", async () => {
	for (const restriction of ["assigned", "indexed"]) {
		const table = data("districts", " 007 ");
		if (restriction === "assigned") table.definition.workerAccess = "assigned";
		else
			table.definition = {
				...table.definition,
				columns: table.definition.columns.map((c) => ({
					...c,
					index: "indexed",
				})),
			};
		const plan = await planLargeWorkbooks([table]);
		expect(plan.files).toEqual([]);
		expect(plan.alternatives[0].carrier.kind).toBe("source-reference");
	}
});

it("measures streamed cells and escaped bytes across the former aggregate limits", async () => {
	const inline = data("inline", "existing");
	const streamed = data("paged", "placeholder");
	const naming = lookupWireNaming([inline.definition, streamed.definition]);
	const empty = buildLookupFixtures(
		naming,
		new Map([
			[inline.definition.id, []],
			[streamed.definition.id, []],
		]),
	);
	const planned = plannedLookupFixtureBudget(
		empty,
		new Map([[streamed.definition.id, { rowCount: streamed.count }]]),
	);
	const beforeStream = planned.fixtures.map((fixture) =>
		fixture.tableId === inline.definition.id
			? { ...fixture, cellCount: MAX_LOOKUP_FIXTURE_CELLS }
			: fixture,
	);
	const cells = await measureStreamedLookupFixtures(
		{
			...planned,
			fixtures: beforeStream,
			totalCells: MAX_LOOKUP_FIXTURE_CELLS,
		},
		[streamed],
	);
	expect(cells.incomplete).toBe(false);
	expect(cells.budget.totalCells).toBe(MAX_LOOKUP_FIXTURE_CELLS + 1);

	let consumed = 0;
	const chunk = Buffer.alloc(16_384, "&");
	const page = {
		...streamed,
		reader: {
			...streamed.reader,
			async *rows() {
				for await (const item of streamed.reader.rows()) {
					yield {
						...item,
						async *read() {
							for (let i = 0; i < 400; i++) {
								consumed += chunk.byteLength;
								yield chunk;
							}
						},
					};
				}
			},
		},
	};
	const bytes = await measureStreamedLookupFixtures(planned, [page]);
	expect(bytes.incomplete).toBe(false);
	expect(bytes.budget.totalBytes).toBeGreaterThan(MAX_LOOKUP_FIXTURE_BYTES);
	expect(consumed).toBe(400 * chunk.byteLength);
});
