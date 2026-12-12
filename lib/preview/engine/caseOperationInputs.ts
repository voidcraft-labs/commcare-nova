import type { CaseOperation, Expression, Uuid } from "@/lib/domain";
import {
	expressionChildren,
	formPositionField,
	isExpression,
} from "@/lib/domain/expression";
import type { Term } from "@/lib/domain/expression/types";

/**
 * The fields read from one operation scope, or from all rows for replay.
 *
 * Scope binding is the operation's own `forEach.repeat` — an operation with
 * none runs once against the root bag. Only these references compile for that
 * scope, which is what keeps the completeness check from demanding an answer
 * the submission will never read. Replay also needs the fields supplied by
 * candidate rows in path filters, even if no operation reads them directly.
 */
export function operationFormFieldRefs(
	operations: readonly CaseOperation[],
	repeatUuid: Uuid | undefined | "all",
	ownConditions: readonly Expression[],
): ReadonlySet<Uuid> {
	const refs = new Set<Uuid>();
	const readAnswers = (node: Expression | Term, inPathFilter = false): void => {
		if (
			node.kind === "field" &&
			(repeatUuid === "all" || !inPathFilter || node.spelling === "current")
		)
			refs.add(node.uuid);
		if (node.kind === "capture-link") refs.add(node.field);

		// position(repeat) reads an ordinal. A bracket's ordinary reads use
		// its candidate's answer bag. Only current() reads the origin's bag.
		const positionArgument = isExpression(node)
			? formPositionField(node)
			: undefined;
		if (positionArgument !== undefined) return;
		for (const child of expressionChildren(node))
			if (child.kind !== "relation")
				readAnswers(
					child.value,
					inPathFilter || child.role.kind === "form-step-filter",
				);
	};
	for (const operation of operations) {
		if (repeatUuid !== "all" && operation.forEach?.repeat !== repeatUuid)
			continue;
		// A create's `idFrom` is a field reference like any other, and the
		// builder's own `referencedFieldUuids` counts it. Missing it here
		// meant the staleness guard passed and `allocateCreateIdentities`
		// then read an absent answer as the empty key — rejecting the
		// whole submission with a blank-identity error about a question
		// the worker was never shown, instead of asking them to reload.
		if (operation.target?.kind === "new" && operation.target.idFrom) {
			refs.add(operation.target.idFrom);
		}
		for (const link of operation.links ?? [])
			if (link.relationshipQuestion !== undefined)
				refs.add(link.relationshipQuestion);
		for (const expression of [
			operation.name,
			operation.owner,
			operation.ownerAfterCreate?.value,
			operation.modifiedAt,
			operation.modifiedBy,
			operation.rename,
			operation.retypeExpression,
			...(operation.guardTypeExpressions ?? []).map(({ value }) => value),
			operation.action === "create" ? operation.typeExpression : undefined,
			...(operation.target?.kind === "expression" ||
			(operation.target?.kind === "new" && operation.target.expr !== undefined)
				? [operation.target.expr]
				: []),
			...(operation.links ?? []).flatMap((link) =>
				link.target?.kind === "expression" ? [link.target.expr] : [],
			),
			...(operation.writes ?? []).map((write) => write.value),
		]) {
			if (expression !== undefined) readAnswers(expression);
		}
		for (const predicate of [
			operation.condition,
			operation.closeCondition,
			operation.action === "create"
				? operation.typeChoice?.condition
				: undefined,
			operation.ownerCondition,
			operation.ownerAfterCreate?.condition,
			operation.renameCondition,
			operation.retypeCondition,
			...(operation.writes ?? []).flatMap((write) =>
				write.condition === undefined ? [] : [write.condition],
			),
		]) {
			if (predicate !== undefined) readAnswers(predicate);
		}
	}
	// The form's open and close conditions run once, at the root.
	if (repeatUuid === undefined || repeatUuid === "all") {
		for (const condition of ownConditions) readAnswers(condition);
	}
	return refs;
}
