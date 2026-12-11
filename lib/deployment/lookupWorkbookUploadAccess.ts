import "server-only";

import { z } from "zod";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { LookupScope } from "@/lib/lookup/types";
import { assignedWorkbookUploadAccess } from "./assignedLookupPublishReview";
import { scopedSourceWorkbookUpload } from "./assignedSourceTransfer";
import { takeoverWorkbookUploadAccess } from "./managedData";
import {
	handBackWorkbookUploadAccess,
	sourceWorkbookInspectionAccess,
} from "./reviewSourceLookupWorkbook";

/**
 * The review a selected lookup workbook is uploaded for, and the access each
 * review grants to its upload. A Server Action begins an upload; its parts go
 * up as raw bytes to `app/api/projects/[projectId]/lookup/tables/[tableId]/
 * workbook-uploads/[uploadId]`, never as a `File` inside a Server Action
 * call, whose multipart body the edge WAF reads as header injection. Both
 * resolve the same review here, so a part is accepted only under the review
 * that began its upload.
 */

const reviewDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const lookupWorkbookUploadReviewSchema = z.discriminatedUnion(
	"purpose",
	[
		z.strictObject({ purpose: z.literal("publish"), review: z.uuid() }),
		z.strictObject({
			purpose: z.literal("inspect"),
			review: z.string().min(1).max(2048),
		}),
		z.strictObject({
			purpose: z.enum(["source", "takeover", "hand-back"]),
			review: z.string().min(1).max(2048),
			reviewDigest: reviewDigestSchema,
		}),
	],
);
export type LookupWorkbookUploadReview = z.infer<
	typeof lookupWorkbookUploadReviewSchema
>;

/** The person, Project and table an upload is made for. */
export interface LookupWorkbookUploader {
	readonly scope: LookupScope;
	readonly sessionId: string;
	readonly tableId: LookupTableId;
}

export function lookupWorkbookUploadAccess(
	{ scope, tableId, sessionId }: LookupWorkbookUploader,
	selection: LookupWorkbookUploadReview,
) {
	if (selection.purpose === "publish")
		return assignedWorkbookUploadAccess(
			scope,
			tableId,
			sessionId,
			selection.review,
		);
	const grant = { kind: "session", sessionId } as const;
	if (selection.purpose === "inspect")
		return sourceWorkbookInspectionAccess(
			{ scope, tableId, grant },
			selection.review,
		);
	if (selection.purpose === "hand-back")
		return handBackWorkbookUploadAccess(
			{ scope, tableId, grant },
			selection.review,
		);
	if (selection.purpose === "takeover")
		return takeoverWorkbookUploadAccess(
			scope,
			tableId,
			grant,
			selection.reviewDigest,
			selection.review,
		);
	return scopedSourceWorkbookUpload(
		{ scope, tableId, grant },
		"read",
		selection.review,
		selection.reviewDigest,
	);
}

/** The answer to a part or a review whose upload is gone or never matched. */
export const LOOKUP_WORKBOOK_UPLOAD_UNAVAILABLE =
	"This workbook is no longer available for this review. You can reopen the review and choose the file again.";
