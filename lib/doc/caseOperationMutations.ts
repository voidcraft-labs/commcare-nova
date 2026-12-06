import {
	type BlueprintDoc,
	type CaseFacetOnlyIfChanged,
	type CaseOperation,
	type CaseOperationLink,
	type CaseOperationWrite,
	caseChangeGroupsAfterOperationMove,
	caseOperationSchema,
	caseWriteKeyOf,
	type Form,
	operationCaseType,
	orderedCaseOperations,
	type Uuid,
} from "@/lib/domain";
import {
	analyzeCaseOperationTargetOrder,
	caseOperationDependencyUuids,
	caseOperationWireOrderViolations,
} from "./caseOperationOrder";
import { formCasePlacementView } from "./casePlacements";
import { caseWriteIdOf } from "./caseWriteKeys";
import { mutationCommitVerdict } from "./commitVerdicts";
import { deepEqual } from "./deepEqual";
import { entryCaseCreationsLeftBy } from "./entryCaseCreationCascade";
import {
	LOOKUP_CONTEXT_UNAVAILABLE,
	type LookupValidationContext,
} from "./lookupReferences";
import {
	sequenceMovesTo,
	spliceAfter,
	spliceEntryAfter,
} from "./mutations/sequence";
import { caseOperationCatalogMutations } from "./scaffolds";
import type { Mutation } from "./types";
import { offeredChoiceRefusal } from "./userFacingErrors";

type UpdateFormMutation = Extract<Mutation, { kind: "updateForm" }>;
type CaseOperationPatch = NonNullable<UpdateFormMutation["caseOperationPatch"]>;
type OperationUpdate = Extract<CaseOperationPatch, { operation: "update" }>;
type StoredCaseOperation = Extract<
	NonNullable<UpdateFormMutation["caseOperationChange"]>,
	{ operation: "add" }
>["value"];
type WritePatch = Extract<
	CaseOperationPatch,
	{ operation: "update-write" }
>["patch"];
type LinkPatch = Extract<
	CaseOperationPatch,
	{ operation: "update-link" }
>["patch"];

const OPERATION_PATCH_KEYS = [
	"id",
	"action",
	"caseType",
	"typeExpression",
	"target",
	"condition",
	"closeCondition",
	"closeAfter",
	"modifiedAt",
	"modifiedBy",
	"forEach",
	"name",
	"nameOnlyIfChanged",
	"owner",
	"ownerCondition",
	"ownerAfterCreate",
	"ownerOnlyIfChanged",
	"rename",
	"renameCondition",
	"renameOnlyIfChanged",
	"retype",
	"retypeExpression",
	"retypeCondition",
] as const satisfies readonly (keyof CaseOperation)[];

/** An operation as a payload carries it: without its held placement, which
 *  only `holdPlacements` writes. */
function withoutPlacement(operation: CaseOperation): StoredCaseOperation {
	const { placement: _held, ...rest } = operation;
	return rest as StoredCaseOperation;
}

function clearable<T>(value: T | undefined): T | null {
	return value === undefined ? null : structuredClone(value);
}

function operationMutation(
	formUuid: Uuid,
	patch: CaseOperationPatch,
): UpdateFormMutation {
	return {
		kind: "updateForm",
		uuid: formUuid,
		patch: {},
		caseOperationPatch: patch,
	};
}

/** The patch of one facet flag (`CaseFacetOnlyIfChanged`): `true` sets it,
 *  `null` clears it. */
function flagPatch<K extends CaseFacetOnlyIfChanged>(
	key: K,
	before: CaseOperation,
	after: StoredCaseOperation,
): Partial<Record<K, true | null>> {
	const was = (before as { readonly [key: string]: unknown })[key] === true;
	const is = (after as { readonly [key: string]: unknown })[key] === true;
	if (was === is) return {};
	return { [key]: is ? true : null } as Partial<Record<K, true | null>>;
}

