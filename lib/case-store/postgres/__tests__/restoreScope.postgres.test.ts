// lib/case-store/postgres/__tests__/restoreScope.postgres.test.ts
//
// `QueryArgs.restoreScope` through the real store: the outer scan, the count
// that has to agree with it, the hold's independence from the graph, and the
// relation walks — which are where scoping is easiest to get half-right.
//
// The closure's own rules are pinned against CommCare HQ's 45-graph
// acceptance table in `lib/case-store/sql/__tests__/compileRestoreScope.harness`.
// Nothing here re-tests liveness; these are the store's contracts.

import { Kysely, PostgresDialect, type PostgresPool } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import {
	ancestorPath,
	and,
	anyRelationPath,
	arith,
	concat,
	count as countOf,
	eq,
	exists,
	gt,
	literal,
	neq,
	or,
	prop,
	relationStep,
	subcasePath,
	term,
} from "@/lib/domain/expression/builders";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import type { RelationPath } from "@/lib/domain/expression/types";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import { PostgresCaseStore } from "../store";

const h = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "restore_store_",
});

const APP_ID = "restore-scope-app";
const PROJECT_ID = "restore-scope-project";
/** The worker previewing. Their device holds the closure of what they own. */
const WORKER = "worker-a";
/** A colleague. Their cases are in the tenant and not on this worker's device. */
const OTHER = "worker-b";

const schemas = new Map<string, CaseType>([
	[
		"household",
		{
			name: "household",
			properties: [
				{
					name: "village",
					label: { parts: [{ kind: "text", text: "Village" }] },
				},
				{
					name: "district",
					label: { parts: [{ kind: "text", text: "District" }] },
				},
			],
		},
	],
	[
		"patient",
		{
			name: "patient",
			parent_type: "household",
			properties: [
				{
					name: "village",
					label: { parts: [{ kind: "text", text: "Village" }] },
				},
				{
					name: "district",
					label: { parts: [{ kind: "text", text: "District" }] },
				},
			],
		},
	],
]);

beforeEach(async () => {
	await h.pool.query(
		`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		 VALUES ($1, 'member', $2, 'Restore', 'restore')`,
		[APP_ID, PROJECT_ID],
	);
});

