import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		ALTER TABLE public.lookup_json_destinations
			ADD COLUMN inventory_comparison jsonb,
			ADD COLUMN verified_publish_binding text CHECK (
				verified_publish_binding IS NULL OR verified_publish_binding ~ '^[a-f0-9]{64}$'
			),
			ADD COLUMN write_batch_binding text CHECK (
				write_batch_binding IS NULL OR write_batch_binding ~ '^[a-f0-9]{64}$'
			)
	`.execute(db);
}

// This column contains only a checked prefix. A later publish can reread it.
export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`
		ALTER TABLE public.lookup_json_destinations
			DROP COLUMN inventory_comparison,
			DROP COLUMN write_batch_binding,
			DROP COLUMN verified_publish_binding
	`.execute(db);
}
