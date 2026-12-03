import { type RawBuilder, sql } from "kysely";
import {
	type CaseTileConnectionPredicate,
	type CaseTileConnectionTest,
	planTileConnectionSelection,
} from "@/lib/domain/caseTileConnectionTest";

const INDEX_COLUMNS = {
	"connected-case": "grouping_index.ancestor_id",
	"case-type": "grouping_index.target_case_type",
	relationship: "grouping_index.relationship",
} as const;

/** Read the same direct edge in query grouping and in the builder's count. */
function tileConnectionTest(test: CaseTileConnectionTest): RawBuilder<boolean> {
	switch (test.kind) {
		case "is":
			return sql<boolean>`${sql.ref(INDEX_COLUMNS[test.field])} = ${test.value}`;
		case "is-not":
			return sql<boolean>`${sql.ref(INDEX_COLUMNS[test.field])} <> ${test.value}`;
		case "all":
		case "any": {
			const op = test.kind === "all" ? sql` and ` : sql` or `;
			const parts = test.tests.map(
				(child) => sql`(${tileConnectionTest(child)})`,
			);
			return sql<boolean>`(${sql.join(parts, op)})`;
		}
		case "not":
			return sql<boolean>`not (${tileConnectionTest(test.test)})`;
		case "constant":
			return test.matches ? sql<boolean>`true` : sql<boolean>`false`;
	}
}

/** The direct edges selected for the current case row (`c`). Keep the
 * positional offset inside the selection so a later filter cannot move it.
 * HQ's restore writes index names in lexical order (CaseBlock._DictToXML). */
export function tileConnectionRows(
	identifier: string,
	predicates?: readonly CaseTileConnectionPredicate[],
	test?: CaseTileConnectionTest,
) {
	const { before, position, after } = planTileConnectionSelection(
		predicates,
		test,
	);
	const name =
		identifier === "*"
			? sql``
			: sql`and grouping_index.identifier = ${identifier}`;
	const condition = (tests: readonly CaseTileConnectionTest[]) =>
		sql.join(
			tests.map((test) => sql`and (${tileConnectionTest(test)})`),
			sql` `,
		);
	const matching = sql`select grouping_index.* from case_indices as grouping_index
		where grouping_index.case_id = c.case_id and grouping_index.depth = 1 ${name} ${condition(before)}`;
	if (position === undefined) return matching;
	return sql`select grouping_index.* from (
		${matching}
		order by grouping_index.identifier collate "C", grouping_index.ancestor_id
		limit ${position === 0 ? 0 : 1} offset ${Math.max(0, position - 1)}
	) as grouping_index where true ${condition(after)}`;
}
