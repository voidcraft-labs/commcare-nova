/**
 * A short detail's `sort_elements` read back into the order rules of its
 * columns: the inverse of `lib/domain/caseListOrder.ts::caseListOrderPlan`,
 * rule by rule. An element no column joins becomes a hidden column, last;
 * in a tile list one that names a column only the detail shows puts that
 * column back on the list, hidden. The rules are accepted when the plan of
 * the read columns writes the stored elements (`caseList/index.ts`).
 */
import type { BlueprintDoc, Column, Uuid } from "@/lib/domain";
import {
	type CaseListSortKey,
	caseListOrderPlan,
	choicePrefixLength,
} from "@/lib/domain/caseListOrder";
import type { CasePropertyDataType } from "@/lib/domain/casePropertyTypes";
import { casePropertyIn, caseTypeIn } from "@/lib/domain/caseTypes";
import { columnPropertyCaseType } from "@/lib/domain/columnRelation";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { makeTranslationUnitId } from "@/lib/domain/localization";
import {
	type CalculatedSort,
	columnFieldText,
	columnSort,
	defaultSortBlanks,
	MAX_SEPARATE_SORT_GROUP,
	type SortComparison,
	type SortDirection,
	savedFieldSortId,
	sortBlanks,
} from "@/lib/domain/modules";
import { NO_ENTRIES, recordFromEntries } from "@/lib/domain/records";
import {
	canonicalSearchAnswerColumn,
	readsOnlySearchAnswers,
} from "@/lib/domain/searchResultDetail";
import { isStandardCaseListProperty } from "@/lib/domain/standardCaseProperties";
import type { LookupWireNaming } from "../../lookup/naming";
import {
	caseTextKeyVariants,
	caseTextWireKey,
} from "../../suite/case-list/calculationText";
import {
	caseListOrderOptions,
	hqExpressionField,
	isDatePropertySort,
	moduleCaseListOrderPlan,
} from "../../suite/case-list/orderPlanOptions";
import { chargeWork, rethrowWorkStop } from "../../workMeter";
import { type FormSyntax, visitSyntax } from "../../xpath/formSyntax";
import { withCandidate } from "../candidate";
import {
	type Claim,
	defineClaims,
	derived,
	drop,
	refuse,
	take,
} from "../claims";
import type { DraftModule, ReadContext } from "../context";
import { EXPRESSION_CLAIMS } from "../expressions/findings";
import { pythonBlank } from "../heldText";
import { externalKey } from "../identity";
import { isJsonObject, type JsonCursor, objectMembers } from "../jsonCursor";
import { pendingPlaceholder } from "../pendingExpressions";
import type { ReadProjectionInputs } from "../projectionInputs";
import { recordSyntaxKey, sameXPathText } from "../syntaxCompare";
import { sharedFormSyntax } from "../syntaxRead";
import { bindCalculationText } from "./calculationText";
import { joinedColumnTexts } from "./columnJoin";
import {
	appCodes,
	type ColumnOptions,
	classifyField,
	heldTextsIn,
	noteRespelled,
	readRelationField,
	refuseUnheldKey,
	renamedField,
	sameShownTexts,
	shownTexts,
	sourceCode,
	sourceText,
	translatedTexts,
} from "./columns";
import {
	type CaseListReading,
	caseListReadings,
	displayNames,
	type JoinedColumn,
	type JoinedDetails,
	sameState,
} from "./details";

const A = "menus-and-case-lists/";

export const ORDER_CLAIMS = defineClaims("caseList.order", {
	elements: take(
		`${A}sort-order-across-elements`,
		"schema:Detail.sort_elements",
	),
	none: derived(`${A}no-sort-elements`, "schema:Detail.sort_elements"),
	fieldDisplayed: take(
		`${A}field-naming-a-displayed-column`,
		"schema:SortElement.field",
	),
	fieldHidden: take(
		`${A}field-naming-a-property-not-displayed-hq-appends-a-hidden-column`,
		"schema:SortElement.field",
	),
	/** A field naming a displayed `translatable-enum` column. */
	fieldTranslatableEnum: take(
		`${A}sort-on-a-translatable-enum-column-nova-s-label-projection-of-a`,
		"schema:SortElement.field",
	),
	fieldCalculated: take(
		`${A}field-cc-calculated-n`,
		"schema:SortElement.field",
	),
	fieldCalculatedMissing: refuse(
		`${A}field-cc-calculated-n-naming-a-missing-or-non-calculated-column`,
		"schema:SortElement.field",
	),
	fieldInvalid: refuse(
		`${A}field-failing-details-utils-js-isvalidpropertyname-non`,
		"schema:SortElement.field",
	),
	earlier: drop(
		`${A}sort-elements-sharing-a-join-text`,
		"schema:SortElement.field",
	),
	earlierType: drop(
		`${A}sort-elements-sharing-a-join-text`,
		"schema:SortElement.type",
	),
	earlierDirection: drop(
		`${A}sort-elements-sharing-a-join-text`,
		"schema:SortElement.direction",
	),
	earlierBlanks: drop(
		`${A}sort-elements-sharing-a-join-text`,
		"schema:SortElement.blanks",
	),
	earlierDisplay: drop(
		`${A}sort-elements-sharing-a-join-text`,
		"schema:SortElement.display",
	),
	earlierCalculation: drop(
		`${A}sort-elements-sharing-a-join-text`,
		"schema:SortElement.sort_calculation",
	),
	direction: take(`${A}direction`, "schema:SortElement.direction"),
	blanks: take(`${A}blanks-first-last`, "schema:SortElement.blanks"),
	blanksEmpty: derived(`${A}blanks`, "schema:SortElement.blanks"),
	typeDerived: derived(
		`${A}type-plain-date-int-double-equal-to-the-type-nova-derives`,
		"schema:SortElement.type",
	),
	typeString: derived(
		`${A}type-string-not-a-menu-value`,
		"schema:SortElement.type",
	),
	typeDistance: take(`${A}type-distance`, "schema:SortElement.type"),
	typeIndex: refuse(
		`${A}type-index-cache-and-index-order-2`,
		"schema:SortElement.type",
	),
	typeNumeric: take(
		`${A}type-int-or-double-differing-from-the-derived-type-on-a-column`,
		"schema:SortElement.type",
	),
	typeText: take(
		`${A}type-plain-date-or-string-or-none-where-nova-derives-int-or-double`,
		"schema:SortElement.type",
	),
	display: derived(`${A}display`, "schema:SortElement.display"),
	displayJoined: drop(
		`${A}display-lang-on-a-sort-joined-to-a-displayed-column`,
		"schema:SortElement.display",
	),
	displaySortOnly: take(
		`${A}display-lang-sort-by-label-on-a-sort-only-element`,
		"schema:SortElement.display",
	),
	displayInvisible: take(
		`${A}display-lang-on-a-sort-joined-to-an-invisible-column`,
		"schema:SortElement.display",
	),
	calculationEqual: derived(
		`${A}sort-calculation-equal-to-the-referenced-calculated-column`,
		"schema:SortElement.sort_calculation",
	),
	calculationBesideOwnSort: derived(
		`${A}field-and-a-differing-sort-calculation-on-a-column-whose-format`,
		"schema:SortElement.sort_calculation",
	),
	calculationAuthored: take(
		`${A}sort-calculation-authored-calculation-row-field`,
		"schema:SortElement.sort_calculation",
	),
	calculationRowField: take(
		`${A}sort-calculation-authored-calculation-row-field`,
		"schema:SortElement.field",
	),
	translatedDistance: refuse(
		`${A}distance-on-a-translated-calculated-field`,
		"schema:SortElement.type",
	),
	calculationDistanceWithoutProperty: refuse(
		`${A}distance-sort-without-a-location-field`,
		"schema:SortElement.type",
	),
	calculationOther: refuse(
		`${A}field-and-a-differing-sort-calculation-on-any-other-column`,
		"schema:SortElement.sort_calculation",
	),
});

const O = ORDER_CLAIMS;

/** Whether every value of a sort element's stored display is a text, as HQ's build reads each
 *  (`SortElement.has_display_values` strips every one); an absent display is HQ's default. */
function displayHoldsText(display: unknown): boolean {
	return (
		!isJsonObject(display) ||
		Object.values(display).every((text) => typeof text === "string")
	);
}

/** HQ's name for a calculated short column's join text (`util.py::get_sort_and_sort_only_columns`). */
export const CALCULATED_FIELD = /^_cc_calculated_(\d+)$/;

