import {
	isUnplacedSessionGuard,
	unplacedSessionGuardBlocks,
	unplacedSessionGuardBlocksUnder,
} from "./advancedEntryDatums";
import type { BlueprintDoc, PersistableDoc } from "./blueprint";
import {
	type CaseEffectLayoutNode,
	type CaseTypeFlow,
	caseEffectLayout,
	type DirectCaseTypes,
	formSelectsSeveralCases,
	joinCaseTypes,
	walkCaseTypeFlow,
} from "./caseEffectLayout";
import {
	caseOperationDependencyUuids,
	linkAssertsCaseType,
	sameCaseOperationTargetIdentity,
} from "./caseOperationDependencies";
import {
	AUTHORED_CASE_ID_VERSION,
	caseIdOriginPrefix,
} from "./caseOperationIdentity";
import {
	orderCaseSelections,
	orderSelectionIndex,
} from "./caseSelectionIdentity";
import {
	assignedCaseType,
	finalGuardLiteral,
	possibleCaseOperationResultTypes,
	possibleCaseTypeFormulaOutputs,
} from "./caseTypeFormula";
import { fixedChoiceText } from "./expression/choiceValue";
import type { Expression } from "./expression/types";
import { walkExpressionTerms } from "./expression/walk";
import { descendantFieldUuids, orderedFieldUuids } from "./fieldWalk";
import { firstModuleListingForm } from "./formMembership";
import {
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	type CaseTarget,
	fixedRetypeGuardType,
	guardTypeExpressionOf,
	isSelectedEntryCaseTarget,
	orderedCaseOperations,
	skippedRetypeGuardType,
	type TargetedCaseOperation,
	targetsCaseIdWithoutTypeAssertion,
} from "./forms";
import { documentScope, type LinkScope } from "./linkScope";
import type { CasePlacement } from "./placements";
import { formSubmissionLayout } from "./submissionLayout";
import type { Uuid } from "./uuid";

export type KnownTarget = Exclude<CaseTarget, { kind: "new" }>;

/**
 * The operations every order proof walks: the form's create, update and
 * close operations, without its own arm.
 *
 * The own arm stands first in the array, but no order proof reads its
 * position. Its effects mean the same wherever it runs on the wire, because
 * no other operation writes what it writes, retypes the case it writes, or
 * closes it (`CASE_WRITE_DUPLICATE_PROPERTY` reason `own-case`,
 * `CASE_OPERATION_TARGET_TYPE_MISMATCH`, `CASE_OPERATION_CLOSES_OWN_CASE`).
 * On a registration it is the create of the form's new case, which the
 * analyses below register as a fresh identity; on a loading form it is the
 * final consumer of the loaded case's type.
 */
export function targetedOperations(
	operations: readonly CaseOperation[],
): TargetedCaseOperation[] {
	return operations.filter(
		(operation): operation is TargetedCaseOperation =>
			operation.action !== "own",
	);
}

function ownOperationOf(
	operations: readonly CaseOperation[],
): Extract<CaseOperation, { action: "own" }> | undefined {
	return operations.find(
		(operation): operation is Extract<CaseOperation, { action: "own" }> =>
			operation.action === "own",
	);
}

interface TargetTypeState {
	readonly target: KnownTarget;
	caseType: string;
	/** Finite alternatives for an ID that an earlier block may have retyped. */
	possibleTypes?: ReadonlySet<string>;
	/** Type this identity has in the immutable pre-submission casedb snapshot.
	 * Retypes advance `caseType` only; XForm target selectors must keep filtering
	 * on this original type because every calculate runs before effects apply. */
	readonly snapshotCaseType: string;
	/** Conditions that must have passed for this target to have `caseType`.
	 * A conditional create/retype establishes identity/type only on its true
	 * branch, so every later consumer of that fact inherits these guards. */
	guardUuids: Set<Uuid>;
}

interface TypeChangingTargetState {
	readonly target: KnownTarget;
	readonly caseType: string;
	readonly operationUuid: Uuid;
}

export interface CaseOperationTargetTypeOrderViolation {
	readonly operationUuid: Uuid;
	readonly slot: "target" | `link:${string}` | "ordinary";
	readonly expectedType: string;
	readonly actualType: string;
	readonly kind: "known-identity" | "possible-runtime-alias" | "repeat-alias";
	/** Whether the type the case holds here is one an earlier change of the
	 *  form gave it (a retype), rather than the type it came into the form
	 *  with (its menu's, its create's, or the type the first change of an
	 *  expression target names it by). Every `possible-runtime-alias` and
	 *  `repeat-alias` violation, and every one at the own arm, is a type
	 *  change; a `known-identity` one is where the case's type moved. */
	readonly retyped: boolean;
}

/**
 * A change that names its case directly where an earlier create or type
 * change of the form, of a case Nova cannot prove is another one, may leave
 * that case of another type (`analyzeCaseOperationTargetOrder`).
 */
export interface CaseChangeTypesMet {
	/** Every type the change's case may hold when the change runs, the
	 *  change's own type among them. */
	readonly types: ReadonlySet<string>;
	/** The earlier changes that may give the case another of `types`. */
	readonly changes: readonly Uuid[];
}

export interface CaseOperationExpressionSnapshotTypes {
	/** Pre-submission type for the operation's runtime expression target. */
	readonly target?: string;
	/** Pre-submission types for runtime expression link targets by array slot. */
	readonly links: ReadonlyMap<number, string>;
}

export function caseOperationsInLayout(
	layout: readonly CaseEffectLayoutNode[],
): CaseOperation[] {
	return layout.flatMap((node) => {
		if (node.kind === "generated") return [...node.operations];
		if (node.kind === "positioned") return [node.operation];
		return caseOperationsInLayout(node.children);
	});
}

/** Legacy and authored forms expose one conservative operation sequence to
 * the compiler and validator. A malformed position is reported separately. */
export function caseOperationsInSubmissionOrder(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[] = orderedCaseOperations(
		doc.forms[formUuid] ?? {},
	),
	placements?: ReadonlyMap<Uuid, CasePlacement>,
): readonly CaseOperation[] {
	const layout = caseEffectLayout(
		doc,
		formUuid,
		operations,
		undefined,
		false,
		placements,
	);
	if (!layout) return operations;
	const positioned = caseOperationsInLayout(layout);
	return positioned.length === operations.length ? positioned : operations;
}

export function fieldsOutsideRepeats(
	doc: BlueprintDoc,
	formUuid: Uuid,
): ReadonlySet<Uuid> {
	const fields = new Set<Uuid>();
	const visit = (parent: Uuid) => {
		for (const uuid of orderedFieldUuids(doc, parent)) {
			const field = doc.fields[uuid];
			if (field === undefined || field.kind === "repeat") continue;
			fields.add(uuid);
			if (doc.fieldOrder[uuid] !== undefined) visit(uuid);
		}
	};
	visit(formUuid);
	return fields;
}

type ScalarTextField = Extract<
	PersistableDoc["fields"][Uuid],
	{ kind: "text" | "single_select" }
>;

export function scalarTextFields(
	doc: BlueprintDoc,
	fields: ReadonlySet<Uuid>,
): ScalarTextField[] {
	return [...fields].flatMap((uuid) => {
		const field = doc.fields[uuid];
		return field?.kind === "text" || field?.kind === "single_select"
			? [field]
			: [];
	});
}

