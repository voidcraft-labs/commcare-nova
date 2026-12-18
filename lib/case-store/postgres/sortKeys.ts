// lib/case-store/postgres/sortKeys.ts
//
// A case list's sort keys as `ORDER BY` terms. Each key's value is a hidden
// column of the fully filtered read, computed once per row that needs it;
// a query around that read orders and pages by terms that read the columns,
// and a page's display columns are computed around the page alone.

import {
	type AliasableExpression,
	type AliasedExpression,
	type AliasedRawBuilder,
	type Kysely,
	type RawBuilder,
	type SelectQueryBuilder,
	type SelectQueryNode,
	sql,
} from "kysely";
import { compilerBugMessage } from "@/lib/domain/expression/errors";
import type { ExpressionCompileContext } from "../sql";
import {
	compileDeviceTextExpression,
	compileIntervalText,
	compilePredicate,
	compileRecordColumnValue,
} from "../sql";
import { bindOnce } from "../sql/bindOnce";
import { compileCaseDistance } from "../sql/compileCaseDistance";
import { coreSortNumber } from "../sql/coreSortNumber";
import type { Database } from "../sql/database";
import { LIST_REPLAY_LIMIT, SLEEP_NEGATIVE } from "../sql/sleepWait";
import type { SearchSortColumn, SearchSortValues, SortKey } from "../store";

/** Reassemble each cell before using the normal sort terms. A plain string
 * becomes one piece, and numeric pieces refer to the shared text by index.
 * No worker-controlled text is interpreted as a delimiter or a reference. */
function projectedText({ cells, shared }: SearchSortColumn) {
	const data = JSON.stringify(cells);
	if (!shared.length) return sql<string>`${data}::jsonb ->> c.case_id`;
	return sql<string>`(
		select string_agg(
			case when jsonb_typeof(piece) = 'number'
				then ${JSON.stringify(shared)}::jsonb ->> (piece::integer)
				else piece #>> '{}' end,
			'' order by ordinal)
		from jsonb_array_elements('[]'::jsonb || (${data}::jsonb -> c.case_id))
			with ordinality as pieces(piece, ordinal)
	)`;
}

/** Quick Filter reads the same text as the comparator, including a
 * calendar day. Return it as text before the driver can turn a SQL date
 * into a JavaScript Date. Keep a missing value NULL until the deferred
 * comparison distinguishes an evaluated blank from a skipped value. */
export function compileOrderCalculation(
	expression: Extract<SortKey, { kind: "expression" }>["expression"],
	ctx: ExpressionCompileContext,
) {
	return sql<
		string | null
	>`(${compileDeviceTextExpression(expression, ctx)})::text`;
}

/**
 * Web Apps compares only the rows Quick Filter leaves. Project each value
 * once in SQL, keeping a reached negative wait separate from a valid blank.
 * The outer binding resets one transaction-local flag per comparison, even
 * for a literal wait. Referencing that binding inside mark and failed keeps
 * nested expressions correlated to this row. The inner binding finishes
 * the expression before reading the flag, including a wait inside concat.
 * Return the raw text and a separate failure reason so no value can be
 * mistaken for a refusal. A partial page needs its comparison immediately.
 */
function filteredComparison(
	key: Extract<SortKey, { kind: "expression" }>,
	ctx: ExpressionCompileContext,
	whole: RawBuilder<unknown>,
) {
	const flag = "nova.sort_wait";
	const row = sql.ref(`${ctx.anchorAlias}.case_id`);
	return bindOnce(
		"wait_start",
		sql`set_config(${flag}, '0' || left(${row}, 0), true)`,
		(start) => {
			const status = sql<string>`current_setting(${flag}, true)`;
			const failed = sql<boolean>`${status} <> ${start}`;
			const mark = (reason: string) => sql<string>`set_config(${flag},
				case when ${failed} then ${status} else ${reason}::text end, true)`;
			const value = compileOrderCalculation(key.expression, {
				...ctx,
				deferredWait: {
					mark: mark(SLEEP_NEGATIVE),
					markLimit: mark(LIST_REPLAY_LIMIT),
					failed,
				},
			});
			return bindOnce(
				"wait_value",
				value,
				(result) => sql`case when ${failed} then
					case when ${whole} then array[null::text, ${status}]
					else array[(${status} || left(${row}, 0))::int::text] end
					else array[coalesce(${result}, '')] end`,
			);
		},
	);
}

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
 * Every term but the blanks term takes the key's direction. The value is
 * the hidden column `alias` of the filtered read (`sortedBy`), so each row
 * that needs it computes it once for all of the terms, which read it from
 * a query around that read (`termsOver`).
 */