/** What the comparison of the order takes from its reading. */
export interface SortReading {
	readonly ok: boolean;
	/** Each kept element's index in the stored list, in the order HQ keeps them. */
	readonly kept: readonly number[];
	readonly namedTileOccurrences?: readonly number[];
	/** Joined columns whose physical short fields carry sorts on a named
	 * tile. The column the author selected may be a later occurrence. */
	readonly namedTileSorts?: ReadonlySet<number>;
	readonly sources: readonly JsonCursor[];
	readonly calculations: readonly CalculatedSort[];
	/** Each kept element's stored `type` where it is `int` or `double`, by element index, on a
	 *  column whose format has no sort of its own. */
	readonly numeric: ReadonlyMap<number, string>;
	/** The index of each kept element whose stored `type` compares as text (every word but `int`,
	 *  `double`, `distance` and `index`, or none) on a column whose format has no sort of its own. */
	readonly textual: ReadonlySet<number>;
	/** The index of each kept element whose stored `type` is `date`. */
	readonly dates: ReadonlySet<number>;
	/** The stored `type` of each kept `int` or `double` element, by the index in the join of the
	 *  column it lands on. */
	readonly numericColumns: ReadonlyMap<number, "int" | "double">;
	/** Whether the source held no element and an `invisible` first column took HQ's default. */
	readonly defaulted: boolean;
}

/** The text a short column joins a sort element by: its stored `field`, or `_cc_calculated_<n>`
 *  for an expression column (`util.py::get_sort_and_sort_only_columns`). */
function joinText(column: JsonCursor | undefined): string | undefined {
	const field = column?.peek("field");
	return typeof field === "string" ? field : undefined;
}

/**
 * HQ runs an explicit sort calculation directly. A sort through the
 * column first binds its value to $calculated_property. Core turns a
 * whitespace-only variable into the empty string, changing blank order.
 * For a choice of values, check every possible output, never the test.
 */
function preservesSelectedSortText(text: string): boolean {
	const parsed = sharedFormSyntax(text);
	if (!parsed.ok || !parsed.node) return false;
	let choice = false;
	let visited = 0;
	visitSyntax(parsed.node, (node) => {
		visited++;
		if (
			node.kind === "call" &&
			(node.name === "if" || node.name === "cond" || node.name === "coalesce")
		)
			choice = true;
	});
	chargeWork("visit", visited);
	if (!choice) return true;
	const pending: FormSyntax[] = [parsed.node];
	while (pending.length) {
		const node = pending.pop();
		if (!node) break;
		chargeWork("visit", 1);
		if (node.kind === "group") {
			pending.push(node.value);
			continue;
		}
		if (node.kind === "call") {
			if (node.name === "if" || node.name === "cond") {
				node.args.forEach((arg, index) => {
					if (index % 2 === 1 || index === node.args.length - 1)
						pending.push(arg);
				});
				continue;
			}
			if (
				node.name === "coalesce" ||
				node.name === "concat" ||
				node.name === "string"
			) {
				for (const arg of node.args) pending.push(arg);
				continue;
			}
			if (
				["true", "false", "not", "count", "number", "string-length"].includes(
					node.name,
				)
			)
				continue;
		}
		if (node.kind === "string") {
			if (node.value) {
				let i = 0;
				while (node.value.charCodeAt(i) <= 32) i++;
				if (i === node.value.length) return false;
			}
		} else if (
			node.kind !== "number" &&
			node.kind !== "negative" &&
			node.kind !== "binary"
		)
			return false;
	}
	return true;
}

/**
 * The key an expression column orders by under a rule, as `caseListOrder.ts::caseListOrderPlan`
 * keys it (`ruledKeyOf`), spelled so that two columns with one join text have one class exactly
 * where `caseListSortKeysMatch` matches their keys: a calculated column by its value, a shown
 * link by its text, a shown interval by the text it shows, a shown ID mapping or image map by
 * its property and its entries' values in order (an image map shows its images under the media
 * manifest the ownership rule's plan assumes, `sortPropertyOwnership.ts`), a shown plain column
 * Nova prints as its choices' labels by the labels, and every other column by the property's raw
 * value. The join text is one already, so a calculated or link class needs nothing more.
 */
function orderKeyClass(column: JoinedColumn | undefined): string | undefined {
	if (column === undefined) return undefined;
	const body = column.proposal.column;
	const shown = column.visibleInList !== false;
	if (body.kind === "calculated") return "calculated";
	// A property read through a relation is its walk and its property, as HQ stores the field.
	const field = columnFieldText(body);
	if (!shown) return `property ${field}`;
	switch (body.kind) {
		case "link":
			return "link-text";
		case "overdue-marker":
			return `overdue-marker ${field} ${body.afterDays}`;
		case "interval":
			return `interval-text ${JSON.stringify(body.text)}`;
		case "id-mapping":
		case "image-map":
			return `mapping-position ${JSON.stringify([
				field,
				body.mapping.map((entry) => entry.value),
			])}`;
		case "plain":
			return column.proposal.choices !== undefined
				? `option-label ${field}`
				: `property ${field}`;
		default:
			return `property ${field}`;
	}
}

/** Whether a rule on one of two columns with one join text orders by the other's key, so the
 *  ownership rule admits it on the column it is not landing on. */
function sameOrderKey(own: number, landing: number, joined: JoinedDetails) {
	if (own === landing) return true;
	const a = orderKeyClass(joined.columns[own]);
	return a !== undefined && a === orderKeyClass(joined.columns[landing]);
}

/** The formats whose column sorts by its own expression and type, whatever the sort element's
 *  `type` and `sort_calculation` (`detail_screen.py`: `SORT_XPATH_FUNCTION` on `Date`, `TimeAgo`
 *  and `Distance`, `sort_xpath_function` on `Enum` and its subclasses). */
const OWN_SORT_FORMATS: ReadonlySet<string> = new Set([
	"date",
	"time-ago",
	"distance",
	"enum",
	"conditional-enum",
	"enum-image",
	"translatable-enum",
	"clickable-icon",
]);

/** The claim that refuses a sort element's `field` where it is no property Nova reads, by the
 *  row of the column field HQ's build reads it as (`columns.ts::classifyField`), or none. */
function fieldClass(
	text: string,
	relation: Pick<ColumnOptions, "offersSearch" | "relationVia">,
): Claim<"refuse"> | undefined {
	// A field of indices and a property reads the property of the case the indices reach.
	const related = readRelationField(text, relation);
	if (related?.kind === "property") return undefined;
	const classified = related ?? classifyField(text);
	if (classified.kind === "property") return undefined;
	// The editor's own check refuses the field on a sort row as on a column.
	return classified.claim.entry === O.fieldInvalid.entry
		? O.fieldInvalid
		: classified.claim;
}

/** The sort element `type`s the Case List page offers that HQ's build writes as a text
 *  comparison (`FormattedDetailColumn.sort_node` maps `plain` and `date` to `string`), and HQ's
 *  default, none. */
function menuTextType(type: unknown): boolean {
	return (
		type === undefined ||
		type === null ||
		type === "" ||
		type === "plain" ||
		type === "date"
	);
}

/**
 * Reads `sort_elements` into each joined column's `sort`, adding a hidden column for an element
 * no column joins, and records the same-state rewrites it applies.
 */
