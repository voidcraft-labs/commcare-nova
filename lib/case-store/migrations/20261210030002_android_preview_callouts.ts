import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
	await sql`CREATE TABLE public.android_preview_callouts (
		id uuid PRIMARY KEY,
		app_id text NOT NULL REFERENCES public.apps(id) ON DELETE CASCADE,
		project_id text NOT NULL,
		actor_id text NOT NULL,
		session_id text NOT NULL,
		preview_run uuid NOT NULL,
		frame text NOT NULL,
		owner_uuid uuid NOT NULL,
		launch_kind text NOT NULL CHECK (launch_kind IN ('case-list', 'form')),
		launch_digest text UNIQUE,
		return_digest text UNIQUE,
		request jsonb,
		response_keys text[] NOT NULL,
		capture_scope jsonb,
		result jsonb,
		expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '5 minutes'),
		CHECK (num_nonnulls(launch_digest, return_digest, result) = 1),
		CHECK ((request IS NULL) = (launch_digest IS NULL))
	)`.execute(db);
	await sql`CREATE TABLE public.android_preview_callout_uploads (
		callout_id uuid NOT NULL REFERENCES public.android_preview_callouts(id) ON DELETE CASCADE,
		attachment_id text NOT NULL,
		name text NOT NULL,
		field_uuid uuid NOT NULL,
		instance_path text NOT NULL,
		PRIMARY KEY (callout_id, attachment_id)
	)`.execute(db);
	await sql`CREATE INDEX android_preview_callouts_expiry
		ON public.android_preview_callouts(expires_at, id)`.execute(db);
	await sql`CREATE INDEX android_preview_callouts_app
		ON public.android_preview_callouts(app_id)`.execute(db);
	await sql`CREATE FUNCTION public.nova_reclaim_expired_android_callouts()
		RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
		WITH retired AS (
			DELETE FROM public.android_preview_callouts WHERE id IN (
				SELECT id FROM public.android_preview_callouts
				WHERE expires_at <= clock_timestamp()
				ORDER BY expires_at, id LIMIT 32 FOR UPDATE SKIP LOCKED
			) RETURNING 1
		) SELECT count(*)::integer FROM retired
		$$`.execute(db);
	await sql`REVOKE ALL ON FUNCTION public.nova_reclaim_expired_android_callouts() FROM PUBLIC`.execute(
		db,
	);
	// The batch is one transaction: the bound ends with this migration.
	await sql`SET LOCAL lock_timeout = 0`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_reclaim_expired_android_callouts()`.execute(
		db,
	);
	await sql`DROP TABLE public.android_preview_callout_uploads`.execute(db);
	await sql`DROP TABLE public.android_preview_callouts`.execute(db);
}
