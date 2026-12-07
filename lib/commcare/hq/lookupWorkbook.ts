import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import { ownRecordValue, recordFromEntries } from "@/lib/domain/records";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { lookupHqFieldDeclarations } from "../lookup/declarations";
import { hqWorkbookNames } from "../lookup/selectedWorkbookNames";
import type { HqFixtureRow, HqLookupTable } from "./lookupTables";

const literalSheet = z.array(z.array(z.string()));
export const selectedLookupSheets = z.strictObject({
	definition: literalSheet.length(2),
	items: literalSheet.min(1),
});
type Sheets = z.infer<typeof selectedLookupSheets>;
const DELETE = "Delete(Y/N)";
export const lookupOwnerKinds = ["user", "group", "location"] as const;
export type LookupOwnerKind = (typeof lookupOwnerKinds)[number];
export interface WorkbookRowOwners {
	readonly rowId: string;
	readonly owners: Readonly<Record<LookupOwnerKind, readonly string[]>>;
}
export class LookupWorkbookMismatch extends Error {
	constructor(
		message = "This workbook no longer matches the selected table. You can download just this table from its project space and try again.",
	) {
		super(message);
	}
}
function requireMatch(condition: unknown): asserts condition {
	if (!condition) throw new LookupWorkbookMismatch();
}
function unique(values: readonly string[]) {
	return new Set(values).size === values.length;
}
function same(actual: readonly string[], expected: readonly string[]) {
	return (
		actual.length === expected.length &&
		actual.every((v, i) => v === expected[i])
	);
}

/** HQ's restore lists the indexed names, with one instance for each
 * physical declaration. The workbook supplies the declaration ordinals. */
export function workbookIndexesMatchRestore(
	table: Pick<HqLookupTable, "fields">,
	workbook: {
		indexedFields: readonly string[];
		indexedDeclarations?: readonly number[];
	},
	restored: readonly string[],
): boolean {
	const fromWorkbook =
		workbook.indexedDeclarations?.map((ordinal) => table.fields[ordinal]) ??
		workbook.indexedFields;
	return same([...fromWorkbook].sort(), [...restored].sort());
}

/** Row IDs are only candidates at this stage. No workbook can attest coverage
 * of an unreadable fixture list. The fallback requires independent cardinality. */
export function lookupWorkbookCandidates(sheets: Sheets) {
	const [headers, ...rows] = sheets.items;
	requireMatch(
		headers[0] === "UID" && headers[1] === DELETE && unique(headers),
	);
	const ids = rows.map((row) => row[0]);
	requireMatch(ids.every((id) => /^[0-9a-f]{32}$/.test(id)) && unique(ids));
	return ids;
}

function readWorkbookIndexes(
	table: HqLookupTable,
	definition: readonly (readonly string[])[],
) {
	requireMatch(definition.length === 2);
	const [headers, values] = definition;
	requireMatch(unique(headers));
	const definitionHeaders = [DELETE, "table_id", "is_global?"];
	const definitionValues = ["N", table.tag, table.isGlobal ? "yes" : "no"];
	const indexed = new Set<string>();
	const indexedDeclarations: number[] = [];
	for (const [index, name] of table.fields.entries()) {
		const key = `field ${index + 1}`;
		definitionHeaders.push(key);
		definitionValues.push(name);
		const indexKey = `${key}: is_indexed?`;
		if (headers.includes(indexKey)) {
			definitionHeaders.push(indexKey);
			definitionValues.push("yes");
			indexed.add(name);
			indexedDeclarations.push(index);
		}
	}
	for (const [i, name] of table.itemAttributes.entries()) {
		definitionHeaders.push(`property ${i + 1}`);
		definitionValues.push(name);
	}
	for (const [i, field] of lookupHqFieldDeclarations(table).entries()) {
		for (const [p, prop] of field.properties.entries()) {
			definitionHeaders.push(`field ${i + 1} : property ${p + 1}`);
			definitionValues.push(prop);
		}
	}
	requireMatch(
		same(headers, definitionHeaders) && same(values, definitionValues),
	);
	return {
		indexedFields: [...indexed],
		...(new Set(table.fields).size !== table.fields.length && {
			indexedDeclarations,
		}),
	};
}

/** HQ's legacy Excel exporter replaces characters Excel cannot hold, then
 * Openpyxl truncates strings to its cell limit. The administrative value
 * remains authoritative. This projection is used only for worksheet evidence. */
