import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import { IDENTITY_MOVE_PENDING_MESSAGE } from "@/lib/doc/builderWriteAdmission";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	type AddCommitOutcome,
	createBlueprintMutations,
} from "@/lib/doc/hooks/useBlueprintMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDocStoreApi,
	createBlueprintDocStore,
} from "@/lib/doc/store";
import type { BlueprintDoc, Mutation, Uuid } from "@/lib/doc/types";
import { type Automation, fieldCaseWriteViews, uuidSchema } from "@/lib/domain";
import { eq, formField, literal, term } from "@/lib/domain/expression/builders";
import type { Choice } from "@/lib/domain/expression/types";
import { printProseTemplate, proseText } from "@/lib/domain/prose";
import { buildEngineInput } from "@/lib/preview/engine/engineInput";
import { FormEngine } from "@/lib/preview/engine/formEngine";
import { runHistoryStep } from "@/lib/routing/historyStep";
import {
	createBuilderSessionStore,
	pendingIdentityMoveSlot,
} from "@/lib/session/store";
import { toastStore } from "@/lib/ui/toastStore";
import { assertAdmittedDoc } from "./admittedDoc";
import {
	COMPUTED_REMARK,
	FOLLOWUP,
	heldStore,
	ownHold,
	read,
	setRemark,
} from "./heldHistoryFixture";
import { takeHistoryStep } from "./takeHistoryStep";

