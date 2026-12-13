import type {
	BlueprintDoc,
	CaseOperationWrite,
	CaseWriteKey,
	Uuid,
} from "@/lib/domain";
import { slotContext } from "@/lib/domain/expression/context";
import { scalarDataType, typeOf } from "@/lib/domain/expression/typeChecker";
import {
	walkExpressionNodes,
	walkExpressionTerms,
} from "@/lib/domain/expression/walk";
import { caseWriteKeyOf, sameCaseWriteKey } from "@/lib/domain/forms";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";
import { deepEqual } from "./deepEqual";
import type { Mutation } from "./types";

export function caseWriteAt(
	doc: BlueprintDoc,
	form: Uuid,
	operation: Uuid,
	key: CaseWriteKey,
) {
	return doc.forms[form]?.caseOperations
		?.find((op) => op.uuid === operation)
		?.writes?.find((write) => sameCaseWriteKey(write, key));
}

/** Only a lookup in the write's own value can receive this restoration. */
export function markedLookupOpeningDay(write: CaseOperationWrite): boolean {
	if (!write.reservedName || write.property !== CASE_OPENED_DAY_PROPERTY)
		return false;
	let readsTable = false;
	walkExpressionNodes(write.value, (node) => {
		if (node.kind === "table-lookup" || node.kind === "table-rows")
			readsTable = true;
	});
	return readsTable;
}

export function writeUpdateIn(
	batch: readonly Mutation[],
	form: Uuid,
	operation: Uuid,
	key: CaseWriteKey,
) {
	for (const mutation of batch) {
		if (mutation.kind !== "updateForm" || mutation.uuid !== form) continue;
		const update = mutation.caseOperationPatch;
		if (
			update?.operation === "update-write" &&
			update.uuid === operation &&
			sameCaseWriteKey(update.key, key)
		)
			return update;
	}
}

/** A lookup may only be the condition in a formula. Its branches still
 * depend on the document, even when the expression itself never changes.
 * Resolve those inputs in the write's own scope. No Project rows or
 * definitions belong to an undo entry. */
export function openingDayInputTypes(
	doc: BlueprintDoc,
	form: Uuid,
	operation: Uuid,
	write: CaseOperationWrite,
) {
	const inputs: (string | null)[] = [];
	const context = slotContext(
		doc,
		{
			entity: "form",
			uuid: form,
			slot: "case_operation_write_value",
			member: {
				operationUuid: operation,
				property: write.property,
				...(write.via && { via: write.via }),
			},
		},
		new Map(),
	);
	if (context)
		walkExpressionTerms(write.value, (term) => {
			inputs.push(
				scalarDataType(typeOf({ kind: "term", term }, context)?.data) ?? null,
			);
		});
	return inputs;
}

/**
 * A historical write can still hold its mark even when today's Project
 * definitions make it redundant. An inverse must restore that exact pair,
 * including when the forward edit changed the value but kept the mark.
 * Only the undo planner has both endpoints of the recorded edit.
 */
export function restoreOpeningDays(
	from: BlueprintDoc,
	to: BlueprintDoc,
	inverse: Mutation[],
): void {
	for (const form of Object.values(to.forms)) {
		for (const operation of form.caseOperations ?? []) {
			for (const write of operation.writes ?? []) {
				if (!markedLookupOpeningDay(write)) continue;
				const prior = caseWriteAt(from, form.uuid, operation.uuid, write);
				const inputTypes = openingDayInputTypes(
					to,
					form.uuid,
					operation.uuid,
					write,
				);
				if (
					prior?.reservedName &&
					deepEqual(prior.value, write.value) &&
					deepEqual(
						inputTypes,
						openingDayInputTypes(from, form.uuid, operation.uuid, prior),
					)
				)
					continue;
				const update = writeUpdateIn(inverse, form.uuid, operation.uuid, write);
				const previous = prior
					? {
							value: structuredClone(prior.value),
							...(prior.reservedName && { reservedName: true as const }),
						}
					: null;
				const restoreOpeningDayAgainst = { previous, inputTypes };
				const patch = {
					value: structuredClone(write.value),
					reservedName: true as const,
				};
				if (update) {
					update.patch = { ...update.patch, ...patch };
					update.restoreOpeningDayAgainst = restoreOpeningDayAgainst;
					continue;
				}
				// A restored form, operation or write arrives whole. Give it
				// the same keyed restoration as a surviving write.
				inverse.push({
					kind: "updateForm",
					uuid: form.uuid,
					patch: {},
					caseOperationPatch: {
						operation: "update-write",
						uuid: operation.uuid,
						key: structuredClone(caseWriteKeyOf(write)),
						patch,
						restoreOpeningDayAgainst,
					},
				});
			}
		}
	}
}

/** A placement retry joins queued steps into a new edit. An inverse in
 * the middle of two writes to the same key names an intermediate value
 * which is neither endpoint of that edit. Keep the writes themselves and
 * let the gate settle their combined effect. Independent inverses still
 * have to match the saved document. */
export function joinedOpeningDayWrites(batch: Mutation[]): Mutation[] {
	if (
		!batch.some(
			(m) =>
				m.kind === "updateForm" &&
				m.caseOperationPatch?.operation === "update-write" &&
				m.caseOperationPatch.restoreOpeningDayAgainst !== undefined,
		)
	)
		return batch;
	return batch.map((mutation) => {
		if (mutation.kind !== "updateForm") return mutation;
		const update = mutation.caseOperationPatch;
		if (
			update?.operation !== "update-write" ||
			!update.restoreOpeningDayAgainst
		)
			return mutation;
		const touched = batch.some((other) => {
			if (
				other === mutation ||
				other.kind !== "updateForm" ||
				other.uuid !== mutation.uuid
			)
				return false;
			const change = other.caseOperationChange;
			if (change?.operation === "remove" && change.uuid === update.uuid)
				return true;
			const patch = other.caseOperationPatch;
			if (patch?.uuid !== update.uuid) return false;
			return (
				(patch.operation === "remove-write" ||
					(patch.operation === "update-write" &&
						(patch.patch.reservedName !== undefined ||
							patch.patch.value !== undefined))) &&
				sameCaseWriteKey(patch.key, update.key)
			);
		});
		if (!touched) return mutation;
		const { restoreOpeningDayAgainst: _guard, ...patch } = update;
		return { ...mutation, caseOperationPatch: patch };
	});
}

/** Check the two endpoints, including the final value after the entire batch. */
export function staleOpeningDayRestore(
	before: BlueprintDoc,
	after: BlueprintDoc,
	mutation: Extract<Mutation, { kind: "updateForm" }>,
): boolean {
	const update = mutation.caseOperationPatch;
	if (
		update?.operation !== "update-write" ||
		update.restoreOpeningDayAgainst === undefined
	)
		return false;
	const expected = update.restoreOpeningDayAgainst.previous;
	const current = caseWriteAt(before, mutation.uuid, update.uuid, update.key);
	const restored = caseWriteAt(after, mutation.uuid, update.uuid, update.key);
	return (
		update.patch.reservedName !== true ||
		!restored ||
		// Rechecking the admitted batch can see a following clear when
		// another editor changed one of the restored formula's inputs.
		!markedLookupOpeningDay({ ...restored, reservedName: true }) ||
		!deepEqual(restored.value, update.patch.value) ||
		current?.reservedName !== expected?.reservedName ||
		!deepEqual(current?.value, expected?.value)
	);
}
