import { type AliasableExpression, sql } from "kysely";
import {
	type InstantFields,
	instantFieldMicros,
	localInstantFields,
	writtenClockFields,
} from "@/lib/domain/expression/instantFields";
import { bindOnce } from "./bindOnce";
import {
	JAVA_TRIMMED_CHARACTERS,
	PLAIN_DECIMAL_PATTERN,
} from "./coreSortNumber";
import { javaLocalTimestamp, javaWallInstant } from "./javaZone";

type Value = AliasableExpression<unknown>;

/** The first parse supplies the device clock. Its date already includes
 * Java's Julian calendar adjustment, so only the written fields can
 * supply the calendar for the second parse. */
export function stableLocalFields(
	text: Value,
	wall: Value,
	zone: string,
): Value {
	const parts: Value[] = [];
	const hold = (value: Value) => {
		const key = `f${parts.length}`;
		parts.push(sql`lateral(select ${value} v offset 0) ${sql.id(key)}`);
		return sql.ref(`${key}.v`);
	};
	// A stable value needs one UTF-16 projection for all slices. Only a
	// two-character field, possibly prefixed by 0, becomes a number here.
	// No accepted decimal of that length can overflow or underflow.
	const units = hold(fieldUnits(text));
	const fields: Omit<InstantFields<Value>, "clock"> = {
		...instantSql,
		length: (s) => sql`length(${s})`,
		piece: (s, start, end) =>
			end === undefined
				? sql`substr(${s},${sql.lit(start + 1)})`
				: sql`coalesce(substring(${s} from ${`^.{${start}}(.{${end - start}})`}), '')`,
		number: (s) =>
			sql`coalesce(substring(btrim(${s},${JAVA_TRIMMED_CHARACTERS}) from ${PLAIN_DECIMAL_PATTERN})::float8,'NaN')`,
		// Both operations read a held reference to the marked clock.
		before: (s, mark) => sql`left(${s},greatest(0,strpos(${s},${mark})-1))`,
		after: (s, mark) => sql`substr(${s},strpos(${s},${mark})+1)`,
	};
	const { zoned, utcMinute, seconds, milliseconds } = writtenClockFields(
		fields,
		units,
		hold,
	);
	const instant = hold(javaWallInstant(zone, wall));
	const local = hold(javaLocalTimestamp(zone, instant));
	const written = hold(utcMinute);
	const device = hold(
		sql`extract(hour from ${local})::int*60 + extract(minute from ${local})::int`,
	);
	// %Z is read to the hour. A historic offset below an hour prints
	// Z:MM, whose two-character slice leaves only the tens digit.
	const minutes = hold(
		sql`trunc(extract(epoch from (${local} - (${instant} at time zone 'UTC')))/60)::int`,
	);
	const printed = sql`(case when abs(${minutes})<60 then abs(${minutes})/10 else ${minutes}/60 end)*60`;
	const days = hold(sql`floor((${printed} - ${device} + ${written})/1440+0.5)`);
	// Shift by one Gregorian cycle so year 0000 and both its neighbours
	// exist in PostgreSQL. Render the year with the device's digit slice.
	// Anchor on the first of a valid month. Only Core's parse may reject
	// a written day, for instance February 29 in a Gregorian common year.
	const day =
		hold(sql`case when ${days} <> 'NaN'::float8 and ${units} ~ '^[0-9]{4}-(0[1-9]|1[0-2])-[0-9]{2}T'
		then make_date(left(${units},4)::int+400,substr(${units},6,2)::int,1)+substr(${units},9,2)::int-1+${days}::int end`);
	// DateUtils accepts non-ASCII decimal digits. The day expression
	// still reads its two characters as a Core number (possibly NaN).
	const target = fields.number(fields.piece(units, 8, 10));
	const label = sql`case when ${day} is null then left(${units},8)||substr((100+${target}+${days})::text,2)
		else (case when ${day} >= date '10400-01-01' then '10000'
			else substr((9600+extract(year from ${day}))::text,2) end)||to_char(${day},'-MM-DD') end`;
	return sql`(select case when ${zoned} then concat(${label},'T',to_char(${local},'HH24:MI'),':',
		${seconds},'.',${milliseconds},'5+00:',${device}-${written}+1440*${days}) else ${text} end
		from ${sql.join(parts, sql` cross join `)})`;
}