export function readSortElements(
	ctx: ReadContext,
	module: DraftModule,
	short: JsonCursor,
	joined: JoinedDetails,
	shortColumns: readonly JsonCursor[],
	relation: Pick<ColumnOptions, "offersSearch" | "relationVia">,
): SortReading {
	const template = short.peek("case_tile_template");
	const tileList = template === "custom" || template === "icon_text_grid";
	const stored = short.peek("sort_elements");
	const elements = Array.isArray(stored) ? stored : [];
	const numeric = new Map<number, string>();
	const numericColumns = new Map<number, "int" | "double">();
	const textual = new Set<number>();
	const dates = new Set<number>();
	const calculations: CalculatedSort[] = [];
	const codes = appCodes(ctx);
	const namedTileSorts =
		template === "icon_text_grid" ? new Set<number>() : undefined;
	if (namedTileSorts) {
		for (const [index, column] of joined.columns.entries()) {
			if (column.short === undefined) continue;
			const format = shortColumns[column.short]?.peek("format");
			// HQ's default is column zero. A format can also supply its
			// own sort node independently of the authored rules.
			if (
				(!elements.length && column.short === 0) ||
				(typeof format === "string" && OWN_SORT_FORMATS.has(format))
			)
				namedTileSorts.add(index);
		}
	}
	if (elements.length === 0) {
		short.derived("sort_elements", O.none);
		const first = joined.columns.find((column) => column.short === 0);
		// A Search Only first column joins its detail partner and takes its proposal; it stands
		// on the list hidden.
		if (
			first !== undefined &&
			first.visibleInList === false &&
			first.notOnList !== true
		) {
			first.sort = columnSort("asc", 0);
			sameState(
				ctx,
				O.none.entry,
				`${short.pointer}/sort_elements`,
				"list-settings-respelled",
			);
			return {
				ok: true,
				kept: [],
				sources: [],
				calculations,
				numeric,
				textual,
				dates,
				numericColumns,
				namedTileSorts,
				defaulted: true,
			};
		}
		return {
			ok: true,
			kept: [],
			sources: [],
			calculations,
			numeric,
			textual,
			dates,
			numericColumns,
			namedTileSorts,
			defaulted: false,
		};
	}
	const cursors = short.list("sort_elements", "SortElement", O.elements);
	// HQ resolves a positional element to the named field's exact stored
	// text, then pops it at the first field with that text. Keep that
	// lookup separate from the rule's author for every sort in this list.
	const byPosition = new Map<number, number>();
	const firstByField = new Map<string, number>();
	for (const index of joined.listOrder) {
		const position = joined.columns[index]?.short;
		if (position === undefined) continue;
		byPosition.set(position, index);
		const field = joinText(shortColumns[position]);
		if (field !== undefined && !firstByField.has(field))
			firstByField.set(field, index);
	}
	// HQ has separate last-value maps for named fields and calculation text.
	// Malformed empty rows have no join key and receive their own finding.
	const joinKey = (cursor: JsonCursor) => {
		const field = cursor.peek("field");
		if (typeof field !== "string") return undefined;
		if (field) return JSON.stringify(["field", field]);
		const value = cursor.peek("sort_calculation");
		return typeof value === "string" && value.trim()
			? JSON.stringify(["calculation", value])
			: undefined;
	};
	const firstOf = new Map<string, number>();
	const lastOf = new Map<string, number>();
	cursors.forEach((cursor, index) => {
		const key = joinKey(cursor);
		if (key !== undefined) {
			lastOf.set(key, index);
			if (!firstOf.has(key)) firstOf.set(key, index);
		}
	});
	let ok = true;
	const kept: number[] = [];
	// Assign equal expressions their ordinal in first-insertion order too.
	const calculationCounts = new Map<string, number>();
	const expressionKeys = new Map<string, { key: string; ordinal: number }>();
	for (const cursor of cursors) {
		const formula = cursor.peek("sort_calculation");
		if (
			cursor.peek("field") !== "" ||
			typeof formula !== "string" ||
			!formula.trim() ||
			expressionKeys.has(formula)
		)
			continue;
		const key = recordSyntaxKey(formula);
		const ordinal = calculationCounts.get(key) ?? 0;
		expressionKeys.set(formula, { key, ordinal });
		calculationCounts.set(key, ordinal + 1);
	}
	const firstCalculationPosition = new Map<Uuid, number>();
	const firstHiddenPropertyPosition = new Map<number, number>();
	const firstCarrierPosition = new Map<number, number>();
	const positionalColumns = new Set(
		cursors.flatMap((cursor) => {
			const field = cursor.peek("field");
			const match =
				typeof field === "string" ? CALCULATED_FIELD.exec(field) : null;
			return match !== null ? [Number(match[1])] : [];
		}),
	);
	const fieldSorts = new Map<
		number,
		NonNullable<NonNullable<JoinedColumn["sort"]>["savedFieldSort"]>
	>();

	cursors.forEach((cursor, index) => {
		const field = cursor.peek("field");
		const text = typeof field === "string" ? field : "";
		const key = joinKey(cursor);
		if (key !== undefined && lastOf.get(key) !== index) {
			cursor.drop("field", O.earlier);
			cursor.drop("type", O.earlierType);
			cursor.drop("direction", O.earlierDirection);
			cursor.drop("blanks", O.earlierBlanks);
			cursor.drop("display", O.earlierDisplay);
			cursor.drop("sort_calculation", O.earlierCalculation);
			// The settled projection identifies earlier rows needed to keep a worker choice in position.
			return;
		}
		const priority = kept.length;
		kept.push(index);
		const direction: SortDirection =
			cursor.peek("direction") === "descending" ? "desc" : "asc";
		cursor.take("direction", O.direction, String).value;
		const blanksValue = cursor.peek("blanks");
		let blanks: "first" | "last" | undefined;
		if (blanksValue === "first" || blanksValue === "last") {
			blanks = cursor.take("blanks", O.blanks, String).value as
				| "first"
				| "last";
		} else {
			cursor.derived("blanks", O.blanksEmpty);
			if (blanksValue === "")
				sameState(
					ctx,
					O.blanksEmpty.entry,
					`${cursor.pointer}/blanks`,
					"list-settings-respelled",
				);
		}
		const comparison =
			cursor.peek("type") === "distance" ? "distance" : undefined;
		const sort = columnSort(direction, priority, blanks, undefined, comparison);
		// Whether HQ's build lists the element's field in Sort by: some display text is not blank
		// to Python (`SortElement.has_display_values`).
		const storedDisplay = cursor.peek("display");
		const named = displayNames(storedDisplay);

		// The column the element lands on; none where the element's `field` is refused.
		let target: number | undefined;
		let sortOnly = false;
		// The stored format of the short column HQ's build gives the element: the first column
		// with its join text, or the `invisible` column it appends for an element none joins
		// (`util.py::create_temp_sort_column`).
		let landingFormat: unknown = "invisible";
		const storedFormat = (index: number | undefined) => {
			const short =
				index === undefined ? undefined : joined.columns[index]?.short;
			return short === undefined
				? "invisible"
				: (shortColumns[short]?.peek("format") ?? "plain");
		};
		const calculation = cursor.peek("sort_calculation");
		const authoredCalculation =
			typeof calculation === "string" && calculation.trim() !== "";
		const calculated = CALCULATED_FIELD.exec(text);
		let independent: CalculatedSort | undefined;
		if (field === "" && authoredCalculation) {
			cursor.take("field", O.calculationRowField, String).value;
			const identity = expressionKeys.get(calculation);
			if (!identity)
				throw new Error(
					"Missing identity for an independent order calculation.",
				);
			const uuid = ctx.accounting.identity(
				ctx.identities.claim(
					externalKey.caseListSort(
						module.uniqueId,
						identity.key,
						identity.ordinal,
					),
					cursor.pointer,
				),
				cursor.place,
				"schema:SortElement.sort_calculation",
			);
			if (uuid === undefined) {
				ok = false;
			} else {
				const type = cursor.peek("type");
				independent = {
					uuid,
					expression: pendingPlaceholder("value"),
					direction,
					priority,
					...(sort.blanks !== undefined && { blanks: sort.blanks }),
					comparator:
						type === "int" ? "integer" : type === "double" ? "decimal" : "text",
				};
				calculations.push(independent);
				firstCalculationPosition.set(
					uuid,
					key === undefined ? index : (firstOf.get(key) ?? index),
				);
				ctx.pending.register(
					{
						ref: {
							entity: "module",
							uuid: module.uuid,
							slot: "case_list_sort_expression",
							member: { sortUuid: uuid },
						},
						text: calculation,
						mode: { target: "hq-json", interpolation: "none" },
						place: cursor.place,
						key: "schema:SortElement.sort_calculation",
					},
					{ json: cursor, key: "sort_calculation" },
				);
			}
		} else if (calculated !== null) {
			// HQ joins `_cc_calculated_<n>` to stored short column `n` where that column is an
			// expression column, whatever its format, and raises for any other `n`; it sorts the
			// first column whose `field` is that column's (`util.py::get_sort_and_sort_only_columns`).
			// Nova prints the position of the column a rule is authored on (`caseListOrder.ts`,
			// rule 4), so the rule is read on column `n` itself wherever its key there is the key
			// of the column it lands on, which is where `sortPropertyOwnership.ts` admits it there
			// (`sameOrderKey` compares the keys as that rule does). Where they differ, which no
			// document Nova admits holds, it is read on the column it lands on, whose own position
			// the first publish writes (`caseList/index.ts`).
			const named = Number(calculated[1]);
			const stored = shortColumns[named];
			const expression =
				stored?.peek("useXpathExpression") === true
					? joinText(stored)
					: undefined;
			const own = byPosition.get(named);
			const landing =
				expression === undefined ? undefined : firstByField.get(expression);
			if (own === undefined || landing === undefined) {
				cursor.refuse("field", O.fieldCalculatedMissing);
				ok = false;
			} else {
				target =
					template === "icon_text_grid" || sameOrderKey(own, landing, joined)
						? own
						: landing;
				namedTileSorts?.add(landing);
				landingFormat = storedFormat(landing);
				// A rule on a `translatable-enum` column (Nova's label projection of a select
				// property, or its interval) sorts by the label the column shows, as Nova's own
				// print of such a rule does.
				cursor.take(
					"field",
					landingFormat === "translatable-enum"
						? O.fieldTranslatableEnum
						: O.fieldCalculated,
					String,
				).value;
			}
		} else if (fieldClass(text, relation) !== undefined) {
			// HQ's build reads the field as it reads a column's (the column it joins, or the one
			// it appends), so a field that is no property Nova reads is refused by the column
			// field's own row: a relation path, a worker's property, the owner's name, a prefix.
			cursor.refuse(
				"field",
				fieldClass(text, relation) ?? O.fieldInvalid,
				text === "" ? undefined : { name: text },
			);
			ok = false;
		} else {
			const shortIndex = firstByField.get(text);
			// A rule on a shown link over any property but `case_id` is an element over that
			// property (`caseListOrder.ts`, rule 4, exception i): HQ's build appends the field it
			// sorts by, and the link keeps the rule.
			const linked =
				shortIndex !== undefined
					? undefined
					: joined.listOrder.find((index) => {
							const column = joined.columns[index];
							const body = column?.proposal.column;
							const property = renamedField(text);
							return (
								column?.short !== undefined &&
								column.visibleInList !== false &&
								body?.kind === "link" &&
								(!tileList || column.sortPropertyWord === undefined) &&
								columnFieldText(body) === property &&
								body.field !== "case_id"
							);
						});
			if (linked !== undefined)
				firstCarrierPosition.set(
					linked,
					key === undefined ? index : (firstOf.get(key) ?? index),
				);
			if (shortIndex !== undefined || linked !== undefined) {
				target = shortIndex ?? linked;
				if (shortIndex !== undefined) {
					namedTileSorts?.add(shortIndex);
					landingFormat = storedFormat(shortIndex);
				}
				cursor.take(
					"field",
					shortIndex !== undefined &&
						storedFormat(shortIndex) === "translatable-enum"
						? O.fieldTranslatableEnum
						: O.fieldDisplayed,
					String,
				).value;
			} else {
				sortOnly = true;
				cursor.take("field", O.fieldHidden, String).value;
				// HQ's build reads five words as other properties (`detail_screen.py::CASE_PROPERTY_MAP`),
				// which Nova names by its own names.
				const related = readRelationField(text, relation);
				const read =
					related?.kind === "property"
						? {
								field: related.name,
								...(related.via && { via: related.via }),
								...(related.readFrom && { readFrom: related.readFrom }),
								...(related.showOwner && { showOwner: related.showOwner }),
							}
						: { field: renamedField(text) };
				const property = renamedField(text);
				sameState(
					ctx,
					O.fieldHidden.entry,
					`${cursor.pointer}/field`,
					"sort-rule-kept-as-hidden-column",
				);
				// A sort-only element HQ's build lists in Sort by shows its field there under its display
				// and nowhere else, which Nova writes from the rule's name, so its rule is read on the
				// column only Details shows over that property where there is one, as a tile list's is.
				const detailOnly =
					tileList || named
						? joined.columns.findIndex(
								(column) =>
									column.notOnList === true &&
									column.proposal.column.kind !== "calculated" &&
									columnFieldText(column.proposal.column) === property,
							)
						: -1;
				if (detailOnly !== -1) {
					target = detailOnly;
					const column = joined.columns[detailOnly];
					if (column !== undefined) {
						delete column.notOnList;
						if (!tileList) {
							// Now a field of the list, it stands among the list's fields, ahead of the
							// columns only Details shows, as the reader returns a list
							// (`details.ts::columnsOffAScreenLast`).
							column.sortField = true;
							joined.listOrder.splice(joined.listOrder.indexOf(detailOnly), 1);
							const offList = joined.listOrder.findIndex(
								(index) => joined.columns[index]?.notOnList === true,
							);
							joined.listOrder.splice(
								offList < 0 ? joined.listOrder.length : offList,
								0,
								detailOnly,
							);
						}
					}
				} else {
					target = joined.columns.length;
					joined.columns.push({
						proposal: {
							column: { kind: "plain", ...read, header: "" },
							header: NO_ENTRIES,
							texts: NO_ENTRIES,
							invisible: false,
							json: cursor,
						},
						// A column hidden from both screens whose rule names it in Sort by holds that name
						// as its header too (`sortNamedHiddenColumnHeader`), set where the name is read.
						visibleInList: false,
						visibleInDetail: false,
						carrier: true,
					});
					// Among the list's fields, ahead of the columns only Details shows, as the
					// reader returns a list (`details.ts::columnsOffAScreenLast`).
					const offList = joined.listOrder.findIndex(
						(index) => joined.columns[index]?.notOnList === true,
					);
					joined.listOrder.splice(
						offList < 0 ? joined.listOrder.length : offList,
						0,
						target,
					);
					joined.detailOrder.push(target);
				}
			}
		}
		if (sortOnly && target !== undefined) {
			const positions = tileList
				? firstCarrierPosition
				: firstHiddenPropertyPosition;
			positions.set(
				target,
				key === undefined ? index : (firstOf.get(key) ?? index),
			);
		}
		// Every other key of the element is claimed whether or not it lands on a column.
		const column = target === undefined ? undefined : joined.columns[target];
		if (
			tileList &&
			column &&
			(sortOnly || column.proposal.column.kind === "link") &&
			calculated === null
		)
			column.sortPropertyWord = text;
		const shadowedField =
			calculated === null &&
			field !== "" &&
			column?.short !== undefined &&
			positionalColumns.has(column.short) &&
			shortColumns[column.short]?.peek("useXpathExpression") === true &&
			joinText(shortColumns[column.short]) === text;
		if (column !== undefined && !shadowedField) column.sort = sort;
		// A hidden column's rule that HQ's build lists in Sort by keeps the name it shows there: the
		// display of a sort-only element, whose appended column HQ makes with that header
		// (`util.py::create_temp_sort_column`), and the header of an `invisible` column the element
		// lands on, which HQ's build writes under the column's own locale id
		// (`detail_screen.py::Invisible.header`).
		const nameIn = (shown: Readonly<Record<string, string>>) => {
			if (column === undefined && independent === undefined) return;
			const own = sourceText(ctx, shown);
			const text =
				pythonBlank(own) && independent !== undefined
					? (appCodes(ctx)
							.map((code) => shown[code] ?? "")
							.find((name) => !pythonBlank(name)) ?? "")
					: own;
			if (pythonBlank(text)) return false;
			// A name is never blank in a language: HQ's build fills a blank one from another
			// language's (`clean_trans`), and the name's translation takes the source's there.
			const texts = recordFromEntries(
				Object.entries(shown).map(([code, one]) => [
					code,
					pythonBlank(one) ? text : one,
				]),
			);
			if (independent !== undefined) {
				independent.label = text;
				const saved = isJsonObject(storedDisplay)
					? recordFromEntries(
							Object.entries(storedDisplay).flatMap(([code, value]) =>
								typeof value === "string" ? [[code, value] as const] : [],
							),
						)
					: NO_ENTRIES;
				if (
					Object.keys(saved).length !== codes.length ||
					codes.some(
						(code) => !Object.hasOwn(saved, code) || pythonBlank(saved[code]),
					)
				)
					independent.savedLabelTexts = { source: text, texts: saved };
				ctx.facts.calculatedSortOwners ??= [];
				ctx.facts.calculatedSortOwners.push({
					uuid: independent.uuid,
					menu: module.index,
					row: index,
					pointer: cursor.pointer,
				});
				ctx.translations.set(
					makeTranslationUnitId("case-sort", independent.uuid, "label"),
					"text",
					translatedTexts(
						ctx,
						recordFromEntries(
							Object.entries(saved).flatMap(([code, one]) =>
								pythonBlank(one) ? [] : [[code, texts[code] ?? one]],
							),
						),
					),
				);
				return true;
			}
			if (column === undefined || shadowedField) return;
			column.sort = columnSort(direction, priority, blanks, text, comparison);
			column.sortName = texts;
			if (column.carrier === true && column.visibleInDetail === false) {
				column.proposal = {
					...column.proposal,
					column: { ...column.proposal.column, header: text },
					header: texts,
				};
			}
			return true;
		};

		// The comparator: derived, numeric where the plan derives it, or a date where the property
		// is of the date class (each judged in the settle; `dateSortDeclarations` names the
		// property a date element types where nothing else types it). A column whose format sorts
		// by its own type reads none of it, so the settle judges the type only where it does not.
		const type = cursor.peek("type");
		const ownSort =
			typeof landingFormat === "string" && OWN_SORT_FORMATS.has(landingFormat);
		if (type === "distance" && independent !== undefined) {
			// FormattedDetailColumn replaces the calculation with Distance's
			// template over the temporary column's empty property.
			cursor.refuse("type", O.calculationDistanceWithoutProperty);
			ok = false;
		} else if (
			type === "distance" &&
			landingFormat === "translatable-enum" &&
			target !== undefined &&
			shortColumns[joined.columns[target]?.short ?? -1]?.peek(
				"useXpathExpression",
			) === true
		) {
			cursor.refuse("type", O.translatedDistance);
			ok = false;
		} else if (type === "distance") {
			cursor.take("type", O.typeDistance, String).value;
		} else if (type === "index") {
			cursor.refuse("type", O.typeIndex);
			ok = false;
		} else if (type === "int" || type === "double") {
			cursor.derived("type", O.typeDerived);
			if (!ownSort) {
				numeric.set(index, type);
				if (target !== undefined) numericColumns.set(target, type);
			} else
				sameState(
					ctx,
					O.typeDerived.entry,
					`${cursor.pointer}/type`,
					"list-settings-respelled",
				);
		} else if (menuTextType(type)) {
			cursor.derived("type", O.typeDerived);
			if (type === "date") dates.add(index);
			if (!ownSort) textual.add(index);
		} else if (typeof type === "string") {
			// Any other word, `string` among them, HQ writes through as it is (`sort_node`:
			// `.get(type, type)`), and Core compares every word but `int` and `double` as text
			// (`DetailFieldParser`: `string` and any other word leave the field's `DATATYPE_TEXT`),
			// as it does `plain`, which the first publish writes: the stored word alone is new.
			cursor.derived("type", O.typeString);
			sameState(
				ctx,
				O.typeString.entry,
				`${cursor.pointer}/type`,
				"list-settings-respelled",
			);
			if (!ownSort) textual.add(index);
		}
		if (shadowedField && target !== undefined) {
			fieldSorts.set(
				target,
				columnSort(
					direction,
					priority,
					blanks,
					undefined,
					type === "distance"
						? "distance"
						: type === "int"
							? "integer"
							: type === "double"
								? "decimal"
								: "text",
				),
			);
		}
		// A `type` that is no text at all is no `StringProperty` HQ holds: it is left for the
		// close to name.

		// The label as HQ's build shows it in each language (`create_temp_sort_column` makes it
		// the appended column's header); one the reader cannot know (a number, an object) is
		// left unclaimed, for the close to name at its key.
		// HQ's build writes it only where some stored value is not blank to Python
		// (`SortElement.has_display_values`: `s.strip() != ''`), which it asks of every value, so
		// a value that is no text (a null among them) leaves HQ no build, and is left unclaimed too.
		const display = shownTexts(storedDisplay, codes);
		if (display === undefined || !displayHoldsText(storedDisplay)) ok = false;
		else if (!named) cursor.derived("display", O.display);
		else if (sortOnly || column === undefined) {
			// The appended column's header is the display, an app string held as every app string is.
			const held = heldTextsIn(
				storedDisplay,
				codes,
				sourceCode(ctx),
				"case-list-sort-label",
			);
			if (held === undefined) {
				refuseUnheldKey(
					cursor,
					"display",
					codes,
					sourceCode(ctx),
					"case-list-sort-label",
				);
				ok = false;
			} else {
				cursor.take("display", O.displaySortOnly, () => held.texts).value;
				nameIn(held.texts);
				const saved = independent?.savedLabelTexts?.texts;
				const projected =
					saved === undefined
						? held.texts
						: recordFromEntries(
								Object.entries(saved).map(([code, text]) => [
									code,
									code !== sourceCode(ctx) && !pythonBlank(text)
										? (held.texts[code] ?? text)
										: text,
								]),
							);
				noteRespelled(
					ctx,
					O.displaySortOnly.entry,
					`${cursor.pointer}/display`,
					storedDisplay,
					saved === undefined
						? held
						: {
								texts: projected,
								workersSeeAnother: !sameShownTexts(
									codes,
									storedDisplay,
									projected,
								),
							},
				);
			}
		} else if (column.proposal.invisible || column.visibleInList === false) {
			// The column's own header is the text Sort by shows, which the column's reading holds;
			// the display only switches it on. Where HQ's build lists the column under a header
			// blank in every language, it writes that header as a no-break space
			// (`commcare_translations.py::dumps`), which Android's Sort by lists as an entry that
			// shows blank (`EntitySelectActivity.getSortOptionsList`); Nova holds no name there, so
			// the first publish drops the entry. Where HQ's build lists none under this column's
			// header (`sortName` is unset), nothing a worker sees moves.
			cursor.take("display", O.displayInvisible, () => display).value;
			if (column.sortName === undefined)
				sameState(
					ctx,
					O.displayInvisible.entry,
					`${cursor.pointer}/display`,
					"list-settings-respelled",
				);
			else if (nameIn(column.sortName) !== true)
				sameState(
					ctx,
					O.displayInvisible.entry,
					`${cursor.pointer}/display`,
					"sort-by-entry-with-a-blank-name-dropped",
				);
		} else cursor.drop("display", O.displayJoined);

		if (authoredCalculation) {
			// The ordinary source beside a Search calculation is only
			// its saved alternative. It cannot stand for the whole sort.
			const own =
				column?.proposal.resultFormula === undefined
					? column?.proposal.expression?.text
					: undefined;
			if (
				own !== undefined &&
				sameXPathText(own, calculation) &&
				preservesSelectedSortText(own)
			) {
				cursor.derived("sort_calculation", O.calculationEqual);
				sameState(
					ctx,
					O.calculationEqual.entry,
					`${cursor.pointer}/sort_calculation`,
					"list-settings-respelled",
				);
			} else if (field === "") {
				// The expression stage claims the actual text after binding its case, tables and session.
			} else if (ownSort) {
				// HQ's build reads the stored short column's format, not the joined proposal's: a
				// list column hidden from Results is `invisible`, which sorts by the calculation.
				cursor.derived("sort_calculation", O.calculationBesideOwnSort);
			} else {
				cursor.refuse("sort_calculation", O.calculationOther);
				// The refusal stops the read, but an override on a known
				// column leaves the join intact. Settle both screens so the
				// column and every other Search field get their own claims.
				if (column === undefined) ok = false;
			}
		}
	});
	for (const [columnIndex, alias] of fieldSorts) {
		const sort = joined.columns[columnIndex].sort;
		if (sort !== undefined) sort.savedFieldSort = alias;
	}
	// HQ appends unmatched property fields in first-insertion order. Their
	// final rules still decide the list's priorities and the names of choices.
	const hidden = [...firstHiddenPropertyPosition.entries()]
		.sort((a, b) => a[1] - b[1])
		.map(([column]) => column);
	const carriers = [...firstCarrierPosition.entries()].sort(
		(a, b) => a[1] - b[1],
	);
	const carrierPrefix = choicePrefixLength(
		carriers,
		([index]) => joined.columns[index]?.sort?.priority ?? 0,
	);
	carriers.slice(0, carrierPrefix).forEach(([index], menuPosition) => {
		const sort = joined.columns[index]?.sort;
		if (sort) sort.menuPosition = menuPosition;
	});
	let nextHidden = 0;
	for (const [position, column] of joined.listOrder.entries()) {
		if (firstHiddenPropertyPosition.has(column))
			joined.listOrder[position] = hidden[nextHidden++];
	}

	const namedTileOccurrences =
		template === "icon_text_grid" && cursors.length > 1
			? cursors.map((cursor, index) => {
					const key = joinKey(cursor);
					return key === undefined ? index : (lastOf.get(key) ?? index);
				})
			: undefined;

	return {
		ok,
		kept,
		...(namedTileOccurrences && { namedTileOccurrences }),
		namedTileSorts,
		sources: cursors,
		calculations: calculations.sort(
			(a, b) =>
				(firstCalculationPosition.get(a.uuid) ?? 0) -
				(firstCalculationPosition.get(b.uuid) ?? 0),
		),
		numeric,
		textual,
		dates,
		numericColumns,
		defaulted: false,
	};
}