function store() {
	return new PostgresCaseStore({
		projectId: PROJECT_ID,
		actorUserId: "member",
		ownerId: WORKER,
		db: h.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

async function addCase(args: {
	id: string;
	caseType: string;
	owner: string | null;
	status?: string | null;
	village?: string;
	district?: string;
	projectId?: string;
	appId?: string;
}): Promise<void> {
	await h.pool.query(
		`INSERT INTO cases
		 (case_id, app_id, project_id, owner_id, case_type, case_name, status, properties)
		 VALUES ($1, $2, $3, $4, $5, $1, $6, $7::jsonb)`,
		[
			args.id,
			args.appId ?? APP_ID,
			args.projectId ?? PROJECT_ID,
			args.owner,
			args.caseType,
			args.status ?? "open",
			JSON.stringify({ village: args.village, district: args.district }),
		],
	);
}

async function addEdge(args: {
	caseId: string;
	ancestorId: string;
	identifier: string;
	relationship: "child" | "extension";
}): Promise<void> {
	await h.pool.query(
		`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		 SELECT $1, ancestor.case_id, ancestor.case_type, $3, $4, 1
		 FROM cases AS ancestor WHERE ancestor.case_id = $2
		 AND ancestor.app_id = $5 AND ancestor.project_id = $6`,
		[
			args.caseId,
			args.ancestorId,
			args.identifier,
			args.relationship,
			APP_ID,
			PROJECT_ID,
		],
	);
}

const RESTORE = { ownerIds: [WORKER] } as const;

describe("the outer scan", () => {
	it("uses the reached host scalar in either operand and in composed restored conditions", async () => {
		for (const [id, village] of [
			["host-north", "north"],
			["host-south", "south"],
		])
			await addCase({ id, caseType: "household", village, owner: WORKER });
		for (const [id, village] of [
			["first", "south"],
			["second", "south"],
			["wrong-index", "north"],
			["missing-index", "north"],
		])
			await addCase({ id, caseType: "patient", village, owner: WORKER });
		await addCase({
			id: "other-worker",
			caseType: "patient",
			village: "north",
			owner: OTHER,
		});
		for (const [caseId, ancestorId, identifier, relationship] of [
			["first", "host-north", "host", "extension"],
			["second", "host-south", "host", "child"],
			["wrong-index", "host-north", "parent", "child"],
		] as const)
			await addEdge({ caseId, ancestorId, identifier, relationship });
		const host = {
			...prop("patient", "village", ancestorPath(relationStep("host"))),
			readReached: true as const,
		};
		const field = prop("patient", "village");
		const records = store();
		for (const [predicate, visible] of [
			[neq(host, literal("north")), ["missing-index", "second", "wrong-index"]],
			[eq(host, literal("")), ["missing-index", "wrong-index"]],
			[eq(field, host), ["second"]],
			[
				or(
					eq(host, literal("north")),
					and(eq(field, literal("north")), eq(host, literal(""))),
				),
				["first", "missing-index", "wrong-index"],
			],
			[
				eq(concat(term(host), term(literal("!"))), literal("south!")),
				["second"],
			],
		] as const) {
			const args = {
				appId: APP_ID,
				caseType: "patient",
				caseTypeSchemas: schemas,
				reading: CASEDB_READING,
				restoreScope: RESTORE,
				predicate,
			};
			expect(
				(await records.query(args)).map(({ case_id }) => case_id).sort(),
			).toEqual(visible);
			expect(await records.count(args)).toBe(visible.length);
		}
	});

	it("restores an unassigned dependency with the last modifying worker", async () => {
		await addCase({ id: "child", caseType: "patient", owner: WORKER });
		for (const id of ["parent", "unrelated"])
			await addCase({ id, caseType: "household", owner: null });
		await h.pool.query(
			"UPDATE cases SET modified_by = $1 WHERE case_type = 'household' AND app_id = $2 AND project_id = $3",
			[OTHER, APP_ID, PROJECT_ID],
		);
		await addEdge({
			caseId: "child",
			ancestorId: "parent",
			identifier: "parent",
			relationship: "child",
		});
		const parents = await store().query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "household",
			restoreScope: RESTORE,
		});
		expect(
			parents.map((row) => [row.case_id, row.owner_id, row.modified_by]),
		).toEqual([["parent", null, OTHER]]);
	});
	it("shows the worker's own cases and nothing else, and counts what it shows", async () => {
		await addCase({ id: "mine-1", caseType: "patient", owner: WORKER });
		await addCase({ id: "mine-2", caseType: "patient", owner: WORKER });
		await addCase({ id: "theirs", caseType: "patient", owner: OTHER });

		const rows = await store().query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			restoreScope: RESTORE,
		});
		expect(rows.map((row) => row.case_id).sort()).toEqual(["mine-1", "mine-2"]);

		// `count` and `query` compile the closure independently. A divergence
		// would reach the worker as a list of two under a heading that says
		// three, so the agreement is the contract, not an implementation detail.
		await expect(
			store().count({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				restoreScope: RESTORE,
			}),
		).resolves.toBe(2);
	});

	it("selects a case by its restored type while Search reads the submitted spelling", async () => {
		const padded = "\t patient \r";
		await addCase({ id: "plain", caseType: "patient", owner: WORKER });
		await addCase({ id: "padded", caseType: padded, owner: WORKER });
		await addCase({
			id: "nonbreaking",
			caseType: "\u00a0patient\u00a0",
			owner: WORKER,
		});
		await addCase({ id: "outside", caseType: padded, owner: OTHER });
		await addCase({ id: "parent", caseType: "  household  ", owner: WORKER });
		await addEdge({
			caseId: "padded",
			ancestorId: "parent",
			identifier: "parent",
			relationship: "child",
		});
		const base = {
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: schemas,
			restoreScope: RESTORE,
		};
		const local = {
			...base,
			reading: CASEDB_READING,
			predicate: eq(
				{ kind: "case-row-type" },
				{ kind: "case-type", caseType: "patient" },
			),
		};
		const records = store();
		const restored = await records.query(local);
		expect(restored.map((row) => [row.case_id, row.case_type]).sort()).toEqual([
			["padded", padded],
			["plain", "patient"],
		]);
		await expect(records.count(local)).resolves.toBe(2);
		const byParent = {
			...local,
			parentCases: { caseType: "household", caseIds: ["parent"] },
			predicate: exists(
				ancestorPath(relationStep("parent", "household")),
				eq(
					{ kind: "case-row-type" },
					{ kind: "case-type", caseType: "household" },
				),
			),
		};
		await expect(records.count(byParent)).resolves.toBe(1);
		expect((await records.query(byParent)).map((row) => row.case_id)).toEqual([
			"padded",
		]);
		const search = { ...base, reading: SEARCH_READING };
		await expect(records.count(search)).resolves.toBe(1);
		expect((await records.query(search)).map((row) => row.case_id)).toEqual([
			"plain",
		]);
		const { rows } = await h.pool.query(
			"select case_type from cases where case_id = 'padded'",
		);
		expect(rows).toEqual([{ case_type: padded }]);
	});

	it.each([
		{ threshold: 1, divide: false },
		{ threshold: 2, divide: false },
		{ threshold: 1, divide: true },
	])(
		"counts past a threshold of $threshold visible cases across pages (division $divide)",
		async ({ threshold, divide }) => {
			const records = store();
			const restored = countOf({
				kind: "cases",
				source: "casedb",
				where: [
					eq(
						{ kind: "case-row-type" },
						{ kind: "case-type", caseType: "patient" },
					),
				],
			});
			const args = {
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "patient",
				caseTypeSchemas: schemas,
				restoreScope: RESTORE,
				predicate: gt(
					restored,
					divide
						? arith("div", term(literal(2)), restored)
						: literal(threshold),
				),
			} as const;
			await addCase({ id: "other-worker", caseType: "patient", owner: OTHER });
			await addCase({ id: "other-type", caseType: "household", owner: WORKER });
			await expect(records.count(args)).resolves.toBe(0);
			await addCase({ id: "mine-first", caseType: "patient", owner: WORKER });
			if (threshold === 2)
				await addCase({ id: "mine-third", caseType: "patient", owner: WORKER });
			await expect(records.query(args)).resolves.toEqual([]);
			await expect(records.count(args)).resolves.toBe(0);

			await addCase({ id: "mine-second", caseType: "patient", owner: WORKER });
			await expect(records.count(args)).resolves.toBe(threshold + 1);
			const first = await records.query({ ...args, limit: 1 });
			const second = await records.query({ ...args, limit: 1, offset: 1 });
			expect([...first, ...second].map((row) => row.case_id).sort()).toEqual([
				"mine-first",
				"mine-second",
			]);

			await h.pool.query(
				`INSERT INTO parked_case_values
			 (app_id, case_id, case_type, property, original_value, reason, from_type, to_type)
			 VALUES ($1, 'mine-second', 'patient', 'size', '"big"', 'retype', 'text', 'integer')`,
				[APP_ID],
			);
			await expect(records.query(args)).resolves.toEqual([]);
			await expect(records.count(args)).resolves.toBe(0);
		},
	);

	it("counts differing text properties on restored cases and treats missing text as blank", async () => {
		for (const [id, village, district, owner] of [
			["different", "a", "b", WORKER],
			["equal", "a", "a", WORKER],
			["one-missing", "a", undefined, WORKER],
			["blank-and-missing", "", undefined, WORKER],
			["both-missing", undefined, undefined, WORKER],
			["outside-restore", "a", "b", OTHER],
		] as const) {
			await addCase({ id, caseType: "patient", owner, village, district });
		}
		const counts = await store().query({
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: schemas,
			restoreScope: RESTORE,
			calculated: [
				{
					uuid: "different-text",
					deviceText: true,
					expression: countOf({
						kind: "cases",
						source: "casedb",
						where: [
							eq(
								{ kind: "case-row-type" },
								{ kind: "case-type", caseType: "patient" },
							),
							neq(prop("patient", "village"), prop("patient", "district")),
						],
					}),
				},
			],
		});
		expect(counts).toHaveLength(5);
		expect(
			counts.map((row) => Number(row.calculated?.["different-text"])),
		).toEqual([2, 2, 2, 2, 2]);
	});

	it("uses the restored row scope for filtered counts across types and preserves Core's zero division", async () => {
		const records = store();
		await addCase({ id: "alice", caseType: "patient", owner: WORKER });
		await addCase({ id: "bob", caseType: "patient", owner: WORKER });
		await addCase({
			id: "elsewhere",
			caseType: "household",
			owner: OTHER,
			village: "e!",
			district: "e",
		});
		const byType = (caseType: string) =>
			eq({ kind: "case-row-type" }, { kind: "case-type", caseType });
		const patients = countOf({
			kind: "cases",
			source: "casedb",
			where: [byType("patient")],
		});
		const households = countOf({
			kind: "cases",
			source: "casedb",
			where: [
				eq(
					prop("household", "village"),
					concat(term(prop("household", "district")), term(literal("!"))),
				),
				byType("household"),
			],
		});
		const args = {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: schemas,
			restoreScope: RESTORE,
		};
		const offered = (dividend: number) =>
			records.count({
				...args,
				predicate: gt(
					patients,
					arith("div", term(literal(dividend)), households),
				),
			});
		await expect(offered(2)).resolves.toBe(0);
		await expect(offered(0)).resolves.toBe(0);
		await expect(offered(-2)).resolves.toBe(2);
		const infinity = arith("div", term(literal(1)), households);
		await expect(
			records.count({ ...args, predicate: eq(infinity, infinity) }),
		).resolves.toBe(0);
		await expect(
			records.count({
				...args,
				predicate: gt(
					arith("*", infinity, term(literal(0))),
					term(literal(-1)),
				),
			}),
		).resolves.toBe(0);
		await addCase({
			id: "matches",
			caseType: "household",
			owner: WORKER,
			village: "e!",
			district: "e",
		});
		await addCase({
			id: "misses",
			caseType: "household",
			owner: WORKER,
			village: "west",
			district: "w",
		});
		await expect(offered(2)).resolves.toBe(0);
		await addCase({
			id: "also-matches",
			caseType: "household",
			owner: WORKER,
			village: "n!",
			district: "n",
		});
		await expect(offered(2)).resolves.toBe(2);
		const rows = await records.query({
			...args,
			calculated: [
				{ uuid: "others", expression: households, deviceText: true },
			],
		});
		expect(rows.map((row) => Number(row.calculated?.others))).toEqual([2, 2]);
	});

	it.each([false, true])(
		"displays the population count from the worker’s whole restored type (filtered %s)",
		async (filtered) => {
			const list = store();
			await addCase({
				id: "mine-alpha",
				caseType: "patient",
				owner: WORKER,
				village: "north",
			});
			await addCase({ id: "mine-beta", caseType: "patient", owner: WORKER });
			await addCase({
				id: "another-worker",
				caseType: "patient",
				owner: OTHER,
				village: "north",
			});
			await addCase({
				id: "other-type",
				caseType: "household",
				owner: WORKER,
				village: "north",
			});
			const args = {
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "patient",
				caseTypeSchemas: schemas,
				restoreScope: RESTORE,
				calculated: [
					{
						uuid: "restored-count",
						deviceText: true as const,
						expression: countOf({
							kind: "cases",
							source: "casedb",
							where: [
								eq(
									{ kind: "case-row-type" },
									{ kind: "case-type", caseType: "patient" },
								),
								...(filtered
									? [eq(prop("patient", "village"), literal("north"))]
									: []),
							],
						}),
					},
				],
				limit: 1,
			};
			const first = await list.query(args);
			const second = await list.query({ ...args, offset: 1 });
			expect(
				[...first, ...second].map((row) => [
					row.case_id,
					String(row.calculated?.["restored-count"]),
				]),
			).toEqual([
				["mine-alpha", filtered ? "1" : "2"],
				["mine-beta", filtered ? "1" : "2"],
			]);
		},
	);

	it("reads the whole tenant when no restore scope is supplied", async () => {
		await addCase({ id: "mine", caseType: "patient", owner: WORKER });
		await addCase({ id: "theirs", caseType: "patient", owner: OTHER });

		// No `restoreScope` is not a weaker restore — it is a different
		// question. The case workspace, sample data, and the rename preflight
		// are not standing at a device.
		const rows = await store().query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(rows.map((row) => row.case_id).sort()).toEqual(["mine", "theirs"]);
	});

	it("pages the restricted population, each row exactly once", async () => {
		for (let i = 0; i < 5; i += 1) {
			await addCase({ id: `mine-${i}`, caseType: "patient", owner: WORKER });
			await addCase({ id: `theirs-${i}`, caseType: "patient", owner: OTHER });
		}

		const page = async (offset: number) =>
			(
				await store().query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "patient",
					restoreScope: RESTORE,
					limit: 2,
					offset,
				})
			).map((row) => row.case_id);

		// LIMIT/OFFSET must see the restricted population. Filtering after the
		// page is cut would hand back short pages and skip rows entirely.
		const seen = [...(await page(0)), ...(await page(2)), ...(await page(4))];
		expect(seen.sort()).toEqual([
			"mine-0",
			"mine-1",
			"mine-2",
			"mine-3",
			"mine-4",
		]);
	});

	it("crosses case types on the way in, then lists the type asked for", async () => {
		await addCase({ id: "household", caseType: "household", owner: OTHER });
		await addCase({ id: "patient", caseType: "patient", owner: WORKER });
		await addEdge({
			caseId: "patient",
			ancestorId: "household",
			identifier: "parent",
			relationship: "child",
		});

		// The household is nobody's owned case, and the device holds it anyway
		// because its child is owned — that is the whole point of a closure.
		const households = await store().query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "household",
			restoreScope: RESTORE,
		});
		expect(households.map((row) => row.case_id)).toEqual(["household"]);
	});
});

