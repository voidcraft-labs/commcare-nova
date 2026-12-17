/**
 * Actual admitted workspace conversions with controlled host receipts.
 * This exercises candidate construction, gate decisions, and resulting domain
 * shapes. Native case-store tests own stored-value conversion and transactions.
 *
 * The conversion contract these tests pin:
 *
 *   - converting INTO a select kind requires `optionsSource` in the SAME call;
 *     they ride the `convertField` mutation itself (a post-convert patch
 *     can't help — the convert would already have no-opped), and are
 *     consumed there, never double-applied by the patch stage;
 *   - a seedless select conversion is refused with a message naming the
 *     same-call fix, persisting nothing;
 *   - text → hidden works with the same call's `calculate`, with the
 *     source's carried `default_value`, or with neither, a hidden value
 *     that stays blank;
 *   - the demotions (barcode → text, single_select → text) carry the
 *     survivable slots and drop the rest.
 */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc as buildFixtureDoc,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	type BlueprintDoc,
	fieldCaseWriteViews,
	proseTemplateText,
	type SelectOption,
} from "@/lib/domain";
import { concat, literal, now, term, today } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { expectAdmittedDoc } from "../../__tests__/admittedFixture";
import { makeToolWorkspaceHarness } from "../../__tests__/fixtures";
import { editFieldInputSchema, editFieldTool } from "../editField";

/**
 * Every case-carrying module in these conversion fixtures starts valid at the
 * absolute gate: one visible Results column names the primary case.
 */
function buildDoc(spec: Parameters<typeof buildFixtureDoc>[0]): BlueprintDoc {
	const doc = editDoc(buildFixtureDoc(spec), (doc) => {
		for (const module of Object.values(doc.modules)) {
			if (
				module.caseType === undefined ||
				module.caseListConfig !== undefined
			) {
				continue;
			}
			const columnUuid = testUuid(`kind-conversion-column-${module.uuid}`);
			module.caseListConfig = {
				columns: [
					{
						uuid: columnUuid,
						kind: "plain",
						field: "case_name",
						header: "Name",
					},
				],
				listColumnOrder: [columnUuid],
				detailColumnOrder: [columnUuid],
				searchInputs: [],
			};
		}
	});
	return expectAdmittedDoc(doc);
}

function makeDoc(field: Parameters<typeof f>[0]): BlueprintDoc {
	const doc = buildDoc({
		modules: [
			{
				name: "Clinic",
				forms: [
					{
						name: "Encounter",
						type: "survey",
						fields: [f(field)],
					},
				],
			},
		],
	});
	return doc;
}

function soleField(doc: BlueprintDoc, id: string) {
	const field = Object.values(doc.fields).find((fld) => fld.id === id);
	if (!field) throw new Error(`fixture field "${id}" missing`);
	return field;
}

function address(doc: BlueprintDoc, id: string) {
	const moduleUuid = doc.moduleOrder[0];
	const formUuid = doc.formOrder[moduleUuid]?.[0];
	if (formUuid === undefined) throw new Error("fixture form missing");
	return {
		moduleUuid,
		formUuid,
		fieldUuid: soleField(doc, id).uuid,
	};
}

function toolInlineOptions(
	...options: ReadonlyArray<readonly [string, string]>
) {
	return {
		kind: "inline" as const,
		options: options.map(([value, label]) => ({
			optionUuid: testUuid(`tool-option-${value}`),
			value,
			label: proseText(label),
		})),
	};
}

function storedInlineOptions(
	...options: ReadonlyArray<readonly [string, string]>
) {
	return {
		kind: "inline" as const,
		options: options.map(([value, label]) => ({
			uuid: testUuid(`stored-option-${value}`),
			value,
			label: proseText(label),
		})),
	};
}

function inlineOptions(field: ReturnType<typeof soleField>): SelectOption[] {
	if (
		(field.kind !== "single_select" && field.kind !== "multi_select") ||
		field.optionsSource.kind !== "inline"
	) {
		throw new Error(`field "${field.id}" has no inline options`);
	}
	return field.optionsSource.options;
}

