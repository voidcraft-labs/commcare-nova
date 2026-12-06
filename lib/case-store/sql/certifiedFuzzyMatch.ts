import { type Expression, type RawBuilder, sql } from "kysely";
import { SEARCH_INDEX_WHITESPACE } from "@/lib/domain/expression/searchIndexedComparison";

// CommCare HQ's similar-match search (`apps/es/case_search.py::
// case_property_query(fuzzy=True)`) ORs two Elasticsearch queries on the
// searched property's `case_properties.value`, whose analyzer is the case
// search index's default (`es/index/analysis.py::PHONETIC_ANALYSIS`):
// Lucene's whitespace tokenizer (`Character.isWhitespace`, a token cut at
// every 255 UTF-16 units) and lowercase filter (`Character.toLowerCase`,
// Unicode simple case mapping per code point). No accent folding.
//
//  1. `match` with fuzziness 0: the query analyzed the same way, any query
//     token equal to any stored token.
//  2. `fuzzy` (`es/queries.py::fuzzy`): the whole query lowercased by Python
//     (`str.lower`, full case mapping) as ONE term, AUTO fuzziness by its code
//     points (0 below 3, 1 below 6, else 2: ES 6.8 `Fuzziness.asDistance`),
//     a two code point prefix that must match exactly, Levenshtein edits
//     without transpositions (`FuzzyQueryBuilder.DEFAULT_TRANSPOSITIONS`), and
//     at most 100 expansions (`TopTermsBlendedFreqScoringRewrite`): the 100
//     index terms closest to the query, from every value of every case.
//
// The expansion limit is the one part the searched row cannot decide. A
// stored term within reach of the query is certainly kept when it is the
// query itself, or when at most 100 terms are within reach across the
// Project's records (Preview's equivalent of the project space's index).
// Past 100 which terms survive depends on how the index holds its words, so
// the row's similar match stays unknown. A row with no term within reach is
// certainly no similar match, whatever the index holds.

/** Lucene's `WhitespaceTokenizer`: `Character.isWhitespace`, which leaves
 * out the no-break spaces U+00A0, U+2007 and U+202F. */
const TOKEN_BREAK = `[${SEARCH_INDEX_WHITESPACE}]+`;
const SUPPLEMENTARY = `[${String.fromCodePoint(0x10000)}-${String.fromCodePoint(0x10ffff)}]`;

/** The expansion limit of HQ's fuzzy query. */
export const FUZZY_MAX_EXPANSIONS = 100;

type Text = Expression<unknown>;

/** All 67 uppercase code points lowercased by Unicode 16 (Postgres) and
 * kept by Unicode 13 (pinned OpenJDK 17). The peer mappings agree elsewhere. */
const JAVA_17_UPPERCASE =
	"\u1C89\u2C2F\uA7C0\uA7CB\uA7CC\uA7D0\uA7D6\uA7D8\uA7DA\uA7DC" +
	`${String.fromCodePoint(0x10570)}-${String.fromCodePoint(0x1057a)}` +
	`${String.fromCodePoint(0x1057c)}-${String.fromCodePoint(0x1058a)}` +
	`${String.fromCodePoint(0x1058c)}-${String.fromCodePoint(0x10592)}` +
	`${String.fromCodePoint(0x10594)}-${String.fromCodePoint(0x10595)}` +
	`${String.fromCodePoint(0x10d50)}-${String.fromCodePoint(0x10d65)}`;

/** Unicode simple case mapping, as Java's `Character.toLowerCase(int)`. */
export function searchIndexLowercase(text: Text) {
	return sql<string>`case
		when (${text})::text collate "C" ~ ${`[${JAVA_17_UPPERCASE}]`} then (
			select string_agg(coalesce(part[1], lower(part[2] collate "pg_c_utf8")), '' order by position)
			from regexp_matches((${text})::text collate "C",
				${`([${JAVA_17_UPPERCASE}]+)|([^${JAVA_17_UPPERCASE}]+)`}, 'g')
				with ordinality as pieces(part, position)
		)
		else lower((${text})::text collate "pg_c_utf8")
	end`;
}

/** The checked Lucene 7.7 CharTokenizer appends a whole code point before
 * testing its 255 UTF-16 unit limit. A supplementary character after 254
 * units therefore finishes a token of 256 units. Most values take the
 * fixed-width path, and only long mixed-width words need a recursive cut. */
