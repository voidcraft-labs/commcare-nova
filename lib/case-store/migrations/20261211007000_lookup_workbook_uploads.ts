import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		CREATE TABLE public.lookup_workbook_uploads (
			project_id text NOT NULL,
			table_id uuid NOT NULL,
			id uuid NOT NULL,
			actor_id text NOT NULL,
			binding text NOT NULL,
			bytes bigint NOT NULL CHECK (bytes > 0),
			next_byte bigint NOT NULL DEFAULT 0 CHECK (next_byte BETWEEN 0 AND bytes),
			expires_at timestamptz NOT NULL,
			PRIMARY KEY (project_id, id),
			FOREIGN KEY (project_id, id)
				REFERENCES public.lookup_bulk_reservations(project_id, object_id) ON DELETE CASCADE
		)
	`.execute(db);
	await sql`
		CREATE INDEX lookup_workbook_upload_expiry
			ON public.lookup_workbook_uploads(project_id, expires_at, id)
	`.execute(db);
	await sql`
		CREATE TABLE public.lookup_workbook_upload_parts (
			project_id text NOT NULL,
			upload_id uuid NOT NULL,
			byte_offset bigint NOT NULL CHECK (byte_offset >= 0 AND byte_offset % 262144 = 0),
			body bytea NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 262144),
			PRIMARY KEY (project_id, upload_id, byte_offset),
			FOREIGN KEY (project_id, upload_id)
				REFERENCES public.lookup_workbook_uploads(project_id, id)
		)
	`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`UPDATE public.lookup_storage_budgets b SET used_bytes = b.used_bytes - (
		SELECT coalesce(sum(r.bytes), 0) FROM public.lookup_bulk_reservations r
		JOIN public.lookup_workbook_uploads w ON (w.project_id, w.id) = (r.project_id, r.object_id)
		WHERE r.project_id = b.project_id
	) WHERE EXISTS (SELECT 1 FROM public.lookup_workbook_uploads w WHERE w.project_id = b.project_id)`.execute(
		db,
	);
	await sql`DROP TABLE public.lookup_workbook_upload_parts`.execute(db);
	await sql`DELETE FROM public.lookup_bulk_reservations r USING public.lookup_workbook_uploads w
		WHERE (w.project_id, w.id) = (r.project_id, r.object_id)`.execute(db);
	await sql`DROP TABLE public.lookup_workbook_uploads`.execute(db);
}
