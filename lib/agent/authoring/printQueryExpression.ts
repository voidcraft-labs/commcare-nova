import {
	readChosenCaseId,
	readChosenCaseProperty,
} from "@/lib/domain/expression/chosenCase";
import type { RecordQueryContext } from "@/lib/domain/expression/context";
import { DISTANCE_UNITS } from "@/lib/domain/expression/distance";
import { formatNumeric } from "@/lib/domain/expression/numberLiteral";
import {
	isWorkerRestoredCaseQuery,
	type RestoredPropertyFilter,
	restoredPropertyNode,
} from "@/lib/domain/expression/ruleSets";
import { expressionRowScope } from "@/lib/domain/expression/typeChecker";
import {
	type Expression,
	formNodeKey,
	isConditionArm,
	isExpression,
	isRelationPath,
	type Literal,
	type RelationPath,
	restoredCasePosition,
	type Term,
} from "@/lib/domain/expression/types";
import { functionRow } from "@/lib/domain/expression/vocabulary/functions";
import {
	CASE_BOOLEAN_CALLS,
	CASE_DATA_CALLS,
	CASE_DATUM_NUMERIC_CALLS,
	CASE_SEQUENCE_CALLS,
	CASE_UTF16_REWRITE_CALLS,
	FUNCTION_REGISTRY,
	WORKER_SEARCH_SCALAR_CALLS,
} from "@/lib/domain/expressionFunctions";
import { caseReferenceText } from "@/lib/domain/hashtagSegments";
import type { LookupRead } from "@/lib/domain/lookupRead";
import type { Uuid } from "@/lib/domain/uuid";
import { quoteAuthoringLiteral as quote } from "./expressionSyntax";
import type { CaseChangePathStep } from "./queryExpressions";

export interface QueryPrintContext {
	readonly columnOutput?: boolean;
	caseChangePath?(
		node: CaseChangePathStep["node"],
	): readonly CaseChangePathStep[];
	typeContext: RecordQueryContext;
	forRelation(relation: RelationPath): QueryPrintContext;
	forDeviceRecords(caseType?: string): QueryPrintContext;
	forTable(tableId: string): QueryPrintContext;
	/** The scope a condition over the open cases of one type reads them in:
	 *  `#row/<property>` is the case the condition looks at. */
	forRows(caseType: string): QueryPrintContext;
	reference(term: Term): string | undefined;
	choiceValues(
		field: Uuid,
		options: readonly Uuid[],
	): readonly string[] | undefined;
	memberName?(table: string, column: string | undefined, id: string): string;
	name(
		kind:
			| "table"
			| "column"
			| "operation"
			| "location"
			| "level"
			| "module"
			| "place-property",
		id: string,
		owner?: string,
	): string;
}

/** `base` with its own references printed by `reference`. Every other member
 *  calls `base` itself: a scope is a class instance whose methods live on its
 *  prototype, which an object spread would leave behind. */
function withReference(
	base: QueryPrintContext,
	reference: QueryPrintContext["reference"],
): QueryPrintContext {
	const { caseChangePath, memberName } = base;
	return {
		typeContext: base.typeContext,
		...(caseChangePath && {
			caseChangePath: (node) => caseChangePath.call(base, node),
		}),
		forRelation: (relation) => base.forRelation(relation),
		forDeviceRecords: (caseType) => base.forDeviceRecords(caseType),
		forTable: (tableId) => base.forTable(tableId),
		forRows: (caseType) => base.forRows(caseType),
		reference,
		choiceValues: (field, options) => base.choiceValues(field, options),
		...(memberName && {
			memberName: (table, column, id) =>
				memberName.call(base, table, column, id),
		}),
		name: (kind, id, owner) => base.name(kind, id, owner),
	};
}

const comparisonOperators = {
	eq: "=",
	neq: "!=",
	gt: ">",
	gte: ">=",
	lt: "<",
	lte: "<=",
};
const call = (name: string, ...args: string[]) => `${name}(${args.join(", ")})`;

