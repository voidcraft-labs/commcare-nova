import { ownedSnapshot } from "../answers";
import { lookupReadTypes } from "../lookupRead";
import type { LookupDefinitionIndex, LookupTypeIndex } from "./context";

type Definition = NonNullable<ReturnType<LookupDefinitionIndex["get"]>>;

// Only the maker can vouch for both levels of the map. Object.freeze on a
// caller's map says nothing about whether set or delete can change its entries.
const snapshots = new WeakSet<LookupTypeIndex>();

export function lookupTypeSnapshot(
	tables: Iterable<Definition>,
): LookupTypeIndex {
	const types: LookupTypeIndex = ownedSnapshot(
		"lookup column types",
		new Map(
			Array.from(
				tables,
				(table) => [table.id, lookupReadTypes(table)] as const,
			),
		),
	);
	snapshots.add(types);
	return types;
}

export const EMPTY_LOOKUP_TYPES = lookupTypeSnapshot([]);

export function isLookupTypeSnapshot(types: LookupTypeIndex): boolean {
	return snapshots.has(types);
}
