import { type AliasableExpression, type Expression, sql } from "kysely";
import type { CaseType } from "@/lib/domain";
import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import { schemaForDataType } from "@/lib/domain/expression/jsonSchema";
import type { CaseReading } from "@/lib/domain/expression/temporalType";
import { readOnce } from "./bindOnce";
import { JAVA_TRIMMED_CHARACTERS } from "./coreSortNumber";

/** Core trims the restored type. HQ's index and the delivered results keep
 * the submitted spelling, and administrative reads use the stored value. */
export function caseTypeAt(alias: string, reading?: CaseReading) {
	const value = sql.ref(`${alias}.case_type`);
	return reading === "casedb"
		? sql<string>`btrim(${value}, ${sql.lit(JAVA_TRIMMED_CHARACTERS)})`
		: sql<string>`${value}`;
}

/** HQ restores and indexes every case as either closed or open. Older
 * Nova rows can leave the latter implicit in a null storage column. */
export function caseStatusAt(alias: string) {
	return sql<string>`case when ${sql.ref(`${alias}.status`)} = 'closed' then 'closed' else 'open' end`;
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

/** JSON choices retain their case leaf's token order. */
export function caseLeafJsonText(value: Expression<unknown>) {
	return sql`case when jsonb_typeof(${value}) = 'array' then
		(select coalesce(string_agg(choice, ' ' order by ordinality), '')
		 from jsonb_array_elements_text(${value}) with ordinality as listed(choice, ordinality))
		else ${value} #>> '{}' end`;
}

export function storedJsonbText(
	propertiesRef: string,
	property: string,
	readArray: boolean,
): AliasableExpression<unknown> {
	const properties = sql.ref(propertiesRef);
	return readArray
		? caseLeafJsonText(sql`${properties} -> ${property}::text`)
		: sql`${properties} ->> ${property}::text`;
}

const STORED_DECIMAL_SCHEMA = JSON.stringify(schemaForDataType("decimal"));

export interface RestoredPropertyTypes {
	readonly appId: string;
	readonly caseTypeSchemas?: ReadonlyMap<string, CaseType>;
	readonly devicePropertyTypes?: import("../store").DeviceCaseDatabase["propertyTypes"];
}

/** Inline Search rows use the saved app's property declarations to render
 * old JSON numbers in the same form as the delivered result instance. */
export function searchResultCaseText(
	alias: string,
	property: string,
	types: RestoredPropertyTypes,
	raw: AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	const decimalTypes = [...(types.caseTypeSchemas?.values() ?? [])]
		.filter((type) =>
			type.properties.some(
				(field) => field.name === property && field.data_type === "decimal",
			),
		)
		.map((type) => type.name);
	if (decimalTypes.length === 0) return raw;
	const json = sql`${sql.ref(`${alias}.properties`)} -> ${property}::text`;
	return sql`case when jsonb_typeof(${json}) = 'number'
		and ${caseTypeAt(alias, "results")} = any(${decimalTypes}::text[])
		then public.nova_device_decimal_text((${json})::float8) else ${raw} end`;
}

/** The text of an XML case leaf after the device has restored it. */
export function restoredPropertyText(
	alias: string,
	property: string,
	types: RestoredPropertyTypes,
	raw = storedJsonbText(`${alias}.properties`, property, true),
	literalOwnerChild = false,
): AliasableExpression<unknown> {
	const column = (name: string) => sql.ref(`${alias}.${name}`);
	const properties = column("properties");
	if (property === "case-id")
		return sql`case when jsonb_exists(${properties}, 'case-id') then ${column("case_id")} end`;
	const owner =
		(property === "owner_id" && !literalOwnerChild) || property === "userid";
	const key = owner ? "userid" : property;
	const value = owner ? storedJsonbText(`${alias}.properties`, key, true) : raw;
	const decimalTypes = [...(types.caseTypeSchemas?.values() ?? [])]
		.filter((type) =>
			type.properties.some(
				(field) => field.name === key && field.data_type === "decimal",
			),
		)
		.map((type) => type.name);
	const json = sql`${properties} -> ${key}::text`;
	const caseType = caseTypeAt(alias, "casedb");
	const isDecimal =
		types.devicePropertyTypes === undefined
			? sql`(select (decl.schema->'properties'->${key}::text) in
				('{"type":"number"}'::jsonb, ${sql.lit(STORED_DECIMAL_SCHEMA)}::jsonb)
				from case_type_schemas decl where decl.app_id = ${types.appId} and decl.case_type = ${caseType})`
			: sql`(${JSON.stringify(types.devicePropertyTypes)}::jsonb->${caseType}->>${key}::text) = 'decimal'`;
	const restored = sql`case when jsonb_typeof(${json}) = 'number' and
		coalesce(${isDecimal}, ${caseType} = any(${decimalTypes}::text[]))
		then public.nova_device_decimal_text((${json})::float8)
		else coalesce(${legacyWallClockText(alias, key, json)}, ${value}) end`;
	const shown = owner
		? sql`case when jsonb_exists(${properties}, 'userid') then ${restored}
			else coalesce(nullif(${column("owner_id")}, ''), ${column("modified_by")}) end`
		: restored;
	return sql`btrim(${shown}, ${sql.lit(JAVA_TRIMMED_CHARACTERS)})`;
}

/** A lexical calendar day. A retained value that cannot name one never
 * participates in a date comparison or aborts the rest of the query. The
 * text is read once (`readOnce`): every path tests its shape first. */
export function compileStoredDate(
	text: AliasableExpression<unknown>,
	year: "fixed" | "device" = "fixed",
) {
	return readOnce("stored_date_text", text, (stored) => {
		// DateData submits the integer year. PostgreSQL can read a
		// short year as a month or a modern year. Pad only for this
		// typed read, retaining the original case text everywhere else.
		const shape =
			year === "device"
				? sql`'^([0-9]{4}|[1-9][0-9]{0,2}|[1-9][0-9]{4,5})-[0-9]{2}-[0-9]{2}$'`
				: sql`'^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`;
		const date =
			year === "device"
				? sql`lpad(${stored}, greatest(10, length(${stored})), '0')`
				: stored;
		return sql<Date | null>`case when (${stored}) ~ ${shape}
				and pg_input_is_valid(${date}, 'date') then (${date})::date end`;
	});
}
