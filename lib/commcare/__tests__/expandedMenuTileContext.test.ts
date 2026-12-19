/**
 * Contract: another menu's tile expanded above a menu's forms keeps that menu's own tile
 * persisting whether or not its switch is stored, because the wire switches the menu's
 * persistence on beside every such tile and HQ's build falls back to its own tile and Details
 * (`entries.py::get_detail_persistent_attr`, `get_detail_inline_attr`). So the author's choice
 * stores no switch there (`formContextPatch`), the inline Details fall back to the menu's own
 * (`resolveCaseFormContext`), and removing the source menu's tile keeps the menu's own tile above
 * its forms (`retireCaseFormContextTile`). The plausible failures: a document Nova exports
 * validly reads back without the switch and is refused for expandable context with no Details,
 * and removing the source's tile drops the context the worker had.
 */

import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { caseListConfig } from "@/lib/__tests__/docHelpers";
import { tileFixture } from "@/lib/commcare/__tests__/tileFixture";
import { runValidation } from "@/lib/commcare/validator/runner";
import { retireCaseFormContextTile } from "@/lib/doc/caseFormContextMutations";
import { columnSnapshotMutations } from "@/lib/doc/caseListColumnMutations";
import {
	columnExpressionOptions,
	mutationCommitVerdict,
} from "@/lib/doc/commitVerdicts";
import { columnSearchPlacement } from "@/lib/doc/hooks/useEntity";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import {
	formContextPatch,
	resolveCaseFormContext,
} from "@/lib/domain/caseFormContext";
import {
	ancestorPath,
	count,
	input,
	literal,
	prop,
	relationStep,
	slotContext,
	term,
} from "@/lib/domain/expression";
import { calculatedColumn, simpleSearchInputDef } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";

/** The fixture's menu that shows another menu's tile expanded above its forms, with no fallback
 *  line, and that source menu. */
function expandedMenuTile(sourceShowsNoDetail: boolean) {
	const doc = produce(tileFixture("persistent-external"), (draft) => {
		const context = Object.values(draft.modules).find(
			(module) => module.caseListConfig?.contextAboveForm?.kind === "menu-tile",
		)?.caseListConfig?.contextAboveForm;
		if (context?.kind !== "menu-tile")
			throw new Error("The fixture shows another menu's tile above forms.");
		delete context.expression;
		if (sourceShowsNoDetail)
			for (const column of draft.modules[context.moduleUuid]?.caseListConfig
				?.columns ?? [])
				column.visibleInDetail = false;
	});
	const menu = Object.values(doc.modules).find(
		(module) => module.caseListConfig?.contextAboveForm?.kind === "menu-tile",
	);
	const context = menu?.caseListConfig?.contextAboveForm;
	if (menu === undefined || context?.kind !== "menu-tile")
		throw new Error("The fixture shows another menu's tile above forms.");
	return { doc, menu: menu.uuid, source: context.moduleUuid };
}

function contextFindings(doc: BlueprintDoc) {
	return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter((error) =>
		error.code.includes("CONTEXT"),
	);
}

/** The tile itself reads ordinary case fields. Only its expansion can
 * reach the field that was calculated on Search results. */
function searchDetails(
	layout: "borrowed" | "own" | "fallback",
	value: "prompt" | "answer" | "results" | "fixed" | "row",
	search: "separate" | "inline" = "separate",
) {
	const { doc, menu, source } = expandedMenuTile(layout === "fallback");
	const prompt = testUuid("visit-prompt");
	const field = calculatedColumn(
		testUuid("visit-detail"),
		"Visit information",
		term(literal("Local visit")),
		{ notOnList: true, visibleInList: false },
	);
	if (value === "prompt")
		field.searchResultDetail = { inputUuid: prompt, prefix: "[", suffix: "]" };
	else if (value === "fixed") field.searchResultDetail = { text: "Visit" };
	else
		field.searchResultCalculation = {
			expression:
				value === "results"
					? count({ kind: "cases", source: "search-results", where: [] })
					: value === "answer"
						? term(input(prompt))
						: term(prop("visit", "case_name")),
		};
	const app = produce(doc, (draft) => {
		draft.appSettings.runsOnlyOn = "web-apps";
		const owner = draft.modules[layout === "borrowed" ? source : menu];
		const config = owner.caseListConfig;
		if (!config?.tile) throw new Error("Expected a tiled case list.");
		if (layout === "own") {
			config.tile.persistOnForms = true;
			config.contextAboveForm = { kind: "own-tile", expandDetails: true };
		}
		owner.caseSearchConfig =
			search === "inline" ? { formsReadSearch: true } : {};
		config.searchInputs.push(
			simpleSearchInputDef(prompt, "name", "Name", "text", "case_name"),
		);
		config.columns.push(field);
		config.listColumnOrder.push(field.uuid);
		config.detailColumnOrder.push(field.uuid);
	});
	return { app, menu, source, field, prompt };
}

