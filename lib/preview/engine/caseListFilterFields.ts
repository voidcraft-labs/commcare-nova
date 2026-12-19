// lib/preview/engine/caseListFilterFields.ts
//
// What a case list's filter box reads of a row, and which rows the list's own
// order ties, as CommCare reads them.
//
// A device's entity holds, for each field of the short detail, the text its
// template evaluates to (commcare-core `cases/entity/NodeEntityFactory.getEntity`,
// `fieldData[i] = template.evaluate(...)`), and a `Text` of type XPath wraps
// its expression in `string(...)` (`suite/model/Text.java::ensureCacheIsParsed`).
// The ordinary filter matches that text (`cases/entity/Entity.getNormalizedField`,
// `util/EntitySortUtil.sortEntities`), not what the cell draws: a link column
// in Web Apps draws its wording and holds `[text](address)`, an image map draws
// an image and holds the image's `jr://file/` path, and a calculated column
// draws Preview's worker-facing value and holds XPath's string of it
// (`xpath/expr/FunctionUtils.toString`: `true`, `false`, a date's ISO day).
// AsyncEntity uses the field's sort value for both kinds of match.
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
import { columnLoadBehavior } from "@/lib/commcare/suite/case-list/optimizations";
import {
	type BlueprintDoc,
	type CaseListComparator,
	type CaseListConfig,
	type CaseListOrderPlan,
	type CaseListPickedOrder,
	type CaseListShortField,
	type CaseListSortKey,
	type CaseProperty,
	type Column,
	caseListPickedOrders,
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
import { namedTileHeading } from "@/lib/preview/caseTileRendering";
import {
	type CalculatedTemporalType,
	type ColumnDisplayContext,
	columnRawText,
	mappingPositionText,
	projectColumnDisplay,
} from "@/lib/preview/columnDisplay";
import { normalizeForFilter } from "@/lib/preview/listFilterMatch";
import type { PreviewPlatformRules } from "@/lib/preview/platform";
import { toNumber, xpathToString } from "@/lib/preview/xpath/coerce";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import { XPathDate } from "@/lib/preview/xpath/types";
import type { AssetMetaRow } from "@/lib/session/store";
import type {
	CalculatedValue,
	CaseRowWithCalculated,
} from "./caseDataBindingTypes";

interface FieldText {
	readonly text: string;
	readonly sortText: string | null;
	readonly rawFallback?: true;
}

export type DeferredSortFailure = "negative-sort-wait" | "list-replay-limit";

/** A field with no key has no fuzzy text. A deferred calculation stops
 * the filter only if a term reaches this field. A failed Android sort
 * still supplies its diagnostic for a direct match, but no fuzzy pieces. */
export type CaseListFilterField =
	| FieldText
	| { readonly failedSort: string }
	| { readonly refusal: DeferredSortFailure };

/** A failed worker wait and Nova's own limit have different explanations.
 * Index each row's failures once per scan, regardless of the field count. */
export function deferredSortFailures(row: CaseRowWithCalculated) {
	if (!row.invalidWaits?.length && !row.replayLimits?.length) return;
	const failures = new Map<string, DeferredSortFailure>();
	for (const uuid of row.invalidWaits ?? [])
		failures.set(uuid, "negative-sort-wait");
	for (const uuid of row.replayLimits ?? [])
		failures.set(uuid, "list-replay-limit");
	return failures;
}

export interface CaseListLoading {
	readonly cacheEnabled: boolean;
	readonly cached: ReadonlySet<Uuid>;
	/** Only fields whose own lazy_loading flag survived the layout. */
	readonly deferred: ReadonlySet<string>;
}

/** The short detail promotes each shown column's load behavior. A named tile
 * rebuilds its slots without field flags, retaining only the original fields
 * appended after the slots. Android's Detail.shouldOptimize needs a flag on
 * a real field too. Nova emits no legacy cache sort (order -2). */
export function caseListFilterLoading(
	plan: CaseListOrderPlan | undefined,
	config: Pick<CaseListConfig, "optimizations">,
	sortTextWhen: PreviewPlatformRules["listFilter"]["sortTextWhen"],
): CaseListLoading | undefined {
	if (!config.optimizations || !plan) return undefined;
	let lazyLoading = false;
	let cacheEnabled = false;
	const cached = new Set<Uuid>();
	const deferred = new Set<string>();
	// A link and its separate sort carrier can share an ID. Keep every
	// physical rank, including the unranked field, for each ID.
	const ranks = new Map<string, Set<number | undefined>>();
	for (const { id, rank } of plan.workerSortFields ?? []) {
		const seen = ranks.get(id);
		if (seen) seen.add(rank);
		else ranks.set(id, new Set([rank]));
	}
	for (const { column, hidden, rule } of plan.fields) {
		// HQ's invisible format includes raw named slots and custom
		// Android-only cells, even though both can hold a tile position.
		if (hidden) continue;
		const behavior = columnLoadBehavior(config, column);
		if (!behavior) continue;
		if (behavior !== "cache") lazyLoading = true;
		if (behavior !== "defer") cacheEnabled = true;
		if (plan.workerSortFields && !ranks.get(column.uuid)?.has(rule?.order))
			continue;
		if (behavior !== "cache") deferred.add(column.uuid);
		if (behavior !== "defer") cached.add(column.uuid);
	}
	if (
		sortTextWhen === "deferred" ? !lazyLoading : !cached.size && !deferred.size
	)
		return undefined;
	return { cacheEnabled, cached, deferred };
}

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
			const position = mappingPositionText(column, row, context);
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

interface FilterContext extends ColumnDisplayContext {
	readonly columnsById: ReadonlyMap<Uuid, Column>;
	readonly orderProperties: ReadonlyMap<string, CaseProperty>;
}

/** Bind the worker's columns and localized catalog once per filter pass.
 * A cell can have its own option wording. The order uses the property's
 * wording instead. Keep the first declaration even in an open catalog. */
export function caseListFilterContext(
	columns: readonly Column[],
	context: ColumnDisplayContext,
): FilterContext {
	const orderProperties = new Map<string, CaseProperty>();
	for (const property of context.caseProperties) {
		const name = property.name;
		if (!orderProperties.has(name)) orderProperties.set(name, property);
	}
	const columnProperties = new Map(context.columnProperties);
	for (const column of columns) {
		if (
			column.kind !== "plain" ||
			column.via !== undefined ||
			column.readFrom ||
			columnProperties.has(column.uuid)
		)
			continue;
		const property = orderProperties.get(column.field);
		if (property) columnProperties.set(column.uuid, property);
	}
	return {
		...context,
		columnsById: new Map(columns.map((column) => [column.uuid, column])),
		orderProperties,
		columnProperties,
		// Every local column is bound above. A miss has no options.
		caseProperties: [],
	};
}

/**
 * A row's fields as the device's filter reads them, in the short detail's
 * order (commcare-core `util/EntitySortUtil.sortEntities`): each shown
 * column's `columnDeviceText`, and with the list's order plan each hidden
 * field's text (the raw value, or a hidden calculated column's value) and
 * each carrier's raw value, a hidden field's template and HQ's appended
 * carrier both holding the raw value. Core's AsyncEntity.getNormalizedField
 * reads getSortField for every field, including the blank-template fields
 * that carry independent order calculations.
 */
export function caseListFilterFields(
	row: CaseRowWithCalculated,
	context: FilterContext,
	plan: CaseListOrderPlan | undefined,
	imageReference: ImageReference,
	loading?: CaseListLoading,
	failedSortStopsFuzzyMatch = false,
): CaseListFilterField[] {
	const shownText = (column: Column) =>
		columnDeviceText(column, row, context, imageReference);
	const columns = context.columnsById;
	if (plan === undefined)
		return Array.from(columns.values())
			.filter((column) => column.visibleInList !== false)
			.map((column) => ({ text: shownText(column), sortText: null }));
	const fields: CaseListFilterField[] = [];
	const slots = plan.workerSortFields;
	const byColumn = slots && new Map<Uuid, FieldText>();
	const byOrder = slots && new Map<number, FieldText>();
	const failures = loading && deferredSortFailures(row);
	const failedSorts =
		loading && failedSortStopsFuzzyMatch && row.androidSearchCellErrors?.length
			? new Set(row.androidSearchCellErrors)
			: undefined;
	function matchField(
		sortColumn: Uuid,
		text: string,
		sortText: string | null,
		cached: boolean,
	): CaseListFilterField {
		if (!loading) return { text, sortText };
		if (sortText !== null) {
			// Only a sort expression can throw in AsyncEntity.evaluateSortData.
			// A failed template alone never leaves missing sort pieces.
			if (failedSorts?.has(sortColumn)) return { failedSort: sortText };
			const refusal = failures?.get(sortColumn);
			return refusal ? { refusal } : { text: sortText, sortText };
		}
		// AsyncEntity.evaluateSortData reaches getFieldString only for
		// an uncached field on a cache-enabled detail.
		if (loading.cacheEnabled && !cached)
			return { text, sortText: text, rawFallback: true };
		return { text: "", sortText: null };
	}
	function add(
		id: Uuid,
		text: string,
		sortText: string | null,
		order?: number,
	) {
		if (byColumn && byOrder) {
			const field = { text, sortText };
			if (!byColumn.has(id)) byColumn.set(id, field);
			if (order !== undefined) byOrder.set(order, field);
		} else {
			fields.push(
				matchField(id, text, sortText, loading?.cached.has(id) ?? false),
			);
		}
	}
	// NodeEntityFactory reads every physical field, including map fields
	// for which the list draws no ordinary cell.
	for (const field of plan.fields) {
		const column = columns.get(field.column.uuid) ?? field.column;
		const text =
			loading && !loading.cacheEnabled
				? ""
				: !field.hidden || column.kind === "calculated"
					? shownText(column)
					: columnRawText(column, row, context);
		add(
			column.uuid,
			text,
			field.key === undefined
				? null
				: sortKeyText(field.key, column, row, context),
			field.rule?.order,
		);
	}
	for (const carrier of plan.carriers) {
		const raw = carrierRawText(carrier, row, context);
		add(
			carrier.column,
			raw,
			carrier.key.kind === "distance-property"
				? String(row.calculated[caseSortDistanceValue(carrier.column)] ?? "")
				: raw,
			carrier.rule.order,
		);
	}
	for (const { sort, order } of plan.calculations)
		add(sort.uuid, "", String(row.calculated[sort.uuid] ?? ""), order);
	if (slots && byColumn && byOrder)
		return slots.map((slot) => {
			const { id, column, rank, ruleColumn, hasSort } = slot;
			// buildNamedTileFields moves a sort to the first matching slot.
			// The others have only their template, including its heading.
			// An appended carrier can share a column with a link. Its
			// own template is the address without the link's wording.
			const ranked = rank === undefined ? undefined : byOrder.get(rank);
			const field =
				(id === column ? ranked : undefined) ?? byColumn.get(column);
			const heading = namedTileHeading(slot, columns);
			const text =
				(heading === undefined ? "" : `${heading}\u2005`) + (field?.text ?? "");
			const sortText =
				rank !== undefined
					? ranked?.sortText
					: hasSort
						? byColumn.get(ruleColumn ?? column)?.sortText
						: null;
			return matchField(ruleColumn ?? column, text, sortText ?? null, false);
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
		{
			uuid: column.uuid,
			field: key.property,
			via: key.via,
			readFrom: key.readFrom,
			showOwner: key.showOwner,
		},
		row,
		context,
	);
}

/** A carrier's raw value, through the walk of the column it carries. */
function carrierRawText(
	carrier: CaseListOrderPlan["carriers"][number],
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
): string {
	return columnRawText(
		{
			uuid: carrier.column,
			field: carrier.field,
			via: carrier.via,
			readFrom: carrier.readFrom,
			showOwner: carrier.showOwner,
		},
		row,
		context,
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
	column: Column,
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
): string {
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
				? mappingPositionText(column, row, context)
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
 * the list (rule 11), followed by the list's own order where no pick still
 * resolves or the choice keeps it. Resolve the picks and order the rules
 * once for all matching rows. The store's case id tie-breaker is no rule.
 */
export function caseListOrderTermsForChoice(
	plan: CaseListOrderPlan | undefined,
	context: FilterContext,
	choice: CaseListSortChoice = LIST_ORDER,
	loading?: CaseListLoading,
): (row: CaseRowWithCalculated) => readonly OrderTerm[] {
	if (plan === undefined) return () => [];
	const picks = caseListPickedOrders(plan, choice.picks);
	const rules: {
		order: number;
		read(row: CaseRowWithCalculated): OrderTerm[];
	}[] = [];
	if (picks.length === 0 || choice.thenListOrder) {
		for (const field of plan.fields) {
			const { key, rule } = field;
			if (rule === undefined || key === undefined) continue;
			rules.push({
				order: rule.order,
				read: (row) =>
					fieldOrderTerms(key, field.comparator, field, row, context),
			});
		}
		for (const { sort, order, comparator } of plan.calculations)
			rules.push({
				order,
				read: (row) => [
					{ text: String(row.calculated[sort.uuid] ?? ""), comparator },
				],
			});
		for (const carrier of plan.carriers)
			rules.push({
				order: carrier.rule.order,
				read: (row) => [carrierTerm(carrier, row, context)],
			});
		rules.sort((a, b) => a.order - b.order);
	}
	// AsyncEntity normalizes sort text. A pick without a sort value
	// falls back to the raw template, which keeps its accents.
	const sortTerms = (terms: OrderTerm[]) =>
		loading
			? terms.map((term) => ({ ...term, text: normalizeForFilter(term.text) }))
			: terms;
	return (row) => [
		...picks.flatMap((pick) => {
			const terms = pickOrderTerms(pick, row, context);
			return pick.order.templateFallback ? terms : sortTerms(terms);
		}),
		...rules.flatMap((rule) => sortTerms(rule.read(row))),
	];
}

function carrierTerm(
	carrier: CaseListOrderPlan["carriers"][number],
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
): OrderTerm {
	return {
		text:
			carrier.key.kind === "distance-property"
				? String(row.calculated[caseSortDistanceValue(carrier.column)] ?? "")
				: carrierRawText(carrier, row, context),
		comparator: carrier.comparator,
	};
}

/** The terms of the order by one field or carrier alone. */
function pickOrderTerms(
	{ order, field, carrier }: CaseListPickedOrder,
	row: CaseRowWithCalculated,
	context: FilterContext,
): OrderTerm[] {
	if (order.key.kind === "independent-calculation")
		return [
			{
				text: String(row.calculated[order.key.sort.uuid] ?? ""),
				comparator: order.comparator,
			},
		];
	if (carrier !== undefined) return [carrierTerm(carrier, row, context)];
	return field === undefined
		? []
		: fieldOrderTerms(order.key, order.comparator, field, row, context);
}

function fieldOrderTerms(
	key: CaseListSortKey,
	comparator: CaseListComparator,
	field: CaseListShortField,
	row: CaseRowWithCalculated,
	context: FilterContext,
): OrderTerm[] {
	if (key.kind !== "option-label")
		return [
			{
				text: sortKeyText(key, field.column, row, context),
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
		key.via === undefined && !key.readFrom
			? context.orderProperties.get(key.property)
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

/**
 * Whether two rows' order terms compare equal on every term, as the case
 * store compares them (`sortKeys.ts::compileSortKey`). EntitySorter checks
 * blanks before coercing strings. Object.is agrees with Double.compare on
 * ties, including equal NaNs and distinct positive and negative zeros.
 */
export function orderTermsTie(
	a: readonly OrderTerm[],
	b: readonly OrderTerm[],
	epoch: PreviewPlatformRules["dayNumberEpoch"],
): boolean {
	if (a.length !== b.length) return false;
	return a.every((term, index) => {
		const other = b[index];
		return (
			other !== undefined &&
			term.comparator === other.comparator &&
			Object.is(orderValue(term, epoch), orderValue(other, epoch))
		);
	});
}

function orderValue(
	{ text, comparator }: OrderTerm,
	epoch: PreviewPlatformRules["dayNumberEpoch"],
): string | number {
	if (text === "" || comparator === "text") return text.toLowerCase();
	// This comparison groups rows already ordered by coreSortNumber. Its
	// timestamp check puts dates outside PostgreSQL's AD range with NaNs.
	// In particular, parsing a year-zero leap day through XPath would fold
	// it to 1 AD and throw while rounding the nonexistent February 29.
	const year = /^([0-9]+)-/.exec(javaTrim(text))?.[1];
	if (year !== undefined && (Number(year) === 0 || Number(year) > 294_276))
		return NaN;
	// Only Formplayer re-sorts fuzzy matches within ties. It counts a
	// date in the worker's zone from its server's UTC epoch.
	const value = toNumber(text, epoch);
	return comparator === "integer" ? Math.trunc(value) : value;
}
