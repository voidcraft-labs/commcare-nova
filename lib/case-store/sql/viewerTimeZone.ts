import {
	fixedOffsetZone,
	resolveDeviceTimeZone,
} from "@/lib/domain/deviceTimeZone";
import { ViewerTimeZoneUnreadableError } from "../errors";

/**
 * The worker's time zone, read exactly as Preview reads it
 * (`lib/domain/deviceTimeZone.ts::resolveDeviceTimeZone`): an
 * `Area/Location` name, `UTC`, or a fixed offset such as `+05:30`. No id
 * means UTC. An id Preview cannot read refuses with Preview's own message
 * (`ViewerTimeZoneUnreadableError`) instead of reading the worker's dates in
 * some other zone.
 *
 * The result is the zone a JavaScript reader passes to `Intl`. A SQL reader
 * takes `sqlViewerTimeZone`, the same zone as Postgres spells it.
 */
export function resolveViewerTimeZone(
	viewerTimeZone: string | undefined,
): string {
	const zone = resolveDeviceTimeZone(viewerTimeZone);
	if (zone === undefined)
		throw new ViewerTimeZoneUnreadableError(viewerTimeZone ?? "");
	return zone;
}

/**
 * The worker's time zone as Postgres's `timezone(zone, …)` reads it, for
 * every zone `resolveViewerTimeZone` reads.
 *
 * - An `Area/Location` name and `UTC` are the same tzdb zones in Postgres.
 *   `Intl` has already replaced a slashless name (`CET`, `EST5EDT`, `GMT`)
 *   with its `Area/Location` zone or `UTC`, which matters: Postgres reads a
 *   name in its abbreviation table first, so a bare `CET` there would be a
 *   fixed +01:00 all summer.
 * - A fixed offset is written as a POSIX zone, whose sign is the opposite of
 *   ISO 8601's (positive is west of Greenwich): `+05:30` becomes
 *   `<+0530>-05:30`.
 */
export function postgresTimeZone(zone: string): string {
	const offset = fixedOffsetZone(zone);
	if (offset === undefined) return zone;
	const west = offset.sign === "+" ? "-" : "+";
	return `<${offset.sign}${offset.hours}${offset.minutes}>${west}${offset.hours}:${offset.minutes}`;
}

/** The worker's time zone, read as Preview reads it, spelled for Postgres. */
export function sqlViewerTimeZone(viewerTimeZone: string | undefined): string {
	return postgresTimeZone(resolveViewerTimeZone(viewerTimeZone));
}
