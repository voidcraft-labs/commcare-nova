// lib/case-store/postgres/__tests__/sortAfterFilters.postgres.test.ts
//
// A list's sort value is computed only for the rows the list holds: after the
// hold, the restore and the authored filter have removed theirs. A value that
// fails for a row the list never shows (here, a division by zero) cannot fail
// the read, whatever order the planner joins in, and a sort key that reads no
// row is never computed for an empty list. A page's display columns are
// computed only for the rows the page holds, so one that fails for a row
// before or after the page cannot fail it, and a read that shows every row
// keeps one level. Every sorted page ends its order with creation time and
// the case ID, so paging through rows that share a sort value shows each row
// exactly once.

import { Kysely, PostgresDialect, type PostgresPool } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import { asUuid, type CaseType } from "@/lib/domain";
import {
	arith,
	double,
	literal,
	prop,
	term,
	today,
} from "@/lib/domain/expression/builders";
import { CASEDB_READING } from "@/lib/domain/expression/temporalType";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import type { SortKey } from "../../store";
import { PostgresCaseStore } from "../store";

const h = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "sort_after_filters_",
});

const APP_ID = "sort-after-filters-app";
const PROJECT_ID = "sort-after-filters-project";
const WORKER = "worker-a";
const OTHER = "worker-b";
const RESTORE = { ownerIds: [WORKER] } as const;

const schemas = new Map<string, CaseType>([
	[
		"household",
		{
			name: "household",
			properties: [
				{ name: "size", label: proseText("Size"), data_type: "int" },
			],
		},
	],
]);

beforeEach(async () => {
	await h.pool.query(
		`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		 VALUES ($1, 'member', $2, 'Sorted', 'sorted')`,
		[APP_ID, PROJECT_ID],
	);
});

