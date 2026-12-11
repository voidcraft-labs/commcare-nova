import { type Kysely, sql } from "kysely";

async function install(db: Kysely<unknown>, preserveRevision: boolean) {
	const resetRevision = preserveRevision
		? sql``
		: sql`NEW.reviewed_nova_revision := NULL;`;
	await sql`
		CREATE OR REPLACE FUNCTION public.rotate_deployment_push_token() RETURNS trigger
		LANGUAGE plpgsql SET search_path = pg_catalog AS $rotate$
		BEGIN
			NEW.push_token := uuidv7();
			IF TG_NARGS = 1 AND TG_ARGV[0] = 'claim' THEN
				NEW.claim_generation := NEW.push_token;
				NEW.review_generation := NULL;
				${resetRevision}
				NEW.reviewed_remote_revision := NULL;
				NEW.pushed_remote_revision := NULL;
				UPDATE public.app_deployments SET content_generation = uuidv7(),
					entry_point_manifest = NULL, entry_point_observation = NULL WHERE id = NEW.deployment_id;
			END IF;
			RETURN NEW;
		END;
		$rotate$
	`.execute(db);
}

/** A release still invalidates authority to publish. The same mapping can
 * return on restore, and its last taken revision is case identity evidence. */
export async function up(db: Kysely<unknown>) {
	await install(db, true);
}

export async function down(db: Kysely<unknown>) {
	await install(db, false);
}