interface TextPossibilities {
	readonly values: ReadonlySet<string>;
	readonly excluded: boolean;
	/** Unknown clauses can narrow a bound, but that bound cannot then be negated. */
	readonly exact: boolean;
}

function complement(values: TextPossibilities): TextPossibilities {
	return { ...values, excluded: !values.excluded };
}

function intersectText(
	a: TextPossibilities,
	b: TextPossibilities,
): TextPossibilities {
	const exact = a.exact && b.exact;
	if (a.excluded === b.excluded) {
		return {
			values: a.excluded
				? a.values.union(b.values)
				: a.values.intersection(b.values),
			excluded: a.excluded,
			exact,
		};
	}
	const [outside, inside] = a.excluded ? [a, b] : [b, a];
	return {
		values: inside.values.difference(outside.values),
		excluded: false,
		exact,
	};
}

/** Core indexes triggers by concrete path. An absolute wildcard root
 * can read this field without running again when its answer changes. */
function isScalarAnswer(value: Expression, field: ScalarTextField): boolean {
	return (
		value.kind === "term" &&
		value.term.kind === "field" &&
		value.term.uuid === field.uuid &&
		value.term.rootWildcard === undefined &&
		value.term.filters === undefined &&
		value.term.role === undefined
	);
}

function fixedComparisonText(
	value: Expression,
	field: ScalarTextField,
): string | undefined {
	const fixed = fixedChoiceText(value);
	if (fixed !== undefined) return fixed;
	if (
		value.kind !== "term" ||
		value.term.kind !== "choice" ||
		value.term.field !== field.uuid ||
		value.term.options.length !== 1 ||
		field.kind !== "single_select" ||
		field.optionsSource.kind !== "inline"
	)
		return undefined;
	const [option] = value.term.options;
	return field.optionsSource.options.find((one) => one.uuid === option)?.value;
}

/** Bound the codes of a Text or Single choice answer that can make a
 * condition true. The caller establishes which reads share that answer. */
function conditionTextValues(
	condition: Expression | undefined,
	field: ScalarTextField | undefined,
): TextPossibilities {
	const all = (exact: boolean): TextPossibilities => ({
		values: new Set(),
		excluded: true,
		exact,
	});
	if (condition === undefined || condition.kind === "match-all")
		return all(true);
	if (condition.kind === "match-none") return complement(all(true));
	if (condition.kind === "not") {
		const inner = conditionTextValues(condition.clause, field);
		return inner.exact ? complement(inner) : all(false);
	}
	if (condition.kind === "and" || condition.kind === "or") {
		const union = condition.kind === "or";
		return condition.clauses.reduce(
			(bound, clause) => {
				const next = conditionTextValues(clause, field);
				return union
					? complement(intersectText(complement(bound), complement(next)))
					: intersectText(bound, next);
			},
			union ? complement(all(true)) : all(true),
		);
	}
	// Without a scalar answer only the logical constants above can
	// exclude a change. Keep every other clause unknown under negation.
	if (field === undefined) return all(false);
	if (condition.kind === "eq" || condition.kind === "neq") {
		const { left, right } = condition;
		const text = isScalarAnswer(left, field)
			? fixedComparisonText(right, field)
			: isScalarAnswer(right, field)
				? fixedComparisonText(left, field)
				: undefined;
		if (text !== undefined)
			return {
				values: new Set([text]),
				excluded: condition.kind === "neq",
				exact: true,
			};
	}
	if (condition.kind === "in" && isScalarAnswer(condition.left, field)) {
		const values = condition.values.map((term) =>
			fixedComparisonText({ kind: "term", term }, field),
		);
		if (values.every((value) => value !== undefined))
			return { values: new Set(values), excluded: false, exact: true };
	}
	return all(false);
}

export function disjointCaseOperationConditions(
	left: Expression | undefined,
	right: Expression | undefined,
	rootTextFields: readonly ScalarTextField[],
): boolean {
	if (left?.kind === "match-none" || right?.kind === "match-none") return true;
	if (left === undefined || right === undefined) return false;
	const disjointFor = (field: ScalarTextField | undefined) => {
		const shared = intersectText(
			conditionTextValues(left, field),
			conditionTextValues(right, field),
		);
		return !shared.excluded && shared.values.size === 0;
	};
	// A stored not(true()) already rules out a change before the first
	// Text or Single choice question arrives.
	return rootTextFields.length === 0
		? disjointFor(undefined)
		: rootTextFields.some(disjointFor);
}

/** Two groups can rely on the same answer even when one compares a
 * static choice and the other compares its code. A shared bound with
 * an unknown clause is insufficient. A repeated answer must be in a
 * row that encloses both the condition and the fresh ID's creation.
 * That row stays fixed for this ID, including inside nested repeats. */
export function caseConditionByAnswer(doc: BlueprintDoc, formUuid: Uuid) {
	let parents: ReadonlyMap<Uuid, Uuid> | undefined;
	type Comparison = { key: string; scope: Uuid };
	const comparisons = new Map<Expression, Comparison | undefined>();
	const comparison = (condition: Expression): Comparison | undefined => {
		let answer: Uuid | undefined;
		walkExpressionTerms(condition, (term) => {
			if (term.kind === "field") answer ??= term.uuid;
		});
		if (answer === undefined) return;
		const field = doc.fields[answer];
		if (field?.kind !== "text" && field?.kind !== "single_select") return;
		const bound = conditionTextValues(condition, field);
		if (!bound.exact) return;
		parents ??= formSubmissionLayout(doc, formUuid).parents;
		let scope = parents.get(answer);
		while (scope && scope !== formUuid && doc.fields[scope]?.kind !== "repeat")
			scope = parents.get(scope);
		if (scope === undefined) return;
		return {
			key: JSON.stringify([
				field.uuid,
				bound.excluded,
				[...bound.values].sort(),
			]),
			scope,
		};
	};
	const within = (scope: Uuid, at: Uuid | undefined) => {
		for (let uuid = at; uuid !== undefined; uuid = parents?.get(uuid))
			if (uuid === scope) return true;
		return false;
	};
	return (
		condition: Expression,
		at: Uuid | undefined,
		freshRow: Uuid | undefined,
	) => {
		if (!comparisons.has(condition))
			comparisons.set(condition, comparison(condition));
		const found = comparisons.get(condition);
		if (
			found &&
			(found.scope === formUuid ||
				(within(found.scope, at) && within(found.scope, freshRow)))
		)
			return found.key;
		return undefined;
	};
}

/**
 * Conditions inherited by each operation from conditional creates/retypes it
 * consumes. The XForm emitter AND the later preview/runtime executor must apply
 * these predicates with the operation's own condition. Otherwise a skipped
 * producer would leave a consumer running against a missing identity or the
 * pre-retype case type.
 */
export function caseOperationConditionalGuardUuids(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[] = orderedCaseOperations(
		doc.forms[formUuid] ?? {},
	),
): ReadonlyMap<Uuid, ReadonlySet<Uuid>> {
	return analyzeCaseOperationTargetOrder(doc, formUuid, operations).guards;
}

interface SessionCaseTypeState {
	readonly caseType: string;
	/** Condition and target-alias facts known true on this branch. */
	readonly trueFacts: ReadonlySet<string>;
	/** Condition and target-alias facts known false on this branch. */
	readonly falseFacts: ReadonlySet<string>;
}