export interface CalculationSortPlan {
	readonly groups: ReadonlyMap<Uuid, number>;
	readonly verify: (ctx: ReadContext, candidate: BlueprintDoc) => void;
}

/** Keep the source field of an explicit sort distinct when several spellings
 * become one calculation. Equal source fields must still sort together.
 * A later read sees the grouping, rediscovers the same distinction and
 * prints the same grouping again. No source expression is stored. */
export function planCalculationSorts(
	doc: BlueprintDoc,
	reading: CaseListReading,
	inputs: ReadProjectionInputs,
): CalculationSortPlan | undefined {
	const mod = menuWithInheritedCaseSettings(doc, reading.module.uuid);
	if (!mod?.caseListConfig || reading.sort.defaulted) return;
	const calculations = new Map(
		mod.caseListConfig.columns.flatMap((column) =>
			column.sort && column.kind === "calculated"
				? [
						[
							column.uuid,
							{ expression: column.expression, priority: column.sort.priority },
						] as const,
					]
				: [],
		),
	);
	if (!calculations.size) return;
	const source = objectMembers(reading.short.peek("columns"));
	if (!source) return;
	const kept = source.filter((_, index) => !reading.dropped.short.has(index));
	if (kept.length < 2) return;
	const plan = moduleCaseListOrderPlan(
		mod,
		doc,
		inputs.assets !== undefined,
		inputs.lookupNaming,
		inputs.identity.columnFieldWord,
	);
	const sorted = new Set<unknown>();
	for (const { element } of plan.authored)
		if (element.kind === "positional")
			sorted.add(kept[element.position]?.field);
	const firstPrinted = new Map<string, unknown>();
	const groups = new Map<string, Map<unknown, number>>();
	const separate = new Map<Uuid, number>();
	chargeWork(
		"visit",
		source.length + plan.authored.length + plan.fields.length,
	);
	for (const { column, joinText, position } of plan.fields) {
		const original = kept[position]?.field;
		if (!firstPrinted.has(joinText)) firstPrinted.set(joinText, original);
		else if (
			column.kind === "calculated" &&
			sorted.has(original) &&
			original !== firstPrinted.get(joinText)
		) {
			let aliases = groups.get(joinText);
			if (!aliases) {
				aliases = new Map();
				groups.set(joinText, aliases);
			}
			const rank = aliases.get(original) ?? aliases.size + 1;
			// Over budget, leave the ordinary projection in place. The
			// check below still refuses every changed landing or lost key.
			if (rank > MAX_SEPARATE_SORT_GROUP) continue;
			aliases.set(original, rank);
			separate.set(column.uuid, rank);
		}
	}
	return {
		groups: separate,
		verify(ctx, candidate) {
			// The grouping pass changes only its own menu's join texts.
			const grouped = separate.size
				? menuWithInheritedCaseSettings(candidate, mod.uuid)
				: undefined;
			const finalPlan = !grouped
				? plan
				: moduleCaseListOrderPlan(
						grouped,
						candidate,
						inputs.assets !== undefined,
						inputs.lookupNaming,
						inputs.identity.columnFieldWord,
					);
			// Verify every physical landing again, including rules another
			// positional key would otherwise replace.
			const first = new Map<unknown, number>();
			for (const [position, column] of kept.entries())
				if (!first.has(column.field)) first.set(column.field, position);
			// In HQ's positional pass the last distinct key for a text wins, in
			// first-insertion order. A named tile can retain the other rows too.
			const winner = new Map<unknown, string>();
			for (const key of new Set(
				reading.sort.sources.map((row) => row.peek("field")),
			)) {
				if (typeof key !== "string") continue;
				const match = CALCULATED_FIELD.exec(key);
				if (!match) continue;
				const index = Number(match[1]);
				winner.set(source[index]?.field, key);
			}
			for (const { column, element, landsOn } of finalPlan.authored) {
				if (element.kind !== "positional") continue;
				const calculation = calculations.get(column);
				if (!calculation) continue;
				// readSortElements can rebind the rule to the first matching
				// column. Its new position need not be the one HQ named.
				const saved = reading.sort.kept[calculation.priority];
				const key = reading.sort.sources[saved]?.peek("field");
				if (typeof key !== "string") continue;
				const match = CALCULATED_FIELD.exec(key);
				if (!match) continue;
				const named = Number(match[1]);
				const text = source[named]?.field;
				const before = winner.get(text) === key ? first.get(text) : undefined;
				if (before === landsOn) continue;
				ctx.accounting.findingAt(
					EXPRESSION_CLAIMS[
						"usexpathexpression-field-xpath-outside-valueexpression"
					],
					reading.short.place,
					`${reading.short.pointer}/columns/${named}/field`,
					{
						reason: readsOnlySearchAnswers(calculation.expression)
							? "search-answer-sort-placement"
							: "calculated-sort-placement",
					},
				);
			}
		},
	};
}

