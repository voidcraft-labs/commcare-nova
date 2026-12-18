import { compareCaseRelations } from "@/lib/domain/caseRelations";
import type {
	EntryPointTarget,
	FormEntryPoint,
} from "@/lib/domain/entryPoints";
import { translationSourceFingerprintsEqual } from "@/lib/domain/localization";
import { settledEditOf } from "@/lib/domain/settled";
import { snapshotTranslationUnits } from "@/lib/domain/translationUnits";
import { wordingSourceUnit } from "./localizationWorkspace";
/**
 * Diff two `BlueprintDoc`s into the minimal-enough `Mutation[]` whose
 * replay on the FIRST doc reproduces the SECOND. A recorded inverse also
 * states the lookup behavior of a shared connection it restores, where
 * the second document predates that marker. Endpoint-only transforms
 * such as synthetic repair keep the exact stored spelling.
 * Interactive persistence does not use this function: it preserves and sends
 * the exact admitted command batches. In particular, this function never
 * invents an app-wide case-property rename from two snapshots because only
 * the recorded command can authorize moving saved rows.
 *
 * MERGE SEMANTICS under concurrent edits (replay on a doc a co-member has
 * advanced): EVERY mutation is identity-keyed — a uuid (module/form/field/
 * column/search-input/option), a `(type, property)` name pair (catalog), or an
 * owning-entity uuid. Independent scalar edits preserve each other's values;
 * edits to the same scalar resolve by commit order. Reorders name their
 * predecessor by identity and can affect each other even when they move
 * different members, so the authoritative replay order determines the final
 * sequence. A concurrent DELETE of an entity
 * this diff targets is caught separately — the guarded commit's
 * `mutationTargetsInvalid` rejects it as a 409 rather than letting it silently
 * no-op.
 *
 * The emission order is dictated by the reducer's semantics, not by the
 * mutation union's declaration order:
 *
 *   1. App-level scalars (`setAppName` / `setConnectRoles` / `setAppLogo` /
 *      `setAppSettings`). No entity side effects, so they can lead.
 *   2. Module + form ADDS and module relocations — parents and final sibling
 *      anchors before dependents. Added entities land before removes so an
 *      evacuation can move a survivor into a freshly-added module/form.
 *   3. EVACUATIONS — moves of surviving forms/fields OUT of a parent that
 *      is about to be removed, then removal/relocation of every old child
 *      before its surviving root is demoted. Cascades and the one-tier reducer
 *      make these intermediate dependencies real even though only the final
 *      candidate must pass the commit gate.
 *   4. Remaining removes — TOP survivors only. A child whose parent is also
 *      removed gets no explicit remove; the parent's cascade took it.
 *   5. Field structural REST — field adds (parent-before-child), cross-parent
 *      moves, and same-parent reorders, plus cross-module form moves +
 *      same-module reorders. A move preserves the field's id.
 *   6. Module + form renames, then field converts (`convertField`). A field
 *      whose kind changes between two kinds no conversion makes is instead
 *      removed by name in (4) and added again under its own uuid in (5),
 *      with every surviving field of its subtree (`rebornFields`).
 *   7. Updates — `updateModule` / `updateForm` / `updateField` patches of
 *      ONLY the changed keys (excluding `order`, `caseListConfig`,
 *      `caseSearchConfig`, `caseListMenuItem`, `options`, and media, each
 *      diffed separately), and one `setCaseListMenuItem` where a module's
 *      case list menu item differs.
 *      Field-id patches are UUID-local. A form's case writes, its own case
 *      included, ride `updateForm` case-operation payloads keyed by
 *      operation uuid and write key, and its open and close conditions ride
 *      the ordinary form patch.
 *   8. Media — the dedicated clear-safe kinds (`setFieldMedia` /
 *      `setModuleMedia` / `setFormMedia`).
 *   9. Granular COLLECTIONS — case-list column / search-input / semantic
 *      `updateModule` case-list/Search operations / `setCaseListMeta` +
 *      select-option kinds, keyed by item uuid.
 *      Case-list birth is an idempotent ensure followed by granular contents;
 *      only an explicit whole-config removal uses
 *      `updateModule{caseListConfig:null}`.
 *  10. Module order — predecessor-based moves for changed sibling positions.
 *  11. Catalog LAST — granular `declareCaseType` / `setCaseTypeMeta` /
 *      `addCaseProperty` / `setCaseProperty` / `moveCaseProperty` / `removeCaseProperty` /
 *      `retireCaseType`, diffed against the catalog the field reducers'
 *      `ensureCatalogProperty` side effect leaves after the structural replay
 *      (so a property a writer add reproduces is never re-emitted, merging a
 *      concurrent add). The post-horizon dialect has no wholesale catalog
 *      mutation.
 *  12. After-submit residual and localization, then held placements: at
 *      most one trailing `holdPlacements`, naming each target whose held
 *      value differs from what the batch before it leaves held. No other
 *      payload carries a held slot (an operation's `placement`, a form's
 *      `ownClosePlacement`, a query repeat's `placement`, a menu's
 *      `heldKind`), so a target born in the diff arrives unheld and is held
 *      here.
 *
 * The commit gate validates only the final candidate, so an intermediate
 * invalid state across the batch is fine; the one hard rule is that no
 * individual mutation may make the reducer throw.
 */

import { addModuleMutation } from "@/lib/doc/addModuleMutation";
import { calculatedSortMutations } from "@/lib/doc/calculatedSortMutations";
import {
	columnAddMutation,
	columnSnapshotMutations,
} from "@/lib/doc/caseListColumnMutations";
import { caseOperationChangesForUpdate } from "@/lib/doc/caseOperationMutations";
import {
	isCasePropertyRenameShapedEndpointDelta,
	type RenameCasePropertiesMutation,
} from "@/lib/doc/casePropertyRenames";
import {
	cleanupCaseSearchAfterFinalInputMutation,
	disableUnusedCaseSearchMutation,
	enableCaseSearchMutation,
	setOwnerOnlyCaseSearchMutation,
} from "@/lib/doc/caseSearchConfigMutations";
import {
	caseSearchConfigPatchMutations,
	clearCaseSearchConfigSettingsMutations,
} from "@/lib/doc/caseSearchConfigPatchMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	orderedFieldUuids,
	orderedFormUuids,
	orderedModuleUuids,
} from "@/lib/doc/fieldWalk";
import {
	type AdmittedMutationBatch,
	admitMutationBatch,
} from "@/lib/doc/mutationAdmission";
import { appliedBatch } from "@/lib/doc/mutations";
import { sequenceMovesTo, spliceAfter } from "@/lib/doc/mutations/sequence";
import { searchInputUpdateMutation } from "@/lib/doc/searchInputMutations";
import {
	asUuid,
	type BlueprintDoc,
	FIELD_MEDIA_SLOTS,
	type Mutation,
	mutationSchema,
	type PlacementHoldEntry,
	placementTargetKey,
	type Uuid,
} from "@/lib/doc/types";
import { registerFileInverses } from "@/lib/doc/unusedRegisterFiles";
import {
	updatePersonaMutations,
	updateUserTypeMutations,
} from "@/lib/doc/userMutations";
import type {
	AppSettings,
	AppSettingsPatch,
	Automation,
	CaseListConfig,
	CaseType,
	EffectiveAppLocalization,
	Field,
	FieldKind,
	Form,
	FormLink,
	HeldFieldKey,
	LanguageTag,
	Media,
	Module,
	SearchInputDef,
	SelectOption,
} from "@/lib/domain";
import {
	caseLinkUsesLookup,
	caseOperationSchema,
	caseSearchConfigAfterFinalInputRemoval,
	caseSearchConfigHasAuthoredSettings,
	convertNeedsLabelSeed,
	convertNeedsOptionSeed,
	effectiveAppLocalization,
	emptyCaseListConfig,
	fieldKindDeclaresKey,
	formSelectsSeveralCases,
	HELD_FIELD_KEYS,
	hasOwnRecordKey,
	isContainer,
	isOwnerOnlyCaseSearchConfig,
	isRepresentableConversion,
	languageEntries,
	linkRequiresTypeGuard,
	moduleParent,
	moduleSiblingGroups,
	moduleSiblingUuids,
	ownRecordValue,
	parseLanguageTag,
	pickFieldKeysForKind,
} from "@/lib/domain";
import { formCaseSelections } from "@/lib/domain/advancedEntryDatums";
import { sharedEntryValues } from "@/lib/domain/formEntryCases";
import type { FormOpeningAssignment } from "@/lib/domain/forms";
import {
	searchConditionOf,
	searchContentWithoutInputs,
} from "@/lib/domain/searchConditions";
import type { FormEntryChange } from "./formEntryMutations";

// ── Value comparison ─────────────────────────────────────────────────
//
// Structural deep-equality over the JSON-shaped values blueprint slots
// hold (scalars, arrays, plain objects, the AST objects in expression
// slots). No `Map` / `Set` / `Date` appear in a doc, so a recursive
// structural compare is exact.

/**
 * Deep-copy an entity / patch / media value before it enters a mutation
 * payload. The reducer stores some payloads BY REFERENCE — `addModule` /
 * `addForm` keep the passed entity, `updateModule` / `updateForm` assign
 * patch values onto the draft per key, and `setFieldMedia` writes
 * the media object directly. A later cascade (a case-property rename
 * rewriting a module config it shares structure with) then mutates that
 * object in place; if the object came verbatim from `next` — which is
 * frozen when `next` is itself an Immer product — the in-place write
 * throws. Cloning gives every payload its own writable copy, matching the
 * production wire path where a payload is JSON-serialized before replay.
 */
function cloneEntity<T>(value: T): T {
	return structuredClone(value);
}

export class CasePropertySemanticProvenanceRequiredError extends Error {
	constructor() {
		super(
			"Case-property carrier names changed without the exact recorded rename command. Endpoint snapshots cannot decide whether saved rows should move.",
		);
		this.name = "CasePropertySemanticProvenanceRequiredError";
	}
}

export interface CasePropertyRenameProvenance {
	readonly casePropertyRename: AdmittedMutationBatch;
	readonly nonRenameBatchThatMadePrev?: never;
	readonly movesNoSavedRows?: never;
}

/**
 * `prev` is the document its caller holds as the result of applying this
 * batch to `next` (`mutations/index.ts::appliedBatch`), the very object, and
 * the batch names no case property rename, so no saved rows move: a
 * rename-shaped difference of the two is a removed and an added property.
 *
 * Only the doc store holds such a pair, for the inverse of a step it
 * records: `applyMany` publishes the batch's result, and `commitDoc`
 * publishes the commit gate's candidate of the batch it is given. The batch
 * is the claim's evidence, so a batch with a rename in it is refused here
 * (it takes `CasePropertyRenameProvenance`); the pair is the caller's own,
 * so nothing applies the batch again to check it.
 */
export interface HeldBatchResultProvenance {
	readonly nonRenameBatchThatMadePrev: AdmittedMutationBatch;
	readonly casePropertyRename?: never;
	readonly movesNoSavedRows?: never;
}

/**
 * The delta is known to move no saved case rows: it is emitted as a removed and an added property.
 *
 * Two readings of CommCare HQ's app differ by what CommCare HQ's editors
 * changed, and CommCare HQ moves no case data when a question starts saving
 * to another property, so a rename-shaped difference of the two is a
 * property that stopped being written and one that started.
 */
export interface NoSavedRowsMoveProvenance {
	readonly movesNoSavedRows: "hq-reading";
	readonly casePropertyRename?: never;
	readonly nonRenameBatchThatMadePrev?: never;
}

/** The provenance of a delta between two readings of CommCare HQ's app. */
export const HQ_READING_DELTA = {
	movesNoSavedRows: "hq-reading",
} as const satisfies NoSavedRowsMoveProvenance;

export type DiffSemanticProvenance =
	| CasePropertyRenameProvenance
	| HeldBatchResultProvenance
	| NoSavedRowsMoveProvenance;

function isNoSavedRowsMoveProvenance(
	provenance: DiffSemanticProvenance,
): provenance is NoSavedRowsMoveProvenance {
	return provenance.movesNoSavedRows === "hq-reading";
}

function isHeldBatchResultProvenance(
	provenance: DiffSemanticProvenance,
): provenance is HeldBatchResultProvenance {
	return provenance.nonRenameBatchThatMadePrev !== undefined;
}

function renameFromProvenance(
	prev: BlueprintDoc,
	next: BlueprintDoc,
	provenance: CasePropertyRenameProvenance,
): Mutation[] {
	const batch = provenance.casePropertyRename;
	const command =
		batch.length === 1 && batch[0]?.kind === "renameCaseProperties"
			? batch[0]
			: undefined;
	if (command === undefined) {
		throw new CasePropertySemanticProvenanceRequiredError();
	}
	const replayed = appliedBatch(prev, batch).doc;
	if (!deepEqual(toPersistableDoc(replayed), toPersistableDoc(next))) {
		throw new CasePropertySemanticProvenanceRequiredError();
	}
	return [structuredClone(command satisfies RenameCasePropertiesMutation)];
}

/** A shared update can predate the explicit lookup marker. Once its
 * connection is gone a replay has no earlier lookup to distinguish its
 * return from a request for a new guard. Carry the lookup on that inverse,
 * whether it restores a link, its operation, or the whole form. Leave
 * other links alone so Undo cannot overwrite a peer's changes to them. */
function withRestoredSharedLookups(
	from: BlueprintDoc,
	to: BlueprintDoc,
): BlueprintDoc {
	if (from.forms === to.forms) return to;
	const restored = new Map<Uuid, BlueprintDoc["forms"][Uuid]>();
	for (const form of Object.values(to.forms)) {
		const current = from.forms[form.uuid];
		if (current?.caseOperations === form.caseOperations) continue;
		const own = form.caseOperations?.find(
			(operation) => operation.action === "own",
		);
		if (
			!own?.links?.some(linkRequiresTypeGuard) ||
			!formSelectsSeveralCases(to, form.uuid)
		)
			continue;
		const prior = current?.caseOperations?.find(
			(operation) => operation.uuid === own.uuid,
		);
		const links = own.links.map((link) => {
			if (!linkRequiresTypeGuard(link)) return link;
			const held = prior?.links?.find(
				({ identifier }) => identifier === link.identifier,
			);
			if (prior && held && caseLinkUsesLookup(from, form.uuid, prior, held))
				return link;
			return { ...link, nativeIndex: "lookup" as const };
		});
		if (links.every((link, index) => link === own.links?.[index])) continue;
		restored.set(form.uuid, {
			...form,
			caseOperations: form.caseOperations?.map((operation) =>
				operation === own ? { ...own, links } : operation,
			),
		});
	}
	if (restored.size === 0) return to;
	return settledEditOf(to, (draft) => {
		for (const [uuid, form] of restored) draft.forms[uuid] = form;
	});
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === null || b === null) return false;
	if (typeof a !== "object" || typeof b !== "object") return false;
	const aArr = Array.isArray(a);
	const bArr = Array.isArray(b);
	if (aArr !== bArr) return false;
	if (aArr && bArr) {
		if (a.length !== b.length) return false;
		return a.every((v, i) => deepEqual(v, b[i]));
	}
	const aObj = a as Record<string, unknown>;
	const bObj = b as Record<string, unknown>;
	const aKeys = Object.keys(aObj);
	const bKeys = Object.keys(bObj);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (!Object.hasOwn(bObj, key)) return false;
		if (!deepEqual(aObj[key], bObj[key])) return false;
	}
	return true;
}

// ── Media key partitions ─────────────────────────────────────────────
//
// Media slots ride dedicated clear-safe mutation kinds, never the generic
// update patch. A field's two message-media slots key off
// `<slot>_media`; module/form menu media is `icon` + `audioLabel`; the
// app logo is `logo`. These keys are stripped from every generic
// `update*` patch and diffed through their own kinds.

const FIELD_MEDIA_KEYS = FIELD_MEDIA_SLOTS.map(
	(slot) => `${slot}_media` as const,
);
const MENU_MEDIA_KEY_SET = new Set<string>(["icon", "audioLabel"]);

// The field generic patch skips the media slots (their own kinds), the `order`
// sort key (a `moveField` carries it), `optionsSource` (either replaced as
// one arm or diffed per option when both sides are inline), and the held
// slots (`HELD_FIELD_KEYS`), which the trailing `holdPlacements` writes.
const FIELD_PATCH_SKIP = new Set<string>([
	...FIELD_MEDIA_KEYS,
	"order",
	"optionsSource",
	...HELD_FIELD_KEYS,
]);

// ── Entity-set deltas ────────────────────────────────────────────────

interface SetDelta {
	/** Uuids present in `prev` but absent from `next`. */
	removed: Uuid[];
	/** Uuids present in `next` but absent from `prev`. */
	added: Uuid[];
	/** Uuids present in both — candidates for in-place change. */
	common: Uuid[];
}

function setDelta(
	prevKeys: readonly string[],
	nextKeys: readonly string[],
): SetDelta {
	const prevSet = new Set(prevKeys);
	const nextSet = new Set(nextKeys);
	const removed: Uuid[] = [];
	const added: Uuid[] = [];
	const common: Uuid[] = [];
	for (const k of prevKeys) {
		if (nextSet.has(k)) common.push(asUuid(k));
		else removed.push(asUuid(k));
	}
	for (const k of nextKeys) {
		if (!prevSet.has(k)) added.push(asUuid(k));
	}
	return { removed, added, common };
}

// ── Generic property patch (media keys excluded) ─────────────────────
//
// Compare two entity records key-by-key, skipping uuid / kind / the
// caller-named excluded keys (media, and the order-bearing slots a parent
// owns). A key present in `prev` but absent in `next` — OR present-but-
// `undefined` in `next` — clears with `null` (the reducer deletes the key
// on `null` or `undefined`); a changed value sets; an unchanged value is
// omitted. The clear must carry `null`, never `undefined`: the patch is
// JSON-serialized onto the persistence wire (`PUT /api/apps/[id]`), and
// `JSON.stringify` DROPS `undefined`-valued keys, so an `undefined` clear
// arrives as an absent key — a no-op that silently leaves the stale value.

function propertyPatch(
	prev: Record<string, unknown>,
	next: Record<string, unknown>,
	skip: ReadonlySet<string>,
): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(next)) {
		if (key === "uuid" || key === "kind" || skip.has(key)) continue;
		if (!deepEqual(value, prev[key])) {
			patch[key] = value === undefined ? null : cloneEntity(value);
		}
	}
	for (const key of Object.keys(prev)) {
		if (key === "uuid" || key === "kind" || skip.has(key)) continue;
		if (!Object.hasOwn(next, key)) patch[key] = null;
	}
	return patch;
}

// ── Module / form generic-patch skip sets ────────────────────────────
//
// Modules and forms carry their menu media on `icon` + `audioLabel`,
// diffed via `setModuleMedia` / `setFormMedia`. Everything else (incl.
// `name`, which `renameModule` / `renameForm` own) is handled by the
// generic patch or a rename, never both: a `name` change emits a rename,
// so the generic patch skips it too.

