import {
	type CasePropertyDataType,
	casePropertyDataTypes,
	TEXT_JOINED_DATA_TYPES,
} from "../casePropertyTypes";
import type { HiddenField } from "../fields";
import { unhandledKindMessage } from "./errors";
import type { CheckError, ScalarHeld, ScalarType } from "./typeChecker";
import {
	type CheckPath,
	type ComparisonKind,
	type Expression,
	isConditionArm,
	isRelationPath,
	type Literal,
	MATCH_MODES,
	type MatchMode,
	restoredCasePosition,
	type SearchInputRef,
	type Term,
} from "./types";
import { type ExpressionSlotName, siteFacts } from "./vocabulary/sites";
import { walkExpression } from "./walk";

export const ANY_TYPE = "_any" as const;

export type ResolvedType = ScalarType;

export const ORDERED_TYPES: ReadonlySet<ResolvedType> = new Set<ResolvedType>([
	"int",
	"decimal",
	"date",
	"datetime",
]);

export const TIME_ORDERING_MESSAGE =
	"A time of day can't be compared with before or after. CommCare compares these as numbers and a time is not one, so the comparison would never be true. A date can be compared this way.";
const MATCH_PROPERTY_TYPES_TEXT_SHAPED: ReadonlySet<ResolvedType> =
	new Set<ResolvedType>(["text", "single_select", "multi_select"]);
const MATCH_PROPERTY_TYPES_FUZZY_DATE: ReadonlySet<ResolvedType> =
	new Set<ResolvedType>([
		"text",
		"single_select",
		"multi_select",
		"date",
		"datetime",
	]);
export const MATCH_PROPERTY_TYPES_BY_MODE: Record<
	MatchMode,
	ReadonlySet<ResolvedType>
> = {
	fuzzy: MATCH_PROPERTY_TYPES_TEXT_SHAPED,
	phonetic: MATCH_PROPERTY_TYPES_TEXT_SHAPED,
	"fuzzy-date": MATCH_PROPERTY_TYPES_FUZZY_DATE,
	"starts-with": MATCH_PROPERTY_TYPES_TEXT_SHAPED,
};

const SEARCH_NUMERIC_MATCH_VALUES: ReadonlySet<ResolvedType> = new Set([
	...MATCH_PROPERTY_TYPES_TEXT_SHAPED,
	"int",
	"decimal",
]);

const SEARCH_FUZZY_MATCH_VALUES: ReadonlySet<ResolvedType> = new Set([
	...SEARCH_NUMERIC_MATCH_VALUES,
	"date",
	"datetime",
]);

/** Fuzzy match unwraps query-time functions, including those that return ISO date text. */
export function matchValueTypes(
	mode: MatchMode,
	searchOnly: boolean,
): ReadonlySet<ResolvedType> {
	if (!searchOnly || mode === "fuzzy-date")
		return MATCH_PROPERTY_TYPES_BY_MODE[mode];
	return mode === "fuzzy"
		? SEARCH_FUZZY_MATCH_VALUES
		: SEARCH_NUMERIC_MATCH_VALUES;
}

export function permitsBlankMatchValue(
	mode: MatchMode,
	searchOnly: boolean,
): boolean {
	return searchOnly && mode !== "fuzzy-date";
}

export function describe(t: ScalarType): string {
	return t === ANY_TYPE ? "null" : t;
}
export function isValueStorageAssignable(
	valueType: ResolvedType,
	destinationType: CasePropertyDataType,
): boolean {
	if (valueType === ANY_TYPE) return false;
	if (valueType === destinationType) return true;
	if (valueType === "int" && destinationType === "decimal") return true;
	// One choice is a list of choices holding it alone: a device stores both
	// as the text of their values, space-separated, and a several-choice
	// question reads one choice's value as that one choice
	// (`SelectMultiData.cast` splits the text on spaces).
	if (valueType === "single_select" && destinationType === "multi_select")
		return true;
	return (
		(valueType === "text" || valueType === "single_select") &&
		(destinationType === "text" || destinationType === "single_select")
	);
}

