// lib/domain/temporalValues.ts
//
// The shapes a CommCare temporal answer actually carries on the wire, and
// the one adaptation Nova's storage schema forces on top of them. Every
// surface that turns a temporal value into something storable reads this
// module, so the form engine, the migration cast, the submission envelope,
// and the data-review editor cannot each invent their own spelling.
//
// Nova emits `xsd:date` / `xsd:time` / `xsd:dateTime` binds
// (`lib/commcare/xform/builder.ts`), so a deployed app's answers are
// JavaRosa `DateData` / `TimeData` / `DateTimeData`. What each writes:
//
//   date      2026-01-15                          DateData::uncast
//   time      14:30:00.000                        TimeData::uncast
//   datetime  2026-01-15T14:30:00.000-05:00       DateTimeData::uncast
//
// (`commcare-core/src/main/java/org/javarosa/core/model/data/*Data.java`.)
// The time/datetime split is deliberate, not an oversight: `TimeData` asks
// for `DateUtils.FORMAT_ISO8601_WALL_TIME`, whose only effect is to set the
// `suppressTimezone` flag on `DateUtils::formatTimeISO8601` so it returns
// before the offset block. A time answer is a WALL CLOCK with no zone; a
// datetime answer carries the offset of the zone it was entered in — the
// device's, and in Web Apps the browser's, since
// `formplayer`'s `SetBrowserValuesAspect::setValues` installs
// `BrowserValuesProvider` (reading `tz_offset_millis`) as the
// `DateUtils` timezone provider before every request.
//
// ── The one place Nova cannot match the wire ──
//
// A `time` case property compiles to `{format: "time"}` and a `datetime` to
// `{format: "date-time"}` (`lib/domain/expression/jsonSchema.ts`), which
// ajv-formats reads as RFC 3339 — where an offset is REQUIRED. So the naive
// wall clock `14:30:00.000` cannot be stored as-is. Nova therefore appends a
// `Z` STORAGE TAG to a time. The tag is a label on a wall clock, not a claim
// about an instant, and it is only safe because nothing reads a bare time as
// one:
//
//   - `format-date`'s applicability gate is `DATE_DATA_TYPES`
//     (`lib/domain/casePropertyTypes.ts`), which is `{date, datetime}` —
//     a time never reaches the viewer-local renderer.
//   - `NAIVE_TEMPORAL_TEXT_PATTERN` (`lib/case-store/sql/dataTypeTokens.ts`)
//     requires a leading calendar date, so a bare time never reaches the
//     zone pinning either.
//
// Widen either of those to include `time` and the tag silently becomes an
// instant, moving every stored wall clock by the viewer's offset.
//
// The tag is NOT stripped back off on the way in. The form engine holds a
// time exactly as the case store holds it, and the question widget renders
// that value — which it must do anyway, since neither `14:30:00.000` nor
// `14:30:00.000Z` is something to show a person. Stripping on read looked
// tidier (the instance would then hold what the device's instance holds)
// but bought nothing observable: a bare time parses to `null` in the XPath
// evaluator either way and no comparison can see the difference. What it
// cost was real — two separate preload paths and the typed case-property
// resolver each had to remember to strip, and a single miss meant the same
// property read one way through a field and another through an expression.
//
// Datetime needs no such tag: once the offset is real, the wire shape and
// the storage shape are the same string. The only divergence left is the
// whole-hour offset spelling — `formatTimeISO8601` writes `-05` where this
// module writes `-05:00`. Both denote the same instant and today's
// ajv-formats accepts both, but only the second is RFC 3339 canonical, so
// Nova stores the spelling that cannot be invalidated by a stricter
// validator later.

import { javaZoneOffsetMs } from "./javaZoneOffset";

/** The three kinds of temporal answer, spelled the same way by a field's
 *  `kind` and a case property's `data_type`. */
export type TemporalValueKind = "date" | "time" | "datetime";

/**
 * Calendar date, the one shape that is identical everywhere. Month and day
 * are range-checked but the calendar is not: `2026-02-30` passes here and
 * is caught by the schema, which stays the single authority on conformance.
 */
const DATE_ONLY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

