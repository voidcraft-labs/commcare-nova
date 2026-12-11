import { entrySelectionSettings } from "./formEntryCases";
import {
	type CaseOperation,
	type Form,
	type GuardKind,
	operationGuardKinds,
} from "./forms";

/**
 * The case type of a worker's own record.
 *
 * `change_feed/topics.py::COMMCARE_USER`. Beware HQ's three same-named
 * `COMMCARE_USER` constants with three different values — see
 * `./users::COMMCARE_MOBILE_WORKER_USER_TYPE` for which is which.
 */
export const USERCASE_CASE_TYPE = "commcare-user";

/** An explicit selection uses the worker property catalog when its declared
 * type is the worker record. Its ID still comes from the entry and must be
 * resolved against the authenticated worker's actual cases at submission. */
export function addressesWorkerRecord(
	form: Pick<Form, "caseSelections">,
	operation: CaseOperation,
	menuCaseType?: string,
): boolean {
	if (operation.action === "own") return menuCaseType === USERCASE_CASE_TYPE;
	const target = operation.target;
	if (target.kind === "worker-record") return true;
	if (
		operation.caseType !== USERCASE_CASE_TYPE ||
		target.kind !== "expression" ||
		target.expr.kind !== "term" ||
		target.expr.term.kind !== "session-datum"
	)
		return false;
	const ref = target.expr.term.datum;
	if (ref.kind === "worker-record")
		return (
			operation.placement?.kind === "save-to-case" &&
			operation.placement.directSelectionId === true
		);
	return (
		ref.kind === "form-selection" &&
		!!entrySelectionSettings(form)?.some(
			(row) =>
				row.uuid === ref.selection && row.caseType === USERCASE_CASE_TYPE,
		)
	);
}

/**
 * Whether a case change's saved type calculation for `guard` has a check to
 * stand in: the change is held in Save to Case, saves to a case rather than
 * the worker's record, and its block carries that check. The commit gate
 * refuses a calculation with none, and an edit that takes the check away
 * drops the calculation with it (`applyMutations`).
 */
export function guardTypeExpressionHasCheck(
	form: Pick<Form, "caseSelections">,
	operation: CaseOperation,
	guard: GuardKind,
): boolean {
	return (
		operation.placement?.kind === "save-to-case" &&
		!addressesWorkerRecord(form, operation) &&
		operationGuardKinds(operation).includes(guard)
	);
}
