import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		ALTER TABLE public.lookup_generations
			ADD COLUMN observed_count bigint,
			ADD COLUMN verified_ordinal bigint NOT NULL DEFAULT 0,
			ADD CONSTRAINT lookup_generation_exact_progress CHECK (
				verified_ordinal >= 0 AND verified_ordinal <= next_ordinal AND
				(observed_count IS NULL OR observed_count >= next_ordinal)
			);
		ALTER TABLE public.lookup_generation_rows ADD COLUMN content_digest text
			CHECK (content_digest ~ '^[a-f0-9]{64}$');
	`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`
		ALTER TABLE public.lookup_generation_rows DROP COLUMN content_digest;
		ALTER TABLE public.lookup_generations DROP CONSTRAINT lookup_generation_exact_progress,
			DROP COLUMN verified_ordinal, DROP COLUMN observed_count;
	`.execute(db);
}