describe("a separate Search and Details above a form", () => {
	it("keeps a saved alternative until removing Results would expose an unprovided answer", () => {
		const { app, source, field, prompt } = searchDetails(
			"borrowed",
			"row",
			"inline",
		);
		const baseline = mutationCommitVerdict(app, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!baseline.ok) throw new Error(JSON.stringify(baseline.findings));
		const placement = columnSearchPlacement(app, source, field);
		const slot = {
			entity: "module",
			uuid: source,
			slot: "case_list_column_expression",
			member: { columnUuid: field.uuid },
		} as const;
		const local = slotContext(app, slot);
		if (!local) throw new Error("Missing saved alternative.");
		const answer = term(input(prompt));
		const saved = { ...field, expression: answer };
		const check = columnExpressionOptions(
			field,
			placement,
		).candidateEditVerdict;
		expect(check?.(answer, local, undefined)).toEqual({ ok: true });
		const change = mutationCommitVerdict(
			app,
			columnSnapshotMutations(source, field, saved),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!change.ok) throw new Error(JSON.stringify(change.findings));
		const { searchResultCalculation: _result, ...active } = saved;
		expect(
			columnSearchPlacement(
				change.nextDoc,
				source,
				saved,
			).columnPlacementIssue?.(active),
		).toContain("Search");
		const restore = mutationCommitVerdict(
			change.nextDoc,
			columnSnapshotMutations(source, saved, active),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(restore).toMatchObject({
			ok: false,
			findings: expect.arrayContaining([
				expect.objectContaining({ code: "CASE_FORM_CONTEXT_INVALID" }),
			]),
		});
	});
	it.each([
		["borrowed", "prompt"],
		["own", "results"],
		["fallback", "answer"],
	] as const)("refuses %s Details reading the Search %s", (layout, value) => {
		const { app, menu } = searchDetails(layout, value);
		expect(contextFindings(app)).toMatchObject([
			{
				code: "CASE_FORM_CONTEXT_INVALID",
				location: { moduleUuid: menu },
				message: expect.stringContaining("Search"),
			},
		]);
	});

	it("allows a tile without the expansion that reads a prompt", () => {
		const { app, menu } = searchDetails("borrowed", "prompt");
		const collapsed = produce(app, (draft) => {
			const context = draft.modules[menu].caseListConfig?.contextAboveForm;
			if (context?.kind !== "menu-tile") throw new Error("Expected a tile.");
			delete context.expandDetails;
		});
		expect(contextFindings(collapsed)).toEqual([]);
	});

	it.each(["fixed", "row"] as const)(
		"allows a %s value that needs no Search instance",
		(value) => {
			expect(contextFindings(searchDetails("borrowed", value).app)).toEqual([]);
		},
	);
});

describe("an inline Search and Details above a form", () => {
	it.each(["missing", "supplied", "collapsed"] as const)(
		"checks a saved alternative needing search rows on every expansion (other borrower %s)",
		(other) => {
			const { app, menu, source, field } = searchDetails(
				"borrowed",
				"row",
				"inline",
			);
			const second = testUuid("other-borrower");
			const doc = produce(app, (draft) => {
				const visit = draft.caseTypes?.find((type) => type.name === "visit");
				if (!visit) throw new Error("Missing visit type.");
				visit.parent_type = "household";
				draft.caseTypes?.push({
					name: "household",
					properties: [
						{ name: "case_name", label: proseText("Name"), data_type: "text" },
					],
				});
				draft.modules[second] = {
					uuid: second,
					id: "directory",
					name: "Directory",
					caseType: "visit",
					caseListMenuItem: {},
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						contextAboveForm: {
							kind: "menu-tile",
							moduleUuid: source,
							...(other !== "collapsed" && { expandDetails: true as const }),
						},
					},
				};
				draft.moduleOrder.push(second);
				draft.formOrder[second] = [];
				for (const uuid of [menu, second]) {
					if (uuid === second && other !== "supplied") continue;
					const borrower = draft.modules[uuid];
					borrower.caseSearchConfig = { formsReadSearch: true };
					borrower.caseListConfig?.searchInputs.push(
						simpleSearchInputDef(
							testUuid(`query-${uuid}`),
							"visit",
							"Visit",
							"text",
							"case_name",
						),
					);
				}
			});
			const baseline = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!baseline.ok) throw new Error(JSON.stringify(baseline.findings));
			const expression = term(
				prop("visit", "case_name", ancestorPath(relationStep("parent"))),
			);
			const saved = { ...field, expression };
			const change = mutationCommitVerdict(
				doc,
				columnSnapshotMutations(source, field, saved),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!change.ok) throw new Error(JSON.stringify(change.findings));
			const { searchResultCalculation: _result, ...active } = saved;
			const placement = columnSearchPlacement(change.nextDoc, source, saved);
			const reason = placement.columnPlacementIssue?.(active);
			const restore = mutationCommitVerdict(
				change.nextDoc,
				columnSnapshotMutations(source, saved, active),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (other === "missing") {
				expect(reason).toContain("search results");
				expect(restore).toMatchObject({
					ok: false,
					findings: expect.arrayContaining([
						expect.objectContaining({
							code: "CASE_FORM_CONTEXT_INVALID",
							location: expect.objectContaining({ moduleUuid: second }),
							message: reason,
						}),
					]),
				});
			} else {
				if (!restore.ok) throw new Error(JSON.stringify(restore.findings));
				expect(reason).toBeUndefined();
			}
		},
	);

	it.each([
		["absent", "answer"],
		["differently named", "results"],
		["identically named", "answer"],
	] as const)("refuses a borrowed %s query for a Search %s", (query, value) => {
		const { app, menu } = searchDetails("borrowed", value, "inline");
		const selecting = produce(app, (draft) => {
			if (query === "absent") return;
			const chooser = draft.modules[menu];
			chooser.caseSearchConfig = { formsReadSearch: true };
			if (query === "differently named") chooser.searchResultsName = "visits";
			// Even the same request key belongs to a different prompt here.
			chooser.caseListConfig?.searchInputs.push(
				simpleSearchInputDef(
					testUuid("select-visit"),
					"name",
					"Name",
					"text",
					"case_name",
				),
			);
		});
		expect(contextFindings(selecting)).toMatchObject([
			{
				code: "CASE_FORM_CONTEXT_INVALID",
				location: { moduleUuid: menu },
				message: expect.stringContaining("Search"),
			},
		]);
	});

	it.each([
		["own", "answer"],
		["fallback", "results"],
		["borrowed", "row"],
	] as const)("allows %s Details reading the %s", (layout, value) => {
		const { app } = searchDetails(layout, value, "inline");
		expect(contextFindings(app)).toEqual([]);
	});
});

