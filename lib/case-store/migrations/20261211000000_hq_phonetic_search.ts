import { type Kysely, sql } from "kysely";
import wordRules from "./20261211000000_hq_phonetic_search/wordRules.json";

const integerArray = (items: readonly number[]) =>
	`ARRAY[${items.join(",")}]::integer[]`;
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
const asciiClasses = Array.from({ length: 128 }, (_, cp) => {
	const nextBoundary = wordRules.boundaries.findIndex((start) => start > cp);
	return wordRules.classes[nextBoundary - 1];
});

/**
 * Use the scanner and encoding of the pinned native Search index
 * (Elasticsearch 6.8.23, Lucene 7.7.3, Commons Codec 1.10).
 * The generated Unicode class and transition tables are from Lucene's
 * StandardTokenizerImpl (Apache-2.0). The generator in proof/native/java
 * also extracts the exact BMP letter ranges from OpenJDK 17.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql
		.raw(`
		CREATE FUNCTION nova_hq_standard_words(value text) RETURNS SETOF text
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
		SET search_path = pg_catalog AS $scanner$
		DECLARE
			boundaries constant integer[] := ${integerArray(wordRules.boundaries)};
			classes constant integer[] := ${integerArray(wordRules.classes)};
			ascii_classes constant integer[] := ${integerArray(asciiClasses)};
			offsets constant integer[] := ${integerArray(wordRules.offsets)};
			transitions constant integer[] := ${integerArray(wordRules.transitions)};
			attributes constant integer[] := ${integerArray(wordRules.attributes)};
			actions constant integer[] := ${integerArray(wordRules.actions)};
			chars text[] := string_to_array(value, null);
			size integer := cardinality(chars);
			token_start integer := 1;
			token_end integer;
			position integer;
			state integer;
			next_action integer;
			units integer;
			cp integer;
			class integer;
			low integer;
			high integer;
			mid integer;
		BEGIN
			WHILE token_start <= size LOOP
				token_end := token_start - 1;
				position := token_start;
				state := 0;
				next_action := 0;
				units := 0;
				WHILE position <= size LOOP
					cp := ascii(chars[position]);
					units := units + CASE WHEN cp > 65535 THEN 2 ELSE 1 END;
					-- StandardTokenizer's scanner keeps at most 255 UTF-16 units
					-- and carries an incomplete surrogate pair into the next scan.
					EXIT WHEN units > 255;
					IF cp < 128 THEN
						class := ascii_classes[cp + 1];
					ELSE
						low := 1;
						high := cardinality(boundaries) + 1;
						WHILE low + 1 < high LOOP
							mid := (low + high) / 2;
							IF boundaries[mid] <= cp THEN low := mid;
							ELSE high := mid;
							END IF;
						END LOOP;
						class := classes[low];
					END IF;
					state := transitions[offsets[state + 1] + class + 1];
					EXIT WHEN state < 0;
					IF (attributes[state + 1] & 1) <> 0 THEN
						token_end := position;
						next_action := actions[state + 1];
						EXIT WHEN (attributes[state + 1] & 8) <> 0;
					END IF;
					position := position + 1;
				END LOOP;
				-- Actions 2–9 emit a token. Other accepting actions skip input.
				IF next_action BETWEEN 2 AND 9 THEN
					RETURN NEXT array_to_string(chars[token_start:token_end], '');
				END IF;
				token_start := greatest(token_start + 1, token_end + 1);
			END LOOP;
		END
		$scanner$;
	`)
		.execute(db);

	await sql
		.raw(`
		CREATE FUNCTION nova_hq_phonetic_word(word text) RETURNS text
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
		SET search_path = pg_catalog AS $encoder$
		DECLARE
			codes constant text := '01230120022455012623010202';
			letters text := regexp_replace(word collate "C", ${quoted(`[^${wordRules.letters}]`)}, '', 'g');
			encoded text;
			current_code text;
			last_code text;
			value integer;
			previous text;
		BEGIN
			IF letters = '' THEN RETURN word; END IF;
			${wordRules.expansions
				.map(
					([before, after]) =>
						`letters := replace(letters, ${quoted(before)}, ${quoted(after)});`,
				)
				.join("\n")}
			letters := upper(letters collate "C");
			encoded := left(letters, 1);
			value := ascii(encoded) - 64;
			IF value NOT BETWEEN 1 AND 26 THEN RETURN word; END IF;
			last_code := substr(codes, value, 1);
			FOR position IN 2..char_length(letters) LOOP
				value := ascii(substr(letters, position, 1)) - 64;
				IF value NOT BETWEEN 1 AND 26 THEN RETURN word; END IF;
				current_code := substr(codes, value, 1);
				IF position > 2 AND current_code <> '0' AND substr(letters, position - 1, 1) IN ('H', 'W') THEN
					previous := substr(letters, position - 2, 1);
					IF previous IN ('H', 'W') OR substr(codes, ascii(previous) - 64, 1) = current_code THEN
						CONTINUE;
					END IF;
				END IF;
				IF current_code <> '0' AND current_code <> last_code THEN
					encoded := encoded || current_code;
					EXIT WHEN char_length(encoded) = 4;
				END IF;
				last_code := current_code;
			END LOOP;
			RETURN rpad(encoded, 4, '0');
		END
		$encoder$;
	`)
		.execute(db);
}
