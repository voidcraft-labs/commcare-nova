// components/builder/case-list-config/columnEditorSchemas.ts
//
// Declarative registry mapping every `ColumnKind` to its card
// component, label, icon, default-value factory, and per-property
// applicability predicate. Mirrors the per-kind shape used by
// `editorSchemas.ts` (the Expression-side registry) and
// `expressionEditorSchemas.ts` (the Expression-side registry):
// adding a new column kind to `lib/domain/modules.ts`'s
// `ColumnKind` union without a parallel entry here is a compile-
// time error, so the editor can never silently bypass a kind.
//
// Field display kinds include text, dates, phone numbers, links, mappings,
// intervals and calculated values. `image-map` mirrors `id-mapping`'s
// value-lookup card with an image slot per row instead of a label. The
// `interval` kind dispatches on its own `display: "always" | "flag"`
// discriminator; one card body covers both modes. The `calculated`
// kind has no `field` slot: the expression IS the source, so its
// card body skips the field picker and mounts `ExpressionCardEditor`
// directly.

import type { IconifyIcon } from "@iconify/react/offline";
import tablerCalendarStats from "@iconify-icons/tabler/calendar-stats";
import tablerHourglass from "@iconify-icons/tabler/hourglass";
import tablerLink from "@iconify-icons/tabler/link";
import tablerListNumbers from "@iconify-icons/tabler/list-numbers";
import tablerMathFunction from "@iconify-icons/tabler/math-function";
import tablerPhone from "@iconify-icons/tabler/phone";
import tablerPhoto from "@iconify-icons/tabler/photo";
import tablerTextSize from "@iconify-icons/tabler/text-size";
import type { ComponentType } from "react";
import type { CaseProperty, CaseType, UserProperty, Uuid } from "@/lib/domain";
import {
	type Column,
	type ColumnKind,
	type ColumnVia,
	calculatedColumn,
	columnKindAcceptsPropertyType,
	columnPropertyCaseType,
	DATE_FORMAT_PRESET_DEFINITIONS,
	dateColumn,
	dateCountColumn,
	effectiveDataType,
	formattedTextColumn,
	idMappingColumn,
	imageMapColumn,
	intervalColumn,
	linkColumn,
	mapLayerColumn,
	mapLocationColumn,
	overdueMarkerColumn,
	type PropertyColumn,
	phoneColumn,
	plainColumn,
	workerDistanceColumn,
} from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { CalculatedColumnCard } from "./cards/column/CalculatedColumnCard";
import { DateColumnCard } from "./cards/column/DateColumnCard";
import {
	DateCountColumnCard,
	OverdueMarkerColumnCard,
} from "./cards/column/DateCountColumnCard";
import { FormattedTextColumnCard } from "./cards/column/FormattedTextColumnCard";
import { IdMappingCard } from "./cards/column/IdMappingCard";
import { ImageMapColumnCard } from "./cards/column/ImageMapColumnCard";
import { IntervalCard } from "./cards/column/IntervalCard";
import { LinkColumnCard } from "./cards/column/LinkColumnCard";
import { MapLayerColumnCard } from "./cards/column/MapLayerColumnCard";
import { PhoneColumnCard } from "./cards/column/PhoneColumnCard";
import { PlainColumnCard } from "./cards/column/PlainColumnCard";
import {
	type ColumnPropertyContext,
	columnPropertyIssue,
	savedFieldSortBlocksDisplay,
} from "./seeds";
import { newUuid } from "./uuid";

/**
 * Minimum context every `defaultValue(...)` factory and
 * `applicableForProperty(...)` predicate consumes. The case-list
 * column editor always reads against the module's own case type
 * (no relation walks at the column level: those live inside
 * `calculated.expression`), so the context is shallow: the available
 * case-types and the originating scope.
 *
 * Symmetric in spirit to `PredicateEditContext` /
 * `ExpressionEditContext` but minus the `knownInputs` slot, column
 * editing has no search-input-binding shape to consume.
 */
export interface ColumnEditContext extends ColumnPropertyContext {
	readonly moduleUuid?: Uuid;
	readonly expressionContextForColumn?: (
		column: Column,
	) => import("@/lib/domain/expression").ExpressionContext | undefined;
	readonly caseTypes: readonly CaseType[];
	/** The case-type the column reads against. */
	readonly currentCaseType: string;
	readonly userProperties?: readonly UserProperty[];
	/** Whether the list orders by the column's mapping table: an ID mapping's
	 * or an image map's field carries an order rule and keeps the mapping
	 * position as its key (`caseListOrdersByMapping`). */
	readonly ordersByMapping?: boolean;
}

