import { z } from "zod";
import {
	lookupColumnIdSchema,
	lookupMemberIdSchema,
} from "@/lib/domain/lookupIds";
import type { LookupManifestHqOrigin, LookupTableDefinition } from "./types";

/** Inventory read by an editor and distribution to a worker are independent. */
export const lookupSourceFactsSchema = z.strictObject({
	inventory: z.enum(["complete", "unavailable"]),
	distribution: z.enum(["global", "assigned"]),
	storage: z.literal("generation").optional(),
	requireRowDetails: z.literal(true).optional(),
	recoveredFromWorkbook: z.literal(true).optional(),
	/** The source fixture emits one copy of the row's values per field declaration. */
	fieldLayout: z
		.array(
			z.strictObject({
				name: z.string(),
				properties: z.array(z.string()),
			}),
		)
		.optional(),
	rowAttributeLayout: z.array(z.string()).optional(),
	indexEvidence: z.enum(["unobserved", "workbook", "restore"]),
});
export type LookupSourceFacts = z.infer<typeof lookupSourceFactsSchema>;

/** The classic paged list may hide data the selected row read keeps. */
export function needsDetailedTransferReview(
	source: LookupSourceFacts | undefined,
) {
	return (
		source?.storage === "generation" &&
		source.distribution === "global" &&
		!source.requireRowDetails
	);
}

export function requiresLookupTakeoverWorkbook(
	source: LookupSourceFacts | undefined,
) {
	return (
		source?.distribution === "assigned" ||
		source?.recoveredFromWorkbook === true
	);
}

/** A workbook can identify dormant global owners and declaration-specific
 * indexes that a worker restore cannot distinguish. */
export function offersLookupTakeoverWorkbook(
	source: LookupSourceFacts | undefined,
): boolean {
	return (
		source?.inventory === "complete" && !needsDetailedTransferReview(source)
	);
}

/** Legacy managed copies could be born only from a complete global inventory.
 * New restricted or unreadable sources always carry explicit facts. */
export function requiresLookupProjection(
	hq: LookupManifestHqOrigin | undefined,
) {
	return (
		hq?.managedBy === "commcare-hq" &&
		hq.source !== undefined &&
		(hq.source.storage === "generation" ||
			hq.source.inventory !== "complete" ||
			hq.source.distribution === "assigned")
	);
}

/** The authoritative definition's fixture child order, including repeated
 * declarations that share one named storage column upstream. */
export function lookupFixtureFieldNames(
	table: LookupTableDefinition,
): readonly string[] {
	return (
		lookupPhysicalDeclarations(table).fields?.map(({ name }) => name) ??
		table.columns.map(({ wireName }) => wireName)
	);
}

export function matchesLookupFixtureFields(
	table: LookupTableDefinition,
	fields: readonly string[],
) {
	const expected = lookupFixtureFieldNames(table);
	return (
		fields.length === expected.length &&
		fields.every((name, index) => name === expected[index])
	);
}

export function workerLookupUnavailable(name: string) {
	return `“${name}” needs current data for this worker. You can reconnect to its project space and refresh the worker's data in Project data.`;
}

/** A removed source field can still identify historical cells or a reference
 * needing repair. Restore and publish read only HQ's current definition. */
export function currentLookupSourceDefinition(table: LookupTableDefinition) {
	const gone = table.hq?.goneColumnIds;
	if (table.hq?.managedBy !== "commcare-hq" || !gone?.length) return table;
	const ids = new Set(gone);
	return {
		...table,
		columns: table.columns.filter((column) => !ids.has(column.id)),
	};
}

/** Historical inline rows remain in storage across an unreadable refresh or
 * a promotion. Only the current source may be inspected as current inventory. */
export function inlineLookupInventoryAvailable(
	hq: LookupManifestHqOrigin | undefined,
) {
	return (
		hq?.managedBy !== "commcare-hq" ||
		(hq.source?.inventory !== "unavailable" &&
			hq.source?.storage !== "generation")
	);
}

/** Managed copies remember the source's wire declaration order. A local
 * copy binds this layout to identities so column and detail renames carry
 * each declaration with them. A missing layout is the ordinary Nova order. */
export const lookupFixtureLayoutSchema = z.strictObject({
	fields: z
		.array(
			z.strictObject({
				columnId: lookupColumnIdSchema,
				indexed: z.boolean().optional(),
				properties: z.array(lookupMemberIdSchema),
			}),
		)
		.optional(),
	rowAttributes: z.array(lookupMemberIdSchema).optional(),
});
export type LookupFixtureLayout = z.infer<typeof lookupFixtureLayoutSchema>;

