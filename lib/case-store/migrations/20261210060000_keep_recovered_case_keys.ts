import { type Kysely, sql } from "kysely";

/** Verified pre-upgrade case namespaces survive the one-time document repair. */
export async function up(db: Kysely<unknown>) {
	await sql`
		CREATE TABLE public.app_recovered_case_keys (
			app_id text NOT NULL REFERENCES public.apps(id) ON DELETE CASCADE,
			prefix text NOT NULL,
			form_uuid uuid NOT NULL,
			operation_uuid uuid NOT NULL,
			case_type text NOT NULL,
			anchor boolean NOT NULL,
			PRIMARY KEY (app_id, prefix, form_uuid, operation_uuid, case_type)
		)
	`.execute(db);
}

export async function down(db: Kysely<unknown>) {
	await sql`DROP TABLE public.app_recovered_case_keys`.execute(db);
}
