import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "kysely";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import { ApiError } from "@/lib/apiError";
import type { Session } from "@/lib/auth";
import { getSession, requireSession } from "@/lib/auth-utils";
import { AppAccessError } from "@/lib/db/appAccess";
import { uuidSchema } from "@/lib/domain/uuid";
import {
	ANDROID_PREVIEW_COOKIE,
	ANDROID_PREVIEW_LOCAL_COOKIE,
	HOSTNAMES,
	isExplicitLocalHarnessHost,
	normalizeHost,
} from "@/lib/hostnames";
import { getAuthDb } from "./db";

const LIFETIME_SECONDS = 60 * 60 * 8;
const signedScope = z.strictObject({
	app: uuidSchema,
	project: z.string().min(1),
	session: z.string().min(1),
	expires: z.number().int(),
});
type Scope = z.infer<typeof signedScope>;
type PreviewSession = {
	readonly androidProjectId?: string;
	readonly session: Pick<Session["session"], "id">;
	readonly user: Pick<Session["user"], "id" | "email" | "name">;
};

function cookiesForHost(host: string | null) {
	const normalized = normalizeHost(host);
	if (normalized === HOSTNAMES.main) {
		return { name: ANDROID_PREVIEW_COOKIE, secure: true };
	}
	if (isExplicitLocalHarnessHost(normalized))
		return { name: ANDROID_PREVIEW_LOCAL_COOKIE, secure: false };
}

function mac(secret: string, payload: string): Buffer {
	return createHmac("sha256", secret)
		.update("nova/android-preview/v1\0")
		.update(payload)
		.digest();
}

/** A device gets only the ability to Preview the selected app. The cookie
 * contains no Better Auth token. Signing out there revokes this one too. */
export function androidPreviewSessionCookie(
	host: string | null,
	app: string,
	project: string,
	session: string,
): string | undefined {
	const target = cookiesForHost(host);
	const secret = process.env.BETTER_AUTH_SECRET;
	const appId = uuidSchema.safeParse(app);
	if (!target || !secret || !appId.success) return;
	const scope: Scope = {
		app: appId.data,
		project,
		session,
		expires: Math.floor(Date.now() / 1000) + LIFETIME_SECONDS,
	};
	const payload = Buffer.from(JSON.stringify(scope)).toString("base64url");
	const proof = mac(secret, payload).toString("base64url");
	return [
		`${target.name}=${payload}.${proof}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Strict",
		`Max-Age=${LIFETIME_SECONDS}`,
		...(target.secure ? ["Secure"] : []),
	].join("; ");
}

function verifyScope(value: string, secret: string): Scope | undefined {
	const [payload, encodedProof, extra] = value.split(".");
	if (!payload || !encodedProof || extra !== undefined) return;
	const proof = Buffer.from(encodedProof, "base64url");
	const expected = mac(secret, payload);
	if (proof.length !== expected.length || !timingSafeEqual(proof, expected))
		return;
	const parsed = signedScope.safeParse(
		JSON.parse(Buffer.from(payload, "base64url").toString()),
	);
	if (parsed.success && parsed.data.expires > Math.floor(Date.now() / 1000)) {
		return parsed.data;
	}
}

/** Used only by Android Preview pages and app-qualified worker actions. Each
 * caller still resolves current Project membership for the requested operation. */
export async function getAndroidPreviewSession(app?: string): Promise<
	| (PreviewSession & {
			readonly appId: string;
			readonly androidProjectId: string;
	  })
	| null
> {
	const target = cookiesForHost((await headers()).get("host"));
	const secret = process.env.BETTER_AUTH_SECRET;
	if (!target || !secret) return null;
	const cookie = (await cookies()).get(target.name);
	if (!cookie?.value) return null;
	const scope = verifyScope(cookie.value, secret);
	if (!scope || (app !== undefined && scope.app !== app)) return null;
	const db = await getAuthDb();
	const result = await sql<PreviewSession["user"]>`
		SELECT u.id, u.email, u.name
		FROM public.auth_session AS s
		JOIN public.auth_user AS u ON u.id = s."userId"
		WHERE s.id = ${scope.session}
			AND s."impersonatedBy" IS NULL
			AND s."expiresAt" > clock_timestamp()
			AND (u.banned IS DISTINCT FROM true OR u."banExpires" < clock_timestamp())
	`.execute(db);
	const [user] = result.rows;
	return user
		? {
				appId: scope.app,
				androidProjectId: scope.project,
				session: { id: scope.session },
				user,
			}
		: null;
}

export function assertAndroidPreviewProject(
	session: {
		readonly user: PreviewSession["user"];
		readonly androidProjectId?: string;
	},
	projectId: string,
): void {
	if (
		session.androidProjectId !== undefined &&
		session.androidProjectId !== projectId
	)
		throw new AppAccessError("not_found");
}

export async function getPreviewSession(
	app: string,
): Promise<PreviewSession | null> {
	return (await getSession()) ?? getAndroidPreviewSession(app);
}

export async function requirePreviewApiSession(
	req: Request,
	app: string,
): Promise<PreviewSession> {
	try {
		return await requireSession(req);
	} catch (error) {
		if (!(error instanceof ApiError) || error.status !== 401) throw error;
		const preview = await getAndroidPreviewSession(app);
		if (!preview) throw error;
		return preview;
	}
}
