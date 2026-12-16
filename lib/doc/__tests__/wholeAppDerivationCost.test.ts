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
 *
 * The reference index is an answer of the document too
 * (`lib/doc/referenceIndex.ts`): it is built at most once for each document
 * value, however many mutations made it. It is counted at its definition
 * (`referenceIndexDefinition.ts::buildReferenceIndex`), the one module the
 * accessor calls to build it.
 *
 * A batch reads whether every form listed from a menu above opens one chosen
 * case at its start and at its end, never once per mutation
 * (`mutations/modules.ts::reconcileFirstMenuCaseAtBatchEnd`). It is counted
 * at `menuScreens.ts::firstMenuOpensOneCase`.
 */
import { produce } from "immer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { mistypedAsSettled } from "@/lib/__tests__/mistypedAsSettled";
import { requiredPlanFeatures } from "@/lib/commcare/planPrivileges";
import {
	mutationCommitVerdict,
	prepareMutationCandidate,
} from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { createBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { applyMutations } from "@/lib/doc/mutations";
import { referencingCarrierUuids } from "@/lib/doc/referenceIndex";
import { emptyBlueprintDoc } from "@/lib/doc/scaffolds";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	type CaseOperationLink,
	type CaseOperationWrite,
	entityTargetKey,
} from "@/lib/domain";
import { advancedChainIndex } from "@/lib/domain/advancedModule";
import { formField, literal, term } from "@/lib/domain/expression/builders";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { inferExpressionTypes } from "@/lib/domain/expression/inference";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
import { runHistoryStep } from "@/lib/routing/historyStep";
import { assertAdmittedDoc } from "./admittedDoc";

const derivations = vi.hoisted(() => ({
	count: 0,
	indexBuilds: 0,
	firstMenuReads: 0,
	inferences: 0,
	linkWalks: 0,
}));

/** Every candidate the commit gate accepted, in order. */
const gate = vi.hoisted(() => ({ candidates: [] as unknown[] }));

vi.mock("@/lib/doc/commitVerdicts", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/doc/commitVerdicts")>();
	const recording =
		<Args extends unknown[], Verdict extends { ok: boolean }>(
			verdictOf: (...args: Args) => Verdict,
		) =>
		(...args: Args): Verdict => {
			const verdict = verdictOf(...args);
			if (verdict.ok && "nextDoc" in verdict)
				gate.candidates.push(verdict.nextDoc);
			return verdict;
		};
	return {
		...actual,
		mutationCommitVerdict: recording(actual.mutationCommitVerdict),
		mutationCommitVerdictWithPrevalidation: recording(
			actual.mutationCommitVerdictWithPrevalidation,
		),
		preparedCommitVerdictWithPrevalidation: recording(
			actual.preparedCommitVerdictWithPrevalidation,
		),
	};
});

/** Expression types are counted as each new answer the accessor hands out:
 *  a remembered answer is the object it handed out before. */
vi.mock("@/lib/domain/expression/inference", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/expression/inference")>();
	const handedOut = new WeakSet<object>();
	return {
		...actual,
		inferExpressionTypes: (
			...args: Parameters<typeof actual.inferExpressionTypes>
		) => {
			const inference = actual.inferExpressionTypes(...args);
			if (!handedOut.has(inference)) {
				handedOut.add(inference);
				derivations.inferences++;
			}
			return inference;
		},
	};
});

/** The links a parent read follows (`advancedModule.ts::linkFactsOf`) walk
 *  every form's case operations once per build, through this one call. */
vi.mock("@/lib/domain/caseLinkOwners", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/caseLinkOwners")>();
	return {
		...actual,
		caseOperationsWithLinkTypes: (
			...args: Parameters<typeof actual.caseOperationsWithLinkTypes>
		) => {
			derivations.linkWalks++;
			return actual.caseOperationsWithLinkTypes(...args);
		},
	};
});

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

vi.mock("@/lib/doc/referenceIndexDefinition", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/doc/referenceIndexDefinition")>();
	return {
		...actual,
		buildReferenceIndex: (
			...args: Parameters<typeof actual.buildReferenceIndex>
		) => {
			derivations.indexBuilds++;
			return actual.buildReferenceIndex(...args);
		},
	};
});

vi.mock("@/lib/domain/menuScreens", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/menuScreens")>();
	return {
		...actual,
		firstMenuOpensOneCase: (
			...args: Parameters<typeof actual.firstMenuOpensOneCase>
		) => {
			derivations.firstMenuReads++;
			return actual.firstMenuOpensOneCase(...args);
		},
	};
});

