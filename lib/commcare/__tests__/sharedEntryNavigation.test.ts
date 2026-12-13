import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { sharedWorkerEntry } from "@/lib/__tests__/sharedWorkerEntry";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { applyMutations } from "@/lib/doc/mutations";
import { sharedFormMutations } from "@/lib/doc/scaffolds";
import { caseEntryTypes } from "@/lib/domain/caseLinkOwners";
import {
	coalesce,
	type Expression,
	literal,
	term,
} from "@/lib/domain/expression";
import { sharedVisitsBlueprint } from "@/proof/targeted/documents/sharedVisitEntries";
import {
	formLinkActionsBuildable,
	moduleFrameActionsBuildable,
} from "../formLinkProjection";
import { readPreviousTaskProjection } from "../previousTaskProjection";
import { runValidation } from "../validator/runner";
import {
	advancedFixture,
	HOUSEHOLDS,
	UNDER_TEST as REGISTER,
	read,
	U,
	VISIT_REVIEW,
	VISITS,
} from "./advancedPlacementFixture";

const ENTRY = testUuid("register-from-visits");
const self = [{ target: { type: "this-form" } }] as const;

// The original registration lives outside the entry's menu and its ancestors.
function sharedRegistration() {
	const { doc } = advancedFixture({
		formType: "registration",
		operations: () => [
			{
				action: "own",
				uuid: testUuid("register-household"),
				id: "household",
				name: read("name"),
			},
		],
		configure: (draft) => {
			draft.modules[VISITS].heldKind = "advanced";
		},
	});
	const entry = sharedFormMutations(doc, VISITS, REGISTER, { uuid: ENTRY });
	if (!entry) throw new Error("Expected a shared registration in Visits.");
	return produce(doc, (draft) => {
		applyMutations(draft, entry.mutations);
	});
}

function workerVisit(
	change: Parameters<typeof sharedWorkerEntry>[1],
	reverse: boolean,
	calculated: boolean,
) {
	const fixture = sharedWorkerEntry("worker-visit", change, reverse);
	if (!calculated) return fixture;
	const { form, shared } = fixture;
	const doc = produce(fixture.doc, (draft) => {
		const original = draft.forms[form].caseSelections?.[0];
		const entry = draft.forms[shared].shadowOf;
		const replacement = entry?.selections[0];
		if (!original || !entry || replacement?.kind !== "replace")
			throw new Error("Expected the shared visit’s replacement choice.");
		// Keep the original type label but supply the other list's ID.
		const choice = testUuid("chosen-record");
		entry.selections.unshift({
			kind: "add",
			uuid: choice,
			name: "Chosen record",
			tag: "chosen",
			caseType: replacement.caseType,
			source: replacement.source,
		});
		replacement.caseType = original.caseType;
		replacement.source = {
			kind: "expression",
			value: term({
				kind: "session-datum",
				datum: { kind: "form-selection", selection: choice },
			}),
		};
	});
	return { ...fixture, doc };
}

