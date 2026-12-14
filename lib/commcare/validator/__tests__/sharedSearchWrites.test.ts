import { produce } from "immer";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { planPlacements } from "@/lib/commcare/placement";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	NEW_APP_SETTINGS,
	type Platform,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	coalesce,
	concat,
	type Expression,
	formField,
	literal,
	term,
} from "@/lib/domain/expression";
import { runValidation } from "../runner";

const parent = testUuid("record-note");
const shared = testUuid("visit-note");
const selection = testUuid("household-choice");
const note = testUuid("note");
const save = testUuid("save-note");
const visits = testUuid("visits");

const first = testUuid("first-choice");
const firstId = term({
	kind: "session-datum",
	datum: { kind: "form-selection", selection: first },
});
const destination = {
	kind: "expression" as const,
	expr: term({
		kind: "session-datum",
		datum: { kind: "form-selection", selection },
	}),
};

type Load = "planned" | "held";

function advancedLoad(doc: ReturnType<typeof buildDoc>, load: Load) {
	const { placement } = planPlacements(doc, parent).placements.get(save) ?? {};
	if (placement?.kind !== "advanced") throw new Error("Expected a load.");
	if (load === "planned") return doc;
	const held = produce(doc, (draft) => {
		const operation = draft.forms[parent].caseOperations?.find(
			(op) => op.uuid === save,
		);
		if (!operation) throw new Error("Expected a saved change.");
		operation.placement = placement;
	});
	expect(planPlacements(held, parent).placements.get(save)?.held).toBe(true);
	return held;
}

function ordinarySurvey(
	label: "patient" | "commcare-user",
	change: "removal" | "answer" | "external ID" | "close",
	value: Expression = firstId,
	load?: Load,
) {
	const worker = label === "patient";
	const doc = buildDoc(
		{
			workerProperties: ["visit_note"],
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "visit_note", label: "Note", data_type: "text" },
					],
				},
			],
			modules: [
				{
					uuid: visits,
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: parent,
							name: "Record visit",
							type: "survey",
							fields: [{ uuid: note, kind: "text", id: "note" }],
						},
					],
				},
			],
		},
		(draft) => {
			draft.modules[visits].heldKind = "advanced";
			draft.forms[parent].caseSelections = [
				{
					uuid: first,
					name: worker ? "Worker" : "Patient",
					tag: "first",
					caseType: worker ? "commcare-user" : "patient",
					source: worker
						? { kind: "worker-record" }
						: { kind: "choose", module: visits },
				},
				{
					uuid: selection,
					name: "Destination",
					tag: "destination",
					caseType: label,
					source: { kind: "expression", value },
				},
			];
			const target = {
				uuid: save,
				id: "save",
				caseType: label,
				target: destination,
			};
			if (change === "close") {
				draft.forms[parent].caseOperations = [{ ...target, action: "close" }];
				return;
			}
			draft.forms[parent].caseOperations = [
				{
					...target,
					action: "update",
					placement: load
						? undefined
						: {
								kind: "save-to-case",
								path: ["nova_operations", "save"],
								directSelectionId: true,
							},
					...(change === "removal"
						? {
								links: [
									{
										identifier: "former",
										target: null,
										targetType: "",
										relationship: "child" as const,
										nativeIndex: "empty" as const,
									},
								],
							}
						: {
								writes: [
									{
										property:
											change === "answer" ? "visit_note" : "external_id",
										value: term(formField(note)),
									},
								],
							}),
				},
			];
		},
	);
	return runValidation(
		load ? advancedLoad(doc, load) : doc,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
}

it.each(["planned", "held"] as const)(
	"protects the worker ID when an ordinary survey closes an Advanced choice (%s)",
	(load) => {
		const patient = coalesce(term(literal("patient-1")), firstId);
		expect(ordinarySurvey("patient", "close", patient, load)).toEqual([]);
		expect(ordinarySurvey("patient", "answer", firstId, load)).toEqual([]);
		expect(ordinarySurvey("patient", "close", firstId, load)).toMatchObject([
			{
				code: "CASE_OPERATION_TARGET_INVALID",
				location: { formUuid: parent, field: save },
				details: { reason: "worker-record-type" },
			},
		]);
	},
);

it("checks the ID an ordinary survey uses for a retained removal", () => {
	// Loading the worker is safe if the calculation never uses that ID.
	const patient = coalesce(term(literal("patient-1")), firstId);
	expect(ordinarySurvey("patient", "removal", patient)).toEqual([]);
	const location = { formUuid: parent, field: save };
	expect(ordinarySurvey("patient", "removal")).toMatchObject([
		{
			code: "CASE_OPERATION_TARGET_INVALID",
			location,
			message: expect.stringContaining("change the worker record’s case type"),
		},
		{
			code: "CASE_OPERATION_TARGET_INVALID",
			location,
			details: { reason: "worker-record-facet", facet: "links" },
		},
	]);
});

