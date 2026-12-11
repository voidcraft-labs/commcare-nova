import {
	isStandardCaseListProperty,
	SYSTEM_DATETIME_CASE_PROPERTIES,
} from "../standardCaseProperties";
import { hqAsciiDecimalDigits, hqFiniteFloat } from "./hqDecimalText";
import type { Expression } from "./types";

/** HQ's range query applies Python float() first. Elasticsearch accepts finite bounds. */
export const searchIndexedNumericValue = hqFiniteFloat;

const ISO_DAY =
	/^(?<year>[0-9]{4})(?:-(?<month>[0-9]{2})-(?<day>[0-9]{2})|(?<basicMonth>[0-9]{2})(?<basicDay>[0-9]{2}))$/;
const ISO_WEEK =
	/^(?<year>[0-9]{4})(?:-W(?<week>[0-9]{2})(?:-(?<day>[1-7]))?|W(?<basicWeek>[0-9]{2})(?<basicDay>[1-7])?)$/;
// Django's fallback uses Python's $ and Unicode \s. Only that fallback
// permits a trailing LF on a date, and its whitespace differs from JS's.
const LOOSE_DAY =
	/^(?<year>[0-9]{4})-(?<month>[0-9]{1,2})-(?<day>[0-9]{1,2})\n?$/;
const LOOSE_DATETIME =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: Python Unicode whitespace includes the ASCII information separators.
	/^(?<date>[0-9]{4}-[0-9]{1,2}-[0-9]{1,2})[T ](?<hour>[0-9]{1,2}):(?<minute>[0-9]{1,2})(?::(?<second>[0-9]{1,2})(?:[.,](?<fraction>[0-9]{1,12}))?)?[\p{White_Space}\u001c-\u001f]*(?<zone>Z|[+-][0-9]{2}(?::?[0-9]{2})?)?\n?$/u;
const DAY_MS = 86400000;

/** Days from 1970-01-01 to CPython's first and last calendar dates. */
export const SEARCH_MIN_EPOCH_DAY = -719162;
export const SEARCH_MAX_EPOCH_DAY = 2932896;

export function searchAcceptsEpochDays(
	days: number,
	type: "date" | "datetime",
) {
	return (
		days >= SEARCH_MIN_EPOCH_DAY &&
		(type === "date"
			? Number.isInteger(days) && days <= SEARCH_MAX_EPOCH_DAY
			: days < SEARCH_MAX_EPOCH_DAY + 1)
	);
}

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
	if (
		year > 0 &&
		index > 0 &&
		date < weekOne(year + 1) &&
		date < Date.UTC(10000, 0, 1)
	)
		return date;
}

const utf8 = new TextEncoder();

function dateFromIsoformat(text: string) {
	if (/\p{Surrogate}/u.test(text)) return;
	const bytes = utf8.encode(text).length;
	if (bytes !== 7 && bytes !== 8 && bytes !== 10) return;
	// The native eight-digit calendar branch consumes eight ASCII bytes even
	// when date.fromisoformat entered it with ten bytes.
	const compact = /^(?:[0-9]{8}|[0-9]{4}W[0-9]{2}[1-7])/.test(text);
	return calendarValue(compact ? text.slice(0, 8) : text);
}

function isoDateTimeSeparator(text: string) {
	if (text[4] === "-") {
		if (text[5] !== "W") return 10;
		if (text[8] !== "-") return 8;
		// Ambiguous extended week dates prefer the hyphen as the clock
		// separator when the alternative would use a digit as separator.
		return /^[0-9]$/.test(text[10] ?? "") ? 8 : 10;
	}
	if (text[4] !== "W") return 8;
	// A compact week date can itself end in a weekday. The clock is
	// paired digits, so a leading run resolves a numeric separator.
	const digits = text.slice(7).match(/^[0-9]*/)?.[0].length ?? 0;
	if (digits < 2) return 7 + digits;
	return digits % 2 === 1 ? 7 : 8;
}

const microsOf = (fraction: string | undefined) =>
	Number((fraction ?? "").slice(0, 6).padEnd(6, "0"));

/** CPython reads the clock in two-digit parts before reading up to six
 * fractional digits. A basic clock can carry its fraction without a dot.
 * When a zone follows, the clock reader also accepts its one remaining byte
 * after a complete part, or a suffix after the six fractional digits. */
function isoClock(text: string, beforeZone = false) {
	const names = ["hour", "minute", "second"] as const;
	const parts: Partial<Record<(typeof names)[number] | "fraction", string>> =
		{};
	let at = 0;
	const separated = text[2] === ":";
	for (const name of names) {
		const digits = text.slice(at, at + 2);
		if (!/^[0-9]{2}$/.test(digits)) return;
		parts[name] = digits;
		at += 2;
		if (at === text.length) return parts;
		const following = text[at];
		if (following === "." || following === ",") {
			at += 1;
			break;
		}
		if (at + 1 === text.length)
			return beforeZone && following.charCodeAt(0) < 128 ? parts : undefined;
		if (separated) {
			if (following !== ":") return;
			at += 1;
		}
	}
	const rest = text.slice(at);
	const fraction = rest.slice(0, 6);
	if (/^[0-9]{1,6}$/.test(fraction) && (beforeZone || /^[0-9]+$/.test(rest)))
		return { ...parts, fraction };
}

function isoTime(text: string) {
	const zoneAt = text.search(/[Z+-]/);
	const zone = zoneAt === -1 ? undefined : text.slice(zoneAt);
	if (zone?.startsWith("Z") && zone !== "Z") return;
	const clock = isoClock(
		zone === undefined ? text : text.slice(0, zoneAt),
		zone !== undefined,
	);
	if (clock) return { ...clock, zone };
}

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
		const fields = isoClock(offset.slice(1));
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
	parseAs: "date" | "datetime" | "either" = "either",
): SearchTemporalValue | undefined {
	const fallbackText = hqAsciiDecimalDigits(text);
	const day =
		parseAs === "datetime"
			? calendarValue(text)
			: (dateFromIsoformat(text) ??
				(LOOSE_DAY.test(fallbackText)
					? calendarValue(fallbackText, true)
					: undefined));
	if (day !== undefined)
		return { kind: "date", value: new Date(day).toISOString().slice(0, 10) };
	if (parseAs === "date") return;
	const separatorAt = isoDateTimeSeparator(text);
	const isoDay = calendarValue(text.slice(0, separatorAt));
	const separator = text.codePointAt(separatorAt);
	if (isoDay !== undefined && separator !== undefined) {
		const clock = text.slice(separatorAt + (separator > 0xffff ? 2 : 1));
		const time = isoTime(clock);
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
	// HQ compares an indexed property to a request value. Two record-row
	// reads do not select an indexing rule based on the right declaration.
	if (
		property === undefined ||
		!leftType ||
		searchComparisonPropertyName(right) !== undefined
	)
		return;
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
