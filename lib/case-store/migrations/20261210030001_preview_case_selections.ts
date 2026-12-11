import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
	await sql`CREATE TABLE public.preview_case_selections (
		id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
		app_id text NOT NULL REFERENCES public.apps(id) ON DELETE CASCADE,
		project_id text NOT NULL,
		actor_id text NOT NULL,
		session_id text NOT NULL,
		worker_id text NOT NULL,
		preview_run uuid NOT NULL,
		module_uuid uuid NOT NULL,
		entry_point_uuid uuid,
		blueprint_digest text NOT NULL CHECK (length(blueprint_digest) = 64),
		parent_scope jsonb,
		expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '24 hours'),
		maximum integer NOT NULL CHECK (maximum > 0),
		offered_count integer NOT NULL DEFAULT 0 CHECK (offered_count >= 0),
		selected_count integer NOT NULL DEFAULT 0 CHECK (selected_count >= 0 AND selected_count <= offered_count),
		next_selection_ordinal bigint NOT NULL DEFAULT 1,
		edit_revision uuid NOT NULL DEFAULT pg_catalog.uuidv7(),
		sealed_revision uuid CHECK (sealed_revision IS NULL OR selected_count BETWEEN 1 AND maximum),
		snapshot_of uuid REFERENCES public.preview_case_selections(id) ON DELETE CASCADE,
		snapshot_edit_revision uuid,
		CONSTRAINT preview_case_selections_one_snapshot_per_edit UNIQUE (snapshot_of, snapshot_edit_revision),
		CHECK ((snapshot_of IS NULL) = (snapshot_edit_revision IS NULL))
	)`.execute(db);
	await sql`CREATE INDEX preview_case_selections_expiry ON public.preview_case_selections (expires_at, id)`.execute(
		db,
	);
	await sql`CREATE INDEX preview_case_selections_app ON public.preview_case_selections (app_id)`.execute(
		db,
	);

	// Rows remain pinned even when a case is edited or deleted. Submission
	// must observe the changed population and refuse the whole selection.
	await sql`CREATE TABLE public.preview_case_selection_items (
		selection_id uuid NOT NULL REFERENCES public.preview_case_selections(id) ON DELETE CASCADE,
		case_id text NOT NULL,
		case_type text NOT NULL,
		case_name text NOT NULL,
		held_on_device boolean,
		offered_ordinal integer NOT NULL CHECK (offered_ordinal > 0),
		selected_ordinal bigint,
		PRIMARY KEY (selection_id, offered_ordinal),
		UNIQUE (selection_id, case_id),
		UNIQUE (selection_id, selected_ordinal)
	)`.execute(db);

	// A parameterized link supplies each occurrence, including a repeated ID.
	// Keep ordinary list items unique and share the authorization and expiry
	// of their parent selection.
	await sql`CREATE TABLE public.preview_endpoint_case_occurrences (
		selection_id uuid NOT NULL REFERENCES public.preview_case_selections(id) ON DELETE CASCADE,
		ordinal bigint NOT NULL CHECK (ordinal > 0),
		case_id text NOT NULL,
		PRIMARY KEY (selection_id, ordinal)
	)`.execute(db);

	// Use the same bounded maintenance role as form openings. It has no
	// direct authority to read selection contents or retire an active run.
	await sql`CREATE FUNCTION public.nova_reclaim_expired_case_selections()
		RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
		WITH retired AS (
			DELETE FROM public.preview_case_selections WHERE id IN (
				SELECT id FROM public.preview_case_selections
				WHERE expires_at <= clock_timestamp()
				ORDER BY expires_at, id LIMIT 32 FOR UPDATE SKIP LOCKED
			) RETURNING 1
		) SELECT count(*)::integer FROM retired
		$$`.execute(db);
	await sql`REVOKE ALL ON FUNCTION public.nova_reclaim_expired_case_selections() FROM PUBLIC`.execute(
		db,
	);
	// The batch is one transaction: the bound ends with this migration.
	await sql`SET LOCAL lock_timeout = 0`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_reclaim_expired_case_selections()`.execute(
		db,
	);
	await sql`DROP TABLE public.preview_endpoint_case_occurrences`.execute(db);
	await sql`DROP TABLE public.preview_case_selection_items`.execute(db);
	await sql`DROP TABLE public.preview_case_selections`.execute(db);
}
