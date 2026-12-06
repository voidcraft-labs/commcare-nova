import { literalStoredInstantText } from "@/lib/domain/expression/instantOperand";

// HQ first checks RE_DATETIME_MATCH, then uses its pinned iso8601
// parser. The character sequences accepted by either alone differ.
const HQ_RECEIVED_DATETIME =
	/^\d{4}\D?(?:0[1-9]|1[0-2])\D?(?:[12]\d|0[1-9]|3[01])[ T](?:[01]\d|2[0-3])\D?[0-5]\d\D?(?:[0-5]\d)?\D?(?:\d{3,6})?(?:[zZ]|[+-](?:[01]\d|2[0-3])\D?(?:[0-5]\d)?)?$/;
const HQ_ISO_DATETIME =
	/^(\d{4})-?(\d{2})-?(\d{2})[ T](\d{2})(?::?(\d{2}))?(?::?(\d{1,2})(?:[.,](\d+))?)?(Z|[+-]\d{2}:?(?:\d{2})?)?$/;

/** HQ normalizes datetime text in the received XForm JSON before applying
 * case updates. The device applies the XML's lexical value. */
export function receivedCaseDatetimeText(value: string): string {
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
	return (
		literalStoredInstantText(
			`${date}T${clock}${fraction ? `.${fraction}` : ""}${offset}`,
		) ?? value
	);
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
