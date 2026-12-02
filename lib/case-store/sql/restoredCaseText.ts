import { type Expression, sql } from "kysely";
import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import type { CaseReading } from "@/lib/domain/expression/temporalType";
import { JAVA_TRIMMED_CHARACTERS } from "./coreSortNumber";

/** Core trims the restored type. HQ's index and the delivered results keep
 * the submitted spelling, and administrative reads use the stored value. */
export function caseTypeAt(alias: string, reading?: CaseReading) {
	const value = sql.ref(`${alias}.case_type`);
	return reading === "casedb"
		? sql<string>`btrim(${value}, ${sql.lit(JAVA_TRIMMED_CHARACTERS)})`
		: sql<string>`${value}`;
}

/** Use the normal type index for exact spellings, and the small restored-type
 * index only for rows whose type changes when Core restores it. */
export function matchesCaseTypes(
	alias: string,
	names: readonly string[],
	reading: CaseReading,
) {
	const raw = caseTypeAt(alias);
	if (reading !== "casedb") return sql<boolean>`${raw} = any(${names}::text[])`;
	const deviceNames = names.filter(
		(name) => normalizeCaseScalarTextValue(name) === name,
	);
	const restored = caseTypeAt(alias, reading);
	return sql<boolean>`(${raw} = any(${deviceNames}::text[]) or (${raw} <> ${restored} and ${restored} = any(${deviceNames}::text[])))`;
}

/** A matching provenance tag marks the last character as Nova's older
 * storage suffix. Return null when the stored value has its own spelling. */
export function legacyWallClockText(
	alias: string,
	property: string,
	stored: Expression<unknown>,
) {
	const tag = sql`${sql.ref(`${alias}.legacy_time_tags`)} -> ${property}::text`;
	return sql<string | null>`
		case when ${stored} = ${tag} and ${stored} #>> '{}' ~* 'Z$' then left(${stored} #>> '{}', -1) end
	`;
}