describe("editField — convert to single_select", () => {
	it("lands the conversion with same-call options riding the convertField mutation", async () => {
		const doc = makeDoc({
			id: "facility",
			kind: "text",
			label: proseText("Specialist facility"),
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "facility"),
			updates: {
				kind: "single_select",
				optionsSource: toolInlineOptions(
					["clinic_a", "Clinic A"],
					["clinic_b", "Clinic B"],
				),
			},
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());

		const after = h.currentDoc().fields[soleField(doc, "facility").uuid];
		expect(after?.kind).toBe("single_select");
		if (!after) throw new Error("converted field missing");
		const options = inlineOptions(after);
		expect(options.map((o) => o.value)).toEqual(["clinic_a", "clinic_b"]);
		// Identity minted at the batch-building layer — every landed option
		// carries a uuid, so the per-uuid option diff and a
		// peer's granular option edits address them immediately.
		for (const opt of options) {
			expect(opt.uuid).toBeTruthy();
		}
		if (!("options" in result.result) || result.result.options === undefined) {
			throw new Error("expected converted-option identity receipt");
		}
		expect(result.result.options).toEqual(
			options.map((option) => ({
				uuid: option.uuid,
				value: option.value,
			})),
		);

		// The options were CONSUMED into the convertField mutation — one
		// carrier, no second updateField application of the same list.
		const convertMuts = result.mutations.filter(
			(m) => m.kind === "convertField",
		);
		expect(convertMuts).toHaveLength(1);
		expect(
			convertMuts[0] && "optionsSource" in convertMuts[0]
				? convertMuts[0].optionsSource?.kind === "inline"
					? convertMuts[0].optionsSource.options.length
					: 0
				: 0,
		).toBe(2);
		const optionPatches = result.mutations.filter(
			(m) => m.kind === "updateField" && "optionsSource" in m.patch,
		);
		expect(optionPatches).toHaveLength(0);
	});

	it("refuses a seedless select conversion, naming the same-call fix", async () => {
		const doc = makeDoc({
			id: "facility",
			kind: "text",
			label: proseText("Facility"),
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "facility"),
			updates: { kind: "single_select" },
		});
		if (!("error" in result.result)) throw new Error("expected error");
		expect(result.result.error).toContain("options");
		expect(result.result.error).toContain("same call");
		expect(h.recordMutationStages).not.toHaveBeenCalled();
		expect(h.currentDoc()).toEqual(doc);
	});

	it("admits a one-option source and refuses an empty one at the tool input schema", () => {
		const doc = makeDoc({
			id: "facility",
			kind: "text",
			label: proseText("Facility"),
		});
		const base = {
			...address(doc, "facility"),
			updates: {
				kind: "single_select",
				optionsSource: toolInlineOptions(["only", "Only"]),
			},
		};
		expect(editFieldInputSchema.safeParse(base).success).toBe(true);
		expect(
			editFieldInputSchema.safeParse({
				...base,
				updates: {
					...base.updates,
					optionsSource: toolInlineOptions(),
				},
			}).success,
		).toBe(false);
	});
});

describe("editField — convert to hidden", () => {
	it("lands text → hidden when the same call brings the calculate", async () => {
		const doc = makeDoc({
			id: "full_name",
			kind: "text",
			label: proseText("Full name"),
			hint: proseText("first and last"),
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "full_name"),
			updates: {
				kind: "hidden",
				calculate: concat(
					term(literal("a")),
					term(literal(" ")),
					term(literal("b")),
				),
			},
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());
		const after = h.currentDoc().fields[soleField(doc, "full_name").uuid];
		expect(after?.kind).toBe("hidden");
		expect(after && "calculate" in after && after.calculate).toBeDefined();
		expect(after).not.toHaveProperty("label");
		expect(after).not.toHaveProperty("hint");
	});

	it("lands text → hidden with neither calculate nor default_value as a blank hidden value", async () => {
		const doc = makeDoc({
			id: "full_name",
			kind: "text",
			label: proseText("Full name"),
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "full_name"),
			updates: { kind: "hidden" },
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());
		const after = h.currentDoc().fields[soleField(doc, "full_name").uuid];
		expect(after?.kind).toBe("hidden");
		expect(after).not.toHaveProperty("calculate");
		expect(after).not.toHaveProperty("default_value");
		// It writes no case property, so there is nothing to say it saves.
		expect(result.result).not.toHaveProperty("note");
	});

	it("lands text → hidden on a source default_value alone", async () => {
		const doc = makeDoc({
			id: "visit_stage",
			kind: "text",
			label: proseText("Stage"),
			default_value: '"intake"',
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "visit_stage"),
			updates: { kind: "hidden" },
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());
		const after = h.currentDoc().fields[soleField(doc, "visit_stage").uuid];
		expect(after?.kind).toBe("hidden");
		expect(
			after && "default_value" in after && after.default_value,
		).toBeDefined();
	});
});

