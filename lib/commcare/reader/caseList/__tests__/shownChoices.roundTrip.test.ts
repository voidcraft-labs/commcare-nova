/** A property can supply independently ordered stored tokens and translated labels to the same list.
 * The labels its column shows are a native source of catalog choices. A raw column preserves
 * writer-derived choices and keeps its identity across an HQ layout edit. */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { localAppStringTable } from "@/lib/commcare/appStrings";
import { runValidation } from "@/lib/commcare/validator/runner";
import { detailChoiceGuards } from "@/lib/doc/caseDetailTabMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { withDetailFieldLayout } from "@/lib/doc/detailFieldVisibility";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import {
	type BlueprintDoc,
	type CaseProperty,
	casePropertyOptionTranslationUnitId,
	plainColumn,
	resolveTranslationUnitValue,
	type TranslationEntry,
	type TranslationUnitId,
	translationUnitsById,
} from "@/lib/domain";
import { casePropertyIn } from "@/lib/domain/caseTypes";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import {
	makeTranslationUnitId,
	translationSourceFingerprint,
} from "@/lib/domain/localization";
import { columnSort, linkColumn } from "@/lib/domain/modules";
import { type ProseTemplate, proseText } from "@/lib/domain/prose";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import { canonDocument } from "../../canon";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp } from "../../index";
import { visitMenus } from "./fixtures";
import { comparableList } from "./listReading";

const SELECT = testUuid("shown-select");
const WELL = testUuid("shown-well");
const SICK = testUuid("shown-sick");
const COLUMN = testUuid("shown-column");

const choiceUnit = (option: string) =>
	makeTranslationUnitId("field", SELECT, "option", option);
const propertyUnit = (value: string) =>
	casePropertyOptionTranslationUnitId("patient", "condition_level", value);

/** A menu whose list shows `condition_level`, which one select question writes ("Well",
 *  "Sick"), the catalog giving it `options`; English, then Spanish, with `spanish` translations. */
function patients(
	options: CaseProperty["options"] | undefined,
	spanish: ReadonlyMap<TranslationUnitId, string>,
	withVisits = false,
): BlueprintDoc {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{
						name: "condition_level",
						label: proseText("Status"),
						...(options !== undefined && {
							data_type: "single_select" as const,
							options,
						}),
					},
				],
			},
			...(withVisits
				? [
						{
							name: "visit",
							parent_type: "patient",
							properties: [
								{
									name: "condition_level",
									label: proseText("Visit"),
									data_type: "single_select" as const,
									options: [option("well", "Complete")],
								},
							],
						},
					]
				: []),
		],
		modules: [
			{
				uuid: testUuid("shown-menu"),
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [plainColumn(COLUMN, "condition_level", "Status")],
					searchInputs: [],
				},
				forms: [
					{
						uuid: testUuid("shown-form"),
						name: "Visit",
						type: "followup",
						fields: [
							f({
								kind: "single_select",
								id: "condition_level",
								uuid: SELECT,
								optionsSource: {
									kind: "inline",
									options: [
										{ value: "well", label: proseText("Well"), uuid: WELL },
										{ value: "sick", label: proseText("Sick"), uuid: SICK },
									],
								},
								caseWrite: { caseType: "patient", property: "condition_level" },
							}),
						],
					},
				],
			},
			...(withVisits ? visitMenus() : []),
		],
	});
	const units = translationUnitsById(doc);
	const entries: Record<TranslationUnitId, TranslationEntry> = {};
	for (const [unitId, text] of spanish) {
		const unit = units.get(unitId);
		if (unit === undefined) throw new Error(`The document holds no ${unitId}.`);
		entries[unitId] = {
			value: proseText(text),
			sourceFingerprint: unit.sourceFingerprint,
			origin: "human",
			review: "reviewed",
			translatedFrom: "eng",
		};
	}
	return editDoc(doc, (doc) => {
		doc.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "spa"],
			wireCodes: { eng: "en", spa: "es" },
			translations: { spa: entries },
		};
	});
}

const option = (value: string, label: string) => ({
	value,
	label: proseText(label),
});

function canonical(doc: BlueprintDoc): BlueprintDoc {
	return READER_CANONICAL_CHOICES.reduce(
		(current, choice) => choice.apply(current),
		doc,
	);
}

/** The property's catalog entry, the Spanish the document holds, and the menu's list. */
function shownFacts(doc: BlueprintDoc) {
	const module = doc.modules[doc.moduleOrder[0] ?? ""];
	return {
		property: doc.caseTypes
			?.find((type) => type.name === "patient")
			?.properties.find((one) => one.name === "condition_level"),
		spanish: Object.fromEntries(
			Object.entries(doc.localization?.translations.spa ?? {}).map(
				([unit, entry]) => [unit, (entry?.value as ProseTemplate) ?? null],
			),
		),
		list:
			module?.caseListConfig === undefined
				? undefined
				: comparableList(module.caseListConfig),
	};
}

