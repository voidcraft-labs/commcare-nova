import { type RawBuilder, sql } from "kysely";
import {
	type CaseTileConnectionPredicate,
	type CaseTileConnectionTest,
	type CaseTilePositionOperand,
	isTilePositionTest,
	tileConnectionPosition,
	tileConnectionPredicates,
} from "@/lib/domain/caseTileConnectionTest";

const INDEX_COLUMNS = {
	"connected-case": "grouping_index.ancestor_id",
	"case-type": "grouping_index.target_case_type",
	relationship: "grouping_index.relationship",
} as const;

const POSITION_OPERATORS = {
	"=": sql`=`,
	"!=": sql`<>`,
	"<": sql`<`,
	"<=": sql`<=`,
	">": sql`>`,
	">=": sql`>=`,
} as const;

function positionRead(operand: CaseTilePositionOperand) {
	if (operand === "position")
		return sql.ref("grouping_index.connection_position");
	if (operand === "last") return sql.ref("grouping_index.connection_count");
	return sql`${operand}::double precision`;
}

/** Read the same direct edge in query grouping and in the builder's count. */
function tileConnectionTest(test: CaseTileConnectionTest): RawBuilder<boolean> {
	switch (test.kind) {
		case "compare-position":
			return sql<boolean>`${positionRead(test.left)} ${POSITION_OPERATORS[test.operation]} ${positionRead(test.right)}`;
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
	const name =
		identifier === "*"
			? sql``
			: sql`and grouping_index.identifier = ${identifier}`;
	const byIdentifier = sql`grouping_index.identifier collate "C", grouping_index.ancestor_id`;
	const reverseIdentifier = sql`grouping_index.identifier collate "C" desc, grouping_index.ancestor_id desc`;
	const columns = sql`grouping_index.case_id, grouping_index.ancestor_id,
		grouping_index.identifier, grouping_index.relationship, grouping_index.target_case_type,
		grouping_index.depth`;
	let query = sql`select grouping_index.* from case_indices as grouping_index
		where grouping_index.case_id = c.case_id and grouping_index.depth = 1 ${name}`;
	for (const step of tileConnectionPredicates(predicates, test)) {
		if (step.kind === "each-position") continue;
		const input = sql`(${query}) as grouping_index`;
		if (step.kind === "position") {
			const position = tileConnectionPosition(step.position);
			query = sql`select grouping_index.* from ${input} order by ${byIdentifier}
				limit ${position === 0 ? 0 : 1} offset ${Math.max(0, position - 1)}`;
		} else if (step.kind === "last-position") {
			query = sql`select grouping_index.* from ${input} order by ${reverseIdentifier} limit 1`;
		} else {
			const ranked = isTilePositionTest(step)
				? sql`(select grouping_index.*, row_number() over (order by ${byIdentifier}) as connection_position,
					count(*) over () as connection_count from ${input}) as grouping_index`
				: input;
			query = sql`select ${columns} from ${ranked} where ${tileConnectionTest(step)}`;
		}
	}
	return query;
}
