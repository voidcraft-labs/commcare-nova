import { type Kysely, sql } from "kysely";

/**
 * The extension edges of a host, found by the host.
 *
 * The restore closure walks DOWN from each live case to its open extensions
 * (`sql/compileRestoreScope.ts`), one lookup by `ancestor_id` per live case.
 * Postgres plans that lookup for any key, from the spread of `ancestor_id`
 * over every edge: where a few households hold most edges, a lookup by
 * `(ancestor_id, identifier)` looks as if it read most of the table, and
 * Postgres scans the table once per live case instead. This index holds only
 * the extension edges the walk reads, so a lookup through it is estimated
 * from them alone: a tenant whose edges are all children reads it as empty.
 *
 * `case_indices` is not the live case table, and the batch already holds every
 * case read for its length (`lib/case-store/CLAUDE.md`, migrations), so the
 * index is built here rather than concurrently after the batch.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE INDEX case_indices_extension_host_idx
		ON public.case_indices (ancestor_id)
		WHERE relationship = 'extension' AND depth = 1`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP INDEX public.case_indices_extension_host_idx`.execute(db);
}
