import { type Expression, type RawBuilder, sql } from "kysely";
import {
	type CaseSearchCriterion,
	CaseSearchUnavailableError,
} from "../searchRequest";
import type { PredicateCompileContext } from "../sql";
import {
	certifiedFuzzyMatch,
	type FuzzyScope,
} from "../sql/certifiedFuzzyMatch";
import {
	caseHasNoUndismissedParkedValues,
	compileRelationPath,
	relationPathContextFrom,
} from "../sql/compileRelationPath";
import { caseStatusAt, storedJsonbText } from "../sql/restoredCaseText";
import { indexedSearchDate } from "../sql/searchIndexedDate";
import { SEARCH_KEYWORD_MAX_UTF16 } from "../sql/searchIndexedKeyword";

type Truth = RawBuilder<boolean | null>;

/** case_properties.value is whitespace-analyzed text, and its exact subfield
 * is a case-sensitive keyword (ignore_above 8191 UTF-16 code units). */
function propertyMatches(
	value: Expression<unknown>,
	values: readonly string[],
	fuzzy: boolean,
	scope: FuzzyScope,
): Truth {
	const blank = values.includes("");
	const terms = values.filter((v) => v !== "");
	const missing = sql<boolean>`coalesce((${value})::text, '') = ''`;
	if (terms.length === 0) return blank ? missing : sql`false`;
	if (!fuzzy)
		return sql`(coalesce(${value} = any(${terms.filter((v) => v.length <= SEARCH_KEYWORD_MAX_UTF16)}::text[]), false) or ${blank} and ${missing})`;
	const needle = terms[0];
	if (needle === undefined) return missing;
	return sql`(${certifiedFuzzyMatch(value, sql.val(needle), scope)} or ${blank} and ${missing})`;
}

/** All-blank multivalue criteria ask whether the original indexed key is
 * missing or empty. The index adds metadata under these literal keys. */
export function missingNativeProperty(key: string): Truth {
	switch (key) {
		case "@case_id":
		case "@case_type":
		case "@status":
		case "case_name":
		case "name":
			return sql`false`;
		case "@owner_id":
			return sql`coalesce(c.owner_id,'') = ''`;
		case "external_id":
			return sql`coalesce(c.external_id,'') = ''`;
		case "date_opened":
			return sql`c.opened_on is null`;
		case "closed_on":
			return sql`c.closed_on is null`;
		case "last_modified":
			return sql`c.modified_on is null`;
		default:
			return sql`coalesce(c.properties ->> ${key}, '') = ''`;
	}
}

// HQ bounds terminal matches before following reverse links. Its intermediate
// ESQuery.get_ids() reads up to SIZE_LIMIT. Each reverse hop uses a single terms
// clause, so Preview certifies only up to Elasticsearch's default term count.
// ES 6.8.23 warns above this setting, while newer versions can reject the query.
const HQ_PARENT_LOOKUP_WINDOWS = {
	terminal: 500_000,
	intermediate: 1_000_000,
	reverseTerms: 65_536,
};

export async function checkParentPathLookupLimit(
	criterion: Extract<CaseSearchCriterion, { kind: "native" }>,
	ctx: Pick<PredicateCompileContext, "db" | "appId" | "projectId">,
	windows = HQ_PARENT_LOOKUP_WINDOWS,
): Promise<void> {
	const { target, values, field } = criterion.parameter;
	if (
		!criterion.parameter.parentPathPrompt ||
		target.kind !== "property" ||
		!target.ancestors
	)
		return;
	const terms = values.filter((value) => value !== "");
	const groups =
		values.includes("") && terms.length > 0 ? [terms, [""]] : [values];
	const terminalLimit = Math.min(windows.terminal, windows.reverseTerms);
	const intermediateLimit = Math.min(
		windows.intermediate,
		windows.reverseTerms,
	);
	for (const group of groups) {
		const value = storedJsonbText("terminal.properties", target.property, true);
		const match = propertyMatches(value, group, false, ctx);
		const terminal = sql`select terminal.case_id from cases as terminal
			where terminal.app_id = ${ctx.appId} and terminal.project_id = ${ctx.projectId} and ${match}`;
		const steps = [
			{ name: "terminal_matches", limit: terminalLimit, query: terminal },
		];
		for (
			let remaining = target.ancestors.length - 1;
			remaining > 0;
			remaining--
		) {
			const previous = steps[steps.length - 1];
			const matches = sql.id(previous.name);
			const query = sql`select child.case_id from cases as child
				where child.app_id = ${ctx.appId} and child.project_id = ${ctx.projectId}
					and not exists (select 1 from ${matches} offset ${previous.limit} limit 1)
					and exists (
						select 1 from case_indices as edge
						join ${matches} as matched on matched.case_id = edge.ancestor_id
						where edge.case_id = child.case_id and edge.depth = 1 and edge.identifier = ${target.ancestors[remaining].identifier}
					)`;
			steps.push({
				name: `parent_matches_${remaining}`,
				limit: intermediateLimit,
				query,
			});
		}
		const materialized = steps.map(
			({ name, limit, query }) =>
				sql`${sql.id(name)} as materialized (${query} limit ${limit + 1})`,
		);
		const exceeded = steps.map(
			({ name, limit }) =>
				sql`exists (select 1 from ${sql.id(name)} offset ${limit} limit 1)`,
		);
		const lookup = sql<{ exceeded: boolean }>`with ${sql.join(materialized)}
			select (${sql.join(exceeded, sql` or `)}) as exceeded`;
		if ((await lookup.execute(ctx.db)).rows[0]?.exceeded)
			throw new CaseSearchUnavailableError({
				kind: "parent-lookup-limit",
				field,
			});
	}
}