/**
 * The one type a property's writers agree on: the type of theirs that every
 * one of them is storage-assignable to (`isValueStorageAssignable`), so
 * `int` and `decimal` agree on `decimal` (an integer fits decimal storage).
 * `text` and `single_select` are assignable each to the other, since both
 * are stored as the same text, and agree on `text`. `single_select` and
 * `multi_select` agree on `multi_select`, one choice being a list of one.
 * Undefined where no such type exists, as for `multi_select` beside any
 * other type: storage keeps text out of a list of choices, and a list is
 * no one choice or number.
 */
export function agreedStorageType(
	types: Iterable<CasePropertyDataType>,
): CasePropertyDataType | undefined {
	const named = [...new Set(types)];
	const holdsEvery = named.filter((candidate) =>
		named.every((type) => isValueStorageAssignable(type, candidate)),
	);
	if (holdsEvery.length === 1) return holdsEvery[0];
	return holdsEvery.includes("text") ? "text" : undefined;
}

/**
 * Whether writers of `types` that agree on no one type
 * (`agreedStorageType`) can be saved as text: every one of them is a type a
 * text property holds as the text a device submits for it
 * (`casePropertyTypes.ts::TEXT_JOINED_DATA_TYPES`). A question that preloads
 * a value casts it through its own answer class when it opens.
 */
export function joinsAsText(types: Iterable<CasePropertyDataType>): boolean {
	const named = [...new Set(types)];
	return (
		named.length > 1 &&
		named.every((type) => TEXT_JOINED_DATA_TYPES.has(type)) &&
		agreedStorageType(named) === undefined
	);
}

/**
 * Whether a writer's result can be saved to a destination: storage
 * assignability, plus two allowances a writer's verdict alone reads.
 *
 * - An ISO date text (`isoDateText`: a `format-date` with the fixed pattern
 *   `%Y-%m-%d`, `datePattern.ts::isIsoDateText`) into a `date` property. A
 *   follow-up question reads such text back through `DateData.cast` →
 *   `DateUtils.parseDate`, which takes exactly `YYYY-MM-DD`. The value's
 *   type stays `text`, so a comparison or ordering never treats it as a
 *   date. A `datetime` property stays strict, since a day text there saves
 *   midnight, as a `date` value would.
 * - A whole number, a decimal number, a date or a location into a `text`
 *   property, which holds the text a device submits for it
 *   (`casePropertyTypes.ts::TEXT_JOINED_DATA_TYPES`). The value's type stays
 *   its own, and a single choice property stays strict, since a number is no
 *   choice of it.
 */
export function isWriteAssignable(
	valueType: ResolvedType,
	destinationType: CasePropertyDataType,
	isoDateText: boolean,
): boolean {
	return (
		isValueStorageAssignable(valueType, destinationType) ||
		(isoDateText && valueType === "text" && destinationType === "date") ||
		(destinationType === "text" &&
			valueType !== ANY_TYPE &&
			valueType !== "boolean" &&
			TEXT_JOINED_DATA_TYPES.has(valueType))
	);
}

/**
 * Whether a question's answer, saved as it is, can be saved to a
 * destination: `isWriteAssignable`, or a date-and-time question's answer
 * saved to a `date` property, which CommCare saves as the answer's day where
 * the device is. HQ's build and Nova's both print a date-and-time question
 * saved to a day straight into an untyped case leaf, and Core wraps the
 * moment a leaf of no date-and-time type calculates as `DateData`, its day
 * alone (`Recalculate.java::wrapData`). A calculation's moment stays strict:
 * a Hidden Value's bind follows the property it writes
 * (`fieldValueType.ts::fieldValueType`), so its own node would hold the day.
 */
export function isAnswerWriteAssignable(
	kindType: ResolvedType,
	destinationType: CasePropertyDataType,
): boolean {
	return (
		isWriteAssignable(kindType, destinationType, false) ||
		(kindType === "datetime" && destinationType === "date")
	);
}

/** Recalculate.wrapData applies these conversions to each calculated
 * result, including a result copied from another Hidden Value. */
