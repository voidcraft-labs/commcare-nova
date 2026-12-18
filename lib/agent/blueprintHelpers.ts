import {
	type BehaviorText,
	type FormBehaviorRole,
	formBehaviorRoles,
} from "@/lib/domain/forms";
import { searchContentWithoutInputs } from "@/lib/domain/searchConditions";

/**
 * blueprintHelpers — SA-only pure helpers over `BlueprintDoc`.
 *
 * Mutation builders return `Mutation[]` for the caller to apply
 *     via `docStore.applyMany(mutations)`. Helpers cover every level of
 *     the tree (app / module / form / field) plus the scaffolding +
 *     case-type bulk operations used during initial generation.
 *
 * Nothing here mutates state directly; the mutation-first convention
 * keeps agent-side call sites and the store-side reducer decoupled.
 *
 * Kept in `lib/agent/` because every consumer lives here. The shared
 * `searchBlueprint` query lives at `lib/doc/searchBlueprint.ts` so the
 * client `useSearchBlueprint` hook stays on its side of the
 * server/client boundary.
 */

import { addModuleMutation } from "@/lib/doc/addModuleMutation";
import {
	type DetailChoiceGuards,
	reorderDetailTabFields,
} from "@/lib/doc/caseDetailTabMutations";
import { retireCaseFormContextTile } from "@/lib/doc/caseFormContextMutations";
import {
	columnAddMutation,
	columnContentEqualIgnoringGranularSlots,
	columnContentSnapshot,
	columnSortMutations,
	columnVisibilityMutations,
} from "@/lib/doc/caseListColumnMutations";
import {
	cleanupCaseSearchAfterFinalInputMutation,
	enableCaseSearchMutation,
} from "@/lib/doc/caseSearchConfigMutations";
import { withDetailFieldLayout } from "@/lib/doc/detailFieldVisibility";
import {
	type FieldRemovalPlan,
	planFieldRemoval,
} from "@/lib/doc/fieldRemovalMutations";
import { buildFieldTree, type FieldWithChildren } from "@/lib/doc/fieldWalk";
import {
	type ModuleAuthoringPatch,
	modulePatchMutations,
} from "@/lib/doc/modulePatchMutations";
import { anchorForIndex, sequenceMovesTo } from "@/lib/doc/mutations/sequence";
import {
	declareCaseTypeMutations,
	moduleFormHostMutations,
	ownCaseOperation,
} from "@/lib/doc/scaffolds";
import { searchInputUpdateMutation as planSearchInputUpdate } from "@/lib/doc/searchInputMutations";
import { offeredSearchResultsName } from "@/lib/doc/searchResultsNaming";
import type { Mutation } from "@/lib/doc/types";
import type {
	BlueprintDoc,
	CaseOperation,
	Column,
	Field,
	FieldKind,
	FieldPatchFor,
	Form,
	FormType,
	IconRef,
	Media,
	MediaAssetId,
	Module,
	PostSubmitDestination,
	SearchInputDef,
	Uuid,
} from "@/lib/domain";
import {
	asUuid,
	fieldKinds,
	isContainer,
	isOwnerOnlyCaseSearchConfig,
	sameColumnVia,
	slugifyId,
} from "@/lib/domain";
import { detailTabForColumn } from "@/lib/domain/detailTabs";
import { unsortedTilePropertyHiddenFromResults } from "@/lib/domain/expression/detailRowScope";
import { formContentUuid } from "@/lib/domain/formEntryCases";
import {
	removeByUuid,
	reorderByUuid,
	replaceByUuid,
} from "./tools/case-list-config/shared";

// ── Form-tree snapshot ──────────────────────────────────────────────────

/**
 * Shape returned by `formSnapshot` — the form entity augmented with its
 * ordered, nested field tree. It keeps domain names (`closeCondition`,
 * `postSubmit`, `formLinks`) and preserves the canonical UUID-backed
 * expression and lookup shapes SA/MCP callers can round-trip.
 *
 * Lives alongside the other `BlueprintDoc`-read derived shapes.
 */
