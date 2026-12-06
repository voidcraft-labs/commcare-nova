import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		ALTER TABLE public.lookup_json_destinations
			ADD COLUMN inventory_comparison jsonb
	`.execute(db);
}

// This column contains only a checked prefix. A later publish can reread it.
export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`
		ALTER TABLE public.lookup_json_destinations
			DROP COLUMN inventory_comparison
	`.execute(db);
}
