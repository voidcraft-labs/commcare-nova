/**
 * The case list stages: every menu's two details read into its case list
 * (`readCaseLists`), and accepted over the bound document by the production
 * projection (`settleCaseLists`). The short and long details, sort elements,
 * filter and tile keys of `hqJson/caseList.ts::projectCaseListForHq` must
 * equal the stored ones after the inert claims and the same-state rows.
 */

import type {
	BlueprintDoc,
	CasePropertyDataType,
	Column,
	Expression,
	Module,
	Uuid,
} from "@/lib/domain";
import { caseContextLine } from "@/lib/domain/caseFormContext";
import { casePropertyIn } from "@/lib/domain/caseTypes";
import { columnPropertyCaseType } from "@/lib/domain/columnRelation";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { eq, literal, prop, term } from "@/lib/domain/expression";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	columnFieldText,
	defaultSortBlanks,
	searchInputRequestKey,
} from "@/lib/domain/modules";
import { produce } from "@/lib/domain/produce";
import { NO_ENTRIES, recordFromEntries } from "@/lib/domain/records";
import {
	canonicalSearchAnswerColumn,
	readsSearchInstance,
	resolveSearchResultDetailRoute,
	searchResultCalculationCanRun,
	searchResultPlacement,
} from "@/lib/domain/searchResultDetail";
import { searchResultPlacementCheck } from "@/lib/domain/searchResultPlacements";
import { isStandardCaseListProperty } from "@/lib/domain/standardCaseProperties";
import type { HqPlace } from "@/lib/publish/hqFindings";
import { moduleExpressionContexts } from "../../expressionContext";
import { caseListStepDatumId } from "../../formLinkProjection";
import {
	type CaseListRewrites,
	projectCaseListForHq,
} from "../../hqJson/caseList";
import { HqXPath, hqXPath, hqXPathText } from "../../hqJson/xpath";
import { hqOfferedChildCaseTypes } from "../../hqOfferedChildTypes";
import { listIconActionIssue } from "../../listIconAction";
import type { LookupWireNaming } from "../../lookup/naming";
import {
	deviceLookupExtraFormulaWire,
	deviceLookupResultFormulaWire,
} from "../../suite/case-list/deviceLookup";
import {
	inlineResultPropertyPlacementsSupported,
	inlineResultPropertyReading,
} from "../../suite/case-list/inlineResultPropertyPlacements";
import { hqMappingKeyIsExpression } from "../../suite/case-list/keyVariable";
import {
	borrowedTileFields,
	expandedColumnReadsSearch,
	formSearchPlacements,
} from "../../validator/rules/case-list/caseFormContext";
import { rethrowWorkStop } from "../../workMeter";
import { serializeWire } from "../../xpath/wire/serialize";
import { withCandidate } from "../candidate";
import type { DraftApp, DraftModule, ReadContext } from "../context";
import { readerDefect } from "../defects";
import { levelControl, type PrintLevel } from "../expressions/printLevel";
import { sameSlotText } from "../expressions/readExpression";
import { detailSourceSpans } from "../fixtureRows";
import { hqDeviceText } from "../heldText";
import { dotInterpolate, interpolateHqXPath } from "../hqInterpolation";
import {
	isJsonObject,
	type JsonCursor,
	objectMembers,
	sameJson,
} from "../jsonCursor";
import { handedOff, type PendingExpression } from "../pendingExpressions";
import {
	keptMediaPaths,
	type ReadProjectionInputs,
	readProjectionInputs,
} from "../projectionInputs";
import { provisionalDocument } from "../provisional";
import { listFilterWithoutOwnerClause } from "../search/settings";
import { sameXPathText } from "../syntaxCompare";
import { ATTRIBUTE_PROPERTIES } from "./attributeColumns";
import { nativeCalculationText } from "./calculationText";
import {
	appCodes,
	attributeOf,
	COLUMN_CLAIMS,
	columnFormatAsRead,
	formatReadsMapping,
	imageMapFieldText,
	labelShownProperty,
	renamedField,
	sameHeldTexts,
	sameShownTexts,
	shownTexts,
	sourceCode,
} from "./columns";
import {
	type CaseListDeclaration,
	type CaseListReading,
	caseListReadings,
	DETAIL_CLAIMS,
	declareCaseListProperties,
	displayNames,
	dormantFormContextSource,
	readCaseDetails,
	readColumnVia,
	sameState,
} from "./details";
import { type LookupResultKey, lookupResultKey } from "./lookupResultKey";
import {
	CALCULATED_FIELD,
	type CalculationSortPlan,
	ORDER_CLAIMS,
	planCalculationSorts,
	readImplicitRule,
	retainSortComparisons,
} from "./order";
import { withReadTexts } from "./readTexts";
import {
	readResultDetailText,
	sameGuardedSearchResultFormula,
} from "./resultDetailText";
import { parseTileGroupSourceIdentifier } from "./tileGroupingSyntax";

export { joinDetailColumns } from "./details";

/** The sources that can give a column choice labels. Read every detail before choosing a
 * format for any raw column, since a label column in another menu can be its sole witness. */
function choiceProperties(ctx: ReadContext, app: DraftApp): Set<string> {
	const choices = new Set<string>();
	for (const type of ctx.draft.caseTypes ?? [])
		for (const property of type.properties)
			if (
				property.data_type === "single_select" ||
				property.data_type === "multi_select"
			)
				choices.add(JSON.stringify([type.name, property.name]));
	for (const module of app.modules) {
		const caseType = module.module.caseType;
		if (!caseType) continue;
		const pair = module.json.peek("case_details");
		for (const screen of ["short", "long"] as const) {
			const detail = isJsonObject(pair) ? pair[screen] : undefined;
			const columns = isJsonObject(detail) ? detail.columns : undefined;
			if (!Array.isArray(columns)) continue;
			// A field of a Details tab over other records shows a property of
			// that tab's rows: a child case type's, or none for a table's rows.
			const rows =
				screen === "long" && isJsonObject(detail)
					? detailSourceSpans(objectMembers(detail.tabs) ?? [], columns.length)
					: [];
			for (const [i, column] of columns.entries()) {
				if (rows[i]?.fixture) continue;
				const origin = rows[i]?.caseType ?? caseType;
				const read = labelShownProperty(column, (steps) =>
					readColumnVia(ctx, origin, steps),
				);
				if (read === undefined) continue;
				const owner = columnPropertyCaseType(
					read,
					origin,
					ctx.draft.caseTypes ?? [],
				);
				if (owner !== undefined)
					choices.add(JSON.stringify([owner, read.field]));
			}
		}
	}
	return choices;
}

/** Before any expression binds: every menu's case list, read from its two details, and the type each numeric
 *  sort declares written into the draft's catalog before any expression binds. */
export function readCaseLists(ctx: ReadContext, app: DraftApp): void {
	const steps = readCaseListsSteps(ctx, app);
	while (!steps.next().done);
}

/** The menus `readCaseListsSteps` reads between two stops. */
const MENUS_READ_PER_STEP = 100;

/** `readCaseLists`, stopping after every `MENUS_READ_PER_STEP` menus and before the numeric
 *  sort declarations until it is resumed. */
export function* readCaseListsSteps(
	ctx: ReadContext,
	app: DraftApp,
): Generator<void, void, void> {
	/* Each read from the drafts before any detail is read, which writes neither a form's case
	 * changes, a menu's case type nor its stored details. */
	const choices = choiceProperties(ctx, app);
	const declarations: CaseListDeclaration[] = [];
	for (const [at, module] of app.modules.entries()) {
		if (at > 0 && at % MENUS_READ_PER_STEP === 0) yield;
		readCaseDetails(ctx, module, declarations, (property, type) =>
			choices.has(JSON.stringify([type ?? module.module.caseType, property])),
		);
	}
	declareCaseListProperties(ctx, declarations);
	yield;
	declareNumericSortsBeforeBinding(ctx, app);
}

/** The numeric sort declarations made before the expression stage, per reading: each case type
 *  and property declared, with the type. */
const EARLY_SORT_DECLARATIONS = new WeakMap<
	ReadContext,
	readonly {
		readonly caseType: string;
		readonly property: string;
		readonly dataType: CasePropertyDataType;
	}[]
>();

/**
 * The numeric sort declarations, written into the draft's catalog before the expression stage, so
 * a slot that reads such a property (a filter comparing it with a number) binds against the type
 * the list declares. A Hidden Value writer is typed only once its expression is bound, so the
 * settle takes these back and declares again over the bound document (`settleCaseLists`). The
 * first menu to declare a property decides its type, as in the settle.
 */
function declareNumericSortsBeforeBinding(
	ctx: ReadContext,
	app: DraftApp,
): void {
	const doc = provisionalDocument(ctx);
	const declarations: {
		caseType: string;
		property: string;
		dataType: CasePropertyDataType;
	}[] = [];
	for (const module of app.modules) {
		const reading = caseListReadings(ctx).get(module.uuid);
		const caseType = module.module.caseType;
		if (reading === undefined || caseType === undefined || !reading.whole)
			continue;
		for (const [owner, property, dataType] of numericSortDeclarations(
			doc,
			caseType,
			reading,
		))
			if (
				!declarations.some(
					(one) => one.caseType === owner && one.property === property,
				)
			)
				declarations.push({ caseType: owner, property, dataType });
	}
	EARLY_SORT_DECLARATIONS.set(ctx, declarations);
	const catalog = app.caseTypes;
	if (declarations.length === 0 || catalog === undefined || catalog === null)
		return;
	const next = produce(catalog, (draft) => {
		for (const { caseType, property, dataType } of declarations) {
			const declared = draft
				.find((one) => one.name === caseType)
				?.properties.find((one) => one.name === property);
			if (declared !== undefined) declared.data_type = dataType;
		}
	});
	ctx.writeDraft(() => {
		app.caseTypes = next;
	});
}

