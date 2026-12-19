import { type CompiledQuery, PostgresQueryCompiler } from "kysely";
import { testUuid } from "@/__tests__/helpers/uuid";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { literal, lt, prop, term } from "@/lib/domain/expression/builders";
import { SEARCH_READING } from "@/lib/domain/expression/temporalType";
import { planAndroidResultColumn } from "@/lib/preview/engine/androidSearchResultColumns";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import {
	type CaseStoreFixtures,
	expect,
	makeCaseRow,
	test,
} from "../../sql/__tests__/setup";
import type { ProjectSearchSort, SearchSortColumn } from "../../store";
import { PostgresCaseStore } from "../store";

test.for(["device sort", "flat", "grouped"])(
	"keeps one eligible set when a Search result filter draws random() (%s)",
	async (mode, { db, pgClient }) => {
		const store = new PostgresCaseStore({
			db,
			projectId: "project-test",
			actorUserId: "actor",
			ownerId: "owner-test",
			sampleGenerator: new HeuristicCaseGenerator(),
		});
		const household = crypto.randomUUID();
		const patients = [crypto.randomUUID(), crypto.randomUUID()];
		await db
			.insertInto("cases")
			.values([
				makeCaseRow({ case_id: household, case_type: "household" }),
				...patients.map((id) =>
					makeCaseRow({
						case_id: id,
						properties: JSON.stringify({ household_id: household }),
					}),
				),
			])
			.execute();

		// Replay this connection's sequence with a threshold between the
		// first two draws. Exactly one patient passes in either scan order.
		// The third draw must remain unused even on a stale page.
		const reset = () => pgClient.query("select setseed(0.42)");
		await reset();
		const { rows: draws } = await pgClient.query<{ value: number }>(
			"select random() as value from generate_series(1, 3)",
		);
		await reset();
		const resultCondition = lt(
			{ kind: "call", fn: "random", args: [] },
			literal((draws[0].value + draws[1].value) / 2),
		);
		const field = testUuid("projected-result");
		const count = testUuid("primary-hits");
		const projected: string[] = [];
		const project: ProjectSearchSort = (instance, ids) => {
			expect(instance.rows).toHaveLength(3);
			projected.push(...ids);
			const cells = Object.fromEntries(ids.map((id) => [id, "shown"]));
			return new Map([[field, { cells, shared: [] }]]);
		};
		const page = await store.querySearchResults(
			{
				appId: "app-test",
				caseType: "patient",
				reading: SEARCH_READING,
				searchPopulation: {
					heldBy: { ownerIds: ["owner-test"] },
					request: {
						maximum: 500,
						relatedRecordProperty: "household_id",
						resultCondition,
					},
				},
				calculated: [
					{
						uuid: count,
						expression: {
							kind: "count",
							via: { kind: "cases", source: "search-results", where: [] },
						},
					},
				],
				sort: [
					{
						kind: "expression",
						expression: term(literal("fallback")),
						resultColumnUuid: field,
						comparator: "text",
						direction: "asc",
						blanks: "first",
					},
				],
				limit: 1,
				offset: 1,
			},
			mode === "grouped" ? { indexIdentifier: "parent" } : undefined,
			"instance-and-offered-primary-ids",
			mode === "device sort" ? project : undefined,
		);
		expect(page).toMatchObject({ primaryCount: 2, totalRows: 1, offset: 0 });
		expect(page.rows).toHaveLength(1);
		const [row] = page.rows;
		expect(patients).toContain(row.case_id);
		expect(page.offeredPrimaryIds).toEqual([row.case_id]);
		expect(row.calculated[count]).toBe("2");
		if (mode === "device sort") {
			expect(projected).toEqual([row.case_id]);
			expect(row.calculated[field]).toBe("shown");
		}
		const next = await pgClient.query("select random() as value");
		expect(next.rows[0]).toEqual(draws[2]);
	},
);

