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
	"connected-case": "ancestor_id",
	"case-type": "target_case_type",
	relationship: "relationship",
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
	alias = "grouping_index",
): RawBuilder<string> {
	const value = sql.ref(`${alias}.${INDEX_COLUMNS[field]}`);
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
	if (operand === "position") return readField.position;
	if (typeof operand === "number") return sql`${operand}::float8`;
	if (operand.operation === "count-case-leaf")
		return readField.count(operand.leaf);
	if (operand.operation === "string-length")
		return sql`coalesce(octet_length(public.nova_device_utf16(${textRead(operand.text, readField)})) / 2, 0)::float8`;
	if ("value" in operand) {
		const value = positionRead(operand.value, readField);
		switch (operand.operation) {
			case "negate":
				return sql`(-${value})`;
			case "int":
				return sql`trunc(${value})`;
			case "abs":
				return sql`abs(${value})`;
			case "floor":
				return sql`floor(${value})`;
			case "ceiling":
				return sql`ceil(${value})`;
			case "round":
				return sql`floor(public.nova_device_float_math('+', ${value}, 0.5::float8))`;
		}
	}
	if (operand.operation === "choose")
		return sql`(case when ${tileConnectionTest(operand.when, readField)}
			then ${positionRead(operand.yes, readField)} else ${positionRead(operand.no, readField)} end)`;
	return sql`public.nova_device_float_math(
		${operand.operation}, ${positionRead(operand.left, readField)}, ${positionRead(operand.right, readField)})`;
}

type ConnectionValueReader = {
	position: RawBuilder<number>;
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
	return matchingConnections(
		identifier === "*" ? undefined : sql`${identifier}`,
		tileConnectionPredicates(predicates, test),
		unindexedSearchResults,
		caseContext,
		0,
	);
}

function matchingConnections(
	identifier: RawBuilder<unknown> | undefined,
	predicates: readonly CaseTileConnectionPredicate[],
	unindexedSearchResults: boolean,
	caseContext: TermCompileContext | undefined,
	depth: number,
): RawBuilder<unknown> {
	const alias = depth === 0 ? "grouping_index" : `grouping_index_${depth}`;
	const as = sql.id(alias);
	const col = (name: string) => sql.ref(`${alias}.${name}`);
	const indexValue = (attribute: string | undefined, from = alias) => {
		if (attribute === undefined)
			return tileConnectionValue("connected-case", from);
		if (attribute === "case_type")
			return tileConnectionValue("case-type", from);
		if (attribute === "relationship") {
			const relationship = tileConnectionValue("relationship", from);
			return unindexedSearchResults
				? sql<string>`nullif(${relationship}, 'child')`
				: relationship;
		}
		return sql<string>`null::text`;
	};
	const siblingCases = (
		field: Extract<CaseTileRowLeaf, { connection: string }>,
	) => {
		const name =
			field.connection !== "*"
				? sql`${field.connection}`
				: field.fromCase
					? undefined
					: col("identifier");
		return sql`from (${matchingConnections(name, field.filters ?? [], unindexedSearchResults, caseContext, depth + 1)}) as sibling`;
	};
	const readField: ConnectionValueReader = {
		position: sql<number>`${col("connection_position")}::float8`,
		value(field) {
			if (typeof field !== "string") {
				if ("connection" in field) {
					if (field.connection === "*" && !field.fromCase && !field.filters)
						return indexValue(field.indexAttribute);
					const value = indexValue(field.indexAttribute, "sibling");
					return sql`(select ${value} ${siblingCases(field)} where ${value} is not null)`;
				}
				if (!caseContext)
					throw new Error(
						"A tile filter reading the case lost its row context.",
					);
				return tileCaseValue(field, caseContext, unindexedSearchResults);
			}
			const value = tileConnectionValue(field, alias);
			return unindexedSearchResults && field === "relationship"
				? sql<string>`case when ${value} = 'child' then '' else ${value} end`
				: value;
		},
		count(field) {
			if ("connection" in field && (field.fromCase || field.filters))
				return sql`(select count(${indexValue(field.indexAttribute, "sibling")})::float8
					${siblingCases(field)})`;
			return sql`(${readField.value(field)} is not null)::int::float8`;
		},
	};
	const byIdentifier = sql`${col("identifier")} collate "C", ${col("ancestor_id")}`;
	const columns = sql`${col("case_id")}, ${col("ancestor_id")}, ${col("identifier")},
		${col("relationship")}, ${col("target_case_type")}, ${col("depth")}`;
	let query = sql`select ${as}.* from case_indices as ${as}
		where ${col("case_id")} = c.case_id and ${col("depth")} = 1
		${identifier === undefined ? sql`` : sql`and ${col("identifier")} = ${identifier}`}`;
	for (const step of predicates) {
		if (step.kind === "each-position") continue;
		const input = sql`(${query}) as ${as}`;
		if (step.kind === "position") {
			const position = tileConnectionPosition(step.position);
			query = sql`select ${as}.* from ${input} order by ${byIdentifier}
				limit ${position === 0 ? 0 : 1} offset ${Math.max(0, position - 1)}`;
		} else {
			const ranked =
				step.kind === "calculate-position" || isTilePositionTest(step)
					? sql`(select ${as}.*, row_number() over (order by ${byIdentifier}) as connection_position
						from ${input}) as ${as}`
					: input;
			const matches =
				step.kind === "calculate-position"
					? sql`(select case when value = 'NaN'::float8 then false else
						trunc(greatest(0::float8, least(2147483647::float8, value))) =
						${readField.position} end
						from (select ${positionRead(step.value, readField)} as value offset 0) calculated)`
					: tileConnectionTest(step, readField);
			query = sql`select ${columns} from ${ranked} where ${matches}`;
		}
	}
	return query;
}
