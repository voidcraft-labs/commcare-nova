/**
 * The authoritative app-writer matrix against a real Postgres.
 *
 * Every writer that can change which lookup resources an app depends on has to
 * leave the stored edge set exactly equal to the blueprint's structural target
 * set — that equality is what makes a referenced table undeletable and a
 * referencing app unmovable. The interesting failures are concurrent (a delete
 * racing a commit) and are enforced by row locks and composite foreign keys, so
 * this suite drives the production writers against a live database instead of
 * asserting the SQL they would emit.
 *
 * Historical lookup carriers are seeded through the same jsonb entity rows an
 * older deployment left behind, so the writers must hydrate those rows and run
 * the production extractor rather than trusting an in-memory doc.
 */

import { sql } from "kysely";
import { Client } from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { writeHqRoundTripHorizon } from "@/lib/agent/change-set/__tests__/foldHorizonFixture";
import {
	CLOSED_FIELD,
	FORM,
	HELD,
	heldClosed,
	PHONE_FIELD,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { setModuleDisplayConditionMutation } from "@/lib/doc/displayConditionMutations";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { createBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import {
	EMPTY_LOOKUP_REFERENCE_TARGETS,
	extractLookupReferenceTargets,
	LOOKUP_CONTEXT_UNAVAILABLE,
	type LookupReferenceTargetSet,
	normalizeLookupReferenceTargetSet,
} from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { appliedBatch } from "@/lib/doc/mutations";
import {
	openingAssignment,
	openingAssignmentDigest,
} from "@/lib/doc/openingDayAssignment";
import { emptyBlueprintDoc } from "@/lib/doc/scaffolds";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { LookupOptionsSource, Uuid } from "@/lib/domain";
import {
	coalesce,
	eq,
	formField,
	literal,
	matchAll,
	tableLookup,
	term,
	today,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import {
	type LookupColumnId,
	type LookupTableId,
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { proseText } from "@/lib/domain/prose";
import { applyLookupAuthoringBatchInTransaction } from "@/lib/lookup/authoringBatch";
import { readLookupDefinitionsInTransaction } from "@/lib/lookup/definitionSnapshot";
import { applyLookupSchemaGovernanceInTransaction } from "@/lib/lookup/schemaGovernance";
import {
	createLookupTable,
	getLookupTable,
	updateLookupColumnWireName,
	updateLookupTableTag,
} from "@/lib/lookup/service";
import type { LookupTableSnapshot } from "@/lib/lookup/types";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import { runHistoryStep } from "@/lib/routing/historyStep";
import {
	foldCanonicalAppChangeSuffixBounded,
	replayCanonicalAppChangeSuffix,
} from "../canonicalMutationFold";
import {
	lockLookupTablesForReferenceWrite,
	readStoredLookupReferenceTargets,
	replaceLookupReferenceEdges,
} from "../lookupReferenceEdges";
import type { Unadmitted } from "./admittedWriterTestHelpers";
import { setupAppStateTestDb } from "./appStateTestDb";
import { appendChangeRow } from "./heldPlacementApp";
import { createPerTestAppDb } from "./perTestAppDb";

const {
	appendSyntheticBatch,
	commitAppProjectMove,
	commitGuardedBatch: commitGuardedBatchOpaque,
	loadApp,
	repairLookupReferenceEdges,
} = await import("../apps");
const {
	createExplicitBlankApp,
	prepareGenesisCandidate,
	writePreparedGenesisInTransaction,
} = await import("../appGenesis");
const commitGuardedBatch = (
	args: Unadmitted<Parameters<typeof commitGuardedBatchOpaque>[0]>,
) =>
	commitGuardedBatchOpaque({
		...args,
		mutations: admitMutationBatch(args.mutations),
	});
const { BlueprintCommitRejectedError } = await import("../commitGuard");

const h = setupAppStateTestDb("authoritative_lookup_writers_");

const ACTOR = "lookup-writer-owner";
const PROJECT_A = "lookup-writer-project-a";
const PROJECT_B = "lookup-writer-project-b";
const MISSING_TABLE_ID = lookupTableIdSchema.parse(
	"018f0f43-7b7c-7abc-8def-0123456789ab",
);
const MISSING_COLUMN_ID = lookupColumnIdSchema.parse(
	"018f0f43-7b7c-7abc-8def-0123456789ac",
);
const WRITER_RACE_ADVISORY_KEY = 20_260_722;
const DELETE_RACE_ADVISORY_KEY = 20_260_723;

beforeEach(async () => {
	await h.seedProjectMember(ACTOR, PROJECT_A, "owner");
	await h.seedProjectMember(ACTOR, PROJECT_B, "owner");
});

async function backendPid(client: Client): Promise<number> {
	const result = await client.query<{ pid: number }>(
		"SELECT pg_backend_pid() AS pid",
	);
	const pid = result.rows[0]?.pid;
	if (pid === undefined) throw new Error("backend pid query returned no row");
	return pid;
}

/** Wait for SOME backend to be blocked behind `blockingPid`, and name it — the
 *  racing writer's connection is chosen by the pool, so the test cannot know
 *  its pid in advance. */
async function waitUntilBackendBlockedBy(
	observer: Client,
	blockingPid: number,
): Promise<number> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const result = await observer.query<{ pid: number }>(
			`SELECT pid
			 FROM pg_stat_activity
			 WHERE datname = current_database()
				AND pid <> pg_backend_pid()
				AND $1 = ANY(pg_blocking_pids(pid))
			 ORDER BY pid
			 LIMIT 1`,
			[blockingPid],
		);
		const pid = result.rows[0]?.pid;
		if (pid !== undefined) return pid;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(
		`No backend blocked behind ${blockingPid} within one second.`,
	);
}

async function waitUntilBlockedBy(
	observer: Client,
	waitingPid: number,
	blockingPid: number,
): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const result = await observer.query<{ blockers: number[] }>(
			"SELECT pg_blocking_pids($1) AS blockers",
			[waitingPid],
		);
		if (result.rows[0]?.blockers.includes(blockingPid)) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(
		`Backend ${waitingPid} did not block behind ${blockingPid} within one second.`,
	);
}

async function createTable(
	projectId: string,
	name: string,
): Promise<LookupTableSnapshot> {
	return createLookupTable(
		{ projectId, actorId: ACTOR, role: "owner" },
		{
			name,
			tag: name.toLowerCase().replaceAll(" ", "_"),
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		},
	);
}

async function createTestApp(projectId = PROJECT_A): Promise<string> {
	return (
		await createExplicitBlankApp(ACTOR, projectId, crypto.randomUUID(), {
			name: "Writer test",
			status: "complete",
		})
	).appId;
}

async function materializeTargets(
	appId: string,
	projectId: string,
	targets: LookupReferenceTargetSet,
): Promise<void> {
	await h
		.db()
		.transaction()
		.execute(async (tx) => {
			await tx
				.selectFrom("apps")
				.select("id")
				.where("id", "=", appId)
				.forUpdate()
				.executeTakeFirstOrThrow();
			await lockLookupTablesForReferenceWrite(tx, projectId, targets.tableIds);
			await replaceLookupReferenceEdges(tx, { appId, projectId, targets });
		});
}

async function readTargets(appId: string): Promise<LookupReferenceTargetSet> {
	return readStoredLookupReferenceTargets(h.db(), appId);
}

async function readSeq(appId: string): Promise<number> {
	return Number((await h.readAppRow(appId))?.mutation_seq);
}

function tableTargets(tableId: LookupTableId): LookupReferenceTargetSet {
	return normalizeLookupReferenceTargetSet({ tableIds: [tableId] });
}

function introduceLookupOptions(
	fieldUuid: Uuid,
	tableId: LookupTableId,
	columnId: LookupColumnId,
) {
	return [
		{
			kind: "convertField" as const,
			uuid: fieldUuid,
			toKind: "single_select" as const,
			optionsSource: {
				kind: "lookup" as const,
				tableId,
				valueColumnId: columnId,
				labelColumnId: columnId,
			},
		},
	];
}

interface HistoricalLookupCarrier {
	readonly appId: string;
	readonly fieldUuid: Uuid;
	readonly optionsSource: LookupOptionsSource;
	readonly targets: LookupReferenceTargetSet;
}

function lookupCarrierFixture(
	tableId: LookupTableId,
	columnId: LookupColumnId,
): Omit<HistoricalLookupCarrier, "appId"> & {
	readonly doc: ReturnType<typeof buildDoc>;
} {
	const fieldUuid = testUuid(crypto.randomUUID());
	const optionsSource: LookupOptionsSource = {
		kind: "lookup",
		tableId,
		valueColumnId: columnId,
		labelColumnId: columnId,
	};
	const doc = buildDoc({
		appName: "Historical lookup carrier",
		modules: [
			{
				name: "Survey",
				forms: [
					{
						name: "Survey",
						type: "survey",
						fields: [
							{
								uuid: fieldUuid,
								kind: "single_select",
								id: "choice",
								label: proseText("Choice"),
								optionsSource,
							},
						],
					},
				],
			},
		],
	});
	return {
		doc,
		fieldUuid,
		optionsSource,
		targets: normalizeLookupReferenceTargetSet({
			columnTargets: [{ tableId, columnId }],
		}),
	};
}

/** Seed the entity rows directly, bypassing the writers under test, so the app
 *  starts with a carrier in its blueprint and NO edges stored — the exact skew
 *  an app written before edges existed carries. */
async function seedHistoricalLookupCarrier(
	tableId: LookupTableId,
	columnId: LookupColumnId,
	projectId = PROJECT_A,
): Promise<HistoricalLookupCarrier> {
	const fixture = lookupCarrierFixture(tableId, columnId);
	const appId = await h.seedAppWithBlueprint(fixture.doc, {
		owner: ACTOR,
		projectId,
	});
	return { appId, ...fixture };
}

describe("atomic creation", () => {
	it("returns the exact committed canonical baseline and starter identities", async () => {
		const receipt = await createExplicitBlankApp(
			ACTOR,
			PROJECT_A,
			crypto.randomUUID(),
			{
				name: "  Born app  ",
				status: "complete",
			},
		);
		const loaded = await loadApp(receipt.appId);

		expect(receipt.baseSeq).toBe(1);
		expect(receipt.blueprint.appName).toBe("Born app");
		expect(loaded?.mutation_seq).toBe(1);
		expect(loaded?.blueprint).toEqual(receipt.blueprint);
		expect(receipt.blueprint.moduleOrder).toEqual([receipt.starter.moduleUuid]);
		expect(receipt.blueprint.formOrder[receipt.starter.moduleUuid]).toEqual([
			receipt.starter.formUuid,
		]);
		expect(receipt.blueprint.fieldOrder[receipt.starter.formUuid]).toEqual([
			receipt.starter.fieldUuid,
		]);
		expect(await readTargets(receipt.appId)).toEqual(
			EMPTY_LOOKUP_REFERENCE_TARGETS,
		);
		const marker = await h
			.db()
			.selectFrom("app_changes")
			.select(["seq", "kind", "mutations", "from_project_id", "to_project_id"])
			.where("app_id", "=", receipt.appId)
			.executeTakeFirstOrThrow();
		expect(marker).toEqual({
			seq: "1",
			kind: "fold-baseline",
			mutations: [],
			from_project_id: null,
			to_project_id: null,
		});
		const baseline = await h
			.db()
			.selectFrom("app_change_fold_baselines")
			.select(["seq", "project_id", "snapshot", "snapshot_digest"])
			.where("app_id", "=", receipt.appId)
			.executeTakeFirstOrThrow();
		expect(baseline).toEqual({
			seq: "1",
			project_id: PROJECT_A,
			snapshot: receipt.blueprint,
			snapshot_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		const digestProof = await h.pool().query<{ matches: boolean }>(
			`
				SELECT snapshot_digest =
					nova_app_change_fold_snapshot_digest(snapshot) AS matches
				FROM app_change_fold_baselines
				WHERE app_id = $1
			`,
			[receipt.appId],
		);
		expect(digestProof.rows[0]?.matches).toBe(true);
	});

	it("rolls back root, entities, marker, and baseline when the last genesis insert fails", async () => {
		const runId = crypto.randomUUID();
		await h.pool().query(`
			CREATE FUNCTION reject_genesis_baseline() RETURNS trigger
			LANGUAGE plpgsql AS $$
			BEGIN
				RAISE EXCEPTION 'forced late genesis failure';
			END
			$$;
			CREATE TRIGGER reject_genesis_baseline
			BEFORE INSERT ON app_change_fold_baselines
			FOR EACH ROW EXECUTE FUNCTION reject_genesis_baseline();
		`);
		await expect(
			createExplicitBlankApp(ACTOR, PROJECT_A, runId, {
				name: "Rollback proof",
				status: "complete",
			}),
		).rejects.toThrow("forced late genesis failure");

		const roots = await h
			.db()
			.selectFrom("apps")
			.select("id")
			.where("run_id", "=", runId)
			.execute();
		expect(roots).toEqual([]);
		const rolledBack = await h.pool().query<{
			roots: number;
			entities: number;
			markers: number;
			baselines: number;
		}>(`
			SELECT
				(SELECT count(*)::int FROM apps) AS roots,
				(SELECT count(*)::int FROM blueprint_entities) AS entities,
				(SELECT count(*)::int FROM app_changes) AS markers,
				(SELECT count(*)::int FROM app_change_fold_baselines) AS baselines
		`);
		expect(rolledBack.rows[0]).toEqual({
			roots: 0,
			entities: 0,
			markers: 0,
			baselines: 0,
		});
	});

	it("replaces stale edges exactly and persists deterministic synthetic mutations", async () => {
		const table = await createTable(PROJECT_A, "Stale edge");
		const appId = await createTestApp();
		await materializeTargets(appId, PROJECT_A, tableTargets(table.id));

		// The app's blueprint references nothing, so ANY commit must converge the
		// stored edges on that — a guarded write is never a no-op for edges.
		await commitGuardedBatch({
			appId,
			expectedProjectId: PROJECT_A,
			batchId: crypto.randomUUID(),
			mutations: [{ kind: "setAppName", name: "Guarded" }],
			actorUserId: ACTOR,
			kind: "autosave",
		});
		expect(await readTargets(appId)).toEqual(EMPTY_LOOKUP_REFERENCE_TARGETS);

		const current = await loadApp(appId);
		if (!current) throw new Error("created app disappeared");
		await appendSyntheticBatch({
			appId,
			expectedBaseSeq: current.mutation_seq,
			targetDoc: {
				...current.blueprint,
				appName: "Synthetic",
			},
			authority: {
				kind: "system",
				actorId: "system:writer-matrix",
				reason: "Exercise deterministic synthetic history",
			},
		});
		// A synthetic batch diffs to the minimal mutation set and lands in the
		// permanent server-folded log; live clients reload across it.
		const stream = await h
			.db()
			.selectFrom("app_changes")
			.select(["kind", "actor_id", "mutations"])
			.where("app_id", "=", appId)
			.orderBy("seq", "desc")
			.executeTakeFirstOrThrow();
		expect(stream).toMatchObject({
			kind: "blueprint-migration",
			actor_id: "system:writer-matrix",
			mutations: [{ kind: "setAppName", name: "Synthetic" }],
		});
	});

	it("rejects a stale synthetic basis without advancing the sequence", async () => {
		const appId = await createTestApp();
		await commitGuardedBatch({
			appId,
			expectedProjectId: PROJECT_A,
			batchId: crypto.randomUUID(),
			mutations: [{ kind: "setAppName", name: "Advanced" }],
			actorUserId: ACTOR,
			kind: "autosave",
		});
		const current = await loadApp(appId);
		if (!current) throw new Error("created app disappeared");

		await expect(
			appendSyntheticBatch({
				appId,
				expectedBaseSeq: 0,
				targetDoc: {
					...current.blueprint,
					appName: "Stale repair",
				},
				authority: {
					kind: "system",
					actorId: "system:stale-repair",
					reason: "Exercise stale base rejection",
				},
			}),
		).rejects.toBeInstanceOf(BlueprintCommitRejectedError);
		expect(await readSeq(appId)).toBe(2);
	});

	it("deduplicates a synthetic replay before its stale basis can replace the first result", async () => {
		const appId = await createTestApp();
		const initial = await loadApp(appId);
		if (!initial) throw new Error("created app disappeared");
		const batchId = crypto.randomUUID();
		const authority = {
			kind: "system" as const,
			actorId: "system:replay-test" as const,
			reason: "Exercise synthetic batch idempotency",
		};

		await expect(
			appendSyntheticBatch({
				appId,
				expectedBaseSeq: initial.mutation_seq,
				batchId,
				targetDoc: {
					...initial.blueprint,
					appName: "First synthetic result",
				},
				authority,
			}),
		).resolves.toEqual({ kind: "committed", seq: 2 });

		await expect(
			appendSyntheticBatch({
				appId,
				// This basis is now stale and this target differs deliberately: the
				// durable batch latch, not a second diff, owns replay semantics.
				expectedBaseSeq: initial.mutation_seq,
				batchId,
				targetDoc: {
					...initial.blueprint,
					appName: "Replay must not replace the first result",
				},
				authority,
			}),
		).resolves.toEqual({ kind: "deduped", seq: 2 });

		expect(await readSeq(appId)).toBe(2);
		expect((await loadApp(appId))?.app_name).toBe("First synthetic result");
		const history = await h
			.db()
			.selectFrom("app_changes")
			.select(["batch_id", "mutations"])
			.where("app_id", "=", appId)
			.where("batch_id", "=", batchId)
			.execute();
		expect(history).toEqual([
			{
				batch_id: batchId,
				mutations: [{ kind: "setAppName", name: "First synthetic result" }],
			},
		]);
	});

	it("requires a named system actor and nonblank operator reason at runtime", async () => {
		const appId = await createTestApp();
		const current = await loadApp(appId);
		if (!current) throw new Error("created app disappeared");
		const targetDoc = {
			...current.blueprint,
			appName: "Guarded repair",
		};

		for (const authority of [
			{
				kind: "system" as const,
				actorId: "maintenance" as `system:${string}`,
				reason: "Named maintenance task",
			},
			{
				kind: "system" as const,
				actorId: "system:maintenance" as const,
				reason: "   ",
			},
		]) {
			await expect(
				appendSyntheticBatch({
					appId,
					expectedBaseSeq: current.mutation_seq,
					targetDoc,
					authority,
				}),
			).rejects.toThrow(
				"Synthetic system authority requires a named system actor and reason.",
			);
		}
		// A rejected authority writes nothing beyond immutable genesis.
		expect(await readSeq(appId)).toBe(1);
		const streamRows = await h
			.db()
			.selectFrom("app_changes")
			.select("seq")
			.where("app_id", "=", appId)
			.execute();
		expect(streamRows).toEqual([{ seq: "1" }]);
	});
});

async function openingDayApp(
	source:
		| "time"
		| "hidden"
		| "held-literal"
		| "historical-date"
		| "unmarked-date"
		| "unmarked-text",
	action: "own" | "update" = "own",
) {
	const table = await createLookupTable(
		{ projectId: PROJECT_A, actorId: ACTOR, role: "owner" },
		{
			name: "Visits",
			tag: "visits",
			columns: [
				{ wireName: "day", label: "Day", dataType: "date" },
				{ wireName: "note", label: "Note", dataType: "text" },
			],
		},
	);
	const [column, note] = table.columns;
	if (!column || !note) throw new Error("Missing the visit columns.");
	const form = testUuid("visit-form");
	const question = testUuid("visit-answer");
	const operation = testUuid("visit-opening");
	const day = tableLookup(table.id, column.id, matchAll());
	const text = tableLookup(table.id, note.id, matchAll());
	const answer = term(formField(question));
	const unmarked = source === "unmarked-date" || source === "unmarked-text";
	const field =
		source === "hidden" || source === "held-literal" || unmarked
			? f({
					uuid: question,
					kind: "hidden",
					id: "visit_lookup",
					calculate:
						source === "held-literal"
							? term(literal("later"))
							: source === "unmarked-date"
								? day
								: text,
				})
			: f({ uuid: question, kind: "time", id: "visit_time" });
	const doc = buildDoc(
		{
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: form,
							name: "Visit",
							type: "followup",
							fields: [field],
						},
					],
				},
			],
		},
		(built) => {
			const visit = built.forms[form];
			if (visit === undefined) throw new Error("Missing the visit form.");
			const writes = [
				{
					property: "date_opened",
					value: source === "historical-date" ? day : answer,
					...(!unmarked && {
						reservedName:
							source === "hidden" ? ("lookup" as const) : (true as const),
					}),
				},
			];
			visit.caseOperations =
				action === "update"
					? [
							{ uuid: testUuid("visit-own"), id: "patient", action: "own" },
							{
								uuid: operation,
								id: "opening",
								action: "update",
								caseType: "patient",
								target: { kind: "session" },
								writes,
							},
						]
					: [
							{
								uuid: operation,
								id: "patient",
								action: "own",
								placement: {
									kind: "save-to-case",
									path: ["nova_operations", "patient"],
								},
								writes,
							},
						];
		},
	);
	const appId = await h.seedAppWithBlueprint(doc, {
		projectId: PROJECT_A,
		owner: ACTOR,
	});
	// Record the imported holds independently of any later autosave. The
	// ordinary Date control has the same update but no hold in its baseline.
	if (!unmarked || action === "update")
		await writeHqRoundTripHorizon(h.db(), appId, doc.appName);
	const base = await loadApp(appId);
	if (!base) throw new Error("Missing the saved app.");
	const context = {
		kind: "available" as const,
		...(await h.withTransaction((tx) =>
			readLookupDefinitionsInTransaction(tx, PROJECT_A, [table.id]),
		)),
	};
	const edit = (value: Expression, mark = false) =>
		admitMutationBatch([
			{
				kind: "updateForm",
				uuid: form,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: operation,
					key: { property: "date_opened" },
					patch: { value, ...(mark && { reservedName: true }) },
				},
			},
		]);
	return {
		appId,
		base,
		context,
		form,
		question,
		operation,
		day,
		text,
		answer,
		edit,
	};
}

