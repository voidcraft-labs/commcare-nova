import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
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

function ordinarySurvey(
	label: "patient" | "commcare-user",
	change: "removal" | "answer" | "external ID",
	value: Expression = firstId,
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
			draft.forms[parent].caseOperations = [
				{
					action: "update",
					uuid: save,
					id: "save",
					caseType: label,
					target: {
						kind: "expression",
						expr: term({
							kind: "session-datum",
							datum: { kind: "form-selection", selection },
						}),
					},
					placement: {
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
	return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
}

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
							type: "followup",
							fields: [{ uuid: note, kind: "text", id: "note" }],
						},
					],
				},
				{
					uuid: visits,
					name: "Visits",
					caseType: "visit",
					caseListConfig: { ...list(), additionalCaseTypes: ["clinic"] },
					forms: [{ uuid: shared, name: "Visit note", type: "followup" }],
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
			draft.forms[parent].caseOperations = [
				{
					action: "own",
					uuid: save,
					id: "save",
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "save"],
					},
					writes: [{ property: "note", value }],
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
	assertAdmittedDoc(doc);
	return mutationCommitVerdict(
		doc,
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