export type FormSnapshot = Omit<Form, "caseOperations"> & {
	fields: FieldWithChildren[];
	caseOperations?: CaseOperation[];
};

/**
 * Build the canonical `FormSnapshot` for the given form UUID. Returns
 * `undefined` when the form doesn't exist in the doc — callers surface that
 * as a "form not found" error to the SA. Every value is the stored one: the
 * authoring read projection alone turns canonical content into authored form.
 */
export function formSnapshot(
	doc: BlueprintDoc,
	formUuid: Uuid,
): FormSnapshot | undefined {
	const form = doc.forms[formUuid];
	if (!form) return undefined;
	return {
		...form,
		fields: buildFieldTree(doc, formContentUuid(doc, formUuid)),
	};
}

// ── Mutation builders — modules ─────────────────────────────────────────

/** Input shape for a new module. `uuid` may be supplied to pin identity
 *  otherwise the helper mints one. */
export interface NewModuleInput {
	uuid?: string;
	id?: string;
	name: string;
	parentModuleUuid?: Uuid;
	parentCaseModuleUuid?: Uuid;
	caseType?: string;
	caseListMenuItem?: Module["caseListMenuItem"];
	purpose?: string;
	caseListConfig?: Module["caseListConfig"];
}

/** Build an `addModule` mutation. Mints a uuid when the caller doesn't
 *  supply one — mirrors the producer-side stamp pattern established by
 *  `addField` in the reducer. The module appends: the SA creates modules at
 *  the end of the app and reorders them with `moveModule`. */
export function addModuleMutations(
	input: NewModuleInput,
	doc?: BlueprintDoc,
): Mutation[] {
	const uuid = asUuid(
		typeof input.uuid === "string" && input.uuid.length > 0
			? input.uuid
			: crypto.randomUUID(),
	);
	const module: Module = {
		uuid,
		// Modules carry a semantic `id` alongside their display `name`. SA
		// callers typically only know the name; derive a slug when id is
		// absent so round-tripping through the store stays consistent.
		id: input.id ?? slugifyModuleId(input.name),
		name: input.name,
		...(input.parentModuleUuid !== undefined && {
			parentModuleUuid: input.parentModuleUuid,
		}),
		...(input.parentCaseModuleUuid !== undefined && {
			parentCaseModuleUuid: input.parentCaseModuleUuid,
		}),
		...(input.caseType !== undefined && { caseType: input.caseType }),
		...(input.caseListMenuItem !== undefined && {
			caseListMenuItem: input.caseListMenuItem,
		}),
		...(input.purpose !== undefined && { purpose: input.purpose }),
		...(input.caseListConfig !== undefined && {
			caseListConfig: input.caseListConfig,
		}),
	};
	const offered = doc && offeredSearchResultsName(doc, module);
	return [
		addModuleMutation(
			offered ? { ...module, searchResultsName: offered } : module,
		),
	];
}

/** Remove a module (cascades forms + fields via the reducer). No-op when
 *  the uuid isn't present in the current doc. */
export function removeModuleMutations(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): Mutation[] {
	if (doc.modules[moduleUuid] === undefined) return [];
	return [
		...retireCaseFormContextTile(doc, moduleUuid, true),
		{ kind: "removeModule", uuid: moduleUuid },
	];
}

/** Patch module fields. Keys mirror the domain Module shape (camelCase).
 *
 *  Takes the resolved `Module` directly — every caller already looks the
 *  module up out of the doc to derive its uuid + read sibling fields, so
 *  re-resolving inside the helper would just repeat the same map lookup.
 *  The "module not found" defense lives at each tool's call boundary. */
export function updateModuleMutations(
	mod: Module,
	patch: ModuleAuthoringPatch,
): Mutation[] {
	return modulePatchMutations(mod, patch, {
		nullCaseSearchConfig: "settings",
	});
}

