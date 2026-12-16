/**
 * User-facing mutation API for the BlueprintDoc store — domain-native.
 *
 * Every consumer that edits a module, form, or field calls this hook
 * and dispatches via the returned action object. All signatures take
 * uuid-first parameters and domain types (`Field`, `Form`, `Module`).
 * `updateField` is per-kind: callers pass the target field's `kind` so
 * the patch type narrows to that variant's partial shape — see the
 * method signature below for the contract.
 *
 * Internally, each method:
 *   1. Reads the CURRENT doc via `store.getState().doc` (not the
 *      snapshot at hook construction) so uuid validation always targets
 *      the freshest state, even after intervening mutations.
 *   2. Validates the uuid exists in the current doc (form, field, or
 *      module entity map).
 *   3. Dispatches a `Mutation` through the gated store write path, which
 *      the reducer in `lib/doc/mutations/index.ts` applies to an Immer
 *      draft of the document. `moveField` is the sole builder
 *      action that consumes reducer metadata.
 *
 * Missing references (unknown uuid) are silently swallowed with a
 * `console.warn`. The engine behaved the same way: no-op rather than
 * throw, so the UI never crashes on a stale selection held over a
 * reload or undo.
 *
 * **Every dispatch is gated.** Before any batch reaches `applyMany`, it
 * runs through the shared commit verdict
 * (`lib/doc/commitVerdicts.ts::mutationCommitVerdict` — the
 * `identifierVerdicts` pattern generalized to the whole validator). An
 * edit whose complete resulting candidate has any validator finding is
 * rejected: nothing dispatches, the rejection surfaces each finding's CONCISE
 * builder copy (`userFacingErrors` — the SA keeps the verbose
 * `ValidationError.message`), and the method returns its no-op shape.
 * Undo/redo (the temporal store), hydration (`load`), the agent stream
 * (`streamDispatcher`), and replay all write through other paths and
 * deliberately bypass this gate — they replay already-committed
 * states.
 */

"use client";

import { useContext, useMemo } from "react";
import { v4 as uuidv4 } from "uuid";
import type { CaseDisplaySurface } from "@/components/builder/case-list-config/workspaceProjection";
import { BlueprintAuthoringLanguageContext } from "@/lib/doc/authoringLanguageContext";
import { builderWriteAdmission } from "@/lib/doc/builderWriteAdmission";
import { reorderDetailTabFields } from "@/lib/doc/caseDetailTabMutations";
import { retireCaseFormContextTile } from "@/lib/doc/caseFormContextMutations";
import {
	type CaseListRegistrationDependentsPlan,
	planCaseListRegistrationDependentsOnRemove,
	stopOfferingDependentsMutations,
} from "@/lib/doc/caseListRegistrationDependents";
import {
	type CaseTypeRetirement,
	planCaseTypeRetirementOnRemove,
	planCaseTypeRetirementOnRetype,
} from "@/lib/doc/caseTypeRetirement";
import {
	mutationCommitVerdict,
	mutationCommitVerdictWithPrevalidation,
	preparedCommitVerdictWithPrevalidation,
} from "@/lib/doc/commitVerdicts";
import { planDatetimeSplit } from "@/lib/doc/datetimeSplit";
import { deepEqual } from "@/lib/doc/deepEqual";
import { automationChangesForUpdate } from "@/lib/doc/diffDocsToMutations";
import { duplicateFieldMutations } from "@/lib/doc/duplicateFieldMutations";
import { planFieldMoveCaseWrites } from "@/lib/doc/fieldCaseWriteMutations";
import type { FieldPath } from "@/lib/doc/fieldPath";
import { planFieldRemoval } from "@/lib/doc/fieldRemovalMutations";
import { fieldSlotAfter } from "@/lib/doc/fieldSlot";
import {
	formRecordNameMutations,
	type PreparedFormRecordName,
} from "@/lib/doc/formRecordName";
import type { FormSectionPlan } from "@/lib/doc/formSectionMutations";
import {
	moduleCaseTypeChangeMutations,
	planFormTypeChange,
} from "@/lib/doc/formTypeMutations";
import { findRenameSiblingConflict } from "@/lib/doc/identifierVerdicts";
import { type IdentityMove, withIdentityMoves } from "@/lib/doc/identityMoves";
import {
	choicePreservationFor,
	planKindConversion,
} from "@/lib/doc/kindConversionCascade";
import {
	type LookupCommitState,
	useLookupCommitState,
} from "@/lib/doc/lookupCommitContext";
import { planModuleChildDependentsOnRemove } from "@/lib/doc/moduleDependents";
import {
	type ModuleAuthoringPatch,
	modulePatchMutations,
} from "@/lib/doc/modulePatchMutations";
import { applyMutations } from "@/lib/doc/mutations";
import {
	notifyPreservedChoices,
	notifyRefusedSplit,
	notifyRejectedCommit,
} from "@/lib/doc/mutations/notify";
import {
	addLocationPropertyMutations,
	addOrganizationLevelMutations,
	removeLocationPropertyMutations,
	removeOrganizationLevelPlan,
	setPersonaLocationsMutations,
} from "@/lib/doc/organizationMutations";
import type {
	IdentityMoveOrigin,
	PendingIdentityMoveSlot,
} from "@/lib/doc/pendingIdentityMove";
import {
	type BuilderLanguageMutationProjection,
	projectBuilderLanguageMutations,
} from "@/lib/doc/projectBuilderLanguageMutations";
import {
	BlueprintDocContext,
	type BlueprintDocStore,
	BlueprintEditableContext,
} from "@/lib/doc/provider";
import {
	caseListModuleMutations,
	caseTypeCatalogMutations,
	formScaffoldMutations,
	sharedFormMutations,
	surveyModuleMutations,
} from "@/lib/doc/scaffolds";
import { planFormDependentsOnRemove } from "@/lib/doc/sharedFormDependents";
import type {
	BlueprintDoc,
	Mutation,
	MutationResult,
	Uuid,
} from "@/lib/doc/types";
import { userFacingErrors } from "@/lib/doc/userFacingErrors";
import {
	addPersonaMutations,
	addUserTypeMutations,
	planAddUserProperty,
	planUpdateUserProperty,
	type RemoveUserPropertyPlan,
	removePersonaMutations,
	removeUserPropertyPlan,
	removeUserTypePlan,
	type UserPropertyPlan,
	updatePersonaMutations,
	updatePersonaValueMutations,
	updateUserTypeMutations,
	updateUserTypeValueMutations,
} from "@/lib/doc/userMutations";
import {
	type AppSettingsPatch,
	type Automation,
	type AutomationSchedule,
	asUuid,
	type CaseProperty,
	CONNECT_ROLES,
	type CommitOutcome,
	type ConnectRole,
	DEFAULT_SELECT_OPTIONS,
	type Field,
	type FieldKind,
	type FieldPatchFor,
	type Form,
	type FormIconRef,
	type FormOtherwise,
	type FormType,
	fieldRegistry,
	findAuthoredBlueprintIdentity,
	type LocationProperty,
	type MediaAssetId,
	type ModuleIconRef,
	menuFormUuidsOf,
	moduleHasCaseListMenuItem,
	type OrganizationLevel,
	ownRecordValue,
	type Persona,
	resolveAppLanguage,
	type UserProperty,
	type UserType,
} from "@/lib/domain";
import {
	canAskConnectRecipient,
	connectRecipientRule,
} from "@/lib/domain/connectRecipientRule";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { freeQuestionId } from "@/lib/domain/questionId";
import { settledEditOf } from "@/lib/domain/settled";
import { BuilderSessionContext } from "@/lib/session/provider";
import { pendingIdentityMoveSlot } from "@/lib/session/store";
import {
	listedFormMenuMutations,
	listedFormVisibilityMutation,
} from "../scaffolds";
import { offerSearchNameMutations } from "../searchResultsNaming";
import {
	changeListedMenuSource,
	withListedMenuHierarchy,
} from "../sharedMenuHierarchy";

/**
 * Outcome of an entity-adding dispatch: the minted uuid on success, the
 * gate's findings on a rejection (`messages` empty for a silent no-op —
 * an unresolvable parent/target the dispatch couldn't act on).
 */
export type AddCommitOutcome =
	| { ok: true; uuid: Uuid }
	| { ok: false; messages: string[] };

export interface StructuredCommitFinding {
	readonly code: string;
	readonly scope: "app" | "module" | "form" | "field";
	readonly location: {
		readonly moduleUuid?: Uuid;
		readonly moduleName?: string;
		readonly formUuid?: Uuid;
		readonly formName?: string;
		readonly fieldUuid?: Uuid;
		readonly fieldId?: string;
		readonly field?: string;
	};
	readonly details?: Readonly<Record<string, string>>;
}

export type StructuredCommitOutcome =
	| {
			readonly ok: true;
			/** The held identities the reviewed batch moves, with the holds
			 *  their moves need appended to it; absent where it moves none. A
			 *  surface that reviews a batch states them in its own dialog and
			 *  confirms through `commitStated`. */
			readonly identityMoves?: readonly IdentityMove[];
	  }
	| {
			readonly ok: false;
			readonly messages: string[];
			readonly findings?: readonly StructuredCommitFinding[];
	  };

/** How `guardedApply` treats a batch the gate admits: commit it (stating any
 *  identity move first), only review it, or commit a batch whose moves the
 *  person has already been shown. */
type GuardedMode = "commit" | "review" | "stated";

/**
 * What `guardedApply` dispatches: a batch, or an authored batch with the
 * rewrites that keep the document's reads meaning what they meant
 * (`followUps`). The worker-language lens shapes only `authored`, moving
 * edited wording into a translation; a follow-up changes which identity a
 * read names or turns a read into its value, never the wording, so it is a
 * source-document change in every language. It is planned over the shaped
 * authored batch and sent as it is.
 */
type GuardedBatch =
	| readonly Mutation[]
	| {
			readonly authored: readonly Mutation[];
			readonly followUps: (
				doc: BlueprintDoc,
				authored: readonly Mutation[],
			) => readonly Mutation[];
	  };

function isMutationList(batch: GuardedBatch): batch is readonly Mutation[] {
	return Array.isArray(batch);
}

/**
 * A field edit with the choice reads it would strand kept as their values
 * (`kindConversionCascade.ts::planChoicePreservation`), planned over the
 * authored edit as the worker-language lens shapes it. The count is read
 * after the dispatch.
 */
function choicePreservingBatch(authored: readonly Mutation[]): {
	readonly batch: GuardedBatch;
	readonly preservedChoiceCount: () => number;
} {
	let preservedChoiceCount = 0;
	return {
		batch: {
			authored,
			followUps: (doc, shaped) => {
				const plan = choicePreservationFor(doc, shaped);
				preservedChoiceCount = plan.preservedChoiceCount;
				return plan.mutations;
			},
		},
		preservedChoiceCount: () => preservedChoiceCount,
	};
}

/** A worker-information write with the reads it rebinds as follow-ups, so
 *  the worker-language lens never reads a rebind as a translation edit. */
function userPropertyBatch(plan: UserPropertyPlan): GuardedBatch {
	return { authored: [plan.write], followUps: () => plan.rebind };
}

