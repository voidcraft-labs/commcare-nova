import { type Kysely, sql } from "kysely";

/** Earlier case rows may have a last modifier without a recorded closing
 * worker. Existing App Tests own independent copies of the same table. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`DO $$
		DECLARE ledger regclass := coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'));
		        copy_schema text;
		BEGIN
			EXECUTE format('ALTER TABLE %s ADD COLUMN closed_by text, ADD COLUMN opened_by text', ledger);
			FOR copy_schema IN
				SELECT n.nspname FROM pg_class c
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE c.relname = 'cases' AND c.relkind = 'r'
					AND n.nspname ~ '^nova_app_test_[0-9a-f]{32}$'
				ORDER BY n.nspname
			LOOP
				EXECUTE format('ALTER TABLE IF EXISTS %I.cases ADD COLUMN IF NOT EXISTS closed_by text, ADD COLUMN IF NOT EXISTS opened_by text', copy_schema);
			END LOOP;
		END $$`.execute(db);
}

export async function down(): Promise<void> {
	throw new Error("Removing case attribution would discard case history.");
}
