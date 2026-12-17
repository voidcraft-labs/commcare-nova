/**
 * BlueprintDoc Zustand store factory.
 *
 * Middleware stack (outer → inner):
 *   devtools               Redux-DevTools inspection, named "BlueprintDoc"
 *   subscribeWithSelector  fine-grained subscriptions used by domain hooks
 *
 * The state holds ONE document, `doc`, beside the store's own flags, counters
 * and actions. `doc` is a whole, settled value (`lib/domain/settled.ts`): frozen
 * all the way down from the store's creation on, and replaced whole, only by
 * this file's actions. A write the commit gate checked publishes the gate's
 * candidate itself, so the document the builder reads is the document the gate
 * derived its answers for. A write of flags or counters alone leaves `doc` the
 * same object, so a reader of the document sees no change.
 *
 * Redux DevTools' time travel sets the state it recorded, a JSON copy whose
 * document is neither frozen nor built from null-prototype records. It is no
 * supported way to write the document: use it to inspect, never to replay.
 *
 * Undo is a COMMAND LOG.
 *   Every authored write records `{ forward, inverse }` — the batch applied,
 *   and the batch that takes the document back. Undo publishes the document
 *   the commit gate checked for the inverse through the ordinary write path,
 *   so it queues for persistence like any other edit; redo does the same with
 *   the forward batch.
 *
 *   A command carries its own anchors — "put X after Y" — so a peer's
 *   concurrent insert cannot move where an undo lands, and the history needs no
 *   rebasing when a remote frame arrives.
 *
 *   A step carries held placements like any other content, and every undo
 *   and redo takes it through `historyStepBatch` / `applyHistoryStep`,
 *   which keep only the hold changes the commit kernel's placement rule admits
 *   over `recordedHolds` (the holds the latest recordings wrote) and record the
 *   exact inverse of what was applied.
 *
 * The store is created via a factory function so each builder mount gets
 * its own isolated store instance. `<BlueprintDocProvider>` calls this
 * factory at mount time and exposes the instance via React context.
 *
 * Suppression depth — the store owns undo tracking, not its callers.
 *   The store holds a `suppressionDepth` counter: a write becomes an undo step
 *   only at depth 0. `beginAgentWrite`/`beginRemoteApply` increment it and
 *   `endAgentWrite`/`endRemoteApply` decrement it; the provider decrements once
 *   after `load()` when the live builder wants tracking.
 *
 *   Depths (depth > 0 ⇒ not an undo step):
 *     - factory init → 1 (no meaningful history at birth).
 *     - after `load()`: the provider decrements to 0 for the live builder;
 *       an agent-stream / replay mount stays at 1.
 *     - `beginAgentWrite` / `beginRemoteApply` ++; the paired end -- .
 *     - `load()` resets the depth to 1 and clears the history; a `load()`
 *       inside an open begin/end bracket is illegal (asserts) — the reset
 *       would desync the counter.
 *
 * Two suppression kinds bracket writes that must stay off the undo history:
 *   - `beginAgentWrite`/`endAgentWrite` — an SA run is one undoable step;
 *     opened at `beginRun`, closed at stream-close.
 *   - `beginRemoteApply`/`endRemoteApply` — a single inbound reconciler
 *     frame's write (an echo/remote apply, a reload re-fold, a `data-done`
 *     reseed). `remoteFrameApplyInProgress` flips true for exactly that
 *     synchronous bracket so `useAutoSave`'s leading edge (which fires
 *     synchronously from the store subscriber) skips re-PUTing a
 *     server-originated change.
 *
 * `replayDepth` counts only the REPLAY brackets, and answers the narrower
 * question persistence asks — "did the author just do this". An SA run is one
 * undo step and none of the author's writes; an edit made while it streams is
 * the author's, and its own step.
 */

import { type Draft, freeze } from "immer";
import { create } from "zustand";
import { devtools, subscribeWithSelector } from "zustand/middleware";
import { rememberApplication } from "@/lib/doc/batchReplay";
import { invertCasePropertyRenameMutation } from "@/lib/doc/casePropertyRenames";
import { deepEqual } from "@/lib/doc/deepEqual";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import {
	hydratePersistedBlueprint,
	rebuildFieldParent,
} from "@/lib/doc/fieldParent";
import {
	type AdmittedMutationBatch,
	admitMutationBatch,
} from "@/lib/doc/mutationAdmission";
import { appliedBatch } from "@/lib/doc/mutations";
import { guardOpeningMarkChanges } from "@/lib/doc/openingDayAssignment";
import {
	admittedHoldChanges,
	holdChangeRestores,
	NO_RECORDED_HOLDS,
	type PlacementHold,
	placementHoldChanges,
	placementHoldEntry,
	placementTargetKey,
	type RecordedPlacementHolds,
} from "@/lib/doc/placementHolds";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	Mutation,
	MutationResult,
	PlacementHoldEntry,
} from "@/lib/doc/types";
import { FIELD_PROSE_SLOTS, recordFromEntries, type Uuid } from "@/lib/domain";
import {
	APP_GENESIS_FALLBACK_NAME,
	NEW_APP_SETTINGS,
	type PersistableDoc,
} from "@/lib/domain/blueprint";
import { documentKeys } from "@/lib/domain/documentKeys";
import {
	isDeeplySettled,
	settledCopyOf,
	settledEditOf,
} from "@/lib/domain/settled";

export { rebuildFieldParent };

/**
 * The complete public state surface of the BlueprintDoc store: the document,
 * the store's own flags and counters, and the actions that write them.
 *
 * `doc` is the only place the document is held. Every reader of the document
 * reads `state.doc`, and every reader that asks whether the document changed
 * compares `state.doc`, never the state object, which is new on every
 * publication of a flag too.
 */