/**
 * Set or clear the blueprint-root `logo` (the app-level login/home-screen
 * image). The app has no other app-level setter — this is the only writer
 * for `doc.logo`. Passing an asset id sets it; passing `null` clears it.
 * The `setAppLogo` reducer maps `null → undefined` so the cleared key
 * drops off the doc rather than persisting as a literal `null`. */
export function setAppLogoMutations(logo: MediaAssetId | null): Mutation[] {
	return [{ kind: "setAppLogo", logo }];
}

/**
 * The four field message slots a media bundle attaches to, sourced from
 * the `setFieldMedia` mutation arm so the builder signature can't drift
 * from the wire schema.
 */
export type FieldMediaSlot = Extract<
	Mutation,
	{ kind: "setFieldMedia" }
>["slot"];

/**
 * Set or clear one of a field's message-slot media bundles
 * (`label`/`hint`/`help`/`validate_msg`). Emits the dedicated
 * `setFieldMedia` mutation — NOT an `updateField` patch — because a clear
 * must cross the SSE wire as an explicit `null` (the reducer maps it to
 * `undefined`). A clear encoded as `{ <slot>_media: undefined }` on an
 * `updateField` patch would be dropped by `JSON.stringify`, silently
 * leaving the stale asset ref on the client. Passing a `Media` bundle
 * sets the slot; passing `null` clears it. The reducer guards slot-vs-kind
 * (the SA tool also rejects an unsupported slot up front). */
export function setFieldMediaMutations(
	fieldUuid: Uuid,
	slot: FieldMediaSlot,
	media: Media | null,
): Mutation[] {
	return [{ kind: "setFieldMedia", fieldUuid, slot, media }];
}

/**
 * Set or clear a module's menu media (home-screen tile `icon` +
 * `audioLabel`). Emits the dedicated `setModuleMedia` mutation rather than
 * an `updateModule` patch, for the same wire-survival reason as
 * `setFieldMediaMutations`: a clear rides as explicit `null` (mapped to
 * `undefined` in the reducer) so it isn't dropped by `JSON.stringify`.
 * Both slots are set in one call — pass `null` on either to clear it. */
export function setModuleMediaMutations(
	moduleUuid: Uuid,
	icon: IconRef | null,
	audioLabel: MediaAssetId | null,
): Mutation[] {
	return [{ kind: "setModuleMedia", uuid: moduleUuid, icon, audioLabel }];
}

/**
 * Set or clear a form's menu media (tile `icon` + `audioLabel`). Mirrors
 * `setModuleMediaMutations` one level down — dedicated `setFormMedia`
 * mutation so a clear survives the SSE wire as an explicit `null`. */
export function setFormMediaMutations(
	formUuid: Uuid,
	icon: IconRef | null,
	audioLabel: MediaAssetId | null,
): Mutation[] {
	return [{ kind: "setFormMedia", uuid: formUuid, icon, audioLabel }];
}

// ── Mutation builders — case list config ────────────────────────────────
//
// One quartet of helpers per case-list slot — `caseListConfig.columns`
// and `caseListConfig.searchInputs`. Each quartet (`add`, `update`,
// `remove`, `reorder`) returns a tagged `CaseListMutationResult`: on
// success, `{ ok: true, mutations }` ready to record; on failure,
// `{ error }` carrying an Elm-style string the tool forwards verbatim.
// Failure returns expose the array-level predicates (uuid not found,
// length mismatch, duplicate, unknown) so the SA can repair its call.
//
// Other (non-SA) consumers — UI mutations — destructure the same
// shape and surface their own error UI.
//
// Each builder takes the resolved `Module` directly. Every call site already
// proves the UUID address and reads the module's sibling fields; passing `mod`
// straight in
// keeps the helper from re-running the same map lookup and lets the
// "module not found" defense live at the tool's call boundary
// (uniformly worded, in one place per tool).
//
// The array-walk primitives (`replaceByUuid` / `removeByUuid` /
// `reorderByUuid`) live in `tools/case-list-config/shared.ts` because
// they're pure generic utilities over `{ uuid: Uuid }[]` arrays —
// reusable by anything that walks a case-list-shaped array. The
// builders in this file produce admitted-writer `Mutation[]`, which is
// agent-specific.