type GuardedApplyResult =
	| {
			ok: true;
			results: MutationResult[];
			identityMoves: readonly IdentityMove[];
	  }
	| {
			ok: false;
			messages: string[];
			findings?: readonly StructuredCommitFinding[];
			/** The batch moves a held identity and waits in the
			 *  identity-move dialog; nothing committed and nothing was
			 *  refused, so a caller treats it as a no-op. */
			deferred?: true;
	  };

/** A builder without a session to hold the identity-move dialog cannot state
 *  a move, so it does not make one. */
const IDENTITY_MOVE_UNSTATED_MESSAGE =
	"This change moves where CommCare HQ keeps some answers, and Nova can only make it once you have seen where they go. Open the app in the builder to make it.";

/** Automation editor outcome. Gate failures retain their structured findings
 * so the complete-rule surface can associate app-wide validation with the
 * exact canonical automation path instead of flattening it to footer copy. */
export type AutomationCommitOutcome =
	| { ok: true }
	| {
			ok: false;
			messages: string[];
			findings?: readonly StructuredCommitFinding[];
	  };

export type AddAutomationCommitOutcome =
	| { ok: true; uuid: Uuid }
	| Exclude<AutomationCommitOutcome, { ok: true }>;

/**
 * A patch over one user-collection entity: any subset of its mutable
 * slots, with a cleared optional slot spelled `null` (JSON drops
 * `undefined`, so `null` is the only clear that survives the wire).
 * `uuid` and `order` never appear — the first is the patch's key, the
 * second is sequence, which these surfaces do not reorder.
 */
export type UserEntityPatch<T> = {
	[K in Exclude<keyof T, "uuid" | "order">]?: T[K] | null;
};

export type { CommitOutcome };

const COMMITTED: CommitOutcome = { ok: true };

/**
 * Preserve top-level clears on the JSON mutation wire.
 *
 * Builder call sites should spell a clear as `null`, but optional TypeScript
 * properties can still carry an explicit `undefined` from a generic control.
 * The reducer understands that value in memory; JSON drops the key and turns
 * the accepted command into a no-op. Normalize at the authoring boundary so a
 * clear can never be recorded in a shape persistence cannot replay.
 */
function jsonStableClearPatch(
	patch: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(patch).map(([key, value]) => [
			key,
			value === undefined ? null : value,
		]),
	);
}

/** The silent-no-op rejection (a stale uuid, nothing dispatched). */
const NOOP_REJECTION: CommitOutcome & { ok: false } = {
	ok: false,
	messages: [],
};

/**
 * Result of a field-id edit.
 *
 * `conflict: true` means the peer-aware sibling verdict stopped the command.
 * `rejected` means the whole-document commit gate stopped it. An empty result
 * means either success or a stale UUID no-op; callers that need to present a
 * rejection use those two explicit arms.
 */
export interface FieldRenameResult {
	conflict?: true;
	/** Present when the commit gate rejected the rename — the findings'
	 *  person-to-person messages. The rename never ran; the caller keeps
	 *  the user's typed id on screen and surfaces these inline. */
	rejected?: string[];
}

/**
 * Result of a `duplicateField` dispatch.
 *
 * Returns the clone's new path and UUID so callers can focus the new
 * field in the UI immediately. Computed by diffing parent order
 * arrays before and after the dispatch (the reducer itself doesn't
 * return the new uuid). `undefined` if the dispatch was a no-op.
 */
export interface DuplicateFieldResult {
	newPath: FieldPath;
	newUuid: string;
}

type ModuleUpdatePatch = ModuleAuthoringPatch;
type FormMutationPatch = Extract<Mutation, { kind: "updateForm" }>["patch"];
type FormAuthoringPatch = FormMutationPatch & {
	/** Form display names persist through the identity-specific rename kind. */
	name?: Form["name"];
};
type NewFormAuthoringInput = Omit<Form, "uuid"> & {
	uuid?: string;
};

/**
 * The full mutation surface returned by `useBlueprintMutations()`.
 *
 * All signatures take UUID identities directly. Callers read UUIDs from
 * `useLocation()` or direct doc-store subscriptions, then pass them here.
 */
export interface BlueprintMutations {
	// ── Field mutations ───────────────────────────────────────────────────
	/**
	 * Insert a new field into a parent container (form or group/repeat).
	 *
	 * Returns the minted uuid on success so callers can drive selection
	 * or navigation, and the honest rejection otherwise — never a
	 * fabricated sentinel a caller could mistake for an identity.
	 *
	 * Accepts a Field without uuid — the hook mints one with
	 * `uuid`'s v4. Callers that already own a uuid (e.g. the
	 * replay stream) can pass it through the optional `uuid` field on the
	 * input object and it will be used verbatim.
	 */
	addField: <K extends FieldKind>(
		parentUuid: Uuid,
		field: { kind: K } & Omit<Extract<Field, { kind: K }>, "uuid" | "kind"> & {
				uuid?: string;
			},
		opts?: {
			afterUuid?: Uuid;
			beforeUuid?: Uuid;
			atIndex?: number;
		},
	) => AddCommitOutcome;
	/** Insert a repeated delivery and the worker's required, unique recipient
	 * question in one undoable edit. Both IDs are ordinary editable fields. */
	addDeliveryWithRecipient: (
		parentUuid: Uuid,
		id: string,
		atIndex: number,
	) => AddCommitOutcome;
	/**
	 * Update fields on an existing field entity. Callers pass `undefined` for
	 * any field value to clear it — no `null` coercion needed.
	 *
	 * The signature takes the target field's `kind` as a generic parameter
	 * (`targetKind`) and types `patch` against that variant's schema-
	 * declared properties. A patch with a key the kind doesn't carry — e.g.
	 * `{ label }` against a hidden field, which has no `label` — is a
	 * compile error at the call site rather than a silently-dropped key at
	 * runtime. The reducer reads `targetKind` to discriminate the patch
	 * against the field's current kind; a patch built for a kind the field
	 * has since converted away from is treated as stale and skipped.
	 */
	updateField: <K extends FieldKind>(
		uuid: Uuid,
		targetKind: K,
		patch: FieldPatchFor<K>,
	) => CommitOutcome;
	/**
	 * Remove a field (and its subtree). `ok: false` when it didn't
	 * dispatch — an unknown uuid (empty `messages`), or the commit gate
	 * rejecting a removal that would take the app incomplete (e.g.
	 * deleting a form's only field on a complete app). Callers that
	 * follow up with selection moves gate on `ok` so the UI never
	 * deselects a field that's still there.
	 */
	removeField: (uuid: Uuid) => CommitOutcome;
	renameField: (uuid: Uuid, newId: string) => FieldRenameResult;
	moveField: (
		uuid: Uuid,
		opts: {
			where?: "screen" | "submission";
			toParentUuid?: Uuid;
			afterUuid?: Uuid;
			beforeUuid?: Uuid;
			toIndex?: number;
		},
	) => CommitOutcome;
	duplicateField: (uuid: Uuid) => DuplicateFieldResult | undefined;
	/**
	 * Commit a section plan (`lib/doc/formSectionMutations.ts`) as one
	 * gated batch. A refused plan commits nothing and returns its reason;
	 * a committed one returns the form's root sections in page order.
	 */
	applyFormSectionPlan: (
		plan: FormSectionPlan,
	) => CommitOutcome & { sectionUuids?: readonly Uuid[] };
	/**
	 * Convert a field to a different kind atomically.
	 *
	 * Unlike the ad-hoc `saveField("kind", ...)` path it replaces, this
	 * dispatches a `convertField` mutation that runs the kind swap inside
	 * the reducer — one atomic undo entry, one clean event log entry, and
	 * the schema-driven key reconciliation handles options / validation /
	 * hint preservation per kind's Zod schema.
	 *
	 * Silently no-ops when the uuid is unknown or when the source kind
	 * equals the target kind.
	 */
	convertField: (uuid: Uuid, toKind: FieldKind) => CommitOutcome;
	/**
	 * Ask for a date-and-time question's date and time separately: the
	 * planner (`lib/doc/datetimeSplit.ts::planDatetimeSplit`) inserts a date
	 * question and a time question before it and turns it into a Hidden
	 * Value that joins them, so every reader keeps reading one date and
	 * time. One gated batch, one undo step. Two people splitting the same
	 * question mint the same derived identities, so the second save meets
	 * the server's conflict rather than four questions.
	 */
	splitDatetimeQuestion: (
		uuid: Uuid,
	) =>
		| { ok: true; dateUuid: Uuid; timeUuid: Uuid }
		| { ok: false; messages: string[] };
	/**
	 * Insert a date and a time as two questions joined in a Hidden Value: a
	 * date-and-time question added and split in one batch, so the gate sees
	 * only the split shape and the insertion commits in an app that runs in
	 * Web Apps, where a date-and-time question can't. One undo removes all
	 * three. `uuid` is the joining Hidden Value's.
	 */
	addDatetimeAsTwoQuestions: (
		parentUuid: Uuid,
		field: { id: string; label: string },
		opts?: { atIndex?: number },
	) =>
		| { ok: true; uuid: Uuid; dateUuid: Uuid; timeUuid: Uuid }
		| { ok: false; messages: string[] };

	// ── Form mutations ────────────────────────────────────────────────────
	/** Insert a new form into a module. Returns the minted uuid on
	 *  success, the rejection otherwise. Accepts a form without a uuid —
	 *  the hook mints one for the new entity. */
	addForm: (moduleUuid: Uuid, form: NewFormAuthoringInput) => AddCommitOutcome;
	/**
	 * Update non-Connect fields on an existing form. Patches use camelCase
	 * domain property names (e.g. `closeCondition`, `postSubmit`). Connect
	 * participation is deliberately absent: only the exact app-wide target
	 * planner may add or remove a participant.
	 */
	updateForm: (uuid: Uuid, patch: FormAuthoringPatch) => CommitOutcome;
	setFormRecordName: (
		uuid: Uuid,
		value: Expression,
		prepared?: Pick<PreparedFormRecordName, "slot">,
	) => CommitOutcome;
	/**
	 * Set or clear form menu media via the dedicated null-carrying mutation
	 * so clears survive JSON replay.
	 */
	setFormMedia: (
		uuid: Uuid,
		media: { icon: FormIconRef | null; audioLabel: MediaAssetId | null },
	) => CommitOutcome;
	/**
	 * Set or clear (`null`) where the form goes when no destination that may
	 * not run runs. The commit gate refuses an otherwise beside no such
	 * destination; the planners in `lib/doc/formLinkMutations.ts` pair it
	 * with the destinations that need it.
	 */
	setFormOtherwise: (
		formUuid: Uuid,
		otherwise: FormOtherwise | null,
	) => CommitOutcome;
	removeForm: (uuid: Uuid) => CommitOutcome;

