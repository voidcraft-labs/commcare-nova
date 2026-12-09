// A calculated `date(n)` arrives from the case store as Core's text of its
// day, or `NaN` where `n` is NaN (`compileExpression.ts::deviceDayNumberText`).
// Its day shows as a calculated date that arrives as a `Date` shows; any
// other text shows as itself.

import { expect, test } from "vitest";
import { projectCalculatedValue } from "../columnDisplay";

test("shows a day's text as the calculated date it names", () => {
	expect(projectCalculatedValue("2026-03-08", "date")).toEqual(
		projectCalculatedValue(new Date(Date.UTC(2026, 2, 8)), "date"),
	);
});

test("shows NaN and text that names no day as they are", () => {
	expect(projectCalculatedValue("NaN", "date")).toEqual({
		kind: "value",
		text: "NaN",
	});
	expect(projectCalculatedValue("2023-02-29", "date")).toEqual({
		kind: "value",
		text: "2023-02-29",
	});
	expect(projectCalculatedValue("2026-03-08", "datetime")).toEqual({
		kind: "value",
		text: "2026-03-08",
	});
});