// ── Acceptance by re-emission ───────────────────────────────────────────

type JsonObject = Readonly<Record<string, unknown>>;

/** A projection's tree as HQ JSON holds it: every expression printed. */
function printed(value: unknown): unknown {
	if (value instanceof HqXPath) return hqXPathText(value);
	if (Array.isArray(value)) return value.map(printed);
	if (isJsonObject(value))
		return recordFromEntries(
			Object.entries(value).map(([key, one]) => [key, printed(one)]),
		);
	return value;
}

function objects(value: unknown): JsonObject[] {
	return [...(objectMembers(value) ?? [])];
}

/** A column's `field` as what HQ's build reads: the property it names, the child element it
 *  names where that is no property Nova reads, or its expression text. */
function fieldRead(column: JsonObject): {
	property?: string;
	element?: string;
	text?: string;
} {
	const field = typeof column.field === "string" ? column.field : "";
	if (column.useXpathExpression !== true) {
		const renamed = renamedField(field);
		// `CASE_PROPERTY_MAP` maps no `case_id`, so HQ reads the child element of that name, which
		// no case holds, where Nova's `@case_id` reads the case's id.
		return renamed.split("/").at(-1) === "case_id"
			? { element: renamed }
			: { property: renamed };
	}
	// The one attribute Nova writes as an expression column (`@case_id`) reads as the property
	// column over it; any other expression, `@status` among them, is its text: HQ's build names a
	// column stored as an expression otherwise than the property field it reads alike
	// (`id_strings.py::detail_column_header_locale`).
	const attribute = attributeOf(field);
	return attribute === undefined || !ATTRIBUTE_PROPERTIES.has(attribute)
		? { text: field }
		: { property: attribute };
}

/** HQ's formats that keep a load behavior (`const.py::FORMATS_SUPPORTING_CASE_LIST_OPTIMIZATIONS`). */
const OPTIMIZED: ReadonlySet<string> = new Set([
	"address",
	"date",
	"markdown",
	"phone",
	"plain",
	"enum",
]);

const CELL_KEYS = [
	"grid_x",
	"grid_y",
	"width",
	"height",
	"horizontal_align",
	"vertical_align",
	"font_size",
	"show_border",
	"show_shading",
] as const;

/** Whether two columns' fields read one value: one element, one property, or one expression. */
function sameField(
	a: ReturnType<typeof fieldRead>,
	b: ReturnType<typeof fieldRead>,
): boolean {
	if (a.element !== undefined || b.element !== undefined)
		return a.element === b.element;
	if (a.property !== undefined || b.property !== undefined)
		return a.property === b.property;
	return sameXPathText(a.text ?? "", b.text ?? "");
}

/**
 * The surface key of the first difference between a stored column and the projection's, each
 * read as HQ's build reads it on `screen`: the format as the reading reads it
 * (`columns.ts::columnFormatAsRead`), every text as the build shows it in each language, and the
 * mapping only where the format reads one.
 */
function columnDifference(
	codes: readonly string[],
	source: string | undefined,
	stored: JsonObject,
	ours: JsonObject,
	tile: boolean,
	screen: "short" | "long",
	fieldHandedOff: boolean,
	optimizationsOn: boolean,
	resultCalculation?: { readonly fixedText?: string; readonly roster?: string },
): string | undefined {
	// A load behavior as HQ keeps it (`columns.ts::storedLoadBehavior`).
	const behavior = (column: JsonObject) =>
		column.useXpathExpression === true &&
		OPTIMIZED.has(typeof column.format === "string" ? column.format : "plain")
			? (column.optimization ?? null)
			: null;
	if (optimizationsOn && behavior(stored) !== behavior(ours))
		return "schema:DetailColumn.optimization";
	const format = columnFormatAsRead(stored.format, screen);
	if (format !== columnFormatAsRead(ours.format, screen))
		return "schema:DetailColumn.format";
	const a = fieldRead(stored);
	const b = fieldRead(ours);
	// A column whose expression was handed to project data prints no tree of the source's, so its
	// field is project data's finding, never the list's.
	if (!fieldHandedOff) {
		const translated = (
			column: JsonObject,
			source: ReturnType<typeof fieldRead>,
		) => {
			const keys = objects(column.enum).map((row) =>
				typeof row.key === "string" ? row.key : "",
			);
			const value =
				column.useXpathExpression === true && typeof column.field === "string"
					? column.field
					: source.property === undefined
						? (source.element ?? "")
						: imageMapFieldText(source.property);
			return nativeCalculationText(
				value,
				keys,
				(_key, index) => `translated_row_${index}`,
			);
		};
		const translatedCalculation = format === "translatable-enum";
		const originalText = translatedCalculation ? translated(stored, a) : a.text;
		const printedText = translatedCalculation ? translated(ours, b) : b.text;
		const same = translatedCalculation
			? sameXPathText(originalText ?? "", printedText ?? "")
			: sameField(a, b);
		const sameResultGuard =
			resultCalculation?.roster !== undefined &&
			originalText !== undefined &&
			printedText !== undefined &&
			sameGuardedSearchResultFormula(
				originalText,
				printedText,
				resultCalculation.roster,
			);
		const sameLiteralResult =
			resultCalculation?.fixedText !== undefined &&
			b.text !== undefined &&
			sameJson(readResultDetailText(b.text), {
				text: resultCalculation.fixedText,
				localText: readResultDetailText(a.text ?? "")?.localText,
			});
		if (!same && !sameResultGuard && !sameLiteralResult)
			return "schema:DetailColumn.field";
	}
	// HQ's build reads no header of a Search Only column (`detail_screen.py::Invisible`).
	if (
		format !== "invisible" &&
		!sameHeldTexts(
			codes,
			source,
			"case-list-header",
			stored.header,
			ours.header,
		)
	)
		return "schema:DetailColumn.header";
	if (format === "late-flag" && (stored.late_flag ?? 30) !== ours.late_flag)
		return "schema:DetailColumn.late_flag";
	if (
		format === "time-ago" &&
		(stored.time_ago_interval ?? 365.25) !== ours.time_ago_interval
	)
		return "schema:DetailColumn.time_ago_interval";
	if (format === "date" && stored.date_format !== ours.date_format)
		return "schema:DetailColumn.date_format";
	if (
		format === "clickable-icon" &&
		stored.endpoint_action_id !== ours.endpoint_action_id
	)
		return "schema:DetailColumn.endpoint_action_id";
	const image = format === "enum-image" || format === "clickable-icon";
	const enumA = formatReadsMapping(format) ? objects(stored.enum) : [];
	const enumB = formatReadsMapping(format) ? objects(ours.enum) : [];
	if (enumA.length !== enumB.length) return "schema:DetailColumn.enum";
	for (const [index, item] of enumA.entries()) {
		const other = enumB[index] as JsonObject;
		const keyA = typeof item.key === "string" ? item.key : "";
		const keyB = typeof other.key === "string" ? other.key : "";
		// HQ's build puts an image map key's dots to the column's property before it reads it
		// (`models/case_list.py::MappingItem.key_as_condition`), so the two keys are compared so.
		const property =
			a.property === undefined ? undefined : imageMapFieldText(a.property);
		// HQ expands a literal into equality and interpolates dots only in an
		// expression. A literal key cannot itself contain a quote (HQ would
		// classify it as an expression).
		const effectiveCondition = (key: string) =>
			hqMappingKeyIsExpression(key)
				? dotInterpolate(key, property ?? "$calculated_property")
				: `${property ?? "$calculated_property"} = '${key}'`;
		if (
			keyA !== keyB &&
			format !== "translatable-enum" &&
			((!image && format !== "conditional-enum") ||
				!sameXPathText(effectiveCondition(keyA), effectiveCondition(keyB)))
		)
			return "schema:MappingItem.key";
		if (image) {
			const empty = (raw: unknown) => {
				const texts = shownTexts(raw ?? NO_ENTRIES, codes);
				return (
					texts !== undefined &&
					Object.values(texts).every((value) => hqDeviceText(value) === "")
				);
			};
			if (
				!(empty(item.alt_text) && empty(other.alt_text)) &&
				!sameHeldTexts(
					codes,
					source,
					"case-list-image-description",
					item.alt_text ?? NO_ENTRIES,
					other.alt_text ?? NO_ENTRIES,
				)
			)
				return "schema:MappingItem.alt_text";
		}
		// An image map's value is a path, compared as shown; any other mapping's is a text, compared
		// as the reading holds it (`heldTextsIn`).
		if (
			image
				? !sameShownTexts(codes, item.value, other.value)
				: !sameHeldTexts(
						codes,
						source,
						"case-list-mapping-label",
						item.value,
						other.value,
					)
		)
			return "schema:MappingItem.value";
	}
	if (tile)
		for (const key of CELL_KEYS) {
			// HQ's Case List editor sends false for off switches. Core's
			// StyleParser reads the same false when the attribute is absent.
			if (
				(key === "show_border" || key === "show_shading") &&
				stored[key] === false &&
				(ours[key] === null || ours[key] === undefined)
			)
				continue;
			if (!sameJson(stored[key] ?? null, ours[key] ?? null))
				return `schema:DetailColumn.${key}`;
		}
	return undefined;
}

