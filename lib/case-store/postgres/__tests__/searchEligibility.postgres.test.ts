import { testUuid } from "@/__tests__/helpers/uuid";
import { literal, lt, term } from "@/lib/domain/expression/builders";
import { SEARCH_READING } from "@/lib/domain/expression/temporalType";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { expect, makeCaseRow, test } from "../../sql/__tests__/setup";
import type { ProjectSearchSort } from "../../store";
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

test("Android normalizes successful Search sort values and compares the same text raw when it is a diagnostic", async ({
	db,
}) => {
	const store = new PostgresCaseStore({
		db,
		projectId: "project-test",
		actorUserId: "actor",
		ownerId: "owner-test",
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	const success = crypto.randomUUID();
	const middle = crypto.randomUUID();
	const failure = crypto.randomUUID();
	await db
		.insertInto("cases")
		.values(
			[success, middle, failure].map((id) => makeCaseRow({ case_id: id })),
		)
		.execute();
	const field = testUuid("android-diagnostic");
	const column = {
		shared: ["<invalid xpath: "],
		cells: {
			[success]: [0, "é>"],
			[middle]: [0, "m>"],
			[failure]: "<invalid xpath: é>",
		},
		failedIds: [failure],
	};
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
					normalizeSort: true,
					direction: "asc",
					blanks: "first",
				},
			],
			limit: 3,
		},
		undefined,
		true,
		() => new Map([[field, column]]),
	);
	expect(page.rows.map((row) => [row.case_id, row.calculated[field]])).toEqual([
		[success, "<invalid xpath: é>"],
		[middle, "<invalid xpath: m>"],
		[failure, "<invalid xpath: é>"],
	]);
});
