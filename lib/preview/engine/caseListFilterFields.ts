// lib/preview/engine/caseListFilterFields.ts
//
// What a case list's filter box reads of a row, and which rows the list's own
// order ties, as CommCare reads them.
//
// A device's entity holds, for each field of the short detail, the text its
// template evaluates to (commcare-core `cases/entity/NodeEntityFactory.getEntity`,
// `fieldData[i] = template.evaluate(...)`), and a `Text` of type XPath wraps
// its expression in `string(...)` (`suite/model/Text.java::ensureCacheIsParsed`).
// The filter matches that text (`cases/entity/Entity.getNormalizedField`,
// `util/EntitySortUtil.sortEntities`), not what the cell draws: a link column
// in Web Apps draws its wording and holds `[text](address)`, an image map draws
// an image and holds the image's `jr://file/` path, and a calculated column
// draws Preview's worker-facing value and holds XPath's string of it
// (`xpath/expr/FunctionUtils.toString`: `true`, `false`, a date's ISO day).
//
// The order's ties are read from the same values: two rows tie on a rule where
// the rule's key text compares equal under its comparator, as the case store
// compares it (`lib/case-store/postgres/sortKeys.ts::compileSortKey`), which is
// held to Core's `cases/entity/EntitySorter`.

import {
	jrFileRef,
	type ResolvedMediaAsset,
	wirePathFor,
} from "@/lib/commcare/multimedia/assetWirePath";
import {
	placedMediaRef,
	withPlacedMediaFiles,
} from "@/lib/commcare/multimedia/placedFiles";
import {
	type BlueprintDoc,
	type CaseListComparator,
	type CaseListOrderPlan,
	type CaseListShortField,
	type CaseListSortKey,
	type CaseProperty,
	type Column,
	caseListSingleFieldOrder,
	caseListSortPick,
	type Uuid,
} from "@/lib/domain";
import {
	type IconRef,
	iconCatalogEntry,
	parseBuiltinIconSlug,
} from "@/lib/domain/builtinIcons";
import { caseSortDistanceValue } from "@/lib/domain/caseListOrder";
import { isMediaKind } from "@/lib/domain/multimedia";
import {
	type CaseListSortChoice,
	LIST_ORDER,
} from "@/lib/preview/caseListSortMenu";
import {
	type CalculatedTemporalType,
	type ColumnDisplayContext,
	columnRawText,
	mappingPositionText,
	projectColumnDisplay,
} from "@/lib/preview/columnDisplay";
import type { PreviewPlatformRules } from "@/lib/preview/platform";
import { xpathToString } from "@/lib/preview/xpath/coerce";
import { XPathDate } from "@/lib/preview/xpath/types";
import type { AssetMetaRow } from "@/lib/session/store";
import type {
	CalculatedValue,
	CaseRowWithCalculated,
} from "./caseDataBindingTypes";

/** No sort key means no fuzzy words. A failed sort still supplies its
 * diagnostic for a direct match, but Android cannot read its words. */
export type CaseListFilterField =
	| { readonly text: string; readonly sortText: string | null }
	| { readonly failedSort: string };

/**
 * The `jr://file/` path a device holds for an image a mapping shows, or
 * `undefined` while Preview has not read the image's media row.
 */
export type ImageReference = (
	assetId: IconRef,
	sourcePath?: string,
) => string | undefined;

/** Resolve the same physical aliases as the local installation archive.
 * While any referenced row is loading, the casing and collision verdict is
 * provisional, so the filter waits for the complete metadata. */
