import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type LaneReadInput, readForLane } from "../laneReading";
it.each(["False", "True"])("reads an actual Advanced worker route with a different editor label, repeat %s", async (repeat) => {
	const file = `proof/hq-reads/worker-choice-journeys/advanced-worker-labelled-household-${repeat}-source.json`;
	const input = JSON.parse(readFileSync(file, "utf8")) as LaneReadInput;
	const reading = await readForLane({ ...input, claims: "counts" });
	console.error("READER_RESULT", JSON.stringify(reading.kind === "account" ? reading.findings : { kind: reading.kind }));
	expect(reading.kind).toBe("read");
});
