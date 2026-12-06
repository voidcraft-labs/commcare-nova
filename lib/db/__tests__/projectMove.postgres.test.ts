import { createHash } from "node:crypto";
import { retainedDocument } from "@/__tests__/helpers/admittedSource";
import { insertThreadFixture } from "@/__tests__/helpers/threadFixture";
import type { NovaUIMessage } from "@/lib/chat/attachmentRefs";
import { threadMessagesSql } from "@/lib/db/threadTranscript";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	loadThreadRetainedSources,
	retainedSourceRevision,
	retainThreadSource,
} from "../threadSources";
/** Final atomic Project-move protocol against one shared Postgres database. */

import type { UIMessage } from "ai";
import { type Kysely, sql } from "kysely";
import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import type { Database } from "@/lib/case-store/sql/database";
import { foldDeploymentAttempt } from "@/lib/deployment/store";
import type { BlueprintDoc, CaseType } from "@/lib/domain";
import type { MediaAssetId } from "@/lib/domain/multimedia";
import {
	commitAppProjectMoveInTransaction,
	prepareAppProjectMoveInTransaction,
	repairAppCaseTenancy,
} from "../apps";
import {
	authorizeCaseMutationInTransaction,
	authorizeSystemSchemaMutationInTransaction,
} from "../caseMutationAuthorization";
import {
	BlueprintCommitRejectedError,
	CommitReauthError,
} from "../commitGuard";
import {
	initializeWebActivityRestore,
	recordWebFormActivity,
} from "../previewWebActivity";
import { mergeThreadTurnMessages } from "../threads";
import { setupAppStateTestDb } from "./appStateTestDb";
import { createPerTestAppDb } from "./perTestAppDb";

const h = setupAppStateTestDb("project_move_");
const ACTOR = "move-owner";
const SOURCE_OWNER = "source-owner";
const SOURCE = "project-source";
const DESTINATION = "project-destination";

function moveableBlueprint(
	appName: string,
	caseTypes?: readonly CaseType[],
): BlueprintDoc {
	return buildDoc({
		appName,
		modules: [
			{
				name: "Workflow",
				forms: [
					{
						name: "Survey",
						type: "survey",
						fields: [f({ kind: "text", id: "note" })],
					},
				],
			},
		],
		...(caseTypes !== undefined && { caseTypes: [...caseTypes] }),
	});
}

async function seedMoveableApp(args: {
	id: string;
	owner?: string;
	projectId?: string;
	appName?: string;
	caseTypes?: readonly CaseType[];
	state?: {
		status?: "generating" | "complete" | "error";
		awaiting_input?: boolean;
		run_id?: string | null;
		run_holder_nonce?: string | null;
		updated_at?: Date;
		deleted_at?: Date | null;
	};
}): Promise<string> {
	const appId = await h.seedAppWithBlueprint(
		moveableBlueprint(args.appName ?? "Project move", args.caseTypes),
		{
			id: args.id,
			owner: args.owner ?? ACTOR,
			projectId: args.projectId ?? SOURCE,
		},
	);
	if (args.state !== undefined) {
		await h
			.db()
			.updateTable("apps")
			.set(args.state)
			.where("id", "=", appId)
			.execute();
	}
	return appId;
}

async function prepareMove(appId: string, actorUserId = ACTOR) {
	return h
		.db()
		.transaction()
		.execute(async (tx) => {
			return prepareAppProjectMoveInTransaction(tx, {
				appId,
				expectedFromProjectId: SOURCE,
				toProjectId: DESTINATION,
				actorUserId,
			});
		});
}

async function commitMove(
	appId: string,
	options: {
		assetIdMap?: ReadonlyMap<MediaAssetId, MediaAssetId>;
		insideTransaction?: () => Promise<void>;
	} = {},
) {
	return h
		.db()
		.transaction()
		.execute(async (tx) => {
			const result = await commitAppProjectMoveInTransaction(
				tx,
				{
					appId,
					expectedFromProjectId: SOURCE,
					toProjectId: DESTINATION,
					actorUserId: ACTOR,
					assetIdMap: options.assetIdMap ?? new Map(),
				},
				{
					batchId: crypto.randomUUID(),
				},
			);
			await options.insideTransaction?.();
			return result;
		});
}

async function seedReadyAsset(args: {
	id: MediaAssetId;
	projectId: string;
	kind: "image" | "document";
}): Promise<void> {
	const extension = args.kind === "image" ? ".png" : ".pdf";
	const mimeType = args.kind === "image" ? "image/png" : "application/pdf";
	await h
		.db()
		.insertInto("media_assets")
		.values({
			id: args.id,
			project_id: args.projectId,
			owner: ACTOR,
			content_hash: args.id.padEnd(64, "a").slice(0, 64),
			mime_type: mimeType,
			extension,
			size_bytes: 256,
			dimensions:
				args.kind === "image"
					? JSON.stringify({ width: 32, height: 32 })
					: null,
			duration_ms: null,
			kind: args.kind === "image" ? "image" : "pdf",
			gcs_object_key: `projects/${args.projectId}/${args.id}${extension}`,
			original_filename:
				args.kind === "image" ? "field-photo.png" : "requirements.pdf",
			display_name: args.kind === "image" ? "Field photo" : "Requirements",
			status: "ready",
			media_format: args.kind === "image" ? "png" : null,
			extract:
				args.kind === "document"
					? JSON.stringify({
							status: "ready",
							version: 1,
							model: "test-extractor",
							truncated: false,
							charCount: 12,
							extractedAt: Date.now(),
							title: "Requirements",
							summary: "requirements",
						})
					: null,
		})
		.execute();
}

function attachedMessage(
	id: string,
	attachments: Array<Record<string, unknown>>,
): UIMessage {
	return {
		id,
		role: "user",
		parts: [{ type: "text", text: "Use these files" }],
		metadata: { attachments, source: "browser" },
	} as UIMessage;
}