/**
 * A time-of-day with optional seconds, fractional seconds, and trailing
 * zone designator, captured as one grammar rather than as a clock regex
 * plus a separate designator regex.
 *
 * Splitting them is what makes `2026-01-15` read as a clock carrying a
 * `-15` offset: a designator pattern anchored only at the end has no way
 * to know the text before it was never a time. Requiring the whole
 * fragment to parse at once removes the question.
 *
 * Every field is range-bound, so an hour like `99:00` is text this grammar
 * cannot read rather than a clock it happily rewrites into `99:00:00.000Z`
 * — a shape that looks canonical and that no schema accepts.
 */
const TIME_OF_DAY_RE =
	/^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?$/;

/** Midnight, in the wire's own spelling — what a bare date extends to. */
const WIRE_MIDNIGHT = "00:00:00.000";

const pad = (value: number, width: number): string =>
	String(value).padStart(width, "0");

/**
 * Normalize a time-of-day fragment to the wire's `HH:MM:SS.mmm`, dropping
 * any zone designator it carried.
 *
 * Milliseconds are padded rather than stripped because JavaRosa always
 * writes three of them, and matching that costs nothing: Postgres `::time`
 * — the cast a `time` property compiles through
 * (`POSTGRES_CAST_FOR_DATA_TYPE`) — parses both precisions to the same
 * value, so rows written before and after this rule compare and sort
 * identically with no migration.
 *
 * A fragment this cannot read is returned trimmed and unchanged; the
 * schema, not this function, is the authority on what conforms.
 */
export function wireTimeOfDay(fragment: string): string {
	const parsed = parseTimeOfDay(fragment);
	return parsed === null ? fragment.trim() : parsed.clock;
}

/** A time fragment split into its wall clock and its zone designator, or
 *  `null` when the text is not a time at all. */
function parseTimeOfDay(
	fragment: string,
): { clock: string; designator: string } | null {
	const match = TIME_OF_DAY_RE.exec(fragment.trim());
	if (match === null) return null;
	const [, hours, minutes, seconds, fraction, designator] = match;
	return {
		clock: `${pad(Number(hours), 2)}:${minutes}:${seconds ?? "00"}.${(fraction ?? "").padEnd(3, "0").slice(0, 3)}`,
		designator: canonicalDesignator(designator ?? ""),
	};
}

/**
 * A zone designator in the one spelling this module stores, `±HH:MM`.
 *
 * ISO 8601 also admits `-05` and `-0530`, and both reach here from imported
 * data, but RFC 3339 — which is what ajv-formats reads a `format: "time"` /
 * `"date-time"` against — admits neither. A designator that survived the
 * grammar is therefore rewritten rather than passed through, so every value
 * this module returns is one the storage schema accepts.
 *
 * `Z` and the absent designator are already canonical and pass straight out.
 */
function canonicalDesignator(designator: string): string {
	if (designator === "" || designator === "Z") return designator;
	const digits = designator.slice(1).replace(":", "");
	return `${designator[0]}${digits.slice(0, 2)}:${digits.length > 2 ? digits.slice(2) : "00"}`;
}

/**
 * The stored spelling of a time answer: the wire's wall clock plus the `Z`
 * storage tag the strict `format: "time"` schema requires. A fragment that
 * already carries an offset keeps it — an imported value's own zone is
 * authoritative and this function never overrides one.
 *
 * Text that is not a time comes back untouched, so a value the caller
 * reached here by mistake (a bare date arriving from the `date → time`
 * migration cast, say) still reads as itself in the cast-failure message
 * the person is shown, rather than as a mangled hybrid.
 */
export function storageTimeValue(fragment: string): string {
	const parsed = parseTimeOfDay(fragment);
	if (parsed === null) return fragment.trim();
	return `${parsed.clock}${parsed.designator === "" ? "Z" : parsed.designator}`;
}