// `order` is carried by `moveModule` / `moveForm`; `caseListConfig` is diffed
// granularly (column / search-input / `setCaseListMeta` kinds), and empty
// `caseSearchConfig` presence via semantic `updateModule` extensions, so the
// module-common loop never co-emits a wholesale present-config patch that
// would clobber a concurrent collection edit. An explicit config removal still
// travels as `updateModule{caseListConfig:null}`.
const MODULE_PATCH_SKIP = new Set<string>([
	"formsFromMenu",
	"entryPoint",
	"caseListEntryPoint",
	"icon",
	"audioLabel",
	"mediaByLanguage",
	"name",
	"parentModuleUuid",
	"order",
	"caseListConfig",
	"caseSearchConfig",
	// The case list menu item is set whole by `setCaseListMenuItem`.
	"caseListMenuItem",
	// A menu's held kind is written by `holdPlacements` alone, never by a
	// module patch.
	"heldKind",
]);
const FORM_PATCH_SKIP = new Set<string>([
	"entryPoint",
	"icon",
	"audioLabel",
	"mediaByLanguage",
	"name",
	"order",
	"caseOperations",
	"caseSelections",
	"shadowOf",
	"computedDatums",
	// Links diff granularly (`diffFormLinks`); the form patch never carries
	// the whole array.
	"formLinks",
	// The otherwise is set whole by `setFormOtherwise` (`diffFormOtherwise`).
	"otherwise",
	// A held placement is written by `holdPlacements` alone, never by a form
	// patch.
	"ownClosePlacement",
	"heldSelectionTags",
	"heldBasicOpening",
	"caseChangeGroups",
	// Starting values diff granularly (`diffOpeningAssignments`).
	"openingAssignments",
]);

// ── Field media diff ─────────────────────────────────────────────────

/**
 * One `setFieldMedia` per changed slot. `convertedTo` is the destination kind
 * when the field's kind changed: a slot that kind does not declare is
 * skipped, since the convert already dropped it (`reconcileFieldForKind`) and
 * admission refuses media on a slot the kind lacks.
 */
function changedLanguageEntries<T>(
	before: Record<string, T> | undefined,
	after: Record<string, T> | undefined,
): [string, T | null][] {
	const entries: [string, T | null][] = [];
	for (const language of new Set([
		...Object.keys(before ?? {}),
		...Object.keys(after ?? {}),
	])) {
		const previous = before?.[language],
			next = after?.[language];
		if (!deepEqual(previous, next))
			entries.push([language, next === undefined ? null : cloneEntity(next)]);
	}
	return entries;
}

/** Every change from HQ names only the shared files or one translated row.
 * A replay on a collaborator’s newer document preserves its other languages. */
function diffMediaBundle(
	before: Media | undefined,
	after: Media | undefined,
	fieldUuid: Uuid,
	slot: "label" | "help",
	optionUuid?: Uuid,
): Mutation[] {
	const { mediaByLanguage: previousLanguages, ...previousShared } =
		before ?? {};
	const { mediaByLanguage: nextLanguages, ...nextShared } = after ?? {};
	const target = { fieldUuid, slot, ...(optionUuid && { optionUuid }) };
	const updates: Mutation[] = changedLanguageEntries(
		previousLanguages,
		nextLanguages,
	).map(([language, languageEntry]) => ({
		kind: "setFieldMedia",
		...target,
		language,
		languageEntry,
		media: null,
	}));
	if (
		!deepEqual(previousShared, nextShared) ||
		(before === undefined) !== (after === undefined)
	)
		updates.push({
			kind: "setFieldMedia",
			...target,
			sharedOnly: true,
			media: after ? nextShared : null,
		});
	return updates;
}

function diffFieldMedia(
	prev: Record<string, unknown>,
	next: Record<string, unknown>,
	uuid: Uuid,
	convertedTo?: FieldKind,
): Mutation[] {
	const out: Mutation[] = [];
	for (const slot of FIELD_MEDIA_SLOTS) {
		const key = `${slot}_media`;
		if (convertedTo !== undefined && !fieldKindDeclaresKey(convertedTo, key))
			continue;
		const prevMedia = prev[key];
		const nextMedia = next[key];
		if (deepEqual(prevMedia, nextMedia)) continue;
		out.push(
			...diffMediaBundle(
				prevMedia as Media | undefined,
				nextMedia as Media | undefined,
				uuid,
				slot,
			),
		);
	}
	return out;
}

// ── Menu media diff (module / form) ──────────────────────────────────
//
// `setModuleMedia` / `setFormMedia` carry BOTH slots at once and map each
// `null` to a cleared key. Emit only when either slot actually changed,
// carrying the full next-state of both slots.

function menuMediaChanged(
	prev: Record<string, unknown>,
	next: Record<string, unknown>,
): boolean {
	for (const key of MENU_MEDIA_KEY_SET) {
		if (!deepEqual(prev[key], next[key])) return true;
	}
	return false;
}

// ── App settings diff ────────────────────────────────────────────────
//
// `setAppSettings` names only the keys it changes, so the diff carries each
// key whose value moved and nothing else.

function appSettingsPatch(
	prev: AppSettings,
	next: AppSettings,
): AppSettingsPatch | undefined {
	const patch: AppSettingsPatch = {};
	if (prev.captureLocation !== next.captureLocation) {
		patch.captureLocation = next.captureLocation === true;
	}
	if (prev.caseSharing !== next.caseSharing)
		patch.caseSharing = next.caseSharing ?? null;
	if (prev.showSavedForms !== next.showSavedForms) {
		patch.showSavedForms = next.showSavedForms;
	}
	if (prev.showIncompleteForms !== next.showIncompleteForms) {
		patch.showIncompleteForms = next.showIncompleteForms;
	}
	if (prev.firstMenuLayout !== next.firstMenuLayout)
		patch.firstMenuLayout = next.firstMenuLayout ?? null;
	if (prev.formMenuLayout !== next.formMenuLayout)
		patch.formMenuLayout = next.formMenuLayout ?? null;
	if (!deepEqual(prev.retainedMediaPlacements, next.retainedMediaPlacements))
		patch.retainedMediaPlacements = next.retainedMediaPlacements ?? null;
	if (prev.searchResultMode !== next.searchResultMode)
		patch.searchResultMode = next.searchResultMode ?? null;
	if (!deepEqual(prev.requiredAndroidApps, next.requiredAndroidApps)) {
		patch.requiredAndroidApps = next.requiredAndroidApps ?? [];
	}
	if (prev.runsOnlyOn !== next.runsOnlyOn) {
		patch.runsOnlyOn = next.runsOnlyOn ?? null;
	}
	return Object.keys(patch).length > 0 ? patch : undefined;
}

/** Profiles follow the language edits that make their referenced languages available. */
function diffInstallationProfiles(
	prev: AppSettings,
	next: AppSettings,
): Mutation[] {
	const mutations: Mutation[] = [];
	const previousProfiles = prev.installationProfiles ?? {};
	const nextProfiles = next.installationProfiles ?? {};
	for (const profile of Object.values(previousProfiles)) {
		if (!Object.hasOwn(nextProfiles, profile.uuid))
			mutations.push({
				kind: "setAppSettings",
				settings: {
					installationProfile: { operation: "remove", uuid: profile.uuid },
				},
			});
	}
	for (const profile of Object.values(nextProfiles)) {
		const previous = previousProfiles[profile.uuid];
		if (!previous) {
			mutations.push({
				kind: "setAppSettings",
				settings: { installationProfile: { operation: "add", profile } },
			});
		} else if (!deepEqual(previous, profile)) {
			const patch = {
				...(previous.name !== profile.name && { name: profile.name }),
				...(!deepEqual(previous.languages, profile.languages) && {
					languages: profile.languages,
				}),
				...(previous.requiresPracticeWorker !==
					profile.requiresPracticeWorker && {
					requiresPracticeWorker: profile.requiresPracticeWorker,
				}),
			};
			mutations.push({
				kind: "setAppSettings",
				settings: {
					installationProfile: {
						operation: "update",
						uuid: profile.uuid,
						patch,
					},
				},
			});
		}
	}
	return mutations;
}

// ── Parent reverse index ─────────────────────────────────────────────
//
// The diff's child → parent map, built from `fieldOrder`, the slice it
// compares. Its inputs are settled documents, which hold the same index as
// `fieldParent`; this map is derived here from `fieldOrder` alone. Built ONCE
// per diff per doc and threaded to the ancestor / evacuation helpers: a
// per-call scan of `fieldOrder` would be O(fields) on every lookup,
// O(fields²) over a field-heavy doc.

function buildParentMap(doc: BlueprintDoc): Map<Uuid, Uuid> {
	const parentByChild = new Map<Uuid, Uuid>();
	for (const [parentUuid, order] of Object.entries(doc.fieldOrder)) {
		for (const childUuid of order) {
			parentByChild.set(childUuid, asUuid(parentUuid));
		}
	}
	return parentByChild;
}

// ── Field tree walk (parent-before-child) ────────────────────────────
//
// Pre-order over `next`'s field tree under a given parent uuid, yielding
// each (uuid, parentUuid, index). Drives add emission so a container
// lands before its descendants, and each field at the index it occupies
// in `next`.

function* walkFieldTree(
	doc: BlueprintDoc,
	parentUuid: Uuid,
): Generator<{ uuid: Uuid; parentUuid: Uuid; index: number }> {
	const order = orderedFieldUuids(doc, parentUuid);
	for (let index = 0; index < order.length; index++) {
		const uuid = order[index];
		yield { uuid, parentUuid, index };
		yield* walkFieldTree(doc, uuid);
	}
}

// ── The diff ─────────────────────────────────────────────────────────

export function diffDocsToMutations(
	prev: BlueprintDoc,
	next: BlueprintDoc,
	provenance?: DiffSemanticProvenance,
): Mutation[] {
	const steps = diffDocsToMutationsSteps(prev, next, provenance);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
	}
}

/**
 * `diffDocsToMutations`, stopping between its sections and before each replay
 * of the batch until it is resumed, so a caller on a request can let the event loop turn while a whole
 * app's construction batch is diffed (an app brought in from CommCare HQ is
 * born through one). The batch is `diffDocsToMutations`'s, which drives this.
 */
export function* diffDocsToMutationsSteps(
	prev: BlueprintDoc,
	next: BlueprintDoc,
	provenance?: DiffSemanticProvenance,
): Generator<void, Mutation[], void> {
	if (provenance !== undefined && isNoSavedRowsMoveProvenance(provenance)) {
		return yield* diffGranularSteps(prev, next);
	}
	if (provenance !== undefined) {
		if (isHeldBatchResultProvenance(provenance)) {
			if (
				provenance.nonRenameBatchThatMadePrev.some(
					(mutation) => mutation.kind === "renameCaseProperties",
				)
			)
				throw new CasePropertySemanticProvenanceRequiredError();
			return yield* diffGranularSteps(
				prev,
				withRestoredSharedLookups(prev, next),
				registerFileInverses(prev, next, provenance.nonRenameBatchThatMadePrev),
			);
		}
		return renameFromProvenance(prev, next, provenance);
	}
	if (isCasePropertyRenameShapedEndpointDelta(prev, next)) {
		throw new CasePropertySemanticProvenanceRequiredError();
	}
	return yield* diffGranularSteps(prev, next);
}

/**
 * The granular diff, once the provenance has settled that no case property
 * rename is to be emitted: a renamed property is a removed and an added one.
 * It stops between its sections and before each replay of the batch, as
 * `diffDocsToMutationsSteps` does.
 */
