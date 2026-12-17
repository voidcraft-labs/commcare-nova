import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { formCaseSelections } from "../advancedEntryDatums";
import {
	orderCaseSelections,
	orderSelectionIndex,
} from "../caseSelectionIdentity";
import { literal, term } from "../expression/builders";
import { implicitFormSelectionId } from "../formEntryCases";
import type { CaseTarget } from "../forms";
import type { Uuid } from "../uuid";
import { chosen, chosenCase, chosenCaseDoc } from "./chosenCaseFixture";

const form = chosen.memberForm;
const session = { kind: "session" } as const;
const byMenu: CaseTarget = {
	kind: "expression",
	expr: chosenCase(chosen.members),
};
const byChoice = (selection: Uuid): CaseTarget => ({
	kind: "expression",
	expr: term({
		kind: "session-datum",
		datum: { kind: "form-selection", selection },
	}),
});

describe("case identities available before link resolution", () => {
	it("keeps implicit menu IDs and order when the choices are made explicit", () => {
		let doc = chosenCaseDoc();
		const menus = [chosen.villages, chosen.households, chosen.members];
		const ids = menus.map((menu) => implicitFormSelectionId(form, menu));
		const check = () => {
			const rows = orderCaseSelections(doc, form);
			expect(rows.map((row) => row.uuid)).toEqual(ids);
			expect(rows.map((row) => row.caseType)).toEqual([
				"village",
				"household",
				"member",
			]);
			expect(orderSelectionIndex(doc, form, byChoice(ids[1]))).toBe(1);
			expect(orderSelectionIndex(doc, form, byMenu)).toBe(2);
			expect(orderSelectionIndex(doc, form, session)).toBe(2);
		};
		check();
		const derived = formCaseSelections(doc, form);
		doc = editDoc(doc, (draft) => {
			draft.forms[form].caseSelections = [...derived];
		});
		check();
	});

	it("finds the session even when a menu supplies two choices", () => {
		let doc = chosenCaseDoc();
		const first = {
			...formCaseSelections(doc, form)[2],
			source: { kind: "choose" as const, module: chosen.members },
		};
		const second = testUuid("second-member");
		doc = editDoc(doc, (doc) => {
			doc.forms[form].caseSelections = [
				first,
				{ ...first, uuid: second, tag: "second" },
				{
					...first,
					uuid: testUuid("calculated-member"),
					tag: "calculated",
					source: { kind: "expression", value: term(literal("member-id")) },
				},
			];
		});
		expect(orderSelectionIndex(doc, form, byMenu)).toBeUndefined();
		expect(orderSelectionIndex(doc, form, byChoice(first.uuid))).toBe(0);
		expect(orderSelectionIndex(doc, form, byChoice(second))).toBe(1);
		expect(orderSelectionIndex(doc, form, session)).toBe(1);
		doc = editDoc(doc, (doc) => {
			doc.forms[form].caseSelections = [];
		});
		expect(orderCaseSelections(doc, form)).toEqual([]);
		expect(orderSelectionIndex(doc, form, session)).toBeUndefined();
	});

	it("finds the parent's session choice under a shared entry's new type and source", () => {
		const chosenDoc = chosenCaseDoc();
		const entry = testUuid("another-member-visit");
		const selection = implicitFormSelectionId(form, chosen.members);
		const doc = editDoc(chosenDoc, (doc) => {
			doc.forms[entry] = {
				uuid: entry,
				id: "another_visit",
				name: "Another visit",
				type: "followup",
				shadowOf: {
					form,
					selections: [
						{
							kind: "replace",
							selection,
							caseType: "household",
							source: {
								kind: "expression",
								value: term(literal("household-id")),
							},
						},
					],
				},
			};
			doc.formOrder[chosen.members].push(entry);
			doc.fieldOrder[entry] = [];
		});
		expect(orderCaseSelections(doc, entry)).toMatchObject([
			{
				uuid: selection,
				caseType: "household",
				source: { kind: "expression" },
			},
		]);
		expect(orderSelectionIndex(doc, entry, byChoice(selection))).toBe(0);
		expect(orderSelectionIndex(doc, entry, byMenu)).toBeUndefined();
		expect(orderSelectionIndex(doc, entry, session)).toBe(0);
	});
});
