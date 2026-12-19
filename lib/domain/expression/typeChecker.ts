import { loadedSearchModules } from "../entryDatumSupplies";
import { isFormMetadataClock } from "./formMetadata";
import {
	formPositionField,
	isQueriedChoiceSlot,
	isSearchChoiceSlot,
	restoredCaseAttribute,
	restoredCasePosition,
	submissionCaseLeafOperand,
	submittedAnswerOperand,
} from "./types";
/** One semantic walk over the stored expression tree. Slot admission, scalar
 * rules and native held classes share the same lexical contexts and cache. */

import { partAnswer, partAnswerBy } from "../answers";
import { casePropertyPathIssue } from "../casePropertyName";
import {
	CASTING_PROPERTY_TYPES,
	type CasePropertyDataType,
	NUMERIC_DATA_TYPES,
} from "../casePropertyTypes";
import {
	basicScalarAnswer,
	caseDataTypeForFieldKind,
	casePropertyIn,
	casePropertyOf,
	caseTypeIn,
} from "../caseTypes";
import { reachedPropertyType } from "../columnRelation";
import { COMMCARE_DATE_PATTERN_REGEX } from "../commCareDatePattern";
import {
	CASE_DATUM_NUMERIC_CALLS,
	FUNCTION_REGISTRY,
	type FunctionSpec,
	functionArityIssue,
} from "../expressionFunctions";
import { isCaptureFieldKind } from "../fields";
import type { TranslationUnitId } from "../localization";
import { lookupReadType } from "../lookupRead";
import {
	expressionLeafFeature,
	type Platform,
	type PlatformFeatureId,
	platformRefusalMessage,
	unavailablePlatform,
} from "../platforms";
import {
	hasInterpolatedNamePeriod,
	isPortableName,
	nameNeedsWebApps,
} from "../portableName";
import { effectiveQueryRepeatPlacement } from "../queryRepeatPlacement";
import {
	CASE_NODE_ATTRIBUTE_PROPERTIES,
	isDeviceOnlyCaseProperty,
	isSearchOnlyCaseProperty,
	SEARCH_ONLY_CASE_PROPERTY_DATA_TYPES,
	type SearchOnlyCaseProperty,
	STANDARD_CASE_LIST_PROPERTY_DATA_TYPES,
} from "../standardCaseProperties";
import { itextUnitTranslationId } from "../translationUnits";
import { BUILT_IN_USER_PROPERTY_SLUGS } from "../users";
import type { Uuid } from "../uuid";
import { eq, term as termExpression } from "./builders";
import { priorCaseChildren } from "./caseChildCount";
import { caseWriteNumberText } from "./caseWriteNumberText";
import { type ExpressionChild, expressionChildren } from "./children";
import { fixedChoiceText, selectAnswerTokens } from "./choiceValue";
import {
	copiesCaseProperty,
	readChosenCaseProperty,
	restoredLeafType,
	restoredPropertyById,
} from "./chosenCase";
import { calculationTruth, clockAnswerAlwaysPresent } from "./clockCalculation";
import {
	companionCountBounds,
	companionResultSequenceInScope,
	orderedCompanionResultUse,
} from "./companionResult";
import {
	activeRowScope,
	choiceRowsAlwaysEmpty,
	connectCalculationSlot,
	type ExpressionContext,
	type FormChild,
	type FormExpressionFacts,
	isOpeningValueRead,
	projectedNodeKind,
	pushRowScope,
	type RecordQueryContext,
	type RecordQueryRowScope,
	type RowScope,
	readsProjectSearchResults,
	recordFieldHeld,
	type SearchInputDecl,
	searchResultTypesFor,
	type TypingContext,
	withFormContextNode,
	withProjectedNode,
} from "./context";
import { csqlPositionAt, csqlPositions, readsSearchRow } from "./csqlPositions";
import {
	fixedDatePattern,
	isClockKeepingDate,
	isIsoDateText,
} from "./datePattern";
import {
	fixedColumnBlank,
	fixedColumnTruth,
	fixedSwitchTest,
} from "./fixedColumnValue";
import { formNodeGraph } from "./formNodes";
import {
	FITTED_PROPERTY_TYPES,
	isBlankLiteral,
	storageOutput,
	submitsBoolean,
} from "./inference";
import {
	branchesMixCoercedDays,
	coercedValueRefusal,
	comparisonOperands,
	comparisonPlan,
	hasFineFormTimestamp,
	type InstantComparisonKind,
	type InstantLeaf,
	type InstantOperand,
	instantLeaves,
	instantOperand,
	literalInstantMicros,
	readingHoldsCoreComparison,
	unlowerableLeaves,
} from "./instantOperand";
import { operandInRelationPredicate } from "./normalizeRelationEvaluationScopes";
import { numericAnswerText } from "./numberLiteral";
import { repeatHasAtMostOneRow } from "./openingRepeat";
import {
	isSearchPromptConstraint,
	isSearchPromptDeviceExpression,
	readsCurrentSearchAnswers,
	serverOnlySearchSlot,
} from "./profiles";
import {
	caseIndexTarget,
	resolveRelationDestination,
} from "./relationDestination";
import {
	ANY_TYPE,
	accumulateBranchType,
	caseSequenceArgumentIndexes,
	caseSequencePropertyRows,
	coercedEquality,
	countedSearchAnswer,
	countsRowChildren,
	describe,
	type EqualityOperand,
	isAnswerWriteAssignable,
	isDateOrDatetime,
	isNumeric,
	isRestoredCaseCountSource,
	isValueStorageAssignable,
	isWorkerRestoredCaseQuery,
	isWorkerRestoredCaseSelection,
	isWriteAssignable,
	listChildCountSlot,
	literalShape,
	literalType,
	MATCH_PROPERTY_TYPES_BY_MODE,
	matchValueTypes,
	ORDERED_TYPES,
	ordersSearchText,
	permitsBlankMatchValue,
	positionedRestoredSearchProperty,
	type RecordPosition,
	recordPositionVerdict,
	searchResultCollectionArgument,
	searchResultPropertyRows,
	singleSearchResultProperty,
	TEXT_SHAPED_TYPES,
	TIME_ORDERING_MESSAGE,
	typesCompatible,
} from "./ruleSets";
import {
	isSearchSystemDateText,
	searchesCustomProperty,
	searchIndexedComparison,
} from "./searchIndexedComparison";
import { isPlainSearchNameRead, SEARCH_NAME_READ_REFUSAL } from "./searchName";
import { walkSearchRuntimeValues } from "./searchRuntimeValues";
import {
	type CheckPath,
	type ComparisonKind,
	type DatumRef,
	datumRefKey,
	type Expression,
	FIELD_ITEXT_SLOTS,
	type FormNodeRef,
	type FormNodeTerm,
	formNodeKey,
	isConditionArm,
	isExpression,
	isFormCaseEffectRead,
	isRelationPath,
	isSubmissionCaseLeaf,
	type Literal,
	type RelationPath,
	type Term,
	type TermOfKind,
} from "./types";
import {
	type CallFacts,
	callCell,
	conditionalConditionCell,
	held,
	hereCell,
	patternCell,
} from "./vocabulary/cells";
import { functionRow } from "./vocabulary/functions";
import { slotSite } from "./vocabulary/sites";
import { walkExpression, walkExpressionNodes } from "./walk";

export type ScalarType = CasePropertyDataType | "boolean" | "_any";
export type ExpressionType =
	| ScalarType
	| {
			readonly nodes:
				| ScalarType
				| "case"
				| "table"
				| "location"
				| "worker-group"
				| "repeat";
			readonly cardinality: "one" | "many";
			/** Several nodes by the app's shape, not its data: a form read that
			 * crosses a repeat its context is not inside, or `selected-cases`. */
			readonly structural?: true;
			/** A group, section, form root or Connect block: a container node,
			 * whose text value is its descendants' text. */
			readonly container?: true;
	  }
	| "sequence";
export type Held =
	| "boolean"
	| "number"
	| "string"
	| "date"
	| { readonly nodes: "boolean" | "number" | "string" | "date" }
	| "sequence";
/** What one scalar value or one node unpacks to. */
export type ScalarHeld = Exclude<Held, object | "sequence">;
/** Why a node-set holds several values by the app's shape. */
export type StructuralSource =
	| { readonly reason: "repeat"; readonly repeat: Uuid }
	| { readonly reason: "selected-cases"; readonly module: Uuid }
	| { readonly reason: "lookup-counts" }
	| { readonly reason: "case-transaction-nodes" };
export interface NodeType {
	readonly data: ExpressionType;
	readonly held: Held;
	/** A detail template prints the selected scalar as text. The alternatives
	 * have no shared type in which the selection itself could be stored. */
	readonly mixedColumnOutput?: true;
	readonly caseIdOf?: string;
	/** The case that owns a projected link, when its row establishes that
	 * identity. A stored ID comparison may still be bound to this owner. */
	readonly indexOwner?: string;
	/** A date and time that may hold only its day: some value it can be is a
	 * Hidden Value whose clock is gone (`inference.ts`). */
	readonly clockLost?: true;
	/** Present on a structurally several-valued node-set, and on the result of
	 * a position that passes one through (`if` and `switch` branches, the last
	 * `coalesce` argument, a function's pass-through argument). */
	readonly several?: StructuralSource;
	/** A search result's `date_opened`: HQ writes the case's opened day in
	 * UTC as text (`casexml/apps/case/xml/generator.py::V2CaseXMLGenerator.add_custom_properties`,
	 * `date_to_xml_string`), so its node holds text that names a day. */
	readonly dayText?: "date_opened";
}
export type CheckErrorCode =
	| "unknown-property"
	| "unknown-search-input"
	| "unknown-form-field"
	| "unknown-user-property"
	| "undeclared-worker-field"
	| "worker-property-read-by-name"
	| "unknown-lookup-table"
	| "unknown-lookup-column"
	| "lookup-table-scope"
	| "unknown-operation-id"
	| "operation-context-value"
	| "unknown-case-type"
	| "property-scope"
	| "case-status-value"
	| "incompatible-values"
	| "ordered-values"
	| "time-ordering"
	| "location-value"
	| "match-value"
	| "match-value-empty"
	| "multi-select-property"
	| "pattern-match-unavailable"
	| "range-order"
	| "relation-origin"
	| "relation-self"
	| "relation-path"
	| "relation-destination"
	| "relation-ambiguous"
	| "date-value"
	| "number-value"
	| "text-or-date-value"
	| "text-or-number-value"
	| "branch-values"
	| "text-value"
	| "expected-value"
	| "constraint-value"
	| "default-not-a-choice"
	| "capture-default-not-blank"
	| "arm-unavailable"
	| "case-data-unavailable"
	| "form-answer-unavailable"
	| "search-answer-unavailable"
	| "search-results-not-supplied"
	| "search-results-order"
	| "search-results-other-type"
	| "row-scope"
	| "datum-not-supplied"
	| "record-position"
	| "many-values"
	| "datetime-literal-precision"
	| "format-date-pattern-not-fixed"
	| "closed-on-not-on-device"
	| "location-not-in-search"
	| "case-type-ordering"
	| "epoch-fraction-on-device"
	| "runtime-selected-value-type"
	| "runtime-selected-value-on-device"
	| "distance-not-numeric"
	| "distance-unit-type";
export interface CheckError {
	readonly path: CheckPath;
	readonly code: CheckErrorCode;
	readonly message: string;
	readonly reason?: string;
	/** On `many-values`: the repeat or menu that makes the read several. */
	readonly several?: StructuralSource;
	/** On a comparison a device cannot run between two moments
	 * (`incompatible-values`, reasons `day-only-on-device` and `clock-lost`):
	 * whether it is an equality, the casedb system date a device keeps as its
	 * day, and the form value whose clock is gone. */
	readonly instant?: InstantRefusal;
	/** On `datum-not-supplied` in a record slot: where the slot reads the
	 * case chosen in `module` (`chosenCaseCarrier`), and, for the reason
	 * `differs`, a module whose entries also show the list and hold that
	 * choice in another place there. */
	readonly chosen?: {
		readonly carrier: "case-list" | "search" | "form-display-condition";
		readonly module: Uuid;
		readonly otherModule?: Uuid;
	};
	/** On `datum-not-supplied`, reason `case-list-search-text`: how many case
	 * lists the entry opens after (none, or several). */
	readonly caseLists?: number;
	/** On `arm-unavailable`, reason `platform-unavailable`: the feature and
	 * the declared platform that lacks it. */
	readonly platform?: {
		readonly feature: PlatformFeatureId;
		readonly platform: Platform;
	};
	/** On `expected-value` in a repeat count (reasons `whole-number-count`,
	 * `count-choice-not-whole`, `count-choices-unknown`): the count's type,
	 * or the single select it reads with its first value that isn't whole or
	 * where its choices come from. */
	readonly repeatCount?: {
		readonly type?: ScalarType;
		readonly select?: Uuid;
		readonly selectId?: string;
		readonly value?: string;
		readonly source?: "lookup" | "cases";
	};
}
export interface InstantRefusal {
	readonly comparison: "ordering" | "equality";
	readonly property?: "date_opened" | "last_modified";
	readonly field?: Uuid;
}
/** How a case's system date names the case: when it was `opened`, or when
 * it was `last changed`; both where the property is not known. */
export function systemDateWhen(property: string | undefined): string {
	return property === "last_modified"
		? "last changed"
		: property === "date_opened"
			? "opened"
			: "opened or last changed";
}
/**
 * The sentences of a `day-only-on-device` refusal, which every surface
 * (the checker, form findings, record findings and the editor) assembles
 * around its own subject: what the comparison asks (`asks`, after the
 * subject), what a device keeps (`kept`), why that cannot answer it
 * (`consequence`, after `kept`), and the rewrite the checker admits
 * (`next`): `date()` on both sides compares a day with a day.
 */
export function dayOnlyRefusalCopy(
	instant: Pick<InstantRefusal, "comparison" | "property"> | undefined,
): {
	readonly asks: string;
	readonly kept: string;
	readonly consequence: string;
	readonly next: string;
} {
	const when = systemDateWhen(instant?.property);
	const equality = instant?.comparison === "equality";
	return {
		asks: equality
			? `checks whether the case was ${when} at an exact moment`
			: `compares when the case was ${when} with a moment`,
		kept: `On a device CommCare keeps only the day a case was ${when}`,
		consequence: equality ? ", so the two never match." : ", so it can't tell.",
		next: "You can wrap both sides in date() to compare days.",
	};
}
/** A date-and-time literal no device text spells, wherever it is used. */
export const UNREADABLE_DATETIME_NEXT =
	"You can write it like 2026-01-02T10:30:00Z, with a four-digit year and a day and time that exist.";
export interface CheckOutcome {
	readonly type: NodeType | undefined;
	readonly errors: readonly CheckError[];
}

/** The codes that say a data table or column read is not in the lookup
 *  type index the check was given (`lookupReferences.ts` owns the finding). */
export const STRUCTURAL_LOOKUP_CHECK_CODES: ReadonlySet<CheckError["code"]> =
	new Set<CheckError["code"]>([
		"unknown-lookup-table",
		"unknown-lookup-column",
	]);

/**
 * The semantic/type-checker errors left after the structural lookup validator
 * has taken ownership of missing/unavailable table and column identities.
 */
export function semanticCheckErrors(
	result: CheckOutcome,
): readonly CheckError[] {
	return result.errors.filter(
		(error) => !STRUCTURAL_LOOKUP_CHECK_CODES.has(error.code),
	);
}
export {
	ALL_RESOLVED_TYPES,
	ANY_TYPE,
	comparisonObjectTypesFor,
	comparisonOperatorsFor,
	compatibleTypesFor,
	describe,
	type ExpressionResultClass,
	isDateOrDatetime,
	isNumeric,
	isValueStorageAssignable,
	literalType,
	MATCH_PROPERTY_TYPES_BY_MODE,
	matchModesFor,
	ORDERED_TYPES,
	type ResolvedType,
	TEXT_SHAPED_TYPES,
	typesCompatible,
	type ValueExpressionResultClass,
	valueExpressionKindResultClass,
} from "./ruleSets";
export type { CheckPath } from "./types";

export function scalarDataType(
	data: ExpressionType | undefined,
): ScalarType | undefined {
	if (data === undefined || data === "sequence") return undefined;
	if (typeof data === "string") return data;
	return ["case", "table", "location", "repeat"].includes(data.nodes)
		? undefined
		: (data.nodes as ScalarType);
}
/** Whether a node is one value CommCare holds as a yes or no: Core's
 *  `BooleanData`, which a read unpacks to its `Boolean`. Several nodes are
 *  never one, whatever each holds. */
function holdsOneYesNo(type: NodeType | undefined): boolean {
	if (type === undefined || type.several !== undefined) return false;
	if (typeof type.data === "object" && type.data.cardinality !== "one")
		return false;
	const held = type.held;
	return (
		held === "boolean" || (typeof held === "object" && held.nodes === "boolean")
	);
}
function scalarHeld(data: ScalarType): ScalarHeld {
	return data === "boolean"
		? "boolean"
		: isNumeric(data)
			? "number"
			: data === "date" || data === "datetime"
				? "date"
				: "string";
}
function scalar(
	data: ScalarType,
	held: Held = scalarHeld(data),
	caseIdOf?: string,
): NodeType {
	return { data, held, ...(caseIdOf === undefined ? {} : { caseIdOf }) };
}
function nodes(
	data: ScalarType | "case" | "table" | "location" | "worker-group" | "repeat",
	held: ScalarHeld = "string",
	cardinality: "one" | "many" = "one",
	caseIdOf?: string,
): NodeType {
	return {
		data: { nodes: data, cardinality },
		held: { nodes: held },
		...(caseIdOf === undefined ? {} : { caseIdOf }),
	};
}
/** A node-set the app's shape makes several-valued. */
function severalNodes(
	type: NodeType,
	several: StructuralSource | undefined,
): NodeType {
	if (several === undefined || typeof type.data !== "object") return type;
	return {
		...type,
		data: { ...type.data, cardinality: "many", structural: true },
		several,
	};
}
function caseScope(
	ctx: TypingContext,
): Extract<RowScope | RecordQueryRowScope, { kind: "case" }> | undefined {
	const row = activeRowScope(ctx);
	return row?.kind === "case"
		? row
		: row?.kind === "table"
			? row.capturedCase
			: undefined;
}
function rebind(
	ctx: TypingContext,
	row: RowScope | RecordQueryRowScope,
): TypingContext {
	if ("kind" in ctx) {
		if (row.kind === "repeat")
			throw new Error("A record query cannot bind a form repeat row.");
		return pushRowScope(ctx, row);
	}
	if (!("root" in row))
		throw new Error("An authored expression row is missing its instance root.");
	return pushRowScope(ctx, row);
}
function conditionOperandContext(
	ctx: TypingContext,
	parent: Expression | Term,
	slot?: string,
): TypingContext {
	// The authored property still starts at the original case. Only the
	// lexical origin of a relative path changes inside the generated test.
	if (
		"profile" in ctx &&
		ctx.profile.scope === "submission" &&
		ctx.ruleSet === "record" &&
		!ctx.inRecordPredicate &&
		isExpression(parent) &&
		isConditionArm(parent) &&
		operandInRelationPredicate(parent, slot)
	)
		return { ...ctx, inRecordPredicate: true };
	return ctx;
}
function relationWhereContext(
	ctx: TypingContext,
	via: RelationPath,
	caseType: string | undefined,
): TypingContext {
	// count(self) tests its condition inline, even inside another row's filter.
	if (via.kind === "self") return ctx;
	const active = caseScope(ctx);
	return rebind(ctx, {
		kind: "case",
		root: active !== undefined && "root" in active ? active.root : "casedb",
		...(caseType === undefined ? {} : { caseType }),
	});
}

/** Each node's walk records its children's types by path, so the one
 * consumption rule below reads them without walking a second time. Scratch
 * of one walk, keyed by the walk's own errors array. */
const childTypes = new WeakMap<
	CheckError[],
	Map<string, NodeType | undefined>
>();
const pathKey = (path: CheckPath): string => JSON.stringify(path);
/**
 * `whole` is set only where the node is the slot's whole value (the entry
 * points below, never a child walk), the one place a `capture-link` stands.
 */
function infer(
	expression: Expression,
	ctx: TypingContext,
	position?: RecordPosition,
	whole = false,
	copiedInto?: "int" | "decimal",
): CheckOutcome {
	return checked(expression, ctx, position, whole, copiedInto);
}

/** Where a node is read: its record position, whether it is the slot's
 * whole value, and the numeric destination a copy is read into. */
function readingKey(
	position: RecordPosition | undefined,
	whole: boolean,
	copiedInto: "int" | "decimal" | undefined,
): string | undefined {
	return copiedInto
		? `copied-into-${copiedInto}:${position ?? ""}:${whole}`
		: whole
			? `whole:${position ?? ""}`
			: position;
}

/**
 * Each node's outcome in one context and reading, kept for the node where it
 * is settled (`answers.ts::partAnswerBy`). The context is an identity its
 * maker never writes once made. A calculated generated node can read its own
 * source while a candidate is being validated: the dependency checker
 * reports the cycle, and the read that comes back round to an outcome still
 * being worked out is unknown rather than a recursively manufactured type.
 * Nothing worked out while that stand-in stood is kept, so no outcome
 * depends on which slot was checked first.
 *
 * An expression tree is a value: nothing writes one once it is made, frozen
 * or not. So a tree the parser has just made, which keeps no outcome, has
 * each node's outcome held for the length of one check
 * (`heldWhileDeriving`), and a rule that asks for a child's type twice works
 * it out once.
 */
const checked = partAnswerBy(
	"expression check",
	(
		ctx: TypingContext,
		position: RecordPosition | undefined,
		whole: boolean,
		copiedInto: "int" | "decimal" | undefined,
	) => [ctx, readingKey(position, whole, copiedInto)],
	deriveOutcome,
	{
		onReentry: (): CheckOutcome => ({ type: undefined, errors: [] }),
		heldWhileDeriving: true,
	},
);

function deriveOutcome(
	expression: Expression,
	ctx: TypingContext,
	position: RecordPosition | undefined,
	whole: boolean,
	copiedInto: "int" | "decimal" | undefined,
): CheckOutcome {
	const errors: CheckError[] = [];
	// A property calculation over just this form's answers uses Core's
	// form coercions. Keep the actual slot and node for scope, availability
	// and scalar consumption, including answers nested inside number().
	if (
		whole &&
		"profile" in ctx &&
		ctx.ruleSet === "record" &&
		ctx.slot.slot === "case_operation_write_value" &&
		// The reader marks an imported name or date_opened update as
		// a value. It uses the same numeric calculation as a property.
		(ctx.profile.expectation.kind === "value" ||
			(ctx.profile.expectation.kind === "assignment" &&
				!ctx.profile.expectation.identifierText)) &&
		caseWriteNumberText(expression, (uuid) => ctx.form?.fields.get(uuid)?.type)
	) {
		const asForm = infer(
			expression,
			{ ...ctx, ruleSet: "form" },
			position,
			true,
		);
		return {
			type: asForm.type && scalar("text", "number"),
			errors: asForm.errors,
		};
	}
	const refusal = admission(expression, ctx, position, whole);
	if (refusal !== undefined) return { type: undefined, errors: [refusal] };
	childTypes.set(errors, new Map());
	const inferred = settle(
		expression,
		ctx,
		errors,
		inferNode(expression, ctx, errors, position, whole, copiedInto),
	);
	const type =
		copiedInto && inferred && copiedNumericOutput(expression, ctx, copiedInto)
			? { ...inferred, data: copiedInto }
			: inferred;
	// Core passes booleans as values to calculated columns, including through
	// string functions, and uses the same booleans as conditional predicates.
	const caseColumnBoolean =
		"profile" in ctx &&
		ctx.slot.slot === "case_list_column_expression" &&
		scalarDataType(type?.data) === "boolean";
	// QueryPrompt casts a test to Boolean. Only calls returning a Boolean
	// directly can satisfy that cast, including a checklist.
	const searchBooleanTest =
		position === "condition" &&
		"profile" in ctx &&
		readsCurrentSearchAnswers(ctx.slot.slot) &&
		expression.kind === "call" &&
		FUNCTION_REGISTRY.get(expression.fn)?.returnType === "boolean";
	if (
		ctx.ruleSet === "record" &&
		position !== undefined &&
		!caseColumnBoolean &&
		!searchBooleanTest
	) {
		// A read stands as a condition by what it holds, so the verdict reads
		// the node's type once the walk has settled it.
		const verdict = recordPositionVerdict(
			expression,
			position,
			holdsOneYesNo(type) ||
				("profile" in ctx &&
					[
						"case_list_filter",
						"form_display_condition",
						"module_display_condition",
					].includes(ctx.slot.slot) &&
					expression.kind === "term" &&
					(expression.term.kind === "session-user" ||
						expression.term.kind === "session-user-property") &&
					expression.term.source === "worker-record"),
		);
		if (!verdict.ok)
			errors.unshift({
				path: [],
				code: "record-position",
				reason: verdict.reason,
				message:
					verdict.reason === "value-expected"
						? "This position takes a value."
						: expression.kind === "term"
							? "This position takes a condition, and this reads a value that isn't a yes or no. You can compare it with something, such as = 'yes', write boolean(...) around a question to mean it was answered at all (a number answered 0 counts as not), or read a Hidden Value calculated as a condition."
							: "This position takes a condition. Compare this value with something.",
			});
	}
	return { type, errors };
}
function inferAt(
	expression: Expression,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position?: RecordPosition,
	copiedInto?: "int" | "decimal",
): NodeType | undefined {
	const outcome = infer(expression, ctx, position, false, copiedInto);
	for (const error of outcome.errors)
		errors.push({ ...error, path: [...path, ...error.path] });
	childTypes.get(errors)?.set(pathKey(path), outcome.type);
	return outcome.type;
}
/** An operand of a condition's operator: a value, or, where the condition
 * tests each device case row, part of that row's test (`case-node-test`). */
type OperandPosition = "value" | "case-node-test";
function inferScalar(
	expression: Expression,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position: OperandPosition = "value",
): ScalarType | undefined {
	return scalarDataType(inferAt(expression, ctx, errors, path, position)?.data);
}
function inferOperand(
	operand: Expression | Term,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position: OperandPosition = "value",
): ScalarType | undefined {
	return isExpression(operand)
		? inferScalar(operand, ctx, errors, path, position)
		: scalarDataType(inferTerm(operand, ctx, errors, path)?.data);
}
function inferCondition(
	expression: Expression,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
): void {
	inferAt(expression, ctx, errors, path, "condition");
}

/** EvaluationContext.expandReferenceAccumulator unpacks each filter.
 * A Boolean tests the node and a Double selects a position. Text,
 * including a literal boolean printed as text, never selects a node. */
function inferRestoredNodeTest(
	test: Expression,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	target: "case" | "property",
): NodeType | undefined {
	const before = errors.length;
	const type = inferAt(test, ctx, errors, path);
	if (!type) return;
	const check = (
		output: Expression,
		at: CheckPath,
		onPossibleBlank?: () => void,
	) => {
		// XpathCoalesceFunc always skips empty text before the last value.
		if (
			onPossibleBlank &&
			(fixedChoiceText(output) === "" ||
				(output.kind === "term" &&
					output.term.kind === "literal" &&
					output.term.value === null))
		) {
			onPossibleBlank();
			return;
		}
		// A Search check reads each branch as a value in this same scope.
		// Reuse that exact reading from the current walk. The first branch's
		// data type can agree with a later one whose held class differs.
		const result = output === test ? type : infer(output, ctx, "value").type;
		// Core keeps false and zero. A numeric conversion can still return
		// NaN, and a node holding a Boolean can be absent.
		if (
			onPossibleBlank &&
			result?.held !== "boolean" &&
			output.kind !== "count" &&
			!(
				output.kind === "call" && FUNCTION_REGISTRY.get(output.fn)?.finiteNumber
			) &&
			!clockAnswerAlwaysPresent(output)
		)
			onPossibleBlank();
		if (
			!result ||
			result.held === "boolean" ||
			result.held === "number" ||
			holdsOneYesNo(result)
		)
			return;
		errors.push({
			...refusal(
				"expected-value",
				target === "case"
					? "Use a condition or a numeric position to select these restored cases."
					: "A filter on a restored value needs a condition or a numeric position.",
			),
			path: at,
		});
	};
	if ("profile" in ctx && isSearchPromptConstraint(ctx.slot.slot)) {
		if (errors.length === before) visitOutputs(test, path, check, "selected");
	} else check(test, path);
	return type;
}

/** Core's logical operators and if() convert scalar operands to booleans.
 * QueryPrompt casts the final result directly. As in a device row test,
 * a nested operand can retain its original scalar type. */
function testPosition(
	expression: Expression,
	ctx: TypingContext,
	position: RecordPosition | undefined,
	coerces = true,
): RecordPosition {
	if (position === "case-node-test") return position;
	if (coerces && "profile" in ctx && isSearchPromptConstraint(ctx.slot.slot))
		return "case-node-test";
	return coerces &&
		"profile" in ctx &&
		readsCurrentSearchAnswers(ctx.slot.slot) &&
		expression.kind === "count" &&
		!isRelationPath(expression.via)
		? "value"
		: "condition";
}

/**
 * How a node consumes a child's value. Core unpacks every value it reads as
 * one (`FunctionUtils.unpack`, `toNumeric`, `toString`, `toBoolean`, `toDate`),
 * which throws on more than one node (`XPathNodeset.java::unpack`). A few
 * positions read a node-set whole (`many`), a few return their argument for
 * the caller to unpack (`pass`), and `datetime-coerce` and `date-add` keep a
 * date and time's clock, or its loss (`inherit`).
 */
type ChildUse = "scalar" | "many" | "pass" | "inherit";
function childUse(
	parent: Expression,
	child: ExpressionChild,
	spec: FunctionSpec | undefined,
	jointlyAdmitted: boolean,
): ChildUse {
	const role = child.role;
	switch (parent.kind) {
		case "if":
			return role.kind === "operand" &&
				(role.slot === "then" || role.slot === "else")
				? "pass"
				: "scalar";
		case "switch":
			return (role.kind === "switch-case" && role.slot === "then") ||
				(role.kind === "operand" && role.slot === "fallback")
				? "pass"
				: "scalar";
		case "coalesce":
			// XpathCoalesceFunc.evalBody unpacks every argument but the last.
			return role.kind === "item" && role.index === parent.values.length - 1
				? "pass"
				: "scalar";
		case "concat":
			// XPathConcatFunc: one node-set argument is joined whole.
			return parent.parts.length === 1 ? "many" : "scalar";
		case "call": {
			if (role.kind !== "item") return "scalar";
			const argumentCount = parent.args.length;
			if (
				spec?.manyArguments?.(argumentCount).has(role.index) === true &&
				(spec.manyArgumentsJointly !== true || jointlyAdmitted)
			)
				return "many";
			return spec?.passThrough?.(argumentCount).has(role.index) === true
				? "pass"
				: "scalar";
		}
		// A count's node-set, a query's rows and every row predicate's own
		// content are read whole; a value list flattens its items.
		case "count":
		case "exists":
		case "missing":
		case "table-lookup":
		case "cases":
		case "table-rows":
		case "worker-groups":
		case "locations":
		case "filtered-nodes":
		case "project":
		case "value-list":
			return "many";
		case "datetime-coerce":
			return "inherit";
		case "date-add":
			return role.kind === "operand" && role.slot === "date"
				? "inherit"
				: "scalar";
		default:
			return "scalar";
	}
}
function manyValuesError(
	source: StructuralSource,
	path: CheckPath,
	ctx: TypingContext,
): CheckError {
	const repeat =
		source.reason === "repeat" && "form" in ctx
			? ctx.form?.fields.get(source.repeat)?.id
			: undefined;
	return {
		path,
		code: "many-values",
		reason: source.reason,
		several: source,
		message:
			source.reason === "repeat"
				? `This reads an answer from every entry of the repeat "${repeat ?? "repeat"}" where it needs one value. You can count or join the entries, or read just one of them.`
				: source.reason === "lookup-counts"
					? "This reads every lookup count where it needs one value. You can count the results or choose a position."
					: source.reason === "case-transaction-nodes"
						? "This path reaches several parts of the form's case changes where it needs one value. You can count them or use a position to pick one."
						: "This reads every case chosen in its menu where it needs one value. You can count or join them.",
	};
}
/** Apply the consumption rule to a node's recorded children: refuse a
 * structurally several-valued child in a position that reads one value, and
 * carry the several mark and a lost clock through the positions that keep them. */
function settle(
	expression: Expression,
	ctx: TypingContext,
	errors: CheckError[],
	result: NodeType | undefined,
): NodeType | undefined {
	if (expression.kind === "term") return result;
	const recorded = childTypes.get(errors);
	if (recorded === undefined || recorded.size === 0) return result;
	const children = expressionChildren(expression).flatMap((child) =>
		child.kind === "expression"
			? [{ child, type: recorded.get(pathKey(child.path)) }]
			: [],
	);
	const spec =
		expression.kind === "call"
			? FUNCTION_REGISTRY.get(expression.fn)
			: undefined;
	const jointlyAdmitted =
		spec?.manyArgumentsJointly === true &&
		expression.kind === "call" &&
		[...(spec.manyArguments?.(expression.args.length) ?? [])].every(
			(index) =>
				typeof recorded.get(pathKey(["call", "args", index]))?.data ===
				"object",
		);
	let several: StructuralSource | undefined;
	let clockLost = false;
	for (const { child, type } of children) {
		if (type === undefined) continue;
		const use = childUse(expression, child, spec, jointlyAdmitted);
		// XpathCoalesceFunc.evalBody returns the first non-empty argument, and an
		// unpacked argument is the value it held: its lost clock carries through
		// even where the argument is read as one value.
		if (use === "pass" || use === "inherit" || expression.kind === "coalesce")
			clockLost ||= type.clockLost === true;
		if (use === "pass") {
			several ??= type.several;
			continue;
		}
		// A saved form may explicitly unpack a filtered case value. Its
		// predicates determine how many leaves Core supplies at run time.
		const filteredCaseString =
			"profile" in ctx &&
			ctx.profile.scope === "submission" &&
			expression.kind === "call" &&
			expression.fn === "string" &&
			submissionCaseLeafOperand(expression)?.filters !== undefined;
		if (use !== "many" && type.several !== undefined && !filteredCaseString)
			errors.push(manyValuesError(type.several, child.path, ctx));
	}
	if (result === undefined)
		return several === undefined
			? clockLost
				? // A pass-through call keeps the lost clock of the value it returns.
					{ data: ANY_TYPE, held: "date", clockLost: true }
				: undefined
			: {
					data: { nodes: ANY_TYPE, cardinality: "many", structural: true },
					held: { nodes: "string" },
					several,
				};
	// A branch's own marks never pass through a position that reads one value.
	const data =
		several === undefined &&
		typeof result.data === "object" &&
		result.data.structural === true
			? {
					nodes: result.data.nodes,
					cardinality: result.data.cardinality,
					...(result.data.container === true
						? { container: true as const }
						: {}),
				}
			: result.data;
	return {
		data,
		held: result.held,
		...(result.mixedColumnOutput && { mixedColumnOutput: true as const }),
		...(result.caseIdOf === undefined ? {} : { caseIdOf: result.caseIdOf }),
		...(result.indexOwner === undefined
			? {}
			: { indexOwner: result.indexOwner }),
		...(clockLost ? { clockLost: true as const } : {}),
		...(several === undefined ? {} : { several }),
		...(result.dayText === undefined ? {} : { dayText: result.dayText }),
	};
}

export function typeOf(
	expression: Expression,
	ctx: ExpressionContext,
): NodeType | undefined;
export function typeOf(
	expression: Expression,
	ctx: RecordQueryContext,
): Pick<NodeType, "data" | "caseIdOf"> | undefined;
export function typeOf(
	expression: Expression,
	ctx: TypingContext,
): NodeType | Pick<NodeType, "data" | "caseIdOf"> | undefined;
export function typeOf(
	expression: Expression,
	ctx: TypingContext,
): NodeType | Pick<NodeType, "data" | "caseIdOf"> | undefined {
	// A printer asking for an operand's held class needs the same
	// device row test or column result position as the gate. Other
	// slots impose no root expectation when asking only for a type.
	const position =
		"kind" in ctx ? ctx.operandPosition : wholeExpressionPosition(ctx);
	const type = infer(
		expression,
		ctx,
		position === "case-node-test" || position === "column-output"
			? position
			: undefined,
		true,
	).type;
	return type === undefined || !("kind" in ctx)
		? type
		: {
				data: type.data,
				...(type.caseIdOf === undefined ? {} : { caseIdOf: type.caseIdOf }),
			};
}
/** Follow the values a calculation can return. Reading a case in a condition
 * or an arithmetic operand does not copy that case value to the destination. */
function visitCalculatedOutputs(
	expression: Expression,
	calculation: (id: Uuid) => Expression | undefined,
	visit: (output: Expression) => void,
) {
	// The same calculation can supply many branches. Inspect it once,
	// retaining a cycle's unresolved read as an output.
	const visiting = new Set<Uuid>();
	const done = new Set<Uuid>();
	const frame = (value: Expression, field?: Uuid) => {
		const outputs: Expression[] = [];
		visitAssignmentOutputs(value, [], (output) => outputs.push(output));
		return { field, outputs: outputs.reverse() };
	};
	const stack = [frame(expression)];
	while (stack.length) {
		const current = stack[stack.length - 1];
		const output = current.outputs.pop();
		if (!output) {
			stack.pop();
			if (current.field !== undefined) {
				visiting.delete(current.field);
				done.add(current.field);
			}
			continue;
		}
		if (
			output.kind === "term" &&
			output.term.kind === "field" &&
			!output.term.role &&
			!output.term.filters
		) {
			const id = output.term.uuid;
			if (done.has(id)) continue;
			const nested = calculation(id);
			if (nested && !visiting.has(id)) {
				visiting.add(id);
				stack.push(frame(nested, id));
				continue;
			}
		}
		visit(output);
	}
}