/**
 * The wire's `HH:MM:SS.mmm` with whatever zone the fragment already
 * carried, and none added — `storageTimeValue` without the `Z` tag, and
 * `wireTimeOfDay` without the amnesia.
 *
 * This is the shape a DATETIME's clock half takes while its date half is
 * still missing. Neither sibling fits there: the `Z` tag belongs to a
 * standalone time answer and would later be mistaken for the whole
 * datetime's real offset, while dropping the designator would throw away
 * the zone an existing answer was entered in the moment someone cleared
 * its date.
 */
export function paddedTimeOfDay(fragment: string): string {
	const parsed = parseTimeOfDay(fragment);
	return parsed === null
		? fragment.trim()
		: `${parsed.clock}${parsed.designator}`;
}

/** Per-zone formatter cache — `Intl.DateTimeFormat` construction is the
 *  expensive part, and these are called once per temporal value written. */
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(zone: string): Intl.DateTimeFormat {
	const cached = zoneFormatters.get(zone);
	if (cached !== undefined) return cached;
	// An unrecognized zone falls back to UTC rather than throwing, so the
	// formatter is total for any zone a caller passes. The readers of a
	// worker's reported zone refuse one Nova cannot read before they get
	// here (`deviceTimeZone.ts::resolveDeviceTimeZone`).
	let formatter: Intl.DateTimeFormat;
	try {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			era: "short",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		});
	} catch {
		formatter = zoneFormatter("UTC");
	}
	zoneFormatters.set(zone, formatter);
	return formatter;
}

/** Milliseconds `zone` is ahead of UTC at an instant in the IANA history,
 * seconds included. The formatter reads whole seconds, so the instant is
 * floored to its second first. */
export function ianaZoneOffsetMs(zone: string, instantMs: number): number {
	const second = Math.floor(instantMs / 1000) * 1000;
	const parts = zoneFormatter(zone).formatToParts(new Date(second));
	const read = (type: Intl.DateTimeFormatPartTypes): number => {
		const part = parts.find((candidate) => candidate.type === type);
		return part === undefined ? 0 : Number(part.value);
	};
	// The formatter counts years in their era (proleptic Gregorian, 1 BC is
	// year 1 BC), so a BC year is turned back into an astronomical one.
	const eraYear = read("year");
	const era = parts.find((candidate) => candidate.type === "era")?.value;
	const year = era === "BC" ? 1 - eraYear : eraYear;
	// `hourCycle: "h23"` should already keep midnight at 0, but ICU has
	// historically reported 24 here and the modulo costs nothing. The fields
	// go through `setUTCFullYear`, never `Date.UTC`, which reads years 0-99 as
	// 1900-1999.
	const wall = new Date(0);
	wall.setUTCFullYear(year, read("month") - 1, read("day"));
	wall.setUTCHours(read("hour") % 24, read("minute"), read("second"), 0);
	return wall.getTime() - second;
}

/** Minutes `zone` is ahead of UTC at an instant, as `java.util.TimeZone`
 * gives it (`javaZoneOffset.ts`): the IANA offset from 1900 on, the zone's
 * standard offset before it. */
function zoneOffsetMinutesAt(zone: string, instantMs: number): number {
	const offsetMs = javaZoneOffsetMs(instantMs, (instant) =>
		ianaZoneOffsetMs(zone, instant),
	);
	return Math.round(offsetMs / 60_000);
}

function formatZoneOffset(offsetMinutes: number): string {
	if (offsetMinutes === 0) return "Z";
	const sign = offsetMinutes > 0 ? "+" : "-";
	const magnitude = Math.abs(offsetMinutes);
	return `${sign}${pad(Math.floor(magnitude / 60), 2)}:${pad(magnitude % 60, 2)}`;
}

/**
 * The canonical stored text of an INSTANT in `zone`: its wall clock there,
 * `YYYY-MM-DDTHH:MM:SS.mmm`, and the offset in force at that instant. This
 * is the text Core's `DateTimeData` holds for the instant
 * (`DateTimeData::uncast`), Nova-spelled `±HH:MM`.
 *
 * Total and exact: no wall clock is resolved, so an instant in a repeated
 * hour keeps its own occurrence's offset, and reading the text back by that
 * offset returns the same instant.
 */
