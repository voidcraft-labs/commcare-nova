import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	// Position on bytea can see a coincidental match across the seam between
	// two Java char values. Search only at whole UTF-16 code units.
	await sql`CREATE FUNCTION public.nova_device_utf16_index(value bytea, needle bytea)
	RETURNS integer LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		cursor_byte integer := 0;
		relative_byte integer;
		hit integer;
	BEGIN
		IF length(needle) = 0 THEN RETURN 0; END IF;
		WHILE cursor_byte <= length(value) - length(needle) LOOP
			relative_byte := position(needle in substring(value from cursor_byte + 1));
			IF relative_byte = 0 THEN RETURN -1; END IF;
			hit := cursor_byte + relative_byte - 1;
			IF hit % 2 = 0 THEN RETURN hit; END IF;
			cursor_byte := hit + 1;
		END LOOP;
		RETURN -1;
	END $$`.execute(db);

	await sql`CREATE FUNCTION public.nova_device_utf16_rewrite(
		operation text, value bytea, match_text bytea, replacement bytea
	) RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		mapped_size integer := least(length(match_text), length(replacement));
		mapped bytea := substring(match_text for mapped_size);
		deleted bytea := substring(match_text from mapped_size + 1);
		cursor_byte integer := 1;
		unit bytea;
		hit integer;
		output bytea := ''::bytea;
	BEGIN
		IF operation = 'translate' THEN
			-- Core builds the first-occurrence map over the paired prefix,
			-- then deletes every code unit appearing in the unpaired suffix.
			WHILE cursor_byte < length(value) LOOP
				unit := substring(value from cursor_byte for 2);
				cursor_byte := cursor_byte + 2;
				IF public.nova_device_utf16_index(deleted, unit) >= 0 THEN CONTINUE; END IF;
				hit := public.nova_device_utf16_index(mapped, unit);
				output := output || CASE WHEN hit < 0 THEN unit
					ELSE substring(replacement from hit + 1 for 2) END;
			END LOOP;
			RETURN output;
		END IF;
		hit := public.nova_device_utf16_index(value, match_text);
		IF hit < 0 THEN
			RETURN CASE WHEN operation = 'substring-after' THEN value ELSE ''::bytea END;
		END IF;
		IF operation = 'substring-before' THEN RETURN substring(value for hit); END IF;
		IF operation = 'substring-after' THEN RETURN substring(value from hit + length(match_text) + 1); END IF;
		RAISE EXCEPTION 'Unknown Core string rewrite %', operation USING ERRCODE = '22023';
	END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_utf16_rewrite(text, bytea, bytea, bytea)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_device_utf16_index(bytea, bytea)`.execute(
		db,
	);
}
