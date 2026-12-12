import { type AliasableExpression, sql } from "kysely";
import {
	type InstantFields,
	instantFieldMicros,
	localInstantFields,
	textOrMidnight,
} from "@/lib/domain/expression/instantFields";
import { bindOnce } from "./bindOnce";
import {
	JAVA_TRIMMED_CHARACTERS,
	PLAIN_DECIMAL_PATTERN,
} from "./coreSortNumber";

type Value = AliasableExpression<unknown>;

/** The current field must also correlate any subquery inside its source.
 * A nested parse gets a private name and starts anew for each outer read. */
export interface InstantIteration {
	readonly depth: number;
	readonly step: Value;
}

type Field = () => Value;

/** Core reads a date-only check's source twice (length, then value) and a
 * coalesce in two passes (all arguments, then up to the first present).
 * Two ordered rows keep a single copy of the source and show the planner
 * its exact cardinality. Recursive worktables for these fixed pairs can
 * multiply the estimated cost enough to trigger JIT for a single case. */
export function readInstantPair(
	parent: InstantIteration | undefined,
	compileSource: (iteration: InstantIteration) => Value,
	result: (second: Value, first: Value) => Value = (second) => second,
): Value {
	const depth = (parent?.depth ?? 0) + 1;
	const name = `instant_reads_${depth}`;
	const step = sql.ref(`${name}.step`);
	const first = parent ? sql`1 + 0 * ${parent.step}` : sql`1`;
	const value = compileSource({ depth, step });
	const pair = sql`array(select (${value})
		from (values (${first}), (2)) as ${sql.id(name)}(step)
		order by ${step})`;
	return bindOnce("instant_pair", pair, (values) =>
		result(sql`${values}[2]`, sql`${values}[1]`),
	);
}

/** A source can itself contain another calendar conversion. Inlining it
 * once per occurrence multiplies SQL and parameters at every level. Instead
 * each use gets a slot in evaluation order. A slot either draws the source
 * or tests a condition over earlier slots. Both arms of a conditional have
 * slots, but only the selected arm runs. An unreached test leaves NULL so
 * both of its arms skip their reads too. The arithmetic then reads the slots
 * without another evaluation of the source.
 *
 * The recursive term contains the source exactly once, irrespective of the
 * number of fields. Its bound is a property of the fixed parse, independent
 * of any case value or calculation a person supplies. */
export function readInstantFields(
	plan: "micros" | "local" | "local-date" | { midnight: string },
	operations: InstantFields<Value>,
	parent: InstantIteration | undefined,
	compileSource: (iteration: InstantIteration, clock: Value) => Value,
): Value {
	if (typeof plan === "object")
		return readInstantPair(
			parent,
			(iteration) => sql`(${compileSource(iteration, sql`false`)})::text`,
			(value, lengthSource) =>
				textOrMidnight(operations, value, plan.midnight, lengthSource),
		);
	const depth = (parent?.depth ?? 0) + 1;
	const name = `instant_reads_${depth}`;
	const step = sql.ref(`${name}.step`);
	const first = parent ? sql`1 + 0 * ${parent.step}` : sql`1`;
	const held = sql.ref(`${name}.held`);
	const slot = (index: number) => sql`${held}[${sql.lit(index)}]`;
	let size = 0;
	// A positive guard selects the true arm, a negative one the false arm.
	// The outermost reads have no guard.
	let guard = 0;
	const selected = (id: number) =>
		id === 0
			? sql`true`
			: sql`(${slot(Math.abs(id))}::boolean = ${sql.lit(id > 0)})`;
	const tests: Value[] = [];
	const groups = new Map<number, number[]>();
	const clocks: number[] = [];
	const source =
		(clock: boolean): Field =>
		() => {
			const index = ++size;
			const group = groups.get(guard) ?? [];
			group.push(index);
			groups.set(guard, group);
			if (clock) clocks.push(index);
			return slot(index);
		};
	const choose =
		(test: Field, yes: Field, no: Field): Field =>
		() => {
			const condition = test();
			const outer = guard;
			const index = ++size;
			guard = index;
			const left = yes();
			guard = -index;
			const right = no();
			guard = outer;
			if (size === index) {
				// Neither branch draws. The condition needs no separate step.
				size--;
				return operations.choose(condition, left, right);
			}
			tests.push(sql`when ${sql.lit(index)} then case when ${selected(outer)}
			then (${condition})::text end`);
			return operations.choose(sql`${slot(index)}::boolean`, left, right);
		};
	const unary =
		(op: (a: Value) => Value) =>
		(a: Field): Field =>
		() =>
			op(a());
	const binary =
		(op: (a: Value, b: Value) => Value) =>
		(a: Field, b: Field): Field =>
		() =>
			op(a(), b());
	const p = operations;
	const fields: InstantFields<Field> = {
		num: (n) => () => p.num(n),
		str: (s) => () => p.str(s),
		add: binary(p.add),
		sub: binary(p.sub),
		mul: binary(p.mul),
		div: binary(p.div),
		mod: binary(p.mod),
		floor: unary(p.floor),
		round: unary(p.round),
		number: unary(p.number),
		text: unary(p.text),
		flag: unary(p.flag),
		eq: binary(p.eq),
		ne: binary(p.ne),
		lt: binary(p.lt),
		lte: binary(p.lte),
		gt: binary(p.gt),
		gte: binary(p.gte),
		and: (a, b) => choose(a, b, () => sql`false`),
		or: (a, b) => choose(a, () => sql`true`, b),
		choose,
		join:
			(...items) =>
			() =>
				p.join(...items.map((item) => item())),
		length: unary(p.length),
		piece: (s, start, end) => () => p.piece(s(), start, end),
		tail: binary(p.tail),
		translate: (s, from, to) => () => p.translate(s(), from, to),
		contains: (s, mark) => () => p.contains(s(), mark),
		starts: (s, mark) => () => p.starts(s(), mark),
		before: (s, mark) => () => p.before(s(), mark),
		after: (s, mark) => () => p.after(s(), mark),
		clock: (s, part) => () => p.clock(s(), part),
	};
	const text = source(false);
	const result = (
		plan === "micros"
			? instantFieldMicros(fields, text)
			: // The unzoned fallback passes the held value straight through.
				// date() rounds a Date to its day, but format-date keeps its clock.
				localInstantFields(
					fields,
					text,
					source(true),
					plan === "local-date" ? text : undefined,
				)
	)();
	const member = (indexes: number[]) =>
		indexes.length
			? sql`${step} in (${sql.join(indexes.map((index) => sql.lit(index)))})`
			: sql`false`;
	const enabled = Array.from(
		groups,
		([id, indexes]) => sql`(${member(indexes)} and ${selected(id)})`,
	);
	const value = compileSource({ depth, step }, member(clocks));
	const draw = sql`case when ${sql.join(enabled, sql` or `)} then (${value})::text end`;
	const update =
		tests.length === 0
			? draw
			: sql`case ${step} ${sql.join(tests, sql` `)} else ${draw} end`;
	return sql`(with recursive ${sql.id(name)}(step,held) as (
		select ${first}, array[]::text[]
		union all
		select ${step} + 1, array_append(${held}, ${update})
		from ${sql.id(name)} where ${step} <= ${sql.lit(size)}
	) select ${result} from ${sql.id(name)} where ${step} = ${sql.lit(size + 1)})`;
}