/** The surface key of the first difference between the stored sort elements and the projection's. */
/**
 * The name HQ's build lists a sort element's field under in Sort by, where it gives one: an
 * element whose display holds text Python does not read as blank names the `invisible` column it
 * lands on by that column's header (`detail_screen.py::Invisible.header`), and the column it
 * appends where it lands on none by the display itself (`util.py::create_temp_sort_column`), each
 * only where some language holds text. A field shown on Results is listed under its own header,
 * which the columns' comparison holds.
 */
function sortMenuName(element: JsonObject, detail: unknown): unknown {
	if (!displayNames(element.display)) return undefined;
	const columns = Array.isArray(detail) ? detail : [];
	const calculated =
		typeof element.field === "string"
			? CALCULATED_FIELD.exec(element.field)
			: null;
	const named =
		calculated === null ? undefined : columns[Number(calculated[1])];
	const text =
		calculated === null
			? element.field
			: isJsonObject(named)
				? named.field
				: undefined;
	const landing = columns.find(
		(column) => isJsonObject(column) && column.field === text,
	);
	const name = !isJsonObject(landing)
		? element.display
		: landing.format === "invisible"
			? landing.header
			: undefined;
	// A header blank in every language lists the field nowhere, as no name does.
	return displayNames(name) ? name : undefined;
}

function sortDifference(
	ctx: ReadContext,
	reading: CaseListReading,
	stored: readonly JsonObject[],
	ours: readonly JsonObject[],
	columns: { readonly stored: unknown; readonly ours: unknown },
	handedOff: ReadonlySet<number>,
	handedOffSorts: ReadonlySet<Uuid>,
): string | undefined {
	// The text a positional element joins by: the `field` of the short column it names
	// (`util.py::get_sort_and_sort_only_columns`).
	const positionOf = (field: unknown) => {
		const match =
			typeof field === "string" ? CALCULATED_FIELD.exec(field) : null;
		return match === null ? undefined : Number(match[1]);
	};
	const positionalText = (field: unknown, detail: unknown) => {
		const match =
			typeof field === "string" ? CALCULATED_FIELD.exec(field) : null;
		const column =
			match === null || !Array.isArray(detail)
				? undefined
				: detail[Number(match[1])];
		return isJsonObject(column) && typeof column.field === "string"
			? column.field
			: undefined;
	};
	const kept = reading.sort.defaulted
		? []
		: reading.sort.kept.map((index) => stored[index] as JsonObject);
	// A property or calculation introduced earlier for its worker menu
	// position has one effective row in its own last-value map.
	const keptIndices = new Set(reading.sort.kept);
	const sortKeys = [
		"field",
		"sort_calculation",
		"type",
		"direction",
		"blanks",
		"display",
	] as const;
	// Leaving an earlier row out moves each row after it up one, so the
	// stored row at each later position, a kept one too, stands where the
	// first publish writes another or none. HQ's build folds the list's
	// earlier rows once (`util.py::get_sort_and_sort_only_columns`), so the
	// reading records that one cause once, at the first row it changes, and
	// names every other row it changes beside it.
	const firstLeftOut = stored.findIndex((_, index) => !keptIndices.has(index));
	const changed = stored.flatMap((row, index) => {
		if (keptIndices.has(index) && (firstLeftOut < 0 || index < firstLeftOut))
			return [];
		const emitted = ours[index];
		if (emitted && sortKeys.every((key) => sameJson(row[key], emitted[key])))
			return [];
		return [`${reading.short.pointer}/sort_elements/${index}`];
	});
	const [firstChanged, ...alsoAt] = changed;
	if (firstChanged !== undefined)
		ctx.facts.sameStateRewrites.push({
			entry: ORDER_CLAIMS.earlier.entry,
			path: firstChanged,
			register: "list-settings-respelled",
			...(alsoAt.length > 0 ? { alsoAt } : {}),
		});
	const keyOf = (element: JsonObject) =>
		element.field === "" ? element.sort_calculation : element.field;
	const lastField = new Map<unknown, number>();
	const lastCalculation = new Map<unknown, number>();
	const mapOf = (element: JsonObject) =>
		element.field === "" ? lastCalculation : lastField;
	ours.forEach((element, index) => {
		mapOf(element).set(keyOf(element), index);
	});
	ours = ours.filter(
		(element, index) => mapOf(element).get(keyOf(element)) === index,
	);
	const expected = reading.sort.defaulted ? 1 : kept.length;
	if (ours.length !== expected) return "schema:Detail.sort_elements";
	// A whole-number or decimal comparison where HQ's build compares text orders the list
	// another way (`1, 10, 2` against `1, 2, 10`): HQ's default element is `string`
	// (`details.py::get_default_sort_elements`), and on a column whose format has no sort of its
	// own every stored `type` but `int` and `double` compares as text (`FormattedDetailColumn.sort_node`
	// writes it as `string` or as it is, and Core's `DetailFieldParser` reads any other word so).
	const numericWord = (type: unknown) => type === "int" || type === "double";
	if (reading.sort.defaulted && numericWord(ours[0]?.type))
		return "schema:SortElement.type";
	for (const [position, element] of kept.entries()) {
		const other = ours[position] as JsonObject;
		const storedText = positionalText(element.field, columns.stored);
		const ourText = positionalText(other.field, columns.ours);
		if (
			element.field !== other.field &&
			storedText !== undefined &&
			ourText !== undefined
		) {
			// Two positional elements over one expression text land on the first column holding
			// it, so the two sort one way. The reading names another position only where a rule
			// on the column the stored element names orders by another key than the column it
			// lands on, which no document Nova admits holds, and is read on the column it lands
			// on (`order.ts::readSortElements`): the first publish writes that column's position.
			// A stored element over a column whose expression was handed to project data names a
			// text Nova's print holds no tree of: project data's finding, never the list's.
			const stored = positionOf(element.field);
			if (stored !== undefined && handedOff.has(stored)) continue;
			if (!sameXPathText(storedText, ourText))
				return "schema:SortElement.field";
			const index = reading.sort.kept[position] as number;
			sameState(
				ctx,
				ORDER_CLAIMS.fieldCalculated.entry,
				`${reading.short.pointer}/sort_elements/${index}/field`,
				"list-settings-respelled",
			);
		} else if (element.field !== other.field) {
			// HQ's build reads its five renamed words as the properties Nova names
			// (`detail_screen.py::CASE_PROPERTY_MAP`), so the two spellings sort one way.
			const renamed = (field: unknown) =>
				typeof field === "string" ? renamedField(field) : field;
			if (renamed(element.field) !== renamed(other.field))
				return "schema:SortElement.field";
			const index = reading.sort.kept[position] as number;
			sameState(
				ctx,
				ORDER_CLAIMS.fieldHidden.entry,
				`${reading.short.pointer}/sort_elements/${index}/field`,
				"list-settings-respelled",
			);
		}
		if (element.field === "" && typeof element.sort_calculation === "string") {
			const rule = reading.sort.calculations.find(
				(one) => one.priority === position,
			);
			if (
				rule === undefined ||
				(!handedOffSorts.has(rule.uuid) &&
					(typeof other.sort_calculation !== "string" ||
						!sameXPathText(element.sort_calculation, other.sort_calculation)))
			)
				return "schema:SortElement.sort_calculation";
		}
		if (element.type === "distance" && other.type !== "distance")
			return "schema:SortElement.type";
		if (element.direction !== other.direction)
			return "schema:SortElement.direction";
		// A stored `""` is the direction's own: blanks first ascending, last descending.
		const own = defaultSortBlanks(
			element.direction === "descending" ? "desc" : "asc",
		);
		const blanksA =
			element.blanks === "" || element.blanks === undefined
				? own
				: element.blanks;
		const blanksB =
			other.blanks === "" || other.blanks === undefined ? own : other.blanks;
		if (blanksA !== blanksB) return "schema:SortElement.blanks";
		// The name each lists the field under in Sort by, where it lists it there.
		const nameA = sortMenuName(element, columns.stored);
		const nameB = sortMenuName(other, columns.ours);
		if (
			(nameA === undefined) !== (nameB === undefined) ||
			(nameA !== undefined &&
				!sameHeldTexts(
					appCodes(ctx),
					sourceCode(ctx),
					"case-list-sort-label",
					nameA,
					nameB,
				))
		)
			return "schema:SortElement.display";
		const index = reading.sort.kept[position] as number;
		const numeric = reading.sort.numeric.get(index);
		if (numeric !== undefined && other.type !== numeric)
			return "schema:SortElement.type";
		if (reading.sort.textual.has(index) && numericWord(other.type))
			return "schema:SortElement.type";
		// A date comparison over a property whose type is not of the date class HQ's build writes as
		// it writes a text one (`detail_screen.py::FormattedDetailColumn.sort_node` maps `date` and
		// `plain` to `string`), and the first publish writes Nova's word for it: the stored word
		// alone is new.
		if (element.type === "date" && other.type === "plain")
			sameState(
				ctx,
				ORDER_CLAIMS.typeDerived.entry,
				`${reading.short.pointer}/sort_elements/${index}/type`,
				"list-settings-respelled",
			);
	}
	return undefined;
}

function caseListPlace(
	module: DraftModule,
	kind: "case-list" | "case-detail" = "case-list",
): HqPlace {
	return {
		kind,
		menu: module.index,
		name: module.place.kind === "menu" ? module.place.name : "",
	};
}