it.each([
	["the case write", "time"],
	["only the Hidden Value calculation", "hidden"],
] as const)(
	"saves and replays the opening day after changing %s to read a Date column",
	async (_change, source) => {
		const { appId, base, context, form, question, day, answer, edit } =
			await openingDayApp(source);
		const doc = hydratePersistedBlueprint(base.blueprint);
		expect(mutationCommitVerdict(doc, [], context).ok).toBe(true);
		// For a Hidden Value only the calculation changes. The write still
		// reads the same question, whose type comes from the Project column.
		const raw =
			source === "hidden"
				? admitMutationBatch([
						{
							kind: "updateField",
							uuid: question,
							targetKind: "hidden",
							patch: { calculate: day },
						},
					])
				: edit(day);
		const verdict = mutationCommitVerdict(doc, raw, context);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		const request = {
			appId,
			expectedProjectId: PROJECT_A,
			batchId: crypto.randomUUID(),
			actorUserId: ACTOR,
			kind: "autosave" as const,
			mutations: verdict.mutations,
		};
		// A stale writer that omitted the clear must not advance the log with
		// commands that cannot reproduce the document the locked gate judged.
		await expect(
			commitGuardedBatchOpaque({ ...request, mutations: raw }),
		).rejects.toThrow(BlueprintCommitRejectedError);
		expect(await readSeq(appId)).toBe(base.mutation_seq);
		const saved = await commitGuardedBatchOpaque(request);
		expect((await commitGuardedBatchOpaque(request)).deduped).toBe(true);
		const head = await loadApp(appId);
		if (source === "hidden")
			expect(head?.blueprint.fields[question]).toEqual({
				...base.blueprint.fields[question],
				calculate: day,
			});
		expect(head?.blueprint.forms[form]?.caseOperations?.[0]?.writes).toEqual([
			{ property: "date_opened", value: source === "hidden" ? answer : day },
		]);
		expect(await foldOpeningDays(appId, base, context, saved.seq)).toEqual(
			head?.blueprint,
		);
	},
);