test("streams large Android sort cells once and keeps two pages independent in one transaction", async ({
	db,
}) => {
	const ids = Array.from({ length: 64 }, (_, i) => String(i + 1));
	await db
		.insertInto("cases")
		.values(ids.map((case_id) => makeCaseRow({ case_id })))
		.execute();
	const field = testUuid("large-sort");
	// Non-ASCII text distinguishes the actual bind size from the number
	// of UTF-16 units. A changing prefix gives each case its own value.
	const label = " long sort value ";
	const suffix = label + "é".repeat(5500);
	const plan = planAndroidResultColumn(
		w.call("concat", [w.call("random"), w.str(suffix)]),
		"results:inline",
	);
	const compiler = new PostgresQueryCompiler();
	const batches: { bytes: number; evaluated: number }[] = [];
	const draws: string[] = [];
	const store = new PostgresCaseStore({
		db: db.withPlugin({
			transformQuery({ node, queryId }) {
				const { parameters } = compiler.compileQuery(node, queryId);
				for (const value of parameters)
					if (typeof value === "string" && value.includes(label))
						batches.push({
							bytes: Buffer.byteLength(value),
							evaluated: draws.length,
						});
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		}),
		projectId: "project-test",
		actorUserId: "actor",
		ownerId: "owner-test",
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	for (const reverse of [false, true]) {
		draws.length = 0;
		batches.length = 0;
		const column = plan.bind(new Map(), (id) => ({
			contextPath: "/data",
			position: undefined,
			getValue: () => undefined,
			observeVolatile: () => {
				draws.push(id);
				return (reverse ? 65 - Number(id) : Number(id)) / 128;
			},
		}));
		const page = await store.querySearchResults(
			{
				appId: "app-test",
				caseType: "patient",
				reading: SEARCH_READING,
				searchPopulation: {
					heldBy: { ownerIds: ["owner-test"] },
					request: { maximum: 500 },
				},
				sort: [
					{
						kind: "expression",
						expression: term(literal("fallback")),
						resultColumnUuid: field,
						comparator: "text",
						direction: "asc",
						blanks: "first",
					},
				],
				offset: 50,
				limit: 2,
			},
			undefined,
			true,
			(_, eligible) => new Map([[field, column.sortValues(eligible)]]),
		);
		expect(page.rows.map((row) => row.case_id)).toEqual(
			reverse ? ["14", "13"] : ["51", "52"],
		);
		expect(page.rows.map((row) => row.calculated[field])).toEqual(
			[51, 52].map((rank) => `${rank / 128}${suffix}`),
		);
		expect(draws.toSorted()).toEqual(ids.toSorted());
		expect(batches.length).toBeGreaterThan(1);
		expect(batches[0].evaluated).toBeLessThan(ids.length);
		expect(Math.max(...batches.map(({ bytes }) => bytes))).toBeLessThanOrEqual(
			512 * 1024,
		);
	}
});

// Core's substr() counts UTF-16 units, so a shared formula can end on the
// first half of a character and the next formula can complete it.
const high = "😀".slice(0, 1);
const low = "😀".slice(1);
const roster = "A".repeat(128);

const androidSortExamples: {
	name: string;
	column: SearchSortColumn;
	expected: string[][];
}[] = [
	{
		name: "keeps the literal NUL escape and neighboring controls intact",
		column: {
			shared: ["\u0001"],
			cells: { second: "\u0002", first: [0, "\u0001"], literal: "\\u0000" },
		},
		expected: [
			["first", "\u0001\u0001"],
			["second", "\u0002"],
			["literal", "\\u0000"],
		],
	},
	{
		name: "normalizes a successful value and keeps the same diagnostic raw",
		column: {
			shared: ["<invalid xpath: "],
			cells: {
				success: [0, "é>"],
				middle: [0, "m>"],
				failure: "<invalid xpath: é>",
			},
			failedIds: ["failure"],
		},
		expected: [
			["success", "<invalid xpath: é>"],
			["middle", "<invalid xpath: m>"],
			["failure", "<invalid xpath: é>"],
		],
	},
	{
		name: "presents a lone surrogate as U+FFFD before sorting",
		column: {
			shared: [],
			cells: { prefix: high, suffix: low, whole: "😀" },
		},
		expected: [
			["prefix", "\ufffd"],
			["suffix", "\ufffd"],
			["whole", "😀"],
		],
	},
	{
		name: "joins pairs across shared sort pieces before presenting lone units",
		column: {
			shared: [roster + high, low + roster],
			cells: {
				left: [0, low],
				both: [0, 1],
				right: [high, 1],
				lone: [1],
			},
		},
		expected: [
			["left", `${roster}😀`],
			["both", `${roster}😀${roster}`],
			["lone", `\ufffd${roster}`],
			["right", `😀${roster}`],
		],
	},
];

const androidSortField = testUuid("android-sort");

function readAndroidSort(
	db: CaseStoreFixtures["db"],
	column: SearchSortColumn,
) {
	const store = new PostgresCaseStore({
		db,
		projectId: "project-test",
		actorUserId: "actor",
		ownerId: "owner-test",
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	return store.querySearchResults(
		{
			appId: "app-test",
			caseType: "patient",
			reading: SEARCH_READING,
			searchPopulation: {
				heldBy: { ownerIds: ["owner-test"] },
				request: { maximum: 500 },
			},
			sort: [
				{
					kind: "expression",
					expression: term(literal("fallback")),
					resultColumnUuid: androidSortField,
					comparator: "text",
					normalizeSort: true,
					direction: "asc",
					blanks: "first",
				},
			],
			limit: 50,
		},
		undefined,
		true,
		() => new Map([[androidSortField, column]]),
	);
}

test.for(androidSortExamples)(
	"Android Search $name",
	async ({ column, expected }, { db }) => {
		await db
			.insertInto("cases")
			.values(
				Object.keys(column.cells).map((id) => makeCaseRow({ case_id: id })),
			)
			.execute();
		const page = await readAndroidSort(db, column);
		expect(
			page.rows.map((row) => [row.case_id, row.calculated[androidSortField]]),
		).toEqual(expected);
	},
);

interface SortPlan {
	"Actual Rows": number;
	"Actual Loops": number;
	"Rows Removed by Filter"?: number;
	"Rows Removed by Join Filter"?: number;
	"Temp Written Blocks": number;
	Plans?: SortPlan[];
}

function rowsVisited(plan: SortPlan): number {
	const rows =
		plan["Actual Rows"] +
		(plan["Rows Removed by Filter"] ?? 0) +
		(plan["Rows Removed by Join Filter"] ?? 0);
	return (
		rows * plan["Actual Loops"] +
		(plan.Plans ?? []).reduce((sum, child) => sum + rowsVisited(child), 0)
	);
}

test.for(["joined names", "shared diagnostic"])(
	"orders Android Search by %s without copying the roster into every sort row",
	async (shape, { db, pgClient }) => {
		const diagnostic = shape === "shared diagnostic";
		const statements: CompiledQuery[] = [];
		const compiler = new PostgresQueryCompiler();
		const store = new PostgresCaseStore({
			db: db.withPlugin({
				transformQuery({ node, queryId }) {
					if (node.kind === "SelectQueryNode")
						statements.push(compiler.compileQuery(node, queryId));
					return node;
				},
				async transformResult({ result }) {
					return result;
				},
			}),
			projectId: "project-test",
			actorUserId: "actor",
			ownerId: "owner-test",
			sampleGenerator: new HeuristicCaseGenerator(),
		});
		// The last page forces a full sort. One MiB fits 400 case rows,
		// their short keys and the five displayed cells. A separate copy
		// of every name for every row already takes twice that space.
		await pgClient.query("SET LOCAL work_mem = '1MB'");
		const measurements = [];
		const ids: string[] = [];
		for (const size of [100, 400]) {
			const added = Array.from({ length: size - ids.length }, (_, i) =>
				String(ids.length + i).padStart(3, "0"),
			);
			ids.push(...added);
			await db
				.insertInto("cases")
				.values(
					added.map((case_id) =>
						makeCaseRow({ case_id, case_name: `Élise #${case_id}` }),
					),
				)
				.execute();
			const ordinary = ids[size - 1];
			const middle = diagnostic ? "<invalid xpath: Mira>" : "Mira";
			const packed = diagnostic ? ["<invalid xpath: ", 0, ">"] : [0];
			let joined = "";
			const page = await store.querySearchResults(
				{
					appId: "app-test",
					caseType: "patient",
					reading: SEARCH_READING,
					searchPopulation: {
						heldBy: { ownerIds: ["owner-test"] },
						request: { maximum: 500 },
					},
					sort: [
						{
							kind: "projected-search",
							valueId: androidSortField,
							comparator: "text",
							normalizeSort: true,
							direction: diagnostic ? "desc" : "asc",
							blanks: "first",
						},
						{
							kind: "expression",
							expression: term(prop("patient", "case_name")),
							comparator: "text",
							direction: "desc",
							blanks: "last",
						},
					],
					limit: 5,
					offset: size - 5,
				},
				undefined,
				true,
				(instance, eligible) => {
					// Measure the reads after Android returns the projected fields.
					statements.length = 0;
					joined = instance.rows.map((row) => row.case_name).join(" | ");
					const cells = Object.fromEntries(
						eligible.map((id) => [id, id === ordinary ? middle : packed]),
					);
					return new Map([
						[
							androidSortField,
							{
								cells,
								shared: [joined],
								...(diagnostic && { failedIds: ids.slice(0, -2) }),
							},
						],
					]);
				},
			);
			// Successful É folds to e before m. The same spelling from a
			// failed calculation keeps its accent and sorts after m. Within
			// a tie, descending name opposes the final case ID tie-break.
			expect(page.totalRows).toBe(size);
			expect(page.rows.map((row) => row.case_id)).toEqual(
				diagnostic
					? ["002", "001", "000", ordinary, ids[size - 2]]
					: ["003", "002", "001", "000", ordinary],
			);
			const raw = diagnostic ? `<invalid xpath: ${joined}>` : joined;
			for (const row of page.rows)
				expect(row.calculated[androidSortField]).toBe(
					row.case_id === ordinary ? middle : raw,
				);

			expect(statements.length).toBeGreaterThan(0);
			let tempBlocks = 0;
			let visits = 0;
			for (const statement of statements) {
				const explained = await pgClient.query<{
					"QUERY PLAN": [{ Plan: SortPlan }];
				}>(
					`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${statement.sql}`,
					[...statement.parameters],
				);
				const { Plan: plan } = explained.rows[0]["QUERY PLAN"][0];
				tempBlocks += plan["Temp Written Blocks"];
				visits += rowsVisited(plan);
			}
			measurements.push({
				size,
				joinedBytes: Buffer.byteLength(joined),
				visits,
				tempBlocks,
			});
		}
		const details = JSON.stringify(measurements);
		expect(
			measurements.map((m) => m.tempBlocks),
			details,
		).toEqual([0, 0]);
		// Budget several scans, but never a scan of all IDs for each key.
		for (const m of measurements)
			expect(m.visits, details).toBeLessThan(80 * m.size);
	},
);

test.for([
	{ name: "plain value", cell: "x\0y", shared: [] },
	{ name: "literal piece", cell: [0, "x\0y"], shared: [roster] },
	{ name: "shared piece", cell: ["x", 0], shared: [`${roster}\0`] },
])(
	"Android Search refuses NUL in a $name inline and after a spill",
	async ({ cell, shared }, { db }) => {
		await db
			.insertInto("cases")
			.values(
				["first", "second", "bad"].map((case_id) => makeCaseRow({ case_id })),
			)
			.execute();
		for (const size of [1, 512 * 1024]) {
			// In the large read the second pair sends the first to Postgres
			// before the next batch appends anything to the dictionary.
			const dictionary: string[] = [];
			await expect(
				readAndroidSort(db, {
					cells: { first: "A".repeat(size), second: "B" },
					shared: dictionary,
					next() {
						dictionary.push(...shared);
						return { cells: { bad: cell }, shared: dictionary };
					},
				}),
			).rejects.toMatchObject({ name: "UnrepresentableSearchResultTextError" });
		}
	},
);