export type LookupPhysicalFieldDeclaration = {
	readonly name: string;
	readonly properties: readonly string[];
	readonly indexed?: boolean;
};

type DefinitionShape = Pick<
	LookupTableDefinition,
	"attributes" | "columns" | "fixtureLayout" | "hq"
>;

export function retainedFixtureLayout(
	table: DefinitionShape,
	indexedDeclarations?: readonly number[],
): LookupFixtureLayout | undefined {
	const selected = indexedDeclarations && new Set(indexedDeclarations);
	const source = lookupPhysicalDeclarations(table);
	if (!source.fields && !source.rowAttributes) return undefined;
	const columns = new Map(
		table.columns.map((column) => [column.wireName, column]),
	);
	const attributes = new Map(
		table.attributes?.map((member) => [member.wireName, member.id]),
	);
	return {
		fields: source.fields?.flatMap(({ name, properties, indexed }, ordinal) => {
			const column = columns.get(name);
			if (!column) return [];
			const members = new Map(
				column.properties?.map((member) => [member.wireName, member.id]),
			);
			return [
				{
					columnId: column.id,
					indexed: selected ? selected.has(ordinal) : indexed,
					properties: properties.flatMap((key) => {
						const member = members.get(key);
						return member === undefined ? [] : [member];
					}),
				},
			];
		}),
		rowAttributes: source.rowAttributes?.flatMap((name) => {
			const member = attributes.get(name);
			return member === undefined ? [] : [member];
		}),
	};
}

export function remapRetainedFixtureLayout(
	layout: LookupFixtureLayout,
	ids: ReadonlyMap<string, string>,
): LookupFixtureLayout {
	const column = (id: string) => lookupColumnIdSchema.parse(ids.get(id));
	const member = (id: string) => lookupMemberIdSchema.parse(ids.get(id));
	return {
		fields: layout.fields?.map(({ columnId, properties, indexed }) => ({
			columnId: column(columnId),
			indexed,
			properties: properties.map(member),
		})),
		rowAttributes: layout.rowAttributes?.map(member),
	};
}

export function lookupPhysicalDeclarations(table: DefinitionShape): {
	fields?: readonly LookupPhysicalFieldDeclaration[];
	rowAttributes?: readonly string[];
} {
	const source =
		table.hq?.managedBy === "commcare-hq" ? table.hq.source : undefined;
	if (table.hq?.managedBy === "commcare-hq" || !table.fixtureLayout)
		return {
			fields: source?.fieldLayout,
			rowAttributes: source?.rowAttributeLayout,
		};
	const { fields, rowAttributes } = table.fixtureLayout;
	const columns = new Map(table.columns.map((column) => [column.id, column]));
	// The column's index is the author's; the layout keeps only which of a
	// field's several declarations carries it. A column indexed since the
	// layout was bound, so that no declaration of it is stored indexed, indexes
	// every declaration of its field.
	const chosen = new Set(
		fields?.flatMap(({ columnId, indexed }) => (indexed ? [columnId] : [])),
	);
	const fieldDeclarations = fields?.flatMap(
		({ columnId, properties, indexed }) => {
			const column = columns.get(columnId);
			if (!column) return [];
			const names = new Map(
				column.properties?.map((member) => [member.id, member.wireName]),
			);
			return [
				{
					name: column.wireName,
					indexed:
						column.index === "indexed" &&
						(!chosen.has(columnId) || indexed === true),
					properties: properties.flatMap((propertyId) => {
						const name = names.get(propertyId);
						return name === undefined ? [] : [name];
					}),
				},
			];
		},
	);
	if (fieldDeclarations) {
		const byName = new Map<string, { last: string[]; known: Set<string> }>();
		for (const field of fieldDeclarations) {
			const known = byName.get(field.name)?.known ?? new Set<string>();
			for (const property of field.properties) known.add(property);
			byName.set(field.name, { last: field.properties, known });
		}
		for (const column of table.columns) {
			const names = (column.properties ?? []).map(({ wireName }) => wireName);
			const carried = byName.get(column.wireName);
			if (carried)
				carried.last.push(...names.filter((name) => !carried.known.has(name)));
			else
				fieldDeclarations.push({
					name: column.wireName,
					indexed: column.index === "indexed",
					properties: names,
				});
		}
	}
	const attributes = new Map(
		table.attributes?.map(({ id, wireName }) => [id, wireName]),
	);
	const seen = new Set(rowAttributes);
	return {
		fields: fieldDeclarations,
		rowAttributes:
			rowAttributes &&
			[
				...rowAttributes,
				...[...attributes.keys()].filter((id) => !seen.has(id)),
			].flatMap((id) => {
				const name = attributes.get(id);
				return name === undefined ? [] : [name];
			}),
	};
}
