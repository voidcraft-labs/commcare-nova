// lib/case-store/postgres/__tests__/deviceRestorePlan.postgres.test.ts
//
// The worker's restore read, over the plain tables and over the
// submitted-device overlay (`deviceCaseRead.ts::withSubmittedDeviceCases`),
// which shadows `cases` with the tenant's rows plus the device's own. The
// overlay is active for every read of a worker with no saved record
// (`RestoreScope.readOnlyWorkerProfile`) and after a submission. The plausible
// failures: the restore closure walks an edge by scanning the edge table once
// per live case instead of looking the case's edges up by key (an OR across
// `case_id` and `ancestor_id` is no key either index serves); Postgres
// materializes the shadowing CTE, and the restore's per-row read of each case
// scans the whole materialized tenant again, so a form opening costs restore
// size times tenant size; the same holds for the shadowing view of the case
// index rows. Another: each lookup by key reads the device's own rows whole,
// so a device holding several hundred unsynced rows costs restore size times
// patch size. Another: a reader that joins the views by an equal key (a
// column read through the case's parent) reads a view whole for each row of
// its list. And the other way: a closure whose estimated cost crosses
// Postgres's JIT thresholds spends hundreds of milliseconds compiling a small
// restore. The plans of the statements the store really runs are measured
// here. And one that is not about time: a subquery built from the handle
// that declares the overlay declares it again, binding the patch once more
// for each subquery and, under `UNION ALL`, printing SQL Postgres refuses
// (`sql/statementDb.ts`). Every overlay statement here declares it once.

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
	anyRelationPath,
	count,
	eq,
	literal,
	prop,
	relationStep,
	subcasePath,
	term,
} from "@/lib/domain/expression/builders";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import { searchRelatedLiveScope } from "../../sql/compileRestoreScope";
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
	"Total Cost"?: number;
	"Plan Rows"?: number;
	"Actual Rows"?: number;
	"Actual Loops"?: number;
	"Rows Removed by Filter"?: number;
	"Rows Removed by Index Recheck"?: number;
	"Relation Name"?: string;
	"Shared Hit Blocks"?: number;
	"Shared Read Blocks"?: number;
	"CTE Name"?: string;
	"Function Name"?: string;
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

/** For each scan of the device patch's JSON that Postgres ran more than
 * once, the rows one run of it read. A keyed read of the overlay
 * (`deviceCaseRead.ts::DeviceCaseKeys`) scans only the rows under its key; a
 * read of the overlay's views scans the whole patch at each run. */
function repeatedPatchScans(node: PlanNode, out: number[] = []): number[] {
	if (
		node["Function Name"] === "jsonb_populate_recordset" &&
		(node["Actual Loops"] ?? 1) > 1
	)
		out.push(
			(node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0),
		);
	for (const child of node.Plans ?? []) repeatedPatchScans(child, out);
	return out;
}

/** The plan's nodes, indented, with how often each ran and what each read in
 * all. */