function scalarOperationUpdate(
	before: CaseOperation,
	after: StoredCaseOperation,
): OperationUpdate {
	const attribution = {
		...(!deepEqual(before.modifiedAt, after.modifiedAt)
			? { modifiedAt: clearable(after.modifiedAt) }
			: {}),
		...(!deepEqual(before.modifiedBy, after.modifiedBy)
			? { modifiedBy: clearable(after.modifiedBy) }
			: {}),
	};
	switch (after.action) {
		case "own": {
			// The own arm's case type, target, condition and repeat are the
			// form's; its id names its block and never changes. Only its name
			// and owner, and whether each is saved only when changed, are its
			// own slots.
			const patch = {
				...attribution,
				...(!deepEqual(before.name, after.name)
					? { name: clearable(after.name) }
					: {}),
				...flagPatch("nameOnlyIfChanged", before, after),
				...(!deepEqual(before.owner, after.owner)
					? { owner: clearable(after.owner) }
					: {}),
				...flagPatch("ownerOnlyIfChanged", before, after),
			};
			return {
				operation: "update",
				uuid: after.uuid,
				targetAction: "own",
				patch,
			};
		}
		case "create": {
			const patch = {
				...attribution,
				...(!deepEqual(before.id, after.id) ? { id: after.id } : {}),
				...(!deepEqual(before.caseType, after.caseType)
					? { caseType: after.caseType }
					: {}),
				...(!deepEqual(
					before.action === "create" ? before.typeCalculation : undefined,
					after.typeCalculation,
				)
					? { typeCalculation: clearable(after.typeCalculation) }
					: {}),
				...(!deepEqual(
					before.action === "create" ? before.typeChoice : undefined,
					after.typeChoice,
				)
					? { typeChoice: clearable(after.typeChoice) }
					: {}),
				...(!deepEqual(
					before.action === "create" ? before.typeExpression : undefined,
					after.typeExpression,
				)
					? { typeExpression: clearable(after.typeExpression) }
					: {}),
				...(!deepEqual(before.target, after.target)
					? { target: structuredClone(after.target) }
					: {}),
				...(!deepEqual(before.condition, after.condition)
					? { condition: clearable(after.condition) }
					: {}),
				...(!deepEqual(before.closeCondition, after.closeCondition)
					? { closeCondition: clearable(after.closeCondition) }
					: {}),
				...(!deepEqual(before.forEach, after.forEach)
					? { forEach: clearable(after.forEach) }
					: {}),
				...(!deepEqual(before.name, after.name)
					? { name: structuredClone(after.name) }
					: {}),
				...(before.nameOnlyIfChanged !== undefined
					? { nameOnlyIfChanged: null }
					: {}),
				...(!deepEqual(before.owner, after.owner)
					? { owner: clearable(after.owner) }
					: {}),
				...(!deepEqual(before.ownerCondition, after.ownerCondition)
					? { ownerCondition: clearable(after.ownerCondition) }
					: {}),
				...(!deepEqual(before.ownerAfterCreate, after.ownerAfterCreate)
					? { ownerAfterCreate: clearable(after.ownerAfterCreate) }
					: {}),
				...flagPatch("ownerOnlyIfChanged", before, after),
				...(!deepEqual(before.closeAfter, after.closeAfter)
					? { closeAfter: after.closeAfter ?? null }
					: {}),
				...(!deepEqual(before.rename, after.rename)
					? { rename: clearable(after.rename) }
					: {}),
				...(!deepEqual(before.renameCondition, after.renameCondition)
					? { renameCondition: clearable(after.renameCondition) }
					: {}),
				...(before.renameOnlyIfChanged !== undefined
					? { renameOnlyIfChanged: null }
					: {}),
				...(!deepEqual(before.retype, after.retype)
					? { retype: clearable(after.retype) }
					: {}),
				...(!deepEqual(before.retypeExpression, after.retypeExpression)
					? { retypeExpression: clearable(after.retypeExpression) }
					: {}),
				...(!deepEqual(before.retypeCondition, after.retypeCondition)
					? { retypeCondition: clearable(after.retypeCondition) }
					: {}),
			};
			return {
				operation: "update",
				uuid: after.uuid,
				targetAction: "create",
				patch,
			};
		}
		case "update": {
			const patch = {
				...attribution,
				...(!deepEqual(before.id, after.id) ? { id: after.id } : {}),
				...(!deepEqual(before.caseType, after.caseType)
					? { caseType: after.caseType }
					: {}),
				...(!deepEqual(before.target, after.target)
					? { target: structuredClone(after.target) }
					: {}),
				...(!deepEqual(before.condition, after.condition)
					? { condition: clearable(after.condition) }
					: {}),
				...(!deepEqual(before.closeCondition, after.closeCondition)
					? { closeCondition: clearable(after.closeCondition) }
					: {}),
				...(!deepEqual(before.forEach, after.forEach)
					? { forEach: clearable(after.forEach) }
					: {}),
				...(before.name !== undefined ? { name: null } : {}),
				...(before.nameOnlyIfChanged !== undefined
					? { nameOnlyIfChanged: null }
					: {}),
				...(!deepEqual(before.owner, after.owner)
					? { owner: clearable(after.owner) }
					: {}),
				...(!deepEqual(before.ownerCondition, after.ownerCondition)
					? { ownerCondition: clearable(after.ownerCondition) }
					: {}),
				...flagPatch("ownerOnlyIfChanged", before, after),
				...(!deepEqual(before.closeAfter, after.closeAfter)
					? { closeAfter: after.closeAfter ?? null }
					: {}),
				...(!deepEqual(before.rename, after.rename)
					? { rename: clearable(after.rename) }
					: {}),
				...(!deepEqual(before.renameCondition, after.renameCondition)
					? { renameCondition: clearable(after.renameCondition) }
					: {}),
				...flagPatch("renameOnlyIfChanged", before, after),
				...(!deepEqual(before.retype, after.retype)
					? { retype: clearable(after.retype) }
					: {}),
				...(!deepEqual(before.retypeExpression, after.retypeExpression)
					? { retypeExpression: clearable(after.retypeExpression) }
					: {}),
				...(!deepEqual(before.retypeCondition, after.retypeCondition)
					? { retypeCondition: clearable(after.retypeCondition) }
					: {}),
			};
			return {
				operation: "update",
				uuid: after.uuid,
				targetAction: "update",
				patch,
			};
		}
		case "close": {
			const patch = {
				...attribution,
				...(!deepEqual(before.id, after.id) ? { id: after.id } : {}),
				...(!deepEqual(before.caseType, after.caseType)
					? { caseType: after.caseType }
					: {}),
				...(!deepEqual(before.target, after.target)
					? { target: structuredClone(after.target) }
					: {}),
				...(!deepEqual(before.condition, after.condition)
					? { condition: clearable(after.condition) }
					: {}),
				...(!deepEqual(before.closeCondition, after.closeCondition)
					? { closeCondition: clearable(after.closeCondition) }
					: {}),
				...(!deepEqual(before.forEach, after.forEach)
					? { forEach: clearable(after.forEach) }
					: {}),
				...(before.name !== undefined ? { name: null } : {}),
				...(before.nameOnlyIfChanged !== undefined
					? { nameOnlyIfChanged: null }
					: {}),
				...(before.owner !== undefined ? { owner: null } : {}),
				...(before.ownerCondition !== undefined
					? { ownerCondition: null }
					: {}),
				...(before.ownerOnlyIfChanged !== undefined
					? { ownerOnlyIfChanged: null }
					: {}),
				...(before.rename !== undefined ? { rename: null } : {}),
				...(before.renameOnlyIfChanged !== undefined
					? { renameOnlyIfChanged: null }
					: {}),
				...(before.retype !== undefined ? { retype: null } : {}),
			};
			return {
				operation: "update",
				uuid: after.uuid,
				targetAction: "close",
				patch,
			};
		}
	}
}

/**
 * `after` is the whole placement — the operation this one now follows, or
 * `null` for first. An anchor cannot be shifted by a peer's insert, so there is
 * no rank for the authoritative writer to fence: the anchor must still exist
 * in the form's operation sequence or live admission rejects the move.
 */
function moveOperationMutation(
	formUuid: Uuid,
	uuid: Uuid,
	after: Uuid | null,
): UpdateFormMutation {
	return {
		kind: "updateForm",
		uuid: formUuid,
		patch: {},
		caseOperationPatch: { operation: "move", uuid, after },
	};
}