function* diffGranularSteps(
	prev: BlueprintDoc,
	next: BlueprintDoc,
	registerInverses?: ReturnType<typeof registerFileInverses>,
): Generator<void, Mutation[], void> {
	const beforeLanguages = effectiveAppLocalization(prev.localization);
	const afterLanguages = effectiveAppLocalization(next.localization);
	if (
		beforeLanguages.sourceLanguage !== afterLanguages.sourceLanguage &&
		beforeLanguages.languageOrder.length > 1
	) {
		const target = afterLanguages.sourceLanguage;
		const prefix: Mutation[] = [];
		if (!beforeLanguages.languageOrder.includes(target)) {
			let wireCode = storedWireCode(afterLanguages, target);
			const holder = beforeLanguages.languageOrder.find(
				(tag) => beforeLanguages.wireCodes[tag] === wireCode,
			);
			if (holder) {
				// The source cannot leave before its successor arrives. A registered
				// binding can use a free spelling inside this atomic batch, then take
				// its final code after the old source leaves. Project codes never move.
				const held = new Set([
					...Object.values(beforeLanguages.wireCodes),
					...Object.values(afterLanguages.wireCodes),
				]);
				let temporary = "qa-nova";
				while (held.has(temporary)) temporary += "a";
				if (target.startsWith("project:"))
					prefix.push({
						kind: "rebindLanguageCodes",
						changes: [{ language: holder, from: wireCode, to: temporary }],
					});
				else wireCode = temporary;
			}
			prefix.push({
				kind: "addLanguage",
				language: parseLanguageTag(target),
				wireCode,
			});
		}
		prefix.push({
			kind: "rebaseSourceLanguage",
			from: beforeLanguages.sourceLanguage,
			to: target,
		});
		const rebased = appliedBatch(prev, prefix).doc;
		if (
			effectiveAppLocalization(rebased.localization).sourceLanguage !== target
		)
			throw new LocalizationEndpointNotRepresentableError();
		yield;
		return [
			...prefix,
			...(yield* diffGranularSteps(rebased, next, registerInverses)),
		];
	}
	const appLevel: Mutation[] = [];
	const removes: Mutation[] = [];
	const adds: Mutation[] = [];
	const rootModuleAdds: Mutation[] = [];
	const childModuleAdds: Mutation[] = [];
	const preDemotionModuleRemoves: Mutation[] = [];
	const evacuations: Mutation[] = [];
	const fieldStructure: Mutation[] = [];
	const renames: Mutation[] = [];
	const converts: Mutation[] = [];
	const updates: Mutation[] = [];
	const listedFormLinkRemoves: Mutation[] = [];
	const media: Mutation[] = [];
	const orders: Mutation[] = [];
	// A form that starts keeping its own opening choices takes them first,
	// from `prev`: its derived choices follow its menu, its type and its case
	// changes (the worker's record), which later steps of the batch change,
	// and `diffEntrySupplies` edits the list `prev` derives.
	const entryMaterializations: Mutation[] = [];
	// A shared entry's choices read its parent's, so they are edited around
	// every form's own: its left-out choices leave before a parent drops one
	// (else the entry's replacement row already dangles and is no choice to
	// remove), and its restored, edited and moved ones arrive after a parent
	// gains one (else there is nothing to restore), whatever the forms' order.
	const sharedEntryLeaving: Mutation[] = [];
	const sharedEntryArriving: Mutation[] = [];
	// Granular collection edits — case-list columns / search-inputs /
	// case-list metadata + select options — keyed by item uuid so concurrent
	// edits to different items merge.
	const collections: Mutation[] = [];

	// (1) App-level scalars. `caseTypes` is deferred to the very end —
	// the field reducers mutate it as a catalog side effect, so pinning
	// it must follow every structural mutation.
	if (prev.appName !== next.appName) {
		appLevel.push({ kind: "setAppName", name: next.appName });
	}
	if (!deepEqual(prev.connectRoles, next.connectRoles)) {
		appLevel.push({ kind: "setConnectRoles", roles: next.connectRoles });
	}
	if (prev.logo !== next.logo) {
		appLevel.push({ kind: "setAppLogo", logo: next.logo ?? null });
	}
	const oldSearches = prev.appSettings.projectSearches ?? {};
	const searches = next.appSettings.projectSearches ?? {};
	for (const [key, search] of Object.entries(searches)) {
		const uuid = asUuid(key);
		const old = oldSearches[uuid];
		if (old?.name !== search.name)
			appLevel.push({
				kind: "setAppSettings",
				settings: {
					projectSearch: {
						operation: old ? "rename" : "add",
						uuid,
						name: search.name,
					},
				},
			});
	}
	for (const key of Object.keys(oldSearches)) {
		if (!Object.hasOwn(searches, key))
			appLevel.push({
				kind: "setAppSettings",
				settings: { projectSearch: { operation: "remove", uuid: asUuid(key) } },
			});
	}
	const settingsPatch = appSettingsPatch(prev.appSettings, next.appSettings);
	if (settingsPatch !== undefined) {
		appLevel.push({ kind: "setAppSettings", settings: settingsPatch });
	}
	collections.push(...diffUserCollections(prev, next));
	collections.push(...diffOrganizationCollections(prev, next));
	collections.push(...diffAutomationCollections(prev, next));

	// ── Module / form / field set deltas ──────────────────────────────
	const moduleDelta = setDelta(
		Object.keys(prev.modules),
		Object.keys(next.modules),
	);
	const formDelta = setDelta(Object.keys(prev.forms), Object.keys(next.forms));
	const fieldSets = setDelta(
		Object.keys(prev.fields),
		Object.keys(next.fields),
	);

	const removedModuleSet = new Set(moduleDelta.removed);
	const demotedRootSet = new Set(
		moduleDelta.common.filter(
			(uuid) =>
				moduleParent(prev, uuid) === null && moduleParent(next, uuid) !== null,
		),
	);

	// Child → parent reverse indexes from each side's `fieldOrder`, built
	// once and threaded to the ancestor / evacuation helpers.
	const prevParentMap = buildParentMap(prev);
	const nextParentMap = buildParentMap(next);

	// A field whose kind changes between two kinds no `convertField` converts
	// between leaves by name and comes back under its own uuid, with every
	// surviving field of its subtree on either side (`rebornFields`): for the
	// rest of the diff each is both removed and added.
	const reborn = rebornFields(prev, next, fieldSets.common);
	const fieldDelta: SetDelta =
		reborn.size === 0
			? fieldSets
			: {
					removed: [...fieldSets.removed, ...reborn],
					added: [...fieldSets.added, ...reborn],
					common: fieldSets.common.filter((uuid) => !reborn.has(uuid)),
				};

	// Field structural reconciliation (adds + moves) is computed up front and
	// emitted later in the phase order.
	const fieldTree = reconcileFieldTree(
		prev,
		next,
		fieldDelta,
		prevParentMap,
		nextParentMap,
		reborn,
	);

	yield;
	// (2) Removes — top survivors only.
	//
	// A removed module cascades its forms + their fields; a removed form
	// cascades its fields. So only emit `removeForm` for a form whose
	// owning module survives, and `removeField` for a field whose owning
	// form AND every ancestor container survive — otherwise a parent
	// remove already deletes it.
	for (const uuid of [...moduleDelta.removed].sort((left, right) => {
		const leftIsChild = moduleParent(prev, left) !== null;
		const rightIsChild = moduleParent(prev, right) !== null;
		return Number(rightIsChild) - Number(leftIsChild);
	})) {
		const mutation: Mutation = { kind: "removeModule", uuid };
		const previousParent = moduleParent(prev, uuid);
		if (
			previousParent !== undefined &&
			previousParent !== null &&
			demotedRootSet.has(previousParent)
		) {
			preDemotionModuleRemoves.push(mutation);
		} else {
			removes.push(mutation);
		}
	}
	for (const uuid of formDelta.removed) {
		const owningModule = ownerModuleOfForm(prev, uuid);
		if (owningModule !== undefined && removedModuleSet.has(owningModule)) {
			continue; // Module remove cascades this form away.
		}
		removes.push({ kind: "removeForm", uuid });
	}
	// A reborn field is removed by name, deepest first, ahead of every other
	// field removal: the removal that names it is what lets its re-add keep
	// its uuid (`mutationIdentityAdmission.ts`), so no ancestor's removal may
	// cascade it away first.
	for (const uuid of [...reborn]
		.map((field) => ({ field, depth: fieldDepth(prevParentMap, field) }))
		.sort((left, right) => right.depth - left.depth)
		.map(({ field }) => field)) {
		removes.push({ kind: "removeField", uuid });
	}
	for (const uuid of fieldDelta.removed) {
		if (reborn.has(uuid)) continue;
		if (fieldRemovedByAncestor(uuid, next, prevParentMap, reborn)) continue;
		removes.push({ kind: "removeField", uuid });
	}

	// (3) Adds — parent before child.
	//
	// Modules in `next.moduleOrder` order; for each added module its forms
	// (in `next.formOrder`) and fields (pre-order) follow. For modules
	// that already existed, their newly-added forms + fields still need
	// adding — handled by the form/field add passes below, keyed off the
	// set deltas.
	const addedModuleSet = new Set(moduleDelta.added);
	const prevSiblings = moduleSiblingGroups(prev);
	const nextSiblings = moduleSiblingGroups(next);
	const availableRoots = new Set(prevSiblings(null));
	const availableChildren = new Map<Uuid, Set<Uuid>>(
		nextSiblings(null).map((rootUuid) => [
			rootUuid,
			new Set(
				prevSiblings(rootUuid).filter(
					(uuid) => moduleParent(next, uuid) === rootUuid,
				),
			),
		]),
	);
	/* Each module's first place among its siblings in `next`, which is
	 * where `indexOf` finds it in its sibling group. */
	const siblingIndex = new Map<Uuid, number>();
	const groupSize = new Map<Uuid | null, number>();
	for (const uuid of next.moduleOrder) {
		const parent = moduleParent(next, uuid);
		if (parent === undefined) continue;
		const at = groupSize.get(parent) ?? 0;
		groupSize.set(parent, at + 1);
		if (!siblingIndex.has(uuid)) siblingIndex.set(uuid, at);
	}
	/* The nearest of `siblings.slice(0, at)` from its end that `available`
	 * holds, read in place. */
	const nearestAvailable = (
		siblings: readonly Uuid[],
		at: number,
		available: ReadonlySet<Uuid>,
	): Uuid | undefined => {
		const end =
			at < 0
				? Math.max(siblings.length + at, 0)
				: Math.min(at, siblings.length);
		for (let index = end - 1; index >= 0; index--) {
			const candidate = siblings[index] as Uuid;
			if (available.has(candidate)) return candidate;
		}
		return undefined;
	};

	for (const uuid of next.moduleOrder) {
		if (!addedModuleSet.has(uuid)) continue;
		const module = ownRecordValue(next.modules, uuid) as Module;
		const parent = module.parentModuleUuid ?? null;
		const siblings = nextSiblings(parent);
		const at = siblingIndex.get(uuid) ?? -1;
		if (parent === null) {
			const after = nearestAvailable(siblings, at, availableRoots);
			rootModuleAdds.push(
				addModuleMutation(unheldModule(module), after ?? null),
			);
			availableRoots.add(uuid);
		} else {
			const available = availableChildren.get(parent) ?? new Set<Uuid>();
			const after = nearestAvailable(siblings, at, available);
			childModuleAdds.push(
				addModuleMutation(unheldModule(module), after ?? null),
			);
			available.add(uuid);
			availableChildren.set(parent, available);
		}
	}

	// Field adds + cross-parent moves + reorders were reconciled together in
	// `reconcileFieldTree` above (its mutations are emitted later in the
	// phase order).

	yield;
	// ── Common entities: renames, converts, updates, media ────────────

	// Modules.
	for (const uuid of moduleDelta.common) {
		const prevModule = ownRecordValue(prev.modules, uuid) as Module;
		const nextModule = ownRecordValue(next.modules, uuid) as Module;
		updates.push(
			...diffEntryPoint(prevModule.entryPoint, nextModule.entryPoint, {
				kind: "module",
				moduleUuid: uuid,
			}),
			...diffEntryPoint(
				prevModule.caseListEntryPoint,
				nextModule.caseListEntryPoint,
				{ kind: "case-list", moduleUuid: uuid },
			),
		);
		const sharedEdits = diffListedFormSettings(
			uuid,
			prevModule.formsFromMenu,
			nextModule.formsFromMenu,
			next,
		);
		for (const edit of sharedEdits) {
			if (edit.kind === "removeEntryPoint") listedFormLinkRemoves.push(edit);
			else updates.push(edit);
		}
		const p = prevModule as unknown as Record<string, unknown>;
		const n = nextModule as unknown as Record<string, unknown>;
		if (p.name !== n.name) {
			renames.push({ kind: "renameModule", uuid, newId: n.name as string });
		}
		const patch = propertyPatch(p, n, MODULE_PATCH_SKIP);
		// Removing the form already drops a setting that names it. A
		// separate clear on Redo would also erase a peer's replacement.
		const saved = prevModule.dormantRegistrationMedia;
		if (
			registerInverses?.has(uuid) ||
			(saved &&
				!nextModule.dormantRegistrationMedia &&
				prev.forms[saved.formUuid] &&
				!next.forms[saved.formUuid])
		)
			delete patch.dormantRegistrationMedia;
		const oldRegister = prevModule.caseListRegistrationForm,
			newRegister = nextModule.caseListRegistrationForm;
		if (
			oldRegister?.kind === "always" &&
			newRegister?.kind === "always" &&
			deepEqual(
				{ ...oldRegister, mediaByLanguage: undefined },
				{ ...newRegister, mediaByLanguage: undefined },
			)
		) {
			delete patch.caseListRegistrationForm;
			for (const [language, languageEntry] of changedLanguageEntries(
				oldRegister.mediaByLanguage,
				newRegister.mediaByLanguage,
			)) {
				media.push({
					kind: "setFormMedia",
					uuid: newRegister.formUuid,
					registrationOf: uuid,
					icon: null,
					audioLabel: null,
					language,
					languageEntry,
				});
			}
		}
		if (Object.keys(patch).length > 0) {
			updates.push({
				kind: "updateModule",
				uuid,
				patch: patch as Extract<Mutation, { kind: "updateModule" }>["patch"],
				...(registerInverses && !saved && patch.dormantRegistrationMedia
					? { expectNoSavedRegister: true as const }
					: {}),
			});
		}
		for (const [language, languageEntry] of changedLanguageEntries(
			prevModule.mediaByLanguage,
			nextModule.mediaByLanguage,
		)) {
			media.push({
				kind: "setModuleMedia",
				uuid,
				icon: null,
				audioLabel: null,
				language,
				languageEntry,
			});
		}
		if (menuMediaChanged(p, n)) {
			media.push({
				kind: "setModuleMedia",
				uuid,
				icon: nextModule.icon ?? null,
				audioLabel: nextModule.audioLabel ?? null,
			});
		}
		const previousItem = prevModule.caseListMenuItem,
			nextItem = nextModule.caseListMenuItem;
		if (
			previousItem &&
			nextItem &&
			deepEqual(
				{ ...previousItem, mediaByLanguage: undefined },
				{ ...nextItem, mediaByLanguage: undefined },
			)
		) {
			for (const [language, languageEntry] of changedLanguageEntries(
				previousItem.mediaByLanguage,
				nextItem.mediaByLanguage,
			)) {
				media.push({
					kind: "setModuleMedia",
					uuid,
					caseListItem: true,
					icon: null,
					audioLabel: null,
					language,
					languageEntry,
				});
			}
		} else if (!deepEqual(previousItem, nextItem)) {
			updates.push({
				kind: "setCaseListMenuItem",
				uuid,
				item:
					nextModule.caseListMenuItem === undefined
						? null
						: cloneEntity(nextModule.caseListMenuItem),
			});
		}
		// `caseListConfig` is excluded from the generic patch — its content is
		// diffed into an idempotent birth plus granular column / search-input /
		// `setCaseListMeta` kinds. A case-type flip never snapshots the config;
		// only an explicit config removal uses `updateModule{caseListConfig:null}`.
		collections.push(
			...diffCaseListConfig(prevModule, nextModule, uuid),
			...diffCaseSearchConfig(prevModule, nextModule, uuid),
		);
	}

	yield;
	// Forms. Each form's module is the first, in `formOrder`'s key order, whose
	// sequence holds it, found in one pass over every sequence.
	const firstModuleOf = new Map<string, string>();
	if (formDelta.common.length > 0)
		for (const key of Object.keys(next.formOrder))
			for (const formUuid of next.formOrder[asUuid(key)] ?? [])
				if (!firstModuleOf.has(formUuid)) firstModuleOf.set(formUuid, key);
	for (const uuid of formDelta.common) {
		const prevForm = ownRecordValue(prev.forms, uuid) as Form;
		const nextForm = ownRecordValue(next.forms, uuid) as Form;
		const moduleUuid = firstModuleOf.get(uuid);
		if (moduleUuid)
			updates.push(
				...diffEntryPoint(prevForm.entryPoint, nextForm.entryPoint, {
					kind: "form",
					moduleUuid: asUuid(moduleUuid),
					formUuid: uuid,
				}),
			);
		const p = prevForm as unknown as Record<string, unknown>;
		const n = nextForm as unknown as Record<string, unknown>;
		if (p.name !== n.name) {
			renames.push({ kind: "renameForm", uuid, newId: n.name as string });
		}
		const patch = propertyPatch(p, n, FORM_PATCH_SKIP);
		if (Object.keys(patch).length > 0) {
			updates.push({
				kind: "updateForm",
				uuid,
				patch: patch as Partial<Form>,
			});
		}
		updates.push(...diffCaseOperations(prevForm, nextForm, uuid));
		if (
			prevForm.caseSelections === undefined &&
			nextForm.caseSelections !== undefined
		)
			entryMaterializations.push({
				kind: "updateForm",
				uuid,
				patch: {},
				entryChange: { operation: "use-form-choices" },
			});
		const supplies = diffEntrySupplies(prev, next, prevForm, nextForm);
		if (nextForm.shadowOf === undefined) updates.push(...supplies);
		else {
			const choiceOf = (m: Mutation) =>
				m.kind === "updateForm" &&
				m.entryChange !== undefined &&
				(m.entryChange.operation.endsWith("-choice") ||
					m.entryChange.operation === "change-shared-form");
			const reparented = supplies.some(
				(m) =>
					m.kind === "updateForm" &&
					m.entryChange?.operation === "change-shared-form",
			);
			for (const m of supplies) {
				if (!choiceOf(m)) updates.push(m);
				else if (
					!reparented &&
					m.kind === "updateForm" &&
					m.entryChange?.operation === "remove-choice"
				)
					sharedEntryLeaving.push(m);
				else sharedEntryArriving.push(m);
			}
		}
		const otherwise = diffFormOtherwise(prevForm, nextForm, uuid);
		updates.push(
			...otherwise.beforeLinks,
			...diffFormLinks(
				prevForm.formLinks ?? [],
				nextForm.formLinks ?? [],
				uuid,
			),
			...otherwise.afterLinks,
		);
		for (const [language, languageEntry] of changedLanguageEntries(
			prevForm.mediaByLanguage,
			nextForm.mediaByLanguage,
		)) {
			media.push({
				kind: "setFormMedia",
				uuid,
				icon: null,
				audioLabel: null,
				language,
				languageEntry,
			});
		}
		if (menuMediaChanged(p, n)) {
			media.push({
				kind: "setFormMedia",
				uuid,
				icon: nextForm.icon ?? null,
				audioLabel: nextForm.audioLabel ?? null,
			});
		}
	}

	yield;
	// Fields.
	//
	// Field ids ride their per-kind UUID-local `updateField` patches. An app-wide property rename was proved and returned
	// above as the batch-exclusive semantic command; this ordinary path never
	// guesses migration intent from one field.
	for (const uuid of fieldDelta.common) {
		const pField = ownRecordValue(prev.fields, uuid) as Field;
		const nField = ownRecordValue(next.fields, uuid) as Field;
		const p = pField as unknown as Record<string, unknown>;
		const n = nField as unknown as Record<string, unknown>;

		// kind change → convertField. The reducer reconciles the field to
		// the new kind, carrying over only the destination kind's declared
		// slots from the OLD field; the update pass below then pins every
		// remaining slot to its `next` value against the new kind.
		const kindChanged = pField.kind !== nField.kind;
		if (kindChanged) {
			converts.push({
				kind: "convertField",
				uuid,
				toKind: nField.kind,
				...(convertNeedsOptionSeed(pField, nField.kind) &&
					"optionsSource" in nField && {
						optionsSource: cloneEntity(nField.optionsSource),
					}),
				...(convertNeedsLabelSeed(pField, nField.kind) &&
					"label" in nField &&
					nField.label !== undefined && {
						label: cloneEntity(nField.label),
					}),
			});
		}

		// Generic property patch — every non-media, non-uuid, non-kind,
		// non-`order`, non-`options` key, INCLUDING `id`. On a kind change the
		// patch must cover EVERY differing key the new kind declares (the convert
		// carried the old field's values, not next's), so build it against
		// `next`'s value for every key present there plus a clear for any key the
		// convert may have carried that `next` doesn't have.
		const skip = FIELD_PATCH_SKIP;
		const patch = kindChanged
			? fieldPatchForConvertedField(p, n, nField.kind, skip)
			: propertyPatch(p, n, skip);
		const previousOptionsSource =
			"optionsSource" in pField ? pField.optionsSource : undefined;
		const nextOptionsSource =
			"optionsSource" in nField ? nField.optionsSource : undefined;
		const optionsSourceChanged =
			(nField.kind === "single_select" || nField.kind === "multi_select") &&
			!deepEqual(previousOptionsSource, nextOptionsSource);
		const bothInline =
			previousOptionsSource?.kind === "inline" &&
			nextOptionsSource?.kind === "inline";
		const sourceNeedsAtomicReplacement =
			optionsSourceChanged &&
			!bothInline &&
			!convertNeedsOptionSeed(pField, nField.kind);
		if (sourceNeedsAtomicReplacement) {
			patch.optionsSource = cloneEntity(nextOptionsSource);
		}
		// A repeat's mode decides which of its slots exist, and the reducer drops
		// the old mode's slots as the mode changes (`mutations/fields.ts`). A
		// clear of one the new mode never declares fits no mode's patch schema.
		if (
			!kindChanged &&
			pField.kind === "repeat" &&
			nField.kind === "repeat" &&
			pField.repeat_mode !== nField.repeat_mode
		) {
			const declared = pickFieldKeysForKind(
				{ ...patch, repeat_mode: nField.repeat_mode },
				"repeat",
			);
			for (const key of Object.keys(patch))
				if (patch[key] === null && !Object.hasOwn(declared, key))
					delete patch[key];
		}
		if (Object.keys(patch).length > 0) {
			updates.push({
				kind: "updateField",
				uuid,
				targetKind: nField.kind,
				patch,
			} as Mutation);
		}

		// Field message media — one `setFieldMedia` per changed slot.
		media.push(
			...diffFieldMedia(p, n, uuid, kindChanged ? nField.kind : undefined),
		);

		// Select options — diffed per-uuid into the granular option kinds (a
		// content change excludes `order`/`uuid`; an `order` shift emits a
		// `moveOption`). A field added this batch carries its options inline on
		// `addField`, so the option diff runs for COMMON fields only.
		if (bothInline) {
			collections.push(...diffOptions(pField, nField, uuid));
		}
	}

	const moduleStructure = reconcileModuleOrders(prev, next, moduleDelta);

	yield;
	// Form structural — cross-module moves (including forms evacuated out of
	// removed modules) plus same-module sequence changes.
	const formStructure = reconcileFormOrders(prev, next, formDelta);
	adds.push(...formStructure.adds);

	// `fieldTree` (field ADDS + cross-parent MOVES + reorders) was computed
	// up front. EVACUATIONS — moves of surviving forms/fields OUT of a
	// soon-to-be-removed parent — must precede the removes, or the cascade
	// would delete the survivor. Everything else is structural `rest`,
	// emitted after the removes.
	evacuations.push(...formStructure.evacuations, ...fieldTree.evacuations);
	fieldStructure.push(...formStructure.rest, ...fieldTree.rest);
	orders.push(...moduleStructure.reorders);

	// Phase order (see the function header): opening choices a form starts
	// keeping, materialized over `prev` → app scalars → root births and
	// promotions → child births and form births → form/field evacuations →
	// removed children that block a surviving root's demotion → remaining
	// module relocations → ordinary removes → field/form structural rest →
	// content/media/collections → module order → catalog. Evacuations lead an
	// early child removal because that removed module may still own a surviving
	// form; the child removal leads reparenting because the reducer refuses to
	// demote a root while any child remains.
	/* A language's own files name the language, and target admission takes
	 * them only once the app holds it, so a file in a language the target
	 * adds waits until the localization diff has added it. */
	const priorLanguages = new Set(beforeLanguages.languageOrder);
	const awaitingLanguage: Mutation[] = [];
	const structural: Mutation[] = [
		// Compare file links and their use with the state this step starts
		// from, before any menu, list or form change can mask a peer edit.
		...(registerInverses?.values() ?? []),
		...entryMaterializations,
		...appLevel,
		...listedFormLinkRemoves,
		...rootModuleAdds,
		...moduleStructure.promotions,
		...childModuleAdds,
		...adds,
		...evacuations,
		...preDemotionModuleRemoves,
		...moduleStructure.reparenting,
		...removes,
		...fieldStructure,
		...renames,
		...converts,
		...sharedEntryLeaving,
		...updates,
		...sharedEntryArriving,
		...media,
		...collections,
		...orders,
	].filter((mutation) => {
		if (
			(mutation.kind === "setFieldMedia" ||
				mutation.kind === "setModuleMedia" ||
				mutation.kind === "setFormMedia") &&
			mutation.language !== undefined &&
			!priorLanguages.has(mutation.language)
		) {
			awaitingLanguage.push(mutation);
			return false;
		}
		return true;
	});

	// (6) Case-type catalog — granular catalog mutations (declare / retire /
	// add-property / set-property / remove-property / set-meta) keyed by
	// `(type, property)` name so a co-member's concurrent catalog add survives
	// the re-apply.
	//
	// ONLY the FIELD reducers mutate the catalog as a side effect
	// (`ensureCatalogProperty`, which now appends a writer's property to an
	// EXISTING declared type — it no longer mints the type). So when a field
	// add/convert/update is present, diff the catalog against the REPLAYED
	// structural state — the residual the side effects didn't reproduce (a
	// direct declaration / retirement / meta change / property edit). With no
	// field edit, the catalog is reached only by the granular kinds, so diff
	// `prev → next` directly (skipping the O(doc) replay).
	//
	// (A genuinely concurrent edit to the SAME property name stays
	// last-writer-wins — the documented multiplayer-GA limit.)
	// Only `updateField` reaches the catalog (its `ensureCatalogProperty`
	// side effect) — `updateModule` / `updateForm` patches never do. Gating on
	// any `updates` entry fired the O(doc) replay on a routine module-purpose /
	// form-settings save; gate on a field-touching mutation instead.
	const fieldCatalogTouched =
		fieldStructure.length > 0 ||
		converts.length > 0 ||
		updates.some((m) => m.kind === "updateField");
	if (fieldCatalogTouched) yield;
	const admittedStructural = fieldCatalogTouched
		? admitMutationBatch(structural)
		: undefined;
	const structuralReplay =
		admittedStructural === undefined
			? undefined
			: appliedBatch(prev, admittedStructural).doc;
	const fromCatalog =
		structuralReplay === undefined
			? prev.caseTypes
			: structuralReplay.caseTypes;
	const catalogDelta = diffCatalog(fromCatalog, next.caseTypes);
	structural.push(...catalogDelta);
	yield;
	/* One replay serves both the after-submit residual and the localization
	 * diff: the residual is a tail of `updateForm` patches, so the
	 * localization base is that replay with the tail applied on top. Where
	 * the catalog adds nothing, the batch is the one just replayed, and so is
	 * its replay. Where it adds a tail and `prev` holds no translation, the
	 * tail is applied on top of that replay as the residual is, since a
	 * catalog mutation writes no form, menu, field or language and no other
	 * batch-level step of the reducer reads it
	 * (`__tests__/diffReplay.property.test.ts`). Where `prev` holds a
	 * translation, the whole batch is replayed as one: a batch prunes
	 * translations once, at its end, and the structural part alone can leave
	 * a case property's option with no unit that the catalog tail gives back,
	 * so its own prune would drop a translation the one batch keeps. */
	const replayed =
		structural.length === 0
			? prev
			: structuralReplay !== undefined && catalogDelta.length === 0
				? structuralReplay
				: structuralReplay !== undefined && !holdsTranslation(prev)
					? appliedBatch(structuralReplay, admitMutationBatch(catalogDelta)).doc
					: appliedBatch(prev, admitMutationBatch(structural)).doc;
	yield;
	const residual = postSubmitResidual(replayed, next);
	structural.push(...residual);
	const localizationBase =
		residual.length === 0
			? replayed
			: appliedBatch(replayed, admitMutationBatch(residual)).doc;
	const localization = diffLocalization(localizationBase, next);
	structural.push(...localization, ...awaitingLanguage);
	// A source relabel also remaps existing profiles. Diff their settings from
	// those remapped values, then add or edit profiles after their languages exist.
	const relabel = localization.find(
		(mutation) => mutation.kind === "relabelSourceLanguage",
	);
	const profileBase =
		relabel === undefined ||
		localizationBase.appSettings.installationProfiles === undefined
			? localizationBase
			: appliedBatch(localizationBase, [relabel]).doc;
	structural.push(
		...diffInstallationProfiles(profileBase.appSettings, next.appSettings),
	);
	if (
		!deepEqual(
			localizationBase.appSettings.retainedMenuOrder,
			next.appSettings.retainedMenuOrder,
		)
	)
		structural.push({
			kind: "setAppSettings",
			settings: {
				retainedMenuOrder: next.appSettings.retainedMenuOrder ?? null,
			},
		});

	// Held placements last: no other mutation writes a held slot, and
	// localization writes none, so `localizationBase` holds what every
	// mutation before this one leaves held.
	structural.push(...diffPlacementHolds(localizationBase, next));

	return structural;
}

