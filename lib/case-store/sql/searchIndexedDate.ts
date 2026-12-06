import { type Expression, sql } from "kysely";

// HQ's property-date multifield uses corehq/pillows/core.py::DATE_FORMATS_ARR.
// The ISO patterns use Joda's clock and offset parser. The loose test below
// keeps other potentially indexed values distinct from malformed text.
const day = "[0-9]{1,9}-[0-9]{1,2}-[0-9]{1,2}";
const offsetHour = "(?:[01][0-9]|2[0-3])";
const offsetMinute = "[0-5][0-9]";
const time = "(?:[0-9]|[01][0-9]|2[0-3]):[0-5]?[0-9]:[0-5]?[0-9]";
const offset = `[+-]${offsetHour}(?::${offsetMinute}(?::${offsetMinute}(?:[.,][0-9]{1,3})?)?|${offsetMinute}(?:${offsetMinute}[0-9]{0,3})?)?`;
const fraction = "[.][0-9]{1,6}";
const fractionWithOffset = "[.][0-9]{1,3}";
const offsetAtEnd = `^${day}[Tt]${time}(?:${fractionWithOffset})?(${offset})[Zz]?$`;
const iso = `^${day}(?:[Tt]${time}(?:${fraction}[Zz]?|[Zz]|${offset}[Zz]?|${fractionWithOffset}${offset})?| ${time}(?:${fraction})?)?$`;

export function indexedSearchDate(value: Expression<unknown>) {
	const supported = sql<boolean>`${value} collate "C" ~ ${iso}`;
	const zone = sql<string | null>`substring((${value}) from ${offsetAtEnd})`;
	const wall = sql<string>`left((${value}), length((${value})) - coalesce(length(${zone}), 0)
		- (right((${value}), 1) in ('Z', 'z'))::int)`;
	const year = sql<string>`split_part(${wall}, '-', 1)`;
	const padded = sql<string>`lpad(${year}, greatest(4, length(${year})), '0') ||
		substring(${wall} from length(${year}) + 1)`;
	const parsed = sql<boolean>`pg_input_is_valid(${padded}, 'timestamp')`;
	// PostgreSQL's timezone input cannot carry these offsets. Subtract the
	// signed duration after parsing the wall clock and dropping submilliseconds.
	const digits = sql<string>`rpad(translate(substring(${zone} from 2), ':.,', ''), 9, '0')`;
	const millis = sql<number>`(
		substring(${digits} from 1 for 2)::int * 3600000 +
		substring(${digits} from 3 for 2)::int * 60000 +
		substring(${digits} from 5 for 2)::int * 1000 +
		substring(${digits} from 7 for 3)::int
	)`;
	const delta = sql<number>`coalesce(case when left(${zone}, 1) = '-' then -${millis} else ${millis} end, 0)`;
	const instant = sql<Date>`case when ${supported} and ${parsed}
		then timezone('UTC', date_trunc('milliseconds', (${padded})::timestamp))
			- ${delta} * interval '1 millisecond' end`;
	const uncertain = sql<boolean>`coalesce(
		(not ${supported} and ${value} collate "C" ~ '^[0-9]{1,2}/[0-9]{1,2}/[0-9]{2} [0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}$')
		or (${supported} and not ${parsed} and (length(${year}) > 6 or ${year} ~ '^0+$')),
		false
	)`;
	return { instant, uncertain };
}