// Exercise the production Builder command owner directly. React supplies its
// context and memo lifetime separately; no render is needed to run commands.
const MOD1 = testUuid("module-1-uuid");
const FORM1 = testUuid("form-1-uuid");
const FORM2 = testUuid("form-2-uuid");
const Q_A = testUuid("q-a-0000-0000-0000-000000000000");
const Q_B = testUuid("q-b-0000-0000-0000-000000000000");
const Q_G = testUuid("q-g-0000-0000-0000-000000000000");
const Q_C = testUuid("q-c-0000-0000-0000-000000000000");
const Q_X = testUuid("q-x-0000-0000-0000-000000000000");
const bp = buildDoc({
	appId: "t",
	appName: "Test",
	modules: [
		{
			uuid: MOD1,
			name: "M0",
			forms: [
				{
					uuid: FORM1,
					name: "F0",
					type: "survey",
					fields: [
						{
							uuid: Q_A,
							kind: "text",
							id: "a",
							label: "A",
						},
						{
							uuid: Q_B,
							kind: "text",
							id: "b",
							label: "B",
						},
						{
							uuid: Q_G,
							kind: "group",
							id: "grp",
							label: "Group",
							children: [
								{
									uuid: Q_C,
									kind: "text",
									id: "c",
									label: "C",
								},
							],
						},
					],
				},
				{
					uuid: FORM2,
					name: "F1",
					type: "survey",
					fields: [
						{
							uuid: Q_X,
							kind: "text",
							id: "x",
							label: "X",
						},
					],
				},
			],
		},
	],
});
const LESSON = testUuid("builder-connect-lesson");
const connectBp: BlueprintDoc = {
	...bp,
	connectRoles: ["learn"],
	appSettings: { ...bp.appSettings, runsOnlyOn: "android" },
	fields: {
		...bp.fields,
		[LESSON]: {
			uuid: LESSON,
			id: "intro",
			kind: "connect_activity",
			activity: {
				kind: "learning-module",
				name: "Introduction",
				description: "Initial content",
				estimatedHours: 5,
			},
		},
	},
	fieldParent: { ...bp.fieldParent, [LESSON]: FORM1 },
	fieldOrder: { ...bp.fieldOrder, [FORM1]: [...bp.fieldOrder[FORM1], LESSON] },
};
function setup(doc: BlueprintDoc = bp) {
	assertAdmittedDoc(doc);
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	store.getState().startTracking();
	const mutations = createBlueprintMutations(store, {
		canEdit: true,
		authoringLanguage: null,
		lookupCommitState: {
			kind: "unmanaged",
			lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
		},
	});
	return {
		store,
		mutations,
	};
}
function children(store: BlueprintDocStoreApi, parentUuid: Uuid) {
	const doc = store.getState().doc;
	return (doc.fieldOrder[parentUuid] ?? []).map((uuid) => doc.fields[uuid]);
}
function getFormUuid(store: BlueprintDocStoreApi) {
	const doc = store.getState().doc;
	return doc.formOrder[doc.moduleOrder[0]][0];
}
afterEach(() => {
	toastStore.clear();
	vi.restoreAllMocks();
});
describe("Builder mutation commands", () => {
	// ── Pre-existing coverage ──────────────────────────────────────────────

	it("updateQuestion edits fields via uuid", () => {
		const { mutations, store } = setup(bp);
		mutations.updateField(Q_A, "text", {
			label: proseText("Renamed"),
		});

		// Cast to a loose variant-agnostic shape to read `label` — the domain
		// `Field` union includes variants (hidden) that omit label at the
		// type level, even though the reducer merges it unconditionally.
		const renamed = children(store, FORM1).find((q) => q.id === "a") as
			| {
					label?: ReturnType<typeof proseText>;
			  }
			| undefined;
		if (!renamed?.label || !store) {
			throw new Error("expected renamed field label and initialized store");
		}
		expect(printProseTemplate(renamed.label, store.getState().doc)).toBe(
			"Renamed",
		);
	});
	it("normalizes an explicit undefined field clear to JSON-stable null", () => {
		const { mutations, store } = setup(bp);
		assert(store);
		mutations.updateField(Q_A, "text", {
			hint: proseText("Temporary hint"),
		});
		store.getState().takeCommandBatches();
		mutations.updateField(Q_A, "text", {
			hint: undefined,
		});
		expect(
			(
				store.getState().doc.fields[Q_A] as {
					hint?: unknown;
				}
			).hint,
		).toBeUndefined();
		const commands = store.getState().peekCommandBatches();
		expect(commands).toEqual([
			[
				{
					kind: "updateField",
					uuid: Q_A,
					targetKind: "text",
					patch: {
						hint: null,
					},
				},
			],
		]);
		expect(JSON.parse(JSON.stringify(commands))).toEqual(commands);
	});
	it("renameQuestion rewrites the id in order", () => {
		const { mutations, store } = setup(bp);
		assert(store);
		mutations.renameField(Q_A, "alpha");
		const ids = children(store, FORM1).map((q) => q.id);
		expect(ids).toContain("alpha");
		expect(ids).not.toContain("a");
		expect(store.getState().peekCommandBatches()).toEqual([
			[
				{
					kind: "updateField",
					uuid: Q_A,
					targetKind: "text",
					patch: {
						id: "alpha",
					},
				},
			],
		]);
	});
	it("removeField drops the field from order", () => {
		const { mutations, store } = setup(bp);
		mutations.removeField(Q_B);
		expect(children(store, FORM1).map((q) => q.id)).toEqual(["a", "grp"]);
	});
	it("updateApp changes app-level fields", () => {
		const { mutations, store } = setup(bp);
		mutations.updateApp({
			app_name: "New",
		});
		expect(store.getState().doc.appName).toBe("New");
	});

	// ── addField ────────────────────────────────────────────────────────

	it("addField returns the new field's uuid", () => {
		const { mutations, store } = setup(bp);
		let returned = {
			ok: false,
			messages: [],
		} as AddCommitOutcome;
		{
			const formUuid = getFormUuid(store);
			returned = mutations.addField(formUuid, {
				id: "d",
				kind: "text",
				label: proseText("D"),
			});
		}

		// The outcome carries the minted uuid, matching the newly inserted
		// field in the form's children.
		assert(returned.ok);
		uuidSchema.parse(returned.uuid);
		const inserted = children(store, FORM1).find((q) => q.id === "d");
		expect(inserted?.uuid).toBe(returned.uuid);
	});
	it("addField with parentUuid inserts into a group", () => {
		const { mutations, store } = setup(bp);
		mutations.addField(Q_G, {
			id: "c2",
			kind: "text",
			label: proseText("C2"),
		});
		expect(children(store, Q_G).map((q) => q.id)).toEqual(["c", "c2"]);
	});
	it("addField with afterUuid/beforeUuid positions correctly", () => {
		const { mutations, store } = setup(bp);

		// Insert between `a` and `b` via `afterUuid`.
		{
			const formUuid = getFormUuid(store);
			mutations.addField(
				formUuid,
				{
					id: "a2",
					kind: "text",
					label: proseText("A2"),
				},
				{
					afterUuid: Q_A,
				},
			);
		}
		expect(children(store, FORM1).map((q) => q.id)).toEqual([
			"a",
			"a2",
			"b",
			"grp",
		]);

		// Insert before `b` — should land between `a2` and `b`.
		{
			const formUuid = getFormUuid(store);
			mutations.addField(
				formUuid,
				{
					id: "a3",
					kind: "text",
					label: proseText("A3"),
				},
				{
					beforeUuid: Q_B,
				},
			);
		}
		expect(children(store, FORM1).map((q) => q.id)).toEqual([
			"a",
			"a2",
			"a3",
			"b",
			"grp",
		]);
	});

	// ── moveField ─────────────────────────────────────────────────────────

	it("moveField with afterUuid reorders within the same parent", () => {
		const { mutations, store } = setup(bp);
		mutations.moveField(Q_A, {
			afterUuid: Q_B,
		});
		expect(children(store, FORM1).map((q) => q.id)).toEqual(["b", "a", "grp"]);
	});
	it("moveField with toParentUuid crosses parents", () => {
		const { mutations, store } = setup(bp);
		mutations.moveField(Q_A, {
			toParentUuid: Q_G,
		});

		// Top level should no longer contain `a`; group now has both `c` and `a`.
		expect(children(store, FORM1).map((q) => q.id)).toEqual(["b", "grp"]);
		expect(children(store, Q_G).map((q) => q.id)).toContain("a");
	});

	// ── duplicateQuestion ─────────────────────────────────────────────────

	it("duplicateQuestion returns { newPath, newUuid }", () => {
		const { mutations, store } = setup(bp);
		const dup = mutations.duplicateField(Q_A);
		expect(dup).toBeDefined();
		uuidSchema.parse(dup?.newUuid);
		// The duplicated field's path is top-level (no slashes) and its id
		// should be either `a` + dedup suffix.
		expect(dup?.newPath.startsWith("a")).toBe(true);
		// The new uuid should actually exist in the current form's children.
		const newUuid = dup?.newUuid;
		expect(children(store, FORM1).some((q) => q.uuid === newUuid)).toBe(true);
	});

	// ── renameQuestion conflict detection ─────────────────────────────────

	it("renameQuestion returns conflict: true when sibling id clashes", () => {
		const { mutations, store } = setup(bp);

		// Attempt to rename `a` → `b`, which already exists.
		const captured: {
			value?: ReturnType<typeof mutations.renameField>;
		} = {};
		captured.value = mutations.renameField(Q_A, "b");
		expect(captured.value?.conflict).toBe(true);
		// And the store should be unchanged — `a` is still present.
		expect(children(store, FORM1).map((q) => q.id)).toEqual(["a", "b", "grp"]);
	});
	it("renameQuestion is local even when another writer saves to the same property", () => {
		// Two fields in separate forms may save to the same case property.
		// Renaming one field id changes only its friendly form path; it must not
		// rename the peer or inspect the peer's sibling scope.
		const CP_M = testUuid("cp-mod-uuid");
		const CP_F1 = testUuid("cp-form-1-uuid");
		const CP_F2 = testUuid("cp-form-2-uuid");
		const CP_PRIMARY = testUuid("cp-primary-uuid");
		const CP_PEER = testUuid("cp-peer-uuid");
		const CP_BLOCKER = testUuid("cp-blocker-uuid");
		const CP_COLUMN = testUuid("cp-column-uuid");
		const peerDoc: BlueprintDoc = {
			appId: "t",
			appName: "Test",
			connectRoles: [],
			appSettings: { showSavedForms: false, showIncompleteForms: false },
			caseTypes: [
				{
					name: "patient",
					properties: [
						{
							name: "age",
							label: proseText("Age"),
						},
						{
							name: "age_new",
							label: proseText("Age new"),
						},
					],
				},
			],
			modules: {
				[CP_M]: {
					uuid: CP_M,
					id: "cp_m",
					name: "CPM",
					caseType: "patient",
					caseListConfig: resolveCaseListConfig({
						columns: [
							{
								uuid: CP_COLUMN,
								kind: "plain",
								field: "age",
								header: "Age",
							},
						],
						searchInputs: [],
					}),
				},
			},
			forms: {
				[CP_F1]: {
					uuid: CP_F1,
					id: "cp_f1",
					name: "F1",
					type: "followup",
					caseOperations: [
						{
							uuid: testUuid("cp-own-1"),
							id: "patient",
							action: "own",
							writes: [{ property: "age", value: term(formField(CP_PRIMARY)) }],
						},
					],
				},
				[CP_F2]: {
					uuid: CP_F2,
					id: "cp_f2",
					name: "F2",
					type: "followup",
					caseOperations: [
						{
							uuid: testUuid("cp-own-2"),
							id: "patient",
							action: "own",
							writes: [{ property: "age", value: term(formField(CP_PEER)) }],
						},
					],
				},
			},
			fields: {
				// Primary and peer each save to the same property, through their
				// own forms' own cases.
				[CP_PRIMARY]: {
					uuid: CP_PRIMARY,
					id: "age",
					kind: "text",
					label: proseText("Age"),
				} as BlueprintDoc["fields"][typeof CP_PRIMARY],
				[CP_PEER]: {
					uuid: CP_PEER,
					id: "age",
					kind: "text",
					label: proseText("Age"),
				} as BlueprintDoc["fields"][typeof CP_PEER],
				// This sibling blocks only a local rename of CP_PEER, not the
				// unrelated primary field in F1.
				[CP_BLOCKER]: {
					uuid: CP_BLOCKER,
					id: "age_new",
					kind: "text",
					label: proseText("Existing"),
				} as BlueprintDoc["fields"][typeof CP_BLOCKER],
			},
			moduleOrder: [CP_M],
			formOrder: {
				[CP_M]: [CP_F1, CP_F2],
			},
			fieldOrder: {
				[CP_F1]: [CP_PRIMARY],
				[CP_F2]: [CP_PEER, CP_BLOCKER],
			},
			fieldParent: {
				[CP_PRIMARY]: CP_F1,
				[CP_PEER]: CP_F2,
				[CP_BLOCKER]: CP_F2,
			},
		};
		const { mutations, store } = setup(peerDoc);
		const captured: {
			value?: ReturnType<typeof mutations.renameField>;
		} = {};
		captured.value = mutations.renameField(CP_PRIMARY, "age_new");
		expect(captured.value).toEqual({});

		// Only the selected field's local id changes.
		const state = store.getState();
		assert(state);
		expect(state.doc.fields[CP_PRIMARY]?.id).toBe("age_new");
		expect(state.doc.fields[CP_PEER]?.id).toBe("age");
		expect(state.doc.fields[CP_BLOCKER]?.id).toBe("age_new");
		// Both saves still read their questions.
		expect(
			[CP_PRIMARY, CP_PEER].map((uuid) =>
				fieldCaseWriteViews(state.doc, uuid).map((view) => view.property),
			),
		).toEqual([["age"], ["age"]]);
	});

	// ── updateApp undo ────────────────────────────────────────────────────

	it("updateApp renames the app in a single undo entry", () => {
		const { mutations, store } = setup(bp);
		store.getState().startTracking();
		mutations.updateApp({
			app_name: "Combo",
		});

		// ONE step: a single undo takes back the rename.
		expect(store.getState().canUndo).toBe(true);
		takeHistoryStep(store, "undo");
		expect(store.getState().doc.appName).not.toBe("Combo");
		expect(store.getState().canUndo).toBe(false);
	});

	// ── addForm returns uuid ──────────────────────────────────────────────

	it("addForm of a bare (fieldless) form is rejected — a form lands with its content", () => {
		const { mutations, store } = setup(bp);
		let returned = {
			ok: true,
			uuid: "",
		} as unknown as AddCommitOutcome;
		{
			const s = store.getState();
			assert(s);
			const moduleUuid = s.doc.moduleOrder[0];
			returned = mutations.addForm(moduleUuid, {
				uuid: testUuid("form-3-uuid"),
				id: "f2",
				name: "F2",
				type: "survey",
			});
		}
		assert(!returned.ok);
		expect(returned.messages.length).toBeGreaterThan(0);
		const s = store.getState();
		assert(s);
		expect(s.doc.forms[testUuid("form-3-uuid")]).toBeUndefined();
	});
	it("applyMany lands a new form together with its first field in one gated batch", () => {
		const { mutations, store } = setup(bp);
		{
			const s = store.getState();
			assert(s);
			const moduleUuid = s.doc.moduleOrder[0];
			mutations.applyMany([
				{
					kind: "addForm",
					moduleUuid,
					form: {
						uuid: testUuid("form-3-uuid"),
						id: "f2",
						name: "F2",
						type: "survey",
					},
				},
				{
					kind: "addField",
					parentUuid: testUuid("form-3-uuid"),
					field: {
						uuid: testUuid("q-n-0000-0000-0000-000000000000"),
						id: "note",
						kind: "text",
						label: proseText("Note"),
					} as never,
				},
			]);
		}
		const s = store.getState();
		assert(s);
		expect(s.doc.forms[testUuid("form-3-uuid")]).toBeDefined();
		expect(s.doc.forms[testUuid("form-3-uuid")].name).toBe("F2");
	});

	// ── addModule returns uuid ────────────────────────────────────────────

	it("createSurveyModule returns the new module's uuid, born with a form", () => {
		const { mutations, store } = setup(bp);
		let returned = {
			ok: false,
			messages: [],
		} as AddCommitOutcome;
		returned = mutations.createSurveyModule({
			name: "M1",
		});

		// A bare module would be rejected (NO_FORMS_OR_CASE_LIST); createSurveyModule
		// lands a survey form with it, so the commit is valid by construction.
		assert(returned.ok);
		uuidSchema.parse(returned.uuid);
		const s = store.getState();
		assert(s);
		expect(s.doc.modules[returned.uuid]).toBeDefined();
		expect(s.doc.modules[returned.uuid].name).toBe("M1");
		expect(s.doc.formOrder[returned.uuid]).toHaveLength(1);
	});

	// ── updateForm ────────────────────────────────────────────────────────

	it("updateForm patches camelCase fields on an existing form", () => {
		const { mutations, store } = setup(bp);
		{
			const formUuid = getFormUuid(store);
			mutations.updateForm(formUuid, {
				name: "Renamed Form",
			});
		}
		const s = store.getState();
		const formUuid = getFormUuid(store);
		expect(s?.doc.forms[formUuid].name).toBe("Renamed Form");
		expect(s?.peekCommandBatches()).toEqual([
			[
				{
					kind: "renameForm",
					uuid: formUuid,
					newId: "Renamed Form",
				},
			],
		]);
	});
	it("normalizes an explicit undefined form clear to JSON-stable null", () => {
		const { mutations, store } = setup(bp);
		assert(store);
		const formUuid = getFormUuid(store);
		mutations.updateForm(formUuid, {
			purpose: "Temporary purpose",
		});
		store.getState().takeCommandBatches();
		mutations.updateForm(formUuid, {
			purpose: undefined,
		});
		expect(store.getState().doc.forms[formUuid].purpose).toBeUndefined();
		const commands = store.getState().peekCommandBatches();
		expect(commands).toEqual([
			[
				{
					kind: "updateForm",
					uuid: formUuid,
					patch: {
						purpose: null,
					},
				},
			],
		]);
		expect(JSON.parse(JSON.stringify(commands))).toEqual(commands);
	});
	it("adds a delivery and its distinct recipient question together, and runs both repeat rows", () => {
		const initial: BlueprintDoc = {
			...bp,
			connectRoles: ["deliver"],
			appSettings: { ...bp.appSettings, runsOnlyOn: "android" },
			fields: {
				...bp.fields,
				[Q_G]: {
					uuid: Q_G,
					kind: "repeat",
					id: "visits",
					label: proseText("Visits"),
					repeat_mode: "user_controlled",
				},
				[Q_C]: {
					uuid: Q_C,
					kind: "text",
					id: "recipient_id",
					label: proseText("Old recipient"),
				},
			},
		};
		const { mutations, store } = setup(initial);
		const created = mutations.addDeliveryWithRecipient(Q_G, "visit", 0);
		assert(created.ok);
		const [recipient, delivery, existing] = children(store, Q_G);
		assert(
			recipient.kind === "text" &&
				delivery.kind === "connect_activity" &&
				delivery.activity.kind === "delivery",
		);
		expect(existing).toEqual(initial.fields[Q_C]);
		expect(recipient.id).not.toBe(existing.id);
		expect(delivery.uuid).toBe(created.uuid);
		expect(delivery.activity.entityId).toMatchObject({
			kind: "term",
			term: { kind: "field", uuid: recipient.uuid },
		});
		expect(
			store
				.getState()
				.peekCommandBatches()
				.map((batch) => batch.map((command) => command.kind)),
		).toEqual([["addField", "addField"]]);
		takeHistoryStep(store, "undo");
		expect(children(store, Q_G)).toEqual([initial.fields[Q_C]]);
		takeHistoryStep(store, "redo");
		mutations.renameField(recipient.uuid, "person");
		expect(store.getState().doc.fields[recipient.uuid].id).toBe("person");

		const input = buildEngineInput(store.getState().doc, FORM1, null);
		assert(input);
		const engine = new FormEngine(input);
		// A worker-added repeat opens with no rows; the worker adds each one.
		engine.addRepeat("/data/visits");
		engine.setValue("/data/visits[0]/person", "Mira");
		engine.addRepeat("/data/visits");
		expect(engine.validateAll()).toBe(false);
		engine.setValue("/data/visits[1]/person", "Mira");
		expect(engine.validateAll()).toBe(false);
		engine.setValue("/data/visits[1]/person", "Amina");
		expect(engine.validateAll()).toBe(true);
		expect(
			engine
				.computeSubmissionMutation({
					entryKey: "0fd69353-5355-4c2b-b46f-d44674d5e149",
				})
				.activities?.map(
					(activity) => activity.kind === "delivery" && activity.entityId,
				),
		).toEqual(["Mira", "Amina"]);
		engine.setValue("/data/visits[0]/person", "Amina");
		expect(engine.validateAll()).toBe(false);
		engine.removeRepeat("/data/visits", 1);
		expect(engine.validateAll()).toBe(true);
	});
	it("edits an activity at its position and refuses a stale form-level Connect write", () => {
		const { mutations, store } = setup(connectBp);
		const activity = {
			kind: "learning-module",
			name: "Introduction",
			description: "Refined content",
			estimatedHours: 9,
		} as const;
		const stale = mutations.inline.updateForm(FORM1, {
			connect: null,
		} as never);
		expect(stale.ok).toBe(false);
		expect(store.getState().peekCommandBatches()).toEqual([]);
		// Connect cannot store a module with no description.
		expect(
			mutations.inline.updateField(LESSON, "connect_activity", {
				activity: { ...activity, description: "" },
			}).ok,
		).toBe(false);
		expect(store.getState().peekCommandBatches()).toEqual([]);
		expect(
			mutations.inline.updateField(LESSON, "connect_activity", { activity }),
		).toEqual({ ok: true });
		expect(store.getState().doc.fields[LESSON]).toMatchObject({
			id: "intro",
			activity,
		});
		expect(store.getState().doc.fieldOrder[FORM1]).toEqual(
			connectBp.fieldOrder[FORM1],
		);
		expect(store.getState().peekCommandBatches()).toEqual([
			[
				{
					kind: "updateField",
					uuid: LESSON,
					targetKind: "connect_activity",
					patch: { activity },
				},
			],
		]);
	});
	it("setFormMedia sets and clears form media through explicit nulls", () => {
		const { mutations, store } = setup(bp);
		const formUuid = getFormUuid(store);
		mutations.setFormMedia(formUuid, {
			icon: testMediaAssetId("image-asset"),
			audioLabel: testMediaAssetId("audio-asset"),
		});
		expect(store.getState().doc.forms[formUuid]).toMatchObject({
			icon: testMediaAssetId("image-asset"),
			audioLabel: testMediaAssetId("audio-asset"),
		});
		mutations.setFormMedia(formUuid, {
			icon: null,
			audioLabel: testMediaAssetId("audio-asset"),
		});
		const form = store.getState().doc.forms[formUuid];
		expect(form?.icon).toBeUndefined();
		expect(form?.audioLabel).toBe(testMediaAssetId("audio-asset"));
	});
	it("setModuleMedia sets and clears module media through explicit nulls", () => {
		// Mirrors `setFormMedia`: the dedicated `setModuleMedia` kind carries
		// an explicit `MediaAssetId | null` per slot so a clear survives JSON over
		// the SSE wire (a generic `updateModule` patch would encode the clear
		// as `{ key: undefined }`, which `JSON.stringify` drops). The reducer
		// maps `null → undefined`, so a cleared slot drops off the module.
		const { mutations, store } = setup(bp);
		mutations.setModuleMedia(MOD1, {
			icon: testMediaAssetId("image-asset"),
			audioLabel: testMediaAssetId("audio-asset"),
		});
		expect(store.getState().doc.modules[MOD1]).toMatchObject({
			icon: testMediaAssetId("image-asset"),
			audioLabel: testMediaAssetId("audio-asset"),
		});
		mutations.setModuleMedia(MOD1, {
			icon: null,
			audioLabel: testMediaAssetId("audio-asset"),
		});
		const mod = store.getState().doc.modules[MOD1];
		expect(mod?.icon).toBeUndefined();
		expect(mod?.audioLabel).toBe(testMediaAssetId("audio-asset"));
	});
	it("setAppLogo sets and clears the app logo through an explicit null", () => {
		// The doc's `logo` slot is `.optional()` (no stored `null`), so a
		// clear must DROP the key — the `setAppLogo` payload carries an
		// explicit `MediaAssetId | null` and the reducer maps `null → undefined`.
		// Unlike the entity-scoped media mutations, `setAppLogo` takes no
		// uuid (the logo is a single app-level slot), so there is no
		// unresolved-uuid guard to exercise.
		const { mutations, store } = setup(bp);
		mutations.setAppLogo(testMediaAssetId("logo-asset"));
		expect(store.getState().doc.logo).toBe(testMediaAssetId("logo-asset"));
		mutations.setAppLogo(null);
		expect(store.getState().doc.logo).toBeUndefined();
	});

	// ── removeForm ────────────────────────────────────────────────────────

	it.each(["remove link", "clear target", "remove form"] as const)(
		"can undo and redo a saved shared lookup through the ordinary commit gate (%s)",
		(edit) => {
			const built = buildDoc({
				caseTypes: [{ name: "patient", properties: [] }],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: {
							...caseListConfig([{ field: "case_name", header: "Name" }]),
							selection: { kind: "multiple", maximum: 4 },
						},
						forms: [
							{
								uuid: FORM1,
								name: "Review",
								type: "followup",
								fields: [
									{ uuid: Q_A, kind: "text", id: "contact", label: "Contact" },
								],
							},
							{
								uuid: FORM2,
								name: "Check",
								type: "followup",
								fields: [
									{ uuid: Q_B, kind: "text", id: "note", label: "Note" },
								],
							},
						],
					},
				],
			});
			const link = {
				target: { kind: "expression" as const, expr: term(formField(Q_A)) },
				targetType: "patient",
				relationship: "child" as const,
			};
			const own = built.forms[FORM1].caseOperations?.[0];
			if (own?.action !== "own") throw new Error("Missing the shared change.");
			const doc = editDoc(built, (doc) => {
				const shared = doc.forms[FORM1].caseOperations?.[0];
				if (shared?.action !== "own")
					throw new Error("Missing the shared change.");
				shared.links = [
					{ ...link, identifier: "home" },
					{ ...link, identifier: "guardian" },
				];
			});
			const { store, mutations } = setup(doc);
			const change =
				edit === "remove form"
					? mutations.removeForm(FORM1)
					: mutations.commitMany([
							{
								kind: "updateForm",
								uuid: FORM1,
								patch: {},
								caseOperationPatch:
									edit === "remove link"
										? {
												operation: "remove-link",
												uuid: own.uuid,
												identifier: "home",
											}
										: {
												operation: "update-link",
												uuid: own.uuid,
												identifier: "home",
												patch: { target: null },
											},
							},
						]);
			expect(change).toEqual({ ok: true });
			const edited = toPersistableDoc(store.getState().doc);
			const access = {
				canEdit: true,
				lookupCommitState: {
					kind: "unmanaged",
					lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
				},
			} as const;
			expect(runHistoryStep(store.getState(), "undo", access)).toMatchObject({
				kind: "applied",
			});
			const restored = toPersistableDoc(store.getState().doc);
			expect(restored.forms[FORM1].caseOperations?.[0]?.links).toEqual([
				{ ...link, identifier: "home", nativeIndex: "lookup" },
				{
					...link,
					identifier: "guardian",
					...(edit === "remove form" && { nativeIndex: "lookup" }),
				},
			]);
			expect(runHistoryStep(store.getState(), "redo", access)).toMatchObject({
				kind: "applied",
			});
			expect(toPersistableDoc(store.getState().doc)).toEqual(edited);

			// The same batches have to replay from storage without a local
			// history stack or a special allowance for Undo.
			const batches = store.getState().peekCommandBatches();
			expect(batches).toHaveLength(3);
			let replay = doc;
			for (const [i, batch] of batches.entries()) {
				const checked = mutationCommitVerdict(
					replay,
					JSON.parse(JSON.stringify(batch)),
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				if (!checked.ok) throw new Error(JSON.stringify(checked.findings));
				replay = checked.nextDoc;
				expect(toPersistableDoc(replay)).toEqual(i === 1 ? restored : edited);
			}
		},
	);

	it("removeForm drops the form entity and its formOrder entry", () => {
		const { mutations, store } = setup(bp);
		let formUuid: Uuid = "" as Uuid;
		formUuid = getFormUuid(store);
		mutations.removeForm(formUuid);
		const s = store.getState();
		expect(s?.doc.forms[formUuid]).toBeUndefined();
		// The module's formOrder should no longer reference the removed form.
		const moduleUuid = s?.doc.moduleOrder[0] ?? ("" as Uuid);
		expect(s?.doc.formOrder[moduleUuid]).not.toContain(formUuid);
	});

	// ── updateModule ──────────────────────────────────────────────────────

	it("updateModule patches fields on an existing module", () => {
		const { mutations, store } = setup(bp);
		{
			const s = store.getState();
			const moduleUuid = s?.doc.moduleOrder[0];
			if (!moduleUuid) return;
			mutations.updateModule(moduleUuid, {
				name: "Renamed Module",
			});
		}
		const s = store.getState();
		const moduleUuid = s?.doc.moduleOrder[0] ?? ("" as Uuid);
		expect(s?.doc.modules[moduleUuid].name).toBe("Renamed Module");
	});
	it("creates and reorders submenus with stable sibling anchors", () => {
		const { mutations, store } = setup(bp);
		let firstChild = "" as Uuid;
		let secondChild = "" as Uuid;
		{
			const first = mutations.createSurveyModule({
				name: "First child",
				parentModuleUuid: MOD1,
				after: null,
			});
			assert(first.ok);
			firstChild = first.uuid;
			const second = mutations.createSurveyModule({
				name: "Second child",
				parentModuleUuid: MOD1,
				after: firstChild,
			});
			assert(second.ok);
			secondChild = second.uuid;
		}
		mutations.moveModule(secondChild, {
			after: null,
		});
		const state = store.getState();
		expect(state?.doc.moduleOrder.slice(0, 3)).toEqual([
			MOD1,
			secondChild,
			firstChild,
		]);
		expect(state?.doc.modules[secondChild].parentModuleUuid).toBe(MOD1);
	});
	it("names child menus before refusing parent removal", () => {
		const { mutations, store } = setup(bp);
		let childUuid = "" as Uuid;
		{
			const child = mutations.createSurveyModule({
				name: "Follow-up menu",
				parentModuleUuid: MOD1,
				after: null,
			});
			assert(child.ok);
			childUuid = child.uuid;
		}
		const outcome = mutations.removeModule(MOD1);
		expect(outcome?.ok).toBe(false);
		if (outcome === undefined || outcome.ok) {
			throw new Error("parent removal unexpectedly committed");
		}
		expect(outcome.messages.join(" ")).toContain('"Follow-up menu"');
		expect(outcome.messages.join(" ")).toContain("Move or remove");
		expect(store.getState().doc.modules[childUuid]).toBeDefined();
		expect(store.getState().doc.modules[MOD1]).toBeDefined();
	});

	// ── removeModule ──────────────────────────────────────────────────────

	it("removeModule drops the module entity and its moduleOrder entry", () => {
		const { mutations, store } = setup(bp);

		/* Add a second module first — removing the app's ONLY module would
		 * re-introduce NO_MODULES and the gate rightly rejects it (pinned
		 * below). createSurveyModule lands it valid (a form comes with it). */
		let secondUuid: Uuid = "" as Uuid;
		{
			const added = mutations.createSurveyModule({
				name: "M1",
			});
			assert(added.ok);
			secondUuid = added.uuid;
		}
		mutations.removeModule(secondUuid);
		const s = store.getState();
		expect(s?.doc.modules[secondUuid]).toBeUndefined();
		expect(s?.doc.moduleOrder).not.toContain(secondUuid);
	});
	it("removeModule of the app's ONLY module is rejected — it would re-introduce NO_MODULES", () => {
		const { mutations, store } = setup(bp);
		let moduleUuid: Uuid = "" as Uuid;
		let outcome: {
			ok: boolean;
		} = {
			ok: true,
		};
		{
			const firstUuid = store.getState().doc.moduleOrder[0];
			if (!firstUuid) return;
			moduleUuid = firstUuid;
			outcome = mutations.removeModule(moduleUuid);
		}
		expect(outcome.ok).toBe(false);
		const s = store.getState();
		expect(s?.doc.modules[moduleUuid]).toBeDefined();
	});

	// ── Granular case-type catalog ────────────────────────────────────────

	it("commitMany creates and retires catalog records without a whole-catalog setter", () => {
		const { mutations, store } = setup(bp);
		mutations.commitMany([
			{
				kind: "declareCaseType",
				caseType: "patient",
			},
			{
				kind: "declareCaseType",
				caseType: "visit",
			},
		]);
		const s = store.getState();
		expect(s?.doc.caseTypes).toEqual([
			{
				name: "patient",
				properties: [],
			},
			{
				name: "visit",
				properties: [],
			},
		]);
		mutations.commitMany([
			{
				kind: "retireCaseType",
				caseType: "patient",
			},
			{
				kind: "retireCaseType",
				caseType: "visit",
			},
		]);
		expect(store.getState().doc.caseTypes).toBeNull();
	});

	// ── updateCaseProperty ───────────────────────────────────────────────

	it("updateCaseProperty updates a property on a case type", () => {
		const { mutations, store } = setup(bp);
		mutations.commitMany([
			{
				kind: "declareCaseType",
				caseType: "person",
			},
			{
				kind: "addCaseProperty",
				caseType: "person",
				property: {
					name: "dob",
					label: proseText("Date of Birth"),
					data_type: "text",
				},
			},
			{
				kind: "addCaseProperty",
				caseType: "person",
				property: {
					name: "age",
					label: proseText("Age"),
					data_type: "int",
				},
			},
		]);
		mutations.updateCaseProperty("person", "dob", {
			data_type: "date",
		});
		const s = store.getState();
		const personType = s?.doc.caseTypes?.find((ct) => ct.name === "person");
		const dob = personType?.properties.find((p) => p.name === "dob");
		expect(dob?.data_type).toBe("date");
		// Ensure the other property is untouched.
		const age = personType?.properties.find((p) => p.name === "age");
		expect(age?.data_type).toBe("int");
	});
	it("updateCaseProperty on a non-existent case type is a silent no-op", () => {
		const { mutations, store } = setup(bp);
		mutations.commitMany([
			{
				kind: "declareCaseType",
				caseType: "person",
			},
			{
				kind: "addCaseProperty",
				caseType: "person",
				property: {
					name: "dob",
					label: proseText("DOB"),
					data_type: "text",
				},
			},
		]);

		// Should not throw even though "animal" doesn't exist.
		expect(() => {
			mutations.updateCaseProperty("animal", "dob", {
				data_type: "date",
			});
		}).not.toThrow();

		// Case types should be unchanged.
		const s = store.getState();
		expect(s?.doc.caseTypes).toEqual([
			{
				name: "person",
				properties: [
					{
						name: "dob",
						label: proseText("DOB"),
						data_type: "text",
					},
				],
			},
		]);
	});
	it("updateCaseProperty on a non-existent property is a silent no-op", () => {
		const { mutations, store } = setup(bp);
		mutations.commitMany([
			{
				kind: "declareCaseType",
				caseType: "person",
			},
			{
				kind: "addCaseProperty",
				caseType: "person",
				property: {
					name: "dob",
					label: proseText("DOB"),
					data_type: "text",
				},
			},
		]);

		// Should not throw even though "nonexistent" doesn't exist.
		expect(() => {
			mutations.updateCaseProperty("person", "nonexistent", {
				label: proseText("Nope"),
			});
		}).not.toThrow();

		// Case types should be unchanged.
		const s = store.getState();
		expect(s?.doc.caseTypes).toEqual([
			{
				name: "person",
				properties: [
					{
						name: "dob",
						label: proseText("DOB"),
						data_type: "text",
					},
				],
			},
		]);
	});

	// ── applyMany ─────────────────────────────────────────────────────────

	it("applyMany collapses two mutations into a single undo entry", () => {
		const { mutations, store } = setup(bp);
		store.getState().startTracking();
		// Both independent edits must belong to the same undo step.
		mutations.applyMany([
			{
				kind: "setAppName",
				name: "Batched",
			},
			{
				kind: "updateField",
				uuid: Q_A,
				targetKind: "text",
				patch: {
					label: proseText("Batched field"),
				},
			},
		]);
		const s = store.getState();
		expect(s?.doc.appName).toBe("Batched");
		expect(s?.doc.fields[Q_A]).toMatchObject({
			label: proseText("Batched field"),
		});
		takeHistoryStep(store, "undo");
		expect(store.getState().doc.appName).toBe("Test");
		expect(store.getState().doc.fields[Q_A]).toMatchObject({
			label: proseText("A"),
		});
		expect(store.getState().canUndo).toBe(false);
	});

	// ── moveField collision admission ───────────────────────────────────

	it("moveField rejects a destination sibling-id collision without renaming", () => {
		// Use the fixture that has form F0 with [a, b, grp > [c]].
		// Add a field with id "a" inside the group, then move Q_A into the
		// group. The move preserves local field id, so admission rejects the
		// collision instead of inventing a new id.
		const { mutations, store } = setup(bp);
		mutations.addField(Q_G, {
			id: "a",
			kind: "text",
			label: proseText("duplicate-a"),
		});
		const captured: {
			value?: ReturnType<typeof mutations.moveField>;
		} = {};
		captured.value = mutations.moveField(Q_A, {
			toParentUuid: Q_G,
		});
		expect(captured.value).toBeDefined();
		expect(captured.value?.ok).toBe(false);
		expect(store.getState().doc.fields[Q_A].id).toBe("a");
		expect(store.getState().doc.fieldParent[Q_A]).toBe(FORM1);
	});

	// ── moveField — extra options ─────────────────────────────────────────

	it("moveField with beforeUuid reorders within the same parent", () => {
		const { mutations, store } = setup(bp);
		mutations.moveField(Q_B, {
			beforeUuid: Q_A,
		});
		expect(children(store, FORM1).map((q) => q.id)).toEqual(["b", "a", "grp"]);
	});
	it("moveField with toIndex reorders to the specified slot", () => {
		const { mutations, store } = setup(bp);
		mutations.moveField(Q_A, {
			toIndex: 1,
		});
		expect(children(store, FORM1).map((q) => q.id)).toEqual(["b", "a", "grp"]);
	});

	// ── convertField ─────────────────────────────────────────────────────

	describe("convertField", () => {
		it("swaps the kind and reflects the new kind in doc state", () => {
			// Q_A starts as `text`; `text` can convert to `secret` per the registry.
			// Snapshot the pre-dispatch kind and pin the fixture invariant so
			// a future fixture drift (e.g. Q_A seeded as `"secret"`) can't mask
			// a no-op short-circuit inside the reducer — `convertField` returns
			// early when source kind already equals target kind.
			const { mutations, store } = setup(bp);
			const before = store.getState().doc.fields[Q_A]?.kind;
			// Pin the fixture invariant — if this fails the test below doesn't
			// prove anything meaningful about the dispatch.
			expect(before).toBe("text");
			mutations.convertField(Q_A, "secret");
			const after = store.getState().doc.fields[Q_A]?.kind;
			expect(after).toBe("secret");
			// Guard against the reducer no-op path masking a successful dispatch —
			// the kind MUST have changed, not merely equal the target by accident.
			expect(after).not.toBe(before);

			// The field's semantic id should be preserved across the kind swap.
			const converted = store.getState().doc.fields[Q_A];
			expect(converted?.id).toBe("a");
		});
		it("seeds the starter option pair on text → single_select", () => {
			// The select schemas require `.min(1)` options the text source
			// can't carry, and the convert menu has no option-authoring step —
			// the hook attaches the same starter pair a picker-inserted select
			// gets, fully minted (uuid + order) at dispatch so the reducer
			// never invents identity.
			const { mutations, store } = setup(bp);
			expect(store.getState().doc.fields[Q_A]?.kind).toBe("text");
			mutations.convertField(Q_A, "single_select");
			const converted = store.getState().doc.fields[Q_A];
			expect(converted?.kind).toBe("single_select");
			const options =
				converted?.kind === "single_select" &&
				converted.optionsSource.kind === "inline"
					? converted.optionsSource.options
					: [];
			expect(options.map((o) => o.value)).toEqual(["option_1", "option_2"]);
			for (const opt of options) {
				expect(opt.uuid).toBeTruthy();
			}
		});
		it("births text → hidden holding neither value slot", () => {
			// A conversion that carries nothing lands the way a
			// picker-inserted hidden is born: a valid hidden value that stays
			// blank, with no calculation or default seeded on its behalf.
			const { mutations, store } = setup(bp);
			const outcome = mutations.convertField(Q_A, "hidden");
			expect(outcome.ok).toBe(true);
			const converted = store.getState().doc.fields[Q_A];
			expect(converted?.kind).toBe("hidden");
			expect(converted).not.toHaveProperty("default_value");
			expect(converted).not.toHaveProperty("calculate");
			expect(converted).not.toHaveProperty("label");
		});
		it("keeps a carried starting value as the converted hidden field's only source", () => {
			// A text field with a default converts into a set-once hidden
			// value: the default carries across and no calculation is seeded
			// beside it, so the converted field never holds both slots.
			const withDefault = buildDoc({
				appId: "t",
				appName: "Test",
				modules: [
					{
						uuid: MOD1,
						name: "M0",
						forms: [
							{
								uuid: FORM1,
								name: "F0",
								type: "survey",
								fields: [
									{
										uuid: Q_A,
										kind: "text",
										id: "a",
										label: "A",
										default_value: term(literal("seed")),
									},
								],
							},
						],
					},
				],
			});
			const { mutations, store } = setup(withDefault);
			mutations.convertField(Q_A, "hidden");
			const converted = store.getState().doc.fields[Q_A];
			expect(converted?.kind).toBe("hidden");
			expect(
				converted && "default_value" in converted
					? converted.default_value
					: undefined,
			).toEqual(term(literal("seed")));
			expect(
				converted && "calculate" in converted ? converted.calculate : undefined,
			).toBeUndefined();
		});
		it("no-ops silently when uuid is unknown", () => {
			// An unrecognized uuid must not throw and must leave the store
			// unchanged — matches the fail-open contract the other mutation
			// methods follow. The hook also promises a `console.warn` on
			// every unresolved uuid (`console`, NOT the structured logger:
			// this hook is client-only and the logger's production path
			// throws in the browser). That warning is the ONLY observability
			// the fail-open contract offers, so we spy on it here to lock
			// the contract against a future refactor dropping the
			// `warnUnresolved` call.
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const { mutations, store } = setup(bp);
			const before = store.getState().doc.fields[Q_A]?.kind;
			expect(() => {
				mutations.convertField(testUuid("bogus-uuid-convert"), "secret");
			}).not.toThrow();

			// Existing field is untouched.
			const after = store.getState().doc.fields[Q_A]?.kind;
			expect(after).toBe(before);
			// Order is also unchanged.
			expect(children(store, FORM1).map((q) => q.id)).toEqual([
				"a",
				"b",
				"grp",
			]);

			// Lock the fail-open contract: the warn must fire and include both
			// `uuid` and `toKind` so a dev debugging a silent no-op can tell
			// which call site produced it.
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining(
					"[useBlueprintMutations.convertField] unresolved uuid",
				),
				expect.objectContaining({
					uuid: testUuid("bogus-uuid-convert"),
					toKind: "secret",
				}),
			);
			warn.mockRestore();
		});
	});

	// ── Unresolved uuid no-op ─────────────────────────────────────────────

	it("unresolved uuid silently no-ops (no throw)", () => {
		// Every unresolved dispatch console.warns; silence the expected
		// noise while keeping the no-throw + unchanged-store assertions.
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { mutations, store } = setup(bp);
		expect(() => {
			// Bogus uuids should all silently no-op.
			mutations.updateField(testUuid("bogus-uuid"), "text", {
				label: proseText("x"),
			});
			mutations.removeField(testUuid("bogus-uuid"));
			mutations.renameField(testUuid("bogus-uuid"), "also_nope");
			mutations.moveField(testUuid("bogus-uuid"), {});
			mutations.duplicateField(testUuid("bogus-uuid"));
			mutations.addField(testUuid("bogus-parent"), {
				id: "should_not_exist",
				kind: "text",
				label: proseText("Nope"),
			});
			mutations.updateForm(testUuid("bogus-uuid"), {
				name: "nope",
			});
			mutations.removeForm(testUuid("bogus-uuid"));
			mutations.updateModule(testUuid("bogus-uuid"), {
				name: "nope",
			});
			mutations.removeModule(testUuid("bogus-uuid"));
			mutations.addForm(testUuid("bogus-module"), {
				uuid: "form-6-uuid",
				id: "nope",
				name: "nope",
				type: "survey",
			});
		}).not.toThrow();
		warn.mockRestore();

		// Store should be unchanged.
		expect(children(store, FORM1).map((q) => q.id)).toEqual(["a", "b", "grp"]);
	});
});

