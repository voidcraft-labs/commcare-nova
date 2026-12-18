/**
 * Real-Postgres proof of the media attach/delete winner protocol.
 *
 * App writers lock newly introduced asset rows `FOR SHARE` and insert the
 * reverse edge in their app transaction. Deletion locks the asset `FOR UPDATE`
 * and re-walks persisted carriers without taking app locks. These tests hold
 * each winner immediately before commit so the loser must wake and re-evaluate
 * current state rather than accepting a stale preflight. The carrier-relocation
 * regression also pins roots + normalized entities to one statement snapshot.
 */

import { Client } from "pg";
import { assert, describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import type { Mutation } from "@/lib/doc/types";
import {
	registerFileInverses,
	removeUnusedRegisterFiles,
} from "@/lib/doc/unusedRegisterFiles";
import { asMediaAssetId, type MediaAssetId } from "@/lib/domain/multimedia";
import type { Unadmitted } from "./admittedWriterTestHelpers";
import { setupAppStateTestDb } from "./appStateTestDb";
import { createPerTestAppDb } from "./perTestAppDb";

const { commitGuardedBatch: commitGuardedBatchOpaque, loadApp } = await import(
	"../apps"
);
const commitGuardedBatch = (
	args: Unadmitted<Parameters<typeof commitGuardedBatchOpaque>[0]>,
) =>
	commitGuardedBatchOpaque({
		...args,
		mutations: admitMutationBatch(args.mutations),
	});
const { BlueprintCommitRejectedError } = await import("../commitGuard");
const {
	deletePendingAssetForActor,
	publishClaimedAssetExtract,
	publishPendingAssetForActor,
} = await import("../mediaAssets");
const { deleteMediaAssetForActor, deleteMediaAssetMetadataInTransaction } =
	await import("../mediaDeletion");

const PROJECT = "media-project";
const ACTOR = "media-owner";
const h = setupAppStateTestDb("media_delete_");

async function seedReadyAsset(
	id: MediaAssetId = asMediaAssetId(crypto.randomUUID()),
): Promise<MediaAssetId> {
	await h
		.db()
		.insertInto("media_assets")
		.values({
			id,
			project_id: PROJECT,
			owner: ACTOR,
			content_hash: id.replaceAll("-", "").padEnd(64, "a").slice(0, 64),
			mime_type: "image/png",
			extension: ".png",
			size_bytes: 100,
			dimensions: JSON.stringify({ width: 16, height: 16 }),
			duration_ms: null,
			kind: "image",
			gcs_object_key: `projects/${PROJECT}/${id}.png`,
			original_filename: "logo.png",
			display_name: "Logo",
			status: "ready",
			media_format: "png",
			extract: null,
		})
		.execute();
	return id;
}

async function seedExactLogoReference(
	appId: string,
	assetId: MediaAssetId,
): Promise<void> {
	await h
		.db()
		.transaction()
		.execute(async (tx) => {
			await tx
				.updateTable("apps")
				.set({ logo: assetId })
				.where("id", "=", appId)
				.execute();
			await tx
				.insertInto("media_asset_refs")
				.values({ project_id: PROJECT, app_id: appId, asset_id: assetId })
				.execute();
		});
}

async function seedPendingAsset(
	id: MediaAssetId = asMediaAssetId(crypto.randomUUID()),
): Promise<MediaAssetId> {
	await h
		.db()
		.insertInto("media_assets")
		.values({
			id,
			project_id: PROJECT,
			owner: ACTOR,
			content_hash: id.replaceAll("-", "").padEnd(64, "b").slice(0, 64),
			mime_type: "image/png",
			extension: ".png",
			size_bytes: 100,
			dimensions: null,
			duration_ms: null,
			kind: "image",
			gcs_object_key: `pending/${PROJECT}/${id}.png`,
			original_filename: "logo.png",
			display_name: "Logo",
			status: "pending",
			extract: null,
		})
		.execute();
	return id;
}

async function seedExtractingDocumentAsset(
	id: MediaAssetId = asMediaAssetId(crypto.randomUUID()),
): Promise<{
	id: MediaAssetId;
	claim: { version: number; model: string; extractedAt: number };
}> {
	const claim = {
		version: 3,
		model: "extract-model",
		extractedAt: 1_700_000_000_000,
	};
	await h
		.db()
		.insertInto("media_assets")
		.values({
			id,
			project_id: PROJECT,
			owner: ACTOR,
			content_hash: id.replaceAll("-", "").padEnd(64, "c").slice(0, 64),
			mime_type: "application/pdf",
			extension: ".pdf",
			size_bytes: 100,
			dimensions: null,
			duration_ms: null,
			kind: "pdf",
			gcs_object_key: `projects/${PROJECT}/${id}.pdf`,
			original_filename: "requirements.pdf",
			display_name: "Requirements",
			status: "ready",
			extract: JSON.stringify({
				status: "extracting",
				...claim,
				truncated: false,
				charCount: 0,
			}),
		})
		.execute();
	return { id, claim };
}

async function seedApp(): Promise<{ appId: string }> {
	const appId = await h.seedApp({
		app_name: "Media race",
		owner: ACTOR,
		project_id: PROJECT,
	});
	return { appId };
}

function attachLogo(assetId: MediaAssetId): Mutation[] {
	return [{ kind: "setAppLogo", logo: assetId }];
}

function autosave(appId: string, mutations: readonly Mutation[]) {
	return commitGuardedBatch({
		appId,
		expectedProjectId: PROJECT,
		batchId: crypto.randomUUID(),
		mutations,
		actorUserId: ACTOR,
		kind: "autosave",
	});
}

// Own each started task immediately, including failures before the next fence.
function trackWork<T>(
	task: Promise<T>,
	pending: Promise<unknown>[],
): Promise<T> {
	pending.push(Promise.allSettled([task]));
	return task;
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

describe("transactional media deletion", () => {
	it("a stale rejection waiting behind publication observes ready as terminal", async () => {
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		const assetId = await seedPendingAsset();
		const finalKey = `projects/${PROJECT}/${assetId}.png`;
		const gateKey = 8_273_639;
		const gate = new Client({ connectionString: h.uri() });
		const publisherDb = createPerTestAppDb(h.uri());
		const pending: Promise<unknown>[] = [];
		let publication: Promise<unknown> | undefined;
		let rejection: Promise<unknown> | undefined;
		try {
			await gate.connect();
			await gate.query("SELECT pg_advisory_lock($1)", [gateKey]);
			await gate.query(`
				CREATE FUNCTION test_pause_pending_publication() RETURNS trigger
				LANGUAGE plpgsql AS $$
				BEGIN
					PERFORM pg_advisory_xact_lock(${gateKey});
					RETURN NEW;
				END
				$$;
				CREATE TRIGGER test_pause_pending_publication_trigger
					AFTER UPDATE OF status ON media_assets
					FOR EACH ROW
					WHEN (OLD.status = 'pending' AND NEW.status = 'ready')
					EXECUTE FUNCTION test_pause_pending_publication();
			`);
			publication = trackWork(
				publishPendingAssetForActor(
					{
						assetId: asMediaAssetId(assetId),
						actorUserId: ACTOR,
						expectedProjectId: PROJECT,
						gcsObjectKey: finalKey,
						mimeType: "image/png",
						extension: ".png",
						dimensions: { width: 16, height: 16 },
						mediaFormat: "png",
					},
					publisherDb.appDb,
				),
				pending,
			);
			await waitForBlockedLocks(gate, 1);
			rejection = trackWork(
				deletePendingAssetForActor({
					assetId: asMediaAssetId(assetId),
					actorUserId: ACTOR,
					expectedProjectId: PROJECT,
				}),
				pending,
			);
			await waitForBlockedLocks(gate, 2);
			await gate.query("SELECT pg_advisory_unlock($1)", [gateKey]);

			await expect(publication).resolves.toMatchObject({ kind: "published" });
			await expect(rejection).resolves.toMatchObject({ kind: "already_ready" });
		} finally {
			await gate.end();
			await Promise.all(pending);
			await publisherDb.destroy();
		}

		expect(
			await h
				.db()
				.selectFrom("media_assets")
				.select(["status", "gcs_object_key"])
				.where("id", "=", assetId)
				.executeTakeFirst(),
		).toEqual({ status: "ready", gcs_object_key: finalKey });
	}, 15_000);

	it("queries exact edges and re-walks persisted carriers for descriptions", async () => {
		const { appId } = await seedApp();
		const assetId = await seedReadyAsset();
		await seedExactLogoReference(appId, assetId);

		const result = await deleteMediaAssetForActor({
			assetId,
			actorUserId: ACTOR,
			expectedProjectId: PROJECT,
		});

		expect(result).toMatchObject({ kind: "referenced" });
		if (result.kind !== "referenced") throw new Error("expected reference");
		expect(result.references[0]).toContain("the app logo");
		expect(
			await h
				.db()
				.selectFrom("media_assets")
				.select("id")
				.where("id", "=", assetId)
				.executeTakeFirst(),
		).toEqual({ id: assetId });
	});

	it("releases only unused Register files and refuses Undo after a file is deleted", async () => {
		const icon = await seedReadyAsset();
		const shared = await seedReadyAsset();
		const menu = testUuid("patients");
		const formUuid = testUuid("register-patient");
		const built = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					uuid: menu,
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: formUuid,
							name: "Register patient",
							type: "registration",
							fields: [
								{
									kind: "text",
									id: "name",
									caseWrite: { caseType: "patient", property: "case_name" },
								},
							],
						},
					],
				},
			],
		});
		const doc = editDoc(built, (draft) => {
			draft.modules[menu].dormantRegistrationMedia = {
				formUuid,
				postSubmit: "case-list",
				filesByCode: { en: { icon }, es: { icon: shared } },
			};
		});
		const appId = await h.seedAppWithBlueprint(doc, {
			owner: ACTOR,
			projectId: PROJECT,
		});
		const actor = { actorUserId: ACTOR, expectedProjectId: PROJECT };
		const deleteIcon = { ...actor, assetId: icon };

		// The first save indexes both saved files and the logo in one transaction.
		await autosave(appId, attachLogo(shared));
		const original = await loadApp(appId);
		assert(original);
		await expect(deleteMediaAssetForActor(deleteIcon)).resolves.toMatchObject({
			kind: "referenced",
			references: [expect.stringContaining("Register")],
		});
		const remove = removeUnusedRegisterFiles(original.blueprint, menu);
		assert(remove);
		await autosave(appId, [remove]);
		const cleared = await loadApp(appId);
		assert(cleared);
		expect(
			cleared.blueprint.modules[menu].dormantRegistrationMedia?.filesByCode,
		).toEqual({});
		expect(
			await h
				.db()
				.selectFrom("media_asset_refs")
				.select("asset_id")
				.where("app_id", "=", appId)
				.execute(),
		).toEqual([{ asset_id: shared }]);
		await expect(
			deleteMediaAssetForActor({ ...actor, assetId: shared }),
		).resolves.toMatchObject({
			kind: "referenced",
			references: [expect.stringContaining("the app logo")],
		});

		const inverses = registerFileInverses(
			cleared.blueprint,
			original.blueprint,
			[remove],
		);
		const undo = inverses.get(menu);
		assert(undo);
		await autosave(appId, [undo]);
		expect((await loadApp(appId))?.blueprint).toEqual(original.blueprint);
		await expect(deleteMediaAssetForActor(deleteIcon)).resolves.toMatchObject({
			kind: "referenced",
		});

		const { seq } = await autosave(appId, [remove]);
		await expect(deleteMediaAssetForActor(deleteIcon)).resolves.toMatchObject({
			kind: "deleted",
		});
		const refused = autosave(appId, [undo]);
		await expect(refused).rejects.toBeInstanceOf(BlueprintCommitRejectedError);
		await expect(refused).rejects.toThrow(/media file/i);
		const afterRejection = await loadApp(appId);
		expect(afterRejection?.mutation_seq).toBe(seq);
		expect(afterRejection?.blueprint).toEqual(cleared.blueprint);
	});

	it("keeps media carried by a recoverable soft-deleted app so restore stays exact", async () => {
		const { appId } = await seedApp();
		const assetId = await seedReadyAsset();
		await seedExactLogoReference(appId, assetId);
		await h
			.db()
			.updateTable("apps")
			.set({
				status: "error",
				deleted_at: new Date(),
				recoverable_until: new Date(Date.now() + 24 * 60 * 60_000),
			})
			.where("id", "=", appId)
			.execute();

		const result = await deleteMediaAssetForActor({
			assetId,
			actorUserId: ACTOR,
			expectedProjectId: PROJECT,
		});

		expect(result).toMatchObject({ kind: "referenced" });
		if (result.kind !== "referenced") throw new Error("expected reference");
		expect(result.references[0]).toContain("the app logo");
		expect(
			await h
				.db()
				.selectFrom("media_assets")
				.select("id")
				.where("id", "=", assetId)
				.executeTakeFirst(),
		).toEqual({ id: assetId });
	});

	it("keeps media carried by a persisted tombstone until its restore lifecycle is purged", async () => {
		const { appId } = await seedApp();
		const assetId = await seedReadyAsset();
		await seedExactLogoReference(appId, assetId);
		// App rows currently persist past their displayed recovery deadline, and
		// restore does not yet own an audited deadline/purge fence. Treat the row
		// as authoritative until that lifecycle removes it, or deletion could make
		// a later restore produce a broken live app.
		await h
			.db()
			.updateTable("apps")
			.set({
				status: "error",
				deleted_at: new Date(Date.now() - 48 * 60 * 60_000),
				recoverable_until: new Date(Date.now() - 24 * 60 * 60_000),
			})
			.where("id", "=", appId)
			.execute();

		const result = await deleteMediaAssetForActor({
			assetId,
			actorUserId: ACTOR,
			expectedProjectId: PROJECT,
		});

		expect(result).toMatchObject({ kind: "referenced" });
		expect(
			await h
				.db()
				.selectFrom("media_assets")
				.select("id")
				.where("id", "=", assetId)
				.executeTakeFirst(),
		).toEqual({ id: assetId });
	});

	it("publication winner commits its extract pair before metadata deletion proceeds", async () => {
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		const asset = await seedExtractingDocumentAsset();
		const publisherDb = createPerTestAppDb(h.uri());
		const deleterDb = createPerTestAppDb(h.uri());
		const observer = new Client({ connectionString: h.uri() });
		let enteredPublication!: () => void;
		const publicationEntered = new Promise<void>((resolve) => {
			enteredPublication = resolve;
		});
		let allowPublication!: () => void;
		const publicationAllowed = new Promise<void>((resolve) => {
			allowPublication = resolve;
		});
		let objectPublished = false;

		const pending: Promise<unknown>[] = [];
		let publication: Promise<unknown> | undefined;
		let deletion: Promise<unknown> | undefined;
		try {
			await observer.connect();
			publication = trackWork(
				publishClaimedAssetExtract(
					{
						assetId: asMediaAssetId(asset.id),
						claim: asset.claim,
						extract: {
							status: "ready",
							version: asset.claim.version,
							model: asset.claim.model,
							truncated: false,
							charCount: 12,
						},
						publishReadyObject: async () => {
							enteredPublication();
							await publicationAllowed;
							objectPublished = true;
						},
					},
					publisherDb.appDb,
				),
				pending,
			);
			await Promise.race([
				publicationEntered,
				publication.then(() => {
					throw new Error("Writer ended before its transaction gate");
				}),
			]);
			deletion = trackWork(
				deleterDb.appDb.transaction().execute((tx) =>
					deleteMediaAssetMetadataInTransaction(tx, {
						assetId: asset.id,
						actorUserId: ACTOR,
						expectedProjectId: PROJECT,
					}),
				),
				pending,
			);
			await waitForBlockedLocks(observer, 1);
			allowPublication();

			await expect(publication).resolves.toMatchObject({ kind: "published" });
			await expect(deletion).resolves.toMatchObject({ kind: "deleted" });
		} finally {
			allowPublication();
			await Promise.all(pending);
			await observer.end();
			await Promise.all([publisherDb.destroy(), deleterDb.destroy()]);
		}

		expect(objectPublished).toBe(true);
		expect(
			await h
				.db()
				.selectFrom("media_assets")
				.select("id")
				.where("id", "=", asset.id)
				.executeTakeFirst(),
		).toBeUndefined();
	}, 15_000);

	it("delete winner makes a waiting extraction publication a no-op before GCS is touched", async () => {
		await h.seedProjectMember(ACTOR, PROJECT, "owner");
		const asset = await seedExtractingDocumentAsset();
		const publisherDb = createPerTestAppDb(h.uri());
		const deleterDb = createPerTestAppDb(h.uri());
		const observer = new Client({ connectionString: h.uri() });
		let deletedInsideTransaction!: () => void;
		const deletionExecuted = new Promise<void>((resolve) => {
			deletedInsideTransaction = resolve;
		});
		let allowDeleteCommit!: () => void;
		const deleteCommitAllowed = new Promise<void>((resolve) => {
			allowDeleteCommit = resolve;
		});
		let publishCallbackRan = false;

		const pending: Promise<unknown>[] = [];
		let deletion: Promise<unknown> | undefined;
		let publication: Promise<unknown> | undefined;
		try {
			await observer.connect();
			deletion = trackWork(
				deleterDb.appDb.transaction().execute(async (tx) => {
					const result = await deleteMediaAssetMetadataInTransaction(tx, {
						assetId: asset.id,
						actorUserId: ACTOR,
						expectedProjectId: PROJECT,
					});
					deletedInsideTransaction();
					await deleteCommitAllowed;
					return result;
				}),
				pending,
			);
			await Promise.race([
				deletionExecuted,
				deletion.then(() => {
					throw new Error("Writer ended before its transaction gate");
				}),
			]);
			publication = trackWork(
				publishClaimedAssetExtract(
					{
						assetId: asMediaAssetId(asset.id),
						claim: asset.claim,
						extract: {
							status: "ready",
							version: asset.claim.version,
							model: asset.claim.model,
							truncated: false,
							charCount: 12,
						},
						publishReadyObject: async () => {
							publishCallbackRan = true;
						},
					},
					publisherDb.appDb,
				),
				pending,
			);
			await waitForBlockedLocks(observer, 1);
			allowDeleteCommit();

			await expect(deletion).resolves.toMatchObject({ kind: "deleted" });
			await expect(publication).resolves.toMatchObject({ kind: "not_found" });
		} finally {
			allowDeleteCommit();
			await Promise.all(pending);
			await observer.end();
			await Promise.all([publisherDb.destroy(), deleterDb.destroy()]);
		}

		expect(publishCallbackRan).toBe(false);
		expect(
			await h
				.db()
				.selectFrom("media_assets")
				.select("id")
				.where("id", "=", asset.id)
				.executeTakeFirst(),
		).toBeUndefined();
	}, 15_000);

	it("cannot miss an asset atomically relocated from a normalized entity to the app root", async () => {
		const assetId = await seedReadyAsset();
		const built = buildDoc({
			appName: "Carrier relocation",
			modules: [
				{
					uuid: "module-1",
					name: "Households",
					forms: [
						{
							name: "Survey",
							type: "survey",
							fields: [{ kind: "text", id: "question" }],
						},
					],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		if (moduleUuid === undefined) throw new Error("module fixture missing");
		if (built.modules[moduleUuid] === undefined)
			throw new Error("module fixture missing");
		const doc = editDoc(built, (doc) => {
			doc.modules[moduleUuid].icon = asMediaAssetId(assetId);
		});
		const appId = await h.seedAppWithBlueprint(doc, {
			owner: ACTOR,
			projectId: PROJECT,
		});

		const gateKey = 8_273_641;
		const gate = new Client({ connectionString: h.uri() });
		const contender = createPerTestAppDb(h.uri());
		const pending: Promise<unknown>[] = [];
		let relocation: Promise<unknown> | undefined;
		let deletion: Promise<unknown> | undefined;
		try {
			await gate.connect();
			await gate.query("SELECT pg_advisory_lock($1)", [gateKey]);
			await gate.query(`
				CREATE FUNCTION test_pause_carrier_relocation() RETURNS trigger
				LANGUAGE plpgsql AS $$
				BEGIN
					LOCK TABLE blueprint_entities IN ACCESS EXCLUSIVE MODE;
					PERFORM pg_advisory_xact_lock(${gateKey});
					RETURN NEW;
				END
				$$;
				CREATE TRIGGER test_pause_carrier_relocation_trigger
					BEFORE INSERT ON app_changes
					FOR EACH ROW EXECUTE FUNCTION test_pause_carrier_relocation();
			`);
			relocation = trackWork(
				commitGuardedBatch({
					appId,
					expectedProjectId: PROJECT,
					batchId: crypto.randomUUID(),
					mutations: [
						{
							kind: "setModuleMedia",
							uuid: moduleUuid,
							icon: null,
							audioLabel: null,
						},
						{ kind: "setAppLogo", logo: asMediaAssetId(assetId) },
					],
					actorUserId: ACTOR,
					kind: "autosave",
				}),
				pending,
			);
			// The writer has changed BOTH carriers and holds an exclusive relation
			// lock before commit. A legacy split scan can read the old root, then
			// wake after commit and read the new entity — missing both. The coherent
			// query blocks as one statement and sees one side of the relocation.
			await waitForBlockedLocks(gate, 1);
			deletion = trackWork(
				contender.appDb.transaction().execute((tx) =>
					deleteMediaAssetMetadataInTransaction(tx, {
						assetId,
						actorUserId: ACTOR,
						expectedProjectId: PROJECT,
					}),
				),
				pending,
			);
			await waitForBlockedLocks(gate, 2);
			await gate.query("SELECT pg_advisory_unlock($1)", [gateKey]);

			await expect(relocation).resolves.toMatchObject({ seq: 1 });
			await expect(deletion).resolves.toMatchObject({ kind: "referenced" });
		} finally {
			await gate.end();
			await Promise.all(pending);
			await contender.destroy();
		}

		const persisted = await loadApp(appId);
		expect(persisted?.blueprint.logo).toBe(assetId);
		expect(persisted?.blueprint.modules[moduleUuid]?.icon).toBeUndefined();
		expect(
			await h
				.db()
				.selectFrom("media_assets")
				.select("id")
				.where("id", "=", assetId)
				.executeTakeFirst(),
		).toEqual({ id: assetId });
	}, 15_000);

	it("does not raise a false projection failure when the last carrier and edge are removed together", async () => {
		const assetId = await seedReadyAsset();
		const built = buildDoc({
			appName: "Carrier removal",
			modules: [
				{
					uuid: "module-1",
					name: "Households",
					forms: [
						{
							name: "Survey",
							type: "survey",
							fields: [{ kind: "text", id: "question" }],
						},
					],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		if (moduleUuid === undefined) throw new Error("module fixture missing");
		if (built.modules[moduleUuid] === undefined)
			throw new Error("module fixture missing");
		const doc = editDoc(built, (doc) => {
			doc.modules[moduleUuid].icon = assetId;
		});
		const appId = await h.seedAppWithBlueprint(doc, {
			owner: ACTOR,
			projectId: PROJECT,
		});

		const gateKey = 8_273_642;
		const gate = new Client({ connectionString: h.uri() });
		const contender = createPerTestAppDb(h.uri());
		const pending: Promise<unknown>[] = [];
		let removal: Promise<unknown> | undefined;
		let deletion: Promise<
			Awaited<ReturnType<typeof deleteMediaAssetMetadataInTransaction>>
		> | null = null;
		try {
			await gate.connect();
			await gate.query("SELECT pg_advisory_lock($1)", [gateKey]);
			await gate.query(`
				CREATE FUNCTION test_pause_last_carrier_removal() RETURNS trigger
				LANGUAGE plpgsql AS $$
				BEGIN
					LOCK TABLE blueprint_entities IN ACCESS EXCLUSIVE MODE;
					PERFORM pg_advisory_xact_lock(${gateKey});
					RETURN NEW;
				END
				$$;
				CREATE TRIGGER test_pause_last_carrier_removal_trigger
					BEFORE INSERT ON app_changes
					FOR EACH ROW EXECUTE FUNCTION test_pause_last_carrier_removal();
			`);
			removal = trackWork(
				commitGuardedBatch({
					appId,
					expectedProjectId: PROJECT,
					batchId: crypto.randomUUID(),
					mutations: [
						{
							kind: "setModuleMedia",
							uuid: moduleUuid,
							icon: null,
							audioLabel: null,
						},
					],
					actorUserId: ACTOR,
					kind: "autosave",
				}),
				pending,
			);
			// The writer has removed its edge in its uncommitted transaction and
			// holds the carrier relation. A split delete scan can read the old edge,
			// wake after commit, then read the new carrier-free state and report a
			// false invariant failure. One edge-rooted statement sees one snapshot.
			await waitForBlockedLocks(gate, 1);
			deletion = trackWork(
				contender.appDb.transaction().execute((tx) =>
					deleteMediaAssetMetadataInTransaction(tx, {
						assetId,
						actorUserId: ACTOR,
						expectedProjectId: PROJECT,
					}),
				),
				pending,
			);
			await waitForBlockedLocks(gate, 2);
			await gate.query("SELECT pg_advisory_unlock($1)", [gateKey]);

			await expect(removal).resolves.toMatchObject({ seq: 1 });
			const firstDelete = await deletion;
			expect(["deleted", "referenced"]).toContain(firstDelete.kind);
			if (firstDelete.kind === "referenced") {
				await expect(
					deleteMediaAssetForActor({
						assetId,
						actorUserId: ACTOR,
						expectedProjectId: PROJECT,
					}),
				).resolves.toMatchObject({ kind: "deleted" });
			}
		} finally {
			await gate.end();
			await Promise.all(pending);
			await contender.destroy();
		}
	}, 15_000);

	it("attach winner commits its carrier and exact edge before delete re-walks", async () => {
		const { appId } = await seedApp();
		const assetId = await seedReadyAsset();
		const gateKey = 8_273_640;
		const gate = new Client({ connectionString: h.uri() });
		const contender = createPerTestAppDb(h.uri());
		const pending: Promise<unknown>[] = [];
		let attach: Promise<unknown> | undefined;
		let deletion: Promise<unknown> | undefined;
		try {
			await gate.connect();
			await gate.query("SELECT pg_advisory_lock($1)", [gateKey]);
			await gate.query(`
					CREATE FUNCTION test_pause_media_attach() RETURNS trigger
					LANGUAGE plpgsql AS $$
					BEGIN
						PERFORM pg_advisory_xact_lock(${gateKey});
						RETURN NEW;
					END
					$$;
					CREATE TRIGGER test_pause_media_attach_trigger
					BEFORE INSERT ON app_changes
					FOR EACH ROW EXECUTE FUNCTION test_pause_media_attach();
				`);
			attach = trackWork(
				commitGuardedBatch({
					appId,
					expectedProjectId: PROJECT,
					batchId: crypto.randomUUID(),
					mutations: attachLogo(assetId),
					actorUserId: ACTOR,
					kind: "autosave",
				}),
				pending,
			);
			// The writer has already taken the asset share lock when its final
			// mutation-log insert reaches this test-only gate.
			await waitForBlockedLocks(gate, 1);
			deletion = trackWork(
				contender.appDb.transaction().execute((tx) =>
					deleteMediaAssetMetadataInTransaction(tx, {
						assetId,
						actorUserId: ACTOR,
						expectedProjectId: PROJECT,
					}),
				),
				pending,
			);
			await waitForBlockedLocks(gate, 2);
			await gate.query("SELECT pg_advisory_unlock($1)", [gateKey]);

			await expect(attach).resolves.toMatchObject({ seq: 1 });
			await expect(deletion).resolves.toMatchObject({ kind: "referenced" });
		} finally {
			await gate.end();
			await Promise.all(pending);
			await contender.destroy();
		}

		expect(
			await h
				.db()
				.selectFrom("media_asset_refs")
				.select(["project_id", "asset_id", "app_id"])
				.where("asset_id", "=", assetId)
				.where("app_id", "=", appId)
				.executeTakeFirst(),
		).toEqual({
			project_id: PROJECT,
			asset_id: assetId,
			app_id: appId,
		});
	}, 15_000);

	it("delete winner commits first and the waiting attach rejects the missing asset", async () => {
		const { appId } = await seedApp();
		const assetId = await seedReadyAsset();
		const contender = createPerTestAppDb(h.uri());
		const observer = new Client({ connectionString: h.uri() });
		let markDeleted!: () => void;
		const deletedInsideTransaction = new Promise<void>((resolve) => {
			markDeleted = resolve;
		});
		let allowCommit!: () => void;
		const commitAllowed = new Promise<void>((resolve) => {
			allowCommit = resolve;
		});

		const pending: Promise<unknown>[] = [];
		let deletion: Promise<unknown> | undefined;
		let attach: Promise<unknown> | undefined;
		try {
			await observer.connect();
			deletion = trackWork(
				contender.appDb.transaction().execute(async (tx) => {
					const result = await deleteMediaAssetMetadataInTransaction(tx, {
						assetId,
						actorUserId: ACTOR,
						expectedProjectId: PROJECT,
					});
					markDeleted();
					await commitAllowed;
					return result;
				}),
				pending,
			);
			await Promise.race([
				deletedInsideTransaction,
				deletion.then(() => {
					throw new Error("Writer ended before its transaction gate");
				}),
			]);
			attach = trackWork(
				commitGuardedBatch({
					appId,
					expectedProjectId: PROJECT,
					batchId: crypto.randomUUID(),
					mutations: attachLogo(assetId),
					actorUserId: ACTOR,
					kind: "autosave",
				}),
				pending,
			);
			// Prove the attach is waiting on the uncommitted deletion.
			await waitForBlockedLocks(observer, 1);
			allowCommit();

			await expect(deletion).resolves.toMatchObject({ kind: "deleted" });
			await expect(attach).rejects.toBeInstanceOf(BlueprintCommitRejectedError);
		} finally {
			allowCommit();
			await Promise.all(pending);
			await contender.destroy();
			await observer.end();
		}
		expect((await loadApp(appId))?.blueprint.logo).toBeUndefined();
		expect(
			await h
				.db()
				.selectFrom("media_asset_refs")
				.select("asset_id")
				.where("app_id", "=", appId)
				.execute(),
		).toEqual([]);
	}, 15_000);
});
