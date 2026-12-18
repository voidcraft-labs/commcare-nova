/**
 * A translation a person has is kept through the batches that carry their app:
 * the birth batch that brings an app in from CommCare HQ, reduced as one
 * batch from the empty document, and the rename of a case property whose
 * choices are translated. Each test reads the document the commit gate
 * admits, which is the document production stores.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { emptyBlueprintDoc } from "@/lib/doc/scaffolds";
import type { BlueprintDoc } from "@/lib/doc/types";
import { plainColumn } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import {
	casePropertyOptionTranslationUnitId,
	translationUnitsById,
} from "@/lib/domain/translationUnits";

const EARLY_IN_FRENCH = proseText("Précoce");

/** What writes `stage` in the registration form. */
type StageWriter = "single_select" | "none";

/**
 * A clinic app in English and French. The patient case's `stage` property has
 * one choice, `a` ("Early"), whose label is translated into French, and the
 * case list shows `stage` by its choices' labels.
 */
function clinicApp(input: {
	readonly declaredType: boolean;
	readonly writer: StageWriter;
}): BlueprintDoc {
	const built = buildDoc({
		appName: "Clinic",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{
						name: "stage",
						label: proseText("Stage"),
						...(input.declaredType ? { data_type: "single_select" } : {}),
						options: [{ value: "a", label: proseText("Early") }],
					},
				],
			},
		],
		modules: [
			{
				uuid: testUuid("clinic-module"),
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						plainColumn(testUuid("clinic-name-column"), "case_name", "Name"),
						plainColumn(testUuid("clinic-stage-column"), "stage", "Stage"),
					],
					searchInputs: [],
				},
				forms: [
					{
						uuid: testUuid("clinic-form"),
						name: "Register",
						type: "registration",
						fields: [
							{
								kind: "text",
								id: "name",
								uuid: testUuid("clinic-name"),
								caseWrite: { caseType: "patient", property: "case_name" },
							},
							...(input.writer === "single_select"
								? [
										{
											kind: "single_select" as const,
											id: "stage",
											uuid: testUuid("clinic-stage"),
											options: [
												{
													uuid: testUuid("clinic-stage-a"),
													value: "a",
													label: "Early",
												},
											],
											caseWrite: { caseType: "patient", property: "stage" },
										},
									]
								: []),
						],
					},
				],
			},
		],
	});
	const unitId = casePropertyOptionTranslationUnitId("patient", "stage", "a");
	const unit = translationUnitsById(built).get(unitId);
	if (unit === undefined)
		throw new Error(
			"The clinic app's `stage` choice has no translation unit, so it cannot carry a French label.",
		);
	const translated = editDoc(built, (doc) => {
		doc.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "fra"],
			wireCodes: { eng: "en", fra: "fra" },
			translations: {
				fra: {
					[unitId]: {
						value: EARLY_IN_FRENCH,
						sourceFingerprint: unit.sourceFingerprint,
						origin: "human",
						review: "reviewed",
						translatedFrom: "eng",
					},
				},
			},
		};
	});
	// The document as production holds it: stored, then hydrated.
	return hydratePersistedBlueprint(
		JSON.parse(JSON.stringify(toPersistableDoc(translated))),
	);
}

/** The French label the document holds for choice `a` of `patient/<property>`. */
function frenchLabelOf(doc: BlueprintDoc, property: string) {
	return doc.localization?.translations.fra?.[
		casePropertyOptionTranslationUnitId("patient", property, "a")
	]?.value;
}

/** The values of the choices the catalog holds for `patient/<property>`. */
function choiceValuesOf(doc: BlueprintDoc, property: string) {
	return doc.caseTypes
		?.find((type) => type.name === "patient")
		?.properties.find((one) => one.name === property)
		?.options?.map((option) => option.value);
}

/**
 * The birth of an app brought in from CommCare HQ, as
 * `lib/deployment/reading/acceptance.ts::acceptReadingSteps` makes it: the
 * construction batch `diffDocsToMutations(emptyBlueprintDoc(appId), read)`,
 * admitted once and judged by the commit gate from the empty document. The
 * document the gate admits is the app's first stored document.
 */
function bornFrom(read: BlueprintDoc): BlueprintDoc {
	const empty = emptyBlueprintDoc(read.appId);
	const verdict = mutationCommitVerdict(
		empty,
		admitMutationBatch(diffDocsToMutations(empty, read)),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok)
		throw new Error(
			`The commit gate refused the birth of the clinic app: ${verdict.findings
				.map((finding) => finding.code)
				.join(", ")}.`,
		);
	return verdict.nextDoc;
}

describe("bringing an app in keeps the translation of a case property's choice", () => {
	it.each([
		{
			case: "a choice question saves to the property",
			declaredType: true,
			writer: "single_select" as const,
		},
		{
			case: "only the case list shows the property's choices",
			declaredType: true,
			writer: "none" as const,
		},
		{
			case: "a choice question types a property declared with no data type",
			declaredType: false,
			writer: "single_select" as const,
		},
	])(
		"the French label of a case property's choice comes in when $case",
		({ declaredType, writer }) => {
			const read = clinicApp({ declaredType, writer });
			expect(frenchLabelOf(read, "stage")).toEqual(EARLY_IN_FRENCH);

			const born = bornFrom(read);
			// The choice itself came in: what is missing is only its translation.
			expect(choiceValuesOf(born, "stage")).toEqual(["a"]);
			expect(
				frenchLabelOf(born, "stage"),
				"The app's first document lost the French label of the stage choice it was read with.",
			).toEqual(EARLY_IN_FRENCH);
			expect(toPersistableDoc(born).localization).toEqual(
				toPersistableDoc(read).localization,
			);
		},
	);
});

describe("renaming a case property keeps the translations of its choices", () => {
	it("the French label of a choice follows the property to its new name when no data type is declared and a choice question gives it one", () => {
		const before = clinicApp({ declaredType: false, writer: "single_select" });
		expect(frenchLabelOf(before, "stage")).toEqual(EARLY_IN_FRENCH);

		const verdict = mutationCommitVerdict(
			before,
			admitMutationBatch([
				{
					kind: "renameCaseProperties",
					referenceScope: "all" as const,
					renames: [{ caseType: "patient", from: "stage", to: "phase" }],
				},
			]),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);

		expect(verdict.ok).toBe(true);
		// The choice moved with the property: what is missing is only its translation.
		expect(choiceValuesOf(verdict.nextDoc, "phase")).toEqual(["a"]);
		expect(
			frenchLabelOf(verdict.nextDoc, "phase"),
			"Renaming stage to phase deleted the French label of its choice.",
		).toEqual(EARLY_IN_FRENCH);
		expect(frenchLabelOf(verdict.nextDoc, "stage")).toBeUndefined();
	});
});