/**
 * Identity-keyed edits that turn one operation snapshot into another.
 *
 * The operation itself, each write (by its key), and each link (by
 * identifier) are independent merge units. Replaying a stale edit to one slot
 * on a document where a peer changed another therefore composes instead of
 * replacing the peer's whole operation.
 */

/** The keys the two sequences share, each in its own sequence's order. */
function commonOrder<T>(
	before: readonly T[] | undefined,
	after: readonly T[] | undefined,
	keyOf: (item: T) => string,
): { readonly a: string[]; readonly b: string[] } {
	const a = (before ?? []).map(keyOf);
	const b = (after ?? []).map(keyOf);
	const inA = new Set(a);
	const inB = new Set(b);
	return {
		a: a.filter((key) => inB.has(key)),
		b: b.filter((key) => inA.has(key)),
	};
}

/**
 * Reorder `rebased` to follow `desired` — but ONLY when the author actually
 * changed the order relative to the snapshot they were looking at.
 *
 * This is the same rule the rest of the rebase follows (intent is what
 * differs from `base`), applied to the sequence: an author who never touched
 * the order must not clobber a peer's reorder, and an author who did must not
 * have theirs silently dropped. The tool surface passes no snapshot, so
 * `base` IS `current` there and any order it states is intent.
 *
 * A member `desired` never mentioned — a peer's addition landing between the
 * snapshot and the dispatch — HOLDS ITS CURRENT INDEX. The author reordered
 * the members they could see, so their intent permutes exactly the slots those
 * members occupy and says nothing about anyone else's. Appending the stranger
 * instead would move a peer's insertion the author never touched, which is the
 * same clobber this function exists to prevent.
 */
function applyDesiredOrder<T>(
	rebased: T[],
	base: readonly T[] | undefined,
	desired: readonly T[] | undefined,
	keyOf: (item: T) => string,
): void {
	const { a, b } = commonOrder(base, desired, keyOf);
	if (!a.some((key, index) => key !== b[index])) return;
	const rank = new Map(
		(desired ?? []).map((item, index) => [keyOf(item), index]),
	);
	// The slots the author's intent is allowed to touch, and the members that
	// go back into them — sorted among themselves, leaving every other index
	// holding exactly what it held.
	const slots: number[] = [];
	const mentioned: T[] = [];
	for (const [index, item] of rebased.entries()) {
		if (!rank.has(keyOf(item))) continue;
		slots.push(index);
		mentioned.push(item);
	}
	mentioned.sort(
		(left, right) =>
			(rank.get(keyOf(left)) ?? 0) - (rank.get(keyOf(right)) ?? 0),
	);
	for (const [position, index] of slots.entries()) {
		rebased[index] = mentioned[position];
	}
}

export function caseOperationChangesForUpdate(
	formUuid: Uuid,
	before: CaseOperation,
	after: CaseOperation,
): Mutation[] {
	if (before.uuid !== after.uuid) return [];
	// The own arm is never another action, nor another action the own arm:
	// the form's type alone adds and removes it.
	if ((before.action === "own") !== (after.action === "own")) return [];
	const parsedAfter = caseOperationSchema.safeParse(after);
	if (!parsedAfter.success) return [];

	const mutations: Mutation[] = [];

	const scalarUpdate = scalarOperationUpdate(
		before,
		withoutPlacement(parsedAfter.data),
	);
	if (
		before.action !== parsedAfter.data.action ||
		Object.keys(scalarUpdate.patch).length > 0
	) {
		mutations.push(operationMutation(formUuid, scalarUpdate));
	}

	const beforeWrites = new Map(
		(before.writes ?? []).map((write) => [caseWriteIdOf(write), write]),
	);
	const afterWrites = new Map(
		(after.writes ?? []).map((write) => [caseWriteIdOf(write), write]),
	);
	const writeKeyAt = (index: number) => {
		const write = after.writes?.[index];
		return write === undefined ? undefined : caseWriteKeyOf(write);
	};
	for (const [id, write] of beforeWrites) {
		if (afterWrites.has(id)) continue;
		mutations.push(
			operationMutation(formUuid, {
				operation: "remove-write",
				uuid: before.uuid,
				key: caseWriteKeyOf(write),
			}),
		);
	}
	for (const [index, write] of (after.writes ?? []).entries()) {
		const prior = beforeWrites.get(caseWriteIdOf(write));
		if (prior === undefined) {
			const predecessor =
				index === 0
					? null
					: index === (after.writes?.length ?? 0) - 1
						? undefined
						: writeKeyAt(index - 1);
			mutations.push(
				operationMutation(formUuid, {
					operation: "add-write",
					uuid: before.uuid,
					value: structuredClone(write),
					...(predecessor === undefined ? {} : { after: predecessor }),
				}),
			);
			continue;
		}
		const writePatch: WritePatch = {};
		if (!deepEqual(prior.value, write.value)) {
			writePatch.value = structuredClone(write.value);
		}
		if (!deepEqual(prior.condition, write.condition)) {
			writePatch.condition = clearable(write.condition);
		}
		if (prior.onlyIfChanged !== write.onlyIfChanged) {
			writePatch.onlyIfChanged = write.onlyIfChanged ?? null;
		}
		if (prior.fromLinkedRecord !== write.fromLinkedRecord) {
			writePatch.fromLinkedRecord = write.fromLinkedRecord ?? null;
		}
		if (prior.nativeScalar !== write.nativeScalar) {
			writePatch.nativeScalar = write.nativeScalar ?? null;
		}
		if (prior.untypedAnswer !== write.untypedAnswer) {
			writePatch.untypedAnswer = write.untypedAnswer ?? null;
		}
		if (prior.requiresPresentAnswer !== write.requiresPresentAnswer) {
			writePatch.requiresPresentAnswer = write.requiresPresentAnswer ?? null;
		}
		if (Object.keys(writePatch).length > 0) {
			mutations.push(
				operationMutation(formUuid, {
					operation: "update-write",
					uuid: before.uuid,
					key: caseWriteKeyOf(write),
					patch: writePatch,
				}),
			);
		}
	}
	const desiredWriteOrder = (after.writes ?? []).map(caseWriteIdOf);
	let intermediateWriteOrder = (before.writes ?? [])
		.map(caseWriteIdOf)
		.filter((id) => afterWrites.has(id));
	for (const [index, write] of (after.writes ?? []).entries()) {
		const id = caseWriteIdOf(write);
		if (beforeWrites.has(id)) continue;
		const predecessorWrite =
			index === 0
				? null
				: index === (after.writes?.length ?? 0) - 1
					? undefined
					: after.writes?.[index - 1];
		intermediateWriteOrder = spliceAfter(
			intermediateWriteOrder,
			id,
			predecessorWrite === null || predecessorWrite === undefined
				? predecessorWrite
				: caseWriteIdOf(predecessorWrite),
		);
	}
	for (const move of sequenceMovesTo(
		intermediateWriteOrder,
		desiredWriteOrder,
	)) {
		const moved = afterWrites.get(move.uuid);
		if (moved === undefined) continue;
		const anchor =
			move.after === null ? undefined : afterWrites.get(move.after);
		mutations.push(
			operationMutation(formUuid, {
				operation: "move-write",
				uuid: before.uuid,
				key: caseWriteKeyOf(moved),
				after: anchor === undefined ? null : caseWriteKeyOf(anchor),
			}),
		);
	}

	const beforeLinks = new Map(
		(before.links ?? []).map((link) => [link.identifier, link]),
	);
	const afterLinks = new Map(
		(after.links ?? []).map((link) => [link.identifier, link]),
	);
	for (const [identifier] of beforeLinks) {
		if (afterLinks.has(identifier)) continue;
		mutations.push(
			operationMutation(formUuid, {
				operation: "remove-link",
				uuid: before.uuid,
				identifier,
			}),
		);
	}
	for (const [index, link] of (after.links ?? []).entries()) {
		const prior = beforeLinks.get(link.identifier);
		if (prior === undefined) {
			const predecessor =
				index === 0
					? null
					: index === (after.links?.length ?? 0) - 1
						? undefined
						: after.links?.[index - 1]?.identifier;
			mutations.push(
				operationMutation(formUuid, {
					operation: "add-link",
					uuid: before.uuid,
					value: structuredClone(link),
					...(predecessor === undefined ? {} : { after: predecessor }),
				}),
			);
			continue;
		}
		const linkPatch: LinkPatch = {};
		for (const key of [
			"targetType",
			"target",
			"relationship",
		] as const satisfies readonly (keyof LinkPatch)[]) {
			if (deepEqual(prior[key], link[key])) continue;
			linkPatch[key] = structuredClone(link[key]) as never;
		}
		if (Object.keys(linkPatch).length > 0) {
			mutations.push(
				operationMutation(formUuid, {
					operation: "update-link",
					uuid: before.uuid,
					identifier: link.identifier,
					patch: linkPatch,
				}),
			);
		}
	}
	const desiredLinkOrder = (after.links ?? []).map((link) => link.identifier);
	let intermediateLinkOrder = (before.links ?? [])
		.map((link) => link.identifier)
		.filter((identifier) => afterLinks.has(identifier));
	for (const [index, link] of (after.links ?? []).entries()) {
		if (beforeLinks.has(link.identifier)) continue;
		const predecessor =
			index === 0
				? null
				: index === (after.links?.length ?? 0) - 1
					? undefined
					: after.links?.[index - 1]?.identifier;
		intermediateLinkOrder = spliceAfter(
			intermediateLinkOrder,
			link.identifier,
			predecessor,
		);
	}
	for (const move of sequenceMovesTo(intermediateLinkOrder, desiredLinkOrder)) {
		mutations.push(
			operationMutation(formUuid, {
				operation: "move-link",
				uuid: before.uuid,
				identifier: move.uuid,
				after: move.after,
			}),
		);
	}

	return mutations;
}

