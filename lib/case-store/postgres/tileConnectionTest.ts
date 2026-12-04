import { type RawBuilder, sql } from "kysely";
import {
	type CaseTileConnectionPredicate,
	type CaseTileConnectionTest,
	type CaseTilePositionOperand,
	type CaseTileTextOperand,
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
	return sql`${operand}::double precision`;
}

function textRead(operand: CaseTileTextOperand): RawBuilder<string> {
	switch (operand.kind) {
		case "text":
			return sql`${operand.value}::text`;
		case "connection":
			return sql`${sql.ref(INDEX_COLUMNS[operand.field])}::text`;
		case "concat":
			return sql`concat(${sql.join(operand.parts.map(textRead))})`;
	}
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
		case "match-text": {
			const value = textRead(test.value);
			const pattern = textRead(test.pattern);
			switch (test.operation) {
				case "starts-with":
					return sql<boolean>`left(${value}, char_length(${pattern})) collate "C" = ${pattern}`;
				case "ends-with":
					return sql<boolean>`right(${value}, char_length(${pattern})) collate "C" = ${pattern}`;
				case "contains":
					return sql<boolean>`strpos(${value} collate "C", ${pattern}) > 0`;
			}
		}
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
		} else {
			const ranked = isTilePositionTest(step)
				? sql`(select grouping_index.*, row_number() over (order by ${byIdentifier}) as connection_position
					from ${input}) as grouping_index`
				: input;
			query = sql`select ${columns} from ${ranked} where ${tileConnectionTest(step)}`;
		}
	}
	return query;
}
