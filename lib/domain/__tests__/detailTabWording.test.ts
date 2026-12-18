import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc } from "../blueprint";
import type { DetailTab } from "../detailTabs";
import { eq, term } from "../expression/builders";
import { slotContext } from "../expression/context";
import { detailColumnCaseType } from "../expression/detailRowScope";
import type { Expression } from "../expression/types";
import { generatedWordingId } from "../generatedWording";
import { plainColumn } from "../modules";
import { proseText } from "../prose";
import { settledCopyOf } from "../settled";
import {
	casePropertyOptionTranslationUnitId,
	collectTranslationUnits,
	translationUnitsById,
} from "../translationUnits";

const menu = testUuid("visits");

it("indexes a listing menu's own tab layout once across calculated fields", () => {
	const source = testUuid("patients");
	const columns = Array.from({ length: 48 }, (_, i) => ({
		uuid: testUuid(`visit-date-${i}`),
		header: `Date ${i}`,
		kind: "calculated" as const,
		expression: { kind: "today" as const },
		visibleInList: false,
		notOnList: true as const,
	}));
	const base = buildDoc({
		caseTypes: ["patient", "visit"].map((name) => ({ name, properties: [] })),
		modules: [
			{ uuid: source, name: "Patients", caseType: "patient" },
			{
				uuid: menu,
				name: "Visits",
				caseListConfig: { columns, searchInputs: [] },
			},
		],
	});
	let starts = 0;
	const doc = editDoc(base, (draft) => {
		const route = draft.modules[menu];
		route.formsFromMenu = { menuUuid: source };
		if (!route.caseListConfig) throw new Error("Missing visits list.");
		route.caseListConfig.detailTabs = columns.map(
			({ uuid }, i): DetailTab => ({
				uuid: testUuid(`visits-tab-${i}`),
				title: `Visits ${i}`,
				get startColumnUuid() {
					starts++;
					return uuid;
				},
				rowSource: { kind: "children", caseType: "visit" },
			}),
		);
	});
	starts = 0;
	for (const column of columns) {
		const context = slotContext(doc, {
			entity: "module",
			uuid: menu,
			slot: "case_list_column_expression",
			member: { columnUuid: column.uuid },
		});
		expect(context?.rows).toEqual([
			{ kind: "case", root: "casedb", caseType: "visit" },
		]);
	}
	expect(starts).toBeGreaterThanOrEqual(columns.length);
	expect(starts).toBeLessThanOrEqual(4 * columns.length);
});

function choices(doc: BlueprintDoc) {
	return collectTranslationUnits(doc)
		.filter((unit) => unit.role === "case-property-option-label")
		.map((unit) => unit.source);
}

it("keeps the listed case's language choices off the worker's text field", () => {
	const source = testUuid("patients");
	const patient = plainColumn(testUuid("language"), "language", "Patient");
	const worker = plainColumn(
		testUuid("worker-language"),
		"language",
		"Worker",
		{
			readFrom: "worker-record",
		},
	);
	const base = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{
						name: "language",
						label: "Language",
						data_type: "single_select",
						options: [{ value: "es", label: proseText("Spanish") }],
					},
				],
			},
		],
		modules: [
			{ uuid: source, name: "Patients", caseType: "patient" },
			{
				uuid: menu,
				name: "Visits",
				caseListConfig: { columns: [patient, worker], searchInputs: [] },
			},
		],
	});
	const doc = editDoc(base, (draft) => {
		draft.modules[menu].formsFromMenu = { menuUuid: source };
	});
	const units = translationUnitsById(doc);
	const label = casePropertyOptionTranslationUnitId(
		"patient",
		"language",
		"es",
	);
	expect(units.get(label)?.source).toEqual(proseText("Spanish"));
	for (const role of ["caseRows", "caseDetails"] as const) {
		const output = units.get(generatedWordingId(patient.uuid, role, label));
		expect(output?.source).toBe("Spanish");
		expect(output?.generated?.dormant).toBeUndefined();
		expect(units.has(generatedWordingId(worker.uuid, role, label))).toBe(false);
	}
});

it.each(["one long query", "one query per field"])(
	"reads a linear number of tab identities and query clauses with %s",
	(layout) => {
		const size = 64;
		const count = layout === "one long query" ? 1 : size;
		let ids = 0;
		let clauses = 0;
		const base = buildDoc({
			caseTypes: ["patient", "visit"].map((name) => ({
				name,
				properties: [
					{
						name: "status",
						label: "Status",
						data_type: "single_select" as const,
						options: [{ value: "open", label: proseText(`Open ${name}`) }],
					},
				],
			})),
			modules: [
				{
					uuid: menu,
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig(
						Array.from({ length: size }, (_, i) => ({
							field: "status",
							header: `Status ${i}`,
						})),
					),
				},
			],
		});
		const doc = editDoc(base, (draft) => {
			const list = draft.modules[menu].caseListConfig;
			if (!list) throw new Error("Missing patient list.");
			for (const column of list.columns) {
				column.notOnList = true;
				column.visibleInList = false;
			}
			list.detailTabs = Array.from({ length: count }, (_, i): DetailTab => {
				const uuid = testUuid(`visits-${i}`);
				const where = Array.from(
					{ length: size / count },
					(): Expression => ({
						get kind(): "eq" {
							clauses++;
							return "eq";
						},
						left: term({ kind: "case-row-type" }),
						right: term({ kind: "case-type", caseType: "visit" }),
					}),
				);
				return {
					get uuid() {
						ids++;
						return uuid;
					},
					title: `Visits ${i}`,
					startColumnUuid: list.columns[i].uuid,
					rowSource: {
						kind: "records",
						rows: { kind: "cases", source: "casedb", where },
					},
				};
			});
		});
		ids = 0;
		clauses = 0;
		expect(choices(doc)).toEqual([proseText("Open visit")]);
		// Other callers ask for each field separately after the inventory.
		const owner = doc.modules[menu];
		expect(
			owner.caseListConfig?.columns.map((column) =>
				detailColumnCaseType(doc, owner, column, owner.caseType),
			),
		).toEqual(Array(size).fill("visit"));
		expect(ids).toBeGreaterThanOrEqual(count);
		expect(clauses).toBeGreaterThanOrEqual(size);
		expect(ids).toBeLessThanOrEqual(12 * size);
		expect(clauses).toBeLessThanOrEqual(12 * size);

		// The same tab identity can acquire a different record source during an edit.
		editDoc(doc, (draft) => {
			const source =
				draft.modules[menu].caseListConfig?.detailTabs?.[0].rowSource;
			if (source?.kind !== "records" || source.rows.kind !== "cases")
				throw new Error("Missing visit query.");
			source.rows.where = [
				eq(
					{ kind: "case-row-type" },
					{ kind: "case-type", caseType: "patient" },
				),
			];
			expect(choices(settledCopyOf(draft))).toEqual(
				count === 1
					? [proseText("Open patient")]
					: [proseText("Open patient"), proseText("Open visit")],
			);
		});
	},
);
