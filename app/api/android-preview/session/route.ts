import { z } from "zod";
import { ApiError, handleApiError, readJsonBody } from "@/lib/apiError";
import {
	assertAndroidPreviewProject,
	requirePreviewApiSession,
} from "@/lib/auth/androidPreviewSession";
import {
	createAndroidPreviewCallout,
	readAndroidPreviewCallout,
	retireAndroidPreviewCallout,
} from "@/lib/db/androidPreviewCallouts";
import {
	AppAccessError,
	resolveAppScope,
	resolveAuthorizedAppSnapshot,
} from "@/lib/db/appAccess";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { declaredPlatforms, isCaptureFieldKind } from "@/lib/domain";
import {
	captureInstancePathMatchesTemplate,
	committedCapturePath,
} from "@/lib/domain/captureFormats";
import { uuidSchema } from "@/lib/domain/uuid";
import {
	ANDROID_COMPANION_BODY_LIMIT,
	type AndroidCompanionLaunch,
	androidCompanionFrame,
	androidCompanionLaunch,
} from "@/lib/preview/engine/androidCompanionProtocol";

import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";

const browserCommand = z.discriminatedUnion("operation", [
	androidCompanionFrame.extend({
		operation: z.literal("open"),
		owner: uuidSchema,
		request: androidCompanionLaunch,
	}),
	androidCompanionFrame.extend({
		operation: z.literal("read"),
		id: uuidSchema,
	}),
	androidCompanionFrame.extend({
		operation: z.literal("retire"),
		id: uuidSchema,
	}),
]);

function retainsCallout(
	doc: ReturnType<typeof hydratePersistedBlueprint>,
	owner: z.infer<typeof uuidSchema>,
	request: AndroidCompanionLaunch,
	frame: string,
): boolean {
	if (!declaredPlatforms(doc).includes("android")) return false;
	if (request.kind === "case-list") {
		const lookup = doc.modules[owner]?.caseListConfig?.deviceLookup;
		if (
			lookup?.action !== request.action ||
			!frame.startsWith(`list:${canonicalJsonDigest(lookup)}:`) ||
			lookup.responses.length !== request.responseKeys.length ||
			lookup.responses.some((key, index) => key !== request.responseKeys[index])
		)
			return false;
		const names = new Set(lookup.extras.map(({ name }) => name));
		return request.extras.every(([key]) => names.has(key));
	}
	const field = doc.fields[owner];
	const action = field?.kind === "text" ? field.androidApp : undefined;
	if (action?.kind !== "open-app" || action.action !== request.action)
		return false;
	const sent = new Set(action.send.map(({ name }) => name));
	const received = new Set(action.receive.map(({ name }) => name));
	const captures = new Set(
		action.receive.flatMap(({ name, question }) => {
			const destination = doc.fields[question];
			return destination !== undefined && isCaptureFieldKind(destination.kind)
				? [name]
				: [];
		}),
	);
	const captureScope = request.captureScope;
	if (captureScope) {
		let invokedFrame: unknown;
		try {
			invokedFrame = JSON.parse(frame);
		} catch {
			return false;
		}
		if (
			!Array.isArray(invokedFrame) ||
			invokedFrame[1] !== captureScope.entryKey
		)
			return false;
		for (const { name, fieldUuid, instancePath } of captureScope.targets) {
			if (
				!captures.has(name) ||
				!action.receive.some(
					(target) => target.name === name && target.question === fieldUuid,
				)
			)
				return false;
			const destination = committedCapturePath(doc, fieldUuid);
			if (
				!destination ||
				!captureInstancePathMatchesTemplate(
					instancePath,
					destination.instancePathTemplate,
				)
			)
				return false;
		}
	}
	return (
		request.extras.every(([key, value]) =>
			key === "odk_intent_data" && typeof value === "string"
				? true
				: sent.has(key) &&
					(key === "cc:compound_include"
						? typeof value === "boolean"
						: typeof value === "string"),
		) &&
		request.responseKeys.length === received.size &&
		request.responseKeys.every((key) => received.has(key)) &&
		request.captureKeys.length === captures.size &&
		request.captureKeys.every((key) => captures.has(key))
	);
}

const responseHeaders = { "Cache-Control": "no-store" };
const answer = (data: unknown) =>
	Response.json(data, { headers: responseHeaders });

export async function POST(request: Request): Promise<Response> {
	try {
		if (
			request.headers.get("content-type")?.split(";", 1)[0] !==
			"application/json"
		)
			throw new ApiError("This Preview request could not be read.", 400);
		const parsed = browserCommand.safeParse(
			await readJsonBody(request, ANDROID_COMPANION_BODY_LIMIT),
		);
		if (!parsed.success)
			throw new ApiError("This Preview request could not be read.", 400);
		const input = parsed.data;
		const session = await requirePreviewApiSession(request, input.appId);
		const audience = (projectId: string) => {
			assertAndroidPreviewProject(session, projectId);
			return {
				appId: input.appId,
				projectId,
				actorId: session.user.id,
				sessionId: session.session.id,
				previewRun: input.previewRun,
				frame: input.frame,
			};
		};
		if (input.operation === "open") {
			const auth = await resolveAuthorizedAppSnapshot(
				input.appId,
				session.user.id,
				"view",
			);
			const doc = hydratePersistedBlueprint(auth.app.blueprint);
			if (
				(input.request.kind === "form" &&
					input.request.captureScope &&
					!auth.canEdit) ||
				!retainsCallout(doc, input.owner, input.request, input.frame)
			)
				throw new ApiError(
					"This Android action changed. Open it again in Preview.",
					409,
				);
			return answer(
				await createAndroidPreviewCallout(
					audience(auth.projectId),
					input.request,
					input.owner,
				),
			);
		}
		const auth = await resolveAppScope(input.appId, session.user.id, "view");
		const caller = audience(auth.projectId);
		if (input.operation === "read")
			return answer(await readAndroidPreviewCallout(caller, input.id));
		await retireAndroidPreviewCallout(caller, input.id);
		return new Response(null, { status: 204, headers: responseHeaders });
	} catch (error) {
		if (error instanceof AppAccessError) return answer({ kind: "expired" });
		return handleApiError(
			error instanceof Error
				? error
				: new Error("Android Preview request failed."),
		);
	}
}
