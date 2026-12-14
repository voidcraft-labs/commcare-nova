import { applyEntryPointMutation } from "./entryPoints";
/**
 * Mutation dispatcher. Every way the doc can change flows through here.
 *
 * Sub-files (`app.ts`, `modules.ts`, `forms.ts`, `fields.ts`) each
 * handle a related family of mutations. This top-level switch routes
 * on `kind` and delegates.
 *
 * `applyMutation` operates on an Immer draft — call sites wrap it in
 * `produce()` or let the Zustand store's Immer middleware handle the
 * drafting. Reducers return no side-channel metadata.
 *
 * `applyMutations` is the batched variant — it runs the same dispatch
 * loop and returns a parallel `MutationResult[]` (one entry per input
 * mutation). This is what backs the store's sole public write entry point,
 * `applyMany`, used by the agent stream and for restoring a doc from a
 * mutation log.
 */

import { type Draft, current as draftState, isDraft, original } from "immer";
import {
	applyCasePropertyRenamePlan,
	applyReservedNameWrites,
	CasePropertyRenamePlanError,
	planCasePropertyRenames,
} from "@/lib/doc/casePropertyRenames";
import { rebuildFieldParent } from "@/lib/doc/fieldParent";
import {
	dematerializeEnglishOnlyLocalization,
	pruneOrphanTranslationEntries,
} from "@/lib/doc/localizationMaintenance";
import {
	applyReferenceIndexMaintenance,
	devAssertReferenceIndexParity,
	ensureReferenceIndex,
	planReferenceIndexMaintenance,
	ReferenceIndexBatch,
} from "@/lib/doc/referenceIndex";
import type { BlueprintDoc, Mutation, MutationResult } from "@/lib/doc/types";
import { ownRecordValue, savedFieldSortId, type Uuid } from "@/lib/domain";
import {
	applyCaseWriteMarkFlips,
	caseWriteMarkFlips,
	type PendingCaseWrite,
} from "@/lib/domain/caseWriteMark";
import type { CaseWriteKey } from "@/lib/domain/forms";
import {
	submissionLayout,
	submitsWithoutQuestion,
} from "@/lib/domain/submissionLayout";
import { guardTypeExpressionHasCheck } from "@/lib/domain/workerRecordTarget";
import { assertNever } from "@/lib/utils/assertNever";
import { normalizeBlueprintOwnRecords } from "../ownRecords";
import { applyAppMutation } from "./app";
import { applyAutomationMutation } from "./automations";
import { applyFieldMutation } from "./fields";
import { applyFormMutation } from "./forms";
import { noteFieldParent } from "./helpers";
import {
	applyModuleMutation,
	MenusAbove,
	reconcileFirstMenuCaseChange,
	watchFirstMenuCase,
} from "./modules";
import { applyOrganizationMutation } from "./organization";
import { applyHoldPlacements } from "./placements";
import { applyUserMutation } from "./users";

/**
 * Internal: dispatch a single mutation to the appropriate sub-reducer
 * WITHOUT rebuilding the `fieldParent` reverse index.
 *
 * Individual reducers never touch `fieldParent` themselves. The batch entry
 * point rebuilds it once only when a mutation can change field ancestry;
 * scalar edits preserve the existing immutable index. That makes structural
 * batches O(N), rather than O(N × M), and ordinary inspector edits O(1) for
 * parent-index maintenance.
 */
