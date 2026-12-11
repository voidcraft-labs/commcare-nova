/**
 * Core's date behaviour in four device zones, one table held on both sides:
 * `coreDateParity.test.ts` evaluates each row with Preview's evaluator under
 * each zone, and `proof/native/core/CoreDateParityRuntimeTest.java` evaluates
 * the same rows with CommCare Core in a test JVM started in each zone (the
 * producer `proof/native/producers/emit-expression-evidence.ts` writes this
 * table as `/expression/core-date-parity.json`). Every expected value is
 * Core's, read from Core's code at the pin: `DateUtils.java`
 * (`daysSinceEpoch`, `dateAdd`, `fractionalDaysSinceEpoch`, `roundDate`,
 * `parseDateTime`, `format`, `formatTimeISO8601`), `FunctionUtils.java`
 * (`toDate`, `expandDateSafe`, `toDouble`, `toNumeric`), the `XPath*Func`
 * date functions and `XpathCoalesceFunc`, with the JDK's wall-clock rule (a
 * repeated hour resolves to its later occurrence, a skipped one forward by the
 * gap).
 *
 * The clock is fixed at 01:15 EDT on 1 November 2026, inside New York's
 * repeated hour. Each value is a string; a result that is a number is
 * compared numerically within 1e-9, any other result as text. A row whose
 * evaluation Core refuses names the exception Core throws (`throws`) in
 * place of a value, and Preview must refuse it too.
 *
 * Node storage, by how the device holds the value:
 * - `datetime`: an answer entered through the widget, `DateTimeData` of the
 *   instant `value` names.
 * - `date`: a date answer, `DateData` of the local midnight of `value`.
 * - `text`: `StringData` of `value`; an empty `value` is a blank node.
 * - `setvalue-datetime`: text a setvalue writes into a datetime bind, held as
 *   Core's cast holds it (`DateTimeData.cast`, `DateUtils.parseDateTime`).
 * - `datetime-uncast`: `StringData` of the text Core's `DateTimeData.uncast`
 *   writes for the instant `value` names, the text a setvalue of a date and
 *   time hands its cast and a submission carries.
 * - `time`: a time answer, `TimeData` cast from `value` (`TimeData.cast`),
 *   which reads back as its wall clock with no zone (`TimeData.uncast`).
 */

export type CoreDateParityZone = "utc" | "new-york" | "kolkata" | "kiritimati";

/** Each zone label's IANA zone, as `proof/native/families.py::ZONES` names it. */
export const CORE_DATE_PARITY_ZONES: Readonly<
	Record<CoreDateParityZone, string>
> = {
	utc: "UTC",
	"new-york": "America/New_York",
	kolkata: "Asia/Kolkata",
	kiritimati: "Pacific/Kiritimati",
};

export interface CoreDateParityNode {
	readonly name: string;
	readonly held:
		| "datetime"
		| "date"
		| "text"
		| "setvalue-datetime"
		| "datetime-uncast"
		| "time";
	readonly value: string;
}

/** The exceptions a refused row's evaluation throws in Core. */
export type CoreDateParityRefusal =
	| "XPathTypeMismatchException"
	| "NullPointerException";

interface CoreDateParityRowBase {
	readonly id: string;
	readonly xpath: string;
	readonly nodes?: readonly CoreDateParityNode[];
}

/** A row Core evaluates to a value in each zone. */
export interface CoreDateParityValueRow extends CoreDateParityRowBase {
	readonly expect: Readonly<Record<CoreDateParityZone, string>>;
}

/** A row whose evaluation Core refuses in every zone. */
export interface CoreDateParityRefusedRow extends CoreDateParityRowBase {
	readonly throws: CoreDateParityRefusal;
}

export type CoreDateParityRow =
	| CoreDateParityValueRow
	| CoreDateParityRefusedRow;

export interface CoreDateParityTable {
	readonly schemaVersion: 2;
	readonly fixedClock: string;
	readonly rows: readonly CoreDateParityRow[];
}

const same = (value: string): Record<CoreDateParityZone, string> => ({
	utc: value,
	"new-york": value,
	kolkata: value,
	kiritimati: value,
});

