import { selectAnswerTokens } from "./choiceValue";

/** The decimal and hexadecimal spellings accepted by Java Double.parseDouble,
 * shared by the distance sort's SQL and the check of fixed coordinates. */
export const COORDINATE_NUMBER = String.raw`^[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|0[xX](?:[0-9A-Fa-f]+(?:\.[0-9A-Fa-f]*)?|\.[0-9A-Fa-f]+)[pP][+-]?[0-9]+)[fFdD]?$`;
const finite = new RegExp(COORDINATE_NUMBER);

/** Core's GeoPointData.cast reads two to four space-separated components,
 * including altitude and accuracy when present. A blank bypasses the cast. */
export function distanceTextAdmits(text: string) {
	if (text === "") return true;
	const parts = selectAnswerTokens(text);
	return (
		parts.length >= 2 &&
		parts.length <= 4 &&
		parts.every((part) => {
			// Java String.trim discards characters through U+0020 only.
			let start = 0;
			let end = part.length;
			while (start < end && part.charCodeAt(start) <= 32) start++;
			while (end > start && part.charCodeAt(end - 1) <= 32) end--;
			const value = part.slice(start, end);
			return finite.test(value) || /^[+-]?(?:NaN|Infinity)$/.test(value);
		})
	);
}
