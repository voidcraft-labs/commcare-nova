import { Readable } from "node:stream";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FormAttachmentWriteRejectedError } from "@/lib/db/formAttachments";
import { DELETE, GET, PATCH, POST } from "../route";

const mocks = vi.hoisted(() => ({
	requireSession: vi.fn(),
	resolveAppScope: vi.fn(),
	load: vi.fn(),
	confirm: vi.fn(),
	remove: vi.fn(),
	retarget: vi.fn(),
	getStoredObjectMetadata: vi.fn(),
	getStoredObjectSize: vi.fn(),
	readSubmitted: vi.fn(),
	streamAsset: vi.fn(),
	deleteAsset: vi.fn(),
	deleteAssetGeneration: vi.fn(),
}));

vi.mock("@/lib/auth-utils", () => ({
	requireSession: mocks.requireSession,
}));

vi.mock("@/lib/db/appAccess", async (original) => ({
	...(await original<typeof import("@/lib/db/appAccess")>()),
	resolveAppScope: mocks.resolveAppScope,
}));

vi.mock("@/lib/db/formAttachments", async (original) => ({
	...(await original<typeof import("@/lib/db/formAttachments")>()),
	confirmFormAttachment: mocks.confirm,
	deleteUnsubmittedFormAttachment: mocks.remove,
	loadFormAttachmentForEdit: mocks.load,
	retargetStagedFormAttachment: mocks.retarget,
	readSubmittedFormAttachment: mocks.readSubmitted,
}));

vi.mock("@/lib/storage/media", () => ({
	deleteAsset: mocks.deleteAsset,
	deleteAssetGeneration: mocks.deleteAssetGeneration,
	getStoredObjectMetadata: mocks.getStoredObjectMetadata,
	getStoredObjectSize: mocks.getStoredObjectSize,
	streamAsset: mocks.streamAsset,
}));

function request(
	method: "POST" | "PATCH" | "DELETE",
	body?: unknown,
): NextRequest {
	return new NextRequest(
		"http://localhost/api/apps/app-b/attachments/attachment-from-app-a",
		{
			method,
			...(body === undefined
				? {}
				: {
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(body),
					}),
		},
	);
}

const params = {
	params: Promise.resolve({
		id: "app-b",
		attachmentId: "attachment-from-app-a",
	}),
};