const numeric = formatNumeric;
function literal(value: Literal): string {
	if (
		(value.searchJsonNumber || value.searchJsonData) &&
		typeof value.value === "string"
	)
		return call("search-json", quote(value.value));
	if (value.serverNumber && typeof value.value === "string")
		return call("server-number", quote(value.value));
	const content =
		typeof value.value === "string"
			? quote(value.value)
			: typeof value.value === "number"
				? numeric(value.value)
				: value.value === null
					? "null()"
					: `${value.value}()`;
	// Distinguish a literal containing both quote styles from a calculated concat.
	return value.data_type !== undefined
		? call("literal", content, quote(value.data_type))
		: content.startsWith("concat(")
			? call("literal", content)
			: content;
}
function relation(value: RelationPath): string {
	switch (value.kind) {
		case "self":
			return "self()";
		case "ancestor":
			return call(
				"ancestor",
				...value.via.map((step) =>
					step.throughCaseType === undefined
						? quote(step.identifier)
						: call("link", quote(step.identifier), quote(step.throughCaseType)),
				),
			);
		case "subcase":
		case "any-relation":
			return call(
				value.kind === "subcase" ? "children" : "related",
				value.ofCaseType === undefined
					? "unbounded()"
					: quote(value.ofCaseType),
				quote(value.identifier),
			);
	}
}

/** The one record type a `cases` collection lists, where its first
 *  condition is `record-type() = '<type>'`, the shape every editor stores. */
export function rowCaseType(
	value: Extract<Expression, { kind: "cases" }>,
): string | undefined {
	if (value.source !== "casedb") return undefined;
	const first = value.where[0];
	if (first?.kind !== "eq") return undefined;
	const { left, right } = first;
	return left.kind === "term" &&
		left.term.kind === "case-row-type" &&
		right.kind === "term" &&
		right.term.kind === "case-type"
		? right.term.caseType
		: undefined;
}