	// ── Module mutations ──────────────────────────────────────────────────
	updateModule: (uuid: Uuid, patch: ModuleUpdatePatch) => CommitOutcome;
	/**
	 * Move one visible case-list column to its final index on Results or
	 * Details. Computes a fractional key from the freshest store snapshot and
	 * dispatches exactly one surface-specific move mutation; neighboring rows
	 * are never resequenced.
	 */
	moveColumnOnSurface: (
		moduleUuid: Uuid,
		uuid: Uuid,
		surface: CaseDisplaySurface,
		toIndex: number,
	) => CommitOutcome;
	/**
	 * Move one search field to its final index using the freshest store
	 * snapshot. Writes only the moved input's fractional key so a concurrent
	 * gesture on another input survives guarded replay.
	 */
	moveSearchInputToIndex: (
		moduleUuid: Uuid,
		uuid: Uuid,
		toIndex: number,
	) => CommitOutcome;
	/**
	 * Set or clear the module menu-tile media (home-screen `icon` +
	 * `audioLabel`) via the dedicated null-carrying mutation. Mirrors
	 * `setFormMedia`: the generic `updateModule` patch encodes a clear as
	 * `{ key: undefined }`, which `JSON.stringify` DROPS on the SSE wire —
	 * the cleared slot would never reach the client doc and the stale ref
	 * would survive. The `setModuleMedia` kind carries an explicit
	 * `MediaAssetId | null` per slot (which survives JSON) and maps `null →
	 * undefined` inside the reducer, so both set and clear round-trip.
	 */
	setModuleMedia: (
		uuid: Uuid,
		media: { icon: ModuleIconRef | null; audioLabel: MediaAssetId | null },
	) => CommitOutcome;
	/** Reorder inside the current sibling group or explicitly reparent in one
	 * candidate-state mutation. `after` is a sibling in the effective group. */
	moveModule: (
		uuid: Uuid,
		placement: {
			readonly after: Uuid | null;
			readonly parentModuleUuid?: Uuid | null;
		},
	) => CommitOutcome;
	removeModule: (uuid: Uuid) => CommitOutcome;

	// ── Compound creators (atomic, born-valid) ───────────────────────────
	/**
	 * Create a case-list module in one gated batch, born as a VIEWER: its
	 * case list as a menu entry, a `Name` case-list column and NO form. A new
	 * `caseType` is declared in `doc.caseTypes` (empty properties) so the Name
	 * column's standard property resolves; a form added afterward sits beside
	 * the entry. Returns the new module's uuid for navigation.
	 */
	// ── Worker information, roles, personas ──────────────────────────────
	//
	// Every one dispatches the planner from `lib/doc/userMutations.ts`, so a
	// removal's cleanup (rewriting the value bags that named a removed
	// property) and its refusal (a role personas still hold) are decided in
	// one place rather than per call site.

	/** Add a piece of worker information to the app's catalog. */
	addUserProperty: (
		property: Omit<UserProperty, "uuid" | "order">,
	) => AddCommitOutcome;
	/** Change one piece of worker information. A cleared slot is `null`. */
	updateUserProperty: (
		uuid: Uuid,
		patch: UserEntityPatch<UserProperty>,
	) => CommitOutcome;
	/** Remove a piece of worker information and every value recorded
	 *  against it, as one batch. Refused while a condition/calculation
	 *  references its stable identity. */
	removeUserProperty: (uuid: Uuid) => CommitOutcome;
	/** Read the same live preflight the removal dispatch enforces. */
	inspectUserPropertyRemoval: (uuid: Uuid) => RemoveUserPropertyPlan;

	/** Add a role. */
	addUserType: (userType: Omit<UserType, "uuid" | "order">) => AddCommitOutcome;
	/** Change a role's name, description, or default values. */
	updateUserType: (
		uuid: Uuid,
		patch: UserEntityPatch<UserType>,
	) => CommitOutcome;
	/** Set or remove one role default without replacing its sibling values. */
	updateUserTypeValue: (
		uuid: Uuid,
		userPropertyUuid: Uuid,
		value: string | undefined,
	) => CommitOutcome;
	/** Remove a role. Refused, with the personas named, while any persona
	 *  still holds it. */
	removeUserType: (uuid: Uuid) => CommitOutcome;

	/** Add a persona. */
	addPersona: (persona: Omit<Persona, "uuid" | "order">) => AddCommitOutcome;
	/** Change a persona's name, role, or value overrides. */
	updatePersona: (uuid: Uuid, patch: UserEntityPatch<Persona>) => CommitOutcome;
	/** Set or remove one persona override without replacing its siblings. */
	updatePersonaValue: (
		uuid: Uuid,
		userPropertyUuid: Uuid,
		value: string | undefined,
	) => CommitOutcome;
	/** Remove a persona. Case rows it owns are deliberately left alone. */
	removePersona: (uuid: Uuid) => CommitOutcome;

	/** Add or edit the app-authored shape of its organization. */
	addOrganizationLevel: (
		level: Omit<OrganizationLevel, "uuid">,
	) => AddCommitOutcome;
	updateOrganizationLevel: (
		uuid: Uuid,
		patch: Omit<UserEntityPatch<OrganizationLevel>, "code">,
	) => CommitOutcome;
	removeOrganizationLevel: (
		uuid: Uuid,
		occupiedLevelUuids?: ReadonlySet<string>,
	) => CommitOutcome;
	addLocationProperty: (
		property: Omit<LocationProperty, "uuid">,
	) => AddCommitOutcome;
	updateLocationProperty: (
		uuid: Uuid,
		patch: UserEntityPatch<LocationProperty>,
	) => CommitOutcome;
	removeLocationProperty: (uuid: Uuid) => CommitOutcome;
	/** Human-applied HQ automation authoring. Nested values already carry their
	 * stable UUIDs; every subsequent item edit is a distinct merge unit. */
	addAutomation: (automation: Automation) => AddAutomationCommitOutcome;
	replaceAutomation: (
		automation: Automation,
		expectedFingerprint?: string,
	) => AutomationCommitOutcome;
	updateAutomation: (
		mutation: Omit<Extract<Mutation, { kind: "updateAutomation" }>, "kind">,
	) => CommitOutcome;
	removeAutomation: (uuid: Uuid, expectedFingerprint?: string) => CommitOutcome;
	editAutomationItem: (
		mutation: Extract<Mutation, { kind: "editAutomationItem" }>,
	) => CommitOutcome;
	setAutomationSchedule: (
		uuid: Uuid,
		schedule: AutomationSchedule,
	) => CommitOutcome;
	updateAutomationSchedule: (
		uuid: Uuid,
		patch: Extract<Mutation, { kind: "updateAutomationSchedule" }>["patch"],
	) => CommitOutcome;
	/** Set a persona's primary place followed by any additional places. */
	setPersonaLocations: (
		personaUuid: Uuid,
		locationIds: readonly string[],
	) => CommitOutcome;

	createListedFormMenu: (args: {
		menuUuid: Uuid;
		name?: string;
		parentModuleUuid?: Uuid;
		after?: Uuid | null;
	}) => AddCommitOutcome;
	setListedMenuSource: (
		route: Uuid,
		previous: Uuid,
		source: Uuid,
	) => CommitOutcome;
	setFormListed: (
		route: Uuid,
		source: Uuid,
		form: Uuid,
		included: boolean,
	) => CommitOutcome;

	createCaseListModule: (args: {
		caseType: string;
		name?: string;
		parentModuleUuid?: Uuid;
		after?: Uuid | null;
	}) => AddCommitOutcome;
	/** Create a survey/menu module (no case type) born with one survey form and
	 *  a starter question — the smallest valid module, since CommCare rejects a
	 *  menu with no forms and no case list. Returns the new module's uuid. */
	createSurveyModule: (args?: {
		name?: string;
		parentModuleUuid?: Uuid;
		after?: Uuid | null;
	}) => AddCommitOutcome;
	/**
	 * Create a new form of `type` in a module, born with a default first
	 * field (a `case_name` writer for registration, else a text question), in
	 * one gated batch. A bare case list keeps its case list entry beside the
	 * new form. Returns the new form's uuid for navigation.
	 */
	createSharedForm: (
		moduleUuid: Uuid,
		parentUuid: Uuid,
		index?: number,
	) => AddCommitOutcome;
	createForm: (
		moduleUuid: Uuid,
		type: FormType,
		index?: number,
	) => AddCommitOutcome;

	// ── App-level ─────────────────────────────────────────────────────────
	/**
	 * Change the app name.
	 */
	updateApp: (patch: { app_name: string }) => CommitOutcome;
	/**
	 * Set or clear the app-level logo (the single image shown on the
	 * web-apps login + home screens) via the dedicated null-carrying
	 * mutation. The doc's `logo` slot is `.optional()`, not `.nullable()`,
	 * so a clear must DROP the key rather than store a literal `null` the
	 * schema rejects — and the SSE wire would silently lose an
	 * `undefined`-valued clear. Passing an explicit `MediaAssetId | null` (set
	 * vs clear) keeps the intent on the wire; the reducer maps `null →
	 * undefined` so the cleared key falls off the doc. Takes no uuid —
	 * the logo is a single app-level slot, so there is no entity to
	 * validate.
	 */
	setAppLogo: (logo: MediaAssetId | null) => CommitOutcome;
	/**
	 * Change one or both app settings. The patch names only the keys it
	 * changes, so a switch that sets one never writes over a peer's change to
	 * the other.
	 */
	setConnectRole: (role: ConnectRole, enabled: boolean) => CommitOutcome;
	setAppSettings: (settings: AppSettingsPatch) => CommitOutcome;
	/**
	 * Rename one or more case properties app-wide as one simultaneous,
	 * batch-exclusive relation. This is the only builder mutation that changes
	 * property identity; a question's "Saves to" edit retargets only its own
	 * writes.
	 */
	renameCaseProperties: (
		renames: readonly {
			readonly caseType: string;
			readonly from: string;
			readonly to: string;
		}[],
	) => CommitOutcome;
	/**
	 * Update a single property on a case type's property list.
	 *
	 * Reads the current `caseTypes` from the doc, finds the matching case
	 * type by name and property by name, merges the updates, and dispatches one
	 * granular `setCaseProperty`. Silently no-ops if the case type or property
	 * doesn't exist (fail-open, consistent with other mutation methods).
	 */
	updateCaseProperty: (
		caseTypeName: string,
		propertyName: string,
		updates: Partial<Omit<CaseProperty, "name">>,
	) => CommitOutcome;

	// ── Batch ─────────────────────────────────────────────────────────────
	/**
	 * Dispatch multiple mutations in a single atomic undo snapshot. Used
	 * by compound edits (rename-case-property, switch-connect-mode, etc.)
	 * that need to coordinate several doc changes without fragmenting
	 * history.
	 *
	 * Returns the reducer's positional `undefined` entries in input order.
	 */
	applyMany: (mutations: Mutation[]) => MutationResult[];
	/**
	 * Commit an atomic batch when the caller needs an honest success outcome
	 * before changing local UI state (for example, selecting a newly-added
	 * search row). Unlike `applyMany`, this does not expose reducer metadata.
	 */
	commitMany: (mutations: Mutation[]) => CommitOutcome;
	/**
	 * Evaluate the exact batch the Builder is considering without committing
	 * it. Review dialogs use this to explain the bounded candidate's findings
	 * before offering a confirm action; the eventual commit evaluates again
	 * against the freshest document.
	 */
	reviewMany: (mutations: Mutation[]) => StructuredCommitOutcome;
	/**
	 * Commit a batch whose identity moves the person has been shown: the
	 * identity-move dialog's **Make the change**, or a review dialog that
	 * listed the moves `reviewMany` returned. The gate runs again over the
	 * freshest document and the batch commits as one undo step; an `undo` or
	 * `redo` origin commits it as that history step instead. Clears the
	 * waiting batch either way, since the dialog that showed it is done.
	 */
	commitStated: (
		mutations: readonly Mutation[],
		origin?: IdentityMoveOrigin,
	) => CommitOutcome;
}

