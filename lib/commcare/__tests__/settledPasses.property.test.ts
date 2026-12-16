/**
 * A whole-document pass (the validator run, the emission plan, the HQ JSON
 * with every form's source) reads structural answers the table of answers
 * keeps for settled documents and parts (`lib/domain/answers.ts`): which menus
 * list a form, what each menu
 * screen lists, the case types the modules name, the emission plan. Over the
 * documents the oracle corpora draw, a settled copy must give every answer an
 * open copy gives, and a draft written between two questions must get the
 * draft's answers, never the settled document's it was made from.
 *
 * The open and the settled copy are each a `structuredClone` of the draw, so
 * freezing is the one difference between them. The membership oracle is the
 * scan each fast path replaced (`structuralScans.ts`). An open copy or a
 * draft handed to a pass that takes a settled document is what the compiler
 * cannot rule out at run time, so it reaches the pass through
 * `mistypedAsSettled`, and the pass's own runtime check must keep it from
 * taking a remembered answer.
 */
import * as fc from "fast-check";
import { current, freeze, produce } from "immer";
import { describe, expect, it } from "vitest";
import { mistypedAsSettled } from "@/lib/__tests__/mistypedAsSettled";
import { emissionPlan } from "@/lib/commcare/emissionPlan";
import { expandDoc } from "@/lib/commcare/expander";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	expectScreensAgree,
	scan,
} from "@/lib/domain/__tests__/structuralScans";
import { caseSlotFacts } from "@/lib/domain/basicCaseSlots";
import type { BlueprintDoc, BlueprintDocShape } from "@/lib/domain/blueprint";
import {
	firstModuleListingForm,
	firstOrderedModuleListingForm,
	firstSortedModuleListingForm,
	modulesListingForm,
} from "@/lib/domain/formMembership";
import { operationCaseType, orderedCaseOperations } from "@/lib/domain/forms";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { settledCopyOf } from "@/lib/domain/settled";
import type { Uuid } from "@/lib/domain/uuid";
import { advancedDocArbitrary } from "./advancedDocArbitrary";
import { manifestFor } from "./compilerEvidence";
import { menuScreenDocArbitrary } from "./menuScreenDocArbitrary";
import { suiteDocArbitrary } from "./suiteDocArbitrary";
import { blueprintDocArbitrary } from "./xformDocArbitrary";

function outcome<T>(run: () => T): { value: T } | { threw: string } {
	try {
		return { value: run() };
	} catch (error) {
		return { threw: error instanceof Error ? error.message : String(error) };
	}
}

/** A settled copy of `doc` that shares no part with it, so nothing is
 *  remembered for it yet. */
function freshCopy(doc: BlueprintDoc): BlueprintDoc {
	return settledCopyOf(freeze(structuredClone(doc), true));
}

/** The plan with its maps as plain entries, for comparison. */
function planOf(doc: BlueprintDoc) {
	const plan = emissionPlan(doc);
	return {
		doc: {
			modules: plan.doc.modules,
			moduleOrder: plan.doc.moduleOrder,
			formOrder: plan.doc.formOrder,
		},
		synthetic: [...plan.synthetic],
		caseListRegistrationOf: [...plan.caseListRegistrationOf],
	};
}

/** Every per-form lookup of `doc` answers as the scan over `oracle` does. */
function expectFormLookupsAgree(
	doc: BlueprintDocShape,
	oracle: BlueprintDocShape,
) {
	for (const formUuid of Object.keys(oracle.forms) as Uuid[]) {
		expect(firstModuleListingForm(doc.formOrder, formUuid)).toBe(
			scan.first(oracle.formOrder, formUuid),
		);
		expect([...modulesListingForm(doc.formOrder, formUuid)]).toEqual(
			scan.all(oracle.formOrder, formUuid),
		);
		expect(firstSortedModuleListingForm(doc.formOrder, formUuid)).toBe(
			scan.sorted(oracle.formOrder, formUuid),
		);
		expect(firstOrderedModuleListingForm(doc, formUuid)).toBe(
			scan.ordered(oracle, formUuid),
		);
		expect(moduleUuidOfForm(doc, formUuid)).toBe(
			scan.first(oracle.formOrder, formUuid),
		);
		const form = doc.forms[formUuid];
		if (form === undefined) continue;
		for (const operation of orderedCaseOperations(form)) {
			const owner = scan.first(oracle.formOrder, formUuid);
			expect(operationCaseType(doc, formUuid, operation)).toBe(
				operation.action === "own"
					? owner === undefined
						? undefined
						: oracle.modules[owner as Uuid]?.caseType
					: operation.caseType,
			);
		}
	}
}