it("refuses to repair or create an app when locked column types change the promised snapshot", async () => {
	const { appId, base, form, edit, day } = await openingDayApp("time");
	// A document-only writer can still propose a Date with the old Time
	// exception attached. Neither writer may validate one app and save another.
	const current = hydratePersistedBlueprint(base.blueprint);
	const proposed = appliedBatch(current, edit(day)).doc;
	expect(proposed.forms[form].caseOperations?.[0].writes).toEqual([
		{ property: "date_opened", value: day, reservedName: true },
	]);
	await expect(
		appendSyntheticBatch({
			appId,
			expectedBaseSeq: base.mutation_seq,
			targetDoc: toPersistableDoc(proposed),
			authority: {
				kind: "system",
				actorId: "system:writer-matrix",
				reason: "Correct an opening day",
			},
		}),
	).rejects.toThrow(/repair would change.*opening day/);
	expect(await readSeq(appId)).toBe(base.mutation_seq);
	expect((await loadApp(appId))?.blueprint).toEqual(base.blueprint);

	const candidate = prepareGenesisCandidate({
		appId: crypto.randomUUID(),
		projectId: PROJECT_A,
		mutations: diffDocsToMutations(emptyBlueprintDoc(appId), proposed),
	});
	expect(candidate.persistable.forms).toEqual(proposed.forms);
	await expect(
		h.withTransaction((tx) =>
			writePreparedGenesisInTransaction(tx, {
				candidate,
				actorUserId: ACTOR,
				runId: crypto.randomUUID(),
				status: "complete",
			}),
		),
	).rejects.toThrow(/tables changed.*opening day/);
	expect(await loadApp(candidate.appId)).toBeNull();
});

