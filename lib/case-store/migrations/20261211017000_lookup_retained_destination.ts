import { type Kysely, sql } from "kysely";

/** The original destination's worker-facing facts for exact row writes. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`ALTER TABLE public.lookup_json_destinations ADD COLUMN retained_policy jsonb
		CHECK (retained_policy IS NULL OR jsonb_typeof(retained_policy)='object')`.execute(
		db,
	);
	await sql`
		ALTER TABLE public.lookup_json_operations
			DROP CONSTRAINT lookup_json_operations_kind_definition,
			DROP CONSTRAINT lookup_json_operations_row_named_definition,
			DROP CONSTRAINT lookup_json_operations_target_named_definition,
			ADD CONSTRAINT lookup_json_operations_kind_definition CHECK (
				kind IN ('create-table','update-table','update-distribution','create-row','update-row','delete-row')
			) NOT VALID,
			ADD CONSTRAINT lookup_json_operations_row_named_definition CHECK (
				(kind IN ('create-table','update-table','update-distribution')) = (row_id IS NULL)
			) NOT VALID,
			ADD CONSTRAINT lookup_json_operations_target_named_definition CHECK (
				(kind IN ('update-table','update-distribution','update-row','delete-row')) = (remote_id IS NOT NULL)
			) NOT VALID
	`.execute(db);
	await sql`
		ALTER TABLE public.lookup_json_operations
			VALIDATE CONSTRAINT lookup_json_operations_kind_definition,
			VALIDATE CONSTRAINT lookup_json_operations_row_named_definition,
			VALIDATE CONSTRAINT lookup_json_operations_target_named_definition
	`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	// A previous writer cannot reconcile an in-flight native distribution update.
	const history =
		await sql`SELECT 1 FROM public.lookup_json_operations WHERE kind='update-distribution' LIMIT 1`.execute(
			db,
		);
	if (history.rows.length)
		throw new Error(
			"The lookup journal can hold native distribution changes. Its schema must move forward.",
		);
	await sql`
		ALTER TABLE public.lookup_json_operations
			DROP CONSTRAINT lookup_json_operations_kind_definition,
			DROP CONSTRAINT lookup_json_operations_row_named_definition,
			DROP CONSTRAINT lookup_json_operations_target_named_definition,
			ADD CONSTRAINT lookup_json_operations_kind_definition CHECK (
				kind IN ('create-table','update-table','create-row','update-row','delete-row')
			),
			ADD CONSTRAINT lookup_json_operations_row_named_definition CHECK (
				(kind IN ('create-table','update-table')) = (row_id IS NULL)
			),
			ADD CONSTRAINT lookup_json_operations_target_named_definition CHECK (
				(kind IN ('update-table','update-row','delete-row')) = (remote_id IS NOT NULL)
			)
	`.execute(db);
	await sql`ALTER TABLE public.lookup_json_destinations DROP COLUMN retained_policy`.execute(
		db,
	);
}
