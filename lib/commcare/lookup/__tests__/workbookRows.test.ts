/**
 * The workbook a table travels to CommCare HQ in, where HQ's reader nests a
 * heading `a: b` under `a` (`util/workbook_json/excel.py::
 * IteratorJSONReader.set_field_value`) beside the row's own keys
 * (`fixtures/upload/workbook.py::iter_rows`). It would catch a column with
 * value details whose name is one of those keys reaching HQ, where its details
 * land among the row's fields, details, owners or UID.
 */

import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import {
	lookupColumnIdSchema,
	lookupMemberIdSchema,
	lookupRowIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import type { LookupColumn } from "@/lib/lookup/types";
import { planLookupAssignmentWorkbook } from "../assignmentWorkbook";
import { lookupJsonRowContent, lookupJsonRowDigest } from "../jsonRows";
import {
	type LookupTableWireNaming,
	lookupCarrierDeclarations,
	lookupWireNaming,
} from "../naming";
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
	expect(scalarShape.issue).toContain("cannot read both declarations");
});

describe("a table Nova manages with the declaration layout it took over", () => {
	const code = column(1, "code", false);
	const name = column(2, "name", true);
	const added = column(3, "district", false);
	const definition = (
		indexed: readonly LookupColumn[],
		stored: readonly [boolean, boolean, boolean],
	) => {
		const on = new Set(indexed.map(({ id }) => id));
		const columns = [code, name, added].map((item) => ({
			...item,
			...(on.has(item.id) && { index: "indexed" as const }),
		}));
		const naming = lookupWireNaming([
			{
				id: lookupTableIdSchema.parse(id(1)),
				tag: "villages",
				columns,
				fixtureLayout: {
					fields: [
						{ columnId: code.id, indexed: stored[0], properties: [] },
						{ columnId: name.id, indexed: stored[1], properties: [] },
						{
							columnId: name.id,
							indexed: stored[2],
							properties: name.properties?.map(({ id }) => id) ?? [],
						},
					],
				},
			},
		]);
		const [table] = naming.tables;
		const [headers, values] = lookupWorkbookTypesRows([table]);
		return {
			declared: lookupCarrierDeclarations(table).fields.map(
				({ name, indexed }) => [name, indexed],
			),
			sheet: Object.fromEntries(
				headers.flatMap((header, i) =>
					header.endsWith(": is_indexed?") ? [[header, values[i]]] : [],
				),
			),
		};
	};

	it("publishes an index the author turned on after the takeover", () => {
		expect(definition([code, name], [false, true, false])).toEqual({
			declared: [
				["code", true],
				["name", true],
				["name", false],
				["district", false],
			],
			sheet: {
				"field 1: is_indexed?": "yes",
				"field 2: is_indexed?": "yes",
			},
		});
	});

	it("indexes every declaration of a field no declaration carried the index for", () => {
		expect(definition([name, added], [false, false, false])).toEqual({
			declared: [
				["code", false],
				["name", true],
				["name", true],
				["district", true],
			],
			sheet: {
				"field 2: is_indexed?": "yes",
				"field 3: is_indexed?": "yes",
				"field 4: is_indexed?": "yes",
			},
		});
	});

	it("publishes no index on a field the author turned it off for", () => {
		expect(definition([], [true, true, false])).toEqual({
			declared: [
				["code", false],
				["name", false],
				["name", false],
				["district", false],
			],
			sheet: {},
		});
	});
});

describe("changing assignments without replacing an existing HQ lookup row", () => {
	const name = column(1, "name", false);
	const definition = {
		...table([{ ...name, index: "indexed" }]),
		distribution: "assigned",
	} as const;
	const clinic = (n: number, text: string) => ({
		id: lookupRowIdSchema.parse(id(n)),
		values: { [name.id]: text },
	});
	const first = clinic(30, "First clinic");
	const second = clinic(31, "Other clinic");
	const capture = (id: string, sortKey: number, row: typeof first) => ({
		id,
		sortKey,
		digest: lookupJsonRowDigest(lookupJsonRowContent(definition, row)),
	});
	const natives = [
		capture("a".repeat(32), 2, first),
		capture("b".repeat(32), 5, second),
	];
	const edits = natives.map(({ id: nativeId }, index) => ({
		nativeId,
		readRow: async () => (index ? second : first),
		owners: { users: ["receiver"], groups: [], locations: [] },
	}));

	it.each([false, true])(
		"leaves a native UID out of an append (all changed: %s)",
		async (all) => {
			const plan = await planLookupAssignmentWorkbook(
				definition,
				natives,
				all ? edits : edits.slice(0, 1),
			);
			if (plan.kind !== "ready") throw new Error(plan.kind);
			const chunks = [];
			for await (const chunk of plan.open()) chunks.push(chunk);
			const archive = new AdmZip(Buffer.concat(chunks));
			const sheet = archive.readAsText("xl/worksheets/sheet2.xml");
			expect(sheet).toContain("receiver");
			expect(sheet.includes(natives[0].id)).toBe(!all);
			expect(sheet.includes(natives[1].id)).toBe(all);
			expect(sheet.match(/>Y</g) ?? []).toHaveLength(all ? 2 : 0);
		},
	);

	it("detects a changed row when the workbook streams after measuring its shape", async () => {
		let current = first;
		const plan = await planLookupAssignmentWorkbook(definition, natives, [
			{ ...edits[0], readRow: async () => current },
		]);
		if (plan.kind !== "ready") throw Error(plan.kind);
		current = clinic(30, "Changed before send");
		await expect(async () => {
			for await (const _ of plan.open()) {
				// Drain the same stream the upload would read.
			}
		}).rejects.toThrow("changed before its assignment workbook was sent");
	});

	it("rejects rows a workbook would replace, combine, or send at a moved rank", async () => {
		const firstNative = natives[0];
		for (const remote of [
			[{ ...firstNative, sortKey: -1 }, natives[1]],
			[firstNative, { ...firstNative, id: natives[1].id }],
			[firstNative, { ...natives[1], sortKey: firstNative.sortKey }],
		]) {
			expect(
				await planLookupAssignmentWorkbook(definition, remote, edits),
			).toEqual({
				kind: "unrepresentable",
			});
		}
		expect(
			await planLookupAssignmentWorkbook(definition, natives, [
				{ ...edits[0], readRow: async () => clinic(30, "Changed clinic") },
			]),
		).toEqual({ kind: "unrepresentable" });
	});
});
