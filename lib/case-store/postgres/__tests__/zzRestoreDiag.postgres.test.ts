// Temporary diagnostic: the plan and timing of a plain restore read.
import {
	type CompiledQuery,
	Kysely,
	PostgresDialect,
	type PostgresPool,
} from "kysely";
import { expect, it } from "vitest";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import { PostgresCaseStore } from "../store";

const database = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "restore_diag_",
});

it("prints the plain restore read's plan", { timeout: 60_000 }, async () => {
	const statements: CompiledQuery[] = [];
	const db = new Kysely<Database>({
		dialect: new PostgresDialect({
			pool: database.pool as unknown as PostgresPool,
		}),
		log: (event) => {
			if (event.level === "query") statements.push(event.query);
		},
	});
	await database.pool.query(
		`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES ('diag-app', 'w', 'diag-project', 'D', 'd')`,
	);
	await database.pool.query(
		`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		SELECT 'tie-' || md5(n::text), 'diag-app', 'diag-project', 'w', 'household', 'T', '{}'::jsonb
		FROM generate_series(1, 60) AS n`,
	);
	await database.pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		SELECT case_id, 'village-' || case_id, 'village', 'parent', 'child', 1 FROM cases`,
	);
	await database.pool.query("ANALYZE cases");
	const store = new PostgresCaseStore({
		db,
		projectId: "diag-project",
		actorUserId: "w",
		ownerId: "w",
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	const started = performance.now();
	const restored = await store.readDeviceCaseDatabase({
		appId: "diag-app",
		restoreScope: { ownerIds: ["w"] },
	});
	console.log(`read took ${performance.now() - started}ms`);
	expect(restored.rows).toHaveLength(60);
	for (const statement of statements.filter((s) => s.sql.includes('"live"'))) {
		const explained = await database.pool.query<{ "QUERY PLAN": string }>(
			`EXPLAIN (ANALYZE, SUMMARY) ${statement.sql}`,
			[...statement.parameters],
		);
		console.log(
			[statement.sql, ...explained.rows.map((row) => row["QUERY PLAN"])].join(
				"\n",
			),
		);
	}
});
