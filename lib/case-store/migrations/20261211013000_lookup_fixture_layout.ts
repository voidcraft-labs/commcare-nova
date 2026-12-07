import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE lookup_tables ADD COLUMN fixture_layout jsonb
		CHECK (fixture_layout IS NULL OR jsonb_typeof(fixture_layout)='object')`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE lookup_tables DROP COLUMN fixture_layout`.execute(db);
}