function store(db: Kysely<Database> = h.db as unknown as Kysely<Database>) {
	return new PostgresCaseStore({
		projectId: PROJECT_ID,
		actorUserId: "member",
		ownerId: WORKER,
		db,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

async function addHousehold(
	id: string,
	owner: string,
	size: string,
	tenant: { appId: string; projectId: string } = {
		appId: APP_ID,
		projectId: PROJECT_ID,
	},
): Promise<void> {
	await h.pool.query(
		`INSERT INTO cases
		 (case_id, app_id, project_id, owner_id, case_type, case_name, status, properties)
		 VALUES ($1, $2, $3, $4, 'household', $1, 'open', $5::jsonb)`,
		[id, tenant.appId, tenant.projectId, owner, JSON.stringify({ size })],
	);
}

async function park(id: string): Promise<void> {
	await h.pool.query(
		`INSERT INTO parked_case_values
		 (app_id, case_id, case_type, property, original_value, reason, from_type, to_type)
		 VALUES ($1, $2, 'household', 'size', '"big"', 'retype', 'text', 'integer')`,
		[APP_ID, id],
	);
}

/** Other tenants' households, analysed, so the planner estimates many rows. */
async function crowd(): Promise<void> {
	await h.pool.query(
		`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		 VALUES ('crowd-app', 'member', 'crowd-project', 'Crowd', 'crowd')`,
	);
	for (let index = 0; index < 200; index++)
		await addHousehold(`crowd-${index}`, WORKER, "0", {
			appId: "crowd-app",
			projectId: "crowd-project",
		});
	await h.pool.query("ANALYZE cases");
	await h.pool.query("ANALYZE parked_case_values");
}

/** `1 div <value>`: a division by zero for a row whose value is 0. */
function reciprocalSort(divisor: Expression): SortKey[] {
	return [
		{
			kind: "expression",
			expression: arith("div", term(literal(1)), divisor),
			comparator: "decimal",
			direction: "asc",
			blanks: "last",
		},
	];
}

const BY_SIZE = reciprocalSort(term(prop("household", "size")));
/** Reads no row, and fails wherever Postgres computes it: the case store
 *  computes `double()` of a date as a cast of the date's text to a number,
 *  which raises (the record checker refuses `double` of a date, so no saved
 *  list holds this key; it stands here only as a value that fails once
 *  computed). `today()` is STABLE, so Postgres cannot compute it while it
 *  plans, only where the statement runs it. Before sort values became
 *  columns of the filtered read, the empty list below failed with that
 *  cast's error, so the test does tell the two shapes apart. A key Postgres
 *  can fold while it plans (literals and bound inputs under immutable
 *  operators) is computed then, list empty or not, which no shape of the
 *  read can prevent. */
const BY_NO_ROW = reciprocalSort(arith("-", double(today()), double(today())));

const list = {
	reading: CASEDB_READING,
	appId: APP_ID,
	caseType: "household",
	caseTypeSchemas: schemas,
	restoreScope: RESTORE,
} as const;

/** The three reads a list's sort reaches: a page, the grouped page and a
 *  detail read of named cases. */
async function reads(sort: SortKey[], caseIds: readonly string[]) {
	const records = store();
	const page = await records.query({ ...list, sort, limit: 10 });
	const grouped = await records.queryGrouped({
		...list,
		sort,
		indexIdentifier: "parent",
		groupOffset: 0,
		groupLimit: 10,
	});
	const detail = await records.query({ ...list, sort, caseIds });
	return {
		page: page.map((row) => row.case_id),
		grouped: grouped.groups.flatMap((group) =>
			group.rows.map((row) => row.case_id),
		),
		detail: detail.map((row) => row.case_id),
	};
}

describe("a sort value is computed only for the rows a list holds", () => {
	beforeEach(async () => {
		await addHousehold("halves", WORKER, "2");
		await addHousehold("quarters", WORKER, "4");
		await crowd();
	});

	it("leaves out a held case whose value fails", async () => {
		await addHousehold("held", WORKER, "0");
		await park("held");
		await h.pool.query("ANALYZE cases");
		const shown = ["quarters", "halves"];
		await expect(
			reads(BY_SIZE, ["held", "halves", "quarters"]),
		).resolves.toEqual({ page: shown, grouped: shown, detail: shown });
	});

	it("leaves out a case the restore does not hold whose value fails", async () => {
		await addHousehold("elsewhere", OTHER, "0");
		await h.pool.query("ANALYZE cases");
		const shown = ["quarters", "halves"];
		await expect(
			reads(BY_SIZE, ["elsewhere", "halves", "quarters"]),
		).resolves.toEqual({ page: shown, grouped: shown, detail: shown });
	});

	it("computes no row-independent value for a list that holds no case", async () => {
		await park("halves");
		await park("quarters");
		await addHousehold("elsewhere", OTHER, "1");
		await h.pool.query("ANALYZE cases");
		await expect(
			reads(BY_NO_ROW, ["halves", "quarters", "elsewhere"]),
		).resolves.toEqual({ page: [], grouped: [], detail: [] });
	});

	it("computes the value for every case the list shows, so a shown zero fails", async () => {
		await addHousehold("zero", WORKER, "0");
		await expect(
			store().query({ ...list, sort: BY_SIZE, limit: 10 }),
		).rejects.toThrow(/division by zero/);
	});
});

describe("a page computes its display columns only for the rows it holds", () => {
	const PER_PERSON = asUuid("6d1f3c2a-8b4e-4f7a-9c1d-2e3f4a5b6c7d");
	/** `1 div size`: a division by zero for a household of size 0. */
	const calculated = [
		{
			uuid: PER_PERSON,
			expression: arith(
				"div",
				term(literal(1)),
				term(prop("household", "size")),
			),
		},
	];
	const LARGEST_FIRST: SortKey[] = [
		{
			kind: "expression",
			expression: term(prop("household", "size")),
			comparator: "integer",
			direction: "desc",
			blanks: "last",
		},
	];
	const SMALLEST_FIRST: SortKey[] = [
		{
			kind: "expression",
			expression: term(prop("household", "size")),
			comparator: "integer",
			direction: "asc",
			blanks: "last",
		},
	];

	beforeEach(async () => {
		// Opened in this order, so the default order is the same as the
		// sort's: the empty household last.
		await addHousehold("eights", WORKER, "8");
		await addHousehold("quarters", WORKER, "4");
		await addHousehold("halves", WORKER, "2");
		await addHousehold("empty", WORKER, "0");
		await h.pool.query(
			`UPDATE cases SET opened_on = timestamp '2026-01-01' + (
			   CASE case_id WHEN 'eights' THEN 1 WHEN 'quarters' THEN 2 WHEN 'halves' THEN 3 ELSE 4 END
			 ) * interval '1 day'
			 WHERE app_id = $1`,
			[APP_ID],
		);
		await crowd();
	});

	const page = async (args: { sort?: SortKey[]; offset?: number }) =>
		(await store().query({ ...list, ...args, calculated, limit: 2 })).map(
			(row) => ({
				id: row.case_id,
				perPerson: Number(row.calculated[PER_PERSON]),
				hidden: Object.keys(row).filter((key) => key.startsWith("__nova")),
			}),
		);

	it.each([
		["sorted", LARGEST_FIRST],
		["in the default order", undefined],
	] as const)(
		"leaves a failing column to the rows past the page, %s",
		async (_, sort) => {
			await expect(page({ sort: sort && [...sort] })).resolves.toEqual([
				{ id: "eights", perPerson: 0.125, hidden: [] },
				{ id: "quarters", perPerson: 0.25, hidden: [] },
			]);
			await expect(
				page({ sort: sort && [...sort], offset: 1 }),
			).resolves.toEqual([
				{ id: "quarters", perPerson: 0.25, hidden: [] },
				{ id: "halves", perPerson: 0.5, hidden: [] },
			]);
		},
	);

	it("leaves a failing column to the groups past a grouped page", async () => {
		// Two villages: the larger households in one, the smaller and the
		// empty household in the other, which the page leaves out.
		await h.pool.query(
			`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
			 SELECT id, village, 'village', 'parent', 'child', 1
			 FROM (VALUES ('eights', 'big'), ('quarters', 'big'), ('halves', 'small'), ('empty', 'small'))
			   AS edge(id, village)`,
		);
		const grouped = (groupOffset: number) =>
			store().queryGrouped({
				...list,
				sort: LARGEST_FIRST,
				calculated,
				indexIdentifier: "parent",
				groupOffset,
				groupLimit: 1,
			});
		const page = await grouped(0);
		expect(
			page.groups.map((group) => ({
				key: group.key,
				rows: group.rows.map((row) => [
					row.case_id,
					Number(row.calculated[PER_PERSON]),
				]),
			})),
		).toEqual([
			{
				key: "big",
				rows: [
					["eights", 0.125],
					["quarters", 0.25],
				],
			},
		]);
		expect([page.totalGroups, page.totalRows]).toEqual([2, 4]);
		await expect(grouped(1)).rejects.toThrow(/division by zero/);
	});

	it.each([
		["sorted", SMALLEST_FIRST],
		["in the default order", undefined],
	] as const)(
		"leaves a failing column to the rows before the page, %s",
		async (_, sort) => {
			// The empty household comes first in either order.
			await h.pool.query(
				`UPDATE cases SET opened_on = timestamp '2026-01-01' WHERE case_id = 'empty'`,
			);
			await expect(
				store()
					.query({
						...list,
						sort: sort && [...sort],
						calculated,
						offset: 1,
						limit: 2,
					})
					.then((rows) => rows.map((row) => row.case_id)),
			).resolves.toEqual(
				sort === undefined ? ["eights", "quarters"] : ["halves", "quarters"],
			);
		},
	);

	// Which shape each kind of read takes, from the statement the store
	// sends: a window of the list computes its display columns around the
	// page (`) as "c"`, the page under the case's alias), and a read that
	// shows every row keeps one level.
	it.each([
		["a list page", { limit: 2, offset: 2 }, "page"],
		["a first page", { limit: 2 }, "page"],
		["rows skipped with no limit", { offset: 1 }, "page"],
		[
			"a Search result read with no limit (offset 0)",
			{ offset: 0 },
			"one level",
		],
		["a read of named cases", {}, "one level"],
	] as const)("%s takes the %s shape", async (_, window, shape) => {
		for (const sort of [LARGEST_FIRST, undefined]) {
			const sent: string[] = [];
			const db = new Kysely<Database>({
				dialect: new PostgresDialect({
					// The harness owns the pool; this handle only borrows it.
					pool: {
						connect: () => (h.pool as unknown as PostgresPool).connect(),
						end: async () => {},
						options: (h.pool as unknown as PostgresPool).options,
					},
				}),
				log: (event) => {
					if (event.level === "query") sent.push(event.query.sql);
				},
			});
			try {
				await store(db).query({
					...list,
					...window,
					sort: sort && [...sort],
					calculated: [
						{
							uuid: PER_PERSON,
							expression: term(prop("household", "size")),
						},
					],
				});
			} finally {
				await db.destroy();
			}
			const read = sent.find((statement) =>
				statement.includes(`__nova_calc__${PER_PERSON}`),
			);
			expect(
				read !== undefined && /\) as "c"(?: order by [\s\S]*)?$/.test(read)
					? "page"
					: "one level",
				`${sort ? "sorted" : "unsorted"}: ${read}`,
			).toBe(shape);
		}
	});

	it("still fails a page that holds the failing row", async () => {
		await expect(
			store().query({
				...list,
				sort: LARGEST_FIRST,
				calculated,
				limit: 2,
				offset: 2,
			}),
		).rejects.toThrow(/division by zero/);
	});
});

describe("pages of rows that share a sort value", () => {
	const BY_SIZE: SortKey[] = [
		{
			kind: "expression",
			expression: term(prop("household", "size")),
			comparator: "integer",
			direction: "asc",
			blanks: "last",
		},
	];
	const COUNT = 60;

	beforeEach(async () => {
		// One size for every household, each under a village of its own, all
		// opened at one moment: only the case ID tells them apart.
		await h.pool.query(
			`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, status, opened_on, properties)
			 SELECT 'tie-' || md5(n::text), $1, $2, $3, 'household', 'Tie ' || n, 'open', timestamp '2026-01-01', '{"size": "5"}'::jsonb
			 FROM generate_series(1, $4::int) AS n`,
			[APP_ID, PROJECT_ID, WORKER, COUNT],
		);
		await h.pool.query(
			`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
			 SELECT case_id, 'village-' || case_id, 'village', 'parent', 'child', 1
			 FROM cases WHERE app_id = $1`,
			[APP_ID],
		);
		await crowd();
	});

	it("shows each row on exactly one page", async () => {
		const seen: string[] = [];
		for (let offset = 0; offset < COUNT; offset += 7)
			for (const row of await store().query({
				...list,
				sort: BY_SIZE,
				offset,
				limit: 7,
			}))
				seen.push(row.case_id);
		expect(seen).toHaveLength(COUNT);
		expect(new Set(seen).size).toBe(COUNT);
		expect(seen).toEqual([...seen].sort());
	});

	it("shows each group on exactly one grouped page", async () => {
		const seen: string[] = [];
		for (let groupOffset = 0; groupOffset < COUNT; groupOffset += 7)
			for (const group of (
				await store().queryGrouped({
					...list,
					sort: BY_SIZE,
					indexIdentifier: "parent",
					groupOffset,
					groupLimit: 7,
				})
			).groups)
				seen.push(...group.rows.map((row) => row.case_id));
		expect(seen).toHaveLength(COUNT);
		expect(new Set(seen).size).toBe(COUNT);
		expect(seen).toEqual([...seen].sort());
	});
});