function planLines(node: PlanNode, out: string[] = [], depth = 0): string[] {
	out.push(
		`${"  ".repeat(depth)}${node["Node Type"]} ${node["CTE Name"] ?? ""} ${node.Alias ?? ""} loops=${node["Actual Loops"]} read=${
			((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) *
			(node["Actual Loops"] ?? 1)
		} estimated rows=${node["Plan Rows"]} cost=${node["Total Cost"]}`,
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

/** The statement declares the device's patch once: one `__nova_device_patch`
 * CTE, and none of the patch's JSON parameters bound twice. A subquery built
 * from the handle that declares the overlay would declare it again. */
function declaresThePatchOnce(statement: CompiledQuery) {
	expect(
		statement.sql.split('"__nova_device_patch" as materialized').length - 1,
		statement.sql,
	).toBe(1);
	const json = statement.parameters.filter(
		(parameter): parameter is string =>
			typeof parameter === "string" && parameter.length > 200,
	);
	expect(new Set(json).size, statement.sql).toBe(json.length);
}

/** The rows each overlay statement's plan read, with its plan and timing. */
async function overlayPlans(statements: readonly CompiledQuery[]) {
	const overlay = statements.filter((statement) =>
		statement.sql.includes("__nova_device_case_metadata"),
	);
	expect(overlay.length).toBeGreaterThan(0);
	for (const statement of overlay) declaresThePatchOnce(statement);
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

it("counts the cases related either way over the device overlay, as a column, a filter and a node test", {
	timeout: 120_000,
}, async () => {
	const { store, statements } = await seededTenant();
	const deviceCasePatch = await devicePatch(store);
	statements.length = 0;
	// Each case is the parent of the next or the child of the one before, so
	// it has one related case either way: a walk of `UNION ALL` arms.
	const related = count(anyRelationPath("parent", "household"));
	const RELATED = "related";
	const rows = await store.query({
		appId: APP,
		caseType: "household",
		reading: CASEDB_READING,
		caseTypeSchemas: SCHEMAS,
		restoreScope: { ownerIds: [WORKER] },
		deviceCasePatch,
		predicate: eq(related, literal(1)),
		datumNodeTest: eq(related, literal(1)),
		calculated: [{ uuid: RELATED, expression: related, deviceText: true }],
		sort: BY_NAME,
		offset: 0,
		limit: 10,
	});
	expect(rows.map((row) => [row.case_name, row.calculated[RELATED]])).toEqual(
		Array(10).fill(["Changed on the device", "1"]),
	);
	const overlay = statements.filter((statement) =>
		statement.sql.includes("__nova_device_case_metadata"),
	);
	expect(overlay.length).toBeGreaterThan(0);
	for (const statement of overlay) declaresThePatchOnce(statement);
});

it("reads the device's hold of a Search result's Details over the overlay with each closure hop looked up by key", {
	timeout: 120_000,
}, async () => {
	const { store, statements } = await seededTenant();
	const deviceCasePatch = await devicePatch(store);
	// The Search delivered someone else's cases; the worker's own restore,
	// read over the device's patch, answers whether the device holds each.
	const delivered = await store.readCaseDatabasePatch({
		appId: APP,
		caseIds: Array.from({ length: 100 }, (_, n) => `other-${n + 1}`),
	});
	statements.length = 0;
	const CHILDREN_COUNT = "children";
	const rows = await store.query({
		appId: APP,
		caseType: "household",
		reading: SEARCH_READING,
		caseTypeSchemas: SCHEMAS,
		caseIds: ["other-1"],
		deviceCasePatch,
		detailResultSnapshot: {
			...delivered,
			restoreScope: { ownerIds: [WORKER] },
		},
		calculated: [
			{
				uuid: CHILDREN_COUNT,
				expression: count(subcasePath("parent", "household")),
				deviceText: true,
			},
		],
	});
	expect(rows.map((row) => row.calculated[CHILDREN_COUNT])).toEqual(["1"]);
	const read = statements.filter((statement) =>
		statement.sql.includes("detail_result_cases"),
	);
	expect(read.length).toBeGreaterThan(0);
	for (const statement of read) {
		declaresThePatchOnce(statement);
		const explained = await database.pool.query<{
			"QUERY PLAN": [{ Plan: PlanNode; "Execution Time": number }];
		}>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.sql}`, [
			...statement.parameters,
		]);
		const [{ Plan: plan, "Execution Time": time }] =
			explained.rows[0]["QUERY PLAN"];
		const description = [`execution ${time} ms`, ...planLines(plan)].join("\n");
		// Each closure hop reads the case it names and that case's edges by
		// key: each run of a scan of the patch reads the few rows under one
		// key. Read through the overlay's views instead, each run reads the
		// whole patch, its 300 cases or their edges.
		const scans = repeatedPatchScans(plan);
		expect(scans.length, description).toBeGreaterThan(0);
		for (const rows of scans)
			expect(rows, description).toBeLessThan(PATCHED / 10);
		expect(rowsRead(plan), description).toBeLessThan(
			40 * (OWNED + OTHERS + PATCHED),
		);
	}
});

/** A tenant of `OWNED` cases of the worker's, each the child of a case of
 * someone else's (3,000 parent edges the restore walks up); every fifth also
 * the extension of a host it reaches up, and every second the host of an
 * extension case of someone else's, a tenth of them closed, which the restore
 * walks down to. Returns the store, every statement it runs and the number of
 * cases the worker's device holds. */
async function linkedTenant() {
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
		`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, status, properties)
		SELECT 'owned-' || n, $1, $2, $3, 'household', 'Owned', 'open', '{}'::jsonb
		FROM generate_series(1, $4::integer) AS n
		UNION ALL
		SELECT 'parent-' || n, $1, $2, 'someone-else', 'household', 'Parent', 'open', '{}'::jsonb
		FROM generate_series(1, $4::integer) AS n
		UNION ALL
		SELECT 'host-' || n, $1, $2, 'someone-else', 'household', 'Host', 'open', '{}'::jsonb
		FROM generate_series(5, $4::integer, 5) AS n
		UNION ALL
		SELECT 'extension-' || n, $1, $2, 'someone-else', 'household', 'Extension',
			CASE WHEN n % 10 = 0 THEN 'closed' ELSE 'open' END, '{}'::jsonb
		FROM generate_series(2, $4::integer, 2) AS n`,
		[APP, PROJECT, WORKER, OWNED],
	);
	await database.pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		SELECT 'owned-' || n, 'parent-' || n, 'household', 'parent', 'child', 1
		FROM generate_series(1, $1::integer) AS n
		UNION ALL
		SELECT 'owned-' || n, 'host-' || n, 'household', 'host', 'extension', 1
		FROM generate_series(5, $1::integer, 5) AS n
		UNION ALL
		SELECT 'extension-' || n, 'owned-' || n, 'household', 'host', 'extension', 1
		FROM generate_series(2, $1::integer, 2) AS n`,
		[OWNED],
	);
	await database.pool.query("ANALYZE cases");
	await database.pool.query("ANALYZE case_indices");
	const held =
		2 * OWNED +
		Math.floor(OWNED / 5) +
		Math.floor(OWNED / 2) -
		Math.floor(OWNED / 10);
	return { store, statements, held };
}

/** Each statement's plan, the rows it read, and whether Postgres compiled it
 * with JIT. */
async function plans(statements: readonly CompiledQuery[]) {
	expect(statements.length).toBeGreaterThan(0);
	return Promise.all(
		statements.map(async (statement) => {
			const explained = await database.pool.query<{
				"QUERY PLAN": [
					{ Plan: PlanNode; "Execution Time": number; JIT?: unknown },
				];
			}>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.sql}`, [
				...statement.parameters,
			]);
			const [{ Plan: plan, "Execution Time": time, JIT: jit }] =
				explained.rows[0]["QUERY PLAN"];
			return {
				read: rowsRead(plan),
				jit: jit !== undefined,
				description: [
					`execution ${time} ms, estimated cost ${plan["Total Cost"]}, JIT ${jit === undefined ? "not used" : JSON.stringify(jit)}`,
					...planLines(plan),
				].join("\n"),
			};
		}),
	);
}

it("reads a worker's restore over the plain tables with each closure hop looked up by key", {
	timeout: 120_000,
}, async () => {
	const { store, statements, held } = await linkedTenant();
	const restored = await store.readDeviceCaseDatabase({
		appId: APP,
		restoreScope: { ownerIds: [WORKER] },
	});
	expect(restored.rows).toHaveLength(held);

	const closureReads = statements.filter((statement) =>
		statement.sql.includes('"live"'),
	);
	expect(closureReads).toHaveLength(1);
	const tenant = 2 * OWNED + Math.floor(OWNED / 5) + Math.floor(OWNED / 2);
	// Each hop of the closure reads the edges of one case by key, so the
	// statement touches each tenant row a bounded number of times. A walk
	// that scans the edge table once per live case reads tenant times edges.
	for (const plan of await plans(closureReads))
		expect(plan.read, plan.description).toBeLessThan(40 * tenant);
});

/** One household holding `OWNED` members of `relationship`, every case
 * owned by `owner`: the edge table's `ancestor_id` then holds one value, so
 * Postgres estimates that a lookup by it returns every edge. Returns the
 * store and every statement it runs. */
async function hubTenant(relationship: "child" | "extension", owner: string) {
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
		SELECT 'hub', $1, $2, $3, 'household', 'Hub', '{}'::jsonb
		UNION ALL
		SELECT 'member-' || n, $1, $2, $3, 'household', 'Member', '{}'::jsonb
		FROM generate_series(1, $4::integer) AS n`,
		[APP, PROJECT, owner, OWNED],
	);
	await database.pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		SELECT 'member-' || n, 'hub', 'household', 'parent', $2, 1
		FROM generate_series(1, $1::integer) AS n`,
		[OWNED, relationship],
	);
	await database.pool.query("ANALYZE cases");
	await database.pool.query("ANALYZE case_indices");
	return { db, store, statements };
}

for (const relationship of ["child", "extension"] as const) {
	it(`reads the restore of a worker who owns a household and its ${OWNED} ${relationship === "child" ? "children" : "extensions"} with each closure hop looked up by key`, {
		timeout: 120_000,
	}, async () => {
		const { store, statements } = await hubTenant(relationship, WORKER);
		const restored = await store.readDeviceCaseDatabase({
			appId: APP,
			restoreScope: { ownerIds: [WORKER] },
		});
		expect(restored.rows).toHaveLength(OWNED + 1);
		const closureReads = statements.filter((statement) =>
			statement.sql.includes('"live"'),
		);
		expect(closureReads).toHaveLength(1);
		// A walk that scans the edge table once per live case reads
		// `OWNED` squared rows.
		for (const plan of await plans(closureReads)) {
			expect(plan.read, plan.description).toBeLessThan(40 * (OWNED + 1));
			expect(plan.jit, plan.description).toBe(false);
		}
	});
}

it("avoids scanning a household's extensions per unrelated case in a small round", {
	timeout: 120_000,
}, async () => {
	const { store, statements } = await hubTenant("extension", "someone-else");
	const seeds = Array.from({ length: 8 }, (_, n) => `seed-${n}`);
	await database.pool.query(
		`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		SELECT id, $1, $2, $3, 'household', 'Seed', '{}'::jsonb
		FROM unnest($4::text[]) AS id`,
		[APP, PROJECT, WORKER, seeds],
	);
	await database.pool.query("ANALYZE cases");
	const restored = await store.readDeviceCaseDatabase({
		appId: APP,
		restoreScope: { ownerIds: [WORKER] },
	});
	expect(restored.rows.map((row) => row.case_id).sort()).toEqual(seeds);
	const reads = statements.filter((query) => query.sql.includes('"live"'));
	expect(reads).toHaveLength(1);
	const result = await bufferedPlan(reads[0]);
	// All edges point to the same host. A scan for each seed would read
	// eight households. One seed scan, one pass over the edges and one
	// pass through a join can each read the household once.
	expect(result.read, result.description).toBeLessThan(4 * OWNED);
	expect(result.jit, result.description).toBe(false);
});

it("reads the cases related to a Search's results with each closure hop looked up by key", {
	timeout: 120_000,
}, async () => {
	const { db } = await hubTenant("child", "someone-else");
	const seeds = [
		"hub",
		...Array.from({ length: OWNED }, (_, n) => `member-${n + 1}`),
	];
	const { creator, holds } = searchRelatedLiveScope(
		db,
		{ appId: APP, projectId: PROJECT },
		seeds,
	);
	const compiled = creator
		.selectFrom("cases as c")
		.select("c.case_id")
		.where("c.app_id", "=", APP)
		.where("c.project_id", "=", PROJECT)
		.where(holds("c"))
		.compile();
	const related = await db.executeQuery(compiled);
	expect(related.rows).toHaveLength(OWNED + 1);
	for (const plan of await plans([compiled]))
		expect(plan.read, plan.description).toBeLessThan(40 * (OWNED + 1));
});

it("plans a small restore under Postgres's JIT thresholds", {
	timeout: 120_000,
}, async () => {
	// JIT compiles a statement whose estimated cost crosses
	// `jit_above_cost`; for a small restore that costs hundreds of
	// milliseconds the read itself does not. The edge rows of a new tenant
	// carry no statistics yet, which is when the estimates are poorest.
	const {
		rows: [settings],
	} = await database.pool.query<{ available: boolean; jit: string }>(
		"SELECT pg_jit_available() AS available, current_setting('jit') AS jit",
	);
	expect(settings, "the test database compiles with JIT").toEqual({
		available: true,
		jit: "on",
	});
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
		SELECT 'small-' || md5(n::text), $1, $2, $3, 'household', 'Small', '{}'::jsonb
		FROM generate_series(1, 60) AS n`,
		[APP, PROJECT, WORKER],
	);
	await database.pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		SELECT case_id, 'village-' || case_id, 'village', 'parent', 'child', 1 FROM cases`,
	);
	await database.pool.query("ANALYZE cases");
	const store = new PostgresCaseStore({
		db,
		projectId: PROJECT,
		actorUserId: WORKER,
		ownerId: WORKER,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	const restored = await store.readDeviceCaseDatabase({
		appId: APP,
		restoreScope: { ownerIds: [WORKER] },
	});
	expect(restored.rows).toHaveLength(60);
	const closureReads = statements.filter((statement) =>
		statement.sql.includes('"live"'),
	);
	expect(closureReads).toHaveLength(1);
	for (const plan of await plans(closureReads))
		expect(plan.jit, plan.description).toBe(false);
});

/** The worker owns only the last of `length` cases. With `household`, the
 * tenant also holds someone else's household and that many members. */
async function linkCases(length: number, household = 0) {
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
		SELECT 'link-' || n, $1, $2, CASE WHEN n = $4 THEN $3 ELSE 'someone-else' END,
			'household', 'Link', '{}'::jsonb
		FROM generate_series(1, $4::integer) AS n
		UNION ALL
		SELECT 'household', $1, $2, 'someone-else', 'household', 'Household', '{}'::jsonb
		WHERE $5::integer > 0
		UNION ALL
		SELECT 'member-' || n, $1, $2, 'someone-else', 'household', 'Member', '{}'::jsonb
		FROM generate_series(1, $5::integer) AS n`,
		[APP, PROJECT, WORKER, length, household],
	);
	return { store, statements };
}

/** Each case is a member of the one before it, so the restore closure
 * reaches the whole chain one case a round. */
async function chainTenant(
	length: number,
	relationship: "child" | "extension",
	household = 0,
) {
	const tenant = await linkCases(length, household);
	await database.pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		SELECT 'link-' || n, 'link-' || (n - 1), 'household', 'parent', $2, 1
		FROM generate_series(2, $1::integer) AS n
		UNION ALL
		SELECT 'member-' || n, 'household', 'household', 'parent', 'child', 1
		FROM generate_series(1, $3::integer) AS n`,
		[length, relationship, household],
	);
	await database.pool.query("ANALYZE cases");
	await database.pool.query("ANALYZE case_indices");
	return tenant;
}

/** The plan of `statement` run with a fixed `work_mem`, so what it writes to
 * temporary files does not depend on the server's setting: the rows it read
 * and the blocks it wrote. With `withoutIndex`, that index is dropped for the
 * run alone, inside a transaction that is rolled back. */
async function bufferedPlan(statement: CompiledQuery, withoutIndex?: string) {
	const client = await database.pool.connect();
	try {
		await client.query("BEGIN");
		await client.query("SET LOCAL work_mem = '4MB'");
		if (withoutIndex !== undefined)
			await client.query(`DROP INDEX ${withoutIndex}`);
		const explained = await client.query<{
			"QUERY PLAN": [
				{
					Plan: PlanNode & { "Temp Written Blocks"?: number };
					"Execution Time": number;
					JIT?: unknown;
				},
			];
		}>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.sql}`, [
			...statement.parameters,
		]);
		const [{ Plan: plan, "Execution Time": time, JIT: jit }] =
			explained.rows[0]["QUERY PLAN"];
		return {
			plan,
			time,
			jit: jit !== undefined,
			read: rowsRead(plan),
			tempWritten: plan["Temp Written Blocks"] ?? 0,
			description: [
				`execution ${time} ms, temp blocks written ${plan["Temp Written Blocks"]}`,
				...planLines(plan),
			].join("\n"),
		};
	} finally {
		await client.query("ROLLBACK");
		client.release();
	}
}

