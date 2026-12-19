import { searchIndexStepKey } from "@/lib/commcare/xpath";
import {
	chosenCaseId,
	chosenCaseProperty,
} from "@/lib/domain/expression/chosenCase";
import type { RecordQueryContext } from "@/lib/domain/expression/context";
import {
	DISTANCE_UNITS,
	type DistanceUnit,
} from "@/lib/domain/expression/distance";
import { keepDeviceComparisons } from "@/lib/domain/expression/heldComparisons";
import {
	isWorkerRestoredCaseQuery,
	type RestoredPropertyFilter,
	restoredPropertyNode,
} from "@/lib/domain/expression/ruleSets";
import {
	parseSearchJson,
	searchJsonLiteral,
} from "@/lib/domain/expression/searchJson";
import {
	type SearchCountSpelling,
	searchCountThreshold,
} from "@/lib/domain/expression/searchSubcaseCount";
import {
	expressionRowScope,
	literalType,
	scalarDataType,
	typeOf,
	typesCompatible,
} from "@/lib/domain/expression/typeChecker";
import {
	type Choice,
	COMPARISON_KINDS,
	caseIndexTermSchema,
	caseNodeTestSchema,
	caseTypeNameSchema,
	conditionSchema,
	type Expression,
	type FormNodeRef,
	isExpression,
	isRelationPath,
	isTerm,
	type Literal,
	literalSchema,
	locationRowFieldSchema,
	propertyRefSchema,
	type RelationPath,
	relationPathSchema,
	type Term,
	termSchema,
	valueSchema,
	workerGroupFieldSchema,
} from "@/lib/domain/expression/types";
import { functionRow } from "@/lib/domain/expression/vocabulary/functions";
import {
	CASE_BOOLEAN_CALLS,
	CASE_DATA_CALLS,
	CASE_DATUM_NUMERIC_CALLS,
	CASE_SEQUENCE_CALLS,
	CASE_UTF16_REWRITE_CALLS,
	FUNCTION_REGISTRY,
	functionArityIssue,
	QUERY_FUNCTIONS,
	WORKER_SEARCH_SCALAR_CALLS,
} from "@/lib/domain/expressionFunctions";
import {
	type LookupMemberId,
	lookupColumnIdSchema,
} from "@/lib/domain/lookupIds";
import { type LookupRead, lookupReadSchema } from "@/lib/domain/lookupRead";
import { type Uuid, uuidSchema } from "@/lib/domain/uuid";
import { AuthoringInputError } from "./errors";
import {
	type AuthoredExpression,
	parseAuthoringExpression,
} from "./expressionSyntax";

export interface CaseChangePathStep {
	readonly node: FormNodeRef;
	readonly name: string;
}
export interface QueryBindings {
	typeContext: RecordQueryContext;
	readonly columnOutput?: boolean;
	readonly currentRecordExpression?: Expression;
	caseChangePath?(
		node: CaseChangePathStep["node"],
	): readonly CaseChangePathStep[];
	readonly currentCaseType?: string;
	readonly deviceRecordRow?: boolean;
	choice(field: Uuid, value: Literal): Literal | Choice;
	/** Resolvers reject missing or ambiguous names in their current scope. */
	reference(namespace: string, path: readonly string[]): Term;
	/** A record property `property(<type>, <property>)` names: always a
	 *  property of the scope's record, never a form's record of that type. */
	recordProperty(caseType: string, property: string): Term;
	identity(
		kind:
			| "table"
			| "column"
			| "operation"
			| "location"
			| "level"
			| "module"
			| "place-property",
		name: string,
		owner?: string,
	): string;
	/** The menu a chosen-case read names, refused unless one case is chosen
	 *  there: its module and that module's case type. */
	memberIdentity?(
		tableId: string,
		columnId: string | undefined,
		name: string,
	): LookupMemberId;
	chosenCaseMenu(name: string): { module: Uuid; caseType: string };
	/** A record or value the form opens with, by its name or UUID, refused
	 *  outside a form or where that name is missing or shared. */
	openingSupply(kind: "form-selection" | "entry-value", name: string): Term;
	forRelation(relation: RelationPath): QueryBindings;
	forDeviceRecords(caseType?: string): QueryBindings;
	forTable(tableId: string): QueryBindings;
	/** The scope a condition over the open cases of one type reads them in. */
	forRows(caseType: string): QueryBindings;
}

type Node = AuthoredExpression;
type ObjectValue = Record<string, unknown>;
const comparisons: Record<string, string> = {
	"=": "eq",
	"!=": "neq",
	">": "gt",
	">=": "gte",
	"<": "lt",
	"<=": "lte",
};
const arithmetic = new Set(["+", "-", "*", "div", "mod"]);

function arity(name: string, args: readonly Node[]) {
	const spec = QUERY_FUNCTIONS.get(name);
	if (!spec)
		throw new AuthoringInputError(
			FUNCTION_REGISTRY.has(name)
				? `${name}() is available in form expressions, but not record expressions. The expressions guide describes each function's supported contexts.`
				: `Unknown expression function: ${name}(). The expressions guide lists supported functions.`,
		);
	const issue = functionArityIssue(name, args.length, spec);
	if (issue) throw new AuthoringInputError(issue);
}
function isCall(node: Node, name: string) {
	if (node.kind !== "call" || node.name !== name) return false;
	arity(name, node.args);
	return true;
}

/** Only literal constructors are folded here. This never evaluates app data. */
function literalValue(node: Node): string | number | boolean | null {
	if (node.kind === "literal") return node.value;
	if (node.kind === "negative") {
		const value = literalValue(node.value);
		if (typeof value === "number") return -value;
	}
	if (node.kind === "call") {
		if (["true", "false", "null"].includes(node.name)) {
			arity(node.name, node.args);
			return node.name === "null" ? null : node.name === "true";
		}
		if (node.name === "concat") {
			arity(node.name, node.args);
			const values = node.args.map(literalValue);
			if (values.every((value) => typeof value === "string"))
				return values.join("");
		}
	}
	throw new AuthoringInputError("This argument needs a literal value.");
}
function string(node: Node): string {
	const value = literalValue(node);
	if (typeof value !== "string")
		throw new AuthoringInputError("This argument needs a quoted name or text.");
	return value;
}
function number(node: Node): number {
	const value = literalValue(node);
	if (typeof value !== "number" || !Number.isFinite(value))
		throw new AuthoringInputError("This argument needs a finite number.");
	return value;
}
function boolean(node: Node): boolean {
	const value = literalValue(node);
	if (typeof value !== "boolean")
		throw new AuthoringInputError("This argument needs true() or false().");
	return value;
}
function literal(node: Node): ObjectValue {
	if (node.kind === "call" && node.name === "literal") {
		arity(node.name, node.args);
		return {
			kind: "literal",
			value: literalValue(node.args[0]),
			...(node.args[1] && { data_type: string(node.args[1]) }),
		};
	}
	const numberNode = node.kind === "negative" ? node.value : node;
	return {
		kind: "literal",
		value: literalValue(node),
		...(numberNode.kind === "literal" &&
			numberNode.decimal && { data_type: "decimal" }),
	};
}

/** Whether `literal()` reads this argument as a literal constructor rather
 *  than a value to compute. */
function isLiteralNode(node: Node): boolean {
	if (node.kind === "literal") return true;
	if (node.kind === "negative")
		return (
			node.value.kind === "literal" && typeof node.value.value === "number"
		);
	if (node.kind !== "call") return false;
	if (["true", "false", "null", "literal"].includes(node.name)) return true;
	return (
		node.name === "concat" &&
		node.args.every(
			(arg) =>
				(arg.kind === "literal" && typeof arg.value === "string") ||
				(arg.kind === "call" && arg.name === "concat" && isLiteralNode(arg)),
		)
	);
}