export function installedImageReferences(
	doc: BlueprintDoc,
	ids: readonly IconRef[],
	rows: Readonly<Record<string, AssetMetaRow | null | undefined>>,
): ImageReference {
	const manifest = new Map<IconRef, ResolvedMediaAsset>();
	let loaded = true;
	for (const id of ids) {
		const slug = parseBuiltinIconSlug(id);
		const catalog = slug && iconCatalogEntry(slug);
		const row = catalog
			? {
					contentHash: catalog.contentHash,
					extension: ".png",
					kind: "image" as const,
					status: "ready",
				}
			: rows[id];
		if (!row) {
			if (row === undefined) loaded = false;
			continue;
		}
		if (row.status !== "ready" || !isMediaKind(row.kind)) continue;
		manifest.set(id, {
			assetId: id,
			contentHash: row.contentHash,
			extension: row.extension,
			kind: row.kind,
			mimeType: "application/octet-stream",
			wirePath: wirePathFor(row.contentHash, row.extension),
		});
	}
	const placed = loaded ? withPlacedMediaFiles(doc, manifest) : manifest;
	return (id, sourcePath) => {
		if (sourcePath !== undefined) {
			if (!loaded) return undefined;
			return placedMediaRef(id, sourcePath, placed);
		}
		const asset = placed.get(id);
		return asset && jrFileRef(asset.wirePath);
	};
}

/** The path an export writes for an uploaded image a project space holds no
 *  path of its own for: `jr://file/commcare/`, its content hash and its
 *  extension (`assetWirePath.ts::requireAssetRef`). An export for the project
 *  space an app was brought in from writes the path CommCare HQ keeps the
 *  file under there (`lib/media/manifest.ts`, `heldPaths`), which Preview
 *  does not read. */
export function mediaImageReference(row: {
	readonly contentHash: string;
	readonly extension: string;
}): string {
	return jrFileRef(wirePathFor(row.contentHash, row.extension));
}

const MS_PER_DAY = 86_400_000;

/**
 * XPath's string of a calculated value as Preview's case store returns it:
 * `true` or `false` for a yes/no, the ISO day for a date (a `date` value is
 * its UTC day, a date and time the worker's day of its moment, since Core's
 * `toString(Date)` drops the clock), a number as Core prints a `Double`, and
 * text as it is. A value Preview has none for is blank.
 */
export function calculatedDeviceText(
	value: CalculatedValue | undefined,
	temporalType: CalculatedTemporalType | undefined,
): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") return xpathToString(value);
	if (typeof value === "string") return value;
	if (value instanceof Date) {
		const ms = value.getTime();
		if (Number.isNaN(ms)) return "";
		return (
			temporalType === "date"
				? XPathDate.fromCalendarDays(Math.floor(ms / MS_PER_DAY))
				: XPathDate.localDateOf(ms)
		).toISOString();
	}
	return JSON.stringify(value);
}

/**
 * The text a device's entity holds for a column shown on the list: the
 * column's display expression as a string. A link column is
 * `[text](address)`, blank for a blank value, on both platforms
 * (`lib/commcare/suite/case-list/columns.ts::linkColumnDisplayXpath`); an
 * image map is the path of the first entry the value holds, blank where it
 * holds none (`imageMapDisplayXpath`); a calculated column is
 * `calculatedDeviceText`; every other kind is the text the cell shows.
 */
export function columnDeviceText(
	column: Column,
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
	imageReference: ImageReference,
): string {
	switch (column.kind) {
		case "link":
			return projectColumnDisplay(column, row, {
				...context,
				linkColumnInList: "raw-text",
			}).text;
		case "image-map": {
			const position = mappingPositionText(column, row, context.reading);
			if (position === "") return "";
			const entry = column.mapping[Number(position)];
			if (entry === undefined) return "";
			// Core retains a blank app-string as a nonbreaking space. No matching arm is the empty string.
			const projected = context.imageFile?.(entry, column.uuid);
			const image = projected ? projected.reference : entry.assetId;
			return image === undefined
				? "\u00a0"
				: typeof image === "string"
					? (imageReference(image, projected?.sourcePath) ?? "")
					: image.address;
		}
		case "calculated":
			return calculatedDeviceText(
				row.calculated[column.uuid],
				context.calculatedTemporalTypes.get(column.uuid),
			);
		default:
			return projectColumnDisplay(column, row, context).text;
	}
}

