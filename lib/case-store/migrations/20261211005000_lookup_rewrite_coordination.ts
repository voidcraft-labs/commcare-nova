import { type Kysely, sql } from "kysely";

/** While a rewrite window is open on a destination, only the transaction
 * holding that window's binding, for its actor and before it expires, may
 * journal a lookup write there (`lookupJsonLedger.ts::journalLookupJsonOperation`
 * sets the binding). With no window open any journal write is admitted. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		ALTER TABLE public.lookup_json_destinations
			ADD COLUMN may_have_live_readers boolean NOT NULL DEFAULT true,
			ADD COLUMN rewrite_window jsonb
	`.execute(db);
	await sql`
		CREATE FUNCTION public.require_lookup_rewrite_window() RETURNS trigger
		LANGUAGE plpgsql SET search_path = pg_catalog, public AS $function$
		DECLARE
			window_record jsonb;
		BEGIN
			SELECT rewrite_window INTO window_record
			FROM public.lookup_json_destinations
			WHERE (project_id, server, domain, table_id) =
				(NEW.project_id, NEW.server, NEW.domain, NEW.table_id);
			IF window_record IS NOT NULL AND (
				current_setting('nova.lookup_rewrite_binding', true)
					IS DISTINCT FROM (window_record->>'binding')
				OR NEW.actor_user_id IS DISTINCT FROM (window_record->>'actorId')
				OR (window_record->>'expiresAt') IS NULL
				OR (window_record->>'expiresAt')::timestamptz <= statement_timestamp()
			) THEN
				RAISE EXCEPTION 'The lookup rewrite needs its approved window'
					USING ERRCODE = 'check_violation';
			END IF;
			RETURN NEW;
		END;
		$function$;
		CREATE TRIGGER require_lookup_rewrite_window
			BEFORE INSERT ON public.lookup_json_operations
			FOR EACH ROW EXECUTE FUNCTION public.require_lookup_rewrite_window();
	`.execute(db);
}

export async function down(): Promise<void> {
	throw new Error(
		"An interrupted lookup rewrite can depend on its coordination record. Keep this migration when recovering the publisher.",
	);
}
