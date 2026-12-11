// lib/case-store/postgres/__tests__/deviceRestorePlan.postgres.test.ts
//
// The worker's restore read over the submitted-device overlay
// (`deviceCaseRead.ts::withSubmittedDeviceCases`), which shadows `cases` with
// the tenant's rows plus the device's own. The overlay is active for every
// read of a worker with no saved record (`RestoreScope.readOnlyWorkerProfile`)
// and after a submission. The plausible failure: Postgres materializes the
// shadowing CTE, and the restore's per-row read of each case scans the whole
// materialized tenant again, so a form opening costs restore size times tenant
// size; the same holds for the shadowing view of the case index rows. A
// second: each lookup by key reads the device's own rows whole, so a device
// holding several hundred unsynced rows costs restore size times patch size.
// A third: a reader that joins the views by an equal key (a column read
// through the case's parent) reads a view whole for each row of its list. The
// plans of the statements the store really runs are measured here.

import {
	type CompiledQuery,
	Kysely,
	PostgresDialect,
	type PostgresPool,
} from "kysely";
import { expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import {
	ancestorPath,
	prop,
	relationStep,
	term,
} from "@/lib/domain/expression/builders";
import { CASEDB_READING } from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import { buildCaseTypeMap, type QueryArgs, type SortKey } from "../../store";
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

// Each even-numbered case is a child of the one before it, of its own type.
const HOUSEHOLD: CaseType = {
	name: "household",
	parent_type: "household",
	properties: [{ name: "code", label: proseText("code"), data_type: "text" }],
};
const SCHEMAS = buildCaseTypeMap(buildSimpleBlueprint([HOUSEHOLD], APP));
const BY_NAME: SortKey[] = [
	{
		kind: "expression",
		expression: term(prop("household", "case_name")),
		comparator: "text",
		direction: "asc",
		blanks: "last",
	},
];

/** A tenant of `OWNED` cases of the worker's and `OTHERS` of someone else's,
 * each even-numbered case a child of the one before it, so the restore
 * closure's walks read real index rows. Returns the store and every
 * statement it runs. */
async function seededTenant() {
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
	const store = new PostgresCaseStore({
		db,
		projectId: PROJECT,
		actorUserId: WORKER,
		ownerId: WORKER,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	await store.applySchemaChange({
		appId: APP,
		caseType: "household",
		caseTypeSchemas: SCHEMAS,
	});
	await database.pool.query(
		`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		SELECT 'owned-' || n, $1, $2, $3, 'household', 'Owned', '{}'::jsonb
		FROM generate_series(1, $4::integer) AS n
		UNION ALL
		SELECT 'other-' || n, $1, $2, 'someone-else', 'household', 'Other', '{}'::jsonb
		FROM generate_series(1, $5::integer) AS n`,
		[APP, PROJECT, WORKER, OWNED, OTHERS],
	);
	await database.pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		SELECT prefix || n, prefix || (n - 1), 'household', 'parent', 'child', 1
		FROM unnest(ARRAY['owned-', 'other-']) AS prefix,
			generate_series(2, $1::integer, 2) AS n`,
		[Math.min(OWNED, OTHERS)],
	);
	await database.pool.query("ANALYZE cases");
	await database.pool.query("ANALYZE case_indices");
	return { store, statements };
}

/** The rows each overlay statement's plan read, with its plan and timing. */
async function overlayPlans(statements: readonly CompiledQuery[]) {
	const overlay = statements.filter((statement) =>
		statement.sql.includes("__nova_device_case_metadata"),
	);
	expect(overlay.length).toBeGreaterThan(0);
	return Promise.all(
		overlay.map(async (statement) => {
			const explained = await database.pool.query<{
				"QUERY PLAN": [{ Plan: PlanNode; "Execution Time": number }];
			}>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.sql}`, [
				...statement.parameters,
			]);
			const [{ Plan: plan, "Execution Time": time }] =
				explained.rows[0]["QUERY PLAN"];
			return {
				read: rowsRead(plan),
				description: [`execution ${time} ms`, ...planLines(plan)].join("\n"),
			};
		}),
	);
}

/** A device that changed `PATCHED` of the worker's cases before syncing:
 * their rows and index rows, as a submission's receipt carries them. */
async function devicePatch(
	store: PostgresCaseStore,
): Promise<NonNullable<QueryArgs["deviceCasePatch"]>> {
	const patch = await store.readCaseDatabasePatch({
		appId: APP,
		caseIds: Array.from({ length: PATCHED }, (_, n) => `owned-${n + 1}`),
	});
	expect(patch.rows).toHaveLength(PATCHED);
	expect(patch.indices.length).toBeGreaterThanOrEqual(PATCHED / 2);
	return {
		...patch,
		rows: patch.rows.map((row) => ({
			...row,
			case_name: "Changed on the device",
		})),
	};
}

const PATCHED = 300;

it("reads a worker's restore over the device overlay in time that grows with the tenant, not with restore times tenant", {
	timeout: 120_000,
}, async () => {
	const { store, statements } = await seededTenant();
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
	const [plan] = await overlayPlans(restoreRead);
	const tenant = OWNED + OTHERS;
	// A linear read touches each tenant row a bounded number of times: the
	// overlay, the restore closure's passes and the read of each restored row.
	expect(plan.read, plan.description).toBeLessThan(40 * tenant);
});

it("reads a list over a device holding several hundred unsynced rows in time that grows with the tenant and the patch, not with their product", {
	timeout: 120_000,
}, async () => {
	const { store, statements } = await seededTenant();
	const deviceCasePatch = await devicePatch(store);
	statements.length = 0;
	const rows = await store.query({
		appId: APP,
		caseType: "household",
		reading: CASEDB_READING,
		caseTypeSchemas: SCHEMAS,
		restoreScope: { ownerIds: [WORKER] },
		deviceCasePatch,
		sort: BY_NAME,
		offset: 0,
		limit: 10,
	});
	expect(rows.map((row) => row.case_name)).toEqual(
		Array(10).fill("Changed on the device"),
	);
	const bound = 40 * (OWNED + OTHERS + PATCHED);
	for (const plan of await overlayPlans(statements))
		expect(plan.read, plan.description).toBeLessThan(bound);
});

it("reads a column through each case's parent over the device overlay in time that grows with the tenant and the patch", {
	timeout: 120_000,
}, async () => {
	const { store, statements } = await seededTenant();
	const deviceCasePatch = await devicePatch(store);
	statements.length = 0;
	const PARENT_NAME = "parent-name";
	const rows = await store.query({
		appId: APP,
		caseType: "household",
		reading: CASEDB_READING,
		caseTypeSchemas: SCHEMAS,
		restoreScope: { ownerIds: [WORKER] },
		deviceCasePatch,
		related: [
			{
				uuid: PARENT_NAME,
				expression: term(
					prop(
						"household",
						"case_name",
						ancestorPath(relationStep("parent", "household")),
					),
				),
			},
		],
		sort: [
			{
				kind: "expression",
				expression: term(
					prop(
						"household",
						"case_name",
						ancestorPath(relationStep("parent", "household")),
					),
				),
				comparator: "text",
				direction: "asc",
				blanks: "last",
			},
		],
		offset: 0,
		limit: 10,
	});
	// The parents the patch holds carry the device's name, which sorts first.
	expect(rows.map((row) => row.calculated[PARENT_NAME])).toEqual(
		Array(10).fill("Changed on the device"),
	);
	const bound = 40 * (OWNED + OTHERS + PATCHED);
	for (const plan of await overlayPlans(statements))
		expect(plan.read, plan.description).toBeLessThan(bound);
});
