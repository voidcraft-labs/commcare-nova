// lib/case-store/sql/compileExpression.ts
//
// Compile a `DomainExpression` to a Kysely expression. Covers all
// every arm of the union (ordinary values plus the operation-local
// `id-of`, `acting-user`, and `unowned` leaves). Term emission delegates to
// `./compileTerm`; relation-path subqueries delegate to
// `./compileRelationPath`.
//
// ## DomainExpression-thunk strategy
//
// Two arms (`if.cond`, `count.where`) carry `DomainExpression` operands.
// The Expression compiler doesn't import the DomainExpression compiler
// directly — `ExpressionCompileContext` carries a callback the
// integrating caller supplies. This keeps the two compilers
// structurally independent so the predicate compiler can recurse
// back into the expression compiler without an import cycle.
//
// The `switch` arm does not need the thunk. The operation program resolves
// each choice to a literal before reaching the compiler, which handles
// each equality directly.
//
// ## Simple `CASE` dispatch for `switch`
//
// Project the selected branch index from the original simple CASE. Keeping
// its discriminator beside the authored comparisons preserves their SQL
// comparison context. The result and numeric guards
// then refer to that index without rescanning a `count(...)` discriminator.

import type {
	AliasableExpression,
	AliasedExpression,
	BinaryOperator,
	ComparisonOperator,
	Expression,
	RawBuilder,
	SqlBool,
} from "kysely";
import { expressionBuilder, sql } from "kysely";
import { caseWriteValueField } from "@/lib/domain/caseWriteViews";
import {
	COMMCARE_DATE_FORMAT_TOKENS,
	COMMCARE_DAY_NAMES_LONG,
	COMMCARE_DAY_NAMES_SHORT,
	COMMCARE_MONTH_NAMES_LONG,
	COMMCARE_MONTH_NAMES_SHORT,
	type CommCareDateFormatToken,
	parseCommCareDatePattern,
} from "@/lib/domain/commCareDatePattern";
import {
	type ChildReads,
	priorCaseChildren,
} from "@/lib/domain/expression/caseChildCount";
import { needsCaseDatumNodeTest } from "@/lib/domain/expression/caseDatumNodeTest";
import {
	type ExpressionChildRole,
	type ExpressionNode,
	expressionChildren,
} from "@/lib/domain/expression/children";
import {
	copiesRestoredCalendarDay,
	readChosenCaseProperty,
	restoredPropertyById,
} from "@/lib/domain/expression/chosenCase";
import { recordFieldHeld } from "@/lib/domain/expression/context";
import {
	fixedDatePattern,
	INSTANT_TEXT_PATTERN,
} from "@/lib/domain/expression/datePattern";
import {
	compilerBugMessage,
	missingPredicateThunkMessage,
	typeCheckerBypassMessage,
	unhandledKindMessage,
} from "@/lib/domain/expression/errors";
import { resultAttributeComparisons } from "@/lib/domain/expression/fixedColumnValue";
import {
	type InstantFields,
	instantFieldMicros,
	textOrMidnight,
} from "@/lib/domain/expression/instantFields";
import {
	coercesToDay,
	comparisonPlan,
	type InstantOperand,
	instantLeafSpelling,
	instantLeaves,
	instantOperand,
	literalInstantText,
	literalStoredInstantText,
	mayHoldInstantText,
	unlowerableLeaves,
} from "@/lib/domain/expression/instantOperand";
import { canonicalizeRelationPath } from "@/lib/domain/expression/normalizeRelationEvaluationScopes";
import {
	caseSequencePropertyRows,
	countsOwnRestoredType,
	countsRowChildren,
	isRestoredCaseCountSource,
	isWorkerRestoredCaseQuery,
	restoredColumnCountMatch,
	searchResultCollectionArgument,
	searchResultPropertyRows,
	singleSearchResultProperty,
} from "@/lib/domain/expression/ruleSets";
import {
	searchAcceptsEpochDays,
	searchIndexedNumericValue,
	searchIndexedTemporalValue,
	searchServerDoubleText,
} from "@/lib/domain/expression/searchIndexedComparison";
import {
	asTemporalType,
	holdsCaseDates,
	readingCaseMetadataType,
	resolveCaseListTemporalType,
	type TemporalType,
} from "@/lib/domain/expression/temporalType";
import {
	expressionRowScope,
	hasCaseCopyOutput,
	hasMixedColumnOutput,
	heldTypeOf,
	scalarDataType,
	typeOf,
	visitAssignmentOutputs,
} from "@/lib/domain/expression/typeChecker";
import type {
	ArithOp,
	DateAddInterval,
	Expression as DomainExpression,
	Literal,
	RelationPath,
	SwitchCase,
} from "@/lib/domain/expression/types";
import {
	DATE_ADD_INTERVALS,
	formNodeReadKey,
	formPositionField,
	isConditionArm,
	isExpression,
	isRelationPath,
	isSubmissionCaseLeaf,
	restoredCasePosition,
	submissionCaseLeafOperand,
	submittedAnswerOperand,
} from "@/lib/domain/expression/types";
import {
	CASE_ROW_DRAW_FUNCTIONS,
	CASE_ROW_PAUSE_FUNCTIONS,
	drawsPerCaseRowCheck,
	isRowClock,
} from "@/lib/domain/expression/vocabulary/caseRowDraws";
import { PREVIEW_UUID_LENGTH_LIMIT } from "@/lib/domain/expression/vocabulary/uuidLength";
import {
	CASE_BOOLEAN_CALLS,
	CASE_DATUM_NUMERIC_CALLS,
	CASE_MATH_FUNCTIONS,
	CASE_SELECTION_CALLS,
	CASE_UTF16_REWRITE_CALLS,
	FUNCTION_REGISTRY,
} from "@/lib/domain/expressionFunctions";
import { calendarDayText } from "@/lib/domain/temporalValues";
import type { Uuid } from "@/lib/domain/uuid";
import { readsSubmittedDeviceCases } from "../postgres/deviceCaseRead";
import { CaseSearchUnavailableError } from "../searchRequest";
import {
	bindOnce,
	readOnce,
	sharedOperandRead,
	sharingScope,
} from "./bindOnce";
import {
	collectionCondition,
	compileLookupColumnTerm,
	compileLookupRowCount,
	compileTableLookup,
} from "./compileLookup";
import {
	compileRelationPath,
	relationPathContextFrom,
	restoredTypeRows,
} from "./compileRelationPath";
import {
	boundComparandValue,
	compileBoundRef,
	compileBoundValue,
	compileCaseInstanceLeaf,
	compileChosenCaseProperty,
	compileRestoredCaseLeaf,
	compileStoredText,
	compileTerm,
	formAnswersFor,
	type GeneratedScalar,
	holdsMultipleChoices,
	nestedCaseAnchor,
	operandRow,
	propertyRow,
	recordQueryContextFor,
	storedTextDataType,
	type TermCompileContext,
} from "./compileTerm";
import { compileCoreDayNumber, compileEpochDayInstant } from "./coreDayNumber";
import { coreNumber, PLAIN_DECIMAL_PATTERN } from "./coreSortNumber";
import type { Database } from "./database";
import {
	NAIVE_TEMPORAL_TEXT_PATTERN,
	RESERVED_SCALAR_COLUMN_BY_PROPERTY,
} from "./dataTypeTokens";
import {
	type InstantIteration,
	instantSql,
	readGuardedInstant,
	readInstantFields,
	readInstantPair,
	stableLocalFields,
} from "./instantFields";
import {
	javaLocalTimestamp,
	javaOffsetMinutes,
	javaWallInstant,
} from "./javaZone";
import { caseLeafJsonText, compileStoredDate } from "./restoredCaseText";
import {
	LIST_REPLAY_LIMIT,
	MAX_LIST_REPLAYS,
	SLEEP_NEGATIVE,
} from "./sleepWait";
import { UUID_TOO_LONG } from "./uuidLength";
import { resolveViewerTimeZone, sqlViewerTimeZone } from "./viewerTimeZone";

// ---------------------------------------------------------------
// Public types
// ---------------------------------------------------------------

/**
 * DomainExpression-compilation callback for the `if.cond` / `count.where`
 * arms. The integrating caller supplies the real predicate
 * compiler; tests inject stubs.
 */
export type CompilePredicateThunk = (
	predicate: DomainExpression,
	ctx: ExpressionCompileContext,
) => Expression<unknown>;

/**
 * Extends `TermCompileContext` (every arm delegates to the term
 * compiler for property reads etc.) plus an optional
 * `compilePredicate` thunk for the predicate-bearing arms.
 * Optional at the type layer; arms that reach a missing callback
 * throw.
 */
export interface ExpressionCompileContext extends TermCompileContext {
	readonly caseChildren?: ReadonlyMap<DomainExpression, ChildReads>;
	compilePredicate?: CompilePredicateThunk;
	/** Android's per-list independent sort. Each evaluation site receives
	 * a new salt before Postgres evaluates it for the listed case. */
	nextSortDraw?: () => string;
	/** Shared while compiling nested fallbacks and conditions. */
	readonly rowEffects?: Map<ExpressionNode, RowEffects>;
	/** Stable choices already projected for this row by an enclosing fallback. */
	readonly replayChecks?: {
		readonly row: readonly unknown[];
		readonly byCheck: ReadonlyMap<ReplayCheck, Expression<SqlBool>>;
	};
	/** Remaining doublings along this path through selected fallbacks. */
	readonly remainingReplays?: Expression<number>;
	/** A sort field whose failure depends on the quick filter. Both
	 * expressions refer to the outer page row, even in a nested predicate. */
	readonly deferredWait?: {
		readonly mark: Expression<string>;
		readonly markLimit: Expression<string>;
		readonly failed: Expression<SqlBool>;
	};
	/** A nested instant read evaluates its source afresh on every reached step. */
	instantIteration?: InstantIteration;
	/** A calculated column or a trim guard prints Core's NaN as text.
	 * Its predicates still treat NaN as unordered (`expressionContextFor`). */
	deviceCaseCalculation?: true;
	/** A column's fallback arguments can fail even inside its conditions,
	 * where the display-specific handling of NaN no longer applies. */
	columnEvaluation?: true;
	/** The current row in the case datum, before its display sort. */
	caseDatumPosition?: Expression<number>;
	/** Existing case identities in the signed device's restore order. */
	caseDatumSourceOrder?: RawBuilder<{ id: string; ordinal: number }>;
	/** The Search field whose comparison evaluates a server value. */
	searchValueField?: string;
	/** The enclosing branches in which a numeric operand may execute. */
	numericBranchCondition?: Expression<SqlBool>;
	/** Lexical depth keeps nested private SQL projections from shadowing guards. */
	numericBranchDepth?: number;
	/** Date Modified binds xsd:dateTime. A formatted property writes the
	 * stored moment as text. Both retain the clock of a typed Date. */
	submissionDateTimeBinding?: "modified-at" | "property";
	/** The output leaf receives the submitted text of a quoted temporal
	 * literal, including its clock and any written offset. */
	submissionLiteralText?: true;
	/** The submitted scalar of a question or calculation at a marked output.
	 * Reads in a guard or inside another calculation retain their own type. */
	submittedUpdateAnswer?: (field: Uuid) => string | undefined;
}

// ---------------------------------------------------------------
// AST-op → SQL-token mappings
// ---------------------------------------------------------------

/**
 * `ARITH_OPS` → Postgres operator tokens. `div` / `mod` use the
 * CCHQ spelled-out names because XPath's `/` is a path separator
 * and `%` has no XPath meaning; Postgres uses the standard `/` and
 * `%` for integer division / modulo.
 */
const ARITH_OP_TO_SQL: Readonly<Record<ArithOp, BinaryOperator>> = {
	"+": "+",
	"-": "-",
	"*": "*",
	div: "/",
	quotient: "/",
	mod: "%",
};

// ---------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------

/** Plan once per list formula, before SQL rewrites or splits it into clauses. */
export function withCaseChildren<C extends ExpressionCompileContext>(
	expression: DomainExpression,
	context: C,
): C {
	if (context.caseChildren || context.reading !== "casedb") return context;
	const caseChildren = priorCaseChildren(expression);
	if (!caseChildren)
		throw new Error(
			compilerBugMessage({
				where: "withCaseChildren",
				invariant: "a case child count depends on a skipped branch",
			}),
		);
	return { ...context, caseChildren };
}

/** Compile a `DomainExpression` to a Kysely expression. */
export function compileExpression(
	expr: DomainExpression,
	input: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const ctx = withCaseChildren(expr, input);
	const sharing = sharingScope(ctx.sharedOperands, expr);
	if (sharing !== undefined)
		return sharedOperandRead(sharing, expr, operandRow(ctx), (enclosing) =>
			compileExpression(expr, { ...ctx, sharedOperands: enclosing }),
		);
	if (isConditionArm(expr)) {
		if (ctx.compilePredicate === undefined)
			throw new Error(
				missingPredicateThunkMessage({
					where: "compileExpression",
					arm: expr.kind,
					slot: "A condition needs its SQL compiler.",
				}),
			);
		// A condition read as a value is two-valued: a row that lacks what the
		// condition reads gives `false`, as the device's `'' = 'x'` does, never
		// a blank.
		return eb.fn.coalesce(
			ctx.compilePredicate(expr, ctx) as Expression<boolean>,
			eb.lit(false),
		) as AliasableExpression<unknown>;
	}
	if (
		ctx.reading !== "search" &&
		!canReturnNumericCaseText(expr, ctx) &&
		choosesBetweenHeldClasses(expr, ctx)
	)
		return caseScalarText(expr, ctx);
	if (expr.kind === "call" && expr.fn === "sleep")
		return compileSleep(expr.args, ctx, compileExpression);
	if (expr.kind === "call" && expr.fn === "cond")
		return compileCond(expr.args, ctx);
	switch (expr.kind) {
		case "term": {
			// PostgreSQL can interpret a two-digit year as a month. A
			// typed read of DateData uses calendar fields, just as it
			// does when reading the same day back from a case.
			const answer = calculatedDayAnswer(expr, ctx);
			if (answer !== undefined)
				return compileStoredDate(eb.val(answer), "device");
			return compileTerm(expr.term, ctx);
		}
		case "today":
			if (expr.clock === "project-space") {
				const zone = ctx.bindings.projectTimeZone;
				if (!zone)
					throw new CaseSearchUnavailableError({
						kind: "project-zone-unavailable",
					});
				return eb.cast(
					eb.fn<Date>("timezone", [eb.val(zone), compileNow()]),
					"date",
				);
			}
			return compileToday(ctx);
		case "now":
			return expr.clock === "form-start"
				? eb.cast(eb.val(ctx.bindings.formStartedAt ?? null), "timestamptz")
				: compileNow();
		case "id-of": {
			const calculated = generatedScalar(expr, ctx);
			if (calculated) return eb.val(calculated.xpathString);
			return compileBoundRef(
				expr.opUuid,
				ctx.bindings.operationIds,
				`case-operation id '${expr.opUuid}'`,
			);
		}
		case "acting-user":
			return compileBoundValue(ctx.bindings.actingUserId, "the acting user id");
		case "unowned":
			return compileTerm({ kind: "literal", value: "-" }, ctx);
		case "date-add": {
			const date = decodedSearchOperand(
				expr.date,
				ctx,
				(expr.searchResult ?? resolveDateAddBaseType(expr.date, ctx)) ===
					"datetime"
					? "datetime"
					: "date",
			);
			const quantity = decodedSearchOperand(expr.quantity, ctx, "quantity");
			return compileDateAdd({ ...expr, date, quantity }, ctx);
		}
		case "date-coerce": {
			const value = decodedSearchOperand(expr.value, ctx, "date");
			const instant = deviceLocalInstant(value, ctx, expr.deviceReading);
			if (instant !== undefined)
				return eb.cast(
					javaLocalTimestamp(
						sqlViewerTimeZone(ctx.bindings.viewerTimeZone),
						instant,
					),
					"date",
				);
			if (usesCaseDateText(value, ctx)) return compileCaseCopyDate(value, ctx);
			if (isNumericOperand(value, ctx)) {
				checkSearchEpochDays(value, "date", ctx);
				return convertAfterWait(ctx, compileExpression(value, ctx), (days) =>
					compileCoreDayNumber(days, ctx.reading, ctx.bindings.viewerTimeZone),
				);
			}
			if (
				ctx.reading === "search" &&
				readingTemporalType(value, ctx) === "datetime"
			)
				throw new CaseSearchUnavailableError({
					kind: "query-value-invalid",
					field: ctx.searchValueField ?? "Search condition",
				});
			if (
				ctx.reading !== "search" &&
				readingTemporalType(value, ctx) === "datetime"
			)
				return compileDeviceDay(value, ctx);
			return (
				searchTemporalInput(value, "date", ctx) ??
				compileCast(value, "date", ctx)
			);
		}
		case "datetime-coerce": {
			const value = decodedSearchOperand(expr.value, ctx, "datetime");
			if (isNumericOperand(value, ctx)) {
				checkSearchEpochDays(value, "datetime", ctx);
				return convertAfterWait(
					ctx,
					compileExpression(value, ctx),
					compileEpochDayInstant,
				);
			}
			return compileDatetimeCoerce(value, ctx);
		}
		case "double":
			if (ctx.reading !== "search")
				return deviceNumber(caseNodeTestNumber(expr.value, ctx), ctx);
			return compileSearchDouble(decodedSearchOperand(expr.value, ctx), ctx);
		case "negate":
			if (ctx.reading !== "search")
				return deviceNumber(
					sql`(-${caseNodeTestNumber(expr.value, ctx)})`,
					ctx,
				);
			return eb(
				eb.cast(eb.lit(0), "numeric"),
				"-",
				compileCast(expr.value, "numeric", ctx),
			);
		case "here":
			// One text parameter, never interpolated; no fix yet reads `''`, as
			// both runtimes give before the first position arrives.
			return eb.cast(eb.val(ctx.bindings.viewerLocation ?? ""), "text");
		case "arith":
			return compileArith(expr.op, expr.left, expr.right, ctx);
		case "concat":
			return compileConcat(expr.parts, ctx);
		case "coalesce":
			if (canReturnNumericCaseText(expr, ctx))
				return numericCaseValue(expr, ctx);
			return compileCoalesce(expr.values, ctx);
		case "if":
			return compileIf(expr.cond, expr.then, expr.else, ctx);
		case "switch":
			return compileSwitch(expr.on, expr.cases, expr.fallback, ctx);
		case "count": {
			if (ctx.reading === "casedb" && countsRowChildren(expr))
				return compileCaseChildCount(ctx, ctx.caseChildren?.get(expr) ?? null);
			if (expr.via.kind === "table-rows")
				return compileLookupRowCount(expr.via, ctx);
			const caseLeaf = submissionCaseLeafOperand(expr);
			if (caseLeaf !== undefined) {
				const count = ctx.bindings.formNodes?.get(
					formNodeReadKey(caseLeaf),
				)?.length;
				return compileBoundValue(count, "the generated case node count");
			}
			const answer = submittedAnswerOperand(expr);
			if (answer !== undefined) {
				const value = eb.cast(compileTerm(answer, ctx), "text");
				return eb.case().when(value, "is", null).then(0).else(1).end();
			}
			const match = restoredColumnCountMatch(expr, ctx.currentCaseType);
			if (
				ctx.currentCaseType !== undefined &&
				ctx.reading === "casedb" &&
				(match !== undefined ||
					countsOwnRestoredType(expr, ctx.currentCaseType))
			)
				return restoredTypeRows(
					ctx,
					ctx.currentCaseType,
					undefined,
					match,
				).select(eb.fn.countAll<number>().as("n"));
			if (ctx.reading === "results" && !isRelationPath(expr.via)) {
				const result = searchResultPropertyRows(expr.via);
				if (result)
					return compileCasePropertyRows(result, ctx).query.select(
						eb.fn.countAll<number>().as("n"),
					);
			}
			if (
				expr.via.kind === "cases" &&
				expr.via.source === "search-results" &&
				ctx.reading === "results"
			)
				return compileRestoredCaseCount(expr.via, ctx);
			if (
				ctx.caseDatumPosition !== undefined &&
				!isRelationPath(expr.via) &&
				isWorkerRestoredCaseQuery(expr.via)
			) {
				const local =
					ctx.restrictWorkerToRestore === undefined
						? ctx
						: {
								...ctx,
								reading: "casedb" as const,
								restrictToRestoreScope: ctx.restrictWorkerToRestore,
							};
				return compileRestoredCaseCount(expr.via, local, true);
			}
			if (!isRelationPath(expr.via) && isRestoredCaseCountSource(expr.via)) {
				if (ctx.reading === "casedb")
					return compileRestoredCaseCount(expr.via, ctx);
				if (
					ctx.reading === "results" &&
					ctx.restrictWorkerToRestore !== undefined
				)
					return compileRestoredCaseCount(expr.via, {
						...ctx,
						reading: "casedb",
						restrictToRestoreScope: ctx.restrictWorkerToRestore,
					});
			}
			if (!isRelationPath(expr.via))
				throw new Error(
					compilerBugMessage({
						where: "compileExpression",
						invariant: "a `count` over a form node-set reached a server query",
						detail:
							"The profiles with a Postgres target admit `count` only through a relation path.",
					}),
				);
			return compileCount(expr.via, expr.where, ctx);
		}
		case "format-date":
			return compileFormatDate(expr.date, expr.pattern, ctx);
		case "table-lookup":
			return compileTableLookup(expr, ctx);
		case "project": {
			const result = singleSearchResultProperty(expr);
			if (result && ctx.reading === "results") {
				const { query, rowContext } = compileRestoredCaseCollection(
					result.rows,
					ctx,
				);
				return query.select(
					compileTerm(result.value, rowContext).as("result_value"),
				);
			}
			const read = restoredPropertyById(expr);
			if (read)
				return compileRestoredCaseLeaf(
					read.leaf,
					compileExpression(read.value, ctx),
					ctx,
					read.caseType,
				);
			const chosen = readChosenCaseProperty(expr);
			if (chosen !== undefined) return compileChosenCaseProperty(chosen, ctx);
			throw new Error(
				compilerBugMessage({
					where: "compileExpression",
					invariant: "a `project` read reached a server record query",
					detail:
						"A compiled record projection needs either a chosen case or a unique restored case ID.",
				}),
			);
		}
		case "filtered-nodes":
			throw new Error(
				"A form choice path reached the server record query compiler.",
			);
		case "value-list":
			if (ctx.reading === "search" && expr.nativeJson === "scalar")
				return compileExpression(decodedSearchOperand(expr, ctx), ctx);
			throw new Error(
				compilerBugMessage({
					where: "compileExpression",
					invariant:
						"a `value-list` reached a server query outside an equality",
					detail:
						"The checker admits a list of values only as the other side of `=` or `!=`, which `compilePredicate.ts::compileValueListEquality` compiles as exact text equality with the stored value.",
				}),
			);
		case "detail-language":
			return sql<string>`${ctx.bindings.detailLanguage ?? ""}`;
		case "case-text":
		case "itext":
		case "choice-name":
		case "cases":
		case "table-rows":
		case "worker-groups":
		case "locations":
		case "selected-cases":
		case "case-list-search-text":
		case "case-list-lookup-count":
		case "case-list-lookup-counts":
		case "call": {
			if (
				expr.kind === "call" &&
				expr.fn === "json-property" &&
				ctx.reading !== "search"
			)
				return utf16Text(compileCaseJsonProperty(expr.args, ctx));
			if (
				expr.kind === "call" &&
				expr.fn === "id-compress" &&
				ctx.reading !== "search"
			)
				return utf16Text(compileCaseCompressedId(expr.args, ctx));
			if (
				expr.kind === "call" &&
				expr.fn === "checksum" &&
				ctx.reading !== "search"
			) {
				const [algorithm, input] = expr.args.map((operand) =>
					compileCaseUtf16Value(operand, ctx),
				);
				return sql<string>`public.nova_device_verhoeff(${algorithm}, ${input})`;
			}
			if (
				expr.kind === "call" &&
				ctx.reading !== "search" &&
				CASE_BOOLEAN_CALLS.has(expr.fn)
			)
				return compileCaseBooleanCall(expr.fn, expr.args, ctx);
			if (
				expr.kind === "call" &&
				expr.fn === "index-of" &&
				ctx.reading !== "search"
			)
				return caseScalarTextValue(compileCaseIndexOf(expr.args, ctx));
			if (
				expr.kind === "call" &&
				expr.fn === "join" &&
				ctx.reading !== "search"
			)
				return compileCaseJoinText(expr.args, ctx);
			if (expr.kind === "call" && ctx.reading === "results") {
				const argument = searchResultCollectionArgument(expr);
				if (argument) {
					const { query, value, order } = compileCasePropertyRows(
						argument.projection,
						ctx,
						expr.fn === "sum",
					);
					const number = coreNumber(
						sql`coalesce(${value}::text, '')`,
						ctx.bindings.viewerTimeZone,
						ctx.bindings.dayNumberEpoch,
					);
					const aggregate =
						expr.fn === "sum"
							? sql<number>`coalesce(sum(${number} order by ${order}), 0::float8)`
							: expr.fn === "min"
								? sql<number>`case when count(*) = 0 or bool_or(${number} = 'NaN'::float8)
								then 'NaN'::float8 else least(min(${number}), '1.7976931348623157e308'::float8) end`
								: sql<number>`coalesce(max(${number}), 'NaN'::float8)`;
					return query.select(aggregate.as("n"));
				}
			}
			if (expr.kind === "call" && expr.fn === "random")
				return compileCaseRowDraw(ctx);
			if (expr.kind === "call" && expr.fn === "uuid") {
				const [length] = expr.args;
				if (length === undefined) return compileCaseRowUuid(ctx);
				return randomBase36(
					sql`greatest(0, ${javaIntOperand(length, ctx)})`,
					ctx,
				);
			}
			if (expr.kind === "call" && ctx.reading !== "search") {
				switch (expr.fn) {
					case "number":
					case "int":
					case "abs":
					case "ceiling":
					case "floor":
					case "round":
						return compileCaseNumericFunction(expr.fn, expr.args[0], ctx);
				}
				if ((CASE_MATH_FUNCTIONS as readonly string[]).includes(expr.fn)) {
					const days =
						expr.fn === "min" || expr.fn === "max" ? "whole" : "fractional";
					const operands = expr.args.map((arg) =>
						caseNodeTestNumber(arg, ctx, days),
					);
					return sql<number>`public.nova_case_math(${expr.fn}, ARRAY[${sql.join(operands)}]::float8[])`;
				}
			}
			if (expr.kind === "call" && expr.fn === "substr")
				return utf16Text(compileCaseSubstring(expr.args, ctx));
			if (
				expr.kind === "call" &&
				ctx.reading !== "search" &&
				CASE_UTF16_REWRITE_CALLS.has(expr.fn)
			)
				return utf16Text(compileCaseUtf16Rewrite(expr.fn, expr.args, ctx));
			if (
				expr.kind === "call" &&
				ctx.reading !== "search" &&
				CASE_SELECTION_CALLS.has(expr.fn)
			) {
				const first = compileCaseTextArgument(expr.fn, expr.args[0], ctx);
				if (expr.fn === "count-selected")
					return sql<number>`cardinality(public.nova_device_selection(${first}))`;
				const trimmed = sql`public.nova_device_utf16_java_trim(${compileCaseTextArgument(expr.fn, expr.args[1], ctx)})`;
				return sql<boolean>`public.nova_device_utf16_index(${JAVA_SPACE} || ${first} || ${JAVA_SPACE}, ${JAVA_SPACE} || ${trimmed} || ${JAVA_SPACE}) >= 0`;
			}
			if (expr.kind === "call" && expr.fn === "string-length") {
				const selected = printedColumnChoice(expr.args[0], ctx, true);
				if (selected) return sql<number>`octet_length(${selected}) / 2`;
				if (carriesCaseUtf16(expr.args[0]))
					return sql<number>`coalesce(octet_length(${compileCaseUtf16(expr.args[0], ctx)}) / 2, 0)`;
				const value =
					ctx.caseDatumPosition === undefined
						? compileTextOperand(expr.args[0], ctx)
						: caseNodeTestText(expr.args[0], ctx);
				return sql<number>`coalesce(octet_length(public.nova_device_utf16((${value})::text)) / 2, 0)`;
			}
			if (expr.kind === "call" && expr.fn === "string") {
				const caseLeaf = submissionCaseLeafOperand(expr);
				if (caseLeaf?.node.facet.role === "modified-at")
					return eb.fn.coalesce(
						eb.cast(
							compileDeviceDay({ kind: "term", term: caseLeaf }, ctx),
							"text",
						),
						eb.val(""),
					);
				const answer = caseLeaf ?? submittedAnswerOperand(expr);
				if (answer !== undefined)
					return eb.fn.coalesce(compileTerm(answer, ctx), eb.val(""));
				const value = expr.args[0];
				const spelling =
					printedColumnChoice(value, ctx) ??
					(isNumericOperand(value, ctx)
						? caseScalarText(value, ctx)
						: compileDeviceTextExpression(value, ctx));
				return sql<string>`coalesce((${spelling})::text, '')`;
			}
			if (
				expr.kind === "call" &&
				expr.fn === "position" &&
				expr.args.length === 0 &&
				ctx.caseDatumPosition !== undefined
			)
				return eb.cast<number>(ctx.caseDatumPosition, "float8");
			if (
				expr.kind === "call" &&
				expr.fn === "distinct-values" &&
				ctx.reading !== "search"
			) {
				// A sequence read as one value: a device shows a column as
				// `string(...)` of it (`Text.java::ensureCacheIsParsed`), and
				// `FunctionUtils.java::toString` fails on a sequence, whatever it
				// holds. A consumer of the sequence (`join`, `index-of`) reads it
				// through `compileCaseSequence` and never reaches here.
				const sequence = compileCaseSequence(expr, ctx);
				return sql<string>`public.nova_device_text_argument(to_jsonb((${sequence})::text[]), 'string')`;
			}
			const repeat = formPositionField(expr)?.uuid;
			const position =
				repeat === undefined
					? undefined
					: ctx.bindings.formRepeatPositions?.get(repeat);
			if (position !== undefined) return eb.val(position);
			throw new Error(
				compilerBugMessage({
					where: "compileExpression",
					invariant: `a \`${expr.kind}\` read reached a server record query`,
					detail:
						"The profiles with a Postgres target keep this read out; in a CSQL slot it appears only inside a runtime segment, which the fold evaluates in the browser first.",
				}),
			);
		}
		default: {
			const _exhaustive: never = expr;
			throw new Error(
				unhandledKindMessage({
					where: "compileExpression",
					family: "DomainExpression",
					received: (_exhaustive as { kind?: unknown })?.kind ?? _exhaustive,
					knownKinds: [
						"term",
						"today",
						"now",
						"id-of",
						"acting-user",
						"unowned",
						"date-add",
						"date-coerce",
						"datetime-coerce",
						"double",
						"arith",
						"concat",
						"coalesce",
						"if",
						"switch",
						"count",
						"format-date",
						"table-lookup",
					],
				}),
			);
		}
	}
}

/** The values a selection (`coalesce`, `if`, `switch`, `cond`) can return. */
function selectedValues(expr: DomainExpression): readonly DomainExpression[] {
	switch (expr.kind) {
		case "coalesce":
			return expr.values;
		case "if":
			return [expr.then, expr.else];
		case "switch":
			return [...expr.cases.map((branch) => branch.then), expr.fallback];
		case "call":
			return expr.fn === "cond"
				? selectedValues(conditionalBranches(expr.args))
				: [];
		default:
			return [];
	}
}

/**
 * A selection whose values Core holds as a number in one and as text or a
 * yes or no in another: `coalesce(0 div 0, 'b')`, which form logic, a case
 * change's text write and a list's row test admit. Core returns the chosen
 * value as it is (`XpathCoalesceFunc.java::evalBody`, `XPathIfFunc`), so the
 * row's value is text in one row and a number in the next; Postgres can give
 * a column one type only, and would cast `'b'` to a number. The selection
 * compiles through the held-class carrier (`compileCaseScalar`) and reads as
 * Core's `FunctionUtils.java::toString` of the value it chose. A date stays
 * with the temporal branch rules (`temporalBranchPromotions`).
 */
function choosesBetweenHeldClasses(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): boolean {
	const values = selectedValues(expr);
	if (values.length === 0) return false;
	const classes = new Set<string>();
	const query = recordQueryContextFor(ctx);
	for (const value of values) {
		if (
			value.kind === "term" &&
			value.term.kind === "literal" &&
			value.term.value === null
		)
			continue;
		const held = heldTypeOf(value, query);
		const scalar =
			held === undefined || held === "sequence"
				? undefined
				: typeof held === "object"
					? held.nodes
					: held;
		if (scalar === undefined || scalar === "date") return false;
		classes.add(scalar);
	}
	return classes.has("number") && classes.size > 1;
}

/** A row test can choose unlike scalar types, even inside another
 * selection. A single SQL type for the whole expression would convert
 * some rows before the comparison. Only numeric types share a reading. */
export function mixedCaseScalars(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): boolean {
	if (
		ctx.operandPosition !== "case-node-test" ||
		(value.kind !== "if" &&
			value.kind !== "switch" &&
			value.kind !== "coalesce" &&
			!(value.kind === "call" && (value.fn === "cond" || value.fn === "sleep")))
	)
		return false;
	const query = recordQueryContextFor(ctx);
	// A nested selection may have no single type. An enclosing branch
	// with a known type can hide that, so inspect only the result leaves.
	const classes = new Set<string>();
	const scalar = (output: DomainExpression): boolean => {
		if (output.kind === "call" && output.fn === "sleep" && output.args[1])
			return scalar(output.args[1]);
		const choices = selectedValues(output);
		if (choices.length) return choices.every(scalar);
		if (
			output.kind === "term" &&
			output.term.kind === "literal" &&
			output.term.value === null
		)
			return true;
		const type = scalarDataType(typeOf(output, query)?.data);
		if (type === undefined) return false;
		classes.add(type === "int" ? "decimal" : type);
		return true;
	};
	return scalar(value) && classes.size > 1;
}

/** Core holds a case leaf as text even when authors use the property
 * numerically. A selection can return that leaf or a calculated number.
 * Carry both native scalar kinds through the selection until a consumer
 * asks for text, arithmetic, or equality. A device reading also needs the
 * reverse direction: a Text calculation can hold a number, and a generated
 * update may be text or blank even when its other results are numbers.
 * A replayed Boolean also decides how both operands of a comparison read.
 * Keep the native reading separate from the SQL type of the value itself. */
