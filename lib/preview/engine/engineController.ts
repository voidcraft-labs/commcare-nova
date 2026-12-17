import type { DeviceLocation } from "@/lib/domain/locationCapture";
import { requiresLookupProjection } from "@/lib/lookup/source";

/**
 * EngineController — per-field reactive coordination layer.
 *
 * A plain TypeScript class (not a React hook) that mediates between the
 * blueprint store and the engine's Zustand runtime store. Lives on
 * BuilderEngine with the same lifecycle.
 *
 * ## Architecture
 *
 * Two Zustand stores with a unidirectional flow: blueprint → runtime.
 *
 * - **Blueprint store** (existing): normalized entities, Immer structural
 *   sharing, undo history. Source of truth for form structure.
 * - **Runtime store** (owned by this controller): UUID-keyed per-field
 *   computed state (visibility, required, validation, resolved labels).
 *   Ephemeral — never persisted, never in undo history.
 *
 * ## Per-field subscriptions
 *
 * One Zustand subscription per field on the blueprint store. Immer
 * structural sharing means `s.fields[uuid]` only gets a new reference
 * when THAT specific field was mutated.
 *
 * When a subscription fires, the controller classifies what changed:
 * - **Label/hint without refs, options, kind** → do nothing
 * - **Field kind change (retype)** → drop the stale value, re-init the field
 * - **Expression field** → rebuild DAG, re-evaluate that field + cascade
 * - **Label/hint with references** → re-evaluate resolved labels only
 * - **Field ID rename** → already handled by the preceding batch-topology pass
 * - **Default value** → re-evaluate default + cascade
 *
 * ## Incremental, with one atomic topology boundary
 *
 * Ordinary field edits remain targeted. A committed batch that changes
 * authored paths is the exception: one whole-document subscription compares
 * the complete pre/post UUID→path projections and moves every retained value
 * in one atomic engine call before the per-field callbacks run. That boundary
 * is what makes two independent renames and cross-parent subtree moves safe;
 * processing either field against a half-updated path map loses the other.
 *
 * ## Domain types
 *
 * All traversal uses the normalized doc directly (`fields` / `fieldOrder`).
 * There is no conversion to a legacy nested-form shape. The engine walks
 * a rose-tree built at construction time — see `fieldTree.ts`.
 */

import { v4 as uuidv4 } from "uuid";
import { shallow } from "zustand/shallow";
import { createStore, type StoreApi } from "zustand/vanilla";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import type { BlueprintDocStore } from "@/lib/doc/provider";
import {
	type BlueprintDoc,
	type CaptureFieldKind,
	caseSelectionCardinality,
	type Field,
	isCaptureFieldKind,
	isContainer,
	type LanguageTag,
	type Uuid,
} from "@/lib/domain";
import { compilerBugMessage } from "@/lib/domain/expression/errors";
import { formRootName } from "@/lib/domain/formAnswerRoot";
import { formContentUuid } from "@/lib/domain/formEntryCases";
import { declaredPlatforms, PLATFORMS } from "@/lib/domain/platforms";
import type { ProseTemplate } from "@/lib/domain/prose";
import type { QuestionMessage } from "../displayMessages";
import {
	effectivePreviewPlatform,
	type PreviewPlatformRules,
	previewPlatformRules,
} from "../platform";
import type { ChoiceProjection } from "../xpath/choiceRows";
import { PreviewXPathRuntimeError } from "../xpath/runtimeError";
import type { XPathValue } from "../xpath/types";
import type { XPathRuntime } from "../xpath/workerClient";
import { deserializeXPathWorkerValue } from "../xpath/workerProjection";
import type { XPathWorkerInstances } from "../xpath/workerProtocol";
import type { AndroidAppReturn } from "./androidAppReturn";
import { SetvalueRefusal, type SetvalueRefusalDetails } from "./answerCast";
import type { SubmissionMutation } from "./caseDataBindingTypes";
import {
	PreviewDataRefusal,
	type PreviewDataRefusalReason,
	type PreviewDataRefusalStage,
	previewDataRefusalOf,
	previewDataRefusalReadsTable,
	workerFailureError,
} from "./dataRefusal";
import { buildEngineInput, repeatCountNamesOf } from "./engineInput";
import {
	type EntrySessionData,
	type EntrySessionInput,
	entrySessionData,
} from "./entrySessionData";
import type { FieldTreeNode } from "./fieldTree";
import { formFieldTrees } from "./fieldTree";
import {
	type CaseDataByType,
	FormEngine,
	type FormEngineAsyncEvaluator,
	type FormEngineInput,
	type FormEngineRuntimeOptions,
	type FormScreenPage,
	type InvalidFieldTarget,
	type RepeatPromptPoint,
} from "./formEngine";
import type { FormLinkAsyncEvaluator } from "./formLinkEvaluation";
import { formNeedsWorkerHistory } from "./formWorkerHistory";
import {
	previewSessionValues,
	type ResolvedPreviewIdentity,
	samePreviewIdentity,
} from "./identity";
import {
	formLogicLookupsCovered,
	type PreviewLookupData,
} from "./lookupEvaluation";
import { openingCaseAssignments } from "./openingCaseAssignments";
import {
	defaultPreviewDevice,
	type PreviewDevice,
	previewDeviceContext,
	samePreviewDevice,
} from "./previewDevice";
import {
	type SearchScreenXPath,
	searchScreenWorkerInstances,
} from "./searchExpressionEvaluation";
import { type FieldState, fieldStatesEqual } from "./types";
import type { CaseDatabaseSnapshot } from "./xpathInstances";

// ── Runtime store types ─────────────────────────────────────────────────

/** Per-field computed runtime state. Keyed by UUID, aligned with the
 *  blueprint store. Components subscribe via `useStore(store, s => s[uuid])`. */
export type RuntimeState = FieldState;

/** The Zustand store shape — flat map of UUID → RuntimeState. */
export type RuntimeStoreState = Record<string, RuntimeState>;

/** One submission mutation paired with the exact document its reconciled
 * engine consumed (the doc store's `state.doc`). Callers must retain this
 * document's identity through their save barrier and derive the submitted
 * blueprint from it. */
export interface EngineSubmissionSnapshot {
	readonly mutation: SubmissionMutation;
	readonly documentState: BlueprintDoc;
}

/** Only a completed validation can judge answers. Resource preparation and
 * superseded work never mean that a question needs correcting. */
export type EngineValidationCompletion =
	| { readonly kind: "valid" }
	| {
			readonly kind: "invalid";
			readonly target: InvalidFieldTarget | undefined;
	  }
	| { readonly kind: "unavailable" }
	| { readonly kind: "retired" };

/** What a waiting same-entry rebuild resumes with (`awaitsLookupCoverage`). */
interface LookupWaitResume {
	readonly entryKey: string;
	readonly caseData: CaseDataByType | undefined;
	readonly restore: {
		readonly checkpoint: ReturnType<FormEngine["entryCheckpoint"]>;
		readonly preserveAllValues: boolean;
	};
	readonly caseDatabaseOverride: CaseDatabaseSnapshot | undefined;
}

interface EngineValidationScope {
	readonly engine: FormEngine;
	readonly formUuid: Uuid;
	readonly entryKey: string;
	readonly generation: number;
	readonly documentState: BlueprintDoc | undefined;
	readonly caseDatabaseState: CaseDatabaseControllerState | undefined;
	readonly rebuildWork: Promise<void>;
}

interface EngineValidationFence extends EngineValidationScope {
	readonly revision: number;
	readonly runtimeState: RuntimeStoreState;
}

/** Reactive form-entry identity. Unlike `entryKey`'s imperative getter, this
 * store notifies FormScreen when a materially changed worker rotates the
 * controller without first causing a parent React render. */
export interface EngineEntryState {
	readonly entryKey: string | undefined;
	readonly formUuid: Uuid | undefined;
	readonly revision: number;
	/** True only after the active engine has finished its initial worker pass,
	 * published runtime state, and installed its document subscriptions. */
	readonly ready: boolean;
	/** A settled presentation remains mounted while a checkpoint-backed
	 * replacement of this exact entry initializes. It carries no input authority. */
	readonly rebuilding: boolean;
	/** True while the current entry/revision is still evaluating in its worker. */
	readonly settling: boolean;
	/** True while a repeat add/remove owns an indivisible topology revision.
	 * Interactive controls stay inert so an event cannot retain a positional
	 * path across compaction. */
	readonly topologySettling: boolean;
	/** A failed runtime is an internal valid-by-construction invariant breach,
	 * never a draft/document state. The raw exception deliberately stays out of
	 * this observable UI contract. */
	readonly fault: EngineRuntimeFault | undefined;
	/** CommCare refuses to open this entry: a setvalue's cast turned away a
	 * preloaded value or a starting value (`answerCast.ts`), or the entry read
	 * data the device holds none of (`dataRefusal.ts`). Author or Project
	 * data, not a fault, so it is never reported. A refusal at open clears on
	 * the next document revision or case-data change, and one caused by a
	 * lookup table on the next lookup snapshot too, which open the form again.
	 * A refusal at the links comes after the form was saved, so it ends the
	 * entry: nothing opens that form again but a new entry. */
	readonly refusal: EngineFormRefusal | undefined;
	/** A casedb-dependent form requested before its device snapshot is ready.
	 * This is resource readiness, not an invalid-document fault. */
	readonly caseDatabaseWait:
		| { readonly formUuid: Uuid; readonly status: "loading" | "error" }
		| undefined;
	/** A requested form whose logic reads a data table the session's lookup
	 * snapshot does not cover, so its entry has not started
	 * (`awaitsLookupCoverage`): `loading` while a covering snapshot can
	 * still arrive, `error` when the lookup load failed (a retry can fix
	 * it), `unavailable` when a snapshot read for the document's current
	 * tables still lacks a table or column the form reads (an edit can fix
	 * it). An edit that removes the read opens the form. */
	readonly lookupWait:
		| {
				readonly formUuid: Uuid;
				readonly status: "loading" | "error" | "unavailable";
		  }
		| undefined;
}

export interface RepeatInstanceIdentity {
	readonly fieldUuid: Uuid;
	readonly instanceKey: string;
}

export interface QuestionAnswerTarget {
	readonly fieldUuid: Uuid;
	readonly repeatInstances: readonly RepeatInstanceIdentity[];
}

export interface CaptureAnswerTarget extends QuestionAnswerTarget {
	readonly kind: CaptureFieldKind;
}

export interface CaptureCommitGate {
	readonly signal: AbortSignal;
	readonly isCurrent: () => boolean;
}

export type CaptureAnswerCommit = (
	value: string,
	gate: CaptureCommitGate,
	onAccepted: (path: string) => void,
	originalFilename?: string,
) => Promise<boolean>;

export type CaseDatabaseControllerState =
	| { readonly required: false }
	| { readonly required: true; readonly status: "loading" | "error" }
	| {
			readonly required: true;
			readonly status: "ready";
			readonly snapshot: CaseDatabaseSnapshot;
	  };

export type EngineFaultOperation =
	| "activate"
	| "rebuild"
	| "document-update"
	| "value-change"
	| "validation"
	| "repeat-change"
	| "reset"
	| "submission";

export type EngineFormRefusal =
	| {
			readonly kind: "setvalue";
			readonly formUuid: Uuid;
			readonly details: SetvalueRefusalDetails;
	  }
	| {
			readonly kind: "data";
			readonly formUuid: Uuid;
			readonly reason: PreviewDataRefusalReason;
			readonly stage: PreviewDataRefusalStage;
	  };

export interface EngineRuntimeFault {
	readonly formUuid: Uuid;
	readonly operation: EngineFaultOperation;
	/** Finite worker metadata only; never XPath source, paths, or values. */
	readonly failureKind?: string;
}

export type EngineFaultReporter = (
	fault: EngineRuntimeFault,
	error: unknown,
) => void;

export interface RepeatCompactionEvent {
	readonly entryKey: string;
	readonly removedPrefix: string;
	readonly moves: ReadonlyArray<{
		readonly fromPrefix: string;
		readonly toPrefix: string;
	}>;
}

export interface AuthoredCapturePathMigrationEvent {
	readonly entryKey: string;
	readonly moves: ReadonlyArray<
		| {
				readonly kind: "retained";
				readonly fieldUuid: string;
				readonly previous: {
					readonly pathTemplate: string;
					readonly segmentKeys: readonly string[];
					readonly captureKind?: string;
				};
				/**
				 * A retained non-capture field still carries its post-change path
				 * projection with `captureKind` omitted. The explicit variant keeps
				 * a malformed missing `current` from being mistaken for deletion.
				 */
				readonly current: {
					readonly pathTemplate: string;
					readonly segmentKeys: readonly string[];
					readonly captureKind?: string;
				};
		  }
		| {
				readonly kind: "deleted";
				readonly fieldUuid: string;
				readonly previous: {
					readonly pathTemplate: string;
					readonly segmentKeys: readonly string[];
					readonly captureKind: string;
				};
		  }
	>;
}

/** Stable fallback for UUIDs that don't exist. Frozen so Zustand selectors
 *  always return the same reference — no spurious re-renders. */
export const DEFAULT_RUNTIME_STATE: RuntimeState = Object.freeze({
	path: "",
	value: "",
	visible: true,
	required: false,
	valid: true,
	touched: false,
});

// ── Helpers ─────────────────────────────────────────────────────────────

/**
 * Locate the module that owns a given form by scanning `formOrder`.
 *
 * The blueprint doc stores forms and modules as separate entity maps with
 * `formOrder[moduleUuid]: Uuid[]` acting as the parent→children adjacency
 * list. There is no back-pointer on the form entity itself (see
 * `lib/domain/forms.ts`), so to resolve "which module owns this form" we
 * walk `moduleOrder` and check each module's child list. The controller
 * only needs this answer to fetch the owning module's `caseType` for
 * engine construction / metadata subscriptions — called at most a handful
 * of times per form activation. The loop bounds are tiny (N_modules *
 * avg_forms_per_module) and complexity stays well inside the budget.
 */
function findModuleForForm(
	state: Pick<BlueprintDoc, "moduleOrder" | "formOrder">,
	formUuid: Uuid,
): Uuid | undefined {
	for (const moduleUuid of state.moduleOrder) {
		if (state.formOrder[moduleUuid]?.includes(formUuid)) {
			return moduleUuid;
		}
	}
	return undefined;
}

/**
 * Build bidirectional UUID ↔ XForm path maps by walking the field tree.
 *
 * Paths are the ones the engine uses internally: `/data/<id>` at the root,
 * `/data/<group>/<child>` for groups, `/data/<repeat>[0]/<child>` for
 * repeats. We only materialise the `[0]` template here — per-instance paths
 * are derived on demand when a repeat value is read.
 */
function buildPathMaps(
	tree: FieldTreeNode[],
	prefix: string,
): {
	uuidToPath: Map<string, string>;
	pathToUuid: Map<string, string>;
	uuidToSegmentKeys: Map<string, readonly string[]>;
} {
	const uuidToPath = new Map<string, string>();
	const pathToUuid = new Map<string, string>();
	const uuidToSegmentKeys = new Map<string, readonly string[]>();
	function walk(
		nodes: FieldTreeNode[],
		pfx: string,
		ancestorUuids: readonly string[],
	) {
		for (const node of nodes) {
			const f = node.field;
			const path = `${pfx}/${f.id}`;
			uuidToPath.set(f.uuid, path);
			pathToUuid.set(path, f.uuid);
			const segmentKeys = ["$data", ...ancestorUuids, f.uuid];
			uuidToSegmentKeys.set(f.uuid, segmentKeys);
			if (node.children) {
				const childPrefix = f.kind === "repeat" ? `${path}[0]` : path;
				walk(node.children, childPrefix, [...ancestorUuids, f.uuid]);
			}
		}
	}
	walk(tree, prefix, []);
	return { uuidToPath, pathToUuid, uuidToSegmentKeys };
}

/** Recursively collect all field UUIDs belonging to a form. */
function collectFormUuids(
	rootUuid: Uuid,
	fieldOrder: Readonly<Record<string, readonly Uuid[]>>,
): Uuid[] {
	const result: Uuid[] = [];
	function walk(parentId: Uuid) {
		const children = fieldOrder[parentId];
		if (!children) return;
		for (const uuid of children) {
			result.push(uuid);
			walk(uuid);
		}
	}
	walk(rootUuid);
	return result;
}

/** Classify what changed between two domain `Field` entity versions. */
function classifyChange(
	current: Field,
	previous: Field,
):
	| "none"
	| "expression"
	| "label_refs"
	| "id_rename"
	| "default_value"
	| "options_source"
	| "kind_change" {
	// Checked FIRST — before the id-first short-circuit and the
	// expression/label fall-through. A `convertField` keeps the field's uuid
	// and id, so a same-id retype otherwise classifies as `none`/`expression`
	// and the stale value survives under the new kind. A combined retype+rename
	// (kind AND id both differ) also routes here — `onKindChanged` rebuilds the
	// path maps, so it subsumes `onIdRenamed`'s work.
	if (current.kind !== previous.kind) return "kind_change";

	if (current.id !== previous.id) return "id_rename";

	// Expression-carrying keys live on most but not all variants. Reading
	// through the variants' common intersection keeps the access type-safe
	// without switching on `kind` for every property. The AST-stored slots
	// (`calculate` / `relevant` / `required` / `validate` / `default_value`)
	// compare by REFERENCE: an untouched slot keeps its object identity
	// through Immer, and any commit installs a freshly parsed value — so
	// identity diff ≡ "this slot was written", which is exactly the rebuild
	// trigger.
	const cur = current as Field & {
		calculate?: unknown;
		relevant?: unknown;
		required?: unknown;
		validate?: unknown;
		default_value?: unknown;
		label?: ProseTemplate;
		hint?: ProseTemplate;
		help?: ProseTemplate;
		validate_msg?: ProseTemplate;
		addFirstLabel?: ProseTemplate;
		addLabel?: ProseTemplate;
	};
	const prev = previous as Field & {
		calculate?: unknown;
		relevant?: unknown;
		required?: unknown;
		validate?: unknown;
		default_value?: unknown;
		label?: ProseTemplate;
		hint?: ProseTemplate;
		help?: ProseTemplate;
		validate_msg?: ProseTemplate;
		addFirstLabel?: ProseTemplate;
		addLabel?: ProseTemplate;
	};

	if (
		cur.calculate !== prev.calculate ||
		cur.relevant !== prev.relevant ||
		cur.required !== prev.required ||
		cur.validate !== prev.validate ||
		cur.validate_msg !== prev.validate_msg
	) {
		return "expression";
	}

	// Every select owns exactly one required options source. Reference compare,
	// same rationale as the AST slots above: a commit installs a fresh object,
	// so identity diff ≡ "this source was written". Checked BEFORE
	// default_value: a single commit writing both slots must reach the
	// options_source dispatch (which also reapplies the default) or the choices
	// list would keep the previous source.
	if (
		(current.kind === "single_select" || current.kind === "multi_select") &&
		(previous.kind === "single_select" || previous.kind === "multi_select") &&
		current.optionsSource !== previous.optionsSource
	) {
		return "options_source";
	}

	if (cur.default_value !== prev.default_value) return "default_value";

	const labelChanged = cur.label !== prev.label;
	const hintChanged = cur.hint !== prev.hint;
	const helpChanged = cur.help !== prev.help;
	if (
		labelChanged ||
		hintChanged ||
		helpChanged ||
		cur.addFirstLabel !== prev.addFirstLabel ||
		cur.addLabel !== prev.addLabel
	) {
		/* A reference is a typed part, not a `#` in the text. Scanning for the
		 * character both threw — a `ProseTemplate` has no `.includes` — and
		 * asked the wrong question: a label reading "Ward #3" carries no
		 * reference, while one carrying a `field-ref` part may contain no `#`
		 * at all. */
		const hasRefs = [
			cur.label,
			prev.label,
			cur.hint,
			prev.hint,
			cur.help,
			prev.help,
			cur.addFirstLabel,
			prev.addFirstLabel,
			cur.addLabel,
			prev.addLabel,
		].some(
			(template) =>
				template?.parts.some((part) => part.kind !== "text") ?? false,
		);
		if (hasRefs) return "label_refs";
	}

	return "none";
}

/**
 * True only when a publication can change the active form's UUID-to-path
 * projection. Most Builder writes replace one field entity while preserving
 * its identity, kind, and every active adjacency-list reference; those writes
 * cannot move an answer and should not rebuild two complete field trees just
 * to rediscover that fact.
 */
function activeFormTopologyChanged(
	current: BlueprintDoc,
	previous: BlueprintDoc,
	formUuid: Uuid,
	trackedUuids: ReadonlySet<string>,
): boolean {
	if (
		formRootName(current.forms[formContentUuid(current, formUuid)]) !==
			formRootName(previous.forms[formContentUuid(previous, formUuid)]) ||
		current.fieldOrder[formContentUuid(current, formUuid)] !==
			previous.fieldOrder[formContentUuid(previous, formUuid)]
	) {
		return true;
	}
	for (const uuid of trackedUuids) {
		if (current.fieldOrder[uuid] !== previous.fieldOrder[uuid]) return true;
		const currentField = current.fields[uuid];
		const previousField = previous.fields[uuid];
		if (currentField === previousField) continue;
		if (
			currentField === undefined ||
			previousField === undefined ||
			currentField.submissionPlacement !== previousField.submissionPlacement ||
			currentField.id !== previousField.id ||
			currentField.kind !== previousField.kind
		) {
			return true;
		}
	}
	return false;
}

/**
 * The worker consumes only the active form projection. Case-write targets,
 * plain authored copy, and other Builder-only field metadata are intentionally
 * absent from that runtime contract. Keep the check conservative around every
 * shared input, then use the same per-field classifier as the synchronous
 * subscriptions for the one part that can change independently.
 */
/**
 * Whether a form's change reaches what its running entry evaluates. Its case
 * operations do not: the server runs them at submission over the committed
 * form, and the one thing the entry reads of them, which questions save to
 * which property, it reads again through `refreshCaseWriteDoc`. Every other
 * slot of the form counts, compared by identity.
 */
function formRuntimeChanged(
	current: BlueprintDoc["forms"][string] | undefined,
	previous: BlueprintDoc["forms"][string] | undefined,
): boolean {
	if (current === previous) return false;
	if (current === undefined || previous === undefined) return true;
	const keys = new Set([...Object.keys(current), ...Object.keys(previous)]);
	for (const key of keys) {
		if (key === "caseOperations" || key === "ownClosePlacement") continue;
		if (
			(current as Record<string, unknown>)[key] !==
			(previous as Record<string, unknown>)[key]
		)
			return true;
	}
	return false;
}