export function hasCaseCopyOutput(
	expression: Expression,
	calculation: (id: Uuid) => Expression | undefined,
	acceptsFresh?: (output: Expression) => boolean,
): boolean {
	let copied = false;
	let compatible = true;
	visitCalculatedOutputs(expression, calculation, (output) => {
		if (copiesCaseProperty(output)) copied = true;
		else if (acceptsFresh && !acceptsFresh(output)) compatible = false;
	});
	return copied && compatible;
}

function hiddenCalculation(
	ctx: TypingContext,
	id: Uuid,
): Expression | undefined {
	if ("kind" in ctx && ctx.kind === "record-query")
		return ctx.bindings.calculationOf?.(id);
	if (
		!("form" in ctx) ||
		!ctx.form ||
		ctx.form.fields.get(id)?.hiddenValueSource !== "calculate"
	)
		return;
	return ctx.form.expressionAt({
		entity: "field",
		uuid: id,
		slot: "calculate",
	});
}

export function copiedNumericOutput(
	output: Expression,
	ctx: TypingContext,
	destination: "int" | "decimal",
) {
	if (copiesCaseProperty(output)) return true;
	if (output.kind !== "term" || output.term.kind !== "field") return false;
	return hasCaseCopyOutput(
		output,
		(id) => hiddenCalculation(ctx, id),
		(fresh) => {
			const type = scalarDataType(typeOf(fresh, ctx)?.data);
			return (
				type === "int" || (destination === "decimal" && type === "decimal")
			);
		},
	);
}

export function numericCopyDestination(
	expression: Expression,
	ctx: TypingContext,
	destination?: CasePropertyDataType,
) {
	if (destination !== undefined)
		return destination === "int" || destination === "decimal"
			? destination
			: undefined;
	let copied = false,
		other = false,
		integer = false,
		decimal = false;
	visitCalculatedOutputs(
		expression,
		(id) => hiddenCalculation(ctx, id),
		(output) => {
			if (copiesCaseProperty(output)) {
				copied = true;
				return;
			}
			const data = scalarDataType(typeOf(output, ctx)?.data);
			if (data === "int") integer = true;
			else if (data === "decimal") decimal = true;
			else other = true;
		},
	);
	if (copied && !other)
		return decimal ? "decimal" : integer ? "int" : undefined;
}

/** The native value class used by an untyped case-write leaf. */
export function heldTypeOf(
	expression: Expression,
	ctx: RecordQueryContext,
): NodeType["held"] | undefined {
	return infer(expression, ctx, ctx.operandPosition, true).type?.held;
}

/** A case list tests each row with the filter's native value. A calculated
 * column's template instead asks Core for the text of its chosen value. */
export function wholeExpressionPosition(
	ctx: ExpressionContext,
): RecordPosition {
	if (ctx.slot.slot === "case_list_column_expression") return "column-output";
	return ctx.slot.slot === "case_list_filter" && !ctx.profile.targets.has("CS")
		? "case-node-test"
		: ctx.profile.expectation.kind === "condition"
			? "condition"
			: "value";
}

/** These operators ask Core for the text of each argument. A column can
 * print a different scalar in each branch of such an argument. */
function printedParts(
	expression: Expression,
): readonly Expression[] | undefined {
	if (expression.kind === "concat") return expression.parts;
	if (
		expression.kind === "call" &&
		expression.fn === "string" &&
		expression.args.length === 1
	)
		return expression.args;
}

/** Core converts the selected scalar at these sites. This does not make a
 * guard, a sort key or a whole-number quotient a displayed value. */
export function convertsColumnOperands(expression: Expression): boolean {
	return (
		printedParts(expression) !== undefined ||
		(expression.kind === "call" &&
			CASE_DATUM_NUMERIC_CALLS.has(expression.fn) &&
			searchResultCollectionArgument(expression) === undefined) ||
		(expression.kind === "arith" && expression.op !== "quotient") ||
		expression.kind === "negate" ||
		expression.kind === "double"
	);
}

type OutputPaths = Map<CheckPath[number], OutputPaths>;
type OutputUse = "returned" | "printed";

/** Only the expression determines its result paths. Index every prefix
 * once across inference passes. An `if` disagreement sits at ["if"], above
 * its results, while a disagreement in an operand sits below a result.
 * A conversion can also sit in a guard. Mark only paths from its operand
 * down to the selected results, never the enclosing comparison or guard.
 * Use paths rather than expression identity: an operand and a result
 * can share the same subtree. */
const outputPathIndex = partAnswerBy(
	"expression result paths",
	(use: OutputUse) => use,
	(expression: Expression, use: OutputUse) => {
		const root: OutputPaths = new Map();
		const end: OutputPaths = new Map();
		const results = new Set<OutputPaths>();
		const collect = (path: CheckPath, start: number) => {
			let node = root;
			if (start === 0) results.add(node);
			for (const [index, step] of path.entries()) {
				let next: OutputPaths | undefined = node.get(step);
				if (next === undefined) {
					next =
						use === "returned" && index + 1 === path.length ? end : new Map();
					node.set(step, next);
				}
				node = next;
				if (index + 1 >= start) results.add(node);
			}
		};
		visitAssignmentOutputs(expression, [], (_, path) => collect(path, 0));
		if (use === "printed")
			walkExpressionNodes(expression, (output, path) => {
				if (!convertsColumnOperands(output)) return;
				for (const child of expressionChildren(output, path))
					if (child.kind === "expression")
						visitAssignmentOutputs(child.value, child.path, (_, at) =>
							collect(at, child.path.length),
						);
			});
		return {
			includes(path: CheckPath) {
				let node: OutputPaths | undefined = root;
				for (const step of path) node = node?.get(step);
				return node !== undefined && results.has(node);
			},
		};
	},
	{ heldWhileDeriving: true },
);

export function resultPathIndex(expression: Expression) {
	return outputPathIndex(expression, "returned");
}

/** A displayed choice gives no type to a sibling, even inside printed text. */
export function columnOutputPathIndex(expression: Expression) {
	return outputPathIndex(expression, "printed");
}

/** The answers a case change can return must each fit the destination
 * (assignmentErrors). They need not be comparable with one another. Keep
 * every other error, including a disagreement in a test or operand and a
 * conversion that loses the clock on a device. */
export function caseAssignmentErrors(
	expression: Expression,
	errors: readonly CheckError[],
): readonly CheckError[] {
	if (!errors.some(({ reason }) => reason === "branch-comparison"))
		return errors;
	const outputs = resultPathIndex(expression);
	return errors.filter(
		(error) =>
			error.reason !== "branch-comparison" || !outputs.includes(error.path),
	);
}

/** Use the same result rule when compiling a column or its sort key without
 * the authoring slot. A normal text result needs no special projection. */
export function hasMixedColumnOutput(
	expression: Expression,
	ctx: RecordQueryContext,
): boolean {
	return (
		infer(expression, ctx, "column-output", true).type?.mixedColumnOutput ===
		true
	);
}

/** QueryPrompt and the query builder evaluate only the selected branch.
 * A menu can retain an old source in a disabled branch, but changing the
 * guard must never make a worker reach that source. Only fixed truth can
 * rule out an operand. A field that happens to be empty today cannot. */
const readsUnavailableAnswers = partAnswer(
	"reachable unavailable Search answers",
	(root: Expression): boolean => {
		// Carry fixed truth up once with the result, even for nested logical
		// operands. Disabled aliases are retained on the document, never used.
		type Result = "missing" | boolean | undefined;
		function readsMissing(node: Expression | Term): boolean {
			if (node.kind === "search-field-nodes")
				return node.unavailable !== undefined;
			return expressionChildren(node).some((child) =>
				child.kind === "expression"
					? visit(child.value) === "missing"
					: child.kind === "term" && readsMissing(child.value),
			);
		}
		function visit(node: Expression): Result {
			if (node.kind === "not") {
				const value = visit(node.clause);
				return typeof value === "boolean" ? !value : value;
			}
			if (node.kind === "if") {
				const guard = visit(node.cond);
				if (guard === "missing") return guard;
				if (guard !== undefined) return visit(guard ? node.then : node.else);
				const yes = visit(node.then);
				const no = visit(node.else);
				return yes === "missing" || no === "missing"
					? "missing"
					: yes === no
						? yes
						: undefined;
			}
			if (node.kind === "and" || node.kind === "or") {
				let outcome: boolean | undefined = node.kind === "and";
				for (const clause of node.clauses) {
					const value = visit(clause);
					if (value === "missing" || value === (node.kind === "or"))
						return value;
					if (value === undefined) outcome = undefined;
				}
				return outcome;
			}
			if (node.kind === "call" && node.fn === "cond") {
				let contingent = false;
				for (let i = 0; i < node.args.length; i += 2) {
					const guard = visit(node.args[i]);
					if (guard === "missing") return guard;
					if (i + 1 === node.args.length) return contingent ? undefined : guard;
					if (guard === false) continue;
					const selected = visit(node.args[i + 1]);
					if (selected === "missing") return selected;
					if (guard === true) return contingent ? undefined : selected;
					contingent = true;
				}
				return;
			}
			if (readsMissing(node)) return "missing";
			// A literal boolean prints as nonempty text. The boolean functions
			// themselves have separate match-all and match-none nodes.
			if (node.kind === "term" && node.term.kind === "literal") {
				if (typeof node.term.value === "boolean") return true;
				if (node.term.value === null) return false;
			}
			return calculationTruth(node);
		}
		return visit(root) === "missing";
	},
);

export function checkExpression(
	expression: Expression,
	ctx: ExpressionContext,
): CheckOutcome {
	const expectation = ctx.profile.expectation;
	const numericDestination =
		ctx.slot.slot === "case_operation_write_value" &&
		expectation.kind === "assignment"
			? numericCopyDestination(
					expression,
					ctx,
					expectation.destinations.find(
						(type) => type === "int" || type === "decimal",
					) ?? expectation.destinations[0],
				)
			: undefined;
	const outcome = infer(
		expression,
		ctx,
		wholeExpressionPosition(ctx),
		true,
		numericDestination || undefined,
	);
	const caseAssignment =
		ctx.slot.slot === "case_operation_write_value" &&
		expectation.kind === "assignment" &&
		(expectation.submittedText || expectation.destinations.length > 0);
	const needsCompanion =
		ctx.profile.caseListLookupCounts &&
		ctx.platforms.includes("web-apps") &&
		orderedCompanionResultUse(expression) === "requires-result";
	const companionRefusal = needsCompanion
		? expressionPlatformRefusal("case-list-lookup-count", ctx.platforms)
		: undefined;
	const errors = [
		...(caseAssignment
			? caseAssignmentErrors(expression, outcome.errors)
			: outcome.errors),
		...(companionRefusal === undefined ? [] : [companionRefusal]),
		...searchRuntimeFindings(expression, ctx),
		...csqlFindings(expression, ctx),
	];
	const slot = ctx.slot;
	if (
		readsCurrentSearchAnswers(slot.slot) &&
		readsUnavailableAnswers(expression)
	)
		errors.unshift(
			refusal(
				"search-answer-unavailable",
				"This rule needs answers from a Search that hasn't run on every route to this screen. You can use an answer from this Search instead.",
				"unavailable-search-instance",
			),
		);
	if (
		errors.length === 0 &&
		listChildCountSlot(slot.slot) &&
		!priorCaseChildren(expression)
	)
		errors.push(
			refusal(
				"arm-unavailable",
				"The number of values on this case can change when a branch reads a missing property. You can use count(*) before that branch or choose a specific property.",
				"count-after-conditional-read",
			),
		);
	if (isQueriedChoiceSlot(slot.slot)) {
		const selectingRows = slot.slot === "choice_rows";
		if (outcome.type && typeof outcome.type.data !== "object") {
			errors.push(
				refusal(
					"incompatible-values",
					selectingRows
						? "Choose a collection of records, table rows, places or worker groups for these choices."
						: "Choose a path to the value on each row.",
					"choice-path-required",
				),
			);
		}
	}
	if (
		slot.slot === "case_list_filter" ||
		slot.slot === "case_list_column_expression"
	) {
		const projections = new Set<string>();
		const consumed = new Set<string>();
		const resultColumn =
			slot.slot === "case_list_column_expression" &&
			slot.member.branch === "search-result";
		walkExpression(expression, {
			visitExpression(node, path) {
				if (resultColumn) {
					if (
						node.kind === "count" &&
						!isRelationPath(node.via) &&
						searchResultPropertyRows(node.via)
					)
						consumed.add(JSON.stringify([...path, "count", "via"]));
					const argument = searchResultCollectionArgument(node);
					if (argument)
						consumed.add(
							JSON.stringify([...path, "call", "args", argument.index]),
						);
				}
				if (
					slot.slot === "case_list_column_expression" &&
					node.kind === "call"
				) {
					for (const index of caseSequenceArgumentIndexes(
						node.fn,
						node.args.length,
					))
						if (caseSequencePropertyRows(node.args[index]))
							consumed.add(JSON.stringify([...path, "call", "args", index]));
				}
				const resultProjection = resultColumn && searchResultPropertyRows(node);
				const deviceProjection =
					slot.slot === "case_list_column_expression" &&
					caseSequencePropertyRows(node);
				const many =
					(resultProjection && !singleSearchResultProperty(node)) ||
					(node.kind === "project" &&
						deviceProjection &&
						!resultProjection &&
						!restoredPropertyById(node) &&
						!chosenCaseProject(node, ctx));
				if (many && !consumed.has(JSON.stringify(path))) {
					errors.push({
						...refusal(
							"arm-unavailable",
							"Use a function that reads several returned values, or choose one case by ID or position.",
							"search-result-scalar",
						),
						path,
					});
				}
				if (
					node.kind === "project" &&
					(restoredPropertyById(node) ||
						chosenCaseProject(node, ctx) ||
						resultProjection ||
						(deviceProjection && consumed.has(JSON.stringify(path))))
				)
					projections.add(JSON.stringify([...path, "project", "of"]));
				// A projection already refused is the one finding for it: the
				// rows it reads are no second refusal.
				const refusedProjection =
					path.at(-2) === "project" &&
					path.at(-1) === "of" &&
					errors.some(
						(error) =>
							error.code === "arm-unavailable" &&
							JSON.stringify(error.path) === JSON.stringify(path.slice(0, -2)),
					);
				if (
					((node.kind === "cases" &&
						node.source === "search-results" &&
						slot.slot === "case_list_column_expression" &&
						slot.member.branch === "search-result") ||
						isRestoredCaseCountSource(node)) &&
					!(path.at(-2) === "count" && path.at(-1) === "via") &&
					!projections.has(JSON.stringify(path)) &&
					!refusedProjection
				)
					errors.push({
						...refusal(
							"arm-unavailable",
							"Use count to read the number of restored cases here, or read a property of one case by its ID.",
							"device-list-restored-rows",
						),
						path,
					});
			},
		});
	}

	if (
		slot.slot === "case_list_column_expression" ||
		slot.slot === "case_list_sort_expression"
	)
		walkExpression(expression, {
			visitExpression(node, path) {
				if (
					node.kind === "table-rows" &&
					(path.at(-2) !== "count" || path.at(-1) !== "via")
				)
					errors.push({
						...refusal(
							"arm-unavailable",
							"Use count to read how many rows the worker has from this data table.",
							"table-rows-count-only",
						),
						path,
					});
			},
		});

	if (slot.entity === "module" && slot.slot === "case_detail_tab_rows") {
		const row = expressionRowScope(expression, ctx);
		if (
			!["cases", "table-rows", "locations"].includes(expression.kind) ||
			!row ||
			(row.kind === "case" && !row.caseType)
		)
			errors.push(
				refusal(
					"incompatible-values",
					"Choose an ordered collection of cases of one type, rows of a data table, or places for this detail tab.",
					"unresolved-detail-tab-rows",
				),
			);
	}
	if (
		slot.entity === "form" &&
		slot.slot === "form_link_datum_xpath" &&
		!ctx.targetSupplies?.refs.some(
			(supply) => datumRefKey(supply.ref) === datumRefKey(slot.member.datum),
		)
	)
		errors.push(
			refusal(
				"datum-not-supplied",
				"The destination no longer asks for this selected record.",
				"target-not-requested",
			),
		);
	if (expectation.kind === "value" && expectation.type !== undefined) {
		const data = scalarDataType(outcome.type?.data);
		// A case property is a saved lexical value. The opening assignment
		// casts that particular value when the typed question opens.
		const castsCaseText =
			ctx.slot.entity === "field" &&
			ctx.slot.slot === "default_value" &&
			data === "text" &&
			expression.kind === "term" &&
			expression.term.kind === "form-case" &&
			CASTING_PROPERTY_TYPES.has(expectation.type as CasePropertyDataType);
		// Query Manager converts the evaluated starting value to text before
		// the widget reads it. This also applies to a derived number or date.
		const formatsSearchStartingValue =
			ctx.slot.entity === "module" &&
			(ctx.slot.slot === "search_input_default" ||
				ctx.slot.slot === "search_input_hidden_value") &&
			expectation.type === "text";
		if (
			data !== undefined &&
			!castsCaseText &&
			!formatsSearchStartingValue &&
			!typesCompatible(data, expectation.type)
		)
			errors.push({
				path: [],
				code: "expected-value",
				message: `Expression resolves to '${describe(data)}', which is not compatible with expected '${expectation.type}'.`,
			});
	}
	if (
		outcome.type?.several !== undefined &&
		!(expectation.kind === "value" && expectation.many === true)
	)
		errors.push(manyValuesError(outcome.type.several, [], ctx));
	if (expectation.kind === "assignment")
		assignmentErrors(
			expression,
			ctx,
			expectation.destinations,
			errors,
			expectation.identifierText === true,
			expectation.textBesideNumber === true,
		);
	const capture = captureAnswerRefusal(expression, ctx);
	if (capture !== undefined) errors.push(capture);
	if (expectation.kind === "repeat-count") {
		const refused = repeatCountRefusal(expression, outcome, ctx);
		if (refused !== undefined) errors.push(refused);
	}
	if (ctx.slot.entity === "field" && ctx.slot.slot === "default_value") {
		checkChoiceDefault(expression, ctx, errors);
		const startingFile = captureDefaultRefusal(expression, ctx);
		if (startingFile !== undefined) errors.push(startingFile);
	}
	// A runtime comparison may be checked while inferring a device value and
	// again while checking what the containing Search sends. Report one finding
	// for the same diagnostic at the same expression path.
	const unique = new Map(
		errors.map((error) => [
			JSON.stringify([error.path, error.code, error.reason, error.message]),
			error,
		]),
	);
	return { type: outcome.type, errors: [...unique.values()] };
}

/** The whole numbers Core's `IntegerData.cast` (`Integer.parseInt`) reads that
 * Nova admits as a choice value a count reads: ASCII digits with an optional
 * sign, inside Java's `int` range. A literal choice value, not XPath. */
const WHOLE_CHOICE_VALUE = /^[+-]?[0-9]+$/;
export function isWholeChoiceValue(value: string): boolean {
	if (!WHOLE_CHOICE_VALUE.test(value)) return false;
	const number = Number(value);
	return number >= -2147483648 && number <= 2147483647;
}

/** What a count that isn't whole can be, in a person's words. */
export function repeatCountTypeWords(type: ScalarType | undefined): string {
	switch (type) {
		case "decimal":
			return "a decimal number";
		case "text":
			return "text";
		case "multi_select":
			return "a list of choices";
		case "date":
			return "a date";
		case "datetime":
			return "a date and time";
		case "time":
			return "a time";
		case "boolean":
			return "true or false";
		case "geopoint":
			return "a location";
		case "_any":
			return "any kind of value";
		default:
			return "a value that isn't a whole number";
	}
}

/** A repeat's count is a whole number: Core reads it as
 * `IntegerData().cast(count.uncast())` (`FormEntryModel.createModelForGroup`,
 * `FormDef.canCreateRepeat`), and anything `Integer.parseInt` cannot read stops
 * the form. An `int` result is whole; so is a read of a single select whose
 * inline choices are each whole-number text, in any spelling. */
function repeatCountRefusal(
	expression: Expression,
	outcome: CheckOutcome,
	ctx: ExpressionContext,
): CheckError | undefined {
	const data = scalarDataType(outcome.type?.data);
	if (data === "int") return undefined;
	if (outcome.type === undefined && outcome.errors.length > 0) return undefined;
	const term = expression.kind === "term" ? expression.term : undefined;
	const select =
		term?.kind === "field" &&
		term.filters === undefined &&
		term.role === undefined
			? ctx.form?.fields.get(term.uuid)
			: undefined;
	if (select?.kind === "single_select" && select.choices !== undefined) {
		const choices = select.choices;
		if (choices.kind !== "inline")
			return {
				path: [],
				code: "expected-value",
				reason: "count-choices-unknown",
				message: `This count reads "${select.id}", whose choices come from ${choices.kind === "lookup" ? "a data table" : "the worker's cases"}, so Nova can't tell that each one is a whole number. You can wrap the count in int(...) to keep its whole part.`,
				repeatCount: {
					select: select.uuid,
					selectId: select.id,
					source: choices.kind === "lookup" ? "lookup" : "cases",
				},
			};
		const notWhole = choices.options.find(
			(option) => !isWholeChoiceValue(option.value),
		);
		if (notWhole === undefined) return undefined;
		return {
			path: [],
			code: "expected-value",
			reason: "count-choice-not-whole",
			message: `This count reads "${select.id}", and its choice "${notWhole.value}" isn't a whole number, so CommCare would stop the form when a worker picks it. You can give that choice a whole-number value, or wrap the count in int(...).`,
			repeatCount: {
				select: select.uuid,
				selectId: select.id,
				value: notWhole.value,
			},
		};
	}
	return {
		path: [],
		code: "expected-value",
		reason: "whole-number-count",
		message: `This count can be ${repeatCountTypeWords(data)}, and a repeat needs a whole number of rows. CommCare stops the form at a count that isn't whole. You can wrap the count in int(...) to keep its whole part.`,
		repeatCount: data === undefined ? {} : { type: data },
	};
}

/** Internal writer inference has no authored profile. It still needs the
 * record walk's errors so an invalid operation contributes no type opinion. */
export function inferRecordQuery(
	expression: Expression,
	ctx: RecordQueryContext,
	position: RecordPosition = ctx.operandPosition ?? "value",
	copiedInto?: "int" | "decimal",
): CheckOutcome {
	return infer(expression, ctx, position, false, copiedInto);
}

function refusal(
	code: CheckErrorCode,
	message: string,
	reason?: string,
): CheckError {
	return {
		path: [],
		code,
		message,
		...(reason === undefined ? {} : { reason }),
	};
}
/**
 * A record condition that reads one form answer as CommCare reads it alone:
 * `boolean(...)` of a question, true wherever the answer is not empty
 * (`FunctionUtils.toBoolean`), the condition a CommCare HQ case action holds
 * as `boolean_true` over an answer that is no yes or no
 * (`xform.py::XForm.action_relevance` prints the question's path, which
 * `XPathConditional.eval` reads through `toBoolean`). The one call a record
 * rule admits, as a condition alone.
 */
function effectiveBooleanOfAnswer(
	expression: Expression,
	position: RecordPosition | undefined,
): boolean {
	return (
		expression.kind === "call" &&
		expression.fn === "boolean" &&
		position === "condition" &&
		expression.args.length === 1 &&
		expression.args[0]?.kind === "term" &&
		expression.args[0].term.kind === "field"
	);
}

/** The facts of the place a call stands that its admission cell reads
 * (`vocabulary/cells.ts`). */
function callFacts(
	expression: Extract<Expression, { kind: "call" }>,
	ctx: ExpressionContext,
	position: RecordPosition | undefined,
): CallFacts {
	return {
		ruleSet: ctx.ruleSet,
		nodeTest: position === "case-node-test",
		serverSearch: ctx.profile.targets.has("CS"),
		serverOnly: serverOnlySearchSlot(ctx.profile),
		shape: effectiveBooleanOfAnswer(expression, position)
			? "answer-condition"
			: submissionCaseLeafOperand(expression) !== undefined
				? "case-leaf-text"
				: searchResultCollectionArgument(expression) !== undefined
					? "search-result-sequence"
					: undefined,
	};
}

/** Whether the row a `position()` call reads is in scope where it stands: a
 * form step test's entry, an entry of a repeat the rule sits in, a queried
 * choice list's candidate, a restored record or case row a Search prompt
 * reads, or the case row a device case list filter tests. Core's
 * one-argument form reads the first named node and fails if it is absent. */
function rowPositionInScope(
	expression: Extract<Expression, { kind: "call" }>,
	ctx: ExpressionContext,
): boolean {
	const profile = ctx.profile;
	if (
		profile.scope === "submission" &&
		ctx.inFormStepTest &&
		expression.args.length === 0
	)
		return true;
	if (profile.scope === "submission" && ctx.sourceNode?.kind === "field") {
		const repeat = formPositionField(expression)?.uuid;
		const source = ctx.sourceNode.uuid;
		if (
			repeat !== undefined &&
			ctx.form?.fields.get(repeat)?.kind === "repeat" &&
			(repeat === source ||
				ctx.form.fields.get(source)?.repeats.includes(repeat))
		)
			return true;
	}
	if (choiceCandidatePositionAvailable(ctx)) {
		const argument = expression.args[0];
		if (
			argument === undefined ||
			(expression.args.length === 1 &&
				argument.kind === "term" &&
				argument.term.kind === "field" &&
				argument.term.role === undefined &&
				argument.term.filters === undefined &&
				choiceQuestionPositionAvailable(ctx, argument.term.uuid))
		)
			return true;
	}
	if (
		readsCurrentSearchAnswers(ctx.slot.slot) &&
		ctx.projectedNode === "search-field"
	)
		return true;
	if (isSearchPromptDeviceExpression(ctx.slot.slot)) {
		const row = activeRowScope(ctx);
		if (
			ctx.projectedRestoredCase ||
			ctx.projectedNode === "session-context" ||
			row?.kind === "worker-group" ||
			row?.kind === "location" ||
			row?.kind === "table" ||
			(row?.kind === "case" && row.root === "casedb")
		)
			return true;
	}
	return expression.args.length === 0 && caseDatumPositionAvailable(ctx);
}

function expressionPlatformRefusal(
	feature: PlatformFeatureId,
	platforms: readonly Platform[],
): CheckError | undefined {
	const platform = unavailablePlatform(feature, platforms);
	return platform === undefined
		? undefined
		: {
				...refusal(
					"arm-unavailable",
					platformRefusalMessage({
						feature,
						platform,
						platforms,
						subject: "This expression",
					}),
					"platform-unavailable",
				),
				platform: { feature, platform },
			};
}

/** HQ reads a Search condition's property names itself. The device only
 * parses paths inside the values it supplies to the query. Those values
 * are checked again with runsOnDevice by searchRuntimeFindings. */
function leafPlatformRefusal(
	expression: Expression,
	ctx: ExpressionContext,
): CheckError | undefined {
	const feature = expressionLeafFeature(expression);
	if (
		feature === undefined ||
		(feature === "web-case-property-read" && onDeviceContext(ctx) === undefined)
	)
		return undefined;
	return expressionPlatformRefusal(feature, ctx.platforms);
}

function admission(
	expression: Expression,
	ctx: TypingContext,
	position?: RecordPosition,
	whole = false,
): CheckError | undefined {
	if (!("profile" in ctx)) return undefined;
	const profile = ctx.profile;
	if (
		"heldCoreComparison" in expression &&
		expression.heldCoreComparison &&
		!readingHoldsCoreComparison(expression, ctx)
	)
		return refusal(
			"arm-unavailable",
			"This comparison keeps the way CommCare reads the original values. You can edit it to compare the current values.",
			"held-core-comparison",
		);
	// Core's own numeric ordering is the form runtime's; a record slot has no
	// such ordering, so a reading never stores one there.
	if (
		"heldCoreOrdering" in expression &&
		expression.heldCoreOrdering &&
		ctx.ruleSet !== "form"
	)
		return refusal(
			"arm-unavailable",
			"This numeric comparison uses CommCare’s form runtime. Choose a form calculation or a rule in the form.",
			"held-core-ordering",
		);
	if (
		expression.kind === "worker-groups" &&
		expression.anyChildRow &&
		!isSearchChoiceSlot(ctx.slot.slot)
	)
		return refusal(
			"arm-unavailable",
			"The wildcard for worker groups is available in Search choices. You can use the worker’s group list here.",
			"group-wildcard-search-choice-only",
		);
	if (
		expression.kind === "cases" &&
		expression.currentSearchResultRow &&
		!(
			ctx.slot.slot === "case_list_column_expression" &&
			ctx.slot.member.branch === "search-result"
		)
	)
		return refusal(
			"arm-unavailable",
			"The displayed Search result is available in a Results column.",
			"search-result-row-context",
		);
	if (
		expression.kind === "cases" &&
		restoredCasePosition(expression) !== undefined &&
		!(expression.source === "casedb"
			? ctx.slot.slot === "case_search_filter" ||
				isSearchPromptDeviceExpression(ctx.slot.slot)
			: ctx.slot.slot === "case_list_column_expression" &&
				ctx.slot.member.branch === "search-result")
	)
		return refusal(
			"arm-unavailable",
			"Choose a restored record by position in a Search value, or a returned record in a Search result column.",
			"restored-case-position-search-only",
		);
	if (expression.kind === "call") {
		if (
			expression.fn === "device-datetime-default" &&
			!(
				held(
					callCell(
						expression.fn,
						ctx.slot.slot,
						callFacts(expression, ctx, position),
					),
				) &&
				whole &&
				ctx.form?.fields.get(ctx.slot.uuid)?.type === "datetime"
			)
		)
			return refusal(
				"arm-unavailable",
				"device-datetime-default() can supply the whole starting value of a Date and time answer.",
				"device-datetime-default",
			);
		const spec = FUNCTION_REGISTRY.get(expression.fn);
		const issue =
			spec === undefined
				? `Unknown function '${expression.fn}'.`
				: functionArityIssue(expression.fn, expression.args.length, spec);
		if (issue !== undefined)
			return refusal("arm-unavailable", issue, "function-arity");
	}

	if (expression.kind === "here" && !held(hereCell(ctx.slot.slot)))
		return refusal(
			"arm-unavailable",
			profile.formAnswers
				? "here() reads the worker's location, which CommCare offers only while a case list loads: in a calculated column, an order calculation, a column's mapping condition or a lookup's result. You can read a location question's answer instead."
				: "here() reads the worker's location, which CommCare offers only while a case list loads: in a calculated column, an order calculation, a column's mapping condition or a lookup's result. You can show it in a calculated column instead.",
			"here",
		);
	if (expression.kind === "case-list-lookup-count") {
		if (!profile.caseListSearchText)
			return refusal(
				"arm-unavailable",
				"You can read the companion lookup count in a form question.",
				"case-list-lookup-count-slot",
			);
		if (ctx.caseListLookupCountSource !== expression.module)
			return refusal(
				"arm-unavailable",
				"This form needs one case list that can supply the companion lookup count each time it opens.",
				"case-list-lookup-count-source",
			);
	}
	if (
		expression.kind === "case-list-lookup-counts" &&
		!companionResultSequenceInScope(ctx)
	)
		return refusal(
			"arm-unavailable",
			"You can read the companion lookup counts in a form, its opening values and links, or a case list lookup.",
			"case-list-lookup-count-slot",
		);
	if (expression.kind === "case-list-search-text") {
		const refused = caseListSearchTextAdmission(ctx);
		if (refused !== undefined) return refused;
	}
	if (
		expression.kind === "term" &&
		expression.term.kind === "session-context" &&
		expression.term.field === "window_width" &&
		!profile.windowWidth
	)
		return refusal(
			"arm-unavailable",
			"This expression reads the window width, which CommCare sends only while a menu or a list loads, so a form can't rely on it. You can use it in a display condition or a case list instead.",
			"window-width-in-form",
		);
	// Where the slot admits it, a leaf a declared platform lacks is refused
	// against the app's declaration (`lib/domain/platforms.ts`).
	const platformRefusal = leafPlatformRefusal(expression, ctx);
	if (platformRefusal !== undefined) return platformRefusal;
	if (
		expression.kind === "case-text" &&
		!ctx.caseTexts?.some((item) => item.uuid === expression.textUuid)
	)
		return refusal(
			"arm-unavailable",
			"Choose translated text that belongs to this calculated field.",
			"case-text",
		);
	if (expression.kind === "detail-language" && !profile.detailLanguage)
		return refusal(
			"arm-unavailable",
			"The Details language value is available in calculated case list and Details columns.",
			expression.kind,
		);
	if (expression.kind === "itext" || expression.kind === "choice-name") {
		const refused = formTextAdmission(expression, ctx);
		if (refused !== undefined) return refused;
	}
	if (
		expression.kind === "value-list" &&
		!(ctx.ruleSet === "record" && serverOnlySearchSlot(profile))
	)
		return refusal(
			"arm-unavailable",
			"A list of values works only in a Search field's condition, where CommCare's search compares a case value with each value of the list. To match any of several fixed values here, you can use in(value, 'a', 'b').",
			expression.kind,
		);
	if (
		ctx.ruleSet === "record" &&
		["itext", "choice-name", "selected-cases"].includes(expression.kind)
	)
		return refusal(
			"arm-unavailable",
			"This expression is not available in this setting.",
			expression.kind,
		);
	if (expression.kind === "selected-cases") {
		const refused = selectedCasesAdmission(expression, ctx);
		if (refused !== undefined) return refused;
	}
	// The form grammar has no spelling for record-only constructs.
	// Shared storage does not widen either authoring grammar. A record
	// slot's rows the device reads for a server Search take the device's
	// scope and stay record expressions, which the device's own rules judge
	// (`csqlFindings`).
	if (
		ctx.ruleSet === "form" &&
		!(ctx.runsOnDevice === true && profile.ruleSet === "record") &&
		([
			"date-add",
			"datetime-coerce",
			"switch",
			"in",
			"within-distance",
			"between",
			"when-input-present",
			"exists",
			"missing",
		].includes(expression.kind) ||
			(expression.kind === "arith" && expression.op === "quotient") ||
			(expression.kind === "count" && isRelationPath(expression.via)) ||
			(expression.kind === "match" && expression.mode !== "starts-with") ||
			(expression.kind === "multi-select-contains" &&
				(expression.quantifier !== "any" || expression.values.length !== 1)))
	)
		return refusal(
			"arm-unavailable",
			"This record expression has no form expression spelling.",
			expression.kind,
		);
	if (
		expression.kind === "locations" &&
		ctx.detailConditionFixtures &&
		!ctx.detailConditionFixtures.has("places")
	)
		return refusal(
			"arm-unavailable",
			"This tab’s condition needs places on every route that opens it. Show a place value on those screens or choose a condition based on the selected case.",
			"detail-condition-places-unavailable",
		);
	if (
		(expression.kind === "table-lookup" || expression.kind === "table-rows") &&
		ctx.detailConditionFixtures &&
		!ctx.detailConditionFixtures.has(expression.tableId)
	)
		return refusal(
			"arm-unavailable",
			"This tab’s condition reads a table the case screen does not load. Show a value from that table in Results or Details, or choose a condition based on the selected case.",
			"detail-condition-table-unavailable",
		);

	if (ctx.ruleSet === "record") {
		// A call stands where its cell holds it, within the scope the cell
		// still asks for.
		if (expression.kind === "call") {
			const cell = callCell(
				expression.fn,
				ctx.slot.slot,
				callFacts(expression, ctx, position),
			);
			if (
				cell.verdict === "held" &&
				(cell.within !== "row-position" ||
					rowPositionInScope(expression, ctx)) &&
				(cell.within !== "search-results" ||
					(ctx.slot.slot === "case_list_column_expression" &&
						ctx.slot.member.branch === "search-result" &&
						ctx.supplies.searchResults !== undefined))
			)
				return undefined;
			const listSite = slotSite(ctx.slot.slot);
			// HQ's case search registers no `sleep` in a shared filter.
			// The device alone reads the independent order calculation.
			if (
				(listSite === "detail-node-test" || listSite === "detail-order") &&
				functionRow(expression.fn)?.effect === "delay"
			)
				return refusal(
					"arm-unavailable",
					listSite === "detail-node-test" && profile.targets.has("CS")
						? `This menu's Search sends the list filter to CommCare HQ's case search, which has no ${expression.fn}(). You can remove it from this formula.`
						: `${expression.fn}() waits before it gives its value. Nova holds that in a case list only where it reads each listed case. You can remove it from this formula.`,
					expression.kind,
				);
			return refusal(
				"arm-unavailable",
				"This expression is not available in a record rule.",
				expression.kind,
			);
		}
		if (
			ctx.slot.entity === "module" &&
			ctx.slot.slot === "case_list_column_expression" &&
			ctx.slot.member.branch === "search-result" &&
			submittedAnswerOperand(expression) !== undefined
		)
			return undefined;
		if (
			profile.scope === "submission" &&
			(restoredPropertyById(expression) ||
				submissionCaseLeafOperand(expression) !== undefined)
		)
			return undefined;
		// The case chosen in an earlier menu, read through its id: the one query a record slot evaluated after that
		// choice admits.
		if (
			expression.kind === "project" &&
			chosenCaseCarrier(ctx) !== undefined &&
			chosenCaseProject(expression, ctx) !== undefined
		)
			return undefined;
		// One value read from a query of the device's records: Core stops at
		// a node-set of two or more where one value is wanted
		// (`XPathNodeset.unpack`), and an action whose condition stops takes
		// the list it sits on with it (`Detail.getCustomActions`,
		// `Action.isRelevant`). The case chosen in an earlier menu is
		// admitted above; places fall to their own refusal below, since no
		// count of them helps here either.
		if (
			ctx.slot.slot === "case_list_action_condition" &&
			expression.kind === "project" &&
			expression.of.kind !== "locations"
		)
			return refusal(
				"arm-unavailable",
				"A list button's condition reads one value here, and these records can hold several, which stops the list for that worker. You can count them with count(...), or read the record chosen before the list.",
				"list-action-several-values",
			);
		// Both list actions run on the device with its own casedb, before a
		// worker chooses a row. Explicit case queries use that snapshot.
		if (
			(ctx.slot.slot === "case_list_action_condition" ||
				ctx.slot.slot === "search_button_display_condition") &&
			((expression.kind === "cases" && expression.source === "casedb") ||
				(expression.kind === "count" &&
					expression.via.kind === "cases" &&
					expression.via.source === "casedb"))
		)
			return undefined;
		const listTableCount =
			ctx.slot.slot === "case_list_column_expression" ||
			ctx.slot.slot === "case_list_sort_expression";
		if (countsRowChildren(expression)) {
			// A server search can carry other device counts. Its candidate
			// is not an already restored list row.
			if (
				!listChildCountSlot(ctx.slot.slot) ||
				ctx.rows.length !== 1 ||
				activeRowScope(ctx)?.kind !== "case"
			)
				return refusal(
					"arm-unavailable",
					"count(*) needs the current case on a list without Search.",
					"count-needs-list-row",
				);
			// A Search result is a different tree. Even its index and
			// attachment containers may be absent in the result XML.
			if (
				ctx.runsOnSearchResults ||
				profile.targets.has("CS") ||
				(ctx.slot.slot === "case_list_column_expression" &&
					ctx.slot.member.branch === "search-result")
			)
				return refusal(
					"arm-unavailable",
					"Search can return a different set of values for this case. You can use count(*) on a case list without Search or choose a specific property.",
					"count-search-row-children",
				);
			return undefined;
		}
		if (
			listTableCount &&
			(expression.kind === "table-rows" ||
				(expression.kind === "count" && expression.via.kind === "table-rows"))
		)
			return undefined;
		if (
			ctx.slot.slot === "case_list_column_expression" &&
			caseSequencePropertyRows(expression)
		)
			return undefined;
		if (
			ctx.slot.slot === "case_list_column_expression" &&
			ctx.slot.member.branch === "search-result" &&
			ctx.supplies.searchResults !== undefined
		) {
			const collection =
				expression.kind === "count" ? expression.via : expression;
			if (
				(collection.kind === "cases" &&
					collection.source === "search-results") ||
				(!isRelationPath(collection) && searchResultPropertyRows(collection)) ||
				searchResultCollectionArgument(expression)
			)
				return undefined;
		}
		if (
			readsCurrentSearchAnswers(ctx.slot.slot) &&
			(countedSearchAnswer(expression) !== undefined ||
				(expression.kind === "count" &&
					!isRelationPath(expression.via) &&
					projectedNodeKind(expression.via) === "search-field"))
		)
			return undefined;
		if (isSearchPromptDeviceExpression(ctx.slot.slot)) {
			const collection =
				expression.kind === "count" && !isRelationPath(expression.via)
					? expression.via
					: expression;
			if (
				isWorkerRestoredCaseSelection(collection) ||
				projectedNodeKind(collection) === "session-context"
			)
				return undefined;
		}

		const restoredQuery =
			ctx.slot.slot === "case_list_filter" && !profile.targets.has("CS")
				? isWorkerRestoredCaseQuery
				: ctx.slot.slot === "case_list_column_expression" ||
						ctx.slot.slot === "case_list_filter"
					? isRestoredCaseCountSource
					: undefined;
		if (
			restoredQuery !== undefined &&
			(restoredQuery(expression) ||
				(expression.kind === "count" &&
					!isRelationPath(expression.via) &&
					restoredQuery(expression.via)))
		)
			return undefined;
		// HQ declares the same restored fixtures for required and validation
		// tests as for defaults (suite_xml/post_process/instances.py).
		if (
			isSearchPromptDeviceExpression(ctx.slot.slot) &&
			searchPromptReadsCollection(expression)
		)
			return undefined;
		// A server search reads a query of the device's data in a value the
		// device works out before the search runs: held for import, and
		// admitted only there (`csqlFindings`).
		if (
			serverOnlySearchSlot(profile) &&
			!(
				expression.kind === "cases" && expression.source === "search-results"
			) &&
			(HELD_SEARCH_READ_KINDS.has(expression.kind) ||
				(expression.kind === "count" && !isRelationPath(expression.via)))
		)
			return undefined;
		const tabCollection =
			whole &&
			ctx.slot.entity === "module" &&
			ctx.slot.slot === "case_detail_tab_rows";
		// Places reach the device as the `locations` fixture, which an XForm
		// or a form link's source entry declares; no menu, case list or
		// search setting declares it, so none of them can read places.
		if (
			!tabCollection &&
			(expression.kind === "locations" ||
				(expression.kind === "count" && expression.via.kind === "locations") ||
				(expression.kind === "project" && expression.of.kind === "locations"))
		)
			return refusal(
				"arm-unavailable",
				"This setting can't read places. You can read them in a form's questions or its links instead.",
				"places-unavailable",
			);
		if (
			ctx.slot.slot === "form_display_condition" &&
			expression.kind === "cases" &&
			expression.source === "casedb" &&
			!profile.caseData
		)
			return refusal(
				"case-data-unavailable",
				"This form is shown before a case is selected. Its visibility condition can read the worker's own record.",
			);
		const menuSlot = [
			"module_display_condition",
			"form_display_condition",
			"module_badge",
			"form_badge",
		].includes(ctx.slot.slot);
		// One value read from a query of the device's records or a table's
		// rows: Core stops at a node-set of two or more where one value is
		// wanted (`XPathNodeset.unpack`), and a menu that stops loads no
		// items for that worker (`MenuLoader.getMenuDisplayables`). The case
		// chosen in an earlier menu is admitted above.
		if (menuSlot && expression.kind === "project")
			return refusal(
				"arm-unavailable",
				"A menu's condition or badge reads one value here, and these records or table rows can hold several, which stops the whole menu for that worker. You can count them with count(...), read one table row with a table lookup, or read the worker's own record with worker-record(...).",
				"menu-several-values",
			);
		if (
			menuSlot &&
			(expression.kind === "table-rows" ||
				(expression.kind === "cases" &&
					expression.source === "casedb" &&
					profile.caseData) ||
				(expression.kind === "count" &&
					!isRelationPath(expression.via) &&
					["cases", "table-rows"].includes(expression.via.kind)))
		)
			return undefined;
		if (
			expression.kind === "project" ||
			expression.kind === "worker-groups" ||
			(!tabCollection &&
				(expression.kind === "cases" || expression.kind === "table-rows")) ||
			(expression.kind === "count" && !isRelationPath(expression.via))
		)
			return refusal(
				"arm-unavailable",
				"This expression is not available in a record rule.",
				expression.kind,
			);
		// A search chooses between clauses on the device, so
		// a slot CommCare's server search reads admits the choice.
		if (
			(expression.kind === "if" || expression.kind === "switch") &&
			position === "condition" &&
			!held(conditionalConditionCell(ctx.slot.slot, profile.targets.has("CS")))
		)
			return refusal(
				"arm-unavailable",
				"A conditional expression is not available as this record condition.",
				expression.kind,
			);
		// Core's XPathRegexFunc uses Pattern.find(), including the empty
		// pattern (a match at offset zero). The device also accepts patterns
		// longer than a record filter. csqlFindings verifies runtime scope.
		if (
			expression.kind === "matches-pattern" &&
			!held(patternCell(ctx.slot.slot, ctx.ruleSet)) &&
			typeof expression.pattern === "string" &&
			(expression.pattern.length === 0 || expression.pattern.length > 1000)
		)
			return refusal(
				"arm-unavailable",
				"A record pattern needs between 1 and 1000 characters.",
				"record-pattern-length",
			);
		if (
			expression.kind === "format-date" &&
			typeof expression.pattern === "string" &&
			(expression.pattern.length === 0 ||
				!COMMCARE_DATE_PATTERN_REGEX.test(expression.pattern))
		)
			return refusal(
				"arm-unavailable",
				"Choose a supported date format.",
				"record-date-pattern",
			);
	} else if (
		(expression.kind === "and" || expression.kind === "or") &&
		expression.clauses.length === 1
	)
		return refusal(
			"arm-unavailable",
			"A logical expression needs at least two clauses in form logic.",
			"logical-not-spellable",
		);
	if (
		expression.kind === "cases" &&
		expression.source === "search-results" &&
		(ctx.supplies.searchResults === undefined ||
			!loadedSearchModules(ctx.supplies).includes(
				expression.supplier ?? ctx.supplies.searchResults.module,
			))
	)
		return searchResultsNotSupplied(ctx);
	if (
		!profile.caseData &&
		(["exists", "missing", "cases"].includes(expression.kind) ||
			(expression.kind === "count" && isRelationPath(expression.via)))
	)
		return refusal(
			"case-data-unavailable",
			"Case information is not available before a case is chosen.",
		);
	if (expression.kind === "term") return termAdmission(expression.term, ctx);
	return undefined;
}
function searchPromptReadsCollection(expression: Expression): boolean {
	const value =
		expression.kind === "count" && !isRelationPath(expression.via)
			? expression.via
			: expression;
	const collection = value.kind === "project" ? value.of : value;
	return (
		collection.kind === "worker-groups" ||
		collection.kind === "locations" ||
		collection.kind === "table-rows" ||
		isWorkerRestoredCaseSelection(collection)
	);
}

