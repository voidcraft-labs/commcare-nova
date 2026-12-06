import {
	isStandardCaseListProperty,
	SYSTEM_DATETIME_CASE_PROPERTIES,
} from "../standardCaseProperties";
import type { Expression } from "./types";

const decimalDigit = /\p{Decimal_Number}/u;
const asciiDecimalDigits = (value: string) =>
	value.replace(/\p{Decimal_Number}/gu, (digit) => {
		const value = digit.codePointAt(0) ?? 0;
		if (value < 128) return digit;
		let start = value;
		while (decimalDigit.test(String.fromCodePoint(start - 1))) start--;
		return String((value - start) % 10);
	});

const digits = "[0-9](?:_?[0-9])*";
const nativeDecimal = new RegExp(
	`^[+-]?(?:${digits}(?:[.](?:${digits})?)?|[.]${digits})(?:[eE][+-]?${digits})?$`,
);

/** HQ's range query first applies Python float(), including its decimal digit
 * and grouping grammar. The Elasticsearch bound must still be finite. */
export function searchIndexedNumericValue(text: string): number | undefined {
	const decimal = asciiDecimalDigits(
		text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""),
	);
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
			zoned: boolean;
	  };

function timestampValue(
	day: number,
	time: Record<string, string | undefined>,
	indexBound: boolean,
): SearchTemporalValue | undefined {
	if (
		Number(time.hour) > 23 ||
		Number(time.minute ?? 0) > 59 ||
		Number(time.second ?? 0) > 59
	)
		return;
	const offset = time.zone;
	let delta = 0;
	const localFraction = microsOf(time.fraction);
	if (offset && offset !== "Z") {
		const fields = ISO_OFFSET.exec(offset.slice(1))?.groups;
		if (!fields) return;
		const magnitude = clockMicros(fields);
		if (magnitude >= DAY_MS * 1000) return;
		// HQ sends an offset with six fractional digits if the local
		// whole-second date needs an offset fraction. The index's Joda
		// mapping accepts only three there. A local fraction instead
		// makes HQ normalize to UTC before serializing the bound.
		if (
			indexBound &&
			localFraction === 0 &&
			magnitude >= 1000000 &&
			magnitude % 1000000 !== 0
		)
			return;

		// Python's parser makes a subsecond-only offset UTC.
		if (magnitude >= 1000000)
			delta = offset[0] === "-" ? -magnitude : magnitude;
	}
	const timeOfDay = clockMicros(time) - delta;
	const seconds = Math.floor(timeOfDay / 1000000);
	const microsecond = timeOfDay - seconds * 1000000;
	return {
		kind: "datetime",
		zoned: offset !== undefined,
		epochSecond: day / 1000 + seconds,
		microsecond,
		// HQ normalizes a datetime carrying a fraction and an offset to UTC
		// before serializing. Otherwise ES fills the native local second.
		fillsSecond: localFraction === 0 || microsecond === 0,
	};
}

/** The search parser tries Python date.fromisoformat and datetime.fromisoformat,
 * and the width-permissive Django fallback for each. Keep the original query
 * text on the wire. Preview binds the resulting calendar day or UTC instant. */
export function searchIndexedTemporalValue(
	text: string,
	indexBound = true,
	looseCalendarDay = true,
): SearchTemporalValue | undefined {
	const fallbackText = asciiDecimalDigits(text);
	const day =
		calendarValue(text) ??
		(looseCalendarDay && LOOSE_DAY.test(fallbackText)
			? calendarValue(fallbackText, true)
			: undefined);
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
		if (time) return timestampValue(isoDay, time, indexBound);
	}
	const fallback = LOOSE_DATETIME.exec(fallbackText)?.groups;
	if (fallback?.date === undefined) return;
	const fallbackDay = calendarValue(fallback.date, true);
	if (fallbackDay !== undefined)
		return timestampValue(fallbackDay, fallback, indexBound);
}

/** A text bound uses HQ's own date parser at query time. */
export function isSearchSystemDateText(
	expression: Expression,
	dataType: string | undefined,
): boolean {
	if (dataType !== "text") return false;
	if (expression.kind !== "term" || expression.term.kind !== "literal")
		return true;
	const { value, serverNumber } = expression.term;
	return (
		!serverNumber &&
		typeof value === "string" &&
		searchIndexedTemporalValue(value, false) !== undefined
	);
}

/** HQ's explicit double() casts a date to days since the Unix epoch.
 * A datetime conversion needs an explicit zone, as the native implementation
 * subtracts a timezone-aware epoch. The result remains a Python float. */
