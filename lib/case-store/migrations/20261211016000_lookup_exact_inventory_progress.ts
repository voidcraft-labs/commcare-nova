import { type Kysely, sql } from "kysely";

// The storage trigger measures full tuple JSON. These new keys add exactly
// their JSON object length: the new separating ", " replaces the braces.
async function accountProgress(db: Kysely<unknown>, direction: 1 | -1) {
	await sql`
		UPDATE public.lookup_storage_budgets b
		SET used_bytes = b.used_bytes + ${direction} * d.bytes
		FROM (
			SELECT project_id, sum(bytes) AS bytes FROM (
				SELECT project_id, octet_length(jsonb_build_object(
					'observed_count', observed_count, 'verified_ordinal', verified_ordinal,
					'source_revision', source_revision
				)::text) AS bytes FROM public.lookup_generations
				UNION ALL
				SELECT project_id, octet_length(jsonb_build_object(
					'content_digest', content_digest
				)::text) AS bytes FROM public.lookup_generation_rows
			) AS progress GROUP BY project_id
		) AS d WHERE b.project_id = d.project_id;
	`.execute(db);
}

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		ALTER TABLE public.lookup_generations
			ADD COLUMN observed_count bigint,
			ADD COLUMN source_revision jsonb,
			ADD COLUMN verified_ordinal bigint NOT NULL DEFAULT 0,
			ADD CONSTRAINT lookup_generation_exact_progress CHECK (
				verified_ordinal >= 0 AND verified_ordinal <= next_ordinal AND
				(observed_count IS NULL OR observed_count >= next_ordinal)
			);
		ALTER TABLE public.lookup_generation_rows ADD COLUMN content_digest text
			CHECK (content_digest ~ '^[a-f0-9]{64}$');
	`.execute(db);
	await accountProgress(db, 1);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`LOCK TABLE public.lookup_generations, public.lookup_generation_rows
		IN ACCESS EXCLUSIVE MODE`.execute(db);
	await accountProgress(db, -1);
	await sql`
		ALTER TABLE public.lookup_generation_rows DROP COLUMN content_digest;
		ALTER TABLE public.lookup_generations DROP CONSTRAINT lookup_generation_exact_progress,
			DROP COLUMN verified_ordinal, DROP COLUMN observed_count, DROP COLUMN source_revision;
	`.execute(db);
}
