/**
 * A whole-app answer about a document that can still be written (a mutation
 * batch's draft) is asked of a settled copy of it (`settledCopyOf`), and is
 * the answer for the document as it stands at that question. Nothing is kept
 * under the draft, so a write after one question is seen by the next,
 * whichever derivation asks first.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { addFixtureField, buildDoc } from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc } from "../blueprint";
import { formCaseWriteViews } from "../caseWriteViews";
import {
	effectiveCaseTypes,
	entryCaseTypes,
	materializableCaseTypes,
} from "../effectiveCaseTypes";
import {
	expressionFacts,
	formExpressionFacts,
	referencedCountResults,
	untypedExpressionFacts,
} from "../expression/context";
import { formStructure } from "../expression/formStructure";
import {
	inferExpressionTypes,
	inferenceFingerprint,
} from "../expression/inference";
import { proseText } from "../prose";
import { settledCopyOf } from "../settled";
import {
	collectTranslationUnits,
	formTranslationUnits,
	snapshotTranslationUnits,
} from "../translationUnits";

const MENU = testUuid("draft-answers-menu");
const FORM = testUuid("draft-answers-form");
const WRITER = testUuid("draft-answers-stage");

/** A patient menu whose registration names the case; `stage` is declared
 *  with no type and no form saves it yet. */
function clinic(): BlueprintDoc {
	return buildDoc({
		appName: "Clinic",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{
						name: "stage",
						label: proseText("Stage"),
						options: [{ value: "a", label: proseText("Early") }],
					},
				],
			},
		],
		modules: [
			{
				uuid: MENU,
				name: "Patients",
				caseType: "patient",
				forms: [
					{
						uuid: FORM,
						name: "Register",
						type: "registration",
						fields: [
							{
								kind: "text",
								id: "name",
								uuid: testUuid("draft-answers-name"),
								caseWrite: { caseType: "patient", property: "case_name" },
							},
						],
					},
				],
			},
		],
	});
}

/** Every whole-app answer kept by document, as comparable data. */
function answers(doc: BlueprintDoc) {
	return {
		inference: inferExpressionTypes(doc).caseTypes,
		fingerprint: inferenceFingerprint(doc),
		effective: effectiveCaseTypes(doc),
		materializable: materializableCaseTypes(doc),
		entry: entryCaseTypes(doc),
		units: collectTranslationUnits(doc).map((unit) => unit.id),
		snapshotUnits: [...snapshotTranslationUnits(doc).keys()],
		formUnits: [...formTranslationUnits(doc, FORM).keys()],
		structure: [...(formStructure(doc, FORM)?.fields.keys() ?? [])],
		writeViews: formCaseWriteViews(doc, FORM),
		untyped: untypedExpressionFacts(doc).options,
		facts: expressionFacts(doc).caseTypes,
		formFacts: [...(formExpressionFacts(doc, FORM)?.fields.keys() ?? [])],
		counts: referencedCountResults(doc, FORM),
	};
}

describe("a whole-app answer asked of a draft", () => {
	it("is the answer for the draft as it stands at each question", () => {
		const doc = clinic();
		let asked: ReturnType<typeof answers> | undefined;
		const written = produce(doc, (draft) => {
			const before = answers(settledCopyOf(draft));
			expect(before).toEqual(answers(doc));
			// A choice question that saves `stage`: the property takes the
			// choice's type, and its choice now owns a translation unit.
			addFixtureField(draft, FORM, {
				kind: "single_select",
				uuid: WRITER,
				id: "stage",
				label: proseText("Stage"),
				optionsSource: {
					kind: "inline",
					options: [
						{
							uuid: testUuid("draft-answers-a"),
							value: "a",
							label: proseText("Early"),
						},
					],
				},
			});
			const own = draft.forms[FORM].caseOperations?.[0];
			if (own === undefined) throw new Error("Register saves no case.");
			own.writes = [
				...(own.writes ?? []),
				{
					property: "stage",
					value: {
						kind: "term",
						term: { kind: "field", uuid: WRITER },
					},
				},
			];
			asked = answers(settledCopyOf(draft));
		});
		expect(asked).toEqual(answers(written));
		expect(asked).not.toEqual(answers(doc));
	});
});
