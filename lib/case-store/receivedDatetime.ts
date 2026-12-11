import { literalStoredInstantText } from "@/lib/domain/expression/instantOperand";
import { CaptureSubmissionRejectedError } from "./errors";

// HQ first checks RE_DATETIME_MATCH, then uses its pinned iso8601
// parser. The character sequences accepted by either alone differ.
const HQ_RECEIVED_DATETIME =
	/^\d{4}\D?(?:0[1-9]|1[0-2])\D?(?:[12]\d|0[1-9]|3[01])[ T](?:[01]\d|2[0-3])\D?[0-5]\d\D?(?:[0-5]\d)?\D?(?:\d{3,6})?(?:[zZ]|[+-](?:[01]\d|2[0-3])\D?(?:[0-5]\d)?)?$/;
const HQ_ISO_DATETIME =
	/^(\d{4})-?(\d{2})-?(\d{2})[ T](\d{2})(?::?(\d{2}))?(?::?(\d{1,2})(?:[.,](\d+))?)?(Z|[+-]\d{2}:?(?:\d{2})?)?$/;

/** The receiver validates a case transaction's date attribute separately
 * from a datetime answer. Its ISO parser accepts an unpadded month and day.
 * Core still reads the original XML spelling in the device's time zone. */
export function receivedCaseModifiedAt(value: string): string | undefined {
	const calendar = /^(\d{4})-(\d{1,2})-(\d{1,2})(T.*)?$/.exec(value);
	if (!calendar) return undefined;
	const [, year, month, day, clock = ""] = calendar;
	if (year === "0000") return undefined;
	const normalizedClock = clock.replace(
		/[.,](\d+)/,
		(_, fraction: string) => `.${fraction.slice(0, 6)}`,
	);
	const offset = /([+-])(\d{2}):?(\d{2})?$/.exec(normalizedClock);
	if (offset && Number(offset[2]) * 60 + Number(offset[3] ?? 0) >= 1440)
		return undefined;
	const padded = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}${normalizedClock}`;
	const received = literalStoredInstantText(padded);
	return received?.endsWith("Z") && !received.startsWith("0000-")
		? received
		: undefined;
}

/** HQ normalizes datetime text in the received XForm JSON before applying
 * case updates. The device applies the XML's lexical value. */
export function receivedCaseDatetimeText(value: string): string {
	const received = receivedCaseDatetimeSpelling(value);
	if (received === undefined)
		throw new CaptureSubmissionRejectedError(
			"The form sent a date and time outside CommCare HQ’s UTC range. Use a value from year 1 through 9999 in UTC.",
		);
	return received;
}

/** Undefined means HQ cannot convert the offset into Python’s UTC year range.
 * The recovery scan uses the result without trying to submit the old text. */
export function receivedCaseDatetimeSpelling(
	value: string,
): string | undefined {
	// Python's end anchor also matches just before one final newline.
	const matched = value.endsWith("\n") ? value.slice(0, -1) : value;
	if (!HQ_RECEIVED_DATETIME.test(matched)) return value;
	const parsed = HQ_ISO_DATETIME.exec(matched);
	if (!parsed || parsed[1] === "0000") return value;
	const [
		,
		year,
		month,
		day,
		hour,
		minute = "00",
		second = "00",
		fraction,
		zone = "Z",
	] = parsed;
	const date = `${year}-${month}-${day}`;
	const offset = zone.endsWith(":") ? zone.slice(0, -1) : zone;
	if (offset !== "Z") {
		const digits = offset.slice(1).replace(":", "");
		const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2));
		// HQ's Python timezone constructor rejects offsets of 24 hours or more.
		if (minutes >= 24 * 60) return value;
	}
	const clock = `${hour}:${minute}:${second.padStart(2, "0")}`;
	const normalized = literalStoredInstantText(
		`${date}T${clock}${fraction ? `.${fraction}` : ""}${offset}`,
	);
	if (normalized === undefined) return value;
	if (offset !== "Z" && (date === "0001-01-01" || date === "9999-12-31")) {
		const digits = offset.slice(1).replace(":", "");
		const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2));
		const utcMinute =
			Number(hour) * 60 +
			Number(minute) -
			(offset.startsWith("-") ? -minutes : minutes);
		if (
			(date === "0001-01-01" && utcMinute < 0) ||
			(date === "9999-12-31" && utcMinute >= 24 * 60)
		)
			return undefined;
	}
	// HQ formats the received timestamp with strftime("%Y") on Linux.
	return normalized.replace(/^0+(?=\d{1,3}-)/, "");
}

/** A signed device record can keep a type that HQ changed while receiving it. */
export function hasReceivedCaseTypeSpelling(row: {
	readonly case_type: string;
	readonly deviceDiffersFromRestore?: true;
}): boolean {
	return (
		row.deviceDiffersFromRestore === true &&
		receivedCaseDatetimeText(row.case_type) !== row.case_type
	);
}
