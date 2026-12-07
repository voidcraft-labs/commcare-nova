import { recordFromEntries } from "@/lib/domain/records";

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