/**
 * A menu-shape write reconciles its forms' after-submit destinations and
 * built-in otherwise as it replays, and the form patches in the batch can run
 * before it (the `setCaseListMeta` and module-order kinds run late). A batch
 * that writes a menu or a form reconciles at its end too, where it turns
 * whether every form listed from a menu above opens one chosen case
 * (`mutations/modules.ts::reconcileFirstMenuCaseAtBatchEnd`). So every form whose
 * destination differs, in the batch's replay (`replayed`), from the target
 * gets one final `updateForm`, and every form whose otherwise differs one
 * final `setFormOtherwise`, which land the target's slots exactly. A slot no
 * reconciliation touched is the one the batch's own patches set, which is
 * the target's, so it adds nothing.
 */
function postSubmitResidual(
	replayed: BlueprintDoc,
	next: BlueprintDoc,
): Mutation[] {
	const out: Mutation[] = [];
	for (const [formUuid, form] of Object.entries(next.forms)) {
		const replayedForm = replayed.forms[formUuid];
		if (replayedForm === undefined) continue;
		if (replayedForm.postSubmit !== form.postSubmit) {
			out.push({
				kind: "updateForm",
				uuid: asUuid(formUuid),
				patch: { postSubmit: form.postSubmit ?? null },
			});
		}
		if (!deepEqual(replayedForm.otherwise, form.otherwise)) {
			out.push({
				kind: "setFormOtherwise",
				formUuid: asUuid(formUuid),
				otherwise:
					form.otherwise === undefined ? null : cloneEntity(form.otherwise),
			});
		}
	}
	return out;
}

export class LocalizationEndpointNotRepresentableError extends Error {
	readonly name = "LocalizationEndpointNotRepresentableError";

	constructor() {
		super(
			"The localization endpoint changes source identity or language order in a way the product mutation dialect cannot represent.",
		);
	}
}

/**
 * The code the target document stores for a language. The diff is the one
 * producer of a language mutation that does not mint: it carries the target's
 * own code, so an undo of a removal restores the code the language had.
 */
function storedWireCode(
	localization: EffectiveAppLocalization,
	tag: LanguageTag,
): string {
	const wireCode = localization.wireCodes[tag];
	if (wireCode === undefined)
		throw new LocalizationEndpointNotRepresentableError();
	return wireCode;
}

/** Diff app-language metadata and per-unit overlays after structural edits. */
function diffLocalization(prev: BlueprintDoc, next: BlueprintDoc): Mutation[] {
	if (deepEqual(prev.localization, next.localization)) return [];
	const out: Mutation[] = [];
	const before = effectiveAppLocalization(prev.localization);
	const after = effectiveAppLocalization(next.localization);

	// A one-language app can take another identity for its canonical text.
	if (before.sourceLanguage !== after.sourceLanguage) {
		if (before.languageOrder.length !== 1)
			throw new LocalizationEndpointNotRepresentableError();
		out.push({
			kind: "relabelSourceLanguage",
			language: parseLanguageTag(after.sourceLanguage),
			wireCode: storedWireCode(after, after.sourceLanguage),
		});
	}

	let working = appliedBatch(prev, out).doc;
	let current = effectiveAppLocalization(working.localization);
	// A language the target drops whose wire code a language it adds carries
	// leaves first, so the add does not meet its own code held; every other
	// removal waits until the target's default is in place. One that is the
	// default hands the default on before it leaves: to the target's default
	// when the app already holds it, else to the source language, which every
	// endpoint here keeps.
	const incomingCodes = new Set(
		after.languageOrder
			.filter((tag) => current.wireCodes[tag] !== after.wireCodes[tag])
			.map((tag) => storedWireCode(after, tag)),
	);
	for (const tag of current.languageOrder) {
		if (
			!after.languageOrder.includes(tag) &&
			tag !== current.sourceLanguage &&
			incomingCodes.has(storedWireCode(current, tag))
		) {
			if (tag === current.defaultLanguage) {
				out.push({
					kind: "setDefaultLanguage",
					code: current.languageOrder.includes(after.defaultLanguage)
						? after.defaultLanguage
						: current.sourceLanguage,
				});
			}
			out.push({ kind: "removeLanguage", code: tag });
		}
	}
	working = appliedBatch(prev, out).doc;
	current = effectiveAppLocalization(working.localization);
	const changes = current.languageOrder.flatMap((language) => {
		const from = storedWireCode(current, language);
		const to = after.wireCodes[language];
		return to !== undefined && from !== to ? [{ language, from, to }] : [];
	});
	if (changes.length) out.push({ kind: "rebindLanguageCodes", changes });
	for (const tag of after.languageOrder) {
		if (!current.languageOrder.includes(tag)) {
			out.push({
				kind: "addLanguage",
				language: parseLanguageTag(tag),
				wireCode: storedWireCode(after, tag),
			});
		}
	}
	working = appliedBatch(prev, out).doc;
	current = effectiveAppLocalization(working.localization);
	// Install the new default before removing a language that currently starts
	// the app. Then move only the surviving languages whose anchors differ.
	let ordered = current.languageOrder;
	if (current.defaultLanguage !== after.defaultLanguage) {
		out.push({
			kind: "moveLanguage",
			code: after.defaultLanguage,
			after: null,
		});
		ordered = spliceAfter(ordered, after.defaultLanguage, null);
	}
	for (const move of sequenceMovesTo(ordered, after.languageOrder))
		out.push({ kind: "moveLanguage", code: move.uuid, after: move.after });
	for (const tag of current.languageOrder) {
		if (!after.languageOrder.includes(tag)) {
			out.push({ kind: "removeLanguage", code: tag });
		}
	}

	const languaged = appliedBatch(prev, out).doc;
	current = effectiveAppLocalization(languaged.localization);
	if (
		!deepEqual(current.languageOrder, after.languageOrder) ||
		current.sourceLanguage !== after.sourceLanguage ||
		after.languageOrder.some(
			(tag) => current.wireCodes[tag] !== after.wireCodes[tag],
		)
	) {
		throw new LocalizationEndpointNotRepresentableError();
	}
	// Original wording determines the fingerprint a target edit observes.
	const source = after.sourceLanguage;
	let original = languaged;
	let changedSharedWording = false;
	for (const code of [
		source,
		...after.languageOrder.filter((tag) => tag !== source),
	]) {
		if (
			Boolean(current.rtlProjectLanguages?.[code]) !==
			Boolean(after.rtlProjectLanguages?.[code])
		)
			out.push({
				kind: "setProjectLanguageDirection",
				code,
				direction: after.rtlProjectLanguages?.[code] ? "rtl" : "ltr",
			});
		const currentEntries = languageEntries(current, code) ?? {};
		const nextEntries = languageEntries(after, code) ?? {};
		for (const [unitId, entry] of Object.entries(nextEntries)) {
			if (!deepEqual(currentEntries[unitId], entry)) {
				if (code === source && changedSharedWording) {
					// A search message may include a shared guard that an earlier
					// edit in this batch has already changed.
					original = appliedBatch(prev, out).doc;
					changedSharedWording = false;
				}
				const snapshot = code === source ? original : next;
				const raw = snapshotTranslationUnits(snapshot).get(unitId);
				const unit = raw && wordingSourceUnit(snapshot, raw);
				if (
					code === source &&
					raw?.role === "search-runtime-validation-message"
				)
					changedSharedWording = true;
				const restoring =
					unit &&
					(entry.workerFallback !== undefined ||
						!translationSourceFingerprintsEqual(
							entry.sourceFingerprint,
							unit.sourceFingerprint,
						));
				out.push({
					kind: "setTranslation",
					language: code,
					unitId,
					entry: cloneEntity(entry),
					...(restoring && {
						restoreAgainst: {
							sourceFingerprint: unit.sourceFingerprint,
							previous: cloneEntity(currentEntries[unitId] ?? null),
						},
					}),
				});
			}
		}
		for (const unitId of Object.keys(currentEntries)) {
			if (nextEntries[unitId] === undefined) {
				out.push({
					kind: "setTranslation",
					language: code,
					unitId,
					entry: null,
				});
			}
		}
	}

	const replayed = appliedBatch(prev, out).doc;
	if (!deepEqual(replayed.localization, next.localization)) {
		throw new LocalizationEndpointNotRepresentableError();
	}
	return out;
}

function diffCaseOperations(
	prev: Form,
	next: Form,
	formUuid: Uuid,
): Mutation[] {
	const before = new Map(
		(prev.caseOperations ?? []).map((operation) => [operation.uuid, operation]),
	);
	const after = new Map(
		(next.caseOperations ?? []).map((operation) => [operation.uuid, operation]),
	);
	const mutations: Mutation[] = [];
	for (const [uuid] of before) {
		if (after.has(uuid)) continue;
		mutations.push({
			kind: "updateForm",
			uuid: formUuid,
			patch: {},
			caseOperationChange: { operation: "remove", uuid },
		});
	}
	// Births precede edits so every rank-bearing move is evaluated against the
	// batch's complete final membership by the authoritative conflict guard.
	for (const [uuid, operation] of after) {
		if (before.has(uuid)) continue;
		// A new operation starts unheld: its placement is written by
		// `holdPlacements` alone.
		const { placement: _held, ...value } = caseOperationSchema.parse(
			cloneEntity(operation),
		);
		mutations.push({
			kind: "updateForm",
			uuid: formUuid,
			patch: {},
			caseOperationChange: { operation: "add", value },
		});
	}
	for (const [uuid, operation] of after) {
		const prior = before.get(uuid);
		if (prior === undefined) continue;
		mutations.push(
			...caseOperationChangesForUpdate(formUuid, prior, cloneEntity(operation)),
		);
	}
	// Reorders last, against the PROJECTED sequence: removes have taken their
	// operations out and adds have appended theirs (an added own arm lands
	// first, as the reducer places it), so a move computed against `prev`
	// would name a position that never exists. Two docs cannot say which
	// operation the author dragged, so this derives the moves that reach the
	// target rather than reproducing a gesture.
	const added = (next.caseOperations ?? []).filter(
		(operation) => !before.has(operation.uuid),
	);
	const projected = [
		...added
			.filter((operation) => operation.action === "own")
			.map((operation) => operation.uuid),
		...(prev.caseOperations ?? [])
			.map((operation) => operation.uuid)
			.filter((uuid) => after.has(uuid)),
		...added
			.filter((operation) => operation.action !== "own")
			.map((operation) => operation.uuid),
	];
	for (const move of sequenceMovesTo(
		projected,
		(next.caseOperations ?? []).map((operation) => operation.uuid),
	)) {
		mutations.push({
			kind: "updateForm",
			uuid: formUuid,
			patch: {},
			caseOperationPatch: {
				operation: "move",
				uuid: move.uuid,
				after: move.after,
			},
		});
	}
	return mutations;
}

/**
 * A born module as `addModule` carries it: without its held kind. A new
 * module starts unheld; `holdPlacements` alone writes a hold.
 */
function unheldModule(module: Module): Module {
	const { heldKind: _held, ...rest } = cloneEntity(module);
	return rest;
}

/**
 * A born form as `addForm` carries it: without a held placement, its own
 * close's or any operation's. A new form starts unheld; `holdPlacements`
 * alone writes a hold.
 */
function unheldForm(form: Form): Form {
	const {
		ownClosePlacement: _held,
		heldSelectionTags: _selectionTags,
		heldBasicOpening: _basicOpening,
		caseChangeGroups: _caseChangeGroups,
		...rest
	} = cloneEntity(form);
	if (rest.caseOperations === undefined) return rest;
	return {
		...rest,
		caseOperations: rest.caseOperations.map(
			({ placement: _operationHeld, ...operation }) => operation,
		),
	};
}

/**
 * A born field as `addField` carries it: without its held slots
 * (`HELD_FIELD_KEYS`). A new field starts unheld; `holdPlacements` alone
 * writes a hold.
 */
function unheldField(field: Field): Field {
	const copy = cloneEntity(field);
	for (const key of HELD_FIELD_KEYS)
		delete (copy as Partial<Record<HeldFieldKey, unknown>>)[key];
	return copy;
}

// ── Held placements ──────────────────────────────────────────────────

/**
 * Every held-placement target of `doc`, keyed by target key, with what it
 * holds (`null` for none), in document order: modules in `moduleOrder`, each
 * module's kind, then its forms in `formOrder`, and for each form its
 * operations in array order, its own close, then its query repeats in field
 * order. This is the order `lib/doc/placementHolds.ts::readPlacementHolds`
 * reads holds in.
 */
function placementTargetsOf(
	doc: BlueprintDoc,
): ReadonlyMap<string, PlacementHoldEntry> {
	const targets = new Map<string, PlacementHoldEntry>();
	const add = (entry: PlacementHoldEntry) =>
		targets.set(placementTargetKey(entry), entry);
	for (const moduleUuid of doc.moduleOrder) {
		const module = ownRecordValue(doc.modules, moduleUuid);
		if (module !== undefined)
			add({
				target: "module-kind",
				moduleUuid,
				placement: module.heldKind ?? null,
			});
		for (const formUuid of orderedFormUuids(doc, moduleUuid)) {
			const form = ownRecordValue(doc.forms, formUuid);
			if (form === undefined) continue;
			for (const [uuid, tag] of Object.entries(form.heldSelectionTags ?? {}))
				add({
					target: "form-selection",
					formUuid,
					selectionUuid: uuid as Uuid,
					placement: { kind: "selection-tag", tag },
				});
			for (const operation of form.caseOperations ?? []) {
				add({
					target: "case-operation",
					formUuid,
					operationUuid: operation.uuid,
					placement: operation.placement ?? null,
				});
			}
			add({
				target: "own-close",
				formUuid,
				placement: form.ownClosePlacement ?? null,
			});
			add({
				target: "basic-opening",
				formUuid,
				placement: form.heldBasicOpening ?? null,
			});
			add({
				target: "case-change-groups",
				formUuid,
				placement: form.caseChangeGroups
					? { kind: "case-change-groups", positions: form.caseChangeGroups }
					: null,
			});
			const walk = (parentUuid: Uuid): void => {
				for (const fieldUuid of orderedFieldUuids(doc, parentUuid)) {
					const field = ownRecordValue(doc.fields, fieldUuid);
					if (field === undefined) continue;
					if (field.kind === "repeat" && field.repeat_mode === "query_bound")
						add({
							target: "query-repeat",
							fieldUuid,
							placement: field.placement ?? null,
						});
					walk(fieldUuid);
				}
			};
			walk(formUuid);
		}
	}
	return targets;
}

/**
 * The trailing `holdPlacements` that lands `next`'s holds on `replayed`, the
 * document every other mutation of the diff produces: one entry per target
 * `next` holds whose held value differs (`null` where `next` holds none), in
 * `next`'s document order. No structural payload carries a held slot, so a
 * target born in the diff arrives unheld and is held here; a target removed
 * with its owner is absent from `next` and emits nothing. Empty when every
 * hold already matches.
 */
function diffPlacementHolds(
	replayed: BlueprintDoc,
	next: BlueprintDoc,
): Mutation[] {
	const before = placementTargetsOf(replayed);
	const holds: PlacementHoldEntry[] = [];
	const after = placementTargetsOf(next);
	for (const [key, entry] of before) {
		if (
			entry.target === "form-selection" &&
			!after.has(key) &&
			ownRecordValue(next.forms, entry.formUuid)
		)
			holds.push({ ...entry, placement: null });
	}
	for (const [key, entry] of after) {
		if (deepEqual(before.get(key)?.placement ?? null, entry.placement))
			continue;
		holds.push(cloneEntity(entry));
	}
	return holds.length === 0 ? [] : [{ kind: "holdPlacements", holds }];
}

// ── Field-patch helpers ──────────────────────────────────────────────

/**
 * Build the reconciliation patch for a field whose kind changed. The
 * `convertField` reducer already ran (carrying the OLD field's values for
 * the destination kind's shared slots), so the patch must restore every
 * differing slot to `next`'s value — set each key `next` declares (that
 * isn't skipped) whose value the convert couldn't have produced, and
 * clear any non-skipped DESTINATION key that could have survived the
 * carry-over but is absent in `next`. Source-only keys are already dropped
 * by `convertField`; emitting them as `null` would put a key the destination
 * schema does not own into its strict patch.
 */
