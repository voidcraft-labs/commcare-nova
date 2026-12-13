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
import {
	COMMCARE_DATE_FORMAT_TOKENS,
	COMMCARE_DAY_NAMES_LONG,
	COMMCARE_DAY_NAMES_SHORT,
	COMMCARE_MONTH_NAMES_LONG,
	COMMCARE_MONTH_NAMES_SHORT,
	type CommCareDateFormatToken,
	parseCommCareDatePattern,
} from "@/lib/domain/commCareDatePattern";
import { needsCaseDatumNodeTest } from "@/lib/domain/expression/caseDatumNodeTest";
import { expressionChildren } from "@/lib/domain/expression/children";
import {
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
import {
	blankInstantGuard,
	type InstantFields,
	instantFieldMicros,
	localInstantFields,
	textOrMidnight,
} from "@/lib/domain/expression/instantFields";
import {
	coercesToDay,
	comparisonPlan,
	type InstantOperand,
	instantLeafSpelling,
	instantOperand,
	literalInstantText,
	mayHoldInstantText,
} from "@/lib/domain/expression/instantOperand";
import { canonicalizeRelationPath } from "@/lib/domain/expression/normalizeRelationEvaluationScopes";
import {
	caseSequencePropertyRows,
	countsOwnRestoredType,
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
	readingCaseMetadataType,
	resolveCaseListTemporalType,
	type TemporalType,
} from "@/lib/domain/expression/temporalType";
import {
	expressionRowScope,
	hasCaseCopyOutput,
	heldTypeOf,
	scalarDataType,
	typeOf,
	visitAssignmentOutputs,
} from "@/lib/domain/expression/typeChecker";
import type {
	ArithOp,
	DateAddInterval,
	Expression as DomainExpression,
	RelationPath,
	SwitchCase,
} from "@/lib/domain/expression/types";
import {
	DATE_ADD_INTERVALS,
	formNodeReadKey,
	formPositionField,
	isConditionArm,
	isRelationPath,
	isSubmissionCaseLeaf,
	restoredCasePosition,
	submissionCaseLeafOperand,
	submittedAnswerOperand,
} from "@/lib/domain/expression/types";
import { drawsPerCaseRowCheck } from "@/lib/domain/expression/vocabulary/caseRowDraws";
import { PREVIEW_UUID_LENGTH_LIMIT } from "@/lib/domain/expression/vocabulary/uuidLength";
import {
	CASE_BOOLEAN_CALLS,
	CASE_DATUM_NUMERIC_CALLS,
	CASE_MATH_FUNCTIONS,
	CASE_SELECTION_CALLS,
	CASE_UTF16_REWRITE_CALLS,
	FUNCTION_REGISTRY,
} from "@/lib/domain/expressionFunctions";
import { CaseSearchUnavailableError } from "../searchRequest";
import {
	bindOnce,
	readOnce,
	sharedOperandRead,
	sharingScope,
} from "./bindOnce";
import {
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
	operandRow,
	propertyRow,
	recordQueryContextFor,
	storedTextDataType,
	type TermCompileContext,
} from "./compileTerm";
import { compileCoreDayNumber, compileEpochDayInstant } from "./coreDayNumber";
import { coreNumber } from "./coreSortNumber";
import type { Database } from "./database";
import {
	NAIVE_TEMPORAL_TEXT_PATTERN,
	RESERVED_SCALAR_COLUMN_BY_PROPERTY,
} from "./dataTypeTokens";
import {
	type InstantIteration,
	instantSql,
	readInstantFields,
	readInstantPair,
} from "./instantFields";
import {
	javaLocalTimestamp,
	javaOffsetMinutes,
	javaWallInstant,
} from "./javaZone";
import { caseLeafJsonText } from "./restoredCaseText";
import { SLEEP_NEGATIVE } from "./sleepWait";
import { UUID_TOO_LONG } from "./uuidLength";
import { sqlViewerTimeZone } from "./viewerTimeZone";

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
	compilePredicate?: CompilePredicateThunk;
	/** A nested instant read evaluates its source afresh on every reached step. */
	instantIteration?: InstantIteration;
	/** A calculated column or a trim guard prints Core's NaN as text.
	 * Its predicates still treat NaN as unordered (`expressionContextFor`). */
	deviceCaseCalculation?: true;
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
	/** A case block's Date Modified attribute binds xsd:dateTime. Core keeps
	 * the clock when wrapping an evaluated Date in this binding. */
	submissionDateTimeBinding?: true;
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

/** Compile a `DomainExpression` to a Kysely expression. */
export function compileExpression(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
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
		case "term":
			return compileTerm(expr.term, ctx);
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
				return compileCoreDayNumber(
					compileExpression(value, ctx),
					ctx.reading,
					ctx.bindings.viewerTimeZone,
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
				return compileEpochDayInstant(compileExpression(value, ctx));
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
					return compileOrderedCasePropertyRows(result, ctx).query.select(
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
				return utf16Text(compileCaseJoin(expr.args, ctx));
			if (expr.kind === "call" && ctx.reading === "results") {
				const argument = searchResultCollectionArgument(expr);
				if (argument) {
					const { query, value, order } = compileOrderedCasePropertyRows(
						argument.projection,
						ctx,
					);
					const number = coreNumber(
						sql`coalesce(${value}::text, '')`,
						ctx.bindings.viewerTimeZone,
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
				if (carriesCaseUtf16(expr.args[0]))
					return sql<number>`coalesce(octet_length(${compileCaseUtf16(expr.args[0], ctx)}) / 2, 0)`;
				const value =
					ctx.caseDatumPosition === undefined
						? compileReadingText(expr.args[0], ctx)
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
				const spelling = isNumericOperand(value, ctx)
					? caseScalarText(value, ctx)
					: compileDeviceTextExpression(value, ctx);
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
	if (expr.kind === "call" && expr.fn === "sleep" && expr.args[1])
		return canReturnMultiSelect(expr.args[1], ctx);
	if (expr.kind === "term" && expr.term.kind === "literal")
		return expr.term.data_type === "multi_select";
	if (expr.kind === "term" && expr.term.kind === "field")
		return holdsMultipleChoices(expr.term, ctx);
	if (expr.kind === "term" && expr.term.kind === "prop")
		return storedTextDataType(expr.term, ctx) === "multi_select";
	if (expr.kind === "project")
		return (
			scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data) ===
			"multi_select"
		);
	return selectedValues(expr).some((value) => canReturnMultiSelect(value, ctx));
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
	if (expr.kind === "call" && expr.fn === "cond")
		return compileCond(expr.args, ctx, branch);
	if (expr.kind === "call" && expr.fn === "sleep")
		return compileSleep(expr.args, ctx, branch);
	if (expr.kind === "if")
		return compileIf(expr.cond, expr.then, expr.else, ctx, branch);
	if (expr.kind === "switch")
		return compileSwitch(expr.on, expr.cases, expr.fallback, ctx, branch);
	if (expr.kind === "coalesce")
		return compileCoalesce(expr.values, ctx, branch, true);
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
	return sql`to_jsonb((${compileExpression(expr, ctx)})::text)`;
}

/** The printer sees a call as one leaf. Even a stable call that returns
 * text can be printed as a typed clock and sent through format-date. */
function returnsClockCall(value: DomainExpression): boolean {
	if (value.kind === "call") return value.fn === "sleep" || value.fn === "cond";
	if (value.kind === "datetime-coerce") return returnsClockCall(value.value);
	return selectedValues(value).some(returnsClockCall);
}

/** Reproduce the printed spelling for fresh fields and calls that can
 * pass through a different held class. Ordinary stable comparisons keep
 * their typed and indexed operands. A preserved operator never enters. */
export function compileDeviceInstantComparison(
	left: DomainExpression,
	operator: ComparisonOperator,
	right: DomainExpression,
	ctx: ExpressionCompileContext,
): Expression<SqlBool> | undefined {
	if (
		ctx.reading === "search" ||
		!(
			drawsPerCaseRowCheck(left) ||
			drawsPerCaseRowCheck(right) ||
			returnsClockCall(left) ||
			returnsClockCall(right)
		)
	)
		return undefined;
	const types = recordQueryContextFor(ctx);
	const a = instantOperand(left, types);
	const b = instantOperand(right, types);
	if (comparisonPlan(operator === "=" ? "eq" : "lt", a, b) !== "lowered")
		return undefined;
	return compareInstantMicros(
		compileInstantMicros(a, left, ctx),
		operator,
		compileInstantMicros(b, right, ctx),
	);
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
				return sql`((${compileExpression(spelling.value, ctx)})::float8 * 86400000000::float8)`;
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
				instantText(operand, { ...ctx, instantIteration }, "branch"),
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
	heldInstant?: AliasableExpression<unknown>,
): InstantFields<AliasableExpression<unknown>> {
	return {
		...instantSql,
		clock: (value, part) => {
			const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
			const instant =
				heldInstant ??
				javaWallInstant(zone, compileCaseCopiedClock(value, zone));
			return part === "zone"
				? compileTimezoneOffsetToken(instant, zone)
				: sql`to_char(${javaLocalTimestamp(zone, instant)}, ${part === "hour" ? "HH24" : "MI"})`;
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
			return compileSwitch(on, cases, fallback, ctx, (value, inner) =>
				instantText(
					operand.cases[cases.findIndex((entry) => entry.then === value)] ??
						operand.fallback,
					inner,
					place,
				),
			);
		}
		case "coalesce":
			return compileCoalesce(operand.source.values, ctx, (value, inner) =>
				instantText(
					operand.values[operand.source.values.indexOf(value)],
					inner,
					place === "value" ? "value" : "coalesced",
				),
			);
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
	const guarded = (
		source: AliasableExpression<unknown>,
		result: AliasableExpression<unknown>,
	) =>
		blankInstantGuard(
			instantOperations(ctx),
			sql`coalesce((${source})::text, '')`,
			result,
		);
	// Both typed spellings print coalesce(value, '') to unpack a node.
	// Core evaluates value once in the eager pass and again for selection.
	// In a blank guard the test has already made a separate read.
	const unpack = (
		value: DomainExpression,
		read: (inner: ExpressionCompileContext) => AliasableExpression<unknown>,
	) =>
		drawsPerCaseRowCheck(value)
			? readInstantPair(ctx.instantIteration, (instantIteration) =>
					read({ ...ctx, instantIteration }),
				)
			: read(ctx);
	switch (spelling.kind) {
		case "literal-text":
			return sqlTextValue(spelling.text);
		case "own-text":
			return text(spelling.value);
		case "typed-text": {
			const value = spelling.value;
			// A typed call may pass through text. The inserted coalesce
			// selects the held value before format-date parses any text.
			const instant =
				value.kind === "call"
					? bareClockInstant(
							unpack(value, (inner) => heldClockValue(value, inner)),
							ctx,
						)
					: unpack(value, (inner) =>
							compileDateFormattingInstant(value, inner),
						);
			const formatted = formatInstant(instant, INSTANT_TEXT_PATTERN, ctx);
			return place === "value"
				? guarded(
						value.kind === "call"
							? deviceTemporalText(value, ctx)
							: compileExpression(value, ctx),
						formatted,
					)
				: formatted;
		}
		case "text-or-midnight":
			if (drawsPerCaseRowCheck(spelling.value))
				return readInstantFields(
					{ midnight: suffix },
					instantOperations(ctx),
					ctx.instantIteration,
					(instantIteration) =>
						text(spelling.value, { ...ctx, instantIteration }),
				);
			return readOnce("instant_text", text(spelling.value), (source) =>
				textOrMidnight(instantOperations(ctx), source, suffix),
			);
		case "midnight": {
			const value = (inner: ExpressionCompileContext) =>
				spelling.of === "date-text"
					? text(spelling.value, inner)
					: compileExpression(spelling.value, inner);
			const day =
				spelling.of === "day-number"
					? compileCoreDayNumber(
							value(ctx),
							ctx.reading,
							ctx.bindings.viewerTimeZone,
						)
					: spelling.of === "typed-date"
						? unpack(spelling.value, value)
						: value(ctx);
			const result = sql`concat((${day})::text, ${suffix}::text)`;
			return spelling.guarded ? guarded(value(ctx), result) : result;
		}
		default:
			throw new Error(
				"An instant without a text spelling reached a device field read.",
			);
	}
}

/** A date() or format-date() that reads fresh date-and-time text first
 * rebuilds the worker's local spelling. Keep the clock of a date() for a
 * consumer that can see it, including when the source is stable. */
function deviceLocalInstant(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	deviceReading = false,
	dateClock = false,
): AliasableExpression<unknown> | undefined {
	if (ctx.reading === "search") return undefined;
	const drawn = drawsPerCaseRowCheck(value);
	const passed = returnsClockCall(value);
	if (
		!drawn &&
		!passed &&
		!(dateClock && readingTemporalType(value, ctx) === "datetime")
	)
		return undefined;
	const operand = instantOperand(value, recordQueryContextFor(ctx));
	if (!mayHoldInstantText(operand)) {
		// A typed clock receives no deviceInstantText correction on the
		// wire. A pass-through call or a conversion of a Date to timestamp
		// text can nevertheless give the reader a string to parse.
		return (passed || (dateClock && suppliesDatetimeConversion(value))) &&
			readingTemporalType(value, ctx) === "datetime"
			? bareClockInstant(heldClockValue(value, ctx), ctx, dateClock)
			: undefined;
	}
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	if (!drawn && !deviceReading) {
		const source = deviceTemporalText(value, ctx, !dateClock);
		if (!suppliesDatetimeConversion(value)) {
			const pinned = compilePinnedInstant(source, zone);
			// localInstantFields carries three fractional digits into date().
			// A comparison of the original timestamp still reads all six.
			return dateClock ? sql`date_trunc('milliseconds', ${pinned})` : pinned;
		}
		// A conversion can supply arbitrary clock text. Use the same
		// slices and binary64 seconds as a fresh read. The source and
		// the clock supplying the formatter's three fields are stable.
		return bindOnce("stable_instant_text", source, (text) =>
			bindOnce(
				"stable_instant",
				javaWallInstant(zone, compileCaseCopiedClock(text, zone)),
				(instant) => {
					const local = localInstantFields(
						instantOperations(ctx, instant),
						text,
					);
					return javaWallInstant(zone, compileCaseCopiedClock(local, zone));
				},
			),
		);
	}
	// A Date in a neighbouring branch supplies only its day to a string
	// function. A fallback passes that Date to the outer reader unchanged.
	const local = deviceReading
		? deviceTemporalText(value, ctx, !dateClock)
		: readInstantFields(
				dateClock ? "local-date" : "local",
				instantOperations(ctx),
				ctx.instantIteration,
				(instantIteration, clock) =>
					deviceTemporalText(value, { ...ctx, instantIteration }, clock),
			);
	return javaWallInstant(zone, compileCaseCopiedClock(local, zone));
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
		const instant = sql`(${held}->>0)::timestamptz`;
		const date = roundDate
			? javaWallInstant(
					zone,
					sql`date_trunc('day', ${javaLocalTimestamp(zone, instant)})`,
				)
			: instant;
		return sql`case when jsonb_typeof(${held}) = 'array'
			then ${date} else ${javaWallInstant(zone, clock)} end`;
	});
}

/** The local clock conversion sees the value as written. A quoted literal
 * retains its own offset or lack of one. Only an explicit conversion
 * canonicalizes the branches before testing for a written zone. */
function deviceTemporalText(
	value: DomainExpression,
	ctx: ExpressionCompileContext,
	clock: boolean | AliasableExpression<unknown> = false,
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
		const format = (full: boolean) =>
			compileFormatDate(value, full ? INSTANT_TEXT_PATTERN : "%Y-%m-%d", ctx);
		return typeof clock === "boolean"
			? format(clock)
			: instantSql.choose(clock, format(true), format(false));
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
): Expression<SqlBool> {
	if (operator === "=")
		return caseScalarEquality(
			compileCaseNodeTestValue(left, ctx, "comparison"),
			compileCaseNodeTestValue(right, ctx, "comparison"),
			ctx,
		);
	// Postgres orders NaN above all other numbers, including in a calculated
	// column or a case datum where deviceNumber otherwise keeps it intact.
	const ordered = (value: DomainExpression) =>
		sql<number>`nullif(${caseNodeTestNumber(value, ctx, "comparison")}, 'NaN'::float8)`;
	return eb(ordered(left), operator, ordered(right));
}

type CaseNodeReading =
	| "whole"
	| "fractional"
	| "unpacked-fractional"
	| "comparison"
	| "coerced";

/** A bare comparison sees a literal's quoted spelling, the device's case
 * or fixture text, and a Date's viewer-local day. A Search result carries
 * HQ's formatted timestamp, even for last_modified, which is a Date on
 * the restored case. No session-zone timestamp cast supplies this text. */
function heldComparisonText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	date: boolean,
): AliasableExpression<unknown> | undefined {
	if (expr.kind === "term") {
		const term = expr.term;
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
	if (operand.class === "epoch-days") {
		const day = compileCoreDayNumber(
			blankTemporalOperand(compileExpression(value, ctx)),
			ctx.reading,
			ctx.bindings.viewerTimeZone,
		);
		return sql`to_char(${day}, 'YYYY-MM-DD') || 'T00:00:00.000Z'`;
	}
	const text =
		heldComparisonText(
			value,
			ctx,
			coercesToDay(operand) || operand.class === "coerced-date-typed",
		) ?? compileDeviceTextExpression(value, ctx);
	if (
		operand.class === "coerced-date-text" ||
		operand.class === "coerced-date-typed"
	)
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
): AliasableExpression<unknown> {
	const branch: BranchCompiler = (value, inner, _promote, unpack) =>
		compileCaseNodeTestValue(
			value,
			inner,
			unpack && reading === "fractional" ? "unpacked-fractional" : reading,
		);
	const comparison = reading === "comparison" || reading === "coerced";
	const truth = (value: DomainExpression, inner = ctx) =>
		compileScalarTest(value, inner, comparison ? "comparison" : undefined);
	if (comparison && expr.kind === "datetime-coerce")
		return compileCaseNodeTestValue(expr.value, ctx, "coerced");
	// The same predicate can stand in a plain WHERE or in a positional
	// bracket. Let compileComparison apply its held reading in both.
	if ("heldCoreComparison" in expr && expr.heldCoreComparison)
		return sql`to_jsonb((${compileExpression(expr, ctx)})::boolean)`;
	if (expr.kind === "eq" || expr.kind === "neq") {
		// A bracket still compares moments when that is what the printer
		// lowered. The predicate compiler uses typed equality for stable
		// operands and reads each field for a draw. Comparing the bracket's
		// held strings here would separate equivalent timestamp spellings.
		const types = recordQueryContextFor(ctx);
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
		return compileCoalesce(expr.values, ctx, branch, true);
	if (expr.kind === "call" && expr.fn === "index-of")
		return compileCaseIndexOf(expr.args, ctx);
	// The printer distributes an explicit conversion over if, switch and
	// coalesce. It converts the whole result of sleep or cond, so its blank
	// guard and formatter must each evaluate the call.
	if (reading === "coerced")
		return sql`to_jsonb((${heldCoercedText(expr, ctx)})::text)`;
	if (expr.kind === "call" && expr.fn === "cond")
		return compileCaseNodeTestValue(
			conditionalBranches(expr.args),
			ctx,
			reading,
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
	if (reading === "comparison") {
		// Core returns a numeric NaN from date(NaN), distinct from a
		// missing date. A SQL date cast alone would give both NULL.
		const day = deviceDayNumberText(expr, ctx, reading);
		if (day !== undefined)
			return bindOnce(
				"compared_day",
				day,
				(d) =>
					sql`case when ${d} = 'NaN' then jsonb_build_array(${d}) else to_jsonb(${d}) end`,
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
	ctx: ExpressionCompileContext & { caseDatumPosition: Expression<number> },
): RawBuilder<SqlBool> {
	// Double.intValue() truncates toward zero, saturates the signed integer
	// bounds and maps NaN to zero. A SQL cast alone rounds fractions.
	return sql<SqlBool>`(select case jsonb_typeof(value)
		when 'boolean' then (value #>> '{}')::boolean
		when 'array' then ${ctx.caseDatumPosition} = trunc(greatest(-2147483648::float8,
			least(2147483647::float8, coalesce(nullif((value->>0)::float8, 'NaN'::float8), 0))))
		else false end
		from (select ${compileCaseNodeTestValue(expr, ctx)} as value offset 0) as datum_test)`;
}

/** A computed number retains its numeric type, even when its value is NaN.
 * Raw case leaves enter numeric comparison through Core's text conversion. */
function caseScalarNumber(
	value: AliasableExpression<unknown>,
	ctx: ExpressionCompileContext,
) {
	const parsed = coreNumber(
		sql`(${value} #>> '{}')`,
		ctx.bindings.viewerTimeZone,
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
			scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data) === "text")
	);
}

function compileCaseCopyDate(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	includeClock = false,
): AliasableExpression<unknown> {
	const value = sql.ref("case_date.value");
	const text = sql`(${value} #>> '{}')`;
	const numeric = sql`nullif((${value}->>0)::float8, 'NaN'::float8)`;
	const zone = sqlViewerTimeZone(ctx.bindings.viewerTimeZone);
	const day = compileCoreDayNumber(
		numeric,
		ctx.reading,
		ctx.bindings.viewerTimeZone,
	);
	const dayValue = includeClock ? sql`(${day})::timestamp` : day;
	const copiedClock = compileCaseCopiedClock(text, zone);
	const dateValue = includeClock
		? copiedClock
		: sql`(${javaLocalTimestamp(zone, javaWallInstant(zone, copiedClock))})::date`;
	return sql`(select case when jsonb_typeof(${value}) = 'array' then ${dayValue}
		else ${dateValue} end
		from (select ${compileCaseScalar(expr, ctx)} as value offset 0) as case_date)`;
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
		else coalesce(lhs #>> '{}', '') = coalesce(rhs #>> '{}', '') end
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

/**
 * `random()` where a case list reads it, in the two slots the admission table
 * holds it in a record rule (`cells.ts`): a device list's filter, which tests
 * each case with it (`caseRowDraw`), and the calculated sort of a menu without
 * Search, which orders by each case's value of it (`caseRowValueDraw`, a key
 * `postgres/sortKeys.ts::sortedBy` computes once per row). Core draws a fresh
 * value in [0, 1) each time it evaluates the call (`XPathRandomFunc.evalBody`),
 * as Postgres's `random()` does. A subquery that reads nothing of the row is
 * an InitPlan Postgres runs once for the whole read, which would draw once for
 * every case, so the draw reads the listed row's ID and runs again for each
 * row, bound (`readOnce`) or not.
 */
function compileCaseRowDraw(ctx: ExpressionCompileContext) {
	return sql<number>`(random() + 0 * length(${drawRow(ctx)}))`;
}

/** A row can evaluate the same correlated subquery at many field steps.
 * Correlation to the case alone would let an InitPlan reuse its first draw. */
function drawRow(ctx: ExpressionCompileContext) {
	const row = sql.ref(`${ctx.anchorAlias}.case_id`);
	return ctx.instantIteration
		? sql`(${row} || ${ctx.instantIteration.step}::text)`
		: row;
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
 * wait. Only the negative wait is checked, before `value`, and its failure
 * reads the listed row's ID so Postgres raises it only for a row it reaches
 * (as `randomBase36` does), never while it plans a read of no cases. Core
 * evaluates `value` before it checks the wait, so where both fail the device
 * shows `value`'s failure and the store this one; either way the list fails.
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
	// A one-row VALUES source can make the row ID a constant. Bind the
	// chosen text before casting so planning even an untaken negative arm
	// cannot raise the sentinel. Keep the row dependency for list reads.
	const accepted = bindOnce(
		"sleep_check",
		sql`case when ${caseNodeTestJavaInt32(wait, ctx)} < 0
			then ${SLEEP_NEGATIVE}::text || left(${drawRow(ctx)}, 0) else '0' end`,
		(check) => sql<boolean>`${check}::int = 0`,
	);
	return sql`(case when ${accepted} then (${compileValue(value, ctx)}) end)`;
}

/**
 * `uuid()` in the same two slots: Core draws a new version 4 identifier in
 * lower-case hexadecimal each time it evaluates the call
 * (`PropertyUtils.genUUID`), as `gen_random_uuid()` does. The draw reads the
 * listed row's ID for the reason `compileCaseRowDraw` gives: a slice of it
 * reads it once, and that binding would otherwise draw once for the read.
 */
function compileCaseRowUuid(ctx: ExpressionCompileContext) {
	return sql<string>`(gen_random_uuid()::text || substr(${drawRow(ctx)}, 1, 0))`;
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
	return sql<string>`(select coalesce(string_agg(
		substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 1 + floor(random() * 36)::int, 1), ''), '')
		from (select ${length} + 0 * length(${row}) as n offset 0) as uuid_length
		cross join lateral generate_series(1::bigint, case when uuid_length.n > ${sql.lit(PREVIEW_UUID_LENGTH_LIMIT)}
			then (${UUID_TOO_LONG}::text || left(${row}, 0))::bigint else uuid_length.n end))`;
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
			(part) => sql`coalesce(${compileCaseUtf16(part, ctx)}, ''::bytea)`,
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
		return compileCaseUtf16(expr.args[0], ctx);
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
	const { query, value, order, rowAlias } = compileOrderedCasePropertyRows(
		projection,
		scope,
	);
	const leaf = projection.value;
	const name = leaf.kind === "restored-property" ? leaf.name : leaf.property;
	const tokens =
		stringsOnly &&
		local &&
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
	return sql`coalesce((
		select jsonb_build_array((position - 1)::float8)
		from unnest(${sequence}) with ordinality as tokens(token, position)
		where token = ${key} order by position limit 1
	), to_jsonb(''::text))`;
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
	const { query, value, rowAlias, rowContext, order } =
		compileOrderedCasePropertyRows(projection, scope);
	const leaf = projection.value;
	const property = leaf.kind === "prop" ? leaf.property : leaf.name;
	const date =
		projection.rows.source === "casedb" &&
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
				: coreNumber(value, rowContext.bindings.viewerTimeZone);
	return sql`array(${query
		.select(contribution.as("contribution"))
		.orderBy(order)
		.orderBy(sql.ref(`${rowAlias}.opened_on`))
		.orderBy(sql.ref(`${rowAlias}.case_id`))})`;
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
	return sql`(select coalesce(string_agg(token, ${compileCaseUtf16Value(separator, ctx)} order by position), ''::bytea)
		from unnest(${values}) with ordinality as tokens(token, position))`;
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
		else v #>> '{}' end
		from (select (${value}) as v offset 0) as scalar_value
		cross join lateral (select case when jsonb_typeof(v) = 'array' then (v->>0)::float8 end as n offset 0) as number_value)`;
}

/** HQ's `json_format_datetime` as a Postgres pattern: UTC, six fraction
 *  digits, `Z` (`lib/domain/temporalValues.ts::hqInstantText`). */
const HQ_DATETIME_PATTERN = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';

/**
 * A value as the text its reading holds. Every value reads as
 * `compileExpression` gives it but a standard property the `results` reading
 * holds as an instant (`last_modified`): HQ's results instance carries it as
 * `json_format_datetime` text, so its text is that, built at UTC, never the
 * stored `timestamptz` cast, whose spelling the session's zone decides.
 */
export function compileReadingText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	if (expr.kind === "call" && expr.fn === "sleep")
		return compileSleep(expr.args, ctx, compileReadingText);
	if (
		ctx.reading !== "search" &&
		(expr.kind === "datetime-coerce" ||
			expr.kind === "if" ||
			expr.kind === "switch" ||
			expr.kind === "coalesce") &&
		drawsPerCaseRowCheck(expr) &&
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
	if (projected) {
		const { query, value } = compileOrderedCasePropertyRows(projected, ctx);
		return query.select(value.as("result_value"));
	}
	if (canReturnNumericCaseText(expr, ctx, "text"))
		return caseScalarText(expr, ctx);
	const dayNumber = deviceDayNumberText(expr, ctx);
	if (dayNumber !== undefined) return dayNumber;
	if (ctx.reading !== "search" && isNumericOperand(expr, ctx))
		return caseScalarText(expr, ctx);
	if (
		ctx.reading !== "search" &&
		expr.kind === "call" &&
		CASE_DATUM_NUMERIC_CALLS.has(expr.fn)
	)
		return caseScalarText(expr, ctx);
	const compiled = compileExpression(expr, ctx);
	if (
		ctx.reading !== "results" ||
		expr.kind !== "term" ||
		expr.term.kind !== "prop" ||
		readingCaseMetadataType(expr.term.property, ctx.reading) !== "datetime"
	)
		return compiled;
	return eb.fn<string>("to_char", [
		eb.fn<Date>("timezone", [eb.val("UTC"), compiled]),
		eb.val(HQ_DATETIME_PATTERN),
	]);
}

/** A calculated column displays the result's actual restored case text.
 * Other results keep the projection the column renderer already consumes. */
export function compileRecordColumnValue(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const dayNumber = deviceDayNumberText(expr, ctx);
	if (dayNumber !== undefined) return dayNumber;
	return canReturnNumericCaseText(expr, ctx)
		? caseScalarText(expr, ctx)
		: compileExpression(expr, ctx);
}

/**
 * `date(n)` of a number, read whole on a device, as the text Core's
 * `string()` gives it: the day as `FunctionUtils.java::toString` prints a
 * `Date` (`DateUtils.formatDate(d, FORMAT_ISO8601)`, `yyyy-MM-dd`), and
 * `NaN` where `n` is NaN, because `FunctionUtils.java::toDate` returns the
 * NaN itself. A `date` column can hold no NaN, so the value is text in every
 * row; Preview shows the day as it shows any calculated date
 * (`columnDisplay.ts::projectCalculatedValue`).
 */
function deviceDayNumberText(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
	reading?: "comparison",
): AliasableExpression<unknown> | undefined {
	if (
		ctx.reading === "search" ||
		expr.kind !== "date-coerce" ||
		usesCaseDateText(expr.value, ctx) ||
		!isNumericOperand(expr.value, ctx)
	)
		return undefined;
	// In an ordinary filter deviceNumber maps an arithmetic NaN to
	// SQL NULL. The held number reader recovers NaN from its numeric
	// wrapper, after any coalesce has chosen a nonblank alternative.
	const operand =
		reading === "comparison"
			? caseNodeTestNumber(expr.value, ctx, reading)
			: compileExpression(expr.value, ctx);
	const number = sql.ref("day_number.n");
	const day = compileCoreDayNumber(
		number,
		ctx.reading,
		ctx.bindings.viewerTimeZone,
	);
	return sql<string>`(select case when n::numeric = 'NaN'::numeric then 'NaN'
		else to_char(${day}, 'YYYY-MM-DD') end
		from (select (${operand}) as n offset 0) as day_number)`;
}

/**
 * A `DomainExpression` as the text a device reads for it, for a case list's
 * order. Every value reads as `compileReadingText` gives it, but two:
 *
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
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	// `sleep` returns its value's node unchanged, so the device reads that
	// value's own text: the projection below applies to the value inside.
	if (expr.kind === "call" && expr.fn === "sleep")
		return compileSleep(expr.args, ctx, compileDeviceTextExpression);
	const compiled = compileReadingText(expr, ctx);
	const data = scalarDataType(typeOf(expr, recordQueryContextFor(ctx))?.data);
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
	return sql<unknown>`(case jsonb_typeof(${compiled})
		when 'array' then (
			select string_agg(tokens.token, ' ' order by tokens.position)
			from jsonb_array_elements_text(${compiled}) with ordinality as tokens(token, position)
		)
		else ${compiled} #>> '{}'
	end)`;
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

/** Keep the source of a final case leaf when saving to a typed property.
 * A selection carries the chosen branch's provenance. Arithmetic, casts and
 * worker answers supply new values and undergo normal destination validation. */
function compileCaseCopyWrite(
	expr: DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	const bound = submittedBinding(expr, ctx);
	if (bound) return bound;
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
	const restored = restoredPropertyById(expr);
	const chosen = readChosenCaseProperty(expr);
	const leaf = restored
		? compileRestoredCaseLeaf(
				restored.leaf,
				compileExpression(restored.value, ctx),
				ctx,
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
	if (keepsCaseLeaf) {
		let mayCopyVerifiedAnswer = false;
		if (ctx.bindings.calculatedFieldClasses !== undefined)
			visitAssignmentOutputs(expr, [], (output) => {
				if (keepsCalculatedNumberText(output, ctx))
					mayCopyVerifiedAnswer = true;
			});
		if (
			mayCopyVerifiedAnswer ||
			hasCaseCopyOutput(expr, (uuid) => ctx.formFieldCalculations?.get(uuid))
		)
			return compileCaseCopyWrite(expr, ctx);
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
		return compileSubmittedBranch(expr, ctx);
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
	const compiled = compileExpression(expr, ctx);
	if (
		type === "datetime" &&
		!ctx.submissionDateTimeBinding &&
		!(expr.kind === "term" && expr.term.kind === "field") &&
		submittedDateIsTyped(expr, ctx)
	)
		return compileDeviceDay(expr, ctx);
	return compiled;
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
		compilePinnedInstant(compileExpression(value, ctx), "UTC")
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
			: blankTemporalOperand(compileExpression(date, ctx));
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
	const intervalExpr = makeIntervalForUnit(effectiveInterval, quantityExpr);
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
		eb.cast(compileReadingText(p, ctx), "text"),
	);
	return eb.fn<string>("concat", partExprs);
}

/** Under the `casedb` reading, mixed date/datetime operands need an explicit
 * viewer-midnight promotion: the date Core holds for a casedb system date is
 * local midnight, so that is the instant it compares as. PostgreSQL's implicit
 * date -> timestamptz cast would otherwise use the connection timezone and
 * move the worker's calendar day. Only this reading promotes. Homogeneous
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
	const types =
		ctx.reading === "casedb"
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

/** A datetime conversion can supply text, even text that names no moment.
 * A date() inside the conversion must still run. A cast for the surrounding
 * operation belongs after selection (datetimeCoerceValue in the printer). */
function suppliesDatetimeConversion(value: DomainExpression): boolean {
	if (value.kind === "datetime-coerce") return true;
	if (value.kind !== "call")
		return selectedValues(value).some(suppliesDatetimeConversion);
	// A call can return its argument even when it doesn't choose a branch.
	// In particular sleep passes on its value, never its wait.
	const outputs = FUNCTION_REGISTRY.get(value.fn)?.passThrough?.(
		value.args.length,
	);
	return value.args.some(
		(argument, index) =>
			outputs?.has(index) === true && suppliesDatetimeConversion(argument),
	);
}

/** Skip blank values while preserving the result's SQL type. Casting only
 * the blank check avoids comparing numbers, dates or booleans with `''`. */
function compileCoalesce(
	values: ReadonlyArray<DomainExpression>,
	ctx: ExpressionCompileContext,
	branch: BranchCompiler = compileResultBranchValue,
	heldValue = false,
): AliasableExpression<unknown> {
	if (
		ctx.reading !== "search" &&
		(branch === compileResultBranchValue ||
			branch === compileDateFormattingInstant) &&
		values.some(suppliesDatetimeConversion)
	) {
		const selected = compileCoalesce(values, ctx, (value, inner) =>
			deviceTemporalText(value, inner, true),
		);
		// With no offset the formatter reads a wall clock in the worker's
		// zone. An instant comparison reads the same spelling at UTC.
		return compilePinnedInstant(
			selected,
			branch === compileDateFormattingInstant
				? sqlViewerTimeZone(ctx.bindings.viewerTimeZone)
				: "UTC",
		);
	}
	// XPathFuncExpr evaluates every argument. XpathCoalesceFunc then
	// starts over and evaluates through the first present argument. The
	// first pass must reach even an unselected fallback that can fail.
	// In a date calculation a stable value followed only by literal
	// fallbacks needs no replay. Search runs its own single selection.
	if (
		ctx.reading !== "search" &&
		(values.some(drawsPerCaseRowCheck) ||
			(values
				.slice(1)
				.some(
					(value) => value.kind !== "term" || value.term.kind !== "literal",
				) &&
				(ctx.instantIteration !== undefined ||
					values.some(
						(value) => readingTemporalType(value, ctx) !== undefined,
					))))
	)
		return readInstantPair(ctx.instantIteration, (instantIteration) =>
			compileCoalescePass(
				values,
				{ ...ctx, instantIteration },
				branch,
				heldValue,
				sql<SqlBool>`${instantIteration.step} = 1`,
			),
		);
	return compileCoalescePass(values, ctx, branch, heldValue);
}

function compileCoalescePass(
	values: ReadonlyArray<DomainExpression>,
	ctx: ExpressionCompileContext,
	branch: BranchCompiler,
	heldValue: boolean,
	eager?: Expression<SqlBool>,
): AliasableExpression<unknown> {
	const promotions =
		branch === compileResultBranchValue
			? temporalBranchPromotions(values, ctx)
			: [];
	const valueExprs: AliasableExpression<unknown>[] = [];
	let valueContext = ctx;
	let query: DynamicBranchQuery | undefined;
	for (let index = 0; index < values.length; index++) {
		const v = values[index];
		// A standalone SELECT resolves an untyped NULL to text. Omit literal
		// nulls instead, retaining the original positions for blank handling.
		if (v.kind === "term" && v.term.kind === "literal" && v.term.value === null)
			continue;
		// XpathCoalesceFunc returns an unpacked value for each non-final
		// candidate. Only the fallback can still be a nodeset.
		const fallback = index === values.length - 1;
		let compiled = branch(
			v,
			valueContext,
			promotions[index],
			fallback ? undefined : "unpack",
		);
		// Nothing after the fallback consumes it as a guard. Keep it inside
		// COALESCE so an unknown bound parameter inherits the preceding type.
		if (fallback) {
			valueExprs.push(compiled);
			break;
		}
		if (valueContext.numericBranchCondition !== undefined) {
			compiled = eb
				.case()
				.when(valueContext.numericBranchCondition)
				.then(compiled)
				.else(eb.val(null))
				.end();
		}
		const alias = branchAlias(ctx, `coalesce_${index}`);
		const projection = projectBranchValue(compiled, alias, ctx);
		query = query
			? query.crossJoinLateral(projection)
			: (eb.selectFrom(projection) as unknown as DynamicBranchQuery);
		const value = branchValueRef(alias);
		const blank = heldValue
			? sql<SqlBool>`(coalesce(${value} #>> '{}', '') = '' or
				(jsonb_typeof(${value}) = 'array' and coalesce(${value}->>0, 'NaN') = 'NaN'))`
			: branch === compileCaseCopyWrite || branch === compileSubmittedBranch
				? sql<SqlBool>`(case when jsonb_typeof(${value}) = 'object' then coalesce(${value}->>'caseLeaf', ${value}->>'submitted', '') = '' else coalesce(${value} #>> '{}','') = '' or ${value} = '[]'::jsonb end)`
				: branch === compileCaseUtf16
					? sql<SqlBool>`(${value} is null or octet_length(${value}) = 0)`
					: eb.or([eb(value, "is", null), eb(eb.cast(value, "text"), "=", "")]);
		// Each projected argument runs once. During the eager pass ignore
		// its value so SQL COALESCE also evaluates the final fallback.
		const skip = eager ? eb.or([blank, eager]) : blank;
		valueExprs.push(eb.case().when(skip).then(null).else(value).end());
		valueContext = withNumericBranchCondition(
			valueContext,
			eb.or([eb(value, "is", null), skip]),
		);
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
function compileIf(
	cond: DomainExpression,
	thenBranch: DomainExpression,
	elseBranch: DomainExpression,
	ctx: ExpressionCompileContext,
	branch: BranchCompiler = compileBranchValue,
	test?: typeof compileCondTest,
): AliasableExpression<unknown> {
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
	const alias = branchAlias(ctx, "if");
	const predicate = test
		? test(cond, ctx, compilePredicate)
		: ctx.caseDatumPosition !== undefined
			? compileScalarTest(cond, ctx)
			: compilePredicate(cond, ctx);
	const projection = projectBranchValue(predicate, alias, ctx);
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
	return eb.selectFrom(projection).select(
		eb
			.case()
			.when(condExpr as Expression<boolean>)
			.then(thenExpr)
			.else(elseExpr)
			.end()
			.as("value"),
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
	if (
		ctx.reading !== "search" &&
		(drawn || returnsClockCall(on)) &&
		cases.length > 0
	) {
		const types = recordQueryContextFor(ctx);
		const subject = instantOperand(on, types);
		const tests = cases.map(({ when }) => {
			const match = { kind: "term" as const, term: when };
			const operand = instantOperand(match, types);
			return {
				match,
				operand,
				lowered: comparisonPlan("eq", subject, operand) === "lowered",
			};
		});
		const dispatch = (shared?: AliasableExpression<unknown>) => {
			const clauses = tests.map(({ match, operand, lowered }, index) => {
				const equal = lowered
					? compareInstantMicros(
							shared ?? compileInstantMicros(subject, on, ctx),
							"=",
							compileInstantMicros(operand, match, ctx),
						)
					: caseScalarEquality(
							compileCaseNodeTestValue(on, ctx),
							compileCaseNodeTestValue(match, ctx),
							ctx,
						);
				return sql`when ${equal} then ${eb.lit(index)}`;
			});
			return sql`(case ${sql.join(clauses, sql` `)} else ${eb.lit(cases.length)} end)`;
		};
		if (!drawn && tests.every((test) => test.lowered))
			return bindOnce(
				"switch_instant",
				compileInstantMicros(subject, on, ctx),
				dispatch,
			);
		if (tests.some((test) => test.lowered)) return dispatch();
	}
	if (ctx.caseDatumPosition !== undefined) {
		if (drawn) {
			const clauses = cases.map(
				({ when }, index) => sql`
			when (select ${caseScalarEquality(sql.ref("drawn_native_switch.value"), compileCaseNodeTestValue({ kind: "term", term: when }, ctx), ctx)}
				from (select ${compileCaseNodeTestValue(on, ctx)} as value offset 0) as drawn_native_switch)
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
			from (select ${compileCaseNodeTestValue(on, ctx)} as value offset 0) as held_native_switch)`;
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

function compileSwitch(
	on: DomainExpression,
	cases: ReadonlyArray<SwitchCase>,
	fallback: DomainExpression,
	ctx: ExpressionCompileContext,
	branch: BranchCompiler = compileBranchValue,
): AliasableExpression<unknown> {
	const nullSelector =
		on.kind === "term" && on.term.kind === "literal" && on.term.value === null;
	const alias = branchAlias(ctx, "switch");
	const projection = projectBranchValue(
		nullSelector ? eb.lit(cases.length) : switchDispatch(on, cases, ctx),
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
		.select(result.as("value")) as unknown as AliasableExpression<unknown>;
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
		anchorAlias: compiledPath.leafAlias,
		relationPathDepth: (ctx.relationPathDepth ?? 0) + 1,
		currentCaseType: relation.destinationCaseType,
	});
	return baseQuery
		.where(whereExpr)
		.select(
			eb.fn.countAll().as("n"),
		) as unknown as AliasableExpression<unknown>;
}

function compileOrderedCasePropertyRows(
	projection: NonNullable<ReturnType<typeof caseSequencePropertyRows>>,
	ctx: ExpressionCompileContext,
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
		? compileCaseInstanceLeaf(physical, rowContext)
		: compileDeviceTextExpression({ kind: "term", term }, rowContext);
	const present =
		untyped || RESERVED_SCALAR_COLUMN_BY_PROPERTY.has(property)
			? sql<SqlBool>`${value} is not null`
			: sql<SqlBool>`${sql.ref(`${rowAlias}.properties`)} -> ${property} is not null`;
	const id = sql.ref(`${rowAlias}.case_id`);
	const order =
		projection.rows.source === "search-results"
			? sql`array_position(${ctx.searchResultIds ?? []}::text[], ${id})`
			: ctx.caseDatumSourceOrder !== undefined
				? sql`(select ordinal from ${ctx.caseDatumSourceOrder} as held_order where held_order.id = ${id})`
				: sql`null::bigint`;
	return { query: query.where(present), value, order, rowAlias, rowContext };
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
		caseDatumPosition: undefined,
		anchorAlias: rowAlias,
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
	function ordered(selection: typeof query) {
		if (source.source === "search-results")
			return selection.orderBy(
				sql`array_position(${ctx.searchResultIds ?? []}::text[], ${id})`,
			);
		if (ctx.caseDatumSourceOrder !== undefined)
			return selection.orderBy(
				sql`(select ordinal from ${ctx.caseDatumSourceOrder} as held_order where held_order.id = ${id})`,
			);
		return selection;
	}
	for (const [index, filter] of source.where.entries()) {
		if (nativeBrackets && needsCaseDatumNodeTest(filter)) {
			const alias = `restored_case_position_${depth}_${index}`;
			const order =
				source.source === "search-results"
					? sql`array_position(${ctx.searchResultIds ?? []}::text[], ${id}),`
					: ctx.caseDatumSourceOrder === undefined
						? sql``
						: sql`(select ordinal from ${ctx.caseDatumSourceOrder} as held_order where held_order.id = ${id}),`;
			const ranked = query.select([
				id.as("ranked_id"),
				sql<number>`row_number() over (order by ${order} ${sql.ref(`${rowAlias}.opened_on`)}, ${id})`.as(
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
		query = query.where(
			ctx.compilePredicate(filter, rowContext) as Expression<SqlBool>,
		);
	}
	const position = restoredCasePosition(source);
	if (
		(source.source === "search-results" || positionedLocal) &&
		position !== undefined
	) {
		const positioned = ordered(query)
			.select(id.as("positioned_id"))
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
			return javaWallInstant(zone, compileCaseCopyDate(date.value, ctx, true));
	}
	// A text or a number reaches Core's `format-date` as itself, which
	// `FunctionUtils.java::toDate` reads: text through
	// `DateUtils.java::parseDateTime` (its own calendar day, an offset's clock
	// moved into the device's zone, milliseconds truncated from the binary64
	// seconds) and then `getDate` at that wall clock (a repeated hour at its
	// later reading), a number as that many days after 1970, and NaN as no
	// date, which formats as `''` (`XPathFormatDateFunc.java::dateStr`). A
	// system date and a typed date property keep their stored instant.
	const held = heldTypeOf(date, recordQueryContextFor(ctx));
	const scalar = typeof held === "object" ? held.nodes : held;
	if (
		ctx.reading !== "search" &&
		(usesCaseDateText(date, ctx) || scalar === "number")
	)
		return javaWallInstant(zone, compileCaseCopyDate(date, ctx, true));
	return compilePinnedInstant(compileExpression(date, ctx), zone);
}

function compileFormatDate(
	date: DomainExpression,
	pattern: string | DomainExpression,
	ctx: ExpressionCompileContext,
): AliasableExpression<unknown> {
	return formatInstant(compileDateFormattingInstant(date, ctx), pattern, ctx);
}

function formatInstant(
	source: AliasableExpression<unknown>,
	pattern: string | DomainExpression,
	ctx: ExpressionCompileContext,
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
	const format = (
		instant: AliasableExpression<unknown>,
		wallClock: AliasableExpression<unknown> | undefined,
	) => {
		const parts = parsed.segments.map((segment) =>
			segment.kind === "literal"
				? sqlTextValue(segment.text)
				: compileCommCareDateToken(wallClock, instant, zone, segment.token),
		);
		return parts.length === 0
			? sqlTextValue("")
			: eb.fn<string>("concat", parts);
	};
	return bindOnce("formatted_instant", source, (instant) =>
		eb
			.case()
			.when(eb(instant, "is", null))
			.then(eb.cast(eb.val(null), "text"))
			.else(
				readsWallClock
					? bindOnce(
							"formatted_wall_clock",
							javaLocalTimestamp(zone, instant),
							(wallClock) => format(instant, wallClock),
						)
					: format(instant, undefined),
			)
			.end(),
	);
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
	const datePart = (part: "month" | "dow") =>
		eb.cast(eb.fn<number>("date_part", [eb.val(part), wall()]), "integer");

	switch (token) {
		case "%":
			return sqlTextValue("%");
		case "Y":
			return toChar("YYYY");
		case "y":
			return toChar("YY");
		case "m":
			return toChar("MM");
		case "n":
			return toChar("FMMM");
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
			return toChar("DD");
		case "e":
			return toChar("FMDD");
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

/**
 * Month/day names are pinned to JavaRosa's English defaults with a CASE over
 * the numeric calendar field. Postgres's `Month` / `Day` tokens depend on
 * `lc_time`, so using them would reintroduce environment-dependent drift.
 */
function compileIndexedDateName(
	index: AliasableExpression<unknown>,
	names: readonly string[],
	firstIndex: number,
): AliasableExpression<unknown> {
	let builder = eb.case(index as Expression<unknown>);
	for (const [offset, name] of names.entries()) {
		builder = builder
			.when(eb.val(firstIndex + offset))
			.then(sqlTextValue(name)) as unknown as typeof builder;
	}
	return (
		builder as unknown as {
			else: (value: AliasableExpression<unknown>) => {
				end: () => AliasableExpression<unknown>;
			};
		}
	)
		.else(sqlTextValue(""))
		.end();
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
