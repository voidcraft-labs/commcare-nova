import "server-only";

import { z } from "zod";
import { ownRecordValue, recordFromEntries } from "@/lib/domain/records";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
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
	constructor() {
		super(
			"This workbook no longer matches the selected table. You can download just this table from its project space and try again.",
		);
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
	definition: Sheets["definition"],
) {
	const [headers, values] = definition;
	requireMatch(unique(headers));
	const definitionHeaders = [DELETE, "table_id", "is_global?"];
	const definitionValues = ["N", table.tag, table.isGlobal ? "yes" : "no"];
	const indexed: string[] = [];
	for (const [index, name] of table.fields.entries()) {
		const key = `field ${index + 1}`;
		definitionHeaders.push(key);
		definitionValues.push(name);
		const indexKey = `${key}: is_indexed?`;
		if (headers.includes(indexKey)) {
			definitionHeaders.push(indexKey);
			definitionValues.push("yes");
			indexed.push(name);
		}
	}
	for (const [i, name] of table.itemAttributes.entries()) {
		definitionHeaders.push(`property ${i + 1}`);
		definitionValues.push(name);
	}
	for (const [i, field] of table.fields.entries()) {
		for (const [p, prop] of (
			ownRecordValue(table.fieldProperties, field) ?? []
		).entries()) {
			definitionHeaders.push(`field ${i + 1} : property ${p + 1}`);
			definitionValues.push(prop);
		}
	}
	requireMatch(
		same(headers, definitionHeaders) && same(values, definitionValues),
	);
	return indexed;
}

/** Compare the workbook columns with each administrative row in native order.
 * Propertyless fields contribute their first value. For repeated fields the
 * header declares the largest occurrence count, which the rows must prove. */
function selectedLookupRowVerifier(
	table: HqLookupTable,
	headers: readonly string[],
) {
	requireMatch(
		headers[0] === "UID" && headers[1] === DELETE && unique(headers),
	);
	let position = 2;
	const expectColumn = (header: string) =>
		requireMatch(headers[position++] === header);
	const fields = table.fields.map((name) => {
		const properties = ownRecordValue(table.fieldProperties, name) ?? [];
		const start = position;
		if (properties.length === 0) {
			expectColumn(`field: ${name}`);
			return { name, properties, start, occurrences: 0, observed: 0 };
		}
		let occurrences = 0;
		while (
			headers[position] === `${name}: ${properties[0]} ${occurrences + 1}`
		) {
			occurrences++;
			for (const property of properties)
				expectColumn(`${name}: ${property} ${occurrences}`);
			expectColumn(`field: ${name} ${occurrences}`);
		}
		return { name, properties, start, occurrences, observed: 0 };
	});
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
	return {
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
					requireMatch(cells[field.start] === first);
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
								(ownRecordValue(value?.properties, property) ?? ""),
						);
					requireMatch(cells[cell++] === (value?.value ?? ""));
				}
			}
			for (const { name, index } of attributes) {
				const value = ownRecordValue(row.itemAttributes, name);
				requireMatch(typeof value === "string" && cells[index] === value);
			}
			const names = (kind: LookupOwnerKind) => {
				const columns = ownerColumns.get(kind);
				requireMatch(columns !== undefined);
				const result = cells.slice(columns.start, columns.end).filter(Boolean);
				requireMatch(
					unique(result) &&
						result.every(
							(name) =>
								name.length <= 255 &&
								[...name].every((c) => c.charCodeAt(0) >= 32),
						),
				);
				return result;
			};
			return {
				rowId: row.id,
				owners: {
					user: names("user"),
					group: names("group"),
					location: names("location"),
				},
			};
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
	const indexedFields = readWorkbookIndexes(table, sheets.definition);
	const verifier = selectedLookupRowVerifier(table, sheets.items[0]);
	const owners = rows.map((row, i) => verifier.read(row, sheets.items[i + 1]));
	verifier.finish();
	return { indexedFields, owners, workbookDigest: canonicalJsonDigest(sheets) };
}

export type ResolvedLookupPrincipal = {
	kind: LookupOwnerKind;
	name: string;
	id: string;
};
/** A name observed more than once must resolve to one exact identity. */
export function bindWorkbookOwners(
	observation: ReturnType<typeof observeLookupWorkbook>,
	principals: readonly ResolvedLookupPrincipal[],
) {
	const byName = new Map<string, Set<string>>();
	for (const principal of principals) {
		const key = JSON.stringify([principal.kind, principal.name]);
		const ids = byName.get(key) ?? new Set<string>();
		ids.add(principal.id);
		byName.set(key, ids);
	}
	return observation.owners.map((row) => ({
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
	}));
}
