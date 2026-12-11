function shortenExcelName(text: string, size: number) {
	const characters = [...text];
	if (characters.length <= size) return text;
	const side = (size - 3) / 2;
	return `${characters.slice(0, Math.ceil(side)).join("")}...${characters.slice(-Math.floor(side)).join("")}`;
}

/** HQ's generic workbook writer shortens labels in the middle and assigns
 * colliding labels a numeric suffix, using case-insensitive comparison.
 * Fixture tags and columns still keep their original administrative names. */
export function hqWorkbookNames(maxLength: number) {
	const used = new Set<string>();
	const next = (value: string) => {
		const original = shortenExcelName(value, maxLength);
		let result = original;
		for (let suffix = 1; used.has(result.toLowerCase()); suffix++)
			result = shortenExcelName(`${original}${suffix}`, maxLength);
		return result;
	};
	return {
		peek: next,
		use(value: string) {
			const result = next(value);
			used.add(result.toLowerCase());
			return result;
		},
	};
}

export function selectedLookupItemSheet(
	names: readonly string[],
	tag: string,
): string | undefined {
	if (names.length !== 2 || !names.includes("types") || tag === "types")
		return undefined;
	const items = names.find((name) => name !== "types");
	if (items === tag) return items;
	const cleaned = tag
		.replace(/[\x5b\x5c\x3f\x2a\x2f\x3a\x5d]/g, "-")
		.replaceAll("\n", "");
	const native = hqWorkbookNames(31);
	native.use("types");
	const title = native.use(cleaned);
	// HQ creates a default Sheet before changing its title. Openpyxl sees
	// a duplicate for case variants of that title, including the new sheet.
	const written =
		title.toLowerCase() === "sheet" && title !== "Sheet" ? `${title}1` : title;
	return items === written ? items : undefined;
}
