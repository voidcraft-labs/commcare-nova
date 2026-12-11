// Tests for `runCaseStoreMigrations` (Kysely `Migrator` over idempotent
// adoption baselines). Uses per-test databases (not the BEGIN/ROLLBACK fixture)
// because the migrator opens its own transactions and creates real tables that
// must persist across the calls under test.

import type { Kysely } from "kysely";
import { sql } from "kysely";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import {
	buildFixedCaseIndexes,
	FIXED_CASE_INDEXES,
} from "@/lib/case-store/fixedCaseIndexes";
import {
	runCaseStoreMigrations,
	runCaseStoreMigrationsWithReport,
} from "@/lib/case-store/migrate";
import { caseStoreMigrations } from "@/lib/case-store/migrations";
import * as designLocalization from "@/lib/case-store/migrations/20260815010000_design_localization";
import { setupPerTestDatabase } from "./perTestDatabase";

// Derive the expected ledger contents from the migration set itself, so adding
// a migration doesn't require editing this test (the ledger lists every applied
// name, ordered by name).
const EXPECTED_LEDGER = Object.keys(caseStoreMigrations).sort();

async function ledgerNames(db: Kysely<unknown>): Promise<string[]> {
	const r = await sql<{
		name: string;
	}>`SELECT name FROM kysely_migration ORDER BY name`.execute(db);
	return r.rows.map((row) => row.name);
}

async function regclassExists(
	db: Kysely<unknown>,
	qualifiedName: string,
): Promise<boolean> {
	const r = await sql<{
		reg: string | null;
	}>`SELECT to_regclass(${qualifiedName}) AS reg`.execute(db);
	return r.rows[0]?.reg != null;
}

/** The fixed indexes on the live case table, each with whether it is valid. */
async function fixedIndexes(
	db: Kysely<unknown>,
): Promise<{ name: string; valid: boolean }[]> {
	const r = await sql<{ name: string; valid: boolean }>`
		SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		WHERE i.indrelid = 'cases'::regclass
			AND c.relname = ANY(${FIXED_CASE_INDEXES.map(({ name }) => name)}::text[])
		ORDER BY c.relname`.execute(db);
	return r.rows;
}

const ALL_FIXED_VALID = FIXED_CASE_INDEXES.map(({ name }) => ({
	name,
	valid: true,
})).sort((a, b) => a.name.localeCompare(b.name));

async function columnExists(
	db: Kysely<unknown>,
	table: string,
	column: string,
): Promise<boolean> {
	const r = await sql<{ exists: boolean }>`SELECT EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_name = ${table} AND column_name = ${column}
	) AS exists`.execute(db);
	return r.rows[0]?.exists === true;
}

describe("runCaseStoreMigrations on a fresh database", () => {
	const dbHandle = setupPerTestDatabase({
		databaseNamePrefix: "migrate_test_",
	});
	it("creates the full schema and records the ledger on a fresh database", async () => {
		const db = dbHandle.db;
		const report = await runCaseStoreMigrationsWithReport(db);

		expect(report.appliedMigrationNames).toEqual(EXPECTED_LEDGER);
		expect(await regclassExists(db, "public.cases")).toBe(true);
		expect(await regclassExists(db, "public.case_indices")).toBe(true);
		expect(await regclassExists(db, "public.case_type_schemas")).toBe(true);
		expect(await regclassExists(db, "public.parked_case_values")).toBe(true);
		expect(await regclassExists(db, "public.media_reference_index_state")).toBe(
			false,
		);
		// The baseline's whole-row quarantine sink is created and then
		// dropped by the park migration — the full chain must end
		// without it.
		expect(await regclassExists(db, "public.cases_quarantine")).toBe(false);
		// `case_name` comes from the second migration — its presence proves both
		// migrations ran, in order.
		expect(await columnExists(db, "cases", "case_name")).toBe(true);
		expect(await ledgerNames(db)).toEqual(EXPECTED_LEDGER);
		expect(await fixedIndexes(db)).toEqual(ALL_FIXED_VALID);
		// The one test here that applies the whole migration chain to an empty
		// database, so its cost grows with every migration: about 8 s alone,
		// past the default 5 s on a loaded machine. Sized to the chain.
	}, 60_000);
});

