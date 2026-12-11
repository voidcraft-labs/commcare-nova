// lib/case-store/postgres/__tests__/searchDetailPlan.postgres.test.ts
//
// The Details of a case a Search returned, read over the cases that Search
// delivered (`store.ts::withDetailPopulation`). Every relation a calculation
// walks from the selected case keeps only the cases the Search delivered
// (`store.ts::buildCaseSelect`, `onlyDeliveredCases`), tested on each row the
// walk reaches. The plausible failures: that test reads the whole list of
// delivered IDs again for each row it keeps or drops, or a hop joins the
// delivered cases, which carry no index, and reads all of them for each edge
// (`compileRelationPath.ts::keyedHops`). Either way a Details tab over a
// Search that delivered thousands of cases costs delivered cases times rows
// walked. The plan of the statement the store really runs is measured.
//
// The Search delivered cases another worker owns, as a Search usually does,
// so the worker's own restore is empty and the measurement is the delivered
// walk's alone. The restore closure over the worker's own cases
// (`compileRestoreScope.ts`) is another statement part with its own cost.

import {
	type CompiledQuery,
	Kysely,
	PostgresDialect,
	type PostgresPool,
} from "kysely";
import { expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import { count, subcasePath } from "@/lib/domain/expression/builders";
import { SEARCH_READING } from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import { buildCaseTypeMap } from "../../store";
import { PostgresCaseStore } from "../store";

const database = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "search_detail_plan_",
});

const APP = "search-detail-app";
const PROJECT = "search-detail-project";
const WORKER = "search-detail-worker";
/** Owns every case the Search delivers; the worker owns none of them. */
const OTHER_OWNER = "search-detail-other-owner";
const CHILDREN = 3000;

interface PlanNode {
	"Node Type": string;
	"Actual Rows"?: number;
	"Actual Loops"?: number;
	"Rows Removed by Filter"?: number;
	Alias?: string;
	"Function Name"?: string;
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

function planLines(node: PlanNode, out: string[] = [], depth = 0): string[] {
	out.push(
		`${"  ".repeat(depth)}${node["Node Type"]} ${node["Function Name"] ?? ""} ${node.Alias ?? ""} loops=${node["Actual Loops"]} read=${
			((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) *
			(node["Actual Loops"] ?? 1)
		}`,
	);
	for (const child of node.Plans ?? []) planLines(child, out, depth + 1);
	return out;
}

const HOUSEHOLD: CaseType = {
	name: "household",
	parent_type: "household",
	properties: [{ name: "code", label: proseText("code"), data_type: "text" }],
};
const SCHEMAS = buildCaseTypeMap(buildSimpleBlueprint([HOUSEHOLD], APP));

it("reads a Search result's Details in time that grows with the delivered cases, not with delivered cases times rows walked", {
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
	// One household with CHILDREN children, every one of them delivered.
	await database.pool.query(
		`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		SELECT 'hub', $1, $2, $3, 'household', 'Hub', '{}'::jsonb
		UNION ALL
		SELECT 'child-' || n, $1, $2, $3, 'household', 'Child', '{}'::jsonb
		FROM generate_series(1, $4::integer) AS n`,
		[APP, PROJECT, OTHER_OWNER, CHILDREN],
	);
	await database.pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		SELECT 'child-' || n, 'hub', 'household', 'parent', 'child', 1
		FROM generate_series(1, $1::integer) AS n`,
		[CHILDREN],
	);
	await database.pool.query("ANALYZE cases");
	await database.pool.query("ANALYZE case_indices");
	const delivered = await store.readCaseDatabasePatch({
		appId: APP,
		caseIds: [
			"hub",
			...Array.from({ length: CHILDREN }, (_, n) => `child-${n + 1}`),
		],
	});
	expect(delivered.rows).toHaveLength(CHILDREN + 1);
	statements.length = 0;
	const CHILD_COUNT = "child-count";
	const rows = await store.query({
		appId: APP,
		caseType: "household",
		reading: SEARCH_READING,
		caseTypeSchemas: SCHEMAS,
		caseIds: ["hub"],
		detailResultSnapshot: {
			...delivered,
			restoreScope: { ownerIds: [WORKER] },
		},
		calculated: [
			{
				uuid: CHILD_COUNT,
				expression: count(subcasePath("parent", "household")),
				deviceText: true,
			},
		],
	});
	expect(rows.map((row) => row.calculated[CHILD_COUNT])).toEqual([
		String(CHILDREN),
	]);
	const read = statements.filter((statement) =>
		statement.sql.includes("detail_result_cases"),
	);
	expect(read.length).toBeGreaterThan(0);
	for (const statement of read) {
		const explained = await database.pool.query<{
			"QUERY PLAN": [{ Plan: PlanNode; "Execution Time": number }];
		}>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.sql}`, [
			...statement.parameters,
		]);
		const [{ Plan: plan, "Execution Time": time }] =
			explained.rows[0]["QUERY PLAN"];
		// A linear read touches each delivered case and each walked row a
		// bounded number of times; a test of each walked row against every
		// delivered ID reads CHILDREN times as many.
		expect(
			rowsRead(plan),
			[`execution ${time} ms`, ...planLines(plan)].join("\n"),
		).toBeLessThan(40 * CHILDREN);
	}
});