describe("the grouped read", () => {
	it("groups only the cases the device holds", async () => {
		// Two households, one visit each. The worker owns one visit; the other
		// household's visit belongs to a colleague.
		await addCase({ id: "hh-mine", caseType: "household", owner: OTHER });
		await addCase({ id: "hh-theirs", caseType: "household", owner: OTHER });
		await addCase({ id: "visit-mine", caseType: "patient", owner: WORKER });
		await addCase({ id: "visit-theirs", caseType: "patient", owner: OTHER });
		for (const [visit, household] of [
			["visit-mine", "hh-mine"],
			["visit-theirs", "hh-theirs"],
		] as const) {
			await addEdge({
				caseId: visit,
				ancestorId: household,
				identifier: "parent",
				relationship: "child",
			});
		}

		const grouped = await store().queryGrouped({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			indexIdentifier: "parent",
			groupOffset: 0,
			groupLimit: 10,
			restoreScope: RESTORE,
		});

		// A grouped case list is a DRAWING of the same read, so it inherits the
		// restore from the shared `buildCaseSelect` rather than re-deriving it.
		// This test exists because the caller reached the grouped path through
		// its own early return and could have dropped the scope there without
		// anything else noticing.
		expect(
			grouped.groups.flatMap((group) => group.rows.map((row) => row.case_id)),
		).toEqual(["visit-mine"]);
		expect(grouped.totalRows).toBe(1);
	});
});