/**
 * Success arm of a case-list-config mutation builder — the ready-to-record
 * `Mutation[]`. The list-append builders (`addColumnsMutation` /
 * `addSearchInputsMutation`) return ONLY this: a resolved `Module` can't
 * fail to append, so they carry no error arm and their callers need no
 * error branch.
 */
export interface CaseListMutationOk {
	ok: true;
	mutations: Mutation[];
}

/**
 * Tagged result of an addressed case-list-config mutation builder
 * (update / remove / reorder), which CAN fail on an unknown uuid. The
 * failure arm carries a single human-readable error string.
 */
export type CaseListMutationResult = CaseListMutationOk | { error: string };

/**
 * Append one or more columns to a module's case list, each as a granular
 * `addColumn` naming its predecessor in both surface sequences — so a
 * concurrent edit to a different column merges. There
 * is no separate single-column builder: the SA surface is the plural
 * `addCaseListColumns`, and one column is a length-1 array.
 *
 * Always succeeds — the input is the resolved `Module`, so module existence
 * is the caller's invariant.
 */
export function addColumnsMutation(
	mod: Module,
	columns: readonly Column[],
): CaseListMutationOk {
	const config = mod.caseListConfig;
	// Each column appends to BOTH surfaces, after whatever the previous one in
	// this same batch landed on. Threading the running tail is what makes a
	// multi-column add arrive in the order it was written rather than reversed.
	let listTail = config?.listColumnOrder.at(-1) ?? null;
	let detailTail = config?.detailColumnOrder.at(-1) ?? null;
	const mutations: Mutation[] = columns.map((column) => {
		const mutation = columnAddMutation(mod.uuid, column, {
			afterInList: listTail,
			afterInDetail: detailTail,
		});
		listTail = column.uuid;
		detailTail = column.uuid;
		return mutation;
	});
	return {
		ok: true,
		mutations: withDetailFieldLayout(mod.uuid, config, mutations),
	};
}

/**
 * Replace one column on a module's case list, keyed by `columnUuid` — a
 * granular `updateColumn` plus any per-surface visibility deltas (the reducer
 * preserves both surface sequences and current visibility while replaying the
 * content replacement).
 *
 * Refuse an unknown column or a hide that would change its record source.
 */
export function updateColumnMutation(
	mod: Module,
	columnUuid: Uuid,
	replacement: Column,
	choices?: DetailChoiceGuards,
): CaseListMutationResult {
	const op = replaceByUuid(
		mod.caseListConfig?.columns ?? [],
		columnUuid,
		replacement,
		"case list column",
	);
	if ("error" in op) return { error: op.error };
	const current = mod.caseListConfig?.columns.find(
		(column) => column.uuid === columnUuid,
	);
	if (!current) {
		return {
			error: `Tried to update case list column ${columnUuid}. Found no entry with that uuid in the module's case list. Look at getModule's projection or run searchBlueprint to surface the current uuids.`,
		};
	}
	const nextColumn = { ...replacement, uuid: columnUuid };
	const tile = mod.caseListConfig?.tile;
	// Only a records tab needs to retain a different row on hide. An
	// ordinary tile must honor the replacement's list membership, which
	// determines search when the menu switches back to rows.
	if (
		!nextColumn.notOnList &&
		nextColumn.visibleInDetail === false &&
		unsortedTilePropertyHiddenFromResults(tile, nextColumn) &&
		unsortedTilePropertyHiddenFromResults(tile, current) &&
		current.kind !== "calculated" &&
		nextColumn.kind !== "calculated" &&
		current.field === nextColumn.field &&
		sameColumnVia(current.via, nextColumn.via) &&
		detailTabForColumn(mod.caseListConfig, columnUuid)?.rowSource
	) {
		if (current.notOnList)
			return {
				error:
					"Hiding this field and putting it back on the list would make it read the selected case instead of the record in its tab. You can keep notOnList set to true.",
			};
		nextColumn.notOnList = true;
	}
	const mutations: Mutation[] = [];
	if (!columnContentEqualIgnoringGranularSlots(current, nextColumn)) {
		mutations.push({
			kind: "updateColumn",
			moduleUuid: mod.uuid,
			uuid: columnUuid,
			column: columnContentSnapshot(nextColumn),
		});
	}
	mutations.push(...columnVisibilityMutations(current, nextColumn, mod.uuid));
	mutations.push(...columnSortMutations(current, nextColumn, mod.uuid));
	return {
		ok: true,
		mutations: withDetailFieldLayout(
			mod.uuid,
			mod.caseListConfig,
			mutations,
			choices,
		),
	};
}