const MAX_SESSION_CASE_TYPE_STATES = 256;

function sessionCaseTypeStateKey(state: SessionCaseTypeState): string {
	return `${state.caseType}|${[...state.trueFacts].sort().join(",")}|${[
		...state.falseFacts,
	]
		.sort()
		.join(",")}`;
}

function dedupeSessionCaseTypeStates(
	states: readonly SessionCaseTypeState[],
): SessionCaseTypeState[] {
	return [
		...new Map(
			states.map((state) => [sessionCaseTypeStateKey(state), state]),
		).values(),
	];
}

function conditionFact(uuid: Uuid): string {
	return `condition:${uuid}`;
}

/**
 * Correlated runtime-alias fact for every non-session retype target that may
 * resolve to the loaded session case. Structurally identical expression/op
 * targets share one fact; a generated create (or another target the existing
 * identity proof can separate) gets no fact because it cannot affect the
 * selected case.
 */
function sessionAliasFactsByOperation(
	operations: readonly CaseOperation[],
): ReadonlyMap<Uuid, string> {
	const sessionTarget: KnownTarget = { kind: "session" };
	const createsByUuid = new Map<Uuid, CaseOperation>();
	const representatives: KnownTarget[] = [];
	const facts = new Map<Uuid, string>();
	for (const operation of targetedOperations(operations)) {
		const target = operation.target;
		if (operation.action === "create") {
			createsByUuid.set(operation.uuid, operation);
			continue;
		}
		if (
			target.kind === "new" ||
			target.kind === "session" ||
			(operation.retype === undefined &&
				operation.retypeExpression === undefined &&
				fixedRetypeGuardType(operation) === undefined &&
				guardTypeExpressionOf(operation) === undefined) ||
			caseOperationTargetsProvablyDistinct(target, sessionTarget, createsByUuid)
		) {
			continue;
		}
		let index = representatives.findIndex((candidate) =>
			sameCaseOperationTargetIdentity(candidate, target),
		);
		if (index === -1) {
			index = representatives.length;
			representatives.push(target);
		}
		facts.set(operation.uuid, `session-alias:${index}`);
	}
	return facts;
}

/**
 * Every case type the form's loaded session case can have after its advanced
 * operation program finishes.
 *
 * A direct several-case form link carries the exact loaded identities into the
 * destination. Its session datum is authored for one case type, so admitting
 * that carry from the module's pre-submit type alone is unsound when a
 * session-targeted operation, or a runtime target that may alias one selected
 * case, can retype it first.
 *
 * Conditions are tracked as branch facts rather than treating every retype as
 * final. The inherited guard map is the same one the XForm and Preview use: an
 * unconditional restoration guarded by the earlier conditional transition
 * therefore closes that branch, while a conditional restoration leaves both
 * types possible. The bounded-state fallback returns every type from an exact
 * or possible-alias transition, using that same identity proof to leave
 * provably distinct retypes out. It can refuse an exceptionally branch-heavy
 * program, but it can never admit an unsafe automatic carry.
 */
export function possibleFinalSessionCaseTypes(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[] = orderedCaseOperations(
		doc.forms[formUuid] ?? {},
	),
): ReadonlySet<string> {
	const physical = caseOperationsInSubmissionOrder(doc, formUuid, operations);
	const initialCaseTypes = initialSessionCaseTypes(doc, formUuid);
	if (initialCaseTypes.length === 0) return new Set();

	const inheritedGuards = caseOperationConditionalGuardUuids(
		doc,
		formUuid,
		operations,
	);
	const operationsByUuid = new Map(
		operations.map((operation) => [operation.uuid, operation]),
	);
	const aliasFacts = sessionAliasFactsByOperation(operations);
	const conservativeTypes = new Set(initialCaseTypes);
	const resultsOf = (operation: TargetedCaseOperation): ReadonlySet<string> => {
		const guardExpression = guardTypeExpressionOf(operation);
		if (guardExpression !== undefined)
			return possibleCaseTypeFormulaOutputs(guardExpression) ?? new Set([""]);
		const fixedGuardType = fixedRetypeGuardType(operation);
		if (fixedGuardType !== undefined) return new Set([fixedGuardType]);
		return operation.retypeExpression !== undefined
			? (possibleCaseTypeFormulaOutputs(operation.retypeExpression) ??
					new Set([""]))
			: new Set(operation.retype === undefined ? [] : [operation.retype]);
	};
	for (const operation of targetedOperations(physical)) {
		if (
			operation.action !== "create" &&
			(operation.target.kind === "session" || aliasFacts.has(operation.uuid))
		) {
			for (const result of resultsOf(operation)) conservativeTypes.add(result);
			const guardType = skippedRetypeGuardType(operation);
			if (guardType !== undefined) conservativeTypes.add(guardType);
		}
	}

	let states: SessionCaseTypeState[] = initialCaseTypes.map((caseType) => ({
		caseType,
		trueFacts: new Set(),
		falseFacts: new Set(),
	}));

	for (const operation of targetedOperations(physical)) {
		const results = resultsOf(operation);
		const fallback = skippedRetypeGuardType(operation);
		const targetById = targetsCaseIdWithoutTypeAssertion(operation);
		if (
			operation.action === "create" ||
			results.size === 0 ||
			(!targetById &&
				results.size === 1 &&
				results.has(operation.caseType) &&
				(fallback === undefined || fallback === operation.caseType))
		) {
			continue;
		}

		const aliasFact =
			operation.target.kind === "session"
				? undefined
				: aliasFacts.get(operation.uuid);
		if (operation.target.kind !== "session" && aliasFact === undefined) {
			continue;
		}

		const requiredFacts = new Set<string>();
		let neverExecutes = false;
		const includeCondition = (guardUuid: Uuid): void => {
			const condition = operationsByUuid.get(guardUuid)?.condition;
			if (condition?.kind === "match-all") return;
			if (condition?.kind === "match-none") {
				neverExecutes = true;
				return;
			}
			requiredFacts.add(conditionFact(guardUuid));
		};
		for (const guardUuid of inheritedGuards.get(operation.uuid) ?? []) {
			includeCondition(guardUuid);
		}
		if (operation.condition !== undefined) includeCondition(operation.uuid);
		const retypeCondition =
			guardTypeExpressionOf(operation) === undefined
				? operation.retypeCondition
				: undefined;
		if (retypeCondition?.kind === "match-none" && fallback === undefined)
			continue;
		const typeFact =
			retypeCondition !== undefined && retypeCondition.kind !== "match-all"
				? `type-change:${operation.uuid}`
				: undefined;
		if (operation.forEach !== undefined)
			requiredFacts.add(`repeat-has-rows:${operation.forEach.repeat}`);
		if (aliasFact !== undefined) requiredFacts.add(aliasFact);
		if (neverExecutes) continue;

		const next: SessionCaseTypeState[] = [];
		for (const state of states) {
			if (
				(!targetById && state.caseType !== operation.caseType) ||
				[...requiredFacts].some((fact) => state.falseFacts.has(fact))
			) {
				next.push(state);
				continue;
			}

			const unknownFacts = [...requiredFacts].filter(
				(fact) => !state.trueFacts.has(fact),
			);
			const executingTrueFacts = new Set(state.trueFacts);
			for (const fact of unknownFacts) executingTrueFacts.add(fact);
			if (
				retypeCondition?.kind !== "match-none" &&
				(typeFact === undefined || !state.falseFacts.has(typeFact))
			)
				for (const caseType of results)
					next.push({
						caseType,
						trueFacts:
							typeFact === undefined
								? executingTrueFacts
								: new Set([...executingTrueFacts, typeFact]),
						falseFacts: state.falseFacts,
					});
			if (typeFact !== undefined && !state.trueFacts.has(typeFact))
				next.push({
					caseType: fallback ?? state.caseType,
					trueFacts: executingTrueFacts,
					falseFacts: new Set([...state.falseFacts, typeFact]),
				});

			// Partition the skipped branch by the first unknown fact that is
			// false. This preserves exact truth facts for later conditions/aliases
			// without enumerating arbitrary values of conditions after that point.
			for (const [index, falseFact] of unknownFacts.entries()) {
				const skippedTrueFacts = new Set(state.trueFacts);
				for (const trueFact of unknownFacts.slice(0, index)) {
					skippedTrueFacts.add(trueFact);
				}
				next.push({
					caseType: state.caseType,
					trueFacts: skippedTrueFacts,
					falseFacts: new Set([...state.falseFacts, falseFact]),
				});
			}
		}

		states = dedupeSessionCaseTypeStates(next);
		if (states.length > MAX_SESSION_CASE_TYPE_STATES) {
			return conservativeTypes;
		}
	}

	return new Set(states.map((state) => state.caseType));
}