/** A number argument written as a number, which `number()` reads. */
function isNumberNode(node: Node): boolean {
	const literalNode = node.kind === "negative" ? node.value : node;
	return (
		literalNode.kind === "literal" && typeof literalNode.value === "number"
	);
}

const DISTANCE_UNIT_ALIASES: Readonly<Record<string, DistanceUnit>> = {
	km: "kilometers",
	kilometer: "kilometers",
	mi: "miles",
	mile: "miles",
};

/** A distance unit written as quoted text: one of the nine names or an
 *  alias of one. */
function distanceUnit(node: Node): DistanceUnit {
	const name = string(node);
	const unit = Object.hasOwn(DISTANCE_UNIT_ALIASES, name)
		? DISTANCE_UNIT_ALIASES[name]
		: name;
	if ((DISTANCE_UNITS as readonly string[]).includes(unit))
		return unit as DistanceUnit;
	throw new AuthoringInputError(
		`CommCare doesn't measure distance in ${name}. Use one of ${DISTANCE_UNITS.join(", ")}.`,
	);
}

function relation(node: Node): RelationPath {
	if (node.kind !== "call")
		throw new AuthoringInputError(
			"Name a record relationship with self(), children(), or ancestor().",
		);
	const { name, args } = node;
	let result: ObjectValue;
	if (name === "self") {
		arity(name, args);
		result = { kind: "self" };
	} else if (name === "children" || name === "related") {
		arity(name, args);
		result = {
			kind: name === "children" ? "subcase" : "any-relation",
			identifier: args[1] ? string(args[1]) : "parent",
			...(args[0] &&
				!isCall(args[0], "unbounded") && { ofCaseType: string(args[0]) }),
		};
	} else if (name === "ancestor") {
		arity(name, args);
		result = {
			kind: "ancestor",
			via: args.map((step) => {
				if (step.kind === "call" && step.name === "link") {
					arity(step.name, step.args);
					return {
						identifier: string(step.args[0]),
						...(step.args[1] && { throughCaseType: string(step.args[1]) }),
					};
				}
				return { identifier: string(step) };
			}),
		};
	} else if (name === "reached")
		throw new AuthoringInputError(
			"reached() names the links one property() reads through, as in property('patient', 'village', reached('parent')). Name a record relationship here with self(), children(), or ancestor().",
		);
	else throw new AuthoringInputError(`Unknown relationship function: ${name}.`);
	return relationPathSchema.parse(result);
}

/** A name identifies one owner, and the shape preserves the order in which
 * a worker filters occurrences, chooses a position, then reads a detail. */
function readSelector(
	node: Node,
	table: string,
	bindings: QueryBindings,
): LookupRead {
	const member = (column: string | undefined, name: string) => {
		if (!bindings.memberIdentity)
			throw new AuthoringInputError(
				"The data table’s details are unavailable.",
			);
		return bindings.memberIdentity(table, column, name);
	};
	if (
		node.kind !== "call" ||
		!["row-detail", "value-with", "value-at", "value-detail"].includes(
			node.name,
		)
	)
		return lookupColumnIdSchema.parse(
			bindings.identity("column", string(node), table),
		);
	const { name, args } = node;
	arity(name, args);
	if (name === "row-detail")
		return { attributeId: member(undefined, string(args[0])) };
	const inner = readSelector(args[0], table, bindings);
	if (typeof inner !== "string" && ("attributeId" in inner || inner.propertyId))
		throw new AuthoringInputError(
			"Choose a data column before selecting a value or its detail.",
		);
	const base = typeof inner === "string" ? { columnId: inner } : inner;
	const property = (node: Node) =>
		node.kind === "call" &&
		node.name === "source-detail" &&
		node.args.length === 1
			? { sourceName: string(node.args[0]) }
			: member(base.columnId, string(node));
	if (name === "value-with" && base.where)
		throw new AuthoringInputError("Choose a single value detail to match.");
	if (name === "value-at" && base.occurrence !== undefined)
		throw new AuthoringInputError("Choose one position in the list of values.");
	const selected =
		name === "value-at"
			? { ...base, occurrence: number(args[1]) }
			: name === "value-with"
				? {
						...base,
						...(base.occurrence !== undefined && {
							positionBeforeFilter: true as const,
						}),
						where: {
							propertyId: property(args[1]),
							equals: string(args[2]),
						},
					}
				: { ...base, propertyId: property(args[1]) };
	const result = lookupReadSchema.safeParse(selected);
	if (!result.success)
		throw new AuthoringInputError(
			"Choose a whole value position starting at one.",
		);
	return result.data;
}
/** A case query sets its own row. Only a direct type equality narrows it,
 * just as the semantic checker narrows a restored-case row. */
function guardedRecordType(nodes: readonly Node[]): string | undefined {
	for (const node of nodes) {
		if (node.kind === "binary" && node.operator === "and") {
			const found = guardedRecordType([node.left, node.right]);
			if (found !== undefined) return found;
		}
		if (node.kind !== "binary" || node.operator !== "=") continue;
		for (const [left, right] of [
			[node.left, node.right],
			[node.right, node.left],
		] as const) {
			if (
				isCall(left, "record-type") &&
				right.kind === "literal" &&
				typeof right.value === "string"
			)
				return right.value;
		}
	}
	return undefined;
}
/** The condition reader met `node` and it is not a condition at all (a
 *  calculation, an `if()` with a text branch), as opposed to a mistake inside
 *  a condition. Only this refusal lets a node test read its text as a value
 *  instead, so a mistake (a misspelled property in a comparison) reaches the
 *  author as itself. */
class NotAConditionError extends AuthoringInputError {
	constructor(
		readonly node: Node,
		message: string,
	) {
		super(message);
	}
}

/** Trying an if or switch as a condition can read an entire guard before
 * a branch makes the choice a value instead. Reuse both the guard and any
 * failed reading of a branch, including the node that owns its diagnostic.
 * Each reader belongs to one compiler, so a nested row or property filter
 * gets its own bindings and is entered only once by its owning read. */
function readOnce(read: (node: Node) => ObjectValue) {
	const seen = new Map<Node, ObjectValue | AuthoringInputError>();
	return (node: Node): ObjectValue => {
		const previous = seen.get(node);
		if (previous instanceof AuthoringInputError) throw previous;
		if (previous !== undefined) return previous;
		try {
			const result = read(node);
			seen.set(node, result);
			return result;
		} catch (error) {
			if (error instanceof AuthoringInputError) seen.set(node, error);
			throw error;
		}
	};
}

