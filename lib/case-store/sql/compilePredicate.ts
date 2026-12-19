// lib/case-store/sql/compilePredicate.ts
//
// Compile a `DomainExpression` to an `Expression<SqlBool>` the case-list
// query layer feeds into `where(...)`. Per-arm dispatch over the
// `DomainExpression` discriminated union; term emission delegates to
// `./compileTerm`; relation-path subqueries delegate to
// `./compileRelationPath`.
//
// Operand dispatch routes every `DomainExpression` slot through one
// helper (`compileValueExprOperand`) — term arm → `compileTerm`;
// every other arm → `compileExpression` with a thunk-wired
// callback. The cycle break is the runtime callback; neither
// compiler imports the other through a value-position edge.
//
// ## Relation-path strategy: correlated EXISTS, not side-channel
//
// `exists` / `missing` compile to correlated `EXISTS (subquery)` /
// `NOT EXISTS (...)` against the relation-path leaf. The
// correlation is `<leaf>.anchor_case_id = <ctx.anchorAlias>.case_id`.
// The compiled predicate is a single self-contained boolean
// expression — no "joins to register" side channel.
//
// The inner `where`'s context swaps `anchorAlias` to the leaf
// alias for the recursive call. A self-via term inside the inner
// `where` semantically means "on the related case", not "on the
// anchor"; the swap pins that intent. The depth counter increments
// so a nested `compileRelationPath` invocation picks a unique
// leaf alias (`rp_leaf` → `rp_leaf_<N>`) and inner correlation
// references resolve unambiguously against the outer leaf.
//
// `via.kind === "self"` collapses to a no-op: `exists(self,
// where)` → `where`; `exists(self)` → `lit(true)`;
// `missing(self, where)` → `not(where)`; `missing(self)` →
// `lit(false)`. Wrapping self in EXISTS would correlate the
// anchor against itself for a redundant scan.
//
// ## Two-valued predicates
//
// A device reads an absent property as `''` (Core's `XPathNodeset.unpack`)
// and writes `!=` as the negation of `=` (`XPathEqExpr.evalRaw`); HQ writes
// `!=` and `not()` as `filters.NOT` (`case_search/xpath_functions/
// comparison.py::_create_query`, `query_functions.py::not_`). Both keep a case
// that lacks the property under `not(p = 'x')`, `p != 'x'` and `not(n < 5)`.
// SQL's third value would drop it, so every negation point maps unknown to
// false before negating: `not`, `missing(self, where)`, and `neq`, which is
// `not` of the `=` atom at the leaf, after relation normalization (rewriting
// first would turn `exists(R, p != x)` into `not(exists(R, p = x))` and flip
// the empty relation). A positive atom stays bare, where `NULL` and `false`
// both exclude the row, so it keeps its expression index; `and`, `or` and
// `CASE` are monotone, so mapping unknown to false at the leaves equals
// mapping the whole. A comparand decided before the query runs (a literal or
// a bound value) that is blank makes the comparison the absence check.

import type {
	AliasableExpression,
	AliasedExpression,
	ComparisonOperator,
	Expression,
	SqlBool,
} from "kysely";
import { expressionBuilder, sql } from "kysely";
import { recordFieldHeld } from "@/lib/domain/expression/context";
import {
	DISTANCE_UNITS,
	distanceToMeters,
	METERS_PER_DISTANCE_UNIT,
} from "@/lib/domain/expression/distance";
import {
	compilerBugMessage,
	typeCheckerBypassMessage,
	unhandledKindMessage,
} from "@/lib/domain/expression/errors";
import {
	isValidWrittenHqGeopoint,
	parseWrittenHqSearchRadius,
} from "@/lib/domain/expression/geopoint";
import {
	hqDecimalAscii,
	hqDecimalCharacters,
} from "@/lib/domain/expression/hqDecimalText";
import {
	canonicalizeRelationPath,
	normalizeRelationEvaluationScopes,
} from "@/lib/domain/expression/normalizeRelationEvaluationScopes";
import {
	formatNumeric,
	pythonDoubleText,
	searchJsonNumberKeyword,
	serverNumberKeyword,
} from "@/lib/domain/expression/numberLiteral";
import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import {
	canonicalIntegerText,
	coercedEquality,
	countsRowChildren,
	type EqualityOperand,
	readsRestoredCaseCount,
	sameTypeRestoredThreshold,
	typesCompatible,
} from "@/lib/domain/expression/ruleSets";
import {
	generateDatePermutations,
	SEARCH_DATE_TEXT_PATTERN,
} from "@/lib/domain/expression/searchFuzzyDate";
import {
	searchesIndexedPropertyRange,
	searchesTopLevelCaseKeyword,
	searchIndexedComparison,
	searchIndexedNumericValue,
	searchIndexedTemporalValue,
	searchIndexedValueKind,
} from "@/lib/domain/expression/searchIndexedComparison";
import {
	decodedSearchDoubleIsNonFinite,
	needsEncodedSearchText,
	parseSearchJson,
	type SearchJson,
	searchJsonTermObject,
	searchJsonTerms,
	searchJsonTruthy,
} from "@/lib/domain/expression/searchJson";
import {
	type ScalarHeld,
	scalarDataType,
	typeOf,
} from "@/lib/domain/expression/typeChecker";
import type {
	CheckPath,
	ComparisonKind,
	Expression as DomainExpression,
	MultiSelectQuantifier,
	PropertyRef,
	Term,
} from "@/lib/domain/expression/types";
import { isConditionArm, isRelationPath } from "@/lib/domain/expression/types";
import { drawsPerCaseRowCheck } from "@/lib/domain/expression/vocabulary/caseRowDraws";
import { walkExpression, walkPropertyRefs } from "@/lib/domain/expression/walk";
import { SYSTEM_DATETIME_CASE_PROPERTIES } from "@/lib/domain/standardCaseProperties";
import { CaseSearchUnavailableError } from "../searchRequest";
import {
	bindOnce,
	readOnce,
	type SharedOperandScope,
	sharedOperandValue,
	sharingScope,
} from "./bindOnce";
import { withCaseChildren } from "./caseChildCount";
import {
	certifiedFuzzyMatch,
	indexTokens,
	searchIndexLowercase,
} from "./certifiedFuzzyMatch";
import { compileCoreDistance } from "./compileCaseDistance";
import {
	type CompilePredicateThunk,
	canReturnMultiSelect,
	canReturnNumericCaseText,
	caseScalarEquality,
	compileCaseScalar,
	compileComparisonValues,
	compileDeviceComparison,
	compileDeviceInstantMembership,
	compileDeviceTextExpression,
	compileExpression,
	compileHeldComparison,
	compileReadingText,
	compileScalarTest,
	compileSelectionText,
	deviceNumbersEqual,
	deviceSelectionText,
	type ExpressionCompileContext,
	mixedCaseScalars,
	multiSelectComparisonText,
	orderedCaseNumber,
	rowEffects,
} from "./compileExpression";
import { compileRelationPath, restoredTypeRows } from "./compileRelationPath";
import {
	boundComparandValue,
	compileSearchIndexTexts,
	compileStoredText,
	compileTerm,
	type FormFieldBindingValue,
	isBlankComparand,
	nestedCaseAnchor,
	operandRow,
	recordQueryContextFor,
	reservedColumnFor,
	type TermCompileContext,
} from "./compileTerm";
import { compileCoreDayNumber } from "./coreDayNumber";
import {
	coreNumber,
	JAVA_TRIMMED_CHARACTERS,
	PLAIN_DECIMAL_PATTERN,
} from "./coreSortNumber";
import type { Database } from "./database";
import {
	indexedSearchDate,
	readsIndexedSearchDateSpelling,
	writtenIndexDateHasClockFraction,
} from "./searchIndexedDate";
import {
	indexedSearchKeyword,
	SEARCH_KEYWORD_MAX_UTF16,
} from "./searchIndexedKeyword";
import { indexedSearchNumber, searchNumberOrder } from "./searchIndexedNumber";
import {
	searchIndexedMetadata,
	searchIndexedPropertyMissing,
} from "./searchIndexedProperty";

/** Module-scoped expression builder. Same shape as the sibling compilers. */
const eb = expressionBuilder<Database, keyof Database>();

/**
 * The predicate compiler threads the term context and the enclosing
 * calculation's wait state through every nested compile call. The
 * relational quantifier arm swaps `anchorAlias` to the leaf alias
 * when recursing into an inner `where`.
 */
export type PredicateCompileContext = TermCompileContext &
	Pick<
		ExpressionCompileContext,
		| "rowEffects"
		| "remainingReplays"
		| "deferredWait"
		| "columnEvaluation"
		| "caseChildren"
	>;

/**
 * Ordering `ComparisonKind` → Postgres operator token. `eq` and `neq` are
 * not here: equality has its own atom (`compileEquality`) and `neq` is its
 * two-valued negation.
 */
const ORDERING_OPS: Record<
	Exclude<ComparisonKind, "eq" | "neq">,
	ComparisonOperator
> = {
	gt: ">",
	gte: ">=",
	lt: "<",
	lte: "<=",
};

const GEOPOINT_NUMBER_PATTERN = String.raw`-?(?:[0-9]{1,32}(?:\.[0-9]{0,32})?|\.[0-9]{1,32})`;
const GEOPOINT_METADATA_NUMBER_PATTERN = String.raw`[+-]?(?:[0-9]{1,32}(?:\.[0-9]{0,32})?|\.[0-9]{1,32})(?:[eE][+-]?[0-9]{1,3})?`;
const GEOPOINT_METADATA_PATTERN = `(?:${GEOPOINT_METADATA_NUMBER_PATTERN}|NaN)`;
const GEOPOINT_PROPERTY_PATTERN = `^${GEOPOINT_NUMBER_PATTERN} ${GEOPOINT_NUMBER_PATTERN}(?: ${GEOPOINT_METADATA_PATTERN} ${GEOPOINT_METADATA_PATTERN})?$`;
/** A center coordinate also takes Java's E-notation: a position `here()`
 *  reads is a location handler's `Double.toString` text, which spells a
 *  coordinate below 10^-3 as `5.0E-4`. */
const GEOPOINT_CENTER_NUMBER_PATTERN = `${GEOPOINT_NUMBER_PATTERN}(?:[eE][+-]?[0-9]{1,3})?`;
const GEOPOINT_CENTER_PATTERN = `^${GEOPOINT_CENTER_NUMBER_PATTERN} ${GEOPOINT_CENTER_NUMBER_PATTERN}(?: ${GEOPOINT_METADATA_PATTERN} ${GEOPOINT_METADATA_PATTERN})?$`;
const SQL_ASCII_WHITESPACE = "[ \t\n\u000b\f\r]";
const GEOPOINT_RAW_CENTER_PATTERN = `^(?:${SQL_ASCII_WHITESPACE}*${GEOPOINT_CENTER_NUMBER_PATTERN}${SQL_ASCII_WHITESPACE}+${GEOPOINT_CENTER_NUMBER_PATTERN}(?:${SQL_ASCII_WHITESPACE}+${GEOPOINT_METADATA_PATTERN}${SQL_ASCII_WHITESPACE}+${GEOPOINT_METADATA_PATTERN})?${SQL_ASCII_WHITESPACE}*|${SQL_ASCII_WHITESPACE}*${GEOPOINT_CENTER_NUMBER_PATTERN}${SQL_ASCII_WHITESPACE}*,${SQL_ASCII_WHITESPACE}*${GEOPOINT_CENTER_NUMBER_PATTERN}${SQL_ASCII_WHITESPACE}*)$`;

/**
 * A list's filter, evaluated per case as a device evaluates it: Core expands
 * the case nodeset with the filter as its predicate, so a list with no cases
 * evaluates none of it. Postgres runs a WHERE conjunct that reads no column of
 * the row once, before the first row (a one-time filter), and with it every
 * subquery the compiler builds for that conjunct, so a call there that fails
 * (`date('abc')`, whose date parser the compiler reads through a subquery)
 * failed a list with no cases even where the function is VOLATILE. Each
 * top-level conjunct that reads nothing of the listed case is evaluated inside
 * a subquery over the row instead. That subquery reads the row's ID in its own
 * WHERE: Postgres replaces a derived table's output that nothing reads with a
 * null (`remove_unused_subquery_outputs`), which would leave the subquery
 * reading no row and run it once, before the first row, after all. The derived
 * table's OFFSET keeps the test from being pushed into it, and its output
 * carries no NOT NULL constraint for the planner to decide the test with.
 * A conjunct that reads the row already runs
 * per row and keeps its form, and with it its index scans and semi-joins, as
 * does `match-all` and `match-none`. HQ's Search (`search`) runs the query as
 * a whole and fails it whatever the rows, so its filter compiles as written.
 */
export function compileListFilter(
	pred: DomainExpression,
	context: PredicateCompileContext,
): Expression<SqlBool> {
	if (context.reading === "search") return compilePredicate(pred, context);
	if (context.reading === "casedb" && !context.caseChildren)
		return withCaseChildren(pred, context, (row) =>
			compileListFilter(pred, row),
		);
	const ctx: PredicateCompileContext = {
		...context,
		operandPosition: "case-node-test",
	};
	const conjuncts = topLevelConjuncts(pred);
	const runsPerRow = conjuncts.map(
		(conjunct) =>
			conjunct.kind === "match-all" ||
			conjunct.kind === "match-none" ||
			readsListedCase(conjunct),
	);
	if (runsPerRow.every(Boolean)) return compilePredicate(pred, ctx);
	const scope = conditionScope(ctx);
	return combineConditions(
		pred,
		"and",
		scope,
		conjuncts.map((conjunct, index) => {
			const condition = compilePredicate(conjunct, scope);
			return runsPerRow[index]
				? condition
				: sql<SqlBool>`(select ${condition}
					from (select ${sql.ref(`${ctx.anchorAlias}.case_id`)} as id offset 0) as listed_case
					where listed_case.id is not null)`;
		}),
	);
}

function topLevelConjuncts(pred: DomainExpression): DomainExpression[] {
	const conjuncts: DomainExpression[] = [];
	function collect(node: DomainExpression) {
		if (node.kind === "and") {
			for (const clause of node.clauses) collect(clause);
		} else conjuncts.push(node);
	}
	collect(pred);
	return conjuncts;
}

/** Whether a condition reads the case it lists: a property of it or of a case
 *  related to it, its type or its index. A query of other cases (`cases`)
 *  reads the listed case only through a property marked `listedCase`. */
function readsListedCase(condition: DomainExpression): boolean {
	const queries: CheckPath[] = [];
	const inQuery = (path: CheckPath) =>
		queries.some(
			(query) =>
				query.length < path.length &&
				query.every((step, index) => path[index] === step),
		);
	let reads = false;
	walkExpression(condition, {
		visitExpression: (node, path) => {
			if (inQuery(path)) return;
			if (node.kind === "cases") queries.push(path);
			else if (
				node.kind === "exists" ||
				node.kind === "missing" ||
				(node.kind === "count" && isRelationPath(node.via)) ||
				countsRowChildren(node)
			)
				reads = true;
		},
		visitTerm: (term, path) => {
			if (term.kind === "prop" && (term.listedCase || !inQuery(path)))
				reads = true;
			else if (
				!inQuery(path) &&
				(term.kind === "case-row-type" || term.kind === "case-index")
			)
				reads = true;
		},
	});
	return reads;
}

