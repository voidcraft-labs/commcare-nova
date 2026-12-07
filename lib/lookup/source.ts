import { z } from "zod";
import type { LookupManifestHqOrigin, LookupTableDefinition } from "./types";

/** Inventory read by an editor and distribution to a worker are independent. */
export const lookupSourceFactsSchema = z.strictObject({
	inventory: z.enum(["complete", "unavailable"]),
	distribution: z.enum(["global", "assigned"]),
	storage: z.literal("generation").optional(),
	requireRowDetails: z.literal(true).optional(),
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
		table.hq?.source?.fieldLayout?.map(({ name }) => name) ??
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