/** The current field must also correlate any subquery inside its source.
 * A nested parse gets a private name and starts anew for each outer read. */
export interface InstantIteration {
	readonly parent?: InstantIteration;
	/** Full scans over the date, clock, fraction and zone on this path.
	 * Other ancestors are fixed pairs or short guarded conversions. */
	readonly calendars: number;
	/** Short repeated reads on the same path, measured in doublings.
	 * A three-read guard costs two, a pair costs one. */
	readonly doublings: number;
	/** A stable source can reuse an earlier slot on this case. */
	readonly previous?: Value;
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
	repeat?: Value,
	result: (second: Value, first: Value) => Value = (second) => second,
): Value {
	const depth = (parent?.depth ?? 0) + 1;
	const name = `instant_reads_${depth}`;
	const step = sql.ref(`${name}.step`);
	const first = parent ? sql`1 + 0 * ${parent.step}` : sql`1`;
	const value = compileSource({
		depth,
		step,
		parent,
		calendars: parent?.calendars ?? 0,
		doublings: (parent?.doublings ?? 0) + 1,
	});
	const pair = sql`array(select (${value})
		from (values (${first}), (2)) as ${sql.id(name)}(step)
		${repeat ? sql`where ${step} = 1 or (${repeat})` : sql``}
		order by ${step})`;
	return bindOnce("instant_pair", pair, (values) =>
		result(
			repeat ? sql`${values}[cardinality(${values})]` : sql`${values}[2]`,
			sql`${values}[1]`,
		),
	);
}

/** A conversion first tests for a blank, then reads the chosen source
 * again. A typed value has a third read for the implicit coalesce.
 * Keep the first value only long enough to choose the branch. Inlining
 * a nested conversion in both places doubles the SQL at every layer.
 * A held clock is a JSON string or an array containing a typed Date. As in readInstantFields, the seed and
 * each step can produce at most one row. */
export function readGuardedInstant(
	parent: InstantIteration | undefined,
	reads: 2 | 3,
	compileSource: (iteration: InstantIteration) => Value,
	blank: (held: Value) => Value,
	present: (held: Value) => Value,
): Value {
	const depth = (parent?.depth ?? 0) + 1;
	const name = `instant_reads_${depth}`;
	const step = sql.ref(`${name}.step`);
	const held = sql.ref(`${name}.held`);
	const first = parent ? sql`1 + 0 * ${parent.step}` : sql`1`;
	const value = compileSource({
		depth,
		step,
		parent,
		calendars: parent?.calendars ?? 0,
		doublings: (parent?.doublings ?? 0) + (reads === 3 ? 2 : 1),
		previous: held,
	});
	const short = sql`(${step} = 2 and ${blank(held)})`;
	return sql`(with recursive ${sql.id(name)}(step, held) as (
		select ${first}, null::jsonb
		union all
		(select ${step} + 1, ${value}
		from ${sql.id(name)} where ${step} <= ${sql.lit(reads)} and not ${short} limit 1)
	) select case when ${step} = 2 then '' else ${present(held)} end
		from ${sql.id(name)} where ${step} = ${sql.lit(reads + 1)} or ${short})`;
}

/** A source can itself contain another calendar conversion. Inlining it
 * once per occurrence multiplies SQL and parameters at every level. Instead
 * each use gets a slot in evaluation order. A slot draws the source,
 * formats a clock or tests a condition. Both arms of a conditional have
 * slots, but only the selected arm runs. An unreached test leaves NULL so
 * both of its arms skip their reads too. The arithmetic then reads the slots
 * without another evaluation of the source.
 *
 * The recursive term contains the source exactly once, irrespective of the
 * number of fields. Its bound is a property of the fixed parse, independent
 * of any case value or calculation a person supplies. */
