import "server-only";

import { addAbortSignal, Readable } from "node:stream";
import { crc32 } from "node:zlib";
import { SaxesParser, type SaxesTagNS } from "saxes";
import {
	type Entry,
	fromRandomAccessReaderPromise,
	RandomAccessReader,
} from "yauzl";
import {
	BodyReadError,
	isBodyReadError,
	type RandomAccessBytes,
} from "@/lib/media/randomAccess";
import { selectedLookupItemSheet } from "../lookup/selectedWorkbookNames";
import { TYPES_SHEET } from "../lookup/workbook";
import { LookupWorkbookMismatch } from "./lookupWorkbook";

const SPREADSHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const OFFICE_RELATIONS =
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_RELATIONS =
	"http://schemas.openxmlformats.org/package/2006/relationships";
const RANGE_BYTES = 128 * 1024;
const META_BYTES = 1024 * 1024;
const XLSX_COLUMNS = 16_384;
const XLSX_ROWS = 1_048_576;
const XLSX_CELL_CHARS = 32_767;
const XML_TOKEN_UNITS = 512 * 1024;

function fitsExcelCell(value: string) {
	return (
		value.length <= XLSX_CELL_CHARS || [...value].length <= XLSX_CELL_CHARS
	);
}

function expectWorkbook(condition: unknown): asserts condition {
	if (!condition) throw new LookupWorkbookMismatch();
}

function attribute(tag: SaxesTagNS, name: string): string | undefined {
	return Object.hasOwn(tag.attributes, name)
		? tag.attributes[name]?.value
		: undefined;
}

/** Each inflater input carries a bounded range from the immutable upload. */
class WorkbookRanges extends RandomAccessReader {
	constructor(
		private readonly source: RandomAccessBytes,
		private readonly signal: AbortSignal,
	) {
		super();
	}
	_readStreamForRange(start: number, end: number): Readable {
		const { source, signal } = this;
		return Readable.from(
			(async function* () {
				for (let offset = start; offset < end; ) {
					signal.throwIfAborted();
					const length = Math.min(end - offset, RANGE_BYTES);
					const bytes = await source
						.read(offset, length)
						.catch((cause: unknown) => {
							throw new BodyReadError(
								"Reading the staged lookup workbook failed.",
								{ cause },
							);
						});
					expectWorkbook(bytes.length === length);
					yield Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
					offset += length;
				}
			})(),
		);
	}
}

function parser() {
	const xml = new SaxesParser({ xmlns: true });
	let tokenStart = 0;
	let attributes = 0;
	let depth = 0;
	const advance = () => {
		expectWorkbook(xml.position - tokenStart <= XML_TOKEN_UNITS);
		tokenStart = xml.position;
	};
	xml.on("doctype", () => {
		throw new LookupWorkbookMismatch();
	});
	xml.on("opentagstart", () => {
		advance();
		expectWorkbook(++depth <= 64);
		attributes = 0;
	});
	xml.on("attribute", () => {
		advance();
		expectWorkbook(++attributes <= 128);
	});
	xml.on("comment", advance);
	xml.on("processinginstruction", advance);
	xml.on("text", advance);
	xml.on("cdata", advance);
	xml.on("closetag", () => {
		advance();
		depth--;
	});
	return {
		open(use: (tag: SaxesTagNS) => void) {
			xml.on("opentag", (tag) => {
				advance();
				use(tag);
			});
		},
		close(use: (tag: SaxesTagNS) => void) {
			xml.on("closetag", (tag) => {
				advance();
				depth--;
				use(tag);
			});
		},
		text(use: (text: string) => void) {
			const bounded = (text: string) => {
				advance();
				use(text);
			};
			xml.on("text", bounded);
			xml.on("cdata", bounded);
		},
		end(use: () => void) {
			xml.on("end", use);
		},
		write(input: string) {
			xml.write(input);
			// Saxes retains unfinished text, comments and tag attributes. Its
			// absolute position advances even when it has emitted no event.
			expectWorkbook(xml.position - tokenStart <= XML_TOKEN_UNITS);
		},
		finish() {
			xml.close();
		},
	};
}

/** Each decompressed entry must reach its declared length and checksum before
 * its observations can authorize a write. No parsed XML tree is retained. */
