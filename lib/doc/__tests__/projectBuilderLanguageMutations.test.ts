import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	editDoc,
	f,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import { columnSnapshotMutations } from "@/lib/doc/caseListColumnMutations";
import { caseSearchConfigPatchMutations } from "@/lib/doc/caseSearchConfigPatchMutations";
import { applyMutations } from "@/lib/doc/mutations";
import { projectBuilderLanguageMutations } from "@/lib/doc/projectBuilderLanguageMutations";
import { planSearchInputGroups } from "@/lib/doc/searchInputGroupMutations";
import { searchInputUpdateMutation } from "@/lib/doc/searchInputMutations";
import type { BlueprintDoc, Mutation } from "@/lib/doc/types";
import {
	caseListWordingUnitId,
	collectLocalizedTranslationUnits,
	collectTranslationUnits,
	effectiveAppLocalization,
	isOrdinaryCaseSearchConfig,
	makeTranslationUnitId,
	NO_SEARCH_SCREEN_TITLE,
	type ProseTemplate,
	projectLocalizedModule,
	proseText,
	searchScreenTitleText,
	simpleSearchInputDef,
	type TranslationUnit,
} from "@/lib/domain";
import {
	input,
	literal,
	matchesPattern,
	term,
} from "@/lib/domain/expression/builders";

const MODULE = testUuid("localized-builder-module");
const FORM = testUuid("localized-builder-form");
const FIELD = testUuid("localized-builder-field");
const OPTION_OPEN = testUuid("localized-builder-option-open");
const OPTION_CLOSED = testUuid("localized-builder-option-closed");
const OPTION_NEW = testUuid("localized-builder-option-new");
const COLUMN = testUuid("localized-builder-column");
const CASE_OPTION_COLUMN = testUuid("localized-builder-case-option-column");
const SEARCH_INPUT = testUuid("localized-builder-search-input");

function spanishValue(unit: TranslationUnit) {
	switch (unit.id) {
		case makeTranslationUnitId("app", "name"):
			return "Clínica";
		case makeTranslationUnitId("module", MODULE, "name"):
			return "Pacientes";
		case makeTranslationUnitId("form", FORM, "name"):
			return "Registro";
		case makeTranslationUnitId("field", FIELD, "label"):
			return proseText("Estado");
		case makeTranslationUnitId("field", FIELD, "hint"):
			return proseText("Elija uno");
		case makeTranslationUnitId("field", FIELD, "option", OPTION_OPEN):
			return proseText("Abierto");
		case makeTranslationUnitId("field", FIELD, "option", OPTION_CLOSED):
			return proseText("Cerrado");
		case makeTranslationUnitId("column", COLUMN, "header"):
			return "Estado";
		case makeTranslationUnitId("column", COLUMN, "mapping", "open"):
			return "Abierto";
		case makeTranslationUnitId("column", COLUMN, "mapping", "closed"):
			return "Cerrado";
		case makeTranslationUnitId("search-input", SEARCH_INPUT, "label"):
			return "Nombre del paciente";
		case makeTranslationUnitId("search-input", SEARCH_INPUT, "hint"):
			return "Como aparece en la tarjeta";
		case makeTranslationUnitId(
			"search-input",
			SEARCH_INPUT,
			"required-message",
		):
			return "Escriba un nombre";
		case makeTranslationUnitId(
			"search-input",
			SEARCH_INPUT,
			"validation-message",
		):
			return "Empiece con mayúscula";
		case makeTranslationUnitId("module", MODULE, "search-title"):
			return "Buscar pacientes";
		case makeTranslationUnitId("module", MODULE, "search-subtitle"):
			return "Use cualquier dato conocido";
		case makeTranslationUnitId(
			"case-property-option",
			"patient",
			"status",
			"open",
		):
			return proseText("Abierto");
		case makeTranslationUnitId(
			"case-property-option",
			"patient",
			"status",
			"closed",
		):
			return proseText("Cerrado");
		default:
			return unit.source;
	}
}

function fixture(): BlueprintDoc {
	const built = buildDoc({
		appId: "localized-builder",
		appName: "Clinic",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{
						name: "status",
						label: "Status",
						data_type: "single_select",
						options: [
							{ value: "open", label: "Open" },
							{ value: "closed", label: "Closed" },
						],
					},
				],
			},
		],
		modules: [
			{
				uuid: MODULE,
				id: "patients",
				name: "Patients",
				caseType: "patient",
				caseListConfig: resolveCaseListConfig({
					columns: [
						{
							uuid: COLUMN,
							kind: "id-mapping",
							field: "status",
							header: "Status",
							mapping: [
								{ value: "open", label: "Open" },
								{ value: "closed", label: "Closed" },
							],
						},
						{
							uuid: CASE_OPTION_COLUMN,
							kind: "plain",
							field: "status",
							header: "Current status",
						},
					],
					searchInputs: [
						simpleSearchInputDef(
							SEARCH_INPUT,
							"patient_name",
							"Patient name",
							"text",
							"case_name",
							{
								hint: "As it appears on the card",
								required: { message: "Give a name" },
								validation: {
									rule: matchesPattern(input(SEARCH_INPUT), "^[A-Z]"),
									message: "Start with a capital letter",
								},
							},
						),
					],
				}),
				caseSearchConfig: {
					searchScreenSubtitle: "Use any known information",
				},
				forms: [
					{
						uuid: FORM,
						id: "registration",
						name: "Registration",
						type: "survey",
						fields: [
							f({
								uuid: FIELD,
								id: "status",
								kind: "single_select",
								label: "Status",
								hint: "Choose one",
								optionsSource: {
									kind: "inline",
									options: [
										{
											uuid: OPTION_OPEN,
											value: "open",
											label: proseText("Open"),
										},
										{
											uuid: OPTION_CLOSED,
											value: "closed",
											label: proseText("Closed"),
										},
									],
								},
							}),
						],
					},
				],
			},
		],
	});
	const units = collectTranslationUnits(built);
	return editDoc(built, (doc) => {
		doc.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "spa"],
			wireCodes: { eng: "en", spa: "es" },
			translations: {
				spa: Object.fromEntries(
					units.map((unit) => [
						unit.id,
						{
							value: spanishValue(unit),
							sourceFingerprint: unit.sourceFingerprint,
							origin: "human" as const,
							review: "reviewed" as const,
							translatedFrom: "eng",
						},
					]),
				),
			},
		};
	});
}