describe("/api/apps/[id]/attachments/[attachmentId] URL-app binding", () => {
	beforeEach(() => {
		mocks.requireSession.mockResolvedValue({ user: { id: "user-1" } });
		mocks.resolveAppScope.mockResolvedValue({ projectId: "project-1" });
		mocks.retarget.mockResolvedValue({
			attachmentId: "attachment-from-app-a",
			instancePath: "/data/visits[0]/photo",
		});
		mocks.deleteAsset.mockResolvedValue(undefined);
		mocks.deleteAssetGeneration.mockResolvedValue(undefined);
	});

	it("streams a submitted HTML file only as a private, pinned download, including ranges", async () => {
		const name = "55555555-5555-4555-8555-555555555555.html";
		const key = `projects/project-1/captures/${name}`;
		mocks.readSubmitted.mockResolvedValue({
			gcs_object_key: key,
			object_generation: "57",
			attachment_name: name,
			content_type: "text/html",
		});
		mocks.getStoredObjectSize.mockResolvedValue(4);
		mocks.streamAsset.mockReturnValue(Readable.from([Buffer.from("ab")]));
		const res = await GET(
			new NextRequest(`http://localhost/api/apps/app-b/attachments/${name}`, {
				headers: { Range: "bytes=0-1" },
			}),
			{ params: Promise.resolve({ id: "app-b", attachmentId: name }) },
		);
		expect(res.status).toBe(206);
		expect(res.headers.get("Content-Disposition")).toBe(
			`attachment; filename="${name}"`,
		);
		expect(res.headers.get("Content-Range")).toBe("bytes 0-1/4");
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
		expect(mocks.readSubmitted).toHaveBeenCalledWith({
			appId: "app-b",
			actorUserId: "user-1",
			attachmentName: name,
		});
		expect(mocks.getStoredObjectSize).toHaveBeenCalledWith(key, "57");
		expect(mocks.streamAsset).toHaveBeenCalledWith(key, "57", {
			start: 0,
			end: 1,
		});
		await expect(res.text()).resolves.toBe("ab");
	});

	it("returns a private 404 before looking up storage for an unavailable attachment", async () => {
		const name = "55555555-5555-4555-8555-555555555555.png";
		mocks.readSubmitted.mockResolvedValue(undefined);
		const res = await GET(
			new NextRequest(`http://localhost/api/apps/app-b/attachments/${name}`),
			{
				params: Promise.resolve({ id: "app-b", attachmentId: name }),
			},
		);
		expect(res.status).toBe(404);
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
		expect(mocks.getStoredObjectSize).not.toHaveBeenCalled();
		await res.json();
	});

	it("revalidates one positional repeat-path move through the exact row", async () => {
		const response = await PATCH(
			request("PATCH", {
				expectedInstancePath: "/data/visits[1]/photo",
				instancePath: "/data/visits[0]/photo",
			}),
			params,
		);

		expect(response.status).toBe(200);
		expect(mocks.retarget).toHaveBeenCalledWith({
			attachmentId: "attachment-from-app-a",
			actorUserId: "user-1",
			expectedAppId: "app-b",
			expectedProjectId: "project-1",
			expectedInstancePath: "/data/visits[1]/photo",
			instancePath: "/data/visits[0]/photo",
		});
		await expect(response.json()).resolves.toMatchObject({
			instancePath: "/data/visits[0]/photo",
		});
	});

	it("rejects an over-posted path body before touching the row", async () => {
		const response = await PATCH(
			request("PATCH", {
				expectedInstancePath: "/data/visits[1]/photo",
				instancePath: "/data/visits[0]/photo",
				foreign: true,
			}),
			params,
		);

		expect(response.status).toBe(400);
		expect(mocks.retarget).not.toHaveBeenCalled();
		await response.json();
	});

	it("collapses a confirm lookup through app B when the row belongs to app A", async () => {
		mocks.load.mockResolvedValue(null);

		const response = await POST(request("POST"), params);

		expect(response.status).toBe(404);
		expect(mocks.load).toHaveBeenCalledWith({
			attachmentId: "attachment-from-app-a",
			actorUserId: "user-1",
			expectedAppId: "app-b",
			expectedProjectId: "project-1",
		});
		expect(mocks.getStoredObjectMetadata).not.toHaveBeenCalled();
		expect(mocks.confirm).not.toHaveBeenCalled();
		await response.json();
	});

	it("binds confirm's second row write to the same URL app", async () => {
		mocks.load.mockResolvedValue({
			gcsObjectKey: "projects/project-1/form-attachments/row",
			sizeBytes: 3,
			contentType: "image/png",
		});
		mocks.getStoredObjectMetadata.mockResolvedValue({
			size: 3,
			contentType: "image/png",
			generation: "17",
			checksum: "checksum",
		});
		mocks.confirm.mockResolvedValue({
			kind: "confirmed",
			attachment: {
				attachmentId: "attachment-from-app-a",
				attachmentName: "attachment-from-app-a.png",
				originalFilename: "photo.png",
			},
		});

		const response = await POST(request("POST"), params);

		expect(response.status).toBe(200);
		expect(mocks.confirm).toHaveBeenCalledWith(
			expect.objectContaining({
				attachmentId: "attachment-from-app-a",
				expectedAppId: "app-b",
			}),
		);
		expect(await response.json()).toEqual({
			ok: true,
			attachmentId: "attachment-from-app-a",
			attachmentName: "attachment-from-app-a.png",
			originalFilename: "photo.png",
			sizeBytes: 3,
		});
	});

	it("returns the durable preparation refusal as a conflict", async () => {
		mocks.retarget.mockRejectedValueOnce(
			new FormAttachmentWriteRejectedError("already preparing"),
		);
		const response = await PATCH(
			request("PATCH", {
				expectedInstancePath: "/data/visits[1]/photo",
				instancePath: "/data/visits[0]/photo",
			}),
			params,
		);
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "already preparing" });
	});
	it("removes only the mismatched generation and never confirms it", async () => {
		mocks.load.mockResolvedValue({
			gcsObjectKey: "captures-staged/project-1/attachment.png",
			sizeBytes: 3,
			contentType: "image/png",
		});
		mocks.getStoredObjectMetadata.mockResolvedValue({
			size: 4,
			contentType: "image/png",
			generation: "17",
			checksum: "checksum",
		});
		const response = await POST(request("POST"), params);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: expect.stringContaining("does not match"),
		});
		expect(mocks.deleteAssetGeneration).toHaveBeenCalledWith(
			"captures-staged/project-1/attachment.png",
			"17",
		);
		expect(mocks.deleteAsset).not.toHaveBeenCalled();
		expect(mocks.confirm).not.toHaveBeenCalled();
	});
	it("binds idempotent delete to the URL app without revealing a foreign row", async () => {
		mocks.remove.mockResolvedValue(null);

		const response = await DELETE(request("DELETE"), params);

		expect(response.status).toBe(404);
		expect(mocks.remove).toHaveBeenCalledWith({
			attachmentId: "attachment-from-app-a",
			actorUserId: "user-1",
			expectedAppId: "app-b",
			expectedProjectId: "project-1",
		});
		expect(mocks.deleteAsset).not.toHaveBeenCalled();
		expect(mocks.deleteAssetGeneration).not.toHaveBeenCalled();
		await response.json();
	});

	it("leaves a preparing row recoverable for scheduled exact-generation discard", async () => {
		mocks.remove.mockResolvedValue({
			attachmentId: "attachment-from-app-a",
			status: "discarding",
			gcsObjectKey: "captures-staged/project-1/attachment.png",
			objectGeneration: "17",
			preparedGeneration: null,
		});

		const response = await DELETE(request("DELETE"), params);

		expect(response.status).toBe(200);
		expect(mocks.deleteAsset).not.toHaveBeenCalled();
		expect(mocks.deleteAssetGeneration).not.toHaveBeenCalled();
		await response.json();
	});
});
