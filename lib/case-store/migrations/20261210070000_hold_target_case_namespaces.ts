import { type Kysely, sql } from "kysely";

/** New observations qualify a target's wire prefix with its logical case key. */
export async function up(db: Kysely<unknown>) {
	await sql`
		ALTER TABLE public.app_deployment_keyed_case_ids
		ADD COLUMN local_case_id_prefix text
	`.execute(db);
}

export async function down(db: Kysely<unknown>) {
	await sql`
		ALTER TABLE public.app_deployment_keyed_case_ids
		DROP COLUMN local_case_id_prefix
	`.execute(db);
}
