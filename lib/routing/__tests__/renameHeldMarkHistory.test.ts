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
import { testUuid } from "@/__tests__/helpers/uuid";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	admitMutationBatch,
	MutationWireCanonicalityError,
} from "@/lib/doc/mutationAdmission";
import { mutationTargetsInvalid } from "@/lib/doc/mutationTargetAdmission";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc, PersistableDoc } from "@/lib/domain";
import { formField, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { runHistoryStep } from "../historyStep";

const MODULE = testUuid("10000000-0000-4000-8000-00000000a001");
const FORM = testUuid("20000000-0000-4000-8000-00000000a001");
const PHONE_FIELD = testUuid("30000000-0000-4000-8000-00000000a001");
const CLOSED_FIELD = testUuid("30000000-0000-4000-8000-00000000a002");
const OWN = testUuid("40000000-0000-4000-8000-00000000a001");
const HELD = testUuid("40000000-0000-4000-8000-00000000a002");
const COLUMN = testUuid("50000000-0000-4000-8000-00000000a001");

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

/** An app brought in from CommCare HQ whose Save to Case block saves the
 *  `closed` leaf of the loaded patient from a question, held by the
 *  reading's mark. */
function heldClosed(): BlueprintDoc {
	return expectAdmittedDoc({
		appId: "app",
		appName: "App",
		connectRoles: [],
		appSettings: { showSavedForms: false, showIncompleteForms: false },
		caseTypes: [
			{
				name: "patient",
				properties: ["phone"].map((name) => ({
					name,
					label: proseText(name),
					data_type: "text" as const,
				})),
			},
		],
		modules: {
			[MODULE]: {
				uuid: MODULE,
				id: "patients",
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [
						{ uuid: COLUMN, kind: "plain", field: "phone", header: "Phone" },
					],
					listColumnOrder: [COLUMN],
					detailColumnOrder: [COLUMN],
					searchInputs: [],
				},
			},
		},
		forms: {
			[FORM]: {
				uuid: FORM,
				id: "review_patient",
				name: "Review patient",
				type: "followup",
				caseOperations: [
					{
						uuid: OWN,
						id: "patient",
						action: "own",
						writes: [
							{ property: "phone", value: term(formField(PHONE_FIELD)) },
						],
					},
					{
						uuid: HELD,
						id: "review",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [
							{
								property: "closed",
								reservedName: true,
								value: term(formField(CLOSED_FIELD)),
							},
						],
					},
				],
			},
		},
		fields: {
			[PHONE_FIELD]: {
				uuid: PHONE_FIELD,
				id: "contact_number",
				kind: "text",
				label: proseText("Phone"),
			},
			[CLOSED_FIELD]: {
				uuid: CLOSED_FIELD,
				id: "closed_answer",
				kind: "text",
				label: proseText("Closed"),
			},
		},
		moduleOrder: [MODULE],
		formOrder: { [MODULE]: [FORM] },
		fieldOrder: { [FORM]: [PHONE_FIELD, CLOSED_FIELD] },
		fieldParent: { [PHONE_FIELD]: FORM, [CLOSED_FIELD]: FORM },
	});
}

const RENAME = {
	kind: "renameCaseProperties",
	renames: [{ caseType: "patient", from: "closed", to: "visit_closed" }],
} as const satisfies Mutation;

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
function renamedStore() {
	const original = heldClosed();
	const store = createBlueprintDocStore();
	store.getState().load(toPersistableDoc(original) as PersistableDoc);
	store.getState().startTracking();
	const verdict = mutationCommitVerdict(
		store.getState(),
		[RENAME],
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
		expect(heldWrite(store.getState())).toEqual(RENAMED);

		expect(runHistoryStep(store.getState(), "undo", ready)).toEqual(APPLIED);
		expect(heldWrite(store.getState())).toEqual(MARKED);
		expect(persistedForms(store.getState())).toEqual(persistedForms(original));
	});

	it("persists the undo as one rename that a peer replays to the same document", () => {
		const { store, original } = renamedStore();
		const renamedDoc = toPersistableDoc(store.getState()) as PersistableDoc;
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
		expect(persistedForms(peer.getState())).toEqual(persistedForms(original));
	});

	it("drops the mark again on redo and gives it back on a second undo", () => {
		const { store, original } = renamedStore();
		for (let round = 0; round < 2; round++) {
			expect(runHistoryStep(store.getState(), "undo", ready)).toEqual(APPLIED);
			expect(heldWrite(store.getState())).toEqual(MARKED);
			expect(persistedForms(store.getState())).toEqual(
				persistedForms(original),
			);
			expect(runHistoryStep(store.getState(), "redo", ready)).toEqual(APPLIED);
			expect(heldWrite(store.getState())).toEqual(RENAMED);
		}
		expect(runHistoryStep(store.getState(), "undo", ready)).toEqual(APPLIED);
		expect(heldWrite(store.getState())).toEqual(MARKED);
		expect(store.getState().canUndo).toBe(false);
	});

	it("records a rename that drops no mark as the plain inverse rename", () => {
		const store = createBlueprintDocStore();
		store.getState().load(toPersistableDoc(heldClosed()) as PersistableDoc);
		store.getState().startTracking();
		store.getState().applyMany([
			{
				kind: "renameCaseProperties",
				renames: [{ caseType: "patient", from: "phone", to: "mobile" }],
			},
		]);
		expect(store.getState().undoBatch()).toEqual([
			{
				kind: "renameCaseProperties",
				renames: [{ caseType: "patient", from: "mobile", to: "phone" }],
			},
		]);
		expect(heldWrite(store.getState())).toEqual(MARKED);
	});

	it("admits the marks a rename gives back only on the rename, alone in its batch", () => {
		const { store } = renamedStore();
		const inverse = store.getState().undoBatch();
		expect(inverse).toBeDefined();
		const restoring = inverse?.[0];
		expect(restoring).toMatchObject({
			kind: "renameCaseProperties",
			renames: [{ caseType: "patient", from: "visit_closed", to: "closed" }],
		});
		expect(() =>
			admitMutationBatch([
				restoring,
				{ kind: "setAppName", name: "Another name" },
			]),
		).toThrow(MutationWireCanonicalityError);
	});

	it("refuses a mark the rename would give to a write it doesn't leave", () => {
		const { store } = renamedStore();
		const restoring = store.getState().undoBatch()?.[0];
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
		expect(mutationTargetsInvalid(store.getState(), [stray])).toBe(true);
	});
});

/** The document the rename leaves, as the server holds it. */
function heldClosedRenamed(): BlueprintDoc {
	const doc = heldClosed();
	const verdict = mutationCommitVerdict(
		doc,
		[RENAME],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return verdict.nextDoc;
}
