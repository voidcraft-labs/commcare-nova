/** Deletion tool orchestration over controlled metadata and GCS boundaries.
 * Real carrier preflight and purge sequencing run; mocked lock callbacks make
 * no concurrency/SQL/GCS durability claim. */

import type { ToolUIPart } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toolRunLabel } from "@/lib/chat/toolSummary";
import type { ListAppsResult } from "@/lib/db/apps";
import { RunHolderLostError } from "@/lib/db/commitGuard";
import type { MediaAssetRecord } from "@/lib/db/mediaAssets";
import type { BlueprintDoc, BlueprintDocShape } from "@/lib/domain";
import { mediaAssetIdSchema } from "@/lib/domain";
import { settledCopyOf } from "@/lib/domain/settled";
import {
	removeMediaAssetInputSchema,
	removeMediaAssetTool,
} from "../removeMediaAsset";
import { makeMediaDoc, makeMediaFixture, TEXT_FIELD } from "./fixtures";

// `vi.hoisted` lifts the mock fns above the hoisted `vi.mock` factories so
// the factories can close over them without a "cannot access before
// initialization" hoist error.
const {
	loadAssetById,
	listReferencingAppIds,
	deleteAssetRow,
	hasOtherAssetForGcsObjectKey,
	deleteGcsObject,
	listApps,
	loadApp,
	loadAppProjectId,
	deleteMediaAssetForChatRun,
	deleteMediaAssetForActor,
	withMediaObjectKeyLock,
} = vi.hoisted(() => ({
	loadAssetById: vi.fn(),
	listReferencingAppIds: vi.fn<() => Promise<string[]>>(() =>
		Promise.resolve([]),
	),
	deleteAssetRow: vi.fn(() => Promise.resolve()),
	hasOtherAssetForGcsObjectKey: vi.fn(() => Promise.resolve(false)),
	deleteGcsObject: vi.fn(() => Promise.resolve()),
	listApps: vi.fn<() => Promise<ListAppsResult>>(() =>
		Promise.resolve({ apps: [] }),
	),
	loadApp: vi.fn(),
	loadAppProjectId: vi.fn(() =>
		Promise.resolve({ kind: "found", projectId: "project-1" }),
	),
	deleteMediaAssetForChatRun: vi.fn(),
	deleteMediaAssetForActor: vi.fn(),
	withMediaObjectKeyLock: vi.fn(
		async (_key: string, body: (lockedDb: unknown) => Promise<unknown>) =>
			body({ pinned: true }),
	),
}));

vi.mock("@/lib/db/mediaAssets", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/db/mediaAssets")>();
	return {
		...actual,
		loadAssetById,
		listReferencingAppIds,
		deleteAsset: deleteAssetRow,
		hasOtherAssetForGcsObjectKey,
	};
});
vi.mock("@/lib/db/apps", () => ({
	listApps,
	loadApp,
	loadAppProjectId,
	deleteMediaAssetForChatRun,
}));
vi.mock("@/lib/db/mediaDeletion", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/db/mediaDeletion")>()),
	deleteMediaAssetForActor,
}));
vi.mock("@/lib/storage/media", () => ({
	deleteAsset: deleteGcsObject,
}));
vi.mock("@/lib/storage/mediaObjectKeyLock", () => ({
	withMediaObjectKeyLock,
}));

beforeEach(() => {
	hasOtherAssetForGcsObjectKey.mockResolvedValue(false);
	listApps.mockResolvedValue({ apps: [] });
	// The reverse index (`media_asset_refs`) is now a separate query, not a field
	// on the asset row — default to no other referencing app.
	listReferencingAppIds.mockResolvedValue([]);
	deleteMediaAssetForChatRun.mockImplementation(async ({ assetId }) =>
		ownedAsset(assetId),
	);
	deleteMediaAssetForActor.mockImplementation(async ({ assetId }) => ({
		kind: "deleted",
		asset: ownedAsset(assetId),
	}));
});

/** Minimal owned asset row for the load mock. */
function ownedAsset(id: string): MediaAssetRecord {
	return {
		id: mediaAssetIdSchema.parse(id),
		owner: "user-1",
		project_id: "project-1",
		gcsObjectKey: `projects/project-1/${id}.png`,
		originalFilename: `${id}.png`,
		contentHash: "a".repeat(64),
		mimeType: "image/png",
		kind: "image",
		extension: ".png",
		sizeBytes: 100,
		status: "ready",
		created_at: new Date("2026-01-01T00:00:00Z"),
	};
}

/** Attach an asset to the text field's label_media so the doc references it. */
function docReferencing(assetId: string, base: BlueprintDoc): BlueprintDoc {
	const field = base.fields[TEXT_FIELD];
	if (field?.kind !== "text") throw new Error("expected text fixture");
	const shape: BlueprintDocShape = {
		...base,
		fields: {
			...base.fields,
			[TEXT_FIELD]: {
				...field,
				label_media: { image: mediaAssetIdSchema.parse(assetId) },
			},
		},
	};
	return settledCopyOf(shape);
}

