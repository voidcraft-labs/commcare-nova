/**
 * What a batch's draft is asked while the batch runs keeps nothing that a
 * later read of the same draft finds. An answer derived from a draft is
 * derived from it as it stands, so the batch's closing passes read the
 * batch's end whatever was asked before. And the reducer holds a case
 * property rename alone in its batch, whoever hands it the batch.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { applyMutations } from "@/lib/doc/mutations";
import { emptyBlueprintDoc } from "@/lib/doc/scaffolds";
import type { BlueprintDoc, Mutation } from "@/lib/doc/types";
import { inferExpressionTypes } from "@/lib/domain/expression/inference";
import { plainColumn } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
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

describe("a question asked of a batch's draft", () => {
	it("keeps no answer the batch's end reads, wherever in a birth batch it is asked", () => {
		const read = clinicApp();
		const empty = emptyBlueprintDoc(read.appId);
		const birth = diffDocsToMutations(empty, read);
		expect(birth.at(-1)?.kind).toBe("setTranslation");
		for (let asked = 0; asked < birth.length; asked++) {
			const born = produce(empty, (draft) => {
				applyMutations(draft, birth.slice(0, asked));
				// Expression types, which the effective catalog and so every case
				// property's choice units are read from, asked midway.
				inferExpressionTypes(settledCopyOf(draft));
				applyMutations(draft, birth.slice(asked));
			});
			expect(
				born.localization?.translations.fra?.[STAGE_A]?.value,
				`Asking the draft's expression types after ${asked} of ${birth.length} mutations lost the French label.`,
			).toEqual(EARLY_IN_FRENCH);
		}
	});
});

describe("a case property rename", () => {
	it("is refused beside another mutation, by the reducer itself", () => {
		const doc = clinicApp();
		const rename: Mutation = {
			kind: "renameCaseProperties",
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
			expect(() =>
				produce(doc, (draft) => {
					applyMutations(draft, batch);
				}),
			).toThrow("must be the only mutation of its batch");
		const renamed = produce(doc, (draft) => {
			applyMutations(draft, [rename]);
		});
		expect(renamed.localization?.translations.fra).toHaveProperty(
			casePropertyOptionTranslationUnitId("patient", "phase", "a"),
		);
	});

	it("plans from the draft as it stands, so it follows a batch applied to the same draft before it", () => {
		const doc = clinicApp();
		const declare: Mutation = {
			kind: "addCaseProperty",
			caseType: "patient",
			property: { name: "tier", label: proseText("Tier") },
		};
		const rename: Mutation = {
			kind: "renameCaseProperties",
			renames: [{ caseType: "patient", from: "tier", to: "level" }],
		};
		const declared = produce(doc, (draft) => {
			applyMutations(draft, [declare]);
		});
		const stepped = produce(declared, (draft) => {
			applyMutations(draft, [rename]);
		});
		const together = produce(doc, (draft) => {
			applyMutations(draft, [declare]);
			applyMutations(draft, [rename]);
		});
		expect(together).toEqual(stepped);
		expect(
			together.caseTypes
				?.find((caseType) => caseType.name === "patient")
				?.properties.map((property) => property.name),
		).toContain("level");
	});
});
