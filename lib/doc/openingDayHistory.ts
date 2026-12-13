import type { BlueprintDoc, CaseWriteKey, Form, Uuid } from "@/lib/domain";
import { openingDayWriteNeedsMark } from "@/lib/domain/caseWriteMark";
import type { Expression } from "@/lib/domain/expression/types";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { caseWriteKeyOf, sameCaseWriteKey } from "@/lib/domain/forms";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";
import { deepEqual } from "./deepEqual";
import type { Mutation } from "./types";

function caseWriteAt(
	doc: BlueprintDoc,
	form: Uuid,
	operation: Uuid,
	key: CaseWriteKey,
) {
	return doc.forms[form]?.caseOperations
		?.find((op) => op.uuid === operation)
		?.writes?.find((write) => sameCaseWriteKey(write, key));
}

/** A write can keep pointing to the same Hidden Value while its source
 * changes. Visit only the answers it reads, once each even in a cycle. */
export function openingDaySourceChanged(
	before: BlueprintDoc,
	after: BlueprintDoc,
	form: Uuid,
	operation: Uuid,
	key: CaseWriteKey,
): boolean {
	const value = caseWriteAt(after, form, operation, key)?.value;
	if (!deepEqual(caseWriteAt(before, form, operation, key)?.value, value))
		return true;
	if (!value || before.fields === after.fields) return false;
	const reads = new Set<Uuid>();
	const collect = (expression: Expression) =>
		walkExpressionTerms(expression, (term) => {
			if (term.kind === "field") reads.add(term.uuid);
		});
	collect(value);
	for (const id of reads) {
		const prior = before.fields[id];
		const field = after.fields[id];
		if (field?.kind !== prior?.kind) return true;
		if (field?.kind !== "hidden" || prior?.kind !== "hidden") continue;
		if ((prior.calculate === undefined) !== (field.calculate === undefined))
			return true;
		const source = field.calculate ?? field.default_value;
		if (!deepEqual(prior.calculate ?? prior.default_value, source)) return true;
		if (source) collect(source);
	}
	return false;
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
	forms: readonly Form[] = Object.values(to.forms),
): void {
	for (const form of forms) {
		if (from.fields === to.fields && form === from.forms[form.uuid]) continue;
		for (const operation of form.caseOperations ?? []) {
			for (const write of operation.writes ?? []) {
				if (!write.reservedName || write.property !== CASE_OPENED_DAY_PROPERTY)
					continue;
				const prior = caseWriteAt(from, form.uuid, operation.uuid, write);
				if (
					prior?.reservedName &&
					!openingDaySourceChanged(from, to, form.uuid, operation.uuid, write)
				)
					continue;
				if (
					openingDayWriteNeedsMark(to, form.uuid, operation, write) !==
					undefined
				)
					continue;
				const update = writeUpdateIn(inverse, form.uuid, operation.uuid, write);
				const restoreOpeningDayAgainst = prior
					? {
							value: structuredClone(prior.value),
							...(prior.reservedName && { reservedName: true as const }),
						}
					: null;
				const patch = {
					value: structuredClone(write.value),
					reservedName: true as const,
				};
				if (update) {
					update.patch = { ...update.patch, ...patch };
					update.restoreOpeningDayAgainst = restoreOpeningDayAgainst;
					continue;
				}
				// A restored write can arrive inside a form or operation. A
				// question edit can also leave the write itself untouched.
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
	const expected = update.restoreOpeningDayAgainst;
	const current = caseWriteAt(before, mutation.uuid, update.uuid, update.key);
	const restored = caseWriteAt(after, mutation.uuid, update.uuid, update.key);
	return (
		update.key.property !== CASE_OPENED_DAY_PROPERTY ||
		update.patch.reservedName !== true ||
		!restored?.reservedName ||
		!deepEqual(restored.value, update.patch.value) ||
		current?.reservedName !== expected?.reservedName ||
		!deepEqual(current?.value, expected?.value)
	);
}
