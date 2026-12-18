// lib/case-store/sql/compileLookup.ts
//
// Compile the lookup-table carriers to Kysely expressions.
//
// A `table-lookup` expression becomes a correlated first-match scalar
// subquery over the Project's `lookup_rows`: the first row in authored
// `(order_key, id)` order matching `where`, reading the result column's
// cell typed by its declared data type. No match is SQL `NULL` — the
// wire's empty node-set — never manufactured empty text; a matched
// row's absent cell also reads `NULL`, which `is-blank` covers exactly
// as it covers an absent case property. A `table-column` term reads
// one UUID-keyed cell off the enclosing lookup's row alias and is
// legal nowhere else (the validator's row-scope contract; the compiler
// defends with invariants, never guesses).
//
// Tenancy: every subquery filters `project_id` to the bound Project —
// the JOIN-side half of the tenant contract, same as relation walks.
// The outer case row's alias stays visible inside the subquery, so
// case-property terms in a lookup `where` keep reading the anchor row
// (the wire's captured case anchor), while same-table column terms
// read the fixture row.

import type {
	AliasableExpression,
	AliasedExpression,
	Expression,
	RawBuilder,
} from "kysely";
import { expressionBuilder, sql } from "kysely";
import type { StoredLookupColumnDataType } from "@/lib/db/pg";
import {
	missingPredicateThunkMessage,
	typeCheckerBypassMessage,
} from "@/lib/domain/expression/errors";
import type {
	Expression as DomainExpression,
	TableColumnTerm,
} from "@/lib/domain/expression/types";
import type {
	LookupColumnId,
	LookupMemberId,
	LookupTableId,
} from "@/lib/domain/lookupIds";
import {
	type LookupPropertyRef,
	type LookupRead,
	lookupReadType,
	lookupReadTypes,
	readColumnId,
} from "@/lib/domain/lookupRead";
import { lookupPhysicalDeclarations } from "@/lib/lookup/source";
import type {
	LookupFixtureDataSnapshot,
	LookupFixtureRow,
} from "@/lib/lookup/types";
import type { ExpressionCompileContext } from "./compileExpression";
import type { TermCompileContext } from "./compileTerm";
import type { Database } from "./database";
import { POSTGRES_CAST_FOR_DATA_TYPE } from "./dataTypeTokens";

/**
 * Rows-free lookup definitions for carrier compilation: table id →
 * (column id → declared data type). The caller projects this from the
 * same Project-scoped definitions snapshot validation used — the
 * compiler never reads `lookup_columns` at query time, so the cast a
 * comparison uses is exactly the one the type checker resolved.
 */
export type LookupTableSchemas = ReadonlyMap<
	string,
	ReadonlyMap<string, StoredLookupColumnDataType>
> & {
	readonly declarationCounts?: ReadonlyMap<
		LookupTableId,
		ReadonlyMap<LookupColumnId, number>
	>;
	readonly declarationProperties?: ReadonlyMap<
		LookupTableId,
		ReadonlyMap<LookupColumnId, ReadonlyMap<string, LookupMemberId>>
	>;
	readonly projection?: {
		readonly projectId: string;
		readonly rows: ReadonlyMap<string, readonly LookupFixtureRow[]>;
	};
};

/** The store receives a Project-bound server-produced snapshot. Binding the
 * actual row bodies also serves checked HQ restores with no database row ID. */
export function workerLookupSchemas(
	projectId: string,
	snapshot: Pick<LookupFixtureDataSnapshot, "definitions" | "rowsByTable">,
): LookupTableSchemas {
	const declarationCounts = new Map<
		LookupTableId,
		Map<LookupColumnId, number>
	>();
	const declarationProperties = new Map<
		LookupTableId,
		Map<LookupColumnId, Map<string, LookupMemberId>>
	>();
	for (const table of snapshot.definitions) {
		const properties = new Map(
			table.columns.flatMap((column) =>
				column.properties?.length
					? [
							[
								column.id,
								new Map(
									column.properties.map((property) => [
										property.wireName,
										property.id,
									]),
								),
							] as const,
						]
					: [],
			),
		);
		if (properties.size) declarationProperties.set(table.id, properties);
		const layout = lookupPhysicalDeclarations(table).fields;
		if (!layout) continue;
		const ids = new Map(
			table.columns.map((column) => [column.wireName, column.id]),
		);
		const counts = new Map<LookupColumnId, number>();
		for (const { name } of layout) {
			const id = ids.get(name);
			if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
		}
		declarationCounts.set(table.id, counts);
	}
	return Object.assign(
		new Map(
			snapshot.definitions.map((table) => [table.id, lookupReadTypes(table)]),
		),
		{
			declarationCounts,
			declarationProperties,
			projection: { projectId, rows: snapshot.rowsByTable },
		},
	);
}

