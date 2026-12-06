import {
	isStandardCaseListProperty,
	SYSTEM_DATETIME_CASE_PROPERTIES,
} from "../standardCaseProperties";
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

const ISO_DAY =
	/^(?<year>[0-9]{4})(?:-(?<month>[0-9]{2})-(?<day>[0-9]{2})|(?<basicMonth>[0-9]{2})(?<basicDay>[0-9]{2}))$/;
const ISO_WEEK =
	/^(?<year>[0-9]{4})(?:-W(?<week>[0-9]{2})(?:-(?<day>[1-7]))?|W(?<basicWeek>[0-9]{2})(?<basicDay>[1-7])?)$/;
const LOOSE_DAY = /^(?<year>[0-9]{4})-(?<month>[0-9]{1,2})-(?<day>[0-9]{1,2})$/;
const DAY_LENGTHS = [10, 8, 7] as const;
const ISO_TIME =
	/^(?<hour>[0-9]{2})(?:(?<separator>:?)(?<minute>[0-9]{2})(?:\k<separator>(?<second>[0-9]{2}))?)?(?:[.,](?<fraction>[0-9]+))?(?<zone>Z|[+-].+)?$/;
const LOOSE_DATETIME =
	/^(?<date>[0-9]{4}-[0-9]{1,2}-[0-9]{1,2})[T ](?<hour>[0-9]{1,2}):(?<minute>[0-9]{1,2})(?::(?<second>[0-9]{1,2})(?:[.,](?<fraction>[0-9]{1,12}))?)?\s*(?<zone>Z|[+-][0-9]{2}(?::?[0-9]{2})?)?$/;
const ISO_OFFSET =
	/^(?<hour>[0-9]{2})(?:(?<separator>:?)(?<minute>[0-9]{2})(?:\k<separator>(?<second>[0-9]{2}))?)?(?:[.,](?<fraction>[0-9]+))?$/;
const DAY_MS = 86400000;

function calendarDay(
	year: number,
	month: number,
	day: number,
): number | undefined {
	if (year < 1) return;
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	if (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day
	)
		return date.valueOf();
}

function weekOne(year: number): number {
	const date = new Date(0);
	date.setUTCFullYear(year, 0, 4);
	return date.valueOf() - ((date.getUTCDay() + 6) % 7) * DAY_MS;
}

function calendarValue(text: string, allowLoose = false): number | undefined {
	const fields = (
		ISO_DAY.exec(text) ?? (allowLoose ? LOOSE_DAY.exec(text) : null)
	)?.groups;
	if (fields)
		return calendarDay(
			Number(fields.year),
			Number(fields.month ?? fields.basicMonth),
			Number(fields.day ?? fields.basicDay),
		);
	const week = ISO_WEEK.exec(text)?.groups;
	if (!week) return;
	const year = Number(week.year);
	const index = Number(week.week ?? week.basicWeek);
	const weekday = Number(week.day ?? week.basicDay ?? 1);
	const date = weekOne(year) + ((index - 1) * 7 + weekday - 1) * DAY_MS;
	if (year > 0 && index > 0 && date < weekOne(year + 1)) return date;
}

const microsOf = (fraction: string | undefined) =>
	Number((fraction ?? "").slice(0, 6).padEnd(6, "0"));

function clockMicros(time: Record<string, string | undefined>): number {
	const seconds =
		Number(time.hour) * 3600 +
		Number(time.minute ?? 0) * 60 +
		Number(time.second ?? 0);
	return seconds * 1000000 + microsOf(time.fraction);
}

type SearchTemporalValue =
	| { kind: "date"; value: string }
	| {
			kind: "datetime";
			epochSecond: number;
			microsecond: number;
			fillsSecond: boolean;
	  };

function timestampValue(
	day: number,
	time: Record<string, string | undefined>,
): SearchTemporalValue | undefined {
	if (
		Number(time.hour) > 23 ||
		Number(time.minute ?? 0) > 59 ||
		Number(time.second ?? 0) > 59
	)
		return;
	const offset = time.zone;
	let delta = 0;
	if (offset && offset !== "Z") {
		const fields = ISO_OFFSET.exec(offset.slice(1))?.groups;
		if (!fields) return;
		const magnitude = clockMicros(fields);
		if (magnitude >= DAY_MS * 1000) return;
		// Python's parser makes a subsecond-only offset UTC.
		if (magnitude >= 1000000)
			delta = offset[0] === "-" ? -magnitude : magnitude;
	}
	const timeOfDay = clockMicros(time) - delta;
	const seconds = Math.floor(timeOfDay / 1000000);
	const microsecond = timeOfDay - seconds * 1000000;
	return {
		kind: "datetime",
		epochSecond: day / 1000 + seconds,
		microsecond,
		// HQ normalizes a datetime carrying a fraction and an offset to UTC
		// before serializing. Otherwise ES fills the native local second.
		fillsSecond: microsOf(time.fraction) === 0 || microsecond === 0,
	};
}

/** The search parser tries Python date.fromisoformat and datetime.fromisoformat,
 * and the width-permissive Django fallback for each. Keep the original query
 * text on the wire. Preview binds the resulting calendar day or UTC instant. */
export function searchIndexedTemporalValue(
	text: string,
): SearchTemporalValue | undefined {
	const day = calendarValue(text, true);
	if (day !== undefined)
		return { kind: "date", value: new Date(day).toISOString().slice(0, 10) };
	for (const length of DAY_LENGTHS) {
		const isoDay = calendarValue(text.slice(0, length));
		if (isoDay === undefined) continue;
		// fromisoformat accepts any one Unicode code point as the separator.
		const separator = text.codePointAt(length);
		const clock = text.slice(
			length + (separator !== undefined && separator > 0xffff ? 2 : 1),
		);
		const time = ISO_TIME.exec(clock)?.groups;
		if (time) return timestampValue(isoDay, time);
	}
	const fallback = LOOSE_DATETIME.exec(text)?.groups;
	if (fallback?.date === undefined) return;
	const fallbackDay = calendarValue(fallback.date, true);
	if (fallbackDay !== undefined) return timestampValue(fallbackDay, fallback);
}

/** HQ first attempts a decimal floating point number, then a date or an
 * instant. A bare time and arbitrary text do not define an ordering. */
export function searchIndexedValueKind(
	value: string,
): "number" | "date" | "datetime" | undefined {
	if (searchIndexedNumericValue(value) !== undefined) return "number";
	return searchIndexedTemporalValue(value)?.kind;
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
		if (
			(leftType === "time" && rightType === "time") ||
			(leftType === "date" && rightType === "date")
		)
			return "exact-text";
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