/**
 * The hook's full surface: the announcing dispatch plus its `inline`
 * twin. Same methods, same gate, one difference — a rejection from an
 * `inline.*` call is NOT announced via the error toast, because the call
 * site renders the returned outcome beside the control (inline notice,
 * editor tooltip, dialog footer). One rejection, one presentation: a
 * surface that shows the finding contextually dispatches through
 * `inline`; everything else stays on the announcing flavor so a refused
 * edit can never disappear silently.
 */
export type GatedBlueprintMutations = BlueprintMutations & {
	inline: BlueprintMutations;
};

/**
 * Warning for silent no-ops.
 *
 * Every mutation method bails out silently when a UUID cannot be found in
 * the current document, so a stale selection racing a reload cannot crash
 * the tree. We still want visibility into failed lookups so bugs do not hide
 * behind that fail-open contract.
 *
 * `console.warn`, not the structured logger: this hook is client-only,
 * and the logger's production path writes to `process.stdout`, which
 * Next's browser process shim doesn't define — it would throw on the
 * exact degraded path (a stale selection racing an agent edit) this
 * warn exists to soften.
 */
function warnUnresolved(
	method: string,
	context: Record<string, unknown>,
): void {
	console.warn(`[useBlueprintMutations.${method}] unresolved uuid`, context);
}

/**
 * Walk from a uuid up to its owning form, joining semantic ids into a
 * slash-delimited path.
 *
 * Reads the store's already-maintained `doc.fieldParent` reverse index
 * directly — rebuilding a parallel Map here would be wasted work (the
 * index is rebuilt atomically by every mutation that touches ordering).
 *
 * Returns `undefined` when the uuid is unreachable (cycle, missing
 * field entity, or the walk never hits a form). The cycle guard is
 * defensive — a well-formed `fieldParent` cannot produce a cycle, but
 * corruption shouldn't hang the UI.
 */
function computePathForUuid(doc: BlueprintDoc, uuid: Uuid): string | undefined {
	const segments: string[] = [];
	let cursor: Uuid | undefined = uuid;
	const visited = new Set<Uuid>();
	while (cursor !== undefined) {
		if (visited.has(cursor)) return undefined;
		visited.add(cursor);
		if (doc.forms[cursor] !== undefined) {
			return segments.reverse().join("/");
		}
		const field = doc.fields[cursor];
		if (!field) return undefined;
		segments.push(field.id);
		// `fieldParent` returns `null` at the form boundary and `undefined` for
		// orphans — both terminate the walk without revisiting.
		const parent: Uuid | null | undefined = doc.fieldParent[cursor];
		cursor = parent ?? undefined;
	}
	return undefined;
}

export function useBlueprintMutations(): GatedBlueprintMutations {
	const store = useContext(BlueprintDocContext);
	if (!store) {
		throw new Error(
			"useBlueprintMutations requires a <BlueprintDocProvider> ancestor",
		);
	}

	/* The single read-only choke point. `false` for a view-only Project member
	 * (the build page resolved their role); every gated dispatch then no-ops
	 * with a view-only explanation, so no canvas affordance can mutate the doc
	 * even if its control wasn't individually hidden. The agent-stream / replay
	 * writers bypass this hook and stay unaffected — a viewer triggers neither. */
	const canEdit = useContext(BlueprintEditableContext);
	const authoringLanguage = useContext(BlueprintAuthoringLanguageContext);
	const lookupCommitState = useLookupCommitState();
	/* The session holds a change waiting in the identity-move dialog. */
	const session = useContext(BuilderSessionContext);

	// The API stays stable while its store and authoring context stay unchanged.
	// Access, language, and lookup-context changes construct an API for that
	// context; each command still reads the current document when dispatched.
	return useMemo(
		() =>
			createBlueprintMutations(store, {
				canEdit,
				authoringLanguage,
				lookupCommitState,
				...(session !== null && {
					identityMoves: pendingIdentityMoveSlot(session),
				}),
			}),
		[store, canEdit, authoringLanguage, lookupCommitState, session],
	);
}

/** The Builder command owner. React supplies its current access/language/catalog
 * context; every command still reads the live store at dispatch time. Keeping
 * construction independent of React also lets command tests use this exact
 * production path without mounting a component to obtain an imperative API. */