export type BlueprintDocState = {
	/** The document: settled all the way down, replaced whole by this store's
	 *  actions alone. */
	doc: BlueprintDoc;
	/**
	 * Apply a batch to the current document and publish the result.
	 *
	 * Applies every mutation in the array to `doc` as one batch
	 * (`mutations/index.ts::appliedBatch`) and publishes the document it
	 * gives in one write, so the whole batch is one
	 * history entry regardless of length: a single user edit and a multi-step
	 * agent write are each one step the author can take back.
	 *
	 * Returns one `undefined` entry per input mutation. The positional array is
	 * retained for batch accounting; reducers expose no side-channel metadata.
	 */
	applyMany: (muts: unknown) => MutationResult[];
	/**
	 * Publish a whole document as one undo entry. The commit gate hands it the
	 * candidate it checked, which is published as it is, so `doc` is that
	 * candidate afterwards. A document that is not settled all the way down
	 * (the reconciler's confirmed document, built by spreads) is published as
	 * its settled copy (`settledCopyOf`).
	 *
	 * Outside a replay bracket `next` is `commands` applied to `doc` (the
	 * gate's candidate of them), and the step it records takes that as given:
	 * its inverse is the delta from `next` back, made with no replay of
	 * `commands` (`diffDocsToMutations.ts::HeldBatchResultProvenance`). Inside
	 * one (`beginRemoteApply`) nothing is recorded, and `commands` is only the
	 * frame that caused the publish.
	 */
	commitDoc: (next: BlueprintDoc, commands?: AdmittedMutationBatch) => void;
	/**
	 * The commands dispatched since the last take, in order, and clear them.
	 *
	 * The builder KNOWS what the author did — every write surface hands the
	 * store the exact `Mutation[]` — so the store keeps it rather than
	 * re-deriving it later by diffing two documents.
	 *
	 * A write enters the queue when it is the AUTHOR's, which is narrower than
	 * "is this an undo step". Recording is gated on the REPLAY bracket
	 * (`beginRemoteApply`) alone: every write the author did not just make — an
	 * inbound remote frame, a reload reseed, an SA stream frame — arrives inside
	 * one, and nothing else does. An edit made while an SA run streams is the
	 * author's and queues normally.
	 *
	 * The reconciler takes the queue when it PUTs: from that moment each
	 * original admitted batch is its business, tracked as its own
	 * `sentPending` segment until the server echoes it. Boundaries are semantic:
	 * a batch-exclusive command must never be flattened together with its
	 * predecessor or successor.
	 */
	takeCommandBatches: () => readonly AdmittedMutationBatch[];
	/** The queue without clearing it — for deciding whether there is anything
	 *  to save. */
	peekCommandBatches: () => readonly AdmittedMutationBatch[];
	/** The queue's mutations in the order they were made, without clearing
	 *  it: what a placement conflict hands back to be offered again, read
	 *  before `discardUncommittedCommandState` drops the queue. */
	queuedCommandMutations: () => readonly Mutation[];
	/**
	 * Drop commands that have not left the store and clear local undo/redo.
	 *
	 * Used only when an authoritative rejection invalidates an explicit
	 * semantic command and every causal successor. The reconciler separately
	 * removes already-sent successor segments during its serialized reload;
	 * this closes the unsent/history half so no stale inverse or successor can
	 * be replayed over the fresh server snapshot.
	 */
	discardUncommittedCommandState: () => void;
	/**
	 * Replace the entire doc from a `PersistableDoc` (the persisted shape that
	 * omits `fieldParent`).
	 *
	 * Accepts the normalized doc shape directly. `fieldParent` is always
	 * rebuilt from `fieldOrder`, so callers never need to supply it.
	 *
	 * Does NOT create an undo entry — a load is session hydration, not a user
	 * edit. Clears the history and the command queue, and re-arms the birth
	 * pause; callers wanting undo live call `startTracking()` afterward.
	 */
	load: (doc: PersistableDoc) => void;
	/**
	 * Open an agent-write suppression bracket before an SA run streams.
	 *
	 * Increments `suppressionDepth`; writes while the depth is > 0 take effect
	 * but record no undo entry. Call `endAgentWrite()` at stream-close, so the
	 * whole run is one step the author can take back.
	 */
	beginAgentWrite: () => void;
	/** Close the agent-write bracket (decrements `suppressionDepth`). */
	endAgentWrite: () => void;
	/**
	 * Release the store's one-time birth pause so undo tracking goes live.
	 *
	 * The store is born paused (depth 1) so the initial hydration / generation
	 * doesn't enter history. `startTracking()` drives the depth to 0 exactly
	 * once, when the builder becomes editable: at provider mount for an existing
	 * app, and — for a fresh build (which mounts paused and generates first) —
	 * when its first run ends. Idempotent (a second call no-ops), and DEFERRED
	 * when a suppression bracket is open at the call (a fresh build's `endRun`
	 * closes the agent bracket, so the release rides that bracket close). This
	 * is what makes undo work after a build without a page reload.
	 */
	startTracking: () => void;
	/**
	 * Open a remote-apply suppression bracket for one already-persisted write
	 * arriving from the server: an echo/remote apply, a reload re-fold, a
	 * `data-done` reseed, or an SA stream's `data-mutations` frame.
	 *
	 * This is the REPLAY bracket, and the one signal that says "the author did
	 * not just do this". It increments `suppressionDepth` (no undo entry),
	 * raises `remoteFrameApplyInProgress` so `useAutoSave`'s synchronous leading
	 * edge skips re-PUTing the server-originated change, and keeps the write out
	 * of the command queue so it is never sent back. The caller pairs it with
	 * `endRemoteApply()` in the same synchronous turn.
	 */
	beginRemoteApply: () => void;
	/** Close the remote-apply bracket (decrements `suppressionDepth` and the
	 *  replay depth, and clears `remoteFrameApplyInProgress`). */
	endRemoteApply: () => void;
	/**
	 * The batch an undo or a redo may apply, or `undefined` when that history
	 * is empty: the recorded batch keeping each `holdPlacements` entry only
	 * where the commit kernel's placement rule admits it under an editor's
	 * kind (`placementHolds.ts::admittedHoldChanges` over `recordedHolds`).
	 * An entry that puts back exactly the hold a recording wrote, or that the
	 * step's content needs because it leaves the current hold unable to
	 * express its target, is kept; every other hold change is dropped and the
	 * content is kept. The caller plans identity moves and runs the commit gate
	 * against the current Project before `applyHistoryStep` applies the result.
	 */
	historyStepBatch: (action: HistoryAction) => HistoryStepBatch | undefined;
	/**
	 * Apply `batch` as the next undo (or redo) step: the batch
	 * `historyStepBatch` returned, with any hold the identity-move planner
	 * appended and any marks the gate settled against the current Project.
	 * The step's entry leaves its side of the history. Where `batch`
	 * is the recorded one, the entry moves to the other side unchanged; where
	 * it differs, the other side records `batch` and the exact inverse of
	 * what it applied, so the next redo or undo replays what happened.
	 * Returns `undefined`, applying nothing, when that history is empty.
	 *
	 * `candidate` is the document the commit gate checked for `batch`, and is
	 * published as it is: the step reduces nothing itself.
	 */
	applyHistoryStep: (
		action: HistoryAction,
		batch: AdmittedMutationBatch,
		candidate: BlueprintDoc,
	) => HistoryStepOutcome | undefined;
	/**
	 * The hold each target's latest recording wrote (a publish, a cutover's
	 * migration, or the fold baseline), keyed by target key. The reconciler
	 * replaces it on every load of the app and as it folds a publish; a
	 * history step reads it to decide which hold changes it may carry.
	 * Bookkeeping, never document data.
	 */
	recordedHolds: RecordedPlacementHolds;
	/** Replace `recordedHolds` whole. */
	setRecordedPlacementHolds: (holds: RecordedPlacementHolds) => void;
	/**
	 * Advance `recordedHolds` by one recording's entries, as a folded
	 * `publish-placement` frame carries them: an entry that holds a
	 * placement becomes its target's recorded hold, and an entry that clears
	 * one leaves its target recorded by nothing. Every other target keeps its
	 * recorded hold.
	 */
	recordPlacementHolds: (holds: readonly PlacementHoldEntry[]) => void;
	/**
	 * Hold `questions` as the questions a publish of this app has sent
	 * (`doc.publishedQuestions`). A record of the deployment kept beside the
	 * blueprint, not an edit: it is no undo step, is not queued, and does not
	 * wake autosave.
	 */
	setPublishedQuestions: (questions: readonly Uuid[]) => void;
	/**
	 * Hold `appId` as the document's app id (`doc.appId`), for a store whose
	 * document arrives later than its app id. Not an edit: no undo step, no
	 * queue, no autosave.
	 */
	setAppId: (appId: string) => void;
	/** Drop both histories — a new baseline (a reload, a `data-done` reseed) has
	 *  nothing the author can take back. */
	clearHistory: () => void;
	/** Whether an undo / a redo has a step to take. Store state rather than
	 *  closure state so the toolbar re-renders when either flips. */
	canUndo: boolean;
	canRedo: boolean;
	/**
	 * Monotonic authored-command watermark. Usually a command also changes a
	 * persisted document reference, but a nonempty app-wide rename can be
	 * Blueprint-byte-identical while still owing saved-row/parked-key work.
	 * Auto-save includes this bookkeeping value in its subscription so that
	 * exact semantic command can never be elided by a document-equality
	 * optimization.
	 */
	commandQueueRevision: number;
	/**
	 * Monotonic, non-persisted watermark for the exact inputs of Preview's
	 * app-wide case-write projection. The store already has the admitted mutation
	 * batch, so it can advance this in O(batch size); runtime consumers must not
	 * rediscover the same fact by scanning every field and form after publication.
	 */
	caseWriteProjectionRevision: number;
	/**
	 * True for exactly the synchronous window a `beginRemoteApply` bracket
	 * is open. Read by `useAutoSave` to gate the re-PUT — a server-applied
	 * frame must not bounce back out as a client save.
	 */
	remoteFrameApplyInProgress: boolean;
};

