import "server-only";
import { z } from "zod";
import { ApiError } from "@/lib/apiError";
import { resolveAuthorizedAppSnapshot } from "@/lib/db/appAccess";
import {
	compensatePendingFormAttachmentInitiation,
	confirmFormAttachment,
	createPendingFormAttachment,
	loadFormAttachmentForEdit,
} from "@/lib/db/formAttachments";
import { isCaptureFieldKind, uuidSchema } from "@/lib/domain";
import {
	CAPTURE_EXTENSIONS_BY_KIND,
	CAPTURE_LIMITS,
	captureContentType,
	captureExtensionFor,
	captureFamilyExtensionFor,
	captureInstancePathMatchesTemplate,
	captureMimeFamilyFor,
	committedCapturePath,
	isCaptureMimeFamilyKind,
	MAX_CAPTURE_BYTES_ON_ANY_PLATFORM,
} from "@/lib/domain/captureFormats";
import {
	declaredPlatforms,
	inPlatform,
	PLATFORMS,
} from "@/lib/domain/platforms";
import { log } from "@/lib/logger";
import {
	createSignedUploadUrl,
	deleteAssetGeneration,
	getStoredObjectMetadata,
} from "@/lib/storage/media";

export const attachmentInitiationSchema = z.strictObject({
	/** One form entry: the attachment-attempt scope. Client-minted per
	 *  `activateForm`, and only ever a selector within the caller's own
	 *  rows, never authority. */
	entryKey: z.uuid(),
	/** The capture question this answers. Its kind is read from the
	 *  committed blueprint, never taken from the request. */
	fieldUuid: uuidSchema,
	/** Concrete engine path, so a replace targets one repeat instance. */
	instancePath: z.string().min(1).max(1024),
	filename: z.string().min(1).max(255),
	sizeBytes: z.number().int().positive(),
	/** The platform Preview is playing, whose limits and acceptance apply.
	 *  Checked against the committed blueprint's declaration. */
	platform: z.enum(PLATFORMS),
	/** The browser's `File.type`: a MIME type and subtype, or `""` for a file
	 *  the browser cannot type. Read only where Android admits by MIME
	 *  family, so nothing else reaches the stored row or the signed PUT. */
	contentType: z.union([
		z.literal(""),
		z
			.string()
			.max(255)
			.regex(/^[a-z]+\/[a-z0-9.+-]+$/i),
	]),
});

/** Metadata only: two uuids, a path, a filename, a number. 4 KB is
 *  generous and keeps a large body from being buffered and parsed before
 *  the schema rejects it. */
export const ATTACHMENT_METADATA_MAX_BYTES = 4 * 1024;

async function whileRequestIsActive<T>(
	signal: AbortSignal,
	operation: () => Promise<T>,
): Promise<T> {
	signal.throwIfAborted();
	const boundaryClosed = Symbol("request activity boundary closed");
	let rejectAbort!: (reason: unknown) => void;
	let closeAbort!: () => void;
	const aborted = new Promise<typeof boundaryClosed>((resolve, reject) => {
		rejectAbort = reject;
		closeAbort = () => resolve(boundaryClosed);
	});
	const onAbort = () =>
		rejectAbort(signal.reason ?? new DOMException("Aborted", "AbortError"));
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();
	try {
		// Create the external operation only after the initial abort proof, then
		// install a losing-rejection observer before yielding. In particular, an
		// already-aborted request must not create a signer promise at all, and a
		// signer that rejects after the abort race is still observed.
		const running = operation();
		void running.catch(() => undefined);
		const result = await Promise.race([running, aborted]);
		if (result === boundaryClosed) {
			throw new Error(
				"Request activity boundary closed before signing settled.",
			);
		}
		return result;
	} finally {
		closeAbort();
		signal.removeEventListener("abort", onAbort);
	}
}

/** Apply the same capture validation and pending-row compensation for
 * browser uploads and files returned by the installed Android app. */