/**
 * Runtime expression targets are authorized against the one pre-submission
 * case snapshot, even after an earlier operation has semantically retyped the
 * same identity. This projection keeps the snapshot lookup type separate from
 * the rolling type checked by `analyzeCaseOperationTargetOrder`.
 */
export function caseOperationExpressionSnapshotTypes(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[] = orderedCaseOperations(
		doc.forms[formUuid] ?? {},
	),
): ReadonlyMap<Uuid, CaseOperationExpressionSnapshotTypes> {
	return analyzeCaseOperationTargetOrder(doc, formUuid, operations)
		.expressionSnapshotTypes;
}

export function targetsOpeningChoice(operation: CaseOperation): boolean {
	return (
		operation.action !== "create" &&
		operation.target?.kind === "expression" &&
		((operation.placement?.kind === "save-to-case" &&
			operation.placement.directSelectionId === true) ||
			(operation.placement?.kind === "advanced" &&
				isSelectedEntryCaseTarget(operation.target)))
	);
}

function directOpeningSelection(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: TargetedCaseOperation,
) {
	if (!targetsOpeningChoice(operation)) return undefined;
	const index = orderSelectionIndex(doc, formUuid, operation.target);
	return index === undefined
		? undefined
		: orderCaseSelections(doc, formUuid)[index];
}

/** Types a named case can have at each physical use. A repeated row can
 * start after any number of previous rows. A relevant group joins its
 * executed and skipped branches only after its last submitted child.
 * Null denotes an open type calculation. */
function typesEnteringCaseChanges(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	retainOrigins: boolean,
	sessionGuardBlocks: ReadonlySet<Uuid>,
): ReadonlyMap<Uuid, CaseTypeFlow> {
	const incoming = new Map<Uuid, CaseTypeFlow>();
	if (
		!operations.some(
			(op) =>
				op.retype !== undefined ||
				op.retypeExpression ||
				finalGuardLiteral(op, sessionGuardBlocks) ||
				guardTypeExpressionOf(op),
		)
	)
		return incoming;
	const layout = caseEffectLayout(doc, formUuid, operations, undefined, true);
	if (layout === undefined) return incoming;
	const flow: DirectCaseTypes = new Map();
	const caseTypes = initialSessionCaseTypes(doc, formUuid);
	const [caseType] = caseTypes;
	const own = ownOperationOf(operations);
	const selections = orderCaseSelections(doc, formUuid);
	for (const selection of selections) {
		const alsoOffers =
			selection.source.kind === "choose"
				? doc.modules[selection.source.module]?.caseListConfig
						?.additionalCaseTypes
				: undefined;
		flow.set(
			`selection:${selection.uuid}`,
			new Set([selection.caseType, ...(alsoOffers ?? [])]),
		);
	}
	if (caseType !== undefined) {
		flow.set("session", new Set(caseTypes));
		if (own && doc.forms[formUuid]?.type === "registration")
			flow.set(own.uuid, new Set([caseType]));
	}
	const expressionTarget = (expression: Expression | undefined) => {
		if (expression?.kind !== "term" || expression.term.kind !== "session-datum")
			return undefined;
		const { datum } = expression.term;
		const index = orderSelectionIndex(doc, formUuid, {
			kind: "expression",
			expr: expression,
		});
		if (index !== undefined)
			return `selection:${selections[index].uuid}` as const;
		if (
			datum.kind === "selected-case" &&
			datum.module === firstModuleListingForm(doc.formOrder, formUuid)
		)
			return "session";
		return undefined;
	};
	const createdTarget = (target: CaseTarget) => {
		switch (target.kind) {
			case "session":
				return "session";
			case "op":
				return target.opUuid;
			case "expression":
				return expressionTarget(target.expr);
			case "new": {
				const field =
					target.idFrom === undefined ? undefined : doc.fields[target.idFrom];
				const starting =
					field && "default_value" in field ? field.default_value : undefined;
				return expressionTarget(target.expr ?? starting);
			}
		}
	};
	const apply = (current: DirectCaseTypes, operation: CaseOperation) => {
		if (
			operation.action === "own" ||
			operation.condition?.kind === "match-none"
		)
			return;
		if (operation.action === "create") {
			const target = retainOrigins
				? createdTarget(operation.target)
				: undefined;
			const origin = target === undefined ? undefined : current.get(target);
			if (origin !== undefined)
				incoming.set(
					operation.uuid,
					joinCaseTypes(incoming.get(operation.uuid), origin),
				);
			const after =
				possibleCaseOperationResultTypes(operation, operation.caseType) ??
				(retainOrigins ? (origin ?? new Set([operation.caseType])) : null);
			current.set(operation.uuid, after);
			if (target !== undefined && origin !== undefined)
				current.set(
					target,
					operation.condition === undefined ||
						operation.condition.kind === "match-all"
						? after
						: joinCaseTypes(origin, after),
				);
			return;
		}
		const selected = directOpeningSelection(doc, formUuid, operation);
		const target =
			selected !== undefined
				? (`selection:${selected.uuid}` as const)
				: operation.target.kind === "session"
					? "session"
					: operation.target.kind === "op"
						? operation.target.opUuid
						: retainOrigins && operation.target.kind === "expression"
							? expressionTarget(operation.target.expr)
							: undefined;
		if (target === undefined) return;
		const before = current.get(target);
		if (before === undefined) return;
		incoming.set(
			operation.uuid,
			joinCaseTypes(incoming.get(operation.uuid), before),
		);
		if (
			finalGuardLiteral(operation, sessionGuardBlocks) === undefined &&
			guardTypeExpressionOf(operation) === undefined &&
			((operation.retype === undefined &&
				operation.retypeExpression === undefined) ||
				(operation.retypeCondition?.kind === "match-none" &&
					skippedRetypeGuardType(operation) === undefined))
		)
			return;
		const after =
			possibleCaseOperationResultTypes(
				operation,
				before ?? undefined,
				sessionGuardBlocks,
			) ?? (retainOrigins ? before : null);
		current.set(
			target,
			operation.condition !== undefined &&
				operation.condition.kind !== "match-all"
				? joinCaseTypes(before, after)
				: after,
		);
	};
	walkCaseTypeFlow(layout, flow, apply);
	return incoming;
}

