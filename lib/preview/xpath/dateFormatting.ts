// lib/preview/xpath/dateFormatting.ts
//
// Client-side implementation of JavaRosa's `DateUtils.format` pattern
// language. The XPath evaluator and the case-list Preview both call this
// helper so authored date styles have one Preview meaning. Unknown/unsupported
// escapes are reported explicitly; callers choose an honest, context-specific
// fallback instead of silently approximating the saved format.

import {
	COMMCARE_DAY_NAMES_LONG,
	COMMCARE_DAY_NAMES_SHORT,
	COMMCARE_MONTH_NAMES_LONG,
	COMMCARE_MONTH_NAMES_SHORT,
	type CommCareDateFormatToken,
	parseCommCareDatePattern,
} from "@/lib/domain/commCareDatePattern";
import { resolveCommCareDatePattern } from "@/lib/domain/dateFormats";
import { javaZoneName } from "./coreDays";
import type { XPathDate } from "./types";

interface DateFields {
	readonly year: number;
	readonly month: number;
	readonly day: number;
	readonly hour: number;
	readonly minute: number;
	readonly second: number;
	readonly milliseconds: number;
	readonly dayOfWeek: number;
	readonly timezoneOffsetMinutes: number;
}

export type CommCareDateFormatResult =
	| { readonly kind: "formatted"; readonly text: string }
	| { readonly kind: "unsupported-pattern" };

/**
 * Format a parsed XPath date using the same supported escapes as JavaRosa's
 * `DateUtils.format`. Nova currently emits one English locale, so month/day
 * names intentionally match JavaRosa's default English calendar strings.
 */
export function formatCommCareDate(
	value: XPathDate,
	authoredPattern: string,
): CommCareDateFormatResult {
	return formatConcreteCommCareDate(
		value,
		resolveCommCareDatePattern(authoredPattern),
	);
}

/**
 * Format a value using the exact JavaRosa pattern supplied. Case-list date
 * columns store this concrete wire pattern directly; unlike `format-date`
 * expressions, their string slot has no semantic-preset vocabulary.
 */
export function formatConcreteCommCareDate(
	value: XPathDate,
	pattern: string,
): CommCareDateFormatResult {
	const parsed = parseCommCareDatePattern(pattern);
	if (parsed.kind === "unsupported-pattern") {
		return { kind: "unsupported-pattern" };
	}
	const fields = dateFields(value);
	let text = "";

	for (const segment of parsed.segments) {
		if (segment.kind === "literal") {
			text += segment.text;
			continue;
		}
		text += tokenValue(segment.token, fields);
	}

	return { kind: "formatted", text };
}

/** `DateUtils.format(Date, String)` reads `getFields(d)`: the local fields of
 * the instant Core's `Date` holds, in Java's calendar (Julian before
 * 1582-10-15, the year counted in its era), and `%Z` from that instant's
 * offset. A date-only value is its local midnight, which a zone that skips
 * midnight shows as the first hour after the gap, as Core does. */
function dateFields(value: XPathDate): DateFields {
	const fields = value.localFields();
	return {
		year: fields.year,
		month: fields.month,
		day: fields.day,
		hour: fields.hour,
		minute: fields.minute,
		second: fields.second,
		milliseconds: fields.millisecond,
		dayOfWeek: fields.dayOfWeek,
		timezoneOffsetMinutes: fields.offsetMinutes,
	};
}

function tokenValue(
	token: CommCareDateFormatToken,
	fields: DateFields,
): string {
	switch (token) {
		case "%":
			return "%";
		case "Y":
			return pad(fields.year, 4);
		case "y":
			// DateUtils.format drops the first two digits even past year 9999.
			return pad(fields.year, 4).slice(2);
		case "m":
			return pad(fields.month, 2);
		case "n":
			return String(fields.month);
		case "B":
			return COMMCARE_MONTH_NAMES_LONG[fields.month - 1];
		case "b":
			return COMMCARE_MONTH_NAMES_SHORT[fields.month - 1];
		case "d":
			return pad(fields.day, 2);
		case "e":
			return String(fields.day);
		case "H":
			return pad(fields.hour, 2);
		case "h":
			return String(fields.hour);
		case "M":
			return pad(fields.minute, 2);
		case "S":
			return pad(fields.second, 2);
		case "3":
			return pad(fields.milliseconds, 3);
		case "A":
			return COMMCARE_DAY_NAMES_LONG[fields.dayOfWeek];
		case "a":
			return COMMCARE_DAY_NAMES_SHORT[fields.dayOfWeek];
		case "w":
			return String(fields.dayOfWeek);
		case "Z":
			return formatTimezoneOffset(fields.timezoneOffsetMinutes);
	}
}

function pad(value: number, length: number): string {
	return String(value).padStart(length, "0");
}

/** String.valueOf(java.util.Date) in a choice cast or an XPath diagnostic. */
export function javaDateString(value: XPathDate): string {
	const local = value.localFields();
	const day = COMMCARE_DAY_NAMES_SHORT[local.dayOfWeek];
	const month = COMMCARE_MONTH_NAMES_SHORT[local.month - 1];
	const time = [local.hour, local.minute, local.second]
		.map((field) => pad(field, 2))
		.join(":");
	return `${day} ${month} ${pad(local.day, 2)} ${time} ${javaZoneName(value.instant())} ${local.year}`;
}

/**
 * JavaRosa's `%Z` shape (`commcare-core
 * DateUtils.getOffsetInStandardFormat`) keys on the HOURS field, not the
 * total offset: `Z` whenever the truncated hour count is zero — so a
 * ±30-minute offset renders `Z:30`, sign dropped — else `±HH`, with `:MM`
 * appended whenever the minute remainder is nonzero. The SQL token
 * compiler (`lib/case-store/sql/compileExpression.ts::
 * compileTimezoneOffsetToken`) emits the same shape.
 */
export function formatTimezoneOffset(offsetMinutes: number): string {
	// Core divides an offset in milliseconds by integer arithmetic, so the
	// seconds of a local mean time Java's zone holds from 1900 on (Kolkata's
	// +5:21:10) are truncated away.
	const wholeMinutes = Math.trunc(offsetMinutes);
	const hours = Math.trunc(wholeMinutes / 60);
	const head =
		hours > 0
			? `+${pad(hours, 2)}`
			: hours === 0
				? "Z"
				: `-${pad(Math.abs(hours), 2)}`;
	const remainderMinutes = Math.abs(wholeMinutes) % 60;
	return remainderMinutes === 0 ? head : `${head}:${pad(remainderMinutes, 2)}`;
}
