import type { CaseType } from "@/lib/domain";
import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import {
	restoredCasePropertyText,
	restoredLegacyWallClock,
} from "@/lib/domain/restoredCaseText";
import type { JsonValue } from "./sql/database";
import type { CaseRow, DeviceCaseDatabase } from "./store";

export { restoredCasePropertyText, restoredLegacyWallClock };

type RestoredRow = Pick<
	CaseRow,
	| "case_id"
	| "owner_id"
	| "modified_by"
	| "properties"
	| "decimalProperties"
	| "legacy_time_tags"
>;

/** Carry the stored types needed to spell numeric JSON values when the row
 * leaves its snapshot, for example as a case-list choice or a form preload. */
export function withDeviceDecimals<
	T extends Pick<CaseRow, "properties" | "decimalProperties">,
>(
	row: T,
	fields: Iterable<string>,
): T & { readonly decimalProperties?: readonly string[] } {
	const names = Array.from(fields).filter(
		(name) => typeof row.properties[name] === "number",
	);
	if (names.length) return { ...row, decimalProperties: names };
	if (!row.decimalProperties) return row;
	const { decimalProperties: _decimalProperties, ...restored } = row;
	return restored as T;
}

export function schemaDecimalFields(type: CaseType | undefined): string[] {
	return (
		type?.properties
			.filter((field) => field.data_type === "decimal")
			.map((field) => field.name) ?? []
	);
}

export function withSnapshotDecimals<
	T extends Pick<CaseRow, "case_type" | "properties" | "decimalProperties">,
>(rows: readonly T[], types: DeviceCaseDatabase["propertyTypes"]): T[] {
	const byType = new Map(
		Object.entries(types ?? {}).map(([type, fields]) => [
			type,
			Object.keys(fields).filter((name) => fields[name] === "decimal"),
		]),
	);
	return rows.map((row) => {
		const decimals =
			byType.get(row.case_type) ??
			byType.get(normalizeCaseScalarTextValue(row.case_type));
		return decimals === undefined ? row : withDeviceDecimals(row, decimals);
	});
}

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
	if (key === "owner_id" || key === "userid") {
		const owner = Object.hasOwn(row.properties, "userid")
			? row.properties.userid
			: row.owner_id || row.modified_by || undefined;
		if (owner === undefined || owner === null) return owner;
		// Both names expose the same scalar on the device. List-valued
		// properties arrive as space-separated text in a case restore.
		return normalizeCaseScalarTextValue(
			restoredCasePropertyText(
				owner,
				row.decimalProperties?.includes("userid") ? "decimal" : undefined,
			),
		);
	}
	if (typeof stored === "number" && row.decimalProperties?.includes(key))
		return openJdk17DoubleToString(stored);
	return typeof stored === "string"
		? normalizeCaseScalarTextValue(restoredLegacyWallClock(row, key, stored))
		: stored;
}
