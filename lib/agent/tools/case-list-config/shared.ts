/**
 * Shared input schemas + uuid helpers for the case-list-config SA
 * tools.
 *
 * The case-list config has four slots — `columns`, `filter?`,
 * `searchInputs`, `tile?`. `configureCaseList` is the preferred resource-level
 * call when several known changes belong together; it lowers to the same
 * granular mutations described below and commits once. The granular surface
 * remains available for focused edits:
 *
 *   - One wholesale tool for `filter` (`setCaseListFilter`) — a filter
 *     is one Expression, so the wholesale shape fits.
 *   - Op tools for the two arrays — a list-add (`addCaseListColumns` /
 *     `addSearchInputs`) plus update / remove / reorder for each of
 *     `columns` and `searchInputs`. The add tools take a list (one item is
 *     a length-1 array); the rest keep each call's payload small + the SA's
 *     working memory of authored uuids tractable.
 *   - One layout tool for `tile` (`setCaseListTile`), which also carries
 *     the per-field placements. Placement lives with the layout rather than
 *     on the column ops because the two are judged together: while the tile
 *     is on, every field shown in Results needs a place, and no two fields
 *     may share a square — so turning the tile on, and every later
 *     rearrangement, has to land as one batch.
 *
 * The ops route their array-walk + error-shaping through the
 * `addColumnsMutation` / `addSearchInputsMutation` family in
 * `lib/agent/blueprintHelpers.ts` — the same builders any non-SA
 * caller (UI mutation) reuses. This file owns the SA-boundary inputs:
 *
 *   - `columnInputSchema` / `columnUpdateInputSchema` /
 *     `searchInputDefInputSchema` — the exact union shapes the SA
 *     passes when adding or updating an entry. `uuid` is omitted from each
 *     arm; the tool mints it on `add` and looks it up on `update`.
 *   - `tileCellInputSchema` / `caseTileLayoutInputSchema` /
 *     `tilePlacementInputSchema` — the tile-layout shapes.
 *   - `newUuid` — uuid mint helper.
 *
 * The `moduleNotFoundResult` helper is consumed by every case-list-
 * config tool; its definition lives at `tools/shared/` because more
 * than one SA tool family uses it. The re-export below preserves the
 * existing import path inside this family.
 */