/**
 * The control that prints each expression slot of a menu's details at the level the reading
 * held it (`expressions/printLevel.ts`): a calculated column's expression and the list's filter,
 * each only while the document holds the tree the expression stage stored for it. The search's
 * owner exclusion, which the filter writes as a clause of its own, is the search's slot, held in
 * `search_config`; its clause in the filter prints as an export prints it, since nothing reads
 * that clause as a slot of its own.
 */
function heldListLevels(
	ctx: ReadContext,
	mod: Module,
	columns: ReadonlyMap<string, Column>,
	movedAnswers: ReadonlySet<Uuid>,
	otherScreen: ReadonlySet<number>,
): CaseListRewrites {
	const held = new Map<string, { tree: Expression; level: PrintLevel }>();
	const registrations = ctx.pending.list();
	for (const index of ctx.pending.of("module", mod.uuid)) {
		if (otherScreen.has(index)) continue;
		const ref = (registrations[index] as PendingExpression).ref;
		const { expression, level } = ctx.pending.outcome(index);
		if (expression === undefined || level === undefined) continue;
		const member =
			"member" in ref && "rowUuid" in ref.member
				? `${ref.member.columnUuid}/${ref.member.rowUuid}`
				: "member" in ref && "columnUuid" in ref.member
					? "branch" in ref.member && ref.member.branch === "search-result"
						? `${ref.member.columnUuid}/search-result`
						: ref.member.columnUuid
					: "member" in ref && "sortUuid" in ref.member
						? ref.member.sortUuid
						: "member" in ref && "tabUuid" in ref.member
							? ref.member.tabUuid
							: undefined;
		held.set(member === undefined ? ref.slot : `${ref.slot}/${member}`, {
			tree: expression,
			level,
		});
	}
	if (held.size === 0) return {};
	const sorts = new Map(
		mod.caseListConfig?.calculatedSorts?.map((rule) => [rule.uuid, rule]),
	);
	const tabs = new Map(
		mod.caseListConfig?.detailTabs?.map((tab) => [tab.uuid, tab]),
	);
	const conditions = new Map<string, Expression>();
	for (const column of columns.values()) {
		if (column.kind !== "id-mapping" && column.kind !== "image-map") continue;
		for (const row of column.mapping)
			if (row.uuid && row.when)
				conditions.set(`${column.uuid}/${row.uuid}`, row.when);
	}
	const at = (key: string, tree: Expression | undefined) => {
		const one = held.get(key);
		return one !== undefined && tree !== undefined && sameJson(tree, one.tree)
			? one.level
			: undefined;
	};
	return {
		mapping: (uuid, rowUuid) => {
			const when = conditions.get(`${uuid}/${rowUuid}`);
			return levelControl(
				at(`case_list_mapping_condition/${uuid}/${rowUuid}`, when),
			);
		},
		sort: (uuid) => {
			const rule = sorts.get(uuid);
			return levelControl(
				at(`case_list_sort_expression/${uuid}`, rule?.expression),
			);
		},
		column: (columnUuid, branch) => {
			const column = columns.get(columnUuid);
			if (column?.kind !== "calculated") return undefined;
			// Only canonicalSearchAnswerColumn can move a single formula
			// between these slots. A genuine two-formula column keeps each
			// slot's own spelling, even when the expressions happen to agree.
			const result = branch === "search-result";
			const fromResult = movedAnswers.has(column.uuid) ? !result : result;
			const key = `case_list_column_expression/${columnUuid}`;
			return levelControl(
				at(
					fromResult ? `${key}/search-result` : key,
					result
						? column.searchResultCalculation?.expression
						: column.expression,
				),
			);
		},
		filter: () =>
			levelControl(at("case_list_filter", mod.caseListConfig?.filter)),
		tab: (uuid) =>
			levelControl(
				at(
					`case_detail_tab_condition/${uuid}`,
					tabs.get(uuid)?.displayCondition,
				),
			),
		tabFilter: (uuid) => {
			const rows = tabs.get(uuid)?.rowSource;
			return levelControl(
				at(
					`case_detail_tab_filter/${uuid}`,
					rows?.kind === "children" ? rows.condition : undefined,
				),
			);
		},
		contextLine: () =>
			levelControl(
				at(
					"case_form_context_line",
					caseContextLine(mod.caseListConfig?.contextAboveForm),
				),
			),
	};
}

/** The difference between one menu's stored details and the projection's, as a surface key.
 *  Each expression slot prints at the level the reading held it (`heldListLevels`), so a slot
 *  held with a rewrite withheld is compared as its source spells it, and the reading records
 *  the rewrite. */
