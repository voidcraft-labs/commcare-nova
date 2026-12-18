import { v4 as uuidv4 } from "uuid";
import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import { toBoolean, toNumber, xpathToString } from "./coerce";
import type { DayNumberEpoch } from "./coreDays";
import { javaDateString } from "./dateFormatting";
import { javaBmpDecimalDigit } from "./javaInteger";
import { javaRosaJsonStringProperty } from "./javaRosaJson";
import { javaRosaSplitOnSpaces, javaTrim } from "./javaString";
import {
	coreXPathException,
	isXPathCoreNull,
	isXPathSequence,
	unpackXPathRuntimeValue,
	XPathFunctionArgumentError,
	type XPathRuntimeValue,
} from "./runtimeValues";

export type ScalarJavaRosaFunction = (
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
) => XPathRuntimeValue;

export function javaInt32(
	value: XPathRuntimeValue,
	epoch: DayNumberEpoch,
): number {
	const number = toNumber(value, epoch);
	if (Number.isNaN(number)) return 0;
	if (number >= 2_147_483_647) return 2_147_483_647;
	if (number <= -2_147_483_648) return -2_147_483_648;
	return Math.trunc(number);
}

function compareJavaStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function cryptoRandomDouble(): number {
	const words = new Uint32Array(2);
	globalThis.crypto.getRandomValues(words);
	const high21 = (words[0] ?? 0) & 0x1f_ffff;
	return (high21 * 0x1_0000_0000 + (words[1] ?? 0)) / 0x20_0000_0000_0000;
}

function cryptoBase36(length: number): string {
	let result = "";
	const bytes = new Uint8Array(Math.max(1, Math.min(length * 2, 4096)));
	while (result.length < length) {
		globalThis.crypto.getRandomValues(bytes);
		for (const byte of bytes) {
			// 252 is the largest multiple of 36 below 256. Rejecting the tail
			// keeps every base-36 digit equiprobable.
			if (byte >= 252) continue;
			result += (byte % 36).toString(36).toUpperCase();
			if (result.length === length) break;
		}
	}
	return result;
}

function checklist(
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): boolean {
	const min = javaInt32(args[0] ?? Number.NaN, epoch);
	const max = javaInt32(args[1] ?? Number.NaN, epoch);
	const count = args.slice(2).filter(toBoolean).length;
	return (min < 0 || count >= min) && (max < 0 || count <= max);
}

function weightedChecklist(
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): boolean {
	const min = toNumber(args[0] ?? Number.NaN, epoch);
	const max = toNumber(args[1] ?? Number.NaN, epoch);
	// Core reads each pair's flag and then its weight, whether or not the
	// flag holds (`XPathWeightedChecklistFunc.java::checklistWeighted`).
	let sum = 0;
	for (let index = 2; index < args.length; index += 2) {
		const flag = toBoolean(args[index] ?? "");
		const weight = toNumber(args[index + 1] ?? Number.NaN, epoch);
		if (flag) sum += weight;
	}
	return sum >= min && sum <= max;
}

function joinChunked(
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): string {
	const separator = xpathToString(args[0] ?? "");
	const chunkSize = javaInt32(args[1] ?? Number.NaN, epoch);
	const input = args
		.slice(2)
		.map((value) => xpathToString(value))
		.join("");
	let output = "";
	for (let index = 0; index < input.length; index += 1) {
		if (index !== 0) {
			if (chunkSize === 0) {
				throw new XPathFunctionArgumentError(
					"join-chunked() cannot use a zero chunk size.",
				);
			}
			if (index % chunkSize === 0) output += separator;
		}
		output += input[index] ?? "";
	}
	return output;
}

