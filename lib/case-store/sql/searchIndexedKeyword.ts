import { type Expression, sql } from "kysely";
import { readOnce } from "./bindOnce";

export const SEARCH_KEYWORD_MAX_UTF16 = 8191;

const supplemental = `[^${String.fromCodePoint(0x10000)}-${String.fromCodePoint(0x10ffff)}]`;

/** The nested case property exact field keeps at most 8191 Java UTF-16 code
 * units. The text is read once (`readOnce`): every path measures it first. */
export function indexedSearchKeyword(value: Expression<unknown>) {
	return sql<string>`(${readOnce(
		"search_keyword",
		sql`(${value})::text`,
		(text) => sql<string>`case when char_length(${text}) +
		char_length(regexp_replace(${text} collate "C", ${supplemental}, '', 'g'))
		<= ${SEARCH_KEYWORD_MAX_UTF16} then ${text} end`,
	)}) collate "C"`;
}