function project(doc: BlueprintDoc, mutations: Mutation[]): Mutation[] {
	const result = projectBuilderLanguageMutations(doc, "spa", mutations);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.message);
	return result.mutations;
}

function apply(doc: BlueprintDoc, mutations: Mutation[]): BlueprintDoc {
	return produce(doc, (draft) => {
		applyMutations(draft, mutations);
	});
}

describe("projectBuilderLanguageMutations", () => {
	it("honors the last target edit when a batch returns a string to its original translation", () => {
		const doc = fixture();
		const next = apply(
			doc,
			project(doc, [
				{ kind: "setAppName", name: "Cambio" },
				{ kind: "setAppName", name: "Clínica" },
			]),
		);
		expect(next.appName).toBe("Clinic");
		expect(
			next.localization?.translations.spa?.[
				makeTranslationUnitId("app", "name")
			]?.value,
		).toBe("Clínica");
	});

	it("honors a clear after creating a previously missing target in the same batch", () => {
		const id = makeTranslationUnitId("module", MODULE, "search-subtitle");
		const doc = editDoc(fixture(), (doc) => {
			if (!doc.localization) throw new Error("Missing localization");
			delete doc.localization.translations.spa[id];
		});
		const next = apply(
			doc,
			project(doc, [
				{
					kind: "updateModule",
					uuid: MODULE,
					patch: {},
					caseSearchConfigPatch: { searchScreenSubtitle: "Nueva frase" },
				},
				{
					kind: "updateModule",
					uuid: MODULE,
					patch: {},
					caseSearchConfigPatch: { searchScreenSubtitle: null },
				},
			]),
		);
		expect(next.modules[MODULE]?.caseSearchConfig).toMatchObject({
			searchScreenSubtitle: "Use any known information",
		});
		expect(next.localization?.translations.spa?.[id]).toBeUndefined();
	});

	it("restores a target after a clear even when it equals the pre-batch value", () => {
		const doc = fixture();
		const id = makeTranslationUnitId("module", MODULE, "search-subtitle");
		const next = apply(
			doc,
			project(doc, [
				{
					kind: "updateModule",
					uuid: MODULE,
					patch: {},
					caseSearchConfigPatch: { searchScreenSubtitle: null },
				},
				{
					kind: "updateModule",
					uuid: MODULE,
					patch: {},
					caseSearchConfigPatch: {
						searchScreenSubtitle: "Use cualquier dato conocido",
					},
				},
			]),
		);
		expect(next.localization?.translations.spa?.[id]?.value).toBe(
			"Use cualquier dato conocido",
		);
		expect(next.modules[MODULE]?.caseSearchConfig).toMatchObject({
			searchScreenSubtitle: "Use any known information",
		});
	});

	it("writes app, module, form, and field text only to the selected target", () => {
		const doc = fixture();
		const mutations = project(doc, [
			{ kind: "setAppName", name: "Clínica comunitaria" },
			{ kind: "renameModule", uuid: MODULE, newId: "Clientes" },
			{ kind: "renameForm", uuid: FORM, newId: "Alta" },
			{
				kind: "updateField",
				uuid: FIELD,
				targetKind: "single_select",
				patch: { label: proseText("Situación"), id: "current_status" },
			},
		]);

		const next = apply(doc, mutations);
		expect(next.appName).toBe("Clinic");
		expect(next.modules[MODULE]?.name).toBe("Patients");
		expect(next.forms[FORM]?.name).toBe("Registration");
		expect(next.fields[FIELD]).toMatchObject({
			label: proseText("Status"),
			id: "current_status",
		});
		expect(next.localization?.translations.spa).toMatchObject({
			[makeTranslationUnitId("app", "name")]: {
				value: "Clínica comunitaria",
				origin: "human",
				review: "reviewed",
			},
			[makeTranslationUnitId("module", MODULE, "name")]: { value: "Clientes" },
			[makeTranslationUnitId("form", FORM, "name")]: { value: "Alta" },
		});
		expect(
			effectiveAppLocalization(next.localization).translations.spa?.[
				makeTranslationUnitId("field", FIELD, "label")
			]?.value,
		).toEqual(proseText("Situación"));
	});

	it("restores existing option source labels while preserving structural and new-option edits", () => {
		const doc = fixture();
		const mutations = project(doc, [
			{
				kind: "updateField",
				uuid: FIELD,
				targetKind: "single_select",
				patch: {
					optionsSource: {
						kind: "inline",
						options: [
							{
								uuid: OPTION_OPEN,
								value: "open_now",
								label: proseText("Abierto ahora"),
							},
							{
								uuid: OPTION_CLOSED,
								value: "closed",
								label: proseText("Cerrado"),
							},
							{
								uuid: OPTION_NEW,
								value: "pending",
								label: proseText("Pending"),
							},
						],
					},
				},
			},
		]);

		expect(mutations.map((mutation) => mutation.kind)).toEqual([
			"updateField",
			"setTranslation",
		]);
		const next = apply(doc, mutations);
		if (!("optionsSource" in next.fields[FIELD])) {
			throw new Error("Expected a select field.");
		}
		expect(next.fields[FIELD].optionsSource).toEqual({
			kind: "inline",
			options: [
				{
					uuid: OPTION_OPEN,
					value: "open_now",
					label: proseText("Open"),
				},
				{
					uuid: OPTION_CLOSED,
					value: "closed",
					label: proseText("Closed"),
				},
				{
					uuid: OPTION_NEW,
					value: "pending",
					label: proseText("Pending"),
				},
			],
		});
		expect(
			effectiveAppLocalization(next.localization).translations.spa?.[
				makeTranslationUnitId("field", FIELD, "option", OPTION_OPEN)
			]?.value,
		).toEqual(proseText("Abierto ahora"));
	});

	it("preserves case-option translations across a structural kind conversion", () => {
		const doc = fixture();
		const current = doc.caseTypes?.[0]?.properties[0];
		if (current === undefined) throw new Error("Expected the case property.");
		const mutations = project(doc, [
			{
				kind: "setCaseProperty",
				caseType: "patient",
				property: { ...current, data_type: "multi_select" },
			},
		]);

		expect(mutations.map((mutation) => mutation.kind)).toEqual([
			"setCaseProperty",
		]);
		const next = apply(doc, mutations);
		expect(next.caseTypes?.[0]?.properties[0]?.data_type).toBe("multi_select");
		expect(
			effectiveAppLocalization(next.localization).translations.spa?.[
				makeTranslationUnitId(
					"case-property-option",
					"patient",
					"status",
					"open",
				)
			]?.value,
		).toEqual(proseText("Abierto"));
	});

	it("does not promote unchanged localized column snapshots into new human reviews", () => {
		const doc = fixture();
		const localized = projectLocalizedModule(doc, "spa", MODULE);
		if (localized?.caseListConfig === undefined) {
			throw new Error("Expected a localized case list.");
		}
		const current = localized.caseListConfig.columns[0];
		const changed = { ...current, field: "current_status" };
		const planned = columnSnapshotMutations(MODULE, current, changed);
		const mutations = project(doc, planned);

		expect(mutations).toHaveLength(1);
		expect(mutations[0]).toMatchObject({
			kind: "updateColumn",
			column: {
				field: "current_status",
				header: "Status",
				mapping: [
					{ value: "open", label: "Open" },
					{ value: "closed", label: "Closed" },
				],
			},
		});
	});

	it("requires a source-lens edit when an ID-mapping row would create a new string", () => {
		const doc = fixture();
		const localized = projectLocalizedModule(doc, "spa", MODULE);
		if (localized?.caseListConfig === undefined) {
			throw new Error("Expected a localized case list.");
		}
		const current = localized.caseListConfig.columns[0];
		if (current.kind !== "id-mapping") {
			throw new Error("Expected an ID-mapping column.");
		}
		const planned = columnSnapshotMutations(MODULE, current, {
			...current,
			mapping: [...current.mapping, { value: "pending", label: "Pendiente" }],
		});

		expect(projectBuilderLanguageMutations(doc, "spa", planned)).toEqual({
			ok: false,
			message:
				"Add this worker-facing content in English first, then translate it into Español.",
		});
	});

	it("reads an ID-mapping row whose saved value changes in place as the row it was", () => {
		// A row keyed by its saved value moves to another text unit as its value changes; the
		// edit is structural, and its words stay the source's (the Builder's commit carries the
		// row's translations, `mappingRowTranslationCarry`).
		const doc = fixture();
		const localized = projectLocalizedModule(doc, "spa", MODULE);
		const current = localized?.caseListConfig?.columns[0];
		if (current?.kind !== "id-mapping") {
			throw new Error("Expected an ID-mapping column.");
		}
		const planned = columnSnapshotMutations(MODULE, current, {
			...current,
			mapping: [
				{ ...current.mapping[0], value: "open_now" },
				current.mapping[1],
			],
		});

		const projection = projectBuilderLanguageMutations(doc, "spa", planned);
		if (!projection.ok) throw new Error(projection.message);
		const update = projection.mutations.find(
			(mutation) => mutation.kind === "updateColumn",
		);
		expect(
			update?.kind === "updateColumn" && update.column?.kind === "id-mapping"
				? update.column.mapping
				: undefined,
		).toEqual([
			{ value: "open_now", label: "Open" },
			{ value: "closed", label: "Closed" },
		]);
		expect(
			projection.mutations.some(
				(mutation) => mutation.kind === "setTranslation",
			),
		).toBe(false);
	});

	it("writes an actual column and derived Search-default edit to target overlays", () => {
		const doc = fixture();
		const localized = projectLocalizedModule(doc, "spa", MODULE);
		if (localized?.caseListConfig === undefined) {
			throw new Error("Expected a localized case list.");
		}
		const current = localized.caseListConfig.columns[0];
		const columnMutations = columnSnapshotMutations(MODULE, current, {
			...current,
			header: "Situación",
		});
		const searchMutations = caseSearchConfigPatchMutations(
			MODULE,
			localized.caseSearchConfig,
			{
				...localized.caseSearchConfig,
				searchScreenTitle: "Encontrar pacientes",
			},
		);
		const mutations = project(doc, [...columnMutations, ...searchMutations]);
		const next = apply(doc, mutations);

		expect(next.modules[MODULE]?.caseListConfig?.columns[0]?.header).toBe(
			"Status",
		);
		expect(next.modules[MODULE]?.caseSearchConfig).toEqual({
			searchScreenSubtitle: "Use any known information",
		});
		const translations = effectiveAppLocalization(next.localization)
			.translations.spa;
		expect(
			translations?.[makeTranslationUnitId("column", COLUMN, "header")]?.value,
		).toBe("Situación");
		expect(
			translations?.[makeTranslationUnitId("module", MODULE, "search-title")]
				?.value,
		).toBe("Encontrar pacientes");
	});

	it("turns a search's title off on the source under another language, and on again in that language alone", () => {
		const doc = fixture();
		const localized = projectLocalizedModule(doc, "spa", MODULE);
		const before = localized?.caseSearchConfig;
		if (before === undefined) throw new Error("Expected a localized search.");
		const off = project(
			doc,
			caseSearchConfigPatchMutations(MODULE, before, {
				...before,
				searchScreenTitle: NO_SEARCH_SCREEN_TITLE,
			}),
		);
		const untitled = apply(doc, off);
		expect(untitled.modules[MODULE]?.caseSearchConfig).toMatchObject({
			searchScreenTitle: NO_SEARCH_SCREEN_TITLE,
		});
		// The title unit stays, blank in the source, and this language holds no title of its own.
		const unit = makeTranslationUnitId("module", MODULE, "search-title");
		expect(
			collectTranslationUnits(untitled).find((one) => one.id === unit)?.source,
		).toBe("");
		expect(
			effectiveAppLocalization(untitled.localization).translations.spa?.[unit],
		).toBeUndefined();
		const shown = projectLocalizedModule(
			untitled,
			"spa",
			MODULE,
		)?.caseSearchConfig;
		if (!isOrdinaryCaseSearchConfig(shown))
			throw new Error("Expected a localized search.");
		expect(shown.searchScreenTitle).toEqual(NO_SEARCH_SCREEN_TITLE);

		// Turned on in this language, the title is this language's own text: the source keeps none.
		const on = project(
			untitled,
			caseSearchConfigPatchMutations(MODULE, shown, {
				...shown,
				searchScreenTitle: "Buscar",
			}),
		);
		expect(on).not.toHaveLength(0);
		const restored = apply(untitled, on);
		expect(restored.modules[MODULE]?.caseSearchConfig).toMatchObject({
			searchScreenTitle: NO_SEARCH_SCREEN_TITLE,
		});
		expect(
			searchScreenTitleText(
				projectLocalizedModule(restored, "spa", MODULE)?.caseSearchConfig,
			),
		).toBe("Buscar");

		// Show a title switched back on in this language clears the source's
		// none: every language shows its title again, as before it went off.
		const { searchScreenTitle: _none, ...withoutTitle } = shown;
		const switchedOn = apply(
			untitled,
			project(
				untitled,
				caseSearchConfigPatchMutations(MODULE, shown, withoutTitle),
			),
		);
		const source = switchedOn.modules[MODULE]?.caseSearchConfig;
		if (!isOrdinaryCaseSearchConfig(source))
			throw new Error("Expected a source search.");
		expect(source.searchScreenTitle).toBeUndefined();
		for (const language of ["eng", "spa"] as const)
			expect(
				searchScreenTitleText(
					projectLocalizedModule(switchedOn, language, MODULE)
						?.caseSearchConfig,
				),
			).not.toBeNull();
	});

	// A translation taken from the title the source had translates nothing once
	// the source shows none, and nothing can bring it up to date, so turning the
	// title off removes it: no language counts a title out of date that Translate
	// can't repair.
	it("drops other languages' translations of a title the source turns off", () => {
		const doc = fixture();
		const localized = projectLocalizedModule(doc, "spa", MODULE);
		const before = localized?.caseSearchConfig;
		if (before === undefined) throw new Error("Expected a localized search.");
		const translated = apply(
			doc,
			project(
				doc,
				caseSearchConfigPatchMutations(MODULE, before, {
					...before,
					searchScreenTitle: "Encontrar pacientes",
				}),
			),
		);
		const unit = makeTranslationUnitId("module", MODULE, "search-title");
		expect(
			effectiveAppLocalization(translated.localization).translations.spa?.[
				unit
			],
		).toBeDefined();
		const off = apply(translated, [
			{
				kind: "updateModule",
				uuid: MODULE,
				patch: {},
				caseSearchConfigPatch: { searchScreenTitle: NO_SEARCH_SCREEN_TITLE },
			} as Mutation,
		]);
		expect(
			effectiveAppLocalization(off.localization).translations.spa?.[unit],
		).toBeUndefined();
		expect(
			collectLocalizedTranslationUnits(off, "spa").find(
				(one) => one.id === unit,
			)?.status,
		).toBe("ready");
	});

	it("leaves source-lens mutations canonical and refuses a removed target", () => {
		const doc = fixture();
		const mutation: Mutation = {
			kind: "setAppName",
			name: "Community clinic",
		};
		expect(projectBuilderLanguageMutations(doc, "eng", [mutation])).toEqual({
			ok: true,
			mutations: [mutation],
		});
		expect(projectBuilderLanguageMutations(doc, "fra", [mutation])).toEqual({
			ok: false,
			message:
				"The selected worker language no longer belongs to this app. Choose another language and try again.",
		});
	});

	it("writes a case list's own words edited under another language to that language alone", () => {
		const doc = produce(fixture(), (draft) => {
			const list = draft.modules[MODULE]?.caseListConfig;
			if (list === undefined)
				throw new Error("The fixture holds no case list.");
			list.emptyText = "No patients yet";
		});
		const unit = caseListWordingUnitId(MODULE, "empty");
		const projected = project(doc, [
			{
				kind: "setCaseListMeta",
				uuid: MODULE,
				patch: { emptyText: "Aún no hay pacientes" },
			},
		]);
		expect(projected).toEqual([
			expect.objectContaining({
				kind: "setTranslation",
				language: "spa",
				unitId: unit,
				entry: expect.objectContaining({ value: "Aún no hay pacientes" }),
			}),
		]);
		const next = apply(doc, projected);
		expect(next.modules[MODULE]?.caseListConfig?.emptyText).toBe(
			"No patients yet",
		);
		// The Continue label the source never held is the source's to add first.
		expect(
			projectBuilderLanguageMutations(doc, "spa", [
				{
					kind: "setCaseListMeta",
					uuid: MODULE,
					patch: { selectButtonText: "Seguir" },
				},
			]).ok,
		).toBe(false);
	});

	it("requires optional worker content to be created in the source language first", () => {
		const doc = fixture();
		expect(
			projectBuilderLanguageMutations(doc, "spa", [
				{
					kind: "updateField",
					uuid: FIELD,
					targetKind: "single_select",
					patch: { help: proseText("Ayuda") },
				},
			]),
		).toEqual({
			ok: false,
			message:
				"Add this worker-facing content in English first, then translate it into Español.",
		});
	});

	it("keeps a deliberate omission of a source reference in a target label", () => {
		const relabeled = editDoc(fixture(), (doc) => {
			const protectedField = doc.fields[FIELD];
			if (!("label" in protectedField)) {
				throw new Error("Expected a visible field.");
			}
			protectedField.label = {
				parts: [
					{ kind: "text", text: "Status for " },
					{ kind: "case-ref", caseType: "patient", property: "case_name" },
				],
			};
		});
		const unit = collectTranslationUnits(relabeled).find(
			(candidate) =>
				candidate.id === makeTranslationUnitId("field", FIELD, "label"),
		);
		if (unit === undefined) throw new Error("Expected the protected unit.");
		const localization = relabeled.localization;
		if (localization === undefined) {
			throw new Error("Expected persisted localization.");
		}
		const doc = editDoc(relabeled, (doc) => {
			doc.localization = {
				...localization,
				translations: {
					...localization.translations,
					spa: {
						...localization.translations.spa,
						[unit.id]: {
							value: unit.source,
							sourceFingerprint: unit.sourceFingerprint,
							origin: "human",
							review: "reviewed",
							translatedFrom: "eng",
						},
					},
				},
			};
		});

		expect(
			projectBuilderLanguageMutations(doc, "spa", [
				{
					kind: "updateField",
					uuid: FIELD,
					targetKind: "single_select",
					patch: { label: proseText("Estado") },
				},
			]),
		).toMatchObject({
			ok: true,
			mutations: [
				{ kind: "setTranslation", entry: { valueMode: "independent-values" } },
			],
		});
	});

	it("retains a target formula independently and keeps an ordinary translation of a moved value", () => {
		const count = (value: number) => ({
			kind: "value" as const,
			expression: {
				kind: "arith" as const,
				op: "+" as const,
				left: {
					kind: "term" as const,
					term: { kind: "literal" as const, value: 1 },
				},
				right: {
					kind: "term" as const,
					term: { kind: "literal" as const, value },
				},
			},
		});
		const relabeled = editDoc(fixture(), (doc) => {
			const protectedField = doc.fields[FIELD];
			if (!("label" in protectedField)) {
				throw new Error("Expected a visible field.");
			}
			protectedField.label = {
				parts: [{ kind: "text", text: "Visits: " }, count(2)],
			};
		});
		const unit = collectTranslationUnits(relabeled).find(
			(candidate) =>
				candidate.id === makeTranslationUnitId("field", FIELD, "label"),
		);
		if (unit === undefined) throw new Error("Expected the protected unit.");
		const localization = relabeled.localization;
		if (localization === undefined) {
			throw new Error("Expected persisted localization.");
		}
		const doc = editDoc(relabeled, (doc) => {
			doc.localization = {
				...localization,
				translations: {
					...localization.translations,
					spa: {
						...localization.translations.spa,
						[unit.id]: {
							value: unit.source,
							sourceFingerprint: unit.sourceFingerprint,
							origin: "human",
							review: "reviewed",
							translatedFrom: "eng",
						},
					},
				},
			};
		});
		const edit = (label: ProseTemplate) =>
			projectBuilderLanguageMutations(doc, "spa", [
				{
					kind: "updateField",
					uuid: FIELD,
					targetKind: "single_select",
					patch: { label },
				},
			]);

		expect(
			edit({ parts: [{ kind: "text", text: "Visitas: " }, count(3)] }),
		).toMatchObject({
			ok: true,
			mutations: [
				{ kind: "setTranslation", entry: { valueMode: "independent-values" } },
			],
		});
		expect(
			edit({ parts: [count(2), { kind: "text", text: " visitas" }] }).ok,
		).toBe(true);
	});

	it("projects a Search prompt's hint and messages into the selected language", () => {
		const doc = fixture();
		const localized = projectLocalizedModule(doc, "spa", MODULE);
		const prompt = localized?.caseListConfig?.searchInputs[0];
		if (prompt === undefined || prompt.kind === "hidden") {
			throw new Error("Expected a visible localized prompt.");
		}
		expect(prompt.label).toBe("Nombre del paciente");
		expect(prompt.hint).toBe("Como aparece en la tarjeta");
		expect(prompt.required?.message).toBe("Escriba un nombre");
		expect(prompt.validation?.message).toBe("Empiece con mayúscula");
	});

	it("redirects a Search prompt's hint and messages to the selected target", () => {
		const doc = fixture();
		const current = doc.modules[MODULE]?.caseListConfig?.searchInputs[0];
		if (
			current === undefined ||
			current.kind === "hidden" ||
			current.kind === "address"
		) {
			throw new Error("Expected a visible prompt.");
		}
		const { uuid: _uuid, ...content } = current;
		const mutations = project(doc, [
			{
				kind: "updateSearchInput",
				moduleUuid: MODULE,
				uuid: SEARCH_INPUT,
				searchInput: {
					...content,
					label: "Nombre",
					hint: "Tal como está en la tarjeta",
					required: { message: "Indique un nombre" },
					validation: {
						rule:
							current.validation?.rule ??
							matchesPattern(input(SEARCH_INPUT), "^[A-Z]"),
						message: "Use mayúscula inicial",
					},
				},
			},
		]);
		const next = apply(doc, mutations);
		const source = next.modules[MODULE]?.caseListConfig?.searchInputs[0];
		if (source === undefined || source.kind === "hidden") {
			throw new Error("Expected a visible prompt.");
		}
		expect(source.label).toBe("Patient name");
		expect(source.hint).toBe("As it appears on the card");
		expect(source.required?.message).toBe("Give a name");
		expect(source.validation?.message).toBe("Start with a capital letter");
		const translations = effectiveAppLocalization(next.localization)
			.translations.spa;
		expect(
			translations?.[
				makeTranslationUnitId("search-input", SEARCH_INPUT, "hint")
			]?.value,
		).toBe("Tal como está en la tarjeta");
		expect(
			translations?.[
				makeTranslationUnitId("search-input", SEARCH_INPUT, "required-message")
			]?.value,
		).toBe("Indique un nombre");
		expect(
			translations?.[
				makeTranslationUnitId(
					"search-input",
					SEARCH_INPUT,
					"validation-message",
				)
			]?.value,
		).toBe("Use mayúscula inicial");
	});

	it("keeps a physical Sort by move when the same edit translates or clears its name", () => {
		const first = testUuid("first-calculation");
		const second = testUuid("second-calculation");
		const doc = apply(
			fixture(),
			[first, second].map((uuid, priority) => ({
				kind: "addCalculatedSort",
				moduleUuid: MODULE,
				sort: {
					uuid,
					priority,
					direction: "asc",
					expression: term(literal(priority)),
					label: priority ? "Second" : "First",
				},
			})),
		);
		const update: Mutation = {
			kind: "updateCalculatedSort",
			moduleUuid: MODULE,
			uuid: second,
			after: null,
			patch: { label: "Segundo" },
		};
		const moved = apply(doc, project(doc, [update]));
		const raw = moved.modules[MODULE]?.caseListConfig?.calculatedSorts;
		expect(raw?.map((rule) => [rule.uuid, rule.label])).toEqual([
			[second, "Second"],
			[first, "First"],
		]);
		expect(
			projectLocalizedModule(moved, "spa", MODULE)?.caseListConfig
				?.calculatedSorts?.[0]?.label,
		).toBe("Segundo");
		const cleared = apply(
			moved,
			project(moved, [{ ...update, after: first, patch: { label: null } }]),
		);
		expect(
			projectLocalizedModule(
				cleared,
				"spa",
				MODULE,
			)?.caseListConfig?.calculatedSorts?.map((rule) => [
				rule.uuid,
				rule.label,
			]),
		).toEqual([
			[first, "First"],
			[second, "Second"],
		]);
	});

	it("keeps Search field wording when moving the field between headings in another language", () => {
		const first = testUuid("localized-search-heading-first");
		const second = testUuid("localized-search-heading-second");
		const doc = produce(fixture(), (draft) => {
			const list = draft.modules[MODULE]?.caseListConfig;
			const field = list?.searchInputs[0];
			if (!list || !field) throw new Error("Expected a Search field.");
			list.searchInputGroups = [
				{ uuid: first, label: "Identity" },
				{ uuid: second, label: "Other information" },
			];
			field.group = first;
		});
		const canonical = doc.modules[MODULE]?.caseListConfig;
		const localized = projectLocalizedModule(
			doc,
			"spa",
			MODULE,
		)?.caseListConfig;
		if (!canonical || !localized?.searchInputGroups)
			throw new Error("Expected Search headings.");

		const layout = localized.searchInputGroups.map((group) => ({
			...group,
			inputs: group.uuid === second ? [SEARCH_INPUT] : [],
		}));
		const change = planSearchInputGroups(MODULE, canonical, layout);
		if ("error" in change) throw new Error(change.error);
		const next = apply(doc, project(doc, change.mutations));

		expect(next.modules[MODULE]?.caseListConfig?.searchInputs[0]).toEqual({
			...canonical.searchInputs[0],
			group: second,
		});
		expect(
			projectLocalizedModule(next, "spa", MODULE)?.caseListConfig
				?.searchInputs[0],
		).toEqual({
			...localized.searchInputs[0],
			group: second,
		});
		expect(next.localization?.translations).toEqual(
			doc.localization?.translations,
		);
	});

	it("keeps a saved Search heading's position when only its label changes", () => {
		const first = testUuid("search-saved-order-first");
		const second = testUuid("search-saved-order-second");
		const doc = produce(fixture(), (draft) => {
			const list = draft.modules[MODULE]?.caseListConfig;
			const field = list?.searchInputs[0];
			if (!list || !field) throw new Error("Expected a Search field.");
			list.searchInputGroups = [
				{ uuid: first, label: "Identity", afterInput: null },
				{ uuid: second, label: "Other information", afterInput: field.uuid },
			];
			field.group = second;
		});
		const saved = doc.modules[MODULE]?.caseListConfig;
		if (!saved) throw new Error("Expected the saved Search layout.");
		const edit = planSearchInputGroups(MODULE, saved, [
			{ uuid: first, label: "Identity", inputs: [] },
			{ uuid: second, label: "Edited in Nova", inputs: [SEARCH_INPUT] },
		]);
		if ("error" in edit) throw new Error(edit.error);
		const after = apply(doc, edit.mutations).modules[MODULE]?.caseListConfig;
		expect(after?.searchInputGroups).toEqual([
			{ uuid: first, label: "Identity", afterInput: null },
			{ uuid: second, label: "Edited in Nova", afterInput: SEARCH_INPUT },
		]);
		expect(after?.searchInputs).toEqual(saved.searchInputs);
		const emptied = apply(doc, [
			{ kind: "removeSearchInput", moduleUuid: MODULE, uuid: SEARCH_INPUT },
		]).modules[MODULE]?.caseListConfig;
		expect(emptied?.searchInputs).toEqual([]);
		expect(emptied?.searchInputGroups).toEqual([
			{ uuid: first, label: "Identity", afterInput: null },
			{ uuid: second, label: "Other information", afterInput: null },
		]);
	});

	it("keeps unmatched Search fields in place when adding an empty heading", () => {
		const heading = testUuid("matching-heading");
		const unmatched = testUuid("unmatched-input");
		const last = testUuid("last-matching-input");
		const added = testUuid("new-empty-heading");
		const doc = produce(fixture(), (draft) => {
			const list = draft.modules[MODULE]?.caseListConfig;
			const input = list?.searchInputs[0];
			if (!list || !input) throw Error("Expected a Search field");
			list.searchInputGroups = [
				{ uuid: heading, label: "Identity", afterInput: null },
			];
			input.group = heading;
			list.searchInputs.push(
				{
					...input,
					uuid: unmatched,
					group: undefined,
					name: "other",
					savedGroupKey: "older",
				},
				{ ...input, uuid: last, name: "last" },
			);
		});
		const list = doc.modules[MODULE]?.caseListConfig;
		if (!list) throw Error("Expected Search settings");
		const planned = planSearchInputGroups(MODULE, list, [
			{ uuid: heading, label: "Identity", inputs: [SEARCH_INPUT, last] },
			{ uuid: added, label: "More", inputs: [] },
		]);
		if ("error" in planned) throw Error(planned.error);
		const next = apply(doc, planned.mutations).modules[MODULE]?.caseListConfig;
		expect(next?.searchInputs).toEqual(list.searchInputs);
		expect(next?.searchInputGroups).toEqual([
			{ uuid: heading, label: "Identity", afterInput: null },
			{ uuid: added, label: "More", afterInput: last },
		]);
	});

	it("retains a saved orphan key on an ordinary Search field edit", () => {
		const heading = testUuid("other-search-heading");
		const doc = produce(fixture(), (draft) => {
			const list = draft.modules[MODULE]?.caseListConfig;
			const field = list?.searchInputs[0];
			if (!list || !field) throw Error("Expected the retained Search field");
			list.searchInputGroups = [
				{ uuid: heading, label: "Other group", afterInput: null },
			];
			field.savedGroupKey = "a_heading_hq_no_longer_has";
		});
		const current = doc.modules[MODULE]?.caseListConfig?.searchInputs[0];
		if (!current) throw Error("Expected the retained Search field");
		const { savedGroupKey: _saved, ...newLabel } = current;
		const edited = apply(doc, [
			searchInputUpdateMutation(MODULE, current, {
				...newLabel,
				label: "Edited in Nova",
			}),
		]);
		expect(
			edited.modules[MODULE]?.caseListConfig?.searchInputs[0],
		).toMatchObject({
			uuid: current.uuid,
			label: "Edited in Nova",
			savedGroupKey: current.savedGroupKey,
		});
	});

	it("applies an explicit within-heading reorder despite saved heading positions", () => {
		const heading = testUuid("saved-search-heading");
		const nextInput = testUuid("saved-search-field");
		const doc = produce(fixture(), (draft) => {
			const list = draft.modules[MODULE]?.caseListConfig;
			const field = list?.searchInputs[0];
			if (!list || !field) throw new Error("Expected a Search field.");
			list.searchInputGroups = [
				{ uuid: heading, label: "Identity", afterInput: field.uuid },
			];
			field.group = heading;
			list.searchInputs.push({
				...field,
				uuid: nextInput,
				name: "second_check",
				label: "Second check",
			});
		});
		const saved = doc.modules[MODULE]?.caseListConfig;
		if (!saved) throw new Error("Expected the saved Search layout.");
		const edit = planSearchInputGroups(MODULE, saved, [
			{ uuid: heading, label: "Identity", inputs: [nextInput, SEARCH_INPUT] },
		]);
		if ("error" in edit) throw new Error(edit.error);
		const applied = apply(doc, edit.mutations).modules[MODULE]?.caseListConfig;
		expect(applied?.searchInputs.map(({ uuid }) => uuid)).toEqual([
			nextInput,
			SEARCH_INPUT,
		]);
		expect(applied?.searchInputGroups).toMatchObject([
			{ uuid: heading, label: "Identity" },
		]);
	});

	it("clears a Search prompt's translated hint when the worker-language editor removes it, keeping the source", () => {
		const doc = fixture();
		const current = doc.modules[MODULE]?.caseListConfig?.searchInputs[0];
		if (
			current === undefined ||
			current.kind === "hidden" ||
			current.kind === "address"
		) {
			throw new Error("Expected a visible prompt.");
		}
		const { uuid: _uuid, hint: _hint, ...content } = current;
		const next = apply(
			doc,
			project(doc, [
				{
					kind: "updateSearchInput",
					moduleUuid: MODULE,
					uuid: SEARCH_INPUT,
					searchInput: content,
				},
			]),
		);
		const source = next.modules[MODULE]?.caseListConfig?.searchInputs[0];
		if (source === undefined || source.kind === "hidden") {
			throw new Error("Expected a visible prompt.");
		}
		expect(source.hint).toBe("As it appears on the card");
		expect(
			effectiveAppLocalization(next.localization).translations.spa?.[
				makeTranslationUnitId("search-input", SEARCH_INPUT, "hint")
			],
		).toBeUndefined();
	});

	it("requires a Search prompt's optional sentences to exist in the source language first", () => {
		const doc = fixture();
		const current = doc.modules[MODULE]?.caseListConfig?.searchInputs[0];
		if (
			current === undefined ||
			current.kind === "hidden" ||
			current.kind === "address"
		) {
			throw new Error("Expected a visible prompt.");
		}
		const { uuid: _uuid, ...content } = current;
		expect(
			projectBuilderLanguageMutations(doc, "spa", [
				{
					kind: "updateSearchInput",
					moduleUuid: MODULE,
					uuid: SEARCH_INPUT,
					searchInput: { ...content, required: { message: "Obligatorio" } },
				},
			]).ok,
		).toBe(true);
		const withoutMessage = produce(doc, (draft) => {
			const prompt = draft.modules[MODULE]?.caseListConfig?.searchInputs[0];
			if (
				prompt !== undefined &&
				prompt.kind !== "hidden" &&
				prompt.kind !== "address"
			) {
				prompt.required = {};
			}
		});
		expect(
			projectBuilderLanguageMutations(withoutMessage, "spa", [
				{
					kind: "updateSearchInput",
					moduleUuid: MODULE,
					uuid: SEARCH_INPUT,
					searchInput: { ...content, required: { message: "Obligatorio" } },
				},
			]),
		).toEqual({
			ok: false,
			message:
				"Add this worker-facing content in English first, then translate it into Español.",
		});
	});
});