afterEach(() => {
	derivations.count = 0;
	derivations.indexBuilds = 0;
	derivations.firstMenuReads = 0;
	derivations.inferences = 0;
	derivations.linkWalks = 0;
	gate.candidates = [];
});

const formOf = (index: number) => testUuid(`visit-form-${index}`);
const noteOf = (index: number) => testUuid(`visit-note-${index}`);

/** A visit form's link of the case it saves to a village. */
const villageLink: CaseOperationLink = {
	identifier: "referral",
	targetType: "village",
	relationship: "child",
	target: { kind: "expression", expr: term(literal("village-1")) },
	nativeIndex: "lookup",
};

/** A read of the case a form opens, or of a case above it. */
const formCase = (caseType: string, property: string) => ({
	kind: "form-case" as const,
	caseType,
	property,
});

/** A visit form's save of the household above its visit. */
const householdZone = (index: number): CaseOperationWrite => ({
	property: "zone",
	via: [{ identifier: "parent" }],
	value: term(formField(noteOf(index))),
});

/** A stored app of `size` menus, each with one form that reads its case and
 * the case above it and saves its answer to its case. Without `parentWrite`,
 * each form links the case it saves to a village; with it, each form saves
 * its answer to the household above its visit instead, which Case Management
 * saves only for a case it links to nothing else. */
function storedApp(size: number, parentWrite = false): BlueprintDoc {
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
			caseListMenuItem: {},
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
							default_value: term(formCase("visit", "note")),
							relevant: term(formCase("household", "zone")),
						},
					],
				},
			],
		})),
	});
	const open = editDoc(built, (doc) => {
		for (let index = 0; index < size; index++) {
			doc.forms[formOf(index)].caseOperations = [
				{
					uuid: testUuid(`visit-save-${index}`),
					id: "save",
					action: "own",
					writes: [
						{ property: "note", value: term(formField(noteOf(index))) },
						...(parentWrite ? [householdZone(index)] : []),
					],
					...(parentWrite ? {} : { links: [villageLink] }),
				},
			];
		}
	});
	return hydratePersistedBlueprint(toPersistableDoc(open));
}

/** Commit `mutations` to `doc` through the gate, which accepts them. */
function commit(doc: BlueprintDoc, mutations: Mutation[]) {
	const verdict = mutationCommitVerdict(
		doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok, JSON.stringify(verdict.ok ? [] : verdict.findings)).toBe(
		true,
	);
	return verdict;
}

/** How many times the whole app's routes are derived while `work` runs. */
function derivationsDuring(work: () => void): number {
	derivations.count = 0;
	work();
	return derivations.count;
}

const SIZES = [4, 16] as const;

/** `measure` derives the app's routes as often for a large app as a small
 * one; where `derives`, at least once. */
