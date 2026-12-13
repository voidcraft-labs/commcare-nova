import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { applyMutations } from "@/lib/doc/mutations";
import { sharedFormMutations } from "@/lib/doc/scaffolds";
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

describe("navigation through shared form entries", () => {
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

	it("qualifies a missing own change once on the original follow-up", () => {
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

	it("checks the original form's case type and question IDs across menus", () => {
		const doc = sharedRegistration();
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
		});
	});
});
