import { XPathDate } from "../xpath/types";

/** The restore carries HQ's calendar day; the device retains its own
 * transaction day until a fresh restore supplies a date. */
export function deviceCaseDate(
	value: Date | string | null,
	isLocalTransaction?: true,
): XPathDate | null {
	if (value === null) return null;
	const instant =
		value instanceof Date ? value : new Date(value);
	const milliseconds = instant.getTime();
	if (!Number.isFinite(milliseconds)) return null;
	return isLocalTransaction
		? XPathDate.localDateOf(milliseconds)
		: XPathDate.parse(instant.toISOString().slice(0, 10));
}