function workerLookupRows(
	rows: readonly LookupFixtureRow[],
	heldDraws: boolean,
): RawBuilder<unknown> {
	// WITH ORDINALITY preserves restore order, including equal rows and
	// remote rows without a Nova identity. Values remain a bound parameter.
	// A held draw follows the row across a refresh, even if another ID
	// moved. A repeated ID also needs its occurrence among equal IDs.
	const seen = heldDraws ? new Map<string, number>() : undefined;
	const encoded = JSON.stringify(
		rows.map((row) => {
			let occurrence: number | undefined;
			if (seen && row.id) {
				occurrence = seen.get(row.id) ?? 0;
				seen.set(row.id, occurrence + 1);
			}
			return {
				id: row.id,
				occurrence,
				values: row.values,
				content: { attributes: row.attributes, occurrences: row.occurrences },
			};
		}),
	);
	const drawOrdinal = heldDraws
		? sql`, coalesce(item->>'occurrence', position::text) AS draw_ordinal`
		: sql``;
	return sql`SELECT item->>'id' AS id,item->'values' AS values,item->'content' AS content,position AS order_key${drawOrdinal}
		FROM jsonb_array_elements(${encoded}::jsonb) WITH ORDINALITY AS source(item,position)`;
}

export type WorkerLookupRowsSource = (
	tableId: string,
	rows: readonly LookupFixtureRow[],
	heldDraws: boolean,
) => RawBuilder<unknown>;

/** Share each referenced table's captured rows across one SQL statement. */
export function collectWorkerLookupCtes() {
	const tables = new Map<
		string,
		{ name: string; rows: readonly LookupFixtureRow[]; heldDraws: boolean }
	>();
	const source: WorkerLookupRowsSource = (tableId, rows, heldDraws) => {
		let table = tables.get(tableId);
		if (!table) {
			table = { name: `worker_lookup_${tables.size}`, rows, heldDraws };
			tables.set(tableId, table);
		} else table.heldDraws ||= heldDraws;
		return sql.id(table.name);
	};
	return {
		source,
		appendCtes: () =>
			sql.join(
				[...tables.values()].map(
					({ name, rows, heldDraws }) =>
						sql`, ${sql.id(name)} AS MATERIALIZED (${workerLookupRows(rows, heldDraws)})`,
				),
				sql``,
			),
	};
}

/** The enclosing `table-lookup`'s row scope during `where` compilation. */
export interface LookupRowScope {
	readonly tableId: string;
	readonly rowAlias: string;
}

/** Module-scoped expression builder (same idiom as the sibling compilers). */
const eb = expressionBuilder<Database, keyof Database>();

/** Each fixture predicate runs in the row's context, still anchored to
 * the outer case. A stored row has a unique ID. Restored rows may
 * share an ID or have none, so they also carry a draw ordinal. */
function lookupRowContext(
	ctx: ExpressionCompileContext,
	tableId: string,
	rowAlias: string,
) {
	return {
		...ctx,
		relationPathDepth: (ctx.relationPathDepth ?? 0) + 1,
		lookupRowScope: { tableId, rowAlias },
		drawRowKeys: [
			...(ctx.drawRowKeys ?? []),
			`${rowAlias}.id`,
			...(ctx.lookupTableSchemas?.projection
				? [
						ctx.nextSortDraw
							? `${rowAlias}.draw_ordinal`
							: `${rowAlias}.order_key`,
					]
				: []),
		],
	};
}

/** Compile a `table-lookup` expression to its first-match scalar subquery. */
export function compileTableLookup(
	expr: Extract<DomainExpression, { kind: "table-lookup" }>,
	ctx: ExpressionCompileContext,
	read: "typed" | "text" = "typed",
): AliasableExpression<unknown> {
	const compilePredicate = ctx.compilePredicate;
	if (compilePredicate === undefined) {
		throw new Error(
			missingPredicateThunkMessage({
				where: "compileLookup",
				arm: "table-lookup",
				slot: "`table-lookup` carries a `DomainExpression` row filter (`where`)",
			}),
		);
	}
	const resultType = requireLookupColumnType(
		ctx,
		expr.tableId,
		expr.resultColumnId,
		"compileTableLookup",
	);

	// Depth-suffixed alias, mirroring the relation-walk leaf rule:
	// nested table lookups are validator-rejected, but a lookup inside
	// a relation walk's inner predicate compiles at an incremented
	// depth, so its alias can never shadow an outer lookup's row.
	const rowAlias = `lkr_${ctx.relationPathDepth ?? 0}`;
	const whereExpr = compilePredicate(
		expr.where,
		lookupRowContext(ctx, expr.tableId, rowAlias),
	);

	return projectLookupRows(ctx, expr.tableId, rowAlias)
		.where(whereExpr)
		.orderBy(`${rowAlias}.order_key`, "asc")
		.orderBy(`${rowAlias}.id`, "asc")
		.limit(1)
		.select(
			lookupCellRead(
				rowAlias,
				expr.resultColumnId,
				read === "text" ? "text" : resultType,
				lookupFieldLayout(ctx, expr.tableId, expr.resultColumnId),
			).as("v"),
		) as unknown as AliasableExpression<unknown>;
}

