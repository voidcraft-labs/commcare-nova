import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE public.lookup_workbook_uploads ADD COLUMN owner_observation_id uuid`.execute(
		db,
	);
	await sql`
		CREATE TABLE public.lookup_workbook_owner_observations (
			project_id text NOT NULL,
			upload_id uuid NOT NULL,
			attempt_id uuid NOT NULL,
			ordinal integer NOT NULL CHECK (ordinal >= 0),
			source_id text NOT NULL CHECK (source_id ~ '^[0-9a-f]{32}$'),
			worker_digest text NOT NULL CHECK (worker_digest ~ '^[0-9a-f]{64}$'),
			owners jsonb NOT NULL CHECK (jsonb_typeof(owners) = 'object'),
			PRIMARY KEY (project_id, upload_id, attempt_id, ordinal),
			UNIQUE (project_id, upload_id, attempt_id, source_id),
			FOREIGN KEY (project_id, upload_id)
				REFERENCES public.lookup_workbook_uploads(project_id, id)
		)
	`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`UPDATE public.lookup_storage_budgets b SET used_bytes = b.used_bytes - tally.bytes
		FROM (
			SELECT project_id, sum(640 + octet_length(project_id) + octet_length(owners::text)) AS bytes
			FROM public.lookup_workbook_owner_observations GROUP BY project_id
		) tally WHERE b.project_id = tally.project_id`.execute(db);
	await sql`DROP TABLE public.lookup_workbook_owner_observations`.execute(db);
	await sql`ALTER TABLE public.lookup_workbook_uploads DROP COLUMN owner_observation_id`.execute(
		db,
	);
}