function compiler(
	bindings: QueryBindings,
	caseNodeTest = false,
	propertyFilter?: RestoredPropertyFilter,
) {
	const nodeTest = readOnce(readNodeTest);
	const predicate = readOnce(readPredicate);
	const value = readOnce(readValue);
	const columnOutput = readOnce(readColumnOutput);
	const term = readOnce(readTerm);

	/** A node test reads its text as a condition, and as a value where the
	 *  text is no condition. When neither reading holds, the refusal that
	 *  reaches the author is the one about the place that went wrong: the
	 *  value reader's when the test itself is no condition, the condition
	 *  reader's when a part a condition needs (the `where` of `exists()`, the
	 *  clause of `when-provided()`) is no condition. */
	function readNodeTest(node: Node): ObjectValue {
		try {
			return predicate(node);
		} catch (error) {
			if (!(error instanceof NotAConditionError)) throw error;
			try {
				return value(node);
			} catch (valueError) {
				if (error.node !== node && valueError instanceof AuthoringInputError)
					throw error;
				throw valueError;
			}
		}
	}
	/** A branch of a condition's `if()` or `switch()` that is no condition
	 *  makes the whole choice no condition: it may be a value instead. */
	function conditionBranch(choice: Node, branch: Node): ObjectValue {
		try {
			return predicate(branch);
		} catch (error) {
			if (error instanceof NotAConditionError)
				throw new NotAConditionError(choice, error.message);
			throw error;
		}
	}
	const branch = caseNodeTest ? nodeTest : value;
	// Logical operators and if() can take a scalar as their test. Keep
	// its type intact for the owning slot's checker.
	const testOperand = nodeTest;
	function searchScalarCall(
		name: string,
		args: readonly Node[],
		condition = false,
	) {
		if (!WORKER_SEARCH_SCALAR_CALLS.has(name)) return undefined;
		const spec = FUNCTION_REGISTRY.get(name);
		if (!spec || (condition && spec.returnType !== "boolean")) return undefined;
		const issue = functionArityIssue(name, args.length, spec);
		if (issue) throw new AuthoringInputError(issue);
		return { kind: "call", fn: name, args: args.map(branch) };
	}
	/** Any stored function the record dialect has no spelling of its own
	 *  for, read at the function table's arity: whether it stands where it
	 *  is written is the checker's verdict, from the same cells every other
	 *  surface offers (`functionOffers.ts`). An argument the function reads
	 *  as yes or no is a condition where one is written, and otherwise the
	 *  value whose truth Core reads. */
	function tableCall(name: string, args: readonly Node[], condition = false) {
		if (QUERY_FUNCTIONS.has(name)) return undefined;
		const row = functionRow(name);
		if (row?.call !== true) return undefined;
		if (condition && row.returnType !== "boolean") return undefined;
		const issue = functionArityIssue(name, args.length, row);
		if (issue) throw new AuthoringInputError(issue);
		return {
			kind: "call",
			fn: name,
			args: args.map((argument, index) =>
				row.booleanCoercion?.includes(index) ||
				(name === "cond" && index % 2 === 0 && index < args.length - 1)
					? nodeTest(argument)
					: branch(argument),
			),
		};
	}
	// A restored-case bracket can select by numeric position even when
	// the outer Search requirement must return a boolean. The slot checker
	// decides which tests are available at this site.
	function restoredBrackets(nodes: readonly Node[], scoped: QueryBindings) {
		return nodes.map(compiler(scoped, true).nodeTest);
	}
	function readTerm(node: Node): ObjectValue {
		if (node.kind === "reference")
			return bindings.reference(node.namespace, node.path);
		if (node.kind === "call") {
			const { name, args } = node;
			arity(name, args);
			if (name === "filter-case-change") {
				const read = termSchema.parse(term(args[0]));
				if (read.kind !== "form-node" || read.node.kind !== "form-case-effect")
					throw new AuthoringInputError(
						"Choose a case change value to filter.",
					);
				const path = bindings.caseChangePath?.(read.node) ?? [];
				const tests = compiler(bindings, true);
				const filters = args.slice(1).map((filter) => {
					if (
						filter.kind !== "call" ||
						filter.name !== "form-step" ||
						filter.args.length < 2
					)
						throw new AuthoringInputError(
							"Use form-step(path, filter) for each case change step.",
						);
					const name = string(filter.args[0]);
					const step = path.find((step) => step.name === name);
					if (step === undefined)
						throw new AuthoringInputError(
							"Choose a step on this case change’s path.",
						);
					return {
						step: step.node,
						where: filter.args.slice(1).map(tests.nodeTest),
					};
				});
				return termSchema.parse({
					...read,
					filters: [...(read.filters ?? []), ...filters],
				});
			}
			if (
				[
					"case-change-name",
					"case-change-property",
					"case-change-type",
					"case-change-owner",
					"case-change-modifier",
					"case-change-modified-at",
					"case-change-link",
					"case-change-link-type",
					"case-change-link-relationship",
				].includes(name)
			) {
				const property = name === "case-change-property";
				const linked = name.startsWith("case-change-link");
				const spelling = args[property || linked ? 2 : 1];
				const via = property ? args.slice(3).map(string) : [];
				const facet = property
					? { role: "property", name: string(args[1]) }
					: linked
						? {
								role:
									name === "case-change-link-type"
										? "link-type"
										: name === "case-change-link-relationship"
											? "link-relationship"
											: "link",
								name: string(args[1]),
							}
						: {
								role:
									name === "case-change-type"
										? "case-type"
										: name === "case-change-owner"
											? "owner-id"
											: name === "case-change-modifier"
												? "worker-id"
												: name === "case-change-modified-at"
													? "modified-at"
													: "case-name",
							};
				return termSchema.parse({
					kind: "form-node",
					spelling: spelling === undefined ? "current" : string(spelling),
					node: {
						kind: "form-case-effect",
						operation: bindings.identity("operation", string(args[0])),
						facet,
						...(via.length > 0 && { via }),
					},
				});
			}
			if (name === "server-number")
				return termSchema.parse({
					kind: "literal",
					value: string(args[0]),
					serverNumber: true,
				});
			if (name === "search-json") {
				const value = string(args[0]);
				try {
					return termSchema.parse(searchJsonLiteral(parseSearchJson(value)));
				} catch {
					throw new AuthoringInputError("Enter a valid Search JSON value.");
				}
			}
			if (name === "search-index-key" || name === "search-index-step") {
				const source = string(args[0]);
				const step = name === "search-index-step";
				const property = step ? searchIndexStepKey(source) : source;
				if (property === undefined)
					throw new AuthoringInputError("Use one valid Search index step.");
				const key = {
					kind: "prop",
					caseType: bindings.currentCaseType,
					property,
					searchIndexKey: step ? "step" : "quoted",
					...(args[1] && { via: relation(args[1]) }),
				};
				const simple = propertyRefSchema.safeParse(key);
				return simple.success
					? simple.data
					: propertyRefSchema.parse({ ...key, searchIndexSource: source });
			}
			if (name === "indexed-case-type")
				return propertyRefSchema.parse({
					kind: "prop",
					caseType: bindings.currentCaseType,
					property: "case_type",
					...(args[0] && { via: relation(args[0]) }),
				});
			if (name === "indexed-case-name")
				return propertyRefSchema.parse({
					kind: "prop",
					caseType: bindings.currentCaseType,
					property: "case_name",
					searchNameAlias: true,
					...(args[0] && { via: relation(args[0]) }),
				});
			if (name === "stored-search-property")
				return propertyRefSchema.parse({
					kind: "prop",
					caseType: bindings.currentCaseType,
					property: string(args[0]),
					searchStoredKey: true,
					...(args[1] && { via: relation(args[1]) }),
				});
			if (name === "property" && args[2] && isCall(args[2], "reached")) {
				// A walk of each named link to whatever record it reaches, of any type: the
				// property is read as that record holds it, declared or not.
				const origin = string(args[0]);
				if (origin !== bindings.currentCaseType)
					throw new AuthoringInputError(
						`property() starts from ${bindings.currentCaseType ?? "an unspecified record"}, not ${origin}.`,
					);
				const steps = args[2].kind === "call" ? args[2].args : [];
				return propertyRefSchema.parse({
					kind: "prop",
					caseType: origin,
					property: string(args[1]),
					via: {
						kind: "ancestor",
						via: steps.map((step) => ({ identifier: string(step) })),
					},
					readReached: true,
				});
			}
			if (name === "property") {
				const via = args[2] ? relation(args[2]) : undefined;
				const origin = string(args[0]);
				if (via && origin !== bindings.currentCaseType)
					throw new AuthoringInputError(
						`property() starts from ${bindings.currentCaseType ?? "an unspecified record"}, not ${origin}.`,
					);
				const resolved = via
					? bindings.forRelation(via).reference("case", [string(args[1])])
					: bindings.recordProperty(origin, string(args[1]));
				if (resolved.kind !== "prop")
					throw new AuthoringInputError("property() needs a record property.");
				return {
					...resolved,
					...(via && { via, caseType: origin }),
				};
			}
			if (name === "via") {
				const path = relation(args[0]);
				const property = compiler(bindings.forRelation(path)).term(args[1]);
				if (property.kind !== "prop" || property.via !== undefined)
					throw new AuthoringInputError(
						"via() needs a record property without an existing relationship.",
					);
				const origin = bindings.currentCaseType;
				if (!origin)
					throw new AuthoringInputError("via() needs an originating record.");
				return { ...property, caseType: origin, via: path };
			}
			if (["field", "search", "user"].includes(name)) {
				const reference = bindings.reference(
					name === "field" ? "form" : name,
					string(args[0]).split("/"),
				);
				if (args[1] === undefined) return reference;
				const qualifier = string(args[1]);
				if (
					name === "field" &&
					reference.kind === "field" &&
					(qualifier === "absolute" ||
						qualifier === "relative" ||
						qualifier === "current")
				)
					return { ...reference, spelling: qualifier };
				if (name === "search" && reference.kind === "input") {
					if (qualifier === "legacy")
						return { ...reference, legacySearchInstance: true };
					if (qualifier === "current")
						return { ...reference, relativeToAnswer: true };
					if (qualifier === "original")
						return { ...reference, originalSearchContext: true };
				}
				throw new AuthoringInputError(
					name === "field"
						? "Use absolute, relative or current as the second argument for a form path."
						: 'Use search(field, "current") or search(field, "original") for a Search validation. A saved reference can also use "legacy".',
				);
			}
			if (name === "session") {
				return { kind: "session-context", field: string(args[0]) };
			}
			if (name === "result-field")
				return { kind: "search-result-field", name: string(args[0]) };
			if (name === "record-id") return { kind: "prop", property: "case_id" };
			if (name === "record-property" && args.length === 3) {
				if (string(args[2]) !== "form")
					throw new AuthoringInputError(
						"Use 'form' as the third argument to read a record this form opens.",
					);
				const read = bindings.reference("record", [
					string(args[1]),
					string(args[0]),
				]);
				if (read.kind !== "form-case")
					throw new AuthoringInputError(
						"This form has no selected record of that type.",
					);
				return read;
			}
			if (name === "record-property" || name === "listed-case-property")
				return propertyRefSchema.parse({
					kind: "prop",
					property: string(args[0]),
					...(args[1] && { caseType: string(args[1]) }),
					...(name === "listed-case-property" && { listedCase: true }),
				});
			if (name === "stored-property" || name === "record-attribute") {
				const member = string(args[0]);
				if (propertyFilter === "link") {
					if (
						name !== "record-attribute" ||
						(member !== "case_type" && member !== "relationship")
					)
						throw new AuthoringInputError(
							"A link filter can read the case_type or relationship attribute.",
						);
					return {
						kind: "choice-row-node",
						detail: member === "case_type" ? "record-type" : "relationship",
					};
				}
				return termSchema.parse({
					kind: "restored-property",
					name: member,
					...(propertyFilter === "property" && { parentRow: true }),
					...(name === "record-attribute" && { attribute: true }),
				});
			}
			if (name === "record-type") return { kind: "case-row-type" };
			if (name === "linked-record-id") {
				if (!bindings.currentCaseType && !bindings.deviceRecordRow)
					throw new AuthoringInputError(
						"A linked record ID needs a record row in scope.",
					);
				return caseIndexTermSchema.parse({
					kind: "case-index",
					...(bindings.currentCaseType && {
						caseType: bindings.currentCaseType,
					}),
					identifier: string(args[0]),
				});
			}
			if (name === "worker-record") {
				const property = term(args[0]);
				if (property.kind === "session-user-property")
					return { ...property, source: "worker-record" };
				if (property.kind === "literal" && typeof property.value === "string")
					return {
						kind: "session-user",
						field: property.value,
						source: "worker-record",
					};
				throw new AuthoringInputError(
					"worker-record() takes a worker property or a saved field name.",
				);
			}
			if (name === "external-user") {
				return { kind: "session-user", field: string(args[0]) };
			}
			if (name === "location") {
				return {
					kind: "fixed-location",
					locationUuid: bindings.identity("location", string(args[0])),
				};
			}
			if (name === "owner-location") {
				return {
					kind: "owner-location-at-level",
					levelUuid: bindings.identity("level", string(args[0])),
					ownerCaseType: string(args[1]),
				};
			}
			if (name === "worker-group-field") {
				const field = string(args[0]);
				return {
					kind: "worker-group-field",
					field: workerGroupFieldSchema.parse(
						field === "key" || field === "value"
							? { detail: field, ...(args[1] && { key: string(args[1]) }) }
							: field,
					),
				};
			}
			if (name === "place-field")
				return {
					kind: "location-field",
					field: locationRowFieldSchema.parse(string(args[0])),
				};
			if (name === "place-level")
				return {
					kind: "location-field",
					field: { level: bindings.identity("level", string(args[0])) },
				};
			if (name === "place-property")
				return {
					kind: "location-field",
					field: {
						property: bindings.identity("place-property", string(args[0])),
					},
				};
			if (name === "table-column") {
				const tableId = bindings.identity("table", string(args[0]));
				return {
					kind: "table-column",
					tableId,
					columnId: readSelector(args[1], tableId, bindings),
				};
			}
		}
		return literal(node);
	}

	function choiceFor(
		candidate: ObjectValue,
		opposite: ObjectValue,
	): ObjectValue {
		if (candidate.kind !== "literal" || opposite.kind !== "term")
			return candidate;
		const reference = termSchema.safeParse(opposite.term);
		return reference.success && reference.data.kind === "field"
			? bindings.choice(reference.data.uuid, candidate as Literal)
			: candidate;
	}
	function oppositeValue(
		candidate: ObjectValue,
		opposite: ObjectValue,
	): ObjectValue {
		if (candidate.kind !== "term") return candidate;
		const literal = candidate.term;
		if (
			typeof literal !== "object" ||
			literal === null ||
			!("kind" in literal) ||
			literal.kind !== "literal"
		)
			return candidate;
		return { ...candidate, term: choiceFor(literal as ObjectValue, opposite) };
	}
	/** A comparison operand. A quoted name compared with `record-type()` names
	 *  a record type; `literal('…')` there stays the text it spells. */
	function comparisonOperand(
		node: Node,
		candidate: ObjectValue,
		opposite: ObjectValue,
	): ObjectValue {
		if (
			node.kind === "literal" &&
			typeof node.value === "string" &&
			opposite.kind === "term" &&
			(opposite.term as ObjectValue | undefined)?.kind === "case-row-type" &&
			caseTypeNameSchema.safeParse(node.value).success
		)
			return {
				kind: "term",
				term: { kind: "case-type", caseType: node.value },
			};
		return oppositeValue(candidate, opposite);
	}

	/** A column can show a computed yes or no. Read a choice as a value
	 *  even when all its results happen to be conditions: true() and false()
	 *  still name literal values here. Follow the returned branches and
	 *  the values printed as text. Tests and other operands keep their grammar. */
	function readColumnOutput(node: Node): ObjectValue {
		if (
			node.kind === "call" &&
			["if", "switch", "coalesce", "concat", "string"].includes(node.name)
		)
			return valueAt(node, columnOutput);
		return isLiteralNode(node) ? value(node) : nodeTest(node);
	}
	function readValue(node: Node): ObjectValue {
		return valueAt(node, branch);
	}
	function valueAt(
		node: Node,
		readResult: (node: Node) => ObjectValue,
	): ObjectValue {
		if (node.kind === "binary") {
			if (!arithmetic.has(node.operator))
				throw new AuthoringInputError(
					"This slot needs a value; put a condition inside if().",
				);
			const result = {
				kind: "arith",
				op: node.operator,
				left: value(node.left),
				right: value(node.right),
			};

			return result;
		}
		if (node.kind === "negative") {
			// A minus sign before a positive number is that negative number;
			// before zero or a negative number it stays a negation, since no
			// stored number is negative zero.
			if (
				node.value.kind === "literal" &&
				typeof node.value.value === "number" &&
				node.value.value > 0
			)
				return { kind: "term", term: literal(node) };
			return { kind: "negate", value: value(node.value) };
		}
		if (node.kind !== "call") return { kind: "term", term: term(node) };
		const { name, args } = node;
		if (caseNodeTest && name === "position" && args.length === 0)
			return { kind: "call", fn: "position", args: [] };
		if (name === "text-starts-with") return predicate(node);
		if (name === "choice-value") {
			arity(name, args);
			return { kind: "term", term: { kind: "choice-row-node" } };
		}
		if (name === "search-answer-name") {
			arity(name, args);
			return {
				kind: "term",
				term: { kind: "choice-row-node", detail: "search-field-name" },
			};
		}
		if (name === "search-answers") {
			arity(name, args);
			const mode = args.length ? string(args[0]) : "fields";
			const prior = mode === "earlier" || mode === "earlier-all";
			const skipped = mode === "unavailable" || mode === "unavailable-all";
			if (
				prior || skipped
					? !args[1]
					: !["fields", "all", "legacy", "legacy-all"].includes(mode)
			)
				throw new AuthoringInputError(
					"To filter answers, start with search-answers('fields', condition).",
				);
			const source = skipped ? string(args[1]) : undefined;
			const of = {
				kind: "term",
				term: {
					kind: "search-field-nodes",
					...(source !== undefined && {
						unavailable: source ? { inline: source } : "standalone",
					}),
					...(prior && {
						supplier: bindings.chosenCaseMenu(string(args[1])).module,
					}),
					...(mode.startsWith("legacy") && { legacySearchInstance: true }),
					...((mode === "all" || mode.endsWith("-all")) && { anyChild: true }),
				},
			};
			const conditions = args.slice(prior || skipped ? 2 : 1);
			return conditions.length === 0
				? of
				: {
						kind: "filtered-nodes",
						of,
						where: conditions.map(compiler(bindings, true).nodeTest),
					};
		}
		if (name === "device-context-values") {
			arity(name, args);
			const of = { kind: "term", term: { kind: "session-context-nodes" } };
			return args.length === 0
				? of
				: {
						kind: "filtered-nodes",
						of,
						where: args.map(compiler(bindings, true).nodeTest),
					};
		}
		if (name === "quotient") {
			arity(name, args);
			const left = valueSchema.parse(value(args[0]));
			const right = valueSchema.parse(value(args[1]));
			if (
				scalarDataType(typeOf(left, bindings.typeContext)?.data) !== "int" ||
				scalarDataType(typeOf(right, bindings.typeContext)?.data) !== "int"
			)
				throw new AuthoringInputError(
					"quotient() needs integer operands. Use div for decimal division.",
				);
			return {
				kind: "arith",
				op: "quotient",
				left,
				right,
			};
		}
		if (name === "cond") {
			arity(name, args);
			// Core reads each test as yes or no, so a test is a condition where
			// one is written and otherwise the value whose truth Core reads, as
			// the printer writes a stored test (`printQueryExpression.ts`).
			return {
				kind: "call",
				fn: name,
				args: args.map((arg, i) =>
					i % 2 === 1 || i === args.length - 1 ? branch(arg) : nodeTest(arg),
				),
			};
		}
		if (
			["position", "uuid", "substr", "sum", "min", "max", "join"].includes(name)
		) {
			arity(name, args);
			return { kind: "call", fn: name, args: args.map(value) };
		}
		if (name === "project-today") {
			arity(name, args);
			return { kind: "today", clock: "project-space" };
		}
		if (name === "form-start-time" || name === "form-completion-time") {
			arity(name, args);
			return {
				kind: "now",
				clock: name === "form-start-time" ? "form-start" : "form-completion",
			};
		}
		if (["today", "now", "here", "acting-user", "unowned"].includes(name)) {
			arity(name, args);
			return { kind: name };
		}
		if (name === "selected-case-row-id") {
			arity(name, args);
			return { kind: "term", term: { kind: name } };
		}
		if (name === "capture-link") {
			arity(name, args);
			const question = termSchema.parse(term(args[0]));
			if (question.kind !== "field")
				throw new AuthoringInputError(
					"capture-link reads one question that captures a file, such as capture-link(#form/photo).",
				);
			return {
				kind: "term",
				term: { kind: "capture-link", field: question.uuid },
			};
		}
		if (name === "detail-language") {
			arity(name, args);
			return { kind: "detail-language" };
		}
		if (name === "case-text") {
			arity(name, args);
			return { kind: "case-text", textUuid: uuidSchema.parse(string(args[0])) };
		}
		if (name === "id-of") {
			arity(name, args);
			return {
				kind: name,
				opUuid: bindings.identity("operation", string(args[0])),
			};
		}
		if (name === "lookup") {
			arity(name, args);
			const tableId = bindings.identity("table", string(args[0]));
			return {
				kind: "table-lookup",
				tableId,
				resultColumnId: readSelector(args[1], tableId, bindings),
				where: compiler(bindings.forTable(tableId)).predicate(args[2]),
			};
		}
		if (name === "date-add") {
			arity(name, args);
			const interval =
				args[2].kind === "literal" ? string(args[2]) : value(args[2]);
			const searchResult = args[3] === undefined ? undefined : string(args[3]);
			if (
				searchResult !== undefined &&
				searchResult !== "date" &&
				searchResult !== "datetime"
			)
				throw new AuthoringInputError(
					"Choose ‘date’ or ‘datetime’ for the result of this Search shift.",
				);
			return {
				kind: name,
				date: value(args[0]),
				quantity: value(args[1]),
				interval:
					typeof interval !== "string" || interval.endsWith("s")
						? interval
						: `${interval}s`,
				...(searchResult && { searchResult }),
			};
		}
		if (
			name === "numeric" ||
			name === "string-length" ||
			name === "string" ||
			name === "normalize-space"
		) {
			arity(name, args);
			return {
				kind: "call",
				fn: name === "numeric" ? "number" : name,
				args: [(name === "string" ? readResult : branch)(args[0])],
			};
		}
		// `number(...)` is the typed number a value holds (`double`), which the
		// printer spells so in every position; the held native call is
		// `numeric(...)` above.
		if (
			caseNodeTest &&
			name !== "number" &&
			CASE_DATUM_NUMERIC_CALLS.has(name)
		) {
			arity(name, args);
			return { kind: "call", fn: name, args: args.map(nodeTest) };
		}
		if (["date", "datetime", "number"].includes(name)) {
			arity(name, args);
			return {
				kind: name === "number" ? "double" : `${name}-coerce`,
				value: value(args[0]),
			};
		}
		if (
			CASE_UTF16_REWRITE_CALLS.has(name) ||
			CASE_SEQUENCE_CALLS.has(name) ||
			CASE_BOOLEAN_CALLS.has(name) ||
			CASE_DATA_CALLS.has(name)
		) {
			arity(name, args);
			const spec = FUNCTION_REGISTRY.get(name);
			return {
				kind: "call",
				fn: name,
				args: args.map((argument, index) =>
					spec?.booleanCoercion?.includes(index)
						? nodeTest(argument)
						: branch(argument),
				),
			};
		}
		const scalar = searchScalarCall(name, args);
		if (scalar !== undefined) return scalar;
		if (name === "concat" || name === "coalesce") {
			arity(name, args);
			if (args.length === 0)
				return { kind: "term", term: { kind: "literal", value: "" } };
			return {
				kind: name,
				[name === "concat" ? "parts" : "values"]: args.map(
					name === "concat" && caseNodeTest ? value : readResult,
				),
			};
		}
		if (name === "search-template") {
			arity(name, args);
			if (args.length % 2 === 0)
				throw new AuthoringInputError(
					"End the Search JSON template with fixed text.",
				);
			const jsonParts: string[] = [];
			const items: ObjectValue[] = [];
			for (const [index, arg] of args.entries()) {
				if (index % 2 === 0) jsonParts.push(string(arg));
				else items.push(value(arg));
			}
			return { kind: "value-list", items, jsonParts };
		}
		if (name === "list" || name === "search-terms" || name === "search-value") {
			arity(name, args);
			return {
				kind: "value-list",
				items: args.map(value),
				...(name !== "list" && {
					nativeJson: name === "search-terms" ? "array" : "scalar",
				}),
			};
		}
		if (name === "if") {
			arity(name, args);
			return {
				kind: name,
				cond: testOperand(args[0]),
				// biome-ignore lint/suspicious/noThenProperty: Canonical AST data, never a callable thenable.
				then: readResult(args[1]),
				else: readResult(args[2]),
			};
		}
		if (name === "switch") {
			arity(name, args);
			const cases = [];
			const on = value(args[0]);
			for (let i = 1; i < args.length - 1; i += 2)
				cases.push({
					when: choiceFor(literal(args[i]), on),
					// biome-ignore lint/suspicious/noThenProperty: Canonical AST data, never a callable thenable.
					then: readResult(args[i + 1]),
				});
			return {
				kind: name,
				on,
				cases,
				fallback: readResult(args[args.length - 1]),
			};
		}
		if (name === "search-results" || name === "search-result-at") {
			arity(name, args);
			const scope = string(args[0]);
			if (scope !== "all" && scope !== "matches" && scope !== "displayed")
				throw new AuthoringInputError(
					"Choose all Search results, the matches, or the displayed case.",
				);
			const positioned = name === "search-result-at";
			const position = positioned ? number(args[1]) : undefined;
			if (
				position !== undefined &&
				(!Number.isInteger(position) ||
					position < 1 ||
					position > 2_147_483_647)
			)
				throw new AuthoringInputError(
					"Choose a whole Search result position from 1 through 2,147,483,647.",
				);
			const filters = args.slice(positioned ? 2 : 1);
			if (scope === "displayed" && (positioned || filters.length))
				throw new AuthoringInputError(
					"The displayed case uses its own position without filters.",
				);
			const rows = compiler(
				bindings.forDeviceRecords(guardedRecordType(filters)),
				caseNodeTest,
			);
			return {
				kind: "cases",
				source: "search-results",
				...(scope !== "matches" && { includeRelatedSearchRows: true }),
				...(scope === "displayed" && { currentSearchResultRow: true }),
				...(position === 1 && { first: true }),
				...(position !== undefined &&
					position > 1 && { restoredPosition: position }),
				where: filters.map(caseNodeTest ? rows.nodeTest : rows.predicate),
			};
		}
		if (name === "device-records") {
			arity(name, args);
			return {
				kind: "cases",
				source: "casedb",
				where: restoredBrackets(
					args,
					bindings.forDeviceRecords(guardedRecordType(args)),
				),
			};
		}
		if (name === "table-rows") {
			arity(name, args);
			const tableId = bindings.identity("table", string(args[0]));
			return {
				kind: "table-rows",
				tableId,
				where: args
					.slice(1)
					.map(compiler(bindings.forTable(tableId)).predicate),
			};
		}
		if (name === "row-value") {
			arity(name, args);
			const rows = value(args[0]);
			let rowBindings = bindings;
			if (rows.kind === "table-rows") {
				rowBindings = bindings.forTable(String(rows.tableId));
			} else if (rows.kind === "cases" && isExpression(rows)) {
				const row = expressionRowScope(rows, bindings.typeContext);
				rowBindings = bindings.forDeviceRecords(
					row?.kind === "case" ? row.caseType : undefined,
				);
			}
			if (
				args.length > 2 &&
				(!isExpression(rows) || !isWorkerRestoredCaseQuery(rows))
			)
				throw new AuthoringInputError(
					"Only restored cases can take property filters in row-value().",
				);
			const projection = {
				kind: "project",
				of: rows,
				value: compiler(rowBindings).term(args[1]),
			};
			if (args.length === 2) return projection;
			const filter = isTerm(projection.value)
				? restoredPropertyNode(projection.value)
				: undefined;
			if (!filter)
				throw new AuthoringInputError(
					"Choose a property, attribute or link on the restored case to filter.",
				);
			// The property's own node is current here. Keep these tests in
			// order, separate from the cases selected by the first argument.
			return {
				kind: "filtered-nodes",
				of: projection,
				where: args.slice(2).map(compiler(bindings, true, filter).nodeTest),
			};
		}
		if (name === "count") {
			arity(name, args);
			const operand = args[0];
			if (operand.kind === "wildcard") {
				if (args.length !== 1)
					throw new AuthoringInputError(
						"Use count(*) on its own to count the values on this case.",
					);
				return {
					kind: "count",
					via: {
						kind: "term",
						term: { kind: "choice-row-node", detail: "children" },
					},
				};
			}
			if (
				(operand.kind === "reference" && operand.namespace === "search") ||
				(operand.kind === "call" &&
					[
						"device-records",
						"device-context-values",
						"search-answers",
						"search-results",
						"search-result-at",
						"row-value",
						"device-record-at",
						"cases",
						"table-rows",
						"places",
						"places-root",
						"worker-groups",
						"worker-groups-root",
						"filter-case-change",
						"case-change-name",
						"case-change-type",
						"case-change-owner",
						"case-change-modifier",
						"case-change-modified-at",
						"case-change-property",
						"case-change-link",
						"case-change-link-type",
						"case-change-link-relationship",
						"search",
					].includes(operand.name))
			) {
				if (args.length !== 1)
					throw new AuthoringInputError(
						"Give count() one Search field or put the condition inside the records or table rows being counted.",
					);
				return { kind: "count", via: value(args[0]) };
			}
			const via = relation(args[0]);
			return {
				kind: name,
				via,
				...(args[1] && {
					where: compiler(bindings.forRelation(via)).predicate(args[1]),
				}),
			};
		}
		if (name === "format-date") {
			arity(name, args);
			return { kind: name, date: value(args[0]), pattern: string(args[1]) };
		}
		if (name === "cases" || name === "device-record-at") {
			arity(name, args);
			const typed =
				name === "cases" ||
				(args[0]?.kind === "literal" && typeof args[0].value === "string");
			const caseType = typed
				? caseTypeNameSchema.parse(string(args[0]))
				: undefined;
			const positionArg = typed ? 1 : 0;
			const position =
				name === "device-record-at" ? number(args[positionArg]) : undefined;
			if (
				position !== undefined &&
				(!Number.isInteger(position) ||
					position < 1 ||
					position > 2_147_483_647)
			)
				throw new AuthoringInputError(
					"Choose a whole record position from 1 through 2,147,483,647.",
				);
			const where = args.slice(position === undefined ? 1 : positionArg + 1);
			const rows =
				position === undefined && caseType !== undefined
					? bindings.forRows(caseType)
					: bindings.forDeviceRecords(caseType ?? guardedRecordType(where));
			return {
				kind: "cases",
				source: "casedb",
				...(position === 1 && { first: true }),
				...(position !== undefined &&
					position > 1 && { restoredPosition: position }),
				where: [
					...(caseType === undefined
						? []
						: [
								{
									kind: "eq",
									left: { kind: "term", term: { kind: "case-row-type" } },
									right: {
										kind: "term",
										term: { kind: "case-type", caseType },
									},
								},
							]),
					...restoredBrackets(where, rows),
				],
			};
		}
		if (name === "table-rows") {
			arity(name, args);
			const tableId = bindings.identity("table", string(args[0]));
			const rows = compiler(bindings.forTable(tableId));
			return {
				kind: "table-rows",
				tableId,
				where: args.slice(1).map(rows.predicate),
			};
		}
		if (
			name === "places" ||
			name === "places-root" ||
			name === "worker-groups" ||
			name === "worker-groups-root"
		) {
			arity(name, args);
			return {
				kind: name.startsWith("places") ? "locations" : "worker-groups",
				...(name.endsWith("-root") && { rootOnly: true as const }),
				where: args.map(predicate),
			};
		}
		if (name === "chosen-case") {
			arity(name, args);
			return chosenCaseId(bindings.chosenCaseMenu(string(args[0])).module);
		}
		if (name === "new-case-id") {
			arity(name, args);
			return {
				kind: "term",
				term: {
					kind: "session-datum",
					datum:
						args[0] === undefined
							? { kind: "new-case" }
							: {
									kind: "new-child-case",
									caseType: string(args[0]),
									...(args[1] === undefined
										? {}
										: {
												operation: uuidSchema.parse(
													bindings.identity("operation", string(args[1])),
												),
											}),
								},
				},
			};
		}
		if (name === "opening-record" || name === "opening-value") {
			arity(name, args);
			return {
				kind: "term",
				term: bindings.openingSupply(
					name === "opening-record" ? "form-selection" : "entry-value",
					string(args[0]),
				),
			};
		}
		if (name === "chosen-case-property") {
			arity(name, args);
			const menu = bindings.chosenCaseMenu(string(args[0]));
			return chosenCaseProperty(menu.module, menu.caseType, string(args[1]));
		}
		const stored = tableCall(name, args);
		if (stored !== undefined) return stored;
		return { kind: "term", term: term(node) };
	}
	/** As in the form parser, a property is a bare reference and a question
	 *  is a field expression. The checker requires a multi-select answer. */
	function selectionSubject(node: Node): ObjectValue {
		const subject = term(node);
		if (subject.kind === "prop") return subject;
		if (subject.kind === "field") return { kind: "term", term: subject };
		throw new AuthoringInputError(
			"Choose a multi-select question or a record property.",
		);
	}
	function selectionValue(node: Node, subject: ObjectValue): ObjectValue {
		if (isCall(node, "server-number")) return term(node);
		if (!isLiteralNode(node)) return value(node);
		const fixed = literal(node);
		if (subject.kind === "prop") return fixed;
		// A choice must not hide an incompatible declared type. A record
		// Boolean literal reaches selected() as the text "true" or "false".
		const token = literalSchema.parse(fixed);
		if (!typesCompatible("multi_select", literalType(token))) return fixed;
		const named = choiceFor(
			typeof token.value === "boolean"
				? { ...token, value: String(token.value) }
				: token,
			subject,
		);
		return named.kind === "choice" ? named : fixed;
	}

	function property(node: Node): ObjectValue {
		const result = term(node);
		if (result.kind !== "prop")
			throw new AuthoringInputError("This argument needs a record property.");
		return result;
	}
	/** A written pattern with both quotes uses literal(concat(...)).
	 * A bare concat() is always a calculation, even over fixed pieces. */
	function pattern(node: Node): string | ObjectValue {
		if (node.kind === "literal" && typeof node.value === "string")
			return node.value;
		if (
			node.kind === "call" &&
			isCall(node, "literal") &&
			node.args.length === 1
		) {
			const text = literalValue(node.args[0]);
			if (typeof text === "string") return text;
		}
		return value(node);
	}

	function readPredicate(node: Node): ObjectValue {
		if (node.kind === "literal" && typeof node.value === "boolean")
			return { kind: node.value ? "match-all" : "match-none" };
		if (node.kind === "binary") {
			if (node.operator === "and" || node.operator === "or")
				return {
					kind: node.operator,
					clauses: [testOperand(node.left), testOperand(node.right)],
				};
			const kind = comparisons[node.operator];
			if (kind) {
				const left = value(node.left);
				const right = value(node.right);
				return {
					kind,
					left: comparisonOperand(node.left, left, right),
					right: comparisonOperand(node.right, right, left),
				};
			}
		}
		// A read stands as a condition where its slot's checker finds it holds a
		// yes or no, such as a Hidden Value calculated by a condition.
		if (
			node.kind === "reference" ||
			isCall(node, "field") ||
			isCall(node, "worker-record")
		)
			return { kind: "term", term: term(node) };
		if (node.kind !== "call")
			throw new NotAConditionError(
				node,
				"This slot needs a condition, such as #case/age >= 18.",
			);
		const { name, args } = node;
		if (name === "search-count-compare") {
			arity(name, args);
			const left = value(args[0]);
			const operation = string(args[1]);
			const kind = COMPARISON_KINDS.find(
				(candidate) => candidate === operation,
			);
			const quoting = string(args[2]);
			if (
				!kind ||
				(quoting !== "quoted" && quoting !== "number") ||
				left.kind !== "count" ||
				!isRelationPath(left.via) ||
				left.via.kind !== "subcase"
			)
				throw new AuthoringInputError(
					"Choose a child-case count, a comparison, and either quoted or number for the threshold.",
				);
			if (args[4] === undefined)
				return {
					kind,
					left,
					right: { kind: "double", value: value(args[3]) },
					searchCountRuntime: quoting,
				};
			const searchCountSpelling: SearchCountSpelling = {
				kind: quoting,
				text: string(args[3]),
			};
			const threshold = searchCountThreshold(searchCountSpelling);
			if (string(args[4]) !== "saved" || threshold === undefined)
				throw new AuthoringInputError(
					"Use a count value that CommCare HQ can read.",
				);
			return {
				kind,
				left,
				right: { kind: "term", term: { kind: "literal", value: threshold } },
				searchCountSpelling,
			};
		}
		if (name === "keyword-equals" || name === "keyword-not-equals") {
			arity(name, args);
			return {
				kind: name === "keyword-equals" ? "eq" : "neq",
				left: value(args[0]),
				right: value(args[1]),
				searchMatch: "keyword",
			};
		}
		if (name === "true" || name === "false") {
			arity(name, args);
			return { kind: name === "true" ? "match-all" : "match-none" };
		}
		if (name === "all" || name === "any") {
			arity(name, args);
			if (args.length === 0)
				return { kind: name === "all" ? "match-all" : "match-none" };
			return {
				kind: name === "all" ? "and" : "or",
				clauses: args.map(testOperand),
			};
		}
		if (name === "not") {
			arity(name, args);
			return { kind: name, clause: testOperand(args[0]) };
		}
		if (name === "in") {
			arity(name, args);
			const left = value(args[0]);
			return {
				kind: name,
				left,
				values: args.slice(1).map((node) => choiceFor(literal(node), left)),
			};
		}
		if (
			name === "is-blank" ||
			name === "node-is-blank" ||
			name === "string-is-blank"
		) {
			arity(name, args);
			return {
				kind: "is-blank",
				left: value(args[0]),
				...(name === "node-is-blank" && { spelling: "present-and-not-empty" }),
				...(name === "string-is-blank" && { spelling: "string-equals-empty" }),
			};
		}
		if (name === "matches-pattern") {
			arity(name, args);
			return { kind: name, left: value(args[0]), pattern: pattern(args[1]) };
		}
		if (name === "between") {
			arity(name, args);
			return {
				kind: name,
				left: value(args[0]),
				...(!isCall(args[1], "unbounded") && { lower: value(args[1]) }),
				...(!isCall(args[2], "unbounded") && { upper: value(args[2]) }),
				lowerInclusive: args[3] ? boolean(args[3]) : true,
				upperInclusive: args[4] ? boolean(args[4]) : true,
			};
		}
		if (name === "text-starts-with") {
			arity("starts-with", args);
			return {
				kind: "match",
				mode: "starts-with",
				property: value(args[0]),
				value: value(args[1]),
			};
		}
		if (["fuzzy", "phonetic", "fuzzy-date", "starts-with"].includes(name)) {
			arity(name, args);
			return {
				kind: "match",
				mode: name,
				property: property(args[0]),
				value: value(args[1]),
			};
		}
		if (
			name === "selected-any" ||
			name === "selected-all" ||
			name === "search-selected-all"
		) {
			arity(name, args);
			const subject =
				name === "search-selected-all"
					? property(args[0])
					: selectionSubject(args[0]);
			return {
				kind: "multi-select-contains",
				quantifier: name === "selected-any" ? "any" : "all",
				...(name === "search-selected-all" && { searchGrouped: true }),
				property: subject,
				values: args.slice(1).map((node) => selectionValue(node, subject)),
			};
		}
		if (name === "within-distance") {
			arity(name, args);
			const [, , distance, unit, spelling] = args;
			if (spelling !== undefined && literalValue(spelling) !== "as-written")
				throw new AuthoringInputError(
					"The optional coordinate spelling mode is 'as-written'.",
				);
			const writtenRadius =
				distance.kind === "call" && isCall(distance, "search-radius");
			const radius = writtenRadius ? distance.args[0] : distance;
			return {
				kind: name,
				property: property(args[0]),
				center: value(args[1]),
				...(spelling !== undefined && {
					centerSpelling: "as-written" as const,
				}),
				...(writtenRadius && { radiusSpelling: "as-written" as const }),
				distance: isNumberNode(radius) ? number(radius) : value(radius),
				unit:
					unit.kind === "literal" && typeof unit.value === "string"
						? distanceUnit(unit)
						: value(unit),
			};
		}
		if (name === "if") {
			arity(name, args);
			return {
				kind: name,
				cond: testOperand(args[0]),
				// biome-ignore lint/suspicious/noThenProperty: Canonical AST data, never a callable thenable.
				then: conditionBranch(node, args[1]),
				else: conditionBranch(node, args[2]),
			};
		}
		if (name === "switch") {
			arity(name, args);
			const cases = [];
			const on = value(args[0]);
			for (let i = 1; i < args.length - 1; i += 2)
				cases.push({
					when: choiceFor(literal(args[i]), on),
					// biome-ignore lint/suspicious/noThenProperty: Canonical AST data, never a callable thenable.
					then: conditionBranch(node, args[i + 1]),
				});
			return {
				kind: name,
				on,
				cases,
				fallback: conditionBranch(node, args[args.length - 1]),
			};
		}
		if (name === "when-provided") {
			arity(name, args);
			const input = term(args[0]);
			if (input.kind !== "input")
				throw new AuthoringInputError("when-provided() needs a Search answer.");
			return { kind: "when-input-present", input, clause: predicate(args[1]) };
		}
		const scalar = searchScalarCall(name, args, true);
		if (scalar !== undefined) return scalar;
		if (
			CASE_BOOLEAN_CALLS.has(name) &&
			FUNCTION_REGISTRY.get(name)?.returnType === "boolean"
		)
			return value(node);
		if (name === "ancestor-id") {
			arity(name, args);
			const via = relation(args[0]);
			if (via.kind !== "ancestor")
				throw new AuthoringInputError(
					"Choose an ancestor path for the linked record IDs.",
				);
			return {
				kind: "exists",
				via,
				where: {
					kind: "eq",
					left: {
						kind: "term",
						term: {
							kind: "prop",
							property: "case_id",
							searchAncestorCaseId: true,
						},
					},
					right: value(args[1]),
				},
			};
		}
		if (name === "exists" || name === "missing") {
			arity(name, args);
			const via = relation(args[0]);
			return {
				kind: name,
				via,
				...(args[1] && {
					where: compiler(bindings.forRelation(via)).predicate(args[1]),
				}),
			};
		}
		const stored = tableCall(name, args, true);
		if (stored !== undefined) return stored;
		try {
			arity(name, args);
		} catch (error) {
			if (error instanceof AuthoringInputError)
				throw new NotAConditionError(node, error.message);
			throw error;
		}
		throw new NotAConditionError(
			node,
			`${name}() does not produce a condition. This slot needs a condition, such as #case/age >= 18.`,
		);
	}
	return {
		predicate,
		value: bindings.columnOutput && !caseNodeTest ? columnOutput : value,
		term,
		nodeTest,
	};
}

export function parseQueryCaseNodeTest(
	source: string | number | boolean,
	bindings: QueryBindings,
): Expression {
	return keepDeviceComparisons(
		caseNodeTestSchema.parse(
			compiler(bindings, true).nodeTest(parseAuthoringExpression(source)),
		),
		bindings.currentRecordExpression,
	);
}

export function parseQueryValue(
	source: string | number | boolean,
	bindings: QueryBindings,
): Expression {
	return keepDeviceComparisons(
		valueSchema.parse(
			compiler(bindings).value(parseAuthoringExpression(source)),
		),
		bindings.currentRecordExpression,
	);
}

export function parseQueryReference(
	source: string | number | boolean,
	bindings: QueryBindings,
): Term {
	return termSchema.parse(
		compiler(bindings).term(parseAuthoringExpression(source)),
	);
}

export function parseQueryRelationship(source: string): RelationPath {
	return relation(parseAuthoringExpression(source));
}

export function parseQueryPredicate(
	source: string | boolean,
	bindings: QueryBindings,
): Expression {
	return keepDeviceComparisons(
		conditionSchema.parse(
			compiler(bindings).predicate(parseAuthoringExpression(source)),
		),
		bindings.currentRecordExpression,
	);
}