function dispatchMutation(
	draft: Draft<BlueprintDoc>,
	mut: Mutation,
	above: MenusAbove,
): MutationResult {
	switch (mut.kind) {
		case "addEntryPoint":
		case "updateEntryPoint":
		case "removeEntryPoint":
			applyEntryPointMutation(draft, mut);
			return;
		case "setAppName":
		case "setConnectRoles":
		case "setAppLogo":
		case "setAppSettings":
		case "relabelSourceLanguage":
		case "addLanguage":
		case "removeLanguage":
		case "rebindLanguageCodes":
		case "rebaseSourceLanguage":
		case "setProjectLanguageDirection":
		case "moveLanguage":
		case "setDefaultLanguage":
		case "setTranslation":
		case "reviewTranslation":
		case "declareCaseType":
		case "retireCaseType":
		case "addCaseProperty":
		case "setCaseProperty":
		case "moveCaseProperty":
		case "removeCaseProperty":
		case "setCaseTypeMeta":
			applyAppMutation(draft, mut);
			return;
		case "renameCaseProperties": {
			const plan = planCasePropertyRenames(
				draft as unknown as BlueprintDoc,
				mut,
			);
			if (!plan.ok) throw new CasePropertyRenamePlanError(plan.issue);
			applyCasePropertyRenamePlan(draft, plan.plan);
			applyReservedNameWrites(draft, mut);
			return;
		}
		case "addModule":
		case "removeModule":
		case "moveModule":
		case "renameModule":
		case "updateModule":
		case "setModuleMedia":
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
		case "setCaseListMeta":
		case "setCaseListMenuItem": {
			// A write of a menu or a form can turn whether every form listed
			// from a menu above opens one chosen case, which the after-submit
			// destinations of the submenus under those menus read.
			const watch = watchFirstMenuCase(draft, above);
			applyModuleMutation(draft, mut);
			reconcileFirstMenuCaseChange(draft, watch);
			return;
		}
		case "addForm":
		case "removeForm":
		case "moveForm":
		case "renameForm":
		case "updateForm":
		case "addFormLink":
		case "updateFormLink":
		case "removeFormLink":
		case "moveFormLink":
		case "setFormOtherwise":
		case "setFormMedia": {
			// As for a menu's write above.
			const watch = watchFirstMenuCase(draft, above);
			const result = applyFormMutation(draft, mut);
			reconcileFirstMenuCaseChange(draft, watch);
			return result;
		}
		case "addField":
		case "removeField":
		case "moveField":
		case "updateField":
		case "convertField":
		case "setFieldMedia":
		case "addOption":
		case "updateOption":
		case "removeOption":
		case "moveOption":
			return applyFieldMutation(draft, mut);
		case "addUserProperty":
		case "updateUserProperty":
		case "removeUserProperty":
		case "addUserType":
		case "updateUserType":
		case "removeUserType":
		case "addPersona":
		case "updatePersona":
		case "removePersona":
			applyUserMutation(draft, mut);
			return;
		case "addOrganizationLevel":
		case "updateOrganizationLevel":
		case "removeOrganizationLevel":
		case "addLocationProperty":
		case "updateLocationProperty":
		case "removeLocationProperty":
			applyOrganizationMutation(draft, mut);
			return;
		case "addAutomation":
		case "updateAutomation":
		case "removeAutomation":
		case "moveAutomation":
		case "editAutomationItem":
		case "setAutomationSchedule":
		case "updateAutomationSchedule":
			applyAutomationMutation(draft, mut);
			return;
		case "holdPlacements":
			applyHoldPlacements(draft, mut);
			return;
		default:
			assertNever(mut, "applyMutation");
	}
}

/**
 * Internal: one mutation's full application — the reference-index
 * maintenance bracketing the reducer. The plan captures pre-state facts
 * only the doc-before-the-reducer can answer (removed subtrees, the
 * carriers a rename re-keys); the apply step re-derives those carriers
 * from post-reducer state. The index is therefore CURRENT after every
 * mutation, not just at batch end — reducers later in the same batch
 * (a rename following an add that referenced it) read fresh lookups,
 * which is what lets them be lookup-driven at all.
 */
