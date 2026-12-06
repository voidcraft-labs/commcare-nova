import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		CREATE TABLE public.lookup_workbook_owner_names (
			project_id text NOT NULL,
			upload_id uuid NOT NULL,
			attempt_id uuid NOT NULL,
			kind text NOT NULL,
			name_hash text NOT NULL CHECK (name_hash ~ '^[0-9a-f]{64}$'),
			name text NOT NULL,
			remote_id text,
			ambiguous boolean NOT NULL DEFAULT false,
			PRIMARY KEY (project_id, upload_id, attempt_id, kind, name_hash),
			FOREIGN KEY (project_id, upload_id)
				REFERENCES public.lookup_workbook_uploads(project_id, id)
		)
	`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`UPDATE public.lookup_storage_budgets b SET used_bytes = b.used_bytes - tally.bytes
		FROM (
			SELECT project_id, sum(896 + octet_length(project_id) + octet_length(name)) AS bytes
			FROM public.lookup_workbook_owner_names GROUP BY project_id
		) tally WHERE b.project_id = tally.project_id`.execute(db);
	await sql`DROP TABLE public.lookup_workbook_owner_names`.execute(db);
}
