import { openJdk17DoubleToString } from "./openJdk17DoubleString";

const LONG_MIN = BigInt("-9223372036854775808");
const LONG_MAX = BigInt("9223372036854775807");

/** FunctionUtils.toNumeric tries a date only after a decimal fails.
 * Leave that text to the caller, which may know the worker’s day number.
 * Java String.trim removes only code units through U+0020. */
export function deviceNumberOrDateText(value: string): number | string {
	let start = 0;
	let end = value.length;
	while (start < end && value.charCodeAt(start) <= 0x20) start++;
	while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
	const text = value.slice(start, end);
	if (text === "" || /[^0-9.-]/.test(text)) return Number.NaN;
	const number = Number(text);
	return Number.isNaN(number) ? text : number;
}

/** FunctionUtils.toString narrows to a signed int before testing whether
 * the number is whole. Fractional values keep Java's exponent spelling. */
export function deviceNumberText(value: number): string {
	if (
		value >= -2_147_483_648 &&
		value <= 2_147_483_647 &&
		Math.abs(value - Math.trunc(value)) < 1e-12
	)
		return String(Math.trunc(value));
	return openJdk17DoubleToString(value);
}

/** The server's parser distinguishes an integer token from a double token.
 * A string keeps both the distinction and digits that JSON numbers would lose. */
export function isServerNumberText(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(value) &&
		Number.isFinite(Number(value))
	);
}

export function serverNumberKeyword(value: string): string {
	return value.includes(".")
		? openJdk17DoubleToString(Number(value))
		: BigInt(value).toString();
}

/** A native Search JSON number keeps the integer or binary64 interpretation
 * Python assigns before sending it to Elasticsearch. */
export function isSearchJsonNumber(value: unknown): value is string {
	if (typeof value !== "string") return false;
	if (value === "NaN" || value === "Infinity" || value === "-Infinity")
		return true;
	return (
		/^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(value) &&
		(/[.eE]/.test(value) ||
			value.length - Number(value.startsWith("-")) <= 4_300)
	);
}

export function searchJsonNumberIsInteger(token: string): boolean {
	return /^-?[0-9]+$/.test(token);
}

export function searchJsonNumberKeyword(value: string): string | undefined {
	if (searchJsonNumberIsInteger(value)) return BigInt(value).toString();
	const number = Number(value);
	return Number.isFinite(number) ? openJdk17DoubleToString(number) : undefined;
}

/** Python 3's finite double spelling, used as the literal prefix token and
 * the whole fuzzy term before Elasticsearch analyzes the exact-match branch. */
export function pythonDoubleText(value: number): string {
	if (!Number.isFinite(value)) return "inf";
	const magnitude = Math.abs(value);
	if (magnitude !== 0 && (magnitude < 0.0001 || magnitude >= 1e16)) {
		const [mantissa, exponent] = value.toExponential().split("e");
		const sign = Number(exponent) < 0 ? "-" : "+";
		return `${mantissa}e${sign}${Math.abs(Number(exponent)).toString().padStart(2, "0")}`;
	}
	if (Object.is(value, -0)) return "-0.0";
	return Number.isInteger(value) ? `${value}.0` : String(value);
}

/**
 * Native answer text for a finite numeric result assigned to a select.
 * Core's Recalculate.wrapData first narrows numbers within 1e-9 of their
 * truncated Java long to IntegerData or LongData; SetValueAction then casts
 * their uncast text to the select. Java's long conversion saturates, and its
 * comparison promotes that long back to a double. Other numbers use
 * DecimalData's OpenJDK 17 Double.toString spelling.
 */
export function numericAnswerText(value: number): string {
	const truncated = BigInt(Math.trunc(value));
	const integral =
		truncated < LONG_MIN
			? LONG_MIN
			: truncated > LONG_MAX
				? LONG_MAX
				: truncated;
	return Math.abs(value - Number(integral)) < 1e-9
		? integral.toString()
		: openJdk17DoubleToString(value);
}

/**
 * Compile a finite numeric value to its wire-form decimal literal,
 * avoiding scientific notation. CommCare's XPath grammar at
 * `lib/commcare/xpath/grammar.lezer.grammar::NumberLiteral` admits decimal
 * literals only — `digit+ ('.' digit*)? | '.' digit+` — and rejects
 * exponent syntax, so a wire-form value with an `e` or `E` would
 * parse-fail downstream.
 *
 * The function early-returns the canonical `String(n)` for any
 * number whose decimal form is already non-exponent. That preserves
 * the shortest round-trip form (e.g. `String(3.14)` is the literal
 * `"3.14"`, not the `toFixed(20)` artifact `"3.14000000000000012434"`)
 * for every value an author would realistically type. Only when
 * `String(n)` produces exponent form does the function reformat by
 * parsing the mantissa and exponent out of the string and shifting
 * the decimal point manually, producing an exact decimal expansion
 * of the IEEE-754 double's `String(n)` form without `toFixed`'s
 * precision-related truncation at the limits.
 *
 * The schema layer (`z.number()` in `lib/domain/expression/types.ts`)
 * rejects `NaN` and `±Infinity`, so this helper is only ever called
 * with finite numbers.
 */
export function formatNumeric(n: number): string {
	const s = String(n);
	if (!s.includes("e") && !s.includes("E")) return s;
	// `String(n)` for any finite double in exponent form matches
	// `^(-)?<int>(\.<frac>)?[eE][+-]?<exp>$`. Parse the components
	// and rebuild as a non-exponent decimal by sliding the decimal
	// point `exp` places. The combined `<int><frac>` digit sequence
	// is the significand; the decimal point lands at position
	// `int.length + exp` in that sequence, with leading or trailing
	// zeros filling any positions outside the significand's range.
	const match = s.match(/^(-)?(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
	if (!match) return s;
	const sign = match[1] ?? "";
	const intPart = match[2];
	const fracPart = match[3] ?? "";
	const exp = Number.parseInt(match[4], 10);
	const digits = intPart + fracPart;
	const decimalPos = intPart.length + exp;
	if (decimalPos >= digits.length) {
		return `${sign}${digits}${"0".repeat(decimalPos - digits.length)}`;
	}
	if (decimalPos > 0) {
		return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
	}
	return `${sign}0.${"0".repeat(-decimalPos)}${digits}`;
}

/** Whole values keep their meaning across a Decimal to Whole number change.
 * Check the decimal digits before using Number, which can round a fraction
 * near a whole number. The destination schema owns the integer range. */
export function exactWholeDecimal(text: string): number | undefined {
	const match = /^[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
	if (!match || (!match[1] && !match[2])) return;
	const fraction = match[2] ?? "";
	const digits = (match[1] + fraction).replace(/^0+/, "");
	if (digits === "") return 0;
	const places = fraction.length - Number(match[3] ?? 0);
	if (places > digits.length - digits.replace(/0+$/, "").length) return;
	const value = Number(text);
	return Number.isSafeInteger(value) ? value : undefined;
}
