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
import { editDoc } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { setModuleFormsInMenuAboveMutation } from "@/lib/doc/displayConditionMutations";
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
			caseType: "visit",
			because: '"New visit" opens without one',
			clear: 'move "New visit" to another menu',
		});
		expect(doc.forms[second]?.name).toBe("New visit");
		expect(finding?.message).toBe(
			'"Households" is under "Visits", whose case list groups its cases and whose first form "Record visit" opens a chosen "visit" case. CommCare HQ\'s build has every form of "Households" read that case\'s group, but "Visits" shows its forms before any case is chosen, because "New visit" opens without one. So "Households" can\'t open on Web Apps or Android: CommCare stops as the worker chooses "Households". You can move "New visit" to another menu, start "Visits" with a form that opens without a chosen case, stop grouping the cases of "Visits", or move "Households" out from under "Visits".',
		);
		expect(finding && userFacingError(finding)).toBe(
			'"Households" can\'t open under "Visits". The case list in "Visits" groups its cases and its first form opens a chosen "visit" case, so "Households" needs that case\'s group, but "Visits" shows its forms before any case is chosen, because "New visit" opens without one. Workers would see an error as they choose "Households". You can move "New visit" to another menu, start "Visits" with a form that opens without a chosen case, stop grouping the cases in "Visits", or move "Households" out from under "Visits".',
		);
	});

	it("names a submenu showing its forms in the root's screen, and offers it its own screen", () => {
		const doc = groupedRootChildFixture("shown-above-survey");
		const [finding] = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
		expect(finding?.details).toMatchObject({
			shownAbove: "true",
			clear: 'give "Tools" its own screen',
		});
		expect(finding?.details?.because).not.toContain("Tool note");
		expect(finding?.message).toBe(
			'"Tools" is under "Visits", whose case list groups its cases and whose first form "Record visit" opens a chosen "visit" case. CommCare HQ\'s build has every form of "Tools" read that case\'s group, but "Visits" shows its forms before any case is chosen, because "Tools" shows its forms there, which need that group first. So the forms of "Tools" can\'t open on Web Apps or Android: CommCare stops as the worker chooses one of its forms in "Visits". You can give "Tools" its own screen, start "Visits" with a form that opens without a chosen case, stop grouping the cases of "Visits", or move "Tools" out from under "Visits".',
		);
		expect(finding && userFacingError(finding)).toBe(
			'The forms of "Tools" can\'t open under "Visits". The case list in "Visits" groups its cases and its first form opens a chosen "visit" case, so "Tools" needs that case\'s group, but "Visits" shows its forms before any case is chosen, because "Tools" shows its forms there, which need that group first. Workers would see an error as they choose one of its forms in "Visits". You can give "Tools" its own screen, start "Visits" with a form that opens without a chosen case, stop grouping the cases in "Visits", or move "Tools" out from under "Visits".',
		);
	});

	it("speaks of the chosen cases where the root's list chooses several", () => {
		const [finding] = runValidation(
			groupedRootChildFixture("several-two-forms"),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(finding && userFacingError(finding)).toBe(
			'"Households" can\'t open under "Visits". The case list in "Visits" groups its cases and its first form opens chosen "visit" cases, so "Households" needs those cases\' group, but "Visits" shows its forms before any case is chosen, because "New visit" opens without one. Workers would see an error as they choose "Households". You can move "New visit" to another menu, start "Visits" with a form that opens without a chosen case, stop grouping the cases in "Visits", or move "Households" out from under "Visits".',
		);
	});

	it("leaves a menu shown in the root's screen that the projection cannot build to its own finding", () => {
		const built = groupedRootChildFixture("two-forms");
		const { root, child } = parts(built);
		const [childForm] = built.formOrder[child];
		const sibling = testUuid("grouped-root-bad-sibling");
		const form = testUuid("grouped-root-bad-sibling-form");
		const doc = editDoc(built, (doc) => {
			doc.modules[sibling] = {
				...doc.modules[child],
				uuid: sibling,
				id: "bad_sibling",
				name: "Bad sibling",
				caseType: "bad type",
				parentModuleUuid: root,
				formsInMenuAbove: true,
			};
			doc.moduleOrder.push(sibling);
			doc.forms[form] = {
				...doc.forms[childForm],
				uuid: form,
				id: "bad_check",
				name: "Bad check",
			};
			doc.formOrder[sibling] = [form];
			doc.fieldOrder[form] = [];
		});
		// The walk for "Households" reads every entry of the root's screen,
		// "Bad sibling"'s form among them, which the projection cannot build.
		expect(codes(doc)).toContain("INVALID_CASE_TYPE_FORMAT");
	});
});

describe("the edits that make the shape, at the commit gate", () => {
	it("refuses moving the submenu under the root, and admits it under a root that asks for its case", () => {
		for (const [scenario, expected] of [
			["two-forms", [CODE]],
			["one-form", []],
		] as const) {
			const built = groupedRootChildFixture(scenario);
			const { child, root } = parts(built);
			const doc = editDoc(built, (doc) => {
				delete doc.modules[child].parentModuleUuid;
			});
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
			const built = groupedRootChildFixture(scenario);
			const { root } = parts(built);
			const tile = built.modules[root].caseListConfig?.tile;
			if (tile?.grouping === undefined) throw new Error("expected grouping");
			const { grouping, ...ungrouped } = tile;
			const config = built.modules[root].caseListConfig;
			if (config === undefined) throw new Error("expected a case list");
			const doc = editDoc(built, (doc) => {
				doc.modules[root] = {
					...doc.modules[root],
					caseListConfig: { ...config, tile: ungrouped },
				};
			});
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

	it("refuses showing a submenu's forms in the root's screen, and admits giving it its own screen again", () => {
		const own = groupedRootChildFixture("one-form");
		const { child } = parts(own);
		expect(
			refusedCodes(own, [setModuleFormsInMenuAboveMutation(child, true)]),
		).toEqual([CODE]);
		const shown = groupedRootChildFixture("shown-above");
		expect(
			refusedCodes(shown, [
				setModuleFormsInMenuAboveMutation(parts(shown).child, false),
			]),
		).toEqual([]);
	});

	it("refuses grouping a root that chooses several cases beside a registration, and admits several cases chosen in a root of one follow-up", () => {
		const grouped = groupedRootChildFixture("several-two-forms");
		const { root } = parts(grouped);
		const config = grouped.modules[root].caseListConfig;
		const tile = config?.tile;
		if (config === undefined || tile?.grouping === undefined)
			throw new Error("expected a grouped list");
		const { grouping, ...ungrouped } = tile;
		const beside = editDoc(grouped, (doc) => {
			doc.modules[root] = {
				...doc.modules[root],
				caseListConfig: { ...config, tile: ungrouped },
			};
		});
		expect(codes(beside)).toEqual([]);
		expect(
			refusedCodes(beside, [
				{
					kind: "setCaseListMeta",
					uuid: root,
					patch: { tile: { ...ungrouped, grouping } },
				},
			]),
		).toEqual([CODE]);
		const alone = groupedRootChildFixture("one-form");
		expect(
			refusedCodes(alone, [
				{
					kind: "setCaseListMeta",
					uuid: parts(alone).root,
					patch: { selection: { kind: "multiple", maximum: 10 } },
				},
			]),
			// A platform declaration may refuse several cases on its own; this
			// rule does not.
		).not.toContain(CODE);
	});
});
