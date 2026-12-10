/**
 * What a lane reading of the app CommCare HQ's editor made for
 * `proof/editors/test_save_to_case_worker_condition.py::
 * test_repeated_save_to_case_and_advanced_worker_load_update_one_profile`
 * (`managed`) gives: an Advanced worker load whose own update writes the
 * worker's record after a repeat's Save to Case updates of it.
 *
 * Contract: that exhibit runs on CommCare Core against a device case
 * database and through HQ's server case processing, and both keep the
 * Advanced load's value, so the reading holds the form whole, both updates
 * as written (`reader/caseManagement/index.ts::
 * walkedBesideAdvancedWorkerLoad`), and the proof test republishes what it
 * reads. The plausible failure: the reading names the walked shape not yet
 * held, or drops one of the two updates.
 */

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type LaneReadInput, readForLane } from "../laneReading";

it("holds the Advanced worker load's own update beside a repeat's worker updates as written", async () => {
	const fixture = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/repeat-and-advanced-worker-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const imported = await readForLane(fixture);
	if (imported.kind !== "read") throw Error(JSON.stringify(imported));
	const doc = imported.doc;
	const updates = Object.values(doc.forms).flatMap((form) =>
		(form.caseOperations ?? []).filter(
			(op) => op.action !== "own" && op.target.kind === "worker-record",
		),
	);
	expect(
		updates.map((op) => ({
			placement: op.placement?.kind,
			inRepeat: op.forEach !== undefined,
			writes: op.writes?.map(({ property }) => property),
		})),
	).toEqual([
		{ placement: "advanced", inRepeat: false, writes: ["visits"] },
		{ placement: "save-to-case", inRepeat: true, writes: ["visits"] },
	]);
});
