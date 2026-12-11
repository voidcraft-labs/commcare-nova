/**
 * Contract: an evaluation control an app brought in from CommCare HQ saved
 * between its lookup values stays before the same value while the values are
 * edited, so the next publish writes the order HQ's app held, and a control
 * whose value is removed sits before the next value that remains. Each
 * placement the editor saves is one the stored schema admits.
 */

import { describe, expect, it } from "vitest";
import { caseListDeviceLookupSchema } from "@/lib/domain";
import {
	holdEvaluationControls,
	placeEvaluationControls,
} from "../deviceLookupEvaluationControls";

const ROWS = ["a", "b", "c"] as const;
const CONTROLS = [
	{ before: 0, value: "no" },
	{ before: 1, value: "" },
	{ before: 3, value: "yes" },
];

function saved(rows: readonly string[]) {
	return placeEvaluationControls(holdEvaluationControls(CONTROLS, ROWS), rows);
}

describe("evaluation controls held by the Android lookup editor", () => {
	it("saves each control where it was when nothing changed", () => {
		expect(saved(ROWS)).toEqual(CONTROLS);
	});

	it("keeps a control before its value when an earlier value is removed", () => {
		// The second control sat before "b". Clamping its stored position
		// (1) would put it before "c" instead.
		expect(saved(["b", "c"])).toEqual([
			{ before: 0, value: "no" },
			{ before: 0, value: "" },
			{ before: 2, value: "yes" },
		]);
	});

	it("moves a control to the next value that remains when its own is removed", () => {
		expect(saved(["a", "c"])).toEqual([
			{ before: 0, value: "no" },
			{ before: 1, value: "" },
			{ before: 2, value: "yes" },
		]);
		expect(saved(["a"])).toEqual([
			{ before: 0, value: "no" },
			{ before: 1, value: "" },
			{ before: 1, value: "yes" },
		]);
	});

	it("keeps a control saved after every value after a value added at the end", () => {
		expect(saved([...ROWS, "d"])).toEqual([
			{ before: 0, value: "no" },
			{ before: 1, value: "" },
			{ before: 4, value: "yes" },
		]);
	});

	it("saves placements the stored lookup admits", () => {
		for (const rows of [ROWS, ["b", "c"], ["a"], ["c", "d"], [...ROWS, "d"]]) {
			const parsed = caseListDeviceLookupSchema.safeParse({
				action: "org.example.LOOKUP",
				label: "Find",
				evaluationControls: saved(rows),
				extras: rows.map((name) => ({ name, value: name })),
				responses: ["case_id"],
			});
			expect(parsed.success, rows.join(",")).toBe(true);
		}
	});
});