function fieldPatchForConvertedField(
	prev: Record<string, unknown>,
	next: Record<string, unknown>,
	targetKind: Field["kind"],
	skip: ReadonlySet<string>,
): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(next)) {
		if (key === "uuid" || key === "kind" || skip.has(key)) continue;
		// A present-but-`undefined` slot clears with `null`, not `undefined`:
		// the patch is JSON-serialized onto the persistence wire and
		// `JSON.stringify` drops `undefined`-valued keys.
		patch[key] = value === undefined ? null : cloneEntity(value);
	}
	for (const key of Object.keys(prev)) {
		if (key === "uuid" || key === "kind" || skip.has(key)) continue;
		if (fieldKindDeclaresKey(targetKind, key) && !Object.hasOwn(next, key)) {
			patch[key] = null;
		}
	}
	// A conversion to a group may give it `fieldList` by the birth rule,
	// over children this diff cannot see at the convert's moment, so a
	// group `next` holds without it clears it outright.
	if (
		targetKind === "group" &&
		prev.kind !== "group" &&
		!Object.hasOwn(next, "fieldList")
	) {
		patch.fieldList = null;
	}
	return patch;
}

// ── Cascade / ownership helpers ──────────────────────────────────────

/** The module uuid whose `formOrder` lists `formUuid`, or undefined. */
function ownerModuleOfForm(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Uuid | undefined {
	for (const [moduleUuid, order] of Object.entries(doc.formOrder)) {
		if (order.includes(formUuid)) return asUuid(moduleUuid);
	}
	return undefined;
}

/**
 * Does a removed field get cascade-deleted by its parent's removal — so it
 * needs no explicit `removeField`?
 *
 * A removed field is cascaded EXACTLY when its `prev` parent is itself
 * removed: that parent gets a `removeForm` / `removeField` (when ITS own
 * parent survives, by this same rule applied up the chain), and the reducer
 * cascade deletes the whole subtree. So the only field that needs an
 * explicit `removeField` is one whose parent SURVIVES into `next`.
 *
 * The survivor case includes the subtle one: a SURVIVING container nested
 * in a removed parent is EVACUATED out before the remove runs (see the
 * evacuation phase), carrying its children with it. A removed child of that
 * evacuated survivor escaped the doomed-ancestor cascade and so still needs
 * its own `removeField` — which this rule emits, because its parent (the
 * evacuated survivor) is in `next`.
 */
function fieldRemovedByAncestor(
	fieldUuid: Uuid,
	next: BlueprintDoc,
	prevParentMap: ReadonlyMap<Uuid, Uuid>,
	reborn: ReadonlySet<Uuid>,
): boolean {
	const parent = prevParentMap.get(fieldUuid);
	if (parent === undefined) return false;
	// Cascaded iff the parent does NOT survive — a removed form/container
	// parent owns the cascade; a surviving parent does not. A reborn parent
	// is removed by name, so its removal cascades too.
	return (
		reborn.has(parent) ||
		(ownRecordValue(next.forms, parent) === undefined &&
			ownRecordValue(next.fields, parent) === undefined)
	);
}

/** How many containers stand above a field in `prev`. */
function fieldDepth(
	prevParentMap: ReadonlyMap<Uuid, Uuid>,
	field: Uuid,
): number {
	let depth = 0;
	for (
		let at = prevParentMap.get(field);
		at !== undefined;
		at = prevParentMap.get(at)
	)
		depth++;
	return depth;
}

/**
 * The fields the diff removes and adds again under their own uuids. Each
 * field whose kind changes between two kinds no `convertField` converts
 * between (`isRepresentableConversion`: a section and a group, a text
 * question and a number) is one, since no mutation reshapes it in place.
 * So, closed over, is every surviving field anywhere in the subtree of one
 * of them on either side: a reborn container is gone between its removal
 * and its re-add, so nothing moves into or out of it, and everything it
 * holds on both sides leaves and comes back with it. Each comes back with
 * its content as `next` holds it, under the uuid every reader already
 * names, so a read of it is never rewritten.
 */
function rebornFields(
	prev: BlueprintDoc,
	next: BlueprintDoc,
	common: readonly Uuid[],
): Set<Uuid> {
	const reborn = new Set<Uuid>();
	for (const uuid of common) {
		const before = ownRecordValue(prev.fields, uuid) as Field;
		const after = ownRecordValue(next.fields, uuid) as Field;
		if (
			before.kind !== after.kind &&
			!isRepresentableConversion(before.kind, after.kind)
		)
			reborn.add(uuid);
	}
	if (reborn.size === 0) return reborn;
	const survives = new Set<Uuid>(common);
	const pending = [...reborn];
	const walked = [new Set<Uuid>(), new Set<Uuid>()];
	const docs = [prev, next];
	while (pending.length > 0) {
		const root = pending.pop() as Uuid;
		for (const [side, doc] of docs.entries()) {
			const stack = [root];
			while (stack.length > 0) {
				const at = stack.pop() as Uuid;
				if (walked[side].has(at)) continue;
				walked[side].add(at);
				for (const child of doc.fieldOrder[at] ?? []) {
					if (survives.has(child) && !reborn.has(child)) {
						reborn.add(child);
						pending.push(child);
					}
					stack.push(child);
				}
			}
		}
	}
	return reborn;
}

/** Whether some language of the document holds a translation. */
function holdsTranslation(doc: BlueprintDoc): boolean {
	const translations = doc.localization?.translations;
	if (translations === undefined) return false;
	return Object.values(translations).some(
		(entries) => entries !== undefined && Object.keys(entries).length > 0,
	);
}

// ── Order reconciliation per module / parent ─────────────────────────

interface ModuleRelocation {
	readonly uuid: Uuid;
	readonly from: Uuid | null;
	readonly to: Uuid | null;
	readonly after: Uuid | null;
}

/**
 * A relocation's final sibling anchor must land first. Class priority remains
 * the stable tie-breaker for independent moves, but cannot override that real
 * dependency (for example, a child reparent may follow a root demotion into
 * the same parent group).
 */
function orderModuleRelocations(
	prev: BlueprintDoc,
	relocations: readonly ModuleRelocation[],
	nextPosition: ReadonlyMap<Uuid, number>,
): ModuleRelocation[] {
	const byUuid = new Map(relocations.map((move) => [move.uuid, move]));
	const dependencies = new Map<Uuid, Set<Uuid>>(
		relocations.map((move) => [move.uuid, new Set<Uuid>()]),
	);
	for (const move of relocations) {
		if (move.after !== null) {
			const anchorMove = byUuid.get(move.after);
			if (anchorMove !== undefined) {
				if (anchorMove.to !== move.to) {
					throw new Error(
						`Module relocation ${move.uuid} follows ${move.after}, but they do not land in the same sibling group.`,
					);
				}
				dependencies.get(move.uuid)?.add(anchorMove.uuid);
			}
		}
		// A root cannot become a child while it still owns a child module. Every
		// surviving child that leaves it must land before the demotion.
		if (move.from === null && move.to !== null) {
			for (const childUuid of moduleSiblingUuids(prev, move.uuid)) {
				const childMove = byUuid.get(childUuid);
				if (childMove !== undefined && childMove.to !== move.uuid) {
					dependencies.get(move.uuid)?.add(childUuid);
				}
			}
		}
	}

	const priority = (move: ModuleRelocation): number =>
		move.to === null ? 0 : move.from !== null ? 1 : 2;
	const remaining = new Map(byUuid);
	const ordered: ModuleRelocation[] = [];
	while (remaining.size > 0) {
		const ready = [...remaining.values()]
			.filter((move) =>
				[...(dependencies.get(move.uuid) ?? [])].every(
					(dependency) => !remaining.has(dependency),
				),
			)
			.sort(
				(left, right) =>
					priority(left) - priority(right) ||
					(nextPosition.get(left.uuid) ?? 0) -
						(nextPosition.get(right.uuid) ?? 0) ||
					left.uuid.localeCompare(right.uuid),
			);
		const next = ready[0];
		if (next === undefined) {
			// One valid endpoint has an apparent cycle: a root A must wait for its
			// old child B to leave, while B's final position is immediately after A
			// in their new sibling group. Evacuate B after A's own predecessor; when
			// A lands at that same anchor it is inserted immediately before B, so the
			// final order is reached without a non-final persisted endpoint.
			let relaxed = false;
			for (const demotion of remaining.values()) {
				if (demotion.from !== null || demotion.to === null) continue;
				const successor = [...remaining.values()].find(
					(move) =>
						move.after === demotion.uuid &&
						dependencies.get(demotion.uuid)?.has(move.uuid) === true,
				);
				if (successor === undefined) continue;
				dependencies.get(successor.uuid)?.delete(demotion.uuid);
				if (demotion.after !== null && remaining.has(demotion.after)) {
					dependencies.get(successor.uuid)?.add(demotion.after);
				}
				remaining.set(successor.uuid, {
					...successor,
					after: demotion.after,
				});
				relaxed = true;
				break;
			}
			if (relaxed) continue;
			const blocked = [...remaining.keys()].toSorted().join(", ");
			throw new Error(
				`Cyclic module relocation dependencies prevent a replayable diff: ${blocked}.`,
			);
		}
		ordered.push(next);
		remaining.delete(next.uuid);
	}
	return ordered;
}

/**
 * Reconcile one-tier menu parentage and sibling order. Parent changes lead the
 * remove phase so a surviving child can leave a doomed parent and a root can
 * shed its children before becoming a child. Pure sibling reorders run later.
 */
function reconcileModuleOrders(
	prev: BlueprintDoc,
	next: BlueprintDoc,
	moduleDelta: SetDelta,
): {
	promotions: Mutation[];
	reparenting: Mutation[];
	reorders: Mutation[];
} {
	const promotions: Mutation[] = [];
	const reparenting: Mutation[] = [];
	const reorders: Mutation[] = [];
	const relocated = new Set<Uuid>();
	const nextPosition = new Map(next.moduleOrder.map((uuid, at) => [uuid, at]));
	const relocations: ModuleRelocation[] = [];
	const nextSiblings = moduleSiblingGroups(next);
	const prevSiblings = moduleSiblingGroups(prev);

	for (const uuid of moduleDelta.common) {
		const from = moduleParent(prev, uuid);
		const to = moduleParent(next, uuid);
		if (from === undefined || to === undefined || from === to) continue;
		relocated.add(uuid);
		const siblings = nextSiblings(to);
		const at = siblings.indexOf(uuid);
		relocations.push({
			uuid,
			from,
			to,
			after: at > 0 ? (siblings[at - 1] ?? null) : null,
		});
	}

	for (const move of orderModuleRelocations(prev, relocations, nextPosition)) {
		const mutation: Mutation = {
			kind: "moveModule",
			uuid: move.uuid,
			parentModuleUuid: move.to,
			after: move.after,
		};
		if (move.to === null) promotions.push(mutation);
		else reparenting.push(mutation);
	}

	// The moves run against the projected sequence, which holds this batch's
	// births where their adds land them. A birth anchors on a neighbour that
	// is there when it lands, and the reorders after it can separate the two,
	// so a born module is moved like a retained one.
	const groups: Array<Uuid | null> = [null, ...nextSiblings(null)];
	for (const parent of groups) {
		const nextOrder = nextSiblings(parent);
		const before = prevSiblings(parent).filter((uuid) => !relocated.has(uuid));
		for (const move of sequenceMovesTo(
			arrivalsProjected(before, nextOrder),
			nextOrder,
		)) {
			if (relocated.has(move.uuid)) continue;
			reorders.push({
				kind: "moveModule",
				uuid: move.uuid,
				after: move.after,
			});
		}
	}
	return { promotions, reparenting, reorders };
}

/**
 * Reconcile form births, relocations, and final order against actual projected
 * membership. Births cannot name a retained form that has not arrived yet;
 * temporary placement uses the nearest available final predecessor. All
 * surviving forms leave removed modules before their cascade, then final
 * reorders run after every birth, relocation, and removal has landed.
 */
function reconcileFormOrders(
	prev: BlueprintDoc,
	next: BlueprintDoc,
	formDelta: SetDelta,
): { adds: Mutation[]; evacuations: Mutation[]; rest: Mutation[] } {
	const adds: Mutation[] = [];
	const evacuations: Mutation[] = [];
	const rest: Mutation[] = [];
	const previousOwners = buildFormModuleMap(prev);
	const projected = new Map<Uuid, Uuid[]>(
		Object.entries(prev.formOrder).map(([uuid, order]) => [
			asUuid(uuid),
			[...order],
		]),
	);
	for (const uuid of next.moduleOrder) {
		if (!projected.has(uuid)) projected.set(uuid, []);
	}
	/* The modules whose projected order holds each form: placing a form takes
	 * it out of those alone, rather than out of every module's. */
	const holders = new Map<Uuid, Set<Uuid>>();
	for (const [owner, order] of projected)
		for (const member of order) {
			const held = holders.get(member);
			if (held === undefined) holders.set(member, new Set([owner]));
			else held.add(owner);
		}
	const place = (uuid: Uuid, moduleUuid: Uuid, after: Uuid | null): void => {
		for (const owner of holders.get(uuid) ?? []) {
			projected.set(
				owner,
				(projected.get(owner) ?? []).filter((member) => member !== uuid),
			);
		}
		holders.set(uuid, new Set([moduleUuid]));
		const order = projected.get(moduleUuid) ?? [];
		const index = after === null ? 0 : order.indexOf(after) + 1;
		order.splice(index, 0, uuid);
		projected.set(moduleUuid, order);
	};
	const availablePredecessor = (moduleUuid: Uuid, uuid: Uuid): Uuid | null => {
		const finalOrder = next.formOrder[moduleUuid] ?? [];
		const present = new Set(projected.get(moduleUuid) ?? []);
		return (
			finalOrder
				.slice(0, finalOrder.indexOf(uuid))
				.toReversed()
				.find((candidate) => present.has(candidate)) ?? null
		);
	};
	const added = new Set(formDelta.added);
	for (const moduleUuid of next.moduleOrder) {
		for (const uuid of next.formOrder[moduleUuid] ?? []) {
			if (!added.has(uuid)) continue;
			const after = availablePredecessor(moduleUuid, uuid);
			adds.push({
				kind: "addForm",
				moduleUuid,
				form: unheldForm(ownRecordValue(next.forms, uuid) as Form),
				after,
			});
			place(uuid, moduleUuid, after);
		}
	}
	const common = new Set(formDelta.common);
	// The two passes mirror the caller's real emission phases. Anchors are
	// picked from the projected state after the preceding phase, not a desired
	// state whose future arrivals may still be owned by another module.
	for (const evacuating of [true, false]) {
		for (const moduleUuid of next.moduleOrder) {
			for (const uuid of next.formOrder[moduleUuid] ?? []) {
				const previousOwner = previousOwners.get(uuid);
				if (!common.has(uuid) || previousOwner === moduleUuid) continue;
				const mustEvacuate =
					previousOwner !== undefined &&
					ownRecordValue(next.modules, previousOwner) === undefined;
				if (mustEvacuate !== evacuating) continue;
				const after = availablePredecessor(moduleUuid, uuid);
				const move: Mutation = {
					kind: "moveForm",
					uuid,
					toModuleUuid: moduleUuid,
					after,
				};
				(evacuating ? evacuations : rest).push(move);
				place(uuid, moduleUuid, after);
			}
		}
	}
	const survivors = new Set(Object.keys(next.forms));
	for (const moduleUuid of next.moduleOrder) {
		const before = (projected.get(moduleUuid) ?? []).filter((uuid) =>
			survivors.has(uuid),
		);
		for (const move of sequenceMovesTo(
			before,
			next.formOrder[moduleUuid] ?? [],
		)) {
			rest.push({
				kind: "moveForm",
				uuid: move.uuid,
				toModuleUuid: moduleUuid,
				after: move.after,
			});
		}
	}
	return { adds, evacuations, rest };
}

/** Child form uuid → owning module uuid, from `formOrder`. */
function buildFormModuleMap(doc: BlueprintDoc): Map<Uuid, Uuid> {
	const out = new Map<Uuid, Uuid>();
	for (const [moduleUuid, order] of Object.entries(doc.formOrder)) {
		for (const formUuid of order) out.set(formUuid, asUuid(moduleUuid));
	}
	return out;
}
/**
 * Reconcile the field tree to `next` — field ADDS, cross-parent MOVES, and
 * same-parent reorders.
 *
 * Membership (adds / cross-parent moves) is detected by parent-set comparison;
 * a REORDER is a changed position in a common parent's membership array, which
 * IS the sequence. Adds are emitted parent-before-child (top-down parents, in
 * sequence order) so a container lands before the fields it holds, each
 * appended. A cross-parent move names an anchor already in the destination
 * when it applies and preserves the field's id; a final reorder pass puts
 * every parent's sequence in `next`'s order, whatever order the `fields`
 * record lists its keys in.
 *
 * Cross-parent moves out of a DOOMED parent (one removed this batch) are
 * EVACUATIONS — emitted before the removes so the cascade can't delete the
 * survivor; the rest follow the removes. Every emitted move is same-form: a
 * surviving field's containing form is invariant (only `moveField` changes a
 * field's form, and that path rejects cross-form), so the reducer's same-form
 * guard never trips.
 */
function reconcileFieldTree(
	prev: BlueprintDoc,
	next: BlueprintDoc,
	fieldDelta: SetDelta,
	prevParentMap: ReadonlyMap<Uuid, Uuid>,
	nextParentMap: ReadonlyMap<Uuid, Uuid>,
	reborn: ReadonlySet<Uuid>,
): {
	evacuations: Mutation[];
	rest: Mutation[];
} {
	const evacuations: Mutation[] = [];
	const adds: Mutation[] = [];
	const moves: Mutation[] = [];
	const addedFieldSet = new Set(fieldDelta.added);

	// A prev parent is "doomed" when it won't exist after the removes — a
	// removed form or container field (covers parents under a removed module).
	const isDoomed = (parentUuid: Uuid | undefined): boolean =>
		parentUuid !== undefined &&
		(reborn.has(parentUuid) ||
			(ownRecordValue(next.forms, parentUuid) === undefined &&
				ownRecordValue(next.fields, parentUuid) === undefined));

	// Adds — parent-before-child (top-down parents, in sequence order). Each
	// append is deliberately anchor-free. A predecessor in `next` may itself
	// be a cross-parent arrival that has not landed yet; naming that absent
	// anchor makes the total reducer leave the membership array unchanged while
	// still inserting the field record, producing an orphan that no later move
	// can recover (its containing form is then unknowable). Appending guarantees
	// every birth is structurally valid. The projected-sequence pass below sees
	// the actual append, folds the later arrivals, and emits whatever final
	// placement moves are still required.
	for (const parentUuid of nextParentsTopDown(next)) {
		const sequence = orderedFieldUuids(next, parentUuid);
		for (const uuid of sequence) {
			if (!addedFieldSet.has(uuid)) continue;
			const field = unheldField(ownRecordValue(next.fields, uuid) as Field);
			adds.push({
				kind: "addField",
				parentUuid,
				field,
			});
		}
	}

	// Cross-parent arrivals, in the destination's order (top-down parents, in
	// sequence order). An arrival evacuates ahead of the removes when the
	// parent it is leaving is itself doomed; the rest follow the adds.
	const arrivals: { uuid: Uuid; toParentUuid: Uuid; evacuates: boolean }[] = [];
	const common = new Set(fieldDelta.common);
	for (const parentUuid of nextParentsTopDown(next)) {
		for (const uuid of orderedFieldUuids(next, parentUuid)) {
			if (!common.has(uuid)) continue;
			const prevParent = prevParentMap.get(uuid);
			if (prevParent === parentUuid) continue;
			arrivals.push({
				uuid,
				toParentUuid: parentUuid,
				evacuates: isDoomed(prevParent),
			});
		}
	}

	// An evacuation's DESTINATION may itself be a container ADDED in this diff
	// (create group G, drag X out of doomed H into G, delete H — one batch).
	// Field adds otherwise emit AFTER the removes, so the batch would reference
	// a not-yet-existing container mid-replay: `mutationTargetsInvalid` runs in
	// batch order and rejects the whole save as a phantom conflict (409 → the
	// reload drops the user's create+move+delete), and an unguarded replay
	// would silently no-op the move and cascade-delete the survivor. Hoist the
	// destination's ADDED-ancestor chain ahead of the evacuations (keeping the
	// adds' parent-before-child order) so every referenced container exists by
	// the time its evacuation applies.
	const hoistedUuids = new Set<Uuid>();
	for (const arrival of arrivals) {
		if (!arrival.evacuates) continue;
		let cursor: Uuid | undefined = arrival.toParentUuid;
		while (cursor !== undefined && addedFieldSet.has(cursor)) {
			hoistedUuids.add(cursor);
			cursor = nextParentMap.get(cursor);
		}
	}
	const hoisted = adds.filter(
		(add) => add.kind === "addField" && hoistedUuids.has(add.field.uuid),
	);
	const laterAdds = adds.filter((add) => !hoisted.includes(add));

	// Every placement is folded, in the order the batch applies it, into the
	// PROJECTED sequence of each parent: what the parent holds of `next` at
	// that point of the replay. The removes are folded in from the start (a
	// field leaving, removed, or reborn is not in its parent's projection,
	// and a reborn container starts empty again), which keeps the relative
	// order of everything projected exact: a removal only takes entries out.
	const projected = new Map<string, Uuid[]>();
	for (const [parentUuid, nextOrder] of Object.entries(next.fieldOrder)) {
		const survives = new Set(nextOrder);
		projected.set(
			parentUuid,
			reborn.has(asUuid(parentUuid))
				? []
				: (prev.fieldOrder[parentUuid] ?? []).filter(
						(uuid) => survives.has(uuid) && !reborn.has(uuid),
					),
		);
	}
	const fold = (parentUuid: Uuid, uuid: Uuid, after: Uuid | null | undefined) =>
		projected.set(
			parentUuid,
			spliceAfter(projected.get(parentUuid) ?? [], uuid, after),
		);
	const foldAdd = (mutation: Mutation) => {
		if (mutation.kind === "addField")
			fold(mutation.parentUuid, mutation.field.uuid, mutation.after);
	};
	// An arrival is anchored on the nearest field before it in `next` that is
	// already in its destination's projection, and first when none is. A
	// predecessor that has not arrived yet, that is removed and re-added, or
	// that is added later is never an anchor: the first is refused by sequence
	// admission, and the other two would put the arrival somewhere the
	// projection does not, so the reorder pass below would miss a move it owes.
	const arrive = (arrival: (typeof arrivals)[number]): Mutation => {
		const order = next.fieldOrder[arrival.toParentUuid] ?? [];
		const present = new Set(projected.get(arrival.toParentUuid) ?? []);
		const after =
			order
				.slice(0, order.indexOf(arrival.uuid))
				.toReversed()
				.find((candidate) => present.has(candidate)) ?? null;
		fold(arrival.toParentUuid, arrival.uuid, after);
		return {
			kind: "moveField",
			uuid: arrival.uuid,
			toParentUuid: arrival.toParentUuid,
			after,
		};
	};
	for (const add of hoisted) {
		foldAdd(add);
		evacuations.push(add);
	}
	for (const arrival of arrivals) {
		if (arrival.evacuates) evacuations.push(arrive(arrival));
	}
	for (const add of laterAdds) foldAdd(add);
	for (const arrival of arrivals) {
		if (!arrival.evacuates) moves.push(arrive(arrival));
	}

	// Same-parent reorders are whatever moves are still needed once everything
	// above has landed, so they diff against the projection, not `prev`.
	for (const [parentUuid, nextOrder] of Object.entries(next.fieldOrder)) {
		for (const move of sequenceMovesTo(
			projected.get(parentUuid) ?? [],
			nextOrder,
		)) {
			moves.push({
				kind: "moveField",
				uuid: move.uuid,
				toParentUuid: asUuid(parentUuid),
				after: move.after,
			});
		}
	}

	return { evacuations, rest: [...laterAdds, ...moves] };
}

/**
 * Every field parent in `next` (forms then container fields), top-down in
 * membership-array order: forms in module → form order, then container fields
 * in pre-order. A top-down order means a parent is always
 * visited before any parent nested inside it.
 */
function nextParentsTopDown(next: BlueprintDoc): Uuid[] {
	const parents: Uuid[] = [];
	for (const moduleUuid of orderedModuleUuids(next)) {
		for (const formUuid of orderedFormUuids(next, moduleUuid)) {
			parents.push(formUuid);
			for (const { uuid } of walkFieldTree(next, formUuid)) {
				const field = ownRecordValue(next.fields, uuid);
				if (field && isContainer(field)) {
					parents.push(uuid);
				}
			}
		}
	}
	return parents;
}

// ── Granular collection + catalog diffs ──────────────────────────────

/** Deep-equal two values ignoring a collection item's sequence key. */
function contentEqualIgnoringOrder(a: unknown, b: unknown): boolean {
	return deepEqual(stripOrder(a), stripOrder(b));
}

function stripOrder(value: unknown): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return value;
	}
	const { order: _order, ...rest } = value as Record<string, unknown>;
	return rest;
}