function compileSortKey(
	key: SortKey,
	exprCtx: ExpressionCompileContext,
	caseType: string,
	alias: string,
	whole?: RawBuilder<unknown>,
	result?: { value: AliasableExpression<unknown>; failureAlias?: string },
): {
	/** The value, as a column of the filtered read. */
	readonly column: AliasedRawBuilder<unknown, string>;
	/** The terms, reading the column from the rows aliased `rows`. */
	readonly termsOver: (rows: string) => SortTerm[];
} {
	let context: ExpressionCompileContext = key.showOwner
		? { ...exprCtx, showColumnOwnerName: true }
		: exprCtx;
	const calculation = key.kind === "expression" && key.orderCalculation;
	if (calculation && calculation.load !== undefined) {
		// Each printed call gets its own draw, in a namespace independent of
		// the rule's current priority and the worker's Sort by choices.
		let call = 0;
		const rule = `${calculation.load}:${calculation.uuid}`;
		context = { ...context, nextSortDraw: () => `${rule}:${call++}:` };
	}
	if (key.kind === "expression" && key.resultSearchAnswers)
		context = {
			...context,
			bindings: { ...context.bindings, searchInputs: key.resultSearchAnswers },
			deviceCaseCalculation: true,
		};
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
				: key.kind === "expression" && whole
					? filteredComparison(key, context, whole)
					: calculation
						? compileOrderCalculation(key.expression, context)
						: (result?.value ??
							compileRecordColumnValue(key.expression, context, "text"));
	const computed =
		key.kind === "distance"
			? compileCaseDistance(rawValue, exprCtx.bindings.viewerLocation, key.mode)
			: rawValue;
	const column = sql<unknown>`(${computed})`.as(alias);
	const comparator =
		key.kind === "expression" || key.kind === "distance"
			? key.comparator
			: "text";
	const termsOver = (rows: string): SortTerm[] => {
		// AsyncEntity.evaluateSortData calls StringUtils.normalize before
		// EntitySorter tests for blanks and applies the type. Strip only the
		// Combining Diacritical Marks block after NFD. The text comparator
		// already lowercases. Read the selected value so draws stay shared
		// with the quick filter and its projection retains the original text.
		const projected = sql.ref(`${rows}.${alias}`);
		const raw = whole ? sql`(${projected})[1]` : projected;
		const normalized = key.normalizeSort
			? sql<string>`regexp_replace(normalize((${raw})::text, NFD) collate "C", '[\u0300-\u036f]+', '', 'g')`
			: raw;
		// AsyncEntity stores a caught error directly. A successful value
		// may have exactly the same text, so keep the failure separate.
		const value = result?.failureAlias
			? sql`case when ${sql.ref(`${rows}.${result.failureAlias}`)}
				then ${raw} else ${normalized} end`
			: normalized;
		const blanks = {
			expression: sql<unknown>`(nullif((${value})::text, '') is null)`,
			direction: key.blanks === "first" ? ("desc" as const) : ("asc" as const),
		};
		if (comparator === "text")
			return [
				blanks,
				{
					expression: sql<unknown>`lower(coalesce((${value})::text, '') collate "pg_c_utf8") collate "C"`,
					direction: key.direction,
				},
			];
		return [
			blanks,
			...coreSortNumber(
				value,
				comparator,
				exprCtx.bindings.viewerTimeZone,
				exprCtx.bindings.dayNumberEpoch,
			).map((expression) => ({ expression, direction: key.direction })),
		];
	};
	return { column, termsOver };
}

