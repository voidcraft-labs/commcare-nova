/**
 * `planKindConversion` — the property-centric plan, post-generalization:
 * EVERY data-type flip gets the escort (peer carry + re-declare), and a
 * flip whose per-row cast can fail carries the `dataLossRisk` verdict
 * the consent surfaces gate on.
 *
 * The string-scalar escort and the blocked-peer arm are pinned through
 * the SA tool in `lib/agent/tools/__tests__/kindConversion.test.ts`;
 * this file pins the PLAN-level contract for the edges the
 * generalization opened — temporal flips, numeric flips, and the
 * select↔text reshapes — plus the risk verdict's exact boundary.
 */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { withReferenceIndex } from "@/lib/doc/referenceIndex";
import { type Mutation, mutationSchema } from "@/lib/doc/types";
import type { BlueprintDoc, FieldKind, Form } from "@/lib/domain";
import { NEW_APP_SETTINGS } from "@/lib/domain";
import { eq, formField, literal, term, today } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import {
	planKindConversion,
	withChoicePreservation,
} from "../kindConversionCascade";
import { assertAdmittedDoc } from "./admittedDoc";

/** Two forms writing the same `visit_on` date property (declared), so a
 *  temporal flip must carry the peer and re-declare. */
function temporalDoc(): BlueprintDoc {
	const doc = buildDoc({
		// The temporal flips reach a date-and-time question, which runs on
		// Android alone.
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "visit_on", label: proseText("Visited"), data_type: "date" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							f({
								id: "case_name",
								kind: "text",
								label: proseText("Name"),
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							f({
								id: "visit_on",
								kind: "date",
								label: proseText("Visited"),
								caseWrite: { caseType: "patient", property: "visit_on" },
							}),
						],
					},
					{
						name: "Follow up",
						type: "followup",
						fields: [
							f({
								id: "visit_on",
								kind: "date",
								label: proseText("Visited"),
								caseWrite: { caseType: "patient", property: "visit_on" },
							}),
						],
					},
				],
			},
		],
	});
	return doc;
}

function fieldIn(doc: BlueprintDoc, id: string, index = 0) {
	const matches = Object.values(doc.fields).filter((fld) => fld.id === id);
	const field = matches[index];
	if (!field) throw new Error(`fixture field "${id}"[${index}] missing`);
	return field;
}

