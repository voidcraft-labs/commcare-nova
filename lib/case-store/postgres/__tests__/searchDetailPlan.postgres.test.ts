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
	sql,
} from "kysely";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { type CaseType, calculatedColumn, type Uuid } from "@/lib/domain";
import {
	count,
	eq,
	ifExpr,
	literal,
	neq,
	prop,
	subcasePath,
	term,
} from "@/lib/domain/expression/builders";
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

function searchStore(db: Kysely<Database>) {
	return new PostgresCaseStore({
		db,
		projectId: PROJECT,
		actorUserId: WORKER,
		ownerId: WORKER,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

async function prepareSearch(db: Kysely<Database>) {
	await database.pool.query(
		`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES ($1, $2, $3, 'Plan', 'plan')`,
		[APP, WORKER, PROJECT],
	);
	const store = searchStore(db);
	await store.applySchemaChange({
		appId: APP,
		caseType: "household",
		caseTypeSchemas: SCHEMAS,
	});
	return store;
}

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
	const store = await prepareSearch(db);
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

it("shares a joined roster when Web Apps sorts Search results before paging", async () => {
	const db = database.db as Kysely<Database>;
	await prepareSearch(db);
	const total = 128;
	const limit = 4;
	await database.pool.query(
		`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		SELECT 'home-' || code, $1, $2, $3, 'household',
			CASE code WHEN '000' THEN 'Ada' WHEN '001' THEN 'Hidden' ELSE 'Home ' || code END,
			jsonb_build_object('code', code)
		FROM (SELECT lpad(n::text, 3, '0') AS code FROM generate_series(0, $4::integer) n) homes`,
		[APP, PROJECT, OTHER_OWNER, total],
	);
	// The server delivers descending codes. The list hides one hit and
	// sorts everyone except Ada together by the text of that full response.
	const codes = Array.from({ length: total - 1 }, (_, i) =>
		String(i + 2).padStart(3, "0"),
	);
	const roster = [
		...codes.toReversed().map((code) => `Home ${code}`),
		"Hidden",
		"Ada",
	].join("|");
	const visible = [...codes.map((code) => `home-${code}`), "home-000"];
	const name = prop("household", "case_name");
	const field = testUuid("web-search-roster");
	const expression = ifExpr(eq(name, literal("Ada")), term(literal("zzzz")), {
		kind: "call",
		fn: "join",
		args: [
			term(literal("|")),
			{
				kind: "project",
				of: { kind: "cases", source: "search-results", where: [] },
				value: name,
			},
		],
	});
	const resultSearchAnswers = new Map<Uuid, string | null>();
	const read = db.transaction().setIsolationLevel("repeatable read");
	await read.execute(async (tx) => {
		const store = searchStore(tx);
		// EXPLAIN can show the joined bytes computed once even as the
		// enclosing PL/pgSQL conversion walks them again for every match.
		await sql`set local track_functions = 'pl'`.execute(tx);
		async function conversions() {
			const result = await sql<{ calls: number }>`
				select coalesce(sum(calls), 0)::int as calls
				from pg_stat_xact_user_functions
				where funcid = 'public.nova_device_utf16_text(bytea)'::regprocedure
			`.execute(tx);
			return result.rows[0].calls;
		}
		// Check the counter before accepting zero conversions from a page.
		await sql`select public.nova_device_utf16_text(decode('0041', 'hex'))`.execute(
			tx,
		);
		let before = await conversions();
		expect(before).toBeGreaterThan(0);
		const measured = [];
		for (const offset of [0, total - limit]) {
			const page = await store.querySearchResults({
				appId: APP,
				caseType: "household",
				caseTypeSchemas: SCHEMAS,
				reading: SEARCH_READING,
				searchPopulation: {
					heldBy: { ownerIds: [WORKER] },
					request: {
						maximum: 500,
						order: [{ key: "code", type: "text", direction: "desc" }],
						readsHitOrder: true,
						resultCondition: neq(name, literal("Hidden")),
					},
				},
				calculated: [
					{
						...calculatedColumn(field, "Roster", expression),
						resultSearchAnswers,
					},
				],
				sort: [
					{
						kind: "expression",
						expression,
						resultColumnUuid: field,
						resultSearchAnswers,
						comparator: "text",
						direction: "asc",
						blanks: "first",
					},
					{
						kind: "expression",
						expression: term(prop("household", "case_id")),
						comparator: "text",
						direction: "asc",
						blanks: "first",
					},
				],
				limit,
				offset,
			});
			expect(page).toMatchObject({
				primaryCount: total + 1,
				totalRows: total,
				offset,
			});
			expect(
				page.rows.map((row) => [row.case_id, row.calculated[field]]),
			).toEqual(
				visible
					.slice(offset, offset + limit)
					.map((id) => [id, id === "home-000" ? "zzzz" : roster]),
			);
			const after = await conversions();
			measured.push({ offset, conversions: after - before });
			before = after;
		}
		// Allow a conversion for the sort and one per displayed row.
		const details = JSON.stringify({
			total,
			limit,
			units: roster.length,
			measured,
		});
		for (const page of measured)
			expect(page.conversions, details).toBeLessThanOrEqual(limit + 1);
	});
});
