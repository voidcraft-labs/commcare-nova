import { type Expression, sql } from "kysely";

// HQ's property-date multifield uses corehq/pillows/core.py::DATE_FORMATS_ARR.
// The ISO patterns use Joda's clock and offset parser.
const day = "[+-]?[0-9]{1,9}-[0-9]{1,2}-[0-9]{1,2}";
const offsetHour = "(?:[01][0-9]|2[0-3])";
const offsetMinute = "[0-5][0-9]";
const time = "(?:[0-9]|[01][0-9]|2[0-3]):[0-5]?[0-9]:[0-5]?[0-9]";
const offset = `[+-]${offsetHour}(?::${offsetMinute}(?::${offsetMinute}(?:[.,][0-9]{1,3})?)?|${offsetMinute}(?:${offsetMinute}[0-9]{0,3})?)?`;
const fraction = "[.][0-9]{1,6}";
const fractionWithOffset = "[.][0-9]{1,3}";
const offsetAtEnd = `^${day}[Tt]${time}(?:${fractionWithOffset})?(${offset})[Zz]?$`;
const iso = `^${day}(?:[Tt]${time}(?:${fraction}[Zz]?|[Zz]{1,2}|${offset}[Zz]?|${fractionWithOffset}${offset})?| ${time}(?:${fraction})?)?$`;

// In the legacy mapping both "mm" fields are minutes. The clock's minute
// wins, leaving the month at the formatter default of January.
const legacy = `^([0-5]?[0-9])/([0-9]{1,2})/([+-]?[0-9]+) (${time})$`;

const normalizedYear = "^([+-]?[0-9]{1,9})-";
const millisPerCycle = 12622780800000;
const earliestIndexedMillis = "-9223372036854775808";
const indexedMillisCycle = "18446744073709551616";
const earliestJodaYear = -292275055;
const latestJodaYear = 292278994;

const indexDateSpelling = new RegExp(iso);
const legacyDateSpelling = new RegExp(legacy);
const fractionalWallClock = new RegExp(`^${day}[Tt ]${time}[.]`);

/** Exact date terms go to Elasticsearch as written. The caller checks the
 * calendar value with the query parser before checking its index spelling. */
export function readsIndexedSearchDateSpelling(value: string): boolean {
	return indexDateSpelling.test(value) || legacyDateSpelling.test(value);
}

export function writtenIndexDateHasClockFraction(value: string): boolean {
	return fractionalWallClock.test(value);
}

export function indexedSearchDate(
	value: Expression<unknown>,
	formatterYear = sql<number>`extract(year from timezone('UTC', current_timestamp))::int`,
) {
	const { raw, slash, year, clock, zone, days, wall, offsetMillis, epoch } = {
		raw: sql.ref("source.raw"),
		slash: sql.ref("matched.slash"),
		year: sql.ref("calendar.year"),
		clock: sql.ref("calendar.clock"),
		zone: sql.ref("parts.zone"),
		days: sql.ref("cycle.number"),
		wall: sql.ref("shifted.wall"),
		offsetMillis: sql.ref("offset_part.millis"),
		epoch: sql.ref("normalized.epoch"),
	};
	// Joda initializes the rolling 100-year window at formatter creation.
	// The original indexed instant is absent from Nova's retained rows, so
	// Preview uses the current indexing rule for an unsigned two-digit year.
	const slashYear = sql<string>`${slash}[3]`;
	const windowStart = sql<number>`(${formatterYear} - 80)`;
	const parsedSlashYear = sql<string>`case when ${slashYear} collate "C" ~ '^[0-9]{2}$'
		then (${windowStart} + mod(${slashYear}::int - mod(${windowStart}, 100) + 100, 100))::text
		else regexp_replace(${slashYear}, '^([+-]?)0+(?=[0-9])', ${"\\1"}) end`;
	const written = sql<string>`case when ${slashYear} is not null
		then ${parsedSlashYear} || '-01-' || ${slash}[2] || ' ' || ${slash}[4]
		else ${raw} end`;
	const digits = sql<string>`rpad(translate(substring(${zone} from 2), ':.,', ''), 9, '0')`;
	const zoneMagnitude = sql<number>`(
		substring(${digits} from 1 for 2)::int * 3600000 +
		substring(${digits} from 3 for 2)::int * 60000 +
		substring(${digits} from 5 for 2)::int * 1000 +
		substring(${digits} from 7 for 3)::int
	)`;
	const local = sql.ref("parts.local");
	const yearText = sql<string>`substring(${local} from ${normalizedYear})`;
	// A Gregorian calendar repeats every 400 years. Parse an equivalent
	// wall date inside PostgreSQL's range, then restore the cycle in epoch
	// milliseconds. The pinned index allows the endpoint years and uses signed
	// Java long overflow within them, so wrap before casting to bigint.
	return sql<number>`(
		select (mod(mod(${epoch} - ${earliestIndexedMillis}::numeric, ${indexedMillisCycle}::numeric)
			+ ${indexedMillisCycle}::numeric, ${indexedMillisCycle}::numeric)
			+ ${earliestIndexedMillis}::numeric)::bigint
		from (select (${value})::text as raw offset 0) as source
		cross join lateral (select regexp_match(${raw} collate "C", ${legacy}) as slash offset 0) as matched
		cross join lateral (select ${written} as text offset 0) as spelling
		cross join lateral (select substring(spelling.text from ${offsetAtEnd}) as zone offset 0) as timezone_part
		cross join lateral (
			select timezone_part.zone, left(spelling.text, length(rtrim(spelling.text, 'Zz'))
				- coalesce(length(timezone_part.zone), 0)) as local
			where spelling.text collate "C" ~ ${iso}
			offset 0
		) as parts
		cross join lateral (
			select (${yearText})::int as year, substring(${local} from length(${yearText}) + 1) as clock offset 0
		) as calendar
		cross join lateral (select floor((${year} - 2000)::numeric / 400) as number offset 0) as cycle
		cross join lateral (select ((${year} - ${days} * 400)::int)::text || ${clock} as wall offset 0) as shifted
		cross join lateral (
			select coalesce(case when left(${zone}, 1) = '-' then -${zoneMagnitude} else ${zoneMagnitude} end, 0) as millis
			offset 0
		) as offset_part
		cross join lateral (
			select case when pg_input_is_valid(${wall}, 'timestamp')
				then extract(epoch from date_trunc('milliseconds', (${wall})::timestamp)) * 1000
					+ ${days} * ${millisPerCycle}::numeric - ${offsetMillis} end as epoch
			offset 0
		) as normalized
		where ${year} between ${earliestJodaYear} and ${latestJodaYear}
	)`;
}
