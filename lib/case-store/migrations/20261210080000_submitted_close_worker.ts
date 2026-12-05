import type { Kysely } from "kysely";

/** Existing rows may record the last modifier without recording who closed
 * the case. These values can belong to separate submitted case blocks. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await db.schema.alterTable("cases").addColumn("closed_by", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await db.schema.alterTable("cases").dropColumn("closed_by").execute();
}
