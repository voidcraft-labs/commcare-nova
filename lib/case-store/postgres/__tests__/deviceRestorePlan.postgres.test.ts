// lib/case-store/postgres/__tests__/deviceRestorePlan.postgres.test.ts
//
// The worker's restore read over the submitted-device overlay
// (`deviceCaseRead.ts::withSubmittedDeviceCases`), which shadows `cases` with
// the tenant's rows plus the device's own. The overlay is active for every
// read of a worker with no saved record (`RestoreScope.readOnlyWorkerProfile`)
// and after a submission. The plausible failure: Postgres materializes the
// shadowing CTE, and the restore's per-row read of each case scans the whole
// materialized tenant again, so a form opening costs restore size times tenant
// size; the same holds for the shadowing view of the case index rows. The
// plan of the statement the store really runs is measured here.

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
	databaseNamePrefix: "device_restore_plan_",
});

const APP = "device-plan-app";
const PROJECT = "device-plan-project";
const WORKER = "device-plan-worker";
const OWNED = 3000;
const OTHERS = 3000;

interface PlanNode {
	"Node Type": string;
	"Actual Rows"?: number;
	"Actual Loops"?: number;
	"Rows Removed by Filter"?: number;
	"CTE Name"?: string;
	Alias?: string;
	Plans?: PlanNode[];
}

/** Every row a node of the plan read, summed over its loops. */
function rowsRead(node: PlanNode): number {
	const own =
		((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) *
		(node["Actual Loops"] ?? 1);
	return (
		own +
		(node.Plans ?? []).reduce((total, child) => total + rowsRead(child), 0)
	);
}

/** The plan's nodes, indented, with how often each ran and what each read in
 * all. */
function planLines(node: PlanNode, out: string[] = [], depth = 0): string[] {
	out.push(
		`${"  ".repeat(depth)}${node["Node Type"]} ${node["CTE Name"] ?? ""} ${node.Alias ?? ""} loops=${node["Actual Loops"]} read=${
			((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) *
			(node["Actual Loops"] ?? 1)
		}`,
	);
	for (const child of node.Plans ?? []) planLines(child, out, depth + 1);
	return out;
}

it("reads a worker's restore over the device overlay in time that grows with the tenant, not with restore times tenant", {
	timeout: 120_000,
}, async () => {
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
		VALUES ($1, $2, $3, 'Plan', 'plan')`,
		[APP, WORKER, PROJECT],
	);
	await database.pool.query(
		`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		SELECT 'owned-' || n, $1, $2, $3, 'household', 'Owned', '{}'::jsonb
		FROM generate_series(1, $4::integer) AS n
		UNION ALL
		SELECT 'other-' || n, $1, $2, 'someone-else', 'household', 'Other', '{}'::jsonb
		FROM generate_series(1, $5::integer) AS n`,
		[APP, PROJECT, WORKER, OWNED, OTHERS],
	);
	// Each even-numbered case of the worker's is a child of the one before it,
	// and each other worker's case a child of another worker's, so the restore
	// closure's walks read real index rows.
	await database.pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		SELECT prefix || n, prefix || (n - 1), 'household', 'parent', 'child', 1
		FROM unnest(ARRAY['owned-', 'other-']) AS prefix,
			generate_series(2, $1::integer, 2) AS n`,
		[Math.min(OWNED, OTHERS)],
	);
	await database.pool.query("ANALYZE cases");
	await database.pool.query("ANALYZE case_indices");
	const store = new PostgresCaseStore({
		db,
		projectId: PROJECT,
		actorUserId: WORKER,
		ownerId: WORKER,
		sampleGenerator: new HeuristicCaseGenerator(),
	});

	const restored = await store.readDeviceCaseDatabase({
		appId: APP,
		restoreScope: {
			ownerIds: [WORKER],
			readOnlyWorkerProfile: {
				caseId: "worker-profile",
				workerId: WORKER,
				caseName: "Worker",
				properties: { hq_user_id: WORKER },
			},
		},
	});
	// The worker's cases and the projected profile record.
	expect(restored.rows).toHaveLength(OWNED + 1);

	const restoreRead = statements.filter(
		(statement) =>
			statement.sql.includes("__nova_device_case_metadata") &&
			statement.sql.includes('"owned"'),
	);
	expect(restoreRead).toHaveLength(1);
	const [statement] = restoreRead;
	const explained = await database.pool.query<{
		"QUERY PLAN": [{ Plan: PlanNode }];
	}>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.sql}`, [
		...statement.parameters,
	]);
	const plan = explained.rows[0]["QUERY PLAN"][0].Plan;
	const tenant = OWNED + OTHERS;
	// A linear read touches each tenant row a bounded number of times: the
	// overlay, the restore closure's passes and the read of each restored row.
	expect(rowsRead(plan), planLines(plan).join("\n")).toBeLessThan(40 * tenant);
});
