import { type RawBuilder, sql } from "kysely";
import type { CaseTileConnectionTest } from "@/lib/domain/caseTileConnectionTest";

const INDEX_COLUMNS = {
	"connected-case": "grouping_index.ancestor_id",
	"case-type": "grouping_index.target_case_type",
	relationship: "grouping_index.relationship",
} as const;

/** Read the same direct edge in query grouping and in the builder's count. */
export function tileConnectionTest(
	test: CaseTileConnectionTest,
): RawBuilder<boolean> {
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
