/**
 * Reconciler state-machine tests.
 *
 * The reconciler is a headless state machine (every side effect is injected),
 * so these tests drive it against a real BlueprintDoc store with FAKE deps —
 * no network, no timers, no React. They assert the load-bearing invariant
 * (`displayed === fold(confirmedDoc, [...sentPending, humanUncommitted])`) and
 * the echo / remote / gap / reload / 409-loop / two-tab / bootstrap / data-done
 * paths across orderings.
 *
 * Per repo convention (UI is `f(state)`; test the state MODEL, never DOM),
 * there are no RTL/jsdom component tests here — the reconciler is designed to be
 * exercised purely as a state machine, which is exactly what this file does.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import {
	createReconciler,
	type MutationFrame,
	type PlacementConflictReplay,
	type PutOutcome,
	type Reconciler,
	type ReconcilerDeps,
	type ReconcilerObservedFailure,
	type SaveSignal,
} from "@/lib/collab/reconciler";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import {
	COMPUTED_REMARK,
	commitWithMoves,
	ownHold,
	publishedDoc,
	setRemark,
} from "@/lib/doc/__tests__/heldHistoryFixture";
import { takeHistoryStep } from "@/lib/doc/__tests__/takeHistoryStep";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { planConflictReplay } from "@/lib/doc/identityMoves";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type AdmittedMutationBatch,
	admitMutationBatch,
} from "@/lib/doc/mutationAdmission";
import {
	NO_RECORDED_HOLDS,
	type PlacementHold,
	placementTargetKey,
	type RecordedPlacementHolds,
} from "@/lib/doc/placementHolds";
import {
	type BlueprintDocStoreApi,
	createBlueprintDocStore,
} from "@/lib/doc/store";
import type { BlueprintDoc, Mutation, Uuid } from "@/lib/doc/types";
import { removeUnusedRegisterFiles } from "@/lib/doc/unusedRegisterFiles";
import {
	type Automation,
	automationMessageText,
	type CasePlacement,
	fieldCaseWriteViews,
	type PersistableDoc,
	proseTemplateText,
} from "@/lib/domain";
import { builtinIconRef } from "@/lib/domain/builtinIcons";
import { eq, formField, literal, term } from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";

import {
	type BuilderSessionStoreApi,
	createBuilderSessionStore,
} from "@/lib/session/store";

// ── Fixtures ─────────────────────────────────────────────────────────────

const MOD = testUuid("mod-1");
const FORM = testUuid("form-1");
const F_A = testUuid("field-a");
const F_B = testUuid("field-b");
const AUTOMATION = testUuid("automation-reconciler");
const AUTOMATION_UPDATE = testUuid("automation-reconciler-update");
const AUTOMATION_RECIPIENT = testUuid("automation-reconciler-recipient");
const AUTOMATION_EVENT = testUuid("automation-reconciler-event");
const CANONICALITY_OUTCOME: PutOutcome = {
	ok: false,
	kind: "canonicality",
	details: {
		mutationIndex: 0,
		pointer: "/0",
		reason: "schema-parse",
	},
};

/** A doc with one module, one form, two text fields — enough surface for
 *  scalar (`setAppName`) and structural (field label / reorder) merges.
 *  `savesA` saves field `a` to the patient's property `a`; `closes` makes
 *  the form close its case when `a` is "done". */
function makeDoc(
	appName = "App",
	savesA = false,
	closes = false,
): BlueprintDoc {
	return buildDoc(
		{
			appId: "app-1",
			appName,
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					uuid: MOD,
					id: "m",
					name: "Module",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: FORM,
							id: "f",
							name: "Form",
							...(closes
								? {
										type: "close",
										closeCondition: eq(
											term(formField(F_A)),
											term(literal("done")),
										),
									}
								: { type: "followup" }),
							fields: [
								{
									uuid: F_A,
									id: "a",
									kind: "text",
									label: "A",
									...(savesA && {
										caseWrite: { caseType: "patient", property: "a" },
									}),
								},
								{ uuid: F_B, id: "b", kind: "text", label: "B" },
							],
						},
					],
				},
			],
		},
		// The patient's catalog states the property field `a` is saved to.
		(doc) => {
			if (savesA)
				doc.caseTypes = [
					{
						name: "patient",
						properties: [{ name: "a", label: proseText("A") }],
					},
				];
		},
	);
}

function makeRenameDoc(appName = "App"): BlueprintDoc {
	return makeDoc(appName, true);
}

function caseUpdateAutomation(): Extract<Automation, { kind: "case-update" }> {
	return {
		uuid: AUTOMATION,
		kind: "case-update",
		name: "Local case update",
		caseType: "patient",
		criteriaOperator: "all",
		criteria: [],
		setupOnlyCriteria: [],
		updates: [
			{
				uuid: AUTOMATION_UPDATE,
				target: { scope: "case", property: "status_text" },
				value: { kind: "literal", value: "closed" },
			},
		],
		closeCase: false,
	};
}

function conditionalAlertAutomation(): Extract<
	Automation,
	{ kind: "conditional-alert" }
> {
	return {
		uuid: AUTOMATION,
		kind: "conditional-alert",
		name: "Peer alert",
		caseType: "patient",
		criteriaOperator: "all",
		criteria: [],
		setupOnlyCriteria: [],
		recipients: [{ uuid: AUTOMATION_RECIPIENT, kind: "self" }],
		schedule: {
			kind: "immediate",
			events: [
				{
					uuid: AUTOMATION_EVENT,
					minutesToWait: 0,
					content: {
						kind: "sms",
						message: automationMessageText("Peer reminder"),
					},
				},
			],
		},
		includeDescendantLocations: false,
		locationLevelUuids: [],
		userDataFilters: [],
		useUserCaseForFilter: false,
	};
}

function makeAutomationDoc(): BlueprintDoc {
	return editDoc(makeDoc("Automations"), (doc) => {
		doc.caseTypes = [
			{
				name: "patient",
				properties: [{ name: "status_text", label: proseText("Status text") }],
			},
		];
		doc.automations = { [AUTOMATION]: caseUpdateAutomation() };
		doc.automationOrder = [AUTOMATION];
	});
}

/** Where the form saves `uuid`'s answer, when it saves it once. */
function savedTo(
	doc: BlueprintDoc,
	uuid: Uuid,
): { readonly caseType: string; readonly property: string } | undefined {
	const [view, ...rest] = fieldCaseWriteViews(doc, uuid);
	if (view === undefined || rest.length > 0) return undefined;
	return { caseType: view.caseType, property: view.property };
}

function renameProperty(from: string, to: string): Mutation {
	return {
		kind: "renameCaseProperties",
		referenceScope: "all" as const,
		renames: [{ caseType: "patient", from, to }],
	};
}

function fieldLabel(doc: BlueprintDoc, uuid: Uuid): string | undefined {
	const field = doc.fields[uuid];
	if (!field || !("label" in field) || field.label === undefined) {
		return undefined;
	}
	return proseTemplateText(field.label);
}

/** A frame carrying an autosave-kind (no runId) batch from `actorId`. */
function autosaveFrame(
	seq: number,
	batchId: string,
	actorId: string,
	mutations: Mutation[],
): MutationFrame {
	return {
		seq,
		batchId,
		actorId,
		kind: "autosave",
		mutations: admitMutationBatch(mutations),
	};
}

/** A frame carrying a chat-kind (with runId) batch from `actorId`. */
function chatFrame(
	seq: number,
	batchId: string,
	actorId: string,
	runId: string,
	mutations: Mutation[],
): MutationFrame {
	return {
		seq,
		batchId,
		actorId,
		kind: "chat",
		runId,
		mutations: admitMutationBatch(mutations),
	};
}

// ── Fake deps harness ──────────────────────────────────────────────────────

interface Harness {
	reconciler: Reconciler;
	docStore: BlueprintDocStoreApi;
	sessionApi: BuilderSessionStoreApi;
	/** Every PUT the reconciler dispatched, in order. */
	puts: Array<{ batchId: string; mutations: AdmittedMutationBatch }>;
	/** Resolve the Nth pending PUT with a 200 at `seq` (or a failure). */
	resolvePut: (index: number, outcome: PutOutcome) => Promise<void>;
	/** Fire the pending retry callback (the reconciler scheduled one). Returns
	 *  a promise so awaiting it lets any reload the tick kicked off settle. */
	runScheduledRetry: () => Promise<void>;
	/** Whether a retry tick is currently scheduled. */
	hasScheduledRetry: () => boolean;
	/** Reload responses the AUTO-resolve `reload` fake returns, FIFO. */
	reloadQueue: Array<{
		blueprint: BlueprintDoc;
		seq: number;
		projectId?: string;
		role?: string;
		canEdit?: boolean;
		recordedHolds?: RecordedPlacementHolds;
	}>;
	reloadCalls: number;
	resubscribeCursors: number[];
	/** Every structured `onSaveError` failure the reconciler reported. */
	saveErrors: ReconcilerObservedFailure[];
	/** Every replay the reconciler handed to `onPlacementConflict`. */
	placementReplays: PlacementConflictReplay[];
	/** MANUAL reload mode: when enabled, `reload()` returns a pending promise the
	 *  test resolves with `resolveReload` / `failReload` — so a frame/dispose can
	 *  land WHILE the reload GET is in flight. */
	enableManualReload: () => void;
	resolveReload: (doc: {
		blueprint: BlueprintDoc;
		seq: number;
		projectId?: string;
		role?: string;
		canEdit?: boolean;
		recordedHolds?: RecordedPlacementHolds;
	}) => Promise<void>;
	failReload: (err?: Error) => Promise<void>;
	/** Number of manual reload GETs currently awaiting resolution. */
	pendingReloads: () => number;
	/** Settle every still-pending PUT / reload promise + dispose the reconciler
	 *  so no promise leaks past the test (the async-leak detector flags a pending
	 *  promise). Called from `afterEach`. */
	settle: () => Promise<void>;
	ownedTasks: Promise<unknown>[];
}

/** Live harnesses this test-run created — drained in `afterEach` so no pending
 *  fake-dep promise leaks. */
const liveHarnesses = new Set<Harness>();

/** Build a reconciler wired to fake, manually-driven deps. */
function makeHarness(init: {
	appId?: string;
	baseSeq: number;
	baseDoc: BlueprintDoc;
	userId: string;
	recordedHolds?: RecordedPlacementHolds;
}): Harness {
	assertAdmittedDoc(init.baseDoc);
	const docStore = createBlueprintDocStore();
	// Seed the store with the base doc and start tracking (live-builder depth 0).
	docStore.getState().load(toPersistableDoc(init.baseDoc));
	docStore.getState().startTracking();
	const sessionApi = createBuilderSessionStore({
		projectId: "project-1",
		role: "editor",
		canEdit: true,
	});
	// The reconciler is seeded with the hydrated store doc, exactly as the
	// provider does (`baseDoc: docStore.getState().doc`), so confirmed and displayed
	// documents share the same membership-array sequences.
	const seededInit = { ...init, baseDoc: docStore.getState().doc };

	const puts: Harness["puts"] = [];
	const ownedTasks: Promise<unknown>[] = [];
	function own<T>(task: Promise<T>): Promise<T> {
		ownedTasks.push(task);
		return task;
	}
	const pendingResolvers: Array<(o: PutOutcome) => void> = [];
	let retryCb: (() => void) | undefined;
	const reloadQueue: Harness["reloadQueue"] = [];
	const resubscribeCursors: number[] = [];
	const saveErrors: ReconcilerObservedFailure[] = [];
	const placementReplays: PlacementConflictReplay[] = [];
	const state = { reloadCalls: 0, manual: false };
	/** Manual-mode reload resolvers/rejecters, FIFO. */
	const reloadResolvers: Array<{
		resolve: (
			d: ReturnType<ReconcilerDeps["reload"]> extends Promise<infer R>
				? R
				: never,
		) => void;
		reject: (e: Error) => void;
	}> = [];

	const deps: ReconcilerDeps = {
		put: (batchId, mutations) => {
			puts.push({ batchId, mutations });
			return own(
				new Promise<PutOutcome>((resolve) => {
					pendingResolvers.push(resolve);
				}),
			);
		},
		reload: () => {
			state.reloadCalls += 1;
			if (state.manual) {
				return own(
					new Promise((resolve, reject) => {
						reloadResolvers.push({ resolve, reject });
					}),
				);
			}
			const next = reloadQueue.shift();
			if (!next) return Promise.reject(new Error("reloadQueue empty"));
			return Promise.resolve({
				kind: "authorized" as const,
				blueprint: toPersistableDoc(next.blueprint),
				seq: next.seq,
				projectId: next.projectId ?? "project-1",
				role: next.role ?? "editor",
				canEdit: next.canEdit ?? true,
				recordedHolds: next.recordedHolds ?? NO_RECORDED_HOLDS,
			});
		},
		canEdit: () => sessionApi.getState().canEdit,
		beginAccessRefresh: () => {
			sessionApi.getState().beginAccessRefresh();
			return true;
		},
		markAccessReconnecting: () =>
			sessionApi.getState().markAccessReconnecting(),
		applyAccessSnapshot: (snapshot, options) =>
			sessionApi.getState().applyAccessSnapshot(snapshot, options),
		onViewRevoked: () => sessionApi.getState().revokeAccess(),
		resubscribe: (cursor) => resubscribeCursors.push(cursor),
		scheduleRetry: (_attempt, run) => {
			retryCb = run;
			return () => {
				retryCb = undefined;
			};
		},
		onSaveError: (failure) => saveErrors.push(failure),
		onPlacementConflict: (replay) => placementReplays.push(replay),
	};

	const reconciler = createReconciler(docStore, seededInit, deps);

	async function flush(): Promise<void> {
		// Drain the microtask queue so awaited `sendBatch` / `runReload`
		// continuations settle before the test asserts.
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
	}

	return {
		reconciler,
		docStore,
		sessionApi,
		puts,
		resolvePut: async (index, outcome) => {
			const resolve = pendingResolvers[index];
			if (!resolve) throw new Error(`no pending PUT at ${index}`);
			resolve(outcome);
			await flush();
		},
		runScheduledRetry: async () => {
			const cb = retryCb;
			retryCb = undefined;
			cb?.();
			await flush();
		},
		hasScheduledRetry: () => retryCb !== undefined,
		get reloadQueue() {
			return reloadQueue;
		},
		get reloadCalls() {
			return state.reloadCalls;
		},
		resubscribeCursors,
		saveErrors,
		placementReplays,
		enableManualReload: () => {
			state.manual = true;
		},
		resolveReload: async (doc) => {
			const r = reloadResolvers.shift();
			if (!r) throw new Error("no pending reload");
			r.resolve({
				kind: "authorized",
				blueprint: toPersistableDoc(doc.blueprint),
				seq: doc.seq,
				projectId: doc.projectId ?? "project-1",
				role: doc.role ?? "editor",
				canEdit: doc.canEdit ?? true,
				recordedHolds: doc.recordedHolds ?? NO_RECORDED_HOLDS,
			});
			await flush();
		},
		failReload: async (err = new Error("reload GET failed")) => {
			const r = reloadResolvers.shift();
			if (!r) throw new Error("no pending reload");
			r.reject(err);
			await flush();
		},
		pendingReloads: () => reloadResolvers.length,
		ownedTasks,
		settle: async () => {
			// Dispose first so the reconciler ignores the late resolutions
			// (`inert()`), then drain every pending fake-dep promise so none leaks.
			reconciler.dispose();
			for (const resolve of pendingResolvers.splice(0)) {
				resolve({ ok: false, kind: "network" });
			}
			for (const r of reloadResolvers.splice(0)) {
				r.reject(new Error("harness torn down"));
			}
			await Promise.allSettled(ownedTasks);
			expect(retryCb).toBeUndefined();
			expect(reconciler.getSnapshot().reloadInFlight).toBe(false);
			expect(
				reconciler
					.getSnapshot()
					.sentPending.every((batch) => !batch.putInFlight),
			).toBe(true);
		},
	};
}

