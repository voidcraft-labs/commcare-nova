import { freeze } from "immer";
import type { LookupDefinitionIndex } from "@/lib/domain/expression/context";
import type { LookupValidationContext } from "./lookupReferences";

const DEFINITION_INDEXES = new WeakMap<
	LookupValidationContext,
	LookupDefinitionIndex
>();

/** The exact rows-free Project snapshot used for expression names and types. */
export function lookupExpressionDefinitions(
	context: LookupValidationContext,
): LookupDefinitionIndex | "unavailable" {
	if (context.kind === "unavailable") return "unavailable";
	const cached = DEFINITION_INDEXES.get(context);
	if (cached !== undefined) return cached;
	// The editor holds this index in a frozen answer. Own its definitions
	// before freezing, including the nested columns and their properties.
	const definitions: LookupDefinitionIndex = freeze(
		new Map(
			structuredClone(context.definitions).map(
				(table) => [table.id, table] as const,
			),
		),
		true,
	);
	DEFINITION_INDEXES.set(context, definitions);
	return definitions;
}
