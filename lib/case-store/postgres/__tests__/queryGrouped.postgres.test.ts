// lib/case-store/postgres/__tests__/queryGrouped.postgres.test.ts
//
// `PostgresCaseStore.queryGrouped` against a real database, because the
// behaviour under test IS the SQL: window functions, a dense rank, and
// a page window that counts groups.
//
// Every assertion here mirrors one runtime fact:
//
//   - `commcare-core/.../util/screen/EntityScreenHelper::initEntities`
//     filters, sorts, and only THEN calls `::groupEntities`, which
//     assigns each distinct key an ordinal equal to the map size at
//     first insertion and stably re-sorts on it. So groups follow
//     first-appearance order under the user's sort, and members keep
//     their post-sort order inside a group.
//   - `formplayer/.../beans/menus/EntityListResponse::getEntitiesForCurrentPage`
//     walks adjacent keys and counts boundaries, so the window is
//     groups and a returned group is always whole.
//   - `commcare-core/.../cases/entity/NodeEntityFactory::getEntity`
//     evaluates `string(./index/<id>)` to a plain `String`, which is
//     `""` for a case carrying no such index — every one of those
//     collapses into a single group.
//
// Per-test databases, for the same reason `store.test.ts` uses them:
// `insert` calls `db.transaction()`, which Kysely lowers to a literal
// `BEGIN` that cannot nest inside the shared-transaction fixture.

import { type Kysely, sql } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import type {
	CaseTileConnectionPredicate,
	CaseTilePositionOperand,
} from "@/lib/domain/caseTileConnectionTest";
import {
	eq,
	ifExpr,
	literal,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { TileGroupingAmbiguityError } from "../../errors";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import { buildCaseTypeMap, type SortKey } from "../../store";
import { PostgresCaseStore } from "../store";

const APP_ID = "app-grouped";
const PROJECT_ID = "project-grouped";

const HOUSEHOLD: CaseType = {
	name: "household",
	properties: [{ name: "village", label: proseText("Village") }],
};
const VISIT: CaseType = {
	name: "visit",
	properties: [{ name: "seen_on", label: proseText("Seen on") }],
};

const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "grouped_test_",
});

beforeEach(async () => {
	await dbHandle.pool.query(`
		INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES ('${APP_ID}', 'owner-a', '${PROJECT_ID}', 'Grouped', 'grouped')
	`);
});

it("uses Java's binary64 overflow, underflow and remainder in connection calculations", async () => {
	const cases = [
		["mod", "-8.2", "2.5", -8.2 % 2.5],
		["mod", "1e200", "1e-200", 1e200 % 1e-200],
		["mod", "1e308", "5e-324", 1e308 % 5e-324],
		["*", "1e308", "-2", Number.NEGATIVE_INFINITY],
		["*", "1e-308", "-1e-308", -0],
		["div", "5e-324", "-2", -0],
		["div", "0", "0", Number.NaN],
		["div", "1", "-0", Number.NEGATIVE_INFINITY],
	] as const;
	for (const [op, left, right, expected] of cases) {
		const { value } = await sql<{
			value: number;
		}>`select public.nova_device_float_math(
			${op}, (${left}::text)::float8, (${right}::text)::float8) as value`
			.execute(dbHandle.db as unknown as Kysely<Database>)
			.then(({ rows: [result] }) => result);
		expect(value, `${left} ${op} ${right}`).toBe(expected);
	}
});