/** Keep a native comparison which the final writer types do not imply.
 * Both a hidden carrier and a displayed field can receive a rule. The
 * order plan identifies its landing, while priority identifies its author.
 * Format-owned comparisons were already settled when reading the column. */
export function retainSortComparisons(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	reading: SortReading,
	mediaOn: boolean,
	lookupNaming?: LookupWireNaming,
): Parameters<typeof withCandidate>[1] | undefined {
	if (
		!reading.calculations.length &&
		!reading.namedTileOccurrences &&
		!reading.defaulted &&
		reading.numeric.size === 0 &&
		reading.textual.size === 0
	)
		return;
	const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
	const config = doc.modules[moduleUuid]?.caseListConfig;
	if (!mod || !config) return;
	const properties =
		mod.caseType === undefined
			? []
			: (caseTypeIn(effectiveCaseTypes(doc), mod.caseType)?.properties ?? []);
	const options = caseListOrderOptions(mod, doc, mediaOn, lookupNaming);
	const plan = caseListOrderPlan(config, properties, {
		...options,
		// A sorted Search answer will move to the ordinary calculation.
		// Type that formula here. The slot itself must wait until we know
		// whether the saved rule is implicit and will be removed.
		calculatedType: (column) =>
			options.calculatedType(
				canonicalSearchAnswerColumn(mod, column) ?? column,
			),
	});
	const comparisonByColumn = new Map(
		plan.authored.map(({ column, comparison }) => [column, comparison]),
	);
	const overrides = new Map<number, SortComparison>();
	for (const column of config.columns) {
		const rule = column.sort;
		if (!rule) continue;
		const index = reading.kept[rule.priority];
		const numeric =
			index === undefined ? undefined : reading.numeric.get(index);
		const comparison =
			numeric === "int"
				? "integer"
				: numeric === "double"
					? "decimal"
					: reading.defaulted ||
							(index !== undefined && reading.textual.has(index))
						? "text"
						: undefined;
		const derived = comparisonByColumn.get(column.uuid);
		if (
			comparison === undefined ||
			derived === undefined ||
			comparison === derived
		)
			continue;
		overrides.set(rule.priority, comparison);
		if (index !== undefined) {
			const source = reading.sources[index];
			const claim = comparison === "text" ? O.typeText : O.typeNumeric;
			if (source?.used("type")) source.takePart("type", "comparison", claim);
			else source?.takeDefault("type", claim);
		}
	}
	const derivedCalculations = new Set(
		plan.calculations
			.filter((one) => one.sort.comparator === one.defaultComparison)
			.map((one) => one.sort.uuid),
	);
	const keptIdentities = new Map([
		...config.columns.flatMap((column) => {
			const sort = column.sort;
			if (!sort) return [];
			return [
				[reading.kept[sort.priority], column.uuid] as const,
				...(sort.savedFieldSort
					? [
							[
								reading.kept[sort.savedFieldSort.priority],
								savedFieldSortId(column.uuid),
							] as const,
						]
					: []),
			];
		}),
		...(config.calculatedSorts ?? []).map(
			(rule) => [reading.kept[rule.priority], rule.uuid] as const,
		),
	]);
	const savedNamedTileSortRows = reading.namedTileOccurrences?.flatMap(
		(occurrence) => {
			const rule = keptIdentities.get(occurrence);
			return rule === undefined ? [] : [rule];
		},
	);
	const effective = reading.kept.map((index) => keptIdentities.get(index));
	const dense = [
		...plan.introductionOrders.map(
			(order) => effective[order - plan.introductionOrders.length - 1],
		),
		...effective,
	];
	const keepsPhysicalOrder =
		savedNamedTileSortRows !== undefined &&
		savedNamedTileSortRows.length === reading.namedTileOccurrences?.length &&
		(savedNamedTileSortRows.length !== dense.length ||
			savedNamedTileSortRows.some((uuid, index) => uuid !== dense[index]) ||
			plan.authored.some(({ landsOn }) => landsOn === undefined));
	if (!overrides.size && !derivedCalculations.size && !keepsPhysicalOrder)
		return;
	return (draft) => {
		const config = draft.modules[moduleUuid]?.caseListConfig;
		if (config && keepsPhysicalOrder)
			config.savedNamedTileSortRows = savedNamedTileSortRows;
		for (const rule of draft.modules[moduleUuid]?.caseListConfig
			?.calculatedSorts ?? [])
			if (derivedCalculations.has(rule.uuid)) delete rule.comparator;
		for (const column of draft.modules[moduleUuid]?.caseListConfig?.columns ??
			[]) {
			const comparison = column.sort && overrides.get(column.sort.priority);
			if (column.sort && comparison !== undefined)
				column.sort.comparator = comparison;
		}
	};
}