// ── Commit gate (complete phase) ──────────────────────────────────────────
//
// The dedicated gating coverage. The
// verdict semantics themselves are pinned in
// `lib/doc/__tests__/commitVerdicts.test.ts`; what must hold HERE is the
// command admission: a rejected dispatch never reaches the store, the method
// returns its no-op shape, and the rejection surfaces as an error toast.

describe("Builder command admission", () => {
	it("rejects an edit whose complete candidate has a finding: store untouched, no-op return, error toast", () => {
		toastStore.clear();
		const { mutations, store } = setup(bp);
		let returned = {
			ok: true,
			uuid: "unset" as Uuid,
		} as AddCommitOutcome;
		{
			const s = store.getState();
			assert(s);
			// The resulting candidate has an empty survey form, so the absolute
			// gate rejects its EMPTY_FORM finding.
			returned = mutations.addForm(s.doc.moduleOrder[0], {
				uuid: testUuid("form-gated-uuid"),
				id: "gated",
				name: "Gated",
				type: "survey",
			});
		}

		// The rejection is honest — no fabricated uuid, the findings ride
		// along for inline display.
		assert(!returned.ok);
		expect(returned.messages[0]).toContain("doesn't have any fields");
		const s = store.getState();
		expect(s?.doc.forms[testUuid("form-gated-uuid")]).toBeUndefined();
		// The rejection surfaced person-to-person, not silently — each
		// finding rides the toast's structured lines.
		const toast = toastStore.toasts.at(-1);
		expect(toast?.severity).toBe("error");
		expect(toast?.title).toBe("Change not applied");
		expect(toast?.lines?.[0]).toContain("doesn't have any fields");
		toastStore.clear();
	});
	it("inline flavor: same rejection, same no-op return, NO toast (the caller presents it)", () => {
		toastStore.clear();
		const { mutations, store } = setup(bp);
		let returned = {
			ok: true,
			uuid: "unset" as Uuid,
		} as AddCommitOutcome;
		{
			const s = store.getState();
			assert(s);
			returned = mutations.inline.addForm(s.doc.moduleOrder[0], {
				uuid: testUuid("form-gated-inline-uuid"),
				id: "gated_inline",
				name: "Gated Inline",
				type: "survey",
			});
		}

		// Identical gate semantics — findings returned for the caller's
		// contextual surface…
		assert(!returned.ok);
		expect(returned.messages[0]).toContain("doesn't have any fields");
		const s = store.getState();
		expect(s?.doc.forms[testUuid("form-gated-inline-uuid")]).toBeUndefined();
		// …and the toast stays quiet: one rejection, one presentation.
		expect(toastStore.toasts).toHaveLength(0);
	});
	it("reviews the exact candidate without committing it", () => {
		toastStore.clear();
		const { mutations, store } = setup(bp);
		const formUuid = testUuid("form-reviewed-without-commit");
		const state = store.getState();
		assert(state);
		const outcome = mutations.inline.reviewMany([
			{
				kind: "addForm",
				moduleUuid: state.doc.moduleOrder[0],
				form: {
					uuid: formUuid,
					id: "reviewed",
					name: "Reviewed",
					type: "survey",
				},
				after: null,
			},
		]);
		assert(!outcome.ok);
		expect(outcome.messages[0]).toContain("doesn't have any fields");
		expect(outcome.findings?.[0]).toMatchObject({
			code: "EMPTY_FORM",
			scope: "form",
			location: {
				formUuid,
			},
		});
		expect(store.getState().doc.forms[formUuid]).toBeUndefined();
		expect(toastStore.toasts).toHaveLength(0);
	});
	it("returns a passing review without changing the live document", () => {
		const { mutations, store } = setup(bp);
		const outcome = mutations.inline.reviewMany([
			{
				kind: "setAppName",
				name: "Reviewed name",
			},
		]);
		expect(outcome).toEqual({
			ok: true,
		});
		expect(store.getState().doc.appName).toBe("Test");
	});
	it("dispatches a clean edit unchanged (the gate is transparent on pass)", () => {
		toastStore.clear();
		const { mutations, store } = setup(bp);
		{
			const s = store.getState();
			assert(s);
			mutations.updateModule(s.doc.moduleOrder[0], {
				name: "Renamed Module",
			});
		}
		const s = store.getState();
		assert(s);
		expect(s.doc.modules[s.doc.moduleOrder[0]]?.name).toBe("Renamed Module");
		expect(toastStore.toasts).toHaveLength(0);
	});
	it("retains structured automation findings for an inline gate refusal", () => {
		const automationUuid = testUuid("hook-gate-automation");
		const updateUuid = testUuid("hook-gate-update");
		const automation: Automation = {
			uuid: automationUuid,
			kind: "case-update",
			name: "Existing rule",
			caseType: "visit",
			criteriaOperator: "all",
			criteria: [],
			setupOnlyCriteria: [],
			updates: [
				{
					uuid: updateUuid,
					target: {
						scope: "case",
						property: "state",
					},
					value: {
						kind: "literal",
						value: "resolved",
					},
				},
			],
			closeCase: false,
		};
		const automationDoc: BlueprintDoc = {
			...bp,
			caseTypes: [
				{
					name: "visit",
					properties: [
						{
							name: "state",
							label: proseText("State"),
							data_type: "text",
						},
					],
				},
			],
			automations: {
				[automationUuid]: automation,
			},
			automationOrder: [automationUuid],
		};
		const { mutations, store } = setup(automationDoc);
		const duplicateUuid = testUuid("hook-gate-automation-duplicate");
		const outcome = mutations.inline.addAutomation({
			...automation,
			uuid: duplicateUuid,
			updates: [
				{
					...automation.updates[0],
					uuid: testUuid("hook-gate-update-duplicate"),
				},
			],
		});
		assert(!outcome.ok);
		expect(outcome.findings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "AUTOMATION_INVALID",
					details: {
						automationUuid: duplicateUuid,
						path: "name",
					},
				}),
			]),
		);
		expect(store.getState().doc.automations?.[duplicateUuid]).toBeUndefined();
	});
	it("atomically refuses stale full automation replacement and removal", () => {
		const automationUuid = testUuid("hook-automation");
		const updateUuid = testUuid("hook-automation-update");
		const automation: Automation = {
			uuid: automationUuid,
			kind: "case-update",
			name: "Original rule",
			caseType: "visit",
			criteriaOperator: "all",
			criteria: [],
			setupOnlyCriteria: [],
			updates: [
				{
					uuid: updateUuid,
					target: {
						scope: "case",
						property: "state",
					},
					value: {
						kind: "literal",
						value: "resolved",
					},
				},
			],
			closeCase: false,
		};
		const automationDoc: BlueprintDoc = {
			...bp,
			caseTypes: [
				{
					name: "visit",
					properties: [
						{
							name: "state",
							label: proseText("State"),
							data_type: "text",
						},
					],
				},
			],
			automations: {
				[automationUuid]: automation,
			},
			automationOrder: [automationUuid],
		};
		const { mutations, store } = setup(automationDoc);
		const openedFingerprint = JSON.stringify(automation);
		mutations.updateAutomation({
			uuid: automationUuid,
			targetKind: "case-update",
			patch: {
				name: "Peer rename",
			},
		});
		const replaceOutcome = mutations.replaceAutomation(
			{
				...automation,
				name: "My rename",
			},
			openedFingerprint,
		);
		const removeOutcome = mutations.removeAutomation(
			automationUuid,
			openedFingerprint,
		);
		expect(replaceOutcome).toMatchObject({
			ok: false,
			messages: [expect.stringContaining("changed while you were editing")],
		});
		expect(removeOutcome).toMatchObject({
			ok: false,
			messages: [expect.stringContaining("changed while you were editing")],
		});
		expect(store.getState().doc.automations?.[automationUuid]?.name).toBe(
			"Peer rename",
		);
	});
	it("captures the current automation kind in a successful Builder removal", () => {
		const automationUuid = testUuid("hook-remove-automation");
		const automation: Automation = {
			uuid: automationUuid,
			kind: "case-update",
			name: "Remove this rule",
			caseType: "visit",
			criteriaOperator: "all",
			criteria: [],
			setupOnlyCriteria: [],
			updates: [
				{
					uuid: testUuid("hook-remove-automation-update"),
					target: {
						scope: "case",
						property: "state",
					},
					value: {
						kind: "literal",
						value: "resolved",
					},
				},
			],
			closeCase: false,
		};
		const automationDoc: BlueprintDoc = {
			...bp,
			caseTypes: [
				{
					name: "visit",
					properties: [
						{
							name: "state",
							label: proseText("State"),
							data_type: "text",
						},
					],
				},
			],
			automations: {
				[automationUuid]: automation,
			},
			automationOrder: [automationUuid],
		};
		const { mutations, store } = setup(automationDoc);
		mutations.removeAutomation(automationUuid, JSON.stringify(automation));
		expect(store.getState().doc.automations).toBeUndefined();
		expect(store.getState().takeCommandBatches()).toEqual([
			[
				{
					kind: "removeAutomation",
					uuid: automationUuid,
					targetKind: "case-update",
				},
			],
		]);
	});
});

