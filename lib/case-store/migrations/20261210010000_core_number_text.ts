import { type Kysely, sql } from "kysely";

/** JavaRosa recalculates an untyped numeric answer as IntegerData, LongData,
 * or DecimalData before it writes the case property. */
export async function up(db: Kysely<unknown>): Promise<void> {
	// The untyped destination bind recalculates a number through JavaRosa's
	// IntegerData/LongData/DecimalData before it becomes a case property.
	await sql`CREATE FUNCTION public.nova_case_number_text(value float8) RETURNS text
	LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $fn$
		SELECT CASE WHEN value NOT IN ('Infinity'::float8, '-Infinity'::float8, 'NaN'::float8)
			AND abs(value - integral::float8) < 1e-9 THEN integral::text
			ELSE public.nova_device_decimal_text(value) END
		FROM (SELECT CASE WHEN value >= '9223372036854775808'::float8 THEN '9223372036854775807'::bigint
			WHEN value <= '-9223372036854775808'::float8 THEN '-9223372036854775808'::bigint
			ELSE trunc(value)::bigint END AS integral) AS java_long
	$fn$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_case_number_text(float8)`.execute(db);
}