export function calculatedAssignmentType(
	bind: HiddenField["answerType"],
	value: CasePropertyDataType | undefined,
	held: ScalarHeld | undefined,
	forStorage: boolean,
): CasePropertyDataType | undefined {
	if (bind === undefined) return value;
	if (held === "number" && bind === "int") return "int";
	// A property’s whole number fits int4. A 64-bit answer is a number
	// in expressions, and its submitted digits fit a text property.
	if (held === "number" && bind === "long")
		return forStorage ? "text" : "decimal";
	if (held === "date") {
		if (bind === "time" || bind === "datetime") return bind;
		if (bind === "single_select" || bind === "multi_select") return bind;
		return "date";
	}
	if (
		held === "string" &&
		(bind === "single_select" || bind === "multi_select")
	)
		return bind;
	return value;
}

export function isNumeric(t: ResolvedType): boolean {
	return t === "int" || t === "decimal";
}

export function isDateOrDatetime(t: ResolvedType): boolean {
	return t === "date" || t === "datetime";
}

export const TEXT_SHAPED_TYPES: ReadonlySet<ResolvedType> =
	new Set<ResolvedType>(["text", "single_select", "multi_select"]);

export function accumulateBranchType(
	agreed: ResolvedType | undefined,
	candidate: ResolvedType | undefined,
	errors: CheckError[],
	errorPath: CheckPath,
	errorPrefix: string,
): ResolvedType | undefined {
	if (candidate === undefined) return agreed;
	if (candidate === ANY_TYPE) return agreed ?? ANY_TYPE;
	if (agreed === undefined || agreed === ANY_TYPE) return candidate;
	if (typesCompatible(agreed, candidate)) return agreed;
	errors.push({
		path: errorPath,
		code: "branch-values",
		reason: "branch-comparison",
		message: `${errorPrefix}; '${describe(candidate)}' is not comparable with the established '${describe(agreed)}'.`,
	});
	return agreed;
}

const ISO_DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_SHAPE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.(\d+))?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/;
const TIME_SHAPE = /^\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/**
 * The type a string literal's text spells: an ISO date, an ISO date and time
 * (with how many fraction digits its seconds carry), or a time of day. This
 * reads a literal's value, never expression text.
 */
export function literalShape(
	text: string,
):
	| { readonly type: "date" | "time"; readonly fractionDigits: 0 }
	| { readonly type: "datetime"; readonly fractionDigits: number }
	| undefined {
	if (ISO_DATE_SHAPE.test(text)) return { type: "date", fractionDigits: 0 };
	const datetime = ISO_DATETIME_SHAPE.exec(text);
	if (datetime !== null)
		return { type: "datetime", fractionDigits: datetime[1]?.length ?? 0 };
	if (TIME_SHAPE.test(text)) return { type: "time", fractionDigits: 0 };
	return undefined;
}

/** The type in a query of restored cases that has one typed case-type match. */
function restoredCaseType(expression: Expression): string | undefined {
	if (
		expression.kind !== "cases" ||
		expression.source !== "casedb" ||
		expression.supplier !== undefined
	)
		return undefined;
	const filter = expression.where?.[0];
	return filter?.kind === "eq" &&
		filter.left.kind === "term" &&
		filter.left.term.kind === "case-row-type" &&
		filter.right.kind === "term" &&
		filter.right.term.kind === "case-type"
		? filter.right.term.caseType
		: undefined;
}

export function isRestoredCaseTypeQuery(expression: Expression): boolean {
	return (
		expression.kind === "cases" &&
		expression.where.length === 1 &&
		restoredCaseType(expression) !== undefined
	);
}

/** A collection rooted in the worker’s restore, including a positional selection. */
export function isWorkerRestoredCaseQuery(
	expression: Expression,
): expression is Extract<Expression, { kind: "cases" }> {
	return (
		expression.kind === "cases" &&
		expression.source === "casedb" &&
		expression.supplier === undefined
	);
}

/** Values selected from the worker’s restore, including filters on a property node. */
export function isWorkerRestoredCaseSelection(expression: Expression): boolean {
	while (expression.kind === "filtered-nodes") expression = expression.of;
	return isWorkerRestoredCaseQuery(
		expression.kind === "project" ? expression.of : expression,
	);
}

export type RestoredPropertyFilter = "property" | "link";