export function canReturnNumericCaseText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	use: "value" | "comparison" | "text" = "value",
): boolean {
	if (expr.kind === "call" && expr.fn === "index-of") return true;
	if (expr.kind === "call" && expr.fn === "sleep" && expr.args[1] !== undefined)
		return canReturnNumericCaseText(expr.args[1], ctx, use);
	switch (expr.kind) {
		case "id-of":
			return generatedScalar(expr, ctx) !== undefined;
		case "term": {
			// An annotation tells storage which values fit. The form prints
			// the literal itself, so only its value decides whether Core
			// sees a number or quoted text, including in a membership test.
			if (expr.term.kind === "literal")
				return (
					use === "comparison" &&
					ctx.reading !== "search" &&
					expr.term.data_type !== undefined &&
					(typeof expr.term.value === "number") !== isNumericOperand(expr, ctx)
				);
			if (expr.term.kind === "form-node")
				return (
					generatedScalar(expr, ctx) !== undefined ||
					(use === "comparison" &&
						isSubmissionCaseLeaf(expr.term) &&
						expr.term.node.facet.role === "property")
				);
			if (expr.term.kind === "field") {
				const held = recordFieldHeld(expr.term, ctx);
				if (held === "string") return isNumericOperand(expr, ctx);
				if (held === "boolean") return use !== "value";
				return (
					use !== "value" &&
					ctx.reading !== "search" &&
					held === "number" &&
					!isNumericOperand(expr, ctx)
				);
			}
			if (expr.term.kind !== "prop") return false;
			const type = storedTextDataType(expr.term, ctx);
			return type === "decimal" || type === "int";
		}
		case "project":
			return (
				readChosenCaseProperty(expr) !== undefined &&
				isNumericOperand(expr, ctx)
			);
		default:
			return selectedValues(expr).some((value) =>
				canReturnNumericCaseText(value, ctx, use),
			);
	}
}

/** An unanswered field unpacks as empty text. A calculation returning NaN
 * still holds a number until a form node wraps it (Recalculate.wrapData). */
function blankAnswer(expr: DomainExpression, ctx: ExpressionCompileContext) {
	if (expr.kind !== "term" || expr.term.kind !== "field") return false;
	const answers = formAnswersFor(expr.term, ctx.bindings);
	const value = answers?.get(expr.term.uuid);
	return value === "" || value === null;
}

/** A choice list can share a branch with ordinary text. Follow the possible
 * results, since the first branch alone can give the expression its type. */
export function canReturnMultiSelect(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): boolean {
	return needsScalarProjection(expr, ctx, "choices");
}

/** A quoted date or clock reaches the device as written. The storage
 * type must not add seconds or move a timestamp to the session zone. */
function quotedTemporal(term: Literal) {
	return (
		typeof term.value === "string" &&
		(term.data_type === "date" ||
			term.data_type === "time" ||
			term.data_type === "datetime")
	);
}

/** Project each leaf before combining branches. A SQL array cannot share
 * a type with text. Casting a timestamp uses the session's time zone and
 * casting a calendar day can change the stored spelling of its year.
 * A custom time in Search Results also keeps its original text for display
 * and ordering. A time comparison still compares clock values. */
function needsScalarProjection(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	mode: "choices" | "device-text" | "stored-day" | "stored-column",
): boolean {
	const stored = mode === "stored-day" || mode === "stored-column";
	if (expr.kind === "now") return mode === "device-text";
	if (expr.kind === "call" && expr.fn === "sleep" && expr.args[1])
		return needsScalarProjection(expr.args[1], ctx, mode);
	if (expr.kind === "term" && expr.term.kind === "literal")
		return (
			(!stored && expr.term.data_type === "multi_select") ||
			(mode === "device-text" && quotedTemporal(expr.term))
		);
	if (expr.kind === "term" && expr.term.kind === "field")
		return (
			(mode !== "choices" && calculatedDayAnswer(expr, ctx) !== undefined) ||
			(!stored && holdsMultipleChoices(expr.term, ctx))
		);
	if (expr.kind === "term" && expr.term.kind === "prop") {
		if (
			mode === "device-text" &&
			readingCaseMetadataType(
				expr.term.property,
				ctx.reading,
				ctx.searchResultStorage,
			) === "datetime"
		)
			return true;
		const data = storedTextDataType(expr.term, ctx);
		if (
			mode !== "choices" &&
			mode !== "stored-day" &&
			ctx.reading === "results" &&
			data === "time"
		)
			return true;
		if (stored) return data === "date";
		return (
			data === "multi_select" ||
			(mode === "device-text" && (data === "datetime" || data === "date"))
		);
	}
	if (expr.kind === "project") {
		const data = scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data);
		const resultTime =
			mode !== "stored-day" && ctx.reading === "results" && data === "time";
		if (stored) {
			if (data !== "date" && !resultTime) return false;
			const chosen = readChosenCaseProperty(expr);
			return (
				(ctx.reading === "results" && !!singleSearchResultProperty(expr)) ||
				(!!chosen && !RESERVED_SCALAR_COLUMN_BY_PROPERTY.has(chosen.property))
			);
		}
		return (
			data === "multi_select" ||
			(mode === "device-text" &&
				(data === "datetime" || data === "date" || resultTime))
		);
	}
	return selectedValues(expr).some((value) =>
		needsScalarProjection(value, ctx, mode),
	);
}

/** XPathPathExpr unpacks a SelectMultiData as one space-separated string.
 * Compile each result branch as a scalar before SQL combines it with text. */
export function multiSelectComparisonText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	if (ctx.reading === "search" || !canReturnMultiSelect(expr, ctx)) return;
	return deviceSelectionText(expr, ctx);
}

/** Comparison reads the wire spelling of each arm, including a quoted
 * literal. Only selected() requires the reached value itself to be text. */
export function deviceSelectionText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	return sql<string>`coalesce((${compileCaseScalar(expr, ctx)}) #>> '{}', '')`;
}

/** A Hidden Value can submit 1 or 0 while its node holds BooleanData.
 * An unanswered question has no Boolean to cast. */
function booleanScalar(expr: DomainExpression, ctx: ExpressionCompileContext) {
	if (blankAnswer(expr, ctx)) return sql`null::jsonb`;
	return sql`to_jsonb((${compileExpression(expr, ctx)})::boolean)`;
}

function compileScalarBranches(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	branch: typeof compileCaseScalar,
) {
	// A predicate that compares one operand in several arms (`in`'s items,
	// `between`'s bounds) reads it here, not through `compileExpression`:
	// share it the same way.
	const sharing = sharingScope(ctx.sharedOperands, expr);
	if (sharing !== undefined)
		return sharedOperandRead(sharing, expr, operandRow(ctx), (enclosing) =>
			branch(expr, { ...ctx, sharedOperands: enclosing }),
		);
	if (expr.kind === "call" && expr.fn === "index-of")
		return compileCaseIndexOf(expr.args, ctx);
	return compileSelection(expr, ctx, branch, true);
}

function compileSelection(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	branch: typeof compileCaseScalar,
	heldValue: boolean,
) {
	if (expr.kind === "call" && expr.fn === "cond")
		return compileCond(expr.args, ctx, branch);
	if (expr.kind === "call" && expr.fn === "sleep")
		return compileSleep(expr.args, ctx, branch);
	if (expr.kind === "if")
		return compileIf(expr.cond, expr.then, expr.else, ctx, branch);
	if (expr.kind === "switch")
		return compileSwitch(expr.on, expr.cases, expr.fallback, ctx, branch);
	if (expr.kind === "coalesce")
		return compileCoalesce(expr.values, ctx, branch, heldValue);
}

/** selected() checks the answer chosen by a branch, not the expression
 * that chooses it. Keep the ordinary comparison and switch compilers. */
function compileSelectionScalar(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const choice = compileScalarBranches(expr, ctx, compileSelectionScalar);
	if (choice) return choice;
	const value = compileScalarLeaf(expr, ctx);
	const held = heldTypeOf(expr, recordQueryContextFor(ctx));
	const scalar = typeof held === "object" ? held.nodes : held;
	// A date has a printable spelling but is not a string. Keep a
	// non-string tag until the check runs. A blank node has no date.
	if (scalar !== "date") return value;
	if (blankAnswer(expr, ctx)) return sql`null::jsonb`;
	return sql`jsonb_build_array(${value})`;
}

/** The device text check is volatile, so an invalid answer fails only
 * if the worker reaches it. */
export function compileSelectionText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	return sql<string>`public.nova_device_text_argument(${compileSelectionScalar(expr, ctx)}, 'selected')`;
}

export function compileCaseScalar(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	return (
		compileScalarBranches(expr, ctx, compileCaseScalar) ??
		compileScalarLeaf(expr, ctx)
	);
}

/** Core evaluates the printed literal and the submitted answer before
 * storage coerces either of them. Direct tests and path filters must see
 * the same class and spelling, even when the field or literal has a type. */
function deviceAnswerOrLiteral(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> | undefined {
	if (ctx.reading === "search" || expr.kind !== "term") return;
	const term = expr.term;
	const day = calculatedDayAnswer(expr, ctx);
	if (day !== undefined) return sql`to_jsonb(${day}::text)`;
	if (term.kind === "literal") {
		if (term.value === null) return sql`null::jsonb`;
		return typeof term.value === "number"
			? sql`jsonb_build_array(${term.value}::float8)`
			: sql`to_jsonb(${String(term.value)}::text)`;
	}
	if (term.kind === "field" && holdsMultipleChoices(term, ctx)) {
		// Join an actual choice array once. Keep the spaces in a calculated string.
		const text = readOnce(
			"choice_answer",
			compileTerm(term, ctx, "comparison"),
			caseLeafJsonText,
		);
		return sql`to_jsonb(${text})`;
	}
}

function compileScalarLeaf(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const answer = deviceAnswerOrLiteral(expr, ctx);
	if (answer) return answer;
	const generated = generatedScalar(expr, ctx);
	if (generated) return unpackGeneratedScalar(generated);
	if (
		expr.kind === "term" &&
		expr.term.kind === "literal" &&
		expr.term.value === null
	)
		return sql`null::jsonb`;
	if (expr.kind === "term" && expr.term.kind === "prop")
		return sql`to_jsonb((${compileStoredText(expr.term, ctx)})::text)`;
	if (expr.kind === "project") {
		if (
			ctx.reading === "results" &&
			singleSearchResultProperty(expr) &&
			canReturnMultiSelect(expr, ctx)
		)
			return sql`to_jsonb((${compileReadingText(expr, ctx)})::text)`;
		const chosen = readChosenCaseProperty(expr);
		if (chosen)
			return sql`to_jsonb((${compileChosenCaseProperty(chosen, ctx, "stored-text")})::text)`;
	}
	const held =
		expr.kind === "term" && expr.term.kind === "field"
			? recordFieldHeld(expr.term, ctx)
			: undefined;
	if (held === "string")
		return sql`to_jsonb((${compileExpression(expr, ctx)})::text)`;
	if (
		held === "boolean" ||
		isConditionArm(expr) ||
		(expr.kind === "call" &&
			heldTypeOf(expr, recordQueryContextFor(ctx)) === "boolean")
	)
		return booleanScalar(expr, ctx);
	if (held === "number" || isNumericOperand(expr, ctx)) {
		if (blankAnswer(expr, ctx)) return sql`null::jsonb`;
		// The tag survives a missing numeric result (Core's NaN). An absent
		// case leaf is instead a blank string. JSONB represents both with
		// SQL NULL if the type distinction is discarded here.
		return sql`jsonb_build_array((${compileCast(expr, "numeric", ctx)})::float8)`;
	}
	const value =
		deviceCalculatedDayText(expr, ctx) ?? compileExpression(expr, ctx);
	return sql`to_jsonb((${value})::text)`;
}

/** The printer sees a call as one leaf. Even a stable call that returns
 * text can be printed as a typed clock and sent through format-date. */
function returnsClockCall(value: DomainExpression): boolean {
	if (value.kind === "call") return value.fn === "sleep" || value.fn === "cond";
	if (value.kind === "datetime-coerce") return returnsClockCall(value.value);
	return selectedValues(value).some(returnsClockCall);
}

/** A Results formula reads clock fields even on an indexed or local case
 * that only has a Date. An ordinary formula compares the original values
 * directly even on XML rows that carry timestamps. Use the printed test
 * whenever a typed SQL comparison would collapse these two readings. */
function needsPrintedClock(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): boolean {
	if (ctx.reading === "search") return false;
	const printsClock = (ctx.printedCaseRoot ?? ctx.reading) === "results";
	const holdsClock = !holdsCaseDates(ctx.reading, ctx.searchResultStorage);
	return printsClock !== holdsClock && returnsModificationTime(value);
}

function returnsModificationTime(value: DomainExpression): boolean {
	if (value.kind === "term")
		return (
			value.term.kind === "prop" && value.term.property === "last_modified"
		);
	if (value.kind === "project")
		return (
			singleSearchResultProperty(value)?.value.property === "last_modified"
		);
	if (value.kind === "datetime-coerce")
		return returnsModificationTime(value.value);
	if (value.kind === "call" && value.fn === "sleep" && value.args[1])
		return returnsModificationTime(value.args[1]);
	return selectedValues(value).some(returnsModificationTime);
}

/** The printer compares moments, days or the values as written. When
 * different kinds of value meet, the last of these needs the class Core
 * actually chose. Ordinary property comparisons keep their indexes. */
export function compileDeviceComparison(
	left: DomainExpression,
	operator: ComparisonOperator,
	right: DomainExpression,
	ctx: ExpressionCompileContext,
): Expression<SqlBool> | undefined {
	if (ctx.reading === "search") return undefined;
	const mixed = mixedCaseScalars(left, ctx) || mixedCaseScalars(right, ctx);
	const printedClock =
		needsPrintedClock(left, ctx) || needsPrintedClock(right, ctx);
	// A quoted year and a case year can name the same day and still be
	// distinct to XPathEqExpr. Keep date ordering on its typed path.
	const calendar =
		returnsCalculatedDay(left, ctx) ||
		returnsCalculatedDay(right, ctx) ||
		(operator === "=" &&
			(needsScalarProjection(left, ctx, "stored-day") ||
				needsScalarProjection(right, ctx, "stored-day")));
	if (
		!mixed &&
		!printedClock &&
		!calendar &&
		!(
			drawsPerCaseRowCheck(left) ||
			drawsPerCaseRowCheck(right) ||
			returnsClockCall(left) ||
			returnsClockCall(right) ||
			(left.kind !== "term" && suppliesDatetimeConversion(left, ctx)) ||
			(right.kind !== "term" && suppliesDatetimeConversion(right, ctx))
		)
	)
		return undefined;
	const types = recordQueryContextFor(ctx, "printed");
	const a = instantOperand(left, types);
	const b = instantOperand(right, types);
	const plan = comparisonPlan(operator === "=" ? "eq" : "lt", a, b);
	if (
		calendar &&
		plan === "bare" &&
		operator === "=" &&
		left.kind === "term" &&
		right.kind === "term"
	) {
		// A restored day and a quoted day are already strings. A common
		// property filter needs neither JSON tags nor numeric coercion.
		const dayText = (value: Extract<DomainExpression, { kind: "term" }>) => {
			const term = value.term;
			if (term.kind === "literal" && typeof term.value === "string")
				return eb.val(term.value);
			if (term.kind === "prop" && storedTextDataType(term, ctx) === "date")
				return compileStoredText(term, ctx);
		};
		const lhs = dayText(left);
		const rhs = dayText(right);
		if (lhs && rhs)
			return sql<SqlBool>`coalesce(${lhs}, '') = coalesce(${rhs}, '')`;
	}
	if ((mixed || calendar || printedClock) && plan === "bare")
		return compileHeldComparison(left, operator, right, ctx);
	if (printedClock && plan === "day") {
		// The printed comparison still uses the held values. Only a pair
		// of readable timestamps can require repeated clock visits. A
		// single day-only leaf on either side rules out instant parsing.
		let replayClock = false;
		if (drawsPerCaseRowCheck(left) || drawsPerCaseRowCheck(right)) {
			const held = recordQueryContextFor(ctx);
			const lhs = instantOperand(left, held);
			const rhs = instantOperand(right, held);
			replayClock = comparesInstants(
				comparisonPlan(operator === "=" ? "eq" : "lt", lhs, rhs),
				lhs,
				rhs,
			);
		}
		return compileHeldComparison(left, operator, right, ctx, replayClock);
	}
	// A restored day has no clock on the device. Keep the typed
	// viewer-midnight comparison when either side has no field spelling.
	if (!comparesInstants(plan, a, b)) return undefined;
	return compareInstantMicros(
		compileInstantMicros(a, left, ctx),
		operator,
		compileInstantMicros(b, right, ctx),
	);
}

function comparesInstants(
	plan: ReturnType<typeof comparisonPlan>,
	left: InstantOperand,
	right: InstantOperand,
) {
	return (
		plan === "lowered" &&
		!unlowerableLeaves(left).length &&
		!unlowerableLeaves(right).length
	);
}

function scaledDayMicros(days: AliasableExpression<unknown>) {
	return sql`((${days})::float8 * 86400000000::float8)`;
}

/** An arm reads the parsed instant, not just the text supplied to it.
 * Offer that complete value to the shared scope of in and between. */
function compileInstantMicros(
	operand: InstantOperand,
	source: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const drawn = drawsPerCaseRowCheck(source);
	const sharing = drawn ? undefined : sharingScope(ctx.sharedOperands, source);
	if (sharing !== undefined)
		return sharedOperandRead(sharing, source, operandRow(ctx), (enclosing) =>
			compileInstantMicros(operand, source, {
				...ctx,
				sharedOperands: enclosing,
			}),
		);
	if (operand.kind === "leaf") {
		const spelling = instantLeafSpelling(operand, "operand");
		switch (spelling.kind) {
			case "count":
				return sql`${spelling.micros}::float8`;
			case "scaled-days":
				return scaledDayMicros(compileExpression(spelling.value, ctx));
			case "as-written":
				return caseNodeTestNumber(spelling.value, ctx);
		}
	}
	const operations = instantOperations(ctx);
	if (drawn)
		return readInstantFields(
			"micros",
			operations,
			ctx.instantIteration,
			(instantIteration) =>
				clockRead(ctx, instantIteration, source, (inner) =>
					instantText(operand, inner, "branch"),
				),
		);
	return bindOnce(
		"stable_instant",
		instantText(operand, ctx, "branch"),
		(value) => instantFieldMicros(operations, value),
	);
}

function compareInstantMicros(
	left: AliasableExpression<unknown>,
	operator: ComparisonOperator,
	right: AliasableExpression<unknown>,
): Expression<SqlBool> {
	const ordered = (value: AliasableExpression<unknown>) =>
		sql<number>`nullif(${value}, 'NaN'::float8)`;
	const x = ordered(left);
	const y = ordered(right);
	const result =
		operator === "=" ? deviceNumbersEqual(x, y) : eb(x, operator, y);
	return sql<SqlBool>`coalesce(${result}, false)`;
}

function instantOperations(
	ctx: ExpressionCompileContext,
): InstantFields<AliasableExpression<unknown>> {
	return {
		...instantSql,
		clock: (value, part) => {
			const instant = bareClockInstant(sql`(${value})::jsonb`, ctx);
			// Each field is its own format-date call. An absent instant
			// contributes empty text even if another draw supplies the
			// rest of the offset.
			const pattern = part === "zone" ? "%Z" : part === "hour" ? "%H" : "%M";
			return afterWait(
				ctx,
				sql`coalesce(${formatInstant(instant, pattern, ctx)}, '')`,
			);
		},
	};
}

/** The branch that supplies a field is chosen anew at every use. The
 * classification has already distributed any conversion over the branches.
 * Keep the original compiler's short circuits and numeric guards. */
function instantText(
	operand: InstantOperand,
	ctx: ExpressionCompileContext,
	place: "branch" | "coalesced" | "value",
): AliasableExpression<unknown> {
	switch (operand.kind) {
		case "if": {
			const { cond, then, else: otherwise } = operand.source;
			return compileIf(cond, then, otherwise, ctx, (value, inner) =>
				instantText(
					value === then ? operand.whenTrue : operand.whenFalse,
					inner,
					place,
				),
			);
		}
		case "switch": {
			const { on, cases, fallback } = operand.source;
			const branches = new Map(
				cases.map((entry, i) => [entry.then, operand.cases[i]]),
			);
			return compileSwitch(on, cases, fallback, ctx, (value, inner) =>
				instantText(branches.get(value) ?? operand.fallback, inner, place),
			);
		}
		case "coalesce": {
			const branches = new Map(
				operand.source.values.map((value, i) => [value, operand.values[i]]),
			);
			return compileCoalesce(operand.source.values, ctx, (value, inner) => {
				const branch = branches.get(value);
				if (!branch) throw new Error("A fallback has no matching instant.");
				return instantText(
					branch,
					inner,
					place === "value" ? "value" : "coalesced",
				);
			});
		}
	}
	if (place === "value" && coercesToDay(operand))
		return sql`to_char(${compileDeviceDay(operand.value, ctx)}, 'YYYY-MM-DD')`;
	const spelling = instantLeafSpelling(
		operand,
		place === "value" ? "coalesced" : place,
	);
	const suffix = place === "value" ? "T00:00:00.000Z" : "T00:00:00Z";
	const text = (value: DomainExpression, context = ctx) =>
		value.kind === "call" && returnsClockCall(value)
			? deviceTemporalText(value, context)
			: sql`coalesce((${heldComparisonText(value, context, false) ?? compileDeviceTextExpression(value, context)})::text, '')`;
	// The first read is a blank test. Parse only the selected read.
	const guarded = (
		value: DomainExpression,
		reads: 2 | 3,
		source: (inner: ExpressionCompileContext) => AliasableExpression<unknown>,
		present: (
			held: AliasableExpression<unknown>,
		) => AliasableExpression<unknown>,
	) => {
		const blank = (held: AliasableExpression<unknown>) => {
			// A day number's array always holds a number, even when [null]
			// represents NaN. A clock's array can hold an absent Date.
			if (spelling.kind === "midnight" && spelling.of === "day-number")
				return sql`coalesce(${held} #>> '{}', '') = ''`;
			return sql`coalesce(case when jsonb_typeof(${held}) = 'array'
				then ${held}->>0 else ${held} #>> '{}' end, '') = ''`;
		};
		const chosen = (held: AliasableExpression<unknown>) =>
			afterWait(ctx, present(held));
		if (drawsPerCaseRowCheck(value))
			return readGuardedInstant(
				ctx.instantIteration,
				reads,
				(iteration) => clockRead(ctx, iteration, value, source),
				blank,
				chosen,
			);
		return bindOnce(
			"guarded_instant",
			source(ctx),
			(held) => sql`case when ${blank(held)} then '' else ${chosen(held)} end`,
		);
	};
	// Both typed spellings print coalesce(value, '') to unpack a node.
	// Core evaluates value once in the eager pass and again for selection.
	// In a blank guard the test has already made a separate read.
	const unpack = (
		value: DomainExpression,
		read: (inner: ExpressionCompileContext) => AliasableExpression<unknown>,
	) => (drawsPerCaseRowCheck(value) ? clockPair(ctx, value, read) : read(ctx));
	switch (spelling.kind) {
		case "literal-text":
			return sqlTextValue(spelling.text);
		case "own-text":
			return text(spelling.value);
		case "typed-text": {
			const value = spelling.value;
			const format = (instant: AliasableExpression<unknown>) =>
				formatInstant(instant, INSTANT_TEXT_PATTERN, ctx);
			const read = (inner: ExpressionCompileContext) =>
				heldClockValue(value, inner);
			if (place === "value")
				return guarded(value, 3, read, (held) =>
					format(bareClockInstant(held, ctx)),
				);
			// A typed call may pass through text. The inserted coalesce
			// selects the held value before format-date parses any text.
			return format(
				value.kind === "call"
					? bareClockInstant(unpack(value, read), ctx)
					: unpack(value, (inner) =>
							compileDateFormattingInstant(value, inner),
						),
			);
		}
		case "text-or-midnight":
			if (drawsPerCaseRowCheck(spelling.value))
				return clockPair(
					ctx,
					spelling.value,
					(inner) => sql`(${text(spelling.value, inner)})::text`,
					(value, lengthSource) =>
						textOrMidnight(instantOperations(ctx), value, suffix, lengthSource),
				);
			return readOnce("instant_text", text(spelling.value), (source) =>
				textOrMidnight(instantOperations(ctx), source, suffix),
			);
		case "midnight": {
			const atMidnight = (day: AliasableExpression<unknown>) =>
				sql`concat((${day})::text, ${suffix}::text)`;
			if (spelling.of === "day-number") {
				// Inside a branch the printer calls date(value). Core reads
				// a restored property as text even when its schema says int.
				// Only a computed number counts days from the epoch.
				const read = (inner: ExpressionCompileContext) =>
					compileCaseNodeTestValue(spelling.value, inner, "comparison");
				const present = (held: AliasableExpression<unknown>) =>
					atMidnight(deviceDayText(caseDateFromHeld(held, ctx, "day")));
				return spelling.guarded
					? guarded(spelling.value, 2, read, present)
					: bindOnce("midnight_number", read(ctx), (held) =>
							afterWait(ctx, present(held)),
						);
			}
			const value = (inner: ExpressionCompileContext) => {
				if (spelling.of === "typed-date")
					return compileFormatDate(spelling.value, "%Y-%m-%d", inner);
				return text(spelling.value, inner);
			};
			const typed = spelling.of === "typed-date";
			if (spelling.guarded && typed)
				return guarded(
					spelling.value,
					3,
					(inner) => heldMidnightDay(spelling.value, inner),
					(held) =>
						atMidnight(
							deviceDayText(
								sql`case when jsonb_typeof(${held}) = 'string' then (${held} #>> '{}')::date end`,
							),
						),
				);
			if (spelling.guarded)
				return guarded(
					spelling.value,
					2,
					(inner) => sql`to_jsonb((${value(inner)})::text)`,
					(held) => atMidnight(sql`(${held} #>> '{}')`),
				);
			return atMidnight(typed ? unpack(spelling.value, value) : value(ctx));
		}
		default:
			throw new Error(
				"An instant without a text spelling reached a device field read.",
			);
	}
}

/** The guard compares the original day with ''. Core's date(NaN) is
 * numeric and passes that test. Only the inner coalesce discards it,
 * leaving the midnight suffix. Hold the number tag or the absolute day
 * until the chosen read is formatted on the device calendar. */
function heldMidnightDay(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const selected = compileSelection(value, ctx, heldMidnightDay, true);
	if (selected) return selected;
	if (value.kind === "date-coerce") {
		if (
			usesCaseDateText(value.value, ctx) ||
			isNumericOperand(value.value, ctx)
		)
			return compileCaseCopyDate(value.value, ctx, "held-day");
		if (readsCalendarDay(value.value, ctx))
			return heldMidnightDay(value.value, ctx);
	}
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	const instant = compileDateFormattingInstant(value, ctx);
	return sql`to_jsonb((${javaLocalTimestamp(zone, instant)})::date)`;
}

/** A date() or format-date() reads the worker's local spelling. Even a
 * stable conversion can supply text without an offset. Core reads that
 * clock in the worker's zone, while an instant comparison assumes UTC. */
function deviceLocalInstant(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	deviceReading = false,
	dateClock = false,
): AliasableExpression<unknown> | undefined {
	if (ctx.reading === "search") return undefined;
	const drawn = drawsPerCaseRowCheck(value);
	const passed = returnsClockCall(value);
	const converted = suppliesDatetimeConversion(value, ctx);
	// A selection can return a quoted offset unchanged. Casting the
	// selected value before the device reads it loses that spelling.
	const hasTimestampLiteral = (node: DomainExpression): boolean =>
		node.kind === "term"
			? node.term.kind === "literal" && node.term.data_type === "datetime"
			: selectedValues(node).some(hasTimestampLiteral);
	if (
		!drawn &&
		!passed &&
		!converted &&
		!(
			(dateClock || hasTimestampLiteral(value)) &&
			readingTemporalType(value, ctx) === "datetime"
		)
	)
		return undefined;
	const operand = instantOperand(value, recordQueryContextFor(ctx));
	if (!mayHoldInstantText(operand)) {
		// A typed clock receives no deviceInstantText correction on the
		// wire. A pass-through call or a conversion of a Date to timestamp
		// text can nevertheless give the reader a string to parse.
		return (passed || converted) &&
			readingTemporalType(value, ctx) === "datetime"
			? bareClockInstant(heldClockValue(value, ctx), ctx, dateClock)
			: undefined;
	}
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	if (!drawn && !deviceReading) {
		// Even a quoted datetime literal goes through the device's
		// positional offset, binary64 seconds and local wall-clock parse.
		const parse = (source: AliasableExpression<unknown>) =>
			bindOnce("stamp", source, (text) =>
				bindOnce(
					"wall",
					afterWait(ctx, compileCaseCopiedClock(text, zone)),
					(wall) =>
						afterWait(
							ctx,
							javaWallInstant(
								zone,
								compileCaseCopiedClock(
									stableLocalFields(text, wall, zone),
									zone,
								),
							),
						),
				),
			);
		// A Date selected beside quoted text is still a Date. The
		// device tests its day string for an offset but hands the Date
		// itself back to format-date in the unzoned arm. Reparsing a
		// local hour here can choose a different instant at a DST fold.
		if (
			operand.kind !== "leaf" &&
			instantLeaves(operand).some(
				(leaf) =>
					leaf.class === "typed" ||
					(leaf.class === "day-only" && leaf.held === "date"),
			)
		)
			return bindOnce("selected_clock", heldClockValue(value, ctx), (held) =>
				afterWait(
					ctx,
					sql`case when jsonb_typeof(${held}) = 'array'
					then ${heldDateInstant(held, zone, dateClock)}
					else ${parse(sql`(${held} #>> '{}')`)} end`,
				),
			);
		return parse(deviceTemporalText(value, ctx, !dateClock));
	}
	if (deviceReading)
		return bareClockInstant(heldClockValue(value, ctx), ctx, dateClock);
	// A string operation sees only the day of a Date. A clock and the
	// unzoned fallback receive the held Date itself, even on a fresh read.
	return readInstantFields(
		{
			corrected: (text) =>
				afterWait(
					ctx,
					javaWallInstant(zone, compileCaseCopiedClock(text, zone)),
				),
			unchanged: (held) =>
				bareClockInstant(sql`(${held})::jsonb`, ctx, dateClock),
		},
		instantOperations(ctx),
		ctx.instantIteration,
		(iteration, clock) =>
			clockRead(ctx, iteration, value, (inner) =>
				bindOnce(
					"source_clock",
					heldClockValue(value, inner),
					(held) =>
						sql`case when ${clock} then ${held}::text
						when jsonb_typeof(${held}) = 'array' then ${formatInstant(heldDateInstant(held, zone, false), "%Y-%m-%d", ctx)}
						else ${held} #>> '{}' end`,
				),
			),
	);
}

/** Keep the selected value in the representation the reader needs. A
 * pass-through function does not apply the consumer's date conversion. */
function clockSelection(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	branch: typeof heldClockValue,
): AliasableExpression<unknown> | undefined {
	switch (value.kind) {
		case "if":
			return compileIf(value.cond, value.then, value.else, ctx, branch);
		case "switch":
			return compileSwitch(value.on, value.cases, value.fallback, ctx, branch);
		case "coalesce":
			return compileCoalesce(
				value.values,
				ctx,
				branch,
				branch === heldClockValue,
			);
		case "call":
			if (value.fn === "cond") return compileCond(value.args, ctx, branch);
			if (value.fn === "sleep") return compileSleep(value.args, ctx, branch);
			break;
	}
}

/** Core's bare format-date receives either a Date or text. Keep a Date's
 * instant in a one-element array so that even a repeated wall hour keeps
 * its original offset. An emitted datetime conversion instead supplies a
 * string, which need not name a date in an unselected eager argument. */
function heldClockValue(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const selected = clockSelection(value, ctx, heldClockValue);
	if (selected !== undefined) return selected;
	const held = heldTypeOf(value, recordQueryContextFor(ctx));
	if (
		value.kind !== "datetime-coerce" &&
		(typeof held === "object" ? held.nodes : held) === "date"
	)
		return sql`jsonb_build_array(${compileDateFormattingInstant(value, ctx)})`;
	return sql`to_jsonb((${deviceTemporalText(value, ctx, true)})::text)`;
}

function heldDateInstant(
	held: AliasableExpression<unknown>,
	zone: string,
	roundDate: boolean,
) {
	const instant = sql`(${held}->>0)::timestamptz`;
	return roundDate
		? javaWallInstant(
				zone,
				sql`date_trunc('day', ${javaLocalTimestamp(zone, instant)})`,
			)
		: instant;
}

/** FunctionUtils.expandDateSafe leaves a Date alone. For text it calls
 * DateUtils.parseDateTime, which shifts an offset's clock to the reader's
 * zone but copies it into the day that the author wrote. */
function bareClockInstant(
	value: AliasableExpression<unknown>,
	ctx: ExpressionCompileContext,
	roundDate = false,
): AliasableExpression<unknown> {
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	return bindOnce("bare_clock", value, (held) => {
		const clock = compileCaseCopiedClock(sql`(${held} #>> '{}')`, zone);
		const date = heldDateInstant(held, zone, roundDate);
		return afterWait(
			ctx,
			sql`case when jsonb_typeof(${held}) = 'array'
			then ${date} else ${javaWallInstant(zone, clock)} end`,
		);
	});
}

/** The local clock conversion sees the value as written. A quoted literal
 * retains its own offset or lack of one. Only an explicit conversion
 * canonicalizes the branches before testing for a written zone. */
function deviceTemporalText(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	clock = false,
): AliasableExpression<unknown> {
	if (value.kind === "datetime-coerce")
		return instantText(
			instantOperand(value, recordQueryContextFor(ctx)),
			ctx,
			"value",
		);
	const selected = clockSelection(value, ctx, (child, inner) =>
		deviceTemporalText(child, inner, clock),
	);
	if (selected !== undefined) return selected;
	const held = heldTypeOf(value, recordQueryContextFor(ctx));
	if ((typeof held === "object" ? held.nodes : held) === "date") {
		return compileFormatDate(
			value,
			clock ? INSTANT_TEXT_PATTERN : "%Y-%m-%d",
			ctx,
		);
	}
	const text =
		heldComparisonText(value, ctx, false) ??
		compileDeviceTextExpression(value, ctx);
	return sql`coalesce((${text})::text, '')`;
}

/** Core compares the value the chosen branch actually held. A Date's ISO
 * calendar day is its equality text and converts to its whole day number
 * under toNumeric. A quoted timestamp remains text, hence unordered. */
export function compileHeldComparison(
	left: DomainExpression,
	operator: ComparisonOperator,
	right: DomainExpression,
	ctx: ExpressionCompileContext,
	replayClock = false,
): Expression<SqlBool> {
	// An ordinary list compares a system date by day. On an XML Search
	// result that same operand can still choose a fresh timestamp.
	// Keep its fallback visits even though the comparison never asks the
	// instant parser for its fields. Only result arms inherit this reading.
	const reading = (value: DomainExpression): CaseNodeReading =>
		replayClock && needsPrintedClock(value, ctx)
			? "clock-comparison"
			: "comparison";
	if (operator === "=")
		return caseScalarEquality(
			compileCaseNodeTestValue(left, ctx, reading(left)),
			compileCaseNodeTestValue(right, ctx, reading(right)),
			ctx,
		);
	// Postgres orders NaN above all other numbers, including in a calculated
	// column or a case datum where deviceNumber otherwise keeps it intact.
	const ordered = (value: DomainExpression) =>
		sql<number>`nullif(${caseNodeTestNumber(value, ctx, reading(value))}, 'NaN'::float8)`;
	return eb(ordered(left), operator, ordered(right));
}

type CaseNodeReading =
	| "whole"
	| "fractional"
	| "unpacked-fractional"
	| "comparison"
	| "clock-comparison"
	| "coerced"
	| "clock-coerced"
	| "column-units"
	| "column";

/** A bare comparison sees a literal's quoted spelling, the device's case
 * or fixture text, and a Date's viewer-local day. An XML Search result
 * carries HQ's timestamp for last_modified. An indexed result holds
 * a Date. No session-zone timestamp cast supplies this text. */
function heldComparisonText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	date: boolean,
): AliasableExpression<unknown> | undefined {
	if (expr.kind === "term") {
		const term = expr.term;
		const answer = calculatedDayAnswer(expr, ctx);
		if (answer !== undefined) return eb.val(answer);
		if (term.kind === "literal" && typeof term.value === "string")
			return eb.val(term.value);
		if (term.kind === "table-column")
			return compileLookupColumnTerm(term, ctx, "text");
		if (term.kind === "prop") {
			if (ctx.reading === "results")
				return compileDeviceTextExpression(expr, propertyRow(term, ctx));
			if (!RESERVED_SCALAR_COLUMN_BY_PROPERTY.has(term.property))
				return compileStoredText(term, ctx);
		}
	}
	if (expr.kind === "table-lookup")
		return compileTableLookup(expr, ctx, "text");
	if (expr.kind === "project") {
		if (ctx.reading === "results" && singleSearchResultProperty(expr))
			return compileReadingText(expr, ctx);
		const chosen = readChosenCaseProperty(expr);
		if (chosen && !RESERVED_SCALAR_COLUMN_BY_PROPERTY.has(chosen.property))
			return compileChosenCaseProperty(chosen, ctx, "stored-text");
	}
	if (date) return sql`to_char(${compileDeviceDay(expr, ctx)}, 'YYYY-MM-DD')`;
}

/** An explicit conversion to a date and time prints a value on the
 * device (datetimeCoerceValue). Its text remains text when the surrounding
 * comparison is bare. Branches have already selected their own leaf. */
function heldCoercedText(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const operand = instantOperand(
		{ kind: "datetime-coerce", value },
		recordQueryContextFor(ctx),
	);
	if (operand.kind !== "leaf")
		throw new Error(
			compilerBugMessage({
				where: "heldCoercedText",
				invariant: "a date and time branch reached a scalar comparison",
			}),
		);
	if (
		!coercesToDay(operand) &&
		(drawsPerCaseRowCheck(value) || returnsClockCall(value))
	)
		return instantText(operand, ctx, "value");
	if (operand.class === "literal-instant") {
		const text = literalInstantText(operand.literal.value);
		if (text === undefined)
			throw new Error(
				compilerBugMessage({
					where: "heldCoercedText",
					invariant: "a date and time literal has no device spelling",
				}),
			);
		return sqlTextValue(text);
	}
	if (
		operand.class === "typed" ||
		(operand.class === "unknown" && operand.held === "date")
	)
		return compileFormatDate(value, INSTANT_TEXT_PATTERN, ctx);
	if (operand.class === "epoch-days" || operand.class === "coerced-date-typed")
		return instantText(operand, ctx, "value");
	const text =
		heldComparisonText(value, ctx, coercesToDay(operand)) ??
		compileDeviceTextExpression(value, ctx);
	if (operand.class === "coerced-date-text")
		return sql`nullif((${text})::text, '') || 'T00:00:00.000Z'`;
	if (operand.class === "coerced-text")
		return bindOnce(
			"coerced_value",
			eb.cast(text, "text"),
			(v) =>
				sql`case when length(${v}) = 10 then ${v} || 'T00:00:00.000Z' else ${v} end`,
		);
	return text;
}

/** Core's XPath brackets use the result's held class, even when separate
 * branches return different classes. Keep that class until membership is
 * evaluated. The number wrapper also keeps NaN separate from a blank node. */
function compileCaseNodeTestValue(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	reading?: CaseNodeReading,
	columnRefs?: ReadonlyMap<DomainExpression, RawBuilder<unknown>>,
): AliasableExpression<unknown> {
	// Pass these references only to output alternatives. Conditions and
	// the operands of a conversion always need their actual values.
	const ref = columnRefs?.get(expr);
	if (ref) return ref;
	if (columnRefs && reading === "column-units") {
		const parts = printedColumnParts(expr);
		if (parts)
			return packedColumnText(
				parts.map((part) =>
					compileCaseNodeTestValue(part, ctx, reading, columnRefs),
				),
			);
	}
	// For in and between, share the whole selected value including
	// its tag. Each comparison then applies its own conversion.
	const comparing = reading === "comparison" || reading === "clock-comparison";
	const sharing = comparing && sharingScope(ctx.sharedOperands, expr);
	if (sharing)
		return sharedOperandRead(sharing, expr, operandRow(ctx), (enclosing) =>
			compileCaseNodeTestValue(
				expr,
				{ ...ctx, sharedOperands: enclosing },
				reading,
			),
		);
	const branch: BranchCompiler = (value, inner, _promote, unpack) =>
		compileCaseNodeTestValue(
			value,
			inner,
			unpack && reading === "fractional" ? "unpacked-fractional" : reading,
			columnRefs,
		);
	const column = reading === "column" || reading === "column-units";
	const lexical = comparing || column;
	const coerced = reading === "coerced" || reading === "clock-coerced";
	const replayClock =
		reading === "clock-comparison" || reading === "clock-coerced";
	const comparison = lexical || coerced;
	const truth = (value: DomainExpression, inner = ctx) =>
		compileScalarTest(value, inner, comparison ? "comparison" : undefined);
	if (comparison && expr.kind === "datetime-coerce")
		return compileCaseNodeTestValue(
			expr.value,
			ctx,
			replayClock ? "clock-coerced" : "coerced",
		);
	// The same predicate can stand in a plain WHERE or in a positional
	// bracket. Let compileComparison apply its held reading in both.
	if (
		(column && isConditionArm(expr)) ||
		("heldCoreComparison" in expr && expr.heldCoreComparison)
	)
		return sql`to_jsonb((${compileExpression(expr, ctx)})::boolean)`;
	if (expr.kind === "eq" || expr.kind === "neq") {
		// A bracket still compares moments when that is what the printer
		// lowered. The predicate compiler uses typed equality for stable
		// operands and reads each field for a draw. Comparing the bracket's
		// held strings here would separate equivalent timestamp spellings.
		const types = recordQueryContextFor(ctx, "printed");
		if (
			comparisonPlan(
				expr.kind,
				instantOperand(expr.left, types),
				instantOperand(expr.right, types),
			) === "lowered"
		)
			return sql`to_jsonb((${compileExpression(expr, ctx)})::boolean)`;
		const left = compileCaseNodeTestValue(expr.left, ctx);
		const right = compileCaseNodeTestValue(expr.right, ctx);
		const equals = caseScalarEquality(left, right, ctx);
		return expr.kind === "eq"
			? sql`to_jsonb(${equals})`
			: sql`to_jsonb(not (${equals}))`;
	}
	if (expr.kind === "and" || expr.kind === "or") {
		const all = expr.kind === "and";
		const result = expr.clauses.reduceRight<Expression<SqlBool>>(
			(next, clause) => {
				const condition = truth(clause);
				// JavaRosa does not evaluate a later clause after the result is known.
				return all
					? sql<SqlBool>`case when ${condition} then ${next} else false end`
					: sql<SqlBool>`case when ${condition} then true else ${next} end`;
			},
			sql<SqlBool>`${all}::boolean`,
		);
		return sql`to_jsonb(${result})`;
	}
	if (expr.kind === "not") return sql`to_jsonb(not (${truth(expr.clause)}))`;
	if (expr.kind === "call" && expr.fn === "boolean" && expr.args.length === 1)
		return sql`to_jsonb(${truth(expr.args[0])})`;
	if (expr.kind === "if")
		return compileIf(
			expr.cond,
			expr.then,
			expr.else,
			ctx,
			branch,
			comparison ? compileCondTest : truth,
		);
	if (expr.kind === "switch")
		return compileSwitch(expr.on, expr.cases, expr.fallback, ctx, branch);
	if (expr.kind === "coalesce")
		return column
			? compileColumnCoalesce(expr.values, ctx, branch)
			: compileCoalesce(expr.values, ctx, branch, true, replayClock);
	if (expr.kind === "call" && expr.fn === "index-of")
		return compileCaseIndexOf(expr.args, ctx);
	// The printer distributes an explicit conversion over if, switch and
	// coalesce. It converts the whole result of sleep or cond, so its blank
	// guard and formatter must each evaluate the call.
	if (coerced) return sql`to_jsonb((${heldCoercedText(expr, ctx)})::text)`;
	if (expr.kind === "call" && expr.fn === "cond")
		return compileCaseNodeTestValue(
			conditionalBranches(expr.args),
			ctx,
			reading,
			columnRefs,
		);
	if (expr.kind === "call" && expr.fn === "sleep")
		return compileSleep(expr.args, ctx, (value, inner) =>
			compileCaseNodeTestValue(value, inner, reading),
		);
	const answer = deviceAnswerOrLiteral(expr, ctx);
	if (answer) return answer;
	const generated = generatedScalar(expr, ctx);
	if (generated) return unpackGeneratedScalar(generated);
	const held = heldTypeOf(expr, recordQueryContextFor(ctx));
	const scalar = typeof held === "object" ? held.nodes : held;
	if (
		reading === "column-units" &&
		(expr.kind === "concat" || expr.kind === "call") &&
		scalar === "string" &&
		carriesCaseUtf16(expr)
	) {
		// A substring in one argument can end halfway through a character
		// completed by the next argument. Keep those units through selection.
		// A missing or empty word must still fall through in coalesce.
		return bindOnce(
			"chosen_units",
			compileCaseUtf16(expr, ctx),
			(units) =>
				sql`case when octet_length(${units}) > 0 then jsonb_build_object('units', encode(${units}, 'hex')) end`,
		);
	}
	if (column && needsScalarProjection(expr, ctx, "device-text"))
		return sql`to_jsonb((${compileDeviceTextExpression(expr, ctx)})::text)`;
	if (
		lexical ||
		(reading === undefined &&
			ctx.reading !== "search" &&
			calculatedDay(expr, ctx))
	) {
		// A positional equality also sees Core's numeric NaN from
		// date(NaN). A SQL date cast would make it a missing date.
		const day = deviceCalculatedDayText(expr, ctx, "comparison");
		if (day !== undefined)
			return bindOnce(
				"compared_day",
				day,
				(d) =>
					sql`case when ${d} = 'NaN' then jsonb_build_array(${d})
						when ${unroundableDay(d)} then jsonb_build_object('unroundedDay', ${d})
						else to_jsonb(${dateAnswerText(d)}) end`,
			);
		const text = heldComparisonText(expr, ctx, scalar === "date");
		if (text !== undefined) return sql`to_jsonb((${text})::text)`;
	} else if (scalar === "date" && reading) {
		// Core's toDouble sees the nodeset before toNumeric unpacks it.
		// Only a Date passed directly can contribute a fractional day.
		const days =
			reading === "whole" ||
			(reading === "fractional" && typeof held === "object")
				? "whole"
				: "fractional";
		return sql`jsonb_build_array(${compileNumberDate(expr, ctx, days)})`;
	}
	if (scalar === "boolean") return booleanScalar(expr, ctx);
	// A number read as a device number. A bound answer reaches the cast as
	// text, gated by the branch that reads it (`numericBranchOperand`): a
	// parameter the cast typed `float8` would fail to bind a blank answer even
	// where no branch reads it, and a constant cast in an untaken branch would
	// fail as Postgres plans the read.
	if (scalar === "number") {
		// An unanswered numeric question unpacks as blank before any
		// arithmetic, including a final write no other bind reads.
		if (blankAnswer(expr, ctx)) return sql`null::jsonb`;
		return sql`jsonb_build_array((${numericBranchOperand(compileExpression(expr, ctx), ctx)})::float8::text)`;
	}
	return sql`to_jsonb((${compileDeviceTextExpression(expr, ctx)})::text)`;
}

/** Test the selected scalar once. A generated case value and a selection
 * containing it can hold a number even when their declared type is Text. */
export function compileScalarTest(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	reading?: "comparison",
): RawBuilder<SqlBool> {
	return bindOnce(
		"tested_value",
		compileCaseNodeTestValue(expr, ctx, reading),
		caseDatumScalarTruth,
	);
}

function caseDatumScalarTruth(value: AliasableExpression<unknown>) {
	return sql<SqlBool>`(case jsonb_typeof(${value})
		when 'boolean' then (${value} #>> '{}')::boolean
		when 'array' then abs(coalesce(nullif((${value}->>0)::float8, 'NaN'::float8), 0)) > 1e-12
		else coalesce(${value} #>> '{}', '') <> '' end)`;
}

function caseNodeTestNumber(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	reading?: CaseNodeReading,
): RawBuilder<number> {
	return bindOnce(
		"numeric_test_value",
		compileCaseNodeTestValue(expr, ctx, reading),
		(value) => caseScalarNumber(value, ctx),
	);
}

function compileCaseNumericFunction(
	fn: "number" | "int" | "abs" | "ceiling" | "floor" | "round",
	operand: DomainExpression,
	ctx: ExpressionCompileContext,
): RawBuilder<number> {
	const wholeDays = fn === "number" || fn === "int";
	const number = caseNodeTestNumber(
		operand,
		ctx,
		wholeDays ? "whole" : "fractional",
	);
	switch (fn) {
		case "number":
			return number;
		case "int":
			return sql<number>`trunc(${number})`;
		case "abs":
			return sql<number>`abs(${number})`;
		case "ceiling":
			return sql<number>`ceil(${number})`;
		case "floor":
			return sql<number>`floor(${number})`;
		case "round":
			return sql<number>`floor(public.nova_device_float_math('+', ${number}, 0.5::float8))`;
	}
}

function compileNumberDate(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	dateNumber: "whole" | "fractional",
) {
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	const instant =
		dateNumber === "fractional" && expr.kind === "date-coerce"
			? compileDateFormattingInstant(expr, ctx)
			: ctx.reading !== "search" && calculatedDay(expr, ctx)
				? javaWallInstant(zone, sql`(${formattingDay(expr, ctx)})::timestamp`)
				: compilePinnedInstant(compileExpression(expr, ctx), zone);
	const epoch = sql`timestamp '1970-01-01'`;
	// The JVM sets the epoch even when Formplayer installs a browser zone.
	const epochZone = ctx.bindings.dayNumberEpoch === "utc" ? "UTC" : zone;
	if (dateNumber === "fractional") {
		const local = javaLocalTimestamp(epochZone, instant);
		return sql`(extract(epoch from (${local} - ${epoch})) / 86400)::float8`;
	}
	const local = javaLocalTimestamp(zone, instant);
	const midnight = javaWallInstant(zone, sql`date_trunc('day', ${local})`);
	const origin = javaWallInstant(epochZone, epoch);
	return sql`floor(extract(epoch from (${midnight} - ${origin})) / 86400 + 0.5)::float8`;
}

export function compileCaseDatumNodeTest(
	expr: DomainExpression,
	input: ExpressionCompileContext & { caseDatumPosition: Expression<number> },
): RawBuilder<SqlBool> {
	const ctx = withCaseChildren(expr, input);
	// Double.intValue() truncates toward zero, saturates the signed integer
	// bounds and maps NaN to zero. A SQL cast alone rounds fractions.
	return sql<SqlBool>`(select case jsonb_typeof(value)
		when 'boolean' then (value #>> '{}')::boolean
		when 'array' then ${ctx.caseDatumPosition} = trunc(greatest(-2147483648::float8,
			least(2147483647::float8, coalesce(nullif((value->>0)::float8, 'NaN'::float8), 0))))
		else false end
		from (select ${compileCaseNodeTestValue(expr, { ...ctx, operandPosition: "case-node-test" })} as value offset 0) as datum_test)`;
}

/** DateUtils.dateAdd rounds back through DateFields.check. A Julian
 * leap day that fails its Gregorian check returns Java null. Coalesce
 * can skip that value. A consumer that actually converts it must fail.
 * Only a calculated day gets this tag, never a quoted or stored string. */
function unroundableDay(day: AliasableExpression<unknown>) {
	return sql`(right(${day}, 6) = '-02-29' and not pg_input_is_valid(${day}, 'date'))`;
}

/** DateData and FunctionUtils.toString use the year of era as an integer.
 * Keep the padded calendar fields for validation and format-date(%Y). */
function dateAnswerText(label: AliasableExpression<unknown>) {
	return sql<string>`ltrim(${label}, '0')`;
}

/** A non-final fallback skips a day when dateAdd cannot rebuild midnight.
 * Preserve the original moment and the worker's offset through selection. */
function fallbackDayClock(
	moment: AliasableExpression<unknown>,
	ctx: ExpressionCompileContext,
) {
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	return bindOnce("projected_clock", moment, (value) => {
		const label = deviceDayText(javaLocalTimestamp(zone, value));
		return sql`case when ${value} < timestamptz '1582-10-16 00:00:00+00' then
			${bindOnce(
				"projected_label",
				label,
				(day) => sql`case when not ${unroundableDay(day)} then ${value} end`,
			)}
			else ${value} end`;
	});
}

function heldScalarText(value: AliasableExpression<unknown>) {
	return sql<string>`case when ${value}->>'unroundedDay' is not null
		then public.nova_device_date_text(${value}->>'unroundedDay')::text
		else ${value} #>> '{}' end`;
}

/** A computed number retains its numeric type, even when its value is NaN.
 * Raw case leaves enter numeric comparison through Core's text conversion. */
function caseScalarNumber(
	value: AliasableExpression<unknown>,
	ctx: ExpressionCompileContext,
) {
	const parsed = coreNumber(
		heldScalarText(value),
		ctx.bindings.viewerTimeZone,
		ctx.bindings.dayNumberEpoch,
	);
	return sql<number>`(case jsonb_typeof(${value})
		when 'boolean' then ((${value} #>> '{}')::boolean)::int::float8
		when 'array' then coalesce((${value}->>0)::float8, 'NaN'::float8)
		else ${parsed} end)`;
}

function usesCaseDateText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): boolean {
	return (
		ctx.reading !== "search" &&
		(canReturnNumericCaseText(expr, ctx) ||
			mixedCaseScalars(expr, ctx) ||
			scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data) === "text")
	);
}

