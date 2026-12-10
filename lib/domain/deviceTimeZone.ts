/**
 * The time zone a worker's device evaluates in, read from the id their
 * browser reports. This is the one definition of a readable zone: Preview's
 * form engine and replay read it, and the case store's SQL reads it, so a
 * form's own date checks, a case list filter and a saved Search range all
 * see the same calendar.
 *
 * The browser reports `Intl.DateTimeFormat().resolvedOptions().timeZone`.
 * That id can be an IANA `Area/Location` name, a name with no slash (`UTC`,
 * `GMT`, `CET`, `EST5EDT`), or a fixed offset such as `+05:30`. The server
 * reads it through its own `Intl`, which names the zone it means: an
 * `Area/Location` name (`CET` is `Europe/Brussels`, `EST5EDT` is
 * `America/New_York`), `UTC` (for `GMT`, `Etc/UTC` and the like), or an
 * offset in `±HH:MM`. Those three shapes are the zones Nova reads; any
 * other id, and an id `Intl` refuses, is a zone Nova cannot read.
 */
export function resolveDeviceTimeZone(
	reported: string | undefined,
): string | undefined {
	if (reported === undefined) return "UTC";
	if (typeof reported !== "string" || reported.length > 64) return undefined;
	let zone: string;
	try {
		zone = new Intl.DateTimeFormat("en-US", {
			timeZone: reported,
		}).resolvedOptions().timeZone;
	} catch {
		return undefined;
	}
	return zone === "UTC" || zone.includes("/") || fixedOffsetZone(zone)
		? zone
		: undefined;
}

/** A fixed offset's parts: the sign (east of UTC is `+`, as ISO 8601
 * writes it) and the offset in hours and minutes. */
export interface FixedOffset {
	readonly sign: "+" | "-";
	readonly hours: string;
	readonly minutes: string;
}

/** A fixed-offset zone id as `Intl` names it, `+05:30` or `-03:00`.
 * Anything else is no fixed offset. */
export function fixedOffsetZone(zone: string): FixedOffset | undefined {
	if (zone.length !== 6 || zone[3] !== ":") return undefined;
	const sign = zone[0];
	if (sign !== "+" && sign !== "-") return undefined;
	const hours = zone.slice(1, 3);
	const minutes = zone.slice(4, 6);
	const digits = (text: string) =>
		[...text].every((character) => character >= "0" && character <= "9");
	return digits(hours) && digits(minutes)
		? { sign, hours, minutes }
		: undefined;
}

/** The heading of a screen that stops on a time zone the server cannot
 * read, above `unreadableViewerTimeZoneMessage`. */
export const UNREADABLE_VIEWER_TIME_ZONE_TITLE =
	"I couldn't read your computer's time zone";

/** What a case list, a case's details or a Search's results say in place of
 * what they read when the server cannot read the time zone the browser
 * reported. Reading it again finds the same, so it offers no Try again. */
export function unreadableViewerTimeZoneMessage(reported: string): string {
	return `Your computer reports the time zone ${reported}, which I can't read, so I can't show these dates and times as a device in your time zone would. You can set your computer to another time zone, then reload this page.`;
}

/** What a worker reads when the server cannot read the time zone their
 * browser reported, so the form's dates cannot be checked. */
export function unknownDeviceTimeZoneMessage(reported: string): string {
	return `I couldn't read your computer's time zone (${reported}), so I can't check this form's dates and times. You can set your computer to another time zone, then reopen the form.`;
}
