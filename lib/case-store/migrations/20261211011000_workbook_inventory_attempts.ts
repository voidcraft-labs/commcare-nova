import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE lookup_generations ADD COLUMN workbook_upload_id uuid`.execute(
		db,
	);
	await sql`DROP INDEX lookup_generations_staging_scope`.execute(db);
	await sql`CREATE UNIQUE INDEX lookup_generations_staging_scope
		ON lookup_generations(project_id,table_id,actor_id,scope_digest,workbook_upload_id)
		NULLS NOT DISTINCT WHERE state IN ('staging','paused')`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	// Unpublished workbook generations cannot resume on an earlier schema.
	await sql`UPDATE lookup_generations SET state='retired'
		WHERE workbook_upload_id IS NOT NULL AND state IN ('staging','paused')`.execute(
		db,
	);
	await sql`DROP INDEX lookup_generations_staging_scope`.execute(db);
	await sql`CREATE UNIQUE INDEX lookup_generations_staging_scope
		ON lookup_generations(project_id,table_id,actor_id,scope_digest)
		WHERE state IN ('staging','paused')`.execute(db);
	await sql`ALTER TABLE lookup_generations DROP COLUMN workbook_upload_id`.execute(
		db,
	);
}
