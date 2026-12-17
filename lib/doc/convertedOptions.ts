import {
	type BlueprintDoc,
	type FieldKind,
	fieldKindDeclaresKey,
	type SelectOptionsSource,
} from "@/lib/domain";
import type { Mutation } from "./types";

/** Only an actual conversion changes a choice source. A select keeps
 * its current source unless seeded, and a non-select loses it. Track
 * prior births and conversions without indexing every untouched field. */
export function convertedOptionsIn(doc: BlueprintDoc) {
	const kinds = new Map<string, FieldKind>();
	return (mutation: Mutation): SelectOptionsSource | null | undefined => {
		if (mutation.kind === "addField")
			kinds.set(mutation.field.uuid, mutation.field.kind);
		if (mutation.kind !== "convertField") return undefined;
		const before = kinds.get(mutation.uuid) ?? doc.fields[mutation.uuid]?.kind;
		kinds.set(mutation.uuid, mutation.toKind);
		if (before === mutation.toKind) return undefined;
		if (fieldKindDeclaresKey(mutation.toKind, "optionsSource"))
			return mutation.optionsSource;
		return before && fieldKindDeclaresKey(before, "optionsSource")
			? null
			: undefined;
	};
}
