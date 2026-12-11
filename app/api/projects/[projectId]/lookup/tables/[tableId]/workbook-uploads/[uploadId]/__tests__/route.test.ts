/**
 * Contract: a lookup workbook part arrives as a raw `application/octet-stream`
 * body (never a multipart Server Action call) and is appended under the
 * review that travels in its header, for the signed-in person in the
 * Project the URL names. Anything else is refused before the store is
 * touched. The store's own refusal of a part is answered in its words; a
 * failure to save the part is a 5xx the browser resumes.
 */

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/apiError";
import { AppAccessError } from "@/lib/db/appAccess";
import { LookupError } from "@/lib/lookup/errors";
import {
	lookupWorkbookPartBytes,
	lookupWorkbookReviewHeader,
} from "@/lib/lookup/workbookUpload/limits";
import { POST } from "../route";

const mocks = vi.hoisted(() => ({
	requireSession: vi.fn(),
	resolveProjectAccess: vi.fn(),
	lookupWorkbookUploadAccess: vi.fn(),
	appendLookupWorkbookUpload: vi.fn(),
	logError: vi.fn(),
}));

vi.mock("@/lib/auth-utils", () => ({ requireSession: mocks.requireSession }));
vi.mock("@/lib/db/appAccess", async (original) => ({
	...(await original<typeof import("@/lib/db/appAccess")>()),
	resolveProjectAccess: mocks.resolveProjectAccess,
}));
vi.mock("@/lib/deployment/lookupWorkbookUploadAccess", async (original) => ({
	...(await original<
		typeof import("@/lib/deployment/lookupWorkbookUploadAccess")
	>()),
	lookupWorkbookUploadAccess: mocks.lookupWorkbookUploadAccess,
}));
vi.mock("@/lib/lookup/workbookUpload/store", () => ({
	appendLookupWorkbookUpload: mocks.appendLookupWorkbookUpload,
}));
vi.mock("@/lib/logger", () => ({ log: { error: mocks.logError } }));

const TABLE_ID = "019b0000-0000-7000-8000-000000000001";
const UPLOAD_ID = "6f1c2b9e-8a3d-4c5e-9f00-1a2b3c4d5e6f";
const REVIEW = { purpose: "inspect", review: "review-token" };
const ACCESS = { granted: "inspect" };

const ownedRequests: NextRequest[] = [];
afterEach(async () => {
	for (const req of ownedRequests.splice(0))
		if (!req.bodyUsed) await req.body?.cancel();
});

function request(
	options: {
		body?: Uint8Array;
		contentType?: string | null;
		contentLength?: string;
		review?: string | null;
		offset?: string;
	} = {},
) {
	const headers = new Headers();
	const contentType =
		options.contentType === undefined
			? "application/octet-stream"
			: options.contentType;
	if (contentType !== null) headers.set("content-type", contentType);
	if (options.contentLength !== undefined)
		headers.set("content-length", options.contentLength);
	const review =
		options.review === undefined
			? encodeURIComponent(JSON.stringify(REVIEW))
			: options.review;
	if (review !== null) headers.set(lookupWorkbookReviewHeader, review);
	const req = new NextRequest(
		`http://localhost/api/projects/project-1/lookup/tables/${TABLE_ID}/workbook-uploads/${UPLOAD_ID}?offset=${options.offset ?? "0"}`,
		{
			method: "POST",
			headers,
			body: new Uint8Array(options.body ?? new Uint8Array([1, 2, 3])),
		},
	);
	ownedRequests.push(req);
	return req;
}

const context = (): Parameters<typeof POST>[1] => ({
	params: Promise.resolve({
		projectId: "project-1",
		tableId: TABLE_ID,
		uploadId: UPLOAD_ID,
	}),
});

beforeEach(() => {
	mocks.requireSession.mockResolvedValue({
		user: { id: "user-1" },
		session: { id: "session-1" },
	});
	mocks.resolveProjectAccess.mockResolvedValue({
		projectId: "project-1",
		role: "editor",
	});
	mocks.lookupWorkbookUploadAccess.mockReturnValue(ACCESS);
	mocks.appendLookupWorkbookUpload.mockImplementation(
		async (_access, _id, offset: number, body: Buffer) => ({
			nextByte: offset + body.length,
		}),
	);
});

