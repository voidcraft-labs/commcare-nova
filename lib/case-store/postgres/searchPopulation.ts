import { type Kysely, type Expression as SqlExpression, sql } from "kysely";
import type { CaseType } from "@/lib/domain/blueprint";
import type { Expression } from "@/lib/domain/expression";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
import { isStandardCaseListProperty } from "@/lib/domain/standardCaseProperties";
import {
	type CaseSearchCriterion,
	type CaseSearchRequest,
	CaseSearchUnavailableError,
	type SearchUnavailableReason,
} from "../searchRequest";
import {
	compileFuzzyQueries,
	compilePredicate,
	type PredicateCompileContext,
} from "../sql";
import {
	type FuzzyScope,
	fuzzyExpansionExceeded,
} from "../sql/certifiedFuzzyMatch";
import {
	compileRelationPath,
	relationPathContextFrom,
} from "../sql/compileRelationPath";
import type { Database } from "../sql/database";
import { indexedSearchDate } from "../sql/searchIndexedDate";
import { indexedSearchNumber } from "../sql/searchIndexedNumber";
import {
	checkParentPathLookupLimit,
	missingNativeProperty,
	nativeRangeTruth,
	nativeSearchPropertyText,
	nativeSearchTruth,
} from "./nativeSearchMatching";

/** Conditions using the native term dictionary are resolved together with
 * the other request filters. An uncertain candidate cannot enter the WHERE
 * clause as false and be lost before its membership has been decided. */
export function indexedSearchCondition(
	expression: Expression | undefined,
	types: ReadonlyMap<string, CaseType> | undefined,
	caseType: string,
): CaseSearchCriterion | undefined {
	if (!expression) return;
	let reason:
		| Extract<CaseSearchCriterion, { kind: "search-condition" }>["reason"]
		| undefined;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "match" && node.mode === "fuzzy") {
			reason ??= {
				kind: "fuzzy-expansion-unavailable",
				field:
					node.property.kind === "prop"
						? node.property.property
						: "Search condition",
			};
		}
		if (
			node.kind !== "gt" &&
			node.kind !== "gte" &&
			node.kind !== "lt" &&
			node.kind !== "lte" &&
			node.kind !== "eq" &&
			node.kind !== "neq" &&
			node.kind !== "between" &&
			node.kind !== "in"
		)
			return;
		if (node.left.kind !== "term" || node.left.term.kind !== "prop") return;
		const prop = node.left.term;
		if (isStandardCaseListProperty(prop.property)) return;
		const declared = types
			?.get(prop.caseType ?? caseType)
			?.properties.find((property) => property.name === prop.property);
		if (
			(node.kind === "eq" || node.kind === "neq" || node.kind === "in") &&
			declared?.data_type !== "datetime"
		)
			return;
		if (
			declared &&
			["text", "time", "int", "decimal", "date", "datetime"].includes(
				declared.data_type ?? "text",
			)
		)
			reason ??= { kind: "indexed-value-unavailable", field: prop.property };
	});
	return reason ? { kind: "search-condition", expression, reason } : undefined;
}

/** Candidate truth is deliberately three-valued. SQL AND excludes a failed
 * independent condition even when another condition on that row is unknown. */
