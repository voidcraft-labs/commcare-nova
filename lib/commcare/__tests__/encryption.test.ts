/**
 * A KMS call that cannot authenticate fails its caller, and only its caller.
 *
 * The generated KMS client starts every call by initializing its service stub
 * and rethrows that initialization's failure from a detached `.catch`, which
 * no caller can observe: the process sees an unhandled rejection beside the
 * caller's own error. `encryption.ts` awaits the initialization first, so a
 * credential failure rejects the call it belongs to and nothing else. The
 * credentials here name a file that does not exist, so the real client fails
 * to authenticate before it reaches the network; Vitest fails the file on any
 * unhandled rejection.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const saved = {
	credentials: process.env.GOOGLE_APPLICATION_CREDENTIALS,
	project: process.env.GOOGLE_CLOUD_PROJECT,
};

function restore(name: string, value: string | undefined) {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

describe("KMS calls without usable credentials", () => {
	beforeAll(() => {
		process.env.GOOGLE_APPLICATION_CREDENTIALS =
			"/nonexistent/nova-encryption-test-credentials.json";
		process.env.GOOGLE_CLOUD_PROJECT = "nova-encryption-test";
	});
	afterAll(() => {
		restore("GOOGLE_APPLICATION_CREDENTIALS", saved.credentials);
		restore("GOOGLE_CLOUD_PROJECT", saved.project);
	});

	it("reject the decrypt and the encrypt that asked, leaving no rejection unhandled", async () => {
		const { decrypt, encrypt } = await import("../encryption");
		await expect(decrypt("Y2lwaGVy")).rejects.toThrow();
		await expect(encrypt("api-key")).rejects.toThrow();
		/* A detached rejection surfaces after the microtasks that settle the
		 * caller's; a macrotask turn lets it reach the process before the
		 * file ends. */
		await new Promise<void>((resolve) => setImmediate(resolve));
	});
});