/** Compile a `DomainExpression` to a Kysely `Expression<SqlBool>`. */
export function compilePredicate(
	pred: DomainExpression,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	if (ctx.reading === "casedb" && !ctx.caseChildren)
		return withCaseChildren(pred, ctx, (row) => compilePredicate(pred, row));
	const restoredThreshold = sameTypeRestoredThreshold(
		pred,
		ctx.currentCaseType,
	);
	// A candidate already witnesses its own type. The worker’s restore can
	// stop scanning once it finds a case past the threshold, independent of pagination.
	if (restoredThreshold === 0) return eb.lit(true) as Expression<SqlBool>;
	if (restoredThreshold !== undefined && ctx.currentCaseType !== undefined)
		return eb.exists(
			restoredTypeRows(ctx, ctx.currentCaseType)
				.select(eb.lit(1).as("present"))
				.offset(restoredThreshold)
				.limit(1),
		);
	if (pred.kind === "term") return compileBareRead(pred.term, ctx);
	// `boolean(...)` of one answer, the one call a record condition holds
	// (`typeChecker.ts::effectiveBooleanOfAnswer`): Core's `boolean` reads its
	// argument through `FunctionUtils.toBoolean`, as a bare read does.
	if (
		pred.kind === "call" &&
		pred.fn === "boolean" &&
		pred.args.length === 1 &&
		pred.args[0]?.kind === "term"
	)
		return compileBareRead(pred.args[0].term, ctx);
	if (!isConditionArm(pred)) {
		const context = expressionContextFor(ctx);
		if (
			ctx.reading !== "search" &&
			(canReturnNumericCaseText(pred, context, "comparison") ||
				mixedCaseScalars(pred, context))
		)
			return compileScalarTest(pred, context, "comparison");
		return compileExpression(pred, context) as Expression<SqlBool>;
	}
	const normalizedSubject = normalizeRelationEvaluationScopes(pred, {
		caseTypes: [...ctx.caseTypeSchemas.values()],
		...(ctx.currentCaseType === undefined
			? {}
			: { currentCaseType: ctx.currentCaseType }),
	});
	if (normalizedSubject !== pred) {
		return compilePredicate(normalizedSubject, ctx);
	}
	assertNoUnnormalizedRelationPropertyRefs(pred, ctx);
	switch (pred.kind) {
		case "match-all":
			// `eb.lit(true)` emits the SQL `true` keyword; binding
			// `true` as a parameter would inflate the parameter list
			// without expressivity gain.
			return eb.lit(true) as Expression<SqlBool>;
		case "match-none":
			return eb.lit(false) as Expression<SqlBool>;
		case "and":
		case "or": {
			const scope = conditionScope(ctx);
			return combineConditions(
				pred,
				pred.kind,
				scope,
				pred.clauses.map((clause) => compilePredicate(clause, scope)),
			);
		}
		case "not":
			return compileNot(pred, ctx);
		case "eq":
		case "neq":
		case "gt":
		case "gte":
		case "lt":
		case "lte":
			return compileComparison(pred, ctx);
		case "in":
			return compileIn(pred, conditionScope(ctx));
		case "between":
			return compileBetween(pred, conditionScope(ctx));
		case "multi-select-contains":
			return compileMultiSelectContains(pred, conditionScope(ctx));
		case "match":
			return compileMatch(pred, ctx);
		case "within-distance":
			return compileWithinDistance(pred, ctx);
		case "exists":
			return compileExistsOrMissing(pred, ctx, "exists");
		case "missing":
			return compileExistsOrMissing(pred, ctx, "missing");
		case "when-input-present":
			return compileWhenInputPresent(pred, ctx);
		case "is-blank":
			return compileAbsenceCheck(pred.left, ctx);
		case "matches-pattern":
			// The pattern is Java `Pattern` syntax and PostgreSQL's dialect is
			// not; Nova has one Pattern engine and it is not in the case store.
			// A Search must fold its device choices before reaching the store.
			throw new Error(
				compilerBugMessage({
					where: "compilePredicate",
					invariant: "a `matches-pattern` condition reached a server query",
					detail:
						"The device must evaluate every pattern before the case store reads the Search condition.",
				}),
			);
		default: {
			const _exhaustive: never = pred;
			throw new Error(
				unhandledKindMessage({
					where: "compilePredicate",
					family: "DomainExpression",
					received: (_exhaustive as { kind?: unknown })?.kind ?? _exhaustive,
					knownKinds: [
						"match-all",
						"match-none",
						"and",
						"or",
						"not",
						"eq",
						"neq",
						"gt",
						"gte",
						"lt",
						"lte",
						"in",
						"between",
						"multi-select-contains",
						"match",
						"within-distance",
						"exists",
						"missing",
						"when-input-present",
						"is-blank",
						"matches-pattern",
					],
				}),
			);
		}
	}
}

/**
 * A read standing as a condition, as Core reads it: `FunctionUtils.toBoolean`
 * over the value the read unpacks to (`XPathPathExpr.java::unpackValue`). A
 * yes or no is its own truth, a number is true when it is not zero, a date
 * is true, and text is true when it is not empty, so a stored `0` holds. A
 * blank is false whatever the node holds, and so is a question that is not
 * relevant, which unpacks to `''`.
 *
 * The record rule set admits a read here only where CommCare holds a yes or
 * no (`ruleSets.ts::recordPositionVerdict`): a form answer a condition
 * calculated, which Core holds as `BooleanData` whatever its bind
 * (`Recalculate.java::wrapData`). A form's own open and close conditions take
 * Core's coercions and admit any read. A bound value is decided here, before
 * the query runs: its truth follows what CommCare holds the answer as
 * (`TermCompileContext.formFieldHeld`, else its type), since the text `false`
 * is false for a yes or no and true for a typed answer. A generated case
 * update still holds the calculated value, while a casedb node holds text.
 */
function compileBareRead(
	term: Term,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	if (term.kind === "literal")
		return eb.lit(
			heldTruth(term.value, literalHeld(term.value), term),
		) as Expression<SqlBool>;
	if (term.kind === "form-node")
		return compileScalarTest(
			{ kind: "term", term },
			expressionContextFor(ctx),
			"comparison",
		);
	const bound = boundComparandValue(term, ctx);
	// A form answer with no binding is `compileTerm`'s missing-binding refusal.
	if (term.kind === "field" && bound === undefined) compileTerm(term, ctx);
	if (bound === undefined)
		return negateTwoValued(compileAbsenceCheck({ kind: "term", term }, ctx));
	const held: ScalarHeld =
		term.kind === "field"
			? (recordFieldHeld(term, ctx) ??
				typedHeld(ctx.formFieldTypes?.get(term.uuid)))
			: "string";
	return eb.lit(heldTruth(bound.value, held, term)) as Expression<SqlBool>;
}

/** What Core holds an answer of a type as: a number, a date, or text. */
function typedHeld(type: string | undefined): ScalarHeld {
	if (type === "int" || type === "decimal") return "number";
	if (type === "date" || type === "datetime") return "date";
	return "string";
}

function literalHeld(value: FormFieldBindingValue): ScalarHeld {
	if (typeof value === "number") return "number";
	if (typeof value === "boolean") return "boolean";
	return "string";
}

/** `FunctionUtils.toBoolean` of a value decided before the query runs, held
 *  as `held`. A yes or no's text is `true` or `false` as Preview's form
 *  writes it, or `1` or `0`, `BooleanData`'s own. */
function heldTruth(
	value: FormFieldBindingValue,
	held: ScalarHeld,
	term: Term,
): boolean {
	if (isBlankComparand(value)) return false;
	if (typeof value === "boolean") return value;
	if (Array.isArray(value)) return true;
	const text = value instanceof Date ? undefined : String(value);
	if (held === "date" || text === undefined) return true;
	if (held === "number") {
		const number =
			typeof value === "number" ? value : Number(javaTrimmed(text));
		return Math.abs(number) > 1e-12 && !Number.isNaN(number);
	}
	if (held === "boolean") {
		if (text === "true" || text === "1") return true;
		if (text === "false" || text === "0") return false;
		throw new Error(
			typeCheckerBypassMessage({
				where: "compilePredicate.compileBareRead",
				summary: `a yes or no read where a condition belongs is bound to text no yes or no spells`,
				expected: "`true`, `false`, `1`, `0` or a blank",
				received: `${JSON.stringify(text)} for a \`${term.kind}\` read`,
			}),
		);
	}
	return text.length > 0;
}

/**
 * Relation-valued property reads must have been converted to an explicit
 * one-row `exists(via, where: ...)` scope before SQL emission. Keeping this
 * defense at the compiler boundary prevents a future normalizer regression
 * from falling back to an arbitrary scalar subquery row or inventing
 * cross-product semantics that CommCare Core does not implement. A reached
 * ancestor read follows one saved index at each step and remains scalar.
 */
function assertNoUnnormalizedRelationPropertyRefs(
	pred: DomainExpression,
	ctx: PredicateCompileContext,
): void {
	let survivingProperty: PropertyRef | undefined;
	walkPropertyRefs(pred, (property) => {
		if (
			survivingProperty === undefined &&
			property.via !== undefined &&
			property.via.kind !== "self"
		) {
			if (
				ctx.reading === "casedb" &&
				property.readReached &&
				property.via.kind === "ancestor"
			)
				return;
			survivingProperty = property;
		}
	});
	if (survivingProperty === undefined) return;

	throw new Error(
		compilerBugMessage({
			where: "compilePredicate",
			invariant:
				"relation-valued PropertyRefs are normalized into explicit exists scopes before SQL emission",
			detail: `Property '${survivingProperty.property}' retained a '${survivingProperty.via?.kind}' relation path after normalizeRelationEvaluationScopes. Extend that pass instead of compiling the read as a scalar or cross-product.`,
		}),
	);
}

/**
 * Single-source dispatch for every `DomainExpression` operand slot
 * in the DomainExpression AST. Term-arm → `compileTerm`; non-term arm →
 * `compileExpression` with the thunk-wired callback so the
 * expression compiler's `if.cond` / `count.where` arms recurse
 * back through `compilePredicate`. The runtime callback is the
 * cycle break; neither compiler imports the other through a
 * value-position edge.
 */
function compileValueExprOperand(
	expr: DomainExpression,
	ctx: PredicateCompileContext,
): AliasableExpression<unknown> {
	if (expr.kind === "term") {
		return compileTerm(expr.term, ctx);
	}
	return compileExpression(expr, expressionContextFor(ctx));
}

/**
 * Lift a `PredicateCompileContext` into `ExpressionCompileContext`
 * by attaching the predicate-compiler callback. Named function
 * (not inlined) so the cycle-break wiring is visible at one
 * boundary site. Exported so external compile sites (the case
 * store's sort-expression compile) reuse the same lift.
 */
export function expressionContextFor(
	ctx: PredicateCompileContext,
): ExpressionCompileContext {
	const compilePredicateThunk: CompilePredicateThunk = (pred, exprCtx) => {
		// A column or trim guard can display NaN. Its conditions still use
		// Core's comparisons, where NaN never orders above a number.
		const { deviceCaseCalculation: _display, ...condition } = exprCtx;
		return compilePredicate(pred, condition);
	};
	return { ...ctx, compilePredicate: compilePredicateThunk };
}

// ---------------------------------------------------------------
// Logical operators — `and` / `or` / `not`
// ---------------------------------------------------------------

/** Nested conditions and coalesces share one summary per expression node.
 * A Search request runs on HQ. Its results run on the device. */
function conditionScope(ctx: PredicateCompileContext): PredicateCompileContext {
	return ctx.reading === "search" || ctx.rowEffects
		? ctx
		: { ...ctx, rowEffects: new Map() };
}

/** XPathBoolExpr.evalRaw stops at the first decisive operand. SQL AND/OR
 * can reorder operands or fold away a reached wait. CASE keeps the tests
 * in wire order, with a missing value false. A deferred wait marks the
 * row instead of throwing, so stop before the next test if it failed.
 * Keep ordinary clauses indexable, including those in a list's WHERE. */
function combineConditions(
	pred: DomainExpression,
	kind: "and" | "or",
	ctx: PredicateCompileContext,
	clauses: Expression<SqlBool>[],
): Expression<SqlBool> {
	const effects = ctx.rowEffects && rowEffects(pred, ctx.rowEffects);
	if (
		clauses.length < 2 ||
		ctx.reading === "search" ||
		// A calculated column can fail on an earlier argument even if a
		// later constant decides the answer. Core runs the tests in order.
		!(
			ctx.columnEvaluation ||
			effects?.waits ||
			effects?.mayFailClock ||
			(ctx.bindings.searchInputsNotLoaded && effects?.readsSearchInput)
		)
	)
		return kind === "and" ? eb.and(clauses) : eb.or(clauses);
	const tests = clauses.map((clause) =>
		kind === "and"
			? sql`when (${clause}) is not true then false`
			: sql`when (${clause}) then true`,
	);
	const between = ctx.deferredWait
		? sql` when ${ctx.deferredWait.failed} then false `
		: sql` `;
	return sql<SqlBool>`(case ${sql.join(tests, between)} else ${eb.lit(kind === "and")} end)`;
}

/**
 * `NOT coalesce(clause, false)`: a clause that is unknown for a row (it reads
 * a property the row lacks) is false, so its negation keeps the row, as both
 * CommCare readers do (file header). The builder layer collapses double
 * negation at construction (`lib/domain/expression/reduction.ts`); a
 * directly-constructed nested `not` is still correct.
 */
