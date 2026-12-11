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
	await sql`CREATE FUNCTION public.nova_clear_moved_preview_restore_order() RETURNS trigger
		SECURITY DEFINER LANGUAGE plpgsql SET search_path = pg_catalog AS $$
		BEGIN
			DELETE FROM public.preview_restore_order WHERE app_id = OLD.id AND project_id = OLD.project_id;
			RETURN NEW;
		END $$`.execute(db);
	await sql`REVOKE ALL ON FUNCTION public.nova_clear_moved_preview_restore_order() FROM PUBLIC`.execute(
		db,
	);
	await sql`CREATE TRIGGER clear_moved_preview_restore_order AFTER UPDATE OF project_id ON public.apps
		FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
		EXECUTE FUNCTION public.nova_clear_moved_preview_restore_order()`.execute(
		db,
	);
	// The batch is one transaction: the bound ends with this migration.
	await sql`SET LOCAL lock_timeout = 0`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP TRIGGER clear_moved_preview_restore_order ON public.apps`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_clear_moved_preview_restore_order()`.execute(
		db,
	);
	await sql`DROP TABLE public.preview_restore_order`.execute(db);
}
