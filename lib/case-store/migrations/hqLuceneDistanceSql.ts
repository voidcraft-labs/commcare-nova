import { type Kysely, sql } from "kysely";
import lucene from "./20261211003000_hq_lucene_distance.json";

// Distance arithmetic and constants are derived from Apache Lucene 7.7.3
// (Apache License, Version 2.0), SloppyMath, GeoUtils and GeoEncodingUtils.
// The lookup tables come from that binary using GenerateLuceneDistanceTables.java.
const number = (value: string) => `('${value}'::double precision)`;
const array = (value: string) => `('{${value}}'::double precision[])`;

export const HQ_LUCENE_DISTANCE_ROUTINES = [
	["nova_hq_lucene_cosine", "angle double precision"],
	["nova_hq_lucene_asin", "ratio double precision"],
	["nova_hq_lucene_positive_bits", "value double precision"],
	["nova_hq_lucene_positive_double", "bits bigint"],
	["nova_hq_lucene_distance_limit", "meters double precision"],
	[
		"nova_hq_lucene_distance_matches",
		"place double precision[], origin double precision[], meters double precision, limit_key bigint",
	],
] as const;

export async function installHqLuceneDistance(
	db: Kysely<unknown>,
): Promise<void> {
	await sql
		.raw(`
		CREATE FUNCTION public.nova_hq_lucene_cosine(angle double precision) RETURNS double precision
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $cosine$
		DECLARE
			magnitude double precision := abs(angle);
			position integer := trunc(magnitude * ${number(lucene.SIN_COS_INDEXER)} + 0.5::float8)::int;
			remainder double precision :=
				(magnitude - position * ${number(lucene.SIN_COS_DELTA_HI)}) -
				position * ${number(lucene.SIN_COS_DELTA_LO)};
			slot integer := (position & 2047) + 1;
			sine double precision := ${array(lucene.sinTab)}[slot];
			cosine double precision := ${array(lucene.cosTab)}[slot];
		BEGIN
			-- For smaller angles the native polynomial rounds to exactly one.
			IF magnitude < 1e-9::float8 THEN RETURN 1::float8; END IF;
			RETURN cosine + remainder * (-sine + remainder *
				(-cosine * 0.5::float8 + remainder *
					(sine * (1::float8 / 6) + remainder * cosine * (1::float8 / 24))));
		END
		$cosine$;

		CREATE FUNCTION public.nova_hq_lucene_asin(ratio double precision) RETURNS double precision
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $arcsine$
		DECLARE
			magnitude double precision := abs(ratio);
			position integer;
			slot integer;
			remainder double precision;
			series double precision;
			divisor double precision;
			root double precision;
			correction double precision;
			result double precision;
		BEGIN
			-- The higher terms round away at this magnitude. Skip subnormal products.
			IF magnitude < 1e-9::float8 THEN RETURN ratio; END IF;
			IF magnitude <= ${number(lucene.ASIN_MAX_VALUE_FOR_TABS)} THEN
				position := trunc(magnitude * ${number(lucene.ASIN_INDEXER)} + 0.5::float8)::int;
				slot := position + 1;
				remainder := magnitude - position * ${number(lucene.ASIN_DELTA)};
				result := ${array(lucene.asinTab)}[slot] + remainder *
					(${array(lucene.asinDer1DivF1Tab)}[slot] + remainder *
					(${array(lucene.asinDer2DivF2Tab)}[slot] + remainder *
					(${array(lucene.asinDer3DivF3Tab)}[slot] + remainder *
					${array(lucene.asinDer4DivF4Tab)}[slot])));
			ELSIF magnitude < 1 THEN
				remainder := (1::float8 - magnitude) * 0.5::float8;
				series := remainder * (${number(lucene.ASIN_PS0)} + remainder *
					(${number(lucene.ASIN_PS1)} + remainder * (${number(lucene.ASIN_PS2)} + remainder *
					(${number(lucene.ASIN_PS3)} + remainder * (${number(lucene.ASIN_PS4)} + remainder *
					${number(lucene.ASIN_PS5)})))));
				divisor := 1::float8 + remainder * (${number(lucene.ASIN_QS1)} + remainder *
					(${number(lucene.ASIN_QS2)} + remainder * (${number(lucene.ASIN_QS3)} + remainder *
					${number(lucene.ASIN_QS4)})));
				root := sqrt(remainder);
				correction := root + root * (series / divisor);
				result := ${number(lucene.ASIN_PIO2_HI)} -
					((correction + correction) - ${number(lucene.ASIN_PIO2_LO)});
			ELSIF magnitude = 1 THEN
				result := pi() * 0.5::float8;
			ELSE
				RETURN NULL;
			END IF;
			RETURN CASE WHEN ratio < 0 THEN -result ELSE result END;
		END
		$arcsine$;

		CREATE FUNCTION public.nova_hq_lucene_positive_bits(value double precision) RETURNS bigint
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $floatbits$
		DECLARE
			bytes bytea := float8send(value);
			bits bigint := 0;
		BEGIN
			FOR position IN 0..7 LOOP
				bits := (bits << 8) | get_byte(bytes, position);
			END LOOP;
			RETURN bits;
		END
		$floatbits$;

		CREATE FUNCTION public.nova_hq_lucene_positive_double(bits bigint) RETURNS double precision
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $frombits$
		DECLARE
			exponent integer := (bits >> 52)::int;
			fraction bigint := bits & 4503599627370495;
		BEGIN
			IF exponent = 0 THEN
				RETURN fraction::float8 * '4.9406564584124654e-324'::float8;
			END IF;
			RETURN (1::float8 + fraction::float8 / 4503599627370496::float8) *
				power(2::float8, (exponent - 1023)::float8);
		END
		$frombits$;

		CREATE FUNCTION public.nova_hq_lucene_distance_limit(meters double precision) RETURNS bigint
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $limit$
		DECLARE
			lower_bits bigint := 0;
			upper_bits bigint := 9218868437227405311;
			middle_bits bigint;
			key double precision;
			distance double precision;
		BEGIN
			IF meters <= 0 OR meters = 'NaN'::float8 THEN RETURN NULL; END IF;
			IF meters >= (${number(lucene.TO_METERS)} * 2::float8) * (pi() * 0.5::float8) THEN
				RETURN upper_bits;
			END IF;
			WHILE lower_bits <= upper_bits LOOP
				middle_bits := lower_bits + (upper_bits - lower_bits) / 2;
				key := public.nova_hq_lucene_positive_double(middle_bits);
				-- On the JVM the smallest subnormal rounds to zero when halved.
				distance := CASE WHEN middle_bits < 2 THEN 0::float8 ELSE
					(${number(lucene.TO_METERS)} * 2::float8) *
					public.nova_hq_lucene_asin(least(1::float8, sqrt(key * 0.5::float8)))
				END;
				IF distance = meters THEN RETURN middle_bits; END IF;
				IF distance > meters THEN upper_bits := middle_bits - 1;
				ELSE lower_bits := middle_bits + 1; END IF;
			END LOOP;
			RETURN lower_bits;
		END
		$limit$;

		CREATE FUNCTION public.nova_hq_lucene_distance_matches(
			place double precision[], origin double precision[], meters double precision, limit_key bigint
		) RETURNS boolean
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $matches$
		DECLARE
			latitude_tick constant double precision := 1::float8 / (4294967296::float8 / 180::float8);
			longitude_tick constant double precision := 1::float8 / (4294967296::float8 / 360::float8);
			to_radians constant double precision := ${number(lucene.TO_RADIANS)};
			to_degrees constant double precision := 180::float8 / pi();
			latitude_id double precision := least(2147483647::float8, floor(place[1] / latitude_tick));
			longitude_id double precision := least(2147483647::float8, floor(place[2] / longitude_tick));
			saved_latitude double precision := (latitude_id * latitude_tick) * to_radians;
			center_latitude double precision := origin[1] * to_radians;
			center_longitude double precision := origin[2] * to_radians;
			latitude_gap double precision := saved_latitude - center_latitude;
			longitude_gap double precision := (longitude_id * longitude_tick - origin[2]) * to_radians;
			latitude_key double precision := 1::float8 - public.nova_hq_lucene_cosine(latitude_gap);
			longitude_key double precision := 1::float8 - public.nova_hq_lucene_cosine(longitude_gap);
			key double precision := latitude_key + public.nova_hq_lucene_cosine(saved_latitude) *
				public.nova_hq_lucene_cosine(center_latitude) * longitude_key;
			padded double precision := (meters + 0.07::float8) / ${number(lucene.TO_METERS)};
			south double precision := center_latitude - padded;
			north double precision := center_latitude + padded;
			half_pi constant double precision := pi() * 0.5::float8;
			sweep double precision;
			west double precision;
			east double precision;
		BEGIN
			IF (public.nova_hq_lucene_positive_bits(key) & (-8)::bigint) > limit_key THEN
				RETURN false;
			END IF;
			-- Lucene also clips to an encoded bounding box padded by seven cm.
			IF latitude_id < floor(greatest(south, -half_pi) * to_degrees / latitude_tick) OR
				latitude_id > least(2147483647::float8, floor(least(north, half_pi) * to_degrees / latitude_tick)) THEN
				RETURN false;
			END IF;
			IF south <= -half_pi OR north >= half_pi THEN RETURN true; END IF;
			sweep := public.nova_hq_lucene_asin(public.nova_hq_lucene_cosine(padded - half_pi) /
				public.nova_hq_lucene_cosine(center_latitude));
			west := center_longitude - sweep;
			east := center_longitude + sweep;
			IF west < -pi() THEN west := west + 2::float8 * pi(); END IF;
			IF east > pi() THEN east := east - 2::float8 * pi(); END IF;
			west := least(2147483647::float8, floor(west * to_degrees / longitude_tick));
			east := least(2147483647::float8, floor(east * to_degrees / longitude_tick));
			RETURN CASE WHEN west <= east THEN longitude_id BETWEEN west AND east
				ELSE longitude_id >= west OR longitude_id <= east END;
		END
		$matches$;
	`)
		.execute(db);
}

export async function dropHqLuceneDistance(db: Kysely<unknown>): Promise<void> {
	for (const [name, args] of [...HQ_LUCENE_DISTANCE_ROUTINES].reverse())
		await sql.raw(`DROP FUNCTION public.${name}(${args})`).execute(db);
}
