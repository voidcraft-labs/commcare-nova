// components/builder/project-data/uploadSelectedLookupWorkbook.ts
//
// The browser half of uploading a lookup workbook chosen during a review. A
// Server Action begins the upload (plain JSON); each part then goes up as the
// raw body of a request to the workbook-upload route, never as a `File` in a
// Server Action call, whose multipart body the edge WAF reads as header
// injection (`lookupCsvClient.ts` sends CSV the same way). The actions that
// use the workbook name the upload's id.
//
// A part that fails to arrive (a thrown network error) resumes the same
// upload from the last part the server holds the next time the same file is
// sent under the same review. A part the server refuses (an upload that
// expired, an offset or length that no longer matches) starts a fresh upload
// next time, since resuming it would be refused again.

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
	): Promise<{ readonly ok: true; readonly nextByte: number } | Refusal>;
}

export type SelectedWorkbookUpload =
	| { readonly ok: true; readonly uploadId: string }
	| Refusal;

const PART_NOT_SENT =
	"Nova couldn't send this workbook. You can check your connection and try again.";

/** Send one part to the workbook-upload route as raw bytes. A request that
 *  never reaches the server throws, so the upload can resume. */
async function appendPart(
	projectId: string,
	tableId: string,
	review: LookupWorkbookUploadReview,
	uploadId: string,
	offset: number,
	part: Blob,
): Promise<{ readonly ok: true; readonly nextByte: number } | Refusal> {
	const response = await fetch(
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
	try {
		const answer = (await response.json()) as
			| { ok: true; nextByte: number }
			| Refusal;
		return answer.ok === true &&
			typeof answer.nextByte === "number" &&
			Number.isSafeInteger(answer.nextByte)
			? { ok: true, nextByte: answer.nextByte }
			: answer.ok === false && typeof answer.message === "string"
				? { ok: false, message: answer.message }
				: { ok: false, message: PART_NOT_SENT };
	} catch {
		return { ok: false, message: PART_NOT_SENT };
	}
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
 * Upload a chosen workbook under a review, resuming an upload a thrown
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
				// A refused part is refused again on resume: the next attempt
				// begins a fresh upload.
				if (pending === held) pending = null;
				return append;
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