describe("Builder choice preservation", () => {
	const option = testUuid("builder-preserved-option");
	const choice: Choice = { kind: "choice", field: Q_A, options: [option] };
	function choiceFixture() {
		return buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					uuid: MOD1,
					name: "Survey",
					forms: [
						{
							uuid: FORM1,
							name: "Survey",
							type: "survey",
							fields: [
								{
									uuid: Q_A,
									kind: "single_select",
									id: "status",
									options: [
										{ uuid: option, value: "yes", label: "Yes" },
										{
											uuid: testUuid("builder-preserved-other"),
											value: "no",
											label: "No",
										},
									],
								},
								{
									uuid: Q_B,
									kind: "text",
									id: "note",
									default_value: term(choice),
									relevant: eq(choice, literal("yes")),
								},
							],
						},
					],
				},
			],
		});
	}

	it.each(["conversion", "dynamic source"] as const)(
		"preserves readers, announces the count, and undoes the complete %s command",
		(edit) => {
			const original = choiceFixture();
			const { mutations, store } = setup(original);
			const outcome =
				edit === "conversion"
					? mutations.convertField(Q_A, "text")
					: mutations.updateField(Q_A, "single_select", {
							optionsSource: {
								kind: "cases",
								caseType: "patient",
								labelProperty: "case_name",
							},
						});
			expect(outcome).toEqual({ ok: true });
			expect(store.getState().doc.fields[Q_B]).toMatchObject({
				default_value: term(literal("yes")),
				relevant: eq(literal("yes"), literal("yes")),
			});
			expect(toastStore.toasts).toMatchObject([
				{ severity: "info", title: "Kept 2 choice values in your rules." },
			]);
			expect(store.getState().peekCommandBatches()).toHaveLength(1);
			takeHistoryStep(store, "undo");
			expect(store.getState().doc.fields[Q_A]).toEqual(original.fields[Q_A]);
			expect(store.getState().doc.fields[Q_B]).toEqual(original.fields[Q_B]);
			expect(store.getState().canUndo).toBe(false);
		},
	);

	it("keeps the choice readers and reports no preservation when the source change is refused", () => {
		const original = choiceFixture();
		const { mutations, store } = setup(original);
		const outcome = mutations.updateField(Q_A, "single_select", {
			optionsSource: {
				kind: "cases",
				caseType: "missing",
				labelProperty: "case_name",
			},
		});
		expect(outcome.ok).toBe(false);
		expect(store.getState().doc.fields[Q_A]).toEqual(original.fields[Q_A]);
		expect(store.getState().doc.fields[Q_B]).toEqual(original.fields[Q_B]);
		expect(store.getState().peekCommandBatches()).toEqual([]);
		expect(toastStore.toasts.map((toast) => toast.severity)).toEqual(["error"]);
	});
});