export function readInstantFields(
	plan:
		| "micros"
		| {
				corrected: (text: Value) => Value;
				unchanged: (held: Value) => Value;
		  },
	operations: InstantFields<Value>,
	parent: InstantIteration | undefined,
	compileSource: (iteration: InstantIteration, clock: Value) => Value,
): Value {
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
	const formats = new Map<
		Parameters<InstantFields<Value>["clock"]>[1],
		number[]
	>();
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
	const heldSource = source(true);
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
		// The worker parses each clock before asking for the next value.
		// Saving only the input would let a later wait mask an invalid date.
		clock: (s, part) => () => {
			if (s !== heldSource)
				throw new Error("A clock must read its own source slot.");
			s();
			const index = ++size;
			const indexes = formats.get(part) ?? [];
			indexes.push(index);
			formats.set(part, indexes);
			return slot(index);
		},
	};
	const text = source(false);
	let result: Value;
	if (plan === "micros") result = instantFieldMicros(fields, text)();
	else {
		const { zoned, corrected } = localInstantFields(fields, text, heldSource);
		result = choose(
			zoned,
			() => plan.corrected(corrected()),
			() => plan.unchanged(heldSource()),
		)();
	}
	const member = (indexes: number[]) =>
		indexes.length
			? sql`${step} in (${sql.join(indexes.map((index) => sql.lit(index)))})`
			: sql`false`;
	const enabled = Array.from(
		groups,
		([id, indexes]) => sql`(${member(indexes)} and ${selected(id)})`,
	);
	const clock = member(clocks);
	// The first slot reads the text. A typed day can supply a different
	// value to a clock, so reuse only a previous read of the same kind.
	const previous = clocks.length
		? sql`case when ${clock} then coalesce(${sql.join(clocks.map(slot))}) else ${slot(1)} end`
		: slot(1);
	const value = compileSource(
		{
			depth,
			step,
			parent,
			calendars: (parent?.calendars ?? 0) + 1,
			doublings: parent?.doublings ?? 0,
			previous,
		},
		clock,
	);
	const draw = sql`case when ${sql.join(enabled, sql` or `)} then (${value})::text end`;
	const input =
		tests.length === 0
			? draw
			: sql`case ${step} ${sql.join(tests, sql` `)} else ${draw} end`;
	// A clock step follows its own source slot. A skipped source leaves
	// NULL. Share one copy of the parser per format across the whole plan.
	const last = sql`${held}[${step} - 1]`;
	const formatted = Array.from(
		formats,
		([part, indexes]) =>
			sql`when ${member(indexes)} then case when ${last} is not null then ${p.clock(last, part)} end`,
	);
	const update = formatted.length
		? sql`case ${sql.join(formatted, sql` `)} else ${input} end`
		: input;
	// One seed and one successor per step. Make that bound visible to
	// the planner at every recursive term. Otherwise it estimates three
	// successors per iteration, multiplying the cost of nested reads
	// enough to trigger JIT even for a single, stable case. The limit
	// applies to one step only. Every reached slot still runs.
	return sql`(with recursive ${sql.id(name)}(step,held) as (
		select ${first}, array[]::text[]
		union all
		(select ${step} + 1, array_append(${held}, ${update})
		from ${sql.id(name)} where ${step} <= ${sql.lit(size)} limit 1)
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

// XPathCmpExpr returns false when either field is NaN. Postgres sorts NaN
// after all finite numbers. A NULL guard would suppress both continuations
// in the recursive plan, so keep the result two-valued.
function orderedField(a: Value, op: Value, b: Value) {
	return sql`coalesce(nullif(${a}, 'NaN'::float8) ${op} nullif(${b}, 'NaN'::float8), false)`;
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
	lt: (a, b) => orderedField(a, sql`<`, b),
	lte: (a, b) => orderedField(a, sql`<=`, b),
	gt: (a, b) => orderedField(a, sql`>`, b),
	gte: (a, b) => orderedField(a, sql`>=`, b),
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
