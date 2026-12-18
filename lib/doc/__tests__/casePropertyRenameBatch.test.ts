/**
 * The reducer holds a case property rename alone in its batch, whoever hands
 * it the batch, and a rename follows the batch that declared its property.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { appliedBatch } from "@/lib/doc/mutations";
import type { BlueprintDoc, Mutation } from "@/lib/doc/types";
import { plainColumn } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import {
	casePropertyOptionTranslationUnitId,
	translationUnitsById,
} from "@/lib/domain/translationUnits";

const EARLY_IN_FRENCH = proseText("Précoce");
const STAGE_A = casePropertyOptionTranslationUnitId("patient", "stage", "a");

/** A clinic app in English and French whose case list shows the patient's
 *  `stage` by its one choice's label, translated into French. */
function clinicApp(): BlueprintDoc {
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
						data_type: "single_select",
						options: [{ value: "a", label: proseText("Early") }],
					},
				],
			},
		],
		modules: [
			{
				uuid: testUuid("draft-clinic"),
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						plainColumn(testUuid("draft-stage-column"), "stage", "Stage"),
					],
					searchInputs: [],
				},
				forms: [
					{
						uuid: testUuid("draft-register"),
						name: "Register",
						type: "registration",
						fields: [
							{
								kind: "text",
								id: "name",
								uuid: testUuid("draft-name"),
								caseWrite: { caseType: "patient", property: "case_name" },
							},
						],
					},
				],
			},
		],
	});
	const unit = translationUnitsById(built).get(STAGE_A);
	if (unit === undefined)
		throw new Error("The clinic app's stage choice owns no translation unit.");
	return hydratePersistedBlueprint(
		toPersistableDoc(
			editDoc(built, (doc) => {
				doc.localization = {
					sourceLanguage: "eng",
					defaultLanguage: "eng",
					languageOrder: ["eng", "fra"],
					wireCodes: { eng: "en", fra: "fra" },
					translations: {
						fra: {
							[STAGE_A]: {
								value: EARLY_IN_FRENCH,
								sourceFingerprint: unit.sourceFingerprint,
								origin: "human",
								review: "reviewed",
								translatedFrom: "eng",
							},
						},
					},
				};
			}),
		),
	);
}

describe("a case property rename", () => {
	it("is refused beside another mutation, by the reducer itself", () => {
		const doc = clinicApp();
		const rename: Mutation = {
			kind: "renameCaseProperties",
			referenceScope: "all" as const,
			renames: [{ caseType: "patient", from: "stage", to: "phase" }],
		};
		const renameMenu: Mutation = {
			kind: "renameModule",
			uuid: testUuid("draft-clinic"),
			newId: "patients_two",
		};
		for (const batch of [
			[rename, renameMenu],
			[renameMenu, rename],
		])
			expect(() => appliedBatch(doc, batch).doc).toThrow(
				"must be the only mutation of its batch",
			);
		const renamed = appliedBatch(doc, [rename]).doc;
		expect(renamed.localization?.translations.fra).toHaveProperty(
			casePropertyOptionTranslationUnitId("patient", "phase", "a"),
		);
	});

	it("renames a property the batch before it declared", () => {
		const doc = clinicApp();
		const declare: Mutation = {
			kind: "addCaseProperty",
			caseType: "patient",
			property: { name: "tier", label: proseText("Tier") },
		};
		const rename: Mutation = {
			kind: "renameCaseProperties",
			referenceScope: "all" as const,
			renames: [{ caseType: "patient", from: "tier", to: "level" }],
		};
		const declared = appliedBatch(doc, [declare]).doc;
		const renamed = appliedBatch(declared, [rename]).doc;
		expect(renamed.localization?.translations.fra?.[STAGE_A]?.value).toEqual(
			EARLY_IN_FRENCH,
		);
		expect(renamed.localization).toBe(declared.localization);
		expect(
			renamed.caseTypes
				?.find((caseType) => caseType.name === "patient")
				?.properties.map((property) => property.name),
		).toContain("level");
	});
});