type CaseDateProjection = "day" | "clock" | "held-day";

function compileCaseCopyDate(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	projection: CaseDateProjection = "day",
): AliasableExpression<unknown> {
	const source = mixedCaseScalars(expr, ctx)
		? compileCaseNodeTestValue(expr, ctx, "comparison")
		: compileCaseScalar(expr, ctx);
	return bindOnce("case_date", source, (value) =>
		afterWait(ctx, caseDateFromHeld(value, ctx, projection)),
	);
}

/** FunctionUtils.toDate on a single held value, after any blank guard. */
function caseDateFromHeld(
	value: AliasableExpression<unknown>,
	ctx: ExpressionCompileContext,
	projection: CaseDateProjection,
): AliasableExpression<unknown> {
	const text = sql`(${value} #>> '{}')`;
	const numeric = sql`nullif((${value}->>0)::float8, 'NaN'::float8)`;
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	const day = compileCoreDayNumber(
		numeric,
		ctx.reading,
		ctx.bindings.viewerTimeZone,
	);
	const dayValue = projection === "clock" ? sql`(${day})::timestamp` : day;
	const copiedClock = compileCaseCopiedClock(text, zone);
	const dateValue =
		projection === "clock"
			? copiedClock
			: sql`(${javaLocalTimestamp(zone, javaWallInstant(zone, copiedClock))})::date`;
	return projection === "held-day"
		? sql`case when jsonb_typeof(${value}) = 'array' then
			case when ${numeric} is null then jsonb_build_array('NaN'::text) else to_jsonb(${day}) end
			else to_jsonb(${dateValue}) end`
		: sql`case when jsonb_typeof(${value}) = 'array' then ${dayValue}
			else ${dateValue} end`;
}

/** Core shifts the clock of offset-bearing text into the device zone, then
 * copies the clock into the original authored calendar date. */
function compileCaseCopiedClock(
	text: AliasableExpression<unknown>,
	zone: string,
): AliasableExpression<unknown> {
	const parsed = sql.ref("date_parts.calendar_date");
	const clock = sql.ref("date_parts.source_clock");
	const offset = sql.ref("date_parts.offset_milliseconds");
	const provided = sql`((${parsed} + ${clock}) at time zone 'UTC') - (${offset} * interval '1 millisecond')`;
	const adjusted = javaLocalTimestamp(zone, provided);
	// The parser returns one row for a timestamp, zero for a blank.
	// Expose that bound at the scan. Its generic set-returning estimate
	// otherwise charges every use of a clock for a thousand conversions.
	return sql`(select ${parsed} + case when ${offset} is null then ${clock}
		else (${adjusted})::time end
		from public.nova_device_date_parts(${text}) as date_parts limit 1)`;
}

/** XPathEqExpr.testEquality checks either operand for a Boolean before
 * checking either for a Double. Ordering instead uses toNumeric directly. */
export function caseScalarEquality(
	left: AliasableExpression<unknown>,
	right: AliasableExpression<unknown>,
	ctx: ExpressionCompileContext,
) {
	const lhs = sql.ref("compared_case_values.lhs");
	const rhs = sql.ref("compared_case_values.rhs");
	return sql<SqlBool>`(select case
		when jsonb_typeof(lhs) = 'boolean' or jsonb_typeof(rhs) = 'boolean'
		then ${caseDatumScalarTruth(lhs)} = ${caseDatumScalarTruth(rhs)}
		when jsonb_typeof(lhs) = 'array' or jsonb_typeof(rhs) = 'array'
		then ${deviceNumbersEqual(caseScalarNumber(lhs, ctx), caseScalarNumber(rhs, ctx))}
		else coalesce(${heldScalarText(lhs)}, '') = coalesce(${heldScalarText(rhs)}, '') end
		from (select (${left}) as lhs, (${right}) as rhs offset 0) as compared_case_values)`;
}

/**
 * Core's equality of two numbers, `Math.abs(fa - fb) < 1.0e-12`
 * (`XPathEqExpr.java::testEquality`), on binary64: `3 * 0.07 = 0.21` holds
 * though the two doubles differ. Two numbers of opposite signs, one of them
 * at least 1 from zero, differ by at least 1, which the sign test answers
 * before Postgres could overflow the subtraction (Java's gives an infinity).
 * NaN or an infinity minus itself is never below the tolerance, as in Java;
 * a missing number (SQL `NULL`) answers `NULL`, false as Core's NaN is.
 */
export function deviceNumbersEqual(
	left: Expression<unknown>,
	right: Expression<unknown>,
): RawBuilder<SqlBool> {
	return sql<SqlBool>`(select case when sign(x) <> sign(y) and greatest(abs(x), abs(y)) >= 1 then false
			else abs(x - y) < 1e-12 end
		from (select (${left})::float8 as x, (${right})::float8 as y offset 0) as compared_numbers)`;
}

export function orderedCaseNumber(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	if (ctx.caseDatumPosition !== undefined)
		return sql<number>`nullif(${caseNodeTestNumber(expr, ctx)}, 'NaN'::float8)`;
	return sql<number>`(select nullif(${caseScalarNumber(sql.ref("case_value.v"), ctx)}, 'NaN'::float8)
		from (select (${compileCaseScalar(expr, ctx)}) as v offset 0) as case_value)`;
}

export function numericCaseValue(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	return sql<number>`(${orderedCaseNumber(expr, ctx)})::text::numeric`;
}

function javaIntOperand(expr: DomainExpression, ctx: ExpressionCompileContext) {
	return sql`trunc(greatest(-2147483648, least(2147483647,
		coalesce(${numericCaseValue(expr, ctx)}, 0))))::bigint`;
}

function caseNodeTestJavaInt32(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	return sql`trunc(greatest(-2147483648, least(2147483647,
		coalesce(nullif(${caseNodeTestNumber(expr, ctx, "whole")}, 'NaN'::float8), 0))))::int`;
}

function compileCaseJsonProperty(
	[input, property]: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
) {
	return sql`public.nova_device_json_property(${compileCaseUtf16Value(input, ctx)}, ${compileCaseUtf16Value(property, ctx)})`;
}

function compileCaseCompressedId(
	[input, growth, lead, body, width]: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
) {
	return sql`public.nova_device_id_compress(${caseNodeTestJavaInt32(input, ctx)},
		${compileCaseUtf16Value(growth, ctx)}, ${compileCaseUtf16Value(lead, ctx)},
		${compileCaseUtf16Value(body, ctx)}, ${caseNodeTestJavaInt32(width, ctx)})`;
}

/** Core rescopes each predicate to each candidate (EvaluationContext).
 * Correlate fresh draws at that depth, and key Android's held draws by
 * the same rows. A text array keeps nulls and arbitrary IDs distinct. */
function drawRow(ctx: ExpressionCompileContext) {
	const row = sql.ref<string>(`${ctx.anchorAlias}.case_id`);
	if (!ctx.drawRowKeys?.length && !ctx.instantIteration) return row;
	const keys = (ctx.drawRowKeys ?? []).map((key) => sql`${sql.ref(key)}::text`);
	// A nested conversion starts again for each field of its parent.
	// Include both positions in an Android draw held across pages.
	for (let field = ctx.instantIteration; field; field = field.parent)
		keys.push(sql`${field.step}::text`);
	return sql<string>`array[${row}, ${sql.join(keys)}]::text`;
}

/**
 * `random()` where a case list reads it, in the two slots the admission table
 * holds it in a record rule (`cells.ts`): a device list's filter, which tests
 * each case with it (`caseRowDraw`), and the calculated sort on any menu,
 * which orders by each case's value of it (`caseRowValueDraw`, a key
 * `postgres/sortKeys.ts::sortedBy` computes once per row). Core draws a fresh
 * value in [0, 1) each time it evaluates the call (`XPathRandomFunc.evalBody`),
 * as Postgres's `random()` does. A subquery that reads nothing of the row is
 * an InitPlan Postgres runs once for the whole read, which would draw once for
 * every case, so the draw reads the listed row's ID and runs again for each
 * row, bound (`readOnce`) or not.
 */
function compileCaseRowDraw(ctx: ExpressionCompileContext) {
	if (ctx.nextSortDraw) return heldSortNumber(ctx, ctx.nextSortDraw());
	return sql<number>`(random() + 0 * length(${drawRow(ctx)}))`;
}

/** Android filters and sorts the loaded entities again. Preview reads a
 * bounded SQL page each time, so reproduce each call's draw from its list
 * load, independent rule, call site and case. A base-36 ID also needs one
 * draw per character. Use 53 bits for a number strictly below one. */
function heldSortNumber(
	ctx: ExpressionCompileContext,
	salt: string,
	position = sql`0`,
) {
	return sql<number>`((hashtextextended(${salt}::text || ${drawRow(ctx)}, ${position}::bigint)
		& 9007199254740991) / 9007199254740992::float8)`;
}

/**
 * `sleep(ms, value)` where a case list reads it, in the same two slots as
 * `random()` (`cells.ts`). Core evaluates both arguments, waits
 * `FunctionUtils.toInt(ms).intValue()` milliseconds, and returns `value` as
 * it evaluated (`XPathSleepFunc.evalBody`): a blank, non-numeric or NaN wait
 * is 0, a fraction is truncated toward zero, a wait past the signed 32-bit
 * range saturates, and a negative one throws (`Thread.sleep`'s
 * IllegalArgumentException), which fails the list where the device reads that
 * case. The case store returns `value` compiled as its consumer compiles it,
 * and never waits: Preview's lists run in the database every Project shares,
 * where a pause per row would hold a serving connection for rows times the
 * wait. As in `XPathFuncExpr.evaluateArguments`, finish the duration and
 * then the value before rejecting a negative wait. A conversion inside
 * either argument can fail first. A conversion of the result comes later.
 */
function compileSleep(
	args: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
	compileValue: (
		value: DomainExpression,
		ctx: ExpressionCompileContext,
	) => AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	const [wait, value] = args;
	if (wait === undefined || value === undefined || args.length !== 2)
		throw new Error(
			compilerBugMessage({
				where: "compileSleep",
				invariant:
					"a `sleep` call reached the case store without two arguments",
				detail:
					"Core's parser refuses any other count (`XPathSleepFunc`'s arity check), and so does the commit gate.",
			}),
		);
	// In a bracket the candidate row can be absent even when the listed
	// case exists. Correlate a failure to that row as well as the case.
	const row = drawRow(ctx);
	const duration = caseNodeTestJavaInt32(wait, ctx);
	const result = afterWait(ctx, compileValue(value, ctx));
	// Keep both projections inside the reached branch. An inner deferred
	// failure stops the next argument or the outer wait, just as a throw
	// would. A negative duration on its own still evaluates the value.
	return bindOnce("sleep_duration", duration, (ms) =>
		bindOnce("sleep_result", result, (held) => {
			const accepted = ctx.deferredWait
				? sql<boolean>`case when ${ctx.deferredWait.failed} then false
					when ${ms} < 0 then ${ctx.deferredWait.mark} is null else true end`
				: bindOnce(
						"sleep_check",
						sql`case when ${ms} < 0 then ${SLEEP_NEGATIVE}::text || left(${row}, 0) else '0' end`,
						(check) => sql<boolean>`${check}::int = 0`,
					);
			return sql`case when ${accepted} then ${held} end`;
		}),
	);
}

/** Read the flag only after the operands or selector have been projected
 * behind OFFSET 0. A failed selector can look false, but Core stops there
 * before either branch (including a branch that would itself fail). */
function afterWait<T>(
	ctx: ExpressionCompileContext,
	value: AliasableExpression<T>,
): AliasableExpression<T> {
	return ctx.deferredWait
		? sql<T>`(case when not (${ctx.deferredWait.failed}) then (${value}) end)`
		: value;
}

/** A conversion may itself reject a blank or malformed argument. Let
 * the operand mark its row before deciding whether to convert it. */
function convertAfterWait(
	ctx: ExpressionCompileContext,
	operand: AliasableExpression<unknown>,
	convert: (
		value: AliasableExpression<unknown>,
	) => AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	return ctx.deferredWait
		? bindOnce("wait_input", operand, (value) => afterWait(ctx, convert(value)))
		: convert(operand);
}

/**
 * `uuid()` in the same two slots: Core draws a new version 4 identifier in
 * lower-case hexadecimal each time it evaluates the call
 * (`PropertyUtils.genUUID`), as `gen_random_uuid()` does. The draw reads the
 * listed row's ID for the reason `compileCaseRowDraw` gives: a slice of it
 * reads it once, and that binding would otherwise draw once for the read.
 */
function compileCaseRowUuid(ctx: ExpressionCompileContext) {
	const row = drawRow(ctx);
	if (ctx.nextSortDraw) {
		// The 128-bit draw keeps the version and variant bits of a UUIDv4.
		return bindOnce(
			"sort_uuid",
			sql`md5(${ctx.nextSortDraw()}::text || ${row})`,
			(hex) => sql<string>`overlay(
				overlay(${hex} placing '4' from 13)
				placing substr('89ab', 1 + (get_byte(decode(${hex}, 'hex'), 8) & 3), 1)
				from 17)::uuid::text`,
		);
	}
	return sql<string>`(gen_random_uuid()::text || substr(${row}, 1, 0))`;
}

/**
 * `uuid(n)`: Core draws `n` base-36 characters each time it evaluates the
 * call (`PropertyUtils.genGUID`), so a filter tests each case with an
 * identifier of its own. The series reads the anchor row's ID so Postgres
 * runs the subquery again for each row rather than once for the whole read,
 * as it would an InitPlan that reads nothing of the row. A length over
 * `PREVIEW_UUID_LENGTH_LIMIT` stops the read before the series starts
 * (`isUuidLengthOverLimitError`): the work grows with `n` for every case,
 * in the database every Project shares.
 */
function randomBase36(
	length: Expression<unknown>,
	ctx: ExpressionCompileContext,
) {
	const row = drawRow(ctx);
	const draw = ctx.nextSortDraw
		? heldSortNumber(ctx, ctx.nextSortDraw(), sql`digits.ordinal`)
		: sql`random()`;
	const size = afterWait(
		ctx,
		sql`case when uuid_length.n > ${sql.lit(PREVIEW_UUID_LENGTH_LIMIT)}
			then (${UUID_TOO_LONG}::text || left(${row}, 0))::bigint else uuid_length.n end`,
	);
	return sql<string>`(select coalesce(string_agg(
		substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 1 + floor(${draw} * 36)::int, 1), ''), '')
		from (select ${length} + 0 * length(${row}) as n offset 0) as uuid_length
		cross join lateral generate_series(1::bigint, ${size}) as digits(ordinal))`;
}