describe("the hold", () => {
	it("keeps a held case out of the list while it still relays liveness", async () => {
		// household <-- patient(owned). The household is held.
		await addCase({ id: "household", caseType: "household", owner: OTHER });
		await addCase({ id: "sibling", caseType: "patient", owner: OTHER });
		await addCase({ id: "owned", caseType: "patient", owner: WORKER });
		await addEdge({
			caseId: "owned",
			ancestorId: "household",
			identifier: "parent",
			relationship: "child",
		});
		await addEdge({
			caseId: "sibling",
			ancestorId: "household",
			identifier: "parent",
			relationship: "child",
		});
		await addCase({ id: "extension", caseType: "patient", owner: OTHER });
		await addEdge({
			caseId: "extension",
			ancestorId: "household",
			identifier: "host",
			relationship: "extension",
		});
		await h.pool.query(
			`INSERT INTO parked_case_values
			 (app_id, case_id, case_type, property, original_value, reason, from_type, to_type)
			 VALUES ($1, 'household', 'household', 'size', '"big"', 'retype', 'text', 'integer')`,
			[APP_ID],
		);

		// Restore membership is a fact about the device; parking ONE property
		// value must not drop a whole subtree out of what the preview shows.
		// So the hold is an outer filter, never a filter inside the closure.
		const households = await store().query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "household",
			restoreScope: RESTORE,
		});
		expect(households).toEqual([]);

		const revealed = await store().query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "household",
			restoreScope: RESTORE,
			includeHeld: true,
		});
		expect(revealed.map((row) => row.case_id)).toEqual(["household"]);

		// The sibling is NOT on the device, and that is the closure being
		// right rather than the hold interfering: liveness propagates up from a
		// live child and down only along EXTENSION edges, so an available
		// parent never enlivens its other children
		// (`livequery.py::has_live_extension`'s own docstring says so). The
		// household is here because its owned child pulled it in, and it stops
		// there.
		const patients = await store().query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			restoreScope: RESTORE,
		});
		expect(patients.map((row) => row.case_id).sort()).toEqual([
			"extension",
			"owned",
		]);
	});
});

