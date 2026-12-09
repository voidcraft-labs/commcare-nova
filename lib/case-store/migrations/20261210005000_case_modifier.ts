import { type Kysely, sql } from "kysely";

/** An unassigned dependency restores with its last modifying worker. Older
 * rows have no recorded modifier. New app-test namespaces copy this column
 * from the live case table. Existing sessions have their own physical copy.
 *
 * The migration runs while the previous revision serves, so every lock it
 * takes is bounded by a five-second `lock_timeout`: contention aborts the batch
 * and blocks the deploy instead of stalling live traffic. The App Test copies
 * are altered before the live table, so the live table's ACCESS EXCLUSIVE lock
 * is never held while the migration waits for a running App Test step. Once
 * the live table is locked no App Test start can copy it (the copy reads it),
 * and a start that committed while the migration waited for that lock is
 * altered by the second pass. Adding a nullable column with no default
 * rewrites no rows, so its cost does not grow with the table. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
	await sql`DO $$
        DECLARE ledger regclass := coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'));
                pass integer;
                copy_schema text;
        BEGIN
            FOR pass IN 1..2 LOOP
                FOR copy_schema IN
                    SELECT n.nspname FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.relname = 'cases' AND c.relkind = 'r'
                        AND n.nspname ~ '^nova_app_test_[0-9a-f]{32}$'
                        AND NOT EXISTS (SELECT 1 FROM pg_attribute a
                            WHERE a.attrelid = c.oid AND a.attname = 'modified_by' AND NOT a.attisdropped)
                    ORDER BY n.nspname
                LOOP
                    EXECUTE format('ALTER TABLE IF EXISTS %I.cases ADD COLUMN IF NOT EXISTS modified_by text', copy_schema);
                END LOOP;
                IF pass = 1 THEN
                    EXECUTE format('ALTER TABLE %s ADD COLUMN modified_by text', ledger);
                END IF;
            END LOOP;
        END $$`.execute(db);
	await sql`SET LOCAL lock_timeout = 0`.execute(db);
}

export async function down(): Promise<void> {
	throw new Error(
		"Removing the worker who last changed a record would lose its restore owner.",
	);
}
