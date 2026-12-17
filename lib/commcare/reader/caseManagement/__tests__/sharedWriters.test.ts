/**
 * HQ merges a shared entry's load by tag, keeping the original load's
 * case_properties (ShadowForm._merge_actions). The replacement case sees
 * those writes as well as the ones in its own menu. The parent's XForm
 * also runs unchanged, including any type filter on a case lookup.
 */
import { findAll } from "domutils";
import { produce } from "immer";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, CaseOperation } from "@/lib/domain";
import { automaticCarriedTypes } from "@/lib/domain/caseLinkOwners";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import {
	dateCoerce,
	eq,
	formField,
	ifExpr,
	literal,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { planPlacements } from "../../../placement";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { parseXml } from "../../../xmlParse";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { sameXPathText } from "../../syntaxCompare";
import { readHqApp } from "./heldReading";

type Answer = "int" | "single_select" | "text" | "datetime";
type Block = "close" | "direct" | "lookup";
const property = "visit_note";
const menu = testUuid("patients");
const visit = testUuid("visit");
const shared = testUuid("shared-visit");
const selection = testUuid("selected");
const answer = testUuid("visit-answer");
const saveNote = testUuid("save-note");

function firstSelection() {
	return term({
		kind: "session-datum",
		datum: { kind: "form-selection", selection },
	});
}

function visits(
	parent: Exclude<Answer, "single_select">,
	ordinary: Answer,
	block?: Block,
) {
	const records = (name: string, kind: Answer) => ({
		name,
		properties: [
			{ name: "case_name", label: "Name" },
			...(block && name === "patient"
				? [
						{
							name: "visit_count",
							label: "Visit count",
							data_type: "int" as const,
						},
					]
				: []),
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
					uuid: saveNote,
					id: "visit",
					action: "own",
					writes: [
						{
							property: block ? "visit_count" : property,
							value: term(formField(answer)),
						},
					],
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
			if (!block) return;
			// A close writes to the form's own selection. The other blocks
			// name the earlier choice, even when both originally picked a patient.
			if (block !== "close") {
				const last = testUuid("last-patient");
				draft.forms[visit].caseSelections?.push({
					uuid: last,
					name: "Current patient",
					tag: "current_patient",
					caseType: "patient",
					source: { kind: "choose", module: menu },
				});
				draft.forms[shared].shadowOf?.selections.push({
					kind: "replace",
					selection: last,
					caseType: "patient",
					source: { kind: "choose", module: menu },
				});
			}
			draft.forms[visit].caseOperations?.push({
				uuid: testUuid("block-note"),
				id: "again",
				action: block === "close" ? "close" : "update",
				caseType: "patient",
				target:
					block === "close"
						? { kind: "session" }
						: { kind: "expression", expr: firstSelection() },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "again"],
					...(block === "direct" && { directSelectionId: true as const }),
				},
				writes: [{ property, value: term(formField(answer)) }],
			});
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
		replacements: patients.forms[1].extra_actions.load_update_cases,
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

function expectSelectedId(
	body: Record<string, unknown>,
	path: string,
	block: "direct" | "lookup",
) {
	const ids = Object.values(body._attachments as Record<string, string>)
		.flatMap((xml) =>
			findAll(
				(node) =>
					node.name === "bind" &&
					node.attribs.nodeset === `/data/${path}/case/@case_id`,
				parseXml(xml).children,
			),
		)
		.map((node) => node.attribs.calculate);
	const selected = `instance('commcaresession')/session/data/case_id_${actions(body).parent.case_tag}`;
	const target =
		block === "direct"
			? selected
			: `instance('casedb')/casedb/case[@case_id = ${selected} and @case_type = 'patient']/@case_id`;
	expect(ids).toHaveLength(1);
	expect(sameXPathText(ids[0], target, { ruleSet: "form" }), ids[0]).toBe(true);
}

it.each([
	["close", 0, "text"],
	["direct", 0, "text"],
	["lookup", 0, "single_select"],
	["direct", 1, "single_select"],
] as const)(
	"follows a %s Save to Case block when shared choice %i changes",
	async (block, changed, expected) => {
		const original = visits("int", "single_select", block);
		let body = exportedBody(original);
		const edited = actions(body);
		edited.replacements[changed].case_type = "doctor";
		edited.replacements[changed].details_module = edited.doctor;
		for (const held of [undefined, heldAppOf(original)]) {
			const result = readHqApp(await inputFor(body, { held }));
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const doc = result.draft.doc;
			const noteOf = (type: string) =>
				effectiveCaseTypes(doc)
					.find(({ name }) => name === type)
					?.properties.find(({ name }) => name === property);
			expect(noteOf("patient")?.data_type).toBe("int");
			expect(noteOf("doctor")?.data_type).toBe(expected);
			if (expected === "single_select")
				expect(noteOf("doctor")?.options?.map(({ value }) => value)).toEqual([
					"seen",
					"away",
				]);
			const parent = Object.values(doc.forms).find(
				({ name }) => name === "Visit",
			);
			const save = parent?.caseOperations?.find(
				(op) => op.placement?.kind === "save-to-case",
			);
			const note = Object.values(doc.fields).find(({ id }) => id === "note");
			if (!note) throw new Error("The saved answer was lost.");
			expect(save).toMatchObject({
				action: block === "close" ? "close" : "update",
				caseType: "patient",
				writes: [{ property, value: term(formField(note.uuid)) }],
			});
			if (block === "close") expect(save?.target).toEqual({ kind: "session" });
			else {
				const first = parent?.caseSelections?.[0];
				if (!first) throw new Error("The first selected patient was lost.");
				expect(save?.target).toEqual({
					kind: "expression",
					expr: term({
						kind: "session-datum",
						datum: { kind: "form-selection", selection: first.uuid },
					}),
				});
				expect(
					save?.placement?.kind === "save-to-case" &&
						save.placement.directSelectionId === true,
				).toBe(block === "direct");
			}
			body = exportedBody(doc);
			const next = actions(body);
			expect(next.replacements[changed]).toMatchObject({
				case_type: "doctor",
				details_module: next.doctor,
			});
			if (block !== "close")
				expectSelectedId(body, "nova_operations/again", block);
		}
	},
);

it("keeps a literal beside the shared answer in the same Save to Case block", async () => {
	const base = visits("int", "single_select", "direct");
	const source = { property: "visit_source", value: term(literal("clinic")) };
	const original = editDoc(base, (draft) => {
		for (const type of draft.caseTypes ?? [])
			type.properties.push({
				name: source.property,
				label: proseText("Visit source"),
				data_type: "text",
			});
		const save = draft.forms[visit].caseOperations?.[1];
		if (!save?.writes) throw new Error("Expected a Save to Case update.");
		save.writes.push(source);
	});
	expect(runValidation(original, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);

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
		const parent = Object.values(doc.forms).find(
			({ name }) => name === "Visit",
		);
		const note = Object.values(doc.fields).find(({ id }) => id === "note");
		if (!note) throw new Error("Expected the shared answer.");
		const update = parent?.caseOperations?.find(
			(op) => op.placement?.kind === "save-to-case",
		);
		expect(update).toMatchObject({
			action: "update",
			placement: { directSelectionId: true },
			writes: [{ property, value: term(formField(note.uuid)) }, source],
		});
		expect(
			effectiveCaseTypes(doc)
				.find(({ name }) => name === "doctor")
				?.properties.find(({ name }) => name === property)?.data_type,
		).toBe("text");
		body = exportedBody(doc);
		expect(actions(body).replacement.case_type).toBe("doctor");
		expectSelectedId(body, "nova_operations/again", "direct");

		if (!held) continue;
		const incompatible = produce(doc, (draft) => {
			const origin = draft.caseTypes
				?.find(({ name }) => name === "doctor")
				?.properties.find(({ name }) => name === source.property);
			if (!origin) throw new Error("Expected the doctor's visit source.");
			origin.data_type = "date";
		});
		expect(
			runValidation(incompatible, LOOKUP_CONTEXT_UNAVAILABLE),
		).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
				location: expect.objectContaining({
					formUuid: parent?.uuid,
					field: update?.uuid,
				}),
				details: expect.objectContaining({ reason: "type-change" }),
			}),
		);
	}
});

