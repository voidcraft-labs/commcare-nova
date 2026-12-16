/**
 * The doc store holds one document, `state.doc`, beside its own flags,
 * counters and actions. The document is settled all the way down whenever a
 * subscriber can see it, a write of flags alone leaves it the same object,
 * and the slice autosave watches moves only with what a save sends.
 */
import { afterEach, describe, expect, it } from "vitest";
import { shallow } from "zustand/shallow";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { mistypedAsSettled } from "@/lib/__tests__/mistypedAsSettled";
import { prepareMutationCandidate } from "@/lib/doc/commitVerdicts";
import { projectSaveSlice } from "@/lib/doc/hooks/useAutoSave";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import {
	type BlueprintDocState,
	createBlueprintDocStore,
} from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc } from "@/lib/domain";
import { proseText } from "@/lib/domain/prose";
import { isDeeplySettled, isSettled } from "@/lib/domain/settled";

type Store = ReturnType<typeof createBlueprintDocStore>;

const app = () =>
	buildDoc({
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Intake",
						type: "survey",
						fields: [
							f({ kind: "text", id: "one" }),
							f({ kind: "text", id: "two" }),
						],
					},
				],
			},
		],
	});

/** The first question of the store's form. */
function firstQuestion(doc: BlueprintDoc) {
	const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
	return doc.fieldOrder[formUuid][0];
}

const relabel = (doc: BlueprintDoc, label: string): Mutation[] => [
	{
		kind: "updateField",
		uuid: firstQuestion(doc),
		targetKind: "text",
		patch: { label: proseText(label) },
	},
];

/** Every unsubscribe a test opened, closed after it whatever its outcome. */
const subscriptions: Array<() => void> = [];
afterEach(() => {
	for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
});

/** A loaded store, with a subscriber that records each publication whose
 *  document is not settled all the way down. */
function loaded(): { store: Store; unsettled: BlueprintDocState[] } {
	const store = createBlueprintDocStore();
	const unsettled: BlueprintDocState[] = [];
	subscriptions.push(
		store.subscribe((state) => {
			if (!isDeeplySettled(state.doc)) unsettled.push(state);
		}),
	);
	store.getState().load(app());
	store.getState().startTracking();
	return { store, unsettled };
}

describe("the doc store's document", () => {
	it("is settled all the way down from creation on, after every writer", () => {
		/** Each writer is checked on its own, so one that publishes an open
		 *  document is named whatever the others do. */
		const expectSettled = (store: Store, writer: string) =>
			expect
				.soft(isDeeplySettled(store.getState().doc), `after ${writer}`)
				.toBe(true);

		expectSettled(createBlueprintDocStore(), "creation");

		const { store, unsettled } = loaded();
		expectSettled(store, "load");

		store.getState().applyMany(relabel(store.getState().doc, "Reduced"));
		expect(
			store.getState().doc.fields[firstQuestion(store.getState().doc)],
		).toMatchObject({ label: proseText("Reduced") });
		expectSettled(store, "applyMany");

		// A frozen candidate is published as itself.
		const candidate = prepareMutationCandidate(
			store.getState().doc,
			admitMutationBatch(relabel(store.getState().doc, "Gated")),
		);
		expect(isDeeplySettled(candidate.nextDoc)).toBe(true);
		store.getState().commitDoc(candidate.nextDoc, candidate.mutations);
		expect.soft(store.getState().doc).toBe(candidate.nextDoc);

		// An open document is published as its settled copy: the store settles
		// what it is handed at run time, whatever its declared type says.
		const open = mistypedAsSettled(
			structuredClone(
				prepareMutationCandidate(
					store.getState().doc,
					admitMutationBatch(relabel(store.getState().doc, "Open")),
				).nextDoc,
			),
		);
		expect(isSettled(open)).toBe(false);
		store.getState().commitDoc(open);
		expect(store.getState().doc).toEqual(open);
		expectSettled(store, "commitDoc of an open document");

		const question = firstQuestion(store.getState().doc);
		store.getState().setPublishedQuestions([question]);
		expect(store.getState().doc.publishedQuestions).toEqual([question]);
		expectSettled(store, "setPublishedQuestions");

		store.getState().setAppId("app-moved-in");
		expect(store.getState().doc.appId).toBe("app-moved-in");
		expectSettled(store, "setAppId");

		// No subscriber saw an open document in between.
		expect(unsettled).toEqual([]);
	});

	it("stays the same object through writes of the store's flags alone", () => {
		const { store } = loaded();
		store.getState().applyMany(relabel(store.getState().doc, "Undoable"));
		expect(store.getState().canUndo).toBe(true);

		let documentPublications = 0;
		subscriptions.push(
			store.subscribe(
				(state) => state.doc,
				() => {
					documentPublications++;
				},
			),
		);

		/** Run `write`, which publishes a new state, and see the document
		 *  unchanged. */
		const flagsOnly = (writer: string, write: () => void) => {
			const root = store.getState();
			write();
			expect(store.getState(), `${writer} published`).not.toBe(root);
			expect.soft(store.getState().doc, `after ${writer}`).toBe(root.doc);
		};

		flagsOnly("a holds write", () =>
			store.getState().setRecordedPlacementHolds(new Map()),
		);
		flagsOnly("a remote bracket's open", () =>
			store.getState().beginRemoteApply(),
		);
		expect(store.getState().remoteFrameApplyInProgress).toBe(true);
		flagsOnly("a remote bracket's close", () =>
			store.getState().endRemoteApply(),
		);
		expect(store.getState().remoteFrameApplyInProgress).toBe(false);
		// Clearing the history flips the undo flag and nothing else.
		flagsOnly("an undo-flag sync", () => store.getState().clearHistory());
		expect(store.getState().canUndo).toBe(false);

		expect(documentPublications).toBe(0);
	});
});

describe("autosave's slice of the store", () => {
	const sliceOf = (state: BlueprintDocState) =>
		projectSaveSlice(state.doc, state.commandQueueRevision);

	it("moves with a persisted key, never with the published questions or the app id alone", () => {
		const { store } = loaded();
		const before = sliceOf(store.getState());

		const question = firstQuestion(store.getState().doc);
		store.getState().setPublishedQuestions([question]);
		expect(store.getState().doc.publishedQuestions).toEqual([question]);
		const afterQuestions = sliceOf(store.getState());
		expect
			.soft(shallow(afterQuestions, before), "after the published questions")
			.toBe(true);

		store.getState().setAppId("app-moved-in");
		expect(store.getState().doc.appId).toBe("app-moved-in");
		expect
			.soft(
				shallow(sliceOf(store.getState()), afterQuestions),
				"after the app id",
			)
			.toBe(true);

		const beforeEdit = sliceOf(store.getState());
		store.getState().applyMany(relabel(store.getState().doc, "Saved"));
		expect(shallow(sliceOf(store.getState()), beforeEdit)).toBe(false);
	});
});
