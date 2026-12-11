// lib/case-store/sql/__tests__/setup.ts
//
// Per-test fixture for the case-store Postgres harness. Pairs
// with `globalSetup.ts` (which boots one container per `vitest
// run`); this file runs in each worker and gives every test a
// `Kysely<Database>` instance inside a BEGIN / ROLLBACK envelope.
// Every deferred constraint is switched to IMMEDIATE before the test body:
// rollback-only isolation must not let a foreign-key violation remain pending
// forever and make an invalid write look successful.
//
// Two fixtures share one connection so writes through `db` are
// immediately visible to raw queries through `pgClient` and vice
// versa. `pgClient` is the escape hatch for queries Kysely can't
// compile (extension installation, `information_schema` probes,
// `EXPLAIN ANALYZE`).
//
// ## Why one connection, not two
//
// We check out the client and pass Kysely a one-connection adapter.
// Kysely owns the transaction so the store can join it. Raw queries use
// that same checked-out client.

import {
	type Insertable,
	Kysely,
	PostgresDialect,
	type PostgresPool,
	type PostgresPoolClient,
} from "kysely";
import type { PoolClient } from "pg";
import { Pool } from "pg";
import { afterAll, test as baseTest, beforeAll } from "vitest";
import type { CasesTable, Database } from "../database";
import { type SubqueryDb, subqueriesOf } from "../statementDb";
import { postgresTestUrl } from "./perTestDatabase";

// Tests import everything from this module — fixture + `expect`
// + helpers — in one import line.
export { expect } from "vitest";
export type { Database } from "../database";

/** globalSetup blocks worker startup, so this is always defined by import time. */
const connectionString = postgresTestUrl();

/** `max: 5` leaves headroom for `test.concurrent` opt-ins. */
const pool = new Pool({ connectionString, max: 5 });

/**
 * Parent rows for every `(app_id, project_id)` pair the compiler harnesses
 * insert through `makeCaseRow`, committed once before a file's tests, so
 * direct case fixtures exercise the real composite tenant FK under immediate
 * checking. Never inside each test's transaction: every file in every worker
 * shares this database, and a test holding the uncommitted parent rows would
 * make each other worker's test wait on their keys for as long as it runs.
 */
const HARNESS_APP_PROJECTS = [
	["app-test", "project-test"],
	["app-expression-compiler", "owner-expression-compiler"],
	["app-lookup-compiler", "project-lookup-compiler"],
	["app-pred-compiler", "owner-pred-compiler"],
	["app-relation-read-normalization", "project-relation-read-normalization"],
	["app-location-parity", "project-location-parity"],
	["app-relation-path", "owner-relation-path"],
	["app-restore-scope", "project-restore-scope"],
	["app-restore-scope-other", "project-restore-scope-other"],
	["app-term-compiler", "owner-term-compiler"],
	["app-csql-composition", "project-csql-composition"],
] as const;

beforeAll(async () => {
	await pool.query(
		`
			INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
			SELECT app_id, project_id, project_id, app_id, lower(app_id)
			FROM unnest($1::text[], $2::text[]) AS fixture(app_id, project_id)
			ON CONFLICT (id) DO NOTHING
		`,
		[
			HARNESS_APP_PROJECTS.map(([appId]) => appId),
			HARNESS_APP_PROJECTS.map(([, projectId]) => projectId),
		],
	);
});

afterAll(async () => {
	// `pool.end()` is idempotent on closed pools, so re-firing
	// across multiple test files in the same worker is safe.
	await pool.end();
});

/**
 * Wrap a single `pg.PoolClient` as a one-connection
 * `PostgresPool` so every Kysely query routes through the same
 * connection inside the fixture’s transaction. `release()` is a no-op so
 * Kysely's per-query release doesn't return the connection to the
 * real pool before the fixture's ROLLBACK runs.
 */
function singleConnectionPool(client: PoolClient): PostgresPool {
	const wrappedClient: PostgresPoolClient = {
		// `Function.prototype.bind` erases pg's `query` overloads; the
		// cast restores the callable surface Kysely's
		// `PostgresPoolClient` type expects.
		query: client.query.bind(client) as PostgresPoolClient["query"],
		release: () => {
			// no-op — the test fixture's cleanup releases the
			// real connection back to the worker pool. Letting
			// Kysely release it per-query would unwind our BEGIN
			// scope on the first await.
		},
	};
	return {
		connect: async () => wrappedClient,
		end: async () => {
			// no-op — the worker pool's `afterAll` owns lifecycle.
		},
		// Kysely 0.29's PostgresDriver reads `pool.options` when it
		// constructs a connection (passed through as `poolOptions`).
		// Forward the real worker pool's options so the wrapper behaves
		// identically to the pool it stands in for.
		options: pool.options,
	};
}

export interface CaseStoreFixtures {
	/** A plain transaction, typed as the handle compile contexts take. */
	db: SubqueryDb;
	/** Raw `pg.PoolClient` underlying `db`'s transaction. */
	pgClient: PoolClient;
}

/**
 * Test entry point with the harness's per-test fixtures. Test
 * files import `test` from here instead of `vitest` directly.
 *
 * The try/finally around `use()` is load-bearing — a thrown
 * assertion skips any code after `use()`, but `finally` always
 * fires. Without it a failing test would leak writes into the
 * next test's view.
 */
export const test = baseTest.extend<
	CaseStoreFixtures & { transactionClient: CaseStoreFixtures }
>({
	// biome-ignore lint/correctness/noEmptyPattern: Vitest requires a destructuring pattern for fixtures.
	transactionClient: async ({}, use) => {
		const pgClient = await pool.connect();
		try {
			const driver = new Kysely<Database>({
				dialect: new PostgresDialect({
					pool: singleConnectionPool(pgClient),
				}),
			});
			try {
				const db = await driver.startTransaction().execute();
				try {
					await pgClient.query("SET CONSTRAINTS ALL IMMEDIATE");
					await use({ db: subqueriesOf(db), pgClient });
				} finally {
					await db.rollback().execute();
				}
			} finally {
				await driver.destroy();
			}
		} finally {
			pgClient.release();
		}
	},
	pgClient: async ({ transactionClient }, use) =>
		use(transactionClient.pgClient),
	db: async ({ transactionClient }, use) => use(transactionClient.db),
});

/**
 * Typed `cases` row literal with sensible defaults. Override keys
 * type-check against `Insertable<CasesTable>` so typos fail
 * compilation. Default is a fresh-open case; closed-case tests
 * set `closed_on` / `status` in overrides.
 */
export function makeCaseRow(
	overrides: Partial<Insertable<CasesTable>> = {},
): Insertable<CasesTable> {
	const now = new Date("2026-05-02T12:00:00Z");
	const baseRow = {
		case_id: crypto.randomUUID(),
		app_id: "app-test",
		case_type: "patient",
		project_id: "project-test",
		owner_id: "owner-test",
		status: "open",
		opened_on: now,
		modified_on: now,
		closed_on: null,
		// Non-empty default satisfies `case_name`'s `length > 0`
		// CHECK without every call site spelling it out.
		case_name: "test-case",
		parent_case_id: null,
		// `JSONColumnType`'s insert side is a JSON string — Kysely
		// hands it to pg, which casts to JSONB.
		properties: JSON.stringify({}),
	} satisfies Insertable<CasesTable>;
	return { ...baseRow, ...overrides };
}
