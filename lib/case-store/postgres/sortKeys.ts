// lib/case-store/postgres/sortKeys.ts
//
// A case list's sort keys as `ORDER BY` terms. Each key's value is projected
// once per row, in a lateral one-row subquery the read joins, and every term
// of the key reads that projection.

import {
	type AliasableExpression,
	type AliasedExpression,
	type RawBuilder,
	sql,
} from "kysely";
import { compilerBugMessage } from "@/lib/domain/expression/errors";
import type { ExpressionCompileContext } from "../sql";
import {
	compileDeviceTextExpression,
	compileIntervalText,
	compilePredicate,
} from "../sql";
import { bindOnce } from "../sql/bindOnce";
import { compileCaseDistance } from "../sql/compileCaseDistance";
import { coreSortNumber } from "../sql/coreSortNumber";
import type { SortKey } from "../store";

/**
 * The index of the first of `values` that `deviceText` holds as a token, as
 * text, `''` when none: Core's `selected(s1, s2)` is
 * `(" " + s1 + " ").contains(" " + s2.trim() + " ")`
 * (commcare-core `xpath/expr/XPathSelectedFunc`), a blank value reading as
 * `""`. `strpos` compares exactly, with no pattern characters to escape.
 */
function compileCaseMapping(
	key: Extract<SortKey, { kind: "case-mapping" }>,
	ctx: ExpressionCompileContext,
): RawBuilder<unknown> {
	const deviceText = compileDeviceTextExpression(
		key.expression,
		key.showOwner ? { ...ctx, showColumnOwnerName: true } : ctx,
	);
	// The value is read once, from the first row that compares it on.
	const firstRead = key.rows.findIndex((row) => row.match !== "condition");
	const chain = (
		rows: readonly (typeof key.rows)[number][],
		otherwise: RawBuilder<unknown>,
		value?: AliasableExpression<unknown>,
	) =>
		rows.reduceRight<RawBuilder<unknown>>((rest, row) => {
			const matches =
				row.match === "condition"
					? compilePredicate(row.when, ctx)
					: value === undefined
						? undefined
						: row.match === "exact"
							? sql<boolean>`${value} = ${row.value}::text`
							: sql<boolean>`strpos(' ' || ${value} || ' ', ${` ${row.value} `}::text) > 0`;
			if (matches === undefined)
				throw new Error(
					compilerBugMessage({
						where: "case-store.compileCaseMapping",
						invariant: "a value row compiled without the value it compares",
					}),
				);
			return sql<unknown>`(case when ${matches} then ${row.result}::text else ${rest} end)`;
		}, otherwise);
	const fallback = sql<unknown>`''::text`;
	if (key.allLabels && key.rows.length > 0) {
		// Every row is tested: the value, where any row compares it, is read
		// once for all of them.
		const labels = (value?: AliasableExpression<unknown>) =>
			sql<unknown>`regexp_replace(concat_ws(' ', ${sql.join(
				key.rows.map((row) => chain([row], fallback, value)),
			)}), '[[:space:]]+', ' ', 'g')`;
		return firstRead === -1
			? labels()
			: bindOnce(
					"mapped_value",
					sql<string>`coalesce((${deviceText})::text,'')`,
					labels,
				);
	}
	if (firstRead === -1) return chain(key.rows, fallback);
	return chain(
		key.rows.slice(0, firstRead),
		bindOnce(
			"mapped_value",
			sql<string>`coalesce((${deviceText})::text,'')`,
			(value) => chain(key.rows.slice(firstRead), fallback, value),
		),
	);
}

/**
 * One sort key as `ORDER BY` terms, in order, each with its direction. The
 * value is the text a device reads (`compileDeviceTextExpression`: a multi
 * select's tokens joined by one space):
 *
 *   1. the blanks term, `nullif((<value>)::text, '') is null`, which
 *      puts a blank or missing value first or last as the key says, whatever
 *      the direction (Core places a blank by `blanks` alone,
 *      `cases/entity/EntitySorter.getCmp`);
 *   2. for `text`, the value lowercased with Unicode case mapping and then
 *      compared by code point, a missing value as `""` (Core compares
 *      `toLowerCase()` strings), so `"10"` sorts before `"2"` as on a
 *      device; `pg_c_utf8` is Postgres's built-in Unicode collation, which
 *      needs no ICU;
 *   3. for `integer` and `decimal`, whether the trimmed text is no number,
 *      then the number, truncated toward zero for `integer`, and under
 *      `integer` whether the untruncated number is at least zero, which puts
 *      `-0.5` before `0` ascending as Core's negative zero sorts.
 *
 * Every term but the blanks term takes the key's direction. The terms read
 * the value from `alias`, a lateral one-row projection the caller joins
 * (`sortedBy`), so each row computes it once for all of them; a column is
 * read in place.
 */