describe("Builder field commands carry the case writes their fields hold", () => {
	const REGISTER = testUuid("cascade-register-form");
	const NAME = testUuid("cascade-name");
	const VISITS = testUuid("cascade-visits");
	const FOLLOWUPS = testUuid("cascade-followups");
	const VISIT_NAME = testUuid("cascade-visit-name");
	const NOTE = testUuid("cascade-note");
	const CHECK = testUuid("cascade-check-form");

	/** A registration that names its patient and saves each visit row as a
	 *  new visit beneath it, beside a second repeat with no case yet. */
	function cascadeFixture(): BlueprintDoc {
		return buildDoc({
			appId: "cascade",
			appName: "Cascade",
			caseTypes: [
				{ name: "patient", properties: [{ name: "note", label: "Note" }] },
				{ name: "visit", parent_type: "patient", properties: [] },
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: resolveCaseListConfig({
						columns: [
							{
								uuid: testUuid("cascade-name-column"),
								kind: "plain",
								field: "case_name",
								header: "Name",
							},
						],
						searchInputs: [],
					}),
					forms: [
						{
							uuid: REGISTER,
							name: "Register",
							type: "registration",
							fields: [
								{
									uuid: NAME,
									kind: "text",
									id: "name",
									label: "Name",
									caseWrite: { caseType: "patient", property: "case_name" },
								},
								{
									uuid: NOTE,
									kind: "text",
									id: "note",
									label: "Note",
									caseWrite: { caseType: "patient", property: "note" },
								},
								{
									uuid: VISITS,
									kind: "repeat",
									id: "visits",
									label: "Visits",
									repeat_mode: "user_controlled",
									children: [
										{
											uuid: VISIT_NAME,
											kind: "text",
											id: "visit_name",
											label: "Visit name",
											caseWrite: { caseType: "visit", property: "case_name" },
										},
									],
								},
								{
									uuid: FOLLOWUPS,
									kind: "repeat",
									id: "followups",
									label: "Follow-ups",
									repeat_mode: "user_controlled",
									children: [],
								},
							],
						},
						{
							uuid: CHECK,
							name: "Check",
							type: "followup",
							fields: [{ kind: "text", id: "seen", label: "Seen" }],
						},
					],
				},
				{
					name: "Visits",
					caseType: "visit",
					caseListMenuItem: {},
					caseListConfig: resolveCaseListConfig({
						columns: [
							{
								uuid: testUuid("cascade-visit-column"),
								kind: "plain",
								field: "case_name",
								header: "Name",
							},
						],
						searchInputs: [],
					}),
				},
			],
		});
	}

	const createsOf = (store: BlueprintDocStoreApi) =>
		(store.getState().doc.forms[REGISTER]?.caseOperations ?? []).filter(
			(operation) => operation.action === "create",
		);

	it("removeField stops every save of the removed subtree before removing it", () => {
		const { mutations, store } = setup(cascadeFixture());
		expect(createsOf(store)).toHaveLength(1);
		expect(mutations.removeField(NOTE).ok).toBe(true);
		const own = store
			.getState()
			.doc.forms[REGISTER]?.caseOperations?.find(
				(operation) => operation.action === "own",
			);
		expect(own?.writes ?? []).toEqual([]);

		// The repeat goes with the question that names its visits, so the
		// create it fed goes too.
		expect(mutations.removeField(VISITS).ok).toBe(true);
		expect(store.getState().doc.fields[VISIT_NAME]).toBeUndefined();
		expect(createsOf(store)).toEqual([]);
		expect(store.getState().peekCommandBatches()).toHaveLength(2);
	});

	it("removeField refuses the question that names the new case, in the planner's sentence", () => {
		const { mutations, store } = setup(cascadeFixture());
		expect(mutations.removeField(NAME)).toEqual({
			ok: false,
			messages: [
				"A new case needs a name. Choose another question to name it first.",
			],
		});
		expect(store.getState().doc.fields[NAME]).toBeDefined();
		expect(store.getState().peekCommandBatches()).toEqual([]);
	});

	it("moveField re-homes a save to a new case into the create of its new repeat", () => {
		const { mutations, store } = setup(cascadeFixture());
		const [before] = createsOf(store);
		expect(before?.forEach?.repeat).toBe(VISITS);
		expect(
			mutations.moveField(VISIT_NAME, { toParentUuid: FOLLOWUPS }).ok,
		).toBe(true);
		const creates = createsOf(store);
		expect(creates.map((operation) => operation.forEach?.repeat)).toEqual([
			FOLLOWUPS,
		]);
		expect(
			fieldCaseWriteViews(store.getState().doc, VISIT_NAME).map((view) => [
				view.slot,
				view.caseType,
				view.destination,
			]),
		).toEqual([["name", "visit", "child"]]);
	});

	it("updateForm carries a type change through the form-type planner", () => {
		const { mutations, store } = setup(cascadeFixture());
		const ownOf = () =>
			store
				.getState()
				.doc.forms[CHECK]?.caseOperations?.filter(
					(operation) => operation.action === "own",
				) ?? [];
		expect(ownOf()).toHaveLength(1);
		// A survey has no case, so its own case leaves with the type.
		expect(mutations.updateForm(CHECK, { type: "survey" }).ok).toBe(true);
		expect(store.getState().doc.forms[CHECK]?.type).toBe("survey");
		expect(ownOf()).toEqual([]);
		// And a follow-up gains one again.
		expect(mutations.updateForm(CHECK, { type: "followup" }).ok).toBe(true);
		expect(ownOf()).toHaveLength(1);
	});
});