function expectSameAtEverySize(
	measure: (doc: BlueprintDoc, size: number) => void,
	derives = true,
	parentWrite = false,
) {
	const [small, large] = SIZES.map((size) => {
		const doc = storedApp(size, parentWrite);
		return derivationsDuring(() => measure(doc, size));
	});
	if (derives) expect(small).toBeGreaterThan(0);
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
	it("are measured on apps the gate accepts", () => {
		for (const size of SIZES)
			for (const parentWrite of [false, true])
				assertAdmittedDoc(storedApp(size, parentWrite));
	});

	it("run as often on a load whatever the app's size", () => {
		expectSameAtEverySize((doc) => {
			commit(doc, []);
		});
	});

	it.each(edits)(
		"run as often to commit %s whatever the app's size",
		(_name, edit) => {
			expectSameAtEverySize((doc, size) => {
				commit(doc, edit(size));
			});
		},
	);

	it("run as often to commit removing half the forms of an app that saves a parent case whatever the app's size", () => {
		expectSameAtEverySize(
			(doc, size) => {
				commit(
					doc,
					Array.from(
						{ length: size / 2 },
						(_, index): Mutation => ({
							kind: "removeForm",
							uuid: formOf(index),
						}),
					),
				);
			},
			true,
			true,
		);
	});

	it("run as often to prepare the birth of a brought-in app whatever the app's size", () => {
		// The birth batch reduces the whole app from the empty document in one
		// batch, as `acceptance.ts::acceptReadingSteps` makes it.
		expectSameAtEverySize(
			(doc) => {
				const empty = emptyBlueprintDoc(doc.appId);
				prepareMutationCandidate(
					empty,
					admitMutationBatch(diffDocsToMutations(empty, doc)),
				);
			},
			false,
			true,
		);
	});

	it.each(edits)(
		"run as often to apply %s to a draft whatever the app's size",
		(_name, edit) => {
			// A batch asks no whole-app question of most edits at all.
			expectSameAtEverySize((doc, size) => {
				produce(doc, (draft) => {
					applyMutations(draft, edit(size));
				});
			}, false);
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
			askingEveryForm(storeOf(size).getState().doc, size),
		);
		expect(small).toBeGreaterThan(0);
		expect(large).toBe(small);
	});

	it("run as often for the doc store's document after an edit whatever the app's size", () => {
		const [small, large] = SIZES.map((size) => {
			const store = storeOf(size);
			askingEveryForm(store.getState().doc, size);
			store.getState().applyMany([
				{
					kind: "updateField",
					uuid: noteOf(0),
					targetKind: "text",
					patch: { hint: proseText("As the family said it") },
				},
			]);
			return askingEveryForm(store.getState().doc, size);
		});
		expect(small).toBeGreaterThan(0);
		expect(large).toBe(small);
	});

	it("run as often for copies of a document whatever the app's size", () => {
		const [small, large] = SIZES.map((size) => {
			const doc = storedApp(size);
			// A new root over the document's settled parts, handed in as if it
			// were settled, as a value the compiler cannot rule out at run time
			// reaches a derivation: the derivation finds the value its settled
			// parts already have.
			return derivationsDuring(() => {
				for (let index = 0; index < size; index++)
					formExpressionFacts(mistypedAsSettled({ ...doc }), formOf(index));
				requiredPlanFeatures(
					mistypedAsSettled({ ...doc }),
					{ lookupTables: false, places: false },
					null,
				);
			});
		});
		expect(small).toBeGreaterThan(0);
		expect(large).toBe(small);
	});

	/** A batch that sets the hint of every question of the app, so it is as
	 * long as the app is large. */
	const everyHint = (size: number): Mutation[] =>
		Array.from({ length: size }, (_, index) => ({
			kind: "updateField",
			uuid: noteOf(index),
			targetKind: "text",
			patch: { hint: proseText(`As family ${index} said it`) },
		}));

	/** How many times the reference index is built while `work` runs. */
	function indexBuildsDuring(work: () => void): number {
		derivations.indexBuilds = 0;
		work();
		return derivations.indexBuilds;
	}

	it("build the reference index at most once per document value, however long the batch", () => {
		const [small, large] = SIZES.map((size) => {
			const doc = storedApp(size);
			let nextDoc: BlueprintDoc | undefined;
			const builds = indexBuildsDuring(() => {
				const verdict = commit(doc, everyHint(size));
				nextDoc = verdict.nextDoc;
				referencingCarrierUuids(doc, entityTargetKey(noteOf(0)));
				referencingCarrierUuids(nextDoc, entityTargetKey(noteOf(0)));
			});
			const settledNext = nextDoc;
			if (settledNext === undefined)
				throw new Error("The gate gave no document.");
			// Both values are remembered: asking either again builds nothing.
			expect(
				indexBuildsDuring(() => {
					referencingCarrierUuids(doc, entityTargetKey(noteOf(0)));
					referencingCarrierUuids(
						mistypedAsSettled({ ...settledNext }),
						entityTargetKey(noteOf(0)),
					);
				}),
			).toBe(0);
			return builds;
		});
		expect(small).toBeGreaterThan(0);
		expect(small).toBeLessThanOrEqual(2);
		expect(large).toBe(small);
	});

	it("build no reference index while a batch is applied to a draft, however long the batch", () => {
		const [small, large] = SIZES.map((size) => {
			const doc = storedApp(size);
			return indexBuildsDuring(() => {
				produce(doc, (draft) => {
					applyMutations(draft, everyHint(size));
				});
			});
		});
		expect(small).toBe(0);
		expect(large).toBe(0);
	});

	it("read whether the first menu opens one case twice per batch, however long the batch", () => {
		const [small, large] = SIZES.map((size) => {
			// The first menu lists its forms above, and the second keeps its
			// screen under it: its form's offers read the fact.
			const doc = editDoc(storedApp(size), (draft) => {
				draft.modules[testUuid("visit-menu-0")].formsInMenuAbove = true;
				draft.modules[testUuid("visit-menu-1")].parentModuleUuid =
					testUuid("visit-menu-0");
			});
			derivations.firstMenuReads = 0;
			produce(doc, (draft) => {
				applyMutations(
					draft,
					Array.from(
						{ length: size },
						(_, index): Mutation => ({
							kind: "renameForm",
							uuid: formOf(index),
							newId: `visit_${index}`,
						}),
					),
				);
			});
			return derivations.firstMenuReads;
		});
		expect(small).toBeGreaterThan(0);
		expect(small).toBeLessThanOrEqual(2);
		expect(large).toBe(small);
	});

	// The gate derives a candidate's answers before the store holds it. The
	// store then holds the candidate itself as its document, so the answers
	// are the gate's.
	it("answer the doc store's document with what the gate derived for its candidate", () => {
		const store = storeOf(4);
		const candidate = prepareMutationCandidate(
			store.getState().doc,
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
		const live = store.getState().doc;
		expect(live).toBe(candidate.nextDoc);
		expect(inferExpressionTypes(live)).toBe(forCandidate);
		expect(inferExpressionTypes(settledCopyOf(live))).toBe(forCandidate);
		expect(derivationsDuring(() => formExpressionFacts(live, formOf(0)))).toBe(
			0,
		);
		expect(formExpressionFacts(live, formOf(0))).toBe(facts);
	});
});

