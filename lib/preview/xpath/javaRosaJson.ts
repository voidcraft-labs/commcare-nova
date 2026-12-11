/**
 * The pinned JavaRosa json-property() implementation delegates to
 * org.json.JSONObject(String), whose default parser is intentionally more
 * permissive than JSON.parse. This small reader implements the syntax that
 * parser accepts without evaluating user-authored text as JavaScript.
 */

import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import { parseJavaDouble } from "./javaDouble";
import { javaBmpDecimalDigit } from "./javaInteger";
import { javaTrim } from "./javaString";

const SIMPLE_VALUE_DELIMITERS = new Set(`,:]}/\\"[{;=#`.split(""));

const JSON_NULL = Symbol("org.json.JSONObject.NULL");
interface JavaJsonNumber {
	readonly kind: "number";
	/** Number.toString(), which JSONObject uses when an unquoted number is a key. */
	readonly keyText: string;
}
type JavaJsonValue =
	| string
	| JavaJsonNumber
	| boolean
	| typeof JSON_NULL
	| JavaJsonValue[]
	| JavaJsonObject;
type JavaJsonObject = Map<string, JavaJsonValue>;

export function javaRosaJsonStringProperty(
	input: string,
	property: string,
): string {
	try {
		const object = new JavaJsonReader(input).parseObject();
		const value = object.get(property);
		return typeof value === "string" ? value : "";
	} catch {
		return "";
	}
}

class JavaJsonReader {
	private index = 0;

	constructor(private readonly input: string) {}

	parseObject(): JavaJsonObject {
		this.expect("{");
		const result: JavaJsonObject = new Map();
		if (this.peekClean() === "}") {
			this.nextClean();
			return result;
		}

		while (true) {
			const key = javaJsonKeyText(this.parseSimpleValue(this.nextClean()));
			if (this.nextClean() !== ":") throw new Error("Expected colon");
			if (result.has(key)) throw new Error("Duplicate key");
			result.set(key, this.parseValue());

			const end = this.nextClean();
			if (end === "}") return result;
			if (end !== "," && end !== ";") throw new Error("Expected separator");
			if (this.peekClean() === "}") {
				this.nextClean();
				return result;
			}
		}
	}

	private parseArray(): JavaJsonValue[] {
		const result: JavaJsonValue[] = [];
		let first = true;
		while (true) {
			const next = this.peekClean();
			if (next === "]") {
				this.nextClean();
				return result;
			}
			if (next === ",") {
				this.nextClean();
				// Default JSONArray treats an initial missing element as
				// JSONObject.NULL. A comma right after a separating comma ends
				// the array there, consumed (its non-strict syntax check):
				// `[1,,}` is the array [1], and the object around it then reads
				// the `}`.
				if (!first) return result;
				first = false;
				result.push(JSON_NULL);
				continue;
			}
			first = false;
			result.push(this.parseValue());
			const end = this.nextClean();
			if (end === "]") return result;
			if (end !== ",") throw new Error("Expected separator");
		}
	}

	private parseValue(): JavaJsonValue {
		const first = this.nextClean();
		if (first === "{") return this.parseObjectAfterOpeningBrace();
		if (first === "[") return this.parseArray();
		return this.parseSimpleValue(first);
	}

	private parseObjectAfterOpeningBrace(): JavaJsonObject {
		// parseObject owns the opening brace; rewind one character so nested
		// objects follow exactly the same path as the root object.
		this.index -= 1;
		return this.parseObject();
	}

	private parseSimpleValue(first: string): JavaJsonValue {
		if (first === '"' || first === "'") return this.parseString(first);
		if (first.charCodeAt(0) < 32 || SIMPLE_VALUE_DELIMITERS.has(first)) {
			this.index -= 1;
			throw new Error("Missing value");
		}
		let token = first;
		while (this.index < this.input.length) {
			const current = this.input[this.index] ?? "";
			if (current.charCodeAt(0) < 32 || SIMPLE_VALUE_DELIMITERS.has(current)) {
				break;
			}
			token += current;
			this.index += 1;
		}
		token = javaTrim(token);
		if (token === "") throw new Error("Missing value");
		if (/^true$/i.test(token)) return true;
		if (/^false$/i.test(token)) return false;
		if (/^null$/i.test(token)) return JSON_NULL;
		const number = orgJsonNumber(token);
		if (number !== undefined) return number;
		return token;
	}

	private parseString(quote: string): string {
		let result = "";
		while (this.index < this.input.length) {
			const current = this.input[this.index] ?? "";
			this.index += 1;
			if (current === "\0") throw new Error("Unterminated string");
			if (current === quote) return result;
			if (current === "\n" || current === "\r") {
				throw new Error("Unterminated string");
			}
			if (current !== "\\") {
				result += current;
				continue;
			}
			const escaped = this.input[this.index] ?? "";
			this.index += 1;
			if ("\"'/\\".includes(escaped)) result += escaped;
			else if (escaped === "b") result += "\b";
			else if (escaped === "f") result += "\f";
			else if (escaped === "n") result += "\n";
			else if (escaped === "r") result += "\r";
			else if (escaped === "t") result += "\t";
			else if (escaped === "u") {
				const code = javaHexUnit(this.input.slice(this.index, this.index + 4));
				if (code === undefined) throw new Error("Bad escape");
				result += String.fromCharCode(code);
				this.index += 4;
			} else throw new Error("Bad escape");
		}
		throw new Error("Unterminated string");
	}

	private expect(expected: string): void {
		if (this.nextClean() !== expected) throw new Error("Unexpected token");
	}

