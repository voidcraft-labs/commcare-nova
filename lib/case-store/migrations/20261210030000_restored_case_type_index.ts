import { type Kysely, sql } from "kysely";

// Java trims U+0000 through U+0020. PostgreSQL text cannot contain U+0000.
const trimmedCharacters = Array.from({ length: 32 }, (_, index) =>
	String.fromCharCode(index + 1),
).join("");

/** Keep the existing exact type index available to ordinary rows. The
 * additional index covers only submitted spellings Core changes on restore. */
export async function up(db: Kysely<unknown>): Promise<void> {
	const restored = sql`btrim(case_type, ${sql.lit(trimmedCharacters)})`;
	await sql`create index cases_project_app_restored_type_idx
		on cases (project_id, app_id, (${restored}))
		where case_type <> ${restored}`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`drop index cases_project_app_restored_type_idx`.execute(db);
}
