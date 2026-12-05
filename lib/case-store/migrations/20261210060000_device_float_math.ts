import { type Kysely, sql } from "kysely";

/** JavaRosa uses IEEE binary64. PostgreSQL performs the same arithmetic but
 * raises on finite overflow, underflow to zero and division by zero. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE FUNCTION public.nova_device_float_math(op text, lhs double precision, rhs double precision)
	RETURNS double precision LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		negative_left boolean := get_byte(float8send(lhs), 0) >= 128;
		negative_right boolean := get_byte(float8send(rhs), 0) >= 128;
		negative boolean := negative_left <> negative_right;
		nan constant double precision := 'NaN';
		inf constant double precision := 'Infinity';
		x double precision;
		y double precision;
		scaled double precision;
	BEGIN
		IF lhs = nan OR rhs = nan THEN RETURN nan; END IF;
		CASE op
			WHEN '+' THEN RETURN lhs + rhs;
			WHEN '-' THEN RETURN lhs - rhs;
			WHEN '*' THEN RETURN lhs * rhs;
			WHEN 'div' THEN
				IF rhs <> 0 THEN RETURN lhs / rhs; END IF;
				IF lhs = 0 THEN RETURN nan; END IF;
				RETURN CASE WHEN negative THEN -inf ELSE inf END;
			WHEN 'mod' THEN
				IF abs(lhs) = inf OR rhs = 0 THEN RETURN nan; END IF;
				x := abs(lhs);
				y := abs(rhs);
				IF x < y THEN RETURN lhs; END IF;
				-- Subtract powers of two times the divisor. Every doubling,
				-- halving and subtraction is exact. The bound avoids overflow
				-- and never asks PostgreSQL to halve the smallest subnormal.
				scaled := y;
				WHILE scaled <= x - scaled LOOP scaled := scaled + scaled; END LOOP;
				LOOP
					IF x >= scaled THEN x := x - scaled; END IF;
					EXIT WHEN x < y OR scaled = y;
					scaled := scaled / 2::float8;
				END LOOP;
				RETURN CASE WHEN negative_left THEN -x ELSE x END;
			ELSE RAISE EXCEPTION 'Unknown arithmetic operation %', op;
		END CASE;
	EXCEPTION WHEN numeric_value_out_of_range THEN
		IF (op = '*' AND (abs(lhs) < 1 OR abs(rhs) < 1)) OR
		   (op = 'div' AND abs(lhs) < abs(rhs)) THEN
			RETURN CASE WHEN negative THEN '-0'::float8 ELSE 0::float8 END;
		END IF;
		IF op IN ('+', '-') THEN negative := negative_left; END IF;
		RETURN CASE WHEN negative THEN -inf ELSE inf END;
	END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_float_math(text, double precision, double precision)`.execute(
		db,
	);
}