export function createBlueprintMutations(
	store: BlueprintDocStore,
	{
		canEdit,
		authoringLanguage,
		lookupCommitState,
		identityMoves,
	}: {
		readonly canEdit: boolean;
		readonly authoringLanguage: string | null;
		readonly lookupCommitState: LookupCommitState;
		/** Where a change that moves a held identity waits for the person
		 *  (the session's identity-move dialog). Without it such a change is
		 *  refused, since nothing could state it. */
		readonly identityMoves?: PendingIdentityMoveSlot;
	},
): GatedBlueprintMutations {
	// Lazy document accessor: reads the freshest document at dispatch time,
	// never at hook construction. This is critical: without it, a mutation
	// made immediately after another would validate against a stale document.
	// It hands every verdict `state.doc`, so the gate's candidate is a
	// document and nothing else.
	const get = () => store.getState().doc;

	/* Two flavors of the same dispatch, differing only in who PRESENTS
	 * a rejection. The default (`announce: true`) shows the findings as
	 * the error toast — the fail-safe for call sites with no contextual
	 * anchor (toggles, deletes, drag moves), where an unannounced
	 * rejection would just vanish. The `inline` flavor returns the
	 * findings without announcing, for call sites that render the
	 * outcome beside the control (the `useCommitField` notices, the
	 * editor tooltips, the Connect dialog footer) — one rejection, one
	 * presentation, never both. */
	const makeApi = (announce: boolean): BlueprintMutations => {
		/* The gated dispatch every method routes through. Runs the shared
		 * commit verdict against the freshest doc; on rejection, shows the
		 * findings and returns `undefined` so the caller maps to its no-op
		 * return shape — the batch never reaches the store. On a pass, the
		 * VALIDATED CANDIDATE commits directly (`commitDoc`) with the
		 * candidate run's own reducer results — one reducer run per
		 * dispatch, and the committed doc is exactly the doc the gate
		 * validated. The batch is then RECORDED: it is the author's
		 * un-persisted intent until the reconciler PUTs it. */
		const guardedApply = (
			batch: GuardedBatch,
			mode: GuardedMode = "commit",
			announceRefusal = announce,
		): GuardedApplyResult => {
			/* The shared pre-verdict admission: view-only access (no user edit
			 * reaches the store — the airtight backstop for any affordance
			 * that wasn't hidden), a lookup catalog that is still loading
			 * or failed to load (the verdict would run under a context that
			 * is not the live one), and a change already waiting in the
			 * identity-move dialog, which the dialog's own commit (`stated`)
			 * resolves. The Connect-mode switch and undo/redo run the same
			 * admission, so all three refuse in one voice. */
			const pending = identityMoves?.read() ?? null;
			const admission = builderWriteAdmission({
				canEdit,
				lookupCommitState,
				identityMovePending: mode !== "stated" && pending !== null,
			});
			if (!admission.ok) {
				if (announceRefusal) notifyRejectedCommit(admission.messages);
				return { ok: false, messages: admission.messages };
			}
			const doc = get();
			/* A menu hierarchy edit carries the listing menus' submenus with
			 * it. A batch it adds nothing to stays the very batch admitted,
			 * so a stated batch commits as the one the dialog showed. */
			const stated = isMutationList(batch) ? batch : batch.authored;
			const listed = withListedMenuHierarchy(doc, stated);
			const authored = listed.length === stated.length ? stated : listed;
			/* The waiting batch was projected into the worker language when
			 * it was dispatched, and the gate admitted it as it stands;
			 * projecting it again would read its own translation writes as
			 * fresh edits. */
			const alreadyProjected =
				mode === "stated" &&
				pending !== null &&
				isMutationList(batch) &&
				deepEqual(pending.batch, batch);
			const snapshotAuthoringLanguage =
				authoringLanguage === null
					? null
					: resolveAppLanguage(doc.localization, authoringLanguage);
			const projected:
				| BuilderLanguageMutationProjection
				| {
						readonly ok: true;
						readonly mutations: readonly Mutation[];
				  } = alreadyProjected
				? { ok: true, mutations: authored }
				: projectBuilderLanguageMutations(
						doc,
						snapshotAuthoringLanguage,
						authored,
					);
			if (!projected.ok) {
				const lines = [projected.message];
				if (announceRefusal) notifyRejectedCommit(lines);
				return { ok: false, messages: lines };
			}
			const mutations = isMutationList(batch)
				? projected.mutations
				: [
						...projected.mutations,
						...batch.followUps(doc, projected.mutations),
					];
			/* Where the edit leaves a held identity unable to stay where a
			 * publish recorded it, the planner appends the move and states it.
			 * Over a document that holds one it prepares the candidate, and the
			 * verdict evaluates that candidate rather than preparing again. */
			const plan = withIdentityMoves(doc, mutations, {
				recorded: store.getState().recordedHolds,
			});
			const verdict =
				plan.prepared === undefined
					? mutationCommitVerdictWithPrevalidation(
							doc,
							plan.batch,
							lookupCommitState.lookupContext,
						)
					: preparedCommitVerdictWithPrevalidation(
							doc,
							plan.prepared,
							lookupCommitState.lookupContext,
						);
			if (!verdict.ok) {
				// Render to the concise BUILDER copy once — both the toast
				// and the returned `CommitOutcome.messages` speak it. The
				// SA path keeps the verbose `ValidationError.message`.
				const lines = userFacingErrors(verdict.findings);
				if (announceRefusal) notifyRejectedCommit(lines);
				return { ok: false, messages: lines, findings: verdict.findings };
			}
			if (mode === "review") {
				return {
					ok: true,
					results: verdict.results,
					identityMoves: plan.moves,
				};
			}
			if (mode === "commit" && plan.moves.length > 0) {
				/* The move is stated before it commits: the admitted batch
				 * waits for the person in the identity-move dialog, and nothing
				 * reaches the store or the reconciler until they make it. */
				if (identityMoves === undefined) {
					const lines = [IDENTITY_MOVE_UNSTATED_MESSAGE];
					if (announceRefusal) notifyRejectedCommit(lines);
					return { ok: false, messages: lines };
				}
				identityMoves.set({
					batch: verdict.mutations,
					moves: plan.moves,
					origin: "edit",
				});
				return { ok: false, messages: [], deferred: true };
			}
			// The candidate commits, and the batch that produced it is kept
			// verbatim. Persistence replays exactly these commands rather than
			// re-deriving them by diffing the committed document against a base.
			store.getState().commitDoc(verdict.nextDoc, verdict.mutations);
			return {
				ok: true,
				results: verdict.results,
				identityMoves: plan.moves,
			};
		};

		/** Project a `guardedApply` result onto the plain commit outcome. */
		const toOutcome = (
			applied: ReturnType<typeof guardedApply>,
		): CommitOutcome => (applied.ok ? COMMITTED : applied);
		/* Removing a form a case list always offers is refused naming each
		 * list. The toast's "Stop offering it" clears the offer on every named
		 * list that still offers the form, in one gated batch on the
		 * announcing flavor, read from the document at the press; the person
		 * then removes the form again. */
		const refuseOfferedRemoval = (
			plan: Extract<CaseListRegistrationDependentsPlan, { kind: "blocked" }>,
		): void => {
			if (!announce) return;
			notifyRejectedCommit([plan.userMessage], {
				label: "Stop offering it",
				onPress: () => {
					const mutations = stopOfferingDependentsMutations(
						get(),
						plan.dependents,
					);
					if (mutations.length > 0) guardedApply(mutations, "commit", true);
				},
			});
		};
		const rejectAutomationConflict = (): CommitOutcome & { ok: false } => {
			const messages = [
				"This automation changed while you were editing it. Close and reopen it to review the latest version.",
			];
			if (announce) notifyRejectedCommit(messages);
			return { ok: false, messages };
		};

		/* A stated undo or redo: the planned batch, with the move the person
		 * was shown, commits as that history step, so the cursor moves and the
		 * other side records the exact inverse of what was applied. */
		const commitStatedHistoryStep = (
			mutations: readonly Mutation[],
			action: "undo" | "redo",
		): CommitOutcome => {
			const admission = builderWriteAdmission({ canEdit, lookupCommitState });
			if (!admission.ok) {
				if (announce) notifyRejectedCommit(admission.messages);
				return { ok: false, messages: admission.messages };
			}
			const state = store.getState();
			const verdict = mutationCommitVerdict(
				state.doc,
				mutations,
				lookupCommitState.lookupContext,
			);
			if (!verdict.ok) {
				const lines = userFacingErrors(verdict.findings);
				if (announce) notifyRejectedCommit(lines);
				return { ok: false, messages: lines };
			}
			if (
				state.applyHistoryStep(action, verdict.mutations, verdict.nextDoc) ===
				undefined
			) {
				const lines = [
					action === "undo"
						? "There is nothing left to undo, so nothing changed."
						: "There is nothing left to redo, so nothing changed.",
				];
				if (announce) notifyRejectedCommit(lines);
				return { ok: false, messages: lines };
			}
			return COMMITTED;
		};

		return {
			addField(parentUuid, field, opts) {
				const doc = get();
				// Verify parent exists — must be either a form or a group/repeat
				// field that can contain children.
				if (
					doc.forms[parentUuid] === undefined &&
					doc.fields[parentUuid] === undefined
				) {
					warnUnresolved("addField", { parentUuid });
					return NOOP_REJECTION;
				}

				// Resolve the requested slot (atIndex / beforeUuid / afterUuid,
				// default append) to the uuid the new field follows.
				const fieldAfter = fieldSlotAfter(doc, parentUuid, {
					index: opts?.atIndex,
					beforeUuid: opts?.beforeUuid,
					afterUuid: opts?.afterUuid,
				});

				// Mint a uuid if the caller didn't supply one. FieldTypePicker
				// and the SA tool handlers pass shapes without uuids and rely on
				// the store to generate identity.
				const maybeUuid = field.uuid;
				const uuid = asUuid(
					typeof maybeUuid === "string" && maybeUuid.length > 0
						? maybeUuid
						: uuidv4(),
				);
				// Field is a discriminated union; the narrowed generic input is a
				// specific variant's Omit — we stamp the uuid and cast via
				// `unknown` because the distributive Omit shape doesn't round-trip
				// back to the full union narrowly (TS limitation around Omit +
				// discriminated unions). Placement rides the mutation, not the
				// entity: where a field goes is the gesture's business, not the
				// field's.
				const entity = {
					...field,
					uuid,
				} as unknown as Field;

				// A new field saves nowhere: where an answer is saved is the
				// writes of the form's case operations, planned separately.
				const applied = guardedApply([
					{
						kind: "addField",
						parentUuid,
						field: entity,
						after: fieldAfter,
					},
				]);
				if (!applied.ok) return applied;
				return { ok: true, uuid };
			},

			addDeliveryWithRecipient(parentUuid, id, atIndex) {
				const doc = get();
				if (!canAskConnectRecipient(doc, parentUuid))
					return {
						ok: false,
						messages: ["This repeat changed. Open it again to add a delivery."],
					};
				const recipient = asUuid(uuidv4()),
					delivery = asUuid(uuidv4());
				const siblingIds = new Set(
					(doc.fieldOrder[parentUuid] ?? []).map((uuid) => doc.fields[uuid].id),
				);
				siblingIds.add(id);
				const applied = guardedApply([
					{
						kind: "addField",
						parentUuid,
						after: fieldSlotAfter(doc, parentUuid, { index: atIndex }),
						field: {
							uuid: recipient,
							kind: "text",
							id: freeQuestionId("recipient_id", siblingIds),
							label: proseText("Person or place ID"),
							required: { kind: "match-all" },
							validate: connectRecipientRule(parentUuid, recipient),
							validate_msg: proseText(
								"Each delivery needs a different person or place ID of up to 255 characters.",
							),
						},
					},
					{
						kind: "addField",
						parentUuid,
						after: recipient,
						field: {
							uuid: delivery,
							kind: "connect_activity",
							id,
							activity: {
								kind: "delivery",
								name: "New delivery",
								entityId: {
									kind: "term",
									term: {
										kind: "field",
										uuid: recipient,
										spelling: "relative",
									},
								},
							},
						},
					},
				]);
				return applied.ok ? { ok: true, uuid: delivery } : applied;
			},

			updateField(uuid, targetKind, patch) {
				const doc = get();
				if (!doc.fields[uuid]) {
					warnUnresolved("updateField", { uuid, targetKind });
					return NOOP_REJECTION;
				}
				// `targetKind` + `patch` are typed against the same variant via
				// the generic, so the spread into the mutation literal lands on
				// the discriminated `updateField` arm without further narrowing.
				// The intermediate cast is required because TypeScript can't
				// match the generic `K` back to the union of literal-keyed arms
				// in `Mutation` — at the value level the shape is structurally
				// identical, but TS treats the union arms as distinct types
				// rather than a parameterized one.
				const preserving = choicePreservingBatch([
					{
						kind: "updateField",
						uuid,
						targetKind,
						patch: jsonStableClearPatch(
							patch as Readonly<Record<string, unknown>>,
						) as FieldPatchFor<typeof targetKind>,
					} as Mutation,
				]);
				const applied = guardedApply(preserving.batch);
				if (applied.ok && preserving.preservedChoiceCount() > 0)
					notifyPreservedChoices(preserving.preservedChoiceCount());
				return toOutcome(applied);
			},

			removeField(uuid) {
				const doc = get();
				if (!doc.fields[uuid]) {
					warnUnresolved("removeField", { uuid });
					return NOOP_REJECTION;
				}
				// Every write of the removed subtree's answers stops in the same
				// batch, before the removal.
				const plan = planFieldRemoval(doc, uuid);
				if (!plan.ok) {
					const messages = [plan.message];
					if (announce) notifyRejectedCommit(messages);
					return { ok: false, messages };
				}
				return toOutcome(guardedApply([...plan.mutations]));
			},

			renameField(uuid, newId) {
				const doc = get();
				const field = doc.fields[uuid];
				if (!field) {
					warnUnresolved("renameField", { uuid });
					return {};
				}

				// Conflict check: reject the rename before dispatching so the
				// UI can surface a "name already taken" message without
				// unwinding a half-applied mutation. Field id is form-local, so
				// the shared verdict checks only this field's sibling scope.
				if (findRenameSiblingConflict(doc, uuid, newId) !== undefined) {
					return { conflict: true };
				}

				// Field ID is an ordinary mutable field slot. Persist exactly
				// the canonical per-kind update command. UUID identity keeps
				// references stable, so every write of its answer still reads
				// it.
				const applied = guardedApply([
					{
						kind: "updateField",
						uuid,
						targetKind: field.kind,
						patch: { id: newId },
					} as Mutation,
				]);
				if (!applied.ok) {
					return { rejected: applied.messages };
				}
				return {};
			},

			moveField(uuid, opts) {
				const doc = get();
				const field = doc.fields[uuid];
				if (!field) {
					warnUnresolved("moveField", { uuid });
					return NOOP_REJECTION;
				}

				// Default destination: the field's current parent (same-parent
				// reorder). Fall back to the field's own uuid as a guard — this
				// is unreachable in practice because every field has a parent
				// entry in `fieldOrder`. Read the parent directly from the
				// store-maintained `fieldParent` reverse index (O(1)).
				const toParentUuid =
					opts.toParentUuid ??
					(opts.where === "submission"
						? field.submissionPlacement?.parent
						: undefined) ??
					doc.fieldParent[uuid] ??
					uuid;

				// Resolve the requested slot to a landing in the destination
				// parent's sequence, excluding the moved field from the neighbour
				// set — a same-parent reorder places it among the OTHER siblings.
				// A submitted answer names only its group: its place among the
				// group's values is the one the form designer writes.
				const after =
					opts.where === "submission"
						? null
						: fieldSlotAfter(
								doc,
								toParentUuid,
								{
									index: opts.toIndex,
									beforeUuid: opts.beforeUuid,
									afterUuid: opts.afterUuid,
								},
								uuid,
							);

				// A write to a case the form creates in one repeat follows the
				// move to the create of the field's new repeat; the form's own
				// case and the worker's record keep theirs, and the gate judges
				// a write read from inside a repeat.
				const rehoming =
					opts.where === undefined
						? planFieldMoveCaseWrites(doc, uuid, toParentUuid)
						: { ok: true as const, mutations: [] };
				if (!rehoming.ok) {
					const messages = [rehoming.message];
					if (announce) notifyRejectedCommit(messages);
					return { ok: false, messages };
				}
				return toOutcome(
					guardedApply([
						{
							kind: "moveField",
							uuid,
							toParentUuid,
							after,
							...(opts.where && { where: opts.where }),
						},
						...rehoming.mutations,
					]),
				);
			},

			applyFormSectionPlan(plan) {
				if (!plan.ok) {
					if (announce) notifyRejectedCommit([plan.reason]);
					return { ok: false, messages: [plan.reason] };
				}
				if (plan.mutations.length === 0) {
					return { ok: true, sectionUuids: plan.sectionUuids };
				}
				const applied = guardedApply(plan.mutations);
				return applied.ok
					? { ok: true, sectionUuids: plan.sectionUuids }
					: applied;
			},

			duplicateField(uuid) {
				const doc = get();
				const plan = duplicateFieldMutations(doc, uuid);
				if (plan === undefined) {
					warnUnresolved("duplicateField", { uuid });
					return undefined;
				}
				if (!guardedApply(plan.mutations).ok) return undefined;

				// The clone's path is read AFTER the commit: the batch may have
				// deduped its id against a sibling, and the path is what the
				// caller navigates to.
				const after = get();
				const clone = after.fields[plan.cloneUuid];
				if (clone === undefined) return undefined;
				const parentUuid = after.fieldParent[plan.cloneUuid] ?? undefined;
				if (parentUuid === undefined) return undefined;
				const parentPath = after.forms[parentUuid]
					? "" // parent is the form root
					: (computePathForUuid(after, parentUuid) ?? "");
				const newPath = (
					parentPath ? `${parentPath}/${clone.id}` : clone.id
				) as FieldPath;

				return { newPath, newUuid: plan.cloneUuid as string };
			},

			convertField(uuid, toKind) {
				const doc = get();
				const field = doc.fields[uuid];
				if (!field) {
					// Include `toKind` so the dev-mode warn disambiguates the caller's
					// intent — a stale UI closure and a drifted SA dispatch present
					// identically without it. Matches the debug payload shape the
					// other multi-arg mutations (updateCaseProperty, etc.) use.
					warnUnresolved("convertField", { uuid, toKind });
					return NOOP_REJECTION;
				}
				const batch: Mutation[] = [];
				// A field converted to hidden keeps a default or a calculation
				// it already carries (a carried default is a set-once value);
				// with neither it is a valid hidden value that stays blank,
				// the way a picker-inserted hidden is born.
				// The property-centric plan (shared with the SA's editField):
				// a case-bound string-scalar conversion carries the
				// property's other writers across in the same batch and
				// re-declares a stale declared data_type — one field at a
				// time can never cross the agreement gate. Select targets
				// whose source has no options get the same starter pair a
				// picker-inserted select is born with, minted fresh per
				// converted field; the user renames them in the inspector.
				const plan = planKindConversion({
					doc,
					field,
					toKind,
					optionsSource: {
						kind: "inline",
						options: DEFAULT_SELECT_OPTIONS.map((option) => ({
							...option,
							uuid: asUuid(uuidv4()),
						})),
					},
				});
				if (!plan.ok) {
					const message =
						plan.blocker.carrier === "case-operation"
							? `This field's case property is also written by case operation “${plan.blocker.id}”. Update or remove that operation before changing the property's data type.`
							: `This field's case property is also captured by a ${fieldRegistry[plan.blocker.kind].label} field in another form, which can't become a ${fieldRegistry[toKind].label}. Convert that field to Text first, then convert this one.`;
					return {
						ok: false,
						messages: [message],
					};
				}
				batch.push(...plan.mutations);
				const preserving = choicePreservingBatch(batch);
				const applied = guardedApply(preserving.batch);
				if (applied.ok && preserving.preservedChoiceCount() > 0)
					notifyPreservedChoices(preserving.preservedChoiceCount());
				return toOutcome(applied);
			},

			splitDatetimeQuestion(uuid) {
				const refuse = (messages: string[]) => {
					if (announce) notifyRefusedSplit(messages[0]);
					return { ok: false as const, messages };
				};
				const admission = builderWriteAdmission({
					canEdit,
					lookupCommitState,
					identityMovePending: identityMoves?.read() != null,
				});
				if (!admission.ok) return refuse(admission.messages);
				const plan = planDatetimeSplit(get(), uuid);
				if (!plan.ok) return refuse([plan.message]);
				const applied = guardedApply([...plan.mutations], "commit", false);
				if (!applied.ok)
					return applied.deferred === true ? applied : refuse(applied.messages);
				return { ok: true, dateUuid: plan.dateUuid, timeUuid: plan.timeUuid };
			},

			addDatetimeAsTwoQuestions(parentUuid, field, opts) {
				const refuse = (messages: string[]) => {
					if (announce) notifyRefusedSplit(messages[0]);
					return { ok: false as const, messages };
				};
				const admission = builderWriteAdmission({
					canEdit,
					lookupCommitState,
					identityMovePending: identityMoves?.read() != null,
				});
				if (!admission.ok) return refuse(admission.messages);
				const doc = get();
				if (
					doc.forms[parentUuid] === undefined &&
					doc.fields[parentUuid] === undefined
				) {
					warnUnresolved("addDatetimeAsTwoQuestions", { parentUuid });
					return NOOP_REJECTION;
				}
				const uuid = asUuid(uuidv4());
				const entity: Field = {
					kind: "datetime",
					uuid,
					id: field.id,
					label: proseText(field.label),
				};
				const insert: Mutation = {
					kind: "addField",
					parentUuid,
					field: entity,
					after: fieldSlotAfter(doc, parentUuid, { index: opts?.atIndex }),
				};
				// The planner reads the inserted question, so it plans over a
				// working copy that holds it; the gate then sees the one batch.
				const working = settledEditOf(doc, (draft) => {
					applyMutations(draft, [insert]);
				});
				const plan = planDatetimeSplit(working, uuid);
				if (!plan.ok) return refuse([plan.message]);
				const applied = guardedApply(
					[insert, ...plan.mutations],
					"commit",
					false,
				);
				if (!applied.ok)
					return applied.deferred === true ? applied : refuse(applied.messages);
				return {
					ok: true,
					uuid,
					dateUuid: plan.dateUuid,
					timeUuid: plan.timeUuid,
				};
			},

			addForm(moduleUuid, form) {
				const doc = get();
				if (!doc.modules[moduleUuid]) {
					warnUnresolved("addForm", { moduleUuid });
					return NOOP_REJECTION;
				}
				const maybeUuid = form.uuid;
				const formUuid = asUuid(
					typeof maybeUuid === "string" && maybeUuid.length > 0
						? maybeUuid
						: uuidv4(),
				);
				const applied = guardedApply([
					{
						kind: "addForm",
						moduleUuid,
						form: { ...form, uuid: formUuid } as Form,
					},
				]);
				if (!applied.ok) return applied;
				return { ok: true, uuid: formUuid };
			},

			updateForm(uuid, patch) {
				const doc = get();
				const form = doc.forms[uuid];
				if (!form) {
					warnUnresolved("updateForm", { uuid });
					return NOOP_REJECTION;
				}
				const { name, type, ...metadata } = patch;
				const mutations: Mutation[] = [];
				// A form type change carries the form's own case and its open
				// and close conditions, so it is planned, never patched.
				if (type !== undefined && type !== null && type !== form.type) {
					const plan = planFormTypeChange(doc, uuid, type);
					if (!plan.ok) {
						const messages = [plan.message];
						if (announce) notifyRejectedCommit(messages);
						return { ok: false, messages };
					}
					mutations.push(...plan.mutations);
				}
				if (name !== undefined && name !== form.name) {
					mutations.push({
						kind: "renameForm",
						uuid,
						newId: name,
					});
				}
				if (Object.keys(metadata).length > 0) {
					mutations.push({
						kind: "updateForm",
						uuid,
						patch: jsonStableClearPatch(metadata) as FormMutationPatch,
					});
				}
				if (mutations.length === 0) return COMMITTED;
				return toOutcome(guardedApply(mutations));
			},

			setFormRecordName(uuid, value, prepared) {
				try {
					return toOutcome(
						guardedApply(formRecordNameMutations(get(), uuid, value, prepared)),
					);
				} catch (error) {
					const messages = [
						error instanceof Error ? error.message : String(error),
					];
					if (announce) notifyRejectedCommit(messages);
					return { ok: false, messages };
				}
			},

			setFormMedia(uuid, media) {
				const doc = get();
				if (!doc.forms[uuid]) {
					warnUnresolved("setFormMedia", { uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply([
						{
							kind: "setFormMedia",
							uuid,
							icon: media.icon,
							audioLabel: media.audioLabel,
						},
					]),
				);
			},

			setFormOtherwise(formUuid, otherwise) {
				if (!get().forms[formUuid]) {
					warnUnresolved("setFormOtherwise", { uuid: formUuid });
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply([{ kind: "setFormOtherwise", formUuid, otherwise }]),
				);
			},

			removeForm(uuid) {
				const doc = get();
				if (!doc.forms[uuid]) {
					warnUnresolved("removeForm", { uuid });
					return NOOP_REJECTION;
				}
				/* After-submit links from OTHER forms that point at this one
				 * would dangle. The shared planner refuses naming every link
				 * (`lib/doc/formLinkDependents.ts`); the SA's `removeForm` tool
				 * consults the same planner, so both surfaces refuse alike. */
				const dependents = planFormDependentsOnRemove(doc, {
					kind: "form",
					formUuid: uuid,
				});
				if (dependents.kind === "blocked") {
					if (announce) notifyRejectedCommit([dependents.userMessage]);
					return { ok: false, messages: [dependents.userMessage] };
				}
				/* A case list that always offers this form would offer nothing;
				 * the removal waits until each list stops offering it
				 * (`lib/doc/caseListRegistrationDependents.ts`). */
				const offering = planCaseListRegistrationDependentsOnRemove(doc, {
					kind: "form",
					formUuid: uuid,
				});
				if (offering.kind === "blocked") {
					refuseOfferedRemoval(offering);
					return { ok: false, messages: [offering.userMessage] };
				}
				const mutations: Mutation[] = [{ kind: "removeForm", uuid }];
				/* Removing the LAST menu form of a case-managing module would
				 * leave it formless+typed (`NO_FORMS_OR_CASE_LIST`). Give it its
				 * case list as a menu entry in the same batch when it has none (a
				 * form-bearing case module already carries the columns a viewer
				 * needs, `MISSING_CASE_LIST_COLUMNS`). */
				const parentId = Object.keys(doc.formOrder).find((m) =>
					doc.formOrder[m]?.includes(uuid),
				);
				const parent = parentId ? doc.modules[parentId] : undefined;
				if (
					parent !== undefined &&
					parent.caseType !== undefined &&
					!moduleHasCaseListMenuItem(parent) &&
					menuFormUuidsOf(doc, parent.uuid).every(
						(formUuid) => formUuid === uuid,
					)
				) {
					mutations.push({
						kind: "setCaseListMenuItem",
						uuid: parent.uuid,
						item: {},
					});
				}
				return toOutcome(guardedApply(mutations));
			},

			updateModule(uuid, patch) {
				const doc = get();
				if (!doc.modules[uuid]) {
					warnUnresolved("updateModule", { uuid });
					return NOOP_REJECTION;
				}
				/* A case-type change (or clear — the key present, value
				 * undefined) can orphan the OLD type's record; the shared
				 * planner retires it in the same batch or rejects naming what
				 * still references it. Same cascade the SA's `updateModule`
				 * tool runs — every surface inherits it identically. */
				const retirement: CaseTypeRetirement =
					"caseType" in patch
						? planCaseTypeRetirementOnRetype(doc, uuid, patch.caseType)
						: { kind: "none" };
				if (retirement.kind === "blocked") {
					if (announce) notifyRejectedCommit([retirement.userMessage]);
					return { ok: false, messages: [retirement.userMessage] };
				}
				/* One granular catalog batch covers both retirement of an orphaned
				 * old type and declaration of a brand-new one. A brand-new type
				 * must be cataloged or the seeded `Name` column cannot resolve
				 * (`CASE_LIST_COLUMN_UNKNOWN_FIELD`). */
				const moduleMutations = modulePatchMutations(doc.modules[uuid], patch);
				return toOutcome(
					guardedApply([
						...("caseType" in patch
							? moduleCaseTypeChangeMutations(
									doc,
									uuid,
									retirement,
									patch.caseType,
								)
							: caseTypeCatalogMutations(doc, retirement, patch.caseType)),
						...(patch.parentCaseModuleUuid !== undefined &&
						!Object.hasOwn(patch, "searchResultsName")
							? offerSearchNameMutations(doc, uuid, {
									parentCaseModuleUuid: patch.parentCaseModuleUuid,
								})
							: []),
						...moduleMutations,
					]),
				);
			},

			moveColumnOnSurface(moduleUuid, uuid, surface, toIndex) {
				const doc = get();
				const config = doc.modules[moduleUuid]?.caseListConfig;
				if (!config?.columns.some((column) => column.uuid === uuid)) {
					warnUnresolved("moveColumnOnSurface", {
						moduleUuid,
						uuid,
						surface,
					});
					return NOOP_REJECTION;
				}
				// The requested index counts the surface's VISIBLE rows, which is
				// what the author sees; the sequence holds hidden ones too, so the
				// landing is expressed against the full sequence.
				const sequence =
					surface === "list"
						? config.listColumnOrder
						: config.detailColumnOrder;
				const visible = sequence.filter((columnUuid) => {
					const column = config.columns.find((c) => c.uuid === columnUuid);
					if (column === undefined) return false;
					return surface === "list"
						? column.visibleInList !== false
						: column.visibleInDetail !== false;
				});
				const others = visible.filter((columnUuid) => columnUuid !== uuid);
				const clamped = Math.max(0, Math.min(toIndex, others.length));
				const after = clamped === 0 ? null : (others[clamped - 1] ?? null);
				// Already there: no mutation, so no undo or autosave entry.
				const currentAfter = (() => {
					const at = sequence.indexOf(uuid);
					return at <= 0 ? null : sequence[at - 1];
				})();
				if (after === currentAfter) return COMMITTED;
				if (surface === "detail" && config.detailTabs) {
					const reordered = [...others];
					reordered.splice(clamped, 0, uuid);
					const plan = reorderDetailTabFields(moduleUuid, config, reordered);
					if ("error" in plan) {
						if (announce) notifyRejectedCommit([plan.error]);
						return { ok: false, messages: [plan.error] };
					}
					return toOutcome(guardedApply(plan.mutations));
				}
				return toOutcome(
					guardedApply([
						{ kind: "moveColumn", moduleUuid, uuid, surface, after },
					]),
				);
			},

			moveSearchInputToIndex(moduleUuid, uuid, toIndex) {
				const doc = get();
				const inputs = doc.modules[moduleUuid]?.caseListConfig?.searchInputs;
				if (!inputs?.some((input) => input.uuid === uuid)) {
					warnUnresolved("moveSearchInputToIndex", { moduleUuid, uuid });
					return NOOP_REJECTION;
				}
				const others = inputs
					.map((input) => input.uuid)
					.filter((inputUuid) => inputUuid !== uuid);
				const clamped = Math.max(0, Math.min(toIndex, others.length));
				const after = clamped === 0 ? null : (others[clamped - 1] ?? null);
				const at = inputs.findIndex((input) => input.uuid === uuid);
				const currentAfter = at <= 0 ? null : inputs[at - 1].uuid;
				if (after === currentAfter) return COMMITTED;
				return toOutcome(
					guardedApply([{ kind: "moveSearchInput", moduleUuid, uuid, after }]),
				);
			},

			setModuleMedia(uuid, media) {
				const doc = get();
				if (!doc.modules[uuid]) {
					warnUnresolved("setModuleMedia", { uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply([
						{
							kind: "setModuleMedia",
							uuid,
							icon: media.icon,
							audioLabel: media.audioLabel,
						},
					]),
				);
			},

			moveModule(uuid, placement) {
				const doc = get();
				const menu = doc.modules[uuid];
				if (!menu) {
					warnUnresolved("moveModule", { uuid });
					return NOOP_REJECTION;
				}
				if (
					menu.formsFromMenu &&
					placement.parentModuleUuid !== undefined &&
					placement.parentModuleUuid !== (menu.parentModuleUuid ?? null)
				) {
					const messages = [
						"Choose a different form source to set this menu’s placement.",
					];
					if (announce) notifyRejectedCommit(messages);
					return { ok: false, messages };
				}
				return toOutcome(
					guardedApply([
						...offerSearchNameMutations(doc, uuid, placement),
						{ kind: "moveModule", uuid, ...placement },
					]),
				);
			},

			removeModule(uuid) {
				const doc = get();
				if (!doc.modules[uuid]) {
					warnUnresolved("removeModule", { uuid });
					return NOOP_REJECTION;
				}
				const childDependents = planModuleChildDependentsOnRemove(doc, uuid);
				if (childDependents.kind === "blocked") {
					if (announce) notifyRejectedCommit([childDependents.userMessage]);
					return {
						ok: false,
						messages: [childDependents.userMessage],
					};
				}
				/* When this module is the last owner of its case-type record,
				 * the same batch retires the record — or the removal rejects
				 * naming what still references the type. Same cascade the SA's
				 * `removeModule` tool runs (`lib/doc/caseTypeRetirement.ts`). */
				const retirement = planCaseTypeRetirementOnRemove(doc, uuid);
				if (retirement.kind === "blocked") {
					if (announce) notifyRejectedCommit([retirement.userMessage]);
					return { ok: false, messages: [retirement.userMessage] };
				}
				/* After-submit links from forms OUTSIDE this module that point
				 * into it would dangle; the shared planner refuses naming each
				 * (`lib/doc/formLinkDependents.ts`). Links on the module's own
				 * forms leave with them. */
				const dependents = planFormDependentsOnRemove(doc, {
					kind: "module",
					moduleUuid: uuid,
				});
				if (dependents.kind === "blocked") {
					if (announce) notifyRejectedCommit([dependents.userMessage]);
					return { ok: false, messages: [dependents.userMessage] };
				}
				const offering = planCaseListRegistrationDependentsOnRemove(doc, {
					kind: "module",
					moduleUuid: uuid,
				});
				if (offering.kind === "blocked") {
					refuseOfferedRemoval(offering);
					return { ok: false, messages: [offering.userMessage] };
				}
				return toOutcome(
					guardedApply([
						...retireCaseFormContextTile(doc, uuid, true),
						{ kind: "removeModule", uuid },
						...(retirement.kind === "retire" ? retirement.mutations : []),
					]),
				);
			},

			addOrganizationLevel(level) {
				const uuid = asUuid(uuidv4());
				const applied = guardedApply(
					addOrganizationLevelMutations(get(), uuid, level),
				);
				if (!applied.ok) return applied;
				return { ok: true, uuid };
			},

			updateOrganizationLevel(uuid, patch) {
				if (ownRecordValue(get().organizationLevels, uuid) === undefined) {
					warnUnresolved("updateOrganizationLevel", { uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply([{ kind: "updateOrganizationLevel", uuid, patch }]),
				);
			},

			removeOrganizationLevel(uuid, occupiedLevelUuids) {
				const doc = get();
				if (ownRecordValue(doc.organizationLevels, uuid) === undefined) {
					warnUnresolved("removeOrganizationLevel", { uuid });
					return NOOP_REJECTION;
				}
				const plan = removeOrganizationLevelPlan(doc, uuid, occupiedLevelUuids);
				if (!plan.ok) return { ok: false, messages: [plan.userMessage] };
				return toOutcome(guardedApply(plan.mutations));
			},

			addLocationProperty(property) {
				const uuid = asUuid(uuidv4());
				const applied = guardedApply(
					addLocationPropertyMutations(get(), uuid, property),
				);
				if (!applied.ok) return applied;
				return { ok: true, uuid };
			},

			updateLocationProperty(uuid, patch) {
				if (ownRecordValue(get().locationProperties, uuid) === undefined) {
					warnUnresolved("updateLocationProperty", { uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply([{ kind: "updateLocationProperty", uuid, patch }]),
				);
			},

			removeLocationProperty(uuid) {
				if (ownRecordValue(get().locationProperties, uuid) === undefined) {
					warnUnresolved("removeLocationProperty", { uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(guardedApply(removeLocationPropertyMutations(uuid)));
			},

			addAutomation(automation) {
				const uuid = automation.uuid;
				if (findAuthoredBlueprintIdentity(get(), uuid) !== undefined) {
					warnUnresolved("addAutomation", { uuid });
					return NOOP_REJECTION;
				}
				const applied = guardedApply([
					{
						kind: "addAutomation",
						automation,
					},
				]);
				if (!applied.ok) return applied;
				return { ok: true, uuid };
			},

			replaceAutomation(automation, expectedFingerprint) {
				const before = ownRecordValue(get().automations, automation.uuid);
				if (before === undefined) {
					warnUnresolved("replaceAutomation", { uuid: automation.uuid });
					return NOOP_REJECTION;
				}
				if (
					expectedFingerprint !== undefined &&
					JSON.stringify(before) !== expectedFingerprint
				) {
					return rejectAutomationConflict();
				}
				return toOutcome(
					guardedApply(automationChangesForUpdate(before, automation)),
				);
			},

			updateAutomation(mutation) {
				if (ownRecordValue(get().automations, mutation.uuid) === undefined) {
					warnUnresolved("updateAutomation", { uuid: mutation.uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply([{ kind: "updateAutomation", ...mutation }]),
				);
			},

			removeAutomation(uuid, expectedFingerprint) {
				const before = ownRecordValue(get().automations, uuid);
				if (before === undefined) {
					warnUnresolved("removeAutomation", { uuid });
					return NOOP_REJECTION;
				}
				if (
					expectedFingerprint !== undefined &&
					JSON.stringify(before) !== expectedFingerprint
				) {
					return rejectAutomationConflict();
				}
				return toOutcome(
					guardedApply([
						{ kind: "removeAutomation", uuid, targetKind: before.kind },
					]),
				);
			},

			editAutomationItem(mutation) {
				const automation = ownRecordValue(
					get().automations,
					mutation.automationUuid,
				);
				if (
					automation === undefined ||
					automation.kind !== mutation.targetKind
				) {
					warnUnresolved("editAutomationItem", {
						uuid: mutation.automationUuid,
					});
					return NOOP_REJECTION;
				}
				return toOutcome(guardedApply([mutation]));
			},

			setAutomationSchedule(uuid, schedule) {
				if (ownRecordValue(get().automations, uuid) === undefined) {
					warnUnresolved("setAutomationSchedule", { uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply([{ kind: "setAutomationSchedule", uuid, schedule }]),
				);
			},

			updateAutomationSchedule(uuid, patch) {
				if (ownRecordValue(get().automations, uuid) === undefined) {
					warnUnresolved("updateAutomationSchedule", { uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply([{ kind: "updateAutomationSchedule", uuid, patch }]),
				);
			},

			setPersonaLocations(personaUuid, locationIds) {
				if (ownRecordValue(get().personas, personaUuid) === undefined) {
					warnUnresolved("setPersonaLocations", { uuid: personaUuid });
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply(setPersonaLocationsMutations(personaUuid, locationIds)),
				);
			},

			addUserProperty(property) {
				const uuid = asUuid(uuidv4());
				const applied = guardedApply(
					userPropertyBatch(planAddUserProperty(get(), uuid, property)),
				);
				if (!applied.ok) return applied;
				return { ok: true, uuid };
			},

			updateUserProperty(uuid, patch) {
				const plan = planUpdateUserProperty(get(), uuid, patch);
				if (plan === undefined) {
					warnUnresolved("updateUserProperty", { uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(guardedApply(userPropertyBatch(plan)));
			},

			removeUserProperty(uuid) {
				const doc = get();
				if (ownRecordValue(doc.userProperties, uuid) === undefined) {
					warnUnresolved("removeUserProperty", { uuid });
					return NOOP_REJECTION;
				}
				const plan = removeUserPropertyPlan(doc, uuid);
				if (!plan.ok) {
					if (announce) notifyRejectedCommit([plan.userMessage]);
					return { ok: false, messages: [plan.userMessage] };
				}
				return toOutcome(guardedApply(plan.mutations));
			},

			inspectUserPropertyRemoval(uuid) {
				return removeUserPropertyPlan(get(), uuid);
			},

			addUserType(userType) {
				const uuid = asUuid(uuidv4());
				const applied = guardedApply(
					addUserTypeMutations(get(), uuid, userType),
				);
				if (!applied.ok) return applied;
				return { ok: true, uuid };
			},

			updateUserType(uuid, patch) {
				const doc = get();
				if (ownRecordValue(doc.userTypes, uuid) === undefined) {
					warnUnresolved("updateUserType", { uuid });
					return NOOP_REJECTION;
				}
				const planned = updateUserTypeMutations(doc, uuid, patch);
				if (planned.length === 0) return COMMITTED;
				return toOutcome(guardedApply(planned));
			},

			updateUserTypeValue(uuid, userPropertyUuid, value) {
				const doc = get();
				if (ownRecordValue(doc.userTypes, uuid) === undefined) {
					warnUnresolved("updateUserTypeValue", { uuid });
					return NOOP_REJECTION;
				}
				const planned = updateUserTypeValueMutations(
					doc,
					uuid,
					userPropertyUuid,
					value,
				);
				if (planned.length === 0) return COMMITTED;
				return toOutcome(guardedApply(planned));
			},

			removeUserType(uuid) {
				const doc = get();
				if (ownRecordValue(doc.userTypes, uuid) === undefined) {
					warnUnresolved("removeUserType", { uuid });
					return NOOP_REJECTION;
				}
				const plan = removeUserTypePlan(doc, uuid);
				if (!plan.ok) {
					/* A held role is a dependency refusal, not a gate finding —
					 * announce it the same way so the author sees one voice. */
					const lines = [plan.userMessage];
					if (announce) notifyRejectedCommit(lines);
					return { ok: false, messages: lines };
				}
				return toOutcome(guardedApply(plan.mutations));
			},

			addPersona(persona) {
				const uuid = asUuid(uuidv4());
				const applied = guardedApply(addPersonaMutations(get(), uuid, persona));
				if (!applied.ok) return applied;
				return { ok: true, uuid };
			},

			updatePersona(uuid, patch) {
				const doc = get();
				if (ownRecordValue(doc.personas, uuid) === undefined) {
					warnUnresolved("updatePersona", { uuid });
					return NOOP_REJECTION;
				}
				const planned = updatePersonaMutations(doc, uuid, patch);
				if (planned.length === 0) return COMMITTED;
				return toOutcome(guardedApply(planned));
			},

			updatePersonaValue(uuid, userPropertyUuid, value) {
				const doc = get();
				if (ownRecordValue(doc.personas, uuid) === undefined) {
					warnUnresolved("updatePersonaValue", { uuid });
					return NOOP_REJECTION;
				}
				const planned = updatePersonaValueMutations(
					doc,
					uuid,
					userPropertyUuid,
					value,
				);
				if (planned.length === 0) return COMMITTED;
				return toOutcome(guardedApply(planned));
			},

			removePersona(uuid) {
				if (ownRecordValue(get().personas, uuid) === undefined) {
					warnUnresolved("removePersona", { uuid });
					return NOOP_REJECTION;
				}
				return toOutcome(guardedApply(removePersonaMutations(uuid)));
			},

			createListedFormMenu(args) {
				const plan = listedFormMenuMutations(get(), args);
				if (!plan.ok) return { ok: false, messages: [plan.message] };
				const result = guardedApply(plan.mutations);
				return result.ok ? { ok: true, uuid: plan.moduleUuid } : result;
			},
			setListedMenuSource(route, previous, source) {
				const plan = changeListedMenuSource(get(), route, previous, source);
				return plan.ok
					? guardedApply(plan.mutations)
					: { ok: false, messages: [plan.message] };
			},
			setFormListed(route, source, form, included) {
				const mut = listedFormVisibilityMutation(
					get(),
					route,
					source,
					form,
					included,
				);
				if (!mut)
					return {
						ok: false,
						messages: [
							"This menu's form source changed. Choose it again to continue.",
						],
					};
				return guardedApply([mut]);
			},
			createCaseListModule({ caseType, name, parentModuleUuid, after }) {
				const { mutations, moduleUuid } = caseListModuleMutations(get(), {
					caseType,
					...(name !== undefined && { name }),
					...(parentModuleUuid !== undefined && { parentModuleUuid }),
					...(after !== undefined && { after }),
				});
				const applied = guardedApply(mutations);
				if (!applied.ok) return applied;
				return { ok: true, uuid: moduleUuid };
			},

			createSurveyModule(args) {
				const { mutations, moduleUuid } = surveyModuleMutations(
					get(),
					args ?? {},
				);
				const applied = guardedApply(mutations);
				if (!applied.ok) return applied;
				return { ok: true, uuid: moduleUuid };
			},

			createSharedForm(moduleUuid, parentUuid, index) {
				const scaffold = sharedFormMutations(get(), moduleUuid, parentUuid, {
					index,
				});
				if (!scaffold) return NOOP_REJECTION;
				const result = guardedApply(scaffold.mutations);
				return result.ok ? { ok: true, uuid: scaffold.formUuid } : result;
			},

			createForm(moduleUuid, type, index) {
				const doc = get();
				if (!doc.modules[moduleUuid]) {
					warnUnresolved("createForm", { moduleUuid });
					return NOOP_REJECTION;
				}
				const scaffold = formScaffoldMutations(doc, moduleUuid, type, index);
				if (!scaffold) return NOOP_REJECTION;
				const applied = guardedApply(scaffold.mutations);
				if (!applied.ok) return applied;
				return { ok: true, uuid: scaffold.formUuid };
			},

			updateApp(patch) {
				return toOutcome(
					guardedApply([{ kind: "setAppName", name: patch.app_name }]),
				);
			},

			setAppLogo(logo) {
				// No uuid to validate — the logo is a single app-level slot, so
				// this is a bare dispatch rather than the entity-guarded
				// `setFormMedia` / `setModuleMedia`. The payload carries an
				// explicit `MediaAssetId | null`; the reducer maps `null →
				// undefined` so a clear drops the optional key off the doc.
				return toOutcome(guardedApply([{ kind: "setAppLogo", logo }]));
			},

			setConnectRole(role, enabled) {
				const doc = get();
				if (enabled && doc.appSettings.runsOnlyOn === "web-apps")
					return {
						ok: false,
						messages: [
							"You can choose Android only under Where workers use this app. Nova will check that your forms and media work on Android.",
						],
					};
				const roles = CONNECT_ROLES.filter((candidate) =>
					candidate === role ? enabled : doc.connectRoles.includes(candidate),
				);
				const mutations: Mutation[] = [];
				if (enabled && doc.appSettings.runsOnlyOn !== "android")
					mutations.push({
						kind: "setAppSettings",
						settings: { runsOnlyOn: "android" },
					});
				mutations.push({ kind: "setConnectRoles", roles });
				return toOutcome(guardedApply(mutations));
			},

			setAppSettings(settings) {
				// App-level like the logo: no entity to validate.
				return toOutcome(guardedApply([{ kind: "setAppSettings", settings }]));
			},

			renameCaseProperties(renames) {
				return toOutcome(
					guardedApply([
						{
							kind: "renameCaseProperties",
							renames: renames.map(({ caseType, from, to }) => ({
								caseType,
								from,
								to,
							})),
						},
					]),
				);
			},

			updateCaseProperty(caseTypeName, propertyName, updates) {
				const doc = get();
				const currentCaseTypes = doc.caseTypes;
				if (!currentCaseTypes) {
					warnUnresolved("updateCaseProperty", {
						caseTypeName,
						propertyName,
					});
					return NOOP_REJECTION;
				}
				const caseType = currentCaseTypes.find(
					(candidate) => candidate.name === caseTypeName,
				);
				if (caseType === undefined) {
					warnUnresolved("updateCaseProperty", {
						caseTypeName,
						reason: "case type not found",
					});
					return NOOP_REJECTION;
				}
				const property = caseType.properties.find(
					(candidate) => candidate.name === propertyName,
				);
				if (property === undefined) {
					warnUnresolved("updateCaseProperty", {
						caseTypeName,
						propertyName,
						reason: "property not found",
					});
					return NOOP_REJECTION;
				}
				return toOutcome(
					guardedApply([
						{
							kind: "setCaseProperty",
							caseType: caseTypeName,
							property: { ...property, ...updates },
						},
					]),
				);
			},

			applyMany(mutations) {
				// Batch dispatch — the store's `applyMany` wraps the whole set
				// in one `set()` call so the whole patch is one history entry.
				// Returns the reducer's per-mutation results in input order;
				// surfaced here so callers can narrow specific positions. A
				// gate rejection returns an empty array (positional reads see
				// `undefined`, the same shape a no-op reducer produces).
				const applied = guardedApply(mutations);
				return applied.ok ? applied.results : [];
			},

			commitMany(mutations) {
				return toOutcome(guardedApply(mutations));
			},

			reviewMany(mutations) {
				const reviewed = guardedApply(mutations, "review");
				if (!reviewed.ok) return reviewed;
				return reviewed.identityMoves.length === 0
					? COMMITTED
					: { ok: true, identityMoves: reviewed.identityMoves };
			},

			commitStated(mutations, origin = "edit") {
				try {
					return origin === "undo" || origin === "redo"
						? commitStatedHistoryStep(mutations, origin)
						: toOutcome(guardedApply(mutations, "stated"));
				} finally {
					identityMoves?.clear();
				}
			},
		};
	};

	return { ...makeApi(true), inline: makeApi(false) };
}