const VERHOEFF_MULTIPLICATION = [
	[0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
	[1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
	[2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
	[3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
	[4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
	[5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
	[6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
	[7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
	[8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
	[9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
] as const;
const VERHOEFF_PERMUTATION = [
	[0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
	[1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
	[5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
	[8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
	[9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
	[4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
	[2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
	[7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
] as const;
const VERHOEFF_INVERSE = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9] as const;

function checksum(args: readonly XPathRuntimeValue[]): string {
	const algorithm = xpathToString(args[0] ?? "");
	const text = xpathToString(args[1] ?? "");
	if (algorithm !== "verhoeff") {
		throw new XPathFunctionArgumentError(
			`Bad algorithm key ${algorithm}. Only 'verhoeff' is supported.`,
			`unsupported construct [Bad algorithm key ${algorithm}. We only support 'verhoeff' as algorithm key right now.]`,
		);
	}
	// Core reverses a List<Character>, so supplementary code points remain two
	// invalid surrogate chars rather than becoming one ECMAScript code point.
	const input = text.split("").reverse();
	let check = 0;
	for (let index = 0; index < input.length; index += 1) {
		const digit = input[index] ?? "";
		const numeric = javaBmpDecimalDigit(digit);
		if (numeric === undefined) {
			throw new XPathFunctionArgumentError(
				`Illegal character '${digit}' in checksum().`,
				`unsupported construct [Illegal character '${digit}' in input for Xpath function checksum()]`,
			);
		}
		check =
			VERHOEFF_MULTIPLICATION[check]?.[
				VERHOEFF_PERMUTATION[(index + 1) % 8]?.[numeric] ?? 0
			] ?? 0;
	}
	return String(VERHOEFF_INVERSE[check] ?? 0);
}

function idCompress(
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): string {
	const zero = BigInt(0);
	let input = BigInt(javaInt32(args[0] ?? Number.NaN, epoch));
	const growth = xpathToString(args[1] ?? "");
	const lead = xpathToString(args[2] ?? "");
	const body = xpathToString(args[3] ?? "");
	const bodyCount = javaInt32(args[4] ?? Number.NaN, epoch);
	// XPathIdCompressFunc wraps only CompressingIdGenerator's two symbol
	// checks. Arithmetic and indexing failures below still escape.
	if (growth.length === 0 || lead.length === 0) {
		throw new XPathFunctionArgumentError(
			"ID compression requires non-empty growth and lead symbols.",
			`Invalid Symbol Space for ID Compression, growth and lead set must both contain at least one symbol\nG[${growth}] | L[${lead}] | B[${body}]`,
		);
	}
	// Java validates UTF-16 char units rather than Unicode code points.
	for (let index = 0; index < growth.length; index += 1) {
		const character = growth[index] ?? "";
		if (lead.includes(character)) {
			throw new XPathFunctionArgumentError(
				`ID compression growth and lead symbols overlap at '${character}'.`,
				`Illegal growth/lead symbol space. The character ${character} was found in both spaces.`,
			);
		}
	}
	if (input < zero || bodyCount < 0) {
		throw new XPathFunctionArgumentError(
			"ID compression requires a nonnegative input and body digit count.",
		);
	}
	if (bodyCount > 0 && body.length === 0) {
		throw new XPathFunctionArgumentError(
			"ID compression body symbols must be non-empty when body digits are requested.",
		);
	}
	const fixedBodyCapacity = body.length ** bodyCount;
	const maximumLong = BigInt("9223372036854775807");
	const roundedBodyCapacity =
		fixedBodyCapacity >= Number(maximumLong)
			? maximumLong
			: BigInt(fixedBodyCapacity);
	const fixedCapacity = BigInt.asIntN(
		64,
		roundedBodyCapacity * BigInt(lead.length),
	);
	if (fixedCapacity === zero)
		throw new XPathFunctionArgumentError(
			"ID compression has no fixed range after overflow.",
		);
	if (input >= fixedCapacity && growth.length < 2) {
		throw new XPathFunctionArgumentError(
			"ID compression growth symbols cannot encode values beyond the fixed portion.",
		);
	}
	let growthCount = 0;
	if (input >= fixedCapacity) {
		const remaining = input / fixedCapacity;
		if (remaining === zero)
			throw new XPathFunctionArgumentError("ID compression range overflowed.");
		growthCount =
			remaining < zero
				? 1
				: Math.floor(Math.log(Number(remaining)) / Math.log(growth.length)) + 1;
	}
	const bases = [
		...Array.from({ length: growthCount }, () => growth.length),
		lead.length,
		...Array.from({ length: bodyCount }, () => body.length),
	];
	const divisors = new Array<bigint>(bases.length);
	let divisor = BigInt(1);
	for (let index = bases.length - 1; index >= 0; index -= 1) {
		divisors[index] = divisor;
		divisor = BigInt.asIntN(64, divisor * BigInt(bases[index]));
	}
	const digits: string[] = [];
	for (let index = 0; index < bases.length; index += 1) {
		const unitDivisor = divisors[index];
		if (unitDivisor === zero)
			throw new XPathFunctionArgumentError(
				"ID compression divisor overflowed.",
			);
		const digit = input / unitDivisor;
		input %= unitDivisor;
		const alphabet =
			index < growthCount ? growth : index === growthCount ? lead : body;
		if (digit < zero || digit >= alphabet.length)
			throw new XPathFunctionArgumentError(
				"ID compression produced a digit outside its alphabet.",
			);
		digits.push(alphabet[Number(digit)]);
	}
	return digits.join("");
}

// The empty-sort messages format the first argument. For a blank nodeset
// keep its text here: its JVM object identity is specific to that execution.
function sort(args: readonly XPathRuntimeValue[]): string {
	const text = xpathToString(args[0] ?? "");
	const values = javaRosaSplitOnSpaces(text);
	const direction = args.length === 1 || toBoolean(args[1] ?? "") ? 1 : -1;
	if (values.length === 0)
		throw new XPathFunctionArgumentError(
			"sort() cannot sort an empty list.",
			`Called sort() on empty list with args ${text}`,
		);
	return values.sort((a, b) => direction * compareJavaStrings(a, b)).join(" ");
}

function sortBy(args: readonly XPathRuntimeValue[]): string {
	const targetText = xpathToString(args[0] ?? "");
	const comparisonText = xpathToString(args[1] ?? "");
	const targets = javaRosaSplitOnSpaces(targetText);
	const comparisons = javaRosaSplitOnSpaces(comparisonText);
	const direction = args.length === 2 || toBoolean(args[2] ?? "") ? 1 : -1;
	if (targets.length !== comparisons.length) {
		throw new XPathFunctionArgumentError(
			"sort-by() requires lists of the same length.",
			`Length of lists passed to sort-by() must match, but received lists: ${targetText} and ${comparisonText}`,
		);
	}
	if (targets.length === 0) {
		throw new XPathFunctionArgumentError(
			"sort-by() cannot sort an empty list.",
			`Called sort-by() on empty list with args ${targetText}`,
		);
	}
	return targets
		.map((target, index) => ({ target, comparison: comparisons[index] ?? "" }))
		.sort((a, b) => {
			const compared = compareJavaStrings(a.comparison, b.comparison);
			return direction * (compared || compareJavaStrings(a.target, b.target));
		})
		.map(({ target }) => target)
		.join(" ");
}

function jsonProperty(args: readonly XPathRuntimeValue[]): string {
	return javaRosaJsonStringProperty(
		xpathToString(args[0] ?? ""),
		xpathToString(args[1] ?? ""),
	);
}

export const scalarJavaRosaFunctions: ReadonlyMap<
	string,
	ScalarJavaRosaFunction
> = new Map<string, ScalarJavaRosaFunction>([
	["pi", () => Math.PI],
	[
		"boolean-from-string",
		(args) => {
			const value = xpathToString(args[0] ?? "");
			return value.toLowerCase() === "true" || value === "1";
		},
	],
	["log", (args, epoch) => Math.log(toNumber(args[0] ?? Number.NaN, epoch))],
	[
		"log10",
		(args, epoch) => Math.log10(toNumber(args[0] ?? Number.NaN, epoch)),
	],
	["sqrt", (args, epoch) => Math.sqrt(toNumber(args[0] ?? Number.NaN, epoch))],
	["exp", (args, epoch) => Math.exp(toNumber(args[0] ?? Number.NaN, epoch))],
	["sin", (args, epoch) => Math.sin(toNumber(args[0] ?? Number.NaN, epoch))],
	["cos", (args, epoch) => Math.cos(toNumber(args[0] ?? Number.NaN, epoch))],
	["tan", (args, epoch) => Math.tan(toNumber(args[0] ?? Number.NaN, epoch))],
	["asin", (args, epoch) => Math.asin(toNumber(args[0] ?? Number.NaN, epoch))],
	["acos", (args, epoch) => Math.acos(toNumber(args[0] ?? Number.NaN, epoch))],
	["atan", (args, epoch) => Math.atan(toNumber(args[0] ?? Number.NaN, epoch))],
	[
		"atan2",
		(args, epoch) =>
			Math.atan2(
				toNumber(args[0] ?? Number.NaN, epoch),
				toNumber(args[1] ?? Number.NaN, epoch),
			),
	],
	["upper-case", (args) => xpathToString(args[0] ?? "").toLocaleUpperCase()],
	["lower-case", (args) => xpathToString(args[0] ?? "").toLocaleLowerCase()],
	[
		"ends-with",
		(args) =>
			xpathToString(args[0] ?? "").endsWith(xpathToString(args[1] ?? "")),
	],
	[
		"substring-before",
		(args) => {
			const source = xpathToString(args[0] ?? "");
			const index = source.indexOf(xpathToString(args[1] ?? ""));
			return source.length === 0 || index <= 0 ? "" : source.slice(0, index);
		},
	],
	[
		"substring-after",
		(args) => {
			const source = xpathToString(args[0] ?? "");
			if (source.length === 0) return "";
			const needle = xpathToString(args[1] ?? "");
			const index = source.indexOf(needle);
			return index === -1 ? source : source.slice(index + needle.length);
		},
	],
	[
		"is-selected",
		(args) => {
			const value = selectionText(args[0] ?? "", "is-selected", 1);
			const option = javaTrim(selectionText(args[1] ?? "", "is-selected", 2));
			return ` ${value} `.includes(` ${option} `);
		},
	],
	["depend", (args) => args[0] ?? ""],
	["random", () => cryptoRandomDouble()],
	[
		"uuid",
		(args, epoch) =>
			args.length === 0
				? uuidv4()
				: cryptoBase36(javaInt32(args[0] ?? Number.NaN, epoch)),
	],
	["checklist", checklist],
	["weighted-checklist", weightedChecklist],
	["join-chunked", joinChunked],
	["json-property", jsonProperty],
	["checksum", checksum],
	["id-compress", idCompress],
	["sort", sort],
	["sort-by", sortBy],
]);

/** XPathSelectedFunc names both aliases selected and prints the offending
 * value with String.valueOf. XPathSelectedAtFunc casts directly to String,
 * so a bad first argument there is a ClassCastException. */
export function selectionText(
	value: XPathRuntimeValue,
	name: "selected" | "is-selected" | "selected-at" | "count-selected",
	position: 1 | 2,
): string {
	let unpacked: XPathRuntimeValue;
	let failure: Error;
	try {
		unpacked = unpackXPathRuntimeValue(value);
		if (typeof unpacked === "string") return unpacked;
		failure = new XPathFunctionArgumentError(
			`${name}() argument #${position} must be a string.`,
		);
	} catch (error) {
		// FunctionUtils.unpack passes Object[] and null through to the
		// function's type check. Keep Preview's original scalar refusal.
		if (
			!(error instanceof Error) ||
			(!isXPathSequence(value) && !isXPathCoreNull(value))
		)
			throw error;
		unpacked = value;
		failure = error;
	}
	if (name === "selected-at") throw failure;
	if (name === "count-selected")
		throw coreXPathException(
			failure,
			"count-selected argument was not a select list",
		);
	const expected =
		position === 1
			? "multi-select question"
			: "single potential value from the list of select options";
	// Omit the identity hash that String.valueOf(Object[]) adds at runtime.
	let actual: string;
	if (isXPathSequence(unpacked)) actual = "[Ljava.lang.Object;";
	else if (isXPathCoreNull(unpacked)) actual = "null";
	else if (typeof unpacked === "number")
		actual = openJdk17DoubleToString(unpacked);
	else if (typeof unpacked === "boolean") actual = String(unpacked);
	else actual = javaDateString(unpacked);
	throw coreXPathException(
		failure,
		`Bad argument to function 'selected'. Argument #${position} should be a ${expected}, but instead evaluated to: ${actual}`,
	);
}

/**
 * Return the argument index selected by JavaRosa's lazy cond(). The callback is
 * invoked only for predicate positions; the caller evaluates the returned
 * value/default expression, preserving Core's unreachable-branch behavior.
 */
export function selectCondArgument(
	argumentCount: number,
	evaluatePredicate: (index: number) => XPathRuntimeValue,
): number {
	for (let index = 0; index < argumentCount - 2; index += 2) {
		if (toBoolean(evaluatePredicate(index))) return index + 1;
	}
	return argumentCount - 1;
}

/** depend() evaluates every argument before returning the first. */
export const EAGER_SCALAR_JAVAROSA_FUNCTIONS: ReadonlySet<string> = new Set([
	"depend",
]);