function applyOne(
	draft: Draft<BlueprintDoc>,
	mut: Mutation,
	batch: ReferenceIndexBatch,
	above: MenusAbove,
): MutationResult {
	const doc = draft as unknown as BlueprintDoc;
	const plan = planReferenceIndexMaintenance(doc, mut, batch);
	const born =
		mut.kind === "addField" &&
		ownRecordValue(doc.fields, mut.field.uuid) === undefined;
	batch.before(doc, mut);
	const result = dispatchMutation(draft, mut, above);
	above.after(draft, mut);
	batch.after(doc, mut);
	/* A field this batch placed is found through its hint for the rest of the
	 * batch, rather than by a scan of every membership array. */
	if (born) noteFieldParent(draft, mut.field.uuid, mut.parentUuid);
	else if (mut.kind === "moveField")
		noteFieldParent(draft, mut.uuid, mut.toParentUuid);
	applyReferenceIndexMaintenance(doc, plan, batch);
	return result;
}

/**
 * Apply a single mutation to an Immer draft and return its result:
 * `undefined`, or the refusal of a mutation the stored shape cannot hold.
 *
 * The reference index is seeded (built from the full doc) on first contact and
 * maintained incrementally by the mutation's application. The batch entry
 * point also rebuilds `fieldParent` when this mutation changes field topology.
 */
export function applyMutation(
	draft: Draft<BlueprintDoc>,
	mut: Mutation,
): MutationResult {
	return applyMutations(draft, [mut])[0];
}

/**
 * A saved type calculation stands in for one check of a Save to Case block
 * (`guardTypeExpressionHasCheck`). An edit that takes the check away (the
 * rename that needed a text check, the last link an expression names, the
 * hold in Save to Case) drops the calculation with it, at the end of the
 * batch so a check the same batch puts back keeps it. Only a form the batch
 * edits or holds can change either side.
 */
function dropUncheckedGuardTypeExpressions(
	draft: Draft<BlueprintDoc>,
	muts: readonly Mutation[],
	batch: ReferenceIndexBatch,
): void {
	const touched = new Set<Uuid>();
	for (const mut of muts)
		if (mut.kind === "updateForm") touched.add(mut.uuid);
		else if (mut.kind === "holdPlacements")
			for (const hold of mut.holds)
				if ("formUuid" in hold) touched.add(hold.formUuid);
	for (const formUuid of touched) {
		const form = ownRecordValue(draft.forms, formUuid);
		for (const operation of form?.caseOperations ?? []) {
			const formulas = operation.guardTypeExpressions;
			if (form === undefined || formulas === undefined) continue;
			const kept = formulas.filter(({ guard }) =>
				guardTypeExpressionHasCheck(form, operation, guard),
			);
			if (kept.length === formulas.length) continue;
			if (operation.action !== "create" && operation.action !== "update")
				continue;
			batch.beforeFormSettlement(draft as unknown as BlueprintDoc, formUuid);
			if (kept.length === 0) delete operation.guardTypeExpressions;
			else operation.guardTypeExpressions = kept;
		}
	}
}

/**
 * A write keeps the reading's mark (`CaseOperationWrite.reservedName`) only
 * while it needs it (`caseWriteMark.ts::caseWriteMarkFlips`, the rule the
 * reader settles a reading by): an edit that lets the write be admitted
 * unmarked (its value, or the question it saves, now gives a day) drops the
 * mark in the same batch, whatever the edit names, so undo puts it back
 * with the edit, and the document never holds a mark the reading of its own
 * publish would not. The settle adds no mark. Judged on the batch's end
 * state, so a batch that takes the need away and puts it back keeps the
 * mark. Where a Project column's type decides, leave the mark in place
 * and name the form for the commit gate. A saved batch carries the gate's
 * clear as an ordinary write patch, so replay needs no Project snapshot.
 */
