import { type Kysely, sql } from "kysely";

/** Legacy receipts keep their exact replay payloads and can still be read
 * by entry key. Only new receipts join a device run's ordered journal. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table public.form_submission_intents
		add column device_journal_order bigint`.execute(db);
	await sql`create index form_submission_intents_device_journal
		on public.form_submission_intents
		(app_id, project_id, created_by, (result->>'openingCarryScope'), device_journal_order)
		where device_journal_order is not null`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`drop index public.form_submission_intents_device_journal`.execute(
		db,
	);
	await sql`alter table public.form_submission_intents
		drop column device_journal_order`.execute(db);
}
