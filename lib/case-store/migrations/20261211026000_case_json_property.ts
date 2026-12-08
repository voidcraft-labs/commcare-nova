import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE FUNCTION public.nova_device_json_unit(input bytea, at_index int)
	RETURNS int LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $fn$
		SELECT CASE WHEN at_index * 2 + 1 < octet_length(input)
			THEN get_byte(input, at_index * 2) * 256 + get_byte(input, at_index * 2 + 1)
			ELSE 0 END
	$fn$`.execute(db);

	// JSONObject interprets unquoted numeric keys by Number.toString and
	// accepts unquoted strings that do not parse as numbers or keywords.
	await sql`CREATE FUNCTION public.nova_device_json_number(input text)
	RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $fn$
	DECLARE
		parts text[];
		negative text;
		fraction text;
		digits text;
		exponent bigint;
		scale bigint;
		adjusted bigint;
		point int;
		double_text text;
		hex_digits text;
		mantissa numeric := 0;
		i int;
	BEGIN
		IF input !~ '^[0-9-]' THEN RETURN NULL; END IF;
		IF input = '-0' THEN RETURN '-0.0'; END IF;
		IF input !~ '[.eE]' THEN
			RETURN CASE WHEN input ~ '^-?(0|[1-9][0-9]*)$' THEN input END;
		END IF;
		parts := regexp_match(input, '^(-?)(?:([0-9]+)(?:[.]([0-9]*))?|[.]([0-9]+))(?:[eE]([+-]?[0-9]+))?$');
		IF parts IS NOT NULL THEN
			negative := parts[1];
			fraction := coalesce(parts[3], parts[4], '');
			digits := coalesce(nullif(ltrim(coalesce(parts[2], '') || fraction, '0'), ''), '0');
			BEGIN
				exponent := coalesce(parts[5], '0')::bigint;
				IF exponent BETWEEN -2147483648 AND 2147483647 THEN
					scale := length(fraction) - exponent;
				END IF;
			EXCEPTION WHEN numeric_value_out_of_range THEN
				scale := NULL;
			END;
			IF scale BETWEEN -2147483648 AND 2147483647 THEN
				IF digits = '0' AND negative = '-' THEN RETURN '-0.0'; END IF;
				adjusted := length(digits) - 1 - scale;
				IF scale >= 0 AND adjusted >= -6 THEN
					IF scale = 0 THEN RETURN negative || digits; END IF;
					point := length(digits) - scale;
					IF point <= 0 THEN RETURN negative || '0.' || repeat('0', -point) || digits; END IF;
					RETURN negative || left(digits, point) || '.' || substr(digits, point + 1);
				END IF;
				RETURN negative || left(digits, 1) ||
					CASE WHEN length(digits) > 1 THEN '.' || substr(digits, 2) ELSE '' END ||
					'E' || CASE WHEN adjusted >= 0 THEN '+' ELSE '' END || adjusted::text;
			END IF;
		END IF;
		double_text := regexp_replace(input, '[fFdD]$', '');
		parts := regexp_match(double_text, '^(-?)(?:([0-9]+)(?:[.]([0-9]*))?|[.]([0-9]+))(?:[eE]([+-]?[0-9]+))?$');
		IF parts IS NULL THEN
			parts := regexp_match(double_text, '^(-?)0[xX]([0-9a-fA-F]*)(?:[.]([0-9a-fA-F]*))?[pP]([+-]?[0-9]+)$');
			IF parts IS NULL THEN RETURN NULL; END IF;
			fraction := coalesce(parts[3], '');
			hex_digits := lower(parts[2] || fraction);
			IF hex_digits = '' THEN RETURN NULL; END IF;
			digits := ltrim(hex_digits, '0');
			IF digits = '' THEN RETURN parts[1] || '0.0'; END IF;
			BEGIN
				exponent := parts[4]::bigint;
			EXCEPTION WHEN numeric_value_out_of_range THEN
				RETURN CASE WHEN left(parts[4], 1) = '-' THEN parts[1] || '0.0' END;
			END;
			IF exponent > 2147483647 THEN RETURN NULL; END IF;
			IF exponent < -2147483648 THEN RETURN parts[1] || '0.0'; END IF;
			exponent := exponent - 4::bigint * length(fraction);
			adjusted := exponent + 4::bigint * (length(digits) - 1);
			IF adjusted > 1023 THEN RETURN NULL; END IF;
			IF adjusted < -1078 THEN RETURN parts[1] || '0.0'; END IF;
			FOR i IN 1..length(digits) LOOP
				mantissa := mantissa * 16 + strpos('0123456789abcdef', substr(digits, i, 1)) - 1;
			END LOOP;
			-- 2^n is exact when positive. For negative powers the equivalent
			-- scaled integer 5^(-n) keeps the complete decimal before rounding.
			IF exponent < 0 THEN
				double_text := parts[1] || (mantissa * power(5::numeric, -exponent))::text || 'e' || exponent::text;
			ELSE
				double_text := parts[1] || (mantissa * power(2::numeric, exponent))::text;
			END IF;
		END IF;
		IF pg_input_is_valid(double_text, 'double precision') THEN
			RETURN public.nova_device_decimal_text(double_text::float8);
		END IF;
		-- PostgreSQL's string cast rejects underflow while Java retains zero.
		IF parts IS NOT NULL THEN
			BEGIN
				IF abs(double_text::numeric) < '2.4703282292062327208e-324'::numeric THEN
					RETURN CASE WHEN left(double_text, 1) = '-' THEN '-0.0' ELSE '0.0' END;
				END IF;
			EXCEPTION WHEN numeric_value_out_of_range THEN
				IF double_text ~ '[eE]-[0-9]+$' THEN
					RETURN CASE WHEN left(double_text, 1) = '-' THEN '-0.0' ELSE '0.0' END;
				END IF;
			END;
		END IF;
		RETURN NULL;
	END $fn$`.execute(db);

	// Parse the permissive JSONObject grammar rather than casting to jsonb.
	// Retain original Java string units, including lone surrogate escapes.
	// Scan all containers for syntax and duplicate names, even after a match.
	await sql`CREATE FUNCTION public.nova_device_json_read(
		input bytea, start_at int, target bytea,
		OUT next_at int, OUT token_kind text, OUT value bytea
	) LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $fn$
	DECLARE
		at_index int := start_at;
		c int;
		start_token int;
		quote int;
		hex text;
		bare text;
		key bytea;
		keys bytea[] := '{}';
		item record;
		first_element boolean := true;
		delimiters constant int[] := ARRAY[44,58,93,125,47,92,34,91,123,59,61,35];
	BEGIN
		LOOP
			c := public.nova_device_json_unit(input, at_index);
			EXIT WHEN c > 32 OR c = 0;
			at_index := at_index + 1;
		END LOOP;
		at_index := at_index + 1;
		IF c = 123 OR c = 91 THEN
			token_kind := CASE WHEN c = 123 THEN 'object' ELSE 'array' END;
			quote := CASE WHEN c = 123 THEN 125 ELSE 93 END;
			LOOP
				c := public.nova_device_json_unit(input, at_index);
				WHILE c BETWEEN 1 AND 32 LOOP
					at_index := at_index + 1;
					c := public.nova_device_json_unit(input, at_index);
				END LOOP;
				EXIT WHEN c = quote;
				IF token_kind = 'object' THEN
					SELECT * INTO item FROM public.nova_device_json_read(input, at_index, NULL);
					IF item.token_kind NOT IN ('string', 'atom') THEN RAISE invalid_text_representation; END IF;
					key := item.value;
					IF key = ANY(keys) THEN RAISE invalid_text_representation; END IF;
					keys := array_append(keys, key);
					at_index := item.next_at;
					c := public.nova_device_json_unit(input, at_index);
					WHILE c BETWEEN 1 AND 32 LOOP
						at_index := at_index + 1;
						c := public.nova_device_json_unit(input, at_index);
					END LOOP;
					IF c <> 58 THEN RAISE invalid_text_representation; END IF;
					at_index := at_index + 1;
				ELSIF c = 44 AND first_element THEN
					first_element := false;
					at_index := at_index + 1;
					CONTINUE;
				END IF;
				SELECT * INTO item FROM public.nova_device_json_read(input, at_index, NULL);
				first_element := false;
				IF key = target AND item.token_kind = 'string' THEN value := item.value; END IF;
				at_index := item.next_at;
				c := public.nova_device_json_unit(input, at_index);
				WHILE c BETWEEN 1 AND 32 LOOP
					at_index := at_index + 1;
					c := public.nova_device_json_unit(input, at_index);
				END LOOP;
				EXIT WHEN c = quote;
				IF c <> 44 AND (token_kind = 'array' OR c <> 59) THEN RAISE invalid_text_representation; END IF;
				at_index := at_index + 1;
			END LOOP;
			next_at := at_index + 1;
		ELSIF c IN (34, 39) THEN
			token_kind := 'string';
			quote := c;
			value := ''::bytea;
			LOOP
				c := public.nova_device_json_unit(input, at_index);
				at_index := at_index + 1;
				EXIT WHEN c = quote;
				IF c IN (0, 10, 13) THEN RAISE invalid_text_representation; END IF;
				IF c = 92 THEN
					c := public.nova_device_json_unit(input, at_index);
					at_index := at_index + 1;
					IF c = 117 THEN
						hex := public.nova_device_utf16_text(substring(input from 2 * at_index + 1 for 8));
						IF hex !~ '^[0-9a-fA-F]{4}$' THEN RAISE invalid_text_representation; END IF;
						value := value || decode(hex, 'hex');
						at_index := at_index + 4;
						CONTINUE;
					END IF;
					c := CASE c WHEN 98 THEN 8 WHEN 102 THEN 12 WHEN 110 THEN 10 WHEN 114 THEN 13 WHEN 116 THEN 9
						WHEN 34 THEN 34 WHEN 39 THEN 39 WHEN 47 THEN 47 WHEN 92 THEN 92 END;
					IF c IS NULL THEN RAISE invalid_text_representation; END IF;
				END IF;
				value := value || decode(lpad(to_hex(c), 4, '0'), 'hex');
			END LOOP;
			next_at := at_index;
		ELSE
			IF c < 32 OR c = ANY(delimiters) THEN RAISE invalid_text_representation; END IF;
			start_token := at_index - 1;
			LOOP
				c := public.nova_device_json_unit(input, at_index);
				EXIT WHEN c < 32 OR c = ANY(delimiters);
				at_index := at_index + 1;
			END LOOP;
			value := public.nova_device_utf16_java_trim(substring(input from start_token * 2 + 1 for (at_index - start_token) * 2));
			bare := public.nova_device_utf16_text(value);
			bare := CASE WHEN lower(bare COLLATE "C") IN ('true', 'false', 'null') THEN lower(bare COLLATE "C")
				ELSE public.nova_device_json_number(bare) END;
			token_kind := CASE WHEN bare IS NULL THEN 'string' ELSE 'atom' END;
			IF bare IS NOT NULL THEN value := public.nova_device_utf16(bare); END IF;
			next_at := at_index;
		END IF;
	END $fn$`.execute(db);

	await sql`CREATE FUNCTION public.nova_device_json_property(input bytea, property bytea)
	RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $fn$
	DECLARE parsed record;
	BEGIN
		SELECT * INTO parsed FROM public.nova_device_json_read(input, 0, property);
		RETURN CASE WHEN parsed.token_kind = 'object' THEN coalesce(parsed.value, ''::bytea)
			ELSE ''::bytea END;
	EXCEPTION
		WHEN invalid_text_representation OR character_not_in_repertoire OR program_limit_exceeded THEN
			RETURN ''::bytea;
	END $fn$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_json_property(bytea, bytea)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_device_json_read(bytea, int, bytea)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_device_json_number(text)`.execute(db);
	await sql`DROP FUNCTION public.nova_device_json_unit(bytea, int)`.execute(db);
}