function compileNot(
	pred: Extract<DomainExpression, { kind: "not" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	return negateTwoValued(
		compilePredicate(pred.clause, negatedSearchBound(ctx)),
	);
}

function negatedSearchBound(
	ctx: PredicateCompileContext,
): PredicateCompileContext {
	return ctx.searchBound
		? {
				...ctx,
				searchBound: ctx.searchBound === "certain" ? "possible" : "certain",
			}
		: ctx;
}

/** The two-valued negation of a predicate: unknown reads as false first. */
function negateTwoValued(predicate: Expression<SqlBool>): Expression<SqlBool> {
	return eb.not(
		eb.fn.coalesce(predicate, eb.lit(false)) as Expression<SqlBool>,
	);
}

// ---------------------------------------------------------------
// Comparison — six operators
// ---------------------------------------------------------------

/**
 * The six comparisons. Relation normalization has already run (in
 * `compilePredicate`), so `neq` becomes the two-valued negation of the `=`
 * atom here, at the leaf, never as an AST rewrite before it. A literal
 * `null` is the blank comparand `''` (`constantComparand`).
 */
function compileComparison(
	pred: Extract<DomainExpression, { kind: ComparisonKind }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	if (pred.heldCoreComparison && ctx.reading !== "search") {
		const match = compileHeldComparison(
			pred.left,
			pred.kind === "eq" || pred.kind === "neq" ? "=" : ORDERING_OPS[pred.kind],
			pred.right,
			expressionContextFor(ctx),
		);
		return pred.kind === "neq" ? negateTwoValued(match) : match;
	}
	if (pred.kind === "eq")
		return compileEquality(pred.left, pred.right, ctx, pred.searchMatch);
	if (pred.kind === "neq")
		return negateTwoValued(
			compileEquality(
				pred.left,
				pred.right,
				negatedSearchBound(ctx),
				pred.searchMatch,
			),
		);
	if (pred.right.kind === "value-list" && pred.right.nativeJson === "scalar")
		return compileSearchJsonRange(
			pred.left,
			ORDERING_OPS[pred.kind],
			pred.right,
			ctx,
		);
	if (pred.left.kind === "value-list" && pred.left.nativeJson === "scalar")
		return compileSearchJsonRange(
			pred.right,
			ORDERING_OPS[
				{ gt: "lt", gte: "lte", lt: "gt", lte: "gte" }[
					pred.kind
				] as typeof pred.kind
			],
			pred.left,
			ctx,
		);
	return compileOrderedComparison(
		pred.left,
		ORDERING_OPS[pred.kind],
		pred.right,
		ctx,
	);
}

/**
 * The `=` atom, as a device answers it:
 *
 * - a comparand decided before the query runs that is blank (`''`, or a
 *   bound value that is blank) makes the comparison the absence check of the
 *   other operand, whatever its type: both sides unpack to `''` on a device,
 *   and HQ's `case_property_query` reads `= ''` as "not set or empty"
 *   (`es/case_search.py::case_property_missing`);
 * - two operands read per row that both read as device text are also equal
 *   when both are blank, as `'' = ''` is on a device, where SQL's `NULL = NULL`
 *   is unknown. Numbers and temporal values are not: a device compares a
 *   blank number as `NaN`, and the instant lowering reads a blank as no
 *   instant, neither of which equals itself. Each operand is compiled and
 *   evaluated once for both;
 * - otherwise the typed comparison, bare, so its expression index applies.
 */
function compileEquality(
	left: DomainExpression,
	right: DomainExpression,
	ctx: PredicateCompileContext,
	searchMatch?: "keyword",
): Expression<SqlBool> {
	if (right.kind === "value-list")
		return compileValueListEquality(left, right, ctx);
	if (left.kind === "value-list")
		return compileValueListEquality(right, left, ctx);
	const device = compileDeviceComparison(
		left,
		"=",
		right,
		expressionContextFor(ctx),
	);
	if (device !== undefined) return device;
	if (ctx.reading !== "search") {
		for (const [property, value] of [
			[left, right],
			[right, left],
		] as const) {
			if (
				value.kind !== "term" ||
				value.term.kind !== "literal" ||
				typeof value.term.value !== "string"
			)
				continue;
			const leaf = numericDeviceCaseLeaf(property, ctx);
			if (leaf)
				return eb(
					eb.fn.coalesce(compileStoredText(leaf, ctx), eb.val("")),
					"=",
					eb.val(value.term.value),
				);
		}
	}
	if (ctx.reading !== "search") {
		const context = expressionContextFor(ctx);
		if (
			canReturnNumericCaseText(left, context, "comparison") ||
			canReturnNumericCaseText(right, context, "comparison") ||
			(ctx.reading === "casedb" &&
				(readsRestoredCaseCount(left) || readsRestoredCaseCount(right)))
		) {
			// The untyped blank prints as ''. A Boolean operand therefore
			// compares with false, even when its submitted spelling is "0".
			const operand = (value: DomainExpression) =>
				value.kind === "term" &&
				value.term.kind === "literal" &&
				value.term.value === null
					? ("text" as const)
					: scalarDataType(typeOf(value, recordQueryContextFor(ctx))?.data);
			const supported = (type: ReturnType<typeof operand>) =>
				type === "int" ||
				type === "decimal" ||
				type === "boolean" ||
				type === "text" ||
				type === "single_select" ||
				type === "multi_select";
			if (supported(operand(left)) && supported(operand(right))) {
				return caseScalarEquality(
					compileCaseScalar(left, context),
					compileCaseScalar(right, context),
					context,
				);
			}
		}
	}
	const indexedEquality =
		ctx.reading === "search"
			? searchIndexedComparison(
					true,
					left,
					scalarDataType(typeOf(left, recordQueryContextFor(ctx))?.data),
					right,
					scalarDataType(typeOf(right, recordQueryContextFor(ctx))?.data),
				)
			: undefined;
	const coerced =
		indexedEquality === undefined && searchMatch !== "keyword"
			? coercedEqualityOf(left, right, ctx)
			: undefined;
	if (coerced?.kind === "integer-text")
		return compileEquality(coerced.number, coerced.literal, ctx);
	if (coerced?.kind === "text-number")
		return compileTextAsNumberEquality(coerced.text, coerced.number, ctx);
	// A missing choice answer is the empty string. Compile the other
	// operand as choice text too, before the generic blank shortcut can
	// read a quoted choice code as JSON or a Boolean.
	if (ctx.reading !== "search") {
		const context = expressionContextFor(ctx);
		if (
			canReturnMultiSelect(left, context) ||
			canReturnMultiSelect(right, context)
		)
			return eb(
				deviceSelectionText(left, context),
				"=",
				deviceSelectionText(right, context),
			);
	}
	const leftConstant = constantComparand(left, ctx);
	const rightConstant = constantComparand(right, ctx);
	if (rightConstant?.blank) return compileAbsenceCheck(left, ctx);
	if (leftConstant?.blank) return compileAbsenceCheck(right, ctx);
	if (ctx.reading === "search" && searchMatch === "keyword")
		return compileOrderedComparison(left, "=", right, ctx, searchMatch);
	if (ctx.reading === "casedb") {
		const leftText = lexicalDeviceCaseLeaf(left, ctx);
		const rightText = lexicalDeviceCaseLeaf(right, ctx);
		if (leftText && rightText) {
			// Typed declarations do not change the text of a restored leaf.
			const text = (leaf: PropertyRef) =>
				eb.fn.coalesce(compileStoredText(leaf, ctx), eb.val(""));
			return eb(text(leftText), "=", text(rightText));
		}
		const a = numericDeviceCaseLeaf(left, ctx);
		const b = numericDeviceCaseLeaf(right, ctx);
		const other = a ? right : b ? left : undefined;
		if (other !== undefined && !readsAsDeviceText(other, ctx)) {
			const sqlCtx = expressionContextFor(ctx);
			return deviceNumbersEqual(
				compileExpression(left, sqlCtx),
				compileExpression(right, sqlCtx),
			);
		}
	}
	if (
		leftConstant !== undefined ||
		rightConstant !== undefined ||
		!readsAsDeviceText(left, ctx) ||
		!readsAsDeviceText(right, ctx)
	)
		return compileOrderedComparison(left, "=", right, ctx);
	return compileSharingOperands(
		[left, right],
		[
			(armCtx) => compileOrderedComparison(left, "=", right, armCtx),
			(armCtx) =>
				eb.and([
					compileAbsenceCheck(left, armCtx),
					compileAbsenceCheck(right, armCtx),
				]),
		],
		(arms) => eb.or(arms),
		ctx,
	);
}

/**
 * `combine` over `arms`, each operand they all read compiled and evaluated
 * once (`bindOnce.ts::SharedOperandScope`). A term is not shared: it reads a
 * column, a stored property bare where its expression index applies, or a
 * value decided before the query runs.
 */
function compileSharingOperands(
	operands: readonly DomainExpression[],
	arms: readonly ((ctx: PredicateCompileContext) => Expression<SqlBool>)[],
	combine: (arms: Expression<SqlBool>[]) => Expression<SqlBool>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const plain = () => combine(arms.map((arm) => arm(ctx)));
	let shared = [...new Set(operands)].filter(
		(operand) =>
			operand.kind !== "term" &&
			sharingScope(ctx.sharedOperands, operand) === undefined,
	);
	if (shared.length === 0 || arms.length < 2) return plain();
	let depth = 0;
	for (let at = ctx.sharedOperands; at !== undefined; at = at.parent)
		depth += 1;
	for (let pass = 0; pass < 2 && shared.length > 0; pass++) {
		const scope: SharedOperandScope = {
			parent: ctx.sharedOperands,
			aliases: new Map(
				shared.map((operand, index) => [
					operand,
					`shared_operand_${depth}_${index}`,
				]),
			),
			row: operandRow(ctx),
			elsewhere: new Set(),
			arm: 0,
			reads: new Map(),
		};
		const armCtx = { ...ctx, sharedOperands: scope };
		const compiled = arms.map((arm, index) => {
			scope.arm = index;
			return arm(armCtx);
		});
		const values = shared.map((operand) =>
			sharedOperandValue(scope, operand, arms.length),
		);
		if (values.every((value) => value !== undefined))
			return shared.reduceRight<Expression<SqlBool>>(
				(body, operand, index) =>
					bindOnce(
						scope.aliases.get(operand) as string,
						values[index] as AliasableExpression<unknown>,
						() => sql<SqlBool>`${body}`,
					),
				combine(compiled),
			);
		shared = shared.filter((_, index) => values[index] !== undefined);
	}
	return plain();
}

/** Excludes values the wire lowers to a day or an instant. */
function lexicalDeviceCaseLeaf(
	expr: DomainExpression,
	ctx: PredicateCompileContext,
): PropertyRef | undefined {
	if (expr.kind !== "term" || expr.term.kind !== "prop") return;
	const leaf = expr.term;
	if (SYSTEM_DATETIME_CASE_PROPERTIES.has(leaf.property)) return;
	const type = scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data);
	return type === "datetime" ? undefined : leaf;
}

function numericDeviceCaseLeaf(
	expr: DomainExpression,
	ctx: PredicateCompileContext,
) {
	if (expr.kind !== "term" || expr.term.kind !== "prop") return;
	const type = scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data);
	if (type === "int" || type === "decimal") return expr.term;
}

/**
 * An equality of two types CommCare still compares as its author means
 * (`ruleSets.ts::coercedEquality`, which the checker admits by): a whole
 * number opposite the text of one, compared as the two numbers, with the
 * literal read as the number it spells; or text opposite a number literal,
 * the text read as Core reads it as a number.
 */
function coercedEqualityOf(
	left: DomainExpression,
	right: DomainExpression,
	ctx: PredicateCompileContext,
):
	| {
			readonly kind: "integer-text";
			readonly number: DomainExpression;
			readonly literal: DomainExpression;
	  }
	| {
			readonly kind: "text-number";
			readonly text: DomainExpression;
			readonly number: number;
	  }
	| undefined {
	const literalOf = (expr: DomainExpression) =>
		expr.kind === "term" && expr.term.kind === "literal"
			? expr.term
			: undefined;
	const operand = (expr: DomainExpression): EqualityOperand | undefined => {
		const type = scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data);
		if (type === undefined) return undefined;
		const literal = literalOf(expr);
		return literal === undefined ? { type } : { type, literal };
	};
	const a = operand(left);
	const b = operand(right);
	if (a === undefined || b === undefined || typesCompatible(a.type, b.type))
		return undefined;
	const kind = coercedEquality(a, b);
	if (kind === undefined) return undefined;
	for (const [one, other] of [
		[left, right],
		[right, left],
	] as const) {
		const literal = literalOf(other);
		if (kind === "integer-text" && typeof literal?.value === "string") {
			const number = canonicalIntegerText(literal.value);
			if (number !== undefined)
				return {
					kind,
					number: one,
					literal: { kind: "term", term: { kind: "literal", value: number } },
				};
		}
		if (kind === "text-number" && typeof literal?.value === "number")
			return { kind, text: one, number: literal.value };
	}
	return undefined;
}

/**
 * Text compared by `=` with a number, as `XPathEqExpr.testEquality` compares
 * them: the text read through `FunctionUtils.toNumeric`, then equal where the
 * two numbers lie within `1e-12`. `toNumeric` trims the text as Java's `trim`
 * does (every character up to U+0020), reads it as no number where any
 * character is not a digit, `-` or `.`, and otherwise parses it with
 * `Double.parseDouble`: digits with an optional leading minus and one point
 * (`PLAIN_DECIMAL_PATTERN`), held as the nearest `double`, the float8 Postgres
 * reads. Text of those characters `parseDouble` refuses falls back to
 * `toDate`: three whole numbers `year-month-day` that name a day
 * (`DateUtils.parseDateAndStore`, Java's `split` dropping trailing empty
 * pieces), read as that day's number (`DateUtils.daysSinceEpoch`). Such text
 * equals the number exactly where the number is the day number of that same
 * day, which is where the day `date(n)` gives under this reading
 * (`coreDayNumber.ts::compileCoreDayNumber`) has those fields. Anything else
 * is no number and equals nothing, so a missing value never equals one and
 * `!=` keeps it.
 *
 * Where it parts from Core: a number past `1e308` is Infinity there and no
 * number here, and a value below `1e-300` is zero here, neither of which can
 * change a comparison within `1e-12` of a finite literal; a date before
 * 1582-10-15, which Java counts in the Julian calendar and Postgres in the
 * Gregorian; and, in Web Apps, the day number in a zone twelve or more hours
 * from UTC, where Formplayer counts from UTC's 1970 and a device from its
 * own.
 */
function compileTextAsNumberEquality(
	text: DomainExpression,
	number: number,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	// The text and, where it spells a decimal, its number are each read once
	// (`bindOnce`): the number only behind the shape that makes it one.
	const context = expressionContextFor(ctx);
	const trimmed = eb.fn<string>("btrim", [
		eb.cast<string>(
			multiSelectComparisonText(text, context) ??
				compileDeviceTextExpression(text, context),
			"text",
		),
		eb.val(JAVA_TRIMMED_CHARACTERS),
	]);
	const numeric = (read: AliasableExpression<unknown>) =>
		eb(
			eb.fn("abs", [
				eb(
					eb
						.case()
						.when(eb(eb.fn("abs", [read]), ">=", eb.val(1e308)))
						.then(eb.cast(eb.val(null), "float8"))
						.when(eb(eb.fn("abs", [read]), "<", eb.val(1e-300)))
						.then(eb.cast(eb.val(0), "float8"))
						.else(eb.cast(read, "float8"))
						.end(),
					"-",
					eb.cast(eb.val(number), "float8"),
				),
			]),
			"<",
			eb.val(1e-12),
		);
	const day =
		Number.isInteger(number) && number >= -2147483648 && number <= 2147483647
			? number
			: undefined;
	return bindOnce("number_text", trimmed, (text) => {
		let comparison = eb
			.case()
			.when(eb(text, "~", eb.val(PLAIN_DECIMAL_PATTERN)))
			.then(bindOnce("number_read", eb.cast(text, "numeric"), numeric));
		if (day !== undefined)
			comparison = comparison
				.when(eb(text, "~", eb.val(DAY_TEXT_PATTERN)))
				.then(dayTextEquals(text, day, ctx));
		return comparison.else(eb.lit(false)).end();
	}) as Expression<SqlBool>;
}

/** Whether `year-month-day` text names the day whose number is `day`: each
 *  piece a Java `int`, and the three the fields of the date `date(day)`
 *  gives under the reading. */
function dayTextEquals(
	text: AliasableExpression<unknown>,
	day: number,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const date = compileCoreDayNumber(
		eb.val(day),
		ctx.reading,
		ctx.bindings.viewerTimeZone,
	);
	const piece = (index: number) =>
		eb.cast(eb.fn("split_part", [text, eb.val("-"), eb.lit(index)]), "numeric");
	const field = (name: "year" | "month" | "day") =>
		eb.fn("date_part", [eb.val(name), date]);
	return eb.and([
		eb(piece(1), "<=", eb.val(2147483647)),
		eb(piece(2), "<=", eb.val(2147483647)),
		eb(piece(3), "<=", eb.val(2147483647)),
		eb(piece(1), "=", field("year")),
		eb(piece(2), "=", field("month")),
		eb(piece(3), "=", field("day")),
	]);
}

/** Java's `String.trim` removes every character up to U+0020 at both ends;
 *  Postgres text holds no U+0000. */

function javaTrimmed(text: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && text.charCodeAt(start) <= 0x20) start += 1;
	while (end > start && text.charCodeAt(end - 1) <= 0x20) end -= 1;
	return text.slice(start, end);
}

/** Three whole numbers joined by `-`, then any `-` Java's `split` drops. */
const DAY_TEXT_PATTERN = "^[0-9]+-[0-9]+-[0-9]+-*$";

/**
 * `p = unwrap-list(...)`, HQ's exact any-of: `terms` on the property's
 * stored text (`corehq/apps/es/case_search.py::exact_case_property_text_query`
 * with a list, `corehq/apps/es/filters.py::term`), or on a system property's
 * field (`corehq/apps/case_search/xpath_functions/comparison.py::_create_system_query`).
 * So each item is compared as text with the text the case holds, exactly:
 * `'Red'` is not a stored `'red'`, and `'2026-2-1'` is not a stored
 * `'2026-02-01'`, which is the text a device writes for a date and the text
 * Nova stores for it.
 *
 * The list may include the empty string. An explicitly empty stored leaf
 * matches that term. A missing leaf yields SQL NULL and its negation is
 * handled as HQ's two-valued NOT(terms) by the surrounding predicate.
 */
