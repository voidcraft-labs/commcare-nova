/** HQ's selected-table download uses the generic Excel writer, which shortens
 * titles in the middle. Its upload uses the tag itself. The exact table tag
 * must still be checked in the definition row. */
export function selectedLookupItemSheet(
	names: readonly string[],
	tag: string,
): string | undefined {
	if (
		names.length !== 2 ||
		!names.includes("types") ||
		tag.toLowerCase() === "types"
	)
		return undefined;
	const items = names.find((name) => name !== "types");
	if (items === tag) return items;
	const cleaned = [
		...tag.replace(/[\x5b\x5c\x3f\x2a\x2f\x3a\x5d]/g, "-").replaceAll("\n", ""),
	];
	const exported =
		cleaned.length <= 31
			? cleaned.join("")
			: `${cleaned.slice(0, 14).join("")}...${cleaned.slice(-14).join("")}`;
	return items === exported ? items : undefined;
}
