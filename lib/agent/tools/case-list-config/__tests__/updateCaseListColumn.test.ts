/** Schema-admitted shared tool calls through the real workspace and reducer.
 * Controlled host receipts prove local state transitions, not SQL commits. */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	type Column,
	collectTranslationUnits,
	idMappingColumn,
	plainColumn,
	tileCell,
} from "@/lib/domain";
import { shortColumnDisplay } from "@/lib/domain/caseListOrder";
import { caseMappingTextUnit } from "@/lib/domain/caseMappingRows";
import { eq, literal, prop, term } from "@/lib/domain/expression";
import { detailColumnCaseType } from "@/lib/domain/expression/detailRowScope";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { translationSourceFingerprint } from "@/lib/domain/localization";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
import { setCaseListTileTool } from "../setCaseListTile";
import { columnUpdateInputSchema, stampColumnUuid } from "../shared";
import { updateCaseListColumnTool } from "../updateCaseListColumn";
import { MOD_A, makeCaseListDoc, makeCaseListFixture } from "./fixtures";

const TARGET_UUID = testUuid("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
const SIBLING_UUID = testUuid("cccccccc-cccc-cccc-cccc-cccccccccccc");

function fixtureWithColumn(): BlueprintDocShape {
	const doc = makeCaseListDoc();
	const target = plainColumn(TARGET_UUID, "case_name", "Patient");
	const sibling = plainColumn(SIBLING_UUID, "phone", "Phone");
	return {
		...doc,
		modules: {
			[MOD_A]: {
				...doc.modules[MOD_A],
				caseListConfig: resolveCaseListConfig({
					columns: [target, sibling],
					searchInputs: [],
				}),
			},
		},
	};
}

const ROW = testUuid("dddddddd-dddd-dddd-dddd-dddddddddddd");

/** A label table with one row that has an identity and one saved before rows
 *  carried identities. */
function fixtureWithMapping(): BlueprintDocShape {
	const doc = fixtureWithColumn();
	const config = doc.modules[MOD_A]?.caseListConfig;
	if (config === undefined) throw new Error("The fixture has a list.");
	const mapping = idMappingColumn(SIBLING_UUID, "phone", "Phone", [
		{ uuid: ROW, value: "home", label: "Home" },
		{ value: "work", label: "Work" },
	]);
	return {
		...doc,
		modules: {
			[MOD_A]: {
				...doc.modules[MOD_A],
				caseListConfig: {
					...config,
					columns: config.columns.map((column) =>
						column.uuid === SIBLING_UUID ? mapping : column,
					),
				},
			},
		},
	};
}

function mappingOf(
	doc: BlueprintDocShape,
): Extract<Column, { kind: "id-mapping" }> {
	const column = doc.modules[MOD_A]?.caseListConfig?.columns.find(
		(one) => one.uuid === SIBLING_UUID,
	);
	if (column?.kind !== "id-mapping") throw new Error("Expected a mapping.");
	return column;
}

describe("updateCaseListColumn", () => {
	it("keeps separate sort ownership on an imported calculation without offering a wire setting", () => {
		const body = {
			kind: "calculated",
			header: "Priority",
			expression: term(literal("Priority")),
		} as const;
		const current: Column = {
			...body,
			uuid: TARGET_UUID,
			separateSortGroup: 2,
		};
		expect(
			columnUpdateInputSchema.safeParse({ ...body, separateSortGroup: 2 })
				.success,
		).toBe(false);
		const label = columnUpdateInputSchema.parse({
			...body,
			header: "Visit priority",
		});
		expect(
			stampColumnUuid(label, TARGET_UUID, undefined, current),
		).toMatchObject({
			header: "Visit priority",
			separateSortGroup: 2,
		});
	});

	it("keeps the imported inline spelling when the replacement keeps its calculation", () => {
		const body = {
			kind: "calculated",
			header: "Home village",
			visibleInDetail: false,
			expression: term(prop("client", "village")),
		} as const;
		const current: Column = {
			...body,
			uuid: TARGET_UUID,
			inlineResultProperty: true,
		};
		expect(
			columnUpdateInputSchema.safeParse({ ...body, inlineResultProperty: true })
				.success,
		).toBe(false);
		const label = columnUpdateInputSchema.parse({ ...body, header: "Village" });
		const changed = columnUpdateInputSchema.parse({
			...body,
			expression: term(literal("Current village")),
		});
		expect(
			stampColumnUuid(label, TARGET_UUID, undefined, current),
		).toMatchObject({
			header: "Village",
			inlineResultProperty: true,
		});
		expect(
			stampColumnUuid(changed, TARGET_UUID, undefined, current),
		).not.toHaveProperty("inlineResultProperty");
		const result = columnUpdateInputSchema.parse({
			...body,
			searchResultCalculation: {
				expression: term(literal("Returned village")),
			},
		});
		const replaced = stampColumnUuid(result, TARGET_UUID, undefined, current);
		expect(replaced).toMatchObject({
			expression: body.expression,
			searchResultCalculation: {
				expression: term(literal("Returned village")),
			},
		});
		expect(replaced).not.toHaveProperty("inlineResultProperty");
	});

	it("keeps each mapping row's identity, and so its translations, when the update omits it", async () => {
		const before = fixtureWithMapping();
		const units = mappingOf(before).mapping.map((row) =>
			caseMappingTextUnit(SIBLING_UUID, row, "mapping"),
		);
		const h = makeCaseListFixture(before);
		const result = await h.runTool(updateCaseListColumnTool, {
			moduleUuid: MOD_A,
			columnUuid: SIBLING_UUID,
			column: {
				kind: "id-mapping",
				field: "phone",
				header: "Phone",
				mapping: [
					{ value: "home", label: "Home" },
					{ value: "work", label: "Work" },
					{ value: "cell", label: "Cell" },
				],
			},
		});
		if ("error" in result.result) throw new Error(result.result.error);
		const rows = mappingOf(h.currentDoc()).mapping;
		expect(rows[0]?.uuid).toBe(ROW);
		expect(rows[1]?.uuid).toBeUndefined();
		expect(
			rows
				.slice(0, 2)
				.map((row) => caseMappingTextUnit(SIBLING_UUID, row, "mapping")),
		).toEqual(units);
		// A row with a new comparison is a new row with its own identity.
		expect(rows[2]?.uuid).toBeDefined();
		expect(rows[2]?.uuid).not.toBe(ROW);
	});

	it("carries a row's translation and each view's own wording to the unit a new value moves it to", async () => {
		// A row saved before rows carried identities is keyed by its value, so a new value moves
		// its label to another unit; the row is the same row, and so are its words in every
		// language, as the Builder's column editor keeps them (`mappingRowTranslationCarry`).
		const base = appliedBatch(settledCopyOf(fixtureWithMapping()), [
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
		]).doc;
		const work = mappingOf(base).mapping[1];
		const from = caseMappingTextUnit(SIBLING_UUID, work ?? {}, "mapping");
		const unit = collectTranslationUnits(base).find((one) => one.id === from);
		if (unit === undefined) throw new Error("The row's label has no unit.");
		const entry = (value: string) => ({
			value,
			sourceFingerprint: unit.sourceFingerprint,
			origin: "human" as const,
			review: "reviewed" as const,
			translatedFrom: "eng",
		});
		const view = (id: string) =>
			generatedWordingId(SIBLING_UUID, "caseRows", id);
		const doc = appliedBatch(base, [
			{
				kind: "setTranslation",
				language: "spa",
				unitId: from,
				entry: entry("Trabajo"),
			},
			{
				kind: "setTranslation",
				language: "spa",
				unitId: view(from),
				entry: entry("Oficina"),
			},
		]).doc;
		const h = makeCaseListFixture(doc);
		const result = await h.runTool(updateCaseListColumnTool, {
			moduleUuid: MOD_A,
			columnUuid: SIBLING_UUID,
			column: {
				kind: "id-mapping",
				field: "phone",
				header: "Phone",
				mapping: [
					{ value: "home", label: "Home" },
					{ value: "office", label: "Work" },
				],
			},
		});
		if ("error" in result.result) throw new Error(result.result.error);
		const after = h.currentDoc();
		const moved = mappingOf(after).mapping[1];
		const to = caseMappingTextUnit(SIBLING_UUID, moved ?? {}, "mapping");
		expect(to).not.toBe(from);
		const spanish = after.localization?.translations.spa ?? {};
		expect(spanish[to]?.value).toBe("Trabajo");
		expect(spanish[view(to)]?.value).toBe("Oficina");
		expect(spanish[from]).toBeUndefined();
		expect(spanish[view(from)]).toBeUndefined();
	});

	// A row's words that no longer match its source move with it as the draft they are, out of
	// date against the row's new text, as an edit in place leaves them; the move never refuses
	// the edit itself.
	for (const { name, staleBefore, next } of [
		{
			name: "a new value and label",
			staleBefore: false,
			next: { value: "office", label: "Office" },
		},
		{
			name: "a new value over a translation already out of date",
			staleBefore: true,
			next: { value: "office", label: "Work" },
		},
	])
		it(`commits ${name}, carrying the row's words as an out-of-date draft`, async () => {
			const base = appliedBatch(settledCopyOf(fixtureWithMapping()), [
				{
					kind: "addLanguage",
					language: { language: "spa" },
					wireCode: "es",
				},
			]).doc;
			const work = mappingOf(base).mapping[1];
			const from = caseMappingTextUnit(SIBLING_UUID, work ?? {}, "mapping");
			const unit = collectTranslationUnits(base).find((one) => one.id === from);
			if (unit === undefined) throw new Error("The row's label has no unit.");
			const fingerprint = staleBefore
				? translationSourceFingerprint(unit.valueKind, "Job")
				: unit.sourceFingerprint;
			const view = (id: string) =>
				generatedWordingId(SIBLING_UUID, "caseRows", id);
			const doc = produce(base, (draft) => {
				const spanish = draft.localization?.translations.spa;
				if (spanish === undefined) throw new Error("Spanish has no entries.");
				for (const [unitId, value] of [
					[from, "Trabajo"],
					[view(from), "Oficina"],
				] as const)
					spanish[unitId] = {
						value,
						sourceFingerprint: fingerprint,
						origin: "human",
						review: "reviewed",
						translatedFrom: "eng",
					};
			});
			const h = makeCaseListFixture(doc);
			const result = await h.runTool(updateCaseListColumnTool, {
				moduleUuid: MOD_A,
				columnUuid: SIBLING_UUID,
				column: {
					kind: "id-mapping",
					field: "phone",
					header: "Phone",
					mapping: [{ value: "home", label: "Home" }, next],
				},
			});
			if ("error" in result.result) throw new Error(result.result.error);
			const after = h.currentDoc();
			const moved = mappingOf(after).mapping[1];
			expect(moved).toMatchObject(next);
			const to = caseMappingTextUnit(SIBLING_UUID, moved ?? {}, "mapping");
			const spanish = after.localization?.translations.spa ?? {};
			expect(spanish[to]).toMatchObject({
				value: "Trabajo",
				sourceFingerprint: fingerprint,
			});
			expect(spanish[view(to)]?.value).toBe("Oficina");
			expect(spanish[from]).toBeUndefined();
			const toUnit = collectTranslationUnits(after).find(
				(one) => one.id === to,
			);
			if (toUnit === undefined) throw new Error("The moved row has no unit.");
			expect(toUnit.sourceFingerprint).not.toBe(fingerprint);
		});

	it("replaces the column body in place and preserves the existing uuid", async () => {
		const h = makeCaseListFixture(fixtureWithColumn());

		await h.runTool(updateCaseListColumnTool, {
			moduleUuid: MOD_A,
			columnUuid: TARGET_UUID,
			column: {
				kind: "date",
				field: "dob",
				header: "DOB",
				pattern: "%Y-%m-%d",
			},
		});

		const cols = h.currentDoc().modules[MOD_A]?.caseListConfig?.columns ?? [];
		expect(cols).toHaveLength(2);
		const updated = cols[0];
		expect(updated?.uuid).toBe(TARGET_UUID);
		expect(updated?.kind).toBe("date");
		if (updated?.kind === "date") {
			expect(updated.field).toBe("dob");
			expect(updated.header).toBe("DOB");
			expect(updated.pattern).toBe("%Y-%m-%d");
		}
	});

	it("stores the comparison a replacement's rule is sent with", async () => {
		const h = makeCaseListFixture(fixtureWithColumn());
		const result = await h.runTool(updateCaseListColumnTool, {
			moduleUuid: MOD_A,
			columnUuid: SIBLING_UUID,
			column: {
				kind: "plain",
				field: "phone",
				header: "Phone",
				sort: { direction: "asc", priority: 0, comparator: "decimal" },
			},
		});
		if ("error" in result.result) throw new Error(result.result.error);
		expect(
			h.currentDoc().modules[MOD_A]?.caseListConfig?.columns[1]?.sort,
		).toEqual({ direction: "asc", priority: 0, comparator: "decimal" });
	});

	it("leaves sibling columns untouched", async () => {
		const doc = fixtureWithColumn();
		const sibling = doc.modules[MOD_A]?.caseListConfig?.columns[1];
		const h = makeCaseListFixture(doc);

		await h.runTool(updateCaseListColumnTool, {
			moduleUuid: MOD_A,
			columnUuid: TARGET_UUID,
			column: {
				kind: "date",
				field: "dob",
				header: "DOB",
				pattern: "%Y-%m-%d",
			},
		});

		const cols = h.currentDoc().modules[MOD_A]?.caseListConfig?.columns ?? [];
		expect(cols[1]).toEqual(sibling);
	});

	it("emits a dedicated visibility delta when the replacement hides a surface", async () => {
		const h = makeCaseListFixture(fixtureWithColumn());

		const result = await h.runTool(updateCaseListColumnTool, {
			moduleUuid: MOD_A,
			columnUuid: TARGET_UUID,
			column: {
				kind: "plain",
				field: "case_name",
				header: "Patient",
				visibleInList: false,
			},
		});

		expect(result.mutations).toHaveLength(1);
		expect(result.mutations[0]).toEqual(
			expect.objectContaining({
				kind: "updateColumn",
				moduleUuid: MOD_A,
				uuid: TARGET_UUID,
				visibilityPatch: { surface: "list", visible: false },
			}),
		);
		expect(result.mutations[0]).not.toHaveProperty("preserveVisibility");
		expect(
			h.currentDoc().modules[MOD_A]?.caseListConfig?.columns[0]?.visibleInList,
		).toBe(false);
	});

	it("restores a surface by clearing its optional false flag", async () => {
		const doc = fixtureWithColumn();
		const target = doc.modules[MOD_A]?.caseListConfig?.columns[0];
		if (!target) throw new Error("fixture target missing");
		target.visibleInList = false;
		const h = makeCaseListFixture(doc);

		const result = await h.runTool(updateCaseListColumnTool, {
			moduleUuid: MOD_A,
			columnUuid: TARGET_UUID,
			column: {
				kind: "plain",
				field: "case_name",
				header: "Patient",
			},
		});

		expect(result.mutations).toHaveLength(1);
		expect(result.mutations[0]).toEqual(
			expect.objectContaining({
				kind: "updateColumn",
				visibilityPatch: { surface: "list", visible: true },
			}),
		);
		expect(
			h.currentDoc().modules[MOD_A]?.caseListConfig?.columns[0]?.visibleInList,
		).toBeUndefined();
	});

	it("surfaces the touched uuid in the structured result", async () => {
		const h = makeCaseListFixture(fixtureWithColumn());
		const result = await h.runTool(updateCaseListColumnTool, {
			moduleUuid: MOD_A,
			columnUuid: TARGET_UUID,
			column: { kind: "phone", field: "phone", header: "Phone" },
		});
		if ("error" in result.result) {
			throw new Error(`unexpected error: ${result.result.error}`);
		}
		expect(result.result.uuid).toBe(TARGET_UUID);
	});

	it("returns the canonical UUID-address error for an unknown module", async () => {
		const h = makeCaseListFixture(fixtureWithColumn());
		const result = await h.runTool(updateCaseListColumnTool, {
			moduleUuid: testUuid("unknown-module"),
			columnUuid: TARGET_UUID,
			column: { kind: "phone", field: "phone", header: "Phone" },
		});

		expect(result.mutations).toEqual([]);
		if (!("error" in result.result)) {
			throw new Error("expected error result");
		}
		expect(result.result.error).toContain("No module with UUID");
	});

	it("returns an Elm-style error when the column uuid is unknown", async () => {
		const h = makeCaseListFixture(fixtureWithColumn());
		const unknown = testUuid("dddddddd-dddd-dddd-dddd-dddddddddddd");
		const result = await h.runTool(updateCaseListColumnTool, {
			moduleUuid: MOD_A,
			columnUuid: unknown,
			column: { kind: "phone", field: "phone", header: "Phone" },
		});

		expect(result.mutations).toEqual([]);
		if (!("error" in result.result)) {
			throw new Error("expected error result");
		}
		expect(result.result.error).toContain(String(unknown));
		expect(result.result.error).toContain("Found no entry with that uuid");
	});

	describe("a column that is not on the list", () => {
		const offTheList = {
			kind: "plain",
			field: "case_name",
			header: "Patient",
			notOnList: true,
		} as const;

		it("writes visibleInList false with notOnList", async () => {
			const h = makeCaseListFixture(fixtureWithColumn());
			const result = await h.runTool(updateCaseListColumnTool, {
				moduleUuid: MOD_A,
				columnUuid: TARGET_UUID,
				column: offTheList,
			});
			expect(result.result).not.toHaveProperty("error");
			expect(result.mutations).toEqual([
				expect.objectContaining({
					kind: "updateColumn",
					uuid: TARGET_UUID,
					visibilityPatch: {
						surface: "list",
						visible: false,
						notOnList: true,
					},
				}),
			]);
			expect(
				h.currentDoc().modules[MOD_A]?.caseListConfig?.columns[0],
			).toMatchObject({ visibleInList: false, notOnList: true });
		});

		it("puts the column back on the list, hidden, when the replacement leaves notOnList out", async () => {
			const h = makeCaseListFixture(fixtureWithColumn());
			await h.runTool(updateCaseListColumnTool, {
				moduleUuid: MOD_A,
				columnUuid: TARGET_UUID,
				column: offTheList,
			});
			await h.runTool(updateCaseListColumnTool, {
				moduleUuid: MOD_A,
				columnUuid: TARGET_UUID,
				column: {
					kind: "plain",
					field: "case_name",
					header: "Patient",
					visibleInList: false,
				},
			});
			const column = h.currentDoc().modules[MOD_A]?.caseListConfig?.columns[0];
			expect(column?.visibleInList).toBe(false);
			expect(column).not.toHaveProperty("notOnList");
		});

		it("returns a hidden tile field to the list when the replacement omits notOnList", async () => {
			const doc = fixtureWithColumn();
			const config = doc.modules[MOD_A].caseListConfig;
			if (!config) throw new Error("Missing case list");
			config.tile = {};
			config.columns[1].tile = tileCell(0, 0, 12, 1);
			config.columns[0] = plainColumn(TARGET_UUID, "case_name", "Patient", {
				visibleInList: false,
				visibleInDetail: false,
				notOnList: true,
			});
			const h = makeCaseListFixture(doc);
			const update = await h.runTool(updateCaseListColumnTool, {
				moduleUuid: MOD_A,
				columnUuid: TARGET_UUID,
				column: {
					kind: "plain",
					field: "case_name",
					header: "Patient name",
					visibleInList: false,
					visibleInDetail: false,
				},
			});
			expect(update.result).toMatchObject({ ok: true });
			const rows = await h.runTool(setCaseListTileTool, {
				moduleUuid: MOD_A,
				tile: null,
			});
			expect(rows.result).toMatchObject({ layout: "rows" });
			const list = h.currentDoc().modules[MOD_A].caseListConfig;
			if (!list) throw new Error("Missing case list");
			expect(list.columns[0].header).toBe("Patient name");
			expect(shortColumnDisplay(list, list.columns[0])).toBe("hidden");
		});

		function findingsRemovingOnlyTheTile(doc: BlueprintDoc) {
			const result = mutationCommitVerdict(
				doc,
				[{ kind: "setCaseListMeta", uuid: MOD_A, patch: { tile: null } }],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			return result.ok ? [] : result.findings;
		}

		it("keeps a hidden tile field with a non-native name in Details as choice labels when switching to rows", async () => {
			const doc = fixtureWithColumn();
			const config = doc.modules[MOD_A].caseListConfig;
			if (!config || !doc.caseTypes) throw new Error("Missing patient list");
			const field = "aΩprobe";
			doc.caseTypes[0].properties.push({
				name: field,
				label: proseText("Area"),
				data_type: "single_select",
				options: [{ value: "north", label: proseText("North") }],
			});
			config.tile = {};
			config.columns[1].tile = tileCell(0, 0, 12, 1);
			const area = plainColumn(TARGET_UUID, field, "Area", {
				visibleInList: false,
			});
			config.columns[0] = area;
			const h = makeCaseListFixture(doc);
			// Details displays labels, but a hidden search field uses the raw name.
			expect(findingsRemovingOnlyTheTile(h.currentDoc())).toMatchObject([
				{
					code: "CASE_LIST_COLUMN_RELATION_INVALID",
					details: { columnUuid: TARGET_UUID, reason: "property-name" },
				},
			]);
			const rows = await h.runTool(setCaseListTileTool, {
				moduleUuid: MOD_A,
				tile: null,
			});
			expect(rows.result).toMatchObject({ layout: "rows" });
			const list = h.currentDoc().modules[MOD_A].caseListConfig;
			if (!list) throw new Error("Missing patient list");
			expect(list.columns[0]).toEqual({ ...area, notOnList: true });
			expect(shortColumnDisplay(list, list.columns[0])).toBe("absent");
		});

		function withVisitPhone(phone: Extract<Column, { kind: "plain" }>) {
			const doc = makeCaseListDoc();
			doc.caseTypes?.push({
				name: "visit",
				properties: [{ name: phone.field, label: proseText("Phone") }],
			});
			const detailsOnly = { visibleInList: false, notOnList: true } as const;
			const visit = plainColumn(
				testUuid("visit"),
				"case_name",
				"Visit",
				detailsOnly,
			);
			doc.modules[MOD_A].caseListConfig = resolveCaseListConfig({
				tile: {},
				searchInputs: [],
				columns: [
					plainColumn(SIBLING_UUID, "case_name", "Patient", {
						tile: tileCell(0, 0, 12, 1),
					}),
					visit,
					phone,
				],
				detailTabs: [
					{
						uuid: testUuid("summary"),
						title: "Summary",
						startColumnUuid: SIBLING_UUID,
					},
					{
						uuid: testUuid("visits"),
						title: "Visits",
						startColumnUuid: visit.uuid,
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
				],
			});
			return makeCaseListFixture(doc);
		}

		it("keeps a hidden tile field found only on Visits out of list search when switching to rows", async () => {
			const h = withVisitPhone(
				plainColumn(TARGET_UUID, "visit_phone", "Phone", {
					visibleInList: false,
				}),
			);
			// Removing the tile alone would add a hidden read on the patient.
			expect(findingsRemovingOnlyTheTile(h.currentDoc())).toMatchObject([
				{
					code: "CASE_LIST_COLUMN_UNKNOWN_FIELD",
					details: {
						caseType: "patient",
						field: "visit_phone",
						columnUuid: TARGET_UUID,
					},
				},
			]);
			const rows = await h.runTool(setCaseListTileTool, {
				moduleUuid: MOD_A,
				tile: null,
			});
			expect(rows.result).toMatchObject({ layout: "rows" });
			const saved = h.currentDoc();
			const menu = saved.modules[MOD_A];
			const list = menu.caseListConfig;
			if (!list) throw new Error("Missing case list");
			const phone = list.columns[2];
			expect(phone).toMatchObject({ uuid: TARGET_UUID, notOnList: true });
			expect(phone.visibleInDetail).not.toBe(false);
			expect(shortColumnDisplay(list, phone)).toBe("absent");
			expect(detailColumnCaseType(saved, menu, phone, menu.caseType)).toBe(
				"visit",
			);
		});

		it("keeps a hidden tile field on its records tab and refuses a conflicting list change", async () => {
			// Both records have a phone, so a silent transfer would still validate.
			const h = withVisitPhone(
				plainColumn(TARGET_UUID, "phone", "Phone", {
					visibleInList: false,
					notOnList: true,
				}),
			);
			const replace = (visibility: {
				visibleInDetail: boolean;
				notOnList?: true;
			}) =>
				h.runTool(updateCaseListColumnTool, {
					moduleUuid: MOD_A,
					columnUuid: TARGET_UUID,
					column: {
						kind: "plain",
						field: "phone",
						header: "Contact",
						visibleInList: false,
						...visibility,
					},
				});
			function expectVisit(visible: boolean) {
				const saved = h.currentDoc();
				const menu = saved.modules[MOD_A];
				const column = menu.caseListConfig?.columns[2];
				if (!column) throw new Error("Missing phone");
				expect(column.visibleInDetail !== false).toBe(visible);
				expect(column.notOnList).toBe(true);
				expect(detailColumnCaseType(saved, menu, column, menu.caseType)).toBe(
					"visit",
				);
			}
			const conflict = await replace({ visibleInDetail: false });
			expect(conflict.mutations).toEqual([]);
			expect(conflict.result).toEqual({
				error: expect.stringContaining("notOnList"),
			});
			const hide = await replace({ visibleInDetail: false, notOnList: true });
			expect(hide.result).toMatchObject({ ok: true });
			expectVisit(false);
			const transfer = await replace({ visibleInDetail: false });
			expect(transfer.mutations).toEqual([]);
			expect(transfer.result).toEqual({
				error: expect.stringMatching(/different case|change which case/i),
			});
			const reveal = await replace({ visibleInDetail: true, notOnList: true });
			expect(reveal.result).toMatchObject({ ok: true });
			expectVisit(true);
		});

		it("refuses notOnList beside visibleInList true, or beside a sort, before staging", async () => {
			const h = makeCaseListFixture(fixtureWithColumn());
			const shown = await h.runTool(updateCaseListColumnTool, {
				moduleUuid: MOD_A,
				columnUuid: TARGET_UUID,
				column: { ...offTheList, visibleInList: true },
			});
			expect(shown.mutations).toEqual([]);
			expect(shown.result).toEqual({
				error:
					"A column can't be shown on Results and off the list at once. Leave out notOnList to show it, or leave out visibleInList to keep it off the list.",
			});
			const sorted = await h.runTool(updateCaseListColumnTool, {
				moduleUuid: MOD_A,
				columnUuid: TARGET_UUID,
				column: { ...offTheList, sort: { direction: "desc", priority: 0 } },
			});
			expect(sorted.mutations).toEqual([]);
			expect(sorted.result).toEqual({
				error: `The "Patient" column isn't on the list, so the list can't sort by it. You can remove its sort rule, or keep the column on the list as a hidden one, which the list's search then matches.`,
			});
		});
	});
});