describe("editField — demotions", () => {
	it("barcode → text and text → barcode round-trip the shared slots", async () => {
		const doc = makeDoc({
			id: "sample_id",
			kind: "barcode",
			label: proseText("Sample"),
			hint: proseText("scan the vial"),
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "sample_id"),
			updates: { kind: "text" },
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());
		const after = h.currentDoc().fields[soleField(doc, "sample_id").uuid];
		expect(after?.kind).toBe("text");
		expect(
			after && "hint" in after && after.hint
				? proseTemplateText(after.hint)
				: undefined,
		).toBe("scan the vial");
		const back = await h.runTool(editFieldTool, {
			...address(doc, "sample_id"),
			updates: { kind: "barcode" },
		});
		expect(back.result).not.toHaveProperty("error");
		expectAdmittedDoc(h.currentDoc());
		expect(h.currentDoc().fields[soleField(doc, "sample_id").uuid]).toEqual(
			soleField(doc, "sample_id"),
		);
	});

	it("single_select → text drops the options and keeps the rest", async () => {
		const doc = makeDoc({
			id: "status",
			kind: "single_select",
			label: proseText("Status"),
			optionsSource: storedInlineOptions(
				["open", "Open"],
				["closed", "Closed"],
			),
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "status"),
			updates: { kind: "text" },
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());
		const after = h.currentDoc().fields[soleField(doc, "status").uuid];
		expect(after?.kind).toBe("text");
		expect("optionsSource" in (after ?? {})).toBe(false);
		expect(after && "label" in after).toBe(true);
		if (!after || !("label" in after) || !after.label) {
			throw new Error("field label missing");
		}
		expect(proseTemplateText(after.label)).toBe("Status");
	});

	it("case-bound, declared-type property: the conversion re-declares the data_type in the same batch", async () => {
		// generateSchema authors data_type on declared properties, and the
		// agreement gate rejects a writer that contradicts it — so the
		// conversion must carry the declaration along or it can never land
		// on an SA-built app.
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name"), data_type: "text" },
						{
							name: "facility",
							label: proseText("Facility"),
							data_type: "text",
						},
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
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
									id: "facility",
									kind: "text",
									label: proseText("Facility"),
									caseWrite: {
										caseType: "patient",
										property: "facility",
									},
								}),
							],
						},
					],
				},
			],
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "facility"),
			updates: {
				kind: "single_select",
				optionsSource: toolInlineOptions(
					["clinic_a", "Clinic A"],
					["clinic_b", "Clinic B"],
				),
			},
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());
		expect(result.result).toMatchObject({
			ok: true,
			conversion: {
				caseProperty: {
					caseType: "patient",
					property: "facility",
					declaredType: "single_select",
				},
			},
		});

		const after = h.currentDoc().fields[soleField(doc, "facility").uuid];
		expect(after?.kind).toBe("single_select");
		const entry = h
			.currentDoc()
			.caseTypes?.find((ct) => ct.name === "patient")
			?.properties.find((p) => p.name === "facility");
		expect(entry?.data_type).toBe("single_select");
		expect(
			entry?.options?.map((option) => ({
				value: option.value,
				label: proseTemplateText(option.label),
			})),
		).toEqual([
			{ value: "clinic_a", label: "Clinic A" },
			{ value: "clinic_b", label: "Clinic B" },
		]);
	});

	it("case-bound, multi-writer property: every same-kind writer converts in one batch", async () => {
		// One field at a time can never cross FIELD_KIND_WRITERS_DISAGREE —
		// the conversion's subject is the property, so its peer writers in
		// other forms carry across in the same gated commit.
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: "patient_status", label: proseText("Status") },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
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
									id: "status",
									kind: "text",
									label: proseText("Status"),
									caseWrite: {
										caseType: "patient",
										property: "patient_status",
									},
								}),
							],
						},
						{
							name: "Follow up",
							type: "followup",
							fields: [
								f({
									id: "status",
									kind: "text",
									label: proseText("Status"),
									caseWrite: {
										caseType: "patient",
										property: "patient_status",
									},
								}),
							],
						},
					],
				},
			],
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "status"),
			updates: {
				kind: "single_select",
				optionsSource: toolInlineOptions(
					["open", "Open"],
					["closed", "Closed"],
				),
			},
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());
		expect(result.result).toMatchObject({
			ok: true,
			conversion: {
				otherWriters: [
					{
						fieldUuid: Object.values(doc.fields).find(
							(field) =>
								field.id === "status" &&
								field.uuid !== address(doc, "status").fieldUuid,
						)?.uuid,
						formUuid: expect.any(String),
					},
				],
			},
		});

		// Both writers flipped; each converted select carries its OWN
		// minted option identities.
		const converted = Object.values(h.currentDoc().fields).filter(
			(fld) => fld.id === "status",
		);
		expect(converted).toHaveLength(2);
		const optionUuids = new Set<string>();
		for (const fld of converted) {
			expect(fld.kind).toBe("single_select");
			const options = inlineOptions(fld);
			expect(options.map((o) => o.value)).toEqual(["open", "closed"]);
			for (const o of options) {
				expect(o.uuid).toBeTruthy();
				optionUuids.add(o.uuid);
			}
		}
		expect(optionUuids.size).toBe(4);
	});

	it("refuses the conversion when a same-type peer can't reach the target, naming its form", async () => {
		// A barcode writer derives "text" — the property agrees today, so
		// converting only the text writer would bounce off the gate with a
		// disagreement message misreading a healthy property as broken.
		// The plan refuses up front with the expressible two-step fix.
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: "sample_id", label: proseText("Sample") },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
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
									id: "sample_id",
									kind: "text",
									label: proseText("Sample"),
									caseWrite: {
										caseType: "patient",
										property: "sample_id",
									},
								}),
							],
						},
						{
							name: "Lab intake",
							type: "followup",
							fields: [
								f({
									id: "sample_id",
									kind: "barcode",
									label: proseText("Sample scan"),
									caseWrite: {
										caseType: "patient",
										property: "sample_id",
									},
								}),
							],
						},
					],
				},
			],
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "sample_id"),
			updates: {
				kind: "single_select",
				optionsSource: toolInlineOptions(["a", "A"], ["b", "B"]),
			},
		});
		if (!("error" in result.result)) throw new Error("expected error");
		expect(result.result.error).toContain("barcode");
		expect(result.result.error).toContain('"Lab intake"');
		expect(result.result.error).toContain('kind="text"');
		expect(h.recordMutationStages).not.toHaveBeenCalled();
		expect(h.currentDoc()).toEqual(doc);
	});

	it("a same-call caseWrite clear converts only the addressed field — no cascade for a destination it leaves", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: "patient_status", label: proseText("Status") },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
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
									id: "status",
									kind: "text",
									label: proseText("Status"),
									caseWrite: {
										caseType: "patient",
										property: "patient_status",
									},
								}),
							],
						},
						{
							name: "Follow up",
							type: "followup",
							fields: [
								f({
									id: "status",
									kind: "text",
									label: proseText("Status"),
									caseWrite: {
										caseType: "patient",
										property: "patient_status",
									},
								}),
							],
						},
					],
				},
			],
		});
		const registerStatus = Object.values(doc.fields).find(
			(fld) =>
				fld.id === "status" &&
				"label" in fld &&
				fld.label !== undefined &&
				proseTemplateText(fld.label) === "Status",
		);
		if (!registerStatus) throw new Error("missing registration status");
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "status"),
			updates: {
				kind: "single_select",
				id: "local_status",
				optionsSource: toolInlineOptions(
					["open", "Open"],
					["closed", "Closed"],
				),
				caseWrite: null,
			},
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());

		// The addressed field converted and unbound; the follow-up form's
		// writer is untouched — the call decoupled the field from the
		// property, so there was nothing to keep in agreement.
		const addressed = h.currentDoc().fields[registerStatus.uuid];
		expect(addressed?.kind).toBe("single_select");
		expect(addressed?.id).toBe("local_status");
		expect(fieldCaseWriteViews(h.currentDoc(), registerStatus.uuid)).toEqual(
			[],
		);
		// The write stops on the form's own case first; the conversion then
		// converts the addressed field alone.
		expect(
			result.mutations.filter((mutation) => mutation.kind === "convertField"),
		).toEqual([
			expect.objectContaining({
				uuid: registerStatus.uuid,
				toKind: "single_select",
			}),
		]);
		expect(result.mutations).toContainEqual(
			expect.objectContaining({
				kind: "updateField",
				uuid: registerStatus.uuid,
				targetKind: "single_select",
				patch: expect.objectContaining({ id: "local_status" }),
			}),
		);
		const peer = Object.values(h.currentDoc().fields).find(
			(fld) => fld.id === "status" && fld.uuid !== registerStatus.uuid,
		);
		expect(peer?.kind).toBe("text");
	});

	it("plans conversion against the final id and caseWrite pair when they retarget together", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Patient name") },
						{
							name: "risk_score",
							label: proseText("Risk score"),
							data_type: "text",
						},
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Register patient",
							type: "registration",
							fields: [
								f({
									id: "case_name",
									kind: "text",
									label: proseText("Patient name"),
									caseWrite: {
										caseType: "patient",
										property: "case_name",
									},
								}),
								f({
									id: "score",
									kind: "text",
									label: proseText("Patient score"),
								}),
							],
						},
						{
							name: "Follow up",
							type: "followup",
							fields: [
								f({
									id: "risk_score",
									kind: "text",
									label: proseText("Risk score"),
									caseWrite: {
										caseType: "patient",
										property: "risk_score",
									},
								}),
							],
						},
					],
				},
			],
		});
		const addressed = Object.values(doc.fields).find(
			(field) =>
				field.id === "score" &&
				"label" in field &&
				field.label !== undefined &&
				proseTemplateText(field.label) === "Patient score",
		);
		const targetPeer = Object.values(doc.fields).find(
			(field) =>
				field.id === "risk_score" &&
				"label" in field &&
				field.label !== undefined &&
				proseTemplateText(field.label) === "Risk score",
		);
		if (!addressed || !targetPeer) throw new Error("fixture fields missing");
		const patientModule = doc.moduleOrder[0];
		const patientForm = doc.formOrder[patientModule]?.[0];
		if (!patientForm) throw new Error("fixture patient form missing");

		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			moduleUuid: patientModule,
			formUuid: patientForm,
			fieldUuid: addressed.uuid,
			updates: {
				kind: "single_select",
				id: "risk_score",
				caseWrite: {
					caseType: "patient",
					property: "risk_score",
				},
				optionsSource: toolInlineOptions(["low", "Low"], ["high", "High"]),
			},
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());

		expect(h.currentDoc().fields[addressed.uuid]).toMatchObject({
			id: "risk_score",
			kind: "single_select",
		});
		expect(fieldCaseWriteViews(h.currentDoc(), addressed.uuid)).toEqual([
			expect.objectContaining({ caseType: "patient", property: "risk_score" }),
		]);
		// Planning against the call's final pair carries the existing
		// patient/risk_score writer across too; planning against the unbound
		// field would leave this peer as text.
		expect(h.currentDoc().fields[targetPeer.uuid]?.kind).toBe("single_select");
		expect(
			result.mutations.some(
				(mutation) =>
					mutation.kind === "convertField" &&
					mutation.uuid === targetPeer.uuid &&
					mutation.toKind === "single_select",
			),
		).toBe(true);
		expect(result.mutations).toContainEqual({
			kind: "updateField",
			uuid: addressed.uuid,
			targetKind: "single_select",
			patch: { id: "risk_score" },
		});
	});

	it("escorts the value-reshaping single→multi flip past a declared type", async () => {
		// The generalized escort re-declares the property to the target
		// type in the same batch, so a declared single_select converts to
		// multi_select in one call. Stored rows are the case store's
		// business — it lifts scalar rows when the schema flips
		// string↔array — and the lift is total, so no consent fires.
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{
							name: "language",
							label: proseText("Language"),
							data_type: "single_select",
							options: [
								{ value: "en", label: proseText("English") },
								{ value: "fr", label: proseText("French") },
							],
						},
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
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
									id: "language",
									kind: "single_select",
									label: proseText("Language"),
									caseWrite: {
										caseType: "patient",
										property: "language",
									},
									optionsSource: storedInlineOptions(
										["en", "English"],
										["fr", "French"],
									),
								}),
							],
						},
					],
				},
			],
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "language"),
			updates: { kind: "multi_select" },
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());
		expect(h.recordMutationStages).toHaveBeenCalledTimes(1);

		const converted = Object.values(h.currentDoc().fields).find(
			(fld) => fld.id === "language",
		);
		expect(converted?.kind).toBe("multi_select");
		// The declaration followed the writer — type flipped, options kept.
		const entry = h
			.currentDoc()
			.caseTypes?.find((ct) => ct.name === "patient")
			?.properties.find((p) => p.name === "language");
		expect(entry?.data_type).toBe("multi_select");
		expect(
			entry?.options?.map((option) => ({
				value: option.value,
				label: proseTemplateText(option.label),
			})),
		).toEqual([
			{ value: "en", label: "English" },
			{ value: "fr", label: "French" },
		]);
	});

	it("text → hidden as the last typed writer pins the undeclared property to text", async () => {
		// The converted Hidden Value holds no type opinion until it has a
		// value, so the pin freezes the entry at the type its rows already
		// hold: a later value of another type meets writer agreement
		// instead of retyping the property.
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: "visit_note", label: proseText("Visit note") },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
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
									id: "visit_note",
									kind: "text",
									label: proseText("Visit note"),
									caseWrite: {
										caseType: "patient",
										property: "visit_note",
									},
								}),
							],
						},
					],
				},
			],
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "visit_note"),
			updates: { kind: "hidden" },
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());

		const after = h.currentDoc().fields[soleField(doc, "visit_note").uuid];
		expect(after?.kind).toBe("hidden");
		const declared = () =>
			h
				.currentDoc()
				.caseTypes?.find((ct) => ct.name === "patient")
				?.properties.find((p) => p.name === "visit_note")?.data_type;
		expect(declared()).toBe("text");
		// The result reports the pinned type, never "hidden" (not a data
		// type) — the SA trusts mutation-tool prose verbatim.
		expect(result.result).toMatchObject({
			ok: true,
			conversion: { caseProperty: { declaredType: "text" } },
		});

		// A date saves to text as the day a device submits for it.
		const dated = await h.runTool(editFieldTool, {
			...address(doc, "visit_note"),
			updates: { kind: "hidden", calculate: today() },
		});
		if ("error" in dated.result) throw new Error(dated.result.error);
		expectAdmittedDoc(h.currentDoc());
		expect(declared()).toBe("text");
		// A datetime writer can keep its submitted spelling in Text storage.
		const timed = await h.runTool(editFieldTool, {
			...address(doc, "visit_note"),
			updates: { kind: "hidden", calculate: now() },
		});
		if ("error" in timed.result) throw new Error(timed.result.error);
		expectAdmittedDoc(h.currentDoc());
		expect(
			h.currentDoc().fields[soleField(doc, "visit_note").uuid],
		).toMatchObject({
			kind: "hidden",
			calculate: now(),
		});
		expect(declared()).toBe("text");
		const texted = await h.runTool(editFieldTool, {
			...address(doc, "visit_note"),
			updates: {
				kind: "hidden",
				calculate: concat(term(literal("seen")), term(literal(" today"))),
			},
		});
		if ("error" in texted.result) throw new Error(texted.result.error);
		expectAdmittedDoc(h.currentDoc());
		expect(declared()).toBe("text");
	});

	it("single ↔ multi conversions keep the existing verbatim-options path (no seed consumed)", async () => {
		const doc = makeDoc({
			id: "symptoms",
			kind: "single_select",
			label: proseText("Symptoms"),
			optionsSource: storedInlineOptions(
				["fever", "Fever"],
				["cough", "Cough"],
			),
		});
		const h = makeToolWorkspaceHarness(doc);
		const result = await h.runTool(editFieldTool, {
			...address(doc, "symptoms"),
			updates: { kind: "multi_select" },
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expectAdmittedDoc(h.currentDoc());
		const after = h.currentDoc().fields[soleField(doc, "symptoms").uuid];
		expect(after?.kind).toBe("multi_select");
		const convertMut = result.mutations.find((m) => m.kind === "convertField");
		expect(
			convertMut && "optionsSource" in convertMut
				? convertMut.optionsSource
				: undefined,
		).toBeUndefined();
		if (!after) throw new Error("converted symptoms missing");
		expect(inlineOptions(after).map((option) => option.value)).toEqual([
			"fever",
			"cough",
		]);
		const back = await h.runTool(editFieldTool, {
			...address(doc, "symptoms"),
			updates: { kind: "single_select" },
		});
		expect(back.result).not.toHaveProperty("error");
		expectAdmittedDoc(h.currentDoc());
		expect(h.currentDoc().fields[soleField(doc, "symptoms").uuid]).toEqual(
			soleField(doc, "symptoms"),
		);
	});
});