export function instantDatetimeValue(instantMs: number, zone: string): string {
	const offsetMinutes = zoneOffsetMinutesAt(zone, instantMs);
	const wall = new Date(instantMs + offsetMinutes * 60_000);
	return `${pad(wall.getUTCFullYear(), 4)}-${pad(wall.getUTCMonth() + 1, 2)}-${pad(
		wall.getUTCDate(),
		2,
	)}T${pad(wall.getUTCHours(), 2)}:${pad(wall.getUTCMinutes(), 2)}:${pad(
		wall.getUTCSeconds(),
		2,
	)}.${pad(wall.getUTCMilliseconds(), 3)}${formatZoneOffset(offsetMinutes)}`;
}

/** CommCare HQ's spelling of a moment, which a stored text already holds. */
const HQ_INSTANT_TEXT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * A moment as CommCare HQ stores it: UTC, `YYYY-MM-DDTHH:MM:SS.ffffffZ`.
 * HQ's form processing rewrites every date-and-time text of a submission
 * to this (`corehq/form_processor/utils/xform.py::adjust_datetimes`, printed
 * by `dimagi/utils/parsing.py::json_format_datetime`). A JavaScript instant
 * holds milliseconds, so the last three fraction digits are zeros.
 *
 * The UTC year must have four digits, the years HQ's `datetime` holds; any
 * other instant has no such text and is refused, since a caller that reaches
 * one holds a value no device writes.
 */
export function hqInstantText(instantMs: number): string {
	const instant = new Date(instantMs);
	const year = instant.getUTCFullYear();
	if (!Number.isFinite(instantMs) || year < 0 || year > 9999)
		throw new RangeError(
			`The moment ${instantMs} ms after 1970 falls outside the years 0000 to 9999, so it has no text in CommCare HQ's spelling. Check the value before asking for its stored text.`,
		);
	return `${pad(year, 4)}-${pad(instant.getUTCMonth() + 1, 2)}-${pad(
		instant.getUTCDate(),
		2,
	)}T${pad(instant.getUTCHours(), 2)}:${pad(instant.getUTCMinutes(), 2)}:${pad(
		instant.getUTCSeconds(),
		2,
	)}.${pad(instant.getUTCMilliseconds(), 3)}000Z`;
}

/**
 * A moment as the text a case holds for it: CommCare HQ's spelling
 * (`hqInstantText`) where its UTC year has four digits. Otherwise the moment
 * at the whole-hour offset nearest UTC whose wall clock has a four-digit
 * year, `YYYY-MM-DDTHH:MM:SS.mmm±HH:00`, the kind of spelling a device keeps
 * for such a literal (`expression/instantOperand.ts::literalStoredInstantText`
 * keeps the literal's own); a moment no offset of at most 23 hours brings
 * into the years 0000 to 9999 is spelled at UTC with its year whole, which
 * the storage schema refuses. Total: it never throws.
 */
export function caseInstantText(instantMs: number): string {
	const year = new Date(instantMs).getUTCFullYear();
	if (Number.isFinite(instantMs) && year >= 0 && year <= 9999)
		return hqInstantText(instantMs);
	const edge = new Date(0);
	if (year > 9999) edge.setUTCFullYear(10000, 0, 1);
	else edge.setUTCFullYear(0, 0, 1);
	const hours =
		year > 9999
			? -Math.ceil((instantMs - edge.getTime() + 1) / 3_600_000)
			: Math.ceil((edge.getTime() - instantMs) / 3_600_000);
	const offsetMinutes = Math.abs(hours) <= 23 ? hours * 60 : 0;
	const wall = new Date(instantMs + offsetMinutes * 60_000);
	const wallYear = wall.getUTCFullYear();
	return `${wallYear < 0 ? "-" : ""}${pad(Math.abs(wallYear), 4)}-${pad(
		wall.getUTCMonth() + 1,
		2,
	)}-${pad(wall.getUTCDate(), 2)}T${pad(wall.getUTCHours(), 2)}:${pad(
		wall.getUTCMinutes(),
		2,
	)}:${pad(wall.getUTCSeconds(), 2)}.${pad(
		wall.getUTCMilliseconds(),
		3,
	)}${formatZoneOffset(offsetMinutes)}`;
}

