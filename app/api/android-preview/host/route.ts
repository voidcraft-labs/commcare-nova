import { z } from "zod";
import {
	ApiError,
	handleApiError,
	readBodyBytes,
	readJsonBody,
} from "@/lib/apiError";
import { getAuth } from "@/lib/auth";
import {
	androidPreviewAuthorization,
	androidPreviewGrantScope,
	androidPreviewProjectKey,
	isAndroidPreviewHostRequest,
	PREVIEW_HOST_APP,
	PREVIEW_HOST_CHALLENGE,
	PREVIEW_HOST_PROJECT,
} from "@/lib/auth/androidPreviewGrant";
import { androidPreviewSessionCookie } from "@/lib/auth/androidPreviewSession";
import { requireSession } from "@/lib/auth-utils";
import { isUserActive } from "@/lib/db/api-keys";
import { resolveAppScope } from "@/lib/db/appAccess";

const BODY_LIMIT = 256;
const privateResponse = {
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
};
const inactive = "Open Android Preview from Nova to connect this device.";
const verifiedSession = z.object({
	user: z.object({ id: z.string() }),
	session: z.object({
		id: z.string().min(1),
		impersonatedBy: z.string().nullish(),
	}),
});

/** The browser can authorize the installed host. The host proves possession
 * of its original key before it receives its own app-bound session. */
export async function POST(request: Request): Promise<Response> {
	try {
		switch (request.headers.get("content-type")?.split(";", 1)[0]) {
			case "application/json": {
				if (!isAndroidPreviewHostRequest(request.headers, true))
					throw new ApiError(inactive, 403);
				const session = await requireSession(request);
				if (
					session.session.impersonatedBy ||
					!(await isUserActive(session.user.id))
				)
					throw new ApiError(inactive, 403);
				const command = androidPreviewAuthorization.safeParse(
					await readJsonBody(request, BODY_LIMIT),
				);
				if (!command.success) throw new ApiError(inactive, 400);
				const { app, challenge } = command.data;
				const { projectId } = await resolveAppScope(app, session.user.id);
				const auth = await getAuth();
				const headers = new Headers(request.headers);
				headers.set(PREVIEW_HOST_APP, app);
				headers.set(PREVIEW_HOST_PROJECT, androidPreviewProjectKey(projectId));
				headers.set(PREVIEW_HOST_CHALLENGE, challenge);
				const grant = await auth.api.generateOneTimeToken({ headers });
				return Response.json(grant, { headers: privateResponse });
			}
			case "application/x-www-form-urlencoded": {
				if (!isAndroidPreviewHostRequest(request.headers, false))
					throw new ApiError(inactive, 403);
				const bytes = await readBodyBytes(request, BODY_LIMIT);
				const form = new URLSearchParams(new TextDecoder().decode(bytes));
				const token = form.get("token") ?? "";
				const grant = androidPreviewGrantScope(
					token,
					form.get("verifier") ?? "",
				);
				if (!grant) throw new ApiError(inactive, 401);
				const { app } = grant;
				const auth = await getAuth();
				const verified = await auth.api.verifyOneTimeToken({
					body: { token },
					asResponse: true,
				});
				if (!verified.ok) throw new ApiError(inactive, 401);
				const session = verifiedSession.safeParse(await verified.json());
				if (!session.success || session.data.session.impersonatedBy)
					throw new ApiError(inactive, 403);
				const { id } = session.data.user;
				if (!(await isUserActive(id))) throw new ApiError(inactive, 403);
				const { projectId } = await resolveAppScope(app, id);
				if (grant.projectKey !== androidPreviewProjectKey(projectId))
					throw new ApiError(inactive, 403);
				const responseHeaders = new Headers({
					...privateResponse,
					Location: `/build/${app}`,
				});
				const cookie = androidPreviewSessionCookie(
					request.headers.get("host"),
					app,
					projectId,
					session.data.session.id,
				);
				if (!cookie) throw new ApiError(inactive, 403);
				responseHeaders.append("Set-Cookie", cookie);
				return new Response(null, { headers: responseHeaders, status: 303 });
			}
			default:
				throw new ApiError(inactive, 400);
		}
	} catch (error) {
		const response = handleApiError(error as Error);
		for (const [name, value] of Object.entries(privateResponse))
			response.headers.set(name, value);
		return response;
	}
}
