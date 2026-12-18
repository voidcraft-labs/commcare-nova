import { isValid, parseISO } from "date-fns";

/** Wire-form calendar date accepted by CommCare's daterange encoding. */
export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isValidCalendarDate(value: string): boolean {
	return ISO_DATE_PATTERN.test(value) && isValid(parseISO(value));
}

/** `DateFields.check`'s calendar arm: month 1-12 and a day the proleptic
 * Gregorian month holds (`DateUtils.daysInMonth`, `isLeap`). */
export function isCoreCalendarDate(
	year: number,
	month: number,
	day: number,
): boolean {
	if (month < 1 || month > 12 || day < 1) return false;
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const length =
		month === 2
			? leap
				? 29
				: 28
			: month === 4 || month === 6 || month === 9 || month === 11
				? 30
				: 31;
	return day <= length;
}
