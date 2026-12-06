import { type Expression, sql } from "kysely";

export const SEARCH_KEYWORD_MAX_UTF16 = 8191;

const supplemental = `[^${String.fromCodePoint(0x10000)}-${String.fromCodePoint(0x10ffff)}]`;

/** The nested case property exact field keeps at most 8191 Java UTF-16 code units. */
export function indexedSearchKeyword(value: Expression<unknown>) {
	return sql<string>`(case when char_length((${value})::text) +
		char_length(regexp_replace((${value})::text collate "C", ${supplemental}, '', 'g'))
		<= ${SEARCH_KEYWORD_MAX_UTF16} then (${value})::text end) collate "C"`;
}