/**
 * Which fact a `dependent-reference` refusal is about.
 *
 * Two different constraints refuse under that one reason, and a sentence
 * that is true of one is false of the other: a `reference` blocker holds
 * an `id-of` edge to this operation, while a `target-type` blocker would
 * be left acting on a case of a type an earlier change no longer
 * establishes. Only the planner can tell them apart — the `id-of` walk a
 * surface can do for itself cannot see the second kind at all — so the
 * cause travels with the refusal instead of being guessed downstream.
 */
export type CaseOperationDependencyKind = "reference" | "target-type";

export type CaseOperationMutationPlan =
	| { readonly ok: true; readonly mutations: readonly Mutation[] }
	| {
			readonly ok: false;
			readonly reason: "dependent-reference";
			readonly dependencyKind: CaseOperationDependencyKind;
			readonly dependentUuids: readonly Uuid[];
	  }
	| {
			readonly ok: false;
			readonly reason: "operation-not-found" | "execution-order";
			readonly dependentUuids: readonly Uuid[];
	  }
	| {
			readonly ok: false;
			/** `own-first`: a move of the form's own case, or of another change
			 *  above it. `own-case`: a removal of the form's own case. */
			readonly reason: "own-first" | "own-case";
			readonly message: string;
			readonly dependentUuids: readonly Uuid[];
	  };

/** The move refusal for the form's own case, whichever change moves. */
export const OWN_FIRST_MESSAGE = "This form's case is always the first change.";
/** The removal refusal for the form's own case. */
export const OWN_CASE_REMOVAL_MESSAGE =
	"This form's own case goes only with its form's type.";

export type CaseOperationEditVerdict =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: string };

const CASE_OPERATION_STALE_EDIT_REASON =
	"This case change changed while you were editing it. Review the latest version and try again.";

export type CaseOperationUpdatePlan =
	| { readonly ok: true; readonly mutations: readonly Mutation[] }
	| { readonly ok: false; readonly reason: string };

type RebasedOperationEdit =
	| { readonly ok: true; readonly operation: CaseOperation }
	| { readonly ok: false };

/**
 * Rebase one render-snapshot edit onto the operation currently in the store.
 *
 * The UI hands back a complete operation shape, but the user's intent is only
 * the slots that differ from the shape they saw. Applying that intent to the
 * fresh member preserves a peer's unrelated scalar/write/link edits. Missing
 * logical targets and same-key additions are conflicts: silently accepting
 * either would let the total reducer return `ok: true` for a no-op.
 */
