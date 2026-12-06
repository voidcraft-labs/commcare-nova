import { type Kysely, sql } from "kysely";
import characters from "../../domain/expression/hqDecimalCharacters.json";
import {
	dropHqLuceneDistance,
	installHqLuceneDistance,
} from "./hqLuceneDistanceSql";

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql
		.raw(`
		CREATE FUNCTION public.nova_hq_geo_point(value text) RETURNS double precision[]
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
		SET search_path = pg_catalog AS $geo$
		DECLARE
			fields text[] := string_to_array(value, ' ');
			result double precision[] := '{}';
			field text;
			parts text[];
			digits text;
			significand text;
			exponent numeric;
			quantum numeric;
			scientific boolean;
			below_scientific_cutoff boolean;
			ceiling text;
			major text;
			number_text text;
			negative boolean;
		BEGIN
			-- HQ GeoPoint accepts exactly two or four literal space-separated fields.
			IF cardinality(fields) NOT IN (2, 4) THEN RETURN NULL; END IF;
			FOR i IN 1..cardinality(fields) LOOP
				field := replace(translate(
					btrim(fields[i], ${quote(characters.space)}),
					${quote(characters.source)}, ${quote(characters.ascii)}
				), '_', '');
				IF i > 2 AND field COLLATE "C" ~* '^[+-]?(inf(inity)?|s?nan[0-9]*)$' THEN
					CONTINUE;
				END IF;
				parts := regexp_match(field COLLATE "C",
					'^([+-]?)([0-9]*)([.]([0-9]*))?([eE]([+-]?[0-9]+))?$');
				IF parts IS NULL THEN RETURN NULL; END IF;
				digits := parts[2] || coalesce(parts[4], '');
				IF digits = '' THEN RETURN NULL; END IF;
				exponent := 0;
				scientific := parts[5] IS NOT NULL;
				IF scientific THEN
					IF NOT pg_input_is_valid(parts[6], 'bigint') THEN RETURN NULL; END IF;
					exponent := parts[6]::bigint;
				END IF;
				quantum := exponent - length(coalesce(parts[4], ''));
				IF quantum < -1999999999999999997 OR quantum > 999999999999999999 THEN RETURN NULL; END IF;
				significand := ltrim(digits, '0');
				exponent := quantum + greatest(0, length(significand) - 1);
				IF exponent > 999999999999999999 THEN RETURN NULL; END IF;
				IF i > 2 THEN CONTINUE; END IF;
				negative := parts[1] = '-';
				-- Decimal abs() rounds with 28 significant digits. A value
				-- at the lower side of 0.001 can round across that cutoff.
				below_scientific_cutoff := exponent < -4 OR (exponent = -4 AND NOT (
					left(significand, 28) = repeat('9', 28) AND substr(significand, 29, 1) BETWEEN '5' AND '9'
				));
				IF significand = '' OR exponent < -324 OR (scientific AND below_scientific_cutoff) THEN
					result := array_append(result, CASE WHEN negative AND NOT scientific
						THEN '-0'::double precision ELSE 0::double precision END);
					CONTINUE;
				END IF;
				ceiling := CASE WHEN i = 1 THEN '90' ELSE '180' END;
				IF exponent > length(ceiling) - 1 THEN RETURN NULL; END IF;
				IF exponent = length(ceiling) - 1 THEN
					major := rpad(left(significand, length(ceiling)), length(ceiling), '0');
					IF major COLLATE "C" > ceiling COLLATE "C" OR
						(major = ceiling AND rtrim(substr(significand, length(ceiling) + 1), '0') <> '') THEN
						RETURN NULL;
					END IF;
				END IF;
				number_text := parts[1] || left(significand, 1) || '.' || substr(significand, 2) || 'e' || exponent::text;
				result := array_append(result, CASE WHEN pg_input_is_valid(number_text, 'double precision')
					THEN number_text::double precision
					WHEN negative THEN '-0'::double precision ELSE 0::double precision END);
			END LOOP;
			RETURN result;
		END
		$geo$;
	`)
		.execute(db);
	await installHqLuceneDistance(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await dropHqLuceneDistance(db);
	await sql`DROP FUNCTION public.nova_hq_geo_point(text)`.execute(db);
}
