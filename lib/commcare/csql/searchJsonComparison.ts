import {
	searchJsonNumberIsInteger,
	searchJsonNumberKeyword,
} from "@/lib/domain/expression/numberLiteral";
import { generateDatePermutations } from "@/lib/domain/expression/searchFuzzyDate";
import {
	searchAcceptsEpochDays,
	searchesTopLevelCaseKeyword,
	searchIndexedNumericValue,
	searchIndexedTemporalValue,
	searchIndexedValueKind,
	searchServerDoubleText,
} from "@/lib/domain/expression/searchIndexedComparison";
import {
	parseSearchJson,
	type SearchJson,
	searchJsonTermObject,
	searchJsonTerms,
	searchJsonTruthy,
} from "@/lib/domain/expression/searchJson";
import {
	type ComparisonKind,
	DATE_ADD_INTERVALS,
	type DateAddInterval,
	type Expression,
} from "@/lib/domain/expression/types";
import { SYSTEM_DATETIME_CASE_PROPERTIES } from "@/lib/domain/standardCaseProperties";

type ValueList = Extract<Expression, { kind: "value-list" }>;

/** A fixed value passed to a native scalar function. Runtime templates
 * are checked after the device substitutes the answers. */
export function rejectedSearchJsonFunction(
	operand: Expression,
	consumer:
		| "date"
		| "datetime"
		| "double"
		| "quantity"
		| "interval"
		| "fuzzy"
		| "fuzzy-date"
		| "ancestor-id",
): boolean {
	if (operand.kind !== "value-list" || operand.jsonParts) return false;
	if (operand.nativeJson !== "scalar") {
		if (consumer !== "ancestor-id") return true;
		return operand.items.some((item) => {
			const value = fixedJsonOperand(item);
			return value !== undefined && searchJsonTerms(value) === undefined;
		});
	}
	const value = operand.items[0] && fixedJsonOperand(operand.items[0]);
	if (value === undefined) return false;
	if (consumer === "ancestor-id")
		return (
			typeof value !== "string" &&
			!(value && typeof value === "object" && value.kind === "object")
		);
	if (consumer === "interval")
		return !DATE_ADD_INTERVALS.some((interval) => interval === value);
	if (value === null) return true;
	if (typeof value === "string") {
		switch (consumer) {
			case "date":
			case "datetime":
				return searchIndexedTemporalValue(value, false, consumer) === undefined;
			case "fuzzy-date":
				return !generateDatePermutations(value).length;
			case "double":
				return searchServerDoubleText(value) === undefined;
			case "quantity":
				return searchIndexedNumericValue(value) === undefined;
			default:
				return false;
		}
	}
	if (consumer === "fuzzy-date") return true;
	if (typeof value === "boolean") return false;
	if (value.kind !== "number") return true;
	if (consumer === "date" || consumer === "datetime")
		return (
			(consumer === "date" && !searchJsonNumberIsInteger(value.token)) ||
			!searchAcceptsEpochDays(Number(value.token), consumer)
		);
	return consumer === "fuzzy"
		? searchJsonNumberKeyword(value.token) === undefined
		: !Number.isFinite(Number(value.token));
}

function fixedJsonOperand(expression: Expression): SearchJson | undefined {
	if (expression.kind !== "term" || expression.term.kind !== "literal")
		return undefined;
	const term = expression.term;
	if (typeof term.value === "number")
		return { kind: "number", token: JSON.stringify(term.value) };
	if (typeof term.value === "string") {
		if (term.searchJsonData) return parseSearchJson(term.value);
		if (term.searchJsonNumber) return { kind: "number", token: term.value };
	}
	return term.value;
}

/** The pinned server decides the interval after unwrapping the argument. */
export function fixedSearchDateShiftInterval(
	interval: DateAddInterval | Expression,
): DateAddInterval | undefined {
	const value =
		typeof interval === "string"
			? interval
			: interval.kind === "value-list" &&
					interval.nativeJson === "scalar" &&
					!interval.jsonParts
				? interval.items[0] && fixedJsonOperand(interval.items[0])
				: fixedJsonOperand(interval);
	return DATE_ADD_INTERVALS.find((unit) => unit === value);
}

export function rejectedSuppliedAncestorIds(value: Expression): boolean {
	if (value.kind === "value-list")
		return rejectedSearchJsonFunction(value, "ancestor-id");
	if (value.kind === "double") return true;
	return (
		value.kind === "term" &&
		value.term.kind === "literal" &&
		(typeof value.term.value !== "string" || value.term.serverNumber === true)
	);
}

/** Check fixed JSON against the particular native query that consumes it.
 * Some shapes are legal for one property and fail with another. */
export function rejectedSearchJsonComparison(
	kind: ComparisonKind,
	anchor: Expression,
	list: ValueList,
): boolean {
	if (
		anchor.kind === "term" &&
		anchor.term.kind === "prop" &&
		anchor.term.searchAncestorCaseId
	)
		return rejectedSuppliedAncestorIds(list);
	if (!list.nativeJson || anchor.kind !== "term") return false;
	const property =
		anchor.term.kind === "prop" && !anchor.term.searchStoredKey
			? anchor.term.property
			: anchor.term.kind === "case-row-type"
				? "case_type"
				: undefined;
	const dates =
		property !== undefined && SYSTEM_DATETIME_CASE_PROPERTIES.has(property);
	const metadata =
		property !== undefined && searchesTopLevelCaseKeyword(property);
	const status = property === "status";
	const orders = kind !== "eq" && kind !== "neq";
	if (list.nativeJson === "array") {
		if (dates || orders) return true;
		if (status) return list.items.length === 0;
	}
	return list.items.some((item) => {
		if (item.kind !== "term" || item.term.kind !== "literal") return false;
		const { term } = item;
		const { value } = term;
		if (term.searchJsonData && typeof value === "string") {
			const decoded = parseSearchJson(value);
			if (typeof decoded === "string")
				return dates
					? searchIndexedTemporalValue(decoded, false) === undefined
					: orders
						? searchIndexedValueKind(decoded) === undefined
						: false;
			if (orders || dates) return true;
			if (status) return !searchJsonTruthy(decoded);
			if (list.nativeJson === "array")
				return searchJsonTerms(decoded) === undefined;
			return (
				!(metadata && !searchJsonTruthy(decoded)) &&
				searchJsonTermObject(decoded) === undefined
			);
		}
		if (dates)
			return (
				typeof value !== "string" ||
				!!term.searchJsonNumber ||
				searchIndexedTemporalValue(value, false) === undefined
			);
		if (orders)
			return typeof value === "string"
				? term.searchJsonNumber
					? !Number.isFinite(Number(value))
					: searchIndexedValueKind(value) === undefined
				: false;
		if (status)
			return (
				value === null ||
				value === false ||
				value === "" ||
				value === 0 ||
				(!!term.searchJsonNumber && Number(value) === 0)
			);
		if (term.searchJsonNumber && typeof value === "string")
			return searchJsonNumberKeyword(value) === undefined;
		return value === null && (list.nativeJson === "array" || !metadata);
	});
}
