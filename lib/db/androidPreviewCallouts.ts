import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { z } from "zod";
import type { Uuid } from "@/lib/domain/uuid";
import {
	type AndroidCompanionFrame,
	type AndroidCompanionLaunch,
	type AndroidCompanionResult,
	androidCompanionCaptureScope,
	type androidCompanionCaptureTarget,
	androidCompanionLaunch,
	androidCompanionResult,
} from "@/lib/preview/engine/androidCompanionProtocol";
import { getAppDb } from "./pg";

export interface AndroidCalloutAudience extends AndroidCompanionFrame {
	readonly projectId: string;
	readonly actorId: string;
	readonly sessionId: string;
}

/** Proof of possession for one native action. The two device credentials
 * are independent and stored only as digests. Neither goes into the
 * Android Intent sent to the external application. */
const token = () => randomBytes(32).toString("base64url");
const digest = (value: string) =>
	createHash("sha256").update(value, "ascii").digest("hex");

const liveAppAndSession = sql`EXISTS (
	SELECT 1 FROM public.apps AS app
	JOIN public.auth_member AS member ON member."organizationId" = app.project_id
	JOIN public.auth_session AS session ON session."userId" = member."userId"
	JOIN public.auth_user AS actor ON actor.id = COALESCE(session."impersonatedBy", member."userId")
	WHERE app.id = callout.app_id AND app.project_id = callout.project_id
		AND app.deleted_at IS NULL AND member."userId" = callout.actor_id
		AND session.id = callout.session_id AND session."expiresAt" > clock_timestamp()
		AND (actor.banned IS DISTINCT FROM TRUE OR actor."banExpires" < clock_timestamp())
)`;

export async function createAndroidPreviewCallout(
	audience: AndroidCalloutAudience,
	request: AndroidCompanionLaunch,
	owner: Uuid,
): Promise<{ readonly id: string; readonly claim: string }> {
	const db = await getAppDb();
	await reclaimExpiredAndroidPreviewCallouts();
	const id = randomUUID();
	const claim = token();
	await sql`INSERT INTO public.android_preview_callouts
		(id, app_id, project_id, actor_id, session_id, preview_run, frame, owner_uuid, launch_kind, launch_digest, request, response_keys, capture_scope)
	VALUES (${id}::uuid, ${audience.appId}, ${audience.projectId}, ${audience.actorId},
		${audience.sessionId}, ${audience.previewRun}::uuid, ${audience.frame}, ${owner}::uuid, ${request.kind},
		${digest(claim)}, ${JSON.stringify(request)}::jsonb, ${request.responseKeys}::text[],
		${JSON.stringify(request.kind === "form" ? (request.captureScope ?? null) : null)}::jsonb)`.execute(
		db,
	);
	return { id, claim };
}

export async function claimAndroidPreviewCallout(
	claim: string,
): Promise<
	| { readonly request: AndroidCompanionLaunch; readonly reply: string }
	| undefined
> {
	const db = await getAppDb();
	const reply = token();
	// RETURNING obtains the locked payload before clearing it in this same
	// statement. A competing device never receives the launch arguments.
	const result = await sql<{ request: unknown }>`
		WITH launch AS (
			SELECT id, request FROM public.android_preview_callouts AS callout
			WHERE launch_digest = ${digest(claim)} AND expires_at > clock_timestamp()
				AND ${liveAppAndSession}
			FOR UPDATE
		)
		UPDATE public.android_preview_callouts AS callout
		SET launch_digest = NULL, return_digest = ${digest(reply)}, request = NULL
		FROM launch WHERE callout.id = launch.id AND callout.launch_digest = ${digest(claim)}
		RETURNING launch.request`.execute(db);
	const row = result.rows[0];
	return row === undefined
		? undefined
		: { reply, request: androidCompanionLaunch.parse(row.request) };
}

type CaptureTarget = z.infer<typeof androidCompanionCaptureTarget>;

export async function readAndroidPreviewCaptureAuthority(reply: string) {
	const db = await getAppDb();
	const result = await sql<{
		id: string;
		appId: string;
		projectId: string;
		actorId: string;
		scope: unknown;
	}>`
		SELECT id, app_id AS "appId", project_id AS "projectId", actor_id AS "actorId", capture_scope AS scope
		FROM public.android_preview_callouts AS callout
		WHERE return_digest = ${digest(reply)} AND expires_at > clock_timestamp()
			AND ${liveAppAndSession}`.execute(db);
	const row = result.rows[0];
	const scope = androidCompanionCaptureScope.safeParse(row?.scope);
	return row && scope.success ? { ...row, scope: scope.data } : undefined;
}

export async function registerAndroidPreviewCaptureUpload(
	reply: string,
	attachmentId: string,
	target: CaptureTarget,
): Promise<boolean> {
	const db = await getAppDb();
	const inserted = await sql<{ attachment_id: string }>`
		INSERT INTO public.android_preview_callout_uploads
			(callout_id, attachment_id, name, field_uuid, instance_path)
		SELECT id, ${attachmentId}, ${target.name}, ${target.fieldUuid}, ${target.instancePath}
		FROM public.android_preview_callouts AS callout
		WHERE return_digest = ${digest(reply)} AND expires_at > clock_timestamp()
			AND capture_scope -> 'targets' @> ${JSON.stringify([target])}::jsonb
			AND EXISTS (
				SELECT 1 FROM public.form_attachments AS attachment
				WHERE attachment.attachment_id = ${attachmentId}
					AND attachment.app_id = callout.app_id
					AND attachment.project_id = callout.project_id
					AND attachment.created_by = callout.actor_id
					AND attachment.entry_key = callout.capture_scope ->> 'entryKey'
					AND attachment.field_uuid = ${target.fieldUuid}
					AND attachment.instance_path = ${target.instancePath}
					AND attachment.status = 'pending'
			)
			AND ${liveAppAndSession}
		RETURNING attachment_id`.execute(db);
	return inserted.rows.length === 1;
}