function listDifference(
	ctx: ReadContext,
	doc: BlueprintDoc,
	mod: Module,
	inputs: ReadProjectionInputs,
	columns: ReadonlyMap<string, Column>,
	reading: CaseListReading,
	movedAnswers: ReadonlySet<Uuid>,
	separate: { short: ReadonlySet<number>; long: ReadonlySet<number> },
	ownerRefused: DraftModule | undefined,
): string | undefined {
	const project = (otherScreen: ReadonlySet<number>) =>
		projectCaseListForHq(
			mod,
			withReadTexts(doc, ctx.translations),
			inputs.assets,
			inputs.lookupNaming,
			undefined,
			heldListLevels(ctx, mod, columns, movedAnswers, otherScreen),
			undefined,
			(uuid) =>
				ctx.draft.modules.find((menu) => menu.uuid === uuid)?.uniqueId ??
				String(uuid),
		).caseDetails;
	// Both screens print the same column. Only distinct original spellings
	// need a second projection with their own withheld rewrites.
	const results = project(separate.long);
	const details = separate.short.size ? project(separate.short) : results;
	const pair = {
		short: printed(results.short) as JsonObject,
		long: printed(details.long) as JsonObject,
	};
	const codes = appCodes(ctx);
	if (
		mod.caseListConfig?.deviceLookup?.resultHeading !== undefined &&
		!sameHeldTexts(
			codes,
			sourceCode(ctx),
			"case-list-lookup-result-heading",
			reading.short.peek("lookup_field_header"),
			pair.short.lookup_field_header,
		)
	)
		return "schema:Detail.lookup_field_header";
	const handed = handedOffListSlots(ctx, reading);
	// A column an inert row dropped is written by no build.
	const kept = (detail: unknown, dropped: ReadonlySet<number>) =>
		(Array.isArray(detail) ? detail : []).flatMap((column, index) =>
			isJsonObject(column) && !dropped.has(index) ? [{ column, index }] : [],
		);
	// An image map's paths compare as the files they name (`keptMediaPaths`).
	const asPrinted = (column: JsonObject): JsonObject =>
		(column.format !== "enum-image" && column.format !== "clickable-icon") ||
		!Array.isArray(column.enum)
			? column
			: {
					...column,
					enum: column.enum.map((item: unknown) =>
						isJsonObject(item)
							? { ...item, value: keptMediaPaths(ctx, item.value) }
							: item,
					),
				};
	const shortStored = kept(
		reading.short.peek("columns"),
		reading.dropped.short,
	).map(({ column, index }) => ({ column: asPrinted(column), index }));
	const longStored = kept(
		reading.long.peek("columns"),
		reading.dropped.long,
	).map(({ column, index }) => ({ column: asPrinted(column), index }));
	const storedTabs = objects(reading.long.peek("tabs"));
	const projectedTabs = objects(pair.long.tabs);
	if (storedTabs.length !== projectedTabs.length) return "schema:Detail.tabs";
	for (const [i, tab] of storedTabs.entries()) {
		const projected = projectedTabs[i];
		if (
			!projected ||
			!sameHeldTexts(
				codes,
				sourceCode(ctx),
				"case-detail-tab-title",
				tab.header,
				projected.header,
			)
		)
			return "schema:DetailTab.header";
		if (
			longStored[Number(projected.starting_index)]?.index !== tab.starting_index
		)
			return "schema:DetailTab.starting_index";
		if (Boolean(tab.has_nodeset) !== Boolean(projected.has_nodeset))
			return "schema:DetailTab.has_nodeset";
		if (tab.has_nodeset) {
			const custom = typeof tab.nodeset === "string" && tab.nodeset !== "";
			if (!custom && tab.nodeset_case_type !== projected.nodeset_case_type)
				return "schema:DetailTab.nodeset_case_type";
			const key = custom ? "nodeset" : "nodeset_filter";
			const original = tab[key],
				next = projected[key],
				owner = mod.caseListConfig?.detailTabs?.[i];
			if (
				(original || next) &&
				(!owner ||
					typeof original !== "string" ||
					typeof next !== "string" ||
					!sameSlotText(
						doc,
						{
							entity: "module",
							uuid: mod.uuid,
							slot: custom ? "case_detail_tab_rows" : "case_detail_tab_filter",
							member: { tabUuid: owner.uuid },
						},
						original,
						next,
					))
			)
				return `schema:DetailTab.${key}`;
		}
		const stored = typeof tab.relevant === "string" ? tab.relevant : "";
		const printed =
			typeof projected.relevant === "string" ? projected.relevant : "";
		if ((stored || printed) && !sameXPathText(stored, printed))
			return "schema:DetailTab.relevant";
	}
	const shortOurs = objects(pair.short.columns);
	const longOurs = objects(pair.long.columns);
	const tile = mod.caseListConfig?.tile !== undefined;
	if (longStored.length !== longOurs.length) return "schema:Detail.columns";
	// The join can put a field at different positions on each screen.
	// Resolve those positions once, including when a listing owns the fields.
	const byLong = new Map<number, number>();
	const byShort = new Map<number, number>();
	for (const [joined, field] of reading.joined.columns.entries()) {
		if (field.long !== undefined) byLong.set(field.long, joined);
		if (field.short !== undefined) byShort.set(field.short, joined);
	}
	for (const [position, { column, index }] of longStored.entries()) {
		const joined = byLong.get(index) ?? -1;
		const held = columns.get(reading.uuids[joined]);
		const branch =
			held?.kind === "calculated" ? held.searchResultDetail : undefined;
		const parsed = reading.joined.columns[joined]?.proposal.resultDetailText;
		const fixedText =
			branch &&
			"text" in branch &&
			parsed &&
			"inputName" in parsed &&
			branch.text === parsed.prefix + parsed.suffix
				? branch.text
				: undefined;
		const key = columnDifference(
			codes,
			sourceCode(ctx),
			column,
			longOurs[position] as JsonObject,
			mod.caseListConfig?.detailTile !== undefined,
			"long",
			handed.long.has(index),
			mod.caseListConfig?.optimizations === true,
			{
				fixedText,
				roster:
					held?.kind === "calculated" && held.searchResultCalculation
						? "results"
						: undefined,
			},
		);
		if (key !== undefined) return key;
	}
	// The short detail: the stored columns, then the hidden columns a sort element added.
	const carriers = reading.joined.columns.filter(
		(column) => column.carrier === true || column.sortField === true,
	).length;
	const written = tile ? shortStored.length : shortStored.length + carriers;
	if (
		shortOurs.length !== written &&
		!(shortStored.length === 0 && shortOurs.length <= 1)
	)
		return "schema:Detail.columns";
	for (const [position, { column, index }] of shortStored.entries()) {
		const joined = byShort.get(index) ?? -1;
		const held = columns.get(reading.uuids[joined]);
		const key = columnDifference(
			codes,
			sourceCode(ctx),
			column,
			shortOurs[position] as JsonObject,
			tile && !mod.caseListConfig?.tile?.namedSlots,
			"short",
			handed.short.has(index),
			mod.caseListConfig?.optimizations === true,
			held?.kind === "calculated" && held.searchResultCalculation
				? { roster: "results" }
				: undefined,
		);
		if (key !== undefined) return key;
	}
	if (mod.caseListConfig?.tile?.namedSlots) {
		for (const [i, stored] of shortStored.entries()) {
			const slot = shortOurs[i]?.case_tile_field;
			if (slot && slot !== stored.column.case_tile_field)
				return "schema:DetailColumn.case_tile_field";
		}
	}
	const sortKey = sortDifference(
		ctx,
		reading,
		objects(reading.short.peek("sort_elements")),
		objects(pair.short.sort_elements),
		{ stored: reading.short.peek("columns"), ours: pair.short.columns },
		handed.short,
		handed.sorts,
	);
	if (sortKey !== undefined) return sortKey;
	// The owner clause of an exclusion the reading refused is that refusal's: Nova's print writes
	// no clause for it, so the rest of the stored filter is what the list compares.
	const filterAsStored = reading.short.peek("filter");
	const storedFilter =
		ownerRefused !== undefined && typeof filterAsStored === "string"
			? listFilterWithoutOwnerClause(ownerRefused, filterAsStored)
			: filterAsStored;
	const ourFilter = pair.short.filter;
	const blank = (value: unknown) =>
		value === null || value === undefined || value === "";
	// A filter whose expression was handed to project data prints no tree of the source's, so the
	// filter is project data's finding, never the list's.
	if (!handed.filter) {
		if (blank(storedFilter) !== blank(ourFilter)) return "schema:Detail.filter";
		if (
			!blank(storedFilter) &&
			!sameXPathText(
				filterAsBuilt(String(storedFilter)),
				filterAsBuilt(String(ourFilter)),
			)
		)
			return "schema:Detail.filter";
	}
	// `false` is the off switch HQ's Case List page writes on every save of a short detail, which
	// every reader tests by truth (`details.ts`, `detail-persistence-switches-false`).
	const off = (value: unknown) => blank(value) || value === false;
	if (
		!sameJson(
			reading.long.peek("case_tile_template") || null,
			pair.long.case_tile_template || null,
		)
	)
		return "schema:Detail.case_tile_template";
	for (const key of [
		"case_tile_template",
		"persist_tile_on_forms",
		"persistent_case_tile_from_module",
		"pull_down_tile",
	] as const) {
		const stored = reading.short.peek(key);
		// A source menu with no tile is a setting no build reads, dropped as inert.
		const a =
			key === "persistent_case_tile_from_module" &&
			dormantFormContextSource(ctx, stored)
				? null
				: stored;
		const b = pair.short[key];
		// Another menu's tile expanded above the forms: Nova switches this menu's persistence on
		// beside it, which builds the same (`details.ts::persistHeldByExternalPullDown`); a stored
		// one switched off is respelled, recorded where the reading took the pull-down.
		const respelledSwitch =
			key === "persist_tile_on_forms" &&
			off(a) &&
			b === true &&
			pair.short.pull_down_tile === true &&
			!!pair.short.persistent_case_tile_from_module;
		if ((a ?? null) !== (b ?? null) && !(off(a) && off(b)) && !respelledSwitch)
			return `schema:Detail.${key}`;
	}
	if (caseContextLine(mod.caseListConfig?.contextAboveForm)) {
		if (pair.short.persist_case_context !== true)
			return "schema:Detail.persist_case_context";
		const source =
			reading.short.peek("persistent_case_context_xml") ?? "case_name";
		if (
			typeof source !== "string" ||
			typeof pair.short.persistent_case_context_xml !== "string" ||
			!sameXPathText(source, pair.short.persistent_case_context_xml)
		)
			return "schema:Detail.persistent_case_context_xml";
	}
	const groupA = reading.short.peek("case_tile_group");
	const groupB = pair.short.case_tile_group;
	const identifier = (group: unknown) =>
		isJsonObject(group) &&
		typeof group.index_identifier === "string" &&
		group.index_identifier !== ""
			? [
					parseTileGroupSourceIdentifier(group.index_identifier) ??
						group.index_identifier,
					group.header_rows,
				]
			: null;
	if (!sameJson(identifier(groupA), identifier(groupB)))
		return "schema:Detail.case_tile_group";
	if (mod.caseListConfig?.selection !== undefined) {
		if (pair.short.multi_select !== true) return "schema:Detail.multi_select";
		const stored = reading.short.peek("max_select_value");
		const ours = pair.short.max_select_value;
		if ((stored === -1 ? 100 : stored) !== ours)
			return "schema:Detail.max_select_value";
	}
	return undefined;
}

/**
 * The catalog's type for each property an `int` or `double` sort element orders by where no writer
 * types it: Nova derives the comparator from the property's type (`caseListOrder.ts`), so the
 * property is declared `int` or `decimal`. A property the writers type keeps their type, and the
 * comparison judges the element.
 */
function declareNumericSorts(
	doc: BlueprintDoc,
	caseType: string,
	reading: CaseListReading,
	withdrawn: ReadonlySet<string>,
): BlueprintDoc {
	const untyped = numericSortDeclarations(doc, caseType, reading).filter(
		([owner, property]) => !withdrawn.has(JSON.stringify([owner, property])),
	);
	if (untyped.length === 0) return doc;
	return withCandidate(doc, (draft) => {
		for (const [owner, property, dataType] of untyped) {
			const declared = draft.caseTypes
				?.find((one) => one.name === owner)
				?.properties.find((one) => one.name === property);
			if (declared !== undefined) declared.data_type = dataType;
		}
	});
}

/** The case type and property a calculated column's expression reads where it is that one read
 *  alone, on the menu's case or on a case a relation reaches. */
function calculatedRead(
	doc: BlueprintDoc,
	caseType: string,
	expression: Expression,
): [string, string] | undefined {
	if (expression.kind !== "term" || expression.term.kind !== "prop")
		return undefined;
	const { property, via } = expression.term;
	const destination = resolveRelationDestination(
		via,
		caseType,
		effectiveCaseTypes(doc),
	);
	return destination.ok ? [destination.caseType, property] : undefined;
}

/** The case type and property a property field reads: the menu's own, or, for a field of
 *  indices and a property, the type the walk of a column of the menu over that field reaches. */
function fieldOwnerRead(
	doc: BlueprintDoc,
	caseType: string,
	field: string,
): [string, string] | undefined {
	if (!field.includes("/")) return [caseType, field];
	for (const mod of Object.values(doc.modules))
		for (const column of mod.caseListConfig?.columns ?? []) {
			if (column.kind === "calculated" || mod.caseType !== caseType) continue;
			if (columnFieldText(column) !== field) continue;
			const owner = columnPropertyCaseType(
				column,
				caseType,
				doc.caseTypes ?? [],
			);
			return owner === undefined ? undefined : [owner, column.field];
		}
	return undefined;
}

/** Each property a menu's `int` or `double` sort element orders by that `doc`'s writers give no
 *  type, with its case type and the type the element declares: a property element's own, or the
 *  one property a calculated column the element lands on reads alone, since Nova derives the
 *  comparator from the property's type (`caseListOrder.ts`, rule 8). */
