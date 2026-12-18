import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { expandDoc } from "@/lib/commcare/expander";
import { validateHqJson } from "@/lib/commcare/validator/hqJsonOracle";
import { detailChoiceGuards } from "@/lib/doc/caseDetailTabMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	addLanguageMutation,
	heldLanguageWireCodes,
} from "@/lib/doc/languageMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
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
