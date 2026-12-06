import {
	type CaseOperation,
	type CaseOperationLink,
	type CaseTarget,
	USERCASE_CASE_TYPE,
} from "@/lib/domain";
import { sameCaseOperationTargetIdentity } from "./caseOperationOrder";

type ExistingCaseTarget = Exclude<CaseTarget, { kind: "new" }>;

/**
 * The type one known case target has immediately after `precedingOperations`.
 *
 * The projection follows the same identity comparison as the validator's
 * target-order analysis. Session targets begin at the module's case type;
 * operation targets begin where their create runs; exact expression targets
 * begin at their first assertion. Every later retype advances the rolling
 * type. Callers pass only operations before the insertion/edit point, so a
 * future create can never become an available target accidentally.
 */
export function caseOperationTargetTypeAfter(
	precedingOperations: readonly CaseOperation[],
	target: ExistingCaseTarget,
	initialSessionCaseType: string | undefined,
): string | undefined {
	let caseType = target.kind === "session" ? initialSessionCaseType : undefined;

	for (const operation of precedingOperations) {
		// The own arm works on the form's own case, whose type is the module's:
		// a reference to it by operation names that case, and it never retypes.
		if (operation.action === "own") {
			if (target.kind === "op" && target.opUuid === operation.uuid)
				caseType = initialSessionCaseType;
			continue;
		}
		if (
			operation.action === "create" &&
			target.kind === "op" &&
			target.opUuid === operation.uuid
		) {
			caseType = operation.caseType;
			continue;
		}
		if (
			operation.action === "create" ||
			operation.target.kind === "new" ||
			!sameCaseOperationTargetIdentity(operation.target, target)
		) {
			continue;
		}
		// An exact runtime expression establishes its asserted type on first use.
		// Session and operation targets already have a structural starting type.
		caseType ??= operation.caseType;
		if (operation.retype !== undefined) caseType = operation.retype;
	}

	return caseType;
}

/**
 * Apply one target choice as a single complete operation edit.
 *
 * A known target brings its proven rolling type with it. This is deliberately
 * one transformation: committing `target` first and `caseType` second makes
 * both individually invalid when an author crosses case types. Every other
 * authored facet is retained for the shared edit verdict to adjudicate.
 */
export function retargetCaseOperation(
	operation: CaseOperation,
	target: CaseTarget,
	precedingOperations: readonly CaseOperation[],
	initialSessionCaseType: string | undefined,
): CaseOperation {
	// The own arm stores no target: its case is the form's own.
	if (operation.action === "own") return operation;
	const caseType =
		target.kind === "new"
			? undefined
			: caseOperationTargetTypeAfter(
					precedingOperations,
					target,
					initialSessionCaseType,
				);
	return {
		...operation,
		target,
		caseType: caseType ?? operation.caseType,
	};
}

/**
 * Apply one connection-target choice as a single complete link edit.
 *
 * Session and prior-create targets carry their rolling case type with them,
 * just as the operation's own target does. A runtime expression retains the
 * author's asserted type unless an exact earlier operation has already
 * established a later type for that same expression. Unlinking changes only
 * the target: the other-end type and relationship remain useful authored
 * intent if the connection is restored later.
 *
 * A link can never point at a brand-new case, so that target arm is excluded
 * from this helper's input even though the shared persisted target schema has
 * to be broad enough for an operation's own target.
 */
export function retargetCaseOperationLink(
	link: CaseOperationLink,
	target: ExistingCaseTarget | null,
	precedingOperations: readonly CaseOperation[],
	initialSessionCaseType: string | undefined,
): CaseOperationLink {
	if (
		link.keepTargetId &&
		(target?.kind === "expression" ||
			(target?.kind === "session" && link.target?.kind === "session") ||
			(target?.kind === "worker-record" &&
				link.target?.kind === "worker-record") ||
			(target?.kind === "op" &&
				link.target?.kind === "op" &&
				target.opUuid === link.target.opUuid))
	)
		return { ...link, target };
	const { keepTargetId: _savedId, ...next } = link;
	if (target === null) return { ...next, target };

	const targetType =
		target.kind === "worker-record"
			? USERCASE_CASE_TYPE
			: caseOperationTargetTypeAfter(
					precedingOperations,
					target,
					initialSessionCaseType,
				);
	return {
		...next,
		target,
		targetType: targetType ?? link.targetType,
	};
}