export function hqExportedCell(value: string) {
	const dirty =
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Match the pinned HQ Excel export's explicit code points.
		/[\x00-\x08\x0b-\x1f\x7f-\x84\x86-\x9f\ud800-\udfff\ufdd0-\ufddf\ufffe-\uffff]/gu;
	const cleaned = value.replace(dirty, "?");
	if (cleaned.length <= 32_767) return cleaned;
	return [...cleaned].slice(0, 32_767).join("");
}

/** Compare the workbook columns with each administrative row in native order.
 * Propertyless fields contribute their first value. For repeated fields the
 * header declares the largest occurrence count, which the rows must prove. */
function selectedLookupRowVerifier(
	table: HqLookupTable,
	headers: readonly string[],
	projectCell: (value: string) => string = (value) => value,
	nativeLabels = false,
) {
	requireMatch(
		headers[0] === "UID" &&
			headers[1] === DELETE &&
			(nativeLabels || unique(headers)),
	);
	let position = 2;
	const labels = nativeLabels ? hqWorkbookNames(2000) : undefined;
	labels?.use("UID");
	labels?.use(DELETE);
	const expectColumn = (header: string) =>
		requireMatch(
			headers[position++] === projectCell(labels ? labels.use(header) : header),
		);
	const fields = lookupHqFieldDeclarations(table).map(
		({ name, properties }) => {
			const start = position;
			if (properties.length === 0) {
				expectColumn(`field: ${name}`);
				return { name, properties, start, occurrences: 0, observed: 0 };
			}
			let occurrences = 0;
			for (;;) {
				const next = `${name}: ${properties[0]} ${occurrences + 1}`;
				if (
					headers[position] !== projectCell(labels ? labels.peek(next) : next)
				)
					break;
				occurrences++;
				for (const property of properties)
					expectColumn(`${name}: ${property} ${occurrences}`);
				expectColumn(`field: ${name} ${occurrences}`);
			}
			return { name, properties, start, occurrences, observed: 0 };
		},
	);
	const attributes = table.itemAttributes.map((name) => {
		const index = position;
		expectColumn(`property: ${name}`);
		return { name, index };
	});
	const ownerColumns = new Map<
		LookupOwnerKind,
		{ start: number; end: number }
	>();
	for (const kind of lookupOwnerKinds) {
		const start = position;
		while (headers[position] === `${kind} ${position - start + 1}`) position++;
		ownerColumns.set(kind, { start, end: position });
	}
	requireMatch(position === headers.length);
	const ownerNames = (cells: readonly string[]): WorkbookRowOwners => {
		requireMatch(
			cells.length === headers.length &&
				/^[0-9a-f]{32}$/.test(cells[0]) &&
				cells[1] === "N",
		);
		const names = (kind: LookupOwnerKind) => {
			const columns = ownerColumns.get(kind);
			requireMatch(columns !== undefined);
			const result = cells.slice(columns.start, columns.end).filter(Boolean);
			requireMatch(
				unique(result) &&
					(nativeLabels ||
						result.every(
							(name) =>
								name.length <= 255 &&
								[...name].every((c) => c.charCodeAt(0) >= 32),
						)),
			);
			return result;
		};
		return {
			rowId: cells[0],
			owners: {
				user: names("user"),
				group: names("group"),
				location: names("location"),
			},
		};
	};
	return {
		ownerNames,
		read(row: HqFixtureRow, cells: readonly string[]): WorkbookRowOwners {
			requireMatch(
				cells.length === headers.length &&
					cells[0] === row.id &&
					cells[1] === "N",
			);
			for (const field of fields) {
				// HQ cannot download a row that omits a field in the definition.
				const value = ownRecordValue(row.fields, field.name);
				requireMatch(value !== undefined);
				if (field.properties.length === 0) {
					const first =
						typeof value === "string" ? value : (value[0]?.value ?? "");
					requireMatch(cells[field.start] === projectCell(first));
					continue;
				}
				const values =
					typeof value === "string" ? [{ value, properties: {} }] : value;
				requireMatch(values.length <= field.occurrences);
				field.observed = Math.max(field.observed, values.length);
				let cell = field.start;
				for (let i = 0; i < field.occurrences; i++) {
					const value = values[i];
					for (const property of field.properties)
						requireMatch(
							cells[cell++] ===
								projectCell(ownRecordValue(value?.properties, property) ?? ""),
						);
					requireMatch(cells[cell++] === projectCell(value?.value ?? ""));
				}
			}
			for (const { name, index } of attributes) {
				const value = ownRecordValue(row.itemAttributes, name);
				requireMatch(
					typeof value === "string" && cells[index] === projectCell(value),
				);
			}
			return ownerNames(cells);
		},
		finish() {
			requireMatch(
				fields.every(({ observed, occurrences }) => observed === occurrences),
			);
		},
	};
}