/** One `ORDER BY` term over the sorted rows, with its direction. */
export interface SortTerm {
	readonly expression: RawBuilder<unknown>;
	readonly direction: "asc" | "desc";
}

export const FILTER_WHOLE_LIST = "__nova_filter_whole_list";

/**
 * A list's order, in two halves. `columns` are hidden columns the caller
 * selects on its fully filtered read: each sort key's value, with `leading`
 * values ahead of the sort (a datum's own order) and `trailing` ones after it
 * (the tie-breaks that make the order total), each ascending. Postgres
 * computes a select-list column only for a row every join and filter kept,
 * so a value that reads the row (or a stable function such as `today()`)
 * is never computed for a held case, a case the restore leaves out, or a
 * list that holds no case. A value Postgres folds while it plans the
 * statement (one built only from literals and bound inputs under immutable
 * operators) is computed then, whatever rows the list holds, so such a
 * value that fails fails every read of the list, empty or not. The caller
 * selects from that read through `inputs` under `SORTED_ROWS` with
 * `OFFSET 0` on it, which keeps Postgres from merging the
 * two levels, and orders by `terms`, which read the columns there; each
 * value is computed once for all of its key's terms. `termsOver` gives the
 * same terms over the columns as a query around the sorted rows reads them,
 * which a page orders by again once its display columns are computed
 * (`sortedPage`). `aliases` names the columns, for the caller to strip from
 * each row. `inputs` adds the comparisons Web Apps defers until a tie.
 */