/** Each form's case slot facts of `doc` name the case types `oracle`'s
 *  modules name. */
function expectCaseSlotFactsAgree(
	doc: BlueprintDoc,
	oracle: BlueprintDocShape,
) {
	const moduleCaseTypes = [
		...new Set(
			Object.values(oracle.modules).flatMap((mod) =>
				mod.caseType ? [mod.caseType] : [],
			),
		),
	].sort();
	for (const formUuid of Object.keys(oracle.forms) as Uuid[])
		expect([...caseSlotFacts(doc, formUuid).moduleCaseTypes].sort()).toEqual(
			moduleCaseTypes,
		);
}

/** The emission plan and the validator run over `doc` give what they give
 *  over `plain`, a copy no remembered answer serves. */
function expectPassesAgree(doc: BlueprintDoc, plain: BlueprintDoc): void {
	expect(planOf(doc)).toEqual(planOf(plain));
	expect(outcome(() => runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE))).toEqual(
		outcome(() => runValidation(plain, LOOKUP_CONTEXT_UNAVAILABLE)),
	);
}

/** A write that moves the first listed form of the first menu listing one
 *  to the last menu, and gives that menu another case type. */
function rearrange(draft: BlueprintDocShape): void {
	const from = draft.moduleOrder.find(
		(moduleUuid) => (draft.formOrder[moduleUuid]?.length ?? 0) > 0,
	);
	const to = draft.moduleOrder[draft.moduleOrder.length - 1];
	if (from === undefined || to === undefined || from === to) return;
	const [formUuid] = draft.formOrder[from] ?? [];
	if (formUuid === undefined) return;
	draft.formOrder[from]?.splice(0, 1);
	draft.formOrder[to]?.push(formUuid);
	const mod = draft.modules[to];
	if (mod !== undefined) mod.caseType = `${mod.caseType ?? "case"}_moved`;
}

const corpora: readonly [string, fc.Arbitrary<BlueprintDoc>, number][] = [
	["workflow", suiteDocArbitrary, 30],
	["menu screens", menuScreenDocArbitrary, 30],
	["advanced menus", advancedDocArbitrary, 15],
	["form fields", blueprintDocArbitrary, 30],
];

describe("a whole-document pass over a settled document", () => {
	it.each(corpora)(
		"answers over a settled %s document as over its open copy, and a draft's own after a write",
		async (_name, arbitrary, numRuns) => {
			await fc.assert(
				fc.property(arbitrary, (draw) => {
					const open = mistypedAsSettled(structuredClone(draw));
					const settled = freshCopy(draw);

					expectFormLookupsAgree(settled, open);
					expectFormLookupsAgree(settled, open);
					expectCaseSlotFactsAgree(settled, open);
					expectScreensAgree(settled, open);

					expectPassesAgree(settled, open);
					expect(emissionPlan(settled)).toBe(emissionPlan(settled));
					expect(
						outcome(() => expandDoc(settled, { assets: manifestFor(settled) })),
					).toEqual(
						outcome(() => expandDoc(open, { assets: manifestFor(open) })),
					);

					produce(settled, (draft) => {
						const doc = mistypedAsSettled(draft);
						expectFormLookupsAgree(draft, current(draft));
						expectCaseSlotFactsAgree(doc, current(draft));
						expectScreensAgree(draft, current(draft));
						rearrange(draft);
						const written = mistypedAsSettled(current(draft));
						expectFormLookupsAgree(draft, written);
						expectCaseSlotFactsAgree(doc, written);
						expectScreensAgree(draft, written);
						expectPassesAgree(doc, written);
					});
					const written = produce(settled, rearrange);
					expectCaseSlotFactsAgree(written, structuredClone(written));
					expectPassesAgree(written, freshCopy(written));
				}),
				{ numRuns, seed: 20261119 },
			);
		},
		60_000,
	);
});