it("keeps ordinary survey answers but prevents a guard turning a patient into a worker", () => {
	expect(ordinarySurvey("commcare-user", "answer")).toEqual([]);
	expect(ordinarySurvey("commcare-user", "external ID")).toMatchObject([
		{
			code: "CASE_OPERATION_TARGET_INVALID",
			location: { formUuid: parent, field: save },
			message: expect.stringContaining(
				"turn the selected case into a worker record",
			),
		},
	]);
});

it("admits an ordinary answer when a calculation can return either type", () => {
	// Lowercasing can preserve the worker ID or name a different case.
	const either: Expression = {
		kind: "call",
		fn: "lower-case",
		args: [firstId],
	};
	expect(ordinarySurvey("patient", "answer", either)).toEqual([]);
	expect(ordinarySurvey("patient", "external ID", either)).toMatchObject([
		{
			code: "CASE_OPERATION_TARGET_INVALID",
			location: { formUuid: parent, field: save },
			message: expect.stringContaining("change the worker record’s case type"),
		},
	]);
});

function addVisitSearch(
	value: Expression,
	clinicNote: "text" | "date",
	runsOnlyOn: Platform,
	load?: Load,
) {
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const record = (name: string, data_type: "text" | "date") => ({
		name,
		properties: [{ name: "note", label: "Note", data_type }],
	});
	const doc = buildDoc(
		{
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn },
			caseTypes: [
				record("household", "text"),
				record("visit", "text"),
				record("clinic", clinicNote),
			],
			modules: [
				{
					name: "Households",
					caseType: "household",
					caseListConfig: list(),
					forms: [
						{
							uuid: parent,
							name: "Record note",
							type: load ? "survey" : "followup",
							fields: [{ uuid: note, kind: "text", id: "note" }],
						},
					],
				},
				{
					uuid: visits,
					name: "Visits",
					caseType: "visit",
					caseListConfig: { ...list(), additionalCaseTypes: ["clinic"] },
					forms: [
						{
							uuid: shared,
							name: "Visit note",
							type: load ? "survey" : "followup",
						},
					],
				},
			],
		},
		(draft) => {
			const [households] = draft.moduleOrder;
			draft.modules[households].heldKind = "advanced";
			draft.modules[visits].heldKind = "advanced";
			draft.forms[parent].caseSelections = [
				{
					uuid: selection,
					name: "Household",
					tag: "destination",
					caseType: "household",
					source: { kind: "choose", module: households },
				},
			];
			const update = {
				uuid: save,
				id: "save",
				writes: [{ property: "note", value }],
			};
			draft.forms[parent].caseOperations = [
				load
					? {
							...update,
							action: "update",
							caseType: "household",
							target: destination,
						}
					: {
							...update,
							action: "own",
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "save"],
							},
						},
			];
			draft.forms[shared].shadowOf = {
				form: parent,
				selections: [
					{
						kind: "replace",
						selection,
						caseType: "visit",
						source: { kind: "choose", module: visits },
					},
				],
			};
		},
	);
	// Advanced browse offers only visits. Standalone Search can supply a clinic.
	const before = load ? advancedLoad(doc, load) : doc;
	assertAdmittedDoc(before);
	return mutationCommitVerdict(
		before,
		[
			{
				kind: "addSearchInput",
				moduleUuid: visits,
				searchInput: simpleSearchInputDef(
					testUuid("visit-id"),
					"case_id",
					"Visit ID",
					"text",
					"case_id",
				),
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
}

it.each(["planned", "held"] as const)(
	"checks an answer saved directly by the shared entry’s Advanced choice (%s)",
	(load) => {
		const answer = term(formField(note));
		expect(addVisitSearch(answer, "text", "android", load).ok).toBe(true);
		expect(addVisitSearch(answer, "date", "android", load)).toMatchObject({
			ok: false,
			findings: [
				{
					code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
					location: { formUuid: parent, field: save },
				},
			],
		});
	},
);

it.each([
	["a text answer", term(formField(note))],
	["a calculation", concat(term(literal("Visit ")), term(formField(note)))],
] as const)(
	"checks %s saved by Visit note when Android Search can supply a clinic",
	(_, value) => {
		expect(addVisitSearch(value, "text", "android").ok).toBe(true);
		// Web Apps checks the returned ID against the original visit list.
		expect(addVisitSearch(value, "date", "web-apps").ok).toBe(true);
		expect(addVisitSearch(value, "date", "android")).toMatchObject({
			ok: false,
			findings: [
				{
					code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
					location: { formUuid: parent, field: save },
				},
			],
		});
	},
);
