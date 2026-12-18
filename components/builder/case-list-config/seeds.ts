// components/builder/case-list-config/seeds.ts
//
// Smart seeds for the canvases' add affordances. A freshly-added
// thing must WORK the moment it lands: bound to a sensible
// property, labeled in human words, and (for text search) matching
// forgivingly: because a blank/invalid seed is a silent trap: an
// unbound search input matches nothing, and "exact" text match
// reads as "search is broken" to anyone who types a lowercase
// first name.
//
// Search and display creation both begin with an explicit property choice.
// These helpers supply only its complete mechanical defaults; text-shaped
// searches start with forgiving matching and dates receive date widgets.

import { columnAddMutation } from "@/lib/doc/caseListColumnMutations";
import type { ProseProjector } from "@/lib/doc/hooks/useProseProjection";
import type { Mutation, Uuid } from "@/lib/doc/types";
import {
	type CaseListConfig,
	type CaseListOrderProperty,
	type CaseProperty,
	type CaseType,
	type Column,
	type ColumnKind,
	type ColumnSort,
	type ColumnVia,
	calculatedColumn,
	columnKindAcceptsPropertyType,
	DATE_FORMAT_PRESET_DEFINITIONS,
	dateColumn,
	effectiveDataType,
	fuzzyMode,
	type HiddenSearchInputDef,
	hasAuthoredCasePropertyName,
	hasColumnPropertyName,
	hiddenSearchInputDef,
	hqStoresColumnAsExpression,
	plainColumn,
	SEARCH_MODE_PROPERTY_TYPES,
	type SearchInputDef,
	type SearchInputType,
	type SimpleSearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain";
import { literal, now, term } from "@/lib/domain/expression";
import {
	PLATFORMS,
	type Platform,
	platformRefusal,
} from "@/lib/domain/platforms";
import { nameNeedsWebApps } from "@/lib/domain/portableName";
import {
	propertyDisplayLabel,
	propertyFallbackDisplayLabel,
} from "@/lib/domain/propertyDisplay";
import type { ColumnPropertyRow } from "./columnSources";
import { isSearchableCaseProperty } from "./searchRequestProperties";
import { newUuid } from "./uuid";
import type { CaseDisplaySurface } from "./workspaceProjection";

/**
 * Center-canvas display-field add.
 *
 * The new field lands at the end of the ACTIVE screen and at the end of the
 * other one. Both are required: a column belongs to the Results and Details
 * sequences from birth, and a field added on Results is still a field Details
 * can be asked to show later, at a place it already holds.
 */
export function seededColumnAddMutation(
	moduleUuid: Uuid,
	config: CaseListConfig,
	_surface: CaseDisplaySurface,
	seed: Column,
): Extract<Mutation, { kind: "addColumn" }> {
	return columnAddMutation(moduleUuid, seed, {
		afterInList: config.listColumnOrder.at(-1) ?? null,
		afterInDetail: config.detailColumnOrder.at(-1) ?? null,
	});
}

// ── Naming helpers ────────────────────────────────────────────────

/** Property name → person-facing label: `rash_onset_date` reads
 *  "Rash onset date". */
export function labelFromProperty(property: string): string {
	return propertyFallbackDisplayLabel(property);
}

/**
 * Suggest a simple Search field name from a property. Existing request
 * parameter keys can also carry punctuation, spaces and Unicode text.
 */
export function xmlNameFromProperty(property: string): string {
	const cleaned = property.replace(/[^A-Za-z0-9_-]/g, "_");
	if (cleaned === "" || /^[0-9-]/.test(cleaned)) return `_${cleaned}`;
	return cleaned;
}

/** Suffix until unique among sibling input names: the wire binds
 *  inputs by name, so a duplicate would silently shadow. */
export function uniqueInputName(
	base: string,
	siblings: readonly SearchInputDef[],
): string {
	const taken = new Set(siblings.map((s) => s.name));
	if (!taken.has(base)) return base;
	for (let i = 2; ; i++) {
		const candidate = `${base}_${i}`;
		if (!taken.has(candidate)) return candidate;
	}
}

// ── Property choice ───────────────────────────────────────────────

/**
 * Keep an existing condition's anchor when a simple field can use it.
 * Otherwise pick the property a fresh row should bind: `case_name` first
 * (unused), then any unused text property, any unused property,
 * and finally the first property even if taken: never unbound.
 * Returns `undefined` when no property has a name a simple field can use.
 */
export function pickSeedProperty(
	caseType: CaseType | undefined,
	used: ReadonlySet<string>,
	recovered?: string,
): CaseProperty | undefined {
	const props = caseType?.properties.filter(isSearchableCaseProperty) ?? [];
	if (props.length === 0) return undefined;
	const anchor =
		recovered && props.find((property) => property.name === recovered);
	if (anchor) return anchor;
	const unused = props.filter((p) => !used.has(p.name));
	const textUnused = unused.filter((p) => effectiveDataType(p) === "text");
	return (
		textUnused.find((p) => p.name === "case_name") ??
		textUnused[0] ??
		unused[0] ??
		props[0]
	);
}

/** The widget a property's data type naturally renders as. Select-typed
 * properties use text because Search's final widget vocabulary has no choice
 * list without a fixture-backed option source. */
export function widgetTypeForProperty(property: CaseProperty): SearchInputType {
	switch (effectiveDataType(property)) {
		case "date":
		case "datetime":
			return "date";
		default:
			return "text";
	}
}

// ── Seeds ─────────────────────────────────────────────────────────

/**
 * Build a working search field for the case property the author explicitly
 * chose on the Search canvas. The explicit choice owns intent; this helper
 * owns only the mechanical defaults that keep a fresh field useful.
 */
export function seedSearchInputForProperty(
	config: CaseListConfig,
	property: CaseProperty,
	project: ProseProjector,
): SimpleSearchInputDef {
	const type = widgetTypeForProperty(property);
	// Text searches fuzzily by default; date and barcode widgets keep their
	// per-type default. Fuzzy is gated on
	// the property's data type too: a number property also renders as
	// a text widget, but fuzzy is text-only and would seed an invalid row.
	const fuzzyAdmitted =
		SEARCH_MODE_PROPERTY_TYPES.fuzzy?.includes(effectiveDataType(property)) ??
		true;
	return simpleSearchInputDef(
		newUuid(),
		uniqueInputName(xmlNameFromProperty(property.name), config.searchInputs),
		propertyDisplayLabel(property, project),
		type,
		property.name,
		type === "text" && fuzzyAdmitted ? { mode: fuzzyMode() } : {},
	);
}

/**
 * A working hidden value: named uniquely, labeled for the app strings the wire
 * still requires, and seeded with the time the search runs. That is the value
 * a registration offered after an empty search most often wants to keep as
 * provenance, and it is a complete expression the gate accepts as it lands.
 */
export function seedHiddenSearchInput(
	config: CaseListConfig,
): HiddenSearchInputDef {
	return hiddenSearchInputDef(
		newUuid(),
		uniqueInputName("search_time", config.searchInputs),
		"Search time",
		now(),
	);
}

/** Build a presentable display field for the property the author explicitly
 * chose in Add information. The explicit choice owns the information. */
export function seedColumnForProperty(
	property: CaseProperty,
	project: ProseProjector,
	slots?: { visibleInList?: boolean; visibleInDetail?: boolean },
): Column {
	const header = propertyDisplayLabel(property, project);
	const dataType = effectiveDataType(property);
	if (dataType === "date" || dataType === "datetime") {
		return dateColumn(
			newUuid(),
			property.name,
			header,
			DATE_FORMAT_PRESET_DEFINITIONS.iso.commCarePattern,
			slots,
		);
	}
	return plainColumn(newUuid(), property.name, header, slots);
}

/** Build the intentionally secondary, property-free display option exposed by
 * Add information. The empty literal is a valid starting expression and the
 * newly selected row opens directly into the inspector, where the author can
 * compose the value. */
export function seedCalculatedColumn(slots?: {
	visibleInList?: boolean;
	visibleInDetail?: boolean;
}): Column {
	return calculatedColumn(
		newUuid(),
		"Calculated value",
		term(literal("")),
		slots,
	);
}

export interface ColumnPropertyContext {
	/** The cases the same field reaches on the other rows of this column.
	 * An open link can read an undeclared name but supplies no choice labels. */
	readonly otherRows?: (
		via: ColumnVia | undefined,
	) => readonly ColumnPropertyRow[];
	readonly platforms?: readonly Platform[];
	/** The display that owns the sort before a change of kind. */
	readonly currentKind?: ColumnKind;
	/** Results stores the raw value instead of its visible display. */
	readonly needsRawField?: boolean;
	readonly detailOrderField?: boolean;
	readonly sort?: ColumnSort;
	readonly searchIsEffective?: boolean;
}

export const SAVED_FIELD_SORT_REASON =
	"This display can’t keep both saved sort rules. Removing this field from Default order removes both rules.";

/** A calculation uses both its position and its saved field key. Changing
 * the format cannot collapse or reactivate one of the rules. */
export function savedFieldSortBlocksDisplay(
	sort: ColumnSort | undefined,
	current: ColumnKind | undefined,
	target: ColumnKind,
): boolean {
	return sort?.savedFieldSort !== undefined && current !== target;
}

/** A single display setting applies to every row that reads the column.
 * The worker's record has one owner regardless of the case on a row. */
export function columnUsesChoice(
	property: CaseListOrderProperty,
	context: ColumnPropertyContext,
	via?: ColumnVia,
	readFrom?: "worker-record",
): boolean {
	const isChoice = (field: CaseListOrderProperty | undefined) =>
		field?.data_type === "single_select" || field?.data_type === "multi_select";
	return (
		isChoice(property) ||
		(!readFrom &&
			(context
				.otherRows?.(via)
				.some((row) => isChoice(row.property(property.name))) ??
				false))
	);
}

/** The picker and the edit must agree about whether the new property
 * would use a label expression on any screen. */
export function plainColumnDisplay(
	column: Extract<Column, { kind: "plain" }>,
	property: CaseListOrderProperty,
	context: ColumnPropertyContext,
	via?: ColumnVia,
	readFrom?: "worker-record",
) {
	if (!column.showChoice || columnUsesChoice(property, context, via, readFrom))
		return column;
	const { showChoice: _old, ...automatic } = column;
	return automatic;
}

/** A displayed expression can read an authored property that HQ cannot keep
 * as a raw field. A link's explicit sort still names the raw property. */
export function columnPropertyIssue(
	property: CaseListOrderProperty,
	column: { readonly kind: ColumnKind; readonly showChoice?: "saved-value" },
	context: ColumnPropertyContext,
	via?: ColumnVia,
	readFrom?: "worker-record",
) {
	const native = hasColumnPropertyName(property);
	if (context.otherRows && !readFrom) {
		for (const row of context.otherRows(via)) {
			const other = row.property(property.name);
			if (
				!other ||
				!columnKindAcceptsPropertyType(column.kind, other.data_type) ||
				(!native && !hqStoresColumnAsExpression(column, other)) ||
				(via &&
					context.searchIsEffective &&
					hqStoresColumnAsExpression(column, other))
			)
				return "other-row" as const;
			if (
				context.sort?.savedFieldSort &&
				column.kind !== "link" &&
				hqStoresColumnAsExpression(column, other)
			)
				return "saved-field-sort" as const;
		}
	}
	// Showing a hidden field or returning from a Search Only tile to rows
	// makes a second saved sort name the displayed expression. A time
	// interval or choice label can't serve as that key. A shown link
	// orders by its original property (except for case_id).
	if (
		savedFieldSortBlocksDisplay(
			context.sort,
			context.currentKind,
			column.kind,
		) ||
		(context.sort?.savedFieldSort &&
			(property.name === "case_id" ||
				(column.kind !== "link" &&
					hqStoresColumnAsExpression(column, property))))
	)
		return "saved-field-sort" as const;
	if (
		via &&
		context.searchIsEffective &&
		hqStoresColumnAsExpression(column, property)
	)
		return "field" as const;
	if (native) return;
	if (
		!hasAuthoredCasePropertyName(property) ||
		!hqStoresColumnAsExpression(column, property) ||
		context.needsRawField ||
		context.detailOrderField ||
		(column.kind === "link" && context.sort)
	)
		return "field" as const;
	if (nameNeedsWebApps(property.name))
		return platformRefusal(
			"web-case-property-read",
			context.platforms ?? PLATFORMS,
		);
}

/** Properties that do not already have a display definition. Existing
 * definitions absent from one screen are mixed into the shared Add
 * information chooser by meaning so restoring them preserves formatting
 * without teaching "hidden fields" as a primary concept. */
export function unrepresentedColumnProperties(
	config: CaseListConfig,
	caseType: CaseType | undefined,
	context: ColumnPropertyContext = {},
): readonly CaseProperty[] {
	const represented = new Set(
		config.columns.flatMap((column) =>
			column.kind !== "calculated" ? [column.field] : [],
		),
	);
	return (caseType?.properties ?? []).filter(
		(property) =>
			!represented.has(property.name) &&
			!columnPropertyIssue(property, { kind: "plain" }, context),
	);
}

/** Properties already used by at least one display definition. They stay out
 * of the primary Add list, but power the quiet "show another way" path for a
 * second label or format. */
export function representedColumnProperties(
	config: CaseListConfig,
	caseType: CaseType | undefined,
	context: ColumnPropertyContext = {},
): readonly CaseProperty[] {
	const represented = new Set(
		config.columns.flatMap((column) =>
			column.kind !== "calculated" ? [column.field] : [],
		),
	);
	return (caseType?.properties ?? []).filter(
		(property) =>
			represented.has(property.name) &&
			!columnPropertyIssue(property, { kind: "plain" }, context),
	);
}