export function sortedBy(
	sort: readonly SortKey[],
	exprCtx: ExpressionCompileContext,
	caseType: string,
	order: {
		readonly leading?: readonly AliasableExpression<unknown>[];
		readonly trailing?: readonly AliasableExpression<unknown>[];
		/** A window over the complete read, before sorting or paging. */
		readonly filterWholeList?: RawBuilder<boolean>;
		readonly projected?: SearchSortValues;
		readonly resultSorts?: ReadonlyMap<string, AliasableExpression<unknown>>;
	} = {},
): {
	readonly columns: AliasedRawBuilder<unknown, string>[];
	readonly needsCaseForComparison: boolean;
	readonly inputs: (filtered: {
		toOperationNode(): SelectQueryNode;
	}) => AliasedRawBuilder<Record<string, unknown>, typeof SORTED_ROWS>;
	readonly terms: SortTerm[];
	readonly termsOver: (rows: string) => SortTerm[];
	readonly aliases: string[];
	readonly projectedAliases: SortProjection[];
} {
	const columns: AliasedRawBuilder<unknown, string>[] = [];
	const comparisons: RawBuilder<unknown>[] = [];
	const keys: ((rows: string) => SortTerm[])[] = [];
	const aliases: string[] = [];
	const projectedAliases: SortProjection[] = [];
	const projected = new Set<string>();
	// A deferred key partitions by the comparisons before it. A case ID
	// identifies exactly one such partition. Carry it forward so the next
	// window adds only the intervening terms, including this key's value.
	let previous: { peer: string; start: number } | undefined;
	const lastDeferred = sort.findLastIndex(
		(key) => key.kind === "expression" && key.orderCalculation?.deferredWait,
	);
	const ascending = (
		values: readonly AliasableExpression<unknown>[] | undefined,
		position: string,
	) =>
		values?.forEach((value, index) => {
			const alias = `${ORDER_VALUE_ALIAS}_${position}_${index}`;
			columns.push(sql<unknown>`(${value})`.as(alias));
			aliases.push(alias);
			keys.push((rows) => [
				{ expression: sql.ref(`${rows}.${alias}`), direction: "asc" },
			]);
		});
	ascending(order.leading, "leading");
	sort.forEach((key, index) => {
		const alias = `${SORT_VALUE_ALIAS}_${index}`;
		const deferred =
			key.kind === "expression" && key.orderCalculation?.deferredWait;
		const whole =
			deferred && order.filterWholeList
				? sql.ref(`${exprCtx.anchorAlias}.${FILTER_WHOLE_LIST}`)
				: undefined;
		const peerAlias = `${alias}_peer`;
		const resultField = key.kind === "expression" && key.resultColumnUuid;
		const calculation = key.kind === "expression" && key.orderCalculation;
		const uuid = calculation ? calculation.uuid : resultField;
		// Android can pick the same key as an earlier tie-break. Once
		// that key ties it cannot break a later tie with itself.
		if (uuid && projected.has(uuid)) return;
		let resultValue: AliasableExpression<unknown> | undefined;
		let failureAlias: string | undefined;
		if (resultField) {
			if (order.projected) {
				const column = order.projected.get(resultField);
				if (!column)
					throw new Error("A Search sort field has no projected values.");
				resultValue = projectedText(column);
				if (key.normalizeSort && column.failedIds?.length) {
					failureAlias = `${alias}_failed`;
					const failed = Object.fromEntries(
						column.failedIds.map((id) => [id, true]),
					);
					columns.push(
						sql`jsonb_exists(${JSON.stringify(failed)}::jsonb, c.case_id)`.as(
							failureAlias,
						),
					);
					aliases.push(failureAlias);
				}
			} else resultValue = order.resultSorts?.get(resultField);
		}
		if (uuid && (resultValue || calculation)) {
			projected.add(uuid);
			projectedAliases.push({ uuid, alias, ...(whole && { peerAlias }) });
		}
		const compiled = compileSortKey(
			key,
			exprCtx,
			caseType,
			alias,
			whole,
			resultValue ? { value: resultValue, failureAlias } : undefined,
		);
		if (deferred) {
			// EntitySorter.compare stops at the first difference. On Web Apps
			// AsyncNodeEntityFactory has no cache to prime, so even the first
			// calculation is unused for a singleton. Count peers of this row
			// under the preceding comparisons, including blanks and folded text.
			// Partition on the tuple so the window's order cannot feed a
			// partial sort that stops at the end of the requested page.
			const prefix = keys
				.slice(previous?.start ?? 0)
				.flatMap((terms) =>
					terms(exprCtx.anchorAlias).map(({ expression }) => expression),
				);
			if (previous)
				prefix.unshift(sql.ref(`${exprCtx.anchorAlias}.${previous.peer}`));
			const peers = prefix.length
				? sql`partition by row(${sql.join(prefix)})`
				: sql``;
			const tied = sql`count(*) over (${peers}) > 1`;
			const value = compiled.column.rawBuilder;
			// A complete page needs even a singleton's value for the filter.
			// On a partial page, NULL is a skipped comparison, not a failure.
			const read = whole
				? sql`case when ${whole} or ${tied} then ${value} end`
				: sql`case when ${tied} then coalesce(${value}, '') end`;
			if (whole || index < lastDeferred) {
				const row = sql.ref(`${exprCtx.anchorAlias}.case_id`);
				comparisons.push(sql`${read} as ${sql.id(alias)},
					min(${row}) over (${peers}) as ${sql.id(peerAlias)}`);
				previous = { peer: peerAlias, start: keys.length };
				aliases.push(peerAlias);
			} else comparisons.push(sql`${read} as ${sql.id(alias)}`);
		} else columns.push(compiled.column);
		aliases.push(alias);
		keys.push(compiled.termsOver);
	});
	ascending(order.trailing, "trailing");
	if (comparisons.length && order.filterWholeList)
		aliases.push(FILTER_WHOLE_LIST);
	const termsOver = (rows: string) => keys.flatMap((terms) => terms(rows));
	return {
		columns,
		needsCaseForComparison: comparisons.length > 0,
		inputs(filtered) {
			// Each dependent comparison reads the previous key's projected
			// value, never another evaluation of its expression or draws.
			let rows = withoutCtes(filtered);
			if (comparisons.length && order.filterWholeList)
				rows = sql<
					Record<string, unknown>
				>`(select *, ${order.filterWholeList.as(FILTER_WHOLE_LIST)}
					from ${rows.as(exprCtx.anchorAlias)} offset 0)`;
			for (const comparison of comparisons)
				rows = sql<Record<string, unknown>>`(select *, ${comparison}
					from ${rows.as(exprCtx.anchorAlias)} offset 0)`;
			return rows.as(SORTED_ROWS);
		},
		terms: termsOver(SORTED_ROWS),
		termsOver,
		aliases,
		projectedAliases,
	};
}