function plan(doc: BlueprintDoc, fieldId: string, toKind: FieldKind) {
	assertAdmittedDoc(doc);
	const result = planKindConversion({
		doc,
		field: fieldIn(doc, fieldId),
		toKind,
	});
	if (!result.ok) throw new Error(`plan blocked by ${result.blocker.id}`);
	const verdict = mutationCommitVerdict(
		doc,
		result.mutations.map((mutation) =>
			mutationSchema.parse(JSON.parse(JSON.stringify(mutation))),
		),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	return { ...result, nextDoc: verdict.nextDoc };
}

describe("planKindConversion — generalized escort", () => {
	it("a temporal flip carries the peer writer and re-declares the property", () => {
		const doc = temporalDoc();
		const result = plan(doc, "visit_on", "datetime");

		const converts = result.mutations.filter(
			(m) => m.kind === "convertField" && m.toKind === "datetime",
		);
		expect(converts).toHaveLength(2);
		expect(result.peers).toHaveLength(1);

		const redeclare = result.mutations.find(
			(m) => m.kind === "setCaseProperty",
		);
		expect(redeclare && "property" in redeclare && redeclare.property).toEqual(
			expect.objectContaining({ name: "visit_on", data_type: "datetime" }),
		);
		expect(result.redeclaredTo).toBe("datetime");
		expect(
			Object.values(result.nextDoc.fields)
				.filter((field) => field.id === "visit_on")
				.map((field) => field.kind),
		).toEqual(["datetime", "datetime"]);
		expect(
			result.nextDoc.caseTypes?.[0].properties.find(
				(property) => property.name === "visit_on",
			)?.data_type,
		).toBe("datetime");
	});

	it("keys the conversion plan by the property the question saves to, never the field id", () => {
		const temporal = temporalDoc();
		const { uuid } = fieldIn(temporal, "visit_on");
		const doc = withReferenceIndex(
			editDoc(temporal, (doc) => {
				doc.fields[uuid].id = "visit_date_question";
			}),
		);
		const addressed = doc.fields[uuid];
		assertAdmittedDoc(doc);

		const result = planKindConversion({
			doc,
			field: addressed,
			toKind: "time",
		});
		if (!result.ok) throw new Error("conversion unexpectedly blocked");

		expect(result.dataLossRisk).toEqual({
			caseType: "patient",
			property: "visit_on",
			fromType: "date",
			toType: "time",
		});
		expect(
			result.mutations.find((mutation) => mutation.kind === "setCaseProperty"),
		).toEqual(
			expect.objectContaining({
				property: expect.objectContaining({
					name: "visit_on",
					data_type: "time",
				}),
			}),
		);
	});

	it("multi_select → text converts every selection writer and re-declares without options", () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{
							name: "symptoms",
							label: proseText("Symptoms"),
							data_type: "multi_select",
							options: [
								{ value: "fever", label: proseText("Fever") },
								{ value: "cough", label: proseText("Cough") },
							],
						},
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									id: "case_name",
									kind: "text",
									label: proseText("Name"),
									caseWrite: {
										caseType: "patient",
										property: "case_name",
									},
								}),
								f({
									id: "symptoms",
									kind: "multi_select",
									label: proseText("Symptoms"),
									caseWrite: { caseType: "patient", property: "symptoms" },
									options: [
										{ value: "fever", label: "Fever" },
										{ value: "cough", label: "Cough" },
									],
								}),
							],
						},
						{
							name: "Follow up",
							type: "followup",
							fields: [
								f({
									id: "symptoms",
									kind: "multi_select",
									label: proseText("Symptoms"),
									caseWrite: { caseType: "patient", property: "symptoms" },
									options: [
										{ value: "fever", label: "Fever" },
										{ value: "cough", label: "Cough" },
									],
								}),
							],
						},
					],
				},
			],
		});
		const result = plan(doc, "symptoms", "text");

		const converts = result.mutations.filter(
			(m) => m.kind === "convertField" && m.toKind === "text",
		);
		expect(converts).toHaveLength(2);
		expect(result.peers).toHaveLength(1);

		// The declaration follows the writers; a text declaration carries
		// no option list.
		const redeclare = result.mutations.find(
			(m) => m.kind === "setCaseProperty",
		);
		if (!redeclare || !("property" in redeclare)) {
			throw new Error("expected a setCaseProperty re-declare");
		}
		expect(redeclare.property.data_type).toBe("text");
		expect("options" in redeclare.property).toBe(false);
		// The space-join reshape is total — no consent verdict.
		expect(result.dataLossRisk).toBeUndefined();
	});

	it("blocks a type flip when a case operation also writes the property", () => {
		const withOperation = editDoc(temporalDoc(), (doc) => {
			const formUuid = Object.keys(doc.forms)[0] as import("@/lib/domain").Uuid;
			const form = doc.forms[formUuid] as Form;
			form.caseOperations = [
				...(form.caseOperations ?? []),
				{
					uuid: testUuid("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
					id: "record_visit_date",
					action: "update",
					caseType: "patient",
					target: {
						kind: "expression",
						expr: {
							kind: "term",
							term: { kind: "literal", value: "another-patient" },
						},
					},
					writes: [{ property: "visit_on", value: today() }],
				},
			];
		});
		const doc = withReferenceIndex(withOperation);
		assertAdmittedDoc(doc);

		const result = planKindConversion({
			doc,
			field: fieldIn(doc, "visit_on"),
			toKind: "datetime",
		});

		expect(result).toEqual({
			ok: false,
			blocker: {
				carrier: "case-operation",
				uuid: testUuid("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
				id: "record_visit_date",
			},
		});
	});
});