/** Types that can contribute existing properties to the addressed ID. If a
 * calculation can produce arbitrary type text, it still carries the incoming
 * record's properties to later changes on that ID. */
export function caseTypeSourcesAtCaseChanges(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
): ReadonlyMap<Uuid, CaseTypeFlow> {
	return typesEnteringCaseChanges(
		doc,
		formUuid,
		operations,
		true,
		unplacedSessionGuardBlocks(doc, formUuid, operations),
	);
}

export type OrderPlacements = ReadonlyMap<
	Uuid | "own-close",
	{ readonly placement: Pick<CasePlacement, "kind"> }
>;

export function analyzeCaseOperationTargetOrder(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	placements?: OrderPlacements,
): CaseOperationTargetOrder {
	return analyzeCaseOperationTargetOrderUnder(
		documentScope(doc),
		formUuid,
		operations,
		placements,
	);
}

/** What `analyzeCaseOperationTargetOrder` finds. */
export interface CaseOperationTargetOrder {
	readonly violations: CaseOperationTargetTypeOrderViolation[];
	readonly guards: ReadonlyMap<Uuid, ReadonlySet<Uuid>>;
	readonly directTargetTypes: ReadonlyMap<Uuid, ReadonlySet<string>>;
	readonly typeChangesMet: ReadonlyMap<Uuid, CaseChangeTypesMet>;
	readonly expressionSnapshotTypes: ReadonlyMap<
		Uuid,
		CaseOperationExpressionSnapshotTypes
	>;
}

