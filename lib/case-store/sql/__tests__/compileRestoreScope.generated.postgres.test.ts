// lib/case-store/sql/__tests__/compileRestoreScope.generated.postgres.test.ts
//
// The restore closure's membership on generated graphs, against the rule
// written out once more in TypeScript. HQ's 45 fixtures (the harness file)
// pin the rule's meaning on small hand-drawn graphs; this file pins that a
// change to how the closure READS its edges (the SQL's shape) keeps every
// case it returns, on graphs that mix everything at once: closed and blank
// statuses, child and extension edges walked in both directions, cycles and
// self-edges, transitive and dangling rows, cases of another tenant, worker
// profile records, owner sets of more than one id, Search seeds that are
// closed, and the submitted-device overlay with its own rows and edges.
//
// The reference below is the rule `compileRestoreScope.ts` states, step for
// step: `avail` walks extension edges up from the open seeds, `live` starts
// from the available open cases that are not extension cases, and then
// steps up any edge and down an extension edge to an open case (or a Search
// seed).

import type { Kysely } from "kysely";
import { withSubmittedDeviceCases } from "../../postgres/deviceCaseRead";
import type { CaseIndexRow, CaseRow } from "../../store";
import {
	buildRestoreScope,
	type RestoreScopeQuery,
	searchRelatedLiveScope,
} from "../compileRestoreScope";
import type { Database } from "../database";
import { expect, makeCaseRow, test } from "./setup";

const APP_ID = "app-restore-scope";
const PROJECT_ID = "project-restore-scope";
const OTHER_APP = "app-restore-scope-other";
const OTHER_PROJECT = "project-restore-scope-other";
const WORKER = "worker-generated";
const GROUP = "group-generated";
const STRANGER = "stranger-generated";

interface GeneratedCase {
	readonly id: string;
	readonly status: "open" | "closed" | null;
	readonly owner: string | null;
	readonly profile: boolean;
	readonly foreign: boolean;
}

interface GeneratedEdge {
	readonly from: string;
	readonly to: string;
	readonly relationship: "child" | "extension";
	readonly depth: number;
	readonly identifier: string;
}

interface Graph {
	readonly cases: readonly GeneratedCase[];
	readonly edges: readonly GeneratedEdge[];
}

