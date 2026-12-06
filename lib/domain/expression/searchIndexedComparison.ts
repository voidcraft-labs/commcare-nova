import { isValidCalendarDate } from "../calendarDate";
import {
	isStandardCaseListProperty,
	SYSTEM_DATETIME_CASE_PROPERTIES,
} from "../standardCaseProperties";
import { isReadableTemporalValue } from "../temporalValues";
import { literalShape } from "./ruleSets";
import type { Expression } from "./types";

const decimalDigit = /\p{Decimal_Number}/u;
const digits = "[0-9](?:_?[0-9])*";
const nativeDecimal = new RegExp(
	`^[+-]?(?:${digits}(?:[.](?:${digits})?)?|[.]${digits})(?:[eE][+-]?${digits})?$`,
);

/** HQ's range query first applies Python float(), including its decimal digit
 * and grouping grammar. The Elasticsearch bound must still be finite. */
export function searchIndexedNumericValue(text: string): number | undefined {
	const decimal = text
		.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")
		.replace(/\p{Decimal_Number}/gu, (digit) => {
			const value = digit.codePointAt(0) ?? 0;
			if (value < 128) return digit;
			let start = value;
			while (decimalDigit.test(String.fromCodePoint(start - 1))) start--;
			return String((value - start) % 10);
		});
	if (!nativeDecimal.test(decimal)) return;
	const value = Number(decimal.replaceAll("_", ""));
	if (Number.isFinite(value)) return value;
}

/** HQ first attempts a decimal floating point number, then a date or an
 * instant. A bare time and arbitrary text do not define an ordering. */
export function searchIndexedValueKind(
	value: string,
): "number" | "date" | "datetime" | undefined {
	if (searchIndexedNumericValue(value) !== undefined) return "number";
	const shape = literalShape(value);
	if (shape?.type === "date" && isValidCalendarDate(value)) return "date";
	if (
		shape?.type === "datetime" &&
		isValidCalendarDate(value.slice(0, 10)) &&
		isReadableTemporalValue("datetime", value)
	)
		return "datetime";
}

/** The property types whose equality with text HQ's search tests on the
 * stored text (`es/case_search.py::case_property_query` →
 * `exact_case_property_text_query`, whatever the property's type), where
 * Nova's own rules would type the two values apart. A date and time takes it
 * as well; text and a choice already compare as text. */
const STORED_TEXT_EQUALITY_TYPES: ReadonlySet<string> = new Set([
	"date",
	"time",
	"int",
	"decimal",
]);

/** The native index compares the property’s stored spelling. Ordering
 * chooses the numeric or date index from the value on the right. */
export function searchIndexedComparison(
	equality: boolean,
	left: Expression,
	leftType: string | undefined,
	right: Expression,
	rightType: string | undefined,
): "number" | "date" | "datetime" | "exact-text" | "runtime" | undefined {
	if (left.kind !== "term" || left.term.kind !== "prop" || !leftType) return;
	const prop = left.term.property;
	if (
		isStandardCaseListProperty(prop) ||
		SYSTEM_DATETIME_CASE_PROPERTIES.has(prop)
	)
		return;
	const value =
		right.kind === "term" && right.term.kind === "literal"
			? right.term.value
			: undefined;
	const serverNumber =
		right.kind === "term" &&
		right.term.kind === "literal" &&
		right.term.serverNumber === true;
	if (equality) {
		if (leftType === "datetime" && rightType === "datetime") return "datetime";
		if (serverNumber) return "exact-text";
		if (
			(leftType === "int" || leftType === "decimal" || leftType === "text") &&
			(rightType === "int" || rightType === "decimal")
		)
			return "exact-text";
		// HQ sends numeric literals to the exact text index of a custom date.
		// The wire emits a plain decimal. Preview compares its Elasticsearch
		// keyword spelling, which can use an exponent. Calendar dates stay on
		// their own index. The inner numeric literal is parsed by HQ's
		// server query, so it does not pass through the worker's integer cast.
		if (
			leftType === "date" &&
			typeof value === "number" &&
			((rightType === "int" && Number.isSafeInteger(value)) ||
				(rightType === "decimal" &&
					Number.isFinite(value) &&
					!Number.isInteger(value)))
		)
			return "exact-text";
		if (leftType === "time" && rightType === "time") return "exact-text";
		if (rightType !== "text") return;
		if (leftType === "datetime") return "exact-text";
		if (!STORED_TEXT_EQUALITY_TYPES.has(leftType)) return;
		return "exact-text";
	}
	if (
		(leftType === "int" || leftType === "decimal") &&
		(rightType === "int" || rightType === "decimal")
	)
		return "number";
	if (
		(leftType === "date" || leftType === "datetime") &&
		(rightType === "date" || rightType === "datetime")
	)
		return rightType;
	// A literal number orders stored numeric values in HQ’s numeric index.
	// A calendar date has no numeric index value.
	if (
		leftType === "date" &&
		(rightType === "int" || rightType === "decimal") &&
		(serverNumber || (typeof value === "number" && Number.isFinite(value)))
	)
		return "number";
	if (
		rightType === "text" &&
		(leftType === "int" ||
			leftType === "decimal" ||
			leftType === "date" ||
			leftType === "datetime")
	)
		return typeof value === "string"
			? searchIndexedValueKind(value)
			: "runtime";
	if (leftType !== "text" && leftType !== "time") return;
	if (rightType === "int" || rightType === "decimal") return "number";
	if (rightType === "date" || rightType === "datetime") return rightType;
	if (typeof value === "string") return searchIndexedValueKind(value);
	// A worker's text converts when the search runs, or HQ refuses the
	// search there. A time of day never converts: `float()` refuses it, and
	// so do Django's `parse_date` and `parse_datetime`
	// (`comparison.py::_parse_date_or_datetime`), so HQ refuses every such
	// search with `CaseFilterError`, and the comparison is typed by Nova's own
	// rules, which refuse to order a time.
	if (right.kind !== "term" || right.term.kind !== "literal") {
		if (rightType === "text") return "runtime";
	}
}
