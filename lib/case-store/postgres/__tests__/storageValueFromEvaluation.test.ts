import { describe, expect, it } from "vitest";
import { castAnswerText } from "@/lib/preview/engine/answerCast";
import { receivedCaseDatetimeText } from "../../receivedDatetime";
import { storageValueFromEvaluation } from "../submissionEnvelope";

describe("storageValueFromEvaluation", () => {
	it("recovers a pg date's lexical day from local calendar parts", () => {
		// node-postgres parses a `date` column at LOCAL midnight; reading
		// UTC parts back would shift the stored day for any process zone
		// east of UTC. The local-part read is the timezone-proof inverse.
		const parsedByPg = new Date(2026, 6, 24);
		expect(storageValueFromEvaluation(parsedByPg, "date")).toBe("2026-07-24");
	});

	it("writes a timestamptz as the text CommCare HQ stores for its moment", () => {
		const instant = new Date("2026-07-24T05:12:11.400Z");
		expect(storageValueFromEvaluation(instant, "datetime")).toBe(
			"2026-07-24T05:12:11.400000Z",
		);
	});

	it("stores a timestamptz whose UTC year has five digits at the offset that keeps its year, never throwing", () => {
		// The typed literal '9999-12-31T23:59:59-05:00' a case operation
		// writes, which Postgres returns as an instant in the year 10000.
		const instant = new Date(Date.parse("+010000-01-01T04:59:59.000Z"));
		expect(storageValueFromEvaluation(instant, "datetime")).toBe(
			"9999-12-31T23:59:59.000-05:00",
		);
	});

	it("saves a typed Time answer and a copied case clock with their own spellings", () => {
		const answer = castAnswerText("time", "05:12:11", "UTC");
		if (!answer.ok) throw new Error("The typed clock was refused.");
		expect(storageValueFromEvaluation(answer.text, "time")).toBe(
			"05:12:11.000",
		);
		for (const copied of ["05:12:11+02:00", "05:12:11.000Z", "05:12:11"]) {
			expect(storageValueFromEvaluation(copied, "time")).toBe(copied);
		}
	});

	it("reads a naive datetime answer in the submitting viewer's zone, and stores its moment as CommCare HQ does", () => {
		// A string (rather than a pg `Date`) is a form answer's wall clock in
		// the zone it was entered in; the case holds the UTC text a phone
		// writes for that moment. Without a zone the caller gets the
		// deterministic UTC reading.
		expect(
			storageValueFromEvaluation(
				"2026-07-24T05:12:11",
				"datetime",
				"America/New_York",
			),
		).toBe("2026-07-24T09:12:11.000000Z");
		expect(storageValueFromEvaluation("2026-07-24T05:12:11", "datetime")).toBe(
			"2026-07-24T05:12:11.000000Z",
		);
		// Text a phone or CommCare HQ already stored is written as it is.
		expect(
			storageValueFromEvaluation(
				"2026-07-24T09:12:11.123456Z",
				"datetime",
				"Asia/Kolkata",
			),
		).toBe("2026-07-24T09:12:11.123456Z");
	});

	it("keeps a date-and-time answer saved to a day as its day where the viewer is, as Core's DateData does", () => {
		// A date-and-time question saved to a `date` property: the device
		// wraps the moment as `DateData` (`Recalculate.wrapData`) and writes
		// its day in its own zone, the viewer's here. Late in the evening in
		// Los Angeles is the next day in UTC.
		expect(
			storageValueFromEvaluation(
				"2026-07-24T23:30:00",
				"date",
				"America/Los_Angeles",
			),
		).toBe("2026-07-24");
		expect(
			storageValueFromEvaluation(
				"2026-07-25T06:30:00.000Z",
				"date",
				"America/Los_Angeles",
			),
		).toBe("2026-07-24");
		expect(
			storageValueFromEvaluation(
				"2026-07-24T23:30:00.000-07:00",
				"date",
				"Asia/Kolkata",
			),
		).toBe("2026-07-25");
		// A day stays as it is.
		expect(
			storageValueFromEvaluation("2026-07-24", "date", "Asia/Kolkata"),
		).toBe("2026-07-24");
	});

	it("keeps numerics typed and coerces pg's numeric-string decimals", () => {
		expect(storageValueFromEvaluation(30, "int")).toBe(30);
		expect(storageValueFromEvaluation("2.5", "decimal")).toBe(2.5);
		expect(storageValueFromEvaluation(1.0000000005, "decimal")).toBe(1);
		expect(storageValueFromEvaluation(-1.0000000005, "decimal")).toBe(-1);
		expect(storageValueFromEvaluation(10000000.5, "decimal")).toBe(10000000.5);
	});

	it("signals blank (SQL NULL, '', empty selection) as undefined for every type", () => {
		// The wire's calculate writes '' for a blank source; Nova's
		// storage projects that state as key-absent, so the executor
		// omits the key on create and removes it on update.
		expect(storageValueFromEvaluation(null, "text")).toBeUndefined();
		expect(storageValueFromEvaluation("", "text")).toBeUndefined();
		expect(storageValueFromEvaluation(null, "int")).toBeUndefined();
		expect(storageValueFromEvaluation(null, "date")).toBeUndefined();
		expect(storageValueFromEvaluation([], "multi_select")).toBeUndefined();
		expect(storageValueFromEvaluation(null, "single_select")).toBeUndefined();
	});

	it("keeps a multi-select array and space-joins one aimed at text", () => {
		expect(storageValueFromEvaluation(["a", "b"], "multi_select")).toEqual([
			"a",
			"b",
		]);
		// The XForms wire convention for a selection's string projection.
		expect(storageValueFromEvaluation(["a", "b"], "text")).toBe("a b");
	});

	it("writes a number or a date aimed at text as the text a device submits", () => {
		// `Recalculate.wrapData` holds a whole double as IntegerData, a whole
		// one past int's range as LongData, and any other as DecimalData,
		// whose text is `Double.toString`; a NaN is blank.
		expect(storageValueFromEvaluation(3, "text")).toBe("3");
		expect(storageValueFromEvaluation(3e9, "text")).toBe("3000000000");
		expect(storageValueFromEvaluation(1.0000000001, "text")).toBe("1");
		expect(storageValueFromEvaluation(2.5, "text")).toBe("2.5");
		expect(storageValueFromEvaluation(1e-5, "text")).toBe("1.0E-5");
		expect(storageValueFromEvaluation(Number.NaN, "text")).toBeUndefined();
		// A `date` column arrives as the process's local midnight; a device
		// submits the day.
		expect(storageValueFromEvaluation(new Date(2024, 4, 1), "text")).toBe(
			"2024-05-01",
		);
	});
});