/** Every whole-app answer the builder reads after a commit, counted. */
function answerCounts() {
	return {
		routes: derivations.count,
		referenceIndex: derivations.indexBuilds,
		firstMenu: derivations.firstMenuReads,
		inference: derivations.inferences,
		linkFacts: derivations.linkWalks,
	};
}

/** Read, of `doc`, what the builder reads after a commit: every form's
 *  expression facts (the app's entry routes), the reference index, the
 *  expression types, and the links a parent read follows. */
function readBuilderAnswers(doc: BlueprintDoc, size: number) {
	for (let index = 0; index < size; index++)
		formExpressionFacts(doc, formOf(index));
	referencingCarrierUuids(doc, entityTargetKey(noteOf(0)));
	inferExpressionTypes(doc);
	advancedChainIndex(doc, "visit", "household");
}

describe("the doc store after a gated write", () => {
	const unmanaged = {
		kind: "unmanaged",
		lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
	} as const;

	const size = 4;

	function builder() {
		const store = createBlueprintDocStore();
		store.getState().load(toPersistableDoc(storedApp(size)));
		store.getState().startTracking();
		const mutations = createBlueprintMutations(store, {
			canEdit: true,
			authoringLanguage: null,
			lookupCommitState: unmanaged,
		});
		return { store, mutations };
	}

	/** Run `write`, then read the builder's answers of the store's document:
	 *  the document is the candidate the gate last accepted, and the read
	 *  derives nothing the gate did not. */
	function expectGateAnswers(
		store: ReturnType<typeof createBlueprintDocStore>,
		write: () => void,
	) {
		gate.candidates = [];
		write();
		const candidate = gate.candidates.at(-1);
		expect(candidate, "The gate accepted no candidate.").toBeDefined();
		expect.soft(store.getState().doc).toBe(candidate);
		const afterGate = answerCounts();
		readBuilderAnswers(store.getState().doc, size);
		expect(answerCounts()).toEqual(afterGate);
	}

	it("holds the candidate of an edit, undo and redo, with every answer the gate derived", () => {
		const { store, mutations } = builder();
		// The answers of the loaded document are derived once, so each step
		// below counts only what that step's candidate needs. Each read here
		// derives an answer of a document not yet asked, so a step that
		// published another document would count it again.
		const before = answerCounts();
		readBuilderAnswers(store.getState().doc, size);
		const loaded = answerCounts();
		expect(loaded.routes).toBeGreaterThan(before.routes);
		expect(loaded.referenceIndex).toBeGreaterThan(before.referenceIndex);
		expect(loaded.inference).toBeGreaterThan(before.inference);
		expect(loaded.linkFacts).toBeGreaterThan(before.linkFacts);
		expectGateAnswers(store, () => {
			expect(
				mutations.updateField(noteOf(0), "text", {
					hint: proseText("As the family said it"),
				}),
			).toMatchObject({ ok: true });
		});
		for (const action of ["undo", "redo"] as const)
			expectGateAnswers(store, () => {
				expect(
					runHistoryStep(store.getState(), action, {
						canEdit: true,
						lookupCommitState: unmanaged,
					}).kind,
				).toBe("applied");
			});
	});
});