describe("the emitted statement", () => {
	it("declares the closure once, however many walks read it", async () => {
		await addCase({ id: "household", caseType: "household", owner: WORKER });
		await addCase({ id: "visit", caseType: "patient", owner: WORKER });
		await addEdge({
			caseId: "visit",
			ancestorId: "household",
			identifier: "visit",
			relationship: "child",
		});

		const statements: string[] = [];
		const logging = new Kysely<Database>({
			dialect: new PostgresDialect({
				pool: h.pool as unknown as PostgresPool,
			}),
			log: (event) => {
				statements.push(event.query.sql);
			},
		});
		const rows = await new PostgresCaseStore({
			projectId: PROJECT_ID,
			actorUserId: "member",
			ownerId: WORKER,
			db: logging,
			sampleGenerator: new HeuristicCaseGenerator(),
		}).query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "household",
			caseTypeSchemas: schemas,
			// Two independent walks over one statement, so a per-walk copy of
			// the closure would show up as three declarations rather than one.
			predicate: and(
				exists(subcasePath("visit", "patient")),
				gt(countOf(anyRelationPath("visit", "patient")), literal(0)),
			),
			restoreScope: RESTORE,
		});
		// No `destroy()` — this wrapper shares the harness's pool, and the
		// harness owns closing it.
		expect(rows.map((row) => row.case_id)).toEqual(["household"]);
		const [statement] = statements;
		expect(statement).toBeDefined();
		// A Kysely creator carries its `WITH` clause into every query built
		// from it, so handing the CTE-bearing creator to the compile context
		// silently gives each leaf subquery its own copy of the closure —
		// correct results, recomputed per walk. It surfaces as a syntax error
		// only inside a `UNION` branch, which is one relation kind out of four.
		expect(statement?.match(/with recursive/gi) ?? []).toHaveLength(1);
	});
});