it("replays a historical second save of a Hidden Value without granting a new Text opening day", async () => {
	const answer = term(formField(CLOSED_FIELD));
	const note = { property: "note", value: answer };
	const opening = { property: "date_opened", value: answer };
	// An older edit temporarily gave the second write a Hidden Value.
	// The current entities contain the subsequent correction to a Date.
	const saved = editDoc(heldClosed(), (draft) => {
		draft.caseTypes?.[0].properties.push({
			name: "note",
			label: proseText("Note"),
			data_type: "text",
		});
		draft.fields[CLOSED_FIELD] = {
			uuid: CLOSED_FIELD,
			id: "h",
			kind: "hidden",
			calculate: term(literal("later")),
		};
		const block = draft.forms[FORM].caseOperations?.find(
			(op) => op.uuid === HELD,
		);
		if (!block) throw new Error("Missing the Save to Case block.");
		block.placement = {
			kind: "save-to-case",
			path: ["nova_operations", block.id],
		};
		block.writes = [note, { ...opening, value: today() }];
	});
	const appId = await h.seedAppWithBlueprint(saved, {
		owner: ACTOR,
		projectId: PROJECT_A,
	});
	const head = await loadApp(appId);
	if (!head) throw new Error("Missing the historical app.");
	const before = structuredClone(head);
	const prior = before.blueprint.forms[FORM].caseOperations?.find(
		(op) => op.uuid === HELD,
	)?.writes?.[1];
	if (!prior) throw new Error("Missing Date opened.");
	prior.value = term(formField(PHONE_FIELD));
	prior.reservedName = true;
	const change = (value: Expression) =>
		admitMutationBatch([
			{
				kind: "updateForm",
				uuid: FORM,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: HELD,
					key: { property: "date_opened" },
					patch: { value },
				},
			},
		]);
	const edit = change(answer);
	const seq = await appendChangeRow(h.db(), appId, "autosave", edit);
	const folded = await foldOpeningDays(appId, before, "historical", seq);
	expect(
		folded.forms[FORM].caseOperations?.find((op) => op.uuid === HELD)?.writes,
	).toEqual([note, opening]);
	const corrected = await appendChangeRow(
		h.db(),
		appId,
		"autosave",
		change(today()),
	);
	const context = {
		kind: "available" as const,
		...(await h.withTransaction((tx) =>
			readLookupDefinitionsInTransaction(tx, PROJECT_A, []),
		)),
	};
	expect(await foldOpeningDays(appId, before, context, corrected)).toEqual(
		head.blueprint,
	);

	// A fresh commit checks the second destination. Only the existing
	// exception can survive, and the command now records that decision.
	const doc = hydratePersistedBlueprint(before.blueprint);
	const check = (candidate: typeof doc, batch: typeof edit) =>
		mutationCommitVerdict(candidate, batch, LOOKUP_CONTEXT_UNAVAILABLE);
	const current = check(doc, edit);
	if (!current.ok) throw new Error(JSON.stringify(current.findings));
	const writes = (candidate: typeof doc) =>
		candidate.forms[FORM].caseOperations?.find((op) => op.uuid === HELD)
			?.writes;
	expect(writes(current.nextDoc)).toEqual([
		note,
		{ ...opening, reservedName: true },
	]);
	expect(current.mutations).toHaveLength(2);
	expect(current.mutations[1]).toMatchObject({
		caseOperationPatch: {
			uuid: HELD,
			key: { property: "date_opened" },
			patch: { reservedName: true },
			openingAssignmentDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
		},
	});
	expect(appliedBatch(doc, current.mutations).doc).toEqual(current.nextDoc);
	const ordinary = check(current.nextDoc, change(today()));
	if (!ordinary.ok) throw new Error(JSON.stringify(ordinary.findings));
	expect(writes(ordinary.nextDoc)).toEqual([
		note,
		{ ...opening, value: today() },
	]);
	const denied = check(ordinary.nextDoc, edit);
	if (denied.ok) throw new Error("An ordinary opening day accepted Text.");
	expect(denied.findings.map(({ code }) => code)).toContain(
		"CASE_OPERATION_EXPRESSION_TYPE",
	);
});

it.each(["date", "text"] as const)(
	"replays a historical Hidden Value edit to a %s column that implicitly cleared the opening day mark",
	async (column) => {
		// Older saves stored the unmarked form even for a Text lookup. Seed
		// those entities independently of the reducer that replays the row.
		const { appId, base, context, form, question, answer } =
			await openingDayApp(`unmarked-${column}`);
		const before = structuredClone(base);
		const hidden = before.blueprint.fields[question];
		const write =
			before.blueprint.forms[form]?.caseOperations?.[0]?.writes?.[0];
		if (hidden?.kind !== "hidden" || !hidden.calculate || !write)
			throw new Error("Missing the historical opening day.");
		const calculate = hidden.calculate;
		hidden.calculate = term(literal("later"));
		write.reservedName = true;
		// The original command changed only the calculation. It must still
		// reproduce the stored form without adding a clear to the old row.
		const seq = await appendChangeRow(h.db(), appId, "autosave", [
			{
				kind: "updateField",
				uuid: question,
				targetKind: "hidden",
				patch: { calculate },
			},
		]);
		const head = await loadApp(appId);
		const folded = await foldOpeningDays(appId, before, context, seq);
		expect(folded.forms[form]?.caseOperations?.[0]?.writes).toEqual([
			{ property: "date_opened", value: answer },
		]);
		expect(folded).toEqual(head?.blueprint);
	},
);

it.each([
	["keeps a generated exception on the original write", false],
	["refuses a generated exception after a peer replaces the write", true],
] as const)("opening day autosave %s", async (_scenario, peerEdit) => {
	const { appId, base, context, form, question, operation, answer, text } =
		await openingDayApp("held-literal");
	const writes = (doc: typeof base.blueprint) =>
		doc.forms[form].caseOperations?.[0].writes;
	const property = "date_opened";
	expect(base.blueprint.fields[question]).toMatchObject({
		calculate: term(literal("later")),
	});
	expect(writes(base.blueprint)).toEqual([
		{ property, value: answer, reservedName: true },
	]);
	const store = createBlueprintDocStore();
	store.getState().load(base.blueprint);
	store.getState().startTracking();
	const commands = createBlueprintMutations(store, {
		canEdit: true,
		lookupCommitState: { kind: "ready", lookupContext: context },
		authoringLanguage: null,
	}).inline;
	const calculation = {
		kind: "updateField" as const,
		uuid: question,
		targetKind: "hidden" as const,
		patch: { calculate: text },
	};
	expect(commands.commitMany([calculation]).ok).toBe(true);
	const queued = store.getState().takeCommandBatches();
	expect(queued).toHaveLength(1);
	const mutations = admitMutationBatch(JSON.parse(JSON.stringify(queued[0])));
	// The author changed only the calculation. The generated patch
	// must identify the assignment without overwriting the write.
	expect(mutations).toEqual([
		calculation,
		{
			kind: "updateForm",
			uuid: form,
			patch: {},
			caseOperationPatch: {
				operation: "update-write",
				uuid: operation,
				key: { property },
				openingAssignmentDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
				patch: { reservedName: "lookup" },
			},
		},
	]);
	const local = toPersistableDoc(store.getState().doc);
	expect(local.fields[question]).toMatchObject({ calculate: text });
	expect(writes(local)).toEqual([
		{ property, value: answer, reservedName: "lookup" },
	]);
	expect((await loadApp(appId))?.blueprint).toEqual(base.blueprint);
	const autosave = {
		appId,
		expectedProjectId: PROJECT_A,
		actorUserId: ACTOR,
		kind: "autosave" as const,
		batchId: crypto.randomUUID(),
		mutations,
	};
	if (!peerEdit) {
		const saved = await commitGuardedBatchOpaque(autosave);
		expect((await loadApp(appId))?.blueprint).toEqual(local);
		expect(await foldOpeningDays(appId, base, context, saved.seq)).toEqual(
			local,
		);
		return;
	}

	// Reapplying the queued calculation would restore its exact Text
	// lookup. Only the peer's changed write distinguishes the assignments.
	const peer = "visit-editor";
	await h.seedProjectMember(peer, PROJECT_A, "editor");
	const value = coalesce(answer, answer);
	const corrected = mutationCommitVerdict(
		hydratePersistedBlueprint(base.blueprint),
		[
			{ ...calculation, patch: { calculate: today() } },
			{
				kind: "updateForm",
				uuid: form,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: operation,
					key: { property },
					patch: { value },
				},
			},
		],
		context,
	);
	if (!corrected.ok) throw new Error(JSON.stringify(corrected.findings));
	const changed = await commitGuardedBatchOpaque({
		...autosave,
		actorUserId: peer,
		batchId: crypto.randomUUID(),
		mutations: corrected.mutations,
	});
	const expected = toPersistableDoc(corrected.nextDoc);
	expect(writes(expected)).toEqual([{ property, value }]);
	expect(expected.fields[question]).toMatchObject({ calculate: today() });
	expect(
		mutationCommitVerdict(corrected.nextDoc, mutations, context),
	).toMatchObject({
		ok: false,
		findings: [{ code: "MUTATION_TARGET_INVALID" }],
	});
	await expect(commitGuardedBatchOpaque(autosave)).rejects.toThrow(
		BlueprintCommitRejectedError,
	);
	const head = await loadApp(appId);
	expect(head?.mutation_seq).toBe(changed.seq);
	expect(head?.blueprint).toEqual(expected);
	expect(await foldOpeningDays(appId, base, context, changed.seq)).toEqual(
		expected,
	);
});

