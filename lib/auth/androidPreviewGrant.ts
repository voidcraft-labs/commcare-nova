import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { uuidSchema } from "@/lib/domain/uuid";
import {
	HOSTNAMES,
	isExplicitLocalHarnessHost,
	normalizeHost,
} from "@/lib/hostnames";

const proofKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const PREVIEW_HOST_CHALLENGE = "x-nova-preview-host-challenge";
export const PREVIEW_HOST_PROJECT = "x-nova-preview-host-project";
export const PREVIEW_HOST_APP = "x-nova-preview-host-app";

export const androidPreviewAuthorization = z.strictObject({
	app: uuidSchema,
	challenge: proofKey,
});

export function mintAndroidPreviewGrant(
	headers: Headers | null | undefined,
): string {
	const { app, challenge } = androidPreviewAuthorization.parse({
		app: headers?.get(PREVIEW_HOST_APP),
		challenge: headers?.get(PREVIEW_HOST_CHALLENGE),
	});
	const project = proofKey.parse(headers?.get(PREVIEW_HOST_PROJECT));
	return [app, challenge, project, randomBytes(32).toString("base64url")].join(
		".",
	);
}

/** The host creates the proof key before opening the browser. A copied
 * authorization link cannot give another app a session without that key. */
export function androidPreviewProjectKey(projectId: string): string {
	return createHash("sha256").update(projectId).digest("base64url");
}

export function androidPreviewGrantScope(
	token: string,
	verifier: string,
): { app: string; projectKey: string } | undefined {
	if (!proofKey.safeParse(verifier).success) return;
	const pieces = token.split(".");
	if (pieces.length !== 4) return;
	const [app, challenge, projectKey, nonce] = pieces;
	if (
		!uuidSchema.safeParse(app).success ||
		!proofKey.safeParse(challenge).success ||
		!proofKey.safeParse(projectKey).success ||
		!proofKey.safeParse(nonce).success
	)
		return;
	const expected = createHash("sha256")
		.update(verifier, "ascii")
		.digest("base64url");
	if (timingSafeEqual(Buffer.from(challenge), Buffer.from(expected)))
		return { app, projectKey };
}

/** Check the browser-facing origin. Cloud Run's Request URL is internal to Next. */
export function isAndroidPreviewHostRequest(
	headers: Headers,
	needsOrigin: boolean,
): boolean {
	const site = headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin" && site !== "none") return false;
	const host = normalizeHost(headers.get("host"));
	const expected =
		host === HOSTNAMES.main
			? `https://${HOSTNAMES.main}`
			: isExplicitLocalHarnessHost(host)
				? `http://${host}`
				: undefined;
	if (expected === undefined) return false;
	const origin = headers.get("origin");
	return origin === expected || (!needsOrigin && origin === null);
}
