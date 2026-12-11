import { type Kysely, sql } from "kysely";

/** The original destination's worker-facing facts for exact row writes. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE public.lookup_json_destinations ADD COLUMN retained_policy jsonb
		CHECK (retained_policy IS NULL OR jsonb_typeof(retained_policy)='object')`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE public.lookup_json_destinations DROP COLUMN retained_policy`.execute(
		db,
	);
}