describe("relation walks", () => {
	it("filters and counts the actual host in the same app and Project", async () => {
		await addCase({
			id: "north",
			caseType: "household",
			owner: OTHER,
			village: "north",
		});
		await addCase({
			id: "south",
			caseType: "household",
			owner: OTHER,
			village: "south",
		});
		await h.pool.query(`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
			VALUES ('foreign-app', 'other-member', 'different-project', 'Foreign', 'foreign')`);
		await addCase({
			id: "foreign",
			caseType: "household",
			owner: OTHER,
			village: "north",
			projectId: "different-project",
			appId: "foreign-app",
		});
		await addCase({
			id: "first",
			caseType: "patient",
			owner: WORKER,
			village: "south",
		});
		await addCase({
			id: "second",
			caseType: "patient",
			owner: WORKER,
			village: "south",
		});
		await addCase({
			id: "own",
			caseType: "patient",
			owner: WORKER,
			village: "north",
		});
		await addCase({
			id: "other-index",
			caseType: "patient",
			owner: WORKER,
			village: "north",
		});
		await addCase({
			id: "bad-host",
			caseType: "patient",
			owner: WORKER,
			village: "north",
		});

		await addEdge({
			caseId: "first",
			ancestorId: "north",
			identifier: "host",
			relationship: "extension",
		});
		await addEdge({
			caseId: "second",
			ancestorId: "south",
			identifier: "host",
			relationship: "child",
		});
		await addEdge({
			caseId: "other-index",
			ancestorId: "north",
			identifier: "parent",
			relationship: "child",
		});
		// The legacy edge table carries no Project key. The relation lookup
		// must refuse an older or inconsistent edge into another Project.
		await h.pool.query(`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		VALUES ('bad-host', 'foreign', 'household', 'host', 'child', 1)`);

		const predicate = eq(
			{
				...prop("patient", "village", ancestorPath(relationStep("host"))),
				readReached: true,
			},
			literal("north"),
		);
		const args = {
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: schemas,
			restoreScope: RESTORE,
			predicate,
		};
		const list = store();
		const selected = async () =>
			(await list.query(args)).map((row) => row.case_id);
		expect(await selected()).toEqual(["first"]);
		await expect(list.count(args)).resolves.toBe(1);

		await h.pool.query(`UPDATE case_indices SET ancestor_id =
			CASE case_id WHEN 'first' THEN 'south' ELSE 'north' END
			WHERE identifier = 'host' AND case_id IN ('first', 'second')`);
		expect(await selected()).toEqual(["second"]);
		await expect(list.count(args)).resolves.toBe(1);
	});

	/**
	 * Anchor `household` is live. `far` is a relative of the anchor that the
	 * worker's device does NOT hold, reachable by each relation kind. A walk
	 * that forgets the restore counts it.
	 */
	async function seedAnchorWithUnheldRelative(): Promise<void> {
		await addCase({ id: "household", caseType: "household", owner: WORKER });
		await addCase({ id: "far", caseType: "patient", owner: OTHER });
	}

	const cases: ReadonlyArray<{
		readonly kind: string;
		readonly path: RelationPath;
		readonly seed: () => Promise<void>;
	}> = [
		{
			kind: "subcase",
			path: subcasePath("visit", "patient"),
			// `far` indexes UP at the anchor, so the walk finds it going down.
			// A live case's children need NOT be live — HQ's own
			// `has_live_extension` says an available parent cannot enliven its
			// children — so this is where an unscoped walk over-counts.
			seed: async () =>
				addEdge({
					caseId: "far",
					ancestorId: "household",
					identifier: "visit",
					relationship: "child",
				}),
		},
		{
			kind: "any-relation",
			path: anyRelationPath("visit", "patient"),
			seed: async () =>
				addEdge({
					caseId: "far",
					ancestorId: "household",
					identifier: "visit",
					relationship: "child",
				}),
		},
	];

	for (const { kind, path, seed } of cases) {
		it(`excludes a non-live relative reached by ${kind}`, async () => {
			await seedAnchorWithUnheldRelative();
			await seed();

			const withScope = await store().query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "household",
				caseTypeSchemas: schemas,
				predicate: exists(path),
				restoreScope: RESTORE,
			});
			expect(withScope).toEqual([]);

			// Same document, same predicate, no restore: the relative is really
			// there. Without this half the assertion above would pass on a
			// walk that is simply broken.
			const withoutScope = await store().query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "household",
				caseTypeSchemas: schemas,
				predicate: exists(path),
			});
			expect(withoutScope.map((row) => row.case_id)).toEqual(["household"]);
		});
	}

	it("counts only the related cases the device holds", async () => {
		await addCase({ id: "household", caseType: "household", owner: WORKER });
		await addCase({ id: "held-visit", caseType: "patient", owner: WORKER });
		await addCase({ id: "far-visit", caseType: "patient", owner: OTHER });
		for (const id of ["held-visit", "far-visit"]) {
			await addEdge({
				caseId: id,
				ancestorId: "household",
				identifier: "visit",
				relationship: "child",
			});
		}

		// This is the bug the scoping exists to remove: "households with more
		// than one visit" would list a household whose second visit the worker
		// cannot open.
		const predicate = gt(countOf(subcasePath("visit", "patient")), literal(1));
		await expect(
			store().query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "household",
				caseTypeSchemas: schemas,
				predicate,
				restoreScope: RESTORE,
			}),
		).resolves.toEqual([]);
		await expect(
			store().query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "household",
				caseTypeSchemas: schemas,
				predicate,
			}),
		).resolves.toHaveLength(1);
	});

	it("applies the same rule to an ancestor walk, where it is provably a no-op", async () => {
		await addCase({ id: "household", caseType: "household", owner: OTHER });
		await addCase({ id: "patient", caseType: "patient", owner: WORKER });
		await addEdge({
			caseId: "patient",
			ancestorId: "household",
			identifier: "parent",
			relationship: "child",
		});

		// Every parent and host of a live case is itself live (the closure's
		// up-rule), so an ancestor walk can never reach a case outside the
		// restore. The restriction is applied here anyway — one rule with a
		// proven-redundant case beats three per-kind rules that can rot apart —
		// and this is the assertion that says so out loud. If it ever fails,
		// the up-rule changed and the redundancy argument is gone with it.
		await expect(
			store().query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				caseTypeSchemas: schemas,
				predicate: exists(ancestorPath(relationStep("parent"))),
				restoreScope: RESTORE,
			}),
		).resolves.toHaveLength(1);
	});
});