/** HQ orders an ordinary key using the decoded value. A JSON null
 * leaves the numeric range unbounded; a boolean is converted to zero or one. */
function compileSearchJsonRange(
	anchor: DomainExpression,
	operator: ComparisonOperator,
	scalar: Extract<DomainExpression, { kind: "value-list" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const item = scalar.items[0];
	const leaf =
		anchor.kind === "term" &&
		(anchor.term.kind === "prop" || anchor.term.kind === "case-row-type")
			? anchor.term
			: undefined;
	const field = leaf?.kind === "prop" ? leaf.property : "case_type";
	const invalid = () =>
		new CaseSearchUnavailableError({ kind: "query-value-invalid", field });
	if (!leaf || !item || item.kind !== "term" || item.term.kind !== "literal")
		throw invalid();
	const { term } = item;
	if (term.searchJsonData) throw invalid();
	if (
		leaf.kind === "prop" &&
		!leaf.searchStoredKey &&
		SYSTEM_DATETIME_CASE_PROPERTIES.has(field)
	) {
		if (typeof term.value !== "string" || term.searchJsonNumber)
			throw invalid();
		return compileOrderedComparison(anchor, operator, item, ctx);
	}
	if (term.value === null) {
		const entries =
			leaf.kind === "prop"
				? compileSearchIndexTexts(leaf, ctx)
				: [compileStoredText(leaf, ctx)];
		return eb.or(
			entries.map(
				(entry) =>
					sql<boolean>`${indexedSearchNumber(entry).order} is not null`,
			),
		);
	}
	const value =
		term.searchJsonNumber && typeof term.value === "string"
			? term.value === "-0"
				? 0
				: Number(term.value)
			: typeof term.value === "boolean"
				? Number(term.value)
				: term.value;
	if (typeof value === "number" && !Number.isFinite(value)) throw invalid();
	return compileOrderedComparison(
		anchor,
		operator,
		{
			kind: "term",
			term: { kind: "literal", value },
		},
		ctx,
	);
}

function compileValueListEquality(
	anchor: DomainExpression,
	list: Extract<DomainExpression, { kind: "value-list" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	if (
		anchor.kind !== "term" ||
		(anchor.term.kind !== "prop" && anchor.term.kind !== "case-row-type")
	)
		throw new Error(
			compilerBugMessage({
				where: "compilePredicate.compileValueListEquality",
				invariant: `a list of values was compared with a \`${anchor.kind === "term" ? anchor.term.kind : anchor.kind}\``,
				detail:
					"CSQL representability admits a list only opposite a case property or the case type (`representability.ts::admitsValueList`).",
			}),
		);
	const texts = new Set<string>();
	const metadata =
		anchor.term.kind === "case-row-type" ||
		(!anchor.term.searchStoredKey &&
			searchesTopLevelCaseKeyword(anchor.term.property));
	const status =
		anchor.term.kind === "prop" &&
		!anchor.term.searchStoredKey &&
		anchor.term.property === "status";
	if (
		list.nativeJson === "scalar" &&
		anchor.term.kind === "prop" &&
		!anchor.term.searchStoredKey &&
		SYSTEM_DATETIME_CASE_PROPERTIES.has(anchor.term.property)
	) {
		const [item] = list.items;
		if (
			item?.kind !== "term" ||
			item.term.kind !== "literal" ||
			typeof item.term.value !== "string" ||
			item.term.searchJsonNumber ||
			item.term.searchJsonData
		)
			throw new CaseSearchUnavailableError({
				kind: "query-value-invalid",
				field: anchor.term.property,
			});
		return compileOrderedComparison(anchor, "=", item, ctx);
	}
	const stored = compileStoredText(anchor.term, ctx);
	const readings =
		!metadata &&
		anchor.term.kind === "prop" &&
		ctx.reading === "search" &&
		(anchor.term.searchNameAlias ||
			searchIndexedMetadata(anchor.term.property) !== undefined)
			? compileSearchIndexTexts(anchor.term, ctx)
			: [stored];
	const invalid = () =>
		new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field: anchor.term.kind === "prop" ? anchor.term.property : "case_type",
		});
	if (metadata && list.nativeJson === "array" && list.items.length === 0) {
		if (status) throw invalid();
		return blankText(stored);
	}
	if (status && list.nativeJson !== "scalar")
		return eb(stored, "=", eb.val("open"));
	for (const item of list.items) {
		const term =
			item.kind === "term" && item.term.kind === "literal"
				? item.term
				: undefined;
		const value = decidedListItem(item, ctx);
		const json =
			term?.searchJsonData && typeof term.value === "string"
				? parseSearchJson(term.value)
				: term?.searchJsonNumber && typeof term.value === "string"
					? ({ kind: "number", token: term.value } as const)
					: typeof value === "object" && value !== null
						? undefined
						: list.nativeJson && typeof value === "number"
							? ({ kind: "number", token: JSON.stringify(value) } as const)
							: value;
		if (json === undefined)
			throw new Error(
				compilerBugMessage({
					where: "compilePredicate.compileValueListEquality",
					invariant: `a \`${item.kind}\` list item reached a server query undecided`,
					detail:
						"A list of values reaches Postgres only in a CSQL slot, whose fold makes every item a literal first.",
				}),
			);
		if (list.nativeJson === "scalar") {
			if (
				metadata &&
				!(typeof json === "number" ? json : searchJsonTruthy(json))
			) {
				if (status) throw invalid();
				return blankText(stored);
			}
			if (status)
				return eb(stored, "=", eb.val(json === "closed" ? "closed" : "open"));
			if (!metadata && json === "")
				return searchIndexedPropertyMissing(readings);
		}
		const terms =
			!list.nativeJson || typeof json === "number"
				? [listItemText(value ?? null)]
				: list.nativeJson === "scalar" &&
						term?.searchJsonData &&
						typeof json === "object"
					? [searchJsonTermObject(json)]
					: searchJsonTerms(json);
		if (!terms || terms.some((text) => text === undefined)) throw invalid();
		for (const text of terms)
			if (
				text !== undefined &&
				!text.includes("\0") &&
				(metadata || text.length <= SEARCH_KEYWORD_MAX_UTF16)
			)
				texts.add(needsEncodedSearchText(text) ? text.toWellFormed() : text);
	}
	if (!texts.size) return eb.lit(false) as Expression<SqlBool>;
	return eb.or(readings.map((reading) => eb(reading, "in", [...texts])));
}

/**
 * One list item's text as the device sends it: a number in the form the
 * emitter prints it (`formatNumeric`), a literal `null` the blank, as every
 * reader prints it.
 */
function scalarSearchKeywordNumber(value: number): string {
	return Number.isInteger(value)
		? formatNumeric(value)
		: openJdk17DoubleToString(value);
}

function listItemText(value: FormFieldBindingValue): string | undefined {
	if (value === null) return "";
	if (typeof value === "number") return formatNumeric(value);
	if (typeof value === "string") return value;
	if (typeof value === "boolean") return String(value);
	return undefined;
}

/** A list item's value when it is decided before the query runs. */
function decidedListItem(
	item: DomainExpression,
	ctx: PredicateCompileContext,
): FormFieldBindingValue | undefined {
	if (item.kind !== "term") return undefined;
	if (item.term.kind === "literal")
		return item.term.serverNumber && typeof item.term.value === "string"
			? serverNumberKeyword(item.term.value)
			: item.term.value;
	if (item.term.kind === "case-type") return item.term.caseType;
	return boundComparandValue(item.term, ctx)?.value;
}

/** Exact case headers use the top-level HQ field. Zero is a missing-value
 * query when the server parsed it as a number. A quoted zero is a keyword. */
function compileMetadataKeywordEquality(
	property: string,
	right: DomainExpression,
	stored: AliasableExpression<unknown>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	if (property === "status" && decodedSearchDoubleIsNonFinite(right))
		return eb(stored, "=", eb.val("open"));
	const decided = decidedListItem(right, ctx);
	const numericToken =
		right.kind === "term" &&
		right.term.kind === "literal" &&
		right.term.serverNumber === true;
	if (decided !== undefined) {
		if (
			decided === null ||
			decided === "" ||
			decided === 0 ||
			(numericToken && Number(decided) === 0)
		)
			return blankText(stored);
		const text =
			property === "status"
				? decided === "closed"
					? "closed"
					: "open"
				: typeof decided === "number"
					? scalarSearchKeywordNumber(decided)
					: (listItemText(decided) ?? "");
		return eb(stored, "=", eb.val(text));
	}
	const bound = compileExpression(right, {
		...expressionContextFor(ctx),
		searchValueField: property,
	});
	const type = scalarDataType(typeOf(right, recordQueryContextFor(ctx))?.data);
	const exact = (value: AliasableExpression<unknown>) => {
		const text = searchKeywordValue(value, right, type);
		return property === "status"
			? eb(
					stored,
					"=",
					eb
						.case()
						.when(eb(text, "=", eb.val("closed")))
						.then(eb.val("closed"))
						.else(eb.val("open"))
						.end(),
				)
			: eb(stored, "=", text);
	};
	if (type !== "int" && type !== "decimal") return exact(bound);
	// A number is read once (`readOnce`): every path tests it for zero first.
	return readOnce("keyword_number", bound, (number) =>
		eb
			.case()
			.when(eb(number, "=", eb.val(0)))
			.then(blankText(stored))
			.else(exact(number))
			.end(),
	) as Expression<SqlBool>;
}

/** The result text HQ passes to Elasticsearch from its native value function. */
function searchKeywordValue(
	bound: AliasableExpression<unknown>,
	source: DomainExpression,
	type: string | undefined,
): AliasableExpression<string> {
	if (type === "date")
		return sql<string>`ltrim(to_char((${bound})::date, 'YYYY-MM-DD'), '0')`;
	if (type === "datetime")
		return sql<string>`(select to_char(utc, 'YYYY-MM-DD"T"HH24:MI:SS') ||
			case when utc = date_trunc('second', utc) then '' else to_char(utc, '.US') end ||
			'+00:00' from (select timezone('UTC', (${bound})::timestamptz) as utc offset 0) native_datetime)`;
	if (source.kind === "double")
		return sql<string>`public.nova_device_decimal_text((${bound})::float8)`;
	return sql<string>`(${bound})::text`;
}

/**
 * An ordering, typed. A comparand decided before the query runs that is
 * blank orders nothing: a device reads `''` as `NaN`, which no number is
 * above or below, and a blank bound text cast to a typed operand would fail
 * the query. The casedb reading's viewer-midnight promotion applies when a
 * system date meets a datetime (`compileComparisonValues`).
 */
