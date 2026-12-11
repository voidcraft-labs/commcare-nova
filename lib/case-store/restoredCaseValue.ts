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

type ClockSnapshot<
	Row extends Pick<CaseRow, "case_type" | "properties" | "legacy_time_tags">,
> = Pick<DeviceCaseDatabase, "legacyTimeTagsKnown" | "propertyTypes"> & {
	readonly rows: readonly Row[];
};

/** The `HH:MM:SSZ` Time values of each row of a snapshot written before
 * legacy clock provenance (`DeviceCaseDatabase.legacyTimeTagsKnown`), read
 * from the snapshot's own schema, or `undefined` for a snapshot that carries
 * its provenance. */
function unprovenancedClockTags<
	Row extends Pick<CaseRow, "case_type" | "properties" | "legacy_time_tags">,
>(
	snapshot: ClockSnapshot<Row>,
	caseTypes: readonly CaseType[] | null,
): (readonly [string, string][])[] | undefined {
	if (snapshot.legacyTimeTagsKnown || snapshot.rows.length === 0) return;
	const declared = new Map(
		caseTypes?.map((type) => [
			type.name,
			new Map(type.properties.map((field) => [field.name, field.data_type])),
		]),
	);
	return snapshot.rows.map((row) => {
		const restoredType = normalizeCaseScalarTextValue(row.case_type);
		const stored =
			snapshot.propertyTypes?.[row.case_type] ??
			snapshot.propertyTypes?.[restoredType];
		const authored = declared.get(restoredType);
		if (!stored && !authored) return [];
		return Object.entries(row.properties).flatMap(([key, value]) =>
			(stored?.[key] ?? authored?.get(key)) === "time" &&
			typeof value === "string" &&
			/^[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$/i.test(value)
				? [[key, value] as [string, string]]
				: [],
		);
	});
}

/** Whether a snapshot was written before legacy clock provenance and holds a
 * Time value whose reading that provenance decides. Nothing Nova writes now
 * has that shape; a reader meeting one asks the person to load it again. */
export function holdsUnprovenancedClocks<
	Row extends Pick<CaseRow, "case_type" | "properties" | "legacy_time_tags">,
>(
	snapshot: ClockSnapshot<Row>,
	caseTypes: readonly CaseType[] | null = null,
): boolean {
	return (
		unprovenancedClockTags(snapshot, caseTypes)?.some(
			(tags) => tags.length > 0,
		) === true
	);
}

/** An accepted submission's receipt keeps its own snapshot and schema. Use
 * those bytes to identify old clock tags instead of looking at a live row
 * that an entirely different transaction may have edited. */
export function restoreRetainedCaseClocks<
	Row extends Pick<CaseRow, "case_type" | "properties" | "legacy_time_tags">,
	Snapshot extends ClockSnapshot<Row>,
>(snapshot: Snapshot, caseTypes: readonly CaseType[] | null = null): Snapshot {
	const tags = unprovenancedClockTags(snapshot, caseTypes);
	if (tags === undefined) return snapshot;
	return {
		...snapshot,
		legacyTimeTagsKnown: true,
		rows: snapshot.rows.map((row, index) =>
			tags[index].length === 0
				? row
				: { ...row, legacy_time_tags: Object.fromEntries(tags[index]) },
		),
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