/** Build a harness and register it for `afterEach` teardown. */
function harness(init: {
	appId?: string;
	baseSeq: number;
	baseDoc: BlueprintDoc;
	userId: string;
	recordedHolds?: RecordedPlacementHolds;
}): Harness {
	const h = makeHarness(init);
	liveHarnesses.add(h);
	return h;
}

/** Reach the same admitted candidate that a Builder edit commits. These tests
 * control transport outcomes, not document validity or gate answers. */
function applyLocal(h: Harness, mutations: readonly Mutation[]): void {
	const verdict = mutationCommitVerdict(
		h.docStore.getState().doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
	if (!verdict.ok) throw new Error("Local fixture edit must be admitted");
	h.docStore.getState().commitDoc(verdict.nextDoc, verdict.mutations);
}

/** Apply a batch to a doc off-store (for building expected values). Returns
 *  the folded document's comparable data (`docData`). */
function fold(
	doc: BlueprintDoc,
	batches: readonly (readonly Mutation[])[],
): BlueprintDoc {
	// Reuse the reducer's own fold semantics via a throwaway store so we never
	// mutate `doc`.
	const tmp = createBlueprintDocStore();
	tmp.getState().load(toPersistableDoc(doc));
	for (const b of batches) if (b.length) tmp.getState().applyMany(b);
	return tmp.getState().doc;
}

/** The comparable data of a document: `toPersistableDoc` drops
 *  `fieldParent`, which a fold derives, so two folds compare cleanly. */
function docData(doc: BlueprintDoc): PersistableDoc {
	return toPersistableDoc(doc);
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("reconciler", () => {
	afterEach(async () => {
		// Settle every harness's outstanding fake-dep promises + dispose its
		// reconciler so nothing leaks past the test (the async-leak detector flags
		// a pending promise). A test that deliberately leaves a PUT/reload pending
		// (to assert an in-flight state) relies on this teardown.
		await Promise.all([...liveHarnesses].map((h) => h.settle()));
		liveHarnesses.clear();
	});

	it("keeps queued edits owned by the store after disposal and cancels a late save watch", async () => {
		const h = harness({
			appId: "app-1",
			baseSeq: 1,
			baseDoc: makeDoc(),
			userId: "self",
		});
		const mutations: Mutation[] = [
			{ kind: "setAppName", name: "Waiting edit" },
		];
		applyLocal(h, mutations);
		h.reconciler.dispose();
		const watch = h.reconciler.watchNextHumanBatch(mutations);
		h.ownedTasks.push(watch.promise);
		const outcome = await Promise.race([
			watch.promise,
			Promise.resolve({ kind: "pending" }),
		]);
		expect(outcome).toEqual({ kind: "cancelled" });
		expect(h.reconciler.canPut()).toBe(false);
		expect(h.reconciler.dispatchHumanBatch()).toBeUndefined();
		expect(h.docStore.getState().peekCommandBatches()).toEqual([mutations]);
		expect(h.reconciler.getSnapshot().sentPending).toEqual([]);
		expect(h.puts).toEqual([]);
	});

	// ── Dispatch + echo ─────────────────────────────────────────────────
	describe("dispatch + echo", () => {
		it("registers a batch on dispatch and echoes it back without double-apply", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 5,
				baseDoc: base,
				userId: "u1",
			});
			// A human edit lands in the store.
			applyLocal(h, [{ kind: "setAppName", name: "Edited" }]);
			const batchId = h.reconciler.dispatchHumanBatch();
			expect(batchId).toBeDefined();
			expect(h.puts).toHaveLength(1);
			expect(h.puts[0].mutations).toEqual([
				{ kind: "setAppName", name: "Edited" },
			]);
			const snap = h.reconciler.getSnapshot();
			expect(snap.sentPending).toHaveLength(1);
			expect(snap.awaitingEcho.has(batchId as string)).toBe(true);

			// 200 records the seq but does NOT advance confirmedDoc.
			await h.resolvePut(0, { ok: true, seq: 6 });
			expect(h.reconciler.getSnapshot().baseSeq).toBe(5);
			expect(h.reconciler.getSnapshot().sentPending[0].ackedSeq).toBe(6);

			// The echo frame advances confirmedDoc + drops the batch, no double-apply.
			h.reconciler.onFrame(
				autosaveFrame(6, batchId as string, "u1", [
					{ kind: "setAppName", name: "Edited" },
				]),
			);
			const after = h.reconciler.getSnapshot();
			expect(after.baseSeq).toBe(6);
			expect(after.sentPending).toHaveLength(0);
			expect(after.confirmedDoc.appName).toBe("Edited");
			expect(after.confirmedDoc).toBe(h.docStore.getState().doc);
			// Displayed unchanged (no double-apply).
			expect(h.docStore.getState().doc.appName).toBe("Edited");
		});

		it("confirms the exact saved candidate while a later edit stays queued", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc(),
				userId: "self",
			});
			const first: Mutation[] = [{ kind: "setAppName", name: "First" }];
			applyLocal(h, first);
			const saved = h.docStore.getState().doc;
			const batchId = h.reconciler.dispatchHumanBatch();
			const second: Mutation[] = [{ kind: "setAppName", name: "Second" }];
			applyLocal(h, second);
			const queued = h.docStore.getState().doc;
			h.reconciler.onFrame(autosaveFrame(1, batchId as string, "self", first));
			expect(h.reconciler.getSnapshot().confirmedDoc).toBe(saved);
			expect(h.docStore.getState().doc).toBe(queued);
			expect(h.docStore.getState().peekCommandBatches()).toEqual([second]);
		});

		it("takes the stream commands when only the batch ID matches", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc(),
				userId: "self",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Local" }]);
			const batchId = h.reconciler.dispatchHumanBatch();
			h.reconciler.onFrame(
				autosaveFrame(1, batchId as string, "self", [
					{ kind: "setAppName", name: "Committed" },
				]),
			);
			expect(h.reconciler.getSnapshot().confirmedDoc.appName).toBe("Committed");
			expect(h.docStore.getState().doc.appName).toBe("Committed");
		});

		it("no dispatch for an empty delta", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc("Same"),
				userId: "u1",
			});
			expect(h.reconciler.dispatchHumanBatch()).toBeUndefined();
			expect(h.puts).toHaveLength(0);
		});

		it("holds a save barrier for batches that autosave already dispatched", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "First" }]);
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			h.reconciler.dispatchHumanBatch();
			const barrier = h.reconciler.waitForHumanSaveBarrier();
			let settled = false;
			h.ownedTasks.push(
				barrier.then(() => {
					settled = true;
				}),
			);

			await h.resolvePut(0, { ok: true, seq: 1 });
			expect(settled).toBe(false);
			expect(h.puts).toHaveLength(2);
			await h.resolvePut(1, { ok: true, seq: 2 });
			await expect(barrier).resolves.toEqual({ kind: "saved" });
		});

		it("preserves original admitted boundaries around an exclusive rename", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeRenameDoc("Base"),
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Before rename" }]);
			applyLocal(h, [renameProperty("a", "b")]);
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);

			const first = h.reconciler.dispatchHumanBatch();
			const pending = h.reconciler.getSnapshot().sentPending;
			expect(pending).toHaveLength(3);
			expect(pending.map((batch) => batch.mutations)).toEqual([
				[{ kind: "setAppName", name: "Before rename" }],
				[renameProperty("a", "b")],
				[
					{
						kind: "updateForm",
						uuid: FORM,
						patch: { purpose: "Local purpose" },
					},
				],
			]);
			expect(h.puts).toHaveLength(1);
			expect(h.puts[0]?.batchId).toBe(first);

			await h.resolvePut(0, { ok: true, seq: 1 });
			expect(h.puts).toHaveLength(2);
			expect(h.puts[1]?.mutations).toEqual([renameProperty("a", "b")]);
			await h.resolvePut(1, { ok: true, seq: 2 });
			expect(h.puts).toHaveLength(3);
			expect(h.puts[2]?.mutations).toEqual([
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			await h.resolvePut(2, { ok: true, seq: 3 });
		});

		it("keeps rename and inverse as distinct segments when undone before save", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeRenameDoc("Base"),
				userId: "u1",
			});
			applyLocal(h, [renameProperty("a", "b")]);
			takeHistoryStep(h.docStore, "undo");

			h.reconciler.dispatchHumanBatch();
			expect(
				h.reconciler.getSnapshot().sentPending.map((batch) => batch.mutations),
			).toEqual([[renameProperty("a", "b")], [renameProperty("b", "a")]]);
			expect(h.puts).toHaveLength(1);
			await h.resolvePut(0, { ok: true, seq: 1 });
			expect(h.puts[1]?.mutations).toEqual([renameProperty("b", "a")]);
			await h.resolvePut(1, { ok: true, seq: 2 });
		});

		it("keeps a peer-invalidated queued rename whole for authoritative rejection", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeRenameDoc("Base"),
				userId: "u1",
			});
			applyLocal(h, [renameProperty("a", "b")]);

			h.reconciler.onFrame(
				autosaveFrame(1, "peer-rename", "u2", [renameProperty("a", "c")]),
			);
			// Replaying a→b over the peer's a→c base is inadmissible. The local
			// display and exact queued command remain intact; no partial fold.
			expect(savedTo(h.docStore.getState().doc, F_A)).toEqual({
				caseType: "patient",
				property: "b",
			});
			expect(h.docStore.getState().peekCommandBatches()).toEqual([
				[renameProperty("a", "b")],
			]);

			h.reconciler.dispatchHumanBatch();
			expect(h.puts[0]?.mutations).toEqual([renameProperty("a", "b")]);
		});

		it("keeps a peer-invalidated Register Undo whole until rejection and reload", async () => {
			const baseDoc = buildDoc(
				{
					appId: "app-1",
					appName: "Base",
					caseTypes: [{ name: "patient", properties: [] }],
					modules: [
						{
							uuid: MOD,
							name: "Patients",
							caseType: "patient",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									uuid: FORM,
									name: "Register",
									type: "registration",
									fields: [
										{
											kind: "text",
											id: "name",
											caseWrite: { caseType: "patient", property: "case_name" },
										},
									],
								},
							],
						},
					],
				},
				(doc) => {
					doc.modules[MOD].dormantRegistrationMedia = {
						formUuid: FORM,
						postSubmit: "case-list",
						filesByCode: { en: { icon: builtinIconRef("register") } },
					};
				},
			);
			const h = harness({ appId: "app-1", baseSeq: 0, baseDoc, userId: "u1" });
			const state = h.docStore.getState();
			const remove = removeUnusedRegisterFiles(state.doc, MOD);
			if (!remove) throw new Error("Expected unused Register files");
			const grouped = planConflictReplay(
				state.doc,
				[[{ kind: "setAppName", name: "Visits" }], [remove]],
				state.recordedHolds,
			);
			applyLocal(h, grouped.batch);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: true, seq: 1 });
			h.reconciler.onFrame({
				...h.puts[0],
				kind: "autosave",
				actorId: "u1",
				seq: 1,
			});
			takeHistoryStep(h.docStore, "undo");
			const local = h.docStore.getState().doc;
			expect(docData(local)).toEqual(docData(baseDoc));
			const [undo] = h.docStore.getState().peekCommandBatches();
			expect(undo).toHaveLength(2);

			// The peer replaced the return setting. Reversing just the rename
			// would show a partial Undo the server can never commit.
			const saved = {
				formUuid: FORM,
				postSubmit: "new-case",
				filesByCode: {},
			} as const;
			h.reconciler.onFrame(
				autosaveFrame(2, "peer-register", "u2", [
					{
						kind: "updateModule",
						uuid: MOD,
						patch: { dormantRegistrationMedia: saved },
					},
				]),
			);
			const peer = h.reconciler.getSnapshot().confirmedDoc;
			expect(peer.appName).toBe("Visits");
			expect(peer.modules[MOD].dormantRegistrationMedia).toEqual(saved);
			expect(h.docStore.getState().doc).toBe(local);
			expect(h.docStore.getState().peekCommandBatches()).toEqual([undo]);

			h.reconciler.dispatchHumanBatch();
			expect(h.puts[1].mutations).toEqual(undo);
			h.reconciler.onFrame(
				autosaveFrame(3, "peer-menu", "u2", [
					{ kind: "renameModule", uuid: MOD, newId: "People" },
				]),
			);
			const current = h.reconciler.getSnapshot();
			expect(current.confirmedDoc.modules[MOD].name).toBe("People");
			expect(current.sentPending.map((batch) => batch.mutations)).toEqual([
				undo,
			]);
			expect(h.docStore.getState().doc).toBe(local);

			expect(
				mutationCommitVerdict(
					current.confirmedDoc,
					h.puts[1].mutations,
					LOOKUP_CONTEXT_UNAVAILABLE,
				),
			).toMatchObject({
				ok: false,
				findings: [{ code: "MUTATION_TARGET_INVALID" }],
			});
			h.reloadQueue.push({ blueprint: current.confirmedDoc, seq: 3 });
			await h.resolvePut(1, {
				ok: false,
				kind: "commitRejected",
				reason: null,
			});
			expect(h.reloadCalls).toBe(1);
			expect(h.reconciler.getSnapshot().sentPending).toEqual([]);
			const reloaded = h.docStore.getState();
			expect(docData(reloaded.doc)).toEqual(docData(current.confirmedDoc));
			expect(reloaded.canRedo).toBe(false);
			expect(reloaded.peekCommandBatches()).toEqual([]);
			expect(h.puts).toHaveLength(2);
		});

		it("binds an exact watch to the rename between a predecessor and successor and resolves only its PUT 200", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeRenameDoc("Base"),
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Predecessor" }]);
			const watch = h.reconciler.watchNextHumanBatch([
				renameProperty("a", "b"),
			]);
			applyLocal(h, [renameProperty("a", "b")]);
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			const saveSignals: SaveSignal[] = [];
			h.reconciler.dispatchHumanBatch((signal) => saveSignals.push(signal));
			let watchSettled = false;
			h.ownedTasks.push(
				watch.promise.then(() => {
					watchSettled = true;
				}),
			);

			expect(h.puts[0]?.mutations).toEqual([
				{ kind: "setAppName", name: "Predecessor" },
			]);
			await h.resolvePut(0, { ok: true, seq: 1 });
			expect(watchSettled).toBe(false);
			expect(h.puts[1]?.mutations).toEqual([renameProperty("a", "b")]);

			await h.resolvePut(1, { ok: true, seq: 2 });
			await expect(watch.promise).resolves.toEqual({
				kind: "saved",
				batchId: h.puts[1]?.batchId,
				seq: 2,
			});
			expect(saveSignals).toEqual([
				{ kind: "saving" },
				{ kind: "saved" },
				{ kind: "saving" },
				{ kind: "saved" },
				{ kind: "saving" },
			]);
		});

		it("resolves watches for a rejected rename and its complete causal successor suffix as conflict", async () => {
			const base = makeRenameDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			const renameWatch = h.reconciler.watchNextHumanBatch([
				renameProperty("a", "b"),
			]);
			applyLocal(h, [renameProperty("a", "b")]);
			const successor = [{ kind: "setAppName" as const, name: "Successor" }];
			const successorWatch = h.reconciler.watchNextHumanBatch(successor);
			applyLocal(h, successor);
			h.reconciler.dispatchHumanBatch();
			h.reloadQueue.push({ blueprint: base, seq: 1 });

			await h.resolvePut(0, {
				ok: false,
				kind: "commitRejected",
				reason: null,
			});

			await expect(renameWatch.promise).resolves.toEqual({
				kind: "conflict",
			});
			await expect(successorWatch.promise).resolves.toEqual({
				kind: "conflict",
			});
		});

		it("keeps an exact watch pending across a network retry and resolves the retried batch id", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeRenameDoc("Base"),
				userId: "u1",
			});
			const watch = h.reconciler.watchNextHumanBatch([
				renameProperty("a", "b"),
			]);
			applyLocal(h, [renameProperty("a", "b")]);
			h.reconciler.dispatchHumanBatch();
			let settled = false;
			h.ownedTasks.push(
				watch.promise.then(() => {
					settled = true;
				}),
			);

			await h.resolvePut(0, {
				ok: false,
				kind: "network",
				detail: "offline",
			});
			expect(settled).toBe(false);
			await h.runScheduledRetry();
			expect(h.puts[1]).toEqual(h.puts[0]);

			await h.resolvePut(1, { ok: true, seq: 1 });
			await expect(watch.promise).resolves.toEqual({
				kind: "saved",
				batchId: h.puts[0]?.batchId,
				seq: 1,
			});
		});

		it("cancels an unbound exact watch explicitly and a bound watch on dispose", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeRenameDoc("Base"),
				userId: "u1",
			});
			const unbound = h.reconciler.watchNextHumanBatch([
				renameProperty("a", "b"),
			]);
			unbound.cancel();
			await expect(unbound.promise).resolves.toEqual({ kind: "cancelled" });

			const bound = h.reconciler.watchNextHumanBatch([
				renameProperty("a", "b"),
			]);
			applyLocal(h, [renameProperty("a", "b")]);
			h.reconciler.dispatchHumanBatch();
			h.reconciler.dispose();
			await expect(bound.promise).resolves.toEqual({ kind: "cancelled" });
		});

		it("drops a rejected rename and its complete causal successor suffix", async () => {
			const base = makeRenameDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [renameProperty("a", "b")]);
			applyLocal(h, [{ kind: "setAppName", name: "Depends on rename" }]);
			h.reconciler.dispatchHumanBatch();
			// This later command is still in the store queue when the rename 409s.
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(2);
			expect(h.docStore.getState().peekCommandBatches()).toHaveLength(1);
			h.reloadQueue.push({ blueprint: base, seq: 1 });

			await h.resolvePut(0, {
				ok: false,
				kind: "commitRejected",
				reason: null,
			});

			expect(h.puts).toHaveLength(1);
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(0);
			expect(h.docStore.getState().peekCommandBatches()).toEqual([]);
			expect(h.docStore.getState().canUndo).toBe(false);
			expect(h.docStore.getState().doc.appName).toBe("Base");
			expect(h.docStore.getState().doc.forms[FORM].purpose).toBeUndefined();
			expect(savedTo(h.docStore.getState().doc, F_A)).toEqual({
				caseType: "patient",
				property: "a",
			});
		});

		it("drops an ordinary rejected edit and every dependent local successor", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Rejected" }]);
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			h.reconciler.dispatchHumanBatch();
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("Queued successor") },
				},
			]);
			h.reloadQueue.push({ blueprint: base, seq: 1 });

			await h.resolvePut(0, {
				ok: false,
				kind: "commitRejected",
				reason: null,
			});

			expect(h.puts).toHaveLength(1);
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(0);
			expect(h.docStore.getState().peekCommandBatches()).toEqual([]);
			expect(h.docStore.getState().canUndo).toBe(false);
			expect(h.docStore.getState().doc.appName).toBe("Base");
			expect(h.docStore.getState().doc.forms[FORM].purpose).toBeUndefined();
			expect(fieldLabel(h.docStore.getState().doc, F_A)).toBe("A");
		});
	});

	// ── Stale / gap frames ──────────────────────────────────────────────
	describe("inbound frame ordering", () => {
		it("notifies pending-work readers on confirmed saves, never local edits or stale echoes", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 10,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			const revisions: number[] = [];
			const stop = h.reconciler.subscribeCanonicalRevision(() =>
				revisions.push(h.reconciler.canonicalRevision()),
			);
			try {
				applyLocal(h, [{ kind: "setAppName", name: "Local pending" }]);
				expect(revisions).toEqual([]);
				h.reconciler.onFrame(
					autosaveFrame(10, "old", "peer", [
						{ kind: "setAppName", name: "Stale" },
					]),
				);
				expect(revisions).toEqual([]);
				h.reconciler.onFrame(
					autosaveFrame(11, "new", "peer", [
						{ kind: "setAppName", name: "Saved by peer" },
					]),
				);
				expect(revisions).toEqual([11]);
				stop();
				h.reconciler.onFrame(
					autosaveFrame(12, "later", "peer", [
						{ kind: "setAppName", name: "Another save" },
					]),
				);
				expect(revisions).toEqual([11]);
			} finally {
				stop();
			}
		});

		it("drops a stale seq <= baseSeq frame (no reload, no apply)", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 10,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			h.reconciler.onFrame(
				autosaveFrame(10, "old-batch", "peer", [
					{ kind: "setAppName", name: "Stale" },
				]),
			);
			expect(h.reconciler.getSnapshot().baseSeq).toBe(10);
			expect(h.reconciler.getSnapshot().confirmedDoc.appName).toBe("Base");
			expect(h.reloadCalls).toBe(0);
		});

		it("treats seq > baseSeq + 1 as a gap → reload", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: base,
				userId: "u1",
			});
			const reloaded = makeDoc("Reloaded");
			h.reloadQueue.push({ blueprint: reloaded, seq: 4 });
			h.reconciler.onFrame(
				autosaveFrame(4, "far-batch", "peer", [
					{ kind: "setAppName", name: "Far" },
				]),
			);
			// Reload runs (no PUT in flight).
			await Promise.resolve();
			await Promise.resolve();
			expect(h.reloadCalls).toBe(1);
			expect(h.reconciler.getSnapshot().baseSeq).toBe(4);
			expect(h.reconciler.getSnapshot().confirmedDoc.appName).toBe("Reloaded");
			expect(h.resubscribeCursors).toEqual([4]);
		});
	});

	// ── Remote merge ────────────────────────────────────────────────────
	describe("remote frame", () => {
		it("a disjoint remote batch advances confirmed + re-folds pending, keeping the human edit", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 3,
				baseDoc: base,
				userId: "u1",
			});
			// A local human edit renames field A's label; PUT in flight.
			const edit: Mutation[] = [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("A2") },
				},
			];
			applyLocal(h, edit);
			const localField = h.docStore.getState().doc.fields[F_A];
			const batchId = h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: true, seq: 5 });
			const projectionRevision =
				h.docStore.getState().caseWriteProjectionRevision;

			// A peer edits field B's label — disjoint. Arrives as a remote frame.
			h.reconciler.onFrame(
				autosaveFrame(4, "peer-batch", "u2", [
					{
						kind: "updateField",
						uuid: F_B,
						targetKind: "text",
						patch: { label: proseText("B2") },
					},
				]),
			);
			const snap = h.reconciler.getSnapshot();
			// confirmed advanced with the peer's change.
			expect(snap.baseSeq).toBe(4);
			expect(fieldLabel(snap.confirmedDoc, F_B)).toBe("B2");
			// The human edit to A is still pending (not yet echoed).
			expect(snap.sentPending).toHaveLength(1);
			// Displayed shows BOTH — the merge.
			const displayed = h.docStore.getState();
			expect(fieldLabel(displayed.doc, F_A)).toBe("A2");
			expect(displayed.doc.fields[F_A]).toBe(localField);
			expect(fieldLabel(displayed.doc, F_B)).toBe("B2");
			// The refold carries the peer frame's exact admitted batch. Two label
			// edits do not make Preview rebuild its app-wide writer projection.
			expect(displayed.caseWriteProjectionRevision).toBe(projectionRevision);
			expect(h.reconciler.localBase()).toBe(displayed.doc);
			h.reconciler.onFrame(autosaveFrame(5, batchId as string, "u1", edit));
			expect(h.reconciler.getSnapshot().confirmedDoc).toBe(displayed.doc);
		});

		it("folds a remote batch through the undo stack so an undo target keeps the peer's change", () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// A local edit to field A — recorded as an undo entry (tracking is live).
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("A-local") },
				},
			]);
			expect(h.docStore.getState().canUndo ? 1 : 0).toBeGreaterThan(0);
			// A peer edits field B — a remote frame; `rebaseHistory` must fold it
			// through the undo stack so an undo doesn't snap the peer's change out.
			h.reconciler.onFrame(
				autosaveFrame(1, "peer", "u2", [
					{
						kind: "updateField",
						uuid: F_B,
						targetKind: "text",
						patch: { label: proseText("B-peer") },
					},
				]),
			);
			// Undo the local A edit. The restored state must still carry B-peer.
			takeHistoryStep(h.docStore, "undo");
			const afterUndo = h.docStore.getState();
			expect(fieldLabel(afterUndo.doc, F_A)).toBe("A");
			expect(fieldLabel(afterUndo.doc, F_B)).toBe("B-peer");
		});

		it("does not refold a pending stale-kind automation patch onto a peer's replacement kind", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeAutomationDoc(),
				userId: "u1",
			});
			applyLocal(h, [
				{
					kind: "updateAutomation",
					uuid: AUTOMATION,
					targetKind: "case-update",
					patch: { name: "Pending local rename", closeCase: true },
				},
			]);
			h.reconciler.dispatchHumanBatch();

			// A peer removes the logical target, then independently creates a
			// different automation kind with the same globally available UUID. The
			// reconciler refolds this tab's still-pending patch after each frame.
			h.reconciler.onFrame(
				autosaveFrame(1, "peer-remove-automation", "u2", [
					{
						kind: "removeAutomation",
						uuid: AUTOMATION,
						targetKind: "case-update",
					},
				]),
			);
			const peerAlert = conditionalAlertAutomation();
			h.reconciler.onFrame(
				autosaveFrame(2, "peer-add-alert", "u2", [
					{ kind: "addAutomation", automation: peerAlert },
				]),
			);

			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(1);
			expect(h.docStore.getState().doc.automations?.[AUTOMATION]).toEqual(
				peerAlert,
			);
		});

		it.each(["removeAutomation", "moveAutomation"] as const)(
			"does not refold a pending stale-kind %s onto a peer's replacement kind",
			(kind) => {
				const otherUuid = testUuid(`automation-reconciler-${kind}-other`);
				const otherUpdateUuid = testUuid(
					`automation-reconciler-${kind}-other-update`,
				);
				const other = {
					...caseUpdateAutomation(),
					uuid: otherUuid,
					name: "Other rule",
					updates: [
						{
							...caseUpdateAutomation().updates[0],
							uuid: otherUpdateUuid,
						},
					],
				} satisfies Automation;
				const base = editDoc(makeAutomationDoc(), (doc) => {
					doc.automations = { ...doc.automations, [otherUuid]: other };
					doc.automationOrder = [AUTOMATION, otherUuid];
				});
				const h = harness({
					appId: "app-1",
					baseSeq: 0,
					baseDoc: base,
					userId: "u1",
				});

				applyLocal(h, [
					kind === "removeAutomation"
						? {
								kind,
								uuid: AUTOMATION,
								targetKind: "case-update",
							}
						: {
								kind,
								uuid: AUTOMATION,
								targetKind: "case-update",
								after: otherUuid,
							},
				]);
				h.reconciler.dispatchHumanBatch();

				h.reconciler.onFrame(
					autosaveFrame(1, `peer-${kind}-remove`, "u2", [
						{
							kind: "removeAutomation",
							uuid: AUTOMATION,
							targetKind: "case-update",
						},
					]),
				);
				const peerAlert = conditionalAlertAutomation();
				h.reconciler.onFrame(
					autosaveFrame(2, `peer-${kind}-add-alert`, "u2", [
						{ kind: "addAutomation", automation: peerAlert, after: null },
					]),
				);

				expect(h.reconciler.getSnapshot().sentPending).toHaveLength(1);
				expect(h.docStore.getState().doc.automations?.[AUTOMATION]).toEqual(
					peerAlert,
				);
				expect(h.docStore.getState().doc.automationOrder).toEqual([
					AUTOMATION,
					otherUuid,
				]);
			},
		);
	});

	// ── Two-tab / echo classification ───────────────────────────────────
	describe("echo vs remote classification", () => {
		it("a runId-less frame from another tab of the SAME user is REMOTE, not a self-echo", () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// A peer TAB of the same user (u1) autosaves — actorId is u1 but NO runId,
			// and its batchId is NOT in this tab's awaitingEcho.
			h.reconciler.onFrame(
				autosaveFrame(1, "other-tab-batch", "u1", [
					{ kind: "setAppName", name: "FromOtherTab" },
				]),
			);
			// It advanced confirmed as a REMOTE change (applied to the doc).
			expect(h.reconciler.getSnapshot().confirmedDoc.appName).toBe(
				"FromOtherTab",
			);
			expect(h.docStore.getState().doc.appName).toBe("FromOtherTab");
		});

		it("a chat frame with this tab's actorId + active runId is a self-echo", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			h.reconciler.setSelfActiveRunId("run-1");
			// Register a chat batch (server committed it) as the SA would via the
			// data-mutations handler.
			h.reconciler.registerChatBatch({
				batchId: "chat-batch",
				runId: "run-1",
				mutations: admitMutationBatch([{ kind: "setAppName", name: "SAEdit" }]),
				seq: 1,
			});
			// Apply it to the store like the dispatcher does.
			applyLocal(h, [{ kind: "setAppName", name: "SAEdit" }]);

			// The echo arrives with actorId=self, runId=selfActiveRunId → echo, drops.
			h.reconciler.onFrame(
				chatFrame(1, "chat-batch", "u1", "run-1", [
					{ kind: "setAppName", name: "SAEdit" },
				]),
			);
			const snap = h.reconciler.getSnapshot();
			expect(snap.baseSeq).toBe(1);
			expect(snap.sentPending).toHaveLength(0);
			expect(snap.confirmedDoc.appName).toBe("SAEdit");
		});

		it("an MCP frame carrying this tab's actorId + run id is REMOTE (rebases undo), never an echo", () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// A chat run set the tab's active run id and ENDED without clearing it
			// (or a frame races the clear). MCP's deriveRunId CONTINUES the app's
			// stored run_id in a sliding window, so a same-user MCP edit arrives
			// with actorId=self AND runId=selfActiveRunId — but kind "mcp".
			h.reconciler.setSelfActiveRunId("run-1");
			// A local edit — recorded as an undo entry (tracking is live).
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("A-local") },
				},
			]);
			// The MCP frame must take the REMOTE branch: its mutations were never
			// applied to this tab's store, and the undo stack must absorb them.
			h.reconciler.onFrame({
				seq: 1,
				batchId: "mcp-batch",
				actorId: "u1",
				runId: "run-1",
				kind: "mcp",
				mutations: admitMutationBatch([
					{
						kind: "updateField",
						uuid: F_B,
						targetKind: "text",
						patch: { label: proseText("B-mcp") },
					},
				]),
			});
			expect(fieldLabel(h.docStore.getState().doc, F_B)).toBe("B-mcp");
			// Undo the local A edit — the restored state must still carry the MCP
			// change (an echo-classification would have skipped the rebase, and
			// this undo would silently revert the committed MCP edit).
			takeHistoryStep(h.docStore, "undo");
			const afterUndo = h.docStore.getState();
			expect(fieldLabel(afterUndo.doc, F_A)).toBe("A");
			expect(fieldLabel(afterUndo.doc, F_B)).toBe("B-mcp");
		});
	});

	// ── Chat-batch registration ordering ────────────────────────────────
	describe("registerChatBatch echo-vs-register ordering", () => {
		const NEW_MOD = testUuid("mod-new");
		const addModuleBatch: Mutation[] = [
			{
				kind: "addModule",
				module: {
					uuid: NEW_MOD,
					id: "m2",
					name: "Added",
					caseType: "patient",
					caseListMenuItem: {},
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
				},
			},
		];

		// The common ordering: the chat chunk registers the batch, THEN its echo
		// arrives and drops it. No duplication — the guardrail must not disturb this.
		it("register-BEFORE-echo (the common case) drops the batch on echo, no duplicate", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			h.reconciler.setSelfActiveRunId("run-1");
			// data-mutations lands first: register + apply to the store (as the
			// dispatcher does). The batch is NOT yet confirmed, so the dispatcher
			// must applyMany (alreadyConfirmed === false).
			const reg = h.reconciler.registerChatBatch({
				batchId: "chat-1",
				runId: "run-1",
				mutations: admitMutationBatch(addModuleBatch),
				seq: 1,
			});
			expect(reg.alreadyConfirmed).toBe(false);
			applyLocal(h, addModuleBatch);
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(1);

			// Then the echo arrives (actorId=self, runId=active) → drops the batch.
			h.reconciler.onFrame(
				chatFrame(1, "chat-1", "u1", "run-1", addModuleBatch),
			);

			const snap = h.reconciler.getSnapshot();
			expect(snap.baseSeq).toBe(1);
			expect(snap.sentPending).toHaveLength(0);
			// The module appears EXACTLY once in the confirmed order array, and
			// localBase (confirmed ⊕ the now-empty pending) carries no re-fold.
			expect(snap.confirmedDoc.moduleOrder).toEqual([MOD, NEW_MOD]);
			expect(h.reconciler.localBase().moduleOrder).toEqual([MOD, NEW_MOD]);
		});

		// The race: the echo frame beats the `data-mutations` chunk (two independent
		// transports — the commit writes the durable stream → /stream echo BEFORE the chat
		// chunk is written). The echo applies the batch to confirmedDoc and advances
		// baseSeq; the late registration must NOT re-register (its seq is already
		// confirmed) or the non-dedup addModule reducer splices the uuid TWICE.
		it("echo-BEFORE-register drops the stale registration — the uuid is not duplicated", () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			h.reconciler.setSelfActiveRunId("run-1");

			// The echo lands FIRST — classified as an echo (actorId=self + active
			// runId) even though the batch isn't registered yet. applyEcho folds the
			// addModule into confirmedDoc and advances baseSeq to 1; dropBatch no-ops
			// (nothing registered).
			h.reconciler.onFrame(
				chatFrame(1, "chat-1", "u1", "run-1", addModuleBatch),
			);
			expect(h.reconciler.getSnapshot().baseSeq).toBe(1);
			expect(h.reconciler.getSnapshot().confirmedDoc.moduleOrder).toEqual([
				MOD,
				NEW_MOD,
			]);

			// NOW the late data-mutations chunk registers the same batch at seq 1.
			// Its seq (1) <= baseSeq (1) → the batch is already in confirmedDoc, so
			// the guard MUST drop it rather than push it into sentPending (a re-fold
			// would splice NEW_MOD into moduleOrder a SECOND time), and it reports
			// `alreadyConfirmed` so the dispatcher skips its store applyMany too.
			const reg = h.reconciler.registerChatBatch({
				batchId: "chat-1",
				runId: "run-1",
				mutations: admitMutationBatch(addModuleBatch),
				seq: 1,
			});
			expect(reg.alreadyConfirmed).toBe(true);

			const snap = h.reconciler.getSnapshot();
			// Nothing re-registered — no double-apply.
			expect(snap.sentPending).toHaveLength(0);
			expect(snap.awaitingEcho.has("chat-1")).toBe(false);
			// The module appears EXACTLY once — without the guard the late
			// registration re-folds the addModule and moduleOrder becomes
			// [MOD, NEW_MOD, NEW_MOD] (the non-dedup splice), duplicating the entity.
			expect(snap.confirmedDoc.moduleOrder).toEqual([MOD, NEW_MOD]);
			// localBase carries no re-fold (empty pending), so it too holds one module.
			expect(h.reconciler.localBase().moduleOrder).toEqual([MOD, NEW_MOD]);
		});
	});

	// ── 409 loop protection ─────────────────────────────────────────────
	describe("409 conflict", () => {
		it("drops the rejected batchId on reload so it is not re-sent (no infinite loop)", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Conflicting" }]);
			const batchId = h.reconciler.dispatchHumanBatch();
			expect(batchId).toBeDefined();

			// The reload the 409 triggers returns fresh state at seq 3.
			h.reloadQueue.push({ blueprint: makeDoc("ServerWins"), seq: 3 });
			await h.resolvePut(0, {
				ok: false,
				kind: "commitRejected",
				reason: null,
			});
			// Let the deferred reload run.
			await Promise.resolve();
			await Promise.resolve();

			const snap = h.reconciler.getSnapshot();
			expect(snap.baseSeq).toBe(3);
			// The rejected batch is GONE from sentPending — not re-folded, not re-sent.
			expect(snap.sentPending).toHaveLength(0);
			expect(snap.awaitingEcho.has(batchId as string)).toBe(false);
			// Confirmed is the server's version; no extra PUT was issued.
			expect(snap.confirmedDoc.appName).toBe("ServerWins");
			expect(h.puts).toHaveLength(1); // only the original, never re-sent
		});

		/** Two human batches sent (the second waits behind the first's PUT)
		 *  and a third still queued in the store. */
		function threeEdits(h: Harness, signals: SaveSignal[]): void {
			const observe = (signal: SaveSignal) => signals.push(signal);
			applyLocal(h, [{ kind: "setAppName", name: "One" }]);
			h.reconciler.dispatchHumanBatch(observe);
			applyLocal(h, [{ kind: "setAppName", name: "Two" }]);
			h.reconciler.dispatchHumanBatch(observe);
			applyLocal(h, [{ kind: "setAppName", name: "Three" }]);
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(2);
			expect(h.docStore.getState().peekCommandBatches()).toHaveLength(1);
		}

		it("a placement-recorded 409 hands the rejected human batches and queued commands to onPlacementConflict after the reload", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			const signals: SaveSignal[] = [];
			threeEdits(h, signals);
			h.enableManualReload();
			await h.resolvePut(0, {
				ok: false,
				kind: "commitRejected",
				reason: "placement-recorded",
			});
			expect(signals).toContainEqual({
				kind: "conflict",
				cause: "placement-recorded",
			});
			// The queue and the local history go at once, as for any rejection;
			// the replay waits for the reload.
			expect(h.docStore.getState().peekCommandBatches()).toHaveLength(0);
			expect(h.docStore.getState().canUndo).toBe(false);
			expect(h.placementReplays).toHaveLength(0);
			expect(h.pendingReloads()).toBe(1);

			await h.resolveReload({ blueprint: makeDoc("Published"), seq: 3 });

			const snap = h.reconciler.getSnapshot();
			expect(snap.baseSeq).toBe(3);
			expect(snap.sentPending).toHaveLength(0);
			expect(h.docStore.getState().doc.appName).toBe("Published");
			expect(h.puts).toHaveLength(1);
			expect(h.placementReplays).toHaveLength(1);
			expect(
				h.placementReplays[0]?.map((batch) =>
					batch.map((mutation) => ({ ...mutation })),
				),
			).toEqual([
				[{ kind: "setAppName", name: "One" }],
				[{ kind: "setAppName", name: "Two" }],
				[{ kind: "setAppName", name: "Three" }],
			]);

			// Handed once: a later reload offers nothing again.
			h.reconciler.onReloadEvent();
			await h.resolveReload({ blueprint: makeDoc("Published"), seq: 3 });
			expect(h.placementReplays).toHaveLength(1);
		});

		it("drops the replay when the reload ends view-only", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			threeEdits(h, []);
			h.enableManualReload();
			await h.resolvePut(0, {
				ok: false,
				kind: "commitRejected",
				reason: "placement-recorded",
			});
			await h.resolveReload({
				blueprint: makeDoc("Published"),
				seq: 3,
				role: "viewer",
				canEdit: false,
			});
			expect(h.sessionApi.getState().canEdit).toBe(false);
			expect(h.placementReplays).toHaveLength(0);

			// Edit access coming back later does not revive the dropped edits.
			h.reconciler.onReloadEvent();
			await h.resolveReload({ blueprint: makeDoc("Published"), seq: 3 });
			expect(h.sessionApi.getState().canEdit).toBe(true);
			expect(h.placementReplays).toHaveLength(0);
		});

		it("any other 409 behaves as before", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			const signals: SaveSignal[] = [];
			threeEdits(h, signals);
			h.enableManualReload();
			await h.resolvePut(0, {
				ok: false,
				kind: "commitRejected",
				reason: null,
			});
			const conflicts = signals.filter((signal) => signal.kind === "conflict");
			expect(conflicts).toEqual([{ kind: "conflict" }]);
			expect(h.docStore.getState().peekCommandBatches()).toHaveLength(0);

			await h.resolveReload({ blueprint: makeDoc("ServerWins"), seq: 3 });
			const snap = h.reconciler.getSnapshot();
			expect(snap.baseSeq).toBe(3);
			expect(snap.sentPending).toHaveLength(0);
			expect(h.docStore.getState().doc.appName).toBe("ServerWins");
			expect(h.puts).toHaveLength(1);
			expect(h.placementReplays).toHaveLength(0);
		});
	});

	describe("reversible access reloads", () => {
		it.each(["reauth", "notFound", "scopeChanged"] as const)(
			"preserves the pending batch for %s and pauses it for a viewer snapshot",
			async (kind) => {
				const base = makeDoc("Base");
				const h = harness({
					appId: "app-1",
					baseSeq: 0,
					baseDoc: base,
					userId: "u1",
				});
				applyLocal(h, [{ kind: "setAppName", name: "Waiting edit" }]);
				const signals: SaveSignal[] = [];
				const batchId = h.reconciler.dispatchHumanBatch((signal) =>
					signals.push(signal),
				);
				h.reloadQueue.push({
					blueprint: base,
					seq: 0,
					role: "viewer",
					canEdit: false,
				});

				await h.resolvePut(0, { ok: false, kind });

				expect(h.sessionApi.getState()).toMatchObject({
					role: "viewer",
					canEdit: false,
					accessPhase: "authorized",
				});
				expect(h.reconciler.getSnapshot().sentPending[0]?.batchId).toBe(
					batchId,
				);
				expect(h.docStore.getState().doc.appName).toBe("Waiting edit");
				expect(h.puts).toHaveLength(1);
				expect(signals.at(-1)).toEqual({ kind: "accessChanged" });
			},
		);

		it("resumes a preserved pending batch after a later editor snapshot", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Waiting edit" }]);
			h.reconciler.dispatchHumanBatch();
			h.reloadQueue.push({
				blueprint: base,
				seq: 0,
				role: "viewer",
				canEdit: false,
			});
			await h.resolvePut(0, { ok: false, kind: "reauth" });
			h.reloadQueue.push({ blueprint: base, seq: 0 });

			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			expect(h.sessionApi.getState().canEdit).toBe(true);
			expect(h.puts).toHaveLength(2);
		});

		it("dispatches an unbatched human delta when edit access returns", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			/* This edit has not reached the autosave leading/trailing edge yet, so it
			 * exists only as `humanUncommitted`, never in `sentPending`. */
			applyLocal(h, [{ kind: "setAppName", name: "Waiting unbatched edit" }]);
			h.reloadQueue.push({
				blueprint: base,
				seq: 0,
				role: "viewer",
				canEdit: false,
			});

			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			expect(h.puts).toHaveLength(0);
			expect(h.docStore.getState().doc.appName).toBe("Waiting unbatched edit");
			expect(h.sessionApi.getState()).toMatchObject({
				canEdit: false,
				hasWaitingAccessChanges: true,
			});

			h.reloadQueue.push({ blueprint: base, seq: 0 });
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			expect(h.sessionApi.getState()).toMatchObject({
				canEdit: true,
				hasWaitingAccessChanges: false,
			});
			expect(h.puts).toHaveLength(1);
			expect(h.puts[0].mutations).toEqual([
				{ kind: "setAppName", name: "Waiting unbatched edit" },
			]);
		});

		it("reports viewer-to-editor recovery through the current save observer", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			const signals: SaveSignal[] = [];
			h.reconciler.registerSaveObserver((signal) => signals.push(signal), 0);

			/* The edit is still human-uncommitted when a viewer snapshot lands, so
			 * there is no batch-local observer for recovery to reuse. */
			applyLocal(h, [{ kind: "setAppName", name: "Recovered edit" }]);
			h.reloadQueue.push({
				blueprint: base,
				seq: 0,
				role: "viewer",
				canEdit: false,
			});
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			expect(h.puts).toHaveLength(0);

			h.reloadQueue.push({ blueprint: base, seq: 0 });
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			expect(h.puts).toHaveLength(1);
			expect(signals).toContainEqual({ kind: "saving" });
		});

		it("retargets a preserved pending batch to the current-epoch observer", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			const oldSignals: SaveSignal[] = [];
			h.reconciler.registerSaveObserver((signal) => oldSignals.push(signal), 0);
			applyLocal(h, [{ kind: "setAppName", name: "Waiting edit" }]);
			h.reconciler.dispatchHumanBatch();
			h.reloadQueue.push({
				blueprint: base,
				seq: 0,
				role: "viewer",
				canEdit: false,
			});
			await h.resolvePut(0, { ok: false, kind: "reauth" });

			/* Scope advance remounts the scoped-toast closure. The old pending batch
			 * must now report its re-send and failure through this observer. */
			const currentSignals: SaveSignal[] = [];
			h.reconciler.registerSaveObserver(
				(signal) => currentSignals.push(signal),
				1,
			);
			const lateStaleSignals: SaveSignal[] = [];
			h.reconciler.registerSaveObserver(
				(signal) => lateStaleSignals.push(signal),
				0,
			);
			h.reloadQueue.push({ blueprint: base, seq: 0 });
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			expect(h.puts).toHaveLength(2);

			await h.resolvePut(1, { ok: false, kind: "network" });
			expect(currentSignals).toEqual([{ kind: "saving" }, { kind: "error" }]);
			expect(lateStaleSignals).toEqual([]);
			expect(oldSignals.at(-1)).toEqual({ kind: "accessChanged" });
		});
	});

	// ── Reload drop rules ───────────────────────────────────────────────
	describe("reload reconciliation", () => {
		it("drops batches acked <= M and re-folds the un-acked ones", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 5,
				baseDoc: base,
				userId: "u1",
			});
			// Batch 1: acked at seq 6 (will be <= M).
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("A6") },
				},
			]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: true, seq: 6 });
			// Batch 2: acked at seq 8 (will be > M) — must survive the reload.
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_B,
					targetKind: "text",
					patch: { label: proseText("B8") },
				},
			]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(1, { ok: true, seq: 8 });

			// A reload at M=7 arrives (a retention sentinel). Fresh doc has A6 folded
			// (acked <=7) but not B8.
			const reloaded = fold(base, [
				[
					{
						kind: "updateField",
						uuid: F_A,
						targetKind: "text",
						patch: { label: proseText("A6") },
					},
				],
			]);
			h.reloadQueue.push({ blueprint: reloaded, seq: 7 });
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();

			const snap = h.reconciler.getSnapshot();
			expect(snap.baseSeq).toBe(7);
			// Batch 1 (acked 6 <= 7) dropped; batch 2 (acked 8 > 7) kept.
			expect(snap.sentPending).toHaveLength(1);
			expect(snap.sentPending[0].ackedSeq).toBe(8);
			// Displayed carries the reloaded A6 AND the still-pending B8.
			const displayed = h.docStore.getState();
			expect(fieldLabel(displayed.doc, F_A)).toBe("A6");
			expect(fieldLabel(displayed.doc, F_B)).toBe("B8");
		});

		it("a server-written change's reload re-folds an unacknowledged edit onto the new head and clears history", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 3,
				baseDoc: base,
				userId: "u1",
			});
			// Sent and unacknowledged, and still queued: neither is in the head.
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("Sent label") },
				},
			]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network" });
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			expect(h.docStore.getState().canUndo).toBe(true);

			// Another member brought changes in from CommCare HQ at seq 4.
			const broughtIn = fold(base, [[{ kind: "setAppName", name: "From HQ" }]]);
			h.reloadQueue.push({ blueprint: broughtIn, seq: 4 });
			h.reconciler.onReloadEvent();
			await vi.waitFor(() =>
				expect(h.reconciler.getSnapshot().baseSeq).toBe(4),
			);

			const displayed = h.docStore.getState();
			expect(displayed.doc.appName).toBe("From HQ");
			expect(fieldLabel(displayed.doc, F_A)).toBe("Sent label");
			expect(displayed.doc.forms[FORM].purpose).toBe("Local purpose");
			expect(displayed.canUndo).toBe(false);
			// Both stay unacknowledged; an editor's landed reload sends the
			// queued one at once.
			expect(
				h.reconciler
					.getSnapshot()
					.sentPending.map((batch) => batch.ackedSeq ?? null),
			).toEqual([null, null]);
			expect(displayed.peekCommandBatches()).toEqual([]);
			expect(h.resubscribeCursors).toEqual([4]);
		});

		it("defers a reload until no PUT is in flight", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Pending" }]);
			h.reconciler.dispatchHumanBatch();
			// A reload event arrives WHILE the PUT is still un-resolved.
			h.reloadQueue.push({ blueprint: makeDoc("Fresh"), seq: 2 });
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			// The reload is deferred — putsInFlight > 0.
			expect(h.reloadCalls).toBe(0);
			expect(h.reconciler.getSnapshot().reloadPending).toBe(true);

			// The PUT resolves → the deferred reload now runs.
			await h.resolvePut(0, { ok: true, seq: 2 });
			await Promise.resolve();
			await Promise.resolve();
			expect(h.reloadCalls).toBe(1);
		});
	});

	// ── Retry loop (network failure) ────────────────────────────────────
	describe("network-failure retry loop", () => {
		it("re-sends an un-acked batch via the retry loop until its echo arrives", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Retry" }]);
			const batchId = h.reconciler.dispatchHumanBatch();
			// The first PUT fails with a network error.
			await h.resolvePut(0, { ok: false, kind: "network" });
			// The batch stays in sentPending; a retry is scheduled.
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(1);

			// Fire the retry — it re-PUTs the SAME batchId (idempotent via batchDedup).
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(2);
			expect(h.puts[1].batchId).toBe(batchId);
			// This time the PUT succeeds.
			await h.resolvePut(1, { ok: true, seq: 1 });
			// The echo drops the batch and no further retry is scheduled.
			h.reconciler.onFrame(
				autosaveFrame(1, batchId as string, "u1", [
					{ kind: "setAppName", name: "Retry" },
				]),
			);
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(0);
			await h.runScheduledRetry(); // no-op — nothing scheduled
			expect(h.puts).toHaveLength(2);
		});
	});

	// ── A save the page's departure interrupted ────────────────────────
	describe("interrupted save", () => {
		it("keeps the batch and the reload deferred behind it until recovery resumes", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Interrupted" }]);
			const signals: string[] = [];
			const batchId = h.reconciler.dispatchHumanBatch((signal) =>
				signals.push(signal.kind),
			);
			h.reloadQueue.push({ blueprint: makeDoc("Fresh"), seq: 2 });
			h.reconciler.onReloadEvent();
			expect(h.reconciler.getSnapshot().reloadPending).toBe(true);
			// The page departs: the provider suspends, then the PUT is cut off.
			h.reconciler.suspendRecovery();
			await h.resolvePut(0, { ok: false, kind: "interrupted" });

			// Nothing failed: no error signal, no report, no reload on a departing
			// page, and the edit stays unacknowledged.
			expect(signals).toEqual(["saving"]);
			expect(h.saveErrors).toEqual([]);
			expect(h.reloadCalls).toBe(0);
			expect(h.reconciler.getSnapshot()).toMatchObject({
				reloadPending: true,
				reloadInFlight: false,
			});
			expect(h.reconciler.getSnapshot().sentPending).toEqual([
				expect.objectContaining({ batchId, putInFlight: false }),
			]);
			expect(
				h.reconciler.getSnapshot().sentPending[0].ackedSeq,
			).toBeUndefined();
			expect(h.docStore.getState().doc.appName).toBe("Interrupted");

			// A restored page resumes: the deferred reload runs on the tick, and
			// the landed reload re-sends the same batch.
			h.reconciler.resumeRecovery();
			await h.runScheduledRetry();
			expect(h.reloadCalls).toBe(1);
			await vi.waitFor(() => expect(h.puts).toHaveLength(2));
			expect(h.puts[1].batchId).toBe(batchId);
			expect(h.docStore.getState().doc.appName).toBe("Interrupted");
			await h.resolvePut(1, { ok: true, seq: 3 });
			expect(signals).toEqual(["saving", "saving", "saved"]);
			expect(h.saveErrors).toEqual([]);
		});

		it("re-sends a batch whose interruption arrives after recovery resumed", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Late" }]);
			const signals: string[] = [];
			const batchId = h.reconciler.dispatchHumanBatch((signal) =>
				signals.push(signal.kind),
			);
			h.reconciler.suspendRecovery();
			h.reconciler.resumeRecovery();
			await h.resolvePut(0, { ok: false, kind: "interrupted" });
			expect(signals).toEqual(["saving"]);
			expect(h.saveErrors).toEqual([]);
			expect(h.hasScheduledRetry()).toBe(true);
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(2);
			expect(h.puts[1].batchId).toBe(batchId);
			await h.resolvePut(1, { ok: true, seq: 1 });
			expect(signals).toEqual(["saving", "saving", "saved"]);
			expect(h.saveErrors).toEqual([]);
		});

		it("reports a transport failure once and names where the transport failed", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Outage" }]);
			const signals: string[] = [];
			h.reconciler.dispatchHumanBatch((signal) => signals.push(signal.kind));
			const error = new TypeError("network error");
			await h.resolvePut(0, {
				ok: false,
				kind: "network",
				detail: "HTTP 200 response whose body could not be read",
				error,
				transport: "body",
			});
			expect(signals).toEqual(["saving", "error"]);
			expect(h.saveErrors).toEqual([
				{
					operation: "autosave-put",
					failureKind: "network",
					detail: "HTTP 200 response whose body could not be read",
					httpStatus: undefined,
					error,
					transport: "body",
				},
			]);
			expect(h.hasScheduledRetry()).toBe(true);
			await h.runScheduledRetry();
			await h.resolvePut(1, { ok: true, seq: 1 });
			expect(h.saveErrors).toHaveLength(1);
		});
	});

	// ── Recovery-path hardening (reload/retry/dispose) ────
	describe("recovery-path hardening", () => {
		// [1] — a failed reload GET with NO pending batch must recover on the
		// retry tick (there is nothing to re-send, so the tick must re-attempt
		// the reload itself; otherwise a quiet tab is frozen at a stale baseSeq).
		it("[1] a failed reload GET with no pending batch recovers on the retry tick", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: base,
				userId: "u1",
			});
			h.enableManualReload();
			// A gap frame with no local edit → reload. The GET fails.
			h.reconciler.onFrame(
				autosaveFrame(5, "peer", "u2", [{ kind: "setAppName", name: "Far" }]),
			);
			expect(h.pendingReloads()).toBe(1);
			await h.failReload();
			// No un-acked batch exists, but the reload re-armed + scheduled a tick.
			expect(h.reconciler.getSnapshot().reloadPending).toBe(true);
			expect(h.hasScheduledRetry()).toBe(true);

			// The retry tick re-attempts the reload (NOT just a batch re-send).
			await h.runScheduledRetry();
			expect(h.pendingReloads()).toBe(1);
			await h.resolveReload({ blueprint: makeDoc("Recovered"), seq: 5 });
			expect(h.reconciler.getSnapshot().baseSeq).toBe(5);
			expect(h.reconciler.getSnapshot().confirmedDoc.appName).toBe("Recovered");
			expect(h.saveErrors).toEqual([
				expect.objectContaining({
					operation: "reload-get",
					failureKind: "unexpected-error",
					error: expect.any(Error),
				}),
			]); // [7] outage reported
		});

		// [2] — a reload deferred behind an in-flight PUT runs when that PUT
		// FAILS (not only when it 200s).
		it("[2] a deferred reload runs when its blocking PUT fails (network)", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Pending" }]);
			h.reconciler.dispatchHumanBatch();
			// A reload event arrives WHILE the PUT is un-resolved → deferred.
			h.reloadQueue.push({ blueprint: makeDoc("Fresh"), seq: 2 });
			h.reconciler.onReloadEvent();
			expect(h.reloadCalls).toBe(0);
			expect(h.reconciler.getSnapshot().reloadPending).toBe(true);

			// The PUT FAILS (network) — the deferred reload must still run now that
			// no PUT is in flight, not wait for a later re-send to 200.
			await h.resolvePut(0, { ok: false, kind: "network" });
			expect(h.reloadCalls).toBe(1);
			expect(h.reconciler.getSnapshot().baseSeq).toBe(2);
		});

		// [3] — dispose() during an in-flight reload makes the resolution a
		// no-op: no resubscribe (a leaked EventSource), no store write.
		it("[3] dispose() during an in-flight reload is a no-op (no resubscribe)", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: base,
				userId: "u1",
			});
			h.enableManualReload();
			h.reconciler.onFrame(
				autosaveFrame(5, "peer", "u2", [{ kind: "setAppName", name: "X" }]),
			);
			expect(h.pendingReloads()).toBe(1);
			// Unmount while the reload GET is still awaiting.
			h.reconciler.dispose();
			expect(h.reconciler.getSnapshot().disposed).toBe(true);
			// The GET resolves AFTER dispose — must not resubscribe or advance base.
			await h.resolveReload({ blueprint: makeDoc("Late"), seq: 5 });
			expect(h.resubscribeCursors).toEqual([]);
			expect(h.reconciler.getSnapshot().baseSeq).toBe(1);
		});

		// [4] — two overlapping reload triggers run EXACTLY ONE reload at a time
		// and the 409's rejectedBatchId survives the coalesce.
		it("[4] overlapping reload triggers coalesce into one reload; rejected batch stays dropped", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: base,
				userId: "u1",
			});
			h.enableManualReload();
			// A local edit that will 409 (its batchId must be dropped on reload).
			applyLocal(h, [{ kind: "setAppName", name: "Conflicting" }]);
			const rejected = h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, {
				ok: false,
				kind: "commitRejected",
				reason: null,
			});
			// The 409 kicked off a reload (manual — pending).
			expect(h.pendingReloads()).toBe(1);
			expect(h.reconciler.getSnapshot().reloadInFlight).toBe(true);

			// A SECOND reload trigger (a retention sentinel — bypasses `onFrame`'s
			// own guard and hits `maybeRunDeferredReload` directly) arrives
			// mid-reload. The coalesce guard must NOT start a second concurrent
			// reload — that would double-resubscribe + clear `rejectedBatchId` out
			// from under the first, weakening the 409-loop break.
			h.reconciler.onReloadEvent();
			expect(h.pendingReloads()).toBe(1); // still exactly one

			// The first reload resolves at seq 4; the coalesced follow-up runs once.
			await h.resolveReload({ blueprint: makeDoc("ServerWins"), seq: 4 });
			// The rejected batch was dropped (not re-sent into a fresh 409).
			const snap = h.reconciler.getSnapshot();
			expect(snap.sentPending.some((b) => b.batchId === rejected)).toBe(false);
			expect(h.puts).toHaveLength(1); // the rejected batch never re-sent
			// Exactly one follow-up reload runs for the coalesced re-arm.
			expect(h.pendingReloads()).toBe(1);
			await h.resolveReload({ blueprint: makeDoc("Latest"), seq: 4 });
			expect(h.reconciler.getSnapshot().baseSeq).toBe(4);
		});

		// [5] — a CONTIGUOUS frame arriving DURING the reload GET isn't applied
		// (which would advance baseSeq ABOVE the reload's M, so the reload would
		// then regress baseSeq BACKWARD and discard the frame's committed change).
		it("[5] a contiguous frame during the reload GET isn't lost; baseSeq stays monotonic", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: base,
				userId: "u1",
			});
			h.enableManualReload();
			// A retention sentinel → reload; baseSeq stays 1 (no seq applied).
			h.reconciler.onReloadEvent();
			expect(h.pendingReloads()).toBe(1);

			// CONTIGUOUS frames arrive WHILE the GET is in flight. Applying seq 2
			// then 3 would push baseSeq to 3; the reload (M=2) would then set
			// baseSeq back to 2 — a regression that discards the seq-3 change.
			// With the guard they re-arm a follow-up reload instead of applying.
			h.reconciler.onFrame(
				autosaveFrame(2, "peer", "u2", [{ kind: "setAppName", name: "Two" }]),
			);
			h.reconciler.onFrame(
				autosaveFrame(3, "peer", "u2", [{ kind: "setAppName", name: "Three" }]),
			);
			// The reload resolves at M=2 — baseSeq lands at 2 authoritatively, never
			// regressing from a frame that was (wrongly) applied to 3.
			await h.resolveReload({ blueprint: makeDoc("At2"), seq: 2 });
			expect(h.reconciler.getSnapshot().baseSeq).toBe(2);
			// The frames weren't discarded: they re-armed a follow-up reload that
			// picks up everything past M (seq 3+).
			expect(h.reconciler.getSnapshot().reloadInFlight).toBe(true);
			expect(h.pendingReloads()).toBe(1);
			await h.resolveReload({ blueprint: makeDoc("At3"), seq: 3 });
			expect(h.reconciler.getSnapshot().baseSeq).toBe(3);
			expect(h.reconciler.getSnapshot().confirmedDoc.appName).toBe("At3");
		});

		// [6] — the retry tick does NOT re-send a batch whose first PUT is still
		// in flight (no redundant concurrent PUT).
		it("[6] the retry tick doesn't double-send a batch whose PUT is still in flight", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// Batch A fails → schedules a retry, and A is now awaiting its re-send.
			applyLocal(h, [{ kind: "setAppName", name: "A" }]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network" });
			// The retry re-sends A (PUT #2), which stays IN FLIGHT (unresolved).
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(2);
			expect(h.reconciler.getSnapshot().sentPending[0].putInFlight).toBe(true);

			// A second retry tick fires while A's re-send is still open — it must
			// NOT fire a third concurrent PUT for the same in-flight batch.
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(2);
		});

		// [2] — a PERMANENT rejection (400/401) is TERMINAL: it FREEZES the
		// reconciler (no more PUTs, ignore frames), stops the retry loop, and
		// surfaces + reports — never a retry-forever wedge.
		it("[2] a permanent (400) rejection freezes the reconciler and reports (no retry)", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// A local edit whose PUT the server permanently rejects (a 400).
			applyLocal(h, [{ kind: "setAppName", name: "Bad" }]);
			const observed: string[] = [];
			h.reconciler.dispatchHumanBatch((s) => observed.push(s.kind));
			await h.resolvePut(0, CANONICALITY_OUTCOME);

			const snap = h.reconciler.getSnapshot();
			// TERMINAL: frozen (no more PUTs), retry stopped, surfaced + reported.
			expect(snap.revoked).toBe(true);
			expect(h.reconciler.canPut()).toBe(false);
			expect(h.hasScheduledRetry()).toBe(false);
			expect(observed).toContain("permanent");
			expect(h.saveErrors).toContainEqual({
				operation: "autosave-put",
				failureKind: "canonicality",
				mutationIndex: 0,
				pointer: "/0",
				reason: "schema-parse",
			});
			// A later frame is ignored (frozen) — no further mutation.
			h.reconciler.onFrame(
				autosaveFrame(1, "peer", "u2", [{ kind: "setAppName", name: "Late" }]),
			);
			expect(h.reconciler.getSnapshot().baseSeq).toBe(0);
		});

		// A permanent rejection with a DEPENDENT stacked batch does NOT
		// silently lose it: the terminal freeze discards the whole local stack at
		// once (the user reloads), rather than dropping B1 and no-op-losing B2.
		it("a permanent rejection with a dependent stacked batch loses nothing silently", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// B1 renames field A; B2 (stacked after) renames it again — B2 depends
			// on B1's base. Two dispatches.
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("A1") },
				},
			]);
			h.reconciler.dispatchHumanBatch();
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("A2") },
				},
			]);
			h.reconciler.dispatchHumanBatch();
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(2);

			// B1's PUT is permanently rejected → terminal freeze. B2 is NOT silently
			// applied-or-lost; the whole stack is frozen for the user to reload.
			await h.resolvePut(0, CANONICALITY_OUTCOME);
			const snap = h.reconciler.getSnapshot();
			expect(snap.revoked).toBe(true);
			expect(h.reconciler.canPut()).toBe(false);
			// No further PUT is attempted for B2 (frozen).
			await h.runScheduledRetry();
			expect(h.reconciler.canPut()).toBe(false);
		});

		// The send pipeline is SINGLE-FLIGHT and IN-ORDER: stacked batches are
		// dependent by construction (each is diffed against a localBase that
		// already folds its predecessors), so a successor never races its
		// predecessor over the wire — two PUTs landing on different instances
		// commit in arbitrary order and the later-diffed batch 409s on entities
		// its predecessor hadn't created yet (a silent drop with no real
		// conflict). An ACKED head releases the pipeline; its echo isn't needed.
		it("a batch dispatched behind an un-acked predecessor waits for its ack (ordered pipeline)", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// B1 in flight.
			applyLocal(h, [{ kind: "setAppName", name: "One" }]);
			const b1 = h.reconciler.dispatchHumanBatch();
			expect(h.puts).toHaveLength(1);
			// B2 dispatched while B1 is un-acked — queued, NOT sent.
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			const b2 = h.reconciler.dispatchHumanBatch();
			expect(b2).toBeDefined();
			expect(h.puts).toHaveLength(1);
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(2);
			// B1 acks → the pipeline releases B2 immediately (no echo needed —
			// the server already holds B1, so B2's PUT builds on committed state).
			await h.resolvePut(0, { ok: true, seq: 1 });
			expect(h.puts).toHaveLength(2);
			expect(h.puts[0]?.batchId).toBe(b1);
			expect(h.puts[1]?.batchId).toBe(b2);
			await h.resolvePut(1, { ok: true, seq: 2 });
		});

		it("a re-send after a network failure targets the pipeline HEAD, and a new dispatch never overtakes it", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// B1 fails on the network — kept, retry scheduled.
			applyLocal(h, [{ kind: "setAppName", name: "One" }]);
			const b1 = h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network" });
			// The user keeps editing; B2's dispatch pumps the pipeline — which
			// re-sends the HEAD (B1), never B2 ahead of it.
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			const b2 = h.reconciler.dispatchHumanBatch();
			expect(h.puts).toHaveLength(2);
			expect(h.puts[1]?.batchId).toBe(b1); // the head re-sent, not B2
			// B1's re-send acks → B2 follows, strictly ordered.
			await h.resolvePut(1, { ok: true, seq: 1 });
			expect(h.puts).toHaveLength(3);
			expect(h.puts[2]?.batchId).toBe(b2);
			await h.resolvePut(2, { ok: true, seq: 2 });
		});

		// The provider's effect cleanup clears its backing timers DIRECTLY, so it
		// must also drop the reconciler's scheduled-tick latch (suspendRecovery)
		// and re-arm outstanding work on the replayed setup (resumeRecovery) — or
		// a StrictMode suspend→start cycle wedges the retry loop forever
		// (`scheduleRetryLoop` early-returns on the stale truthy latch).
		it("suspendRecovery + resumeRecovery re-arm a retry that spanned the suspend window", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// A network-failed batch — a retry tick is scheduled.
			applyLocal(h, [{ kind: "setAppName", name: "Edit" }]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network" });
			expect(h.hasScheduledRetry()).toBe(true);

			// The mount effect's cleanup fires (StrictMode replay): the provider
			// cancels the timer and drops the reconciler's latch…
			h.reconciler.suspendRecovery();
			expect(h.hasScheduledRetry()).toBe(false);
			// …and the replayed setup re-arms the outstanding work.
			h.reconciler.resumeRecovery();
			expect(h.hasScheduledRetry()).toBe(true);
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(2); // the batch re-sent
			await h.resolvePut(1, { ok: true, seq: 1 });
		});

		it("[C8b] resumeRecovery with nothing outstanding stays idle", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			h.reconciler.suspendRecovery();
			h.reconciler.resumeRecovery();
			expect(h.hasScheduledRetry()).toBe(false);
		});

		// [2b] — a 401 (session lapsed) is RECOVERABLE, not permanent: the batch is
		// KEPT (not frozen, not discarded) and retried, so a cookie refresh /
		// re-login saves the work. (The provider maps 401 → network; here we inject
		// that outcome to assert the reconciler keeps the batch for retry.)
		it("[2b] a recoverable 401 (mapped to network) keeps the batch and retries — no discard", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Edit" }]);
			const batchId = h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network", detail: "HTTP 401" });
			const snap = h.reconciler.getSnapshot();
			// NOT frozen, NOT discarded — kept for retry.
			expect(snap.revoked).toBe(false);
			expect(h.reconciler.canPut()).toBe(true);
			expect(snap.sentPending).toHaveLength(1);
			expect(snap.awaitingEcho.has(batchId as string)).toBe(true);
			expect(h.hasScheduledRetry()).toBe(true);
			// The retry re-sends it (a re-auth would let it succeed).
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(2);
			expect(h.puts[1].batchId).toBe(batchId);
		});

		// [3b] — a 413 (delta too large) STOPS the retry loop (no storm) but KEEPS
		// the edits (no freeze, no discard). Surfaced + reported.
		it("[3b] a 413 (tooLarge) stops the retry loop without discarding or freezing", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Big" }]);
			const observed: string[] = [];
			const batchId = h.reconciler.dispatchHumanBatch((s) =>
				observed.push(s.kind),
			);
			await h.resolvePut(0, {
				ok: false,
				kind: "tooLarge",
				detail: "HTTP 413",
			});
			const snap = h.reconciler.getSnapshot();
			// NOT frozen (canPut still true), NOT discarded (batch kept), NO retry.
			expect(snap.revoked).toBe(false);
			expect(snap.sentPending).toHaveLength(1);
			expect(snap.awaitingEcho.has(batchId as string)).toBe(true);
			expect(h.hasScheduledRetry()).toBe(false); // no 413-storm
			// Surfaced + reported.
			expect(observed).toContain("tooLarge");
			expect(h.saveErrors).toContainEqual({
				operation: "autosave-put",
				failureKind: "too-large",
				detail: "HTTP 413",
				httpStatus: undefined,
			});
		});

		it("[3c] a 413 landing under a deferred reload still runs the reload — frames don't freeze", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			h.enableManualReload();
			applyLocal(h, [{ kind: "setAppName", name: "Big" }]);
			h.reconciler.dispatchHumanBatch();
			// A GAP frame arrives while the PUT is in flight → a reload is armed,
			// deferred behind the in-flight PUT.
			h.reconciler.onFrame(
				autosaveFrame(5, "peer", "u2", [{ kind: "setAppName", name: "Peer" }]),
			);
			expect(h.reconciler.getSnapshot().reloadPending).toBe(true);
			expect(h.pendingReloads()).toBe(0);
			// The PUT resolves 413 — a LIVE (non-frozen) resolution, so the
			// deferred reload MUST run now; stranding it would leave `reloadPending`
			// armed forever and `onFrame` swallowing every subsequent peer frame.
			await h.resolvePut(0, { ok: false, kind: "tooLarge" });
			expect(h.pendingReloads()).toBe(1);
			await h.resolveReload({ blueprint: makeDoc("Fresh"), seq: 5 });
			const snap = h.reconciler.getSnapshot();
			expect(snap.baseSeq).toBe(5);
			// The 413 batch is KEPT (un-acked, not rejected) and re-folded.
			expect(snap.sentPending).toHaveLength(1);
		});

		it("[3d] a dispatch while a 413 batch is stuck mints nothing and re-surfaces `tooLarge`", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Big" }]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "tooLarge" });
			// The user keeps editing behind the stuck batch. Minting more batches
			// would 409-churn (each is diffed against a base the server can't
			// reach), so the delta stays human-uncommitted and the indicator is
			// re-told the terminal state.
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			const signals: SaveSignal[] = [];
			expect(
				h.reconciler.dispatchHumanBatch((s) => signals.push(s)),
			).toBeUndefined();
			expect(h.puts).toHaveLength(1); // nothing new sent
			expect(signals).toEqual([{ kind: "tooLarge" }]);
		});

		// [1](a) — a pending reload is the send pipeline's BARRIER: the retry tick
		// never launches a PUT while a reload is pending or in flight (a PUT
		// mid-reload would race the very reconciliation the reload performs), and
		// the surviving un-acked batch re-sends in order once the reload lands.
		it("[1a] the retry tick holds the send pipeline behind a pending reload, resuming after it", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: base,
				userId: "u1",
			});
			h.enableManualReload();
			// A network-failed batch (stays for re-send).
			applyLocal(h, [{ kind: "setAppName", name: "Edit" }]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network" });
			// A reload whose GET FAILS — re-arms `reloadPending` WITHOUT running (so
			// the retry tick, not the frame path, is what drives it).
			h.reconciler.onReloadEvent();
			expect(h.pendingReloads()).toBe(1);
			await h.failReload();
			expect(h.reconciler.getSnapshot().reloadPending).toBe(true);
			expect(h.pendingReloads()).toBe(0);

			// The retry tick fires: the reload barrier holds the pipeline (no PUT
			// launches) and the stranded reload GET runs with no PUT in the air.
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(1); // no re-send behind the barrier
			expect(h.pendingReloads()).toBe(1); // the reload GET runs first

			// The reload lands → the un-acked batch survived it (re-folded, not
			// dropped) and the pipeline resumes: the batch re-sends promptly.
			await h.resolveReload({ blueprint: makeDoc("Fresh"), seq: 6 });
			expect(h.reconciler.getSnapshot().baseSeq).toBe(6);
			expect(h.puts).toHaveLength(2); // the survivor re-sent post-reload
			await h.resolvePut(1, { ok: true, seq: 7 });
			expect(h.reconciler.getSnapshot().sentPending[0]?.ackedSeq).toBe(7);
		});

		// [1](b) — a false-network re-send of an ALREADY-committed batch (dedup
		// returns the original seq ≤ baseSeq) is DROPPED, not left double-folding.
		it("[1b] a false-network-committed batch (ackedSeq <= baseSeq) is dropped, not double-folded", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 5,
				baseDoc: base,
				userId: "u1",
			});
			// A batch whose PUT actually committed at seq 3 but the client saw a
			// network error (a false failure). It stays for re-send.
			applyLocal(h, [{ kind: "setAppName", name: "Committed" }]);
			const batchId = h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network" });
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(1);

			// The retry re-sends; the idempotent dedup returns the ORIGINAL seq 3,
			// which is ≤ baseSeq (5) — the batch is already in confirmedDoc. It must
			// be DROPPED (its echo, seq 3 ≤ baseSeq, was already dropped by onFrame,
			// so no future echo will drop it → it would double-fold forever).
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(2);
			await h.resolvePut(1, { ok: true, seq: 3 });
			const snap = h.reconciler.getSnapshot();
			expect(snap.sentPending).toHaveLength(0);
			expect(snap.awaitingEcho.has(batchId as string)).toBe(false);
		});

		// [3] — onDataDone does not regress baseSeq past an in-flight reload, and a
		// reload resolving after a higher data-done doesn't reseed backward.
		it("[3] onDataDone↔reload race keeps baseSeq monotonic", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: base,
				userId: "u1",
			});
			h.enableManualReload();
			// A reload GET is in flight (targeting an older M).
			h.reconciler.onReloadEvent();
			expect(h.pendingReloads()).toBe(1);

			// A chat run's data-done lands at seq 8 (higher) WHILE the reload GET is
			// in flight — it reseeds baseSeq forward to 8.
			h.reconciler.onDataDone({
				doc: toPersistableDoc(makeDoc("Final")),
				seq: 8,
			});
			expect(h.reconciler.getSnapshot().baseSeq).toBe(8);
			expect(h.reconciler.getSnapshot().confirmedDoc.appName).toBe("Final");

			// The older reload now resolves at M=4 (< 8) — the monotonic guard must
			// DISCARD it (no regression to 4, no overwrite of the data-done state).
			await h.resolveReload({ blueprint: makeDoc("Stale"), seq: 4 });
			expect(h.reconciler.getSnapshot().baseSeq).toBe(8);
			expect(h.reconciler.getSnapshot().confirmedDoc.appName).toBe("Final");
		});

		// [3] mirror — a stale data-done (seq below baseSeq) is ignored.
		it("[3] a stale data-done (seq below baseSeq) does not regress baseSeq", () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 10,
				baseDoc: base,
				userId: "u1",
			});
			h.reconciler.onDataDone({
				doc: toPersistableDoc(makeDoc("Old")),
				seq: 4,
			});
			// Ignored — baseSeq stays at 10, confirmedDoc unchanged.
			expect(h.reconciler.getSnapshot().baseSeq).toBe(10);
			expect(h.reconciler.getSnapshot().confirmedDoc.appName).toBe("Base");
		});

		// The false-network drop REFOLDS: A's edit false-network-fails, a
		// peer's newer value lands via reload, and the drop must NOT leave A's
		// stale local value in `displayed` (which the next autosave would re-PUT,
		// clobbering the peer + inverting commit order). End: displayed === peer.
		it("a false-network drop refolds so it can't re-PUT a stale value over a peer's edit", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: base,
				userId: "u1",
			});
			// A edits field A's label to "Mine"; the PUT actually committed at seq 2
			// but the client saw a network error.
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("Mine") },
				},
			]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network" });

			// A peer's newer edit to the SAME slot lands via a reload at seq 3 (the
			// server's last-writer). The reloaded confirmedDoc holds "Peer".
			const peerDoc = fold(base, [
				[
					{
						kind: "updateField",
						uuid: F_A,
						targetKind: "text",
						patch: { label: proseText("Peer") },
					},
				],
			]);
			h.reloadQueue.push({ blueprint: peerDoc, seq: 3 });
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();
			// After the reload, confirmedDoc is "Peer" but A's batch is still pending
			// (not acked ≤ 3 — its ackedSeq is undefined). displayed folds it → "Mine".
			// Now the retry re-sends A; the dedup returns the ORIGINAL seq 2 (≤ 3) →
			// false-network drop fires. It MUST refold so displayed becomes "Peer".
			await h.runScheduledRetry();
			const idx = h.puts.length - 1;
			await h.resolvePut(idx, { ok: true, seq: 2 });

			const displayed = h.docStore.getState();
			expect(fieldLabel(displayed.doc, F_A)).toBe("Peer");
			// The batch is gone — nothing left to re-PUT the stale "Mine".
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(0);
		});

		// A 200 with NO parseable seq is treated as transient (retry), never
		// a fabricated mount-time baseSeq (which would trip the false-network drop
		// on a fresh accepted batch). Here the reconciler just keeps the batch.
		it("a seq-less 200 is transient (retry), not a fabricated stale seq", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 5,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Fresh" }]);
			const batchId = h.reconciler.dispatchHumanBatch();
			// The provider maps a seq-less 200 to a transient network failure; here
			// we inject that outcome directly (the provider's job is tested by its
			// own logic — the reconciler must treat it as retryable, keeping the
			// batch, NOT drop it on a fabricated stale seq).
			await h.resolvePut(0, {
				ok: false,
				kind: "network",
				detail: "200 without seq",
			});
			const snap = h.reconciler.getSnapshot();
			// The batch is KEPT for retry (not dropped, not acked at a bogus seq).
			expect(snap.sentPending).toHaveLength(1);
			expect(snap.sentPending[0].ackedSeq).toBeUndefined();
			expect(snap.awaitingEcho.has(batchId as string)).toBe(true);
			expect(h.hasScheduledRetry()).toBe(true);
		});

		// A dormant data-done reconciles WITHOUT throwing the open-bracket
		// assert (`load()` asserts inside an open bracket; `onDataDone` must stay
		// on the bracket-safe suppressed-commitDoc path).
		it("a dormant data-done reconciles bracket-safe without throwing", () => {
			const h = harness({
				appId: undefined,
				baseSeq: 0,
				baseDoc: makeDoc("Empty"),
				userId: "u1",
			});
			expect(h.reconciler.getSnapshot().dormant).toBe(true);
			// Open the agent suppression bracket, as beginRun does during a build —
			// this is the state at data-done that made load() throw.
			h.docStore.getState().beginAgentWrite();
			expect(() => {
				h.reconciler.onDataDone({
					doc: toPersistableDoc(makeDoc("Built")),
					seq: 2,
				});
			}).not.toThrow();
			// The store reconciled to the final snapshot (bracket-safe commitDoc).
			expect(h.docStore.getState().doc.appName).toBe("Built");
		});

		// A 409-rejected batch is never re-sent while its reload is
		// pending (re-sending would just re-409 in a storm), and the reload's
		// barrier holds the whole pipeline until it drops the rejected batch.
		it("a 409 with an active retry loop does not re-send the rejected batch", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 1,
				baseDoc: base,
				userId: "u1",
			});
			h.enableManualReload();
			// Batch A first fails transiently, so its retry sends while the shared
			// recovery loop has already armed the following tick.
			applyLocal(h, [{ kind: "setAppName", name: "A" }]);
			const aId = h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network" });
			expect(h.hasScheduledRetry()).toBe(true);
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(2);
			expect(h.hasScheduledRetry()).toBe(true);

			// The retry 409s → rejectedBatchId = A and the reload starts. Fire the
			// already-armed tick while that GET is pending: it must not re-send A.
			await h.resolvePut(1, {
				ok: false,
				kind: "commitRejected",
				reason: null,
			});
			expect(h.pendingReloads()).toBe(1);
			await h.runScheduledRetry();
			expect(h.puts).toHaveLength(2);

			// A second edit lands while access is paused. It stays in the displayed
			// human delta rather than minting a batch under the source capability.
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			expect(h.reconciler.dispatchHumanBatch()).toBeUndefined();
			expect(h.puts).toHaveLength(2);

			// The reload lands: A (rejected) is dropped, then the authoritative
			// editor snapshot mints the preserved human delta as the next batch.
			const putsBefore = h.puts.length;
			await h.resolveReload({ blueprint: makeDoc("Fresh"), seq: 6 });
			const sentAfter = h.puts.slice(putsBefore);
			expect(sentAfter).toHaveLength(1);
			expect(sentAfter[0].batchId).not.toBe(aId);
			expect(sentAfter[0].mutations).toEqual([
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
		});
	});

	// ── Bootstrap ───────────────────────────────────────────────────────
	describe("new-build bootstrap", () => {
		it("mounts dormant with no appId, disables PUTs, and applies chat batches directly", () => {
			const h = harness({
				appId: undefined,
				baseSeq: 0,
				baseDoc: makeDoc("Empty"),
				userId: "u1",
			});
			expect(h.reconciler.getSnapshot().dormant).toBe(true);
			expect(h.reconciler.canPut()).toBe(false);
			// A human edit while dormant does not PUT.
			applyLocal(h, [{ kind: "setAppName", name: "X" }]);
			expect(h.reconciler.dispatchHumanBatch()).toBeUndefined();
			expect(h.puts).toHaveLength(0);
			// A chat batch registration is a no-op while dormant (applies direct).
			h.reconciler.registerChatBatch({
				batchId: "b",
				runId: "r",
				mutations: admitMutationBatch([{ kind: "setAppName", name: "Y" }]),
				seq: 1,
			});
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(0);
		});

		it("activate seeds appId/baseSeq/baseDoc and un-dormants", () => {
			const h = harness({
				appId: undefined,
				baseSeq: 0,
				baseDoc: makeDoc("Empty"),
				userId: "u1",
			});
			// The store now holds the built doc (the SA streamed into it).
			applyLocal(h, [{ kind: "setAppName", name: "Built" }]);
			h.reconciler.activate({
				appId: "app-1",
				baseSeq: 7,
				baseDoc: h.docStore.getState().doc,
			});
			const snap = h.reconciler.getSnapshot();
			expect(snap.dormant).toBe(false);
			expect(snap.appId).toBe("app-1");
			expect(snap.baseSeq).toBe(7);
			expect(snap.confirmedDoc.appName).toBe("Built");
			expect(h.reconciler.canPut()).toBe(true);
		});
	});

	// ── data-done reseed ────────────────────────────────────────────────
	describe("data-done reseed", () => {
		it("drops batches acked <= carried seq and reseeds confirmed without double-apply", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// A chat batch committed at seq 2.
			h.reconciler.registerChatBatch({
				batchId: "chat-1",
				runId: "run-1",
				mutations: admitMutationBatch([{ kind: "setAppName", name: "Mid" }]),
				seq: 2,
			});
			// The SA's own write, exactly as `streamDispatcher` applies it: the run's
			// agent bracket is open for the whole stream, and each `data-mutations`
			// frame applies inside a REPLAY bracket. The replay bracket is what
			// keeps it off the author's command queue — the chat route persisted it
			// server-side, so queueing it would PUT it straight back.
			h.docStore.getState().beginAgentWrite();
			h.docStore.getState().beginRemoteApply();
			applyLocal(h, [{ kind: "setAppName", name: "Mid" }]);
			h.docStore.getState().endRemoteApply();

			// data-done carries the final doc at seq 2.
			const finalDoc = makeDoc("Final");
			h.reconciler.onDataDone({ doc: toPersistableDoc(finalDoc), seq: 2 });
			const snap = h.reconciler.getSnapshot();
			expect(snap.baseSeq).toBe(2);
			// The committed chat batch (acked 2 <= 2) is dropped.
			expect(snap.sentPending).toHaveLength(0);
			expect(snap.confirmedDoc.appName).toBe("Final");
			expect(h.docStore.getState().doc.appName).toBe("Final");
			// The agent bracket is still open (it closes at stream close) — and
			// nothing of the SA's own is left owing.
			h.docStore.getState().endAgentWrite();
			expect(h.docStore.getState().peekCommandBatches()).toEqual([]);
		});

		// The author can edit the canvas while a run streams — `useAutoSave` lets
		// those edits through deliberately — so the edit has to survive two
		// things: it must reach the command queue while the run's bracket is
		// open, and it must survive the `data-done` reseed that follows.
		it("keeps a human edit made DURING a run, and reseeds with it folded in", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc("Base"),
				userId: "u1",
			});
			h.docStore.getState().startTracking();
			// The run opens its bracket and streams one batch.
			h.docStore.getState().beginAgentWrite();
			h.reconciler.registerChatBatch({
				batchId: "chat-1",
				runId: "run-1",
				mutations: admitMutationBatch([{ kind: "setAppName", name: "Mid" }]),
				seq: 2,
			});
			h.docStore.getState().beginRemoteApply();
			applyLocal(h, [{ kind: "setAppName", name: "Mid" }]);
			h.docStore.getState().endRemoteApply();

			// The author renames the app while that run is still streaming.
			applyLocal(h, [{ kind: "setAppName", name: "Mine" }]);
			expect(h.docStore.getState().peekCommandBatches()).toEqual([
				[{ kind: "setAppName", name: "Mine" }],
			]);

			h.reconciler.onDataDone({
				doc: toPersistableDoc(makeDoc("Final")),
				seq: 2,
			});
			// The reseed folds the author's un-persisted edit over the server's
			// snapshot instead of discarding it...
			expect(h.docStore.getState().doc.appName).toBe("Mine");
			// ...and it is still owed, so the next auto-save sends it.
			expect(h.docStore.getState().peekCommandBatches()).toEqual([
				[{ kind: "setAppName", name: "Mine" }],
			]);
			h.docStore.getState().endAgentWrite();
		});
	});

	// ── Revocation ──────────────────────────────────────────────────────
	describe("revocation", () => {
		it("freezes: ignores frames and cancels a pending retry", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Edit" }]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: false, kind: "network" });
			// Revoke — a retry was scheduled; it must be cancelled.
			h.reconciler.onRevoked();
			expect(h.reconciler.getSnapshot().revoked).toBe(true);
			// A later frame is ignored (frozen).
			h.reconciler.onFrame(
				autosaveFrame(1, "peer", "u2", [{ kind: "setAppName", name: "Late" }]),
			);
			expect(h.reconciler.getSnapshot().baseSeq).toBe(0);
			expect(h.reconciler.canPut()).toBe(false);
		});

		// The session-level mutation gate normally prevents this path. If a stale
		// caller still dispatches after confirmed revocation, surface the access
		// transition without inventing a save failure.
		it("a human edit AFTER a frame-revocation emits `accessChanged`", () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// Revoked via the cadence frame — no PUT happened.
			h.reconciler.onRevoked();
			// The member keeps editing; there IS an unsaved delta.
			applyLocal(h, [{ kind: "setAppName", name: "Edit" }]);
			const signals: SaveSignal[] = [];
			const batchId = h.reconciler.dispatchHumanBatch((s) => signals.push(s));
			// No PUT (frozen), but the observer is told edit access is gone.
			expect(batchId).toBeUndefined();
			expect(h.puts).toHaveLength(0);
			expect(signals).toEqual([{ kind: "accessChanged" }]);
		});

		it("a human edit AFTER a permanent (400) freeze emits `permanent`, never the false `reauth`", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [{ kind: "setAppName", name: "Bad" }]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, CANONICALITY_OUTCOME);
			// The member keeps editing behind the freeze; there IS an unsaved delta.
			applyLocal(h, [
				{ kind: "updateForm", uuid: FORM, patch: { purpose: "Local purpose" } },
			]);
			const signals: SaveSignal[] = [];
			expect(
				h.reconciler.dispatchHumanBatch((s) => signals.push(s)),
			).toBeUndefined();
			// The 400 freeze rides the same no-more-PUTs flag as a revocation, but
			// the terminal signal must stay `permanent` ("reload to continue") — a
			// `reauth` here would send the user chasing phantom permission loss.
			expect(signals).toEqual([
				expect.objectContaining({
					kind: "permanent",
					message: expect.stringContaining("not canonical"),
				}),
			]);
		});

		it("a revoked dispatch with NO unsaved delta stays a clean no-op (no `reauth`)", () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			h.reconciler.onRevoked();
			// No local edit → nothing to save → nothing to warn about.
			const signals: SaveSignal[] = [];
			expect(
				h.reconciler.dispatchHumanBatch((s) => signals.push(s)),
			).toBeUndefined();
			expect(signals).toEqual([]);
		});

		it("a DORMANT dispatch (no appId) never emits `reauth` — it's a legitimate silent no-op", () => {
			const h = harness({
				appId: undefined,
				baseSeq: 0,
				baseDoc: makeDoc("Empty"),
				userId: "u1",
			});
			// A dormant new-build with a pending human edit and no app id.
			applyLocal(h, [{ kind: "setAppName", name: "X" }]);
			const signals: SaveSignal[] = [];
			expect(
				h.reconciler.dispatchHumanBatch((s) => signals.push(s)),
			).toBeUndefined();
			// Dormant is not revoked — a new build applies edits directly, no warning.
			expect(signals).toEqual([]);
		});
	});

	// ── The invariant across orderings ──────────────────────────────────
	describe("invariant", () => {
		/** Assert the reconciler's `localBase() === fold(confirmedDoc, sentPending)`
		 *  (the load-bearing half of the invariant that the reconciler owns; the
		 *  human delta beyond it is the store's live doc). */
		function assertInvariant(h: Harness): void {
			const snap = h.reconciler.getSnapshot();
			const pending = snap.sentPending.map((b) => b.mutations);
			const rebuilt = fold(snap.confirmedDoc, pending);
			// Both sides through `docData`: either can pick up bookkeeping depending
			// on how it was built, and neither is doc data.
			expect(docData(h.reconciler.localBase())).toEqual(docData(rebuilt));
		}

		it("holds across a relay-first ordering (remote before local ack)", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			// Local edit dispatched.
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("LA") },
				},
			]);
			h.reconciler.dispatchHumanBatch();
			assertInvariant(h);
			// A peer frame arrives BEFORE our ack (relay-first).
			h.reconciler.onFrame(
				autosaveFrame(1, "peer", "u2", [
					{
						kind: "updateField",
						uuid: F_B,
						targetKind: "text",
						patch: { label: proseText("PB") },
					},
				]),
			);
			assertInvariant(h);
			// Now our ack lands.
			await h.resolvePut(0, { ok: true, seq: 2 });
			assertInvariant(h);
			// Then our echo.
			const pendingBatchId = h.reconciler.getSnapshot().sentPending[0].batchId;
			h.reconciler.onFrame(
				autosaveFrame(2, pendingBatchId, "u1", [
					{
						kind: "updateField",
						uuid: F_A,
						targetKind: "text",
						patch: { label: proseText("LA") },
					},
				]),
			);
			assertInvariant(h);
			// End state: both edits present, no pending.
			const displayed = h.docStore.getState();
			expect(fieldLabel(displayed.doc, F_A)).toBe("LA");
			expect(fieldLabel(displayed.doc, F_B)).toBe("PB");
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(0);
		});

		it("holds across a local-first ordering (ack + echo before remote)", async () => {
			const base = makeDoc("Base");
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: base,
				userId: "u1",
			});
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("LA") },
				},
			]);
			const batchId = h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: true, seq: 1 });
			// Our echo first.
			h.reconciler.onFrame(
				autosaveFrame(1, batchId as string, "u1", [
					{
						kind: "updateField",
						uuid: F_A,
						targetKind: "text",
						patch: { label: proseText("LA") },
					},
				]),
			);
			assertInvariant(h);
			// Then a peer frame.
			h.reconciler.onFrame(
				autosaveFrame(2, "peer", "u2", [
					{
						kind: "updateField",
						uuid: F_B,
						targetKind: "text",
						patch: { label: proseText("PB") },
					},
				]),
			);
			assertInvariant(h);
			const displayed = h.docStore.getState();
			expect(fieldLabel(displayed.doc, F_A)).toBe("LA");
			expect(fieldLabel(displayed.doc, F_B)).toBe("PB");
		});
	});

	// ── Recorded holds ──────────────────────────────────────────────────
	describe("recorded holds", () => {
		/** Where a publish keeps the conditional close of `makeDoc`'s form
		 *  when it closes its case. */
		const OWN_CLOSE_PLACEMENT = {
			kind: "save-to-case",
			path: ["nova_operations", "nova_condition_close", "nova_close"],
		} as const satisfies CasePlacement;
		const OWN_CLOSE: PlacementHold = {
			target: "own-close",
			formUuid: FORM,
			placement: OWN_CLOSE_PLACEMENT,
		};
		const OPERATION: PlacementHold = {
			target: "case-operation",
			formUuid: FORM,
			operationUuid: testUuid("operation-recorded"),
			placement: { kind: "basic", slot: "own" },
		};
		const QUERY_REPEAT: PlacementHold = {
			target: "query-repeat",
			fieldUuid: F_A,
			placement: "model-iteration",
		};
		function record(...holds: PlacementHold[]): RecordedPlacementHolds {
			return new Map(holds.map((hold) => [placementTargetKey(hold), hold]));
		}

		it("hands the first read's record to the store beside confirmedDoc", () => {
			const recorded = record(OWN_CLOSE, OPERATION);
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: makeDoc(),
				userId: "u1",
				recordedHolds: recorded,
			});
			expect(h.reconciler.getSnapshot().recordedHolds).toBe(recorded);
			expect(h.docStore.getState().recordedHolds).toEqual(recorded);
		});

		/** `makeDoc(appName)` with its form's own close held as `OWN_CLOSE`. */
		function holdingOwnClose(appName: string): BlueprintDoc {
			const doc = makeDoc(appName);
			const form = doc.forms[FORM];
			if (form === undefined) throw new Error("makeDoc holds no form");
			return editDoc(doc, (doc) => {
				doc.forms[FORM] = {
					...form,
					ownClosePlacement: {
						...OWN_CLOSE_PLACEMENT,
						path: [...OWN_CLOSE_PLACEMENT.path],
					},
				};
			});
		}

		it("a reload replaces the record of every target its document holds, keeps the rest, and hands it to the store", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: makeDoc(),
				userId: "u1",
				recordedHolds: record(OWN_CLOSE, OPERATION),
			});
			h.reloadQueue.push({
				blueprint: holdingOwnClose("Reloaded"),
				seq: 5,
				recordedHolds: record(QUERY_REPEAT),
			});
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			expect(h.reconciler.getSnapshot().baseSeq).toBe(5);
			// The own close is held by the reloaded document, and the reload read
			// no recording of it, so the tab may no longer restore it. The
			// operation is held by no document the reload read: a replayed edit
			// that re-creates it restores the hold its recording wrote, as the
			// commit kernel admits.
			const expected = record(OPERATION, QUERY_REPEAT);
			expect(h.reconciler.getSnapshot().recordedHolds).toEqual(expected);
			expect(h.docStore.getState().recordedHolds).toEqual(expected);
		});

		it("a reload that reads no recording of a target its document holds drops that target's record", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: makeDoc(),
				userId: "u1",
				recordedHolds: record(OWN_CLOSE),
			});
			h.reloadQueue.push({ blueprint: holdingOwnClose("App"), seq: 3 });
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			expect(h.reconciler.getSnapshot().baseSeq).toBe(3);
			expect(h.docStore.getState().recordedHolds.size).toBe(0);
		});

		it("a reload that fails keeps the record it had", async () => {
			const recorded = record(OPERATION);
			const h = harness({
				appId: "app-1",
				baseSeq: 2,
				baseDoc: makeDoc(),
				userId: "u1",
				recordedHolds: recorded,
			});
			h.enableManualReload();
			h.reconciler.onReloadEvent();
			await Promise.resolve();
			await h.failReload();
			expect(h.reconciler.getSnapshot().recordedHolds).toBe(recorded);
			expect(h.docStore.getState().recordedHolds).toEqual(recorded);
		});

		/** A publish's recording of `holds`, as the stream delivers it. */
		function publishFrame(
			seq: number,
			actorId: string,
			holds: Mutation & { kind: "holdPlacements" },
		): MutationFrame {
			return {
				seq,
				batchId: `publish-${seq}`,
				actorId,
				kind: "publish-placement",
				mutations: admitMutationBatch([holds]),
			};
		}

		it("folds a publish-placement frame from the tab's own user as remote, re-folding pending work and keeping undo", async () => {
			// The form closes its case, so a publish has its own close to hold.
			const baseDoc = makeDoc("App", false, true);
			assertAdmittedDoc(baseDoc);
			const h = harness({
				appId: "app-1",
				baseSeq: 3,
				baseDoc,
				userId: "u1",
			});
			// One edit sent and awaiting its echo, one still queued.
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_A,
					targetKind: "text",
					patch: { label: proseText("A2") },
				},
			]);
			h.reconciler.dispatchHumanBatch();
			await h.resolvePut(0, { ok: true, seq: 5 });
			applyLocal(h, [
				{
					kind: "updateField",
					uuid: F_B,
					targetKind: "text",
					patch: { label: proseText("B2") },
				},
			]);
			expect(h.docStore.getState().canUndo).toBe(true);

			// The publish ran in this very tab, so the frame carries this user.
			h.reconciler.onFrame(
				publishFrame(4, "u1", { kind: "holdPlacements", holds: [OWN_CLOSE] }),
			);

			const snap = h.reconciler.getSnapshot();
			expect(snap.baseSeq).toBe(4);
			expect(snap.confirmedDoc.forms[FORM]?.ownClosePlacement).toEqual(
				OWN_CLOSE.placement,
			);
			expect(snap.sentPending).toHaveLength(1);
			expect(h.reloadCalls).toBe(0);
			const displayed = h.docStore.getState();
			expect(displayed.doc.forms[FORM]?.ownClosePlacement).toEqual(
				OWN_CLOSE.placement,
			);
			expect(fieldLabel(displayed.doc, F_A)).toBe("A2");
			expect(fieldLabel(displayed.doc, F_B)).toBe("B2");
			expect(displayed.peekCommandBatches()).toHaveLength(1);

			// Both undo steps survive the fold, and undoing leaves the hold.
			expect(displayed.canUndo).toBe(true);
			takeHistoryStep(h.docStore, "undo");
			expect(fieldLabel(h.docStore.getState().doc, F_B)).toBe("B");
			takeHistoryStep(h.docStore, "undo");
			expect(fieldLabel(h.docStore.getState().doc, F_A)).toBe("A");
			expect(h.docStore.getState().doc.forms[FORM]?.ownClosePlacement).toEqual(
				OWN_CLOSE.placement,
			);
		});

		it("a publish-placement frame sets its holds into the recorded holds", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 3,
				baseDoc: makeDoc(),
				userId: "u1",
				recordedHolds: record(OPERATION, QUERY_REPEAT),
			});
			h.reconciler.onFrame(
				publishFrame(4, "u2", {
					kind: "holdPlacements",
					holds: [
						OWN_CLOSE,
						{ target: "query-repeat", fieldUuid: F_A, placement: null },
					],
				}),
			);
			const expected = record(OPERATION, OWN_CLOSE);
			expect(h.reconciler.getSnapshot().recordedHolds).toEqual(expected);
			expect(h.docStore.getState().recordedHolds).toEqual(expected);
		});

		it("the first Undo after bring-in restores the change to its original HQ placement", () => {
			const h = harness({ baseSeq: 0, baseDoc: makeDoc(), userId: "u1" });
			const store = h.docStore;
			const doc = publishedDoc();
			store.getState().beginRemoteApply();
			try {
				store.getState().commitDoc(doc);
			} finally {
				store.getState().endRemoteApply();
			}
			h.reconciler.activate({
				appId: doc.appId,
				baseSeq: 1,
				baseDoc: store.getState().doc,
			});
			const published = ownHold(doc);
			commitWithMoves(store, [setRemark(doc, COMPUTED_REMARK)]);
			expect(ownHold(store.getState().doc)).not.toEqual(published);
			store.getState().takeCommandBatches();
			expect(takeHistoryStep(store, "undo").restoredHold).toBe(true);
			expect(ownHold(store.getState().doc)).toEqual(published);
		});

		it("a replay at a later sequence cannot turn the latest edit into a placement recording", () => {
			const h = harness({ baseSeq: 0, baseDoc: makeDoc(), userId: "u1" });
			const doc = publishedDoc();
			h.reconciler.activate({ appId: doc.appId, baseSeq: 2, baseDoc: doc });
			expect(h.docStore.getState().recordedHolds.size).toBe(0);
		});

		it("a new blank app starts with no record", () => {
			const h = harness({ baseSeq: 0, baseDoc: makeDoc(), userId: "u1" });
			h.reconciler.activate({
				appId: "app-new",
				baseSeq: 1,
				baseDoc: h.docStore.getState().doc,
			});
			expect(h.reconciler.getSnapshot().recordedHolds.size).toBe(0);
			expect(h.docStore.getState().recordedHolds.size).toBe(0);
		});
	});
	describe("unsaved human work", () => {
		it("tracks the original queue and clears on ACK without waiting for an echo", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc(),
				userId: "self",
			});
			expect(h.reconciler.hasUnsavedChanges()).toBe(false);
			// Identical bytes still represent a command that owes persistence.
			applyLocal(h, [{ kind: "setAppName", name: "App" }]);
			expect(h.reconciler.hasUnsavedChanges()).toBe(true);
			h.reconciler.dispatchHumanBatch();
			expect(h.reconciler.hasUnsavedChanges()).toBe(true);
			await h.resolvePut(0, { ok: true, seq: 1 });
			expect(h.reconciler.getSnapshot().sentPending).toHaveLength(1);
			expect(h.reconciler.hasUnsavedChanges()).toBe(false);
			applyLocal(h, [{ kind: "setAppName", name: "Trailing" }]);
			expect(h.reconciler.hasUnsavedChanges()).toBe(true);
		});

		it.each(["network", "tooLarge", "canonicality"] as const)(
			"retains work after %s",
			async (kind) => {
				const h = harness({
					appId: "app-1",
					baseSeq: 0,
					baseDoc: makeDoc(),
					userId: "self",
				});
				applyLocal(h, [{ kind: "setAppName", name: "Unsaved" }]);
				h.reconciler.dispatchHumanBatch();
				await h.resolvePut(
					0,
					kind === "canonicality" ? CANONICALITY_OUTCOME : { ok: false, kind },
				);
				expect(h.reconciler.hasUnsavedChanges()).toBe(true);
			},
		);

		it("accepts an own echo as durability evidence even before the PUT resolves", async () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc(),
				userId: "self",
			});
			const mutations: Mutation[] = [{ kind: "setAppName", name: "Saved" }];
			applyLocal(h, mutations);
			h.reconciler.dispatchHumanBatch();
			h.reconciler.onFrame(
				autosaveFrame(1, h.puts[0].batchId, "self", mutations),
			);
			expect(h.reconciler.hasUnsavedChanges()).toBe(false);
			await h.resolvePut(0, { ok: true, seq: 1 });
		});

		it("does not warn for server-committed chat work waiting for its echo", () => {
			const h = harness({
				appId: "app-1",
				baseSeq: 0,
				baseDoc: makeDoc(),
				userId: "self",
			});
			h.reconciler.registerChatBatch({
				batchId: "chat",
				runId: "run",
				seq: 1,
				mutations: admitMutationBatch([{ kind: "setAppName", name: "Chat" }]),
			});
			expect(h.reconciler.hasUnsavedChanges()).toBe(false);
		});
	});
});