function criterionTruth(
	criterion: CaseSearchCriterion,
	ctx: PredicateCompileContext,
) {
	if (criterion.kind === "search-condition") {
		const certain = compilePredicate(criterion.expression, {
			...ctx,
			searchBound: "certain",
		});
		const possible = compilePredicate(criterion.expression, {
			...ctx,
			searchBound: "possible",
		});
		return sql<
			boolean | null
		>`case when ${certain} then true when coalesce(${possible}, false) then null else false end`;
	}
	if (criterion.kind === "missing-property") {
		// Multiple blanks on an ancestor or index take HQ's ordinary
		// missing-key branch under the original, unmodified key.
		return missingNativeProperty(criterion.key);
	}
	if (criterion.kind === "unavailable")
		return sql<boolean | null>`null::boolean`;
	if (criterion.kind === "native-range")
		return nativeRangeTruth(criterion, ctx);
	if (criterion.kind === "native") return nativeSearchTruth(criterion, ctx);
	if (criterion.kind === "fuzzy") {
		const certain = criterion.definiteMatch
			? compilePredicate(criterion.definiteMatch, ctx)
			: sql`false`;
		const excluded = criterion.definiteMiss
			? compilePredicate(criterion.definiteMiss, ctx)
			: sql`false`;
		return sql<
			boolean | null
		>`case when ${certain} then true when ${excluded} then false else null end`;
	}

	const accepted = (source: string) => {
		const column = (name: string) => sql.ref(`${source}.${name}`);
		const live = sql`select edge.ancestor_id from case_indices as edge
			join cases as target on target.case_id = edge.ancestor_id and target.app_id = ${column("app_id")} and target.project_id = ${column("project_id")}
			where edge.case_id = ${column("case_id")} and edge.depth = 1 and edge.identifier = ${criterion.identifier}`;
		const nonblank = criterion.values.filter((value) => value !== "");
		const hasTarget = sql<boolean>`exists(select 1 from (${live}) as link where link.ancestor_id = any(${nonblank}::text[]))`;
		if (criterion.blankPropertyKey !== undefined)
			return sql<boolean>`(${hasTarget} or coalesce(${column("properties")} ->> ${criterion.blankPropertyKey}, '') = '')`;
		if (criterion.blankInMultiple !== undefined)
			return sql<boolean>`(${hasTarget} or ${compilePredicate(criterion.blankInMultiple, ctx)})`;
		if (!criterion.values.includes("")) return hasTarget;
		return sql<boolean | null>`case when exists (${live}) then ${hasTarget}
			when ${criterion.identifier} = any(${column("cleared_index_identifiers")}) then true
			when ${column("index_history_complete")} then false else null end`;
	};
	const [first, ...rest] = criterion.ancestors ?? [];
	if (!first) return accepted(ctx.anchorAlias);
	const prefix = compileRelationPath(
		{
			kind: "ancestor",
			via: [
				{ identifier: first },
				...rest.map((identifier) => ({ identifier })),
			],
		},
		relationPathContextFrom(ctx),
	);
	if (prefix.kind !== "joined")
		throw new Error("A reverse-index path requires an ancestor.");
	return sql<
		boolean | null
	>`(select case when bool_or(matched) then true when bool_or(matched is null) then null else false end
		from (select ${accepted(prefix.leafAlias)} as matched from ${prefix.buildLeafSubquery()}
		where ${sql.ref(prefix.leafAlias + ".anchor_case_id")} = ${sql.ref(ctx.anchorAlias + ".case_id")}) as sources)`;
}

/** Why a similar match stayed undecided: past HQ's expansion limit for some
 * query, or text Preview cannot read as the index does. */
async function fuzzyRefusal(
	db: Kysely<Database>,
	candidates: SqlExpression<unknown>,
	field: string,
	queries: readonly SqlExpression<unknown>[],
	scope: FuzzyScope,
): Promise<SearchUnavailableReason> {
	if (queries.length === 0)
		return { kind: "fuzzy-expansion-unavailable", field };
	const result = await sql<{
		exceeded: boolean | null;
	}>`select bool_or(${sql.join(
		queries.map((query) => fuzzyExpansionExceeded(query, scope)),
		sql` or `,
	)}) as exceeded from (${candidates}) as c`.execute(db);
	return {
		kind: result.rows[0]?.exceeded
			? "fuzzy-expansion-unavailable"
			: "fuzzy-text-unavailable",
		field,
	};
}