/** Which way a history step goes. */
export type HistoryAction = "undo" | "redo";

/** What `historyStepBatch` offers a history step to apply. */
export interface HistoryStepBatch {
	/** The recorded batch, keeping only the hold changes the placement rule
	 *  admits. */
	readonly batch: AdmittedMutationBatch;
	/** Whether a hold change of the recorded batch was left out. */
	readonly droppedHoldChange: boolean;
}

/** What `applyHistoryStep` did to held placements. */
export interface HistoryStepOutcome {
	/** A target's hold went back to exactly the hold its latest recording
	 *  wrote. */
	readonly restoredHold: boolean;
	/** A hold change the recorded step carried was not applied. */
	readonly droppedHoldChange: boolean;
}

/**
 * Initial empty document state.
 *
 * Used as the starting value for freshly created stores and as a reset
 * target. All entity maps and order arrays start empty; `connectRoles`
 * starts empty and `caseTypes` as `null` to match the blueprint schema
 * (surveys and empty apps may omit the catalog entirely).
 *
 * Identity-keyed records start with null prototypes, matching the post-hydrate
 * and post-mutation invariant before the first write has happened. Frozen all
 * the way down, so the document of a store no write has reached is settled.
 */
const EMPTY_DOC: BlueprintDoc = settledCopyOf(
	freeze<BlueprintDocShape>(
		{
			appId: "",
			appName: APP_GENESIS_FALLBACK_NAME,
			connectRoles: [],
			caseTypes: null,
			appSettings: { ...NEW_APP_SETTINGS },
			modules: recordFromEntries([]),
			forms: recordFromEntries([]),
			fields: recordFromEntries([]),
			moduleOrder: [],
			formOrder: recordFromEntries([]),
			fieldOrder: recordFromEntries([]),
			fieldParent: recordFromEntries([]),
		},
		true,
	),
);
const EMPTY_ADMITTED_MUTATIONS = admitMutationBatch([]);

