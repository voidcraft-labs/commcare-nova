import { type AliasableExpression, type RawBuilder, sql } from "kysely";
import { bindOnce } from "./bindOnce";
import { javaWallInstant } from "./javaZone";
import { sqlViewerTimeZone } from "./viewerTimeZone";

/** Decimal text accepted by Core's FunctionUtils.toNumeric after Java String.trim. */
export const PLAIN_DECIMAL_PATTERN = String.raw`^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$`;
export const JAVA_TRIMMED_CHARACTERS = Array.from({ length: 32 }, (_, index) =>
	String.fromCharCode(index + 1),
).join("");

function trimmedCoreNumberText(value: AliasableExpression<unknown>) {
	return sql<string>`btrim((${value})::text, ${JAVA_TRIMMED_CHARACTERS})`;
}

/** Core's numeric reading of text in a device case row. The trimmed text is
 * read once (`bindOnce`), and a date's day only where the text spells a date. */
export function coreNumber(
	value: AliasableExpression<unknown>,
	viewerTimeZone: string | undefined,
	dayNumberEpoch?: "utc" | "device-zone",
): RawBuilder<unknown> {
	const zone = sqlViewerTimeZone(viewerTimeZone);
	return bindOnce("core_number_text", trimmedCoreNumberText(value), (text) =>
		coreNumberOfText(text, zone, dayNumberEpoch),
	);
}

/** Numeric key returned by Core's EntitySorter. Two SQL terms preserve Java's
 * ordering of negative and positive zero. PostgreSQL orders NaN after Infinity,
 * as Double.compare does, and checks casts before evaluating malformed input.
 * Each term reads the trimmed text once (`bindOnce`), and a date's day only
 * where the text spells a date. */
export function coreSortNumber(
	value: AliasableExpression<unknown>,
	comparison: "integer" | "decimal",
	viewerTimeZone: string | undefined,
	dayNumberEpoch?: "utc" | "device-zone",
): readonly [RawBuilder<unknown>, RawBuilder<unknown>] {
	const zone = sqlViewerTimeZone(viewerTimeZone);
	// EntitySorter passes text to both toDouble and toInt. A date string
	// goes through daysSinceEpoch: midnight in the reader's zone, measured
	// from the JVM's static epoch, initialized before Formplayer receives
	// a browser zone. A typed Date passed to toDouble follows another path.
	const trimmed = trimmedCoreNumberText(value);
	const numericKey = (text: AliasableExpression<unknown>) => {
		const parsed = coreNumberOfText(text, zone, dayNumberEpoch);
		return comparison === "integer" ? sql`trunc(${parsed})` : parsed;
	};
	return [
		bindOnce("core_number_text", trimmed, numericKey),
		bindOnce(
			"core_number_text",
			trimmed,
			(text) =>
				sql`(case when ${numericKey(text)} = 0 then left(${text}, 1) <> '-' else false end)`,
		),
	];
}

/** Core's number for trimmed `text`, a date read as days since 1970. */
function coreNumberOfText(
	text: AliasableExpression<unknown>,
	zone: string,
	dayNumberEpoch: "utc" | "device-zone" | undefined,
): RawBuilder<unknown> {
	const epochZone = dayNumberEpoch === "utc" ? "UTC" : zone;
	// Calendar reads year, month and day separately. Force the ISO order even when
	// the source did not pad them. Java split discards trailing empty dash segments.
	const part = (i: number) =>
		sql<string>`coalesce(nullif(ltrim(split_part(${text}, '-', ${i}), '0'), ''), '0')`;
	const year = part(1);
	const date = sql<string>`concat(lpad(${year}, greatest(length(${year}), 4), '0'), '-', ${part(2)}, '-', ${part(3)})`;
	const days = bindOnce("core_number_day", sql`(${date})::date`, (day) => {
		const historicalDay = sql<unknown>`(case when ${day} < date '1582-10-15'
        then ${day} + (floor((extract(year from ${day}) - (extract(month from ${day}) <= 2)::integer) / 100)
                        - floor((extract(year from ${day}) - (extract(month from ${day}) <= 2)::integer) / 400) - 2)::integer
        else ${day} end)`;
		const midnight = javaWallInstant(zone, sql`(${historicalDay})::timestamp`);
		const epoch = javaWallInstant(epochZone, sql`timestamp '1970-01-01'`);
		return sql<unknown>`floor(extract(epoch from (${midnight} - ${epoch})) / 86400 + 0.5)`;
	});
	return sql<unknown>`(case
        when ${text} ~ ${PLAIN_DECIMAL_PATTERN} then case
            when pg_input_is_valid(${text}, 'double precision') then (${text})::double precision
            when split_part(${text}, '.', 1) ~ '[1-9]' then
                case when left(${text}, 1) = '-' then '-Infinity'::float8 else 'Infinity'::float8 end
            else 0::float8 end
        when ${text} ~ '^[0-9]+-[0-9]+-[0-9]+-*$' and pg_input_is_valid(${date}, 'timestamp')
            then (${days})::float8
        else 'NaN'::float8 end)`;
}
