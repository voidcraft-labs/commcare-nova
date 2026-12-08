import { type Expression, type RawBuilder, sql } from "kysely";
import type { Expression as DomainExpression } from "@/lib/domain/expression";
import {
	searchComparisonPropertyName,
	searchIndexedTemporalValue,
} from "@/lib/domain/expression/searchIndexedComparison";
import { scalarDataType, typeOf } from "@/lib/domain/expression/typeChecker";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
import { SYSTEM_DATETIME_CASE_PROPERTIES } from "@/lib/domain/standardCaseProperties";
import {
	type CaseSearchCriterion,
	type CaseSearchParameter,
	CaseSearchUnavailableError,
} from "../searchRequest";
import type { PredicateCompileContext } from "../sql";
import {
	certifiedFuzzyMatch,
	type FuzzyScope,
} from "../sql/certifiedFuzzyMatch";
import { compileExpression } from "../sql/compileExpression";
import {
	compilePredicate,
	expressionContextFor,
	searchAncestorIdBase,
} from "../sql/compilePredicate";
import {
	caseHasNoUndismissedParkedValues,
	compileRelationPath,
	relationPathContextFrom,
} from "../sql/compileRelationPath";
import { recordQueryContextFor } from "../sql/compileTerm";
import { caseStatusAt, storedJsonbText } from "../sql/restoredCaseText";
import {
	indexedSearchDate,
	readsIndexedSearchDateSpelling,
	writtenIndexDateHasClockFraction,
} from "../sql/searchIndexedDate";
import { SEARCH_KEYWORD_MAX_UTF16 } from "../sql/searchIndexedKeyword";
import {
	searchIndexedPropertyMissing,
	searchIndexedPropertyTexts,
} from "../sql/searchIndexedProperty";

type Truth = RawBuilder<boolean | null>;

/** HQ's date functions return text. Linux strftime omits the leading zeroes
 * of a year below 1000, which is fine for an exact term but fails if another
 * native function or range consumes that text as a date. SQL dates carry
 * neither distinction, so validate those operands before visiting cases.
 * A shift can also overflow Python's calendar even when used as an exact term. */
export async function checkSearchCalendarOperands(
	expression: DomainExpression | undefined,
	ctx: PredicateCompileContext,
): Promise<void> {
	if (!expression || ctx.reading !== "search") return;
	const values = new Map<
		DomainExpression,
		{ field: string; firstYear: number }
	>();
	const recordContext = recordQueryContextFor(ctx);
	const consumesDateText = (
		operand: DomainExpression,
		field = "Search condition",
	) => {
		if (
			(operand.kind === "date-coerce" ||
				operand.kind === "date-add" ||
				operand.kind === "today") &&
			scalarDataType(typeOf(operand, recordContext)?.data) === "date"
		)
			values.set(operand, { field, firstYear: 1000 });
	};
	walkExpressionNodes(expression, (node) => {
		switch (node.kind) {
			case "date-coerce":
			case "datetime-coerce":
			case "double":
				consumesDateText(node.value);
				break;
			case "date-add":
				if (!values.has(node))
					values.set(node, { field: "Search condition", firstYear: 1 });
				consumesDateText(node.date);
				break;
			case "between": {
				const field = searchComparisonPropertyName(node.left);
				if (node.lower) consumesDateText(node.lower, field);
				if (node.upper) consumesDateText(node.upper, field);
				break;
			}
			case "eq":
			case "neq":
			case "gt":
			case "gte":
			case "lt":
			case "lte": {
				const field = searchComparisonPropertyName(node.left);
				if (
					field !== undefined &&
					((node.kind !== "eq" && node.kind !== "neq") ||
						SYSTEM_DATETIME_CASE_PROPERTIES.has(field))
				)
					consumesDateText(node.right, field);
				break;
			}
			case "match":
				if (node.mode === "fuzzy-date")
					consumesDateText(
						node.value,
						node.property.kind === "prop" ? node.property.property : undefined,
					);
				break;
		}
	});
	if (values.size === 0) return;
	const compiled = [...values].map(([value, { field, firstYear }]) => {
		const day = compileExpression(value, {
			...expressionContextFor(ctx),
			searchValueField: field,
		});
		const data = scalarDataType(typeOf(value, recordContext)?.data);
		const utcDate =
			data === "datetime"
				? sql`timezone('UTC', (${day})::timestamptz)::date`
				: sql`(${day})::date`;
		return sql`(${field}::text, ${firstYear}::int, ${utcDate})`;
	});
	const result = await sql<{
		field: string;
	}>`select field from (values ${sql.join(compiled)}) as operands(field, first_year, day)
		where (day between make_date(first_year, 1, 1) and date '9999-12-31') is not true limit 1`.execute(
		ctx.db,
	);
	const invalid = result.rows[0];
	if (invalid)
		throw new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field: invalid.field,
		});
}

