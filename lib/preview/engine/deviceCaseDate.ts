import { XPathDate } from "../xpath/types";

/** A case date as the device's casedb holds it (`CaseChildElement`'s
 * `DateData`). `date_opened` is the calendar day HQ's restore writes, the
 * UTC date of the case's opening, until the device opens the case itself
 * (`isLocalDay`). `last_modified` is always the device's own day of its
 * instant: the restore writes it as a date and time, which Core parses as an
 * instant (`DateUtils.parseDateTime`) and reads in the device's zone. */
export function deviceCaseDate(
	value: Date | string | null,
	isLocalDay?: true,
): XPathDate | null {
	if (value === null) return null;
	const instant = value instanceof Date ? value : new Date(value);
	const milliseconds = instant.getTime();
	if (!Number.isFinite(milliseconds)) return null;
	return isLocalDay
		? XPathDate.localDateOf(milliseconds)
		: XPathDate.parse(instant.toISOString().slice(0, 10));
}
