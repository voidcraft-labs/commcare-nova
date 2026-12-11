import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE FUNCTION public.nova_device_utf16(value text)
	RETURNS bytea LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
		SELECT decode(coalesce(string_agg(case when cp < 65536 then lpad(to_hex(cp), 4, '0')
			else to_hex(55296 + ((cp - 65536) >> 10)) || to_hex(56320 + ((cp - 65536) & 1023))
			end, '' order by ordinal), ''), 'hex')
		FROM regexp_split_to_table(value, '') WITH ORDINALITY AS characters(ch, ordinal)
		CROSS JOIN LATERAL (SELECT ascii(ch) AS cp) point
		WHERE ch <> ''
	$$`.execute(db);

	// Intermediate XPath values can carry a single surrogate. Decode only at
	// the text boundary, after neighboring chunks may have joined into a pair.
	await sql`CREATE FUNCTION public.nova_device_utf16_text(value bytea)
	RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		at int := 0;
		size int := length(value);
		unit int;
		tail int;
		output text := '';
	BEGIN
		IF size % 2 <> 0 THEN RAISE EXCEPTION 'Incomplete UTF-16 code unit' USING ERRCODE = '22021'; END IF;
		WHILE at < size LOOP
			unit := 256 * get_byte(value, at) + get_byte(value, at + 1);
			at := at + 2;
			IF unit BETWEEN 55296 AND 56319 AND at < size THEN
				tail := 256 * get_byte(value, at) + get_byte(value, at + 1);
				IF tail BETWEEN 56320 AND 57343 THEN
					unit := 65536 + ((unit - 55296) << 10) + tail - 56320;
					at := at + 2;
				END IF;
			END IF;
			IF unit BETWEEN 55296 AND 57343 THEN
				RAISE EXCEPTION 'Unpaired UTF-16 surrogate' USING ERRCODE = '22021';
			END IF;
			output := output || chr(unit);
		END LOOP;
		RETURN output;
	END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_utf16_text(bytea)`.execute(db);
	await sql`DROP FUNCTION public.nova_device_utf16(text)`.execute(db);
}
