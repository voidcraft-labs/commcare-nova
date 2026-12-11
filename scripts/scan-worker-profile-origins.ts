import "./lib/loadEnv";
import { Command } from "commander";
import { sql } from "kysely";
import {
	closeCaseStoreDatabase,
	getCaseStoreDatabase,
} from "@/lib/case-store/postgres/connection";
import { runMain } from "./lib/main";
import { targetProdDb } from "./lib/prodDb";

const { prod } = new Command()
	.description(
		"Count worker case histories before the profile origin migration.",
	)
	.option("--prod", "read production using the operator identity")
	.parse()
	.opts<{ prod?: boolean }>();

if (prod) targetProdDb();

runMain(async () => {
	try {
		const db = await getCaseStoreDatabase();
		const report = await db
			.transaction()
			.setAccessMode("read only")
			.execute(async (tx) => {
				const result = await sql<{
					records: string;
					migration_candidates: string;
					legacy_without_external_id: string;
					with_different_external_id: string;
					duplicate_device_keys: string;
				}>`
				WITH workers AS (
					SELECT app_id, project_id, external_id,
						CASE WHEN jsonb_typeof(properties->'hq_user_id') = 'string'
							THEN nullif(properties->>'hq_user_id', '') END AS worker_id
					FROM cases WHERE case_type = 'commcare-user'
				), duplicates AS (
					SELECT 1 FROM workers WHERE worker_id IS NOT NULL
					GROUP BY app_id, project_id, worker_id HAVING count(*) > 1
				)
				SELECT count(*) AS records,
					count(worker_id) AS migration_candidates,
					count(*) FILTER (WHERE worker_id IS NOT NULL AND external_id IS NULL) AS legacy_without_external_id,
					count(*) FILTER (WHERE worker_id IS NOT NULL AND external_id <> worker_id) AS with_different_external_id,
					(SELECT count(*) FROM duplicates) AS duplicate_device_keys
				FROM workers
			`.execute(tx);
				return result.rows[0];
			});
		console.log(JSON.stringify(report));
	} finally {
		await closeCaseStoreDatabase();
	}
});
