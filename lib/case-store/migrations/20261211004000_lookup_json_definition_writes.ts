import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		ALTER TABLE public.lookup_json_destinations ADD COLUMN pending_fixture_activation jsonb
	`.execute(db);
	await sql`
		ALTER TABLE public.lookup_json_operations
			ADD CONSTRAINT lookup_json_operations_kind_definition CHECK (
				kind IN ('create-table', 'update-table', 'create-row', 'update-row', 'delete-row')
			) NOT VALID,
			ADD CONSTRAINT lookup_json_operations_row_named_definition CHECK (
				(kind IN ('create-table', 'update-table')) = (row_id IS NULL)
			) NOT VALID,
			ADD CONSTRAINT lookup_json_operations_target_named_definition CHECK (
				(kind IN ('update-table', 'update-row', 'delete-row')) = (remote_id IS NOT NULL)
			) NOT VALID
	`.execute(db);
	await sql`
		ALTER TABLE public.lookup_json_operations
			VALIDATE CONSTRAINT lookup_json_operations_kind_definition,
			VALIDATE CONSTRAINT lookup_json_operations_row_named_definition,
			VALIDATE CONSTRAINT lookup_json_operations_target_named_definition
	`.execute(db);
	await sql`
		ALTER TABLE public.lookup_json_operations
			DROP CONSTRAINT lookup_json_operations_kind_check,
			DROP CONSTRAINT lookup_json_operations_row_named,
			DROP CONSTRAINT lookup_json_operations_target_named
	`.execute(db);
}

export async function down(): Promise<void> {
	throw new Error(
		"The lookup journal can hold acknowledged definition writes. Its schema must move forward.",
	);
}
