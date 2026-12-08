/**
 * The time zone Preview's device evaluates in, as the server must evaluate
 * it to agree with the browser that ran the form.
 *
 * The browser reports `Intl.DateTimeFormat().resolvedOptions().timeZone`
 * (`caseDataBindingClient.ts::viewerTimeZone`), and its form engine reads
 * every calendar field in that zone. That id can be an IANA `Area/Location`
 * name, a name with no slash (`UTC`, `GMT`, `CET`, `EST5EDT` on older
 * time zone data), or a fixed offset such as `+05:30`. The server reads the
 * same id through its own `Intl`, which accepts each of these and names the
 * zone it means, so the replay sees the browser's calendar.
 *
 * This is not the Postgres gate (`lib/case-store/sql/viewerTimeZone.ts`):
 * Postgres reads an offset spelling with the POSIX sign, so that gate keeps
 * only `Area/Location` names. Nothing here reaches SQL.
 */
export function resolveDeviceTimeZone(
	reported: string | undefined,
): string | undefined {
	if (reported === undefined) return "UTC";
	if (typeof reported !== "string" || reported.length > 64) return undefined;
	try {
		return new Intl.DateTimeFormat("en-US", {
			timeZone: reported,
		}).resolvedOptions().timeZone;
	} catch {
		return undefined;
	}
}

/** What a worker reads when the server cannot read the time zone their
 * browser reported, so the form's dates cannot be checked. */
export function unknownDeviceTimeZoneMessage(reported: string): string {
	return `I couldn't read your computer's time zone (${reported}), so I can't check this form's dates and times. You can set your computer to another time zone, then reopen the form.`;
}
