/**
 * HQ merges a shared entry's load by tag, keeping the original load's
 * case_properties (ShadowForm._merge_actions). The replacement case sees
 * those writes as well as the ones in its own menu. Missing that second
 * destination can pin a select type or turn a calendar day into a moment.
 */
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { dateCoerce, formField, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { heldAppOf } from "../../held";
import { readHqApp } from "./heldReading";

type Answer = "int" | "single_select" | "text" | "datetime";
const property = "visit_note";
const menu = testUuid("patients");
const visit = testUuid("visit");
const shared = testUuid("shared-visit");
const selection = testUuid("selected");
const answer = testUuid("visit-answer");

function visits(parent: Exclude<Answer, "single_select">, ordinary: Answer) {
	const records = (name: string, kind: Answer) => ({
		name,
		properties: [
			{ name: "case_name", label: "Name" },
			{
				name: property,
				label: "Visit note",
				data_type: kind === "datetime" ? ("date" as const) : kind,
			},
		],
	});
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	return buildDoc(
		{
			caseTypes: [records("patient", parent), records("doctor", ordinary)],
			modules: [
				{
					uuid: menu,
					name: "Patients",
					caseType: "patient",
					caseListConfig: list(),
					forms: [
						{
							uuid: visit,
							name: "Visit",
							type: "followup",
							fields: [f({ kind: parent, id: "note", uuid: answer })],
						},
						{
							uuid: shared,
							name: "Shared visit",
							type: "followup",
							fields: [],
						},
					],
				},
				{
					name: "Doctors",
					caseType: "doctor",
					caseListConfig: list(),
					forms: [
						{
							name: "Update",
							type: "followup",
							fields: [
								f({
									kind: ordinary,
									id: "other",
									caseWrite: { caseType: "doctor", property },
									...(ordinary === "single_select" && {
										optionsSource: {
											kind: "inline",
											options: [
												{
													value: "seen",
													label: proseText("Seen"),
													uuid: testUuid("seen"),
												},
												{
													value: "away",
													label: proseText("Away"),
													uuid: testUuid("away"),
												},
											],
										},
									}),
								}),
							],
						},
					],
				},
			],
		},
		(draft) => {
			draft.modules[menu].heldKind = "advanced";
			draft.forms[visit].caseSelections = [
				{
					uuid: selection,
					name: "Patient",
					tag: "selected",
					caseType: "patient",
					source: { kind: "choose", module: menu },
				},
			];
			draft.forms[visit].caseOperations = [
				{
					uuid: testUuid("save-note"),
					id: "visit",
					action: "own",
					writes: [{ property, value: term(formField(answer)) }],
				},
			];
			draft.forms[shared].shadowOf = {
				form: visit,
				selections: [
					{
						kind: "replace",
						selection,
						caseType: "patient",
						source: { kind: "choose", module: menu },
					},
				],
			};
		},
	);
}

interface Load {
	case_type: string;
	case_tag: string;
	details_module: string;
	case_properties: Record<string, { question_path: string }>;
}

function actions(body: Record<string, unknown>) {
	const [patients, doctors] = body.modules as [
		{
			unique_id: string;
			forms: [
				{ actions: { load_update_cases: Load[] } },
				{ extra_actions: { load_update_cases: Load[] } },
			];
		},
		{
			unique_id: string;
			forms: [
				{
					actions: {
						update_case: { update: Record<string, { question_path: string }> };
					};
				},
			];
		},
	];
	return {
		parent: patients.forms[0].actions.load_update_cases[0],
		replacement: patients.forms[1].extra_actions.load_update_cases[0],
		patient: patients.unique_id,
		doctor: doctors.unique_id,
		ordinary: doctors.forms[0].actions.update_case.update,
	};
}

it.each([
	["int", "single_select"],
	["text", "datetime"],
	["datetime", "text"],
] as const)(
	"joins the shared %s answer with the doctor's %s answer",
	async (parent, ordinary) => {
		const original = visits(parent, ordinary);
		let body = exportedBody(original);
		const edited = actions(body);
		edited.replacement.case_type = "doctor";
		edited.replacement.details_module = edited.doctor;
		for (const held of [undefined, heldAppOf(original)]) {
			const result = readHqApp(await inputFor(body, { held }));
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const doc = result.draft.doc;
			const typeOf = (type: string) =>
				effectiveCaseTypes(doc)
					.find(({ name }) => name === type)
					?.properties.find(({ name }) => name === property)?.data_type;
			expect(typeOf("doctor")).toBe("text");
			expect(typeOf("patient")).toBe(parent === "datetime" ? "date" : parent);
			if (parent === "datetime" || ordinary === "datetime") {
				const day = Object.values(doc.fields).find(
					({ kind }) => kind === "datetime",
				);
				if (!day) throw new Error("The Date and Time question was lost.");
				const writes = Object.values(doc.forms).flatMap((form) =>
					(form.caseOperations ?? []).flatMap((op) => op.writes ?? []),
				);
				expect(writes).toContainEqual(
					expect.objectContaining({
						property,
						value: dateCoerce(term(formField(day.uuid))),
					}),
				);
			}
			body = exportedBody(doc);
			const next = actions(body);
			expect(next.parent.case_type).toBe("patient");
			expect(next.parent.case_properties[property]?.question_path).toBe(
				"/data/note",
			);
			expect(next.replacement).toMatchObject({
				case_type: "doctor",
				case_tag: next.parent.case_tag,
				details_module: next.doctor,
			});
			expect(next.ordinary[property]?.question_path).toBe("/data/other");
		}
	},
);

it("keeps a separate list of choices when both entries select a patient", async () => {
	const result = readHqApp(
		await inputFor(exportedBody(visits("int", "single_select"))),
	);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const doctor = effectiveCaseTypes(result.draft.doc).find(
		({ name }) => name === "doctor",
	);
	expect(
		doctor?.properties.find(({ name }) => name === property)?.data_type,
	).toBe("single_select");
});

it("refuses a replacement that still points at the wrong case list", async () => {
	const body = exportedBody(visits("int", "single_select"));
	const { replacement, patient } = actions(body);
	replacement.case_type = "doctor";
	replacement.details_module = patient;
	const result = readHqApp(await inputFor(body));
	expect(result.kind).toBe("account");
	if (result.kind === "account")
		expect(result.findings.map(({ code }) => code)).toContain(
			"forms-and-case-writes/details-module-naming-another-module-of-a-different-case-type-or",
		);
});