function carriesCaseUtf16(expr: DomainExpression): boolean {
	return (
		(expr.kind === "call" &&
			(expr.fn === "substr" ||
				expr.fn === "join" ||
				expr.fn === "id-compress" ||
				expr.fn === "json-property" ||
				CASE_UTF16_REWRITE_CALLS.has(expr.fn))) ||
		expressionChildren(expr).some(
			(child) => child.kind === "expression" && carriesCaseUtf16(child.value),
		)
	);
}

function utf16Text(value: AliasableExpression<unknown>) {
	return sql<string>`public.nova_device_utf16_text(${value})`;
}

function concatCaseUtf16(
	parts: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
) {
	if (parts.length === 0) return sql`''::bytea`;
	return sql`(${sql.join(
		parts.map(
			(part) =>
				sql`coalesce(${printedColumnChoice(part, ctx, true) ?? compileCaseUtf16(part, ctx)}, ''::bytea)`,
		),
		sql` || `,
	)})`;
}

function compileCaseUtf16(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	if (expr.kind === "concat") return concatCaseUtf16(expr.parts, ctx);
	if (expr.kind === "call" && expr.fn === "substr")
		return compileCaseSubstring(expr.args, ctx);
	if (expr.kind === "call" && expr.fn === "join")
		return compileCaseJoin(expr.args, ctx);
	if (expr.kind === "call" && expr.fn === "id-compress")
		return compileCaseCompressedId(expr.args, ctx);
	if (expr.kind === "call" && expr.fn === "json-property")
		return compileCaseJsonProperty(expr.args, ctx);
	if (expr.kind === "call" && CASE_UTF16_REWRITE_CALLS.has(expr.fn))
		return compileCaseUtf16Rewrite(expr.fn, expr.args, ctx);
	if (expr.kind === "call" && expr.fn === "cond")
		return compileCond(expr.args, ctx, compileCaseUtf16);
	if (expr.kind === "call" && expr.fn === "sleep")
		return compileSleep(expr.args, ctx, compileCaseUtf16);
	if (
		expr.kind === "call" &&
		expr.fn === "string" &&
		carriesCaseUtf16(expr.args[0])
	)
		return (
			printedColumnChoice(expr.args[0], ctx, true) ??
			compileCaseUtf16(expr.args[0], ctx)
		);
	if (expr.kind === "if")
		return compileIf(expr.cond, expr.then, expr.else, ctx, compileCaseUtf16);
	if (expr.kind === "switch")
		return compileSwitch(
			expr.on,
			expr.cases,
			expr.fallback,
			ctx,
			compileCaseUtf16,
		);
	if (expr.kind === "coalesce")
		return compileCoalesce(expr.values, ctx, compileCaseUtf16);
	// A sibling substring can route the entire concatenation through
	// UTF-16. Use the same case spelling here as in the text-only path.
	if (
		ctx.reading !== "search" &&
		expr.kind === "term" &&
		expr.term.kind === "prop"
	)
		return sql`public.nova_device_utf16((${compileDeviceTextExpression(expr, ctx)})::text)`;
	const value =
		ctx.caseDatumPosition === undefined
			? caseScalarText(expr, ctx)
			: caseNodeTestText(expr, ctx);
	return sql`public.nova_device_utf16(${value})`;
}

/** Compile the sequence a consumer actually sees. A direct case path
 * contributes one element per present node, in restore or results order.
 * A scalar string splits on ASCII spaces only when the function calls
 * Core's getSequence, never in join's variadic scalar arguments. */
function compileCaseSequence(
	source: DomainExpression,
	ctx: ExpressionCompileContext,
	stringsOnly = false,
): AliasableExpression<unknown> | undefined {
	if (source.kind === "call" && source.fn === "distinct-values") {
		const sequence =
			compileCaseSequence(source.args[0], ctx) ??
			sql`public.nova_device_selection(${compileCaseTextArgument("distinct-values", source.args[0], ctx)})`;
		return sql`array(
			select token from unnest(${sequence}) with ordinality as tokens(token, position)
			group by token order by min(position)
		)`;
	}
	const projection = caseSequencePropertyRows(source);
	if (!projection) return undefined;
	const local = projection.rows.source === "casedb";
	const scope =
		local && ctx.restrictWorkerToRestore
			? {
					...ctx,
					reading: "casedb" as const,
					restrictToRestoreScope: ctx.restrictWorkerToRestore,
				}
			: ctx;
	const { query, value, order, rowAlias } = compileCasePropertyRows(
		projection,
		scope,
		true,
	);
	const leaf = projection.value;
	const name = leaf.kind === "restored-property" ? leaf.name : leaf.property;
	const tokens =
		stringsOnly &&
		holdsCaseDates(
			local ? "casedb" : scope.reading,
			scope.searchResultStorage,
		) &&
		!(leaf.kind === "restored-property" && leaf.attribute) &&
		(name === "date_opened" || name === "last_modified")
			? sql`null::bytea`
			: sql`public.nova_device_utf16(coalesce(${value}::text, ''))`;
	return sql`array(${query
		.select(tokens.as("token"))
		.orderBy(order)
		.orderBy(sql.ref(`${rowAlias}.opened_on`))
		.orderBy(sql.ref(`${rowAlias}.case_id`))})`;
}

/** Zero-based Double or empty string, as opposed to a number with a
 * sentinel value. Its consumer can distinguish those held classes. */
function compileCaseIndexOf(
	args: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
) {
	const [source, item] = args;
	const sequence =
		compileCaseSequence(source, ctx, true) ??
		sql`public.nova_device_selection(${compileCaseTextArgument("index-of", source, ctx)})`;
	const key = compileCaseUtf16Value(item, ctx);
	const find = (needle: Expression<unknown>) => sql`coalesce((
		select jsonb_build_array((position - 1)::float8)
		from unnest(${sequence}) with ordinality as tokens(token, position)
		where token = ${needle} order by position limit 1
	), to_jsonb(''::text))`;
	// XPathIndexOfFunc evaluates the item even for an empty sequence.
	return bindOnce("index_item", key, find);
}

function compileCaseBooleanCall(
	fn: string,
	args: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
): RawBuilder<SqlBool> {
	const [first, second] = args;
	if (fn === "boolean") return compileScalarTest(first, ctx);
	if (fn === "checklist" || fn === "weighted-checklist")
		return compileCaseChecklist(fn, args, ctx);
	const text = sql`coalesce(${compileCaseUtf16Value(first, ctx)}, ''::bytea)`;
	if (fn === "boolean-from-string")
		return sql<SqlBool>`(select translate(public.nova_device_utf16_text(source), 'TRUE', 'true') in ('true', '1')
			from (select coalesce(${text}, ''::bytea) as source offset 0) as boolean_text)`;
	const other = sql`coalesce(${compileCaseUtf16Value(second, ctx)}, ''::bytea)`;
	if (fn === "contains")
		return sql<SqlBool>`public.nova_device_utf16_index(${text}, ${other}) >= 0`;
	return sql<SqlBool>`(select case when octet_length(source) < octet_length(suffix) then false
			else substring(source from octet_length(source) - octet_length(suffix) + 1) = suffix end
		from (select ${text} as source, ${other} as suffix offset 0) as checked)`;
}

function compileCaseChecklist(
	fn: "checklist" | "weighted-checklist",
	[min, max, ...factors]: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
): RawBuilder<SqlBool> {
	const number = (expr: DomainExpression) =>
		caseNodeTestNumber(expr, ctx, "whole");
	const truth = (expr: DomainExpression) => compileScalarTest(expr, ctx);
	const oneFlag = (factor: DomainExpression) => {
		const column = compileCaseChecklistColumn(factor, ctx, "flag");
		return column === undefined
			? truth(factor)
			: sql`coalesce((select item from unnest(${column}) as scalar(item)), false)`;
	};
	const oneWeight = (factor: DomainExpression) => {
		const column = compileCaseChecklistColumn(factor, ctx, "weight");
		return column === undefined
			? number(factor)
			: sql`coalesce((select item from unnest(${column}) as scalar(item)), 'NaN'::float8)`;
	};
	if (fn === "checklist") {
		const whole = (expr: DomainExpression) => caseNodeTestJavaInt32(expr, ctx);
		const flags =
			(factors.length === 1 &&
				compileCaseChecklistColumn(factors[0], ctx, "flag")) ||
			sql`array[${sql.join(factors.map(oneFlag))}]::boolean[]`;
		return sql<SqlBool>`(select (minimum < 0 or total >= minimum) and (maximum < 0 or total <= maximum)
			from (select ${whole(min)} as minimum, ${whole(max)} as maximum offset 0) as limits
			cross join lateral (select count(*) as total from unnest(${flags}) as factors(enabled) where enabled) as checked)`;
	}
	const projected =
		factors.length === 2 && factors.every(caseSequencePropertyRows);
	const flags = projected
		? compileCaseChecklistColumn(factors[0], ctx, "flag")
		: sql`array[${sql.join(factors.filter((_, index) => index % 2 === 0).map(oneFlag))}]::boolean[]`;
	const weights = projected
		? compileCaseChecklistColumn(factors[1], ctx, "weight")
		: sql`array[${sql.join(factors.filter((_, index) => index % 2 === 1).map(oneWeight))}]::float8[]`;
	return sql<SqlBool>`public.nova_device_weighted_checklist(${number(min)}, ${number(max)}, ${flags}, ${weights}, ${factors.length > 0})`;
}

function compileCaseChecklistColumn(
	source: DomainExpression,
	ctx: ExpressionCompileContext,
	kind: "flag" | "weight",
) {
	const projection = caseSequencePropertyRows(source);
	if (!projection) return undefined;
	const scope =
		projection.rows.source === "casedb"
			? {
					...ctx,
					reading: "casedb" as const,
					restrictToRestoreScope:
						ctx.restrictWorkerToRestore ?? ctx.restrictToRestoreScope,
				}
			: ctx;
	const { query, value, rowAlias, rowContext, order } = compileCasePropertyRows(
		projection,
		scope,
		true,
	);
	const leaf = projection.value;
	const property = leaf.kind === "prop" ? leaf.property : leaf.name;
	const date =
		holdsCaseDates(rowContext.reading, rowContext.searchResultStorage) &&
		!(leaf.kind === "restored-property" && leaf.attribute) &&
		(property === "date_opened" || property === "last_modified");
	const contribution =
		kind === "flag"
			? sql`coalesce(${value}::text, '') <> ''`
			: date
				? compileNumberDate(
						{
							kind: "term",
							term: { kind: "restored-property", name: property },
						},
						rowContext,
						"whole",
					)
				: coreNumber(
						value,
						rowContext.bindings.viewerTimeZone,
						rowContext.bindings.dayNumberEpoch,
					);
	return sql`array(${query
		.select(contribution.as("contribution"))
		.orderBy(order)
		.orderBy(sql.ref(`${rowAlias}.opened_on`))
		.orderBy(sql.ref(`${rowAlias}.case_id`))})`;
}

/** A Search projection and a literal separator already consist of whole
 * characters. Aggregate those directly at the final text boundary. Inside
 * a UTF-16 operation keep the byte sequence until its caller presents it. */
function compileCaseJoinText(
	args: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
) {
	const [separator, source] = args;
	const projection = args.length === 2 && searchResultPropertyRows(source);
	if (
		projection &&
		separator.kind === "term" &&
		separator.term.kind === "literal" &&
		typeof separator.term.value === "string"
	) {
		const { query, value, order, rowAlias } = compileCasePropertyRows(
			projection,
			ctx,
			true,
		);
		return query.select(
			sql<string>`coalesce(string_agg(coalesce(${value}::text, ''), ${separator.term.value}::text
				order by ${order}, ${sql.ref(`${rowAlias}.opened_on`)}, ${sql.ref(`${rowAlias}.case_id`)}), '')`.as(
				"joined",
			),
		);
	}
	return utf16Text(compileCaseJoin(args, ctx));
}

function compileCaseJoin(
	args: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
) {
	const [separator, ...members] = args;
	const sequence =
		members.length === 1 ? compileCaseSequence(members[0], ctx) : undefined;
	const values =
		sequence ??
		sql`ARRAY[${sql.join(members.map((value) => compileCaseUtf16Value(value, ctx)))}]::bytea[]`;
	const delimiter = compileCaseUtf16Value(separator, ctx);
	const join = (
		between: Expression<unknown>,
	) => sql`(select coalesce(string_agg(token, ${between} order by position), ''::bytea)
		from unnest(${values}) with ordinality as tokens(token, position))`;
	// XPathJoinFunc evaluates its separator once, even for an empty sequence.
	return bindOnce("join_separator", delimiter, join);
}

/** Keep the units produced by a rewrite until the whole expression is
 * presented as text. A later rewrite can match a surrogate on either side
 * of a boundary created by substr(), or recombine it with its other half. */
function compileCaseUtf16Rewrite(
	operation: string,
	args: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
) {
	const [first, second, third] = args;
	const input =
		operation === "selected-at"
			? compileCaseTextArgument(operation, first, ctx)
			: compileCaseUtf16Value(first, ctx);
	const selection = sql`public.nova_device_selection(${input})`;
	if (operation === "selected-at")
		return sql`public.nova_device_select_at(${selection}, ${javaIntOperand(second, ctx)})`;
	if (operation === "sort" || operation === "sort-by") {
		const order = operation === "sort" ? second : third;
		const direction =
			order === undefined ? sql`true` : compileScalarTest(order, ctx);
		if (operation === "sort")
			return sql`(select public.nova_device_sort_selection(selected, selected, ${direction})
				from (select ${selection} as selected offset 0) as core_selection)`;
		const keys = sql`public.nova_device_selection(${compileCaseUtf16Value(second, ctx)})`;
		return sql`public.nova_device_sort_selection(${selection}, ${keys}, ${direction})`;
	}
	if (operation === "join-chunked") {
		const sequence =
			args.length === 3 && caseSequencePropertyRows(third)
				? compileCaseSequence(third, ctx)
				: undefined;
		const joined = sequence
			? sql`(select coalesce(string_agg(token, ''::bytea order by position), ''::bytea)
				from unnest(${sequence}) with ordinality as tokens(token, position))`
			: sql.join(
					args.slice(2).map((arg) => compileCaseUtf16Value(arg, ctx)),
					sql` || `,
				);
		return sql`public.nova_device_join_chunked(${joined}, ${input}, ${javaIntOperand(second, ctx)})`;
	}
	return sql`public.nova_device_utf16_rewrite(
		${operation}, ${input}, ${compileCaseUtf16Value(second, ctx)}, ${third ? compileCaseUtf16Value(third, ctx) : sql`''::bytea`}
	)`;
}

const JAVA_SPACE = sql`decode('0020', 'hex')`;

function compileCaseUtf16Value(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	return sql`coalesce(${compileCaseUtf16(expr, ctx)}, ''::bytea)`;
}

/**
 * An argument Core reads as text and nothing else (`functions.ts`,
 * `textArguments`). A node holds text, and text is itself; any other value
 * reads through its held class, and fails the row where it is a number, a
 * yes or no or a date, as Core fails it
 * (`XPathCountSelectedFunc.java::evalBody`,
 * `XPathSelectedFunc.java::multiSelected`, `FunctionUtils.java::getSequence`).
 * That holds whether the class is known before the row (`count-selected(5)`)
 * or only the row decides it (`index-of`, which finds a number or gives
 * `''`): the checker admits both, as CommCare does.
 */
function compileCaseTextArgument(
	fn: string,
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	const held = heldTypeOf(expr, recordQueryContextFor(ctx));
	if (held === "string" || typeof held === "object")
		return compileCaseUtf16Value(expr, ctx);
	// A date carries as a number here, so it fails as Core's `Date` does.
	const text = sql`public.nova_device_text_argument(${compileCaseNodeTestValue(expr, ctx, "whole")}, ${fn}::text)`;
	return sql`coalesce(public.nova_device_utf16(${text}), ''::bytea)`;
}

/** Core's offsets are zero-based UTF-16 boundaries. A GUID's unobserved
 * characters can be skipped because every character is sampled independently. */
function compileCaseSubstring(
	args: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
) {
	const [source, from, to] = args;
	const guidLength =
		source.kind === "call" && source.fn === "uuid" ? source.args[0] : undefined;
	const input =
		guidLength === undefined ? compileCaseUtf16(source, ctx) : sql`null::bytea`;
	const length =
		guidLength === undefined
			? sql`coalesce(octet_length(input_bytes) / 2, 0)::bigint`
			: sql`greatest(0, ${javaIntOperand(guidLength, ctx)})`;
	const end = to === undefined ? sql`units` : javaIntOperand(to, ctx);
	const selected =
		guidLength === undefined
			? sql`substring(input_bytes from (2 * lower_bound + 1)::int for (2 * (upper_bound - lower_bound))::int)`
			: sql`public.nova_device_utf16(${randomBase36(sql`upper_bound - lower_bound`, ctx)})`;
	// The Java call also throws for an adjusted end that remains negative.
	return sql`(select case
		when units = 0 or upper_bound > units then ''::bytea
		when upper_bound < 0 then substring(''::bytea for upper_bound::int)
		when upper_bound = lower_bound then ''::bytea
		else ${selected} end
		from (select ${input} as input_bytes offset 0) input
		cross join lateral (select ${length} as units offset 0) size
		cross join lateral (select ${javaIntOperand(from, ctx)} as start_pos, ${end} as end_pos offset 0) offsets
		cross join lateral (select case when end_pos < 0 then units + end_pos else end_pos end as upper_bound) adjusted
		cross join lateral (select least(upper_bound, greatest(0, case
			when start_pos < 0 then units + start_pos else start_pos end)) as lower_bound) bounds)`;
}

function caseNodeTestText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	return caseScalarTextValue(compileCaseNodeTestValue(expr, ctx));
}

function caseScalarText(expr: DomainExpression, ctx: ExpressionCompileContext) {
	return caseScalarTextValue(compileCaseScalar(expr, ctx));
}

function caseScalarTextValue(value: AliasableExpression<unknown>) {
	return sql<string>`(select case when jsonb_typeof(v) = 'array' then
		case when n is null then 'NaN' when abs(n) < 1e-12 then '0'
		when n between -2147483648 and 2147483647 and abs(n - trunc(n)) < 1e-12 then trunc(n)::int::text
		else public.nova_device_decimal_text(n) end
		else ${heldScalarText(sql.ref("scalar_value.v"))} end
		from (select (${value}) as v offset 0) as scalar_value
		cross join lateral (select case when jsonb_typeof(v) = 'array' then (v->>0)::float8 end as n offset 0) as number_value)`;
}

/** HQ's `json_format_datetime` as a Postgres pattern: UTC, six fraction
 *  digits, `Z` (`lib/domain/temporalValues.ts::hqInstantText`). */
const HQ_DATETIME_PATTERN = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';

/** The selected row already supplies device text, even for a choice list. */
function compileSearchResultText(
	projected: NonNullable<ReturnType<typeof singleSearchResultProperty>>,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const { query, value } = compileCasePropertyRows(projected, ctx);
	return query.select(value.as("result_value"));
}

/**
 * A value as the text its reading holds. Every value reads as
 * `compileExpression` gives it but a standard property an XML Results instance
 * holds as an instant (`last_modified`). HQ carries it as
 * `json_format_datetime` text, so its text is that, built at UTC, never the
 * stored `timestamptz` cast, whose spelling the session's zone decides.
 */
export function compileReadingText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const answer = calculatedDayAnswer(expr, ctx);
	if (answer !== undefined) return eb.cast(eb.val(answer), "text");
	if (expr.kind === "call" && expr.fn === "sleep")
		return compileSleep(expr.args, ctx, compileReadingText);
	if (
		ctx.reading !== "search" &&
		(expr.kind === "datetime-coerce" ||
			expr.kind === "if" ||
			expr.kind === "switch" ||
			expr.kind === "coalesce") &&
		(drawsPerCaseRowCheck(expr) || suppliesDatetimeConversion(expr, ctx)) &&
		readingTemporalType(expr, ctx) === "datetime"
	)
		return deviceTemporalText(expr, ctx);
	if (
		expr.kind === "term" &&
		expr.term.kind === "form-node" &&
		expr.term.node.kind === "form-case-effect" &&
		expr.term.node.facet.role === "modified-at"
	)
		return compileDeviceDay(expr, ctx);
	const projected =
		ctx.reading === "results" && singleSearchResultProperty(expr);
	if (projected) return compileSearchResultText(projected, ctx);
	if (canReturnNumericCaseText(expr, ctx, "text"))
		return caseScalarText(expr, ctx);
	const day = deviceCalculatedDayText(expr, ctx);
	if (day !== undefined) return day;
	if (ctx.reading !== "search" && isNumericOperand(expr, ctx))
		return caseScalarText(expr, ctx);
	if (
		ctx.reading !== "search" &&
		expr.kind === "call" &&
		CASE_DATUM_NUMERIC_CALLS.has(expr.fn)
	)
		return caseScalarText(expr, ctx);
	const compiled = compileExpression(expr, ctx);
	return expr.kind === "term" && expr.term.kind === "prop"
		? metadataText(compiled, expr.term.property, ctx)
		: compiled;
}

function metadataText(
	compiled: AliasableExpression<unknown>,
	property: string,
	ctx: ExpressionCompileContext,
) {
	if (
		ctx.reading !== "results" ||
		readingCaseMetadataType(property, ctx.reading, ctx.searchResultStorage) !==
			"datetime"
	)
		return compiled;
	return eb.fn<string>("to_char", [
		eb.fn<Date>("timezone", [eb.val("UTC"), compiled]),
		eb.val(HQ_DATETIME_PATTERN),
	]);
}

/** A shared join fallback can itself fail (for example, an invalid
 * substring of the roster). Core evaluates all coalesce arguments before
 * selecting a value, even when every alternative already holds text.
 * Project these columns through the same eager carrier in either order. */
function needsColumnCarrier(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	if (ctx.reading === "search" || !selectedValues(expr).length) return false;
	if (hasMixedColumnOutput(expr, recordQueryContextFor(ctx))) return true;
	if (ctx.reading !== "results" || !ctx.deviceCaseCalculation) return false;
	function joinedFallback(value: DomainExpression, fallback: boolean): boolean {
		const branches = selectedValues(value);
		return branches.length
			? branches.some((branch) =>
					joinedFallback(branch, fallback || value.kind === "coalesce"),
				)
			: fallback && sharedSearchText(value, ctx);
	}
	if (!joinedFallback(expr, false)) return false;
	const effects = rowEffects(expr, ctx.rowEffects ?? new Map());
	return !effects.draws && !effects.waits;
}

/** A detail template asks for the text of its selected value. Carry each
 * alternative in its own native class until after selection (in particular,
 * coalesce skips a numeric NaN but keeps the word "NaN"). The same text
 * supplies the column's sort key before the list is paged. */
export function compileMixedRecordColumnValue(
	expr: DomainExpression,
	input: ExpressionCompileContext,
): AliasableExpression<unknown> | undefined {
	const ctx = withCaseChildren(expr, input);
	if (needsColumnCarrier(expr, ctx))
		return caseScalarTextValue(
			compileCaseNodeTestValue(expr, columnContext(ctx), "column"),
		);
}

function columnContext(
	ctx: ExpressionCompileContext,
): ExpressionCompileContext {
	return ctx.columnEvaluation || ctx.reading === "search"
		? ctx
		: { ...ctx, columnEvaluation: true };
}

/** Only a projected join can contribute a shared roster. A property in
 * its filter reads the candidate case. current() and an unfiltered step
 * bound to the listed case still need the outer row. Keep the permitted
 * wrappers narrow so a newly admitted call cannot become shared by default. */
function sharedSearchText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	let roster = false;
	function independent(node: ExpressionNode, filter = false): boolean {
		switch (node.kind) {
			case "literal":
				return true;
			case "input":
				return !ctx.bindings.searchInputsNotLoaded;
			case "prop":
				return filter && !node.listedCase && !node.via;
			case "call": {
				const index =
					node.fn === "join" ? 1 : node.fn === "join-chunked" ? 2 : -1;
				if (index >= 0 && node.args.length === index + 1) {
					const projection = searchResultPropertyRows(node.args[index]);
					if (!projection || filter || projection.rows.currentSearchResultRow)
						return false;
					roster = true;
					const outer = resultAttributeComparisons(
						projection.rows,
						ctx.searchResultStorage ?? "indexed",
					);
					return (
						outer.every(({ right }) => independent(right)) &&
						node.args.slice(0, index).every((arg) => independent(arg)) &&
						projection.rows.where.every((test) => independent(test, true))
					);
				}
				if (
					node.fn !== "substr" &&
					node.fn !== "string" &&
					!CASE_UTF16_REWRITE_CALLS.has(node.fn)
				)
					return false;
				break;
			}
			case "term":
			case "concat":
			case "coalesce":
				break;
			default:
				if (!filter || !isExpression(node) || !isConditionArm(node))
					return false;
		}
		return expressionChildren(node).every(
			(child) => child.kind !== "relation" && independent(child.value, filter),
		);
	}
	return independent(expr) && roster;
}

function printedColumnParts(expr: DomainExpression) {
	if (expr.kind === "concat") return expr.parts;
	if (expr.kind === "call" && expr.fn === "string") return expr.args;
}

/** An ordered sequence of references and held scalars. Keep an ordinary
 * number in its array and split UTF-16 characters in their units. Flatten
 * only a nested text wrapper, never the alternatives of a choice. */
function columnPieces(value: RawBuilder<unknown>) {
	return sql`coalesce((${value})->'pieces', jsonb_build_array(${value}))`;
}

function packedColumnText(parts: readonly AliasableExpression<unknown>[]) {
	if (!parts.length) return sql`'""'::jsonb`;
	const cell = sql.ref("part.cell");
	// Core can skip a null day in coalesce, but string and concat must
	// read it as text even when the surrounding fallback won't win.
	// Leave shared references and split UTF-16 characters intact.
	const piece = sql.ref("piece.cell");
	const printed = sql`case when ${piece}->>'unroundedDay' is not null
		then to_jsonb(${heldScalarText(piece)}) else ${piece} end`;
	// After printing, a numeric NaN is the word "NaN", so only absent
	// and empty strings disappear. An entirely empty wrapper is still a
	// blank when a surrounding coalesce tests it.
	return sql`(select case when count(*) = 0 then '""'::jsonb else
		jsonb_build_object('pieces', jsonb_agg(${printed} order by part.i, piece.j)) end
		from unnest(array[${sql.join(parts.map((part) => sql`(${part})`))}]::jsonb[]) with ordinality as part(cell, i)
		cross join lateral jsonb_array_elements(${columnPieces(cell)}) with ordinality as piece(cell, j)
		where piece.cell not in ('null'::jsonb, '""'::jsonb))`;
}

/** Keep the row's branch choice compact until the sort ranks distinct
 * values. JSON numbers refer to complete shared expressions. The column
 * carrier holds actual Core numbers in arrays, so both 0 and "0" stay
 * distinct from reference 0. Decode outside the row scope. */
export function compileSharedSearchSort(
	expr: DomainExpression,
	parent: ExpressionCompileContext,
):
	| {
			value: AliasableExpression<unknown>;
			unpack: (cell: RawBuilder<unknown>) => RawBuilder<string>;
	  }
	| undefined {
	if (parent.reading !== "results" || !parent.deviceCaseCalculation) return;
	const ctx = columnContext(parent);
	const effects = rowEffects(expr, ctx.rowEffects ?? new Map());
	if (effects.draws || effects.waits) return;
	const shared = new Map<DomainExpression, boolean>();
	let printed = false;
	function collect(value: DomainExpression, fallback: boolean): boolean {
		const parts = printedColumnParts(value);
		const branches = selectedValues(value);
		if (
			!parts &&
			(!branches.length || (value.kind === "coalesce" && !fallback)) &&
			sharedSearchText(value, ctx)
		) {
			shared.set(value, fallback || shared.get(value) === true);
			return true;
		}
		let found = false;
		for (const branch of parts ?? branches)
			if (collect(branch, fallback || value.kind === "coalesce")) found = true;
		if (parts && found) printed = true;
		return found;
	}
	if (!collect(expr, false)) return;
	const carrier = printed || needsColumnCarrier(expr, ctx);
	const reading = printed ? "column-units" : "column";
	const choices = new Map<DomainExpression, RawBuilder<unknown>>();
	const decode: RawBuilder<unknown>[] = [];
	for (const [value, fallback] of shared) {
		const token = sql`to_jsonb(${sql.lit(choices.size)}::integer)`;
		const held = carrier && compileCaseNodeTestValue(value, ctx, reading);
		// A reached coalesce checks even later arguments. Test the actual
		// roster once on first use. Preserve a blank's class in case the
		// final argument is blank too. Only a present value becomes a token.
		const choice =
			fallback && held
				? bindOnce(
						"shared_candidate",
						held,
						(cell) =>
							sql`case when ${blankCaseScalar(cell)} then ${cell} else ${token} end`,
					)
				: token;
		choices.set(value, choice);
		if (printed && held) {
			const units = bindOnce("shared_units", held, columnUnits);
			decode.push(sql`when ${token} then ${units}`);
		} else {
			const text = held
				? caseScalarTextValue(held)
				: compileDeviceTextExpression(value, ctx);
			decode.push(sql`when ${token} then (select (${text})::text)`);
		}
	}
	function pack(
		value: DomainExpression,
		inner: ExpressionCompileContext,
	): AliasableExpression<unknown> {
		const token = choices.get(value);
		if (token) return token;
		if (value.kind !== "coalesce") {
			const selected = compileSelection(value, inner, pack, false);
			if (selected) return selected;
		}
		return sql`to_jsonb((${compileDeviceTextExpression(value, inner)})::text)`;
	}
	return {
		value: carrier
			? compileCaseNodeTestValue(expr, ctx, reading, choices)
			: pack(expr, ctx),
		unpack: (cell) => {
			if (printed) {
				// Decode only distinct cells for ranking and the visible page
				// for display. A surrogate pair may span two chosen pieces.
				const piece = sql.ref("piece.cell");
				const bytes = sql`case ${piece} ${sql.join(decode, sql` `)} else ${columnUnits(piece)} end`;
				return utf16Text(sql`(select coalesce(string_agg(${bytes}, ''::bytea order by piece.i), ''::bytea)
					from jsonb_array_elements(${columnPieces(cell)}) with ordinality as piece(cell, i))`);
			}
			const ordinary = carrier
				? caseScalarTextValue(cell)
				: sql`${cell} #>> '{}'`;
			return sql<string>`(case ${cell} ${sql.join(decode, sql` `)} else ${ordinary} end)`;
		},
	};
}

export function compileRecordColumnValue(
	expr: DomainExpression,
	parent: ExpressionCompileContext,
	projection: "display" | "text" | "fixture" = "display",
	retainClock?: () => void,
): AliasableExpression<unknown> {
	const ctx = columnContext(withCaseChildren(expr, parent));
	const mixed = compileMixedRecordColumnValue(expr, ctx);
	if (mixed) return mixed;
	// XML last_modified and now() share the authored datetime type. The
	// former supplies HQ's exact text and the latter an actual Date. Keep
	// the selected class through CASE and coalesce for raw tile slots and
	// Quick Filter, without evaluating the selector a second time.
	if (
		ctx.reading === "results" &&
		ctx.searchResultStorage === "xml" &&
		returnsModificationTime(expr)
	) {
		if (expr.kind === "term" || expr.kind === "project")
			return compileDeviceTextExpression(expr, ctx);
		const held = heldClockValue(expr, ctx);
		if (projection === "text")
			return bindOnce(
				"column_clock",
				held,
				(clock) =>
					sql`case when jsonb_typeof(${clock}) = 'array'
					then ${formatInstant(sql`(${clock}->>0)::timestamptz`, "%Y-%m-%d", ctx)}
					else ${clock} #>> '{}' end`,
			);
		retainClock?.();
		return held;
	}
	if (projection === "text") return compileDeviceTextExpression(expr, ctx);
	if (projection === "fixture") return compileExpression(expr, ctx);
	const day = deviceCalculatedDayText(expr, ctx);
	if (day !== undefined) return day;
	if (
		ctx.reading !== "search" &&
		needsScalarProjection(expr, ctx, "stored-column")
	)
		return compileDeviceTextExpression(expr, ctx);
	return canReturnNumericCaseText(expr, ctx)
		? caseScalarText(expr, ctx)
		: compileExpression(expr, ctx);
}

function calculatedDay(expr: DomainExpression, ctx: ExpressionCompileContext) {
	return (
		expr.kind === "date-coerce" ||
		(expr.kind === "date-add" && readsCalendarDay(expr, ctx))
	);
}

function returnsCalculatedDay(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): boolean {
	if (expr.kind === "call" && expr.fn === "sleep" && expr.args[1])
		return returnsCalculatedDay(expr.args[1], ctx);
	return (
		calculatedDay(expr, ctx) ||
		selectedValues(expr).some((value) => returnsCalculatedDay(value, ctx))
	);
}

/** A calculated Date has an absolute day for arithmetic. Equality and
 * string() see DateUtils.formatDate(d, FORMAT_ISO8601) instead. Choose
 * before formatting so a quoted day in another branch stays as written.
 * FunctionUtils.toDate returns a numeric NaN unchanged. */
function deviceCalculatedDayText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	reading?: "comparison",
): AliasableExpression<unknown> | undefined {
	if (ctx.reading === "search") return;
	if (!reading)
		return returnsCalculatedDay(expr, ctx)
			? caseScalarTextValue(selectedDeviceScalar(expr, ctx))
			: undefined;
	if (!calculatedDay(expr, ctx)) return;
	if (
		expr.kind !== "date-coerce" ||
		usesCaseDateText(expr.value, ctx) ||
		!isNumericOperand(expr.value, ctx)
	)
		return deviceDayText(formattingDay(expr, ctx));
	// In an ordinary filter deviceNumber maps an arithmetic NaN to
	// SQL NULL. The held number reader recovers NaN from its numeric
	// wrapper, after any coalesce has chosen a nonblank alternative.
	const operand = caseNodeTestNumber(expr.value, ctx, reading);
	const number = sql.ref("day_number.n");
	const day = compileCoreDayNumber(
		number,
		ctx.reading,
		ctx.bindings.viewerTimeZone,
	);
	return sql<string>`(select case when n::numeric = 'NaN'::numeric then 'NaN'
		else ${deviceDayText(afterWait(ctx, day))} end
		from (select (${operand}) as n offset 0) as day_number)`;
}

/** Choose before printing. Core skips numeric NaN (including date(NaN))
 * in a coalesce but keeps the word "NaN". A comparison already preserves
 * that distinction for date() without changing other leaves' device text. */