const CHAIN = 3000;

for (const relationship of ["child", "extension"] as const) {
	it(`reads the restore of a worker who owns the end of a chain of ${CHAIN} ${relationship === "child" ? "children" : "extensions"} in work that grows with the chain`, {
		timeout: 120_000,
	}, async () => {
		const { store, statements } = await chainTenant(CHAIN, relationship);
		const restored = await store.readDeviceCaseDatabase({
			appId: APP,
			restoreScope: { ownerIds: [WORKER] },
		});
		expect(restored.rows).toHaveLength(CHAIN);
		const [closure, ...others] = statements.filter((statement) =>
			statement.sql.includes('"live"'),
		);
		expect(others).toEqual([]);
		// The walk takes one round per case, and each round passes its case
		// through a few dozen steps of the plan. A walk that carries every case
		// it reached into each round's row holds the chain's length squared, and
		// writes it to temporary files; one that reads the edge table once a
		// round reads the chain's length squared (9 million rows).
		const plan = await bufferedPlan(closure);
		expect(plan.read, plan.description).toBeLessThan(100 * CHAIN);
		expect(plan.tempWritten, plan.description).toBe(0);
	});
}

for (const length of [60, 300]) {
	it(`bounds restore reads for a ${length}-case chain beside another worker's large household`, {
		timeout: 120_000,
	}, async () => {
		const household = 3000;
		const { store, statements } = await chainTenant(length, "child", household);
		const restored = await store.readDeviceCaseDatabase({
			appId: APP,
			restoreScope: { ownerIds: [WORKER] },
		});
		expect(restored.rows.map((row) => row.case_id).sort()).toEqual(
			Array.from({ length }, (_, i) => `link-${i + 1}`).sort(),
		);
		const [closure, ...others] = statements.filter((statement) =>
			statement.sql.includes('"live"'),
		);
		expect(others).toEqual([]);
		const bound = 40 * (length + household + 1);
		const keyed = await bufferedPlan(closure);
		expect(keyed.read, keyed.description).toBeLessThan(bound);
		// With 300 distinct chain keys Postgres can still use the general
		// ancestor index. With 60, the household accounts for nearly every
		// edge. Only the extension index avoids a full scan every round.
		if (length === 60) {
			const unkeyed = await bufferedPlan(
				closure,
				"public.case_indices_extension_host_idx",
			);
			expect(unkeyed.read, unkeyed.description).toBeGreaterThan(bound);
		}
	});
}