/** A property's parent is its case. A link is under the case's index
 * and carries its own target type and relationship attributes. */
export function restoredPropertyNode(
	value: Term,
): RestoredPropertyFilter | undefined {
	if (value.kind === "case-index") return "link";
	if (
		value.kind === "case-row-type" ||
		(value.kind === "restored-property" && !value.parentRow) ||
		(value.kind === "prop" &&
			value.via === undefined &&
			!value.listedCase &&
			!value.searchStoredKey &&
			!value.searchAncestorCaseId &&
			!value.searchNameAlias &&
			!value.searchIndexKey)
	)
		return "property";
}

/** A collection whose count can be computed independently of device order. */
export function isRestoredCaseCountSource(
	expression: Expression,
): expression is Extract<Expression, { kind: "cases" }> {
	return (
		isWorkerRestoredCaseQuery(expression) &&
		restoredCasePosition(expression) === undefined
	);
}

/** A property as it exists on each case inside the completed Search. */
export function searchResultPropertyRows(expression: Expression) {
	if (
		expression.kind !== "project" ||
		expression.of.kind !== "cases" ||
		expression.of.source !== "search-results" ||
		expression.value.kind !== "prop" ||
		expression.value.listedCase ||
		expression.value.via
	)
		return;
	return { rows: expression.of, value: expression.value };
}

/** A direct property node on each stored case, in the supplying instance’s order. */
export function caseSequencePropertyRows(expression: Expression) {
	if (expression.kind !== "project" || expression.of.kind !== "cases") return;
	const leaf = expression.value;
	if (
		(leaf.kind === "prop" && !leaf.via && !leaf.listedCase) ||
		(leaf.kind === "restored-property" &&
			expression.of.source === "casedb" &&
			leaf.name !== "index" &&
			leaf.name !== "attachment")
	)
		return { rows: expression.of, value: leaf };
}

export function caseSequenceArgumentIndexes(fn: string, arity: number) {
	if (fn === "index-of" || fn === "distinct-values") return [0];
	if ((fn === "join" && arity === 2) || (fn === "join-chunked" && arity === 3))
		return [fn === "join" ? 1 : 2];
	if (fn === "checklist" && arity === 3) return [2];
	if (fn === "weighted-checklist" && arity === 4) return [2, 3];
	return [];
}

/** Some functions consume the complete set of matching property nodes. */
export function searchResultCollectionArgument(expression: Expression) {
	if (expression.kind !== "call") return;
	const { fn, args } = expression;
	const index =
		fn === "join" && args.length === 2
			? 1
			: ["sum", "min", "max"].includes(fn) && args.length === 1
				? 0
				: undefined;
	if (index === undefined) return;
	const projection = searchResultPropertyRows(args[index]);
	if (projection) return { index, projection };
}

/** Select one native roster position or the unique match for an ID. */
export function singleSearchResultProperty(expression: Expression) {
	const projected = searchResultPropertyRows(expression);
	if (!projected) return;
	if (
		projected.rows.currentSearchResultRow ||
		restoredCasePosition(projected.rows) !== undefined
	)
		return projected;
	function selectsId(test: Expression): boolean {
		if (test.kind === "and") return test.clauses.some(selectsId);
		if (test.kind !== "eq") return false;
		return [
			[test.left, test.right],
			[test.right, test.left],
		].some(
			([key, value]) =>
				key.kind === "term" &&
				key.term.kind === "prop" &&
				key.term.property === "case_id" &&
				!key.term.listedCase &&
				!key.term.via &&
				value.kind === "term" &&
				((value.term.kind === "prop" && value.term.listedCase) ||
					value.term.kind === "input" ||
					(value.term.kind === "literal" &&
						typeof value.term.value === "string" &&
						(value.term.data_type === undefined ||
							value.term.data_type === "text"))),
		);
	}
	if (projected.rows.where.some(selectsId)) return projected;
}

/** One case from a literal position in the full restore or in one case type. */
export function positionedRestoredSearchCase(expression: Expression) {
	if (
		expression.kind !== "cases" ||
		expression.source !== "casedb" ||
		expression.supplier !== undefined
	)
		return;
	const position = restoredCasePosition(expression);
	if (position === undefined) return;
	return { position, caseType: restoredCaseType(expression) };
}