/** `analyzeCaseOperationTargetOrder` under `scope`. */
export function analyzeCaseOperationTargetOrderUnder(
	scope: LinkScope,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	placements?: OrderPlacements,
): CaseOperationTargetOrder {
	const { doc } = scope;
	const physical = caseOperationsInSubmissionOrder(doc, formUuid, operations);
	const physicalInputs = typesEnteringCaseChanges(
		doc,
		formUuid,
		operations,
		false,
		unplacedSessionGuardBlocksUnder(scope, formUuid, operations, placements),
	);
	// A placed native change retains the case ID even when a preceding change
	// was skipped. A generated typed change still inherits the condition that
	// supplied its declared type. Repeating retypes use the possible row inputs.
	const positionedChanges = new Set<Uuid>();
	for (const uuid of descendantFieldUuids(doc, formUuid)) {
		const field = doc.fields[uuid];
		if (field?.kind === "case_change")
			positionedChanges.add(field.operationUuid);
	}
	const repeatOfChange = new Map(
		operations.flatMap((operation) =>
			operation.forEach === undefined
				? []
				: [[operation.uuid, operation.forEach.repeat] as const],
		),
	);
	const repeatedRetypes = new Set(
		operations.flatMap((operation) =>
			operation.forEach !== undefined &&
			(operation.retype !== undefined ||
				operation.retypeExpression !== undefined ||
				guardTypeExpressionOf(operation) !== undefined)
				? [operation.uuid]
				: [],
		),
	);
	const state: TargetTypeState[] = [];
	const typeChangingTargets: TypeChangingTargetState[] = [];
	const conditions = new Map(
		targetedOperations(operations).map((operation) => [
			operation.uuid,
			operation.condition,
		]),
	);
	const rootTextFields = scalarTextFields(
		doc,
		fieldsOutsideRepeats(doc, formUuid),
	);
	const createsByUuid = registrationOwnCreates(doc, formUuid, operations);
	const sessionTypes = initialSessionCaseTypes(doc, formUuid);
	const [moduleCaseType] = sessionTypes;
	const formType = doc.forms[formUuid]?.type;
	if (moduleCaseType !== undefined) {
		state.push({
			target: { kind: "session" },
			caseType: moduleCaseType,
			snapshotCaseType: moduleCaseType,
			...(sessionTypes.length > 1 && { possibleTypes: new Set(sessionTypes) }),
			guardUuids: new Set(),
		});
		// A registration's own arm creates the form's case. Every other
		// operation names it as `op` (or `id-of`) of the arm. Its id exists
		// from the moment the form opens (`case_id_new_<type>_0`), whatever the
		// form's open condition says, so a consumer inherits no guard from it.
		const own = ownOperationOf(operations);
		if (own !== undefined && formType === "registration") {
			state.push({
				target: { kind: "op", opUuid: own.uuid },
				caseType: moduleCaseType,
				snapshotCaseType: moduleCaseType,
				guardUuids: new Set(),
			});
		}
	}
	const selectionTypesByRoute: ReadonlyMap<Uuid, string>[] = [];
	if (
		targetedOperations(physical).some((op) =>
			directOpeningSelection(doc, formUuid, op),
		)
	) {
		const routes = [
			formUuid,
			...Object.values(doc.forms)
				.filter((form) => form.shadowOf?.form === formUuid)
				.map((form) => form.uuid),
		];
		for (const route of routes)
			selectionTypesByRoute.push(
				new Map(
					orderCaseSelections(doc, route).flatMap((selection) =>
						selection.source.kind === "choose"
							? [[selection.uuid, selection.caseType]]
							: [],
					),
				),
			);
	}
	const openingSelections = orderCaseSelections(doc, formUuid);
	const differentManualOpeningTypes = (
		left: KnownTarget,
		right: KnownTarget,
	) => {
		const leftIndex = orderSelectionIndex(doc, formUuid, left);
		const rightIndex = orderSelectionIndex(doc, formUuid, right);
		if (
			leftIndex === undefined ||
			rightIndex === undefined ||
			leftIndex === rightIndex ||
			!selectionTypesByRoute.length
		)
			return false;
		const a = openingSelections[leftIndex]?.uuid;
		const b = openingSelections[rightIndex]?.uuid;
		return (
			a !== undefined &&
			b !== undefined &&
			selectionTypesByRoute.every((types) => {
				const leftType = types.get(a);
				const rightType = types.get(b);
				return (
					leftType !== undefined &&
					rightType !== undefined &&
					leftType !== rightType
				);
			})
		);
	};
	const targetsProvablyDistinct = (left: KnownTarget, right: KnownTarget) =>
		differentManualOpeningTypes(left, right) ||
		caseOperationTargetsProvablyDistinct(left, right, createsByUuid);
	const directSelections = new Set<Uuid>();
	for (const operation of targetedOperations(physical)) {
		const selection = directOpeningSelection(doc, formUuid, operation);
		if (!selection || operation.target.kind !== "expression") continue;
		directSelections.add(operation.uuid);
		if (!findTargetState(state, operation.target))
			state.push({
				target: operation.target,
				caseType: selection.caseType,
				snapshotCaseType: selection.caseType,
				guardUuids: new Set(),
			});
	}
	const violations: CaseOperationTargetTypeOrderViolation[] = [];
	const guards = new Map<Uuid, ReadonlySet<Uuid>>();
	const expressionSnapshotTypes = new Map<
		Uuid,
		CaseOperationExpressionSnapshotTypes
	>();

	const directTargetTypes = new Map<Uuid, ReadonlySet<string>>();
	const typeChangesMet = new Map<Uuid, CaseChangeTypesMet>();
	const allocationGuards = new Map<Uuid, ReadonlySet<Uuid>>();
	const assertType = (
		operationUuid: Uuid,
		slot: CaseOperationTargetTypeOrderViolation["slot"],
		target: KnownTarget,
		expectedType: string,
		requiredGuards: Set<Uuid>,
	): TargetTypeState | undefined => {
		let known = findTargetState(state, target);
		if (known === undefined) {
			// The first expression-target assertion is authorized later from the
			// server-owned descriptor. Remember it so an exact later expression
			// participates in deterministic retype ordering.
			if (target.kind === "expression") {
				known = {
					target,
					caseType: expectedType,
					snapshotCaseType: expectedType,
					guardUuids: new Set(),
				};
				state.push(known);
			}
		}
		const direct =
			slot === "target" &&
			(target.kind === "op" ||
				target.kind === "session" ||
				directSelections.has(operationUuid));
		const traced = direct ? physicalInputs.get(operationUuid) : undefined;
		const actual = traced?.size === 1 ? [...traced][0] : known?.caseType;
		const directAlternatives = !direct
			? undefined
			: traced === undefined
				? known?.possibleTypes
				: (traced ?? undefined);
		if (
			directAlternatives !== undefined &&
			(directAlternatives.size > 1 || traced === undefined)
		)
			directTargetTypes.set(operationUuid, directAlternatives);
		if (
			known !== undefined &&
			expectedType !== actual &&
			!directAlternatives?.has(expectedType)
		) {
			violations.push({
				operationUuid,
				slot,
				expectedType,
				actualType: actual ?? known.caseType,
				kind: "known-identity",
				retyped: actual !== known.snapshotCaseType,
			});
		} else if (known !== undefined) {
			const needed =
				target.kind === "op"
					? (allocationGuards.get(target.opUuid) ?? known.guardUuids)
					: directAlternatives !== undefined &&
							positionedChanges.has(operationUuid)
						? []
						: [...known.guardUuids].filter(
								(uuid) =>
									!(
										directAlternatives !== undefined &&
										repeatedRetypes.has(uuid) &&
										repeatOfChange.get(uuid) ===
											repeatOfChange.get(operationUuid)
									),
							);
			for (const guardUuid of needed) requiredGuards.add(guardUuid);
		}

		// Two different runtime expressions (or an expression and the session
		// case) can still resolve to one concrete id. The immutable casedb type
		// filter cannot see an earlier retype: it would happily resolve the old
		// snapshot row and Core would apply this operation to the new rolling
		// type. Unless identities are statically equal or provably distinct, any
		// differing post-transition type is therefore a soundness violation.
		const aliasChanges = typeChangingTargets.filter(
			(change) =>
				change.caseType !== expectedType &&
				!sameCaseOperationTargetIdentity(change.target, target) &&
				!targetsProvablyDistinct(change.target, target) &&
				!disjointCaseOperationConditions(
					conditions.get(change.operationUuid),
					conditions.get(operationUuid),
					rootTextFields,
				),
		);
		const possibleAliasTypes = new Set(
			aliasChanges.map((change) => change.caseType),
		);
		// A change that names its case directly (the selected case, a case a
		// create of the form makes, a case an opening step chooses) submits that
		// case's ID and nothing of its type. A device and CommCare HQ's server
		// apply it to the case that ID names, whatever type an earlier create
		// or type change of the form left on it (Core's `CaseXmlParser.
		// updateCase`, HQ's `update_strategy.py::_apply_update_action`). It
		// reaches each such type, and its writes keep one meaning on each
		// (`validateCaseOperations`, over `possibleCaseOperationWriteTypes`).
		if (direct && possibleAliasTypes.size > 0) {
			const reachable = new Set([
				...(directTargetTypes.get(operationUuid) ??
					directAlternatives ?? [actual ?? expectedType]),
				expectedType,
				...possibleAliasTypes,
			]);
			directTargetTypes.set(operationUuid, reachable);
			typeChangesMet.set(operationUuid, {
				types: reachable,
				changes: [
					...new Set([
						...(typeChangesMet.get(operationUuid)?.changes ?? []),
						...aliasChanges.map((change) => change.operationUuid),
					]),
				],
			});
			return known;
		}
		for (const possibleAliasType of possibleAliasTypes) {
			violations.push({
				operationUuid,
				slot,
				expectedType,
				actualType: possibleAliasType,
				kind: "possible-runtime-alias",
				retyped: true,
			});
		}
		return known;
	};

	for (const operation of targetedOperations(physical)) {
		const requiredGuards = new Set<Uuid>();
		let expressionTargetSnapshotType: string | undefined;
		const expressionLinkSnapshotTypes = new Map<number, string>();
		for (const dependency of caseOperationDependencyUuids(operation)) {
			const producer = findTargetState(state, {
				kind: "op",
				opUuid: dependency,
			});
			for (const guardUuid of allocationGuards.get(dependency) ??
				producer?.guardUuids ??
				[]) {
				requiredGuards.add(guardUuid);
			}
		}

		if (
			operation.action !== "create" &&
			operation.target.kind !== "new" &&
			!targetsCaseIdWithoutTypeAssertion(operation)
		) {
			const known = assertType(
				operation.uuid,
				"target",
				operation.target,
				operation.caseType,
				requiredGuards,
			);
			if (operation.target.kind === "expression") {
				expressionTargetSnapshotType = known?.snapshotCaseType;
			}
		}

		if (
			operation.action === "update" &&
			operation.target.kind === "session" &&
			(operation.rename !== undefined || operation.owner !== undefined) &&
			targetsCaseIdWithoutTypeAssertion(operation) &&
			!positionedChanges.has(operation.uuid) &&
			!(
				operation.placement?.kind === "save-to-case" &&
				operation.placement.editorCaseType !== undefined
			)
		) {
			const prior = findTargetState(state, operation.target);
			// A generated rename or owner change for the new type still follows the
			// condition that first supplies that type on the selected record.
			if (
				prior?.caseType === operation.caseType &&
				prior.snapshotCaseType !== operation.caseType
			)
				for (const guard of prior.guardUuids) requiredGuards.add(guard);
		}

		for (const [linkIndex, link] of (operation.links ?? []).entries()) {
			if (
				!linkAssertsCaseType(
					link,
					placements?.get(operation.uuid)?.placement ?? operation.placement,
				)
			)
				continue;
			const known = assertType(
				operation.uuid,
				`link:${link.identifier}`,
				link.target,
				link.targetType,
				requiredGuards,
			);
			if (link.target.kind === "expression" && known !== undefined) {
				expressionLinkSnapshotTypes.set(linkIndex, known.snapshotCaseType);
			}
		}
		guards.set(operation.uuid, requiredGuards);
		expressionSnapshotTypes.set(operation.uuid, {
			...(expressionTargetSnapshotType === undefined
				? {}
				: { target: expressionTargetSnapshotType }),
			links: expressionLinkSnapshotTypes,
		});

		// Establish effects only after every target/link assertion has added its
		// inherited guards. The operation wrapper is one atomic unit, so a guard
		// needed by a link also guards the created identity or retype result.
		const outputGuards = new Set(requiredGuards);
		if (operation.condition !== undefined) outputGuards.add(operation.uuid);
		const changedType = assignedCaseType(operation);
		if (operation.action === "create") {
			createsByUuid.set(operation.uuid, operation);
			allocationGuards.set(operation.uuid, outputGuards);
			const possibleTypes = possibleCaseOperationResultTypes(
				operation,
				operation.caseType,
			);
			const alternatives =
				possibleTypes !== undefined &&
				(possibleTypes.size > 1 || !possibleTypes.has(operation.caseType))
					? possibleTypes
					: undefined;
			rememberTargetState(
				state,
				{ kind: "op", opUuid: operation.uuid },
				changedType ?? operation.caseType,
				outputGuards,
				alternatives,
			);
			rememberTypeChangingTarget(
				typeChangingTargets,
				{ kind: "op", opUuid: operation.uuid },
				changedType ?? operation.caseType,
				operation.uuid,
			);
		} else if (operation.target.kind !== "new") {
			if (changedType === undefined) continue;
			const direct =
				operation.target.kind === "op" ||
				operation.target.kind === "session" ||
				directSelections.has(operation.uuid);
			const previous = direct
				? findTargetState(state, operation.target)
				: undefined;
			const before =
				previous?.possibleTypes ??
				(previous?.caseType ? new Set([previous.caseType]) : undefined);
			const result =
				previous === undefined
					? undefined
					: possibleCaseOperationResultTypes(operation, before);
			const mayKeepPriorType =
				operation.forEach !== undefined ||
				(operation.condition !== undefined &&
					operation.condition.kind !== "match-all");
			const alternatives = mayKeepPriorType
				? before !== undefined && result !== undefined
					? new Set([...before, ...result])
					: undefined
				: result;
			if (
				changedType !== operation.caseType &&
				operation.forEach !== undefined &&
				!targetsCaseIdWithoutTypeAssertion(operation) &&
				!repeatedRetypeTargetsFreshCorrelatedCase(operation, createsByUuid)
			) {
				const typesAtEntry = physicalInputs.get(operation.uuid);
				if (typesAtEntry !== undefined && typesAtEntry !== null)
					directTargetTypes.set(operation.uuid, typesAtEntry);
				else if (alternatives !== undefined && typesAtEntry === undefined)
					directTargetTypes.set(operation.uuid, alternatives);
				else
					violations.push({
						operationUuid: operation.uuid,
						slot: "target",
						expectedType: operation.caseType,
						actualType: changedType,
						kind: "repeat-alias",
						retyped: true,
					});
			}
			rememberTargetState(
				state,
				operation.target,
				alternatives?.size === 1 ? [...alternatives][0] : changedType,
				outputGuards,
				alternatives !== undefined && alternatives.size > 1
					? alternatives
					: undefined,
			);
			rememberTypeChangingTarget(
				typeChangingTargets,
				operation.target,
				changedType,
				operation.uuid,
			);
		}
	}

	// An actual Case Management block writes the selected ID even if an
	// earlier form effect has changed the case that ID names. The signed
	// executor uses the opened row to authorize the ID, then applies its
	// leaves to the type at this point in the submitted block order.
	const own = ownOperationOf(operations);
	const ownPlacement =
		own === undefined
			? undefined
			: (placements?.get(own.uuid)?.placement ?? own.placement);
	// A shared update also submits each selected ID directly. Neither the
	// generated wire block nor the signed executor reselects it by case type.
	const sharedUpdate = formSelectsSeveralCases(doc, formUuid);
	const nativeOwn =
		ownPlacement?.kind === "basic" ||
		ownPlacement?.kind === "advanced" ||
		sharedUpdate;
	if (
		!nativeOwn &&
		moduleCaseType !== undefined &&
		ownOperationRequiresSessionType(doc, formUuid, operations)
	) {
		const sessionTarget: KnownTarget = { kind: "session" };
		for (const change of typeChangingTargets) {
			if (change.caseType === moduleCaseType) continue;
			if (directSelections.has(change.operationUuid)) continue;
			if (sameCaseOperationTargetIdentity(change.target, sessionTarget)) {
				violations.push({
					operationUuid: change.operationUuid,
					slot: "ordinary",
					expectedType: moduleCaseType,
					actualType: change.caseType,
					kind: "known-identity",
					retyped: true,
				});
			} else if (!targetsProvablyDistinct(change.target, sessionTarget)) {
				violations.push({
					operationUuid: change.operationUuid,
					slot: "ordinary",
					expectedType: moduleCaseType,
					actualType: change.caseType,
					kind: "possible-runtime-alias",
					retyped: true,
				});
			}
		}
	}
	return {
		violations,
		guards,
		expressionSnapshotTypes,
		directTargetTypes,
		typeChangesMet,
	};
}