/** The case list's search text: a form's questions and Connect settings read
 * it, and only where the entry opens after exactly one case list, whose
 * search box Android keeps on the frame (`SessionInstanceBuilder.addUserQueryData`). */
function caseListSearchTextAdmission(
	ctx: ExpressionContext,
): CheckError | undefined {
	if (!ctx.profile.caseListSearchText)
		return refusal(
			"arm-unavailable",
			"What the worker typed into a case list's search box is available only in a form's questions and Connect settings.",
			"case-list-search-text-slot",
		);
	const caseLists = ctx.supplies.refs.filter(
		(supply) => supply.ref.kind === "selected-case",
	).length;
	if (caseLists === 1) return undefined;
	return {
		...refusal(
			"datum-not-supplied",
			caseLists === 0
				? "This form doesn't open after a case list, so there's no search box text to read."
				: `This form opens after ${caseLists} case lists, so CommCare can't tell which search box text it means.`,
			"case-list-search-text",
		),
		caseLists,
	};
}

/**
 * Whether this slot reaches the case list's search text at all
 * ({@link caseListSearchTextAdmission}), whatever platforms the app runs on.
 * The card editor offers it on this alone, so a declared platform that lacks
 * it shows the choice disabled with that platform's picker line.
 */
export function caseListSearchTextReachable(ctx: ExpressionContext): boolean {
	return caseListSearchTextAdmission(ctx) === undefined;
}

/** Whether a formula can read its current position in the case datum. */
export function caseDatumPositionAvailable(ctx: ExpressionContext): boolean {
	return (
		ctx.slot.slot === "case_list_filter" &&
		!ctx.profile.targets.has("CS") &&
		activeRowScope(ctx)?.kind === "case"
	);
}

/** Whether the rule is evaluating the current choice candidate of a form question. */
export function choiceCandidatePositionAvailable(
	ctx: ExpressionContext,
): boolean {
	return (
		ctx.slot.entity === "field" &&
		ctx.slot.slot === "lookup_options_source" &&
		ctx.rows.length === 1
	);
}

/** A referenced question always has one primary-instance node when the
 * choice filter runs. A question within a repeat can have no instances. */
export function choiceQuestionPositionAvailable(
	ctx: ExpressionContext,
	uuid: Uuid,
): boolean {
	return (
		choiceCandidatePositionAvailable(ctx) &&
		ctx.form?.fields.get(uuid)?.repeats.length === 0
	);
}

/**
 * Whether the XPath editor completes the case list's search text in this
 * slot: the slot reaches it ({@link caseListSearchTextReachable}) and no
 * declared platform lacks it, so a completion never inserts a read the
 * checker refuses.
 */
export function caseListSearchTextOffered(ctx: ExpressionContext): boolean {
	return (
		caseListSearchTextReachable(ctx) &&
		unavailablePlatform("case-list-search-text", ctx.platforms) === undefined
	);
}

/**
 * Whether the XPath editor completes the window width in this slot: the slot
 * is one CommCare evaluates while a menu or a list loads
 * (`SlotProfile.windowWidth`) and no declared platform lacks it. The card
 * editor offers it on the profile alone and disables it with the refusing
 * platform's picker line.
 */
export function windowWidthOffered(ctx: ExpressionContext): boolean {
	return (
		ctx.profile.windowWidth &&
		unavailablePlatform("window-width", ctx.platforms) === undefined
	);
}

/**
 * A `capture-link` stands only as the whole value a case change saves, in a
 * slot that reads the form's answers (`SlotProfile.captureLinkWholeValue`),
 * and reads a question that captures a file. Anywhere else it would put a
 * file's address into a calculation or a condition, where nothing writes it.
 */
function captureLinkAdmission(
	term: TermOfKind<"capture-link">,
	ctx: ExpressionContext,
	whole: boolean,
): CheckError | undefined {
	const hiddenCalculation =
		ctx.slot.entity === "field" &&
		ctx.slot.slot === "calculate" &&
		ctx.form?.fields.get(ctx.slot.uuid)?.kind === "hidden";
	if (
		!whole ||
		!(ctx.profile.captureLinkWholeValue || hiddenCalculation) ||
		!ctx.profile.formAnswers
	)
		return refusal(
			"arm-unavailable",
			"capture-link works as a Hidden Value calculation or as the whole value a case change saves.",
			"capture-link-slot",
		);
	const field = ctx.form?.fields.get(term.field);
	if (field === undefined)
		return refusal(
			"unknown-form-field",
			"This capture link reads a question that is no longer in this form. You can choose the question that captures the file.",
		);
	if (!isCaptureFieldKind(field.kind))
		return refusal(
			"arm-unavailable",
			`capture-link reads a question that captures a file, and ${field.id} doesn't.`,
			"capture-link-field",
		);
	return undefined;
}

/**
 * A capture question's answer is the captured file's name, which means
 * nothing once the form is gone, so a case change saves the link to the file
 * (`capture-link`) and never the bare answer.
 */
function captureAnswerRefusal(
	expression: Expression,
	ctx: ExpressionContext,
): CheckError | undefined {
	if (
		!ctx.profile.captureLinkWholeValue ||
		expression.kind !== "term" ||
		expression.term.kind !== "field" ||
		expression.term.role !== undefined ||
		expression.term.filters !== undefined
	)
		return undefined;
	const field = ctx.form?.fields.get(expression.term.uuid);
	if (field === undefined || !isCaptureFieldKind(field.kind)) return undefined;
	return refusal(
		"expected-value",
		`A captured file reaches a case as a link to it. You can save capture-link(#form/${field.id}) instead.`,
		"capture-answer",
	);
}

/** Every proposed Search count reads the same declarations. Admission
 * checks the first declaration for an identity. A supplied answer's type
 * comes from the first declaration with that supplier. Only settled lists
 * keep the index between checks. Open lists stay fixed during one check. */
const searchInputIndex = partAnswer(
	"Search answer declarations",
	(inputs: readonly SearchInputDecl[]) => {
		const first = new Map<Uuid, SearchInputDecl>();
		const supplied = new Map<Uuid | undefined, Map<Uuid, SearchInputDecl>>();
		for (const field of inputs) {
			const { uuid, supplier } = field;
			if (!first.has(uuid)) first.set(uuid, field);
			let fields = supplied.get(supplier);
			if (!fields) {
				fields = new Map();
				supplied.set(supplier, fields);
			}
			if (!fields.has(uuid)) fields.set(uuid, field);
		}
		return { first, supplied };
	},
	{ heldWhileDeriving: true },
);

/** An untyped child step never reaches propertyType. Check the step where
 * the worker reads it, including a value supplied to a server query. */
function restoredPropertyRefusal(
	term: Extract<Term, { kind: "restored-property" }>,
	ctx: TypingContext,
): CheckError | undefined {
	if (term.attribute) return;
	const device = onDeviceContext(ctx);
	if (!device) return;
	if (isPortableName(term.name, device.platforms)) return;
	if (nameNeedsWebApps(term.name))
		return expressionPlatformRefusal(
			"web-case-property-read",
			device.platforms,
		);
	return refusal(
		"operation-context-value",
		`This app cannot read the case property "${term.name}". You can choose another property.`,
	);
}

function termAdmission(
	term: Term,
	ctx: ExpressionContext,
): CheckError | undefined {
	const profile = ctx.profile;
	if (
		profile.scope === "submission" &&
		(term.kind === "field" ||
			term.kind === "form-node" ||
			term.kind === "repeat-row") &&
		term.spelling === "relative" &&
		ctx.inRecordPredicate
	)
		return refusal(
			"arm-unavailable",
			"A relative path here starts at the record being checked. You can use the full path to the value in the form.",
			"relative-form-read-in-record",
		);
	if (
		term.kind === "form-case" ||
		(term.kind === "prop" && !term.searchIndexKey)
	) {
		// A match or distance operator can hold a property directly, without
		// an enclosing expression. Check before a reached read returns its
		// inferred type, and before propertyType reports a generic error.
		const unavailable = leafPlatformRefusal(termExpression(term), ctx);
		if (unavailable !== undefined) return unavailable;
		const issue = casePropertyPathIssue(term.property, ctx.slot.slot);
		if (issue)
			return refusal(
				"arm-unavailable",
				issue === "interpolated-period"
					? "CommCare HQ replaces the period in this property name when it builds this condition. You can choose another property."
					: "CommCare HQ can only read unaccented letters, digits, underscores, periods and hyphens in a property name here. You can choose another property.",
				issue,
			);
	}
	if (
		ctx.ruleSet === "form" &&
		term.kind === "prop" &&
		term.via !== undefined &&
		term.via.kind !== "self"
	)
		return refusal(
			"arm-unavailable",
			"A form row property reads the current row. Follow another record through a record query.",
			"prop-relation",
		);
	if (term.kind === "choice" && !profile.formAnswers)
		return refusal(
			"form-answer-unavailable",
			"A question's choices are available only while that form is open.",
			"choice",
		);
	if (term.kind === "choice" && !ctx.form?.fields.has(term.field))
		return refusal(
			"unknown-form-field",
			"This choice no longer belongs to a question in this form.",
		);
	if (term.kind === "input") {
		const input = searchInputIndex(profile.searchInputs).first.get(
			term.searchInputUuid,
		);
		if (input?.matchingOnly)
			return refusal(
				"arm-unavailable",
				"This answer is used only to match the related record in this Search field.",
				"search-input",
			);
		if (
			input?.supplier !== term.supplier ||
			(term.legacySearchInstance && term.supplier !== undefined)
		)
			return refusal(
				"search-answer-unavailable",
				"This form's entry does not run the search that supplies this answer.",
				"supplier",
			);
		if (input === undefined) {
			const declarations =
				ctx.form?.searchInputs ??
				(ctx.slot.entity === "module"
					? ctx.facts.moduleSearchInputs.get(ctx.slot.uuid)
					: undefined);
			if (
				declarations &&
				searchInputIndex(declarations).first.has(term.searchInputUuid)
			)
				return refusal(
					"search-answer-unavailable",
					"This setting cannot read a Search answer.",
					"search-input",
				);
		}
	}

	if (
		ctx.slot.entity === "field" &&
		ctx.slot.slot === "lookup_options_source"
	) {
		if (term.kind === "field") {
			const field = ctx.form?.fields.get(term.uuid);
			const owner = ctx.form?.fields.get(ctx.slot.uuid);
			if (
				field === undefined ||
				owner === undefined ||
				(field.type === undefined && field.kind !== "hidden")
			)
				return refusal(
					"form-answer-unavailable",
					"Choose an answer field in this form.",
					"field-unavailable",
				);
			if (
				field.repeats.length > owner.repeats.length ||
				field.repeats.some((uuid, index) => uuid !== owner.repeats[index])
			)
				return refusal(
					"form-answer-unavailable",
					"A choice filter can read answers from its current or enclosing repeat.",
					"field-repeat-scope",
				);
			const order = [...(ctx.form?.fields.keys() ?? [])];
			if (order.indexOf(term.uuid) >= order.indexOf(ctx.slot.uuid))
				return refusal(
					"form-answer-unavailable",
					"A choice filter can read only earlier answers in this form.",
					"field-not-earlier",
				);
		}
	}

	// HQ checks a required test for case shortcuts, including the . and ..
	// steps used to read a filtered value and its owner. It leaves those
	// steps alone in a validation (remote_requests.py, interpolate_xpath).
	if (
		ctx.slot.slot === "search_input_required_when" &&
		ctx.projectedNode !== undefined &&
		((term.kind === "choice-row-node" && term.detail === undefined) ||
			(term.kind === "restored-property" && term.parentRow))
	)
		return refusal(
			"arm-unavailable",
			"CommCare HQ can’t read the filtered value or its record here. You can use this filter in a Search check instead.",
			"search-required-relative-read",
		);
	const row = activeRowScope(ctx);
	// An untyped restored property bypasses propertyType, both as the
	// value a Search check filters and as a read on the case that owns it.
	if (
		term.kind === "restored-property" &&
		!term.attribute &&
		isSearchPromptConstraint(ctx.slot.slot) &&
		(term.parentRow
			? ctx.projectedRestoredCase
			: row?.kind === "case" && row.root === "casedb")
	) {
		if (
			ctx.slot.slot === "search_input_required_when" &&
			hasInterpolatedNamePeriod(term.name)
		)
			return refusal(
				"arm-unavailable",
				"CommCare HQ can’t read this property name with a period in a Search requirement. You can use it in a Search check instead.",
				"search-required-property-period",
			);
	}
	if (term.kind === "restored-property") {
		const issue = restoredPropertyRefusal(term, ctx);
		if (issue) return issue;
	}
	const restoredIndex =
		term.kind === "case-index" &&
		(isSearchPromptDeviceExpression(ctx.slot.slot) ||
			serverOnlySearchSlot(profile)) &&
		row?.kind === "case" &&
		row.root === "casedb" &&
		term.caseType === row.caseType;
	if (
		restoredIndex &&
		ctx.slot.slot === "search_input_required_when" &&
		hasInterpolatedNamePeriod(term.identifier)
	)
		return refusal(
			"arm-unavailable",
			"CommCare HQ would replace the period in this relationship name. Choose a relationship name without a period.",
			"search-required-index-period",
		);
	const searchCollection =
		serverOnlySearchSlot(profile) ||
		isSearchPromptDeviceExpression(ctx.slot.slot);

	if (
		ctx.ruleSet === "record" &&
		((term.kind === "form-case" &&
			!(profile.scope === "case" && profile.formAnswers)) ||
			(term.kind === "form-node" &&
				!(profile.scope === "submission" && isSubmissionCaseLeaf(term))) ||
			term.kind === "repeat-row" ||
			(term.kind === "worker-group-field" &&
				!(searchCollection && row?.kind === "worker-group")) ||
			(term.kind === "location-level" &&
				!(searchCollection && row?.kind === "location")) ||
			(term.kind === "case-index" && !restoredIndex) ||
			(term.kind === "location-field" &&
				!(
					row?.kind === "location" &&
					ctx.slot.entity === "module" &&
					(searchCollection ||
						ctx.slot.slot === "case_detail_tab_rows" ||
						(ctx.slot.slot === "case_list_column_expression" &&
							!profile.targets.has("PG")))
				)) ||
			// A case's type is read where a case row is in scope.
			((term.kind === "case-type" || term.kind === "case-row-type") &&
				activeRowScope(ctx)?.kind !== "case") ||
			(term.kind === "field" &&
				(term.role !== undefined ||
					term.filters !== undefined ||
					(term.spelling === "current" &&
						!(
							profile.scope === "submission" &&
							(ctx.contextNode !== ctx.sourceNode || ctx.savedCaseWrite)
						)))))
	)
		return refusal(
			"arm-unavailable",
			"This form reference is not available in a record rule.",
			term.kind,
		);
	if (
		ctx.ruleSet === "form" &&
		term.kind === "literal" &&
		(typeof term.value === "boolean" ||
			term.value === null ||
			term.data_type !== undefined)
	)
		return refusal(
			"arm-unavailable",
			"This literal has no form XPath spelling. Use the corresponding expression or join text parts.",
			"literal-not-spellable",
		);
	if (
		["field", "form-node", "repeat-row"].includes(term.kind) &&
		!profile.formAnswers
	)
		return refusal(
			"form-answer-unavailable",
			"Form answers are not available in this setting. Save the answer to the case and read it there.",
		);
	const promptCaseRow = isSearchPromptDeviceExpression(ctx.slot.slot)
		? ctx.rows.at(-1)
		: undefined;
	if (
		term.kind === "prop" &&
		!profile.caseData &&
		!(ctx.slot.slot === "search_button_display_condition" && caseScope(ctx)) &&
		!(promptCaseRow?.kind === "case" && promptCaseRow.root === "casedb")
	)
		return refusal(
			"case-data-unavailable",
			"Case information is not available before a case is chosen.",
		);
	if (
		term.kind === "prop" &&
		!caseScope(ctx) &&
		[
			"module_display_condition",
			"form_display_condition",
			"module_badge",
			"form_badge",
		].includes(ctx.slot.slot)
	)
		return refusal(
			"case-data-unavailable",
			"This menu has no selected record. You can read the worker's record or query the records on the device.",
		);
	// A form reads its menu's Search answers where Core keeps them: the case
	// list registration form, and the forms of a menu whose forms read the
	// search, whose inline query holds `search-input:results:inline`. A form
	// link runs after the form closes, where they are gone.
	// A record slot's rows a device reads for a server Search take the
	// device's scope (`runsOnDevice`) and stay that slot's record expression:
	// its own Search fields decide which answers it reads.
	const formExpression =
		ctx.ruleSet === "form" &&
		!(ctx.runsOnDevice === true && profile.ruleSet === "record");
	if (term.kind === "input" && formExpression && ctx.form?.opensFromAnotherList)
		return refusal(
			"search-answer-unavailable",
			"Another case list opens this form without running the search that supplies this answer. You can ask for the value in the form or stop offering it from that list.",
			"another-list",
		);
	if (
		term.kind === "input" &&
		formExpression &&
		!isSearchChoiceSlot(ctx.slot.slot) &&
		!ctx.form?.caseListRegistrationForm &&
		!(
			profile.scope === "form" &&
			(ctx.form?.searchSuppliers?.some(
				(search) => search.module === (term.supplier ?? ctx.form?.moduleUuid),
			) ??
				(term.supplier === undefined &&
					ctx.form?.formsReadSearchModule === true))
		)
	)
		return profile.scope !== "form" && ctx.form?.formsReadSearchModule === true
			? refusal(
					"search-answer-unavailable",
					"A form link runs after the form closes, where its menu's Search answers are no longer available.",
					"form-link",
				)
			: refusal(
					"search-answer-unavailable",
					"Search answers are available only in the forms of a menu whose forms read the search.",
					"not-forms-read-search",
				);

	if (
		term.kind === "owner-location-at-level" &&
		ctx.detailConditionFixtures &&
		!ctx.detailConditionFixtures.has("places")
	)
		return refusal(
			"arm-unavailable",
			"This tab’s condition needs places on every route that opens it. Show a place value on those screens or choose a condition based on the selected case.",
			"detail-condition-places-unavailable",
		);
	if (term.kind === "session-datum") {
		const datum = term.datum;
		if ("module" in term.datum && !ctx.facts.moduleUuids.has(term.datum.module))
			return refusal(
				"unknown-form-field",
				"The menu this session value names no longer exists.",
				"datum-module",
			);
		if (
			datum.kind === "new-child-case" &&
			caseTypeIn(ctx.facts.caseTypes, datum.caseType) === undefined
		)
			return refusal(
				"unknown-case-type",
				"The new record type this session value names no longer exists.",
				"datum-case-type",
			);
		if (
			ctx.ruleSet === "record" &&
			!(profile.scope === "submission" && datum.kind === "selected-case")
		)
			return chosenCaseAdmission(datum, ctx);
		if (
			!ctx.supplies.refs.some(
				(supply) =>
					supply.scalar && datumRefKey(supply.ref) === datumRefKey(term.datum),
			)
		)
			return refusal(
				"datum-not-supplied",
				"This entry has not supplied the selected session value.",
				term.datum.kind,
			);
	}
	return undefined;
}

/** Reads a server search admits in a value the device works out first, and
 * no other record slot reads: a query of the device's cases, a lookup
 * table's rows or the places, and a value projected from one. */
const HELD_SEARCH_READ_KINDS: ReadonlySet<string> = new Set([
	"cases",
	"table-rows",
	"locations",
	"worker-groups",
	"project",
]);

/** The carrier of a record slot evaluated after an earlier menu's case is
 * chosen, or undefined for any other. */
export function chosenCaseCarrier(
	ctx: Pick<ExpressionContext, "slot">,
): "case-list" | "search" | "form-display-condition" | undefined {
	switch (ctx.slot.slot) {
		case "case_list_filter":
		case "case_list_action_condition":
			return "case-list";
		case "search_input_predicate":
		case "case_search_filter":
			return "search";
		case "form_display_condition":
			return "form-display-condition";
		default:
			return undefined;
	}
}

/**
 * The one query a record slot admits: a
 * property of the case chosen in a menu, read from the casedb row whose id is
 * that menu's `selected-case` datum, the row typed by the menu's case type.
 */
export function chosenCaseProject(
	expression: Extract<Expression, { kind: "project" }>,
	ctx: Pick<ExpressionContext, "facts">,
):
	| {
			readonly module: Uuid;
			readonly caseType: string;
			readonly datum: Extract<Term, { kind: "session-datum" }>;
			readonly datumPath: CheckPath;
	  }
	| undefined {
	const read = readChosenCaseProperty(expression);
	if (
		read === undefined ||
		ctx.facts.moduleCaseTypes.get(read.module) !== read.caseType
	)
		return undefined;
	return {
		module: read.module,
		caseType: read.caseType,
		datum: read.datum,
		datumPath: ["project", "of", "cases", "where", 0, "right"],
	};
}

/**
 * The case chosen in an earlier menu, read by a record slot:
 * admitted in a case list's filter, an advanced search input's condition and
 * a form's display condition, where the ref must be supplied, as one case,
 * before the slot evaluates (`ctx.supplies`, the slot's evaluation point).
 * Its id the entries the list runs in hold in different places is `differs`.
 */
function chosenCaseAdmission(
	datum: DatumRef,
	ctx: ExpressionContext,
): CheckError | undefined {
	// A case change's target or link can read a case ID supplied by its
	// entry, including an ID allocated there before the form opens.
	if (
		ctx.slot.slot === "case_operation_target_expression" ||
		ctx.slot.slot === "case_operation_link_target_expression"
	)
		return (datum.kind === "selected-case" ||
			datum.kind === "form-selection" ||
			datum.kind === "new-case" ||
			datum.kind === "new-child-case") &&
			ctx.supplies.refs.some(
				(supply) =>
					supply.scalar && datumRefKey(supply.ref) === datumRefKey(datum),
			)
			? undefined
			: refusal(
					"datum-not-supplied",
					"This entry has not supplied the selected session value.",
					datum.kind,
				);
	const carrier = chosenCaseCarrier(ctx);
	if (carrier === undefined)
		return ctx.slot.slot === "module_display_condition"
			? refusal(
					"case-data-unavailable",
					"A menu shows before any case is chosen, so its display condition can't read a chosen case.",
				)
			: refusal(
					"arm-unavailable",
					"A selected-case datum is not available in this record rule.",
					"session-datum",
				);
	if (datum.kind !== "selected-case")
		return refusal(
			"arm-unavailable",
			"Only the case chosen in an earlier menu can be read here. You can read that case, or one of its properties.",
			"session-datum",
		);
	const key = datumRefKey(datum);
	const supplied = ctx.supplies.refs.find(
		(supply) => datumRefKey(supply.ref) === key,
	);
	if (supplied?.scalar === true) return undefined;
	const other = ctx.supplies.differs?.find(
		(entry) => datumRefKey(entry.ref) === key,
	);
	if (other !== undefined)
		return {
			...refusal(
				"datum-not-supplied",
				"Another menu also shows this list and keeps that choice in another place there, so the read would not find that case. You can remove the read, or give that menu its own list to choose from.",
				"differs",
			),
			chosen: { carrier, module: datum.module, otherModule: other.module },
		};
	return {
		...(supplied !== undefined
			? refusal(
					"datum-not-supplied",
					"That menu lets workers choose several cases, so there is no one chosen case to read. You can let that menu choose one case, or remove this read.",
					"several-cases",
				)
			: refusal(
					"datum-not-supplied",
					"This reads the case chosen in a menu that isn't chosen before this runs, so CommCare has no chosen case to read here. You can read a case chosen in an earlier menu, or remove this read.",
					"not-before",
				)),
		chosen: { carrier, module: datum.module },
	};
}

/**
 * A read of the form's own wording: `jr:itext` of a question's text or a
 * written choice, and `jr:choice-name` of a select's choice. Both run in the
 * form's evaluation context (`FormDef.java::initEvalContext`), so a slot that
 * runs with no open form cannot read them, and both read the text the form's
 * translation block holds, so text that shows an answer reads as its `${n}`
 * placeholder (`XFormParser.java::recurseForOutput`) and is refused.
 */
function formTextAdmission(
	expression: Extract<Expression, { kind: "itext" | "choice-name" }>,
	ctx: ExpressionContext,
): CheckError | undefined {
	if (ctx.ruleSet === "record") return undefined;
	if (!ctx.profile.formAnswers)
		return refusal(
			"form-answer-unavailable",
			expression.kind === "itext"
				? "A question's wording is available only while its form is open."
				: "A choice's label is available only while its form is open.",
			expression.kind,
		);
	const fieldUuid =
		expression.kind === "itext" ? expression.unit.field : expression.field;
	const field = ctx.form?.fields.get(fieldUuid);
	const showsAnswer = (unitId: TranslationUnitId) =>
		ctx.form?.unitShowsAnswer(unitId) === true;
	if (expression.kind === "itext") {
		const unit = expression.unit;
		const present =
			field !== undefined &&
			(unit.role === "select-option-label"
				? field.choices?.kind === "inline" &&
					field.choices.options.some((option) => option.uuid === unit.option)
				: field.proseSlots?.includes(FIELD_ITEXT_SLOTS[unit.role]) === true);
		if (!present)
			return refusal(
				"unknown-form-field",
				"This reads wording the form no longer has.",
				"itext-unit",
			);
		return showsAnswer(itextUnitTranslationId(unit))
			? refusal(
					"arm-unavailable",
					"This wording shows an answer, and CommCare reads such wording with a placeholder in place of the answer. You can read the answer itself instead.",
					"itext-reference",
				)
			: undefined;
	}
	// FormDef.initEvalContext's handler reads QuestionDef.getChoices, which
	// is null for a question whose choices come from an itemset.
	const choices = field?.choices;
	if (field === undefined || choices === undefined)
		return refusal(
			"unknown-form-field",
			"This reads the label of a choice of a question that no longer has choices.",
			"choice-name-field",
		);
	if (choices.kind !== "inline")
		return refusal(
			"arm-unavailable",
			"This question's choices come from a lookup table or a case list, so CommCare can't read a choice's label. You can read the answer itself instead.",
			"choice-name-dynamic",
		);
	// The value is computed, so any of the question's choices can be the
	// one whose label is read.
	return choices.options.some((option) =>
		showsAnswer(
			itextUnitTranslationId({
				field: fieldUuid,
				option: option.uuid,
				role: "select-option-label",
			}),
		),
	)
		? refusal(
				"arm-unavailable",
				"A choice of this question shows an answer in its label, and CommCare reads such a label with a placeholder in place of the answer. You can read the answer itself instead.",
				"itext-reference",
			)
		: undefined;
}

/**
 * A several-case form's chosen cases (`instance('<datum id>')/results/value`,
 * `VirtualInstances.java::buildSelectedValuesInstance`). Its question logic
 * reads them while the form runs; a form link or a CommCare Connect setting
 * may not, as a read of one selected case may not.
 */
function selectedCasesAdmission(
	expression: Extract<Expression, { kind: "selected-cases" }>,
	ctx: ExpressionContext,
): CheckError | undefined {
	if (!ctx.facts.moduleUuids.has(expression.module))
		return refusal(
			"unknown-form-field",
			"The menu whose chosen cases this reads no longer exists.",
			"datum-module",
		);
	if (ctx.slot.entity !== "field")
		return refusal(
			"datum-not-supplied",
			"The cases chosen together are read only by the questions of the form that works on them.",
			"selected-cases-carrier",
		);
	return ctx.supplies.refs.some(
		(supply) =>
			!supply.scalar &&
			supply.ref.kind === "selected-case" &&
			supply.ref.module === expression.module,
	)
		? undefined
		: refusal(
				"datum-not-supplied",
				"This form no longer works on the cases chosen in that menu.",
				"selected-cases",
			);
}

/** Why a read of a search's results has none: the case list registration
 * form opens only when the search found nothing, a link's source form opens
 * after no search, and any other form's menu no longer has its forms read
 * the search. */