/** Follow the named direct edge at each depth. An absent edge ends that
 * branch. An edge to an unavailable record makes its outcome unknown.
 * UNION visits a record once at each depth even when several routes meet. */
function nativeAncestorPromptTruth(
	ctx: PredicateCompileContext,
	ancestors: readonly { readonly identifier: string }[],
	match: Truth,
): Truth {
	const identifiers = ancestors.map((step) => step.identifier);
	return sql`(with recursive walk(case_id, hop) as (
		select ${sql.ref(`${ctx.anchorAlias}.case_id`)}, 0
		union
		select parent.case_id, walk.hop + 1 from walk
		join case_indices as edge on edge.case_id = walk.case_id and edge.depth = 1
			and edge.identifier = (${identifiers}::text[])[walk.hop + 1] and edge.ancestor_id <> ''
		left join cases as parent on parent.case_id = edge.ancestor_id
			and parent.app_id = ${ctx.appId} and parent.project_id = ${ctx.projectId}
			and ${caseHasNoUndismissedParkedValues(sql.ref("parent.case_id"))}
		where walk.hop < ${identifiers.length}
	)
	select case when bool_or(accepted) then true when bool_or(accepted is null) then null else false end
	from (select case when walk.case_id is null then null
		when walk.hop = ${identifiers.length} then ${match} else false end as accepted
		from walk left join cases as terminal on terminal.case_id = walk.case_id
			and walk.hop = ${identifiers.length} and terminal.app_id = ${ctx.appId}
			and terminal.project_id = ${ctx.projectId}) as outcomes)`;
}

