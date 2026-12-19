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
	arith,
	coalesce,
	concat,
	count,
	dateCoerce,
	datetimeCoerce,
	datetimeLiteral,
	eq,
	formatDate,
	gt,
	ifExpr,
	isIn,
	literal,
	neq,
	prop,
	subcasePath,
	switchCase,
	switchExpr,
	term,
} from "@/lib/domain/expression/builders";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import { buildCaseTypeMap, type QueryArgs } from "../../store";
import { SORTED_ROWS } from "../sortKeys";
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
	properties: [
		{ name: "code", label: proseText("code"), data_type: "text" },
		{ name: "note", label: proseText("Note"), data_type: "text" },
	],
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

function recordQueries() {
	const statements: CompiledQuery[] = [];
	const db = new Kysely<Database>({
		dialect: new PostgresDialect({
			pool: database.pool as unknown as PostgresPool,
		}),
		log: (event) => {
			if (event.level === "query") statements.push(event.query);
		},
	});
	return { db, statements };
}

it("reads a Search result's Details in time that grows with the delivered cases, not with delivered cases times rows walked", {
	timeout: 120_000,
}, async () => {
	const { db, statements } = recordQueries();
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

async function webRoster(
	db: Kysely<Database>,
	total: number,
	limit: number,
	prefix = "Home ",
) {
	await prepareSearch(db);
	await database.pool.query(
		`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		SELECT 'home-' || code, $1, $2, $3, 'household',
			CASE code WHEN '000' THEN 'Ada' WHEN '001' THEN 'Hidden' ELSE $5::text || code END,
			jsonb_build_object('code', code)
		FROM (SELECT lpad(n::text, 3, '0') AS code FROM generate_series(0, $4::integer) n) homes`,
		[APP, PROJECT, OTHER_OWNER, total, prefix],
	);
	// The server delivers descending codes. The list hides one hit and
	// sorts everyone except Ada together by the text of that full response.
	const codes = Array.from({ length: total - 1 }, (_, i) =>
		String(i + 2).padStart(3, "0"),
	);
	const roster = [
		...codes.toReversed().map((code) => `${prefix}${code}`),
		"Hidden",
		"Ada",
	].join("|");
	const visible = [...codes.map((code) => `home-${code}`), "home-000"];
	const name = prop("household", "case_name");
	const field = testUuid("web-search-roster");
	const join = (
		where: Expression[],
		includeRelatedSearchRows?: true,
	): Expression => ({
		kind: "call",
		fn: "join",
		args: [
			term(literal("|")),
			{
				kind: "project",
				of: {
					kind: "cases",
					source: "search-results",
					where,
					...(includeRelatedSearchRows && { includeRelatedSearchRows }),
				},
				value: name,
			},
		],
	});
	const resultSearchAnswers = new Map<Uuid, string | null>();
	const query = (expression: Expression, offset: number): QueryArgs => ({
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
	return { field, name, join, roster, visible, query };
}

it.each(["indexed", "xml"] as const)(
	"reads system dates from the device’s Search storage before displaying and ordering columns (%s)",
	async (searchResultStorage) => {
		const db = database.db as Kysely<Database>;
		const { field, name, query } = await webRoster(db, 2, 2);
		const store = searchStore(db);
		// In Los Angeles the earlier instant is still yesterday. An indexed
		// instance holds the same UTC calendar day for both cases. The XML
		// instance keeps their timestamps through the last fractional digit.
		const earlier = "2026-09-30T06:57:00.654321Z";
		const later = "2026-09-30T07:57:00.123456Z";
		const day = "2026-09-30";
		await database.pool.query(
			`UPDATE cases SET opened_on = '2026-09-28T00:30:00Z'::timestamptz,
			modified_on = CASE case_id WHEN 'home-002' THEN $2::timestamptz ELSE $3::timestamptz END
			WHERE app_id = $1`,
			[APP, earlier, later],
		);
		const modified = prop("household", "last_modified");
		const first: Expression = {
			kind: "project",
			of: {
				kind: "cases",
				source: "search-results",
				where: [eq(prop("household", "case_id"), literal("home-002"))],
			},
			value: modified,
		};
		const column = (key: string, expression: Expression) => ({
			uuid: testUuid(key),
			expression,
			resultSearchAnswers: new Map<Uuid, string | null>(),
		});
		const opened = column(
			"opened",
			concat(term(prop("household", "date_opened"))),
		);
		const selected = column("selected", concat(term(literal("First ")), first));
		const clock = column("clock", formatDate(term(modified), "%Y-%m-%d %H:%M"));
		const held = column(
			"held",
			ifExpr(
				{ ...eq(modified, literal(day)), heldCoreComparison: true },
				term(literal("same")),
				term(literal(9)),
			),
		);
		const typed = column(
			"typed",
			ifExpr(
				gt(modified, datetimeLiteral("2026-09-30T06:59:00Z")),
				term(literal("after")),
				term(literal(9)),
			),
		);
		// The printer extracts the clock from the text of each Results
		// timestamp. An indexed day has no clock fields. Even two identical
		// days cannot compare equal through those missing numeric fields.
		const sameInstant = column(
			"sameInstant",
			ifExpr(eq(first, modified), term(literal("same")), term(literal(9))),
		);
		const midnight = datetimeLiteral("2026-09-30T07:00:00Z");
		const member = column(
			"member",
			ifExpr(
				isIn(modified, midnight, datetimeLiteral(later)),
				term(literal("in")),
				term(literal(9)),
			),
		);
		const dispatch = column(
			"dispatch",
			switchExpr(
				term(modified),
				[
					switchCase(midnight, term(literal("midnight"))),
					switchCase(datetimeLiteral(earlier), term(literal("earlier"))),
				],
				term(literal(9)),
			),
		);
		const selectedInstant = column(
			"selectedInstant",
			ifExpr(
				gt(
					ifExpr(
						eq(name, literal("Ada")),
						term(modified),
						term(datetimeLiteral(later)),
					),
					midnight,
				),
				term(literal("after")),
				term(literal(9)),
			),
		);
		const base = query(
			ifExpr(neq(name, literal("Hidden")), term(modified), term(literal(2))),
			0,
		);
		const page = await store.querySearchResults({
			...base,
			searchResultStorage,
			bindings: { viewerTimeZone: "America/Los_Angeles" },
			calculated: [
				...(base.calculated ?? []),
				opened,
				selected,
				clock,
				held,
				typed,
				sameInstant,
				member,
				dispatch,
				selectedInstant,
			],
		});
		const indexed = searchResultStorage === "indexed";
		expect(
			page.rows.map((row) => [row.case_id, row.calculated[field]]),
		).toEqual(
			indexed
				? [
						["home-000", day],
						["home-002", day],
					]
				: [
						["home-002", earlier],
						["home-000", later],
					],
		);
		expect(
			page.rows.find((row) => row.case_id === "home-002")?.calculated,
		).toMatchObject({
			[opened.uuid]: "2026-09-28",
			[selected.uuid]: `First ${indexed ? day : earlier}`,
			[clock.uuid]: indexed ? "2026-09-30 00:00" : "2026-09-29 23:57",
			[held.uuid]: indexed ? "same" : "9",
			[typed.uuid]: "9",
			[sameInstant.uuid]: indexed ? "9" : "same",
			[member.uuid]: "9",
			[dispatch.uuid]: indexed ? "9" : "earlier",
			[selectedInstant.uuid]: "after",
		});
		expect(
			page.rows.find((row) => row.case_id === "home-000")?.calculated,
		).toMatchObject({
			[typed.uuid]: indexed ? "9" : "after",
			[sameInstant.uuid]: "9",
			[member.uuid]: indexed ? "9" : "in",
			[dispatch.uuid]: "9",
			[selectedInstant.uuid]: indexed ? "9" : "after",
		});
	},
);

it("orders chosen clock and case dates by the displayed day", async () => {
	const db = database.db as Kysely<Database>;
	const { field, name, query } = await webRoster(db, 2, 2);
	await db.transaction().execute(async (tx) => {
		// Both selections display today's date. The second key (case id)
		// must break the tie, even when now() is well past midnight.
		await sql`UPDATE cases SET opened_on = now(), modified_on = now() WHERE app_id = ${APP}`.execute(
			tx,
		);
		const store = searchStore(tx);
		const bindings = { viewerTimeZone: "UTC" };
		for (const property of ["last_modified", "date_opened"]) {
			const choice = ifExpr(
				eq(name, literal("Ada")),
				{ kind: "now" },
				term(prop("household", property)),
			);
			const base = query(choice, 0);
			const indexed = await store.querySearchResults({
				...base,
				searchResultStorage: "indexed",
				bindings,
			});
			expect(indexed.rows.map((row) => row.case_id)).toEqual([
				"home-000",
				"home-002",
			]);
			const local = await store.query({
				...base,
				bindings,
				reading: CASEDB_READING,
				searchPopulation: undefined,
				caseIds: ["home-000", "home-002"],
				calculated: [calculatedColumn(field, "Day", choice)],
				sort: [
					{
						kind: "expression",
						expression: choice,
						comparator: "text",
						direction: "asc",
						blanks: "first",
					},
					...(base.sort ?? []).slice(1),
				],
			});
			expect(local.map((row) => row.case_id)).toEqual(["home-000", "home-002"]);
		}
	});
});

it("keeps XML timestamp text and a calculated clock distinct through the selected Results branch", async () => {
	const db = database.db as Kysely<Database>;
	const { field, name, query } = await webRoster(db, 2, 2);
	const stamp = "2001-01-02T04:05:06.123456Z";
	await database.pool.query(
		"UPDATE cases SET modified_on = $2::timestamptz WHERE app_id = $1",
		[APP, stamp],
	);
	const modified = term(prop("household", "last_modified"));
	const ada = eq(name, literal("Ada"));
	const now = { kind: "now" } as const;
	const base = query(ifExpr(ada, modified, now), 0);
	const direct = calculatedColumn(testUuid("xml-direct"), "Modified", modified);
	const fallback = calculatedColumn(
		testUuid("xml-fallback"),
		"Fallback",
		coalesce(modified, now),
	);
	const converted = calculatedColumn(
		testUuid("xml-converted"),
		"Converted",
		ifExpr(ada, datetimeCoerce(term(literal("2001-01-02"))), modified),
	);
	const current = calculatedColumn(testUuid("xml-current"), "Current", now);
	const offset = "2026-09-30T01:15:00+05:30";
	const alternative = calculatedColumn(
		testUuid("xml-alternative"),
		"Alternative",
		ifExpr(ada, modified, term(datetimeLiteral(offset))),
	);
	const page = await searchStore(db).querySearchResults({
		...base,
		searchResultStorage: "xml",
		bindings: { viewerTimeZone: "America/Los_Angeles" },
		calculated: [
			...(base.calculated ?? []),
			direct,
			fallback,
			converted,
			current,
			alternative,
		],
	});
	expect(page.rows.map((row) => row.case_id)).toEqual(["home-000", "home-002"]);
	const [first, second] = page.rows.map((row) => row.calculated);
	for (const values of [first, second]) {
		expect(values[direct.uuid]).toBe(stamp);
		expect(values[fallback.uuid]).toBe(stamp);
		expect(values[current.uuid]).toBeInstanceOf(Date);
	}
	expect(first[field]).toBe(stamp);
	expect(second[field]).toEqual(second[current.uuid]);
	expect(first[converted.uuid]).toBe("2001-01-02T00:00:00.000Z");
	expect(second[converted.uuid]).toBe(stamp);
	expect(first[alternative.uuid]).toBe(stamp);
	expect(second[alternative.uuid]).toBe(offset);
});

it.each(["indexed", "xml"] as const)(
	"keeps the displayed case in leading Web Apps Results attribute tests (%s)",
	async (searchResultStorage) => {
		const db = database.db as Kysely<Database>;
		const { field, name, join, query } = await webRoster(db, 2, 2);
		const store = searchStore(db);
		const id = prop("household", "case_id");
		const others = neq(id, id);
		const read = async (expression: Expression, sorted = true) => {
			const base = query(expression, 0);
			const page = await store.querySearchResults({
				...base,
				searchResultStorage,
				sort: sorted ? base.sort : undefined,
			});
			return page.rows.map((row) => [row.case_id, row.calculated[field]]);
		};
		// The hidden middle hit still belongs to both rosters. The aggregate
		// cannot be shared across displayed rows or the first key ties.
		const joined = join(
			[eq(prop("household", "case_type"), literal("household")), others],
			true,
		);
		const expected = [
			["home-002", "Hidden|Ada"],
			["home-000", "Home 002|Hidden"],
		];
		expect(await read(joined)).toEqual(expected);
		expect(await read(joined, false)).toEqual(expect.arrayContaining(expected));
		const total = (where: Expression[]) =>
			count({
				kind: "cases",
				source: "search-results",
				includeRelatedSearchRows: true,
				where,
			});
		const label = (where: Expression[]) =>
			ifExpr(
				eq(total(where), literal(0)),
				term(literal("alone")),
				term(literal(2)),
			);
		expect(await read(label([others]))).toEqual([
			["home-000", "2"],
			["home-002", "2"],
		]);
		// Neither a leading ordinary test nor the implicit related-row
		// exclusion lets Core use an attribute index for a later bracket.
		expect(await read(label([neq(name, literal("absent")), others]))).toEqual([
			["home-000", "alone"],
			["home-002", "alone"],
		]);
		expect(await read(join([others]))).toEqual([
			["home-000", ""],
			["home-002", ""],
		]);
		// StorageBackedTreeRoot looks up calculated operands too. A plain
		// TreeElement starts the ordinary row walk at that point.
		const computed = neq(id, concat(term(id), term(literal(""))));
		const value = searchResultStorage === "indexed" ? "2" : "alone";
		expect(await read(label([computed]))).toEqual([
			["home-000", value],
			["home-002", value],
		]);
		// XML infers a number for a numeric-looking stored attribute. The
		// indexed query keeps the exact ID, including leading zeroes.
		await database.pool.query(
			"UPDATE cases SET case_id = CASE case_id WHEN 'home-000' THEN '01' ELSE '1' END WHERE app_id = $1 AND case_id IN ('home-000','home-002')",
			[APP],
		);
		const same = concat(term(literal("same ")), total([eq(id, id)]));
		const number = searchResultStorage === "xml" ? "same 2" : "same 1";
		expect(await read(same)).toEqual([
			["01", number],
			["1", number],
		]);
	},
);

it("reads all indexed Results keys before looking for a match", async () => {
	const db = database.db as Kysely<Database>;
	const { field, name, query } = await webRoster(db, 2, 2);
	const store = searchStore(db);
	const failure: Expression = {
		kind: "call",
		fn: "substr",
		args: [term(name), term(literal(0)), term(literal(-99))],
	};
	// No first hit. An ordinary bracket never sees a row to evaluate.
	// A second indexed key must run even when the first will miss.
	const miss = eq(prop("household", "case_id"), literal("missing"));
	const lookup = eq(prop("household", "owner_id"), failure);
	const label = (where: Expression[]) =>
		ifExpr(
			eq(
				count({
					kind: "cases",
					source: "search-results",
					includeRelatedSearchRows: true,
					where,
				}),
				literal(0),
			),
			term(literal("alone")),
			term(literal(2)),
		);
	const read = (
		where: Expression[],
		storage: "xml" | "indexed",
		ordered = true,
	) => {
		const args = query(label(where), 0);
		return store.querySearchResults({
			...args,
			searchResultStorage: storage,
			sort: ordered ? args.sort : undefined,
		});
	};
	for (const ordered of [true, false]) {
		const unindexed = await read([miss, eq(name, failure)], "indexed", ordered);
		const xml = await read([miss, lookup], "xml", ordered);
		const outer: Expression = {
			...failure,
			args: [term({ ...name, listedCase: true }), ...failure.args.slice(1)],
		};
		const skipped = await read(
			[miss, eq(outer, literal("never"))],
			"indexed",
			ordered,
		);
		for (const page of [unindexed, xml, skipped])
			expect(page.rows.map((row) => row.calculated[field])).toEqual([
				"alone",
				"alone",
			]);
		await expect(
			read([miss, lookup], "indexed", ordered),
		).rejects.toMatchObject({ code: "22011" });
		await expect(
			read([lookup, { kind: "match-none" }], "indexed", ordered),
		).rejects.toMatchObject({ code: "22011" });
	}
	// Every case lacks a note. This cannot hide a reached row error.
	const joined: Expression = {
		kind: "call",
		fn: "join",
		args: [
			term(literal("|")),
			{
				kind: "project",
				of: {
					kind: "cases",
					source: "search-results",
					includeRelatedSearchRows: true,
					where: [
						eq(prop("household", "case_type"), literal("household")),
						eq(name, failure),
					],
				},
				value: prop("household", "note"),
			},
		],
	};
	await expect(
		store.querySearchResults({
			...query(joined, 0),
			searchResultStorage: "indexed",
		}),
	).rejects.toMatchObject({ code: "22011" });
});

it("shares a joined roster when Web Apps sorts Search results before paging", async () => {
	const db = database.db as Kysely<Database>;
	const total = 128;
	const limit = 4;
	const { field, name, join, roster, visible, query } = await webRoster(
		db,
		total,
		limit,
	);
	const expression = ifExpr(
		eq(name, literal("Ada")),
		term(literal("zzzz")),
		join([]),
	);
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
			const page = await store.querySearchResults(query(expression, offset));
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

		const printed = concat(
			term(literal("Roster: ")),
			ifExpr(eq(name, literal("Ada")), term(literal(0)), join([])),
		);
		const page = await store.querySearchResults(query(printed, total - limit));
		expect(page.rows.map((row) => row.calculated[field])).toEqual(
			Array(limit).fill(`Roster: ${roster}`),
		);
		// Two distinct choices before paging, then the four visible cells.
		expect((await conversions()) - before).toBeLessThanOrEqual(limit + 2);
	});
});

it("keeps the full Web Apps Search sort in memory when hundreds of rows choose the same long roster", async () => {
	const { db, statements } = recordQueries();
	const total = 480;
	const limit = 4;
	const { field, name, join, roster, query } = await webRoster(
		db,
		total,
		limit,
		"West Community Centre household ",
	);
	const expression = switchExpr(
		term(name),
		[switchCase(literal("Ada"), term(literal("zzzz")))],
		coalesce(join([]), term(literal("none"))),
	);
	// The last page requires sorting all matches. Repeating the joined
	// string per row would take over 7 MiB before the other sort keys.
	expect(roster.length * (total - 1)).toBeGreaterThan(7 * 1024 * 1024);
	statements.length = 0;
	const page = await searchStore(db).querySearchResults(
		query(expression, total - limit),
	);
	expect(page.rows.map((row) => [row.case_id, row.calculated[field]])).toEqual([
		["home-478", roster],
		["home-479", roster],
		["home-480", roster],
		["home-000", "zzzz"],
	]);
	await expectInMemorySort(statements);
});

function asString(value: Expression): Expression {
	return { kind: "call", fn: "string", args: [value] };
}

it("keeps printed mixed Search choices compact through string and concat", async () => {
	const { db, statements } = recordQueries();
	const total = 480;
	const limit = 4;
	const { field, name, join, roster, query } = await webRoster(
		db,
		total,
		limit,
		"West Community Centre household ",
	);
	expect(roster.length * (total - 1)).toBeGreaterThan(7 * 1024 * 1024);
	const choice = ifExpr(eq(name, literal("Ada")), term(literal(0)), join([]));
	const store = searchStore(db);
	for (const [expression, text] of [
		[asString(choice), roster],
		[concat(term(literal("Roster: ")), choice), `Roster: ${roster}`],
	] as const) {
		statements.length = 0;
		const page = await store.querySearchResults(
			query(expression, total - limit),
		);
		expect(
			page.rows.map((row) => [row.case_id, row.calculated[field]]),
		).toEqual([
			["home-477", text],
			["home-478", text],
			["home-479", text],
			["home-480", text],
		]);
		await expectInMemorySort(statements);
	}
});

it("ranks composed Search text by the final characters and keeps blank fallbacks", async () => {
	const db = database.db as Kysely<Database>;
	const { field, name, join, query } = await webRoster(db, 3, 3, "😀");
	const ada = eq(name, literal("Ada"));
	const zero = term(literal(0));
	const half = (value: Expression, start: number): Expression => ({
		kind: "call",
		fn: "substr",
		args: [value, term(literal(start)), term(literal(start + 1))],
	});
	const split = concat(
		asString(coalesce(arith("div", zero, zero), half(join([]), 0))),
		half(term(literal("😀")), 1),
	);
	const empty = join([eq(name, literal("absent"))]);
	const expression = concat(
		ifExpr(ada, term(literal("😀")), split),
		coalesce(asString(ifExpr(ada, empty, zero)), term(literal("0"))),
	);
	// The same text assembled from different pieces must tie. Only the
	// second key may order these cases, regardless of server hit order.
	const store = searchStore(db);
	const args = query(expression, 0);
	const page = await store.querySearchResults(args);
	expect(page.rows.map((row) => [row.case_id, row.calculated[field]])).toEqual([
		["home-000", "😀0"],
		["home-002", "😀0"],
		["home-003", "😀0"],
	]);
	const unsorted = await store.querySearchResults({ ...args, sort: undefined });
	expect(unsorted.rows.map((row) => row.calculated[field])).toEqual([
		"😀0",
		"😀0",
		"😀0",
	]);
});

it("checks a missing day when a packed Search fallback prints it", async () => {
	const db = database.db as Kysely<Database>;
	const { field, name, join, roster, query } = await webRoster(db, 3, 3);
	const store = searchStore(db);
	const read = (expression: Expression) => ({
		...query(expression, 0),
		bindings: { viewerTimeZone: "UTC" },
	});
	// Core's Julian leap day cannot round back to midnight. The raw day
	// is a null coalesce may skip. Printing the null raises on first use.
	const missing = dateCoerce(term(literal(-171596)));
	const zero = term(literal(0));
	const text = concat(join([]), missing);
	for (const fallback of [text, concat(join([]), asString(missing))]) {
		const args = read(coalesce(zero, fallback));
		for (const sort of [undefined, args.sort]) {
			await expect(
				store.querySearchResults({ ...args, sort }),
			).rejects.toMatchObject({ code: "22007" });
		}
	}
	const skipped = await store.querySearchResults(
		read(coalesce(missing, asString(join([])))),
	);
	expect(skipped.rows.map((row) => row.calculated[field])).toEqual([
		roster,
		roster,
		roster,
	]);
	const guarded = await store.querySearchResults(
		read(ifExpr(eq(name, literal("Hidden")), text, zero)),
	);
	expect(guarded.rows.map((row) => row.calculated[field])).toEqual([
		"0",
		"0",
		"0",
	]);
});

async function expectInMemorySort(statements: CompiledQuery[]) {
	const statement = statements.findLast(({ sql }) => sql.includes(SORTED_ROWS));
	if (!statement) throw new Error("Expected a sorted result page");
	const client = await database.pool.connect();
	try {
		await client.query("BEGIN");
		await client.query("SET LOCAL work_mem = '2MB'");
		const explained = await client.query<{
			"QUERY PLAN": [{ Plan: PlanNode & { "Temp Written Blocks": number } }];
		}>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.sql}`, [
			...statement.parameters,
		]);
		const [{ Plan: plan }] = explained.rows[0]["QUERY PLAN"];
		expect(plan["Temp Written Blocks"], planLines(plan).join("\n")).toBe(0);
	} finally {
		await client.query("ROLLBACK");
		client.release();
	}
}

it("shares a roster when a row chooses it before or after another coalesce argument", async () => {
	const { db, statements } = recordQueries();
	const total = 320;
	const limit = 4;
	const { field, name, join, roster, query } = await webRoster(
		db,
		total,
		limit,
		"West Community Centre household ",
	);
	const row = ifExpr(
		eq(name, literal("Ada")),
		term(literal("zzzz")),
		term(literal("")),
	);
	const selected = switchExpr(
		term(name),
		[switchCase(literal("Ada"), join([eq(name, literal("absent"))]))],
		join([]),
	);
	const store = searchStore(db);
	for (const expression of [coalesce(selected, row), coalesce(row, selected)]) {
		statements.length = 0;
		const page = await store.querySearchResults(
			query(expression, total - limit),
		);
		expect(
			page.rows.map((item) => [item.case_id, item.calculated[field]]),
		).toEqual([
			["home-318", roster],
			["home-319", roster],
			["home-320", roster],
			["home-000", "zzzz"],
		]);
		await expectInMemorySort(statements);
	}
});

it("keeps listed-case joins, blank fallbacks and ordinary numbers distinct from shared Search text", async () => {
	const db = database.db as Kysely<Database>;
	const { field, name, join, roster, query } = await webRoster(db, 7, 7);
	const zero = term(literal(0));
	const selected = switchExpr(
		term(name),
		[
			switchCase(literal("Ada"), zero),
			switchCase(
				literal("Home 002"),
				coalesce(
					join([eq(name, literal("absent"))]),
					term(literal("fallback")),
				),
			),
			switchCase(
				literal("Home 003"),
				join([eq(name, { ...name, listedCase: true })]),
			),
			switchCase(literal("Home 004"), arith("div", zero, zero)),
			switchCase(literal("Home 005"), term(literal("NaN"))),
			switchCase(literal("Home 006"), dateCoerce(term(literal("0021-06-15")))),
		],
		term(literal("")),
	);
	const expression = coalesce(selected, join([]));
	const store = searchStore(db);
	const args = query(expression, 0);
	const page = await store.querySearchResults(args);
	const expected = [
		["home-000", "0"],
		["home-006", "21-06-15"],
		["home-002", "fallback"],
		["home-003", "Home 003"],
		["home-004", roster],
		["home-007", roster],
		["home-005", "NaN"],
	];
	expect(page.rows.map((row) => [row.case_id, row.calculated[field]])).toEqual(
		expected,
	);
	const unsorted = await store.querySearchResults({ ...args, sort: undefined });
	expect(
		unsorted.rows.map((row) => [row.case_id, row.calculated[field]]),
	).toEqual(expect.arrayContaining(expected));
});

it("evaluates a failing Search join fallback only in a reached coalesce", async () => {
	const db = database.db as Kysely<Database>;
	const { field, name, join, query } = await webRoster(db, 3, 3);
	const failure: Expression = {
		kind: "call",
		fn: "substr",
		args: [join([]), term(literal(0)), term(literal(-9999))],
	};
	const guarded = (
		target: string,
		first: Expression,
		last: Expression = failure,
	) =>
		query(
			ifExpr(eq(name, literal(target)), coalesce(first, last), term(name)),
			0,
		);
	const store = searchStore(db);
	const page = await store.querySearchResults(guarded("Hidden", term(name)));
	expect(page.rows.map((row) => row.calculated[field])).toEqual([
		"Ada",
		"Home 002",
		"Home 003",
	]);
	// Core checks even a later fallback. With a nonempty input this end
	// remains negative after adjustment, so substring fails on that row.
	for (const first of [term(literal("present")), term(name)]) {
		const args = guarded("Ada", first);
		for (const sort of [undefined, args.sort]) {
			await expect(
				store.querySearchResults({ ...args, sort }),
			).rejects.toMatchObject({ code: "22011" });
		}
	}
	const printed = concat(
		term(literal("Roster: ")),
		asString(ifExpr(eq(name, literal("Ada")), failure, term(literal(0)))),
	);
	const unreachable = await store.querySearchResults(
		guarded("Hidden", term(name), printed),
	);
	expect(unreachable.rows.map((row) => row.calculated[field])).toEqual([
		"Ada",
		"Home 002",
		"Home 003",
	]);
	await expect(
		store.querySearchResults(guarded("Ada", term(name), printed)),
	).rejects.toMatchObject({ code: "22011" });
});