function searchResultsNotSupplied(ctx: ExpressionContext): CheckError {
	const reason = ctx.form?.caseListRegistrationForm
		? "no-matches-form"
		: ctx.slot.entity === "form" && ctx.slot.slot.startsWith("form_link_")
			? "link-source"
			: "not-forms-read-search";
	return refusal(
		"search-results-not-supplied",
		reason === "no-matches-form"
			? "This form opens only when the search finds nothing, so it has no search results to read."
			: "This form doesn't open after a search, so it has no search results to read.",
		reason,
	);
}

/**
 * The rules a read of a search's results meets, beyond its row type: HQ
 * returns only open cases of the searched type
 * (`case_search/utils.py::CaseSearchQueryBuilder._get_initial_search_es`),
 * so a `@case_type` naming another type matches nothing, and it orders them
 * by relevance score (`::_apply_sort`), which Preview cannot reproduce, so a
 * positional predicate or `position()` inside the query reads a different
 * case from one search to the next.
 */
function searchResultsRowFindings(
	expression: Extract<Expression, { kind: "cases" }>,
	ctx: ExpressionContext,
	whereTypes: readonly (NodeType | undefined)[],
	errors: CheckError[],
): void {
	const searched = expression.includeRelatedSearchRows
		? []
		: searchResultTypesFor(ctx, expression.supplier);
	for (const [index, where] of expression.where.entries()) {
		const path: CheckPath = ["cases", "where", index];
		const data = scalarDataType(whereTypes[index]?.data);
		let positional = data !== undefined && data !== ANY_TYPE && isNumeric(data);
		positional ||= readsRowPosition(where);
		if (positional)
			errors.push({
				...searchResultsOrder(),
				path,
			});
		if (!searched.length) continue;
		const conjuncts: Expression[] = [];
		const add = (node: Expression): void => {
			if (node.kind === "and") for (const clause of node.clauses) add(clause);
			else conjuncts.push(node);
		};
		add(where);
		for (const conjunct of conjuncts) {
			if (conjunct.kind !== "eq") continue;
			for (const [left, right] of [
				[conjunct.left, conjunct.right],
				[conjunct.right, conjunct.left],
			])
				if (
					left.kind === "term" &&
					left.term.kind === "case-row-type" &&
					right.kind === "term" &&
					right.term.kind === "case-type" &&
					!searched.includes(right.term.caseType)
				)
					errors.push({
						path,
						code: "search-results-other-type",
						reason: "other-type",
						message: `This search only finds ${searched.join(" and ")} cases, so no result is a ${right.term.caseType} case.`,
					});
		}
	}
}
/** `position()` in a query's predicate, outside any query nested in it,
 * whose predicates have rows of their own. */
function readsRowPosition(node: Expression | Term): boolean {
	if (node.kind === "call" && node.fn === "position") return true;
	return expressionChildren(node).some(
		(child) =>
			child.kind !== "relation" &&
			!(
				child.kind === "expression" &&
				[
					"cases",
					"table-rows",
					"locations",
					"worker-groups",
					"table-lookup",
				].includes(child.value.kind)
			) &&
			readsRowPosition(child.value),
	);
}
function searchResultsOrder(): CheckError {
	return {
		path: [],
		code: "search-results-order",
		reason: "order",
		message:
			"CommCare's search returns its cases in no fixed order, so the first or last result can change from one search to the next. You can count the results, or read a value of the case the worker chose.",
	};
}
/** A read of a search's results itself, or a value projected from it. */
function readsSearchResults(expression: Expression): boolean {
	const rows = expression.kind === "project" ? expression.of : expression;
	return rows.kind === "cases" && rows.source === "search-results";
}
/** Functions whose answer follows the order of the node-set they read:
 * `join`, `distinct-values` and `index-of` keep it. */
const ORDERED_NODESET_FUNCTIONS: ReadonlySet<string> = new Set([
	"join",
	"distinct-values",
	"index-of",
]);

// Only the type of the key matters during row discovery. This private
// context marker travels through nested scopes. It gives provisional
// inference its own cache so it cannot suppress validation of the actual
// predicates in the normal walk.
const discoveringCaseId = Symbol("discoveringCaseId");

/** The ID supplied to a query. A relative @case_id belongs to the
 * candidate and cannot supply the surrounding row's type. Full checks
 * always run on the original expression in its actual row. */
export function caseQueryKeyType(
	key: Expression,
	ctx: TypingContext,
	source: "casedb" | "search-results",
	boundId?: { readonly caseType?: string },
): string | undefined {
	// An older form could save this equality with an unqualified @case_id.
	// Its other reads bind to their own declarations. Retyping that row
	// would invalidate the saved expression, including after a sibling edit.
	// A new equality has no bound ID and stores its inferred qualifier.
	if (
		source === "casedb" &&
		ctx.ruleSet === "form" &&
		"form" in ctx &&
		key.kind === "term" &&
		key.term.kind === "session-datum" &&
		key.term.datum.kind === "form-selection"
	)
		return boundId !== undefined && boundId.caseType === undefined
			? undefined
			: ctx.form?.selectionCaseType(key.term.datum.selection);
	const id = caseQueryKey(key, ctx, source);
	// Older forms can explicitly bind @case_id to the index owner. An
	// unqualified ID (including an old grouped operand) proves neither the
	// owner nor the destination. Keep its other reads on their own saved
	// bindings, even if the link later acquires a unique destination.
	if (
		source === "casedb" &&
		boundId !== undefined &&
		id?.indexOwner !== undefined &&
		(boundId.caseType === undefined || boundId.caseType === id.indexOwner)
	)
		return boundId.caseType;
	return id?.caseIdOf;
}

function caseQueryKey(
	key: Expression,
	ctx: TypingContext,
	source: "casedb" | "search-results",
): NodeType | undefined {
	if (discoveringCaseId in ctx) return infer(key, ctx).type;
	const scope =
		ctx.ruleSet === "form" && source === "casedb"
			? rebind(ctx, { kind: "case", root: "casedb" })
			: ctx;
	const probe = { ...scope, [discoveringCaseId]: true };
	return infer(key, probe).type;
}

/** An index projection supplies the same ID to a repeat as it does
 * directly to a case query. Its source row still owns the index. */
function repeatRowIdType(
	query: Expression | undefined,
	ctx: ExpressionContext,
): NodeType {
	if (!query) return nodes("text", "string");
	const row = expressionRowScope(query, ctx);
	if (
		ctx.ruleSet === "form" &&
		query.kind === "project" &&
		query.value.kind === "case-index" &&
		query.of.kind === "cases" &&
		query.of.source === "casedb" &&
		row?.kind === "case"
	) {
		// A repeat has always taken its ID's owner from the row query,
		// including when the projected index itself was unqualified.
		if (
			row.caseType === undefined ||
			(query.value.caseType !== undefined &&
				query.value.caseType !== row.caseType)
		)
			return nodes("text", "string");
		const target = caseIndexTarget(
			row.caseType,
			query.value.identifier,
			ctx.facts.caseTypes,
		);
		return {
			...nodes("text", "string", "one", target),
			indexOwner: row.caseType,
		};
	}
	return nodes(
		"text",
		"string",
		"one",
		row?.kind === "case" ? row.caseType : undefined,
	);
}

/** A query's row type comes from its type predicate or an identity-bearing id
 * comparison. Property qualifiers never invent a query's result type. A
 * search's rows are the searched module's case type whatever a predicate
 * names, since HQ's search returns cases of that type only
 * (`CaseSearchQueryBuilder._get_initial_search_es`). */
export function expressionRowScope(
	expression: Expression,
	ctx: ExpressionContext,
	unboundIds?: ReadonlySet<Expression>,
): RowScope | undefined;
export function expressionRowScope(
	expression: Expression,
	ctx: RecordQueryContext,
): RecordQueryRowScope | undefined;
export function expressionRowScope(
	expression: Expression,
	ctx: TypingContext,
): RowScope | RecordQueryRowScope | undefined;
export function expressionRowScope(
	expression: Expression,
	ctx: TypingContext,
	unboundIds?: ReadonlySet<Expression>,
): RowScope | RecordQueryRowScope | undefined {
	if (expression.kind === "table-rows" || expression.kind === "table-lookup") {
		const active = activeRowScope(ctx);
		const capturedCase =
			expression.kind === "table-lookup" && active?.kind === "case"
				? active
				: undefined;
		if ("kind" in ctx)
			return {
				kind: "table",
				tableId: expression.tableId,
				...(capturedCase === undefined
					? {}
					: {
							capturedCase,
						}),
			};
		return {
			kind: "table",
			root: "table",
			tableId: expression.tableId,
			...(capturedCase === undefined ? {} : { capturedCase }),
		} as RowScope;
	}
	if (expression.kind === "worker-groups")
		return expression.rootOnly
			? undefined
			: "kind" in ctx
				? { kind: "worker-group" }
				: { kind: "worker-group", root: "worker-groups" };
	if (expression.kind === "locations")
		return expression.rootOnly
			? undefined
			: "kind" in ctx
				? { kind: "location" }
				: { kind: "location", root: "locations" };
	if (expression.kind === "project")
		return expressionRowScope(expression.of, ctx);
	if (expression.kind !== "cases") return undefined;
	const conjuncts: Expression[] = [];
	const add = (node: Expression): void => {
		if (node.kind === "and") for (const clause of node.clauses) add(clause);
		else conjuncts.push(node);
	};
	for (const predicate of expression.where) add(predicate);
	const resultTypes =
		expression.source === "search-results" &&
		"supplies" in ctx &&
		!expression.includeRelatedSearchRows
			? searchResultTypesFor(ctx, expression.supplier)
			: [];
	let caseType = resultTypes.length === 1 ? resultTypes[0] : undefined;
	if (caseType === undefined)
		for (const predicate of conjuncts) {
			if (predicate.kind !== "eq") continue;
			for (const [left, right] of [
				[predicate.left, predicate.right],
				[predicate.right, predicate.left],
			]) {
				if (
					left.kind === "term" &&
					left.term.kind === "case-row-type" &&
					right.kind === "term" &&
					right.term.kind === "case-type"
				)
					caseType = right.term.caseType;
			}
		}
	if (caseType === undefined) {
		let selectionType: string | undefined;
		for (const predicate of conjuncts) {
			if (caseType !== undefined) break;
			if (predicate.kind !== "eq") continue;
			for (const [left, right] of [
				[predicate.left, predicate.right],
				[predicate.right, predicate.left],
			]) {
				if (
					left.kind !== "term" ||
					left.term.kind !== "prop" ||
					left.term.property !== "case_id"
				)
					continue;
				const bound = unboundIds?.has(predicate) ? undefined : left.term;
				const type = caseQueryKeyType(right, ctx, expression.source, bound);
				if (type === undefined) continue;
				// A second equality could have supplied the saved qualifier
				// before an opening record carried a type. Let that ID prove
				// the row. Without it the mismatched qualifier still fails.
				if (
					bound !== undefined &&
					bound.caseType !== type &&
					right.kind === "term" &&
					right.term.kind === "session-datum" &&
					right.term.datum.kind === "form-selection"
				) {
					selectionType ??= type;
					continue;
				}
				caseType = type;
				break;
			}
		}
		caseType ??= selectionType;
	}
	return {
		kind: "case",
		root: expression.source === "casedb" ? "casedb" : "results:inline",
		...(caseType === undefined ? {} : { caseType }),
	};
}

export function expressionChildContext(
	parent: Expression | Term,
	child: ExpressionChild,
	ctx: ExpressionContext,
): ExpressionContext;
export function expressionChildContext(
	parent: Expression | Term,
	child: ExpressionChild,
	ctx: RecordQueryContext,
): RecordQueryContext;
export function expressionChildContext(
	parent: Expression | Term,
	child: ExpressionChild,
	ctx: TypingContext,
): TypingContext;
export function expressionChildContext(
	parent: Expression | Term,
	child: ExpressionChild,
	ctx: TypingContext,
): TypingContext {
	if (
		parent.kind === "filtered-nodes" &&
		child.role.kind === "item" &&
		"profile" in ctx
	)
		return withProjectedNode(ctx, parent.of);
	if (child.role.kind === "form-step-filter" && "profile" in ctx)
		return {
			...withFormContextNode(ctx, child.role.step),
			inFormStepTest: true,
		};
	if (
		(parent.kind === "cases" ||
			parent.kind === "table-rows" ||
			parent.kind === "worker-groups" ||
			parent.kind === "locations" ||
			parent.kind === "table-lookup") &&
		child.role.kind !== "form-step-filter"
	) {
		const row = expressionRowScope(parent, ctx);
		if (row !== undefined) return rebind(ctx, row as RowScope);
	}
	if (
		parent.kind === "project" &&
		child.role.kind === "operand" &&
		child.role.slot === "value"
	) {
		const row = expressionRowScope(parent.of, ctx);
		if (row !== undefined) return rebind(ctx, row as RowScope);
	}
	if (
		(parent.kind === "exists" ||
			parent.kind === "missing" ||
			parent.kind === "count") &&
		child.role.kind === "operand" &&
		child.role.slot === "where" &&
		isRelationPath(parent.via)
	) {
		const destination = resolveRelationDestination(
			parent.via,
			caseScope(ctx)?.caseType,
			ctx.facts.caseTypes,
		);
		if (destination.ok)
			return relationWhereContext(ctx, parent.via, destination.caseType);
	}
	return conditionOperandContext(
		ctx,
		parent,
		child.role.kind === "operand" ? child.role.slot : undefined,
	);
}
export function expressionContextAtPath(
	root: Expression,
	ctx: ExpressionContext,
	path: CheckPath,
): ExpressionContext {
	const visit = (
		node: Expression | Term,
		current: ExpressionContext,
		at: CheckPath,
	): ExpressionContext => {
		for (const child of expressionChildren(node, at)) {
			if (
				child.kind === "relation" ||
				child.path.length > path.length ||
				child.path.some((part, index) => part !== path[index])
			)
				continue;
			const scoped = expressionChildContext(node, child, current);
			const branch =
				(node.kind === "if" &&
					child.role.kind === "operand" &&
					(child.role.slot === "then" || child.role.slot === "else")) ||
				(node.kind === "switch" &&
					((child.role.kind === "switch-case" && child.role.slot === "then") ||
						(child.role.kind === "operand" && child.role.slot === "fallback")));
			const condition =
				node.kind === "and" ||
				node.kind === "or" ||
				node.kind === "not" ||
				(child.role.kind === "operand" &&
					(child.role.slot === "where" ||
						child.role.slot === "cond" ||
						(node.kind === "when-input-present" &&
							child.role.slot === "clause"))) ||
				(child.role.kind === "item" && child.role.slot === "where");
			const expectation =
				branch || node.kind === "term"
					? current.profile.expectation
					: condition
						? { kind: "condition" as const }
						: { kind: "value" as const };
			const next = { ...scoped, profile: { ...scoped.profile, expectation } };
			if (child.path.length === path.length) return next;
			return visit(child.value, next, child.path);
		}
		return current;
	};
	return visit(root, ctx, []);
}

function companionBranch<C extends TypingContext>(
	ctx: C,
	condition: Expression,
	holds: boolean,
): C {
	if (!("profile" in ctx) || !companionResultSequenceInScope(ctx)) return ctx;
	const [minimum, maximum] = companionCountBounds(condition, holds);
	const lower = Math.max(minimum, ctx.companionCountBounds?.[0] ?? 0);
	const upper = Math.min(maximum, ctx.companionCountBounds?.[1] ?? Infinity);
	if (
		lower === (ctx.companionCountBounds?.[0] ?? 0) &&
		upper === (ctx.companionCountBounds?.[1] ?? Infinity)
	)
		return ctx;
	return { ...ctx, companionCountBounds: [lower, upper] };
}

function inferNode(
	expression: Expression,
	ctx: TypingContext,
	errors: CheckError[],
	position?: RecordPosition,
	whole = false,
	copiedInto?: "int" | "decimal",
): NodeType | undefined {
	if (expression.kind === "term")
		return inferTerm(expression.term, ctx, errors, [], whole);
	if (isConditionArm(expression)) {
		if (ctx.ruleSet === "form") {
			const before = errors.length;
			let flow = ctx;
			for (const child of expressionChildren(expression)) {
				if (child.kind === "relation") continue;
				const next = expressionChildContext(expression, child, flow);
				if (child.kind === "expression") {
					inferAt(child.value, next, errors, child.path);
					if (expression.kind === "and" || expression.kind === "or")
						flow = companionBranch(
							flow,
							child.value,
							expression.kind === "and",
						);
				} else inferTerm(child.value, next, errors, child.path);
			}
			if (
				expression.kind === "eq" ||
				expression.kind === "neq" ||
				expression.kind === "gt" ||
				expression.kind === "gte" ||
				expression.kind === "lt" ||
				expression.kind === "lte"
			)
				checkFormComparison(expression, ctx, errors, before);
		} else
			checkConditionNode(
				expression,
				conditionOperandContext(ctx, expression),
				errors,
				position,
			);
		return scalar("boolean");
	}
	const operandPosition =
		position === "case-node-test"
			? position
			: (position === "column-output" ||
						("profile" in ctx &&
							ctx.slot.slot === "case_list_column_expression")) &&
					convertsColumnOperands(expression)
				? "column-output"
				: "value";
	const promptCheck =
		"profile" in ctx && isSearchPromptConstraint(ctx.slot.slot);
	const read = (
		value: Expression,
		path: CheckPath,
		childPosition: RecordPosition | undefined = operandPosition,
	): NodeType | undefined => inferAt(value, ctx, errors, path, childPosition);
	const readBranch = (
		value: Expression,
		path: CheckPath,
		at: RecordPosition | undefined = "value",
	) => inferAt(value, ctx, errors, path, at, copiedInto);
	const readScalar = (
		value: Expression,
		path: CheckPath,
	): ScalarType | undefined => scalarDataType(read(value, path)?.data);
	switch (expression.kind) {
		case "today":
			if (
				expression.clock === "project-space" &&
				(!("profile" in ctx) ||
					ctx.ruleSet !== "record" ||
					!serverOnlySearchSlot(ctx.profile))
			)
				errors.push(
					refusal(
						"arm-unavailable",
						"The project space’s day is available in a search condition that runs on the server.",
						"project-space-day",
					),
				);
			return scalar("date");
		case "now":
			if (
				expression.clock !== undefined &&
				(!("profile" in ctx) ||
					(ctx.slot.slot !== "case_operation_modified_at" &&
						ctx.slot.slot !== "case_operation_modified_by"))
			)
				errors.push(
					refusal(
						"arm-unavailable",
						"The form’s start and completion times are available in a case change’s attribution.",
					),
				);
			return scalar("datetime");
		case "id-of": {
			const ids =
				"bindings" in ctx
					? ctx.bindings.operationIds
					: ctx.profile.operationIds;
			if (!ids.has(expression.opUuid)) {
				errors.push(
					refusal(
						"unknown-operation-id",
						`Create operation '${expression.opUuid}' is not available before this expression.`,
					),
				);
				return undefined;
			}
			return {
				...scalar("text"),
				...("profile" in ctx &&
				ctx.facts.operationCaseTypes.has(expression.opUuid)
					? { caseIdOf: ctx.facts.operationCaseTypes.get(expression.opUuid) }
					: {}),
			};
		}
		case "acting-user":
		case "unowned":
			if (
				!("profile" in ctx) ||
				!(expression.kind === "acting-user"
					? ctx.profile.actingUser
					: ctx.profile.ownerValues)
			) {
				errors.push(
					refusal(
						"operation-context-value",
						expression.kind === "acting-user"
							? "The submitting worker is available in a case-owner or recorded-worker expression."
							: "The unowned value is available in a case-owner expression.",
					),
				);
				return undefined;
			}
			return scalar("text");
		case "arith": {
			const left = readScalar(expression.left, ["left"]);
			const right = readScalar(expression.right, ["right"]);
			// XPathArithExpr reads each operand through toNumeric, as number() does.
			const leftNumber = integerCodedSelect(expression.left, ctx)
				? "int"
				: left;
			const rightNumber = integerCodedSelect(expression.right, ctx)
				? "int"
				: right;
			for (const [value, type, number, side] of [
				[expression.left, left, leftNumber, "left"],
				[expression.right, right, rightNumber, "right"],
			] as const) {
				if (ctx.ruleSet === "form") numericLiteral(value, [side], errors);
				else if (
					operandPosition === "value" &&
					!promptCheck &&
					type !== undefined &&
					type !== ANY_TYPE &&
					!isNumeric(type)
				)
					errors.push({
						path: [side],
						code: "number-value",
						message: `arith requires numeric operands; ${side} got '${describe(type)}'.`,
					});
				// `quotient` divides whole numbers, as the record dialect reads
				// it (`queryExpressions.ts`); `div` divides decimals.
				else if (
					expression.op === "quotient" &&
					type !== undefined &&
					type !== ANY_TYPE &&
					number !== "int"
				)
					errors.push({
						path: [side],
						code: "number-value",
						reason: "whole-number-quotient",
						message: `Whole-number division needs whole numbers, and its ${side} side is ${describe(type)}. You can use div to divide decimals.`,
					});
			}
			return left === undefined || right === undefined
				? undefined
				: scalar(
						// XPathArithExpr divides as doubles: 5 div 2 is 2.5.
						leftNumber === "int" &&
							rightNumber === "int" &&
							expression.op !== "div"
							? "int"
							: "decimal",
						"number",
					);
		}
		case "negate": {
			const type = readScalar(expression.value, ["negate", "value"]);
			if (ctx.ruleSet === "form")
				numericLiteral(expression.value, ["negate", "value"], errors);
			else if (
				operandPosition !== "column-output" &&
				!promptCheck &&
				type !== undefined &&
				type !== ANY_TYPE &&
				!isNumeric(type)
			)
				errors.push({
					path: ["negate", "value"],
					code: "number-value",
					message: `Negation requires a numeric operand; got '${describe(type)}'.`,
				});
			return type === undefined
				? undefined
				: scalar(type === "int" ? "int" : "decimal", "number");
		}
		case "date-add": {
			const date = readScalar(expression.date, ["date"]);
			const quantity = readScalar(expression.quantity, ["quantity"]);
			const search = !("profile" in ctx) || serverOnlySearchSlot(ctx.profile);
			if (typeof expression.interval !== "string") {
				const interval = readScalar(expression.interval, ["interval"]);
				if (
					!search ||
					(interval !== undefined &&
						interval !== ANY_TYPE &&
						!TEXT_SHAPED_TYPES.has(interval))
				)
					errors.push({
						path: ["interval"],
						code: "text-or-number-value",
						message:
							"A calculated interval needs text and can only run in Search.",
					});
			}
			if (
				expression.searchResult !== undefined &&
				search &&
				(date === undefined ||
					date === ANY_TYPE ||
					isDateOrDatetime(date) ||
					TEXT_SHAPED_TYPES.has(date) ||
					isNumeric(date)) &&
				(quantity === undefined ||
					quantity === ANY_TYPE ||
					TEXT_SHAPED_TYPES.has(quantity) ||
					isNumeric(quantity))
			)
				return scalar(expression.searchResult);
			if (expression.searchResult !== undefined && !search)
				errors.push({
					path: ["date"],
					code: "date-value",
					message: "An explicit Search date shift can only run in Search.",
				});
			if (
				ctx.ruleSet === "record" &&
				date !== undefined &&
				!isDateOrDatetime(date)
			)
				errors.push({
					path: ["date"],
					code: "date-value",
					message: `date-add requires a date or datetime; got '${describe(date)}'.`,
				});
			if (
				ctx.ruleSet === "record" &&
				quantity !== undefined &&
				!isNumeric(quantity)
			)
				errors.push({
					path: ["quantity"],
					code: "number-value",
					message: `date-add requires a numeric quantity (int or decimal); got '${describe(quantity)}'.`,
				});
			return date === undefined ? undefined : scalar(date);
		}
		case "date-coerce":
		case "datetime-coerce":
		case "double": {
			const inner = readScalar(expression.value, ["value"]);
			if (
				expression.kind === "date-coerce" &&
				expression.deviceReading &&
				ctx.ruleSet !== "form"
			)
				errors.push({
					path: [],
					code: "arm-unavailable",
					message:
						"device-date() preserves the date reading of a form calculation. You can use date() in a record expression.",
				});
			if (expression.kind === "datetime-coerce") {
				if (
					!("profile" in ctx) ||
					!serverOnlySearchSlot(ctx.profile) ||
					onDeviceContext(ctx) !== undefined
				)
					datetimeLiteralPrecision(expression.value, ["value"], errors, true);
				// A device prints the moment a literal names, which one naming
				// none has not, a blank's coercion as `date('')`, and the
				// coercion of a branch node as the coercion of each branch, a
				// case's day, a value whose clock is lost or a value that names
				// no moment as `date()` of it (`instant.ts::datetimeCoerceValue`,
				// which refuses by the same test).
				const device = onDeviceContext(ctx);
				const refusal =
					device === undefined
						? undefined
						: coercedValueRefusal(instantOperand(expression, device));
				if (refusal?.kind === "mixed-days")
					errors.push({
						path: ["value"],
						code: "branch-values",
						message:
							"On a device this gives a date in one branch and a date and time in another, because CommCare keeps only the day of some of these values. You can give every branch a date and time, or turn every branch into a date.",
					});
				if (refusal?.kind === "unreadable")
					errors.push(
						unreadableDatetimeError(refusal.leaf.literal.value, ["value"]),
					);
				if (refusal?.kind === "blank")
					errors.push(unreadableDatetimeError(refusal.value, ["value"]));
			}
			// A number is days since 1 January 1970 (HQ's
			// `value_functions.py::value_to_date`, Core's
			// `XPathDateFunc.java::evalBody`); the device drops a fraction
			// (`FunctionUtils.java::toDate` takes `toInt`), so a date and time
			// it works out from one keeps no time of day.
			if (
				ctx.ruleSet === "record" &&
				expression.kind === "datetime-coerce" &&
				inner === "decimal" &&
				onDeviceContext(ctx) !== undefined
			)
				errors.push({
					path: ["value"],
					code: "epoch-fraction-on-device",
					message:
						"This turns a number with a fraction into a date and time, but on a device CommCare counts only whole days, so the time of day would be lost. You can use a whole number of days.",
				});
			if (
				ctx.ruleSet === "record" &&
				operandPosition !== "column-output" &&
				!(promptCheck && expression.kind === "double") &&
				inner !== undefined &&
				inner !== ANY_TYPE &&
				!TEXT_SHAPED_TYPES.has(inner) &&
				!isNumeric(inner) &&
				!(
					isDateOrDatetime(inner) &&
					(expression.kind !== "double" ||
						("profile" in ctx &&
							ctx.profile.targets.has("CS") &&
							onDeviceContext(ctx) === undefined))
				)
			)
				errors.push({
					path: ["value"],
					code:
						expression.kind === "double"
							? "text-or-number-value"
							: "text-or-date-value",
					message:
						expression.kind === "double"
							? `double requires a text-shaped or numeric operand. In Search, it also accepts a date or date and time. This value is '${describe(inner)}'.`
							: `${expression.kind} requires a text-shaped, date-shaped or numeric operand (text / single_select / multi_select / date / datetime / int / decimal); got '${describe(inner)}'.`,
				});
			// Typing rule R2: in form logic, `date()` of instant text is a date
			// and time held as a Core `Date`, because Core parses the text with
			// its clock and does not round it (`FunctionUtils.java::toDate`).
			if (ctx.ruleSet === "form" && isClockKeepingDate(expression))
				return scalar("datetime");
			return scalar(
				expression.kind === "double"
					? "decimal"
					: expression.kind === "date-coerce"
						? "date"
						: "datetime",
			);
		}
		case "concat":
			for (const [index, part] of expression.parts.entries()) {
				read(part, ["parts", index]);
				// XPathConcatFunc joins a lone node-set argument in its order.
				if (expression.parts.length === 1 && readsSearchResults(part))
					errors.push({ ...searchResultsOrder(), path: ["parts", index] });
			}
			return scalar("text");
		case "format-date": {
			const inner = readScalar(expression.date, ["date"]);
			if (
				ctx.ruleSet === "record" &&
				inner !== undefined &&
				!isDateOrDatetime(inner)
			)
				errors.push({
					path: ["date"],
					code: "date-value",
					message: `format-date requires a date or datetime; got '${describe(inner)}'.`,
				});
			if (typeof expression.pattern !== "string") {
				read(expression.pattern, ["pattern"]);
				// The case store compiles a format-date to SQL, which needs the
				// whole pattern when it compiles (compileExpression.ts::compileFormatDate).
				const fixed = fixedDatePattern(expression.pattern);
				if ("profile" in ctx && ctx.profile.targets.has("PG")) {
					if (fixed === undefined)
						errors.push({
							path: ["pattern"],
							code: "format-date-pattern-not-fixed",
							message:
								"This date format needs to be a fixed one of CommCare's formats here, because Nova's case store works it out before the expression runs. You can choose a fixed format.",
						});
					else if (
						fixed.length === 0 ||
						!COMMCARE_DATE_PATTERN_REGEX.test(fixed)
					)
						errors.push({
							path: ["pattern"],
							code: "format-date-pattern-not-fixed",
							message:
								"This date format isn't one of CommCare's formats, and Nova's case store needs one to work it out before the expression runs. You can choose one of CommCare's formats.",
						});
				}
			} else if (
				ctx.ruleSet === "form" &&
				["short", "long", "iso"].includes(expression.pattern)
			)
				errors.push({
					path: ["pattern"],
					code: "arm-unavailable",
					reason: "format-date-preset",
					message:
						"A form date format names the exact pattern, not a record-format preset.",
				});
			return scalar("text");
		}
		case "if": {
			read(
				expression.cond,
				["if", "cond"],
				testPosition(expression.cond, ctx, position),
			);
			const then = inferAt(
				expression.then,
				companionBranch(ctx, expression.cond, true),
				errors,
				["if", "then"],
				position ?? "value",
				copiedInto,
			);
			const otherwise = inferAt(
				expression.else,
				companionBranch(ctx, expression.cond, false),
				errors,
				["if", "else"],
				position ?? "value",
				copiedInto,
			);
			checkCoercedDayBranches([expression.then, expression.else], ctx, errors, [
				"if",
			]);
			return branchResult(
				[then, otherwise],
				ctx,
				errors,
				["if"],
				"if branches must agree on type",
				position,
			);
		}
		case "coalesce": {
			let agreed: NodeType | undefined;
			for (const [index, value] of expression.values.entries())
				agreed = branchResult(
					[
						agreed,
						readBranch(
							value,
							["values", index],
							position === "case-node-test" || position === "column-output"
								? position
								: undefined,
						),
					],
					ctx,
					errors,
					["values", index],
					"coalesce values must agree on type",
					position,
				);
			checkCoercedDayBranches(expression.values, ctx, errors, []);
			return agreed ?? scalar(ANY_TYPE);
		}
		case "switch": {
			const beforeOn = errors.length;
			const onPath = ["switch", "on"];
			const on = readScalar(expression.on, onPath);
			const checkChoice = selectionEqualityCheck(
				ctx,
				errors,
				expression.on,
				on,
				onPath,
			);
			// Each case is an equality with the subject (`fromExpression.ts`).
			const device =
				errors.length === beforeOn ? onDeviceContext(ctx) : undefined;
			const onOperand =
				device === undefined
					? undefined
					: instantOperand(expression.on, device);
			let agreed: NodeType | undefined;
			for (const [index, branch] of expression.cases.entries()) {
				const beforeCase = errors.length;
				const whenPath = ["switch", "cases", index, "when"];
				const when = scalarDataType(
					inferTerm(branch.when, ctx, errors, whenPath)?.data,
				);
				if (
					ctx.ruleSet === "record" &&
					on !== undefined &&
					when !== undefined &&
					!typesCompatible(on, when)
				)
					errors.push({
						path: whenPath,
						code: "incompatible-values",
						...dateDatetimeReason(on, when),
						message: `switch case 'when' literal '${describe(when)}' is not comparable with switch.on type '${describe(on)}'.`,
					});
				if (when !== undefined && errors.length === beforeCase)
					checkChoice?.(termExpression(branch.when), when, whenPath);
				if (
					device !== undefined &&
					onOperand !== undefined &&
					errors.length === beforeCase
				)
					checkInstantComparison(
						"eq",
						onOperand,
						instantOperand(termExpression(branch.when), device),
						errors,
						whenPath,
					);
				agreed = branchResult(
					[
						agreed,
						readBranch(
							branch.then,
							["switch", "cases", index, "then"],
							position,
						),
					],
					ctx,
					errors,
					["switch", "cases", index, "then"],
					"switch case 'then' type must agree with the established branch type",
					position,
				);
			}
			checkCoercedDayBranches(
				[...expression.cases.map((branch) => branch.then), expression.fallback],
				ctx,
				errors,
				["switch"],
			);
			return (
				branchResult(
					[
						agreed,
						readBranch(expression.fallback, ["switch", "fallback"], position),
					],
					ctx,
					errors,
					["switch", "fallback"],
					"switch fallback type must agree with the established branch type",
					position,
				) ?? scalar(ANY_TYPE)
			);
		}
		case "count": {
			// The complete count has the row and slot checks above. Never
			// admit the many-valued child node itself as a record operand.
			if (
				ctx.ruleSet === "record" &&
				activeRowScope(ctx)?.kind === "case" &&
				(!("slot" in ctx) ||
					(listChildCountSlot(ctx.slot.slot) && ctx.rows.length === 1)) &&
				countsRowChildren(expression)
			)
				return scalar("int");
			if (!isRelationPath(expression.via)) {
				read(expression.via, ["count", "via"]);
				return scalar("int");
			}
			if (
				expression.via.kind === "subcase" &&
				expression.via.searchUnqualified
			) {
				if ("profile" in ctx && !serverOnlySearchSlot(ctx.profile))
					errors.push(
						refusal(
							"arm-unavailable",
							"These links can be counted across record types in a server Search condition.",
						),
					);
				else if (expression.where !== undefined)
					inferCondition(
						expression.where,
						relationWhereContext(ctx, expression.via, undefined),
						errors,
						["count", "where"],
					);
				return scalar("int");
			}
			const origin = caseScope(ctx)?.caseType;
			if (origin === undefined)
				errors.push({
					path: ["count"],
					code: "relation-origin",
					message:
						"count requires a current case-type scope; the originating scope must be set on the type-check context.",
				});
			else {
				const destination = resolveRelationDestination(
					expression.via,
					origin,
					ctx.facts.caseTypes,
				);
				if (!destination.ok)
					errors.push({
						path: ["count", "via"],
						code: destination.code,
						message: destination.message,
					});
				else if (expression.where !== undefined)
					inferCondition(
						expression.where,
						relationWhereContext(ctx, expression.via, destination.caseType),
						errors,
						["count", "where"],
					);
			}
			return scalar("int");
		}
		case "table-lookup": {
			if (ctx.rows.some((row) => row.kind === "table")) {
				errors.push({
					path: ["table-lookup"],
					code: "lookup-table-scope",
					message: "A lookup-table filter cannot contain another table lookup.",
				});
				return undefined;
			}
			const columns = ctx.lookupTables.get(expression.tableId);
			if (columns === undefined) {
				errors.push({
					path: ["table-lookup", "tableId"],
					code: "unknown-lookup-table",
					message:
						"This expression reads a Project data table that is not available here. It may have been deleted, or it may belong to another Project.",
				});
				return undefined;
			}
			const type = lookupReadType(columns, expression.resultColumnId);
			if (type === undefined)
				errors.push({
					path: ["table-lookup", "resultColumnId"],
					code: "unknown-lookup-column",
					message:
						"The column this lookup returns is not on the table it reads. The column may have been removed, or the lookup may point at the wrong table.",
				});
			const row = expressionRowScope(expression, ctx);
			if (row !== undefined)
				inferCondition(expression.where, rebind(ctx, row as RowScope), errors, [
					"table-lookup",
					"where",
				]);
			return type === undefined ? undefined : scalar(type, "string");
		}
		case "cases":
		case "table-rows":
		case "worker-groups":
		case "locations": {
			// A projection needs its own row type, which the projection
			// resolves below. Rechecking every inner predicate here as
			// well would double the work at each nested case ID.
			const probe = expression.kind === "cases" && discoveringCaseId in ctx;
			const row = probe ? undefined : expressionRowScope(expression, ctx);
			const root =
				(expression.kind === "worker-groups" ||
					expression.kind === "locations") &&
				expression.rootOnly;
			const scoped =
				root && "slot" in ctx
					? withProjectedNode(ctx, expression)
					: row === undefined
						? ctx
						: rebind(ctx, row as RowScope);
			const workerCasePredicates =
				"profile" in ctx &&
				isSearchPromptDeviceExpression(ctx.slot.slot) &&
				isWorkerRestoredCaseQuery(expression);
			const listCasePredicates =
				"profile" in ctx &&
				ctx.slot.slot === "case_list_filter" &&
				!ctx.profile.targets.has("CS") &&
				isWorkerRestoredCaseQuery(expression);
			const searchDevicePredicates =
				"profile" in ctx &&
				(serverOnlySearchSlot(ctx.profile) ||
					ctx.slot.slot === "search_input_default" ||
					ctx.slot.slot === "search_input_hidden_value") &&
				(expression.kind !== "cases" || expression.source === "casedb");

			const predicateScope =
				searchDevicePredicates && "profile" in scoped
					? { ...scoped, ruleSet: "form" as const, runsOnDevice: true as const }
					: scoped;
			const whereTypes = (probe ? [] : expression.where).map((where, index) => {
				const path = [expression.kind, "where", index] as const;
				if (workerCasePredicates)
					return inferRestoredNodeTest(
						where,
						predicateScope,
						errors,
						path,
						"case",
					);
				return inferAt(
					where,
					predicateScope,
					errors,
					path,
					listCasePredicates
						? "case-node-test"
						: predicateScope.ruleSet === "record"
							? "condition"
							: undefined,
				);
			});
			if (
				expression.kind === "cases" &&
				expression.source === "search-results" &&
				"profile" in ctx
			)
				searchResultsRowFindings(expression, ctx, whereTypes, errors);
			if (root) return nodes("text", "string", "one");
			return nodes(
				expression.kind === "cases"
					? "case"
					: expression.kind === "table-rows"
						? "table"
						: expression.kind === "worker-groups"
							? "worker-group"
							: "location",
				"string",
				expression.kind === "cases" &&
					(expression.currentSearchResultRow ||
						restoredCasePosition(expression) !== undefined)
					? "one"
					: "many",
			);
		}
		case "filtered-nodes": {
			const base = read(expression.of, ["filtered-nodes", "of"]);
			if (
				!("profile" in ctx) ||
				!(
					(isSearchPromptDeviceExpression(ctx.slot.slot) &&
						(isWorkerRestoredCaseSelection(expression.of) ||
							projectedNodeKind(expression.of) === "session-context")) ||
					(readsCurrentSearchAnswers(ctx.slot.slot) &&
						projectedNodeKind(expression.of) === "search-field") ||
					(ctx.ruleSet === "form" &&
						(isQueriedChoiceSlot(ctx.slot.slot) ||
							expression.of.kind === "selected-cases" ||
							isOpeningValueRead(expression.of) ||
							["lookup-count", "lookup-value"].includes(
								projectedNodeKind(expression.of),
							)))
				)
			) {
				errors.push({
					path: [],
					code: "arm-unavailable",
					message:
						"This filter needs a choice query, an opening value or a companion lookup result.",
				});
				return undefined;
			}
			if (base && typeof base.held !== "object") {
				errors.push({
					path: ["filtered-nodes", "of"],
					code: "arm-unavailable",
					message: "A choice filter needs a path to one or more values.",
				});
				return undefined;
			}
			const scoped = withProjectedNode(ctx, expression.of);
			const restoredProperty =
				isSearchPromptConstraint(ctx.slot.slot) &&
				isWorkerRestoredCaseSelection(expression.of);
			for (const [index, predicate] of expression.where.entries()) {
				const path = ["filtered-nodes", "where", index] as const;
				if (restoredProperty)
					inferRestoredNodeTest(predicate, scoped, errors, path, "property");
				else inferAt(predicate, scoped, errors, path);
			}
			return base;
		}
		case "project": {
			// A projection appends a path to each selected row. A relationship
			// walk needs its own record query, even inside count().
			if (
				ctx.ruleSet === "record" &&
				expression.value.kind === "prop" &&
				expression.value.via !== undefined &&
				expression.value.via.kind !== "self"
			) {
				errors.push({
					...refusal(
						"arm-unavailable",
						"A row value reads a property on that record. You can read a linked record’s ID or select the linked record to read its properties.",
						"prop-relation",
					),
					path: ["project", "value"],
				});
				return undefined;
			}
			if (
				"slot" in ctx &&
				ctx.slot.slot === "case_list_column_expression" &&
				ctx.slot.member.branch === "search-result"
			) {
				const result = searchResultPropertyRows(expression);
				if (result) {
					read(result.rows, ["project", "of"]);
					const row = expressionRowScope(result.rows, ctx);
					const value = inferTerm(
						result.value,
						row ? rebind(ctx, row) : ctx,
						errors,
						["project", "value"],
					);
					const data = scalarDataType(value?.data);
					if (data !== undefined)
						return nodes(
							data,
							typeof value?.held === "object"
								? value.held.nodes
								: scalarHeld(data),
							singleSearchResultProperty(expression) ? "one" : "many",
						);
					return value;
				}
			}
			const formDefault =
				ctx.ruleSet === "form" &&
				"slot" in ctx &&
				ctx.slot.slot === "default_value";
			const restored = restoredPropertyById(expression, formDefault);
			if (
				restored &&
				(ctx.ruleSet === "record" ||
					formDefault ||
					("slot" in ctx && ctx.slot.slot === "calculate"))
			) {
				const path = [
					"project",
					"of",
					"cases",
					"where",
					...restored.path,
				] as const;
				if (restored.caseType !== undefined) {
					if (
						!("slot" in ctx) ||
						(ctx.slot.slot !== "case_operation_target_expression" &&
							ctx.slot.slot !== "case_operation_link_target_expression")
					)
						errors.push(
							refusal(
								"arm-unavailable",
								"This record ID with a type check belongs in the target or link of a case change.",
								"typed-record-id",
							),
						);
					else
						inferTerm(
							{ kind: "case-type", caseType: restored.caseType },
							pushRowScope(ctx, {
								kind: "case",
								root: "casedb",
								caseType: restored.caseType,
							}),
							errors,
							["project", "of"],
						);
				}
				const key = read(restored.value, path);
				// The ID fixes cardinality and the leaf's native type below.
				// Search still prints the property on a restored case, with
				// the same name and scope rules as every other case selection.
				if ("slot" in ctx && isSearchPromptConstraint(ctx.slot.slot)) {
					inferTerm(
						restored.leaf,
						pushRowScope(ctx, { kind: "case", root: "casedb" }),
						errors,
						["project", "value"],
					);
				} else {
					const issue = restoredPropertyRefusal(restored.leaf, ctx);
					if (issue) errors.push({ ...issue, path: ["project", "value"] });
				}
				if (
					key &&
					(!(
						key.held === "string" ||
						(typeof key.held === "object" && key.held.nodes === "string")
					) ||
						(typeof key.data === "object" && key.data.cardinality !== "one"))
				)
					errors.push({
						path,
						code: "expected-value",
						message: "A case ID for this read needs a text value.",
					});
				return nodes(
					restored.data,
					restored.data === "date" ? "date" : "string",
					"one",
				);
			}
			const chosen =
				ctx.ruleSet === "record" && "profile" in ctx
					? chosenCaseProject(expression, ctx)
					: undefined;
			if (chosen !== undefined) {
				// The chosen case's row is that menu's casedb row; its id is the
				// datum read, admitted by the slot's supply (`chosenCaseAdmission`).
				if (
					inferTerm(chosen.datum, ctx, errors, chosen.datumPath) === undefined
				)
					return undefined;
				const value = inferTerm(
					expression.value,
					rebind(ctx, {
						kind: "case",
						root: "casedb",
						caseType: chosen.caseType,
					}),
					errors,
					["project", "value"],
				);
				const data = scalarDataType(value?.data);
				if (value === undefined || data === undefined) return value;
				return nodes(
					data,
					typeof value.held === "object"
						? value.held.nodes
						: value.held === "sequence"
							? "string"
							: value.held,
					"many",
					value.caseIdOf,
				);
			}
			read(expression.of, ["project", "of"]);
			const positioned = positionedRestoredSearchProperty(expression);
			if (
				positioned !== undefined &&
				expression.value.kind === "restored-property" &&
				(!expression.value.attribute ||
					CASE_NODE_ATTRIBUTE_PROPERTIES.has(expression.value.name) ||
					restoredCaseAttribute(expression.value.name)) &&
				ctx.ruleSet === "record" &&
				"profile" in ctx &&
				serverOnlySearchSlot(ctx.profile)
			) {
				const issue = restoredPropertyRefusal(expression.value, ctx);
				if (issue) errors.push({ ...issue, path: ["project", "value"] });
				return nodes("text", "string", "one");
			}
			const row = expressionRowScope(expression.of, ctx);
			const value = inferTerm(
				expression.value,
				row === undefined ? ctx : rebind(ctx, row as RowScope),
				errors,
				["project", "value"],
			);
			if (value === undefined) return undefined;
			const data = scalarDataType(value.data);
			if (data === undefined) return value;
			const projected = nodes(
				data,
				typeof value.held === "object"
					? value.held.nodes
					: value.held === "sequence"
						? "string"
						: value.held,
				positionedRestoredSearchProperty(expression) !== undefined
					? "one"
					: "many",
				value.caseIdOf,
			);
			if (
				expression.value.kind === "case-index" &&
				value.indexOwner !== undefined
			)
				return { ...projected, indexOwner: value.indexOwner };
			return value.dayText === undefined
				? projected
				: { ...projected, dayText: value.dayText };
		}
		case "call": {
			if (
				expression.fn === "weighted-checklist" &&
				expression.args.length === 2
			)
				errors.push(
					refusal(
						"arm-unavailable",
						"CommCare needs at least one condition and weight after the range in a weighted checklist.",
						"weighted-checklist-without-factors",
					),
				);
			if (expression.fn === "device-datetime-default") {
				const [value] = expression.args;
				if (value !== undefined) readScalar(value, ["call", "args", 0]);
				return scalar("datetime", "date");
			}
			const spec = FUNCTION_REGISTRY.get(expression.fn);
			const ordered = ORDERED_NODESET_FUNCTIONS.has(expression.fn);
			const orderedResults =
				"slot" in ctx &&
				ctx.slot.slot === "case_list_column_expression" &&
				ctx.slot.member.branch === "search-result"
					? [
							searchResultCollectionArgument(expression)?.index,
							...caseSequenceArgumentIndexes(
								expression.fn,
								expression.args.length,
							),
						]
					: [];
			const branches =
				spec?.returnsBranch && spec.passThrough?.(expression.args.length);
			const argumentNodes = expression.args.map((argument, index) => {
				const path = ["call", "args", index] as const;
				const recordTest =
					branches && ctx.ruleSet === "record" && !branches.has(index);
				// Core's cond() converts a scalar test to boolean and returns
				// the selected branch's value without coercing its type.
				const scalarTest =
					recordTest &&
					expression.fn === "cond" &&
					(!("profile" in ctx) ||
						ctx.slot.slot === "case_operation_write_value" ||
						promptCheck ||
						position === "case-node-test") &&
					!effectiveBooleanOfAnswer(argument, "condition");
				const type =
					scalarTest || spec?.booleanCoercion?.includes(index)
						? inferAt(argument, ctx, errors, path)
						: recordTest
							? read(argument, path, "condition")
							: branches && ctx.ruleSet === "record"
								? readBranch(argument, path, position)
								: read(argument, path);
				// `sleep`'s wait in a record rule (a case list's filter and
				// calculated sort) is read as Core reads it, text that is no
				// number waiting 0 (`FunctionUtils.toInt`), and the case store
				// compiles that reading (`compileExpression.ts::compileSleep`).
				if (
					spec?.paramTypes?.[index] === "number" &&
					operandPosition === "value" &&
					!(expression.fn === "sleep" && ctx.ruleSet === "record")
				)
					numericLiteral(argument, ["call", "args", index], errors);
				if (
					ordered &&
					!orderedResults.includes(index) &&
					readsSearchResults(argument)
				)
					errors.push({
						...searchResultsOrder(),
						path: ["call", "args", index],
					});
				return type;
			});
			if (branches) {
				return branchResult(
					argumentNodes.filter((_, index) => branches.has(index)),
					ctx,
					errors,
					["call"],
					`${expression.fn} values must agree on type`,
					position,
				);
			}
			// `XPathSleepFunc.evalBody` returns its second argument as it
			// evaluated, so in a record rule, where a case list's filter and
			// sort hold it and the case store compiles it, the call is that
			// argument's value: a filter's test, a sort's typed value.
			if (expression.fn === "sleep" && ctx.ruleSet === "record")
				return argumentNodes[1];
			const argumentTypes = argumentNodes.map((type, index) =>
				integerCodedSelect(expression.args[index], ctx)
					? "int"
					: scalarDataType(type?.data),
			);
			if (spec?.integral === true) return scalar("int", "number");
			if (
				spec?.integralOverIntegers === true &&
				argumentTypes.every((type) => type === "int" || type === "boolean")
			)
				return scalar("int", "number");
			if (spec?.returnType === "boolean") return scalar("boolean");
			if (spec?.returnType === "number") return scalar("decimal", "number");
			if (spec?.returnType === "sequence")
				return { data: "sequence", held: "sequence" };
			if (spec?.returnType === "nodeset")
				return nodes("text", "string", "many");
			if (spec?.returnType === "string") return scalar("text");
			return undefined;
		}
		case "selected-cases":
			// A several-case form's chosen cases are several by the module's
			// declaration, as a repeat holds several entries.
			return severalNodes(
				nodes(
					"text",
					"string",
					"many",
					"profile" in ctx
						? ctx.facts.moduleCaseTypes.get(expression.module)
						: undefined,
				),
				{ reason: "selected-cases", module: expression.module },
			);
		case "case-text":
		case "detail-language":
		case "itext":
			return scalar("text");
		case "choice-name":
			read(expression.value, ["value"]);
			return scalar("text");
		case "here":
			// Formplayer's handler returns GeoPointData.getDisplayText().
			return scalar("geopoint", "string");
		case "case-list-search-text":
			return scalar("text");
		case "case-list-lookup-count":
			return scalar("int");
		case "case-list-lookup-counts": {
			const data = expression.includesOpeningValue ? "text" : "int";
			const bounds = "profile" in ctx ? ctx.companionCountBounds : undefined;
			const single = bounds !== undefined && bounds[0] >= 1 && bounds[1] <= 1;
			return expression.position === undefined && !single
				? severalNodes(nodes(data, "string", "many"), {
						reason: "lookup-counts",
					})
				: nodes(data, "string", "one");
		}
		case "value-list":
			for (const [index, item] of expression.items.entries())
				read(item, ["items", index]);
			return { data: "sequence", held: "sequence" };
	}
}