describe("planKindConversion — dataLossRisk verdict", () => {
	it("names the failable edge with the property's addressing", () => {
		const doc = temporalDoc();
		const result = plan(doc, "visit_on", "time");
		expect(result.dataLossRisk).toEqual({
			caseType: "patient",
			property: "visit_on",
			fromType: "date",
			toType: "time",
		});
	});

	it("stays absent on a total flip and on a hidden conversion", () => {
		const doc = temporalDoc();
		expect(plan(doc, "visit_on", "datetime").dataLossRisk).toBeUndefined();
		// Hidden derives no data type — nothing retypes, nothing parks.
		// (The Follow up writer converts; the Register peer keeps the
		// property's type, so no pin fires either.)
		const hiddenPlan = planKindConversion({
			doc,
			field: fieldIn(doc, "visit_on", 1),
			toKind: "hidden",
		});
		if (!hiddenPlan.ok) throw new Error("hidden plan unexpectedly blocked");
		expect(hiddenPlan.dataLossRisk).toBeUndefined();
	});

	it("stays absent when the field is not case-bound", () => {
		const doc = buildDoc({
			modules: [
				{
					name: "Survey",
					forms: [
						{
							name: "Feedback",
							type: "survey",
							fields: [
								f({ id: "when", kind: "date", label: proseText("When") }),
							],
						},
					],
				},
			],
		});
		const result = plan(doc, "when", "time");
		expect(result.dataLossRisk).toBeUndefined();
		expect(result.mutations).toHaveLength(1);
	});
});

describe("withChoicePreservation — a source replacement a choice label read holds back", () => {
	it("turns each choice into its value, and refuses the replacement while a formula reads a choice's label", () => {
		const select = testUuid("cascade-select");
		const yes = testUuid("cascade-yes");
		const reader = testUuid("cascade-reader");
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Review",
							type: "followup",
							fields: [
								{
									uuid: select,
									kind: "single_select",
									id: "status",
									options: [
										{ uuid: yes, value: "yes", label: "Yes" },
										{ uuid: testUuid("cascade-no"), value: "no", label: "No" },
									],
								},
								{
									uuid: reader,
									kind: "text",
									id: "note",
									default_value: term({
										kind: "choice",
										field: select,
										options: [yes],
									}),
								},
							],
						},
					],
				},
			],
		});
		assertAdmittedDoc(doc);
		const toCases: Mutation = {
			kind: "updateField",
			uuid: select,
			targetKind: "single_select",
			patch: {
				optionsSource: {
					kind: "cases",
					caseType: "patient",
					labelProperty: "case_name",
				},
			},
		} as Mutation;
		const planned = withChoicePreservation(doc, [toCases]);
		expect(planned.preservedChoiceCount).toBe(1);
		const admitted = mutationCommitVerdict(
			doc,
			planned.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(admitted.ok ? [] : admitted.findings).toEqual([]);
		expect(admitted.nextDoc.fields[reader]).toMatchObject({
			default_value: term(literal("yes")),
		});

		// A formula that reads a choice's label can't follow the choices to
		// cases: CommCare writes no labels for them, so the replacement is
		// refused, naming the read.
		const labelled = withReferenceIndex(
			editDoc(doc, (doc) => {
				const note = doc.fields[reader];
				if (note?.kind !== "text") throw new Error("Fixture requires the note");
				note.relevant = eq(
					{
						kind: "choice-name",
						field: select,
						value: term(formField(select)),
					},
					literal("Yes"),
				);
			}),
		);
		assertAdmittedDoc(labelled);
		const refused = mutationCommitVerdict(
			labelled,
			withChoicePreservation(labelled, [toCases]).mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(refused.ok ? [] : refused.findings).toContainEqual(
			expect.objectContaining({
				code: "XPATH_FUNCTION_CONTEXT_UNAVAILABLE",
				details: expect.objectContaining({
					reason: "choice-name-dynamic",
					choiceFieldId: "status",
				}),
			}),
		);
	});
});
