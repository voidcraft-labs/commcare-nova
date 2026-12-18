import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	caseListConfig,
	editDoc,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import { updateColumnMutation } from "@/lib/agent/blueprintHelpers";
import {
	ROUTE,
	twoMenus,
} from "@/lib/commcare/__tests__/menuFormRoutesFixture";
import { expandDoc } from "@/lib/commcare/expander";
import { validateHqJson } from "@/lib/commcare/validator/hqJsonOracle";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { takeHistoryStep } from "@/lib/doc/__tests__/takeHistoryStep";
import {
	detailChoiceGuards,
	planDetailTabGroups,
	reorderDetailTabFields,
} from "@/lib/doc/caseDetailTabMutations";
import {
	columnSnapshotBatchMutations,
	columnSnapshotMutations,
} from "@/lib/doc/caseListColumnMutations";
import {
	invertCasePropertyRenameMutation,
	type RenameCasePropertiesMutation,
} from "@/lib/doc/casePropertyRenames";
import {
	caseListOrderChoiceRefusal,
	mutationCommitVerdict,
} from "@/lib/doc/commitVerdicts";
import { withDetailFieldLayout } from "@/lib/doc/detailFieldVisibility";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	addLanguageMutation,
	heldLanguageWireCodes,
} from "@/lib/doc/languageMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	type BlueprintDoc,
	type Mutation,
	mutationSchema,
} from "@/lib/doc/types";
import {
	offeredChoiceRefusal,
	userFacingError,
} from "@/lib/doc/userFacingErrors";
import {
	type CaseType,
	type Column,
	calculatedColumn,
	casePropertyOptionTranslationUnitId,
	columnSort,
	idMappingColumn,
	idMappingEntry,
	intervalColumn,
	linkColumn,
	plainColumn,
	simpleSearchInputDef,
	tileCell,
	translationUnitsById,
} from "@/lib/domain";
import { casePropertyOf } from "@/lib/domain/caseTypes";
import { type DetailTab, detailTabForColumn } from "@/lib/domain/detailTabs";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { eq, literal, prop, term } from "@/lib/domain/expression";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { proseTemplateText, proseText } from "@/lib/domain/prose";
import { isDeeplySettled } from "@/lib/domain/settled";
import { nextColumnDisplay } from "../columnDisplayState";
import {
	type ColumnEditContext,
	canReuseColumnProperty,
	canSeedColumnKind,
	columnCardSchemas,
	resolveColumnProperty,
} from "../columnEditorSchemas";
import {
	caseViewWorkerRecord,
	columnEditorRows,
	columnWithSource,
} from "../columnSources";
import { searchRequestProperties } from "../searchRequestProperties";
import {
	columnPropertyIssue,
	plainColumnDisplay,
	representedColumnProperties,
	seedColumnForProperty,
	seededColumnAddMutation,
	unrepresentedColumnProperties,
} from "../seeds";
import {
	columnsAfterRuleSequence,
	orderChoiceColumn,
	orderChoiceLabel,
	orderChoiceSources,
} from "../sortPriority";
import { planTileLayoutDisable } from "../tile/tileMutationPlan";
import {
	deleteColumnDisabledReason,
	hideColumnControl,
	keepColumnOnList,
	listSearchSwitch,
	planColumnHide,
	removeColumnFromDisplay,
	resultsLinkDisabledReasons,
	showColumnOnDisplay,
} from "../workspaceProjection";
import { admittedWorkspace, commitWorkspace } from "./admittedWorkspace";

const unicode = "aΩprobe";
const native = "site_2-location";
const patient: CaseType = {
	name: "patient",
	properties: [unicode, "first.name", "_probe", native].map((name) => ({
		name,
		label: proseText(name),
	})),
};
const id = testUuid("location");