/**
 * A single-select question whose every inline option value is an integer's
 * text. Core reads its answer through `FunctionUtils.java::toNumeric`, whose
 * `Double.parseDouble` gives a whole Double for such text and NaN for a blank
 * answer, and `Recalculate.java::wrapData` stores a whole Double as
 * `IntegerData` and NaN as null, so the read is an `int` wherever it is read
 * as a number.
 */
function integerCodedSelect(
	expression: Expression | undefined,
	ctx: TypingContext,
): boolean {
	if (
		expression?.kind !== "term" ||
		expression.term.kind !== "field" ||
		!("profile" in ctx)
	)
		return false;
	const uuid = expression.term.uuid;
	const field = ctx.form?.fields.get(uuid);
	if (field?.kind !== "single_select") return false;
	const options =
		field.choices?.kind === "inline"
			? field.choices.options
			: field.choices === undefined
				? ctx.facts.options.get(uuid)
				: undefined;
	return (
		options !== undefined &&
		options.length > 0 &&
		options.every((option) => isIntegerText(option.value))
	);
}

/**
 * An optional `-` and then one or more digits whose value a Java `int` holds:
 * an option value, never XPath. A wider whole number is stored as `LongData`
 * (`Recalculate.java::wrapData`), which an integer question's
 * `IntegerData.cast` reads through `Integer.parseInt` and refuses.
 */
function isIntegerText(value: string): boolean {
	const negative = value.startsWith("-");
	const digits = negative ? value.slice(1) : value;
	if (digits.length === 0) return false;
	for (const character of digits)
		if (character < "0" || character > "9") return false;
	let start = 0;
	while (start < digits.length - 1 && digits[start] === "0") start += 1;
	const magnitude = digits.slice(start);
	const limit = negative ? "2147483648" : "2147483647";
	return (
		magnitude.length < limit.length ||
		(magnitude.length === limit.length && magnitude <= limit)
	);
}

function branchResult(
	types: readonly (NodeType | undefined)[],
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	message: string,
	position?: RecordPosition,
): NodeType | undefined {
	let result: NodeType | undefined;
	for (const type of types) {
		if (type === undefined) continue;
		// An unknown branch (null, or a Hidden Value nothing types yet) holds
		// no opinion of the result's type.
		if (scalarDataType(type.data) === ANY_TYPE && result !== undefined)
			continue;
		if (result === undefined || scalarDataType(result.data) === ANY_TYPE) {
			result = type;
			continue;
		}
		const a = scalarDataType(result.data),
			b = scalarDataType(type.data);
		if (position === "case-node-test" && a !== b) {
			// The device can select unlike values. In a query, integer
			// and decimal branches still share one numeric reading for
			// equality, switch and date(). Keep the ordinary record
			// inference for that pair. The case store separately tracks
			// whether the selected value is a restored text leaf.
			if (
				"kind" in ctx &&
				ctx.branchReading !== "wire" &&
				a !== undefined &&
				b !== undefined &&
				isNumeric(a) &&
				isNumeric(b)
			)
				continue;
			return scalar(ANY_TYPE);
		}
		// A displayed value can print or convert each selected scalar.
		// Other typed operands and guards retain their own requirements.
		if (
			position === "column-output" &&
			a !== undefined &&
			b !== undefined &&
			(result.mixedColumnOutput ||
				type.mixedColumnOutput ||
				!typesCompatible(a, b))
		) {
			result = { ...scalar("text"), mixedColumnOutput: true };
			continue;
		}
		if (ctx.ruleSet === "record" && a !== undefined && b !== undefined)
			accumulateBranchType(a, b, errors, path, message);
		if (ctx.ruleSet !== "form") continue;
		// Branches agree on the value they give, whether a node-set read or a
		// scalar gives it: `coalesce(#case/visits, 0)` is an `int`. An `int`
		// and a `decimal` agree on `decimal`.
		if (a === undefined || b === undefined) {
			if (JSON.stringify(result.data) !== JSON.stringify(type.data))
				return undefined;
		} else if (a !== b) {
			if (!isNumeric(a) || !isNumeric(b)) return undefined;
			if (b === "decimal") result = type;
		}
	}
	return result;
}
function numericLiteral(
	expression: Expression,
	path: CheckPath,
	errors: CheckError[],
): void {
	if (
		expression.kind !== "term" ||
		expression.term.kind !== "literal" ||
		typeof expression.term.value !== "string" ||
		// A typed literal states its own kind; form logic refuses it as a
		// literal it can't spell, not as text that isn't a number.
		expression.term.data_type !== undefined ||
		expression.term.value.trim() === ""
	)
		return;
	if (Number.isNaN(Number(expression.term.value)))
		errors.push({
			path,
			code: "number-value",
			message: `The text '${expression.term.value}' cannot be used as a number.`,
		});
}

function checkConditionNode(
	expression: Extract<
		Expression,
		{ kind: import("./types").ConditionArm["kind"] }
	>,
	ctx: TypingContext,
	errors: CheckError[],
	position?: RecordPosition,
): void {
	// A group containing one clause emits that clause alone.
	const inferClause = (clause: Expression, at: CheckPath, coerces = true) =>
		inferAt(
			clause,
			ctx,
			errors,
			at,
			testPosition(clause, ctx, position, coerces),
		);
	// Every operator's operands stand where the condition does: in a test of
	// each device case row, they are part of that row's test.
	const operands: OperandPosition =
		position === "case-node-test" ? position : "value";
	switch (expression.kind) {
		case "eq":
		case "neq":
		case "gt":
		case "gte":
		case "lt":
		case "lte":
			if (
				(expression.searchCountRuntime !== undefined ||
					expression.searchCountSpelling !== undefined) &&
				(!("profile" in ctx) || !serverOnlySearchSlot(ctx.profile))
			)
				errors.push({
					path: [],
					code: "incompatible-values",
					message:
						"Use a child-case count with HQ number rules in a server Search condition.",
				});
			if (
				expression.searchMatch !== undefined &&
				((expression.kind !== "eq" && expression.kind !== "neq") ||
					!("profile" in ctx) ||
					!serverOnlySearchSlot(ctx.profile) ||
					expression.left.kind !== "term" ||
					expression.left.term.kind !== "prop" ||
					!searchesCustomProperty(expression.left.term.property))
			)
				errors.push({
					path: [],
					code: "incompatible-values",
					message:
						"An exact indexed comparison needs a custom case property in a Search condition.",
				});
			checkComparison(
				expression.kind,
				expression.left,
				expression.right,
				ctx,
				errors,
				[],
				operands,
				expression.heldCoreComparison,
			);
			return;
		case "and":
		case "or":
			for (const [index, clause] of expression.clauses.entries())
				inferClause(
					clause,
					[expression.kind, index],
					expression.clauses.length > 1,
				);
			return;
		case "not":
			inferClause(expression.clause, ["not", "clause"]);
			return;
		case "when-input-present":
			inferOperand(expression.input, ctx, errors, [
				"when-input-present",
				"input",
			]);
			inferCondition(expression.clause, ctx, errors, [
				"when-input-present",
				"clause",
			]);
			return;
		case "in":
			checkIn(expression, ctx, errors, [], operands);
			return;
		case "within-distance":
			checkWithinDistance(expression, ctx, errors, [], operands);
			return;
		case "match":
			checkMatch(expression, ctx, errors, [], operands);
			return;
		case "multi-select-contains":
			checkMultiSelectContains(expression, ctx, errors, [], operands);
			return;
		case "matches-pattern":
			checkPatternMatch(expression, ctx, errors, [], operands);
			return;
		case "between":
			checkBetween(expression, ctx, errors, [], operands);
			return;
		case "is-blank": {
			const path = ["left"];
			const operand = inferAt(expression.left, ctx, errors, path, operands);
			if (
				expression.spelling === "present-and-not-empty" &&
				operand !== undefined &&
				typeof operand.held !== "object"
			)
				errors.push({
					...refusal(
						"expected-value",
						"Choose a question or property that can be checked for presence. To check whether a calculated value is empty, use is-blank().",
					),
					path,
				});
			return;
		}
		case "match-all":
		case "match-none":
			return;
		case "exists":
		case "missing": {
			const origin = caseScope(ctx)?.caseType;
			if (expression.via.kind === "self") {
				errors.push(
					refusal(
						"relation-self",
						`'${expression.kind}' with 'via: self' is meaningless: every case has itself, so the predicate is identically true. Use 'self' inside a 'where' clause to express "no further traversal."`,
					),
				);
				return;
			}
			if (
				(expression.via.kind === "ancestor" ||
					expression.via.kind === "subcase") &&
				expression.via.searchUnqualified &&
				"profile" in ctx &&
				!serverOnlySearchSlot(ctx.profile)
			) {
				errors.push(
					refusal(
						"arm-unavailable",
						"These links can be checked across record types in a server Search condition.",
					),
				);
				return;
			}
			// A native direct link comparison uses the IDs recorded on the
			// relationship. It never reads a terminal case or its schema.
			if (
				expression.kind === "exists" &&
				expression.via.kind === "ancestor" &&
				expression.where?.kind === "eq" &&
				expression.where.left.kind === "term" &&
				expression.where.left.term.kind === "prop" &&
				expression.where.left.term.searchAncestorCaseId &&
				!("profile" in ctx && !serverOnlySearchSlot(ctx.profile))
			) {
				inferScalar(expression.where.right, ctx, errors, [
					"exists",
					"where",
					"right",
				]);
				return;
			}
			if (
				(expression.via.kind === "ancestor" ||
					expression.via.kind === "subcase") &&
				expression.via.searchUnqualified
			) {
				if (expression.where !== undefined)
					inferCondition(
						expression.where,
						relationWhereContext(
							ctx,
							expression.via,
							expression.via.kind === "ancestor"
								? expression.via.via.at(-1)?.throughCaseType
								: expression.via.ofCaseType,
						),
						errors,
						[expression.kind, "where"],
					);
				return;
			}
			if (origin === undefined) {
				errors.push(
					refusal(
						"relation-origin",
						`'${expression.kind}' requires an originating case type to anchor the relation walk; supply 'currentCaseType' on the type-checker context.`,
					),
				);
				return;
			}
			const destination = resolveRelationDestination(
				expression.via,
				origin,
				ctx.facts.caseTypes,
			);
			if (!destination.ok) {
				errors.push({
					path: [],
					code: destination.code,
					message: destination.message,
				});
				return;
			}
			if (expression.where !== undefined)
				inferCondition(
					expression.where,
					relationWhereContext(ctx, expression.via, destination.caseType),
					errors,
					[expression.kind, "where"],
				);
		}
	}
}