/**
 * Diff a module's `caseListConfig`. Birth is an idempotent semantic edit,
 * followed by the same granular column / search-input / `setCaseListMeta`
 * kinds used for ordinary content edits. Reapplying that batch over a
 * peer-populated config therefore merges by item uuid.
 *
 * A case-type flip has no special config behavior: `updateModule{caseType}`
 * changes the module context, while any simultaneous config changes remain
 * granular. Only an explicit present -> absent transition is a deliberate
 * whole-config removal and carries `updateModule{caseListConfig:null}`.
 */
function diffCaseListConfig(
	prevMod: Module,
	nextMod: Module,
	moduleUuid: Uuid,
): Mutation[] {
	const prevConfig = prevMod.caseListConfig;
	const nextConfig = nextMod.caseListConfig;
	if (nextConfig === undefined) {
		if (prevConfig === undefined) return [];
		// A deliberate whole-config removal travels as `null` (the patch schema
		// admits it on the optional slot, and null survives the JSON wire).
		return [
			{
				kind: "updateModule",
				uuid: moduleUuid,
				patch: { caseListConfig: null },
			},
		];
	}
	const birth: Mutation[] =
		prevConfig === undefined
			? [
					{
						kind: "updateModule",
						uuid: moduleUuid,
						patch: {},
						ensureCaseListConfig: true,
					},
				]
			: [];
	const prevC = prevConfig ?? emptyCaseListConfig();
	return [
		...birth,
		...diffColumns(prevC, nextConfig, moduleUuid),
		...calculatedSortMutations(
			moduleUuid,
			prevC.calculatedSorts ?? [],
			nextConfig.calculatedSorts ?? [],
			true,
		),
		...diffSearchInputs(
			prevC.searchInputs,
			nextConfig.searchInputs,
			moduleUuid,
		),
		...diffCaseListMeta(prevC, nextConfig, moduleUuid),
	];
}

/**
 * Columns are the one collection with TWO sequences, so their diff derives both
 * independently — a Results reorder and a Details reorder are separate moves,
 * and an author who changed only one must not emit a move for the other.
 */
function diffColumns(
	prev: CaseListConfig,
	next: CaseListConfig,
	moduleUuid: Uuid,
): Mutation[] {
	const out: Mutation[] = [];
	const prevByUuid = new Map(prev.columns.map((c) => [c.uuid, c]));
	const nextUuids = new Set(next.columns.map((c) => c.uuid));
	for (const col of next.columns) {
		const p = prevByUuid.get(col.uuid);
		if (!p) {
			out.push(
				columnAddMutation(moduleUuid, cloneEntity(col), {
					afterInList: predecessorIn(next.listColumnOrder, col.uuid),
					afterInDetail: predecessorIn(next.detailColumnOrder, col.uuid),
				}),
			);
			continue;
		}
		out.push(
			...columnSnapshotMutations(moduleUuid, p, cloneEntity(col), false),
		);
	}
	for (const [surface, before, after] of [
		["list", prev.listColumnOrder, next.listColumnOrder],
		["detail", prev.detailColumnOrder, next.detailColumnOrder],
	] as const) {
		// Against the sequence the adds above have already landed in — a column
		// added at the top of Results is in place before these moves run.
		for (const move of sequenceMovesTo(
			arrivalsProjected(before, after),
			after,
		)) {
			out.push({
				kind: "moveColumn",
				moduleUuid,
				uuid: move.uuid,
				surface,
				after: move.after,
			});
		}
	}
	for (const col of prev.columns) {
		if (!nextUuids.has(col.uuid)) {
			out.push({ kind: "removeColumn", moduleUuid, uuid: col.uuid });
		}
	}
	return out;
}

/** The uuid an entry follows in a sequence, or `null` when it leads it. */
function predecessorIn<Id extends string>(
	sequence: readonly Id[],
	uuid: Id,
): Id | null {
	const at = sequence.indexOf(uuid);
	return at > 0 ? (sequence[at - 1] as Id) : null;
}

/**
 * `prev` with the removals dropped and the newcomers spliced in where their
 * adds put them — the sequence that actually exists by the time the moves pass
 * runs.
 *
 * Every add in this file carries an anchor read off `next`, but it applies to a
 * document whose surviving entities have not moved yet, so it can land
 * somewhere `next` doesn't have it. Diffing the moves against `prev` would then
 * compute them from a state that never exists, and the reorder lands wrong.
 * Folding the arrivals through the same `spliceAfter` the reducer runs is what
 * lets the moves pass finish the job.
 */
function arrivalsProjected<Id extends string>(
	before: readonly Id[],
	after: readonly Id[],
): Id[] {
	const survives = new Set(after);
	const held = new Set(before);
	let projected = before.filter((uuid) => survives.has(uuid));
	for (const uuid of after) {
		if (held.has(uuid)) continue;
		projected = spliceAfter(projected, uuid, predecessorIn(after, uuid));
	}
	return projected;
}

function diffSearchInputs(
	prev: readonly SearchInputDef[],
	next: readonly SearchInputDef[],
	moduleUuid: Uuid,
): Mutation[] {
	const out: Mutation[] = [];
	const prevByUuid = new Map(prev.map((s) => [s.uuid, s]));
	const nextUuids = new Set(next.map((s) => s.uuid));
	for (const input of next) {
		const p = prevByUuid.get(input.uuid);
		if (!p) {
			out.push({
				kind: "addSearchInput",
				moduleUuid,
				searchInput: cloneEntity(input),
				after: predecessorIn(
					next.map((i) => i.uuid),
					input.uuid,
				),
			});
			continue;
		}
		if (!contentEqualIgnoringOrder(p, input)) {
			out.push(
				searchInputUpdateMutation(
					moduleUuid,
					p,
					cloneEntity(input),
					"document-diff",
				),
			);
		}
	}
	// `searchInputs` IS the sequence, so a reorder is whatever moves turn the
	// previous array into the next one — measured against the sequence the adds
	// above have already landed in, not against `prev`.
	for (const move of sequenceMovesTo(
		arrivalsProjected(
			prev.map((i) => i.uuid),
			next.map((i) => i.uuid),
		),
		next.map((i) => i.uuid),
	)) {
		out.push({
			kind: "moveSearchInput",
			moduleUuid,
			uuid: move.uuid,
			after: move.after,
		});
	}
	for (const input of prev) {
		if (!nextUuids.has(input.uuid)) {
			out.push({ kind: "removeSearchInput", moduleUuid, uuid: input.uuid });
		}
	}
	return out;
}

/**
 * A changed otherwise, placed around the form's link diff so a link that
 * changes role keeps its uuid and replays (`mutationIdentityAdmission.ts`):
 * an otherwise that leaves goes before the links, so an `addFormLink` of its
 * uuid follows its removal; an otherwise link that takes a destination's
 * uuid goes after the links, so it follows that destination's
 * `removeFormLink`. When both happen, the old otherwise is cleared before the
 * links and the new one set after them.
 */
function diffFormOtherwise(
	prevForm: Form,
	nextForm: Form,
	formUuid: Uuid,
): { beforeLinks: Mutation[]; afterLinks: Mutation[] } {
	const prev = prevForm.otherwise;
	const next = nextForm.otherwise;
	if (deepEqual(prev, next)) return { beforeLinks: [], afterLinks: [] };
	const set: Mutation = {
		kind: "setFormOtherwise",
		formUuid,
		otherwise: next === undefined ? null : cloneEntity(next),
	};
	const prevLink = prev?.kind === "link" ? prev.uuid : undefined;
	const nextLink = next?.kind === "link" ? next.uuid : undefined;
	const takesDestination =
		nextLink !== undefined &&
		nextLink !== prevLink &&
		(prevForm.formLinks ?? []).some((link) => link.uuid === nextLink);
	if (!takesDestination) return { beforeLinks: [set], afterLinks: [] };
	const leaves = prevLink !== undefined && prevLink !== nextLink;
	return {
		beforeLinks: leaves
			? [{ kind: "setFormOtherwise", formUuid, otherwise: null }]
			: [],
		afterLinks: [set],
	};
}

/**
 * A form's opening choices and computed values, granularly: a return to the
 * menu's choices, else the removals, adds with their landing anchor and
 * per-slot patches, then the moves that turn the previous sequence into the
 * next one, for each collection. The choices are edited against the list
 * `doc` derives, which a form starting to keep its own took at the head of
 * the batch.
 */
function diffEntrySupplies(
	doc: BlueprintDoc,
	nextDoc: BlueprintDoc,
	before: Form,
	after: Form,
): Mutation[] {
	const changes: FormEntryChange[] = [];
	const newParent =
		after.shadowOf && after.shadowOf.form !== before.shadowOf?.form
			? nextDoc.forms[after.shadowOf.form]
			: undefined;
	if (before.caseSelections !== undefined && after.caseSelections === undefined)
		changes.push({ operation: "use-menu-choices" });
	else if (after.shadowOf || after.caseSelections !== undefined) {
		if (newParent)
			changes.push({
				operation: "change-shared-form",
				parentFormUuid: newParent.uuid,
			});
		// A form that starts keeping its own choices took them from `doc` at
		// the head of the batch (`entryMaterializations`), so these edits
		// read the list `doc` derives. A second entry moved to another parent
		// starts from that parent's choices plus its own extra ones.
		const old = newParent
			? [
					...formCaseSelections(nextDoc, newParent.uuid),
					...(before.shadowOf?.selections.filter((row) => row.kind === "add") ??
						[]),
				]
			: formCaseSelections(doc, before.uuid);
		const next = formCaseSelections(nextDoc, after.uuid);
		for (const row of old)
			if (!next.some((other) => other.uuid === row.uuid))
				changes.push({ operation: "remove-choice", uuid: row.uuid });
		for (const [i, row] of next.entries()) {
			const existing = old.find((other) => other.uuid === row.uuid);
			if (!existing) {
				if (
					after.shadowOf?.selections.some(
						(choice) =>
							choice.kind === "replace" && choice.selection === row.uuid,
					)
				) {
					changes.push(
						{
							operation: "restore-shared-choice",
							uuid: row.uuid,
							after: next[i - 1]?.uuid ?? null,
						},
						{
							operation: "edit-choice",
							uuid: row.uuid,
							patch: {
								source: row.source,
								caseType: row.caseType,
								automaticDetailsMenu: row.automaticDetailsMenu ?? null,
							},
						},
					);
					continue;
				}
				changes.push({
					operation: "add-choice",
					value: row,
					after: next[i - 1]?.uuid ?? null,
				});
				continue;
			}
			const patch = propertyPatch(existing, row, new Set(["uuid"]));
			if (Object.keys(patch).length)
				changes.push({ operation: "edit-choice", uuid: row.uuid, patch });
		}
		changes.push(
			...sequenceMovesTo(
				arrivalsProjected(
					old.map((row) => row.uuid),
					next.map((row) => row.uuid),
				),
				next.map((row) => row.uuid),
			).map((move) => ({ operation: "move-choice" as const, ...move })),
		);
	}
	const old = newParent
		? sharedEntryValues(newParent, after.uuid, before.computedDatums)
		: (before.computedDatums ?? []);
	const next = after.computedDatums ?? [];
	for (const row of old)
		if (!next.some((other) => other.uuid === row.uuid))
			changes.push({ operation: "remove-value", uuid: row.uuid });
	for (const [i, row] of next.entries()) {
		const existing = old.find((other) => other.uuid === row.uuid);
		if (!existing) {
			changes.push({
				operation: "add-value",
				value: row,
				after: next[i - 1]?.uuid ?? null,
			});
			continue;
		}
		const patch = propertyPatch(existing, row, new Set(["uuid"]));
		if (Object.keys(patch).length)
			changes.push({ operation: "edit-value", uuid: row.uuid, patch });
	}
	changes.push(
		...sequenceMovesTo(
			arrivalsProjected(
				old.map((row) => row.uuid),
				next.map((row) => row.uuid),
			),
			next.map((row) => row.uuid),
		).map((move) => ({ operation: "move-value" as const, ...move })),
	);
	changes.push(
		...diffOpeningAssignments(
			before.openingAssignments ?? [],
			after.openingAssignments ?? [],
		),
	);
	return changes.map((entryChange) => ({
		kind: "updateForm",
		uuid: after.uuid,
		patch: {},
		entryChange,
	}));
}

/**
 * A form's starting values from records, granularly: removals, adds with
 * their landing anchor, edits, then the moves that turn the sequence into the
 * next one. An edit that changes a value's record also moves it beside that
 * record's others (`formEntryMutations.ts`), which no projection of the
 * earlier order foresees, so a diff holding one places every value in turn.
 */
function diffOpeningAssignments(
	prev: readonly FormOpeningAssignment[],
	next: readonly FormOpeningAssignment[],
): FormEntryChange[] {
	const changes: FormEntryChange[] = [];
	const prevByUuid = new Map(prev.map((row) => [row.uuid, row]));
	const nextUuids = new Set(next.map((row) => row.uuid));
	for (const row of prev)
		if (!nextUuids.has(row.uuid))
			changes.push({ operation: "remove-assignment", uuid: row.uuid });
	for (const [i, row] of next.entries())
		if (!prevByUuid.has(row.uuid))
			changes.push({
				operation: "add-assignment",
				value: cloneEntity(row),
				after: next[i - 1]?.uuid ?? null,
			});
	let sourceMoved = false;
	for (const row of next) {
		const earlier = prevByUuid.get(row.uuid);
		if (earlier === undefined || deepEqual(earlier, row)) continue;
		if (!deepEqual(earlier.source, row.source)) sourceMoved = true;
		const { uuid, ...value } = cloneEntity(row);
		changes.push({ operation: "edit-assignment", uuid, value });
	}
	const order = next.map((row) => row.uuid);
	const moves = sourceMoved
		? order.map((uuid, i) => ({ uuid, after: order[i - 1] ?? null }))
		: sequenceMovesTo(
				arrivalsProjected(
					prev.filter((row) => nextUuids.has(row.uuid)).map((row) => row.uuid),
					order,
				),
				order,
			);
	for (const move of moves)
		changes.push({ operation: "move-assignment", ...move });
	return changes;
}

