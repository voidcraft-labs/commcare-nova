import { type Expression, sql } from "kysely";

// HQ's property-date multifield uses corehq/pillows/core.py::DATE_FORMATS_ARR.
// The ISO patterns use Joda's clock and offset parser. The loose test below
// keeps other potentially indexed values distinct from malformed text.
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

export function indexedSearchDate(value: Expression<unknown>) {
	const slash = sql<string[]>`regexp_match(${value} collate "C", ${legacy})`;
	const slashYear = sql<string>`(${slash})[3]`;
	// The century of an unsigned two-digit year depends on the native
	// formatter's creation year. A full or signed year is literal.
	const pivot = sql<boolean>`${slashYear} collate "C" ~ '^[0-9]{2}$'`;
	const written = sql<string>`case when ${slashYear} is not null and not ${pivot}
		then ${slashYear} || '-01-' || (${slash})[2] || ' ' || (${slash})[4]
		else ${value} end`;
	const supported = sql<boolean>`${written} collate "C" ~ ${iso}`;
	const zone = sql<string | null>`substring((${written}) from ${offsetAtEnd})`;
	const wall = sql<string>`left((${written}), length(rtrim((${written}), 'Zz'))
		- coalesce(length(${zone}), 0))`;
	const yearText = sql<string>`substring(${wall} from '^([+-]?[0-9]{1,9})-')`;
	const year = sql<number>`(${yearText})::int`;
	const yearOfEra = sql<string>`(case when ${year} <= 0 then 1 - ${year} else ${year} end)::text`;
	const padded = sql<string>`lpad(${yearOfEra}, greatest(4, length(${yearOfEra})), '0') ||
		substring(${wall} from length(${yearText}) + 1) ||
		case when ${year} <= 0 then ' BC' else '' end`;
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
		(${pivot} and (${slash})[2]::int between 1 and 31)
		or (${supported} and not ${parsed} and (${year} < -4712 or ${year} > 294276)),
		false
	)`;
	return { instant, uncertain };
}
