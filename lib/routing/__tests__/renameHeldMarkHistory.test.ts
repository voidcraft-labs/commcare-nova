/**
 * The builder's undo and redo of a case property rename that renames a write
 * a reading of CommCare HQ holds under a name CommCare keeps for the case
 * (`CaseOperationWrite.reservedName`). The forward rename drops the mark (the
 * renamed write is an ordinary one); its undo must give it back, or the
 * commit gate refuses the undo and no editor can state the mark again.
 *
 * Runs the production store, the commit gate (`runHistoryStep`) and the
 * reducer a peer replays a persisted step through.
 */
import { describe, expect, it } from "vitest";
import {
	CLOSED_FIELD,
	FORM,
	HELD,
	HELD_CLOSED_RENAME,
	heldClosed,
	SECOND_FORM,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	admitMutationBatch,
	MutationWireCanonicalityError,
} from "@/lib/doc/mutationAdmission";
import { mutationTargetsInvalid } from "@/lib/doc/mutationTargetAdmission";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { BlueprintDoc, PersistableDoc } from "@/lib/domain";
import { formField, term } from "@/lib/domain/expression";
import { runHistoryStep } from "../historyStep";

const APPLIED = {
	kind: "applied",
	restoredHold: false,
	droppedHoldChange: false,
} as const;

const ready = {
	canEdit: true,
	lookupCommitState: {
		kind: "ready",
		lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
	},
} as const;

const heldWrite = (doc: BlueprintDoc) =>
	doc.forms[FORM]?.caseOperations?.find(({ uuid }) => uuid === HELD)
		?.writes?.[0];

const MARKED = {
	property: "closed",
	reservedName: true,
	value: term(formField(CLOSED_FIELD)),
};
const RENAMED = {
	property: "visit_closed",
	value: term(formField(CLOSED_FIELD)),
};

function persistedForms(doc: BlueprintDoc) {
	return (toPersistableDoc(doc) as PersistableDoc).forms;
}

/** The builder's rename of the held leaf, committed as its dialog commits
 *  one: through the gate, then into the store as one step. */