/** The plan reads decimal fields, never a calendar day as a number. Keep
 * NaN until the final comparison. A fraction can have arbitrarily many
 * zeroes before its first nonzero digit and underflow to zero. */
function fieldNumber(value: Value): Value {
	return bindOnce(
		"instant_field",
		sql`btrim((${value})::text, ${JAVA_TRIMMED_CHARACTERS})`,
		(field) => sql`case when ${field} ~ ${PLAIN_DECIMAL_PATTERN} then
			case when pg_input_is_valid(${field}, 'double precision')
				then (${field})::float8 else 0::float8 end
			else 'NaN'::float8 end`,
	);
}

/** Core slices and counts UTF-16 units. The field parser recognizes only
 * ASCII punctuation and digits, so both halves of a supplementary character
 * are non-digits. Keep the original text for values and clock conversions. */
const supplementary = "[\u{10000}-\u{10ffff}]";
function fieldUnits(value: Value) {
	return sql`regexp_replace((${value})::text collate "C", ${supplementary}, '??', 'g')`;
}

/** Emit each occurrence, including repeated uses of a compound term.
 * Bind only within a single field operation. Source text is non-null and
 * an absent separator leaves the full text after it and nothing before it.
 * A fixed slice that runs past the end gives the empty string. */
export const instantSql: Omit<InstantFields<Value>, "clock"> = {
	num: (n) => sql`${sql.lit(n)}::float8`,
	str: (s) => sql`${s}::text`,
	add: (a, b) => sql`(${a} + ${b})`,
	sub: (a, b) => sql`(${a} - ${b})`,
	mul: (a, b) => sql`(${a} * ${b})`,
	div: (a, b) => sql`(${a} / ${b})`,
	mod: (a, b) => sql`mod((${a})::numeric, (${b})::numeric)::float8`,
	floor: (n) => sql`floor(${n})`,
	round: (n) => sql`floor(${n} + 0.5::float8)`,
	number: fieldNumber,
	text: (value) => sql`(${value})::text`,
	flag: (condition) => sql`(${condition})::int`,
	eq: (a, b) => sql`(${a} = ${b})`,
	ne: (a, b) => sql`(${a} <> ${b})`,
	lt: (a, b) => sql`(${a} < ${b})`,
	lte: (a, b) => sql`(${a} <= ${b})`,
	gt: (a, b) => sql`(${a} > ${b})`,
	gte: (a, b) => sql`(${a} >= ${b})`,
	and: (a, b) => sql`(case when ${a} then ${b} else false end)`,
	or: (a, b) => sql`(case when ${a} then true else ${b} end)`,
	choose: (condition, yes, no) =>
		sql`(case when ${condition} then ${yes} else ${no} end)`,
	join: (...values) => sql`concat(${sql.join(values)})`,
	length: (s) => sql`length(${fieldUnits(s)})`,
	piece: (s, start, end) =>
		end === undefined
			? sql`substr(${fieldUnits(s)}, ${sql.lit(start + 1)})`
			: sql`coalesce(substring(${fieldUnits(s)} from ${`^.{${start}}(.{${end - start}})`}), '')`,
	// Both the offset and the length used to slice it are fresh reads.
	// A negative start is relative to the end of the first read.
	tail: (
		s,
		start,
	) => sql`(select substr(v, 1 + greatest(0, case when i < 0 then length(v) + i else i end))
		from (select ${s} as v, (${start})::int as i offset 0) as instant_offset)`,
	translate: (s, from, to) => sql`translate(${s}, ${from}, ${to})`,
	contains: (s, mark) => sql`(strpos(${s}, ${mark}) > 0)`,
	starts: (s, mark) => sql`starts_with(${s}, ${mark})`,
	before: (s, mark) =>
		bindOnce(
			"before_offset",
			s,
			(value) =>
				sql`left(${value}, greatest(strpos(${value}, ${mark}) - 1, 0))`,
		),
	after: (s, mark) =>
		bindOnce(
			"marked_offset",
			s,
			(value) => sql`substr(${value}, strpos(${value}, ${mark}) + 1)`,
		),
};
