/**
 * The oracle of `appliedBatchEquivalence.test.ts`: the batch reducer as it
 * stood before `appliedBatch` (`lib/doc/mutations/index.ts`), copied whole,
 * with the translation prune and English-only collapse it called. It applies
 * a batch inside the caller's recipe and runs the closing passes on the
 * draft, reading one settled copy of the batch's end. Nothing but that test
 * imports it.
 */
import { type Draft, isDraft, original } from "immer";
import {
	applyCasePropertyRenamePlan,
	applyReservedNameWrites,
	CasePropertyRenamePlanError,
	planCasePropertyRenames,
} from "@/lib/doc/casePropertyRenames";
import { rebuildFieldParent } from "@/lib/doc/fieldParent";
import { applyAppMutation } from "@/lib/doc/mutations/app";
import { applyAutomationMutation } from "@/lib/doc/mutations/automations";
import { applyEntryPointMutation } from "@/lib/doc/mutations/entryPoints";
import { applyFieldMutation } from "@/lib/doc/mutations/fields";
import { applyFormMutation } from "@/lib/doc/mutations/forms";
import { noteFieldParent } from "@/lib/doc/mutations/helpers";
import {
	applyModuleMutation,
	FirstMenuCaseBatch,
} from "@/lib/doc/mutations/modules";
import { applyOrganizationMutation } from "@/lib/doc/mutations/organization";
import { applyHoldPlacements } from "@/lib/doc/mutations/placements";
import { applyUserMutation } from "@/lib/doc/mutations/users";
import { normalizeBlueprintOwnRecords } from "@/lib/doc/ownRecords";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	Mutation,
	MutationResult,
} from "@/lib/doc/types";
import {
	type Form,
	ownRecordValue,
	savedFieldSortId,
	snapshotTranslationUnits,
	type Uuid,
} from "@/lib/domain";
import {
	applyCaseWriteMarkFlips,
	caseWriteMarkFlips,
} from "@/lib/domain/caseWriteMark";
import {
	isEnglishOnlyLocalization,
	translationSourceFingerprintsEqual,
} from "@/lib/domain/localization";
import { settledCopyOf } from "@/lib/domain/settled";
import {
	submissionLayout,
	submitsWithoutQuestion,
} from "@/lib/domain/submissionLayout";
import { guardTypeExpressionHasCheck } from "@/lib/domain/workerRecordTarget";
import { assertNever } from "@/lib/utils/assertNever";

/** The document `draft` was drawn from, or the document itself where the
 * batch is applied to one that is no draft, read before its first write: the
 * document a batch begins with wherever one batch is applied to one draft. */
function batchBase(draft: Draft<BlueprintDocShape>): BlueprintDocShape {
	return isDraft(draft) ? (original(draft) ?? draft) : draft;
}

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
	draft: Draft<BlueprintDocShape>,
	mut: Mutation,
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
			// The rename is the only mutation of its batch (`applyMutations`),
			// so the document it plans from is the draft as it stands here. A
			// draft no write has reached stands at the value of the document
			// it was drawn from, whose answers are derived once and kept.
			const before = settledCopyOf(draft);
			const plan = planCasePropertyRenames(before, mut);
			if (!plan.ok) throw new CasePropertyRenamePlanError(plan.issue);
			applyCasePropertyRenamePlan(draft, plan.plan, before);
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
		case "setCaseListMenuItem":
			applyModuleMutation(draft, mut);
			return;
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
		case "setFormMedia":
			return applyFormMutation(draft, mut);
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

/** Internal: one mutation's application, with the bookkeeping the rest of
 * the batch reads: the parent hint of each field the batch placed. */