/** case_properties.value is whitespace-analyzed text, and its exact subfield
 * is a case-sensitive keyword (ignore_above 8191 UTF-16 code units). */
function propertyMatches(
	entries: readonly Expression<unknown>[],
	values: readonly string[],
	fuzzy: boolean,
	scope: FuzzyScope,
	literalArray = false,
): Truth {
	const blank = !literalArray && values.includes("");
	const terms = literalArray ? values : values.filter((v) => v !== "");
	const matches: Truth[] = blank ? [searchIndexedPropertyMissing(entries)] : [];
	const first = terms[0];
	if (first !== undefined) {
		const keywords = terms.filter(
			(value) => value.length <= SEARCH_KEYWORD_MAX_UTF16,
		);
		for (const text of entries) {
			matches.push(
				fuzzy
					? certifiedFuzzyMatch(text, sql.val(first), scope)
					: sql`coalesce((${text})::text = any(${keywords}::text[]), false)`,
			);
		}
	}
	return matches.length ? sql`(${sql.join(matches, sql` or `)})` : sql`false`;
}

export function missingNativeProperty(key: string): Truth {
	return searchIndexedPropertyMissing(searchIndexedPropertyTexts("c", key));
}

type AncestorSearchTarget = Extract<
	CaseSearchParameter["target"],
	{ kind: "attribute" | "record-name" | "property" }
>;

const indexedDateTimeSource = {
	closed_on: "closed_on",
	date_opened: "opened_on",
	last_modified: "modified_on",
} as const;

