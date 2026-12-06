import characters from "./hqDecimalCharacters.json";

export const { source: hqDecimalCharacters, ascii: hqDecimalAscii } =
	characters;

const digits = new Map(
	[...hqDecimalCharacters].map((digit, index) => [
		digit,
		hqDecimalAscii[index],
	]),
);

export const hqDecimalWhitespace = new Set(characters.space);

/** Unicode decimal properties come from the pinned HQ CPython runtime. */
export function hqAsciiDecimalDigits(value: string) {
	return [...value].map((char) => digits.get(char) ?? char).join("");
}

const decimalDigit = "[0-9](?:_?[0-9])*";
const hqFloat = new RegExp(
	`^[+-]?(?:${decimalDigit}(?:[.](?:${decimalDigit})?)?|[.]${decimalDigit})(?:[eE][+-]?${decimalDigit})?$`,
);

/** CPython accepts non-ASCII Unicode spaces and the C ASCII spaces. */
function hqDecimalSpelling(value: string): string {
	const text = [...value]
		.map((char) =>
			char > "\x7f" && hqDecimalWhitespace.has(char) ? " " : char,
		)
		.join("")
		.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "");
	return hqAsciiDecimalDigits(text);
}

export function hqFiniteFloat(value: string): number | undefined {
	const spelling = hqDecimalSpelling(value);
	if (!hqFloat.test(spelling)) return;
	const number = Number(spelling.replaceAll("_", ""));
	return Number.isFinite(number) ? number : undefined;
}

const hqInteger = /^[+-]?[0-9](?:_?[0-9])*$/;

/** Python's int() text grammar for the right side of child-case counts. */
export function hqIntegerText(value: string): bigint | undefined {
	const text = hqDecimalSpelling(value);
	if (!hqInteger.test(text)) return;
	const spelling = text.replaceAll("_", "");
	if (spelling.replace(/^[+-]/, "").length > 4300) return;
	return BigInt(spelling);
}
