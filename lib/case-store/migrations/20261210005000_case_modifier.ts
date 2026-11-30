import { type Kysely, sql } from "kysely";

/** An unassigned dependency restores with its last modifying worker. Older
 * rows have no recorded modifier. New app-test namespaces copy this column
 * from the live case table. Existing sessions have their own physical copy. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`DO $$
        DECLARE ledger regclass := coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'));
                copy regclass;
        BEGIN
            EXECUTE format('ALTER TABLE %s ADD COLUMN modified_by text', ledger);
            FOR copy IN
                SELECT c.oid::regclass FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relname = 'cases' AND c.relkind = 'r'
                    AND n.nspname ~ '^nova_app_test_[0-9a-f]{32}$'
                ORDER BY n.nspname
            LOOP
                EXECUTE format('ALTER TABLE %s ADD COLUMN IF NOT EXISTS modified_by text', copy);
            END LOOP;
        END $$`.execute(db);
}

export async function down(): Promise<void> {
	throw new Error(
		"Removing the worker who last changed a record would lose its restore owner.",
	);
}
