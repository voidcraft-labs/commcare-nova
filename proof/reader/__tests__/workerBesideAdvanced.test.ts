/**
 * What a lane reading of the app CommCare HQ's editor made for
 * `proof/editors/test_save_to_case_worker_condition.py::
 * test_repeated_save_to_case_and_advanced_worker_load_update_one_profile`
 * (`managed`) gives: an Advanced worker load whose own update writes the
 * worker's record after a repeat's Save to Case updates of it.
 *
 * Contract: the reading names the form not yet held under exactly
 * `questions/a-savetocase-update-of-commcare-user-beside-an-advanced-action-of-the-form-on-the-worker-s-record`
 * (`reader/caseManagement/index.ts::workerUpdatesBesideAnother`), and the
 * proof test asserts the same account of its first read, so reader and lane
 * agree. The plausible failure: the reading holds the form, or names it under
 * another entry, while the lane asserts the account.
 */

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type LaneReadInput, readForLane } from "../laneReading";

it("names the Advanced worker load's own update beside a repeat's worker updates not yet held", async () => {
	const fixture = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/repeat-and-advanced-worker-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const imported = await readForLane(fixture);
	if (imported.kind !== "account") throw Error(JSON.stringify(imported));
	expect([...new Set(imported.findings.map(({ code }) => code))]).toEqual([
		"questions/a-savetocase-update-of-commcare-user-beside-an-advanced-action-of-the-form-on-the-worker-s-record",
	]);
});
