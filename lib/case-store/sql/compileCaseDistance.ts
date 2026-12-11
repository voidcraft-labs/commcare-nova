import { type AliasableExpression, type RawBuilder, sql } from "kysely";
import { JAVA_TRIMMED_CHARACTERS } from "./coreSortNumber";

// GeoPointData.cast parses each component with Double.parseDouble. PostgreSQL
// accepts the decimal and hexadecimal significands, but also accepts words
// Java rejects and rejects the type suffixes Java accepts.
const JAVA_FINITE = String.raw`^[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|0[xX](?:[0-9A-Fa-f]+(?:\.[0-9A-Fa-f]*)?|\.[0-9A-Fa-f]+)[pP][+-]?[0-9]+)[fFdD]?$`;

// Keep these failures independent of the case contents. Including any part
// of the value in a failing cast would send it back in PostgreSQL's error
// text.
const INVALID_COORDINATES = "nova_invalid_case_location";
const INVALID_DISTANCE_CENTER = "nova_invalid_distance_center";

function failedWith(error: unknown, marker: string): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		error.code === "22P02" &&
		error.message.endsWith(`"${marker}"`)
	);
}

export function isInvalidCaseLocationError(error: unknown): boolean {
	return failedWith(error, INVALID_COORDINATES);
}

/** A list filter's distance test met a center Core cannot read as a point
 *  (`compileCoreDistance`). */
export function isInvalidDistanceCenterError(error: unknown): boolean {
	return failedWith(error, INVALID_DISTANCE_CENTER);
}

/** A valid significand whose conversion PostgreSQL calls out of range is
 * either too small or too large. The position of its first nonzero digit and
 * the written exponent distinguish the two. Decimal digits contribute one
 * decimal power each and hexadecimal digits four binary powers each. */
const rangeValue = sql`(
	select case when exponent + places * radix > 0 then 'Infinity'::float8 else 0::float8 end
		* case when left(number, 1) = '-' then -1 else 1 end
	from (select regexp_split_to_array(regexp_replace(ltrim(number, '+-'), '^0[xX]', ''),
			case when hexadecimal then '[pP]' else '[eE]' end) as parts,
			case when hexadecimal then 4 else 1 end as radix) as digits
	cross join lateral (select split_part(parts[1], '.', 1) as whole,
			replace(parts[1], '.', '') as significand,
			ltrim(ltrim(coalesce(parts[2], '0'), '+-'), '0') as exponent_digits) as magnitude
	cross join lateral (select length(whole)::bigint - length(significand)
			+ length(ltrim(significand, '0')) - 1 as places,
			case when length(exponent_digits) > 10 then 100000000000::bigint
				else coalesce(nullif(exponent_digits, ''), '0')::bigint end
			* case when left(parts[2], 1) = '-' then -1 else 1 end as exponent) as powers
)`;

/** Each component of `raw` as `GeoPointData.cast` parses it with
 * `Double.parseDouble`, failing with `marker` where Java would. The complete
 * array is parsed even where a component is altitude or accuracy. CommCare's
 * DataUtil splits only runs of spaces, and a leading space leaves an empty
 * component. Only trailing spaces are discarded. */
function corePoint(
	raw: RawBuilder<unknown>,
	marker: string,
): RawBuilder<unknown> {
	return sql`array(
		select case
			when spelling in ('NaN', '+NaN', '-NaN') then 'NaN'::float8
			when spelling in ('Infinity', '+Infinity') then 'Infinity'::float8
			when spelling = '-Infinity' then '-Infinity'::float8
			when spelling !~ ${JAVA_FINITE} then (${marker}::text || left(spelling, 0))::float8
			when pg_input_is_valid(number, 'double precision') then number::float8
			else ${rangeValue}
		end
		from unnest(regexp_split_to_array(rtrim(${raw}, ' '), ' +')) with ordinality as component(token, position)
		cross join lateral (select btrim(token, ${JAVA_TRIMMED_CHARACTERS}) as spelling) as trimmed
		cross join lateral (select rtrim(spelling, 'fFdD') as number, ltrim(spelling, '+-') as unsigned) as lexical
		cross join lateral (select unsigned ~ '^0[xX]' as hexadecimal) as base
		order by position
	)`;
}

// PostgreSQL throws where a nonzero product or quotient rounds to zero, which
// Java's arithmetic flushes silently. Every component nearer zero than 1e-100
// degrees enters as zero instead: then no step below can round to zero, and
// the change sits far below any distance a list rounds or tests.
const flushed = (component: RawBuilder<unknown>) =>
	sql`(case when abs(${component}) < 1e-100::float8 then 0::float8 else ${component} end)`;

/** `GeoPointUtils.havDistance` over the radians `latitude`, `fix_latitude`
 * and `delta_longitude`. */
