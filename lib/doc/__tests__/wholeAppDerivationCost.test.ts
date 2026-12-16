/**
 * What a load and an edit cost in an app's size.
 *
 * Every whole-app answer the commit gate and a mutation batch ask for is
 * remembered only for a settled document, so a document that reaches them
 * open (a stored app hydrated without freezing, the draft a batch writes)
 * derives the app's entry routes again at every question a form or a link
 * asks. One derivation walks every form, so the work was the square of the
 * app's size on an edit and its cube on a load, which held a production
 * instance for minutes.
 *
 * The same holds for a document held on an object that is not settled
 * itself: the doc store's live state, which every builder hook reads, and a
 * copy that changes one key. Each stands at one settled value
 * (`lib/domain/settled.ts::documentValue`), so a question the builder asks
 * once per form is derived once.
 *
 * The count here is how many times the routes of the whole app are derived
 * (`caseLinkOwners.ts::entryRoutes`, counted at the one call it makes into
 * another module), which no machine moves. It depends on what the work is
 * and never on how many forms the app has.
 */
import { produce } from "immer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { requiredPlanFeatures } from "@/lib/commcare/planPrivileges";
import {
	mutationCommitVerdict,
	prepareMutationCandidate,
} from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { applyMutations } from "@/lib/doc/mutations";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc } from "@/lib/domain";
import { literal, prop, term } from "@/lib/domain/expression/builders";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { inferExpressionTypes } from "@/lib/domain/expression/inference";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";

const derivations = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/lib/domain/retainedCaseChoices", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/retainedCaseChoices")>();
	return {
		...actual,
		caseFrames: (...args: Parameters<typeof actual.caseFrames>) => {
			derivations.count++;
			return actual.caseFrames(...args);
		},
	};
});

afterEach(() => {
	derivations.count = 0;
});

const formOf = (index: number) => testUuid(`visit-form-${index}`);
const noteOf = (index: number) => testUuid(`visit-note-${index}`);

/** A stored app of `size` menus, each with one form that reads its case and
 * the case above it, and links the case it saves to a village. */
function storedApp(size: number): BlueprintDoc {
	const built = buildDoc({
		caseTypes: [
			{
				name: "household",
				properties: [{ name: "zone", label: "Zone", data_type: "text" }],
			},
			{
				name: "visit",
				parent_type: "household",
				properties: [{ name: "note", label: "Note", data_type: "text" }],
			},
			{ name: "village", properties: [] },
		],
		modules: Array.from({ length: size }, (_, index) => ({
			uuid: testUuid(`visit-menu-${index}`),
			name: `Visits ${index}`,
			caseType: "visit",
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
			forms: [
				{
					uuid: formOf(index),
					name: `Visit ${index}`,
					type: "followup" as const,
					fields: [
						{
							uuid: noteOf(index),
							kind: "text" as const,
							id: "note",
							label: "Note",
							default_value: term(prop("visit", "note")),
							relevant: term(prop("household", "zone")),
						},
					],
				},
			],
		})),
	});
	const open = editDoc(built, (doc) => {
		for (let index = 0; index < size; index++)
			doc.forms[formOf(index)].caseOperations = [
				{
					uuid: testUuid(`visit-save-${index}`),
					id: "save",
					action: "own",
					writes: [{ property: "note", value: term(literal("visited")) }],
					links: [
						{
							identifier: "referral",
							targetType: "village",
							relationship: "child",
							target: { kind: "expression", expr: term(literal("village-1")) },
							nativeIndex: "lookup",
						},
					],
				},
			];
	});
	return hydratePersistedBlueprint(toPersistableDoc(open));
}

/** How many times the whole app's routes are derived while `work` runs. */
function derivationsDuring(work: () => void): number {
	derivations.count = 0;
	work();
	return derivations.count;
}

const SIZES = [4, 16] as const;

/** `measure` derives the app's routes as often for a large app as a small one. */
function expectSameAtEverySize(
	measure: (doc: BlueprintDoc, size: number) => void,
) {
	const [small, large] = SIZES.map((size) => {
		const doc = storedApp(size);
		return derivationsDuring(() => measure(doc, size));
	});
	expect(small).toBeGreaterThan(0);
	expect(large).toBe(small);
}