/**
 * A row's fields as the device's filter reads them, in the short detail's
 * order (commcare-core `util/EntitySortUtil.sortEntities`): each shown
 * column's `columnDeviceText`, and with the list's order plan each hidden
 * field's text (the raw value, or a hidden calculated column's value) and
 * each carrier's raw value, a hidden field's template and HQ's appended
 * carrier both holding the raw value. A field's sort text, which fuzzy search
 * reads, is the value its plan key orders by; a field that keeps no key has
 * none, and a carrier's raw value is its own.
 */
export function caseListFilterFields(
	columns: readonly Column[],
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
	plan: CaseListOrderPlan | undefined,
	imageReference: ImageReference,
	rules: PreviewPlatformRules["listFilter"],
): CaseListFilterField[] {
	const shownText = (column: Column) =>
		columnDeviceText(column, row, context, imageReference);
	if (plan === undefined)
		return columns.map((column) => ({
			text: shownText(column),
			sortText: null,
		}));
	const shown = new Set<Uuid>(columns.map((column) => column.uuid));
	const named = new Set<Uuid>();
	const fields: CaseListFilterField[] = [];
	for (const field of plan.fields) {
		const { column } = field;
		named.add(column.uuid);
		if (!field.hidden && !shown.has(column.uuid)) continue;
		const text =
			!field.hidden || column.kind === "calculated"
				? shownText(column)
				: columnRawText(column, row, context.reading);
		// Only an actual sort expression can throw in AsyncEntity.evaluateSortData.
		// A failed template alone never leaves missing sort pieces.
		if (
			rules.failedSortStopsFuzzyMatch &&
			field.key !== undefined &&
			row.androidSearchCellErrors?.includes(column.uuid)
		) {
			fields.push({ failedSort: text });
			continue;
		}
		fields.push({
			text,
			sortText:
				field.key === undefined
					? null
					: sortKeyText(field.key, field, row, context),
		});
	}
	for (const column of columns)
		if (!named.has(column.uuid))
			fields.push({ text: shownText(column), sortText: null });
	for (const carrier of plan.carriers) {
		const raw = carrierRawText(carrier, row, context);
		fields.push({
			text: raw,
			sortText:
				carrier.key.kind === "distance-property"
					? String(row.calculated[caseSortDistanceValue(carrier.column)] ?? "")
					: raw,
		});
	}
	for (const calc of plan.calculations)
		fields.push({
			text: "",
			sortText: String(row.calculated[calc.sort.uuid] ?? ""),
		});
	return fields;
}

/** A property key's raw value: the field's own property, or, for a key read
 *  through a relation, the related value projected under its column. */
function keyRawText(
	key: Extract<CaseListSortKey, { kind: "property" | "option-label" }>,
	column: Column,
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
): string {
	return columnRawText(
		{ uuid: column.uuid, field: key.property, via: key.via },
		row,
		context.reading,
	);
}

/** A carrier's raw value, through the walk of the column it carries. */
function carrierRawText(
	carrier: CaseListOrderPlan["carriers"][number],
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
): string {
	return columnRawText(
		{ uuid: carrier.column, field: carrier.field, via: carrier.via },
		row,
		context.reading,
	);
}

/**
 * The text a field's plan key orders by, which fuzzy search reads and the
 * order compares: the raw value for `property`; the column's shown text for
 * `option-label` and `interval-text`; the calculated value's device text for
 * `calculated`; the markdown a link writes for `link-text` (`[text](value)`,
 * blank for a blank value, as the case store's key and the device's sort
 * expression read it); the position text for `mapping-position`.
 */