/** A Search value reads one property from one position in the worker's restore. */
export function positionedRestoredSearchProperty(expression: Expression) {
	if (expression.kind !== "project") return;
	const selection = positionedRestoredSearchCase(expression.of);
	if (selection === undefined) return;
	const value = expression.value;
	switch (value.kind) {
		case "restored-property":
			return { ...selection, property: value.name };
		case "case-row-type":
			return { ...selection, property: "case_type" };
		case "case-index":
			return { ...selection, property: value.identifier };
		case "prop":
			return value.via === undefined && value.readReached !== true
				? { ...selection, property: value.property }
				: undefined;
	}
}

type RestoredCaseMatchValue =
	| { kind: "text"; value: string }
	| { kind: "property"; value: string };

function restoredCaseTextComparison(
	expression: Expression,
	allowInequality = false,
) {
	if (expression.kind !== "cases" || expression.where.length !== 2) return;
	const caseType = restoredCaseType(expression);
	const check = expression.where[1];
	if (
		caseType === undefined ||
		(check?.kind !== "eq" && (!allowInequality || check?.kind !== "neq")) ||
		check.left.kind !== "term" ||
		check.left.term.kind !== "prop" ||
		check.left.term.caseType !== caseType ||
		check.left.term.via !== undefined ||
		check.left.term.readReached === true ||
		check.right.kind !== "term"
	)
		return;

	return {
		caseType,
		property: check.left.term.property,
		comparison: check.kind,
		right: check.right.term,
	};
}

export function restoredCasePropertyMatch(
	expression: Expression,
	allowInequality = false,
): (RestoredCaseTextMatch & { caseType: string }) | undefined {
	const matched = restoredCaseTextComparison(expression, allowInequality);
	if (matched === undefined) return;
	const { right, caseType, property, comparison } = matched;
	if (
		right.kind === "literal" &&
		right.data_type === undefined &&
		typeof right.value === "string"
	)
		return {
			caseType,
			property,
			comparison,
			match: { kind: "text", value: right.value },
		};
	if (
		right.kind === "prop" &&
		right.caseType === caseType &&
		right.via === undefined &&
		right.readReached !== true
	)
		return {
			caseType,
			property,
			comparison,
			match: { kind: "property", value: right.property },
		};
}

export function readsSearchConstraintCaseQuery(
	expression: Expression,
): boolean {
	let reads = false;
	walkExpression(expression, {
		visitExpression(node) {
			if (isWorkerRestoredCaseQuery(node)) reads = true;
		},
	});
	return reads;
}

/** Record slots with a current list row. Choice sources have their own
 * node-set rules and Search results have a different physical row. */
export function listChildCountSlot(slot: ExpressionSlotName): boolean {
	return (
		slot === "case_list_filter" ||
		slot === "case_list_column_expression" ||
		slot === "case_list_sort_expression" ||
		slot === "case_list_mapping_condition"
	);
}

/** The wildcard denotes this row's children. A count does not unpack
 * them into a scalar or select the rows of a related case type. */
export function countsRowChildren(expression: Expression): boolean {
	return (
		expression.kind === "count" &&
		expression.where === undefined &&
		expression.via.kind === "term" &&
		expression.via.term.kind === "choice-row-node" &&
		expression.via.term.detail === "children"
	);
}

/** The query manager keeps one node per submitted field. An explicit
 * blank still supplies that node, even though its text reads as empty. */
export function countedSearchAnswer(
	expression: Expression,
): SearchInputRef | undefined {
	return expression.kind === "count" &&
		expression.where === undefined &&
		expression.via.kind === "term" &&
		expression.via.term.kind === "input"
		? expression.via.term
		: undefined;
}

/** Count the ordinary device list’s unfiltered restored cases of its own type. */
export function countsOwnRestoredType(
	expression: Expression,
	caseType: string | undefined,
): boolean {
	return (
		caseType !== undefined &&
		expression.kind === "count" &&
		expression.where === undefined &&
		!isRelationPath(expression.via) &&
		isRestoredCaseCountSource(expression.via) &&
		isRestoredCaseTypeQuery(expression.via) &&
		restoredCaseType(expression.via) === caseType
	);
}