/** The type a `date` sort element declares for a property nothing else types: the element is
 *  the one print of every type of the date class, so the reader returns the first of them. */
export const DATE_SORT_DECLARED_TYPE: CasePropertyDataType = "date";

/**
 * Each property of the menu's case type a stored `date` sort element orders by raw value and
 * nothing in `doc` types, with the type the element declares. The element is joined to its rule
 * through the order plan of the list as read: the plan's rule at the element's place keys by the
 * raw value of a property, which `hqJson/caseList.ts::sortElementType` writes as a `date`
 * comparison only where that property is of the date class, so the declaration is what makes the
 * projection write the stored element back.
 */
export function dateSortDeclarations(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	sort: SortReading,
	mediaOn: boolean,
	lookupNaming?: LookupWireNaming,
): {
	readonly caseType: string;
	readonly property: string;
	readonly dataType: CasePropertyDataType;
}[] {
	if (sort.dates.size === 0) return [];
	const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
	const config = doc.modules[moduleUuid]?.caseListConfig;
	const caseType = mod?.caseType;
	if (mod === undefined || config === undefined || caseType === undefined)
		return [];
	const types = effectiveCaseTypes(doc);
	const properties = caseTypeIn(types, caseType)?.properties ?? [];
	let plan: ReturnType<typeof caseListOrderPlan>;
	try {
		plan = caseListOrderPlan(
			config,
			properties,
			caseListOrderOptions(mod, doc, mediaOn, lookupNaming),
		);
	} catch (error) {
		rethrowWorkStop(error);
		return [];
	}
	// The written rules in their elements' order, with what each orders by.
	const written = new Map<number, CaseListSortKey | undefined>();
	for (const { rule, key } of [...plan.fields, ...plan.carriers]) {
		if (rule?.written && !rule.implicit && !written.has(rule.order))
			written.set(rule.order, key);
	}
	const seen = new Map<string, Set<string>>();
	const out: {
		caseType: string;
		property: string;
		dataType: CasePropertyDataType;
	}[] = [];
	sort.kept.forEach((index, position) => {
		if (!sort.dates.has(index)) return;
		const key = written.get(plan.introductionOrders.length + position + 1);
		if (key?.kind !== "property" || isStandardCaseListProperty(key.property))
			return;
		const owner = columnPropertyCaseType(key, caseType, doc.caseTypes ?? []);
		if (owner === undefined) return;
		const property = casePropertyIn(types, owner, key.property);
		if (!property || property.data_type !== undefined) return;
		let names = seen.get(owner);
		if (!names) {
			names = new Set();
			seen.set(owner, names);
		}
		if (names.has(key.property)) return;
		names.add(key.property);
		out.push({
			caseType: owner,
			property: key.property,
			dataType: DATE_SORT_DECLARED_TYPE,
		});
	});
	return out;
}

