import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	// Pinned Core's XPathChecksumFunc reverses Java char units. Java 17's
	// Integer.parseInt(char) admits each BMP decimal block, including mixed
	// scripts. A pair of surrogates is two illegal input units.
	await sql`CREATE FUNCTION public.nova_device_verhoeff(algorithm bytea, value bytea)
	RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		digit_block constant int[] := ARRAY[
			48, 1632, 1776, 1984, 2406, 2534, 2662, 2790, 2918, 3046, 3174, 3302,
			3430, 3558, 3664, 3792, 3872, 4160, 4240, 6112, 6160, 6470, 6608, 6784,
			6800, 6992, 7088, 7232, 7248, 42528, 43216, 43264, 43472, 43504, 43600,
			44016, 65296
		];
		product constant int[][] := ARRAY[
			[0,1,2,3,4,5,6,7,8,9], [1,2,3,4,0,6,7,8,9,5], [2,3,4,0,1,7,8,9,5,6],
			[3,4,0,1,2,8,9,5,6,7], [4,0,1,2,3,9,5,6,7,8], [5,9,8,7,6,0,4,3,2,1],
			[6,5,9,8,7,1,0,4,3,2], [7,6,5,9,8,2,1,0,4,3], [8,7,6,5,9,3,2,1,0,4],
			[9,8,7,6,5,4,3,2,1,0]
		];
		permutation constant int[][] := ARRAY[
			[0,1,2,3,4,5,6,7,8,9], [1,5,7,6,2,8,3,0,9,4], [5,8,0,3,7,9,6,1,4,2],
			[8,9,1,6,0,4,3,5,2,7], [9,4,5,3,1,2,6,8,7,0], [4,2,8,6,5,7,3,9,0,1],
			[2,7,9,3,8,0,6,4,1,5], [7,0,4,6,9,1,3,2,5,8]
		];
		inverse constant int[] := ARRAY[0,4,3,2,1,5,6,7,8,9];
		position int := octet_length(value);
		phase int := 1;
		state int := 0;
		code int;
		digit int;
		start_of_block int;
	BEGIN
		IF algorithm <> decode('0076006500720068006f006500660066', 'hex') THEN
			RAISE EXCEPTION 'checksum supports the verhoeff algorithm' USING ERRCODE = '22023';
		END IF;
		WHILE position > 0 LOOP
			position := position - 2;
			code := 256 * get_byte(value, position) + get_byte(value, position + 1);
			digit := NULL;
			FOREACH start_of_block IN ARRAY digit_block LOOP
				IF code >= start_of_block AND code < start_of_block + 10 THEN
					digit := code - start_of_block;
					EXIT;
				END IF;
			END LOOP;
			IF digit IS NULL THEN
				RAISE EXCEPTION 'checksum requires decimal digits' USING ERRCODE = '22023';
			END IF;
			state := product[state + 1][permutation[phase + 1][digit + 1] + 1];
			phase := (phase + 1) % 8;
		END LOOP;
		RETURN inverse[state + 1]::text;
	END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_verhoeff(bytea, bytea)`.execute(
		db,
	);
}