function rebaseCaseOperationEdit(
	base: CaseOperation,
	desired: CaseOperation,
	current: CaseOperation,
): RebasedOperationEdit {
	if (
		base.uuid !== desired.uuid ||
		base.uuid !== current.uuid ||
		desired.uuid !== current.uuid
	) {
		return { ok: false };
	}

	const rebased = structuredClone(current);
	const target = rebased as unknown as Record<string, unknown>;
	for (const key of OPERATION_PATCH_KEYS) {
		if (deepEqual(base[key], desired[key])) continue;
		const value = desired[key];
		if (value === undefined) delete target[key];
		else target[key] = structuredClone(value);
	}

	const baseWrites = new Map(
		(base.writes ?? []).map((write) => [caseWriteIdOf(write), write]),
	);
	const desiredWrites = new Map(
		(desired.writes ?? []).map((write) => [caseWriteIdOf(write), write]),
	);
	const rebasedWrites: CaseOperationWrite[] = structuredClone(
		current.writes ?? [],
	);
	for (const id of baseWrites.keys()) {
		if (desiredWrites.has(id)) continue;
		const index = rebasedWrites.findIndex(
			(write) => caseWriteIdOf(write) === id,
		);
		if (index < 0) return { ok: false };
		rebasedWrites.splice(index, 1);
	}
	for (const [desiredIndex, write] of (desired.writes ?? []).entries()) {
		const id = caseWriteIdOf(write);
		const prior = baseWrites.get(id);
		const currentIndex = rebasedWrites.findIndex(
			(candidate) => caseWriteIdOf(candidate) === id,
		);
		if (prior === undefined) {
			if (currentIndex >= 0) return { ok: false };
			rebasedWrites.splice(
				Math.max(0, Math.min(desiredIndex, rebasedWrites.length)),
				0,
				structuredClone(write),
			);
			continue;
		}
		if (deepEqual(prior, write)) continue;
		if (currentIndex < 0) return { ok: false };
		const currentWrite = rebasedWrites[currentIndex];
		if (!deepEqual(prior.value, write.value)) {
			currentWrite.value = structuredClone(write.value);
		}
		if (!deepEqual(prior.condition, write.condition)) {
			if (write.condition === undefined) delete currentWrite.condition;
			else currentWrite.condition = structuredClone(write.condition);
		}
		if (prior.onlyIfChanged !== write.onlyIfChanged) {
			if (write.onlyIfChanged === undefined) delete currentWrite.onlyIfChanged;
			else currentWrite.onlyIfChanged = write.onlyIfChanged;
		}
	}
	applyDesiredOrder(rebasedWrites, base.writes, desired.writes, caseWriteIdOf);
	if (rebasedWrites.length === 0) delete rebased.writes;
	else rebased.writes = rebasedWrites;

	const baseLinks = new Map(
		(base.links ?? []).map((link) => [link.identifier, link]),
	);
	const desiredLinks = new Map(
		(desired.links ?? []).map((link) => [link.identifier, link]),
	);
	const rebasedLinks: CaseOperationLink[] = structuredClone(
		current.links ?? [],
	);
	for (const identifier of baseLinks.keys()) {
		if (desiredLinks.has(identifier)) continue;
		const index = rebasedLinks.findIndex(
			(link) => link.identifier === identifier,
		);
		if (index < 0) return { ok: false };
		rebasedLinks.splice(index, 1);
	}
	for (const [desiredIndex, link] of (desired.links ?? []).entries()) {
		const prior = baseLinks.get(link.identifier);
		const currentIndex = rebasedLinks.findIndex(
			(candidate) => candidate.identifier === link.identifier,
		);
		if (prior === undefined) {
			if (currentIndex >= 0) return { ok: false };
			rebasedLinks.splice(
				Math.max(0, Math.min(desiredIndex, rebasedLinks.length)),
				0,
				structuredClone(link),
			);
			continue;
		}
		if (deepEqual(prior, link)) continue;
		if (currentIndex < 0) return { ok: false };
		const currentLink = rebasedLinks[currentIndex];
		for (const key of ["targetType", "target", "relationship"] as const) {
			if (deepEqual(prior[key], link[key])) continue;
			currentLink[key] = structuredClone(link[key]) as never;
		}
		if (
			currentLink.target?.kind !== "expression" &&
			!(
				(currentLink.target?.kind === "session" ||
					currentLink.target?.kind === "worker-record") &&
				prior.target?.kind === currentLink.target.kind
			) &&
			(currentLink.target?.kind !== "op" ||
				!deepEqual(prior.target, currentLink.target))
		)
			delete currentLink.keepTargetId;
	}
	applyDesiredOrder(
		rebasedLinks,
		base.links,
		desired.links,
		(link) => link.identifier,
	);
	if (rebasedLinks.length === 0) delete rebased.links;
	else rebased.links = rebasedLinks;

	return { ok: true, operation: rebased };
}

/**
 * Plan a full-shape edit against the current doc while retaining the
 * render/tool snapshot that defines the caller's actual intent.
 *
 * Every operation uses the same canonical expression vocabulary. No operation
 * becomes read-only merely because one expression contains lookup-table logic.
 */
export function planCaseOperationUpdate(
	doc: BlueprintDoc,
	formUuid: Uuid,
	desired: CaseOperation,
	base?: CaseOperation,
): CaseOperationUpdatePlan {
	const current = doc.forms[formUuid]?.caseOperations?.find(
		(candidate) => candidate.uuid === desired.uuid,
	);
	if (current === undefined) {
		return {
			ok: false,
			reason: "This case change is no longer part of the form.",
		};
	}
	const intentBase = base ?? current;
	const normalizedDesired: CaseOperation =
		current.action === "create" &&
		desired.action === "create" &&
		current.ownerAfterCreate !== undefined &&
		desired.ownerAfterCreate !== undefined
			? {
					...desired,
					ownerAfterCreate: {
						...(current.ownerAfterCreate.nativeUpdate !== undefined && {
							nativeUpdate: current.ownerAfterCreate.nativeUpdate,
						}),
						...(current.ownerAfterCreate.keepOwnerTextAfterWrites && {
							keepOwnerTextAfterWrites:
								current.ownerAfterCreate.keepOwnerTextAfterWrites,
						}),
						...desired.ownerAfterCreate,
					},
				}
			: desired;
	if (deepEqual(intentBase, normalizedDesired)) {
		return { ok: true, mutations: [] };
	}
	const rebased = rebaseCaseOperationEdit(
		intentBase,
		normalizedDesired,
		current,
	);
	if (!rebased.ok) {
		return { ok: false, reason: CASE_OPERATION_STALE_EDIT_REASON };
	}
	return {
		ok: true,
		mutations: updateCaseOperationMutations(doc, formUuid, rebased.operation),
	};
}