function selectedDeviceScalar(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	return (
		compileSelection(expr, ctx, selectedDeviceScalar, true) ??
		compileCaseNodeTestValue(expr, ctx)
	);
}

/** A text consumer on a device sees the same spelling as a text sort,
 * including a selected timestamp or a list of choices. HQ's request
 * reads its own values. */
function compileTextOperand(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	return ctx.reading === "search"
		? compileReadingText(expr, ctx)
		: compileDeviceTextExpression(expr, ctx);
}

/**
 * A `DomainExpression` as the text a device reads for it, for a case list's
 * order. Every value reads as `compileReadingText` gives it, except:
 *
 * - A quoted literal keeps its spelling even with a storage type.
 * - A custom Search result date or time: the XML node holds the original
 *   text, even for a retained value that no longer parses as a date. A
 *   timestamp, and the case's own metadata, still use HQ's formatting.
 * - A multi select: Nova stores its tokens as a JSON array, and a device
 *   reads them joined by one space, so the order compares that text, blank
 *   when no token is selected. A stored value that is not an array reads as
 *   its own text.
 * - A custom date-and-time property: a device holds CommCare HQ's text of
 *   its instant (a phone writes that text, and HQ rewrites every other to
 *   it), so the order compares that text, printed at UTC with
 *   `HQ_DATETIME_PATTERN` (`compileTerm.ts::compileStoredInstant` reads
 *   either spelling a row holds as its instant), and the stored text where it
 *   names no instant. A text comparison of that is the order of the moments
 *   whatever the session's zone.
 */
export function compileDeviceTextExpression(
	expr: DomainExpression,
	input: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const ctx = withCaseChildren(expr, input);
	// A Date contributes its calendar day to a text field, including a
	// text order. Project it before a selection promotes another day to
	// a timestamp or a session-zone cast supplies a clock.
	if (ctx.reading !== "search" && expr.kind === "now")
		return deviceDayText(compileDeviceDay(expr, ctx));
	// `sleep` returns its value's node unchanged, so the device reads that
	// value's own text: the projection below applies to the value inside.
	if (expr.kind === "call" && expr.fn === "sleep")
		return compileSleep(expr.args, ctx, compileDeviceTextExpression);
	if (
		ctx.reading !== "search" &&
		selectedValues(expr).some((value) =>
			needsScalarProjection(value, ctx, "device-text"),
		)
	)
		return caseScalarTextValue(selectedDeviceScalar(expr, ctx));
	const projected =
		ctx.reading === "results" && singleSearchResultProperty(expr);
	if (projected) return compileSearchResultText(projected, ctx);
	// A typed literal is already the text printed in the expression.
	// A blank branch has no array type for SQL to infer from its siblings
	// once the branches supply their own text.
	if (
		ctx.reading !== "search" &&
		expr.kind === "term" &&
		expr.term.kind === "literal"
	) {
		if (quotedTemporal(expr.term))
			return eb.cast(eb.val(expr.term.value), "text");
		if (expr.term.data_type === "multi_select")
			return caseScalarText(expr, ctx);
	}
	// Restore text before the typed read pads a short year. A malformed
	// case date still has a spelling even when it has no calendar value.
	if (ctx.reading !== "search") {
		if (
			expr.kind === "term" &&
			expr.term.kind === "prop" &&
			storedTextDataType(expr.term, ctx) === "date"
		)
			return compileStoredText(expr.term, ctx);
		const chosen = readChosenCaseProperty(expr);
		if (
			chosen &&
			!RESERVED_SCALAR_COLUMN_BY_PROPERTY.has(chosen.property) &&
			needsScalarProjection(expr, ctx, "stored-column")
		)
			return compileChosenCaseProperty(chosen, ctx, "stored-text");
	}
	const data = scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data);
	if (
		ctx.reading === "results" &&
		(data === "date" || data === "time") &&
		expr.kind === "term" &&
		expr.term.kind === "prop" &&
		!RESERVED_SCALAR_COLUMN_BY_PROPERTY.has(expr.term.property)
	)
		return compileStoredText(expr.term, ctx);
	const compiled = compileReadingText(expr, ctx);
	if (
		data === "datetime" &&
		expr.kind === "term" &&
		expr.term.kind === "prop" &&
		!RESERVED_SCALAR_COLUMN_BY_PROPERTY.has(expr.term.property)
	)
		return eb.fn<string>("coalesce", [
			eb.fn<string>("to_char", [
				eb.fn<Date>("timezone", [eb.val("UTC"), compiled]),
				eb.val(HQ_DATETIME_PATTERN),
			]),
			compileStoredText(expr.term, ctx),
		]);
	if (data !== "multi_select") return compiled;
	// A calculation can choose between two properties with a fresh draw.
	// Inspect and unpack the very same value, even when one choice is absent.
	return bindOnce(
		"device_choices",
		compiled,
		(value) => sql<unknown>`(case jsonb_typeof(${value})
		when 'array' then (
			select string_agg(tokens.token, ' ' order by tokens.position)
			from jsonb_array_elements_text(${value}) with ordinality as tokens(token, position)
		)
		else ${value} #>> '{}'
	end)`,
	);
}

/** Only a numeric calculation needs the verified text exception, since its
 * normal write coerces the answer to a number. A string result by itself
 * does not make a choice answer a copy of text from a case. */
function keepsCalculatedNumberText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	if (expr.kind !== "term" || expr.term.kind !== "field") return false;
	const id = expr.term.uuid;
	const type = ctx.formFieldTypes?.get(id);
	return (
		(type === "decimal" || type === "int") &&
		ctx.bindings.calculatedFieldClasses?.get(id) === "string"
	);
}

/** Replay attests the class and the submitted text together. Only a
 * calculated DateData with an integer year outside the storage spelling
 * needs special treatment. A date question never receives this exception. */
function calculatedDayAnswer(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	if (
		ctx.reading === "search" ||
		expr.kind !== "term" ||
		expr.term.kind !== "field" ||
		expr.term.filters ||
		expr.term.role
	)
		return;
	const id = expr.term.uuid;
	const held =
		expr.term.spelling === "current" && ctx.originFormFieldHeld
			? ctx.originFormFieldHeld.get(id)
			: ctx.bindings.calculatedFieldClasses?.get(id);
	if (held !== "date" || !ctx.formFieldCalculations?.has(id)) return;
	const value = formAnswersFor(expr.term, ctx.bindings)?.get(id);
	if (
		typeof value === "string" &&
		value.length !== 10 &&
		/^[1-9]\d{0,5}-\d{2}-\d{2}$/.test(value)
	)
		return value;
}

/** Keep the source of a final case leaf when saving to a typed property.
 * A selection carries the chosen branch's provenance. Arithmetic, casts and
 * worker answers supply new values and undergo normal destination validation. */
function compileCaseCopyWrite(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const bound = submittedBinding(expr, ctx);
	if (bound) return bound;
	const answer = ctx.submissionDateTimeBinding
		? undefined
		: calculatedDayAnswer(expr, ctx);
	if (answer !== undefined) {
		const value = eb.cast(eb.val(answer), "text");
		return sql`case when ${compileStoredDate(value, "device")} is not null
			then jsonb_build_object('caseLeaf', ${value}) else to_jsonb(${value}) end`;
	}
	const text = submittedTextOutput(expr, ctx);
	// A DateData calculated here can have a year outside the four-digit
	// storage form. Retain that verified leaf only on the chosen branch.
	// A literal or a supplied answer still takes the normal write gate.
	if (text !== undefined && calculatedDay(expr, ctx))
		return bindOnce(
			"date_leaf",
			text,
			(value) =>
				sql`case when length(${value}) <> 10 then jsonb_build_object('caseLeaf', ${value})
				else to_jsonb(${value}) end`,
		);
	if (text !== undefined) return eb.fn("to_jsonb", [text]);
	if (expr.kind === "call" && expr.fn === "cond")
		return compileCond(expr.args, ctx, compileCaseCopyWrite);
	if (expr.kind === "if")
		return compileIf(
			expr.cond,
			expr.then,
			expr.else,
			ctx,
			compileCaseCopyWrite,
		);
	if (expr.kind === "switch")
		return compileSwitch(
			expr.on,
			expr.cases,
			expr.fallback,
			ctx,
			compileCaseCopyWrite,
		);
	if (expr.kind === "coalesce")
		return compileCoalesce(expr.values, ctx, compileCaseCopyWrite);
	if (
		expr.kind === "term" &&
		expr.term.kind === "field" &&
		!expr.term.filters &&
		!expr.term.role
	) {
		const id = expr.term.uuid;
		const supplied = ctx.bindings.formFields?.get(id);
		const actual = ctx.bindings.calculatedFieldClasses?.get(id);
		if (keepsCalculatedNumberText(expr, ctx) && typeof supplied === "string")
			return sql`jsonb_build_object('caseLeaf', ${supplied}::text)`;
		if (actual === "number" && typeof supplied === "string") {
			if (supplied === "") return sql`null::jsonb`;
			return submittedNumberBranch(eb.val(supplied), ctx);
		}
		const definitions = ctx.formFieldCalculations;
		const calculation = definitions?.get(id);
		if (
			calculation &&
			definitions &&
			hasCaseCopyOutput(calculation, (uuid) => definitions.get(uuid))
		) {
			if (supplied === "" || supplied == null) return sql`null::jsonb`;
			// An irrelevant or subsequently changed answer may differ from a
			// calculation. Only the exact leaf selected in this signed entry
			// authorizes a verbatim copy. A fresh value still gets validated.
			const selection = compileCaseCopyWrite(calculation, ctx);
			const suppliedText = Array.isArray(supplied)
				? supplied.join(" ")
				: String(supplied);
			const suppliedJson = JSON.stringify(supplied);
			return sql`(select case when v->>'caseLeaf' = ${suppliedText}::text then v
                            else ${suppliedJson}::jsonb end
                        from (select ${selection} as v offset 0) as calculated_answer)`;
		}
	}
	const chosen = readChosenCaseProperty(expr);
	// A sibling may copy the exact text of a custom timestamp. A built-in
	// date still reads as a calendar value and has no stored text to copy.
	if (
		copiesRestoredCalendarDay(expr) ||
		(chosen &&
			readingCaseMetadataType(
				chosen.property,
				ctx.reading,
				ctx.searchResultStorage,
			) === "date")
	)
		return compileSubmittedBranch(expr, ctx);
	const restored = restoredPropertyById(expr);
	const leaf = restored
		? compileRestoredCaseLeaf(
				restored.leaf,
				compileExpression(restored.value, ctx),
				ctx,
				restored.caseType,
			)
		: expr.kind === "term" && expr.term.kind === "prop"
			? compileStoredText(expr.term, ctx)
			: chosen && compileChosenCaseProperty(chosen, ctx, "stored-text");
	if (leaf) return sql`jsonb_build_object('caseLeaf', (${leaf})::text)`;
	// A bound field can be an untyped SQL parameter; give it its result
	// type before wrapping it in JSON. Empty numeric questions save blank.
	if (isNumericOperand(expr, ctx)) {
		if (blankAnswer(expr, ctx)) return sql`null::jsonb`;
		return submittedNumberBranch(compileCast(expr, "numeric", ctx), ctx);
	}
	return compileSubmittedBranch(expr, ctx);
}

/**
 * A direct property read keeps its source text through a type change. A
 * computed number saved to a text property is read back as a double.
 * A device submits the text `Recalculate.wrapData` holds for it (`IntegerData` for a
 * whole number in `int`'s range, `LongData` past it, else `DecimalData`'s
 * `Double.toString`), so the executor prints the double it reads with
 * `numberLiteral.ts::numericAnswerText`; a `numeric` would come back as
 * Postgres's own text of it (`3.0` where a device submits `3`). Every other
 * value is the expression's own.
 */
export function compileSubmissionValue(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	savedAsText: boolean,
	keepsCaseLeaf = false,
): AliasableExpression<unknown> {
	const bound = submittedBinding(expr, ctx);
	if (bound) return bound;
	const outputContext = savedAsText
		? { ...ctx, submissionLiteralText: true as const }
		: ctx;
	if (
		keepsCaseLeaf &&
		!ctx.submissionDateTimeBinding &&
		ctx.reading !== "search" &&
		returnsCalculatedDay(expr, ctx)
	)
		return compileCaseCopyWrite(expr, outputContext);
	const text = submittedTextOutput(expr, outputContext, "direct");
	if (text !== undefined) return text;
	if (keepsCaseLeaf) {
		let mayCopyVerifiedAnswer = false;
		if (ctx.bindings.calculatedFieldClasses !== undefined)
			visitAssignmentOutputs(expr, [], (output) => {
				if (
					calculatedDayAnswer(output, ctx) !== undefined ||
					keepsCalculatedNumberText(output, ctx)
				)
					mayCopyVerifiedAnswer = true;
			});
		if (
			mayCopyVerifiedAnswer ||
			hasCaseCopyOutput(expr, (uuid) => ctx.formFieldCalculations?.get(uuid))
		)
			return compileCaseCopyWrite(expr, outputContext);
	}
	// A calculated answer already carries the lexical form written by Core's
	// Recalculate.wrapData for its actual branch, including dates and strings
	// on nodes whose other branch produces a number.
	if (
		savedAsText &&
		expr.kind === "term" &&
		expr.term.kind === "field" &&
		ctx.formFieldCalculations?.has(expr.term.uuid)
	) {
		const submitted = ctx.bindings.formFields?.get(expr.term.uuid);
		if (typeof submitted === "string")
			return eb.cast(eb.val(submitted), "text");
	}
	if (
		expr.kind === "if" ||
		expr.kind === "coalesce" ||
		expr.kind === "switch" ||
		(expr.kind === "call" && expr.fn === "cond")
	)
		return compileSubmittedBranch(expr, outputContext);
	if (savedAsText && canReturnNumericCaseText(expr, ctx))
		return submittedCaseScalar(expr, ctx);
	// A question's answer the form holds as text submits the text it holds,
	// whatever the type of the property it saves to: only an answer the form
	// holds as a number reads as one.
	if (
		expr.kind === "term" &&
		expr.term.kind === "field" &&
		ctx.formFieldHeld?.get(expr.term.uuid) === "string" &&
		!ctx.formFieldCalculations?.has(expr.term.uuid)
	) {
		const submitted = ctx.bindings.formFields?.get(expr.term.uuid);
		if (typeof submitted === "string" && submitted !== "")
			return eb.cast(eb.val(submitted), "text");
	}
	const type = submittedOutputType(expr, ctx);
	if (type === "int" || type === "decimal")
		return eb.cast(compileBranchValue(expr, ctx, false), "float8");
	// A generated leaf and its final write see the same DateData. Project
	// the SQL day here, before the driver turns it into a local-midnight
	// Date indistinguishable from an instant. Date Modified keeps its clock.
	if (
		type === "datetime" &&
		!ctx.submissionDateTimeBinding &&
		!(expr.kind === "term" && expr.term.kind === "field") &&
		submittedDateIsTyped(expr, ctx)
	)
		return eb.cast(compileDeviceDay(expr, ctx), "text");
	const compiled = compileExpression(expr, ctx);
	return type === "date" && !ctx.submissionDateTimeBinding
		? eb.cast(compiled, "text")
		: compiled;
}

/** A calculated day, quoted temporal literal or marked answer supplies
 * its own text when submitted. A timestamp binding retains its clock. */
function submittedTextOutput(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	source: "direct" | "branch" = "branch",
) {
	if (
		ctx.reading !== "search" &&
		!ctx.submissionDateTimeBinding &&
		calculatedDay(value, ctx)
	)
		return bindOnce(
			"submitted_day",
			deviceDayText(formattingDay(value, ctx)),
			(day) =>
				sql`case when not ${unroundableDay(day)} then ${dateAnswerText(day)} end`,
		);
	if (value.kind !== "term") return;
	const term = value.term;
	if (ctx.submissionDateTimeBinding === "property") {
		// The wire folds this literal before Core sees it. Preserve all
		// six fractional digits without passing through a JS Date.
		if (
			term.kind === "literal" &&
			term.data_type === "datetime" &&
			typeof term.value === "string"
		) {
			const stored = literalStoredInstantText(term.value);
			if (stored !== undefined) return eb.cast(eb.val(stored), "text");
		}
		return;
	}
	// A Hidden Value calculating a day may have a date-and-time bind.
	// Its answer keeps local midnight, but an untyped update receives
	// DateData. Apply that cast at each selected output, before a copy
	// or a later calculation can read the answer's timestamp as text.
	if (
		term.kind === "field" &&
		!term.role &&
		!term.filters &&
		(ctx.formFieldTypes?.get(term.uuid) === "date" ||
			(ctx.formFieldTypes?.get(term.uuid) === undefined &&
				ctx.bindings.calculatedFieldClasses?.get(term.uuid) === "date")) &&
		ctx.formFieldHeld?.get(term.uuid) === "date"
	) {
		const answer = formAnswersFor(term, ctx.bindings)?.get(term.uuid);
		if (typeof answer === "string" && answer.includes("T"))
			return eb.cast(
				eb.val(
					calendarDayText(
						answer,
						resolveViewerTimeZone(ctx.bindings.viewerTimeZone),
					),
				),
				"text",
			);
	}
	if (!ctx.submissionLiteralText) return;
	const day = calculatedDayAnswer(value, ctx);
	if (day !== undefined) return eb.cast(eb.val(day), "text");
	if (ctx.submittedUpdateAnswer) {
		const read = caseWriteValueField(value);
		if (read?.link === false) {
			// A selected number must keep its class for a later read of the
			// update. Only a direct field can recover that class after SQL.
			if (
				source === "branch" &&
				ctx.bindings.calculatedFieldClasses?.get(read.field) === "number"
			)
				return;
			const text = ctx.submittedUpdateAnswer(read.field);
			if (text !== undefined) return eb.cast(eb.val(text), "text");
		}
	}
	if (
		term.kind === "literal" &&
		typeof term.value === "string" &&
		(term.data_type === "datetime" ||
			term.data_type === "time" ||
			term.data_type === "date")
	)
		return eb.cast(eb.val(term.value), "text");
}

function submittedCaseScalar(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	return sql`(select case when jsonb_typeof(v) = 'array' then v->0 else v end
		from (select (${compileCaseScalar(expr, ctx)}) as v offset 0) as saved_case_value)`;
}

function submittedOutputType(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	return scalarDataType(typeOf(value, recordQueryContextFor(ctx))?.data);
}

function submittedDateIsTyped(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	const held = heldTypeOf(value, recordQueryContextFor(ctx));
	return held === "date" || (typeof held === "object" && held.nodes === "date");
}

/** A bare node selected by a calculated bind keeps both spellings. Use the
 * normal term compiler for text operations and for paths with zero or many
 * matches, including its lazy refusal on a multi-node scalar read. */
function generatedScalar(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	if (expr.kind === "id-of")
		return ctx.bindings.calculatedOperationIds?.get(expr.opUuid);
	if (expr.kind !== "term" || expr.term.kind !== "form-node") return;
	const nodes = ctx.bindings.formNodes?.get(formNodeReadKey(expr.term));
	if (nodes?.length === 1 && typeof nodes[0] !== "string") return nodes[0];
}

function unpackGeneratedScalar(value: GeneratedScalar) {
	return value.booleanValue === undefined
		? sql`jsonb_build_array(${value.submitted}::text)`
		: sql`to_jsonb(${value.booleanValue}::boolean)`;
}

/** A selected branch or a bare copy keeps the answer class through
 * Recalculate.wrapData. Only a verified Boolean gives "0" false truth. */
function submittedBinding(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	const generated = generatedScalar(expr, ctx);
	if (generated) return sql`${JSON.stringify(generated)}::jsonb`;
	if (
		expr.kind !== "term" ||
		expr.term.kind !== "field" ||
		expr.term.role ||
		expr.term.filters ||
		ctx.bindings.calculatedFieldClasses?.get(expr.term.uuid) !== "boolean"
	)
		return;
	const submitted = formAnswersFor(expr.term, ctx.bindings)?.get(
		expr.term.uuid,
	);
	if (submitted !== "1" && submitted !== "0") return;
	const booleanValue = submitted === "1";
	const value: GeneratedScalar = {
		submitted,
		booleanValue,
		xpathString: String(booleanValue),
	};
	return sql`${JSON.stringify(value)}::jsonb`;
}

/** JSONB encodes infinities as strings. Retain their number class so a later
 * read of the generated case update can still distinguish the text "Infinity".
 * A trim guard calls string() before Core can turn a numeric NaN into blank. */
function submittedNumberBranch(
	value: AliasableExpression<unknown>,
	ctx: ExpressionCompileContext,
) {
	const nan = ctx.deviceCaseCalculation
		? sql`jsonb_build_object('submitted', '', 'xpathString', 'NaN')`
		: sql`null::jsonb`;
	return bindOnce(
		"submitted_number",
		eb.cast(value, "float8"),
		(number) => sql`case
			when ${number} = 'NaN'::float8 then ${nan}
			when abs(${number}) = 'Infinity'::float8 then
				jsonb_build_object('submitted', ${number}::text, 'xpathString', ${number}::text)
			else to_jsonb(${number}) end`,
	);
}

/** A branch's runtime type controls its lexical output. Project compatible
 * JSON scalars in SQL so a number, a day, and text can share one CASE. */
function compileSubmittedBranch(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const bound = submittedBinding(expr, ctx);
	if (bound) return bound;
	const text = submittedTextOutput(expr, ctx);
	if (text !== undefined) return eb.fn("to_jsonb", [text]);
	switch (expr.kind) {
		case "if":
			return compileIf(
				expr.cond,
				expr.then,
				expr.else,
				ctx,
				compileSubmittedBranch,
			);
		case "coalesce":
			return compileCoalesce(expr.values, ctx, compileSubmittedBranch);
		case "switch":
			return compileSwitch(
				expr.on,
				expr.cases,
				expr.fallback,
				ctx,
				compileSubmittedBranch,
			);
		case "call":
			if (expr.fn === "cond")
				return compileCond(expr.args, ctx, compileSubmittedBranch);
			break;
	}
	const type = submittedOutputType(expr, ctx);
	if (canReturnNumericCaseText(expr, ctx))
		return submittedCaseScalar(expr, ctx);
	if (
		expr.kind === "term" &&
		expr.term.kind === "field" &&
		ctx.bindings.calculatedFieldClasses?.get(expr.term.uuid) === "number"
	) {
		if (blankAnswer(expr, ctx)) return sql`null::jsonb`;
		return submittedNumberBranch(compileTerm(expr.term, ctx), ctx);
	}
	const compiled = compileBranchValue(expr, ctx, false);
	if (type === "datetime" && submittedDateIsTyped(expr, ctx))
		return ctx.submissionDateTimeBinding
			? sql`to_jsonb(to_char(timezone('UTC', ${eb.cast(compiled, "timestamptz")}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`
			: sql`to_jsonb(${eb.cast(compileDeviceDay(expr, ctx), "text")})`;
	if (type === "int" || type === "decimal")
		return submittedNumberBranch(compiled, ctx);
	return eb.fn("to_jsonb", [
		type === "multi_select" ? compiled : eb.cast(compiled, "text"),
	]);
}

/** Module-scoped expression builder. */
const eb = expressionBuilder<Database, keyof Database>();

/**
 * The worker's calendar day, as in form/device today(). Convert the
 * transaction-stable instant to the viewer's wall clock before taking its
 * date; the database session's timezone must not move a due-today record
 * into yesterday. Non-preview callers have the same explicit UTC fallback
 * as format-date.
 */
export function compileToday(
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	return eb.cast(eb.fn<Date>("timezone", [eb.val(zone), compileNow()]), "date");
}

function compileNow(): AliasableExpression<unknown> {
	return eb.fn<Date>("now");
}

/**
 * `date()` of a date and time where a device evaluates it: the device's own
 * day of the moment, in the viewer's zone. A device reads date-and-time text
 * through `deviceInstantText` before `date()` parses it
 * (`lib/commcare/xpath/wire/instant.ts`), so CommCare HQ's UTC text and an
 * offset Nova stored earlier both give the day the device's clock shows, as
 * a typed date and time does. HQ's case search (`search`) takes the written
 * day, as its own `date()` does.
 */
function compileDeviceDay(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	return eb.cast(
		javaLocalTimestamp(
			zone,
			compilePinnedInstant(compileExpression(value, ctx), zone),
		),
		"date",
	);
}

/** Once the Search request is folded, every decoded scalar stands for
 * its server value. Keep the wrapper in the document and emitted CSQL. */
function decodedSearchOperand(
	expression: DomainExpression,
	ctx: ExpressionCompileContext,
	as?: "date" | "datetime" | "quantity",
): DomainExpression {
	if (ctx.reading !== "search" || expression.kind !== "value-list")
		return expression;
	const invalid = () =>
		new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field: ctx.searchValueField ?? "Search condition",
		});
	const item = expression.items[0];
	if (
		expression.nativeJson !== "scalar" ||
		item?.kind !== "term" ||
		item.term.kind !== "literal" ||
		item.term.searchJsonData
	)
		throw invalid();
	const literal = item.term;
	if (literal.searchJsonNumber && typeof literal.value === "string") {
		if (as === "date" && !/^-?[0-9]+$/.test(literal.value)) throw invalid();
		const value = literal.value === "-0" ? 0 : Number(literal.value);
		if (!Number.isFinite(value)) throw invalid();
		return { kind: "term", term: { kind: "literal", value } };
	}
	if (as && typeof literal.value === "boolean")
		return {
			kind: "term",
			term: { kind: "literal", value: Number(literal.value) },
		};
	if (as && literal.value === null) throw invalid();
	return item;
}

/** HQ's double() unwraps any nested server function, accepts date strings
 * as days since epoch, and returns a double even when the value is whole. */
function compileSearchDouble(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const concrete = boundSearchValue(value, ctx);
	if (concrete !== undefined) {
		const numericToken =
			value.kind === "term" &&
			value.term.kind === "literal" &&
			value.term.serverNumber === true;
		const number =
			numericToken && typeof concrete === "string"
				? concrete.includes(".")
					? Number(concrete)
					: Number(BigInt(concrete))
				: typeof concrete === "string"
					? searchServerDoubleText(concrete)
					: typeof concrete === "number" || typeof concrete === "boolean"
						? Number(concrete)
						: undefined;
		if (number === undefined || !Number.isFinite(number))
			throw new CaseSearchUnavailableError({
				kind: "query-value-invalid",
				field: ctx.searchValueField ?? "Search condition",
			});
		return sql<number>`(${Object.is(number, -0) ? "-0" : String(number)})::float8`;
	}
	const inner = compileExpression(value, ctx);
	const type = scalarDataType(typeOf(value, recordQueryContextFor(ctx))?.data);
	if (type === "date")
		return sql<number>`((${inner})::date - date '1970-01-01')::float8`;
	if (type === "datetime")
		return sql<number>`((extract(epoch from (${inner})::timestamptz))::float8 / 86400)::float8`;
	// A nested double already carries IEEE sign and precision, including -0.
	if (value.kind === "double") return inner;
	return sql<number>`(${inner})::text::float8`;
}

/** Postgres cast wrapper for `date-coerce` / `double`. */
function compileCast(
	value: DomainExpression,
	cast: "date" | "timestamptz" | "numeric",
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	if (cast === "numeric" && canReturnNumericCaseText(value, ctx))
		return numericCaseValue(value, ctx);
	const inner = compileExpression(value, ctx);
	return eb.cast(
		cast === "numeric"
			? numericBranchOperand(inner, ctx)
			: blankTemporalOperand(inner),
		cast,
	);
}

/** The form instance uses empty text for an absent temporal answer. Normalize
 * before the cast itself: PostgreSQL may fold even an untaken constant branch.
 * Nonblank malformed dates still fail rather than silently losing data. */
function blankTemporalOperand(
	inner: AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	return eb.fn("nullif", [eb.cast(inner, "text"), eb.val("")]);
}

/** Protect both parameter decoding and planner constant folding. The numeric
 * cast receives a conditional text value; putting CASE outside the cast alone
 * lets PostgreSQL pre-evaluate invalid constant arithmetic in a row-backed
 * branch. A selected operand still reaches the ordinary, fallible cast. */
function numericBranchOperand(
	inner: AliasableExpression<unknown>,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const text = eb.cast(inner, "text");
	if (ctx.numericBranchCondition === undefined) return text;
	return eb
		.case()
		.when(ctx.numericBranchCondition)
		.then(text)
		.else(eb.cast(eb.val(null), "text"))
		.end();
}

function withNumericBranchCondition(
	ctx: ExpressionCompileContext,
	condition: Expression<SqlBool>,
): ExpressionCompileContext {
	return {
		...ctx,
		numericBranchDepth: (ctx.numericBranchDepth ?? 0) + 1,
		numericBranchCondition:
			ctx.numericBranchCondition === undefined
				? condition
				: eb.and([ctx.numericBranchCondition, condition]),
	};
}

/** OFFSET 0 keeps PostgreSQL from pulling this projection into its consumers.
 * Values and selectors execute once; later guards reference their columns rather
 * than recursively copying expressions and bound parameters. */
function projectBranchValue(
	value: Expression<unknown>,
	alias: string,
	ctx: ExpressionCompileContext,
) {
	return ctx.db
		.selectNoFrom(eb.parens(value).as("value"))
		.offset(eb.lit(0))
		.as(alias);
}

function branchValueRef(alias: string): AliasableExpression<unknown> {
	return eb.ref(`${alias}.value` as never);
}

function branchAlias(ctx: ExpressionCompileContext, name: string): string {
	return `__nova_branch_${ctx.numericBranchDepth ?? 0}_${name}`;
}

/**
 * Parse a temporal operand to an instant with the naive shapes pinned to an
 * explicit zone instead of the Postgres session `TimeZone`.
 *
 * A NAIVE value (calendar date, or date + wall time with no zone designator
 * — see `NAIVE_TEMPORAL_TEXT_PATTERN`) carries no timezone of its own, and a
 * bare `::timestamptz` cast reads it in the connection's current `TimeZone`
 * — which the preview pools do not pin. Naive shapes therefore lift through
 * `<text>::timestamp` read as a wall clock in `zone` the way
 * `java.util.Calendar` reads it (`javaWallInstant`: the standard offset
 * before 1900, a repeated clock at its later reading, a skipped one forward
 * by the gap), which for UTC is `timezone('UTC', …)`; offset-bearing values
 * keep the ordinary `timestamptz` cast so an authored `Z` or numeric offset
 * remains authoritative.
 *
 * `btrim` accepts a value pasted with harmless surrounding whitespace. The
 * `timestamp` cast in the pinned arm still lets Postgres reject impossible
 * calendar dates rather than normalizing them silently. Exported for the
 * interval-text sort key (`compileIntervalText.ts`), which reads a stored
 * date in the viewer's zone the same way. The operand is read once
 * (`bindOnce`), however many arms read it.
 */
export function compilePinnedInstant(
	inner: AliasableExpression<unknown>,
	zone: string,
): AliasableExpression<unknown> {
	return bindOnce("pinned_text", blankTemporalOperand(inner), (text) => {
		const trimmedText = eb.fn<string>("btrim", [text]);
		const isNaive = eb(trimmedText, "~", eb.val(NAIVE_TEMPORAL_TEXT_PATTERN));
		const pinned = javaWallInstant(zone, eb.cast(trimmedText, "timestamp"));
		return eb
			.case()
			.when(isNaive)
			.then(pinned)
			.else(eb.cast(text, "timestamptz"))
			.end();
	});
}

/**
 * Compile CommCare CSQL's `datetime(...)` coercion. CCHQ resolves naive
 * operands on its UTC servers — `datetime('2021-08-02')` is UTC midnight and
 * `datetime('2021-08-02 20:00:00')` is 20:00 UTC — so every naive shape pins
 * to UTC; explicit offsets win via the `timestamptz` arm.
 */
function compileDatetimeCoerce(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	return (
		searchTemporalInput(value, "datetime", ctx) ??
		convertAfterWait(ctx, compileExpression(value, ctx), (text) =>
			compilePinnedInstant(text, "UTC"),
		)
	);
}

function boundSearchValue(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	if (value.kind !== "term") return undefined;
	return value.term.kind === "literal"
		? value.term.value
		: boundComparandValue(value.term, ctx)?.value;
}

function checkSearchEpochDays(
	value: DomainExpression,
	type: TemporalType,
	ctx: ExpressionCompileContext,
) {
	if (ctx.reading !== "search") return;
	const bound = boundSearchValue(value, ctx);
	// HQ's double() returns a Python float even for a whole value. date()
	// accepts integers, while datetime() also accepts floating-point days.
	if (
		(type !== "date" || value.kind !== "double") &&
		(bound === undefined || searchAcceptsEpochDays(Number(bound), type))
	)
		return;
	throw new CaseSearchUnavailableError({
		kind: "query-value-invalid",
		field: ctx.searchValueField ?? "Search condition",
	});
}

/** Let HQ's query-time grammar decide before SQL casts a text argument.
 * Keep the UTC instant with all six fractional digits through the bind. */