const HAVERSINE = sql`power(sin((latitude - fix_latitude) / 2), 2)
	+ power(sin(delta_longitude / 2), 2) * cos(latitude) * cos(fix_latitude)`;

/**
 * Core's `distance(from, to)` in metres, unrounded, as
 * `XPathDistanceFunc.distance` computes it: -1 where either text is blank;
 * otherwise each cast by `GeoPointData.cast`, which fails on fewer than two
 * or more than four components and on a component `Double.parseDouble`
 * refuses, and the two points' `GeoPointUtils.computeDistanceBetween`, NaN
 * where a coordinate is not finite. A failure raises
 * `isInvalidDistanceCenterError`: the one caller casts a `from` its own test
 * already read as a point, so only `to`, a distance test's center, fails.
 */
export function compileCoreDistance(
	from: AliasableExpression<unknown>,
	to: AliasableExpression<unknown>,
): RawBuilder<number> {
	const invalid = sql`(${INVALID_DISTANCE_CENTER}::text || left(from_raw, 0))::float8`;
	return sql<number>`(select case when from_raw = '' or to_raw = '' then -1::float8 else
		(select case
			when cardinality(origin) not between 2 and 4 or cardinality(target) not between 2 and 4
				then ${invalid}
			when not (abs(origin[1]) < 'Infinity'::float8 and abs(origin[2]) < 'Infinity'::float8
				and abs(target[1]) < 'Infinity'::float8 and abs(target[2]) < 'Infinity'::float8)
				then 'NaN'::float8
			else (select case when hav >= 0 and sqrt(greatest(hav, 0)) <= 1
				then 6371009 * (2 * asin(sqrt(hav))) else 'NaN'::float8 end
				from (select ${HAVERSINE} as hav) as distance)
		end
		from (select ${corePoint(sql.ref("from_raw"), INVALID_DISTANCE_CENTER)} as origin,
			${corePoint(sql.ref("to_raw"), INVALID_DISTANCE_CENTER)} as target) as parsed
		cross join lateral (select radians(${flushed(sql`origin[1]`)}) as latitude,
			radians(${flushed(sql`target[1]`)}) as fix_latitude,
			radians(${flushed(sql`origin[2]`)}) - radians(${flushed(sql`target[2]`)}) as delta_longitude) as angles)
		end from (select coalesce((${from})::text, '') as from_raw,
			coalesce((${to})::text, '') as to_raw offset 0) as source)`;
}

/** HQ's distance sort sentinel and Core's GeoPointUtils haversine, in whole
 * metres. Read the original device value, including related-case reads.
 * The worker position is one bound parameter and travels only with this read. */
export function compileCaseDistance(
	value: AliasableExpression<unknown>,
	viewerLocation: string | null | undefined,
	mode: "sort" | "display" = "sort",
) {
	if (mode === "display" && !viewerLocation) return sql<string>`''::text`;
	const blank = mode === "display" ? "" : "2147483647";
	const invalid = mode === "display" ? "NaN km" : "NaN";
	if (!viewerLocation)
		return sql<string>`(case when coalesce((${value})::text, '') = '' then '2147483647' else '-1' end)`;

	const point = corePoint(sql.ref("raw"), INVALID_COORDINATES);
	// The server obtained the worker's fix from validated coordinates. Core's
	// Math functions return NaN for nonfinite arguments or a square root outside
	// asin's domain, where PostgreSQL would throw and lose the whole list, and
	// tiny components enter flushed (`flushed`), so the result is Core's to the
	// metre.
	const metres = sql`6371009 * (2 * asin(sqrt(hav)))`;
	const projected =
		mode === "sort"
			? sql`floor(${metres} + 0.5)::bigint::text`
			: sql`(floor(${metres} / 100 + 0.5) / 10)::text || ' km'`;
	return sql<string>`(select case when coalesce(raw, '') = '' then ${blank}::text else
		(select case
			when cardinality(coordinates) not between 2 and 4 then
				(${INVALID_COORDINATES}::text || left(raw, 0))::float8::text
			when not (abs(coordinates[1]) < 'Infinity'::float8 and abs(coordinates[2]) < 'Infinity'::float8)
				then ${invalid}::text
			else (select case when hav >= 0 and sqrt(greatest(hav, 0)) <= 1
				then ${projected} else ${invalid}::text end
				from (select ${HAVERSINE} as hav) as distance)
		end
		from (select ${point} as coordinates) as parsed
		cross join lateral (select radians(${flushed(sql`coordinates[1]`)}) as latitude,
			radians(${flushed(sql`fix[1]`)}) as fix_latitude,
			radians(${flushed(sql`coordinates[2]`)}) - radians(${flushed(sql`fix[2]`)}) as delta_longitude) as angles)
		end from (select (${value})::text as raw, regexp_split_to_array(${viewerLocation}::text, ' +')::float8[] as fix) as source)`;
}
