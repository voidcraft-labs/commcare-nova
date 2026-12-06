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

/** CPython float accepts non-ASCII Unicode spaces and the C ASCII spaces. */
export function hqFiniteFloat(value: string): number | undefined {
	const text = [...value]
		.map((char) =>
			char > "\x7f" && hqDecimalWhitespace.has(char) ? " " : char,
		)
		.join("")
		.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "");
	const spelling = hqAsciiDecimalDigits(text);
	if (!hqFloat.test(spelling)) return;
	const number = Number(spelling.replaceAll("_", ""));
	return Number.isFinite(number) ? number : undefined;
}
