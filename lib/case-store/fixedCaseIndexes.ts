// lib/case-store/fixedCaseIndexes.ts
//
// The fixed indexes on the live case table that are built outside the
// migration transaction. Kysely runs a deploy's whole migration batch in ONE
// transaction while the previous revision still serves `cases`, so a plain
// `CREATE INDEX` there holds the table until the last migration commits.
// These are built with `CREATE INDEX CONCURRENTLY` after the batch commits,
// on every path that applies migrations (`migrate.ts`): the production migrate
// Job, `npm run dev` and the test harness. Reads and writes of `cases` go on
// while each builds. App Test copies carry no index beyond their own.

import { type Kysely, type RawBuilder, sql } from "kysely";

/** Java trims U+0000 through U+0020. PostgreSQL text cannot contain U+0000. */
export const restoredIndexTrimmedCharacters = Array.from(
	{ length: 32 },
	(_, index) => String.fromCharCode(index + 1),
).join("");

export const RESTORED_CASE_TYPE_INDEX = "cases_project_app_restored_type_idx";

interface FixedCaseIndex {
	readonly name: string;
	/** `CREATE INDEX CONCURRENTLY <name> ON <cases> <body>`. */
	readonly body: RawBuilder<unknown>;
	/** How `pg_get_indexdef` prints the body after `USING btree `. */
	readonly printed: string;
}

const restoredType = `btrim(case_type, '${restoredIndexTrimmedCharacters}'::text)`;

export const FIXED_CASE_INDEXES: readonly FixedCaseIndex[] = [
	{
		// The exact type index covers ordinary rows. This one covers only the
		// submitted spellings Core trims on restore.
		name: RESTORED_CASE_TYPE_INDEX,
		body: sql`(project_id, app_id, (btrim(case_type, ${sql.lit(restoredIndexTrimmedCharacters)})))
			WHERE case_type <> btrim(case_type, ${sql.lit(restoredIndexTrimmedCharacters)})`,
		printed: `(project_id, app_id, ${restoredType}) WHERE (case_type <> ${restoredType})`,
	},
	{
		// A worker's profile record, found by the HQ user it belongs to.
		name: "cases_worker_profile_lookup",
		body: sql`(app_id, project_id, external_id) WHERE case_type = 'commcare-user'`,
		printed:
			"(app_id, project_id, external_id) WHERE (case_type = 'commcare-user'::text)",
	},
	{
		// The profile a worker's record was first made from.
		name: "cases_worker_profile_origin",
		body: sql`(app_id, project_id, worker_profile_origin_id) WHERE case_type = 'commcare-user'`,
		printed:
			"(app_id, project_id, worker_profile_origin_id) WHERE (case_type = 'commcare-user'::text)",
	},
];

/** Two migrate runs never build the same index at once. */
const BUILD_LOCK = sql.lit(7215604118301);

/**
 * Build each missing fixed index concurrently, rebuilding one a failed
 * concurrent build left invalid. An index of that name with any other
 * definition stops the run: Nova did not write it, so it is not Nova's to
 * replace. Needs a connection outside any transaction.
 */
export async function buildFixedCaseIndexes(
	db: Kysely<unknown>,
): Promise<void> {
	if (db.isTransaction)
		throw new Error(
			"The fixed case indexes are built concurrently, which Postgres allows only outside a transaction. Call this after the migration batch commits.",
		);
	await db.connection().execute(async (connection) => {
		await sql`SELECT pg_advisory_lock(${BUILD_LOCK})`.execute(connection);
		try {
			const live = await sql<{ oid: number; schema: string }>`
				SELECT c.oid::integer AS oid, n.nspname AS schema FROM pg_class c
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE c.oid = coalesce(to_regclass('nova_case_runtime.cases'), to_regclass('public.cases'))
			`.execute(connection);
			const table = live.rows[0];
			if (table === undefined)
				throw new Error(
					"The live case table is missing, so its fixed indexes cannot be built. Run the case-store migrations first.",
				);
			for (const index of FIXED_CASE_INDEXES) {
				const found = await sql<{
					valid: boolean;
					onCases: boolean;
					definition: string;
				}>`
					SELECT i.indisvalid AS valid, i.indrelid = ${table.oid}::oid AS "onCases",
						pg_get_indexdef(c.oid) AS definition
					FROM pg_class c
					JOIN pg_namespace n ON n.oid = c.relnamespace
					JOIN pg_index i ON i.indexrelid = c.oid
					WHERE n.nspname = ${table.schema} AND c.relname = ${index.name}
				`.execute(connection);
				const existing = found.rows[0];
				const target = sql.id(table.schema, index.name);
				if (existing !== undefined) {
					const ours =
						existing.onCases &&
						existing.definition.endsWith(` USING btree ${index.printed}`);
					if (ours && existing.valid) continue;
					if (!existing.onCases || (existing.valid && !ours))
						throw new Error(
							`The case index ${table.schema}.${index.name} is not the one Nova builds: ${existing.definition}. Look at who created it before removing it; Nova leaves it in place.`,
						);
					// A concurrent build that failed leaves its index invalid.
					await sql`DROP INDEX CONCURRENTLY ${target}`.execute(connection);
				}
				await sql`CREATE INDEX CONCURRENTLY ${sql.id(index.name)}
					ON ${sql.id(table.schema, "cases")} ${index.body}`.execute(
					connection,
				);
			}
		} finally {
			await sql`SELECT pg_advisory_unlock(${BUILD_LOCK})`.execute(connection);
		}
	});
}
