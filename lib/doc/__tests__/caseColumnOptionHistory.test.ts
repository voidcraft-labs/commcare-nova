import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { expandDoc } from "@/lib/commcare/expander";
import { validateHqJson } from "@/lib/commcare/validator/hqJsonOracle";
import { detailChoiceGuards } from "@/lib/doc/caseDetailTabMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { withDetailFieldLayout } from "@/lib/doc/detailFieldVisibility";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	addLanguageMutation,
	heldLanguageWireCodes,
} from "@/lib/doc/languageMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	type BlueprintDoc,
	type Mutation,
	mutationSchema,
} from "@/lib/doc/types";
import {
	casePropertyOptionTranslationUnitId,
	plainColumn,
	proseText,
	translationUnitsById,
} from "@/lib/domain";
import { eq } from "@/lib/domain/expression";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { assertAdmittedDoc } from "./admittedDoc";
import { takeHistoryStep } from "./takeHistoryStep";

const area = testUuid("parent-area");
const household = casePropertyOptionTranslationUnitId("household", "area", "n");
const patient = casePropertyOptionTranslationUnitId("patient", "area", "n");
const results = generatedWordingId(area, "caseRows", household);
const visits = generatedWordingId(area, "caseDetails", patient);
const labels = [
	[household, proseText("Distrito norte")],
	[patient, proseText("Clínica norte")],
	[results, "Hogar del norte"],
	[visits, "Consulta del norte"],
] as const;

function areaProperty(label: string) {
	return {
		name: "area",
		label: proseText("Area"),
		data_type: "single_select" as const,
		options: [{ value: "n", label: proseText(label) }],
	};
}

function commit(doc: BlueprintDoc, mutations: Mutation[]) {
	const verdict = mutationCommitVerdict(
		doc,
		mutations.map((mutation) => mutationSchema.parse(mutation)),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return verdict.nextDoc;
}

// The same parent/area walk starts on a Patient in Results and a Visit
// in Details. Both options store "n", so the code alone cannot identify one.
function translatedList() {
	const name = plainColumn(testUuid("patient-name"), "case_name", "Name");
	const visit = plainColumn(testUuid("visit-name"), "case_name", "Visit", {
		visibleInList: false,
		notOnList: true,
	});
	const isVisit = eq(
		{ kind: "case-row-type" },
		{ kind: "case-type", caseType: "visit" },
	);
	const doc = buildDoc({
		caseTypes: [
			{ name: "household", properties: [areaProperty("North district")] },
			{
				name: "patient",
				parent_type: "household",
				properties: [areaProperty("North clinic")],
			},
			{ name: "visit", parent_type: "patient", properties: [] },
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListMenuItem: {},
				caseListConfig: {
					searchInputs: [],
					columns: [
						name,
						visit,
						plainColumn(area, "area", "Area", {
							via: [{ identifier: "parent" }],
						}),
					],
					detailTabs: [
						{
							uuid: testUuid("summary"),
							title: "Summary",
							startColumnUuid: name.uuid,
						},
						{
							uuid: testUuid("visits"),
							title: "Visits",
							startColumnUuid: visit.uuid,
							rowSource: {
								kind: "records",
								rows: { kind: "cases", source: "casedb", where: [isVisit] },
							},
						},
					],
				},
			},
		],
	});
	assertAdmittedDoc(doc);
	const units = translationUnitsById(doc);
	return commit(doc, [
		addLanguageMutation(heldLanguageWireCodes(doc), { language: "spa" }),
		...labels.map(([unitId, value]): Mutation => {
			const unit = units.get(unitId);
			if (!unit) throw new Error(`Missing label for ${unitId}`);
			return {
				kind: "setTranslation",
				language: "spa",
				unitId,
				entry: {
					value,
					sourceFingerprint: unit.sourceFingerprint,
					origin: "human",
					review: "reviewed",
					translatedFrom: "eng",
				},
			};
		}),
	]);
}

