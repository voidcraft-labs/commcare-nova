import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	// Core stores the divisors as signed Java longs, including when a
	// wide fixed-width alphabet crosses the signed 64-bit boundary.
	await sql`CREATE FUNCTION public.nova_device_wrapped_long(value numeric)
	RETURNS bigint LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
		SELECT (mod(mod(value + 9223372036854775808, 18446744073709551616)
			+ 18446744073709551616, 18446744073709551616) - 9223372036854775808)::bigint
	$$`.execute(db);
	await sql`CREATE FUNCTION public.nova_device_id_compress(
		input int, growth bytea, lead bytea, body bytea, body_count int
	) RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		growth_base int := octet_length(growth) / 2;
		lead_base int := octet_length(lead) / 2;
		body_base int := octet_length(body) / 2;
		fixed_size bigint;
		growth_count int := 0;
		width int;
		divisors bigint[];
		radix int;
		i int;
		digit bigint;
		remaining bigint := input;
		alphabet bytea;
		output bytea := ''::bytea;
	BEGIN
		IF growth_base = 0 OR lead_base = 0 THEN
			RAISE EXCEPTION 'ID compression needs growth and lead symbols' USING ERRCODE = '22023';
		END IF;
		FOR i IN 1..growth_base LOOP
			IF public.nova_device_utf16_index(lead, substring(growth from i * 2 - 1 for 2)) >= 0 THEN
				RAISE EXCEPTION 'ID compression growth and lead symbols overlap' USING ERRCODE = '22023';
			END IF;
		END LOOP;
		IF input < 0 OR body_count < 0 THEN
			RAISE EXCEPTION 'ID compression needs a nonnegative number and width' USING ERRCODE = '22023';
		END IF;
		BEGIN
			fixed_size := least(trunc(power(body_base::float8, body_count)::numeric), 9223372036854775807)::bigint;
		EXCEPTION WHEN numeric_value_out_of_range THEN
			fixed_size := 9223372036854775807;
		END;
		fixed_size := public.nova_device_wrapped_long(fixed_size::numeric * lead_base);
		IF input >= fixed_size THEN
			IF fixed_size = 0 THEN RAISE division_by_zero; END IF;
			IF input / fixed_size = 0 THEN
				RAISE EXCEPTION 'ID compression range overflowed' USING ERRCODE = '22023';
			END IF;
			IF growth_base = 1 AND input / fixed_size >= 1 THEN
				RAISE EXCEPTION 'ID compression cannot grow with one growth symbol' USING ERRCODE = '22023';
			END IF;
			growth_count := 1;
			IF input / fixed_size > 0 AND growth_base > 1 THEN
				growth_count := floor(ln((input / fixed_size)::float8) / ln(growth_base::float8))::int + 1;
			END IF;
		END IF;
		width := growth_count + 1 + body_count;
		divisors := array_fill(1::bigint, ARRAY[width]);
		FOR i IN REVERSE (width - 1)..1 LOOP
			radix := CASE WHEN i + 1 <= growth_count THEN growth_base
				WHEN i = growth_count THEN lead_base ELSE body_base END;
			divisors[i] := public.nova_device_wrapped_long(divisors[i + 1]::numeric * radix);
		END LOOP;
		FOR i IN 1..width LOOP
			alphabet := CASE WHEN i <= growth_count THEN growth
				WHEN i = growth_count + 1 THEN lead ELSE body END;
			digit := greatest(-2147483648, least(2147483647, remaining / divisors[i]));
			remaining := mod(remaining, divisors[i]);
			IF digit < 0 OR digit >= octet_length(alphabet) / 2 THEN
				RAISE EXCEPTION 'ID compression produced a digit outside its alphabet' USING ERRCODE = '22023';
			END IF;
			output := output || substring(alphabet from (2 * digit + 1)::int for 2);
		END LOOP;
		RETURN output;
	END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_id_compress(int, bytea, bytea, bytea, int)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_device_wrapped_long(numeric)`.execute(db);
}