function inferTerm(
	term: Term,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	whole = false,
): NodeType | undefined {
	if ("profile" in ctx) {
		const unavailable =
			term.kind === "capture-link"
				? captureLinkAdmission(term, ctx, whole)
				: termAdmission(term, ctx);
		if (unavailable !== undefined) {
			errors.push({ ...unavailable, path });
			return undefined;
		}
	}
	const fail = (
		code: CheckErrorCode,
		message: string,
		reason?: string,
	): undefined => {
		errors.push({ ...refusal(code, message, reason), path });
		return undefined;
	};
	switch (term.kind) {
		case "literal":
			if (
				(term.serverNumber || term.searchJsonNumber || term.searchJsonData) &&
				"profile" in ctx &&
				!serverOnlySearchSlot(ctx.profile)
			)
				return fail(
					"arm-unavailable",
					"This number spelling is available in server Search conditions.",
					"server-number",
				);
			if (
				term.data_type === "datetime" &&
				typeof term.value === "string" &&
				(literalShape(term.value)?.fractionDigits ?? 0) > 3 &&
				(!("profile" in ctx) ||
					!serverOnlySearchSlot(ctx.profile) ||
					onDeviceContext(ctx) !== undefined)
			)
				errors.push(datetimePrecisionError(path));
			return scalar(
				literalType(term),
				typeof term.value === "number" ? "number" : "string",
			);
		case "choice": {
			if (!("profile" in ctx)) return scalar("text");
			const structuralChoices = ctx.form?.fields.get(term.field)?.choices;
			const options =
				structuralChoices?.kind === "inline"
					? structuralChoices.options
					: ctx.facts.options.get(term.field);
			if (
				options === undefined ||
				term.options.some(
					(uuid) => !options.some((option) => option.uuid === uuid),
				)
			)
				return fail(
					"unknown-form-field",
					"This choice no longer belongs to the question it names.",
				);
			const kind = ctx.form?.fields.get(term.field)?.kind;
			return scalar(
				kind === "multi_select"
					? "multi_select"
					: kind === "single_select"
						? "single_select"
						: "text",
				"string",
			);
		}
		case "form-case": {
			if (
				"form" in ctx &&
				ctx.form?.type === "registration" &&
				!ctx.form.ownCaseIdMinted &&
				ctx.form.readableCaseTypes.get(term.caseType)?.has(term.property)
			)
				return fail(
					"datum-not-supplied",
					"This form saves the case it creates through Save to Case, so CommCare keeps no session value with that case's id for this read. You can let Case Management hold the form's case, or remove this read.",
					"own-case-save-to-case",
				);
			if (
				!("form" in ctx) ||
				!ctx.form?.readableCaseTypes.get(term.caseType)?.has(term.property)
			)
				return fail(
					"property-scope",
					`Form record '${term.caseType}' is not available in this scope.`,
				);
			const unresolved = ctx.form.ancestorHopsUnresolved.get(term.caseType);
			if (unresolved !== undefined)
				return fail(
					"relation-ambiguous",
					unresolved.why.kind === "different-choices"
						? `Forms choose a '${unresolved.childType}' record under a '${unresolved.parentType}' record through different links (${unresolved.identifiers.join(", ")}). A formula follows one link and could read a different '${term.caseType}' record.`
						: unresolved.why.kind === "child-name"
							? `This app links a '${unresolved.childType}' record to its '${unresolved.parentType}' record under several names (${unresolved.identifiers.join(", ")}), and lists a '${unresolved.childType}' under its '${unresolved.parentType}' through '${unresolved.why.identifier}', which is not on every '${unresolved.childType}' it links, so a read of '${term.caseType}' would be blank, or another record than the one chosen, for some records.`
							: `This app links a '${unresolved.childType}' record to its '${unresolved.parentType}' record under several names (${unresolved.identifiers.join(", ")}), and no one of them is on every '${unresolved.childType}' it links, so a read of '${term.caseType}' could be blank or return a value from a different record.`,
					"ancestor-link-names",
				);
			return propertyType(term.caseType, term.property, ctx, fail, "casedb");
		}
		case "prop": {
			if (
				term.listedCase &&
				"slot" in ctx &&
				(ctx.slot.slot !== "case_list_column_expression" ||
					ctx.slot.member.branch !== "search-result" ||
					ctx.rows.length < 2 ||
					ctx.rows[0]?.kind !== "case" ||
					term.via !== undefined)
			)
				return fail(
					"row-scope",
					"This read needs the case whose Search results column is being calculated.",
					"case",
				);
			const row =
				term.listedCase && "profile" in ctx && ctx.rows[0]?.kind === "case"
					? ctx.rows[0]
					: caseScope(ctx);
			if (row === undefined && ctx.ruleSet === "form")
				return fail(
					"row-scope",
					"A record property needs a record row in scope.",
					"case",
				);
			if (
				row?.caseType !== undefined &&
				term.caseType !== undefined &&
				term.caseType !== row.caseType
			)
				return fail(
					"property-scope",
					`Property reference originating scope '${term.caseType}' must equal the current scope '${row.caseType}'.`,
				);
			const origin = term.caseType ?? row?.caseType;
			const rowRoot =
				row !== undefined && "root" in row && typeof row.root === "string"
					? row.root
					: undefined;
			if (
				(term.searchStoredKey || term.searchNameAlias || term.searchIndexKey) &&
				"profile" in ctx &&
				!searchesOnServer(ctx)
			)
				return fail(
					"arm-unavailable",
					"This property spelling is available in a server Search condition.",
					"saved-search-key",
				);
			// CommCare HQ's server search reaches a related record only through
			// the record type this app declares for the link (the CSQL relation
			// lift names it), so a condition it runs holds no reached read. A
			// Search menu's columns and order are refused by Search's own rule
			// (`searchRelatedCalculationCompatibility`).
			if (isPlainSearchNameRead(term) && searchesOnServer(ctx))
				return fail(
					"property-scope",
					SEARCH_NAME_READ_REFUSAL,
					"saved-name-in-search",
				);
			if (term.readReached && searchesOnServer(ctx))
				return fail(
					"relation-destination",
					"A search can't read whichever record a link reaches, of any type. You can read the parent through a link this app declares, or use this record's own information.",
					"reached-in-search",
				);
			if (
				term.readReached &&
				origin !== undefined &&
				term.via?.kind === "ancestor"
			)
				return nodes(
					reachedPropertyType(
						{ field: term.property, via: term.via.via },
						origin,
						ctx.facts.caseTypes,
					),
					"string",
					"one",
				);
			const destination = resolveRelationDestination(
				term.via,
				origin,
				ctx.facts.caseTypes,
			);
			if (
				(term.searchStoredKey ||
					term.searchIndexKey ||
					(term.property === "case_type" && searchesOnServer(ctx))) &&
				(destination.ok ||
					(origin === undefined &&
						(term.via === undefined || term.via.kind === "self")))
			)
				return nodes("text", "string");
			if (!destination.ok) {
				if (
					origin === undefined &&
					(term.via === undefined || term.via.kind === "self")
				) {
					if (isSearchOnlyCaseProperty(term.property))
						return searchOnlyProperty(term.property, ctx, fail, rowRoot);
					const type = Object.hasOwn(
						STANDARD_CASE_LIST_PROPERTY_DATA_TYPES,
						term.property,
					)
						? STANDARD_CASE_LIST_PROPERTY_DATA_TYPES[
								term.property as keyof typeof STANDARD_CASE_LIST_PROPERTY_DATA_TYPES
							]
						: undefined;
					return type === undefined
						? fail(
								"unknown-property",
								`Property '${term.property}' needs a known record type.`,
							)
						: systemDateNode(
								nodes(type, "string"),
								term.property,
								rowRoot,
								ctx,
							);
				}
				return fail(destination.code, destination.message);
			}
			return propertyType(
				destination.caseType,
				term.property,
				ctx,
				fail,
				rowRoot,
			);
		}
		case "input": {
			if (
				term.legacySearchInstance &&
				!("bindings" in ctx) &&
				!readsCurrentSearchAnswers(ctx.slot.slot) &&
				!isSearchChoiceSlot(ctx.slot.slot)
			)
				return fail(
					"unknown-search-input",
					"The older Search answer instance is available while the worker is searching.",
				);
			if (
				(term.relativeToAnswer || term.originalSearchContext) &&
				!("bindings" in ctx) &&
				((term.relativeToAnswer && term.originalSearchContext) ||
					term.legacySearchInstance ||
					term.supplier !== undefined ||
					ctx.slot.entity !== "module" ||
					ctx.slot.slot !== "search_input_validation_rule" ||
					ctx.slot.member.searchInputUuid !== term.searchInputUuid ||
					activeRowScope(ctx) !== undefined ||
					ctx.projectedNode !== undefined)
			)
				return fail(
					"unknown-search-input",
					"A current Search answer is available in that field's validation. To read it from another field, use its Search field reference.",
				);
			const input =
				"bindings" in ctx
					? searchInputIndex(ctx.bindings.knownInputs).first.get(
							term.searchInputUuid,
						)
					: searchInputIndex(ctx.profile.searchInputs)
							.supplied.get(term.supplier)
							?.get(term.searchInputUuid);
			return input === undefined
				? fail(
						"unknown-search-input",
						"This rule reads a Search field that is no longer on this case list. Pick a field that still exists, or remove the rule.",
					)
				: nodes(input.data_type ?? "text", "string");
		}
		case "session-user":
			/* Worker information the app declares is read by its identity
			 * (`session-user-property`), so a rename keeps the read and the
			 * reference index names it where a removal would leave it
			 * dangling; a read of a declared slug by name would do neither.
			 * The name-backed leaf is CommCare's own information. From the
			 * session it must be a key CommCare writes itself
			 * (`models.py::get_user_session_data`): the session holds a
			 * custom key only where the project space defines that field
			 * (`user_data.py::UserData.to_dict`), Core refuses a read of a
			 * key the device lacks (`XPathNodeset.unpack` on a path
			 * `DataInstance.hasTemplatePath` misses), and the setup list a
			 * publish shows names only the fields the app declares. The
			 * worker's record (`worker-record`) holds every property, `''`
			 * where unset, so its reads of other names stand. */
			if ([...ctx.facts.userPropertySlugs.values()].includes(term.field))
				return fail(
					"worker-property-read-by-name",
					`This reads the worker's “${term.field}” by its name, but “${term.field}” is worker information this app declares. You can read it as that worker information, so the read stays right when the information is renamed.`,
				);
			return term.source !== "worker-record" &&
				!BUILT_IN_USER_PROPERTY_SLUGS.has(term.field)
				? fail(
						"undeclared-worker-field",
						`This reads the worker's “${term.field}”, which this app doesn't declare as worker information. The setup list names only the worker information an app declares, for someone to add on CommCare HQ, and a phone stops where it reads a field its project space doesn't define. You can add “${term.field}” as worker information in App setup and read that instead.`,
					)
				: nodes("text", "string");
		case "session-context":
			// Core writes every context value as text; `drift` and
			// `window_width` name whole numbers (`SessionInstanceBuilder.addMetadata`).
			return term.field === "drift" || term.field === "window_width"
				? nodes("int", "string")
				: nodes("text", "string");
		case "session-context-nodes":
			return "profile" in ctx &&
				(isQueriedChoiceSlot(ctx.slot.slot) ||
					isSearchPromptDeviceExpression(ctx.slot.slot))
				? nodes("text", "string", "many")
				: fail(
						"row-scope",
						"These device values are available in a choice or Search screen calculation.",
					);
		case "session-user-property":
			return ctx.facts.userPropertySlugs.has(term.userPropertyUuid)
				? nodes("text", "string")
				: fail(
						"unknown-user-property",
						`Worker information '${term.userPropertyUuid}' is not available in this expression context.`,
					);
		case "field":
		case "form-node":
		case "repeat-row": {
			if ("bindings" in ctx) {
				if (isSubmissionCaseLeaf(term))
					return term.node.facet.role === "modified-at"
						? nodes("datetime", "date")
						: nodes("text", "string");
				if (
					term.kind !== "field" ||
					!ctx.bindings.formFieldTypes.has(term.uuid)
				)
					return fail(
						"unknown-form-field",
						"This reads a question that isn't available here. You can choose another question, or remove this reference.",
					);
				const data = ctx.bindings.formFieldTypes.get(term.uuid) ?? "text";
				const held = recordFieldHeld(term, ctx.bindings);
				return held === undefined ? scalar(data) : scalar(data, held);
			}
			const several =
				ctx.form === undefined
					? undefined
					: structuralSeveral(term, ctx, ctx.form);
			const form = ctx.form;
			const node: FormNodeRef = term.kind === "form-node" ? term.node : term;
			const graph =
				form === undefined
					? undefined
					: (ctx.formNodeGraph ?? formNodeGraph(form));
			if (form === undefined || graph === undefined || !graph.has(node))
				return fail(
					"unknown-form-field",
					isFormCaseEffectRead(node)
						? "This expression reads a part of a case change that is no longer available. You can update the case change or remove the reference."
						: "This reads a question that isn't available here. You can choose another question, or remove this reference.",
				);
			const nodePath = graph.path(node) ?? [];
			if (term.rootWildcard && term.spelling !== "absolute")
				return fail(
					"unknown-form-field",
					"A wildcard at the root needs an absolute path.",
				);
			let previousStep = term.spelling === "absolute" ? -1 : 0;
			for (const [index, filter] of (term.filters ?? []).entries()) {
				// The domain can validate the operation's existence and scope.
				// Physical case wrappers are checked by the form projection.
				if (
					ctx.formNodeGraph === undefined &&
					isFormCaseEffectRead(filter.step)
				)
					continue;
				const step = nodePath.findIndex(
					(candidate) => formNodeKey(candidate) === formNodeKey(filter.step),
				);
				if (step <= previousStep)
					errors.push({
						...refusal(
							"unknown-form-field",
							"This filter no longer names an ordered step on its form path.",
							"form-filter-step",
						),
						path: [...path, term.kind, "filters", index],
					});
				previousStep = step;
			}
			for (const child of expressionChildren(term, path))
				if (child.kind === "expression")
					inferAt(
						child.value,
						expressionChildContext(term, child, ctx),
						errors,
						child.path,
						ctx.profile.scope === "submission" ? "case-node-test" : undefined,
					);
			if (term.kind === "field") {
				const field = form.fields.get(term.uuid);
				if (field === undefined) return undefined;
				if (field.kind === "repeat")
					return severalNodes(nodes("repeat", "string"), several);
				if (field.kind === "group" || field.kind === "section")
					return severalNodes(
						{
							data: { nodes: "text", cardinality: "one", container: true },
							held: { nodes: "string" },
						},
						several,
					);
				const held =
					typeof field.held === "object" || field.held === "sequence"
						? "string"
						: field.held;
				const caseIdOf =
					field.choices?.kind === "cases" ? field.choices.caseType : undefined;
				if (field.kind === "hidden") {
					// Unknown has no opinion, but its bind still decides what Core holds.
					const hidden = nodes(field.type ?? ANY_TYPE, held, "one", caseIdOf);
					return severalNodes(
						ctx.facts.clockLost.has(term.uuid)
							? { ...hidden, clockLost: true }
							: hidden,
						several,
					);
				}
				if (field.type === undefined && ctx.ruleSet === "form")
					return several === undefined
						? undefined
						: severalNodes(nodes(ANY_TYPE), several);
				return severalNodes(
					nodes(field.type ?? "text", held, "one", caseIdOf),
					several,
				);
			}
			if (term.kind === "repeat-row") {
				if (term.attribute === "index") {
					// jr-insert sets a bound integer element in a count repeat.
					// Model iteration stores its index on an untyped attribute.
					const count =
						effectiveQueryRepeatPlacement(form, term.repeat) === "count";
					return severalNodes(
						nodes("int", count ? "number" : "string"),
						several,
					);
				}
				const query = form.expressionAt({
					entity: "field",
					uuid: term.repeat,
					slot: "ids_query",
				});
				return severalNodes(repeatRowIdType(query, ctx), several);
			}
			if (term.node.kind === "form-case-effect") {
				const facet = term.node.facet.role;
				if (facet === "modified-at")
					return severalNodes(nodes("datetime", "date"), several);
				if (facet === "property") return severalNodes(nodes(ANY_TYPE), several);
				return severalNodes(nodes("text", "string"), several);
			}
			if (term.node.kind === "form-child-path")
				return severalNodes(nodes(ANY_TYPE, "string", "many"), several);
			if (term.node.kind === "form-meta" && term.node.role !== "container") {
				if (term.node.role === "children")
					return nodes(ANY_TYPE, "string", "many");
				if (isFormMetadataClock(term.node.role))
					return nodes("datetime", "date");
				return nodes("text", "string");
			}
			if (
				term.node.kind === "form-root" ||
				term.node.role === "content" ||
				(term.node.kind === "form-meta" && term.node.role === "container")
			)
				return {
					data: { nodes: "text", cardinality: "one", container: true },
					held: { nodes: "string" },
				};
			if (term.node.kind === "repeat") {
				if (term.node.role === "query-ids")
					return severalNodes(nodes("text", "string"), several);
				if (
					term.node.role === "query-count" ||
					term.node.role === "query-position"
				)
					return severalNodes(nodes("int", "number"), several);
				// A count is a whole number (`repeatCountRefusal`), held under
				// its carrier's `xsd:int` or read directly as one.
				return severalNodes(nodes("int", "number"), several);
			}
			if (
				term.node.kind === "connect-learn" &&
				term.node.role === "time-estimate"
			)
				return nodes("int", "string");
			const slot = connectCalculationSlot(term.node);
			if (slot) return generatedCalculation(slot, ctx, several);
			return nodes("text", "string");
		}
		case "table-column": {
			if (term.lookupRowParentDepth) {
				const source = "slot" in ctx ? ctx.projectedLookupColumn : undefined;
				const type = lookupReadType(
					ctx.lookupTables.get(term.tableId),
					term.columnId,
				);
				return "slot" in ctx &&
					isQueriedChoiceSlot(ctx.slot.slot) &&
					source?.tableId === term.tableId &&
					source.parentRowDepth === term.lookupRowParentDepth &&
					!term.relativeToValue &&
					type !== undefined
					? nodes(type, "string")
					: fail(
							"lookup-table-scope",
							"Choose a column from the row that supplied this lookup value.",
						);
			}
			if (term.relativeToValue) {
				const source = "slot" in ctx ? ctx.projectedLookupColumn : undefined;
				const read = term.columnId;
				return source?.tableId === term.tableId &&
					typeof read !== "string" &&
					"columnId" in read &&
					read.columnId === source.columnId &&
					read.propertyId !== undefined &&
					read.where === undefined &&
					read.occurrence === undefined &&
					lookupReadType(ctx.lookupTables.get(term.tableId), read) === "text"
					? nodes("text", "string")
					: fail(
							"lookup-table-scope",
							"Choose a detail of the selected lookup value.",
						);
			}
			const row = activeRowScope(ctx);
			if (row?.kind !== "table" || row.tableId !== term.tableId)
				return fail(
					"lookup-table-scope",
					row?.kind !== "table"
						? "A lookup column is available only inside its table's filter."
						: "This rule reads a column from a different data table than the one it filters. A row rule can only read its own table's columns.",
				);
			const type = lookupReadType(
				ctx.lookupTables.get(row.tableId),
				term.columnId,
			);
			return type === undefined
				? fail(
						"unknown-lookup-column",
						"This rule reads a column its data table does not have. The column may have been removed, or the rule may point at the wrong table.",
					)
				: nodes(type, "string");
		}
		case "case-type":
			return readsRestoredTypeName(ctx) ||
				caseTypeIn(ctx.facts.caseTypes, term.caseType) !== undefined
				? scalar("text")
				: fail("unknown-case-type", `Unknown case type '${term.caseType}'.`);
		case "search-result-field": {
			const row = activeRowScope(ctx);
			if (
				!("profile" in ctx) ||
				!readsProjectSearchResults(ctx) ||
				row?.kind !== "case" ||
				!("root" in row) ||
				row.root === "casedb"
			)
				return fail(
					"row-scope",
					"A returned field needs a row from this menu’s project-space search.",
					"case",
				);
			const declared = row.caseType
				? casePropertyIn(ctx.facts.caseTypes, row.caseType, term.name)
				: undefined;
			return nodes(declared?.data_type ?? "text", "string");
		}
		case "restored-links": {
			const row = activeRowScope(ctx);
			return "slot" in ctx &&
				isQueriedChoiceSlot(ctx.slot.slot) &&
				row?.kind === "case" &&
				"root" in row &&
				row.root === "casedb"
				? nodes("text", "string", term.identifier ? "one" : "many")
				: fail("row-scope", "These links belong to a restored record.");
		}
		case "choice-row-node":
			if (term.detail === "children")
				return "slot" in ctx &&
					isQueriedChoiceSlot(ctx.slot.slot) &&
					activeRowScope(ctx)
					? nodes("text", "string", "many")
					: fail(
							"row-scope",
							"The wildcard needs a row whose child nodes it reads.",
						);
			if (term.detail === "search-field-name")
				return "slot" in ctx &&
					(isSearchChoiceSlot(ctx.slot.slot) ||
						readsCurrentSearchAnswers(ctx.slot.slot)) &&
					ctx.projectedNode === "search-field"
					? nodes("text", "string")
					: fail("row-scope", "This name belongs to a selected Search field.");
			return "slot" in ctx &&
				(!term.detail ||
					(term.detail === "group-key"
						? ctx.projectedNode === "group-detail"
						: ctx.projectedNode === "link")) &&
				(ctx.projectedNode ||
					(ctx.slot.slot !== "choice_rows" &&
						isQueriedChoiceSlot(ctx.slot.slot)))
				? nodes(ctx.projectedNode === "lookup-count" ? "int" : "text", "string")
				: fail("row-scope", "This expression reads one choice row.");
		case "search-field-nodes":
			return "slot" in ctx &&
				((!term.unavailable && isSearchChoiceSlot(ctx.slot.slot)) ||
					readsCurrentSearchAnswers(ctx.slot.slot)) &&
				(term.supplier === undefined ||
					(!term.legacySearchInstance &&
						ctx.searchChoiceSuppliers?.has(term.supplier)))
				? nodes("text", "string", term.unavailable ? "one" : "many")
				: fail(
						"row-scope",
						"These answers belong to the current Search screen.",
					);
		case "restored-property": {
			if (
				term.attribute &&
				!restoredCaseAttribute(term.name) &&
				!CASE_NODE_ATTRIBUTE_PROPERTIES.has(term.name) &&
				(!("slot" in ctx) || !choiceRowsAlwaysEmpty(ctx))
			) {
				return fail(
					"row-scope",
					`The worker's record has no @${term.name} attribute for this choice. You can read the property without @.`,
				);
			}
			if (term.parentRow)
				return "slot" in ctx &&
					ctx.projectedRestoredCase &&
					(!isSearchPromptConstraint(ctx.slot.slot) ||
						activeRowScope(ctx) === undefined) &&
					isSearchPromptDeviceExpression(ctx.slot.slot)
					? nodes("text", "string")
					: fail(
							"row-scope",
							"This read needs the case that holds the filtered property.",
						);
			const row = activeRowScope(ctx);
			return row?.kind === "case" &&
				"root" in row &&
				row.root === "casedb" &&
				"slot" in ctx &&
				(isQueriedChoiceSlot(ctx.slot.slot) ||
					isSearchPromptDeviceExpression(ctx.slot.slot) ||
					serverOnlySearchSlot(ctx.profile) ||
					(ctx.ruleSet === "form" &&
						!term.attribute &&
						restoredLeafType(term.name, false) !== undefined &&
						(row.caseType === undefined ||
							CASE_NODE_ATTRIBUTE_PROPERTIES.has(term.name))))
				? nodes("text", "string")
				: fail(
						"row-scope",
						"This property reads a restored record across record types.",
					);
		}
		case "case-row-type":
			return activeRowScope(ctx)?.kind === "case"
				? nodes("text", "string")
				: fail(
						"row-scope",
						"A record-type read needs a record row in scope.",
						"case",
					);
		case "case-index": {
			const row = activeRowScope(ctx);
			if (row?.kind !== "case")
				return fail(
					"row-scope",
					"A record relationship needs a record row in scope.",
					"case",
				);
			// The term retains the index's owner. A form querying cases
			// by that ID reads the type reached through the named link.
			if (
				ctx.ruleSet === "form" &&
				"form" in ctx &&
				ctx.form &&
				"root" in row &&
				row.root === "casedb"
			) {
				const target =
					term.caseType !== undefined && term.caseType === row.caseType
						? caseIndexTarget(
								row.caseType,
								term.identifier,
								ctx.facts.caseTypes,
							)
						: undefined;
				const id = nodes("text", "string", "one", target);
				return row.caseType !== undefined && term.caseType === row.caseType
					? { ...id, indexOwner: row.caseType }
					: id;
			}
			return nodes("text", "string", "one", term.caseType);
		}
		case "selected-case-row-id": {
			if (!("profile" in ctx)) return nodes("text", "string");
			const type = ctx.profile.selectedCaseRowType;
			return type === undefined
				? fail(
						"row-scope",
						"This ID is available while updating each selected case.",
						"selected-case-row-id",
					)
				: nodes("text", "string", "one", type);
		}
		case "session-datum": {
			if (!("profile" in ctx)) return undefined;
			const datum = term.datum;
			const caseIdOf =
				datum.kind === "selected-case"
					? ctx.facts.moduleCaseTypes.get(datum.module)
					: datum.kind === "new-case"
						? ctx.form === undefined
							? undefined
							: ctx.facts.moduleCaseTypes.get(ctx.form.moduleUuid)
						: datum.kind === "new-child-case"
							? datum.caseType
							: datum.kind === "worker-record"
								? "commcare-user"
								: undefined;
			return nodes("text", "string", "one", caseIdOf);
		}
		case "location-level":
			return ctx.facts.organizationLevels[term.levelUuid] === undefined
				? fail(
						"unknown-form-field",
						"This place level no longer exists.",
						"location-level",
					)
				: scalar("text");
		case "worker-group-field": {
			if (activeRowScope(ctx)?.kind !== "worker-group")
				return fail(
					"row-scope",
					"Group information needs a worker group in scope.",
					"worker-group",
				);
			return nodes(
				"text",
				"string",
				typeof term.field === "object" && term.field.key === undefined
					? "many"
					: "one",
			);
		}
		case "location-field": {
			if (activeRowScope(ctx)?.kind !== "location")
				return fail(
					"row-scope",
					"Place information needs a place row in scope.",
					"location",
				);
			const field = term.field;
			if (
				typeof field === "object" &&
				"level" in field &&
				ctx.facts.organizationLevels[field.level] === undefined
			)
				return fail(
					"unknown-form-field",
					"This place level no longer exists.",
					"location-level",
				);
			if (
				typeof field === "object" &&
				"property" in field &&
				"profile" in ctx &&
				!ctx.facts.locationProperties.has(field.property)
			)
				return fail(
					"unknown-form-field",
					"This piece of place information no longer exists.",
					"location-property",
				);
			if (typeof field === "object" && "profile" in ctx) {
				const name =
					"level" in field
						? ctx.facts.organizationLevels[field.level]?.code
						: ctx.facts.locationProperties.get(field.property)?.slug;
				if (name !== undefined && !isPortableName(name, ctx.platforms))
					return fail(
						"operation-context-value",
						`A worker platform for this app cannot read the place field "${name}". Choose another field or platform.`,
					);
			}
			return nodes("text", "string");
		}
		case "capture-link": {
			// The CommCare HQ address of the captured file: one for each answer
			// of the capture, so a capture in a repeat the slot is outside of
			// gives one per entry, as a read of its answer does.
			const link = nodes("text", "string");
			if (!("profile" in ctx) || ctx.form === undefined) return link;
			return severalNodes(
				link,
				structuralSeveral({ kind: "field", uuid: term.field }, ctx, ctx.form),
			);
		}
		case "fixed-location":
			return "profile" in ctx && ctx.profile.ownerValues
				? scalar("text")
				: fail(
						"operation-context-value",
						"A fixed place is available only as the complete value of a case-owner expression.",
					);
		case "owner-location-at-level": {
			if (!("profile" in ctx) || !ctx.profile.ownerValues)
				return fail(
					"operation-context-value",
					"An owner-to-place hop is available only as the complete value of a case-owner expression.",
				);
			const levels = ctx.facts.organizationLevels;
			const destination = levels[term.levelUuid];
			if (destination === undefined)
				return fail(
					"operation-context-value",
					"This owner hop points at an organization level that no longer exists.",
				);
			if (!destination.caseFlow.ownsCases)
				return fail(
					"operation-context-value",
					`The destination level '${destination.name}' does not own cases.`,
				);
			let ancestor =
				destination.parentLevelUuid === undefined
					? undefined
					: levels[destination.parentLevelUuid];
			const seen = new Set<string>([destination.uuid]);
			while (ancestor !== undefined && !ancestor.caseFlow.ownsCases) {
				if (seen.has(ancestor.uuid)) break;
				seen.add(ancestor.uuid);
				ancestor =
					ancestor.parentLevelUuid === undefined
						? undefined
						: levels[ancestor.parentLevelUuid];
			}
			if (ancestor === undefined || !ancestor.caseFlow.ownsCases)
				return fail(
					"operation-context-value",
					`The destination level '${destination.name}' has no case-owning level above it to match against the current owner.`,
				);
			if (
				ancestor !== undefined &&
				!isPortableName(ancestor.code, ctx.platforms)
			)
				return fail(
					"operation-context-value",
					`A worker platform for this app cannot follow the owner path through "${ancestor.code}". Choose another owner rule or platform.`,
				);
			return inferTerm(
				{ kind: "prop", caseType: term.ownerCaseType, property: "owner_id" },
				ctx,
				errors,
				path,
			) === undefined
				? undefined
				: scalar("text");
		}
	}
}

/**
 * The repeat a form read crosses: one on the read's path that its context
 * node is not inside, whose step carries no filter. Core contextualizes an
 * absolute read against its context only along their common path, and only
 * where the read's own step has no predicate (`TreeReference.java::contextualize`),
 * so a crossed repeat gives one node for every entry. The context is the
 * slot's source node for `current()`, else its lexical context node; a slot
 * with neither has every repeat crossed. Any filter on the crossed step leaves
 * the count to the data.
 */
function structuralSeveral(
	term: Extract<Term, { kind: "field" | "form-node" | "repeat-row" }>,
	ctx: ExpressionContext,
	form: FormExpressionFacts,
): StructuralSource | undefined {
	const graph = ctx.formNodeGraph ?? formNodeGraph(form);
	const base = term.spelling === "current" ? ctx.sourceNode : ctx.contextNode;
	const target = term.kind === "form-node" ? term.node : term;
	const selectionRow = graph.selectedCaseRow?.(target);
	if (
		selectionRow !== undefined &&
		(base === undefined ||
			!graph
				.path(base)
				?.some((node) => formNodeKey(node) === formNodeKey(selectionRow))) &&
		!term.filters?.some(
			({ step }) => formNodeKey(step) === formNodeKey(selectionRow),
		)
	)
		return { reason: "selected-cases", module: form.moduleUuid };
	if (
		term.kind === "form-node" &&
		term.spelling === "absolute" &&
		!term.filters?.length &&
		(graph.physicalMultiplicity?.(term.node) ?? 0) > 1
	)
		return { reason: "case-transaction-nodes" };
	const repeatsOn = (node: FormNodeRef | undefined): readonly Uuid[] =>
		node === undefined
			? []
			: (graph.path(node) ?? []).flatMap((step) =>
					step.kind === "field" &&
					step.role === undefined &&
					form.fields.get(step.uuid)?.kind === "repeat"
						? [step.uuid]
						: [],
				);
	const inside = new Set(repeatsOn(base));
	const filtered = new Set(
		(term.filters ?? []).flatMap((filter) =>
			filter.step.kind === "field" && filter.step.role === undefined
				? [filter.step.uuid]
				: [],
		),
	);
	const crossed = repeatsOn(term.kind === "form-node" ? term.node : term).find(
		(repeat) =>
			!inside.has(repeat) &&
			!filtered.has(repeat) &&
			!repeatHasAtMostOneRow(form, repeat),
	);
	return crossed === undefined
		? undefined
		: { reason: "repeat", repeat: crossed };
}

/** A generated node's type, from the calculation that supplies it. A
 * calculation that reads its own node comes back round to its outcome while
 * that is still being worked out, and reads it as unknown (`checked`). */
function generatedCalculation(
	slot: import("./types").FieldExpressionSlotRef,
	ctx: ExpressionContext,
	several: StructuralSource | undefined,
): NodeType | undefined {
	const expression = ctx.form?.expressionAt(slot);
	// A document being assembled can still hold the slot's source text.
	if (!isExpression(expression)) return undefined;
	const type = infer(expression, ctx).type;
	const data = scalarDataType(type?.data);
	if (type === undefined || data === undefined) return undefined;
	const held =
		typeof type.held === "object"
			? type.held.nodes
			: type.held === "sequence"
				? "string"
				: type.held;
	return severalNodes(nodes(data, held), several);
}
function propertyType(
	caseType: string,
	property: string,
	ctx: TypingContext,
	fail: (code: CheckErrorCode, message: string) => undefined,
	root?: string,
): NodeType | undefined {
	const device = onDeviceContext(ctx);
	if (device && !isPortableName(property, device.platforms))
		return fail(
			"operation-context-value",
			`A worker platform for this app cannot read the case property "${property}".`,
		);
	const type = caseTypeIn(ctx.facts.caseTypes, caseType);
	if (type === undefined)
		return fail("unknown-case-type", `Unknown case type '${caseType}'.`);
	const declared = casePropertyOf(type, property);
	if (declared === undefined && isSearchOnlyCaseProperty(property))
		return searchOnlyProperty(property, ctx, fail, root);
	if (isDeviceOnlyCaseProperty(property) && readByServerSearch(ctx, root))
		return fail("location-not-in-search", LOCATION_NOT_IN_SEARCH_MESSAGE);
	if (declared === undefined)
		return fail(
			"unknown-property",
			`Unknown property '${property}' on case type '${caseType}'.`,
		);
	return systemDateNode(
		nodes(
			declared.data_type ?? "text",
			"string",
			"one",
			property === "case_id" ? caseType : undefined,
		),
		property,
		root ?? "",
		ctx,
	);
}
export const LOCATION_NOT_IN_SEARCH_MESSAGE =
	"A case's location ID is kept on the device but not in CommCare's server search, so a search can't read it. A property of your own can hold the same value for searching.";
/**
 * Whether CommCare HQ's case search, rather than a device, answers this
 * read: a slot HQ's search evaluates (`CS`), or a row of a search's results,
 * which HQ builds from its search index. A device-only value
 * (`standardCaseProperties.ts::DEVICE_ONLY_CASE_PROPERTIES`) has no entry
 * there, so a read of it would find nothing on HQ while the case store, which
 * holds the column, would find the row.
 */
function readByServerSearch(
	ctx: TypingContext,
	root: string | undefined,
): boolean {
	if (root === "results" || root === "results:inline") return true;
	// A chosen case is the device's own row, which a device reads even in a
	// search (the query carries the value it found).
	if (root === "casedb") return false;
	return "profile" in ctx && ctx.profile.targets.has("CS");
}
export const CLOSED_ON_NOT_ON_DEVICE_MESSAGE =
	"Date closed is known only to CommCare's server search, so it can't be read here. Case status shows whether a case is closed.";
/**
 * A property only CommCare's server search reads (`closed_on`,
 * `standardCaseProperties.ts::SEARCH_ONLY_CASE_PROPERTY_DATA_TYPES`): a
 * date and time where no device evaluates the read, that is in a slot whose
 * targets exclude the form and the suite, on the search's own row or a case
 * related to it, and in no value a device works out first. A row of a query
 * of the device's cases, and every other slot, hold none. A
 * case store query has no slot: the gate decided it, and the store reads the
 * search's column.
 */
function searchOnlyProperty(
	property: SearchOnlyCaseProperty,
	ctx: TypingContext,
	fail: (code: CheckErrorCode, message: string) => undefined,
	root: string | undefined,
): NodeType | undefined {
	const type = SEARCH_ONLY_CASE_PROPERTY_DATA_TYPES[property];
	if (!("profile" in ctx)) return nodes(type, "string");
	return !ctx.profile.targets.has("SU") &&
		!ctx.profile.targets.has("XF") &&
		ctx.runsOnDevice !== true &&
		root !== "casedb" &&
		root !== "results:inline"
		? nodes(type, "string")
		: fail("closed-on-not-on-device", CLOSED_ON_NOT_ON_DEVICE_MESSAGE);
}
/**
 * How a row holds a system date. Core holds `date_opened` and
 * `last_modified` of a `casedb` row as the device's day
 * (`CaseChildElement.java`, `DateData`). Indexed Results do too. XML holds HQ's text,
 * `last_modified` its instant and `date_opened` its UTC day
 * (`V2CaseXMLGenerator.add_custom_properties`). A record row with no
 * instance root is the case store's, read as `casedb` holds it.
 */
function systemDateNode(
	node: NodeType,
	property: string,
	root: string | undefined,
	ctx: TypingContext,
): NodeType {
	if (property !== "date_opened" && property !== "last_modified") return node;
	const result = root === "results" || root === "results:inline";
	if (
		root === undefined ||
		root === "casedb" ||
		(result && "kind" in ctx && ctx.indexedSearchDates)
	)
		return { ...node, held: { nodes: "date" } };
	return result && property === "date_opened"
		? { ...node, dayText: "date_opened" }
		: node;
}
/** An attachment question starts blank. Web Apps clears a starting file name
 * as the form opens and submits nothing for it (the client sends
 * `clear_answer`), and Android looks for the named file in the form's own
 * folder and stops the form (`MediaWidget` raises "Failed to decrypt media"),
 * so any other starting value, a file name or an expression that can give
 * one, never reaches a submission. */
function captureDefaultRefusal(
	expression: Expression,
	ctx: ExpressionContext,
): CheckError | undefined {
	if (ctx.slot.entity !== "field") return undefined;
	const field = ctx.form?.fields.get(ctx.slot.uuid);
	if (field === undefined || !isCaptureFieldKind(field.kind)) return undefined;
	if (isBlankLiteral(expression)) return undefined;
	return refusal(
		"capture-default-not-blank",
		"An attachment question can't start with a file. Web Apps clears it as the form opens, and Android can't open the form. You can leave the starting value empty.",
	);
}

function checkChoiceDefault(
	expression: Expression,
	ctx: ExpressionContext,
	errors: CheckError[],
): void {
	if (ctx.slot.entity !== "field") return;
	const field = ctx.form?.fields.get(ctx.slot.uuid);
	const choices =
		field?.choices?.kind === "inline"
			? field.choices.options
			: ctx.facts.options.get(ctx.slot.uuid);
	if (choices === undefined && field?.kind !== "multi_select") return;
	const refusesDisplay =
		choices !== undefined &&
		ctx.alwaysPresentedStartingChoice === true &&
		ctx.platforms.length === 1 &&
		ctx.platforms[0] === "web-apps";
	const failing: CheckError[] = [];
	let canSucceed = false;
	visitAssignmentOutputs(
		expression,
		[],
		(output, path) => {
			if (output.kind !== "term" || output.term.kind !== "literal") {
				canSucceed = true;
				return;
			}
			const value = output.term.value;
			if (
				(typeof value !== "string" && typeof value !== "number") ||
				value === ""
			) {
				canSucceed = true;
				return;
			}
			const text = typeof value === "number" ? numericAnswerText(value) : value;
			const values =
				field?.kind === "multi_select" ? selectAnswerTokens(text) : [text];
			const malformed =
				ctx.initializesChoiceOnEntry === true && values.includes("");
			if (
				malformed ||
				(refusesDisplay &&
					choices !== undefined &&
					values.some(
						(answer) => !choices.some((option) => option.value === answer),
					))
			) {
				failing.push({
					path,
					code: "default-not-a-choice",
					message:
						"Choose one of this question's choices as its starting value.",
				});
			} else canSucceed = true;
		},
		"reachable",
	);
	if (!canSucceed) errors.push(...failing);
}

/** A Hidden Value can read as its first destination's wider type, or
 * have no single type. Each property that requires every result to fit
 * needs the original results, including which text spells an ISO day. */
function assignmentValues(
	output: Expression,
	ctx: ExpressionContext,
	type: ScalarType | undefined,
	destination: CasePropertyDataType,
): readonly {
	readonly type: ScalarType;
	readonly isoDateText: boolean;
}[] {
	const values: { type: ScalarType; isoDateText: boolean }[] = [];
	if (
		ctx.slot.slot === "case_operation_write_value" &&
		output.kind === "term" &&
		output.term.kind === "field" &&
		output.term.role === undefined
	) {
		const results = ctx.facts.submittedOutputs?.get(output.term.uuid);
		if (results?.length) {
			if (submitsBoolean(results)) return [{ type: "int", isoDateText: false }];
			if (FITTED_PROPERTY_TYPES.has(destination)) {
				// Only a complete list may replace the answer's ordinary type.
				// For a partial list keep checking both the known branches and
				// the original read, as for a wholly unresolved answer.
				let complete = true;
				for (const submitted of results) {
					const result = storageOutput(submitted, destination);
					if (result.blank) continue;
					if (result.type === undefined) complete = false;
					else
						values.push({ type: result.type, isoDateText: result.isoDateText });
				}
				if (complete) return values;
			}
		}
	}
	if (
		type !== undefined &&
		type !== ANY_TYPE &&
		!values.some((value) => value.type === type && !value.isoDateText)
	)
		values.push({ type, isoDateText: isIsoDateText(output) });
	return values;
}

function assignmentErrors(
	expression: Expression,
	ctx: ExpressionContext,
	destinations: readonly CasePropertyDataType[],
	errors: CheckError[],
	identifierText: boolean,
	textBesideNumber: boolean,
): void {
	assignmentRepresentationErrors(expression, [], "storage", ctx, errors);
	visitAssignmentOutputs(expression, [], (output, path) => {
		const node = infer(output, ctx, undefined, path.length === 0).type;
		if (node?.clockLost === true && destinations.includes("datetime"))
			errors.push({
				path,
				code: "expected-value",
				reason: "clock-lost",
				message:
					"This value has kept only the day of a date and time, so saving it here would record midnight instead of the moment. You can read the date and time from the question or value that first recorded it, or save it to a date property.",
			});
		const data = scalarDataType(node?.data);
		for (const destination of new Set(destinations)) {
			for (const { type, isoDateText } of assignmentValues(
				output,
				ctx,
				data,
				destination,
			)) {
				if (heldAsTextBesideNumber(textBesideNumber, type, destination))
					continue;
				if (
					!assignmentOutputFits(
						output,
						type,
						destination,
						ctx,
						identifierText,
						isoDateText,
						output === expression &&
							ctx.profile.expectation.kind === "assignment" &&
							ctx.profile.expectation.basicAnswer === true,
					)
				)
					errors.push({
						path,
						code: "expected-value",
						message: `Value branch resolves to '${describe(type)}', which cannot be stored as '${destination}'. Assignment compatibility follows storage representation, not comparison compatibility.`,
					});
			}
		}
	});
}

/** Whether a write slot's text-beside-a-number hold lets `type` past
 *  `destination` (`caseTypeFormula.ts::textHeldBesideNumber`). */
function heldAsTextBesideNumber(
	textBesideNumber: boolean,
	type: ScalarType,
	destination: CasePropertyDataType,
): boolean {
	return (
		textBesideNumber && type === "text" && NUMERIC_DATA_TYPES.has(destination)
	);
}

/** Whether one assignment output of `type` is stored as `destination`
 *  without the text-beside-a-number hold. */
function assignmentOutputFits(
	output: Expression,
	type: ScalarType,
	destination: CasePropertyDataType,
	ctx: ExpressionContext,
	identifierText: boolean,
	isoDateText = isIsoDateText(output),
	basicAnswer = false,
): boolean {
	// A question's answer saved as it is (`ruleSets.ts::isAnswerWriteAssignable`):
	// a date-and-time question saved to a day.
	const answerKind =
		output.kind === "term" &&
		output.term.kind === "field" &&
		output.term.filters === undefined &&
		output.term.role === undefined
			? ctx.form?.fields.get(output.term.uuid)?.kind
			: undefined;
	if (identifierText)
		return (
			isValueStorageAssignable(type, destination) ||
			(basicAnswer &&
				destination === "text" &&
				answerKind !== undefined &&
				basicScalarAnswer(answerKind) !== undefined &&
				type === caseDataTypeForFieldKind(answerKind))
		);
	const answerType =
		answerKind === undefined || answerKind === "hidden"
			? undefined
			: caseDataTypeForFieldKind(answerKind);
	return (
		(ctx.slot.slot === "case_operation_write_value" &&
			(destination === "int" || destination === "decimal") &&
			copiedNumericOutput(output, ctx, destination)) ||
		isWriteAssignable(type, destination, isoDateText) ||
		(answerType === type && isAnswerWriteAssignable(type, destination))
	);
}

/**
 * Whether a write slot's check lets `expression` through only by holding a
 * text value beside a number: an output that types as text which a numeric
 * destination the case may hold would refuse but for the hold
 * (`caseTypeFormula.ts::textHeldBesideNumber`). A number, a copied case
 * value, or a value of no known type never needs the hold.
 */
export function assignmentHeldAsTextBesideNumber(
	expression: Expression,
	ctx: ExpressionContext,
): boolean {
	const expectation = ctx.profile.expectation;
	if (
		expectation.kind !== "assignment" ||
		expectation.textBesideNumber !== true
	)
		return false;
	let held = false;
	const destinations = [...new Set(expectation.destinations)];
	visitAssignmentOutputs(expression, [], (output, path) => {
		if (held) return;
		const data = scalarDataType(
			infer(output, ctx, undefined, path.length === 0).type?.data,
		);
		held = destinations.some(
			(destination) =>
				NUMERIC_DATA_TYPES.has(destination) &&
				assignmentValues(output, ctx, data, destination).some(
					({ type }) => type === "text",
				) &&
				!assignmentOutputFits(
					output,
					"text",
					destination,
					ctx,
					expectation.identifierText === true,
				),
		);
	});
	return held;
}

/** A system date compared with a day: CommCare HQ's search reads the day in
 * the project space's time zone (`comparison.py::_create_system_datetime_query`),
 * where the day is a value and not another property of the row. */
function systemSearchCalendarComparison(
	left: Expression,
	right: Expression,
	rightType: ScalarType | undefined,
): boolean {
	return (
		left.kind === "term" &&
		left.term.kind === "prop" &&
		left.term.via === undefined &&
		SYSTEM_DAY_PROPERTIES.has(left.term.property) &&
		(rightType === "date" || isSearchSystemDateText(right, rightType)) &&
		!(right.kind === "term" && right.term.kind === "prop")
	);
}
function isComparisonNode(
	node: Expression,
): node is Extract<Expression, { kind: ComparisonKind }> {
	return (
		node.kind === "eq" ||
		node.kind === "neq" ||
		node.kind === "gt" ||
		node.kind === "gte" ||
		node.kind === "lt" ||
		node.kind === "lte"
	);
}
const SYSTEM_DAY_PROPERTIES: ReadonlySet<string> = new Set([
	"date_opened",
	"closed_on",
	"last_modified",
]);

function mixedDeviceNumber(left: ScalarType, right: ScalarType): boolean {
	// XPathPathExpr unpacks SelectMultiData as one space-separated string.
	// Core reads a Date as its local day number in a numeric comparison.
	const other = (type: ScalarType) =>
		TEXT_SHAPED_TYPES.has(type) || isDateOrDatetime(type);
	return (isNumeric(left) && other(right)) || (isNumeric(right) && other(left));
}

/** Save to Case runs a form expression. A numeric answer and a quoted
 * value need Core's actual comparison, even when their spellings differ.
 * An already portable equality keeps the ordinary record expression.
 * Search and other record slots keep their own comparison rules. */
export function submissionKeepsCoreComparison(
	expression: Extract<Expression, { kind: ComparisonKind }>,
	ctx: ExpressionContext,
): boolean {
	if (
		ctx.ruleSet !== "record" ||
		ctx.profile.scope !== "submission" ||
		!ctx.profile.targets.has("XF")
	)
		return false;
	const left = scalarDataType(typeOf(expression.left, ctx)?.data);
	const right = scalarDataType(typeOf(expression.right, ctx)?.data);
	if (
		left === undefined ||
		right === undefined ||
		!mixedDeviceNumber(left, right) ||
		isBlankLiteral(expression.left) ||
		isBlankLiteral(expression.right)
	)
		return false;
	if (expression.kind !== "eq" && expression.kind !== "neq") return true;
	return (
		coercedEquality(
			equalityOperand(expression.left, left),
			equalityOperand(expression.right, right),
		) === undefined
	);
}

function checkComparison(
	kind: ComparisonKind,
	left: Expression,
	right: Expression,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position: RecordPosition = "value",
	heldCoreComparison = false,
): void {
	const before = errors.length;
	const serverCompares =
		"profile" in ctx &&
		ctx.ruleSet === "record" &&
		serverOnlySearchSlot(ctx.profile) &&
		onDeviceContext(ctx) === undefined;
	if (!serverCompares) checkCaseStatusComparison(left, right, errors, path);
	const leftNode = inferAt(left, ctx, errors, [...path, "left"], position);
	const leftType = scalarDataType(leftNode?.data);
	const rightNode = inferAt(right, ctx, errors, [...path, "right"], position);
	const rightType = scalarDataType(rightNode?.data);
	if (leftType === undefined || rightType === undefined) return;
	if (
		serverCompares &&
		searchIndexedComparison(
			kind === "eq" || kind === "neq",
			left,
			leftType,
			right,
			rightType,
		)
	)
		return;
	if (serverCompares && systemSearchCalendarComparison(left, right, rightType))
		return;
	if (kind === "eq" || kind === "neq")
		checkCaseTypeLiteral(left, right, ctx, errors, path);

	if (kind !== "eq" && kind !== "neq") {
		if (isCaseRowType(left) || isCaseRowType(right)) {
			errors.push(caseTypeOrderingError(path));
			return;
		}
		if (
			"profile" in ctx &&
			ordersSearchText(ctx.slot.slot, kind, leftType, rightType)
		)
			return;
		const submissionNumber =
			heldCoreComparison &&
			"profile" in ctx &&
			ctx.profile.scope === "submission" &&
			mixedDeviceNumber(leftType, rightType);
		if (
			leftType === "time" ||
			rightType === "time" ||
			(submissionNumber &&
				(ordersClock(instantOperand(left, ctx, { literals: "shaped" })) ||
					ordersClock(instantOperand(right, ctx, { literals: "shaped" }))))
		) {
			errors.push({
				path,
				code: "time-ordering",
				message: TIME_ORDERING_MESSAGE,
			});
			return;
		}
		// A blank orders before or after nothing: a device reads it as no
		// number and answers no for every case, and CommCare HQ's search
		// refuses to order by it (`comparison.py::case_property_range_query`).
		// A branch node one of whose branches is blank orders the rows that
		// branch is chosen for as no value, and stays.
		if (isNullLiteral(left) || isNullLiteral(right)) {
			errors.push({
				path,
				code: "ordered-values",
				reason: "blank",
				message:
					"This orders a value against a blank, which is never before or after anything, so it is never true. You can check whether the value is blank instead.",
			});
			return;
		}
		if (submissionNumber) return;
		const leftOrdered = leftType === ANY_TYPE || ORDERED_TYPES.has(leftType);
		const rightOrdered = rightType === ANY_TYPE || ORDERED_TYPES.has(rightType);
		if (!leftOrdered || !rightOrdered) {
			errors.push({
				path,
				code: "ordered-values",
				message: `Operator '${kind}' requires ordered types (int, decimal, date, datetime); got '${describe(leftType)}' and '${describe(rightType)}'. Strings are not ordered.`,
			});
			return;
		}
	}

	// Admission checked the operands of a device comparison. Its operator
	// uses their actual held values, even where the declared types differ.
	if (heldCoreComparison) return;
	if (!typesCompatible(leftType, rightType)) {
		const coerced =
			kind === "eq" || kind === "neq"
				? coercedEquality(
						equalityOperand(left, leftType),
						equalityOperand(right, rightType),
					)
				: undefined;
		if (coerced === undefined)
			errors.push({
				path,
				code: "incompatible-values",
				...dateDatetimeReason(leftType, rightType),
				message: `Type mismatch: '${describe(leftType)}' and '${describe(rightType)}' are not comparable.`,
			});
		else if (searchesOnServer(ctx))
			errors.push(searchCoercionError(coerced, path));
	}
	if ((kind === "eq" || kind === "neq") && errors.length === before)
		selectionEqualityCheck(ctx, errors, left, leftType, [...path, "left"])?.(
			right,
			rightType,
			[...path, "right"],
		);
	const device = errors.length === before ? onDeviceContext(ctx) : undefined;
	if (device === undefined) return;
	// Without a finding here each side's inference held none, so its type at
	// a value position is the one the classification reads.
	const known = (value: Expression) =>
		value === left
			? leftNode
			: value === right
				? rightNode
				: typeOf(value, device);
	checkInstantComparison(
		kind,
		instantOperand(left, device, { typeOf: known }),
		instantOperand(right, device, { typeOf: known }),
		errors,
		path,
	);
}

