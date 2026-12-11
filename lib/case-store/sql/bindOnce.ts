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
//
// A binding whose operand reads no column of the row is an uncorrelated
// subquery, which Postgres evaluates once per query (an InitPlan) at its first
// use rather than once per row. For an operand that answers the same for every
// row that is the same value, and a failing one fails at the same first use,
// except where the planner compares an indexed column with it: there it is
// an index key, evaluated before the first row. It is not the same for a
// function that draws a fresh value or waits (`FunctionEffect` "fresh" or
// "delay": `random`, `uuid`, `sleep`). A case list compiles `random()` and
// `uuid()` in a device filter and in the calculated sort of a menu without
// Search, and each draw reads the listed row's ID
// (`compileExpression.ts::compileCaseRowDraw`, `compileCaseRowUuid`,
// `randomBase36`), so a binding of one runs again for each row. The same two
// slots compile `sleep(ms, value)` to `value` with no wait
// (`compileExpression.ts::compileSleep`): its value is the same for every
// evaluation, so a binding that runs once gives every row that value, and
// only its check of a negative wait, which fails, reads the listed row's ID,
// so it fails for a row Postgres reaches and never for a read of no cases.

import {
	type AliasableExpression,
	type Expression,
	type RawBuilder,
	sql,
} from "kysely";

/** References `bindOnce` handed out: binding one again would only add a subquery. */
const boundReferences = new WeakSet<object>();

/**
 * `body` over `value`, with `value` computed once. `alias` names the
 * projection; a nested binding under the same alias shadows the outer one
 * only inside its own body, where the outer reference is not used.
 */
export function bindOnce<T>(
	alias: string,
	value: Expression<unknown>,
	body: (bound: RawBuilder<unknown>) => Expression<T>,
): RawBuilder<T> {
	const bound = sql.ref(`${alias}.value`);
	boundReferences.add(bound);
	return sql<T>`(select ${body(bound)} from (select ${value} as value offset 0) as ${sql.id(alias)})`;
}

/**
 * `body` over `value`, binding it first unless it costs nothing to read
 * again: one reference `bindOnce` handed out, a column, or a parameter.
 */
export function readOnce<T>(
	alias: string,
	value: Expression<unknown>,
	body: (bound: AliasableExpression<unknown>) => Expression<T>,
): RawBuilder<T> {
	const kind = value.toOperationNode().kind;
	return boundReferences.has(value) ||
		kind === "ReferenceNode" ||
		kind === "ValueNode"
		? sql<T>`${body(isAliasable(value) ? value : sql`${value}`)}`
		: bindOnce(alias, value, body);
}

function isAliasable(
	value: Expression<unknown>,
): value is AliasableExpression<unknown> {
	return (
		typeof (value as Partial<AliasableExpression<unknown>>).as === "function"
	);
}

/**
 * Operands a predicate reads in each of several arms (`in`'s equalities,
 * `between`'s two bounds, both arms of a two-operand `=`), each compiled
 * once for the whole predicate. Every arm compiles its operand as it always
 * does; the compiler hands each arm the scope's reference in its place
 * (`sharedOperandRead`) and records what the operand compiled to. The
 * predicate binds an operand around its arms only where every arm compiled
 * it, to one same SQL, at the scope's own row: then the first arm already
 * evaluated it wherever the inline form did, and the binding evaluates
 * nothing new. Otherwise the arms compile again without it.
 */
export interface SharedOperandScope {
	readonly parent: SharedOperandScope | undefined;
	/** The scope's operands, by node identity, each with its alias. */
	readonly aliases: ReadonlyMap<object, string>;
	/** The row the arms read (the anchor's alias, relation depth and lookup
	 *  row): an operand compiled at another row is not shared. */
	readonly row: readonly unknown[];
	/** Operands compiled at another row. */
	readonly elsewhere: Set<object>;
	/** The arm compiling now. */
	arm: number;
	/** What each operand compiled to, by its SQL, and the arms that read it. */
	readonly reads: Map<
		object,
		Map<
			string,
			{ readonly value: AliasableExpression<unknown>; arms: Set<number> }
		>
	>;
}

/** The scope that shares `operand`, if any encloses it. */
export function sharingScope(
	scope: SharedOperandScope | undefined,
	operand: object,
): SharedOperandScope | undefined {
	for (let at = scope; at !== undefined; at = at.parent)
		if (at.aliases.has(operand)) return at;
	return undefined;
}

/**
 * The shared reference to `operand`, recording what `compile` gives for it
 * at `row`. `compile` runs with the scope's own enclosing scopes only, since
 * an operand never holds itself.
 */
export function sharedOperandRead(
	scope: SharedOperandScope,
	operand: object,
	row: readonly unknown[],
	compile: (
		enclosing: SharedOperandScope | undefined,
	) => AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	const value = compile(scope.parent);
	if (
		row.length !== scope.row.length ||
		row.some((part, index) => part !== scope.row[index])
	) {
		scope.elsewhere.add(operand);
		return value;
	}
	const key = JSON.stringify(value.toOperationNode(), (_, part) =>
		typeof part === "bigint" ? `${part}n` : part,
	);
	let forms = scope.reads.get(operand);
	if (forms === undefined) {
		forms = new Map();
		scope.reads.set(operand, forms);
	}
	const form = forms.get(key);
	if (form === undefined) forms.set(key, { value, arms: new Set([scope.arm]) });
	else form.arms.add(scope.arm);
	return sql.ref(`${scope.aliases.get(operand)}.value`);
}

/**
 * The one value `operand` took in every one of the scope's `arms` arms, or
 * `undefined` where it cannot be shared.
 */
export function sharedOperandValue(
	scope: SharedOperandScope,
	operand: object,
	arms: number,
): AliasableExpression<unknown> | undefined {
	const forms = scope.reads.get(operand);
	if (scope.elsewhere.has(operand) || forms?.size !== 1) return undefined;
	const [form] = forms.values();
	return form.arms.size === arms ? form.value : undefined;
}
