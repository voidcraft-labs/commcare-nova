import { v4 as uuidv4 } from "uuid";
import type { EditorLookupTableDecl } from "@/components/builder/shared/lookupTablePresentation";
import {
	type AvailableCasesOptionsSource,
	asUuid,
	type CaseOptionsSource,
	type CaseType,
	DEFAULT_SELECT_OPTIONS,
	type InlineOptionsSource,
	type LookupOptionsSource,
	type LookupTableId,
	type QueriedOptionsSource,
	type SelectOptionsSource,
} from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression";
import {
	type LookupRead,
	lookupReadType,
	lookupReadTypes,
} from "@/lib/domain/lookupRead";
import {
	type Platform,
	platformPickerLine,
	platformRefusal,
} from "@/lib/domain/platforms";
import { nameNeedsWebApps } from "@/lib/domain/portableName";

/** A choice reads these properties on the worker's device, including when
 * the same property can be searched on the server from either platform. */
export function caseChoicePropertyRefusal(
	property: string | undefined,
	platforms: readonly Platform[],
): string | undefined {
	if (!property || !nameNeedsWebApps(property)) return undefined;
	const refusal = platformRefusal("web-case-property-read", platforms);
	return refusal && platformPickerLine(refusal);
}

export interface LookupSourceDraft {
	readonly kind: "lookup";
	readonly tableId: LookupTableId;
	readonly valueColumnId?: LookupRead;
	readonly labelColumnId?: LookupRead;
	readonly filter?: Expression;
	readonly sortColumnId?: LookupRead;
}

export type SourceDraft =
	| InlineOptionsSource
	| LookupSourceDraft
	| CaseOptionsSource
	| AvailableCasesOptionsSource
	| QueriedOptionsSource;

export function freshInlineSource(): InlineOptionsSource {
	return {
		kind: "inline",
		options: DEFAULT_SELECT_OPTIONS.map((option) => ({
			...option,
			uuid: asUuid(uuidv4()),
		})),
	};
}

export function withoutFilter(
	source: LookupSourceDraft | LookupOptionsSource,
): Omit<typeof source, "filter"> {
	const { filter: _filter, ...identity } = source;
	return identity;
}

/** A mode gesture either abandons the staged replacement, stages one new complete arm, or names the missing table. */
export function beginOptionsSource(
	source: SelectOptionsSource,
	next: string | null,
	tables: readonly EditorLookupTableDecl[],
	caseTypes: readonly CaseType[] = [],
) {
	if (next === null) return { kind: "unchanged" as const };
	if (next === "query") {
		const draft: QueriedOptionsSource = {
			kind: "query",
			rows: { kind: "cases", source: "casedb", where: [] },
			rowLabel: { kind: "term", term: { kind: "prop", property: "case_name" } },
			rowValue: { kind: "term", term: { kind: "prop", property: "case_id" } },
		};
		return {
			kind: "draft" as const,
			draft: source.kind === "query" ? null : draft,
		};
	}
	if (next === "available-cases")
		return {
			kind: "draft" as const,
			draft:
				source.kind === "available-cases"
					? null
					: { kind: "available-cases" as const },
		};
	if (next === "cases") {
		const type = caseTypes[0];
		if (!type)
			return {
				kind: "refused" as const,
				reason:
					"This app needs a record type before it can offer case choices.",
			};
		return {
			kind: "draft" as const,
			draft: source.kind === "cases" ? null : freshCaseSource(type.name),
		};
	}
	if (next === "inline")
		return {
			kind: "draft" as const,
			draft: source.kind === "inline" ? null : freshInlineSource(),
		};
	const table = tables.find((candidate) => candidate.id === next);
	if (!table)
		return {
			kind: "refused" as const,
			reason:
				"That Project data table is no longer available. Choose another table.",
		};
	return {
		kind: "draft" as const,
		draft:
			source.kind === "lookup" && source.tableId === table.id
				? null
				: { kind: "lookup" as const, tableId: table.id },
	};
}
export function completeLookupSource(
	draft: SourceDraft | null,
	table: EditorLookupTableDecl | undefined,
): LookupOptionsSource | undefined {
	if (
		draft?.kind !== "lookup" ||
		table === undefined ||
		table.id !== draft.tableId ||
		draft.valueColumnId === undefined ||
		draft.labelColumnId === undefined ||
		!lookupReadType(lookupReadTypes(table), draft.valueColumnId) ||
		!lookupReadType(lookupReadTypes(table), draft.labelColumnId) ||
		(draft.sortColumnId !== undefined &&
			!lookupReadType(lookupReadTypes(table), draft.sortColumnId))
	)
		return undefined;
	return {
		kind: "lookup",
		tableId: draft.tableId,
		valueColumnId: draft.valueColumnId,
		labelColumnId: draft.labelColumnId,
		...(draft.filter === undefined ? {} : { filter: draft.filter }),
		...(draft.sortColumnId === undefined
			? {}
			: { sortColumnId: draft.sortColumnId }),
	};
}

export function freshCaseSource(caseType: string): CaseOptionsSource {
	return {
		kind: "cases",
		caseType,
		labelProperty: "case_name",
		filter: {
			kind: "eq",
			left: {
				kind: "term",
				term: { kind: "prop", caseType, property: "status" },
			},
			right: { kind: "term", term: { kind: "literal", value: "open" } },
		},
	};
}