describe("POST lookup workbook part", () => {
	it("appends the raw bytes under the review in the header", async () => {
		const response = await POST(request({ offset: "262144" }), context());
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			ok: true,
			nextByte: 262147,
		});
		expect(mocks.lookupWorkbookUploadAccess).toHaveBeenCalledWith(
			{
				scope: { projectId: "project-1", actorId: "user-1", role: "editor" },
				sessionId: "session-1",
				tableId: TABLE_ID,
			},
			REVIEW,
		);
		const [access, id, offset, body] =
			mocks.appendLookupWorkbookUpload.mock.calls[0] ?? [];
		expect(access).toBe(ACCESS);
		expect(id).toBe(UPLOAD_ID);
		expect(offset).toBe(262144);
		expect([...(body as Buffer)]).toEqual([1, 2, 3]);
		expect(mocks.resolveProjectAccess).toHaveBeenCalledWith(
			"user-1",
			"project-1",
			"view",
		);
	});

	it("refuses a declared oversize part before reading the session", async () => {
		const req = request({
			contentLength: String(lookupWorkbookPartBytes + 1),
		});
		const response = await POST(req, context());
		expect(response.status).toBe(413);
		expect((await response.json()).ok).toBe(false);
		expect(mocks.requireSession).not.toHaveBeenCalled();
	});

	it("refuses a part sent another way or without its review", async () => {
		for (const req of [
			request({ contentType: "multipart/form-data; boundary=x" }),
			request({ contentType: null }),
			request({ review: null }),
			request({ review: "not json" }),
			request({ review: encodeURIComponent(JSON.stringify({ purpose: "x" })) }),
			request({ offset: "-1" }),
		]) {
			const response = await POST(req, context());
			expect(response.status).toBe(400);
			expect((await response.json()).ok).toBe(false);
		}
		expect(mocks.appendLookupWorkbookUpload).not.toHaveBeenCalled();
	});

	it("answers a part the upload refuses as the review's choose-again sentence", async () => {
		mocks.appendLookupWorkbookUpload.mockRejectedValue(
			new LookupError("not_found", "Lookup resource was not found."),
		);
		const response = await POST(request(), context());
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			ok: false,
			message:
				"This workbook is no longer available for this review. You can reopen the review and choose the file again.",
		});
		expect(mocks.logError).not.toHaveBeenCalled();
	});

	it("answers a workbook over the Project's room in the store's words", async () => {
		const message =
			"This Project needs more storage for this change. You can free space or keep the source reference.";
		mocks.appendLookupWorkbookUpload.mockRejectedValue(
			new LookupError("storage_limit", message),
		);
		const response = await POST(request(), context());
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ ok: false, message });
	});

	it("answers a part the store could not save as a failure the browser resumes", async () => {
		// A dropped connection or a timed-out statement refuses nothing: the
		// same part sent again can land, so the answer is a 5xx, which the
		// browser half (`uploadSelectedLookupWorkbook.ts`) resumes.
		const transient = new Error("Connection terminated unexpectedly");
		mocks.appendLookupWorkbookUpload.mockRejectedValue(transient);
		const response = await POST(request(), context());
		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({
			ok: false,
			message:
				"Nova couldn't save this part of the workbook. You can try again.",
		});
		expect(mocks.logError).toHaveBeenCalledWith(
			"[lookup/workbook-upload] unhandled",
			transient,
		);
	});

	it("answers a part sent after the sign-in ended in Nova's words", async () => {
		mocks.requireSession.mockRejectedValue(
			new ApiError("Authentication required", 401),
		);
		const response = await POST(request(), context());
		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toEqual({
			ok: false,
			message:
				"You're signed out, so Nova stopped sending this workbook. You can reload the page to sign in again, then reopen the review and choose the file again.",
		});
		expect(mocks.appendLookupWorkbookUpload).not.toHaveBeenCalled();
	});

	it("finds nothing in a Project the person can't reach", async () => {
		mocks.resolveProjectAccess.mockRejectedValue(
			new AppAccessError("not_found"),
		);
		const response = await POST(request(), context());
		expect(response.status).toBe(404);
		expect(mocks.appendLookupWorkbookUpload).not.toHaveBeenCalled();
	});
});
