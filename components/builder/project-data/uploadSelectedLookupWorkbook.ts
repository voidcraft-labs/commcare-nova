// components/builder/project-data/uploadSelectedLookupWorkbook.ts
//
// The browser half of uploading a lookup workbook chosen during a review. A
// Server Action begins the upload (plain JSON); each part then goes up as the
// raw body of a request to the workbook-upload route, never as a `File` in a
// Server Action call, whose multipart body the edge WAF reads as header
// injection (`lookupCsvClient.ts` sends CSV the same way). The actions that
// use the workbook name the upload's id.
//
// A part that fails to arrive resumes the same upload from the last part the
// server holds the next time the same file is sent under the same review:
// a request that never reached the server, an answer that is not the route's
// own (a gateway's error page), or the route's own server failure. A part the
// route refuses (an upload that expired, an offset or length that no longer
// matches, a review or a sign-in that ended) starts a fresh upload next time,
// since resuming it would be refused again. Resuming matters: every upload
// begun holds the whole file's size of the Project's lookup storage until it
// expires.

import { useMemo } from "react";
import {
	beginLookupWorkbookUploadAction,
	type LookupWorkbookUploadReview,
} from "@/lib/deployment/managedDataActions";
import { lookupWorkbookReviewHeader } from "@/lib/lookup/workbookUpload/limits";

interface LookupWorkbookUploadProgress {
	readonly id: string;
	readonly partBytes: number;
	readonly nextByte: number;
}

type Refusal = { readonly ok: false; readonly message: string };

/** A part that was not taken. `resumable` says whether the same upload can
 *  take it again: false only where the route itself refused the part. */
type PartRefusal = Refusal & { readonly resumable: boolean };

/** The two requests an upload makes. */
export interface LookupWorkbookUploadTransport {
	begin(
		review: LookupWorkbookUploadReview,
		size: number,
	): Promise<
		| { readonly ok: true; readonly id: string; readonly partBytes: number }
		| Refusal
	>;
	append(
		review: LookupWorkbookUploadReview,
		uploadId: string,
		offset: number,
		part: Blob,
	): Promise<{ readonly ok: true; readonly nextByte: number } | PartRefusal>;
}

export type SelectedWorkbookUpload =
	| { readonly ok: true; readonly uploadId: string }
	| Refusal;

const PART_NOT_SENT =
	"Nova couldn't send this workbook. You can check your connection and try again.";

/** Send one part to the workbook-upload route as raw bytes. Only the route's
 *  own refusal below a server failure ends the upload; anything else leaves
 *  it to resume. */
async function appendPart(
	projectId: string,
	tableId: string,
	review: LookupWorkbookUploadReview,
	uploadId: string,
	offset: number,
	part: Blob,
): Promise<{ readonly ok: true; readonly nextByte: number } | PartRefusal> {
	let response: Response;
	try {
		response = await fetch(
			`/api/projects/${encodeURIComponent(projectId)}/lookup/tables/${encodeURIComponent(tableId)}/workbook-uploads/${encodeURIComponent(uploadId)}?offset=${offset}`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/octet-stream",
					[lookupWorkbookReviewHeader]: encodeURIComponent(
						JSON.stringify(review),
					),
				},
				body: part,
			},
		);
	} catch {
		return { ok: false, message: PART_NOT_SENT, resumable: true };
	}
	let answer: unknown;
	try {
		answer = await response.json();
	} catch {
		answer = undefined;
	}
	const routeAnswer =
		typeof answer === "object" && answer !== null
			? (answer as { ok?: unknown; nextByte?: unknown; message?: unknown })
			: {};
	if (
		response.ok &&
		routeAnswer.ok === true &&
		typeof routeAnswer.nextByte === "number" &&
		Number.isSafeInteger(routeAnswer.nextByte)
	)
		return { ok: true, nextByte: routeAnswer.nextByte };
	const routeMessage =
		routeAnswer.ok === false && typeof routeAnswer.message === "string"
			? routeAnswer.message
			: undefined;
	if (routeMessage !== undefined && response.status < 500)
		return { ok: false, message: routeMessage, resumable: false };
	return {
		ok: false,
		message: routeMessage ?? PART_NOT_SENT,
		resumable: true,
	};
}

/** The transport a builder upload uses: the Server Action and the route. */
export function lookupWorkbookUploadTransport(
	projectId: string,
	tableId: string,
): LookupWorkbookUploadTransport {
	return {
		begin: (review, size) =>
			beginLookupWorkbookUploadAction(projectId, tableId, review, size),
		append: (review, uploadId, offset, part) =>
			appendPart(projectId, tableId, review, uploadId, offset, part),
	};
}

/**
 * Upload a chosen workbook under a review, resuming an upload a failed
 * request left unfinished for the same file and review. The caller keeps the
 * returned function for as long as it may be asked to send again.
 */
export function selectedWorkbookUploader(
	transport: LookupWorkbookUploadTransport,
): (
	review: LookupWorkbookUploadReview,
	file: Blob,
) => Promise<SelectedWorkbookUpload> {
	let pending: {
		readonly file: Blob;
		readonly key: string;
		progress: LookupWorkbookUploadProgress;
	} | null = null;
	return async (review, file) => {
		const key = JSON.stringify(review);
		if (pending?.file !== file || pending.key !== key) {
			const begin = await transport.begin(review, file.size);
			if (!begin.ok) return begin;
			pending = {
				file,
				key,
				progress: { id: begin.id, partBytes: begin.partBytes, nextByte: 0 },
			};
		}
		const held = pending;
		while (held.progress.nextByte < file.size) {
			const { id, partBytes, nextByte } = held.progress;
			const append = await transport.append(
				review,
				id,
				nextByte,
				file.slice(nextByte, nextByte + partBytes),
			);
			if (!append.ok) {
				// A part the route refused is refused again on resume: the next
				// attempt begins a fresh upload. Any other failure keeps this one.
				if (!append.resumable && pending === held) pending = null;
				return { ok: false, message: append.message };
			}
			held.progress = { ...held.progress, nextByte: append.nextByte };
		}
		return { ok: true, uploadId: held.progress.id };
	};
}

export function useSelectedWorkbookUpload(projectId: string, tableId: string) {
	return useMemo(
		() =>
			selectedWorkbookUploader(
				lookupWorkbookUploadTransport(projectId, tableId),
			),
		[projectId, tableId],
	);
}