async function seedThread(
	appId: string,
	threadId: string,
	messages: readonly UIMessage[],
): Promise<void> {
	const now = new Date().toISOString();
	await insertThreadFixture(h.db(), {
		thread_id: threadId,
		app_id: appId,
		created_at: now,
		updated_at: now,
		thread_type: "edit",
		summary: "Use these files",
		run_id: "historical-run",
		active_stream_id: null,
		active_holder_nonce: null,
		messages: JSON.stringify(messages),
	});
	await retainFixtureSources(threadId, messages);
}

async function retainFixtureSources(
	threadId: string,
	messages: readonly UIMessage[],
) {
	await h
		.db()
		.transaction()
		.execute(async (tx) => {
			for (const message of messages as NovaUIMessage[])
				for (const ref of message.metadata?.attachments ?? []) {
					const bytes = Buffer.from("retained figure");
					await retainThreadSource(tx, {
						threadId,
						messageId: message.id,
						assetId: ref.assetId,
						provenance: "admitted",
						source:
							ref.kind === "image"
								? {
										kind: "image",
										filename: ref.filename,
										mimeType: "image/png",
										contentHash: "fixture-image",
										content: {
											kind: "image",
											mediaType: "image/png",
											dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
											bytesDigest: createHash("sha256")
												.update(bytes)
												.digest("hex"),
										},
									}
								: { ...retainedDocument(ref.assetId), filename: ref.filename },
					});
				}
		});
}

async function seedCase(appId: string, projectId: string): Promise<void> {
	await h.pool().query(
		`INSERT INTO cases
			(case_id, app_id, project_id, case_type, case_name, owner_id, status, properties)
		 VALUES ($1, $2, $3, 'household', 'Test household', $4, 'open', '{}'::jsonb)`,
		[crypto.randomUUID(), appId, projectId, ACTOR],
	);
}

// Attach both handlers before waiting on a database fence so an early failure
// remains observable without becoming an unhandled rejection during polling.
function outcome<T>(promise: Promise<T>) {
	return promise.then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	);
}

function makeSystemSchemaStore(
	observedProjects: string[],
	db: Kysely<Database> = h.db() as unknown as Kysely<Database>,
): PostgresCaseStore {
	return new PostgresCaseStore({
		projectId: null,
		actorUserId: null,
		ownerId: null,
		db,
		sampleGenerator: new HeuristicCaseGenerator(),
		authorizeSchemaMutation: async (tx, args) => {
			const scope = await authorizeSystemSchemaMutationInTransaction(tx, args);
			observedProjects.push(scope.projectId);
		},
	});
}

function makeActorCaseStore(db: Kysely<Database>): PostgresCaseStore {
	return new PostgresCaseStore({
		projectId: SOURCE,
		actorUserId: ACTOR,
		ownerId: ACTOR,
		db,
		sampleGenerator: new HeuristicCaseGenerator(),
		authorizeMutation: authorizeCaseMutationInTransaction,
	});
}

function applyHouseholdSchema(store: PostgresCaseStore, appId: string) {
	const caseType: CaseType = { name: "household", properties: [] };
	return store.applySchemaChange({
		appId,
		caseType: caseType.name,
		caseTypeSchemas: new Map([[caseType.name, caseType]]),
	});
}

function insertHousehold(
	store: PostgresCaseStore,
	appId: string,
	name: string,
) {
	return store.insert({
		appId,
		row: {
			case_type: "household",
			case_name: name,
			status: "open",
			properties: {},
		},
	});
}

