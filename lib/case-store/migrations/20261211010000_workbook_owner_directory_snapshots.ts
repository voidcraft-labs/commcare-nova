import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE TABLE public.lookup_workbook_owner_directory_snapshots (
		project_id text NOT NULL,
		actor_id text NOT NULL,
		table_id uuid NOT NULL,
		snapshot_id uuid NOT NULL,
		kind text NOT NULL,
		name_hash text NOT NULL CHECK (name_hash ~ '^[0-9a-f]{64}$'),
		remote_id text NOT NULL,
		revision text,
		expires_at timestamptz NOT NULL,
		PRIMARY KEY (project_id,actor_id,table_id,snapshot_id,kind,name_hash,remote_id)
	)`.execute(db);
	await sql`CREATE INDEX lookup_workbook_owner_directory_expiry
		ON public.lookup_workbook_owner_directory_snapshots (project_id,expires_at)`.execute(
		db,
	);
	await sql`ALTER TABLE public.lookup_workbook_owner_names ADD COLUMN remote_revision text`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`UPDATE public.lookup_storage_budgets b SET used_bytes = b.used_bytes - tally.bytes
		FROM (SELECT project_id, sum(896 + octet_length(project_id) + octet_length(actor_id)
			+ octet_length(remote_id) + coalesce(octet_length(revision),0)) AS bytes
			FROM public.lookup_workbook_owner_directory_snapshots GROUP BY project_id) tally
		WHERE b.project_id=tally.project_id`.execute(db);
	await sql`DROP TABLE public.lookup_workbook_owner_directory_snapshots`.execute(
		db,
	);
	await sql`ALTER TABLE public.lookup_workbook_owner_names DROP COLUMN remote_revision`.execute(
		db,
	);
}
