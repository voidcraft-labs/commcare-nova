import { z } from "zod";
import {
	ApiError,
	handleApiError,
	readBodyBytes,
	readJsonBody,
} from "@/lib/apiError";
import {
	androidPreviewCaptureBelongsToCallout,
	claimAndroidPreviewCallout,
	completeAndroidPreviewCallout,
	readAndroidPreviewCaptureAuthority,
	registerAndroidPreviewCaptureUpload,
} from "@/lib/db/androidPreviewCallouts";
import { loadFormAttachmentForEdit } from "@/lib/db/formAttachments";
import {
	ANDROID_COMPANION_BODY_LIMIT,
	androidCompanionCaptureTarget,
	androidCompanionResult,
	androidCompanionSecret,
} from "@/lib/preview/engine/androidCompanionProtocol";

import {
	attachmentInitiationSchema,
	confirmFormAttachmentUpload,
	initiateFormAttachmentUpload,
} from "@/lib/storage/formAttachmentUpload";

import { uploadAssetBytes } from "@/lib/storage/media";

const bodySchema = z.discriminatedUnion("operation", [
	z.strictObject({ operation: z.literal("claim") }),
	z.strictObject({
		operation: z.literal("prepare-upload"),
		target: androidCompanionCaptureTarget,
		file: attachmentInitiationSchema.pick({
			filename: true,
			sizeBytes: true,
			contentType: true,
		}),
	}),
	z.strictObject({
		operation: z.literal("confirm-upload"),
		attachmentId: z.uuid(),
	}),
	z.strictObject({
		operation: z.literal("reply"),
		result: androidCompanionResult,
	}),
]);
const cache = { "Cache-Control": "no-store" };
const expired = () =>
	Response.json({ kind: "expired" }, { status: 410, headers: cache });

function replyCredential(request: Request): string | undefined {
	const authorization = request.headers.get("authorization");
	return androidCompanionSecret.safeParse(
		authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined,
	).data;
}

/** Android receives one capability through its verified App Link. Only
 * the device uses this endpoint. It receives no browser session cookie,
 * app credentials or permission to query records. */
export async function POST(request: Request): Promise<Response> {
	try {
		const credential = replyCredential(request);
		if (!credential) return expired();
		const body = bodySchema.safeParse(
			await readJsonBody(request, ANDROID_COMPANION_BODY_LIMIT),
		);
		if (!body.success)
			throw new ApiError("This Android response could not be read.", 400);
		if (body.data.operation === "claim") {
			const claimed = await claimAndroidPreviewCallout(credential);
			return claimed === undefined
				? expired()
				: Response.json(claimed, { headers: cache });
		}
		if (body.data.operation === "prepare-upload") {
			const { target, file } = body.data;
			const authority = await readAndroidPreviewCaptureAuthority(credential);
			if (
				!authority?.scope.targets.some(
					(candidate) =>
						candidate.name === target.name &&
						candidate.fieldUuid === target.fieldUuid &&
						candidate.instancePath === target.instancePath,
				)
			)
				return expired();
			const upload = await initiateFormAttachmentUpload(
				authority.appId,
				authority.actorId,
				{
					...file,
					entryKey: authority.scope.entryKey,
					fieldUuid: target.fieldUuid,
					instancePath: target.instancePath,
					platform: "android",
				},
				request.signal,
				authority.projectId,
			);
			if (
				!(await registerAndroidPreviewCaptureUpload(
					credential,
					upload.attachmentId,
					target,
				))
			)
				return expired();
			const binding =
				process.env.NODE_ENV === "development"
					? {
							...upload,
							uploadUrl: `/api/android-preview/device?attachmentId=${encodeURIComponent(upload.attachmentId)}`,
							uploadHeaders: { Authorization: `Bearer ${credential}` },
						}
					: upload;
			return Response.json(binding, { headers: cache });
		}
		if (body.data.operation === "confirm-upload") {
			const authority = await readAndroidPreviewCaptureAuthority(credential);
			if (
				!authority ||
				!(await androidPreviewCaptureBelongsToCallout(
					authority.id,
					body.data.attachmentId,
				))
			)
				return expired();
			const result = await confirmFormAttachmentUpload(
				authority.appId,
				authority.projectId,
				authority.actorId,
				body.data.attachmentId,
			);
			const { ok: _ok, ...attachment } = result;
			return Response.json(attachment, { headers: cache });
		}
		return (await completeAndroidPreviewCallout(credential, body.data.result))
			? new Response(null, { status: 204, headers: cache })
			: expired();
	} catch (error) {
		return handleApiError(
			error instanceof Error ? error : new Error("Android callout failed."),
		);
	}
}

/** Development has no signed GCS URL. The same upload scope authorizes the
 * local relay and it always uses the pending row's own key and byte count. */
export async function PUT(request: Request): Promise<Response> {
	try {
		if (process.env.NODE_ENV !== "development")
			return new Response(null, { status: 404 });
		const reply = replyCredential(request);
		const attachmentId = z
			.uuid()
			.safeParse(new URL(request.url).searchParams.get("attachmentId")).data;
		if (!reply || !attachmentId) return expired();
		const authority = await readAndroidPreviewCaptureAuthority(reply);
		if (
			!authority ||
			!(await androidPreviewCaptureBelongsToCallout(authority.id, attachmentId))
		)
			return expired();
		const attachment = await loadFormAttachmentForEdit({
			attachmentId,
			actorUserId: authority.actorId,
			expectedAppId: authority.appId,
			expectedProjectId: authority.projectId,
		});
		if (
			attachment?.status !== "pending" ||
			attachment.contentType !== request.headers.get("content-type")
		)
			return expired();
		const bytes = await readBodyBytes(request, attachment.sizeBytes);
		if (bytes.byteLength !== attachment.sizeBytes)
			throw new ApiError("The Android file did not finish uploading.", 400);
		await uploadAssetBytes({
			gcsObjectKey: attachment.gcsObjectKey,
			bytes: Buffer.from(bytes),
			contentType: attachment.contentType,
			ifAbsent: true,
		});
		return new Response(null, { status: 204, headers: cache });
	} catch (error) {
		return handleApiError(
			error instanceof Error ? error : new Error("Android capture failed."),
		);
	}
}