/**
 * Drop one column from a module's case list, keyed by `columnUuid` — a
 * granular `removeColumn`.
 *
 * Failure arm: columnUuid not in the module's columns array.
 */
export function removeColumnMutation(
	mod: Module,
	columnUuid: Uuid,
): CaseListMutationResult {
	const op = removeByUuid(
		mod.caseListConfig?.columns ?? [],
		columnUuid,
		"case list column",
	);
	if ("error" in op) return { error: op.error };
	return {
		ok: true,
		mutations: withDetailFieldLayout(mod.uuid, mod.caseListConfig, [
			{ kind: "removeColumn", moduleUuid: mod.uuid, uuid: columnUuid },
		]),
	};
}

/**
 * Reorder the visible fields on ONE user-facing case screen. Results and
 * Details are independent compositions, so this changes only the selected
 * surface sequence and leaves the other screen untouched.
 *
 * Failure arms: length mismatch, duplicate uuid, unknown uuid in the request.
 */
export function reorderColumnsMutation(
	mod: Module,
	order: readonly Uuid[],
	surface: "list" | "detail",
): CaseListMutationResult {
	const columns = mod.caseListConfig?.columns ?? [];
	const visible = columns.filter((column) =>
		surface === "list"
			? column.visibleInList !== false
			: column.visibleInDetail !== false,
	);
	const op = reorderByUuid(
		visible,
		order,
		`${surface === "list" ? "Results" : "Details"} field`,
	);
	if ("error" in op) return { error: op.error };
	// The request names the VISIBLE columns only, so the target sequence is the
	// current one with those repositioned — a hidden column keeps its place
	// rather than being shoved to the end by a reorder that never mentioned it.
	const current =
		surface === "list"
			? (mod.caseListConfig?.listColumnOrder ?? [])
			: (mod.caseListConfig?.detailColumnOrder ?? []);
	const requested = [...order];
	const target = current.map((uuid) =>
		visible.some((column) => column.uuid === uuid)
			? (requested.shift() ?? uuid)
			: uuid,
	);
	if (surface === "detail" && mod.caseListConfig?.detailTabs) {
		const result = reorderDetailTabFields(mod.uuid, mod.caseListConfig, target);
		return "error" in result
			? result
			: { ok: true, mutations: result.mutations };
	}
	const mutations: Mutation[] = sequenceMovesTo(current, target).map((move) => {
		return {
			kind: "moveColumn",
			moduleUuid: mod.uuid,
			uuid: move.uuid,
			surface,
			after: move.after,
		} satisfies Mutation;
	});
	return {
		ok: true,
		mutations,
	};
}

/** Search-input parallel of `addColumnsMutation` — one granular
 *  `addSearchInput` per input, each appending (no anchor). */
