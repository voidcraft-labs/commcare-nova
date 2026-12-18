/**
 * Mutation dispatcher. Every way the doc can change flows through here.
 *
 * Sub-files (`app.ts`, `modules.ts`, `forms.ts`, `fields.ts`, ...) each
 * handle a related family of mutations. This top-level switch routes on
 * `kind` and delegates.
 *
 * `appliedBatch` and its resumable form `PendingReduction` share the
 * same reduction and cleanup. Both apply a batch to a settled document,
 * giving the settled document every reader of the batch's result reads (the
 * commit gate, the doc store, the server's commit, the agent's workspaces,
 * the reader, the diff's replays) and one `MutationResult` per mutation.
 */

import type { Draft } from "immer";
import {
	applyCasePropertyRenamePlan,
	applyReservedNameWrites,
	CasePropertyRenamePlanError,
	casePropertyRenameRelation,
} from "@/lib/doc/casePropertyRenames";
import { rebuildFieldParent } from "@/lib/doc/fieldParent";
import {
	applyLocalizationClosing,
	type LocalizationClosing,
	localizationClosing,
} from "@/lib/doc/localizationMaintenance";
import {
	openingWriteId,
	openingWritesOf,
} from "@/lib/doc/openingDayAssignment";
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
	type Uuid,
} from "@/lib/domain";
import {
	applyCaseWriteMarkFlips,
	type CaseWriteMarkFlip,
	caseWriteMarkPlan,
	openingDayField,
} from "@/lib/domain/caseWriteMark";
import { settledCopyOf, settledEditOf } from "@/lib/domain/settled";
import {
	formSubmissionLayout,
	submitsWithoutQuestion,
} from "@/lib/domain/submissionLayout";
import { guardTypeExpressionHasCheck } from "@/lib/domain/workerRecordTarget";
import { assertNever } from "@/lib/utils/assertNever";
import { normalizeBlueprintOwnRecords } from "../ownRecords";
import { applyAppMutation } from "./app";
import { applyAutomationMutation } from "./automations";
import { applyEntryPointMutation } from "./entryPoints";
import { applyFieldMutation, type FieldBatch } from "./fields";
import { applyFormMutation, MarkTargets } from "./forms";
import { noteFieldParent } from "./helpers";
import {
	applyColumnRun,
	applyModuleMutation,
	FirstMenuCaseBatch,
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
	draft: Draft<BlueprintDocShape>,
	mut: Mutation,
	fieldBatch: FieldBatch,
	marks?: MarkTargets,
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
			// The rename is the only mutation of its batch (`appliedBatch`),
			// so the document it plans from is the draft as it stands here. A
			// draft no write has reached stands at the value of the document
			// it was drawn from, whose answers are derived once and kept.
			const before = settledCopyOf(draft);
			const plan = casePropertyRenameRelation(before, mut);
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
			return applyFormMutation(draft, mut, marks);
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
			return applyFieldMutation(draft, mut, fieldBatch);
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
			assertNever(mut, "dispatchMutation");
	}
}

/** Internal: one mutation's application, with the bookkeeping the rest of
 * the batch reads: the parent hint of each field the batch placed. */