/** A small deterministic generator (mulberry32), so a failure reproduces. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const GRAPHS = 60;
const CASES_PER_GRAPH = 30;

function generate(seed: number): Graph {
	const next = random(seed);
	const pick = <T>(choices: readonly T[]): T =>
		choices[Math.floor(next() * choices.length)] as T;
	const cases: GeneratedCase[] = [];
	const edges: GeneratedEdge[] = [];
	for (let graph = 0; graph < GRAPHS; graph++) {
		const ids = Array.from(
			{ length: CASES_PER_GRAPH },
			(_, n) => `g${graph}-c${n}`,
		);
		for (const id of ids) {
			const roll = next();
			cases.push({
				id,
				status: roll < 0.6 ? "open" : roll < 0.85 ? "closed" : null,
				owner: pick([WORKER, WORKER, GROUP, STRANGER, STRANGER, null]),
				profile: next() < 0.08,
				foreign: next() < 0.08,
			});
		}
		const edgeCount = Math.floor(CASES_PER_GRAPH * (1 + next()));
		for (let n = 0; n < edgeCount; n++) {
			const from = pick(ids);
			const roll = next();
			edges.push({
				from,
				// A self-edge now and then, a dangling one now and then, and
				// otherwise any case of the graph, so cycles are common.
				to:
					roll < 0.04
						? from
						: roll < 0.08
							? `g${graph}-missing${n}`
							: pick(ids),
				relationship: next() < 0.5 ? "child" : "extension",
				depth: next() < 0.1 ? 2 : 1,
				identifier: `e${n}`,
			});
		}
	}
	return { cases, edges };
}

type Seed =
	| { readonly owners: readonly string[] }
	| { readonly searchSeeds: readonly string[] };

/** The closure the rule defines, computed directly from the graph. */
function referenceClosure(
	graph: Graph,
	seed: Seed,
	withoutWorkerProfileRecords: boolean,
): string[] {
	const byId = new Map(graph.cases.map((row) => [row.id, row]));
	const inTenant = (id: string) => {
		const row = byId.get(id);
		return row !== undefined && !row.foreign;
	};
	const usable = (id: string) =>
		inTenant(id) &&
		!(withoutWorkerProfileRecords && (byId.get(id)?.profile ?? false));
	const open = (id: string) => byId.get(id)?.status !== "closed";
	const direct = graph.edges.filter((edge) => edge.depth === 1);
	const searchSeeds = "searchSeeds" in seed ? new Set(seed.searchSeeds) : null;

	const seeds = graph.cases
		.filter((row) => usable(row.id))
		.filter((row) =>
			"owners" in seed
				? row.owner !== null && seed.owners.includes(row.owner) && open(row.id)
				: (searchSeeds?.has(row.id) ?? false),
		)
		.map((row) => row.id);

	// `avail`: (case, open) pairs, walked up extension edges from open rows.
	const avail = new Set(seeds.map((id) => `${id}|true`));
	let frontier = [...seeds];
	while (frontier.length > 0) {
		const reached: string[] = [];
		for (const id of frontier) {
			for (const edge of direct) {
				if (edge.from !== id || edge.relationship !== "extension") continue;
				if (!usable(edge.to)) continue;
				const key = `${edge.to}|${open(edge.to)}`;
				if (avail.has(key)) continue;
				avail.add(key);
				if (open(edge.to)) reached.push(edge.to);
			}
		}
		frontier = reached;
	}

	// An extension case has a direct edge to a case of the tenant, and every
	// such edge is an extension.
	const isExtension = (id: string) => {
		const own = direct.filter((edge) => edge.from === id && inTenant(edge.to));
		return (
			own.length > 0 && own.every((edge) => edge.relationship === "extension")
		);
	};
	const live = new Set(
		[...avail]
			.filter((key) => key.endsWith("|true"))
			.map((key) => key.slice(0, -"|true".length))
			.filter((id) => !isExtension(id)),
	);
	let walk = [...live];
	while (walk.length > 0) {
		const reached: string[] = [];
		const add = (id: string) => {
			if (live.has(id)) return;
			live.add(id);
			reached.push(id);
		};
		for (const id of walk) {
			for (const edge of direct) {
				// Up any edge, whatever the ancestor's status.
				if (edge.from === id && usable(edge.to)) add(edge.to);
				// Down an extension edge, to an open case or a Search seed.
				if (
					edge.to === id &&
					edge.relationship === "extension" &&
					usable(edge.from) &&
					(open(edge.from) || (searchSeeds?.has(edge.from) ?? false))
				)
					add(edge.from);
			}
		}
		walk = reached;
	}
	return [...live].filter((id) => inTenant(id)).sort();
}

async function seedGraph(db: Kysely<Database>, graph: Graph): Promise<void> {
	await db
		.insertInto("cases")
		.values(
			graph.cases.map((row) =>
				makeCaseRow({
					case_id: row.id,
					app_id: row.foreign ? OTHER_APP : APP_ID,
					project_id: row.foreign ? OTHER_PROJECT : PROJECT_ID,
					case_name: row.id,
					owner_id: row.owner,
					status: row.status,
					worker_profile_origin_id: row.profile ? `profile-${row.id}` : null,
				}),
			),
		)
		.execute();
	await db
		.insertInto("case_indices")
		.values(graph.edges.map(edgeRow))
		.execute();
}

function edgeRow(edge: GeneratedEdge): CaseIndexRow {
	return {
		case_id: edge.from,
		ancestor_id: edge.to,
		target_case_type: "test",
		identifier: edge.identifier,
		relationship: edge.relationship,
		depth: edge.depth,
	};
}

/** The closure's answer read the way a list reads it: the tenant's cases,
 * restricted to the closure. */
async function closureOf(scope: RestoreScopeQuery): Promise<string[]> {
	const rows = await scope
		.restrict(
			scope.creator
				.selectFrom("cases as c")
				.select("c.case_id")
				.where("c.app_id", "=", APP_ID)
				.where("c.project_id", "=", PROJECT_ID),
			"c",
		)
		.execute();
	return rows.map((row) => row.case_id).sort();
}

const SEEDS = [1, 2, 3];