/**
 * The text a date and time takes on a case: the instant
 * `storageDatetimeValue(text, zone)` names, as `hqInstantText`. A phone
 * writes this text too (`lib/commcare/xform/datetimeCaseValue.ts`), so the
 * order of a property's texts is the order of its moments. Text already in
 * CommCare HQ's spelling is returned as it is, its microseconds kept.
 *
 * Total: text the grammar cannot read, or whose date is no day of the
 * calendar (`2026-02-30`), comes back as `storageDatetimeValue` spells it,
 * for the schema to refuse; a moment whose UTC year has no four digits keeps
 * `storageDatetimeValue`'s spelling, which the schema accepts.
 */
export function caseDatetimeValue(text: string, zone: string): string {
	const trimmed = text.trim();
	if (HQ_INSTANT_TEXT_RE.test(trimmed)) return trimmed;
	const stored = storageDatetimeValue(trimmed, zone);
	const parsed = parseDatetime(stored);
	if (parsed === null || !calendarDayExists(parsed.wall.slice(0, 10)))
		return stored;
	const instantMs = Date.parse(stored);
	if (Number.isNaN(instantMs)) return stored;
	const year = new Date(instantMs).getUTCFullYear();
	return year < 0 || year > 9999 ? stored : hqInstantText(instantMs);
}

/** Whether `YYYY-MM-DD` names a day of the proleptic Gregorian calendar.
 * `Date.parse` rolls a day the month lacks into the next month, so a
 * canonicalizer that reads text into an instant asks this first. */
function calendarDayExists(date: string): boolean {
	const year = Number(date.slice(0, 4));
	const month = Number(date.slice(5, 7));
	const day = Number(date.slice(8, 10));
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days =
		month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
	return day >= 1 && day <= days;
}

/**
 * The zone designator a wall clock takes in `zone` — the offset in force at
 * the instant that wall clock denotes, not the offset in force today, so a
 * summer date entered in winter still gets its own side of DST.
 *
 * Resolve candidate instants using the offsets before and after the local
 * date. A repeated clock can match both offsets: choose its earlier instant.
 * A skipped clock matches neither: use the pre-transition offset, which moves
 * its interpreted instant forward by the gap. This is compatible
 * disambiguation, matching native Date and Temporal's default policy.
 *
 * The return value stamps the unchanged authored wall text, so a skipped
 * 02:30 in New York uses -05:00 (07:30Z), not the -04:00 offset of the
 * normalized 03:30 wall clock. Comparing offsets alone loses that distinction.
 */
export function zoneDesignatorForWallTime(wall: string, zone: string): string {
	const asIfUtc = Date.parse(`${wall}Z`);
	if (Number.isNaN(asIfUtc)) return "Z";
	const dayMs = 86_400_000;
	const offsets = [
		...new Set([
			zoneOffsetMinutesAt(zone, asIfUtc - dayMs),
			zoneOffsetMinutesAt(zone, asIfUtc),
			zoneOffsetMinutesAt(zone, asIfUtc + dayMs),
		]),
	];
	const matching = offsets.filter(
		(offset) => zoneOffsetMinutesAt(zone, asIfUtc - offset * 60_000) === offset,
	);
	// Larger offset subtracts to the earlier instant in a repeated clock;
	// smaller offset advances a nonexistent clock across a forward gap.
	return formatZoneOffset(
		matching.length > 0 ? Math.max(...matching) : Math.min(...offsets),
	);
}

/**
 * The stored — and, offset spelling aside, wire — shape of a datetime
 * answer: `YYYY-MM-DDTHH:MM:SS.mmm` plus the offset of `zone` at that wall
 * clock.
 *
 * `zone` is the caller's decision because the right answer differs by
 * surface, and getting it wrong is invisible until someone reads the value
 * back in another timezone. A value a person just entered takes the
 * VIEWER's zone, because Preview's contract is that the author's browser
 * stands in for the device (`compileTerm.ts`'s `viewerTimeZone`) and the
 * device stamps its own offset. A value being converted server-side with no
 * viewer takes `"UTC"`, the only deterministic reading available there.
 *
 * A value that already carries an offset keeps it and only has its time
 * part padded; a bare calendar date extends to midnight in `zone`; anything
 * unreadable is returned trimmed for the schema to reject.
 */