export async function initiateFormAttachmentUpload(
	appId: string,
	actorUserId: string,
	input: z.infer<typeof attachmentInitiationSchema>,
	signal: AbortSignal,
	androidProjectId?: string,
) {
	const {
		entryKey,
		fieldUuid,
		instancePath,
		filename,
		sizeBytes,
		platform,
		contentType: fileType,
	} = input;

	// Attaching is a data write, so it needs `edit`. The snapshot is the
	// documented one-authorized-read path and gives the Project plus the
	// committed blueprint together, so the field's kind and the tenant
	// come from the same serial winner.
	const snapshot = await resolveAuthorizedAppSnapshot(
		appId,
		actorUserId,
		"edit",
	);
	if (androidProjectId !== undefined && androidProjectId !== snapshot.projectId)
		throw new ApiError("App not found", 404);
	const field = snapshot.app.blueprint.fields[fieldUuid];
	const committedPath = committedCapturePath(snapshot.app.blueprint, fieldUuid);
	if (field === undefined || !isCaptureFieldKind(field.kind)) {
		// Collapsed with "no such field" deliberately: which uuids exist in
		// an app is not something a caller should be able to enumerate by
		// the shape of a rejection.
		throw new ApiError(
			"That question doesn't take an attachment. Attach files only to photo, audio, video, signature, or file questions.",
			400,
		);
	}
	if (
		committedPath === undefined ||
		!captureInstancePathMatchesTemplate(
			instancePath,
			committedPath.instancePathTemplate,
		)
	) {
		throw new ApiError(
			"That attachment path is not a live instance of the selected capture question. Reload the form and try again.",
			400,
		);
	}

	if (!declaredPlatforms(snapshot.app.blueprint).includes(platform)) {
		throw new ApiError(
			"This app doesn't run on that platform. You can reload the form and try again.",
			400,
		);
	}
	const limits = CAPTURE_LIMITS[platform];
	if (sizeBytes > limits.maxBytes) {
		throw new ApiError(
			`That file is larger than the ${Math.floor(limits.maxBytes / 1_000_000)} MB limit CommCare accepts for one attachment ${inPlatform(platform)}. You can attach a smaller file.`,
			400,
		);
	}

	// What the DEVICE would accept for this exact kind, so the preview
	// cannot stage a file a real worker could never have picked. Android's
	// image, sound and video widgets take any file of their MIME family
	// (HQ's receiver takes any image, audio or video attachment); Web Apps,
	// and a signature or document question on both platforms, check the
	// kind's extension list (`entries.js::FileEntry`).
	const kind = field.kind;
	const article = /^[aeiou]/u.test(kind) ? "An" : "A";
	let extension: string;
	let contentType: string;
	if (limits.acceptance === "mime-family" && isCaptureMimeFamilyKind(kind)) {
		if (captureMimeFamilyFor(kind, fileType) === undefined) {
			throw new ApiError(
				`${article} ${kind} question accepts ${kind} files, so you can attach one of those instead.`,
				400,
			);
		}
		extension = captureFamilyExtensionFor(kind, filename);
		contentType = fileType;
	} else {
		const listed = captureExtensionFor(kind, filename);
		if (listed === undefined) {
			throw new ApiError(
				`${article} ${kind} question accepts ${CAPTURE_EXTENSIONS_BY_KIND[kind].join(", ")}, so you can attach one of those instead.`,
				400,
			);
		}
		extension = listed;
		contentType = captureContentType(listed);
	}

	const { attachmentId, attachmentName, objectKey } =
		await createPendingFormAttachment({
			appId,
			projectId: snapshot.projectId,
			expectedAppMutationSeq: snapshot.baseSeq,
			createdBy: actorUserId,
			entryKey,
			fieldUuid,
			instancePath,
			originalFilename: filename,
			extension,
			contentType,
			sizeBytes,
		});

	let upload: Awaited<ReturnType<typeof createSignedUploadUrl>>;
	try {
		// The row commits before URL signing. Bind that external gap to
		// request liveness so a browser disconnect promptly runs the same
		// exact pending-row compensation as a signing failure.
		upload = await whileRequestIsActive(signal, () =>
			createSignedUploadUrl({
				gcsObjectKey: objectKey,
				contentType,
				minBytes: sizeBytes,
				maxBytes: sizeBytes,
			}),
		);
		signal.throwIfAborted();
	} catch (signingError) {
		try {
			const compensated = await compensatePendingFormAttachmentInitiation({
				attachmentId,
				attachmentName,
				appId,
				projectId: snapshot.projectId,
				createdBy: actorUserId,
				entryKey,
				fieldUuid,
				instancePath,
				objectKey,
			});
			if (!compensated) {
				log.warn(
					"[attachments] initiate compensation lost its pending-row CAS; expiry sweep remains the fallback",
					{
						attachmentId,
						appId,
						projectId: snapshot.projectId,
					},
				);
			}
		} catch (err) {
			// Preserve the signing failure as the request result. The bounded
			// compensation is hygiene; the row's expiry and scheduled sweep are
			// the durable fallback if Postgres is unavailable or contended.
			log.warn(
				"[attachments] initiate compensation failed; expiry sweep remains the fallback",
				{
					err,
					attachmentId,
					appId,
					projectId: snapshot.projectId,
				},
			);
		}
		throw signingError;
	}

	return {
		attachmentId,
		attachmentName,
		uploadUrl: upload.url,
		uploadContentType: contentType,
		uploadHeaders: upload.requiredHeaders,
	};
}

