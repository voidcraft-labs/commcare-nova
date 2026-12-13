import type {
	BlueprintDoc,
	CaseOperationWrite,
	CaseWriteKey,
	Uuid,
} from "@/lib/domain";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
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
	if (from.forms === to.forms) return;
	for (const form of Object.values(to.forms)) {
		if (form === from.forms[form.uuid]) continue;
		for (const operation of form.caseOperations ?? []) {
			for (const write of operation.writes ?? []) {
				if (!markedLookupOpeningDay(write)) continue;
				const prior = caseWriteAt(from, form.uuid, operation.uuid, write);
				if (prior?.reservedName && deepEqual(prior.value, write.value))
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
		update.patch.reservedName !== true ||
		!restored ||
		!markedLookupOpeningDay(restored) ||
		!deepEqual(restored.value, update.patch.value) ||
		current?.reservedName !== expected?.reservedName ||
		!deepEqual(current?.value, expected?.value)
	);
}