export function nativeSearchTruth(
	criterion: Extract<CaseSearchCriterion, { kind: "native" }>,
	ctx: PredicateCompileContext,
): Truth {
	const { target, values } = criterion.parameter;
	const read = (source: string, column: string) =>
		sql.ref(`${source}.${column}`);

	switch (target.kind) {
		case "record-id":
			return sql`c.case_id = any(${values}::text[])`;
		case "excluded-owners": {
			// HQ ignores a blank value, then splits the value on each space
			// (`SearchCriteria.value_as_list`) and keeps every case whose owner
			// is none of them (`case_search.blacklist_owner_id`).
			const excluded = values.flatMap((value) =>
				value === "" ? [] : value.split(" "),
			);
			return sql`not coalesce(c.owner_id = any(${excluded}::text[]),false)`;
		}
		case "owner":
			return values.length === 1 && values[0] === ""
				? sql`true`
				: sql`coalesce(c.owner_id = any(${values}::text[]),false)`;
		case "project-space":
			return values.length === 1 && values[0] === ""
				? sql`true`
				: criterion.projectSpace === undefined
					? sql`null::boolean`
					: sql`${values.includes(criterion.projectSpace)}::boolean`;

		case "link":
			throw new Error("A case link needs its history-aware search criterion.");
		case "attribute":
		case "record-name":
		case "property": {
			const sourceValue = (source: string) => {
				if (target.kind === "record-name")
					return sql`${read(source, "case_name")}`;
				if (target.kind === "attribute") {
					if (target.attribute === "status") return caseStatusAt(source);
					const column = {
						id: "case_id",
						type: "case_type",
						owner: "owner_id",
					}[target.attribute];
					return sql`${read(source, column)}`;
				}
				switch (target.property) {
					case "case_name":
						return sql`${read(source, "case_name")}`;
					case "closed_on":
					case "date_opened":
					case "last_modified": {
						// CommCareCase.to_json uses DRF's six fractional digits
						// (HQ settings.REST_FRAMEWORK.DATETIME_FORMAT).
						const column =
							target.property === "date_opened"
								? "opened_on"
								: target.property === "last_modified"
									? "modified_on"
									: "closed_on";
						return sql`to_char(timezone('UTC', ${read(source, column)}), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
					}
					case "external_id":
						return sql`${read(source, "external_id")}`;
					default:
						return criterion.parameter.parentPathPrompt
							? storedJsonbText(`${source}.properties`, target.property, true)
							: sql`${read(source, "properties")} ->> ${target.property}`;
				}
			};
			if (!target.ancestors)
				return propertyMatches(sourceValue("c"), values, criterion.fuzzy, ctx);
			if (criterion.parameter.parentPathPrompt && target.kind === "property")
				return nativeAncestorPromptTruth(
					ctx,
					target.ancestors,
					propertyMatches(
						sourceValue("terminal"),
						values,
						criterion.fuzzy,
						ctx,
					),
				);
			const [first, ...rest] = target.ancestors;
			// Type annotations resolve the author's property. HQ follows the
			// named links themselves, including links retained in old data.
			const path = compileRelationPath(
				{
					kind: "ancestor",
					via: [
						{ identifier: first.identifier },
						...rest.map(({ identifier }) => ({ identifier })),
					],
				},
				relationPathContextFrom(ctx),
			);
			if (path.kind !== "joined")
				throw new Error("An ancestor filter requires a related record.");
			const match =
				target.kind === "attribute" &&
				target.attribute === "status" &&
				!criterion.fuzzy &&
				values.length === 1
					? sql<boolean>`${values[0] !== ""} and ${caseStatusAt(path.leafAlias)} = ${values[0] === "closed" ? "closed" : "open"}`
					: propertyMatches(
							sourceValue(path.leafAlias),
							values,
							criterion.fuzzy,
							ctx,
						);
			// The native ancestor query looks up matching parents and then follows
			// their reverse links. A record with no such ancestor never qualifies.
			return sql`(select case when bool_or(accepted) then true when bool_or(accepted is null) then null else false end
				from (select ${match} as accepted from ${path.buildLeafSubquery()}
					where ${read(path.leafAlias, "anchor_case_id")} = ${read(ctx.anchorAlias, "case_id")}) as parents)`;
		}
	}
}

/** HQ's .date multifield reads the date spellings in corehq/pillows/core.py.
 * Date-only range ends include the complete UTC day. Unknown legacy shapes
 * cannot certify membership; plainly non-date text has no indexed date. */
export function nativeRangeTruth(
	criterion: Extract<CaseSearchCriterion, { kind: "native-range" }>,
	ctx: PredicateCompileContext,
): Truth {
	const { key, field, start, end, blankTarget } = criterion;
	let value: RawBuilder<unknown>;
	switch (key) {
		case "case_name":
		case "name":
			value = sql`c.case_name`;
			break;
		case "closed_on":
		case "date_opened":
		case "last_modified": {
			const column =
				key === "date_opened"
					? "opened_on"
					: key === "last_modified"
						? "modified_on"
						: "closed_on";
			value = sql`to_char(timezone('UTC', ${sql.ref(`c.${column}`)}), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
			break;
		}
		case "external_id":
			value = sql`c.external_id`;
			break;
		default:
			value = sql`c.properties ->> ${key}`;
	}
	const indexed = indexedSearchDate(value);
	const within = sql<
		boolean | null
	>`case when ${indexed.uncertain} then null else coalesce(
		${indexed.millis} >= extract(epoch from ${start}::date::timestamp) * 1000
		and ${indexed.millis} < extract(epoch from (${end}::date + 1)::timestamp) * 1000, false) end`;
	if (!blankTarget) return within;
	const missing =
		"ancestors" in blankTarget && blankTarget.ancestors
			? nativeSearchTruth(
					{
						kind: "native",
						parameter: { key, field, target: blankTarget, values: [""] },
						fuzzy: false,
					},
					ctx,
				)
			: missingNativeProperty(key);
	return sql`(${within} or ${missing})`;
}

/** Raw text indexed under the property key before any numeric, date or exact projection. */
export function nativeSearchPropertyText(key: string) {
	switch (key) {
		case "@case_id":
			return sql`c.case_id`;
		case "@case_type":
			return sql`c.case_type`;
		case "@owner_id":
			return sql`c.owner_id`;
		case "@status":
			return caseStatusAt("c");
		case "case_name":
		case "name":
			return sql`c.case_name`;
		case "closed_on":
		case "date_opened":
		case "last_modified": {
			const column =
				key === "date_opened"
					? "opened_on"
					: key === "last_modified"
						? "modified_on"
						: "closed_on";
			return sql`to_char(timezone('UTC', ${sql.ref(`c.${column}`)}), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
		}
		case "external_id":
			return sql`coalesce(c.external_id,'')`;
		default:
			return sql`c.properties ->> ${key}`;
	}
}