/** Select the bounded, certified primary set. The caller's candidate relation
 * already enforces open status, type, Project, app, holds and request
 * conditions. Only the returned IDs reach the detail query. The two share
 * one repeatable snapshot; no Preview client supplies or retains these IDs. */
export async function searchPopulationIds(
	db: Kysely<Database>,
	candidates: SqlExpression<unknown>,
	ctx: PredicateCompileContext,
	request: CaseSearchRequest,
): Promise<readonly string[]> {
	const limit = request.maximum ?? 500;
	const criteria = request.criteria ?? [];
	for (const criterion of criteria)
		if (criterion.kind === "native" && criterion.parameter.parentPathPrompt)
			await checkParentPathLookupLimit(criterion, ctx);
	const order = request.order ?? [];
	const alias = (index: number) => sql.ref(`match_${index}`);
	const key = (index: number) => sql.ref(`key_${index}`);
	const projections = criteria.map(
		(criterion, index) =>
			sql`, ${criterionTruth(criterion, ctx)} as ${alias(index)}`,
	);

	const uncertainIndexValues: { index: number; key: string }[] = [];
	for (const [index, sort] of order.entries()) {
		const value = nativeSearchPropertyText(sort.key);
		let indexed: SqlExpression<unknown>;
		switch (sort.type) {
			case "text": {
				// Elasticsearch's keyword mapper compares Java string length (UTF-16 units).
				const supplemental = `[^${String.fromCodePoint(0x10000)}-${String.fromCodePoint(0x10ffff)}]`;
				indexed = sql`(case when char_length(${value}) + char_length(regexp_replace(${value} collate "C", ${supplemental}, '', 'g')) <= 8191 then ${value} end) collate "C"`;
				break;
			}
			case "number": {
				// Keep unclear index values out of certified ordering if they
				// could affect a worker's result. Elasticsearch distinguishes
				// -0.0 from +0.0; the second key preserves that distinction where
				// the database compares equal zeroes.
				const number = indexedSearchNumber(value);
				indexed = sql`case when ${number.number} is not null then array[
					${number.number},
					case when ${number.number} = 0 and left(${number.trimmed},1) = '-' then -1 else 0 end
				] end`;
				uncertainIndexValues.push({ index, key: sort.key });
				projections.push(
					sql`, ${number.uncertain} as ${sql.ref(`unknown_key_${index}`)}`,
				);
				break;
			}
			case "date": {
				const date = indexedSearchDate(value);
				indexed = date.instant;
				uncertainIndexValues.push({ index, key: sort.key });
				projections.push(
					sql`, ${date.uncertain} as ${sql.ref(`unknown_key_${index}`)}`,
				);
				break;
			}
		}
		projections.push(sql`, ${indexed} as ${key(index)}`);
	}
	const unknownKey =
		uncertainIndexValues.length === 0
			? sql`null::text`
			: sql`case ${sql.join(
					uncertainIndexValues.map(
						({ index, key }) =>
							sql`when ${sql.ref(`unknown_key_${index}`)} then ${key}::text`,
					),
					sql` `,
				)} end`;

	const sortOrder =
		order.length === 0
			? sql`(select null)`
			: sql.join(
					order.map(
						(o, i) =>
							sql`${key(i)} ${o.direction === "desc" ? sql`desc nulls last` : o.missing === "last" ? sql`asc nulls last` : sql`asc nulls first`}`,
					),
				);
	const possible =
		criteria.length === 0
			? sql`true`
			: sql.join(
					criteria.map((_, i) => sql`${alias(i)} is distinct from false`),
					sql` and `,
				);
	const uncertain =
		criteria.length === 0
			? sql`null::integer`
			: sql`case ${sql.join(
					criteria.map(
						(_, i) => sql`when ${alias(i)} is null then ${i}::integer`,
					),
					sql` `,
				)} else null end`;
	const result = await sql<{
		ids: string[];
		unknown_criterion: number | null;
		cutoff_tie: boolean;
		order_tie: boolean;
		exceeds_base: boolean;
		unknown_key: string | null;
	}>`with candidates as (
		select c.case_id ${sql.join(projections, sql` `)} from (${candidates}) as c
	), possible as materialized (
		select candidates.*, ${uncertain} as unknown_criterion from candidates where ${possible}
	), ranked as (
		select case_id, rank() over (order by ${sortOrder}) as hit_rank
		from possible where unknown_criterion is null
		order by ${sortOrder} limit ${limit + 1}
	), boundary as (
		select hit_rank, row_number() over (order by hit_rank, case_id collate "C") as position, case_id from ranked
	)
	select array(select case_id from boundary where position <= ${limit} order by position) as ids,
		(select min(unknown_criterion) from possible) as unknown_criterion,
		(select min(${unknownKey}) from possible) as unknown_key,
		exists(select 1 from boundary where position > ${limit}) as exceeds_base,
		exists(select 1 from boundary where position = ${limit + 1} and hit_rank <= ${limit}) as cutoff_tie,
		exists(select 1 from boundary where position <= ${limit} and hit_rank < position) as order_tie`.execute(
		db,
	);
	const row = result.rows[0];
	if (row === undefined)
		throw new Error("Search membership did not return its verdict.");
	if (row.unknown_criterion !== null) {
		const criterion = criteria[row.unknown_criterion];
		if (criterion === undefined)
			throw new Error("Search membership named a missing criterion.");
		if (criterion.kind === "missing-property")
			throw new Error("An exact missing-key criterion yielded unknown.");
		if (
			criterion.kind === "search-condition" &&
			criterion.reason.kind === "fuzzy-expansion-unavailable"
		)
			throw new CaseSearchUnavailableError(
				await fuzzyRefusal(
					db,
					candidates,
					criterion.reason.field,
					compileFuzzyQueries(criterion.expression, ctx),
					ctx,
				),
			);
		if (
			criterion.kind === "unavailable" ||
			criterion.kind === "search-condition"
		)
			throw new CaseSearchUnavailableError(criterion.reason);
		if (criterion.kind === "native-range")
			throw new CaseSearchUnavailableError({
				kind: "search-range-unavailable",
				field: criterion.field,
			});
		if (criterion.kind === "native") {
			const { field, target, values } = criterion.parameter;
			if (criterion.parameter.parentPathPrompt)
				throw new CaseSearchUnavailableError({
					kind: "parent-value-unavailable",
					field,
				});
			throw new CaseSearchUnavailableError(
				target.kind === "project-space"
					? { kind: "project-space-unavailable", field }
					: await fuzzyRefusal(
							db,
							candidates,
							field,
							values
								.filter((value) => value !== "")
								.map((value) => sql.val(value)),
							ctx,
						),
			);
		}
		throw new CaseSearchUnavailableError(
			criterion.kind === "index"
				? {
						kind: "link-history-unavailable",
						field: criterion.field,
						identifier: criterion.identifier,
					}
				: { kind: "fuzzy-expansion-unavailable", field: criterion.field },
		);
	}
	if (request.maximum === null && row.exceeds_base)
		throw new CaseSearchUnavailableError({ kind: "result-limit-unavailable" });
	if (request.readsHitScore && row.ids.length > 0)
		throw new CaseSearchUnavailableError({ kind: "hit-score-unavailable" });
	if (
		row.unknown_key !== null &&
		(row.exceeds_base || (request.readsHitOrder && row.ids.length > 1))
	)
		throw new CaseSearchUnavailableError({
			kind: "indexed-value-unavailable",
			field: row.unknown_key,
		});
	if (row.cutoff_tie)
		throw new CaseSearchUnavailableError({ kind: "cutoff-order-unavailable" });
	if (request.readsHitOrder && row.order_tie)
		throw new CaseSearchUnavailableError({ kind: "hit-order-unavailable" });
	return row.ids;
}