type RestoredCaseTextMatch = {
	property: string;
	comparison: "eq" | "neq";
	match: RestoredCaseMatchValue;
};

export type RestoredColumnCountMatch = {
	property: string;
	comparison: "eq" | "neq";
	match: RestoredCaseMatchValue;
};

/** Row-local text comparisons over the worker’s restored type, for an ordinary column. */
export function restoredColumnCountMatch(
	expression: Expression,
	caseType: string | undefined,
): RestoredColumnCountMatch | undefined {
	if (
		expression.kind !== "count" ||
		expression.where !== undefined ||
		isRelationPath(expression.via)
	)
		return;
	const match = restoredCasePropertyMatch(expression.via, true);
	if (match?.caseType === caseType && match !== undefined)
		return {
			property: match.property,
			comparison: match.comparison,
			match: match.match,
		};
}

/** A whole-list threshold counts only restored candidates of the list’s own type. */
export function sameTypeRestoredThreshold(
	expression: Expression,
	caseType: string | undefined,
): number | undefined {
	if (
		expression.kind !== "gt" ||
		!countsOwnRestoredType(expression.left, caseType) ||
		expression.right.kind !== "term" ||
		expression.right.term.kind !== "literal" ||
		expression.right.term.data_type !== undefined
	)
		return undefined;
	const threshold = expression.right.term.value;
	return typeof threshold === "number" &&
		Number.isInteger(threshold) &&
		threshold >= 0 &&
		threshold <= 2_147_483_647
		? threshold
		: undefined;
}

export function readsRestoredCaseCount(expression: Expression): boolean {
	let reads = false;
	walkExpression(expression, {
		visitExpression(node) {
			if (
				node.kind === "count" &&
				!isRelationPath(node.via) &&
				isRestoredCaseCountSource(node.via)
			)
				reads = true;
		},
	});
	return reads;
}

/** A worker computes these Search values on-device (the sites whose record
 * calls are the worker's Search scalars, `vocabulary/sites.ts`). HQ
 * evaluates the server query in other slots with its own comparison rules. */
export function workerSearchValue(slot: ExpressionSlotName): boolean {
	return siteFacts(slot).calls === "worker-search";
}

/** XPathCmpExpr converts both scalar operands to numbers in either order.
 * Keep the ordinary date and instant contracts for typed calendar values. */
export function ordersSearchText(
	slot: ExpressionSlotName,
	kind: ComparisonKind,
	left?: ScalarType,
	right?: ScalarType,
): boolean {
	const numericText = (type?: ScalarType) =>
		type === "text" ||
		type === "int" ||
		type === "decimal" ||
		type === ANY_TYPE;
	return (
		kind !== "eq" &&
		kind !== "neq" &&
		workerSearchValue(slot) &&
		numericText(left) &&
		numericText(right) &&
		(left === "text" || right === "text")
	);
}

/** Core coerces these session operands before comparing them. */
export function searchSessionTextOrder(
	kind: ComparisonKind,
	left: Expression,
	right: Expression,
): boolean {
	return (
		left.kind === "term" &&
		left.term.kind === "session-context" &&
		(kind === "gt" || (kind === "lt" && left.term.field === "deviceid")) &&
		(left.term.field === "username" ||
			left.term.field === "userid" ||
			left.term.field === "deviceid") &&
		right.kind === "term" &&
		right.term.kind === "literal" &&
		right.term.data_type === undefined &&
		typeof right.term.value === "string" &&
		right.term.value.trim() !== "" &&
		literalShape(right.term.value) === undefined
	);
}

/** Native Search compares two worker or device session strings numerically. */
export function searchSessionContextPairOrder(
	kind: ComparisonKind,
	left: Expression,
	right: Expression,
	includeAppVersion = false,
): boolean {
	return (
		(kind === "gt" || kind === "lt" || kind === "gte" || kind === "lte") &&
		[left, right].every(
			(value) =>
				value.kind === "term" &&
				value.term.kind === "session-context" &&
				(value.term.field === "username" ||
					value.term.field === "userid" ||
					value.term.field === "deviceid" ||
					(includeAppVersion && value.term.field === "appversion")),
		)
	);
}