function compileOrderedComparison(
	left: DomainExpression,
	operator: ComparisonOperator,
	right: DomainExpression,
	ctx: PredicateCompileContext,
	searchMatch?: "keyword",
): Expression<SqlBool> {
	if (operator !== "=") {
		const device = compileDeviceComparison(
			left,
			operator,
			right,
			expressionContextFor(ctx),
		);
		if (device !== undefined) return device;
	}
	if (
		ctx.reading === "search" &&
		left.kind === "count" &&
		left.via.kind === "subcase" &&
		(operator === ">" ||
			operator === ">=" ||
			operator === "<" ||
			operator === "<=")
	) {
		const count = compileValueExprOperand(left, ctx);
		// HQ normalizes to a strict greater-than bucket and its complement.
		// That bucket is built only from parents present in the matching children.
		const minimum = operator === ">=" || operator === "<" ? 1 : 0;
		const compare = (threshold: AliasableExpression<unknown>) =>
			eb(
				count,
				operator,
				sql`case
			when ${threshold} is null then null
			else greatest(${threshold}, ${sql.lit(minimum)})
			end`,
			) as Expression<SqlBool>;
		// The comparison always reads the threshold: a computed one is read
		// once for its null test and its bucket. A term stays inline.
		const threshold = compileValueExprOperand(right, ctx);
		return right.kind === "term"
			? compare(threshold)
			: (readOnce(
					"count_threshold",
					threshold,
					compare,
				) as Expression<SqlBool>);
	}
	if (
		ctx.reading === "search" &&
		left.kind === "term" &&
		(left.term.kind === "prop" || left.term.kind === "case-row-type")
	) {
		const property =
			left.term.kind === "prop" ? left.term.property : "case_type";
		const typing = recordQueryContextFor(ctx);
		const leftType = scalarDataType(typeOf(left, typing)?.data);
		const rightType = scalarDataType(typeOf(right, typing)?.data);
		let mode =
			searchMatch === "keyword"
				? "exact-text"
				: searchIndexedComparison(
						operator === "=",
						left,
						leftType,
						right,
						rightType,
					);
		if (
			operator !== "=" &&
			decidedListItem(right, ctx) !== undefined &&
			constantComparand(right, ctx)?.blank &&
			(right.kind !== "term" || right.term.kind !== "literal")
		)
			return eb.lit(false) as Expression<SqlBool>;
		if (mode === "runtime") {
			const concrete = decidedListItem(right, ctx);
			mode =
				typeof concrete === "string"
					? searchIndexedValueKind(concrete)
					: undefined;
			if (!mode)
				throw new CaseSearchUnavailableError({
					kind: "query-value-invalid",
					field: property,
				});
		}
		if (!mode && operator !== "=" && searchesIndexedPropertyRange(property))
			throw new CaseSearchUnavailableError({
				kind: "query-value-invalid",
				field: property,
			});
		if (mode) {
			const stored = compileStoredText(left.term, ctx);
			const nested =
				left.term.kind === "prop" &&
				(left.term.property === "case_name" ||
					left.term.property === "external_id")
					? compileStoredText(
							{
								...left.term,
								property: left.term.searchNameAlias
									? "name"
									: left.term.property,
								searchStoredKey: true,
							},
							ctx,
						)
					: undefined;
			const raw = mode === "exact-text" ? indexedSearchKeyword(stored) : stored;
			if (mode === "metadata-text")
				return compileMetadataKeywordEquality(property, right, stored, ctx);
			if (
				mode === "exact-text" &&
				right.kind === "term" &&
				right.term.kind === "literal" &&
				right.term.serverNumber &&
				typeof right.term.value === "string"
			)
				return eb(raw, operator, eb.val(serverNumberKeyword(right.term.value)));
			const exactValue =
				mode === "exact-text" ? decidedListItem(right, ctx) : undefined;
			if (typeof exactValue === "number") {
				// Elasticsearch matches the integer's plain text or the
				// double's JVM string against the keyword field.
				return eb(raw, operator, eb.val(scalarSearchKeywordNumber(exactValue)));
			}
			if (mode === "exact-text" && typeof exactValue === "string")
				return eb(raw, operator, eb.val(exactValue));
			// Under a search bound a number comparison reads the value only in
			// the `else` of `case when <uncertain>`, so a row whose stored text
			// is uncertain never computes it. An operand shared around the arms
			// (`compileSharingOperands`) would be computed for that row as
			// well, so there the value compiles outside every sharing scope: no
			// arm reads it through one, and it is not bound. No predicate
			// reaches this with a shared operand today (an `=` takes no number
			// mode, and `between` shares its left side, here a property term,
			// which is never shared); this keeps the rule true if one does.
			const guarded = ctx.searchBound !== undefined && mode === "number";
			const bound = compileExpression(right, {
				...expressionContextFor(
					guarded ? { ...ctx, sharedOperands: undefined } : ctx,
				),
				searchValueField: property,
			});
			if (mode === "exact-text")
				return eb(raw, operator, searchKeywordValue(bound, right, rightType));
			if (mode === "number") {
				const concrete = decidedListItem(right, ctx);
				const number =
					typeof concrete === "string"
						? searchIndexedNumericValue(concrete)
						: typeof concrete === "number"
							? concrete
							: undefined;
				const boundOrder =
					number === undefined
						? searchNumberOrder(sql<number>`(${bound})::double precision`)
						: searchNumberOrder(eb.val(number), eb.val(Object.is(number, -0)));
				const matches = (value: AliasableExpression<unknown>) => {
					const indexed = indexedSearchNumber(value);
					const compare = eb(indexed.order, operator, boundOrder);
					return ctx.searchBound
						? sql<boolean>`case when ${indexed.uncertain} then ${ctx.searchBound === "possible"} else ${compare} end`
						: compare;
				};
				return nested === undefined
					? matches(raw)
					: eb.or([matches(raw), matches(nested)]);
			}
			const concrete = decidedListItem(right, ctx);
			const temporal =
				typeof concrete === "string"
					? searchIndexedTemporalValue(concrete)
					: undefined;
			const instant =
				mode === "date"
					? temporal?.kind === "date"
						? sql<Date>`timezone('UTC', (${temporal.value})::date::timestamp)`
						: sql<Date>`timezone('UTC', (${bound})::date::timestamp)`
					: sql<Date>`(${bound})::timestamptz`;
			const compareTo = (value: AliasableExpression<unknown>) => {
				const millis =
					temporal?.kind === "datetime"
						? eb.val(
								temporal.epochSecond * 1000 +
									Math.floor(temporal.microsecond / 1000),
							)
						: sql<number>`extract(epoch from date_trunc('milliseconds', ${value})) * 1000`;
				// Elasticsearch fills missing time parts for > and <=.
				const upper =
					mode === "date"
						? sql<number>`${millis} + 86399999`
						: temporal?.kind === "datetime"
							? sql<number>`${millis} + ${temporal.fillsSecond ? 999 : 0}::bigint`
							: sql<number>`case when ${value} = date_trunc('second', ${value})
								then ${millis} + 999 else ${millis} end`;
				// Nova emits a closed range for native instant equality.
				const matchesDate = (indexed: AliasableExpression<unknown>) =>
					operator === "="
						? eb.and([eb(indexed, ">=", millis), eb(indexed, "<=", upper)])
						: eb(
								indexed,
								operator,
								operator === ">" || operator === "<=" ? upper : millis,
							);
				return nested === undefined
					? matchesDate(indexedSearchDate(raw))
					: eb.or([
							matchesDate(indexedSearchDate(raw)),
							matchesDate(indexedSearchDate(nested)),
						]);
			};
			// Every test reads the instant, through its first millisecond or
			// its last: a computed one is read once for all of them. A value
			// decided before the query runs stays inline.
			return temporal === undefined && right.kind !== "term"
				? (readOnce(
						"search_instant",
						instant,
						compareTo,
					) as Expression<SqlBool>)
				: compareTo(instant);
		}
	}
	if (
		ctx.reading === "search" &&
		left.kind === "term" &&
		left.term.kind === "prop" &&
		SYSTEM_DATETIME_CASE_PROPERTIES.has(left.term.property)
	) {
		const field = left.term.property;
		const type = scalarDataType(
			typeOf(right, recordQueryContextFor(ctx))?.data,
		);
		const bound = decidedListItem(right, ctx);
		const parsed =
			type === "text" && typeof bound === "string"
				? searchIndexedTemporalValue(bound, operator !== "=")
				: undefined;
		if (type === "text" && parsed === undefined)
			throw new CaseSearchUnavailableError({
				kind: "query-value-invalid",
				field,
			});
		if (parsed?.kind === "datetime") {
			const instant = compileExpression(left, expressionContextFor(ctx));
			const indexed = sql<number>`extract(epoch from date_trunc('milliseconds', (${instant})::timestamptz)) * 1000`;
			// For equality HQ passes the written text to the index. For
			// ordering HQ parses the bound before constructing the range.
			if (operator === "=" && typeof bound === "string") {
				if (!readsIndexedSearchDateSpelling(bound))
					throw new CaseSearchUnavailableError({
						kind: "query-value-invalid",
						field,
					});
				const millis = indexedSearchDate(eb.val(bound));
				if (writtenIndexDateHasClockFraction(bound))
					return eb(indexed, "=", millis);
				return eb.and([
					eb(indexed, ">=", millis),
					eb(indexed, "<=", sql<number>`${millis} + 999`),
				]);
			}
			const start =
				parsed.epochSecond * 1000 + Math.floor(parsed.microsecond / 1000);
			const hasUpperRound = operator === ">" || operator === "<=";
			return eb(
				indexed,
				operator,
				start + (hasUpperRound && parsed.fillsSecond ? 999 : 0),
			);
		}
		if (type === "date" || parsed?.kind === "date") {
			const zone = ctx.bindings.projectTimeZone;
			if (!zone)
				throw new CaseSearchUnavailableError({
					kind: "project-zone-unavailable",
				});
			const sqlCtx = expressionContextFor(ctx);
			const instant = sql<Date>`date_trunc('milliseconds', (${compileExpression(left, sqlCtx)})::timestamptz)`;
			const day =
				parsed?.kind === "date"
					? eb.val(parsed.value)
					: compileExpression(right, sqlCtx);
			const nextDay = operator === ">" || operator === "<=";
			const midnight = sql<Date>`timezone(${zone}, ((${day})::date + ${nextDay ? 1 : 0}::integer)::timestamp)`;
			const sameDay = (start: AliasableExpression<unknown>) =>
				eb.and([
					eb(instant, ">=", sql<Date>`${start}`),
					eb(instant, "<", sql<Date>`${start} + interval '24 hours'`),
				]);
			// Both bounds read the day; the first always runs, so a computed
			// day is read once for the two. A term stays inline.
			return operator === "="
				? parsed?.kind === "date" || right.kind === "term"
					? sameDay(midnight)
					: (readOnce("system_day", midnight, sameDay) as Expression<SqlBool>)
				: eb(
						instant,
						operator,
						nextDay
							? sql<Date>`${midnight} + interval '999 milliseconds'`
							: midnight,
					);
		}
	}
	if (operator !== "=") {
		for (const operand of [left, right])
			if (constantComparand(operand, ctx)?.blank)
				return eb.lit(false) as Expression<SqlBool>;
	}
	if (operator !== "=" && ctx.reading !== "search") {
		const context = expressionContextFor(ctx);
		const usesScalar = (value: DomainExpression) =>
			canReturnNumericCaseText(value, context, "comparison");
		if (usesScalar(left) || usesScalar(right)) {
			const operand = (value: DomainExpression) =>
				usesScalar(value) || !isNumberOperand(value, ctx)
					? orderedCaseNumber(value, context)
					: orderedDeviceNumber(compileExpression(value, context));
			return eb(operand(left), operator, operand(right));
		}
	}
	const [a, b] = compileComparisonValues(
		[left, right],
		expressionContextFor(ctx),
	);
	// Two numbers a device compares are equal within Core's tolerance
	// (`deviceNumbersEqual`); its arithmetic is binary64, so an exact test
	// would part `3 * 0.07` from `0.21`.
	if (
		ctx.reading !== "search" &&
		isNumberOperand(left, ctx) &&
		isNumberOperand(right, ctx)
	)
		return operator === "="
			? deviceNumbersEqual(a, b)
			: eb(orderedDeviceNumber(a), operator, orderedDeviceNumber(b));
	return eb(a, operator, b);
}

// Calculations retain NaN for printing and coalesce. Only at the comparison
// does it become unordered. Postgres otherwise places it above even Infinity.
function orderedDeviceNumber(value: Expression<unknown>) {
	return sql<number>`nullif((${value})::float8, 'NaN'::float8)`;
}

function isNumberOperand(
	expr: DomainExpression,
	ctx: PredicateCompileContext,
): boolean {
	const type = scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data);
	return type === "int" || type === "decimal";
}

/**
 * A comparand decided before the query runs (a literal, a bound term, or
 * `here()`'s bound position, `''` before a fix), and whether it is blank.
 * A literal `null` is blank: every reader prints it as `''`
 * (`lib/commcare/xpath/wire/fromExpression.ts::wireLiteral` for the device,
 * `lib/commcare/csql/emitter.ts` for a CSQL search), so `p = null`
 * is the absence check a device and HQ make of `p = ''`.
 */
function constantComparand(
	expr: DomainExpression,
	ctx: PredicateCompileContext,
): { readonly blank: boolean } | undefined {
	if (expr.kind === "here")
		return { blank: (ctx.bindings.viewerLocation ?? "") === "" };
	if (expr.kind !== "term") return undefined;
	if (expr.term.kind === "literal")
		return { blank: expr.term.value === "" || expr.term.value === null };
	const bound = boundComparandValue(expr.term, ctx);
	return bound === undefined
		? undefined
		: { blank: isBlankComparand(bound.value) };
}

/**
 * Whether a device reads this operand as a string when it compares it: a
 * case property it holds as text (any authored type but the temporal ones,
 * which the instant lowering reads), or a computed value whose type is text.
 * A computed number or a boolean is compared as one.
 */
function readsAsDeviceText(
	expr: DomainExpression,
	ctx: PredicateCompileContext,
): boolean {
	const type = scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data);
	if (type === "date" || type === "datetime") return false;
	if (type === "time") return ctx.reading === "casedb";
	if (expr.kind === "term" && expr.term.kind === "prop") return true;
	return type !== "int" && type !== "decimal" && type !== "boolean";
}

/**
 * `combine` over `arms`, each of which reads `left`, as the wire prints it:
 * once in each arm (`fromExpression.ts`, the `in` and `between` arms). Where
 * `left` draws (`caseRowDraws.ts`: `random()`, `uuid()`), a device draws again
 * in each arm, so each arm compiles a draw of its own; otherwise `left` is
 * compiled and evaluated once for all of them (`compileSharingOperands`).
 */
function compileArmsReadingLeft(
	left: DomainExpression,
	arms: readonly ((ctx: PredicateCompileContext) => Expression<SqlBool>)[],
	combine: (arms: Expression<SqlBool>[]) => Expression<SqlBool>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const draws = ctx.rowEffects
		? rowEffects(left, ctx.rowEffects).draws
		: drawsPerCaseRowCheck(left);
	return draws
		? combine(arms.map((arm) => arm(ctx)))
		: compileSharingOperands([left], arms, combine, ctx);
}

/**
 * `in` compiles as an OR of scalar equalities, the left side read as the
 * wire prints it (`compileArmsReadingLeft`). A relation-valued left side has
 * already become `exists(via, where: in(prop(self), ...))`, so every equality
 * here evaluates against one related row at a time.
 */
