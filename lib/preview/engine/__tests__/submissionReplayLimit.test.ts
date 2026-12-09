/** The replay's allowance under the production runtime manifest, whose Cloud
 * Run request limit is an hour: what a submission may hold a server thread
 * for is fixed here, earned one replayed action at a time. */
import { expect, it } from "vitest";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";
import {
	REPLAY_CEILING_MS,
	replayAllowedMs,
	submissionReplayAllowance,
} from "../submissionReplayLimit";

it("holds a replay to five minutes however long Cloud Run lets a request run", () => {
	expect(RUNTIME_CAPABILITIES.cloudRunRequestSeconds * 1000).toBeGreaterThan(
		REPLAY_CEILING_MS,
	);
	expect(REPLAY_CEILING_MS).toBe(300_000);
	const allowance = submissionReplayAllowance();
	expect(allowance.ceilingMs).toBe(REPLAY_CEILING_MS);
	expect(replayAllowedMs(allowance, 1_000_000)).toBe(REPLAY_CEILING_MS);
});

it("earns the replay one step for each action it has replayed", () => {
	const allowance = submissionReplayAllowance();
	// Before any action: the base, and a step for the action now running.
	expect(replayAllowedMs(allowance, 0)).toBe(30_500);
	expect(replayAllowedMs(allowance, -5)).toBe(30_500);
	expect(replayAllowedMs(allowance, 10)).toBe(35_500);
	expect(replayAllowedMs(allowance, 539)).toBe(300_000);
	expect(replayAllowedMs(allowance, 538)).toBe(299_500);
});

it("holds a replay to its allowance's ceiling", () => {
	expect(
		replayAllowedMs({ baseMs: 1_000, stepMs: 500, ceilingMs: 1_200 }, 3),
	).toBe(1_200);
});
