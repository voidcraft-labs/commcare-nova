import { type Kysely, sql } from "kysely";

/** Record the legacy profile identity without rewriting any case value.
 * The live table's indexes over worker profiles are built concurrently after
 * the batch commits (`lib/case-store/fixedCaseIndexes.ts`). The copy of each
 * worker record's key runs while the batch holds the live case table locked,
 * so the serving revision's case reads wait for it: the revision the batch
 * admits reads the origin from its first request. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`lock table public.app_test_sessions in exclusive mode`.execute(db);
	const namespaces = await sql<{ schema: string }>`
		SELECT n.nspname AS schema
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relname = 'cases' AND c.relkind = 'r'
			AND (c.oid = coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'))
				OR n.nspname ~ '^nova_app_test_[0-9a-f]{32}$')
		ORDER BY n.nspname
	`.execute(db);
	for (const { schema } of namespaces.rows) {
		const cases = sql.id(schema, "cases");
		await sql`alter table ${cases} add column worker_profile_origin_id text`.execute(
			db,
		);
		await sql`
			update ${cases} set worker_profile_origin_id = properties->>'hq_user_id'
			where case_type = 'commcare-user'
				and jsonb_typeof(properties->'hq_user_id') = 'string'
				and properties->>'hq_user_id' <> ''
		`.execute(db);
	}
}

export async function down(): Promise<void> {
	throw new Error(
		"Removing worker profile history would lose case materialization provenance.",
	);
}
