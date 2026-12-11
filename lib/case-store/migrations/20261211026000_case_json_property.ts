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
		ascii_digits text;
		mantissa numeric := 0;
		i int;
		digit_block constant int[] := ARRAY[
			48, 1632, 1776, 1984, 2406, 2534, 2662, 2790, 2918, 3046, 3174, 3302,
			3430, 3558, 3664, 3792, 3872, 4160, 4240, 6112, 6160, 6470, 6608, 6784,
			6800, 6992, 7088, 7232, 7248, 42528, 43216, 43264, 43472, 43504, 43600,
			44016, 65296
		];
	BEGIN
		IF input !~ '^[0-9-]' THEN RETURN NULL; END IF;
		IF input = '-0' THEN RETURN '-0.0'; END IF;
		-- BigInteger(String) and BigDecimal(String) read each char through
		-- Character.digit(c, 10), which takes every BMP decimal digit Java 17
		-- knows (1٢ is 12). JSONObject's own first-character and leading-zero
		-- tests, and its Double.valueOf fallback, read ASCII only.
		SELECT string_agg(coalesce((
				SELECT chr(48 + ascii(ch) - b) FROM unnest(digit_block) AS b
				WHERE ascii(ch) >= b AND ascii(ch) < b + 10), ch), '' ORDER BY ordinal)
			INTO ascii_digits
			FROM regexp_split_to_table(input, '') WITH ORDINALITY AS characters(ch, ordinal);
		IF input !~ '[.eE]' THEN
			IF input ~ '^-?0[0-9]' OR ascii_digits !~ '^-?[0-9]+$' THEN RETURN NULL; END IF;
			digits := ltrim(ltrim(ascii_digits, '-'), '0');
			IF digits = '' THEN RETURN '0'; END IF;
			RETURN CASE WHEN left(ascii_digits, 1) = '-' THEN '-' ELSE '' END || digits;
		END IF;
		parts := regexp_match(ascii_digits, '^(-?)(?:([0-9]+)(?:[.]([0-9]*))?|[.]([0-9]+))(?:[eE]([+-]?[0-9]+))?$');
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
		IF ascii_digits <> input THEN RETURN NULL; END IF;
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

	// One string or unquoted token of the permissive JSONObject grammar,
	// starting at its first unit. A string keeps its Java units, lone
	// surrogate escapes included.
	await sql`CREATE FUNCTION public.nova_device_json_scalar(
		input bytea, start_at int,
		OUT next_at int, OUT token_kind text, OUT value bytea
	) LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $fn$
	DECLARE
		at_index int := start_at + 1;
		c int := public.nova_device_json_unit(input, start_at);
		quote int;
		bare text;
		code int;
		digit int;
		negative boolean;
		i int;
		delimiters constant int[] := ARRAY[44,58,93,125,47,92,34,91,123,59,61,35];
		digit_block constant int[] := ARRAY[
			48, 1632, 1776, 1984, 2406, 2534, 2662, 2790, 2918, 3046, 3174, 3302,
			3430, 3558, 3664, 3792, 3872, 4160, 4240, 6112, 6160, 6470, 6608, 6784,
			6800, 6992, 7088, 7232, 7248, 42528, 43216, 43264, 43472, 43504, 43600,
			44016, 65296
		];
	BEGIN
		IF c IN (34, 39) THEN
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
						-- JSONTokener reads the next four units with
						-- Integer.parseInt(s, 16) and casts the int to a char: a
						-- leading sign, then units Character.digit(c, 16) reads (a
						-- BMP decimal digit, or a to f in ASCII or full width).
						code := 0;
						negative := false;
						FOR i IN 0..3 LOOP
							c := public.nova_device_json_unit(input, at_index + i);
							IF i = 0 AND c IN (43, 45) THEN
								negative := c = 45;
								CONTINUE;
							END IF;
							digit := CASE WHEN c BETWEEN 65 AND 70 THEN c - 55
								WHEN c BETWEEN 97 AND 102 THEN c - 87
								WHEN c BETWEEN 65313 AND 65318 THEN c - 65303
								WHEN c BETWEEN 65345 AND 65350 THEN c - 65335 END;
							IF digit IS NULL THEN
								SELECT c - b INTO digit FROM unnest(digit_block) AS b
								WHERE c >= b AND c < b + 10;
							END IF;
							IF digit IS NULL THEN RAISE invalid_text_representation; END IF;
							code := code * 16 + digit;
						END LOOP;
						IF negative THEN code := (65536 - code) % 65536; END IF;
						value := value || decode(lpad(to_hex(code), 4, '0'), 'hex');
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
			RETURN;
		END IF;
		IF c < 32 OR c = ANY(delimiters) THEN RAISE invalid_text_representation; END IF;
		LOOP
			c := public.nova_device_json_unit(input, at_index);
			EXIT WHEN c < 32 OR c = ANY(delimiters);
			at_index := at_index + 1;
		END LOOP;
		value := public.nova_device_utf16_java_trim(substring(input from start_at * 2 + 1 for (at_index - start_at) * 2));
		bare := public.nova_device_utf16_text(value);
		bare := CASE WHEN lower(bare COLLATE "C") IN ('true', 'false', 'null') THEN lower(bare COLLATE "C")
			ELSE public.nova_device_json_number(bare) END;
		token_kind := CASE WHEN bare IS NULL THEN 'string' ELSE 'atom' END;
		IF bare IS NOT NULL THEN value := public.nova_device_utf16(bare); END IF;
		next_at := at_index;
	END $fn$`.execute(db);

	// Parse the permissive JSONObject grammar rather than casting to jsonb.
	// Scan all containers for syntax and duplicate names, even after a match.
	// Containers open onto an explicit stack, so how deep a value nests costs
	// no Postgres stack. org.json reads any depth its thread's stack holds and
	// answers blank past it (it turns the StackOverflowError into a
	// JSONException), a depth each platform's stack sets: thousands on a
	// default Java thread.
	await sql`CREATE FUNCTION public.nova_device_json_read(
		input bytea, start_at int, target bytea,
		OUT next_at int, OUT token_kind text, OUT value bytea
	) LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $fn$
	DECLARE
		at_index int := start_at;
		c int;
		item record;
		depth int := 0;
		closers int[] := '{}';
		firsts boolean[] := '{}';
		key_floors int[] := '{}';
		keys bytea[] := '{}';
		key bytea;
		after_value boolean;
	BEGIN
		LOOP
			-- A value starts here, after any whitespace.
			LOOP
				c := public.nova_device_json_unit(input, at_index);
				EXIT WHEN c > 32 OR c = 0;
				at_index := at_index + 1;
			END LOOP;
			IF c = 123 OR c = 91 THEN
				depth := depth + 1;
				closers[depth] := CASE WHEN c = 123 THEN 125 ELSE 93 END;
				firsts[depth] := true;
				key_floors[depth] := coalesce(array_length(keys, 1), 0);
				IF depth = 1 THEN
					token_kind := CASE WHEN c = 123 THEN 'object' ELSE 'array' END;
				END IF;
				at_index := at_index + 1;
				after_value := false;
			ELSE
				SELECT * INTO item FROM public.nova_device_json_scalar(input, at_index);
				at_index := item.next_at;
				IF depth = 0 THEN
					token_kind := item.token_kind;
					value := item.value;
					next_at := at_index;
					RETURN;
				END IF;
				IF depth = 1 AND closers[1] = 125 AND key = target AND item.token_kind = 'string' THEN
					value := item.value;
				END IF;
				after_value := true;
			END IF;
			-- Separators and closings, up to the start of the next value.
			LOOP
				c := public.nova_device_json_unit(input, at_index);
				WHILE c BETWEEN 1 AND 32 LOOP
					at_index := at_index + 1;
					c := public.nova_device_json_unit(input, at_index);
				END LOOP;
				IF after_value AND c <> closers[depth] THEN
					IF c <> 44 AND (closers[depth] = 93 OR c <> 59) THEN RAISE invalid_text_representation; END IF;
					at_index := at_index + 1;
					c := public.nova_device_json_unit(input, at_index);
					WHILE c BETWEEN 1 AND 32 LOOP
						at_index := at_index + 1;
						c := public.nova_device_json_unit(input, at_index);
					END LOOP;
				END IF;
				after_value := false;
				-- A closing ends the container. In an array so does a comma right
				-- after a separating comma, which JSONArray's non-strict syntax
				-- check consumes: '[1,,}' reads as the array [1], and the object
				-- around it then reads the '}'.
				IF c = closers[depth] OR (closers[depth] = 93 AND c = 44 AND NOT firsts[depth]) THEN
					at_index := at_index + 1;
					keys := keys[1:key_floors[depth]];
					depth := depth - 1;
					IF depth = 0 THEN
						next_at := at_index;
						RETURN;
					END IF;
					after_value := true;
					CONTINUE;
				END IF;
				IF closers[depth] = 125 THEN
					IF c IN (123, 91) THEN RAISE invalid_text_representation; END IF;
					SELECT * INTO item FROM public.nova_device_json_scalar(input, at_index);
					IF item.value = ANY(keys[key_floors[depth] + 1:array_length(keys, 1)]) THEN
						RAISE invalid_text_representation;
					END IF;
					keys := array_append(keys, item.value);
					IF depth = 1 THEN key := item.value; END IF;
					at_index := item.next_at;
					c := public.nova_device_json_unit(input, at_index);
					WHILE c BETWEEN 1 AND 32 LOOP
						at_index := at_index + 1;
						c := public.nova_device_json_unit(input, at_index);
					END LOOP;
					IF c <> 58 THEN RAISE invalid_text_representation; END IF;
					at_index := at_index + 1;
				ELSIF c = 44 AND firsts[depth] THEN
					-- A leading comma is an element (JSONObject.NULL).
					firsts[depth] := false;
					at_index := at_index + 1;
					CONTINUE;
				END IF;
				firsts[depth] := false;
				EXIT;
			END LOOP;
		END LOOP;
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
	await sql`DROP FUNCTION public.nova_device_json_scalar(bytea, int)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_device_json_number(text)`.execute(db);
	await sql`DROP FUNCTION public.nova_device_json_unit(bytea, int)`.execute(db);
}