function removeInput(assetId: string) {
	return removeMediaAssetInputSchema.parse({ assetId });
}

describe("removeMediaAsset", () => {
	it("purges the authoritative deleted row's storage key after metadata deletion", async () => {
		const h = makeMediaFixture();
		const assetId = "40000000-0000-4000-8000-000000000001";
		loadAssetById.mockResolvedValue(ownedAsset(assetId));
		deleteMediaAssetForActor.mockResolvedValueOnce({
			kind: "deleted",
			asset: {
				...ownedAsset(assetId),
				gcsObjectKey: "projects/project-1/authoritative-deleted-row.png",
			},
		});

		const result = await h.runTool(removeMediaAssetTool, removeInput(assetId));

		expect(result.kind).toBe("read");
		if ("error" in result.data) {
			throw new Error(`unexpected error: ${result.data.error}`);
		}
		expect(result.data.removed).toBe(true);
		expect(
			toolRunLabel([
				{
					type: "tool-removeMediaAsset",
					toolCallId: "delete",
					state: "output-available",
					input: removeInput(assetId),
					output: result.data,
				} as ToolUIPart,
			]),
		).toBe("1 change");
		expect(hasOtherAssetForGcsObjectKey).toHaveBeenCalledWith(
			"projects/project-1/authoritative-deleted-row.png",
			assetId,
			expect.anything(),
		);
		expect(deleteGcsObject).toHaveBeenCalledWith(
			"projects/project-1/authoritative-deleted-row.png",
		);
		expect(deleteMediaAssetForActor).toHaveBeenCalledWith({
			assetId,
			actorUserId: h.host.userId,
			expectedProjectId: "project-1",
		});
		expect(deleteAssetRow).not.toHaveBeenCalled();
	});

	it("keeps the tool pending until the storage cleanup finishes", async () => {
		const h = makeMediaFixture();
		const assetId = "40000000-0000-4000-8000-000000000010";
		loadAssetById.mockResolvedValue(ownedAsset(assetId));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		deleteGcsObject.mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
		});
		let settled = false;
		const work = h
			.runTool(removeMediaAssetTool, removeInput(assetId))
			.then((result) => {
				settled = true;
				return result;
			});
		try {
			await entered.promise;
			expect(deleteMediaAssetForActor).toHaveBeenCalledOnce();
			expect(settled).toBe(false);
		} finally {
			release.resolve();
			await work;
		}
		expect((await work).data).toMatchObject({ removed: true });
	});

	it("retains GCS bytes when the post-delete probe reports another reference", async () => {
		const h = makeMediaFixture();
		loadAssetById.mockResolvedValue(
			ownedAsset("40000000-0000-4000-8000-000000000002"),
		);
		hasOtherAssetForGcsObjectKey.mockResolvedValue(true);

		const result = await h.runTool(
			removeMediaAssetTool,
			removeInput("40000000-0000-4000-8000-000000000002"),
		);

		if ("error" in result.data) {
			throw new Error(`unexpected error: ${result.data.error}`);
		}
		expect(deleteMediaAssetForActor).toHaveBeenCalledWith({
			assetId: "40000000-0000-4000-8000-000000000002",
			actorUserId: h.host.userId,
			expectedProjectId: "project-1",
		});
		expect(deleteAssetRow).not.toHaveBeenCalled();
		expect(deleteGcsObject).not.toHaveBeenCalled();
	});

	it("delegates the metadata delete to the exact chat-holder fence", async () => {
		const chatRunHolder = {
			source: "chat" as const,
			mode: "edit" as const,
			runId: "thread-run",
			nonce: "00000000-0000-4000-8000-000000000001",
		};
		const h = makeMediaFixture({ chatRunHolder });
		loadAssetById.mockResolvedValue(
			ownedAsset("40000000-0000-4000-8000-000000000003"),
		);

		const result = await h.runTool(
			removeMediaAssetTool,
			removeInput("40000000-0000-4000-8000-000000000003"),
		);

		expect(result.data).toMatchObject({ removed: true });
		expect(deleteMediaAssetForChatRun).toHaveBeenCalledWith({
			appId: h.host.appId,
			assetId: "40000000-0000-4000-8000-000000000003",
			actorUserId: h.host.userId,
			expectedProjectId: "project-1",
			holder: chatRunHolder,
		});
		expect(deleteAssetRow).not.toHaveBeenCalled();
		expect(deleteGcsObject).toHaveBeenCalledWith(
			"projects/project-1/40000000-0000-4000-8000-000000000003.png",
		);
	});

	it("propagates authoritative chat-holder loss without touching GCS", async () => {
		const h = makeMediaFixture({
			chatRunHolder: {
				source: "chat",
				mode: "edit",
				runId: "thread-run",
				nonce: "00000000-0000-4000-8000-000000000001",
			},
		});
		loadAssetById.mockResolvedValue(
			ownedAsset("40000000-0000-4000-8000-000000000004"),
		);
		deleteMediaAssetForChatRun.mockRejectedValueOnce(
			new RunHolderLostError("superseded"),
		);

		await expect(
			h.runTool(
				removeMediaAssetTool,
				removeInput("40000000-0000-4000-8000-000000000004"),
			),
		).rejects.toBeInstanceOf(RunHolderLostError);
		expect(deleteGcsObject).not.toHaveBeenCalled();
		expect(deleteAssetRow).not.toHaveBeenCalled();
	});

	it("refuses and deletes nothing when the doc still references it", async () => {
		loadAssetById.mockResolvedValue(
			ownedAsset("40000000-0000-4000-8000-000000000005"),
		);
		const h = makeMediaFixture({
			doc: docReferencing(
				"40000000-0000-4000-8000-000000000005",
				makeMediaDoc(),
			),
		});

		const result = await h.runTool(
			removeMediaAssetTool,
			removeInput("40000000-0000-4000-8000-000000000005"),
		);

		if (!("error" in result.data)) {
			throw new Error("expected refusal");
		}
		expect(result.data.error).toContain("Can't delete");
		// Names the carrier — the text field's label.
		expect(result.data.error).toContain("patient_name");
		expect(deleteGcsObject).not.toHaveBeenCalled();
		expect(deleteAssetRow).not.toHaveBeenCalled();
	});

	it("refuses and deletes nothing when another live app references it", async () => {
		const h = makeMediaFixture();
		// The reverse index names "other-app" as a candidate, so the guard loads
		// ONLY it (not the owner's whole list) and re-walks it to confirm.
		loadAssetById.mockResolvedValue(
			ownedAsset("40000000-0000-4000-8000-000000000006"),
		);
		listReferencingAppIds.mockResolvedValue(["other-app"]);
		loadApp.mockResolvedValue({
			owner: "user-1",
			project_id: "project-1",
			app_name: "Other App",
			deleted_at: null,
			blueprint: docReferencing("40000000-0000-4000-8000-000000000006", h.doc),
		});

		const result = await h.runTool(
			removeMediaAssetTool,
			removeInput("40000000-0000-4000-8000-000000000006"),
		);

		if (!("error" in result.data)) {
			throw new Error("expected refusal");
		}
		expect(result.data.error).toContain("Other App");
		// Index path — never the owner-wide scan.
		expect(listApps).not.toHaveBeenCalled();
		expect(loadApp).toHaveBeenCalledWith("other-app");
		expect(deleteGcsObject).not.toHaveBeenCalled();
		expect(deleteAssetRow).not.toHaveBeenCalled();
	});

	it("projects an authoritative referenced refusal and skips GCS cleanup", async () => {
		const h = makeMediaFixture();
		loadAssetById.mockResolvedValue(
			ownedAsset("40000000-0000-4000-8000-000000000007"),
		);
		deleteMediaAssetForActor.mockResolvedValueOnce({
			kind: "referenced",
			references: ['"Racing App" (app-2) on the app logo'],
		});

		const result = await h.runTool(
			removeMediaAssetTool,
			removeInput("40000000-0000-4000-8000-000000000007"),
		);

		expect(result.data).toMatchObject({
			error: expect.stringContaining("Racing App"),
		});
		expect(deleteGcsObject).not.toHaveBeenCalled();
	});

	it("returns a not-found message for a missing asset", async () => {
		const h = makeMediaFixture();
		loadAssetById.mockResolvedValue(null);

		const result = await h.runTool(
			removeMediaAssetTool,
			removeInput("40000000-0000-4000-8000-000000000008"),
		);
		if (!("error" in result.data)) {
			throw new Error("expected error");
		}
		expect(result.data.error).toContain("No media asset");
		expect(deleteGcsObject).not.toHaveBeenCalled();
	});

	it("treats a foreign-Project asset as not found", async () => {
		const h = makeMediaFixture();
		// A row in ANOTHER Project: the tool loads it id-only, then rejects it
		// because its `project_id` doesn't match the app's Project — the same
		// "not found" a missing row produces, so the two can't be told apart.
		loadAssetById.mockResolvedValue({
			...ownedAsset("40000000-0000-4000-8000-000000000009"),
			project_id: "project-2",
		});

		const result = await h.runTool(
			removeMediaAssetTool,
			removeInput("40000000-0000-4000-8000-000000000009"),
		);
		if (!("error" in result.data)) {
			throw new Error("expected error");
		}
		expect(result.data.error).toContain("No media asset");
	});
});
