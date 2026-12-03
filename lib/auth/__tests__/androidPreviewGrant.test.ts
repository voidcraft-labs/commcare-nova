import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
	androidPreviewGrantScope,
	androidPreviewProjectKey,
	isAndroidPreviewHostRequest,
	mintAndroidPreviewGrant,
	PREVIEW_HOST_APP,
	PREVIEW_HOST_CHALLENGE,
	PREVIEW_HOST_PROJECT,
} from "../androidPreviewGrant";

it("uses the public HTTPS host even when Next serves an internal bind address", () => {
	const request = new Request("http://0.0.0.0:8080/api/android-preview/host", {
		headers: { Host: "commcare.app", Origin: "https://commcare.app" },
	});
	expect(isAndroidPreviewHostRequest(request.headers, true)).toBe(true);
	request.headers.set("Origin", "http://commcare.app");
	expect(isAndroidPreviewHostRequest(request.headers, true)).toBe(false);
});

it("allows native redemption without a browser origin and rejects cross-site form posts", () => {
	const headers = new Headers({ Host: "commcare.app" });
	expect(isAndroidPreviewHostRequest(headers, true)).toBe(false);
	expect(isAndroidPreviewHostRequest(headers, false)).toBe(true);
	headers.set("Origin", "null");
	expect(isAndroidPreviewHostRequest(headers, false)).toBe(false);
	headers.set("Origin", "https://docs.commcare.app");
	expect(isAndroidPreviewHostRequest(headers, false)).toBe(false);
	headers.delete("Origin");
	headers.set("Sec-Fetch-Site", "cross-site");
	expect(isAndroidPreviewHostRequest(headers, false)).toBe(false);
});

it("records the authorizing Project in the grant held by the device verifier", () => {
	const verifier = "A".repeat(43);
	const app = "d7506ec5-fade-402d-9d7a-24a0253f4718";
	const project = androidPreviewProjectKey("original-project");
	const token = mintAndroidPreviewGrant(
		new Headers({
			[PREVIEW_HOST_APP]: app,
			[PREVIEW_HOST_CHALLENGE]: createHash("sha256")
				.update(verifier)
				.digest("base64url"),
			[PREVIEW_HOST_PROJECT]: project,
		}),
	);
	expect(androidPreviewGrantScope(token, verifier)).toEqual({
		app,
		projectKey: project,
	});
	expect(androidPreviewGrantScope(token, "B".repeat(43))).toBeUndefined();
	expect(androidPreviewProjectKey("new-project")).not.toBe(project);
});