function ancestorSearchValue(
	target: AncestorSearchTarget,
	source: string,
	restoredText: boolean,
) {
	const read = (column: string) => sql.ref(`${source}.${column}`);
	if (target.kind === "record-name") return read("case_name");
	if (target.kind === "attribute") {
		if (target.attribute === "status") return caseStatusAt(source);
		return read(
			{ id: "case_id", type: "case_type", owner: "owner_id" }[target.attribute],
		);
	}
	switch (target.property) {
		case "case_name":
			return read("case_name");
		case "external_id":
			return read("external_id");
		case "closed_on":
		case "date_opened":
		case "last_modified": {
			// CommCareCase.to_json uses DRF's six fractional digits.
			const column = indexedDateTimeSource[target.property];
			return sql`to_char(timezone('UTC', ${read(column)}), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
		}
		default:
			return restoredText
				? storedJsonbText(`${source}.properties`, target.property, true)
				: sql`${read("properties")} ->> ${target.property}`;
	}
}

/** HQ's ancestor CSQL passes a clock spelling to the index as written.
 * A calendar day instead starts at the Project's midnight for 24 hours. */
function ancestorSystemDateTimeMatch(
	instant: Expression<unknown>,
	values: readonly string[],
	field: string,
	zone: string | undefined,
): Truth {
	const [value] = values;
	const date =
		values.length === 1 && value && searchIndexedTemporalValue(value, false);
	if (!date)
		throw new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field,
		});
	const stored = sql`date_trunc('milliseconds', (${instant})::timestamptz)`;
	if (date.kind === "date") {
		if (!zone)
			throw new CaseSearchUnavailableError({
				kind: "project-zone-unavailable",
			});
		const start = sql`timezone(${zone}, ${date.value}::date::timestamp)`;
		return sql`coalesce(${stored} >= ${start} and ${stored} < ${start} + interval '24 hours', false)`;
	}
	if (!readsIndexedSearchDateSpelling(value))
		throw new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field,
		});
	const millis = indexedSearchDate(sql.val(value));
	const indexed = sql`extract(epoch from ${stored}) * 1000`;
	return writtenIndexDateHasClockFraction(value)
		? sql`coalesce(${indexed} = ${millis}, false)`
		: sql`coalesce(${indexed} between ${millis} and ${millis} + 999, false)`;
}

function nativeAncestorPromptMatch(
	criterion: Extract<CaseSearchCriterion, { kind: "native" }>,
	target: AncestorSearchTarget,
	source: string,
	values: readonly string[],
	fuzzy: boolean,
	scope: FuzzyScope & Partial<Pick<PredicateCompileContext, "bindings">>,
): Truth {
	if (
		target.kind === "property" &&
		Object.hasOwn(indexedDateTimeSource, target.property)
	) {
		const column =
			indexedDateTimeSource[
				target.property as keyof typeof indexedDateTimeSource
			];
		return ancestorSystemDateTimeMatch(
			sql.ref(`${source}.${column}`),
			values,
			criterion.parameter.field,
			scope.bindings?.projectTimeZone,
		);
	}
	if (fuzzy) {
		// Similar matching uses the nested index for metadata and stored
		// custom properties under the exact terminal key alike.
		const terminal =
			target.kind === "property"
				? target.property
				: target.kind === "record-name"
					? "name"
					: {
							id: "@case_id",
							type: "@case_type",
							owner: "@owner_id",
							status: "@status",
						}[target.attribute];
		return propertyMatches(
			searchIndexedPropertyTexts(source, terminal),
			values,
			true,
			scope,
		);
	}
	// Pinned HQ's CSQL compares status as a boolean. Only "closed"
	// compares with true, any other provided text compares with false.
	const matchValues =
		target.kind === "attribute" && target.attribute === "status"
			? values.map((value) => value && (value === "closed" ? "closed" : "open"))
			: values;
	return propertyMatches(
		[ancestorSearchValue(target, source, true)],
		matchValues,
		false,
		scope,
		values.length > 1,
	);
}

// HQ compiles a submitted blank alongside an answer as an independent
// exact comparison, even when the Project matches the answer by similarity.
function nativeAncestorBranches(
	criterion: Extract<CaseSearchCriterion, { kind: "native" }>,
): readonly { values: readonly string[]; fuzzy: boolean }[] {
	const { values } = criterion.parameter;
	if (criterion.alsoMissingAncestor)
		return [
			{ values, fuzzy: criterion.fuzzy },
			{ values: [""], fuzzy: false },
		];
	return [{ values, fuzzy: criterion.fuzzy }];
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
	ctx: Pick<PredicateCompileContext, "db" | "appId" | "projectId"> &
		Partial<Pick<PredicateCompileContext, "bindings">>,
	windows = HQ_PARENT_LOOKUP_WINDOWS,
): Promise<void> {
	const { target, field } = criterion.parameter;
	if (
		!criterion.parameter.parentPathPrompt ||
		!("ancestors" in target) ||
		!target.ancestors
	)
		return;
	for (const { values, fuzzy } of nativeAncestorBranches(criterion)) {
		const match = nativeAncestorPromptMatch(
			criterion,
			target,
			"terminal",
			values,
			fuzzy,
			ctx,
		);
		await checkReversePathLookupLimit(
			target.ancestors.map((step) => step.identifier),
			field,
			match,
			ctx,
			windows,
		);
	}
}

/** The terminal predicate runs on the case with alias `terminal`. */
export async function checkReversePathLookupLimit(
	ancestors: readonly string[],
	field: string,
	match: Truth,
	ctx: Pick<PredicateCompileContext, "db" | "appId" | "projectId">,
	windows = HQ_PARENT_LOOKUP_WINDOWS,
	first: "terminal" | "intermediate" = "terminal",
): Promise<void> {
	const terminalLimit = Math.min(windows[first], windows.reverseTerms);
	const intermediateLimit = Math.min(
		windows.intermediate,
		windows.reverseTerms,
	);
	const terminal = sql`select terminal.case_id from cases as terminal
		where terminal.app_id = ${ctx.appId} and terminal.project_id = ${ctx.projectId} and (${match}) is not false`;
	const steps = [
		{ name: "terminal_matches", limit: terminalLimit, query: terminal },
	];
	for (let remaining = ancestors.length - 1; remaining > 0; remaining--) {
		const previous = steps[steps.length - 1];
		const matches = sql.id(previous.name);
		const query = sql`select child.case_id from cases as child
			where child.app_id = ${ctx.appId} and child.project_id = ${ctx.projectId}
				and not exists (select 1 from ${matches} offset ${previous.limit} limit 1)
				and exists (
					select 1 from case_indices as edge
					join ${matches} as matched on matched.case_id = edge.ancestor_id
					where edge.case_id = child.case_id and edge.depth = 1 and edge.identifier = ${ancestors[remaining]}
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

/** A child lookup counts its matching parent IDs before applying any
 * count threshold or other filters on the primary Search results. */
export async function checkSearchSubcaseWindow(
	expression: DomainExpression | undefined,
	ctx: PredicateCompileContext,
	maximum = 500_000,
): Promise<void> {
	if (expression === undefined) return;
	const candidates: Extract<
		DomainExpression,
		{ kind: "exists" | "missing" | "count" }
	>[] = [];
	walkExpressionNodes(expression, (node) => {
		if (
			(node.kind === "exists" ||
				node.kind === "missing" ||
				node.kind === "count") &&
			node.via.kind === "subcase"
		)
			candidates.push(node);
	});
	for (const node of candidates) {
		if (node.via.kind !== "subcase") continue;
		const { identifier, ofCaseType } = node.via;
		const filter =
			node.where === undefined
				? sql`true`
				: compilePredicate(node.where, {
						...ctx,
						anchorAlias: "subcase",
						currentCaseType: ofCaseType,
						searchBound: "possible",
					});
		const check = sql<{ exceeded: boolean }>`select exists (
			select distinct edge.ancestor_id from case_indices as edge
			join cases as subcase on subcase.case_id = edge.case_id
			where subcase.app_id = ${ctx.appId} and subcase.project_id = ${ctx.projectId}
			and edge.depth = 1 and edge.identifier = ${identifier}
			and edge.ancestor_id <> ''
			and ${ofCaseType === undefined ? sql`true` : sql`subcase.case_type = ${ofCaseType}`}
			and ${filter}
			offset ${maximum} limit 1
		) as exceeded`;
		if ((await check.execute(ctx.db)).rows[0]?.exceeded)
			throw new CaseSearchUnavailableError({
				kind: "parent-lookup-limit",
				field: "Search condition",
			});
	}
}

/** Search resolves each ancestor predicate before the main query. HQ caps
 * terminal case matches, then takes only the index's first million matches
 * at each intermediate reverse hop. Preview has no copy of that hit order. */
export async function checkSearchAncestorWindows(
	expression: DomainExpression | undefined,
	ctx: PredicateCompileContext,
	windows = { terminal: 500_000, intermediate: 1_000_000 },
): Promise<void> {
	if (!expression) return;
	const candidates: Extract<
		DomainExpression,
		{ kind: "exists" | "missing" }
	>[] = [];
	walkExpressionNodes(expression, (node) => {
		if (
			(node.kind === "exists" || node.kind === "missing") &&
			node.via.kind === "ancestor"
		)
			candidates.push(node);
	});
	for (const node of candidates) {
		if (node.via.kind !== "ancestor") continue;
		const terminalType = node.via.via.at(-1)?.throughCaseType;
		const directBound =
			node.where?.kind === "eq" &&
			node.where.left.kind === "term" &&
			node.where.left.term.kind === "prop" &&
			node.where.left.term.searchAncestorCaseId
				? node.where.right
				: undefined;
		const intermediates = node.via.via.slice(1).reverse();
		if (directBound !== undefined && !intermediates.length) continue;
		const steps: {
			name: string;
			limit: number | undefined;
			query: Expression<unknown>;
		}[] = [];
		if (directBound !== undefined)
			steps.push({
				name: "ancestor_terminal",
				limit: undefined,
				query: sql`select case_id from ${searchAncestorIdBase(directBound, ctx)} as ids(case_id)`,
			});
		else {
			const terminalContext = {
				...ctx,
				currentCaseType: terminalType,
				anchorAlias: "ancestor_terminal_case",
				searchBound: "possible" as const,
			};
			const keep = node.where
				? compilePredicate(node.where, terminalContext)
				: sql`true`;
			steps.push({
				name: "ancestor_terminal",
				limit: windows.terminal,
				query: sql`select case_id from cases as ancestor_terminal_case
					where app_id = ${ctx.appId} and project_id = ${ctx.projectId}
					and ${keep}
					and ${terminalType === undefined ? sql`true` : sql`case_type = ${terminalType}`}`,
			});
		}
		for (const [index, step] of intermediates.entries()) {
			const prior = steps[steps.length - 1];
			const previous = sql.id(prior.name);
			const within =
				prior.limit === undefined
					? sql`true`
					: sql`not exists (select 1 from ${previous} offset ${prior.limit} limit 1)`;
			steps.push({
				name: `ancestor_hop_${index}`,
				limit: windows.intermediate,
				query: sql`select child.case_id from cases as child
					where child.app_id = ${ctx.appId} and child.project_id = ${ctx.projectId}
					and ${within}
					and exists (select 1 from case_indices as edge join ${previous} as prior on prior.case_id = edge.ancestor_id
						where edge.case_id = child.case_id and edge.depth = 1 and edge.identifier = ${step.identifier}
						and edge.ancestor_id <> '')`,
			});
		}
		const ctes = steps.map(
			({ name, limit, query }) =>
				sql`${sql.id(name)} as materialized (${query} ${limit === undefined ? sql`` : sql`limit ${limit + 1}`})`,
		);
		const exceeded = steps.flatMap(({ name, limit }) =>
			limit === undefined
				? []
				: [sql`exists (select 1 from ${sql.id(name)} offset ${limit} limit 1)`],
		);
		const check = sql<{ exceeded: boolean }>`with ${sql.join(ctes)}
			select (${sql.join(exceeded, sql` or `)}) as exceeded`;
		if ((await check.execute(ctx.db)).rows[0]?.exceeded)
			throw new CaseSearchUnavailableError({
				kind: "parent-lookup-limit",
				field: "Search condition",
			});
	}
}

export function nativeSearchTruth(
	criterion: Extract<CaseSearchCriterion, { kind: "native" }>,
	ctx: PredicateCompileContext,
): Truth {
	const { target, values, key } = criterion.parameter;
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
			const sourceValue = (source: string) =>
				ancestorSearchValue(target, source, false);
			if (!target.ancestors)
				return propertyMatches(
					searchIndexedPropertyTexts("c", key),
					values,
					criterion.fuzzy,
					ctx,
				);
			if (criterion.parameter.parentPathPrompt) {
				const branches = nativeAncestorBranches(criterion).map(
					({ values, fuzzy }) =>
						nativeAncestorPromptMatch(
							criterion,
							target,
							"terminal",
							values,
							fuzzy,
							ctx,
						),
				);
				return nativeAncestorPromptTruth(
					ctx,
					target.ancestors,
					sql`(${sql.join(branches, sql` or `)})`,
				);
			}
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
							[sourceValue(path.leafAlias)],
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
): Truth {
	const { key, start, end } = criterion;
	return sql<boolean>`(${sql.join(
		searchIndexedPropertyTexts("c", key).map((value) => {
			const indexed = indexedSearchDate(value);
			return sql`coalesce(
				${indexed} >= extract(epoch from ${start}::date::timestamp) * 1000
				and ${indexed} < extract(epoch from (${end}::date + 1)::timestamp) * 1000, false)`;
		}),
		sql` or `,
	)})`;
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