function applyOne(
	draft: Draft<BlueprintDocShape>,
	mut: Mutation,
	fieldBatch: FieldBatch,
	marks?: MarkTargets,
): MutationResult {
	const born =
		mut.kind === "addField" &&
		ownRecordValue(draft.fields, mut.field.uuid) === undefined;
	const result = dispatchMutation(draft, mut, fieldBatch, marks);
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

/** Question copy cannot change an opening day's source or its type. */
export function changesOnlyQuestionText(change: Mutation): boolean {
	return (
		change.kind === "updateField" &&
		Object.keys(change.patch).every(
			(key) => key === "label" || key === "hint" || key === "help",
		)
	);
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
 * mark. An old batch replays with document-only types, including its
 * implicit drops. The gate sees those drops and the Project columns. Its
 * additional decisions travel with the batch as ordinary write patches.
 *
 * The flips each form's marked writes take, read from `end`, the settled
 * end of the batch `muts` applied to `base`. Only a form that held a mark
 * before the batch, or one the batch edits or an undone rename gives a mark
 * back to (where a mark can arrive), can hold one after it; and only a marked
 * write can lose its mark. So a batch that leaves no marked write in such a
 * form reads nothing more.
 */
function caseWriteMarkClosing(
	base: BlueprintDoc,
	muts: readonly Mutation[],
	end: BlueprintDoc,
): ReadonlyMap<Uuid, readonly CaseWriteMarkFlip[]> {
	const candidates = new Set<Uuid>();
	const explicit = new Map<Uuid, Set<string>>();
	for (const [formUuid, form] of Object.entries(base.forms))
		if (holdsMarkedWrite(form)) candidates.add(formUuid as Uuid);
	for (const mut of muts)
		if (mut.kind === "updateForm" && mut.caseOperationPatch !== undefined) {
			candidates.add(mut.uuid);
			const change = mut.caseOperationPatch;
			if (
				change.operation === "update-write" &&
				change.patch.reservedName === true &&
				change.openingAssignmentDigest !== undefined
			) {
				const ids = explicit.get(mut.uuid) ?? new Set<string>();
				ids.add(openingWriteId(change.uuid, change.key));
				explicit.set(mut.uuid, ids);
			}
		} else if (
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
	for (const uuid of candidates)
		if (!holdsMarkedWrite(ownRecordValue(end.forms, uuid)))
			candidates.delete(uuid);
	if (candidates.size === 0) return new Map();
	const copyOnly = muts.length > 0 && muts.every(changesOnlyQuestionText);
	// Only a settled proposal proves a held mark can be dropped.
	return (
		caseWriteMarkPlan(end, candidates, () => false, {
			tables: copyOnly ? "preserveLookupMarks" : undefined,
			replayHidden(form, operation, write) {
				if (!muts.length) return false;
				const id = openingWriteId(operation, write);
				if (explicit.get(form)?.has(id)) return false;
				const prior = openingWritesOf(base.forms[form])?.get(id)?.write;
				// Only an existing mark could be cleared this way. The old
				// reader never gave one to a direct Hidden Value. Keep today's
				// check for those and for a whole write restored by Undo.
				return (
					prior?.reservedName === true &&
					openingDayField(base, prior)?.kind !== "hidden"
				);
			},
		}) ?? new Map()
	);
}

/** Whether `form` holds a write with the reading's mark. */
function holdsMarkedWrite(form: Form | undefined): boolean {
	return (form?.caseOperations ?? []).some((operation) =>
		(operation.writes ?? []).some((write) => write.reservedName !== undefined),
	);
}

function caseChangeGroupNeighbors(doc: BlueprintDocShape, form: Uuid) {
	const layout = formSubmissionLayout(doc, form);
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

export interface TargetGuard {
	(doc: Draft<BlueprintDocShape>, mutation: Mutation): void;
	/** Doesn't observe intermediate orders within one run of column moves. */
	readonly canGroupColumns?: true;
}

interface Reduction {
	readonly fieldBatch: FieldBatch;
	readonly firstMenuCase: FirstMenuCaseBatch;
	readonly results: MutationResult[];
}

/**
 * Step one of a batch (`appliedBatch`): everything the batch does to its
 * draft that reads the draft alone and asks no whole-app answer.
 *
 * When the batch changes field topology, the `fieldParent` reverse index is
 * rebuilt EXACTLY ONCE at the end, not per mutation. This collapses an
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
function reduceBatch(
	base: BlueprintDoc,
	draft: Draft<BlueprintDocShape>,
	muts: readonly Mutation[],
	check?: TargetGuard,
	previous?: Reduction,
): Reduction {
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
	const firstMenuCase = new FirstMenuCaseBatch(
		draft,
		muts,
		previous?.firstMenuCase,
	);
	normalizeBlueprintOwnRecords(draft);
	const fieldBatch: FieldBatch = {
		base,
		replaced: new Set(previous?.fieldBatch.replaced),
		admitting: check !== undefined,
	};
	const results: MutationResult[] = previous ? [...previous.results] : [];
	// A reducer may retain nested payload values in the candidate document.
	// Always reduce a detached copy so the candidate never aliases the admitted
	// command and never inherits its non-enumerable serialization protectors.
	// The authoritative batch itself remains frozen and byte-stable for its
	// accepted-row, event, stream, and tool-result consumers.
	const reductionMutations = structuredClone(muts) as Mutation[];
	let marks: MarkTargets | undefined;
	for (let i = 0; i < reductionMutations.length; i++) {
		const mut = reductionMutations[i];
		if (
			(mut.kind === "updateColumn" || mut.kind === "moveColumn") &&
			(!check || check.canGroupColumns)
		) {
			const count = applyColumnRun(draft, reductionMutations, i, check);
			if (count) {
				marks = undefined;
				for (let j = i; j < i + count; j++) {
					results.push(undefined);
					firstMenuCase.after(draft, reductionMutations[j]);
				}
				i += count - 1;
				continue;
			}
		}
		check?.(draft, mut);
		if (
			mut.kind === "updateForm" &&
			mut.caseOperationPatch?.operation === "update-write" &&
			mut.caseOperationPatch.openingAssignmentDigest !== undefined
		)
			marks ??= new MarkTargets();
		else marks = undefined;
		results.push(applyOne(draft, mut, fieldBatch, marks));
		firstMenuCase.after(draft, mut);
	}
	return { firstMenuCase, results, fieldBatch };
}

/** Cleanup always starts from the raw edits and reads the original batch
 * base for layout anchors, even after a private workspace resumes a prefix. */
function finishBatch(
	base: BlueprintDoc,
	draft: Draft<BlueprintDocShape>,
	muts: readonly Mutation[],
	{ firstMenuCase }: Reduction,
) {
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
	const layoutChanges =
		fieldTopologyChanged ||
		muts.some(
			(mutation) =>
				mutation.kind === "updateField" &&
				(Object.hasOwn(mutation.patch, "submissionPlacement") ||
					base.fields[mutation.uuid]?.kind !== mutation.targetKind),
		);
	const heldGroupNeighbors = new Map<
		Uuid,
		ReturnType<typeof caseChangeGroupNeighbors>
	>();
	if (layoutChanges)
		for (const form of Object.values(base.forms))
			if (form.caseChangeGroups)
				heldGroupNeighbors.set(
					form.uuid,
					caseChangeGroupNeighbors(base, form.uuid),
				);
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
	normalizeBlueprintOwnRecords(draft);
	/* Parent relations depend only on the five topology-changing families
	 * above. Scalar field/form/module edits, media, logic, catalogs, ordering
	 * outside the field tree, and localization all retain the exact index. */
	if (fieldTopologyChanged) {
		rebuildFieldParent(draft);
	}
}

/** A batch applied: the settled document it gives, and one result per
 *  mutation, `undefined` or the refusal of a mutation the stored shape
 *  cannot hold. */
export interface AppliedBatch {
	readonly doc: BlueprintDoc;
	readonly results: MutationResult[];
	/** Only the actual final drops qualify for a Project-aware recheck. */
	readonly implicitMarkDrops?: ReadonlyMap<Uuid, readonly CaseWriteMarkFlip[]>;
}

/** What the end of a batch changes that a whole-app answer of the end
 *  decides, as data read from the end. */
interface ClosingChanges {
	readonly localization: LocalizationClosing | undefined;
	readonly markFlips: ReadonlyMap<Uuid, readonly CaseWriteMarkFlip[]>;
}

/**
 * The closing changes of the batch `muts` applied to `base`, read from its
 * settled end `end`; nothing where it changes nothing.
 *
 * Translation overlays are dependent state of the final structural endpoint,
 * not an invariant any mid-batch reducer reads, so they are pruned once after
 * the complete batch: initial localization may contain one entry mutation per
 * unit per target, so rebuilding the whole inventory after each one would
 * turn a linear commit into quadratic work. The English-only collapse is
 * decided on the localization as the prune leaves it
 * (`localizationClosing`). Neither reads what the mark drop writes, nor it
 * what they write: the prune removes translation entries, which no write's
 * mark reads, and the mark drop changes marks, which no translation unit
 * reads. So all three are read from the one end.
 */
function closingChanges(
	base: BlueprintDoc,
	muts: readonly Mutation[],
	end: BlueprintDoc,
): ClosingChanges | undefined {
	const localization = localizationClosing(end);
	const markFlips = caseWriteMarkClosing(base, muts, end);
	return localization === undefined && markFlips.size === 0
		? undefined
		: { localization, markFlips };
}

/**
 * `doc` with the batch `mutations` applied, settled, and the batch's results.
 *
 * Named for what it gives, the batch applied, as `settledEditOf` is named for
 * the edit it gives; it is that edit for a batch, in two steps:
 *
 * 1. One `settledEditOf(doc, …)` runs everything the batch does that reads
 *    its draft alone (`reduceBatch`): the mutations and the bookkeeping at
 *    the batch's end that asks no whole-app answer. It gives a settled
 *    document, the batch's end.
 * 2. The closing changes a whole-app answer decides (translation entries no
 *    unit owns, the English-only collapse, write marks no longer needed) are
 *    read from that end as data, asking their answers of the end itself, and
 *    applied in a second `settledEditOf` only where there is something to
 *    apply. Where there is nothing, the result is the end, the very object,
 *    so every answer the closing changes asked is the result's own and the
 *    commit gate that judges it derives none of them again.
 *
 * The closing changes read no draft, and step one asks no whole-app answer
 * of its own; the reducers that plan from a settled copy of the draft as it
 * stands mid-batch (the case property rename, `rebaseSourceLanguage`,
 * `updateForm`'s entry change) are the exceptions.
 */
export function appliedBatch(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
	check?: TargetGuard,
): AppliedBatch {
	let results: MutationResult[] = [];
	const end = settledEditOf(doc, (draft) => {
		const reduced = reduceBatch(doc, draft, mutations, check);
		results = reduced.results;
		finishBatch(doc, draft, mutations, reduced);
	});
	return closeBatch(doc, mutations, end, results);
}

/** A private batch can grow after its closed result has been inspected.
 * Keep just its latest unclosed edits. Closing may prune translations,
 * adjust destinations and change placement anchors, none of which can
 * feed the next edit until the whole batch commits. */
export class PendingReduction {
	private constructor(
		readonly base: BlueprintDoc,
		readonly mutations: readonly Mutation[],
		private readonly raw: BlueprintDoc,
		private readonly reduced: Reduction,
	) {}

	static start(
		base: BlueprintDoc,
		mutations: readonly Mutation[],
		check?: TargetGuard,
	): PendingReduction {
		return PendingReduction.reduce(base, mutations, check);
	}

	append(
		mutations: readonly Mutation[],
		check?: TargetGuard,
	): PendingReduction {
		if (
			mutations.length < this.mutations.length ||
			this.mutations.some((mutation, i) => mutation !== mutations[i])
		)
			throw new Error(
				"The pending batch must extend its exact admitted prefix.",
			);
		return PendingReduction.reduce(this.base, mutations, check, this);
	}

	private static reduce(
		base: BlueprintDoc,
		mutations: readonly Mutation[],
		check?: TargetGuard,
		prefix?: PendingReduction,
	): PendingReduction {
		let reduced!: Reduction;
		const raw = settledEditOf(prefix?.raw ?? base, (draft) => {
			reduced = reduceBatch(
				base,
				draft,
				mutations.slice(prefix?.mutations.length ?? 0),
				check,
				prefix?.reduced,
			);
		});
		return new PendingReduction(base, mutations, raw, reduced);
	}

	close(): AppliedBatch {
		const end = settledEditOf(this.raw, (draft) =>
			finishBatch(this.base, draft, this.mutations, this.reduced),
		);
		return closeBatch(this.base, this.mutations, end, this.reduced.results);
	}
}

function closeBatch(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
	end: BlueprintDoc,
	results: MutationResult[],
): AppliedBatch {
	const closing = closingChanges(doc, mutations, end);
	if (closing === undefined) return { doc: end, results };
	return {
		...(closing.markFlips.size > 0 && { implicitMarkDrops: closing.markFlips }),
		doc: settledEditOf(end, (draft) => {
			if (closing.localization !== undefined)
				applyLocalizationClosing(draft, closing.localization);
			for (const [formUuid, flips] of closing.markFlips)
				applyCaseWriteMarkFlips(
					ownRecordValue(draft.forms, formUuid)?.caseOperations,
					flips,
				);
		}),
		results,
	};
}