describe("runCaseStoreMigrations after the schema is applied", () => {
	const dbHandle = setupPerTestDatabase({
		databaseNamePrefix: "migrate_applied_",
		schema: "migrated",
	});
	it("is idempotent — a second run applies nothing and does not throw", async () => {
		const db = dbHandle.db;
		await expect(runCaseStoreMigrationsWithReport(db)).resolves.toEqual({
			appliedMigrationNames: [],
		});
		await expect(runCaseStoreMigrations(db)).resolves.toBeUndefined();
		expect(await ledgerNames(db)).toEqual(EXPECTED_LEDGER);
	});

	it("reapplying the localization migration preserves its existing tables", async () => {
		const db = dbHandle.db;

		await expect(designLocalization.up(db)).resolves.toBeUndefined();
		expect(
			await regclassExists(db, "public.design_localization_attempts"),
		).toBe(true);
		expect(
			await regclassExists(
				db,
				"public.design_localization_batch_usage_accounts",
			),
		).toBe(true);
	});

	it("fails closed when a final schema loses its immutable migration ledger", async () => {
		const db = dbHandle.db;
		await sql`DROP TABLE kysely_migration`.execute(db);
		await sql`DROP TABLE IF EXISTS kysely_migration_lock`.execute(db);

		// The first incompatible historical migration may change as the final
		// schema evolves. The contract is refusal with transactional rollback,
		// never synthetic ledger reconstruction or destructive replay.
		await expect(runCaseStoreMigrations(db)).rejects.toThrow(
			/migration.*failed/i,
		);
		expect(await ledgerNames(db)).toEqual([]);
		expect(await regclassExists(db, "public.thread_messages")).toBe(true);
		expect(await regclassExists(db, "public.thread_message_parts")).toBe(true);
		const legacy = await sql<{ present: boolean }>`SELECT EXISTS (
			SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
			AND table_name = 'threads' AND column_name = 'messages'
		) AS present`.execute(db);
		expect(legacy.rows[0].present).toBe(false);
	});

	it("does not replay history to heal drift in a fully ledgered final schema", async () => {
		const db = dbHandle.db;
		await sql`ALTER TABLE "cases" DROP CONSTRAINT IF EXISTS "cases_case_name_check"`.execute(
			db,
		);
		await sql`ALTER TABLE "cases" DROP COLUMN "case_name"`.execute(db);
		expect(await columnExists(db, "cases", "case_name")).toBe(false);

		await expect(runCaseStoreMigrations(db)).resolves.toBeUndefined();
		expect(await columnExists(db, "cases", "case_name")).toBe(false);
		expect(await ledgerNames(db)).toEqual(EXPECTED_LEDGER);
	});
});

describe("the fixed case indexes built after the migration batch", () => {
	const dbHandle = setupPerTestDatabase({
		databaseNamePrefix: "fixed_index_build_",
		schema: "migrated",
	});

	it("rebuilds an index a failed concurrent build left invalid", async () => {
		const db = dbHandle.db;
		await sql`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
			VALUES ('app-twice', 'worker', 'project-twice', 'Twice', 'twice')`.execute(
			db,
		);
		await sql`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
			VALUES ('first', 'app-twice', 'project-twice', 'worker', 'household', 'First', '{}'),
				('second', 'app-twice', 'project-twice', 'worker', 'household', 'Second', '{}')`.execute(
			db,
		);
		await sql`DROP INDEX cases_worker_profile_origin`.execute(db);
		// A concurrent build that fails part way leaves its index invalid.
		await expect(
			sql`CREATE UNIQUE INDEX CONCURRENTLY cases_worker_profile_origin ON cases (case_type)`.execute(
				db,
			),
		).rejects.toThrow();
		expect(await fixedIndexes(db)).toContainEqual({
			name: "cases_worker_profile_origin",
			valid: false,
		});
		await runCaseStoreMigrations(db);
		expect(await fixedIndexes(db)).toEqual(ALL_FIXED_VALID);
	});

	it("leaves an index of the same name it did not build in place, and says so", async () => {
		const db = dbHandle.db;
		await sql`DROP INDEX cases_worker_profile_lookup`.execute(db);
		await sql`CREATE INDEX cases_worker_profile_lookup ON cases (app_id)`.execute(
			db,
		);
		await expect(runCaseStoreMigrations(db)).rejects.toThrow(
			"is not the one Nova builds",
		);
		const kept = await sql<{ definition: string }>`
			SELECT pg_get_indexdef('cases_worker_profile_lookup'::regclass) AS definition`.execute(
			db,
		);
		expect(kept.rows[0]?.definition).toMatch(/USING btree \(app_id\)$/);
	});

	it("builds while the serving revision keeps writing the live case table", {
		timeout: 30_000,
	}, async () => {
		const db = dbHandle.db;
		await sql`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
			VALUES ('app-live', 'worker', 'project-live', 'Live', 'live')`.execute(
			db,
		);
		await sql`DROP INDEX cases_worker_profile_origin`.execute(db);
		const insert = (client: Client, id: string) =>
			client.query(
				`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
				VALUES ($1, 'app-live', 'project-live', 'worker', 'household', $1, '{}')`,
				[id],
			);
		const open = new Client({ connectionString: dbHandle.uri });
		const serving = new Client({ connectionString: dbHandle.uri });
		const observer = new Client({ connectionString: dbHandle.uri });
		await open.connect();
		await serving.connect();
		await observer.connect();
		let build: Promise<{ done: true } | { error: unknown }> | undefined;
		try {
			// A request of the serving revision is mid-write when the build starts.
			await open.query("BEGIN");
			await insert(open, "in-flight");
			const openPid = (
				await open.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
			).rows[0]?.pid;
			build = buildFixedCaseIndexes(db).then(
				() => ({ done: true as const }),
				(error: unknown) => ({ error }),
			);
			const deadline = Date.now() + 15_000;
			for (;;) {
				const waiting = await observer.query<{ waiting: boolean }>(
					"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting",
					[openPid],
				);
				if (waiting.rows[0]?.waiting) break;
				if (Date.now() > deadline)
					throw new Error("The build never waited for the open write.");
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			// While the build waits, another request writes and commits at once.
			await serving.query("SET lock_timeout = '3s'");
			await serving.query("BEGIN");
			await insert(serving, "during-build");
			await serving.query("COMMIT");
			await open.query("COMMIT");
			expect(await build).toEqual({ done: true });
			expect(await fixedIndexes(db)).toEqual(ALL_FIXED_VALID);
		} finally {
			await open.query("ROLLBACK");
			await serving.query("ROLLBACK");
			await build;
			await open.end();
			await serving.end();
			await observer.end();
		}
	});
});