/** An operand every value of which is a `null` literal: one itself, or a
 *  branch node (`coalesce(null)`) whose every branch ends with one. */
function isNullLiteral(expression: Expression): boolean {
	let blank = true;
	visitAssignmentOutputs(expression, [], (output) => {
		if (
			output.kind !== "term" ||
			output.term.kind !== "literal" ||
			output.term.value !== null
		)
			blank = false;
	});
	return blank;
}

function isCaseRowType(expression: Expression | undefined): boolean {
	return (
		expression?.kind === "term" && expression.term.kind === "case-row-type"
	);
}
function caseTypeOrderingError(path: CheckPath): CheckError {
	return {
		path,
		code: "case-type-ordering",
		message:
			"Case types can be compared only as equal or not equal. You can check whether the case type is one you choose.",
	};
}
/** A restore can contain case types maintained by another app or retired
 * from this app's catalog, so a query of the restored cases reads the stored
 * type name of any of them. A row whose type is one of the app's, such as
 * a case list's own row, holds only that type. */
function readsRestoredTypeName(ctx: TypingContext): boolean {
	const row = activeRowScope(ctx);
	return (
		row?.kind === "case" &&
		"root" in row &&
		row.root === "casedb" &&
		(row.caseType === undefined ||
			caseTypeIn(ctx.facts.caseTypes, row.caseType) === undefined)
	);
}

/** A text comparison uses a declared type outside the worker's restore. */
function checkCaseTypeLiteral(
	left: Expression,
	right: Expression,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
): void {
	for (const [row, other, side] of [
		[left, right, "right"],
		[right, left, "left"],
	] as const) {
		if (!isCaseRowType(row)) continue;
		const literal = directLiteral(other);
		if (literal !== undefined)
			caseTypeLiteralError(literal, ctx, errors, [...path, side]);
	}
}
function caseTypeLiteralError(
	literal: Literal,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
): void {
	if (
		typeof literal.value !== "string" ||
		literal.data_type !== undefined ||
		readsRestoredTypeName(ctx) ||
		caseTypeIn(ctx.facts.caseTypes, literal.value) !== undefined
	)
		return;
	errors.push({
		path,
		code: "unknown-case-type",
		message: `This app has no case type '${literal.value}'. Choose one of its case types.`,
	});
}

/** A date against a date and time: CommCare compares a date by its day and a
 * date and time by its moment (`XPathCmpExpr.evalRaw`, `FunctionUtils.toNumeric`). */
/** An `=`, `!=` or `in` operand as `ruleSets.ts::coercedEquality` reads it. */
function equalityOperand(
	expression: Expression,
	type: ScalarType,
): EqualityOperand {
	return expression.kind === "term" && expression.term.kind === "literal"
		? { type, literal: expression.term }
		: { type };
}

/**
 * Whether the slot is a condition CommCare HQ's server search reads (a search
 * field's condition, a searching list's filter). A device's coercions are not
 * yet read in HQ's search, so a comparison `coercedEquality` admits elsewhere
 * stays refused there.
 */
function searchesOnServer(ctx: TypingContext): boolean {
	return (
		"profile" in ctx &&
		ctx.ruleSet === "record" &&
		ctx.profile.targets.has("CS") &&
		ctx.profile.expectation.kind === "condition"
	);
}

function searchCoercionError(
	coerced: "integer-text" | "text-number",
	path: CheckPath,
): CheckError {
	return {
		path,
		code: "incompatible-values",
		reason: "search-coercion",
		message:
			coerced === "text-number"
				? "This compares text or a choice with a number. A device reads the text as a number, and Nova doesn't yet run that comparison in a search, which CommCare HQ's server runs. You can compare it with the value as text, such as = '1'."
				: "This compares a whole number with text. Nova doesn't yet run that comparison in a search, which CommCare HQ's server runs. You can compare it with the number itself, such as = 1.",
	};
}

function dateDatetimeReason(
	left: ScalarType,
	right: ScalarType,
): { readonly reason?: "date-datetime" } {
	return (left === "date" && right === "datetime") ||
		(left === "datetime" && right === "date")
		? { reason: "date-datetime" }
		: {};
}

/** Which leaf names a refusal, most specific first: a system date, a lost
 * clock, a date, an unreadable literal, then a value of another kind. */
function refusalRank(leaf: InstantLeaf): number {
	switch (leaf.class) {
		case "day-only":
			return 0;
		case "clock-lost":
			return 1;
		case "not-instant":
			return leaf.data === "date" ? 2 : 4;
		case "literal-instant":
			return 3;
		default:
			return 4;
	}
}
function unreadableDatetimeError(value: string, path: CheckPath): CheckError {
	return {
		path,
		code: "incompatible-values",
		reason: "unreadable-datetime",
		message: `This uses '${value}', which Nova can't read as a date and time. ${UNREADABLE_DATETIME_NEXT}`,
	};
}
function instantRefusal(
	leaf: InstantLeaf,
	kind: InstantComparisonKind,
	path: CheckPath,
): CheckError {
	const ordering = kind !== "eq" && kind !== "neq";
	const comparison = ordering ? "ordering" : "equality";
	switch (leaf.class) {
		case "day-only": {
			const instant = { comparison, property: leaf.property } as const;
			const copy = dayOnlyRefusalCopy(instant);
			return {
				path,
				code: "incompatible-values",
				reason: "day-only-on-device",
				instant,
				message: `This ${copy.asks}. ${copy.kept}${copy.consequence} ${copy.next}`,
			};
		}
		case "clock-lost":
			return {
				path,
				code: "incompatible-values",
				reason: "clock-lost",
				instant: {
					comparison,
					...(leaf.value.kind === "term" && leaf.value.term.kind === "field"
						? { field: leaf.value.term.uuid }
						: {}),
				},
				message:
					"This compares a value that has kept only the day of a date and time with a moment, so CommCare can't line the two up. You can compare the date and time from the question or value that first recorded it, or wrap both sides in date() to compare days.",
			};
		case "literal-instant":
			return unreadableDatetimeError(leaf.literal.value, path);
		case "not-instant":
			if (leaf.data === "date")
				return {
					path,
					code: "incompatible-values",
					reason: "date-datetime",
					message: DATE_DATETIME_MESSAGE,
				};
			break;
		default:
			break;
	}
	return ordering
		? {
				path,
				code: "incompatible-values",
				reason: "datetime-ordering",
				message: DATETIME_ORDERING_MESSAGE,
			}
		: {
				path,
				code: "incompatible-values",
				reason: "datetime-equality",
				message: DATETIME_EQUALITY_MESSAGE,
			};
}
/**
 * A comparison a device runs between two moments
 * (`instantOperand.ts::comparisonPlan`) whose sides include a value with no
 * moment to print: a casedb system date, which Core holds as the device's
 * day (`CaseChildElement.java::buildAndCacheInternalTree`, `DateData`), a
 * date and time whose clock is gone, a date, a literal no spelling reads or
 * of another kind, a value of unknown type holding neither text nor a typed
 * date, or a value of another known kind. The on-device emitter lowers
 * exactly these comparisons and cannot print the first six, so the slot is
 * refused here, wherever `toWire` prints the comparison
 * (`onDeviceContext`): in a slot a form or the suite evaluates, and in a
 * value a server search condition works out on a device first. One finding
 * per comparison, and none where the comparison already holds another.
 */
function checkInstantComparison(
	kind: InstantComparisonKind,
	left: InstantOperand,
	right: InstantOperand,
	errors: CheckError[],
	path: CheckPath,
): void {
	if (comparisonPlan(kind, left, right) !== "lowered") return;
	const leaves = [
		...unlowerableLeaves(left),
		...unlowerableLeaves(right),
		...otherKindLeaves(left),
		...otherKindLeaves(right),
	];
	const [leaf] = [...leaves].sort((a, b) => refusalRank(a) - refusalRank(b));
	if (leaf !== undefined) errors.push(instantRefusal(leaf, kind, path));
}
/** The branches of an operand that are values of a known kind other than a
 * date or a date and time (a number, a text answer, a choice): the lowering
 * prints them as themselves, which reads as no moment, so a comparison with
 * one is refused as a direct operand of that kind already is. A literal or a
 * value of unknown kind holds no such opinion. */
function otherKindLeaves(operand: InstantOperand): readonly InstantLeaf[] {
	return instantLeaves(operand).filter(
		(leaf) =>
			leaf.class === "not-instant" &&
			directLiteral(leaf.value) === undefined &&
			isKnown(leaf.data) &&
			!isDateOrDatetime(leaf.data),
	);
}
/** The context of an expression a device evaluates, where comparisons of
 * moments are lowered: every expression of a slot a form or the suite
 * evaluates, and a value of a server search condition a device works out
 * first (`ExpressionContext.runsOnDevice`). */
/**
 * On a device, the branches of a value-giving node where some give a day
 * through a `datetime-coerce` a device prints as `date()` and another gives a
 * date and time: the node then gives values of two types, as
 * `coalesce(now(), date(x))`, which it prints, does. A branch gives a day
 * where every value it can end with is such a coercion.
 */
function checkCoercedDayBranches(
	branches: readonly Expression[],
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
): void {
	const device = onDeviceContext(ctx);
	if (device !== undefined && branchesMixCoercedDays(branches, device))
		errors.push({
			path,
			code: "branch-values",
			message:
				"On a device this gives a date in one branch and a date and time in another, because CommCare keeps only the day of some of these values. You can give every branch a date and time, or turn every branch into a date.",
		});
}
function onDeviceContext(ctx: TypingContext): ExpressionContext | undefined {
	return "profile" in ctx &&
		(ctx.runsOnDevice === true ||
			ctx.profile.targets.has("XF") ||
			ctx.profile.targets.has("SU"))
		? ctx
		: undefined;
}
/** Each context as a device runs it: one object per context, so the outcomes
 * `checked` keeps by context are found again. No answer of the table: a
 * context holds its maker's own lookup index, which an answer would freeze,
 * and it is kept here by the context it is made from. */
const runningOnDevice = new WeakMap<ExpressionContext, ExpressionContext>();
/**
 * The instant findings of the values of a server search condition that a
 * device works out before the search runs (`searchRuntimeValues.ts`), in a
 * slot no form or suite evaluates: each such value is inferred again as one a
 * device evaluates, and every finding that adds is this slot's. Its other
 * findings are the slot's already, from its own inference.
 */
function searchRuntimeFindings(
	expression: Expression,
	ctx: ExpressionContext,
): readonly CheckError[] {
	const targets = ctx.profile.targets;
	if (
		!targets.has("CS") ||
		onDeviceContext(ctx) !== undefined ||
		ctx.profile.expectation.kind !== "condition"
	)
		return [];
	const found: CheckError[] = [];
	const key = (error: CheckError) =>
		JSON.stringify([error.path, error.code, error.reason ?? null]);
	walkSearchRuntimeValues(
		expression,
		ctx,
		(value, valueContext, path, within) => {
			let device = runningOnDevice.get(valueContext);
			if (device === undefined) {
				device = { ...valueContext, runsOnDevice: true };
				runningOnDevice.set(valueContext, device);
			}
			const position = within === "query" ? "condition" : "value";
			const served = new Map<string, number>();
			for (const error of infer(value, valueContext, position).errors)
				served.set(key(error), (served.get(key(error)) ?? 0) + 1);
			for (const error of infer(value, device, position).errors) {
				const count = served.get(key(error)) ?? 0;
				if (count > 0) served.set(key(error), count - 1);
				else found.push({ ...error, path: [...path, ...error.path] });
			}
		},
	);
	return found;
}

/**
 * The findings a node's place in a CommCare search query decides
 * (`csqlPositions.ts`) that are type facts, in a slot CommCare's server
 * search reads: a list of values' items share the type of the case value
 * they are compared with, and a read of the device's cases, a lookup
 * table's rows or the places is held for import and admitted only in a value
 * the device works out. Where a position alone decides (`epoch-days-not-whole`,
 * `raw-argument-not-evaluated`, `value-list-placement`) the finding is
 * `lib/commcare/csql/representability.ts`'s.
 */
function csqlFindings(
	root: Expression,
	ctx: ExpressionContext,
): readonly CheckError[] {
	if (
		ctx.ruleSet !== "record" ||
		!ctx.profile.targets.has("CS") ||
		ctx.profile.expectation.kind !== "condition"
	)
		return [];
	const positions = csqlPositions(root);
	const serverOnly = serverOnlySearchSlot(ctx.profile);
	const found: CheckError[] = [];
	const typeAt = (value: Expression, path: CheckPath) =>
		scalarDataType(
			typeOf(value, expressionContextAtPath(root, ctx, path))?.data,
		);
	const visit = (
		node: Expression,
		path: CheckPath,
		parent: { readonly node: Expression; readonly path: CheckPath } | undefined,
		inDeviceRows = false,
	): void => {
		const position = csqlPositionAt(positions, path);
		// A pattern may choose the query or a value Core sends. The candidate
		// row is unavailable even inside such a value. A query over restored
		// rows binds its own properties on the device.
		if (serverOnly && node.kind === "matches-pattern") {
			if (position !== "runtime" || (!inDeviceRows && readsSearchRow(node)))
				found.push(patternMatchUnavailable(path));
		}
		if (
			position === "runtime" &&
			node.kind === "term" &&
			node.term.kind === "literal" &&
			(node.term.serverNumber ||
				node.term.searchJsonNumber ||
				node.term.searchJsonData)
		)
			found.push({
				...refusal(
					"arm-unavailable",
					"This saved number spelling belongs in the server Search comparison. Use a Number in a calculation the device runs before Search.",
					"server-number",
				),
				path,
			});

		if (node.kind === "cases" && restoredCasePosition(node) !== undefined) {
			const carrier = parent && positionedRestoredSearchProperty(parent.node);
			if (position !== "runtime" || carrier === undefined)
				found.push({
					...refusal(
						"arm-unavailable",
						"Search can read one property from a restored case selected by position.",
						"restored-case-position-projection",
					),
					path,
				});
		}
		if (
			node.kind === "today" &&
			node.clock === "project-space" &&
			position === "runtime"
		) {
			found.push({
				...refusal(
					"arm-unavailable",
					"The search screen cannot read the project space’s day inside a device calculation.",
					"project-space-day",
				),
				path,
			});
		}
		if (node.kind === "value-list" && serverOnly)
			valueListItems(node, path, parent, typeAt, found);
		// HQ's own comparison rules hold where its search compares. A comparison
		// in a value the device works out is the device's, by its own rules.
		if (
			serverOnly &&
			!inDeviceRows &&
			position === "runtime" &&
			(node.kind === "in" || node.kind === "between")
		) {
			const at = expressionContextAtPath(root, ctx, path);
			const device = {
				...at,
				profile: {
					...at.profile,
					targets: new Set(["SU"] as const),
				},
			};
			if (node.kind === "in") checkIn(node, device, found, path);
			else checkBetween(node, device, found, path);
		}
		if (
			serverOnly &&
			!inDeviceRows &&
			position === "runtime" &&
			isComparisonNode(node)
		) {
			const leftType = typeAt(node.left, [...path, "left"]);
			const rightType = typeAt(node.right, [...path, "right"]);
			if (
				leftType !== undefined &&
				rightType !== undefined &&
				(searchIndexedComparison(
					node.kind === "eq" || node.kind === "neq",
					node.left,
					leftType,
					node.right,
					rightType,
				) !== undefined ||
					systemSearchCalendarComparison(node.left, node.right, rightType))
			) {
				const at = expressionContextAtPath(root, ctx, path);
				checkComparison(
					node.kind,
					node.left,
					node.right,
					{
						...at,
						profile: {
							...at.profile,
							targets: new Set(["SU"]),
						},
					},
					found,
					path,
					"value",
					node.heldCoreComparison,
				);
			}
		}
		if (
			serverOnly &&
			position !== "runtime" &&
			(HELD_SEARCH_READ_KINDS.has(node.kind) ||
				(node.kind === "count" && !isRelationPath(node.via))) &&
			!(node.kind === "project" && chosenCaseProject(node, ctx) !== undefined)
		)
			found.push({
				...refusal(
					"arm-unavailable",
					"A search reads this only in a value the device works out before the search runs.",
					node.kind,
				),
				path,
			});
		const deviceRows =
			inDeviceRows ||
			(position === "runtime" &&
				((node.kind === "cases" && node.source === "casedb") ||
					node.kind === "table-rows" ||
					node.kind === "locations" ||
					node.kind === "worker-groups"));
		for (const child of expressionChildren(node, path))
			if (child.kind === "expression")
				visit(child.value, child.path, { node, path }, deviceRows);
	};
	visit(root, [], undefined);
	return found;
}

function valueListItems(
	list: Extract<Expression, { kind: "value-list" }>,
	path: CheckPath,
	parent: { readonly node: Expression; readonly path: CheckPath } | undefined,
	typeAt: (value: Expression, path: CheckPath) => ScalarType | undefined,
	found: CheckError[],
): void {
	if (list.nativeJson || list.jsonParts) return;
	const comparison =
		parent?.node.kind === "eq" || parent?.node.kind === "neq"
			? parent.node
			: undefined;
	if (comparison === undefined || parent === undefined) return;
	const anchorSide =
		comparison.right === list
			? "left"
			: comparison.left === list
				? "right"
				: undefined;
	if (anchorSide === undefined) return;
	const anchorType = typeAt(comparison[anchorSide], [
		...parent.path,
		anchorSide,
	]);
	if (!isKnown(anchorType)) return;
	for (const [index, item] of list.items.entries()) {
		const itemPath: CheckPath = [...path, "items", index];
		const itemType = typeAt(item, itemPath);
		if (isKnown(itemType) && !typesCompatible(anchorType, itemType))
			found.push({
				path: itemPath,
				code: "incompatible-values",
				message: `Each value of the list needs to be the same kind as ${describe(anchorType)}, and this one is ${describe(itemType)}.`,
			});
	}
}
const isKnown = (type: ScalarType | undefined): type is ScalarType =>
	type !== undefined && type !== ANY_TYPE;
/**
 * Where a form comparison types an untyped string literal by the ISO date,
 * date-and-time or `HH:MM[:SS]` shape it spells, on each side: wherever the
 * comparison orders it, or where the other side has a type of its own and is
 * no literal. A literal branch of an `if`, `coalesce` or `switch` operand is
 * typed by its side's answer as a direct literal is
 * (`instantOperand.ts::comparisonOperands`).
 */
