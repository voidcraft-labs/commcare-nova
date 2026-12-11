import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { GoogleAuth, PassThroughClient } from "google-auth-library";
import { expect, it, vi } from "vitest";

// Keep the real Storage transport, including its retry predicate, upload
// buffering, generation selection and error decoration. Storage 9 still asks GoogleAuth for a
// client with an emulator host. Keep local credentials out of the test.
async function withBucket(
	respond: RequestListener,
	run: (storage: typeof import("../media")) => Promise<void>,
) {
	const server = createServer(respond);
	const client = vi
		.spyOn(GoogleAuth.prototype, "getClient")
		.mockResolvedValue(new PassThroughClient());
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("No HTTP port");
		vi.stubEnv("STORAGE_EMULATOR_HOST", `http://127.0.0.1:${address.port}`);
		vi.stubEnv(
			"GOOGLE_APPLICATION_CREDENTIALS",
			"/nonexistent/nova-storage-test.json",
		);
		vi.stubEnv("GOOGLE_CLOUD_PROJECT", "storage-test");
		vi.stubEnv("NOVA_MEDIA_BUCKET", "storage-test");
		vi.resetModules();
		await run(await import("../media"));
	} finally {
		client.mockRestore();
		vi.unstubAllEnvs();
		if (server.listening) {
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
		}
	}
}

it("distinguishes missing export bytes, denied access and replay of a create-only upload", async () => {
	await withBucket(
		(req, res) => {
			req.resume();
			const url = new URL(req.url ?? "/", "http://localhost");
			res.setHeader("Content-Type", "application/json");
			if (
				req.method === "POST" &&
				url.searchParams.get("ifGenerationMatch") === "0"
			) {
				res
					.writeHead(412)
					.end(JSON.stringify({ error: { message: "Already exists" } }));
			} else if (url.pathname.endsWith("/part")) {
				if (
					url.searchParams.get("alt") === "media" &&
					url.searchParams.get("generation") === "17"
				) {
					res.setHeader("Content-Type", "application/octet-stream");
					res.end("abc");
				} else {
					res.end(
						JSON.stringify({
							size: "3",
							generation: "17",
							metadata: { novaDigest: "digest" },
						}),
					);
				}
			} else {
				res
					.writeHead(url.pathname.endsWith("/missing") ? 404 : 403)
					.end(JSON.stringify({ error: { message: "Unavailable" } }));
			}
		},
		async ({ exportPartGeneration, storeExportPart }) => {
			await expect(exportPartGeneration("missing")).resolves.toBeNull();
			await expect(exportPartGeneration("private")).rejects.toMatchObject({
				status: 403,
			});
			await expect(
				storeExportPart("part", Buffer.from("abc"), "digest"),
			).resolves.toBe("17");
			await expect(
				storeExportPart("part", Buffer.from("xyz"), "digest"),
			).rejects.toThrow("different bytes");
		},
	);
});

it("stops at three retries when the bucket stays unavailable", async () => {
	let calls = 0;
	await withBucket(
		(req, res) => {
			req.resume();
			// A fifth request gets a terminal answer so an unbounded SDK retry
			// loop fails this test immediately and cannot outlive the server.
			res.writeHead(++calls <= 4 ? 503 : 403).end();
		},
		async ({ exportPartGeneration }) => {
			await expect(exportPartGeneration("part")).rejects.toMatchObject({
				status: 503,
			});
			expect(calls).toBe(4);
		},
	);
});

it("stages large HQ media as bounded create-only chunks and verifies the final generation", async () => {
	const ranges: string[] = [];
	const sizes: number[] = [];
	// CRC32C of 1 MiB + 100 bytes of ASCII A.
	const metadata = { size: "1048676", generation: "17", crc32c: "w8NQUA==" };
	await withBucket(
		(req, res) => {
			req.resume();
			const url = new URL(req.url ?? "/", "http://localhost");
			if (
				req.method === "POST" &&
				url.searchParams.get("uploadType") === "resumable" &&
				url.searchParams.get("ifGenerationMatch") === "0"
			) {
				res
					.writeHead(200, {
						location: `http://${req.headers.host}/session?upload_id=1`,
					})
					.end();
				return;
			}
			if (req.method === "PUT") {
				ranges.push(String(req.headers["content-range"]));
				let received = 0;
				req.on("data", (chunk: Buffer) => {
					received += chunk.byteLength;
				});
				req.once("end", () => {
					sizes.push(received);
					if (ranges.length === 1) {
						res.writeHead(308, { range: "bytes=0-1048575" }).end();
					} else {
						res
							.writeHead(200, { "Content-Type": "application/json" })
							.end(JSON.stringify(metadata));
					}
				});
				return;
			}
			if (req.method !== "GET") {
				res.writeHead(400).end();
				return;
			}
			res
				.writeHead(200, { "Content-Type": "application/json" })
				.end(JSON.stringify(metadata));
		},
		async ({ openStagedAssetWrite }) => {
			const gcsObjectKey = "pending/project/audio";
			const write = openStagedAssetWrite({
				gcsObjectKey,
				contentType: "audio/mpeg",
				timeoutMs: 5000,
			});
			try {
				for (let i = 0; i < 16; i++) await write.write(Buffer.alloc(65536, 65));
				await write.write(Buffer.alloc(100, 65));
				await expect(write.finish()).resolves.toEqual({
					gcsObjectKey,
					generation: "17",
					checksum: metadata.crc32c,
				});
				expect(sizes).toEqual([1048576, 100]);
				expect(ranges).toEqual([
					"bytes 0-1048575/*",
					"bytes 1048576-1048675/1048676",
				]);
			} finally {
				await write.abort();
			}
		},
	);
});