const EDIT_VERDICT_CACHE = new WeakMap<
	BlueprintDoc,
	Map<string, CaseOperationEditVerdict>
>();

/**
 * The shared builder-choice oracle for one complete operation candidate.
 *
 * Pickers ask this before offering a case type/action/link choice; the actual
 * commit still runs through the same gate. Keeping the planner + commit verdict
 * here means React never re-derives target-type, execution-order, reserved-name,
 * or facet rules.
 *
 * Memoized per (doc reference, form uuid, candidate operation) — the
 * `validationContextFor` discipline. A menu asks this once per OFFERED choice,
 * so one open case-type picker runs a whole-document validation per case type,
 * and its surrounding component re-renders on every keystroke in the
 * create-new box. The candidate is the cache key because it is what varies
 * across those calls: a caller builds it by spreading the current operation, so
 * the same offered choice serializes identically every render, while any
 * committed batch mints a fresh doc reference and drops the whole map.
 *
 * Deliberately NOT applied to `caseOperationAddVerdict`: its callers mint a
 * fresh operation uuid per probe (`seedCaseOperation`), so every call would be
 * a miss and the map would only grow. That path stabilizes its callback at the
 * React layer instead.
 */
export function caseOperationEditVerdict(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	lookupContext: LookupValidationContext = LOOKUP_CONTEXT_UNAVAILABLE,
): CaseOperationEditVerdict {
	/* The context is part of the answer, so it is part of the key: the same
	 * operation verdicts differently once the Project's definitions arrive. */
	const cacheKey = `${formUuid}\u0000${lookupContextCacheKey(lookupContext)}\u0000${JSON.stringify(operation)}`;
	let perCandidate = EDIT_VERDICT_CACHE.get(doc);
	if (perCandidate === undefined) {
		perCandidate = new Map();
		EDIT_VERDICT_CACHE.set(doc, perCandidate);
	}
	const cached = perCandidate.get(cacheKey);
	if (cached !== undefined) return cached;
	const verdict = computeCaseOperationEditVerdict(
		doc,
		formUuid,
		operation,
		lookupContext,
	);
	perCandidate.set(cacheKey, verdict);
	return verdict;
}

/** Distinguishes an unavailable context from each available snapshot, so a
 *  cached "cannot check the lookup" verdict is never reused after the
 *  definitions load. */
function lookupContextCacheKey(context: LookupValidationContext): string {
	return context.kind === "available"
		? `${context.projectId}\u0000${context.projectRevision}`
		: "unavailable";
}

function computeCaseOperationEditVerdict(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	lookupContext: LookupValidationContext,
): CaseOperationEditVerdict {
	const exists =
		doc.forms[formUuid]?.caseOperations?.some(
			(candidate) => candidate.uuid === operation.uuid,
		) === true;
	if (!exists) {
		return {
			ok: false,
			reason: "This case change is no longer part of the form.",
		};
	}
	const plan = planCaseOperationUpdate(doc, formUuid, operation);
	if (!plan.ok) return plan;
	if (plan.mutations.length === 0) return { ok: true };
	const verdict = mutationCommitVerdict(
		doc,
		[...plan.mutations],
		lookupContext,
	);
	return verdict.ok
		? { ok: true }
		: {
				ok: false,
				reason: offeredChoiceRefusal(verdict.findings),
			};
}

/**
 * The shared builder-choice oracle for one complete operation insertion.
 *
 * Add controls use this before enabling an intent, then the actual dispatch
 * repeats the full commit gate against the invocation-time document. That
 * keeps a rolling session retype or another ordering constraint from turning
 * an enabled add action into an avoidable rejected commit.
 */
export function caseOperationAddVerdict(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	index?: number,
	lookupContext: LookupValidationContext = LOOKUP_CONTEXT_UNAVAILABLE,
): CaseOperationEditVerdict {
	const form = doc.forms[formUuid];
	if (form === undefined) {
		return {
			ok: false,
			reason: "This form is no longer part of the app.",
		};
	}
	if (
		(form.caseOperations ?? []).some(
			(candidate) => candidate.uuid === operation.uuid,
		)
	) {
		return {
			ok: false,
			reason:
				"This case change was added elsewhere first. Review the latest list and try again.",
		};
	}
	const verdict = mutationCommitVerdict(
		doc,
		addCaseOperationMutations(doc, formUuid, operation, index),
		lookupContext,
	);
	return verdict.ok
		? { ok: true }
		: {
				ok: false,
				reason: offeredChoiceRefusal(verdict.findings),
			};
}

export function addCaseOperationMutations(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	index?: number,
): Mutation[] {
	const form = doc.forms[formUuid];
	if (form === undefined) return [];
	const ordered = orderedCaseOperations(form);
	const at = index ?? ordered.length;
	const previous = at > 0 ? (ordered[at - 1]?.uuid ?? null) : null;
	return addCaseOperationAfterMutations(
		doc,
		formUuid,
		operation,
		at >= ordered.length ? undefined : previous,
	);
}

/**
 * Canonical identity placement for a new operation. `after` names the existing
 * operation the new one follows, `null` means first, and `undefined` appends.
 * The index-taking helper above is only the builder gesture adapter.
 */
export function addCaseOperationAfterMutations(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	after?: Uuid | null,
): Mutation[] {
	const form = doc.forms[formUuid];
	if (form === undefined) return [];
	const parsed = caseOperationSchema.safeParse(operation);
	if (!parsed.success) return [];
	const value = withoutPlacement(parsed.data);
	const targetTypes =
		value.target?.kind === "op" || value.target?.kind === "session"
			? analyzeCaseOperationTargetOrder(
					doc,
					formUuid,
					spliceEntryAfter(orderedCaseOperations(form), value, after),
				).directTargetTypes.get(value.uuid)
			: undefined;
	return [
		...caseOperationCatalogMutations(
			doc,
			value,
			operationCaseType(doc, formUuid, value),
			targetTypes,
		),
		{
			kind: "updateForm",
			uuid: formUuid,
			patch: {},
			caseOperationChange: { operation: "add", value },
		},
		// The own arm lands first; nothing places it.
		...(after === undefined || value.action === "own"
			? []
			: [moveOperationMutation(formUuid, operation.uuid, after)]),
	];
}