describe("received datetime-shaped case text", () => {
	it.each([
		["2025-04-06T00:24:47.125+05:30", "2025-04-05T18:54:47.125000Z"],
		["20250406T002447.125+0530", "2025-04-05T18:54:47.125000Z"],
		["2025-04-06T00:24:47+05:", "2025-04-05T19:24:47.000000Z"],
		["2025-04-06T00:24:47+05", "2025-04-05T19:24:47.000000Z"],
		["2025-04-05T23:24:47-05:", "2025-04-06T04:24:47.000000Z"],
		["2025-04-06T00:24:47+05::", "2025-04-06T00:24:47+05::"],
		["2025-04-06T00:24:47Z\n", "2025-04-06T00:24:47.000000Z"],
		["2025-04-06T00:24:47Z\r\n", "2025-04-06T00:24:47Z\r\n"],
		["2025-04-06T00:24:47Z\n\n", "2025-04-06T00:24:47Z\n\n"],
		["2025-0406T00:24:47,125", "2025-04-06T00:24:47.125000Z"],
		["2025-04-06T00:24.125Z", "2025-04-06T00:00:24.125000Z"],
		["2025-04-06T00:24Z", "2025-04-06T00:24:00.000000Z"],
		["2025-04-06T00:24+2359", "2025-04-05T00:25:00.000000Z"],
		["2025-04-06T00:24-23:59", "2025-04-07T00:23:00.000000Z"],
		["2025-04-06T00:24+2400", "2025-04-06T00:24+2400"],
		["2025-04-06T00:24-24:00", "2025-04-06T00:24-24:00"],
		["2025-04-06T00:24+2500", "2025-04-06T00:24+2500"],
		["2025-04-06T00:24-2500", "2025-04-06T00:24-2500"],
		["2025-04-06T00:24z", "2025-04-06T00:24z"],
		["2025-04-06T00:24:47.12Z", "2025-04-06T00:24:47.12Z"],
		["2025-04-06T00:24:47.1234567Z", "2025-04-06T00:24:47.1234567Z"],
		["2025-04-06t00:24:47Z", "2025-04-06t00:24:47Z"],
		["2025-02-29T00:24:47Z", "2025-02-29T00:24:47Z"],
		["2025-04-06", "2025-04-06"],
		["0999-04-06T00:24:47Z", "999-04-06T00:24:47.000000Z"],
		["0001-01-01T01:00:00+01:00", "1-01-01T00:00:00.000000Z"],
		["9999-12-31T22:59:59.999999-01:00", "9999-12-31T23:59:59.999999Z"],
	])("matches the pinned receiving parser for %s", (sent, restored) => {
		expect(receivedCaseDatetimeText(sent)).toBe(restored);
	});
	it.each(["0001-01-01T00:00:00+01:00", "9999-12-31T23:00:00-02:00"])(
		"rejects a UTC conversion beyond HQ’s date range in %s",
		(value) =>
			expect(() => receivedCaseDatetimeText(value)).toThrow(
				"outside CommCare HQ’s UTC range",
			),
	);
});