function renamedStore(fixture = heldClosed()) {
	const original = fixture;
	const store = createBlueprintDocStore();
	store.getState().load(toPersistableDoc(original) as PersistableDoc);
	store.getState().startTracking();
	const verdict = mutationCommitVerdict(
		store.getState().doc,
		[HELD_CLOSED_RENAME],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	store.getState().commitDoc(verdict.nextDoc, verdict.mutations);
	store.getState().takeCommandBatches();
	return { store, original };
}

describe("undoing a rename of a write held under a name CommCare keeps", () => {
	it("drops the mark on the rename and gives it back on undo", () => {
		const { store, original } = renamedStore();
		expect(heldWrite(store.getState().doc)).toEqual(RENAMED);

		expect(runHistoryStep(store.getState(), "undo", ready)).toEqual(APPLIED);
		expect(heldWrite(store.getState().doc)).toEqual(MARKED);
		expect(persistedForms(store.getState().doc)).toEqual(
			persistedForms(original),
		);
	});

	it("persists the undo as one rename that a peer replays to the same document", () => {
		const { store, original } = renamedStore();
		const renamedDoc = toPersistableDoc(store.getState().doc) as PersistableDoc;
		expect(runHistoryStep(store.getState(), "undo", ready)).toEqual(APPLIED);
		const queued = store.getState().takeCommandBatches();
		// The undo is one batch holding the one rename, so the rename stays
		// the only mutation of its batch and the mark comes back atomically.
		expect(queued).toHaveLength(1);
		const [batch] = queued;
		expect(batch).toHaveLength(1);
		expect(batch?.[0]?.kind).toBe("renameCaseProperties");

		// The server's own admission and gate over the persisted batch.
		const wire = JSON.parse(JSON.stringify(batch));
		expect(mutationTargetsInvalid(heldClosedRenamed(), wire)).toBe(false);
		const server = mutationCommitVerdict(
			heldClosedRenamed(),
			wire,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(server.ok).toBe(true);
		expect(persistedForms(server.nextDoc)).toEqual(persistedForms(original));

		// A peer folds the `app_changes` row through the reducer.
		const peer = createBlueprintDocStore();
		peer.getState().load(renamedDoc);
		peer.getState().beginRemoteApply();
		try {
			peer.getState().applyMany(wire);
		} finally {
			peer.getState().endRemoteApply();
		}
		expect(persistedForms(peer.getState().doc)).toEqual(
			persistedForms(original),
		);
	});

	it("drops the mark again on redo and gives it back on a second undo", () => {
		const { store, original } = renamedStore();
		for (let round = 0; round < 2; round++) {
			expect(runHistoryStep(store.getState(), "undo", ready)).toEqual(APPLIED);
			expect(heldWrite(store.getState().doc)).toEqual(MARKED);
			expect(persistedForms(store.getState().doc)).toEqual(
				persistedForms(original),
			);
			expect(runHistoryStep(store.getState(), "redo", ready)).toEqual(APPLIED);
			expect(heldWrite(store.getState().doc)).toEqual(RENAMED);
		}
		expect(runHistoryStep(store.getState(), "undo", ready)).toEqual(APPLIED);
		expect(heldWrite(store.getState().doc)).toEqual(MARKED);
		expect(store.getState().canUndo).toBe(false);
	});

	it("records a rename that drops no mark as the plain inverse rename", () => {
		const store = createBlueprintDocStore();
		store.getState().load(toPersistableDoc(heldClosed()) as PersistableDoc);
		store.getState().startTracking();
		store.getState().applyMany([
			{
				kind: "renameCaseProperties",
				referenceScope: "all" as const,
				renames: [{ caseType: "patient", from: "phone", to: "mobile" }],
			},
		]);
		expect(store.getState().historyStepBatch("undo")?.batch).toEqual([
			{
				kind: "renameCaseProperties",
				referenceScope: "all" as const,
				renames: [{ caseType: "patient", from: "mobile", to: "phone" }],
			},
		]);
		expect(heldWrite(store.getState().doc)).toEqual(MARKED);
	});

	it("admits the marks a rename gives back only on the rename, alone in its batch", () => {
		const { store } = renamedStore();
		const inverse = store.getState().historyStepBatch("undo")?.batch;
		expect(inverse).toBeDefined();
		const restoring = inverse?.[0];
		expect(restoring).toMatchObject({
			kind: "renameCaseProperties",
			referenceScope: "all" as const,
			renames: [{ caseType: "patient", from: "visit_closed", to: "closed" }],
		});
		expect(() =>
			admitMutationBatch([
				restoring,
				{ kind: "setAppName", name: "Another name" },
			]),
		).toThrow(MutationWireCanonicalityError);
	});

	it("undoes the rename after a co-member removes a write the inverse names", () => {
		const { store } = renamedStore(heldClosed({ secondForm: true }));
		const restoring = store.getState().historyStepBatch("undo")?.batch[0];
		if (restoring?.kind !== "renameCaseProperties")
			throw new Error("expected the inverse rename");
		expect(restoring.reservedNameWrites).toHaveLength(2);

		// A co-member's removal of the second form arrives as a remote frame,
		// which leaves the author's history as it was.
		store.getState().beginRemoteApply();
		try {
			store.getState().applyMany([{ kind: "removeForm", uuid: SECOND_FORM }]);
		} finally {
			store.getState().endRemoteApply();
		}
		expect(store.getState().doc.forms[SECOND_FORM]).toBeUndefined();

		// The server admits the persisted undo over that document: the entry
		// naming the removed form's write is nothing to restore.
		expect(mutationTargetsInvalid(store.getState().doc, [restoring])).toBe(
			false,
		);
		expect(runHistoryStep(store.getState(), "undo", ready)).toEqual(APPLIED);
		expect(heldWrite(store.getState().doc)).toEqual(MARKED);
		expect(persistedForms(store.getState().doc)).toEqual(
			persistedForms(heldClosed()),
		);
	});

	it("gives no mark for an entry whose write the rename doesn't leave", () => {
		const { store } = renamedStore();
		const restoring = store.getState().historyStepBatch("undo")?.batch[0];
		if (restoring?.kind !== "renameCaseProperties")
			throw new Error("expected the inverse rename");
		const stray = {
			...restoring,
			reservedNameWrites: (restoring.reservedNameWrites ?? []).map((entry) => ({
				...entry,
				key: { property: "visit_closed" },
			})),
		};
		expect(restoring.reservedNameWrites).toHaveLength(1);
		expect(mutationTargetsInvalid(store.getState().doc, [stray])).toBe(false);
		// Without the mark the renamed-back `closed` is a reserved name no
		// editor may write, so the gate refuses the batch.
		const verdict = mutationCommitVerdict(
			store.getState().doc,
			[stray],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(false);
	});
});

/** The document the rename leaves, as the server holds it. */
function heldClosedRenamed(): BlueprintDoc {
	const doc = heldClosed();
	const verdict = mutationCommitVerdict(
		doc,
		[HELD_CLOSED_RENAME],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return verdict.nextDoc;
}