export interface SortProjection {
	readonly uuid: string;
	readonly alias: string;
	readonly peerAlias?: string;
}

/** The filtered read, as the query that orders it selects from it. */
export const SORTED_ROWS = "__nova_sorted_rows";

/** A read whose columns its caller names: a page's, and the rows around it. */
type ReadRows = SelectQueryBuilder<
	Database,
	keyof Database,
	Record<string, unknown>
>;

/**
 * `query` as a subquery of a statement that declares the same CTEs (the
 * restore, the searching worker's hold) itself: the read without its own
 * `WITH`, reading the statement's CTEs by name. Declared again inside, the
 * restore's closure would be computed twice.
 */
export function withoutCtes(query: {
	toOperationNode(): SelectQueryNode;
}): RawBuilder<Record<string, unknown>> {
	const node: SelectQueryNode = { ...query.toOperationNode(), with: undefined };
	return sql<Record<string, unknown>>`${{ toOperationNode: () => node }}`;
}

/**
 * A sorted page whose display columns are computed for its rows alone.
 * `filtered` is the list's fully filtered read with every column of its row
 * but no display column, `sorted`'s columns selected and `OFFSET 0` on it;
 * the page orders it by `sorted.terms` and windows it, and the rows around
 * the page (`displayedRows`) compute `display` and order by the same terms
 * again. A display column that costs a subquery then runs once per row the
 * page holds, and one that fails for a row outside the page cannot fail it.
 * `statement` declares any CTE the read uses; `rows` is the alias the
 * display columns read the row under.
 */
export function sortedPage(args: {
	readonly statement: Kysely<Database>;
	readonly filtered: { toOperationNode(): SelectQueryNode };
	readonly sorted: Pick<
		ReturnType<typeof sortedBy>,
		"inputs" | "terms" | "termsOver"
	>;
	readonly rows: string;
	readonly display: readonly AliasedExpression<unknown, string>[];
	readonly limit?: number;
	readonly offset?: number;
}): ReadRows {
	let page = args.statement
		.selectFrom(args.sorted.inputs(args.filtered))
		.selectAll() as unknown as ReadRows;
	for (const part of args.sorted.terms)
		page = page.orderBy(part.expression, part.direction);
	if (args.limit !== undefined) page = page.limit(args.limit);
	if (args.offset) page = page.offset(args.offset);
	return displayedRows(
		args.statement,
		page,
		args.rows,
		args.display,
		args.sorted.termsOver(args.rows),
	);
}

/**
 * The rows of `page`, a read already ordered and windowed that selects no
 * display column, under the alias `rows`, with `display` computed for them
 * alone and `order` (over `rows`) restoring the page's order. A page with a
 * limit is never merged into the query around it, so no display column runs
 * for a row the page left out.
 */
export function displayedRows(
	statement: Kysely<Database>,
	page: { toOperationNode(): SelectQueryNode },
	rows: string,
	display: readonly AliasedExpression<unknown, string>[],
	order: readonly SortTerm[],
): ReadRows {
	let shown = statement
		.selectFrom(withoutCtes(page).as(rows))
		.selectAll() as unknown as ReadRows;
	if (display.length > 0)
		shown = shown.select([...display]) as unknown as ReadRows;
	for (const part of order)
		shown = shown.orderBy(part.expression, part.direction);
	return shown;
}

/** A sort key's value column: private to the read, like the window columns. */
const SORT_VALUE_ALIAS = "__nova_sort_value";
/** An order value ahead of the sort or after it. */
const ORDER_VALUE_ALIAS = "__nova_order_value";
