/**
 * The batch a deploy applies, migration by migration, as Kysely's Migrator
 * runs it: ONE transaction while the previous revision still serves the live
 * case table. The plausible failures: a migration that sets a lock timeout and
 * leaves it set, so every later migration of the batch aborts the deploy on a
 * short lock wait it never asked for; and a migration that builds an index on
 * the live `cases` table inside that transaction, which holds the table's
 * lock until the whole batch commits (`lib/case-store/CLAUDE.md` § Migrations).
 *
 * The batch starts at the first migration this release adds. Every migration
 * before it has run in production and is immutable; every later migration
 * sorts after it and is held to the same rule.
 */

import { type Kysely, sql } from "kysely";
import { type Migration, Migrator } from "kysely/migration";
import { expect, it } from "vitest";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import { caseStoreMigrations } from "..";

const FIRST_OF_THE_BATCH = "20261210005000_case_modifier";

const database = setupPerTestDatabase({
	databaseNamePrefix: "migration_batch_",
	prepareTemplate: async (db) => {
		const result = await new Migrator({
			db,
			provider: {
				getMigrations: async () =>
					Object.fromEntries(
						Object.entries(caseStoreMigrations).filter(
							([name]) => name < FIRST_OF_THE_BATCH,
						),
					),
			},
		}).migrateToLatest();
		if (result.error !== undefined) throw result.error;
	},
});

/** The indexes on the live case table, wherever privilege convergence put it. */
async function liveCaseIndexes(db: Kysely<unknown>): Promise<string[]> {
	const rows = await sql<{ name: string }>`
		SELECT c.relname AS name FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		WHERE i.indrelid = coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'))
		ORDER BY c.relname`.execute(db);
	return rows.rows.map(({ name }) => name);
}

it("leaves no lock timeout set and builds no index on the live case table inside the batch", {
	timeout: 120_000,
}, async () => {
	const observed: {
		migration: string;
		lockTimeoutAfter: string | undefined;
		liveIndexesAdded: string[];
	}[] = [];
	const observe = (name: string, migration: Migration): Migration => ({
		...migration,
		up: async (db) => {
			const before = await liveCaseIndexes(db);
			await migration.up(db);
			const shown = await sql<{
				lock_timeout: string;
			}>`SHOW lock_timeout`.execute(db);
			const after = await liveCaseIndexes(db);
			observed.push({
				migration: name,
				lockTimeoutAfter: shown.rows[0]?.lock_timeout,
				liveIndexesAdded: after.filter((index) => !before.includes(index)),
			});
		},
	});
	const result = await new Migrator({
		db: database.db,
		provider: {
			getMigrations: async () =>
				Object.fromEntries(
					Object.entries(caseStoreMigrations).map(([name, migration]) => [
						name,
						name < FIRST_OF_THE_BATCH ? migration : observe(name, migration),
					]),
				),
		},
	}).migrateToLatest();
	if (result.error !== undefined) throw result.error;

	expect(observed.length).toBeGreaterThan(0);
	expect(observed[0]?.migration).toBe(FIRST_OF_THE_BATCH);
	expect(
		observed.filter(({ lockTimeoutAfter }) => lockTimeoutAfter !== "0"),
	).toEqual([]);
	expect(
		observed.filter(({ liveIndexesAdded }) => liveIndexesAdded.length > 0),
	).toEqual([]);
});