export function queryPrinter(
	context: QueryPrintContext,
	caseNodeTest = false,
	propertyFilter?: RestoredPropertyFilter,
) {
	const identity = (
		kind: Parameters<QueryPrintContext["name"]>[0],
		id: string,
		owner?: string,
	) => quote(context.name(kind, id, owner));
	function selector(table: string, read: LookupRead): string {
		const member = (column: string | undefined, id: string) =>
			quote(context.memberName?.(table, column, id) ?? id);
		const property = (
			column: string,
			ref: NonNullable<
				Extract<LookupRead, { columnId: unknown }>["propertyId"]
			>,
		) =>
			typeof ref === "string"
				? member(column, ref)
				: call("source-detail", quote(ref.sourceName));
		if (typeof read === "string") return identity("column", read, table);
		if ("attributeId" in read)
			return call("row-detail", member(undefined, read.attributeId));
		let base = identity("column", read.columnId, table);
		if (read.positionBeforeFilter && read.occurrence !== undefined)
			base = call("value-at", base, String(read.occurrence));
		if (read.where)
			base = call(
				"value-with",
				base,
				property(read.columnId, read.where.propertyId),
				quote(read.where.equals),
			);
		if (!read.positionBeforeFilter && read.occurrence !== undefined)
			base = call("value-at", base, String(read.occurrence));
		if (read.propertyId)
			base = call(
				"value-detail",
				base,
				property(read.columnId, read.propertyId),
			);
		return base;
	}
	function printerForRows(
		rows: Extract<Expression, { kind: "cases" | "table-rows" }>,
	) {
		if (rows.kind === "table-rows")
			return queryPrinter(context.forTable(rows.tableId));
		const scope = expressionRowScope(rows, context.typeContext);
		const scoped = context.forDeviceRecords(
			scope?.kind === "case" ? scope.caseType : undefined,
		);
		return queryPrinter(
			rows.source === "search-results"
				? withReference(scoped, (value) =>
						value.kind === "prop" && !value.via
							? caseRowProperty("record-property", value)
							: scoped.reference(value),
					)
				: scoped,
		);
	}
	function caseRowProperty(
		name: string,
		value: Extract<Term, { kind: "prop" }>,
	) {
		return call(
			name,
			quote(value.property),
			...(value.caseType ? [quote(value.caseType)] : []),
		);
	}
	function searchAnswers(
		rows: Extract<Term, { kind: "search-field-nodes" }>,
		tests: readonly Expression[] = [],
	): string {
		if (rows.unavailable)
			return call(
				"search-answers",
				quote(rows.anyChild ? "unavailable-all" : "unavailable"),
				quote(rows.unavailable === "standalone" ? "" : rows.unavailable.inline),
				...tests.map(queryPrinter(context).nodeTest),
			);
		if (rows.supplier !== undefined)
			return call(
				"search-answers",
				quote(rows.anyChild ? "earlier-all" : "earlier"),
				identity("module", rows.supplier),
				...tests.map(queryPrinter(context).nodeTest),
			);
		const mode = rows.legacySearchInstance
			? rows.anyChild
				? "legacy-all"
				: "legacy"
			: rows.anyChild
				? "all"
				: "fields";
		return call(
			"search-answers",
			...(tests.length || mode !== "fields" ? [quote(mode)] : []),
			...tests.map(queryPrinter(context).nodeTest),
		);
	}
	function term(value: Term): string {
		// #case would acquire the query's type, or have no type to bind.
		// Preserve the absence of a type on a standard row property.
		if (
			value.kind === "prop" &&
			!value.caseType &&
			restoredPropertyNode(value) === "property"
		)
			return value.property === "case_id"
				? "record-id()"
				: caseRowProperty("record-property", value);
		if (value.kind === "prop" && value.searchIndexKey)
			return call(
				value.searchIndexKey === "step"
					? "search-index-step"
					: "search-index-key",
				quote(value.searchIndexSource ?? value.property),
				...(value.via === undefined ? [] : [relation(value.via)]),
			);
		if (
			value.kind === "prop" &&
			value.property === "case_type" &&
			!value.searchStoredKey
		)
			return call(
				"indexed-case-type",
				...(value.via === undefined ? [] : [relation(value.via)]),
			);
		if (value.kind === "prop" && value.searchNameAlias)
			return call(
				"indexed-case-name",
				...(value.via === undefined ? [] : [relation(value.via)]),
			);
		if (value.kind === "prop" && value.searchStoredKey)
			return call(
				"stored-search-property",
				quote(value.property),
				...(value.via === undefined ? [] : [relation(value.via)]),
			);
		if (value.kind === "prop" && value.listedCase)
			return caseRowProperty("listed-case-property", value);
		if (value.kind === "input" && value.legacySearchInstance)
			return call("search", quote(value.searchInputUuid), quote("legacy"));
		if (
			value.kind === "input" &&
			(value.relativeToAnswer || value.originalSearchContext)
		)
			return call(
				"search",
				quote(value.searchInputUuid),
				quote(value.originalSearchContext ? "original" : "current"),
			);
		const reference =
			value.kind === "field" && value.spelling !== undefined
				? undefined
				: context.reference(value);
		if (reference !== undefined) return reference;
		switch (value.kind) {
			case "literal":
				return literal(value);
			case "form-case":
				return caseReferenceText(value.caseType, value.property);
			case "prop":
				if (value.caseType === undefined)
					throw new Error("This record property has no scoped record type.");
				if (value.readReached && value.via?.kind === "ancestor")
					return call(
						"property",
						quote(value.caseType),
						quote(value.property),
						call(
							"reached",
							...value.via.via.map(({ identifier }) => quote(identifier)),
						),
					);
				return value.via === undefined
					? call("property", quote(value.caseType), quote(value.property))
					: call(
							"property",
							quote(value.caseType),
							quote(value.property),
							relation(value.via),
						);
			case "choice": {
				const values = context.choiceValues(value.field, value.options);
				if (values === undefined)
					throw new Error("A saved choice no longer belongs to its question.");
				return literal({ kind: "literal", value: values.join(" ") });
			}
			case "case-type":
				return quote(value.caseType);
			case "restored-links":
				return `index/${value.identifier ?? "*"}${value.detail === "record-type" ? "/@case_type" : value.detail ? "/@relationship" : ""}`;
			case "choice-row-node":
				if (
					propertyFilter === "link" &&
					(value.detail === "record-type" || value.detail === "relationship")
				)
					return call(
						"record-attribute",
						quote(
							value.detail === "record-type" ? "case_type" : "relationship",
						),
					);
				if (value.detail === "children") return "*";
				if (value.detail === "search-field-name")
					return call("search-answer-name");
				return value.detail === "record-type"
					? "@case_type"
					: value.detail
						? value.detail === "group-key"
							? "@key"
							: "@relationship"
						: call("choice-value");
			case "search-field-nodes":
				return searchAnswers(value);
			case "restored-property":
				if (
					propertyFilter === "link" ||
					(value.parentRow === true) !== (propertyFilter === "property")
				)
					throw new Error("This property needs its own restored case.");
				return call(
					value.attribute ? "record-attribute" : "stored-property",
					quote(value.name),
				);
			case "search-result-field":
				return call("result-field", quote(value.name));
			case "case-row-type":
				return "record-type()";
			case "case-index":
				return call("linked-record-id", quote(value.identifier));
			case "input":
				return call("search", quote(value.searchInputUuid));
			case "capture-link":
				return call("capture-link", term({ kind: "field", uuid: value.field }));
			case "form-node": {
				const { node, spelling } = value;
				if (node.kind === "form-case-effect" && value.filters !== undefined) {
					const path = context.caseChangePath?.(node) ?? [];
					const tests = queryPrinter(context, true);
					return call(
						"filter-case-change",
						term({ ...value, filters: undefined }),
						...value.filters.map(({ step, where }) => {
							const name = path.find(
								(entry) => formNodeKey(entry.node) === formNodeKey(step),
							)?.name;
							if (name === undefined)
								throw new Error("The case change’s filter has no form path.");
							return call(
								"form-step",
								quote(name),
								...where.map(tests.nodeTest),
							);
						}),
					);
				}
				if (
					node.kind === "form-case-effect" &&
					node.part === undefined &&
					value.filters === undefined &&
					!value.rootWildcard
				) {
					const operation = identity("operation", node.operation);
					const createValue = {
						"case-name": "case-change-name",
						"case-type": "case-change-type",
						"owner-id": "case-change-owner",
						"worker-id": "case-change-modifier",
						"modified-at": "case-change-modified-at",
					} as const;
					if (
						node.via === undefined &&
						(node.facet.role === "case-name" ||
							node.facet.role === "case-type" ||
							node.facet.role === "owner-id" ||
							node.facet.role === "worker-id" ||
							node.facet.role === "modified-at")
					)
						return call(
							createValue[node.facet.role],
							operation,
							...(spelling === "current" ? [] : [quote(spelling)]),
						);
					if (node.facet.role === "property")
						return call(
							"case-change-property",
							operation,
							quote(node.facet.name),
							...(spelling === "current" && node.via === undefined
								? []
								: [quote(spelling), ...(node.via ?? []).map(quote)]),
						);
					if (
						node.via === undefined &&
						(node.facet.role === "link" ||
							node.facet.role === "link-type" ||
							node.facet.role === "link-relationship")
					) {
						const functionName = {
							link: "case-change-link",
							"link-type": "case-change-link-type",
							"link-relationship": "case-change-link-relationship",
						} as const;
						return call(
							functionName[node.facet.role],
							operation,
							quote(node.facet.name),
							...(spelling === "current" ? [] : [quote(spelling)]),
						);
					}
				}
				throw new Error("This case effect has no record value spelling.");
			}
			case "field":
				return call(
					"field",
					quote(value.uuid),
					...(value.spelling === undefined ? [] : [quote(value.spelling)]),
				);
			case "session-user":
				return call(
					value.source === "worker-record" ? "worker-record" : "external-user",
					quote(value.field),
				);
			case "session-user-property":
				return value.source === "worker-record"
					? call("worker-record", call("user", quote(value.userPropertyUuid)))
					: call("user", quote(value.userPropertyUuid));
			case "session-context-nodes":
				return call("device-context-values");
			case "session-context":
				return call("session", quote(value.field));
			case "table-column":
				return call(
					"table-column",
					identity("table", value.tableId),
					selector(value.tableId, value.columnId),
				);
			case "fixed-location":
				return call("location", identity("location", value.locationUuid));
			case "worker-group-field":
				return call(
					"worker-group-field",
					quote(
						typeof value.field === "string" ? value.field : value.field.detail,
					),
					...(typeof value.field === "object" && value.field.key !== undefined
						? [quote(value.field.key)]
						: []),
				);
			case "location-field":
				// A field of the place a Details tab of places lists.
				return typeof value.field === "string"
					? call("place-field", quote(value.field))
					: "level" in value.field
						? call("place-level", identity("level", value.field.level))
						: call(
								"place-property",
								identity("place-property", value.field.property),
							);
			case "owner-location-at-level":
				return call(
					"owner-location",
					identity("level", value.levelUuid),
					quote(value.ownerCaseType),
				);
			case "selected-case-row-id":
				return call("selected-case-row-id");
			case "session-datum": {
				if (value.datum.kind === "new-case") return call("new-case-id");
				if (value.datum.kind === "new-child-case")
					return call(
						"new-case-id",
						quote(value.datum.caseType),
						...(value.datum.operation === undefined
							? []
							: [identity("operation", value.datum.operation)]),
					);
				const chosen = readChosenCaseId(value);
				if (chosen === undefined)
					throw new Error(
						`The saved ${value.datum.kind} datum has no record-dialect spelling.`,
					);
				return call("chosen-case", identity("module", chosen.datum.module));
			}
			default:
				throw new Error(
					`The saved ${value.kind} reference has no record-dialect spelling.`,
				);
		}
	}
	// A node test tries the condition reading first. Bare true() and false()
	// mean match-all and match-none there, while literal booleans emit text.
	function nodeTest(value: Expression): string {
		if (
			value.kind === "term" &&
			value.term.kind === "literal" &&
			typeof value.term.value === "boolean" &&
			value.term.data_type === undefined
		)
			return call("literal", term(value.term));
		if (
			isConditionArm(value) ||
			(value.kind === "call" && value.fn === "boolean")
		)
			return predicate(value);
		return printValue(value);
	}
	const expression = caseNodeTest ? nodeTest : printValue;
	/** A stored function spelled by its table name, its arguments in order:
	 *  the parser reads it back at the table's arity
	 *  (`queryExpressions.ts::tableCall`). */
	function tableCall(value: Extract<Expression, { kind: "call" }>): string {
		const { fn, args } = value;
		const row = functionRow(fn);
		return call(
			fn,
			...args.map((argument, index) =>
				row?.booleanCoercion?.includes(index) ||
				(fn === "cond" && index % 2 === 0 && index < args.length - 1)
					? nodeTest(argument)
					: expression(argument),
			),
		);
	}
	/** A Boolean literal and a constant condition have distinct trees. In
	 *  displayed values true()/false() are literals, all()/any() conditions. */
	function columnOutput(value: Expression): string {
		if (value.kind === "match-all") return "all()";
		if (value.kind === "match-none") return "any()";
		if (isConditionArm(value)) return predicate(value);
		return expressionAt(value, columnOutput);
	}
	function printValue(value: Expression): string {
		return expressionAt(value, expression);
	}
	function expressionAt(
		value: Expression,
		result: (value: Expression) => string,
	): string {
		if (
			value.kind === "match" &&
			value.mode === "starts-with" &&
			isExpression(value.property)
		)
			return predicate(value);
		switch (value.kind) {
			case "term":
				return term(value.term);
			case "today":
				return call(
					value.clock === "project-space" ? "project-today" : "today",
				);
			case "now":
				return call(value.clock === undefined ? "now" : `${value.clock}-time`);
			case "here":
			case "acting-user":
			case "unowned":
				return call(value.kind);
			case "call":
				if (value.fn === "cond") return tableCall(value);
				if (value.fn === "string")
					return call(value.fn, ...value.args.map(result));
				if (
					(caseNodeTest &&
						value.fn !== "number" &&
						CASE_DATUM_NUMERIC_CALLS.has(value.fn)) ||
					value.fn === "position" ||
					value.fn === "uuid" ||
					value.fn === "substr" ||
					value.fn === "sum" ||
					value.fn === "min" ||
					value.fn === "max" ||
					value.fn === "join" ||
					value.fn === "string-length" ||
					value.fn === "normalize-space"
				)
					return call(value.fn, ...value.args.map(expression));
				if (value.fn === "number")
					return call("numeric", ...value.args.map(expression));
				if (
					CASE_UTF16_REWRITE_CALLS.has(value.fn) ||
					CASE_SEQUENCE_CALLS.has(value.fn) ||
					CASE_BOOLEAN_CALLS.has(value.fn) ||
					CASE_DATA_CALLS.has(value.fn)
				)
					return tableCall(value);
				if (WORKER_SEARCH_SCALAR_CALLS.has(value.fn))
					return call(value.fn, ...value.args.map(expression));
				return tableCall(value);
			case "detail-language":
				return call(value.kind);
			case "case-text":
				return call("case-text", quote(value.textUuid));
			case "id-of":
				return call(value.kind, identity("operation", value.opUuid));
			case "table-lookup":
				return call(
					"lookup",
					identity("table", value.tableId),
					selector(value.tableId, value.resultColumnId),
					queryPrinter(context.forTable(value.tableId)).predicate(value.where),
				);
			case "date-add":
				return call(
					value.kind,
					expression(value.date),
					expression(value.quantity),
					typeof value.interval === "string"
						? quote(value.interval)
						: expression(value.interval),
					...(value.searchResult ? [quote(value.searchResult)] : []),
				);
			case "date-coerce":
				return call("date", expression(value.value));
			case "datetime-coerce":
				return call("datetime", expression(value.value));
			case "double":
				return call("number", expression(value.value));
			case "arith":
				return value.op === "quotient"
					? call("quotient", expression(value.left), expression(value.right))
					: `(${expression(value.left)} ${value.op} ${expression(value.right)})`;
			case "negate":
				return `-(${expression(value.value)})`;
			case "concat":
				return call(value.kind, ...value.parts.map(result));
			case "coalesce":
				return call(value.kind, ...value.values.map(result));
			case "if":
				return call(
					value.kind,
					testOperand(value.cond),
					result(value.then),
					result(value.else),
				);
			case "switch":
				return call(
					value.kind,
					expression(value.on),
					...value.cases.flatMap((entry) => [
						term(entry.when),
						result(entry.then),
					]),
					result(value.fallback),
				);
			case "count":
				if (!isRelationPath(value.via))
					return call("count", expression(value.via));
				return call(
					value.kind,
					relation(value.via),
					...(value.where === undefined
						? []
						: [
								queryPrinter(context.forRelation(value.via)).predicate(
									value.where,
								),
							]),
				);
			case "format-date":
				return call(
					value.kind,
					expression(value.date),
					typeof value.pattern === "string"
						? quote(value.pattern)
						: expression(value.pattern),
				);
			case "cases": {
				const position = restoredCasePosition(value);
				if (value.source === "search-results") {
					if (value.supplier !== undefined)
						throw new Error(
							"This expression needs the current Search's results.",
						);
					const rows = printerForRows(value);
					return call(
						position === undefined ? "search-results" : "search-result-at",
						quote(
							value.currentSearchResultRow
								? "displayed"
								: value.includeRelatedSearchRows
									? "all"
									: "matches",
						),
						...(position === undefined ? [] : [String(position)]),
						...value.where.map(caseNodeTest ? rows.nodeTest : rows.predicate),
					);
				}
				const caseType = rowCaseType(value);
				const rows =
					caseType === undefined || position !== undefined
						? printerForRows(value)
						: queryPrinter(context.forRows(caseType));
				const brackets = value.where
					.slice(caseType === undefined ? 0 : 1)
					.map(rows.nodeTest);
				if (position !== undefined)
					return call(
						"device-record-at",
						...(caseType === undefined ? [] : [quote(caseType)]),
						String(position),
						...brackets,
					);
				return caseType === undefined
					? call("device-records", ...brackets)
					: call("cases", quote(caseType), ...brackets);
			}
			case "table-rows":
				return call(
					"table-rows",
					identity("table", value.tableId),
					...value.where.map(printerForRows(value).predicate),
				);
			case "filtered-nodes":
				if (
					value.of.kind === "term" &&
					value.of.term.kind === "search-field-nodes"
				)
					return searchAnswers(value.of.term, value.where);
				if (
					value.of.kind === "project" &&
					isWorkerRestoredCaseQuery(value.of.of)
				) {
					const filter = restoredPropertyNode(value.of.value);
					if (filter)
						return call(
							"row-value",
							expression(value.of.of),
							printerForRows(value.of.of).term(value.of.value),
							...value.where.map(queryPrinter(context, true, filter).value),
						);
				}
				if (
					value.of.kind === "term" &&
					value.of.term.kind === "session-context-nodes"
				)
					return call(
						"device-context-values",
						...value.where.map(queryPrinter(context).nodeTest),
					);
				throw new Error("The saved filter has no record value spelling.");
			case "project": {
				const chosen = readChosenCaseProperty(value);
				if (chosen !== undefined)
					return call(
						"chosen-case-property",
						identity("module", chosen.module),
						quote(chosen.property),
					);
				const row =
					value.of.kind === "table-rows" || value.of.kind === "cases"
						? printerForRows(value.of)
						: undefined;
				return call(
					"row-value",
					expression(value.of),
					row ? row.term(value.value) : term(value.value),
				);
			}
			case "value-list":
				if (value.jsonParts)
					return call(
						"search-template",
						...value.jsonParts.flatMap((part, index) => [
							quote(part),
							...(value.items[index] ? [expression(value.items[index])] : []),
						]),
					);
				return call(
					value.nativeJson === "array"
						? "search-terms"
						: value.nativeJson === "scalar"
							? "search-value"
							: "list",
					...value.items.map(expression),
				);
			case "locations":
			case "worker-groups": {
				const collection =
					value.kind === "locations" ? "places" : "worker-groups";
				return call(
					value.rootOnly ? `${collection}-root` : collection,
					...value.where.map(predicate),
				);
			}
			default:
				// `selected-cases` and a `project` that is no chosen case's
				// property have no record spelling. No authoring surface stores one
				// and the reader of CommCare HQ's apps refuses the search values
				// that hold one (`lib/commcare/reader/expressions/csqlRead.ts`), so
				// none reaches this printer.
				throw new Error(
					`The saved ${value.kind} tree has no record value spelling.`,
				);
		}
	}
	function testOperand(value: Expression): string {
		if (value.kind === "if" || value.kind === "switch")
			return expressionAt(value, testOperand);
		return nodeTest(value);
	}
	function predicate(value: Expression): string {
		switch (value.kind) {
			case "eq":
			case "neq":
			case "gt":
			case "gte":
			case "lt":
			case "lte": {
				if (value.searchCountSpelling !== undefined)
					return call(
						"search-count-compare",
						expression(value.left),
						quote(value.kind),
						quote(value.searchCountSpelling.kind),
						quote(value.searchCountSpelling.text),
						quote("saved"),
					);
				if (
					value.searchCountRuntime !== undefined &&
					value.right.kind === "double"
				)
					return call(
						"search-count-compare",
						expression(value.left),
						quote(value.kind),
						quote(value.searchCountRuntime),
						expression(value.right.value),
					);
				const right = comparand(value.right, value.left);
				if (value.searchMatch === "keyword")
					return call(
						value.kind === "eq" ? "keyword-equals" : "keyword-not-equals",
						comparand(value.left, value.right),
						right,
					);
				return `(${comparand(value.left, value.right)} ${comparisonOperators[value.kind]} ${right})`;
			}
			case "match-all":
				return "true()";
			case "match-none":
				return "false()";
			case "term":
				// A read standing as a condition: a yes or no CommCare holds.
				return term(value.term);
			case "call":
				// A case change's condition on one form answer read as CommCare
				// reads an answer alone (`typeChecker.ts::effectiveBooleanOfAnswer`).
				if (caseNodeTest && value.fn === "boolean" && value.args.length === 1)
					return call("boolean", expression(value.args[0]));
				if (
					value.fn === "boolean" &&
					value.args.length === 1 &&
					value.args[0]?.kind === "term"
				)
					return call("boolean", term(value.args[0].term));
				if (
					WORKER_SEARCH_SCALAR_CALLS.has(value.fn) &&
					FUNCTION_REGISTRY.get(value.fn)?.returnType === "boolean"
				)
					return call(value.fn, ...value.args.map(expression));
				if (functionRow(value.fn)?.returnType === "boolean")
					return tableCall(value);
				throw new Error(
					`The saved ${value.fn}() call has no record condition spelling.`,
				);
			case "and":
			case "or":
				return call(
					value.kind === "and" ? "all" : "any",
					...value.clauses.map(testOperand),
				);
			case "not":
				return call(value.kind, testOperand(value.clause));
			case "in":
				return call(
					value.kind,
					expression(value.left),
					...value.values.map(term),
				);
			case "within-distance": {
				const radius =
					typeof value.distance === "number"
						? numeric(value.distance)
						: expression(value.distance);
				return call(
					value.kind,
					term(value.property),
					expression(value.center),
					value.radiusSpelling ? call("search-radius", radius) : radius,
					typeof value.unit === "string"
						? quote(value.unit)
						: computedUnit(value.unit),
					...(value.centerSpelling ? [quote(value.centerSpelling)] : []),
				);
			}
			case "if":
				return call(
					value.kind,
					testOperand(value.cond),
					predicate(value.then),
					predicate(value.else),
				);
			case "switch":
				return call(
					value.kind,
					expression(value.on),
					...value.cases.flatMap((entry) => [
						term(entry.when),
						predicate(entry.then),
					]),
					predicate(value.fallback),
				);
			case "is-blank":
				return value.spelling === "string-equals-empty"
					? call("string-is-blank", expression(value.left))
					: call(
							value.spelling === "present-and-not-empty"
								? "node-is-blank"
								: value.kind,
							expression(value.left),
						);
			case "matches-pattern":
				return call(
					value.kind,
					expression(value.left),
					typeof value.pattern === "string"
						? value.pattern.includes("'") && value.pattern.includes('"')
							? call("literal", quote(value.pattern))
							: quote(value.pattern)
						: expression(value.pattern),
				);
			case "between":
				return call(
					value.kind,
					expression(value.left),
					value.lower === undefined ? "unbounded()" : expression(value.lower),
					value.upper === undefined ? "unbounded()" : expression(value.upper),
					`${value.lowerInclusive}()`,
					`${value.upperInclusive}()`,
				);
			case "match":
				return call(
					value.mode === "starts-with" && isExpression(value.property)
						? "text-starts-with"
						: value.mode,
					isExpression(value.property)
						? expression(value.property)
						: term(value.property),
					expression(value.value),
				);
			case "multi-select-contains":
				return call(
					value.searchGrouped
						? "search-selected-all"
						: value.quantifier === "any"
							? "selected-any"
							: "selected-all",
					isExpression(value.property)
						? expression(value.property)
						: term(value.property),
					...value.values.map((value) =>
						isExpression(value) ? expression(value) : term(value),
					),
				);
			case "when-input-present":
				return call(
					"when-provided",
					term(value.input),
					predicate(value.clause),
				);
			case "exists":
			case "missing":
				if (
					value.kind === "exists" &&
					value.via.kind === "ancestor" &&
					value.where?.kind === "eq" &&
					value.where.left.kind === "term" &&
					value.where.left.term.kind === "prop" &&
					value.where.left.term.searchAncestorCaseId
				)
					return call(
						"ancestor-id",
						relation(value.via),
						expression(value.where.right),
					);
				return call(
					value.kind,
					relation(value.via),
					...(value.where === undefined
						? []
						: [
								queryPrinter(context.forRelation(value.via)).predicate(
									value.where,
								),
							]),
				);
			default:
				throw new Error(
					`The saved ${value.kind} tree has no record condition spelling.`,
				);
		}
	}
	/**
	 * A comparison operand. The parser reads a quoted name opposite
	 * `record-type()` as a record type, so a stored text literal there prints
	 * as `literal(…)`, which reads back as the literal it is.
	 */
	function comparand(value: Expression, opposite: Expression): string {
		if (
			opposite.kind === "term" &&
			opposite.term.kind === "case-row-type" &&
			value.kind === "term" &&
			value.term.kind === "literal" &&
			value.term.data_type === undefined &&
			typeof value.term.value === "string"
		)
			return call("literal", quote(value.term.value));
		return expression(value);
	}
	/** A computed distance unit. A quoted unit name reads back as the unit
	 *  itself, so stored text that names no unit prints as `literal(…)`. */
	function computedUnit(unit: Expression): string {
		if (
			unit.kind === "term" &&
			unit.term.kind === "literal" &&
			unit.term.data_type === undefined &&
			typeof unit.term.value === "string" &&
			!(DISTANCE_UNITS as readonly string[]).includes(unit.term.value)
		)
			return call("literal", quote(unit.term.value));
		return expression(unit);
	}
	return {
		value: context.columnOutput && !caseNodeTest ? columnOutput : expression,
		predicate,
		term,
		relationship: relation,
		nodeTest: (value: Expression): string =>
			queryPrinter(context, true).value(value),
	};
}
