/** The same expression supplies a column's displayed text and the native
 * value of a filter. Collapsing a quoted number into a numeric literal on
 * either path changes the rows the device shows after the next publish. */
import { expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { readForLane } from "@/proof/reader/laneReading";
import type { AppJson } from "./listReading";

function readColumns(fields: string[], filter?: string, numericOrder = false) {
	const input = laneInputOf(retainedBase("hq-case-lists"));
	const source = JSON.parse(input.source.body ?? "{}") as AppJson;
	const short = source.modules[0].case_details.short;
	const base = short.columns[4];
	for (const [index, field] of fields.entries()) {
		if (numericOrder)
			short.sort_elements.push({
				...short.sort_elements[0],
				field: `_cc_calculated_${short.columns.length}`,
				type: "int",
			});
		short.columns.push({
			...base,
			field,
			header: { en: `Result ${index + 1}` },
		});
	}
	if (filter) short.filter = filter;
	return readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(source) },
	});
}

it("keeps mixed scalar alternatives through bring-in and its publish check", async () => {
	const choice = "if(case_name = 'Bea', '2', 2)";
	const reading = await readColumns(
		[
			choice,
			"cond(case_name = 'Ada', case_name != 'Bea', 'pending')",
			"coalesce(outcome_note, 7)",
		],
		`${choice} = '02'`,
	);
	if (reading.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	const menu = reading.doc.modules[reading.doc.moduleOrder[0]];
	const list = menu.caseListConfig;
	const selected = {
		kind: "if",
		else: { term: { kind: "literal", value: 2 } },
	};
	expect(list?.filter).toMatchObject({
		kind: "eq",
		left: selected,
		right: { term: { kind: "literal", value: "02" } },
	});
	const textBranch = expect.objectContaining({ kind: "literal", value: "2" });
	expect(list?.filter).toHaveProperty("left.then.term", textBranch);
	const code = list?.columns.find((column) => column.header === "Result 1");
	expect(code).toMatchObject({ kind: "calculated", expression: selected });
	expect(code).toHaveProperty("expression.then.term", textBranch);
	const condition = list?.columns.find(
		(column) => column.header === "Result 2",
	);
	expect(condition).toMatchObject({
		kind: "calculated",
		expression: { kind: "if" },
	});
	expect(condition).toHaveProperty("expression.then.kind", "neq");
	// The fallback is a number. It says nothing about the case property's
	// storage type, which still has to hold arbitrary labels.
	const note = reading.doc.caseTypes
		?.find((type) => type.name === menu.caseType)
		?.properties.find((property) => property.name === "outcome_note");
	expect(note).toBeDefined();
	expect(note?.data_type ?? "text").toBe("text");
}, 120_000);

it("keeps an integer order on a calculated result without retyping a property the filter reads as text", async () => {
	const reading = await readColumns(
		[
			"if(case_name = 'Ada', outcome_note, 'pending')",
			"if(case_name = 'Bea', 7, outcome_note)",
		],
		"outcome_note = 'ready'",
		true,
	);
	if (reading.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	const menu = reading.doc.modules[reading.doc.moduleOrder[0]];
	const list = menu.caseListConfig;
	const note = reading.doc.caseTypes
		?.find((type) => type.name === menu.caseType)
		?.properties.find((property) => property.name === "outcome_note");
	expect(note).toBeDefined();
	expect(note?.data_type ?? "text").toBe("text");
	const property = { term: { kind: "prop", property: "outcome_note" } };
	expect(list?.filter).toMatchObject({
		kind: "eq",
		left: property,
		right: { term: { value: "ready" } },
	});
	for (const [header, person, chosen, other] of [
		["Result 1", "Ada", property, { term: { value: "pending" } }],
		["Result 2", "Bea", { term: { value: 7 } }, property],
	] as const) {
		const column = list?.columns.find(
			(candidate) => candidate.header === header,
		);
		expect(column).toMatchObject({
			kind: "calculated",
			sort: { comparator: "integer" },
			expression: {
				kind: "if",
				cond: {
					kind: "eq",
					left: { term: { property: "case_name" } },
					right: { term: { value: person } },
				},
				else: other,
			},
		});
		if (column?.kind !== "calculated" || column.expression.kind !== "if")
			throw new Error("Expected a conditional calculation");
		expect(column.expression.then).toMatchObject(chosen);
	}
}, 120_000);

it("keeps a typed refusal when arithmetic consumes the selection", async () => {
	const reading = await readColumns([
		"if(case_name = 'Ada', 2, 'pending') + 1",
	]);
	if (reading.kind !== "account") throw new Error(reading.kind);
	expect(reading.findings).toMatchObject([
		{
			code: "menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression",
			detail: { reason: "branch-values" },
		},
	]);
}, 120_000);
