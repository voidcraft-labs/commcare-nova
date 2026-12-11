/**
 * Contract: a workbook chosen during a review goes up part by part, each part
 * as the raw body of a request to the workbook-upload route, never inside a
 * Server Action call (whose multipart body the edge WAF reads as header
 * injection). A part that never arrived, met a gateway's error page or the
 * route's own server failure resumes the same upload, since each begun upload
 * holds the whole file's share of the Project's lookup storage until it
 * expires; a part the route refused starts a fresh upload on the next
 * attempt, since resuming it would only be refused again.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { LookupWorkbookUploadReview } from "@/lib/deployment/managedDataActions";
import { lookupWorkbookReviewHeader } from "@/lib/lookup/workbookUpload/limits";
import {
	type LookupWorkbookUploadTransport,
	lookupWorkbookUploadTransport,
	selectedWorkbookUploader,
} from "../uploadSelectedLookupWorkbook";

vi.mock("@/lib/deployment/managedDataActions", () => ({
	beginLookupWorkbookUploadAction: vi.fn(),
}));

const REVIEW: LookupWorkbookUploadReview = {
	purpose: "inspect",
	review: "review-token",
};
const REFUSED = { ok: false as const, message: "refused" };
const FAILED = { ok: false as const, message: "failed" };
const UPLOAD_ID = "6f1c2b9e-8a3d-4c5e-9f00-1a2b3c4d5e6f";

/** A transport over an in-memory server: each begin opens a new upload, and
 *  `answers` decides each append in turn. */
function fakeServer(
	answers: readonly ("accept" | "refuse" | "fail" | "throw")[],
): LookupWorkbookUploadTransport & {
	readonly begun: string[];
	readonly appended: { id: string; offset: number; size: number }[];
} {
	const begun: string[] = [];
	const appended: { id: string; offset: number; size: number }[] = [];
	let turn = 0;
	return {
		begun,
		appended,
		begin: async () => {
			const id = `upload-${begun.length + 1}`;
			begun.push(id);
			return { ok: true, id, partBytes: 4 };
		},
		append: async (_review, id, offset, part) => {
			const answer = answers[turn++] ?? "accept";
			if (answer === "throw") throw new TypeError("Failed to fetch");
			if (answer === "refuse") return { ...REFUSED, resumable: false };
			if (answer === "fail") return { ...FAILED, resumable: true };
			appended.push({ id, offset, size: part.size });
			return { ok: true, nextByte: offset + part.size };
		},
	};
}

