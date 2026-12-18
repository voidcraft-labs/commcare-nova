import type { CaseProperty, CaseType } from "@/lib/domain";
import { hasAuthoredCasePropertyName } from "@/lib/domain/casePropertyName";
import { isDeviceOnlyCaseProperty } from "@/lib/domain/standardCaseProperties";

/** Simple Search fields need a property the server indexes. */
export function isSearchableCaseProperty(property: CaseProperty): boolean {
	return (
		!isDeviceOnlyCaseProperty(property.name) &&
		hasAuthoredCasePropertyName(property)
	);
}

/** Related record IDs and result order use authored properties on a requested
 * record type. Formulas and literal index keys can read other names. */
export function searchRequestProperties(
	caseTypes: readonly CaseType[],
	requestedTypes: readonly string[],
): ReadonlyMap<string, CaseProperty> {
	const requested = new Set(requestedTypes);
	const properties = new Map<string, CaseProperty>();
	for (const type of caseTypes) {
		if (!requested.has(type.name)) continue;
		for (const property of type.properties) {
			if (!properties.has(property.name) && isSearchableCaseProperty(property))
				properties.set(property.name, property);
		}
	}
	return properties;
}