function makeStore(): PostgresCaseStore {
	return new PostgresCaseStore({
		projectId: PROJECT_ID,
		actorUserId: "owner-a",
		ownerId: "owner-a",
		db: dbHandle.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

const schemas = () =>
	buildCaseTypeMap(buildSimpleBlueprint([HOUSEHOLD, VISIT], APP_ID));

/**
 * Two households with two visits each, plus one visit with no
 * household at all — the shape every assertion below reads.
 *
 * Names are chosen so an alphabetical sort by name INTERLEAVES the
 * households (Ada, Ben, Cal, Dot): a clustering re-sort that merely
 * followed the sort order would leave them interleaved, so any test
 * that sorts by name and then sees whole groups is really testing the
 * clustering.
 */
async function seed(
	store: PostgresCaseStore,
	southRelationship: "child" | "extension" = "child",
): Promise<{
	north: string;
	south: string;
}> {
	await store.applySchemaChange({
		appId: APP_ID,
		caseType: "household",
		caseTypeSchemas: schemas(),
	});
	await store.applySchemaChange({
		appId: APP_ID,
		caseType: "visit",
		caseTypeSchemas: schemas(),
	});

	const { caseId: north } = await store.insert({
		appId: APP_ID,
		row: {
			case_type: "household",
			case_name: "North",
			status: "open",
			properties: { village: "North" },
		},
	});
	const { caseId: south } = await store.insert({
		appId: APP_ID,
		row: {
			case_type: "household",
			case_name: "South",
			status: "open",
			properties: { village: "South" },
		},
	});

	// Interleaved on purpose: North, South, North, South by name.
	for (const [name, parent] of [
		["Ada", north],
		["Ben", south],
		["Cal", north],
		["Dot", south],
	] as const) {
		await store.insert({
			appId: APP_ID,
			parentRelationship: parent === south ? southRelationship : "child",
			row: {
				case_type: "visit",
				case_name: name,
				status: "open",
				parent_case_id: parent,
				properties: { seen_on: name },
			},
		});
	}
	// The parentless one, which the device puts in the empty-key group.
	await store.insert({
		appId: APP_ID,
		row: {
			case_type: "visit",
			case_name: "Eve",
			status: "open",
			properties: { seen_on: "Eve" },
		},
	});
	return { north, south };
}

const byName: SortKey[] = [
	{
		kind: "expression",
		expression: term(prop("visit", "case_name")),
		comparator: "text",
		direction: "asc",
		blanks: "first",
	},
];

it("pages Android companion matches after restore and preserves duplicate-key order", async () => {
	const store = makeStore();
	await seed(store);
	await dbHandle.pool.query(
		"UPDATE cases SET owner_id = $1 WHERE app_id = $2 AND case_name = $3",
		["another-worker", APP_ID, "Eve"],
	);
	const name = term(prop("visit", "case_name"));
	const key = {
		kind: "expression" as const,
		expression: ifExpr(
			eq(name, term(literal("Dot"))),
			term(literal("Ben")),
			name,
		),
	};
	const matches = new Map([
		["Eve", "inaccessible"],
		["Ben", "first"],
		["Ada", "second"],
		["absent", "no case"],
	]);
	const args = {
		appId: APP_ID,
		caseType: "visit",
		reading: CASEDB_READING,
		caseTypeSchemas: schemas(),
		restoreScope: { ownerIds: ["owner-a"] },
		sort: byName,
		limit: 2,
	};
	const first = await store.queryAndroidCalloutMatches(args, key, matches);
	expect(first.totalCount).toBe(3);
	expect(
		first.rows.map(({ case_name, calculated }) => [
			case_name,
			calculated["android-callout-strength"],
		]),
	).toEqual([
		["Ben", "first"],
		["Dot", "first"],
	]);
	const last = await store.queryAndroidCalloutMatches(
		{ ...args, offset: 8 },
		key,
		matches,
	);
	expect(last.offset).toBe(2);
	expect(last.rows.map(({ case_name }) => case_name)).toEqual(["Ada"]);
	const [ben, dot] = first.rows.map(({ case_id }) => case_id);
	const direct = await store.queryAndroidCalloutMatches(
		args,
		{ kind: "record-id" },
		new Map([[dot, "direct"]]),
	);
	expect(direct.rows.map(({ case_id }) => case_id)).toEqual([dot]);
	const affixed = await store.queryAndroidCalloutMatches(
		args,
		{ kind: "record-id", prefix: "id:", suffix: "-record" },
		new Map([
			[`id:${ben}-record`, "affixed"],
			[dot, "not affixed"],
		]),
	);
	expect(affixed.rows.map(({ case_id }) => case_id)).toEqual([ben]);
	expect(
		await store.queryAndroidCalloutMatches(args, undefined, matches),
	).toEqual({ rows: [], totalCount: 0, offset: 0 });
});

describe("PostgresCaseStore.queryGrouped", () => {
	it("clusters by first appearance under the user's sort", async () => {
		const store = makeStore();
		const { north, south } = await seed(store);

		const page = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "parent",
			sort: byName,
			groupOffset: 0,
			groupLimit: 10,
		});

		// Ada is first by name, so North is the first group; Ben is next,
		// so South is second; Eve's empty key appears last. Members keep
		// their post-sort order inside each group, which is what makes
		// Cal follow Ada rather than sorting to the front of its own group.
		expect(
			page.groups.map((group) => ({
				key: group.key,
				names: group.rows.map((row) => row.case_name),
			})),
		).toEqual([
			{ key: north, names: ["Ada", "Cal"] },
			{ key: south, names: ["Ben", "Dot"] },
			{ key: "", names: ["Eve"] },
		]);
		expect(page.totalGroups).toBe(3);
		expect(page.totalRows).toBe(5);
	});

	it("collapses every case with no such index into one group", async () => {
		const store = makeStore();
		await seed(store);

		// Grouping by an identifier nothing carries is the empty-key
		// hazard in its purest form: one group, holding everything.
		const page = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "host",
			sort: byName,
			groupOffset: 0,
			groupLimit: 10,
		});

		expect(page.groups).toHaveLength(1);
		expect(page.groups[0].key).toBe("");
		expect(page.groups[0].rows.map((row) => row.case_name)).toEqual([
			"Ada",
			"Ben",
			"Cal",
			"Dot",
			"Eve",
		]);
		expect(page.totalGroups).toBe(1);
	});

	it("groups separate connections that record the same case type", async () => {
		const store = makeStore();
		await seed(store);
		const page = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "parent",
			indexGroupKey: "case-type",
			sort: byName,
			groupOffset: 0,
			groupLimit: 10,
		});
		expect(
			page.groups.map(({ key, rows }) => [
				key,
				rows.map((row) => row.case_name),
			]),
		).toEqual([
			["household", ["Ada", "Ben", "Cal", "Dot"]],
			["", ["Eve"]],
		]);
		expect(page.totalGroups).toBe(2);
	});

	it("groups by the kind of the named connection and keeps the absent group", async () => {
		const store = makeStore();
		await seed(store, "extension");
		const page = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "parent",
			indexGroupKey: "relationship",
			sort: byName,
			groupOffset: 0,
			groupLimit: 10,
		});
		expect(
			page.groups.map(({ key, rows }) => [
				key,
				rows.map((row) => row.case_name),
			]),
		).toEqual([
			["child", ["Ada", "Cal"]],
			["extension", ["Ben", "Dot"]],
			["", ["Eve"]],
		]);
	});

	it("shares the empty group and missing count when a connection does not pass its condition", async () => {
		const store = makeStore();
		await seed(store, "extension");
		const test = {
			kind: "all",
			tests: [
				{ kind: "is", field: "case-type", value: "household" },
				{ kind: "is-not", field: "relationship", value: "extension" },
			],
		} satisfies NonNullable<
			Parameters<PostgresCaseStore["queryGrouped"]>[0]["indexTest"]
		>;
		const page = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "parent",
			indexGroupKey: "relationship",
			indexTest: test,
			sort: byName,
			groupOffset: 0,
			groupLimit: 10,
		});
		expect(
			page.groups.map(({ key, rows }) => [
				key,
				rows.map((row) => row.case_name),
			]),
		).toEqual([
			["child", ["Ada", "Cal"]],
			["", ["Ben", "Dot", "Eve"]],
		]);
		expect(
			await store.count({
				appId: APP_ID,
				caseType: "visit",
				missingIndexIdentifier: "parent",
				missingIndexTest: test,
			}),
		).toBe(3);
	});

	it("picks a wildcard connection in order after its filters and reports unqualified ambiguity", async () => {
		const store = makeStore();
		const { south } = await seed(store);
		const db = dbHandle.db as unknown as Kysely<Database>;
		const ada = await db
			.selectFrom("cases")
			.select("case_id")
			.where("app_id", "=", APP_ID)
			.where("case_name", "=", "Ada")
			.executeTakeFirstOrThrow();
		await db
			.insertInto("case_indices")
			.values({
				case_id: ada.case_id,
				ancestor_id: ` \t${south}\n`,
				identifier: "a.extension",
				relationship: "extension",
				target_case_type: "household",
				depth: 1,
			})
			.execute();
		const byConnectedCase = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "a.extension",
			indexTest: { kind: "is", field: "connected-case", value: south },
			sort: byName,
			groupOffset: 0,
			groupLimit: 10,
		});
		expect(
			byConnectedCase.groups.map(({ key, rows }) => [
				key,
				rows.map((row) => row.case_name),
			]),
		).toEqual([
			[south, ["Ada"]],
			["", ["Ben", "Cal", "Dot", "Eve"]],
		]);
		const read = (
			indexPredicates: CaseTileConnectionPredicate[] | undefined,
			groupOffset = 0,
		) =>
			store.queryGrouped({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: schemas(),
				indexIdentifier: "*",
				indexGroupKey: "relationship",
				indexPredicates,
				sort: byName,
				groupOffset,
				groupLimit: 10,
			});
		const names = async (indexPredicates: CaseTileConnectionPredicate[]) =>
			(await read(indexPredicates)).groups.map(({ key, rows }) => [
				key,
				rows.map(({ case_name }) => case_name),
			]);
		const first = { kind: "position", position: 1.9 } as const;
		const child = {
			kind: "is",
			field: "relationship",
			value: "child",
		} as const;
		await expect(read(undefined)).rejects.toBeInstanceOf(
			TileGroupingAmbiguityError,
		);
		await expect(read(undefined, 100)).rejects.toBeInstanceOf(
			TileGroupingAmbiguityError,
		);
		expect(await names([first])).toEqual([
			["extension", ["Ada"]],
			["child", ["Ben", "Cal", "Dot"]],
			["", ["Eve"]],
		]);
		expect(await names([child, first])).toEqual([
			["child", ["Ada", "Ben", "Cal", "Dot"]],
			["", ["Eve"]],
		]);
		expect(await names([first, child])).toEqual([
			["", ["Ada", "Eve"]],
			["child", ["Ben", "Cal", "Dot"]],
		]);

		const length = {
			kind: "compare-position",
			operation: "=",
			left: {
				operation: "string-length",
				text: {
					kind: "concat",
					parts: [
						{ kind: "connection", field: "relationship" },
						{ kind: "text", value: "😀" },
					],
				},
			},
			right: 7,
		} satisfies CaseTileConnectionPredicate;
		expect(await names([length, first])).toEqual(await names([child, first]));
		const evenPosition = {
			kind: "compare-position",
			operation: "=",
			left: { operation: "mod", left: "position", right: 2 },
			right: 0,
		} as const;
		const secondFromPosition = {
			kind: "calculate-position",
			value: {
				operation: "-",
				left: { operation: "*", left: "position", right: 2 },
				right: 1.8,
			},
		} as const;
		const second = { kind: "position", position: 2 } as const;
		expect(await names([evenPosition])).toEqual(await names([second]));
		expect(await names([secondFromPosition])).toEqual(await names([second]));
		expect(await names([child, evenPosition])).toEqual([
			["", ["Ada", "Ben", "Cal", "Dot", "Eve"]],
		]);
		const conditionalPosition = {
			kind: "calculate-position",
			value: {
				operation: "choose",
				when: child,
				yes: "position",
				no: 0,
			},
		} as const;
		expect(await names([conditionalPosition])).toEqual(await names([child]));
		const positionOrCondition = {
			kind: "choose",
			when: child,
			yes: {
				kind: "compare-position",
				operation: "=",
				left: { operation: "int", value: 1.9 },
				right: "position",
			},
			no: { kind: "constant", matches: true },
		} as const;
		expect(await names([positionOrCondition])).toEqual(await names([first]));
		const nan = { operation: "div", left: 0, right: 0 } as const;
		const positiveInfinity = { operation: "div", left: 1, right: 0 } as const;
		const negativeInfinity = {
			operation: "div",
			left: 1,
			right: { operation: "negate", value: 0 },
		} as const;
		const filters: [
			CaseTilePositionOperand,
			CaseTilePositionOperand,
			boolean,
		][] = [
			[{ operation: "+", left: 0.1, right: 0.2 }, 0.3, true],
			[nan, 0, false],
			[positiveInfinity, 2, true],
			[negativeInfinity, 0, false],
		];
		for (const [left, right, keep] of filters) {
			expect(
				await names([
					child,
					{ kind: "compare-position", operation: ">", left, right },
				]),
			).toEqual(
				await names(
					keep ? [child, first] : [child, { kind: "position", position: 0 }],
				),
			);
		}
		expect(
			await names([
				{
					kind: "position-truth",
					value: { operation: "div", left: "position", right: 1e13 },
				},
			]),
		).toEqual(await names([{ kind: "position", position: 0 }]));
		const firstByComparison = {
			kind: "compare-position",
			operation: "<",
			left: "position",
			right: 1.5,
		} as const;
		expect(await names([firstByComparison])).toEqual(await names([first]));
		expect(
			await names([{ kind: "each-position" }, child, firstByComparison]),
		).toEqual(await names([child, first]));
		expect(
			await names([{ kind: "all", tests: [child, firstByComparison] }]),
		).toEqual(await names([first, child]));
		const relationship = { kind: "connection", field: "relationship" } as const;
		const textLiteral = (value: string) => ({ kind: "text" as const, value });
		const childFirst = await names([child, first]);
		const firstChild = await names([first, child]);
		const joinedChild: CaseTileConnectionPredicate = {
			kind: "match-text",
			operation: "=",
			value: relationship,
			pattern: {
				kind: "concat",
				parts: [textLiteral("ch"), textLiteral("ild")],
			},
		};
		const match = { kind: "constant", matches: true } as const;
		const skip = { kind: "constant", matches: false } as const;
		expect(
			await names([
				{
					kind: "choose",
					when: { kind: "text-present", value: relationship },
					yes: joinedChild,
					no: skip,
				},
				first,
			]),
		).toEqual(childFirst);
		expect(
			await names([
				{ kind: "choose", when: joinedChild, yes: skip, no: match },
				first,
			]),
		).toEqual([
			["extension", ["Ada"]],
			["", ["Ben", "Cal", "Dot", "Eve"]],
		]);
		expect(
			await names([
				{ kind: "text-present", value: { kind: "concat", parts: [] } },
				first,
			]),
		).toEqual([["", ["Ada", "Ben", "Cal", "Dot", "Eve"]]]);
		expect(
			await names([
				child,
				{
					kind: "compare-position",
					operation: "=",
					left: "position",
					right: 1.0000000000005,
				},
			]),
		).toEqual(childFirst);
		expect(
			await names([
				child,
				{
					kind: "compare-position",
					operation: "=",
					left: "position",
					right: 1.0000000000015,
				},
			]),
		).toEqual([["", ["Ada", "Ben", "Cal", "Dot", "Eve"]]]);
		for (const [operation, pattern] of [
			["starts-with", "chi"],
			["ends-with", "ild"],
			["contains", "hil"],
		] as const) {
			const text: CaseTileConnectionPredicate = {
				kind: "match-text",
				operation,
				value: relationship,
				pattern: textLiteral(pattern),
			};
			expect(await names([text, first])).toEqual(childFirst);
			expect(await names([first, text])).toEqual(firstChild);
		}
		expect(
			await names([
				{
					kind: "match-text",
					operation: "contains",
					value: {
						kind: "concat",
						parts: [textLiteral("role:"), relationship],
					},
					pattern: textLiteral("ole:chi"),
				},
				first,
			]),
		).toEqual(childFirst);
		expect(
			await names([
				{
					kind: "match-text",
					operation: "contains",
					value: {
						kind: "concat",
						parts: Array.from({ length: 101 }, () => relationship),
					},
					pattern: textLiteral("child".repeat(101)),
				},
				first,
			]),
		).toEqual(childFirst);
		expect(
			await names([
				{
					kind: "match-text",
					operation: "contains",
					value: textLiteral("role:child"),
					pattern: relationship,
				},
				first,
			]),
		).toEqual(childFirst);
		expect(
			await names([
				{
					kind: "match-text",
					operation: "starts-with",
					value: relationship,
					pattern: textLiteral(""),
				},
				first,
			]),
		).toEqual(await names([first]));

		expect(
			await store.count({
				appId: APP_ID,
				caseType: "visit",
				missingIndexIdentifier: "*",
				missingIndexPredicates: [first, child],
			}),
		).toBe(2);

		const rawSearch = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "*",
			indexGroupKey: "relationship",
			unindexedSearchResults: true,
			sort: byName,
			groupOffset: 0,
			groupLimit: 10,
		});
		// The child attribute is absent in HQ Search XML. Ada's two edges
		// still return just one attribute, so the list needs no position filter.
		expect(
			rawSearch.groups.map(({ key, rows }) => [
				key,
				rows.map((row) => row.case_name),
			]),
		).toEqual([
			["extension", ["Ada"]],
			["", ["Ben", "Cal", "Dot", "Eve"]],
		]);
		const rawFilter = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "*",
			indexGroupKey: "case-type",
			indexTest: { kind: "text-present", value: relationship },
			unindexedSearchResults: true,
			sort: byName,
			groupOffset: 0,
			groupLimit: 10,
		});
		expect(
			rawFilter.groups.map(({ key, rows }) => [
				key,
				rows.map((row) => row.case_name),
			]),
		).toEqual([
			["household", ["Ada"]],
			["", ["Ben", "Cal", "Dot", "Eve"]],
		]);
	});

	it("pages by group, and a returned group is whole", async () => {
		const store = makeStore();
		const { north, south } = await seed(store);

		const first = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "parent",
			sort: byName,
			groupOffset: 0,
			groupLimit: 1,
		});
		// One group, BOTH its rows — a page of one group is two cases.
		expect(first.groups).toHaveLength(1);
		expect(first.groups[0].key).toBe(north);
		expect(first.groups[0].rows).toHaveLength(2);
		// The denominators describe the whole matching set, not the page.
		expect(first.totalGroups).toBe(3);
		expect(first.totalRows).toBe(5);

		const second = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "parent",
			sort: byName,
			groupOffset: 1,
			groupLimit: 1,
		});
		expect(second.groups.map((group) => group.key)).toEqual([south]);
		expect(second.totalGroups).toBe(3);
	});

	it("still reports the totals for a page past the end", async () => {
		const store = makeStore();
		await seed(store);

		const page = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "parent",
			sort: byName,
			groupOffset: 99,
			groupLimit: 10,
		});

		// An empty page that claimed zero groups would strand a pager with
		// no way back.
		expect(page.groups).toEqual([]);
		expect(page.totalGroups).toBe(3);
		expect(page.totalRows).toBe(5);
	});

	it("applies the authored filter before grouping", async () => {
		const store = makeStore();
		const { north } = await seed(store);

		const page = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "parent",
			predicate: eq(prop("visit", "seen_on"), literal("Ada")),
			sort: byName,
			groupOffset: 0,
			groupLimit: 10,
		});

		// A group's membership is a fact about the FILTERED set: North
		// holds one visit here, not two.
		expect(page.groups).toEqual([expect.objectContaining({ key: north })]);
		expect(page.groups[0].rows.map((row) => row.case_name)).toEqual(["Ada"]);
		expect(page.totalGroups).toBe(1);
		expect(page.totalRows).toBe(1);
	});

	it("orders the same way an ungrouped read does when nothing is sorted", async () => {
		const store = makeStore();
		await seed(store);

		const grouped = await store.queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			indexIdentifier: "parent",
			groupOffset: 0,
			groupLimit: 10,
		});
		const flat = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});

		const expectedGroups = new Map<string, typeof flat>();
		for (const row of flat) {
			const key = row.parent_case_id ?? "";
			const members = expectedGroups.get(key) ?? [];
			members.push(row);
			expectedGroups.set(key, members);
		}
		expect(grouped).toEqual({
			groups: [...expectedGroups].map(([key, rows]) => ({ key, rows })),
			listOrder: flat.map((row) => row.case_id),
			totalRows: flat.length,
			totalGroups: expectedGroups.size,
		});
	});

	it("names the page's cases in the list's own order, before the clustering", async () => {
		const store = makeStore();
		await seed(store);
		const read = (sort: SortKey[], groupOffset: number, groupLimit: number) =>
			store.queryGrouped({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: schemas(),
				indexIdentifier: "parent",
				sort,
				groupOffset,
				groupLimit,
			});
		const namesOf = async (page: Awaited<ReturnType<typeof read>>) => {
			const pageRows = page.groups.flatMap((group) => group.rows);
			// A permutation of the page's own case ids, whatever the window.
			expect([...page.listOrder].sort()).toEqual(
				pageRows.map((row) => row.case_id).sort(),
			);
			const names = new Map(
				pageRows.map((row) => [row.case_id, row.case_name]),
			);
			return page.listOrder.map((caseId) => names.get(caseId));
		};

		const whole = await read(byName, 0, 10);
		// The groups read Ada, Cal, Ben, Dot, Eve; the list's own order is the
		// sort's, so an order built from the clustered rows fails here.
		expect(
			whole.groups.flatMap((group) => group.rows.map((row) => row.case_name)),
		).toEqual(["Ada", "Cal", "Ben", "Dot", "Eve"]);
		expect(await namesOf(whole)).toEqual(["Ada", "Ben", "Cal", "Dot", "Eve"]);
		const flat = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
			caseTypeSchemas: schemas(),
			sort: byName,
		});
		expect(whole.listOrder).toEqual(flat.map((row) => row.case_id));

		// A page of one group names that group's cases alone.
		expect(await namesOf(await read(byName, 0, 1))).toEqual(["Ada", "Cal"]);

		// A page past the end names none.
		expect((await read(byName, 99, 10)).listOrder).toEqual([]);

		// Under a descending sort the list's own order reverses.
		const descending = await read([{ ...byName[0], direction: "desc" }], 0, 10);
		expect(await namesOf(descending)).toEqual([
			"Eve",
			"Dot",
			"Cal",
			"Ben",
			"Ada",
		]);
	});

	it.each(["my-parent", "my.parent"])(
		"groups by the full connection identifier %s",
		async (identifier) => {
			const store = makeStore();
			const { north, south } = await seed(store);
			await dbHandle.pool.query(
				"UPDATE case_indices SET identifier = $1 WHERE identifier = $2",
				[identifier, "parent"],
			);

			const grouped = await store.queryGrouped({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
				caseTypeSchemas: schemas(),
				indexIdentifier: identifier,
				sort: byName,
				groupOffset: 0,
				groupLimit: 10,
			});
			expect(grouped.groups.map((group) => group.key)).toEqual([
				north,
				south,
				"",
			]);
			expect(
				grouped.groups.map((group) => group.rows.map((row) => row.case_name)),
			).toEqual([["Ada", "Cal"], ["Ben", "Dot"], ["Eve"]]);
		},
	);

	it("counts the cases that carry no such index", async () => {
		const store = makeStore();
		await seed(store);

		// Exactly one visit has no household: the number the authoring
		// surface shows beside "these all group together".
		expect(
			await store.count({
				appId: APP_ID,
				caseType: "visit",
				missingIndexIdentifier: "parent",
			}),
		).toBe(1);

		// An identifier nothing carries measures the whole population,
		// which is the honest answer rather than zero.
		expect(
			await store.count({
				appId: APP_ID,
				caseType: "visit",
				missingIndexIdentifier: "host",
			}),
		).toBe(5);
	});

	// A datum's order belongs to an automatic selection, which draws no
	// list; a grouped page is a list a worker sees. `GroupedQueryArgs` leaves
	// the order out, and the one grouped read that takes `QueryArgs` refuses
	// it rather than drop it.
	it("refuses a grouped search result page in a datum's order", async () => {
		await expect(
			makeStore().querySearchResults(
				{
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "visit",
					datumOrder: true,
				},
				{ indexIdentifier: "parent" },
			),
		).rejects.toThrow(/datum's order/);
	});
});