export function formLiteralsShaped(
	expression: Extract<
		Expression,
		{ kind: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" }
	>,
	leftType: ScalarType | undefined,
	rightType: ScalarType | undefined,
): { readonly left: boolean; readonly right: boolean } {
	const ordering = expression.kind !== "eq" && expression.kind !== "neq";
	return {
		left:
			ordering ||
			(isKnown(rightType) && directLiteral(expression.right) === undefined),
		right:
			ordering ||
			(isKnown(leftType) && directLiteral(expression.left) === undefined),
	};
}
/** A string literal's own type in a form comparison: its shape, where its
 * side is shaped (`formLiteralsShaped`). */
function comparisonOperandType(
	operand: Expression,
	type: ScalarType | undefined,
	shaped: boolean,
): ScalarType | undefined {
	const literal = directLiteral(operand);
	if (
		literal === undefined ||
		literal.data_type !== undefined ||
		typeof literal.value !== "string" ||
		!shaped
	)
		return type;
	return literalShape(literal.value)?.type ?? type;
}

/**
 * Both sides of a form comparison as the form rule set types them, from
 * each side's inferred type: an untyped string literal takes the type its
 * shape spells where its side is shaped (`formLiteralsShaped`).
 */
export function formComparisonOperandTypes(
	expression: Extract<
		Expression,
		{ kind: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" }
	>,
	leftType: ScalarType | undefined,
	rightType: ScalarType | undefined,
): {
	readonly left: ScalarType | undefined;
	readonly right: ScalarType | undefined;
} {
	const shaped = formLiteralsShaped(expression, leftType, rightType);
	return {
		left: comparisonOperandType(expression.left, leftType, shaped.left),
		right: comparisonOperandType(expression.right, rightType, shaped.right),
	};
}

/** What each side of a form comparison unpacks to in Core, where it is
 * known (`NodeType.held`). */
export interface ComparisonHeld {
	readonly left?: Held;
	readonly right?: Held;
}
/** A value Core holds as a Date: a date or date-and-time answer, `now()`,
 * `today()`, `date()` (`XPathPathExpr.unpackValue`, `DateData`,
 * `DateTimeData`). A date and time held as text (a case property, a table
 * column) is one Core reads through `FunctionUtils.toNumeric` as
 * NaN, since its text holds `T` and `:`, and through
 * `FunctionUtils.toString` as the whole text. */
function heldAsDate(held: Held | undefined): boolean {
	return (
		held === "date" ||
		(typeof held === "object" && "nodes" in held && held.nodes === "date")
	);
}
/** Whether Core holds `operand` as a Date: never a literal, which prints as
 * its text whatever type it names. */
function heldDate(operand: Expression, held: Held | undefined): boolean {
	return directLiteral(operand) === undefined && heldAsDate(held);
}
/** The held representation of a node type, where it states one. */
export function heldOf(
	node: NodeType | Pick<NodeType, "data" | "caseIdOf"> | undefined,
): Held | undefined {
	return node !== undefined && "held" in node ? node.held : undefined;
}

/**
 * Whether a form ordering is Core's own numeric ordering, printed as the
 * bare operator: `XPathCmpExpr.evalRaw` turns both sides into numbers
 * through `FunctionUtils.toNumeric`, which reads text as a number (or a
 * date's text as its day number, else NaN) and a Date as its day number
 * (`DateUtils.daysSinceEpoch`, the device's own day). Two such pairs are:
 *
 * - a text-like value (text, a choice) against anything but a clock or a
 *   date and time, which Core reads as a number;
 * - a date and time against a value of another known kind but a clock (a
 *   date, a number, text, a choice, a yes or no), which Core orders by the
 *   date and time's day where it holds a Date, and as NaN where it holds
 *   the date and time's text (a literal, a case property, a table column).
 *   Two dates and times keep Nova's comparison of moments
 *   (`instantOperand.ts::comparisonPlan`), and a value of unknown kind
 *   keeps the comparison its held value takes there.
 *
 * A clock on either side is refused apart: Core reads its text, which holds
 * `:`, as NaN (`time-ordering`). Which of these an author's text binds as
 * Core's ordering is `authorsDeviceNumericOrdering`'s.
 */
export function usesDeviceNumericOrdering(
	expression: {
		readonly kind: "gt" | "gte" | "lt" | "lte";
		readonly left: Expression;
		readonly right: Expression;
	},
	leftType: ScalarType | undefined,
	rightType: ScalarType | undefined,
): boolean {
	const { left, right } = formComparisonOperandTypes(
		expression,
		leftType,
		rightType,
	);
	if (left === "time" || right === "time") return false;
	if (left === "datetime" || right === "datetime")
		return left !== right && isKnown(left) && isKnown(right);
	return [left, right].some(
		(type) =>
			type === "text" || type === "single_select" || type === "multi_select",
	);
}

/**
 * Whether an author's ordering binds as Core's own numeric ordering: one
 * `usesDeviceNumericOrdering` holds whose every date and time Core holds as
 * a Date (`heldDate`), which Core orders by its day. A date and time held as
 * text orders as NaN, never true, so an author's ordering of one keeps
 * Nova's typed comparison and its refusal, which suggests `date()`; a
 * reading of CommCare HQ's source keeps Core's ordering wherever
 * `usesDeviceNumericOrdering` holds (`heldCoreOrdering`), so the worker's
 * answer is kept.
 */
function authorsDeviceNumericOrdering(
	expression: {
		readonly kind: "gt" | "gte" | "lt" | "lte";
		readonly left: Expression;
		readonly right: Expression;
	},
	leftType: ScalarType | undefined,
	rightType: ScalarType | undefined,
	held: ComparisonHeld,
): boolean {
	if (!usesDeviceNumericOrdering(expression, leftType, rightType)) return false;
	const { left, right } = formComparisonOperandTypes(
		expression,
		leftType,
		rightType,
	);
	return (
		(left !== "datetime" || heldDate(expression.left, held.left)) &&
		(right !== "datetime" || heldDate(expression.right, held.right))
	);
}

/**
 * Whether a comparison runs as Core's own numeric ordering, printed as the
 * bare operator. It is a fact of the operands' types where the comparison
 * stands, so it is worked out wherever the comparison is checked, printed
 * or read, and never stored: an operand retyped later changes it with
 * nothing to keep in step. A form ordering is Core's where an author's text
 * binds it so (`authorsDeviceNumericOrdering`, a literal operand typed by
 * its shape alone), and, where `usesDeviceNumericOrdering` still holds, where
 * a reading of CommCare HQ's source kept Core's ordering
 * (`heldCoreOrdering`), the one fact an author's text cannot restate.
 */
export function coreNumericOrdering(
	expression: Expression,
	ctx: TypingContext,
): boolean {
	if (
		ctx.ruleSet !== "form" ||
		(expression.kind !== "gt" &&
			expression.kind !== "gte" &&
			expression.kind !== "lt" &&
			expression.kind !== "lte")
	)
		return false;
	return coreNumericOrderingOf(
		{ ...expression, kind: expression.kind },
		typeOf(expression.left, ctx),
		typeOf(expression.right, ctx),
	);
}
/** An ordering, as `coreNumericOrdering` reads one. */
export interface FormOrdering {
	readonly kind: "gt" | "gte" | "lt" | "lte";
	readonly left: Expression;
	readonly right: Expression;
	readonly heldCoreOrdering?: true;
}
function coreNumericOrderingOf(
	expression: FormOrdering,
	leftNode: NodeType | Pick<NodeType, "data" | "caseIdOf"> | undefined,
	rightNode: NodeType | Pick<NodeType, "data" | "caseIdOf"> | undefined,
): boolean {
	const leftType = scalarDataType(leftNode?.data);
	const rightType = scalarDataType(rightNode?.data);
	if (!usesDeviceNumericOrdering(expression, leftType, rightType)) return false;
	if (expression.heldCoreOrdering) return true;
	const literal = (operand: Expression) =>
		operand.kind === "term" && operand.term.kind === "literal";
	return authorsDeviceNumericOrdering(
		expression,
		literal(expression.left) ? undefined : leftType,
		literal(expression.right) ? undefined : rightType,
		{ left: heldOf(leftNode), right: heldOf(rightNode) },
	);
}
/**
 * Whether a reading of CommCare HQ's source keeps Core's own ordering that
 * an author's same text would not bind (`coreNumericOrdering`): a date and
 * time Core holds as text, or a literal Nova's typed ordering reads as no
 * number or no moment. Only such a reading stores `heldCoreOrdering`.
 */
export function readingHoldsCoreOrdering(
	expression: FormOrdering,
	leftNode: NodeType | Pick<NodeType, "data" | "caseIdOf"> | undefined,
	rightNode: NodeType | Pick<NodeType, "data" | "caseIdOf"> | undefined,
): boolean {
	const authored = {
		kind: expression.kind,
		left: expression.left,
		right: expression.right,
	};
	return (
		usesDeviceNumericOrdering(
			authored,
			scalarDataType(leftNode?.data),
			scalarDataType(rightNode?.data),
		) && !coreNumericOrderingOf(authored, leftNode, rightNode)
	);
}

const DATE_DATETIME_MESSAGE =
	"This compares a date with a date and time. CommCare compares a date by its day and a date and time by its moment, so the two don't line up. You can wrap the date and time in date() to compare days.";
const DATETIME_ORDERING_MESSAGE =
	"This orders a date and time against a value that isn't one. CommCare can only order two dates and times by their moment. You can compare it with another date and time, or wrap it in date() to compare days.";
const DATETIME_EQUALITY_MESSAGE =
	"This compares a date and time with a value that isn't one, so the two never match. You can compare it with another date and time, or check whether it's blank.";

/** Core unpacks TimeData as wall-clock text. A branch offering one is
 * still a clock operand even when another branch gives a number or day. */
function ordersClock(side: InstantOperand): boolean {
	return instantLeaves(side).some((leaf) => {
		if (leaf.class !== "not-instant") return false;
		if (leaf.data === "time") return true;
		const value = directLiteral(leaf.value)?.value;
		return typeof value === "string" && value.includes(":");
	});
}

/**
 * The form rule set's comparison refusals, one finding per comparison, in
 * order: none for Core's own numeric ordering (`coreNumericOrdering`);
 * then, for Nova's typed comparison, a time ordered (Core orders by `toNumeric`,
 * and a time is text, so NaN), a date ordered against a date and time, a
 * date and time ordered against a value that is none, a provably
 * non-numeric literal in an ordering, and the instant comparisons a device
 * lowers. An equality is Core's (`XPathEqExpr.testEquality`) wherever it
 * prints as the bare operator: a date against a date and time, and a yes
 * or no against any value, are held.
 */
function checkFormComparison(
	expression: Extract<
		Expression,
		{ kind: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" }
	>,
	ctx: TypingContext,
	errors: CheckError[],
	/** The findings before this comparison's operands were read: one held
	 * by an operand or by this comparison withholds its instant refusal, a
	 * finding of anything else never does. */
	before: number,
): void {
	const ordering = expression.kind !== "eq" && expression.kind !== "neq";
	if (
		ordering &&
		"profile" in ctx &&
		(expression.heldCoreComparison || expression.heldCoreOrdering)
	) {
		const sides = comparisonOperands(expression, ctx);
		if (ordersClock(sides.left) || ordersClock(sides.right)) {
			errors.push(refusal("time-ordering", TIME_ORDERING_MESSAGE));
			return;
		}
	}
	// Admission checks the source operator and inferNode checks its operands.
	// A quoted timestamp here remains text, even with a long fraction.
	// Core's XPathCmpExpr reads that text as NaN and XPathEqExpr keeps its
	// spelling. Neither operation needs a millisecond instant.
	if (expression.heldCoreComparison) return;
	const leftNode = infer(expression.left, ctx).type;
	const rightNode = infer(expression.right, ctx).type;
	const leftType = scalarDataType(leftNode?.data);
	const rightType = scalarDataType(rightNode?.data);
	// Core's own numeric ordering prints as the bare operator and runs as
	// `XPathCmpExpr` runs it, so no rule of Nova's typed comparison of
	// moments applies to it.
	if (
		expression.kind !== "eq" &&
		expression.kind !== "neq" &&
		coreNumericOrderingOf(
			{ ...expression, kind: expression.kind },
			leftNode,
			rightNode,
		)
	)
		return;
	const { left, right } = formComparisonOperandTypes(
		expression,
		leftType,
		rightType,
	);
	if (left === "datetime")
		datetimeLiteralPrecision(expression.left, ["left"], errors, true);
	if (right === "datetime")
		datetimeLiteralPrecision(expression.right, ["right"], errors, true);
	if (ordering && (left === "time" || right === "time")) {
		errors.push(refusal("time-ordering", TIME_ORDERING_MESSAGE));
		return;
	}
	// An ordering of a date against a date and time that is not Core's own
	// numeric ordering would compare moments, where the date names none:
	// date() on the date-and-time side makes both sides dates. An equality
	// of the two prints as the bare operator, which Core answers by each
	// side's day where the date and time is a Date (`XPathEqExpr.testEquality`
	// compares the two as text, and `FunctionUtils.toString` writes a Date as
	// its ISO day), so it is held; a date and time held as text is compared
	// whole and never equals a day, and one a device would lower is refused
	// with the instant comparisons below.
	const datetimeDate =
		left === "datetime"
			? heldDate(expression.left, heldOf(leftNode))
			: heldDate(expression.right, heldOf(rightNode));
	if (
		(ordering || !datetimeDate) &&
		((left === "date" && right === "datetime") ||
			(left === "datetime" && right === "date"))
	) {
		errors.push(
			refusal("incompatible-values", DATE_DATETIME_MESSAGE, "date-datetime"),
		);
		return;
	}
	const notDatetime = (type: ScalarType | undefined) =>
		isKnown(type) && type !== "datetime" && type !== "date";
	if (
		ordering &&
		((left === "datetime" && notDatetime(right)) ||
			(right === "datetime" && notDatetime(left)))
	) {
		errors.push(
			refusal(
				"incompatible-values",
				DATETIME_ORDERING_MESSAGE,
				"datetime-ordering",
			),
		);
		return;
	}
	// A yes or no compared with a value of another kind is held: Core
	// compares as booleans when either side is one
	// (`XPathEqExpr.java::testEquality`), turning the other through
	// `FunctionUtils.toBoolean` (a number is true when it isn't zero or NaN,
	// text when it isn't blank, a date always), and the bare operator Nova
	// prints is the one Core runs.
	// A literal its shape types is a date or a date and time, not a number
	// written as text (`FunctionUtils.toNumeric` reads date text as its day).
	if (ordering) {
		if (left === leftType) numericLiteral(expression.left, ["left"], errors);
		if (right === rightType)
			numericLiteral(expression.right, ["right"], errors);
	}
	// A string literal shaped as a date and time is one where the comparison
	// types it so, a branch's as a direct one's
	// (`instantOperand.ts::comparisonOperands`).
	if (!("profile" in ctx)) return;
	const sides = comparisonOperands(expression, ctx, {
		typeOf: (value) =>
			value === expression.left
				? leftNode
				: value === expression.right
					? rightNode
					: typeOf(value, ctx),
	});
	// A branch literal names a moment to the millisecond as a direct one does.
	for (const [side, operand] of [
		["left", sides.left],
		["right", sides.right],
	] as const)
		if (operand.kind !== "leaf" && hasFineFormTimestamp(operand)) {
			errors.push(datetimePrecisionError([side]));
			return;
		}
	if (errors.length !== before || onDeviceContext(ctx) === undefined) return;
	checkInstantComparison(expression.kind, sides.left, sides.right, errors, []);
}

/** A date and time names one millisecond in every target, so a literal with
 * more than three fraction digits names none of them exactly. */
function datetimeLiteralPrecision(
	expression: Expression,
	path: CheckPath,
	errors: CheckError[],
	untypedOnly: boolean,
): void {
	const literal = directLiteral(expression);
	if (
		literal === undefined ||
		typeof literal.value !== "string" ||
		(untypedOnly && literal.data_type !== undefined)
	)
		return;
	const shape = literalShape(literal.value);
	if (shape?.type === "datetime" && shape.fractionDigits > 3)
		errors.push(datetimePrecisionError(path));
}
function datetimePrecisionError(path: CheckPath): CheckError {
	return {
		path,
		code: "datetime-literal-precision",
		reason: "datetime-literal-precision",
		message:
			"CommCare compares times to the millisecond, and this time is finer than that. You can choose a time to the millisecond, second or minute.",
	};
}

const CASE_STATUS_VALUES = new Set(["open", "closed"]);

function directProperty(expression: Expression): string | undefined {
	return expression.kind === "term" &&
		(expression.term.kind === "prop" || expression.term.kind === "form-case")
		? expression.term.property
		: undefined;
}

function directLiteral(expression: Expression): Literal | undefined {
	return expression.kind === "term" && expression.term.kind === "literal"
		? expression.term
		: undefined;
}

function invalidCaseStatusLiteral(literal: Literal): boolean {
	return (
		typeof literal.value !== "string" || !CASE_STATUS_VALUES.has(literal.value)
	);
}

function checkCaseStatusComparison(
	left: Expression,
	right: Expression,
	errors: CheckError[],
	path: CheckPath,
): void {
	const candidate =
		directProperty(left) === "status"
			? { literal: directLiteral(right), slot: "right" }
			: directProperty(right) === "status"
				? { literal: directLiteral(left), slot: "left" }
				: undefined;
	if (candidate?.literal === undefined) return;
	if (!invalidCaseStatusLiteral(candidate.literal)) return;
	errors.push({
		path: [...path, candidate.slot],
		code: "case-status-value",
		message:
			"The built-in case status can only be compared with 'open' or 'closed'. Use 'open' for an active case, or declare a separate property for program-specific workflow states",
	});
}

/** The values Core can return as a selection or a choice. Follow only result
 * branches and the arguments calls such as sleep() return unchanged. */
function visitSelectionOutputs(
	value: Expression,
	path: CheckPath,
	visit: (output: Expression, path: CheckPath) => void,
): void {
	if (value.kind === "term") {
		visit(value, path);
		return;
	}
	visitAssignmentOutputs(value, path, (output, at) => {
		if (output.kind === "call") {
			const passed = FUNCTION_REGISTRY.get(output.fn)?.passThrough?.(
				output.args.length,
			);
			if (passed?.size) {
				for (const i of passed) {
					const arg = output.args[i];
					if (arg)
						visitSelectionOutputs(arg, [...at, "call", "args", i], visit);
				}
				return;
			}
		}
		visit(output, at);
	});
}

/** Core's XPathEqExpr.testEquality reads both operands as numbers when
 * either is a number. An annotation can't quote a numeric choice code.
 * A branch returning text can hide a multi-select answer in another branch.
 * For in and switch the same subject is compared with each alternative. */
function selectionEqualityCheck(
	ctx: TypingContext,
	errors: CheckError[],
	subject: Expression,
	type: ScalarType | undefined,
	path: CheckPath,
) {
	if (
		type === undefined ||
		(isKnown(type) && !TEXT_SHAPED_TYPES.has(type)) ||
		ctx.ruleSet !== "record" ||
		(searchesOnServer(ctx) && onDeviceContext(ctx) === undefined)
	)
		return;
	function operand(value: Expression, data: ScalarType, at: CheckPath) {
		let multiple = data === "multi_select";
		const numbers: CheckPath[] = [];
		visitSelectionOutputs(value, at, (output, location) => {
			// Bare numbers in a Text comparison already follow the
			// text-to-number conversion. An annotation can hide that need.
			const literal = directLiteral(output);
			if (
				typeof literal?.value === "number" &&
				literal.data_type !== undefined &&
				TEXT_SHAPED_TYPES.has(literal.data_type)
			)
				numbers.push(location);
			if (output !== value && !multiple)
				multiple =
					scalarDataType(infer(output, ctx).type?.data) === "multi_select";
		});
		return { multiple, numbers };
	}
	const left = operand(subject, type, path);
	return (value: Expression, data: ScalarType, at: CheckPath) => {
		const right = operand(value, data, at);
		if (!left.multiple && !right.multiple) return;
		for (const location of [...left.numbers, ...right.numbers])
			errors.push({
				path: location,
				code: "incompatible-values",
				message:
					"A number can make different choice codes like '01' and '1' match. You can put the code in quotes to compare the whole answer as text.",
			});
		// A repeated subject gets one finding per number across all alternatives.
		left.numbers.length = 0;
	};
}

function checkIn(
	p: Extract<Expression, { kind: "in" }>,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position: OperandPosition = "value",
): void {
	const before = errors.length;
	const leftPath = [...path, "left"];
	const leftType = inferScalar(p.left, ctx, errors, leftPath, position);
	if (leftType === undefined) return;
	const checkChoice = selectionEqualityCheck(
		ctx,
		errors,
		p.left,
		leftType,
		leftPath,
	);
	for (let i = 0; i < p.values.length; i++) {
		const beforeValue = errors.length;
		const value = p.values[i];
		const valuePath = [...path, "values", i];
		if (isCaseRowType(p.left) && value.kind === "literal")
			caseTypeLiteralError(value, ctx, errors, valuePath);
		if (
			directProperty(p.left) === "status" &&
			value.kind === "literal" &&
			invalidCaseStatusLiteral(value)
		) {
			errors.push({
				path: valuePath,
				code: "case-status-value",
				message:
					"The built-in case status membership values can only be 'open' or 'closed'. Use 'open' for an active case, or declare a separate property for program-specific workflow states",
			});
			continue;
		}
		const valType = inferOperand(value, ctx, errors, valuePath, position);
		if (valType === undefined) continue;
		if (
			"profile" in ctx &&
			ctx.ruleSet === "record" &&
			serverOnlySearchSlot(ctx.profile) &&
			searchIndexedComparison(
				true,
				p.left,
				leftType,
				termExpression(value),
				valType,
			)
		)
			continue;
		if (!typesCompatible(leftType, valType)) {
			const coerced = coercedEquality(
				equalityOperand(p.left, leftType),
				equalityOperand(termExpression(value), valType),
			);
			if (coerced === undefined)
				errors.push({
					path: valuePath,
					code: "incompatible-values",
					...dateDatetimeReason(leftType, valType),
					message: `Type mismatch: literal '${describe(valType)}' is not comparable with property type '${describe(leftType)}'.`,
				});
			else if (searchesOnServer(ctx))
				errors.push(searchCoercionError(coerced, valuePath));
		}
		if (errors.length === beforeValue)
			checkChoice?.(termExpression(value), valType, valuePath);
	}
	// Each member is an equality with the left operand (`fromExpression.ts`).
	const device = errors.length === before ? onDeviceContext(ctx) : undefined;
	if (device === undefined) return;
	const left = instantOperand(p.left, device);
	for (const [index, value] of p.values.entries())
		checkInstantComparison(
			"eq",
			left,
			instantOperand(termExpression(value), device),
			errors,
			[...path, "values", index],
		);
}

function checkWithinDistance(
	p: Extract<Expression, { kind: "within-distance" }>,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position: OperandPosition = "value",
): void {
	const serverOnly =
		searchesOnServer(ctx) && onDeviceContext(ctx) === undefined;
	for (const [slot, spelling] of [
		["center", p.centerSpelling],
		["distance", p.radiusSpelling],
	] as const) {
		if (spelling === "as-written" && !serverOnly)
			errors.push({
				path: [...path, slot],
				code: "arm-unavailable",
				message:
					"Reading the distance or coordinates as written belongs in a server Search condition.",
			});
	}
	// A value in place of the radius or the unit: HQ reads the
	// radius with `float()` and the unit as one of its nine names.
	if (typeof p.distance !== "number") {
		const distance = inferScalar(
			p.distance,
			ctx,
			errors,
			[...path, "distance"],
			position,
		);
		const acceptsText =
			p.radiusSpelling === "as-written" &&
			serverOnly &&
			(distance === "text" || distance === "single_select");
		if (isKnown(distance) && !isNumeric(distance) && !acceptsText)
			errors.push({
				path: [...path, "distance"],
				code: "distance-not-numeric",
				message: `The distance needs to be a number, and this value is ${describe(distance)}. You can choose a number value.`,
			});
	}
	if (typeof p.unit !== "string") {
		const unit = inferScalar(p.unit, ctx, errors, [...path, "unit"], position);
		if (isKnown(unit) && unit !== "text" && unit !== "single_select")
			errors.push({
				path: [...path, "unit"],
				code: "distance-unit-type",
				message: `The distance unit needs to be text naming a unit, like miles or meters, and this value is ${describe(unit)}. You can choose a text value or a single choice.`,
			});
	}
	const literalSearchKey =
		p.property.searchIndexKey !== undefined &&
		searchesOnServer(ctx) &&
		onDeviceContext(ctx) === undefined;
	const propType = inferOperand(
		p.property,
		ctx,
		errors,
		[...path, "property"],
		position,
	);
	if (!literalSearchKey && propType !== undefined && propType !== "geopoint") {
		errors.push({
			path: [...path, "property"],
			code: "location-value",
			message: `within-distance requires a geopoint property; got '${describe(propType)}'.`,
		});
	}
	const centerType = inferScalar(
		p.center,
		ctx,
		errors,
		[...path, "center"],
		position,
	);
	if (
		centerType !== undefined &&
		centerType !== "geopoint" &&
		centerType !== "text"
	) {
		errors.push({
			path: [...path, "center"],
			code: "location-value",
			message: `within-distance center must resolve to a geopoint or a text-encoded coordinate string; got '${describe(centerType)}'.`,
		});
	}
}

function checkMatch(
	p: Extract<Expression, { kind: "match" }>,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position: OperandPosition = "value",
): void {
	const searchOnly =
		searchesOnServer(ctx) && onDeviceContext(ctx) === undefined;
	const propType = inferOperand(
		p.property,
		ctx,
		errors,
		[...path, "property"],
		position,
	);
	const allowList = MATCH_PROPERTY_TYPES_BY_MODE[p.mode];
	if (
		!searchOnly &&
		propType !== undefined &&
		propType !== ANY_TYPE &&
		!allowList.has(propType)
	) {
		const allowed = [...allowList].sort().join(", ");
		errors.push({
			path: [...path, "property"],
			code: "match-value",
			message: `match mode='${p.mode}' requires a property of type ${allowed}; got '${describe(propType)}'.`,
		});
	}
	// HQ treats a blank prefix as a keyword prefix and a blank fuzzy query
	// as a missing-property search. A blank phonetic query has no tokens.
	const permitsBlank = permitsBlankMatchValue(p.mode, searchOnly);
	if (
		!permitsBlank &&
		p.value.kind === "term" &&
		p.value.term.kind === "literal" &&
		(p.value.term.value === "" || p.value.term.value === null)
	) {
		errors.push({
			path: [...path, "value"],
			code: "match-value-empty",
			message: `match value cannot be the empty string or null. Every match mode collapses an empty value to a non-match (see matchSchema JSDoc). Use is-blank(prop) for absent-or-empty.`,
		});
	}
	const valueType = inferScalar(
		p.value,
		ctx,
		errors,
		[...path, "value"],
		position,
	);
	const valueTypes = matchValueTypes(p.mode, searchOnly);
	if (
		valueType !== undefined &&
		valueType !== ANY_TYPE &&
		!valueTypes.has(valueType)
	) {
		const allowed = [...valueTypes].sort().join(", ");
		errors.push({
			path: [...path, "value"],
			code: "match-value",
			message: `match mode='${p.mode}' requires a value resolving to ${allowed}; got '${describe(valueType)}'.`,
		});
	}
}

function checkMultiSelectContains(
	p: Extract<Expression, { kind: "multi-select-contains" }>,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position: OperandPosition = "value",
): void {
	const searchOnly =
		searchesOnServer(ctx) && onDeviceContext(ctx) === undefined;
	if (p.searchGrouped && !searchOnly)
		errors.push({
			path,
			code: "arm-unavailable",
			message:
				"One indexed value can match all of these words in a server Search condition.",
		});
	const propType = inferOperand(
		p.property,
		ctx,
		errors,
		[...path, "property"],
		position,
	);
	if (
		propType !== undefined &&
		propType !== ANY_TYPE &&
		propType !== "multi_select" &&
		!searchOnly
	) {
		errors.push({
			path: [...path, "property"],
			code: "multi-select-property",
			message: `multi-select-contains requires a multi_select-typed property; got '${describe(propType)}'.`,
		});
		return;
	}
	if (propType === undefined) return;
	if (!searchOnly && isExpression(p.property))
		checkSelectionOperand(ctx, p.property, [...path, "property"], errors);
	for (let i = 0; i < p.values.length; i++) {
		const value = p.values[i];
		const valuePath = [...path, "values", i];
		const valType = inferOperand(value, ctx, errors, valuePath, position);
		if (valType === undefined) continue;
		if (isExpression(value)) {
			runtimeSelectedValue(valType, ctx, errors, valuePath);
			if (!searchOnly && valType === "single_select")
				checkSelectionOperand(ctx, value, valuePath, errors);
		} else if (!searchOnly && !typesCompatible(propType, valType)) {
			errors.push({
				path: valuePath,
				code: "incompatible-values",
				message: `Type mismatch: literal '${describe(valType)}' is not comparable with property type '${describe(propType)}'.`,
			});
		} else if (!searchOnly && value.kind === "literal") {
			checkSelectionOperand(ctx, termExpression(value), valuePath, errors);
		}
	}
}

/** A Hidden Value can copy a node that a submission rule cannot read
 * directly. Follow its identity in any spelling. id-of reads the same
 * attribute as a form path to the earlier create's case ID. */
function selectionSourceNode(output: Expression): FormNodeRef | undefined {
	if (output.kind === "id-of")
		return {
			kind: "form-case-effect",
			operation: output.opUuid,
			facet: { role: "case-id" },
		};
	if (output.kind !== "term") return;
	if (output.term.kind === "form-node") return output.term.node;
	if (output.term.kind === "field") return output.term;
}

/** EvaluationContext.expandReferenceAccumulator counts surviving children
 * separately for each predicate and parent. A worker-dependent filter can
 * remove earlier siblings, and a repeat can contribute zero or more rows. */
function filteredChildren<T>(
	children: readonly T[],
	predicates: readonly Expression[],
	repeatLimit?: (child: T) => number | undefined,
): readonly T[] {
	let candidates = children;
	let optional = false;
	let atMostOne = false;
	for (const test of predicates) {
		if (test.kind === "match-all") continue;
		if (test.kind === "match-none") return [];
		const literal = directLiteral(test);
		if (literal && typeof literal.value !== "number") return [];
		let position =
			typeof literal?.value === "number"
				? Math.trunc(literal.value)
				: undefined;
		if (test.kind === "eq") {
			const isPosition = (value: Expression) =>
				value.kind === "call" && value.fn === "position" && !value.args.length;
			const number = isPosition(test.left)
				? directLiteral(test.right)?.value
				: isPosition(test.right)
					? directLiteral(test.left)?.value
					: undefined;
			// Equality with position() compares numbers, including a quoted
			// position. An isolated quoted predicate above stays a string.
			const numeric =
				typeof number === "string" && /^-?\d+(?:\.\d*)?$/.test(number.trim())
					? Number(number)
					: number;
			if (typeof numeric === "number" && Number.isInteger(numeric))
				position = numeric;
		}
		if (position === undefined) {
			optional = true;
			continue;
		}
		if (position < 1 || (atMostOne && position > 1)) return [];
		if (atMostOne) continue;
		const wanted = position;
		let minimum = 0;
		let maximum = 0;
		candidates = candidates.filter((child) => {
			const repeat = repeatLimit?.(child);
			maximum += repeat ?? 1;
			const possible = minimum < wanted && wanted <= maximum;
			if (!optional && repeat === undefined) minimum++;
			return possible;
		});
		atMostOne = true;
	}
	return candidates;
}

/** Resolve dynamic descendants back to identities. A wildcard on the
 * common prefix takes the evaluation node's name (TreeReference.contextualize).
 * A named step after the wildcard matches children of each surviving parent. */
function selectionDescendants(
	term: FormNodeTerm,
	scope: ExpressionContext,
	children: ExpressionContext["formChildren"],
): readonly (FormNodeRef | NonNullable<FormChild["held"]>)[] {
	const { form } = scope;
	const { node } = term;
	if (!form) return [];
	const graph = scope.formNodeGraph ?? formNodeGraph(form);
	const predicates = new Map(
		term.filters?.map(({ step, where }) => [formNodeKey(step), where]),
	);
	// A terminal wildcard under metadata has its own identity. The graph
	// already lists its children in the order the metadata block uses.
	if (node.kind === "form-meta" && node.role === "children")
		return filteredChildren(
			graph.children({ ...node, role: "container" }),
			predicates.get(formNodeKey(node)) ?? [],
		);
	// An editor or an unfinished read can ask before a wire layout
	// exists. Only the installed order can decide positional reads.
	if (node.kind !== "form-child-path" || !children) return [];
	const origin =
		term.spelling === "current" ? scope.sourceNode : scope.contextNode;
	const path = origin && graph.path(origin);
	const generated = new Set<NonNullable<FormChild["held"]>>();
	let parents: FormNodeRef[] = [node.anchor];
	for (const [index, step] of node.steps.entries()) {
		const key = formNodeKey({
			...node,
			steps: [node.steps[0], ...node.steps.slice(1, index + 1)],
		});
		const next = new Map<string, FormNodeRef>();
		for (const parent of parents) {
			const depth = path?.findIndex(
				(part) => formNodeKey(part) === formNodeKey(parent),
			);
			const aligned =
				depth !== undefined && depth >= 0 ? path?.[depth + 1] : undefined;
			const rows = children(parent);
			for (const row of rows) {
				const localName =
					aligned &&
					row.find(
						(child) =>
							child.node && formNodeKey(child.node) === formNodeKey(aligned),
					)?.name;
				const matching = row.filter((child) =>
					step.kind === "children"
						? !child.attribute && (!aligned || child.name === localName)
						: child.name === step.name &&
							!!child.attribute === (step.kind === "attribute"),
				);
				for (const child of filteredChildren(
					matching,
					predicates.get(key) ?? [],
					(child) => {
						if (!child.repeated) return;
						// A named read counts only live rows. A wildcard over
						// different names can also step over a template (TreeElement.getChild).
						if (step.kind === "children" && !aligned && matching.length > 1)
							return Infinity;
						return child.node?.kind === "field" &&
							repeatHasAtMostOneRow(form, child.node.uuid)
							? 1
							: Infinity;
					},
				)) {
					if (child.node) next.set(formNodeKey(child.node), child.node);
					else if (child.held && index === node.steps.length - 1)
						generated.add(child.held);
				}
			}
		}
		parents = [...next.values()];
		if (!parents.length) break;
	}
	return [...parents, ...generated];
}

/** XPathSelectedFunc.multiSelected needs two strings. A Hidden Value can
 * return a Boolean in one branch even when another gives it a choice type.
 * Keep the diagnostic on the operand that reads it in this expression. */
function checkSelectionOperand(
	ctx: TypingContext,
	value: Expression,
	path: CheckPath,
	errors: CheckError[],
): void {
	const seen = new Set<ExpressionContext>();
	const seenThroughDateCast = new Set<ExpressionContext>();
	function nonText(
		output: Expression,
		scope: TypingContext = ctx,
		throughDateCast = false,
	): boolean {
		const literal = directLiteral(output);
		// wireLiteral quotes Booleans but never numbers, even annotated ones.
		if (literal) return typeof literal.value === "number";
		if (isConditionArm(output)) return true;
		// The empty result of index-of is text, but a match returns a Double.
		if (output.kind === "call" && output.fn === "index-of") return true;
		const node = selectionSourceNode(output);
		if (node && "form" in scope) {
			if (
				(node.kind === "form-child-path" ||
					(node.kind === "form-meta" && node.role === "children")) &&
				output.kind === "term" &&
				output.term.kind === "form-node"
			) {
				const children = "form" in ctx ? ctx.formChildren : undefined;
				return selectionDescendants(output.term, scope, children).some(
					(child) => {
						if (typeof child === "string")
							return child !== "date" || !throughDateCast;
						return nonText(
							termExpression(
								child.kind === "field" || child.kind === "repeat-row"
									? child
									: { kind: "form-node", node: child, spelling: "absolute" },
							),
							scope,
							throughDateCast,
						);
					},
				);
			}
			const source = scope.form?.calculatedSource?.(node, scope.lookupTables);
			// Recalculate.wrapData casts a Date to choice or time text, but handles
			// numbers and Booleans first. A shared calculation can also reach
			// this selection along a path with no choice answer.
			const cast = throughDateCast || source?.castsDateToText === true;
			const visited = cast ? seenThroughDateCast : seen;
			if (source && !visited.has(source.context)) {
				visited.add(source.context);
				let unsafe = false;
				const check = (result: Expression) => {
					unsafe ||= nonText(result, source.context, cast);
				};
				if (source.formatsInstant) {
					// storedDatetimeValue converts each typed leaf to text.
					// A copied case node of unknown type passes through unchanged.
					for (const leaf of instantLeaves(
						instantOperand(source.value, source.context),
					)) {
						if (
							leaf.class === "text" ||
							leaf.class === "not-instant" ||
							(leaf.class === "unknown" && leaf.held !== "date")
						)
							visitSelectionOutputs(leaf.value, [], check);
					}
				} else visitSelectionOutputs(source.value, [], check);
				if (unsafe) return true;
			}
		}
		const held = infer(output, scope, undefined, scope !== ctx).type?.held;
		const kind = typeof held === "object" ? held.nodes : held;
		return (
			kind === "boolean" ||
			kind === "number" ||
			(kind === "date" && !throughDateCast)
		);
	}
	visitSelectionOutputs(value, path, (output, at) => {
		if (nonText(output))
			errors.push({
				path: at,
				code: "incompatible-values",
				message:
					typeof directLiteral(output)?.value === "number"
						? "CommCare reads choice values as text. You can put the number in quotes, like '1'."
						: "This calculation can give a value that CommCare can’t read as a choice. You can use an answer that always gives the choice as text.",
			});
	});
}

/**
 * A value in place of a choice of `selected-any` / `selected-all`: a
 * space-separated list of choices, so text or a choice. HQ matches
 * each of its words; a device tests the whole value as one choice
 * (`XPathSelectedFunc.java::multiSelected`), so where a device evaluates it,
 * it must be one choice. A value of no known type (a `null`, or branches
 * that are all `null`) prints as the blank, which a device reads as a test
 * of a blank list and HQ as no choice, as it reads `''`, so a device refuses
 * it too.
 */
function runtimeSelectedValue(
	type: ScalarType,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
): void {
	if (!isKnown(type)) {
		if (onDeviceContext(ctx) !== undefined)
			errors.push({
				path,
				code: "runtime-selected-value-on-device",
				message:
					"This value names no choice, and the device reads a blank here differently from the server. Choose a single-choice value here, or use it in a search field's condition.",
			});
		return;
	}
	if (type !== "text" && type !== "single_select" && type !== "multi_select") {
		errors.push({
			path,
			code: "runtime-selected-value-type",
			message: `A value that names choices needs to be text or a choice, and this value is ${describe(type)}. You can choose a text value or a choice question's answer.`,
		});
		return;
	}
	if (type !== "single_select" && onDeviceContext(ctx) !== undefined)
		errors.push({
			path,
			code: "runtime-selected-value-on-device",
			message:
				"This value can hold several choices, which the device reads differently from the server. Choose a single-choice value here, or use it in a search field's condition.",
		});
}

function patternMatchUnavailable(path: CheckPath): CheckError {
	return {
		path,
		code: "pattern-match-unavailable",
		message:
			"A pattern can test a value the device knows before Search, including in a Search field's required condition or check. To test a case in the results, use a comparison or a text match.",
	};
}

function checkPatternMatch(
	p: Extract<Expression, { kind: "matches-pattern" }>,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position: OperandPosition = "value",
): void {
	if (typeof p.pattern !== "string")
		inferScalar(p.pattern, ctx, errors, [...path, "pattern"], position);
	// csqlFindings checks the runtime scope against the whole condition.
	if (!("profile" in ctx && held(patternCell(ctx.slot.slot, ctx.ruleSet))))
		errors.push(patternMatchUnavailable(path));
	inferScalar(p.left, ctx, errors, [...path, "left"], position);
}

function checkBetween(
	p: Extract<Expression, { kind: "between" }>,
	ctx: TypingContext,
	errors: CheckError[],
	path: CheckPath,
	position: OperandPosition = "value",
): void {
	if (
		"profile" in ctx &&
		ctx.ruleSet === "record" &&
		serverOnlySearchSlot(ctx.profile)
	) {
		for (const [slot, value, kind] of [
			["lower", p.lower, p.lowerInclusive ? "gte" : "gt"],
			["upper", p.upper, p.upperInclusive ? "lte" : "lt"],
		] as const)
			if (value !== undefined) {
				// Both bounds are independent comparisons in the server's
				// query. Their values can address different native indexes.
				const boundErrors: CheckError[] = [];
				checkComparison(kind, p.left, value, ctx, boundErrors, path, position);
				for (const error of boundErrors)
					errors.push({
						...error,
						path:
							error.path[path.length] === "right"
								? [...path, slot, ...error.path.slice(path.length + 1)]
								: error.path,
					});
			}
		return;
	}
	const before = errors.length;
	const leftType = inferScalar(
		p.left,
		conditionOperandContext(ctx, p, "left"),
		errors,
		[...path, "left"],
		position,
	);
	if (leftType === undefined) return;
	if (isCaseRowType(p.left)) {
		errors.push(caseTypeOrderingError(path));
		return;
	}
	if (leftType === "time") {
		errors.push({
			path,
			code: "time-ordering",
			message: TIME_ORDERING_MESSAGE,
		});
		return;
	}
	if (leftType !== ANY_TYPE && !ORDERED_TYPES.has(leftType)) {
		errors.push({
			path,
			code: "ordered-values",
			message: `Operator 'between' requires an ordered left operand (int, decimal, date, datetime); got '${describe(leftType)}'. Strings are not ordered.`,
		});
		return;
	}
	if (p.lower !== undefined) {
		const lowerType = inferScalar(
			p.lower,
			conditionOperandContext(ctx, p, "lower"),
			errors,
			[...path, "lower"],
			position,
		);
		if (lowerType !== undefined && !typesCompatible(leftType, lowerType)) {
			errors.push({
				path: [...path, "lower"],
				code: "incompatible-values",
				...dateDatetimeReason(leftType, lowerType),
				message: `Type mismatch: lower bound '${describe(lowerType)}' is not comparable with left operand type '${describe(leftType)}'.`,
			});
		}
	}
	if (p.upper !== undefined) {
		const upperType = inferScalar(
			p.upper,
			conditionOperandContext(ctx, p, "upper"),
			errors,
			[...path, "upper"],
			position,
		);
		if (upperType !== undefined && !typesCompatible(leftType, upperType)) {
			errors.push({
				path: [...path, "upper"],
				code: "incompatible-values",
				...dateDatetimeReason(leftType, upperType),
				message: `Type mismatch: upper bound '${describe(upperType)}' is not comparable with left operand type '${describe(leftType)}'.`,
			});
		}
	}
	const lowerLit = unwrapLiteralOperand(p.lower);
	const upperLit = unwrapLiteralOperand(p.upper);
	if (
		lowerLit !== undefined &&
		upperLit !== undefined &&
		lowerLit.value !== null &&
		upperLit.value !== null &&
		literalsOutOfOrder(lowerLit, upperLit, leftType)
	) {
		errors.push({
			path,
			code: "range-order",
			message: `Operator 'between' has lower bound '${String(lowerLit.value)}' greater than upper bound '${String(upperLit.value)}'; the interval is empty.`,
		});
	}
	// Each bound is an ordering against the left operand (`fromExpression.ts`).
	const device = errors.length === before ? onDeviceContext(ctx) : undefined;
	if (device === undefined) return;
	const left = instantOperand(p.left, device);
	for (const [bound, value, kind] of [
		["lower", p.lower, p.lowerInclusive ? "gte" : "gt"],
		["upper", p.upper, p.upperInclusive ? "lte" : "lt"],
	] as const)
		if (value !== undefined)
			checkInstantComparison(
				kind,
				left,
				instantOperand(value, device),
				errors,
				[...path, bound],
			);
}

/** Two `between` bounds that leave an empty interval. Two dates and times
 * order by their moments (`literalInstantMicros`), so bounds written with
 * different offsets order as the instants they name; bounds of which one
 * names no moment leave the order to the refusal that literal meets. */
function literalsOutOfOrder(
	lower: Literal,
	upper: Literal,
	leftType: ScalarType,
): boolean {
	const datetime =
		lower.data_type === "datetime" ||
		upper.data_type === "datetime" ||
		leftType === "datetime";
	if (
		datetime &&
		typeof lower.value === "string" &&
		typeof upper.value === "string"
	) {
		const from = literalInstantMicros(lower.value),
			to = literalInstantMicros(upper.value);
		return from !== undefined && to !== undefined && from > to;
	}
	return (lower.value ?? "") > (upper.value ?? "");
}

function unwrapLiteralOperand(
	expr: Expression | undefined,
): Literal | undefined {
	if (expr === undefined) return undefined;
	if (expr.kind !== "term") return undefined;
	if (expr.term.kind !== "literal") return undefined;
	return expr.term;
}

type AssignmentRepresentationContext =
	| "storage"
	| "text-normalization"
	| "scalar-coercion";

function assignmentRepresentationErrors(
	expression: Expression,
	path: CheckPath,
	consumer: AssignmentRepresentationContext,
	ctx: TypingContext,
	errors: CheckError[],
): void {
	const descend = (
		value: Expression,
		segment: readonly (string | number)[],
		nextConsumer = consumer,
	): void => {
		assignmentRepresentationErrors(
			value,
			[...path, ...segment],
			nextConsumer,
			ctx,
			errors,
		);
	};

	switch (expression.kind) {
		case "term": {
			if (
				expression.term.kind === "literal" &&
				expression.term.value === null &&
				consumer !== "text-normalization"
			)
				errors.push({
					path,
					code: "expected-value",
					message:
						"Null is not a portable assignment value: device wire lowers it to blank text while Nova storage evaluates SQL NULL. Use a write condition to skip the write; an explicit clear operation is not available yet.",
				});
			if (
				expression.term.kind === "literal" &&
				expression.term.value === "" &&
				(expression.term.data_type === "date" ||
					expression.term.data_type === "time" ||
					expression.term.data_type === "datetime")
			) {
				errors.push({
					path,
					code: "expected-value",
					message:
						"An empty typed temporal literal is not a portable assignment value: Nova's SQL compiler turns it into NULL while the device keeps blank text. Use a write condition to skip the write.",
				});
			}
			if (
				expression.term.kind === "literal" &&
				typeof expression.term.value === "boolean" &&
				consumer !== "text-normalization"
			) {
				errors.push({
					path,
					code: "expected-value",
					message:
						"A boolean primitive is not a portable stored or coerced value: device XPath stringifies it while Nova storage preserves a boolean. Use concat(...) as the explicit text-producing boundary.",
				});
			}
			if (consumer !== "storage") {
				const localErrors: CheckError[] = [];
				const resolved = inferOperand(expression.term, ctx, localErrors, path);
				if (resolved === "multi_select") {
					errors.push({
						path,
						code: "expected-value",
						message:
							"A multi-select value cannot flow through scalar text or coercion operators: CommCare exposes a space-token string while Nova stores a JSON array. Use a future explicit join/normalization operation instead.",
					});
				}
			}
			return;
		}
		case "today":
		case "now":
		case "id-of":
		case "acting-user":
		case "unowned":
		case "table-lookup":
		case "count":
			return;
		case "concat":
			for (let index = 0; index < expression.parts.length; index += 1) {
				descend(
					expression.parts[index],
					["parts", index],
					"text-normalization",
				);
			}
			return;
		case "date-coerce":
		case "datetime-coerce":
		case "double":
		case "negate":
			descend(expression.value, ["value"], "scalar-coercion");
			return;
		case "format-date":
			descend(expression.date, ["date"], "scalar-coercion");
			return;
		case "date-add":
			descend(expression.date, ["date"], "scalar-coercion");
			descend(expression.quantity, ["quantity"], "scalar-coercion");
			return;
		case "arith":
			descend(expression.left, ["left"], "scalar-coercion");
			descend(expression.right, ["right"], "scalar-coercion");
			return;
		case "call":
		case "coalesce":
		case "if":
		case "switch": {
			const branchConsumer =
				consumer === "text-normalization" ? "scalar-coercion" : consumer;
			// Follow the same outputs as assignment typing. A call with
			// no pass-through branches supplies only its own result.
			visitAssignmentOutputs(expression, path, (output, at) => {
				if (output !== expression)
					assignmentRepresentationErrors(
						output,
						at,
						branchConsumer,
						ctx,
						errors,
					);
			});
			return;
		}
		default: {
			return;
		}
	}
}

/** The argument positions a branch-returning call (`cond`) can give as its
 * value, in order; empty for every other expression. */
function branchArgumentIndices(expression: Expression): readonly number[] {
	if (expression.kind !== "call") return [];
	const spec = FUNCTION_REGISTRY.get(expression.fn);
	if (spec?.returnsBranch !== true) return [];
	const branches = spec.passThrough?.(expression.args.length);
	return expression.args.flatMap((_, index) =>
		branches?.has(index) === true ? [index] : [],
	);
}

/** Every value an expression can end with: each `if`, `switch` and
 * `coalesce` branch, each value a `cond` can give, or the expression itself.
 * Starting choices and calculated case IDs skip unreachable branches.
 * Native clock classification can also rule out later fallbacks when a
 * clock is always present. Assignment checks keep every branch. */
export function visitAssignmentOutputs(
	expression: Expression,
	path: CheckPath,
	visit: (output: Expression, path: CheckPath) => void,
	reachability: "all" | "reachable" | "clock" = "all",
): void {
	visitOutputs(expression, path, visit, reachability);
}

/** A printed part can carry a known answer into its nested choices.
 * In a chain, reaching the next arm means the preceding test failed. */
export interface ColumnConditions {
	test(guard: Expression): boolean | undefined;
	under(guard: Expression, answer: boolean, visit: () => void): void;
	chain(): {
		select(guard: Expression, visit: () => void): boolean;
		end(): void;
	};
}

/** Visit possible column results in a single pass. A nonfinal fallback
 * that is always blank can never supply the result. An unknown one can
 * supply it or leave the next candidate in play. A consumer assembling
 * printed parts reports blank text to the same fallback, after joining.
 * It can also supply one row's answer to a repeated, nonconstant test. */
export function visitColumnOutputs(
	expression: Expression,
	visit: (output: Expression, skipsBlank: boolean) => void,
	print?: (parts: readonly Expression[], onPossibleBlank?: () => void) => void,
	conditions?: ColumnConditions,
) {
	visitOutputs(
		expression,
		[],
		(output, _, possiblyBlank) => {
			const parts = print && printedParts(output);
			if (print && parts) return print(parts, possiblyBlank);
			if (possiblyBlank) {
				const blank = fixedColumnBlank(output);
				if (blank !== false) possiblyBlank();
				if (blank) return;
			}
			visit(output, possiblyBlank !== undefined);
		},
		"selected",
		undefined,
		conditions,
	);
}

/** For a restored Search filter or a column, each nonfinal coalesce argument needs
 * to know if any reachable result can be blank. Report that during the
 * output walk so nested conditionals and fallbacks are visited once. */
function visitOutputs(
	expression: Expression,
	path: CheckPath,
	visit: (
		output: Expression,
		path: CheckPath,
		onPossibleBlank?: () => void,
	) => void,
	reachability: "all" | "reachable" | "clock" | "selected",
	onPossibleBlank?: () => void,
	conditions?: ColumnConditions,
): void {
	const descend = (node: Expression, at: CheckPath, blank = onPossibleBlank) =>
		visitOutputs(
			node,
			[...path, ...at],
			visit,
			reachability,
			blank,
			conditions,
		);
	const truth = (guard: Expression) => {
		if (reachability === "all") return;
		if (reachability === "clock") return calculationTruth(guard);
		if (reachability === "selected")
			return fixedColumnTruth(guard) ?? conditions?.test(guard);
		if (guard.kind === "match-all") return true;
		if (guard.kind === "match-none") return false;
	};
	switch (expression.kind) {
		case "if": {
			const guard = truth(expression.cond);
			if (guard === undefined && conditions) {
				conditions.under(expression.cond, true, () =>
					descend(expression.then, ["if", "then"]),
				);
				conditions.under(expression.cond, false, () =>
					descend(expression.else, ["if", "else"]),
				);
				return;
			}
			if (guard !== false) descend(expression.then, ["if", "then"]);
			if (guard !== true) descend(expression.else, ["if", "else"]);
			return;
		}
		case "switch": {
			const test =
				reachability === "selected"
					? fixedSwitchTest(expression.on)
					: undefined;
			const chain = conditions?.chain();
			try {
				for (let index = 0; index < expression.cases.length; index += 1) {
					const branch = expression.cases[index];
					const chosen = test?.(branch.when);
					const visit = () =>
						descend(branch.then, ["switch", "cases", index, "then"]);
					if (chosen === undefined && chain) {
						if (chain.select(eq(expression.on, branch.when), visit)) return;
					} else if (chosen !== false) {
						visit();
						if (chosen) return;
					}
				}
				descend(expression.fallback, ["switch", "fallback"]);
			} finally {
				chain?.end();
			}
			return;
		}
		case "coalesce":
			for (let index = 0; index < expression.values.length; index += 1) {
				const value = expression.values[index];
				if (reachability === "selected") {
					// The last argument supplies the result to the enclosing
					// expression, including any outer coalesce.
					if (index === expression.values.length - 1) {
						descend(value, ["values", index]);
						return;
					}
					let mayBeBlank = false;
					descend(value, ["values", index], () => {
						mayBeBlank = true;
					});
					if (!mayBeBlank) break;
					continue;
				}
				if (
					reachability === "all" ||
					index === expression.values.length - 1 ||
					!isBlankLiteral(value)
				)
					descend(value, ["values", index]);
				if (reachability === "all") continue;
				// XpathCoalesceFunc evaluates all arguments, but a clock
				// always supplies a value. Later arguments cannot be outputs.
				if (reachability === "clock") {
					if (clockAnswerAlwaysPresent(value)) break;
					continue;
				}
				const fixed = fixedChoiceText(value);
				if (
					(fixed !== undefined && fixed !== "") ||
					(value.kind === "term" &&
						value.term.kind === "literal" &&
						typeof value.term.value === "number")
				)
					break;
			}
			return;
		case "call": {
			const branches = branchArgumentIndices(expression);
			if (branches.length === 0) break;
			const chain = conditions?.chain();
			try {
				for (const index of branches) {
					const test =
						expression.fn === "cond" && index !== expression.args.length - 1
							? expression.args[index - 1]
							: undefined;
					const guard = test && (chain ? fixedColumnTruth(test) : truth(test));
					const visit = () =>
						descend(expression.args[index], ["call", "args", index]);
					if (test && guard === undefined && chain) {
						if (chain.select(test, visit)) break;
					} else if (guard !== false) {
						visit();
						if (guard) break;
					}
				}
			} finally {
				chain?.end();
			}
			return;
		}
	}
	visit(expression, path, onPossibleBlank);
}
