import { hqIntegerText } from "./hqDecimalText";

export type SearchCountSpelling = {
	kind: "number" | "quoted";
	text: string;
};

/** HQ truncates binary64 fractions and parses quoted values with Python int().
 * The threshold can be clipped for Preview since HQ's related-case limit is
 * far below JavaScript's safe integer limit. Keep the spelling for publish. */
export function searchCountThreshold(bound: SearchCountSpelling) {
	const { kind, text } = bound;
	if (kind === "quoted") {
		const exact = hqIntegerText(text);
		return exact === undefined ? undefined : clampThreshold(Number(exact));
	}
	if (!/^(?:[0-9]+(?:[.][0-9]*)?|[.][0-9]+)$/.test(text)) return;
	const value = Number(text);
	if (text.includes(".") && !Number.isFinite(value)) return;
	if (!text.includes(".") && text.length > 4300) return;
	return clampThreshold(Math.trunc(value));
}

function clampThreshold(value: number) {
	return Math.max(
		Number.MIN_SAFE_INTEGER,
		Math.min(Number.MAX_SAFE_INTEGER, value),
	);
}