async function waitForBlockedLocks(
	observer: Client,
	minimum: number,
): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const result = await observer.query<{ count: string }>(`
			SELECT count(*)::text AS count
			FROM pg_locks AS locks
			JOIN pg_stat_activity AS activity ON activity.pid = locks.pid
			WHERE activity.datname = current_database()
			  AND NOT locks.granted
		`);
		if (Number(result.rows[0]?.count ?? 0) >= minimum) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out waiting for ${minimum} blocked database lock(s).`);
}

describe("atomic Project move", () => {
	it("schema-first holds the app placement through Phase A before a Project move", async () => {
		const appId = await seedMoveableApp({
			id: "app-schema-first-move",
			caseTypes: [{ name: "household", properties: [] }],
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		const observedProjects: string[] = [];
		const schemaDb = createPerTestAppDb(h.uri());
		const store = makeSystemSchemaStore(
			observedProjects,
			schemaDb.appDb as unknown as Kysely<Database>,
		);
		const gateKey = 9_081_201;
		const gate = new Client({ connectionString: h.uri() });
		let schema: Promise<unknown> | undefined;
		let move: Promise<unknown> | undefined;
		try {
			await gate.connect();
			await gate.query("SELECT pg_advisory_lock($1)", [gateKey]);
			await gate.query(`
				CREATE FUNCTION test_pause_schema_first() RETURNS trigger
				LANGUAGE plpgsql AS $$
				BEGIN
					PERFORM pg_advisory_xact_lock(${gateKey});
					RETURN NEW;
				END
				$$;
				CREATE TRIGGER test_pause_schema_first_trigger
					BEFORE INSERT OR UPDATE ON case_type_schemas
					FOR EACH ROW EXECUTE FUNCTION test_pause_schema_first();
			`);
			schema = outcome(applyHouseholdSchema(store, appId));
			await waitForBlockedLocks(gate, 1);
			move = outcome(commitMove(appId));
			// The schema transaction waits on the advisory test gate while holding
			// `apps FOR SHARE`; the move must queue behind that app-row fence.
			await waitForBlockedLocks(gate, 2);
			await gate.query("SELECT pg_advisory_unlock($1)", [gateKey]);
			await expect(schema).resolves.toMatchObject({ value: { migrated: 0 } });
			await expect(move).resolves.toEqual({ value: { kind: "moved" } });
		} finally {
			// Closing the session releases its advisory lock even after setup fails.
			await gate.end();
			await Promise.allSettled([schema, move]);
			await schemaDb.destroy();
		}

		expect(observedProjects).toEqual([SOURCE]);
		expect((await h.readAppRow(appId))?.project_id).toBe(DESTINATION);
	}, 15_000);

	it("move-first makes a waiting system schema write bind the destination Project", async () => {
		const appId = await seedMoveableApp({
			id: "app-move-first-schema",
			caseTypes: [{ name: "household", properties: [] }],
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		const observedProjects: string[] = [];
		const schemaDb = createPerTestAppDb(h.uri());
		const store = makeSystemSchemaStore(
			observedProjects,
			schemaDb.appDb as unknown as Kysely<Database>,
		);
		let markMoveInside!: () => void;
		const moveInside = new Promise<void>((resolve) => {
			markMoveInside = resolve;
		});
		let allowMoveCommit!: () => void;
		const moveCommitAllowed = new Promise<void>((resolve) => {
			allowMoveCommit = resolve;
		});
		const observer = new Client({ connectionString: h.uri() });

		let move: Promise<unknown> | undefined;
		let schema: Promise<unknown> | undefined;
		try {
			await observer.connect();
			move = outcome(
				commitMove(appId, {
					insideTransaction: async () => {
						markMoveInside();
						await moveCommitAllowed;
					},
				}),
			);
			await Promise.race([
				moveInside,
				move.then((result) => {
					throw new Error("Move ended before its transaction hook", {
						cause: result,
					});
				}),
			]);
			schema = outcome(applyHouseholdSchema(store, appId));
			await waitForBlockedLocks(observer, 1);
			allowMoveCommit();
			await expect(move).resolves.toEqual({ value: { kind: "moved" } });
			await expect(schema).resolves.toMatchObject({ value: { migrated: 0 } });
		} finally {
			allowMoveCommit();
			await Promise.allSettled([
				move,
				...(schema !== undefined ? [schema] : []),
			]);
			await observer.end();
			await schemaDb.destroy();
		}

		expect(observedProjects).toEqual([DESTINATION]);
		expect((await h.readAppRow(appId))?.project_id).toBe(DESTINATION);
	}, 15_000);

	it("case-writer-first commits in the source placement before the move rehomes its row", async () => {
		const appId = await seedMoveableApp({
			id: "app-case-writer-first",
			caseTypes: [{ name: "household", properties: [] }],
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		await applyHouseholdSchema(makeSystemSchemaStore([]), appId);
		const writerDb = createPerTestAppDb(h.uri());
		const store = makeActorCaseStore(
			writerDb.appDb as unknown as Kysely<Database>,
		);
		const gateKey = 9_081_203;
		const gate = new Client({ connectionString: h.uri() });
		let write: Promise<unknown> | undefined;
		let move: Promise<unknown> | undefined;
		try {
			await gate.connect();
			await gate.query("SELECT pg_advisory_lock($1)", [gateKey]);
			await gate.query(`
				CREATE FUNCTION test_pause_case_writer_first() RETURNS trigger
				LANGUAGE plpgsql AS $$
				BEGIN
					PERFORM pg_advisory_xact_lock(${gateKey});
					RETURN NEW;
				END
				$$;
				CREATE TRIGGER test_pause_case_writer_first_trigger
					BEFORE INSERT ON cases
					FOR EACH ROW EXECUTE FUNCTION test_pause_case_writer_first();
			`);
			write = outcome(insertHousehold(store, appId, "Writer first"));
			await waitForBlockedLocks(gate, 1);
			move = outcome(commitMove(appId));
			// The writer already reauthorized and holds `apps FOR SHARE`; the move
			// must wait for that source-bound transaction to commit.
			await waitForBlockedLocks(gate, 2);
			await gate.query("SELECT pg_advisory_unlock($1)", [gateKey]);

			await expect(write).resolves.toMatchObject({
				value: { caseId: expect.any(String) },
			});
			await expect(move).resolves.toEqual({ value: { kind: "moved" } });
		} finally {
			// Closing the session releases its advisory lock even after setup fails.
			await gate.end();
			await Promise.allSettled([write, move]);
			await writerDb.destroy();
		}

		expect((await h.readAppRow(appId))?.project_id).toBe(DESTINATION);
		const cases = await h
			.pool()
			.query<{ project_id: string }>(
				"SELECT project_id FROM cases WHERE app_id = $1",
				[appId],
			);
		expect(cases.rows).toEqual([{ project_id: DESTINATION }]);
	}, 15_000);

	it("move-first makes a waiting source-bound case writer reject without a stray row", async () => {
		const appId = await seedMoveableApp({
			id: "app-move-first-case-writer",
			caseTypes: [{ name: "household", properties: [] }],
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		await applyHouseholdSchema(makeSystemSchemaStore([]), appId);
		const writerDb = createPerTestAppDb(h.uri());
		const store = makeActorCaseStore(
			writerDb.appDb as unknown as Kysely<Database>,
		);
		const observer = new Client({ connectionString: h.uri() });
		let markMoveInside!: () => void;
		const moveInside = new Promise<void>((resolve) => {
			markMoveInside = resolve;
		});
		let allowMoveCommit!: () => void;
		const moveCommitAllowed = new Promise<void>((resolve) => {
			allowMoveCommit = resolve;
		});

		let move: Promise<unknown> | undefined;
		let write: Promise<unknown> | undefined;
		try {
			await observer.connect();
			move = outcome(
				commitMove(appId, {
					insideTransaction: async () => {
						markMoveInside();
						await moveCommitAllowed;
					},
				}),
			);
			await Promise.race([
				moveInside,
				move.then((result) => {
					throw new Error("Move ended before its transaction hook", {
						cause: result,
					});
				}),
			]);
			write = outcome(insertHousehold(store, appId, "Too late"));
			await waitForBlockedLocks(observer, 1);
			allowMoveCommit();

			await expect(move).resolves.toEqual({ value: { kind: "moved" } });
			await expect(write).resolves.toMatchObject({
				error: { name: "AppAccessError", reason: "not_found" },
			});
		} finally {
			allowMoveCommit();
			await Promise.allSettled([move, ...(write !== undefined ? [write] : [])]);
			await observer.end();
			await writerDb.destroy();
		}

		expect((await h.readAppRow(appId))?.project_id).toBe(DESTINATION);
		const cases = await h
			.pool()
			.query<{ count: string }>(
				"SELECT count(*)::text AS count FROM cases WHERE app_id = $1",
				[appId],
			);
		expect(cases.rows[0]?.count).toBe("0");
	}, 15_000);

	it("carries deployments to the destination rather than stranding them", async () => {
		const appId = await seedMoveableApp({
			id: "app-deployment-move",
			appName: "Deployment move",
			caseTypes: [{ name: "household", properties: [] }],
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");

		const deployment = await foldDeploymentAttempt(
			{
				appId,
				projectId: SOURCE,
				role: "owner",
				actorUserId: ACTOR,
			},
			{ server: "production", domain: "acme" },
			"preflight",
			{ status: "succeeded", at: "2026-08-06T00:00:00.000Z" },
			{ ensure: true, expectedEndings: 0 },
		);

		await prepareMove(appId);
		await commitMove(appId);

		/* Deployments carry NO composite tenant foreign key, so nothing in
		 * the database catches a move that forgets them: the rows would
		 * silently stay in the source Project. This asserts the row actually
		 * moved rather than merely that the move succeeded. */
		const moved = await h
			.db()
			.selectFrom("app_deployments")
			.select(["project_id", "domain"])
			.where("id", "=", deployment.deployment.id)
			.executeTakeFirst();
		expect(moved).toEqual({ project_id: DESTINATION, domain: "acme" });
	});

	it("re-keys the media paths CommCare HQ keeps to the destination's assets", async () => {
		const appId = await seedMoveableApp({
			id: "app-media-path-move",
			appName: "Media path move",
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		const deployment = await foldDeploymentAttempt(
			{ appId, projectId: SOURCE, role: "owner", actorUserId: ACTOR },
			{ server: "production", domain: "acme" },
			"preflight",
			{ status: "succeeded", at: "2026-08-06T00:00:00.000Z" },
			{ ensure: true, expectedEndings: 0 },
		);
		const sourceLogoB = testMediaAssetId("path-source-logo-b");
		const sourceLogoA = testMediaAssetId("path-source-logo-a");
		const sourceIcon = testMediaAssetId("path-source-icon");
		const sourceDropped = testMediaAssetId("path-source-dropped");
		const destinationLogo = testMediaAssetId("path-destination-logo");
		const destinationIcon = testMediaAssetId("path-destination-icon");
		for (const [id, projectId] of [
			[sourceLogoB, SOURCE],
			[sourceLogoA, SOURCE],
			[sourceIcon, SOURCE],
			[sourceDropped, SOURCE],
			[destinationLogo, DESTINATION],
			[destinationIcon, DESTINATION],
		] as const) {
			await seedReadyAsset({ id, projectId, kind: "image" });
		}
		await h
			.db()
			.insertInto("app_deployment_media_paths")
			.values(
				(
					[
						[sourceLogoB, "commcare/image/logo-b.png"],
						[sourceLogoA, "commcare/image/logo-a.png"],
						[sourceIcon, "media/icon.png"],
						[sourceDropped, "commcare/image/old.png"],
					] as const
				).map(([assetId, wirePath]) => ({
					deployment_id: deployment.deployment.id,
					media_asset_id: assetId,
					wire_path: wirePath,
				})),
			)
			.execute();

		await commitMove(appId, {
			assetIdMap: new Map([
				[sourceLogoB, destinationLogo],
				[sourceLogoA, destinationLogo],
				[sourceIcon, destinationIcon],
			]),
		});

		expect(
			await h
				.db()
				.selectFrom("app_deployment_media_paths")
				.select(["media_asset_id", "wire_path"])
				.where("deployment_id", "=", deployment.deployment.id)
				.orderBy("wire_path")
				.execute(),
		).toEqual([
			{
				media_asset_id: destinationLogo,
				wire_path: "commcare/image/logo-a.png",
			},
			{ media_asset_id: destinationIcon, wire_path: "media/icon.png" },
		]);
	});

	it("copies the moving app's place baselines to the destination by the baseline upsert's rule", async () => {
		const appId = await seedMoveableApp({
			id: "app-baseline-move",
			appName: "Baseline move",
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		const target = { server: "production" as const, domain: "acme" };
		const deployment = await foldDeploymentAttempt(
			{ appId, projectId: SOURCE, role: "owner", actorUserId: ACTOR },
			target,
			"preflight",
			{ status: "succeeded", at: "2026-08-06T00:00:00.000Z" },
			{ ensure: true, expectedEndings: 0 },
		);
		const mapping = (remoteId: string, superseded: boolean) => ({
			deployment_id: deployment.deployment.id,
			kind: "location",
			nova_resource_id: testUuid(`place-${remoteId}`),
			remote_id: remoteId,
			ownership: "nova-created",
			pushed_identity: remoteId,
			pushed_at: new Date("2026-08-06T00:00:00.000Z"),
			pushed_revision: 1,
			superseded_at: superseded ? new Date("2026-08-07T00:00:00.000Z") : null,
		});
		await h
			.db()
			.insertInto("app_deployment_resources")
			.values([
				mapping("place-new", false),
				mapping("place-dest-newer", false),
				mapping("place-dest-older", false),
				mapping("place-left", true),
			])
			.execute();
		const digest = (letter: string) => letter.repeat(64);
		const baseline = (
			projectId: string,
			remoteId: string,
			observedAt: string,
			contentDigest: string,
			discard: { digest: string; by: string; at: string } | null,
		) => ({
			project_id: projectId,
			server: target.server,
			domain: target.domain,
			kind: "location",
			remote_id: remoteId,
			origin: "push",
			canonical: JSON.stringify({ remoteId }),
			digest: contentDigest,
			observed_at: observedAt,
			observed_by: ACTOR,
			observed_from_app_id: appId,
			discarded_digest: discard?.digest ?? null,
			discarded_by: discard?.by ?? null,
			discarded_at: discard?.at ?? null,
		});
		const sourceDiscard = {
			digest: digest("d"),
			by: ACTOR,
			at: "2026-08-08T00:00:00.000Z",
		};
		const destinationDiscard = {
			digest: digest("e"),
			by: "destination-member",
			at: "2026-08-01T00:00:00.000Z",
		};
		await h
			.db()
			.insertInto("project_space_resource_baselines")
			.values([
				baseline(
					SOURCE,
					"place-new",
					"2026-08-10T00:00:00.000Z",
					digest("a"),
					sourceDiscard,
				),
				baseline(
					SOURCE,
					"place-dest-newer",
					"2026-08-10T00:00:00.000Z",
					digest("a"),
					null,
				),
				baseline(
					SOURCE,
					"place-dest-older",
					"2026-08-10T00:00:00.000Z",
					digest("a"),
					null,
				),
				baseline(
					SOURCE,
					"place-left",
					"2026-08-10T00:00:00.000Z",
					digest("a"),
					null,
				),
				baseline(
					SOURCE,
					"place-unmapped",
					"2026-08-10T00:00:00.000Z",
					digest("a"),
					null,
				),
				baseline(
					DESTINATION,
					"place-dest-newer",
					"2026-08-12T00:00:00.000Z",
					digest("b"),
					null,
				),
				baseline(
					DESTINATION,
					"place-dest-older",
					"2026-08-09T00:00:00.000Z",
					digest("c"),
					destinationDiscard,
				),
			])
			.execute();
		const rowsOf = async (projectId: string) =>
			(
				await h
					.db()
					.selectFrom("project_space_resource_baselines")
					.select([
						"remote_id",
						"digest",
						"observed_at",
						"discarded_digest",
						"discarded_by",
					])
					.where("project_id", "=", projectId)
					.orderBy("remote_id")
					.execute()
			).map((row) => ({
				...row,
				observed_at: row.observed_at.toISOString(),
			}));
		const sourceBefore = await rowsOf(SOURCE);

		await prepareMove(appId);
		await commitMove(appId);

		expect(await rowsOf(SOURCE)).toEqual(sourceBefore);
		expect(await rowsOf(DESTINATION)).toEqual([
			{
				remote_id: "place-dest-newer",
				digest: digest("b"),
				observed_at: "2026-08-12T00:00:00.000Z",
				discarded_digest: null,
				discarded_by: null,
			},
			{
				remote_id: "place-dest-older",
				digest: digest("a"),
				observed_at: "2026-08-10T00:00:00.000Z",
				discarded_digest: destinationDiscard.digest,
				discarded_by: destinationDiscard.by,
			},
			{
				remote_id: "place-new",
				digest: digest("a"),
				observed_at: "2026-08-10T00:00:00.000Z",
				discarded_digest: sourceDiscard.digest,
				discarded_by: sourceDiscard.by,
			},
		]);
	});

	it("moves the complete tenant closure atomically and preserves transcript metadata", async () => {
		const appId = await seedMoveableApp({
			id: "app-atomic-move",
			appName: "Atomic move",
			caseTypes: [{ name: "household", properties: [] }],
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		// A source owner is allowed to move even when another source owner is not
		// retained at the destination.
		await h.seedProjectMember(SOURCE_OWNER, SOURCE, "owner");

		const sourceLogo = testMediaAssetId("source-logo");
		const destinationLogo = testMediaAssetId("destination-logo");
		const sourceImage = testMediaAssetId("source-chat-image");
		const destinationImage = testMediaAssetId("destination-chat-image");
		const sourceDocument = testMediaAssetId("source-chat-document");
		const destinationDocument = testMediaAssetId("destination-chat-document");
		for (const [id, projectId, kind] of [
			[sourceLogo, SOURCE, "image"],
			[destinationLogo, DESTINATION, "image"],
			[sourceImage, SOURCE, "image"],
			[destinationImage, DESTINATION, "image"],
			[sourceDocument, SOURCE, "document"],
			[destinationDocument, DESTINATION, "document"],
		] as const) {
			await seedReadyAsset({ id, projectId, kind });
		}
		await h
			.db()
			.updateTable("apps")
			.set({ logo: sourceLogo })
			.where("id", "=", appId)
			.execute();

		const sourceHistorical = testMediaAssetId("source-historical-document");
		const destinationHistorical = testMediaAssetId(
			"destination-historical-document",
		);
		await seedReadyAsset({
			id: sourceHistorical,
			projectId: SOURCE,
			kind: "document",
		});
		await seedReadyAsset({
			id: destinationHistorical,
			projectId: DESTINATION,
			kind: "document",
		});
		const originalMessages = [
			attachedMessage("message-1", [
				{
					assetId: sourceImage,
					kind: "image",
					filename: "field-photo.png",
					mimeType: "image/png",
					title: "Field photo",
				},
				{
					assetId: sourceDocument,
					kind: "pdf",
					filename: "requirements.pdf",
					mimeType: "application/pdf",
					summary: "Requirements summary",
				},
				{
					assetId: sourceHistorical,
					kind: "pdf",
					filename: "deleted.pdf",
					mimeType: "application/pdf",
				},
			]),
		];
		await seedThread(appId, "thread-atomic", originalMessages);
		/* A completed design-aware conversation stays session-targeted — the
		 * move must carry ITS transcript and
		 * conversation references exactly like the app-targeted thread's. */
		const sessionId = await h.seedDesignSession({
			mode: "edit",
			project_id: SOURCE,
			owner_user_id: ACTOR,
			state: "completed",
			app_id: appId,
		});
		const sessionMessages = [
			attachedMessage("session-message-1", [
				{
					assetId: sourceImage,
					kind: "image",
					filename: "design-sketch.png",
					mimeType: "image/png",
				},
			]),
		];
		await insertThreadFixture(h.db(), {
			thread_id: "thread-session-atomic",
			app_id: null,
			design_session_id: sessionId,
			created_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			thread_type: "build",
			summary: "Design conversation",
			run_id: "session-run",
			active_stream_id: null,
			active_holder_nonce: null,
			messages: JSON.stringify(sessionMessages),
		});
		await h
			.db()
			.insertInto("thread_media_refs")
			.values({
				thread_id: "thread-session-atomic",
				asset_id: sourceImage,
				project_id: SOURCE,
			})
			.execute();
		await retainFixtureSources("thread-session-atomic", sessionMessages);
		await seedCase(appId, SOURCE);
		await seedCase(appId, SOURCE);
		await h
			.db()
			.insertInto("presence")
			.values({
				app_id: appId,
				user_id: ACTOR,
				session_id: "session-move",
				name: "Mover",
				image: null,
				email: "mover@dimagi.com",
				color: "blue",
				location: JSON.stringify({ surface: "app" }),
				expire_at: new Date(Date.now() + 60_000),
			})
			.execute();

		const listener = new Client({ connectionString: h.uri() });
		const channels: string[] = [];
		const onNotification = (message: { channel: string }) => {
			channels.push(message.channel);
		};
		try {
			await listener.connect();
			listener.on("notification", onNotification);
			await listener.query("LISTEN nova_app_stream");
			await listener.query("LISTEN nova_presence");
			const result = await commitMove(appId, {
				assetIdMap: new Map([[sourceLogo, destinationLogo]]),
				insideTransaction: async () => {
					const outside = await listener.query<{
						project_id: string;
					}>("SELECT project_id FROM apps WHERE id = $1", [appId]);
					expect(outside.rows[0]?.project_id).toBe(SOURCE);
					expect(channels).toEqual([]);
				},
			});
			expect(result).toEqual({ kind: "moved" });
			await vi.waitFor(() => {
				expect(new Set(channels)).toEqual(
					new Set(["nova_app_stream", "nova_presence"]),
				);
			});
		} finally {
			listener.off("notification", onNotification);
			await listener.end();
		}

		const app = await h.readAppRow(appId);
		expect(app).toMatchObject({
			project_id: DESTINATION,
			logo: destinationLogo,
		});
		expect(Number(app?.mutation_seq)).toBe(1);
		const cases = await h
			.pool()
			.query<{ project_id: string }>(
				"SELECT project_id FROM cases WHERE app_id = $1 ORDER BY case_id",
				[appId],
			);
		expect(cases.rows.map((row) => row.project_id)).toEqual([
			DESTINATION,
			DESTINATION,
		]);
		const presenceCount = await h
			.db()
			.selectFrom("presence")
			.select(({ fn }) => fn.countAll().as("count"))
			.where("app_id", "=", appId)
			.executeTakeFirstOrThrow();
		expect(Number(presenceCount.count)).toBe(0);

		const storedThread = await h
			.db()
			.selectFrom("threads")
			.select(threadMessagesSql().as("messages"))
			.where("thread_id", "=", "thread-atomic")
			.executeTakeFirstOrThrow();
		const expectedMessages = structuredClone(originalMessages) as Array<{
			metadata: { attachments: Array<{ assetId: string }> };
		}>;
		expect(storedThread.messages).toEqual(expectedMessages);

		/* The split projection after the move: the Blueprint edge set carries
		 * only the authored logo; the thread's three attachments land in
		 * `thread_media_refs`, remapped to destination ids and re-tenanted to
		 * the destination Project. */
		const destinationEdges = await h
			.db()
			.selectFrom("media_asset_refs")
			.select(["asset_id", "project_id"])
			.where("app_id", "=", appId)
			.execute();
		expect(destinationEdges).toEqual([
			{ asset_id: destinationLogo, project_id: DESTINATION },
		]);
		const destinationThreadRefs = await h
			.db()
			.selectFrom("thread_media_refs")
			.select(["asset_id", "project_id"])
			.where("thread_id", "=", "thread-atomic")
			.orderBy("asset_id")
			.execute();
		expect(destinationThreadRefs).toEqual(
			[sourceImage, sourceDocument, sourceHistorical]
				.sort()
				.map((assetId) => ({ asset_id: assetId, project_id: DESTINATION })),
		);
		/* The SESSION-targeted thread moved exactly like the app-targeted one:
		 * transcript remapped to destination ids, conversation references
		 * re-tenanted, and the bound session itself re-homed. */
		const sessionThread = await h
			.db()
			.selectFrom("threads")
			.select(threadMessagesSql().as("messages"))
			.where("thread_id", "=", "thread-session-atomic")
			.executeTakeFirstOrThrow();
		const expectedSessionMessages = structuredClone(sessionMessages) as Array<{
			metadata: { attachments: Array<{ assetId: string }> };
		}>;
		expect(sessionThread.messages).toEqual(expectedSessionMessages);
		expect(
			await h
				.db()
				.selectFrom("thread_media_refs")
				.select(["asset_id", "project_id"])
				.where("thread_id", "=", "thread-session-atomic")
				.execute(),
		).toEqual([{ asset_id: sourceImage, project_id: DESTINATION }]);
		expect(await h.readDesignSessionRow(sessionId)).toMatchObject({
			project_id: DESTINATION,
		});
		const moveChange = await h
			.db()
			.selectFrom("app_changes")
			.select(["seq", "actor_id", "kind", "from_project_id", "to_project_id"])
			.where("app_id", "=", appId)
			.executeTakeFirstOrThrow();
		expect(moveChange).toMatchObject({
			actor_id: ACTOR,
			kind: "project-move",
			from_project_id: SOURCE,
			to_project_id: DESTINATION,
		});
		expect(Number(moveChange.seq)).toBe(1);

		// Move-first order: a stale source-Project history writer cannot restore
		// source ids after the atomic thread rewrite.
		await expect(
			mergeThreadTurnMessages({
				target: { kind: "app", appId },
				threadId: "thread-atomic",
				messages: originalMessages,
				expectedProjectId: SOURCE,
			}),
		).resolves.toBe(false);
		expect(
			(
				await h
					.db()
					.selectFrom("threads")
					.select(threadMessagesSql().as("messages"))
					.where("thread_id", "=", "thread-atomic")
					.executeTakeFirstOrThrow()
			).messages,
		).toEqual(expectedMessages);
	});

	it("requires owner retention for a non-owner admin and fails closed on an ownerless source", async () => {
		const appId = await seedMoveableApp({
			id: "app-admin-governance",
			owner: SOURCE_OWNER,
		});
		await h.seedProjectMember(ACTOR, SOURCE, "admin");
		await h.seedProjectMember(ACTOR, DESTINATION, "admin");

		await expect(prepareMove(appId)).rejects.toBeInstanceOf(CommitReauthError);
		await h.seedProjectMember(SOURCE_OWNER, DESTINATION, "viewer");
		await expect(prepareMove(appId)).resolves.toMatchObject({ kind: "ready" });

		await h.seedProjectMember(SOURCE_OWNER, SOURCE, "admin");
		await expect(prepareMove(appId)).rejects.toBeInstanceOf(CommitReauthError);
	});

	it("classifies live, stale-paused, and corrupt holders solely through runLeaseState", async () => {
		const live = await seedMoveableApp({
			id: "app-live-run",
			state: {
				status: "generating",
				run_id: "run-live",
				run_holder_nonce: "00000000-0000-4000-8000-000000000002",
				updated_at: new Date(),
			},
		});
		const stalePaused = await seedMoveableApp({
			id: "app-stale-paused-run",
			state: {
				status: "generating",
				awaiting_input: true,
				run_id: "run-stale-paused",
				run_holder_nonce: "00000000-0000-4000-8000-000000000001",
				updated_at: new Date(Date.now() - 20 * 60_000),
			},
		});
		const corrupt = await seedMoveableApp({
			id: "app-corrupt-run",
			state: {
				status: "generating",
				run_id: null,
				updated_at: new Date(Date.now() - 20 * 60_000),
			},
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");

		await expect(prepareMove(live)).resolves.toEqual({ kind: "busy" });
		await expect(prepareMove(stalePaused)).resolves.toEqual({
			kind: "reapable",
			identity: {
				mode: "build",
				runId: "run-stale-paused",
				nonce: "00000000-0000-4000-8000-000000000001",
			},
		});
		await expect(prepareMove(corrupt)).resolves.toEqual({
			kind: "corrupt_holder",
		});
	});

	it("rejects deleted apps", async () => {
		const deleted = await seedMoveableApp({
			id: "app-deleted-move",
			state: { deleted_at: new Date() },
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");

		await expect(prepareMove(deleted)).rejects.toBeInstanceOf(
			BlueprintCommitRejectedError,
		);
	});

	it("blocks a Project move while any capture row or durable submission intent belongs to the app", async () => {
		const appId = await seedMoveableApp({
			id: "app-capture-move-block",
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		await expect(prepareMove(appId)).resolves.toEqual({
			kind: "ready",
			assetIds: [],
		});
		const attachmentId = crypto.randomUUID();
		await h
			.db()
			.insertInto("form_attachments")
			.values({
				attachment_id: attachmentId,
				attachment_name: `${attachmentId}.png`,
				app_id: appId,
				project_id: SOURCE,
				created_by: ACTOR,
				entry_key: crypto.randomUUID(),
				field_uuid: testUuid(crypto.randomUUID()),
				instance_path: "/data/photo",
				original_filename: "photo.png",
				extension: ".png",
				content_type: "image/png",
				size_bytes: 3,
				gcs_object_key: `captures-staged/${SOURCE}/${attachmentId}.png`,
				object_generation: null,
				object_checksum: null,
				prepared_generation: null,
				status: "pending",
				last_preparation_error: null,
				expires_at: new Date(Date.now() + 60_000),
			})
			.execute();

		await expect(prepareMove(appId)).rejects.toThrow(
			/captured form submissions/,
		);

		await h
			.db()
			.deleteFrom("form_attachments")
			.where("attachment_id", "=", attachmentId)
			.execute();
		await h
			.db()
			.insertInto("form_submission_intents")
			.values({
				app_id: appId,
				project_id: SOURCE,
				created_by: ACTOR,
				entry_key: crypto.randomUUID(),
				form_uuid: testUuid(crypto.randomUUID()),
				app_mutation_seq: 0,
				request_digest: "request-digest",
				result: null,
			})
			.execute();

		await expect(commitMove(appId)).rejects.toThrow(
			/captured form submissions/,
		);
		expect((await h.readAppRow(appId))?.project_id).toBe(SOURCE);
	});

	it("uses the shared production Project-move capability", async () => {
		const appId = await seedMoveableApp({
			id: "app-production-move",
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");

		const { prepareAppProjectMove } = await import("../apps");
		await expect(
			prepareAppProjectMove({
				appId,
				expectedFromProjectId: SOURCE,
				toProjectId: DESTINATION,
				actorUserId: ACTOR,
			}),
		).resolves.toEqual({
			kind: "ready",
			assetIds: [],
		});
	});

	it("keeps a reaped reviewed initial build frozen against Project moves", async () => {
		const appId = await seedMoveableApp({
			id: crypto.randomUUID(),
			state: { status: "error" },
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		await h.seedDesignSession({
			owner_user_id: ACTOR,
			project_id: SOURCE,
			proposed_app_id: appId,
			app_id: appId,
			state: "materialized",
		});

		await expect(prepareMove(appId)).rejects.toThrow(
			/reviewed initial build has not finished/,
		);
		await expect(commitMove(appId)).rejects.toThrow(
			/reviewed initial build has not finished/,
		);
		expect((await h.readAppRow(appId))?.project_id).toBe(SOURCE);
	});

	it("same-Project repair is an idempotent case-only check on both sides of a true move", async () => {
		const appId = await seedMoveableApp({
			id: "app-repair-race",
			caseTypes: [{ name: "household", properties: [] }],
		});
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		await seedCase(appId, SOURCE);

		await expect(repairAppCaseTenancy(appId, ACTOR)).resolves.toEqual({
			projectId: SOURCE,
			moved: 0,
		});
		await expect(commitMove(appId)).resolves.toEqual({ kind: "moved" });
		await expect(repairAppCaseTenancy(appId, ACTOR)).resolves.toEqual({
			projectId: DESTINATION,
			moved: 0,
		});
		const projects = await h
			.pool()
			.query<{ project_id: string }>(
				"SELECT project_id FROM cases WHERE app_id = $1",
				[appId],
			);
		expect(new Set(projects.rows.map((row) => row.project_id))).toEqual(
			new Set([DESTINATION]),
		);
		const changes = await h
			.db()
			.selectFrom("app_changes")
			.select(["kind", "mutations", "from_project_id", "to_project_id"])
			.where("app_id", "=", appId)
			.execute();
		expect(changes).toEqual([
			{
				kind: "project-move",
				mutations: [],
				from_project_id: SOURCE,
				to_project_id: DESTINATION,
			},
		]);
	});

	it("retires only the moved app's Preview activity and restores", async () => {
		const moved = await seedMoveableApp({ id: "app-move-activity" });
		const retained = await seedMoveableApp({ id: "app-held-activity" });
		await h.seedProjectMember(ACTOR, DESTINATION, "owner");
		await h.withTransaction(async (tx) => {
			for (const appId of [moved, retained]) {
				const scope = {
					appId,
					projectId: SOURCE,
					actorId: ACTOR,
					workerId: ACTOR,
				};
				await initializeWebActivityRestore(tx, scope, new Date());
				await sql`INSERT INTO public.preview_restore_order
					(app_id, project_id, device_key, case_ids, expires_at)
					VALUES (${appId}, ${SOURCE}, ${canonicalJsonDigest(appId)},
						ARRAY['fixture-case'], clock_timestamp() + interval '7 days')`.execute(
					tx,
				);
				await recordWebFormActivity(
					tx,
					scope,
					appId,
					{
						digest: canonicalJsonDigest(appId),
						workerName: "Worker",
						title: "Visit",
						windowSeconds: 300,
						caseIds: [],
					},
					"opened",
				);
			}
		});
		const scopedRows = async () => {
			const { rows } = await h
				.pool()
				.query<{ app_id: string; project_id: string }>(`
				SELECT app_id, project_id FROM preview_form_activity
				UNION ALL SELECT app_id, project_id FROM preview_web_restores
				UNION ALL SELECT app_id, project_id FROM preview_restore_order
				ORDER BY app_id, project_id
			`);
			return rows.map((row) => [row.app_id, row.project_id]);
		};
		await h
			.db()
			.updateTable("apps")
			.set({ project_id: SOURCE })
			.where("id", "=", moved)
			.execute();
		expect(await scopedRows()).toEqual([
			[retained, SOURCE],
			[retained, SOURCE],
			[retained, SOURCE],
			[moved, SOURCE],
			[moved, SOURCE],
			[moved, SOURCE],
		]);
		await expect(commitMove(moved)).resolves.toEqual({ kind: "moved" });
		expect(await scopedRows()).toEqual([
			[retained, SOURCE],
			[retained, SOURCE],
			[retained, SOURCE],
		]);
	});
});

it("moves retained sources with their conversation after the Library origin is removed", async () => {
	const appId = await seedMoveableApp({ id: "move-selected-sources" });
	await h.seedProjectMember(ACTOR, DESTINATION, "owner");
	const sourceId = testMediaAssetId("81000000-0000-4000-8000-000000000001");
	await seedReadyAsset({ id: sourceId, projectId: SOURCE, kind: "document" });
	await seedThread(appId, "selected-move", []);
	const retained = retainedDocument(sourceId);
	const source = {
		assetId: sourceId,
		kind: "pdf",
		filename: "requirements.pdf",
		mimeType: "application/pdf",
		contentHash: retained.contentHash,
		extractVersion: 1,
		extractDigest: canonicalJsonDigest("Collect the visit date."),
		revision: retainedSourceRevision(retained),
	};
	await h
		.db()
		.updateTable("threads")
		.set({ selected_sources: JSON.stringify([source]) })
		.where("thread_id", "=", "selected-move")
		.execute();
	await h
		.db()
		.transaction()
		.execute((tx) =>
			retainThreadSource(tx, {
				threadId: "selected-move",
				messageId: "",
				assetId: sourceId,
				source: retained,
				provenance: "admitted",
			}),
		);
	await h.db().deleteFrom("media_assets").where("id", "=", sourceId).execute();
	expect(await prepareMove(appId)).toEqual({ kind: "ready", assetIds: [] });
	expect(await commitMove(appId, { assetIdMap: new Map() })).toEqual({
		kind: "moved",
	});
	const thread = await h
		.db()
		.selectFrom("threads")
		.select([threadMessagesSql().as("messages"), "selected_sources"])
		.where("thread_id", "=", "selected-move")
		.executeTakeFirstOrThrow();
	expect(thread).toEqual({ messages: [], selected_sources: [source] });
	const target = { kind: "app", appId } as const;
	expect(
		await loadThreadRetainedSources(target, "selected-move", SOURCE),
	).toEqual(new Map());
	expect(
		[
			...(
				await loadThreadRetainedSources(target, "selected-move", DESTINATION)
			).values(),
		][0]?.source,
	).toEqual(retained);
	expect(
		await h
			.db()
			.selectFrom("thread_media_refs")
			.select(["asset_id", "project_id"])
			.where("thread_id", "=", "selected-move")
			.execute(),
	).toEqual([{ asset_id: sourceId, project_id: DESTINATION }]);
});
