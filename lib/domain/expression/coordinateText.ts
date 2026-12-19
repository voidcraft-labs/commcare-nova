import { selectAnswerTokens } from "./choiceValue";

/** The decimal and hexadecimal spellings accepted by Java Double.parseDouble,
 * shared by the distance sort's SQL and the check of fixed coordinates. */
export const COORDINATE_NUMBER = String.raw`^[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|0[xX](?:[0-9A-Fa-f]+(?:\.[0-9A-Fa-f]*)?|\.[0-9A-Fa-f]+)[pP][+-]?[0-9]+)[fFdD]?$`;
const finite = new RegExp(COORDINATE_NUMBER);
const special = ["NaN", "Infinity"];
export const IMPOSSIBLE_COORDINATES = "!";

// Java String.trim discards characters through U+0020 only.
function javaTrim(part: string) {
	let start = 0;
	let end = part.length;
	while (start < end && part.charCodeAt(start) <= 32) start++;
	while (end > start && part.charCodeAt(end - 1) <= 32) end--;
	return part.slice(start, end);
}

function validComponent(part: string) {
	const value = javaTrim(part);
	return finite.test(value) || special.includes(value.replace(/^[+-]/, ""));
}

/** Core's GeoPointData.cast reads two to four space-separated components,
 * including altitude and accuracy when present. A blank bypasses the cast. */
export function distanceTextAdmits(text: string) {
	if (text === "") return true;
	const parts = selectAnswerTokens(text);
	return parts.length >= 2 && parts.length <= 4 && parts.every(validComponent);
}

/** Keep one representative of prefixes that admit exactly the same suffixes.
 * Only the count of completed components and the open number's spelling
 * matter. This keeps joining choices bounded even when each digit is chosen
 * independently. An impossible prefix stays impossible under every suffix. */
export function coordinatePrefix(text: string): string {
	const parts = text.split(/ +/);
	const last = parts.pop() ?? "";
	if (parts.length + Number(last !== "") > 4 || !parts.every(validComponent))
		return IMPOSSIBLE_COORDINATES;
	const complete = "1 ".repeat(parts.length);
	if (last === "") return complete;
	const token = javaTrim(last);
	if (!token) return complete + "\t";
	// Padding after a number can only precede more padding or a separator.
	if (last.charCodeAt(last.length - 1) <= 32)
		return validComponent(token) ? complete + "1\t" : IMPOSSIBLE_COORDINATES;
	const unsigned = token.replace(/^[+-]/, "");
	if (!unsigned) return complete + "+";
	if (special.some((name) => name.startsWith(unsigned)))
		return complete + unsigned;

	// Every unfinished decimal or exponent can end with a digit. A hex
	// significand also needs a binary exponent. Use the complete grammar
	// for both checks, then collapse digit runs, preserving the initial
	// zero that can still introduce hexadecimal notation.
	if (
		!finite.test(token) &&
		!finite.test(token + "0") &&
		!finite.test(token + "0p0")
	)
		return IMPOSSIBLE_COORDINATES;
	if (unsigned === "0") return complete + "0";
	if (/^0[xX]/.test(unsigned)) {
		const [mantissa, exponent] = unsigned.slice(2).split(/[pP]/);
		return exponent === undefined
			? complete + "0x" + mantissa.replace(/[0-9A-Fa-f]+/g, "1")
			: complete + "1e" + exponent.replace(/[0-9]+/g, "1");
	}
	return complete + unsigned.replace(/[0-9]+/g, "1");
}