/**
 * After-submit links, granularly: adds with their landing anchor, per-slot
 * patches (a slot present before and absent after travels as `null`), the
 * moves that turn the previous sequence into the next one, then removals —
 * the `diffSearchInputs` shape, one collection down.
 */
function diffFormLinks(
	prev: readonly FormLink[],
	next: readonly FormLink[],
	formUuid: Uuid,
): Mutation[] {
	const out: Mutation[] = [];
	const prevByUuid = new Map(prev.map((link) => [link.uuid, link]));
	const nextUuids = new Set(next.map((link) => link.uuid));
	const nextOrder = next.map((link) => link.uuid);
	for (const link of next) {
		const before = prevByUuid.get(link.uuid);
		if (before === undefined) {
			out.push({
				kind: "addFormLink",
				formUuid,
				link: cloneEntity(link),
				after: predecessorIn(nextOrder, link.uuid),
			});
			continue;
		}
		const patch: Extract<Mutation, { kind: "updateFormLink" }>["patch"] = {};
		if (!deepEqual(before.condition, link.condition)) {
			patch.condition =
				link.condition === undefined ? null : cloneEntity(link.condition);
		}
		if (!deepEqual(before.target, link.target)) {
			patch.target = cloneEntity(link.target);
		}
		if (!deepEqual(before.datums, link.datums)) {
			patch.datums =
				link.datums === undefined ? null : cloneEntity(link.datums);
		}
		if (Object.keys(patch).length > 0) {
			out.push({
				kind: "updateFormLink",
				formUuid,
				uuid: link.uuid,
				patch,
			});
		}
	}
	for (const move of sequenceMovesTo(
		arrivalsProjected(
			prev.map((link) => link.uuid),
			nextOrder,
		),
		nextOrder,
	)) {
		out.push({
			kind: "moveFormLink",
			formUuid,
			uuid: move.uuid,
			after: move.after,
		});
	}
	for (const link of prev) {
		if (!nextUuids.has(link.uuid)) {
			out.push({ kind: "removeFormLink", formUuid, uuid: link.uuid });
		}
	}
	return out;
}

/** The case-list's non-array metadata. A clear travels as `null`. */
function diffCaseListMeta(
	prev: CaseListConfig,
	next: CaseListConfig,
	moduleUuid: Uuid,
): Mutation[] {
	const patch: {
		filter?: CaseListConfig["filter"] | null;
		savedNamedTileSortRows?: Uuid[] | null;
		additionalCaseTypes?: CaseListConfig["additionalCaseTypes"] | null;
		listCondition?: CaseListConfig["filter"] | null;
		searchInputGroups?: CaseListConfig["searchInputGroups"] | null;
		searchCondition?: CaseListConfig["filter"] | null;
		selection?: CaseListConfig["selection"] | null;
		tile?: CaseListConfig["tile"] | null;
		detailTabs?: CaseListConfig["detailTabs"] | null;
		detailTile?: CaseListConfig["detailTile"] | null;
		contextAboveForm?: CaseListConfig["contextAboveForm"] | null;
		emptyText?: string | null;
		selectButtonText?: string | null;
		optimizations?: true | null;
		deviceLookup?: CaseListConfig["deviceLookup"] | null;
		lookupHeadingSources?: CaseListConfig["lookupHeadingSources"] | null;
	} = {};
	if (!deepEqual(prev.savedNamedTileSortRows, next.savedNamedTileSortRows))
		patch.savedNamedTileSortRows = next.savedNamedTileSortRows?.slice() ?? null;
	if (!deepEqual(prev.searchInputGroups, next.searchInputGroups))
		patch.searchInputGroups = next.searchInputGroups
			? cloneEntity(next.searchInputGroups)
			: null;
	if (!deepEqual(prev.deviceLookup, next.deviceLookup))
		patch.deviceLookup = next.deviceLookup ?? null;
	if (!deepEqual(prev.lookupHeadingSources, next.lookupHeadingSources))
		patch.lookupHeadingSources = next.lookupHeadingSources ?? null;
	if (prev.optimizations !== next.optimizations)
		patch.optimizations = next.optimizations ?? null;
	for (const key of ["emptyText", "selectButtonText"] as const)
		if (prev[key] !== next[key]) patch[key] = next[key] ?? null;
	const edits: Mutation[] = [];
	const addFilterEdit = (
		change: NonNullable<
			Extract<
				Mutation,
				{ kind: "setCaseListMeta" }
			>["patch"]["searchFilterEdit"]
		>,
	) => {
		edits.push({
			kind: "setCaseListMeta",
			uuid: moduleUuid,
			patch: { searchFilterEdit: change },
		});
	};
	const beforeFilters = prev.searchFilters ?? [];
	const afterFilters = next.searchFilters ?? [];
	const beforeById = new Map(beforeFilters.map((r) => [r.uuid, r]));
	const beforeIds = beforeFilters.map((r) => r.uuid);
	const afterIds = afterFilters.map((r) => r.uuid);
	for (const row of afterFilters) {
		const old = beforeById.get(row.uuid);
		if (!old) {
			addFilterEdit({
				operation: "add",
				filter: cloneEntity(row),
				after: predecessorIn(afterIds, row.uuid),
			});
			continue;
		}
		if (!("target" in old) || !("target" in row)) {
			if (!deepEqual(old, row))
				addFilterEdit({
					operation: "replace",
					uuid: row.uuid,
					filter: cloneEntity(row),
				});
			continue;
		}
		const changedTarget = !deepEqual(old.target, row.target);
		const changedValue = !deepEqual(old.value, row.value);
		if (changedTarget || changedValue)
			addFilterEdit({
				operation: "edit",
				uuid: row.uuid,
				patch: {
					...(changedTarget && { target: cloneEntity(row.target) }),
					...(changedValue && { value: cloneEntity(row.value) }),
				},
			});
	}
	for (const move of sequenceMovesTo(
		arrivalsProjected(beforeIds, afterIds),
		afterIds,
	))
		addFilterEdit({ operation: "move", ...move });
	for (const id of beforeIds)
		if (!afterIds.includes(id))
			addFilterEdit({ operation: "remove", uuid: id });
	if (!deepEqual(prev.additionalCaseTypes, next.additionalCaseTypes))
		patch.additionalCaseTypes = cloneEntity(next.additionalCaseTypes ?? null);
	const listChanged = !deepEqual(prev.filter, next.filter);
	const searchChanged = !deepEqual(
		searchConditionOf(prev),
		searchConditionOf(next),
	);
	if (listChanged && searchChanged && next.searchCondition === undefined) {
		patch.filter = cloneEntity(next.filter ?? null);
	} else {
		if (listChanged) patch.listCondition = cloneEntity(next.filter ?? null);
		if (searchChanged)
			patch.searchCondition = cloneEntity(searchConditionOf(next) ?? null);
	}
	if (!deepEqual(prev.selection, next.selection)) {
		patch.selection =
			next.selection === undefined ? null : cloneEntity(next.selection);
	}
	if (!deepEqual(prev.contextAboveForm, next.contextAboveForm))
		patch.contextAboveForm = next.contextAboveForm
			? cloneEntity(next.contextAboveForm)
			: null;
	if (!deepEqual(prev.detailTile, next.detailTile))
		patch.detailTile = next.detailTile ? cloneEntity(next.detailTile) : null;
	if (!deepEqual(prev.detailTabs, next.detailTabs))
		patch.detailTabs = next.detailTabs ? cloneEntity(next.detailTabs) : null;
	const tileChanged = !deepEqual(prev.tile, next.tile);
	if (tileChanged) {
		patch.tile = next.tile === undefined ? null : cloneEntity(next.tile);
	}
	if (Object.keys(patch).length === 0 && !tileChanged) return edits;
	return [
		...edits,
		{
			kind: "setCaseListMeta",
			uuid: moduleUuid,
			patch,
		},
	];
}

/**
 * Diff the search-settings bag without turning its synthetic empty marker into
 * a destructive whole-slot write. Empty absent→present is an idempotent
 * enable; empty present→absent after the final searchable surface disappears
 * is a fresh-state-conditional disable. Authored settings remain a deliberate
 * wholesale bag edit (the settings UI has one owner), while marker intent and
 * final-input cleanup remain semantic so stale batches cannot erase a peer's
 * newer settings. Config-to-absent is likewise a per-setting clear while the
 * case-list surface survives; raw whole-bag removal is reserved for structural
 * case-list teardown, where the Search bag has no remaining owner.
 */
function diffCaseSearchConfig(
	prevMod: Module,
	nextMod: Module,
	moduleUuid: Uuid,
): Mutation[] {
	const prev = prevMod.caseSearchConfig;
	const next = nextMod.caseSearchConfig;

	// Removing the final input owns screen-only copy and Search/owner provenance,
	// but those decisions must be made against the state present at replay time.
	// Emit the conditional cleanup even when the local config did not change: a
	// peer may have added screen copy, an action setting, an owner rule, or a new
	// input while this diff was in flight.
	const removedFinalInput =
		(prevMod.caseListConfig?.searchInputs.length ?? 0) > 0 &&
		(nextMod.caseListConfig?.searchInputs.length ?? 0) === 0;
	if (
		prev !== undefined &&
		removedFinalInput &&
		deepEqual(
			next,
			caseSearchConfigAfterFinalInputRemoval(
				prev,
				searchContentWithoutInputs(nextMod.caseListConfig),
			),
		)
	) {
		return [
			cleanupCaseSearchAfterFinalInputMutation({
				uuid: moduleUuid,
				config: prev,
				hasCasesAvailableCondition: searchContentWithoutInputs(
					nextMod.caseListConfig,
				),
			}),
		];
	}

	if (deepEqual(prev, next)) return [];

	// Owner-only storage and an enabled Search action differ only by Nova's
	// internal false provenance bit. Preserve the owner expression (including a
	// peer's newer value) by replaying semantic enable rather than a bag snapshot.
	if (
		isOwnerOnlyCaseSearchConfig(prev) &&
		next !== undefined &&
		!isOwnerOnlyCaseSearchConfig(next)
	) {
		const enabled = { excludedOwnerIds: prev.excludedOwnerIds };
		if (deepEqual(enabled, next)) {
			return [enableCaseSearchMutation(moduleUuid, next)];
		}
	}

	const prevIsMarker =
		prev !== undefined &&
		!isOwnerOnlyCaseSearchConfig(prev) &&
		!caseSearchConfigHasAuthoredSettings(prev);
	const nextIsMarker =
		next !== undefined &&
		!isOwnerOnlyCaseSearchConfig(next) &&
		!caseSearchConfigHasAuthoredSettings(next);
	if (prev === undefined && nextIsMarker) {
		return [enableCaseSearchMutation(moduleUuid, next)];
	}
	if (
		prevIsMarker &&
		next === undefined &&
		nextMod.caseListConfig?.searchInputs.length === 0 &&
		!searchContentWithoutInputs(nextMod.caseListConfig)
	) {
		return [disableUnusedCaseSearchMutation(moduleUuid)];
	}
	if (isOwnerOnlyCaseSearchConfig(next)) {
		return [setOwnerOnlyCaseSearchMutation(moduleUuid, next)];
	}
	if (next !== undefined) {
		return caseSearchConfigPatchMutations(moduleUuid, prev, next);
	}
	if (nextMod.caseListConfig !== undefined) {
		return clearCaseSearchConfigSettingsMutations(moduleUuid, prev);
	}

	// Structural case-list removal makes the entire Search bag meaningless. This
	// is the one deliberate whole-slot clear: there is no surviving Search/list
	// surface whose peer settings could remain actionable.
	return [
		{
			kind: "updateModule",
			uuid: moduleUuid,
			patch: {
				caseSearchConfig: null,
			},
		},
	];
}

/** Lower one module's authored config snapshot change to the final granular
 * mutation dialect. No whole present-config snapshot crosses this boundary. */
export function diffModuleConfigMutations(
	prevMod: Module,
	nextMod: Module,
): Mutation[] {
	return [
		...diffCaseListConfig(prevMod, nextMod, prevMod.uuid),
		...diffCaseSearchConfig(prevMod, nextMod, prevMod.uuid),
	];
}

/** Diff a select field's options by uuid into the granular option kinds. A
 *  field added this batch carries its options inline, so this runs for common
 *  fields only. */
function diffOptions(
	prevField: Field,
	nextField: Field,
	fieldUuid: Uuid,
): Mutation[] {
	const prevOpts = optionsOf(prevField);
	const nextOpts = optionsOf(nextField);
	if (prevOpts.length === 0 && nextOpts.length === 0) return [];
	const out: Mutation[] = [];
	const prevByUuid = new Map<string, SelectOption>();
	for (const o of prevOpts) prevByUuid.set(o.uuid, o);
	const nextUuids = new Set<string>();
	for (const opt of nextOpts) {
		nextUuids.add(opt.uuid);
		const p = prevByUuid.get(opt.uuid);
		if (!p) {
			out.push({
				kind: "addOption",
				fieldUuid,
				option: cloneEntity(opt),
				after: predecessorIn(
					nextOpts.map((o) => o.uuid),
					opt.uuid,
				),
			});
			continue;
		}
		if (
			!contentEqualIgnoringOrder(p, opt) &&
			contentEqualIgnoringOrder(
				{ ...p, media: undefined },
				{ ...opt, media: undefined },
			)
		) {
			out.push(
				...diffMediaBundle(p.media, opt.media, fieldUuid, "label", opt.uuid),
			);
			continue;
		}
		if (!contentEqualIgnoringOrder(p, opt)) {
			out.push({
				kind: "updateOption",
				fieldUuid,
				uuid: opt.uuid,
				option: cloneEntity(opt),
			});
		}
	}
	// The inline `options` array IS the sequence. Every option has stable
	// identity; moves run against the sequence the adds above landed in.
	for (const move of sequenceMovesTo(
		arrivalsProjected(
			prevOpts.map((o) => o.uuid),
			nextOpts.map((o) => o.uuid),
		),
		nextOpts.map((o) => o.uuid),
	)) {
		out.push({
			kind: "moveOption",
			fieldUuid,
			uuid: move.uuid,
			after: move.after,
		});
	}
	for (const o of prevOpts) {
		if (!nextUuids.has(o.uuid)) {
			out.push({ kind: "removeOption", fieldUuid, uuid: o.uuid });
		}
	}
	return out;
}

function optionsOf(field: Field): readonly SelectOption[] {
	return "optionsSource" in field && field.optionsSource.kind === "inline"
		? field.optionsSource.options
		: [];
}

/**
 * Diff the case-type catalog from → to into granular catalog mutations,
 * keyed by `(type, property)` name. Order: declare new types FIRST (so an
 * `addCaseProperty` targeting one has its type), then per-type meta + property
 * edits, then retire gone types last. Replaying these on `from` reproduces
 * `to`.
 */
function diffCatalog(
	from: readonly CaseType[] | null,
	to: readonly CaseType[] | null,
): Mutation[] {
	const out: Mutation[] = [];
	const fromArr = from ?? [];
	const toArr = to ?? [];
	const fromByName = new Map(fromArr.map((ct) => [ct.name, ct]));
	const toByName = new Map(toArr.map((ct) => [ct.name, ct]));

	for (const ct of toArr) {
		if (!fromByName.has(ct.name)) {
			out.push({ kind: "declareCaseType", caseType: ct.name });
		}
	}
	for (const toCt of toArr) {
		const fromCt = fromByName.get(toCt.name);
		// Emit ONLY the ancestry slot(s) that actually changed — an omitted slot
		// means "unchanged" (the reducer leaves it alone). Setting both whenever
		// either differs would re-write the untouched slot to this emitter's
		// snapshot value, so a concurrent peer editing the OTHER slot would be
		// clobbered on the guarded re-apply. A changed slot travels as its new
		// value or an explicit `null` (a clear — JSON drops `undefined`).
		const meta: {
			kind: "setCaseTypeMeta";
			caseType: string;
			parent_type?: string | null;
			relationship?: "child" | "extension" | null;
		} = { kind: "setCaseTypeMeta", caseType: toCt.name };
		let metaChanged = false;
		if (
			(fromCt?.parent_type ?? undefined) !== (toCt.parent_type ?? undefined)
		) {
			meta.parent_type = toCt.parent_type ?? null;
			metaChanged = true;
		}
		if (
			(fromCt?.relationship ?? undefined) !== (toCt.relationship ?? undefined)
		) {
			meta.relationship = toCt.relationship ?? null;
			metaChanged = true;
		}
		// Relation removals go BEFORE the default-parent slots change and
		// additions after: the reducer reads a `relationChange` against the
		// type's current default (a removal matching it clears the default,
		// an addition matching it is a no-op). Run after the slots move, a
		// removal of a `relations` edge the target promotes to the default
		// would clear the default this batch just set.
		const previous = fromCt?.relations ?? [];
		const wanted = toCt.relations ?? [];
		for (const edge of previous)
			if (!wanted.some((one) => compareCaseRelations(one, edge) === 0))
				out.push({
					kind: "setCaseTypeMeta",
					caseType: toCt.name,
					relationChange: { action: "remove", edge },
				});
		if (metaChanged) out.push(meta);
		for (const edge of wanted)
			if (!previous.some((one) => compareCaseRelations(one, edge) === 0))
				out.push({
					kind: "setCaseTypeMeta",
					caseType: toCt.name,
					relationChange: { action: "add", edge },
				});
		const fromProps = new Map(
			(fromCt?.properties ?? []).map((p) => [p.name, p]),
		);
		const targetOrder = toCt.properties.map((p) => p.name);
		const toPropNames = new Set(targetOrder);
		let projectedOrder = [...fromProps.keys()].filter((name) =>
			toPropNames.has(name),
		);
		for (const [propertyIndex, prop] of toCt.properties.entries()) {
			const fp = fromProps.get(prop.name);
			if (!fp) {
				const after =
					propertyIndex === toCt.properties.length - 1
						? undefined
						: propertyIndex === 0
							? null
							: toCt.properties[propertyIndex - 1]?.name;
				projectedOrder = spliceAfter(projectedOrder, prop.name, after);
				out.push({
					kind: "addCaseProperty",
					caseType: toCt.name,
					property: cloneEntity(prop),
					...(after !== undefined ? { after } : {}),
				});
			} else if (!deepEqual(fp, prop)) {
				out.push({
					kind: "setCaseProperty",
					caseType: toCt.name,
					property: cloneEntity(prop),
				});
			}
		}
		for (const prop of fromCt?.properties ?? []) {
			if (!toPropNames.has(prop.name)) {
				out.push({
					kind: "removeCaseProperty",
					caseType: toCt.name,
					property: prop.name,
				});
			}
		}
		for (const move of sequenceMovesTo(projectedOrder, targetOrder)) {
			out.push({
				kind: "moveCaseProperty",
				caseType: toCt.name,
				property: move.uuid,
				after: move.after,
			});
		}
	}
	for (const ct of fromArr) {
		if (!toByName.has(ct.name)) {
			out.push({ kind: "retireCaseType", caseType: ct.name });
		}
	}
	return out;
}

