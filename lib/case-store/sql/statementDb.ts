// lib/case-store/sql/statementDb.ts
//
// One statement, one `WITH`.
//
// A Kysely query creator that carries a `WITH` clause (the submitted-device
// overlay, the restore closure, a Search's sealed results) puts that clause on
// EVERY query built from it. Built as a subquery, such a query prints its own
// `WITH` again: the overlay's patch is bound again with all its JSON, the
// restore closure is computed again, and under a set operation
// (`a UNION ALL WITH ... SELECT ...`) the statement is not even legal SQL.
//
// So a read has two handles. The STATEMENT handle carries the `WITH` and starts
// only the outermost statement. The SUBQUERY handle (`SubqueryDb`) carries no
// `WITH`; every subquery the compilers build starts from it and reads the
// statement's CTEs by name. A compile context's `db` is a `SubqueryDb`, and
// `subqueriesOf` is the one way to get one, so a statement handle cannot be
// handed to a compiler by mistake: the types refuse it, and at run time an
// unregistered handle that carries a `WITH` is refused too.

import { type Kysely, type KyselyPlugin, sql } from "kysely";
import { compilerBugMessage } from "@/lib/domain/expression/errors";
import type { DeviceCaseKeys } from "../postgres/deviceCaseRead";
import type { Database } from "./database";

declare const carriesNoWith: unique symbol;

/** A handle subqueries are built from: it carries no `WITH`, and it reads the
 * same relations (and, over the device overlay, the same keyed reads) as the
 * statement it belongs to. */
export type SubqueryDb = Kysely<Database> & { readonly [carriesNoWith]: true };

interface StatementReads {
	/** The `WITH`-less handle of the statement's subqueries. */
	readonly subqueries: SubqueryDb;
	/** The keyed reads of the submitted-device overlay, if the statement
	 * declares it. */
	readonly overlay?: DeviceCaseKeys;
}

/** Every registered handle, statement or subquery, to what it reads. */
const registered = new WeakMap<Kysely<Database>, StatementReads>();

/** A plugin that changes nothing, so `withPlugin` makes a distinct handle on
 * the same executor (the same connection inside a transaction). */
const SAME_QUERIES: KyselyPlugin = {
	transformQuery: ({ node }) => node,
	transformResult: async ({ result }) => result,
};

function carriesWith(db: Kysely<Database>): boolean {
	return (
		db.selectNoFrom(sql<number>`1`.as("probe")).toOperationNode().with !==
		undefined
	);
}

/**
 * The handle the subqueries of a statement started from `db` are built from.
 * A plain database or transaction is its own; a registered statement handle
 * has its `WITH`-less twin.
 */
export function subqueriesOf(db: Kysely<Database>): SubqueryDb {
	const reads = registered.get(db);
	if (reads !== undefined) return reads.subqueries;
	if (carriesWith(db))
		throw new Error(
			compilerBugMessage({
				where: "case-store.subqueriesOf",
				invariant:
					"a compile context was given a handle that carries a WITH clause no statement registered",
				detail:
					"Every subquery built from that handle would declare the WITH again. Make the handle with `withStatementCtes` (or `withDeviceOverlay`), so its subqueries are built from the twin that carries no WITH.",
			}),
		);
	return db as SubqueryDb;
}

/** The keyed reads of the device overlay a statement or subquery handle reads
 * over, if it reads over one. */
export function overlayKeysOf(
	db: Kysely<Database>,
): DeviceCaseKeys | undefined {
	return registered.get(db)?.overlay;
}

/**
 * `statement`, a handle that declares the submitted-device overlay over `db`,
 * a plain handle, as a statement handle. Its subqueries are built from a twin
 * of `db` that carries no `WITH` and reads the overlay by `keys`.
 */
export function withDeviceOverlay(
	db: Kysely<Database>,
	keys: DeviceCaseKeys,
	statement: unknown,
): Kysely<Database> {
	if (overlayKeysOf(db) !== undefined || carriesWith(db))
		throw new Error(
			compilerBugMessage({
				where: "case-store.withDeviceOverlay",
				invariant:
					"the device overlay was declared over a handle that already carries a WITH",
				detail:
					"The overlay shadows the case tables for a whole statement, so it is the first CTE a read declares. Declare it over the plain database or transaction.",
			}),
		);
	const subqueries = db.withPlugin(SAME_QUERIES) as SubqueryDb;
	const reads: StatementReads = { subqueries, overlay: keys };
	registered.set(subqueries, reads);
	registered.set(statement as Kysely<Database>, reads);
	return statement as Kysely<Database>;
}

/**
 * `statement`, a handle that declares more CTEs over `db`, as a statement
 * handle. Its subqueries are built from `db`'s own subquery handle, so they
 * keep reading the overlay `db` reads over by its keys.
 */
export function withStatementCtes(
	db: Kysely<Database>,
	statement: unknown,
): Kysely<Database> {
	if (statement === db) return db;
	const reads = registered.get(db) ?? { subqueries: subqueriesOf(db) };
	registered.set(statement as Kysely<Database>, {
		subqueries: reads.subqueries,
	});
	return statement as Kysely<Database>;
}
