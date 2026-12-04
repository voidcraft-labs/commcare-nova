import { type RawBuilder, sql } from "kysely";
import { JAVA_TRIMMED_CHARACTERS } from "@/lib/case-store/sql/coreSortNumber";
import {
	type CaseTileConnectionField,
	type CaseTileConnectionPredicate,
	type CaseTileConnectionTest,
	type CaseTilePositionOperand,
	type CaseTileTextOperand,
	caseTileConnectionMatches,
	isTilePositionTest,
	tileConnectionPosition,
	tileConnectionPredicates,
} from "@/lib/domain/caseTileConnectionTest";

const INDEX_COLUMNS = {
	"connected-case": "grouping_index.ancestor_id",
	"case-type": "grouping_index.target_case_type",
	relationship: "grouping_index.relationship",
} as const;

/** A case restore trims the index element's text and keeps its attributes. */
export function tileConnectionValue(
	field: CaseTileConnectionField,
): RawBuilder<string> {
	const value = sql.ref(INDEX_COLUMNS[field]);
	return field === "connected-case"
		? sql<string>`btrim(${value}, ${JAVA_TRIMMED_CHARACTERS})`
		: sql<string>`${value}`;
}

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
			return tileConnectionValue(operand.field);
		case "concat":
			return sql`array_to_string(array[${sql.join(operand.parts.map(textRead))}]::text[], '')`;
	}
}

/** Read the same direct edge in query grouping and in the builder's count. */
function tileConnectionTest(test: CaseTileConnectionTest): RawBuilder<boolean> {
	switch (test.kind) {
		case "compare-position": {
			if (typeof test.left === "number" && typeof test.right === "number")
				return sql<boolean>`${caseTileConnectionMatches(test, () => "", 0)}::boolean`;
			if (test.operation === "=" || test.operation === "!=") {
				const equal = sql`abs(${positionRead(test.left)} - ${positionRead(test.right)}) < 1e-12`;
				return test.operation === "="
					? sql<boolean>`(${equal})`
					: sql<boolean>`not (${equal})`;
			}
			return sql<boolean>`${positionRead(test.left)} ${POSITION_OPERATORS[test.operation]} ${positionRead(test.right)}`;
		}
		case "is":
			return sql<boolean>`${tileConnectionValue(test.field)} = ${test.value}`;
		case "is-not":
			return sql<boolean>`${tileConnectionValue(test.field)} <> ${test.value}`;
		case "match-text": {
			const value = textRead(test.value);
			const pattern = textRead(test.pattern);
			if (test.operation === "=")
				return sql<boolean>`${value} collate "C" = ${pattern}`;
			if (test.operation === "!=")
				return sql<boolean>`${value} collate "C" <> ${pattern}`;
			if (test.operation === "starts-with")
				return sql<boolean>`left(${value}, char_length(${pattern})) collate "C" = ${pattern}`;
			if (test.operation === "ends-with")
				return sql<boolean>`right(${value}, char_length(${pattern})) collate "C" = ${pattern}`;
			return sql<boolean>`strpos(${value} collate "C", ${pattern}) > 0`;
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
		case "text-present":
			return sql<boolean>`length(${textRead(test.value)}) > 0`;
		case "choose":
			return sql<boolean>`case when ${tileConnectionTest(test.when)}
				then ${tileConnectionTest(test.yes)} else ${tileConnectionTest(test.no)} end`;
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
