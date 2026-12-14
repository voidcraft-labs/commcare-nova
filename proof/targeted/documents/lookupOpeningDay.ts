/**
 * A Save to Case leaf from HQ saves text that happens to spell a day.
 * One edit changes the write itself. The other changes only a Hidden
 * Value's calculation. Each switches to a date column. The gate must clear
 * the mark on its own, and Core must see the new day only on B-edit.
 */
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import {
	wireRow,
	wireTable,
} from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { type CasePlacement, plainColumn, proseText } from "@/lib/domain";
import {
	eq,
	formField,
	literal,
	tableColumn,
	tableLookup,
	term,
} from "@/lib/domain/expression";
import {
	caseListOf,
	type TargetedSpec,
	targetedDocument,
	targetedUuid,
} from "../build";
import { restoreXml } from "../restore";

export function lookupOpeningDay() {
	return targetedDocument(openingDayExample());
}

export function lookupOpeningDayHidden() {
	return targetedDocument(openingDay("hidden"));
}

/** The held app and its editor's value patch, before the commit verdict. */
export function openingDayExample() {
	return openingDay("write");
}

function openingDay(source: "write" | "hidden") {
	const id =
		source === "hidden"
			? "targeted-lookup-opening-day-hidden"
			: "targeted-lookup-opening-day";
	const uuid = (name: string) => targetedUuid(id, name);
	const table = wireTable("visits", [
		{ name: "code", type: "text" },
		{ name: "note", type: "text" },
		{ name: "day", type: "date" },
	]);
	const [code, note, day] = table.columns;
	const form = uuid("form");
	const hidden = uuid("opening_day");
	const operation = uuid("own");
	const visit = { code: "east", note: "2024-02-29", day: "2024-03-01" };
	const read = (column: typeof day) =>
		tableLookup(
			table.id,
			column.id,
			eq(tableColumn(table.id, code.id), literal(visit.code)),
		);
	const app = (edited: boolean) => {
		const value = read(edited ? day : note);
		const fields = [
			f({
				uuid: uuid("comment"),
				kind: "text",
				id: "comment",
				label: proseText("Visit notes"),
			}),
		];
		if (source === "hidden") {
			fields.push(
				f({
					uuid: hidden,
					kind: "hidden",
					id: "opening_day",
					calculate: value,
				}),
			);
		}
		return buildDoc(
			{
				appId: id,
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
								fields,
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
						// A bare field could go in Basic Case Management. Keep
						// the Save to Case block where HQ held the marked write.
						...(source === "hidden" && {
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "patient"],
							} satisfies CasePlacement,
						}),
						writes: [
							{
								property: "date_opened",
								value: source === "hidden" ? term(formField(hidden)) : value,
								...(!edited && {
									reservedName:
										source === "hidden" ? ("lookup" as const) : (true as const),
								}),
							},
						],
					},
				];
			},
		);
	};
	const expressions = ["/data/nova_operations/patient/case/update/date_opened"];
	if (source === "hidden") expressions.push("/data/opening_day");
	return {
		id,
		rows: [
			source === "hidden"
				? "a held opening day after only its Hidden Value changes columns"
				: "a held opening day edited to read a date column",
		],
		doc: app(false),
		edit: app(true),
		editMutations:
			source === "hidden"
				? [
						{
							kind: "updateField",
							uuid: hidden,
							targetKind: "hidden",
							patch: { calculate: read(day) },
						},
					]
				: [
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
			projectId: id,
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
					expressions,
				},
				expect: expressions.map((_, index) => ({
					pointer: `/values/${index}/value`,
					value: mode === "B-edit" ? visit.day : visit.note,
				})),
			})),
		},
	} satisfies TargetedSpec;
}