/**
 * Per-kind editor schema. Generic over `K` (the column-kind
 * discriminator) so each entry's `component` and `defaultValue`
 * carry the precise per-arm shape: `DateColumnCard`'s component
 * receives the `date`-arm subtype, `IdMappingCard`'s receives the
 * `id-mapping`-arm, etc. The signed exhaustiveness lives at the
 * `columnCardSchemas` declaration (a `Record<ColumnKind, ...>`):
 * adding a kind without an entry breaks the build.
 *
 * `applicableForProperty(property)` decides whether the kind can
 * meaningfully render the supplied case property. Date / Interval
 * require date-typed properties; Phone is text-shaped only; Plain /
 * ID-Mapping accept any. Calculated has no `field` and so always
 * applies regardless of property: the kind picker stays open
 * across every property choice.
 *
 * `applicabilityRequirement` names the compatible information in plain
 * language for the display-kind menu. For kinds that accept anything, the
 * field is `null` (no requirement, no hint to render).
 */
export interface ColumnCardSchema<K extends ColumnKind> {
	readonly kind: K;
	readonly label: string;
	readonly icon: IconifyIcon;
	readonly description: string;
	readonly component: ComponentType<{
		readonly value: Extract<Column, { kind: K }>;
		readonly onChange: (next: Column) => void;
		readonly ctx: ColumnEditContext;
		/**
		 * Inline error rows surfaced beneath the card's field picker.
		 * The top-level `ColumnEditor` runs the kind-vs-property-type
		 * applicability check and threads the resulting messages
		 * through this prop; cards forward the array to their
		 * `ColumnFieldRow` so the message renders next to the
		 * offending picker. Calculated cards have no field picker:
		 * they receive errors but never render them (the parent's
		 * outer-shell error footer surfaces operator-level
		 * diagnostics).
		 */
		readonly errors?: readonly string[];
	}>;
	readonly defaultValue: (
		ctx: ColumnEditContext,
	) => Extract<Column, { kind: K }> | undefined;
	readonly applicableForProperty: (
		property: CaseProperty | undefined,
	) => boolean;
	readonly applicabilityRequirement: string | null;
}

// ── Property applicability ────────────────────────────────────────
//
// Per-kind property compatibility: thin arrows over the DOMAIN
// predicate (`lib/domain/columnApplicability.ts`), the same one the
// commit gate's `CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH` rule
// runs, so the menu's offered-set can't drift from the gate's
// accept-set. The verdict is honest-unknown-permissive: a property
// whose `data_type` the effective view leaves absent (neither a
// declaration nor the writing fields pin one) accepts every kind:
// missing metadata never manufactures an error. The applicability
// predicate itself also has no opinion on `undefined`, but creation
// and kind-swap affordances separately require a declared property:
// they never manufacture an unbound column.

/** Thin per-kind arrow over the domain predicate: the kind→family
 *  mapping itself lives ONLY in `columnKindPropertyRequirement`. */
function applicableFor(
	kind: ColumnKind,
): (property: CaseProperty | undefined) => boolean {
	return (property) => columnKindAcceptsPropertyType(kind, property?.data_type);
}

// ── Default-value seeds ───────────────────────────────────────────
//
// Each `defaultValue(ctx)` picks a sensible first property from the
// `currentCaseType` matching the kind's applicability. When no
// property qualifies, the factory returns `undefined`: an unbound
// column is not a valid authoring state and must never be persisted.

function pickFirstProperty(
	ctx: ColumnEditContext,
	kind: ColumnKind,
): string | undefined {
	if (savedFieldSortBlocksDisplay(ctx.sort, ctx.currentKind, kind)) return;
	const ct = ctx.caseTypes.find((c) => c.name === ctx.currentCaseType);
	if (ct === undefined) return undefined;
	const fits = (property: CaseProperty) =>
		columnKindAcceptsPropertyType(kind, property.data_type) &&
		!columnPropertyIssue(property, { kind }, ctx);
	if (kind === "worker-distance" || kind === "map-location") {
		const point = ct.properties.find(
			(property) => property.data_type === "geopoint" && fits(property),
		);
		if (point) return point.name;
	}
	return ct.properties.find(fits)?.name;
}

// ── Registry ──────────────────────────────────────────────────────
//
// Mapped-type keying enforces exhaustivity at the type layer:
// `Record<ColumnKind, ColumnCardSchema<K>>` cannot omit a kind
// without a build break.

/**
 * Per-kind editor schema keyed by `ColumnKind`. The mapped-type
 * shape forces TypeScript to fail compilation if a new kind lands
 * in the `ColumnKind` union without a parallel entry: the
 * registry's exhaustivity is the structural guarantee that the
 * editor never silently bypasses a kind.
 */
