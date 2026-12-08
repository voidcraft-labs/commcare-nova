/**
 * How a stored case value reads on the device.
 *
 * A case restore carries every property as lexical element text, so the
 * device's case database holds text whatever type Nova stored. These pure
 * projections are shared by the case store and by Preview's own case
 * database, which therefore read one value alike.
 */

import type { CasePropertyDataType } from "./casePropertyTypes";
import { openJdk17DoubleToString } from "./expression/openJdk17DoubleString";

/** A stored case value as Postgres returns it. */
type StoredCaseValue =
	| string
	| number
	| boolean
	| null
	| readonly StoredCaseValue[]
	| { readonly [key: string]: StoredCaseValue };

/** Old Nova used Z to tag a local clock. Match the saved spelling so a
 * different value that arrived by schema migration cannot inherit the tag. */
export function restoredLegacyWallClock<T>(
	row: { readonly legacy_time_tags?: Readonly<Record<string, string>> },
	property: string,
	value: T,
): T | string {
	return typeof value === "string" &&
		/Z$/i.test(value) &&
		row.legacy_time_tags?.[property] === value
		? value.slice(0, -1)
		: value;
}

export function restoredCasePropertyText(
	value: StoredCaseValue,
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
