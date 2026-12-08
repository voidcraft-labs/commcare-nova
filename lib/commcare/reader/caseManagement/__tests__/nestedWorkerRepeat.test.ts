/**
 * An update of the worker's record in a repeat inside another, as CommCare
 * HQ's form builder saved it.
 *
 * Contract: the reading holds the block as one update of the worker's record
 * run for each row of the inner repeat, alone or before a Basic worker
 * update, and claims the block under the nested-repeat entry
 * (`questions/a-savetocase-update-of-commcare-user-under-a-condition-or-inside-a-repeat`),
 * never under the one-repeat entry. The lane's classifier
 * (`proof/checks/manifest_value_classes.py::worker_record_save_to_case_shape`)
 * decides the same block as that entry's, and parity holds the two to the
 * entry exactly.
 *
 * The plausible failures: the reading refusing the nested shape, the block
 * read with no `forEach` or as another target, and the block claimed under
 * the one-repeat entry again, which parity with the lane then refuses.
 * The sources are the pinned HQ round trip's own captures
 * (`proof/editors/test_save_to_case_worker_condition.py::test_nested_repeat_worker_updates_run_in_submitted_order`).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";

const NESTED =
	"questions/a-savetocase-update-of-commcare-user-under-a-condition-or-inside-a-repeat";
const ONE_REPEAT = "questions/savetocase-inside-a-repeat";

/** A place with each element's namespace left out: a form's data elements carry its xmlns. */
function plain(where: string): string {
	let out = "";
	let depth = 0;
	for (const character of where) {
		if (character === "{") depth += 1;
		else if (character === "}") depth -= 1;
		else if (depth === 0) out += character;
	}
	return out;
}

interface ClaimRow {
	readonly where: string;
	readonly key: string;
	readonly entry: string;
}

describe("a worker record update in a nested repeat", () => {
	it.each(["authored", "basic"])(
		"is held and claimed as a nested-repeat update (%s)",
		async (shape) => {
			const input = JSON.parse(
				readFileSync(
					`proof/hq-reads/worker-choice-journeys/nested-worker-${shape}-source.json`,
					"utf8",
				),
			) as LaneReadInput;
			const reading = await readForLane({ ...input, claims: "full" });
			if (reading.kind !== "read") throw Error(JSON.stringify(reading));

			const doc = reading.doc;
			const [form] = doc.formOrder[doc.moduleOrder[0]];
			const workerUpdates = (doc.forms[form].caseOperations ?? []).filter(
				(operation) =>
					operation.target?.kind === "worker-record" &&
					operation.forEach !== undefined,
			);
			expect(workerUpdates).toHaveLength(1);
			const [update] = workerUpdates;
			expect(update.action).toBe("update");
			const inner = update.forEach?.repeat;
			expect(inner).toBeDefined();
			const repeats = Object.entries(doc.fields)
				.filter(([, field]) => field.kind === "repeat")
				.map(([uuid]) => uuid);
			expect(repeats).toHaveLength(2);
			expect(repeats).toContain(inner);
			const outer = repeats.find((uuid) => uuid !== inner) ?? "";
			expect(
				(doc.fieldOrder as Readonly<Record<string, readonly string[]>>)[outer],
			).toContain(inner);

			const records = reading.claims
				.split("\n")
				.filter((line) => line !== "")
				.map((line) => JSON.parse(line) as ClaimRow);
			const atBlock = records.filter((record) =>
				/\/worker\[1\]$/.test(plain(record.where)),
			);
			expect(atBlock).toContainEqual(
				expect.objectContaining({ entry: NESTED }),
			);
			expect(records.filter((record) => record.entry === ONE_REPEAT)).toEqual(
				[],
			);
		},
	);
});