function searchTemporalInput(
	value: DomainExpression,
	expected: TemporalType,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> | undefined {
	if (ctx.reading !== "search") return undefined;
	const text = boundSearchValue(value, ctx);
	if (typeof text !== "string") return undefined;
	const parsed = searchIndexedTemporalValue(text, false, expected);
	if (parsed?.kind === "date")
		return expected === "date"
			? sql<Date>`${parsed.value}::date`
			: sql<Date>`${`${parsed.value}T00:00:00Z`}::timestamptz`;
	if (expected === "datetime" && parsed?.kind === "datetime") {
		const epoch = new Date(parsed.epochSecond * 1000).toISOString();
		if (!searchAcceptsEpochDays(parsed.epochSecond / 86_400, "datetime"))
			throw new CaseSearchUnavailableError({
				kind: "query-value-invalid",
				field: ctx.searchValueField ?? "Search condition",
			});
		const instant = epoch.replace(
			".000Z",
			`.${String(parsed.microsecond).padStart(6, "0")}Z`,
		);
		return sql<Date>`${instant}::timestamptz`;
	}
	throw new CaseSearchUnavailableError({
		kind: "query-value-invalid",
		field: ctx.searchValueField ?? "Search condition",
	});
}

/**
 * Compile `arith` to `<left> <op> <right>`. Each side paren-wraps
 * uniformly so nested `arith` honors AST left-to-right associativity
 * rather than Postgres operator precedence; mixing precedence-aware
 * emission with paren-wrapping would surface arithmetic-priority
 * bugs only at runtime.
 */
function compileArith(
	op: ArithOp,
	left: DomainExpression,
	right: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	// A device computes on binary64 (`XPathArithExpr.java::evalRaw`), so
	// every device reading does: `3 * 0.07` is 0.21000000000000002 there,
	// above 0.21, in a list's filter and sort as in its columns.
	if (ctx.reading !== "search") {
		if (
			op === "quotient" &&
			(drawsPerCaseRowCheck(left) || drawsPerCaseRowCheck(right))
		)
			return deviceNumber(printedQuotient(left, right, ctx), ctx);
		const operation = op === "quotient" ? "div" : op;
		const result = sql`public.nova_device_float_math(${operation}, ${caseNodeTestNumber(left, ctx)}, ${caseNodeTestNumber(right, ctx)})`;
		return deviceNumber(
			op === "quotient" ? sql`trunc(${result})` : result,
			ctx,
		);
	}
	// A search's arithmetic is HQ's. Explicit numeric casts prevent Postgres
	// selecting text's pg_trgm `%` operator for bound answers. Numeric
	// operands avoid imposing an int4 or int8 range on admitted integral
	// literals and intermediate expressions.
	const leftExpr = compileCast(left, "numeric", ctx);
	const rightExpr = compileCast(right, "numeric", ctx);
	const opToken = ARITH_OP_TO_SQL[op];
	if (op === "div" || op === "mod" || op === "quotient") {
		// PostgreSQL raises on a zero divisor in every reading. Core divides
		// binary64 values (`XPathArithExpr.java::evalRaw`): a nonzero divided
		// by zero is an infinity, and zero divided by zero or a remainder by
		// zero is NaN. `quotient` prints as `left div right` where the divisor
		// is zero (`fromExpression.ts`), so it answers the same there. Null
		// carries unordered NaN in SQL.
		const quotient = (
			dividend: AliasableExpression<unknown>,
			divisor: AliasableExpression<unknown>,
		) =>
			sql`nullif(${eb(dividend, opToken, eb.fn("nullif", [divisor, eb.lit(0)]))}, 'NaN'::numeric)`;
		if (op === "mod") return quotient(leftExpr, rightExpr);
		// Every path reads the divisor, then the dividend: each is read once
		// (`readOnce`), the divisor first as the inline form evaluates it.
		const divided = readOnce("divisor", rightExpr, (divisor) =>
			readOnce(
				"dividend",
				leftExpr,
				(dividend) => sql`case when ${divisor} = 0 then
			case when ${dividend} > 0 then 'Infinity'::numeric
				when ${dividend} < 0 then '-Infinity'::numeric end
			else ${quotient(dividend, divisor)} end`,
			),
		);
		return op === "quotient" ? sql`trunc(${divided})` : divided;
	}
	return eb.parens(eb(leftExpr, opToken, rightExpr));
}

/**
 * `quotient` as a device evaluates its print, where an operand draws
 * (`caseRowDraws.ts`: `random()`, `uuid()`). The wire prints it
 * `if(r = 0, l div r, (l - (l mod r)) div r)` (`fromExpression.ts`), and
 * Core evaluates the test and then one branch (`XPathIfFunc.evalBody`), each
 * printed operand afresh (`XPathRandomFunc`, `XPathUuidFunc`: never cached),
 * so the divisor is drawn twice where it is zero and three times otherwise,
 * the dividend once and twice. Each occurrence here compiles its own draw,
 * and `case` evaluates only the branch its test chooses. Without a draw the
 * two forms are one number: the checker admits `quotient` only over whole
 * numbers, which binary64 holds exactly.
 */
function printedQuotient(
	left: DomainExpression,
	right: DomainExpression,
	ctx: ExpressionCompileContext,
): RawBuilder<number> {
	const l = () => caseNodeTestNumber(left, ctx);
	const r = () => caseNodeTestNumber(right, ctx);
	const math = (
		op: "-" | "div" | "mod",
		lhs: Expression<unknown>,
		rhs: Expression<unknown>,
	) => sql<number>`public.nova_device_float_math(${op}, ${lhs}, ${rhs})`;
	return sql<number>`(case when ${r()} = 0 then ${math("div", l(), r())}
		else ${math("div", math("-", l(), math("mod", l(), r())), r())} end)`;
}

/**
 * A device's number as the reading consumes it. A calculated column and a
 * case datum's node test keep Core's NaN as a value, which they print
 * (`caseScalarTextValue`) or test (`caseDatumScalarTruth`). Every other
 * consumer of a device number (a list's filter and order, a case change's
 * value) reads a missing number as SQL `NULL`: a comparison with it is false
 * as Core's comparison with NaN is, where Postgres orders NaN above every
 * number, and `coalesce` passes over it as Core's does
 * (`XpathCoalesceFunc.java::isNull`).
 */
function deviceNumber(
	value: Expression<unknown>,
	ctx: ExpressionCompileContext,
): RawBuilder<number> {
	return ctx.caseDatumPosition !== undefined || ctx.deviceCaseCalculation
		? sql<number>`${value}`
		: sql<number>`nullif(${value}, 'NaN'::float8)`;
}

/**
 * Positional slot per `DateAddInterval` arm in Postgres's
 * `make_interval(years, months, weeks, days, hours, mins, secs)`.
 */
const DATE_ADD_INTERVAL_SLOT_INDEX: Readonly<Record<DateAddInterval, number>> =
	{
		years: 0,
		months: 1,
		weeks: 2,
		days: 3,
		hours: 4,
		minutes: 5,
		seconds: 6,
	};

/**
 * `date-add` preserves the authored base's temporal type:
 *
 * - date → `cast(cast(<date> as date) + make_interval(...) as date)`
 * - datetime → `cast(<date> as timestamptz) + make_interval(...)`
 *
 * CCHQ's `date-add` returns a date while `datetime-add` retains the timestamp.
 * Keeping that distinction here is load-bearing for SQL / Preview / wire
 * parity, especially when a sub-day or fractional interval crosses midnight.
 */
function compileDateAdd(
	expression: Extract<DomainExpression, { kind: "date-add" }>,
	ctx: ExpressionCompileContext,
	dayBase: (
		value: DomainExpression,
		ctx: ExpressionCompileContext,
	) => AliasableExpression<unknown> = compileExpression,
): AliasableExpression<unknown> {
	const { date, interval, quantity, searchResult } = expression;
	const writtenInterval =
		typeof interval === "string"
			? interval
			: boundSearchValue(decodedSearchOperand(interval, ctx), ctx);
	const effectiveInterval = DATE_ADD_INTERVALS.find(
		(unit) => unit === writtenInterval,
	);
	if (effectiveInterval === undefined)
		throw new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field: ctx.searchValueField ?? "Search condition",
		});
	const baseType = searchResult ?? resolveDateAddBaseType(date, ctx);
	const dateExpr =
		ctx.reading === "search"
			? compileExpression(
					{
						kind: baseType === "date" ? "date-coerce" : "datetime-coerce",
						value: date,
					},
					ctx,
				)
			: blankTemporalOperand(
					baseType === "date"
						? dayBase(date, ctx)
						: compileExpression(date, ctx),
				);
	const knownQuantity =
		ctx.reading === "search" ? boundSearchValue(quantity, ctx) : undefined;
	const numeric =
		typeof knownQuantity === "string"
			? searchIndexedNumericValue(knownQuantity)
			: typeof knownQuantity === "number" || typeof knownQuantity === "boolean"
				? Number(knownQuantity)
				: undefined;
	if (
		(typeof knownQuantity === "string" && numeric === undefined) ||
		(numeric !== undefined &&
			(effectiveInterval === "months" || effectiveInterval === "years") &&
			!Number.isInteger(numeric)) ||
		(ctx.reading === "search" &&
			numeric !== undefined &&
			!searchDateShiftInCalendar(
				boundSearchValue(date, ctx),
				effectiveInterval,
				numeric,
				baseType,
			))
	)
		throw new CaseSearchUnavailableError({
			kind: "query-value-invalid",
			field: ctx.searchValueField ?? "Search condition",
		});
	const quantityExpr =
		numeric === undefined ? compileExpression(quantity, ctx) : eb.val(numeric);
	const intervalExpr = convertAfterWait(ctx, quantityExpr, (amount) =>
		makeIntervalForUnit(effectiveInterval, amount),
	);
	if (baseType === "date") {
		const shiftedDate = eb(eb.cast(dateExpr, "date"), "+", intervalExpr);
		return eb.cast(shiftedDate, "date");
	}
	const instant = eb.cast(dateExpr, "timestamptz");
	if (ctx.reading === "search") {
		const utc = eb.fn("timezone", [eb.val("UTC"), instant]);
		return eb.fn("timezone", [eb.val("UTC"), eb(utc, "+", intervalExpr)]);
	}
	return eb(instant, "+", intervalExpr);
}

/** Validate known HQ date shifts before sending their operands to Postgres. */
function searchDateShiftInCalendar(
	base: ReturnType<typeof boundSearchValue>,
	unit: DateAddInterval,
	quantity: number,
	type: TemporalType,
) {
	const parsed =
		typeof base === "string"
			? searchIndexedTemporalValue(base, false, type)
			: undefined;
	const epoch =
		parsed?.kind === "date"
			? Date.parse(`${parsed.value}T00:00:00Z`) / 86_400_000
			: parsed?.kind === "datetime"
				? (parsed.epochSecond + parsed.microsecond / 1_000_000) / 86_400
				: typeof base === "number" || typeof base === "boolean"
					? Number(base)
					: undefined;
	if (epoch === undefined) return true;
	if (unit === "years" || unit === "months") {
		const date = new Date(epoch * 86_400_000);
		const months =
			date.getUTCFullYear() * 12 +
			date.getUTCMonth() +
			(unit === "years" ? quantity * 12 : quantity);
		return months >= 12 && months < 120_000;
	}
	const perDay = {
		weeks: 1 / 7,
		days: 1,
		hours: 24,
		minutes: 1440,
		seconds: 86_400,
	}[unit];
	const shifted = epoch + quantity / perDay;
	return searchAcceptsEpochDays(
		type === "date" ? Math.floor(shifted) : shifted,
		type,
	);
}

/**
 * Resolve the semantic type that `date-add` inherits from its date operand.
 * The canonical checker resolves literals, coercions, properties, and runtime
 * bindings from the current record-query context. The context factory adds
 * implicit standard-property types without changing their SQL reads.
 */
function resolveDateAddBaseType(
	date: DomainExpression,
	ctx: ExpressionCompileContext,
): TemporalType {
	const reading = readingTemporalType(date, ctx);
	if (reading !== undefined) return reading;

	const resolved = scalarDataType(
		typeOf(date, recordQueryContextFor(ctx))?.data,
	);
	const temporal = asTemporalType(resolved);
	if (temporal !== undefined) return temporal;

	throw new Error(
		typeCheckerBypassMessage({
			where: "compileExpression.compileDateAdd",
			summary:
				"`date-add` reached SQL emission without a resolvable date-or-datetime base type",
			expected:
				"the canonical predicate type checker resolves the date operand to `date` or `datetime` before SQL compilation",
			received: `resolved type ${String(resolved)}`,
			hint: "Preserve the operand's declared type through runtime binding, or author an explicit date/datetime coercion; SQL must not guess from a property name or string value.",
		}),
	);
}

/**
 * Build an interval for one AST unit. Fixed-duration units use a one-unit
 * `make_interval(...)` multiplied by the quantity as `float8`: Postgres's
 * positional `weeks` / `days` / `hours` / `mins` arguments are integers, but
 * Nova and CCHQ both admit fractional fixed durations. Calendar-relative
 * months / years keep the direct positional call because CCHQ likewise
 * requires an integral count for those ambiguous units.
 *
 * - `days, q` → `make_interval(0, 0, 0, 1) * cast(q as float8)`
 * - `seconds, q` → `make_interval(0, 0, 0, 0, 0, 0, 1) * cast(q as float8)`
 * - `years, q` → `make_interval(<whole-number guard>(q))`
 *
 * CCHQ accepts integral decimal spellings such as `"1.0"` for calendar units
 * but rejects non-integral values as ambiguous. Postgres's `make_interval`
 * calendar slots accept only integers, and a direct numeric→integer cast would
 * silently round `1.5`. `calendarQuantityAsInteger` therefore checks
 * `q = trunc(q)` before casting and deliberately raises a Postgres cast error
 * on the invalid branch. The SQL boundary enforces the same runtime contract
 * even when the quantity came from a dynamic search-input binding.
 */
function makeIntervalForUnit(
	unit: DateAddInterval,
	quantityExpr: AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	const slot = DATE_ADD_INTERVAL_SLOT_INDEX[unit];
	const args: AliasableExpression<unknown>[] = [];
	for (let i = 0; i <= slot; i++) {
		args.push(
			i === slot && (unit === "months" || unit === "years")
				? calendarQuantityAsInteger(quantityExpr)
				: eb.val(i === slot ? 1 : 0),
		);
	}
	const interval = eb.fn("make_interval", args);
	return unit === "months" || unit === "years"
		? interval
		: eb(interval, "*", eb.cast(quantityExpr, "float8"));
}

/**
 * Adapt a numeric calendar quantity to `make_interval`'s integer slot without
 * rounding. The invalid branch depends on the runtime value, so Postgres only
 * evaluates its intentionally invalid text→integer cast when the quantity has
 * a fractional component. The quantity is read once (`bindOnce`): every
 * path reads it first in the whole-number check.
 */
function calendarQuantityAsInteger(
	quantityExpr: AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	return bindOnce(
		"calendar_quantity",
		eb.cast(quantityExpr, "numeric"),
		(numeric) =>
			eb
				.case()
				.when(eb(numeric, "=", eb.fn("trunc", [numeric])))
				.then(eb.cast(numeric, "integer"))
				.else(
					eb.cast(
						eb.fn("concat", [
							numeric,
							eb.cast(eb.val(" is not a whole month-or-year quantity"), "text"),
						]),
						"integer",
					),
				)
				.end(),
	);
}

/** A column's explicit string and concat ask Core for the spelling of
 * the chosen scalar just as a display template does. A SQL CASE cannot
 * combine the different SQL types, and converting each alternative to
 * text first would keep numeric NaN instead of trying the fallback. */
function printedColumnChoice(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	units = false,
): AliasableExpression<unknown> | undefined {
	if (
		!(ctx.columnEvaluation || ctx.deviceCaseCalculation) ||
		ctx.reading === "search" ||
		!selectedValues(expr).length ||
		!hasMixedColumnOutput(expr, recordQueryContextFor(ctx))
	)
		return;
	const value = compileCaseNodeTestValue(
		expr,
		columnContext(ctx),
		units ? "column-units" : "column",
	);
	if (!units) return caseScalarTextValue(value);
	return bindOnce("printed_choice", value, columnUnits);
}

function columnUnits(held: RawBuilder<unknown>) {
	return sql`coalesce(decode(${held}->>'units', 'hex'), public.nova_device_utf16(${caseScalarTextValue(held)}))`;
}

/**
 * `concat(parts)`. NULL parts are ignored (Postgres docs §
 * "String Functions" — observably identical to coercing NULL to
 * empty). Chosen over `||` (which propagates NULL) because the
 * AST's `concat` semantic is "each part casts to text at
 * evaluation"; `||` would need `COALESCE(part, '')` at every part.
 *
 * Cast every part explicitly rather than relying on Postgres's variadic
 * `concat(any...)` coercion. A freshly-authored Combined text expression is
 * valid with one blank literal part; Kysely binds that literal as a prepared
 * parameter, and `concat($1)` gives Postgres no type context for `$1`
 * (`42P18: could not determine data type of parameter`). The explicit casts
 * are both the AST's declared semantics and the type context every arity needs.
 */

function compileConcat(
	parts: ReadonlyArray<DomainExpression>,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	if (parts.some(carriesCaseUtf16))
		return utf16Text(concatCaseUtf16(parts, ctx));
	const partExprs = parts.map((p) =>
		eb.cast(printedColumnChoice(p, ctx) ?? compileTextOperand(p, ctx), "text"),
	);
	return eb.fn<string>("concat", partExprs);
}

/** Under `casedb` and indexed Results, mixed date/datetime operands need an explicit
 * viewer-midnight promotion: the date Core holds for a system date is
 * local midnight, so that is the instant it compares as. PostgreSQL's implicit
 * date -> timestamptz cast would otherwise use the connection timezone and
 * move the worker's calendar day. Homogeneous
 * calendar branches remain dates. Bare comparisons from HQ read their own
 * held values in compileHeldComparison and skip promotion entirely. */
