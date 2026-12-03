/**
 * POST /api/apps/[id]/attachments: initiate a form attachment upload.
 *
 * The worker-capture twin of `/api/media/upload`, and deliberately a
 * separate lane: a file a worker attaches while filling in a form is
 * data, not an authoring asset, so it never enters `media_assets`.
 *
 * Same three-step shape as the media lane, for the same reason, the
 * bytes must not travel through Cloud Run:
 *
 *   1. this route validates the request and returns a signed PUT URL,
 *   2. the browser PUTs the bytes straight to GCS,
 *   3. `[attachmentId]/confirm` verifies the object exists and flips the
 *      row to `staged`, at which point the form answer may name it.
 *
 * The route lives under `/api/apps/[id]/` rather than a new top-level
 * segment on purpose. `lib/hostnames.ts`'s allowlist matching is
 * segment-anchored and already carries `/api/apps`, so nesting here needs
 * no allowlist entry: the single most common deploy-time surprise in this
 * repo, sidestepped rather than worked around.
 *
 * There is no content-hash dedup, unlike the media lane. Two workers who
 * attach identical bytes have made two independent observations with
 * independent lifecycles; sharing one object would let one submission's
 * cleanup destroy another's evidence.
 */

import { type NextRequest, NextResponse } from "next/server";
import { ApiError, handleApiError, readJsonBody } from "@/lib/apiError";
import { requirePreviewApiSession } from "@/lib/auth/androidPreviewSession";
import { FormAttachmentWriteRejectedError } from "@/lib/db/formAttachments";
import {
	ATTACHMENT_METADATA_MAX_BYTES,
	attachmentInitiationSchema,
	initiateFormAttachmentUpload,
} from "@/lib/storage/formAttachmentUpload";

export async function POST(
	req: NextRequest,
	{ params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
	try {
		const { id: appId } = await params;
		const session = await requirePreviewApiSession(req, appId);
		const body = await readJsonBody(req, ATTACHMENT_METADATA_MAX_BYTES);
		if (body === null) throw new ApiError("Invalid JSON body", 400);
		const parsed = attachmentInitiationSchema.safeParse(body);
		if (!parsed.success) {
			throw new ApiError("Invalid attachment request", 400);
		}
		return NextResponse.json(
			await initiateFormAttachmentUpload(
				appId,
				session.user.id,
				parsed.data,
				req.signal,
				session.androidProjectId,
			),
		);
	} catch (err) {
		if (err instanceof FormAttachmentWriteRejectedError) {
			return handleApiError(new ApiError(err.message, 409));
		}
		return handleApiError(
			err instanceof Error
				? err
				: new ApiError("Attachment initiate failed", 500),
		);
	}
}
