import { type Kysely, sql } from "kysely";
import caseRules from "./20261211001000_hq_fuzzy_case_rules.json";
import javaRules from "./20261211001000_hq_java_lowercase.json";

// Lucene 7.7.3 CharTokenizer uses OpenJDK 17 Character.isWhitespace.
const tokenBreak =
	"[\t\n\u000B\f\r\u001C-\u001F \u1680\u2000-\u2006\u2008-\u200A\u2028\u2029\u205F\u3000]+";
const supplementary = `[${String.fromCodePoint(0x10000)}-${String.fromCodePoint(0x10ffff)}]`;
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql
		.raw(`
		CREATE FUNCTION nova_hq_python_lower(value text) RETURNS text
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
		SET search_path = pg_catalog AS $lower$
		DECLARE
			letters text[];
			lowered text[];
			i integer;
			previous integer;
			following integer;
			cased constant text := ${quote(caseRules.cased)};
			ignorable constant text := ${quote(caseRules.ignorable)};
		BEGIN
			-- Only capital sigma needs neighboring characters. Inspect the
			-- original letter array and write the result to a separate string.
			IF strpos(value, 'Σ') > 0 THEN
				letters := string_to_array(value, NULL);
				lowered := letters;
				FOR i IN 1..cardinality(letters) LOOP
					IF letters[i] = 'Σ' THEN
						previous := i - 1;
						WHILE previous > 0 AND strpos(ignorable, letters[previous]) > 0 LOOP
							previous := previous - 1;
						END LOOP;
						IF previous > 0 AND strpos(cased, letters[previous]) > 0 THEN
							following := i + 1;
							WHILE following <= cardinality(letters) AND strpos(ignorable, letters[following]) > 0 LOOP
								following := following + 1;
							END LOOP;
							IF following > cardinality(letters) OR strpos(cased, letters[following]) = 0 THEN
								lowered[i] := 'ς';
							END IF;
						END IF;
					END IF;
				END LOOP;
				value := array_to_string(lowered, '');
			END IF;
			RETURN translate(replace(value, 'İ', 'i̇'), ${quote(caseRules.source)}, ${quote(caseRules.lowercase)});
		END
		$lower$;
	`)
		.execute(db);
	await sql
		.raw(`
		CREATE FUNCTION nova_hq_java_lower(value text) RETURNS text
		LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
		SET search_path = pg_catalog AS $java$
			SELECT translate(value, ${quote(javaRules.source)}, ${quote(javaRules.lowercase)})
		$java$;
	`)
		.execute(db);
	await sql
		.raw(`
		CREATE FUNCTION nova_hq_index_words(value text) RETURNS text[]
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
		SET search_path = pg_catalog AS $words$
		DECLARE
			words text[] := '{}';
			word text;
			letters text[];
			position integer;
			first integer;
			units integer;
			size integer;
		BEGIN
			FOREACH word IN ARRAY regexp_split_to_array(value collate "C", ${quote(tokenBreak)}) LOOP
				IF word = '' THEN CONTINUE; END IF;
				size := char_length(word);
				IF size < 128 OR (size <= 255 AND word COLLATE "C" !~ ${quote(supplementary)}) THEN
					words := array_append(words, public.nova_hq_java_lower(word));
					CONTINUE;
				END IF;
				letters := string_to_array(word, NULL);
				first := 1;
				units := 0;
				FOR position IN 1..size LOOP
					units := units + CASE WHEN octet_length(letters[position]) = 4 THEN 2 ELSE 1 END;
					-- CharTokenizer adds a whole code point before it cuts.
					IF units >= 255 OR position = size THEN
						words := array_append(words, public.nova_hq_java_lower(array_to_string(letters[first:position], '')));
						first := position + 1;
						units := 0;
					END IF;
				END LOOP;
			END LOOP;
			RETURN words;
		END
		$words$;
	`)
		.execute(db);
	await sql`
		CREATE FUNCTION public.nova_hq_python_double(value double precision) RETURNS text
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
		SET search_path = pg_catalog SET extra_float_digits = 3 AS $double$
		DECLARE
			spelling text := value::text;
			sign text := '';
			bytes bytea;
			binary_exponent integer;
			significand bigint;
			exact_value numeric;
			rounded numeric;
			other numeric;
			unit numeric;
			exponent integer;
			places integer;
			mantissa text;
			parts text[];
			digits text;
		BEGIN
			IF spelling IN ('Infinity', '-Infinity', 'NaN') THEN RETURN NULL; END IF;
			IF spelling LIKE '-%' THEN sign := '-'; END IF;
			IF value = 0 THEN RETURN sign || '0.0'; END IF;

			-- PostgreSQL's float printer excludes exact halfway decimals.
			-- CPython includes one if it round-trips with ties to even. Recover
			-- the exact binary64 rational before choosing its shortest spelling.
			bytes := float8send(abs(value));
			binary_exponent := (get_byte(bytes, 0) << 4) + (get_byte(bytes, 1) >> 4);
			significand := get_byte(bytes, 1) & 15;
			FOR i IN 2..7 LOOP
				significand := (significand << 8) + get_byte(bytes, i);
			END LOOP;
			IF binary_exponent <> 0 THEN significand := significand + 4503599627370496; END IF;
			binary_exponent := greatest(1, binary_exponent) - 1075;
			exact_value := CASE WHEN binary_exponent >= 0
				THEN significand * power(2::numeric, binary_exponent)
				ELSE significand * power(5::numeric, -binary_exponent) * ('1e' || binary_exponent)::numeric END;
			parts := string_to_array(exact_value::text, '.');
			exponent := CASE WHEN parts[1] = '0'
				THEN -(char_length(parts[2]) - char_length(ltrim(parts[2], '0')) + 1)
				ELSE char_length(parts[1]) - 1 END;
			FOR significant_digits IN 1..17 LOOP
				places := significant_digits - 1 - exponent;
				unit := ('1e' || (-places))::numeric;
				rounded := round(exact_value, places);
				IF (rounded - exact_value) * 2 = unit AND mod(div(rounded, unit), 2) <> 0 THEN
					rounded := rounded - unit;
				END IF;
				spelling := trim_scale(rounded)::text;
				IF pg_input_is_valid(spelling, 'double precision') THEN
					EXIT WHEN spelling::double precision = abs(value);
				END IF;
				-- A power of two reads back from a wider interval above it than
				-- below. The nearest spelling at this length can fall below and
				-- miss while its neighbour above reads back: CPython's repr takes
				-- that neighbour (2^-24 is 5.960464477539063e-08), the shortest
				-- spelling that reads back.
				IF rounded <> exact_value THEN
					other := CASE WHEN rounded > exact_value
						THEN rounded - unit ELSE rounded + unit END;
					IF other > 0 THEN
						spelling := trim_scale(other)::text;
						IF pg_input_is_valid(spelling, 'double precision') THEN
							EXIT WHEN spelling::double precision = abs(value);
						END IF;
					END IF;
				END IF;
			END LOOP;

			-- Rounding can cross the decade. Set the cutoff from the final
			-- decimal spelling, then select the same fixed or exponent form.
			parts := string_to_array(spelling, '.');
			exponent := CASE WHEN parts[1] = '0'
				THEN -(char_length(parts[2]) - char_length(ltrim(parts[2], '0')) + 1)
				ELSE char_length(parts[1]) - 1 END;
			IF exponent BETWEEN -4 AND 15 THEN
				RETURN sign || spelling || CASE WHEN strpos(spelling, '.') = 0 THEN '.0' ELSE '' END;
			END IF;
			digits := rtrim(ltrim(concat_ws('', parts[1], parts[2]), '0'), '0');
			mantissa := left(digits, 1) || CASE WHEN char_length(digits) > 1 THEN '.' || substr(digits, 2) ELSE '' END;
			RETURN sign || mantissa || 'e' || CASE WHEN exponent < 0 THEN '-' ELSE '+' END ||
				CASE WHEN abs(exponent) < 10 THEN '0' ELSE '' END || abs(exponent)::text;
		END
		$double$;
	`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_hq_python_double(double precision)`.execute(
		db,
	);
	await sql`DROP FUNCTION nova_hq_index_words(text)`.execute(db);
	await sql`DROP FUNCTION nova_hq_java_lower(text)`.execute(db);
	await sql`DROP FUNCTION nova_hq_python_lower(text)`.execute(db);
}