it.each([
	["accepts Undo restoring a recorded Hidden Value exception", "baseline"],
	["refuses queued Undo after a peer changes the case write", "peer"],
	["allows Undo and Redo of a later HQ exception until HQ clears it", "hq"],
] as const)("opening day autosave %s", async (_scenario, source) => {
	const app = await openingDayApp(
		source === "hq" ? "unmarked-date" : "hidden",
		"update",
	);
	const {
		appId,
		base,
		context,
		form,
		question,
		operation,
		answer,
		day,
		text,
		edit,
	} = app;
	const autosave = {
		appId,
		expectedProjectId: PROJECT_A,
		actorUserId: ACTOR,
		kind: "autosave" as const,
	};
	const takeFromHq = (
		expectedHeadSeq: number,
		mutations: ReturnType<typeof admitMutationBatch>,
	) =>
		commitGuardedBatchOpaque({
			...autosave,
			kind: "hq-changes",
			expectedHeadSeq,
			batchId: crypto.randomUUID(),
			mutations,
		});
	let original = base.blueprint;
	if (source === "hq") {
		const granted = await takeFromHq(
			base.mutation_seq,
			openingDayExceptionRequest(app),
		);
		original = toPersistableDoc(granted.committedDoc);
	}
	const store = createBlueprintDocStore();
	store.getState().load(original);
	store.getState().startTracking();
	const access = {
		canEdit: true,
		lookupCommitState: { kind: "ready" as const, lookupContext: context },
	};
	const commands = createBlueprintMutations(store, {
		...access,
		authoringLanguage: null,
	}).inline;
	const queuedSave = () => {
		const batches = store.getState().takeCommandBatches();
		expect(batches).toHaveLength(1);
		return {
			...autosave,
			batchId: crypto.randomUUID(),
			mutations: admitMutationBatch(JSON.parse(JSON.stringify(batches[0]))),
		};
	};
	const opening = (doc: typeof base.blueprint) =>
		doc.forms[form]?.caseOperations?.find((op) => op.uuid === operation);
	const property = "date_opened";
	const restored = [{ property, value: answer, reservedName: "lookup" }];
	expect(opening(original)?.writes).toEqual(restored);
	const correction = commands.commitMany([
		{
			kind: "updateField",
			uuid: question,
			targetKind: "hidden",
			patch: { calculate: day },
		},
	]);
	expect(correction.ok).toBe(true);
	const fix = queuedSave();
	await commitGuardedBatchOpaque(fix);
	const corrected = await loadApp(appId);
	if (!corrected) throw new Error("Missing the corrected opening day.");
	expect(opening(corrected.blueprint)?.writes).toEqual([
		{ property, value: answer },
	]);
	expect(corrected.blueprint.fields[question]).toMatchObject({
		calculate: day,
	});
	expect(runHistoryStep(store.getState(), "undo", access)).toMatchObject({
		kind: "applied",
	});
	const undo = queuedSave();
	expect(undo.mutations).toEqual([
		{
			kind: "updateField",
			uuid: question,
			targetKind: "hidden",
			patch: { calculate: text },
		},
		{
			kind: "updateForm",
			uuid: form,
			patch: {},
			caseOperationPatch: {
				operation: "update-write",
				uuid: operation,
				key: { property },
				openingAssignmentDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
				patch: { reservedName: "lookup" },
			},
		},
	]);
	expect(opening(store.getState().doc)?.writes).toEqual(restored);
	if (source === "hq") {
		await commitGuardedBatchOpaque(undo);
		for (const action of ["redo", "undo"] as const) {
			expect(runHistoryStep(store.getState(), action, access)).toMatchObject({
				kind: "applied",
			});
			const saved = await commitGuardedBatchOpaque(queuedSave());
			expect(toPersistableDoc(saved.committedDoc)).toEqual(
				action === "undo" ? original : corrected.blueprint,
			);
		}
		// The exact same correction taken from HQ revokes the earlier
		// permission. A fresh autosave can't use the older grant again.
		const cleared = await takeFromHq(await readSeq(appId), fix.mutations);
		await expect(
			commitGuardedBatchOpaque({ ...undo, batchId: crypto.randomUUID() }),
		).rejects.toThrow(BlueprintCommitRejectedError);
		expect(await readSeq(appId)).toBe(cleared.seq);
		expect((await loadApp(appId))?.blueprint).toEqual(base.blueprint);
		expect(await foldOpeningDays(appId, base, context, cleared.seq)).toEqual(
			base.blueprint,
		);
		return;
	}
	if (source === "baseline") {
		const saved = await commitGuardedBatchOpaque(undo);
		const head = await loadApp(appId);
		if (!head) throw new Error("Missing the restored opening day.");
		expect(head.blueprint).toEqual(base.blueprint);
		expect(await foldOpeningDays(appId, base, context, saved.seq)).toEqual(
			head.blueprint,
		);
		return;
	}

	// The peer's expression still needs the exception if Undo restores
	// Text. Only the changed assignment should invalidate the queued mark.
	const peer = "visit-editor";
	await h.seedProjectMember(peer, PROJECT_A, "editor");
	const value = coalesce(answer, answer);
	const changed = await commitGuardedBatchOpaque({
		...autosave,
		actorUserId: peer,
		batchId: crypto.randomUUID(),
		mutations: edit(value),
	});
	await expect(commitGuardedBatchOpaque(undo)).rejects.toThrow(
		BlueprintCommitRejectedError,
	);
	const head = await loadApp(appId);
	if (!head) throw new Error("Missing the peer's edit.");
	expect(head.mutation_seq).toBe(changed.seq);
	expect(opening(head.blueprint)?.writes).toEqual([{ property, value }]);
	expect(head.blueprint.fields[question]).toMatchObject({ calculate: day });
	expect(
		mutationCommitVerdict(
			hydratePersistedBlueprint(head.blueprint),
			undo.mutations,
			context,
		),
	).toMatchObject({
		ok: false,
		findings: [{ code: "MUTATION_TARGET_INVALID" }],
	});
	expect(await foldOpeningDays(appId, base, context, changed.seq)).toEqual(
		head.blueprint,
	);
});

function openingDayExceptionRequest(
	app: Awaited<ReturnType<typeof openingDayApp>>,
) {
	const { base, context, form, question, operation, answer, day, text } = app;
	const doc = hydratePersistedBlueprint(base.blueprint);
	const key = { property: "date_opened" };
	expect(doc.fields[question]).toMatchObject({ calculate: day });
	expect(
		doc.forms[form].caseOperations?.find((op) => op.uuid === operation)?.writes,
	).toEqual([{ ...key, value: answer }]);
	const calculation = {
		kind: "updateField" as const,
		uuid: question,
		targetKind: "hidden" as const,
		patch: { calculate: text },
	};
	const assignment = openingAssignment(
		appliedBatch(doc, [calculation]).doc,
		form,
		operation,
		key,
	);
	if (!assignment) throw new Error("Missing the proposed opening day.");
	const mutations = admitMutationBatch([
		calculation,
		{
			kind: "updateForm",
			uuid: form,
			patch: {},
			caseOperationPatch: {
				operation: "update-write",
				uuid: operation,
				key,
				openingAssignmentDigest: openingAssignmentDigest(assignment),
				patch: { reservedName: "lookup" },
			},
		},
	]);
	// The commands describe the right assignment. Only the app's recorded
	// history distinguishes this request from a legitimate Undo.
	const proposed = mutationCommitVerdict(doc, mutations, context);
	if (!proposed.ok) throw new Error(JSON.stringify(proposed.findings));
	expect(proposed.mutations).toEqual(mutations);
	expect(proposed.nextDoc.fields[question]).toMatchObject({ calculate: text });
	expect(
		proposed.nextDoc.forms[form].caseOperations?.find(
			(op) => op.uuid === operation,
		)?.writes,
	).toEqual([{ ...key, value: answer, reservedName: "lookup" }]);
	return mutations;
}

it("refuses an autosave requesting an unrecorded opening day exception even with a matching assignment digest", async () => {
	const app = await openingDayApp("unmarked-date", "update");
	const { appId, base } = app;
	const mutations = openingDayExceptionRequest(app);
	await expect(
		commitGuardedBatchOpaque({
			appId,
			expectedProjectId: PROJECT_A,
			actorUserId: ACTOR,
			kind: "autosave",
			batchId: crypto.randomUUID(),
			mutations,
		}),
	).rejects.toThrow(BlueprintCommitRejectedError);
	expect(await readSeq(appId)).toBe(base.mutation_seq);
	expect((await loadApp(appId))?.blueprint).toEqual(base.blueprint);
});

