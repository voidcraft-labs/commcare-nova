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