export function updateCaseOperationMutations(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
): Mutation[] {
	const form = doc.forms[formUuid];
	const existing = form?.caseOperations?.find(
		(candidate) => candidate.uuid === operation.uuid,
	);
	if (form === undefined || existing === undefined) return [];
	const value = { ...operation };
	if (
		value.action === "create" &&
		existing.action === "create" &&
		existing.typeChoice !== undefined
	) {
		if (value.caseType === existing.caseType)
			value.typeChoice ??= existing.typeChoice;
		else if (deepEqual(value.typeChoice, existing.typeChoice))
			delete value.typeChoice;
	}
	if (
		value.action === "create" &&
		existing.action === "create" &&
		existing.typeExpression !== undefined
	) {
		if (value.caseType === existing.caseType)
			value.typeExpression ??= existing.typeExpression;
		else if (deepEqual(value.typeExpression, existing.typeExpression))
			delete value.typeExpression;
	}
	if (
		value.action === "create" &&
		existing.action === "create" &&
		existing.typeCalculation !== undefined
	) {
		if (value.caseType === existing.caseType)
			value.typeCalculation ??= existing.typeCalculation;
		else if (deepEqual(value.typeCalculation, existing.typeCalculation))
			delete value.typeCalculation;
	}
	const targetTypes =
		value.target?.kind === "op" || value.target?.kind === "session"
			? analyzeCaseOperationTargetOrder(
					doc,
					formUuid,
					orderedCaseOperations(form).map((candidate) =>
						candidate.uuid === value.uuid ? value : candidate,
					),
				).directTargetTypes.get(value.uuid)
			: undefined;
	return [
		...caseOperationCatalogMutations(
			doc,
			value,
			operationCaseType(doc, formUuid, value),
			targetTypes,
		),
		...caseOperationChangesForUpdate(formUuid, existing, value),
	];
}

export type CaseOperationRemovalPlan =
	| CaseOperationMutationPlan
	| {
			readonly ok: false;
			readonly reason: "case-list-action";
			readonly message: string;
			readonly dependentUuids: readonly Uuid[];
	  };

export function removeCaseOperationMutation(
	doc: BlueprintDoc,
	formUuid: Uuid,
	uuid: Uuid,
): CaseOperationRemovalPlan {
	const form = doc.forms[formUuid];
	if (
		form === undefined ||
		!(form.caseOperations ?? []).some((op) => op.uuid === uuid)
	) {
		return { ok: false, reason: "operation-not-found", dependentUuids: [] };
	}
	if (
		(form.caseOperations ?? []).some(
			(operation) => operation.uuid === uuid && operation.action === "own",
		)
	) {
		return {
			ok: false,
			reason: "own-case",
			message: OWN_CASE_REMOVAL_MESSAGE,
			dependentUuids: [],
		};
	}
	const actionHost = doc.moduleOrder.find((moduleUuid) => {
		const slot = doc.modules[moduleUuid]?.caseListRegistrationForm;
		return (
			slot?.kind === "always" &&
			slot.formUuid === formUuid &&
			slot.target?.kind === "created-case" &&
			slot.target.operationUuid === uuid
		);
	});
	if (actionHost !== undefined) {
		const menu = doc.modules[actionHost]?.name ?? "";
		return {
			ok: false,
			reason: "case-list-action",
			message: `The case list in “${menu}” uses the record this change creates. You can choose another form on that list or stop offering this one before removing the change.`,
			dependentUuids: [],
		};
	}
	const dependentUuids = caseOperationDependents(form, uuid);
	if (dependentUuids.length > 0) {
		return {
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "reference",
			dependentUuids,
		};
	}
	const prospective: Form = {
		...form,
		caseOperations: (form.caseOperations ?? []).filter(
			(operation) => operation.uuid !== uuid,
		),
	};
	const typeDependents = introducedTargetTypeViolationUuids(
		doc,
		formUuid,
		form,
		prospective,
	);
	if (typeDependents.length > 0) {
		return {
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "target-type",
			dependentUuids: typeDependents,
		};
	}
	return {
		ok: true,
		mutations: [
			{
				kind: "updateForm",
				uuid: formUuid,
				patch: {},
				caseOperationChange: { operation: "remove", uuid },
			},
			...entryCaseCreationsLeftBy(form, prospective.caseOperations ?? []),
		],
	};
}

export function moveCaseOperationMutation(
	doc: BlueprintDoc,
	formUuid: Uuid,
	uuid: Uuid,
	index: number,
): CaseOperationMutationPlan {
	const form = doc.forms[formUuid];
	if (form === undefined) {
		return { ok: false, reason: "operation-not-found", dependentUuids: [] };
	}
	const ordered = orderedCaseOperations(form);
	const operation = ordered.find((candidate) => candidate.uuid === uuid);
	if (operation === undefined) {
		return { ok: false, reason: "operation-not-found", dependentUuids: [] };
	}
	const without = ordered.filter((candidate) => candidate.uuid !== uuid);
	const targetIndex = Math.max(0, Math.min(index, without.length));
	const currentIndex = ordered.findIndex(
		(candidate) => candidate.uuid === uuid,
	);
	// The own arm stays first: it cannot move, and nothing moves above it.
	if (
		operation.action === "own" ||
		(targetIndex === 0 && without[0]?.action === "own")
	) {
		return {
			ok: false,
			reason: "own-first",
			message: OWN_FIRST_MESSAGE,
			dependentUuids: [],
		};
	}
	if (targetIndex === currentIndex) {
		// An already-placed operation is a true no-op. Apart from pointless multiplayer
		// traffic, that would create an undo entry for a gesture that changed
		// nothing the author can observe.
		return { ok: true, mutations: [] };
	}
	// Where the operation lands: the uuid it will follow in the new sequence.
	const after =
		targetIndex > 0 ? (without[targetIndex - 1]?.uuid ?? null) : null;
	// The verdicts below must see the ACTUAL landing, so the prospective form is
	// the reordered sequence itself — splicing the array reaches every rank, and
	// no sibling has to move to make room.
	const landed = [...without];
	landed.splice(targetIndex, 0, ordered[currentIndex]);
	const prospective: Form = {
		...form,
		caseOperations: landed,
		caseChangeGroups: caseChangeGroupsAfterOperationMove(form, landed),
	};
	const broken = dependencyOrderViolations(prospective);
	if (broken.length > 0) {
		return {
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "reference",
			dependentUuids: broken,
		};
	}
	const typeDependents = introducedTargetTypeViolationUuids(
		doc,
		formUuid,
		form,
		prospective,
	);
	if (typeDependents.length > 0) {
		return {
			ok: false,
			reason: "dependent-reference",
			dependencyKind: "target-type",
			dependentUuids: typeDependents,
		};
	}
	const wireOrderBroken = caseOperationWireOrderViolations(
		{ ...doc, forms: { ...doc.forms, [formUuid]: prospective } },
		formUuid,
		[...orderedCaseOperations(prospective)],
	);
	if (wireOrderBroken.length > 0) {
		return {
			ok: false,
			reason: "execution-order",
			dependentUuids: wireOrderBroken,
		};
	}
	return {
		ok: true,
		mutations: [moveOperationMutation(formUuid, uuid, after)],
	};
}