describe("Builder commands that move a held identity", () => {
	function heldSetup() {
		const store = heldStore();
		const session = createBuilderSessionStore();
		const mutations = createBlueprintMutations(store, {
			canEdit: true,
			authoringLanguage: null,
			lookupCommitState: {
				kind: "unmanaged",
				lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
			},
			identityMoves: pendingIdentityMoveSlot(session),
		});
		return { store, session, mutations };
	}

	it("commits nothing for a dispatch with moves, and waits for the dialog", () => {
		const { store, session, mutations } = heldSetup();
		const before = store.getState();
		const edit = setRemark(before.doc, COMPUTED_REMARK);
		expect(mutations.commitMany([edit])).toEqual({
			ok: false,
			messages: [],
			deferred: true,
		});
		expect(store.getState()).toBe(before);
		expect(before.peekCommandBatches()).toEqual([]);
		expect(before.canUndo).toBe(false);
		expect(toastStore.toasts).toEqual([]);
		const pending = session.getState().pendingIdentityMove;
		expect(pending?.origin).toBe("edit");
		expect(pending?.batch[0]).toEqual(edit);
		expect(pending?.batch.at(-1)?.kind).toBe("holdPlacements");
		expect(pending?.moves.map((move) => move.subject.kind)).toEqual([
			"case-operation",
		]);
	});

	it("refuses a second dispatch while one waits, and commits the stated batch as one undo step", () => {
		const { store, session, mutations } = heldSetup();
		const published = ownHold(store.getState().doc);
		mutations.commitMany([setRemark(store.getState().doc, COMPUTED_REMARK)]);
		const pending = session.getState().pendingIdentityMove;
		if (pending === null) throw new Error("The move waits.");

		const waiting = store.getState();
		expect(
			mutations.inline.commitMany([setRemark(waiting.doc, read("age"))]),
		).toEqual({ ok: false, messages: [IDENTITY_MOVE_PENDING_MESSAGE] });
		expect(store.getState()).toBe(waiting);

		expect(mutations.commitStated(pending.batch)).toEqual({ ok: true });
		expect(session.getState().pendingIdentityMove).toBeNull();
		expect(store.getState().peekCommandBatches()).toEqual([pending.batch]);
		expect(ownHold(store.getState().doc)).not.toEqual(published);
		expect(store.getState().canUndo).toBe(true);
		takeHistoryStep(store, "undo");
		expect(ownHold(store.getState().doc)).toEqual(published);
		expect(store.getState().canUndo).toBe(false);
	});

	it("commits a stated redo as that history step", () => {
		const { store, session, mutations } = heldSetup();
		mutations.commitMany([setRemark(store.getState().doc, COMPUTED_REMARK)]);
		const edit = session.getState().pendingIdentityMove;
		if (edit === null) throw new Error("The move waits.");
		mutations.commitStated(edit.batch);
		const moved = toPersistableDoc(store.getState().doc);
		const slot = pendingIdentityMoveSlot(session);
		const access = {
			canEdit: true,
			lookupCommitState: {
				kind: "unmanaged",
				lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
			},
			identityMoves: slot,
		} as const;
		expect(runHistoryStep(store.getState(), "undo", access).kind).toBe(
			"applied",
		);
		expect(runHistoryStep(store.getState(), "redo", access).kind).toBe(
			"deferred",
		);
		const redo = session.getState().pendingIdentityMove;
		if (redo === null) throw new Error("The redo waits.");
		expect(mutations.commitStated(redo.batch, redo.origin)).toEqual({
			ok: true,
		});
		expect(session.getState().pendingIdentityMove).toBeNull();
		expect(toPersistableDoc(store.getState().doc)).toEqual(moved);
		expect([store.getState().canUndo, store.getState().canRedo]).toEqual([
			true,
			false,
		]);
	});

	it("commits a dispatch without moves as before, and a review names the moves without committing", () => {
		const { store, session, mutations } = heldSetup();
		const before = store.getState();
		const reviewed = mutations.reviewMany([
			setRemark(before.doc, COMPUTED_REMARK),
		]);
		expect(reviewed).toMatchObject({
			ok: true,
			identityMoves: [expect.objectContaining({ from: "case-management" })],
		});
		expect(store.getState()).toBe(before);
		expect(session.getState().pendingIdentityMove).toBeNull();

		const hint: Mutation = {
			kind: "updateField",
			uuid: before.doc.fieldOrder[FOLLOWUP][0],
			targetKind: before.doc.fields[before.doc.fieldOrder[FOLLOWUP][0]].kind,
			patch: { hint: proseText("In years") },
		} as Mutation;
		expect(mutations.commitMany([hint])).toEqual({ ok: true });
		expect(session.getState().pendingIdentityMove).toBeNull();
		expect(store.getState().peekCommandBatches()).toEqual([[hint]]);
	});
});