function dropUnneededCaseWriteMarks(
	draft: Draft<BlueprintDoc>,
	muts: readonly Mutation[],
	onUntyped?: PendingCaseWrite,
): void {
	// Only a form that held a mark before the batch, or one the batch edits
	// or an undone rename gives a mark back to (where a mark can arrive), can
	// hold one after it, so a batch over an app with no mark reads nothing
	// more.
	const before = (isDraft(draft) ? original(draft) : draft) as BlueprintDoc;
	const candidates = new Set<Uuid>();
	for (const [formUuid, form] of Object.entries(before.forms))
		if (
			(form.caseOperations ?? []).some((operation) =>
				(operation.writes ?? []).some(
					(write) => write.reservedName !== undefined,
				),
			)
		)
			candidates.add(formUuid as Uuid);
	for (const mut of muts)
		if (mut.kind === "updateForm" && mut.caseOperationPatch !== undefined)
			candidates.add(mut.uuid);
		else if (
			mut.kind === "updateForm" &&
			mut.caseOperationChange?.operation === "add" &&
			mut.caseOperationChange.value.writes?.some(
				(write) => write.reservedName === "lookup",
			)
		)
			candidates.add(mut.uuid);
		else if (mut.kind === "addForm") candidates.add(mut.form.uuid);
		else if (mut.kind === "renameCaseProperties")
			for (const entry of mut.reservedNameWrites ?? [])
				candidates.add(entry.formUuid);
	if (candidates.size === 0) return;
	const doc = (isDraft(draft) ? draftState(draft) : draft) as BlueprintDoc;
	for (const formUuid of candidates) {
		if (ownRecordValue(doc.forms, formUuid) === undefined) continue;
		const flips = caseWriteMarkFlips(
			doc,
			formUuid,
			() => false,
			undefined,
			onUntyped,
		);
		if (flips.length > 0)
			applyCaseWriteMarkFlips(
				ownRecordValue(draft.forms, formUuid)?.caseOperations,
				flips,
			);
	}
}

function caseChangeGroupNeighbors(doc: BlueprintDoc, form: Uuid) {
	const layout = submissionLayout(form, doc.fields, doc.fieldOrder);
	const controls = new Map(
		[...layout.children.keys()].map((parent) => [
			parent,
			(doc.fieldOrder[parent] ?? []).filter((uuid) => {
				const field = doc.fields[uuid];
				return field !== undefined && !submitsWithoutQuestion(field.kind);
			}),
		]),
	);
	return { submitted: layout.children, controls };
}

/** When an anchor leaves the group's parent, use the next surviving sibling
 * from the prior order. Never move a group past an unrelated remaining field. */
function rebaseCaseChangeGroupAnchor(
	anchor: Uuid | "end" | undefined,
	before: readonly Uuid[],
	after: readonly Uuid[],
	movedFields: ReadonlySet<Uuid>,
) {
	if (anchor === undefined || after.length === 0) return;
	if (anchor === "end") return anchor;
	const position = before.indexOf(anchor);
	const next =
		after.includes(anchor) && !movedFields.has(anchor)
			? anchor
			: position >= 0
				? before
						.slice(position + 1)
						.find((field) => after.includes(field) && !movedFields.has(field))
				: undefined;
	return next ?? "end";
}

/**
 * Apply a batch of mutations to a single Immer draft.
 *
 * When the batch changes field topology, the `fieldParent` reverse index is
 * rebuilt EXACTLY ONCE at the end — not per mutation. This collapses an
 * O(N × M) rebuild cost (N = fields, M = mutations) into one O(N) pass when
 * agent streams land hundreds of mutations. Batches that cannot change field
 * ancestry retain the index by reference and pay no document-wide walk.
 * Mid-batch, `fieldParent` also holds a hint for each field the batch has
 * added or moved (`noteFieldParent`); `findFieldParent` checks a hint against
 * `fieldOrder` before trusting it, so a stale entry costs a scan, never a
 * wrong parent.
 *
 * The reference index is the opposite: maintained PER MUTATION (see
 * `applyOne`), because reducers inside the batch read it — its
 * increments are scoped to what each mutation touched, so the batch
 * cost stays proportional to the batch's own changes.
 */