export function indexTokens(text: Text) {
	return sql<string[]>`array(
		select ${searchIndexLowercase(sql.ref("token"))}
		from unnest(regexp_split_to_array((${text})::text, ${TOKEN_BREAK})) as piece
		cross join lateral (
			select substr(piece, 1 + 255 * cut, 255) as token
			from generate_series(0, greatest(char_length(piece) - 1, 0) / 255) as cut
			where piece <> '' and (char_length(piece) < 128 or piece !~ ${SUPPLEMENTARY})
			union all
			(
				with recursive chunks(token, rest) as (
					select null::text, piece
					where char_length(piece) >= 128 and piece ~ ${SUPPLEMENTARY}
					union all
					select left(rest, split.position), substr(rest, split.position + 1)
					from chunks
					cross join lateral (
						select coalesce(min(position) filter (where units >= 255), max(position))::integer
							as position
						from (
							select position, sum(case when octet_length(ch) = 4 then 2 else 1 end)
								over (order by position) as units
							from regexp_split_to_table(left(rest, 255), '') with ordinality as c(ch, position)
						) as prefix
					) as split
					where rest <> ''
				)
				select token from chunks where token is not null
			)
		) as tokens
	)`;
}

/** The AUTO edit distance of the fuzzy term. */
function editsFor(term: Text) {
	return sql<number>`(case when char_length(${term}) < 3 then 0 when char_length(${term}) < 6 then 1 else 2 end)`;
}

/** The fixed two-code-point prefix never contributes an edit. Dropping it
 * also keeps the remaining 255 code points within fuzzystrmatch's limit. */
function withinReach(token: Text, term: Text) {
	const edits = editsFor(term);
	return sql<boolean>`(case
		when left(${token}, 2) <> left(${term}, 2) then false
		when abs(char_length(${token}) - char_length(${term})) > ${edits} then false
		when char_length(${term}) > 257 then false
		else levenshtein(substr(${token}, 3), substr(${term}, 3)) <= ${edits} end)`;
}

/** The whole query lowercased as one term, using HQ's pinned CPython. */
export function fuzzyTerm(needle: Text) {
	return sql<string>`nova_hq_python_lower((${needle})::text)`;
}

/** Every value HQ's case search index holds for a record
 * (`pillows/case_search.py::_get_case_properties`): the indexed metadata of
 * `case_search/const.py::INDEXED_METADATA_BY_KEY` and each case property. */
function indexedValues(alias: string) {
	const column = (name: string) => sql.ref(`${alias}.${name}`);
	const stamp = (name: string) =>
		sql`to_char(timezone('UTC', ${column(name)}), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
	return sql<
		string[]
	>`(array[${column("case_id")}, ${column("case_type")}, ${column("owner_id")},
		case when ${column("status")} = 'closed' then 'closed' else 'open' end,
		${column("case_name")}, ${column("external_id")}, ${stamp("opened_on")}, ${stamp("closed_on")}, ${stamp("modified_on")}]::text[]
		|| coalesce(array(select entry.value from jsonb_each_text(${column("properties")}) as entry), '{}'::text[]))`;
}

export interface FuzzyScope {
	readonly appId: string;
	readonly projectId: string;
}

/** Count the exact distinct terms in the local corpus that HQ's fuzzy
 * term can expand to. No other Project's rows can contribute. */
export function fuzzyTermsWithinReach(needle: Text, scope: FuzzyScope) {
	const term = fuzzyTerm(needle);
	return sql<number>`(select count(distinct vocabulary_token)
		from cases as vocabulary_case
		cross join lateral unnest(${indexedValues("vocabulary_case")}) as vocabulary_value(value)
		cross join lateral unnest(${indexTokens(sql.ref("vocabulary_value.value"))}) as vocabulary_tokens(vocabulary_token)
		where vocabulary_case.app_id = ${scope.appId}
			and vocabulary_case.project_id = ${scope.projectId}
			and vocabulary_value.value is not null
			and ${withinReach(sql.ref("vocabulary_token"), term)})`;
}

/** HQ's similar match of one stored value against one query: true or false
 * where the rows decide it, null where only the project space's index can. */
export function certifiedFuzzyMatch(
	property: Text,
	needle: Text,
	scope: FuzzyScope,
	analysedNeedle: Text = needle,
): RawBuilder<boolean | null> {
	const value = sql`(${property})::text`;
	const query = sql`(${needle})::text`;
	const stored = indexTokens(value);
	const asked = indexTokens(analysedNeedle);
	const term = fuzzyTerm(query);
	const reach = sql<boolean>`exists(select 1 from unnest(${stored}) as stored_token
		where ${withinReach(sql.ref("stored_token"), term)})`;
	return sql<boolean | null>`case
		when coalesce(${query}, '') = '' then coalesce(${value}, '') = ''
		when coalesce(${value}, '') = '' then false
		when ${stored} && ${asked} then true
		when char_length(${term}) > 257 or not ${reach} then false
		when ${term} = any(${stored}) then true
		when ${fuzzyTermsWithinReach(query, scope)} <= ${FUZZY_MAX_EXPANSIONS} then true
		else null end`;
}
