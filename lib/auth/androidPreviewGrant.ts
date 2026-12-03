import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { uuidSchema } from "@/lib/domain/uuid";

const proofKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const PREVIEW_HOST_CHALLENGE = "x-nova-preview-host-challenge";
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
	return [app, challenge, randomBytes(32).toString("base64url")].join(".");
}

/** The host creates the proof key before opening the browser. A copied
 * authorization link cannot give another app a session without that key. */
export function androidPreviewGrantApp(
	token: string,
	verifier: string,
): string | undefined {
	if (!proofKey.safeParse(verifier).success) return;
	const pieces = token.split(".");
	if (pieces.length !== 3) return;
	const [app, challenge, nonce] = pieces;
	if (
		!uuidSchema.safeParse(app).success ||
		!proofKey.safeParse(challenge).success ||
		!proofKey.safeParse(nonce).success
	)
		return;
	const expected = createHash("sha256")
		.update(verifier, "ascii")
		.digest("base64url");
	if (timingSafeEqual(Buffer.from(challenge), Buffer.from(expected)))
		return app;
}
