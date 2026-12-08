import type { CaseOperation, Expression, Uuid } from "@/lib/domain";
import type { Term } from "@/lib/domain/expression/types";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";

/**
 * Every form field the operations bound to ONE multiplicity scope read.
 *
 * Scope binding is the operation's own `forEach.repeat` — an operation with
 * none runs once against the root bag. Only these references compile for that
 * scope, which is what keeps the completeness check from demanding an answer
 * the submission will never read.
 */
export function operationFormFieldRefs(
	operations: readonly CaseOperation[],
	repeatUuid: Uuid | undefined | "all",
	ownConditions: readonly Expression[],
): ReadonlySet<Uuid> {
	const refs = new Set<Uuid>();
	/* `field` is a TERM kind, not a Expression kind — walking expression
	 * nodes only ever sees the `{ kind: "term" }` wrapper around it. */
	const note = (term: Term) => {
		if (term.kind === "field") refs.add(term.uuid);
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
			operation.rename,
			...(operation.target?.kind === "expression" ||
			(operation.target?.kind === "new" && operation.target.expr !== undefined)
				? [operation.target.expr]
				: []),
			...(operation.links ?? []).flatMap((link) =>
				link.target?.kind === "expression" ? [link.target.expr] : [],
			),
			...(operation.writes ?? []).map((write) => write.value),
		]) {
			if (expression !== undefined) walkExpressionTerms(expression, note);
		}
		for (const predicate of [
			operation.condition,
			operation.closeCondition,
			operation.action === "create"
				? operation.typeChoice?.condition
				: undefined,
			operation.ownerCondition,
			operation.ownerAfterCreate?.condition,
			...(operation.writes ?? []).flatMap((write) =>
				write.condition === undefined ? [] : [write.condition],
			),
		]) {
			if (predicate !== undefined) walkExpressionTerms(predicate, note);
		}
	}
	// The form's open and close conditions run once, at the root.
	if (repeatUuid === undefined || repeatUuid === "all") {
		for (const condition of ownConditions) walkExpressionTerms(condition, note);
	}
	return refs;
}
