import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE lookup_cell_value_refs DROP CONSTRAINT lookup_cell_value_refs_slot_check,
		ADD CONSTRAINT lookup_cell_value_refs_slot_check CHECK (
			(slot[1] IN ('cell','attribute') AND cardinality(slot)=2) OR
			(slot[1]='occurrence' AND cardinality(slot)=3) OR
			(slot[1] IN ('property','source-property') AND cardinality(slot)=4)
		)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	// The older schema cannot represent this data. Leave the database on the
	// newer migration if a rollback of the app build is needed.
	await sql`ALTER TABLE lookup_cell_value_refs DROP CONSTRAINT lookup_cell_value_refs_slot_check,
		ADD CONSTRAINT lookup_cell_value_refs_slot_check CHECK (
			(slot[1] IN ('cell','attribute') AND cardinality(slot)=2) OR
			(slot[1]='occurrence' AND cardinality(slot)=3) OR
			(slot[1]='property' AND cardinality(slot)=4)
		)`.execute(db);
}