/** A worktable scan runs once a round. An edge scan may run once a round
 * or once per case. Postgres rounds per-loop row counts, so report the
 * approximate total alongside the actual buffer traffic of each scan. */
function restoreScans(plan: PlanNode, description: string): string {
	const rounds: string[] = [];
	const scans: string[] = [];
	function visit(node: PlanNode) {
		const loops = node["Actual Loops"];
		if (node["Node Type"] === "WorkTable Scan")
			rounds.push(`${node["CTE Name"]}=${loops}`);
		if (node["Relation Name"] === "case_indices") {
			const perLoop =
				(node["Actual Rows"] ?? 0) +
				(node["Rows Removed by Filter"] ?? 0) +
				(node["Rows Removed by Index Recheck"] ?? 0);
			const blocks =
				(node["Shared Hit Blocks"] ?? 0) + (node["Shared Read Blocks"] ?? 0);
			scans.push(
				`${node.Alias}=${node["Node Type"]} loops=${loops} rows/loop~${perLoop} rows~${Math.round(perLoop * (loops ?? 0))} blocks=${blocks}`,
			);
		}
		for (const child of node.Plans ?? []) visit(child);
	}
	visit(plan);
	expect(rounds, description).toHaveLength(2);
	expect(scans.length, description).toBeGreaterThan(0);
	return [...rounds, ...scans].join(" | ");
}

