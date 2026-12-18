import { expect, it } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import { caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import {
	REGISTER,
	ROUTE,
	SOURCE,
	twoMenus,
	VISIT,
} from "@/lib/commcare/__tests__/menuFormRoutesFixture";
import { planCasePropertyRenames } from "@/lib/doc/casePropertyRenames";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { workerWording } from "@/lib/doc/localizationWorkspace";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { moduleCaseProperties } from "@/lib/doc/moduleCaseProperties";
import { appliedBatch } from "@/lib/doc/mutations";
import { referencingSlotsOf } from "@/lib/doc/referenceIndex";
import {
	caseListModuleMutations,
	listedFormMenuMutations,
} from "@/lib/doc/scaffolds";
import { sharedChildUuid } from "@/lib/doc/sharedFormChildren";
import {
	changeListedMenuSource,
	withListedMenuHierarchy,
} from "@/lib/doc/sharedMenuHierarchy";
import type { BlueprintDoc, Mutation } from "@/lib/doc/types";
import { userFacingErrors } from "@/lib/doc/userFacingErrors";
import {
	calculatedColumn,
	casePropertyTargetKey,
	columnPropertyBindings,
	idMappingColumn,
	makeTranslationUnitId,
	plainColumn,
	projectLocalizedModule,
	resolveTranslationUnitValue,
	simpleSearchInputDef,
	tileCell,
	translationUnitsById,
} from "@/lib/domain";
import { caseMappingTextUnit } from "@/lib/domain/caseMappingRows";
import { eq, input, literal, term } from "@/lib/domain/expression";
import { calculatedSortWordingId } from "@/lib/domain/generatedWording";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import { navigationFilesInLanguage } from "@/lib/domain/navigationMedia";
import { proseText } from "@/lib/domain/prose";
import { previewCaseListOrderLocale } from "@/lib/preview/engine/caseListOrder";
import { assertAdmittedDoc } from "./admittedDoc";

function apply(doc: BlueprintDoc, mutations: readonly Mutation[]) {
	const verdict = mutationCommitVerdict(
		doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return verdict.nextDoc;
}

it.each(["listing", "records"] as const)(
	"protects an open site link with one known owner on a %s row",
	(screen) => {
		const records = screen === "records";
		const menu = records ? SOURCE : ROUTE;
		const id = testUuid("site-area");
		const owner = records ? "facility" : "patient";
		const doc = editDoc(twoMenus(), (draft) => {
			const list = draft.modules[menu].caseListConfig;
			const types = draft.caseTypes;
			if (!list || !types) throw new Error("Missing patient list");
			const area = { name: "area", label: proseText("Area") };
			if (records) {
				// Only the outer case has a known site.
				types[0].relations = [{ identifier: "site", targetType: "facility" }];
				types.push(
					{ name: "facility", properties: [area] },
					{ name: "visit", properties: [] },
				);
				list.detailTabs = [
					{
						uuid: testUuid("summary"),
						title: "Patient",
						startColumnUuid: list.columns[0].uuid,
					},
					{
						uuid: testUuid("visit-tab"),
						title: "Visits",
						startColumnUuid: id,
						rowSource: {
							kind: "records",
							rows: {
								kind: "cases",
								source: "casedb",
								where: [
									eq(
										{ kind: "case-row-type" },
										{ kind: "case-type", caseType: "visit" },
									),
								],
							},
						},
					},
				];
			} else types[0].properties.push(area);
			list.columns.push(
				plainColumn(id, "area", "Area", {
					via: [{ identifier: "site" }],
					...(records && { visibleInList: false, notOnList: true as const }),
				}),
			);
			list.listColumnOrder.push(id);
			list.detailColumnOrder.push(id);
		});
		assertAdmittedDoc(doc);
		const command = {
			kind: "renameCaseProperties" as const,
			referenceScope: "all" as const,
			renames: [{ caseType: owner, from: "area", to: "district" }],
		};
		expect(
			referencingSlotsOf(doc, casePropertyTargetKey(owner, "area")).get(menu),
		).toContain("case_list_column_field");
		expect(planCasePropertyRenames(doc, command)).toMatchObject({
			ok: false,
			issue: {
				reason: "related-read-changes-meaning",
				dependent: expect.stringContaining(
					`site → area column in ${doc.modules[menu].name}`,
				),
			},
		});
		if (!records) return;
		// Only the Visit row reads the column. An open outer link cannot veto its rename.
		const closed = editDoc(doc, (draft) => {
			if (!draft.caseTypes) throw new Error("Missing case types");
			delete draft.caseTypes[0].relations;
			draft.caseTypes[2].relations = [
				{ identifier: "site", targetType: "facility" },
			];
		});
		assertAdmittedDoc(closed);
		expect(
			apply(closed, [command]).modules[menu].caseListConfig?.columns.at(-1),
		).toMatchObject({ field: "district", via: [{ identifier: "site" }] });
	},
);

it("indexes the declaring types once for different properties on an open site link", () => {
	const size = 48;
	let reads = 0;
	const doc = editDoc(twoMenus(), (draft) => {
		for (let i = 0; i < size; i++) {
			draft.caseTypes?.[0].properties.push({
				get name() {
					reads++;
					return `area_${i}`;
				},
				label: proseText(`Area ${i}`),
			});
		}
	});
	if (!doc.caseTypes) throw new Error("Missing case types");
	reads = 0;
	for (let i = 0; i < size; i++) {
		expect(
			columnPropertyBindings(
				{ field: `area_${i}`, via: [{ identifier: "site" }] },
				"patient",
				doc.caseTypes,
			),
		).toEqual(["patient"]);
	}
	expect(reads).toBeGreaterThanOrEqual(size);
	expect(reads).toBeLessThanOrEqual(3 * size);
});

it("keeps the saved swap on a menu that borrows its case type and follows a new swap", () => {
	const doc = editDoc(twoMenus(), (draft) => {
		draft.caseTypes?.[0].properties.push(
			{ name: "area", label: proseText("Area") },
			{ name: "district", label: proseText("District") },
		);
		const list = draft.modules[ROUTE].caseListConfig;
		if (!list) throw new Error("Missing clinic list");
		const id = testUuid("clinic-area");
		list.columns.push(plainColumn(id, "area", "Area"));
		list.listColumnOrder.push(id);
		list.detailColumnOrder.push(id);
	});
	assertAdmittedDoc(doc);
	expect(doc.modules[ROUTE].caseType).toBeUndefined();
	const saved = {
		kind: "renameCaseProperties" as const,
		renames: [
			{ caseType: "patient", from: "area", to: "district" },
			{ caseType: "patient", from: "district", to: "area" },
		],
	};
	// Earlier edits moved the catalog but skipped a menu with no case type of its own.
	const replay = appliedBatch(doc, [saved]).doc;
	expect(replay.caseTypes?.[0].properties.slice(-2)).toMatchObject([
		{ name: "district", label: proseText("Area") },
		{ name: "area", label: proseText("District") },
	]);
	expect(replay.modules[ROUTE]).toEqual(doc.modules[ROUTE]);
	const current = { ...saved, referenceScope: "all" as const };
	const next = apply(doc, [current]);
	expect(next.modules[ROUTE].caseListConfig?.columns[1]).toMatchObject({
		field: "district",
	});
	expect(appliedBatch(doc, [current]).doc).toEqual(next);
});

it("renames fields on a menu that lists another menu’s forms with one tab layout walk", () => {
	const count = 48;
	let starts = 0;
	const doc = editDoc(twoMenus(), (draft) => {
		draft.caseTypes?.[0].properties.push({
			name: "area",
			label: proseText("Area"),
		});
		const list = draft.modules[ROUTE].caseListConfig;
		if (!list) throw new Error("Missing clinic list.");
		const first = list.columns[0].uuid;
		list.detailTabs = [
			{
				uuid: testUuid("clinic-tab"),
				title: "Patient",
				get startColumnUuid() {
					starts++;
					return first;
				},
			},
		];
		for (let i = 0; i < count; i++) {
			const uuid = testUuid(`clinic-area-${i}`);
			list.columns.push(
				plainColumn(uuid, "area", "Area", {
					visibleInDetail: false,
					visibleInList: false,
					notOnList: true,
				}),
			);
			list.detailColumnOrder.push(uuid);
			list.listColumnOrder.push(uuid);
		}
	});
	// Keep the original tab objects (and their counters) on a writable
	// copy of the layout. A fresh index per column would read each start
	// once per field instead of once per layout.
	const copy = structuredClone(doc.modules[ROUTE]);
	const tabs = doc.modules[ROUTE].caseListConfig?.detailTabs;
	if (!copy.caseListConfig || !tabs) throw new Error("Missing clinic tabs.");
	copy.caseListConfig.detailTabs = [...tabs];
	starts = 0;
	const columns = [...moduleCaseProperties(doc, copy)].filter(
		(ref) => ref.name === "area",
	);
	expect(columns).toHaveLength(count);
	expect(
		columns.every(
			(ref) => ref.types.length === 1 && ref.types[0] === "patient",
		),
	).toBe(true);
	expect(starts).toBeGreaterThan(0);
	expect(starts).toBeLessThanOrEqual(3);
	const renamed = apply(doc, [
		{
			kind: "renameCaseProperties",
			referenceScope: "all",
			renames: [{ caseType: "patient", from: "area", to: "district" }],
		},
	]);
	const saved = renamed.modules[ROUTE].caseListConfig?.columns.slice(1);
	expect(saved).toHaveLength(count);
	expect(
		saved?.every(
			(column) => column.kind === "plain" && column.field === "district",
		),
	).toBe(true);
	expect(
		referencingSlotsOf(
			renamed,
			casePropertyTargetKey("patient", "district"),
		).get(ROUTE),
	).toContain("case_list_column_field");
});

it("indexes and rewrites a shared form route’s own Android lookup against its inherited case type", () => {
	const source = twoMenus();

	const doc = apply(source, [
		{
			kind: "addCaseProperty",
			caseType: "patient",
			property: {
				name: "scan_id",
				label: proseText("Scan ID"),
				data_type: "text",
			},
		},
		{
			kind: "setCaseListMeta",
			uuid: ROUTE,
			patch: {
				deviceLookup: {
					action: "org.example.LOOKUP",
					label: "Find patient",
					resultHeading: "Confidence",
					resultProperty: "scan_id",
					extras: [{ name: "mode", value: "scan" }],
					responses: ["match"],
				},
			},
		},
	]);
	const readByRoute = (state: BlueprintDoc, property: string) =>
		referencingSlotsOf(state, casePropertyTargetKey("patient", property)).get(
			ROUTE,
		);
	const lookupOf = (state: BlueprintDoc, module: typeof ROUTE) =>
		state.modules[module]?.caseListConfig?.deviceLookup;
	expect(doc.modules[ROUTE]?.caseType).toBeUndefined();
	expect(readByRoute(doc, "scan_id")).toEqual([
		"case_list_lookup_result_property",
	]);

	const renamed = apply(doc, [
		{
			kind: "renameCaseProperties",
			referenceScope: "all",
			renames: [{ caseType: "patient", from: "scan_id", to: "card_id" }],
		},
	]);
	expect(readByRoute(renamed, "scan_id")).toBeUndefined();
	expect(readByRoute(renamed, "card_id")).toEqual([
		"case_list_lookup_result_property",
	]);
	expect(lookupOf(renamed, ROUTE)?.resultProperty).toBe("card_id");
	expect(lookupOf(renamed, SOURCE)).toBeUndefined();

	const remove: Mutation = {
		kind: "removeCaseProperty",
		caseType: "patient",
		property: "card_id",
	};
	const refused = mutationCommitVerdict(
		renamed,
		[remove],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (refused.ok) throw new Error("Expected removal to be refused");
	expect(refused.findings).toMatchObject([
		{
			code: "CASE_LIST_DEVICE_LOOKUP_INVALID",
			location: { moduleUuid: ROUTE },
			details: { reason: "confidence-property" },
		},
	]);
	expect(userFacingErrors(refused.findings)).toEqual([
		"The Android lookup can match by a text property when the list shows one record type. You can choose an available text property or match by Record ID.",
	]);

	const removed = apply(renamed, [
		{
			kind: "setCaseListMeta",
			uuid: ROUTE,
			patch: { deviceLookup: null },
		},
		remove,
	]);
	expect(readByRoute(removed, "card_id")).toBeUndefined();
	expect(lookupOf(removed, ROUTE)).toBeUndefined();
});

it("replays per-form changes to a listed menu while preserving an unrelated form link and a concurrent exclusion", () => {
	const doc = twoMenus();
	const added = { uuid: testUuid("register-in-clinic"), id: "clinic-register" };
	const before = apply(doc, [
		{
			kind: "addEntryPoint",
			entryPoint: added,
			target: { kind: "form", moduleUuid: ROUTE, formUuid: REGISTER },
		},
	]);
	const after = apply(before, [
		{
			kind: "updateModule",
			uuid: ROUTE,
			patch: {},
			listedForm: { sourceUuid: SOURCE, formUuid: REGISTER, included: true },
		},
		{
			kind: "updateEntryPoint",
			entryPointUuid: added.uuid,
			patch: { id: "register-here" },
		},
	]);
	const edits = diffDocsToMutations(before, after);
	expect(apply(before, edits)).toEqual(after);
	const concurrent = apply(before, [
		{
			kind: "updateModule",
			uuid: ROUTE,
			patch: {},
			listedForm: { sourceUuid: SOURCE, formUuid: VISIT, included: false },
		},
	]);
	const replayed = apply(concurrent, edits).modules[ROUTE].formsFromMenu;
	expect(replayed?.excludedFormUuids).toEqual([VISIT]);
	expect(replayed?.entryPoints?.map((row) => row.entryPoint.id)).toEqual([
		"clinic-visit",
		"register-here",
	]);
	expect(apply(after, diffDocsToMutations(after, before))).toEqual(before);
	expect(
		mutationCommitVerdict(
			before,
			[
				{
					kind: "updateModule",
					uuid: ROUTE,
					patch: { formsFromMenu: { menuUuid: SOURCE, entryPoints: [] } },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		).ok,
	).toBe(false);
});

it("preserves a listed child and its edited columns on reorder, removes it with the source child, and restores its real identities", () => {
	const before = twoMenus();
	const scaffold = caseListModuleMutations(before, {
		caseType: "patient",
		name: "Neighborhood",
		parentModuleUuid: SOURCE,
	});
	const edits = withListedMenuHierarchy(before, scaffold.mutations);
	const after = apply(before, edits);
	const child = sharedChildUuid(ROUTE, scaffold.moduleUuid);
	const settings = after.modules[child]?.caseListConfig;
	const column = settings?.columns[0];
	const original =
		after.modules[scaffold.moduleUuid]?.caseListConfig?.columns[0];
	if (!column || !original)
		throw new Error("The two paths need separate columns.");
	expect(after.modules[child].parentModuleUuid).toBe(ROUTE);
	expect(after.modules[child].formsFromMenu?.menuUuid).toBe(
		scaffold.moduleUuid,
	);
	expect(column.uuid).not.toBe(original.uuid);
	const renamed = apply(after, [
		{ kind: "renameModule", uuid: child, newId: "Clinic area" },
	]);
	const reorder = withListedMenuHierarchy(renamed, [
		{ kind: "moveModule", uuid: scaffold.moduleUuid, after: null },
	]);
	expect(apply(renamed, reorder).modules[child]).toEqual(
		renamed.modules[child],
	);
	const detach = withListedMenuHierarchy(renamed, [
		{ kind: "moveModule", uuid: child, parentModuleUuid: null, after: null },
	]);
	const detached = mutationCommitVerdict(
		renamed,
		detach,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(detached).toMatchObject({
		ok: false,
		findings: expect.arrayContaining([
			expect.objectContaining({ code: "MENU_FORM_SOURCE_INVALID" }),
		]),
	});
	// Deleting the generated child alone names the steps a person can take.
	expect(
		mutationCommitVerdict(
			renamed,
			withListedMenuHierarchy(renamed, [{ kind: "removeModule", uuid: child }]),
			LOOKUP_CONTEXT_UNAVAILABLE,
		),
	).toMatchObject({
		ok: false,
		findings: expect.arrayContaining([
			expect.objectContaining({
				code: "MENU_FORM_SOURCE_INVALID",
				message:
					"“Neighborhood” appears in “Clinic” because “Patients” has it. Hide its forms in “Clinic”, or remove “Neighborhood” from “Patients”.",
			}),
		]),
	});
	const remove = withListedMenuHierarchy(renamed, [
		{ kind: "removeModule", uuid: scaffold.moduleUuid },
	]);
	const deleted = apply(renamed, remove);
	expect(deleted.modules[child]).toBeUndefined();
	expect(deleted.forms).toEqual(renamed.forms);
	expect(apply(deleted, diffDocsToMutations(deleted, renamed))).toEqual(
		renamed,
	);
});

it("retains an existing shortcut's location when its owning menu moves", () => {
	const before = twoMenus();
	const firstParent = caseListModuleMutations(before, {
		caseType: "patient",
		name: "Visits",
	});
	const secondParent = caseListModuleMutations(before, {
		caseType: "patient",
		name: "Outreach",
	});
	const together = apply(before, [
		...firstParent.mutations,
		...secondParent.mutations,
		{
			kind: "moveModule",
			uuid: SOURCE,
			parentModuleUuid: firstParent.moduleUuid,
			after: null,
		},
		{
			kind: "moveModule",
			uuid: ROUTE,
			parentModuleUuid: firstParent.moduleUuid,
			after: SOURCE,
		},
	]);
	const moved = apply(
		together,
		withListedMenuHierarchy(together, [
			{
				kind: "moveModule",
				uuid: SOURCE,
				parentModuleUuid: secondParent.moduleUuid,
				after: null,
			},
		]),
	);
	expect(moved.modules[ROUTE]).toEqual(together.modules[ROUTE]);
	expect(moved.modules[SOURCE]?.parentModuleUuid).toBe(secondParent.moduleUuid);
	expect(apply(together, diffDocsToMutations(together, moved))).toEqual(moved);
});

it.each([
	{ kind: "text" as const, text: "New" },
	{ kind: "calculation" as const, expression: term(literal("3")) },
])("starts a listed child with its source child's $kind badge", (badge) => {
	const before = twoMenus();
	const scaffold = caseListModuleMutations(before, {
		caseType: "patient",
		name: "Neighborhood",
		parentModuleUuid: SOURCE,
	});
	const born = scaffold.mutations.map((mutation) =>
		mutation.kind === "addModule" &&
		mutation.module.uuid === scaffold.moduleUuid
			? { ...mutation, module: { ...mutation.module, badge } }
			: mutation,
	);
	const after = apply(before, withListedMenuHierarchy(before, born));
	expect(after.modules[scaffold.moduleUuid]?.badge).toEqual(badge);
	const child = sharedChildUuid(ROUTE, scaffold.moduleUuid);
	expect(after.modules[child]?.formsFromMenu?.menuUuid).toBe(
		scaffold.moduleUuid,
	);
	expect(after.modules[child]?.badge).toEqual(badge);
});

it("starts a listed child with its source child's localized navigation files", () => {
	const before = editDoc(twoMenus(), (doc) => {
		doc.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "fra"],
			wireCodes: { eng: "en", fra: "fr" },
			translations: { fra: {} },
		};
	});
	const scaffold = caseListModuleMutations(before, {
		caseType: "patient",
		name: "Neighborhood",
		parentModuleUuid: SOURCE,
	});
	const icon = testMediaAssetId("neighborhood-icon");
	const audioLabel = testMediaAssetId("neighborhood-audio");
	const formerlyUsed = testMediaAssetId("neighborhood-former-icon");
	const born = scaffold.mutations.map((mutation) =>
		mutation.kind === "addModule" &&
		mutation.module.uuid === scaffold.moduleUuid
			? {
					...mutation,
					module: {
						...mutation.module,
						icon: testMediaAssetId("neighborhood-shared-icon"),
						audioLabel: testMediaAssetId("neighborhood-shared-audio"),
						mediaByLanguage: {
							fra: { icon, audioLabel },
							eng: { icon: "blank" as const },
						},
						mediaByFormerCode: { fre: { icon: formerlyUsed } },
					},
				}
			: mutation,
	);
	const after = apply(before, withListedMenuHierarchy(before, born));
	const child = after.modules[sharedChildUuid(ROUTE, scaffold.moduleUuid)];
	expect(child.mediaByLanguage?.eng?.icon).toBe("blank");
	expect(child.mediaByFormerCode?.fre?.icon).toBe(formerlyUsed);
	expect(
		navigationFilesInLanguage(
			child,
			"fra",
			effectiveAppLocalization(after.localization),
		),
	).toEqual({ icon, audioLabel });
});

it("gives a listed child's detail, search and wording settings their own identities", () => {
	const before = editDoc(
		apply(twoMenus(), [{ kind: "removeModule", uuid: ROUTE }]),
		(draft) => {
			draft.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "fra"],
				wireCodes: { eng: "en", fra: "fr" },
				translations: { fra: {} },
			};
		},
	);
	const scaffold = caseListModuleMutations(before, {
		caseType: "patient",
		name: "Neighborhood",
		parentModuleUuid: SOURCE,
	});
	const text = testUuid("appointment-word");
	const row = {
		uuid: testUuid("patient-name-rule"),
		value: "Dana",
		label: "Seen",
	};
	const mapping = idMappingColumn(
		testUuid("mapping"),
		"case_name",
		"Status",
		[row],
		{ visibleInList: false },
	);
	const calculation = calculatedColumn(
		testUuid("calculation"),
		"When",
		{
			kind: "case-text",
			textUuid: text,
		},
		{ visibleInList: false, notOnList: true },
	);
	calculation.texts = [{ uuid: text, label: "Morning" }];
	const config = caseListConfig([{ field: "case_name", header: "Patient" }]);
	config.columns.push(mapping, calculation);
	config.listColumnOrder.push(mapping.uuid, calculation.uuid);
	config.detailColumnOrder.push(mapping.uuid, calculation.uuid);
	const [name] = config.columns;
	const tab = {
		uuid: testUuid("visits-tab"),
		title: "Visits",
		startColumnUuid: name.uuid,
	};
	const search = simpleSearchInputDef(
		testUuid("search-name"),
		"patient_name",
		"Patient name",
		"text",
		"case_name",
	);
	config.detailTabs = [tab];
	config.detailTile = {
		cells: Object.fromEntries(
			config.columns.map(({ uuid }, i) => [uuid, tileCell(0, i, 4, 1)]),
		),
	};
	config.calculatedSorts = [
		{
			uuid: testUuid("arrival-order"),
			direction: "asc",
			priority: 0,
			expression: term(literal(1)),
			label: "Arrival order",
		},
	];
	config.searchInputs = [search];
	config.searchFilters = [
		{
			uuid: testUuid("search-filter-name"),
			target: { kind: "record-name" },
			value: term(input(search.uuid)),
		},
	];
	const source = apply(
		before,
		scaffold.mutations.map((mutation) =>
			mutation.kind === "addModule" &&
			mutation.module.uuid === scaffold.moduleUuid
				? {
						...mutation,
						module: {
							...mutation.module,
							caseListConfig: config,
							caseSearchConfig: {},
						},
					}
				: mutation,
		),
	);
	const units = translationUnitsById(source);
	const localizedSource = apply(
		source,
		[
			[makeTranslationUnitId("detail-tab", tab.uuid, "title"), "Visites"],
			[caseMappingTextUnit(mapping.uuid, row, "mapping"), "Vu"],
			[
				makeTranslationUnitId(
					"column",
					calculation.uuid,
					"calculation-text",
					text,
				),
				"Matin",
			],
			[
				makeTranslationUnitId(
					"case-sort",
					config.calculatedSorts[0].uuid,
					"label",
				),
				"Ordre d'arrivée",
			],
		].map(([unitId, value]): Mutation => {
			const unit = units.get(unitId);
			if (!unit) throw new Error(`Missing source unit ${unitId}`);
			return {
				kind: "setTranslation",
				language: "fra",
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
	);
	const generated = calculatedSortWordingId(
		config.calculatedSorts[0].uuid,
		false,
	);
	const withGenerated = (
		current: BlueprintDoc,
		language: "eng" | "fra",
		value: string,
	) => {
		const unit = translationUnitsById(current).get(generated);
		if (!unit) throw new Error("The order needs a worker wording unit.");
		return apply(current, [
			{
				kind: "setTranslation",
				language,
				unitId: unit.id,
				entry: {
					value,
					sourceFingerprint: unit.sourceFingerprint,
					origin: "human",
					review: "reviewed",
					translatedFrom: "eng",
				},
			},
		]);
	};
	const withWording = withGenerated(
		withGenerated(localizedSource, "eng", "Visit priority"),
		"fra",
		"Priorité de visite",
	);
	const listing = listedFormMenuMutations(withWording, {
		menuUuid: SOURCE,
	});
	if (!listing.ok) throw new Error(listing.message);
	const result = apply(withWording, listing.mutations);
	const id = sharedChildUuid(listing.moduleUuid, scaffold.moduleUuid);
	const child = projectLocalizedModule(result, "fra", id)?.caseListConfig;
	if (!child) throw new Error("The listed child needs its own settings.");
	const [childName, childMapping, childCalculation] = child.columns;
	if (
		childMapping.kind !== "id-mapping" ||
		childCalculation.kind !== "calculated"
	)
		throw new Error("The listed child lost its columns.");
	expect(child.listColumnOrder).toEqual(child.columns.map(({ uuid }) => uuid));
	expect(child.detailTabs?.[0]).toMatchObject({
		title: "Visites",
		startColumnUuid: childName.uuid,
	});
	expect(child.detailTile?.cells).toEqual(
		Object.fromEntries(
			child.columns.map(({ uuid }, i) => [uuid, tileCell(0, i, 4, 1)]),
		),
	);
	expect(childMapping.mapping[0]).toMatchObject({ label: "Vu" });
	const word = childCalculation.texts?.[0];
	if (!word) throw new Error("The listed child's calculation needs its word.");
	expect(
		previewCaseListOrderLocale(result, "patient", "fra").calculationText(
			childCalculation,
			word,
		),
	).toBe("Matin");
	expect(childCalculation.expression).toEqual({
		kind: "case-text",
		textUuid: childCalculation.texts?.[0].uuid,
	});
	const childSort = child.calculatedSorts?.[0];
	if (!childSort) throw new Error("The listed child needs its order.");
	expect(childSort.label).toBe("Ordre d'arrivée");
	const copiedWording = calculatedSortWordingId(childSort.uuid, false);
	expect(workerWording(result, "eng", copiedWording)).toBe("Visit priority");
	expect(workerWording(result, "fra", copiedWording)).toBe(
		"Priorité de visite",
	);
	expect(child.searchFilters?.[0]).toMatchObject({
		value: term(input(child.searchInputs[0].uuid)),
	});
});

it("keeps reviewed wording, stale drafts and active worker fallbacks distinct in a listed child", () => {
	const before = editDoc(twoMenus(), (doc) => {
		doc.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "fra"],
			wireCodes: { eng: "en", fra: "fr" },
			translations: { fra: {} },
		};
	});
	const ordinary = apply(before, [{ kind: "removeModule", uuid: ROUTE }]);
	const scaffold = caseListModuleMutations(ordinary, {
		caseType: "patient",
		name: "Visits today",
		parentModuleUuid: SOURCE,
	});
	const { moduleUuid } = scaffold;
	const source = apply(ordinary, [
		...scaffold.mutations,
		{
			kind: "updateModule",
			uuid: moduleUuid,
			patch: { badge: { kind: "text", text: "Soon" } },
		},
	]);
	const column = source.modules[moduleUuid].caseListConfig?.columns[0];
	if (!column) throw new Error("The child needs a column.");
	const units = translationUnitsById(source);
	const name = units.get(makeTranslationUnitId("module", moduleUuid, "name"));
	const badge = units.get(makeTranslationUnitId("module", moduleUuid, "badge"));
	const header = units.get(
		makeTranslationUnitId("column", column.uuid, "header"),
	);
	if (!name || !badge || !header)
		throw new Error("The child needs its wording units.");
	const french = (value: string, sourceFingerprint: string) => ({
		value,
		sourceFingerprint,
		origin: "human" as const,
		review: "reviewed" as const,
		translatedFrom: "eng",
	});
	const savedName = french("Visites aujourd’hui", name.sourceFingerprint);
	const savedHeader = french("Nom", header.sourceFingerprint);
	const savedBadge = {
		...french("À venir", name.sourceFingerprint),
		review: "needs-review" as const,
		workerFallback: {
			value: "Prochainement",
			sourceFingerprint: badge.sourceFingerprint,
		},
	};
	const titled = apply(source, [
		{
			kind: "setTranslation",
			language: "fra",
			unitId: name.id,
			entry: savedName,
		},
		{
			kind: "setTranslation",
			language: "fra",
			unitId: header.id,
			entry: savedHeader,
		},
		{
			kind: "setTranslation",
			language: "fra",
			unitId: badge.id,
			entry: savedBadge,
			restoreAgainst: {
				sourceFingerprint: badge.sourceFingerprint,
				previous: null,
			},
		},
		{ kind: "renameModule", uuid: moduleUuid, newId: "Upcoming visits" },
	]);
	const listing = listedFormMenuMutations(titled, { menuUuid: SOURCE });
	if (!listing.ok) throw new Error(listing.message);
	const result = apply(titled, listing.mutations);
	const childId = sharedChildUuid(listing.moduleUuid, moduleUuid);
	const childColumn = result.modules[childId].caseListConfig?.columns[0];
	if (!childColumn) throw new Error("The listed child needs a column.");
	const childName = makeTranslationUnitId("module", childId, "name");
	const childBadge = makeTranslationUnitId("module", childId, "badge");
	const childHeader = makeTranslationUnitId(
		"column",
		childColumn.uuid,
		"header",
	);
	const stored = result.localization?.translations.fra;
	expect(stored?.[childName]).toEqual(savedName);
	expect(stored?.[childBadge]).toEqual(savedBadge);
	expect(stored?.[childHeader]).toEqual(savedHeader);
	expect(resolveTranslationUnitValue(result, "fra", childName)).toBe(
		"Upcoming visits",
	);
	expect(resolveTranslationUnitValue(result, "fra", childBadge)).toBe(
		"Prochainement",
	);
	expect(resolveTranslationUnitValue(result, "fra", childHeader)).toBe("Nom");
});

it("requires an explicit decision about active and paused form links before changing the menu that supplies forms", () => {
	const doc = twoMenus();
	const other = caseListModuleMutations(doc, {
		caseType: "patient",
		name: "Other clinic",
	});
	const before = apply(doc, other.mutations);
	expect(
		changeListedMenuSource(before, ROUTE, SOURCE, other.moduleUuid),
	).toMatchObject({
		ok: false,
		message: expect.stringContaining("clinic-visit"),
	});
	const removed = apply(before, [
		{ kind: "removeEntryPoint", entryPointUuid: testUuid("clinic-visit") },
	]);
	const switchSource = changeListedMenuSource(
		removed,
		ROUTE,
		SOURCE,
		other.moduleUuid,
	);
	if (!switchSource.ok) throw new Error(switchSource.message);
	const after = apply(
		removed,
		withListedMenuHierarchy(removed, switchSource.mutations),
	);
	expect(after.modules[ROUTE].formsFromMenu).toEqual({
		menuUuid: other.moduleUuid,
	});
	expect(apply(before, diffDocsToMutations(before, after))).toEqual(after);
	expect(apply(after, diffDocsToMutations(after, before))).toEqual(before);
	expect(
		mutationCommitVerdict(
			after,
			[
				{
					kind: "updateModule",
					uuid: ROUTE,
					patch: {},
					listedForm: {
						sourceUuid: SOURCE,
						formUuid: REGISTER,
						included: false,
					},
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		).ok,
	).toBe(false);
});

it("asks about links on a submenu a source change would remove", () => {
	const before = twoMenus();
	const neighborhood = caseListModuleMutations(before, {
		caseType: "patient",
		name: "Neighborhood",
		parentModuleUuid: SOURCE,
	});
	const outreach = caseListModuleMutations(before, {
		caseType: "patient",
		name: "Outreach",
	});
	const added = apply(
		before,
		withListedMenuHierarchy(before, [
			...neighborhood.mutations,
			...outreach.mutations,
			{ kind: "removeEntryPoint", entryPointUuid: testUuid("clinic-visit") },
		]),
	);
	const child = sharedChildUuid(ROUTE, neighborhood.moduleUuid);
	const url = {
		uuid: testUuid("clinic-neighborhood"),
		id: "clinic-neighborhood",
	};
	const linked = apply(added, [
		{
			kind: "addEntryPoint",
			target: { kind: "module", moduleUuid: child },
			entryPoint: url,
		},
	]);
	expect(
		changeListedMenuSource(linked, ROUTE, SOURCE, outreach.moduleUuid),
	).toMatchObject({
		ok: false,
		message: expect.stringContaining(url.id),
	});
});

it("preserves the route and external link when an HQ edit moves the form and changes that route's source together", () => {
	const initial = twoMenus();
	const other = caseListModuleMutations(initial, {
		caseType: "patient",
		name: "Outreach",
	});
	const before = apply(initial, other.mutations);
	const link = before.modules[ROUTE].formsFromMenu?.entryPoints?.[0];
	if (!link) throw new Error("The original route needs its Visit link.");
	const moved = apply(before, [
		{
			kind: "moveForm",
			uuid: VISIT,
			toModuleUuid: other.moduleUuid,
			after: null,
		},
		{
			kind: "updateModule",
			uuid: ROUTE,
			patch: { formsFromMenu: { menuUuid: other.moduleUuid } },
		},
	]);
	const next = apply(moved, [
		{
			kind: "addEntryPoint",
			target: { kind: "form", moduleUuid: ROUTE, formUuid: VISIT },
			entryPoint: link.entryPoint,
		},
	]);
	expect(apply(before, diffDocsToMutations(before, next))).toEqual(next);
	expect(apply(next, diffDocsToMutations(next, before))).toEqual(before);
});