/** A datetime answer away from every transition: 15:45Z on 10 March 2026 is
 * 11:45 EDT, 21:15 IST and 05:45 on 11 March in Kiritimati. */
const answer = {
	name: "dt",
	held: "datetime",
	value: "2026-03-10T15:45:00.000Z",
} as const;
/** A date answer on the first day of 2026, calendar day 20454. */
const day = { name: "day", held: "date", value: "2026-01-01" } as const;
/** Two widget answers in New York's repeated hour: 01:45 EDT and the later
 * 01:15 EST. */
const earlierAnswer = {
	name: "fa",
	held: "datetime",
	value: "2026-11-01T05:45:00.000Z",
} as const;
const laterAnswer = {
	name: "fb",
	held: "datetime",
	value: "2026-11-01T06:15:00.000Z",
} as const;
const blank = { name: "blank", held: "text", value: "" } as const;
/** A widget answer at 07:00 UTC on proleptic Gregorian 0100-02-27, which
 * Java's calendar reads as Julian 0100-02-29 in every zone: Java reads an
 * instant before 1900 at the zone's standard offset, and 07:00Z is that day
 * from New York's -05:00 to Kiritimati's +14:00. */
const julianLeapAnswer = {
	name: "jdt",
	held: "datetime",
	value: "0100-02-27T07:00:00.000Z",
} as const;
/** Core's day number of Julian 0100-02-29 (proleptic Gregorian 0100-02-27)
 * in the device's zone: one past Julian 0100-02-28's, whose date Core reads.
 * It is -682946 in three zones and one less in Kiritimati, whose +14:00 before
 * 1900 sits more than twelve hours from its 1970 offset. */
const JULIAN_LEAP_DAY = "(number(date('0100-02-28')) + 1)";
/** Widget answers one second either side of 1900-01-01T00:00:00Z, where
 * Java's zone history begins (`lib/domain/javaZoneOffset.ts`). */
const cutoffBefore = {
	name: "before",
	held: "datetime",
	value: "1899-12-31T23:59:59.000Z",
} as const;
const cutoffAfter = {
	name: "after",
	held: "datetime",
	value: "1900-01-01T00:00:01.000Z",
} as const;
/** A time answer, and a date answer beside it, joined as the date-and-time
 * split joins them: 10:30 on 4 March 2026, before New York's change. */
const clock = { name: "t", held: "time", value: "10:30:00" } as const;
const splitDay = { name: "d", held: "date", value: "2026-03-04" } as const;
const CLOCK_KEEPING_JOIN =
	"format-date(date(format-date(if(/data/d = '' or /data/t = '', '', concat(/data/d, 'T', /data/t)), '%Y-%m-%dT%H:%M:%S.%3%Z')), '%Y-%m-%dT%H:%M:%S.%3%Z')";
const castOf = (value: string) =>
	[{ name: "cast", held: "setvalue-datetime", value }] as const;
const CAST_TEXT = "format-date(coalesce(/data/cast, ''), '%Y-%m-%dT%H:%M%Z')";

