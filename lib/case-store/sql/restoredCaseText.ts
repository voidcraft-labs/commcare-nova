import { type Expression, sql } from "kysely";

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
