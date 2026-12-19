// A calculated `date(n)` arrives from the case store as Core's text of its
// day, or `NaN` where `n` is NaN (`compileExpression.ts::deviceDayNumberText`).
// Its day shows as a calculated date that arrives as a `Date` shows; any
// other text shows as itself.

import { expect, test } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { calculatedColumn, simpleSearchInputDef } from "@/lib/domain";
import {
	dateCoerce,
	eq,
	ifExpr,
	input,
	literal,
	prop,
	term,
	today,
} from "@/lib/domain/expression";
import {
	calculatedColumnTypes,
	projectCalculatedValue,
} from "../columnDisplay";

test("shows a day's text as the calculated date it names", () => {
	expect(projectCalculatedValue("2026-03-08", "date")).toEqual(
		projectCalculatedValue(new Date(Date.UTC(2026, 2, 8)), "date"),
	);
});

test("localizes a selected timestamp only for a calculated date and time", () => {
	for (const [value, utc] of [
		["2026-09-30T06:57:00.123Z", "2026-09-30T06:57:00.123Z"],
		["2026-09-30T06:57:00.123456Z", "2026-09-30T06:57:00.123Z"],
		["2026-09-30T06:57:00Z", "2026-09-30T06:57:00.000Z"],
		["2026-09-30T01:15:00+05:30", "2026-09-29T19:45:00.000Z"],
	] as const) {
		const moment = new Date(utc);
		expect(projectCalculatedValue(value, "datetime")).toEqual(
			projectCalculatedValue(moment, "datetime"),
		);
		expect(projectCalculatedValue(value)).toEqual({
			kind: "value",
			text: value,
		});
	}
	const invalid = "2026-02-29T06:57:00.123000Z";
	expect(projectCalculatedValue(invalid, "datetime")).toEqual({
		kind: "value",
		text: invalid,
	});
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

test.each([
	{ searchOnly: false, inline: false, needsAnswer: false },
	{ searchOnly: true, inline: false, needsAnswer: false },
	{ searchOnly: true, inline: true, needsAnswer: false },
	{ searchOnly: true, inline: false, needsAnswer: true },
])(
	"formats the formula available to a direct record (Search only $searchOnly, inline $inline, needs answer $needsAnswer)",
	({ searchOnly, inline, needsAnswer }) => {
		const prompt = simpleSearchInputDef(
			testUuid("name"),
			"name",
			"Name",
			"text",
			"case_name",
		);
		const name = needsAnswer ? input(prompt.uuid) : prop("person", "case_name");
		const uuid = testUuid("returned-record-column");
		const column = {
			...calculatedColumn(uuid, "Appointment", today()),
			searchResultCalculation: {
				...(searchOnly && { searchOnly: true as const }),
				expression: ifExpr(
					eq(name, literal("Ada")),
					dateCoerce(term(literal(0))),
					term(literal("pending")),
				),
			},
		};
		const doc = buildDoc({
			modules: [
				{
					name: "People",
					caseType: "person",
					caseSearchConfig: inline ? { formsReadSearch: true } : {},
					caseListConfig: {
						columns: [column],
						listColumnOrder: [uuid],
						detailColumnOrder: [uuid],
						searchInputs: [prompt],
					},
				},
			],
			caseTypes: [{ name: "person", properties: [] }],
		});
		const owner = {
			doc,
			moduleUuid: doc.moduleOrder[0],
			columns: [column],
			lookupTypes: new Map(),
		};
		const direct = calculatedColumnTypes({
			...owner,
			reading: "results",
			completedSearch: true,
			selectedSearch: false,
		});
		const day = "2026-03-08";
		const mixed = { kind: "value", text: day };
		const signed = calculatedColumnTypes({
			...owner,
			reading: "results",
			completedSearch: true,
			selectedSearch: true,
		});
		expect(
			projectCalculatedValue(
				day,
				signed.detail.calculatedTemporalTypes.get(uuid),
			),
		).toEqual(mixed);
		expect(projectCalculatedValue(day, direct.list.get(uuid))).toEqual(mixed);
		expect(
			projectCalculatedValue(
				day,
				direct.detail.calculatedTemporalTypes.get(uuid),
			),
		).toMatchObject(
			needsAnswer ? { dateTime: "2026-03-08T00:00:00.000Z" } : mixed,
		);
		// A retained selection can return before its Search has been restored.
		const selected = calculatedColumnTypes({
			...owner,
			reading: "casedb",
			completedSearch: false,
			selectedSearch: true,
		});
		expect(selected.list.get(uuid)).toBe(needsAnswer ? "date" : undefined);
		expect(selected.detail.reading).toBe("results");
		expect(
			projectCalculatedValue(
				day,
				selected.detail.calculatedTemporalTypes.get(uuid),
			),
		).toEqual(mixed);
	},
);