describe("uploading a chosen lookup workbook", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("sends every part of one upload in order", async () => {
		const server = fakeServer([]);
		const upload = selectedWorkbookUploader(server);
		const file = new Blob(["0123456789"]);
		await expect(upload(REVIEW, file)).resolves.toEqual({
			ok: true,
			uploadId: "upload-1",
		});
		expect(server.appended).toEqual([
			{ id: "upload-1", offset: 0, size: 4 },
			{ id: "upload-1", offset: 4, size: 4 },
			{ id: "upload-1", offset: 8, size: 2 },
		]);
	});

	it("resumes the same upload after a part that never arrived", async () => {
		const server = fakeServer(["accept", "throw"]);
		const upload = selectedWorkbookUploader(server);
		const file = new Blob(["0123456789"]);
		await expect(upload(REVIEW, file)).rejects.toThrow("Failed to fetch");
		await expect(upload(REVIEW, file)).resolves.toEqual({
			ok: true,
			uploadId: "upload-1",
		});
		expect(server.begun).toEqual(["upload-1"]);
		expect(server.appended.map(({ offset }) => offset)).toEqual([0, 4, 8]);
	});

	it("resumes the same upload after a part that failed on the way", async () => {
		const server = fakeServer(["accept", "fail"]);
		const upload = selectedWorkbookUploader(server);
		const file = new Blob(["0123456789"]);
		await expect(upload(REVIEW, file)).resolves.toEqual(FAILED);
		await expect(upload(REVIEW, file)).resolves.toEqual({
			ok: true,
			uploadId: "upload-1",
		});
		expect(server.begun).toEqual(["upload-1"]);
		expect(server.appended.map(({ offset }) => offset)).toEqual([0, 4, 8]);
	});

	it("begins a fresh upload after a part the server refused", async () => {
		const server = fakeServer(["accept", "refuse"]);
		const upload = selectedWorkbookUploader(server);
		const file = new Blob(["0123456789"]);
		await expect(upload(REVIEW, file)).resolves.toEqual(REFUSED);
		await expect(upload(REVIEW, file)).resolves.toEqual({
			ok: true,
			uploadId: "upload-2",
		});
		expect(server.begun).toEqual(["upload-1", "upload-2"]);
		expect(
			server.appended
				.filter(({ id }) => id === "upload-2")
				.map((p) => p.offset),
		).toEqual([0, 4, 8]);
	});

	it("begins a fresh upload for another file or another review", async () => {
		const server = fakeServer([]);
		const upload = selectedWorkbookUploader(server);
		const file = new Blob(["0123"]);
		await upload(REVIEW, file);
		await upload(REVIEW, new Blob(["0123"]));
		await upload({ purpose: "inspect", review: "another-review" }, file);
		expect(server.begun).toEqual(["upload-1", "upload-2", "upload-3"]);
	});

	it("sends a part as raw bytes to the upload route, with its review in a header", async () => {
		const requests: { url: string; init: RequestInit }[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init: RequestInit) => {
				requests.push({ url, init });
				return Response.json({ ok: true, nextByte: 4 });
			}),
		);
		const part = new Blob(["0123"]);
		await expect(
			lookupWorkbookUploadTransport("project/1", "table-1").append(
				REVIEW,
				"6f1c2b9e-8a3d-4c5e-9f00-1a2b3c4d5e6f",
				0,
				part,
			),
		).resolves.toEqual({ ok: true, nextByte: 4 });
		expect(requests).toHaveLength(1);
		const [{ url, init }] = requests;
		expect(url).toBe(
			"/api/projects/project%2F1/lookup/tables/table-1/workbook-uploads/6f1c2b9e-8a3d-4c5e-9f00-1a2b3c4d5e6f?offset=0",
		);
		expect(init.method).toBe("POST");
		expect(init.body).toBe(part);
		expect(init.body).not.toBeInstanceOf(FormData);
		const headers = new Headers(init.headers);
		expect(headers.get("content-type")).toBe("application/octet-stream");
		expect(
			JSON.parse(
				decodeURIComponent(headers.get(lookupWorkbookReviewHeader) ?? ""),
			),
		).toEqual(REVIEW);
	});

	const NOT_SENT =
		"Nova couldn't send this workbook. You can check your connection and try again.";
	const SERVER_FAILED =
		"Nova couldn't save this part of the workbook. You can try again.";
	const SIGNED_OUT = "You're signed out.";

	it.each([
		[
			"a gateway's error page",
			() => new Response("<html>Bad gateway</html>", { status: 502 }),
			{ message: NOT_SENT, resumable: true },
		],
		[
			"a page that is not the route's",
			() => new Response("<html>Not found</html>", { status: 404 }),
			{ message: NOT_SENT, resumable: true },
		],
		[
			"the route's own server failure",
			() =>
				Response.json({ ok: false, message: SERVER_FAILED }, { status: 500 }),
			{ message: SERVER_FAILED, resumable: true },
		],
		[
			"the route's refusal of the part",
			() => Response.json({ ok: false, message: "refused" }),
			{ message: "refused", resumable: false },
		],
		[
			"the route's answer to a sign-in that ended",
			() => Response.json({ ok: false, message: SIGNED_OUT }, { status: 401 }),
			{ message: SIGNED_OUT, resumable: false },
		],
	])("reads %s as the upload it leaves", async (_, respond, expected) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => respond()),
		);
		await expect(
			lookupWorkbookUploadTransport("p", "t").append(
				REVIEW,
				UPLOAD_ID,
				0,
				new Blob(["0"]),
			),
		).resolves.toEqual({ ok: false, ...expected });
	});

	it("reads a request that never reached the server as one to resume", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("Failed to fetch");
			}),
		);
		await expect(
			lookupWorkbookUploadTransport("p", "t").append(
				REVIEW,
				UPLOAD_ID,
				0,
				new Blob(["0"]),
			),
		).resolves.toEqual({ ok: false, message: NOT_SENT, resumable: true });
	});
});
