import { type Kysely, sql } from "kysely";

/**
 * The edge table's keys by the case an edge points to, in the live tables and
 * in every App Test's copies of them.
 *
 * Each round of the restore closure (`sql/compileRestoreScope.ts`) reads the
 * extension edges that point to the cases the round before it reached, by
 * `ancestor_id`. Postgres plans that read from the spread of `ancestor_id`
 * over every edge: where one household holds most edges, a read by
 * `(ancestor_id, identifier)` looks as if it read most of the table, and
 * Postgres scans the table once a round instead. `case_indices_extension_host_idx`
 * holds only the extension edges the walk reads, so a read through it is
 * estimated from them alone: a household of children reads it as empty.
 *
 * An App Test copies the live tables when it starts, with their primary and
 * unique keys and no other index (`nova_create_app_test_namespace`), so its
 * edge table had no key by `ancestor_id` at all, and each round of the walk
 * read the whole of it. A copy now carries both of the live table's keys by
 * `ancestor_id`, and the copies of App Tests already running gain them here.
 * An App Test that ends while this runs has no table left to index, and is
 * passed over.
 *
 * `case_indices` is not the live case table, and the batch already holds every
 * case read for its length (`lib/case-store/CLAUDE.md`, migrations), so the
 * live index is built here rather than concurrently after the batch.
 */
const ancestorKey = sql.lit(
	"CREATE INDEX IF NOT EXISTS case_indices_ancestor_id_identifier_idx ON %I.case_indices (ancestor_id, identifier)",
);
const extensionHostKey = sql.lit(
	"CREATE INDEX IF NOT EXISTS case_indices_extension_host_idx ON %I.case_indices (ancestor_id) WHERE relationship = 'extension' AND depth = 1",
);

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE INDEX case_indices_extension_host_idx
		ON public.case_indices (ancestor_id)
		WHERE relationship = 'extension' AND depth = 1`.execute(db);
	await sql`CREATE OR REPLACE FUNCTION public.nova_create_app_test_namespace(test_id uuid)
		RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
	DECLARE
		namespace text := 'nova_app_test_' || replace(test_id::text, '-', '');
		invoker name := CASE WHEN current_setting('role') = 'none' THEN session_user ELSE current_setting('role') END;
		table_name text;
		source_table regclass;
		constraint_row record;
	BEGIN
		IF test_id IS NULL THEN RAISE EXCEPTION 'A test identity is required'; END IF;
		EXECUTE format('CREATE SCHEMA %I', namespace);
		FOREACH table_name IN ARRAY ARRAY[
			'apps', 'app_locations', 'cases', 'case_type_schemas',
			'case_indices', 'parked_case_values',
			'lookup_rows', 'form_attachments', 'form_submission_intents' , 'lookup_tables'
		] LOOP
			source_table := CASE WHEN table_name = 'cases'
				THEN coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'))
				ELSE to_regclass(format('public.%I', table_name)) END;
			IF source_table IS NULL THEN RAISE EXCEPTION 'Missing test source table %', table_name; END IF;
			EXECUTE format('CREATE TABLE %I.%I (LIKE %s INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING GENERATED INCLUDING IDENTITY INCLUDING STORAGE)', namespace, table_name, source_table);
			-- Copy identity constraints, not app-specific expression indexes or
			-- foreign keys/triggers pointing back at live application tables.
			FOR constraint_row IN SELECT conname, pg_get_constraintdef(oid) AS definition
				FROM pg_constraint WHERE conrelid = source_table AND contype IN ('p', 'u')
			LOOP
				EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s', namespace, table_name, constraint_row.conname, constraint_row.definition);
			END LOOP;
			-- The edge table's keys by the case an edge points to, which every
			-- round of the restore closure reads.
			IF table_name = 'case_indices' THEN
				EXECUTE format(${ancestorKey}, namespace);
				EXECUTE format(${extensionHostKey}, namespace);
			END IF;
		END LOOP;
		-- Preserve foreign keys wholly inside the isolated relation graph.
		-- External app-state identities are authorized and pinned by the host;
		-- no cloned relation may cascade into a live table.
		FOR constraint_row IN
			SELECT c.conname, source.relname AS source_name, target.relname AS target_name,
				(SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY key.ordinality)
				 FROM unnest(c.conkey) WITH ORDINALITY AS key(attnum, ordinality)
				 JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = key.attnum) AS source_columns,
				(SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY key.ordinality)
				 FROM unnest(c.confkey) WITH ORDINALITY AS key(attnum, ordinality)
				 JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = key.attnum) AS target_columns,
				CASE c.confupdtype WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' END AS on_update,
				CASE c.confdeltype WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' END AS on_delete,
				CASE c.confmatchtype WHEN 'f' THEN 'FULL' WHEN 'p' THEN 'PARTIAL' ELSE 'SIMPLE' END AS match_type,
				CASE WHEN c.condeferrable THEN 'DEFERRABLE' ELSE 'NOT DEFERRABLE' END AS deferrable,
				CASE WHEN c.condeferred THEN 'INITIALLY DEFERRED' ELSE 'INITIALLY IMMEDIATE' END AS initially
			FROM pg_constraint c JOIN pg_class source ON source.oid = c.conrelid
			JOIN pg_namespace source_ns ON source_ns.oid = source.relnamespace
			JOIN pg_class target ON target.oid = c.confrelid
			JOIN pg_namespace target_ns ON target_ns.oid = target.relnamespace
			WHERE c.contype = 'f' AND source_ns.nspname IN ('public', 'nova_case_runtime')
				AND target_ns.nspname IN ('public', 'nova_case_runtime')
				AND to_regclass(format('%I.%I', namespace, source.relname)) IS NOT NULL
				AND to_regclass(format('%I.%I', namespace, target.relname)) IS NOT NULL
		LOOP
			EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I FOREIGN KEY (%s) REFERENCES %I.%I (%s) MATCH %s ON UPDATE %s ON DELETE %s %s %s',
				namespace, constraint_row.source_name, constraint_row.conname, constraint_row.source_columns,
				namespace, constraint_row.target_name, constraint_row.target_columns, constraint_row.match_type,
				constraint_row.on_update, constraint_row.on_delete, constraint_row.deferrable, constraint_row.initially);
		END LOOP;
		EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', namespace, invoker);
		EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', namespace, invoker);
		EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', namespace, invoker);
		RETURN namespace;
	END $$`.execute(db);
	await sql`DO $$
		DECLARE copy_schema text;
		BEGIN
			FOR copy_schema IN
				SELECT n.nspname FROM pg_class c
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE c.relname = 'case_indices' AND c.relkind = 'r'
					AND n.nspname ~ '^nova_app_test_[0-9a-f]{32}$'
				ORDER BY n.nspname
			LOOP
				BEGIN
					EXECUTE format(${ancestorKey}, copy_schema);
					EXECUTE format(${extensionHostKey}, copy_schema);
				EXCEPTION WHEN undefined_table OR invalid_schema_name THEN
					NULL;
				END;
			END LOOP;
		END $$`.execute(db);
}

export async function down(): Promise<void> {
	throw new Error(
		"The edge keys are forward-only: App Tests made since hold them in their own copies.",
	);
}