export function addSearchInputsMutation(
	mod: Module,
	searchInputs: readonly SearchInputDef[],
): CaseListMutationOk {
	const lastGroup = mod.caseListConfig?.searchInputGroups?.at(-1)?.uuid;
	// New fields enter the last heading so an ordinary add keeps a grouped Search valid.
	const mutations: Mutation[] = searchInputs.map((searchInput) => ({
		kind: "addSearchInput",
		moduleUuid: mod.uuid,
		searchInput: { ...searchInput, ...(lastGroup && { group: lastGroup }) },
	}));
	if (
		mod.caseSearchConfig === undefined ||
		isOwnerOnlyCaseSearchConfig(mod.caseSearchConfig)
	) {
		mutations.unshift(enableCaseSearchMutation(mod.uuid, mod.caseSearchConfig));
	}
	return { ok: true, mutations };
}

/** Search-input parallel of `updateColumnMutation`. */
export function updateSearchInputMutation(
	mod: Module,
	searchInputUuid: Uuid,
	replacement: SearchInputDef,
): CaseListMutationResult {
	const op = replaceByUuid(
		mod.caseListConfig?.searchInputs ?? [],
		searchInputUuid,
		replacement,
		"search input",
	);
	if ("error" in op) return { error: op.error };
	const current = mod.caseListConfig?.searchInputs.find(
		(input) => input.uuid === searchInputUuid,
	);
	if (current === undefined) {
		return { error: `Search input ${searchInputUuid} no longer exists.` };
	}
	return {
		ok: true,
		mutations: [
			planSearchInputUpdate(mod.uuid, current, {
				...replacement,
				...(current.group && { group: current.group }),
			}),
		],
	};
}

/** Search-input parallel of `removeColumnMutation`. */
export function removeSearchInputMutation(
	mod: Module,
	searchInputUuid: Uuid,
): CaseListMutationResult {
	const op = removeByUuid(
		mod.caseListConfig?.searchInputs ?? [],
		searchInputUuid,
		"search input",
	);
	if ("error" in op) return { error: op.error };
	const removesFinalInput = op.items.length === 0;
	return {
		ok: true,
		mutations: [
			{
				kind: "removeSearchInput",
				moduleUuid: mod.uuid,
				uuid: searchInputUuid,
			},
			...(removesFinalInput && mod.caseSearchConfig !== undefined
				? ([
						cleanupCaseSearchAfterFinalInputMutation({
							uuid: mod.uuid,
							config: mod.caseSearchConfig,
							hasCasesAvailableCondition: searchContentWithoutInputs(
								mod.caseListConfig,
							),
						}),
					] satisfies Mutation[])
				: []),
		],
	};
}

/** Search-input parallel of `reorderColumnsMutation`. */
export function reorderSearchInputsMutation(
	mod: Module,
	order: readonly Uuid[],
): CaseListMutationResult {
	const op = reorderByUuid(
		mod.caseListConfig?.searchInputs ?? [],
		order,
		"search input",
	);
	if ("error" in op) return { error: op.error };
	// `reorderByUuid` has already proven the request is a permutation of the
	// current inputs, so the requested sequence IS the target.
	const current = (mod.caseListConfig?.searchInputs ?? []).map((i) => i.uuid);
	return {
		ok: true,
		mutations: sequenceMovesTo(current, order).map((move) => ({
			kind: "moveSearchInput",
			moduleUuid: mod.uuid,
			uuid: move.uuid,
			after: move.after,
		})),
	};
}

// ── Mutation builders — forms ───────────────────────────────────────────

/** Input shape for a new form. `uuid` may be supplied (e.g. during
 *  scaffold) to pin identity; otherwise the helper mints one. */
export interface NewFormInput {
	uuid?: string;
	id?: string;
	name: string;
	type: FormType;
	purpose?: string;
	postSubmit?: PostSubmitDestination;
	/** Text formatting off for the whole form. */
	captureLocation?: true;
	plainText?: true;
}

