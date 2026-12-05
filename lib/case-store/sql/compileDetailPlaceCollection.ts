import { sql } from "kysely";
import { locationFixtureCoordinateText } from "@/lib/organization/locationFixtureCoordinate";
import type { DetailFixtureRowsQuery } from "../store";
import type { ExpressionCompileContext } from "./compileExpression";
import type { DynamicLookupRowsQuery } from "./compileLookup";

/** Bind the worker's flat fixture in its actual order. The selected case
 * remains the outer case, so a tab filter can compare both records. */
export function compileDetailPlaceCollection(
	source: Extract<DetailFixtureRowsQuery["source"], { kind: "places" }>,
	context: ExpressionCompileContext,
) {
	const rowAlias = "detail_place";
	const { rows, levels, properties, expression } = source;
	const body = expression.rootOnly
		? [{ id: "locations" }]
		: [...rows]
				.sort((a, b) =>
					a.siteCode < b.siteCode ? -1 : a.siteCode > b.siteCode ? 1 : 0,
				)
				.flatMap((row) => {
					const level = levels[row.levelUuid];
					if (!level) return [];
					return [
						{
							id: row.id,
							type: level.code,
							name: row.name,
							site_code: row.siteCode,
							external_id: row.externalId ?? "",
							latitude: locationFixtureCoordinateText(row.latitude),
							longitude: locationFixtureCoordinateText(row.longitude),
							levels: Object.fromEntries(
								Object.keys(levels).map((id) => [
									id,
									row.lineage[id] ?? (row.levelUuid === id ? row.id : ""),
								]),
							),
							properties: Object.fromEntries(
								properties.map((id) => [id, row.values[id] ?? ""]),
							),
						},
					];
				});
	const projection = sql`(select body ->> 'id' as id, body, ordinal as order_key
		from jsonb_array_elements(${JSON.stringify(body)}::jsonb)
		with ordinality as fixture_place(body, ordinal))`;
	let query = context.db.selectFrom(
		projection.as(rowAlias),
	) as unknown as DynamicLookupRowsQuery;
	const rowContext: ExpressionCompileContext = {
		...context,
		locationRowAlias: rowAlias,
		organizationLevels: levels,
	};
	const compile = context.compilePredicate;
	if (expression.where.length && !compile)
		throw new Error("A Details place filter needs a predicate compiler.");
	if (compile)
		for (const test of expression.where)
			query = query.where(compile(test, rowContext));
	return { query, rowAlias, rowContext };
}
