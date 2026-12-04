import type { CasePropertyDataType, CaseType } from "@/lib/domain";
import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import type { JsonValue } from "./sql/database";
import type { CaseRow, DeviceCaseDatabase } from "./store";

type RestoredRow = Pick<
	CaseRow,
	| "case_id"
	| "owner_id"
	| "modified_by"
	| "properties"
	| "decimalProperties"
	| "legacy_time_tags"
>;

/** Old Nova used Z to tag a local clock. Match the saved spelling so a
 * different value that arrived by schema migration cannot inherit the tag. */
export function restoredLegacyWallClock<T>(
	row: Pick<CaseRow, "legacy_time_tags">,
	property: string,
	value: T,
): T | string {
	return typeof value === "string" &&
		/Z$/i.test(value) &&
		row.legacy_time_tags?.[property] === value
		? value.slice(0, -1)
		: value;
}

/** Old signed openings and receipts keep their own snapshot and schema. Use
 * those bytes to identify old clock tags instead of looking at a live row
 * that an entirely different transaction may have edited. */
export function restoreRetainedCaseClocks<
	Row extends Pick<CaseRow, "case_type" | "properties" | "legacy_time_tags">,
	Snapshot extends Pick<
		DeviceCaseDatabase,
		"legacyTimeTagsKnown" | "propertyTypes"
	> & { readonly rows: readonly Row[] },
>(snapshot: Snapshot, caseTypes: readonly CaseType[] | null = null): Snapshot {
	if (snapshot.legacyTimeTagsKnown || snapshot.rows.length === 0)
		return snapshot;
	const declared = new Map(
		caseTypes?.map((type) => [
			type.name,
			new Map(type.properties.map((field) => [field.name, field.data_type])),
		]),
	);
	return {
		...snapshot,
		legacyTimeTagsKnown: true,
		rows: snapshot.rows.map((row) => {
			const restoredType = normalizeCaseScalarTextValue(row.case_type);
			const stored =
				snapshot.propertyTypes?.[row.case_type] ??
				snapshot.propertyTypes?.[restoredType];
			const authored = declared.get(restoredType);
			if (!stored && !authored) return row;
			const tags = Object.entries(row.properties).filter(
				([key, value]) =>
					(stored?.[key] ?? authored?.get(key)) === "time" &&
					typeof value === "string" &&
					/^[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$/i.test(value),
			);
			return tags.length === 0
				? row
				: { ...row, legacy_time_tags: Object.fromEntries(tags) };
		}),
	};
}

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
