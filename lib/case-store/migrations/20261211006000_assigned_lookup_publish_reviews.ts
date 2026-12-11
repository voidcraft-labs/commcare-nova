import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		CREATE TABLE public.assigned_lookup_publish_reviews (
			project_id text NOT NULL,
			table_id uuid NOT NULL,
			server text NOT NULL,
			domain text NOT NULL,
			actor_id text NOT NULL,
			review_id uuid NOT NULL,
			expires_at timestamptz NOT NULL,
			evidence jsonb NOT NULL,
			PRIMARY KEY (project_id, table_id, server, domain, actor_id),
			FOREIGN KEY (project_id, table_id)
				REFERENCES public.lookup_tables(project_id, id) ON DELETE CASCADE,
			CHECK (jsonb_typeof(evidence) = 'object')
		)
	`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await db.schema
		.withSchema("public")
		.dropTable("assigned_lookup_publish_reviews")
		.execute();
}
