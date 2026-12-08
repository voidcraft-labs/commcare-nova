// Scratch-only: CPU-profiles each test file's worker into $NOVA_SCRATCH_PROFILE_DIR. Removed before the PR heads.
import { mkdirSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect } from "vitest";

const session = new Session();
beforeAll(async () => {
	session.connect();
	await session.post("Profiler.enable");
	await session.post("Profiler.setSamplingInterval", { interval: 1000 });
	await session.post("Profiler.start");
});
afterAll(async () => {
	const { profile } = await session.post("Profiler.stop");
	const dir = process.env.NOVA_SCRATCH_PROFILE_DIR ?? "prof";
	mkdirSync(dir, { recursive: true });
	const name = (expect.getState().testPath ?? "file").replace(/[^a-zA-Z0-9]+/g, "_");
	writeFileSync(join(dir, `${name}.${process.pid}.cpuprofile`), JSON.stringify(profile));
	session.disconnect();
});
