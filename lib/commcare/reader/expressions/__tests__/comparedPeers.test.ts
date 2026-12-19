import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { effectiveDataType } from "@/lib/domain/casePropertyTypes";
import { literal, term } from "@/lib/domain/expression/builders";
import { calculatedColumn } from "@/lib/domain/modules";
import { readExpressions } from "../index";
import { readEnv, registration } from "./expressionReadFixture";

// Start before the reader discovers the properties. Neither a declared
// type nor a writer should settle how a device compares their values.
const columnUuid = testUuid("visit-label");
const doc = buildDoc({
	caseTypes: [{ name: "visit", properties: [] }],
	modules: [
		{
			name: "Visits",
			caseType: "visit",
			caseListConfig: {
				filter: { kind: "match-all" },
				columns: [calculatedColumn(columnUuid, "Label", term(literal("")))],
				searchInputs: [],
			},
			forms: [{ name: "Check", type: "followup", fields: [] }],
		},
	],
});

function read(filter: string, column: string, columnFirst = false) {
	const uuid = doc.moduleOrder[0];
	if (!uuid) throw new Error("Missing visits menu");
	const list = registration(
		doc,
		{ entity: "module", uuid, slot: "case_list_filter" },
		filter,
	);
	const label = registration(
		doc,
		{
			entity: "module",
			uuid,
			slot: "case_list_column_expression",
			member: { columnUuid },
		},
		column,
	);
	return readExpressions(
		doc,
		columnFirst ? [label, list] : [list, label],
		readEnv({ recordDialect: recordDialectRoundTrip }),
	);
}

it.each([
	{
		filter: "code = backup and backup = 1",
		column: "if(backup > 1.5, 'high', if(code = '1', 'one', 'other'))",
		types: { code: "int", backup: "decimal" },
	},
	{
		filter: "code = backup and code != 1.5",
		column: "if(backup > 1.5, 'high', if(code = '1', 'one', 'other'))",
		types: { code: "int", backup: "decimal" },
	},
	{
		filter: "code > 1.5",
		column: "if(code = '1', 'one', 'other')",
		types: { code: "int" },
	},
	{
		filter: "code = backup and code != 1.5",
		column: "if(code = '1', 'one', 'other')",
		types: { code: "text", backup: "text" },
	},
	{
		filter: "code = 1 and code > backup",
		column: "if(backup = '1', 'First', 'Other')",
		types: { code: "int", backup: "int" },
	},
	{
		filter: "code = 1 and code > backup and backup = alternate",
		column: "if(alternate = '1', 'First', 'Other')",
		types: { code: "int", backup: "int", alternate: "int" },
	},
	{
		filter: "code = 1 and code = backup",
		column: "if(code = 'waiting', 'Pending', 'Other')",
		types: { code: "text", backup: "text" },
	},
	{
		filter: "backup != code and 1 = code",
		column: "if(backup = '01', 'First', 'Other')",
		types: { code: "text", backup: "text" },
	},
	{
		filter: "code = 1 and code = backup",
		column: "if(alternate = 'waiting', backup, alternate)",
		types: { code: "int", backup: "int", alternate: "text" },
	},
	{
		// Displaying the selected value as text does not link the two
		// properties. The filter still gives code and backup their type.
		filter: "code = 1 and code = backup",
		column:
			"if(alternate = 'waiting', concat(coalesce(backup, alternate), 'x'), 'other')",
		types: { code: "int", backup: "int", alternate: "text" },
	},
	{
		filter: "code = 1 and code = backup",
		column:
			"if(alternate = 'waiting', concat('Value: ', string(coalesce(backup, alternate))), 'other')",
		types: { code: "int", backup: "int", alternate: "text" },
	},
	{
		// concat converts either result to text even when a guard consumes it.
		filter: "code = 1 and code = backup",
		column:
			"if(alternate = 'waiting' and concat(coalesce(backup, alternate), 'x') = 'x', 'yes', 'other')",
		types: { code: "int", backup: "int", alternate: "text" },
	},
	{
		// Without the conversion the comparison needs compatible operands.
		filter: "code = 1 and code = backup",
		column:
			"if(alternate = 'waiting' and coalesce(backup, alternate) = 'x', 'yes', 'other')",
		types: { code: "text", backup: "text", alternate: "text" },
	},
	{
		filter: "code > 0 and backup = '00'",
		column: "if(code > 2, coalesce(code, backup), backup)",
		types: { code: "int", backup: "text" },
	},
	{
		filter: "code > 0 and backup = '00'",
		column:
			"if(code > 2, cond(band = 1, code, band = 2, backup, 'other'), backup)",
		types: { code: "int", backup: "text", band: "int" },
	},
	{
		filter: "code = 1 and code = backup",
		column: "if(backup = '1', 'First', 'Other')",
		types: { code: "int", backup: "int" },
	},
	{
		filter: "code = 1",
		column: "if(backup = 'waiting', 'Pending', 'Other')",
		types: { code: "int", backup: "text" },
	},
])(
	"resolves $filter together with $column in either order",
	({ filter, column, types }) => {
		for (const columnFirst of [true, false]) {
			const outcome = read(filter, column, columnFirst);
			expect(outcome.circumstances).toEqual([]);
			expect(outcome.bound[columnFirst ? 0 : 1]?.kind).toBe("if");
			expect(outcome.bound[columnFirst ? 1 : 0]).toBeDefined();
			const visit = outcome.doc.caseTypes?.find(
				(type) => type.name === "visit",
			);
			expect(
				Object.fromEntries(
					(visit?.properties ?? []).map((one) => [
						one.name,
						effectiveDataType(one),
					]),
				),
			).toEqual(types);
		}
	},
);

it("keeps a required numeric comparison and refuses incompatible text", () => {
	const outcome = read(
		"code > 0 and code = backup",
		"if(backup = 'waiting', 'Pending', 'Other')",
	);
	expect(outcome.bound[0]?.kind).toBe("and");
	expect(outcome.bound[1]).toBeUndefined();
	expect(outcome.claims.map((claim) => claim.detail.reason)).toContainEqual(
		expect.stringContaining("incompatible-values"),
	);
});