for (const edges of [1000, 2000, 3000, 5000]) {
	it(`measures restore rounds over ${edges} edges with the same worker and restored cases`, {
		timeout: 120_000,
	}, async () => {
		// Five extra edges test the boundary on every read. A live host must
		// leave another owner's child out. Its extensions in two other apps
		// (one in this Project) belong to the worker. Neither seeding them
		// nor walking to them may relay liveness back to that child.
		const links = edges - 5;
		const { store, statements } = await linkCases(links + 1);
		const expected = Array.from(
			{ length: links + 1 },
			(_, n) => `link-${n + 1}`,
		).sort();
		const { pool } = database;
		await pool.query(
			`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
			VALUES ('sibling', $1, $2, 'Sibling', 'sibling'),
				('outside', $1, 'other-project', 'Outside', 'outside')`,
			[WORKER, PROJECT],
		);
		await pool.query(
			`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
			VALUES ('hidden', $1, $2, 'someone-else', 'household', 'Hidden', '{}'),
				('near', 'sibling', $2, $3, 'household', 'Near', '{}'),
				('far', 'outside', 'other-project', $3, 'household', 'Far', '{}')`,
			[APP, PROJECT, WORKER],
		);
		await pool.query("ANALYZE cases");
		const half = Math.floor(links / 2);
		for (const { shape, fan, extensions } of [
			{ shape: "wide", fan: links, extensions: links },
			{ shape: "deep-extensions", fan: 0, extensions: links },
			{ shape: "deep-children", fan: 0, extensions: 0 },
			{ shape: "mixed", fan: half, extensions: half },
		]) {
			// A fresh heap and indexes for each shape in this test's database.
			// The first fan links share a host, the rest form a chain whose
			// last member is the worker's only case in the tenant.
			await pool.query("TRUNCATE case_indices");
			const inserted = await pool.query(
				`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
				SELECT 'link-' || (n + 1), 'link-' || CASE WHEN n <= $2 THEN 1 ELSE n END,
					'household', 'parent', CASE WHEN n <= $3 THEN 'extension' ELSE 'child' END, 1
				FROM generate_series(1, $1::integer) AS n
				UNION ALL VALUES
					('hidden', 'link-1', 'household', 'parent', 'child', 1),
					('near', 'link-1', 'household', 'host', 'extension', 1),
					('far', 'link-1', 'household', 'host', 'extension', 1),
					('near', 'hidden', 'household', 'parent', 'child', 1),
					('far', 'hidden', 'household', 'parent', 'child', 1)`,
				[links, fan, extensions],
			);
			expect(inserted.rowCount).toBe(edges);
			await pool.query("ANALYZE case_indices");
			statements.length = 0;
			const restored = await store.readDeviceCaseDatabase({
				appId: APP,
				restoreScope: { ownerIds: [WORKER] },
			});
			const ids = restored.rows.map((row) => row.case_id).sort();
			expect(ids, shape).toEqual(expected);
			expect(restored.indices, shape).toHaveLength(links);
			const reads = statements.filter((query) => query.sql.includes('"live"'));
			expect(reads, shape).toHaveLength(1);
			const result = await bufferedPlan(reads[0]);
			const diagnostics = [
				`Restore with ${edges} links (${shape}), ${restored.rows.length} cases in ${result.time} ms`,
				restoreScans(result.plan, result.description),
				result.description,
			].join("\n");
			// A scan once or twice on a wide restore is fine. Repeating that
			// scan for every round of the 2,000-edge extension chain read
			// 3,992,000 rows on each of its three edge scans alone.
			expect(result.read, diagnostics).toBeLessThan(100 * edges);
			expect(result.jit, diagnostics).toBe(false);
		}
	});
}
