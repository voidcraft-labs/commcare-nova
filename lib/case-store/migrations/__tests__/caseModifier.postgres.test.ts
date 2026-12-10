/**
 * The case-modifier migration over the production chain before it, while the
 * previous revision serves: the live case table and every App Test copy gain
 * `modified_by`. The plausible failures: the live table held under ACCESS
 * EXCLUSIVE while the migration waits for a running App Test step on its copy,
 * so every case read and write of the serving revision queues behind it; a
 * lock wait with no bound; a copy that an App Test start made while the
 * migration waited for the live table left without the column; and a lock
 * timeout left set for the next migration of the batch.
 */

import { randomUUID } from "node:crypto";
import { type Kysely, sql } from "kysely";
import { Migrator } from "kysely/migration";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { appTestNamespace } from "../../appTestNamespace";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import { caseStoreMigrations } from "..";
import { up } from "../20261210005000_case_modifier";

const MIGRATION = "20261210005000_case_modifier";

const database = setupPerTestDatabase({
	databaseNamePrefix: "case_modifier_migration_",
	prepareTemplate: async (db) => {
		const result = await new Migrator({
			db,
			provider: {
				getMigrations: async () =>
					Object.fromEntries(
						Object.entries(caseStoreMigrations).filter(
							([name]) => name < MIGRATION,
						),
					),
			},
		}).migrateToLatest();
		if (result.error !== undefined) throw result.error;
	},
});

const LEDGER = sql.raw(
	"coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'))",
);

/** The SQLSTATE a statement fails with, or `undefined` when it succeeds. */
async function refusal(
	run: () => Promise<unknown>,
): Promise<{ code: string } | undefined> {
	try {
		await run();
		return undefined;
	} catch (error) {
		const { code } = error as { code?: unknown };
		if (typeof code !== "string") throw error;
		return { code };
	}
}

async function runUp(db: Kysely<unknown>) {
	await db.transaction().execute((tx) => up(tx));
}

async function ledgerName(db: Kysely<unknown>): Promise<string> {
	const name = (
		await sql<{ name: string }>`SELECT ${LEDGER}::text AS name`.execute(db)
	).rows[0]?.name;
	if (name === undefined) throw new Error("The live case table is missing.");
	return name;
}

/** The case tables holding `modified_by`: the live table as `ledger`, each copy by its namespace. */
async function modifierTables(db: Kysely<unknown>): Promise<string[]> {
	const rows = await sql<{ name: string }>`
		SELECT CASE WHEN c.oid = ${LEDGER} THEN 'ledger' ELSE n.nspname END AS name
		FROM pg_attribute a
		JOIN pg_class c ON c.oid = a.attrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relname = 'cases' AND a.attname = 'modified_by' AND NOT a.attisdropped
		ORDER BY 1`.execute(db);
	return rows.rows.map((row) => row.name);
}

async function createCopy(db: Kysely<unknown> | Client): Promise<string> {
	const testId = randomUUID();
	if (db instanceof Client)
		await db.query("SELECT public.nova_create_app_test_namespace($1::uuid)", [
			testId,
		]);
	else
		await sql`SELECT public.nova_create_app_test_namespace(${testId}::uuid)`.execute(
			db,
		);
	return appTestNamespace(testId);
}

async function backendPid(client: Client): Promise<number> {
	const pid = (
		await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
	).rows[0]?.pid;
	if (pid === undefined) throw new Error("The connection named no backend.");
	return pid;
}