// The same answer updates the chosen patient and goes on a new doctor or
// patient. Only the create can save its text beside the doctor's number.
function visitsWithCreate() {
	return produce(visits("text", "int"), (draft) => {
		const note = term(formField(answer));
		draft.forms[visit].caseOperations?.push({
			uuid: testUuid("create-from-note"),
			id: "record",
			action: "create",
			target: { kind: "new" },
			caseType: "doctor",
			typeChoice: {
				condition: eq(note, literal("doctor")),
				otherwise: "patient",
			},
			name: note,
			writes: [{ property, value: note }],
		});
	});
}

it("keeps the parent's choice of case type and the doctor's number through a shared entry", async () => {
	const original = visitsWithCreate();
	expect(runValidation(original, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const result = readHqApp(
		await inputFor(exportedBody(original), {
			appId: original.appId,
			held: heldAppOf(original),
			resolver: matchingResolver(
				original.appId,
				externalIdentityMap(original, DERIVED_WIRE_IDENTITY),
			),
		}),
	);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	expect(result.defects).toEqual([]);
	const doc = result.draft.doc;
	expect(doc.forms[shared].shadowOf?.form).toBe(visit);
	expect(
		doc.forms[visit].caseOperations?.find(({ action }) => action === "create"),
	).toMatchObject({
		caseType: "doctor",
		typeChoice: { otherwise: "patient" },
		writes: [{ property, value: term(formField(answer)) }],
	});
	const typeOf = (type: string) =>
		doc.caseTypes
			?.find(({ name }) => name === type)
			?.properties.find(({ name }) => name === property)?.data_type;
	expect(typeOf("doctor")).toBe("int");
	expect(typeOf("patient")).toBe("text");
});

function selectingDoctor(doc: BlueprintDoc) {
	return produce(doc, (draft) => {
		const replacement = draft.forms[shared].shadowOf?.selections[0];
		if (!replacement) throw new Error("The shared entry needs a selection.");
		replacement.caseType = "doctor";
		replacement.source = { kind: "choose", module: draft.moduleOrder[1] };
	});
}

it.each(["doctor", "patient"])(
	"keeps a text property for a saved day when the shared entry selects a %s",
	async (choice) => {
		const original = visits("datetime", "text");
		const source = choice === "doctor" ? selectingDoctor(original) : original;
		const doc = produce(source, (draft) => {
			const note = draft.caseTypes
				?.find(({ name }) => name === "patient")
				?.properties.find(({ name }) => name === property);
			const own = draft.forms[visit].caseOperations?.[0];
			const write = own?.writes?.[0];
			if (!note || !own || !write)
				throw new Error("Expected the patient's visit note.");
			note.data_type = "text";
			write.value = dateCoerce(term(formField(answer)));
			own.placement = { kind: "advanced", tag: "selected" };
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const result = readHqApp(
			await inputFor(exportedBody(doc), {
				appId: doc.appId,
				held: heldAppOf(doc),
				resolver: matchingResolver(
					doc.appId,
					externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
				),
			}),
		);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(result.defects).toEqual([]);
		const read = result.draft.doc;
		expect(
			read.caseTypes
				?.find(({ name }) => name === "patient")
				?.properties.find(({ name }) => name === property)?.data_type,
		).toBe("text");
		expect(read.forms[visit].caseOperations?.[0].writes).toEqual([
			{ property, value: dateCoerce(term(formField(answer))) },
		]);
		const held = actions(exportedBody(read));
		expect(held.parent.case_properties[property]?.question_path).toBe(
			"/data/note",
		);
		expect(held.replacement.case_type).toBe(choice);
	},
);

function sharedDay() {
	return editDoc(selectingDoctor(visits("datetime", "text")), (draft) => {
		draft.appSettings.runsOnlyOn = "android";
		const own = draft.forms[visit].caseOperations?.[0];
		if (!own) throw new Error("Expected the visit update.");
		own.placement = { kind: "advanced", tag: "selected" };
		own.writes = [{ property, value: dateCoerce(term(formField(answer))) }];
	});
}

it("checks a photo link separately from the shared day on an Advanced load", () => {
	const sharedPhoto = editDoc(sharedDay(), (draft) => {
		const photo = testUuid("visit-photo");
		addFixtureField(draft, visit, {
			uuid: photo,
			id: "photo",
			kind: "image",
			label: proseText("Photo"),
		});
		for (const type of draft.caseTypes ?? [])
			type.properties.push({
				name: "photo_url",
				label: proseText("Photo link"),
				data_type: "text",
			});
		const writes = draft.forms[visit].caseOperations?.[0].writes;
		if (!writes) throw new Error("Expected the saved day.");
		writes.push({
			property: "photo_url",
			value: term({ kind: "capture-link", field: photo }),
		});
	});
	expect(runValidation(sharedPhoto, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const incompatible = produce(sharedPhoto, (draft) => {
		const link = draft.caseTypes
			?.find(({ name }) => name === "doctor")
			?.properties.find(({ name }) => name === "photo_url");
		if (!link) throw new Error("Expected the doctor's photo link.");
		link.data_type = "date";
	});
	expect(
		runValidation(incompatible, LOOKUP_CONTEXT_UNAVAILABLE),
	).toContainEqual(
		expect.objectContaining({
			code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
			location: expect.objectContaining({ formUuid: visit, field: saveNote }),
			details: expect.objectContaining({ reason: "type-change" }),
		}),
	);
});

it("checks a shared saved day against a third type returned by Previous on Android", () => {
	// Admit uses the same selection tag as Visit, but has its own case change.
	// Only returning to the form menu can pass the converted case to Visit.
	const admit = testUuid("admit");
	const home = editDoc(sharedDay(), (draft) => {
		draft.caseTypes?.push({
			name: "admitted",
			properties: [
				{ name: property, label: proseText("Visit note"), data_type: "int" },
			],
		});
		draft.formOrder[menu].push(admit);
		draft.forms[admit] = {
			uuid: admit,
			id: "admit",
			name: "Admit",
			type: "followup",
			postSubmit: "app_home",
			caseSelections: [
				{
					uuid: testUuid("admit-patient"),
					name: "Patient",
					tag: "selected",
					caseType: "patient",
					source: { kind: "choose", module: menu },
				},
			],
			caseOperations: [
				{ uuid: testUuid("admit-own"), id: "patient", action: "own" },
				{
					uuid: testUuid("admit-change"),
					id: "admission",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					retype: "admitted",
				},
			],
		};
		addFixtureField(draft, admit, {
			uuid: testUuid("ward"),
			id: "ward",
			kind: "text",
			label: proseText("Ward"),
		});
	});
	expect(automaticCarriedTypes(home, visit)?.get(selection)).toEqual(
		new Set(["patient", "doctor"]),
	);
	expect(runValidation(home, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const previous = produce(home, (draft) => {
		draft.forms[admit].postSubmit = "previous";
	});
	expect(automaticCarriedTypes(previous, visit)?.get(selection)).toEqual(
		new Set(["patient", "doctor", "admitted"]),
	);
	expect(runValidation(previous, LOOKUP_CONTEXT_UNAVAILABLE)).toMatchObject([
		{
			code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
			location: { formUuid: visit, field: saveNote },
			details: { reason: "type-change" },
		},
	]);
});

it("keeps a patient lookup when the earlier type change supplies its condition", async () => {
	const source = selectingDoctor(visits("int", "single_select", "lookup"));
	const patient = source.caseTypes?.find(({ name }) => name === "patient");
	if (!patient) throw new Error("Expected the patient type.");
	const path = ["nova_operations", "nova_condition_again", "again"] as const;
	const original = produce(source, (draft) => {
		draft.caseTypes?.push({ ...structuredClone(patient), name: "admitted" });
		const operations = draft.forms[visit].caseOperations;
		const again = operations?.[1];
		if (!operations || again?.action !== "update")
			throw new Error("Expected the second update.");
		again.caseType = "admitted";
		again.placement = { kind: "save-to-case", path: [...path] };
		operations.splice(1, 0, {
			uuid: testUuid("promote"),
			id: "promote",
			action: "update",
			caseType: "patient",
			target: { kind: "expression", expr: firstSelection() },
			condition: eq(formField(answer), literal(1)),
			retype: "admitted",
		});
	});
	const planned = planPlacements(original, visit).placements;
	expect(planned.get(testUuid("block-note"))).toMatchObject({
		held: true,
		placement: { kind: "save-to-case", path },
	});
	expect(runValidation(original, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const body = exportedBody(original);
	expectSelectedId(body, path.join("/"), "lookup");
	const result = readHqApp(await inputFor(body));
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	expect(result.defects).toEqual([]);
	const doc = result.draft.doc;
	const parent = Object.values(doc.forms).find(({ name }) => name === "Visit");
	const later = parent?.caseOperations?.find(
		(op) => op.caseType === "admitted",
	);
	expect(later).toMatchObject({
		action: "update",
		placement: { kind: "save-to-case", path },
		writes: [{ property }],
	});
	expect(later?.condition).toBeUndefined();
	const noteOf = (type: string) =>
		effectiveCaseTypes(doc)
			.find(({ name }) => name === type)
			?.properties.find(({ name }) => name === property);
	expect(noteOf("admitted")?.data_type).toBe("int");
	expect(noteOf("doctor")?.data_type).toBe("single_select");
	expectSelectedId(exportedBody(doc), path.join("/"), "lookup");

	// Without the producer's condition the extra group is a stale placement.
	const stale = produce(original, (draft) => {
		const promote = draft.forms[visit].caseOperations?.[1];
		if (promote?.action !== "update") throw new Error("Expected a promotion.");
		delete promote.condition;
	});
	expect(runValidation(stale, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
		expect.objectContaining({
			code: "HELD_PLACEMENT_INEXPRESSIBLE",
			details: expect.objectContaining({ reason: "block-shape" }),
		}),
	);
});

it("checks the replacement only when the edited change can take the Advanced load", () => {
	const id = testUuid("block-note");
	const original = selectingDoctor(visits("int", "single_select", "lookup"));
	const edited = (conditional: boolean) =>
		produce(original, (draft) => {
			const update = draft.forms[visit].caseOperations?.find(
				(op) => op.uuid === id,
			);
			if (update?.action !== "update") throw new Error("Expected an update.");
			delete update.placement;
			if (conditional) update.condition = eq(formField(answer), literal(1));
		});
	const placement = (doc: BlueprintDoc) =>
		planPlacements(doc, visit).placements.get(id)?.placement.kind;
	const guarded = edited(true);
	expect(placement(guarded)).toBe("save-to-case");
	expect(runValidation(guarded, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);

	const direct = edited(false);
	expect(placement(direct)).toBe("advanced");
	expect(runValidation(direct, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
		expect.objectContaining({
			code: "FIELD_KIND_PROPERTY_TYPE_MISMATCH",
			location: expect.objectContaining({
				formUuid: shared,
				fieldUuid: answer,
			}),
			details: expect.objectContaining({
				caseType: "doctor",
				property,
				declaredDataType: "single_select",
			}),
		}),
	);
});

it("refuses the same answer on a doctor selected by the shared entry", () => {
	const doc = selectingDoctor(visitsWithCreate());
	expect(
		runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
			({ code }) => code === "FIELD_KIND_PROPERTY_TYPE_MISMATCH",
		),
	).toMatchObject([
		{
			location: { formUuid: shared, fieldUuid: answer },
			details: { caseType: "doctor", property, declaredDataType: "int" },
		},
	]);
});

it.each([
	["doctor", "create"],
	["patient", "create"],
	["doctor", "update"],
	["patient", "update"],
] as const)(
	"checks the shared update's Hidden Value with %s primary and %s first",
	(firstType, first) => {
		const hidden = testUuid("calculated-note");
		const calculate = (otherwise: number | string) =>
			ifExpr(
				eq(formField(answer), literal("x")),
				term(literal(7)),
				term(literal(otherwise)),
			);
		const update: CaseOperation = {
			uuid: testUuid("update-selected"),
			id: "update_selected",
			action: "update",
			target: { kind: "session" },
			caseType: "patient",
			writes: [{ property, value: term(formField(hidden)) }],
		};
		const doc = produce(visitsWithCreate(), (draft) => {
			addFixtureField(draft, visit, {
				kind: "hidden",
				id: "calculated_note",
				uuid: hidden,
				calculate: calculate("blue"),
			});
			const [own, create] = draft.forms[visit].caseOperations ?? [];
			if (
				own?.action !== "own" ||
				create?.action !== "create" ||
				!create.typeChoice
			)
				throw new Error("Expected a visit and a choice of case to create.");
			delete own.writes;
			create.caseType = firstType;
			create.typeChoice.otherwise =
				firstType === "doctor" ? "patient" : "doctor";
			create.writes = [{ property, value: term(formField(hidden)) }];
			draft.forms[visit].caseOperations =
				first === "create" ? [own, create, update] : [own, update, create];
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const doctor = selectingDoctor(doc);
		expect(runValidation(doctor, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				location: expect.objectContaining({ formUuid: shared }),
				details: expect.objectContaining({
					operationUuid: update.uuid,
					checkCode: "expected-value",
				}),
				message: expect.stringContaining(
					"'text', which cannot be stored as 'int'",
				),
			}),
		);
		const numeric = produce(doctor, (draft) => {
			const field = draft.fields[hidden];
			if (field.kind !== "hidden") throw new Error("Expected a Hidden Value.");
			field.calculate = calculate(8);
		});
		expect(runValidation(numeric, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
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
