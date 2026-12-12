import { type AliasableExpression, sql } from "kysely";
import type { InstantFields } from "@/lib/domain/expression/instantFields";
import { bindOnce } from "./bindOnce";
import {
	JAVA_TRIMMED_CHARACTERS,
	PLAIN_DECIMAL_PATTERN,
} from "./coreSortNumber";

type Value = AliasableExpression<unknown>;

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
	length: (s) => sql`length(${s})`,
	piece: (s, start, end) =>
		end === undefined
			? sql`substr((${s})::text, ${sql.lit(start + 1)})`
			: sql`coalesce(substring((${s})::text from ${`^.{${start}}(.{${end - start}})`}), '')`,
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