export function literalType(lit: Literal): ResolvedType {
	if (lit.data_type) return lit.data_type;
	if (lit.serverNumber && typeof lit.value === "string")
		return lit.value.includes(".") ? "decimal" : "int";
	if (lit.value === null) return ANY_TYPE;
	switch (typeof lit.value) {
		case "string":
			return "text";
		case "number":
			return Number.isInteger(lit.value) ? "int" : "decimal";
		case "boolean":
			return "text";
		default: {
			const _exhaustive: never = lit.value;
			throw new Error(
				unhandledKindMessage({
					where: "literalType",
					family: "literal value type (`typeof`)",
					received: typeof _exhaustive,
					knownKinds: ["string", "number", "boolean", "null"],
				}),
			);
		}
	}
}

export function typesCompatible(a: ResolvedType, b: ResolvedType): boolean {
	if (a === ANY_TYPE || b === ANY_TYPE) return true;
	if (a === b) return true;
	if ((a === "int" || a === "decimal") && (b === "int" || b === "decimal"))
		return true;
	if (a === "single_select" && b === "text") return true;
	if (a === "text" && b === "single_select") return true;
	if (a === "multi_select" && b === "text") return true;
	if (a === "text" && b === "multi_select") return true;
	return false;
}

/**
 * The text of a whole number exactly as CommCare writes one: no sign but a
 * leading minus, no leading zero, and inside Java's `int` range, the text
 * `IntegerData.uncast` gives (`Integer.toString`) and the text Nova stores
 * for a whole number.
 */
export function canonicalIntegerText(text: string): number | undefined {
	if (!/^(?:0|-?[1-9][0-9]{0,9})$/.test(text)) return undefined;
	const value = Number(text);
	return value >= -2147483648 && value <= 2147483647 ? value : undefined;
}

/** One operand of an `=`, `!=` or `in` member: its type, and the literal it
 *  is where it is one. */
export interface EqualityOperand {
	readonly type: ResolvedType;
	readonly literal?: Literal;
}

/**
 * A comparison by `=` or `!=` of two types `typesCompatible` keeps apart that
 * every CommCare runtime still answers as its author means, and how.
 * `XPathEqExpr.java::testEquality` compares two values as numbers when either
 * is a number, reading the other through `FunctionUtils.java::toNumeric`, and
 * as text otherwise; a case's property is text on every device.
 *
 * - `integer-text`: a whole number opposite a text literal spelling a whole
 *   number as CommCare writes one (`canonicalIntegerText`). A property holds
 *   that same text, so the text comparison a device makes of a property, and
 *   the number comparison it makes of a calculated whole number, both agree
 *   with comparing the two numbers. `'01'` or `'1.0'` stays refused: a device
 *   compares a property's text `1` with it and finds them different.
 * - `text-number`: a text or single choice value opposite a number literal.
 *   A device reads the text as the number `toNumeric` gives (digits with an
 *   optional minus and point once trimmed, else a `year-month-day` date as
 *   its day number, else no number), so `cut_water = 1` holds where the
 *   choice's value is `1`. A list of choices stays refused, since its text
 *   holds several values.
 */
export function coercedEquality(
	a: EqualityOperand,
	b: EqualityOperand,
): "integer-text" | "text-number" | undefined {
	for (const [value, literal] of [
		[a, b],
		[b, a],
	] as const) {
		const text = literal.literal;
		if (
			value.type === "int" &&
			text !== undefined &&
			text.data_type === undefined &&
			typeof text.value === "string" &&
			canonicalIntegerText(text.value) !== undefined
		)
			return "integer-text";
		if (
			(value.type === "text" || value.type === "single_select") &&
			literal.literal !== undefined &&
			typeof literal.literal.value === "number" &&
			isNumeric(literal.type)
		)
			return "text-number";
	}
	return undefined;
}

export const ALL_RESOLVED_TYPES: readonly ResolvedType[] = [
	...casePropertyDataTypes,
	"boolean",
	ANY_TYPE,
] satisfies ResolvedType[];

