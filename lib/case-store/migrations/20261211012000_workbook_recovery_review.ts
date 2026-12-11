import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE lookup_workbook_uploads ADD COLUMN inventory_recovery_review text
		CHECK (inventory_recovery_review IS NULL OR (
			inventory_recovery_expires_at IS NOT NULL AND octet_length(inventory_recovery_review) BETWEEN 1 AND 2048
		))`.execute(db);
	await sql`ALTER TABLE lookup_workbook_uploads ADD COLUMN owner_observation_runner uuid`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`UPDATE lookup_storage_budgets b SET used_bytes=b.used_bytes-charges.bytes
		FROM (SELECT project_id,sum(octet_length(inventory_recovery_review)) AS bytes
			FROM lookup_workbook_uploads WHERE inventory_recovery_review IS NOT NULL GROUP BY project_id) charges
		WHERE b.project_id=charges.project_id`.execute(db);
	await sql`UPDATE lookup_bulk_reservations r SET bytes=r.bytes-octet_length(u.inventory_recovery_review)
		FROM lookup_workbook_uploads u WHERE r.project_id=u.project_id AND r.object_id=u.id
		AND u.inventory_recovery_review IS NOT NULL`.execute(db);
	await sql`ALTER TABLE lookup_workbook_uploads DROP COLUMN inventory_recovery_review,
		DROP COLUMN owner_observation_runner`.execute(db);
}