function numericSortDeclarations(
	doc: BlueprintDoc,
	caseType: string,
	reading: CaseListReading,
): [string, string, CasePropertyDataType][] {
	if (reading.sort.numeric.size === 0) return [];
	const stored = objects(reading.short.peek("sort_elements"));
	const columns = doc.modules[reading.module.uuid]?.caseListConfig?.columns;
	const calculations = new Map<number, Expression>();
	for (const column of columns ?? []) {
		if (column.kind !== "calculated" || !column.sort) continue;
		const index = reading.sort.kept[column.sort.priority];
		if (index !== undefined && !calculations.has(index))
			calculations.set(index, column.expression);
	}
	const wanted = new Map<string, [string, string, CasePropertyDataType]>();
	for (const [index, type] of reading.sort.numeric) {
		const field = stored[index]?.field;
		if (typeof field !== "string") continue;
		const dataType = type === "int" ? "int" : "decimal";
		let read: [string, string] | undefined;
		if (CALCULATED_FIELD.test(field)) {
			const expression = calculations.get(index);
			if (expression) read = calculatedRead(doc, caseType, expression);
		} else read = fieldOwnerRead(doc, caseType, renamedField(field));
		if (read === undefined || isStandardCaseListProperty(read[1])) continue;
		wanted.set(`${read[0]}\u0000${read[1]}`, [read[0], read[1], dataType]);
	}
	if (wanted.size === 0) return [];
	const typed = effectiveCaseTypes(doc);
	return [...wanted.values()].filter(
		([owner, property]) =>
			casePropertyIn(typed, owner, property)?.data_type === undefined,
	);
}

type CaseListPatch = Parameters<typeof withCandidate>[1];

/** Each phase reads one settled document. Patch all independent menus
 * together so the next phase can also derive its app-wide facts once. */
function applyListPatches(
	doc: BlueprintDoc,
	patches: readonly (CaseListPatch | undefined)[],
): BlueprintDoc {
	if (!patches.some(Boolean)) return doc;
	return withCandidate(doc, (draft) => {
		for (const patch of patches) patch?.(draft);
	});
}

/**
 * Drop the one rule its menu's list read, where that rule is the one a list with no rule
 * writes (`order.ts::implicitRuleColumn`) and the stored element compares no number and no date:
 * the list with no rule prints the stored element, and the reader returns it
 * (`implicit-order-rule-is-absent`). A stored `date` element is the rule's own, which the list
 * with no rule never writes.
 */
function withoutImplicitRule(
	ctx: ReadContext,
	doc: BlueprintDoc,
	reading: CaseListReading,
	inputs: ReadProjectionInputs,
): CaseListPatch | undefined {
	const moduleUuid = reading.module.uuid;
	const rule = readImplicitRule(ctx, doc, moduleUuid, inputs);
	if (rule === undefined) return;
	return (draft) => {
		const one = draft.modules[moduleUuid]?.caseListConfig?.columns.find(
			(candidate) => candidate.uuid === rule.column,
		);
		if (one !== undefined) delete one.sort;
	};
}

/**
 * Each data tab of a menu's case detail whose stored `nodeset_case_type` names a type no basic form
 * of a menu of the list's case type adds as a child case, a type CommCare HQ's Case Detail page
 * clears at its next save (`hqOfferedChildTypes.ts`) and Nova's gate refuses: a finding at the key,
 * read over the bound document, whose case operations say which forms add which children.
 */
function refuseTabChildTypesNoFormAdds(
	ctx: ReadContext,
	doc: BlueprintDoc,
	caseType: string,
	long: JsonCursor,
): void {
	const tabs = long.peek("tabs");
	if (!Array.isArray(tabs)) return;
	let offered: ReadonlySet<string> | undefined;
	tabs.forEach((tab, index) => {
		if (!isJsonObject(tab) || tab.has_nodeset !== true) return;
		const child = tab.nodeset_case_type;
		if (typeof child !== "string" || child === "") return;
		offered ??= hqOfferedChildCaseTypes(doc, caseType);
		if (offered.has(child)) return;
		ctx.accounting.findingAt(
			DETAIL_CLAIMS.tabChildTypeNotAdded,
			long.place,
			`${long.pointer}/tabs/${index}/nodeset_case_type`,
		);
	});
}

/**
 * After the binding: each menu's case list accepted where the projection writes its stored details
 * back. A difference no row names is `unrecognized` at the list, under its surface key. The
 * declarations made before binding are taken back first, so each is made again only where the
 * bound document's writers, a Hidden Value's among them, still give the property no type.
 */
/**
 * Each calculated lookup value's saved spelling as the publish leaves it in CommCare HQ. Nova
 * writes the saved spelling as the value's protocol text only while its own print of the value
 * is that text (`deviceLookup.ts::deviceLookupArgumentRows`), and its own print otherwise: where
 * the publish prints the value otherwise (a rewrite the reading withheld and recorded),
 * CommCare HQ holds Nova's print afterwards. A
 * spelling that is Nova's print byte for byte says nothing the value does not, so the reading
 * holds a spelling only where it is another spelling of Nova's print, as for a fixed or a worker
 * value (`details.ts::textDeviceLookup`): a value Nova wrote reads back with none, and the
 * document is the one its own re-read gives.
 */
function lookupValueSpellingsAsPrinted(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	naming: LookupWireNaming | undefined,
): CaseListPatch | undefined {
	const lookup = doc.modules[moduleUuid]?.caseListConfig?.deviceLookup;
	if (
		!lookup?.extras.some(
			(extra) => "formula" in extra && extra.savedSpelling !== undefined,
		)
	)
		return;
	const expressions = moduleExpressionContexts(doc, moduleUuid, naming);
	const datumId = caseListStepDatumId(doc, moduleUuid, "chainId");
	/** The values whose saved spelling the publish does not keep. */
	const printed = new Set<Uuid>();
	for (const extra of lookup.extras) {
		if (!("formula" in extra) || extra.savedSpelling === undefined) continue;
		const text = serializeWire(
			deviceLookupExtraFormulaWire(
				extra.formula,
				extra.uuid,
				expressions,
				"hq-json",
				naming,
				datumId,
			),
			{ target: "hq-json", interpolation: "none" },
		).text;
		if (
			extra.savedSpelling === text ||
			!sameXPathText(extra.savedSpelling, text)
		)
			printed.add(extra.uuid);
	}
	if (printed.size === 0) return;
	return (draft) => {
		for (const extra of draft.modules[moduleUuid]?.caseListConfig?.deviceLookup
			?.extras ?? [])
			if ("formula" in extra && printed.has(extra.uuid))
				delete extra.savedSpelling;
	};
}

/**
 * The canonical row `lookup-value-spellings-nova-prints`: a calculated lookup value holding a
 * saved spelling the publish does not keep (Nova's print byte for byte, or no spelling of it),
 * and the same value with none. Nova writes the saved spelling only where it is another
 * spelling of its print, and its print otherwise (`deviceLookup.ts::deviceLookupArgumentRows`),
 * so both print one `lookup_extras` row, and the reader returns the value with none, as its
 * reading does (`lookupValueSpellingsAsPrinted`).
 */
export function lookupValueSpellingsNovaPrints(
	doc: BlueprintDoc,
): BlueprintDoc {
	return applyListPatches(
		doc,
		doc.moduleOrder.map((uuid) =>
			lookupValueSpellingsAsPrinted(doc, uuid, undefined),
		),
	);
}

export function lookupResultFormulasAsKeys(doc: BlueprintDoc): BlueprintDoc {
	const keys = new Map<Uuid, LookupResultKey>();
	for (const moduleUuid of doc.moduleOrder) {
		const lookup = doc.modules[moduleUuid]?.caseListConfig?.deviceLookup;
		if (
			lookup?.resultFormula === undefined ||
			lookup.resultHeading === undefined
		)
			continue;
		const printed = hqXPathText(
			hqXPath(
				deviceLookupResultFormulaWire(
					lookup.resultFormula,
					moduleExpressionContexts(doc, moduleUuid, undefined),
					"hq-json",
					undefined,
					caseListStepDatumId(doc, moduleUuid, "chainId"),
				),
			),
		);
		const key = lookupResultKey(printed);
		if (key !== undefined) keys.set(moduleUuid, key);
	}
	if (keys.size === 0) return doc;
	return withCandidate(doc, (draft) => {
		for (const [moduleUuid, key] of keys) {
			const lookup = draft.modules[moduleUuid]?.caseListConfig?.deviceLookup;
			if (lookup === undefined) continue;
			delete lookup.resultFormula;
			if (key.resultProperty !== undefined)
				lookup.resultProperty = key.resultProperty;
			if (key.resultKeyAffixes !== undefined)
				lookup.resultKeyAffixes = key.resultKeyAffixes;
		}
	});
}