export async function confirmFormAttachmentUpload(
	appId: string,
	projectId: string,
	actorUserId: string,
	attachmentId: string,
) {
	// Read, then measure, then flip: in that order. The row's own key is
	// the authority on where the bytes went, never a client-supplied
	// path; and measuring first is what lets the flip record the REAL
	// size in one write. Flipping first and correcting after would either
	// hold the transaction open across a GCS round trip or leave a
	// placeholder that the idempotent retry path declines to overwrite.
	const existing = await loadFormAttachmentForEdit({
		attachmentId,
		actorUserId: actorUserId,
		expectedAppId: appId,
		expectedProjectId: projectId,
	});
	if (existing === null) throw new ApiError("Attachment not found", 404);

	const stored = await getStoredObjectMetadata(existing.gcsObjectKey);
	if (stored === null) {
		throw new ApiError(
			"The file didn't finish uploading. Attach it again.",
			409,
		);
	}
	if (
		stored.size > MAX_CAPTURE_BYTES_ON_ANY_PLATFORM ||
		stored.size !== existing.sizeBytes ||
		stored.contentType !== existing.contentType
	) {
		// Unreachable through the signed URL's byte-range binding, which
		// GCS enforces at the storage boundary. Kept as a fail-closed
		// backstop rather than an assumption.
		await deleteAssetGeneration(existing.gcsObjectKey, stored.generation).catch(
			(err: unknown) => {
				log.warn("[attachments] mismatched upload cleanup failed", { err });
			},
		);
		throw new ApiError(
			"The uploaded file does not match the file selected by the form. Attach it again.",
			400,
		);
	}

	const confirmed = await confirmFormAttachment({
		attachmentId,
		actorUserId: actorUserId,
		expectedAppId: appId,
		expectedProjectId: projectId,
		sizeBytes: stored.size,
		objectGeneration: stored.generation,
		objectChecksum: stored.checksum,
	});
	if (confirmed.kind === "not_found") {
		throw new ApiError("Attachment not found", 404);
	}

	return {
		ok: true,
		attachmentId: confirmed.attachment.attachmentId,
		attachmentName: confirmed.attachment.attachmentName,
		originalFilename: confirmed.attachment.originalFilename,
		sizeBytes: stored.size,
	};
}
