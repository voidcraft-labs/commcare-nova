/** Java's final Double.intValue() narrowing after FunctionUtils.toInt(). */
export function javaIntValue(value: number): number {
	if (Number.isNaN(value)) return 0;
	if (value >= 2_147_483_647) return 2_147_483_647;
	if (value <= -2_147_483_648) return -2_147_483_648;
	return Math.trunc(value);
}

/** XPathSubstrFunc uses zero-based UTF-16 offsets, with negative offsets
 * from the end. An end past the text gives a blank. An end still negative
 * after adjustment throws in Java, so there is no string result. */
export function deviceSubstring(
	text: string,
	start: number,
	end = text.length,
) {
	if (text.length === 0) return "";
	if (start < 0) start += text.length;
	if (end < 0) end += text.length;
	if (end < 0) return;
	return end > text.length ? "" : text.slice(Math.max(0, start), end);
}

/** XPathSubstringAfterFunc keeps the whole input when the marker is
 * missing. XPathSubstringBeforeFunc returns a blank in that case. */
export function deviceSubstringAt(
	side: "substring-before" | "substring-after",
	text: string,
	marker: string,
) {
	const index = text.indexOf(marker);
	if (side === "substring-before")
		return index <= 0 ? "" : text.slice(0, index);
	return index === -1 ? text : text.slice(index + marker.length);
}

/** XPathTranslateFunc maps independent Java UTF-16 char units, including
 * the two halves of an astral character. Deletion takes precedence over
 * even the first replacement for a repeated source unit. */
export function compileXPathTranslation(from: string, to: string) {
	const replacementLimit = Math.min(from.length, to.length);
	const replacements = new Map<string, string>();
	for (let index = 0; index < replacementLimit; index += 1) {
		const fromUnit = from[index] ?? "";
		if (!replacements.has(fromUnit)) {
			replacements.set(fromUnit, to[index] ?? "");
		}
	}
	for (let index = replacementLimit; index < from.length; index++)
		replacements.set(from[index], "");
	return (str: string) => {
		let result = "";
		for (let index = 0; index < str.length; index++) {
			const ch = str[index];
			result += replacements.get(ch) ?? ch;
		}
		return result;
	};
}

/** XPathJoinChunkFunc inserts the separator between groups of UTF-16
 * units. A zero chunk size fails only on reaching the second unit. */
export function deviceChunkedText(
	input: string,
	separator: string,
	chunkSize: number,
	limit = Number.POSITIVE_INFINITY,
) {
	if (input.length < 2) return input;
	if (chunkSize === 0) return;
	const count = Math.floor((input.length - 1) / Math.abs(chunkSize));
	if (input.length + count * separator.length > limit) return;
	let output = "";
	for (let index = 0; index < input.length; index += 1) {
		if (index !== 0 && index % chunkSize === 0) output += separator;
		output += input[index] ?? "";
	}
	return output;
}

function compareJavaStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/** XPathSortByFunc breaks ties by the target text in the same direction.
 * Both sort functions take ownership of a freshly split list. */
export function sortedDeviceText(
	values: string[],
	direction: 1 | -1,
	comparisons?: readonly string[],
) {
	if (!comparisons)
		return values
			.sort((a, b) => direction * compareJavaStrings(a, b))
			.join(" ");
	return values
		.map((target, index) => ({ target, comparison: comparisons[index] ?? "" }))
		.sort((a, b) => {
			const compared = compareJavaStrings(a.comparison, b.comparison);
			return direction * (compared || compareJavaStrings(a.target, b.target));
		})
		.map(({ target }) => target)
		.join(" ");
}
