/**
 * `appliedBatch` (`lib/doc/mutations/index.ts`) applies a batch in two
 * steps: the reduction, then the closing changes a whole-app answer decides,
 * read from the reduction's settled end as data. The reducer it replaces
 * applied the batch inside its caller's recipe and ran those closing passes
 * on the draft (`applyMutationsOracle.ts`, a copy of it). The two give the
 * same document for every batch, by the comparison the reconciler makes
 * (`deepEqual` over `toPersistableDoc`), and the same results.
 *
 * A plausible failure: a closing change computed from the end in the wrong
 * order (the English-only collapse decided before the prune empties the
 * source's generated wording), or one the two-step split leaves out.
 *
 * The batches are the diffs the oracle corpora give: each drawn document
 * built from the empty one and from an earlier state of itself, and the diff
 * of two independently drawn endpoints. Then one batch for each closing
 * change, which the corpora rarely draw: a translated app losing a unit, an
 * app returning to English only, the source's generated wording losing its
 * last unit, and a marked write whose reason goes away.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { advancedDocArbitrary } from "@/lib/commcare/__tests__/advancedDocArbitrary";
import { menuScreenDocArbitrary } from "@/lib/commcare/__tests__/menuScreenDocArbitrary";
import { suiteDocArbitrary } from "@/lib/commcare/__tests__/suiteDocArbitrary";
import { blueprintDocArbitrary } from "@/lib/commcare/__tests__/xformDocArbitrary";
import { planCaseOperationUpdate } from "@/lib/doc/caseOperationMutations";
import {
	PendingEdits,
	prepareMutationCandidate,
} from "@/lib/doc/commitVerdicts";
import { deepEqual } from "@/lib/doc/deepEqual";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { appliedBatch, PendingReduction } from "@/lib/doc/mutations";
import { emptyBlueprintDoc } from "@/lib/doc/scaffolds";
import type { Mutation, MutationResult } from "@/lib/doc/types";
import type { BlueprintDoc, CaseOperation } from "@/lib/domain";
import { literal, term, today } from "@/lib/domain/expression";
import type {
	AppLocalization,
	TranslationEntry,
} from "@/lib/domain/localization";
import { proseText } from "@/lib/domain/prose";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";
import { translationUnitsById } from "@/lib/domain/translationUnits";
import { applyMutationsOracle } from "./applyMutationsOracle";
import { endpoint, endpointArb } from "./diffEndpoints";
import { FORM, HELD, heldClosed } from "./heldReservedNameFixture";

/** The draw as stored, so its batch is the wire's. */
function stored(draw: BlueprintDoc): BlueprintDoc {
	return hydratePersistedBlueprint(
		JSON.parse(JSON.stringify(toPersistableDoc(draw))),
	);
}

/** `batch` applied to `doc` by the oracle, inside a recipe. */
function oracle(doc: BlueprintDoc, batch: readonly Mutation[]) {
	let results: MutationResult[] = [];
	const next = editDoc(doc, (draft) => {
		results = applyMutationsOracle(draft, batch);
	});
	return { doc: next, results };
}

/** `batch` applied to `doc` both ways, held to give the same document and
 *  the same results; the document `appliedBatch` gives. */
function sameBothWays(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
): BlueprintDoc {
	const batch = admitMutationBatch(mutations);
	const before = oracle(doc, batch);
	const after = appliedBatch(doc, batch);
	expect(
		deepEqual(toPersistableDoc(after.doc), toPersistableDoc(before.doc)),
	).toBe(true);
	expect(toPersistableDoc(after.doc)).toEqual(toPersistableDoc(before.doc));
	expect(after.results).toEqual(before.results);
	return after.doc;
}

const corpora = [
	["suite", suiteDocArbitrary],
	["menu screens", menuScreenDocArbitrary],
	["advanced menus", advancedDocArbitrary],
	["field trees", blueprintDocArbitrary],
] as const;

describe("a batch applied in two steps", () => {
	it.each(corpora)(
		"gives what the one-recipe reducer gave for a %s document built from the empty one and from an earlier state",
		async (_name, arbitrary) => {
			await fc.assert(
				fc.property(arbitrary, fc.nat(), (draw, cut) => {
					const next = stored(draw);
					const empty = emptyBlueprintDoc(next.appId);
					const birth = diffDocsToMutations(empty, next);
					const expected = sameBothWays(empty, birth);
					const prefix = PendingReduction.start(
						empty,
						birth.slice(0, cut % (birth.length + 1)),
					);
					prefix.close();
					// Split a real construction batch twice. Every accepted extension
					// must match a fresh admission from the original empty app.
					let pending = PendingEdits.restore(
						empty,
						admitMutationBatch([]),
					).pending;
					let start = 0;
					const split = cut % (birth.length + 1);
					for (const end of [Math.floor(split / 2), split, birth.length]) {
						if (end <= start) continue;
						const step = pending.prepare(
							admitMutationBatch(birth.slice(start, end)),
						);
						const full = prepareMutationCandidate(
							empty,
							admitMutationBatch(birth.slice(0, end)),
						);
						expect(step.prepared).toEqual(full);
						if (!step.pending) break;
						pending = step.pending;
						start = end;
					}
					expect(prefix.append(birth).close().doc).toEqual(expected);
					/* An earlier state of the same app: its birth batch cut short,
					 * so the diff to the whole one adds what the cut left. */
					const earlier = sameBothWays(
						empty,
						birth.slice(0, cut % (birth.length + 1)),
					);
					sameBothWays(earlier, diffDocsToMutations(earlier, next));
				}),
				{ numRuns: 20, seed: 20261216 },
			);
		},
		60_000,
	);

	it("gives what the one-recipe reducer gave for the diff of two endpoints", async () => {
		await fc.assert(
			fc.property(endpointArb, endpointArb, (a, b) => {
				const from = endpoint(a);
				sameBothWays(from, diffDocsToMutations(from, endpoint(b)));
			}),
			{ numRuns: 40, seed: 20261216 },
		);
	}, 60_000);
});

