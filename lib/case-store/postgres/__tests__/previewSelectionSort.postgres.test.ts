// lib/case-store/postgres/__tests__/previewSelectionSort.postgres.test.ts
//
// A Preview selection orders the worker's list by its sort and computes each
// sort value only for a case the list holds: a held case or one the
// worker's restore leaves out never has its value computed, so a value that
// fails for it (a checksum of letters) leaves the selection as it is, and a
// failing value that reads no case is never computed for an empty list.
// The page, grouped and detail reads of the same list are held in
// `raisingFunctions.postgres.test.ts`; a selection needs the worker's
// session, which only the app-state database holds.

import { CompiledQuery, type Kysely, PostgresQueryCompiler, sql } from "kysely";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import type { CaseType } from "@/lib/domain";
import {
	eq,
	ifExpr,
	literal,
	neq,
	prop,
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
import type { Database } from "../../sql/database";
import { buildCaseTypeMap, type SortKey } from "../../store";
import { SORTED_ROWS } from "../sortKeys";
import { PostgresCaseStore } from "../store";

const h = setupAppStateTestDb("selection_sort_", { authSchema: "migrated" });

const APP = "selection-sort-app";
const PROJECT = "selection-sort-project";
const WORKER = "selection-sort-worker";
const SESSION = "selection-sort-session";
const audience = {
	app: APP,
	project: PROJECT,
	actor: WORKER,
	session: SESSION,
	worker: WORKER,
	run: testUuid("selection-sort-run"),
	module: testUuid("selection-sort-module"),
	blueprintDigest: "d".repeat(64),
};

const HOUSEHOLD: CaseType = {
	name: "household",
	properties: [{ name: "code", label: proseText("Code"), data_type: "text" }],
};
const SCHEMAS = buildCaseTypeMap(buildSimpleBlueprint([HOUSEHOLD], APP));

const list = {
	appId: APP,
	caseType: "household",
	reading: CASEDB_READING,
	caseTypeSchemas: SCHEMAS,
	restoreScope: { ownerIds: [WORKER] },
};

/** A checksum: fails for text that is not digits. */
const byChecksum = (input: Expression): SortKey[] => [
	{
		kind: "expression",
		expression: {
			kind: "call",
			fn: "checksum",
			args: [term(literal("verhoeff")), input],
		},
		comparator: "text",
		direction: "asc",
		blanks: "last",
	},
];
const byName: SortKey[] = [
	{
		kind: "expression",
		expression: term(prop("household", "case_name")),
		comparator: "text",
		direction: "asc",
		blanks: "last",
	},
];

async function worker(db = h.db()): Promise<PostgresCaseStore> {
	await h.seedProjectMember(WORKER, PROJECT, "owner");
	await h.seedRawApp({ id: APP, owner: WORKER, project_id: PROJECT });
	await h.seedRawApp({
		id: "other-app",
		owner: WORKER,
		project_id: "other-project",
	});
	await h.pool().query(
		`INSERT INTO auth_session (id, "userId", token, "createdAt", "updatedAt", "expiresAt")
		VALUES ($1, $2, $1, now(), now(), now() + interval '1 day')`,
		[SESSION, WORKER],
	);
	const store = new PostgresCaseStore({
		projectId: PROJECT,
		actorUserId: WORKER,
		ownerId: WORKER,
		db: db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	await store.applySchemaChange({
		appId: APP,
		caseType: "household",
		caseTypeSchemas: SCHEMAS,
	});
	// Another tenant's households fill the table, analysed, so the planner
	// expects many rows where the list holds none.
	await sql`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		SELECT 'other-' || n, 'other-app', 'other-project', ${WORKER}, 'household', 'Other',
			jsonb_build_object('code', 'abc')
		FROM generate_series(1, 2000) AS n`.execute(h.db());
	return store;
}

async function household(id: string, owner: string, code: string) {
	await h.pool().query(
		`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		VALUES ($1, $2, $3, $4, 'household', $1, jsonb_build_object('code', $5::text))`,
		[id, APP, PROJECT, owner, code],
	);
}

async function hold(id: string) {
	await h.pool().query(
		`INSERT INTO parked_case_values
		(app_id, case_id, case_type, property, original_value, reason, from_type, to_type)
		VALUES ($1, $2, 'household', 'code', '"abc"', 'retype', 'text', 'integer')`,
		[APP, id],
	);
}

/** How many cases the selection offers, or how it failed. */
async function offered(
	store: PostgresCaseStore,
	sort: SortKey[],
): Promise<number | string | undefined> {
	try {
		const status = await store.createPreviewSelection(
			{ ...list, sort },
			audience,
			10,
			true,
		);
		return status?.offered;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

it("offers the list beside a held case and a case the restore leaves out whose values fail", async () => {
	const store = await worker();
	await household("shown-1", WORKER, "123");
	await household("shown-2", WORKER, "456");
	await household("held", WORKER, "abc");
	await hold("held");
	await household("elsewhere", "someone-else", "abc");
	await sql`ANALYZE cases`.execute(h.db());
	await expect(offered(store, byName)).resolves.toBe(2);
	await expect(
		offered(store, byChecksum(term(prop("household", "code")))),
	).resolves.toBe(2);
});

it("offers nothing from an empty list sorted by a failing value that reads no case", async () => {
	const store = await worker();
	await household("shown-1", WORKER, "123");
	await hold("shown-1");
	await household("elsewhere", "someone-else", "123");
	await sql`ANALYZE cases`.execute(h.db());
	await expect(offered(store, byChecksum(term(literal("abc"))))).resolves.toBe(
		0,
	);
});

it("offers manual Web Apps Search choices in order without copying the roster into each sort row", async () => {
	const compiler = new PostgresQueryCompiler();
	const statements: CompiledQuery[] = [];
	const store = await worker(
		h.db().withPlugin({
			// The selection write embeds this SELECT. Capture it when Kysely
			// builds the subquery so EXPLAIN never repeats the write.
			transformQuery({ node, queryId }) {
				if (node.kind === "SelectQueryNode") {
					const statement = compiler.compileQuery(node, queryId);
					if (
						statement.sql.includes(SORTED_ROWS) &&
						statement.sql.includes('as "ordinal"')
					)
						statements.push(statement);
				}
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		}),
	);
	const total = 400;
	await sql`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
		SELECT 'home-' || code, ${APP}, ${PROJECT}, 'elsewhere', 'household',
			CASE code WHEN '000' THEN 'Ada' WHEN '001' THEN 'Hidden'
				ELSE 'West Community Centre household ' || code END,
			jsonb_build_object('code', code)
		FROM (SELECT lpad(n::text, 3, '0') AS code FROM generate_series(0, ${total}::integer) n) homes`.execute(
		h.db(),
	);
	await sql`ANALYZE cases`.execute(h.db());
	const name = prop("household", "case_name");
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
	const status = await store.createPreviewSelection(
		{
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
			sort: [
				{
					kind: "expression",
					expression,
					resultColumnUuid: testUuid("selection-sort-roster"),
					resultSearchAnswers: new Map(),
					comparator: "text",
					direction: "asc",
					blanks: "first",
				},
				...byName,
			],
		},
		audience,
		10,
		false,
	);
	if (!status) throw new Error("Expected the worker’s selection");
	expect(status).toMatchObject({ offered: total, selected: 0 });
	// Search delivered descending codes. The joined names tie, so their
	// own names decide the order. Ada's separate sort value puts her last.
	const items = await sql<{ case_id: string; offered_ordinal: number }>`
		SELECT case_id, offered_ordinal FROM public.preview_case_selection_items
		WHERE selection_id = ${status.id} ORDER BY offered_ordinal`.execute(h.db());
	expect(items.rows).toEqual(
		Array.from({ length: total }, (_, index) => ({
			case_id:
				index === total - 1
					? "home-000"
					: `home-${String(index + 2).padStart(3, "0")}`,
			offered_ordinal: index + 1,
		})),
	);
	// Two MiB holds the selection's short keys. Repeating the roster on
	// every offered row already takes more than five MiB.
	const ranked = statements.at(-1);
	if (!ranked) throw new Error("Expected the ranked selection query");
	await h.withTransaction(async (tx) => {
		await sql`SET LOCAL work_mem = '2MB'`.execute(tx);
		const explained = await tx.executeQuery<{
			"QUERY PLAN": [
				{ Plan: { "Actual Rows": number; "Temp Written Blocks": number } },
			];
		}>(
			CompiledQuery.raw(
				`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${ranked.sql}`,
				[...ranked.parameters],
			),
		);
		expect(explained.rows[0]["QUERY PLAN"][0].Plan).toMatchObject({
			"Actual Rows": total,
			"Temp Written Blocks": 0,
		});
	});
});
