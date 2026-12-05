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
	await sql`
		CREATE TABLE public.app_hq_case_key_aliases (
			deployment_id uuid NOT NULL REFERENCES public.app_deployments(id) ON DELETE CASCADE,
			remote_app_id text NOT NULL,
			wire_prefix text NOT NULL,
			local_prefix text NOT NULL,
			original_scope jsonb,
			PRIMARY KEY (deployment_id, remote_app_id, wire_prefix)
		)
	`.execute(db);
}

export async function down(db: Kysely<unknown>) {
	await sql`DROP TABLE public.app_hq_case_key_aliases, public.app_recovered_case_keys`.execute(
		db,
	);
}