/** Check the offered rule and expand the same candidate, including refusals. */
function sortedApp(
	{ doc, moduleUuid, config }: ReturnType<typeof admittedWorkspace>,
	column: Column,
	allowed: boolean,
) {
	const rule = {
		...orderChoiceColumn(column, config.tile !== undefined),
		sort: columnSort("asc", 0),
	};
	const refusal = caseListOrderChoiceRefusal(doc, moduleUuid, rule);
	const result = mutationCommitVerdict(
		doc,
		columnSnapshotBatchMutations(
			moduleUuid,
			config,
			columnsAfterRuleSequence(config.columns, [rule]),
		),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(refusal === undefined).toBe(allowed);
	expect(result.ok).toBe(allowed);
	return expandDoc(result.nextDoc);
}

describe("property fields and Default order", () => {
	it("orders by the displayed option on a menu that inherits its case type", () => {
		const column = plainColumn(id, unicode, "District");
		const config = resolveCaseListConfig({
			columns: [column],
			searchInputs: [],
		});
		const doc = editDoc(twoMenus(), (draft) => {
			if (!draft.caseTypes) throw new Error("Missing patient");
			draft.caseTypes[0].properties.push({
				name: unicode,
				label: proseText("District"),
				data_type: "single_select",
				options: [{ value: "north", label: proseText("North") }],
			});
			draft.modules[ROUTE].caseListConfig = config;
		});
		assertAdmittedDoc(doc);
		sortedApp({ doc, moduleUuid: ROUTE, config }, column, true);
	});

	it("offers only native names for raw columns while Search keeps its own choices", () => {
		const context = { caseTypes: [patient], currentCaseType: patient.name };
		const offered = unrepresentedColumnProperties(caseListConfig([]), patient);
		expect(offered.map(({ name }) => name)).toEqual([native]);
		const saved = caseListConfig([
			{ field: unicode, header: "Other" },
			{ field: native, header: "Place" },
		]);
		expect(representedColumnProperties(saved, patient)).toEqual(offered);
		expect([
			...searchRequestProperties([patient], [patient.name]).keys(),
		]).toEqual([unicode, native]);
		const seed = columnCardSchemas.plain.defaultValue(context);
		if (!seed) throw new Error("Missing property column");
		expect(seed.field).toBe(native);
		const app = sortedApp(admittedWorkspace([patient]), seed, true);
		expect(app.modules[0].case_details.short.sort_elements[0].field).toBe(
			native,
		);
		expect(validateHqJson(app)).toEqual([]);
	});

	it("offers Search information only from requested types and keeps the first label", () => {
		const other: CaseType = {
			name: "other",
			properties: [native, "district", "location_id"].map((name) => ({
				name,
				label: proseText(`Other ${name}`),
			})),
		};
		const catalog = [patient, other];
		const only = searchRequestProperties(catalog, [other.name]);
		expect([...only.keys()]).toEqual([native, "district"]);
		const both = searchRequestProperties(catalog, [other.name, patient.name]);
		expect([...both.keys()]).toEqual([unicode, native, "district"]);
		expect(both.get(native)?.label).toEqual(proseText(native));
	});

	it.each([
		["link", "text"],
		["interval", "date"],
	] as const)(
		"offers a visible %s over an expression property",
		(kind, type) => {
			const property = {
				name: unicode,
				label: proseText("Value"),
				data_type: type,
			};
			const record = { name: patient.name, properties: [property] };
			const ctx: ColumnEditContext = {
				caseTypes: [record],
				currentCaseType: record.name,
			};
			expect(canSeedColumnKind(ctx, kind)).toBe(true);
			const seed = columnCardSchemas[kind].defaultValue(ctx);
			if (!seed) throw new Error("Missing expression field");
			expect(seed.field).toBe(unicode);
			expect(columnPropertyIssue(property, seed, ctx)).toBeUndefined();
			expect(canReuseColumnProperty(ctx, seed, property, "plain")).toBe(false);
			expect(canSeedColumnKind({ ...ctx, needsRawField: true }, kind)).toBe(
				false,
			);
			expect(
				canSeedColumnKind({ ...ctx, sort: columnSort("asc", 0) }, kind),
			).toBe(kind === "interval");
			const { doc, moduleUuid, config } = admittedWorkspace([record]);
			const app = expandDoc(
				commitWorkspace(doc, [
					seededColumnAddMutation(moduleUuid, config, "list", seed),
				]),
			);
			expect(app.modules[0].case_details.short.columns[1]).toMatchObject({
				field: expect.stringContaining(unicode),
				useXpathExpression: true,
			});
			expect(validateHqJson(app)).toEqual([]);
		},
	);

	it("limits an expression property to the platforms that can read it", () => {
		const property = { name: "aაprobe", label: proseText("Address") };
		const record = { ...patient, properties: [property] };
		const ctx = { caseTypes: [record], currentCaseType: record.name };
		expect(canSeedColumnKind(ctx, "link")).toBe(false);
		expect(columnPropertyIssue(property, { kind: "link" }, {})).toMatchObject({
			feature: "web-case-property-read",
			platform: "android",
		});
		expect(canSeedColumnKind({ ...ctx, platforms: ["web-apps"] }, "link")).toBe(
			true,
		);
	});

	const area = {
		name: unicode,
		label: proseText("Area"),
		data_type: "single_select" as const,
		options: [{ value: "north", label: proseText("North") }],
	};
	const parent: CaseType = { name: patient.name, properties: [area] };
	const child: CaseType = {
		name: "visit",
		parent_type: parent.name,
		properties: [],
	};
	const linked = plainColumn(id, unicode, "Area", {
		via: [{ identifier: "parent" }],
	});

	it("creates and repeats a label expression property only where no raw field is needed", () => {
		const { doc, moduleUuid, config } = admittedWorkspace([parent]);
		expect(unrepresentedColumnProperties(config, parent)).toEqual([area]);
		expect(
			unrepresentedColumnProperties(config, parent, { needsRawField: true }),
		).toEqual([]);
		const seed = seedColumnForProperty(area, proseTemplateText, {
			visibleInDetail: false,
		});
		const next = commitWorkspace(doc, [
			seededColumnAddMutation(moduleUuid, config, "list", seed),
		]);
		const saved = next.modules[moduleUuid].caseListConfig;
		if (!saved) throw new Error("Missing list");
		expect(representedColumnProperties(saved, parent)).toEqual([area]);
		expect(validateHqJson(expandDoc(next))).toEqual([]);
	});

	it("limits a linked expression property to choice labels without Search", () => {
		expect(columnPropertyIssue(area, linked, {}, linked.via)).toBeUndefined();
		expect(
			columnPropertyIssue(
				area,
				linked,
				{ searchIsEffective: true },
				linked.via,
			),
		).toBe("field");
		expect(
			columnPropertyIssue(
				area,
				{ ...linked, showChoice: "saved-value" },
				{},
				linked.via,
			),
		).toBe("field");
	});

	it("offers the parent-only choice column in Default order", () => {
		expect(orderChoiceSources([linked], child).saved).toEqual([linked]);
	});

	it.each([false, true])(
		"checks competing parent sorts in one pass over the list (occupied %s)",
		(occupied) => {
			const count = 48;
			const fields = Array.from({ length: count }, (_, i) =>
				plainColumn(testUuid(`owner-name-${i}`), "case_name", `Parent ${i}`, {
					via: [{ identifier: "parent" }],
					...(occupied && i === 0 && { sort: columnSort("asc", 4) }),
				}),
			);
			const { doc, moduleUuid, config } = admittedWorkspace(
				[child, parent],
				resolveCaseListConfig({ columns: fields, searchInputs: [] }),
			);
			const sorted = config.columns.filter((column) => column.sort);
			const { saved } = orderChoiceSources(
				config.columns.filter((column) => !column.sort),
				child,
				sorted,
			);
			expect(saved).toHaveLength(count - Number(occupied));
			// Count reads of the actual list independently of the work on a
			// choice's own field. Checking an alias must not walk every sibling.
			let reads = 0;
			const measured = editDoc(doc, (draft) => {
				const list = draft.modules[moduleUuid].caseListConfig;
				if (!list) throw new Error("Missing list");
				list.columns = new Proxy([...config.columns], {
					get(target, key, receiver) {
						if (typeof key === "string" && /^\d+$/.test(key)) reads++;
						return Reflect.get(target, key, receiver);
					},
				});
			});
			reads = 0;
			const reasons = saved.map((column) =>
				caseListOrderChoiceRefusal(measured, moduleUuid, {
					...column,
					sort: columnSort("asc", sorted.length),
				}),
			);
			expect(reads).toBeGreaterThan(0);
			expect(reads).toBeLessThan(20 * count);
			for (const reason of reasons) {
				if (occupied) expect(reason).toContain("Parent 0");
				else expect(reason).toBeUndefined();
			}
			const changed = columnsAfterRuleSequence(config.columns, [
				...sorted,
				saved[saved.length - 1],
			]);
			const verdict = mutationCommitVerdict(
				doc,
				columnSnapshotBatchMutations(moduleUuid, config, changed),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok).toBe(!occupied);
			if (!verdict.ok)
				expect(reasons.at(-1)).toBe(offeredChoiceRefusal(verdict.findings));
		},
	);

	it("compares an offered field with the first Results field, even in another stored order", () => {
		const raw = plainColumn(id, native, "Site code");
		const mapped = idMappingColumn(
			testUuid("mapped-site"),
			native,
			"Site name",
			[idMappingEntry("north", "North")],
		);
		const { doc, moduleUuid, config } = admittedWorkspace(
			[patient],
			resolveCaseListConfig({
				columns: [raw, mapped],
				listColumnOrder: [mapped.uuid, raw.uuid],
				searchInputs: [],
			}),
		);
		const reason = caseListOrderChoiceRefusal(doc, moduleUuid, {
			...raw,
			sort: columnSort("asc", 0),
		});
		const verdict = mutationCommitVerdict(
			doc,
			columnSnapshotBatchMutations(
				moduleUuid,
				config,
				columnsAfterRuleSequence(config.columns, [raw]),
			),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (verdict.ok) throw new Error("A raw order landed on the mapping");
		expect(reason).toContain("Site name");
		expect(reason).toBe(offeredChoiceRefusal(verdict.findings));
	});

	it.each([false, true])(
		"allows separate positions for one expression only in a named tile (named %s)",
		(named) => {
			const expression = term(prop(patient.name, native));
			const first = calculatedColumn(id, "First site", expression, {
				sort: columnSort("asc", 4),
			});
			const second = calculatedColumn(
				testUuid("second-site"),
				"Second site",
				expression,
			);
			const calculation = testUuid("by-name");
			const slots = {
				topLeftImage: testUuid("image-a"),
				topLeftText: first.uuid,
				topRightImage: testUuid("image-b"),
				topRightText: second.uuid,
				middleLeftImage: testUuid("image-c"),
				middleLeftText: testUuid("text-c"),
				middleRightImage: testUuid("image-d"),
				middleRightText: testUuid("text-d"),
				bottomLeftImage: testUuid("image-e"),
				bottomLeftText: testUuid("text-e"),
			};
			const columns: Column[] = [first, second];
			if (named)
				for (const uuid of Object.values(slots))
					if (uuid !== first.uuid && uuid !== second.uuid)
						columns.push(plainColumn(uuid, "case_name", "Name"));
			const { doc, moduleUuid, config } = admittedWorkspace(
				[patient],
				resolveCaseListConfig({
					columns,
					searchInputs: [],
					calculatedSorts: [
						{
							uuid: calculation,
							expression: term(prop(patient.name, "case_name")),
							direction: "asc",
							priority: 0,
						},
					],
					...(named && {
						tile: { namedSlots: slots },
						savedNamedTileSortRows: [first.uuid, calculation, first.uuid],
					}),
				}),
			);
			const reason = caseListOrderChoiceRefusal(doc, moduleUuid, {
				...second,
				sort: columnSort("asc", 2),
			});
			const next = columnsAfterRuleSequence(
				config.columns,
				[first, second],
				new Map([
					[first.uuid, 1],
					[second.uuid, 2],
				]),
			);
			const verdict = mutationCommitVerdict(
				doc,
				columnSnapshotBatchMutations(moduleUuid, config, next),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok).toBe(named);
			expect(reason).toBe(
				verdict.ok ? undefined : offeredChoiceRefusal(verdict.findings),
			);
		},
	);

	it("lets blank worker headers share one property index without freezing the editor's data", () => {
		const properties = Array.from({ length: 64 }, (_, n) => ({
			uuid: testUuid(`worker-${n}`),
			slug: `area_${n}`,
			label: `Area ${n}`,
		}));
		const record = caseViewWorkerRecord(properties);
		// The name index is kept across calls only on a settled catalog.
		expect(isDeeplySettled(record.properties)).toBe(true);
		for (const property of properties) {
			expect(casePropertyOf(record, property.slug)?.label).toEqual(
				proseText(property.label),
			);
			expect(Object.isFrozen(property)).toBe(false);
		}
	});

	it("names the source of identically labelled order choices", () => {
		const names = [
			plainColumn(id, "case_name", ""),
			plainColumn(testUuid("parent-name"), "case_name", "", {
				via: [{ identifier: "parent" }],
			}),
			plainColumn(testUuid("worker-name"), "case_name", "", {
				readFrom: "worker-record",
			}),
		];
		expect(
			names.map((column) => orderChoiceLabel(column, "Case name")),
		).toEqual([
			"Case name",
			"Case name (parent case)",
			"Case name (worker’s record)",
		]);
	});

	it("keeps the case, parent and worker choices separate when they share a name", () => {
		const local = plainColumn(id, native, "This site");
		const parentSite = plainColumn(
			testUuid("parent-site"),
			native,
			"Parent site",
			{
				via: [{ identifier: "parent" }],
			},
		);
		const workerSite = plainColumn(
			testUuid("worker-site"),
			native,
			"Worker site",
			{
				readFrom: "worker-record",
			},
		);
		const all = orderChoiceSources([parentSite, workerSite, local], patient);
		expect(all.byProperty.get(native)).toBe(local);
		expect(all.saved).toEqual([parentSite, workerSite]);
		const sorted = orderChoiceSources([local], patient, [
			parentSite,
			workerSite,
		]);
		expect(sorted.properties.map((property) => property.name)).toContain(
			native,
		);
		const localFirst = orderChoiceSources([parentSite, workerSite], patient, [
			local,
		]);
		expect(
			localFirst.properties.map((property) => property.name),
		).not.toContain(native);
		expect(localFirst.saved).toEqual([parentSite, workerSite]);
	});

	it("sorts linked labels when only the parent holds the choice property", () => {
		const workspace = admittedWorkspace(
			[child, parent],
			resolveCaseListConfig({ columns: [linked], searchInputs: [] }),
		);
		const app = sortedApp(workspace, linked, true);
		const short = app.modules[0].case_details.short;
		expect(short.columns[0]).toMatchObject({
			format: "translatable-enum",
			useXpathExpression: true,
		});
		expect(short.sort_elements[0].field).toBe("_cc_calculated_0");
		expect(validateHqJson(app)).toEqual([]);
	});

	it("can hide property displays and stop List search in one reversible change", () => {
		const name = plainColumn(testUuid("name"), "case_name", "Name");
		for (const [record, column] of [
			[
				patient,
				linkColumn(id, unicode, "Site", "Open", { visibleInDetail: false }),
			],
			[patient, intervalColumn(id, unicode, "Age", 7, "days", "always", "")],
			[parent, plainColumn(id, unicode, "Area")],
		] as const) {
			const { doc, moduleUuid, config } = admittedWorkspace(
				[record],
				resolveCaseListConfig({ columns: [name, column], searchInputs: [] }),
			);
			const hidden = removeColumnFromDisplay(config.columns, id, "list")[1];
			expect(hidden.notOnList).toBe(true);
			expect(hideColumnControl(column, "list").description).toContain(
				"List search",
			);
			const change = columnSnapshotMutations(moduleUuid, column, hidden);
			expect(change).toMatchObject([
				{
					visibilityPatch: { surface: "list", visible: false, notOnList: true },
				},
			]);
			const next = commitWorkspace(doc, change);
			const app = expandDoc(next);
			expect(app.modules[0].case_details.short.columns).toHaveLength(1);
			expect(validateHqJson(app)).toEqual([]);
			expect(listSearchSwitch(hidden, false)).toMatchObject({
				checked: false,
				disabledReason: expect.stringContaining("Results"),
			});
			expect(keepColumnOnList([hidden], id)).toEqual([hidden]);
			const [shown] = showColumnOnDisplay([hidden], id, "list");
			const restored = commitWorkspace(
				next,
				columnSnapshotMutations(moduleUuid, hidden, shown),
			);
			expect(restored.modules[moduleUuid].caseListConfig?.columns).toEqual(
				config.columns,
			);
		}
	});

	it.each([
		{ owner: "linked case", types: [child, parent], field: linked },
		{
			owner: "selected case",
			types: [patient],
			field: linkColumn(id, unicode, "Site", "Open"),
		},
	])(
		"tracks a hidden property through a rename and reveal on the $owner",
		({ types, field }) => {
			const name = plainColumn(testUuid("name"), "case_name", "Name");
			const display = {
				...field,
				visibleInDetail: false,
			};
			const { doc, moduleUuid, config } = admittedWorkspace(
				types,
				resolveCaseListConfig({ columns: [name, display], searchInputs: [] }),
			);
			const hidden = removeColumnFromDisplay(config.columns, id, "list")[1];
			const next = commitWorkspace(
				doc,
				columnSnapshotMutations(moduleUuid, display, hidden),
			);
			expect(
				expandDoc(next).modules[0].case_details.short.columns,
			).toHaveLength(1);
			const renamed = commitWorkspace(next, [
				{
					kind: "renameCaseProperties",
					referenceScope: "all",
					renames: [{ caseType: parent.name, from: unicode, to: "new_area" }],
				},
			]);
			const stored = renamed.modules[moduleUuid].caseListConfig?.columns[1];
			if (!stored) throw new Error("Missing hidden column");
			expect(stored).toEqual({ ...hidden, field: "new_area" });
			const [shown] = showColumnOnDisplay([stored], id, "list");
			const restored = commitWorkspace(
				renamed,
				columnSnapshotMutations(moduleUuid, stored, shown),
			);
			const app = expandDoc(restored);
			expect(app.modules[0].case_details.short.columns[1].field).toContain(
				"new_area",
			);
			expect(validateHqJson(app)).toEqual([]);
		},
	);

	const summaryName = plainColumn(testUuid("name"), "case_name", "Name");
	const detailsOnly = { visibleInList: false, notOnList: true } as const;
	const visitName = plainColumn(
		testUuid("visit-name"),
		"case_name",
		"Visit",
		detailsOnly,
	);
	const summary: DetailTab = {
		uuid: testUuid("summary"),
		title: "Summary",
		startColumnUuid: summaryName.uuid,
	};
	function visits(first: Column, caseType = child.name): DetailTab {
		return {
			uuid: testUuid("visits"),
			title: "Visits",
			startColumnUuid: first.uuid,
			rowSource: {
				kind: "records",
				rows: {
					kind: "cases",
					source: "casedb",
					where: [
						eq({ kind: "case-row-type" }, { kind: "case-type", caseType }),
					],
				},
			},
		};
	}
	// Both parents have the same property. Looking it up on the wrong one
	// would pass ordinary validation but break a later rename.
	const household = { ...parent, name: "household" };
	const records = [
		{ ...parent, parent_type: household.name },
		child,
		household,
	];
	// A shared field can keep showing the household's label in Results
	// while its saved Details position must still read the patient's label.
	const option = (label: string) => ({
		...area,
		name: "area",
		options: [{ value: "north", label: proseText(label) }],
	});
	function translatedDetails(doc: BlueprintDoc, owner: string, field: string) {
		const base = casePropertyOptionTranslationUnitId(owner, field, "north");
		const wording = generatedWordingId(id, "caseDetails", base);
		const labels = [
			[base, proseText("Clínica norte")],
			[wording, "Consulta del norte"],
		] as const;
		const units = translationUnitsById(doc);
		return commitWorkspace(doc, [
			addLanguageMutation(heldLanguageWireCodes(doc), { language: "spa" }),
			...labels.map(([unitId, value]): Mutation => {
				const unit = units.get(unitId);
				if (!unit) throw new Error("Missing Details choice label");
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
	const directChoice = {
		screen: "direct choice",
		display: plainColumn(id, "area", "Area"),
		caseTypes: [
			{ ...parent, properties: [option("North district")] },
			{ ...child, properties: [option("North clinic")] },
		],
	};
	const sharedLink = {
		screen: "shared with Results",
		display: plainColumn(id, "area", "Area", { via: linked.via }),
		caseTypes: [
			{ ...records[0], properties: [option("North clinic")] },
			child,
			{ ...household, properties: [option("North district")] },
		],
	};
	const tabbedLinks = [
		{
			screen: "Details only",
			display: { ...linked, ...detailsOnly },
			caseTypes: records,
		},
		sharedLink,
		directChoice,
	];

	it("keeps the saved codes used on Visits without borrowing that display for a worker field", () => {
		const display = {
			...directChoice.display,
			showChoice: "saved-value" as const,
		};
		const language = { name: "language", label: proseText("Language") };
		const types = directChoice.caseTypes.map((type) => ({
			...type,
			properties: [
				...type.properties,
				type.name === child.name
					? {
							...language,
							data_type: "multi_select" as const,
							options: [{ value: "eng", label: proseText("English") }],
						}
					: { ...language, data_type: "text" as const },
			],
		}));
		const { doc, moduleUuid } = admittedWorkspace(
			types,
			resolveCaseListConfig({
				columns: [summaryName, visitName, display],
				searchInputs: [],
				detailTabs: [summary, visits(visitName)],
			}),
		);
		const caseTypes = [...types, caseViewWorkerRecord([])];
		const ctx = {
			caseTypes,
			...columnEditorRows(
				doc,
				moduleUuid,
				parent.name,
				"list",
				display,
				caseTypes,
			),
		};
		for (const readFrom of [undefined, "worker-record"] as const) {
			const property = resolveColumnProperty(
				ctx,
				language.name,
				undefined,
				readFrom,
			);
			if (!property) throw new Error("Missing language field");
			const proposed = columnWithSource(
				plainColumnDisplay(display, property, ctx, undefined, readFrom),
				undefined,
				language.name,
				readFrom,
			);
			expect(
				columnPropertyIssue(property, proposed, ctx, undefined, readFrom),
			).toBeUndefined();
			const saved = commitWorkspace(
				doc,
				columnSnapshotMutations(moduleUuid, display, proposed),
			);
			const column = saved.modules[moduleUuid].caseListConfig?.columns[2];
			expect(column).toMatchObject({ field: language.name });
			if (readFrom) {
				expect(column).toHaveProperty("readFrom", readFrom);
				expect(column).not.toHaveProperty("showChoice");
			} else expect(column).toHaveProperty("showChoice", "saved-value");
		}
	});

	it.each([directChoice, sharedLink])(
		"keeps local wording and checks a property change on both screens ($screen)",
		({ caseTypes: original, display }) => {
			const detailType = display.via ? parent.name : child.name;
			const only = { name: "visit_code", label: proseText("Visit code") };
			const common = { name: "code", label: proseText("Code") };
			const caseTypes = original.map((type) => ({
				...type,
				properties: [
					...type.properties,
					common,
					...(type.name === detailType
						? [only, area]
						: [{ name: unicode, label: proseText("Saved value") }]),
				],
			}));
			const { doc, moduleUuid } = admittedWorkspace(
				caseTypes,
				resolveCaseListConfig({
					columns: [summaryName, visitName, display],
					searchInputs: [],
					detailTabs: [summary, visits(visitName)],
				}),
			);
			for (const surface of ["detail", "list"] as const) {
				const ctx = {
					caseTypes,
					...columnEditorRows(
						doc,
						moduleUuid,
						parent.name,
						surface,
						display,
						caseTypes,
					),
				};
				expect(resolveColumnProperty(ctx, display.field, display.via)).toEqual(
					option(surface === "detail" ? "North clinic" : "North district"),
				);
				for (const name of [only.name, unicode, common.name]) {
					const property = resolveColumnProperty(ctx, name, display.via);
					if (!property) {
						expect([surface, name]).toEqual(["list", only.name]);
						continue;
					}
					const issue = columnPropertyIssue(
						property,
						display,
						ctx,
						display.via,
					);
					const verdict = mutationCommitVerdict(
						doc,
						columnSnapshotMutations(moduleUuid, display, {
							...display,
							field: name,
						}),
						LOOKUP_CONTEXT_UNAVAILABLE,
					);
					expect(verdict.ok).toBe(name === common.name);
					expect(issue === undefined).toBe(verdict.ok);
				}
			}
		},
	);

	it.each([
		["open", false],
		["different types", false],
		["missing property", false],
		["common date", true],
		["one untyped owner", true],
	] as const)(
		"checks a linked date against the other screen's destinations (%s)",
		(scope, allowed) => {
			const opened = {
				name: "date_opened",
				label: proseText("Date opened"),
				data_type: "datetime" as const,
			};
			const next = {
				name: "next_visit",
				label: proseText("Next visit"),
				data_type: "date" as const,
			};
			const seed = seedColumnForProperty(opened, proseTemplateText);
			if (seed.kind !== "date") throw new Error("Missing date display");
			const display = { ...seed, uuid: id, via: linked.via };
			// Visits reach a Patient on Details. Results start at that Patient
			// and follow a separate parent link with the same name.
			const patient: CaseType = { name: parent.name, properties: [next] };
			const caseTypes: CaseType[] = [patient, child];
			if (scope === "one untyped owner") {
				patient.parent_type = household.name;
				caseTypes.push({
					name: household.name,
					properties: [{ name: next.name, label: next.label }],
				});
			} else if (scope !== "open") {
				patient.relations = ["clinic", household.name].map((targetType) => ({
					identifier: "parent",
					targetType,
				}));
				caseTypes.push(
					{ name: "clinic", properties: [next] },
					{
						name: household.name,
						properties:
							scope === "missing property"
								? []
								: [
										{
											...next,
											data_type: scope === "common date" ? "date" : "datetime",
										},
									],
					},
				);
			}
			const { doc, moduleUuid } = admittedWorkspace(
				caseTypes,
				resolveCaseListConfig({
					columns: [summaryName, visitName, display],
					searchInputs: [],
					detailTabs: [summary, visits(visitName)],
				}),
			);
			const catalog = caseTypes.map((type) => ({
				...type,
				properties: [...type.properties, opened],
			}));
			const ctx = {
				caseTypes: catalog,
				...columnEditorRows(
					doc,
					moduleUuid,
					patient.name,
					"detail",
					display,
					catalog,
				),
			};
			const property = resolveColumnProperty(ctx, next.name, display.via);
			if (!property) throw new Error("Missing patient property");
			const verdict = mutationCommitVerdict(
				doc,
				columnSnapshotMutations(moduleUuid, display, {
					...display,
					field: next.name,
				}),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok).toBe(allowed);
			if (!verdict.ok)
				expect(verdict.findings.map((f) => f.code)).toContain(
					"CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH",
				);
			expect(columnPropertyIssue(property, display, ctx, display.via)).toBe(
				allowed ? undefined : "other-row",
			);
			// All destinations, including an open one, have the standard date.
			expect(
				columnPropertyIssue(opened, display, ctx, display.via),
			).toBeUndefined();
		},
	);

	it.each([directChoice, sharedLink])(
		"renames visible and dormant choice owners together and restores both on Undo ($screen)",
		({ caseTypes, display }) => {
			const { doc, moduleUuid, config } = admittedWorkspace(
				caseTypes,
				resolveCaseListConfig({
					columns: [summaryName, visitName, display],
					searchInputs: [],
					detailTabs: [summary, visits(visitName)],
				}),
			);
			const [details, results] = display.via
				? [parent.name, household.name]
				: [child.name, parent.name];
			const translated = translatedDetails(doc, details, display.field);
			const plan = planColumnHide(
				moduleUuid,
				config,
				display,
				"detail",
				detailChoiceGuards(translated, moduleUuid),
			);
			const hidden = commitWorkspace(
				translated,
				withDetailFieldLayout(moduleUuid, config, plan.mutations),
			);
			const wording = (field: string) =>
				generatedWordingId(
					id,
					"caseDetails",
					casePropertyOptionTranslationUnitId(details, field, "north"),
				);
			const prior = wording(display.field);
			expect(translationUnitsById(hidden).get(prior)?.generated?.dormant).toBe(
				true,
			);
			const command: RenameCasePropertiesMutation = {
				kind: "renameCaseProperties",
				referenceScope: "all",
				renames: [details, results].map((caseType) => ({
					caseType,
					from: display.field,
					to: "district",
				})),
			};
			for (const rename of command.renames) {
				const result = mutationCommitVerdict(
					hidden,
					[{ ...command, renames: [rename] }],
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				expect(result.ok ? [] : result.findings).toContainEqual(
					expect.objectContaining({
						code: "MUTATION_CASE_PROPERTY_RENAME_INVALID",
					}),
				);
				expect(result.nextDoc).toBe(hidden);
			}
			const renamed = commitWorkspace(hidden, [command]);
			const next = wording("district");
			const labels = renamed.localization?.translations.spa;
			expect(labels?.[prior]).toBeUndefined();
			expect(labels?.[next]?.value).toBe("Consulta del norte");
			expect(translationUnitsById(renamed).get(next)?.generated?.dormant).toBe(
				true,
			);
			const inverse = invertCasePropertyRenameMutation(
				command,
				hidden,
				renamed,
			);
			expect(toPersistableDoc(commitWorkspace(renamed, [inverse]))).toEqual(
				toPersistableDoc(hidden),
			);
		},
	);

	it("protects a hidden direct choice when creating the first Details tabs", () => {
		const { display, caseTypes } = directChoice;
		const { doc, moduleUuid, config } = admittedWorkspace(
			caseTypes,
			resolveCaseListConfig({
				columns: [summaryName, visitName, display],
				searchInputs: [],
			}),
		);
		const translated = translatedDetails(doc, parent.name, display.field);
		const labels = translated.localization?.translations.spa;
		const hide = planColumnHide(moduleUuid, config, display, "detail");
		const hidden = commitWorkspace(
			translated,
			withDetailFieldLayout(moduleUuid, config, hide.mutations),
		);
		const saved = hidden.modules[moduleUuid].caseListConfig;
		if (!saved) throw new Error("Missing Details");
		expect(saved.detailTabs).toBeUndefined();
		expect(hidden.localization?.translations.spa).toEqual(labels);

		const recordsTab = { ...visits(visitName), fields: [visitName.uuid] };
		const unsafe = planDetailTabGroups(moduleUuid, saved, [
			{ ...summary, fields: [summaryName.uuid] },
			recordsTab,
		]);
		if ("error" in unsafe) throw new Error(unsafe.error);
		const result = mutationCommitVerdict(
			hidden,
			unsafe.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (result.ok) throw new Error("The first tabs changed Area's owner");
		expect(result.findings[0].code).toBe("CASE_DETAIL_TAB_MOVE_NEEDS_GROUP");
		expect(userFacingError(result.findings[0])).toMatch(
			/Area.*add it back in Details/,
		);
		expect(result.nextDoc).toBe(hidden);

		// Once shown, Area can be placed in Summary explicitly.
		const [shown] = showColumnOnDisplay([saved.columns[2]], id, "detail");
		const restored = commitWorkspace(
			hidden,
			columnSnapshotMutations(moduleUuid, saved.columns[2], shown),
		);
		const visible = restored.modules[moduleUuid].caseListConfig;
		if (!visible) throw new Error("Missing Details");
		const safe = planDetailTabGroups(moduleUuid, visible, [
			{ ...summary, fields: [summaryName.uuid, id] },
			recordsTab,
		]);
		if ("error" in safe) throw new Error(safe.error);
		const grouped = commitWorkspace(restored, safe.mutations);
		expect(grouped.localization?.translations.spa).toEqual(labels);
		expect(
			detailTabForColumn(grouped.modules[moduleUuid].caseListConfig, id)?.uuid,
		).toBe(summary.uuid);
		expect(validateHqJson(expandDoc(grouped))).toEqual([]);
	});

	it("keeps a hidden walk from Results on the selected case across a rename and reveal", () => {
		const display = { ...linked, visibleInDetail: false };
		const { doc, moduleUuid, config } = admittedWorkspace(
			records,
			resolveCaseListConfig({
				columns: [summaryName, visitName, display],
				searchInputs: [],
				detailTabs: [summary, visits(visitName)],
			}),
		);
		const unsafe = removeColumnFromDisplay(config.columns, id, "list")[2];
		const result = mutationCommitVerdict(
			doc,
			columnSnapshotMutations(moduleUuid, display, unsafe),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(result.ok ? [] : result.findings).toContainEqual(
			expect.objectContaining({ code: "CASE_DETAIL_TAB_MOVE_NEEDS_GROUP" }),
		);
		const plan = planColumnHide(moduleUuid, config, display, "list");
		expect(plan.description).toContain("List search");
		expect(plan.description).toContain("Summary");
		const next = commitWorkspace(
			doc,
			withDetailFieldLayout(moduleUuid, config, plan.mutations),
		);
		const saved = next.modules[moduleUuid].caseListConfig;
		if (!saved) throw new Error("Missing Details");
		expect(saved.listColumnOrder).toEqual(config.listColumnOrder);
		expect(saved.detailColumnOrder).toEqual([
			summaryName.uuid,
			id,
			visitName.uuid,
		]);
		const renamed = commitWorkspace(next, [
			{
				kind: "renameCaseProperties",
				referenceScope: "all",
				renames: [{ caseType: household.name, from: unicode, to: "new_area" }],
			},
		]);
		const stored = renamed.modules[moduleUuid].caseListConfig?.columns.find(
			(column) => column.uuid === id,
		);
		if (!stored) throw new Error("Missing hidden column");
		expect(stored).toEqual({ ...unsafe, field: "new_area" });
		const [shown] = showColumnOnDisplay([stored], id, "list");
		const restored = commitWorkspace(
			renamed,
			columnSnapshotMutations(moduleUuid, stored, shown),
		);
		const app = expandDoc(restored);
		expect(app.modules[0].case_details.short.columns[1].field).toContain(
			"new_area",
		);
		expect(validateHqJson(app)).toEqual([]);
		const [details] = showColumnOnDisplay([unsafe], id, "detail");
		const added = commitWorkspace(
			next,
			withDetailFieldLayout(
				moduleUuid,
				saved,
				columnSnapshotMutations(moduleUuid, unsafe, details),
			),
		);
		expect(
			detailTabForColumn(added.modules[moduleUuid].caseListConfig, id)?.uuid,
		).toBe(summary.uuid);
	});

	it("explains how to keep a hidden walk from Results when every tab lists other records", () => {
		const display = { ...linked, visibleInDetail: false };
		const { config, moduleUuid } = admittedWorkspace(
			records,
			resolveCaseListConfig({
				columns: [
					{ ...summaryName, visibleInDetail: false },
					visitName,
					display,
				],
				searchInputs: [],
				detailTabs: [visits(visitName)],
			}),
		);
		const plan = planColumnHide(moduleUuid, config, display, "list");
		expect(plan.mutations).toEqual([]);
		expect(plan.disabledReason).toContain("add a tab for the selected case");
	});

	it.each(tabbedLinks)(
		"protects a hidden walk when the first or only linked field would leave its records tab ($screen)",
		({ display, caseTypes }) => {
			for (const rest of [[visitName], []]) {
				const { doc, moduleUuid, config } = admittedWorkspace(
					caseTypes,
					resolveCaseListConfig({
						columns: [summaryName, display, ...rest],
						searchInputs: [],
						detailTabs: [summary, visits(display)],
					}),
				);
				const current = display.via
					? doc
					: translatedDetails(doc, child.name, display.field);
				const hidden = removeColumnFromDisplay(config.columns, id, "detail")[1];
				const result = mutationCommitVerdict(
					current,
					withDetailFieldLayout(
						moduleUuid,
						config,
						columnSnapshotMutations(moduleUuid, display, hidden),
					),
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				const plan = planColumnHide(
					moduleUuid,
					config,
					display,
					"detail",
					detailChoiceGuards(current, moduleUuid),
				);
				if (!display.via && rest.length && !display.notOnList) {
					if (!result.ok) throw new Error(JSON.stringify(result.findings));
					expect(plan.hidden).toEqual(hidden);
					expect(result.nextDoc.localization).toEqual(current.localization);
					const saved = result.nextDoc;
					const shown = commitWorkspace(
						saved,
						withDetailFieldLayout(
							moduleUuid,
							saved.modules[moduleUuid].caseListConfig,
							columnSnapshotMutations(moduleUuid, hidden, display),
							detailChoiceGuards(saved, moduleUuid),
						),
					);
					expect(shown.modules[moduleUuid].caseListConfig).toEqual(config);
					expect(shown.localization).toEqual(current.localization);
					continue;
				}
				expect(result.ok ? [] : result.findings).toContainEqual(
					expect.objectContaining({ code: "CASE_DETAIL_TAB_MOVE_NEEDS_GROUP" }),
				);
				expect(result.nextDoc).toBe(current);
				expect(plan.mutations).toEqual([]);
				expect(plan.disabledReason).toContain("Visits");
				expect(plan.disabledReason).toContain("another field above");
				if (!rest.length) continue;

				// Follow the inspector's suggestion. The next hide and reveal
				// should keep both the visit and the patient labels untouched.
				const order = reorderDetailTabFields(moduleUuid, config, [
					summaryName.uuid,
					visitName.uuid,
					id,
				]);
				if ("error" in order) throw new Error(order.error);
				const reordered = commitWorkspace(current, order.mutations);
				const list = reordered.modules[moduleUuid].caseListConfig;
				if (!list) throw new Error("Missing Visits");
				const safe = planColumnHide(
					moduleUuid,
					list,
					display,
					"detail",
					detailChoiceGuards(reordered, moduleUuid),
				);
				expect(safe.hidden).toEqual(hidden);
				const saved = commitWorkspace(
					reordered,
					withDetailFieldLayout(moduleUuid, list, safe.mutations),
				);
				expect(saved.localization).toEqual(current.localization);
				const shown = commitWorkspace(
					saved,
					withDetailFieldLayout(
						moduleUuid,
						saved.modules[moduleUuid].caseListConfig,
						columnSnapshotMutations(moduleUuid, hidden, display),
						detailChoiceGuards(saved, moduleUuid),
					),
				);
				expect(shown.modules[moduleUuid].caseListConfig).toEqual(list);
				expect(shown.localization).toEqual(current.localization);
			}
		},
	);

	it.each([
		[false, false],
		[false, true],
		[true, false],
		[true, true],
	])(
		"checks a visible Visit field from Results before offering a tile sort (household site %s, removed %s)",
		(hasSite, removed) => {
			const site = { name: "site", label: proseText("Site") };
			const types = records.map((type) => ({
				...type,
				properties: type.name === household.name && !hasSite ? [] : [site],
			}));
			const fromParent = plainColumn(
				testUuid("visit-parent-site"),
				"site",
				"Patient site",
				{
					...(removed ? detailsOnly : { visibleInList: false }),
					via: [{ identifier: "parent" }],
				},
			);
			const workspace = admittedWorkspace(
				types,
				resolveCaseListConfig({
					columns: [
						plainColumn(id, "site", "Site", { tile: tileCell(0, 0, 12, 1) }),
						visitName,
						fromParent,
					],
					searchInputs: [],
					tile: {},
					detailTabs: [{ ...summary, startColumnUuid: id }, visits(visitName)],
				}),
			);
			sortedApp(workspace, fromParent, hasSite);
		},
	);

	it("recognizes a former first Visit field by its saved label during validation, rename and reveal", () => {
		const display = plainColumn(id, "area", "Area", detailsOnly);
		const { doc, moduleUuid } = admittedWorkspace(
			[{ ...parent, properties: [] }, directChoice.caseTypes[1]],
			resolveCaseListConfig({
				columns: [summaryName, display, visitName],
				searchInputs: [],
				detailTabs: [summary, visits(display)],
			}),
		);
		const translated = translatedDetails(doc, child.name, display.field);
		// Earlier documents kept the hidden column just before the new
		// first field on Visits, even with no matching Patient property.
		const restored = editDoc(translated, (draft) => {
			const list = draft.modules[moduleUuid].caseListConfig;
			if (!list?.detailTabs) throw new Error("Missing Visits");
			list.columns[1].visibleInDetail = false;
			list.detailTabs[1].startColumnUuid = visitName.uuid;
		});
		const choices = detailChoiceGuards(restored, moduleUuid);
		expect(choices.get(id)).toBe("former");
		assertAdmittedDoc(restored);
		const renamed = commitWorkspace(restored, [
			{
				kind: "renameCaseProperties",
				referenceScope: "all",
				renames: [{ caseType: child.name, from: "area", to: "visit_area" }],
			},
		]);
		const config = renamed.modules[moduleUuid].caseListConfig;
		if (!config) throw new Error("Missing Visits");
		const guards = detailChoiceGuards(renamed, moduleUuid);
		expect(resultsLinkDisabledReasons(config, guards).get(id)).toContain(
			"Visits",
		);
		const hidden = config.columns[1];
		const [shown] = showColumnOnDisplay([hidden], id, "detail");
		const next = commitWorkspace(
			renamed,
			withDetailFieldLayout(
				moduleUuid,
				config,
				columnSnapshotMutations(moduleUuid, hidden, shown),
				guards,
			),
		);
		const list = next.modules[moduleUuid].caseListConfig;
		expect(detailTabForColumn(list, id)?.title).toBe("Visits");
		expect(list?.columns[1]).toMatchObject({ field: "visit_area" });
		expect(next.localization).toEqual(renamed.localization);
		const undo = commitWorkspace(next, diffDocsToMutations(next, renamed));
		expect(toPersistableDoc(undo)).toEqual(toPersistableDoc(renamed));
		const redo = commitWorkspace(undo, diffDocsToMutations(undo, next));
		expect(toPersistableDoc(redo)).toEqual(toPersistableDoc(next));
	});

	function visitTileField(
		screen: "Details" | "Results" | "Default order" = "Details",
		parentHasSite = true,
	) {
		const site = { name: "site", label: proseText("Site") };
		const field = plainColumn(
			id,
			"site",
			"Visit site",
			screen === "Results"
				? { visibleInDetail: false, tile: tileCell(0, 1, 12, 1) }
				: {
						visibleInList: false,
						...(screen === "Default order" && {
							visibleInDetail: false,
							sort: columnSort("asc", 0),
						}),
					},
		);
		const { doc, moduleUuid, config } = admittedWorkspace(
			[
				{ ...parent, properties: parentHasSite ? [site] : [] },
				{ ...child, properties: [site, { ...site, name: "home_site" }] },
			],
			resolveCaseListConfig({
				columns: [
					{ ...summaryName, tile: tileCell(0, 0, 12, 1) },
					visitName,
					field,
				],
				tile: {},
				searchInputs: [],
				detailTabs: [summary, visits(visitName)],
			}),
		);
		return { doc, moduleUuid, config, field };
	}

	it.each([false, true])(
		"returns a hidden tile field to Rows only if the patient supplies it (%s)",
		(hasSite) => {
			const { doc, moduleUuid, config } = visitTileField("Details", hasSite);
			const plan = planTileLayoutDisable({
				moduleUuid,
				config,
				results: {
					caseType: parent.name,
					caseTypes: effectiveCaseTypes(doc),
					offersSearch: false,
				},
			});
			if (!plan.ok) throw new Error(plan.reason);
			const rows = commitWorkspace(doc, plan.mutations);
			const saved = rows.modules[moduleUuid].caseListConfig;
			expect(saved?.tile).toBeUndefined();
			expect(detailTabForColumn(saved, id)?.title).toBe("Visits");
			expect(saved?.columns[2].notOnList).toBe(hasSite ? undefined : true);
			const list = expandDoc(rows).modules[0].case_details.short.columns;
			expect(list.some((column) => column.field === "site")).toBe(hasSite);
			expect(
				toPersistableDoc(commitWorkspace(rows, diffDocsToMutations(rows, doc))),
			).toEqual(toPersistableDoc(doc));
		},
	);

	it("keeps a linked hidden tile field on Visits when Search cannot read its labels on Results", () => {
		const display = { ...sharedLink.display, visibleInList: false };
		const { doc, moduleUuid, config } = admittedWorkspace(
			[
				{
					...records[0],
					properties: [
						{ name: "area", label: proseText("Area"), data_type: "text" },
					],
				},
				child,
				{ ...household, properties: [option("District")] },
			],
			resolveCaseListConfig({
				columns: [
					{ ...summaryName, tile: tileCell(0, 0, 12, 1) },
					visitName,
					display,
				],
				tile: {},
				detailTabs: [summary, visits(visitName)],
				searchInputs: [
					simpleSearchInputDef(
						testUuid("area-search"),
						"area",
						"Area",
						"text",
						"area",
					),
				],
			}),
		);
		const direct = mutationCommitVerdict(
			doc,
			[{ kind: "setCaseListMeta", uuid: moduleUuid, patch: { tile: null } }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(direct).toMatchObject({
			ok: false,
			findings: expect.arrayContaining([
				expect.objectContaining({
					code: "CASE_LIST_COLUMN_RELATION_INVALID",
					details: expect.objectContaining({ reason: "search" }),
				}),
			]),
		});
		const plan = planTileLayoutDisable({
			moduleUuid,
			config,
			results: {
				caseType: parent.name,
				caseTypes: effectiveCaseTypes(doc),
				offersSearch: true,
			},
		});
		if (!plan.ok) throw new Error(plan.reason);
		const rows = commitWorkspace(doc, plan.mutations);
		const saved = rows.modules[moduleUuid].caseListConfig;
		expect(detailTabForColumn(saved, id)?.title).toBe("Visits");
		expect(saved?.columns[2]).toMatchObject({ field: "area", notOnList: true });
		expect(validateHqJson(expandDoc(rows))).toEqual([]);
	});

	it("keeps a hidden tile field searchable after hiding and restoring ordinary Details", () => {
		const field = plainColumn(id, "site", "Site", { visibleInList: false });
		const { doc, moduleUuid, config } = admittedWorkspace(
			[{ ...parent, properties: [{ name: "site", label: proseText("Site") }] }],
			resolveCaseListConfig({
				columns: [{ ...summaryName, tile: tileCell(0, 0, 12, 1) }, field],
				tile: {},
				searchInputs: [],
			}),
		);
		const hide = planColumnHide(moduleUuid, config, field, "detail");
		if (!hide.hidden) throw new Error(hide.disabledReason);
		const hidden = commitWorkspace(doc, hide.mutations);
		const [shown] = showColumnOnDisplay([hide.hidden], id, "detail");
		const restored = commitWorkspace(
			hidden,
			columnSnapshotMutations(moduleUuid, hide.hidden, shown),
		);
		const saved = restored.modules[moduleUuid].caseListConfig;
		if (!saved) throw new Error("Missing tile");
		const plan = planTileLayoutDisable({
			moduleUuid,
			config: saved,
			results: {
				caseType: parent.name,
				caseTypes: effectiveCaseTypes(restored),
				offersSearch: false,
			},
		});
		if (!plan.ok) throw new Error(plan.reason);
		const rows = commitWorkspace(restored, plan.mutations);
		expect(
			expandDoc(rows).modules[0].case_details.short.columns.some(
				(column) => column.field === "site",
			),
		).toBe(true);
	});

	it.each(["builder", "shared tool"])(
		"protects the first Summary tile field when a reveal would inherit Visits in the %s",
		(surface) => {
			const field = plainColumn(id, "site", "Patient site", {
				visibleInList: false,
			});
			const site = { name: "site", label: proseText("Site") };
			const { doc, moduleUuid, config } = admittedWorkspace(
				[
					{ ...parent, properties: [site] },
					{ ...child, properties: [site] },
				],
				resolveCaseListConfig({
					columns: [
						{ ...summaryName, tile: tileCell(0, 0, 12, 1) },
						visitName,
						field,
					],
					detailColumnOrder: [visitName.uuid, field.uuid, summaryName.uuid],
					tile: {},
					searchInputs: [],
					detailTabs: [
						visits(visitName),
						{ ...summary, startColumnUuid: field.uuid },
					],
				}),
			);
			if (surface === "builder") {
				const plan = planColumnHide(moduleUuid, config, field, "detail");
				expect(plan.disabledReason).toEqual(
					expect.stringMatching(/selected case/),
				);
				expect(plan.mutations).toEqual([]);
				return;
			}
			const update = updateColumnMutation(doc.modules[moduleUuid], id, {
				...field,
				visibleInDetail: false,
			});
			if ("error" in update) throw new Error(update.error);
			const verdict = mutationCommitVerdict(
				doc,
				update.mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok).toBe(false);
			expect(verdict.nextDoc).toBe(doc);
			expect(detailTabForColumn(config, id)?.title).toBe("Summary");
		},
	);

	it("keeps an unsorted tile field on Visits through hide, Patient rename and reveal", () => {
		const { doc, moduleUuid, config, field } = visitTileField();
		const plan = planColumnHide(moduleUuid, config, field, "detail");
		expect(plan.disabledReason).toBeUndefined();
		const update = updateColumnMutation(doc.modules[moduleUuid], id, {
			...field,
			visibleInDetail: false,
		});
		if ("error" in update) throw new Error(update.error);
		expect(update.mutations).toEqual(
			withDetailFieldLayout(moduleUuid, config, plan.mutations),
		);
		const hidden = commitWorkspace(doc, update.mutations);
		const heldField = hidden.modules[moduleUuid].caseListConfig?.columns[2];
		expect(heldField).toMatchObject({
			visibleInDetail: false,
			notOnList: true,
		});
		const undo = commitWorkspace(hidden, diffDocsToMutations(hidden, doc));
		expect(toPersistableDoc(undo)).toEqual(toPersistableDoc(doc));
		const renamed = commitWorkspace(hidden, [
			{
				kind: "renameCaseProperties",
				referenceScope: "all",
				renames: [{ caseType: parent.name, from: "site", to: "home_site" }],
			},
		]);
		const saved = renamed.modules[moduleUuid].caseListConfig;
		if (!saved) throw new Error("Missing Visits");
		const held = saved.columns[2];
		const [shown] = showColumnOnDisplay([held], id, "detail");
		const next = commitWorkspace(
			renamed,
			withDetailFieldLayout(
				moduleUuid,
				saved,
				columnSnapshotMutations(moduleUuid, held, shown),
			),
		);
		const list = next.modules[moduleUuid].caseListConfig;
		expect(detailTabForColumn(list, id)?.title).toBe("Visits");
		expect(list?.columns[2]).toMatchObject({ field: "site" });
	});

	it.each(["location", "home_site"])(
		"keeps a Visit-only field on its original case after an older hide and a rename to %s",
		(to) => {
			const { doc, moduleUuid } = visitTileField("Details", false);
			const hidden = appliedBatch(doc, [
				{
					kind: "updateColumn",
					moduleUuid,
					uuid: id,
					visibilityPatch: { surface: "detail", visible: false },
				},
			]).doc;
			assertAdmittedDoc(hidden);
			const renames = [{ caseType: child.name, from: "site", to }];
			if (to === "home_site")
				renames.push({ caseType: child.name, from: to, to: "site" });
			const renamed = commitWorkspace(hidden, [
				{ kind: "renameCaseProperties", referenceScope: "all", renames },
			]);
			const list = renamed.modules[moduleUuid].caseListConfig;
			if (!list) throw new Error("Missing Visits");
			const saved = list.columns[2];
			expect(saved).toMatchObject({ field: to });
			const [shown] = showColumnOnDisplay([saved], id, "detail");
			const next = commitWorkspace(
				renamed,
				withDetailFieldLayout(
					moduleUuid,
					list,
					columnSnapshotMutations(moduleUuid, saved, shown),
				),
			);
			const revealed = next.modules[moduleUuid].caseListConfig;
			expect(detailTabForColumn(revealed, id)?.title).toBe("Visits");
			expect(revealed?.columns[2]).toMatchObject({ field: to });
		},
	);

	it("refuses a stale Details hide and protects either owner of an older hide", () => {
		const { doc, moduleUuid } = visitTileField();
		const stale: Mutation[] = [
			{
				kind: "updateColumn",
				moduleUuid,
				uuid: id,
				visibilityPatch: { surface: "detail", visible: false },
			},
		];
		const hide = mutationCommitVerdict(doc, stale, LOOKUP_CONTEXT_UNAVAILABLE);
		if (hide.ok) throw new Error("A stale hide moved Site to Patient");
		expect(hide.nextDoc).toBe(doc);
		expect(userFacingError(hide.findings[0])).toMatch(/selected case.*Details/);

		// Replaying the same committed change must keep its original meaning.
		const old = appliedBatch(doc, stale).doc;
		assertAdmittedDoc(old);
		const site = old.modules[moduleUuid].caseListConfig?.columns[2];
		expect(site?.visibleInDetail).toBe(false);
		expect(site?.notOnList).toBeUndefined();
		const renames = [parent, child].map(({ name }) => ({
			caseType: name,
			from: "site",
			to: "location",
		}));
		for (const rename of renames) {
			const result = mutationCommitVerdict(
				old,
				[
					{
						kind: "renameCaseProperties",
						referenceScope: "all",
						renames: [rename],
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (result.ok) throw new Error("Guessed the owner of Site");
			expect(result.nextDoc).toBe(old);
			expect(userFacingError(result.findings[0])).toMatch(
				/Visit site.*Clients.*Results or Details/,
			);
		}
		const command = {
			kind: "renameCaseProperties",
			referenceScope: "all",
			renames,
		} as const;
		const renamed = commitWorkspace(old, [command]);
		const field = (current: BlueprintDoc) =>
			current.modules[moduleUuid].caseListConfig?.columns[2];
		expect(field(renamed)).toMatchObject({ field: "location" });
		expect(appliedBatch(old, [command]).doc).toEqual(renamed);
		const staleRename = mutationCommitVerdict(
			old,
			[{ kind: "renameCaseProperties", renames }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (staleRename.ok)
			throw new Error("Accepted an edit that omitted a hidden column");
		expect(staleRename.findings[0].details?.reason).toBe(
			"earlier-reference-scope",
		);

		// The earlier command left a field hidden from both screens
		// untouched. An explicit Results sort always identified its owner.
		const patientRename: Mutation[] = [
			{ kind: "renameCaseProperties", renames: [renames[0]] },
		];
		expect(field(appliedBatch(old, patientRename).doc)).toMatchObject({
			field: "site",
		});
		const sorted = commitWorkspace(old, [
			{
				kind: "updateColumn",
				moduleUuid,
				uuid: id,
				sortPatch: columnSort("asc", 0),
			},
		]);
		const sortedRename = commitWorkspace(sorted, [
			{ ...command, renames: [renames[0]] },
		]);
		expect(appliedBatch(sorted, patientRename).doc).toEqual(sortedRename);
		const list = expandDoc(sortedRename).modules[0].case_details.short;
		expect(list.sort_elements[0].field).toBe("location");
	});

	it.each(["Details", "Results", "Default order"] as const)(
		"can undo and redo adding a hidden tile field to Visits (%s)",
		(screen) => {
			const { doc, moduleUuid, config, field } = visitTileField(screen);
			// Replay a Details hide saved before the list state was recorded.
			const initial =
				screen === "Details"
					? appliedBatch(doc, [
							{
								kind: "updateColumn",
								moduleUuid,
								uuid: id,
								visibilityPatch: { surface: "detail", visible: false },
							},
						]).doc
					: doc;
			assertAdmittedDoc(initial);
			const store = createBlueprintDocStore();
			store.getState().load(toPersistableDoc(initial));
			store.getState().startTracking();
			const current = () => store.getState().doc;
			function apply(batch: Mutation[]) {
				const wire = batch.map((m) =>
					mutationSchema.parse(JSON.parse(JSON.stringify(m))),
				);
				const result = mutationCommitVerdict(
					current(),
					wire,
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				if (!result.ok) throw new Error(JSON.stringify(result.findings));
				store.getState().commitDoc(result.nextDoc, result.mutations);
			}
			if (screen === "Results") {
				const hide = planColumnHide(moduleUuid, config, field, "list");
				apply(withDetailFieldLayout(moduleUuid, config, hide.mutations));
			}
			const old = current();
			const saved = old.modules[moduleUuid].caseListConfig;
			if (!saved) throw new Error("Missing Visits");
			const hidden = saved.columns[2];
			expect(hidden.visibleInDetail).toBe(false);
			expect(hidden.visibleInList).toBe(false);
			expect(hidden.notOnList).toBeUndefined();
			const [visible] = showColumnOnDisplay([hidden], id, "detail");
			const reveal = withDetailFieldLayout(
				moduleUuid,
				saved,
				columnSnapshotMutations(moduleUuid, hidden, visible),
			);
			const tool = updateColumnMutation(old.modules[moduleUuid], id, visible);
			if ("error" in tool) throw new Error(tool.error);
			expect(tool.mutations).toEqual(reveal);
			apply(reveal);
			const shown = current();
			const list = shown.modules[moduleUuid].caseListConfig;
			expect(detailTabForColumn(list, id)?.title).toBe("Visits");
			expect(list?.columns[2].sort).toEqual(hidden.sort);
			expect(list?.columns[2].notOnList).toBe(
				screen === "Default order" ? undefined : true,
			);

			function step(action: "undo" | "redo", expected: BlueprintDoc) {
				takeHistoryStep(store, action);
				expect(toPersistableDoc(current())).toEqual(toPersistableDoc(expected));
			}
			step("undo", old);
			if (screen === "Results") {
				step("undo", initial);
				step("redo", old);
			}
			step("redo", shown);
		},
	);

	it("keeps a tile's order on the selected case when Visits owns hidden fields", () => {
		const site = { name: "site", label: proseText("Site") };
		const types = records.map((type) => ({ ...type, properties: [site] }));
		const hidden = { ...detailsOnly, visibleInDetail: false } as const;
		const local = plainColumn(id, "site", "Visit site", hidden);
		const fromParent = plainColumn(
			testUuid("parent-site"),
			"site",
			"Parent site",
			{
				...hidden,
				via: [{ identifier: "parent" }],
			},
		);
		const workspace = admittedWorkspace(
			types,
			resolveCaseListConfig({
				columns: [
					{ ...summaryName, tile: tileCell(0, 0, 12, 1) },
					visitName,
					local,
					fromParent,
				],
				searchInputs: [],
				tile: {},
				detailTabs: [summary, visits(visitName)],
			}),
		);
		const { config, moduleUuid, doc } = workspace;
		const retained = resultsLinkDisabledReasons(config);
		const choices = orderChoiceSources(config.columns, types[0], [], retained);
		expect(choices.byProperty.has(site.name)).toBe(false);
		expect(choices.properties).toContainEqual(site);
		for (const column of [local, fromParent]) {
			expect(choices.saved).toContainEqual(column);
			expect(retained.get(column.uuid)).toContain("Visits");
			const rule = {
				...orderChoiceColumn(column, true),
				sort: columnSort("asc", 0),
			};
			const verdict = mutationCommitVerdict(
				doc,
				columnSnapshotBatchMutations(
					moduleUuid,
					config,
					columnsAfterRuleSequence(config.columns, [rule]),
				),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toContainEqual(
				expect.objectContaining({ code: "CASE_DETAIL_TAB_MOVE_NEEDS_GROUP" }),
			);
		}
		const app = sortedApp(
			workspace,
			seedColumnForProperty(site, proseTemplateText, {
				visibleInList: false,
				visibleInDetail: false,
			}),
			true,
		);
		expect(app.modules[0].case_details.short.sort_elements[0].field).toBe(
			"site",
		);
	});

	it("renames a hidden field on its own records tab without renaming the selected case or worker field", () => {
		const display = linkColumn(id, "site", "Visit site", "Open", detailsOnly);
		const site = { name: "site", label: proseText("Site") };
		const { doc, moduleUuid, config } = admittedWorkspace(
			[parent, child].map((type) => ({ ...type, properties: [site] })),
			resolveCaseListConfig({
				columns: [
					plainColumn(summaryName.uuid, "site", "Patient site"),
					visitName,
					display,
					plainColumn(testUuid("worker-site"), "site", "Worker site", {
						readFrom: "worker-record",
						visibleInDetail: false,
					}),
				],
				searchInputs: [],
				detailTabs: [summary, visits(visitName)],
			}),
		);
		const plan = planColumnHide(moduleUuid, config, display, "detail");
		expect(plan.hidden?.visibleInDetail).toBe(false);
		const next = commitWorkspace(
			doc,
			withDetailFieldLayout(moduleUuid, config, plan.mutations),
		);
		const renamed = commitWorkspace(next, [
			{
				kind: "renameCaseProperties",
				referenceScope: "all",
				renames: [
					{ caseType: child.name, from: "site", to: "visit_site" },
					{ caseType: parent.name, from: "site", to: "patient_site" },
				],
			},
		]);
		const list = renamed.modules[moduleUuid].caseListConfig;
		if (!list) throw new Error("Missing visits");
		expect(list.columns).toMatchObject([
			{ field: "patient_site" },
			{ field: "case_name" },
			{ field: "visit_site", visibleInDetail: false },
			{ field: "site", readFrom: "worker-record" },
		]);
		expect(
			planColumnHide(moduleUuid, list, visitName, "detail").disabledReason,
		).toContain("hidden field");
		const restored = showColumnOnDisplay(list.columns, id, "detail")[2];
		const revealed = commitWorkspace(
			renamed,
			withDetailFieldLayout(
				moduleUuid,
				list,
				columnSnapshotMutations(moduleUuid, list.columns[2], restored),
			),
		);
		expect(validateHqJson(expandDoc(revealed))).toEqual([]);
	});

	it("keeps a hidden walk on the row its Details tab will restore", () => {
		const display = { ...linked, ...detailsOnly };
		const { doc, moduleUuid, config } = admittedWorkspace(
			[parent, child],
			resolveCaseListConfig({
				columns: [summaryName, visitName, display],
				searchInputs: [],
				detailTabs: [summary, visits(visitName)],
			}),
		);
		const hidden = removeColumnFromDisplay(config.columns, id, "detail")[2];
		expect(
			planColumnHide(moduleUuid, config, display, "detail").hidden,
		).toEqual(hidden);
		const next = commitWorkspace(
			doc,
			withDetailFieldLayout(
				moduleUuid,
				config,
				columnSnapshotMutations(moduleUuid, display, hidden),
			),
		);
		const saved = next.modules[moduleUuid].caseListConfig;
		if (!saved) throw new Error("Missing Details");
		expect(
			planColumnHide(moduleUuid, saved, visitName, "detail").disabledReason,
		).toContain("hidden link");
		const [onResults] = showColumnOnDisplay([hidden], id, "list");
		const result = mutationCommitVerdict(
			next,
			columnSnapshotMutations(moduleUuid, hidden, onResults),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(result.ok ? [] : result.findings).toContainEqual(
			expect.objectContaining({ code: "CASE_DETAIL_TAB_MOVE_NEEDS_GROUP" }),
		);
		const shown = showColumnOnDisplay(saved.columns, id, "detail")[2];
		const restored = commitWorkspace(
			next,
			withDetailFieldLayout(
				moduleUuid,
				saved,
				columnSnapshotMutations(moduleUuid, hidden, shown),
			),
		);
		expect(restored.modules[moduleUuid].caseListConfig).toEqual(config);
		expect(validateHqJson(expandDoc(restored))).toEqual([]);
	});

	it.each(tabbedLinks)(
		"protects a hidden walk when its anchor is deleted, moved or regrouped ($screen)",
		({ display, caseTypes }) => {
			const tab = visits(visitName);
			const { doc, moduleUuid, config } = admittedWorkspace(
				caseTypes,
				resolveCaseListConfig({
					columns: [summaryName, visitName, display],
					searchInputs: [],
					detailTabs: [summary, tab],
				}),
			);
			const current = display.via
				? doc
				: translatedDetails(doc, child.name, display.field);
			const plan = planColumnHide(
				moduleUuid,
				config,
				display,
				"detail",
				detailChoiceGuards(current, moduleUuid),
			);
			const next = commitWorkspace(
				current,
				withDetailFieldLayout(moduleUuid, config, plan.mutations),
			);
			const saved = next.modules[moduleUuid].caseListConfig;
			if (!saved) throw new Error("Missing Details");
			const base = casePropertyOptionTranslationUnitId(
				display.via ? parent.name : child.name,
				display.field,
				"north",
			);
			const wording = generatedWordingId(id, "caseDetails", base);
			expect(translationUnitsById(next).get(wording)?.generated).toEqual({
				role: "caseDetails",
				base,
				dormant: true,
			});
			const refused = (mutations: Mutation[]) => {
				const result = mutationCommitVerdict(
					next,
					mutations,
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				expect(result.ok ? [] : result.findings).toContainEqual(
					expect.objectContaining({ code: "CASE_DETAIL_TAB_MOVE_NEEDS_GROUP" }),
				);
				if (result.ok) throw new Error("Expected a refusal");
				expect(userFacingError(result.findings[0])).toMatch(
					/Area.*add it back in Details/,
				);
				expect(result.nextDoc).toBe(next);
			};
			const remove = {
				kind: "removeColumn",
				moduleUuid,
				uuid: visitName.uuid,
			} as const;
			refused(withDetailFieldLayout(moduleUuid, saved, [remove]));
			expect(
				deleteColumnDisabledReason(
					saved,
					visitName,
					detailChoiceGuards(next, moduleUuid),
				),
			).toMatch(/Area.*Details/);
			if (display.notOnList)
				expect(resultsLinkDisabledReasons(saved).get(id)).toMatch(
					/Visits.*Details/,
				);
			else expect(resultsLinkDisabledReasons(saved).has(id)).toBe(false);
			refused([
				{
					kind: "moveColumn",
					moduleUuid,
					surface: "detail",
					uuid: id,
					after: summaryName.uuid,
				},
			]);
			const reordered = reorderDetailTabFields(moduleUuid, saved, [
				visitName.uuid,
				summaryName.uuid,
			]);
			if ("error" in reordered) throw new Error(reordered.error);
			refused(reordered.mutations);

			// Even a tab with the very same identity can switch from Visits to
			// Patients. Both parents have Area, so existence alone cannot tell.
			const groups = (source: DetailTab) => {
				const change = planDetailTabGroups(moduleUuid, saved, [
					{ ...summary, fields: [summaryName.uuid] },
					{ ...source, fields: [visitName.uuid] },
				]);
				if ("error" in change) throw new Error(change.error);
				return change.mutations;
			};
			refused(groups(visits(visitName, parent.name)));
			const filtered = visits(visitName);
			if (
				filtered.rowSource?.kind !== "records" ||
				filtered.rowSource.rows.kind !== "cases"
			)
				throw new Error("Expected a case query");
			filtered.rowSource.rows.where.push(
				eq(prop(child.name, "case_name"), literal("Checkup")),
			);
			const kept = commitWorkspace(next, groups(filtered));
			expect(kept.modules[moduleUuid].caseListConfig?.detailTabs?.[1]).toEqual(
				filtered,
			);

			// Follow the suggested recovery. Once visible, Area can anchor its
			// own tab and deleting the other field keeps the link on a Visit.
			const [shown] = showColumnOnDisplay([saved.columns[2]], id, "detail");
			const restored = commitWorkspace(
				next,
				withDetailFieldLayout(
					moduleUuid,
					saved,
					columnSnapshotMutations(moduleUuid, saved.columns[2], shown),
				),
			);
			const visible = restored.modules[moduleUuid].caseListConfig;
			if (!visible) throw new Error("Missing Details");
			expect(deleteColumnDisabledReason(visible, visitName)).toBeUndefined();
			const removed = commitWorkspace(
				restored,
				withDetailFieldLayout(moduleUuid, visible, [remove]),
			);
			expect(
				detailTabForColumn(removed.modules[moduleUuid].caseListConfig, id),
			).toEqual(visits(display));
			expect(translationUnitsById(removed).get(wording)?.generated).toEqual({
				role: "caseDetails",
				base,
			});
			expect(removed.localization?.translations.spa).toEqual(
				current.localization?.translations.spa,
			);
			const app = expandDoc(removed);
			if (!display.notOnList) {
				const { short, long } = app.modules[0].case_details;
				expect(short.columns[1]).toMatchObject({
					enum: [{ value: { en: "North district" } }],
				});
				expect(long.columns[1]).toMatchObject({
					enum: [{ value: { en: "North clinic" } }],
				});
			}
			expect(validateHqJson(app)).toEqual([]);
		},
	);

	it.each(["Hide Results", "Rows"] as const)(
		"protects translated Details labels through a second Hide or return to Rows (%s)",
		(action) => {
			const rows = action === "Rows";
			const name = rows
				? { ...summaryName, tile: tileCell(0, 0, 12, 1) }
				: summaryName;
			const display = rows ? { ...linked, visibleInList: false } : linked;
			const { doc, moduleUuid, config } = admittedWorkspace(
				records,
				resolveCaseListConfig({
					columns: [name, visitName, display],
					searchInputs: [],
					...(rows && { tile: {} }),
					detailTabs: [summary, visits(visitName)],
				}),
			);
			const current = translatedDetails(doc, parent.name, display.field);
			const labels = current.localization?.translations.spa;
			expect(Object.keys(labels ?? {})).toHaveLength(2);
			const hideDetails = planColumnHide(
				moduleUuid,
				config,
				display,
				"detail",
				detailChoiceGuards(current, moduleUuid),
			);
			const afterHide = commitWorkspace(
				current,
				withDetailFieldLayout(moduleUuid, config, hideDetails.mutations),
			);
			expect(afterHide.localization?.translations.spa).toEqual(labels);
			if (rows) {
				const list = afterHide.modules[moduleUuid].caseListConfig;
				if (!list) throw new Error("Missing Details");
				expect(list.columns[2].notOnList).toBe(true);
				const plan = planTileLayoutDisable({
					moduleUuid,
					config: list,
					choices: detailChoiceGuards(afterHide, moduleUuid),
				});
				if (!plan.ok) throw new Error(plan.reason);
				const changed = commitWorkspace(afterHide, plan.mutations);
				const result = changed.modules[moduleUuid].caseListConfig;
				expect(result?.tile).toBeUndefined();
				expect(result?.columns).toEqual(list.columns);
				expect(result?.detailColumnOrder).toEqual(list.detailColumnOrder);
				expect(changed.localization?.translations.spa).toEqual(labels);
			}

			// Earlier apps kept the hidden tile field on the list. Returning
			// those apps to Rows must still protect the saved Visits labels.
			const next = rows
				? editDoc(afterHide, (draft) => {
						const list = draft.modules[moduleUuid].caseListConfig;
						if (!list) throw new Error("Missing Details");
						delete list.columns[2].notOnList;
					})
				: afterHide;
			assertAdmittedDoc(next);
			const saved = next.modules[moduleUuid].caseListConfig;
			if (!saved) throw new Error("Missing Details");
			const hidden = saved.columns[2];

			// The former plan moved the field to Summary in the same batch.
			// Refuse that exact write even if a stale client still sends it.
			const unsafe: Mutation[] = [
				...columnSnapshotMutations(moduleUuid, hidden, {
					...hidden,
					visibleInList: false,
					notOnList: true,
				}),
				{
					kind: "moveColumn",
					moduleUuid,
					surface: "detail",
					uuid: id,
					after: name.uuid,
				},
			];
			if (rows)
				unsafe.push({
					kind: "setCaseListMeta",
					uuid: moduleUuid,
					patch: { tile: null },
				});
			const result = mutationCommitVerdict(
				next,
				unsafe,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (result.ok) throw new Error("A second hide lost the Details labels");
			expect(userFacingError(result.findings[0])).toMatch(
				/saved choice labels.*add it back in Details/,
			);
			expect(result.nextDoc).toBe(next);

			const choices = detailChoiceGuards(next, moduleUuid);
			const recovery = expect.stringMatching(
				/saved choice labels.*add it back in Details/,
			);
			if (rows) {
				expect(
					planTileLayoutDisable({ moduleUuid, config: saved, choices }),
				).toMatchObject({
					ok: false,
					reason: recovery,
				});
			} else {
				expect(
					planColumnHide(moduleUuid, saved, hidden, "list", choices),
				).toMatchObject({
					mutations: [],
					disabledReason: recovery,
				});
			}

			// Showing the field on its own records tab first lets the list
			// change without moving either of the saved labels.
			const [shown] = showColumnOnDisplay([hidden], id, "detail");
			const restored = commitWorkspace(
				next,
				withDetailFieldLayout(
					moduleUuid,
					saved,
					columnSnapshotMutations(moduleUuid, hidden, shown),
				),
			);
			const visible = restored.modules[moduleUuid].caseListConfig;
			if (!visible) throw new Error("Missing Details");
			const guards = detailChoiceGuards(restored, moduleUuid);
			const safe = rows
				? planTileLayoutDisable({
						moduleUuid,
						config: visible,
						choices: guards,
					})
				: planColumnHide(moduleUuid, visible, shown, "list", guards);
			if (!("mutations" in safe) || !safe.mutations.length)
				throw new Error("Could not change Results after restoring Details");
			const changed = commitWorkspace(restored, safe.mutations);
			expect(changed.localization?.translations.spa).toEqual(labels);
			expect(validateHqJson(expandDoc(changed))).toEqual([]);
		},
	);

	it.each([true, false])(
		"keeps the selected case when a renamed tile returns to Rows (linked %s)",
		(via) => {
			const display = {
				...(via ? linked : plainColumn(id, "area", "Area")),
				field: "area",
				visibleInDetail: false,
				tile: tileCell(0, 1, 12, 1),
			};
			const name = { ...summaryName, tile: tileCell(0, 0, 12, 1) };
			const owner = via ? household.name : parent.name;
			const types = (field: string) =>
				records.map((record) =>
					record.name === owner
						? { ...record, properties: [{ ...area, name: field }] }
						: record,
				);
			const { doc, moduleUuid, config } = admittedWorkspace(
				types("area"),
				resolveCaseListConfig({
					columns: [name, visitName, display],
					searchInputs: [],
					tile: {},
					detailTabs: [summary, visits(visitName)],
				}),
			);
			const hide = planColumnHide(moduleUuid, config, display, "list");
			const next = commitWorkspace(
				doc,
				withDetailFieldLayout(moduleUuid, config, hide.mutations),
			);
			const renamed = commitWorkspace(next, [
				{
					kind: "renameCaseProperties",
					referenceScope: "all",
					renames: [{ caseType: owner, from: "area", to: unicode }],
				},
			]);
			const saved = renamed.modules[moduleUuid].caseListConfig;
			if (!saved) throw new Error("Missing Details");
			expect(saved.columns[2].notOnList).toBeUndefined();
			const plan = planTileLayoutDisable({ moduleUuid, config: saved });
			if (!plan.ok) throw new Error(plan.reason);
			expect(plan.rowsConsequence).toContain("Summary");
			const rows = commitWorkspace(renamed, plan.mutations);
			const updated = rows.modules[moduleUuid].caseListConfig;
			if (!updated) throw new Error("Missing Results");
			expect(updated.tile).toBeUndefined();
			expect(updated.listColumnOrder).toEqual(saved.listColumnOrder);
			expect(updated.detailColumnOrder).toEqual([
				name.uuid,
				id,
				visitName.uuid,
			]);
			expect(updated.columns[2]).toMatchObject({
				field: unicode,
				notOnList: true,
				tile: display.tile,
			});
			expect(resultsLinkDisabledReasons(updated).has(id)).toBe(false);
			expect(validateHqJson(expandDoc(rows))).toEqual([]);
			const onlyVisits = admittedWorkspace(types(unicode), {
				...saved,
				columns: [
					{ ...name, visibleInDetail: false },
					visitName,
					saved.columns[2],
				],
				detailTabs: [visits(visitName)],
			});
			expect(planTileLayoutDisable(onlyVisits)).toMatchObject({
				ok: false,
				reason: expect.stringContaining("add a tab for the selected case"),
			});
		},
	);

	it("won’t hide property displays that need to stay visible for Default order", () => {
		const sort = columnSort("asc", 0);
		const sorted = plainColumn(id, unicode, "Area", { sort });
		for (const tile of [undefined, {}]) {
			expect(removeColumnFromDisplay([sorted], id, "list", tile)).toEqual([
				sorted,
			]);
			expect(hideColumnControl(sorted, "list", tile).disabledReason).toContain(
				"Default order",
			);
			expect(
				removeColumnFromDisplay([sorted], id, "detail", tile)[0],
			).toMatchObject({
				sort,
				visibleInDetail: false,
			});
		}
		const calculated = calculatedColumn(
			id,
			"Location",
			term(prop(patient.name, unicode)),
			{ sort },
		);
		const [hidden] = removeColumnFromDisplay([calculated], id, "list");
		expect(hidden).toEqual({ ...calculated, visibleInList: false });
		expect(listSearchSwitch(hidden, false)?.checked).toBe(true);
		expect(hideColumnControl(calculated, "list", {}).disabledReason).toContain(
			"Default order",
		);
	});

	it("can hide property labels on a tile and keep them out of List search on return to rows", () => {
		const hidden = plainColumn(id, unicode, "Area", { visibleInList: false });
		const name = plainColumn(testUuid("name"), "case_name", "Name", {
			tile: tileCell(0, 0, 12, 1),
		});
		const { doc, moduleUuid, config } = admittedWorkspace(
			[parent],
			resolveCaseListConfig({
				columns: [name, hidden],
				searchInputs: [],
				tile: {},
			}),
		);
		const plan = planTileLayoutDisable({ moduleUuid, config });
		if (!plan.ok) throw new Error(plan.reason);
		const next = commitWorkspace(doc, plan.mutations);
		const rows = next.modules[moduleUuid].caseListConfig;
		expect(rows?.tile).toBeUndefined();
		expect(rows?.columns).toEqual([name, { ...hidden, notOnList: true }]);
		expect(validateHqJson(expandDoc(next))).toEqual([]);
	});

	it("preserves a saved field sort across display choices and retained drafts", () => {
		const visit = {
			name: "visit",
			label: proseText("Visit"),
			data_type: "date" as const,
		};
		const choice = { ...area, name: "area" };
		const site = {
			name: "site",
			label: proseText("Site"),
			data_type: "text" as const,
		};
		const record = { name: patient.name, properties: [visit, choice, site] };
		const sort = {
			...columnSort("asc", 0),
			savedFieldSort: columnSort("desc", 1),
		};
		const raw = plainColumn(id, visit.name, "Visit", { sort });
		const ctx: ColumnEditContext = {
			currentCaseType: record.name,
			caseTypes: [record],
			currentKind: raw.kind,
			sort,
		};
		const current = calculatedColumn(
			id,
			"Visit",
			term(prop(record.name, visit.name)),
			{ sort },
		);
		const calculation = { ...ctx, currentKind: current.kind };
		// Reusing a previously saved plain display would drop a key just as
		// seeding a new one would.
		expect(
			nextColumnDisplay(
				current,
				"plain",
				calculation,
				new Map([["plain", raw]]),
			),
		).toBeUndefined();
		for (const schema of Object.values(columnCardSchemas)) {
			if (schema.kind === "calculated") continue;
			expect(canSeedColumnKind(calculation, schema.kind)).toBe(false);
			expect(schema.defaultValue(calculation)).toBeUndefined();
			expect(
				nextColumnDisplay(current, schema.kind, calculation, new Map()),
			).toBeUndefined();
		}
		// An older inactive key cannot become active through a display swap.
		expect(canReuseColumnProperty(ctx, raw, visit, "calculated")).toBe(false);
		expect(columnCardSchemas.calculated.defaultValue(ctx)).toBeUndefined();
		expect(
			nextColumnDisplay(raw, "calculated", ctx, new Map()),
		).toBeUndefined();
		expect(
			nextColumnDisplay(
				raw,
				"calculated",
				ctx,
				new Map([["calculated", current]]),
			),
		).toBeUndefined();
		const ordinary = { ...ctx, sort: columnSort("asc", 0) };
		expect(
			nextColumnDisplay(
				{ ...raw, sort: ordinary.sort },
				"date",
				ordinary,
				new Map(),
			),
		).toMatchObject({
			kind: "date",
			field: visit.name,
			sort: ordinary.sort,
		});
		expect(
			nextColumnDisplay(
				plainColumn(id, site.name, "Site", { sort: ordinary.sort }),
				"link",
				ordinary,
				new Map(),
			),
		).toMatchObject({
			kind: "link",
			field: site.name,
			sort: ordinary.sort,
		});
		// Both a field hidden from Results and a Search Only tile cell use a
		// raw field today. Their display must still work when shown as a row.
		const contexts = [{ ...ctx, needsRawField: true }, ctx];
		for (const context of contexts) {
			expect(canSeedColumnKind(context, "interval")).toBe(false);
			expect(columnCardSchemas.interval.defaultValue(context)).toBeUndefined();
			expect(canSeedColumnKind(context, "date")).toBe(false);
			expect(
				columnPropertyIssue(
					choice,
					{ kind: "plain", showChoice: "saved-value" },
					context,
				),
			).toBeUndefined();
		}
		const { doc, moduleUuid } = admittedWorkspace(
			[record],
			resolveCaseListConfig({ columns: [current], searchInputs: [] }),
		);
		const before = expandDoc(doc).modules[0].case_details.short;
		expect(before.sort_elements).toHaveLength(2);
		const losesKey = mutationCommitVerdict(
			doc,
			columnSnapshotMutations(moduleUuid, current, raw),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(losesKey.ok ? [] : losesKey.findings).toContainEqual(
			expect.objectContaining({
				code: "CASE_LIST_COLUMN_RELATION_INVALID",
				details: expect.objectContaining({ reason: "saved-sort" }),
			}),
		);
		for (const [property, display] of [
			[
				visit,
				intervalColumn(id, visit.name, "Visit", 7, "days", "always", "", {
					sort,
				}),
			],
			[choice, plainColumn(id, choice.name, "Area", { sort })],
		] as const) {
			for (const context of contexts) {
				expect(columnPropertyIssue(property, display, context)).toBe(
					"saved-field-sort",
				);
				expect(
					columnPropertyIssue(property, display, {
						...context,
						sort: columnSort("asc", 0),
					}),
				).toBeUndefined();
			}
			const result = mutationCommitVerdict(
				doc,
				columnSnapshotMutations(moduleUuid, current, display),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(result.ok ? [] : result.findings).toContainEqual(
				expect.objectContaining({
					code: "CASE_LIST_COLUMN_RELATION_INVALID",
					details: expect.objectContaining({ reason: "sort-name" }),
				}),
			);
		}
	});

	it("keeps saved positional sorts and refuses a raw property sort for the same name", () => {
		const columns = [
			plainColumn(id, unicode, "Location"),
			linkColumn(id, unicode, "Visit", "Open"),
			intervalColumn(id, unicode, "Time since", 7, "days", "always", ""),
			calculatedColumn(id, "Location", term(prop(patient.name, unicode))),
		];
		const name = plainColumn(testUuid("patient-name"), "case_name", "Name");
		for (const column of columns) {
			// Default order can add a property directly. A display expression
			// comes from an existing column, with its slot already in the doc.
			const workspace = admittedWorkspace(
				[patient],
				resolveCaseListConfig({
					columns: column.kind === "plain" ? [name] : [name, column],
					searchInputs: [],
				}),
			);
			const positional =
				column.kind === "calculated" || column.kind === "interval";
			const app = sortedApp(workspace, column, positional);
			const short = app.modules[0].case_details.short;
			if (positional) {
				expect(short.columns[1].useXpathExpression).toBe(true);
				expect(short.sort_elements[0].field).toMatch(/^_cc_calculated_/);
				expect(validateHqJson(app)).toEqual([]);
			} else {
				expect(short.sort_elements[0].field).toBe(unicode);
				expect(validateHqJson(app).map(({ code }) => code)).toContain(
					"HQJSON_BAD_DETAIL_FIELD",
				);
			}
		}
	});
});

describe("translated fields ordered by distance", () => {
	function addDistance(name: string, link?: string) {
		const { doc, moduleUuid, config } = admittedWorkspace([patient]);
		const android = editDoc(doc, (draft) => {
			draft.appSettings = { ...draft.appSettings, runsOnlyOn: "android" };
		});
		const source = link
			? {
					...prop(patient.name, name, {
						kind: "ancestor",
						via: [{ identifier: link }],
					}),
					readReached: true as const,
				}
			: prop(patient.name, name);
		const column = {
			...calculatedColumn(id, "Place", term(source), {
				sort: columnSort("asc", 0, undefined, undefined, "distance"),
			}),
			texts: [{ uuid: testUuid("label"), label: "Home" }],
		};
		return mutationCommitVerdict(
			android,
			[seededColumnAddMutation(moduleUuid, config, "list", column)],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
	}

	it.each([
		[native, undefined, native],
		[native, "site-2", `site-2/${native}`],
	] as const)(
		"emits a native distance key for %s via %s",
		(name, link, key) => {
			const result = addDistance(name, link);
			expect(result.ok ? [] : result.findings).toEqual([]);
			const app = expandDoc(result.nextDoc);
			expect(validateHqJson(app)).toEqual([]);
			const short = app.modules[0].case_details.short;
			expect(short.columns[1]).toMatchObject({
				field: key,
				useXpathExpression: false,
			});
			expect(short.sort_elements[0]).toMatchObject({
				field: key,
				type: "distance",
			});
		},
	);

	it.each([
		["first.name", undefined],
		["_probe", undefined],
		[unicode, undefined],
		[native, "site.2"],
		[native, "_site"],
		[native, "user"],
	] as const)(
		"refuses a non-native distance key for %s via %s",
		(name, link) => {
			const result = addDistance(name, link);
			expect(result.ok ? [] : result.findings).toContainEqual(
				expect.objectContaining({
					code: "CASE_LIST_DISTANCE_NEEDS_LOCATION",
					details: expect.objectContaining({ shape: "translated-labels" }),
				}),
			);
		},
	);
});
