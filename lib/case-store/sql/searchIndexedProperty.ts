import { type Expression, sql } from "kysely";
import { storedJsonbText } from "./restoredCaseText";

/** The index writes these system values alongside every saved custom value,
 * including when both entries have the same literal key. */
const metadata = new Map([
	["@case_id", { property: "case_id", column: "case_id" }],
	["@case_type", { property: "case_type", column: "case_type" }],
	["@owner_id", { property: "owner_id", column: "owner_id" }],
	["@status", { property: "status", column: "status" }],
	["name", { property: "case_name", column: "case_name" }],
	["case_name", { property: "case_name", column: "case_name" }],
	["external_id", { property: "external_id", column: "external_id" }],
	[
		"date_opened",
		{ property: "date_opened", column: "opened_on", temporal: true },
	],
	["closed_on", { property: "closed_on", column: "closed_on", temporal: true }],
	[
		"last_modified",
		{ property: "last_modified", column: "modified_on", temporal: true },
	],
]);

export function searchIndexedMetadata(key: string) {
	return metadata.get(key);
}

export function searchIndexedHeaderText(
	value: Expression<unknown>,
	temporal = false,
) {
	return temporal
		? sql<string>`coalesce(to_char(timezone('UTC', (${value})::timestamptz), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '')`
		: sql<string>`coalesce((${value})::text, '')`;
}

export function searchIndexedPropertyTexts(
	alias: string,
	key: string,
): [Expression<unknown>, ...Expression<unknown>[]] {
	const physical = storedJsonbText(`${alias}.properties`, key, true);
	const header = searchIndexedMetadata(key);
	return header
		? [
				physical,
				searchIndexedHeaderText(
					sql.ref(`${alias}.${header.column}`),
					header.temporal,
				),
			]
		: [physical];
}

/** A blank criterion matches a missing key or an explicit blank entry. A
 * missing custom shadow does not make a nonblank header match. */
export function searchIndexedPropertyMissing(
	entries: readonly Expression<unknown>[],
) {
	return sql<boolean>`((${sql.join(
		entries.map((entry) => sql`(${entry}) is null`),
		sql` and `,
	)})
		or ${sql.join(
			entries.map((entry) => sql`coalesce((${entry})::text = '', false)`),
			sql` or `,
		)})`;
}
