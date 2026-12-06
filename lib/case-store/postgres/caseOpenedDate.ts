import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";

/** The server parses the full iso8601 2.0 date grammar for its opened_on
 * column. The device only parses three dash-separated calendar fields. */
const HQ_OPENED_DATE =
	/^(?<year>[0-9]{4})(?:(?:-(?<monthDash>[0-9]{1,2})|(?<month>[0-9]{2})(?!$))(?:(?:-(?<dayDash>[0-9]{1,2})|(?<day>[0-9]{2}))(?:[ T](?<hour>[0-9]{2})(?::?(?<minute>[0-9]{2}))?(?::?(?<second>[0-9]{1,2})(?:[.,](?<fraction>[0-9]+))?)?(?:Z|(?<offsetSign>[-+])(?<offsetHour>[0-9]{2}):?(?<offsetMinute>[0-9]{2})?)?)?)?)?$/;
const CORE_DAY = /^(?<year>[0-9]+)-(?<month>[0-9]+)-(?<day>[0-9]+)$/;

function calendarDay(year: number, month: number, day: number) {
	if (year < 1 || year > 9999) return undefined;
	const instant = new Date(0);
	instant.setUTCFullYear(year, month - 1, day);
	return instant.getUTCMonth() === month - 1 &&
		instant.getUTCDate() === day &&
		instant.getUTCFullYear() === year
		? instant
		: undefined;
}

export function caseOpenedDateWrite(
	text: string,
): { readonly received: string; readonly device: string | null } | undefined {
	const fields = HQ_OPENED_DATE.exec(text)?.groups;
	if (!fields) return undefined;
	const day = calendarDay(
		Number(fields.year),
		Number(fields.monthDash ?? fields.month ?? 1),
		Number(fields.dayDash ?? fields.day ?? 1),
	);
	const hour = Number(fields.hour ?? 0);
	const minute = Number(fields.minute ?? 0);
	const second = Number(fields.second ?? 0);
	const offset =
		Number(fields.offsetHour ?? 0) * 60 + Number(fields.offsetMinute ?? 0);
	if (!day || hour > 23 || minute > 59 || second > 59 || offset >= 1440)
		return undefined;
	day.setUTCSeconds(
		hour * 3600 +
			minute * 60 +
			second -
			(fields.offsetSign === "-" ? -1 : 1) * offset * 60,
	);
	const fraction = (fields.fraction ?? "").padEnd(6, "0").slice(0, 6);
	const deviceFields = CORE_DAY.exec(
		normalizeCaseScalarTextValue(text),
	)?.groups;
	const device =
		deviceFields &&
		calendarDay(
			Number(deviceFields.year),
			Number(deviceFields.month),
			Number(deviceFields.day),
		);
	return {
		received: day.toISOString().replace(".000Z", `.${fraction}Z`),
		device: device?.toISOString() ?? null,
	};
}
