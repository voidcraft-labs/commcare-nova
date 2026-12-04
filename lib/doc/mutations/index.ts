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

import type { Draft } from "immer";
import {
	applyCasePropertyRenamePlan,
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
import { ownRecordValue, savedFieldSortId } from "@/lib/domain";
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
			applyFormMutation(draft, mut);
			reconcileFirstMenuCaseChange(draft, watch);
			return;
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
			applyFieldMutation(draft, mut);
			return;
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
 * Apply a single mutation to an Immer draft and return any metadata the
 * reducer produces. Every mutation returns `undefined`.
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
	const batch = new ReferenceIndexBatch();
	const above = new MenusAbove();
	for (const mut of reductionMutations) {
		results.push(applyOne(draft, mut, batch, above));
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
	devAssertReferenceIndexParity(draft as unknown as BlueprintDoc);
	return results;
}