/** Use the same implicit rule while judging the formula and settling its
 * column. A saved position identifies the first field with its text in HQ,
 * even when a later column authored that order. */
export function readImplicitRule(
	ctx: ReadContext,
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	inputs: ReadProjectionInputs,
) {
	const reading = caseListReadings(ctx).get(moduleUuid);
	if (!reading || reading.sort.defaulted || reading.sort.kept.length !== 1)
		return;
	const element = reading.sort.sources[reading.sort.kept[0]];
	const type = element?.peek("type");
	if (
		type === "int" ||
		type === "double" ||
		type === "date" ||
		type === "distance"
	)
		return;
	return implicitRuleColumn(doc, moduleUuid, inputs.assets !== undefined, {
		lookupNaming: inputs.lookupNaming,
		savedAnswerMatches(column, field) {
			const joined = reading.joined.columns[reading.uuids.indexOf(column.uuid)];
			const sources = joined?.resultSources;
			if (
				!sources ||
				sources.ordinary !== undefined ||
				column.kind !== "calculated" ||
				!column.searchResultCalculation?.searchOnly
			)
				return false;
			const key = element?.peek("field");
			const match = typeof key === "string" && CALCULATED_FIELD.exec(key);
			if (!match) return false;
			const stored = objectMembers(reading.short.peek("columns"));
			const text = stored?.[Number(match[1])]?.field;
			if (
				typeof text !== "string" ||
				stored?.findIndex((item) => item.field === text) !== joined.short
			)
				return false;
			// The registrations bind HQ's translated variables to piece
			// identities. Use the same identities for the generated keys.
			let printed = field;
			if (column.texts?.length) {
				const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
				if (!mod) return false;
				const wire = hqExpressionField(
					column,
					mod,
					doc,
					"results",
					inputs.lookupNaming,
				);
				const variants = caseTextKeyVariants(wire, column.texts);
				const keys = column.texts.map(({ uuid }) =>
					caseTextWireKey(uuid, variants.get(uuid)),
				);
				printed = bindCalculationText(field, keys, column.texts);
			}
			const matches = (index: number) => {
				const { text, alsoText } = ctx.pending.list()[index];
				return (
					sameXPathText(text, printed) &&
					(alsoText === undefined || sameXPathText(alsoText, printed))
				);
			};
			return (
				matches(sources.result) &&
				(sources.detail === undefined || matches(sources.detail))
			);
		},
	});
}

/**
 * The column whose rule is the one a list with no rule takes, where `mod`'s list holds one rule
 * and it is that one: an unsorted list whose first field is hidden from Results orders by its
 * first shown field, ascending with blanks first, and writes that element
 * (`caseListOrder.ts`, rule 7). A list whose one rule is that rule on that field writes the same
 * element, its `type` aside, which HQ's build reads one way for a text and a date comparison
 * alike (`detail_screen.py::FormattedDetailColumn.sort_node`); a whole-number or decimal
 * comparison is no such rule. `dated` says the rule's element names a date comparison, the
 * raw value of a property of the date class, where the implicit rule's names a text one.
 */
export function implicitRuleColumn(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	mediaOn: boolean,
	reading?: {
		readonly lookupNaming?: LookupWireNaming;
		readonly savedAnswerMatches: (column: Column, field: string) => boolean;
	},
):
	| {
			readonly column: Uuid;
			readonly dated: boolean;
			readonly exactResult?: true;
	  }
	| undefined {
	const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
	const config = doc.modules[moduleUuid]?.caseListConfig;
	if (mod === undefined || config === undefined) return undefined;
	const sorted = config.columns.filter((column) => column.sort !== undefined);
	const only = sorted[0];
	if (
		(config.calculatedSorts?.length ?? 0) > 0 ||
		sorted.length !== 1 ||
		only?.sort === undefined ||
		only.sort.direction !== "asc" ||
		sortBlanks(only.sort) !== defaultSortBlanks("asc")
	)
		return undefined;
	const properties =
		mod.caseType === undefined
			? []
			: (caseTypeIn(effectiveCaseTypes(doc), mod.caseType)?.properties ?? []);
	const planOf = (list: typeof config) => {
		try {
			return caseListOrderPlan(
				list,
				properties,
				caseListOrderOptions(mod, doc, mediaOn, reading?.lookupNaming),
			);
		} catch (error) {
			rethrowWorkStop(error);
			return undefined;
		}
	};
	// Compare the actual fields each choice will print. An inline answer
	// can move between ordinary and Results-only when its sort goes away.
	const withColumn = (value: typeof only) =>
		planOf({
			...config,
			columns: config.columns.map((column) =>
				column.uuid === only.uuid ? value : column,
			),
		});
	const sortedAnswer = canonicalSearchAnswerColumn(mod, only);
	const { sort: _sort, ...rest } = only;
	const unsorted = withColumn(canonicalSearchAnswerColumn(mod, rest) ?? rest);
	const implicit = unsorted?.fields.find(
		(field) => field.rule?.implicit === true && field.rule.written,
	);
	if (implicit?.column.uuid !== only.uuid) return;
	// The ordinary slot may acquire a guard that makes it collide with
	// an earlier column. That is irrelevant if Results already reproduces
	// both the saved field and the actual landing of its sort.
	if (
		sortedAnswer &&
		reading?.savedAnswerMatches(implicit.column, implicit.joinText)
	)
		return { column: only.uuid, dated: false, exactResult: true };
	const authored = sortedAnswer ? withColumn(sortedAnswer) : planOf(config);
	const ruled = authored?.fields.find((field) => field.rule !== undefined);
	if (
		authored === undefined ||
		authored.carriers.length > 0 ||
		ruled?.column.uuid !== only.uuid ||
		ruled.comparator !== "text" ||
		ruled.joinText !== implicit.joinText
	)
		return undefined;
	const dated = isDatePropertySort(ruled.key, mod, effectiveCaseTypes(doc));
	return { column: only.uuid, dated };
}