function sortKeyText(
	key: CaseListSortKey,
	field: CaseListShortField,
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
): string {
	const { column } = field;
	switch (key.kind) {
		case "distance-property":
		case "distance-calculated":
			return String(row.calculated[caseSortDistanceValue(key.column)] ?? "");
		case "independent-calculation":
			return String(row.calculated[key.sort.uuid] ?? "");
		case "property":
			return keyRawText(key, column, row, context);
		case "option-label":
		case "mapping-label":
		case "overdue-marker":
		case "interval-text":
		case "display-text":
			return projectColumnDisplay(column, row, context).text;
		case "calculated":
			return column.kind === "calculated"
				? calculatedDeviceText(
						row.calculated[column.uuid],
						context.calculatedTemporalTypes.get(column.uuid),
					)
				: "";
		case "link-text":
			return column.kind === "link"
				? projectColumnDisplay(column, row, {
						...context,
						linkColumnInList: "raw-text",
					}).text
				: "";
		case "mapping-position":
			return column.kind === "id-mapping" || column.kind === "image-map"
				? mappingPositionText(column, row, context.reading)
				: "";
	}
}

/** One term of a row's order: the text a rule compares and how it compares it. */
interface OrderTerm {
	readonly text: string;
	readonly comparator: CaseListComparator;
}

/**
 * The terms a row's order compares, as the case store builds its keys
 * (`caseDataBindingHelpers.ts::buildCaseStoreSortKeys`): each of the worker's
 * picks in the list's Sort by first, newest first, as the field alone orders
 * the list (`caseListSingleFieldOrder`, rule 11); then the plan's rules in
 * their order where there is no pick or the choice keeps the list's order
 * after its picks. A rule over a multi select's option labels is two terms,
 * its known labels in catalog order each followed by a space, then the raw
 * value. The case id the store orders by last is no rule and no term of it,
 * and a pick the plan no longer holds orders nothing.
 */
export function caseListOrderTerms(
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
	plan: CaseListOrderPlan | undefined,
	choice: CaseListSortChoice = LIST_ORDER,
): readonly OrderTerm[] {
	if (plan === undefined) return [];
	const picked = choice.picks.flatMap((pick) =>
		pickOrderTerms(plan, pick.column, pick.reversed, row, context),
	);
	if (choice.picks.length > 0 && !choice.thenListOrder) return picked;
	const rules: { order: number; terms: OrderTerm[] }[] = [];
	for (const field of plan.fields) {
		if (field.rule === undefined || field.key === undefined) continue;
		rules.push({
			order: field.rule.order,
			terms: fieldOrderTerms(field.key, field.comparator, field, row, context),
		});
	}
	for (const calc of plan.calculations)
		rules.push({
			order: calc.order,
			terms: [
				{
					text: String(row.calculated[calc.sort.uuid] ?? ""),
					comparator: calc.comparator,
				},
			],
		});
	for (const carrier of plan.carriers)
		rules.push({
			order: carrier.rule.order,
			terms: [
				{
					text:
						carrier.key.kind === "distance-property"
							? String(
									row.calculated[caseSortDistanceValue(carrier.column)] ?? "",
								)
							: carrierRawText(carrier, row, context),
					comparator: carrier.comparator,
				},
			],
		});
	return [
		...picked,
		...rules.sort((a, b) => a.order - b.order).flatMap((rule) => rule.terms),
	];
}

/** The terms of the order by one field or carrier alone. */
function pickOrderTerms(
	plan: CaseListOrderPlan,
	column: string,
	reversed: boolean,
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
): OrderTerm[] {
	const order = caseListSingleFieldOrder(plan, column, reversed);
	if (order === undefined) return [];
	if (order.key.kind === "independent-calculation")
		return [
			{
				text: String(row.calculated[order.key.sort.uuid] ?? ""),
				comparator: order.comparator,
			},
		];
	const { column: source } = caseListSortPick(plan, column);
	const carrier = plan.carriers.find(
		(candidate) => candidate.column === source,
	);
	if (carrier !== undefined)
		return [
			{
				text:
					carrier.key.kind === "distance-property"
						? String(
								row.calculated[caseSortDistanceValue(carrier.column)] ?? "",
							)
						: carrierRawText(carrier, row, context),
				comparator: order.comparator,
			},
		];
	const field = plan.fields.find(
		(candidate) => candidate.column.uuid === source,
	);
	return field === undefined
		? []
		: fieldOrderTerms(order.key, order.comparator, field, row, context);
}