export function compileComparisonValues(
	values: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown>[] {
	const promotions = temporalBranchPromotions(values, ctx);
	const choices =
		ctx.reading !== "search" &&
		values.some((value) => canReturnMultiSelect(value, ctx));
	return values.map((value, index) =>
		compileComparisonValue(value, ctx, promotions[index], choices),
	);
}

function compileComparisonValue(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	promoteDate: boolean,
	choices: boolean,
) {
	// Both operands compare as text, including branches that return a
	// Boolean literal (quoted on the wire) or a typed choice literal.
	return choices
		? deviceSelectionText(value, ctx)
		: compileBranchValue(value, ctx, promoteDate);
}

function temporalBranchPromotions(
	values: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
): boolean[] {
	const types = holdsCaseDates(ctx.reading, ctx.searchResultStorage)
		? values.map((value) => readingTemporalType(value, ctx))
		: [];
	const mixed = types.includes("date") && types.includes("datetime");
	return values.map((_, index) => mixed && types[index] === "date");
}

function compileTemporalBranch(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	promoteDate: boolean,
): AliasableExpression<unknown> {
	const compiled =
		value.kind === "term" &&
		value.term.kind === "field" &&
		canReturnNumericCaseText(value, ctx)
			? compileCast(value, "numeric", ctx)
			: compileExpression(value, ctx);
	return promoteDate
		? compilePinnedInstant(
				compiled,
				sqlViewerTimeZone(ctx.bindings.viewerTimeZone),
			)
		: compiled;
}

function readingTemporalType(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): TemporalType | undefined {
	return resolveCaseListTemporalType(
		value,
		recordQueryContextFor(ctx),
		ctx.reading,
		ctx.searchResultStorage,
	);
}

/** Whether a coercion's operand is a number, which the coercion reads as epoch
 * days rather than as text. */
function isNumericOperand(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): boolean {
	const type = scalarDataType(typeOf(value, recordQueryContextFor(ctx))?.data);
	return type === "int" || type === "decimal";
}

/** A blank numeric question is a legitimate branch result, not numeric text.
 * Storage projects SQL NULL to an omitted create value or a removed update
 * value. Keep arithmetic coercion separate: an executing calculation on that
 * unanswered question must retain its normal numeric error. */
/** Core tests each condition in order and returns the selected argument unchanged. */
function conditionalBranches(
	args: readonly DomainExpression[],
): DomainExpression {
	let result = args[args.length - 1];
	for (let i = args.length - 3; i >= 0; i -= 2) {
		result = {
			kind: "if",
			cond: args[i],
			// biome-ignore lint/suspicious/noThenProperty: Canonical expression arm.
			then: args[i + 1],
			else: result,
		};
	}
	return result;
}

type BranchCompiler = (
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	promoteDate: boolean,
	unpack?: "unpack",
) => AliasableExpression<unknown>;

/** JavaRosa cond() checks each condition until one holds and evaluates only
 * the chosen value. Keep that order and pass the remaining arms into the
 * guarded fallback just as for nested if(). */
function compileCond(
	args: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
	branch: BranchCompiler = compileBranchValue,
): AliasableExpression<unknown> {
	const [condition, value] = args;
	const rest = args.slice(2);
	const fallback: DomainExpression =
		rest.length === 1 ? rest[0] : { kind: "call", fn: "cond", args: rest };
	return compileIf(condition, value, fallback, ctx, branch, compileCondTest);
}

/** Core's cond() accepts a scalar as a test. Keep the held class of a
 * literal or answer (the predicate compiler already handles those) and
 * apply FunctionUtils.toBoolean to computed scalars. */
function compileCondTest(
	condition: DomainExpression,
	ctx: ExpressionCompileContext,
	predicate: NonNullable<ExpressionCompileContext["compilePredicate"]>,
): Expression<unknown> {
	if (ctx.caseDatumPosition !== undefined)
		return compileScalarTest(condition, ctx);
	if (condition.kind === "term" || isConditionArm(condition))
		return predicate(condition, ctx);
	return compileScalarTest(condition, ctx, "comparison");
}

function compileBranchValues(
	values: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
	contexts: readonly ExpressionCompileContext[],
	branch: BranchCompiler = compileResultBranchValue,
): AliasableExpression<unknown>[] {
	const promotions = temporalBranchPromotions(values, ctx);
	return values.map((value, index) =>
		branch(value, contexts?.[index] ?? ctx, promotions[index]),
	);
}

function compileResultBranchValue(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	promoteDate: boolean,
): AliasableExpression<unknown> {
	if (
		value.kind === "term" &&
		value.term.kind === "prop" &&
		isNumericOperand(value, ctx)
	) {
		// A result branch uses the arithmetic result type. PostgreSQL's direct
		// double-to-numeric cast rounds at 15 digits. The double's text keeps
		// the digits needed to round-trip it into a later comparison.
		return eb.cast(eb.cast(compileExpression(value, ctx), "text"), "numeric");
	}
	return compileBranchValue(value, ctx, promoteDate);
}

function compileBranchValue(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	promoteDate: boolean,
): AliasableExpression<unknown> {
	// A Date prompt's answer is text on the device. Give it its calendar
	// type before CASE or COALESCE combines it with today(): an unloaded
	// answer has a text failure marker, and projecting a bound answer in
	// a fallback resolves its parameter to text too. Presence tests and
	// direct reads still see the original answer, including a blank.
	if (
		!promoteDate &&
		ctx.reading !== "search" &&
		value.kind === "term" &&
		value.term.kind === "input" &&
		readingTemporalType(value, ctx) === "date"
	)
		return eb.cast(blankTemporalOperand(compileExpression(value, ctx)), "date");
	if (value.kind === "term" && value.term.kind === "field") {
		const type = ctx.formFieldTypes?.get(value.term.uuid);
		if (type === "int" || type === "decimal") {
			// An answer arrives as text. Without its own type, Postgres reads
			// a decimal answer against an integer literal as an integer.
			if (formAnswersFor(value.term, ctx.bindings)?.get(value.term.uuid) === "")
				return eb.cast(eb.val(null), "numeric");
			return compileCast(value, "numeric", ctx);
		}
	}
	return compileTemporalBranch(value, ctx, promoteDate);
}

type RowEffect = boolean | ReplayCheck;
interface ReplayCheck {
	/** Only the selector runs to decide a replay, never the value in
	 * either arm. A clock in an arm cannot make the selector throw. */
	readonly mayFail: boolean;
	compile(
		ctx: ExpressionCompileContext,
		read: (effect: RowEffect) => Expression<SqlBool>,
	): Expression<SqlBool>;
}

function selectorMayFail(effect: RowEffect): boolean {
	return typeof effect !== "boolean" && effect.mayFail;
}

function orderedEffect(effect: RowEffect, afterFailure: boolean): RowEffect {
	return afterFailure && selectorMayFail(effect) ? true : effect;
}

export interface RowEffects {
	/** Every successful choice supplies a nonempty clock. */
	readonly presentClock?: boolean;
	readonly clock?: boolean;
	readonly mayFailClock?: boolean;
	readonly converts?: boolean;
	/** An argument can reach a Search answer, even inside a row-dependent
	 * condition or value. The binding decides whether the answer is loaded. */
	readonly readsSearchInput: boolean;
	readonly waits: boolean;
	readonly draws: RowEffect;
	/** A wait which is not known to be nonnegative. */
	readonly mayFailWait: boolean;
	/** Another evaluation can change whether a wait fails. */
	readonly redrawWait: RowEffect;
}

function eitherEffect(left: RowEffect, right: RowEffect): RowEffect {
	if (!left || left === right) return right;
	if (!right || left === true) return left;
	if (right === true) return true;
	return {
		mayFail: left.mayFail || right.mayFail,
		compile: (_, read) => sql<SqlBool>`(${read(left)} or ${read(right)})`,
	};
}

/** Only a stable test can tell us which arm both visits will reach.
 * Never sample a draw or run a wait to decide whether to sample again. */
function selectedEffects(
	select: (ctx: ExpressionCompileContext) => Expression<unknown>,
	arms: readonly RowEffects[],
	selector: RowEffects,
): RowEffects {
	const choose = (key: "draws" | "redrawWait"): RowEffect => {
		const first = arms[0][key];
		if (arms.every((arm) => arm[key] === first)) return first;
		return {
			mayFail:
				!!selector.mayFailClock ||
				arms.some((arm) => selectorMayFail(arm[key])),
			compile(ctx, read) {
				const clauses = arms
					.slice(0, -1)
					.map(
						(arm, index) => sql`when ${eb.lit(index)} then ${read(arm[key])}`,
					);
				return sql<SqlBool>`(case (${select(ctx)}) ${sql.join(clauses, sql` `)}
				else ${read(arms[arms.length - 1][key])} end)`;
			},
		};
	};
	return {
		readsSearchInput:
			selector.readsSearchInput || arms.some((arm) => arm.readsSearchInput),
		waits: arms.some((arm) => arm.waits),
		mayFailWait: arms.some((arm) => arm.mayFailWait),
		draws: choose("draws"),
		redrawWait: choose("redrawWait"),
	};
}

const NO_EFFECTS: RowEffects = {
	readsSearchInput: false,
	waits: false,
	mayFailWait: false,
	draws: false,
	redrawWait: false,
};

function conditionalEffects(
	test: DomainExpression,
	yes: RowEffects,
	no: RowEffects,
	cache: Map<ExpressionNode, RowEffects>,
	scalarTest = false,
): RowEffects {
	// A stable prefix can settle a compound condition before any draws.
	// Carry the actual result arms through the short-circuit chain so
	// that the prefix also guards a second draw inside the chosen arm.
	if (test.kind === "and" || test.kind === "or") {
		const all = test.kind === "and";
		let tail = all ? yes : no;
		for (let i = test.clauses.length - 1; i >= 0; i--)
			tail = conditionalEffects(
				test.clauses[i],
				all ? tail : yes,
				all ? no : tail,
				cache,
			);
		return tail;
	}
	if (test.kind === "not")
		return conditionalEffects(test.clause, no, yes, cache);
	const condition = rowEffects(test, cache);
	// A stable selector can settle the active arm on this case, including
	// a calendar comparison. The parent must keep that decision behind
	// any preceding argument that can fail.
	if (
		!condition.draws &&
		!condition.waits &&
		!condition.readsSearchInput &&
		yes === no
	)
		return yes;
	if (!condition.draws && !condition.waits)
		return selectedEffects(
			(ctx) =>
				sql`case when (${ifTest(test, ctx, scalarTest ? compileCondTest : undefined)}) then 0 else 1 end`,
			[yes, no],
			condition,
		);
	// A changing selector can reach either arm. Do not run an arm's
	// own conditions speculatively, ahead of this selector.
	return {
		readsSearchInput:
			condition.readsSearchInput || yes.readsSearchInput || no.readsSearchInput,
		waits: condition.waits || yes.waits || no.waits,
		mayFailWait: condition.mayFailWait || yes.mayFailWait || no.mayFailWait,
		draws: Boolean(yes.draws || no.draws) || condition.draws,
		redrawWait:
			Boolean(yes.redrawWait || no.redrawWait) ||
			eitherEffect(
				condition.redrawWait,
				(yes.mayFailWait || no.mayFailWait) && condition.draws,
			),
	};
}

function branchEffects(
	node: ExpressionNode,
	cache: Map<ExpressionNode, RowEffects>,
): RowEffects | undefined {
	if (node.kind === "if")
		return conditionalEffects(
			node.cond,
			rowEffects(node.then, cache),
			rowEffects(node.else, cache),
			cache,
		);
	if (node.kind === "call" && node.fn === "cond") {
		const { args } = node;
		let effects = rowEffects(args[args.length - 1], cache);
		for (let i = args.length - 3; i >= 0; i -= 2)
			effects = conditionalEffects(
				args[i],
				rowEffects(args[i + 1], cache),
				effects,
				cache,
				true,
			);
		return effects;
	}
	if (node.kind === "and" || node.kind === "or")
		return conditionalEffects(node, NO_EFFECTS, NO_EFFECTS, cache);
	if (node.kind === "switch") {
		const selector = rowEffects(node.on, cache);
		if (!selector.waits && !selector.draws)
			return selectedEffects(
				(ctx) => switchIndex(node.on, node.cases, ctx),
				[
					...node.cases.map((arm) => rowEffects(arm.then, cache)),
					rowEffects(node.fallback, cache),
				],
				selector,
			);
	}
}

/** A draw can change a later child's reach only when the earlier value
 * guards that child. A result arm never guards a sibling. In particular
 * concat, arithmetic and sleep evaluate every operand, and coalesce's
 * eager pass visits every argument before the first value is chosen. */
function guardsLaterValue(
	node: ExpressionNode,
	role: ExpressionChildRole,
): boolean {
	if (role.kind === "form-step-filter") return true;
	switch (node.kind) {
		case "switch":
			return role.slot === "on" || role.slot === "when";
		case "in":
		case "between":
		case "multi-select-contains":
		case "when-input-present":
		case "within-distance":
		case "cases":
		case "table-rows":
		case "worker-groups":
		case "locations":
		case "filtered-nodes":
		case "project":
			return true;
		default:
			return false;
	}
}

/** A nested fallback asks about its own arguments again. Summarize each
 * subtree once, including calls inside a term's filters, without retaining
 * any SQL values or sharing draws between evaluation sites. */
export function rowEffects(
	node: ExpressionNode,
	cache: Map<ExpressionNode, RowEffects>,
): RowEffects {
	const known = cache.get(node);
	if (known) return known;
	const branches = branchEffects(node, cache);
	// A choice can change the time without ever making the next
	// fallback necessary. Derive this once per expression, not at
	// every enclosing replay boundary.
	const presentClock =
		node.kind === "term"
			? node.term.kind === "literal" &&
				node.term.data_type === "datetime" &&
				!!node.term.value
			: node.kind === "coalesce"
				? node.values.some((v) => rowEffects(v, cache).presentClock)
				: node.kind === "datetime-coerce"
					? rowEffects(node.value, cache).presentClock
					: node.kind === "call" && node.fn === "sleep" && node.args[1]
						? rowEffects(node.args[1], cache).presentClock
						: (node.kind === "if" ||
								node.kind === "switch" ||
								(node.kind === "call" && node.fn === "cond")) &&
							selectedValues(node).every(
								(v) => rowEffects(v, cache).presentClock,
							);
	let clock = isRowClock(node);
	let mayFailClock =
		node.kind === "datetime-coerce" || node.kind === "date-coerce";
	if (branches) {
		for (const child of expressionChildren(node)) {
			if (child.kind === "relation") continue;
			const nested = rowEffects(child.value, cache);
			clock ||= !!nested.clock;
			mayFailClock ||= !!nested.mayFailClock;
		}
		const effects = clock
			? {
					...branches,
					clock,
					presentClock,
					mayFailClock: mayFailClock || !!branches.draws,
					converts: passesConversion(node, cache),
				}
			: branches;
		cache.set(node, effects);
		return effects;
	}
	const pause = node.kind === "call" && CASE_ROW_PAUSE_FUNCTIONS.has(node.fn);
	const duration = pause ? node.args[0] : undefined;
	let readsSearchInput = node.kind === "input";
	let waits = pause;
	let draws: RowEffect =
		node.kind === "call" && CASE_ROW_DRAW_FUNCTIONS.has(node.fn);
	// A direct random() is always below one. Its integer wait is zero.
	const canFail =
		pause &&
		!(
			(duration?.kind === "term" &&
				duration.term.kind === "literal" &&
				Number(duration.term.value) > -1) ||
			(duration?.kind === "call" && duration.fn === "random")
		);
	let mayFailWait = canFail;
	let redrawWait: RowEffect = false;
	let drawnGuard: RowEffect = false;
	let earlierFailure = false;
	for (const child of expressionChildren(node)) {
		if (child.kind === "relation") continue;
		const nested = rowEffects(child.value, cache);
		// A predicate over another row has its own variables. Its choices
		// cannot be tested in the enclosing calculation's row.
		// Never read a later selector before an earlier failure or
		// outside its short-circuit guard.
		const guard = guardsLaterValue(node, child.role);
		// The selector itself always runs on this row. Only later
		// comparisons and value arms can be skipped by its result.
		const slot =
			child.role.kind === "form-step-filter" ? undefined : child.role.slot;
		const first =
			((node.kind === "in" || node.kind === "between") && slot === "left") ||
			(node.kind === "switch" && slot === "on") ||
			((node.kind === "multi-select-contains" ||
				node.kind === "within-distance") &&
				slot === "property");
		const local =
			(first || (!guard && node.kind !== "switch")) &&
			child.role.kind !== "form-step-filter" &&
			child.role.slot !== "where";
		const draw = local
			? orderedEffect(nested.draws, earlierFailure)
			: Boolean(nested.draws);
		redrawWait = eitherEffect(
			redrawWait,
			local
				? orderedEffect(nested.redrawWait, earlierFailure)
				: Boolean(nested.redrawWait),
		);
		// A negative duration is rejected after the value. Only the
		// duration's own work can precede that value's selector.
		earlierFailure ||=
			nested.mayFailWait || !!nested.mayFailClock || (pause && !!nested.draws);
		if (canFail && child.value === duration)
			redrawWait = eitherEffect(redrawWait, draw);
		if (nested.mayFailWait) redrawWait = eitherEffect(redrawWait, drawnGuard);
		if (guard) drawnGuard = eitherEffect(drawnGuard, draw);
		readsSearchInput ||= nested.readsSearchInput;
		waits ||= nested.waits;
		clock ||= !!nested.clock;
		mayFailClock ||= !!nested.mayFailClock;
		draws = eitherEffect(draws, draw);
		mayFailWait ||= nested.mayFailWait;
	}
	const effects = {
		readsSearchInput,
		waits,
		draws,
		mayFailWait,
		redrawWait,
		clock,
		presentClock,
		mayFailClock: mayFailClock || (clock && !!draws),
		converts: clock && passesConversion(node, cache),
	};
	cache.set(node, effects);
	return effects;
}

function blankCaseScalar(value: AliasableExpression<unknown>) {
	return sql<SqlBool>`(coalesce(${value} #>> '{}', '') = '' or
		${value}->>'unroundedDay' is not null or
		(jsonb_typeof(${value}) = 'array' and coalesce(${value}->>0, 'NaN') = 'NaN'))`;
}

/** XpathCoalesceFunc sets evaluateArgsFirst, so even a later argument can
 * fail the column. Build the array before choosing from it. Draws and waits
 * are unavailable in this slot, so the second evaluation in evalBody can
 * reuse each value. The last argument is returned even when it is blank. */
function compileColumnCoalesce(
	values: readonly DomainExpression[],
	ctx: ExpressionCompileContext,
	branch: BranchCompiler,
): AliasableExpression<unknown> {
	const candidates = values.map((value) => sql`(${branch(value, ctx, false)})`);
	const value = sql.ref("candidate.value");
	return sql`(select ${value}
		from unnest(array[${sql.join(candidates)}]::jsonb[]) with ordinality as candidate(value, position)
		where candidate.position = ${values.length} or not ${blankCaseScalar(value)}
		order by candidate.position limit 1)`;
}

function refuseReplay(
	ctx: ExpressionCompileContext,
	step: Expression<unknown>,
) {
	const row = sql.ref(`${ctx.anchorAlias}.case_id`);
	return ctx.deferredWait
		? sql`${ctx.deferredWait.markLimit} is null`
		: sql`(${LIST_REPLAY_LIMIT}::text || left(${row}::text, 0) || left(${step}::text, 0))::int = 0`;
}
/** A single parse reads dozens of fields. A second parse leaves room
 * for the two pairs in a conversion and a formatter. Short guards and
 * selected fallbacks spend the same six doublings in either order. */
function clockCost(iteration?: InstantIteration): number {
	if (!iteration) return 0;
	return iteration.doublings + 4 * Math.max(0, iteration.calendars - 1);
}

/** A stable row needs only the first visit, including inside nested
 * conversions. Suppressing the limit alone would still double the work. */
function clockPair(
	ctx: ExpressionCompileContext,
	source: DomainExpression,
	read: (inner: ExpressionCompileContext) => AliasableExpression<unknown>,
	result?: Parameters<typeof readInstantPair>[3],
) {
	const cache = ctx.rowEffects ?? new Map<ExpressionNode, RowEffects>();
	const effect = rowEffects(source, cache).draws;
	const plan =
		effect === true
			? undefined
			: replayPlan(
					ctx,
					(ctx.instantIteration?.depth ?? 0) + 1,
					effect,
					sql`true`,
				);
	const inner = plan
		? { ...ctx, rowEffects: cache, replayChecks: plan.checks }
		: { ...ctx, rowEffects: cache };
	const pair = readInstantPair(
		ctx.instantIteration,
		(iteration) => clockRead(inner, iteration, source, read),
		plan && sql`(${plan.needed})`,
		result,
	);
	return plan ? sql`(${plan.prefix} select ${pair})` : pair;
}

/** Charge only a reached repeat. A stable arm on this row can use the
 * first field again, even if other cases draw a new value at each slot. */
function clockRead(
	ctx: ExpressionCompileContext,
	iteration: InstantIteration,
	source: DomainExpression,
	read: (inner: ExpressionCompileContext) => AliasableExpression<unknown>,
) {
	const { step, previous } = iteration;
	const cost = clockCost(iteration);
	const cache = ctx.rowEffects ?? new Map<ExpressionNode, RowEffects>();
	const draws = rowEffects(source, cache).draws;
	const maybeLimited =
		cost > MAX_LIST_REPLAYS || (cost > 0 && ctx.remainingReplays !== undefined);
	const inner = { ...ctx, rowEffects: cache, instantIteration: iteration };
	if ((!maybeLimited && !previous) || (draws === true && !maybeLimited))
		return afterWait(ctx, read(inner));
	const plan = replayPlan(ctx, iteration.depth, draws, sql`true`);
	const value = read({ ...inner, replayChecks: plan.checks });
	const remaining = ctx.remainingReplays ?? eb.lit(MAX_LIST_REPLAYS);
	const allowed = maybeLimited
		? sql`case when ${step} > 1 and ${remaining} < ${eb.lit(cost)} and (${plan.needed})
			then ${refuseReplay(ctx, step)} else true end`
		: sql`true`;
	const result =
		previous && draws !== true
			? sql`coalesce(case when ${step} > 1 and not (${plan.needed}) then ${previous} end, (${value}))`
			: value;
	return afterWait(
		ctx,
		sql`(${plan.prefix} select case when ${allowed} then (${result}) end)`,
	);
}

/** A fallback chain can ask the same question at every level. Give each
 * stable choice one name, in dependency order, so even alternating choices
 * and fallbacks print each check once. A scalar reference inside CASE keeps
 * a skipped arm's checks lazy. No choice holds a draw or a wait. */
function replayPlan(
	ctx: ExpressionCompileContext,
	index: number,
	effect: RowEffect,
	selected: Expression<unknown>,
	participants: readonly RowEffect[] = [],
) {
	const row = operandRow(ctx);
	const existing = ctx.replayChecks?.row.every((key, i) => key === row[i])
		? ctx.replayChecks.byCheck
		: undefined;
	const declarations: RawBuilder<unknown>[] = [];
	let checks: Map<ReplayCheck, Expression<SqlBool>> | undefined;
	const read = (check: RowEffect): Expression<SqlBool> => {
		if (typeof check === "boolean") return eb.lit(check);
		const ref = (checks ?? existing)?.get(check);
		if (ref) return ref;
		const value = check.compile(ctx, read);
		const name = sql.id(
			branchAlias(
				ctx,
				`replay_${index}_${(existing?.size ?? 0) + declarations.length}`,
			),
		);
		declarations.push(
			sql`${name} as materialized (select (${value}) as active)`,
		);
		const result = sql<SqlBool>`(select active from ${name})`;
		checks ??= new Map(existing);
		checks.set(check, result);
		return result;
	};
	const needed =
		effect === true
			? selected
			: sql`case when ${selected} then ${read(effect)} else false end`;
	const active = participants.map(read);
	return {
		needed,
		active,
		checks: checks ? { row, byCheck: checks } : ctx.replayChecks,
		prefix: declarations.length ? sql`with ${sql.join(declarations)}` : sql``,
	};
}

/** A datetime conversion can supply text, even text that names no moment.
 * A date() inside the conversion must still run. A cast for the surrounding
 * operation belongs after selection (datetimeCoerceValue in the printer). */
function passesConversion(
	node: ExpressionNode,
	cache: Map<ExpressionNode, RowEffects>,
): boolean {
	if (node.kind === "datetime-coerce") return true;
	const converted = (value: DomainExpression) =>
		!!rowEffects(value, cache).converts;
	if (node.kind === "call") {
		// sleep passes on its value, never its wait.
		const outputs = FUNCTION_REGISTRY.get(node.fn)?.passThrough?.(
			node.args.length,
		);
		return node.args.some(
			(arg, i) => outputs?.has(i) === true && converted(arg),
		);
	}
	return (
		(node.kind === "coalesce" ||
			node.kind === "switch" ||
			node.kind === "if") &&
		selectedValues(node).some(converted)
	);
}

function suppliesDatetimeConversion(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): boolean {
	return !!rowEffects(value, ctx.rowEffects ?? new Map()).converts;
}

interface ClockVisit {
	readonly pass: Expression<number>;
	readonly original: Expression<number>;
	readonly remaining: Expression<number>;
	readonly active: readonly Expression<SqlBool>[];
}

function boundedReplay(
	ctx: ExpressionCompileContext,
	index: number,
	effect: RowEffect,
	selected: Expression<unknown>,
	compile: (
		inner: ExpressionCompileContext,
		visit: ClockVisit,
	) => AliasableExpression<unknown>,
	participants: readonly RowEffect[] = [],
): AliasableExpression<unknown> {
	// Compile the child once. Two copies at each level would double
	// the SQL for every nested coalesce. The pass identifies each
	// draw for both the fresh and the held Android calculation.
	const series = branchAlias(ctx, `passes_${index}`);
	const key = `${series}.pass`;
	const budget = branchAlias(ctx, `budget_${index}`);
	const available =
		ctx.remainingReplays ?? sql<number>`${MAX_LIST_REPLAYS}::int`;
	const remaining = sql.ref<number>(`${budget}.remaining`);
	const plan = replayPlan(ctx, index, effect, selected, participants);
	const original = sql.ref<number>(`${budget}.original`);
	// Pass a reference to the enclosing arm rather than printing
	// every earlier test at every alternating if/coalesce level.
	const arm = ctx.numericBranchCondition;
	const scopeColumn = arm ? sql`, (${arm}) as in_arm` : sql``;
	const pass = sql.ref<number>(key);
	const child = compile(
		{
			...ctx,
			replayChecks: plan.checks,
			remainingReplays: remaining,
			numericBranchCondition: arm
				? sql.ref<SqlBool>(`${budget}.in_arm`)
				: undefined,
			numericBranchDepth: (ctx.numericBranchDepth ?? 0) + 1,
			drawRowKeys: [...(ctx.drawRowKeys ?? []), key],
		},
		{ pass, original, remaining, active: plan.active },
	);
	// Both visits inherit the reduced budget. Only the second visit
	// can hit the limit, and the first can still fail a real wait.
	// Tie the failing cast to the actual case and pass so planning
	// or reading an empty list cannot raise it. No case data escapes.
	const refuse = refuseReplay(ctx, pass);
	// The clock pass checks each argument it reaches. A stable prefix
	// can make a later changing argument eager-only on this row.
	const guarded = participants.length
		? afterWait(ctx, child)
		: afterWait(
				ctx,
				sql`case when (case
		when ${pass} = 2 and ${remaining} < ${eb.lit(clockCost(ctx.instantIteration))} then ${refuse}
		else true end) then (${child}) end`,
			);
	// Give the planner a literal two-row bound. A variable upper
	// bound on generate_series estimates 1,000 rows at each level.
	return sql`(${plan.prefix} select (array_agg(result.value order by ${pass} desc))[1]
		from (select ${available} as original, ${available} - case when ${plan.needed} then 1 else 0 end as remaining${scopeColumn} offset 0) as ${sql.id(budget)}
		cross join lateral (select visit from (values (1), (2)) as visits(visit)
			where visit = 1 or ${remaining} < ${original} offset 0) as ${sql.id(series)}(pass)
		cross join lateral (select (${guarded}) as value offset 0) as result)`;
}

/** Skip blank values while preserving the result's SQL type. Casting only
 * the blank check avoids comparing numbers, dates or booleans with `''`. */
function compileCoalesce(
	values: ReadonlyArray<DomainExpression>,
	parent: ExpressionCompileContext,
	branch: BranchCompiler = compileResultBranchValue,
	heldValue = false,
	replayClock = false,
): AliasableExpression<unknown> {
	const cache = parent.rowEffects ?? new Map<ExpressionNode, RowEffects>();
	const ctx = parent.rowEffects ? parent : { ...parent, rowEffects: cache };
	if (
		ctx.reading !== "search" &&
		(branch === compileResultBranchValue ||
			branch === compileDateFormattingInstant) &&
		values.some((value) => rowEffects(value, cache).converts)
	) {
		const selected = compileCoalesce(values, ctx, (value, inner) =>
			deviceTemporalText(value, inner, true),
		);
		// With no offset the formatter reads a wall clock in the worker's
		// zone. An instant comparison reads the same spelling at UTC.
		return convertAfterWait(ctx, selected, (text) =>
			compilePinnedInstant(
				text,
				branch === compileDateFormattingInstant
					? sqlViewerTimeZone(ctx.bindings.viewerTimeZone)
					: "UTC",
			),
		);
	}
	// A clock may fail to parse on the first visit, even when another
	// value wins. Finish the eager arguments in order before rereading
	// the selected prefix. Share the list's replay budget with waits.
	const clock =
		ctx.reading !== "search" &&
		(replayClock ||
			ctx.instantIteration !== undefined ||
			values.some((value) => rowEffects(value, cache).clock));
	return compileCoalescePass(
		values,
		ctx,
		branch,
		heldValue,
		cache,
		clock ? "prefix" : undefined,
	);
}

function compileCoalescePass(
	values: ReadonlyArray<DomainExpression>,
	ctx: ExpressionCompileContext,
	branch: BranchCompiler,
	heldValue: boolean,
	cache: Map<ExpressionNode, RowEffects>,
	visit?: "prefix" | ClockVisit,
	start = 0,
	promotions = branch === compileResultBranchValue
		? temporalBranchPromotions(values, ctx)
		: [],
): AliasableExpression<unknown> {
	const replay = visit === "prefix" ? undefined : visit;
	const eager = replay && sql<SqlBool>`${replay.pass} = 1`;
	let settled: Expression<SqlBool> | undefined;
	const valueExprs: AliasableExpression<unknown>[] = [];
	let valueContext = ctx;
	let query: DynamicBranchQuery | undefined;
	for (let index = start; index < values.length; index++) {
		const v = values[index];
		// A standalone SELECT resolves an untyped NULL to text. Omit literal
		// nulls instead, retaining the original positions for blank handling.
		if (v.kind === "term" && v.term.kind === "literal" && v.term.value === null)
			continue;
		// XpathCoalesceFunc requests an eager pass over every argument before
		// looking for the first nonblank one. Even the fallback can fail a
		// wait. A stable value serves both passes. A draw can take a different
		// branch on the second pass, which runs only if this value is needed.
		const effects = rowEffects(v, cache);
		const { waits, redrawWait } = effects;
		// A column can leave the held-class carrier to compute text, a
		// number or a test. Even a later argument there can fail, e.g.
		// substr with a negative adjusted end. Keep the enclosing if's
		// guard but never guard that argument by an earlier success.
		// Plain bound terms retain COALESCE's type inference. An unloaded
		// prompt can fail on its own and must also be projected.
		const eagerRead =
			waits ||
			(ctx.bindings.searchInputsNotLoaded && effects.readsSearchInput) ||
			(ctx.columnEvaluation && v.kind !== "term");
		// Bind a clock's stable prefix once. A present value there means
		// the remaining arguments run only on the eager visit, even when
		// the prefix differs between cases. Pass their full budget along.
		const replayTail = visit === "prefix" && !!effects.draws;
		let scope =
			visit === "prefix" || (eagerRead && !visit) ? ctx : valueContext;
		if (replay && settled)
			scope = {
				...scope,
				remainingReplays: sql<number>`case when ${settled} then ${replay.original} else ${replay.remaining} end`,
			};
		const unpack = index === values.length - 1 ? undefined : "unpack";
		const read = (inner: ExpressionCompileContext) => {
			const value = branch(v, inner, promotions[index], unpack);
			return unpack &&
				branch === compileDateFormattingInstant &&
				inner.reading !== "search" &&
				returnsCalculatedDay(v, inner) &&
				readsCalendarDay(v, inner)
				? fallbackDayClock(value, inner)
				: value;
		};
		let compiled: AliasableExpression<unknown>;
		if (replayTail) {
			// The decision to start a second pass comes before the eager
			// arguments. A later calendar cannot run here if an earlier
			// argument could fail first. Keep each individual decision lazy
			// for the reached argument on the second pass.
			let earlierFailure = false;
			let draws: RowEffect = false;
			const participants = values.slice(index).map((value) => {
				const current = rowEffects(value, cache);
				draws = eitherEffect(
					draws,
					orderedEffect(current.draws, earlierFailure),
				);
				earlierFailure ||= current.mayFailWait || !!current.mayFailClock;
				return current.draws;
			});
			compiled = boundedReplay(
				ctx,
				index,
				draws,
				valueContext.numericBranchCondition ?? sql`true`,
				(inner, pass) =>
					compileCoalescePass(
						values,
						inner,
						branch,
						heldValue,
						cache,
						pass,
						index,
						promotions,
					),
				participants,
			);
			if (!query) return compiled;
		} else if (redrawWait && !visit) {
			compiled = boundedReplay(
				ctx,
				index,
				redrawWait,
				valueContext.numericBranchCondition ?? sql`true`,
				read,
			);
		} else compiled = read(scope);
		if (replay && effects.draws) {
			const allowed = sql`case when ${replay.pass} = 2
				and ${replay.remaining} < ${eb.lit(clockCost(ctx.instantIteration))}
				and ${replay.active[index - start]} then ${refuseReplay(ctx, replay.pass)} else true end`;
			compiled = sql`case when (${allowed}) then (${compiled}) end`;
		}
		// XpathCoalesceFunc unpacks every non-final candidate. A projected
		// fallback must run even when the first argument wins. Keep untyped
		// literal parameters inside COALESCE for type inference.
		const mustProject =
			eagerRead ||
			replayTail ||
			(visit && !(v.kind === "term" && v.term.kind === "literal"));
		if (index === values.length - 1 && !mustProject && !ctx.deferredWait) {
			valueExprs.push(compiled);
			break;
		}
		if (scope.numericBranchCondition !== undefined) {
			compiled = eb
				.case()
				.when(scope.numericBranchCondition)
				.then(compiled)
				.else(eb.val(null))
				.end();
		}
		const alias = branchAlias(ctx, `coalesce_${index}`);
		const projection = projectBranchValue(afterWait(ctx, compiled), alias, ctx);
		const append = (
			part: AliasedExpression<{ value: unknown }, string>,
		): DynamicBranchQuery =>
			query
				? query.crossJoinLateral(part)
				: (eb.selectFrom(part) as unknown as DynamicBranchQuery);
		const value = branchValueRef(alias);
		if (replayTail || index === values.length - 1) {
			query = append(projection);
			valueExprs.push(value);
			break;
		}
		const blank = heldValue
			? blankCaseScalar(value)
			: branch === compileCaseCopyWrite || branch === compileSubmittedBranch
				? sql<SqlBool>`(case when jsonb_typeof(${value}) = 'object' then coalesce(${value}->>'caseLeaf', ${value}->>'submitted', '') = '' else coalesce(${value} #>> '{}','') = '' or ${value} = '[]'::jsonb end)`
				: branch === compileCaseUtf16
					? sql<SqlBool>`(${value} is null or octet_length(${value}) = 0)`
					: eb.or([eb(value, "is", null), eb(eb.cast(value, "text"), "=", "")]);
		valueExprs.push(eb.case().when(blank).then(null).else(value).end());
		// During the eager visit run every projection, keeping the first
		// present value in case a stable clock needs no second visit.
		const missing = eb.or([eb(value, "is", null), blank]);
		if (replay && effects.presentClock) {
			settled = eb.lit(true);
		} else if (replay && effects.draws !== true) {
			// No fresh choice before this nonblank, stable argument can
			// make the next one win. Its eager evaluation still matters.
			settled = sql<SqlBool>`case when ${settled ?? eb.lit(false)} then true
				when ${missing} then false else not ${replay.active[index - start]} end`;
		}
		valueContext = withNumericBranchCondition(
			valueContext,
			eager ? eb.or([missing, eager]) : missing,
		);
		// A two-value fallback has only one preceding test. For a wider
		// one, store the running decisions alongside this argument. Both
		// its successor and a nested replay then read one column instead
		// of repeating every earlier blank check and selector.
		if (values.length - start <= 2) {
			query = append(projection);
			continue;
		}
		query = append(
			eb
				.selectFrom(projection)
				.select([
					value.as("value"),
					sql<SqlBool>`${valueContext.numericBranchCondition}`.as("reached"),
					...(settled ? [sql<SqlBool>`${settled}`.as("settled")] : []),
				])
				.offset(eb.lit(0))
				.as(alias),
		);
		if (settled) settled = sql.ref<SqlBool>(`${alias}.settled`);
		valueContext = {
			...valueContext,
			numericBranchCondition: sql.ref<SqlBool>(`${alias}.reached`),
		};
	}
	return query
		? query.select(eb.fn<unknown>("coalesce", valueExprs).as("value"))
		: (valueExprs[0] ?? eb.val(null));
}

/**
 * `if` → `CASE WHEN <cond> THEN <then> ELSE <else> END`. `cond`
 * routes through the `compilePredicate` thunk (the cycle break);
 * an absent thunk is a caller-setup error and throws.
 */
function ifTest(
	cond: DomainExpression,
	ctx: ExpressionCompileContext,
	test?: typeof compileCondTest,
) {
	const compilePredicate = ctx.compilePredicate;
	if (compilePredicate === undefined) {
		throw new Error(
			missingPredicateThunkMessage({
				where: "compileExpression",
				arm: "if",
				slot: "`if` arm carries a `DomainExpression` condition",
			}),
		);
	}
	if (test) return test(cond, ctx, compilePredicate);
	return ctx.caseDatumPosition !== undefined
		? compileScalarTest(cond, ctx)
		: compilePredicate(cond, ctx);
}

function compileIf(
	cond: DomainExpression,
	thenBranch: DomainExpression,
	elseBranch: DomainExpression,
	ctx: ExpressionCompileContext,
	branch: BranchCompiler = compileBranchValue,
	test?: typeof compileCondTest,
): AliasableExpression<unknown> {
	const alias = branchAlias(ctx, "if");
	const projection = projectBranchValue(ifTest(cond, ctx, test), alias, ctx);
	const condExpr = branchValueRef(alias);
	const selected = eb.fn.coalesce(
		condExpr as Expression<boolean>,
		eb.val(false),
	);
	const [thenExpr, elseExpr] = compileBranchValues(
		[thenBranch, elseBranch],
		ctx,
		[
			withNumericBranchCondition(ctx, selected),
			withNumericBranchCondition(ctx, eb.not(selected)),
		],
		branch,
	);
	// Passing typed expressions (not raw values) to `.then` /
	// `.else` keeps the parameter channel consistent — Kysely
	// otherwise inlines numbers / booleans / null directly into the
	// SQL instead of retaining the common bound-value path.
	const result = eb
		.case()
		.when(condExpr as Expression<boolean>)
		.then(thenExpr)
		.else(elseExpr)
		.end();
	return eb
		.selectFrom(projection)
		.select(
			afterWait(ctx, result).as("value"),
		) as unknown as AliasableExpression<unknown>;
}

/** A device switch is a chain of independent equalities. Even if every
 * arm compares two numbers, a simple SQL CASE tests exact equality and
 * misses Core's tolerance. Use the same scalar comparison for mixed
 * answers and blank literals. */
function switchNeedsCaseScalar(
	on: DomainExpression,
	cases: readonly SwitchCase[],
	ctx: ExpressionCompileContext,
) {
	if (canReturnNumericCaseText(on, ctx, "comparison")) return true;
	const type = scalarDataType(typeOf(on, recordQueryContextFor(ctx))?.data);
	if (type === "int" || type === "decimal") return true;
	if (
		!canReturnMultiSelect(on, ctx) &&
		type !== "text" &&
		type !== "single_select"
	)
		return false;
	return cases.some(
		({ when }) =>
			when.kind === "literal" &&
			(when.value === null || typeof when.value === "number"),
	);
}

/** A blank arm reads text, while each timestamp reads a parsed instant.
 * Use the same ordered tests as switch when both readings are needed,
 * or to parse an indexed Results day just once for all the tests. */
export function compileDeviceInstantMembership(
	pred: Extract<DomainExpression, { kind: "in" }>,
	ctx: ExpressionCompileContext,
): Expression<SqlBool> | undefined {
	const { left, values } = pred;
	if (ctx.reading === "search") return undefined;
	const bothReadings =
		left.kind !== "term" &&
		values.some(
			(value) =>
				value.kind === "literal" &&
				(value.value === null || value.value === ""),
		) &&
		(suppliesDatetimeConversion(left, ctx) ||
			returnsClockCall(left) ||
			mixedCaseScalars(left, ctx));
	if (
		(!bothReadings && !needsPrintedClock(left, ctx)) ||
		drawsPerCaseRowCheck(left)
	)
		return undefined;
	const selected = instantDispatch(
		left,
		values.map((when) => ({ when })),
		ctx,
		false,
	);
	if (selected !== undefined)
		return sql<SqlBool>`(${selected} < ${eb.lit(values.length)})`;
}

/** Index of the first matching test, or the number of tests for a miss. */
function instantDispatch(
	on: DomainExpression,
	cases: ReadonlyArray<Pick<SwitchCase, "when">>,
	ctx: ExpressionCompileContext,
	drawn: boolean,
) {
	if (
		ctx.reading !== "search" &&
		cases.some(
			({ when }) => when.kind === "literal" && when.data_type === "datetime",
		)
	) {
		const types = recordQueryContextFor(ctx, "printed");
		const subject = instantOperand(on, types);
		// A case can only name a literal or choice. Every nonblank
		// datetime literal has the same comparison plan, so walk the
		// subject's leaves once even for many different timestamps.
		const tests = cases.map(({ when }) => {
			const match = { kind: "term" as const, term: when };
			const operand = instantOperand(match, types);
			return {
				match,
				operand,
				instant: operand.kind === "leaf" && operand.class === "literal-instant",
			};
		});
		const first = tests.findIndex((test) => test.instant);
		if (
			first >= 0 &&
			comparisonPlan("eq", subject, tests[first].operand) === "lowered" &&
			!unlowerableLeaves(subject).length
		) {
			type Test = (typeof tests)[number];
			const dispatch = (
				equal: (test: Test) => Expression<unknown>,
				start = 0,
				end = cases.length,
				fallback: Expression<unknown> = eb.lit(cases.length),
			) => {
				const clauses = tests
					.slice(start, end)
					.map((test, i) => sql`when ${equal(test)} then ${eb.lit(start + i)}`);
				return sql`(case ${sql.join(clauses, sql` `)} else ${fallback} end)`;
			};
			const same = (value: AliasableExpression<unknown>, test: Test) =>
				compareInstantMicros(
					value,
					"=",
					compileInstantMicros(test.operand, test.match, ctx),
				);
			if (drawn)
				return dispatch((test) =>
					test.instant
						? same(compileInstantMicros(subject, on, ctx), test)
						: caseScalarEquality(
								compileCaseNodeTestValue(on, ctx, "comparison"),
								compileCaseNodeTestValue(test.match, ctx),
								ctx,
							),
				);
			const spelling =
				subject.kind === "leaf"
					? instantLeafSpelling(subject, "operand")
					: undefined;
			const blank = ({ match }: Test) =>
				match.term.kind === "literal" &&
				(match.term.value === null || match.term.value === "");
			// A folded literal always names a moment. A blank arm cannot
			// match it and must not turn its count into local calendar text.
			if (
				tests.every(
					(test) => test.instant || (spelling?.kind === "count" && blank(test)),
				)
			)
				return bindOnce(
					"switch_instant",
					compileInstantMicros(subject, on, ctx),
					(value) =>
						dispatch((test) =>
							test.instant ? same(value, test) : eb.lit(false),
						),
				);

			// The bare and lowered readings can both involve conversions.
			// Bind each at its first reached test. In particular, a match
			// in one reading must not run a failing parse in the other.
			const mixed = (
				text: AliasableExpression<unknown>,
				micros: AliasableExpression<unknown>,
			) => {
				const bare = (raw: AliasableExpression<unknown>, test: Test) =>
					blank(test)
						? sql`coalesce(${raw}, '') = ''`
						: caseScalarEquality(
								sql`to_jsonb((${raw})::text)`,
								compileCaseNodeTestValue(test.match, ctx),
								ctx,
							);
				const firstBare = tests.findIndex((test) => !test.instant);
				const remaining = (
					raw: AliasableExpression<unknown>,
					value: AliasableExpression<unknown>,
				) =>
					dispatch(
						(test) => (test.instant ? same(value, test) : bare(raw, test)),
						Math.max(first, firstBare),
					);
				if (first === 0)
					return bindOnce("switch_instant", micros, (value) =>
						dispatch(
							(test) => same(value, test),
							0,
							firstBare,
							readOnce("switch_bare", text, (raw) => remaining(raw, value)),
						),
					);
				return readOnce("switch_bare", text, (raw) =>
					dispatch(
						(test) => bare(raw, test),
						0,
						first,
						bindOnce("switch_instant", micros, (value) =>
							remaining(raw, value),
						),
					),
				);
			};
			const heldText = (value: AliasableExpression<unknown>) =>
				sql`case when jsonb_typeof(${value}) = 'array' then ${value}->>0 else ${value} #>> '{}' end`;
			// A bare comparison prints the blank guard and date(days).
			// A restored '10957' is numeric for the lowered comparison
			// but is not a date spelling if the bare test is reached.
			if (spelling?.kind === "scaled-days")
				return bindOnce(
					"switch_days",
					compileCaseNodeTestValue(spelling.value, ctx, "comparison"),
					(days) =>
						mixed(
							sql`case when coalesce(${days} #>> '{}', '') = '' then ''
								else ${afterWait(ctx, sql`concat(${deviceDayText(caseDateFromHeld(days, ctx, "day"))}, 'T00:00:00.000Z')`)} end`,
							scaledDayMicros(caseScalarNumber(days, ctx)),
						),
				);
			const fields = instantOperations(ctx);
			// A typed call can return unparsed text. Its format-date belongs
			// to the instant comparison and must stay behind earlier tests.
			if (spelling?.kind === "typed-text" && spelling.value.kind === "call")
				return bindOnce(
					"switch_clock",
					heldClockValue(spelling.value, ctx),
					(held) =>
						mixed(
							heldText(held),
							bindOnce(
								"switch_text",
								formatInstant(
									bareClockInstant(held, ctx),
									INSTANT_TEXT_PATTERN,
									ctx,
								),
								(text) => instantFieldMicros(fields, text),
							),
						),
				);
			return bindOnce(
				"switch_text",
				instantText(subject, ctx, "value"),
				(text) => mixed(text, instantFieldMicros(fields, text)),
			);
		}
	}
}

/**
 * Compile `switch` through a dispatch and one selected branch.
 *
 * The wire prints the subject in each case's test, a chain of
 * `if(on = w1, t1, if(on = w2, t2, f))` (`fromExpression.ts::switchTests`),
 * and Core evaluates the tests in order until one holds
 * (`XPathIfFunc.evalBody`). A subject that reads the same on every
 * evaluation is compiled once. One that draws (`caseRowDraws.ts`:
 * `random()`, `uuid()`) is drawn again by each test a device reaches, so
 * each test compiles a draw of its own, and `case` tests them in order.
 */
function switchDispatch(
	on: DomainExpression,
	cases: ReadonlyArray<SwitchCase>,
	ctx: ExpressionCompileContext,
) {
	const drawn = drawsPerCaseRowCheck(on);
	const selected = instantDispatch(on, cases, ctx, drawn);
	if (selected !== undefined) return selected;
	const held =
		mixedCaseScalars(on, ctx) ||
		(ctx.reading !== "search" &&
			(returnsCalculatedDay(on, ctx) ||
				needsScalarProjection(on, ctx, "stored-day")));
	if (ctx.caseDatumPosition !== undefined || held) {
		const subject = () =>
			compileCaseNodeTestValue(on, ctx, held ? "comparison" : undefined);
		if (drawn) {
			const clauses = cases.map(
				({ when }, index) => sql`
			when (select ${caseScalarEquality(sql.ref("drawn_native_switch.value"), compileCaseNodeTestValue({ kind: "term", term: when }, ctx), ctx)}
				from (select ${subject()} as value offset 0) as drawn_native_switch)
			then ${eb.lit(index)}`,
			);
			return sql`(case ${sql.join(clauses, sql` `)} else ${eb.lit(cases.length)} end)`;
		}
		const selector = sql.ref("held_native_switch.value");
		const clauses = cases.map(
			({ when }, index) => sql`
			when ${caseScalarEquality(selector, compileCaseNodeTestValue({ kind: "term", term: when }, ctx), ctx)}
			then ${eb.lit(index)}`,
		);
		return sql`(select case ${sql.join(clauses, sql` `)} else ${eb.lit(cases.length)} end
			from (select ${subject()} as value offset 0) as held_native_switch)`;
	}
	if (
		ctx.reading !== "search" &&
		cases.length > 0 &&
		switchNeedsCaseScalar(on, cases, ctx)
	) {
		if (drawn) {
			const clauses = cases.map((entry, index) => {
				const match = compileCaseScalar(
					{ kind: "term", term: entry.when },
					ctx,
				);
				return sql`when (select ${caseScalarEquality(sql.ref("drawn_selector.v"), match, ctx)}
					from (select (${compileCaseScalar(on, ctx)}) as v offset 0) as drawn_selector)
				then ${eb.lit(index)}`;
			});
			return sql`(case ${sql.join(clauses, sql` `)} else ${eb.lit(cases.length)} end)`;
		}
		const clauses = cases.map((entry, index) => {
			const match = compileCaseScalar({ kind: "term", term: entry.when }, ctx);
			return sql`when ${caseScalarEquality(sql.ref("selector.v"), match, ctx)} then ${eb.lit(index)}`;
		});
		return sql`(select case ${sql.join(clauses, sql` `)} else ${eb.lit(cases.length)} end
			from (select (${compileCaseScalar(on, ctx)}) as v offset 0) as selector)`;
	}
	const compared: DomainExpression[] = [
		on,
		...cases.map((entry) => ({ kind: "term" as const, term: entry.when })),
	];
	if (drawn && cases.length > 0) {
		// Each test compiles its own draw of the subject, typed as the whole
		// list types it.
		const promotions = temporalBranchPromotions(compared, ctx);
		const choices = ctx.reading !== "search" && canReturnMultiSelect(on, ctx);
		const clauses = compared.slice(1).map((value, index) => {
			const subject = compileComparisonValue(on, ctx, promotions[0], choices);
			const match = compileComparisonValue(
				value,
				ctx,
				promotions[index + 1],
				choices,
			);
			return sql`when ${eb(subject, "=", match)} then ${eb.lit(index)}`;
		});
		return sql`(case ${sql.join(clauses, sql` `)} else ${eb.lit(cases.length)} end)`;
	}
	const comparisonValues = compileComparisonValues(compared, ctx);
	let dispatch = eb.case(comparisonValues[0]);
	for (let index = 0; index < cases.length; index++) {
		dispatch = dispatch
			.when(comparisonValues[index + 1])
			.then(eb.lit(index)) as unknown as typeof dispatch;
	}
	return (
		dispatch as unknown as {
			else: (e: AliasableExpression<unknown>) => {
				end: () => AliasableExpression<unknown>;
			};
		}
	)
		.else(eb.lit(cases.length))
		.end();
}

function switchIndex(
	on: DomainExpression,
	cases: ReadonlyArray<SwitchCase>,
	ctx: ExpressionCompileContext,
) {
	const nullSelector =
		on.kind === "term" && on.term.kind === "literal" && on.term.value === null;
	return nullSelector ? eb.lit(cases.length) : switchDispatch(on, cases, ctx);
}

function compileSwitch(
	on: DomainExpression,
	cases: ReadonlyArray<SwitchCase>,
	fallback: DomainExpression,
	ctx: ExpressionCompileContext,
	branch: BranchCompiler = compileBranchValue,
): AliasableExpression<unknown> {
	const alias = branchAlias(ctx, "switch");
	const projection = projectBranchValue(
		switchIndex(on, cases, ctx),
		alias,
		ctx,
	);
	const selectedIndex = branchValueRef(alias);
	const contexts = Array.from({ length: cases.length + 1 }, (_, index) =>
		withNumericBranchCondition(ctx, eb(selectedIndex, "=", eb.lit(index))),
	);
	const branches = compileBranchValues(
		[...cases.map((entry) => entry.then), fallback],
		ctx,
		contexts,
		branch,
	);
	const fallbackExpr = branches[cases.length];
	// `as unknown as` per-iteration widens because TS can't
	// enumerate the fluent chain's `O` accumulation.
	let builder = eb.case(selectedIndex);
	for (let index = 0; index < cases.length; index++) {
		const thenExpr = branches[index];
		builder = builder
			.when(eb.lit(index))
			.then(thenExpr) as unknown as typeof builder;
	}
	const result = (
		builder as unknown as {
			else: (e: AliasableExpression<unknown>) => {
				end: () => AliasableExpression<unknown>;
			};
		}
	)
		.else(fallbackExpr)
		.end();
	return eb
		.selectFrom(projection)
		.select(
			afterWait(ctx, result).as("value"),
		) as unknown as AliasableExpression<unknown>;
}

/** CaseChildElement builds a name, two dates and the index and attachment
 * containers even when empty. Each stored key contributes one more child,
 * including a blank or a list-valued property. The owner and optional
 * system columns follow the same restore as Preview's caseElement. Only
 * this row's keys are visited, never the case catalog or the case table. */
function compileCaseChildCount(ctx: TermCompileContext, keys: ChildReads) {
	const read: string[] = [];
	for (let at = keys; at; at = at.previous) read.push(at.name);
	const column = (name: string) => sql.ref(`${ctx.anchorAlias}.${name}`);
	const properties = column("properties");
	const metadata =
		ctx.deviceCaseMetadata || readsSubmittedDeviceCases(ctx.db)
			? column("__nova_device_case_metadata")
			: undefined;
	function optionalId(name: "external_id" | "location_id") {
		if (read.includes(name)) return sql`1`;
		const id = column(name);
		if (!metadata) return sql`(nullif(${id}, '') is not null)::int`;
		const empty =
			name === "external_id"
				? "deviceEmptyExternalId"
				: "deviceEmptyLocationId";
		return sql`(${id} is not null and (${id} <> '' or coalesce((${metadata} ->> ${empty})::boolean, false)))::int`;
	}
	const owner = read.includes("userid")
		? sql`true`
		: sql`coalesce(nullif(${column("owner_id")}, ''), ${column("modified_by")}) is not null`;
	const ordinary = read.filter(
		(key) => key !== "userid" && key !== "external_id" && key !== "location_id",
	);
	const blanks = ordinary.length
		? sql`(select count(*)::int from unnest(${ordinary}::text[]) as seen(name) where not (${properties} ? seen.name))`
		: sql`0`;
	return sql<number>`(5 + ${blanks}
		+ (select count(*)::int from jsonb_object_keys(${properties}) as stored(name) where stored.name <> 'last_modified')
		+ (not (${properties} ? 'userid') and ${owner})::int
		+ ${optionalId("external_id")}
		+ ${optionalId("location_id")}
		+ (${column("saved_case_properties")} ? 'status')::int)`;
}

/**
 * `count(via, where?)` → `(SELECT COUNT(*) FROM <rp_leaf> WHERE
 * <leaf>.anchor_case_id = <anchor>.case_id [AND <where-pred>])`.
 * The relation-path leaf contains walks for every anchor, so scalar counts
 * must correlate it to the current row. Tenant filtering lives in `compileRelationPath`;
 * the outer `COUNT(*)` doesn't need a separate filter because
 * every row reaching it is already tenant-scoped. `count(self)` is the
 * cardinality of the current row: `1` without a filter, or `CASE WHEN where
 * THEN 1 ELSE 0 END` with one. This mirrors the on-device emitter rather than
 * routing a self path through a redundant relation subquery.
 */
function compileCount(
	via: RelationPath,
	where: DomainExpression | undefined,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const relation = canonicalizeRelationPath(via, {
		caseTypes: [...ctx.caseTypeSchemas.values()],
		...(ctx.currentCaseType === undefined
			? {}
			: { currentCaseType: ctx.currentCaseType }),
	});
	if (relation.via.kind === "self") {
		if (where === undefined) return eb.lit(1);
		const compilePredicate = ctx.compilePredicate;
		if (compilePredicate === undefined) {
			throw new Error(
				missingPredicateThunkMessage({
					where: "compileExpression",
					arm: "count(via=self, where)",
					slot: "`count(via=self, where)`'s `where` clause is a `DomainExpression`",
				}),
			);
		}
		return eb
			.case()
			.when(compilePredicate(where, ctx) as Expression<boolean>)
			.then(eb.lit(1))
			.else(eb.lit(0))
			.end();
	}
	const compiledPath = compileRelationPath(
		relation.via,
		relationPathContextFrom(ctx),
	);
	if (compiledPath.kind === "self") {
		throw new Error(
			compilerBugMessage({
				where: "compileExpression.compileCount",
				invariant: "a canonical non-self relation compiled as `self`",
			}),
		);
	}
	// Type-erased via `DynamicCountQuery` — runtime leaf alias.
	const leafSubquery = compiledPath.buildLeafSubquery();
	const baseQuery = (
		ctx.db.selectFrom(
			leafSubquery as unknown as never,
		) as unknown as DynamicCountQuery
	).whereRef(
		`${compiledPath.leafAlias}.anchor_case_id`,
		"=",
		`${ctx.anchorAlias}.case_id`,
	);
	if (where === undefined) {
		return baseQuery.select(
			eb.fn.countAll().as("n"),
		) as unknown as AliasableExpression<unknown>;
	}
	const compilePredicate = ctx.compilePredicate;
	if (compilePredicate === undefined) {
		throw new Error(
			missingPredicateThunkMessage({
				where: "compileExpression",
				arm: "count(via, where)",
				slot: "`count(via, where)`'s `where` clause is a `DomainExpression`",
			}),
		);
	}
	// `anchorAlias` swap + depth bump — same pattern as
	// `compileExistsOrMissing`.
	const whereExpr = compilePredicate(where, {
		...ctx,
		...nestedCaseAnchor(ctx, compiledPath.leafAlias),
		relationPathDepth: (ctx.relationPathDepth ?? 0) + 1,
		currentCaseType: relation.destinationCaseType,
	});
	return baseQuery
		.where(whereExpr)
		.select(
			eb.fn.countAll().as("n"),
		) as unknown as AliasableExpression<unknown>;
}

/** Attach the position once to each eligible row. Finding the position
 * by scanning the response separately for every member costs N². Keep
 * the first occurrence of an ID and leave rows missing from the order
 * to the usual creation-time and case-ID tie breakers. */
function withCaseOrder(
	query: ReturnType<typeof restoredTypeRows>,
	source: Extract<DomainExpression, { kind: "cases" }>,
	ctx: ExpressionCompileContext,
	rowAlias: string,
) {
	const positions =
		source.source === "search-results"
			? sql<{ id: string; ordinal: number }>`(
				select id, min(ordinal) as ordinal
				from unnest(${ctx.searchResultIds ?? []}::text[]) with ordinality as delivered(id, ordinal)
				group by id
			)`
			: ctx.caseDatumSourceOrder;
	if (!positions) return { query, order: sql`null::bigint` };
	const alias = `${rowAlias}_order`;
	// The join adds only a private ordering column. Keep the case row's
	// public type so a nested read cannot select that column as case data.
	const ordered = query.leftJoin(positions.as(alias), (join) =>
		join.on(
			sql<SqlBool>`${sql.ref(`${alias}.id`)} = ${sql.ref(`${rowAlias}.case_id`)}`,
		),
	) as unknown as typeof query;
	return { query: ordered, order: sql.ref(`${alias}.ordinal`) };
}

function compileCasePropertyRows(
	projection: NonNullable<ReturnType<typeof caseSequencePropertyRows>>,
	ctx: ExpressionCompileContext,
	ordered = false,
) {
	const { query, rowAlias, rowContext } = compileRestoredCaseCollection(
		projection.rows,
		ctx,
		true,
	);
	const term = projection.value;
	const property =
		term.kind === "restored-property" ? term.name : term.property;
	const untyped =
		term.kind === "restored-property" ||
		rowContext.currentCaseType === undefined;
	const physical: { name: string; attribute?: true } =
		term.kind === "restored-property" ? term : { name: property };
	const value = untyped
		? metadataText(
				compileCaseInstanceLeaf(physical, rowContext),
				property,
				rowContext,
			)
		: compileDeviceTextExpression({ kind: "term", term }, rowContext);
	const present =
		untyped || RESERVED_SCALAR_COLUMN_BY_PROPERTY.has(property)
			? sql<SqlBool>`${value} is not null`
			: sql<SqlBool>`${sql.ref(`${rowAlias}.properties`)} -> ${property} is not null`;
	// Core finishes filtering cases before expanding the projected leaf.
	// An absent property must not let Postgres skip a reached predicate.
	const filtered =
		ctx.columnEvaluation &&
		ctx.reading === "results" &&
		projection.rows.where.length
			? ctx.db.selectFrom(
					sql<Database["cases"]>`(${query.selectAll()} offset 0)`.as(rowAlias),
				)
			: query;
	const members = filtered.where(present);
	const rows =
		ordered &&
		!projection.rows.currentSearchResultRow &&
		restoredCasePosition(projection.rows) === undefined
			? withCaseOrder(members, projection.rows, ctx, rowAlias)
			: { query: members, order: sql`null::bigint` };
	return { ...rows, value, rowAlias, rowContext };
}

function compileRestoredCaseCount(
	source: Extract<DomainExpression, { kind: "cases" }>,
	ctx: ExpressionCompileContext,
	positionedLocal = false,
): AliasableExpression<unknown> {
	return compileRestoredCaseCollection(
		source,
		ctx,
		positionedLocal,
	).query.select(eb.fn.countAll<number>().as("n"));
}

/** A leading Search attribute lookup binds the right side in the enclosing
 * context. A nested collection still reserves its own alias. Core's XML
 * tree infers numbers from stored attributes. An indexed lookup instead
 * compares the metadata as text. */
function resultAttributeTest(
	test: ReturnType<typeof resultAttributeComparisons>[number],
	row: ExpressionCompileContext,
	wanted: RawBuilder<string>,
) {
	const stored = sql<string>`coalesce((${compileDeviceTextExpression(test.left, row)})::text, '')`;
	const numeric = (value: AliasableExpression<unknown>) =>
		coreNumber(value, row.bindings.viewerTimeZone, row.bindings.dayNumberEpoch);
	const matches =
		row.searchResultStorage === "xml"
			? bindOnce(
					"result_attr",
					stored,
					(left) =>
						sql<SqlBool>`case
				when ${left} ~ ${PLAIN_DECIMAL_PATTERN}
				then ${deviceNumbersEqual(numeric(left), numeric(wanted))}
				else ${left} = ${wanted} end`,
				)
			: sql<SqlBool>`${stored} = ${wanted}`;
	return test.negate ? sql<SqlBool>`not (${matches})` : matches;
}

/** Give each collection predicate its record row, keeping the selected
 * case's alias distinct even when collections are nested. */
export function compileRestoredCaseCollection(
	source: Extract<DomainExpression, { kind: "cases" }>,
	ctx: ExpressionCompileContext,
	positionedLocal = false,
) {
	const row = expressionRowScope(source, recordQueryContextFor(ctx));
	const depth = (ctx.relationPathDepth ?? 0) + 1;
	const rowAlias = `restored_type_case_${depth}`;
	let query = restoredTypeRows(ctx, undefined, rowAlias);
	if (source.currentSearchResultRow)
		query = query.where(
			sql<boolean>`${sql.ref(`${rowAlias}.case_id`)} = ${sql.ref(`${ctx.listedCaseAlias ?? ctx.anchorAlias}.case_id`)}`,
		);
	if (source.source === "search-results" && !source.includeRelatedSearchRows) {
		query = query.where(
			sql<boolean>`coalesce(${sql.ref(`${rowAlias}.properties`)} ->> 'commcare_is_related_case', '') = ''`,
		);
		if (ctx.searchResultSupportingIds?.length)
			query = query.where(
				sql<boolean>`not (${sql.ref(`${rowAlias}.case_id`)} = any(${ctx.searchResultSupportingIds}::text[]))`,
			);
	}
	const rowContext: ExpressionCompileContext = {
		...ctx,
		// A collection introduces its own typed row for its predicates
		// and projections, independently of the enclosing column.
		printedCaseRoot: source.source === "search-results" ? "results" : "casedb",
		caseDatumPosition: undefined,
		...nestedCaseAnchor(ctx, rowAlias),
		listedCaseAlias: ctx.listedCaseAlias ?? ctx.anchorAlias,
		listedCaseType:
			ctx.listedCaseAlias === undefined
				? ctx.currentCaseType
				: ctx.listedCaseType,
		relationPathDepth: depth,
		currentCaseType: row?.kind === "case" ? row.caseType : undefined,
	};
	const id = sql.ref<string>(`${rowAlias}.case_id`);
	const nativeBrackets = ctx.caseDatumPosition !== undefined;
	const attributes =
		ctx.reading === "results" && ctx.columnEvaluation
			? resultAttributeComparisons(source, ctx.searchResultStorage ?? "indexed")
			: [];
	if (attributes.length) {
		// Core reads all lookup keys on the displayed case before applying
		// any of them. A failed later key still fails on an empty first hit.
		// Keep the key row outside the scan and only expose matching cases
		// to the ordinary brackets that follow it.
		const outer = { ...ctx, relationPathDepth: depth };
		const keyAlias = `result_keys_${depth}`;
		const keys = attributes.map(({ right }, index) =>
			sql<string>`coalesce((${compileDeviceTextExpression(right, outer)})::text, '')`.as(
				`key_${index}`,
			),
		);
		for (const [index, test] of attributes.entries()) {
			const wanted = sql.ref<string>(`${keyAlias}.key_${index}`);
			query = query.where(resultAttributeTest(test, rowContext, wanted));
		}
		const matches = sql<Database["cases"]>`(
			select matched.* from (select ${sql.join(keys)} offset 0) as ${sql.id(keyAlias)}
			cross join lateral (${query.selectAll()} offset 0) as matched
		)`;
		query = ctx.db.selectFrom(matches.as(rowAlias));
	}
	const remaining = attributes.length
		? source.where.slice(attributes.length)
		: source.where;
	const filters =
		!nativeBrackets && remaining.length > 1
			? [collectionCondition(remaining)]
			: remaining;
	for (const [index, filter] of filters.entries()) {
		if (nativeBrackets && needsCaseDatumNodeTest(filter)) {
			const alias = `restored_case_position_${depth}_${index}`;
			const ordered = withCaseOrder(query, source, ctx, rowAlias);
			const ranked = ordered.query.select([
				id.as("ranked_id"),
				sql<number>`row_number() over (order by ${ordered.order}, ${sql.ref(`${rowAlias}.opened_on`)}, ${id})`.as(
					"position",
				),
			]);
			const position = sql.ref<number>(`${alias}.position`);
			query =
				query.where(sql<boolean>`exists (select 1 from (${ranked}) as ${sql.ref(alias)}
				where ${sql.ref(`${alias}.ranked_id`)} = ${id} and ${compileCaseDatumNodeTest(filter, { ...rowContext, caseDatumPosition: position })})`);
			continue;
		}
		if (ctx.compilePredicate === undefined)
			throw new Error(
				missingPredicateThunkMessage({
					where: "compileRestoredCaseCollection",
					arm: "cases",
					slot: "a predicate on the restored collection",
				}),
			);
		const predicate = ctx.compilePredicate(
			filter,
			rowContext,
		) as Expression<SqlBool>;
		// A later bracket can be constant across the whole result set.
		// Run it on a matching case, like compileListFilter. A one-time
		// WHERE false would otherwise skip even the lookup keys, and a
		// failing one-time test could run before discovering no matches.
		query = query.where(
			attributes.length
				? sql<SqlBool>`(select ${predicate}
				from (select ${id} as id offset 0) as matched_case
				where matched_case.id is not null)`
				: predicate,
		);
	}
	const position = restoredCasePosition(source);
	if (
		(source.source === "search-results" || positionedLocal) &&
		position !== undefined
	) {
		const ordered = withCaseOrder(query, source, ctx, rowAlias);
		const positioned = ordered.query
			.select(id.as("positioned_id"))
			.orderBy(ordered.order)
			.orderBy(sql.ref(`${rowAlias}.opened_on`), "asc")
			.orderBy(id, "asc")
			.offset(position - 1)
			.limit(1);
		query = query.where(sql<boolean>`${id} = (${positioned})`);
	}
	return { query, rowAlias, rowContext };
}

/**
 * `format-date` parses JavaRosa's `%...` vocabulary, then emits one safely
 * bound SQL expression per literal/token run. Passing a JavaRosa pattern
 * straight to Postgres `to_char` is incorrect: the two dialects assign
 * unrelated meanings to ordinary letters, number weekdays differently, and
 * disagree on UTC's offset spelling. Parsing first also lets the compiler
 * reject exactly the same unknown/trailing escapes JavaRosa rejects.
 *
 * Rendering is VIEWER-LOCAL, mirroring the device (JavaRosa formats in the
 * device's zone; in Preview the author's browser stands in for the device)
 * and the sibling client-side formatter
 * (`lib/preview/xpath/dateFormatting.ts`, browser-local) — so a calculated
 * column and a date-kind column show the same wall time on adjacent Preview
 * surfaces. The operand parses through `compilePinnedInstant` in the SAME
 * zone: a naive stored value reads as viewer wall time (what the device does
 * with its local parse), an offset-bearing value keeps its own instant. The
 * instant then converts to a viewer wall-clock `timestamp` that
 * `to_char` / `date_part` render zone-independently, read as
 * `java.util.TimeZone` reads it (`javaLocalTimestamp`: the zone's standard
 * offset before 1900, where Postgres would read local mean time).
 *
 * A null guard preserves the former `to_char(NULL, ...) → NULL` behavior;
 * Postgres `concat` would otherwise skip a null token and leave any
 * surrounding authored literals visible.
 */
function compileDateFormattingInstant(
	date: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const instant = deviceLocalInstant(date, ctx);
	if (instant !== undefined) return instant;
	if (date.kind === "if")
		return compileIf(
			date.cond,
			date.then,
			date.else,
			ctx,
			compileDateFormattingInstant,
		);
	if (date.kind === "switch")
		return compileSwitch(
			date.on,
			date.cases,
			date.fallback,
			ctx,
			compileDateFormattingInstant,
		);
	if (date.kind === "coalesce")
		return compileCoalesce(date.values, ctx, compileDateFormattingInstant);
	if (date.kind === "call" && date.fn === "cond")
		return compileCond(date.args, ctx, compileDateFormattingInstant);
	if (date.kind === "call" && date.fn === "sleep")
		return compileSleep(date.args, ctx, compileDateFormattingInstant);
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	if (date.kind === "date-coerce") {
		// FunctionUtils.toDate parses a string with its clock intact and
		// rounds an existing Date to midnight. A clock consumer needs that
		// result before the normal date projection discards the time.
		const parsed = deviceLocalInstant(
			date.value,
			ctx,
			date.deviceReading,
			true,
		);
		if (parsed !== undefined) return parsed;
		if (usesCaseDateText(date.value, ctx))
			return javaWallInstant(
				zone,
				compileCaseCopyDate(date.value, ctx, "clock"),
			);
	}
	const day = date.kind === "date-coerce" ? date.value : date;
	if (ctx.reading !== "search" && readsCalendarDay(day, ctx))
		return javaWallInstant(zone, sql`(${formattingDay(day, ctx)})::timestamp`);
	// A text or a number reaches Core's `format-date` as itself, which
	// `FunctionUtils.java::toDate` reads: text through
	// `DateUtils.java::parseDateTime` (its own calendar day, an offset's clock
	// moved into the device's zone, milliseconds truncated from the binary64
	// seconds) and then `getDate` at that wall clock (a repeated hour at its
	// later reading), a number as that many days after 1970, and NaN as no
	// date, which formats as `''` (`XPathFormatDateFunc.java::dateStr`). A
	// timestamp that already holds an instant keeps that instant.
	const held = heldTypeOf(date, recordQueryContextFor(ctx));
	const scalar = typeof held === "object" ? held.nodes : held;
	if (
		ctx.reading !== "search" &&
		(usesCaseDateText(date, ctx) || scalar === "number")
	)
		return javaWallInstant(zone, compileCaseCopyDate(date, ctx, "clock"));
	return compilePinnedInstant(compileExpression(date, ctx), zone);
}

/** A projection of a restored system date has the same day as a direct
 * property read, even if its authored type is datetime. */
function readsCalendarDay(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
) {
	if (value.kind === "project" && value.value.kind === "prop") {
		const reading = readingCaseMetadataType(
			value.value.property,
			ctx.reading,
			ctx.searchResultStorage,
		);
		if (reading) return reading === "date";
	}
	return readingTemporalType(value, ctx) === "date";
}

/** A literal, a stored day or the day projected by a restore gives
 * calendar fields. Core places those fields on its calendar once.
 * A calculation (including a day number or date arithmetic) already
 * gives the absolute day. Keep that distinction through selections
 * inside date(), before PostgreSQL combines the branches. */
function formattingDay(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const selected = clockSelection(value, ctx, formattingDay);
	if (selected !== undefined) return selected;
	if (value.kind === "date-coerce" && readsCalendarDay(value.value, ctx))
		return formattingDay(value.value, ctx);
	// Add elapsed days only after placing the written base on the
	// device calendar. This also handles a shift across the cutover.
	if (value.kind === "date-add")
		return compileDateAdd(value, ctx, formattingDay);
	if (
		value.kind !== "term" &&
		value.kind !== "project" &&
		value.kind !== "table-lookup"
	)
		return compileExpression(value, ctx);
	// A quoted year 0000 cannot pass through a PostgreSQL date cast.
	// Keep the stored-property read's own blank and validity checks.
	const written =
		value.kind === "term" && value.term.kind === "literal"
			? eb.val(value.term.value)
			: compileExpression(value, ctx);
	return convertAfterWait(
		ctx,
		written,
		(fields) => sql`public.nova_device_date_text((${fields})::text)`,
	);
}

function compileFormatDate(
	date: DomainExpression,
	pattern: string | DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const moment = compileDateFormattingInstant(date, ctx);
	return formatInstant(
		moment,
		pattern,
		ctx,
		ctx.reading !== "search" &&
			returnsCalculatedDay(date, ctx) &&
			readsCalendarDay(date, ctx),
	);
}

function formatInstant(
	source: AliasableExpression<unknown>,
	pattern: string | DomainExpression,
	ctx: ExpressionCompileContext,
	checkMidnight = false,
): AliasableExpression<unknown> {
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	const wirePattern = fixedDatePattern(pattern);
	if (wirePattern === undefined)
		throw new Error(
			compilerBugMessage({
				where: "compileExpression.compileFormatDate",
				invariant:
					"a `format-date` with a computed pattern reached a server query",
				detail:
					"The checker's `format-date-pattern-not-fixed` keeps a computed pattern out of every profile with a Postgres target.",
			}),
		);
	const parsed = parseCommCareDatePattern(wirePattern);
	if (parsed.kind === "unsupported-pattern") {
		const problem = parsed.escape ?? "a trailing %";
		throw new Error(
			`compileExpression: format-date pattern contains ${problem}; supported escapes are ${COMMCARE_DATE_FORMAT_TOKENS.map((token) => `%${token}`).join(", ")}`,
		);
	}

	const readsWallClock = parsed.segments.some(
		(segment) =>
			segment.kind === "token" &&
			segment.token !== "%" &&
			segment.token !== "Z",
	);
	const readsCalendar =
		ctx.reading !== "search" &&
		parsed.segments.some(
			(segment) =>
				segment.kind === "token" && "YymnBbde".includes(segment.token),
		);
	const format = (
		instant: AliasableExpression<unknown>,
		wallClock: AliasableExpression<unknown> | undefined,
		calendar?: AliasableExpression<unknown>,
	) => {
		const parts = parsed.segments.map((segment) =>
			segment.kind === "literal"
				? sqlTextValue(segment.text)
				: compileCommCareDateToken(
						wallClock,
						instant,
						zone,
						segment.token,
						calendar,
					),
		);
		const rendered =
			parts.length === 0 ? sqlTextValue("") : eb.fn<string>("concat", parts);
		if (!checkMidnight) return rendered;
		// Core checks the selected day even for a time-only pattern.
		// Reuse the formatter's own calendar and zone conversion. Compute
		// missing fields only before the Gregorian cutover.
		const day = calendar
			? deviceCalendarLabel(calendar)
			: deviceDayText(wallClock ?? javaLocalTimestamp(zone, instant));
		const canRound = bindOnce(
			"checked_day",
			day,
			(label) =>
				sql`case when ${unroundableDay(label)}
				then public.nova_device_date_text(${label}) is not null else true end`,
		);
		return sql<string>`case when (case
			when ${instant} < timestamptz '1582-10-16 00:00:00+00' then ${canRound}
			else true end) then ${rendered} end`;
	};
	return bindOnce("moment", source, (instant) =>
		eb
			.case()
			.when(eb(instant, "is", null))
			.then(eb.cast(eb.val(null), "text"))
			.else(
				readsWallClock
					? bindOnce("wall", javaLocalTimestamp(zone, instant), (wallClock) =>
							readsCalendar
								? bindOnce("ymd", deviceCalendarDate(wallClock), (calendar) =>
										format(instant, wallClock, calendar),
									)
								: format(instant, wallClock),
						)
					: format(instant, undefined),
			)
			.end(),
	);
}

/** The local date as Java Calendar fields, year of era first. The
 * Gregorian cutover follows the local day. Julian day zero was January 1
 * of astronomical year -4712, a Julian leap year. Prepend three common
 * years so each 1461-day cycle starts in -4715 + 4n and ends with a
 * leap year. The matching cycle 2001–2004 supplies the month and day,
 * including February 29 in years such as 1500 that PostgreSQL cannot
 * represent as leap years. */
function deviceCalendarDate(wall: AliasableExpression<unknown>) {
	return sql<string>`case when ${wall} >= date '1582-10-15' then to_char(${wall},'YYYYMMDD')
		else (select lpad(greatest(yr,1-yr)::text,4,'0') || to_char((date '2001-01-01'+d%1461)::timestamp,'MMDD')
			from (select extract(julian from ${wall}::date)::int+3*365 d) days,
			lateral(select d/1461*4+least(d%1461/365,3)-4715 yr) years) end`;
}

/** Format an absolute device day without passing it through the
 * database's proleptic Gregorian calendar or its session time zone. */
function deviceDayText(day: AliasableExpression<unknown>) {
	return bindOnce("instant_day", day, (date) =>
		bindOnce("instant_label", deviceCalendarDate(date), deviceCalendarLabel),
	);
}

function deviceCalendarLabel(label: AliasableExpression<unknown>) {
	return sql`left(${label}, -4) || '-' || left(right(${label}, 4), 2) || '-' || right(${label}, 2)`;
}

/**
 * Compile one JavaRosa token without exposing its pattern to Postgres.
 * `wallClock` is the viewer-zone `timestamp` every wall-clock token
 * renders from; `instant` + `zone` exist only for `%Z`, which needs the
 * zone's UTC offset AT that instant (a `timestamp` has no offset left to
 * read).
 */
function compileCommCareDateToken(
	wallClock: AliasableExpression<unknown> | undefined,
	instant: AliasableExpression<unknown>,
	zone: string,
	token: CommCareDateFormatToken,
	calendar?: AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	const wall = (): AliasableExpression<unknown> => {
		if (wallClock !== undefined) return wallClock;
		throw new Error(
			compilerBugMessage({
				where: "compileExpression.compileCommCareDateToken",
				invariant: `the format-date token %${token} compiled without its wall clock`,
				detail:
					"compileFormatDate binds the wall clock whenever a token other than %% or %Z reads it.",
			}),
		);
	};
	const toChar = (postgresPattern: string) =>
		eb.fn<string>("to_char", [wall(), sqlTextValue(postgresPattern)]);
	// Read from the right so a year wider than four digits stays intact.
	// The weekday is always the original local day's, even before 1582.
	const month = () =>
		calendar ? sql`left(right(${calendar},4),2)` : toChar("MM");
	const datePart = (part: "month" | "dow") =>
		part === "month" && calendar
			? eb.cast(month(), "integer")
			: eb.cast(eb.fn<number>("date_part", [eb.val(part), wall()]), "integer");

	switch (token) {
		case "%":
			return sqlTextValue("%");
		case "Y":
			return calendar ? sql`left(${calendar},-4)` : toChar("YYYY");
		case "y":
			return calendar ? sql`substr(left(${calendar},-4),3)` : toChar("YY");
		case "m":
			return month();
		case "n":
			return calendar ? sql`${month()}::int::text` : toChar("FMMM");
		case "B":
			return compileIndexedDateName(
				datePart("month"),
				COMMCARE_MONTH_NAMES_LONG,
				1,
			);
		case "b":
			return compileIndexedDateName(
				datePart("month"),
				COMMCARE_MONTH_NAMES_SHORT,
				1,
			);
		case "d":
			return calendar ? sql`right(${calendar},2)` : toChar("DD");
		case "e":
			return calendar ? sql`right(${calendar},2)::int::text` : toChar("FMDD");
		case "H":
			return toChar("HH24");
		case "h":
			return toChar("FMHH24");
		case "M":
			return toChar("MI");
		case "S":
			return toChar("SS");
		case "3":
			return toChar("MS");
		case "A":
			return compileIndexedDateName(
				datePart("dow"),
				COMMCARE_DAY_NAMES_LONG,
				0,
			);
		case "a":
			return compileIndexedDateName(
				datePart("dow"),
				COMMCARE_DAY_NAMES_SHORT,
				0,
			);
		case "w":
			return eb.cast(datePart("dow"), "text");
		case "Z":
			return compileTimezoneOffsetToken(instant, zone);
	}
}

/**
 * `%Z` — the viewer zone's UTC offset at the formatted instant, in
 * JavaRosa's exact shape (`commcare-core
 * DateUtils.getOffsetInStandardFormat`, mirrored by the client formatter at
 * `dateFormatting.ts::formatTimezoneOffset`). The shape keys on the HOURS
 * field, not the total offset: `Z` whenever the truncated hour count is
 * zero — a ±30-minute offset renders `Z:30`, sign dropped — else `±HH`,
 * with `:MM` appended whenever the minute remainder is nonzero.
 * `to_char(..., 'OF')` can't produce this — it reads the SESSION zone's
 * offset, and the viewer-zone `timestamp` the other tokens render from has
 * no offset left to read — so the offset is Java's at the instant
 * (`javaOffsetMinutes`: whole minutes truncated toward zero, the standard
 * offset before 1900). Postgres integer division truncates toward zero,
 * matching Java's, so the hour count agrees for negative sub-hour offsets.
 */
function compileTimezoneOffsetToken(
	instant: AliasableExpression<unknown>,
	zone: string,
): AliasableExpression<unknown> {
	return bindOnce(
		"offset_minutes",
		javaOffsetMinutes(zone, instant),
		timezoneOffsetText,
	);
}

function timezoneOffsetText(
	minutes: AliasableExpression<unknown>,
): AliasableExpression<unknown> {
	const twoDigit = (value: AliasableExpression<unknown>) =>
		eb.fn<string>("lpad", [
			eb.cast(value, "text"),
			eb.val(2),
			sqlTextValue("0"),
		]);
	const hours = eb(minutes, "/", eb.val(60));
	const head = eb
		.case()
		.when(eb(hours as Expression<number>, ">", eb.val(0)))
		.then(eb.fn<string>("concat", [sqlTextValue("+"), twoDigit(hours)]))
		.when(eb(hours as Expression<number>, "=", eb.val(0)))
		.then(sqlTextValue("Z"))
		.else(
			eb.fn<string>("concat", [
				sqlTextValue("-"),
				twoDigit(eb.fn<number>("abs", [hours])),
			]),
		)
		.end();
	const remainder = eb(eb.fn<number>("abs", [minutes]), "%", eb.val(60));
	const minutesSuffix = eb
		.case()
		.when(eb(remainder as Expression<number>, "=", eb.val(0)))
		.then(sqlTextValue(""))
		.else(eb.fn<string>("concat", [sqlTextValue(":"), twoDigit(remainder)]))
		.end();
	return eb.fn<string>("concat", [head, minutesSuffix]);
}

/** Bind the pinned JavaRosa names as one array per token. A month or
 * weekday then takes one indexed read, independent of lc_time. Postgres
 * arrays start at one. Only the weekday has a zero-based calendar index. */
function compileIndexedDateName(
	index: AliasableExpression<unknown>,
	names: readonly string[],
	firstIndex: 0 | 1,
): AliasableExpression<unknown> {
	const position = firstIndex === 0 ? sql`${index} + 1` : index;
	return sql<string>`coalesce((${names}::text[])[${position}], '')`;
}

/** Postgres cannot infer `unknown` parameters passed to variadic `concat`. */
function sqlTextValue(value: string): AliasableExpression<unknown> {
	return eb.cast(eb.val(value), "text");
}

/** Builder shape for the counting subquery in `compileCount`. */
interface DynamicCountQuery {
	where: (predicate: Expression<unknown>) => DynamicCountQuery;
	whereRef: (left: string, op: "=", right: string) => DynamicCountQuery;
	select: (
		selection: AliasedExpression<unknown, string>,
	) => AliasableExpression<unknown>;
}

/** Runtime aliases are private, depth-scoped, single-value projections. */
interface DynamicBranchQuery {
	crossJoinLateral: (
		table: AliasedExpression<{ value: unknown }, string>,
	) => DynamicBranchQuery;
	select: (
		selection: AliasedExpression<unknown, string>,
	) => AliasableExpression<unknown>;
}
