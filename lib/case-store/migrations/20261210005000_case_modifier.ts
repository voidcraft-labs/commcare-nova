import { type Kysely, sql } from "kysely";

/** An unassigned dependency restores with its last modifying worker. Older
 * rows have no recorded modifier. New app-test namespaces copy this column
 * from the live case table. Existing sessions have their own physical copy. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`DO $$
        DECLARE ledger regclass := coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'));
                copy_schema text;
        BEGIN
            EXECUTE format('ALTER TABLE %s ADD COLUMN modified_by text', ledger);
            FOR copy_schema IN
                SELECT n.nspname FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relname = 'cases' AND c.relkind = 'r'
                    AND n.nspname ~ '^nova_app_test_[0-9a-f]{32}$'
                ORDER BY n.nspname
            LOOP
                EXECUTE format('ALTER TABLE IF EXISTS %I.cases ADD COLUMN IF NOT EXISTS modified_by text', copy_schema);
            END LOOP;
        END $$`.execute(db);
}

export async function down(): Promise<void> {
	throw new Error(
		"Removing the worker who last changed a record would lose its restore owner.",
	);
}