/**
 * Whether a loading form's own arm has a type-sensitive use of the form's
 * loaded case: a rename, an owner, a write or a link. An own arm that does
 * none of these only closes the case, which needs an id and no type.
 */
export function ownOperationRequiresSessionType(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[] = orderedCaseOperations(
		doc.forms[formUuid] ?? {},
	),
): boolean {
	const form = doc.forms[formUuid];
	if (form === undefined || !CASE_LOADING_FORM_TYPES.has(form.type)) {
		return false;
	}
	const own = ownOperationOf(operations);
	return (
		own !== undefined &&
		(own.name !== undefined ||
			own.owner !== undefined ||
			(own.writes?.length ?? 0) > 0 ||
			(own.links?.length ?? 0) > 0)
	);
}

/**
 * The creates an order proof starts from: a registration's own arm, which
 * creates the form's new case under a generated id, keyed by its uuid.
 */
function registrationOwnCreates(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
): Map<Uuid, CaseOperation> {
	const creates = new Map<Uuid, CaseOperation>();
	if (doc.forms[formUuid]?.type !== "registration") return creates;
	const own = ownOperationOf(operations);
	if (own !== undefined) creates.set(own.uuid, own);
	return creates;
}

export function exactOperationTargetUuid(
	target: KnownTarget,
): Uuid | undefined {
	if (target.kind === "op") return target.opUuid;
	if (target.kind === "expression" && target.expr.kind === "id-of") {
		return target.expr.opUuid;
	}
	return undefined;
}

function staticExpressionCaseId(target: KnownTarget): string | undefined {
	if (
		target.kind === "expression" &&
		target.expr.kind === "term" &&
		target.expr.term.kind === "literal" &&
		typeof target.expr.term.value === "string"
	) {
		return target.expr.term.value;
	}
	return undefined;
}

/**
 * Identities that cannot alias without a UUID collision. Two operation-created
 * cases have distinct operation namespaces; a generated create is also fresh
 * relative to every pre-submission session/expression target. Authored-key
 * creates may be retries of an existing session/expression case, so only their
 * separation from a different operation UUID is provable. The worker's record
 * is a `commcare-user` case, a type no other target can name (no operation
 * works on a reserved type, and an expression target is read under its
 * operation's type), so it is distinct from every other target.
 */