function compileSortKey(
	key: SortKey,
	exprCtx: ExpressionCompileContext,
	caseType: string,
	alias: string,
): {
	/** The projection to join, absent where the value is a column. */
	readonly projection:
		| AliasedExpression<{ value: unknown }, string>
		| undefined;
	readonly terms: {
		readonly expression: RawBuilder<unknown>;
		readonly direction: "asc" | "desc";
	}[];
} {
	const context = key.showOwner
		? { ...exprCtx, showColumnOwnerName: true }
		: exprCtx;
	const rawValue =
		key.kind === "case-mapping"
			? compileCaseMapping(key, exprCtx)
			: key.kind === "interval-text"
				? compileIntervalText(
						{
							caseType,
							readFrom: key.readFrom,
							...(key.relation !== undefined && { via: key.relation.via }),
							property: key.property,
							display: key.display,
							thresholdDays: key.thresholdDays,
							divisorDays: key.divisorDays,
							text: key.text,
						},
						context,
					)
				: compileDeviceTextExpression(key.expression, context);
	const computed =
		key.kind === "distance"
			? compileCaseDistance(rawValue, exprCtx.bindings.viewerLocation, key.mode)
			: rawValue;
	const projection =
		computed.toOperationNode().kind === "ReferenceNode"
			? undefined
			: exprCtx.db
					.selectNoFrom(sql`(${computed})`.as("value"))
					.offset(sql.lit(0))
					.as(alias);
	const value = projection === undefined ? computed : sql.ref(`${alias}.value`);
	const blanks = {
		expression: sql<unknown>`(nullif((${value})::text, '') is null)`,
		direction: key.blanks === "first" ? ("desc" as const) : ("asc" as const),
	};
	const comparator =
		key.kind === "expression" || key.kind === "distance"
			? key.comparator
			: "text";
	if (comparator === "text") {
		return {
			projection,
			terms: [
				blanks,
				{
					expression: sql<unknown>`lower(coalesce((${value})::text, '') collate "pg_c_utf8") collate "C"`,
					direction: key.direction,
				},
			],
		};
	}
	return {
		projection,
		terms: [
			blanks,
			...coreSortNumber(value, comparator, exprCtx.bindings.viewerTimeZone).map(
				(expression) => ({ expression, direction: key.direction }),
			),
		],
	};
}

/**
 * `query` joined to each sort key's value projection, and the `ORDER BY`
 * terms that read them, in order.
 */
export function sortedBy<Query>(
	query: Query,
	sort: readonly SortKey[],
	exprCtx: ExpressionCompileContext,
	caseType: string,
): {
	readonly query: Query;
	readonly terms: {
		readonly expression: RawBuilder<unknown>;
		readonly direction: "asc" | "desc";
	}[];
} {
	let joined = query;
	const terms = sort.flatMap((key, index) => {
		const compiled = compileSortKey(
			key,
			exprCtx,
			caseType,
			`${SORT_VALUE_ALIAS}_${index}`,
		);
		if (compiled.projection !== undefined)
			joined = (joined as SortableCaseQuery).crossJoinLateral(
				compiled.projection,
			) as Query;
		return compiled.terms;
	});
	return { query: joined, terms };
}

/** The one method `sortedBy` needs of a case query; the join adds no
 *  column the query selects, so the query keeps its own type. */
interface SortableCaseQuery {
	crossJoinLateral(
		table: AliasedExpression<{ value: unknown }, string>,
	): unknown;
}

/** A sort key's value projection: private to the read, like the window columns. */
const SORT_VALUE_ALIAS = "__nova_sort_value";