it.each(["Results", "Details", "first Details field"] as const)(
	"preserves ordinary labels through rename and reveal history on %s",
	(screen) => {
		const first = screen === "first Details field";
		const listOnly = screen === "Results";
		const type = listOnly ? "household" : "patient";
		const label = listOnly ? household : patient;
		const initial = editDoc(translatedList(), (draft) => {
			const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
			const entries = draft.localization?.translations.spa;
			if (!list?.detailTabs || !entries) throw new Error("Missing Visits");
			delete entries[visits];
			delete entries[results];
			if (first) {
				const [name, visit] = list.detailColumnOrder;
				list.detailColumnOrder = [name, area, visit];
				list.detailTabs[1].startColumnUuid = area;
			}
		});
		assertAdmittedDoc(initial);
		const moduleUuid = initial.moduleOrder[0];
		const store = createBlueprintDocStore();
		store.getState().load(toPersistableDoc(initial));
		store.getState().startTracking();
		const current = () => store.getState().doc;
		function apply(mutations: Mutation[]) {
			const result = mutationCommitVerdict(
				current(),
				mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!result.ok) throw new Error(JSON.stringify(result.findings));
			store.getState().commitDoc(result.nextDoc, result.mutations);
			return current();
		}
		function show(visible: boolean) {
			const doc = current();
			return apply(
				withDetailFieldLayout(
					moduleUuid,
					doc.modules[moduleUuid].caseListConfig,
					[
						{
							kind: "updateColumn",
							moduleUuid,
							uuid: area,
							visibilityPatch: listOnly
								? {
										surface: "list",
										visible,
										...(!visible && { notOnList: true }),
									}
								: { surface: "detail", visible },
						},
					],
					detailChoiceGuards(doc, moduleUuid),
				),
			);
		}
		const hidden = show(false);
		const entry = hidden.localization?.translations.spa[label];
		expect(entry?.value).toEqual(
			proseText(listOnly ? "Distrito norte" : "Clínica norte"),
		);
		if (first) {
			const withoutLabels = mutationCommitVerdict(
				hidden,
				[{ kind: "removeLanguage", code: "spa" }],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(withoutLabels.ok ? [] : withoutLabels.findings).toContainEqual(
				expect.objectContaining({ code: "CASE_DETAIL_TAB_MOVE_NEEDS_GROUP" }),
			);
			expect(withoutLabels.nextDoc).toBe(hidden);
		}
		const renames = ["patient", "household"].map((caseType) => ({
			caseType,
			from: "area",
			to: "district",
		}));
		for (const rename of renames) {
			const result = mutationCommitVerdict(
				hidden,
				[{ kind: "renameCaseProperties", renames: [rename] }],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(result.ok ? [] : result.findings).toContainEqual(
				expect.objectContaining({
					code: "MUTATION_CASE_PROPERTY_RENAME_INVALID",
				}),
			);
			expect(result.nextDoc).toBe(hidden);
		}
		const renamed = apply([{ kind: "renameCaseProperties", renames }]);
		const moved = casePropertyOptionTranslationUnitId(type, "district", "n");
		expect(renamed.localization?.translations.spa[label]).toBeUndefined();
		expect(renamed.localization?.translations.spa[moved]).toEqual(entry);
		expect(translationUnitsById(renamed).get(moved)?.dormant).toBe(true);
		const shown = show(true);
		expect(shown.modules[moduleUuid].caseListConfig?.detailTabs).toEqual(
			initial.modules[moduleUuid].caseListConfig?.detailTabs,
		);
		expect(shown.modules[moduleUuid].caseListConfig?.columns[2]).toMatchObject({
			field: "district",
		});
		expect(shown.localization?.translations.spa[moved]).toEqual(entry);
		expect(translationUnitsById(shown).get(moved)?.dormant).toBeUndefined();
		for (const [action, expected] of [
			["undo", renamed],
			["undo", hidden],
			["redo", renamed],
			["redo", shown],
		] as const) {
			takeHistoryStep(store, action);
			expect(toPersistableDoc(current())).toEqual(toPersistableDoc(expected));
		}
	},
);

it("shares the saved option inventory across menus", () => {
	const size = 40;
	const base = translatedList();
	const doc = buildDoc({
		caseTypes: [
			{ name: "patient", properties: [areaProperty("North clinic")] },
			{ name: "visit", properties: [] },
		],
		modules: Array.from({ length: size }, (_, i) => {
			const name = plainColumn(testUuid(`name-${i}`), "case_name", "Name");
			const owner = plainColumn(
				testUuid(`patient-${i}`),
				"case_name",
				"Patient",
				{
					visibleInList: false,
					notOnList: true,
				},
			);
			return {
				name: `Visits ${i}`,
				caseType: "visit",
				caseListMenuItem: {},
				caseListConfig: {
					searchInputs: [],
					columns: [
						name,
						owner,
						plainColumn(testUuid(`area-${i}`), "area", "Area", {
							visibleInDetail: false,
							visibleInList: false,
							notOnList: true,
							showChoice: "saved-value",
						}),
					],
					detailTabs: [
						{
							uuid: testUuid(`summary-${i}`),
							title: "Summary",
							startColumnUuid: name.uuid,
						},
						{
							uuid: testUuid(`patients-${i}`),
							title: "Patients",
							startColumnUuid: owner.uuid,
							rowSource: {
								kind: "records" as const,
								rows: {
									kind: "cases" as const,
									source: "casedb" as const,
									where: [
										eq(
											{ kind: "case-row-type" },
											{ kind: "case-type", caseType: "patient" },
										),
									],
								},
							},
						},
					],
				},
			};
		}),
	});
	let reads = 0;
	const counted = editDoc(doc, (draft) => {
		const property = draft.caseTypes?.[0].properties[0];
		const entry = base.localization?.translations.spa[patient];
		if (!property || !entry || !base.localization)
			throw new Error("Missing labels");
		draft.localization = structuredClone({
			...base.localization,
			translations: { spa: { [patient]: entry } },
		});
		property.options = Array.from({ length: size }, (_, i) => ({
			get value() {
				reads++;
				return i ? `other_${i}` : "n";
			},
			label: proseText(i ? `Other ${i}` : "North clinic"),
		}));
	});
	reads = 0;
	for (const [i, uuid] of counted.moduleOrder.entries())
		expect(detailChoiceGuards(counted, uuid).get(testUuid(`area-${i}`))).toBe(
			"saved",
		);
	expect(reads).toBeGreaterThanOrEqual(size);
	expect(reads).toBeLessThan(10 * size);
});

it("refuses a rename that would capture another field's saved labels and block Undo", () => {
	const doc = editDoc(translatedList(), (draft) => {
		const visit = draft.caseTypes?.find((type) => type.name === "visit");
		const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
		if (!visit || !list) throw new Error("Missing Visits");
		visit.properties.push({ ...areaProperty("North city"), name: "city" });
		const column = plainColumn(testUuid("visit-city"), "city", "City", {
			notOnList: true,
			visibleInList: false,
		});
		list.columns.push(column);
		list.listColumnOrder.push(column.uuid);
		list.detailColumnOrder.push(column.uuid);
	});
	assertAdmittedDoc(doc);
	const move = (to: string) =>
		mutationCommitVerdict(
			doc,
			[
				{
					kind: "renameCaseProperties",
					renames: [{ caseType: "visit", from: "city", to }],
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
	expect(move("district").ok).toBe(true);
	const result = move("area");
	expect(result.ok ? [] : result.findings).toContainEqual(
		expect.objectContaining({ code: "MUTATION_CASE_PROPERTY_RENAME_INVALID" }),
	);
	expect(result.nextDoc).toBe(doc);
});

it("keeps each parent’s labels when hiding and restoring a shared field", () => {
	let current = translatedList();
	const column = { moduleUuid: current.moduleOrder[0], uuid: area };
	const entries = current.localization?.translations.spa;
	for (const [id, value] of labels) expect(entries?.[id]?.value).toEqual(value);

	const update = { kind: "updateColumn", ...column } as const;
	for (const surface of ["detail", "list"] as const) {
		const hidden = commit(current, [
			{
				...update,
				visibilityPatch: {
					surface,
					visible: false,
					...(surface === "list" && { notOnList: true }),
				},
			},
		]);
		expect(hidden.localization?.translations.spa).toEqual(entries);
		const units = translationUnitsById(hidden);
		for (const [screen, base, wording, role] of [
			["list", household, results, "caseRows"],
			["detail", patient, visits, "caseDetails"],
		] as const) {
			const dormant = surface === screen;
			expect(units.get(base)?.dormant ?? false).toBe(dormant);
			expect(units.get(wording)?.generated).toEqual({
				role,
				base,
				...(dormant && { dormant: true }),
			});
		}
		current = commit(hidden, [
			{ ...update, visibilityPatch: { surface, visible: true } },
		]);
		expect(current.localization?.translations.spa).toEqual(entries);
	}

	const app = expandDoc(current);
	expect(validateHqJson(app)).toEqual([]);
	const { short, long } = app.modules[0].case_details;
	const path =
		"instance('casedb')/casedb/case[@case_id = current()/index/parent]/area";
	const field = `if(${path} = 'n', $nova_text_0000000000, ${path})`;
	const key = "nova_text_0000000000";
	expect(short.columns[1]).toMatchObject({
		field,
		enum: [{ key, value: { en: "North district", es: "Distrito norte" } }],
	});
	expect(long.columns[2]).toMatchObject({
		field,
		enum: [{ key, value: { en: "North clinic", es: "Clínica norte" } }],
	});
	// HQ names a label by its stored expression (including both walks),
	// removing every # and =. A shorter key leaves the ordinary label visible.
	const clean = field.replaceAll("=", "");
	expect(
		Object.fromEntries(
			Object.entries(app.translations?.es ?? {}).filter(([id]) =>
				id.includes(".enum."),
			),
		),
	).toEqual({
		[`m0.case_short.case_${clean}_2.enum.k${key}`]: "Hogar del norte",
		[`m0.case_long.case_${clean}_3.enum.k${key}`]: "Consulta del norte",
	});

	const removed = commit(current, [{ kind: "removeColumn", ...column }]);
	expect(removed.localization?.translations.spa ?? {}).toEqual({});
	const units = translationUnitsById(removed);
	for (const [id] of labels) expect(units.has(id)).toBe(false);
});

it("protects a saved Details override even while Results shows stored values", () => {
	const base = translatedList();
	const moduleUuid = base.moduleOrder[0];
	const hidden = editDoc(base, (draft) => {
		const column = draft.modules[moduleUuid].caseListConfig?.columns[2];
		const entries = draft.localization?.translations.spa;
		if (column?.kind !== "plain" || !entries) throw new Error("Missing Area");
		column.visibleInDetail = false;
		column.showChoice = "saved-value";
		delete entries[patient];
	});
	expect(translationUnitsById(hidden).get(visits)?.generated?.dormant).toBe(
		true,
	);
	const unsafe: Mutation[] = [
		{
			kind: "updateColumn",
			moduleUuid,
			uuid: area,
			visibilityPatch: { surface: "list", visible: false, notOnList: true },
		},
		{
			kind: "moveColumn",
			moduleUuid,
			surface: "detail",
			uuid: area,
			after: testUuid("patient-name"),
		},
	];
	const result = mutationCommitVerdict(
		hidden,
		unsafe,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (result.ok) throw new Error("Hide transferred a translated field");
	expect(result.findings[0].code).toBe("CASE_DETAIL_TAB_MOVE_NEEDS_GROUP");
	expect(result.nextDoc).toBe(hidden);
	// The Results override on the other parent cannot block a transfer.
	const cleared = editDoc(hidden, (draft) => {
		delete draft.localization?.translations.spa[visits];
	});
	expect(detailChoiceGuards(cleared, moduleUuid).has(area)).toBe(false);
});

it("checks repeated options once across hidden links and guards the exact column", () => {
	const base = translatedList();
	const moduleUuid = base.moduleOrder[0];
	const size = 48;
	const last = casePropertyOptionTranslationUnitId(
		"patient",
		"area",
		"n",
		size - 1,
	);
	let reads = 0;
	const doc = editDoc(base, (draft) => {
		const list = draft.modules[moduleUuid].caseListConfig;
		const property = draft.caseTypes?.find((type) => type.name === "patient")
			?.properties[0];
		const entries = draft.localization?.translations.spa;
		if (!list || !entries || !property) throw new Error("Missing Area");
		property.options = Array.from({ length: size }, () => ({
			get value() {
				reads++;
				return "n";
			},
			label: proseText("North clinic"),
		}));
		delete entries[patient];
		entries[generatedWordingId(area, "caseDetails", last)] = entries[visits];
		delete entries[visits];
		const link = list.columns[2];
		link.visibleInDetail = false;
		for (let i = 1; i < size; i++) {
			const uuid = testUuid(`other-area-${i}`);
			list.columns.push({ ...link, uuid });
			list.listColumnOrder.push(uuid);
			list.detailColumnOrder.push(uuid);
		}
	});
	reads = 0;
	expect([...detailChoiceGuards(doc, moduleUuid)]).toEqual([[area, "saved"]]);
	expect(reads).toBeGreaterThanOrEqual(size);
	expect(reads).toBeLessThanOrEqual(12 * size);
});
