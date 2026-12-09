import { type Kysely, sql } from "kysely";

/**
 * `nova_device_utf16_text` presents a lone surrogate as U+FFFD, the
 * character a browser draws for one. Core's Java string can end in half a
 * pair (`id-compress`, `join-chunked` and `translate` split one), but a
 * Postgres `text` cannot hold it, and the whole list's query used to fail.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE OR REPLACE FUNCTION public.nova_device_utf16_text(value bytea)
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
				unit := 65533;
			END IF;
			output := output || chr(unit);
		END LOOP;
		RETURN output;
	END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE OR REPLACE FUNCTION public.nova_device_utf16_text(value bytea)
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
