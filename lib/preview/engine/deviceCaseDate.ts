import { XPathDate } from "../xpath/types";

/** A case date as casedb holds it (`CaseChildElement`'s `DateData`). A
 * restored date is the day of HQ's UTC text in every device zone: Core's
 * `DateUtils.parseDateTime` keeps the text's date fields and moves only the
 * clock (`parseTimeAndStore`). A local transaction is stamped with the
 * device's own offset, so it holds the device's day until a fresh restore
 * supplies HQ's. */
export function deviceCaseDate(
	value: Date | string | null,
	isLocalTransaction?: true,
): XPathDate | null {
	if (value === null) return null;
	const instant = value instanceof Date ? value : new Date(value);
	const milliseconds = instant.getTime();
	if (!Number.isFinite(milliseconds)) return null;
	return isLocalTransaction
		? XPathDate.localDateOf(milliseconds)
		: XPathDate.parse(instant.toISOString().slice(0, 10));
}