describe("another menu's tile expanded above the forms", () => {
	it("stores no switch for the menu's own tile when the author chooses it", () => {
		const { doc, menu, source } = expandedMenuTile(false);
		const config = doc.modules[menu]?.caseListConfig;
		if (config?.tile === undefined) throw new Error("The menu has a tile.");
		const patch = formContextPatch(
			{ ...config, tile: { ...config.tile, persistOnForms: true } },
			{ kind: "menu-tile", moduleUuid: source, expandDetails: true },
		);
		if ("error" in patch) throw new Error(patch.error);
		// The fixture's own tile stores no switch, so the patch gives back exactly that tile.
		expect(config.tile.persistOnForms).toBeUndefined();
		expect(patch.patch.tile).toEqual(config.tile);
	});

	it("expands the menu's own Details where the source menu shows none", () => {
		const { doc, menu } = expandedMenuTile(true);
		expect(resolveCaseFormContext(doc.modules, menu)).toEqual({
			kind: "tile",
			sourceModuleUuid: expect.any(String),
			inlineModuleUuid: menu,
		});
		expect(contextFindings(doc)).toEqual([]);
	});

	it("keeps the menu's own tile expanded above its forms when the source's tile goes", () => {
		const { doc, menu, source } = expandedMenuTile(false);
		const retired = appliedBatch(doc, [
			{
				kind: "setCaseListMeta",
				uuid: source as Uuid,
				patch: { tile: null },
			},
			...retireCaseFormContextTile(doc, source as Uuid),
		]).doc;
		const config = retired.modules[menu]?.caseListConfig;
		expect(config?.contextAboveForm).toEqual({
			kind: "own-tile",
			expandDetails: true,
		});
		expect(config?.tile?.persistOnForms).toBe(true);
		expect(resolveCaseFormContext(retired.modules, menu)).toMatchObject({
			sourceModuleUuid: menu,
			inlineModuleUuid: menu,
		});
	});
});