function fieldOrderTerms(
	key: CaseListSortKey,
	comparator: CaseListComparator,
	field: CaseListShortField,
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
): OrderTerm[] {
	if (key.kind !== "option-label")
		return [
			{
				text: sortKeyText(key, field, row, context),
				comparator:
					key.kind === "property" ||
					key.kind === "calculated" ||
					key.kind === "distance-property" ||
					key.kind === "distance-calculated" ||
					key.kind === "independent-calculation"
						? comparator
						: "text",
			},
		];
	const raw = keyRawText(key, field.column, row, context);
	const property =
		key.via === undefined
			? context.caseProperties.find(
					(candidate) => candidate.name === key.property,
				)
			: context.relatedProperties?.get(field.column.uuid);
	const options = property?.options ?? [];
	if (property === undefined || options.length === 0)
		return [{ text: raw, comparator: "text" }];
	if (property.data_type !== "multi_select")
		return [
			{ text: singleSelectLabel(property, raw, context), comparator: "text" },
		];
	const tokens = new Set(raw.split(" ").filter((token) => token !== ""));
	const labels = options
		.filter(
			(option) =>
				option.value !== "" &&
				!/\s/.test(option.value) &&
				tokens.has(option.value),
		)
		.map((option) => `${context.projectProse(option.label)} `)
		.join("");
	if (
		!options.some((option) => option.value !== "" && !/\s/.test(option.value))
	)
		return [{ text: raw, comparator: "text" }];
	return [
		{ text: labels, comparator: "text" },
		{ text: raw, comparator: "text" },
	];
}

/** A single select's label in the worker's language, the raw value where no
 *  option holds it, the first option holding it winning. */
function singleSelectLabel(
	property: CaseProperty,
	raw: string,
	context: ColumnDisplayContext,
): string {
	const option = property.options?.find((candidate) => candidate.value === raw);
	return option === undefined ? raw : context.projectProse(option.label);
}

/** A whole number or decimal, as the numeric comparators read one. */
const SORT_NUMBER = /^-?[0-9]+(\.[0-9]+)?$/;

/**
 * Whether two rows' order terms compare equal on every term, as the case
 * store compares them (`sortKeys.ts::compileSortKey`): a blank only with a blank;
 * `text` by the lower-cased text; `integer` and `decimal` with every text that
 * is no number alike, and numbers by their value, truncated toward zero for
 * `integer`, which also tells a negative fraction from zero.
 */
export function orderTermsTie(
	a: readonly OrderTerm[],
	b: readonly OrderTerm[],
): boolean {
	if (a.length !== b.length) return false;
	return a.every((term, index) => {
		const other = b[index];
		return (
			other !== undefined &&
			termClass(term.text, term.comparator) ===
				termClass(other.text, term.comparator)
		);
	});
}

/** The class of values a term's text compares equal to. */
function termClass(text: string, comparator: CaseListComparator): string {
	if (text === "") return "blank";
	if (comparator === "text") return `text:${text.toLowerCase()}`;
	const trimmed = text.replace(/^ +| +$/g, "");
	if (!SORT_NUMBER.test(trimmed)) return "no-number";
	const negative = trimmed.startsWith("-");
	const [whole = "", fraction = ""] = (
		negative ? trimmed.slice(1) : trimmed
	).split(".");
	const integer = whole.replace(/^0+/, "");
	const decimals = fraction.replace(/0+$/, "");
	const zero = integer === "" && decimals === "";
	if (comparator === "integer") {
		const truncated = integer === "" ? "0" : `${negative ? "-" : ""}${integer}`;
		return `integer:${truncated}:${negative && !zero ? "negative" : "not-negative"}`;
	}
	if (zero) return "decimal:0";
	return `decimal:${negative ? "-" : ""}${integer === "" ? "0" : integer}${decimals === "" ? "" : `.${decimals}`}`;
}