/** `doc` itself where it is settled all the way down, so the gate's candidate
 *  is published as the very object the gate checked; otherwise its settled
 *  copy, made once. */
function settledDocument(doc: BlueprintDoc): BlueprintDoc {
	return isDeeplySettled(doc) ? doc : settledCopyOf(doc);
}

/** How many steps back the author can reach. Bounds a long session's memory;
 *  an entry is two mutation batches, so the whole history is small. */
const HISTORY_LIMIT = 100;

/** Whether one admitted command can change the document surface consumed by
 * `materializableCaseTypes` or by Preview's case-write inventory. Every known
 * no-op family is explicit so a new mutation discriminator fails compilation
 * here instead of silently under-invalidating the runtime projection. */
function affectsCaseWriteProjection(
	current: Pick<BlueprintDoc, "fields">,
	mutation: Mutation,
): boolean {
	switch (mutation.kind) {
		case "declareCaseType":
		case "retireCaseType":
		case "addCaseProperty":
		case "moveCaseProperty":
		case "removeCaseProperty":
		case "setCaseProperty":
		case "setCaseTypeMeta":
		case "renameCaseProperties":
		case "addField":
		case "removeField":
		case "moveField":
		case "convertField":
		case "addForm":
		case "removeForm":
		case "moveForm":
		case "removeModule":
		case "addUserProperty":
		case "updateUserProperty":
		case "removeUserProperty":
			return true;
		/* A Hidden Value's value types what an operation that reads it saves
		 * (`expression/inference.ts`). Which operations read it is the
		 * reference index's answer, not this scan's, so any value edit of a
		 * Hidden Value that still exists counts. */
		case "updateField":
			return (
				mutation.targetKind === "hidden" &&
				current.fields[mutation.uuid] !== undefined &&
				(Object.hasOwn(mutation.patch, "calculate") ||
					Object.hasOwn(mutation.patch, "default_value"))
			);
		case "updateForm":
			return (
				Object.hasOwn(mutation.patch, "type") ||
				Object.hasOwn(mutation.patch, "openCondition") ||
				Object.hasOwn(mutation.patch, "closeCondition") ||
				mutation.entryChange !== undefined ||
				mutation.caseOperationChange !== undefined ||
				mutation.caseOperationPatch !== undefined
			);
		case "updateModule":
			return Object.hasOwn(mutation.patch, "caseType");
		case "setAppLogo":
		case "setAppSettings":
		case "setAppName":
		case "setConnectRoles":
		case "addModule":
		case "moveModule":
		case "renameModule":
		case "setModuleMedia":
		case "setCaseListMenuItem":
		case "renameForm":
		case "setFormMedia":
		case "addEntryPoint":
		case "updateEntryPoint":
		case "removeEntryPoint":
		case "addFormLink":
		case "updateFormLink":
		case "removeFormLink":
		case "moveFormLink":
		case "setFormOtherwise":
		case "setFieldMedia":
		case "addOption":
		case "updateOption":
		case "removeOption":
		case "moveOption":
		case "setCaseListMeta":
		case "addCalculatedSort":
		case "updateCalculatedSort":
		case "removeCalculatedSort":
		case "addColumn":
		case "updateColumn":
		case "removeColumn":
		case "moveColumn":
		case "addSearchInput":
		case "updateSearchInput":
		case "removeSearchInput":
		case "moveSearchInput":
		case "addLanguage":
		case "removeLanguage":
		case "rebindLanguageCodes":
		case "rebaseSourceLanguage":
		case "setProjectLanguageDirection":
		case "moveLanguage":
		case "setDefaultLanguage":
		case "setTranslation":
		case "reviewTranslation":
		case "relabelSourceLanguage":
		case "addUserType":
		case "updateUserType":
		case "removeUserType":
		case "addPersona":
		case "updatePersona":
		case "removePersona":
		case "addLocationProperty":
		case "updateLocationProperty":
		case "removeLocationProperty":
		case "addOrganizationLevel":
		case "updateOrganizationLevel":
		case "removeOrganizationLevel":
		case "addAutomation":
		case "updateAutomation":
		case "removeAutomation":
		case "moveAutomation":
		case "setAutomationSchedule":
		case "updateAutomationSchedule":
		case "editAutomationItem":
		// Where HQ keeps a change is wire placement; what the form writes is
		// the same wherever it is kept.
		case "holdPlacements":
			return false;
		default: {
			const _exhaustive: never = mutation;
			void _exhaustive;
			return true;
		}
	}
}

function batchAffectsCaseWriteProjection(
	current: Pick<BlueprintDoc, "fields">,
	mutations: AdmittedMutationBatch,
): boolean {
	return mutations.some((mutation) =>
		affectsCaseWriteProjection(current, mutation),
	);
}

/**
 * Create a fresh BlueprintDoc store.
 *
 * Each builder mount gets its own store instance — this is NOT a
 * module-level singleton. History tracking is paused immediately after
 * creation; call `startTracking()` once the builder UI is ready to record
 * user edits.
 */