async function* parseXmlPart<T>(
	entry: Entry,
	stream: Readable,
	xml: ReturnType<typeof parser>,
	take: () => T[],
	signal: AbortSignal,
): AsyncGenerator<T> {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let bytes = 0;
	let crc = 0;
	try {
		for await (const buffer of addAbortSignal(
			signal,
			stream,
		) as AsyncIterable<Buffer>) {
			bytes += buffer.byteLength;
			expectWorkbook(bytes <= entry.uncompressedSize);
			crc = crc32(buffer, crc);
			xml.write(decoder.decode(buffer, { stream: true }));
			yield* take();
		}
		expectWorkbook(bytes === entry.uncompressedSize && crc === entry.crc32);
		xml.write(decoder.decode());
		xml.finish();
		yield* take();
	} catch (error) {
		workbookFormatError(error, signal);
	}
}

function columnFromAddress(address: string | undefined, row: number) {
	const parts = address?.match(/^([A-Z]{1,3})([1-9][0-9]{0,6})$/);
	expectWorkbook(parts && Number(parts[2]) === row);
	let column = 0;
	for (const letter of parts[1])
		column = 26 * column + letter.charCodeAt(0) - 64;
	expectWorkbook(column >= 1 && column <= XLSX_COLUMNS);
	return column - 1;
}

/** Selected HQ downloads use inline text, produced by Openpyxl's write-only
 * writer. Keep cell spelling even where the text resembles a number. */
function worksheetRows(rowLimit: number) {
	const xml = parser();
	const ancestors: string[] = [];
	let number = 0;
	let sheetDataSeen = false;
	let row: string[] | undefined;
	let cell:
		| {
				column: number;
				type: string;
				value: string;
				formula?: string;
				text: "value" | "formula" | null;
		  }
		| undefined;
	let rows: string[][] = [];
	xml.open((tag) => {
		const parent = ancestors.at(-1);
		const local = tag.local;
		if (ancestors.length === 0)
			expectWorkbook(tag.uri === SPREADSHEET && local === "worksheet");
		if (tag.uri === SPREADSHEET) {
			expectWorkbook(local !== "mergeCells");
			if (local === "sheetData") {
				expectWorkbook(parent === "worksheet" && !sheetDataSeen);
				sheetDataSeen = true;
			} else if (local === "row") {
				number++;
				expectWorkbook(
					parent === "sheetData" &&
						attribute(tag, "r") === String(number) &&
						number <= rowLimit,
				);
				row = [];
			} else if (local === "c") {
				expectWorkbook(parent === "row" && row);
				const column = columnFromAddress(attribute(tag, "r"), number);
				expectWorkbook(column >= row.length);
				const type = attribute(tag, "t") ?? "n";
				expectWorkbook(
					type === "inlineStr" ||
						type === "str" ||
						type === "n" ||
						type === "e",
				);
				cell = { column, type, value: "", text: null };
			} else if (local === "f") {
				// Openpyxl writes strings beginning with "=" as formulas. Keep the
				// source spelling and never use a workbook's cached result.
				expectWorkbook(
					cell &&
						parent === "c" &&
						cell.type === "n" &&
						cell.formula === undefined &&
						Object.keys(tag.attributes).length === 0,
				);
				cell.formula = "=";
				cell.text = "formula";
			} else if (local === "t" && cell) {
				expectWorkbook(
					cell.type === "inlineStr" && (parent === "is" || parent === "r"),
				);
				cell.text = "value";
			} else if (local === "v" && cell) {
				expectWorkbook(cell.type !== "inlineStr" && parent === "c");
				cell.text = "value";
			}
		} else {
			expectWorkbook(row === undefined);
		}
		ancestors.push(local);
	});
	const readText = (text: string) => {
		if (!cell?.text) return;
		if (cell.text === "formula") {
			expectWorkbook(cell.formula !== undefined);
			cell.formula += text;
			expectWorkbook(fitsExcelCell(cell.formula));
		} else {
			cell.value += text;
			expectWorkbook(fitsExcelCell(cell.value));
		}
	};
	xml.text(readText);
	xml.close((tag) => {
		if (tag.uri === SPREADSHEET && cell) {
			if (tag.local === "t" || tag.local === "v" || tag.local === "f")
				cell.text = null;
			if (tag.local === "c") {
				expectWorkbook(
					row &&
						(cell.type !== "n" || cell.value === "") &&
						cell.formula !== "=",
				);
				while (row.length < cell.column) row.push("");
				row.push(cell.formula ?? cell.value);
				cell = undefined;
			}
		}
		if (tag.uri === SPREADSHEET && tag.local === "row") {
			expectWorkbook(row && cell === undefined);
			rows.push(row);
			row = undefined;
		}
		ancestors.pop();
	});
	xml.end(() => expectWorkbook(sheetDataSeen));
	return {
		xml,
		take() {
			const ready = rows;
			rows = [];
			return ready;
		},
	};
}

function workbookFormatError(error: unknown, signal: AbortSignal): never {
	signal.throwIfAborted();
	if (isBodyReadError(error) || error instanceof LookupWorkbookMismatch)
		throw error;
	throw new LookupWorkbookMismatch();
}

