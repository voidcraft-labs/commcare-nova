import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	// Java splits on runs of ASCII space, retains a leading empty member and
	// drops every trailing empty member. Split bytes at Java char boundaries.
	await sql`CREATE FUNCTION public.nova_device_selection(value bytea)
	RETURNS bytea[] LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		space constant bytea := decode('0020', 'hex');
		result bytea[] := ARRAY[]::bytea[];
		remaining bytea := value;
		separator integer;
	BEGIN
		WHILE length(remaining) > 0 LOOP
			separator := public.nova_device_utf16_index(remaining, space);
			IF separator < 0 THEN RETURN array_append(result, remaining); END IF;
			result := array_append(result, substring(remaining for separator));
			remaining := substring(remaining from separator + 3);
			WHILE substring(remaining for 2) = space LOOP
				remaining := substring(remaining from 3);
			END LOOP;
		END LOOP;
		IF cardinality(result) = 1 AND result[1] = ''::bytea THEN RETURN ARRAY[]::bytea[]; END IF;
		RETURN result;
	END $$`.execute(db);

	await sql`CREATE FUNCTION public.nova_device_select_at(value bytea[], item_index bigint)
	RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	BEGIN
		IF item_index < 0 OR item_index >= cardinality(value) THEN
			RAISE EXCEPTION 'Attempting to select element % of a list with only % elements.', item_index, cardinality(value) USING ERRCODE = '22023';
		END IF;
		RETURN value[(item_index + 1)::int];
	END $$`.execute(db);

	await sql`CREATE FUNCTION public.nova_device_sort_selection(values_to_sort bytea[], sort_keys bytea[], ascending_order boolean)
	RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	BEGIN
		IF cardinality(values_to_sort) <> cardinality(sort_keys) THEN
			RAISE EXCEPTION 'sort-by() requires lists of the same length.' USING ERRCODE = '22023';
		END IF;
		IF cardinality(values_to_sort) = 0 THEN
			RAISE EXCEPTION 'Cannot sort an empty list.' USING ERRCODE = '22023';
		END IF;
		RETURN (SELECT string_agg(value, decode('0020', 'hex') ORDER BY
			CASE WHEN ascending_order THEN key END, CASE WHEN ascending_order THEN value END,
			CASE WHEN NOT ascending_order THEN key END DESC, CASE WHEN NOT ascending_order THEN value END DESC)
			FROM unnest(values_to_sort, sort_keys) AS items(value, key));
	END $$`.execute(db);

	await sql`CREATE FUNCTION public.nova_device_join_chunked(value bytea, separator bytea, chunk_size bigint)
	RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		step bigint := 2 * abs(chunk_size);
	BEGIN
		IF length(value) <= 2 THEN RETURN value; END IF;
		IF step = 0 THEN RAISE EXCEPTION 'join-chunked() cannot use a zero chunk size.' USING ERRCODE = '22023'; END IF;
		RETURN (SELECT string_agg(substring(value from cursor_byte::int for least(step, length(value))::int), separator ORDER BY cursor_byte)
			FROM generate_series(1::bigint, length(value)::bigint, step) AS cursor_byte);
	END $$`.execute(db);

	await sql`CREATE FUNCTION public.nova_device_utf16_java_trim(value bytea)
	RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		start_byte integer := 0;
		end_byte integer := length(value);
		boundary constant bytea := decode('0020', 'hex');
	BEGIN
		WHILE start_byte < end_byte AND substring(value from start_byte + 1 for 2) <= boundary LOOP
			start_byte := start_byte + 2;
		END LOOP;
		WHILE end_byte > start_byte AND substring(value from end_byte - 1 for 2) <= boundary LOOP
			end_byte := end_byte - 2;
		END LOOP;
		RETURN substring(value from start_byte + 1 for end_byte - start_byte);
	END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_utf16_java_trim(bytea)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_device_join_chunked(bytea, bytea, bigint)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_device_sort_selection(bytea[], bytea[], boolean)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_device_select_at(bytea[], bigint)`.execute(
		db,
	);
	await sql`DROP FUNCTION public.nova_device_selection(bytea)`.execute(db);
}