import { z } from "zod";
import { fixedSearchRangeExpression } from "@/lib/commcare/searchRangeStartingValue";
import { RESERVED_SEARCH_INPUT_NAMES } from "@/lib/commcare/suite/case-search/reservedInputNames";
import { columnNotOnListMessage } from "@/lib/commcare/validator/rules/case-list/columnNotOnList";
import { deepEqual } from "@/lib/doc/deepEqual";
import {
	addressSearchInputSchema,
	advancedDateRangeSearchInputSchema,
	advancedScalarSearchInputSchema,
	advancedSelectSearchInputSchema,
	asUuid,
	type Column,
	caseTileGroupingSchema,
	caseTileLayoutSchema,
	columnSchema,
	columnSort,
	columnSortShape,
	hiddenSearchInputSchema,
	SEARCH_INPUT_TYPES,
	type SearchInputDef,
	type SearchInputType,
	searchInputRequiredSchema,
	searchInputValidationSchema,
	searchStartingDatesSchema,
	simpleDateRangeSearchInputSchema,
	simpleScalarSearchInputSchema,
	simpleSelectSearchInputSchema,
	TILE_GRID_COLUMNS,
	TILE_MIN_ROWS,
	type TileCell,
	tileCell,
	tileCellSchema,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import { caseMappingComparison } from "@/lib/domain/caseMappingRows";
import {
	conditionSchema,
	type Expression,
	expressionReadsCaseData,
	expressionReferencesAnySearchInput,
	isRelationPath,
	literal,
	term,
	valueSchema,
} from "@/lib/domain/expression";
import { mapExpressionAst } from "@/lib/domain/expression/mapAst";
import { isWorkerRestoredCaseSelection } from "@/lib/domain/expression/ruleSets";
import {
	readsPlainSearchName,
	SEARCH_NAME_READ_REFUSAL,
} from "@/lib/domain/expression/searchName";
import {
	projectChoiceSearchInput,
	projectRangeSearchInput,
	projectScalarSearchInput,
} from "@/lib/domain/modules";
import {
	caseWriteViaInputSchema,
	toCaseWriteVia,
} from "../case-operations/shared";

/**
 * The order a lookup-backed choice question lists its choices in. The option
 * shape carries no description of its own, so the search-input tools state
 * the default where they speak.
 */
export const SEARCH_INPUT_LOOKUP_ORDER_SENTENCE =
	"A choice question backed by a lookup table lists its choices in the order of the text in options.sortColumnId; omit it to order them by the label column.";

/**
 * The names CommCare reads as part of a search request. The search-input
 * tools end their descriptions with it: it names every reserved name, where
 * the gate refuses fewer, so a model that avoids them all meets neither
 * refusal.
 */
export const RESERVED_SEARCH_INPUT_NAMES_SENTENCE = `CommCare reads these names as part of the search request, never as a case property, so name no Search question or hidden value any of them: ${RESERVED_SEARCH_INPUT_NAMES.join(", ")}.`;

/**
 * Statically canonical views of the authoring schemas.
 *
 * SA, MCP, builder, and document storage all speak this same UUID-backed AST.
 */
const predicateInputSchema = conditionSchema as z.ZodType<Expression>;
const valueExpressionInputSchema = valueSchema as z.ZodType<Expression>;

// ── Tool input schemas — column + search-input shapes without uuid ──
//
// `addCaseListColumns` mints a fresh uuid per column; `updateCaseListColumn`
// preserves the existing uuid keyed by `columnUuid`. Both accept the same
// kind-discriminated body — built from one set of arms, with the replace
// surface dropping the tile cell as well (see `columnUpdateInputSchema`).
// The search-input tools share one schema across both surfaces.
//
// Each arm comes from `columnSchema.options` / `searchInputDefSchema.options`.
// Column identity is minted/carried by the tool. Sequence lives only in the
// case-list config's Results and Details UUID arrays and is authored through
// `reorderCaseListColumns`, never as a member property supplied by the SA.
// Destructuring per-arm preserves the TS-inferred per-arm shape so the
// discriminated union retypes cleanly — the
// `Iterable<ZodObject>.map(...)` form drops the per-arm narrowing into
// a non-callable union TS can't dispatch through `omit`.

// Positional destructure of the domain `columnSchema` arms — the order
// MUST track `columnSchema`'s `z.discriminatedUnion([...])` member order
// in `lib/domain/modules.ts`. Adding a column kind there requires adding it
// here, and to both column-input unions below, in the same position.
const [
	plainColumnArm,
	dateColumnArm,
	dateCountColumnArm,
	overdueMarkerColumnArm,
	formattedTextColumnArm,
	workerDistanceColumnArm,
	mapLocationColumnArm,
	mapLayerColumnArm,
	phoneColumnArm,
	idMappingColumnArm,
	imageMapColumnArm,
	intervalColumnArm,
	linkColumnArm,
	calculatedColumnArm,
] = columnSchema.options;

/**
 * Per-arm `Column` schema with identity omitted — the surface the SA passes
 * when adding or updating a column. The uuid is the tool's (minted on add,
 * looked up by `columnUuid` on update), and position is not the column's to
 * carry at all: it lives in the config's two ordering arrays.
 */
const columnToolOwnedSlots = { uuid: true } as const;

/* The per-arm omits are bound to named consts rather than mapped over
 * `columnSchema.options`, for the same reason the positional destructure above
 * exists: `Iterable<ZodObject>.map(...)` collapses the per-arm narrowing into a
 * union `omit` can't dispatch through. Binding them also lets the update-path
 * union below drop one more slot from the SAME arms without restating them. */
const newColumnIdentity = {
	columnUuid: uuidSchema
		.optional()
		.describe(
			"Stable UUID for this new column. Supply it when another item in the call references the column; otherwise Nova mints it.",
		),
};

/* What every arm says of being hidden from Results, said once and attached to
 * each arm's own `visibleInList`. The rule for every kind's order rule is said
 * once a schema, in `CASE_LIST_ORDER_GUIDANCE`, because a text on a slot every
 * arm holds is paid once an arm; each arm's `sort` says only what that kind
 * orders by. */
const VISIBLE_IN_LIST_DESCRIPTION =
	"Leave it out to show the column on Results; false hides it there. The list's search still matches a hidden column. In a list with a case tile a hidden column is not on the tile, and the search matches it only where it carries sort.";

/* What every arm says of a column that is not on the list, attached to each
 * arm's own `notOnList`. */
const NOT_ON_LIST_DESCRIPTION =
	"true keeps the column off the list: only Details shows it, and the list neither searches nor sorts by it. It hides the column on Results too. Leave it out for a column on the list.";

/** The refusal of a column sent both shown on Results and off the list. */
export const NOT_ON_LIST_SHOWN_REFUSAL =
	"A column can't be shown on Results and off the list at once. Leave out notOnList to show it, or leave out visibleInList to keep it off the list.";

/**
 * A column arm's `sort` slot carrying that arm's own description. Each arm
 * builds a fresh optional around the rule's keys rather than describing the
 * domain arm's `sort`: a description on that one shared optional is a clone
 * of it, which emits as a reference to the shared optional wrapped around a
 * reference to the sort, and the provider keeps only the inner reference.
 * The input takes the keys with no refinement: an explicit `blanks` equal to
 * the direction's own is stored as its absence (`stampColumnUuid`, through
 * `columnSort`), never refused.
 */
const columnSortInput = (description: string) =>
	z.strictObject(columnSortShape).optional().describe(description);

/**
 * A column arm's tile cell as an input: the domain cell with its three
 * presentation slots optional, since `tileCellFromInput` fills each one the
 * input leaves out. It carries no description, as the domain slot carries
 * none.
 */
const columnTileInputSchema = tileCellSchema
	.extend({
		horizontalAlign: tileCellSchema.shape.horizontalAlign.optional(),
		verticalAlign: tileCellSchema.shape.verticalAlign.optional(),
		fontSize: tileCellSchema.shape.fontSize.optional(),
	})
	.optional();

/** The slots every arm takes beside its own: identity, Results visibility,
 *  whether the list carries the column at all, and a tile cell whose
 *  presentation the input may leave out. */
const columnInputSlots = {
	...newColumnIdentity,
	visibleInList: plainColumnArm.shape.visibleInList.describe(
		VISIBLE_IN_LIST_DESCRIPTION,
	),
	notOnList: z.literal(true).optional().describe(NOT_ON_LIST_DESCRIPTION),
	tile: columnTileInputSchema,
};

/** A property column's walk to the case whose property it shows, as an input:
 *  the domain's `via` as a list, the spelling case operations take
 *  (`caseWriteViaInputSchema`), which `stampColumnUuid` makes the domain's
 *  non-empty tuple. */
const columnViaInput = {
	via: caseWriteViaInputSchema
		.optional()
		.describe(
			'Show field of the case above this one instead of this case\'s own, one link per step from this case, nearest first. parent needs no type: [{"identifier":"parent"}] reaches this case type\'s parent. Any other link names the case type it reaches: [{"identifier":"host","throughCaseType":"household"}]. Leave it out for this case\'s own property. In a menu that offers Search, a link, an interval, or a plain column showing a choice\'s label can\'t read through it; show the saved value instead.',
		),
};

const plainColumnInputArm = plainColumnArm.omit(columnToolOwnedSlots).extend({
	...columnInputSlots,
	...columnViaInput,
	sort: columnSortInput(
		"This column's order rule. A plain column orders by the saved value, as a number for a number property and as text otherwise; shown on Results over a choice property with options, by the option label it shows unless showChoice requests the saved value.",
	),
});
const dateColumnInputArm = dateColumnArm.omit(columnToolOwnedSlots).extend({
	...columnInputSlots,
	...columnViaInput,
	sort: columnSortInput(
		"This column's order rule. A date column orders by the saved date, whatever pattern shows it.",
	),
	pattern: dateColumnArm.shape.pattern.describe(
		"How the date is shown, as a CommCare date pattern such as %Y-%m-%d or %B %e, %Y. It can't hold a straight apostrophe ('); a curved one (’) works.",
	),
});
const dateCountColumnInputArm = dateCountColumnArm
	.omit(columnToolOwnedSlots)
	.extend({
		...columnInputSlots,
		...columnViaInput,
		sort: columnSortInput(
			"Order by the saved date. The worker sees the whole number of periods since or until that date.",
		),
	});
const overdueMarkerColumnInputArm = overdueMarkerColumnArm
	.omit(columnToolOwnedSlots)
	.extend({
		...columnInputSlots,
		...columnViaInput,
		afterDays: overdueMarkerColumnArm.shape.afterDays.describe(
			"Show an asterisk when the saved date is missing or more than this many days have elapsed. Zero means after the date passes. A negative number brings the marker forward.",
		),
		sort: columnSortInput(
			"Order by the marker shown. Results has a narrow marker without a heading. Details shows the authored heading.",
		),
	});
const formattedTextColumnInputArm = formattedTextColumnArm
	.omit(columnToolOwnedSlots)
	.extend({
		...columnInputSlots,
		...columnViaInput,
		sort: columnSortInput(
			"Order by the saved text, including the formatting marks.",
		),
	});
const workerDistanceColumnInputArm = workerDistanceColumnArm
	.omit(columnToolOwnedSlots)
	.extend({
		...columnInputSlots,
		...columnViaInput,
		sort: columnSortInput(
			"Order by the distance in metres. Android shows kilometers from the worker's current position.",
		),
	});
const mapLocationColumnInputArm = mapLocationColumnArm
	.omit(columnToolOwnedSlots)
	.extend({
		...columnInputSlots,
		...columnViaInput,
		sort: columnSortInput(
			"Order by the saved coordinates. Android uses the first location with coordinates. Web Apps uses the first location.",
		),
	});
const mapLayerColumnInputArm = mapLayerColumnArm
	.omit(columnToolOwnedSlots)
	.extend({
		...columnInputSlots,
		...columnViaInput,
		sort: columnSortInput("Order by the saved map layer value."),
		visibleInDetail: z
			.literal(false)
			.describe(
				"Map layers belong to Results. Add a separate text item to show the information in Details.",
			),
		layer: mapLayerColumnArm.shape.layer.describe(
			"Each layer needs a map location in Results. A color also needs the matching boundary or points layer. Add prerequisites and layers together in one batch.",
		),
	});
const phoneColumnInputArm = phoneColumnArm.omit(columnToolOwnedSlots).extend({
	...columnInputSlots,
	...columnViaInput,
	sort: columnSortInput(
		"This column's order rule. A phone column orders by the saved value.",
	),
});
const idMappingColumnInputArm = idMappingColumnArm
	.omit(columnToolOwnedSlots)
	.extend({
		...columnInputSlots,
		...columnViaInput,
		sort: columnSortInput(
			"This column's order rule. By default, a label table sorts by mapping order. With first-match behavior it sorts by the displayed label in the worker’s language, with an unmatched value blank.",
		),
		mapping: idMappingColumnArm.shape.mapping.describe(
			"Give each row a label and one saved value or typed condition. By default a value matches a sequence between spaces, including a blank. Choose first-match behavior for whole-value equality or a condition. An unmatched case shows no label. On an update, keep each existing row's uuid, including when changing its rule or position.",
		),
	});
const imageMapColumnInputArm = imageMapColumnArm
	.omit(columnToolOwnedSlots)
	.extend({
		...columnInputSlots,
		...columnViaInput,
		sort: columnSortInput(
			"This column's order rule. Shown on Results, an image map orders by the order of its mapping entries: cases holding the first entry's value come first when ascending, and a value with no entry counts as no value.",
		),
		entryPointUuid: imageMapColumnArm.shape.entryPointUuid.describe(
			"Leave this out unless getModule lists listIconDestinations for this column; no other form can be named. Naming one of those deep links makes the image on Results an icon a worker taps to submit that form for the case, in Web Apps only.",
		),
		mapping: imageMapColumnArm.shape.mapping.describe(
			"Images in match order. By default each value matches one of the saved choices. Set match to exact to match the entire saved value, including an empty value. For a condition, provide when instead of value and match. Omit assetId to show no image for a match. The first match supplies its image and optional description in Web Apps. Keep that row’s uuid through changes.",
		),
	});
const intervalColumnInputArm = intervalColumnArm
	.omit(columnToolOwnedSlots)
	.extend({
		...columnInputSlots,
		...columnViaInput,
		sort: columnSortInput(
			"This column's order rule. Shown on Results, an interval column orders by the text it shows, compared as text, so 10 comes before 2.",
		),
	});
/* `linkText` is described here rather than left to the prompt: it is the
 * one column slot whose two CommCare limits decide whether an author
 * wants the kind at all, and a slot's own description travels with the
 * tool schema on every call. */
const linkColumnInputArm = linkColumnArm.omit(columnToolOwnedSlots).extend({
	...columnInputSlots,
	...columnViaInput,
	sort: columnSortInput(
		"This column's order rule. A link column orders by the saved value, never by its link text.",
	),
	linkText: linkColumnArm.shape.linkText.describe(
		'Link label shared by every row and app language, such as "View photo". Use a link column for a saved URL. CommCare Web Apps opens it as a link; Android shows the address as text.',
	),
});
const calculatedColumnInputArm = calculatedColumnArm
	.omit({
		...columnToolOwnedSlots,
		inlineResultProperty: true,
		separateSortGroup: true,
	})
	.extend({
		...columnInputSlots,
		sort: columnSortInput(
			"This column's order rule. A calculated column can show different kinds of values in different rows. Without an explicit comparator, a numeric expression orders by number and a calculation with mixed results orders by text.",
		),
		texts: calculatedColumnArm.shape.texts.describe(
			"Reusable wording in the calculated field. Give each piece its own UUID and source-language label, then read it using case-text('UUID') in the calculation. Keep each UUID when editing its wording. Translated calculations display and sort in the worker’s language.",
		),

		searchResultCalculation:
			calculatedColumnArm.shape.searchResultCalculation.describe(
				"Calculate a displayed value using returned cases. For a separate Search, a column that needs the results or answers requires Web Apps. Android can open the local list first and use the Search calculation even with a saved alternative. When forms read Search, Android can use returned cases but reaching a submitted answer can stop the list. Web Apps supplies submitted fields. Use count on a Search field to distinguish an absent answer from a saved value. Keep the column's expression as the saved alternative. Use searchOnly only when every route to the column runs Search.",
			),
		searchResultDetail: calculatedColumnArm.shape.searchResultDetail.describe(
			"Show one submitted answer in standalone Web Apps Search results. For Details, set notOnList to true and keep a literal Text expression as the saved alternative. Choose a Text, Date, Date range, Barcode, or choice field by UUID. A hidden field that Search offers can supply its starting value. For the Results list, set searchResultDetail.onList and set visibleInDetail to false. Use an empty ordinary literal. Prefix and suffix may be empty. A missing value contributes empty text. Use text alone for fixed Details wording",
		),
		expression: valueExpressionInputSchema,
	});

export const CALCULATED_SEARCH_EXPRESSION_GUIDANCE =
	"When the module uses Search, a calculated column can use the current case or show one parent property by itself. Do not wrap the parent property in another calculation.";

/**
 * What a free-text search answer holding both quote marks finds, said once:
 * ends the description of every tool property that holds a Search input's
 * body. CommCare's search language has no escape for a quote, so the emitter
 * sends `match-none()` for such an answer on Android, which never enforces
 * the prompt's validation; Web Apps stops it at the prompt.
 */
export const SEARCH_ANSWER_QUOTE_MARKS_GUIDANCE =
	"On Android, an answer that holds both ' and \" finds nothing.";

/**
 * How a list orders, said once a schema: appended after
 * `CALCULATED_SEARCH_EXPRESSION_GUIDANCE` wherever that is, and on
 * `updateModule`'s `case_list_columns`, which holds the same arms. It states
 * the order plan (`lib/domain/caseListOrder.ts::caseListOrderPlan`) and the
 * rules that refuse an order rule (`CASE_LIST_SORT_PROPERTY_AMBIGUOUS`,
 * `CASE_TILE_HIDDEN_CALCULATED_SORT`, `CASE_LIST_SORT_LABEL_NOT_SHOWN`).
 */
export const CASE_LIST_ORDER_GUIDANCE =
	"The lowest priority decides the default order. Later priorities break ties. With no rules, cases follow the first item shown on Results, ascending. Blanks come first when ascending and last when descending unless the rule changes that choice. A property rule belongs to the first Results field whose order key it uses. A hidden field can order by its saved value. In a tile, hidden calculated columns and hidden case IDs cannot carry a column rule. A named independent calculation in calculatedSorts can order the list without a display column. Two independent choices can use the same value under different names. A visible field is offered in Sort by under its heading. Give a hidden field a sort label to offer it as a worker choice. A sort-only property's menuPosition can place it before other extra fields without changing its priority.";

export const columnInputSchema = z.discriminatedUnion("kind", [
	plainColumnInputArm,
	dateColumnInputArm,
	dateCountColumnInputArm,
	overdueMarkerColumnInputArm,
	formattedTextColumnInputArm,
	workerDistanceColumnInputArm,
	mapLocationColumnInputArm,
	mapLayerColumnInputArm,
	phoneColumnInputArm,
	idMappingColumnInputArm,
	imageMapColumnInputArm,
	intervalColumnInputArm,
	linkColumnInputArm,
	calculatedColumnInputArm,
]);
export type ColumnInput = z.infer<typeof columnInputSchema>;

/**
 * The same column body with the tile cell dropped as well — the shape the
 * REPLACE surface (`updateCaseListColumn`) takes.
 *
 * A column's tile placement is preserved across every content replacement (the
 * `updateColumn` reducer carries the current cell onto the incoming body
 * unconditionally because content and placement are independent merge units).
 * A `tile` supplied here would therefore be read, echoed back in the
 * message, and silently discarded. Placement is authored through
 * `setCaseListTile`, which is also the only shape that can move two fields at
 * once — and a swap has to land in one batch, since no two cells may share a
 * square. The ADD surface keeps `tile` because a column joining a case list that
 * is ALREADY laid out as a tile has to be born placed, or the commit gate
 * rejects the add for a field with nowhere to sit.
 */
export const columnUpdateInputSchema = z.discriminatedUnion("kind", [
	plainColumnInputArm.omit({ tile: true, columnUuid: true }),
	dateColumnInputArm.omit({ tile: true, columnUuid: true }),
	dateCountColumnInputArm.omit({ tile: true, columnUuid: true }),
	overdueMarkerColumnInputArm.omit({ tile: true, columnUuid: true }),
	formattedTextColumnInputArm.omit({ tile: true, columnUuid: true }),
	workerDistanceColumnInputArm.omit({ tile: true, columnUuid: true }),
	mapLocationColumnInputArm.omit({ tile: true, columnUuid: true }),
	mapLayerColumnInputArm.omit({ tile: true, columnUuid: true }),
	phoneColumnInputArm.omit({ tile: true, columnUuid: true }),
	idMappingColumnInputArm.omit({ tile: true, columnUuid: true }),
	imageMapColumnInputArm.omit({ tile: true, columnUuid: true }),
	intervalColumnInputArm.omit({ tile: true, columnUuid: true }),
	linkColumnInputArm.omit({ tile: true, columnUuid: true }),
	calculatedColumnInputArm.omit({ tile: true, columnUuid: true }),
]);
export type ColumnUpdateInput = z.infer<typeof columnUpdateInputSchema>;

// ── Tile layout input shapes ────────────────────────────────────────
//
// The tile is the case list's OTHER layout: instead of a row of columns,
// each Results field occupies a rectangle on a fixed grid. Two things are
// authored, and `setCaseListTile` takes both in one call because the commit
// gate judges them together — while the tile layout is on, every field shown
// in Results must have a place, so turning it on and placing the fields is
// one act.
//
// The five presentation slots live INSIDE the cell and nowhere else. CommCare
// cannot spell alignment, text size, border, or shading for a field that has
// no rectangle (`<style>` is invalid without a complete `<grid>` child —
// `lib/commcare/suite/case-list/tileStyle.ts`), so an unplaced field carrying
// presentation is a state with no wire form. Keeping them in the cell object
// is what makes it unrepresentable.

/**
 * One field's rectangle on the tile grid — the domain `TileCell` with
 * SA-facing descriptions layered on. The domain requires alignment and size
 * on every cell; here the three are optional, and `tileCellFromInput` gives
 * each one the input leaves out its default, the value its description names.
 *
 * Grid BOUNDS are deliberately not restated as schema maxima. A cell can leave
 * the grid two ways (origin or span), overlap is a second geometry failure, and
 * `lib/commcare/validator/rules/case-list/caseTileLayout.ts` already owns one
 * message for each that names the offending field by its header. A partial
 * parse-time bound would answer the same mistake in a second, worse voice.
 */
export const tileCellInputSchema = tileCellSchema.extend({
	x: tileCellSchema.shape.x.describe(
		`Column the field starts in, counting from 0 at the left edge. The grid is ${TILE_GRID_COLUMNS} columns wide, so x + width may not pass ${TILE_GRID_COLUMNS}.`,
	),
	y: tileCellSchema.shape.y.describe(
		`Row the field starts in, counting from 0 at the top. The grid has a row for each field the tile shows, and at least ${TILE_MIN_ROWS}: y + height may not pass that. A Details tile counts each of its tabs as a field too.`,
	),
	width: tileCellSchema.shape.width.describe(
		"How many columns the field spans. No two fields may cover the same square.",
	),
	height: tileCellSchema.shape.height.describe(
		"How many rows the field spans. No two fields may cover the same square.",
	),
	horizontalAlign: tileCellSchema.shape.horizontalAlign
		.optional()
		.describe(
			"Where the content sits across the field's own rectangle: left, center or right. Leave it out for left.",
		),
	verticalAlign: tileCellSchema.shape.verticalAlign
		.optional()
		.describe(
			"Where the content sits down the field's own rectangle: top, middle or bottom. Leave it out for top.",
		),
	fontSize: tileCellSchema.shape.fontSize
		.optional()
		.describe(
			"Text size for this field: small, medium or large. Leave it out for medium. A tile's text has its own three sizes and never follows the rest of the list, so set small or large only where a field should recede or stand out.",
		),
	androidOnly: tileCellSchema.shape.androidOnly.describe(
		"Show the raw value in this Results tile cell only on Android. Web Apps keeps its geometry and hides the value. Details tiles use normal rows on Android.",
	),
	showBorder: tileCellSchema.shape.showBorder.describe(
		"Draw a box around this field. Turning it on for ANY field puts the WHOLE tile into boxed layout, which re-spaces every other field on the tile too — so decide it for the tile, not for one field.",
	),
	showShading: tileCellSchema.shape.showShading.describe(
		"Shade this field's box. Tile-wide in the same way `showBorder` is: one shaded field re-spaces the whole tile.",
	),
});

/**
 * The tile layout itself — the domain `CaseTileLayout` with an SA-facing
 * description. PRESENCE is the switch, so the object carries only the extra
 * choices a tile offers; an empty object is a perfectly ordinary tile.
 */
export const caseTileLayoutInputSchema = caseTileLayoutSchema.extend({
	persistOnForms: caseTileLayoutSchema.shape.persistOnForms.describe(
		"Keep the tile on screen once a case is chosen from this list: above the menu the case opens and the lists and forms after it, so the worker can see which case they are working on. Where cases are chosen from several lists, the first chosen case whose list keeps its tile is the one shown. Leave it out for a tile that shows only on the case list.",
	),
	grouping: z
		.strictObject({
			identifier: caseTileGroupingSchema.shape.identifier.describe(
				"The name of the case connection to group by, often `parent`. Use `*` to consider all direct connections. Each case needs at most one matching connection for Web Apps to show the list.",
			),
			key: caseTileGroupingSchema.shape.key.describe(
				"Use case-type to group by the connected case type, or relationship to group by the connection kind. Omit this to group by the connected case.",
			),
			test: caseTileGroupingSchema.shape.test.describe(
				"An optional test on a connection or the case carrying it. A case-leaf operand such as {kind: 'case-leaf', leaf: {name: 'case_name'}} reads the case on the tile. Compare text exactly, by prefix, suffix, or contains, and combine tests with all, any, not, or choose. Cases without a matching connection share the empty group.",
			),
			predicates: caseTileGroupingSchema.shape.predicates.describe(
				"Ordered connection tests and positions. A position uses {kind: 'position', position: 1} for the first connection remaining after earlier filters, in case restore order. A count-case-leaf operand checks how many nodes a named case field supplies. The separate test, if given, runs last.",
			),
			headerRows: caseTileGroupingSchema.shape.headerRows.describe(
				"How many of the tile's top rows form the heading once per group, using the first case. A field stays entirely in the heading if it starts there. Zero repeats every field within each group. A negative count gives cases their own selectable tiles in group order.",
			),
		})
		.optional()
		.describe(
			"Group the cases by a connection or the connected case type. Leave grouping out for one tile per case. Three consequences worth telling the user about. Choosing a group opens its first case. Cases with no such connection form one group, and on Android an unfinished form for one of those cases can't be opened again. The list pages by group, so each page holds whole groups.",
		),
});

/* `tilePlacementInputSchema` pairs a cell with the uuid it belongs to; it is
 * declared beside `uuidInputSchema` at the foot of this file, which is where
 * that shared addressing schema lives. */

/**
 * The widget kinds the SA, MCP, builder, and persisted document all author.
 */
export const SA_SEARCH_INPUT_TYPES = SEARCH_INPUT_TYPES;

/**
 * The Search-screen boundary the commit gate also enforces, said at the
 * tool boundary so the model reads the reason beside its own call. Every
 * slot here evaluates before any case is selected. A check can count rows
 * or properties selected from the worker's restore. The slot checker judges
 * their filters. Hidden values open before anyone answers.
 */
function refineSearchInputBoundary(
	input:
		| {
				kind: "simple" | "advanced" | "parameter";
				type: SearchInputType;
				default?: Expression;
				required?: { when?: Expression };
				validation?: { rule: Expression };
				predicate?: Expression;
		  }
		| { kind: "hidden"; value?: Expression }
		| { kind: "address"; default?: Expression },
	ctx: z.RefinementCtx,
): void {
	if (input.kind === "hidden") {
		if (input.value === undefined) return;
		if (expressionReadsCaseData(input.value)) {
			ctx.addIssue({
				code: "custom",
				path: ["value"],
				message:
					"A hidden search value is worked out when the Search screen opens, before any case is selected, so it cannot read case properties or relationships. Use a fixed value, `now()`, `today()`, or a current-user/session value.",
			});
		}
		if (expressionReferencesAnySearchInput(input.value)) {
			ctx.addIssue({
				code: "custom",
				path: ["value"],
				message:
					"A hidden search value is worked out before anyone answers the Search screen, so it cannot read another search input. Use a fixed value, `now()`, `today()`, or a current-user/session value.",
			});
		}
		return;
	}
	if (input.default !== undefined && expressionReadsCaseData(input.default)) {
		ctx.addIssue({
			code: "custom",
			path: ["default"],
			message:
				"A search input's starting value is evaluated before any case is selected, so it cannot read case properties or relationships. Use a fixed value, `today()`, or a current-user/session value — or leave `default` out to start the input empty.",
		});
	}
	if (input.kind === "address") return;
	if (input.predicate !== undefined && readsPlainSearchName(input.predicate))
		ctx.addIssue({
			code: "custom",
			path: ["predicate"],
			message: SEARCH_NAME_READ_REFUSAL,
		});
	for (const [path, predicate] of [
		[["required", "when"], input.required?.when],
		[["validation", "rule"], input.validation?.rule],
	] as const) {
		if (predicate === undefined) continue;
		const withoutRestoredCounts = mapExpressionAst(predicate, {
			mapExpression: (node) =>
				node.kind === "count" &&
				!isRelationPath(node.via) &&
				isWorkerRestoredCaseSelection(node.via)
					? term(literal(0))
					: undefined,
		});
		if (expressionReadsCaseData(withoutRestoredCounts))
			ctx.addIssue({
				code: "custom",
				path: [...path],
				message:
					"A Search rule runs before any case is selected. It can count the worker’s restored cases, compare Search answers, or use fixed values and worker information.",
			});
	}
}

/** What a search for blank does on each kind of visible field. A simple field
 * sends the blank beside the answer to CommCare HQ's own match; an advanced
 * field's condition reads the answer as the device holds it, the blank joined
 * before it (`#,#answer`, or empty with the box alone), and finds nothing
 * unless it reads that spelling. */
export const SEARCH_FOR_BLANK_DESCRIPTION =
	"Web Apps also lets people find cases where this is blank; Android shows the field without the box. Use it on a simple field with exact or range matching (or matching project-space) on its own property under the same name. An advanced field's condition receives the blank joined before the answer (#,#answer, or an empty value when only the box is ticked), so a condition comparing the answer finds nothing; leave it off there unless the condition reads that spelling.";

/** What hiding a field from Web Apps does, and what it can't carry
 * (`hiddenSearchFieldRefusal`, which the gate enforces). */
export const HIDDEN_SEARCH_FIELD_DESCRIPTION =
	"Web Apps hides the field and its blank-search checkbox. Android shows the field so people can change the answer. A hidden field carries no hint, requirement or check, and a hidden text field matches its own property by its own name exactly (or matching project-space). For a value the search never matches, add a hidden value instead.";

/**
 * The three prompt slots every visible arm shares. The descriptions are
 * shared by all visible input kinds. The tool description explains their
 * Search-screen scope and browser enforcement.
 */
const visibleSearchInputSlots = {
	hint: z
		.string()
		.min(1)
		.optional()
		.describe("Helper text under the input on the Search screen."),
	required: searchInputRequiredSchema
		.optional()
		.describe(
			"`{}` always; `when` conditional on sibling inputs. Without `message`, workers read Nova's sentence. `noMessage: true` keeps a field brought in with no message at all: Web Apps then waits for the answer without saying why, so don't set it otherwise.",
		),
	validation: searchInputValidationSchema
		.omit({ guardPositions: true })
		.optional()
		.describe(
			"One rule a nonblank answer must pass, with its message. Without `message`, workers read CommCare's own 'Sorry, this response is invalid!'.",
		),
	allowBlank: z.literal(true).optional().describe(SEARCH_FOR_BLANK_DESCRIPTION),
	hidden: z.literal(true).optional().describe(HIDDEN_SEARCH_FIELD_DESCRIPTION),
};

const searchInputUuidSlot = {
	searchInputUuid: uuidSchema
		.optional()
		.describe(
			"Supply when another item in the call references this input; otherwise minted.",
		),
};

/**
 * Per-arm `SearchInputDef` schema with `uuid` omitted. It exposes the domain's
 * exact seven final arms to both the SA and MCP surfaces.
 * Mirrors `columnInputSchema` for the search-input add / update tools.
 */
/** The spelling a date range's calculated starting value must produce. The
 * runtimes read a starting range only as two dates joined by " to "
 * (`searchRangeAnswer.ts::startingSearchRange`); the gate checks only that the
 * slot is text, so the model learns the spelling here. */
export const STARTING_RANGE_EXAMPLE =
	"concat(format-date(date-add(today(), -30, 'days'), '%Y-%m-%d'), ' to ', format-date(today(), '%Y-%m-%d'))";
export const STARTING_RANGE_DESCRIPTION = `Where the range starts: {from, to} with ISO calendar dates, or a text calculation that gives the two dates as YYYY-MM-DD joined by ' to ', such as ${STARTING_RANGE_EXAMPLE} for the last 30 days.`;

/** An author can give the two dates directly. A computed or brought-in
 * starting value keeps its full device expression. Both write one slot. The
 * description sits on the union, never on the expression node, so the wire
 * projection keeps that node a `$ref`. */
const startingRangeSchema = z
	.union([
		valueExpressionInputSchema,
		searchStartingDatesSchema.transform((dates) =>
			fixedSearchRangeExpression(dates.from, dates.to),
		),
	])
	.describe(STARTING_RANGE_DESCRIPTION);

const authoredAddressSearchInputSchema = addressSearchInputSchema
	.omit({
		uuid: true,
		group: true,
		required: true,
		validation: true,
		default: true,
		hidden: true,
		addressReceiver: true,
		savedDefault: true,
	})
	.extend({ default: valueExpressionInputSchema.optional() });

export const searchInputDefInputSchema = z
	.union([
		simpleScalarSearchInputSchema.omit({ uuid: true, group: true }).extend({
			...searchInputUuidSlot,
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
		}),
		simpleDateRangeSearchInputSchema.omit({ uuid: true, group: true }).extend({
			default: startingRangeSchema.optional(),
			...searchInputUuidSlot,
			...visibleSearchInputSlots,
		}),
		simpleSelectSearchInputSchema.omit({ uuid: true, group: true }).extend({
			...searchInputUuidSlot,
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
		}),
		advancedScalarSearchInputSchema.omit({ uuid: true, group: true }).extend({
			...searchInputUuidSlot,
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
			predicate: predicateInputSchema,
		}),
		advancedDateRangeSearchInputSchema
			.omit({ uuid: true, group: true })
			.extend({
				default: startingRangeSchema.optional(),
				...searchInputUuidSlot,
				...visibleSearchInputSlots,
				predicate: predicateInputSchema,
			}),
		advancedSelectSearchInputSchema.omit({ uuid: true, group: true }).extend({
			...searchInputUuidSlot,
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
			predicate: predicateInputSchema,
		}),
		projectScalarSearchInput.omit({ uuid: true, group: true }).extend({
			...searchInputUuidSlot,
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
		}),
		projectRangeSearchInput.omit({ uuid: true, group: true }).extend({
			default: startingRangeSchema.optional(),
			...searchInputUuidSlot,
			...visibleSearchInputSlots,
		}),
		projectChoiceSearchInput.omit({ uuid: true, group: true }).extend({
			...searchInputUuidSlot,
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
		}),
		authoredAddressSearchInputSchema.extend(searchInputUuidSlot),
		hiddenSearchInputSchema.omit({ uuid: true, group: true }).extend({
			...searchInputUuidSlot,
			/* The bare AST node, so the wire projection keeps it a `$ref`; a
			 * `.describe()` here would clone the node past the projection's
			 * identity map and inline the whole Expression family. */
			value: valueExpressionInputSchema.optional(),
		}),
	])
	.superRefine(refineSearchInputBoundary);
export type SearchInputDefInput = z.infer<typeof searchInputDefInputSchema>;

/** Full replacement body for an existing Search input; identity is addressed
 * by the enclosing tool and cannot be changed by the body. */
export const searchInputUpdateInputSchema = z
	.union([
		simpleScalarSearchInputSchema.omit({ uuid: true, group: true }).extend({
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
		}),
		simpleDateRangeSearchInputSchema.omit({ uuid: true, group: true }).extend({
			default: startingRangeSchema.optional(),
			...visibleSearchInputSlots,
		}),
		simpleSelectSearchInputSchema.omit({ uuid: true, group: true }).extend({
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
		}),
		advancedScalarSearchInputSchema.omit({ uuid: true, group: true }).extend({
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
			predicate: predicateInputSchema,
		}),
		advancedDateRangeSearchInputSchema
			.omit({ uuid: true, group: true })
			.extend({
				default: startingRangeSchema.optional(),
				...visibleSearchInputSlots,
				predicate: predicateInputSchema,
			}),
		advancedSelectSearchInputSchema.omit({ uuid: true, group: true }).extend({
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
			predicate: predicateInputSchema,
		}),
		projectScalarSearchInput.omit({ uuid: true, group: true }).extend({
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
		}),
		projectRangeSearchInput.omit({ uuid: true, group: true }).extend({
			default: startingRangeSchema.optional(),
			...visibleSearchInputSlots,
		}),
		projectChoiceSearchInput.omit({ uuid: true, group: true }).extend({
			...visibleSearchInputSlots,
			default: valueExpressionInputSchema.optional(),
		}),
		authoredAddressSearchInputSchema,
		hiddenSearchInputSchema.omit({ uuid: true, group: true }).extend({
			value: valueExpressionInputSchema.optional(),
		}),
	])
	.superRefine(refineSearchInputBoundary);
export type SearchInputUpdateInput = z.infer<
	typeof searchInputUpdateInputSchema
>;

// ── Uuid stamp helpers ──────────────────────────────────────────────
//
// The two stamp helpers below finalize an SA create/update command as the
// canonical domain shape (`Column`, `SearchInputDef`) by spreading the newly
// minted or addressed UUID into the object. Their cast lives
// adjacent to the per-arm-omit machinery that makes the cast necessary
// — keeping the rationale and the workaround in one place.

/**
 * Why a column a tool was sent can't be written, where it pairs `notOnList`
 * with a state the list can't hold: shown on Results, or an order rule (the
 * gate's own sentence, `CASE_LIST_COLUMN_NOT_ON_LIST_INVALID`). A call that
 * sends one is refused before staging.
 */
export function columnListStateRefusal(
	column: ColumnInput | ColumnUpdateInput,
): string | undefined {
	if (column.notOnList !== true) return undefined;
	if (column.visibleInList === true) return NOT_ON_LIST_SHOWN_REFUSAL;
	if (column.sort !== undefined) {
		return columnNotOnListMessage(stampColumnUuid(column, newUuid()), "sorted");
	}
	return undefined;
}

/**
 * Stamp the supplied uuid onto a kind-discriminated input column. The
 * cast is required because TS does not preserve per-arm narrowing
 * across a spread on a discriminated union — the structural identity
 * of each arm is preserved at runtime, but the resulting object's
 * static type widens to `Record<string, unknown>` after the spread.
 * The cast funnels back through `Column`, which is exactly the shape
 * the spread produces (every arm of `Column` carries `uuid` plus the
 * arm's discriminator + per-kind fields, all of which `column` already
 * supplies).
 *
 * Used by `addCaseListColumns` (uuid minted via `newUuid`) and
 * `updateCaseListColumn` (uuid carried through from `columnUuid`).
 */
import { bindWorkerColumn } from "@/lib/domain/columnRelation";
import type { UserCollections } from "@/lib/domain/users";

export function stampColumnUuid(
	column: ColumnInput | ColumnUpdateInput,
	uuid: Uuid,
	doc?: UserCollections,
	previous?: Column,
): Column {
	const { columnUuid: _declaredUuid, ...body } = column as ColumnInput;
	const via = "via" in body ? body.via : undefined;
	return bindWorkerColumn(
		{
			...body,
			...(body.kind === "calculated" &&
				previous?.kind === "calculated" &&
				previous.separateSortGroup && {
					separateSortGroup: previous.separateSortGroup,
				}),
			// The typed calculation stays editable without teaching tools a native spelling.
			...(body.kind === "calculated" &&
				previous?.kind === "calculated" &&
				previous.inlineResultProperty &&
				body.searchResultCalculation === undefined &&
				deepEqual(previous.expression, body.expression) && {
					inlineResultProperty: true,
				}),
			...((body.kind === "image-map" || body.kind === "id-mapping") && {
				mapping: body.mapping.map((row) => {
					if (row.uuid !== undefined) return row;
					const prior =
						previous?.kind === body.kind
							? previous.mapping.find(
									(item) =>
										caseMappingComparison(item) === caseMappingComparison(row),
								)
							: undefined;
					return prior === undefined
						? { ...row, uuid: newUuid() }
						: { ...row, ...(prior.uuid && { uuid: prior.uuid }) };
				}),
			}),
			...(via !== undefined && { via: toCaseWriteVia(via) }),
			/* A column off the list is hidden on Results too, so `notOnList`
			 * writes `visibleInList: false` with it. One sent shown as well is
			 * `columnListStateRefusal`'s, and left as sent for the gate. */
			...(body.notOnList === true &&
				body.visibleInList === undefined && { visibleInList: false }),
			...(body.tile !== undefined && { tile: tileCellFromInput(body.tile) }),
			/* A rule is stored in its one form: `blanks` equal to the
			 * direction's own is left out. */
			...(body.sort !== undefined && {
				sort: columnSort(
					body.sort.direction,
					body.sort.priority,
					body.sort.blanks,
					body.sort.label,
					body.sort.comparator,
					body.sort.menuPosition,
				),
			}),
			uuid,
		} as Column,
		Object.values(doc?.userProperties ?? {}),
	);
}

/** The cell an input places: its rectangle, with each presentation slot the
 *  input states and `tileCell()`'s default for each one it leaves out. */
export function tileCellFromInput(cell: TileCellInput): TileCell {
	const { x, y, width, height, ...presentation } = cell;
	return tileCell(x, y, width, height, presentation);
}

/**
 * Stamp the supplied uuid onto a kind-discriminated input search
 * input. Same per-arm-narrowing reasoning as `stampColumnUuid` —
 * spread on a discriminated union widens to `Record<string, unknown>`
 * statically, and the cast funnels back through `SearchInputDef`.
 *
 * Used by `addSearchInputs` (uuid minted via `newUuid`) and
 * `updateSearchInput` (uuid carried through from `searchInputUuid`).
 */
export function stampSearchInputUuid(
	input: SearchInputDefInput | SearchInputUpdateInput,
	uuid: Uuid,
): SearchInputDef {
	const { searchInputUuid: _declaredUuid, ...body } =
		input as SearchInputDefInput;
	return { ...body, uuid } as SearchInputDef;
}

// ── Uuid generation ─────────────────────────────────────────────────

/**
 * Mint a fresh `Uuid` for a freshly-authored column or search input.
 * Wraps `crypto.randomUUID()` so call sites stay typed against the
 * branded `Uuid` shape rather than reaching for `asUuid` inline at
 * every add path.
 */
export function newUuid(): Uuid {
	return asUuid(crypto.randomUUID());
}

// ── Uuid input schema ───────────────────────────────────────────────
//
// Tool-addressing UUIDs deliberately stay plain strings at this wire boundary.
// Tool bodies narrow the parsed value with `asUuid(...)` before handing it to
// the blueprintHelpers atomic builders. Keeping the provider input type
// unbranded also makes that boundary's string-in / branded-domain transition
// explicit even though the shared domain `uuidSchema` is itself now
// transform-free and JSON-Schema-safe.
//
// Used by every atomic-op tool that addresses an existing column /
// search input by uuid (`updateCaseListColumn`, `removeCaseListColumn`,
// `reorderCaseListColumns`, and the search-input parallels).

/**
 * JSON-Schema-safe Uuid wire schema. Accepts a non-empty string at the
 * SA boundary; tool bodies parse through `asUuid` before threading the
 * value into the branded `Uuid`-typed mutation builders.
 */
export const uuidInputSchema = uuidSchema;

/**
 * One field's placement instruction for `setCaseListTile`. `cell` is
 * required-and-nullable: naming a field means deciding where it sits, and
 * `null` is how a field comes off the tile. A field the call does not name
 * keeps the place it already has.
 */
export const tilePlacementInputSchema = z.strictObject({
	columnUuid: uuidInputSchema.describe(
		"Uuid of the case-list field to place. Look at getModule's projection or run searchBlueprint to surface the current uuids.",
	),
	cell: tileCellInputSchema
		.nullable()
		.describe(
			"Where this field sits on the grid, or null to take it off the tile entirely (it keeps its place in the case list, it just has no rectangle).",
		),
});

export type TilePlacementInput = z.infer<typeof tilePlacementInputSchema>;
/** A cell as a tool input states it: alignment and size may be left out. */
export type TileCellInput = z.infer<typeof tileCellInputSchema>;

// ── Uuid-keyed array helpers ────────────────────────────────────────
//
// Pure generic primitives over `{ uuid: Uuid }[]` arrays — the same
// shape every case-list-config slot's op walks (columns, search-inputs,
// any other case-list-shaped array). Reused by the
// `addColumnsMutation` / `addSearchInputsMutation` family in
// `lib/agent/blueprintHelpers.ts` and available to non-SA consumers
// (UI mutations, test fixtures) that operate on the same `{ uuid }[]`
// shape.
//
// Each helper returns a tagged result the caller destructures: success
// → `{ ok: true, items }` carrying the post-mutation array; failure →
// `{ error }` with an Elm-style message naming the missing / unknown
// uuid plus a recovery hint. The agent layer forwards the error string
// verbatim to the SA; the UI layer surfaces its own affordance against
// the same predicate.

/**
 * Tagged result of a uuid-keyed array operation. `ok` carries the
 * post-mutation array as a fresh copy; `error` carries a single
 * human-readable error string the caller forwards.
 */
export type ArrayOpResult<T> = { ok: true; items: T[] } | { error: string };

/**
 * Replace the entry whose `uuid` matches `targetUuid` with `replacement`.
 * Returns a fresh array on success; returns an Elm-style error naming
 * the missing uuid + a recovery hint on failure. `entityLabel` is the
 * human-readable noun the caller wants in error text (e.g. `"case list
 * column"`, `"search input"`).
 */
export function replaceByUuid<T extends { uuid: Uuid }>(
	items: readonly T[],
	targetUuid: Uuid,
	replacement: T,
	entityLabel: string,
): ArrayOpResult<T> {
	const index = items.findIndex((item) => item.uuid === targetUuid);
	if (index < 0) {
		return {
			error: `Tried to update ${entityLabel} ${targetUuid}. Found no entry with that uuid in the module's case list. Look at getModule's projection or run searchBlueprint to surface the current uuids.`,
		};
	}
	const next = items.slice();
	next[index] = replacement;
	return { ok: true, items: next };
}

/**
 * Drop the entry whose `uuid` matches `targetUuid`. Returns a fresh
 * array on success; returns an Elm-style error naming the missing uuid
 * + a recovery hint on failure.
 */
export function removeByUuid<T extends { uuid: Uuid }>(
	items: readonly T[],
	targetUuid: Uuid,
	entityLabel: string,
): ArrayOpResult<T> {
	const index = items.findIndex((item) => item.uuid === targetUuid);
	if (index < 0) {
		return {
			error: `Tried to remove ${entityLabel} ${targetUuid}. Found no entry with that uuid in the module's case list. Look at getModule's projection or run searchBlueprint to surface the current uuids.`,
		};
	}
	const next = items.slice();
	next.splice(index, 1);
	return { ok: true, items: next };
}

/**
 * Reorder the array to match `requestedOrder`. The sequence must be a
 * permutation of the current uuids — every existing uuid present, no
 * duplicates, no unknowns. Three failure arms surface predictably so
 * the caller can repair its request:
 *
 *   - Length mismatch (different cardinality) — names expected vs
 *     actual count.
 *   - Duplicate uuid in the request — names the duplicate.
 *   - Unknown uuid (not in the source array) — names the unknown uuid.
 */
export function reorderByUuid<T extends { uuid: Uuid }>(
	items: readonly T[],
	requestedOrder: readonly Uuid[],
	entityLabel: string,
): ArrayOpResult<T> {
	if (requestedOrder.length !== items.length) {
		return {
			error: `Tried to reorder ${entityLabel}s. Found ${items.length} entries on the module but the request supplied ${requestedOrder.length} uuids. Try a uuid array that contains every existing uuid exactly once.`,
		};
	}
	const seen = new Set<Uuid>();
	for (const uuid of requestedOrder) {
		if (seen.has(uuid)) {
			return {
				error: `Tried to reorder ${entityLabel}s. Found duplicate uuid ${uuid} in the requested order. Try a uuid array with each existing uuid listed exactly once.`,
			};
		}
		seen.add(uuid);
	}
	const byUuid = new Map<Uuid, T>();
	for (const item of items) {
		byUuid.set(item.uuid, item);
	}
	const next: T[] = [];
	for (const uuid of requestedOrder) {
		const item = byUuid.get(uuid);
		if (item === undefined) {
			return {
				error: `Tried to reorder ${entityLabel}s. Found unknown uuid ${uuid} in the requested order — that uuid is not present on the module. Look at getModule's projection for the current uuids.`,
			};
		}
		next.push(item);
	}
	return { ok: true, items: next };
}
