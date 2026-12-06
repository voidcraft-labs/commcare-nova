import { type Expression, sql } from "kysely";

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

export function indexedSearchNumber(value: Expression<unknown>) {
	const trimmed = sql<string>`btrim((${value})::text, ${JAVA_DOUBLE_TRIM})`;
	const numeric = sql<boolean>`${trimmed} collate "C" ~ ${JAVA_NUMBER}`;
	const spelling = sql<string>`regexp_replace(${trimmed}, '[dDfF]$', '')`;
	const valid = sql<boolean>`pg_input_is_valid(${spelling}, 'double precision')`;
	const number = sql<number>`case when ${numeric} and ${valid} then (${spelling})::double precision end`;
	const uncertain = sql<boolean>`coalesce(${numeric} and not ${valid}, false)`;
	return { trimmed, number, uncertain };
}