function applyOne(
	draft: Draft<BlueprintDocShape>,
	mut: Mutation,
): MutationResult {
	const born =
		mut.kind === "addField" &&
		ownRecordValue(draft.fields, mut.field.uuid) === undefined;
	const result = dispatchMutation(draft, mut);
	/* A field this batch placed is found through its hint for the rest of the
	 * batch, rather than by a scan of every membership array. */
	if (born) noteFieldParent(draft, mut.field.uuid, mut.parentUuid);
	else if (mut.kind === "moveField")
		noteFieldParent(draft, mut.uuid, mut.toParentUuid);
	return result;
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
	draft: Draft<BlueprintDocShape>,
	muts: readonly Mutation[],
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
 * mark. The reducer holds no Project's data tables, so a write whose verdict
 * rests on a column's type keeps the mark it has: the gate, which types the
 * column, never finds a mark it needs gone.
 */
function dropUnneededCaseWriteMarks(
	draft: Draft<BlueprintDocShape>,
	muts: readonly Mutation[],
	batchEnd: () => BlueprintDoc,
): void {
	// Only a form that held a mark before the batch, or one the batch edits
	// or an undone rename gives a mark back to (where a mark can arrive), can
	// hold one after it; and only a marked write can lose its mark. So a batch
	// that leaves no marked write in such a form reads nothing more, and takes
	// no copy of its end.
	const before = batchBase(draft);
	const candidates = new Set<Uuid>();
	for (const [formUuid, form] of Object.entries(before.forms))
		if (holdsMarkedWrite(form)) candidates.add(formUuid as Uuid);
	for (const mut of muts)
		if (mut.kind === "updateForm" && mut.caseOperationPatch !== undefined)
			candidates.add(mut.uuid);
		else if (mut.kind === "addForm") candidates.add(mut.form.uuid);
		else if (mut.kind === "renameCaseProperties")
			for (const entry of mut.reservedNameWrites ?? [])
				candidates.add(entry.formUuid);
	for (const formUuid of candidates)
		if (!holdsMarkedWrite(ownRecordValue(draft.forms, formUuid)))
			candidates.delete(formUuid);
	if (candidates.size === 0) return;
	const doc = batchEnd();
	for (const formUuid of candidates) {
		const flips = caseWriteMarkFlips(doc, formUuid, () => false);
		if (flips.length > 0)
			applyCaseWriteMarkFlips(
				ownRecordValue(draft.forms, formUuid)?.caseOperations,
				flips,
			);
	}
}

/** Whether `form` holds a write with the reading's mark. */
function holdsMarkedWrite(form: Form | undefined): boolean {
	return (form?.caseOperations ?? []).some((operation) =>
		(operation.writes ?? []).some((write) => write.reservedName === true),
	);
}

function caseChangeGroupNeighbors(doc: BlueprintDocShape, form: Uuid) {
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
 * Nothing here reads or writes the reference index: it is an answer of the
 * document (`lib/doc/referenceIndex.ts`), asked of the batch's result by
 * whoever needs it.
 */
export function applyMutationsOracle(
	draft: Draft<BlueprintDocShape>,
	muts: readonly Mutation[],
): MutationResult[] {
	if (
		muts.length > 1 &&
		muts.some((mutation) => mutation.kind === "renameCaseProperties")
	)
		throw new Error(
			`A case-property rename was applied beside ${muts.length - 1} other mutation${muts.length === 2 ? "" : "s"} in one batch. A rename plans every rewrite from the document its batch begins with, so it must be the only mutation of its batch: apply it in a batch of its own, before or after the others.`,
		);
	// Whether every form listed from a menu above opens one chosen case, as
	// the batch finds it: the batch's end carries each form that reads it
	// across what the batch did to it.
	const firstMenuCase = new FirstMenuCaseBatch(draft, muts);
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
	normalizeBlueprintOwnRecords(draft);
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
	for (const mut of reductionMutations) {
		results.push(applyOne(draft, mut));
		firstMenuCase.after(draft, mut);
	}
	firstMenuCase.end(draft);
	dropUncheckedGuardTypeExpressions(draft, muts);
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
	// Translation overlays are dependent state of the final structural
	// endpoint, not an invariant any mid-batch reducer reads. Prune and collapse
	// once after the complete batch: initial localization may contain one entry
	// mutation per unit per target, so rebuilding the whole inventory after each
	// one would turn a linear commit into quadratic work.
	normalizeBlueprintOwnRecords(draft);
	/* Parent relations depend only on the five topology-changing families
	 * above. Scalar field/form/module edits, media, logic, catalogs, ordering
	 * outside the field tree, and localization all retain the exact index. */
	if (fieldTopologyChanged) {
		rebuildFieldParent(draft);
	}
	// The two closing passes read the batch's end as one settled copy, taken
	// by the first pass that has something to do. Neither changes what the
	// other reads: the prune removes translation entries, which no write's
	// mark reads, and the mark drop changes marks, which no translation unit
	// reads. The localization root dropped between them is a second spelling
	// of English only, and no write's mark reads it either.
	let end: BlueprintDoc | undefined;
	const batchEnd = () => {
		end ??= settledCopyOf(draft);
		return end;
	};
	pruneOrphanTranslationEntries(draft, batchEnd);
	dematerializeEnglishOnlyLocalization(draft);
	dropUnneededCaseWriteMarks(draft, muts, batchEnd);
	return results;
}

/**
 * Translation entries are owned by a deterministic unit in the current
 * Blueprint. Removing that owner (or changing a semantic keyed item into a
 * different unit) removes its dependent overlays in the same command, just as
 * removing a form removes its fields. Source text edits keep the same unit and
 * therefore retain the old entry as an explicit out-of-date value.
 *
 * A Search screen title turned off in the source holds a unit with a blank
 * source, which every language shows as no title unless it gives itself one
 * (a translation of the blank). An entry taken from the title the source
 * had before translates nothing the unit now holds, and nothing can bring it
 * up to date (there is no source to translate), so turning the title off
 * removes it, as removing the title removed its unit.
 *
 * The units are read from `batchEnd`, one settled copy of the batch's end
 * that the batch's other closing pass shares.
 */
function pruneOrphanTranslationEntries(
	draft: Draft<BlueprintDocShape>,
	batchEnd: () => BlueprintDoc,
): void {
	if (draft.localization === undefined) return;
	const held = [
		...Object.values(draft.localization.translations),
		draft.localization.generatedSourceWording,
	];
	// A document that holds no entry has none to remove, and reads no unit.
	if (held.some((translations) => Object.keys(translations ?? {}).length > 0)) {
		const units = snapshotTranslationUnits(batchEnd());
		for (const translations of held) {
			if (!translations) continue;
			for (const [unitId, entry] of Object.entries(translations)) {
				const unit = units.get(unitId);
				if (
					unit === undefined ||
					(translations !== draft.localization.generatedSourceWording &&
						unit.role === "search-screen-title" &&
						unit.source === "" &&
						!translationSourceFingerprintsEqual(
							entry.sourceFingerprint,
							unit.sourceFingerprint,
						))
				)
					delete translations[unitId];
			}
		}
	}
	if (!Object.keys(draft.localization.generatedSourceWording ?? {}).length)
		delete draft.localization.generatedSourceWording;
}

/**
 * An absent root is the canonical spelling of the exact English-only state,
 * so a batch that ends there deletes the materialized shell instead of
 * persisting a second spelling of the same document.
 */
function dematerializeEnglishOnlyLocalization(
	draft: Draft<BlueprintDocShape>,
): void {
	if (isEnglishOnlyLocalization(draft.localization)) {
		delete draft.localization;
	}
}
