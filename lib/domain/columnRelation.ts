// lib/domain/columnRelation.ts
//
// The case a property column reads. A column with no `via` shows a property
// of the list's own case; a column with one shows a property of the case its
// indices reach, whose type the catalog gives the walk exactly as it gives a
// `prop` read's (`expression/relationDestination.ts`): `parent` reaches the
// catalog's parent type and every other index the type its step names.

import { partAnswer } from "./answers";
import type { CaseProperty, CaseType } from "./blueprint";
import type { CasePropertyDataType } from "./casePropertyTypes";
import { CaseRelationCatalog } from "./caseRelations";
import { casePropertyIn, caseTypeIn } from "./caseTypes";
import { humanizeId } from "./idSlug";
import type { Column, PropertyColumn } from "./modules";
import { proseText } from "./prose";
import {
	isStandardCaseListProperty,
	STANDARD_CASE_LIST_PROPERTY_DATA_TYPES,
} from "./standardCaseProperties";
import { USERCASE_BUILT_IN_KEYS, USERCASE_CASE_TYPE } from "./usercase";
import type { UserProperty } from "./users";

export function reachedPropertyType(
	column: Pick<PropertyColumn, "via" | "field">,
	origin: string,
	types: readonly CaseType[],
): CasePropertyDataType {
	const scope = columnPropertyScope(column, origin, types);
	return commonReachedPropertyType(
		column.field,
		scope.open,
		scope.types.map(
			(name) => casePropertyIn(types, name, column.field)?.data_type,
		),
	);
}

export function commonReachedPropertyType(
	name: string,
	open: boolean,
	opinions: readonly (CasePropertyDataType | undefined)[],
): CasePropertyDataType {
	if (isStandardCaseListProperty(name))
		return STANDARD_CASE_LIST_PROPERTY_DATA_TYPES[name];
	const type = opinions[0];
	return !open && type !== undefined && opinions.every((one) => one === type)
		? type
		: "text";
}

// Resolve every column against the links in the exact catalog handed
// to this projection. Those can include links inferred from the forms.
export const columnRelations = partAnswer(
	"case links for property columns",
	(types: readonly CaseType[]) => new CaseRelationCatalog(types).seal(),
);

export function columnPropertyScope(
	column: Pick<PropertyColumn, "via">,
	listCaseType: string | undefined,
	caseTypes: readonly CaseType[],
) {
	if (listCaseType === undefined) return { types: [], open: false };
	if (column.via === undefined) return { types: [listCaseType], open: false };
	return columnRelations(caseTypes).reached(listCaseType, column.via);
}

const declaringTypes = partAnswer(
	"case types declaring each property for open links",
	(types: readonly CaseType[]) => {
		const byName = new Map<string, string[]>();
		for (const type of types) {
			for (const { name } of type.properties) {
				const owners = byName.get(name);
				if (owners) owners.push(type.name);
				else byName.set(name, [type.name]);
			}
		}
		return byName;
	},
);

/** An open native index is also a dependency of each declared case type that
 * holds the named property. A read can reach a row from outside the catalog. */
export function columnPropertyBindings(
	column: Pick<PropertyColumn, "via" | "field">,
	listCaseType: string,
	caseTypes: readonly CaseType[],
): readonly string[] {
	const scope = columnPropertyScope(column, listCaseType, caseTypes);
	if (!scope.open) return scope.types;
	return [
		...new Set([
			...scope.types,
			...(declaringTypes(caseTypes).get(column.field) ?? []),
		]),
	].sort();
}

export function canBindWorkerColumnField(field: string): boolean {
	return (
		!isStandardCaseListProperty(field) &&
		!USERCASE_BUILT_IN_KEYS.includes(field)
	);
}

/** System values win over a similarly named profile field in HQ's user-case sync. */
export function namedWorkerColumnProperty(
	field: string,
	properties: readonly UserProperty[],
) {
	if (!canBindWorkerColumnField(field)) return undefined;
	return properties.find((property) => property.slug === field);
}