/** Count the exact fixture rows the worker has, including repeated row codes. */
export function compileLookupRowCount(
	expr: Extract<DomainExpression, { kind: "table-rows" }>,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	return compileLookupCollection(expr, ctx).query.select(
		eb.fn.countAll<number>().as("n"),
	) as unknown as AliasableExpression<unknown>;
}

/** A table collection keeps the selected case as the outer anchor and
 * binds its fixture row independently for filters, cells and ordering. */
export function compileLookupCollection(
	expr: Extract<DomainExpression, { kind: "table-rows" }>,
	ctx: ExpressionCompileContext,
) {
	const rowAlias = `lkr_${ctx.relationPathDepth ?? 0}`;
	let query = projectLookupRows(ctx, expr.tableId, rowAlias);
	const rowContext = lookupRowContext(ctx, expr.tableId, rowAlias);
	const compilePredicate = ctx.compilePredicate;
	if (expr.where.length > 0 && compilePredicate === undefined)
		throw new Error(
			missingPredicateThunkMessage({
				where: "compileLookup",
				arm: "table-rows",
				slot: "A fixture row collection can filter the worker’s rows.",
			}),
		);
	if (compilePredicate !== undefined && expr.where.length)
		query = query.where(
			compilePredicate(collectionCondition(expr.where), rowContext),
		);
	return { query, rowAlias, rowContext };
}

/** Keep consecutive Boolean brackets in one predicate. Separate SQL
 * WHERE clauses can be reordered, losing a reached wait or evaluating
 * one on a row already excluded. Preserve every test for the predicate
 * compiler, including a constant false after an earlier wait. */
export function collectionCondition(
	filters: readonly DomainExpression[],
): DomainExpression {
	const [first, ...rest] = filters;
	return rest.length ? { kind: "and", clauses: [first, ...rest] } : first;
}

function projectLookupRows(
	ctx: ExpressionCompileContext,
	tableId: LookupTableId,
	rowAlias: string,
): DynamicLookupRowsQuery {
	const projection = ctx.lookupTableSchemas?.projection;
	let query: DynamicLookupRowsQuery;
	if (projection) {
		if (projection.projectId !== ctx.projectId)
			throw new Error("The worker’s lookup data belongs to another Project.");
		const rows = projection.rows.get(tableId);
		if (!rows)
			throw new Error("This worker’s current lookup rows are unavailable.");
		const heldDraws = ctx.nextSortDraw !== undefined;
		const source =
			ctx.workerLookupRowsSource?.(tableId, rows, heldDraws) ??
			sql`(${workerLookupRows(rows, heldDraws)})`;
		query = ctx.db.selectFrom(
			source.as(rowAlias),
		) as unknown as DynamicLookupRowsQuery;
	} else {
		// Legacy store callers get only fully inline global tables. Every normal
		// worker path supplies its authorized, hydrated projection above.
		const dyn = eb as DynamicExprBuilder;
		query = (
			ctx.db.selectFrom(
				`lookup_rows as ${rowAlias}` as never,
			) as unknown as DynamicLookupRowsQuery
		)
			.where(dyn(`${rowAlias}.project_id`, "=", ctx.projectId))
			.where(dyn(`${rowAlias}.table_id`, "=", tableId))
			.where(
				eb.exists(
					ctx.db
						.selectFrom("lookup_tables")
						.select("id")
						.where("project_id", "=", ctx.projectId)
						.where("id", "=", tableId)
						.where(
							sql<boolean>`worker_access='all' AND NOT EXISTS (SELECT 1 FROM lookup_rows external_row WHERE (external_row.project_id,external_row.table_id)=(lookup_tables.project_id,lookup_tables.id) AND external_row.external_bytes>0) AND (hq_server is null or hq_taken_over_at is not null or hq_canonical->'source' is null or (hq_canonical #>> '{source,distribution}' = 'global' and hq_canonical #>> '{source,inventory}' = 'complete' and hq_canonical #>> '{source,storage}' is null))`,
						),
				),
			);
	}
	return query;
}