export function searchServerDoubleText(text: string): number | undefined {
	const temporal = searchIndexedTemporalValue(text, false);
	if (temporal?.kind === "date") return Date.parse(temporal.value) / DAY_MS;
	if (temporal?.kind === "datetime") {
		if (!temporal.zoned) return undefined;
		// Python's timedelta.total_seconds rounds from the signed integer
		// number of microseconds. Adding a fraction to a negative epoch
		// second first loses precision on either side of midnight.
		const unit = BigInt(1000000);
		const microseconds =
			BigInt(temporal.epochSecond) * unit + BigInt(temporal.microsecond);
		const negative = microseconds < BigInt(0);
		const magnitude = negative ? -microseconds : microseconds;
		const fraction = (magnitude % unit).toString().padStart(6, "0");
		return (
			Number(`${negative ? "-" : ""}${magnitude / unit}.${fraction}`) / 86400
		);
	}
	return searchIndexedNumericValue(text);
}

/** Lucene's whitespace tokenizer splits at Java's Character.isWhitespace. */
export const SEARCH_INDEX_WHITESPACE =
	"\t\n\u000B\f\r\u001C-\u001F \u1680\u2000-\u2006\u2008-\u200A\u2028\u2029\u205F\u3000";
const indexWordBreak = new RegExp(`[${SEARCH_INDEX_WHITESPACE}]+`, "u");
export function searchIndexWords(value: string): string[] {
	return value.split(indexWordBreak).filter((word) => word !== "");
}

/** HQ first attempts a decimal floating point number, then a date or an
 * instant. A bare time and arbitrary text do not define an ordering. */
export function searchIndexedValueKind(
	value: string,
): "number" | "date" | "datetime" | undefined {
	if (searchIndexedNumericValue(value) !== undefined) return "number";
	return searchIndexedTemporalValue(value)?.kind;
}

export function searchesCustomProperty(property: string): boolean {
	return (
		!isStandardCaseListProperty(property) &&
		!SYSTEM_DATETIME_CASE_PROPERTIES.has(property)
	);
}

/** HQ also indexes case headers beside custom properties for range reads.
 * The system date keys have their own timezone-aware comparison path. */
export function searchesIndexedPropertyRange(property: string): boolean {
	return !SYSTEM_DATETIME_CASE_PROPERTIES.has(property);
}

export function searchesTopLevelCaseKeyword(property: string): boolean {
	return (
		(property === "case_type" || isStandardCaseListProperty(property)) &&
		!SYSTEM_DATETIME_CASE_PROPERTIES.has(property)
	);
}

export function searchComparisonPropertyName(
	expression: Expression,
): string | undefined {
	if (expression.kind !== "term") return;
	if (expression.term.kind === "prop") return expression.term.property;
	if (expression.term.kind === "case-row-type") return "case_type";
}

/** The native index compares the property’s stored spelling. Ordering
 * chooses the numeric or date index from the value on the right. */
export function searchIndexedComparison(
	equality: boolean,
	left: Expression,
	leftType: string | undefined,
	right: Expression,
	rightType: string | undefined,
):
	| "number"
	| "date"
	| "datetime"
	| "exact-text"
	| "metadata-text"
	| "runtime"
	| undefined {
	const property = searchComparisonPropertyName(left);
	if (property === undefined || !leftType) return;
	const storedKey =
		left.kind === "term" &&
		left.term.kind === "prop" &&
		left.term.searchStoredKey;
	if (equality && !storedKey && searchesTopLevelCaseKeyword(property))
		return "metadata-text";
	if (
		equality
			? !storedKey && !searchesCustomProperty(property)
			: !searchesIndexedPropertyRange(property)
	)
		return;
	const value =
		right.kind === "term" && right.term.kind === "literal"
			? right.term.value
			: undefined;
	const number = rightType === "int" || rightType === "decimal";
	if (equality) {
		// Nova emits typed instants as a closed range when the property
		// itself is an instant. Direct wire terms retain their lexical type.
		if (leftType === "datetime" && rightType === "datetime") return "datetime";
		if (
			number ||
			rightType === "text" ||
			rightType === "time" ||
			rightType === "date" ||
			rightType === "datetime" ||
			rightType === "single_select"
		)
			return "exact-text";
		return;
	}
	if (number) return "number";
	if (rightType === "date" || rightType === "datetime") return rightType;
	// HQ's range parser chooses from the resolved bound, so a text input
	// can be numeric or temporal independently of the property's declaration.
	if (rightType === "text")
		return typeof value === "string"
			? searchIndexedValueKind(value)
			: "runtime";
}
