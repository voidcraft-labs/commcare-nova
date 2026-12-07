import { type RawBuilder, sql } from "kysely";
import {
	compileCaseInstanceLeaf,
	type TermCompileContext,
} from "@/lib/case-store/sql/compileTerm";
import { JAVA_TRIMMED_CHARACTERS } from "@/lib/case-store/sql/coreSortNumber";
import {
	type CaseTileConnectionField,
	type CaseTileConnectionPredicate,
	type CaseTileConnectionTest,
	type CaseTilePositionOperand,
	type CaseTileRowLeaf,
	type CaseTileTextOperand,
	type CaseTileValueField,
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
const CASE_IDENTITY_ATTRIBUTES = new Set([
	"case_id",
	"case_type",
	"owner_id",
	"status",
]);
const CASE_RESTORE_ATTRIBUTES = new Set(["external_id", "category", "state"]);

function tileCaseValue(
	field: Extract<CaseTileRowLeaf, { name: string }>,
	context: TermCompileContext,
	unindexed: boolean,
): RawBuilder<string> {
	const { name } = field;
	if (field.attribute) {
		if (
			!CASE_IDENTITY_ATTRIBUTES.has(name) &&
			(unindexed || !CASE_RESTORE_ATTRIBUTES.has(name))
		)
			return sql`null::text`;
		const value = compileCaseInstanceLeaf(field, context);
		return name === "external_id"
			? sql`nullif(${value}::text, '')`
			: sql`${value}::text`;
	}
	if (name === "case_name")
		return sql`btrim(coalesce(${sql.ref(`${context.anchorAlias}.case_name`)}, ''), ${JAVA_TRIMMED_CHARACTERS})`;
	if (name === "last_modified" && unindexed) {
		const value = sql.ref(`${context.anchorAlias}.modified_on`);
		return sql`to_char(timezone('UTC', ${value}), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
	}
	const value = compileCaseInstanceLeaf(field, {
		...context,
		reading: unindexed && name === "date_opened" ? "results" : "casedb",
	});
	return !unindexed && (name === "date_opened" || name === "last_modified")
		? sql`coalesce(${value}::text, '')`
		: sql`${value}::text`;
}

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

function positionRead(
	operand: CaseTilePositionOperand,
	readField: ConnectionValueReader,
): RawBuilder<number> {
	if (operand === "position")
		return sql`${sql.ref("grouping_index.connection_position")}::float8`;
	if (typeof operand === "number") return sql`${operand}::float8`;
	if (operand.operation === "count-case-leaf")
		return readField.count(operand.leaf);
	if ("value" in operand) {
		const value = positionRead(operand.value, readField);
		return operand.operation === "negate"
			? sql`(-${value})`
			: sql`trunc(${value})`;
	}
	if (operand.operation === "choose")
		return sql`(case when ${tileConnectionTest(operand.when, readField)}
			then ${positionRead(operand.yes, readField)} else ${positionRead(operand.no, readField)} end)`;
	return sql`public.nova_device_float_math(
		${operand.operation}, ${positionRead(operand.left, readField)}, ${positionRead(operand.right, readField)})`;
}

type ConnectionValueReader = {
	value(field: CaseTileValueField): RawBuilder<string>;
	count(field: CaseTileRowLeaf): RawBuilder<number>;
};

function textRead(
	operand: CaseTileTextOperand,
	readField: ConnectionValueReader,
): RawBuilder<string> {
	switch (operand.kind) {
		case "text":
			return sql`${operand.value}::text`;
		case "connection":
			return readField.value(operand.field);
		case "case-leaf":
			return sql`coalesce(${readField.value(operand.leaf)}, '')`;
		case "concat":
			return sql`array_to_string(array[${sql.join(operand.parts.map((part) => textRead(part, readField)))}]::text[], '')`;
	}
}

/** Read the same direct edge in query grouping and in the builder's count. */
function tileConnectionTest(
	test: CaseTileConnectionTest,
	readField: ConnectionValueReader,
): RawBuilder<boolean> {
	switch (test.kind) {
		case "compare-position": {
			if (typeof test.left === "number" && typeof test.right === "number")
				return sql<boolean>`${caseTileConnectionMatches(test, { value: () => "", count: () => 0 }, 0)}::boolean`;
			if (test.operation === "=" || test.operation === "!=") {
				const equal = sql`abs(public.nova_device_float_math('-', ${positionRead(test.left, readField)}, ${positionRead(test.right, readField)})) < 1e-12`;
				return test.operation === "="
					? sql<boolean>`(${equal})`
					: sql<boolean>`not (${equal})`;
			}
			return sql<boolean>`(select lhs <> 'NaN'::float8 and rhs <> 'NaN'::float8
				and lhs ${POSITION_OPERATORS[test.operation]} rhs
				from (select ${positionRead(test.left, readField)} as lhs, ${positionRead(test.right, readField)} as rhs offset 0) operands)`;
		}
		case "position-truth": {
			return sql<boolean>`(select value <> 'NaN'::float8 and abs(value) > 1e-12
				from (select ${positionRead(test.value, readField)} as value offset 0) operand)`;
		}
		case "is":
			return sql<boolean>`${readField.value(test.field)} = ${test.value}`;
		case "is-not":
			return sql<boolean>`${readField.value(test.field)} <> ${test.value}`;
		case "match-text": {
			const value = textRead(test.value, readField);
			const pattern = textRead(test.pattern, readField);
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
			// A scalar node set can raise when it has several values. Keep Core's
			// lexical short circuit even when a later term can be indexed by SQL.
			const all = test.kind === "all";
			const parts = test.tests.map((child) => {
				const condition = tileConnectionTest(child, readField);
				return all
					? sql`when not coalesce(${condition}, false) then false`
					: sql`when ${condition} then true`;
			});
			return sql<boolean>`(case ${sql.join(parts, sql` `)} else ${all} end)`;
		}
		case "not":
			return sql<boolean>`not (${tileConnectionTest(test.test, readField)})`;
		case "text-present":
			return sql<boolean>`length(${textRead(test.value, readField)}) > 0`;
		case "ignore-text":
			return sql<boolean>`coalesce(length(${textRead(test.value, readField)}), 0) < 0`;
		case "choose":
			return sql<boolean>`case when ${tileConnectionTest(test.when, readField)}
				then ${tileConnectionTest(test.yes, readField)} else ${tileConnectionTest(test.no, readField)} end`;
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
	unindexedSearchResults = false,
	caseContext?: TermCompileContext,
) {
	const siblingCases = (identifier: string) => sql`from case_indices as sibling
		where sibling.case_id = c.case_id and sibling.depth = 1
		${identifier === "*" ? sql`` : sql`and sibling.identifier = ${identifier}`}`;
	const siblingValue = (attribute: string | undefined) => {
		if (attribute === undefined)
			return sql`btrim(sibling.ancestor_id, ${JAVA_TRIMMED_CHARACTERS})`;
		if (attribute === "case_type") return sql`sibling.target_case_type`;
		if (attribute === "relationship")
			return unindexedSearchResults
				? sql`nullif(sibling.relationship, 'child')`
				: sql`sibling.relationship`;
		return sql`null::text`;
	};
	const selectedConnectionValue = (attribute: string | undefined) => {
		if (attribute === undefined) return tileConnectionValue("connected-case");
		if (attribute === "case_type") return tileConnectionValue("case-type");
		if (attribute === "relationship") {
			const relationship = tileConnectionValue("relationship");
			return unindexedSearchResults
				? sql<string>`nullif(${relationship}, 'child')`
				: relationship;
		}
		return sql<string>`null::text`;
	};
	const readField: ConnectionValueReader = {
		value(field) {
			if (typeof field !== "string") {
				if ("connection" in field) {
					if (field.fromCase) {
						const value = siblingValue(field.indexAttribute);
						return sql`(select ${value} ${siblingCases(field.connection)} and ${value} is not null)`;
					}
					if (field.connection === "*")
						return selectedConnectionValue(field.indexAttribute);
					return sql`(select ${siblingValue(field.indexAttribute)}
						${siblingCases(field.connection)} order by sibling.ancestor_id limit 1)`;
				}
				if (!caseContext)
					throw new Error(
						"A tile filter reading the case lost its row context.",
					);
				return tileCaseValue(field, caseContext, unindexedSearchResults);
			}
			const value = tileConnectionValue(field);
			return unindexedSearchResults && field === "relationship"
				? sql<string>`case when ${value} = 'child' then '' else ${value} end`
				: value;
		},
		count(field) {
			if ("connection" in field && field.fromCase)
				return sql`(select count(${siblingValue(field.indexAttribute)})::float8
					${siblingCases(field.connection)})`;
			return sql`(${readField.value(field)} is not null)::int::float8`;
		},
	};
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
			const ranked =
				step.kind === "calculate-position" || isTilePositionTest(step)
					? sql`(select grouping_index.*, row_number() over (order by ${byIdentifier}) as connection_position
					from ${input}) as grouping_index`
					: input;
			const matches =
				step.kind === "calculate-position"
					? sql`(select case when value = 'NaN'::float8 then false else
						trunc(greatest(0::float8, least(2147483647::float8, value))) =
						grouping_index.connection_position::float8 end
						from (select ${positionRead(step.value, readField)} as value offset 0) calculated)`
					: tileConnectionTest(step, readField);
			query = sql`select ${columns} from ${ranked} where ${matches}`;
		}
	}
	return query;
}