export const columnCardSchemas: {
	readonly [K in ColumnKind]: ColumnCardSchema<K>;
} = {
	plain: {
		kind: "plain",
		label: "Text",
		icon: tablerTextSize,
		description: "Show the value as saved",
		component: PlainColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "plain");
			return field === undefined
				? undefined
				: plainColumn(newUuid(), field, "");
		},
		applicableForProperty: applicableFor("plain"),
		applicabilityRequirement: null,
	},
	date: {
		kind: "date",
		label: "Date",
		icon: tablerCalendarStats,
		description: "Make a date easier to read",
		component: DateColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "date");
			return field === undefined
				? undefined
				: dateColumn(
						newUuid(),
						field,
						"",
						DATE_FORMAT_PRESET_DEFINITIONS.iso.commCarePattern,
					);
		},
		applicableForProperty: applicableFor("date"),
		applicabilityRequirement: "date or date-and-time information",
	},
	"worker-distance": {
		kind: "worker-distance",
		label: "Distance from worker",
		icon: tablerTextSize,
		description: "Show how far the worker is from this case on Android",
		component: FormattedTextColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "worker-distance");
			return field === undefined
				? undefined
				: workerDistanceColumn(newUuid(), field, "");
		},
		applicableForProperty: applicableFor("worker-distance"),
		applicabilityRequirement: null,
	},
	"map-location": {
		kind: "map-location",
		label: "Map location",
		icon: tablerTextSize,
		description: "Place this case on a map using its saved coordinates",
		component: FormattedTextColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "map-location");
			return field === undefined
				? undefined
				: mapLocationColumn(newUuid(), field, "");
		},
		applicableForProperty: applicableFor("map-location"),
		applicabilityRequirement: null,
	},
	"map-layer": {
		kind: "map-layer",
		label: "Map layer",
		icon: tablerTextSize,
		description: "Draw a boundary or additional points around a case",
		component: MapLayerColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "map-layer");
			return field === undefined
				? undefined
				: mapLayerColumn(newUuid(), field, "", "boundary");
		},
		applicableForProperty: applicableFor("map-layer"),
		applicabilityRequirement: null,
	},
	"formatted-text": {
		kind: "formatted-text",
		label: "Formatted text",
		icon: tablerTextSize,
		description: "Show emphasis, lists and links in saved text",
		component: FormattedTextColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "formatted-text");
			return field === undefined
				? undefined
				: formattedTextColumn(newUuid(), field, "");
		},
		applicableForProperty: applicableFor("formatted-text"),
		applicabilityRequirement: null,
	},
	"overdue-marker": {
		kind: "overdue-marker",
		label: "Overdue marker",
		icon: tablerHourglass,
		description: "Mark cases with a missing date or a date past its deadline",
		component: OverdueMarkerColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "overdue-marker");
			return field === undefined
				? undefined
				: overdueMarkerColumn(newUuid(), field, "", 0);
		},
		applicableForProperty: applicableFor("overdue-marker"),
		applicabilityRequirement: "date or date-and-time information",
	},
	"date-count": {
		kind: "date-count",
		label: "Time since or until",
		icon: tablerHourglass,
		description: "Show how long ago a date was or how long until it arrives",
		component: DateCountColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "date-count");
			return field === undefined
				? undefined
				: dateCountColumn(newUuid(), field, "", "days-since");
		},
		applicableForProperty: applicableFor("date-count"),
		applicabilityRequirement: "date or date-and-time information",
	},
	phone: {
		kind: "phone",
		label: "Phone number",
		icon: tablerPhone,
		description: "Let people tap the number to call",
		component: PhoneColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "phone");
			return field === undefined
				? undefined
				: phoneColumn(newUuid(), field, "");
		},
		applicableForProperty: applicableFor("phone"),
		applicabilityRequirement: "text or choice information",
	},
	link: {
		kind: "link",
		label: "Link",
		icon: tablerLink,
		description: "Open the address the value holds",
		component: LinkColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "link");
			return field === undefined
				? undefined
				: linkColumn(newUuid(), field, "", "Open");
		},
		applicableForProperty: applicableFor("link"),
		applicabilityRequirement: "text or choice information",
	},
	"id-mapping": {
		kind: "id-mapping",
		label: "Value labels",
		icon: tablerListNumbers,
		description: "Replace saved values with friendly labels",
		component: IdMappingCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "id-mapping");
			return field === undefined
				? undefined
				: idMappingColumn(newUuid(), field, "", []);
		},
		applicableForProperty: applicableFor("id-mapping"),
		applicabilityRequirement: null,
	},
	"image-map": {
		kind: "image-map",
		label: "Value images",
		icon: tablerPhoto,
		description: "Replace saved values with images",
		component: ImageMapColumnCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "image-map");
			return field === undefined
				? undefined
				: imageMapColumn(newUuid(), field, "", []);
		},
		applicableForProperty: applicableFor("image-map"),
		applicabilityRequirement: null,
	},
	interval: {
		kind: "interval",
		label: "Time since",
		icon: tablerHourglass,
		description: "Show time since a date or flag overdue cases",
		component: IntervalCard,
		defaultValue: (ctx) => {
			const field = pickFirstProperty(ctx, "interval");
			return field === undefined
				? undefined
				: intervalColumn(newUuid(), field, "", 7, "days", "always", "");
		},
		applicableForProperty: applicableFor("interval"),
		applicabilityRequirement: "date or date-and-time information",
	},
	calculated: {
		kind: "calculated",
		label: "Calculated",
		icon: tablerMathFunction,
		description: "Build a value from other case information",
		component: CalculatedColumnCard,
		defaultValue: (ctx) =>
			savedFieldSortBlocksDisplay(ctx.sort, ctx.currentKind, "calculated")
				? undefined
				: calculatedColumn(newUuid(), "", term(literal(""))),
		applicableForProperty: applicableFor("calculated"),
		applicabilityRequirement: null,
	},
};