it("folds a restored Date without its obsolete mark and a redone Time with its needed mark", async () => {
	const {
		appId,
		base,
		context,
		form,
		day,
		answer: time,
		edit,
	} = await openingDayApp("historical-date");
	const store = createBlueprintDocStore();
	store.getState().load(base.blueprint);
	store.getState().startTracking();
	const verdict = mutationCommitVerdict(
		store.getState().doc,
		edit(time),
		context,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	store.getState().commitDoc(verdict.nextDoc, verdict.mutations);
	const save = (mutations: ReturnType<typeof admitMutationBatch>) =>
		commitGuardedBatchOpaque({
			appId,
			expectedProjectId: PROJECT_A,
			batchId: crypto.randomUUID(),
			actorUserId: ACTOR,
			kind: "autosave",
			mutations,
		});
	const saveQueued = () => {
		const batches = store.getState().takeCommandBatches();
		expect(batches).toHaveLength(1);
		return save(admitMutationBatch(JSON.parse(JSON.stringify(batches[0]))));
	};
	await saveQueued();
	// The time answer still needed the mark. Merely stating it explicitly
	// in an ordinary edit to the date column cannot restore the exception.
	await expect(save(edit(day, true))).rejects.toThrow(
		BlueprintCommitRejectedError,
	);
	const undo = store.getState().historyStepBatch("undo")?.batch;
	if (undo === undefined) throw new Error("Missing the opening day inverse.");
	// The inverse on its own would keep a mark the column no longer needs.
	// Only the command batch the history gate finishes may enter the log.
	await expect(save(undo)).rejects.toThrow(BlueprintCommitRejectedError);
	for (const action of ["undo", "redo", "undo"] as const) {
		expect(
			runHistoryStep(store.getState(), action, {
				canEdit: true,
				lookupCommitState: { kind: "ready", lookupContext: context },
			}),
		).toMatchObject({ kind: "applied" });
		const saved = await saveQueued();
		const head = await loadApp(appId);
		expect(head?.blueprint.forms[form]?.caseOperations?.[0]?.writes).toEqual([
			{
				property: "date_opened",
				value: action === "undo" ? day : time,
				...(action === "redo" && { reservedName: true }),
			},
		]);
		expect(await foldOpeningDays(appId, base, context, saved.seq)).toEqual(
			head?.blueprint,
		);
	}
});

async function foldOpeningDays(
	appId: string,
	base: Awaited<ReturnType<typeof openingDayApp>>["base"],
	context: Awaited<ReturnType<typeof openingDayApp>>["context"] | "historical",
	seq: number,
) {
	const suffix = await h
		.db()
		.selectFrom("app_changes")
		.select([
			"seq",
			"batch_id",
			"run_id",
			"actor_id",
			"kind",
			"from_project_id",
			"to_project_id",
		])
		.select(sql<string>`mutations::text`.as("mutationsText"))
		.where("app_id", "=", appId)
		.where("seq", ">", base.mutation_seq)
		.orderBy("seq")
		.execute();
	const input = {
		baselineSnapshotText: JSON.stringify(base.blueprint),
		baselineSeq: base.mutation_seq,
		baselineProjectId: PROJECT_A,
		suffix,
	};
	if (context === "historical")
		return foldCanonicalAppChangeSuffixBounded({ ...input, targetSeq: seq })
			.snapshot;
	const folded = replayCanonicalAppChangeSuffix({
		...input,
		expectedHeadSeq: seq,
		expectedFinalProjectId: PROJECT_A,
		finalLookupContext: context,
	});
	return folded.snapshot;
}

describe("lookup materialization versus resource deletion", () => {
	it("backfills exact edges from a hydrated historical carrier and clears them when the carrier is removed", async () => {
		const table = await createTable(PROJECT_A, "Writer first");
		const column = table.columns[0];
		if (column === undefined) throw new Error("lookup table has no column");
		const { appId, fieldUuid, optionsSource, targets } =
			await seedHistoricalLookupCarrier(table.id, column.id);

		expect(await readTargets(appId)).toEqual(EMPTY_LOOKUP_REFERENCE_TARGETS);
		const hydrated = await loadApp(appId);
		if (!hydrated) throw new Error("historical app disappeared");
		const hydratedDoc = hydratePersistedBlueprint(hydrated.blueprint);
		expect(hydratedDoc.fields[fieldUuid]).toMatchObject({
			kind: "single_select",
			optionsSource,
		});
		expect(extractLookupReferenceTargets(hydratedDoc)).toEqual(targets);

		// An unrelated edit is enough: the writer always reconciles the full set.
		await commitGuardedBatch({
			appId,
			expectedProjectId: PROJECT_A,
			batchId: crypto.randomUUID(),
			mutations: [{ kind: "setAppName", name: "References table" }],
			actorUserId: ACTOR,
			kind: "autosave",
		});
		expect(await readTargets(appId)).toEqual(targets);

		// The backfilled edge is now load-bearing: the composite FK refuses the
		// table's deletion (23001 — restrict violation).
		await expect(
			h.withTransaction((tx) =>
				tx
					.deleteFrom("lookup_tables")
					.where("project_id", "=", PROJECT_A)
					.where("id", "=", table.id)
					.execute(),
			),
		).rejects.toMatchObject({ code: "23001" });

		await commitGuardedBatch({
			appId,
			expectedProjectId: PROJECT_A,
			batchId: crypto.randomUUID(),
			mutations: [
				{
					kind: "updateField",
					uuid: fieldUuid,
					targetKind: "single_select",
					patch: {
						optionsSource: {
							kind: "inline",
							options: [
								{
									uuid: testUuid("inline-option-a"),
									value: "a",
									label: proseText("A"),
								},
								{
									uuid: testUuid("inline-option-b"),
									value: "b",
									label: proseText("B"),
								},
							],
						},
					},
				},
			],
			actorUserId: ACTOR,
			kind: "autosave",
		});
		expect(await readTargets(appId)).toEqual(EMPTY_LOOKUP_REFERENCE_TARGETS);
		const repaired = await loadApp(appId);
		if (!repaired) throw new Error("repaired app disappeared");
		const repairedDoc = hydratePersistedBlueprint(repaired.blueprint);
		const repairedField = repairedDoc.fields[fieldUuid];
		if (
			repairedField?.kind !== "single_select" &&
			repairedField?.kind !== "multi_select"
		) {
			throw new Error("repaired field is no longer a select");
		}
		expect(repairedField.optionsSource).toEqual({
			kind: "inline",
			options: [
				{
					uuid: testUuid("inline-option-a"),
					value: "a",
					label: proseText("A"),
				},
				{
					uuid: testUuid("inline-option-b"),
					value: "b",
					label: proseText("B"),
				},
			],
		});
		expect(extractLookupReferenceTargets(repairedDoc)).toBe(
			EMPTY_LOOKUP_REFERENCE_TARGETS,
		);
	});

	it("refuses a Project rename only for the apps and slots it would break, and retries after repair", async () => {
		const scope = {
			projectId: PROJECT_A,
			actorId: ACTOR,
			role: "owner",
		} as const;
		const table = await createTable(PROJECT_A, "Districts");
		const column = table.columns[0];
		const choices = await createExplicitBlankApp(
			ACTOR,
			PROJECT_A,
			crypto.randomUUID(),
			{ name: "District visit", status: "complete" },
		);
		const menu = await createExplicitBlankApp(
			ACTOR,
			PROJECT_A,
			crypto.randomUUID(),
			{ name: "District menu", status: "complete" },
		);
		const commit = (
			appId: string,
			mutations: Parameters<typeof commitGuardedBatch>[0]["mutations"],
		) =>
			commitGuardedBatch({
				appId,
				expectedProjectId: PROJECT_A,
				batchId: crypto.randomUUID(),
				mutations,
				actorUserId: ACTOR,
				kind: "autosave",
			});
		await commit(
			choices.appId,
			introduceLookupOptions(choices.starter.fieldUuid, table.id, column.id),
		);
		const menuCondition = eq(
			tableLookup(table.id, column.id, matchAll()),
			literal("open"),
		);
		await commit(menu.appId, [
			setModuleDisplayConditionMutation(menu.starter.moduleUuid, menuCondition),
		]);
		const target = {
			tableId: table.id,
			expectedTableRevision: table.tableRevision,
		};
		const blocked = {
			code: "referenced",
			blockingApps: [
				{ appId: menu.appId, appName: "District menu", deleted: false },
			],
		};
		await expect(
			updateLookupTableTag(scope, { ...target, tag: "districts.v2" }),
		).rejects.toMatchObject(blocked);
		await expect(
			updateLookupColumnWireName(scope, {
				...target,
				columnId: column.id,
				wireName: "district.code",
			}),
		).rejects.toMatchObject(blocked);
		await expect(
			h.withTransaction(async (tx) =>
				applyLookupAuthoringBatchInTransaction(
					tx,
					await authorizeLookupWriteInTransaction(tx, scope, "delete"),
					{
						updateTables: [
							{
								...target,
								name: "Changed in the same batch",
								columnOperations: [
									{
										kind: "update",
										columnId: column.id,
										wireName: "district.code",
									},
								],
							},
						],
					},
				),
			),
		).rejects.toMatchObject(blocked);
		expect(await getLookupTable(scope, table.id)).toEqual(table);
		// The period beside a decimal digit survives the menu's interpolation.
		const renamed = await updateLookupColumnWireName(scope, {
			...target,
			columnId: column.id,
			wireName: "district.2",
		});
		expect((await loadApp(menu.appId))?.app_name).toBe("District menu");
		await commit(menu.appId, [
			setModuleDisplayConditionMutation(menu.starter.moduleUuid, undefined),
		]);
		const retried = await updateLookupColumnWireName(scope, {
			tableId: table.id,
			expectedTableRevision: renamed.tableRevision,
			columnId: column.id,
			wireName: "district.code",
		});
		await updateLookupTableTag(scope, {
			tableId: table.id,
			expectedTableRevision: retried.tableRevision,
			tag: "districts.v2",
		});
		expect((await loadApp(choices.appId))?.app_name).toBe("District visit");
	});

	it("refuses renaming a row detail an app reads where the new name won't work there", async () => {
		const scope = {
			projectId: PROJECT_A,
			actorId: ACTOR,
			role: "owner",
		} as const;
		const table = await createLookupTable(scope, {
			name: "District details",
			tag: "district_details",
			attributes: [{ wireName: "district", label: "District" }],
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		});
		const detail = table.attributes?.[0];
		if (detail === undefined) throw new Error("Expected a row detail.");
		const menu = await createExplicitBlankApp(
			ACTOR,
			PROJECT_A,
			crypto.randomUUID(),
			{ name: "District menu", status: "complete" },
		);
		await commitGuardedBatch({
			appId: menu.appId,
			expectedProjectId: PROJECT_A,
			batchId: crypto.randomUUID(),
			mutations: [
				setModuleDisplayConditionMutation(
					menu.starter.moduleUuid,
					eq(
						tableLookup(table.id, { attributeId: detail.id }, matchAll()),
						literal("north"),
					),
				),
			],
			actorUserId: ACTOR,
			kind: "autosave",
		});
		const current = await getLookupTable(scope, table.id);
		const rename = (wireName: string) =>
			h.withTransaction(async (tx) =>
				applyLookupAuthoringBatchInTransaction(
					tx,
					await authorizeLookupWriteInTransaction(tx, scope, "delete"),
					{
						updateTables: [
							{
								tableId: table.id,
								expectedTableRevision: current.tableRevision,
								attributes: [{ id: detail.id, wireName, label: "District" }],
								reviewed: {
									projectRevision: current.projectRevision,
									readerAppIds: [menu.appId],
								},
							},
						],
					},
				),
			);
		/* The menu's condition is one HQ rewrites periods in. */
		await expect(rename("district.code")).rejects.toMatchObject({
			code: "referenced",
			blockingApps: [
				{ appId: menu.appId, appName: "District menu", deleted: false },
			],
		});
		expect(await getLookupTable(scope, table.id)).toEqual(current);
		await rename("district_code");
		expect(
			(await getLookupTable(scope, table.id)).attributes?.map(
				(member) => member.wireName,
			),
		).toEqual(["district_code"]);
	});

	it("checks a waiting app writer against the Project name that committed first", async () => {
		const scope = {
			projectId: PROJECT_A,
			actorId: ACTOR,
			role: "owner",
		} as const;
		const table = await createTable(PROJECT_A, "Rename first");
		const app = await createExplicitBlankApp(
			ACTOR,
			PROJECT_A,
			crypto.randomUUID(),
			{ name: "Waiting writer", status: "complete" },
		);
		const governance = createPerTestAppDb(h.uri());
		const observer = new Client({ connectionString: h.uri() });
		let writer: Promise<unknown> | undefined;
		try {
			await observer.connect();
			await governance.appDb.transaction().execute(async (tx) => {
				await applyLookupAuthoringBatchInTransaction(
					tx,
					await authorizeLookupWriteInTransaction(tx, scope, "delete"),
					{
						updateTables: [
							{
								tableId: table.id,
								expectedTableRevision: table.tableRevision,
								columnOperations: [
									{
										kind: "update",
										columnId: table.columns[0].id,
										wireName: "district·code",
									},
								],
							},
						],
					},
				);
				const [{ pid }] = (
					await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)
				).rows;
				writer = commitGuardedBatch({
					appId: app.appId,
					expectedProjectId: PROJECT_A,
					batchId: crypto.randomUUID(),
					mutations: introduceLookupOptions(
						app.starter.fieldUuid,
						table.id,
						table.columns[0].id,
					),
					actorUserId: ACTOR,
					kind: "autosave",
				}).catch((error: unknown) => error);
				await waitUntilBackendBlockedBy(observer, pid);
			});
			expect(await writer).toBeInstanceOf(BlueprintCommitRejectedError);
			expect(await readSeq(app.appId)).toBe(1);
			expect(await readTargets(app.appId)).toEqual(
				EMPTY_LOOKUP_REFERENCE_TARGETS,
			);
			expect((await getLookupTable(scope, table.id)).columns[0].wireName).toBe(
				"district·code",
			);
		} finally {
			await writer;
			await observer.end();
			await governance.destroy();
		}
	});

	it("holds table admission through commit so a concurrent delete blocks, then loses", async () => {
		const table = await createTable(PROJECT_A, "Serialized writer first");
		const column = table.columns[0];
		if (column === undefined) throw new Error("lookup table has no column");
		const { appId, targets } = await seedHistoricalLookupCarrier(
			table.id,
			column.id,
		);
		// Park the app writer mid-transaction, after it has taken table admission,
		// so the delete provably arrives while that admission is held.
		await h.pool().query(`
			CREATE FUNCTION wait_authoritative_writer_race() RETURNS trigger
			LANGUAGE plpgsql AS $function$
			BEGIN
				PERFORM pg_advisory_xact_lock(
					hashtext(current_database()),
					${WRITER_RACE_ADVISORY_KEY}
				);
				RETURN NEW;
			END
			$function$;
			CREATE TRIGGER wait_authoritative_writer_race
			BEFORE UPDATE ON apps
			FOR EACH ROW EXECUTE FUNCTION wait_authoritative_writer_race();
		`);

		const blocker = new Client({ connectionString: h.uri() });
		const deleter = new Client({ connectionString: h.uri() });
		const observer = new Client({ connectionString: h.uri() });
		const pending: Promise<unknown>[] = [];
		try {
			await blocker.connect();
			await deleter.connect();
			await observer.connect();
			await blocker.query("BEGIN");
			await blocker.query(
				"SELECT pg_advisory_xact_lock(hashtext(current_database()), $1)",
				[WRITER_RACE_ADVISORY_KEY],
			);
			const blockerPid = await backendPid(blocker);
			const writer = commitGuardedBatch({
				appId,
				expectedProjectId: PROJECT_A,
				batchId: crypto.randomUUID(),
				mutations: [{ kind: "setAppName", name: "Admitted writer" }],
				actorUserId: ACTOR,
				kind: "autosave",
			}).then(
				(value) => ({ ok: true as const, value, error: undefined }),
				(error: unknown) => ({ ok: false as const, value: undefined, error }),
			);
			pending.push(writer);
			const writerPid = await waitUntilBackendBlockedBy(observer, blockerPid);

			const deleterPid = await backendPid(deleter);
			const deletion = deleter
				.query("DELETE FROM lookup_tables WHERE project_id = $1 AND id = $2", [
					PROJECT_A,
					table.id,
				])
				.then(
					() => ({ ok: true as const, error: undefined }),
					(error: unknown) => ({ ok: false as const, error }),
				);
			pending.push(deletion);
			await waitUntilBlockedBy(observer, deleterPid, writerPid);

			await blocker.query("COMMIT");
			// The writer wins and its edge lands, so the delete that queued behind
			// it now violates the restrict constraint rather than orphaning a ref.
			const writerOutcome = await writer;
			expect(writerOutcome.ok).toBe(true);
			expect(writerOutcome.value).toMatchObject({ seq: 1, deduped: false });
			const deleteOutcome = await deletion;
			expect(deleteOutcome.ok).toBe(false);
			expect((deleteOutcome.error as { code?: string } | undefined)?.code).toBe(
				"23001",
			);
			expect(await readTargets(appId)).toEqual(targets);
		} finally {
			await blocker.end();
			await Promise.allSettled(pending);
			await Promise.all([deleter.end(), observer.end()]);
		}
	});

	it("lets an admitted resource delete commit first, then rejects the waiting reference introduction", async () => {
		const table = await createTable(PROJECT_A, "Serialized delete first");
		const column = table.columns[0];
		if (column === undefined) throw new Error("lookup table has no column");
		const receipt = await createExplicitBlankApp(
			ACTOR,
			PROJECT_A,
			crypto.randomUUID(),
			{
				name: "Delete-first candidate",
				status: "complete",
			},
		);
		const appId = receipt.appId;
		await h.pool().query(`
			CREATE FUNCTION wait_authoritative_delete_race() RETURNS trigger
			LANGUAGE plpgsql AS $function$
			BEGIN
				PERFORM pg_advisory_xact_lock(
					hashtext(current_database()),
					${DELETE_RACE_ADVISORY_KEY}
				);
				RETURN OLD;
			END
			$function$;
			CREATE TRIGGER wait_authoritative_delete_race
			BEFORE DELETE ON lookup_tables
			FOR EACH ROW EXECUTE FUNCTION wait_authoritative_delete_race();
		`);

		// The harness's injected pool has max=1, so governance needs its own
		// bounded handle; otherwise the app writer would queue for a connection
		// instead of proving it waits on governance's table lock.
		const governance = createPerTestAppDb(h.uri());
		const blocker = new Client({ connectionString: h.uri() });
		const observer = new Client({ connectionString: h.uri() });
		const pending: Promise<unknown>[] = [];
		try {
			await blocker.connect();
			await observer.connect();
			await blocker.query("BEGIN");
			await blocker.query(
				"SELECT pg_advisory_xact_lock(hashtext(current_database()), $1)",
				[DELETE_RACE_ADVISORY_KEY],
			);
			const blockerPid = await backendPid(blocker);

			const deletion = governance.appDb
				.transaction()
				.execute(async (tx) =>
					applyLookupSchemaGovernanceInTransaction(
						tx,
						{ projectId: PROJECT_A, actorId: ACTOR, role: "owner" },
						{
							kind: "delete-table",
							tableId: table.id,
							expectedTableRevision: table.tableRevision,
						},
					),
				)
				.then(
					(value) => ({ ok: true as const, value, error: undefined }),
					(error: unknown) => ({ ok: false as const, value: undefined, error }),
				);
			pending.push(deletion);
			// The BEFORE DELETE trigger runs only after governance owns Project,
			// table, and exact-edge admission locks.
			const governancePid = await waitUntilBackendBlockedBy(
				observer,
				blockerPid,
			);

			const writer = commitGuardedBatch({
				appId,
				expectedProjectId: PROJECT_A,
				batchId: crypto.randomUUID(),
				mutations: introduceLookupOptions(
					receipt.starter.fieldUuid,
					table.id,
					column.id,
				),
				actorUserId: ACTOR,
				kind: "autosave",
			}).then(
				(value) => ({ ok: true as const, value, error: undefined }),
				(error: unknown) => ({ ok: false as const, value: undefined, error }),
			);
			pending.push(writer);
			const writerPid = await waitUntilBackendBlockedBy(
				observer,
				governancePid,
			);
			await waitUntilBlockedBy(observer, writerPid, governancePid);

			await blocker.query("COMMIT");
			const deletionOutcome = await deletion;
			expect(deletionOutcome.ok).toBe(true);
			expect(deletionOutcome.value).toMatchObject({
				kind: "delete-table",
				tableId: table.id,
			});
			// The writer wakes to find its target gone and refuses wholesale — a
			// partial commit here would leave an edge to a table that no longer is.
			const writerOutcome = await writer;
			expect(writerOutcome.ok).toBe(false);
			expect(writerOutcome.error).toBeInstanceOf(BlueprintCommitRejectedError);
			expect(writerOutcome.error).toMatchObject({
				name: "BlueprintCommitRejectedError",
				message:
					"One or more lookup tables used by this app are no longer available in its Project. Remove or replace those references, then try again.",
			});
			expect(await readSeq(appId)).toBe(1);
			expect((await loadApp(appId))?.app_name).toBe("Delete-first candidate");
			expect(await readTargets(appId)).toEqual(EMPTY_LOOKUP_REFERENCE_TARGETS);
			const deletedTable = await h
				.db()
				.selectFrom("lookup_tables")
				.select("id")
				.where("project_id", "=", PROJECT_A)
				.where("id", "=", table.id)
				.executeTakeFirst();
			expect(deletedTable).toBeUndefined();
		} finally {
			await blocker.end();
			await Promise.allSettled(pending);
			await observer.end();
			await governance.destroy();
		}
	});

	it("makes missing and foreign targets the same typed, no-write rejection", async () => {
		const foreign = await createTable(PROJECT_B, "Foreign");
		const foreignColumn = foreign.columns[0];
		if (foreignColumn === undefined) {
			throw new Error("foreign lookup table has no column");
		}
		const errors: Error[] = [];
		for (const [tableId, columnId] of [
			[MISSING_TABLE_ID, MISSING_COLUMN_ID],
			[foreign.id, foreignColumn.id],
		] as const) {
			const receipt = await createExplicitBlankApp(
				ACTOR,
				PROJECT_A,
				crypto.randomUUID(),
				{
					name: "Unavailable candidate",
					status: "complete",
				},
			);
			const appId = receipt.appId;
			const error = await commitGuardedBatch({
				appId,
				expectedProjectId: PROJECT_A,
				batchId: crypto.randomUUID(),
				mutations: introduceLookupOptions(
					receipt.starter.fieldUuid,
					tableId,
					columnId,
				),
				actorUserId: ACTOR,
				kind: "autosave",
			}).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(BlueprintCommitRejectedError);
			errors.push(error as Error);
			expect(await readSeq(appId)).toBe(1);
		}
		// Identical copy for both: a differing message would confirm that a table
		// exists in a Project the caller cannot see.
		expect(errors[0]?.message).toBe(errors[1]?.message);
	});
});

