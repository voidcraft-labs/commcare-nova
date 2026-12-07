import { ownRecordValue, recordFromEntries } from "@/lib/domain/records";

/** Each physical declaration is ordered. A named cell can use properties
 * from more than one of its declarations. */
export function lookupDeclarationProperties(
	declarations: readonly {
		readonly name: string;
		readonly properties: readonly string[];
	}[],
) {
	const propertiesByField = new Map<string, readonly string[]>();
	for (const { name, properties } of declarations) {
		const known = propertiesByField.get(name);
		propertiesByField.set(
			name,
			known ? [...new Set([...known, ...properties])] : properties,
		);
	}
	return recordFromEntries([...propertiesByField]);
}

export function lookupHqFieldDeclarations(definition: {
	readonly fields: readonly string[];
	readonly fieldProperties: Readonly<Record<string, readonly string[]>>;
	readonly exactFieldDeclarations?: readonly {
		readonly name: string;
		readonly properties: readonly string[];
	}[];
}) {
	return (
		definition.exactFieldDeclarations ??
		definition.fields.map((name) => ({
			name,
			properties: ownRecordValue(definition.fieldProperties, name) ?? [],
		}))
	);
}

/** A restore names every indexed declaration, including repetitions, but
 * sorts the names. Only zero or all occurrences are unambiguous for a name. */
export function exactIndexesFromLookupRestore(
	fields: readonly string[],
	indexedNames: readonly string[],
): number[] | null {
	const totals = new Map<string, number>();
	const indexed = new Map<string, number>();
	for (const name of fields) totals.set(name, (totals.get(name) ?? 0) + 1);
	for (const name of indexedNames)
		indexed.set(name, (indexed.get(name) ?? 0) + 1);
	for (const [name, count] of indexed)
		if (count !== totals.get(name)) return null;
	return fields.flatMap((name, ordinal) =>
		indexed.has(name) ? [ordinal] : [],
	);
}