/** Authoring a worker-record column captures the declared worker field's
 * identity. A user case may also carry an undeclared property saved by HQ. */
export function bindWorkerColumn(
	column: Column,
	properties: readonly UserProperty[],
): Column {
	if (
		column.kind === "calculated" ||
		column.readFrom !== "worker-record" ||
		column.workerPropertyUuid
	)
		return column;
	const property = namedWorkerColumnProperty(column.field, properties);
	return property ? { ...column, workerPropertyUuid: property.uuid } : column;
}

/**
 * The case type whose property the column shows: the list's own where it
 * walks nothing, the type its walk reaches otherwise, and undefined where
 * the walk reaches no single type (a `parent` step from a type with no
 * parent, another index naming no type) or the list has no case type.
 */
export function columnPropertyCaseType(
	column: Pick<PropertyColumn, "via" | "readFrom">,
	listCaseType: string | undefined,
	caseTypes: readonly CaseType[],
): string | undefined {
	if (column.readFrom === "worker-record") return USERCASE_CASE_TYPE;
	const scope = columnPropertyScope(column, listCaseType, caseTypes);
	return !scope.open && scope.types.length === 1 ? scope.types[0] : undefined;
}

/** Every closed destination must use the same projected name. Keeping an
 * unknown destination's current spelling preserves what an older case reads. */
export function reachedPropertyRename(
	column: Pick<PropertyColumn, "via" | "field">,
	origin: string,
	types: readonly CaseType[],
	resolve: (caseType: string, property: string) => string | undefined,
): { conflict: boolean; name: string } {
	const scope = columnPropertyScope(column, origin, types);
	const bindings = scope.open
		? columnPropertyBindings(column, origin, types)
		: scope.types;
	return nameAfterReachedPropertyRename(
		column.field,
		{ types: bindings, open: scope.open },
		resolve,
	);
}

export function nameAfterReachedPropertyRename(
	field: string,
	scope: { types: readonly string[]; open: boolean },
	resolve: (caseType: string, property: string) => string | undefined,
) {
	const names = new Set(
		scope.types.map((type) => resolve(type, field) ?? field),
	);
	if (scope.open || names.size === 0) names.add(field);
	return {
		conflict: names.size > 1,
		name: names.size === 1 ? [...names][0] : field,
	};
}

/** A unique reached type supplies its actual property definitions. Several
 * types can agree on a value type while having different choice labels. An
 * open link can read an older property absent from every known definition. */
export function propertiesReachedByColumn(
	column: Pick<PropertyColumn, "via" | "readFrom">,
	origin: string | undefined,
	types: readonly CaseType[],
	currentField?: string,
): readonly CaseProperty[] {
	// A worker record can be read even when no menu lists that type.
	if (column.readFrom === "worker-record")
		return caseTypeIn(types, USERCASE_CASE_TYPE)?.properties ?? [];
	if (origin === undefined) return [];
	const scope = columnPropertyScope(column, origin, types);
	if (!scope.open && scope.types.length === 1)
		return caseTypeIn(types, scope.types[0])?.properties ?? [];
	const options = new Map<string, CaseProperty[]>();
	for (const type of types) {
		if (!scope.open && !scope.types.includes(type.name)) continue;
		for (const property of type.properties) {
			const group = options.get(property.name) ?? [];
			group.push(property);
			options.set(property.name, group);
		}
	}
	if (currentField && !options.has(currentField)) options.set(currentField, []);
	return [...options].map(([name, group]) => {
		const label =
			group.length > 0 &&
			group.every(
				(property) =>
					JSON.stringify(property.label) === JSON.stringify(group[0].label),
			)
				? group[0].label
				: proseText(humanizeId(name));
		return {
			name,
			label,
			data_type: commonReachedPropertyType(
				name,
				scope.open || group.length < scope.types.length,
				group.map((property) => property.data_type),
			),
		};
	});
}