export function compatibleTypesFor(
	t: ResolvedType | undefined,
): ReadonlySet<ResolvedType> {
	if (t === undefined) return new Set(ALL_RESOLVED_TYPES);
	return new Set(ALL_RESOLVED_TYPES.filter((u) => typesCompatible(t, u)));
}

export function comparisonObjectTypesFor(
	kind: ComparisonKind,
	t: ResolvedType | undefined,
): ReadonlySet<ResolvedType> {
	const compatible = compatibleTypesFor(t);
	if (kind === "eq" || kind === "neq") return compatible;
	return new Set(
		[...compatible].filter(
			(type) => type === ANY_TYPE || ORDERED_TYPES.has(type),
		),
	);
}

export function comparisonOperatorsFor(
	t: ResolvedType | undefined,
): ReadonlySet<ComparisonKind> {
	const all: ComparisonKind[] = ["eq", "neq", "gt", "gte", "lt", "lte"];
	if (t === undefined || t === ANY_TYPE || ORDERED_TYPES.has(t)) {
		return new Set(all);
	}
	return new Set<ComparisonKind>(["eq", "neq"]);
}

export function matchModesFor(
	t: ResolvedType | undefined,
	serverSearch = false,
): ReadonlySet<MatchMode> {
	if (serverSearch || t === undefined || t === ANY_TYPE)
		return new Set(MATCH_MODES);
	return new Set(
		MATCH_MODES.filter((m) => MATCH_PROPERTY_TYPES_BY_MODE[m].has(t)),
	);
}

export type ValueExpressionResultClass =
	| "numeric"
	| "text"
	| "date"
	| "datetime"
	| "date-or-datetime"
	| "int"
	| "depends";

export function valueExpressionKindResultClass(
	kind: Expression["kind"],
): ValueExpressionResultClass {
	switch (kind) {
		case "arith":
		case "negate":
		case "double":
			return "numeric";
		case "concat":
		case "format-date":
		case "id-of":
		case "acting-user":
		case "unowned":
			return "text";
		case "today":
			return "date";
		case "now":
			return "datetime";
		case "date-add":
			return "date-or-datetime";
		case "date-coerce":
			return "date";
		case "datetime-coerce":
			return "datetime";
		case "count":
			return "int";
		case "term":
		case "if":
		case "switch":
		case "coalesce":
		case "table-lookup":
			return "depends";
		default:
			// General expressions are resolved from their children and slot context.
			return "depends";
	}
}

export type RecordPosition =
	| "condition"
	| "value"
	| "case-node-test"
	| "column-output";
/**
 * Whether `expression` stands in a record `position`. A condition stands
 * where a condition belongs and a value where a value belongs; `if` and
 * `switch` stand in either. One read stands as a condition too: a read of a
 * single node whose value CommCare holds as a yes or no (`heldYesNo`), such
 * as a Hidden Value calculated by a condition. Core holds a calculated
 * `Boolean` as `BooleanData` whatever the node's bind
 * (`Recalculate.java::wrapData`) and reads it back as that `Boolean`
 * (`XPathPathExpr.java::unpackValue`), so its truth is the calculation's. A
 * worker property can also stand alone on a worker menu or list. Core
 * unpacks a single text value as true when nonempty, including "0".
 * In a case action that reads a text answer as a condition, the explicit
 * boolean call uses the same nonempty test.
 */
export function recordPositionVerdict(
	expression: Pick<Expression, "kind"> & { readonly fn?: unknown },
	position: RecordPosition,
	conditionRead = false,
):
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly reason: "value-expected" | "condition-expected";
	  } {
	const kind = expression.kind;
	if (position === "case-node-test") return { ok: true };
	if (kind === "if" || kind === "switch") return { ok: true };
	if (kind === "term" && position === "condition" && conditionRead)
		return { ok: true };
	const condition =
		isConditionArm({ kind } as Expression) ||
		(kind === "call" && expression.fn === "boolean");
	return condition === (position === "condition")
		? { ok: true }
		: {
				ok: false,
				reason:
					position === "condition" ? "condition-expected" : "value-expected",
			};
}

export type ExpressionResultClass = ValueExpressionResultClass;
