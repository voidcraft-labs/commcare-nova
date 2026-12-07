import type { Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await db.schema
		.alterTable("lookup_json_destination_rows")
		.addColumn("retained_owner_edges", "jsonb")
		.execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await db.schema
		.alterTable("lookup_json_destination_rows")
		.dropColumn("retained_owner_edges")
		.execute();
}
