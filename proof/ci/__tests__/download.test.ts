// The reporting and store consumers read artifact-named directories. Exercise
// zero, one and many results through the downloader and real destination files.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadNamed } from "../download.mjs";
import { ArtifactService } from "./artifactService";
import { Scripts } from "./scripts";

function serving<T extends { name: string }>(artifacts: readonly T[]) {
	return async (name: string) => {
		const artifact = artifacts.find((artifact) => artifact.name === name);
		if (artifact) return { artifact };
		throw Object.assign(new Error(`Missing ${name}`), {
			name: "ArtifactNotFoundError",
		});
	};
}

let directory: string;
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "proof-download-"));
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

it.each([0, 1, 2])(
	"keeps artifact identity for %i matching artifacts",
	async (count) => {
		const artifacts = Array.from({ length: count }, (_, id) => ({
			id,
			name: `proof-store-lane${id}-1`,
			digest: `digest-${id}`,
		}));
		const service = {
			getArtifact: serving(artifacts),
			downloadArtifact: vi.fn(
				async (id: number, options: { path: string; expectedHash: string }) => {
					expect(options.expectedHash).toBe(`digest-${id}`);
					await writeFile(join(options.path, "entry"), `${id}`);
					return { digestMismatch: false };
				},
			),
		};
		await downloadNamed(service, {
			names: [...artifacts.map((artifact) => artifact.name), "unpublished"],
			allowMissing: true,
			directory,
		});
		expect(service.downloadArtifact).toHaveBeenCalledTimes(count);
		for (const artifact of artifacts) {
			expect(
				await readFile(join(directory, artifact.name, "entry"), "utf8"),
			).toBe(`${artifact.id}`);
		}
	},
);

it("refuses corrupt downloaded evidence", async () => {
	await expect(
		downloadNamed(
			{
				getArtifact: serving([
					{ id: 1, name: "proof-store-lane-1", digest: "digest" },
				]),
				downloadArtifact: async () => ({ digestMismatch: true }),
			},
			{ names: ["proof-store-lane-1"], directory },
		),
	).rejects.toThrow("downloads failed");
});

it.each(["digest", "transport"])(
	"hides partial %s failures from store and report consumers",
	async (failure) => {
		const name = "proof-store-lane-1";
		const service = {
			getArtifact: serving([{ id: 1, name, digest: "digest" }]),
			downloadArtifact: async (_id: number, options: { path: string }) => {
				await writeFile(join(options.path, "valid-looking-entry"), "{}");
				if (failure === "transport") throw new Error("Disconnected");
				return { digestMismatch: true };
			},
		};
		await expect(
			downloadNamed(service, {
				names: [name],
				directory,
			}),
		).rejects.toThrow();
		await expect(
			readFile(join(directory, name, "valid-looking-entry")),
		).rejects.toMatchObject({ code: "ENOENT" });
	},
);

it("downloads independent evidence after one artifact fails", async () => {
	const artifacts = ["bad", "good"].map((label, id) => ({
		id,
		name: `proof-store-${label}-1`,
		digest: "digest",
	}));
	await expect(
		downloadNamed(
			{
				getArtifact: serving(artifacts),
				downloadArtifact: async (id: number, options: { path: string }) => {
					await writeFile(join(options.path, "entry"), `${id}`);
					return { digestMismatch: id === 0 };
				},
			},
			{ names: artifacts.map((artifact) => artifact.name), directory },
		),
	).rejects.toThrow();
	await expect(
		readFile(join(directory, artifacts[0].name, "entry")),
	).rejects.toMatchObject({ code: "ENOENT" });
	expect(
		await readFile(join(directory, artifacts[1].name, "entry"), "utf8"),
	).toBe("1");
});

it.each([
	{ corrupt: false, shard: 1 },
	{ corrupt: true, shard: 1 },
	{ corrupt: false, shard: 1_000 },
])(
	"downloads shard $shard by name through the actual action (corrupt: $corrupt)",
	async ({ corrupt, shard }) => {
		const service = new ArtifactService();
		const scripts = new Scripts(service, directory);
		await service.start();
		try {
			service.broadListingLimit = 1;
			service.put("checkpoint", Buffer.from("unrelated"));
			await writeFile(join(directory, "verdict.json"), '{"passed":true}');
			const archive = join(directory, "evidence.zip");
			await promisify(execFile)("zip", [archive, "verdict.json"], {
				cwd: directory,
			});
			const name = `proof-out-mechanics-1-${shard}`;
			service.put(
				name,
				await readFile(archive),
				corrupt ? `sha256:${"0".repeat(64)}` : undefined,
				"application/zip",
			);
			const destination = join(directory, "downloaded");
			const result = await scripts.run(
				"../../.github/actions/proof-download/index.mjs",
				[],
				{
					env: {
						...service.env("report"),
						"INPUT_SHARD-COUNTS": `mechanics:1=${shard}`,
						"INPUT_ALLOW-MISSING": String(shard > 1),
						GITHUB_RUN_ATTEMPT: "2",
						INPUT_PATH: destination,
					},
				},
			);
			if (corrupt) {
				expect(result.code).toBe(1);
				expect(result.stderr).toContain("digest validation");
				await expect(
					readFile(join(destination, name, "verdict.json")),
				).rejects.toMatchObject({ code: "ENOENT" });
				return;
			}
			expect(result.stdout, result.stderr).toContain(
				"Downloaded 1 named proof artifacts.",
			);
			expect(result.code, result.stderr).toBe(0);
			expect(
				await readFile(join(destination, name, "verdict.json"), "utf8"),
			).toBe('{"passed":true}');
		} finally {
			await scripts.join();
			await service.stop();
		}
	},
);

it("refuses a missing shard in a comparison that requires its complete evidence", async () => {
	await expect(
		downloadNamed(
			{
				getArtifact: serving([]),
				downloadArtifact: async () => {
					throw new Error("download should not run");
				},
			},
			{ names: ["proof-out-audit-1-1"], directory },
		),
	).rejects.toMatchObject({
		errors: [
			expect.objectContaining({
				message: "Proof artifact proof-out-audit-1-1 is missing.",
			}),
		],
	});
});