describe("cross-Project move", () => {
	it("requires an exact empty lookup closure before it will move an app", async () => {
		const table = await createTable(PROJECT_A, "Move blocker");
		const column = table.columns[0];
		if (column === undefined) throw new Error("lookup table has no column");
		const { appId, fieldUuid, targets } = await seedHistoricalLookupCarrier(
			table.id,
			column.id,
		);
		await materializeTargets(appId, PROJECT_A, targets);

		const move = () =>
			commitAppProjectMove(appId, {
				toProjectId: PROJECT_B,
				expectedFromProjectId: PROJECT_A,
				actorUserId: ACTOR,
				assetIdMap: new Map(),
			});

		// A referencing app cannot move: its edges are Project-scoped, and the
		// destination Project does not own that table.
		await expect(move()).rejects.toBeInstanceOf(BlueprintCommitRejectedError);
		expect((await h.readAppRow(appId))?.project_id).toBe(PROJECT_A);
		expect(await readTargets(appId)).toEqual(targets);

		// Clearing only the STORED edges is not enough — the blueprint still
		// carries the reference, and that skew is itself a refusal.
		await materializeTargets(appId, PROJECT_A, EMPTY_LOOKUP_REFERENCE_TARGETS);
		await expect(move()).rejects.toBeInstanceOf(BlueprintCommitRejectedError);
		expect((await h.readAppRow(appId))?.project_id).toBe(PROJECT_A);

		// Removing the carrier itself converges both sides on empty, and the move
		// becomes available.
		await commitGuardedBatch({
			appId,
			expectedProjectId: PROJECT_A,
			batchId: crypto.randomUUID(),
			mutations: [
				{
					kind: "updateField",
					uuid: fieldUuid,
					targetKind: "single_select",
					patch: {
						optionsSource: {
							kind: "inline",
							options: [
								{
									uuid: testUuid("inline-option-a"),
									value: "a",
									label: proseText("A"),
								},
								{
									uuid: testUuid("inline-option-b"),
									value: "b",
									label: proseText("B"),
								},
							],
						},
					},
				},
			],
			actorUserId: ACTOR,
			kind: "autosave",
		});
		expect(await readTargets(appId)).toEqual(EMPTY_LOOKUP_REFERENCE_TARGETS);
		await expect(move()).resolves.toEqual({ kind: "moved" });
		expect((await h.readAppRow(appId))?.project_id).toBe(PROJECT_B);
		expect(await readTargets(appId)).toEqual(EMPTY_LOOKUP_REFERENCE_TARGETS);
	});
});

