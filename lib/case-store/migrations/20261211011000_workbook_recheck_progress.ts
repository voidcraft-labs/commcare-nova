import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE lookup_workbook_uploads ADD COLUMN inventory_rechecked integer,
		ADD COLUMN inventory_recheck_digest text,
		ADD COLUMN inventory_recovery_expires_at timestamptz,
		ADD CONSTRAINT workbook_recheck_progress CHECK (
			(inventory_rechecked IS NULL AND inventory_recheck_digest IS NULL) OR (
				owner_observation_id IS NOT NULL AND inventory_rechecked IS NOT NULL
				AND inventory_rechecked > 0 AND inventory_recheck_digest IS NOT NULL
				AND inventory_recheck_digest ~ '^[0-9a-f]{64}$'
			)
		)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE lookup_workbook_uploads DROP COLUMN inventory_recheck_digest,
		DROP COLUMN inventory_rechecked, DROP COLUMN inventory_recovery_expires_at`.execute(
		db,
	);
}
