/**
 * `NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN`: a submenu whose entries carry
 * the grouped root's group of parents, where no menu on the way asks for the
 * root's case. Every scenario of `groupedRootChildFixture.ts` is one boundary
 * `TileGroupingRuntimeTest` opens in Core, so the rule is held to exactly the
 * scenarios Core cannot open. Each edit that makes the shape is then held at
 * the commit gate (`mutationCommitVerdict`) beside the neighbour it admits.
 */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { Mutation } from "@/lib/doc/types";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import { type BlueprintDoc, proseText, type Uuid } from "@/lib/domain";
import {
	groupedRootChildFixture,
	groupedRootChildRefused,
	groupedRootChildScenarios,
} from "../../../__tests__/groupedRootChildFixture";
import { runValidation } from "../../runner";

const CODE = "NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN";

function codes(doc: BlueprintDoc): string[] {
	return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(
		(finding) => finding.code,
	);
}

function refusedCodes(doc: BlueprintDoc, mutations: Mutation[]): string[] {
	const verdict = mutationCommitVerdict(
		doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	return verdict.ok ? [] : verdict.findings.map((finding) => finding.code);
}

function parts(doc: BlueprintDoc) {
	const [root, child] = doc.moduleOrder;
	const [first, second] = doc.formOrder[root];
	return { root, child, first, second };
}

describe("a submenu under a grouped root menu", () => {
	for (const scenario of groupedRootChildScenarios) {
		const refused = groupedRootChildRefused.has(scenario);
		it(`${refused ? "refuses" : "admits"} ${scenario}, as Core ${refused ? "cannot open" : "opens"} it`, () => {
			expect(codes(groupedRootChildFixture(scenario))).toEqual(
				refused ? [CODE] : [],
			);
		});
	}

	it("names the submenu, the root and the form that keeps the root forms first", () => {
		const doc = groupedRootChildFixture("two-forms");
		const { child, root, second } = parts(doc);
		const [finding] = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
		expect(finding?.location.moduleUuid).toBe(child);
		expect(finding?.details).toMatchObject({
			rootModuleUuid: root,
			openerFormUuid: second,
			caseType: "visit",
		});
		expect(finding?.message).toContain(
			'"Households" is under "Visits", whose case list groups its cases and whose first form "Record visit" opens a chosen "visit" case.',
		);
		expect(finding && userFacingError(finding)).toBe(
			'"Households" can\'t open under "Visits". The case list in "Visits" groups its cases and the first form there opens a chosen "visit" case, so "Households" reads that case\'s group, but "Visits" shows its forms before a case is chosen, because "New visit" opens without one. Move "New visit" to another menu or first in "Visits", stop grouping the cases in "Visits", or move "Households" out from under "Visits".',
		);
	});
});

describe("the edits that make the shape, at the commit gate", () => {
	it("refuses moving the submenu under the root, and admits it under a root that asks for its case", () => {
		for (const [scenario, expected] of [
			["two-forms", [CODE]],
			["one-form", []],
		] as const) {
			const doc = groupedRootChildFixture(scenario);
			const { child, root } = parts(doc);
			delete doc.modules[child].parentModuleUuid;
			expect(codes(doc)).toEqual([]);
			expect(
				refusedCodes(doc, [
					{
						kind: "moveModule",
						uuid: child,
						parentModuleUuid: root,
						after: null,
					},
				]),
			).toEqual(expected);
		}
	});

	it("refuses grouping the root's cases, and admits it with a submenu of the root's own type", () => {
		for (const [scenario, expected] of [
			["two-forms", [CODE]],
			["same-type-child", []],
		] as const) {
			const doc = groupedRootChildFixture(scenario);
			const { root } = parts(doc);
			const tile = doc.modules[root].caseListConfig?.tile;
			if (tile?.grouping === undefined) throw new Error("expected grouping");
			const { grouping, ...ungrouped } = tile;
			const config = doc.modules[root].caseListConfig;
			if (config === undefined) throw new Error("expected a case list");
			doc.modules[root] = {
				...doc.modules[root],
				caseListConfig: { ...config, tile: ungrouped },
			};
			expect(codes(doc)).toEqual([]);
			expect(
				refusedCodes(doc, [
					{
						kind: "setCaseListMeta",
						uuid: root,
						patch: { tile: { ...ungrouped, grouping } },
					},
				]),
			).toEqual(expected);
		}
	});

	it("refuses putting the follow-up before the registration, and admits putting the registration first", () => {
		const before = groupedRootChildFixture("registration-first");
		const { root, second: followUp } = parts(before);
		expect(
			refusedCodes(before, [
				{ kind: "moveForm", uuid: followUp, toModuleUuid: root, after: null },
			]),
		).toEqual([CODE]);
		const after = groupedRootChildFixture("two-forms");
		const { second: registration } = parts(after);
		expect(
			refusedCodes(after, [
				{
					kind: "moveForm",
					uuid: registration,
					toModuleUuid: parts(after).root,
					after: null,
				},
			]),
		).toEqual([]);
	});

	it("refuses adding a survey after the follow-up, and admits it added first", () => {
		const doc = groupedRootChildFixture("one-form");
		const { root, first } = parts(doc);
		const add = (after: Uuid | null): Mutation[] => [
			{
				kind: "addForm",
				moduleUuid: root,
				form: {
					uuid: testUuid("grouped-root-survey"),
					id: "quick_note",
					name: "Quick note",
					type: "survey",
				},
				after,
			},
			{
				kind: "addField",
				parentUuid: testUuid("grouped-root-survey"),
				field: {
					uuid: testUuid("grouped-root-survey-note"),
					id: "note",
					kind: "text",
					label: proseText("Note"),
				},
			},
		];
		expect(refusedCodes(doc, add(first))).toEqual([CODE]);
		expect(refusedCodes(doc, add(null))).toEqual([]);
	});
});