/**
 * The reader's canonical choice `implicit-order-rule-is-absent`: a list whose one rule is the rule
 * a list with no rule writes (`implicitRuleColumn`), and whose element names the text comparison
 * the implicit rule's names, prints what that list prints, and the reader returns the list with no
 * rule. A rule whose element names a date comparison prints another `type`, and stays. It reads
 * the rules where `order-rules-on-the-columns-they-land-on` puts them.
 */
export function implicitOrderRuleIsAbsent(doc: BlueprintDoc): BlueprintDoc {
	const drops = doc.moduleOrder.flatMap((moduleUuid) => {
		const rule = implicitRuleColumn(doc, moduleUuid, true);
		return rule === undefined || rule.dated
			? []
			: [{ moduleUuid, column: rule.column }];
	});
	if (drops.length === 0) return doc;
	return withCandidate(doc, (draft) => {
		for (const { moduleUuid, column } of drops) {
			const one = draft.modules[moduleUuid]?.caseListConfig?.columns.find(
				(candidate) => candidate.uuid === column,
			);
			if (one !== undefined) delete one.sort;
		}
	});
}

/**
 * The reader's canonical choice `order-rules-on-the-columns-they-land-on`. HQ joins an order
 * rule's element to the first field with its text (`caseListOrder.ts`, rule 5), and the reader
 * reads a property element there. A rule whose element is a property element that the validator
 * admits on another column (a later column over the same property, or a column hidden from
 * Results over the property a shown field orders by) orders by the same key
 * (`sortPropertyOwnership.ts`) and prints the element the landing field's own rule prints, so the
 * document returned holds each such rule on the column it lands on. The rule's Sort by name
 * follows it in every language, while the two Details headers stay put. A positional element,
 * `_cc_calculated_<n>`, names the position of the column its rule is authored on (rule 4), so
 * the two placements print two exports: the row leaves that rule where it is, and the reader
 * reads it on column `n` (`readSortElements`). In a tile list a column hidden from Results that
 * this leaves with no rule is read off the list (`unsorted-hidden-tile-columns-are-off-the-list`,
 * which follows this choice).
 */
export function rulesOnTheColumnsTheyLandOn(doc: BlueprintDoc): BlueprintDoc {
	const moves: { module: Uuid; from: number; to: number }[] = [];
	const types = effectiveCaseTypes(doc);
	for (const moduleUuid of doc.moduleOrder) {
		const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
		const config = doc.modules[moduleUuid]?.caseListConfig;
		if (
			mod === undefined ||
			config === undefined ||
			!config.columns.some((column) => column.sort !== undefined)
		)
			continue;
		const properties =
			mod.caseType === undefined
				? []
				: (caseTypeIn(types, mod.caseType)?.properties ?? []);
		let plan: ReturnType<typeof caseListOrderPlan>;
		try {
			plan = caseListOrderPlan(
				config,
				properties,
				caseListOrderOptions(mod, doc, true),
			);
		} catch (error) {
			rethrowWorkStop(error);
			continue;
		}
		const positions = new Map(
			config.columns.map((column, index) => [column.uuid, index]),
		);
		chargeWork("visit", config.columns.length + plan.authored.length);
		for (const rule of plan.authored) {
			if (typeof rule.landsOn !== "number") continue;
			// The landing field's rule is this rule: its element is this rule's element.
			const landing = plan.fields[rule.landsOn];
			if (landing?.rule?.element.kind !== "property") continue;
			const from = positions.get(rule.column);
			const to = positions.get(landing.column.uuid);
			if (from !== undefined && to !== undefined && from !== to)
				moves.push({ module: moduleUuid, from, to });
		}
	}
	if (moves.length === 0) return doc;
	const { moveSortLabels } = joinedColumnTexts(doc);
	return withCandidate(doc, (draft) => {
		const labels = new Map<Uuid, Uuid>();
		for (const move of moves) {
			const columns = draft.modules[move.module].caseListConfig?.columns;
			if (!columns) continue;
			const from = columns[move.from];
			const to = columns[move.to];
			to.sort = from.sort;
			delete from.sort;
			if (to.sort?.label !== undefined) labels.set(from.uuid, to.uuid);
		}
		moveSortLabels(draft, labels);
	});
}

/**
 * The reader's canonical choice `order-priorities-as-read`. The emitter writes a list's rules as
 * sort elements in priority order, ties by Results position (`caseListOrder.ts`, rule 4), and
 * writes no priority, so only the order of the priorities reaches an export, and the reader numbers
 * the rules it reads from 0 in the order of their elements. A list whose rules hold any other
 * numbers in that order prints what the list numbered from 0 prints, and the reader returns the
 * list numbered from 0, in priority order, ties by Results position, then by the order of the
 * columns.
 */
export function orderPrioritiesAsRead(doc: BlueprintDoc): BlueprintDoc {
	const renumbered = doc.moduleOrder.flatMap((moduleUuid) => {
		const config = doc.modules[moduleUuid]?.caseListConfig;
		if (config === undefined) return [];
		const listed = new Map(
			config.listColumnOrder.map((uuid, index) => [uuid, index]),
		);
		const columns = config.columns.flatMap((column, index) => {
			const sort = column.sort;
			if (!sort) return [];
			const position = listed.get(column.uuid) ?? Number.POSITIVE_INFINITY;
			return [
				{ uuid: column.uuid, priority: sort.priority, position, index },
				...(sort.savedFieldSort
					? [
							{
								uuid: savedFieldSortId(column.uuid),
								priority: sort.savedFieldSort.priority,
								position,
								index,
							},
						]
					: []),
			];
		});
		const calculations = (config.calculatedSorts ?? []).map((sort, index) => ({
			uuid: sort.uuid,
			priority: sort.priority,
			position: Number.POSITIVE_INFINITY,
			index: config.columns.length + index,
		}));
		const sorted = [...columns, ...calculations].sort(
			(a, b) =>
				a.priority - b.priority || a.position - b.position || a.index - b.index,
		);
		const menuRanks = new Map<Uuid, number>();
		const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
		if (
			mod &&
			config.columns.some((column) => column.sort?.menuPosition !== undefined)
		) {
			const properties =
				mod.caseType === undefined
					? []
					: (caseTypeIn(effectiveCaseTypes(doc), mod.caseType)?.properties ??
						[]);
			const plan = caseListOrderPlan(
				config,
				properties,
				caseListOrderOptions(mod, doc, true),
			);
			const introductions = new Set(plan.introductionOrders);
			for (const carrier of plan.carriers) {
				if (introductions.has(carrier.rule.order))
					menuRanks.set(carrier.column, menuRanks.size);
			}
		}
		if (
			sorted.every((rule, rank) => rule.priority === rank) &&
			config.columns.every(
				(column) => column.sort?.menuPosition === menuRanks.get(column.uuid),
			)
		)
			return [];
		return [
			{
				moduleUuid,
				ranks: new Map(sorted.map((rule, rank) => [rule.uuid, rank])),
				menuRanks,
			},
		];
	});
	if (renumbered.length === 0) return doc;
	return withCandidate(doc, (draft) => {
		for (const { moduleUuid, ranks, menuRanks } of renumbered) {
			const config = draft.modules[moduleUuid]?.caseListConfig;
			if (config === undefined) continue;
			for (const column of config.columns) {
				const rank = ranks.get(column.uuid);
				if (rank !== undefined && column.sort !== undefined) {
					column.sort.priority = rank;
					const saved = column.sort.savedFieldSort;
					const aliasRank = saved && ranks.get(savedFieldSortId(column.uuid));
					if (saved && aliasRank !== undefined) saved.priority = aliasRank;
					const menuPosition = menuRanks.get(column.uuid);
					if (menuPosition === undefined) delete column.sort.menuPosition;
					else column.sort.menuPosition = menuPosition;
				}
			}
			for (const rule of config.calculatedSorts ?? []) {
				const rank = ranks.get(rule.uuid);
				if (rank !== undefined) rule.priority = rank;
			}
		}
	});
}
