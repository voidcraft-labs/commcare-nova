import type { CaseRow } from "@/lib/case-store";
import { XPathDate } from "../xpath/types";

/** HQ restores a calendar date. A device-created case starts with its local day. */
export function caseOpenedDateOnDevice(
	row: Pick<CaseRow, "deviceLocalOpenedOn"> & { readonly opened_on: Date | string | null },
): XPathDate | null {
	if (row.opened_on === null) return null;
	const instant = row.opened_on instanceof Date ? row.opened_on : new Date(row.opened_on);
	const milliseconds = instant.getTime();
	if (!Number.isFinite(milliseconds)) return null;
	return row.deviceLocalOpenedOn
		? XPathDate.localDateOf(milliseconds)
		: XPathDate.parse(instant.toISOString().slice(0, 10));
}
