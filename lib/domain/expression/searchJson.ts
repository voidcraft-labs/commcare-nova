import {
	isSearchJsonNumber,
	searchJsonNumberIsInteger,
	searchJsonNumberKeyword,
} from "./numberLiteral";
import type { Expression, Literal } from "./types";

interface JsonNumber {
	readonly kind: "number";
	readonly token: string;
}
export type SearchJson =
	| string
	| boolean
	| null
	| JsonNumber
	| { readonly kind: "array"; readonly items: readonly SearchJson[] }
	| {
			readonly kind: "object";
			readonly entries: readonly (readonly [string, SearchJson])[];
	  };

/** Preserve the integer, floating point, and nested token forms that the
 * project space passes to its Search index. */
export function parseSearchJson(text: string): SearchJson {
	const constants = new Map<string, string>();
	const substitutions = new Map<string, string>();
	// Python's JSON decoder recognizes these three IEEE constants. Give each
	// spelling a unique numeric token for the JS parser, outside quoted text.
	let exponent = "9999";
	const normalized = text.replace(
		/"(?:[^"\\]|\\[\s\S])*"|(?<![^\t\n\r ,:[{])(?:-Infinity|Infinity|NaN)(?=[\t\n\r ,}\]]|$)/g,
		(spelling) => {
			if (spelling.startsWith('"')) return spelling;
			const existing = substitutions.get(spelling);
			if (existing !== undefined) return existing;
			while (text.includes(`1e${exponent}`)) exponent += "9";
			const token = `1e${exponent}`;
			constants.set(token, spelling);
			substitutions.set(spelling, token);
			exponent += "9";
			return token;
		},
	);
	return JSON.parse(
		normalized,
		(_key, value: unknown, context?: { source?: string }) => {
			if (
				value === null ||
				typeof value === "string" ||
				typeof value === "boolean"
			)
				return value;
			if (typeof value === "number") {
				if (!isSearchJsonNumber(context?.source))
					throw new SyntaxError("Invalid Search number.");
				return {
					kind: "number",
					token: constants.get(context.source) ?? context.source,
				};
			}
			if (Array.isArray(value))
				return { kind: "array", items: value as SearchJson[] };
			return {
				kind: "object",
				entries: Object.entries(value as Record<string, SearchJson>),
			};
		},
	) as SearchJson;
}

/** A JSON composite is stored as data, never as part of a Search expression. */
export function isSearchJsonData(text: unknown): text is string {
	if (typeof text !== "string") return false;
	try {
		const value = parseSearchJson(text);
		return typeof value === "string"
			? needsEncodedSearchText(value)
			: typeof value === "object" && value !== null && value.kind !== "number";
	} catch {
		return false;
	}
}

export function needsEncodedSearchText(value: string) {
	return value.includes("\0") || value !== value.toWellFormed();
}

export function searchJsonLiteral(value: SearchJson): Literal {
	if (value !== null && typeof value === "object" && value.kind === "number")
		return { kind: "literal", value: value.token, searchJsonNumber: true };
	if (
		(value !== null && typeof value === "object") ||
		(typeof value === "string" && needsEncodedSearchText(value))
	)
		return {
			kind: "literal",
			value: printSearchJson(value),
			searchJsonData: true,
		};
	return { kind: "literal", value };
}

export function printSearchJson(value: SearchJson): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (value.kind === "number") return value.token;
	if (value.kind === "array")
		return `[${value.items.map(printSearchJson).join(",")}]`;
	return `{${value.entries.map(([key, item]) => `${JSON.stringify(key)}:${printSearchJson(item)}`).join(",")}}`;
}

export function searchJsonTruthy(value: SearchJson): boolean {
	if (value === null || typeof value !== "object") return Boolean(value);
	if (value.kind === "number")
		return searchJsonNumberIsInteger(value.token)
			? BigInt(value.token) !== BigInt(0)
			: Number(value.token) !== 0;
	return (value.kind === "array" ? value.items : value.entries).length > 0;
}

export function searchJsonPrimitiveKeyword(
	value: SearchJson,
): string | undefined {
	if (value === null) return undefined;
	if (typeof value !== "object") return String(value);
	return value.kind === "number"
		? searchJsonNumberKeyword(value.token)
		: undefined;
}

/** Elasticsearch consumes each token until the array closes. The JSON
 * parser exposes object delimiters and field names as text tokens too. */
export function searchJsonTerms(value: SearchJson): string[] | undefined {
	if (value !== null && typeof value === "object" && value.kind === "object") {
		const result = ["{"];
		for (const [key, member] of value.entries) {
			const leaves = searchJsonTerms(member);
			if (!leaves) return undefined;
			result.push(key, ...leaves);
		}
		result.push("}");
		return result;
	}
	const text = searchJsonPrimitiveKeyword(value);
	return text === undefined ? undefined : [text];
}

/** Elasticsearch's string-token float reader delegates to Java's
 * Float.parseFloat. Case Search applies the term in a filter, so the
 * boost's spelling is significant and its magnitude does not affect hits. */
function searchTermBoostText(value: string): boolean {
	let start = 0;
	let end = value.length;
	while (start < end && value.charCodeAt(start) <= 0x20) start++;
	while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
	const text = value.slice(start, end);
	return (
		/^[+-]?(?:NaN|Infinity)$/.test(text) ||
		/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[fFdD]?$/.test(
			text,
		) ||
		/^[+-]?0[xX](?:[0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?|\.[0-9a-fA-F]+)[pP][+-]?[0-9]+[fFdD]?$/.test(
			text,
		)
	);
}

/** Explicit term-object syntax chooses the last value or term key. An
 * empty value here matches a stored empty term, unlike an empty scalar. */
export function searchJsonTermObject(value: SearchJson): string | undefined {
	if (value === null || typeof value !== "object" || value.kind !== "object")
		return undefined;
	let text: string | undefined;
	for (const [key, item] of value.entries) {
		if (key === "value" || key === "term")
			text = searchJsonPrimitiveKeyword(item);
		else if (key === "_name") {
			if (searchJsonPrimitiveKeyword(item) === undefined) return undefined;
		} else if (
			key !== "boost" ||
			(typeof item === "string" && !searchTermBoostText(item)) ||
			(typeof item !== "string" &&
				(item === null ||
					typeof item !== "object" ||
					item.kind !== "number" ||
					(!searchJsonNumberIsInteger(item.token) &&
						!Number.isFinite(Number(item.token)))))
		)
			return undefined;
	}
	return text;
}

/** Python keeps pre-decoded nonfinite floats. A top-level status comparison
 * consumes their truth value before Elasticsearch receives any number. */
export function decodedSearchDoubleIsNonFinite(value: Expression): boolean {
	if (value.kind !== "double") return false;
	let operand = value.value;
	while (operand.kind === "double") operand = operand.value;
	if (
		operand.kind === "value-list" &&
		operand.nativeJson === "scalar" &&
		!operand.jsonParts
	)
		operand = operand.items[0] ?? operand;
	if (
		operand.kind !== "term" ||
		operand.term.kind !== "literal" ||
		typeof operand.term.value !== "string" ||
		operand.term.searchJsonData
	)
		return false;
	const text = operand.term.value.trim();
	if (/^[+-]?(?:nan|inf(?:inity)?)$/i.test(text)) return true;
	return (
		(operand.term.searchJsonNumber || !operand.term.serverNumber) &&
		/[.eE]/.test(text) &&
		!Number.isNaN(Number(text)) &&
		!Number.isFinite(Number(text))
	);
}