	private peekClean(): string {
		const saved = this.index;
		const value = this.nextClean();
		this.index = saved;
		return value;
	}

	private nextClean(): string {
		while (this.index < this.input.length) {
			const current = this.input[this.index] ?? "";
			this.index += 1;
			if (current === "\0") throw new Error("Unexpected end of input");
			if (current.charCodeAt(0) > 32) return current;
		}
		throw new Error("Unexpected end of input");
	}
}

/**
 * Match the ordinary decimal forms accepted by pinned JSONObject.stringToNumber.
 * Its integer path rejects a leading zero, but any token containing a decimal
 * point or exponent goes through BigDecimal instead and therefore accepts one.
 * This distinction is observable through json-property(): getString() returns
 * an unparsed token but rejects a parsed Number.
 */
function javaJsonKeyText(value: JavaJsonValue): string {
	if (value === JSON_NULL) return "null";
	if (typeof value === "object" && !Array.isArray(value) && "kind" in value) {
		return value.keyText;
	}
	return String(value);
}

function orgJsonNumber(token: string): JavaJsonNumber | undefined {
	if (!/^[0-9-]/.test(token)) return undefined;
	if (token === "-0") return { kind: "number", keyText: "-0.0" };
	// BigInteger(String) and BigDecimal(String) read each char through
	// Character.digit(c, 10), which takes every BMP decimal digit Java 17
	// knows (`1\u0662` is 12). JSONObject's own first-character and
	// leading-zero tests, and its Double.valueOf fallback, read ASCII only.
	const ascii = asciiJavaDigits(token);
	const decimalNotation = token.includes(".") || /[eE]/.test(token);
	if (!decimalNotation) {
		if (/^-?0[0-9]/.test(token) || !/^-?[0-9]+$/.test(ascii)) return undefined;
		return { kind: "number", keyText: BigInt(ascii).toString() };
	}

	const bigDecimal = bigDecimalKeyText(ascii);
	if (bigDecimal !== undefined) {
		return { kind: "number", keyText: bigDecimal };
	}
	if (ascii !== token) return undefined;

	// BigDecimal(String), followed by Double.valueOf(String) on failure. The
	// latter adds Java float/double suffixes and hexadecimal floating-point
	// literals. JSONObject only reaches this branch when isDecimalNotation()
	// spotted '.', 'e', or 'E', even for a hexadecimal token.
	const value = parseJavaDouble(token);
	return value !== undefined && Number.isFinite(value)
		? { kind: "number", keyText: openJdk17DoubleToString(value) }
		: undefined;
}

/** BigDecimal(String).toString(), for JSONObject's first numeric parse arm. */
function bigDecimalKeyText(token: string): string | undefined {
	const match = /^(-?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(
		token,
	);
	if (match === null) return undefined;

	const negative = match[1] === "-";
	const whole = match[2] ?? "";
	const fraction = match[3] ?? match[4] ?? "";
	const digits = `${whole}${fraction}`.replace(/^0+/, "") || "0";
	let exponent: bigint;
	try {
		exponent = BigInt(match[5] ?? "0");
	} catch {
		return undefined;
	}
	const scale = BigInt(fraction.length) - exponent;
	if (scale < BigInt("-2147483648") || scale > BigInt("2147483647")) {
		return undefined;
	}
	if (digits === "0" && negative) return "-0.0";

	const sign = negative ? "-" : "";
	const precision = BigInt(digits.length);
	const adjustedExponent = precision - BigInt(1) - scale;
	if (scale >= BigInt(0) && adjustedExponent >= BigInt(-6)) {
		const numericScale = Number(scale);
		if (numericScale === 0) return `${sign}${digits}`;
		if (numericScale < digits.length) {
			const point = digits.length - numericScale;
			return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
		}
		return `${sign}0.${"0".repeat(numericScale - digits.length)}${digits}`;
	}

	const coefficient =
		digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
	const exponentText =
		adjustedExponent >= BigInt(0)
			? `+${adjustedExponent.toString()}`
			: adjustedExponent.toString();
	return `${sign}${coefficient}E${exponentText}`;
}

/** `token` with each BMP decimal digit Java 17 reads written as its ASCII
 *  digit. */
function asciiJavaDigits(token: string): string {
	let ascii = "";
	for (const unit of token.split("")) {
		const digit = javaBmpDecimalDigit(unit);
		ascii += digit === undefined ? unit : String(digit);
	}
	return ascii;
}

/**
 * JSONTokener's `\u` escape: `Integer.parseInt(next(4), 16)` cast to a
 * char. The four units may open with a sign, and every other unit is one
 * `Character.digit(c, 16)` reads: a BMP decimal digit, or a to f in ASCII or
 * full width. `undefined` where Java throws.
 */
function javaHexUnit(units: string): number | undefined {
	if (units.length !== 4) return undefined;
	let code = 0;
	let negative = false;
	for (const [index, unit] of units.split("").entries()) {
		if (index === 0 && (unit === "+" || unit === "-")) {
			negative = unit === "-";
			continue;
		}
		const value = unit.charCodeAt(0);
		const digit =
			value >= 0x41 && value <= 0x46
				? value - 0x37
				: value >= 0x61 && value <= 0x66
					? value - 0x57
					: value >= 0xff21 && value <= 0xff26
						? value - 0xff17
						: value >= 0xff41 && value <= 0xff46
							? value - 0xff37
							: javaBmpDecimalDigit(unit);
		if (digit === undefined) return undefined;
		code = code * 16 + digit;
	}
	return negative ? (0x10000 - code) % 0x10000 : code;
}
