import { type Kysely, sql } from "kysely";

// The non-ASCII BMP decimal digit blocks that Java 17 Integer.parseInt
// accepts. Keep the migration independent of later Preview runtime changes.
const javaDigitBlocks = [
	1632, 1776, 1984, 2406, 2534, 2662, 2790, 2918, 3046, 3174, 3302, 3430, 3558,
	3664, 3792, 3872, 4160, 4240, 6112, 6160, 6470, 6608, 6784, 6800, 6992, 7088,
	7232, 7248, 42528, 43216, 43264, 43472, 43504, 43600, 44016, 65296,
];
const javaDigits = javaDigitBlocks
	.map((start) =>
		String.fromCodePoint(
			...Array.from({ length: 10 }, (_, digit) => start + digit),
		),
	)
	.join("");
const asciiDigits = "0123456789".repeat(javaDigitBlocks.length);

/** Parse the fields of Core's DateUtils.parseDateTime. The caller applies
 * Java's device-zone semantics to the parsed clock and optional offset. */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE FUNCTION public.nova_device_date_parts(value text)
	RETURNS TABLE (calendar_date date, source_clock time, offset_milliseconds integer)
	LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
	DECLARE
		parts text[];
		clock text;
		bare text;
		offset_parts text[];
		second_prefix text;
		separator integer;
		year_number integer;
		month_number integer;
		day_number integer;
		offset_sign integer;
		raw_offset bigint;
		hour_number integer := 0;
		minute_number integer := 0;
		second_number double precision := 0;
		foreign_digits constant text := ${sql.lit(javaDigits)};
		ascii_digits constant text := ${sql.lit(asciiDigits)};
		calendar_year integer;
	BEGIN
		IF value = '' THEN RETURN; END IF;
		separator := strpos(value, 'T');
		bare := CASE WHEN separator = 0 THEN value ELSE left(value, separator - 1) END;
		parts := string_to_array(rtrim(translate(bare, foreign_digits, ascii_digits), '-'), '-');
		IF cardinality(parts) <> 3 OR EXISTS (SELECT FROM unnest(parts) p WHERE p !~ '^[+]?[0-9]+$') THEN
			RAISE invalid_datetime_format;
		END IF;
		year_number := parts[1]::integer;
		month_number := parts[2]::integer;
		day_number := parts[3]::integer;
		-- Core checks leap days in the proleptic Gregorian calendar, then
		-- puts the fields in a lenient GregorianCalendar (Julian before
		-- 1582-10-15). PostgreSQL has no year zero, so validate it in a
		-- matching Gregorian leap year before translating its era.
		calendar_year := CASE WHEN year_number = 0 THEN 2000 ELSE year_number END;
		calendar_date := make_date(calendar_year, month_number, day_number);
		IF year_number = 0 THEN
			calendar_date := make_date(-1, month_number, day_number);
		END IF;
		IF separator <> 0 THEN
			clock := substr(value, separator + 1);
			IF right(clock, 1) = 'Z' THEN
				clock := left(clock, -1);
				offset_milliseconds := 0;
			ELSIF clock ~ '[+-]' THEN
				IF strpos(clock, '+') > 0 THEN
					parts := string_to_array(rtrim(clock, '+'), '+');
					offset_sign := 1;
				ELSE
					parts := string_to_array(rtrim(clock, '-'), '-');
					offset_sign := -1;
				END IF;
				offset_parts := string_to_array(rtrim(translate(parts[2], foreign_digits, ascii_digits), ':'), ':');
				IF offset_parts[1] IS NULL OR offset_parts[1] !~ '^[+-]?[0-9]+$'
					OR (strpos(parts[2], ':') > 0 AND
						(offset_parts[2] IS NULL OR offset_parts[2] !~ '^[+-]?[0-9]+$')) THEN
					RAISE invalid_datetime_format;
				END IF;
				raw_offset := offset_sign * (60 * (offset_parts[1]::integer)::bigint
					+ coalesce(offset_parts[2]::integer, 0)) * 60000;
				-- Java computes and adds the offset using signed 32-bit arithmetic.
				offset_milliseconds := (((raw_offset + 2147483648) % 4294967296 + 4294967296)
					% 4294967296 - 2147483648)::integer;
				clock := parts[1];
			END IF;
			parts := string_to_array(rtrim(clock, ':'), ':');
			IF cardinality(parts) NOT IN (2, 3)
				OR translate(parts[1], foreign_digits, ascii_digits) !~ '^[0-9]+$'
				OR translate(parts[2], foreign_digits, ascii_digits) !~ '^[0-9]+$'
				OR translate(parts[1], foreign_digits, ascii_digits)::integer NOT BETWEEN 0 AND 23
				OR translate(parts[2], foreign_digits, ascii_digits)::integer NOT BETWEEN 0 AND 59 THEN
				RAISE invalid_datetime_format;
			END IF;
			hour_number := translate(parts[1], foreign_digits, ascii_digits)::integer;
			minute_number := translate(parts[2], foreign_digits, ascii_digits)::integer;
			IF cardinality(parts) = 3 THEN
				-- Java takes the leading digit/dot run, then accepts only
				-- the ASCII Double lexical language for that run.
				second_prefix := substring(translate(parts[3], foreign_digits, repeat('0', length(foreign_digits))) FROM '^[0-9.]+');
				IF second_prefix IS NULL OR left(parts[3], length(second_prefix)) !~ '^([0-9]+([.][0-9]*)?|[.][0-9]+)$' THEN
					RAISE invalid_datetime_format;
				END IF;
				-- Round to Java's binary64 value before truncating milliseconds.
				-- Very small values can underflow on a Postgres cast but never
				-- reach a whole millisecond after binary rounding.
				IF second_prefix::numeric >= 0.0005 THEN
					second_number := second_prefix::double precision;
				END IF;
				IF second_number >= 60 THEN RAISE invalid_datetime_format; END IF;
			END IF;
		END IF;
		IF (year_number, month_number, day_number) < (1582, 10, 15) THEN
			calendar_year := CASE WHEN month_number <= 2 THEN year_number - 1 ELSE year_number END;
			calendar_date := calendar_date + (floor(calendar_year / 100.0) - floor(calendar_year / 400.0) - 2)::integer;
		END IF;
		source_clock := make_time(hour_number, minute_number, trunc(second_number))
			+ (trunc(1000 * (second_number - trunc(second_number))) * interval '1 millisecond');
		RETURN NEXT;
	EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR numeric_value_out_of_range THEN
		RAISE EXCEPTION 'The saved case value could not be converted to a date.'
			USING ERRCODE = '22007';
	END;
	$$`.execute(db);
	await sql`CREATE FUNCTION public.nova_device_date_text(value text)
	RETURNS date LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
		SELECT calendar_date FROM public.nova_device_date_parts(value)
	$$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_date_text(text)`.execute(db);
	await sql`DROP FUNCTION public.nova_device_date_parts(text)`.execute(db);
}
