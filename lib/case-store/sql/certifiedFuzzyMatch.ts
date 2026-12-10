import { type Expression, type RawBuilder, sql } from "kysely";
import { bindOnce, readOnce } from "./bindOnce";
import { caseLeafJsonText } from "./restoredCaseText";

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

/** The expansion limit of HQ's fuzzy query. */
export const FUZZY_MAX_EXPANSIONS = 100;

type Text = Expression<unknown>;

/** Unicode simple case mapping, as Java's Character.toLowerCase(int). */
export function searchIndexLowercase(text: Text) {
	return sql<string>`nova_hq_java_lower((${text})::text)`;
}

/** Lucene 7.7's whitespace tokenizer with its UTF-16 length boundary. */
export function indexTokens(text: Text) {
	return sql<string[]>`nova_hq_index_words((${text})::text)`;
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
		|| coalesce(array(select ${caseLeafJsonText(sql.ref("entry.value"))} from jsonb_each(${column("properties")} || ${column("saved_case_properties")}) as entry), '{}'::text[]))`;
}

export interface FuzzyScope {
	readonly appId: string;
	readonly projectId: string;
}

/** Count the exact distinct terms in the local corpus that HQ's fuzzy
 * term of `needle` can expand to. No other Project's rows can contribute.
 * The term is computed once, in the count's own one-row projection. */
function fuzzyTermsWithinReach(needle: Text, scope: FuzzyScope) {
	return sql<number>`(select count(distinct vocabulary_token)
		from (select ${fuzzyTerm(needle)} as value offset 0) as corpus_term
		cross join cases as vocabulary_case
		cross join lateral unnest(${indexedValues("vocabulary_case")}) as vocabulary_value(value)
		cross join lateral unnest(${indexTokens(sql.ref("vocabulary_value.value"))}) as vocabulary_tokens(vocabulary_token)
		where vocabulary_case.app_id = ${scope.appId}
			and vocabulary_case.project_id = ${scope.projectId}
			and vocabulary_value.value is not null
			and ${withinReach(sql.ref("vocabulary_token"), sql.ref("corpus_term.value"))})`;
}

/** A local-only Preview has one known indexed corpus for its simulated
 * project space. A live HQ app can share the native index with other apps,
 * workers and data that this Preview is not authorized to read or count. */
function usesLocalSearchVocabulary(scope: FuzzyScope) {
	return sql<boolean>`not exists (
		select 1 from app_deployments as target
		join app_deployment_resources as resource on resource.deployment_id = target.id
			and resource.kind = 'app' and resource.superseded_at is null
		where target.app_id = ${scope.appId} and target.project_id = ${scope.projectId}
			and target.state <> 'ended'
	)`;
}

/** HQ's similar match of one stored value against one query: true or false
 * where the rows decide it, null where only the project space's index can.
 * The query and the stored value are each read once, the query first, as
 * every path reads both; the stored tokens once where the value is not
 * blank, and the fuzzy term once where no exact token decides (`readOnce`).
 * The count of the corpus's terms within reach reads `corpusNeedle`, the
 * query as the caller wrote it before binding it: a query that reads no row
 * then keeps that count to one evaluation per query, where a reference to a
 * binding inside the row's test would run it for every row. */
export function certifiedFuzzyMatch(
	property: Text,
	needle: Text,
	scope: FuzzyScope,
	analysedNeedle: Text = needle,
	corpusNeedle: Text = needle,
): RawBuilder<boolean | null> {
	return readOnce("fuzzy_query", sql`(${needle})::text`, (query) =>
		readOnce("fuzzy_value", sql`(${property})::text`, (value) => {
			const asked = indexTokens(
				analysedNeedle === needle ? query : analysedNeedle,
			);
			const decided = bindOnce("fuzzy_stored", indexTokens(value), (stored) => {
				const undecided = bindOnce("fuzzy_term", fuzzyTerm(query), (term) => {
					const reach = sql<boolean>`exists(select 1 from unnest(${stored}) as stored_token
		where ${withinReach(sql.ref("stored_token"), term)})`;
					return sql<boolean | null>`case
		when char_length(${term}) > 257 or not ${reach} then false
		when ${term} = any(${stored}) then true
		when not ${usesLocalSearchVocabulary(scope)} then null
		when ${fuzzyTermsWithinReach(corpusNeedle, scope)} <= ${FUZZY_MAX_EXPANSIONS} then true
		else null end`;
				});
				return sql<
					boolean | null
				>`case when ${stored} && ${asked} then true else ${undecided} end`;
			});
			return sql<boolean | null>`case
		when coalesce(${query}, '') = '' then coalesce(${value}, '') = ''
		when coalesce(${value}, '') = '' then false
		else ${decided} end`;
		}),
	);
}
