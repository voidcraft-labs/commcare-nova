import type { CasePropertyDataType } from "@/lib/domain";
import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import type { JsonValue } from "./sql/database";
import type { CaseRow } from "./store";

type RestoredRow = Pick<
	CaseRow,
	"case_id" | "owner_id" | "modified_by" | "properties" | "decimalUserId"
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
		if (row.decimalUserId && typeof value === "number")
			return openJdk17DoubleToString(value);
	}
	return typeof value === "string"
		? normalizeCaseScalarTextValue(value)
		: value;
}

export function restoredCasePropertyText(
	value: JsonValue,
	dataType: CasePropertyDataType | undefined,
): string {
	if (value === null) return "";
	if (Array.isArray(value)) return value.map(String).join(" ");
	if (typeof value === "object") return JSON.stringify(value);
	/* Case XML stores custom properties as lexical element text. JSONB keeps
	 * Nova's authored scalar type, but casedb is the post-serialization device
	 * instance: numbers and booleans therefore arrive as strings just like
	 * values parsed from an XML restore. */
	return dataType === "decimal" && typeof value === "number"
		? openJdk17DoubleToString(value)
		: String(value);
}
