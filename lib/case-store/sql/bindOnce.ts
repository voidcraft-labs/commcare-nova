// lib/case-store/sql/bindOnce.ts
//
// One value, read many times, computed once. A compiled operand is SQL text:
// a helper that names its operand twice puts the whole operand in the query
// twice, and helpers nest, so a stored date and time under `format-date` once
// reached the query hundreds of times over. Postgres then plans, and on every
// row evaluates, each copy.
//
// `bindOnce` projects the operand once in a private one-row subquery and hands
// the body a reference to it. `OFFSET 0` keeps the planner from pulling the
// subquery up and substituting the operand back into each reference. The
// subquery sits exactly where the operand stood, so a guard around it still
// decides whether it runs; a helper binds only an operand its body reads on
// every path, so binding never evaluates something the inline form skipped.

import { type AliasableExpression, type RawBuilder, sql } from "kysely";

/** References `bindOnce` handed out: binding one again would only add a subquery. */
const boundReferences = new WeakSet<object>();

/**
 * `body` over `value`, with `value` computed once. `alias` names the
 * projection; a nested binding under the same alias shadows the outer one
 * only inside its own body, where the outer reference is not used.
 */
export function bindOnce<T>(
	alias: string,
	value: AliasableExpression<unknown>,
	body: (bound: RawBuilder<unknown>) => AliasableExpression<T>,
): RawBuilder<T> {
	const bound = sql.ref(`${alias}.value`);
	boundReferences.add(bound);
	return sql<T>`(select ${body(bound)} from (select ${value} as value offset 0) as ${sql.id(alias)})`;
}

/**
 * `body` over `value`, binding it first unless it is already a reference: one
 * `bindOnce` handed out, or a column, which costs nothing to read again.
 */
export function readOnce<T>(
	alias: string,
	value: AliasableExpression<unknown>,
	body: (bound: AliasableExpression<unknown>) => AliasableExpression<T>,
): AliasableExpression<T> {
	return boundReferences.has(value) ||
		value.toOperationNode().kind === "ReferenceNode"
		? body(value)
		: bindOnce(alias, value, body);
}
