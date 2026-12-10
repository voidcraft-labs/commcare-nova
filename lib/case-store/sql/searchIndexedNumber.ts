import { type Expression, sql } from "kysely";
import { bindOnce, readOnce } from "./bindOnce";

// HQ's property `.numeric` multifield is an Elasticsearch double with
// ignore_malformed (`es/mappings/case_search_mapping.py`), which reads a
// string with Java's `Double.parseDouble` and keeps only a finite value.
// Java trims every leading and trailing character up to U+0020 and reads a
// type suffix or a hexadecimal significand. PostgreSQL's double input reads
// both numeric grammars after the suffix is removed. Elasticsearch ignores
// infinities and NaN.
const JAVA_DOUBLE_TRIM = Array.from({ length: 32 }, (_, index) =>
	String.fromCharCode(index + 1),
).join("");
const DECIMAL_MANTISSA = "([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?";
const HEX_MANTISSA = "(?:[0-9a-fA-F]+(?:[.][0-9a-fA-F]*)?|[.][0-9a-fA-F]+)";
const JAVA_NUMBER = `^[+-]?(?:${DECIMAL_MANTISSA}|0[xX]${HEX_MANTISSA}[pP][+-]?[0-9]+)[dDfF]?$`;

/** PostgreSQL rejects a finite literal when strtod rounds it to zero. Java
 * indexes that zero. A spelling that overflows instead has no numeric index.
 * The approximate exponent only distinguishes those two extreme cases. */
function underflowsDouble(spelling: Expression<unknown>) {
	const signed = sql<string>`ltrim(${spelling}, '+-')`;
	const hexadecimal = sql<boolean>`lower(left(${signed}, 2)) = '0x'`;
	const significand = sql<string>`case when ${hexadecimal}
		then substring(split_part(lower(${signed}), 'p', 1) from 3)
		else split_part(lower(${signed}), 'e', 1) end`;
	const exponentText = sql<string>`case when ${hexadecimal}
		then split_part(lower(${signed}), 'p', 2)
		else split_part(lower(${signed}), 'e', 2) end`;
	const exponent = sql<number>`case when ${exponentText} = '' then 0
		when pg_input_is_valid(${exponentText}, 'bigint')
			then greatest(-1000000000000, least(1000000000000, (${exponentText})::bigint))
		when left(${exponentText}, 1) = '-' then -1000000000000 else 1000000000000 end`;
	const whole = sql<string>`ltrim(split_part(${significand}, '.', 1), '0')`;
	const fraction = sql<string>`split_part(${significand}, '.', 2)`;
	const significantFraction = sql<string>`ltrim(${fraction}, '0')`;
	const point = sql<number>`case when ${whole} <> '' then length(${whole}) - 1
		else length(${significantFraction}) - length(${fraction}) - 1 end`;
	return sql<boolean>`(${whole} = '' and ${significantFraction} = '')
		or ${exponent} + (${point})::bigint * (case when ${hexadecimal} then 4 else 1 end) < 0`;
}

/** Lucene orders signed zeroes separately, so preserve the second key
 * when PostgreSQL's double comparison treats them as equal. The number is
 * read once (`readOnce`): every path reads it in the null test. */
export function searchNumberOrder(
	number: Expression<number>,
	negativeZero?: Expression<boolean>,
) {
	return readOnce("search_number", number, (read) => {
		const value = sql<number>`(${read})::double precision`;
		const negative =
			negativeZero ?? sql<boolean>`get_byte(float8send(${value}), 0) >= 128`;
		return sql<number[]>`case when ${value} is not null then array[
		${value}, case when ${value} = 0 and ${negative} then -1 else 0 end
	] end`;
	});
}

/** The trimmed text is read once, and its spelling without a type suffix
 * once, only where the text is a number (`bindOnce`). */
export function indexedSearchNumber(value: Expression<unknown>) {
	const order = bindOnce(
		"search_number_text",
		sql<string>`btrim((${value})::text, ${JAVA_DOUBLE_TRIM})`,
		(trimmed) => {
			const numeric = sql<boolean>`${trimmed} collate "C" ~ ${JAVA_NUMBER}`;
			const parsed = bindOnce(
				"search_number_spelling",
				sql<string>`regexp_replace(${trimmed}, '[dDfF]$', '')`,
				(spelling) => {
					const valid = sql<boolean>`pg_input_is_valid(${spelling}, 'double precision')`;
					const zero = sql<number>`case when left(${spelling}, 1) = '-'
		then '-0'::double precision else 0::double precision end`;
					return sql<number>`case
		when ${valid} then (${spelling})::double precision
		when ${underflowsDouble(spelling)} then ${zero} end`;
				},
			);
			const number = sql<number>`case when ${numeric} then ${parsed} end`;
			return searchNumberOrder(number, sql<boolean>`left(${trimmed}, 1) = '-'`);
		},
	);
	const uncertain = sql<boolean>`false`;
	return { order, uncertain };
}
