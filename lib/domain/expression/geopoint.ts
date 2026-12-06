import hqDecimalCharacters from "./hqDecimalCharacters.json";

// Geopoint text normalization shared by on-device distance evaluation and the
// runtime CSQL query builder. Stored case properties and search centers both
// accept CommCare's two-part `lat lon` and four-part
// `lat lon altitude accuracy` forms. HQ and JavaRosa both admit literal `NaN`
// for altitude/accuracy, while latitude/longitude must stay numeric.

// JavaRosa's `double()` accepts ordinary decimal spellings but not a leading
// plus sign or exponent notation. Latitude/longitude use that exact shared
// subset so static CSQL, Preview SQL, and on-device range checks agree.
export const GEOPOINT_NUMBER_PATTERN = String.raw`-?(?:[0-9]{1,32}(?:\.[0-9]{0,32})?|\.[0-9]{1,32})`;
const GEOPOINT_METADATA_NUMBER_PATTERN = String.raw`[+-]?(?:[0-9]{1,32}(?:\.[0-9]{0,32})?|\.[0-9]{1,32})(?:[eE][+-]?[0-9]{1,3})?`;
const GEOPOINT_METADATA_PATTERN = `(?:${GEOPOINT_METADATA_NUMBER_PATTERN}|NaN)`;
export const GEOPOINT_PROPERTY_PATTERN = `^${GEOPOINT_NUMBER_PATTERN} ${GEOPOINT_NUMBER_PATTERN}(?: ${GEOPOINT_METADATA_PATTERN} ${GEOPOINT_METADATA_PATTERN})?$`;
export const GEOPOINT_CENTER_PATTERN = `^${GEOPOINT_NUMBER_PATTERN} ${GEOPOINT_NUMBER_PATTERN}(?: ${GEOPOINT_METADATA_PATTERN} ${GEOPOINT_METADATA_PATTERN})?$`;
export const GEOPOINT_RAW_CENTER_PATTERN = `^(?:\\s*${GEOPOINT_NUMBER_PATTERN}\\s+${GEOPOINT_NUMBER_PATTERN}(?:\\s+${GEOPOINT_METADATA_PATTERN}\\s+${GEOPOINT_METADATA_PATTERN})?\\s*|\\s*${GEOPOINT_NUMBER_PATTERN}\\s*,\\s*${GEOPOINT_NUMBER_PATTERN}\\s*)$`;

export function normalizeStaticGeopoint(value: string): string {
	return value.replaceAll(",", " ").trim().split(/\s+/).join(" ");
}

const centerRegex = new RegExp(GEOPOINT_CENTER_PATTERN);
const rawCenterRegex = new RegExp(
	GEOPOINT_RAW_CENTER_PATTERN.replaceAll("\\s", "[ \\t\\n\\x0B\\f\\r]"),
);

/** HQ's flexible search-center contract after Nova's input normalization. */
export function isValidStaticGeopointCenter(value: string): boolean {
	if (!rawCenterRegex.test(value)) return false;
	const normalized = normalizeStaticGeopoint(value);
	if (!centerRegex.test(normalized)) return false;
	const [latitude, longitude] = normalized.split(" ").map(Number);
	return (
		Number.isFinite(latitude) &&
		latitude >= -90 &&
		latitude <= 90 &&
		Number.isFinite(longitude) &&
		longitude >= -180 &&
		longitude <= 180
	);
}

// Pinned CPython 3.13 Decimal parses Unicode decimal digits and removes
// underscores. HQ's GeoPoint splits on literal ASCII spaces before parsing.
const hqDigits = new Map(
	[...hqDecimalCharacters.source].map((digit, index) => [
		digit,
		hqDecimalCharacters.ascii[index],
	]),
);
const hqWhitespace = new Set(hqDecimalCharacters.space);
const hqDecimal = /^([+-]?)([0-9]*)(?:[.]([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/;
const hqMetadata = /^[+-]?(?:inf(?:inity)?|s?nan[0-9]*)$/i;
const maxDecimalExponent = BigInt("999999999999999999");
const minimumDecimalQuantum = BigInt("-1999999999999999997");

/** A quoted Search radius follows CPython float() and the index requires a positive distance. */
export function parseWrittenHqSearchRadius(value: string): number | undefined {
	const text = [...value]
		.map(
			(char) =>
				hqDigits.get(char) ??
				(char > "\x7f" && hqWhitespace.has(char) ? " " : char),
		)
		.join("")
		.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "");
	const digits = "[0-9](?:_?[0-9])*";
	const numeric = new RegExp(
		`^[+-]?(?:${digits}(?:[.](?:${digits})?)?|[.]${digits})(?:[eE][+-]?${digits})?$`,
	);
	if (!numeric.test(text)) return undefined;
	const radius = Number(text.replaceAll("_", ""));
	return Number.isFinite(radius) && radius > 0 ? radius : undefined;
}

function hqDecimalSpelling(value: string) {
	const parts = [...value];
	let start = 0;
	let end = parts.length;
	while (start < end && hqWhitespace.has(parts[start])) start++;
	while (end > start && hqWhitespace.has(parts[end - 1])) end--;
	return parts
		.slice(start, end)
		.map((item) => hqDigits.get(item) ?? item)
		.join("")
		.replaceAll("_", "");
}

/** Read the exact native syntax a saved CSQL literal sends to HQ. */
export function isValidWrittenHqGeopoint(value: string): boolean {
	const parts = value.split(" ");
	if (parts.length !== 2 && parts.length !== 4) return false;
	return parts.every((part, index) => {
		const field = hqDecimalSpelling(part);
		if (index > 1 && hqMetadata.test(field)) return true;
		const matched = hqDecimal.exec(field);
		if (!matched) return false;
		const [_, _sign, whole, fraction = "", rawExponent] = matched;
		const digits = whole + fraction;
		if (digits === "") return false;
		const writtenExponent =
			rawExponent === undefined ? BigInt(0) : BigInt(rawExponent);
		const quantum = writtenExponent - BigInt(fraction.length);
		if (quantum > maxDecimalExponent || quantum < minimumDecimalQuantum)
			return false;
		const significand = digits.replace(/^0+/, "");
		if (significand === "") return true;
		const exponent = quantum + BigInt(significand.length - 1);
		if (exponent > maxDecimalExponent) return false;
		if (index > 1) return true;
		const limit = index === 0 ? "90" : "180";
		const limitExponent = BigInt(limit.length - 1);
		if (exponent !== limitExponent) return exponent < limitExponent;
		const leading = significand
			.slice(0, limit.length)
			.padEnd(limit.length, "0");
		return (
			leading < limit ||
			(leading === limit && /^0*$/.test(significand.slice(limit.length)))
		);
	});
}
