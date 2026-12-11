// Which comparisons HQ's search runs by its own conversion of the value
// (`case_search/xpath_functions/comparison.py::case_property_range_query`: a
// number first, then a date or a date and time, else `CaseFilterError`), the
// rule the checker's widening, Preview's search compiler and the reader's
// claim all read.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { input, literal, prop, term } from "../builders";
import {
	searchIndexedComparison,
	searchIndexedNumericValue,
	searchIndexedTemporalValue,
	searchServerDoubleText,
} from "../searchIndexedComparison";

const village = term(prop("client", "village"));
const answer = term(input(testUuid("search-indexed-answer")));

describe("searchIndexedComparison", () => {
	it.each([
		["a number", term(literal("5")), "text", "number"],
		["a date", term(literal("2020-01-01")), "text", "date"],
		[
			"a date and time",
			term(literal("2020-01-01T10:00:00Z")),
			"text",
			"datetime",
		],
	] as const)(
		"orders a text property against %s by HQ's conversion of it",
		(_name, value, type, mode) => {
			expect(searchIndexedComparison(false, village, "text", value, type)).toBe(
				mode,
			);
		},
	);

	it("leaves to Nova's own rules a value HQ's conversion refuses: text, a time of day", () => {
		for (const value of ["m", "10:30", "2024-13-01"])
			expect(
				searchIndexedComparison(
					false,
					village,
					"text",
					term(literal(value)),
					"text",
				),
			).toBeUndefined();
	});

	it("runs a worker's text when the search does, and never orders against a time of day", () => {
		expect(
			searchIndexedComparison(false, village, "text", answer, "text"),
		).toBe("runtime");
		expect(
			searchIndexedComparison(false, village, "text", answer, "time"),
		).toBeUndefined();
	});

	it("tests a custom date-and-time property's equality with text on its stored text, and no system date", () => {
		const visited = term(prop("client", "visited_at"));
		expect(
			searchIndexedComparison(true, visited, "datetime", answer, "text"),
		).toBe("exact-text");
		expect(
			searchIndexedComparison(
				true,
				term(prop("client", "last_modified")),
				"datetime",
				answer,
				"text",
			),
		).toBeUndefined();
	});

	it("tests a date, a time or a number's equality with text HQ's search does not convert on the stored text", () => {
		const born = term(prop("client", "dob"));
		for (const type of ["date", "time", "int", "decimal"])
			for (const value of [term(literal("abc")), answer])
				expect(
					searchIndexedComparison(true, born, type, value, "text"),
					type,
				).toBe("exact-text");
		// HQ compares the stored spelling even when the quoted value is a whole number.
		expect(
			searchIndexedComparison(true, born, "int", term(literal("12")), "text"),
		).toBe("exact-text");
		expect(
			searchIndexedComparison(
				true,
				village,
				"text",
				term(literal("a")),
				"text",
			),
		).toBe("exact-text");
		expect(
			searchIndexedComparison(
				true,
				born,
				"date",
				term(literal("2020-01-01")),
				"date",
			),
		).toBe("exact-text");
		expect(
			searchIndexedComparison(
				true,
				term(prop("client", "date_opened")),
				"date",
				term(literal("abc")),
				"text",
			),
		).toBeUndefined();
	});

	it("uses CPython's byte widths, week limits and Unicode version", () => {
		for (const input of [
			"20260407xx",
			"2026040709",
			"20260407é",
			"2026W152ab",
		]) {
			expect(searchIndexedTemporalValue(input)).toEqual({
				kind: "date",
				value: "2026-04-07",
			});
		}
		expect(searchServerDoubleText("2026040709")).toBe(20550);
		expect(
			searchIndexedTemporalValue("2026040709", false, "datetime"),
		).toBeUndefined();
		expect(searchIndexedTemporalValue("9999-W52-7")).toBeUndefined();
		expect(searchIndexedTemporalValue("9999-W52-5")).toEqual({
			kind: "date",
			value: "9999-12-31",
		});
		expect(searchIndexedTemporalValue("2026-W14-209")).toBeUndefined();
		expect(searchIndexedNumericValue("𐵁")).toBeUndefined();
		expect(searchIndexedNumericValue("١_٢.٣")).toBe(12.3);
		expect(searchIndexedNumericValue("\x1c12")).toBeUndefined();
	});

	it("uses Unicode decimal digits only in the Django fallback date grammar", () => {
		expect(searchIndexedTemporalValue("٢٠٢٦-٤-٧")).toEqual({
			kind: "date",
			value: "2026-04-07",
		});
		expect(searchIndexedTemporalValue("２０２６-４-７ ９:１５")).toEqual(
			searchIndexedTemporalValue("2026-04-07T09:15:00"),
		);
		expect(searchIndexedTemporalValue("２０２６０４０７")).toBeUndefined();
		expect(searchIndexedTemporalValue("２０２６-W１４-２")).toBeUndefined();
	});

	it("keeps Python's single final LF and whitespace in the Django calendar fallback", () => {
		expect(searchIndexedTemporalValue("2026-04-07\n")).toEqual({
			kind: "date",
			value: "2026-04-07",
		});
		expect(searchIndexedTemporalValue("2026-4-7\n\n")).toBeUndefined();
		expect(searchIndexedTemporalValue("2026-4-7\r\n")).toBeUndefined();
		for (const whitespace of ["\u0085", "\u001f", "\u202f"]) {
			const fallback = `2026-4-7 9:15${whitespace}+02\n`;
			expect(searchIndexedTemporalValue(fallback)).toEqual(
				searchIndexedTemporalValue("2026-04-07T07:15:00Z"),
			);
		}
		expect(searchIndexedTemporalValue("2026-4-7 9:15\ufeffZ")).toBeUndefined();
	});

	it("rejects a bound whose fractional offset survives HQ serialization", () => {
		expect(
			searchIndexedTemporalValue("2026-04-07T12:00:00+00:00:01.500"),
		).toBeUndefined();
		expect(
			searchIndexedTemporalValue("2026-04-07T12:00:00.250+00:00:01.500"),
		).toEqual(searchIndexedTemporalValue("2026-04-07T11:59:58.750Z"));
	});

	it("reads CPython's compact fractions on clocks and offsets", () => {
		for (const [bound, normalized] of [
			["012345678Z", "01:23:45.678Z"],
			["01234567Z", "01:23:45.67Z"],
			["0123456789123456Z", "01:23:45.678912Z"],
			["12Z", "12:00:00Z"],
			["12:34,0Z", "12:34:00Z"],
			["12:34:56.800+000001500", "12:34:55.300Z"],
			["12:34:56.800-00:00:01.500", "12:34:58.300Z"],
		]) {
			const text = `2026-12-07T${bound}`;
			const canonical = `2026-12-07T${normalized}`;
			expect(searchIndexedTemporalValue(text)).toEqual(
				searchIndexedTemporalValue(canonical),
			);
			expect(searchServerDoubleText(text)).toBe(
				searchServerDoubleText(canonical),
			);
		}
		for (const bound of [
			"12.",
			"12.Z",
			"12:34,Z",
			"0123457",
			"12:34:56789Z",
			"12:34:56+12345",
		])
			expect(searchIndexedTemporalValue(`2026-12-07T${bound}`)).toBeUndefined();
	});

	it("uses the exact text index for a custom date compared with a supported numeric literal", () => {
		const dob = term(prop("client", "dob"));
		const three = term(literal(3));
		expect(searchIndexedComparison(true, dob, "date", three, "int")).toBe(
			"exact-text",
		);
		expect(searchIndexedComparison(false, dob, "date", three, "int")).toBe(
			"number",
		);
		for (const propertyType of ["date", "datetime", "time", "single_select"]) {
			expect(
				searchIndexedComparison(false, dob, propertyType, answer, "int"),
			).toBe("number");
			expect(
				searchIndexedComparison(true, dob, propertyType, answer, "int"),
			).toBe("exact-text");
			expect(
				searchIndexedComparison(true, dob, propertyType, three, "int"),
			).toBe("exact-text");
		}
		expect(
			searchIndexedComparison(
				false,
				dob,
				"date",
				term(literal(3.5)),
				"decimal",
			),
		).toBe("number");
		expect(
			searchIndexedComparison(true, dob, "date", term(literal(3.5)), "decimal"),
		).toBe("exact-text");
		expect(
			searchIndexedComparison(
				true,
				dob,
				"date",
				term(literal(0.00001)),
				"decimal",
			),
		).toBe("exact-text");
		expect(
			searchIndexedComparison(
				true,
				dob,
				"date",
				term(literal(2147483648)),
				"int",
			),
		).toBe("exact-text");
		expect(
			searchIndexedComparison(
				true,
				term(prop("client", "date_opened")),
				"date",
				three,
				"int",
			),
		).toBeUndefined();
	});
});