/** Build an empty form under an existing module. Its questions are separate
 * mutations in the same private authoring workspace. A registration,
 * follow-up or close form of a module with a case type is born with its own
 * case as its first change (`ownCaseOperation`), which a registration names
 * once a question or `recordName` gives it a name. */
export function addFormMutations(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	input: NewFormInput,
): Mutation[] {
	if (doc.modules[moduleUuid] === undefined) {
		return [];
	}
	const uuid = asUuid(
		typeof input.uuid === "string" && input.uuid.length > 0
			? input.uuid
			: crypto.randomUUID(),
	);
	const caseType = doc.modules[moduleUuid]?.caseType;
	const own =
		caseType !== undefined && input.type !== "survey"
			? ownCaseOperation(caseType, new Set())
			: undefined;
	const form: Form = {
		uuid,
		// Forms carry a semantic id alongside name, mirroring modules.
		id: input.id ?? slugifyFormId(input.name),
		name: input.name,
		type: input.type,
		...(input.purpose !== undefined && { purpose: input.purpose }),
		...(input.postSubmit !== undefined && { postSubmit: input.postSubmit }),
		...(input.captureLocation === true && { captureLocation: true }),
		...(input.plainText === true && { plainText: true }),
		...(own !== undefined && { caseOperations: [own] }),
	};
	return [
		// The reducer never mints a case type, so the own case declares its
		// type first; a no-op when the catalog already holds it.
		...(own !== undefined && caseType !== undefined
			? declareCaseTypeMutations(doc, caseType)
			: []),
		...moduleFormHostMutations(doc, moduleUuid),
		// The form appends; `moveForm` is how the SA reorders one.
		{ kind: "addForm", moduleUuid, form },
	];
}

/** Remove a form (cascades field subtree via the reducer). No-op when
 *  the uuid isn't present in the current doc. */