describe("navigation through shared form entries", () => {
	it.each([
		{ reverse: false, calculated: false },
		{ reverse: true, calculated: false },
		{ reverse: false, calculated: true },
		{ reverse: true, calculated: true },
	])(
		"allows an ordinary answer but prevents a shared entry changing the worker type (reverse $reverse, calculated $calculated)",
		({ reverse, calculated }) => {
			const accepted = workerVisit("ordinary answer", reverse, calculated);
			expect(runValidation(accepted.doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual(
				[],
			);
			for (const change of ["implicit update", "external ID guard"] as const) {
				const { doc, shared, op } = workerVisit(change, reverse, calculated);
				expect(
					runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE),
					change,
				).toMatchObject([
					{
						code: "CASE_OPERATION_TARGET_INVALID",
						location: { formUuid: shared, field: op },
						message: expect.stringContaining(
							reverse
								? "change the worker record’s case type"
								: "turn the selected case into a worker record",
						),
					},
				]);
			}
		},
	);

	it.each(["ordinary answer", "implicit update", "external ID guard"] as const)(
		"checks a worker ID with a fallback when no menu lists workers (%s)",
		(change) => {
			const { doc, form, shared, op } = workerVisit(change, true, true);
			const replacement = doc.forms[shared].shadowOf?.selections[1];
			if (replacement?.source.kind !== "expression")
				throw new Error("Expected a calculated choice.");
			const workerId = replacement.source.value;
			const patientId = term(literal("patient-1"));
			const cast: Expression = { kind: "call", fn: "string", args: [workerId] };
			const lower = (value: Expression): Expression => ({
				kind: "call",
				fn: "lower-case",
				args: [value],
			});
			const opening = (value: Expression) =>
				produce(doc, (draft) => {
					const menu = draft.modules[draft.moduleOrder[1]];
					menu.name = "Visits";
					menu.caseType = "patient";
					const choices = draft.forms[shared].shadowOf?.selections;
					const worker = choices?.[0];
					const record = choices?.[1];
					if (worker?.kind !== "add" || record?.source.kind !== "expression")
						throw new Error("Expected the worker ID and calculated choice.");
					worker.source = { kind: "worker-record" };
					record.source.value = value;
				});
			// A nonblank literal first leaves the worker ID unreachable,
			// including when the entire calculation is transformed.
			for (const value of [
				coalesce(patientId, workerId),
				coalesce(patientId, cast),
				lower(coalesce(patientId, workerId)),
			])
				expect(
					runValidation(opening(value), LOOKUP_CONTEXT_UNAVAILABLE),
				).toEqual([]);
			for (const value of [
				coalesce(workerId, patientId),
				cast,
				coalesce(cast, patientId),
				lower(workerId),
			]) {
				const selected = opening(value);
				const findings = runValidation(selected, LOOKUP_CONTEXT_UNAVAILABLE);
				if (change === "ordinary answer") expect(findings).toEqual([]);
				else
					expect(findings).toMatchObject([
						{
							code: "CASE_OPERATION_TARGET_INVALID",
							location: { formUuid: shared, field: op },
							message: expect.stringContaining(
								"change the worker record’s case type",
							),
						},
					]);
			}
			// Lowercasing can preserve the ID or give a different record's ID.
			expect(
				caseEntryTypes(opening(lower(workerId)), form, shared).get(op),
			).toEqual(new Set(["commcare-user", "patient"]));
		},
	);

	it("checks a retained removal on the calculated worker ID, even without answer writes", () => {
		const { doc, form, shared, op } = workerVisit(
			"implicit update",
			true,
			true,
		);
		const removal = produce(doc, (draft) => {
			const own = draft.forms[form].caseOperations?.[0];
			if (own?.action !== "own") throw new Error("Expected the saved visit.");
			own.links = [
				{
					identifier: "former",
					target: null,
					targetType: "",
					nativeIndex: "empty",
					relationship: "child",
				},
			];
		});
		// The same worker picker can safely supply a different opening choice.
		const patient = produce(removal, (draft) => {
			const replacement = draft.forms[shared].shadowOf?.selections[1];
			if (replacement?.kind !== "replace")
				throw new Error("Expected the shared visit’s replacement choice.");
			replacement.source = { kind: "choose", module: draft.moduleOrder[0] };
		});
		expect(runValidation(patient, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const location = { formUuid: shared, field: op };
		expect(runValidation(removal, LOOKUP_CONTEXT_UNAVAILABLE)).toMatchObject([
			{
				code: "CASE_OPERATION_TARGET_INVALID",
				location,
				message: expect.stringContaining(
					"change the worker record’s case type",
				),
			},
			{
				code: "CASE_OPERATION_TARGET_INVALID",
				location,
				details: { reason: "worker-record-facet", facet: "links" },
			},
		]);
	});

	it("reopens the shared follow-up's last picker with its own earlier choices", () => {
		const doc = sharedVisitsBlueprint("shared-navigation");
		const [people] = doc.moduleOrder;
		const [visit, referral] = doc.formOrder[people];
		const patient = doc.forms[visit].caseSelections?.[1];
		const contact = doc.forms[referral].shadowOf?.selections[1];
		if (!patient || contact?.kind !== "add")
			throw new Error("Expected the patient and added contact choices.");
		expect(formLinkActionsBuildable(doc, referral, self)).toBe(true);
		expect(readPreviousTaskProjection(doc, referral)).toMatchObject({
			kind: "resolved",
			projection: {
				destination: {
					kind: "record-selection",
					moduleUuid: people,
					formUuid: referral,
					selectingModuleUuids: [people],
				},
				retainedSelections: [
					{ selectionUuids: [patient.uuid] },
					{ selectionUuids: [contact.uuid] },
				],
			},
		});
	});

	it("keeps the registration and its ordinary neighbor on their own routes", () => {
		const doc = sharedRegistration();
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(formLinkActionsBuildable(doc, ENTRY, self)).toBe(true);
		expect(formLinkActionsBuildable(doc, VISIT_REVIEW, self)).toBe(true);
		expect(readPreviousTaskProjection(doc, ENTRY)).toEqual({
			kind: "resolved",
			projection: {
				destination: { kind: "menu", moduleUuid: VISITS },
				retainedSelections: [],
			},
		});
		expect(readPreviousTaskProjection(doc, VISIT_REVIEW)).toMatchObject({
			kind: "resolved",
			projection: {
				destination: {
					kind: "record-selection",
					moduleUuid: VISITS,
					formUuid: VISIT_REVIEW,
					selectingModuleUuids: [VISITS],
				},
			},
		});
	});

	it.each(["missing", "different type"] as const)(
		"reports the entry when its original form is unavailable (%s)",
		(fault) => {
			const doc = produce(sharedRegistration(), (draft) => {
				if (fault === "missing")
					draft.forms[ENTRY].shadowOf = {
						form: testUuid("absent"),
						selections: [],
					};
				else draft.forms[ENTRY].type = "followup";
			});
			expect(formLinkActionsBuildable(doc, ENTRY, self)).toBe(false);
			expect(readPreviousTaskProjection(doc, ENTRY)).toMatchObject({
				kind: "incomplete",
				findings: [
					{ code: "FORM_ENTRY_SETUP", moduleUuid: VISITS, formUuid: ENTRY },
				],
			});
		},
	);

	it.each(["missing choice", "unlisted menu"] as const)(
		"withholds a shared entry with a broken opening choice (%s)",
		(fault) => {
			const doc = sharedVisitsBlueprint("unavailable-choice");
			const [people] = doc.moduleOrder;
			const [, referral] = doc.formOrder[people];
			const broken = produce(doc, (draft) => {
				const choices = draft.forms[referral].shadowOf?.selections;
				if (choices?.[0]?.kind !== "replace" || choices[1]?.kind !== "add")
					throw new Error("Expected a replacement and a second choice.");
				if (fault === "missing choice") {
					choices[0].selection = testUuid("missing-replacement");
				} else {
					const module = testUuid("unlisted");
					draft.modules[module] = { ...draft.modules[people], uuid: module };
					choices[1].source = { kind: "choose", module };
				}
			});
			expect(formLinkActionsBuildable(broken, referral, self)).toBe(false);
			expect(readPreviousTaskProjection(broken, referral)).toMatchObject({
				kind: "incomplete",
				findings: [{ code: "FORM_ENTRY_SETUP", formUuid: referral }],
			});
		},
	);

	it("reports a missing case change once on the original follow-up", () => {
		const doc = sharedVisitsBlueprint("missing-change");
		const [people] = doc.moduleOrder;
		const [visit, referral] = doc.formOrder[people];
		const broken = produce(doc, (draft) => {
			delete draft.forms[visit].caseOperations;
		});
		expect(formLinkActionsBuildable(broken, referral, self)).toBe(false);
		expect(readPreviousTaskProjection(broken, referral)).toMatchObject({
			kind: "incomplete",
			findings: [
				{ code: "CASE_OWN_OPERATION", moduleUuid: people, formUuid: visit },
			],
		});
	});

	it("keeps the unnamed registration's metadata available but withholds navigation", () => {
		const doc = produce(sharedRegistration(), (draft) => {
			const own = draft.forms[REGISTER].caseOperations?.[0];
			if (own?.action !== "own") throw new Error("Expected a registration.");
			delete own.name;
		});
		expect(moduleFrameActionsBuildable(doc, [VISITS], true)).toBe(true);
		expect(formLinkActionsBuildable(doc, VISIT_REVIEW, self)).toBe(false);
		expect(readPreviousTaskProjection(doc, VISIT_REVIEW)).toMatchObject({
			kind: "incomplete",
			findings: [
				{
					code: "CASE_CREATE_NAME_MISSING",
					moduleUuid: HOUSEHOLDS,
					formUuid: REGISTER,
				},
			],
		});
	});

	it("checks that the shared entry still has its own Advanced menu", () => {
		const broken = produce(sharedRegistration(), (draft) => {
			delete draft.modules[VISITS].heldKind;
		});
		expect(formLinkActionsBuildable(broken, ENTRY, self)).toBe(false);
		expect(readPreviousTaskProjection(broken, ENTRY)).toMatchObject({
			kind: "incomplete",
			findings: [
				{ code: "FORM_ENTRY_SETUP", moduleUuid: VISITS, formUuid: ENTRY },
			],
		});
	});

	it("checks the original form's case type and question IDs across menus", () => {
		const doc = sharedRegistration();
		const absent = produce(doc, (draft) => {
			delete draft.modules[HOUSEHOLDS].caseType;
		});
		expect(formLinkActionsBuildable(absent, ENTRY, self)).toBe(false);
		expect(readPreviousTaskProjection(absent, ENTRY)).toMatchObject({
			kind: "incomplete",
			findings: [
				{ code: "NO_CASE_TYPE", moduleUuid: HOUSEHOLDS, formUuid: REGISTER },
			],
		});
		const badField = produce(doc, (draft) => {
			draft.fields[U("name")].id = "invalid name";
		});
		expect(formLinkActionsBuildable(badField, ENTRY, self)).toBe(false);
		const badType = produce(doc, (draft) => {
			draft.modules[HOUSEHOLDS].caseType = "invalid type";
		});
		expect(formLinkActionsBuildable(badType, ENTRY, self)).toBe(false);
		expect(readPreviousTaskProjection(badType, ENTRY)).toMatchObject({
			kind: "incomplete",
			findings: [
				{
					code: "INVALID_CASE_TYPE_FORMAT",
					moduleUuid: HOUSEHOLDS,
					formUuid: REGISTER,
				},
			],
		});
	});
});
