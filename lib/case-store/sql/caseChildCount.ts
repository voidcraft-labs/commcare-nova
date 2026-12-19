import { type Expression, type RawBuilder, sql } from "kysely";
import {
	type ChildReads,
	priorCaseChildren,
} from "@/lib/domain/expression/caseChildCount";
import { compilerBugMessage } from "@/lib/domain/expression/errors";
import type { Expression as DomainExpression } from "@/lib/domain/expression/types";
import { readsSubmittedDeviceCases } from "../postgres/deviceCaseRead";
import type { TermCompileContext } from "./compileTerm";

export type ChildCounts = ReadonlyMap<DomainExpression, RawBuilder<number>>;
const NO_COUNTS: ChildCounts = new Map();

/** CaseChildElement builds a name, two dates and the index and attachment
 * containers even when empty. Each stored key contributes one more child,
 * including a blank or a list-valued property. The owner and optional
 * system columns follow the same restore as Preview's caseElement. */
function caseChildren(ctx: TermCompileContext) {
	const column = (name: string) => sql.ref(`${ctx.anchorAlias}.${name}`);
	const properties = column("properties");
	const metadata =
		ctx.deviceCaseMetadata || readsSubmittedDeviceCases(ctx.db)
			? column("__nova_device_case_metadata")
			: undefined;
	function hasId(name: "external_id" | "location_id") {
		const id = column(name);
		if (!metadata) return sql`nullif(${id}, '') is not null`;
		const empty =
			name === "external_id"
				? "deviceEmptyExternalId"
				: "deviceEmptyLocationId";
		return sql`(${id} is not null and (${id} <> '' or coalesce((${metadata} ->> ${empty})::boolean, false)))`;
	}
	const owner = sql`coalesce(nullif(${column("owner_id")}, ''), ${column("modified_by")}) is not null`;
	const external = hasId("external_id");
	const location = hasId("location_id");
	const total = sql<number>`(5
		+ (select count(*)::int from jsonb_object_keys(${properties}) as stored(name) where stored.name <> 'last_modified')
		+ (not (${properties} ? 'userid') and ${owner})::int
		+ (${external})::int
		+ (${location})::int
		+ (${column("saved_case_properties")} ? 'status')::int)`;
	// Testing the key retains the distinction between blank and absent.
	const present = sql`case seen.name
		when 'userid' then (${properties} ? 'userid') or ${owner}
		when 'external_id' then ${external}
		when 'location_id' then ${location}
		else ${properties} ? seen.name end`;
	return { total, present };
}

/** Walk shared prefixes just once. Entering a branch adds the missing
 * keys it would read and leaving it removes them. An offset points at
 * the total on that path, independent of which branch actually runs.
 * No test, wait or draw is evaluated here. */
function childSteps(counts: ReadonlyMap<DomainExpression, ChildReads>) {
	type Key = NonNullable<ChildReads>;
	const children = new Map<ChildReads, Key[]>();
	const linked = new Set<Key>();
	for (let at of counts.values()) {
		while (at && !linked.has(at)) {
			linked.add(at);
			const siblings = children.get(at.previous) ?? [];
			siblings.push(at);
			children.set(at.previous, siblings);
			at = at.previous;
		}
	}
	const names: string[] = [];
	const changes: number[] = [];
	const offsets = new Map<Key, number>();
	const stack = [...(children.get(null) ?? [])];
	while (stack.length) {
		const key = stack.pop();
		if (!key) break;
		names.push(key.name);
		if (offsets.has(key)) {
			changes.push(-1);
			continue;
		}
		changes.push(1);
		offsets.set(key, changes.length);
		stack.push(key);
		for (const child of children.get(key) ?? []) stack.push(child);
	}
	return { names, changes, offsets };
}

type Value<R> = R extends Expression<infer T> ? T : never;

/** Plan before splitting a list filter into clauses. Bind the properties
 * once per formula, never a growing array for each successive count. A
 * single count needs only its own path and no window or derived table. */
export function withCaseChildren<
	C extends TermCompileContext,
	R extends Expression<unknown> | undefined,
>(
	expression: DomainExpression,
	context: C,
	compile: (ctx: C & { caseChildren: ChildCounts }) => R,
): R | RawBuilder<Value<R>> {
	const counts = priorCaseChildren(expression);
	if (!counts)
		throw new Error(
			compilerBugMessage({
				where: "withCaseChildren",
				invariant: "a case child count depends on a skipped branch",
			}),
		);
	if (!counts.size) return compile({ ...context, caseChildren: NO_COUNTS });
	const planned = new Map<DomainExpression, RawBuilder<number>>();
	const { total, present } = caseChildren(context);
	if (counts.size === 1) {
		for (const [count, keys] of counts) {
			const names: string[] = [];
			for (let at = keys; at; at = at.previous) names.push(at.name);
			planned.set(
				count,
				names.length
					? sql<number>`(${total} + (select count(*)::int from unnest(${names}::text[]) as seen(name) where not (${present})))`
					: total,
			);
		}
		return compile({ ...context, caseChildren: planned });
	}
	const { names, changes, offsets } = childSteps(counts);
	for (const [count, keys] of counts) {
		const position = keys && offsets.get(keys);
		planned.set(
			count,
			position
				? sql<number>`(case_children.total + case_children.blanks[${position}::int])`
				: sql<number>`case_children.total`,
		);
	}
	const result = compile({ ...context, caseChildren: planned });
	if (!result) return result;
	const blanks = names.length
		? sql`, array(select (sum(case when ${present} then 0 else seen.change end)
			over (order by seen.step))::int
			from unnest(${names}::text[], ${changes}::int[]) with ordinality as seen(name, change, step)
			order by seen.step) as blanks`
		: sql``;
	return sql<Value<R>>`(select ${result} from
		(select ${total} as total ${blanks} offset 0) as case_children)`;
}

/** The planner can omit counts in statically unreachable branches. */
export function compiledCaseChildCount(
	node: DomainExpression,
	ctx: TermCompileContext & { caseChildren?: ChildCounts },
): RawBuilder<number> {
	return ctx.caseChildren?.get(node) ?? caseChildren(ctx).total;
}