export const CORE_DATE_PARITY: CoreDateParityTable = {
	schemaVersion: 2,
	fixedClock: "2026-11-01T05:15:00.000Z",
	rows: [
		// Core's day number (`daysSinceEpoch`) and its inverse (`dateAdd` from
		// the local 1970 epoch): Kiritimati's offset grew by 24h40m since 1970, so
		// both shift by a day there and still round-trip.
		{
			id: "core-day-20453",
			xpath: "string(date(20453))",
			expect: { ...same("2025-12-31"), kiritimati: "2026-01-01" },
		},
		{
			id: "core-day-20453.7",
			xpath: "string(date(20453.7))",
			expect: { ...same("2025-12-31"), kiritimati: "2026-01-01" },
		},
		{
			id: "core-days-2026-01-01",
			xpath: "number(date('2026-01-01'))",
			expect: { ...same("20454"), kiritimati: "20453" },
		},
		{
			id: "core-day-round-trip",
			xpath: "string(date(number(date('2026-01-01'))))",
			expect: same("2026-01-01"),
		},
		{
			id: "core-days-text",
			xpath: "number('2026-01-01')",
			expect: { ...same("20454"), kiritimati: "20453" },
		},
		{
			id: "r10",
			xpath: "number(/data/day)",
			nodes: [day],
			expect: { ...same("20454"), kiritimati: "20453" },
		},
		{ id: "today", xpath: "string(today())", expect: same("2026-11-01") },
		{
			id: "today-plus-one",
			xpath: "string(today() + 1)",
			expect: { ...same("20759"), kiritimati: "20758" },
		},
		{
			id: "today-plus-one-date",
			xpath: "string(date(today() + 1))",
			expect: same("2026-11-02"),
		},
		// The wire's date-add lowering, as `toWire` prints it.
		{
			id: "date-add-days",
			xpath: "string(date(floor(date('2026-01-01') + 30)))",
			expect: same("2026-01-31"),
		},
		{
			id: "date-add-hours",
			xpath: "string(date(floor(date('2026-01-01') + 36 div 24)))",
			expect: same("2026-01-02"),
		},
		// A node holding a Date is rounded by `toDate` and `expandDateSafe`; a
		// direct Date (through `coalesce`, which unpacks) keeps its clock.
		{
			id: "o2a",
			xpath: "format-date(/data/dt, '%H')",
			nodes: [answer],
			expect: same("00"),
		},
		{
			id: "o2b",
			xpath: "format-date(date(/data/dt), '%H')",
			nodes: [answer],
			expect: same("00"),
		},
		{
			id: "o2c",
			xpath: "double(date(/data/dt))",
			nodes: [answer],
			expect: { ...same("20522"), kiritimati: "20523" },
		},
		{
			id: "o2d",
			xpath: "format-date(coalesce(/data/dt, ''), '%H')",
			nodes: [answer],
			expect: { utc: "15", "new-york": "11", kolkata: "21", kiritimati: "05" },
		},
		{
			id: "string-datetime-node",
			xpath: "string(/data/dt)",
			nodes: [answer],
			expect: { ...same("2026-03-10"), kiritimati: "2026-03-11" },
		},
		// `double` of a node goes through `toNumeric`: Kiritimati's local day is
		// 20523 and Core's day number for it 20522.
		{
			id: "r3",
			xpath: "double(/data/dt)",
			nodes: [answer],
			expect: same("20522"),
		},
		// `double` of a direct Date is `fractionalDaysSinceEpoch`, the wall clock.
		{
			id: "r4",
			xpath: "double(now())",
			expect: {
				utc: "20758.21875",
				"new-york": "20758.052083333332",
				kolkata: "20758.447916666668",
				kiritimati: "20758.802083333332",
			},
		},
		{
			id: "now-format",
			xpath: "format-date(now(), '%H:%M%Z')",
			expect: {
				utc: "05:15Z",
				"new-york": "01:15-04",
				kolkata: "10:45+05:30",
				kiritimati: "19:15+14",
			},
		},
		{
			id: "date-node-midnight",
			xpath: "format-date(/data/day, '%H%Z')",
			nodes: [day],
			expect: {
				utc: "00Z",
				"new-york": "00-05",
				kolkata: "00+05:30",
				kiritimati: "00+14",
			},
		},
		{
			id: "calendar-nepali-midnight",
			xpath: "format-date-for-calendar(/data/dtm, 'nepali', '%Y-%m-%d')",
			nodes: [
				{ name: "dtm", held: "datetime", value: "2017-07-15T23:30:00.000Z" },
			],
			expect: {
				utc: "2074-03-31",
				"new-york": "2074-03-31",
				kolkata: "2074-04-01",
				kiritimati: "2074-04-01",
			},
		},
		// A widget answer at 01:15 EST is held at its own instant, after the
		// 01:45 EDT answer, with the offset of its own side of the transition.
		{
			id: "d5",
			xpath: "format-date(coalesce(/data/fb, ''), '%H:%M%Z')",
			nodes: [laterAnswer],
			expect: {
				utc: "06:15Z",
				"new-york": "01:15-05",
				kolkata: "11:45+05:30",
				kiritimati: "20:15+14",
			},
		},
		{
			id: "d7",
			xpath:
				"string(double(coalesce(/data/fb, '')) > double(coalesce(/data/fa, '')))",
			nodes: [earlierAnswer, laterAnswer],
			expect: { ...same("true"), "new-york": "false" },
		},
		{
			id: "d8",
			xpath: "double(coalesce(/data/fb, '')) - double(coalesce(/data/fa, ''))",
			nodes: [earlierAnswer, laterAnswer],
			expect: {
				...same("0.020833333333333332"),
				"new-york": "-0.020833333333333332",
			},
		},
		// Text a setvalue writes into a datetime bind: an explicit offset is
		// converted to the device's clock, the written date is kept, and the
		// wall clock is resolved as `java.util.Calendar` resolves it.
		{
			id: "cast-repeated-hour",
			xpath: CAST_TEXT,
			nodes: castOf("2026-11-01T01:45:00.000-04:00"),
			expect: {
				utc: "2026-11-01T05:45Z",
				"new-york": "2026-11-01T01:45-05",
				kolkata: "2026-11-01T11:15+05:30",
				kiritimati: "2026-11-01T19:45+14",
			},
		},
		{
			id: "cast-z-day-late",
			xpath: CAST_TEXT,
			nodes: castOf("2026-01-02T04:30:00.000Z"),
			expect: {
				utc: "2026-01-02T04:30Z",
				"new-york": "2026-01-02T23:30-05",
				kolkata: "2026-01-02T10:00+05:30",
				kiritimati: "2026-01-02T18:30+14",
			},
		},
		{
			id: "cast-skipped-hour",
			xpath: CAST_TEXT,
			nodes: castOf("2026-03-08T02:30:00"),
			expect: {
				utc: "2026-03-08T02:30Z",
				"new-york": "2026-03-08T03:30-04",
				kolkata: "2026-03-08T02:30+05:30",
				kiritimati: "2026-03-08T02:30+14",
			},
		},
		// What a `now()` default writes in New York at the fixed clock: Core's
		// `DateTimeData.uncast` of 01:15 EDT, stamped with the offset at that
		// day's midnight. The cast then moves it to 01:15 EST. The native class
		// checks this text against Core's own uncast in New York.
		{
			id: "cast-now-default-repeated-hour",
			xpath: CAST_TEXT,
			nodes: castOf("2026-11-01T01:15:00.000-04"),
			expect: {
				utc: "2026-11-01T05:15Z",
				"new-york": "2026-11-01T01:15-05",
				kolkata: "2026-11-01T10:45+05:30",
				kiritimati: "2026-11-01T19:15+14",
			},
		},
		// Java's calendar (`Calendar.getInstance()`, a GregorianCalendar): fields
		// before 1582-10-15 are Julian both ways, so Julian 1500-01-01 is day
		// -171655 (proleptic Gregorian 1500-01-10). Java reads every instant
		// before 1900 at the zone's standard offset, so Kiritimati's +14:00 sits
		// 24h40m from its 1970 offset there too and counts one day less, and
		// `date(n)` lands one day later.
		{
			id: "julian-days",
			xpath: "number(date('1500-01-01'))",
			expect: { ...same("-171655"), kiritimati: "-171656" },
		},
		{
			id: "julian-text",
			xpath: "string(date('1500-01-01'))",
			expect: same("1500-01-01"),
		},
		{
			id: "julian-weekday",
			xpath: "format-date(date('1500-03-01'), '%Y-%m-%d %a')",
			expect: same("1500-03-01 Sun"),
		},
		{
			id: "julian-day-number",
			xpath: "string(date(-200000))",
			expect: { ...same("1422-05-25"), kiritimati: "1422-05-26" },
		},
		{
			id: "julian-day-number-round-trip",
			xpath: "number(date(-200000))",
			expect: same("-200000"),
		},
		// A date in the cutover's gap is read as Julian, ten days on.
		{
			id: "cutover-gap",
			xpath: "string(date('1582-10-10'))",
			expect: same("1582-10-20"),
		},
		{
			id: "cutover-next-day",
			xpath: "string(date(number(date('1582-10-04')) + 1))",
			expect: same("1582-10-15"),
		},
		// `formatDateISO8601` prints the year unpadded.
		{
			id: "year-50-text",
			xpath: "string(date('0050-01-01'))",
			expect: same("50-01-01"),
		},
		// `roundDate` reads `Calendar.YEAR` without its era and sets it on an AD
		// calendar, so a day before AD 1 folds to AD wherever Core rounds:
		// `daysSinceEpoch` and `dateAdd`. Text keeps 1 BC (read with `YEAR` alone,
		// as year 1), and a direct Date from text is never rounded, so its
		// weekday is 1 BC's.
		{
			id: "bc-fold-days",
			xpath: "number(date('0000-06-15'))",
			expect: { ...same("-718999"), kiritimati: "-719000" },
		},
		{
			id: "bc-fold-day-number",
			xpath: "number(date(-719364))",
			expect: same("-718999"),
		},
		{
			id: "bc-text",
			xpath: "string(date('0000-06-15'))",
			expect: same("1-06-15"),
		},
		{
			id: "bc-direct-weekday",
			xpath: "format-date(date('0000-06-15'), '%Y-%m-%d %a')",
			expect: same("0001-06-15 Tue"),
		},
		{
			id: "bc-fold-weekday",
			xpath: "format-date(date(-719364), '%Y-%m-%d %a')",
			expect: { ...same("0001-06-15 Wed"), kiritimati: "0001-06-16 Thu" },
		},
		// The smallest `int` day folds about 5.88 million years forward, where
		// Kiritimati's +14 counts one day less than its 1970 offset; `dateAdd`
		// reached it a day later there, so the two cancel in its number.
		{
			id: "bc-far-fold-text",
			xpath: "string(date(-2147483648))",
			expect: { ...same("5877521-03-03"), kiritimati: "5877521-03-04" },
		},
		{
			id: "bc-far-fold-days",
			xpath: "number(date(-2147483648))",
			expect: same("2146000997"),
		},
		// `DateFields.check` is proleptic Gregorian, so `roundDate` returns null
		// for a Julian February 29 in a year it calls common. `date(n)` is then
		// null, which `coalesce` skips, `expandDateSafe` of a number or a node
		// turns into no date (`""`), and `toString`, `toNumeric` and `toDate`
		// refuse; `daysSinceEpoch` of an unrounded Date dereferences the null.
		{
			id: "julian-leap-text",
			xpath: `string(date(${JULIAN_LEAP_DAY}))`,
			throws: "XPathTypeMismatchException",
		},
		{
			id: "julian-leap-days",
			xpath: `number(date(${JULIAN_LEAP_DAY}))`,
			throws: "XPathTypeMismatchException",
		},
		{
			id: "julian-leap-format-null",
			xpath: `format-date(date(${JULIAN_LEAP_DAY}), '%Y')`,
			throws: "XPathTypeMismatchException",
		},
		{
			id: "julian-leap-format-day-number",
			xpath: `format-date(${JULIAN_LEAP_DAY}, '%Y')`,
			expect: same(""),
		},
		{
			id: "julian-leap-coalesce",
			xpath: `coalesce(date(${JULIAN_LEAP_DAY}), 'none')`,
			expect: same("none"),
		},
		{
			id: "julian-leap-next-day",
			xpath: `string(date(${JULIAN_LEAP_DAY} + 1))`,
			expect: same("100-03-01"),
		},
		{
			id: "julian-leap-node-text",
			xpath: "string(/data/jdt)",
			nodes: [julianLeapAnswer],
			expect: same("100-02-29"),
		},
		{
			id: "julian-leap-node-format",
			xpath: "format-date(/data/jdt, '%Y')",
			nodes: [julianLeapAnswer],
			expect: same(""),
		},
		{
			id: "julian-leap-node-days",
			xpath: "number(/data/jdt)",
			nodes: [julianLeapAnswer],
			throws: "NullPointerException",
		},
		// Day numbers past JavaScript's Date range, inside Java's: Core adds them
		// in long milliseconds. Kiritimati's +1 from `dateAdd` and -1 from
		// `daysSinceEpoch` still cancel.
		{
			id: "far-day-number",
			xpath: "number(date(200000000))",
			expect: same("200000000"),
		},
		{
			id: "far-day-text",
			xpath: "string(date(200000000))",
			expect: { ...same("549551-05-28"), kiritimati: "549551-05-29" },
		},
		{
			id: "max-int-day-text",
			xpath: "string(date(2147483647))",
			expect: { ...same("5881580-07-11"), kiritimati: "5881580-07-12" },
		},
		{
			id: "max-int-day-number",
			xpath: "number(date(2147483647))",
			expect: same("2147483647"),
		},
		// Java's zone history begins at 1900-01-01T00:00Z: before it every zone
		// reads its standard offset, from it the tzdb's (Kolkata's local mean
		// time +5:21:10, Kiritimati's -10:29:20). Kiritimati's clock steps back a
		// day there, so day -25568 has no midnight Core counts and a wall clock
		// on 1900-01-01 repeats; Kolkata's repeats 8m50s. A repeated wall clock
		// takes its later reading, and `%Z` truncates the seconds.
		{
			id: "cutoff-before-clock",
			xpath: "format-date(coalesce(/data/before, ''), '%Y-%m-%d %H:%M:%S%Z')",
			nodes: [cutoffBefore],
			expect: {
				utc: "1899-12-31 23:59:59Z",
				"new-york": "1899-12-31 18:59:59-05",
				kolkata: "1900-01-01 05:29:59+05:30",
				kiritimati: "1900-01-01 13:59:59+14",
			},
		},
		{
			id: "cutoff-before-days",
			xpath: "number(/data/before)",
			nodes: [cutoffBefore],
			expect: { ...same("-25568"), kolkata: "-25567", kiritimati: "-25567" },
		},
		{
			id: "cutoff-before-fraction",
			xpath: "double(coalesce(/data/before, ''))",
			nodes: [cutoffBefore],
			expect: {
				utc: "-25567.000011574073",
				"new-york": "-25567.20834490741",
				kolkata: "-25566.77084490741",
				kiritimati: "-25566.41667824074",
			},
		},
		{
			id: "cutoff-after-clock",
			xpath: "format-date(coalesce(/data/after, ''), '%Y-%m-%d %H:%M:%S%Z')",
			nodes: [cutoffAfter],
			expect: {
				utc: "1900-01-01 00:00:01Z",
				"new-york": "1899-12-31 19:00:01-05",
				kolkata: "1900-01-01 05:21:11+05:21",
				kiritimati: "1899-12-31 13:30:41-10:29",
			},
		},
		{
			id: "cutoff-after-days",
			xpath: "number(/data/after)",
			nodes: [cutoffAfter],
			expect: {
				utc: "-25567",
				"new-york": "-25568",
				kolkata: "-25567",
				kiritimati: "-25569",
			},
		},
		{
			id: "cutoff-after-fraction",
			xpath: "double(coalesce(/data/after, ''))",
			nodes: [cutoffAfter],
			expect: {
				utc: "-25566.999988425927",
				"new-york": "-25567.20832175926",
				kolkata: "-25566.777071759258",
				kiritimati: "-25567.43679398148",
			},
		},
		{
			id: "cutoff-days-1899-12-31",
			xpath: "number(date('1899-12-31'))",
			expect: { ...same("-25568"), kiritimati: "-25569" },
		},
		{
			id: "cutoff-days-1900-01-01",
			xpath: "number(date('1900-01-01'))",
			expect: same("-25567"),
		},
		{
			id: "cutoff-day-number-text",
			xpath: "string(date(-25568))",
			expect: { ...same("1899-12-31"), kiritimati: "1900-01-01" },
		},
		// `DateTimeData.uncast` stamps the offset `TimeZone.getOffset` gives the
		// local day, which reads that day's midnight less the zone's raw offset
		// as an instant: on Kiritimati's repeated 1900-01-01 that instant is
		// before the cutoff, so the stamp is +14, though the day's midnight
		// resolves to -10:29:20.
		{
			id: "cutoff-uncast-text",
			xpath: "string(/data/uncast)",
			nodes: [{ ...cutoffBefore, name: "uncast", held: "datetime-uncast" }],
			expect: {
				utc: "1899-12-31T23:59:59.000Z",
				"new-york": "1899-12-31T18:59:59.000-05",
				kolkata: "1900-01-01T05:29:59.000+05:30",
				kiritimati: "1900-01-01T13:59:59.000+14",
			},
		},
		{
			id: "cutoff-cast-kolkata-repeated",
			xpath: CAST_TEXT,
			nodes: castOf("1900-01-01T05:25:00"),
			expect: {
				utc: "1900-01-01T05:25Z",
				"new-york": "1900-01-01T05:25-05",
				kolkata: "1900-01-01T05:25+05:21",
				kiritimati: "1900-01-01T05:25-10:29",
			},
		},
		{
			id: "cutoff-cast-kiritimati-repeated",
			xpath: CAST_TEXT,
			nodes: castOf("1900-01-01T00:00:00"),
			expect: {
				utc: "1900-01-01T00:00Z",
				"new-york": "1900-01-01T00:00-05",
				kolkata: "1900-01-01T00:00+05:30",
				kiritimati: "1900-01-01T00:00-10:29",
			},
		},
		// A time answer reads as its wall clock with no zone
		// (`XPathPathExpr.unpackValue` falls through to `TimeData.uncast`).
		{
			id: "time-as-text",
			xpath: "concat('at ', /data/t)",
			nodes: [clock],
			expect: same("at 10:30:00.000"),
		},
		{
			id: "time-cast-utc",
			xpath: "string(/data/t)",
			nodes: [{ ...clock, value: "08:45:00Z" }],
			expect: {
				utc: "08:45:00.000",
				"new-york": "03:45:00.000",
				kolkata: "14:15:00.000",
				kiritimati: "22:05:00.000",
			},
		},
		{
			id: "time-cast-offset",
			xpath: "string(/data/t)",
			nodes: [{ ...clock, value: "08:45:00.5+05:30" }],
			expect: {
				utc: "03:15:00.500",
				"new-york": "22:15:00.500",
				kolkata: "08:45:00.500",
				kiritimati: "16:35:00.500",
			},
		},
		// The date-and-time split's join: the text of a date and a time read as
		// the device's local wall time (`DateUtils.parseDateTime`), `date()` of
		// it a Date that keeps its clock (`FunctionUtils.toDate`), which a
		// `format-date` of the Date itself (not a node) does not round
		// (`expandDateSafe`).
		{
			id: "clock-keeping-join",
			xpath: CLOCK_KEEPING_JOIN,
			nodes: [splitDay, clock],
			expect: {
				utc: "2026-03-04T10:30:00.000Z",
				"new-york": "2026-03-04T10:30:00.000-05",
				kolkata: "2026-03-04T10:30:00.000+05:30",
				kiritimati: "2026-03-04T10:30:00.000+14",
			},
		},
		{
			id: "clock-keeping-join-blank-time",
			xpath: CLOCK_KEEPING_JOIN,
			nodes: [splitDay, { name: "t", held: "text", value: "" }],
			expect: same(""),
		},
		// A blank node is `""` after unpacking: `toDate` returns it, and
		// `expandDateSafe` then gives no date, which formats as `""`.
		{
			id: "blank-date",
			xpath: "string(date(/data/blank))",
			nodes: [blank],
			expect: same(""),
		},
		{
			id: "blank-format-date",
			xpath: "format-date(/data/blank, '%Y')",
			nodes: [blank],
			expect: same(""),
		},
		{
			id: "blank-format-date-for-calendar",
			xpath: "format-date-for-calendar(/data/blank, 'nepali')",
			nodes: [blank],
			expect: same(""),
		},
	],
};