export function createBlueprintDocStore() {
	// Tracking is live only at depth 0. `openBrackets` is the separate count of
	// currently-open `begin*/end*` pairs — `load()` resets the depth, which is
	// only coherent when no bracket is mid-flight, so it asserts on that.
	//
	// Born at 1: a fresh store has no meaningful history, so it starts paused.
	// `startTracking()` releases that birth pause (depth 1 → 0) exactly once when
	// the builder goes live — for an existing app at provider mount, for a fresh
	// build when its first run ends. `birthPauseReleased` makes it idempotent;
	// `pendingStartTracking` defers the release when a bracket is open at the call
	// (a fresh build's `endRun` closes the agent bracket, so the release rides the
	// bracket close), so undo works after a build without a page reload.
	let suppressionDepth = 1;
	let openBrackets = 0;
	/**
	 * How many replay brackets are open — writes that arrived already persisted
	 * from the server (`beginRemoteApply`).
	 *
	 * Separate from `suppressionDepth` because "is history being recorded" and "did
	 * the author just do this" are different questions. Agent brackets suppress
	 * history, but the author keeps editing the canvas while a run streams,
	 * and those edits are theirs to save.
	 */
	let replayDepth = 0;
	/**
	 * The commands the author has dispatched but not yet persisted.
	 *
	 * Session-scoped closure state rather than a doc field: it is not part of
	 * the blueprint and must not serialize. `load` clears it — a hydration
	 * replaces the document these commands describe.
	 */
	let pendingCommandBatches: AdmittedMutationBatch[] = [];
	let birthPauseReleased = false;
	let pendingStartTracking = false;
	/**
	 * One authored write, and the write that takes it back.
	 *
	 * `inverse` is derived at dispatch, while both documents are in hand.
	 * Deriving it at undo time instead would need the pre-edit document kept
	 * alongside every entry, which is the whole cost of a snapshot stack.
	 */
	interface HistoryEntry {
		readonly forward: AdmittedMutationBatch;
		readonly inverse: AdmittedMutationBatch;
	}
	let undoStack: HistoryEntry[] = [];
	let redoStack: HistoryEntry[] = [];
	/** True while `applyHistoryStep` is publishing, so the write it performs
	 *  persists like any other edit without becoming a new history entry. */
	let applyingHistory = false;

	// `store` is declared here so the depth helpers and the action closures
	// (`load`, `beginAgentWrite`, `beginRemoteApply`, …) can reference
	// `store.setState` after the store has been fully constructed. JavaScript's
	// closure semantics allow the variable to be captured before its value is
	// assigned — these closures are only *called* at runtime, by which point
	// `store` is fully initialized.

	/** Publish whether either history has anything in it, so the toolbar's
	 *  controls re-render when that flips. */
	function syncHistoryFlags(): void {
		const canUndo = undoStack.length > 0;
		const canRedo = redoStack.length > 0;
		const current = store.getState();
		if (current.canUndo !== canUndo || current.canRedo !== canRedo) {
			store.setState({ canUndo, canRedo });
		}
	}

	function clearHistory(): void {
		undoStack = [];
		redoStack = [];
		syncHistoryFlags();
	}

	/** Release the one-time birth pause (depth 1 → 0) if it hasn't been released
	 *  and no bracket is open. Returns whether it fired. `startTracking()` and
	 *  `closeBracket()` both drive it so the release can ride a bracket close. */
	function maybeReleaseBirthPause(): boolean {
		if (birthPauseReleased || openBrackets > 0 || suppressionDepth !== 1) {
			return false;
		}
		birthPauseReleased = true;
		suppressionDepth = 0;
		return true;
	}

	/** Open a suppression bracket. `remote` also raises
	 *  `remoteFrameApplyInProgress` for the synchronous window. */
	function openBracket(remote: boolean): void {
		suppressionDepth += 1;
		openBrackets += 1;
		if (remote) {
			replayDepth += 1;
			store.setState({ remoteFrameApplyInProgress: true });
		}
	}

	/** Close a suppression bracket opened by `openBracket`. */
	function closeBracket(remote: boolean): void {
		suppressionDepth = Math.max(0, suppressionDepth - 1);
		openBrackets = Math.max(0, openBrackets - 1);
		if (remote) {
			replayDepth = Math.max(0, replayDepth - 1);
			store.setState({ remoteFrameApplyInProgress: replayDepth > 0 });
		}
		// A `startTracking()` that arrived while a bracket was open (a fresh build's
		// first `endRun` closes the agent bracket) releases the birth pause now that
		// no bracket remains — so undo works after a build with no page reload.
		if (pendingStartTracking && openBrackets === 0) {
			pendingStartTracking = false;
			maybeReleaseBirthPause();
		}
	}

	/**
	 * Queue an authored write for persistence.
	 *
	 * Asks "did the author just do this": every write they did not make arrives
	 * inside a REPLAY bracket, and nothing else does — so an edit made while an
	 * SA run streams queues normally.
	 *
	 * MUST run before the write publishes. Publishing notifies
	 * subscribers synchronously and `useAutoSave` is one of them, reading the
	 * queue the instant the document changes; a queue filled afterwards leaves
	 * every save one edit behind, and a lone edit unsaved entirely.
	 */
	function queueForPersistence(mutations: AdmittedMutationBatch): boolean {
		if (replayDepth > 0 || mutations.length === 0) return false;
		pendingCommandBatches.push(mutations);
		return true;
	}

	/** A single birth leaves the order of the surviving siblings alone. Its
	 * removal is the entire delta back only when it really added the entity
	 * and the batch closed without changing dependent state (for example a
	 * held case group anchor, a write mark or a translation). */
	function additionInverse(
		before: BlueprintDoc,
		after: BlueprintDoc,
		forward: AdmittedMutationBatch,
	): AdmittedMutationBatch | undefined {
		if (forward.length !== 1) return undefined;
		const mutation = forward[0];
		if (mutation?.kind === "addField") {
			const { uuid } = mutation.field;
			if (before.fields[uuid] || !after.fields[uuid]) return undefined;
			// addField writes only the new field, its order and the parent
			// index. An empty container goes away with its order slot.
			if (
				documentKeys.some(
					(key) =>
						key !== "fields" &&
						key !== "fieldOrder" &&
						key !== "fieldParent" &&
						before[key] !== after[key],
				)
			)
				return undefined;
			return admitMutationBatch([{ kind: "removeField", uuid }]);
		}
		if (mutation?.kind !== "addFormLink") return undefined;
		const {
			formUuid,
			link: { uuid },
		} = mutation;
		const prior = before.forms[formUuid];
		const current = after.forms[formUuid];
		if (
			!prior ||
			!current ||
			prior.formLinks?.some((link) => link.uuid === uuid) ||
			!current.formLinks?.some((link) => link.uuid === uuid) ||
			documentKeys.some(
				(key) => key !== "forms" && before[key] !== after[key],
			) ||
			Object.keys(before.forms).some(
				(key) => key !== formUuid && before.forms[key] !== after.forms[key],
			) ||
			!deepEqual({ ...prior, formLinks: current.formLinks }, current)
		)
			return undefined;
		return admitMutationBatch([{ kind: "removeFormLink", formUuid, uuid }]);
	}

	/** Exact inverse for a direct field patch with no dependent-state deletion.
	 *
	 * Most inspector edits update a known set of slots on one field. Their
	 * complete inverse is the prior value of those same slots, so deriving it
	 * does not require an O(app) document diff. Patches that can delete dependent
	 * translation entries deliberately fall back. */
	function directFieldPatchInverse(
		before: BlueprintDoc,
		after: BlueprintDoc,
		forward: AdmittedMutationBatch,
	): AdmittedMutationBatch | undefined {
		if (forward.length !== 1) return undefined;
		const mutation = forward[0];
		if (mutation?.kind !== "updateField") return undefined;
		/* A field patch writes no form, so a form it changed was settled by the
		 * batch (a case write's mark the new answer no longer needs, dropped by
		 * `mutations/index.ts::caseWriteMarkClosing`): only the complete
		 * diff puts that back. */
		if (after.forms !== before.forms) return undefined;
		const patchKeys = Object.keys(mutation.patch);
		if (patchKeys.length === 0 || patchKeys.includes("optionsSource")) {
			return undefined;
		}
		const field = before.fields[mutation.uuid];
		if (field === undefined || field.kind !== mutation.targetKind) {
			return undefined;
		}
		const patch = mutation.patch as Record<string, unknown>;
		/* Clearing one of these removes its translation unit and may prune an
		 * authored target entry. A slot-only inverse could not reconstruct that
		 * dependent entry, so keep the complete diff for this uncommon case. */
		for (const key of FIELD_PROSE_SLOTS) {
			if (patch[key] === null) return undefined;
		}
		/* A repeat's mode decides which of its slots exist: the forward write
		 * drops the old mode's slot without naming it, and the patch schema of
		 * the old mode refuses the new mode's slot. Keep the complete diff. */
		if (Object.hasOwn(patch, "repeat_mode")) return undefined;

		const previous = field as unknown as Record<string, unknown>;
		const inversePatch = Object.fromEntries(
			patchKeys.map((key) => [
				key,
				Object.hasOwn(previous, key) ? previous[key] : null,
			]),
		);
		return admitMutationBatch([
			{
				kind: "updateField",
				uuid: mutation.uuid,
				targetKind: mutation.targetKind,
				patch: inversePatch,
			} as Mutation,
		]);
	}

	/**
	 * Record an applied write as a step the author can take back.
	 *
	 * Asks the different question "is this a step to take back": a whole SA run
	 * is one step and hydration is none at all, which is what `suppressionDepth`
	 * counts. Runs AFTER the write, because the inverse is the delta from the
	 * document that now exists back to `before`.
	 */
	function recordHistoryStep(
		before: BlueprintDoc,
		forward: AdmittedMutationBatch,
	): void {
		if (forward.length === 0 || suppressionDepth > 0 || applyingHistory) return;
		const rename =
			forward.length === 1 && forward[0]?.kind === "renameCaseProperties"
				? forward[0]
				: undefined;
		const after = store.getState().doc;
		const inverse =
			rename === undefined
				? (directFieldPatchInverse(before, after, forward) ??
					additionInverse(before, after, forward) ??
					deltaBetween(after, before, forward))
				: admitMutationBatch([
						invertCasePropertyRenameMutation(rename, before, after),
					]);
		undoStack.push({ forward, inverse });
		// Bounded so a long session cannot grow the history without limit. The
		// oldest step drops rather than the newest: an author reaches for the edit
		// they just made, never the two-hundredth one back.
		if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
		// A fresh edit forks the timeline: whatever was redoable no longer is.
		redoStack = [];
		syncHistoryFlags();
	}

	/**
	 * The exact inverse of a history step that applied `applied` to `before`,
	 * leaving `after`. A step whose batch carries a case-property rename
	 * inverts the rename as recording does, and puts back each hold the step
	 * changed; every other step is the delta back.
	 */
	function inverseOfApplied(
		before: BlueprintDoc,
		after: BlueprintDoc,
		applied: AdmittedMutationBatch,
	): AdmittedMutationBatch {
		const rename = applied.find(
			(mutation) => mutation.kind === "renameCaseProperties",
		);
		if (rename === undefined) return deltaBetween(after, before, applied);
		const holds = placementHoldChanges(after, before).map((change) =>
			placementHoldEntry(change.target, change.to),
		);
		return admitMutationBatch([
			invertCasePropertyRenameMutation(rename, before, after),
			...(holds.length > 0
				? [{ kind: "holdPlacements", holds } satisfies Mutation]
				: []),
		]);
	}

	/** The hold entries `batch` carries, keyed by target key. */
	function holdEntriesOf(batch: readonly Mutation[]) {
		return batch.flatMap((mutation) =>
			mutation.kind === "holdPlacements" ? mutation.holds : [],
		);
	}

	/** Whether `applied` leaves out a hold entry `recorded` carries. */
	function dropsHoldChange(
		recorded: readonly Mutation[],
		applied: readonly Mutation[],
	): boolean {
		const appliedHolds = new Map(
			holdEntriesOf(applied).map((entry) => [placementTargetKey(entry), entry]),
		);
		return holdEntriesOf(recorded).some(
			(entry) => !deepEqual(appliedHolds.get(placementTargetKey(entry)), entry),
		);
	}

	/** The document-to-document delta, which is what an inverse is. */
	function deltaBetween(
		from: BlueprintDoc,
		to: BlueprintDoc,
		nonRenameBatchThatMadeFrom: AdmittedMutationBatch,
	): AdmittedMutationBatch {
		return admitMutationBatch(
			guardOpeningMarkChanges(
				to,
				diffDocsToMutations(from, to, {
					nonRenameBatchThatMadePrev: nonRenameBatchThatMadeFrom,
				}),
			),
		);
	}

	/**
	 * Publish `doc` as the document, advancing the persistence watermark when
	 * the write queued and the case-write watermark when it reached what
	 * Preview's case-write projection reads. Publishes nothing when neither the
	 * document nor a counter moved, so a subscriber sees a write only where
	 * there is one.
	 */
	function publishDocument(
		doc: BlueprintDoc,
		queued: boolean,
		caseWriteProjectionChanged: boolean,
	): void {
		const state = store.getState();
		const patch: Partial<BlueprintDocState> = {};
		if (doc !== state.doc) patch.doc = doc;
		if (queued) patch.commandQueueRevision = state.commandQueueRevision + 1;
		if (caseWriteProjectionChanged) {
			patch.caseWriteProjectionRevision = state.caseWriteProjectionRevision + 1;
		}
		if (Object.keys(patch).length > 0) store.setState(patch);
	}

	/** Publish the document `recipe` writes over the current one: a record
	 *  kept beside the blueprint (the app id, the questions a publish sent),
	 *  which is no edit, so no history, no queue and no counter moves. */
	function publishBesideBlueprint(
		recipe: (draft: Draft<BlueprintDocShape>) => void,
	) {
		publishDocument(settledEditOf(store.getState().doc, recipe), false, false);
	}

	const store = create<BlueprintDocState>()(
		devtools(
			subscribeWithSelector(
				(): BlueprintDocState => ({
					// ── Initial state ──────────────────────────────────────────
					doc: EMPTY_DOC,
					/* Off unless a `beginRemoteApply` bracket is currently open —
					 * an inbound reconciler frame's synchronous write window. */
					remoteFrameApplyInProgress: false,
					canUndo: false,
					canRedo: false,
					commandQueueRevision: 0,
					caseWriteProjectionRevision: 0,

					// ── Mutation actions ───────────────────────────────────────

					/**
					 * Apply a batch to the current document (`appliedBatch`, which
					 * gives a settled document) and publish the result: one write,
					 * so the batch is one history entry whatever its length.
					 *
					 * Returns one `undefined` entry per input in the same order.
					 */
					applyMany: (muts: unknown): MutationResult[] => {
						const admitted = admitMutationBatch(muts);
						const before = store.getState().doc;
						const queued = queueForPersistence(admitted);
						const caseWriteProjectionChanged = batchAffectsCaseWriteProjection(
							before,
							admitted,
						);
						const { doc: after, results } = appliedBatch(before, admitted);
						rememberApplication(before, admitted, after);
						publishDocument(after, queued, caseWriteProjectionChanged);
						recordHistoryStep(before, admitted);
						return results;
					},

					/**
					 * Publish a whole document: the gated-dispatch twin of
					 * `applyMany`.
					 *
					 * The commit gate reduces the batch once to build its candidate
					 * and derives its answers for that candidate; publishing the
					 * candidate itself (instead of reducing again) keeps every
					 * Builder dispatch one reducer run and makes `doc` EXACTLY the
					 * document the gate checked, answers included. A document that
					 * is not settled all the way down is published as its settled
					 * copy, which holds the document's keys and nothing else.
					 */
					commitDoc: (
						next: BlueprintDoc,
						commands = EMPTY_ADMITTED_MUTATIONS,
					): void => {
						const before = store.getState().doc;
						const queued = queueForPersistence(commands);
						const caseWriteProjectionChanged =
							commands.length === 0 ||
							batchAffectsCaseWriteProjection(before, commands);
						const after = settledDocument(next);
						if (queued) rememberApplication(before, commands, after);
						publishDocument(after, queued, caseWriteProjectionChanged);
						recordHistoryStep(before, commands);
					},

					historyStepBatch: (
						action: HistoryAction,
					): HistoryStepBatch | undefined => {
						const recorded =
							action === "undo"
								? undoStack.at(-1)?.inverse
								: redoStack.at(-1)?.forward;
						if (recorded === undefined) return undefined;
						const state = store.getState();
						const batch = admittedHoldChanges(
							state.doc,
							recorded,
							state.recordedHolds,
						);
						return {
							batch,
							droppedHoldChange:
								batch !== recorded && dropsHoldChange(recorded, batch),
						};
					},

					applyHistoryStep: (
						action: HistoryAction,
						batch: AdmittedMutationBatch,
						candidate: BlueprintDoc,
					): HistoryStepOutcome | undefined => {
						const from = action === "undo" ? undoStack : redoStack;
						const entry = from.pop();
						if (entry === undefined) return undefined;
						const recorded = action === "undo" ? entry.inverse : entry.forward;
						const state = store.getState();
						const before = state.doc;
						const recordedHolds = state.recordedHolds;
						applyingHistory = true;
						try {
							state.commitDoc(candidate, batch);
						} finally {
							applyingHistory = false;
						}
						const after = store.getState().doc;
						const sameAsRecorded = deepEqual(batch, recorded);
						// The other side replays exactly what this step applied.
						const moved: HistoryEntry = sameAsRecorded
							? entry
							: action === "undo"
								? {
										forward: inverseOfApplied(before, after, batch),
										inverse: batch,
									}
								: {
										forward: batch,
										inverse: inverseOfApplied(before, after, batch),
									};
						(action === "undo" ? redoStack : undoStack).push(moved);
						syncHistoryFlags();
						return {
							restoredHold: placementHoldChanges(before, after).some((change) =>
								holdChangeRestores(change, recordedHolds),
							),
							droppedHoldChange:
								!sameAsRecorded && dropsHoldChange(recorded, batch),
						};
					},

					recordedHolds: NO_RECORDED_HOLDS,

					setPublishedQuestions: (questions: readonly Uuid[]): void => {
						const held = store.getState().doc.publishedQuestions;
						if (
							held !== undefined &&
							held.length === questions.length &&
							held.every((uuid, index) => uuid === questions[index])
						) {
							return;
						}
						publishBesideBlueprint((draft) => {
							draft.publishedQuestions = [...questions];
						});
					},

					setAppId: (appId: string): void => {
						publishBesideBlueprint((draft) => {
							draft.appId = appId;
						});
					},

					setRecordedPlacementHolds: (holds: RecordedPlacementHolds): void => {
						store.setState({ recordedHolds: new Map(holds) });
					},

					recordPlacementHolds: (
						holds: readonly PlacementHoldEntry[],
					): void => {
						if (holds.length === 0) return;
						const next = new Map(store.getState().recordedHolds);
						for (const hold of holds) {
							const key = placementTargetKey(hold);
							if (hold.placement === null) next.delete(key);
							else next.set(key, hold as PlacementHold);
						}
						store.setState({ recordedHolds: next });
					},

					clearHistory,

					takeCommandBatches: (): readonly AdmittedMutationBatch[] => {
						const taken = Object.freeze([...pendingCommandBatches]);
						pendingCommandBatches = [];
						return taken;
					},

					peekCommandBatches: (): readonly AdmittedMutationBatch[] =>
						Object.freeze([...pendingCommandBatches]),

					queuedCommandMutations: (): readonly Mutation[] =>
						Object.freeze(pendingCommandBatches.flat()),

					discardUncommittedCommandState: (): void => {
						pendingCommandBatches = [];
						clearHistory();
					},

					/**
					 * Hydrate the store from a normalized `BlueprintDoc`.
					 *
					 * Accepts the normalized persisted doc shape directly. The
					 * incoming doc may omit `fieldParent` (it is never persisted);
					 * this method always rebuilds it from `fieldOrder`
					 * so every downstream consumer can rely on it being present.
					 *
					 * Writes every field atomically, then clears the history and
					 * re-arms the birth pause so the hydration never becomes a step
					 * the author can take back. Callers that want undo live call
					 * `startTracking()` afterward.
					 */
					load: (doc: PersistableDoc) => {
						// A `load()` inside an open `begin*/end*` bracket would reset
						// the depth counter out from under the bracket, desyncing it —
						// the reconciler's `data-done` reseed path reseeds through a
						// suppressed `commitDoc` for exactly this reason (the agent
						// bracket is still open at `data-done`). Assert rather than
						// silently corrupt the counter.
						if (openBrackets > 0) {
							throw new Error(
								"BlueprintDoc.load() called inside an open suppression bracket. Reseed via commitDoc instead so the depth counter stays coherent.",
							);
						}
						// A load replaces the document, so any command still waiting to
						// persist describes an edit to a document that no longer exists.
						pendingCommandBatches = [];
						// The single hydration chokepoint: clone, normalize safe record
						// prototypes, and rebuild the nonpersisted `fieldParent` index.
						// Persisted identities and membership arrays are already final;
						// load never mints, repairs, or reorders authorable state.
						// The hydrated document replaces the old one whole, so a slot
						// the incoming document lacks (a prior load's `logo`) is gone.
						publishDocument(
							settledDocument(hydratePersistedBlueprint(doc)),
							false,
							true,
						);
						// A load is a fresh baseline: nothing before it is a step the
						// author can take back, and the depth returns to its paused base
						// so the provider's `startTracking()` can release it again.
						clearHistory();
						suppressionDepth = 1;
						openBrackets = 0;
						birthPauseReleased = false;
						pendingStartTracking = false;
					},

					/**
					 * Open the agent-write suppression bracket (see the
					 * suppression-depth note at the top of the file). Writes while
					 * the depth is > 0 modify state normally but record no history
					 * entry, so the whole agent output is one step.
					 */
					beginAgentWrite: () => {
						openBracket(false);
					},

					/** Close the agent-write bracket. */
					endAgentWrite: () => {
						closeBracket(false);
					},

					/** Release the one-time birth pause so undo tracking goes live
					 *  (see the type doc). Idempotent; deferred to the next bracket
					 *  close when a bracket is open at the call. */
					startTracking: () => {
						if (openBrackets > 0) {
							// A bracket is open (a fresh build mid-run): defer the
							// release to the bracket close so we don't unbalance the
							// depth counter.
							pendingStartTracking = true;
							return;
						}
						maybeReleaseBirthPause();
					},

					/**
					 * Open the remote-apply suppression bracket for one inbound
					 * reconciler frame's write. Raises `remoteFrameApplyInProgress`
					 * so `useAutoSave`'s synchronous leading edge skips re-PUTing
					 * the server-originated change; pairs with `endRemoteApply()`.
					 */
					beginRemoteApply: () => {
						openBracket(true);
					},

					/** Close the remote-apply bracket (decrements the depth and
					 *  clears `remoteFrameApplyInProgress`). */
					endRemoteApply: () => {
						closeBracket(true);
					},
				}),
			),
			{ name: "BlueprintDoc", enabled: process.env.NODE_ENV === "development" },
		),
	);

	return store;
}

/** The Zustand store API type — used for context and hook typing. */
export type BlueprintDocStoreApi = ReturnType<typeof createBlueprintDocStore>;