/** Waits until the migration's backend waits for a lock on `relation`. */
async function untilWaitingFor(
	observer: Client,
	others: readonly number[],
	relation: string,
	settled: () => boolean,
) {
	for (let attempt = 0; ; attempt += 1) {
		const waiting = await observer.query<{ count: number }>(
			`SELECT count(*)::int AS count FROM pg_locks
				WHERE NOT granted AND relation = $1::regclass
					AND pid <> pg_backend_pid() AND NOT (pid = ANY($2::int[]))`,
			[relation, others],
		);
		if ((waiting.rows[0]?.count ?? 0) > 0) return;
		if (settled())
			throw new Error(
				`The migration finished before it ever waited for ${relation}.`,
			);
		if (attempt > 2_000)
			throw new Error(`The migration never reached its wait for ${relation}.`);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

describe("case-modifier migration while the previous revision serves", () => {
	it("adds the column to the live table and every App Test copy, and a later copy inherits it", async () => {
		const db = database.db;
		const first = await createCopy(db);
		const second = await createCopy(db);

		await runUp(db);

		expect(await modifierTables(db)).toEqual(["ledger", first, second].sort());
		const later = await createCopy(db);
		expect(await modifierTables(db)).toContain(later);
	});

	it("never holds the live table while it waits behind a running App Test step, gives up after five seconds and applies nothing", {
		timeout: 30_000,
	}, async () => {
		const db = database.db;
		const busy = await createCopy(db);
		const ledger = await ledgerName(db);
		const step = new Client({ connectionString: database.uri });
		const serving = new Client({ connectionString: database.uri });
		const observer = new Client({ connectionString: database.uri });
		await step.connect();
		await serving.connect();
		await observer.connect();
		let migration: Promise<{ code: string } | undefined> | undefined;
		let settled = false;
		try {
			/* An App Test step's transaction holds its copy's case table. */
			await step.query("BEGIN");
			await step.query(`LOCK TABLE ${busy}.cases IN ROW EXCLUSIVE MODE`);
			const stepPid = await backendPid(step);
			const servingPid = await backendPid(serving);

			const started = performance.now();
			migration = refusal(() => runUp(db)).finally(() => {
				settled = true;
			});
			await untilWaitingFor(
				observer,
				[stepPid, servingPid],
				`${busy}.cases`,
				() => settled,
			);

			/* The serving revision reads and writes the live case table while the
			 * migration waits: it holds no lock there. A request the migration held
			 * back fails here instead of hanging. */
			await serving.query("SET lock_timeout = '3s'");
			await serving.query("BEGIN");
			await serving.query(`SELECT count(*) FROM ${ledger}`);
			await serving.query(`LOCK TABLE ${ledger} IN ROW EXCLUSIVE MODE`);
			await serving.query("COMMIT");
			expect(settled).toBe(false);

			const refused = await migration;
			const waited = performance.now() - started;
			expect(refused?.code).toBe("55P03");
			expect(waited).toBeGreaterThanOrEqual(5_000);
			expect(waited).toBeLessThan(10_000);
			expect(await modifierTables(db)).toEqual([]);

			await step.query("COMMIT");
			const timeout = await db.transaction().execute(async (tx) => {
				await up(tx);
				const shown = await sql<{
					lock_timeout: string;
				}>`SHOW lock_timeout`.execute(tx);
				return shown.rows[0]?.lock_timeout;
			});
			expect(timeout).toBe("0");
			expect(await modifierTables(db)).toEqual(["ledger", busy].sort());
		} finally {
			/* A ROLLBACK outside a transaction only warns. */
			await step.query("ROLLBACK");
			await serving.query("ROLLBACK");
			await migration;
			await step.end();
			await serving.end();
			await observer.end();
		}
	});

	it("alters a copy an App Test start committed while the migration waited for the live table", {
		timeout: 30_000,
	}, async () => {
		const db = database.db;
		const earlier = await createCopy(db);
		const ledger = await ledgerName(db);
		const starter = new Client({ connectionString: database.uri });
		const observer = new Client({ connectionString: database.uri });
		await starter.connect();
		await observer.connect();
		let migration: Promise<{ code: string } | undefined> | undefined;
		let settled = false;
		try {
			/* The start copies the live table inside its own transaction, which
			 * keeps the live table shared until it commits. */
			await starter.query("BEGIN");
			const started = await createCopy(starter);
			const starterPid = await backendPid(starter);

			migration = refusal(() => runUp(db)).finally(() => {
				settled = true;
			});
			await untilWaitingFor(observer, [starterPid], ledger, () => settled);
			await starter.query("COMMIT");

			expect(await migration).toBeUndefined();
			expect(await modifierTables(db)).toEqual(
				["ledger", earlier, started].sort(),
			);
		} finally {
			await starter.query("ROLLBACK");
			await migration;
			await starter.end();
			await observer.end();
		}
	});
});