export function storageDatetimeValue(text: string, zone: string): string {
	const parsed = parseDatetime(text);
	if (parsed === null) return text.trim();
	return `${parsed.wall}${
		parsed.designator === ""
			? zoneDesignatorForWallTime(parsed.wall, zone)
			: parsed.designator
	}`;
}

/** A datetime fragment split into its wall clock and its zone designator,
 *  or `null` when the text is not a date-and-time at all. A bare calendar
 *  date reads as its own midnight, zoneless — the caller stamps it. */
function parseDatetime(
	text: string,
): { wall: string; designator: string } | null {
	const trimmed = text.trim();
	if (DATE_ONLY_RE.test(trimmed)) {
		return { wall: `${trimmed}T${WIRE_MIDNIGHT}`, designator: "" };
	}
	const separator = trimmed.indexOf("T");
	if (separator === -1) return null;
	const datePart = trimmed.slice(0, separator);
	if (!DATE_ONLY_RE.test(datePart)) return null;
	const time = parseTimeOfDay(trimmed.slice(separator + 1));
	if (time === null) return null;
	return { wall: `${datePart}T${time.clock}`, designator: time.designator };
}

/**
 * Whether the canonicalizers can READ `value` as a `kind` — whether it can
 * become a stored answer, not whether it already is one.
 *
 * That distinction is the whole point. "Already canonical" is a much
 * narrower question, and asking it where this one belongs rejects values
 * the storage schema accepts: `08:45:00Z` is a perfectly good RFC 3339
 * time that the pre-millisecond writer left in thousands of rows, and
 * `2026-01-15` is what a `today()` default puts in a datetime slot. Both
 * canonicalize correctly at the storage boundary and neither is anything a
 * person needs to be told about.
 *
 * So the form engine asks THIS before letting an answer through, and the
 * only text it turns away is text no canonicalizer could ever make storable
 * — the half-typed `2:3` a person is still in the middle of.
 *
 * It is also not `canonicalizer(value) === value`, which would be the third
 * wrong question: every canonicalizer here is total and returns unreadable
 * text untouched, so that comparison calls `"sometime tuesday"` a time.
 *
 * Shape only. A `2026-02-30` clears every gate here and is rejected by the
 * storage schema, which stays the authority on conformance.
 */
export function isReadableTemporalValue(
	kind: TemporalValueKind,
	value: string,
): boolean {
	switch (kind) {
		case "date":
			return DATE_ONLY_RE.test(value);
		case "time":
			return parseTimeOfDay(value) !== null;
		case "datetime":
			return parseDatetime(value) !== null;
	}
}

/**
 * The wall clock a STORED time carries — `HH:MM:SS.mmm` — or `null` when
 * the text is not one.
 *
 * What decides is whether the text bears a machine's fingerprints, and the
 * question behind that is the one a widget actually has: is this mine to
 * reformat, or is it the person's own half-finished typing? Two marks
 * answer it, and hand-typing leaves neither — a zone designator, which
 * every stored time carries because the schema requires one and which
 * `lib/ui/clockTime.ts::parseClockTime` does not even accept; or the full
 * `HH:MM:SS.mmm` padding, which that parser cannot produce. So a field can
 * project `08:45:00Z` to "8:45 AM" and leave a mid-typed "2:30" exactly as
 * typed, rather than rewriting it to "2:30 AM" under someone still
 * reaching for PM.
 *
 * The padded-but-zoneless case is not hypothetical: it is precisely a
 * datetime's clock half, whose zone lives on the whole value rather than
 * on the clock.
 *
 * Padding, not canonicality, is what this reads through in the other
 * direction too: a value that predates the millisecond rule projects the
 * same as one that follows it.
 */
export function storedWallClock(fragment: string): string | null {
	const parsed = parseTimeOfDay(fragment);
	if (parsed === null) return null;
	const machineWritten =
		parsed.designator !== "" || fragment.trim() === parsed.clock;
	return machineWritten ? parsed.clock : null;
}