export function applyMutations(
	draft: Draft<BlueprintDoc>,
	muts: readonly Mutation[],
	onUntypedCaseWrite?: PendingCaseWrite,
	onOpeningRestore?: (
		doc: BlueprintDoc,
		form: Uuid,
		operation: Uuid,
		key: CaseWriteKey,
		digest: string,
	) => void,
): MutationResult[] {
	const fieldTopologyChanged = muts.some((mutation) => {
		switch (mutation.kind) {
			case "removeModule":
			case "removeForm":
			case "addField":
			case "removeField":
			case "moveField":
				return true;
			default:
				return false;
		}
	});
	normalizeBlueprintOwnRecords(draft as unknown as BlueprintDoc);
	ensureReferenceIndex(draft as unknown as BlueprintDoc);
	const results: MutationResult[] = [];
	// A reducer may retain nested payload values in the candidate document.
	// Always reduce a detached copy so the candidate never aliases the admitted
	// command and never inherits its non-enumerable serialization protectors.
	// The authoritative batch itself remains frozen and byte-stable for its
	// accepted-row, event, stream, and tool-result consumers.
	const reductionMutations = structuredClone(muts) as Mutation[];
	const layoutChanges =
		fieldTopologyChanged ||
		muts.some(
			(mutation) =>
				mutation.kind === "updateField" &&
				(Object.hasOwn(mutation.patch, "submissionPlacement") ||
					draft.fields[mutation.uuid]?.kind !== mutation.targetKind),
		);
	const heldGroupNeighbors = new Map<
		Uuid,
		ReturnType<typeof caseChangeGroupNeighbors>
	>();
	if (layoutChanges)
		for (const form of Object.values(draft.forms))
			if (form.caseChangeGroups)
				heldGroupNeighbors.set(
					form.uuid,
					caseChangeGroupNeighbors(draft, form.uuid),
				);
	const batch = new ReferenceIndexBatch();
	const above = new MenusAbove();
	for (const mut of reductionMutations) {
		results.push(applyOne(draft, mut, batch, above));
		// Placement recovery joins previously separate batches. Check each
		// restoration as it lands, before a later edit can replace it.
		if (onOpeningRestore && mut.kind === "updateForm") {
			const patch = mut.caseOperationPatch;
			if (patch?.operation === "update-write" && patch.openingAssignmentDigest)
				onOpeningRestore(
					draft as unknown as BlueprintDoc,
					mut.uuid,
					patch.uuid,
					patch.key,
					patch.openingAssignmentDigest,
				);
		}
	}
	dropUncheckedGuardTypeExpressions(draft, muts, batch);
	if (draft.appSettings.retainedMenuOrder !== undefined) {
		const saved = draft.appSettings.retainedMenuOrder;
		const folded = new Set(
			Object.values(draft.modules).flatMap((module) => {
				const slot = module.caseListRegistrationForm;
				return slot?.kind === "after-empty-search" &&
					draft.formOrder[module.uuid]?.includes(slot.formUuid)
					? [slot.formUuid]
					: [];
			}),
		);
		const surviving = saved.filter(
			(uuid) => Object.hasOwn(draft.modules, uuid) || folded.has(uuid),
		);
		if (
			surviving.length === draft.moduleOrder.length &&
			surviving.every((uuid, index) => draft.moduleOrder[index] === uuid)
		)
			delete draft.appSettings.retainedMenuOrder;
		else if (surviving.length !== saved.length)
			draft.appSettings.retainedMenuOrder = surviving;
	}
	if (layoutChanges) {
		const movedFields = new Set(
			muts.flatMap((mutation) =>
				mutation.kind === "moveField" ? [mutation.uuid] : [],
			),
		);
		for (const form of Object.values(draft.forms)) {
			const held = form.caseChangeGroups;
			if (!held) continue;
			const previous = heldGroupNeighbors.get(form.uuid);
			const current = caseChangeGroupNeighbors(draft, form.uuid);
			const next = held.flatMap((position) => {
				const {
					parent,
					defaultPosition,
					beforeDataField: previousDataAnchor,
					beforeControlField: previousControlAnchor,
					...group
				} = position;
				const scope = parent ?? form.uuid;
				if (!current.submitted.has(scope)) return [];
				const onlyGroup =
					held.filter((other) => other.parent === parent).length === 1;
				const anchor = (
					saved: Uuid | "end" | undefined,
					before: readonly Uuid[],
					after: readonly Uuid[],
				) => {
					const moved = rebaseCaseChangeGroupAnchor(
						saved,
						before,
						after,
						movedFields,
					);
					const natural = defaultPosition === "first" ? after[0] : "end";
					return onlyGroup && moved === natural ? undefined : moved;
				};
				const beforeDataField = anchor(
					previousDataAnchor,
					previous?.submitted.get(scope) ?? [],
					current.submitted.get(scope) ?? [],
				);
				const beforeControlField = anchor(
					previousControlAnchor,
					previous?.controls.get(scope) ?? [],
					current.controls.get(scope) ?? [],
				);
				if (
					onlyGroup &&
					position.selectedRowGroups === undefined &&
					beforeDataField === undefined &&
					beforeControlField === undefined
				)
					return [];
				if (
					beforeDataField === position.beforeDataField &&
					beforeControlField === position.beforeControlField
				)
					return [position];
				return [
					{
						...group,
						...(parent !== undefined && { parent }),
						defaultPosition,
						...(beforeDataField !== undefined && { beforeDataField }),
						...(beforeControlField !== undefined && { beforeControlField }),
					},
				];
			});
			if (
				next.length > 0 &&
				next.length === held.length &&
				next.every((position, index) => position === held[index])
			)
				continue;
			batch.beforeFormSettlement(draft as unknown as BlueprintDoc, form.uuid);
			if (next.length === 0) delete form.caseChangeGroups;
			else form.caseChangeGroups = next;
		}
	}
	// Keep the relative positions of surviving imported occurrences. The
	// shared order plan fits new rules around them when publishing or previewing.
	for (const mod of Object.values(draft.modules)) {
		const config = mod.caseListConfig;
		if (config?.tile?.alternatePropertyColumns) {
			const present = new Set(config.columns.map(({ uuid }) => uuid));
			const remaining = config.tile.alternatePropertyColumns.filter((uuid) =>
				present.has(uuid),
			);
			if (!config.tile.namedSlots || remaining.length === 0)
				delete config.tile.alternatePropertyColumns;
			else if (remaining.length !== config.tile.alternatePropertyColumns.length)
				config.tile.alternatePropertyColumns = remaining;
		}
		if (!config?.savedNamedTileSortRows) continue;
		const rules = new Set([
			...config.columns.flatMap((column) =>
				column.sort
					? [
							column.uuid,
							...(column.sort.savedFieldSort
								? [savedFieldSortId(column.uuid)]
								: []),
						]
					: [],
			),
			...(config.calculatedSorts ?? []).map((rule) => rule.uuid),
		]);
		const remaining = config.savedNamedTileSortRows.filter((uuid) =>
			rules.has(uuid),
		);
		if (!config.tile?.namedSlots || remaining.length < 2)
			delete config.savedNamedTileSortRows;
		else config.savedNamedTileSortRows = remaining;
	}
	batch.finish(draft as unknown as BlueprintDoc);
	// Translation overlays are dependent state of the final structural
	// endpoint, not an invariant any mid-batch reducer reads. Prune and collapse
	// once after the complete batch: initial localization may contain one entry
	// mutation per unit per target, so rebuilding the whole inventory after each
	// one would turn a linear commit into quadratic work.
	pruneOrphanTranslationEntries(draft);
	dematerializeEnglishOnlyLocalization(draft);
	normalizeBlueprintOwnRecords(draft as unknown as BlueprintDoc);
	/* Parent relations depend only on the five topology-changing families
	 * above. Scalar field/form/module edits, media, logic, catalogs, ordering
	 * outside the field tree, and localization all retain the exact index. */
	if (fieldTopologyChanged) {
		rebuildFieldParent(draft as unknown as BlueprintDoc);
	}
	dropUnneededCaseWriteMarks(draft, muts, onUntypedCaseWrite);
	devAssertReferenceIndexParity(draft as unknown as BlueprintDoc);
	return results;
}
