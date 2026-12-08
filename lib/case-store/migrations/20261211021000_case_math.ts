import { type Kysely, sql } from "kysely";

/** Core numeric functions consume binary64. Keep Java's special values in
 * a calculation even when PostgreSQL would raise a domain or range error. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE FUNCTION public.nova_case_math(op text, args double precision[])
	RETURNS double precision LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		a double precision := args[1];
		b double precision := args[2];
		n double precision;
		value double precision;
		nan constant double precision := 'NaN';
		inf constant double precision := 'Infinity';
		odd_power boolean;
	BEGIN
		IF op = 'pi' THEN RETURN pi(); END IF;
		IF op = 'min' OR op = 'max' THEN
			IF cardinality(args) = 0 THEN RETURN nan; END IF;
			value := CASE WHEN op = 'min' THEN '1.7976931348623157e308'::float8 ELSE -inf END;
			FOREACH n IN ARRAY args LOOP
				IF n IS NULL OR n = nan THEN RETURN nan; END IF;
				IF (op = 'min' AND (n < value OR (n = 0 AND value = 0 AND get_byte(float8send(n), 0) >= 128)))
					OR (op = 'max' AND (n > value OR (n = 0 AND value = 0 AND get_byte(float8send(n), 0) < 128))) THEN
					value := n;
				END IF;
			END LOOP;
			RETURN value;
		END IF;
		IF op = 'pow' THEN
			IF b = 0 THEN RETURN 1::float8; END IF;
			IF a = nan OR b = nan OR (abs(a) = 1 AND abs(b) = inf) THEN RETURN nan; END IF;
			odd_power := abs(b) < 9007199254740992::float8 AND trunc(b) = b
				AND mod(abs(trunc(b)::text::numeric), 2) = 1;
			IF a = 0 AND b < 0 THEN
				RETURN CASE WHEN odd_power AND get_byte(float8send(a), 0) >= 128 THEN -inf ELSE inf END;
			END IF;
			RETURN power(a, b);
		END IF;
		IF a IS NULL OR a = nan OR b = nan THEN RETURN nan; END IF;
		CASE op
			WHEN 'log' THEN
				IF a = 0 THEN RETURN -inf; END IF;
				RETURN ln(a);
			WHEN 'log10' THEN
				IF a = 0 THEN RETURN -inf; END IF;
				RETURN log(a);
			WHEN 'sqrt' THEN RETURN sqrt(a);
			WHEN 'exp' THEN RETURN exp(a);
			WHEN 'sin' THEN RETURN sin(a);
			WHEN 'cos' THEN RETURN cos(a);
			WHEN 'tan' THEN RETURN tan(a);
			WHEN 'asin' THEN RETURN asin(a);
			WHEN 'acos' THEN RETURN acos(a);
			WHEN 'atan' THEN RETURN atan(a);
			WHEN 'atan2' THEN RETURN atan2(a, b);
			ELSE RAISE EXCEPTION 'Unknown case calculation %', op;
		END CASE;
	EXCEPTION
		WHEN invalid_argument_for_logarithm OR invalid_argument_for_power_function THEN RETURN nan;
		WHEN numeric_value_out_of_range THEN
			IF op = 'exp' THEN RETURN CASE WHEN a < 0 THEN 0::float8 ELSE inf END; END IF;
			IF op = 'pow' THEN
				IF (abs(a) < 1 AND b > 0) OR (abs(a) > 1 AND b < 0) THEN
					RETURN CASE WHEN odd_power AND a < 0 THEN '-0'::float8 ELSE 0::float8 END;
				END IF;
				RETURN CASE WHEN odd_power AND a < 0 THEN -inf ELSE inf END;
			END IF;
			RETURN nan;
	END $$`.execute(db);
	await sql`CREATE FUNCTION public.nova_device_weighted_checklist(
		minimum double precision, maximum double precision,
		flags boolean[], weights double precision[], has_factors boolean
	) RETURNS boolean LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
	DECLARE
		nan CONSTANT double precision := 'NaN'::float8;
		total double precision := 0;
	BEGIN
		IF NOT has_factors THEN
			RAISE EXCEPTION 'weighted-checklist requires at least one factor and weight' USING ERRCODE = '22023';
		END IF;
		IF cardinality(flags) <> cardinality(weights) THEN
			RAISE EXCEPTION 'weighted-checklist: nodesets not same length' USING ERRCODE = '22023';
		END IF;
		FOR i IN 1..cardinality(flags) LOOP
			IF flags[i] THEN
				total := public.nova_device_float_math('+', total, weights[i]);
			END IF;
		END LOOP;
		RETURN total <> nan AND minimum <> nan AND maximum <> nan
			AND total >= minimum AND total <= maximum;
	END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_weighted_checklist(double precision, double precision, boolean[], double precision[], boolean)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_case_math(text, double precision[])`.execute(
		db,
	);
}