/** Open the two worksheets of one literal selected-table download. The row
 * iterator is valid only while use owns the archive and must be exhausted
 * before publishing the verified result. */
export async function withSelectedLookupWorkbookArchive<T>(
	source: RandomAccessBytes,
	tag: string,
	options: { maxDecodedBytes: number; signal: AbortSignal },
	use: (sheets: {
		readonly definition: readonly string[][];
		readonly items: AsyncIterable<readonly string[]>;
	}) => Promise<T>,
): Promise<T> {
	const { signal, maxDecodedBytes } = options;
	const zip = await fromRandomAccessReaderPromise(
		new WorkbookRanges(source, signal),
		source.size,
		{
			autoClose: false,
			lazyEntries: true,
			strictFileNames: true,
			validateEntrySizes: true,
		},
	).catch((error: unknown) => workbookFormatError(error, signal));
	try {
		const entries = new Map<string, Entry>();
		let declared = 0;
		try {
			for await (const entry of zip.eachEntry()) {
				expectWorkbook(entries.size < 5_000 && !entries.has(entry.fileName));
				declared += entry.uncompressedSize;
				expectWorkbook(
					Number.isSafeInteger(declared) && declared <= maxDecodedBytes,
				);
				entries.set(entry.fileName, entry);
			}
		} catch (error) {
			workbookFormatError(error, signal);
		}
		const open = async (path: string) => {
			const entry = entries.get(path);
			expectWorkbook(entry);
			signal.throwIfAborted();
			return {
				entry,
				stream: await zip
					.openReadStreamPromise(entry)
					.catch((error: unknown) => workbookFormatError(error, signal)),
			};
		};
		const metadata = async (
			path: string,
			observe: (tag: SaxesTagNS) => void,
		) => {
			const { entry, stream } = await open(path);
			if (entry.uncompressedSize > META_BYTES) {
				stream.destroy();
				throw new LookupWorkbookMismatch();
			}
			const xml = parser();
			xml.open(observe);
			for await (const _part of parseXmlPart(
				entry,
				stream,
				xml,
				() => [],
				signal,
			)) {
				// Metadata is projected by the SAX callback.
			}
		};
		const sheets = new Map<string, string>();
		await metadata("xl/workbook.xml", (node) => {
			if (node.uri !== SPREADSHEET || node.local !== "sheet") return;
			const name = attribute(node, "name");
			const id = Object.values(node.attributes).find(
				(attr) => attr.uri === OFFICE_RELATIONS && attr.local === "id",
			)?.value;
			expectWorkbook(name && id && !sheets.has(name) && sheets.size < 2);
			sheets.set(name, id);
		});
		const definitions = sheets.get(TYPES_SHEET);
		const itemSheet = selectedLookupItemSheet([...sheets.keys()], tag);
		const items = itemSheet && sheets.get(itemSheet);
		expectWorkbook(definitions && items && definitions !== items);
		const locations = new Map<string, string>();
		await metadata("xl/_rels/workbook.xml.rels", (node) => {
			if (node.uri !== PACKAGE_RELATIONS || node.local !== "Relationship")
				return;
			const id = attribute(node, "Id");
			if (id !== definitions && id !== items) return;
			const target = attribute(node, "Target");
			expectWorkbook(
				id &&
					!locations.has(id) &&
					attribute(node, "Type") === `${OFFICE_RELATIONS}/worksheet` &&
					attribute(node, "TargetMode") !== "External" &&
					target,
			);
			const path = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
			expectWorkbook(/^xl\/worksheets\/[A-Za-z0-9_-]+\.xml$/.test(path));
			locations.set(id, path);
		});
		const definitionPath = locations.get(definitions);
		const itemsPath = locations.get(items);
		expectWorkbook(definitionPath && itemsPath && definitionPath !== itemsPath);
		async function* rows(path: string, limit: number) {
			const parsed = worksheetRows(limit);
			const { entry, stream } = await open(path);
			yield* parseXmlPart(entry, stream, parsed.xml, parsed.take, signal);
		}
		const definition: string[][] = [];
		for await (const row of rows(definitionPath, 2)) definition.push(row);
		expectWorkbook(definition.length === 2);
		let checked = false;
		const workbookRows = (async function* () {
			yield* rows(itemsPath, XLSX_ROWS);
			checked = true;
		})();
		try {
			const result = await use({ definition, items: workbookRows });
			expectWorkbook(checked);
			return result;
		} finally {
			await workbookRows.return(undefined);
		}
	} finally {
		zip.close();
	}
}