/** Compile a `table-column` term inside the enclosing lookup's row scope. */
export function compileLookupColumnTerm(
	term: TableColumnTerm,
	ctx: TermCompileContext,
	read: "typed" | "text" = "typed",
): AliasableExpression<unknown> {
	const scope = ctx.lookupRowScope;
	if (scope === undefined) {
		throw new Error(
			typeCheckerBypassMessage({
				where: "compileLookup.compileLookupColumnTerm",
				summary:
					"a `table-column` term reached the SQL compiler outside any `table-lookup` row scope",
				expected:
					"the type checker admits `table-column` only inside the owning `table-lookup`'s `where`, where `compileTableLookup` sets the row scope",
				received: `a \`table-column\` term for table \`${term.tableId}\` with no enclosing row scope`,
				hint: "reject the AST at validation, a row-relative column read has no meaning without its fixture row.",
			}),
		);
	}
	if (term.tableId !== scope.tableId) {
		throw new Error(
			typeCheckerBypassMessage({
				where: "compileLookup.compileLookupColumnTerm",
				summary:
					"a `table-column` term names a different table than the enclosing `table-lookup`",
				expected: `same-table column terms only (enclosing table \`${scope.tableId}\`)`,
				received: `a column term for table \`${term.tableId}\``,
				hint: "the validator rejects other-table columns inside a lookup `where`; correct the AST.",
			}),
		);
	}
	const dataType = requireLookupColumnType(
		ctx,
		term.tableId,
		term.columnId,
		"compileLookupColumnTerm",
	);
	return lookupCellRead(
		scope.rowAlias,
		term.columnId,
		read === "text" ? "text" : dataType,
		lookupFieldLayout(ctx, term.tableId, term.columnId),
	);
}

function lookupFieldLayout(
	ctx: TermCompileContext,
	table: LookupTableId,
	read: LookupRead,
) {
	const column = readColumnId(read);
	return {
		copies: column
			? (ctx.lookupTableSchemas?.declarationCounts?.get(table)?.get(column) ??
				1)
			: 1,
		properties: column
			? ctx.lookupTableSchemas?.declarationProperties?.get(table)?.get(column)
			: undefined,
	};
}

/** Every code unit Java's `String.trim` strips from either end: U+0001
 * through U+0020 (Postgres text holds no U+0000). */
const JAVA_TRIM_CHARACTERS = Array.from({ length: 0x20 }, (_, index) =>
	String.fromCharCode(index + 1),
).join("");

/** `text` with Java's `String.trim` applied; `btrim` strips any of the given
 * characters from both ends, as `trim` strips every code unit at or below
 * U+0020. */
function javaTrim(text: RawBuilder<unknown>): RawBuilder<unknown> {
	return sql`btrim(${text}, ${JAVA_TRIM_CHARACTERS}::text)`;
}

/**
 * Typed cell read: `<rowAlias>.values ->> '<columnId>'` cast per the
 * column's declared type — the same cast table property reads use, so
 * a lookup cell and a case property of the same type compare under
 * identical SQL semantics. Column ids are validated UUIDs, so the
 * inline key cannot inject (same argument as JSONB property reads).
 */
