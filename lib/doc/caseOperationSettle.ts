/**
 * The slots of a case change that an edit to another slot settles on its
 * own. The reducer applies these rules to a patch (a slot is stated when the
 * patch names it), an editor's rebase applies them to its edit (a slot is
 * stated when the author changed it), and the patch planner names each slot
 * the rules would drop but the result still holds, so all three agree.
 */
import { caseOperationArmHolds } from "@/lib/doc/caseOperationArms";
import {
	CASE_FACET_OF_ONLY_IF_CHANGED,
	type CaseOperation,
	type CaseOperationWrite,
	caseWriteValueField,
} from "@/lib/domain";

/** Whether the edit states `key` itself. */
export type StatedSlot = (key: string) => boolean;

/** A create's formulas for its own type, written against its primary type. */
export const CREATE_TYPE_SLOTS = [
	"typeCalculation",
	"typeChoice",
	"typeExpression",
] as const;

/**
 * Settle `next`, the case change an edit makes of `current`, in place:
 * - a create's type formulas go when the edit gives it another primary type
 *   and states no formula of its own, and its later owner goes when it is
 *   no create;
 * - a type change goes when the change no longer changes a case;
 * - a rename's condition goes when the edit clears the rename and states no
 *   condition;
 * - saving a name, owner or rename only when it changed goes when the edit
 *   stops saving it and does not set the flag itself (a flag it sets stays
 *   for the gate to judge);
 * - every slot `next`'s action has no place for goes with the action that
 *   held it.
 */
export function settleCaseOperationEdit(
	current: CaseOperation,
	next: Record<string, unknown>,
	stated: StatedSlot,
): void {
	const action = next.action as CaseOperation["action"];
	const changesCase = action === "update" || action === "create";
	for (const key of CREATE_TYPE_SLOTS)
		if (
			action !== "create" ||
			(next.caseType !== current.caseType && !stated(key))
		)
			delete next[key];
	if (action !== "create") delete next.ownerAfterCreate;
	if (!changesCase) {
		delete next.retypeExpression;
		delete next.retypeCondition;
	}
	if (
		!changesCase ||
		(stated("rename") &&
			(next.rename === null || next.rename === undefined) &&
			!stated("renameCondition"))
	)
		delete next.renameCondition;
	for (const [flag, facet] of Object.entries(CASE_FACET_OF_ONLY_IF_CHANGED))
		if (
			stated(facet) &&
			(next[facet] === null || next[facet] === undefined) &&
			!(stated(flag) && next[flag] === true)
		)
			delete next[flag];
	for (const key of Object.keys(next))
		if (!caseOperationArmHolds(action, key)) delete next[key];
}

/** Whether a write whose value is `value` can keep saving only when its
 *  question has an answer: only a direct read of a question can. */
export function valueKeepsPresentAnswer(
	value: CaseOperationWrite["value"] | undefined,
): boolean {
	return caseWriteValueField(value)?.link === false;
}

/**
 * Settle `next`, the write an edit makes, in place: a new value that is no
 * direct question read drops the requirement that its question has an
 * answer, unless the edit states the requirement itself.
 */
export function settleCaseWriteEdit(
	next: CaseOperationWrite,
	stated: StatedSlot,
): void {
	if (
		stated("value") &&
		!stated("requiresPresentAnswer") &&
		next.requiresPresentAnswer &&
		!valueKeepsPresentAnswer(next.value)
	)
		delete next.requiresPresentAnswer;
}