/**
 * Canonical identity placement for an existing operation. External authoring
 * surfaces use this UUID anchor; the builder's rendered-index gesture uses
 * `moveCaseOperationMutation` as its local adapter.
 */
export function moveCaseOperationAfterMutation(
	doc: BlueprintDoc,
	formUuid: Uuid,
	uuid: Uuid,
	after: Uuid | null,
): CaseOperationMutationPlan {
	const form = doc.forms[formUuid];
	if (form === undefined) {
		return { ok: false, reason: "operation-not-found", dependentUuids: [] };
	}
	const ordered = orderedCaseOperations(form);
	if (!ordered.some((candidate) => candidate.uuid === uuid)) {
		return { ok: false, reason: "operation-not-found", dependentUuids: [] };
	}
	const without = ordered.filter((candidate) => candidate.uuid !== uuid);
	const targetIndex =
		after === null
			? 0
			: without.findIndex((candidate) => candidate.uuid === after) + 1;
	if (after !== null && targetIndex === 0) {
		return { ok: false, reason: "operation-not-found", dependentUuids: [] };
	}
	return moveCaseOperationMutation(doc, formUuid, uuid, targetIndex);
}

/**
 * The BEFORE half of the introduced-violation diff, memoized per
 * (doc reference, form reference) — the `validationContextFor`
 * discipline this package already follows.
 *
 * `caseOperationMoveVerdicts` asks the move planner about every
 * destination at once, and each call re-derived this identical answer
 * from the same unmodified form: an N-operation form ran the whole-form
 * target-type analysis N times for one unchanging result, on every
 * render that opens a reorder handle. Both keys are immer products, so
 * any real change to either mints a new reference and misses the cache.
 */
const BEFORE_TARGET_TYPE_KEYS = new WeakMap<
	BlueprintDoc,
	WeakMap<Form, ReadonlySet<string>>
>();

/** A prospective mutation and the emitted form must classify native indexes
 * using the same placements, including those the planner derives for a change. */
function targetTypeViolations(doc: BlueprintDoc, formUuid: Uuid, form: Form) {
	const candidate =
		doc.forms[formUuid] === form
			? doc
			: { ...doc, forms: { ...doc.forms, [formUuid]: form } };
	const placements = new Map(
		formCasePlacementView(candidate, formUuid).operations.map(
			({ operationUuid, entry }) => [operationUuid, entry],
		),
	);
	return analyzeCaseOperationTargetOrder(
		candidate,
		formUuid,
		orderedCaseOperations(form),
		placements,
	).violations;
}

function beforeTargetTypeViolationKeys(
	doc: BlueprintDoc,
	formUuid: Uuid,
	before: Form,
): ReadonlySet<string> {
	let perForm = BEFORE_TARGET_TYPE_KEYS.get(doc);
	if (perForm === undefined) {
		perForm = new WeakMap();
		BEFORE_TARGET_TYPE_KEYS.set(doc, perForm);
	}
	const cached = perForm.get(before);
	if (cached !== undefined) return cached;
	const keys = new Set(
		targetTypeViolations(doc, formUuid, before).map(targetTypeViolationKey),
	);
	perForm.set(before, keys);
	return keys;
}

function introducedTargetTypeViolationUuids(
	doc: BlueprintDoc,
	formUuid: Uuid,
	before: Form,
	after: Form,
): Uuid[] {
	const beforeKeys = beforeTargetTypeViolationKeys(doc, formUuid, before);
	return [
		...new Set(
			targetTypeViolations(doc, formUuid, after)
				.filter(
					(violation) => !beforeKeys.has(targetTypeViolationKey(violation)),
				)
				.map((violation) => violation.operationUuid),
		),
	];
}

function targetTypeViolationKey(violation: {
	readonly operationUuid: Uuid;
	readonly slot: string;
	readonly expectedType: string;
	readonly actualType: string;
	readonly kind: string;
}): string {
	return `${violation.operationUuid}:${violation.slot}:${violation.expectedType}:${violation.actualType}:${violation.kind}`;
}

export function caseOperationDependents(form: Form, uuid: Uuid): Uuid[] {
	return orderedCaseOperations(form)
		.filter((operation) => operation.uuid !== uuid)
		.filter((operation) => caseOperationDependencyUuids(operation).has(uuid))
		.map((operation) => operation.uuid);
}

function dependencyOrderViolations(form: Form): Uuid[] {
	const seen = new Set<Uuid>();
	const broken = new Set<Uuid>();
	for (const operation of orderedCaseOperations(form)) {
		for (const dependency of caseOperationDependencyUuids(operation)) {
			if (!seen.has(dependency)) broken.add(operation.uuid);
		}
		// A registration's own arm creates the case others name as its `op`.
		if (operation.action === "create" || operation.action === "own")
			seen.add(operation.uuid);
	}
	return [...broken];
}
