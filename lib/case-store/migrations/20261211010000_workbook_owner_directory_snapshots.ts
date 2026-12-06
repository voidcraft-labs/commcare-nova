import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE TABLE public.lookup_workbook_owner_directory_snapshots (
		project_id text NOT NULL,
		id uuid NOT NULL,
		actor_id text NOT NULL,
		table_id uuid NOT NULL,
		expires_at timestamptz NOT NULL,
		PRIMARY KEY (project_id,id)
	)`.execute(db);
	await sql`CREATE INDEX lookup_workbook_owner_directory_expiry
		ON public.lookup_workbook_owner_directory_snapshots (project_id,expires_at,id)`.execute(
		db,
	);
	await sql`CREATE TABLE public.lookup_workbook_owner_directory_names (
		project_id text NOT NULL,
		snapshot_id uuid NOT NULL,
		kind text NOT NULL,
		name_hash text NOT NULL CHECK (name_hash ~ '^[0-9a-f]{64}$'),
		remote_id text NOT NULL,
		revision text,
		PRIMARY KEY (project_id,snapshot_id,kind,name_hash,remote_id),
		FOREIGN KEY (project_id,snapshot_id)
			REFERENCES public.lookup_workbook_owner_directory_snapshots(project_id,id)
	)`.execute(db);
	await sql`ALTER TABLE public.lookup_workbook_owner_names
		ADD COLUMN remote_revision text, ADD COLUMN mobile_identity_checked boolean NOT NULL DEFAULT false`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`UPDATE public.lookup_storage_budgets b SET used_bytes = b.used_bytes - tally.bytes
		FROM (SELECT project_id, sum(bytes) AS bytes FROM (
			SELECT project_id, 896 + octet_length(project_id) + octet_length(actor_id) AS bytes
			FROM public.lookup_workbook_owner_directory_snapshots UNION ALL
			SELECT project_id, 896 + octet_length(project_id) + octet_length(remote_id)
				+ coalesce(octet_length(revision),0) AS bytes
			FROM public.lookup_workbook_owner_directory_names
		) stored GROUP BY project_id) tally WHERE b.project_id=tally.project_id`.execute(
		db,
	);
	await sql`DROP TABLE public.lookup_workbook_owner_directory_names`.execute(
		db,
	);
	await sql`DROP TABLE public.lookup_workbook_owner_directory_snapshots`.execute(
		db,
	);
	await sql`ALTER TABLE public.lookup_workbook_owner_names
		DROP COLUMN remote_revision, DROP COLUMN mobile_identity_checked`.execute(
		db,
	);
}
