import { type Kysely, sql } from "kysely";

// Java trims U+0000 through U+0020. PostgreSQL text cannot contain U+0000.
export const RESTORED_CASE_TYPE_INDEX = "cases_project_app_restored_type_idx";
export const restoredIndexTrimmedCharacters = Array.from(
	{ length: 32 },
	(_, index) => String.fromCharCode(index + 1),
).join("");

/** Keep the existing exact type index available to ordinary rows. The
 * additional index covers only submitted spellings Core changes on restore. */
export async function up(db: Kysely<unknown>): Promise<void> {
	const restored = sql`btrim(case_type, ${sql.lit(restoredIndexTrimmedCharacters)})`;
	await sql`create index ${sql.id(RESTORED_CASE_TYPE_INDEX)}
		on cases (project_id, app_id, (${restored}))
		where case_type <> ${restored}`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`drop index ${sql.id(RESTORED_CASE_TYPE_INDEX)}`.execute(db);
}