function activeFormRuntimeChanged(
	current: BlueprintDoc,
	previous: BlueprintDoc,
	formUuid: Uuid,
	trackedUuids: ReadonlySet<string>,
	presentationLanguage: LanguageTag | null,
): boolean {
	if (
		activeFormTopologyChanged(current, previous, formUuid, trackedUuids) ||
		formRuntimeChanged(current.forms[formUuid], previous.forms[formUuid]) ||
		(formContentUuid(current, formUuid) !== formUuid &&
			formRuntimeChanged(
				current.forms[formContentUuid(current, formUuid)],
				previous.forms[formContentUuid(previous, formUuid)],
			)) ||
		current.caseTypes !== previous.caseTypes ||
		current.userProperties !== previous.userProperties ||
		(presentationLanguage !== null &&
			current.localization !== previous.localization)
	) {
		return true;
	}

	const currentModuleUuid = findModuleForForm(current, formUuid);
	const previousModuleUuid = findModuleForForm(previous, formUuid);
	if (
		currentModuleUuid !== previousModuleUuid ||
		(currentModuleUuid !== undefined &&
			current.modules[currentModuleUuid]?.caseType !==
				previous.modules[currentModuleUuid]?.caseType)
	) {
		return true;
	}

	for (const uuid of trackedUuids) {
		const currentField = current.fields[uuid];
		const previousField = previous.fields[uuid];
		if (currentField === previousField) continue;
		if (
			currentField === undefined ||
			previousField === undefined ||
			classifyChange(currentField as Field, previousField as Field) !== "none"
		) {
			return true;
		}
	}
	return false;
}

// ── EngineController ────────────────────────────────────────────────────

export class EngineController {
	/** UUID-keyed Zustand runtime store. Components subscribe via
	 *  `useStore(controller.store, s => s[uuid])`. */
	readonly store: StoreApi<RuntimeStoreState>;
	/** Form-level lifecycle store; updated only when entry identity changes. */
	readonly entryStore: StoreApi<EngineEntryState>;

	/** The computation engine — DataInstance, TriggerDag, expression evaluation. */
	private engine: FormEngine | undefined;

	/** Bidirectional UUID ↔ XForm path mapping. */
	private uuidToPath = new Map<string, string>();
	private pathToUuid = new Map<string, string>();

	/** UUID of the form this controller is currently activated for. Undefined
	 *  between `deactivate()` and the next `activateForm()`. Subscription
	 *  callbacks and the `currentEngineInput()` helper read this to re-derive
	 *  the owning module + form state from the latest doc snapshot. */
	private activeFormUuid: Uuid | undefined;
	private activeCaseData: CaseDataByType | undefined;

	/**
	 * Identifies THIS form entry to the attachment lane.
	 *
	 * One activation is one entry, so the key is minted in `activateForm`
	 * and dropped in `deactivate`. It is preserved across same-entry engine
	 * rebuilds and is the exact idempotency/reservation scope the atomic
	 * submission intent claims.
	 *
	 * The lifecycle below is load-bearing and worth being explicit about,
	 * because a future change to it silently changes the attachment
	 * contract. **This controller does not resume a form.** `activateForm`
	 * begins by calling `deactivate`, which resets the whole runtime store,
	 * and nothing persists answers to storage — so leaving a form and
	 * returning starts a new entry with a new key. The preview owner
	 * best-effort deletes the previous entry's staged attachments at that
	 * boundary; the scheduled row sweep and staging TTL collect anything a
	 * dropped request leaves behind.
	 *
	 * If preview ever gains resume, it must carry the entry key forward
	 * with the answers or every resumed attachment is orphaned. Resume is
	 * also the point at which a signature question first becomes able to
	 * hold an answer it cannot draw: the real runtime shows a blank pad
	 * over a live signature (`entries.js::SignatureEntry`'s `afterRender`
	 * sets `signatureData = null` and reads nothing back), so the faithful
	 * behavior then is to leave the pad blank — not to helpfully restore
	 * it. Today no such state exists, which is why nothing here simulates
	 * one.
	 */
	private currentEntryKey: string | undefined;
	/** Fatal runtime state for the selected form. This is containment for a
	 * supposedly unreachable compiler/runtime parity breach, not support for an
	 * invalid persisted expression. */
	private runtimeFault: EngineRuntimeFault | undefined;
	private faultReporter: EngineFaultReporter | undefined;
	/** The refused entry, and the document watch that opens it again. */
	private formRefusal: EngineFormRefusal | undefined;
	private stopWatchingRefusal: (() => void) | undefined;
	private requestedActivation:
		| {
				readonly formUuid: Uuid;
				readonly caseData?: CaseDataByType;
				readonly caseDatabase?: CaseDatabaseSnapshot;
				readonly searchAnswers?: ReadonlyMap<string, string>;
				readonly session?: EntrySessionInput;
		  }
		| undefined;
	/** The mounted entry's session map, built from its entry key; a rebuild in
	 * the same entry mints the same ids, a new entry mints new ones. */
	private activeEntrySession: EntrySessionData | undefined;
	private repeatCompactionListeners = new Set<
		(event: RepeatCompactionEvent) => void
	>();
	private authoredCapturePathMigrationListeners = new Set<
		(event: AuthoredCapturePathMigrationEvent) => void
	>();

	/** Field UUIDs with active per-field subscriptions. */
	private trackedUuids = new Set<string>();

	/** Cleanup functions for all subscriptions. */
	private unsubscribers: (() => void)[] = [];

	/** Reference to the doc store — installed by SyncBridge when the
	 *  BlueprintDocProvider mounts, cleared on unmount. */
	private docStore: BlueprintDocStore | undefined;
	/** Exact document (`state.doc`) the active engine has fully reconciled.
	 * This is the submission-side bridge between ephemeral answers and their
	 * owning blueprint; a newer document makes the pair unusable until
	 * reconciliation installs it here. A write of the store's flags alone
	 * leaves the document, and so the pair, as it is. */
	private reconciledDocumentState: BlueprintDoc | undefined;
	/** A case-write-affecting publication may be followed immediately by
	 * another document publication. Carry the dirtiness until the newest exact
	 * document refreshes the submission projection so dropping a superseded
	 * queue item cannot also drop its required work. */
	private caseWriteProjectionDirty = false;

	/** The resolved identity `#user/*` and future identity-backed reads
	 *  evaluate against. Session-scoped — installed by the provider from
	 *  the client auth session and deliberately NOT cleared by
	 *  `deactivate()`, which is a per-form lifecycle. */
	private previewIdentity: ResolvedPreviewIdentity | null = null;
	/** A selected persona disappeared. Never fall through to anonymous form
	 * execution while the user is deciding which identity to use instead. */
	private previewIdentityBlocked = false;
	/** The session is still waiting for its worker
	 *  (`identity.ts::awaitsPreviewIdentity`): a requested entry is held until
	 *  it arrives. Session-scoped like the identity. */
	private previewIdentityPending = false;
	/** The device Preview runs on (`previewDevice.ts`), installed by the
	 *  running shell from the session store; an engine input beside the
	 *  identity. `undefined` until installed: an engine then plays the
	 *  default device. Session-scoped like the identity. */
	private previewDevice: PreviewDevice | undefined;

	/** The builder session's lookup fixture snapshot. Session-scoped like
	 *  the identity — engines CAPTURE it at activation (per-form-session
	 *  choice stability), so a refreshed snapshot ordinarily reaches the
	 *  NEXT activation; an arrival rebuilds the active engine only while
	 *  its capture fails to COVER the form's carriers (cold load, or a
	 *  valid rebind the capture predates), with touched values restored. */
	private lookupData: PreviewLookupData | null = null;
	/** Device-case snapshot captured by XPath secondary-instance evaluation.
	 * Like lookup fixtures, a material arrival rebuilds one coherent form world
	 * rather than changing answers underneath a live engine. */
	/** Commit-phase activation gate. The casedb provider installs this in a
	 * layout effect before descendant passive activation; render never mutates
	 * it. `caseDatabaseState` is the last post-commit reconciliation. */
	private caseDatabaseGate: CaseDatabaseControllerState = { required: false };
	private caseDatabaseState: CaseDatabaseControllerState = { required: false };
	private caseDatabaseReload: (() => Promise<void>) | undefined;
	private caseDatabaseSnapshot: CaseDatabaseSnapshot | null = null;
	/** The requested form whose logic reads a table the session's lookup
	 * snapshot does not cover yet. Printing that logic needs the table's
	 * naming, so its entry starts when a covering snapshot arrives. A
	 * same-entry rebuild that waits (an edit added the read mid-entry) keeps
	 * what it needs to resume that entry: its key and its answers. */
	private lookupWait:
		| {
				readonly formUuid: Uuid;
				readonly resume?: LookupWaitResume;
		  }
		| undefined;
	/** The document watch a lookup wait holds, so an edit that removes the
	 * uncovered read (or the form) opens it without a new snapshot. */
	private stopWatchingLookupWait: (() => void) | undefined;
	/** The lookup tables the installed snapshot was read for, when its
	 * provider says (`setLookupData`). */
	private lookupRequestedTableIds: readonly string[] | undefined;
	/** The session's lookup load failed; a retry installs a snapshot. */
	private lookupLoadFailed = false;
	private readonly caseDatabaseListeners = new Set<() => void>();
	private mountedCaseDatabaseSnapshot: CaseDatabaseSnapshot | null | undefined;
	/** Selected worker-content language for presentation-bearing engine input.
	 * `null` keeps standalone/non-Builder controller consumers canonical. */
	private presentationLanguage: LanguageTag | null = null;
	private readonly xpathRuntime: XPathRuntime | undefined;
	/** The Search screen's own worker host. A running Search screen and a
	 * form entry can be live at once (the case list with a search pane keeps
	 * no form active, but the runtime admits one scope at a time and would
	 * retire an in-flight form revision as stale), so the Search screen's
	 * pattern checks never share the form's runtime. */
	private readonly searchXPathRuntime: XPathRuntime | undefined;
	private runtimeRevision = 0;
	private lifecycleGeneration = 0;
	private currentAbort: AbortController | undefined;
	private pendingWork: Promise<void> = Promise.resolve();
	private pendingRebuildWork: Promise<void> = Promise.resolve();
	/** Topology revisions are indivisible within one live entry. Browser events
	 * arriving after an add/remove queue behind it instead of retiring work
	 * after the repeat shape has already changed but before defaults/cascade and
	 * attachment compaction have finished. Entry retirement may still discard
	 * the whole engine. */
	private atomicRevisionsPending = 0;
	/** The last whole-form submit pass that found the entry valid, with what
	 * it ran over (`validateAsync`). */
	private finalizedSubmitPass?: {
		readonly engine: FormEngine;
		readonly workerActions: number;
		readonly keypadRefusals: number;
		readonly documentState: EngineValidationScope["documentState"];
		readonly caseDatabaseState: EngineValidationScope["caseDatabaseState"];
		readonly rebuildWork: EngineValidationScope["rebuildWork"];
	};
	/** Raw edits staged synchronously but not yet reconciled by a successful
	 * worker revision. A newer edit can retire older work without losing paths. */
	private pendingValuePaths = new Set<string>();
	/** Fields whose untouched default must be evaluated by the worker after a
	 * live document edit. UUID identity survives same-batch path changes; a
	 * retired revision leaves the entry queued for its successor. */
	private pendingDefaultFieldUuids = new Set<Uuid>();
	private entryReady = false;
	private settling = false;
	private rebuilding = false;
	/** Read-only presentation of the last published engine, bounded to a
	 * same-entry replacement. Mutation methods always use `engine` instead. */
	private retainedPresentation:
		| {
				readonly engine: FormEngine;
				readonly uuidToPath: ReadonlyMap<string, string>;
				readonly document: BlueprintDoc;
		  }
		| undefined;
	/** Completion identity is private to this controller. Callers cannot turn a
	 * later ready state or a guessed field error into an accepted validation. */
	private validationCompletions = new WeakMap<
		EngineValidationCompletion,
		EngineValidationFence
	>();

	constructor(
		xpathRuntime?: XPathRuntime,
		searchXPathRuntime?: XPathRuntime,
		private readonly readLocationFix?: () => DeviceLocation | undefined,
	) {
		this.xpathRuntime = xpathRuntime;
		this.searchXPathRuntime = searchXPathRuntime;
		this.store = createStore<RuntimeStoreState>(() => ({}));
		this.entryStore = createStore<EngineEntryState>(() => ({
			entryKey: undefined,
			formUuid: undefined,
			revision: 0,
			ready: false,
			rebuilding: false,
			settling: false,
			topologySettling: false,
			fault: undefined,
			refusal: undefined,
			caseDatabaseWait: undefined,
			lookupWait: undefined,
		}));
	}

	private caseDatabaseWait(): EngineEntryState["caseDatabaseWait"] {
		if (
			this.requestedActivation === undefined ||
			this.requestedActivation.caseDatabase !== undefined ||
			!this.caseDatabaseGate.required ||
			this.caseDatabaseGate.status === "ready"
		) {
			return undefined;
		}
		return {
			formUuid: this.requestedActivation.formUuid,
			status: this.caseDatabaseGate.status,
		};
	}

	private caseDatabaseOverrideFor(
		formUuid: Uuid,
	): CaseDatabaseSnapshot | undefined {
		return this.requestedActivation?.formUuid === formUuid
			? this.requestedActivation.caseDatabase
			: undefined;
	}

	/** The session the requested entry starts from, kept through every
	 * rebuild of the same entry. */
	private sessionFor(formUuid: Uuid): EntrySessionInput | undefined {
		return this.requestedActivation?.formUuid === formUuid
			? this.requestedActivation.session
			: undefined;
	}

	private resumeOptions(formUuid: Uuid) {
		const session = this.sessionFor(formUuid);
		const checkpoint = session?.resumedCheckpoint ?? session?.openingCheckpoint;
		return checkpoint === undefined
			? undefined
			: { checkpoint, preserveAllValues: true };
	}

	/** Build the mounted entry's session map. Without a session input (an
	 * entry no running app opened) no datum is valued. */
	private mountEntrySession(
		state: BlueprintDoc,
		formUuid: Uuid,
		entryKey: string,
		caseDatabase: CaseDatabaseSnapshot | null | undefined,
	): EntrySessionData | undefined {
		const input = this.sessionFor(formUuid);
		this.activeEntrySession =
			input === undefined
				? undefined
				: entrySessionData(state, formUuid, {
						...input,
						lookupData: input.openingLookup ?? this.lookupData,
						entryKey,
						caseDatabase: caseDatabase ?? null,
						session: previewSessionValues(
							input.openingIdentity ?? this.previewIdentity,
							this.previewDeviceOrDefault(state),
						),
					});
		return this.activeEntrySession;
	}

	/** What the mounted entry's session supplies the engine: its datums, its
	 * several-case selections and what its search returned, each kept
	 * through every rebuild of the same entry. */
	private entryRuntimeOptions(
		session: EntrySessionData | undefined,
	): Pick<
		FormEngineRuntimeOptions,
		| "sessionData"
		| "selectedCases"
		| "locationFix"
		| "searches"
		| "searchResults"
		| "device"
		| "caseListLookupCounts"
	> {
		const doc = this.docStore?.getState().doc;
		const device = {
			...(doc === undefined
				? {}
				: { device: this.previewDeviceOrDefault(doc) }),
			locationFix: this.readLocationFix?.(),
		};
		if (session === undefined) return device;
		return {
			...device,
			sessionData: session.data,
			caseListLookupCounts: session.caseListLookupCounts,
			selectedCases: session.selectedCases,
			...(session.searches === undefined ? {} : { searches: session.searches }),
			...(session.searchResults === undefined
				? {}
				: { searchResults: session.searchResults }),
		};
	}

	/** Hold the entry back while the session's lookup snapshot does not cover
	 * a table the form's logic reads (`setLookupData` starts or resumes it, and
	 * so does an edit that removes the read). A rebuild's `resume` is kept,
	 * and a later rebuild of the same waiting entry, which has no engine left
	 * to checkpoint, keeps the first one's. */
	private awaitsLookupCoverage(
		state: BlueprintDoc,
		formUuid: Uuid,
		resume?: LookupWaitResume,
	): boolean {
		if (
			formLogicLookupsCovered(
				state,
				formUuid,
				this.sessionFor(formUuid)?.openingLookup ??
					this.lookupData ??
					undefined,
			)
		) {
			if (this.lookupWait?.formUuid === formUuid) this.clearLookupWait();
			return false;
		}
		const kept =
			resume ??
			(this.lookupWait?.formUuid === formUuid
				? this.lookupWait.resume
				: undefined);
		this.lookupWait =
			kept === undefined ? { formUuid } : { formUuid, resume: kept };
		this.clearActiveForm();
		this.watchLookupWait();
		this.publishEntryState();
		return true;
	}

	/** Watch the document while an entry waits for lookup coverage: the
	 * form's other subscriptions are gone with its engine. */
	private watchLookupWait(): void {
		if (this.stopWatchingLookupWait !== undefined) return;
		const docStore = this.docStore;
		if (docStore === undefined) return;
		/* A subscription installed inside another listener can receive the
		 * publication already being dispatched; only a later document counts. */
		let seen = docStore.getState().doc;
		this.stopWatchingLookupWait = docStore.subscribe((current) => {
			if (current.doc === seen) return;
			seen = current.doc;
			this.resumeLookupWait();
		});
	}

	private clearLookupWait(): void {
		this.stopWatchingLookupWait?.();
		this.stopWatchingLookupWait = undefined;
		this.lookupWait = undefined;
	}

	/** Why the waiting entry has not started, as the form screen shows it. */
	private lookupWaitState(): EngineEntryState["lookupWait"] {
		const wait = this.lookupWait;
		if (wait === undefined) return undefined;
		if (this.lookupLoadFailed)
			return { formUuid: wait.formUuid, status: "error" };
		/* A snapshot read for exactly the tables the document references now
		 * has no newer read coming, so a table or column it still lacks is not
		 * there to load. Any other snapshot is followed by a read for them. */
		const requested = this.lookupRequestedTableIds;
		const docState = this.docStore?.getState().doc;
		if (
			this.lookupData !== null &&
			requested !== undefined &&
			docState !== undefined
		) {
			const referenced = extractLookupReferenceTargets(docState)
				.tableIds as readonly string[];
			if (
				referenced.length === requested.length &&
				referenced.every((id, index) => requested[index] === id)
			)
				return { formUuid: wait.formUuid, status: "unavailable" };
		}
		return { formUuid: wait.formUuid, status: "loading" };
	}

	/**
	 * Start or resume the entry waiting for lookup coverage once the snapshot
	 * covers its form's logic, or once the form no longer reads the missing
	 * table (or is gone, which the activation paths settle). Returns whether
	 * it did; otherwise the wait's status is published again.
	 */
	private resumeLookupWait(): boolean {
		const waiting = this.requestedActivation;
		const wait = this.lookupWait;
		if (
			this.engine !== undefined ||
			waiting === undefined ||
			wait === undefined ||
			waiting.formUuid !== wait.formUuid ||
			this.docStore === undefined
		)
			return false;
		const state = this.docStore.getState().doc;
		if (
			state.forms[wait.formUuid] !== undefined &&
			!formLogicLookupsCovered(
				state,
				wait.formUuid,
				this.lookupData ?? undefined,
			)
		) {
			this.publishEntryState();
			return false;
		}
		this.clearLookupWait();
		const resume = wait.resume;
		if (resume !== undefined) {
			/* The same entry, rebuilt: its key, so its minted ids and staged
			 * captures stay, and the answers it held when the rebuild began. */
			if (this.xpathRuntime) {
				this.mountFormAsync(
					wait.formUuid,
					resume.caseData,
					resume.entryKey,
					resume.restore,
					resume.caseDatabaseOverride,
				).catch(() => undefined);
			} else
				this.contain("rebuild", wait.formUuid, undefined, () =>
					this.mountForm(
						wait.formUuid,
						resume.caseData,
						resume.entryKey,
						resume.caseDatabaseOverride,
						resume.restore,
					),
				);
			return true;
		}
		if (this.xpathRuntime) {
			this.activateFormAsync(
				waiting.formUuid,
				waiting.caseData,
				waiting.caseDatabase,
				waiting.searchAnswers,
				waiting.session,
			).catch(() => undefined);
		} else
			this.activateForm(
				waiting.formUuid,
				waiting.caseData,
				waiting.caseDatabase,
				waiting.searchAnswers,
				waiting.session,
			);
		return true;
	}

	/** The admitted search answers of the requested no-matches launch, kept
	 * through every rebuild of the same entry. */
	private searchAnswersFor(
		formUuid: Uuid,
	): ReadonlyMap<string, string> | undefined {
		return this.requestedActivation?.formUuid === formUuid
			? this.requestedActivation.searchAnswers
			: undefined;
	}

	private publishEntryState(): void {
		const current = this.entryStore.getState();
		const caseDatabaseWait = this.caseDatabaseWait();
		const lookupWait = this.lookupWaitState();
		if (
			current.entryKey === this.currentEntryKey &&
			current.formUuid === this.activeFormUuid &&
			current.ready === this.entryReady &&
			current.rebuilding === this.rebuilding &&
			current.settling === this.settling &&
			current.topologySettling === this.atomicRevisionsPending > 0 &&
			current.fault === this.runtimeFault &&
			current.refusal === this.formRefusal &&
			current.caseDatabaseWait?.formUuid === caseDatabaseWait?.formUuid &&
			current.caseDatabaseWait?.status === caseDatabaseWait?.status &&
			current.lookupWait?.formUuid === lookupWait?.formUuid &&
			current.lookupWait?.status === lookupWait?.status
		) {
			return;
		}
		this.entryStore.setState(
			{
				entryKey: this.currentEntryKey,
				formUuid: this.activeFormUuid,
				revision: current.revision + 1,
				ready: this.entryReady,
				rebuilding: this.rebuilding,
				settling: this.settling,
				topologySettling: this.atomicRevisionsPending > 0,
				fault: this.runtimeFault,
				refusal: this.formRefusal,
				caseDatabaseWait,
				lookupWait,
			},
			true,
		);
	}

	/** Install the browser telemetry seam. Kept injectable so the engine stays
	 * independent of React/Sentry and unit tests can assert exact one-shot
	 * reporting without mocking global transports. */
	setFaultReporter(reporter: EngineFaultReporter | null): void {
		this.faultReporter = reporter ?? undefined;
	}

