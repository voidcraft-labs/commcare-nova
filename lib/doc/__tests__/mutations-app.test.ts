import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { applyMutations } from "@/lib/doc/mutations";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	type BlueprintDoc,
	type Mutation,
	mutationSchema,
} from "@/lib/doc/types";
import { collectTranslationUnits, proseText } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { assertAdmittedDoc } from "./admittedDoc";
import { takeHistoryStep } from "./takeHistoryStep";

function fixture(): BlueprintDoc {
	const doc = buildDoc({
		appId: "test",
		appName: "Original",
		modules: [
			{
				name: "Survey",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [{ kind: "text", id: "notes", label: proseText("Notes") }],
					},
				],
			},
		],
	});
	assertAdmittedDoc(doc);
	return doc;
}
function commit(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
): BlueprintDoc {
	assertAdmittedDoc(doc);
	const wire = mutations.map((mutation) =>
		mutationSchema.parse(JSON.parse(JSON.stringify(mutation))),
	);
	const verdict = mutationCommitVerdict(doc, wire, LOOKUP_CONTEXT_UNAVAILABLE);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	return verdict.nextDoc;
}
function appUnit(doc: BlueprintDoc) {
	const unit = collectTranslationUnits(doc).find(
		(unit) => unit.owner.kind === "app",
	);
	if (!unit) throw new Error("Missing app name unit");
	return unit;
}
describe("app metadata commits", () => {
	it("changes name and logo without mutating the prior document, and deletes a cleared logo through JSON", () => {
		const before = fixture();
		const original = toPersistableDoc(before);
		const logo = testMediaAssetId("app-logo");
		const next = commit(before, [
			{ kind: "setAppName", name: "Clinic" },
			{ kind: "setAppLogo", logo },
		]);
		expect(next).toMatchObject({ appName: "Clinic", logo });
		expect(toPersistableDoc(before)).toEqual(original);
		const cleared = commit(next, [{ kind: "setAppLogo", logo: null }]);
		expect(Object.hasOwn(cleared, "logo")).toBe(false);
		expect(cleared.modules).toEqual(before.modules);
	});
	it("edits granular catalog metadata and returns the final retired catalog to null", () => {
		const declared = commit(fixture(), [
			{ kind: "declareCaseType", caseType: "patient" },
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "note", label: proseText("Note"), data_type: "text" },
			},
		]);
		expect(declared.caseTypes).toEqual([
			{
				name: "patient",
				properties: [
					{ name: "note", label: proseText("Note"), data_type: "text" },
				],
			},
		]);
		const changed = commit(declared, [
			{
				kind: "setCaseProperty",
				caseType: "patient",
				property: {
					name: "note",
					label: proseText("Patient note"),
					data_type: "text",
				},
			},
		]);
		expect(changed.caseTypes?.[0].properties[0].label).toEqual(
			proseText("Patient note"),
		);
		expect(
			commit(changed, [{ kind: "retireCaseType", caseType: "patient" }])
				.caseTypes,
		).toBeNull();
	});
	it("refuses a calculated value in a case property's text at the gate", () => {
		const declared = commit(fixture(), [
			{ kind: "declareCaseType", caseType: "patient" },
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "note", label: proseText("Note"), data_type: "text" },
			},
		]);
		const value = {
			parts: [{ kind: "value" as const, expression: term(literal("today")) }],
		};
		// Each refusal is the catalog's, at the value part itself.
		for (const [property, pointer] of [
			[{ name: "note", label: value }, "/0/property/label/parts/0"],
			[
				{ name: "note", label: proseText("Note"), hint: value },
				"/0/property/hint/parts/0",
			],
			[
				{
					name: "note",
					label: proseText("Note"),
					options: [{ value: "a", label: value }],
				},
				"/0/property/options/0/label/parts/0",
			],
		] as const) {
			const verdict = mutationCommitVerdict(
				declared,
				[{ kind: "setCaseProperty", caseType: "patient", property }],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([
				expect.objectContaining({
					code: "MUTATION_WIRE_CANONICALITY_INVALID",
					details: expect.objectContaining({ pointer, reason: "schema-parse" }),
				}),
			]);
		}
	});
});
describe("app settings commits", () => {
	it("changes the one named setting, keeps the other, and undo restores", () => {
		const before = fixture();
		expect(before.appSettings).toEqual({
			showSavedForms: false,
			showIncompleteForms: false,
		});
		const next = commit(before, [
			{ kind: "setAppSettings", settings: { showIncompleteForms: true } },
		]);
		expect(next.appSettings).toEqual({
			showSavedForms: false,
			showIncompleteForms: true,
		});
		expect(before.appSettings.showIncompleteForms).toBe(false);

		const store = createBlueprintDocStore();
		store.getState().load(toPersistableDoc(next));
		store.getState().startTracking();
		const verdict = mutationCommitVerdict(
			store.getState().doc,
			[{ kind: "setAppSettings", settings: { showSavedForms: true } }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error("The settings edit must be admitted.");
		store.getState().applyMany(verdict.mutations);
		expect(store.getState().doc.appSettings).toEqual({
			showSavedForms: true,
			showIncompleteForms: true,
		});
		takeHistoryStep(store, "undo");
		expect(store.getState().doc.appSettings).toEqual({
			showSavedForms: false,
			showIncompleteForms: true,
		});
	});

	it("narrows where the app runs, keeps both switches, and clears the declaration to the absent key", () => {
		const before = commit(fixture(), [
			{ kind: "setAppSettings", settings: { showSavedForms: true } },
		]);
		const narrowed = commit(before, [
			{ kind: "setAppSettings", settings: { runsOnlyOn: "android" } },
		]);
		expect(narrowed.appSettings).toEqual({
			showSavedForms: true,
			showIncompleteForms: false,
			runsOnlyOn: "android",
		});
		const switched = commit(narrowed, [
			{ kind: "setAppSettings", settings: { showIncompleteForms: true } },
		]);
		expect(switched.appSettings.runsOnlyOn).toBe("android");
		const cleared = commit(switched, [
			{ kind: "setAppSettings", settings: { runsOnlyOn: null } },
		]);
		expect(Object.hasOwn(cleared.appSettings, "runsOnlyOn")).toBe(false);
		expect(toPersistableDoc(cleared)).toEqual(
			toPersistableDoc(
				commit(before, [
					{ kind: "setAppSettings", settings: { showIncompleteForms: true } },
				]),
			),
		);
	});
});
// Complete Connect-mode transitions are owned by connectTargetState.test.ts;
// setting a root flag alone on an otherwise invalid Learn app proves no workflow.
describe("language and translation commits", () => {
	it("creates a target language with its copied app name atomically", () => {
		const before = fixture();
		const unit = appUnit(before);
		const next = commit(before, [
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
			{
				kind: "setTranslation",
				language: "spa",
				unitId: unit.id,
				entry: {
					value: "Original",
					sourceFingerprint: unit.sourceFingerprint,
					origin: "copied",
					review: "needs-review",
					translatedFrom: "eng",
				},
			},
		]);
		expect(next.localization).toEqual({
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "spa"],
			wireCodes: { eng: "en", spa: "es" },
			translations: {
				spa: {
					[unit.id]: {
						value: "Original",
						sourceFingerprint: unit.sourceFingerprint,
						origin: "copied",
						review: "needs-review",
						translatedFrom: "eng",
					},
				},
			},
		});
	});
	it("admits a translation against source text changed earlier in the same batch", () => {
		const before = fixture();
		const unit = appUnit({ ...before, appName: "Updated" });
		const next = commit(before, [
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
			{ kind: "setAppName", name: "Updated" },
			{
				kind: "setTranslation",
				language: "spa",
				unitId: unit.id,
				entry: {
					value: "Actualizada",
					sourceFingerprint: unit.sourceFingerprint,
					origin: "human",
					review: "reviewed",
					translatedFrom: "eng",
				},
			},
		]);
		expect(next.appName).toBe("Updated");
		expect(next.localization?.translations.spa?.[unit.id]).toMatchObject({
			value: "Actualizada",
			sourceFingerprint: unit.sourceFingerprint,
		});
	});
	it("admits a field label translation when the field is born in the same batch", () => {
		const before = fixture();
		const formUuid = before.formOrder[before.moduleOrder[0]][0];
		const field = {
			uuid: testUuid("new-translated-field"),
			id: "patient_name",
			kind: "text" as const,
			label: proseText("Patient name"),
		};
		const projected = {
			...before,
			fields: { ...before.fields, [field.uuid]: field },
			fieldOrder: {
				...before.fieldOrder,
				[formUuid]: [...before.fieldOrder[formUuid], field.uuid],
			},
			fieldParent: { ...before.fieldParent, [field.uuid]: formUuid },
		};
		assertAdmittedDoc(projected);
		const unit = collectTranslationUnits(projected).find(
			(unit) =>
				unit.owner.kind === "field" && unit.owner.fieldUuid === field.uuid,
		);
		if (!unit) throw new Error("Missing born field unit");
		const next = commit(before, [
			{ kind: "addField", parentUuid: formUuid, field },
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
			{
				kind: "setTranslation",
				language: "spa",
				unitId: unit.id,
				entry: {
					value: proseText("Nombre del paciente"),
					sourceFingerprint: unit.sourceFingerprint,
					origin: "human",
					review: "reviewed",
					translatedFrom: "eng",
				},
			},
		]);
		expect(next.fields[field.uuid]).toEqual(field);
		expect(next.localization?.translations.spa?.[unit.id].value).toEqual(
			proseText("Nombre del paciente"),
		);
	});
	it("relabels the source and each named installation atomically without changing their identities", () => {
		const uuid = testUuid("installation"),
			other = testUuid("training-installation");
		const profiles = {
			[uuid]: {
				uuid,
				name: "Field visits",
				languages: ["eng"],
				requiresPracticeWorker: false,
			},
			[other]: {
				uuid: other,
				name: "Training",
				languages: ["eng"],
				requiresPracticeWorker: true,
			},
		};
		const doc = editDoc(fixture(), (doc) => {
			doc.appSettings.installationProfiles = profiles;
		});
		const next = commit(doc, [
			{
				kind: "relabelSourceLanguage",
				language: { language: "fra" },
				wireCode: "fra",
			},
		]);
		expect(next.appSettings.installationProfiles).toEqual(
			Object.fromEntries(
				Object.entries(profiles).map(([key, profile]) => [
					key,
					{ ...profile, languages: ["fra"] },
				]),
			),
		);
		expect(next.localization?.languageOrder).toEqual(["fra"]);
	});

	it("relabels a single source and dematerializes the English-only result", () => {
		const french = commit(fixture(), [
			{
				kind: "relabelSourceLanguage",
				language: { language: "fra" },
				wireCode: "fra",
			},
		]);
		expect(french.localization).toEqual({
			sourceLanguage: "fra",
			defaultLanguage: "fra",
			languageOrder: ["fra"],
			wireCodes: { fra: "fra" },
			translations: {},
		});
		expect(
			commit(french, [
				{
					kind: "relabelSourceLanguage",
					language: { language: "eng" },
					wireCode: "en",
				},
			]).localization,
		).toBeUndefined();
	});
	it("fences a review against the stored translated value and advances only its source fingerprint", () => {
		const before = fixture();
		const oldUnit = appUnit(before);
		const localized = commit(before, [
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
			{
				kind: "setTranslation",
				language: "spa",
				unitId: oldUnit.id,
				entry: {
					value: "Original",
					sourceFingerprint: oldUnit.sourceFingerprint,
					origin: "copied",
					review: "needs-review",
					translatedFrom: "eng",
				},
			},
			{ kind: "setAppName", name: "Updated" },
		]);
		const current = appUnit(localized);
		const review: Mutation = {
			kind: "reviewTranslation",
			language: "spa",
			unitId: current.id,
			expectedSourceFingerprint: oldUnit.sourceFingerprint,
			sourceFingerprint: current.sourceFingerprint,
			value: "Original",
		};
		expect(
			mutationCommitVerdict(
				localized,
				[{ ...review, value: "peer changed" }],
				LOOKUP_CONTEXT_UNAVAILABLE,
			).ok,
		).toBe(false);
		const next = commit(localized, [review]);
		expect(next.localization?.translations.spa?.[current.id]).toMatchObject({
			value: "Original",
			sourceFingerprint: current.sourceFingerprint,
			review: "reviewed",
		});
	});
	it("requires a new default before removing its language and removes the final target bag", () => {
		const before = commit(fixture(), [
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
			{ kind: "setDefaultLanguage", code: "spa" },
		]);
		expect(before.localization?.languageOrder).toEqual(["spa", "eng"]);
		expect(
			mutationCommitVerdict(
				before,
				[{ kind: "removeLanguage", code: "spa" }],
				LOOKUP_CONTEXT_UNAVAILABLE,
			).ok,
		).toBe(false);
		const next = commit(before, [
			{ kind: "setDefaultLanguage", code: "eng" },
			{ kind: "removeLanguage", code: "spa" },
		]);
		expect(next.localization).toBeUndefined();
	});
	it("refuses a language mutation that carries no CommCare code", () => {
		for (const kind of ["addLanguage", "relabelSourceLanguage"]) {
			expect(
				mutationSchema.safeParse({ kind, language: { language: "spa" } })
					.success,
			).toBe(false);
		}
	});
	it("stores exactly the carried code, even one a mint would not give", () => {
		// A fresh mint gives Spanish "es" here; the carried code is stored as
		// it is, so a replay never recomputes it from the language catalog.
		const next = commit(fixture(), [
			{
				kind: "addLanguage",
				language: { language: "spa" },
				wireCode: "spa-x",
			},
		]);
		expect(next.localization?.wireCodes).toEqual({ eng: "en", spa: "spa-x" });
		const relabelled = commit(fixture(), [
			{
				kind: "relabelSourceLanguage",
				language: { language: "fra" },
				wireCode: "fr",
			},
		]);
		expect(relabelled.localization?.wireCodes).toEqual({ fra: "fr" });
	});
	it("refuses a code another language holds and leaves the document unchanged", () => {
		const before = commit(fixture(), [
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
		]);
		const held: Mutation = {
			kind: "addLanguage",
			language: { language: "spa", region: "MX" },
			wireCode: "es",
		};
		expect(
			mutationCommitVerdict(before, [held], LOOKUP_CONTEXT_UNAVAILABLE).ok,
		).toBe(false);
		// Two adds of one batch that carry one code: the second is refused.
		expect(
			mutationCommitVerdict(
				fixture(),
				[
					{
						kind: "addLanguage",
						language: { language: "spa" },
						wireCode: "es",
					},
					held,
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			).ok,
		).toBe(false);
		const reduced = produce(before, (draft) => {
			applyMutations(draft, [held]);
		});
		expect(reduced.localization).toEqual(before.localization);
	});
	it("removes a language's code with the language", () => {
		const before = commit(fixture(), [
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
			{ kind: "addLanguage", language: { language: "fra" }, wireCode: "fra" },
		]);
		const next = commit(before, [{ kind: "removeLanguage", code: "spa" }]);
		expect(next.localization?.wireCodes).toEqual({ eng: "en", fra: "fra" });
	});
});