/** Compare exactly the projection that HQ's selected-table exporter writes.
 * Keep the independent administrative cells and row order intact. */
export function observeLookupWorkbook(
	table: HqLookupTable,
	rows: readonly HqFixtureRow[],
	sheets: Sheets,
) {
	const ids = lookupWorkbookCandidates(sheets);
	requireMatch(ids.length === rows.length);
	const indexes = readWorkbookIndexes(table, sheets.definition);
	const verifier = selectedLookupRowVerifier(table, sheets.items[0]);
	const owners = rows.map((row, i) => verifier.read(row, sheets.items[i + 1]));
	verifier.finish();
	return { ...indexes, owners, workbookDigest: canonicalJsonDigest(sheets) };
}

function rectangular(cells: readonly string[], columns: number) {
	requireMatch(cells.length <= columns);
	return Array.from({ length: columns }, (_, index) => cells[index] ?? "");
}

export async function* selectedWorkbookCandidateIds(
	items: AsyncIterable<readonly string[]>,
) {
	let heading = true;
	for await (const cells of items) {
		if (heading) {
			requireMatch(cells[0] === "UID" && cells[1] === DELETE);
			heading = false;
		} else {
			requireMatch(/^[0-9a-f]{32}$/.test(cells[0]) && cells[1] === "N");
			yield cells[0];
		}
	}
	requireMatch(!heading);
}

/** Match a streamed workbook to the same ordered administrative inventory as
 * an inline upload. A worksheet may leave literal empty cells unwritten.
 * Claimed owners remain staging evidence until the last cell and source row
 * have both been verified. The receipt hashes the same grid as inline reads. */
export async function observeOrderedLookupWorkbookRows<InventoryWitness>(
	table: HqLookupTable,
	workbook: {
		readonly definition: readonly string[][];
		readonly items: AsyncIterable<readonly string[]>;
	},
	readInventory: (
		verifyPage: (rows: readonly HqFixtureRow[]) => Promise<void>,
	) => Promise<InventoryWitness>,
	onOwner: (
		owner: WorkbookRowOwners,
		ordinal: number,
		sourceRow: HqFixtureRow,
	) => Promise<void>,
) {
	const [fields, definition] = workbook.definition;
	requireMatch(workbook.definition.length === 2 && fields && definition);
	const normalized = [fields, rectangular(definition, fields.length)];
	const indexes = readWorkbookIndexes(table, normalized);
	const items = workbook.items[Symbol.asyncIterator]();
	try {
		const header = await items.next();
		requireMatch(!header.done);
		const verifier = selectedLookupRowVerifier(
			table,
			header.value,
			hqExportedCell,
			true,
		);
		const digest = createHash("sha256");
		digest.update(
			`{"definition":${JSON.stringify(normalized)},"items":[${JSON.stringify(header.value)}`,
		);
		let count = 0;
		const inventory = await readInventory(async (rows) => {
			for (const row of rows) {
				const item = await items.next();
				requireMatch(!item.done && /^[0-9a-f]{32}$/.test(row.id));
				const cells = rectangular(item.value, header.value.length);
				digest.update(`,${JSON.stringify(cells)}`);
				await onOwner(verifier.read(row, cells), count++, row);
			}
		});
		requireMatch((await items.next()).done);
		verifier.finish();
		return {
			count,
			...indexes,
			inventory,
			workbookDigest: digest.update("]}").digest("hex"),
		};
	} finally {
		await items.return?.();
	}
}

export type ResolvedLookupPrincipal = {
	kind: LookupOwnerKind;
	name: string;
	id: string;
};
/** A name observed more than once must resolve to one exact identity. */
export function workbookOwnerBinder(
	principals: readonly ResolvedLookupPrincipal[],
) {
	const byName = new Map<string, Set<string>>();
	for (const principal of principals) {
		const key = JSON.stringify([principal.kind, principal.name]);
		const ids = byName.get(key) ?? new Set<string>();
		ids.add(principal.id);
		byName.set(key, ids);
	}
	return (row: WorkbookRowOwners) => ({
		rowId: row.rowId,
		owners: recordFromEntries(
			lookupOwnerKinds.map(
				(kind) =>
					[
						kind,
						row.owners[kind].map((name) => {
							const ids = byName.get(JSON.stringify([kind, name]));
							requireMatch(ids?.size === 1);
							return { name, id: [...ids][0] };
						}),
					] as const,
			),
		),
	});
}

export function bindWorkbookOwners(
	observation: ReturnType<typeof observeLookupWorkbook>,
	principals: readonly ResolvedLookupPrincipal[],
) {
	return observation.owners.map(workbookOwnerBinder(principals));
}
