/**
 * The workbook a table travels to CommCare HQ in, where HQ's reader nests a
 * heading `a: b` under `a` (`util/workbook_json/excel.py::
 * IteratorJSONReader.set_field_value`) beside the row's own keys
 * (`fixtures/upload/workbook.py::iter_rows`). It would catch a column with
 * value details whose name is one of those keys reaching HQ, where its details
 * land among the row's fields, details, owners or UID.
 */

import { describe, expect, it } from "vitest";
import {
	lookupColumnIdSchema,
	lookupMemberIdSchema,
	lookupRowIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import type { LookupColumn } from "@/lib/lookup/types";
import type { LookupTableWireNaming } from "../naming";
import { expectedLookupData, intendedHqRow } from "../workbookReceipt";
import {
	lookupWorkbookDataHeader,
	lookupWorkbookShape,
	lookupWorkbookTypesRows,
	observeLookupWorkbookRow,
} from "../workbookRows";

const id = (n: number) =>
	`01890f45-0000-7000-8000-${String(n).padStart(12, "0")}`;

function table(columns: readonly LookupColumn[]): LookupTableWireNaming {
	return {
		tableId: lookupTableIdSchema.parse(id(1)),
		tag: "clinics",
		xformInstanceId: "clinics",
		fixtureId: "item-list:clinics",
		listElementName: "clinics_list",
		rowElementName: "clinics",
		columns,
		wireNameFor: () => "",
		memberNameFor: () => "",
	};
}

function column(n: number, wireName: string, details: boolean): LookupColumn {
	return {
		id: lookupColumnIdSchema.parse(id(10 + n)),
		wireName,
		label: wireName,
		dataType: "text",
		...(details && {
			repeated: true,
			properties: [
				{
					id: lookupMemberIdSchema.parse(id(20 + n)),
					wireName: "lang",
					label: "Language",
				},
			],
		}),
	} as LookupColumn;
}

describe("a column named like a key of HQ's workbook row", () => {
	it.each(["field", "property", "user", "group", "location", "UID"])(
		"holds back “%s” with value details, naming the column",
		(name) => {
			const shape = lookupWorkbookShape(
				table([column(1, name, true), column(2, "other", false)]),
			);
			expect(shape.issue).toContain(`“${name}”`);
		},
	);

	it("sends the same name without details, and any other name with them", () => {
		const scalar = table([column(1, "location", false)]);
		expect(lookupWorkbookShape(scalar).issue).toBeUndefined();
		expect(
			lookupWorkbookDataHeader(scalar, lookupWorkbookShape(scalar)),
		).toEqual(["UID", "Delete(Y/N)", "field: location"]);
		expect(
			lookupWorkbookShape(table([column(1, "name", true)])).issue,
		).toBeUndefined();
	});
});

it("writes each physical definition and the same logical row field once", () => {
	const label = { ...column(1, "label", true), index: "indexed" as const };
	const definition = table([label]);
	const make = (fieldDetails: readonly string[][]) => ({
		...definition,
		sourceDeclarations: {
			fields: fieldDetails.map((properties) => ({ name: "label", properties })),
			rowAttributes: ["age", "age"],
		},
	});
	const source = make([[], ["lang", "lang"]]);
	expect(lookupWorkbookTypesRows([source])).toEqual([
		[
			"Delete(Y/N)",
			"table_id",
			"is_global?",
			"field 1",
			"field 1: is_indexed?",
			"field 2",
			"field 2: is_indexed?",
			"property 1",
			"property 2",
			"field 2 : property 1",
			"field 2 : property 2",
		],
		[
			"N",
			"clinics",
			"yes",
			"label",
			"yes",
			"label",
			"yes",
			"age",
			"age",
			"lang",
			"lang",
		],
	]);
	const shape = lookupWorkbookShape(source);
	expect(lookupWorkbookDataHeader(source, shape)).toEqual([
		"UID",
		"Delete(Y/N)",
		"label: lang 1",
		"field: label 1",
	]);
	const lastIsScalar = make([["lang"], []]);
	const scalarShape = lookupWorkbookShape(lastIsScalar);
	const lang = label.properties?.[0].id;
	if (!lang) throw new Error("Missing language detail.");
	const row = {
		id: lookupRowIdSchema.parse(id(51)),
		values: {},
		occurrences: {
			[label.id]: [{ text: "Mbeya", properties: { [lang]: "en" } }],
		},
	};
	expect(intendedHqRow(source, row).fields).toEqual({
		label: [{ value: "Mbeya", properties: { lang: "en" } }],
	});
	expect(expectedLookupData(source, 1, "digest")).toMatchObject({
		fields: ["label", "label"],
		exactFieldDeclarations: [
			{ name: "label", properties: [] },
			{ name: "label", properties: ["lang", "lang"] },
		],
		attributes: ["age", "age"],
	});
	observeLookupWorkbookRow(scalarShape, lastIsScalar, row);
	expect(scalarShape.issue).toContain(
		"preserves its occurrences and value details",
	);
});
