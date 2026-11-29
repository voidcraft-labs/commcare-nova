import { type Kysely, sql } from "kysely";

/** Names whose type was first established by a form saving through a live link. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE case_type_schemas ADD COLUMN linked_properties text[] NOT NULL DEFAULT '{}',
		ADD COLUMN linked_only boolean NOT NULL DEFAULT false,
		ADD CONSTRAINT linked_case_schema_active CHECK (NOT linked_only OR is_active),
		ADD CONSTRAINT linked_case_properties_declared CHECK ((schema->'properties') ?& linked_properties)`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DO $$ BEGIN
		IF EXISTS (SELECT 1 FROM case_type_schemas WHERE cardinality(linked_properties) > 0) THEN
			RAISE EXCEPTION 'Stored linked case properties require forward recovery';
		END IF;
		ALTER TABLE case_type_schemas DROP COLUMN linked_properties, DROP COLUMN linked_only;
	END $$`.execute(db);
}