/**
 * The three flat user collections — the property catalog, the roles, and
 * the personas.
 *
 * Each is a UUID-keyed record whose entities carry no nested collections,
 * so one add / update / remove shape covers all three: an entity present
 * only in `next` is an add, one whose content changed is a whole-entity
 * update patch (concrete objects survive JSON, so a rebuilt `values` bag
 * clears a key by omitting it), and one present only in `prev` is a
 * remove. Removal CASCADES are not derived here — the planners in
 * `userMutations.ts` emit the rewritten value bags alongside the removal,
 * and the diff sees those as ordinary updates.
 */
function diffUserCollections(
	prev: BlueprintDoc,
	next: BlueprintDoc,
): Mutation[] {
	assertExistingRelativeOrderPreserved(
		prev.userPropertyOrder ?? [],
		next.userPropertyOrder ?? [],
		"user properties",
	);
	assertExistingRelativeOrderPreserved(
		prev.userTypeOrder ?? [],
		next.userTypeOrder ?? [],
		"user roles",
	);
	assertExistingRelativeOrderPreserved(
		prev.personaOrder ?? [],
		next.personaOrder ?? [],
		"personas",
	);
	const out: Mutation[] = [];
	const prevProps = prev.userProperties ?? {};
	const nextProps = next.userProperties ?? {};
	// Walk the SEQUENCE, not the record's key order, and carry each add's
	// placement — the uuid it follows in the target, `null` for first. A record
	// has no order to read, so an add derived from key iteration would land
	// wherever the object happened to enumerate.
	for (const [index, uuid] of (next.userPropertyOrder ?? []).entries()) {
		const property = ownRecordValue(nextProps, uuid);
		if (property === undefined) continue;
		const before = ownRecordValue(prevProps, uuid);
		if (!before) {
			out.push({
				kind: "addUserProperty",
				property: cloneEntity(property),
				after:
					index === 0
						? null
						: asUuid(next.userPropertyOrder?.[index - 1] ?? ""),
			});
		} else if (!deepEqual(before, property)) {
			out.push({
				kind: "updateUserProperty",
				uuid: asUuid(uuid),
				patch: userPatch(before, property),
			});
		}
	}
	for (const uuid of Object.keys(prevProps)) {
		if (!hasOwnRecordKey(nextProps, uuid)) {
			out.push({ kind: "removeUserProperty", uuid: asUuid(uuid) });
		}
	}

	const prevTypes = prev.userTypes ?? {};
	const nextTypes = next.userTypes ?? {};
	for (const [index, uuid] of (next.userTypeOrder ?? []).entries()) {
		const userType = ownRecordValue(nextTypes, uuid);
		if (userType === undefined) continue;
		const before = ownRecordValue(prevTypes, uuid);
		if (!before) {
			out.push({
				kind: "addUserType",
				userType: cloneEntity(userType),
				after:
					index === 0 ? null : asUuid(next.userTypeOrder?.[index - 1] ?? ""),
			});
		} else if (!deepEqual(before, userType)) {
			out.push(
				...updateUserTypeMutations(
					prev,
					asUuid(uuid),
					userPatch(before, userType),
				),
			);
		}
	}
	for (const uuid of Object.keys(prevTypes)) {
		if (!hasOwnRecordKey(nextTypes, uuid)) {
			out.push({ kind: "removeUserType", uuid: asUuid(uuid) });
		}
	}

	const prevPersonas = prev.personas ?? {};
	const nextPersonas = next.personas ?? {};
	for (const [index, uuid] of (next.personaOrder ?? []).entries()) {
		const persona = ownRecordValue(nextPersonas, uuid);
		if (persona === undefined) continue;
		const before = ownRecordValue(prevPersonas, uuid);
		if (!before) {
			out.push({
				kind: "addPersona",
				persona: cloneEntity(persona),
				after:
					index === 0 ? null : asUuid(next.personaOrder?.[index - 1] ?? ""),
			});
		} else if (!deepEqual(before, persona)) {
			out.push(
				...updatePersonaMutations(
					prev,
					asUuid(uuid),
					userPatch(before, persona),
				),
			);
		}
	}
	for (const uuid of Object.keys(prevPersonas)) {
		if (!hasOwnRecordKey(nextPersonas, uuid)) {
			out.push({ kind: "removePersona", uuid: asUuid(uuid) });
		}
	}
	return out;
}

type AutomationItem = { readonly uuid: Uuid };
type AutomationItemCollection =
	| "criterion"
	| "setup-only-criterion"
	| "update"
	| "recipient"
	| "immediate-event"
	| "timed-event"
	| "user-data-filter";

function automationItemMutation(value: unknown): Mutation {
	return mutationSchema.parse(value);
}

function diffAutomationItems(
	automationUuid: Uuid,
	targetKind: Automation["kind"],
	collection: AutomationItemCollection,
	before: readonly AutomationItem[],
	after: readonly AutomationItem[],
): Mutation[] {
	const out: Mutation[] = [];
	const beforeByUuid = new Map(before.map((item) => [item.uuid, item]));
	const afterByUuid = new Map(after.map((item) => [item.uuid, item]));
	for (const [index, item] of after.entries()) {
		const previous = beforeByUuid.get(item.uuid);
		if (previous === undefined) {
			out.push(
				automationItemMutation({
					kind: "editAutomationItem",
					automationUuid,
					targetKind,
					edit: {
						collection,
						operation: "add",
						value: cloneEntity(item),
						after: index === 0 ? null : after[index - 1]?.uuid,
					},
				}),
			);
		} else if (!deepEqual(previous, item)) {
			out.push(
				automationItemMutation({
					kind: "editAutomationItem",
					automationUuid,
					targetKind,
					edit: {
						collection,
						operation: "update",
						value: cloneEntity(item),
					},
				}),
			);
		}
	}
	for (const item of before) {
		if (afterByUuid.has(item.uuid)) continue;
		out.push(
			automationItemMutation({
				kind: "editAutomationItem",
				automationUuid,
				targetKind,
				edit: { collection, operation: "remove", uuid: item.uuid },
			}),
		);
	}
	for (const move of sequenceMovesTo(
		arrivalsProjected(
			before.map((item) => item.uuid),
			after.map((item) => item.uuid),
		),
		after.map((item) => item.uuid),
	)) {
		out.push(
			automationItemMutation({
				kind: "editAutomationItem",
				automationUuid,
				targetKind,
				edit: {
					collection,
					operation: "move",
					uuid: move.uuid,
					after: move.after,
				},
			}),
		);
	}
	return out;
}

export function automationChangesForUpdate(
	before: Automation,
	after: Automation,
): Mutation[] {
	if (before.kind !== after.kind) {
		throw new Error("An automation's kind is create-once.");
	}
	const out: Mutation[] = [];
	const patch = userPatch(before, after) as Record<string, unknown>;
	for (const key of [
		"kind",
		"criteria",
		"setupOnlyCriteria",
		"updates",
		"recipients",
		"schedule",
		"userDataFilters",
	]) {
		delete patch[key];
	}
	if (Object.keys(patch).length > 0) {
		out.push(
			mutationSchema.parse({
				kind: "updateAutomation",
				uuid: after.uuid,
				targetKind: after.kind,
				patch,
			}),
		);
	}
	out.push(
		...diffAutomationItems(
			after.uuid,
			after.kind,
			"criterion",
			before.criteria,
			after.criteria,
		),
		...diffAutomationItems(
			after.uuid,
			after.kind,
			"setup-only-criterion",
			before.setupOnlyCriteria,
			after.setupOnlyCriteria,
		),
	);
	if (before.kind === "case-update" && after.kind === "case-update") {
		out.push(
			...diffAutomationItems(
				after.uuid,
				after.kind,
				"update",
				before.updates,
				after.updates,
			),
		);
		return out;
	}
	if (
		before.kind !== "conditional-alert" ||
		after.kind !== "conditional-alert"
	) {
		return out;
	}
	out.push(
		...diffAutomationItems(
			after.uuid,
			after.kind,
			"recipient",
			before.recipients,
			after.recipients,
		),
		...diffAutomationItems(
			after.uuid,
			after.kind,
			"user-data-filter",
			before.userDataFilters,
			after.userDataFilters,
		),
	);
	if (before.schedule.kind !== after.schedule.kind) {
		out.push({
			kind: "setAutomationSchedule",
			uuid: after.uuid,
			schedule: cloneEntity(after.schedule),
		});
		return out;
	}
	if (
		before.schedule.kind === "immediate" &&
		after.schedule.kind === "immediate"
	) {
		out.push(
			...diffAutomationItems(
				after.uuid,
				after.kind,
				"immediate-event",
				before.schedule.events,
				after.schedule.events,
			),
		);
		return out;
	}
	if (before.schedule.kind === "timed" && after.schedule.kind === "timed") {
		const schedulePatch: Record<string, unknown> = {};
		for (const key of [
			"repeatEvery",
			"totalIterations",
			"startOffsetDays",
			"startDayOfWeek",
			"start",
		] as const) {
			if (!deepEqual(before.schedule[key], after.schedule[key])) {
				schedulePatch[key] = cloneEntity(after.schedule[key]);
			}
		}
		if (Object.keys(schedulePatch).length > 0) {
			out.push(
				mutationSchema.parse({
					kind: "updateAutomationSchedule",
					uuid: after.uuid,
					patch: schedulePatch,
				}),
			);
		}
		out.push(
			...diffAutomationItems(
				after.uuid,
				after.kind,
				"timed-event",
				before.schedule.events,
				after.schedule.events,
			),
		);
	}
	return out;
}

function diffAutomationCollections(
	prev: BlueprintDoc,
	next: BlueprintDoc,
): Mutation[] {
	const out: Mutation[] = [];
	const prevRecord = prev.automations ?? {};
	const nextRecord = next.automations ?? {};
	for (const [index, uuid] of (next.automationOrder ?? []).entries()) {
		const automation = ownRecordValue(nextRecord, uuid);
		if (automation === undefined) continue;
		const before = ownRecordValue(prevRecord, uuid);
		if (before === undefined) {
			out.push({
				kind: "addAutomation",
				automation: cloneEntity(automation),
				after: index === 0 ? null : next.automationOrder?.[index - 1],
			});
		} else {
			out.push(...automationChangesForUpdate(before, automation));
		}
	}
	for (const uuid of Object.keys(prevRecord)) {
		if (!hasOwnRecordKey(nextRecord, uuid)) {
			const automation = ownRecordValue(prevRecord, uuid);
			if (automation !== undefined) {
				out.push({
					kind: "removeAutomation",
					uuid: asUuid(uuid),
					targetKind: automation.kind,
				});
			}
		}
	}
	for (const move of sequenceMovesTo(
		arrivalsProjected(prev.automationOrder ?? [], next.automationOrder ?? []),
		next.automationOrder ?? [],
	)) {
		const automation = ownRecordValue(nextRecord, move.uuid);
		if (automation !== undefined) {
			out.push({
				kind: "moveAutomation",
				uuid: move.uuid,
				targetKind: automation.kind,
				after: move.after,
			});
		}
	}
	return out;
}

/** The Blueprint-owned organization shape, using its exact membership arrays. */
function diffOrganizationCollections(
	prev: BlueprintDoc,
	next: BlueprintDoc,
): Mutation[] {
	const out: Mutation[] = [];
	const prevLevels = prev.organizationLevels ?? {};
	const nextLevels = next.organizationLevels ?? {};
	assertExistingRelativeOrderPreserved(
		prev.organizationLevelOrder ?? [],
		next.organizationLevelOrder ?? [],
		"organization levels",
	);
	const nextLevelOrder = next.organizationLevelOrder ?? [];
	const availableLevels = new Set(prev.organizationLevelOrder ?? []);
	const pendingLevelAdds = nextLevelOrder.filter(
		(uuid) => ownRecordValue(prevLevels, uuid) === undefined,
	);
	while (pendingLevelAdds.length > 0) {
		const readyIndex = pendingLevelAdds.findIndex((uuid) => {
			const parent = ownRecordValue(nextLevels, uuid)?.parentLevelUuid;
			return parent === undefined || availableLevels.has(parent);
		});
		if (readyIndex === -1) {
			throw new Error(
				"New organization levels cannot be ordered after their parent dependencies.",
			);
		}
		const [uuid] = pendingLevelAdds.splice(readyIndex, 1);
		if (uuid === undefined) continue;
		const level = ownRecordValue(nextLevels, uuid);
		if (level === undefined) continue;
		const displayIndex = nextLevelOrder.indexOf(uuid);
		let after: Uuid | null = null;
		for (let index = displayIndex - 1; index >= 0; index--) {
			const predecessor = nextLevelOrder[index];
			if (predecessor !== undefined && availableLevels.has(predecessor)) {
				after = predecessor;
				break;
			}
		}
		out.push({
			kind: "addOrganizationLevel",
			level: cloneEntity(level),
			after,
		});
		availableLevels.add(uuid);
	}
	// Existing rows may now safely reparent to any level added above. Emitting
	// updates in display order before additions made a valid whole-document
	// target impossible whenever its new parent appeared later in the sequence.
	for (const uuid of nextLevelOrder) {
		const level = ownRecordValue(nextLevels, uuid);
		const before = ownRecordValue(prevLevels, uuid);
		if (level === undefined || before === undefined) continue;
		if (!deepEqual(before, level)) {
			if (before.code !== level.code) {
				throw new Error("An organization level's code is create-once.");
			}
			const { code: _code, ...patch } = userPatch(before, level);
			out.push({
				kind: "updateOrganizationLevel",
				uuid: asUuid(uuid),
				patch,
			});
		}
	}
	for (const uuid of Object.keys(prevLevels)) {
		if (!hasOwnRecordKey(nextLevels, uuid)) {
			out.push({ kind: "removeOrganizationLevel", uuid: asUuid(uuid) });
		}
	}

	const prevProperties = prev.locationProperties ?? {};
	const nextProperties = next.locationProperties ?? {};
	assertExistingRelativeOrderPreserved(
		prev.locationPropertyOrder ?? [],
		next.locationPropertyOrder ?? [],
		"place-information fields",
	);
	for (const [index, uuid] of (next.locationPropertyOrder ?? []).entries()) {
		const property = ownRecordValue(nextProperties, uuid);
		if (property === undefined) continue;
		const before = ownRecordValue(prevProperties, uuid);
		if (before === undefined) {
			out.push({
				kind: "addLocationProperty",
				property: cloneEntity(property),
				after:
					index === 0
						? null
						: asUuid(next.locationPropertyOrder?.[index - 1] ?? ""),
			});
		} else if (!deepEqual(before, property)) {
			out.push({
				kind: "updateLocationProperty",
				uuid: asUuid(uuid),
				patch: userPatch(before, property),
			});
		}
	}
	for (const uuid of Object.keys(prevProperties)) {
		if (!hasOwnRecordKey(nextProperties, uuid)) {
			out.push({ kind: "removeLocationProperty", uuid: asUuid(uuid) });
		}
	}
	return out;
}

/**
 * These ordered collections have add-position but no standalone move
 * mutation. Refuse a reorder endpoint explicitly instead of returning a batch
 * that silently replays to a different document.
 */
function assertExistingRelativeOrderPreserved(
	previous: readonly Uuid[],
	next: readonly Uuid[],
	label: string,
): void {
	const previousSet = new Set(previous);
	const nextSet = new Set(next);
	const oldShared = previous.filter((uuid) => nextSet.has(uuid));
	const nextShared = next.filter((uuid) => previousSet.has(uuid));
	if (!deepEqual(oldShared, nextShared)) {
		throw new Error(
			`Reordering existing ${label} is not representable by the current mutation dialect.`,
		);
	}
}

/**
 * The changed slots between two versions of one user entity, with a slot
 * that went away spelled `null` — the wire's only surviving clear, since
 * `JSON.stringify` drops an `undefined`-valued key on both the SSE stream
 * and the persisted jsonb. `uuid` never appears: it is the patch's key,
 * not part of it.
 */
function userPatch<T extends Record<string, unknown>>(
	before: Record<string, unknown>,
	after: T,
): {
	[K in Exclude<keyof T, "uuid" | "order">]?: T[K] | null;
} {
	const patch: Record<string, unknown> = {};
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (key === "uuid") continue;
		const value = after[key];
		if (deepEqual(before[key], value)) continue;
		patch[key] = value === undefined ? null : cloneEntity(value);
	}
	return patch as {
		[K in Exclude<keyof T, "uuid" | "order">]?: T[K] | null;
	};
}

function diffEntryPoint(
	before: FormEntryPoint | undefined,
	after: FormEntryPoint | undefined,
	target: EntryPointTarget,
): Mutation[] {
	if (!before && !after) return [];
	if (!before && after)
		return [{ kind: "addEntryPoint", target, entryPoint: after }];
	if (before && !after)
		return [{ kind: "removeEntryPoint", entryPointUuid: before.uuid }];
	if (!before || !after) return [];
	if (before.uuid !== after.uuid)
		return [
			{ kind: "removeEntryPoint", entryPointUuid: before.uuid },
			{ kind: "addEntryPoint", target, entryPoint: after },
		];
	const patch: Extract<Mutation, { kind: "updateEntryPoint" }>["patch"] = {};
	if (before.id !== after.id) patch.id = after.id;
	if (before.ignoreDisplayConditions !== after.ignoreDisplayConditions)
		patch.ignoreDisplayConditions = after.ignoreDisplayConditions ?? null;
	return Object.keys(patch).length
		? [{ kind: "updateEntryPoint", entryPointUuid: before.uuid, patch }]
		: [];
}

/** Shared forms and deep links have one owner per (route, form). Source changes
 * retain the menu identity while explicit per-form edits merge across authors. */
function diffListedFormSettings(
	moduleUuid: Uuid,
	before: Module["formsFromMenu"],
	after: Module["formsFromMenu"],
	next: BlueprintDoc,
): Mutation[] {
	if (!before && !after) return [];
	const edits: Mutation[] = [];
	const changedSource = before?.menuUuid !== after?.menuUuid;
	const beforeLinks = new Map(
		before?.entryPoints?.map((row) => [row.formUuid, row.entryPoint]),
	);
	const afterLinks = new Map(
		after?.entryPoints?.map((row) => [row.formUuid, row.entryPoint]),
	);
	if (changedSource)
		edits.push({
			kind: "updateModule",
			uuid: moduleUuid,
			patch: { formsFromMenu: after ? { menuUuid: after.menuUuid } : null },
		});
	for (const formUuid of new Set([
		...beforeLinks.keys(),
		...afterLinks.keys(),
	])) {
		const target = { kind: "form" as const, moduleUuid, formUuid };
		const prior = beforeLinks.get(formUuid);
		const following = afterLinks.get(formUuid);
		if (changedSource && prior && following) {
			// The intermediate form move leaves the old source, dropping its listed links.
			// Each external link that still opens the same form by the same route survives.
			edits.push(
				...diffEntryPoint(prior, undefined, target),
				...diffEntryPoint(undefined, following, target),
			);
		} else {
			edits.push(...diffEntryPoint(prior, following, target));
		}
	}
	if (after) {
		const oldExcluded = new Set(changedSource ? [] : before?.excludedFormUuids);
		const newExcluded = new Set(after.excludedFormUuids);
		for (const formUuid of next.formOrder[after.menuUuid] ?? []) {
			if (oldExcluded.has(formUuid) !== newExcluded.has(formUuid))
				edits.push({
					kind: "updateModule",
					uuid: moduleUuid,
					patch: {},
					listedForm: {
						sourceUuid: after.menuUuid,
						formUuid,
						included: !newExcluded.has(formUuid),
					},
				});
		}
	}
	return edits;
}