export function removeFormMutations(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Mutation[] {
	if (doc.forms[formUuid] === undefined) return [];
	return [{ kind: "removeForm", uuid: formUuid }];
}

/**
 * Patch form metadata. An explicit null clears an optional field. An omitted
 * key preserves its value. A type change also changes the form's own case,
 * so planFormTypeChange owns that edit. Connect activities are form nodes.
 */
export function updateFormMutations(
	doc: BlueprintDoc,
	formUuid: Uuid,
	patch: Partial<
		{
			name: string;
			dataRootName: string | null;
			openCondition: Form["openCondition"] | null;
			closeCondition: Form["closeCondition"] | null;
			postSubmit: PostSubmitDestination | null;
			purpose: string | null;
			submitLabel: NonNullable<Form["submitLabel"]>;
			submissionConfirmation: NonNullable<Form["submissionConfirmation"]>;
			captureLocation: true | null;
			plainText: true | null;
		} & Record<FormBehaviorRole, BehaviorText | null>
	>,
): Mutation[] {
	if (doc.forms[formUuid] === undefined) return [];
	const mutations: Mutation[] = [];
	if (patch.name !== undefined) {
		mutations.push({ kind: "renameForm", uuid: formUuid, newId: patch.name });
	}
	const reducerPatch: Extract<Mutation, { kind: "updateForm" }>["patch"] = {};
	if (patch.dataRootName !== undefined)
		reducerPatch.dataRootName = patch.dataRootName;
	if (patch.openCondition !== undefined) {
		reducerPatch.openCondition =
			patch.openCondition === null ? null : patch.openCondition;
	}
	if (patch.closeCondition !== undefined) {
		reducerPatch.closeCondition =
			patch.closeCondition === null ? null : patch.closeCondition;
	}
	if (patch.postSubmit !== undefined) {
		reducerPatch.postSubmit =
			patch.postSubmit === null ? null : patch.postSubmit;
	}
	if (patch.purpose !== undefined) {
		reducerPatch.purpose = patch.purpose === null ? null : patch.purpose;
	}
	if (patch.submitLabel !== undefined)
		reducerPatch.submitLabel = patch.submitLabel;
	if (patch.submissionConfirmation !== undefined)
		reducerPatch.submissionConfirmation = patch.submissionConfirmation;
	if (patch.captureLocation !== undefined)
		reducerPatch.captureLocation = patch.captureLocation;
	for (const role of formBehaviorRoles)
		if (patch[role] !== undefined) reducerPatch[role] = patch[role];
	if (patch.plainText !== undefined) reducerPatch.plainText = patch.plainText;
	if (Object.keys(reducerPatch).length > 0) {
		mutations.push({ kind: "updateForm", uuid: formUuid, patch: reducerPatch });
	}
	return mutations;
}

// ── Mutation builders — fields ──────────────────────────────────────────

/** Build an `addField` mutation from the canonical domain entity. */
export function addFieldMutations(
	doc: BlueprintDoc,
	input: {
		parentUuid: Uuid;
		field: Field;
		index?: number;
	},
): Mutation[] {
	// Parent must be a form or an existing container field.
	const parentForm = doc.forms[input.parentUuid];
	const parentField = doc.fields[input.parentUuid];
	const parentExists =
		parentForm !== undefined ||
		(parentField !== undefined && isContainer(parentField));
	if (!parentExists) return [];
	// The SA speaks display indexes; a mutation carries the sibling it follows,
	// so the index resolves HERE, against the live document, and the durable
	// event names a place a peer's concurrent insert cannot shift.
	const after = anchorForIndex(
		doc.fieldOrder[input.parentUuid] ?? [],
		input.index,
	);
	return [
		{
			kind: "addField",
			parentUuid: input.parentUuid,
			field: structuredClone(input.field),
			...(after !== undefined && { after }),
		},
	];
}

/** Remove a field (cascades children via the reducer), first stopping
 *  everything it and its subtree save to a case (`planFieldRemoval`); a
 *  save that can't stop refuses with the planner's sentence. */
export function removeFieldMutations(
	doc: BlueprintDoc,
	fieldUuid: Uuid,
): FieldRemovalPlan {
	if (doc.fields[fieldUuid] === undefined) return { ok: true, mutations: [] };
	return planFieldRemoval(doc, fieldUuid);
}

/** Patch arbitrary fields on a field entity. The `Field` union is
 *  discriminated by `kind`; the helper takes the target kind as an
 *  explicit generic so the patch type narrows to that variant's
 *  partial shape. A patch with a key the kind doesn't carry is a
 *  compile error at the call site. The reducer also parses the
 *  merged shape against `fieldSchema` to catch bad value types on
 *  legitimate keys. */
export function updateFieldMutations<K extends FieldKind>(
	doc: BlueprintDoc,
	fieldUuid: Uuid,
	targetKind: K,
	patch: FieldPatchFor<K>,
): Mutation[] {
	if (doc.fields[fieldUuid] === undefined) return [];
	// The mutation literal's structural shape matches the per-kind
	// `updateField` arm, but the generic `K` doesn't widen back to a
	// concrete arm of the discriminated union — cast through `Mutation`
	// to align the shape with the union at the value level.
	return [
		{ kind: "updateField", uuid: fieldUuid, targetKind, patch } as Mutation,
	];
}

// ── Private helpers ─────────────────────────────────────────────────────

/** Derive a module's wire id from its display name.
 *
 *  DISPLAY ONLY. Nothing addresses a module or a form by this slug any more —
 *  the case-operation tools were the last consumer and now take uuids — so it
 *  is not unique, is not maintained through a rename, and must not become a
 *  key again. The slug rule lives in `lib/domain/idSlug.ts`. */
function slugifyModuleId(name: string): string {
	return slugifyId(name, "module");
}

/** Derive a form's wire id from its display name. Same rule and the same
 *  display-only status as the module wire id. */
function slugifyFormId(name: string): string {
	return slugifyId(name, "form");
}

// ── Re-exports for consumers that need type-level narrowing ─────────────

export type { FieldKind };
export { fieldKinds };