	private recordRuntimeFault(
		operation: EngineFaultOperation,
		formUuid: Uuid,
		error: unknown,
	): void {
		if (error instanceof SetvalueRefusal) {
			this.recordRefusal({
				kind: "setvalue",
				formUuid,
				details: error.details,
			});
			return;
		}
		const dataRefusal = previewDataRefusalOf(error);
		if (dataRefusal !== undefined) {
			this.recordRefusal({
				kind: "data",
				formUuid,
				reason: dataRefusal.reason,
				stage: dataRefusal.stage,
			});
			return;
		}
		if (this.runtimeFault !== undefined) return;
		this.requestedActivation = undefined;
		this.clearActiveForm();
		const fault = {
			formUuid,
			operation,
			...(error instanceof PreviewXPathRuntimeError
				? { failureKind: error.failureKind }
				: {}),
		} as const;
		this.runtimeFault = fault;
		this.publishEntryState();
		try {
			this.faultReporter?.(fault, error);
		} catch {
			/* Telemetry is best effort. A reporting transport or test seam must
			 * never re-open the runtime exception this boundary just contained. */
		}
	}

	/**
	 * CommCare refused the entry. The form closes like a fault, with no
	 * report: the requested activation stays, and the next document revision
	 * opens it again, so an author's fix is seen at once. A case-data change
	 * re-activates through the ordinary activation path.
	 *
	 * A refusal at the links comes after the submission wrote its cases, so
	 * the entry is over: the requested activation goes with it, nothing opens
	 * the form again (`linksEnded`), and the panel's way back is the next
	 * step. Opening it again would let the same answers be submitted twice.
	 */
	private recordRefusal(refusal: EngineFormRefusal): void {
		if (this.runtimeFault !== undefined || this.formRefusal !== undefined)
			return;
		this.clearActiveForm();
		this.formRefusal = refusal;
		if (refusal.kind === "data" && refusal.stage === "links") {
			this.requestedActivation = undefined;
			this.publishEntryState();
			return;
		}
		const docStore = this.docStore;
		if (
			docStore !== undefined &&
			this.requestedActivation?.formUuid === refusal.formUuid
		) {
			const refusedDocument = docStore.getState().doc;
			const unsubscribe = docStore.subscribe((current) => {
				if (current.doc === refusedDocument) return;
				this.reopenRefusedEntry();
			});
			this.stopWatchingRefusal = unsubscribe;
		}
		this.publishEntryState();
	}

	/** Open the entry refused at open again, as it is requested now: every
	 * case-data change replaces the requested activation
	 * (`useFormEngine`, `setCaseDatabaseState`), so it carries the current
	 * case data and session. */
	private reopenRefusedEntry(): void {
		const refusal = this.formRefusal;
		const requested = this.requestedActivation;
		if (refusal?.kind === "data" && refusal.stage === "links") return;
		this.clearRefusal();
		if (refusal === undefined || requested?.formUuid !== refusal.formUuid) {
			this.publishEntryState();
			return;
		}
		if (this.xpathRuntime) {
			this.activateFormAsync(
				requested.formUuid,
				requested.caseData,
				requested.caseDatabase,
				requested.searchAnswers,
				requested.session,
			).catch(() => undefined);
		} else
			this.activateForm(
				requested.formUuid,
				requested.caseData,
				requested.caseDatabase,
				requested.searchAnswers,
				requested.session,
			);
	}

	/** Whether this form's entry ended at its links: its form was saved, so
	 * only a new entry, after `deactivate`, opens it again. */
	private linksEnded(formUuid: Uuid): boolean {
		const refusal = this.formRefusal;
		return (
			refusal?.kind === "data" &&
			refusal.stage === "links" &&
			refusal.formUuid === formUuid
		);
	}

	private clearRefusal(): void {
		this.stopWatchingRefusal?.();
		this.stopWatchingRefusal = undefined;
		this.formRefusal = undefined;
	}

	private contain<T>(
		operation: EngineFaultOperation,
		formUuid: Uuid,
		fallback: T,
		run: () => T,
	): T {
		if (this.caseDatabaseWait() !== undefined) return fallback;
		try {
			return run();
		} catch (error) {
			this.recordRuntimeFault(operation, formUuid, error);
			return fallback;
		}
	}

	private retireRuntimeScope(): void {
		this.lifecycleGeneration += 1;
		this.currentAbort?.abort();
		this.currentAbort = undefined;
		if (this.currentEntryKey !== undefined) {
			this.xpathRuntime?.retire(this.currentEntryKey);
		}
		this.settling = false;
	}

	private evaluatorFor(
		engine: FormEngine,
		entryKey: string,
		revision: number,
		generation: number,
		signal: AbortSignal,
		recordWorkerReadings = false,
	): FormEngineAsyncEvaluator {
		const world = engine.createWorkerWorld(`form-${revision}`);
		const evaluate = async (
			source: string,
			path: string,
			resultMode:
				| "scalar"
				| "nodeset-values-or-scalar"
				| ChoiceProjection = "scalar",
			stateOverrides?: Parameters<FormEngineAsyncEvaluator>[3],
		) => {
			if (this.xpathRuntime === undefined) {
				throw new Error("The browser XPath runtime is unavailable.");
			}
			const result = await this.xpathRuntime.request(
				{
					entryKey,
					revision,
					profile: "form",
					source,
					instances: engine.workerInstances(path, world, stateOverrides),
					dayNumberEpoch: engine.dayNumberEpoch,
					...(recordWorkerReadings &&
						engine.tracksWorkerHistory && {
							observeVolatile: true,
						}),
					resultMode,
				},
				{ signal },
			);
			if (
				generation !== this.lifecycleGeneration ||
				entryKey !== this.currentEntryKey ||
				revision !== this.runtimeRevision
			) {
				throw new Error("The XPath evaluation revision was retired.");
			}
			// Blur checks, saved-form descriptions and editor refreshes run in
			// their own worker world. Only actions replayed by the device can
			// change which blank properties a later calculation sees. Keep reads
			// even when an ambiguous custom warning falls back to standard text.
			if (recordWorkerReadings) {
				engine.recordCaseBlanks(result.newCaseBlanks);
				engine.recordWorkerReading(path, source, result.observations);
			}
			if (!result.ok) throw workerFailureError(result);
			if (result.choices !== undefined) return result.choices;
			if (
				resultMode === "nodeset-values-or-scalar" &&
				result.nodesetValues !== undefined
			) {
				return {
					kind: "nodeset-values" as const,
					values: result.nodesetValues,
				};
			}
			return deserializeXPathWorkerValue(result.value);
		};
		return evaluate as FormEngineAsyncEvaluator;
	}

	/** Reconcile raw input writes before every successor operation. A blur,
	 * validation, repeat click, or submit is allowed to supersede an older
	 * worker revision, but it must inherit and settle the values that revision
	 * was responsible for. */
	private async reconcilePendingValuePaths(
		revision: number,
		generation: number,
		signal: AbortSignal,
	): Promise<void> {
		if (this.pendingValuePaths.size === 0) return;
		const engine = this.engine;
		const entryKey = this.currentEntryKey;
		if (engine === undefined || entryKey === undefined) return;
		const changedPaths = [...this.pendingValuePaths];
		// Promote this revision only when a live count actually inserts rows.
		// Ordinary answer evaluation remains supersedable; insertion/defaults
		// must finish together before another action can address those rows.
		let inserting = false;
		try {
			await engine.settleValueChangesAsync(
				changedPaths,
				this.evaluatorFor(engine, entryKey, revision, generation, signal, true),
				() => {
					if (inserting) return;
					inserting = true;
					this.atomicRevisionsPending += 1;
					this.publishEntryState();
				},
				true,
			);
			await this.initializePendingSectionRows(
				engine,
				entryKey,
				revision,
				generation,
				signal,
			);
		} finally {
			if (inserting) {
				this.atomicRevisionsPending -= 1;
				this.publishEntryState();
			}
		}
		if (
			engine !== this.engine ||
			entryKey !== this.currentEntryKey ||
			generation !== this.lifecycleGeneration ||
			revision !== this.runtimeRevision
		) {
			throw new Error("The XPath evaluation revision was retired.");
		}
		for (const path of changedPaths) {
			if (!engine.hasStagedValue(path)) this.pendingValuePaths.delete(path);
		}
		this.syncAllPathsSelectively();
	}

	private async initializePendingSectionRows(
		engine: FormEngine,
		entryKey: string,
		revision: number,
		generation: number,
		signal: AbortSignal,
	): Promise<void> {
		if (
			engine !== this.engine ||
			entryKey !== this.currentEntryKey ||
			generation !== this.lifecycleGeneration ||
			revision !== this.runtimeRevision
		)
			return;
		const sectionUuid = engine.currentSectionUuid();
		if (sectionUuid && engine.hasPendingSectionInitialization()) {
			// Input changes may reveal a not-yet-created repeat on this page.
			// Its insertion is indivisible, just like an explicit Add operation.
			this.atomicRevisionsPending += 1;
			this.publishEntryState();
			try {
				engine.recordWorkerAction({
					kind: "section-opened",
					section: sectionUuid,
				});
				await engine.enterSectionAsync(
					sectionUuid,
					this.evaluatorFor(
						engine,
						entryKey,
						revision,
						generation,
						signal,
						true,
					),
				);
			} finally {
				this.atomicRevisionsPending -= 1;
				this.publishEntryState();
			}
		}
	}

	private executeAsyncRevision<T>(
		operation: EngineFaultOperation,
		formUuid: Uuid,
		run: (
			revision: number,
			generation: number,
			signal: AbortSignal,
		) => Promise<T>,
		fallback: T,
		waitFor: Promise<void> = Promise.resolve(),
		prepare?: () => void,
	): Promise<T> {
		const revision = ++this.runtimeRevision;
		const generation = this.lifecycleGeneration;
		this.currentAbort?.abort();
		const controller = new AbortController();
		this.currentAbort = controller;
		this.settling = true;
		this.publishEntryState();
		return waitFor
			.catch(() => undefined)
			.then(async () => {
				if (
					generation !== this.lifecycleGeneration ||
					revision !== this.runtimeRevision
				) {
					return fallback;
				}
				try {
					prepare?.();
					await this.reconcilePendingValuePaths(
						revision,
						generation,
						controller.signal,
					);
					return await run(revision, generation, controller.signal);
				} catch (error) {
					if (
						generation === this.lifecycleGeneration &&
						revision === this.runtimeRevision
					) {
						this.recordRuntimeFault(operation, formUuid, error);
					}
					return fallback;
				} finally {
					if (
						generation === this.lifecycleGeneration &&
						revision === this.runtimeRevision
					) {
						this.settling = false;
						this.currentAbort = undefined;
						this.publishEntryState();
					}
				}
			});
	}

	private runAsyncRevision<T>(
		operation: EngineFaultOperation,
		formUuid: Uuid,
		run: (
			revision: number,
			generation: number,
			signal: AbortSignal,
		) => Promise<T>,
		fallback: T,
		options: { readonly atomic?: boolean; readonly prepare?: () => void } = {},
	): Promise<T> {
		if (this.caseDatabaseWait() !== undefined) return Promise.resolve(fallback);
		const deferReservation =
			this.atomicRevisionsPending > 0 ||
			this.engine?.tracksWorkerHistory === true;
		const scheduledGeneration = this.lifecycleGeneration;
		if (options.atomic) {
			this.atomicRevisionsPending += 1;
			this.publishEntryState();
		}
		const previous = this.pendingWork.catch(() => undefined);
		const task = deferReservation
			? previous.then(() => {
					if (scheduledGeneration !== this.lifecycleGeneration) return fallback;
					return this.executeAsyncRevision(
						operation,
						formUuid,
						run,
						fallback,
						undefined,
						options.prepare,
					);
				})
			: this.executeAsyncRevision(
					operation,
					formUuid,
					run,
					fallback,
					previous,
					options.prepare,
				);
		const settled = task.finally(() => {
			if (options.atomic) {
				this.atomicRevisionsPending -= 1;
				this.publishEntryState();
			}
		});
		this.pendingWork = settled.then(
			() => undefined,
			() => undefined,
		);
		return settled;
	}

	/** Wait for the controller-owned queue. The optional identity fence makes a
	 * submit refuse when navigation rotated the entry while it waited. */
	async awaitSettled(entryKey?: string): Promise<boolean> {
		/* A document publication can schedule a rebuild and then, from a later
		 * subscriber in the same publication, append reconciliation behind it.
		 * Await until the queue identity itself is stable; awaiting only the
		 * promise captured on entry can return while that later revision is active. */
		for (;;) {
			const pending = this.pendingWork;
			const rebuild = this.pendingRebuildWork;
			await Promise.all([pending, rebuild]);
			if (pending === this.pendingWork && rebuild === this.pendingRebuildWork)
				break;
		}
		return (
			this.runtimeFault === undefined &&
			this.formRefusal === undefined &&
			!this.settling &&
			(entryKey === undefined || entryKey === this.currentEntryKey)
		);
	}

	/** Freeze the entry the Android save used. Context belongs to its original
	 * restore, while a later mutation still uses current write authorization.
	 * A completed save freezes the entry Submit's whole-form pass found valid
	 * and changes no answer, so that pass stays current through the freeze's
	 * own revision: the submission it precedes still stands on it. */
	async snapshotAndroidSave(
		entryKey: string,
		...save:
			| readonly [kind: "incomplete"]
			| readonly [kind: "completed", validation?: EngineValidationCompletion]
	) {
		const [kind, validation] = save;
		if (validation !== undefined && !this.isValidationCurrent(validation))
			return;
		if (!(await this.awaitSettled(entryKey)) || !this.entryReady) return;
		const engine = this.engine;
		const formUuid = this.activeFormUuid;
		if (!engine || !formUuid) return;
		const freeze = async (
			evaluate?: FormEngineAsyncEvaluator,
			evaluateWithHistory?: FormEngineAsyncEvaluator,
		) => {
			if (this.currentEntryKey !== entryKey || this.engine !== engine) return;
			if (kind === "incomplete") {
				// Android saves the displayed widget values before writing the
				// incomplete instance, without enforcing required answers.
				if (evaluate) {
					engine.recordWorkerAction({ kind: "screen-answers-saved" });
					await engine.saveScreenAnswersAsync(evaluateWithHistory ?? evaluate);
				} else engine.saveScreenAnswers();
			}
			const descriptor = await engine.savedFormDescriptor(evaluate);
			if (this.currentEntryKey !== entryKey || this.engine !== engine) return;
			const documentState = this.reconciledDocumentState;
			if (!documentState || this.docStore?.getState().doc !== documentState)
				return;
			if (kind === "incomplete") this.syncAllPathsSelectively();
			return {
				descriptor,
				documentState,
				checkpoint: engine.entryCheckpoint(),
				caseDatabase: this.previewCaseDatabaseSnapshot,
				caseData: this.activeCaseData,
				searchAnswers: this.searchAnswersFor(formUuid),
				entrySession: this.sessionFor(formUuid),
			};
		};
		if (!this.xpathRuntime) return freeze();
		const fence =
			validation === undefined
				? undefined
				: this.validationCompletions.get(validation);
		return this.runAsyncRevision(
			"validation",
			formUuid,
			async (revision, generation, signal) => {
				const frozen = await freeze(
					this.evaluatorFor(engine, entryKey, revision, generation, signal),
					this.evaluatorFor(
						engine,
						entryKey,
						revision,
						generation,
						signal,
						true,
					),
				);
				/* The pass carries over only when this freeze is the one revision
				 * since it and left the runtime as the pass saw it. */
				if (
					frozen !== undefined &&
					validation !== undefined &&
					fence !== undefined &&
					this.validationCompletions.get(validation) === fence &&
					fence.revision + 1 === revision &&
					revision === this.runtimeRevision &&
					fence.runtimeState === this.store.getState() &&
					this.validationScopeIsCurrent(fence)
				)
					this.validationCompletions.set(validation, { ...fence, revision });
				return frozen;
			},
			undefined,
			{ atomic: true },
		);
	}

	/** Form-level repeat ownership subscriber. The engine stays UI-agnostic;
	 * FormScreen binds this event to the attachment coordinator. */
	subscribeRepeatCompaction(
		listener: (event: RepeatCompactionEvent) => void,
	): () => void {
		this.repeatCompactionListeners.add(listener);
		return () => this.repeatCompactionListeners.delete(listener);
	}

	/** Form-level authored-path ownership subscriber. Stable field UUIDs make
	 * this independent of which capture controls are currently mounted. */
	subscribeAuthoredCapturePathMigration(
		listener: (event: AuthoredCapturePathMigrationEvent) => void,
	): () => void {
		this.authoredCapturePathMigrationListeners.add(listener);
		return () => this.authoredCapturePathMigrationListeners.delete(listener);
	}

	private publishAuthoredCapturePathMigration(
		moves: AuthoredCapturePathMigrationEvent["moves"],
	): void {
		if (this.currentEntryKey === undefined || moves.length === 0) return;
		const event = { entryKey: this.currentEntryKey, moves };
		for (const listener of this.authoredCapturePathMigrationListeners) {
			listener(event);
		}
	}

	/** Connect to the doc store. Called by SyncBridge when the provider mounts. */
	setDocStore(docStore: BlueprintDocStore | null): void {
		this.docStore = docStore ?? undefined;
		if (docStore === null) this.reconciledDocumentState = undefined;
	}