export function settleCaseLists(ctx: ReadContext, app: DraftApp): void {
	if (ctx.doc === undefined) return;
	// Settling individual fields and sorts does not change the selections
	// that open a layout. Build one route index for the whole read.
	const placementAvailable = searchResultPlacementCheck(ctx.doc);
	const { expandedWithoutSearch, borrowedTiles } = formSearchPlacements(
		ctx.doc,
	);
	const lists: CaseListReading[] = [];
	const early = EARLY_SORT_DECLARATIONS.get(ctx) ?? [];
	// Case Management can withdraw either a sort's own hint or a previous
	// publish's declaration on a cycle of copies. Keep its comparison on the
	// column without reintroducing the type that contradicted the forms.
	const withdrawn = new Set<string>();
	for (const type of app.caseTypes ?? [])
		for (const property of type.properties)
			if (property.data_type !== undefined)
				withdrawn.add(JSON.stringify([type.name, property.name]));
	for (const type of ctx.doc.caseTypes ?? [])
		for (const property of type.properties)
			if (property.data_type !== undefined)
				withdrawn.delete(JSON.stringify([type.name, property.name]));
	if (early.length > 0)
		ctx.doc = withCandidate(ctx.doc, (draft) => {
			for (const { caseType, property, dataType } of early) {
				const declared = draft.caseTypes
					?.find((one) => one.name === caseType)
					?.properties.find((one) => one.name === property);
				if (declared?.data_type === dataType) delete declared.data_type;
			}
		});
	for (const module of app.modules) {
		const reading = caseListReadings(ctx).get(module.uuid);
		// A menu listing another menu's forms still owns both details and
		// their sort rules. Only the source carries the type after binding.
		const caseType = menuWithInheritedCaseSettings(
			ctx.doc,
			module.uuid,
		)?.caseType;
		if (reading === undefined || caseType === undefined || !reading.whole)
			continue;
		ctx.doc = declareNumericSorts(ctx.doc, caseType, reading, withdrawn);
		lists.push(reading);
	}
	if (!lists.length) return;
	const typed = ctx.doc;
	const inputs = readProjectionInputs(ctx);
	// A native comparison can keep a rule explicit. Whether that rule
	// survives in turn decides where a Search answer can be evaluated.
	const compared = applyListPatches(
		typed,
		lists.map(({ module, sort }) =>
			retainSortComparisons(
				typed,
				module.uuid,
				sort,
				inputs.assets !== undefined,
				inputs.lookupNaming,
			),
		),
	);
	const ordered = applyListPatches(
		compared,
		lists.flatMap((reading) => [
			withoutImplicitRule(ctx, compared, reading, inputs),
			lookupValueSpellingsAsPrinted(
				compared,
				reading.module.uuid,
				inputs.lookupNaming,
			),
		]),
	);
	const moved = new Map<Uuid, Set<Uuid>>();
	const fields = applyListPatches(
		ordered,
		lists.flatMap((reading) => {
			const uuid = reading.module.uuid;
			const answers = new Set<Uuid>();
			moved.set(uuid, answers);
			// Standalone text and inline results occupy different routes.
			// An own-property marker excludes ordinary answer conversion.
			return [
				settleSearchResultDetailColumns(
					ordered,
					uuid,
					reading,
					expandedWithoutSearch.has(uuid),
				),
				settleSearchAnswerColumns(ordered, uuid, answers),
				settleInlineResultPropertyColumns(
					ordered,
					uuid,
					reading,
					placementAvailable,
				),
			];
		}),
	);
	const plans = new Map<Uuid, CalculationSortPlan>();
	const failed = new Set<Uuid>();
	const groups: CaseListPatch[] = [];
	for (const reading of lists) {
		const { uuid } = reading.module;
		try {
			const plan = planCalculationSorts(fields, reading, inputs);
			if (!plan) continue;
			plans.set(uuid, plan);
			if (!plan.groups.size) continue;
			groups.push((draft) => {
				for (const column of draft.modules[uuid]?.caseListConfig?.columns ??
					[]) {
					const group = plan.groups.get(column.uuid);
					if (column.kind === "calculated" && group !== undefined)
						column.separateSortGroup = group;
				}
			});
		} catch (error) {
			rethrowWorkStop(error);
			failed.add(uuid);
			const place = caseListPlace(reading.module);
			ctx.accounting.defect(
				place,
				"schema:Module.case_details",
				readerDefect.emissionThrew(place, "projectCaseListForHq"),
			);
		}
	}
	ctx.doc = applyListPatches(fields, groups);
	const doc = ctx.doc;
	for (const reading of lists) {
		const { module } = reading;
		const route = menuWithInheritedCaseSettings(doc, module.uuid);
		if (route?.caseType !== undefined)
			refuseTabChildTypesNoFormAdds(ctx, doc, route.caseType, reading.long);
		const missingExpandedQuery = expandedWithoutSearch.has(module.uuid);
		const columns = new Map<string, Column>(
			doc.modules[module.uuid]?.caseListConfig?.columns.map((column) => [
				column.uuid,
				column,
			]),
		);
		const separate = { short: new Set<number>(), long: new Set<number>() };
		// Evaluate the source before any first-publish rewrite. HQ joins
		// the sort by the exact saved field, even on two columns whose
		// calculations will print identically after a guard is added.
		const slots = route?.caseListConfig?.tile?.namedSlots;
		const named = slots && new Set(Object.values(slots));
		if (named && reading.sort.namedTileSorts)
			for (const index of reading.sort.namedTileSorts)
				named.add(reading.uuids[index]);
		const borrowed =
			borrowedTiles.has(module.uuid) && route?.caseListConfig
				? borrowedTileFields(route.caseListConfig, named)
				: undefined;
		for (const [index, joined] of reading.joined.columns.entries()) {
			const column = columns.get(reading.uuids[index]);
			// A later selection can suppress confirmation without suppressing
			// the list. An expansion can open Details alone. A shared column
			// therefore needs a separate verdict at each physical field.
			const missingQuery = (screen: "short" | "long") =>
				route &&
				column?.kind === "calculated" &&
				(!placementAvailable(route, column, named, screen) ||
					(screen === "short" && borrowed?.answers.has(column.uuid)) ||
					(screen === "long" &&
						missingExpandedQuery &&
						expandedColumnReadsSearch(column)));
			if (!joined.resultSources) {
				if (column?.kind !== "calculated" || column.inlineResultProperty)
					continue;
				for (const screen of ["short", "long"] as const) {
					const position = joined[screen];
					if (position === undefined || !missingQuery(screen)) continue;
					const site = reading[screen];
					ctx.accounting.findingAt(
						COLUMN_CLAIMS.missingQuery,
						site.place,
						`${site.pointer}/columns/${position}/field`,
						{
							name: column.header,
							reason: "search-result-calculation-placement",
						},
					);
				}
				continue;
			}
			const { result, detail, ordinary } = joined.resultSources;
			const tree = ctx.pending.outcome(result).expression;
			if (
				tree === undefined ||
				(ordinary !== undefined &&
					ctx.pending.outcome(ordinary).expression === undefined)
			)
				continue;
			const calculation =
				column?.kind === "calculated" && column.searchResultCalculation
					? column
					: undefined;
			const placement =
				route && calculation && searchResultPlacement(route, calculation);
			const unavailable =
				placement &&
				calculation &&
				!searchResultCalculationCanRun(placement, calculation);
			// An unsupported layout is not evidence of a missing instance.
			// On a local list Core selects the Results arm. A fixed test
			// inside that arm can still keep the read unreachable.
			const skipsQuery =
				placement?.resultRoute === "may-skip-search" &&
				readsSearchInstance(tree);
			function claim(site: JsonCursor) {
				const screen = site.place.kind === "case-detail" ? "long" : "short";
				if (skipsQuery || missingQuery(screen))
					site.refuse("field", COLUMN_CLAIMS.missingQuery, {
						name: column?.header,
						reason: "search-result-calculation-placement",
					});
				else if (unavailable)
					site.refuse("field", COLUMN_CLAIMS.unavailableCalculation, {
						reason: "search-result-calculation-placement",
					});
				else
					site.take("field", COLUMN_CLAIMS.searchResultCalculation, String)
						.value;
			}
			if (detail !== undefined) {
				const site = ctx.pending.site(detail).at;
				if (
					!("json" in site) ||
					!sameJson(tree, ctx.pending.outcome(detail).expression)
				)
					continue;
				separate.short.add(result);
				separate.long.add(detail);
				claim(site.json);
			}
			claim(joined.proposal.json);
			// A search-only calculation shown on both details: the other detail's field.
			const other = ctx.pending.site(result).alsoAt;
			if (other) claim(other.json);
		}

		const mod = doc.modules[module.uuid];
		if (mod === undefined || route === undefined) continue;
		const place = caseListPlace(module);
		for (const [index, joined] of reading.joined.columns.entries()) {
			const column = columns.get(reading.uuids[index]);
			if (column?.kind !== "image-map" || column.entryPointUuid === undefined)
				continue;
			const issue = listIconActionIssue(doc, route, column);
			if (issue) {
				const site = joined.proposal.json;
				// The bound destination decides the whole action, including the icon mapping.
				ctx.accounting.findingAt(
					COLUMN_CLAIMS.clickableIconUnavailable,
					site.place,
					site.pointer,
					{ name: String(site.peek("endpoint_action_id")) },
				);
			}
		}
		if (failed.has(module.uuid)) continue;
		let difference: string | undefined;
		try {
			plans.get(module.uuid)?.verify(ctx, doc);
			difference = listDifference(
				ctx,
				doc,
				mod,
				inputs,
				columns,
				reading,
				moved.get(module.uuid) ?? new Set(),
				separate,
				ownerExclusionRefused(ctx, module.uuid) ? module : undefined,
			);
		} catch (error) {
			rethrowWorkStop(error);
			ctx.accounting.defect(
				place,
				"schema:Module.case_details",
				readerDefect.emissionThrew(place, "projectCaseListForHq"),
			);
			continue;
		}
		// A finding at the menu's list or case detail is the difference's cause: what it refused
		// the document does not hold, so the projection writes it back otherwise.
		if (
			difference !== undefined &&
			!ctx.accounting.hasFindingAt(place) &&
			!ctx.accounting.hasFindingAt(caseListPlace(module, "case-detail"))
		)
			ctx.accounting.circumstance("unrecognized", place, { name: difference });
	}
}

/** Short includes this native calculation only where the bound case
 * catalog and all entries agree on the primary row that supplies it.
 * A non-text property needs the actual Results projection. For example,
 * the device displays the returned spelling of a date. */
