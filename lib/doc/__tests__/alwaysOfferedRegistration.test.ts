/**
 * A case list that always offers another menu's registration form, through
 * its planner and the commit gate, a serialization round trip and the
 * reducers: setting and clearing the slot whole
 * (`alwaysOfferedRegistration.ts`), the forms a list may offer, the refusal
 * to remove a form a list offers (`caseListRegistrationDependents.ts`), and
 * what a committed removal or a move does to another menu's slot.
 */
import { assert, describe, expect, it } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
	type ModuleSpec,
} from "@/lib/__tests__/docHelpers";
import {
	afterEmptySearchOfferBlocked,
	alwaysOfferedRegistrationChoices,
	alwaysOfferedRegistrationMutations,
} from "@/lib/doc/alwaysOfferedRegistration";
import { RegisterFilesChanged, replayBatch } from "@/lib/doc/batchReplay";
import {
	planCaseListRegistrationDependentsOnRemove,
	stopOfferingDependentsMutations,
} from "@/lib/doc/caseListRegistrationDependents";
import {
	describeCommitFindings,
	mutationCommitVerdict,
} from "@/lib/doc/commitVerdicts";
import { setModuleFormsInMenuAboveMutation } from "@/lib/doc/displayConditionMutations";
import { planConflictReplay } from "@/lib/doc/identityMoves";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import { readPlacementHolds } from "@/lib/doc/placementHolds";
import { referencingCarrierUuids } from "@/lib/doc/referenceIndex";
import { createBlueprintDocStore } from "@/lib/doc/store";
import { type Mutation, mutationSchema } from "@/lib/doc/types";
import { removeUnusedRegisterFiles } from "@/lib/doc/unusedRegisterFiles";
import {
	type AlwaysOfferedRegistration,
	alwaysOfferedRegistrationOf,
	type BlueprintDoc,
	caseListsOffering,
	tileCell,
} from "@/lib/domain";
import { builtinIconRef } from "@/lib/domain/builtinIcons";
import { proseText } from "@/lib/domain/prose";
import { entityTargetKey } from "@/lib/domain/referenceKeys";
import { runHistoryStep } from "@/lib/routing/historyStep";
import { assertAdmittedDoc } from "./admittedDoc";

const PATIENTS = testUuid("patients");
const VISITS = testUuid("visits");
const REGISTER_MENU = testUuid("register-menu");
const OTHER_MENU = testUuid("other-menu");
const REGISTER = testUuid("register");
const SECOND_REGISTER = testUuid("second-register");

const registration = (uuid: string, name: string) => ({
	uuid,
	name,
	type: "registration" as const,
	fields: [
		f({
			kind: "text",
			id: "case_name",
			label: proseText("Name"),
			caseWrite: { caseType: "patient", property: "case_name" },
		}),
	],
});
const followup = (uuid: string, name: string) => ({
	uuid,
	name,
	type: "followup" as const,
	fields: [f({ kind: "text", id: "note", label: proseText("Note") })],
});
const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);

/** Two follow-up menus of patients, a menu holding two registration forms of
 *  patients, and a menu of another case type. */
function patientsDoc(...extraMenus: ModuleSpec[]): BlueprintDoc {
	const doc = buildDoc({
		appName: "Patients",
		caseTypes: [
			{ name: "patient", properties: [] },
			{ name: "household", properties: [] },
		],
		modules: [
			{
				uuid: "patients",
				name: "Patients",
				caseType: "patient",
				caseListConfig: list(),
				forms: [followup("patients-visit", "Visit")],
			},
			{
				uuid: "visits",
				name: "Visits",
				caseType: "patient",
				caseListConfig: list(),
				forms: [followup("visits-visit", "Check in")],
			},
			{
				uuid: "register-menu",
				name: "Registration",
				caseType: "patient",
				caseListConfig: list(),
				forms: [
					registration("register", "Register patient"),
					registration("second-register", "Register newborn"),
				],
			},
			{
				uuid: "other-menu",
				name: "Households",
				caseType: "household",
				caseListConfig: list(),
				forms: [
					{
						...registration("household-register", "Register household"),
						fields: [
							f({
								kind: "text",
								id: "case_name",
								label: proseText("Name"),
								caseWrite: { caseType: "household", property: "case_name" },
							}),
						],
					},
				],
			},
			...extraMenus,
		],
	});
	assertAdmittedDoc(doc);
	return doc;
}