const edits: Array<[string, (size: number) => Mutation[]]> = [
	[
		"a question's hint",
		() => [
			{
				kind: "updateField",
				uuid: noteOf(0),
				targetKind: "text",
				patch: { hint: proseText("As the family said it") },
			},
		],
	],
	[
		"a menu's purpose",
		() => [
			{
				kind: "updateModule",
				uuid: testUuid("visit-menu-0"),
				patch: { purpose: "Home visits" },
			},
		],
	],
	[
		"a case property's name",
		() => [
			{
				kind: "renameCaseProperties",
				renames: [{ caseType: "visit", from: "note", to: "remark" }],
			},
		],
	],
	[
		"a removed form",
		(size) => [{ kind: "removeForm", uuid: formOf(size - 1) }],
	],
];

describe("whole-app derivations", () => {
	it("run as often on a load whatever the app's size", () => {
		expectSameAtEverySize((doc) => {
			mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		});
	});

	it.each(edits)(
		"run as often to commit %s whatever the app's size",
		(_name, edit) => {
			expectSameAtEverySize((doc, size) => {
				mutationCommitVerdict(doc, edit(size), LOOKUP_CONTEXT_UNAVAILABLE);
			});
		},
	);

	it.each(edits)(
		"run as often to apply %s to a draft whatever the app's size",
		(_name, edit) => {
			expectSameAtEverySize((doc, size) => {
				produce(doc, (draft) => {
					applyMutations(draft, edit(size));
				});
			});
		},
	);

	/** How many times the routes are derived while every form's expression
	 * facts are asked of `doc`, as the builder's expression editors ask. */
	const askingEveryForm = (doc: BlueprintDoc, size: number) =>
		derivationsDuring(() => {
			for (let index = 0; index < size; index++)
				formExpressionFacts(doc, formOf(index));
		});

	function storeOf(size: number) {
		const store = createBlueprintDocStore();
		store.getState().load(toPersistableDoc(storedApp(size)));
		return store;
	}

	it("run as often for the doc store's live document whatever the app's size", () => {
		const [small, large] = SIZES.map((size) =>
			askingEveryForm(storeOf(size).getState(), size),
		);
		expect(small).toBeGreaterThan(0);
		expect(large).toBe(small);
	});

	it("run as often for the doc store's document after an edit whatever the app's size", () => {
		const [small, large] = SIZES.map((size) => {
			const store = storeOf(size);
			askingEveryForm(store.getState(), size);
			store.getState().applyMany([
				{
					kind: "updateField",
					uuid: noteOf(0),
					targetKind: "text",
					patch: { hint: proseText("As the family said it") },
				},
			]);
			return askingEveryForm(store.getState(), size);
		});
		expect(small).toBeGreaterThan(0);
		expect(large).toBe(small);
	});

	it("run as often for copies of a document whatever the app's size", () => {
		const [small, large] = SIZES.map((size) => {
			const doc = storedApp(size);
			return derivationsDuring(() => {
				for (let index = 0; index < size; index++)
					formExpressionFacts({ ...doc }, formOf(index));
				requiredPlanFeatures(
					{ ...doc },
					{ lookupTables: false, places: false },
					null,
				);
			});
		});
		expect(small).toBeGreaterThan(0);
		expect(large).toBe(small);
	});

	// The gate derives a candidate's answers before the store holds it. The
	// store then holds the candidate's keys on its own state object, beside
	// its actions: the same document, so the same answers.
	it("answer the doc store's document with what the gate derived for its candidate", () => {
		const store = storeOf(4);
		const candidate = prepareMutationCandidate(
			store.getState(),
			admitMutationBatch([
				{
					kind: "updateField",
					uuid: noteOf(0),
					targetKind: "text",
					patch: { hint: proseText("As the family said it") },
				},
			]),
		);
		const forCandidate = inferExpressionTypes(candidate.nextDoc);
		const facts = formExpressionFacts(candidate.nextDoc, formOf(0));
		store.getState().commitDoc(candidate.nextDoc, candidate.mutations);
		const live = store.getState();
		expect(live).not.toBe(candidate.nextDoc);
		expect(inferExpressionTypes(live)).toBe(forCandidate);
		expect(inferExpressionTypes(settledCopyOf(live))).toBe(forCandidate);
		expect(derivationsDuring(() => formExpressionFacts(live, formOf(0)))).toBe(
			0,
		);
		expect(formExpressionFacts(live, formOf(0))).toBe(facts);
	});
});