function settleInlineResultPropertyColumns(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	reading: CaseListReading,
	available: ReturnType<typeof searchResultPlacementCheck>,
): CaseListPatch | undefined {
	if (
		!reading.joined.columns.some(
			({ proposal: { column } }) =>
				column.kind === "calculated" && column.inlineResultProperty,
		)
	)
		return;
	const module = menuWithInheritedCaseSettings(doc, moduleUuid);
	if (!module?.caseListConfig || !module.caseType) return;
	const columns = new Map(
		module.caseListConfig.columns.map((column) => [column.uuid, column]),
	);
	let placements: boolean | undefined;
	const projections = new Map<Uuid, string>();
	for (const [index, joined] of reading.joined.columns.entries()) {
		const proposed = joined.proposal.column;
		if (proposed.kind !== "calculated" || !proposed.inlineResultProperty)
			continue;
		const column = columns.get(reading.uuids[index]);
		if (column && !available(module, column, undefined, "short")) {
			joined.proposal.json.refuse("field", COLUMN_CLAIMS.missingQuery, {
				name: column.header,
				reason: "search-result-calculation-placement",
			});
			continue;
		}
		placements ??= inlineResultPropertyPlacementsSupported(doc, module);
		const held =
			placements &&
			column?.kind === "calculated" &&
			inlineResultPropertyReading(doc, module, column);
		if (
			held &&
			column?.kind === "calculated" &&
			column.expression.kind === "term" &&
			column.expression.term.kind === "prop"
		) {
			if (held === "projection")
				projections.set(column.uuid, column.expression.term.property);
			joined.proposal.json.take(
				"field",
				COLUMN_CLAIMS.inlineResultOwnProperty,
				String,
			).value;
		} else
			joined.proposal.json.refuse(
				"field",
				COLUMN_CLAIMS.unavailableCalculation,
				{ reason: "inline-result-text-placement" },
			);
	}
	if (projections.size === 0) return;
	const type = module.caseType;
	const id = prop(type, "case_id");
	return (draft) => {
		for (const column of draft.modules[moduleUuid]?.caseListConfig?.columns ??
			[]) {
			const property = projections.get(column.uuid);
			if (column.kind !== "calculated" || !property) continue;
			delete column.inlineResultProperty;
			column.expression = term(literal(""));
			column.searchResultCalculation = {
				searchOnly: true,
				expression: {
					kind: "project",
					of: {
						kind: "cases",
						source: "search-results",
						where: [eq(id, { ...id, listedCase: true })],
					},
					value: prop(type, property),
				},
			};
		}
	};
}

/**
 * A column over the Search's answers alone, on a menu whose forms read its Search, in the one
 * shape an edit stores (`lib/domain/searchResultDetail.ts::canonicalSearchAnswerColumn`): the
 * Short detail reads such a formula as the search-only calculation, which a sort, a tile or a
 * case list menu item keeps from running. The ordinary slot holds it there and can add a
 * guard inside string(answer).
 */
function settleSearchAnswerColumns(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	moved: Set<Uuid>,
): CaseListPatch | undefined {
	const module = doc.modules[moduleUuid];
	const settled = (module?.caseListConfig?.columns ?? []).flatMap(
		(column, index) => {
			const canonical = module && canonicalSearchAnswerColumn(module, column);
			return canonical === undefined ? [] : [{ index, canonical }];
		},
	);
	if (settled.length === 0) return;
	for (const { canonical } of settled) moved.add(canonical.uuid);
	return (draft) => {
		const config = draft.modules[moduleUuid]?.caseListConfig;
		for (const { index, canonical } of settled)
			if (config) config.columns[index] = structuredClone(canonical);
	};
}

/** Place-bound result expressions are resolved after Search has declared
 * the prompt identities. The literal ordinary branch takes no Search scope. */
function settleSearchResultDetailColumns(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	reading: CaseListReading,
	missingExpandedQuery: boolean,
): CaseListPatch | undefined {
	const module = menuWithInheritedCaseSettings(doc, moduleUuid);
	const config = module?.caseListConfig;
	if (!module || !config) return;
	if (
		!reading.joined.columns.some((joined) => joined.proposal.resultDetailText)
	)
		return;
	const columns = new Map(
		config.columns.map((column) => [column.uuid, column]),
	);
	const byKey = Map.groupBy(config.searchInputs, searchInputRequestKey);
	const branches = new Map<
		Uuid,
		NonNullable<Extract<Column, { kind: "calculated" }>["searchResultDetail"]>
	>();
	for (const [index, joined] of reading.joined.columns.entries()) {
		const source = joined.proposal.resultDetailText;
		if (!source) continue;
		const column = columns.get(reading.uuids[index]);
		let branch:
			| NonNullable<
					Extract<Column, { kind: "calculated" }>["searchResultDetail"]
			  >
			| undefined;
		if ("text" in source) {
			branch = { text: source.text };
		} else {
			const prompts = byKey.get(source.inputName) ?? [];
			if (prompts.length === 0 && source.onList !== true) {
				branch = {
					unboundInputName: source.inputName,
					prefix: source.prefix,
					suffix: source.suffix,
				};
			} else if (prompts.length === 1) {
				branch = {
					inputUuid: prompts[0].uuid,
					prefix: source.prefix,
					suffix: source.suffix,
					...(source.onList && { onList: true }),
					...(source.explicitString && { explicitString: true }),
				};
			}
		}
		const missingQuery =
			column?.kind === "calculated" &&
			branch &&
			!("text" in branch) &&
			((missingExpandedQuery && !("onList" in branch && branch.onList)) ||
				searchResultPlacement(module, column).resultRoute ===
					"may-skip-search");
		if (
			column?.kind === "calculated" &&
			branch &&
			!missingQuery &&
			resolveSearchResultDetailRoute(module, column, branch)
		) {
			joined.proposal.json.take(
				"field",
				"text" in branch
					? COLUMN_CLAIMS.searchResultDetailFixedText
					: "unboundInputName" in branch
						? COLUMN_CLAIMS.searchResultDetailUnbound
						: branch.onList
							? COLUMN_CLAIMS.searchResultList
							: COLUMN_CLAIMS.searchResultDetail,
				String,
			).value;
			branches.set(column.uuid, branch);
		} else {
			// These text proposals already require auto-launch. HQ can build
			// the field even when it omits the Search action or opens these
			// Details above a form without the submitted Search answers.
			joined.proposal.json.refuse(
				"field",
				missingQuery
					? COLUMN_CLAIMS.missingQuery
					: COLUMN_CLAIMS.unavailableCalculation,
				{
					name: column?.header,
					reason: "search-result-calculation-placement",
				},
			);
		}
	}
	if (branches.size === 0) return;
	return (draft) => {
		for (const column of draft.modules[moduleUuid]?.caseListConfig?.columns ??
			[]) {
			const branch = branches.get(column.uuid);
			if (column.kind === "calculated" && branch)
				column.searchResultDetail = branch;
		}
	};
}

/**
 * Whether a menu's owner exclusion was registered and the expression stage held no tree for it:
 * the refusal is the exclusion's finding, and the list filter's owner clause, which Nova writes
 * only for an exclusion it holds, belongs to that refusal.
 */
function ownerExclusionRefused(ctx: ReadContext, moduleUuid: Uuid): boolean {
	const registrations = ctx.pending.list();
	return ctx.pending
		.of("module", moduleUuid)
		.some(
			(index) =>
				registrations[index]?.ref.slot === "excluded_owner_ids" &&
				ctx.pending.outcome(index).expression === undefined,
		);
}

/**
 * The slots of a menu's details whose expression the expression stage handed to project data (a
 * read of a table the catalog lacks): each calculated column's, by its index in each stored
 * detail, a column on both screens at both, and the list filter's. That read is project data's
 * one finding, at the table, and the list holds no tree for the slot, so the slot's own print is
 * no difference of the list's; every other part of the list is compared as it stands.
 */
function handedOffListSlots(
	ctx: ReadContext,
	reading: CaseListReading,
): {
	readonly short: ReadonlySet<number>;
	readonly long: ReadonlySet<number>;
	readonly sorts: ReadonlySet<Uuid>;
	readonly filter: boolean;
} {
	const columns = new Set<Uuid>();
	const sorts = new Set<Uuid>();
	let filter = false;
	const registrations = ctx.pending.list();
	for (const index of ctx.pending.of("module", reading.module.uuid)) {
		const ref = (registrations[index] as PendingExpression).ref;
		if (ref.entity !== "module" || !handedOff(ctx.pending.outcome(index)))
			continue;
		if (ref.slot === "case_list_filter") filter = true;
		else if (ref.slot === "case_list_sort_expression")
			sorts.add(ref.member.sortUuid);
		else if (
			ref.slot === "case_list_column_expression" ||
			ref.slot === "case_list_mapping_condition"
		)
			columns.add(ref.member.columnUuid);
	}
	const short = new Set<number>();
	const long = new Set<number>();
	reading.joined.columns.forEach((column, index) => {
		const uuid = reading.uuids[index];
		if (uuid === undefined || !columns.has(uuid)) return;
		if (column.short !== undefined) short.add(column.short);
		if (column.long !== undefined) long.add(column.long);
	});
	return { short, long, sorts, filter };
}

/** A list filter as HQ's build writes it into the list's nodeset
 *  (`entries.py::EntriesHelper.get_filter_xpath`: `interpolate_xpath` with
 *  `current()` as the case), so a filter stored with HQ's shortcuts, such
 *  as `#user/district`, compares with the read Nova prints for it. */
function filterAsBuilt(text: string): string {
	const built = interpolateHqXPath(text, {
		caseXPath: "current()",
		interpolateDots: true,
	});
	return built.ok ? built.text : text;
}