/** The reducers alone, as a replay applies them. */
function reduced(doc: BlueprintDoc, mutations: Mutation[]): BlueprintDoc {
	return appliedBatch(doc, mutations).doc;
}

function committed(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
): BlueprintDoc {
	const verdict = mutationCommitVerdict(
		doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	return verdict.nextDoc;
}

function planned(
	doc: BlueprintDoc,
	host: typeof PATIENTS,
	slot: AlwaysOfferedRegistration | null,
): Mutation[] {
	const plan = alwaysOfferedRegistrationMutations(doc, host, slot);
	if (plan.kind !== "planned") throw new Error(plan.message);
	return plan.mutations.map((mutation) =>
		mutationSchema.parse(JSON.parse(JSON.stringify(mutation))),
	);
}

const OFFER: AlwaysOfferedRegistration = {
	kind: "always",
	formUuid: REGISTER,
	afterSubmit: "new-case",
};

function offeredOnBoth(): BlueprintDoc {
	const doc = committed(patientsDoc(), planned(patientsDoc(), PATIENTS, OFFER));
	return committed(doc, planned(doc, VISITS, OFFER));
}

describe("alwaysOfferedRegistrationMutations", () => {
	it("sets the slot whole and clears it with a null the wire keeps", () => {
		const doc = committed(
			patientsDoc(),
			planned(patientsDoc(), PATIENTS, OFFER),
		);
		expect(alwaysOfferedRegistrationOf(doc, PATIENTS)).toEqual(OFFER);
		const cleared = committed(doc, planned(doc, PATIENTS, null));
		expect(
			Object.hasOwn(cleared.modules[PATIENTS], "caseListRegistrationForm"),
		).toBe(false);
	});

	it("plans nothing to clear a host that offers no form", () => {
		expect(planned(patientsDoc(), PATIENTS, null)).toEqual([]);
	});

	it("never replaces a form the host offers after an empty search", () => {
		const doc = editDoc(patientsDoc(), (doc) => {
			doc.modules[PATIENTS].caseListRegistrationForm = {
				kind: "after-empty-search",
				formUuid: testUuid("patients-visit"),
			};
		});
		const plan = alwaysOfferedRegistrationMutations(doc, PATIENTS, OFFER);
		expect(plan).toMatchObject({
			kind: "blocked",
			message: expect.stringContaining(
				"case_list_registration null on update_form",
			),
			userMessage: `"Patients" already offers "Visit" after a search finds nothing. You can stop offering that, and then offer a form on the list.`,
		});
		expect(alwaysOfferedRegistrationChoices(doc, PATIENTS)).toEqual([]);
	});

	it("is not replaced by a form offered after an empty search", () => {
		expect(afterEmptySearchOfferBlocked(patientsDoc(), PATIENTS)).toBe(
			undefined,
		);
		const doc = committed(
			patientsDoc(),
			planned(patientsDoc(), PATIENTS, OFFER),
		);
		expect(afterEmptySearchOfferBlocked(doc, PATIENTS)).toEqual({
			message: `"Patients" already offers "Register patient" from its case list. You can stop offering that (register_from_case_list null on update_module), and then offer a form after a search finds nothing.`,
			userMessage: `"Patients" already offers "Register patient" from its case list. You can stop offering that, and then offer a form after a search finds nothing.`,
		});
		// The list that offers nothing keeps no refusal.
		expect(afterEmptySearchOfferBlocked(doc, VISITS)).toBe(undefined);
	});
});

function savedRegisterDoc() {
	const doc = editDoc(patientsDoc(), (draft) => {
		draft.modules[PATIENTS].dormantRegistrationMedia = {
			formUuid: REGISTER,
			postSubmit: "case-list",
			filesByCode: { en: { icon: builtinIconRef("register") } },
		};
	});
	assertAdmittedDoc(doc);
	return doc;
}

it("Undo lets the author remove the files again and refuses a peer's changed return setting", () => {
	const doc = savedRegisterDoc();
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().startTracking();
	const edit = removeUnusedRegisterFiles(doc, PATIENTS);
	assert(edit);
	const removal = mutationCommitVerdict(
		doc,
		[edit],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	assert(removal.ok);
	store.getState().commitDoc(removal.nextDoc, removal.mutations);
	const undo = store.getState().historyStepBatch("undo")?.batch;
	assert(undo);
	const cleared = store.getState().doc;
	const restored = committed(cleared, undo);
	expect(restored.modules[PATIENTS]).toEqual(doc.modules[PATIENTS]);
	const again = removeUnusedRegisterFiles(restored, PATIENTS);
	assert(again);
	expect(committed(restored, [again]).modules[PATIENTS]).toEqual(
		cleared.modules[PATIENTS],
	);
	const changed = committed(cleared, [
		{
			kind: "updateModule",
			uuid: PATIENTS,
			patch: {
				dormantRegistrationMedia: {
					formUuid: SECOND_REGISTER,
					postSubmit: "new-case",
					filesByCode: {},
				},
			},
		},
	]);
	expect(
		mutationCommitVerdict(changed, undo, LOOKUP_CONTEXT_UNAVAILABLE),
	).toMatchObject({
		ok: false,
		findings: [{ code: "MUTATION_TARGET_INVALID" }],
	});
});

it("a grouped Undo refuses a reactivated setting or a removed form without undoing the other edit", () => {
	const doc = savedRegisterDoc();
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().startTracking();
	const edit = removeUnusedRegisterFiles(doc, PATIENTS);
	assert(edit);
	// A conflict joins the queued removal and an earlier edit on the same
	// menu. Both changes belong to one Undo, with separate preconditions.
	const replay = planConflictReplay(
		doc,
		[
			[
				{
					kind: "updateModule",
					uuid: PATIENTS,
					patch: { purpose: "Follow-up visits" },
				},
			],
			[edit],
		],
		store.getState().recordedHolds,
	);
	const verdict = mutationCommitVerdict(
		doc,
		replay.batch,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	assert(verdict.ok);
	store.getState().commitDoc(verdict.nextDoc, verdict.mutations);
	const cleared = store.getState().doc;
	const undo = store.getState().historyStepBatch("undo")?.batch;
	assert(undo);
	expect(cleared.modules[PATIENTS].purpose).toBe("Follow-up visits");
	expect(
		cleared.modules[PATIENTS].dormantRegistrationMedia?.filesByCode,
	).toEqual({});
	expect(committed(cleared, undo).modules[PATIENTS]).toEqual(
		doc.modules[PATIENTS],
	);
	for (const changed of [
		committed(cleared, [setModuleFormsInMenuAboveMutation(PATIENTS, true)]),
		committed(cleared, [{ kind: "removeForm", uuid: REGISTER }]),
	]) {
		const refused = mutationCommitVerdict(
			changed,
			undo,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(refused).toMatchObject({
			ok: false,
			findings: [{ code: "MUTATION_TARGET_INVALID" }],
		});
		expect(refused.nextDoc).toBe(changed);
	}
});

it("Undo restores the files and reverses the same batch's reactivation", () => {
	const doc = savedRegisterDoc();
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().startTracking();
	const edit = removeUnusedRegisterFiles(doc, PATIENTS);
	assert(edit);
	const verdict = mutationCommitVerdict(
		doc,
		[edit, setModuleFormsInMenuAboveMutation(PATIENTS, true)],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	assert(verdict.ok);
	store.getState().commitDoc(verdict.nextDoc, verdict.mutations);
	const changed = store.getState().doc;
	expect(changed.modules[PATIENTS].formsInMenuAbove).toBe(true);
	const undo = store.getState().historyStepBatch("undo")?.batch;
	assert(undo);
	expect(committed(changed, undo).modules[PATIENTS]).toEqual(
		doc.modules[PATIENTS],
	);
});

const historyAccess = {
	canEdit: true,
	lookupCommitState: {
		kind: "unmanaged",
		lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
	},
} as const;

it("requires the Register form when Undo restores its host menu", () => {
	const doc = savedRegisterDoc();
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().startTracking();
	const deletion = mutationCommitVerdict(
		doc,
		[{ kind: "removeModule", uuid: PATIENTS }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	assert(deletion.ok);
	store.getState().commitDoc(deletion.nextDoc, deletion.mutations);
	const state = store.getState();
	const undo = state.historyStepBatch("undo");
	assert(undo);
	expect(committed(state.doc, undo.batch).modules[PATIENTS]).toEqual(
		doc.modules[PATIENTS],
	);
	const peer = committed(state.doc, [{ kind: "removeForm", uuid: REGISTER }]);
	state.beginRemoteApply();
	try {
		state.commitDoc(peer);
	} finally {
		state.endRemoteApply();
	}
	const before = store.getState();
	const pending = before.peekCommandBatches();
	expect(runHistoryStep(before, "undo", historyAccess).kind).toBe("refused");
	const after = store.getState();
	expect(after.doc).toBe(before.doc);
	expect(after.doc.modules[PATIENTS]).toBeUndefined();
	expect(after.currentHistoryRecord("undo")).toBe(undo.recorded);
	expect(after.peekCommandBatches()).toEqual(pending);
});

it("keeps Undo and Redo for unused Register files removed during chat", () => {
	const doc = savedRegisterDoc();
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().startTracking();
	function commit(edit: Mutation) {
		const verdict = mutationCommitVerdict(
			store.getState().doc,
			[edit],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		assert(verdict.ok);
		store.getState().commitDoc(verdict.nextDoc, verdict.mutations);
	}

	// Skipping the removal in history would make Undo revert this rename.
	const rename = { kind: "setAppName", name: "Patient visits" } as const;
	commit(rename);
	store.getState().beginAgentWrite();
	const removal = removeUnusedRegisterFiles(store.getState().doc, PATIENTS);
	assert(removal);
	commit(removal);
	// The next chat frame edits the same menu after the author removed its files.
	const purpose = "Follow-up visits";
	const frame: Mutation = {
		kind: "updateModule",
		uuid: PATIENTS,
		patch: { purpose },
	};
	store.getState().beginRemoteApply();
	try {
		store.getState().applyMany([frame]);
	} finally {
		store.getState().endRemoteApply();
		store.getState().endAgentWrite();
	}
	const cleared = store.getState();
	expect(
		cleared.doc.modules[PATIENTS].dormantRegistrationMedia?.filesByCode,
	).toEqual({});
	expect(cleared.peekCommandBatches()).toEqual([[rename], [removal]]);
	const restore = cleared.historyStepBatch("undo")?.batch;
	assert(restore);
	expect(runHistoryStep(cleared, "undo", historyAccess).kind).toBe("applied");
	const restored = store.getState();
	expect(restored.doc.modules[PATIENTS]).toEqual({
		...doc.modules[PATIENTS],
		purpose,
	});
	expect(restored.doc.appName).toBe(rename.name);
	expect(restored.historyStepBatch("undo")?.batch).toEqual([
		{ kind: "setAppName", name: doc.appName },
	]);
	expect(runHistoryStep(restored, "redo", historyAccess).kind).toBe("applied");
	expect(store.getState().doc.modules[PATIENTS]).toEqual(
		cleared.doc.modules[PATIENTS],
	);
	expect(store.getState().peekCommandBatches()).toEqual([
		[rename],
		[removal],
		restore,
		[removal],
	]);
});

function groupedRemoval(
	doc: BlueprintDoc,
	omit: Mutation,
	emit: Mutation,
	also: Mutation[] = [],
) {
	expect(removeUnusedRegisterFiles(doc, PATIENTS)).toBeUndefined();
	const edit = removeUnusedRegisterFiles(committed(doc, [omit]), PATIENTS);
	assert(edit);
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().setRecordedPlacementHolds(readPlacementHolds(doc));
	store.getState().startTracking();
	const replay = planConflictReplay(
		doc,
		[[omit], [edit], ...also.map((change) => [change]), [emit]],
		store.getState().recordedHolds,
	);
	const verdict = mutationCommitVerdict(
		doc,
		replay.batch,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	assert(verdict.ok);
	store.getState().commitDoc(verdict.nextDoc, verdict.mutations);
	return store;
}

it("keeps a peer's menu and replacement files when Redo removes the original form", () => {
	const show = setModuleFormsInMenuAboveMutation(PATIENTS, true);
	const hide = setModuleFormsInMenuAboveMutation(PATIENTS, false);
	const doc = committed(savedRegisterDoc(), [show]);
	const store = groupedRemoval(doc, hide, show, [
		{ kind: "removeForm", uuid: REGISTER },
	]);
	expect(store.getState().doc.forms[REGISTER]).toBeUndefined();
	expect(runHistoryStep(store.getState(), "undo", historyAccess).kind).toBe(
		"applied",
	);
	const restored = store.getState();
	expect(restored.doc.modules[PATIENTS]).toEqual(doc.modules[PATIENTS]);
	const peer = committed(restored.doc, [
		hide,
		{
			kind: "updateModule",
			uuid: PATIENTS,
			patch: {
				dormantRegistrationMedia: {
					formUuid: SECOND_REGISTER,
					postSubmit: "new-case",
					filesByCode: { en: { icon: builtinIconRef("register") } },
				},
			},
		},
	]);
	restored.beginRemoteApply();
	try {
		restored.commitDoc(peer);
	} finally {
		restored.endRemoteApply();
	}
	expect(runHistoryStep(store.getState(), "redo", historyAccess).kind).toBe(
		"applied",
	);
	const result = store.getState().doc;
	expect(result.forms[REGISTER]).toBeUndefined();
	expect(result.modules[PATIENTS]).toEqual(peer.modules[PATIENTS]);
	expect(runHistoryStep(store.getState(), "undo", historyAccess).kind).toBe(
		"applied",
	);
	expect(store.getState().doc.forms[REGISTER]).toBeDefined();
	expect(store.getState().doc.modules[PATIENTS]).toEqual(
		peer.modules[PATIENTS],
	);
});

function deletedRegistrationForm() {
	const doc = savedRegisterDoc();
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().startTracking();
	const deletion = mutationCommitVerdict(
		doc,
		[{ kind: "removeForm", uuid: REGISTER }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	assert(deletion.ok);
	store.getState().commitDoc(deletion.nextDoc, deletion.mutations);
	const removed = store.getState();
	const step = removed.historyStepBatch("undo");
	assert(step);
	expect(committed(removed.doc, step.batch).modules[PATIENTS]).toEqual(
		doc.modules[PATIENTS],
	);
	return { removed, step };
}

it("does not replace a peer's saved Register setting on Undo or pending replay", () => {
	const { removed, step } = deletedRegistrationForm();
	const peer = committed(removed.doc, [
		{
			kind: "updateModule",
			uuid: PATIENTS,
			patch: {
				dormantRegistrationMedia: {
					formUuid: SECOND_REGISTER,
					postSubmit: "new-case",
					filesByCode: {},
				},
			},
		},
	]);
	expect(
		mutationCommitVerdict(peer, step.batch, LOOKUP_CONTEXT_UNAVAILABLE),
	).toMatchObject({
		ok: false,
		findings: [{ code: "MUTATION_TARGET_INVALID" }],
	});
	expect(() => replayBatch(peer, step.batch)).toThrow(RegisterFilesChanged);
});

it("keeps a peer's cleared files after Undo deletes a form restored by conflict replay", () => {
	const { removed, step } = deletedRegistrationForm();
	const store = createBlueprintDocStore();
	store.getState().load(removed.doc);
	store.getState().startTracking();
	const state = store.getState();
	const plan = planConflictReplay(state.doc, [step.batch], state.recordedHolds);
	const replay = mutationCommitVerdict(
		state.doc,
		plan.batch,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	assert(replay.ok);
	state.commitDoc(replay.nextDoc, replay.mutations);
	const restored = store.getState();
	const clear = removeUnusedRegisterFiles(restored.doc, PATIENTS);
	assert(clear);
	const peer = committed(restored.doc, [clear]);
	restored.beginRemoteApply();
	try {
		restored.commitDoc(peer);
	} finally {
		restored.endRemoteApply();
	}
	expect(runHistoryStep(store.getState(), "undo", historyAccess).kind).toBe(
		"applied",
	);
	expect(store.getState().doc.forms[REGISTER]).toBeUndefined();
	expect(runHistoryStep(store.getState(), "redo", historyAccess).kind).toBe(
		"applied",
	);
	expect(store.getState().doc.forms[REGISTER]).toBeDefined();
	expect(store.getState().doc.modules[PATIENTS]).toEqual(
		peer.modules[PATIENTS],
	);
});

it.each(["menu", "tile"])(
	"Undo and Redo check a setting left out only during a temporary %s change",
	(mode) => {
		const source = editDoc(savedRegisterDoc(), (draft) => {
			if (mode !== "tile") return;
			// A list keeps each column's last cell while the tile is off.
			const column = draft.modules[PATIENTS].caseListConfig?.columns[0];
			assert(column);
			column.tile = tileCell(0, 0, 6, 1);
		});
		const doc = committed(source, [
			setModuleFormsInMenuAboveMutation(PATIENTS, true),
		]);
		const omit: Mutation =
			mode === "menu"
				? setModuleFormsInMenuAboveMutation(PATIENTS, false)
				: { kind: "setCaseListMeta", uuid: PATIENTS, patch: { tile: {} } };
		const emit: Mutation =
			mode === "menu"
				? setModuleFormsInMenuAboveMutation(PATIENTS, true)
				: { kind: "setCaseListMeta", uuid: PATIENTS, patch: { tile: null } };
		const store = groupedRemoval(doc, omit, emit);
		const cleared = {
			...doc.modules[PATIENTS],
			dormantRegistrationMedia: {
				...doc.modules[PATIENTS].dormantRegistrationMedia,
				filesByCode: {},
			},
		};
		expect(store.getState().doc.modules[PATIENTS]).toEqual(cleared);
		for (const action of ["undo", "redo"] as const) {
			const state = store.getState();
			const step = state.historyStepBatch(action);
			assert(step);
			const peer = committed(state.doc, [omit]);
			expect(
				mutationCommitVerdict(peer, step.batch, LOOKUP_CONTEXT_UNAVAILABLE),
			).toMatchObject({
				ok: false,
				findings: [{ code: "MUTATION_TARGET_INVALID" }],
			});
			const result = runHistoryStep(state, action, historyAccess);
			expect(result.kind).toBe("applied");
			expect(store.getState().doc.modules[PATIENTS]).toEqual(
				action === "undo" ? doc.modules[PATIENTS] : cleared,
			);
		}
	},
);

it("refuses Redo when another form's translated icon now relies on the saved Register file", () => {
	const survey = testUuid("feedback");
	const icon = testMediaAssetId("shared-icon");
	const source = patientsDoc({
		name: "Surveys",
		forms: [
			{
				uuid: survey,
				name: "Feedback",
				type: "survey",
				fields: [f({ kind: "text", id: "comment", label: "Comment" })],
			},
		],
	});
	// The held menu takes history through the prepared Builder gate.
	const doc = editDoc(source, (draft) => {
		draft.modules[VISITS].heldKind = "advanced";
		draft.modules[PATIENTS].formsInMenuAbove = true;
		draft.modules[PATIENTS].dormantRegistrationMedia = {
			formUuid: REGISTER,
			postSubmit: "case-list",
			filesByCode: { en: { icon } },
		};
		draft.modules[REGISTER_MENU].icon = icon;
		draft.forms[survey].icon = testMediaAssetId("survey-icon");
		draft.forms[survey].mediaByLanguage = { eng: { iconOverride: icon } };
	});
	assertAdmittedDoc(doc);
	const store = groupedRemoval(
		doc,
		setModuleFormsInMenuAboveMutation(PATIENTS, false),
		setModuleFormsInMenuAboveMutation(PATIENTS, true),
	);
	expect(runHistoryStep(store.getState(), "undo", historyAccess).kind).toBe(
		"applied",
	);
	// A peer removes the other ordinary use while Register supplies the file.
	const peer = committed(store.getState().doc, [
		{ kind: "setModuleMedia", uuid: REGISTER_MENU, icon: null },
	]);
	store.getState().beginRemoteApply();
	try {
		store.getState().commitDoc(peer);
	} finally {
		store.getState().endRemoteApply();
	}
	const state = store.getState();
	const redo = state.historyStepBatch("redo")?.batch;
	assert(redo);
	const full = mutationCommitVerdict(
		state.doc,
		redo,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	assert(!full.ok);
	expect(full.findings).toContainEqual(
		expect.objectContaining({
			code: "MENU_MEDIA_LANGUAGE",
			location: expect.objectContaining({ formUuid: survey }),
		}),
	);
	expect(runHistoryStep(state, "redo", historyAccess)).toEqual({
		kind: "refused",
		message: describeCommitFindings(full.findings),
	});
	expect(store.getState()).toBe(state);
});

describe("alwaysOfferedRegistrationChoices", () => {
	it("lists every registration form of the host's case type outside it, in order", () => {
		const choices = alwaysOfferedRegistrationChoices(patientsDoc(), PATIENTS);
		expect(
			choices.map((choice) => [choice.formName, choice.moduleName]),
		).toEqual([
			["Register patient", "Registration"],
			["Register newborn", "Registration"],
		]);
	});

	it("carries the stored label, media and return into every choice's batch", () => {
		const doc = committed(
			patientsDoc(),
			planned(patientsDoc(), PATIENTS, { ...OFFER, label: "New patient" }),
		);
		const [, second] = alwaysOfferedRegistrationChoices(doc, PATIENTS);
		expect(second?.mutations).toEqual([
			{
				kind: "updateModule",
				uuid: PATIENTS,
				patch: {
					caseListRegistrationForm: {
						kind: "always",
						formUuid: SECOND_REGISTER,
						label: "New patient",
						afterSubmit: "new-case",
					},
				},
			},
		]);
	});

	it("offers each choice through a batch the gate admits", () => {
		const doc = patientsDoc();
		for (const choice of alwaysOfferedRegistrationChoices(doc, PATIENTS))
			committed(doc, [...choice.mutations]);
	});
});

describe("the reducers keep no slot naming a form that is gone", () => {
	it("deletes another menu's offer when the form is removed", () => {
		const next = reduced(offeredOnBoth(), [
			{ kind: "removeForm", uuid: REGISTER },
		]);
		expect(caseListsOffering(next, REGISTER)).toEqual([]);
		expect(next.modules[PATIENTS].caseListRegistrationForm).toBeUndefined();
		expect(next.modules[VISITS].caseListRegistrationForm).toBeUndefined();
		// The reference index forgets both hosts in the same step.
		expect(referencingCarrierUuids(next, entityTargetKey(REGISTER))).toEqual(
			[],
		);
	});

	it("deletes the offer when the module holding the form is removed", () => {
		const doc = offeredOnBoth();
		const emptied = reduced(doc, [
			{ kind: "removeForm", uuid: SECOND_REGISTER },
		]);
		const next = reduced(emptied, [
			{ kind: "removeModule", uuid: REGISTER_MENU },
		]);
		expect(caseListsOffering(next, REGISTER)).toEqual([]);
	});

	it("keeps the offer on a form moved to another menu, by identity", () => {
		const next = reduced(offeredOnBoth(), [
			{ kind: "moveForm", uuid: REGISTER, toModuleUuid: VISITS, after: null },
		]);
		expect(caseListsOffering(next, REGISTER)).toEqual([PATIENTS, VISITS]);
	});

	it("replays a serialized removal to the same document", () => {
		const removal: Mutation = mutationSchema.parse(
			JSON.parse(JSON.stringify({ kind: "removeForm", uuid: REGISTER })),
		);
		const once = reduced(offeredOnBoth(), [removal]);
		const twice = reduced(once, [removal]);
		expect(twice.modules).toEqual(once.modules);
	});
});

describe("planCaseListRegistrationDependentsOnRemove", () => {
	it("refuses removing a form a case list offers, naming each list", () => {
		const plan = planCaseListRegistrationDependentsOnRemove(offeredOnBoth(), {
			kind: "form",
			formUuid: REGISTER,
		});
		expect(plan).toEqual({
			kind: "blocked",
			dependents: [
				{
					hostModuleUuid: PATIENTS,
					hostModuleName: "Patients",
					formUuid: REGISTER,
					formName: "Register patient",
				},
				{
					hostModuleUuid: VISITS,
					hostModuleName: "Visits",
					formUuid: REGISTER,
					formName: "Register patient",
				},
			],
			message: `Form "Register patient" is the registration "Patients" and "Visits" offer from their case lists (register_from_case_list on update_module). You can set that to null on each menu that offers it, and then remove the form.`,
			userMessage:
				"Register patient is offered on the case lists of Patients and Visits. You can stop offering it there, and then remove it.",
		});
	});

	it("names one list in the person's words", () => {
		const doc = committed(
			patientsDoc(),
			planned(patientsDoc(), PATIENTS, OFFER),
		);
		const plan = planCaseListRegistrationDependentsOnRemove(doc, {
			kind: "module",
			moduleUuid: REGISTER_MENU,
		});
		expect(plan).toMatchObject({
			kind: "blocked",
			userMessage:
				"Register patient is offered on Patients's case list. You can stop offering it there, and then remove it.",
		});
	});

	it("has nothing to say when no list offers the form or the list leaves too", () => {
		expect(
			planCaseListRegistrationDependentsOnRemove(patientsDoc(), {
				kind: "form",
				formUuid: REGISTER,
			}),
		).toEqual({ kind: "none" });
		const doc = committed(
			patientsDoc(),
			planned(patientsDoc(), PATIENTS, OFFER),
		);
		expect(
			planCaseListRegistrationDependentsOnRemove(doc, {
				kind: "module",
				moduleUuid: OTHER_MENU,
			}),
		).toEqual({ kind: "none" });
	});

	it("is the refusal the clearing batch answers, after which the removal commits", () => {
		const doc = offeredOnBoth();
		const cleared = committed(doc, [
			...planned(doc, PATIENTS, null),
			...planned(doc, VISITS, null),
		]);
		expect(
			planCaseListRegistrationDependentsOnRemove(cleared, {
				kind: "form",
				formUuid: REGISTER,
			}),
		).toEqual({ kind: "none" });
		committed(cleared, [{ kind: "removeForm", uuid: REGISTER }]);
	});

	it("stops offering the refused form only on lists that still offer it when the person presses", () => {
		const doc = offeredOnBoth();
		const plan = planCaseListRegistrationDependentsOnRemove(doc, {
			kind: "form",
			formUuid: REGISTER,
		});
		if (plan.kind !== "blocked") throw new Error("the removal is refused");
		// Before the press, Visits is given the newborn registration instead.
		const repointed = committed(
			doc,
			planned(doc, VISITS, { ...OFFER, formUuid: SECOND_REGISTER }),
		);
		const stopped = committed(
			repointed,
			stopOfferingDependentsMutations(repointed, plan.dependents).map(
				(mutation) =>
					mutationSchema.parse(JSON.parse(JSON.stringify(mutation))),
			),
		);
		expect(alwaysOfferedRegistrationOf(stopped, PATIENTS)).toBeUndefined();
		expect(alwaysOfferedRegistrationOf(stopped, VISITS)?.formUuid).toBe(
			SECOND_REGISTER,
		);
		committed(stopped, [{ kind: "removeForm", uuid: REGISTER }]);
	});
});
