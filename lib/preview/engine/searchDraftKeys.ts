/** A Search request key belongs to the authored field. Range bounds,
 * receipts and the blank checkbox live in a separate Preview namespace. */
export const choiceReadingKey = (name: string) => "=choice:" + name;
export const isChoiceReading = (key: string) => key.startsWith("=choice:");

export const RANGE_DRAFT_PARTS = ["starting", "from", "to"] as const;
type SearchDraftPart = (typeof RANGE_DRAFT_PARTS)[number] | "opening" | "blank";

export function searchDraftKey(name: string, part: SearchDraftPart): string {
	// "=" is unavailable in authored Search keys because they are locale keys.
	return `=${part}:${name}`;
}

export function searchDraftPart(
	key: string,
): { readonly name: string; readonly part: SearchDraftPart } | undefined {
	const match = /^=(starting|from|to|opening|blank):([\s\S]+)$/.exec(key);
	if (match) return { name: match[2], part: match[1] as SearchDraftPart };
}

/** Existing App Tests and tool callers use suffixes for range bounds and
 * blanks. A newly authored field of that exact name takes the bare key. */
export function readSearchAnswerKey(
	key: string,
	fieldNames: ReadonlySet<string>,
): string {
	if (fieldNames.has(key)) return key;
	const legacy = /^([\s\S]+):(starting|from|to|opening|blank)$/.exec(key);
	return legacy && fieldNames.has(legacy[1])
		? searchDraftKey(legacy[1], legacy[2] as SearchDraftPart)
		: key;
}

/** Keep returning the previous tool spelling when it names only one answer. */
export function writeSearchAnswerKey(
	key: string,
	fieldNames: ReadonlySet<string>,
): string {
	const draft = searchDraftPart(key);
	if (draft === undefined) return key;
	const legacy = `${draft.name}:${draft.part}`;
	return fieldNames.has(legacy) ? key : legacy;
}