	/**
	 * Install the resolved preview identity. A materially different
	 * identity starts any active entry anew (a new entry key, no answer
	 * kept), so every computed value agrees on one evaluation world —
	 * identity is engine-lifetime state, not an incremental input, and never
	 * takes the same-entry rebuild (`rebuildActiveForm`). A
	 * re-derived-but-identical identity (session refetches mint new object
	 * references) is a no-op, so entered preview values survive it.
	 *
	 * Replacing an identity discards: a sign-out or a different worker is a
	 * different evaluation world, and restoring would leak one worker's
	 * entries into another's session. A first identity is no exception:
	 * the engine provider and the standalone harnesses install the session
	 * through `installSessionIdentity`, which holds each entry until the
	 * worker arrives, so a first identity finds no live entry there; on a
	 * controller that never installs one, the answers its entries took with
	 * no worker are not the arriving worker's.
	 */
	setPreviewIdentity(identity: ResolvedPreviewIdentity | null): void {
		if (samePreviewIdentity(this.previewIdentity, identity)) {
			this.previewIdentity = identity;
			return;
		}
		this.previewIdentity = identity;
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) {
			/* An entry refused as it opened read the previous worker's session:
			 * this worker's can hold what it lacked, so it opens again, as a new
			 * entry. One refused at its links stays: its form is saved. */
			if (this.formRefusal !== undefined) {
				this.reopenRefusedEntry();
				return;
			}
			/* A rebuild waiting for lookup data resumes the same entry with its
			 * answers, which belong to the previous worker: this one starts
			 * anew. */
			const wait = this.lookupWait;
			if (wait?.resume !== undefined)
				this.lookupWait = { formUuid: wait.formUuid };
			return;
		}
		// A different worker (or sign-out) is a new answer world, not a
		// same-entry rebuild. Rotate the capture namespace with it.
		if (this.xpathRuntime) {
			this.activateFormAsync(formUuid, this.activeCaseData).catch(
				() => undefined,
			);
		} else this.activateForm(formUuid, this.activeCaseData);
	}

	/**
	 * Install the device Preview runs on. A change of platform is a new
	 * evaluation world, as a change of worker is: the active entry restarts
	 * (the running navigation is reset by the platform change itself). A
	 * change of the device's language comes with the worker language, whose
	 * install rebuilds the same entry with every touched answer kept
	 * (`setPresentationLanguage`), so the device is only stored here; the
	 * running shell installs the device before the language.
	 */
	setPreviewDevice(device: PreviewDevice): void {
		const previous = this.previewDevice;
		if (previous !== undefined && samePreviewDevice(previous, device)) return;
		const played = previous ?? this.previewDeviceOrDefault();
		this.previewDevice = device;
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return;
		if (played.platform !== device.platform) {
			if (this.xpathRuntime) {
				this.activateFormAsync(formUuid, this.activeCaseData).catch(
					() => undefined,
				);
			} else this.activateForm(formUuid, this.activeCaseData);
			return;
		}
		/* An entry begun on this controller's own install id, before the
		 * shell installed the session's device, rebuilds in place so its
		 * `deviceid` agrees with every request the session sends. Only a
		 * `deviceid` that differs counts: Web Apps' never names the install. */
		if (
			previewDeviceContext(played).deviceid !==
			previewDeviceContext(device).deviceid
		) {
			if (this.xpathRuntime) {
				this.rebuildActiveFormAsync(formUuid, this.activeCaseData).catch(
					() => undefined,
				);
			} else this.rebuildActiveForm(formUuid, this.activeCaseData);
		}
	}

	/** The device an entry runs on: the installed one, else the platform
	 *  the document previews on by default, with this controller's own
	 *  install id. */
	private previewDeviceOrDefault(state?: BlueprintDoc): PreviewDevice {
		if (this.previewDevice !== undefined) return this.previewDevice;
		const doc = state ?? this.docStore?.getState().doc;
		return {
			...defaultPreviewDevice(doc, this.presentationLanguage),
			androidDeviceId: this.defaultAndroidDeviceId,
		};
	}

	/** The install id of a controller no shell has given a device. */
	private readonly defaultAndroidDeviceId = uuidv4();

	/** The rules of the platform the controller's entries play, for the
	 *  worker requests it makes outside a form engine (Search screen checks
	 *  and after-submit links). */
	private previewRules(): PreviewPlatformRules {
		const doc = this.docStore?.getState().doc;
		const platform =
			this.previewDevice?.platform ??
			effectivePreviewPlatform(
				doc === undefined ? PLATFORMS : declaredPlatforms(doc),
				undefined,
			);
		return previewPlatformRules(platform);
	}

	/**
	 * Install whether the session is still waiting for its worker: the
	 * signed-in member's session has not resolved, so the session is not yet
	 * the worker's (`identity.ts::awaitsPreviewIdentity`). While it waits no
	 * entry opens, since a form that reads a worker key would read it against
	 * a session holding none and show the refusal a device shows for a worker
	 * who lacks it. A requested entry is held, as one waiting for the
	 * device's cases is, and opens once the worker arrives; an entry already
	 * open ends with the session it read, and opens again the same way.
	 */
	setPreviewIdentityPending(pending: boolean): void {
		if (this.previewIdentityPending === pending) return;
		this.previewIdentityPending = pending;
		if (pending) {
			const refusal = this.formRefusal;
			if (refusal?.kind === "data" && refusal.stage === "links") return;
			this.clearLookupWait();
			this.clearRefusal();
			this.runtimeFault = undefined;
			this.clearActiveForm();
			this.publishEntryState();
			return;
		}
		const requested = this.requestedActivation;
		if (
			requested === undefined ||
			this.engine !== undefined ||
			this.formRefusal !== undefined ||
			this.lookupWait !== undefined
		)
			return;
		if (this.xpathRuntime) {
			this.activateFormAsync(
				requested.formUuid,
				requested.caseData,
				requested.caseDatabase,
				requested.searchAnswers,
				requested.session,
			).catch(() => undefined);
		} else
			this.activateForm(
				requested.formUuid,
				requested.caseData,
				requested.caseDatabase,
				requested.searchAnswers,
				requested.session,
			);
	}

	/**
	 * Install the signed-in member's session as the running app's: their
	 * resolved identity, or `null` while their session has not resolved, when
	 * the session is still waiting for its worker and every entry is held
	 * (`setPreviewIdentityPending`). The order keeps an entry from opening
	 * against a session that is not the worker's: a session that stops
	 * resolving holds the entry before the identity goes, and an arriving one
	 * installs the identity before the held entry opens. The engine provider
	 * and the standalone field harnesses install their session here.
	 */
	installSessionIdentity(identity: ResolvedPreviewIdentity | null): void {
		if (identity === null) {
			this.setPreviewIdentityPending(true);
			this.setPreviewIdentity(null);
			return;
		}
		this.setPreviewIdentity(identity);
		this.setPreviewIdentityPending(false);
	}

	/** Suspend form execution while a selected persona cannot be resolved. */
	setPreviewIdentityBlocked(blocked: boolean): void {
		if (this.previewIdentityBlocked === blocked) return;
		this.previewIdentityBlocked = blocked;
		if (blocked) this.deactivate();
	}

	/**
	 * Install the builder session's lookup fixture snapshot. See the
	 * field's contract: capture-at-activation, first-arrival rebuild
	 * only. A `null` install (Project scope reset) never tears an active
	 * engine down here — the reset boundary deactivates separately.
	 */
	setLookupData(
		data: PreviewLookupData | null,
		/** The tables the snapshot was read for, sorted as the document's
		 * reference extractor lists them; omitted, a waiting entry keeps
		 * waiting for a later snapshot rather than calling a table missing. */
		requestedTableIds?: readonly string[],
	): void {
		const previousData = this.lookupData;
		this.lookupData = data;
		this.lookupRequestedTableIds =
			data === null ? undefined : requestedTableIds;
		if (data !== null) this.lookupLoadFailed = false;
		if (this.lookupWait !== undefined) {
			this.resumeLookupWait();
			return;
		}
		const protectedPrevious =
			previousData?.definitions.some(
				(table) =>
					table.workerAccess === "assigned" ||
					requiresLookupProjection(table.hq),
			) ?? false;
		if (data === null) {
			// A private worker projection must leave the active execution world
			// as soon as its authority changes. Rebuilding checkpoints answers
			// and enters the normal lookup wait before constructing a new engine.
			if (protectedPrevious && this.engine && this.activeFormUuid) {
				if (this.xpathRuntime)
					this.rebuildActiveFormAsync(
						this.activeFormUuid,
						this.activeCaseData,
					).catch(() => undefined);
				else this.rebuildActiveForm(this.activeFormUuid, this.activeCaseData);
			}
			return;
		}
		/* Rows added to a table the entry found empty at open: open it again.
		 * A new snapshot cannot give the device places, chosen cases or search
		 * answers, so no other refusal reopens here. */
		const refusal = this.formRefusal;
		if (
			refusal?.kind === "data" &&
			refusal.stage === "form" &&
			data !== previousData &&
			(previewDataRefusalReadsTable(refusal.reason, previousData) ||
				previewDataRefusalReadsTable(refusal.reason, data))
		) {
			this.reopenRefusedEntry();
			return;
		}
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined || this.engine === undefined) return;
		/* Rebuild only when the active engine's CAPTURED snapshot fails to
		 * cover the form's carriers — the cold-load first arrival and the
		 * valid mid-session rebind to a table/column the capture predates.
		 * A covered engine keeps its capture (per-form-session choice
		 * stability); touched values restore through the shared snapshot
		 * contract. */
		if (this.engine.lookupDataCoversForm() && !protectedPrevious) return;
		if (this.xpathRuntime) {
			this.rebuildActiveFormAsync(formUuid, this.activeCaseData).catch(
				() => undefined,
			);
		} else this.rebuildActiveForm(formUuid, this.activeCaseData);
	}

	/** The session's lookup load failed, or a retry is reading it again. A
	 * waiting entry shows the failure, with a retry, until a snapshot arrives. */
	setLookupLoadFailed(failed: boolean): void {
		if (this.lookupLoadFailed === failed) return;
		this.lookupLoadFailed = failed;
		this.publishEntryState();
	}

	/** The worker's device cases as the menus read them: the provider's ready
	 * snapshot, or `null` while none is ready. A post-submit entry's patched
	 * world belongs to that entry, not to the menus. */
	get deviceCaseDatabase(): CaseDatabaseSnapshot | null {
		return this.caseDatabaseSnapshot;
	}

	/** Where the device's cases stand: not needed, loading, ready, or a load
	 * that failed and waits for {@link retryDeviceCaseDatabase}. */
	get deviceCaseDatabaseLoad(): "idle" | "loading" | "ready" | "error" {
		const state = this.caseDatabaseState;
		return state.required ? state.status : "idle";
	}

	/** The provider's reload of the device's cases, installed by
	 * `useCaseDatabaseSnapshot.tsx::PreviewCaseDatabaseProvider`. */
	setDeviceCaseDatabaseReload(reload: (() => Promise<void>) | undefined): void {
		this.caseDatabaseReload = reload;
	}

	/** Read the device's cases again after a failed load. */
	retryDeviceCaseDatabase(): Promise<void> {
		return this.caseDatabaseReload?.() ?? Promise.resolve();
	}

	/** Observe {@link deviceCaseDatabase} and {@link deviceCaseDatabaseLoad};
	 * returns the unsubscribe. */
	readonly subscribeDeviceCaseDatabase = (
		listener: () => void,
	): (() => void) => {
		this.caseDatabaseListeners.add(listener);
		return () => {
			this.caseDatabaseListeners.delete(listener);
		};
	};

	/** Reconcile the device-case resource state after commit. A required form never runs
	 * against a guessed empty casedb: its activation request waits here until a
	 * real snapshot arrives. Snapshot identity remains the material-version
	 * signal for same-entry rebuilds. */
	setCaseDatabaseState(state: CaseDatabaseControllerState): void {
		const previous = this.caseDatabaseState;
		let unchanged = !previous.required && !state.required;
		if (previous.required && state.required) {
			unchanged =
				previous.status === state.status &&
				(previous.status !== "ready" ||
					(state.status === "ready" && previous.snapshot === state.snapshot));
		}
		if (unchanged) return;

		this.caseDatabaseState = state;
		this.caseDatabaseGate = state;
		this.caseDatabaseSnapshot =
			state.required && state.status === "ready" ? state.snapshot : null;
		for (const listener of this.caseDatabaseListeners) listener();
		/* A direct post-submit form link carries the submitting entry's patched
		 * local-device snapshot. Provider refreshes still update the base snapshot
		 * for the next ordinary entry, but cannot replace or clear this entry's
		 * explicit world (notably after closing its carried case). */
		if (this.requestedActivation?.caseDatabase !== undefined) {
			this.publishEntryState();
			return;
		}

		if (state.required && state.status !== "ready") {
			// A resource refresh suspends this entry; it does not start a new task.
			// Keep its captured world and answers until the authoritative snapshot
			// returns. Submission and new input remain gated by caseDatabaseWait.
			// Identity, Project, navigation and access revocation deactivate separately.
			this.publishEntryState();
			return;
		}

		const requested = this.requestedActivation;
		if (requested === undefined) {
			this.publishEntryState();
			return;
		}
		if (
			this.activeFormUuid === requested.formUuid &&
			this.engine !== undefined
		) {
			if (this.mountedCaseDatabaseSnapshot === this.caseDatabaseSnapshot) {
				this.publishEntryState();
				return;
			}
			if (this.xpathRuntime) {
				this.rebuildActiveFormAsync(
					requested.formUuid,
					requested.caseData,
				).catch(() => undefined);
			} else this.rebuildActiveForm(requested.formUuid, requested.caseData);
			return;
		}
		if (this.xpathRuntime) {
			this.activateFormAsync(
				requested.formUuid,
				requested.caseData,
				requested.caseDatabase,
				requested.searchAnswers,
				requested.session,
			).catch(() => undefined);
		} else {
			this.activateForm(
				requested.formUuid,
				requested.caseData,
				requested.caseDatabase,
				requested.searchAnswers,
				requested.session,
			);
		}
	}

	/**
	 * Install the selected worker-content language. A live form rebuilds in the
	 * same entry so dynamic prose, option labels, and validation messages use
	 * the same projection as the rendered field without rotating attachments or
	 * discarding touched answers.
	 */
	setPresentationLanguage(language: LanguageTag | null): void {
		if (this.presentationLanguage === language) return;
		this.presentationLanguage = language;
		const formUuid = this.activeFormUuid;
		if (formUuid !== undefined) {
			if (this.xpathRuntime) {
				this.rebuildActiveFormAsync(formUuid, this.activeCaseData, true).catch(
					() => undefined,
				);
			} else this.rebuildActiveForm(formUuid, this.activeCaseData, true);
		}
	}

	// ── Lifecycle ────────────────────────────────────────────────────

	/**
	 * Activate the engine for a specific form. Builds the computation engine,
	 * UUID↔path maps, initial runtime state, and per-field subscriptions.
	 *
	 * The form is identified by UUID — the controller resolves the owning
	 * module internally via `findModuleForForm` so callers never have to
	 * thread positional indices through React state.
	 */
	activateForm(
		formUuid: Uuid,
		caseData?: CaseDataByType,
		caseDatabase?: CaseDatabaseSnapshot,
		searchAnswers?: ReadonlyMap<string, string>,
		session?: EntrySessionInput,
	): void {
		if (this.previewIdentityBlocked) {
			this.deactivate();
			return;
		}
		if (this.linksEnded(formUuid)) return;
		this.requestedActivation = {
			formUuid,
			caseData,
			caseDatabase,
			searchAnswers,
			session: session ?? this.sessionFor(formUuid),
		};
		// A new entry: nothing of a waiting rebuild's entry carries into it.
		this.clearLookupWait();
		this.runtimeFault = undefined;
		this.clearRefusal();
		if (
			this.previewIdentityPending ||
			(caseDatabase === undefined &&
				this.caseDatabaseGate.required &&
				this.caseDatabaseGate.status !== "ready")
		) {
			this.clearActiveForm();
			this.publishEntryState();
			return;
		}
		this.contain("activate", formUuid, undefined, () => {
			this.mountForm(
				formUuid,
				caseData,
				this.sessionFor(formUuid)?.openedEntryKey ?? uuidv4(),
				caseDatabase,
				this.resumeOptions(formUuid),
			);
		});
	}

	/** Production activation path. The entry is not published as runnable until
	 * its worker has materialized repeat topology, defaults, and the initial
	 * cascade for one fenced revision. */
	async activateFormAsync(
		formUuid: Uuid,
		caseData?: CaseDataByType,
		caseDatabase?: CaseDatabaseSnapshot,
		searchAnswers?: ReadonlyMap<string, string>,
		session?: EntrySessionInput,
	): Promise<boolean> {
		if (this.xpathRuntime === undefined) {
			this.activateForm(
				formUuid,
				caseData,
				caseDatabase,
				searchAnswers,
				session,
			);
			return this.engine !== undefined;
		}
		if (this.previewIdentityBlocked) {
			this.deactivate();
			return false;
		}
		if (this.linksEnded(formUuid)) return false;
		this.requestedActivation = {
			formUuid,
			caseData,
			caseDatabase,
			searchAnswers,
			session: session ?? this.sessionFor(formUuid),
		};
		// A new entry: nothing of a waiting rebuild's entry carries into it.
		this.clearLookupWait();
		this.runtimeFault = undefined;
		this.clearRefusal();
		if (
			this.previewIdentityPending ||
			(caseDatabase === undefined &&
				this.caseDatabaseGate.required &&
				this.caseDatabaseGate.status !== "ready")
		) {
			this.clearActiveForm();
			this.publishEntryState();
			return false;
		}
		return this.mountFormAsync(
			formUuid,
			caseData,
			this.sessionFor(formUuid)?.openedEntryKey ?? uuidv4(),
			this.resumeOptions(formUuid),
			caseDatabase,
		);
	}

	async rebuildActiveFormAsync(
		formUuid: Uuid,
		caseData?: CaseDataByType,
		preserveAllValues = false,
		session?: EntrySessionInput,
	): Promise<boolean> {
		this.updateEntrySessionInput(formUuid, session);
		if (this.deferCaseDatabaseRebuild(formUuid, caseData)) return false;
		if (this.xpathRuntime === undefined) {
			this.rebuildActiveForm(formUuid, caseData, preserveAllValues);
			return this.engine !== undefined;
		}
		const previousEntryKey = this.currentEntryKey;
		const task = this.pendingRebuildWork.then(async () => {
			// A language rebuild and cold context may arrive in one publication.
			// Keep their order, and snapshot only a fully settled answer world.
			for (;;) {
				const pending = this.pendingWork;
				await pending;
				if (pending === this.pendingWork) break;
			}
			if (
				previousEntryKey !== this.currentEntryKey ||
				this.activeFormUuid !== formUuid
			)
				return false;
			// A refresh can start while this rebuild waits behind an answer revision.
			// Keep the old entry; the ready snapshot will use the latest requested
			// preloads instead of letting an older queued call overwrite them.
			if (this.caseDatabaseWait() !== undefined) return false;
			const checkpoint = this.engine?.entryCheckpoint();
			return this.mountFormAsync(
				formUuid,
				caseData,
				previousEntryKey ?? uuidv4(),
				checkpoint ? { checkpoint, preserveAllValues } : undefined,
				this.caseDatabaseOverrideFor(formUuid),
			);
		});
		this.pendingRebuildWork = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	}

	private async mountFormAsync(
		formUuid: Uuid,
		caseData: CaseDataByType | undefined,
		entryKey: string,
		restore?: {
			readonly checkpoint: ReturnType<FormEngine["entryCheckpoint"]>;
			readonly preserveAllValues: boolean;
		},
		caseDatabaseOverride?: CaseDatabaseSnapshot,
	): Promise<boolean> {
		const work = this.initializeFormAsync(
			formUuid,
			caseData,
			entryKey,
			restore,
			caseDatabaseOverride,
		);
		// Initialization runs synchronously through scope retirement before its
		// first await. An exceptional prepare/reconcile path must clear its own
		// retained presentation, never a newer activation's answer world.
		const generation = this.lifecycleGeneration;
		try {
			return await work;
		} catch (error) {
			if (generation === this.lifecycleGeneration)
				this.recordRuntimeFault("activate", formUuid, error);
			return false;
		}
	}

	private async initializeFormAsync(
		formUuid: Uuid,
		caseData: CaseDataByType | undefined,
		entryKey: string,
		restore?: {
			readonly checkpoint: ReturnType<FormEngine["entryCheckpoint"]>;
			readonly preserveAllValues: boolean;
		},
		caseDatabaseOverride?: CaseDatabaseSnapshot,
	): Promise<boolean> {
		this.clearActiveForm(
			restore !== undefined &&
				(this.entryReady || this.rebuilding) &&
				this.activeFormUuid === formUuid &&
				this.currentEntryKey === entryKey,
		);
		if (this.previewIdentityBlocked || !this.docStore) {
			this.clearActiveForm();
			this.publishEntryState();
			return false;
		}
		/* Async initialization deliberately yields to the browser while the XPath
		 * worker settles defaults and relevance. Watch the WHOLE document during
		 * that gap: the field-specific subscriptions cannot be installed until the
		 * engine has a tree, and building them later from this captured state would
		 * otherwise miss an edit that landed while `initializeAsync` was awaiting.
		 * Once the first revision settles, reconcile the missed document delta before
		 * publishing it. The ordinary subscriptions cover the tiny hand-off after
		 * this temporary watch is removed. */
		const docStore = this.docStore;
		const state = docStore.getState().doc;
		/* The store's case-write watermark can move in a publication that
		 * leaves the document the same object (a command that writes what the
		 * document already holds), so the watch follows the watermark too. */
		const caseWriteRevision = docStore.getState().caseWriteProjectionRevision;
		const caseWritesMovedSinceActivation = (): boolean =>
			docStore.getState().caseWriteProjectionRevision !== caseWriteRevision;
		let documentChangedDuringActivation = false;
		let watchingActivation = true;
		const unsubscribeActivation = docStore.subscribe((current) => {
			/* Zustand iterates a live listener Set. A subscription installed from
			 * inside another listener can receive the publication already being
			 * dispatched; that publication holds exactly the captured `state`, not
			 * a later edit, and must not trigger an endless rebuild loop. A write
			 * of the store's flags alone leaves both as they are. */
			if (
				current.doc !== state ||
				current.caseWriteProjectionRevision !== caseWriteRevision
			)
				documentChangedDuringActivation = true;
		});
		const stopWatchingActivation = (): void => {
			if (!watchingActivation) return;
			watchingActivation = false;
			unsubscribeActivation();
			this.unsubscribers = this.unsubscribers.filter(
				(unsubscribe) => unsubscribe !== stopWatchingActivation,
			);
		};
		// Preparation can also fail before the first worker revision. Scope
		// retirement owns this temporary subscription on every failure path.
		this.unsubscribers.push(stopWatchingActivation);
		const moduleUuid = findModuleForForm(state, formUuid);
		const input = buildEngineInput(state, formUuid, this.presentationLanguage);
		if (
			!state.forms[formUuid] ||
			moduleUuid === undefined ||
			input === undefined
		) {
			stopWatchingActivation();
			this.clearActiveForm();
			this.publishEntryState();
			return false;
		}
		if (
			this.awaitsLookupCoverage(
				state,
				formUuid,
				restore === undefined
					? undefined
					: { entryKey, caseData, restore, caseDatabaseOverride },
			)
		) {
			stopWatchingActivation();
			return false;
		}
		this.activeFormUuid = formUuid;
		this.activeCaseData = caseData;
		this.currentEntryKey = entryKey;
		const caseDatabase = caseDatabaseOverride ?? this.caseDatabaseSnapshot;
		const searchAnswers = this.searchAnswersFor(formUuid);
		const session = this.mountEntrySession(
			state,
			formUuid,
			entryKey,
			caseDatabase,
		);
		const engine = new FormEngine(
			caseDatabase && session
				? {
						...input,
						openingAssignments: openingCaseAssignments(
							state,
							formUuid,
							session.reachedCaseIds,
							caseDatabase,
						),
					}
				: input,
			input.entryRecordType,
			caseData,
			this.sessionFor(formUuid)?.openingIdentity ?? this.previewIdentity,
			this.sessionFor(formUuid)?.openingLookup ?? this.lookupData,
			caseDatabase,
			{
				stagedAsync: true,
				publishedChoices: (path) => {
					// Match useEngineStateAt, including the first repeat row
					// which also has a UUID key for the editor.
					const key = path.includes("[") ? path : this.pathToUuid.get(path);
					return key === undefined
						? undefined
						: this.store.getState()[key]?.choices;
				},
				entryKey,
				trackWorkerHistory:
					(restore === undefined ||
						restore.checkpoint ===
							this.sessionFor(formUuid)?.openingCheckpoint ||
						restore.checkpoint.workerHistory !== undefined) &&
					formNeedsWorkerHistory(state, formUuid),
				restoredEntry: restore,
				...(searchAnswers === undefined ? {} : { searchAnswers }),
				...this.entryRuntimeOptions(session),
			},
		);
		this.engine = engine;
		this.mountedCaseDatabaseSnapshot = caseDatabase;
		let ready: boolean;
		try {
			ready = await this.runAsyncRevision(
				"activate",
				formUuid,
				async (revision, generation, signal) => {
					const evaluator = this.evaluatorFor(
						engine,
						entryKey,
						revision,
						generation,
						signal,
						true,
					);
					if (restore?.checkpoint.workerHistory)
						engine.recordWorkerAction({
							kind: "resumed",
							preserveAllValues: restore.preserveAllValues,
						});
					await engine.initializeAsync(evaluator);
					if (entryKey !== this.currentEntryKey || engine !== this.engine)
						return false;
					const maps = buildPathMaps(engine.getFieldTree(), engine.rootPath);
					this.uuidToPath = maps.uuidToPath;
					this.pathToUuid = maps.pathToUuid;
					this.syncAllToStore();

					if (
						!documentChangedDuringActivation &&
						docStore.getState().doc === state &&
						!caseWritesMovedSinceActivation()
					) {
						this.reconciledDocumentState = state;
						this.entryReady = true;
					}
					return true;
				},
				false,
			);
		} finally {
			stopWatchingActivation();
		}
		if (entryKey !== this.currentEntryKey || engine !== this.engine)
			return false;
		if (!docStore.getState().doc.forms[formUuid]) {
			this.clearActiveForm();
			this.publishEntryState();
			return false;
		}
		const uuids = collectFormUuids(
			formContentUuid(state, formUuid),
			state.fieldOrder,
		);
		this.setupAuthoredPathTopologySubscription(formUuid);
		this.setupPerFieldSubscriptions(uuids);
		this.setupStructuralSubscription(formUuid);
		this.setupRepeatCountNameSubscription(formUuid);
		this.setupMetadataSubscription();
		this.setupUserPropertySubscription();
		this.setupLocalizationSubscription();
		this.setupAsyncReconciliationSubscription(formUuid);
		if (
			documentChangedDuringActivation &&
			entryKey === this.currentEntryKey &&
			engine === this.engine
		) {
			const current = docStore.getState().doc;
			this.reconcileAuthoredTopology(formUuid, current, state);
			const previousUuids = collectFormUuids(
				formContentUuid(state, formUuid),
				state.fieldOrder,
			);
			const currentUuids = collectFormUuids(
				formContentUuid(current, formUuid),
				current.fieldOrder,
			);
			for (const uuid of previousUuids) {
				this.reconcileField(uuid, current.fields[uuid], state.fields[uuid]);
			}
			this.onFieldsRemoved(
				previousUuids.filter((uuid) => !currentUuids.includes(uuid)),
			);
			this.onFieldsAdded(
				currentUuids.filter((uuid) => !previousUuids.includes(uuid)),
			);
			const currentModuleUuid = findModuleForForm(current, formUuid);
			const previousModule = state.modules[moduleUuid];
			const currentModule = currentModuleUuid
				? current.modules[currentModuleUuid]
				: undefined;
			if (
				current.forms[formUuid].type !== state.forms[formUuid].type ||
				currentModule?.caseType !== previousModule?.caseType ||
				(currentModule &&
					previousModule &&
					caseSelectionCardinality(currentModule) !==
						caseSelectionCardinality(previousModule)) ||
				current.userProperties !== state.userProperties
			) {
				// These context changes use the ordinary same-entry healing path.
				// Queue behind this mount rather than restoring an obsolete schema.
				this.rebuildActiveFormAsync(formUuid, this.activeCaseData).catch(
					() => undefined,
				);
			}
			this.reconcileDocumentRuntime(
				formUuid,
				current,
				state,
				caseWritesMovedSinceActivation(),
			);
			for (;;) {
				const pending = this.pendingWork;
				await pending;
				if (pending === this.pendingWork) break;
			}
			if (engine !== this.engine || entryKey !== this.currentEntryKey)
				return false;
			this.entryReady = this.runtimeFault === undefined;
			this.rebuilding = false;
			this.syncAllToStore();
			this.publishEntryState();
			return this.entryReady;
		}
		if (ready && entryKey === this.currentEntryKey && engine === this.engine) {
			this.reconciledDocumentState = state;
		}
		if (this.rebuilding) {
			this.rebuilding = false;
			this.syncAllToStore();
		}
		this.publishEntryState();
		return ready;
	}

	/**
	 * Rebuild the same live entry when context it already runs in changes:
	 * lookup data or case context arriving, the case database, the worker
	 * language, the session's device naming a different install id, or an
	 * edit to the form's type, case type, case selection or worker
	 * properties. The answer world may be
	 * reconstructed, but the upload namespace must not rotate underneath
	 * already staged captures. An identity never takes this path: a different
	 * worker, a first one included, starts the entry anew
	 * (`setPreviewIdentity`).
	 */
	rebuildActiveForm(
		formUuid: Uuid,
		caseData?: CaseDataByType,
		preserveAllValues = false,
	): void {
		if (this.previewIdentityPending) return;
		if (this.deferCaseDatabaseRebuild(formUuid, caseData)) return;
		if (this.runtimeFault?.formUuid === formUuid) return;
		this.runtimeFault = undefined;
		this.clearRefusal();
		this.contain("rebuild", formUuid, undefined, () => {
			const entryKey =
				this.activeFormUuid === formUuid && this.currentEntryKey !== undefined
					? this.currentEntryKey
					: uuidv4();
			const checkpoint = (
				this.retainedPresentation?.engine ?? this.engine
			)?.entryCheckpoint();
			this.mountForm(
				formUuid,
				caseData,
				entryKey,
				this.caseDatabaseOverrideFor(formUuid),
				checkpoint ? { checkpoint, preserveAllValues } : undefined,
			);
		});
	}

	/** A later session input for the same requested entry: the bound case
	 * that settled after activation. The entry key stays, so its minted ids
	 * stay too. */
	private updateEntrySessionInput(
		formUuid: Uuid,
		session: EntrySessionInput | undefined,
	): void {
		if (
			session !== undefined &&
			this.requestedActivation?.formUuid === formUuid
		)
			this.requestedActivation = { ...this.requestedActivation, session };
	}

	private deferCaseDatabaseRebuild(
		formUuid: Uuid,
		caseData?: CaseDataByType,
	): boolean {
		if (this.requestedActivation?.formUuid === formUuid) {
			this.requestedActivation = { ...this.requestedActivation, caseData };
		}
		return this.caseDatabaseWait() !== undefined;
	}

	private mountForm(
		formUuid: Uuid,
		caseData: CaseDataByType | undefined,
		entryKey: string,
		caseDatabaseOverride?: CaseDatabaseSnapshot,
		restoredEntry?: {
			readonly checkpoint: ReturnType<FormEngine["entryCheckpoint"]>;
			readonly preserveAllValues: boolean;
		},
	): void {
		this.clearActiveForm(
			restoredEntry !== undefined &&
				(this.entryReady || this.rebuilding) &&
				this.activeFormUuid === formUuid &&
				this.currentEntryKey === entryKey,
		);
		if (this.previewIdentityBlocked || !this.docStore) {
			this.clearActiveForm();
			this.publishEntryState();
			return;
		}

		const s = this.docStore.getState().doc;
		// Bail out silently if the form no longer exists — the hook uses an
		// effect-based lifecycle so a transient "form deleted during
		// re-render" window is normal; the next effect tick reactivates
		// against the new active form.
		if (!s.forms[formUuid]) {
			this.clearActiveForm();
			this.publishEntryState();
			return;
		}
		const moduleUuid = findModuleForForm(s, formUuid);
		if (!moduleUuid) {
			this.clearActiveForm();
			this.publishEntryState();
			return;
		}

		/* Build the FormEngine input from the doc store */
		const input = buildEngineInput(s, formUuid, this.presentationLanguage);
		if (!input) {
			this.clearActiveForm();
			this.publishEntryState();
			return;
		}
		if (
			this.awaitsLookupCoverage(
				s,
				formUuid,
				restoredEntry === undefined
					? undefined
					: {
							entryKey,
							caseData,
							restore: restoredEntry,
							caseDatabaseOverride,
						},
			)
		)
			return;

		this.activeFormUuid = formUuid;
		this.activeCaseData = caseData;
		// Entry keys come from `uuid`, never `node:crypto` nor the Web
		// Crypto `randomUUID`. This controller runs in the browser, where
		// importing `node:crypto` resolves to a shim whose `randomUUID` is
		// undefined, and where a page served over plain http on a LAN address
		// has no `crypto.randomUUID` either; both throw only at runtime, while
		// typechecking and every node/jsdom test pass. `uuid` draws on
		// `crypto.getRandomValues`, which every browsing context holds.
		this.currentEntryKey = entryKey;

		const caseDatabase = caseDatabaseOverride ?? this.caseDatabaseSnapshot;
		const searchAnswers = this.searchAnswersFor(formUuid);
		const session = this.mountEntrySession(s, formUuid, entryKey, caseDatabase);
		this.engine = new FormEngine(
			caseDatabase && session
				? {
						...input,
						openingAssignments: openingCaseAssignments(
							s,
							formUuid,
							session.reachedCaseIds,
							caseDatabase,
						),
					}
				: input,
			input.entryRecordType,
			caseData,
			this.previewIdentity,
			this.sessionFor(formUuid)?.openingLookup ?? this.lookupData,
			caseDatabase,
			{
				entryKey,
				restoredEntry,
				...(searchAnswers === undefined ? {} : { searchAnswers }),
				...this.entryRuntimeOptions(session),
			},
		);
		this.mountedCaseDatabaseSnapshot = caseDatabase;

		/* Build UUID ↔ path mapping from the engine's walked tree */
		const tree = this.engine.getFieldTree();
		const maps = buildPathMaps(tree, this.engine.rootPath);
		this.uuidToPath = maps.uuidToPath;
		this.pathToUuid = maps.pathToUuid;

		/* Sync initial engine state to the UUID-keyed runtime store */
		this.syncAllToStore();

		/* Set up subscriptions */
		const uuids = collectFormUuids(formContentUuid(s, formUuid), s.fieldOrder);
		this.setupAuthoredPathTopologySubscription(formUuid);
		this.setupPerFieldSubscriptions(uuids);
		this.setupStructuralSubscription(formUuid);
		this.setupRepeatCountNameSubscription(formUuid);
		this.setupMetadataSubscription();
		this.setupUserPropertySubscription();
		this.setupLocalizationSubscription();
		this.setupAsyncReconciliationSubscription(formUuid);
		this.reconciledDocumentState = s;
		this.entryReady = true;
		this.rebuilding = false;
		if (this.retainedPresentation !== undefined) this.syncAllToStore();
		this.publishEntryState();
	}

	private clearActiveForm(retainPublishedPresentation = false): void {
		this.retainedPresentation = retainPublishedPresentation
			? (this.retainedPresentation ??
				(this.engine === undefined
					? undefined
					: this.reconciledDocumentState === undefined
						? undefined
						: {
								engine: this.engine,
								uuidToPath: this.uuidToPath,
								document: this.reconciledDocumentState,
							}))
			: undefined;
		this.rebuilding = this.retainedPresentation !== undefined;
		this.retireRuntimeScope();
		this.entryReady = false;
		this.pendingValuePaths.clear();
		this.pendingDefaultFieldUuids.clear();
		for (const unsub of this.unsubscribers) unsub();
		this.unsubscribers = [];
		this.trackedUuids.clear();
		this.engine = undefined;
		this.reconciledDocumentState = undefined;
		this.caseWriteProjectionDirty = false;
		this.mountedCaseDatabaseSnapshot = undefined;
		this.uuidToPath = new Map();
		this.pathToUuid = new Map();
		this.activeFormUuid = undefined;
		this.activeCaseData = undefined;
		this.activeEntrySession = undefined;
		this.currentEntryKey = undefined;
		if (!this.rebuilding) this.store.setState({}, true);
	}

	submissionLocationFix(entryKey: string): DeviceLocation | undefined {
		return this.currentEntryKey === entryKey
			? this.engine?.submissionLocationFix()
			: undefined;
	}

	/** Clean up all subscriptions and reset state. */
	deactivate(): void {
		this.requestedActivation = undefined;
		this.clearLookupWait();
		this.clearActiveForm();
		this.runtimeFault = undefined;
		this.clearRefusal();
		this.publishEntryState();
	}

	/** Re-arm the provider-owned worker runtime after an effect replay. */
	resume(): void {
		this.xpathRuntime?.resume();
		this.searchXPathRuntime?.resume();
	}

	/**
	 * Re-armable provider cleanup. It clears form subscriptions and terminates
	 * workers, but unlike dispose() it can survive React Strict Mode replay.
	 */
	suspend(): void {
		this.deactivate();
		this.xpathRuntime?.suspend();
		this.searchXPathRuntime?.suspend();
	}

	/** Terminal boundary for non-React owners that will never reuse this object. */
	dispose(): void {
		this.deactivate();
		this.xpathRuntime?.dispose();
		this.searchXPathRuntime?.dispose();
	}

	/**
	 * Evaluate one printed Search screen XPath in the worker, where the
	 * device's Java Pattern engine runs, over the instances it reads
	 * (`emitPreviewSearchPredicate`): the session with the datums chosen so
	 * far, the draft's answers as `search-input:results`, and the lookup
	 * fixtures. `scopeKey` names the module's Search screen, so repeated
	 * submissions reuse one loaded worker and a module switch starts a fresh
	 * one. There is no revision: every request carries its complete input.
	 */
	async evaluateSearchScreenXPath(
		scopeKey: string,
		xpath: SearchScreenXPath,
		signal?: AbortSignal,
	): Promise<XPathValue> {
		if (this.searchXPathRuntime === undefined) {
			throw new Error(
				"The Search screen's XPath runtime is unavailable, so a pattern check cannot be judged here.",
			);
		}
		const result = await this.searchXPathRuntime.request(
			{
				entryKey: `search:${scopeKey}`,
				revision: 0,
				profile: "search",
				source: xpath.source,
				instances: searchScreenWorkerInstances(xpath),
				dayNumberEpoch: this.previewRules().dayNumberEpoch,
			},
			signal === undefined ? {} : { signal },
		);
		if (!result.ok) throw new PreviewXPathRuntimeError(result.error);
		return deserializeXPathWorkerValue(result.value);
	}

	/** This form entry's attachment scope, or `undefined` when no form is
	 *  active. Capture widgets stage against it; submission reconciles it. */
	get entryKey(): string | undefined {
		return this.currentEntryKey;
	}

	/** The mounted entry's session map: what its form read as `session/data`
	 *  and what its after-submit links read once it closes. */
	get entrySession(): EntrySessionData | undefined {
		return this.activeEntrySession;
	}

	/** The form identity paired with `entryKey`, for queued-mutation fencing. */
	get formUuid(): Uuid | undefined {
		return this.activeFormUuid;
	}

	/** The document that names the currently published controls and paths. */
	get presentationDocument(): BlueprintDoc | undefined {
		return this.retainedPresentation?.document ?? this.docStore?.getState().doc;
	}

	/** Author-side check of the settled answer world, separate from native
	 * question validity. Subscribers observe it with the published runtime. */
	choiceAnswerDiagnostic() {
		return this.engine?.choiceAnswerDiagnostic();
	}

	/** Exact worker identity captured by the live engine entry. Attachment
	 * continuations compare this imperative value after every await. */
	get previewIdentitySnapshot(): ResolvedPreviewIdentity | null {
		return this.previewIdentity;
	}

	get previewLookupDataSnapshot(): PreviewLookupData | null {
		return this.engine?.lookupDataSnapshot() ?? null;
	}

	/** Device casedb captured by the active form entry. After submit, callers
	 * patch this snapshot with the committed rows instead of performing a new
	 * restore, which could legitimately omit a just-closed or reassigned case. */
	get previewCaseDatabaseSnapshot(): CaseDatabaseSnapshot {
		return (
			this.mountedCaseDatabaseSnapshot ?? {
				rows: [],
				indices: [],
			}
		);
	}

	/**
	 * End the current answer world and synchronously mount a fresh entry for
	 * the same form, case preload, lookup capture, and preview identity.
	 */
	restartActiveEntry(): string | undefined {
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return undefined;
		return this.contain("rebuild", formUuid, undefined, () => {
			this.mountForm(
				formUuid,
				this.activeCaseData,
				uuidv4(),
				this.caseDatabaseOverrideFor(formUuid),
			);
			return this.currentEntryKey;
		});
	}

	async restartActiveEntryAsync(): Promise<string | undefined> {
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return undefined;
		const entryKey = uuidv4();
		return (await this.mountFormAsync(
			formUuid,
			this.activeCaseData,
			entryKey,
			undefined,
			this.caseDatabaseOverrideFor(formUuid),
		))
			? entryKey
			: undefined;
	}

	// ── Public actions (called by components) ────────────────────────

	/** Set a test-mode value and cascade through the DAG. Resolves the
	 *  uuid to its template path — edit-mode rows have no instance
	 *  dimension. Interactive rows call `setValueAt` with their concrete
	 *  path instead. */
	onValueChange(uuid: string, value: string): void {
		const path = this.uuidToPath.get(uuid);
		if (!path) return;
		this.setValueAt(path, value);
	}

	/** Set a value at a concrete engine path — the interactive renderer's
	 *  entry point, where repeat children carry per-instance indexed paths
	 *  the uuid map can't address. */
	setValueAt(
		path: string,
		value: string,
		choicePositions?: readonly number[],
	): boolean {
		if (this.rebuilding) return false;
		if (
			!this.engine?.workerRelevantPaths().has(path) ||
			this.caseDatabaseWait() !== undefined
		)
			return false;
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return false;
		return this.contain("value-change", formUuid, false, () => {
			const stored = this.engine?.setValue(path, value, { choicePositions });
			if (choicePositions && !stored) return false;
			const affectedPaths = [
				path,
				...(this.engine?.getAffectedPaths(path) ?? []),
			];
			this.syncPathsToStore(affectedPaths);
			return true;
		});
	}

	async openAndroidApp(entryKey: string, path: string, signal: AbortSignal) {
		const engine = this.engine;
		if (
			!engine ||
			!(await this.awaitSettled(entryKey)) ||
			signal.aborted ||
			engine !== this.engine ||
			entryKey !== this.currentEntryKey
		)
			return undefined;
		return engine.openAndroidApp(path);
	}

	androidAppResult(
		entryKey: string,
		path: string,
		signature: string,
		result: AndroidAppReturn,
	) {
		if (
			!this.entryReady ||
			this.rebuilding ||
			this.atomicRevisionsPending ||
			this.runtimeFault ||
			entryKey !== this.currentEntryKey ||
			this.caseDatabaseWait() !== undefined
		)
			return undefined;
		return this.engine?.androidAppResult(path, signature, result);
	}

	/** All returned answers belong to one native result. Stage every destination
	 * before asking the ordinary engine to recalculate relevance and validation. */
	async commitAndroidAppResult(
		entryKey: string,
		path: string,
		signature: string,
		result: AndroidAppReturn,
		captures: ReadonlyMap<string, string>,
		accepted: () => void,
	): Promise<boolean> {
		const engine = this.engine;
		const form = this.activeFormUuid;
		if (!engine || !form) return false;
		const writes = this.androidAppResult(entryKey, path, signature, result);
		if (!writes) return false;
		const changed = new Set<string>();
		for (const write of writes) {
			const value =
				write.kind === "answer"
					? write.value
					: (captures.get(write.path) ?? "");
			// The device writes the returned data directly to the form instance.
			if (engine.setValue(write.path, value, { androidApp: path })) {
				changed.add(write.path);
				if (this.xpathRuntime) this.pendingValuePaths.add(write.path);
			}
		}
		accepted();
		this.syncPathsToStore(
			[...changed].flatMap((p) => [p, ...engine.getAffectedPaths(p)]),
		);
		return (
			this.xpathRuntime === undefined ||
			this.runAsyncRevision(
				"value-change",
				form,
				async () => engine === this.engine && this.currentEntryKey === entryKey,
				false,
			)
		);
	}

	async onValueChangeAsync(uuid: string, value: string): Promise<boolean> {
		const path = this.uuidToPath.get(uuid);
		return path === undefined ? false : this.setValueAtAsync(path, value);
	}

	async setValueAtAsync(
		path: string,
		value: string,
		choicePositions?: readonly number[],
	): Promise<boolean> {
		if (this.rebuilding || !this.engine?.workerRelevantPaths().has(path))
			return false;
		if (this.caseDatabaseWait() !== undefined) return false;
		if (this.xpathRuntime === undefined)
			return this.setValueAt(path, value, choicePositions);
		return this.beginValueChangeAt(path, value, choicePositions) ?? false;
	}

	/** An acknowledgement exists only after the answer has actually staged.
	 * The returned revision remains owned by the controller's normal queue. */
	private beginValueChangeAt(
		path: string,
		value: string,
		choicePositions?: readonly number[],
	): Promise<boolean> | undefined {
		const engine = this.engine;
		const formUuid = this.activeFormUuid;
		const entryKey = this.currentEntryKey;
		if (
			!engine ||
			!formUuid ||
			!entryKey ||
			this.rebuilding ||
			!this.entryReady ||
			this.caseDatabaseWait() !== undefined
		)
			return undefined;
		/* Concrete repeat paths are positional. Never queue one across an
		 * indivisible add/remove: compaction may make the same text address a
		 * different instance. FormScreen also makes controls inert for this
		 * window; this imperative guard closes the event/render race. */
		if (this.atomicRevisionsPending > 0) return undefined;
		const stored = engine.setValue(path, value, { choicePositions });
		if (choicePositions && !stored) return undefined;
		/* An answer the platform's number keypad refused is shown with its
		 * message and changes nothing the form reads, so it stages nothing and
		 * opens no request (Web Apps' `PhoneEntry` sends Formplayer nothing). */
		if (stored) this.pendingValuePaths.add(path);
		this.syncPathsToStore([path]);
		if (!stored || this.xpathRuntime === undefined)
			return Promise.resolve(true);
		return this.runAsyncRevision(
			"value-change",
			formUuid,
			async () => engine === this.engine && entryKey === this.currentEntryKey,
			false,
		);
	}

	/** Stage the chosen address and any channel receivers in the same input
	 * turn. A later blur can retire evaluation without undoing this write. */
	async commitAddressAnswer(
		entryKey: string,
		target: QuestionAnswerTarget,
		value: string,
		message?: QuestionMessage,
	): Promise<boolean> {
		if (
			this.currentEntryKey !== entryKey ||
			this.previewRules().addressQuestion !== "search"
		)
			return false;
		const path = this.activeAnswerPath(
			target,
			(field) =>
				(field.kind === "text" ||
					field.kind === "secret" ||
					field.kind === "barcode") &&
				field.addressLookup === true,
		);
		if (path === undefined) return false;
		const work = this.beginValueChangeAt(path, value);
		if (
			work === undefined ||
			this.engine?.store.getState()[path]?.value !== value
		)
			return false;
		await Promise.all([
			work,
			message === undefined
				? undefined
				: this.applyDisplayMessage(path, message),
		]);
		return this.currentEntryKey === entryKey;
	}

	/** Resolve the field and its repeat instances before staging an answer.
	 * Removed rows cannot stand in for their former path after compaction. */
	private activeAnswerPath(
		target: QuestionAnswerTarget,
		matches: (field: FieldTreeNode["field"]) => boolean,
	): string | undefined {
		const engine = this.engine;
		const formUuid = this.activeFormUuid;
		const document = this.docStore?.getState().doc;
		const field = document?.fields[target.fieldUuid];
		if (
			engine === undefined ||
			formUuid === undefined ||
			document === undefined ||
			field === undefined ||
			!matches(field) ||
			!collectFormUuids(
				formContentUuid(document, formUuid),
				document.fieldOrder,
			).includes(target.fieldUuid)
		)
			return undefined;
		const keys = engine.getRepeatInstanceKeySnapshot();
		const walk = (
			nodes: readonly FieldTreeNode[],
			prefix: string,
			repeatDepth: number,
		): string | undefined => {
			for (const node of nodes) {
				const path = `${prefix}/${node.field.id}`;
				if (
					node.field.uuid === target.fieldUuid &&
					matches(node.field) &&
					repeatDepth === target.repeatInstances.length &&
					engine.answerPathDisposition(path) === "active"
				)
					return path;
				if (node.field.kind === "repeat") {
					const identity = target.repeatInstances[repeatDepth];
					if (identity?.fieldUuid !== node.field.uuid) continue;
					const count = engine.getRepeatCount(path);
					const index = keys.get(path)?.indexOf(identity.instanceKey);
					if (index === undefined || index < 0 || index >= count) continue;
					const result = walk(
						node.children ?? [],
						`${path}[${index}]`,
						repeatDepth + 1,
					);
					if (result !== undefined) return result;
				} else if (node.children !== undefined) {
					const result = walk(node.children, path, repeatDepth);
					if (result !== undefined) return result;
				}
			}
			return undefined;
		};
		return walk(engine.getFieldTree(), engine.rootPath, 0);
	}

	private async awaitCaptureEntryReady(
		entryKey: string,
		signal: AbortSignal,
	): Promise<boolean> {
		if (signal.aborted) return false;
		let abort: () => void = () => {};
		const canceled = new Promise<boolean>((resolve) => {
			abort = () => resolve(false);
			signal.addEventListener("abort", abort, { once: true });
		});
		try {
			return (
				(await Promise.race([this.awaitSettled(entryKey), canceled])) &&
				!signal.aborted &&
				this.currentEntryKey === entryKey &&
				this.entryReady &&
				!this.rebuilding &&
				this.runtimeFault === undefined
			);
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}

	/** Apply a successful Web Apps address choice, attachment, or clear to the
	 * receivers on its own form or repeat. Each answer takes the normal
	 * assignment path with validation, calculation and lookup refresh. */
	async applyDisplayMessage(
		senderPath: string,
		message: QuestionMessage,
	): Promise<void> {
		const engine = this.engine;
		const entry = this.entryKey;
		if (!engine || !entry || this.rebuilding) return;
		const targets = engine.displayMessageAnswers(senderPath, message);
		// Stage all concrete addresses before yielding. A subsequent repeat
		// insert/remove cannot retarget a pending message to a different row.
		const pending = targets.map(({ path, value }) =>
			this.setValueAtAsync(path, value),
		);
		await Promise.all(pending);
	}

	/** Successful capture completion joins only the engine queue, then stages
	 * against current stable identities. Ownership adoption shares that exact
	 * synchronous acceptance boundary; it never relies on stale React paths. */
	async commitCaptureAnswer(
		entryKey: string,
		target: CaptureAnswerTarget,
		value: string,
		gate: CaptureCommitGate,
		onAccepted: (path: string) => void,
		originalFilename?: string,
	): Promise<boolean> {
		if (!(await this.awaitCaptureEntryReady(entryKey, gate.signal)))
			return false;
		if (!gate.isCurrent()) return false;
		const path = this.activeAnswerPath(
			target,
			(field) => field.kind === target.kind,
		);
		if (path === undefined) return false;
		const work = this.beginValueChangeAt(path, value);
		if (work === undefined) return false;
		onAccepted(path);
		if (!(await this.awaitCaptureEntryReady(entryKey, gate.signal)))
			return false;
		if (!gate.isCurrent()) return false;
		const currentPath = this.activeAnswerPath(
			target,
			(field) => field.kind === target.kind,
		);
		if (
			currentPath === undefined ||
			this.engine?.store.getState()[currentPath]?.value !== value
		)
			return false;
		if (value === "" || originalFilename !== undefined) {
			await this.applyDisplayMessage(
				currentPath,
				originalFilename === undefined ? null : { filename: originalFilename },
			);
		}
		return true;
	}

	/** Mark a field as touched (on blur). Uuid-resolved template path —
	 *  see `onValueChange`. */
	onTouch(uuid: string): void {
		const path = this.uuidToPath.get(uuid);
		if (!path) return;
		this.touchAt(path);
	}

	/** Mark the field at a concrete engine path as touched (on blur). */
	touchAt(path: string): void {
		if (this.rebuilding) return;
		if (!this.engine) return;
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return;
		this.contain("validation", formUuid, undefined, () => {
			this.engine?.touch(path);
			this.syncPathsToStore([path]);
		});
	}

	async onTouchAsync(uuid: string): Promise<boolean> {
		const path = this.uuidToPath.get(uuid);
		return path === undefined ? false : this.touchAtAsync(path);
	}

	async touchAtAsync(path: string): Promise<boolean> {
		if (this.rebuilding) return false;
		const engine = this.engine;
		const formUuid = this.activeFormUuid;
		const entryKey = this.currentEntryKey;
		if (!engine || !formUuid || !entryKey || this.xpathRuntime === undefined) {
			this.touchAt(path);
			return this.engine !== undefined;
		}
		if (this.atomicRevisionsPending > 0) return false;
		// A blur belongs to the input event, not to the later worker result.
		// A same-entry rebuild must capture the just-committed answer even if
		// it retires this validation revision before the worker runs.
		engine.markTouched(path);
		this.syncPathsToStore([path]);
		return this.runAsyncRevision(
			"validation",
			formUuid,
			async (revision, generation, signal) => {
				await engine.touchAsync(
					path,
					this.evaluatorFor(engine, entryKey, revision, generation, signal),
				);
				if (engine !== this.engine || entryKey !== this.currentEntryKey)
					return false;
				this.syncPathsToStore([path]);
				return true;
			},
			false,
		);
	}

	/** Validate all visible fields. Returns true if valid. */
	validateAll(): boolean {
		if (this.rebuilding) return false;
		if (!this.engine) {
			return (
				this.runtimeFault === undefined && this.caseDatabaseWait() === undefined
			);
		}
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return false;
		return this.contain("validation", formUuid, false, () => {
			const result = this.engine?.validateAll() ?? false;
			/* validateAll touches many fields (marks touched, runs validation).
			 * Sync all paths but only write those that actually changed. */
			this.syncAllPathsSelectively();
			return result;
		});
	}

	async validateAllAsync(): Promise<EngineValidationCompletion> {
		return this.validateAsync();
	}

	private validationScopeIsCurrent(scope: EngineValidationScope): boolean {
		return (
			scope.engine === this.engine &&
			scope.formUuid === this.activeFormUuid &&
			scope.entryKey === this.currentEntryKey &&
			scope.generation === this.lifecycleGeneration &&
			scope.documentState === this.docStore?.getState().doc &&
			scope.rebuildWork === this.pendingRebuildWork &&
			(scope.caseDatabaseState === undefined ||
				scope.caseDatabaseState === this.caseDatabaseState) &&
			this.runtimeFault === undefined &&
			this.caseDatabaseWait() === undefined &&
			this.entryReady &&
			!this.rebuilding
		);
	}

	/** Recheck the exact validation completion after another owned boundary,
	 * such as an attachment/save barrier. Readiness alone cannot revive it. */
	isValidationCurrent(completion: EngineValidationCompletion): boolean {
		const fence = this.validationCompletions.get(completion);
		return (
			fence !== undefined &&
			this.validationScopeIsCurrent(fence) &&
			fence.revision === this.runtimeRevision &&
			fence.runtimeState === this.store.getState()
		);
	}

	private async validateAsync(
		within?:
			| { readonly kind: "section"; readonly uuid: Uuid }
			| { readonly kind: "screen"; readonly path: string },
	): Promise<EngineValidationCompletion> {
		const sectionUuid = within?.kind === "section" ? within.uuid : undefined;
		const screenPath = within?.kind === "screen" ? within.path : undefined;
		const engine = this.engine;
		const formUuid = this.activeFormUuid;
		const entryKey = this.currentEntryKey;
		if (
			!engine ||
			!formUuid ||
			!entryKey ||
			!this.entryReady ||
			this.rebuilding ||
			this.runtimeFault !== undefined ||
			this.caseDatabaseWait() !== undefined
		) {
			return { kind: "unavailable" };
		}
		const initialRevision = this.runtimeRevision;
		const initialRuntimeState = this.store.getState();
		const scope: EngineValidationScope = {
			engine,
			formUuid,
			entryKey,
			generation: this.lifecycleGeneration,
			documentState: this.docStore?.getState().doc,
			// A linked task owns its explicit device world. Refreshing the provider's
			// base cache does not replace that captured world.
			caseDatabaseState:
				this.requestedActivation?.caseDatabase === undefined
					? this.caseDatabaseState
					: undefined,
			rebuildWork: this.pendingRebuildWork,
		};
		await Promise.all([this.pendingWork, scope.rebuildWork]);
		if (
			!this.validationScopeIsCurrent(scope) ||
			initialRevision !== this.runtimeRevision ||
			(this.xpathRuntime === undefined &&
				initialRuntimeState !== this.store.getState())
		)
			return { kind: "retired" };
		const complete = (
			valid: boolean,
			revision: number,
		): EngineValidationCompletion => {
			if (
				!this.validationScopeIsCurrent(scope) ||
				revision !== this.runtimeRevision
			)
				return { kind: "retired" };
			this.syncAllPathsSelectively();
			const completion: EngineValidationCompletion = valid
				? { kind: "valid" }
				: {
						kind: "invalid",
						target: engine.firstInvalidFieldTarget(
							sectionUuid !== undefined
								? { withinSection: sectionUuid }
								: screenPath !== undefined
									? { withinScreen: screenPath }
									: undefined,
						),
					};
			this.validationCompletions.set(completion, {
				...scope,
				revision,
				runtimeState: this.store.getState(),
			});
			return completion;
		};
		/* A Submit pressed again with nothing changed since the last pass that
		 * found the form valid (a response lost on its way back, say) finds
		 * the same form: it sends the request it sent before, so the server
		 * answers it from that request's receipt or saves it exactly once. A
		 * fresh pass would draw new clock and random readings and lengthen the
		 * recorded history, making the same entry a different request. */
		const finalized = this.finalizedSubmitPass;
		if (
			within === undefined &&
			this.xpathRuntime !== undefined &&
			finalized !== undefined &&
			finalized.engine === engine &&
			finalized.workerActions === engine.workerActionCount &&
			finalized.keypadRefusals === engine.keypadRefusalCount &&
			finalized.documentState === scope.documentState &&
			finalized.caseDatabaseState === scope.caseDatabaseState &&
			finalized.rebuildWork === scope.rebuildWork &&
			this.pendingValuePaths.size === 0
		)
			return complete(true, this.runtimeRevision);
		if (this.xpathRuntime === undefined) {
			return this.contain<EngineValidationCompletion>(
				"validation",
				formUuid,
				{ kind: "retired" },
				() => {
					/* A submit's whole-form validation runs the platform's
					 * request pass first (Formplayer rebuilds the session before
					 * it validates a submission). */
					if (within === undefined) {
						engine.saveScreenAnswers();
						engine.prepareSubmit();
					}
					return complete(
						sectionUuid !== undefined
							? engine.validateSection(sectionUuid)
							: screenPath !== undefined
								? engine.validateScreen(screenPath)
								: engine.validateAll(),
						this.runtimeRevision,
					);
				},
			);
		}
		return this.runAsyncRevision<EngineValidationCompletion>(
			"validation",
			formUuid,
			async (revision, generation, signal) => {
				if (!this.validationScopeIsCurrent(scope))
					return { kind: "retired" } as const;
				const evaluate = this.evaluatorFor(
					engine,
					entryKey,
					revision,
					generation,
					signal,
					true,
				);
				if (within === undefined) {
					engine.recordWorkerAction({ kind: "screen-answers-saved" });
					await engine.saveScreenAnswersAsync(evaluate);
					engine.recordWorkerAction({ kind: "submit-prepared" });
					await engine.prepareSubmitAsync(evaluate);
				}
				engine.recordWorkerAction(
					sectionUuid !== undefined
						? { kind: "section-validated", section: sectionUuid }
						: screenPath !== undefined
							? { kind: "screen-validated", path: screenPath }
							: { kind: "form-validated" },
				);
				const valid =
					sectionUuid !== undefined
						? await engine.validateSectionAsync(sectionUuid, evaluate)
						: screenPath !== undefined
							? await engine.validateScreenAsync(screenPath, evaluate)
							: await engine.validateAllAsync(evaluate);
				const completion = complete(valid, revision);
				if (within === undefined && completion.kind === "valid")
					this.finalizedSubmitPass = {
						engine,
						workerActions: engine.workerActionCount,
						keypadRefusals: engine.keypadRefusalCount,
						documentState: scope.documentState,
						caseDatabaseState: scope.caseDatabaseState,
						rebuildWork: scope.rebuildWork,
					};
				return completion;
			},
			{ kind: "retired" },
		);
	}

	/** First invalid runtime question plus the collapsed ancestors that hide
	 *  it, across the form or on one page (`withinSection`). */
	firstInvalidFieldTarget(opts?: {
		readonly withinSection?: Uuid;
	}): InvalidFieldTarget | undefined {
		return this.engine?.firstInvalidFieldTarget(opts);
	}

	/** The form's screens on the platform the engine plays
	 *  (`FormEngine.formScreens`), with their current visibility. */
	formScreens(): ReadonlyArray<FormScreenPage> {
		return (
			(this.retainedPresentation?.engine ?? this.engine)?.formScreens() ?? []
		);
	}

	/** The form's root sections with their current visibility, which the
	 *  section pager reads (`FormEngine.sectionScreens`). */
	sectionScreens(): ReadonlyArray<FormScreenPage> {
		return (
			(this.retainedPresentation?.engine ?? this.engine)?.sectionScreens() ?? []
		);
	}

	/** Materialize this page through the same engine operation used by test journeys. */
	async enterSectionAsync(sectionUuid: Uuid): Promise<boolean> {
		if (this.rebuilding) return false;
		const engine = this.engine;
		const formUuid = this.activeFormUuid;
		const entryKey = this.currentEntryKey;
		if (!engine || !formUuid || !entryKey) return false;
		await this.pendingWork;
		if (
			engine !== this.engine ||
			entryKey !== this.currentEntryKey ||
			formUuid !== this.activeFormUuid ||
			!engine.sectionScreens().some((page) => page.uuid === sectionUuid)
		)
			return false;
		if (this.xpathRuntime === undefined)
			return this.contain("repeat-change", formUuid, false, () => {
				engine.enterSection(sectionUuid);
				this.syncAllPathsSelectively();
				return true;
			});
		return this.runAsyncRevision(
			"repeat-change",
			formUuid,
			async (revision, generation, signal) => {
				if (!engine.sectionScreens().some((page) => page.uuid === sectionUuid))
					return false;
				engine.recordWorkerAction({
					kind: "section-opened",
					section: sectionUuid,
				});
				await engine.enterSectionAsync(
					sectionUuid,
					this.evaluatorFor(
						engine,
						entryKey,
						revision,
						generation,
						signal,
						true,
					),
				);
				if (engine !== this.engine || entryKey !== this.currentEntryKey)
					return false;
				this.syncAllPathsSelectively();
				return true;
			},
			false,
			{ atomic: true },
		);
	}

	/** Validate the visible questions on one page. Returns true if valid. */
	validateSection(sectionUuid: Uuid): boolean {
		if (this.rebuilding) return false;
		if (!this.engine) {
			return (
				this.runtimeFault === undefined && this.caseDatabaseWait() === undefined
			);
		}
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return false;
		return this.contain("validation", formUuid, false, () => {
			const result = this.engine?.validateSection(sectionUuid) ?? false;
			this.syncAllPathsSelectively();
			return result;
		});
	}

	async validateSectionAsync(
		sectionUuid: Uuid,
	): Promise<EngineValidationCompletion> {
		return this.validateAsync({ kind: "section", uuid: sectionUuid });
	}

	/** Validate the visible questions on one screen of the platform's page
	 *  model (`FormScreenPage.path`): what Android's Next checks before it
	 *  turns a screen of a form without sections. */
	async validateScreenAsync(path: string): Promise<EngineValidationCompletion> {
		return this.validateAsync({ kind: "screen", path });
	}

	/** Enter one screen of the platform's page model, as App Tests' page
	 *  turns do: a section's screen initializes its rows, and a group's or a
	 *  question's screen of a form without sections initializes nothing. */
	enterScreenAsync(path: string): Promise<boolean> {
		return this.changeScreen(path, "enter");
	}

	/** The worker is leaving this displayed screen via Next, Back or a jump. */
	leaveScreenAsync(path: string): Promise<boolean> {
		return this.changeScreen(path, "leave");
	}

	needsRepeatPromptPresentation(point: RepeatPromptPoint): boolean {
		return (
			this.engine?.needsRepeatPromptPresentation(point.repeatPath) ?? false
		);
	}

	presentRepeatPromptAsync(
		point: RepeatPromptPoint,
		current: () => boolean,
	): Promise<boolean> {
		return this.changeScreen(point.repeatPath, { point, current });
	}

	private async changeScreen(
		path: string,
		action:
			| "enter"
			| "leave"
			| { point: RepeatPromptPoint; current: () => boolean },
	): Promise<boolean> {
		if (this.rebuilding) return false;
		const engine = this.engine;
		const formUuid = this.activeFormUuid;
		const entryKey = this.currentEntryKey;
		if (!engine || !formUuid || !entryKey) return false;
		await this.pendingWork;
		const onScreens = () =>
			typeof action === "object"
				? action.current() && engine.canPresentRepeatPrompt(path, action.point)
				: engine.formScreens().some((page) => page.path === path);
		if (
			engine !== this.engine ||
			entryKey !== this.currentEntryKey ||
			formUuid !== this.activeFormUuid ||
			!onScreens()
		)
			return false;
		// The pager also enters a page on mount and before validating Next.
		// Neither operation redraws an already displayed Android question.
		if (
			action === "enter" &&
			engine.currentScreenPath() === path &&
			path !== engine.rootPath &&
			engine.currentSectionUuid() === undefined
		)
			return true;
		if (
			action === "leave" &&
			(engine.currentScreenPath() !== path || !engine.hasScreenAnswersToSave())
		)
			return true;
		if (this.xpathRuntime === undefined)
			return this.contain("repeat-change", formUuid, false, () => {
				if (typeof action === "object") engine.presentRepeatPrompt(path);
				else if (action === "enter") engine.enterScreen(path);
				else engine.saveScreenAnswers();
				this.syncAllPathsSelectively();
				return true;
			});
		return this.runAsyncRevision(
			"repeat-change",
			formUuid,
			async (revision, generation, signal) => {
				if (!onScreens()) return false;
				const evaluate = this.evaluatorFor(
					engine,
					entryKey,
					revision,
					generation,
					signal,
					true,
				);
				if (typeof action === "object") {
					engine.recordWorkerAction({ kind: "repeat-prompt-opened", path });
					await engine.presentRepeatPromptAsync(path, evaluate);
				} else if (action === "enter") {
					engine.recordWorkerAction({ kind: "screen-opened", path });
					await engine.enterScreenAsync(path, evaluate);
				} else if (engine.currentScreenPath() === path) {
					engine.recordWorkerAction({ kind: "screen-answers-saved" });
					await engine.saveScreenAnswersAsync(evaluate);
				}
				if (engine !== this.engine || entryKey !== this.currentEntryKey)
					return false;
				this.syncAllPathsSelectively();
				return true;
			},
			false,
			{ atomic: true },
		);
	}

	/** Android's repeat prompts in the running form without sections
	 *  (`FormEngine.repeatPromptPoints`). */
	repeatPromptPoints(): ReadonlyArray<RepeatPromptPoint> {
		return (
			(
				this.retainedPresentation?.engine ?? this.engine
			)?.repeatPromptPoints() ?? []
		);
	}

	/** Resolve a concrete question to the collapsed containers that hide it. */
	fieldTarget(
		instancePath: string,
		fieldUuid?: string,
	): InvalidFieldTarget | undefined {
		return this.engine?.fieldTarget(instancePath, fieldUuid);
	}

	/** Submission-time disposition of one concrete capture path. */
	attachmentPathDisposition(path: string): "active" | "dormant" | "removed" {
		return this.engine?.attachmentPathDisposition(path) ?? "removed";
	}

	/** Full reset — reinitialize all runtime state. */
	reset(): void {
		if (this.rebuilding) return;
		if (!this.engine) return;
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return;
		this.contain("reset", formUuid, undefined, () => {
			this.engine?.reset();
			this.syncAllToStore();
		});
	}

	async resetAsync(): Promise<boolean> {
		if (this.rebuilding) return false;
		const formUuid = this.activeFormUuid;
		const entryKey = this.currentEntryKey;
		if (formUuid === undefined || entryKey === undefined) return false;
		return this.mountFormAsync(
			formUuid,
			this.activeCaseData,
			entryKey,
			undefined,
			this.caseDatabaseOverrideFor(formUuid),
		);
	}

	/** Clear touched/validation state (for mode switches). */
	resetValidation(): void {
		if (this.rebuilding) return;
		if (!this.engine) return;
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return;
		this.contain("reset", formUuid, undefined, () => {
			this.engine?.resetValidation();
			this.syncAllPathsSelectively();
		});
	}

	/** Get the repeat count for a repeat group. */
	getRepeatCount(uuid: string): number {
		const engine = this.retainedPresentation?.engine ?? this.engine;
		if (!engine) return 0;
		const path = this.getPath(uuid);
		if (!path) return 0;
		return engine.getRepeatCount(path);
	}

	/** Stable render identity for a repeat instance even when indices compact. */
	getRepeatInstanceKey(uuid: string, index: number, atPath?: string): string {
		const path = atPath ?? this.getPath(uuid);
		const engine = this.retainedPresentation?.engine ?? this.engine;
		if (!engine || !path) return `${uuid}:${index}`;
		return engine.getRepeatInstanceKey(path, index);
	}

	/**
	 * Add a repeat instance. Returns the new index, or 0 (the template
	 * slot) when the call is rejected.
	 *
	 * Only `user_controlled` repeats accept add/remove at runtime —
	 * `count_bound` grows from its live count; `query_bound` retains its
	 * initial membership. Neither offers manual row changes. The preview UI hides the Add button
	 * for those modes (`RepeatField.tsx` gates on `isUserControlled`),
	 * but this method is the authoritative second gate: tests, console
	 * invocations, replay, and any future caller can't mutate
	 * cardinality on a non-user-controlled repeat. Pattern matches the
	 * "UI is first defense, reducer is authoritative" rule documented
	 * for `convertField`.
	 */
	addRepeat(uuid: string, atPath?: string): number {
		if (this.rebuilding) return 0;
		if (!this.engine) return 0;
		if (!this.isUserControlledRepeat(uuid)) return 0;
		const path = atPath ?? this.uuidToPath.get(uuid);
		if (
			path === undefined ||
			!this.engine?.workerCanEditRepeat(path, uuid, "add")
		)
			return 0;
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return 0;
		return this.contain("repeat-change", formUuid, 0, () => {
			const result = this.engine?.addRepeat(path) ?? 0;
			// Cardinality changes touch the repeat's own `repeatCount`, the
			// new instance's per-path states, and any outside dependents —
			// the selective sweep diff-writes only entries that actually
			// changed, so untouched rows keep their references.
			this.syncAllPathsSelectively();
			return result;
		});
	}

	async addRepeatAsync(uuid: string, atPath?: string): Promise<number> {
		if (this.rebuilding) return 0;
		const engine = this.engine;
		const formUuid = this.activeFormUuid;
		const entryKey = this.currentEntryKey;
		if (
			!engine ||
			!formUuid ||
			!entryKey ||
			!this.isUserControlledRepeat(uuid)
		) {
			return 0;
		}
		const path = atPath ?? this.uuidToPath.get(uuid);
		if (path === undefined) return 0;
		if (this.xpathRuntime === undefined) {
			return this.addRepeat(uuid, atPath);
		}
		return this.runAsyncRevision(
			"repeat-change",
			formUuid,
			async (revision, generation, signal) => {
				const evaluate = this.evaluatorFor(
					engine,
					entryKey,
					revision,
					generation,
					signal,
					true,
				);
				/* A click queued behind a revision that removed its row reaches
				 * no repeat: nothing happens, and nothing is recorded, since the
				 * replay holds every recorded click to a row that exists. */
				if (!engine.materializePaths(path).includes(path)) return 0;
				engine.recordWorkerAction({ kind: "repeat-added", path });
				if (
					!(await engine.workerCanEditRepeatAsync(path, uuid, "add", evaluate))
				)
					return 0;

				const index = await engine.addRepeatAsync(path, evaluate);
				if (engine !== this.engine || entryKey !== this.currentEntryKey)
					return 0;
				this.syncAllPathsSelectively();
				return index ?? 0;
			},
			0,
			{ atomic: true },
		);
	}

	/** Remove a repeat instance. Same gate as `addRepeat` — only
	 *  `user_controlled` repeats can shed instances at runtime. */
	removeRepeat(uuid: string, index: number, atPath?: string): void {
		if (this.rebuilding) return;
		if (!this.engine) return;
		if (!this.isUserControlledRepeat(uuid)) return;
		const path = atPath ?? this.uuidToPath.get(uuid);
		if (
			path === undefined ||
			!this.engine?.workerCanEditRepeat(path, uuid, "remove")
		)
			return;
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return;
		this.contain("repeat-change", formUuid, undefined, () => {
			const count = this.engine?.getRepeatCount(path) ?? 0;
			const entryKey = this.currentEntryKey;
			this.engine?.removeRepeat(path, index);
			// Selective sweep — see `addRepeat`.
			this.syncAllPathsSelectively();
			if (
				entryKey !== undefined &&
				Number.isInteger(index) &&
				index >= 0 &&
				index < count
			) {
				const event: RepeatCompactionEvent = {
					entryKey,
					removedPrefix: `${path}[${index}]`,
					moves: Array.from(
						{ length: Math.max(0, count - index - 1) },
						(_, offset) => {
							const fromIndex = index + offset + 1;
							return {
								fromPrefix: `${path}[${fromIndex}]`,
								toPrefix: `${path}[${fromIndex - 1}]`,
							};
						},
					),
				};
				for (const listener of this.repeatCompactionListeners) listener(event);
			}
		});
	}

	async removeRepeatAsync(
		uuid: string,
		index: number,
		atPath?: string,
	): Promise<boolean> {
		if (this.rebuilding) return false;
		const engine = this.engine;
		const formUuid = this.activeFormUuid;
		const entryKey = this.currentEntryKey;
		if (
			!engine ||
			!formUuid ||
			!entryKey ||
			!this.isUserControlledRepeat(uuid)
		) {
			return false;
		}
		const path = atPath ?? this.uuidToPath.get(uuid);
		if (path === undefined) return false;
		if (this.xpathRuntime === undefined) {
			const before = engine.getRepeatCount(path);
			this.removeRepeat(uuid, index, atPath);
			return engine.getRepeatCount(path) < before;
		}
		return this.runAsyncRevision(
			"repeat-change",
			formUuid,
			async (revision, generation, signal) => {
				const evaluate = this.evaluatorFor(
					engine,
					entryKey,
					revision,
					generation,
					signal,
					true,
				);
				if (!engine.materializePaths(path).includes(path)) return false;
				engine.recordWorkerAction({ kind: "repeat-removed", path, index });
				if (
					!(await engine.workerCanEditRepeatAsync(
						path,
						uuid,
						"remove",
						evaluate,
					))
				)
					return false;
				const count = engine.getRepeatCount(path);

				await engine.removeRepeatAsync(path, index, evaluate);
				if (engine !== this.engine || entryKey !== this.currentEntryKey)
					return false;
				this.syncAllPathsSelectively();
				if (Number.isInteger(index) && index >= 0 && index < count) {
					const event: RepeatCompactionEvent = {
						entryKey,
						removedPrefix: `${path}[${index}]`,
						moves: Array.from(
							{ length: Math.max(0, count - index - 1) },
							(_, offset) => ({
								fromPrefix: `${path}[${index + offset + 1}]`,
								toPrefix: `${path}[${index + offset}]`,
							}),
						),
					};
					for (const listener of this.repeatCompactionListeners)
						listener(event);
				}
				return true;
			},
			false,
			{ atomic: true },
		);
	}

	/** True iff `uuid` resolves to a repeat field whose `repeat_mode`
	 *  is `user_controlled`. Defensive lookup — returns false for
	 *  unknown ids, non-repeats, and the count_bound / query_bound
	 *  modes whose cardinality is frozen. */
	private isUserControlledRepeat(uuid: string): boolean {
		if (!this.docStore) return false;
		const field = this.docStore.getState().doc.fields[uuid];
		if (field?.kind !== "repeat") return false;
		return field.repeat_mode === "user_controlled";
	}

	/** The relevant controls belonging to the displayed runtime revision. */
	workerRelevantPaths(): ReadonlySet<string> | undefined {
		return (
			this.retainedPresentation?.engine ?? this.engine
		)?.workerRelevantPaths();
	}

	containsControl(outer: string, inner: string): boolean {
		return (
			(this.retainedPresentation?.engine ?? this.engine)?.containsControl(
				outer,
				inner,
			) ?? false
		);
	}

	getPath(uuid: string): string | undefined {
		return (this.retainedPresentation?.uuidToPath ?? this.uuidToPath).get(uuid);
	}

	/**
	 * The active form's submission: its answers, attachments and selected
	 * cases. Pass-through to `FormEngine.computeSubmissionMutation`.
	 *
	 * Requires an active engine — call `activateForm` first. Throws if
	 * the controller has no active engine, and if the active form is
	 * `followup` or `close` and no `caseIds` are supplied. Consumers gate
	 * on `validateAll()` first; the engine assumes a valid form.
	 */
	computeSubmissionMutation(args: {
		caseIds?: readonly string[];
	}): SubmissionMutation {
		if (this.rebuilding) throw new Error("Preview is preparing this form.");
		if (
			this.runtimeFault !== undefined ||
			this.caseDatabaseWait() !== undefined
		) {
			throw new Error("Preview could not run this form.");
		}
		if (!this.engine) {
			throw new Error(
				compilerBugMessage({
					where: "preview.engineController.computeSubmissionMutation",
					invariant:
						"controller has no active engine; `activateForm` must be called before submission",
				}),
			);
		}
		if (this.currentEntryKey === undefined) {
			throw new Error(
				compilerBugMessage({
					where: "preview.engineController.computeSubmissionMutation",
					invariant:
						"controller has an active engine without a current entry key",
					detail:
						"Every final submission carries the controller-owned entry identity and an explicit exact attachment projection.",
				}),
			);
		}
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) {
			throw new Error("Preview could not run this form.");
		}
		try {
			return this.engine.computeSubmissionMutation({
				...args,
				entryKey: this.currentEntryKey,
			});
		} catch (error) {
			this.recordRuntimeFault("submission", formUuid, error);
			throw new Error("Preview could not run this form.");
		}
	}

	/** Whether submitting the active form now closes its own case
	 * (`FormEngine.ownCloseHolds`); false with no active engine. */
	ownCloseHolds(): boolean {
		return this.engine?.ownCloseHolds() ?? false;
	}

	async computeSubmissionMutationAsync(
		args: { caseIds?: readonly string[] },
		expectedEntryKey: string,
		validation?: EngineValidationCompletion,
	): Promise<EngineSubmissionSnapshot | undefined> {
		if (
			validation !== undefined &&
			(validation.kind !== "valid" || !this.isValidationCurrent(validation))
		)
			return undefined;
		if (!(await this.awaitSettled(expectedEntryKey))) return undefined;
		const engine = this.engine;
		const documentState = this.reconciledDocumentState;
		const pending = this.pendingWork;
		if (
			engine === undefined ||
			documentState === undefined ||
			this.docStore?.getState().doc !== documentState ||
			this.currentEntryKey !== expectedEntryKey ||
			this.settling ||
			this.rebuilding ||
			this.caseDatabaseWait() !== undefined ||
			(validation !== undefined && !this.isValidationCurrent(validation))
		) {
			return undefined;
		}
		const mutation = this.computeSubmissionMutation(args);
		if (
			engine !== this.engine ||
			documentState !== this.reconciledDocumentState ||
			this.docStore?.getState().doc !== documentState ||
			pending !== this.pendingWork ||
			this.currentEntryKey !== expectedEntryKey ||
			this.settling
		) {
			return undefined;
		}
		return { mutation, documentState };
	}

	/** Post-submit session carrier evaluation on the same provider runtime. The
	 * caller supplies one entry-captured-and-patched structural world and the
	 * source entry fence; every expression shares one worker revision. */
	async evaluateFormLinkXPaths<T>(
		expectedEntryKey: string,
		run: (evaluate: FormLinkAsyncEvaluator) => Promise<T>,
	): Promise<T> {
		await this.pendingWork;
		const formUuid = this.activeFormUuid;
		if (
			this.xpathRuntime === undefined ||
			formUuid === undefined ||
			this.currentEntryKey !== expectedEntryKey
		) {
			throw new Error("Preview could not evaluate the after-submit route.");
		}
		const outcome = await this.runAsyncRevision<
			{ readonly completed: true; readonly value: T } | undefined
		>(
			"submission",
			formUuid,
			async (revision, generation, signal) => {
				const evaluate: FormLinkAsyncEvaluator = async (source, instances) => {
					const result = await this.xpathRuntime?.request(
						{
							entryKey: expectedEntryKey,
							revision,
							profile: "form-link",
							source,
							instances,
							dayNumberEpoch: this.previewRules().dayNumberEpoch,
						},
						{ signal },
					);
					if (
						generation !== this.lifecycleGeneration ||
						this.currentEntryKey !== expectedEntryKey ||
						revision !== this.runtimeRevision ||
						result === undefined
					) {
						throw new Error(
							"The after-submit XPath evaluation did not complete.",
						);
					}
					if (!result.ok) {
						/* A link reads after the form is saved, so a refusal there
						 * stops the entry at its links. */
						const error = workerFailureError(result);
						const refusal = previewDataRefusalOf(error);
						throw refusal === undefined
							? error
							: new PreviewDataRefusal(refusal.reason, "links");
					}
					return deserializeXPathWorkerValue(result.value);
				};
				return { completed: true, value: await run(evaluate) };
			},
			undefined,
		);
		if (outcome === undefined) {
			/* The links read data the device holds none of: the entry holds
			 * the refusal, and its caller learns it was one, not a fault. */
			const refusal = this.formRefusal;
			if (refusal?.kind === "data" && refusal.formUuid === formUuid)
				throw new PreviewDataRefusal(refusal.reason, refusal.stage);
			throw new Error("Preview could not evaluate the after-submit route.");
		}
		return outcome.value;
	}

	async evaluateFormLinkXPath(
		source: string,
		instances: XPathWorkerInstances,
		expectedEntryKey: string,
	): Promise<XPathValue> {
		return this.evaluateFormLinkXPaths(expectedEntryKey, (evaluate) =>
			evaluate(source, instances),
		);
	}

	// ── Per-field subscriptions ──────────────────────────────────────

	/**
	 * Reconcile the complete pre/post path projection once per committed doc
	 * batch, before any per-field listener observes that commit.
	 *
	 * `applyMany` publishes one final document. Two fields can therefore
	 * rename together, or a whole subtree can move across group/repeat
	 * parents, without there being a meaningful per-field intermediate map.
	 * Materialize every old path first, move them in one engine call, then
	 * install the new maps and publish one capture migration event.
	 */
	private setupAuthoredPathTopologySubscription(formUuid: Uuid): void {
		if (!this.docStore) return;
		const store = this.docStore;
		const unsub = store.subscribe((current, previous) => {
			if (current.doc === previous.doc) return;
			this.reconcileAuthoredTopology(formUuid, current.doc, previous.doc);
		});
		this.unsubscribers.push(unsub);
	}

	private reconcileAuthoredTopology(
		formUuid: Uuid,
		current: BlueprintDoc,
		previous: BlueprintDoc,
	): void {
		const engine = this.engine;
		if (!engine) return;
		if (
			!activeFormTopologyChanged(current, previous, formUuid, this.trackedUuids)
		) {
			return;
		}
		this.contain("document-update", formUuid, undefined, () => {
			const previousInput = buildEngineInput(
				previous,
				formUuid,
				this.presentationLanguage,
			);
			const currentInput = buildEngineInput(
				current,
				formUuid,
				this.presentationLanguage,
			);
			if (previousInput === undefined || currentInput === undefined) return;

			const previousMaps = buildPathMaps(
				formFieldTrees(
					previousInput.formUuid,
					previousInput.fields,
					previousInput.fieldOrder,
					`/${formRootName(previousInput.form)}`,
				).submitted,
				`/${formRootName(previousInput.form)}`,
			);
			const currentMaps = buildPathMaps(
				formFieldTrees(
					currentInput.formUuid,
					currentInput.fields,
					currentInput.fieldOrder,
					`/${formRootName(currentInput.form)}`,
				).submitted,
				`/${formRootName(currentInput.form)}`,
			);
			const previousUuids = new Set(previousMaps.uuidToPath.keys());
			const currentUuids = new Set(currentMaps.uuidToPath.keys());
			const retainedUuids = [...previousUuids].filter((uuid) =>
				currentUuids.has(uuid),
			);
			const pathPairs: Array<{
				oldPath: string;
				newPath: string;
				oldSegmentKeys: readonly string[];
				newSegmentKeys: readonly string[];
			}> = [];
			const captureMoves: AuthoredCapturePathMigrationEvent["moves"][number][] =
				[];
			for (const uuid of retainedUuids) {
				const oldPath = previousMaps.uuidToPath.get(uuid);
				const newPath = currentMaps.uuidToPath.get(uuid);
				const oldSegmentKeys = previousMaps.uuidToSegmentKeys.get(uuid);
				const newSegmentKeys = currentMaps.uuidToSegmentKeys.get(uuid);
				const previousField = previousInput.fields[uuid];
				const currentField = currentInput.fields[uuid];
				if (
					oldPath === undefined ||
					newPath === undefined ||
					oldSegmentKeys === undefined ||
					newSegmentKeys === undefined ||
					previousField === undefined ||
					currentField === undefined
				) {
					continue;
				}
				if (oldPath !== newPath) {
					pathPairs.push({
						oldPath,
						newPath,
						oldSegmentKeys,
						newSegmentKeys,
					});
				}
				const previousCapture = isCaptureFieldKind(previousField.kind);
				const currentCapture = isCaptureFieldKind(currentField.kind);
				if (
					(previousCapture || currentCapture) &&
					(oldPath !== newPath || previousField.kind !== currentField.kind)
				) {
					captureMoves.push({
						kind: "retained",
						fieldUuid: uuid,
						previous: {
							pathTemplate: oldPath,
							segmentKeys: oldSegmentKeys,
							...(previousCapture ? { captureKind: previousField.kind } : {}),
						},
						current: {
							pathTemplate: newPath,
							segmentKeys: newSegmentKeys,
							...(currentCapture ? { captureKind: currentField.kind } : {}),
						},
					});
				}
			}
			for (const uuid of previousUuids) {
				if (currentUuids.has(uuid)) continue;
				const previousField = previousInput.fields[uuid];
				if (
					previousField === undefined ||
					!isCaptureFieldKind(previousField.kind)
				) {
					continue;
				}
				const oldPath = previousMaps.uuidToPath.get(uuid);
				const oldSegmentKeys = previousMaps.uuidToSegmentKeys.get(uuid);
				if (oldPath === undefined || oldSegmentKeys === undefined) continue;
				captureMoves.push({
					kind: "deleted",
					fieldUuid: uuid,
					previous: {
						pathTemplate: oldPath,
						segmentKeys: oldSegmentKeys,
						captureKind: previousField.kind,
					},
				});
			}
			if (
				pathPairs.length === 0 &&
				captureMoves.length === 0 &&
				formRootName(previousInput.form) === formRootName(currentInput.form)
			)
				return;

			engine.renamePaths(pathPairs);
			const removedPaths = [...previousUuids]
				.filter((uuid) => !currentUuids.has(uuid))
				.map((uuid) => previousMaps.uuidToPath.get(uuid))
				.filter((path): path is string => path !== undefined);
			if (removedPaths.length > 0) {
				engine.removeFieldStates(removedPaths);
			}
			this.uuidToPath = currentMaps.uuidToPath;
			this.pathToUuid = currentMaps.pathToUuid;
			this.publishAuthoredCapturePathMigration(captureMoves);
			engine.rebuildDag(currentInput);
			for (const uuid of retainedUuids) {
				const oldPath = previousMaps.uuidToPath.get(uuid);
				const newPath = currentMaps.uuidToPath.get(uuid);
				const field = currentInput.fields[uuid];
				if (
					oldPath !== undefined &&
					newPath !== undefined &&
					oldPath !== newPath &&
					field !== undefined
				) {
					engine.ensureFieldStates(newPath, field);
				}
			}
			const allPaths = engine.getAllPaths();
			if (allPaths.length > 0) engine.evaluatePathsInto(allPaths);
			this.syncAllPathsSelectively();
		});
	}

	/**
	 * One Zustand subscription per field. Immer structural sharing means
	 * the callback only fires when THAT specific field was mutated.
	 *
	 * classifyChange determines what happened:
	 * - a case-write destination change → refresh submission metadata only
	 * - "none" → zero evaluation work
	 * - "kind_change" → drop the stale value at the old path, re-init the field
	 * - "expression" → rebuild DAG, evaluate field + cascade
	 * - "label_refs" → re-evaluate resolved labels
	 * - "id_rename" → no-op here; the batch-topology subscription ran first
	 * - "default_value" → re-evaluate default + cascade
	 */
	private setupPerFieldSubscriptions(uuids: Uuid[]): void {
		if (!this.docStore) return;
		const store = this.docStore;

		for (const uuid of uuids) {
			this.trackedUuids.add(uuid);

			const unsub = store.subscribe(
				(s) => s.doc.fields[uuid],
				(current, previous) => this.reconcileField(uuid, current, previous),
			);

			this.unsubscribers.push(unsub);
		}
	}

	private reconcileField(
		uuid: Uuid,
		current: Field | undefined,
		previous: Field | undefined,
	): void {
		if (!current || !previous || !this.engine) return;
		const formUuid = this.activeFormUuid;
		if (formUuid === undefined) return;
		this.contain("document-update", formUuid, undefined, () => {
			const changeType = classifyChange(current as Field, previous as Field);

			switch (changeType) {
				case "none":
					return;
				case "kind_change":
					this.onKindChanged(uuid);
					return;
				case "expression":
					this.onExpressionChanged(uuid);
					return;
				case "label_refs":
					this.onLabelRefsChanged(uuid);
					return;
				case "id_rename":
					// The whole-batch topology listener already moved every
					// retained path, rebuilt the DAG, and re-evaluated once.
					return;
				case "default_value":
					this.onDefaultValueChanged(uuid, current as Field);
					return;
				case "options_source": {
					/* A combined write may also carry a default change; apply
					 * the default FIRST (it evaluates directly, no DAG needed)
					 * so the expression handler's rebuild + field-and-dependents
					 * re-evaluation then recomputes choices AND retention
					 * against the freshly defaulted value. */
					const curDefault = (current as Field & { default_value?: unknown })
						.default_value;
					const prevDefault = (previous as Field & { default_value?: unknown })
						.default_value;
					if (curDefault !== prevDefault) {
						this.onDefaultValueChanged(uuid, current as Field);
					}
					/* The choices node's edges and expression live in the DAG,
					 * so the expression handler's rebuild + field-and-dependents
					 * re-evaluation covers a filter/table/column change — the
					 * choices arm recomputes and unselects dropped values. */
					this.onExpressionChanged(uuid);
					return;
				}
			}
		});
	}

	/**
	 * Structural subscription — detects add/remove by watching the full set
	 * of field UUIDs in this form (recursively from fieldOrder).
	 */
	private setupStructuralSubscription(formUuid: Uuid): void {
		if (!this.docStore) return;
		const store = this.docStore;

		const unsub = store.subscribe(
			(s) =>
				collectFormUuids(formContentUuid(s.doc, formUuid), s.doc.fieldOrder),
			(currentUuids, previousUuids) => {
				this.contain("document-update", formUuid, undefined, () => {
					const currentSet = new Set(currentUuids);
					const previousSet = new Set(previousUuids);
					const added = currentUuids.filter((u) => !previousSet.has(u));
					const removed = previousUuids.filter((u) => !currentSet.has(u));

					if (added.length > 0) this.onFieldsAdded(added);
					if (removed.length > 0) this.onFieldsRemoved(removed);
				});
			},
			{ equalityFn: shallow },
		);

		this.unsubscribers.push(unsub);
	}

	/**
	 * Count node names come from the form's plan of generated nodes, which an
	 * edit can change without moving any path: siblings reordered, or a
	 * Connect id at the form root. Every other refresh carries the names too;
	 * this keeps the engine on the current plan when none of them runs.
	 */
	private setupRepeatCountNameSubscription(formUuid: Uuid): void {
		if (!this.docStore) return;
		const store = this.docStore;
		this.engine?.refreshRepeatCountNames(
			repeatCountNamesOf(store.getState().doc, formUuid),
		);
		const unsub = store.subscribe(
			(s) => repeatCountNamesOf(s.doc, formUuid),
			(names) => {
				this.contain("document-update", formUuid, undefined, () =>
					this.engine?.refreshRepeatCountNames(names),
				);
			},
			{ equalityFn: shallow },
		);
		this.unsubscribers.push(unsub);
	}

	/** Metadata subscription — form type, module case type, or case cardinality changes. */
	private setupMetadataSubscription(): void {
		if (!this.docStore) return;
		const store = this.docStore;

		const unsub = store.subscribe(
			(s) => {
				const formUuid = this.activeFormUuid;
				const form = formUuid ? s.doc.forms[formUuid] : undefined;
				const moduleUuid = formUuid
					? findModuleForForm(s.doc, formUuid)
					: undefined;
				const mod = moduleUuid ? s.doc.modules[moduleUuid] : undefined;
				return {
					formType: form?.type,
					caseType: mod?.caseType,
					caseSelectionCardinality:
						mod === undefined ? "single" : caseSelectionCardinality(mod),
				};
			},
			(current, previous) => {
				const formUuid = this.activeFormUuid;
				if (formUuid !== undefined) {
					if (
						current.caseSelectionCardinality !==
						previous.caseSelectionCardinality
					) {
						/* Cardinality changes the answer world's initialization semantics.
						 * Rebuilding clears an untouched one-case preload before Several
						 * becomes visible, while preserving answers the worker actually
						 * entered through the controller's touched-only snapshot. */
						if (this.xpathRuntime !== undefined) {
							this.rebuildActiveFormAsync(formUuid, this.activeCaseData).catch(
								() => undefined,
							);
						} else {
							this.contain("document-update", formUuid, undefined, () =>
								this.rebuildActiveForm(formUuid, this.activeCaseData),
							);
						}
						return;
					}
					this.contain("document-update", formUuid, undefined, () =>
						this.onMetadataChanged(),
					);
				}
			},
			{ equalityFn: shallow },
		);

		this.unsubscribers.push(unsub);
	}

	/**
	 * A custom worker-property rename changes the printed `#user/<slug>` bytes
	 * without changing the field AST that holds its UUID. Rebuild the active
	 * engine's printable document whenever that catalog changes so an open form
	 * immediately evaluates the identity through its current slug.
	 */
	private setupUserPropertySubscription(): void {
		if (!this.docStore) return;
		const unsub = this.docStore.subscribe(
			(s) => s.doc.userProperties,
			() => {
				const formUuid = this.activeFormUuid;
				if (formUuid !== undefined) {
					/* A UUID-backed property rename changes every printed
					 * `#user/<slug>` expression. The worker runtime must rebuild and run
					 * its async initialization path so untouched defaults are re-derived;
					 * synchronous `updateSchema` cannot produce worker-backed defaults. */
					if (this.xpathRuntime !== undefined) {
						this.rebuildActiveFormAsync(formUuid, this.activeCaseData).catch(
							() => undefined,
						);
					} else {
						this.contain("document-update", formUuid, undefined, () =>
							this.onUserPropertiesChanged(),
						);
					}
				}
			},
		);
		this.unsubscribers.push(unsub);
	}

	/** Target overlays are app-level state, so ordinary per-field selectors do
	 * not fire when a translated label changes. Rebuild the same entry whenever
	 * that projection changes; the rebuild path preserves answers and repeats. */
	private setupLocalizationSubscription(): void {
		if (!this.docStore || this.presentationLanguage === null) return;
		const unsub = this.docStore.subscribe(
			(s) => s.doc.localization,
			() => {
				const formUuid = this.activeFormUuid;
				if (formUuid !== undefined) {
					if (this.xpathRuntime !== undefined) {
						this.rebuildActiveFormAsync(
							formUuid,
							this.activeCaseData,
							true,
						).catch(() => undefined);
					} else {
						this.contain("document-update", formUuid, undefined, () =>
							this.rebuildActiveForm(formUuid, this.activeCaseData, true),
						);
					}
				}
			},
		);
		this.unsubscribers.push(unsub);
	}

	/** Registered last so all synchronous topology listeners finish first. One
	 * doc publication then owns one queued worker reconciliation revision. */
	private setupAsyncReconciliationSubscription(formUuid: Uuid): void {
		if (!this.docStore) return;
		const store = this.docStore;
		const unsub = store.subscribe((current, previous) => {
			const caseWritesMoved =
				current.caseWriteProjectionRevision !==
				previous.caseWriteProjectionRevision;
			if (current.doc === previous.doc && !caseWritesMoved) return;
			this.reconcileDocumentRuntime(
				formUuid,
				current.doc,
				previous.doc,
				caseWritesMoved,
			);
		});
		this.unsubscribers.push(unsub);
	}

	private reconcileDocumentRuntime(
		formUuid: Uuid,
		documentState: BlueprintDoc,
		previousDocumentState: BlueprintDoc,
		caseWritesMoved: boolean,
	): void {
		const engine = this.engine;
		const entryKey = this.currentEntryKey;
		if (engine === undefined || entryKey === undefined) return;
		if (caseWritesMoved) this.caseWriteProjectionDirty = true;
		if (this.xpathRuntime === undefined) {
			if (this.caseWriteProjectionDirty) {
				const input = buildEngineInput(
					documentState,
					formUuid,
					this.presentationLanguage,
				);
				if (input !== undefined) {
					this.syncPathsToStore(engine.refreshCaseWriteDoc(input));
					this.caseWriteProjectionDirty = false;
				}
			}
			if (
				previewPlatformRules(engine.previewDevice.platform).androidAppAnswers &&
				activeFormRuntimeChanged(
					documentState,
					previousDocumentState,
					formUuid,
					this.trackedUuids,
					this.presentationLanguage,
				)
			)
				this.contain("document-update", formUuid, undefined, () =>
					engine.refreshAndroidAppsAfterEdit(),
				);
			this.reconciledDocumentState = documentState;
			return;
		}
		if (
			!activeFormRuntimeChanged(
				documentState,
				previousDocumentState,
				formUuid,
				this.trackedUuids,
				this.presentationLanguage,
			)
		) {
			this.queueRuntimeNeutralDocumentState(
				documentState,
				engine,
				entryKey,
				formUuid,
			);
			return;
		}
		this.runAsyncRevision(
			"document-update",
			formUuid,
			async (revision, generation, signal) => {
				const evaluator = this.evaluatorFor(
					engine,
					entryKey,
					revision,
					generation,
					signal,
				);
				const pendingDefaults = [...this.pendingDefaultFieldUuids];
				const input = this.currentEngineInput();
				// A refused insert's probe inserts a row and then restores the
				// entry from a checkpoint across worker awaits, so an answer
				// written meanwhile would be reverted. Once a probe starts, the
				// revision is indivisible, as a live count's insertion is, and
				// writes are refused until the probes finish.
				let probing = false;
				const beforeProbe = () => {
					if (probing) return;
					probing = true;
					this.atomicRevisionsPending += 1;
					this.publishEntryState();
				};
				try {
					if (input !== undefined) {
						for (const uuid of pendingDefaults) {
							const path = this.uuidToPath.get(uuid);
							const field = input.fields[uuid];
							if (
								path !== undefined &&
								field !== undefined &&
								!isContainer(field)
							) {
								await engine.reevaluateDefaultAsync(
									path,
									field,
									evaluator,
									beforeProbe,
								);
							}
						}
					}
				} finally {
					if (probing) {
						this.atomicRevisionsPending -= 1;
						this.publishEntryState();
					}
				}
				await engine.settleAsync(evaluator);
				await this.initializePendingSectionRows(
					engine,
					entryKey,
					revision,
					generation,
					signal,
				);
				if (
					engine !== this.engine ||
					entryKey !== this.currentEntryKey ||
					generation !== this.lifecycleGeneration ||
					revision !== this.runtimeRevision
				) {
					return undefined;
				}
				for (const uuid of pendingDefaults) {
					this.pendingDefaultFieldUuids.delete(uuid);
				}
				this.syncAllPathsSelectively();
				if (
					this.caseWriteProjectionDirty &&
					this.docStore?.getState().doc === documentState
				) {
					const reconciledInput = buildEngineInput(
						documentState,
						formUuid,
						this.presentationLanguage,
					);
					if (reconciledInput !== undefined) {
						this.syncPathsToStore(engine.refreshCaseWriteDoc(reconciledInput));
						this.caseWriteProjectionDirty = false;
					}
				}
				this.reconciledDocumentState = documentState;
			},
			undefined,
		);
	}

	/**
	 * Preserve the submission's exact document revision after a Builder-only
	 * edit without creating, aborting, or settling a worker world. Queue behind
	 * existing work so a preceding runtime-relevant publication cannot finish
	 * later and overwrite this newer, already-compatible document snapshot.
	 */
	private queueRuntimeNeutralDocumentState(
		documentState: BlueprintDoc,
		engine: FormEngine,
		entryKey: string,
		formUuid: Uuid,
	): void {
		const generation = this.lifecycleGeneration;
		const previous = this.pendingWork.catch(() => undefined);
		const task = previous.then(() => {
			if (
				generation === this.lifecycleGeneration &&
				engine === this.engine &&
				entryKey === this.currentEntryKey &&
				this.docStore?.getState().doc === documentState
			) {
				if (this.caseWriteProjectionDirty) {
					const input = buildEngineInput(
						documentState,
						formUuid,
						this.presentationLanguage,
					);
					if (input !== undefined) {
						this.syncPathsToStore(engine.refreshCaseWriteDoc(input));
						this.caseWriteProjectionDirty = false;
					}
				}
				/* A successor value/validation revision may already be marked settling
				 * while it waits behind this task. That later work shares this exact
				 * document and never publishes a document revision of its own, so it
				 * must not suppress the snapshot that unblocks submission after it. */
				this.reconciledDocumentState = documentState;
			}
		});
		this.pendingWork = task.then(
			() => undefined,
			() => undefined,
		);
	}

	// ── Targeted change handlers ─────────────────────────────────────

	/** Helper: resolve the active form's FormEngineInput from the current
	 *  doc state. Returns undefined if the form no longer exists (deleted
	 *  mid-subscription). */
	private currentEngineInput(): FormEngineInput | undefined {
		if (!this.docStore) return undefined;
		const formUuid = this.activeFormUuid;
		if (!formUuid) return undefined;
		const s = this.docStore.getState().doc;
		return buildEngineInput(s, formUuid, this.presentationLanguage);
	}

	/**
	 * A field's kind changed (a remote `convertField` retype). Two shapes,
	 * with opposite value semantics:
	 *
	 * - **Leaf retype** (e.g. text→secret, group→… never lands here): the
	 *   answer is meaningless under the new kind — a text value is not a valid
	 *   `int`/`date` — so the field's value is DROPPED and the field re-seeds
	 *   empty (re-applying its new default, if any).
	 * - **Container conversion** (group↔repeat): the container itself carries
	 *   no value, and its descendants' in-progress answers are still valid —
	 *   only their XForm paths shift (`/data/<c>/<child>` ↔ `/data/<c>[0]/<child>`
	 *   as the `[0]` template segment appears/disappears). Those descendant
	 *   values are RE-PATHED, not dropped, so a peer converting a group with
	 *   answered children to a repeat doesn't silently lose them.
	 *
	 * Either way the path maps + DAG rebuild (the conversion, and any
	 * co-incident rename, moves paths and rewires references), so this subsumes
	 * `onIdRenamed`'s work. When the retyped field has no path in the rebuilt
	 * tree (it was also removed in the same batch), it's cleaned up like a
	 * removal rather than left in a stale half-state.
	 */
	private onKindChanged(uuid: Uuid): void {
		if (!this.engine) return;
		const input = this.currentEngineInput();
		if (!input) return;

		const field = input.fields[uuid];
		const isContainerConversion = field !== undefined && isContainer(field);

		/* Snapshot old paths (container + every descendant) against the
		 * PRE-rebuild maps — that's where the current values live. For a
		 * container conversion these feed the descendant re-path below; for a
		 * leaf retype only the field's own old path matters (dropped). */
		const oldPath = this.uuidToPath.get(uuid);
		const oldDescendantPaths = isContainerConversion
			? new Map(
					collectFormUuids(uuid, input.fieldOrder).map(
						(d) => [d, this.uuidToPath.get(d)] as const,
					),
				)
			: undefined;

		/* A leaf retype drops its own stale value up front — at every live
		 * instance; `addFieldState` only seeds `""` when the path is absent,
		 * so deleting is what makes the re-init start empty. A container has
		 * no value of its own to drop. */
		if (!isContainerConversion && oldPath) this.engine.deleteValue(oldPath);

		/* Rebuild path MAPS — the conversion (and any co-incident rename)
		 * moves paths. The engine's DAG rebuild waits until AFTER the value
		 * moves below: old paths materialize against the pre-change topology. */
		const newTree = formFieldTrees(
			input.formUuid,
			input.fields,
			input.fieldOrder,
			`/${formRootName(input.form)}`,
		).submitted;
		const maps = buildPathMaps(newTree, this.engine.rootPath);
		this.uuidToPath = maps.uuidToPath;
		this.pathToUuid = maps.pathToUuid;

		const newPath = this.uuidToPath.get(uuid);

		/* Re-path descendant values for a container conversion: move each
		 * descendant's value + runtime state — every live instance — from its
		 * old path to its new (reindexed) path so answered children survive.
		 * One batch call, so materialization happens before any move. */
		const newDescendantPaths: string[] = [];
		if (oldDescendantPaths && field) {
			const pairs: Array<{ oldPath: string; newPath: string }> = [];
			for (const [descendantUuid, oldDescendantPath] of oldDescendantPaths) {
				const newDescendantPath = this.uuidToPath.get(descendantUuid);
				if (!newDescendantPath) continue;
				newDescendantPaths.push(newDescendantPath);
				if (oldDescendantPath && oldDescendantPath !== newDescendantPath) {
					pairs.push({
						oldPath: oldDescendantPath,
						newPath: newDescendantPath,
					});
				}
			}
			this.engine.renamePaths(pairs);
			/* A repeat→group conversion retires the container's instance
			 * count (instances ≥ 1 were dropped by the re-path above) —
			 * `deleteValue` clears it; containers own no value key. */
			if (field.kind === "group" && oldPath) this.engine.deleteValue(oldPath);
		}

		this.engine.rebuildDag(input);

		/* No path in the rebuilt tree → the field was also removed in this
		 * batch. Clean it up like a removal so it isn't left stale-but-blank
		 * with no engine value backing it. */
		if (!newPath) {
			this.onFieldsRemoved([uuid]);
			return;
		}

		if (field) {
			/* Re-seed the field's runtime state under the new kind. For a
			 * container conversion this is only the shell (a repeat carries
			 * `repeatCount`, a group doesn't) — `addFieldState` skips the value
			 * write for containers, leaving the re-pathed descendant values
			 * intact. For a leaf retype it re-seeds empty with the new kind's
			 * required flag and default. */
			this.engine.addFieldState(newPath, field);
			if (this.xpathRuntime !== undefined && !isContainer(field)) {
				this.pendingDefaultFieldUuids.add(uuid);
			}
		}

		/* Re-evaluate the converted field + its descendants + downstream
		 * dependents at every live instance, then sync. The selective sweep
		 * also propagates the unplugged old-path entries. */
		this.engine.evaluateChangedPathsInto([newPath, ...newDescendantPaths]);
		this.syncAllPathsSelectively();
	}

	/** A field's expression changed. Rebuild DAG (sub-ms), then
	 *  re-evaluate that field — every live instance — plus its
	 *  downstream dependents. */
	private onExpressionChanged(uuid: Uuid): void {
		if (!this.engine) return;
		const input = this.currentEngineInput();
		if (!input) return;

		this.engine.rebuildDag(input);

		const path = this.uuidToPath.get(uuid);
		if (!path) return;
		/* A constant `required` (`true()` / `false()`) never enters the DAG,
		 * so the evaluation below cannot see it change: re-seed it first. */
		const field = input.fields[uuid];
		if (field !== undefined) this.engine.reseedRequired(path, field);
		const affectedPaths = this.engine.evaluateChangedPathsInto([path]);
		this.syncPathsToStore(affectedPaths);
	}

	/** A field's label/hint with references changed. Rebuild the
	 *  DAG (it carries the printDoc the output resolution reads the new
	 *  label text through), then re-resolve at every live instance. */
	private onLabelRefsChanged(uuid: Uuid): void {
		if (!this.engine) return;
		const input = this.currentEngineInput();
		if (input) this.engine.rebuildDag(input);
		const path = this.uuidToPath.get(uuid);
		if (!path) return;
		const targets = this.engine.materializePaths(path);
		this.engine.evaluatePathsInto(targets);
		this.syncPathsToStore(targets);
	}

	/** A field's default_value expression changed. Re-evaluate the
	 *  default (every live instance) and cascade through dependents. */
	private onDefaultValueChanged(uuid: Uuid, field: Field): void {
		if (!this.engine) return;
		const input = this.currentEngineInput();
		if (input) this.engine.rebuildDag(input);

		const path = this.uuidToPath.get(uuid);
		if (!path) return;

		/* Worker-backed forms apply this during the final document revision,
		 * after every synchronous topology listener has established final paths. */
		if (this.xpathRuntime !== undefined) {
			this.pendingDefaultFieldUuids.add(uuid);
		} else {
			this.engine.reevaluateDefault(path, field);
		}

		const affectedPaths = [
			...this.engine.materializePaths(path),
			...this.engine.getAffectedPaths(path),
		];
		this.syncPathsToStore(affectedPaths);
	}

	/** Fields were added to the form. Initialize their states
	 *  incrementally without rebuilding existing fields. */
	private onFieldsAdded(uuids: Uuid[]): void {
		if (!this.engine) return;
		const input = this.currentEngineInput();
		if (!input) return;

		/* Rebuild path maps and DAG to include the new fields */
		const tree = formFieldTrees(
			input.formUuid,
			input.fields,
			input.fieldOrder,
			`/${formRootName(input.form)}`,
		).submitted;
		const maps = buildPathMaps(tree, this.engine.rootPath);
		this.uuidToPath = maps.uuidToPath;
		this.pathToUuid = maps.pathToUuid;
		this.engine.rebuildDag(input);

		/* Initialize state for each new field — every live instance when the
		 * field sits inside a repeat; existing fields untouched */
		const engine = this.engine;
		for (const uuid of uuids) {
			const path = this.uuidToPath.get(uuid);
			const field = input.fields[uuid];
			if (path && field) {
				engine.addFieldState(path, field);
				if (this.xpathRuntime !== undefined && !isContainer(field)) {
					this.pendingDefaultFieldUuids.add(uuid);
				}
			}
		}

		/* Sync only the new fields' concrete paths to the runtime store */
		const newPaths = uuids
			.map((u) => this.uuidToPath.get(u))
			.filter((p): p is string => !!p)
			.flatMap((p) => engine.materializePaths(p));
		this.syncPathsToStore(newPaths);

		/* Set up per-field subscriptions for the new fields */
		this.setupPerFieldSubscriptions(uuids);
	}

	/** Fields were removed from the form. Clean up their states
	 *  without rebuilding existing fields. */
	private onFieldsRemoved(uuids: Uuid[]): void {
		if (!this.engine) return;

		/* Remove states from the engine and runtime store — every live
		 * instance in one batch (`removeFieldStates` materializes all paths
		 * before deleting, so removing a repeat container can't blind its
		 * children's instance expansion). It also drops the fields'
		 * `DataInstance` values so the path-keyed engine store and the value
		 * map stay consistent — a field re-added at the same path seeds empty
		 * rather than resurrecting the removed answer. */
		this.engine.removeFieldStates(
			uuids.map((u) => this.uuidToPath.get(u)).filter((p): p is string => !!p),
		);
		const runtimeUpdates: RuntimeStoreState = {};
		for (const uuid of uuids) {
			runtimeUpdates[uuid] = DEFAULT_RUNTIME_STATE;
			this.trackedUuids.delete(uuid);
		}
		if (!this.rebuilding) this.store.setState(runtimeUpdates);

		/* Rebuild path maps and DAG without the removed fields */
		const input = this.currentEngineInput();
		if (input) {
			const tree = formFieldTrees(
				input.formUuid,
				input.fields,
				input.fieldOrder,
				`/${formRootName(input.form)}`,
			).submitted;
			const maps = buildPathMaps(tree, this.engine.rootPath);
			this.uuidToPath = maps.uuidToPath;
			this.pathToUuid = maps.pathToUuid;
			this.engine.rebuildDag(input);

			/* Re-evaluate fields that depended on the removed ones.
			 * Their expressions now reference missing paths — the evaluator
			 * returns empty/default values for missing references. The
			 * selective sweep also propagates the unplugged removed-instance
			 * entries to the runtime store. */
			const allPaths = this.engine.getAllPaths();
			if (allPaths.length > 0) {
				this.engine.evaluatePathsInto(allPaths);
			}
			this.syncAllPathsSelectively();
		}
	}

	/** Form type or module case type changed. Update case data context
	 *  and re-evaluate only the affected case-property fields. */
	private onMetadataChanged(): void {
		if (!this.engine || !this.docStore) return;
		const input = this.currentEngineInput();
		if (!input) return;

		this.engine.refreshCaseContext(
			input,
			this.activeCaseData ?? new Map(),
			input.entryRecordType,
		);

		/* Sync any paths that changed from the case data refresh */
		this.syncAllPathsSelectively();
	}

	/** Refresh UUID-backed worker XPath printing while preserving touched form
	 * answers. `updateSchema` snapshots/restores touched values and rebuilds the
	 * printable document + DAG as one operation. */
	private onUserPropertiesChanged(): void {
		if (!this.engine || !this.docStore) return;
		const input = this.currentEngineInput();
		if (!input) return;

		this.engine.updateSchema(input, input.entryRecordType, this.activeCaseData);
		this.syncAllPathsSelectively();
	}

	// ── Store sync ───────────────────────────────────────────────────

	/**
	 * Runtime-store keys for one engine path. Every path with a uuid
	 * mapping gets its uuid key (the edit-mode rows' subscription);
	 * every path inside a repeat instance (any `[N]` segment) ALSO gets
	 * a path key — one entry per live instance, the interactive
	 * renderer's subscription. The two sets overlap on `[0]` template
	 * paths, which carry both keys. Uuid strings never start with `/`,
	 * so the two key spaces can't collide.
	 */
	private runtimeKeysFor(path: string): string[] {
		const keys: string[] = [];
		const uuid = this.pathToUuid.get(path);
		if (uuid) keys.push(uuid);
		if (path.includes("[")) keys.push(path);
		return keys;
	}

	/** Sync ALL engine state to the runtime store. Used only during
	 *  initial activation and full reset. */
	private syncAllToStore(): void {
		if (!this.engine || this.rebuilding) return;
		// Store selectors derive pages and repeat render keys through this
		// controller. They must see the replacement on its first publication.
		this.retainedPresentation = undefined;
		const engineState = this.engine.store.getState();
		const runtime: RuntimeStoreState = {};
		for (const [path, state] of Object.entries(engineState)) {
			for (const key of this.runtimeKeysFor(path)) {
				runtime[key] = state;
			}
		}
		this.store.setState(runtime, true);
	}

	/** Sync ALL paths but only write entries whose state actually changed.
	 *  Used by validateAll, resetValidation, and repeat cardinality
	 *  changes, where many fields are touched but most states don't
	 *  change. */
	private syncAllPathsSelectively(): void {
		if (!this.engine || this.rebuilding) return;
		const engineState = this.engine.store.getState();
		const currentRuntime = this.store.getState();
		const updates: RuntimeStoreState = {};
		let hasChanges = false;

		for (const [path, newState] of Object.entries(engineState)) {
			for (const key of this.runtimeKeysFor(path)) {
				const oldState = currentRuntime[key];
				if (!oldState || !fieldStatesEqual(oldState, newState)) {
					updates[key] = newState;
					hasChanges = true;
				}
			}
		}

		if (hasChanges) {
			this.store.setState(updates);
		}
	}

	/** Sync specific paths to the runtime store. The primary sync method —
	 *  used after every targeted operation. Only writes entries whose
	 *  state actually changed. */
	private syncPathsToStore(paths: string[]): void {
		if (!this.engine || this.rebuilding) return;
		const engineState = this.engine.store.getState();
		const currentRuntime = this.store.getState();
		const updates: RuntimeStoreState = {};
		let hasChanges = false;

		for (const path of paths) {
			const newState = engineState[path];
			if (!newState) continue;
			for (const key of this.runtimeKeysFor(path)) {
				const oldState = currentRuntime[key];
				if (!oldState || !fieldStatesEqual(oldState, newState)) {
					updates[key] = newState;
					hasChanges = true;
				}
			}
		}

		if (hasChanges) {
			this.store.setState(updates);
		}
	}
}
