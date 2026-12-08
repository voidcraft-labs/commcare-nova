import { getEventListeners } from "node:events";
import { finished } from "node:stream/promises";
import { NextRequest } from "next/server";
import { testMediaAssetId } from "@/__tests__/helpers/uuid";
/**
 * `GET` + `DELETE /api/media/[assetId]` route tests.
 *
 * GET pins the serve contract: the object's presence and size are resolved
 * from storage BEFORE the response is constructed: a ready row whose object
 * is gone returns a clean 404 (never a 200 that dies mid-stream and gets
 * dropped as malformed downstream), and Content-Length reflects the stored
 * bytes, not the row's recorded size.
 *
 * DELETE is a thin wrapper around the authoritative metadata transaction and
 * post-commit object purge. These pin 204 on a clean delete, 409 when the
 * transaction re-walk finds a carrier, and 404 on missing/foreign.
 */

import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaAssetRecord } from "@/lib/db/mediaAssets";
import { deleteMediaAssetForActor } from "@/lib/db/mediaDeletion";
import { purgeAssetStorage } from "@/lib/media/assetDeletion";
import { DELETE, GET } from "../route";

const {
	requireSessionMock,
	userInProjectMock,
	loadAssetByIdMock,
	deleteMediaAssetForActorMock,
	purgeAssetStorageMock,
	streamAssetMock,
	getStoredObjectSizeMock,
} = vi.hoisted(() => ({
	requireSessionMock: vi.fn(),
	userInProjectMock: vi.fn(() => Promise.resolve(true)),
	loadAssetByIdMock: vi.fn(),
	deleteMediaAssetForActorMock: vi.fn(),
	purgeAssetStorageMock: vi.fn(
		async (opts: { deleteRow: () => Promise<MediaAssetRecord | false> }) =>
			(await opts.deleteRow()) !== false,
	),
	streamAssetMock: vi.fn(),
	getStoredObjectSizeMock: vi.fn(() => Promise.resolve<number | null>(null)),
}));

vi.mock("@/lib/auth-utils", () => ({ requireSession: requireSessionMock }));
// The route maps the real `AppAccessError` to the same not-found answer.
vi.mock("@/lib/db/appAccess", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/db/appAccess")>()),
	userInProject: userInProjectMock,
}));
vi.mock("@/lib/db/mediaAssets", () => ({
	loadAssetById: loadAssetByIdMock,
}));
vi.mock("@/lib/db/mediaDeletion", () => ({
	deleteMediaAssetForActor: deleteMediaAssetForActorMock,
}));
vi.mock("@/lib/media/assetDeletion", () => ({
	purgeAssetStorage: purgeAssetStorageMock,
}));
// `extractObjectKeyForAsset` comes from the real (pure, mammoth-free)
// `@/lib/domain/multimedia`, so the route computes the actual extract-sibling
// key: no need to mock it. Storage is mocked at the boundary so the real GCS
// module never loads.
vi.mock("@/lib/storage/media", () => ({
	streamAsset: streamAssetMock,
	getStoredObjectSize: getStoredObjectSizeMock,
}));

/** A ready document asset row, overridable per test. The reverse-index candidate
 *  set the route threads to the guard comes from `listReferencingAppIds` (mocked
 *  to `["app-x"]`), not a field on the row. */
function docAsset(over: Partial<MediaAssetRecord> = {}): MediaAssetRecord {
	return {
		id: testMediaAssetId("served-asset"),
		owner: "user-1",
		project_id: "project-1",
		gcsObjectKey: "projects/project-1/00000000-0000-4000-8000-000000000001.pdf",
		originalFilename: "spec.pdf",
		contentHash: "a".repeat(64),
		created_at: new Date(0),
		mimeType: "application/pdf",
		kind: "pdf",
		extension: ".pdf",
		sizeBytes: 100,
		status: "ready",
		...over,
	};
}

const ctx = (assetId = testMediaAssetId("served-asset")) => ({
	params: Promise.resolve({ assetId }),
});
const req = () =>
	new NextRequest("http://localhost/api/media/asset", { method: "DELETE" });
/** Drain a handler response's body so its underlying promise settles (the
 *  async-leak gate flags an unread `NextResponse.json` body). */
const drainBody = (res: Response): Promise<string> => res.text();

beforeEach(() => {
	requireSessionMock.mockResolvedValue({ user: { id: "user-1" } });
	userInProjectMock.mockResolvedValue(true);
	deleteMediaAssetForActorMock.mockResolvedValue({
		kind: "deleted",
		asset: docAsset(),
	});
	purgeAssetStorageMock.mockImplementation(
		async (opts: { deleteRow: () => Promise<MediaAssetRecord | false> }) =>
			(await opts.deleteRow()) !== false,
	);
	getStoredObjectSizeMock.mockResolvedValue(100);
	streamAssetMock.mockImplementation(() => Readable.from(Buffer.from("bytes")));
});

const getReq = (signal?: AbortSignal) =>
	new NextRequest("http://localhost/api/media/asset", { signal });