const QUESTION = testUuid("equivalence-question");
const OTHER = testUuid("equivalence-other");

/** A survey of two questions. */
function survey(): BlueprintDoc {
	return buildDoc({
		appName: "Survey",
		modules: [
			{
				name: "Survey",
				forms: [
					{
						name: "Intake",
						type: "survey",
						fields: [
							{ uuid: QUESTION, kind: "text", id: "q1", label: "Name" },
							{ uuid: OTHER, kind: "text", id: "q2", label: "Village" },
						],
					},
				],
			},
		],
	});
}

/** The unit of `QUESTION`'s label in `doc`. */
function labelUnit(doc: BlueprintDoc) {
	const unit = [...translationUnitsById(doc).values()].find(
		(one) =>
			one.role === "field-label" &&
			one.owner.kind === "field" &&
			one.owner.fieldUuid === QUESTION,
	);
	if (unit === undefined) throw new Error("The question has a label.");
	return unit;
}

/** `doc` with `localization`, given the label unit's entry where asked. */
function localized(
	doc: BlueprintDoc,
	localization: (entry: TranslationEntry) => AppLocalization,
): BlueprintDoc {
	const unit = labelUnit(doc);
	return editDoc(doc, (draft) => {
		draft.localization = localization({
			value: proseText("Nom"),
			sourceFingerprint: unit.sourceFingerprint,
			origin: "human",
			review: "reviewed",
			translatedFrom: "eng",
		});
	});
}

const removeQuestion: Mutation = { kind: "removeField", uuid: QUESTION };

describe("each closing change", () => {
	it("drops the translation of a unit the batch removed", () => {
		const unitId = labelUnit(survey()).id;
		const doc = localized(survey(), (entry) => ({
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "fra"],
			wireCodes: { eng: "en", fra: "fr" },
			translations: { fra: { [unitId]: entry } },
		}));
		const next = sameBothWays(doc, [removeQuestion]);
		expect(next.localization?.translations.fra).toEqual({});
	});

	it("collapses a localization that returns to English only", () => {
		const doc = localized(survey(), () => ({
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "fra"],
			wireCodes: { eng: "en", fra: "fr" },
			translations: { fra: {} },
		}));
		const next = sameBothWays(doc, [{ kind: "removeLanguage", code: "fra" }]);
		expect(next.localization).toBeUndefined();
	});

	it("collapses the localization once the prune empties the source's generated wording", () => {
		const unitId = labelUnit(survey()).id;
		const doc = localized(survey(), (entry) => ({
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng"],
			wireCodes: { eng: "en" },
			translations: {},
			generatedSourceWording: { [unitId]: entry },
		}));
		expect(doc.localization).toBeDefined();
		const next = sameBothWays(doc, [removeQuestion]);
		expect(next.localization).toBeUndefined();
	});

	it("drops the mark of a write whose reason the batch takes away", () => {
		const doc = editDoc(heldClosed(), (draft) => {
			const held = draft.forms[FORM]?.caseOperations?.find(
				({ uuid }) => uuid === HELD,
			);
			if (held === undefined) throw new Error("the fixture holds its write");
			held.writes = [
				{
					property: CASE_OPENED_DAY_PROPERTY,
					reservedName: true,
					value: term(literal("2024-01-01")),
				},
			];
		});
		const held = doc.forms[FORM]?.caseOperations?.find(
			({ uuid }) => uuid === HELD,
		);
		if (held === undefined) throw new Error("the fixture holds its write");
		const plan = planCaseOperationUpdate(doc, FORM, {
			...held,
			writes: (held.writes ?? []).map((write) => ({
				...write,
				value: today(),
			})),
		} as CaseOperation);
		if (!plan.ok) throw new Error(plan.reason);
		const next = sameBothWays(doc, plan.mutations);
		const write = next.forms[FORM]?.caseOperations?.find(
			({ uuid }) => uuid === HELD,
		)?.writes?.[0];
		expect(write?.value).toEqual(today());
		expect(write).not.toHaveProperty("reservedName");
	});
});