function lookupCellRead(
	rowAlias: string,
	read: LookupRead,
	dataType: StoredLookupColumnDataType,
	{ copies, properties }: ReturnType<typeof lookupFieldLayout>,
): AliasableExpression<unknown> {
	const content = sql.ref(`${rowAlias}.content`);
	const values = sql.ref(`${rowAlias}.values`);
	if (typeof read !== "string" && "attributeId" in read)
		return sql`${content}->'attributes'->>${read.attributeId}::text`;
	const column = typeof read === "string" ? read : read.columnId;
	const stored = sql`${content}->'occurrences'->${column}::text`;
	const items =
		copies === 1
			? stored
			: sql`coalesce(${stored}, jsonb_build_array(jsonb_build_object('text', coalesce(${values}->>${column}::text, ''))))`;
	const physical =
		copies === 1
			? sql`jsonb_array_elements(${items}) WITH ORDINALITY AS occurrence(item,ord)`
			: sql`(SELECT item, (copy - 1) * jsonb_array_length(${items}) + ord AS ord
			FROM generate_series(1, ${copies}::integer) AS declaration(copy)
			CROSS JOIN jsonb_array_elements(${items}) WITH ORDINALITY AS occurrence(item,ord)) AS physical`;
	const property = typeof read === "string" ? undefined : read.propertyId;
	const filter = typeof read === "string" ? undefined : read.where;
	const position = typeof read === "string" ? undefined : read.occurrence;
	const before = typeof read !== "string" && read.positionBeforeFilter;
	const propertyText = (ref: LookupPropertyRef) => {
		const id = typeof ref === "string" ? ref : properties?.get(ref.sourceName);
		if (id) return sql`item->'properties'->>${id}::text`;
		return typeof ref === "object"
			? sql`item->'restoredAttributes'->>${ref.sourceName}::text`
			: sql`null`;
	};
	const selected = sql`SELECT item,ord FROM ${physical}
		${filter ? sql`WHERE ${before ? sql`ord = ${position} AND` : sql``} ${propertyText(filter.propertyId)}=${filter.equals}` : sql``}
		ORDER BY ord ${position === undefined || before ? sql`` : sql`OFFSET ${position - 1} LIMIT 1`}`;
	// A Core scalar conversion rejects a nodeset with more than one node. A
	// scalar subquery has that same property, including after a detail filter.
	// A device reads an element's text trimmed and its attributes as written
	// (commcare-core `TreeElementParser.parse`: `parser.getText().trim()`):
	// a cell's or an occurrence's text is trimmed as Java's `String.trim`
	// trims it, and a row attribute or an occurrence's property is not.
	const field = property
		? sql`(SELECT ${propertyText(property)} FROM (${selected}) AS matched WHERE ${propertyText(property)} IS NOT NULL)`
		: javaTrim(sql`(SELECT item->>'text' FROM (${selected}) AS matched)`);
	const sparse =
		property || filter || (position ?? 1) !== 1
			? sql`null`
			: javaTrim(sql`${values}->>${column}::text`);
	return eb.cast(
		sql`CASE WHEN ${items} IS NULL THEN ${sparse} ELSE ${field} END`,
		POSTGRES_CAST_FOR_DATA_TYPE[dataType],
	);
}

/** Resolve a column's declared type from the threaded definitions snapshot. */
function requireLookupColumnType(
	ctx: TermCompileContext,
	tableId: string,
	columnId: LookupRead,
	where: string,
): StoredLookupColumnDataType {
	const table = ctx.lookupTableSchemas?.get(tableId);
	const dataType = lookupReadType(table, columnId);
	if (dataType !== undefined) return dataType;
	throw new Error(
		typeCheckerBypassMessage({
			where: `compileLookup.${where}`,
			summary:
				ctx.lookupTableSchemas === undefined
					? "a lookup carrier reached a compile site with no `lookupTableSchemas` in context"
					: table === undefined
						? `lookup table \`${tableId}\` is not in the threaded definitions snapshot`
						: `column \`${columnId}\` is not declared on lookup table \`${tableId}\``,
			expected:
				"the caller threads the Project's rows-free lookup definitions (table id → column id → data type) through `ctx.lookupTableSchemas` for every slot the validator admits carriers into",
			received:
				ctx.lookupTableSchemas === undefined
					? "`ctx.lookupTableSchemas` is undefined"
					: `snapshot covers ${ctx.lookupTableSchemas.size} table(s)`,
			hint: "validation rejects unavailable lookup identities before SQL compilation, so a missing entry here means the compile site did not thread the same definitions snapshot validation used.",
		}),
	);
}

// Type-erased local views — same rationale as the sibling compilers:
// Kysely's typed builder can't enumerate runtime alias strings against
// `Database`'s static column set. Each surfaces only the methods this
// module uses.

/** Binary-op + JSON-read shape over runtime `${alias}.${column}` strings. */
type DynamicExprBuilder = {
	(left: string, op: string, right: unknown): Expression<unknown>;
	ref: (
		reference: string,
		op: "->>",
	) => { key: (key: string) => AliasableExpression<unknown> };
};

/** Queries over the same fixture row binding used for counts and details. */
export interface DynamicLookupRowsQuery {
	where: (predicate: Expression<unknown>) => DynamicLookupRowsQuery;
	orderBy: (
		ref: string | RawBuilder<unknown>,
		dir: "asc" | "desc",
	) => DynamicLookupRowsQuery;
	limit: (n: number) => DynamicLookupRowsQuery;
	offset: (n: number) => DynamicLookupRowsQuery;
	select: (
		selection: AliasedExpression<unknown, string>,
	) => DynamicLookupRowsQuery;
	as: <A extends string>(
		alias: A,
	) => AliasedExpression<Record<string, unknown>, A>;
}