for (const seed of SEEDS) {
	test(`the closure matches the rule on generated graphs (seed ${seed})`, {
		timeout: 120_000,
	}, async ({ db }) => {
		const graph = generate(seed);
		await seedGraph(db, graph);

		for (const owners of [[WORKER], [WORKER, GROUP]]) {
			for (const withoutWorkerProfileRecords of [false, true]) {
				const scope = buildRestoreScope(db, {
					appId: APP_ID,
					projectId: PROJECT_ID,
					ownerIds: owners,
					...(withoutWorkerProfileRecords
						? { withoutWorkerProfileRecords: true as const }
						: {}),
				});
				expect(
					await closureOf(scope),
					`owners ${owners.join(", ")}, profiles ${withoutWorkerProfileRecords ? "left out" : "kept"}`,
				).toEqual(
					referenceClosure(graph, { owners }, withoutWorkerProfileRecords),
				);
			}
		}

		const next = random(seed * 7919);
		const searchSeeds = graph.cases
			.filter(() => next() < 0.1)
			.map((row) => row.id);
		expect(
			await closureOf(
				searchRelatedLiveScope(
					db,
					{ appId: APP_ID, projectId: PROJECT_ID },
					searchSeeds,
				),
			),
			"Search seeds",
		).toEqual(referenceClosure(graph, { searchSeeds }, false));
	});

	test(`the closure over the submitted-device overlay matches the rule on the graph the device holds (seed ${seed})`, {
		timeout: 120_000,
	}, async ({ db }) => {
		const graph = generate(seed);
		await seedGraph(db, graph);

		// The device changed about a quarter of the tenant's cases before
		// syncing (a status, an owner, an index) and made a few of its own.
		const next = random(seed * 104729);
		const patched = new Map(
			graph.cases
				.filter((row) => !row.foreign && next() < 0.25)
				.map((row): [string, GeneratedCase] => [
					row.id,
					{
						...row,
						status:
							next() < 0.3
								? row.status === "closed"
									? "open"
									: "closed"
								: row.status,
						owner: next() < 0.2 ? WORKER : row.owner,
					},
				]),
		);
		const deviceOnly: GeneratedCase[] = Array.from({ length: 40 }, (_, n) => ({
			id: `device-${n}`,
			status: next() < 0.8 ? "open" : "closed",
			owner: next() < 0.5 ? WORKER : STRANGER,
			profile: false,
			foreign: false,
		}));
		for (const row of deviceOnly) patched.set(row.id, row);
		const tenantIds = graph.cases
			.filter((row) => !row.foreign)
			.map((row) => row.id);
		const deviceEdges: GeneratedEdge[] = [
			// Each patched case's edges as the device holds them: most kept,
			// some dropped.
			...graph.edges.filter((edge) => patched.has(edge.from) && next() < 0.8),
			// New edges from the device's rows, to the table's cases and to
			// each other, in both relationships.
			...[...patched.keys()].flatMap((from, n) =>
				next() < 0.5
					? [
							{
								from,
								to:
									next() < 0.5
										? (tenantIds[Math.floor(next() * tenantIds.length)] ?? from)
										: `device-${Math.floor(next() * deviceOnly.length)}`,
								relationship:
									next() < 0.5 ? ("child" as const) : ("extension" as const),
								depth: 1,
								identifier: `device-e${n}`,
							},
						]
					: [],
			),
		];
		const deviceGraph: Graph = {
			cases: [
				...graph.cases.filter((row) => !patched.has(row.id)),
				...patched.values(),
			],
			edges: [
				...graph.edges.filter((edge) => !patched.has(edge.from)),
				...deviceEdges,
			],
		};
		const overlay = await withSubmittedDeviceCases(db, APP_ID, PROJECT_ID, {
			rows: [...patched.values()].map(
				(row) =>
					({
						...makeCaseRow({
							case_id: row.id,
							app_id: APP_ID,
							project_id: PROJECT_ID,
							case_name: row.id,
							owner_id: row.owner,
							status: row.status,
							worker_profile_origin_id: row.profile
								? `profile-${row.id}`
								: null,
						}),
						properties: {},
					}) as unknown as CaseRow,
			),
			indices: deviceEdges.map(edgeRow),
		});

		for (const owners of [[WORKER], [WORKER, GROUP]]) {
			for (const withoutWorkerProfileRecords of [false, true]) {
				const scope = buildRestoreScope(overlay, {
					appId: APP_ID,
					projectId: PROJECT_ID,
					ownerIds: owners,
					...(withoutWorkerProfileRecords
						? { withoutWorkerProfileRecords: true as const }
						: {}),
				});
				expect(
					await closureOf(scope),
					`overlay, owners ${owners.join(", ")}, profiles ${withoutWorkerProfileRecords ? "left out" : "kept"}`,
				).toEqual(
					referenceClosure(
						deviceGraph,
						{ owners },
						withoutWorkerProfileRecords,
					),
				);
			}
		}
	});
}
