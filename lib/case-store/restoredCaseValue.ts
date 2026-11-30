import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import type { JsonValue } from "./sql/database";
import type { CaseRow } from "./store";

type RestoredRow = Pick<
	CaseRow,
	"case_id" | "owner_id" | "modified_by" | "properties"
>;

/** Core looks up the dynamic case-id key in its ID slot. The owner's
 * attribute and userid child share one entry, set by create or update. */
export function restoredCaseValue(
	row: RestoredRow,
	key: string,
	stored: JsonValue | undefined,
): JsonValue | undefined;
export function restoredCaseValue(
	row: RestoredRow,
	key: string,
	stored: JsonValue | Date | undefined,
): JsonValue | Date | undefined;
export function restoredCaseValue(
	row: RestoredRow,
	key: string,
	stored: JsonValue | Date | undefined,
) {
	if (key === "case_id") return row.case_id;
	if (key === "case-id")
		return Object.hasOwn(row.properties, key) ? row.case_id : undefined;
	let value = stored;
	if (key === "owner_id" || key === "userid") {
		value = Object.hasOwn(row.properties, "userid")
			? row.properties.userid
			: row.owner_id || row.modified_by || undefined;
	}
	return typeof value === "string"
		? normalizeCaseScalarTextValue(value)
		: value;
}
