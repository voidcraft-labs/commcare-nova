import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
	ApiError,
	declaredBodyTooLarge,
	isClientAbort,
	readBodyBytes,
} from "@/lib/apiError";
import { requireSession } from "@/lib/auth-utils";
import { AppAccessError, resolveProjectAccess } from "@/lib/db/appAccess";
import {
	LOOKUP_WORKBOOK_UPLOAD_UNAVAILABLE,
	lookupWorkbookUploadAccess,
	lookupWorkbookUploadReviewSchema,
} from "@/lib/deployment/lookupWorkbookUploadAccess";
import { lookupTableIdSchema } from "@/lib/domain/lookupIds";
import { log } from "@/lib/logger";
import { LookupError } from "@/lib/lookup/errors";
import {
	lookupWorkbookPartBytes,
	lookupWorkbookReviewHeader,
} from "@/lib/lookup/workbookUpload/limits";
import { appendLookupWorkbookUpload } from "@/lib/lookup/workbookUpload/store";

/**
 * One part of a lookup workbook a person chose during a review, sent as the
 * raw request body (`application/octet-stream`) at its byte offset. The
 * review it was chosen under travels URI-encoded in the
 * `lookupWorkbookReviewHeader` header, so its token stays out of request
 * URLs. This is
 * a route rather than a Server Action because a `File` argument makes React
 * send the call as `multipart/form-data`, whose part headers the edge WAF
 * reads as header injection (`components/builder/project-data/
 * lookupCsvClient.ts` sends CSV replacement the same way). A Server Action
 * (`beginLookupWorkbookUploadAction`) begins the upload; the actions that use
 * the workbook name the upload's id.
 */

interface RouteContext {
	params: Promise<{ projectId: string; tableId: string; uploadId: string }>;
}

const requestSchema = z.strictObject({
	projectId: z.string().trim().min(1).max(255),
	tableId: lookupTableIdSchema,
	uploadId: z.uuid(),
	offset: z.coerce.number().int().nonnegative(),
	review: lookupWorkbookUploadReviewSchema,
});

type PartAnswer =
	| { readonly ok: true; readonly nextByte: number }
	| { readonly ok: false; readonly message: string };

function answer(body: PartAnswer, status = 200) {
	return NextResponse.json(body, { status });
}

const unavailable = (status = 200) =>
	answer({ ok: false, message: LOOKUP_WORKBOOK_UPLOAD_UNAVAILABLE }, status);

/** The answer to a part sent after the person's sign-in ended. The upload
 *  and its review belong to the session that began them, so signing in again
 *  starts both afresh. */
const LOOKUP_WORKBOOK_SIGNED_OUT =
	"You're signed out, so Nova stopped sending this workbook. You can reload the page to sign in again, then reopen the review and choose the file again.";

function reviewHeader(req: NextRequest): unknown {
	const raw = req.headers.get(lookupWorkbookReviewHeader);
	if (raw === null) return undefined;
	try {
		return JSON.parse(decodeURIComponent(raw));
	} catch {
		return undefined;
	}
}

export async function POST(req: NextRequest, context: RouteContext) {
	if (declaredBodyTooLarge(req, lookupWorkbookPartBytes))
		return unavailable(413);
	try {
		const session = await requireSession(req);
		const parsed = requestSchema.safeParse({
			...(await context.params),
			offset: req.nextUrl.searchParams.get("offset"),
			review: reviewHeader(req),
		});
		const contentType = req.headers.get("content-type")?.trim().toLowerCase();
		if (!parsed.success || contentType !== "application/octet-stream")
			return unavailable(400);
		const { projectId, tableId, uploadId, offset, review } = parsed.data;
		const access = await resolveProjectAccess(
			session.user.id,
			projectId,
			"view",
		);
		const bytes = await readBodyBytes(req, lookupWorkbookPartBytes);
		if (bytes.byteLength < 1) return unavailable(400);
		try {
			const { nextByte } = await appendLookupWorkbookUpload(
				lookupWorkbookUploadAccess(
					{
						scope: {
							projectId: access.projectId,
							actorId: session.user.id,
							role: access.role,
						},
						sessionId: session.session.id,
						tableId,
					},
					review,
				),
				uploadId,
				offset,
				Buffer.from(bytes),
			);
			return answer({ ok: true, nextByte });
		} catch (error) {
			// The store refuses a part with a `LookupError`: an upload that
			// expired or was never this review's, an offset or a length that
			// does not match, access the person no longer has (each read as the
			// review's "choose the file again"), or a workbook over the
			// Project's room (said in its own words). Sending the part again is
			// refused again. Anything else is a failure to save the part,
			// answered below as a 5xx the browser resumes.
			if (error instanceof LookupError)
				return error.code === "storage_limit"
					? answer({ ok: false, message: error.message })
					: unavailable();
			throw error;
		}
	} catch (error) {
		if (error instanceof AppAccessError) return unavailable(404);
		if (error instanceof ApiError)
			return error.status === 401
				? answer({ ok: false, message: LOOKUP_WORKBOOK_SIGNED_OUT }, 401)
				: unavailable(error.status);
		if (isClientAbort(error)) return unavailable(499);
		log.error("[lookup/workbook-upload] unhandled", error);
		return answer(
			{
				ok: false,
				message:
					"Nova couldn't save this part of the workbook. You can try again.",
			},
			500,
		);
	}
}