async function readBack(
	doc: BlueprintDoc,
	modules?: (modules: Record<string, unknown>[]) => Record<string, unknown>[],
) {
	return readHqApp(
		await inputFor(
			exportedBody(doc, modules === undefined ? {} : { modules }),
			{
				appStrings: (app) => localAppStringTable(app, []),
				resolver: matchingResolver(
					"app-1",
					externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
				),
				recordDialect: recordDialectRoundTrip,
			},
		),
	);
}

async function expectReadsBack(doc: BlueprintDoc): Promise<BlueprintDoc> {
	const outcome = await readBack(doc);
	expect(outcome.defects).toEqual([]);
	expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
	if (outcome.kind !== "read") throw new Error("Expected a readable list.");
	expect(shownFacts(outcome.draft.doc)).toEqual(shownFacts(canonical(doc)));
	return outcome.draft.doc;
}

describe("a plain column over a property select questions write", () => {
	const visitLabel = casePropertyOptionTranslationUnitId(
		"visit",
		"condition_level",
		"well",
	);
	const visitDetails = generatedWordingId(COLUMN, "caseDetails", visitLabel);
	const patientResults = generatedWordingId(
		COLUMN,
		"caseRows",
		propertyUnit("well"),
	);

	function sharedWithVisits(order: boolean) {
		return editDoc(
			patients(
				[option("well", "Well"), option("sick", "Sick")],
				new Map([[propertyUnit("well"), "Sano"]]),
				true,
			),
			(draft) => {
				const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
				const loc = draft.localization;
				if (!list || !loc)
					throw new Error("Expected a bilingual patient list.");
				const name = plainColumn(testUuid("visit-name"), "case_name", "Visit", {
					visibleInList: false,
					notOnList: true,
				});
				list.columns.push(name);
				list.listColumnOrder.push(name.uuid);
				list.detailColumnOrder.unshift(name.uuid);
				list.detailTabs = [
					{
						uuid: testUuid("visits"),
						title: "Visits",
						startColumnUuid: name.uuid,
						rowSource: { kind: "children", caseType: "visit" },
						...(order && { orderFields: [COLUMN] }),
					},
				];
				loc.translations.spa[visitLabel] = {
					...loc.translations.spa[propertyUnit("well")],
					value: proseText("Completa"),
					sourceFingerprint: translationSourceFingerprint(
						"prose",
						proseText("Complete"),
					),
				};
				loc.translations.spa[visitDetails] = {
					...loc.translations.spa[visitLabel],
					value: "Visita completa",
					sourceFingerprint: translationSourceFingerprint("text", "Completa"),
				};
			},
		);
	}

	function expectOnlyPatientLabel(doc: BlueprintDoc) {
		const units = translationUnitsById(doc);
		expect(units.get(visitLabel)?.dormant).toBe(true);
		expect(units.get(visitDetails)?.generated?.dormant).toBe(true);
		expect(units.get(patientResults)?.generated?.dormant).toBeUndefined();
		expect(resolveTranslationUnitValue(doc, "spa", patientResults)).toBe(
			"Sano",
		);
	}

	it("reads both sets of labels when Patients and the Visits tab share one Status column", async () => {
		const doc = sharedWithVisits(false);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const result = await readBack(doc, (modules) => {
			expect(modules[0].case_details).toMatchObject({
				short: {
					columns: [
						{
							format: "translatable-enum",
							enum: [
								{ value: { en: "Well", es: "Sano" } },
								{ value: { en: "Sick", es: "Sick" } },
							],
						},
					],
				},
				long: {
					columns: [
						{ field: "name" },
						{
							format: "translatable-enum",
							enum: [{ value: { en: "Complete", es: "Completa" } }],
						},
					],
				},
			});
			return modules;
		});
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		for (const app of [result.draft.doc, canonDocument(doc)]) {
			const list = app.modules[doc.moduleOrder[0]].caseListConfig;
			expect(list?.listColumnOrder).toEqual([COLUMN, testUuid("visit-name")]);
			expect(list?.detailColumnOrder).toEqual([testUuid("visit-name"), COLUMN]);
			expect(
				casePropertyIn(app.caseTypes, "patient", "condition_level")?.options,
			).toEqual([option("well", "Well"), option("sick", "Sick")]);
			expect(
				casePropertyIn(app.caseTypes, "visit", "condition_level")?.options,
			).toEqual([option("well", "Complete")]);
			expect(resolveTranslationUnitValue(app, "spa", patientResults)).toBe(
				"Sano",
			);
			expect(resolveTranslationUnitValue(app, "spa", visitLabel)).toEqual(
				proseText("Completa"),
			);
			expect(resolveTranslationUnitValue(app, "spa", visitDetails)).toBe(
				"Visita completa",
			);
		}
	});

	it("keeps a hidden Results field from giving patients the visit choices", async () => {
		const doc = editDoc(sharedWithVisits(false), (draft) => {
			const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
			if (!list) throw new Error("Expected a patient list.");
			list.columns[0].visibleInList = false;
			delete list.columns[1].visibleInList;
			delete list.columns[1].notOnList;
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const result = await readBack(doc);
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		for (const app of [result.draft.doc, canonDocument(doc)]) {
			expect(
				casePropertyIn(app.caseTypes, "patient", "condition_level")?.options,
			).toEqual([option("well", "Well"), option("sick", "Sick")]);
			expect(
				casePropertyIn(app.caseTypes, "visit", "condition_level")?.options,
			).toEqual([option("well", "Complete")]);
			expect(resolveTranslationUnitValue(app, "spa", visitDetails)).toBe(
				"Visita completa",
			);
		}
	});

	it.each(["ordinary Details", "Results"])(
		"keeps the Visits tab's own choices when visits also appear on the list and %s shows patient labels",
		async (screen) => {
			const doc = editDoc(sharedWithVisits(false), (draft) => {
				const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
				const visit = draft.caseTypes
					?.find((type) => type.name === "visit")
					?.properties.find((property) => property.name === "condition_level");
				if (!list?.detailTabs || !visit?.options)
					throw new Error("Expected a Visits tab with status choices.");
				list.additionalCaseTypes = ["visit"];
				// The same form can write either type. The saved values must
				// agree, but the labels for those values can differ.
				visit.options.push(option("sick", "Cancelled"));
				if (screen === "Results") return;
				// The first field is hidden on Results and the second is visible.
				// Only the first Details tab supplies the patient's labels.
				list.columns[0].visibleInList = false;
				delete list.columns[1].visibleInList;
				delete list.columns[1].notOnList;
				const status = plainColumn(
					testUuid("patient-status-only"),
					"condition_level",
					"Patient status",
					{ visibleInList: false, notOnList: true },
				);
				list.columns.push(status);
				list.listColumnOrder.push(status.uuid);
				list.detailColumnOrder.unshift(status.uuid);
				list.detailTabs.unshift({
					uuid: testUuid("patient-details"),
					title: "Patient",
					startColumnUuid: status.uuid,
				});
			});
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const result = await readBack(doc, (modules) => {
				expect(modules[0].search_config).toMatchObject({
					additional_case_types: ["visit"],
				});
				return modules;
			});
			expect(result.defects).toEqual([]);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			for (const app of [result.draft.doc, canonDocument(doc)]) {
				const list = app.modules[doc.moduleOrder[0]].caseListConfig;
				expect(list?.additionalCaseTypes).toEqual(["visit"]);
				expect(
					casePropertyIn(app.caseTypes, "patient", "condition_level")?.options,
				).toEqual([option("well", "Well"), option("sick", "Sick")]);
				expect(
					casePropertyIn(app.caseTypes, "visit", "condition_level")?.options,
				).toEqual([option("well", "Complete"), option("sick", "Cancelled")]);
				expect(
					resolveTranslationUnitValue(app, "spa", propertyUnit("well")),
				).toEqual(proseText("Sano"));
				expect(resolveTranslationUnitValue(app, "spa", visitLabel)).toEqual(
					proseText("Completa"),
				);
				expect(resolveTranslationUnitValue(app, "spa", visitDetails)).toBe(
					"Visita completa",
				);
			}
		},
	);

	it("stops when two fields on the Visits tab disagree about a visit label", async () => {
		const result = await readBack(sharedWithVisits(false), (modules) => {
			const { long } = modules[0].case_details as {
				long: { columns: { enum: { value: { es: string } }[] }[] };
			};
			const other = structuredClone(long.columns[1]);
			other.enum[0].value.es = "Finalizada";
			long.columns.push(other);
			return modules;
		});
		expect(result.defects).toEqual([]);
		expect(result.kind === "account" ? result.findings : []).toContainEqual(
			expect.objectContaining({
				code: "unrecognized",
				detail: { name: "schema:MappingItem.value" },
			}),
		);
	});

	it("keeps visit labels dormant when the field orders the Visits tab", () => {
		const doc = sharedWithVisits(true);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expectOnlyPatientLabel(doc);
		const [menu] = exportedBody(doc).modules as Record<string, unknown>[];
		expect(menu.case_details).toMatchObject({
			short: { columns: [{ format: "translatable-enum" }] },
			long: { columns: [{ field: "name" }, { format: "invisible" }] },
		});
	});

	it("restores visit wording after hiding only Details", () => {
		const doc = sharedWithVisits(false);
		const toggle = (app: BlueprintDoc, visible: boolean) => {
			const result = mutationCommitVerdict(
				app,
				[
					{
						kind: "updateColumn",
						moduleUuid: app.moduleOrder[0],
						uuid: COLUMN,
						visibilityPatch: { surface: "detail", visible },
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!result.ok) throw new Error(JSON.stringify(result.findings));
			return result.nextDoc;
		};
		const hidden = toggle(doc, false);
		expect(hidden.localization).toEqual(doc.localization);
		expectOnlyPatientLabel(hidden);
		const shown = toggle(hidden, true);
		expect(shown.localization).toEqual(doc.localization);
		expect(
			translationUnitsById(shown).get(visitDetails)?.generated?.dormant,
		).toBeUndefined();
		expect(resolveTranslationUnitValue(shown, "spa", visitDetails)).toBe(
			"Visita completa",
		);
	});

	function firstVisitField() {
		const patientName = plainColumn(
			testUuid("patient-name"),
			"case_name",
			"Patient",
		);
		return editDoc(sharedWithVisits(false), (draft) => {
			const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
			const loc = draft.localization;
			if (!list?.detailTabs || !loc)
				throw new Error("Expected the Visits tab.");
			list.columns.unshift(patientName);
			list.listColumnOrder.unshift(patientName.uuid);
			list.detailColumnOrder = [
				patientName.uuid,
				COLUMN,
				testUuid("visit-name"),
			];
			list.detailTabs[0].startColumnUuid = COLUMN;
			list.detailTabs.unshift({
				uuid: testUuid("patient-tab"),
				title: "Patient",
				startColumnUuid: patientName.uuid,
			});
			loc.generatedSourceWording = {
				[visitDetails]: {
					...loc.translations.spa[visitDetails],
					value: "Visit done",
					sourceFingerprint: translationSourceFingerprint("text", "Complete"),
				},
			};
			loc.translations.spa[
				generatedWordingId(COLUMN, "caseDetails", propertyUnit("well"))
			] = {
				...loc.translations.spa[visitDetails],
				value: "Paciente sano",
				sourceFingerprint: translationSourceFingerprint("text", "Sano"),
			};
		});
	}

	function statusVisibility(doc: BlueprintDoc, visible: boolean) {
		const moduleUuid = doc.moduleOrder[0];
		return withDetailFieldLayout(
			moduleUuid,
			doc.modules[moduleUuid].caseListConfig,
			[
				{
					kind: "updateColumn",
					moduleUuid,
					uuid: COLUMN,
					visibilityPatch: { surface: "detail", visible },
				},
			],
			detailChoiceGuards(doc, moduleUuid),
		);
	}

	it("restores visit wording when an older save hid the first field on its tab", () => {
		const doc = firstVisitField();
		const moduleUuid = doc.moduleOrder[0];
		const list = doc.modules[moduleUuid].caseListConfig;
		const units = translationUnitsById(doc);
		expect(units.get(visitLabel)?.context.caseType).toBe("visit");
		expect(units.get(visitLabel)?.breadcrumb).toContain("visit");
		expect(units.get(propertyUnit("well"))?.context.caseType).toBe("patient");
		const hide = statusVisibility(doc, false);
		// The labels identify the tab. The new hide and replay of
		// a previously saved hide must produce the same layout.
		const hidden = mutationCommitVerdict(doc, hide, LOOKUP_CONTEXT_UNAVAILABLE);
		if (!hidden.ok) throw new Error(JSON.stringify(hidden.findings));
		const next = appliedBatch(doc, hide).doc;
		expect(hidden.nextDoc).toEqual(next);
		expect(runValidation(next, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(
			next.modules[moduleUuid].caseListConfig?.detailTabs?.[1].startColumnUuid,
		).toBe(testUuid("visit-name"));
		expect(next.localization).toEqual(doc.localization);
		expectOnlyPatientLabel(next);
		const show = {
			kind: "updateColumn",
			moduleUuid,
			uuid: COLUMN,
			visibilityPatch: { surface: "detail", visible: true },
		} as const;
		const saved = next.modules[moduleUuid].caseListConfig;
		for (const unsafe of [
			[show],
			withDetailFieldLayout(moduleUuid, saved, [
				{ kind: "removeColumn", moduleUuid, uuid: testUuid("visit-name") },
			]),
		]) {
			const result = mutationCommitVerdict(
				next,
				unsafe,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(result.ok ? [] : result.findings).toContainEqual(
				expect.objectContaining({ code: "CASE_DETAIL_TAB_MOVE_NEEDS_GROUP" }),
			);
			expect(result.nextDoc).toBe(next);
		}
		const restored = mutationCommitVerdict(
			next,
			[
				show,
				{
					kind: "setCaseListMeta",
					uuid: moduleUuid,
					patch: { detailTabs: list?.detailTabs },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!restored.ok) throw new Error(JSON.stringify(restored.findings));
		const automatic = mutationCommitVerdict(
			next,
			statusVisibility(next, true),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!automatic.ok) throw new Error(JSON.stringify(automatic.findings));
		expect(automatic.nextDoc.modules[moduleUuid].caseListConfig).toEqual(list);
		expect(automatic.nextDoc.localization).toEqual(doc.localization);
		expect(restored.nextDoc.localization).toEqual(doc.localization);
		expect(
			resolveTranslationUnitValue(restored.nextDoc, "eng", visitDetails),
		).toBe("Visit done");
		expect(
			resolveTranslationUnitValue(restored.nextDoc, "spa", visitDetails),
		).toBe("Visita completa");
		const removed = mutationCommitVerdict(
			next,
			[{ kind: "removeColumn", moduleUuid, uuid: COLUMN }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!removed.ok) throw new Error(JSON.stringify(removed.findings));
		expect(
			removed.nextDoc.localization?.generatedSourceWording,
		).toBeUndefined();
		expect(
			removed.nextDoc.localization?.translations.spa[visitDetails],
		).toBeUndefined();
		expect(
			removed.nextDoc.localization?.translations.spa[visitLabel],
		).toBeUndefined();
	});

	it("uses an ordinary visit translation to restore a tab only when this column alone keeps it", () => {
		const original = editDoc(firstVisitField(), (draft) => {
			if (!draft.localization) throw new Error("Missing labels");
			delete draft.localization.generatedSourceWording;
			delete draft.localization.translations.spa[visitDetails];
		});
		const moduleUuid = original.moduleOrder[0];
		const hidden = appliedBatch(
			original,
			statusVisibility(original, false),
		).doc;
		const other = plainColumn(
			testUuid("visit-status"),
			"condition_level",
			"Visit status",
			{
				visibleInList: false,
				notOnList: true,
			},
		);
		const admitted = mutationCommitVerdict(
			original,
			statusVisibility(original, false),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
		expect(admitted.nextDoc).toEqual(hidden);
		const duplicate = {
			kind: "addColumn",
			moduleUuid,
			column: other,
			afterInList: testUuid("visit-name"),
			afterInDetail: testUuid("visit-name"),
		} as const;
		const withDuplicate = mutationCommitVerdict(
			original,
			[duplicate],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!withDuplicate.ok)
			throw new Error(JSON.stringify(withDuplicate.findings));
		const visitMenu = hidden.modules[hidden.moduleOrder[2]];
		const visitList = visitMenu.caseListConfig;
		if (!visitList) throw new Error("Missing Visits list");
		for (const [app, mutations] of [
			[hidden, [duplicate]],
			[
				hidden,
				[
					{
						...duplicate,
						moduleUuid: visitMenu.uuid,
						afterInList: visitList.listColumnOrder.at(-1) ?? null,
						afterInDetail: visitList.detailColumnOrder.at(-1) ?? null,
					},
				],
			],
			[withDuplicate.nextDoc, statusVisibility(withDuplicate.nextDoc, false)],
		] as const) {
			const result = mutationCommitVerdict(
				app,
				mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(result.ok ? [] : result.findings).toContainEqual(
				expect.objectContaining({ code: "CASE_DETAIL_TAB_MOVE_NEEDS_GROUP" }),
			);
			expect(result.nextDoc).toBe(app);
		}
		const shared = editDoc(hidden, (draft) => {
			const list = draft.modules[moduleUuid].caseListConfig;
			if (!list) throw new Error("Missing Visits");
			list.columns.push(other);
			list.listColumnOrder.push(other.uuid);
			list.detailColumnOrder.push(other.uuid);
		});
		const deleting = mutationCommitVerdict(
			shared,
			[{ kind: "removeColumn", moduleUuid, uuid: other.uuid }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(deleting.ok ? [] : deleting.findings).toContainEqual(
			expect.objectContaining({ code: "CASE_DETAIL_TAB_MOVE_NEEDS_GROUP" }),
		);
		expect(deleting.nextDoc).toBe(shared);
		for (const [app, first] of [
			[hidden, COLUMN],
			[shared, testUuid("visit-name")],
		] as const) {
			const shown = mutationCommitVerdict(
				app,
				statusVisibility(app, true),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!shown.ok) throw new Error(JSON.stringify(shown.findings));
			expect(
				shown.nextDoc.modules[moduleUuid].caseListConfig?.detailTabs?.[1]
					.startColumnUuid,
			).toBe(first);
			expect(shown.nextDoc.localization).toEqual(original.localization);
		}
	});

	it("keeps both listing overrides while showing saved values", () => {
		const moduleUuid = testUuid("listed-visits");
		const doc = editDoc(sharedWithVisits(false), (draft) => {
			const owner = draft.modules[draft.moduleOrder[0]];
			const list = owner.caseListConfig;
			const loc = draft.localization;
			if (!list || !loc) throw new Error("Expected a bilingual patient list.");
			const other = plainColumn(
				testUuid("other-status"),
				"condition_level",
				"Other",
			);
			list.columns.push(other);
			list.listColumnOrder.push(other.uuid);
			list.detailColumnOrder.push(other.uuid);
			draft.modules[moduleUuid] = {
				uuid: moduleUuid,
				id: "clinic",
				name: "Clinic",
				formsFromMenu: { menuUuid: owner.uuid },
				caseListConfig: list,
			};
			draft.formOrder[moduleUuid] = [];
			draft.moduleOrder.unshift(moduleUuid);
			owner.caseListConfig = caseListConfig([
				{ field: "case_name", header: "Name" },
			]);
			loc.translations.spa[patientResults] = {
				...loc.translations.spa[visitDetails],
				value: "Paciente sano",
				sourceFingerprint: translationSourceFingerprint("text", "Sano"),
			};
		});
		const showValues = (app: BlueprintDoc, raw: boolean) => {
			const result = mutationCommitVerdict(
				app,
				[
					{
						kind: "updateColumn",
						moduleUuid,
						uuid: COLUMN,
						column: {
							kind: "plain",
							field: "condition_level",
							header: "Status",
							...(raw && { showChoice: "saved-value" }),
						},
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!result.ok) throw new Error(JSON.stringify(result.findings));
			return result.nextDoc;
		};
		const raw = showValues(doc, true);
		expect(raw.modules[moduleUuid].caseListConfig?.columns[0]).toMatchObject({
			showChoice: "saved-value",
		});
		expect(raw.localization).toEqual(doc.localization);
		const units = translationUnitsById(raw);
		for (const id of [patientResults, visitDetails])
			expect(units.get(id)?.generated?.dormant).toBe(true);
		expect(
			units.has(generatedWordingId(COLUMN, "caseRows", propertyUnit("sick"))),
		).toBe(false);
		const shown = showValues(raw, false);
		expect(resolveTranslationUnitValue(shown, "spa", patientResults)).toBe(
			"Paciente sano",
		);
		expect(resolveTranslationUnitValue(shown, "spa", visitDetails)).toBe(
			"Visita completa",
		);
		const removed = mutationCommitVerdict(
			raw,
			[{ kind: "removeColumn", moduleUuid, uuid: COLUMN }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!removed.ok) throw new Error(JSON.stringify(removed.findings));
		const spanish = removed.nextDoc.localization?.translations.spa;
		expect(spanish?.[patientResults]).toBeUndefined();
		expect(spanish?.[visitDetails]).toBeUndefined();
		expect(spanish?.[visitLabel]?.value).toEqual(proseText("Completa"));
	});

	it.each(["patient", "visit", "shared"])(
		"retains unused patient wording through an unrelated edit (%s column)",
		(layout) => {
			const code = testUuid("patient-code");
			const base = propertyUnit("well");
			const rawKey = generatedWordingId(code, "caseRows", base);
			const detailKey = generatedWordingId(COLUMN, "caseDetails", base);
			const visit = casePropertyOptionTranslationUnitId(
				"visit",
				"condition_level",
				"well",
			);
			const wording = (value: string): TranslationEntry => ({
				value,
				sourceFingerprint: translationSourceFingerprint("text", "Well"),
				origin: "human",
				review: "reviewed",
				translatedFrom: "eng",
			});
			const doc = editDoc(
				patients(
					[option("well", "Well"), option("sick", "Sick")],
					new Map([[base, "Sano"]]),
					layout !== "patient",
				),
				(draft) => {
					const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
					const loc = draft.localization;
					if (!list || !loc)
						throw new Error("Expected a bilingual patient list.");
					list.columns.unshift(
						plainColumn(code, "condition_level", "Code", {
							showChoice: "saved-value",
							visibleInDetail: false,
						}),
					);
					list.listColumnOrder.unshift(code);
					list.detailColumnOrder.unshift(code);
					loc.generatedSourceWording = {
						[rawKey]: wording("Former code label"),
					};
					if (layout === "patient") return;
					// Only the patient's question writes the original choices. The
					// visit uses the same property and value with a different label.
					if (layout === "visit")
						list.columns[1] = plainColumn(COLUMN, "condition_level", "Visit", {
							visibleInList: false,
							notOnList: true,
						});
					list.detailTabs = [
						{
							uuid: testUuid("patient-visits"),
							title: "Visits",
							startColumnUuid: COLUMN,
							rowSource: { kind: "children", caseType: "visit" },
						},
					];
					loc.translations.spa[detailKey] = wording("Texto anterior");
					loc.translations.spa[visit] = {
						...loc.translations.spa[base],
						value: proseText("Completa"),
						sourceFingerprint: translationSourceFingerprint(
							"prose",
							proseText("Complete"),
						),
					};
				},
			);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const renamed = mutationCommitVerdict(
				doc,
				[{ kind: "setAppName", name: "Care" }],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!renamed.ok) throw new Error(JSON.stringify(renamed.findings));
			const next = renamed.nextDoc;
			expect(next.localization).toEqual(doc.localization);
			const units = translationUnitsById(next);
			expect(units.get(rawKey)?.generated?.dormant).toBe(true);
			expect(
				units.has(
					generatedWordingId(code, "caseRows", propertyUnit("retired")),
				),
			).toBe(false);
			const printed = canonical(next).localization;
			expect(printed?.generatedSourceWording?.[rawKey]).toBeUndefined();
			if (layout === "visit") {
				expect(units.get(base)?.dormant).toBe(true);
				expect(printed?.translations.spa[base]).toBeUndefined();
			} else {
				expect(printed?.translations.spa[base]?.value).toEqual(
					proseText("Sano"),
				);
				const rows = generatedWordingId(COLUMN, "caseRows", base);
				expect(units.get(rows)?.generated?.dormant).toBeUndefined();
				expect(resolveTranslationUnitValue(next, "spa", rows)).toBe("Sano");
			}
			if (layout === "patient") {
				expect(resolveTranslationUnitValue(next, "spa", detailKey)).toBe(
					"Sano",
				);
			} else {
				expect(units.get(detailKey)?.generated?.dormant).toBe(true);
				expect(printed?.translations.spa[detailKey]).toBeUndefined();
				const details = generatedWordingId(COLUMN, "caseDetails", visit);
				expect(units.get(details)?.generated?.dormant).toBeUndefined();
				expect(resolveTranslationUnitValue(next, "spa", details)).toBe(
					"Completa",
				);
				expect(
					units.get(generatedWordingId(COLUMN, "caseRows", visit))?.generated
						?.dormant,
				).toBe(true);
			}
		},
	);

	it("translates a listing menu's labels and keeps its sort on the saved values", async () => {
		const uuid = testUuid("listed-patients");
		const raw = plainColumn(testUuid("listed-raw"), "condition_level", "Code", {
			showChoice: "saved-value",
			sort: columnSort("asc", 0),
		});
		const doc = editDoc(
			patients(
				[option("well", "Well"), option("sick", "Sick")],
				new Map([
					[choiceUnit(WELL), "Bien"],
					[propertyUnit("well"), "Sano"],
					[propertyUnit("sick"), "Enfermo"],
				]),
			),
			(draft) => {
				const owner = draft.modules[draft.moduleOrder[0]];
				const config = owner.caseListConfig;
				if (!config) throw new Error("Expected the patient list.");
				config.columns.push(raw);
				config.listColumnOrder.push(raw.uuid);
				config.detailColumnOrder.push(raw.uuid);
				draft.modules[uuid] = {
					uuid,
					id: "clinic",
					name: "Clinic",
					formsFromMenu: { menuUuid: owner.uuid },
					caseListConfig: config,
				};
				draft.formOrder[uuid] = [];
				draft.moduleOrder.unshift(uuid);
				owner.caseListConfig = caseListConfig([
					{ field: "case_name", header: "Name" },
				]);
			},
		);
		const [listing] = exportedBody(doc).modules as Array<{
			case_details: { short: { columns: unknown[] } };
		}>;
		expect(listing.case_details.short.columns).toMatchObject([
			{
				format: "translatable-enum",
				enum: [
					{ value: { en: "Well", es: "Sano" } },
					{ value: { en: "Sick", es: "Enfermo" } },
				],
			},
			{ format: "plain", field: "condition_level" },
		]);
		const read = await expectReadsBack(doc);
		const columns = read.modules[uuid].caseListConfig?.columns;
		expect(columns).toMatchObject([
			{ uuid: COLUMN },
			{ uuid: raw.uuid, showChoice: "saved-value", sort: columnSort("asc", 0) },
		]);
		expect(columns?.[0]?.sort).toBeUndefined();
		expect(
			resolveTranslationUnitValue(
				read,
				"spa",
				generatedWordingId(COLUMN, "caseRows", propertyUnit("well")),
			),
		).toBe("Sano");
	});

	it("accounts for a Web Apps property on both copies of a linked column", async () => {
		const field = "aᲐprobe";
		const doc = editDoc(
			patients([option("well", "Well"), option("sick", "Sick")], new Map()),
			(draft) => {
				draft.caseTypes?.[0].properties.push({
					name: field,
					label: proseText("Site"),
					data_type: "text",
				});
				const config = draft.modules[draft.moduleOrder[0]].caseListConfig;
				if (!config) throw new Error("Expected the patient list.");
				const column = linkColumn(testUuid("web-site"), field, "Site", "Open");
				config.columns.push(column);
				config.listColumnOrder.push(column.uuid);
				config.detailColumnOrder.push(column.uuid);
			},
		);
		const outcome = readHqApp(
			await inputFor(exportedBody(doc), {
				appStrings: (app) => localAppStringTable(app, []),
				recordDialect: recordDialectRoundTrip,
			}),
			{ claims: "full" },
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.draft.declaration).toMatchObject({
			kind: "choices",
			choices: [{ runsOnlyOn: "web-apps" }],
		});
		expect(
			[...outcome.claims.records()]
				.filter(
					(row) =>
						row.entry === "expressions-and-data/web-apps-case-property-read",
				)
				.map((row) => row.where)
				.sort(),
		).toEqual([
			"/modules/0/case_details/long/columns/1/field",
			"/modules/0/case_details/short/columns/1/field",
		]);
	});

	it("accounts for each stored choice formula and attribute without inventing a formula for a saved value", async () => {
		const doc = editDoc(
			patients([option("well", "Well"), option("sick", "Sick")], new Map()),
			(doc) => {
				const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
				if (!config) throw new Error("Expected the patient list.");
				for (const column of [
					plainColumn(testUuid("shown-id"), "case_id", "ID"),
					plainColumn(testUuid("shown-value"), "condition_level", "Value", {
						showChoice: "saved-value",
					}),
				]) {
					config.columns.push(column);
					config.listColumnOrder.push(column.uuid);
					config.detailColumnOrder.push(column.uuid);
				}
			},
		);
		const outcome = readHqApp(
			await inputFor(exportedBody(doc), {
				appStrings: (app) => localAppStringTable(app, []),
				recordDialect: recordDialectRoundTrip,
			}),
			{ claims: "full" },
		);
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind).toBe("read");
		if (outcome.kind !== "read") return;
		const records = [...outcome.claims.records()];
		for (const screen of ["short", "long"]) {
			const uses = (index: number) =>
				records
					.filter(
						(row) =>
							row.where ===
								`/modules/0/case_details/${screen}/columns/${index}/field` &&
							(row.key?.startsWith("xpath-") || row.key?.startsWith("jr-fn:")),
					)
					.map((row) => row.key);
			expect(uses(0)).toEqual(
				expect.arrayContaining([
					"jr-fn:if",
					"xpath-expr:XPathVariableReference",
					"xpath-token:VAR",
					"xpath-expr:XPathEqExpr",
				]),
			);
			expect(uses(1)).toContain("xpath-axis:AXIS_ATTRIBUTE");
			expect(uses(2)).toEqual([]);
		}
	});

	it("keeps the label and saved value columns' identities after HQ changes their order", async () => {
		const raw = plainColumn(
			testUuid("shown-raw"),
			"condition_level",
			"Status",
			{ showChoice: "saved-value" },
		);
		const doc = editDoc(
			patients([option("well", "Well"), option("sick", "Sick")], new Map()),
			(doc) => {
				const config = doc.modules[doc.moduleOrder[0]].caseListConfig;
				if (!config) throw new Error("Expected the patient list.");
				config.columns.push(raw);
				config.listColumnOrder.push(raw.uuid);
				config.detailColumnOrder.push(raw.uuid);
			},
		);
		const answer = await readBack(doc, (modules) =>
			modules.map((module) => {
				const pair = module.case_details as {
					short: { columns: unknown[] };
					long: { columns: unknown[] };
				};
				pair.short.columns.reverse();
				pair.long.columns.reverse();
				return module;
			}),
		);
		expect(answer.defects).toEqual([]);
		expect(answer.kind === "account" ? answer.findings : []).toEqual([]);
		expect(answer.kind).toBe("read");
		if (answer.kind !== "read") return;
		const read = answer.draft.doc;
		expect(
			read.modules[read.moduleOrder[0]].caseListConfig?.columns,
		).toMatchObject([
			{ uuid: raw.uuid, showChoice: "saved-value" },
			{ uuid: COLUMN },
		]);
	});

	it("reads the labels' translations from the column, not from the select's choices", async () => {
		await expectReadsBack(
			patients(
				[option("well", "Well"), option("sick", "Sick")],
				new Map([
					[choiceUnit(WELL), "Bien"],
					[choiceUnit(SICK), "Enfermo"],
				]),
			),
		);
	});

	it("reads the labels' own translations where they differ from the select's", async () => {
		await expectReadsBack(
			patients(
				[option("well", "Well"), option("sick", "Sick")],
				new Map([
					[choiceUnit(WELL), "Bien"],
					[propertyUnit("well"), "Sano"],
					[propertyUnit("sick"), "Enfermo"],
				]),
			),
		);
	});

	it("reads the labels and the choices the column shows, where they differ from the select's", async () => {
		await expectReadsBack(
			patients(
				[option("sick", "Unwell"), option("well", "Doing well")],
				new Map(),
			),
		);
	});

	it("keeps a raw display when the reading rediscovers choices from the writer", async () => {
		const doc = patients(undefined, new Map([[choiceUnit(WELL), "Bien"]]));
		await expectReadsBack(doc);
		const outcome = await readBack(doc);
		if (outcome.kind !== "read") return;
		expect(
			shownFacts(outcome.draft.doc).property?.options?.map((one) => one.value),
		).toEqual(["well", "sick"]);
	});

	it("keeps raw values and translated labels as separate columns over the same property", async () => {
		const doc = patients(
			[option("well", "Well"), option("sick", "Sick")],
			new Map(),
		);
		const outcome = await readBack(doc, (modules) =>
			modules.map((module) => {
				const details = module.case_details as {
					long: { columns: Record<string, unknown>[] };
				};
				details.long.columns = details.long.columns.map((column) => ({
					...column,
					field: "condition_level",
					useXpathExpression: false,
					format: "plain",
					enum: [],
				}));
				return module;
			}),
		);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind).toBe("read");
		if (outcome.kind !== "read") return;
		const read = outcome.draft.doc;
		const columns = read.modules[read.moduleOrder[0]].caseListConfig?.columns;
		expect(columns).toMatchObject([
			{ kind: "plain", field: "condition_level", visibleInDetail: false },
			{
				kind: "plain",
				field: "condition_level",
				showChoice: "saved-value",
				notOnList: true,
			},
		]);
		await expectReadsBack(read);
	});
});