export function caseOperationTargetsProvablyDistinct(
	left: KnownTarget,
	right: KnownTarget,
	createsByUuid: ReadonlyMap<Uuid, CaseOperation>,
): boolean {
	if ((left.kind === "worker-record") !== (right.kind === "worker-record"))
		return true;
	const leftOp = exactOperationTargetUuid(left);
	const rightOp = exactOperationTargetUuid(right);
	const exactCreate = (uuid: Uuid | undefined): boolean => {
		const operation = uuid === undefined ? undefined : createsByUuid.get(uuid);
		return (
			operation?.action === "create" &&
			operation.target.kind === "new" &&
			operation.target.expr !== undefined
		);
	};
	if (leftOp !== undefined && rightOp !== undefined) {
		const prefixOf = (uuid: Uuid) => {
			const create = createsByUuid.get(uuid);
			return create?.action === "create" &&
				create.placement?.kind === "save-to-case"
				? caseIdOriginPrefix(create.placement.keyedCaseOrigin, create.caseType)
				: undefined;
		};
		const leftPrefix = prefixOf(leftOp);
		return (
			leftOp !== rightOp &&
			!exactCreate(leftOp) &&
			!exactCreate(rightOp) &&
			(leftPrefix === undefined || leftPrefix !== prefixOf(rightOp))
		);
	}
	if (leftOp !== undefined && generatedCreate(createsByUuid.get(leftOp))) {
		return true;
	}
	if (rightOp !== undefined && generatedCreate(createsByUuid.get(rightOp))) {
		return true;
	}
	if (
		leftOp !== undefined &&
		authoredCreateCannotEqualExpression(createsByUuid.get(leftOp), right)
	) {
		return true;
	}
	if (
		rightOp !== undefined &&
		authoredCreateCannotEqualExpression(createsByUuid.get(rightOp), left)
	) {
		return true;
	}
	const leftLiteral = staticExpressionCaseId(left);
	const rightLiteral = staticExpressionCaseId(right);
	return (
		leftLiteral !== undefined &&
		rightLiteral !== undefined &&
		leftLiteral !== rightLiteral
	);
}

function authoredCreateCannotEqualExpression(
	operation: CaseOperation | undefined,
	target: KnownTarget,
): boolean {
	if (
		operation?.action !== "create" ||
		operation.target.kind !== "new" ||
		operation.target.idFrom === undefined ||
		target.kind !== "expression"
	) {
		return false;
	}
	if (
		target.expr.kind === "term" &&
		target.expr.term.kind === "field" &&
		target.expr.term.uuid === operation.target.idFrom &&
		target.expr.term.rootWildcard === undefined &&
		operation.forEach === undefined
	) {
		// A different row can contain the full prefixed ID. A wildcard
		// target can also retain it after the key answer changes.
		return true;
	}
	const literal = staticExpressionCaseId(target);
	return (
		literal !== undefined && !literal.startsWith(`${AUTHORED_CASE_ID_VERSION}:`)
	);
}

/** Whether `operation` creates a case under a fresh generated id: a create
 *  with no authored key, or a registration's own arm (the only own arm an
 *  order proof records as a create). */
export function generatedCreate(operation: CaseOperation | undefined): boolean {
	if (operation?.action === "own") return true;
	return (
		operation?.action === "create" &&
		operation.target.kind === "new" &&
		operation.target.idFrom === undefined &&
		operation.target.expr === undefined
	);
}

function repeatedRetypeTargetsFreshCorrelatedCase(
	operation: CaseOperation,
	createsByUuid: ReadonlyMap<Uuid, CaseOperation>,
): boolean {
	if (operation.forEach === undefined || operation.target.kind !== "op") {
		return false;
	}
	const producer = createsByUuid.get(operation.target.opUuid);
	return (
		generatedCreate(producer) &&
		producer?.forEach?.repeat === operation.forEach.repeat
	);
}

function findTargetState(
	state: readonly TargetTypeState[],
	target: KnownTarget,
): TargetTypeState | undefined {
	return state.find((entry) =>
		sameCaseOperationTargetIdentity(entry.target, target),
	);
}

function rememberTargetState(
	state: TargetTypeState[],
	target: KnownTarget,
	caseType: string,
	guardUuids: ReadonlySet<Uuid>,
	possibleTypes?: ReadonlySet<string>,
): void {
	const existing = findTargetState(state, target);
	if (existing === undefined) {
		state.push({
			target,
			caseType,
			snapshotCaseType: caseType,
			possibleTypes,
			guardUuids: new Set(guardUuids),
		});
	} else {
		existing.caseType = caseType;
		existing.possibleTypes = possibleTypes;
		existing.guardUuids = new Set(guardUuids);
	}
}

function rememberTypeChangingTarget(
	state: TypeChangingTargetState[],
	target: KnownTarget,
	caseType: string,
	operationUuid: Uuid,
): void {
	// Keep every transition, not only the latest nominal type. A later
	// conditional restoration runs on a narrower branch than the transition it
	// restores: A: patient->visit followed by B: visit->patient still leaves a
	// visit on A && !B. Different runtime target ASTs and the final ordinary
	// FormActions cannot inherit enough guards to make that branch disappear,
	// so alias/final-consumer safety must conservatively see the full history.
	state.push({ target, caseType, operationUuid });
}

/** Only three decisions in target order read a planned placement. A link
 * to a selected case may omit its type assertion on an Advanced action.
 * Save to Case can add a guard assignment or require the original type of
 * the form's own case. Assigning the only possible type again is inert.
 * With one sensitive change, try each distinct combination once per
 * proposed sequence. With several, plan the actual layout instead of
 * multiplying alternatives. */
export function caseOrderPlacements(
	doc: BlueprintDoc,
	formUuid: Uuid,
	saved: OrderPlacements,
): readonly OrderPlacements[] {
	const operations = orderedCaseOperations(doc.forms[formUuid]);
	const targeted = targetedOperations(operations);
	const types = initialSessionCaseTypes(doc, formUuid);
	const uniform =
		types.length === 1 &&
		targeted.every(
			(op) =>
				op.target.kind === "session" &&
				op.caseType === types[0] &&
				assignedCaseType(op) === undefined,
		);
	let variants: OrderPlacements[] | undefined;
	for (const op of operations) {
		const link = op.links?.some(
			(item) =>
				linkAssertsCaseType(item, undefined) &&
				!linkAssertsCaseType(item, { kind: "advanced" }),
		);
		const block =
			(op.action === "update" && !uniform && isUnplacedSessionGuard(op)) ||
			(op.action === "own" &&
				ownOperationRequiresSessionType(doc, formUuid, operations) &&
				targeted.some(
					(change) =>
						change.action === "create" ||
						assignedCaseType(change) !== undefined,
				));
		if (!link && !block) continue;
		if (variants) return [];
		const kinds: CasePlacement["kind"][] = ["advanced", "save-to-case"];
		if (link && block) kinds.push("basic");
		variants = kinds.map((kind) =>
			new Map(saved).set(op.uuid, { placement: { kind } }),
		);
	}
	return variants ?? [saved];
}

/** A loading form can open on the primary case type or a type the menu also offers.
 * A registration continues to create the module's primary type. */
function initialSessionCaseTypes(
	doc: BlueprintDoc,
	formUuid: Uuid,
): readonly string[] {
	const moduleUuid = firstModuleListingForm(doc.formOrder, formUuid);
	const module = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	const primary = module?.caseType;
	if (primary === undefined) return [];
	const formType = doc.forms[formUuid]?.type;
	return formType !== undefined && CASE_LOADING_FORM_TYPES.has(formType)
		? [
				...new Set([
					primary,
					...(module?.caseListConfig?.additionalCaseTypes ?? []),
				]),
			]
		: [primary];
}
