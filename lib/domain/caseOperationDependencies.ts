import { deepEqual } from "./deepEqual";
import type { Expression } from "./expression/types";
import { walkExpressionNodes } from "./expression/walk";
import {
	advancedIndexHoldsSelectedId,
	type CaseOperation,
	type CaseOperationLink,
	type CaseTarget,
	linksCaseIdWithoutTypeAssertion,
} from "./forms";
import type { Uuid } from "./uuid";

type KnownTarget = Exclude<CaseTarget, { kind: "new" }>;

export function sameCaseOperationTargetIdentity(
	left: KnownTarget,
	right: KnownTarget,
): boolean {
	if (left.kind !== right.kind) {
		// `id-of(create)` is the expression spelling of the exact same
		// identity as an operation target. Validation rejects this alias in a
		// target slot so author intent stays typed, but identity-sensitive
		// safety (self-link/retype/remove/order) must still recognize it.
		if (left.kind === "op" && right.kind === "expression") {
			return isIdOf(right.expr, left.opUuid);
		}
		if (left.kind === "expression" && right.kind === "op") {
			return isIdOf(left.expr, right.opUuid);
		}
		return false;
	}
	switch (left.kind) {
		case "session":
		case "worker-record":
			return true;
		case "op":
			return right.kind === "op" && left.opUuid === right.opUuid;
		case "expression":
			return right.kind === "expression" && deepEqual(left.expr, right.expr);
	}
}

function isIdOf(expression: Expression, opUuid: Uuid): boolean {
	return expression.kind === "id-of" && expression.opUuid === opUuid;
}

/** A typed link depends on all changes that supply its target's type.
 * A retained ID or lookup can be written without that assertion. */
export function linkAssertsCaseType(
	link: CaseOperationLink,
	placement: Pick<NonNullable<CaseOperation["placement"]>, "kind"> | undefined,
): link is CaseOperationLink & { target: KnownTarget } {
	return (
		link.target !== null &&
		link.target.kind !== "new" &&
		!linksCaseIdWithoutTypeAssertion(link) &&
		!advancedIndexHoldsSelectedId(placement, link.target)
	);
}

/** Every earlier-create identity one operation consumes, whether through a
 * target/link or an `id-of` nested anywhere in its expressions/conditions. */
export function caseOperationDependencyUuids(
	operation: CaseOperation,
): ReadonlySet<Uuid> {
	const refs = new Set<Uuid>();
	if (operation.target?.kind === "op") refs.add(operation.target.opUuid);
	for (const link of operation.links ?? []) {
		if (link.target?.kind === "op") refs.add(link.target.opUuid);
		if (link.target?.kind === "expression") {
			collectExpressionDependencies(link.target.expr, refs);
		}
	}
	const target = operation.target;
	if (
		(target?.kind === "expression" || target?.kind === "new") &&
		target.expr !== undefined
	)
		collectExpressionDependencies(target.expr, refs);
	for (const expression of [
		operation.action === "create" ? operation.typeChoice?.condition : undefined,
		operation.action === "create" ? operation.typeExpression : undefined,
		operation.retypeExpression,
		...(operation.guardTypeExpressions ?? []).map(({ value }) => value),
		operation.retypeCondition,
		operation.name,
		operation.owner,
		operation.rename,
		operation.renameCondition,
		operation.closeCondition,
		operation.ownerCondition,
		operation.modifiedAt,
		operation.modifiedBy,
		operation.ownerAfterCreate?.value,
		operation.ownerAfterCreate?.condition,
	]) {
		if (expression !== undefined)
			collectExpressionDependencies(expression, refs);
	}
	for (const write of operation.writes ?? []) {
		collectExpressionDependencies(write.value, refs);
		if (write.condition !== undefined) {
			collectExpressionDependencies(write.condition, refs);
		}
	}
	if (operation.condition !== undefined) {
		collectExpressionDependencies(operation.condition, refs);
	}
	return refs;
}

function collectExpressionDependencies(
	expression: Expression,
	refs: Set<Uuid>,
): void {
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "id-of") refs.add(node.opUuid);
	});
}
