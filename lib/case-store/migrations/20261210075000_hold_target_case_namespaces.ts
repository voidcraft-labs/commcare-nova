import { type Kysely, sql } from "kysely";

/** New observations qualify a target's wire prefix with its logical case key. */
export async function up(db: Kysely<unknown>) {
	await sql`
		ALTER TABLE public.app_deployment_keyed_case_ids
		ADD COLUMN local_case_id_prefix text,
		DROP CONSTRAINT app_deployment_keyed_case_ids_case_type_named,
		ADD CONSTRAINT app_deployment_keyed_case_ids_case_type_declaration
			CHECK (case_type = '' OR (btrim(case_type) <> '' AND char_length(case_type) <= 255))
	`.execute(db);
}

export async function down(db: Kysely<unknown>) {
	await sql`
		ALTER TABLE public.app_deployment_keyed_case_ids
		DROP COLUMN local_case_id_prefix,
		DROP CONSTRAINT app_deployment_keyed_case_ids_case_type_declaration,
		ADD CONSTRAINT app_deployment_keyed_case_ids_case_type_named
			CHECK (btrim(case_type) <> '' AND char_length(case_type) <= 255)
	`.execute(db);
}
