/**
 * A Save to Case leaf from HQ saves text that happens to spell a day.
 * The edit changes only the value to a date column. The gate must produce
 * the unmarked endpoint on its own, and Core must see the new day on B.
 */
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import {
	wireRow,
	wireTable,
} from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { plainColumn, proseText } from "@/lib/domain";
import { eq, literal, tableColumn, tableLookup } from "@/lib/domain/expression";
import {
	caseListOf,
	type TargetedSpec,
	targetedDocument,
	targetedUuid,
} from "../build";
import { restoreXml } from "../restore";

const ID = "targeted-lookup-opening-day";
const uuid = (name: string) => targetedUuid(ID, name);

export function lookupOpeningDay() {
	return targetedDocument(openingDayExample());
}

/** The held app and its editor's value patch, before the commit verdict. */
export function openingDayExample() {
	const table = wireTable("visits", [
		{ name: "code", type: "text" },
		{ name: "note", type: "text" },
		{ name: "day", type: "date" },
	]);
	const [code, note, day] = table.columns;
	const form = uuid("form");
	const question = uuid("comment");
	const operation = uuid("own");
	const visit = { code: "east", note: "2024-02-29", day: "2024-03-01" };
	const read = (column: typeof day) =>
		tableLookup(
			table.id,
			column.id,
			eq(tableColumn(table.id, code.id), literal(visit.code)),
		);
	const app = (edited: boolean) =>
		buildDoc(
			{
				appId: ID,
				appName: "Patient visits",
				caseTypes: [
					{
						name: "patient",
						properties: [{ name: "case_name", label: proseText("Name") }],
					},
				],
				modules: [
					{
						uuid: uuid("patients"),
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListOf([
							plainColumn(uuid("name-column"), "case_name", "Name"),
						]),
						forms: [
							{
								uuid: form,
								name: "Visit",
								type: "followup",
								fields: [
									f({
										uuid: question,
										kind: "text",
										id: "comment",
										label: proseText("Visit notes"),
									}),
								],
							},
						],
					},
				],
			},
			(built) => {
				built.forms[form].caseOperations = [
					{
						uuid: operation,
						id: "patient",
						action: "own",
						writes: [
							{
								property: "date_opened",
								value: read(edited ? day : note),
								...(!edited && { reservedName: true as const }),
							},
						],
					},
				];
			},
		);
	return {
		id: ID,
		rows: ["a held opening day edited to read a date column"],
		doc: app(false),
		edit: app(true),
		editMutations: [
			{
				kind: "updateForm",
				uuid: form,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: operation,
					key: { property: "date_opened" },
					patch: { value: read(day) },
				},
			},
		],
		lookup: {
			projectId: ID,
			projectRevision: table.definitionRevision,
			definitions: [table],
			rowsByTable: new Map([[table.id, [wireRow(table, visit.code, visit)]]]),
		},
		files: {
			"restore.xml": restoreXml({
				cases: [{ id: "patient-one", type: "patient", name: "Sam" }],
				tables: [
					{
						tag: table.tag,
						fields: ["code", "note", "day"],
						rows: [[visit.code, visit.note, visit.day]],
					},
				],
			}),
		},
		expected: {
			intent: (["A", "B", "B-edit"] as const).map((mode) => ({
				id: mode === "B-edit" ? "typed-day" : `held-text-${mode}`,
				export: mode,
				form,
				restore: "restore.xml",
				request: {
					session: { command: "m0-f0", data: { case_id: "patient-one" } },
					expressions: [
						"/data/nova_operations/patient/case/update/date_opened",
					],
				},
				expect: [
					{
						pointer: "/values/0/value",
						value: mode === "B-edit" ? visit.day : visit.note,
					},
				],
			})),
		},
	} satisfies TargetedSpec;
}