export async function androidPreviewCaptureBelongsToCallout(
	calloutId: string,
	attachmentId: string,
): Promise<boolean> {
	const db = await getAppDb();
	const row = await sql<{ attachment_id: string }>`
		SELECT attachment_id FROM public.android_preview_callout_uploads
		WHERE callout_id = ${calloutId}::uuid AND attachment_id = ${attachmentId}
	`.execute(db);
	return row.rows.length === 1;
}

export async function completeAndroidPreviewCallout(
	reply: string,
	result: AndroidCompanionResult,
): Promise<boolean> {
	const db = await getAppDb();
	const named =
		result.kind === "form"
			? [...(result.extras ?? []), ...(result.bundle ?? [])]
			: [];
	const responseKeys = [
		...named.map(({ name }) => name),
		...(result.kind === "form"
			? (result.identity?.writes ?? []).flatMap((write) =>
					write.kind === "named" ? [write.name] : [],
				)
			: []),
		...(result.kind === "case-list"
			? (result.extras ?? []).map(([name]) => name)
			: []),
	];
	const captures = named.flatMap(({ name, captures }) =>
		(captures ?? []).map((capture) => ({ ...capture, responseName: name })),
	);
	const updated = await sql<{ id: string }>`
		UPDATE public.android_preview_callouts AS callout
		SET return_digest = NULL, result = ${JSON.stringify(result)}::jsonb,
			expires_at = CASE WHEN ${result.kind === "case-list" && result.matches !== undefined && !Object.hasOwn(result, "primary")}
				THEN clock_timestamp() + interval '24 hours' ELSE expires_at END
		WHERE return_digest = ${digest(reply)} AND expires_at > clock_timestamp()
			AND (${result.kind} = 'unavailable' OR ${result.kind} = launch_kind)
			AND ${responseKeys}::text[] <@ response_keys
			AND NOT EXISTS (
				SELECT 1 FROM jsonb_array_elements(${JSON.stringify(captures)}::jsonb) AS capture
				WHERE NOT EXISTS (
					SELECT 1 FROM public.android_preview_callout_uploads AS upload
					JOIN public.form_attachments AS file ON file.attachment_id = upload.attachment_id
					WHERE upload.callout_id = callout.id
						AND upload.attachment_id = capture -> 'attachment' ->> 'attachmentId'
						AND upload.name = capture ->> 'name'
						AND upload.name = capture ->> 'responseName'
						AND upload.field_uuid = (capture ->> 'fieldUuid')::uuid
						AND upload.instance_path = capture ->> 'instancePath'
						AND file.status = 'staged'
						AND file.app_id = callout.app_id
						AND file.project_id = callout.project_id
						AND file.created_by = callout.actor_id
						AND file.entry_key = callout.capture_scope ->> 'entryKey'
						AND file.field_uuid = upload.field_uuid
						AND file.instance_path = upload.instance_path
						AND file.expires_at > clock_timestamp()
						AND file.attachment_name = capture -> 'attachment' ->> 'attachmentName'
						AND file.original_filename = capture -> 'attachment' ->> 'originalFilename'
						AND file.size_bytes = (capture -> 'attachment' ->> 'sizeBytes')::bigint
				)
			)
			AND ${liveAppAndSession}
		RETURNING id`.execute(db);
	return updated.rows.length === 1;
}

export async function readAndroidPreviewCallout(
	audience: AndroidCalloutAudience,
	id: string,
	owner?: Uuid,
): Promise<
	| { readonly kind: "pending" }
	| { readonly kind: "ready"; readonly result: AndroidCompanionResult }
	| { readonly kind: "expired" }
> {
	const db = await getAppDb();
	const result = await sql<{ result: unknown }>`
		SELECT result FROM public.android_preview_callouts AS callout
		WHERE id = ${id}::uuid AND app_id = ${audience.appId}
			AND project_id = ${audience.projectId} AND actor_id = ${audience.actorId}
			AND session_id = ${audience.sessionId} AND preview_run = ${audience.previewRun}::uuid
			AND frame = ${audience.frame} AND expires_at > clock_timestamp()
			AND (${owner ?? null}::uuid IS NULL OR owner_uuid = ${owner ?? null}::uuid)
			AND ${liveAppAndSession}`.execute(db);
	const row = result.rows[0];
	if (!row) return { kind: "expired" };
	if (row.result === null) return { kind: "pending" };
	return { kind: "ready", result: androidCompanionResult.parse(row.result) };
}

export async function retireAndroidPreviewCallout(
	audience: AndroidCalloutAudience,
	id: string,
): Promise<void> {
	const db = await getAppDb();
	await sql`DELETE FROM public.android_preview_callouts
		WHERE id = ${id}::uuid AND app_id = ${audience.appId}
			AND project_id = ${audience.projectId} AND actor_id = ${audience.actorId}
			AND session_id = ${audience.sessionId} AND preview_run = ${audience.previewRun}::uuid
			AND frame = ${audience.frame}`.execute(db);
}

export async function reclaimExpiredAndroidPreviewCallouts(): Promise<number> {
	const db = await getAppDb();
	const result = await sql<{ retired: number }>`
		SELECT public.nova_reclaim_expired_android_callouts() AS retired`.execute(
		db,
	);
	return result.rows[0]?.retired ?? 0;
}
