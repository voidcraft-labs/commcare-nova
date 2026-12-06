import { type Kysely, sql } from "kysely";

/** A device's observed order is runtime state. No case rows are rewritten. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
	await sql`CREATE TABLE public.preview_restore_order (
		app_id text NOT NULL REFERENCES public.apps(id) ON DELETE CASCADE,
		project_id text NOT NULL,
		device_key text NOT NULL CHECK (length(device_key) = 64),
		case_ids text[] NOT NULL,
		expires_at timestamptz NOT NULL,
		PRIMARY KEY (app_id, project_id, device_key)
	)`.execute(db);
	await sql`CREATE INDEX preview_restore_order_expiry ON public.preview_restore_order (expires_at)`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP TABLE public.preview_restore_order`.execute(db);
}