function compileIn(
	pred: Extract<DomainExpression, { kind: "in" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const instant = compileDeviceInstantMembership(
		pred,
		expressionContextFor(ctx),
	);
	if (instant !== undefined) return instant;
	return compileArmsReadingLeft(
		pred.left,
		pred.values.map(
			(value) => (armCtx: PredicateCompileContext) =>
				compileEquality(pred.left, { kind: "term", term: value }, armCtx),
		),
		(arms) => combineConditions(pred, "or", ctx, arms),
		ctx,
	);
}

/**
 * `between` covers three live cases: both bounds, lower-only,
 * upper-only. The schema's `.refine` rejects the both-absent form
 * at parse. Inclusivity flags drive `>=`/`>` and `<=`/`<` via
 * standard interval notation.
 */
function compileBetween(
	pred: Extract<DomainExpression, { kind: "between" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const lowerOp: ComparisonOperator = pred.lowerInclusive ? ">=" : ">";
	const upperOp: ComparisonOperator = pred.upperInclusive ? "<=" : "<";

	if (pred.lower !== undefined && pred.upper !== undefined) {
		// Relation normalization deliberately splits related two-bound ranges into
		// two independently quantified comparisons before this scalar helper runs.
		const { lower, upper } = pred;
		return compileArmsReadingLeft(
			pred.left,
			[
				(armCtx) => compileOrderedComparison(pred.left, lowerOp, lower, armCtx),
				(armCtx) => compileOrderedComparison(pred.left, upperOp, upper, armCtx),
			],
			(arms) => combineConditions(pred, "and", ctx, arms),
			ctx,
		);
	}
	if (pred.lower !== undefined) {
		return compileOrderedComparison(pred.left, lowerOp, pred.lower, ctx);
	}
	if (pred.upper !== undefined) {
		return compileOrderedComparison(pred.left, upperOp, pred.upper, ctx);
	}
	// Schema's `.refine(...)` rejects this shape at parse; the
	// runtime branch defends against a directly-constructed bypass.
	throw new Error(
		compilerBugMessage({
			where: "compilePredicate.compileBetween",
			invariant:
				"`between` predicate has neither `lower` nor `upper` bound, but at least one is required",
			detail:
				"`predicateSchema.between`'s `.refine(...)` is supposed to reject this shape at parse time. Reaching this throw means the AST was constructed without going through `predicateSchema.parse(...)`, or was mutated after parse to drop both bounds. Use the typed `between(...)` builder, or restore at least one bound on the predicate.",
		}),
	);
}

/**
 * `multi-select-contains`. A device reading (`casedb`, and `results`, a
 * device over HQ's search results instance) tests each value as Core's
 * `selected(P, v)` does (`XPathSelectedFunc.multiSelected`): a
 * space-delimited substring of the text the case holds, a blank value
 * holding where that text is blank. HQ's case search (`search`) matches
 * indexed words, and a blank value matches a missing property
 * (`case_property_query`); a selection it does not read from a property
 * tests JSONB key existence, per Postgres docs § 9.16.1: `?|`
 * (any-key-exists) for `quantifier: "any"`, `?&` (all-keys-exist) for
 * `quantifier: "all"`.
 *
 * Core accepts a single choice from another question as the token. HQ's
 * search binding resolves runtime tokens before compiling its index query.
 */
function compileMultiSelectContains(
	pred: Extract<DomainExpression, { kind: "multi-select-contains" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	if (ctx.reading !== "search") return compileDeviceSelection(pred, ctx);
	const stringValues = pred.values.map((v) => {
		if (v.kind !== "literal")
			throw new Error(
				compilerBugMessage({
					where: "compilePredicate.compileMultiSelectContains",
					invariant:
						"a `multi-select-contains` with a runtime value reached a server query",
					detail:
						"A CSQL slot resolves runtime selections to literal search tokens before compilation.",
				}),
			);
		return v.serverNumber && typeof v.value === "string"
			? serverNumberKeyword(v.value)
			: (listItemText(v.value) ?? "");
	});

	if (pred.property.kind === "prop") {
		const entries = compileSearchIndexTexts(pred.property, ctx);
		const hits = stringValues.map((query) => {
			if (query === "") return searchIndexedPropertyMissing(entries);
			const wanted = indexTokens(sql.val(query));
			return eb.or(
				entries.map((entry) => {
					const stored = indexTokens(
						sql<string>`coalesce((${entry})::text, '')`,
					);
					return pred.searchGrouped
						? sql<boolean>`cardinality(${wanted}) > 0 AND ${stored} @> ${wanted}`
						: sql<boolean>`${stored} && ${wanted}`;
				}),
			);
		});
		return pred.quantifier === "all" ? eb.and(hits) : eb.or(hits);
	}
	const left = compileValueExprOperand(pred.property, ctx);
	return eb(left, quantifierToOperator(pred.quantifier), eb.val(stringValues));
}

function compileDeviceSelection(
	pred: Extract<DomainExpression, { kind: "multi-select-contains" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const tokens = pred.values.map((v) => {
		if (v.kind === "choice")
			throw new Error(
				compilerBugMessage({
					where: "compilePredicate.compileDeviceSelection",
					invariant: "an unresolved choice reached a device selection",
					detail:
						"Bind the chosen option to its saved value before compiling the selection.",
				}),
			);
		if (v.kind !== "literal")
			return compileSelectionText(v, expressionContextFor(ctx));
		// wireLiteral prints Booleans in quotes. A number stays a number
		// even when it carries a text type, and XPathSelectedFunc rejects it.
		if (typeof v.value === "number")
			throw new Error(
				typeCheckerBypassMessage({
					where: "compilePredicate.compileDeviceSelection",
					summary: "Core requires string-typed token literals",
					expected: "a token printed as text",
					received: `a numeric token (${v.value})`,
					hint: "Use a quoted choice value in a device selection.",
				}),
			);
		return eb.val(String(v.value ?? ""));
	});
	// Core tests space-delimited substrings, including when a former Text
	// property or a calculated selection supplied the lexical value, over
	// a restored case and over a search result alike.
	const matchesOne = (
		text: AliasableExpression<unknown>,
		option: Expression<unknown>,
	) =>
		sql<boolean>`strpos(
		' ' || coalesce(${text}, '') || ' ',
		' ' || btrim(coalesce(${option}, ''), ${JAVA_TRIMMED_CHARACTERS}) || ' '
	) > 0`;
	const combine = (matches: Expression<SqlBool>[]) =>
		combineConditions(
			pred,
			pred.quantifier === "all" ? "and" : "or",
			ctx,
			matches,
		);
	const matchesIn =
		(options: readonly Expression<unknown>[]) =>
		(text: AliasableExpression<unknown>) =>
			combine(options.map((option) => matchesOne(text, option)));
	if (pred.property.kind === "prop")
		return matchesIn(tokens)(compileStoredText(pred.property, ctx));

	// Bind a calculated answer once. A selection that draws random() or
	// uuid() must draw again for every selected() call Core reaches.
	const calculated = pred.property;
	const selectionMatches = (options: readonly Expression<unknown>[]) =>
		bindOnce(
			"selection_text",
			compileSelectionText(calculated, expressionContextFor(ctx)),
			matchesIn(options),
		) as Expression<SqlBool>;
	const draws = ctx.rowEffects
		? rowEffects(calculated, ctx.rowEffects).draws
		: drawsPerCaseRowCheck(calculated);
	if (draws) return combine(tokens.map((option) => selectionMatches([option])));
	return selectionMatches(tokens);
}

/** `MultiSelectQuantifier` → JSONB containment operator. */
function quantifierToOperator(
	quantifier: MultiSelectQuantifier,
): ComparisonOperator {
	switch (quantifier) {
		case "any":
			return "?|";
		case "all":
			return "?&";
		default: {
			const _exhaustive: never = quantifier;
			throw new Error(
				unhandledKindMessage({
					where: "compilePredicate.quantifierToOperator",
					family: "MultiSelectQuantifier",
					received: _exhaustive,
					knownKinds: ["any", "all"],
				}),
			);
		}
	}
}

/**
 * Per-`MatchMode` dispatch. `fuzzy` and `phonetic` mirror what
 * CommCare HQ's Elasticsearch case-search does so preview search
 * behaves the same as the exported app. Both work on TOKENS, where
 * a token list = the text lowercased and split on runs of non-
 * alphanumeric characters (an approximation of ES's standard
 * analyzer — close enough for Latin-script names and the property
 * values preview deals with).
 *
 * - `starts-with` → `starts_with(prop::text, value)` (case-sensitive
 *   to match CCHQ's `case_property_starts_with` index path).
 * - `fuzzy` → a row matches when EITHER: (a) some property token is
 *   within ES "AUTO" edit distance of the whole lowercased query
 *   string and shares its first two characters (the term-level
 *   fuzzy query, prefix_length=2), OR (b) some query token exactly
 *   equals some property token (the non-fuzzy analyzed match ORed
 *   in to boost exact hits). Example: "smith" matches "Smyth"
 *   (one edit, shared "sm" prefix) via (a); "felipe kan" matches
 *   "Felipe Khan" via (b)'s shared exact "felipe" token, while
 *   "kan" alone matches neither (no shared exact token, and its
 *   "ka" prefix differs from "khan"'s "kh").
 * - `phonetic` → a row matches when some query token and some
 *   property token share a Soundex code. Per-token (not whole-
 *   string) so "bob" matches "bob smith". Example: "smith" matches
 *   "Smyth" (both Soundex S530).
 * - `fuzzy-date` → digit-permutation `IN (...)` matching CCHQ's
 *   `query_functions.py::date_permutations`.
 */
function compileMatch(
	pred: Extract<DomainExpression, { kind: "match" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const invalidJsonArgument = () =>
		new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field:
				pred.property.kind === "prop"
					? pred.property.property
					: "Search condition",
		});
	if (ctx.reading === "search" && pred.value.kind === "value-list") {
		const item = pred.value.items[0];
		if (
			pred.value.nativeJson !== "scalar" ||
			item?.kind !== "term" ||
			item.term.kind !== "literal" ||
			item.term.value === null ||
			(pred.mode === "fuzzy-date" &&
				(typeof item.term.value !== "string" || item.term.searchJsonNumber))
		)
			throw invalidJsonArgument();
		pred = { ...pred, value: item };
	}
	// A calculated property is one reading; a stored one is read per index
	// text in a search.
	const matchText = (value: DomainExpression) => {
		const context = expressionContextFor(ctx);
		if (
			ctx.reading !== "search" &&
			canReturnNumericCaseText(value, context, "text")
		)
			return eb.cast<string>(compileReadingText(value, context), "text");
		return eb.cast<string>(compileValueExprOperand(value, ctx), "text");
	};
	const calculated =
		pred.property.kind === "prop" ? undefined : matchText(pred.property);
	const storedReadings =
		pred.property.kind !== "prop"
			? undefined
			: ctx.reading === "search"
				? compileSearchIndexTexts(pred.property, ctx).map((value) =>
						eb.cast<string>(value, "text"),
					)
				: [compilePropertyAsText(pred.property, ctx)];

	// `checkMatch` admits the full DomainExpression family: authored search can
	// normalize a prefix with `concat`, choose one with `if`, or read the
	// authenticated session. Route the whole value through the shared operand
	// dispatcher so SQL has the same admission surface as the domain and wire
	// compilers. `::text` then lifts whatever type the expression resolved to into the
	// text domain `starts_with`, the tokenizer (`lower` /
	// `regexp_split_to_array`), and fuzzystrmatch all expect.
	const fixed =
		ctx.reading === "search" &&
		pred.value.kind === "term" &&
		pred.value.term.kind === "literal"
			? pred.value.term
			: undefined;
	const numberToken =
		typeof fixed?.value === "number"
			? formatNumeric(fixed.value)
			: (fixed?.serverNumber || fixed?.searchJsonNumber) &&
					typeof fixed.value === "string"
				? fixed.value
				: undefined;
	const keywordNumber =
		numberToken === undefined
			? undefined
			: fixed?.searchJsonNumber
				? searchJsonNumberKeyword(numberToken)
				: serverNumberKeyword(numberToken);
	const numberText =
		numberToken === undefined
			? undefined
			: pred.mode === "phonetic" || !/[.eE]/.test(numberToken)
				? keywordNumber
				: pythonDoubleText(Number(numberToken));
	if (
		fixed?.searchJsonData ||
		(fixed?.searchJsonNumber && keywordNumber === undefined)
	)
		throw invalidJsonArgument();
	const doubleOperand =
		pred.mode === "fuzzy" &&
		ctx.reading === "search" &&
		pred.value.kind === "double"
			? compileValueExprOperand(pred.value, ctx)
			: undefined;
	// A fuzzy match of a number reads it in the value and in each reading's
	// exact test, and the value is always read first: it is read once. The
	// count of the Project's terms within reach reads the value as written,
	// so that for a value that reads no row it runs once per query.
	const writtenValue =
		doubleOperand === undefined
			? undefined
			: sql<string>`public.nova_hq_python_double((${doubleOperand})::float8)`;
	const compileOver = (
		nativeDouble: AliasableExpression<unknown> | undefined,
	): Expression<SqlBool> => {
		const valueSql =
			nativeDouble !== undefined
				? sql<string>`public.nova_hq_python_double((${nativeDouble})::float8)`
				: numberText !== undefined
					? eb.val(numberText)
					: ctx.reading === "search" &&
							(pred.mode === "fuzzy" || pred.mode === "fuzzy-date")
						? searchKeywordValue(
								compileValueExprOperand(pred.value, ctx),
								pred.value,
								scalarDataType(
									typeOf(pred.value, recordQueryContextFor(ctx))?.data,
								),
							)
						: matchText(pred.value);

		// A prefix, similar or computed fuzzy date match reads the value in each
		// reading's test, and a search's similar match tests it first; every mode
		// reads a calculated property. Each is read once (`readOnce`), in the
		// order the inline form evaluates them: a similar or fuzzy date match
		// reads the value first, a prefix or phonetic match the property.
		const compileWith = (
			valueRead: AliasableExpression<string>,
			readings: readonly AliasableExpression<string>[],
			asked: Expression<unknown> = askedWords,
		): Expression<SqlBool> => {
			const matches = (
				propRead: AliasableExpression<string>,
			): Expression<SqlBool> => {
				switch (pred.mode) {
					case "starts-with":
						// `starts_with(string, prefix)` returns boolean directly
						// without LIKE-meta-character escaping concerns. A device
						// reads an absent property and a blank value as `''`
						// (`XPathStartsWithFunc.java::evalBody` over
						// `FunctionUtils.toString`), so a blank prefix matches every
						// case, one that lacks the property included.
						return ctx.reading === "search"
							? sql<boolean>`coalesce(starts_with(${indexedSearchKeyword(propRead)}, ${valueRead}), false)`
							: sql<SqlBool>`starts_with(coalesce(${propRead}, ''), coalesce(${valueRead}, ''))`;
					case "fuzzy": {
						const exactNeedle =
							nativeDouble !== undefined
								? sql<string>`public.nova_device_decimal_text((${nativeDouble})::float8)`
								: keywordNumber === undefined
									? valueRead
									: eb.val(keywordNumber);
						const matched = certifiedFuzzyMatch(
							propRead,
							valueRead,
							ctx,
							exactNeedle,
							writtenValue ?? valueSql,
						);
						return sql<boolean>`coalesce(${matched}, ${ctx.searchBound === "possible"})`;
					}
					case "phonetic":
						return sql<boolean>`${phoneticWords(propRead)} && ${asked}`;
					case "fuzzy-date":
						// Keep the literal fast path: it validates the authoring-time value and
						// binds only the surviving permutations. Dynamic expressions use the
						// SQL lowering below, where the same 16 candidates are constructed and
						// calendar-validated per request.
						if (
							pred.value.kind === "term" &&
							pred.value.term.kind === "literal" &&
							typeof pred.value.term.value === "string"
						) {
							return compileLiteralFuzzyDate(
								propRead,
								pred.value.term.value,
								ctx.reading === "search",
								pred.property.kind === "prop"
									? pred.property.property
									: "Search condition",
							);
						}
						return compileDynamicFuzzyDate(
							propRead,
							valueRead,
							ctx.reading === "search",
						);
					default: {
						const _exhaustive: never = pred.mode;
						throw new Error(
							unhandledKindMessage({
								where: "compilePredicate.compileMatch",
								family: "MatchMode",
								received: _exhaustive,
								knownKinds: ["fuzzy", "phonetic", "fuzzy-date", "starts-with"],
							}),
						);
					}
				}
			};
			const hit = eb.or(readings.map(matches));
			if (ctx.reading === "search" && pred.mode === "fuzzy")
				return sql<boolean>`case when ${valueRead} = ''
					then ${searchIndexedPropertyMissing(readings)} else ${hit} end`;
			return hit;
		};
		// A phonetic match reads the value only through its words. Every
		// reading's test reads them, the first always: words of a value read
		// from the row are computed once for all of the readings, and the words
		// of a value decided before the query runs once per query.
		const askedWords = phoneticWords(valueSql);
		const unboundValue =
			pred.mode === "phonetic" ||
			(pred.mode === "fuzzy-date" &&
				pred.value.kind === "term" &&
				pred.value.term.kind === "literal" &&
				typeof pred.value.term.value === "string");
		const withValue = (
			body: (value: AliasableExpression<string>) => Expression<SqlBool>,
		): Expression<SqlBool> =>
			unboundValue
				? body(valueSql)
				: readOnce("match_value", valueSql, (bound) =>
						body(bound as AliasableExpression<string>),
					);
		const withReadings = (
			body: (
				readings: readonly AliasableExpression<string>[],
			) => Expression<SqlBool>,
		): Expression<SqlBool> =>
			calculated === undefined
				? body(storedReadings ?? [])
				: readOnce("match_property", calculated, (bound) =>
						body([bound as AliasableExpression<string>]),
					);
		return pred.mode === "fuzzy" || pred.mode === "fuzzy-date"
			? withValue((value) =>
					withReadings((readings) => compileWith(value, readings)),
				)
			: withReadings((readings) =>
					pred.mode === "phonetic" &&
					readings.length > 1 &&
					pred.value.kind !== "term"
						? readOnce("asked_words", askedWords, (asked) =>
								compileWith(valueSql, readings, asked),
							)
						: withValue((value) => compileWith(value, readings)),
				);
	};
	return doubleOperand === undefined
		? compileOver(undefined)
		: (readOnce(
				"match_double",
				doubleOperand,
				compileOver,
			) as Expression<SqlBool>);
}

/**
 * Read a property as text for `match` mode dispatch. Every match
 * mode reads as text — even for non-text `data_type` ("starts with
 * these characters" is text semantics regardless of the declared
 * type). `compileTerm` handles the JSONB-vs-scalar dispatch and
 * via routing.
 */
function compilePropertyAsText(
	property: PropertyRef,
	ctx: PredicateCompileContext,
): AliasableExpression<string> {
	return eb.cast<string>(compileTerm(property, ctx), "text");
}

/** HQ's phonetic analyzer segments words with Lucene's standard tokenizer.
 * It lowers and replaces each word with the Commons Codec Soundex result,
 * preserving the direct word when the encoder cannot encode it. */
function phoneticWords(text: AliasableExpression<string>) {
	return sql<string[]>`array(
		select nova_hq_phonetic_word(${searchIndexLowercase(sql.ref("word"))})
		from nova_hq_standard_words(${text}) as words(word)
	)`;
}

/**
 * `fuzzy-date` match — emit `prop IN (perm1, ...)` over the
 * digit-permutation set. Mirrors CCHQ's
 * `corehq/apps/case_search/xpath_functions/query_functions.py::date_permutations`.
 * Throws on inputs that don't parse as `YYYY-MM-DD` so an empty
 * permutation set never produces `<prop> IN ()` (a Postgres syntax
 * error).
 */
function compileLiteralFuzzyDate(
	propRead: AliasableExpression<unknown>,
	value: string,
	indexed: boolean,
	field: string,
): Expression<SqlBool> {
	const permutations = generateDatePermutations(value);
	if (permutations.length === 0)
		throw new CaseSearchUnavailableError({
			kind: "fuzzy-date-invalid",
			field,
		});
	return indexed
		? sql<boolean>`${indexTokens(propRead)} && (${sql.val(permutations)}::text[] || ${indexTokens(sql.val(value))})`
		: eb(
				propRead,
				"in",
				permutations.map((p) => eb.val(p)),
			);
}

/**
 * Runtime `fuzzy-date` lowering for computed/input/session values. CCHQ's
 * `date_permutations` builds sixteen strings by swapping month/day digits and
 * the last two year digits, then drops candidates that do not parse as a
 * strict `%Y-%m-%d` calendar date. This is that same algorithm expressed as
 * SQL, so a valid non-literal DomainExpression never reaches a compiler-only
 * literal guard.
 *
 * The outer source value and every generated candidate are calendar-gated.
 * That matters for candidates such as `2024-31-01`: including the raw string
 * in the OR would let malformed stored text match even though HQ filters it
 * out. `isValidDynamicIsoDate` uses nested CASE arms before integer casts, so
 * an arbitrary computed string resolves to false rather than a Postgres cast
 * error.
 */
function compileDynamicFuzzyDate(
	propRead: AliasableExpression<unknown>,
	valueRead: AliasableExpression<string>,
	indexed: boolean,
): Expression<SqlBool> {
	const needle = sql.ref<string>("source.needle");
	const words = sql.ref<string[]>("source.words");
	const candidate = sql.ref<string>("variants.day");
	return sql<boolean>`exists (
		with source as materialized (
			select (${valueRead})::text as needle,
				${indexed ? indexTokens(propRead) : sql`array[(${propRead})::text]`} as words
		)
		select 1 from source
		where ${isValidDynamicIsoDate(needle)} and (
			${indexed ? sql`${words} && ${indexTokens(needle)} or` : sql``}
			exists (
				select 1 from (
					select split_part(${needle}, '-', 1) as year,
						split_part(${needle}, '-', 2) as month,
						split_part(${needle}, '-', 3) as day
				) as date_parts
				cross join lateral (values
					(date_parts.year),
					(left(date_parts.year, 2) || reverse(right(date_parts.year, 2)))
				) as years(year)
				cross join lateral (values (date_parts.month), (reverse(date_parts.month))) as months(month)
				cross join lateral (values (date_parts.day), (reverse(date_parts.day))) as days(day)
				cross join lateral (values
					(years.year || '-' || months.month || '-' || days.day),
					(years.year || '-' || days.day || '-' || months.month)
				) as variants(day)
				where ${isValidDynamicIsoDate(candidate)} and ${candidate} = any(${words})
			)
		)
	)`;
}

/** Strict Gregorian `%Y-%m-%d` check without a throwing `to_date` cast. */
function isValidDynamicIsoDate(
	value: AliasableExpression<string>,
): Expression<SqlBool> {
	const year = sql<number>`translate(split_part(${value}, '-', 1), ${hqDecimalCharacters}, ${hqDecimalAscii})::integer`;
	const month = sql<number>`split_part(${value}, '-', 2)::integer`;
	const day = sql<number>`translate(split_part(${value}, '-', 3), ${hqDecimalCharacters}, ${hqDecimalAscii})::integer`;
	const daysInMonth = sql<number>`case
		when ${month} in (1, 3, 5, 7, 8, 10, 12) then 31
		when ${month} in (4, 6, 9, 11) then 30
		when ${month} = 2 then case
			when (${year} % 400 = 0 or (${year} % 4 = 0 and ${year} % 100 != 0)) then 29
			else 28
		end
		else 0
	end`;

	return sql<SqlBool>`case
		when ${value} ~ ${SEARCH_DATE_TEXT_PATTERN} then
			case
				when ${year} between 1 and 9999 and ${month} between 1 and 12 and ${day} >= 1
					then ${day} <= ${daysInMonth}
				else false
			end
		else false
	end`;
}

/**
 * `within-distance` against a geopoint property. The wire form is
 * `"latitude longitude altitude accuracy"` (CCHQ — see
 * `GEOPOINT_PATTERN`); the property reads as text, lat/lon parse
 * via `split_part`, and the predicate builds two `geography`
 * points to feed `ST_DWithin`.
 *
 * `geography` (NOT `geometry`) interprets coordinates as lat/lon
 * on the WGS-84 ellipsoid; `geometry` would treat them as planar
 * units and produce wrong distances at non-equatorial latitudes.
 * `ST_GeogFromText('POINT(<lon> <lat>)')` is the WKT order
 * (opposite of the stored wire shape), so the `split_part` calls
 * below feed `(lon, lat)` to the WKT builder.
 *
 * Distance unit converts to meters at compile time via
 * the domain's shared conversion; `ST_DWithin` takes meters directly.
 *
 * `pred.center` is a `DomainExpression` — `compileValueExprOperand`
 * dispatches term-arm vs expression-arm so a literal, search-input
 * ref, or computed expression all flow into the same downstream
 * split shape.
 */
function compileWithinDistance(
	pred: Extract<DomainExpression, { kind: "within-distance" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	// `compileTerm` already reads `geopoint` as text per
	// `POSTGRES_CAST_FOR_DATA_TYPE`; the outer `::text` is
	// structurally redundant but documents the type at the split.
	const search = ctx.reading === "search";
	const [saved] = search
		? compileSearchIndexTexts(pred.property, ctx)
		: [compileTerm(pred.property, ctx)];
	const savedText = eb.cast<string>(saved, "text");
	const rawCenterText = eb.cast<string>(
		compileValueExprOperand(pred.center, ctx),
		"text",
	);
	const writtenRadius =
		pred.radiusSpelling === "as-written" &&
		typeof pred.distance !== "number" &&
		pred.distance.kind === "term" &&
		pred.distance.term.kind === "literal" &&
		typeof pred.distance.term.value === "string"
			? parseWrittenHqSearchRadius(pred.distance.term.value)
			: undefined;
	const distanceMeters = compileDistanceMeters(
		writtenRadius ?? pred.distance,
		pred.unit,
		ctx,
	);
	if (search) {
		const written =
			pred.centerSpelling === "as-written" ||
			(pred.center.kind === "term" &&
				pred.center.term.kind === "literal" &&
				typeof pred.center.term.value === "string" &&
				isValidWrittenHqGeopoint(pred.center.term.value));
		const normalized = written
			? rawCenterText
			: normalizeGeopointText(rawCenterText);
		return sql<SqlBool>`coalesce((
			select public.nova_hq_lucene_distance_matches(
				place, origin, (${distanceMeters})::float8,
				public.nova_hq_lucene_distance_limit((${distanceMeters})::float8)
			)
			from (select public.nova_hq_geo_point(${savedText}) as place,
				public.nova_hq_geo_point(${normalized}) as origin offset 0) as coordinates
		), false)`;
	}
	// The property's text is read once (`readOnce`): every path tests its
	// shape first.
	return readOnce<SqlBool>("distance_property", savedText, (property) => {
		const propText = property as AliasableExpression<string>;
		const propLat = splitNumericComponent(propText, 1);
		const propLon = splitNumericComponent(propText, 2);
		const propShape = eb(propText, "~", eb.val(GEOPOINT_PROPERTY_PATTERN));
		if (drawsPerCaseRowCheck(pred.center))
			return drawnCenterWithin(
				pred.center,
				{ text: propText, shape: propShape, lat: propLat, lon: propLon },
				distanceMeters,
				ctx,
			);
		const rawCenterShape = (raw: AliasableExpression<string>) =>
			eb(raw, "~", eb.val(GEOPOINT_RAW_CENTER_PATTERN));

		const within = (
			rawCenter: AliasableExpression<string>,
			centerText: AliasableExpression<string>,
		) => {
			const centerLat = splitNumericComponent(centerText, 1);
			const centerLon = splitNumericComponent(centerText, 2);
			const validShapes = eb.and([
				propShape,
				rawCenterShape(rawCenter),
				eb(centerText, "~", eb.val(GEOPOINT_CENTER_PATTERN)),
			]);
			const validRanges = eb.and([
				eb(propLat, ">=", eb.lit(-90)),
				eb(propLat, "<=", eb.lit(90)),
				eb(propLon, ">=", eb.lit(-180)),
				eb(propLon, "<=", eb.lit(180)),
				eb(centerLat, ">=", eb.lit(-90)),
				eb(centerLat, "<=", eb.lit(90)),
				eb(centerLon, ">=", eb.lit(-180)),
				eb(centerLon, "<=", eb.lit(180)),
			]);
			const withinMeters = eb.fn<boolean>("st_dwithin", [
				geographyPoint(propLon, propLat),
				geographyPoint(centerLon, centerLat),
				distanceMeters,
				// Core and Elasticsearch use a spherical distance model. PostGIS
				// geography defaults to the WGS-84 spheroid, so pass `false` explicitly
				// for cross-target threshold parity.
				eb.lit(false),
			]);
			// A radius that is no number above zero, or a unit CommCare does not
			// know, is a `NULL` bound: no case is within it, as the device's NaN
			// factor and HQ's `'match-none()'` both answer.
			const distanceMatches =
				typeof pred.distance === "number" && typeof pred.unit === "string"
					? withinMeters
					: eb.fn.coalesce(withinMeters, eb.lit(false));

			// Keep casts and PostGIS parsing behind nested CASE arms. PostgreSQL may
			// reorder boolean AND terms, so one flat `shape AND range AND distance`
			// expression would still be allowed to evaluate `::numeric` on malformed
			// text. CASE evaluates only the selected result arm.
			const rangeGuarded = eb
				.case()
				.when(validRanges)
				.then(distanceMatches)
				.else(false)
				.end();
			return eb.case().when(validShapes).then(rangeGuarded).else(false).end();
		};
		// The center and its normalized text are each read once (`readOnce`),
		// where the shape test reaches them: the center unless the property's
		// shape is false, its normalized text unless the center's shape is too.
		return eb
			.case()
			.when(eb(propShape, "is", eb.lit(false)))
			.then(false)
			.else(
				readOnce("distance_center", rawCenterText, (rawCenter) =>
					eb
						.case()
						.when(
							eb(
								rawCenterShape(rawCenter as AliasableExpression<string>),
								"is",
								eb.lit(false),
							),
						)
						.then(false)
						.else(
							readOnce(
								"distance_center_text",
								normalizeGeopointText(rawCenter as AliasableExpression<string>),
								(centerText) =>
									within(
										rawCenter as AliasableExpression<string>,
										centerText as AliasableExpression<string>,
									),
							),
						)
						.end(),
				),
			)
			.end();
	}) as Expression<SqlBool>;
}

/**
 * `within-distance` whose center draws (`caseRowDraws.ts`: `random()`,
 * `uuid()`), as a device evaluates its print. The wire prints the center
 * eight times (`fromExpression.ts`, `within-distance`;
 * `geopoint.ts::validGeopointCenter`), in one conjunction a device tests in
 * order and stops at the first test that fails (`XPathBoolExpr.evalRaw`):
 *
 * 1. the property's shape;
 * 2. the center's shape, and 3. its normalized text's shape;
 * 4. to 7. `double(selected-at(<normalized>, 0))` within -90 to 90 and
 *    `double(selected-at(<normalized>, 1))` within -180 to 180, each test
 *    its own print; `selected-at` past the last item fails the list
 *    (`XPathSelectedAtFunc.selectedAt`);
 * 8. to 11. the property's coordinates in range;
 * 12. `distance(<property>, <normalized>) >= 0`, where a blank center reads
 *    -1, and 13. `distance(<property>, <normalized>)` within the radius;
 *    `distance` fails the list on a center it cannot cast to a point
 *    (`XPathDistanceFunc.distance`, `compileCaseDistance.ts::compileCoreDistance`).
 *
 * Each print here compiles a draw of its own, and each test is reached only
 * where every test before it held, as on a device. A center that reads the
 * same on every evaluation keeps `compileWithinDistance`'s one read.
 */
function drawnCenterWithin(
	center: DomainExpression,
	property: {
		readonly text: AliasableExpression<string>;
		readonly shape: Expression<SqlBool>;
		readonly lat: AliasableExpression<number>;
		readonly lon: AliasableExpression<number>;
	},
	distanceMeters: Expression<unknown>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const raw = () =>
		sql<string>`coalesce((${compileValueExprOperand(center, ctx)})::text, '')`;
	const normalized = () => normalizeGeopointText(raw());
	/** Core's comparison of a number it may read as NaN, which Postgres
	 *  orders above every number and Core compares false. */
	const holds = (
		alias: string,
		value: Expression<unknown>,
		test: (number: AliasableExpression<unknown>) => Expression<SqlBool>,
	) =>
		readOnce(
			alias,
			value,
			(number) =>
				sql<SqlBool>`(${number} <> 'NaN'::float8 and ${test(number)})`,
		) as Expression<SqlBool>;
	const coordinate = (index: number) =>
		coreNumber(
			sql`public.nova_device_utf16_text(public.nova_device_select_at(
				public.nova_device_selection(public.nova_device_utf16(${normalized()})),
				${sql.lit(index)}))`,
			ctx.bindings.viewerTimeZone,
			ctx.bindings.dayNumberEpoch,
		);
	const distance = () => compileCoreDistance(property.text, normalized());
	const tests: Expression<SqlBool>[] = [
		property.shape,
		eb(raw(), "~", eb.val(GEOPOINT_RAW_CENTER_PATTERN)),
		eb(normalized(), "~", eb.val(GEOPOINT_CENTER_PATTERN)),
		holds("center_latitude", coordinate(0), (n) => eb(n, ">=", eb.lit(-90))),
		holds("center_latitude", coordinate(0), (n) => eb(n, "<=", eb.lit(90))),
		holds("center_longitude", coordinate(1), (n) => eb(n, ">=", eb.lit(-180))),
		holds("center_longitude", coordinate(1), (n) => eb(n, "<=", eb.lit(180))),
		eb(property.lat, ">=", eb.lit(-90)),
		eb(property.lat, "<=", eb.lit(90)),
		eb(property.lon, ">=", eb.lit(-180)),
		eb(property.lon, "<=", eb.lit(180)),
		holds("center_distance", distance(), (d) => eb(d, ">=", eb.lit(0))),
		holds(
			"center_distance",
			distance(),
			(d) => sql<SqlBool>`${d} <= (${distanceMeters})::float8`,
		),
	];
	// A nested `CASE` evaluates each test only where the ones before it held;
	// Postgres may reorder the terms of one `AND`.
	return tests.reduceRight<Expression<SqlBool>>(
		(rest, test) =>
			sql<SqlBool>`(case when ${test} then ${rest} else false end)`,
		sql<SqlBool>`true`,
	);
}

/**
 * The radius in meters. A literal radius and unit are one bound number, from
 * the one meter table (`lib/domain/expression/distance.ts`). A runtime radius
 * or unit (a worker value in a browse list's filter; a CSQL slot's fold makes
 * both literal first) is a `CASE` over the same table: the radius reads as a
 * number where its text is a plain decimal, as Core's `number()` reads it, and
 * counts only above zero, and the unit is one of the nine names exactly.
 * Anything else is `NULL`.
 */
function compileDistanceMeters(
	distance: Extract<DomainExpression, { kind: "within-distance" }>["distance"],
	unit: Extract<DomainExpression, { kind: "within-distance" }>["unit"],
	ctx: PredicateCompileContext,
): Expression<unknown> {
	if (typeof distance === "number" && typeof unit === "string")
		return eb.val(distanceToMeters(distance, unit));
	// The wire prints a runtime radius once, `number(<d>)`
	// (`fromExpression.ts::metersBound`), and `positiveRadius` reads it four
	// times, so it is bound once (`readOnce`): a radius that draws
	// (`caseRowDraws.ts`) is drawn once, as a device draws it.
	const radius =
		typeof distance === "number"
			? eb.val(distance)
			: readOnce(
					"distance_radius",
					compileValueExprOperand(distance, ctx),
					positiveRadius,
				);
	const factor =
		typeof unit === "string"
			? eb.val(METERS_PER_DISTANCE_UNIT[unit])
			: drawsPerCaseRowCheck(unit)
				? drawnUnitFactor(unit, ctx)
				: unitFactor(compileValueExprOperand(unit, ctx));
	return eb(eb.cast(radius, "numeric"), "*", eb.cast(factor, "numeric"));
}

/** Core's `number()` of a radius, kept only above zero. The cast stays behind
 *  the shape guard, so a radius that is not a number never fails the query. */
function positiveRadius(
	value: AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	// The whitespace Java's `trim()` drops at both ends.
	const text = eb.fn<string>("btrim", [
		eb.cast<string>(value, "text"),
		eb.val(" \t\n\u000b\f\r"),
	]);
	const number = eb
		.case()
		.when(eb(text, "~", eb.val(PLAIN_DECIMAL_PATTERN)))
		.then(eb.cast(text, "numeric"))
		.else(eb.cast(eb.val(null), "numeric"))
		.end();
	return eb
		.case()
		.when(eb(number, ">", eb.lit(0)))
		.then(number)
		.else(eb.cast(eb.val(null), "numeric"))
		.end();
}

/** A distance unit's meters, or `NULL` for text that names none. */
function unitFactor(
	value: AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	let factor = eb.case(eb.cast<string>(value, "text")) as unknown as {
		when: (unit: unknown) => { then: (meters: unknown) => unknown };
	};
	for (const unit of DISTANCE_UNITS)
		factor = factor
			.when(eb.val(unit))
			.then(eb.val(METERS_PER_DISTANCE_UNIT[unit])) as typeof factor;
	return (
		factor as unknown as {
			else: (e: unknown) => { end: () => AliasableExpression<unknown> };
		}
	)
		.else(eb.cast(eb.val(null), "numeric"))
		.end();
}

/**
 * `unitFactor` of a unit that draws (`caseRowDraws.ts`): the wire tests the
 * unit against each of the nine names in turn, printing it in each test
 * (`fromExpression.ts::metersBound`), and Core draws it again in each test it
 * reaches (`XPathIfFunc.evalBody`), so each test here compiles its own draw.
 */
function drawnUnitFactor(
	unit: DomainExpression,
	ctx: PredicateCompileContext,
): AliasableExpression<unknown> {
	return sql`(case ${sql.join(
		DISTANCE_UNITS.map(
			(name) =>
				sql`when (${compileValueExprOperand(unit, ctx)})::text = ${name} then ${eb.val(METERS_PER_DISTANCE_UNIT[name])}`,
		),
		sql` `,
	)} else null::numeric end)`;
}

/** The text Core's `number()` reads as a number once trimmed: digits with an
 *  optional sign and fraction, no exponent (`FunctionUtils.java::toNumeric`). */

/** Canonical CCHQ geopoint text: commas to spaces, whitespace collapsed. */
function normalizeGeopointText(
	text: AliasableExpression<string>,
): AliasableExpression<string> {
	const commaNormalized = eb.fn<string>("replace", [
		text,
		textConstant(","),
		textConstant(" "),
	]);
	const whitespaceNormalized = eb.fn<string>("regexp_replace", [
		commaNormalized,
		textConstant("[[:space:]]+"),
		textConstant(" "),
		textConstant("g"),
	]);
	return eb.fn<string>("btrim", [whitespaceNormalized]);
}

function textConstant(value: string): AliasableExpression<string> {
	return eb.cast<string>(eb.val(value), "text");
}

/**
 * Build a PostGIS geography point via `ST_GeogFromText('POINT(<lon>
 * <lat>)')`. The function returns geography directly — no separate
 * cast needed, which matters because `geography` isn't in Kysely's
 * `SIMPLE_COLUMN_DATA_TYPES` and the cast-via-named-type path
 * would require raw-SQL emission. SRID 4326 is the documented
 * default per
 * `https://postgis.net/docs/manual-3.6/ST_GeogFromText.html`.
 */
function geographyPoint(
	lon: AliasableExpression<unknown>,
	lat: AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	// Each `eb.val(...)` binds as `unknown` at prepared-statement
	// time; without explicit `text` casts Postgres rejects the
	// `concat(...)` call with "could not determine data type of
	// parameter $N". Casting each fragment to `text` gives
	// `concat(text, text, text, text, text)` — a fully-typed
	// signature Postgres resolves at parse.
	const wkt = eb.fn<string>("concat", [
		eb.cast<string>(eb.val("POINT("), "text"),
		eb.cast<string>(lon, "text"),
		eb.cast<string>(eb.val(" "), "text"),
		eb.cast<string>(lat, "text"),
		eb.cast<string>(eb.val(")"), "text"),
	]);
	return eb.fn("st_geogfromtext", [wkt]);
}

/**
 * `split_part(<text>, ' ', <pos>)::numeric` for one of the four
 * space-separated components of the geopoint wire form.
 */
function splitNumericComponent(
	text: AliasableExpression<string>,
	position: number,
): AliasableExpression<number> {
	const part = eb.fn<string>("split_part", [
		text,
		eb.val(" "),
		eb.val(position),
	]);
	return eb.cast<number>(part, "numeric");
}

/** An imported direct ID comparison starts with the supplied IDs, even if
 * the terminal case is absent. Intermediate cases still have to be indexed. */
export function searchAncestorIdBase(
	bound: DomainExpression,
	ctx: PredicateCompileContext,
): Expression<unknown> {
	const invalid = () =>
		new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field: "case_id",
		});
	const decidedId = (item: DomainExpression): SearchJson | undefined => {
		const literal =
			item.kind === "term" && item.term.kind === "literal"
				? item.term
				: undefined;
		const value = decidedListItem(item, ctx);
		if (literal?.searchJsonData && typeof value === "string")
			return parseSearchJson(value);
		if (literal?.searchJsonNumber && typeof value === "string")
			return { kind: "number", token: value } as const;
		if (typeof value === "number")
			return { kind: "number", token: JSON.stringify(value) } as const;
		return value === null ||
			typeof value === "string" ||
			typeof value === "boolean"
			? value
			: undefined;
	};
	const ids: string[] = [];
	let calculated: AliasableExpression<string> | undefined;
	const append = (value: string) => {
		if (!value.includes("\0")) ids.push(value.toWellFormed());
	};
	if (bound.kind === "value-list" && bound.nativeJson !== "scalar") {
		for (const item of bound.items) {
			const value = decidedId(item);
			if (value === undefined) throw invalid();
			const terms = searchJsonTerms(value);
			if (terms === undefined) throw invalid();
			for (const term of terms) append(term);
		}
	} else {
		const item = bound.kind === "value-list" ? bound.items[0] : bound;
		if (!item) throw invalid();
		const value = decidedId(item);
		if (typeof value === "string") append(value);
		else if (value && typeof value === "object" && value.kind === "object")
			for (const [key] of value.entries) append(key);
		else {
			const type = scalarDataType(
				typeOf(item, recordQueryContextFor(ctx))?.data,
			);
			if (value !== undefined || (type !== "date" && type !== "datetime"))
				throw invalid();
			calculated = searchKeywordValue(
				compileValueExprOperand(item, ctx),
				item,
				type,
			);
		}
	}
	return calculated
		? sql`(select ${calculated})`
		: sql`(select unnest(${ids}::text[]))`;
}

/** The terminal IDs can be absent from the indexed case table. Every
 * intermediate hop still uses the project's indexed cases. */
function compileAncestorIdSearch(
	hops: readonly string[],
	bound: DomainExpression,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	let idSet = searchAncestorIdBase(bound, ctx);

	for (const [index, identifier] of [...hops].reverse().entries()) {
		const inner = index < hops.length - 1;
		idSet = sql`(select link.case_id from case_indices as link
			${inner ? sql`join cases as intermediate on intermediate.case_id = link.case_id` : sql``}
			where link.depth = 1 and link.identifier = ${identifier}
			and link.ancestor_id in ${idSet}
			${inner ? sql`and intermediate.app_id = ${ctx.appId} and intermediate.project_id = ${ctx.projectId}` : sql``})`;
	}
	return sql<boolean>`${sql.ref(`${ctx.anchorAlias}.case_id`)} in ${idSet}`;
}

function compileExistsOrMissing(
	pred: Extract<DomainExpression, { kind: "exists" | "missing" }>,
	ctx: PredicateCompileContext,
	mode: "exists" | "missing",
): Expression<SqlBool> {
	if (
		ctx.reading === "search" &&
		mode === "exists" &&
		pred.via.kind === "ancestor" &&
		pred.where?.kind === "eq" &&
		pred.where.left.kind === "term" &&
		pred.where.left.term.kind === "prop" &&
		pred.where.left.term.searchAncestorCaseId
	)
		return compileAncestorIdSearch(
			pred.via.via.map(({ identifier }) => identifier),
			pred.where.right,
			ctx,
		);
	const relation = canonicalizeRelationPath(pred.via, {
		caseTypes: [...ctx.caseTypeSchemas.values()],
		...(ctx.currentCaseType === undefined
			? {}
			: { currentCaseType: ctx.currentCaseType }),
	});
	if (relation.via.kind === "self") {
		return compileSelfViaQuantifier(pred.where, ctx, mode);
	}

	const compiledPath = compileRelationPath(relation.via, ctx);
	if (compiledPath.kind !== "joined") {
		// `self` branched out above; this throw exists for the
		// narrowing — the runtime branch is dead.
		throw new Error(
			compilerBugMessage({
				where: "compilePredicate.compileExistsOrMissing",
				invariant:
					"a non-`self` `RelationPath` produced a `self` compiled result",
				detail:
					"The upstream branch routes every `pred.via.kind === 'self'` away from this helper before it reaches `compileRelationPath`. Reaching this throw means `compileRelationPath` returned the degenerate `self` marker for a `RelationPath` whose `kind` is not `self`, a contract violation between the two helpers.",
			}),
		);
	}

	// `anchorAlias` swap routes inner-where self-via reads through
	// the related case row; the depth bump keeps any nested
	// `compileRelationPath` from shadowing this leaf's alias.
	const nextDepth = (ctx.relationPathDepth ?? 0) + 1;
	const innerWhere =
		pred.where !== undefined
			? compilePredicate(pred.where, {
					...(mode === "missing" ? negatedSearchBound(ctx) : ctx),
					...nestedCaseAnchor(ctx, compiledPath.leafAlias),
					relationPathDepth: nextDepth,
					currentCaseType: relation.destinationCaseType,
				})
			: undefined;

	// `SELECT 1 FROM <leaf> WHERE <leaf>.anchor_case_id =
	// <anchor>.case_id [AND <inner-where>]`. Type-erased via
	// `DynamicExistsQuery` because runtime leaf + anchor aliases
	// can't be enumerated against `Database`'s typed table set.
	const leafSubquery = compiledPath.buildLeafSubquery();
	const baseQuery = ctx.db.selectFrom(
		leafSubquery as unknown as never,
	) as unknown as DynamicExistsQuery;
	const correlated = baseQuery.whereRef(
		`${compiledPath.leafAlias}.anchor_case_id`,
		"=",
		`${ctx.anchorAlias}.case_id`,
	);
	const withInnerWhere =
		innerWhere !== undefined ? correlated.where(innerWhere) : correlated;
	const subquery = withInnerWhere.select(eb.lit(1).as("one"));
	return mode === "exists"
		? eb.exists(subquery as unknown as Expression<unknown>)
		: eb.not(eb.exists(subquery as unknown as Expression<unknown>));
}

/** AST-level collapse for self-via `exists` / `missing` — no relation-path subquery. */
function compileSelfViaQuantifier(
	where: DomainExpression | undefined,
	ctx: PredicateCompileContext,
	mode: "exists" | "missing",
): Expression<SqlBool> {
	if (mode === "exists") {
		return where === undefined
			? (eb.lit(true) as Expression<SqlBool>)
			: compilePredicate(where, ctx);
	}
	// `missing(self, where)` is a negation: two-valued like `not`.
	return where === undefined
		? (eb.lit(false) as Expression<SqlBool>)
		: negateTwoValued(compilePredicate(where, negatedSearchBound(ctx)));
}

/**
 * `when-input-present`: compile-time short-circuit. Search-input
 * bindings resolve before compilation, so input-bound → compile
 * `clause`; input-absent → `lit(true)` (the AND-chain identity).
 *
 * The wire counts field nodes. Preview supplies their identities separately
 * because a scalar reads empty text for both an absent field and a checked
 * blank. Other callers express presence by binding the field.
 */
function compileWhenInputPresent(
	pred: Extract<DomainExpression, { kind: "when-input-present" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	if (ctx.bindings.searchInputsNotLoaded)
		return sql<SqlBool>`(${compileTerm(pred.input, ctx)})::boolean`;
	const answers = ctx.bindings.presentSearchInputs ?? ctx.bindings.searchInputs;
	if (answers?.has(pred.input.searchInputUuid)) {
		return compilePredicate(pred.clause, ctx);
	}
	return eb.lit(true) as Expression<SqlBool>;
}

/**
 * `is-blank` dispatch, two-valued: a property reads its column or document
 * text; any other operand is null-or-empty as text.
 */
function compileAbsenceCheck(
	left: DomainExpression,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	if (left.kind === "term" && left.term.kind === "prop") {
		return compilePropertyAbsenceCheck(left.term, ctx);
	}

	// Blank is a text/absence test even when the expression resolves to a
	// number, timestamp, or boolean. Comparing a typed result directly with
	// '' asks PostgreSQL to cast the empty string to that type and throws.
	// Casting both uses also gives otherwise-untyped runtime bindings a type
	// in the IS NULL arm. NULL stays NULL; nonempty values stay nonblank.
	const context = expressionContextFor(ctx);
	const operand =
		multiSelectComparisonText(left, context) ??
		compileReadingText(left, context);
	return blankText(eb.cast(operand, "text"));
}

/**
 * Property-ref absence check for the current row. Relation-valued absence
 * checks are normalized to an explicit exists scope before reaching here.
 */
function compilePropertyAbsenceCheck(
	property: Extract<Term, { kind: "prop" }>,
	ctx: PredicateCompileContext,
): Expression<SqlBool> {
	const isSelfVia = property.via === undefined || property.via.kind === "self";
	const propertyName = property.property;
	if (!isSelfVia) {
		if (ctx.reading === "casedb" && property.readReached)
			return blankText(compileStoredText(property, ctx));
		throw new Error(
			compilerBugMessage({
				where: "compilePredicate.compilePropertyAbsenceCheck",
				invariant:
					"relation-valued absence checks are normalized into explicit exists scopes",
				detail: `Property '${property.property}' retained a '${property.via?.kind}' relation path.`,
			}),
		);
	}

	// A timestamp facet cannot hold an empty string. Custom properties use
	// the same lexical projection as other reads, including empty selections.
	const reserved = reservedColumnFor(propertyName, ctx);
	if (reserved?.blankable === false) {
		const column = (eb as DynamicExprBuilder).ref(
			`${ctx.anchorAlias}.${reserved.column}`,
		);
		return eb(column, "is", null);
	}
	return blankText(compileStoredText(property, ctx));
}

/** `coalesce(text, '') = ''`: true or false, never unknown. */
function blankText(text: AliasableExpression<unknown>): Expression<SqlBool> {
	return eb(
		eb.fn.coalesce(text, eb.cast(eb.val(""), "text")),
		"=",
		eb.cast(eb.val(""), "text"),
	) as Expression<SqlBool>;
}

// Type-erased local views — same rationale as
// `compileTerm.ts`'s.

type DynamicExprBuilder = {
	(left: string, op: string, right: unknown): AliasableExpression<unknown>;
	ref: {
		(reference: string): AliasableExpression<unknown>;
		(
			reference: string,
			op: "->" | "->>",
		): { key: (key: string) => AliasableExpression<unknown> };
	};
};

/** Builder shape for the EXISTS subquery in `compileExistsOrMissing`. */
interface DynamicExistsQuery {
	whereRef: (left: string, op: string, right: string) => DynamicExistsQuery;
	where: (predicate: Expression<unknown>) => DynamicExistsQuery;
	select: (selection: AliasedExpression<unknown, string>) => DynamicExistsQuery;
}