describe("GET media asset", () => {
	it("streams no-store bytes with Content-Length from the stored object, not the row", async () => {
		loadAssetByIdMock.mockResolvedValue(docAsset({ sizeBytes: 999 }));
		getStoredObjectSizeMock.mockResolvedValue(5);

		const res = await GET(getReq(), ctx());
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Length")).toBe("5");
		expect(res.headers.get("Content-Type")).toBe("application/pdf");
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await drainBody(res)).toBe("bytes");
	});

	it("404s a ready row whose object is missing from storage — before any byte streams", async () => {
		loadAssetByIdMock.mockResolvedValue(docAsset());
		getStoredObjectSizeMock.mockResolvedValue(null);

		const res = await GET(getReq(), ctx());
		expect(res.status).toBe(404);
		// The contract under test: the failure is decided before a stream (and
		// therefore a 200 + Content-Length) ever starts.
		expect(streamAssetMock).not.toHaveBeenCalled();
		await drainBody(res);
	});

	it("404s a missing row without touching storage", async () => {
		loadAssetByIdMock.mockResolvedValue(null);

		const res = await GET(getReq(), ctx());
		expect(res.status).toBe(404);
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
		expect(getStoredObjectSizeMock).not.toHaveBeenCalled();
		expect(streamAssetMock).not.toHaveBeenCalled();
		await drainBody(res);
	});

	it("500s a metadata lookup failure before any byte streams", async () => {
		loadAssetByIdMock.mockResolvedValue(docAsset());
		getStoredObjectSizeMock.mockRejectedValue(new Error("GCS unavailable"));

		const res = await GET(getReq(), ctx());
		expect(res.status).toBe(500);
		expect(streamAssetMock).not.toHaveBeenCalled();
		await drainBody(res);
	});

	it("404s a foreign-Project asset so ids stay non-enumerable (no bytes served)", async () => {
		// The row exists and is ready, but the caller isn't a member of its
		// Project (`userInProject` → false); the route collapses that to the same
		// 404 as a missing row, never touching storage: the byte-serving twin of
		// the DELETE enumeration-hardening test below.
		loadAssetByIdMock.mockResolvedValue(docAsset());
		userInProjectMock.mockResolvedValue(false);

		const res = await GET(getReq(), ctx());
		expect(res.status).toBe(404);
		expect(res.headers.get("Cache-Control")).toBe("private, no-store");
		expect(getStoredObjectSizeMock).not.toHaveBeenCalled();
		expect(streamAssetMock).not.toHaveBeenCalled();
		await drainBody(res);
	});
});

describe("DELETE media asset", () => {
	it("delegates the authorized deletion and returns 204 for its success", async () => {
		loadAssetByIdMock.mockResolvedValue(docAsset());

		const res = await DELETE(req(), ctx());
		expect(res.status).toBe(204);
		expect(deleteMediaAssetForActor).toHaveBeenCalledWith({
			assetId: testMediaAssetId("served-asset"),
			actorUserId: "user-1",
			expectedProjectId: "project-1",
		});
		// alsoDelete carries the document's real extract-sibling key (computed
		// from the asset's content hash + the current extractor version).
		expect(purgeAssetStorage).toHaveBeenCalledWith(
			expect.objectContaining({
				alsoDeleteForAsset: expect.any(Function),
				deleteRow: expect.any(Function),
			}),
		);
		expect(purgeAssetStorageMock.mock.calls[0]).toHaveLength(1);
		const purgeOptions = purgeAssetStorageMock.mock.calls[0]?.[0] as {
			alsoDeleteForAsset?: (asset: MediaAssetRecord) => Array<string | null>;
		};
		expect(purgeOptions.alsoDeleteForAsset?.(docAsset())[0]).toContain(
			".extract.v",
		);
	});

	it("refuses with 409 when the authoritative transaction finds a reference", async () => {
		loadAssetByIdMock.mockResolvedValue(docAsset());
		deleteMediaAssetForActorMock.mockResolvedValue({
			kind: "referenced",
			references: ['"My App" (app-1) on the app logo'],
		});

		const res = await DELETE(req(), ctx());
		expect(res.status).toBe(409);
		expect(deleteMediaAssetForActor).toHaveBeenCalledOnce();
		await drainBody(res);
	});

	it("404s a missing asset", async () => {
		loadAssetByIdMock.mockResolvedValue(null);
		const res = await DELETE(req(), ctx());
		expect(res.status).toBe(404);
		expect(deleteMediaAssetForActor).not.toHaveBeenCalled();
		await drainBody(res);
	});

	it("404s a foreign-Project asset so ids stay non-enumerable", async () => {
		loadAssetByIdMock.mockResolvedValue(docAsset());
		userInProjectMock.mockResolvedValue(false);
		const res = await DELETE(req(), ctx());
		expect(res.status).toBe(404);
		expect(purgeAssetStorage).not.toHaveBeenCalled();
		await drainBody(res);
	});
});

it("does not open storage after the request aborted while metadata was loading", async () => {
	loadAssetByIdMock.mockResolvedValue(docAsset());
	const metadata = Promise.withResolvers<number>();
	getStoredObjectSizeMock.mockReturnValue(metadata.promise);
	const controller = new AbortController();
	const responseJob = GET(getReq(controller.signal), ctx());
	controller.abort();
	metadata.resolve(5);
	const response = await responseJob;
	try {
		expect(response.status).toBe(499);
		expect(streamAssetMock).not.toHaveBeenCalled();
	} finally {
		await response.body?.cancel();
	}
});
it("removes the request abort listener when the native storage stream finishes", async () => {
	loadAssetByIdMock.mockResolvedValue(docAsset());
	const request = getReq();
	const source = Readable.from(Buffer.from("bytes"));
	streamAssetMock.mockReturnValue(source);
	const response = await GET(request, ctx());
	try {
		expect(await response.text()).toBe("bytes");
		await finished(source, { cleanup: true });
		expect(getEventListeners(request.signal, "abort")).toHaveLength(0);
	} finally {
		source.destroy();
		if (!response.bodyUsed) await response.body?.cancel();
	}
});
