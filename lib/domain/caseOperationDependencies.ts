import {
	type CaseEffectLayoutNode,
	walkCaseTypeFlow,
} from "./caseEffectLayout";
import type { Expression } from "./expression/types";
import { walkExpressionNodes } from "./expression/walk";
import {
	type CaseOperation,
	fixedRetypeGuardType,
	guardTypeExpressionOf,
} from "./forms";
import type { Uuid } from "./uuid";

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

/** Conditions a generated change inherits by using an earlier ID.
 * An explicit create supplies its allocation conditions to every consumer.
 * The registration's own ID has no separate allocation block, so consumers
 * inherit the conditions of the most recent type assignment on that ID
 * (caseOperationOrder.ts::analyzeCaseOperationTargetOrder). */
export function generatedCaseIdConditions(
	layout: readonly CaseEffectLayoutNode[],
	registration: Uuid | undefined,
): ReadonlyMap<Uuid, ReadonlySet<Uuid>> {
	const byId = new Map<Uuid, ReadonlySet<Uuid>>();
	const byChange = new Map<Uuid, ReadonlySet<Uuid>>();
	walkCaseTypeFlow(layout, new Map(), (_, operation, position) => {
		if (operation.action === "own") return;
		const required = new Set<Uuid>();
		for (const id of caseOperationDependencyUuids(operation))
			for (const condition of byId.get(id) ?? []) required.add(condition);
		if (operation.condition && operation.condition.kind !== "match-all")
			required.add(operation.uuid);
		// A positioned change stands directly among the form's children.
		// Only generated changes have a wrapper for inherited conditions.
		if (position === "generated" && required.size)
			byChange.set(operation.uuid, required);
		if (operation.action === "create") byId.set(operation.uuid, required);
		else if (
			operation.target.kind === "op" &&
			operation.target.opUuid === registration &&
			(operation.retype !== undefined ||
				operation.retypeExpression !== undefined ||
				fixedRetypeGuardType(operation) !== undefined ||
				guardTypeExpressionOf(operation) !== undefined)
		)
			byId.set(registration, required);
	});
	return byChange;
}