/**
 * Convenience array: every schema in declaration order. Used by
 * the kind-replace menu to render its option list.
 */
export const columnCardSchemaList: readonly ColumnCardSchema<ColumnKind>[] =
	Object.values(columnCardSchemas) as readonly ColumnCardSchema<ColumnKind>[];

/** Whether this context can produce a complete default for the requested
 * display kind. Calculated columns need no property; every other kind must
 * find a declared property admitted by that kind. */
export function canSeedColumnKind(
	ctx: ColumnEditContext,
	kind: ColumnKind,
): boolean {
	return kind === "calculated"
		? !savedFieldSortBlocksDisplay(ctx.sort, ctx.currentKind, kind)
		: pickFirstProperty(ctx, kind) !== undefined;
}

/** A change of display keeps the property, including the case it comes from. */
export function canReuseColumnProperty(
	ctx: ColumnEditContext,
	column: PropertyColumn,
	property: CaseProperty | undefined,
	kind: ColumnKind,
): boolean {
	return (
		property !== undefined &&
		columnKindAcceptsPropertyType(kind, property.data_type) &&
		(kind === "calculated"
			? !savedFieldSortBlocksDisplay(ctx.sort, column.kind, kind)
			: !columnPropertyIssue(
					property,
					column.kind === kind ? column : { kind },
					ctx,
					column.via,
				))
	);
}

/**
 * Resolve the effective `data_type` of the column's referenced
 * property against the editor context. Returns `undefined` when
 * the field references a property the case type doesn't declare:
 * the inline-validity surface uses this to render an "Unknown
 * property" hint without blocking the kind picker.
 *
 * Calculated columns have no `field` slot; callers must guard
 * before invoking this on a calculated value.
 */
export function resolveColumnPropertyDataType(
	ctx: ColumnEditContext,
	field: string,
): string | undefined {
	if (field === "") return undefined;
	const ct = ctx.caseTypes.find((c) => c.name === ctx.currentCaseType);
	if (ct === undefined) return undefined;
	const property = ct.properties.find((p) => p.name === field);
	if (property === undefined) return undefined;
	return effectiveDataType(property);
}

/**
 * Look up the case property a column references. Returns
 * `undefined` when the case type isn't declared, when the case
 * type has no property by that name, or when the column's `field`
 * is empty. The applicability predicate itself accepts `undefined`
 * as "no opinion", while creation and swap affordances require this
 * lookup to succeed so they only emit columns bound to declared
 * information.
 *
 * Calculated columns have no `field` slot; callers must guard
 * before invoking this on a calculated value.
 */
export function resolveColumnProperty(
	ctx: ColumnEditContext,
	field: string,
	via?: ColumnVia,
	readFrom?: "worker-record",
): CaseProperty | undefined {
	if (field === "") return undefined;
	// A column read through a relation reads a property of the case its walk
	// reaches.
	const caseType = columnPropertyCaseType(
		{ via, readFrom },
		ctx.currentCaseType,
		ctx.caseTypes,
	);
	const ct = ctx.caseTypes.find((c) => c.name === caseType);
	if (ct === undefined) return undefined;
	return ct.properties.find((p) => p.name === field);
}
