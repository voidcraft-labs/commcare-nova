import { type Kysely, sql } from "kysely";

const indexName = "form_submission_intents_device_journal";

async function receiptNamespaces(db: Kysely<unknown>): Promise<string[]> {
	// Creation, actions and disposal must finish before altering their copies.
	await sql`lock table public.app_test_sessions in exclusive mode`.execute(db);
	const copies = await sql<{ name: string }>`
		select n.nspname as name from pg_class c
		join pg_namespace n on n.oid = c.relnamespace
		where n.nspname ~ '^nova_app_test_[0-9a-f]{32}$'
			and c.relname = 'form_submission_intents' and c.relkind = 'r'
		order by n.nspname`.execute(db);
	return ["public", ...copies.rows.map(({ name }) => name)];
}

/** Legacy receipts keep their exact replay payloads and can still be read
 * by entry key. Only new receipts join a device run's ordered journal. */
export async function up(db: Kysely<unknown>): Promise<void> {
	for (const namespace of await receiptNamespaces(db)) {
		const table = sql.id(namespace, "form_submission_intents");
		await sql`alter table ${table} add column device_journal_order bigint`.execute(
			db,
		);
		await sql`create index ${sql.id(indexName)} on ${table}
			(app_id, project_id, created_by, (result->>'openingCarryScope'), device_journal_order)
			where device_journal_order is not null`.execute(db);
	}
}

export async function down(db: Kysely<unknown>): Promise<void> {
	for (const namespace of await receiptNamespaces(db)) {
		// A new test clones its indexes from public with PostgreSQL-assigned
		// names. Dropping the column removes either form of its index.
		await sql`alter table ${sql.id(namespace, "form_submission_intents")}
			drop column device_journal_order`.execute(db);
	}
}