describe("the cases outside the restore", () => {
	it("pages the search population less the worker's restore, each once, and counts it", async () => {
		/* 120 open cases, 30 the worker's restore holds; three closed ones
		 * a search never reads, and one open case outside the restore that
		 * is held, which every read leaves out. */
		await h.pool.query(
			`INSERT INTO cases
			 (case_id, app_id, project_id, owner_id, case_type, case_name, status, properties)
			 SELECT 'case-' || lpad(n::text, 3, '0'), $1, $2,
			        CASE WHEN n % 4 = 0 THEN $3 ELSE $4 END,
			        'patient', 'case-' || lpad(n::text, 3, '0'),
			        CASE WHEN n > 120 THEN 'closed' ELSE 'open' END, '{}'::jsonb
			 FROM generate_series(1, 123) AS n`,
			[APP_ID, PROJECT_ID, WORKER, OTHER],
		);
		await addCase({ id: "held-outside", caseType: "patient", owner: OTHER });
		await h.pool.query(
			`INSERT INTO parked_case_values
			 (app_id, case_id, case_type, property, original_value, reason, from_type, to_type)
			 VALUES ($1, 'held-outside', 'patient', 'age', '"old"', 'retype', 'text', 'integer')`,
			[APP_ID],
		);
		const population = {
			heldBy: RESTORE,
			onlyOutsideRestore: true,
		} as const;
		const page = async (offset: number) =>
			(
				await store().query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "patient",
					searchPopulation: population,
					limit: 50,
					offset,
				})
			).map((row) => row.case_id);
		const pages = [await page(0), await page(50), await page(100)];
		expect(pages.map((ids) => ids.length)).toEqual([50, 40, 0]);
		const seen = pages.flat();
		expect(new Set(seen).size).toBe(90);
		const unpaged = (
			await store().query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				searchPopulation: population,
			})
		).map((row) => row.case_id);
		expect(seen).toEqual(unpaged);
		const expected = Array.from({ length: 120 }, (_, i) => i + 1)
			.filter((n) => n % 4 !== 0)
			.map((n) => `case-${String(n).padStart(3, "0")}`);
		expect([...seen].sort()).toEqual(expected);
		await expect(
			store().count({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				searchPopulation: population,
			}),
		).resolves.toBe(90);
	});

	it("refuses beside a restore scope", async () => {
		await expect(
			store().query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				restoreScope: RESTORE,
				searchPopulation: { heldBy: RESTORE, onlyOutsideRestore: true },
			}),
		).rejects.toThrow("a restore scope and a search population");
		await expect(
			store().count({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				restoreScope: RESTORE,
				searchPopulation: { heldBy: RESTORE, onlyOutsideRestore: true },
			}),
		).rejects.toThrow("a restore scope and a search population");
	});
});
