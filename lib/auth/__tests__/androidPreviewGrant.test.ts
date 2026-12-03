import { expect, it } from "vitest";
import { isAndroidPreviewHostRequest } from "../androidPreviewGrant";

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
	headers.set("origin", "null");
	headers.set("sec-fetch-site", "none");
	expect(isAndroidPreviewHostRequest(headers, true)).toBe(false);
	expect(isAndroidPreviewHostRequest(headers, false)).toBe(true);
	headers.set("sec-fetch-site", "cross-site");
	expect(isAndroidPreviewHostRequest(headers, false)).toBe(false);
	headers.delete("origin");
	headers.delete("sec-fetch-site");
	headers.set("Origin", "null");
	expect(isAndroidPreviewHostRequest(headers, false)).toBe(false);
	headers.set("Origin", "https://docs.commcare.app");
	expect(isAndroidPreviewHostRequest(headers, false)).toBe(false);
	headers.delete("Origin");
	headers.set("Sec-Fetch-Site", "cross-site");
	expect(isAndroidPreviewHostRequest(headers, false)).toBe(false);
});