describe("edge repair maintenance writer", () => {
	it("rederives structural edges from the committed blueprint without history or sequence", async () => {
		const table = await createTable(PROJECT_A, "Repair target");
		const stale = await createTable(PROJECT_A, "Repair stale");
		const column = table.columns[0];
		if (column === undefined) throw new Error("lookup table has no column");
		const { appId, targets } = await seedHistoricalLookupCarrier(
			table.id,
			column.id,
		);
		// A stored edge to a table the blueprint never references, plus the
		// missing real carrier edges, is exactly the scan's mismatch shape.
		await materializeTargets(appId, PROJECT_A, tableTargets(stale.id));

		const seqBefore = await readSeq(appId);
		expect(await repairLookupReferenceEdges(appId)).toEqual({
			kind: "repaired",
		});
		expect(await readTargets(appId)).toEqual(targets);
		expect(await repairLookupReferenceEdges(appId)).toEqual({
			kind: "unchanged",
		});
		// Edges are derived state, so a repair must not appear in the history
		// every live client replays.
		expect(await readSeq(appId)).toBe(seqBefore);
		const history = await h
			.db()
			.selectFrom("app_changes")
			.select("seq")
			.where("app_id", "=", appId)
			.execute();
		expect(history).toEqual([]);
	});

	it("fails closed on a missing app", async () => {
		await expect(repairLookupReferenceEdges("missing-app")).rejects.toThrow(
			"app row is unavailable",
		);
	});
});
