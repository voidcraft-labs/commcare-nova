import type {
	BlueprintDoc,
	CaseOperation,
	CasePlacement,
	CaseTarget,
	CaseWriteVia,
	GuardKind,
	TargetedCaseOperation,
	Uuid,
} from "@/lib/domain";
import {
	AUTHORED_CASE_ID_VERSION,
	advancedIndexHoldsSelectedId,
	CASE_LOADING_FORM_TYPES,
	caseIdOriginPrefix,
	caseOperationRunsPerSelectedCase,
	caseSelectionCardinality,
	fixedRetypeGuardType,
	guardTypeExpressionOf,
	isSelectedEntryCaseTarget,
	linksCaseIdWithoutTypeAssertion,
	moduleUuidOfForm,
	operationGuardKinds,
	orderedCaseOperations,
	orderHeldCaseChangeSiblings,
	skippedRetypeGuardType,
	targetsCaseIdWithoutTypeAssertion,
} from "@/lib/domain";
import {
	chainLoadOfTarget,
	formCaseSelections,
} from "@/lib/domain/advancedEntryDatums";
import {
	possibleCaseOperationResultTypes,
	possibleCaseTypeFormulaOutputs,
} from "@/lib/domain/caseTypeFormula";
import { type Expression, walkExpressionNodes } from "@/lib/domain/expression";
import { fixedChoiceText } from "@/lib/domain/expression/choiceValue";
import { isConditionArm } from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import { firstModuleListingForm } from "@/lib/domain/formMembership";
import { submissionLayout } from "@/lib/domain/submissionLayout";
import { deepEqual } from "./deepEqual";
import { descendantFieldUuids, orderedFieldUuids } from "./fieldWalk";

type KnownTarget = Exclude<CaseTarget, { kind: "new" }>;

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
function targetedOperations(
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

/** Every earlier-create identity one operation consumes, whether through a
 * target/link or an `id-of` nested anywhere in its expressions/conditions. */
export function caseOperationDependencyUuids(
	operation: CaseOperation,
): ReadonlySet<Uuid> {
	const refs = new Set<Uuid>();
	if (operation.target?.kind === "op") refs.add(operation.target.opUuid);
	for (const link of operation.links ?? []) {
		if (link.target?.kind === "op") refs.add(link.target.opUuid);
		if (link.target?.kind === "expression") {
			collectExpressionDependencies(link.target.expr, refs);
		}
	}
	const target = operation.target;
	if (
		(target?.kind === "expression" || target?.kind === "new") &&
		target.expr !== undefined
	)
		collectExpressionDependencies(target.expr, refs);
	for (const expression of [
		operation.action === "create" ? operation.typeChoice?.condition : undefined,
		operation.action === "create" ? operation.typeExpression : undefined,
		operation.retypeExpression,
		...(operation.guardTypeExpressions ?? []).map(({ value }) => value),
		operation.retypeCondition,
		operation.name,
		operation.owner,
		operation.rename,
		operation.renameCondition,
		operation.closeCondition,
		operation.ownerCondition,
		operation.modifiedAt,
		operation.modifiedBy,
		operation.ownerAfterCreate?.value,
		operation.ownerAfterCreate?.condition,
	]) {
		if (expression !== undefined)
			collectExpressionDependencies(expression, refs);
	}
	for (const write of operation.writes ?? []) {
		collectExpressionDependencies(write.value, refs);
		if (write.condition !== undefined) {
			collectExpressionDependencies(write.condition, refs);
		}
	}
	if (operation.condition !== undefined) {
		collectExpressionDependencies(operation.condition, refs);
	}
	return refs;
}

function collectExpressionDependencies(
	expression: Expression,
	refs: Set<Uuid>,
): void {
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "id-of") refs.add(node.opUuid);
	});
}

type CaseEffectLayoutNode =
	| {
			readonly kind: "generated";
			readonly operations: readonly CaseOperation[];
	  }
	| {
			readonly kind: "positioned";
			readonly fieldUuid: Uuid;
			readonly operation: CaseOperation;
	  }
	| {
			readonly kind: "repeat";
			readonly repeat: Uuid;
			readonly children: readonly CaseEffectLayoutNode[];
	  }
	| {
			readonly kind: "relevant-group";
			readonly condition: Expression;
			readonly children: readonly CaseEffectLayoutNode[];
	  };

/** Whether `formUuid` loads the cases its menu selects, several at once. */
function formSelectsSeveralCases(doc: BlueprintDoc, formUuid: Uuid): boolean {
	const form = doc.forms[formUuid];
	const module = moduleUuidOfForm(doc, formUuid);
	return (
		form !== undefined &&
		CASE_LOADING_FORM_TYPES.has(form.type) &&
		module !== undefined &&
		caseSelectionCardinality(doc.modules[module]) === "multiple"
	);
}

/** Whether the form itself holds where its case blocks stand: a Case change
 *  field or a kept group position (`Form.caseChangeGroups`). A layout
 *  `caseEffectLayout` derives without either is the form's default one. */
export function formHoldsCaseEffectLayout(
	doc: BlueprintDoc,
	formUuid: Uuid,
): boolean {
	if ((doc.forms[formUuid]?.caseChangeGroups ?? []).length > 0) return true;
	const { parents } = submissionLayout(formUuid, doc.fields, doc.fieldOrder);
	return [...parents.keys()].some(
		(uuid) => doc.fields[uuid]?.kind === "case_change",
	);
}

/** The case blocks' order in the authored submission template. The root's
 * generated ordinary group leads; a repeat's group comes after its children.
 * A live submission expands a repeat node in concrete row order. The caller
 * supplies an appended root sequence only where the wire plan proves Case
 * Management adds it after the authored content.
 *
 * A form that holds no layout of its own has none (`undefined`: its blocks
 * run in operation order), except a form that selects several cases and
 * holds an operation that runs per selected case. Its selected-cases group
 * at the form root stands after all of the form's content, every repeat's
 * blocks included (`lib/commcare/xform/caseOps.ts::buildCaseOperations`
 * appends it to `/data`), and a device applies a submission's blocks in
 * document order (commcare-core `DataModelPullParser.java::parseBlock`), so
 * operation order would run that group before the repeats' blocks. */
export function caseEffectLayout(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	appendedRoot?: readonly Uuid[],
	includeGeneratedOnly = false,
	placements?: ReadonlyMap<Uuid, CasePlacement>,
): readonly CaseEffectLayoutNode[] | undefined {
	const { children, parents } = submissionLayout(
		formUuid,
		doc.fields,
		doc.fieldOrder,
	);
	const groupPositions = doc.forms[formUuid]?.caseChangeGroups ?? [];
	const savedPlacementOf = (operation: CaseOperation) => {
		const placement = placements?.get(operation.uuid) ?? operation.placement;
		return placement?.kind === "save-to-case" ? placement : undefined;
	};
	const pathOf = (operation: CaseOperation): readonly string[] =>
		savedPlacementOf(operation)?.path ?? [];
	const positions = new Map<Uuid, Uuid>();
	for (const uuid of parents.keys()) {
		const field = doc.fields[uuid];
		if (field?.kind === "case_change") positions.set(field.operationUuid, uuid);
	}
	const selectsSeveral = formSelectsSeveralCases(doc, formUuid);
	if (
		positions.size === 0 &&
		groupPositions.length === 0 &&
		!appendedRoot?.length &&
		!includeGeneratedOnly &&
		!(selectsSeveral && operations.some(caseOperationRunsPerSelectedCase))
	)
		return undefined;

	const appendedIds = new Set(appendedRoot);
	const positioned = new Map<Uuid, CaseOperation>();
	const generated = new Map<
		Uuid,
		Map<Uuid | "end" | undefined, Map<string, CaseOperation[]>>
	>();
	const groupsByParent = new Map<Uuid, (typeof groupPositions)[number][]>();
	for (const group of groupPositions) {
		const parent = group.parent ?? formUuid;
		const entries = groupsByParent.get(parent) ?? [];
		entries.push(group);
		groupsByParent.set(parent, entries);
	}
	for (const operation of operations) {
		if (appendedIds.has(operation.uuid)) continue;
		const fieldUuid = positions.get(operation.uuid);
		if (fieldUuid !== undefined) {
			positioned.set(fieldUuid, operation);
			continue;
		}
		const parent =
			savedPlacementOf(operation)?.parent ??
			operation.forEach?.repeat ??
			formUuid;
		const path = pathOf(operation);
		const perSelected =
			selectsSeveral && caseOperationRunsPerSelectedCase(operation);
		const candidates = groupsByParent.get(parent);
		const key =
			path[0] ?? (perSelected ? "nova_selected_cases" : "nova_operations");
		const group = candidates?.find(({ group }) => group === key);
		const anchor =
			group?.beforeDataField ??
			(group?.defaultPosition === "last" || parent !== formUuid || perSelected
				? "end"
				: undefined);
		const byAnchor =
			generated.get(parent) ??
			new Map<Uuid | "end" | undefined, Map<string, CaseOperation[]>>();
		const groups = byAnchor.get(anchor) ?? new Map<string, CaseOperation[]>();
		const list = groups.get(key) ?? [];
		list.push(operation);
		groups.set(key, list);
		byAnchor.set(anchor, groups);
		generated.set(parent, byAnchor);
	}
	const generatedAt = (
		parent: Uuid,
		anchor?: Uuid | "end",
	): CaseEffectLayoutNode[] => {
		const entries = generated.get(parent)?.get(anchor);
		if (!entries) return [];
		const held = groupsByParent.get(parent);
		return orderHeldCaseChangeSiblings(
			[...entries],
			held?.map(({ group }) => group),
			([group]) => group,
		).map<CaseEffectLayoutNode>(([group, operations]) => {
			const rowGroups = held?.find(
				({ group: name }) => name === group,
			)?.selectedRowGroups;
			const selected =
				selectsSeveral && operations.some(caseOperationRunsPerSelectedCase);
			if (!selected) return { kind: "generated", operations };
			const byRowGroup = new Map<string, CaseOperation[]>();
			for (const operation of operations) {
				const name = pathOf(operation)[2] ?? "nova_operations";
				const siblings = byRowGroup.get(name) ?? [];
				siblings.push(operation);
				byRowGroup.set(name, siblings);
			}
			const rowGroupOrder = rowGroups?.map(({ group }) => group);
			return {
				kind: "generated",
				operations: orderHeldCaseChangeSiblings(
					[...byRowGroup],
					rowGroupOrder,
					([name]) => name,
				).flatMap(([name, siblings]) =>
					orderHeldCaseChangeSiblings(
						siblings,
						rowGroups?.find(({ group }) => group === name)?.children,
						(operation) => pathOf(operation)[3],
					),
				),
			};
		});
	};
	const walk = (parent: Uuid): CaseEffectLayoutNode[] => {
		const nodes = generatedAt(parent);
		for (const uuid of children.get(parent) ?? []) {
			nodes.push(...generatedAt(parent, uuid));
			const field = doc.fields[uuid];
			if (field === undefined) continue;
			if (field.kind === "case_change") {
				const operation = positioned.get(uuid);
				if (operation)
					nodes.push({ kind: "positioned", fieldUuid: uuid, operation });
			} else if (field.kind === "repeat") {
				const nested = walk(uuid);
				if (nested.length > 0)
					nodes.push({ kind: "repeat", repeat: uuid, children: nested });
			} else {
				const nested = walk(uuid);
				if (nested.length === 0) continue;
				if (
					"relevant" in field &&
					field.relevant &&
					field.relevant.kind !== "match-all"
				)
					nodes.push({
						kind: "relevant-group",
						condition: field.relevant,
						children: nested,
					});
				else nodes.push(...nested);
			}
		}
		nodes.push(...generatedAt(parent, "end"));
		return nodes;
	};
	const layout = walk(formUuid);
	if (appendedRoot?.length) {
		const operationsByUuid = new Map(operations.map((one) => [one.uuid, one]));
		const appended = appendedRoot.flatMap((uuid) => {
			const operation = operationsByUuid.get(uuid);
			return operation === undefined ? [] : [operation];
		});
		layout.push({ kind: "generated", operations: appended });
	}
	return layout;
}

function caseOperationsInLayout(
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

/**
 * Multiplicity scopes in the order JavaRosa encounters their case-operation
 * groups in the submitted primary instance.
 *
 * The root `nova_operations` group is the first child of `/data`. A repeated
 * group is appended to the exact repeat iteration template after that
 * template's authored children. The resulting traversal is therefore
 * root first, then repeat scopes in post-order field traversal. This derived
 * order is shared by validation and move planning so the authored sequence —
 * the `caseOperations` array's own positions — can never promise a sequence the
 * wire tree cannot represent.
 */
export function caseOperationMultiplicityScopes(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Array<Uuid | undefined> {
	const repeats = caseOperationRepeatScopes(doc, formUuid).map(
		(scope) => scope.repeat,
	);
	const groups = doc.forms[formUuid]?.caseChangeGroups?.filter(
		({ parent }) => parent === undefined,
	);
	const position = groups?.length === 1 ? groups[0].beforeDataField : undefined;
	if (position === undefined) return [undefined, ...repeats];
	if (position === "end") return [...repeats, undefined];
	const layout = submissionLayout(formUuid, doc.fields, doc.fieldOrder);
	const root = layout.children.get(formUuid) ?? [];
	const next = root.indexOf(position);
	if (next < 0) return [...repeats, undefined];
	const followsRoot = new Set(root.slice(next));
	const index = repeats.findIndex((repeat) => {
		let outer = repeat;
		for (
			let parent = layout.parents.get(outer);
			parent !== undefined && parent !== formUuid;
			parent = layout.parents.get(outer)
		)
			outer = parent;
		return followsRoot.has(outer);
	});
	return index < 0
		? [...repeats, undefined]
		: [...repeats.slice(0, index), undefined, ...repeats.slice(index)];
}

/** Repeat definitions in post-order, with the repeat that encloses each row. */
export function caseOperationRepeatScopes(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Array<{ readonly repeat: Uuid; readonly parentRepeat?: Uuid }> {
	const scopes: Array<{ repeat: Uuid; parentRepeat?: Uuid }> = [];
	const walk = (parent: Uuid, enclosing?: Uuid): void => {
		for (const uuid of orderedFieldUuids(doc, parent)) {
			const field = doc.fields[uuid];
			if (field === undefined) continue;
			if (field.kind === "repeat") {
				walk(uuid, uuid);
				scopes.push({
					repeat: uuid,
					...(enclosing && { parentRepeat: enclosing }),
				});
			} else walk(uuid, enclosing);
		}
	};
	walk(formUuid);
	return scopes;
}

/**
 * Operation definitions without an explicit physical layout cannot run in an
 * earlier multiplicity scope after a later one. Within the same scope, the
 * device follows the form and HQ orders the submitted blocks per case.
 */
export function caseOperationWireOrderViolations(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[] = orderedCaseOperations(
		doc.forms[formUuid] ?? {},
	),
	appendedRoot?: readonly Uuid[],
	placements?: ReadonlyMap<Uuid, CasePlacement>,
): Uuid[] {
	const layout = caseEffectLayout(
		doc,
		formUuid,
		operations,
		appendedRoot,
		false,
		placements,
	);
	if (layout && caseOperationsInLayout(layout).length === operations.length)
		return [];
	const scopeRank = new Map(
		caseOperationMultiplicityScopes(doc, formUuid).map((scope, index) => [
			scope,
			index,
		]),
	);
	let furthestRank = -1;
	const broken = new Set<Uuid>();
	for (const operation of targetedOperations(operations)) {
		const rank = scopeRank.get(operation.forEach?.repeat);
		if (rank === undefined) continue;
		if (rank < furthestRank) broken.add(operation.uuid);
		else furthestRank = rank;
	}
	return [...broken];
}

/** A keyed create can replace a case's type, name and owner without
 * reopening it. A separate close has the same effect before or after that
 * replacement, including when two repeat rows intentionally share a key.
 * Disjoint direct property writes survive that replacement. Both blocks
 * may also assign the same repeat-invariant value to an ordinary key. */
export function closeCommutesWithKeyedRepeat(
	close: CaseOperation,
	create: CaseOperation,
	rootFields: ReadonlySet<Uuid>,
): boolean {
	return (
		close.action === "close" &&
		(close.placement === undefined ||
			close.placement.kind === "save-to-case") &&
		closeWritesCommuteWithCreate(close, create, rootFields) &&
		create.action === "create" &&
		create.forEach !== undefined &&
		create.target.kind === "new" &&
		create.target.idFrom !== undefined &&
		create.target.expr === undefined &&
		(create.placement === undefined ||
			create.placement.kind === "save-to-case") &&
		create.typeChoice === undefined &&
		create.typeCalculation === undefined &&
		create.typeExpression === undefined &&
		create.ownerCondition === undefined &&
		create.ownerAfterCreate === undefined &&
		!create.writes?.some((write) => write.via !== undefined) &&
		!create.links?.length
	);
}

function closeWritesCommuteWithCreate(
	close: CaseOperation,
	create: CaseOperation,
	rootFields: ReadonlySet<Uuid>,
): boolean {
	const createProperties = new Map(
		create.writes?.map(({ property, value }) => [property, value]),
	);
	for (const { property, value, via } of close.writes ?? []) {
		if (
			via !== undefined ||
			property === "name" ||
			property === "case_name" ||
			property === "owner_id" ||
			property === "userid" ||
			property === "case_type"
		)
			return false;
		const createdValue = createProperties.get(property);
		if (
			createdValue !== undefined &&
			!(
				deepEqual(createdValue, value) &&
				repeatInvariantValue(value, rootFields)
			)
		)
			return false;
		if (
			(property === "external_id" || property === "hq_user_id") &&
			(createProperties.has("external_id") ||
				createProperties.has("hq_user_id"))
		)
			return false;
	}
	return true;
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
	BlueprintDoc["fields"][Uuid],
	{ kind: "text" | "single_select" }
>;

function scalarTextFields(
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

function isScalarAnswer(value: Expression, field: ScalarTextField): boolean {
	return (
		value.kind === "term" &&
		value.term.kind === "field" &&
		value.term.uuid === field.uuid &&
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

/** One scalar Text or Single choice answer is shared across every repeat row.
 * Compute an upper bound on the codes that can make a condition true. */
function conditionTextValues(
	condition: Expression | undefined,
	field: ScalarTextField,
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

function disjointCaseOperationConditions(
	left: Expression | undefined,
	right: Expression | undefined,
	rootTextFields: readonly ScalarTextField[],
): boolean {
	if (left?.kind === "match-none" || right?.kind === "match-none") return true;
	if (left === undefined || right === undefined) return false;
	return rootTextFields.some((field) => {
		const shared = intersectText(
			conditionTextValues(left, field),
			conditionTextValues(right, field),
		);
		return !shared.excluded && shared.values.size === 0;
	});
}

/** One submitted answer outside all repeats is shared by every row. Pure
 * calculations of those answers and constants are shared as well. */
function repeatInvariantValue(
	value: Expression,
	rootFields: ReadonlySet<Uuid>,
): boolean {
	let invariant = true;
	walkExpression(value, {
		visitExpression(node) {
			if (!invariant) return;
			if (node.kind === "call") {
				invariant =
					FUNCTION_REGISTRY.get(node.fn)?.volatile !== true &&
					node.fn !== "position" &&
					node.fn !== "encrypt-string" &&
					node.fn !== "depend";
				return;
			}
			if (isConditionArm(node)) {
				invariant =
					node.kind !== "exists" &&
					node.kind !== "missing" &&
					node.kind !== "when-input-present";
				return;
			}
			invariant =
				node.kind === "term" ||
				node.kind === "if" ||
				node.kind === "switch" ||
				node.kind === "concat" ||
				node.kind === "coalesce" ||
				node.kind === "arith" ||
				node.kind === "negate" ||
				node.kind === "double" ||
				node.kind === "value-list" ||
				node.kind === "date-add" ||
				node.kind === "date-coerce" ||
				node.kind === "datetime-coerce" ||
				node.kind === "format-date" ||
				node.kind === "choice-name";
		},
		visitTerm(term) {
			invariant &&=
				term.kind === "literal" ||
				term.kind === "choice" ||
				term.kind === "case-type" ||
				(term.kind === "field" &&
					term.role === undefined &&
					term.filters === undefined &&
					rootFields.has(term.uuid));
		},
	});
	return invariant;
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
 * the rolling type asserted by `caseOperationTargetTypeOrderViolations`.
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

/** Check target order and derive the facts needed by the case executor. */
type CaseTypeFlow = ReadonlySet<string> | null;
type DirectCaseTypes = Map<
	Uuid | "session" | `selection:${Uuid}`,
	CaseTypeFlow
>;

function directOpeningSelection(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: TargetedCaseOperation,
) {
	if (
		operation.action === "create" ||
		operation.target.kind !== "expression" ||
		!(
			(operation.placement?.kind === "save-to-case" &&
				operation.placement.directSelectionId === true) ||
			(operation.placement?.kind === "advanced" &&
				isSelectedEntryCaseTarget(operation.target))
		)
	)
		return undefined;
	const index = chainLoadOfTarget(doc, formUuid, operation.target);
	return index === undefined
		? undefined
		: formCaseSelections(doc, formUuid)[index];
}

/** Types a named case can have at each physical use. A repeated row can
 * start after any number of previous rows. A relevant group joins its
 * executed and skipped branches only after its last submitted child.
 * Null denotes an open type calculation. */
function typesEnteringCaseChanges(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	retainOrigins = false,
): ReadonlyMap<Uuid, CaseTypeFlow> {
	const incoming = new Map<Uuid, CaseTypeFlow>();
	if (
		!operations.some(
			(op) =>
				op.retype !== undefined ||
				op.retypeExpression ||
				fixedRetypeGuardType(op) ||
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
	const selections = formCaseSelections(doc, formUuid);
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
	const join = (
		left: CaseTypeFlow | undefined,
		right: CaseTypeFlow,
	): CaseTypeFlow =>
		left === undefined
			? right
			: left === null || right === null
				? null
				: new Set([...left, ...right]);
	const equal = (left: CaseTypeFlow | undefined, right: CaseTypeFlow) =>
		left === right ||
		(left != null &&
			right !== null &&
			left.size === right.size &&
			[...left].every((type) => right.has(type)));
	const expressionTarget = (expression: Expression | undefined) => {
		if (expression?.kind !== "term" || expression.term.kind !== "session-datum")
			return undefined;
		const { datum } = expression.term;
		const index = chainLoadOfTarget(doc, formUuid, {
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
					join(incoming.get(operation.uuid), origin),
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
						: join(origin, after),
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
		incoming.set(operation.uuid, join(incoming.get(operation.uuid), before));
		if (
			fixedRetypeGuardType(operation) === undefined &&
			guardTypeExpressionOf(operation) === undefined &&
			((operation.retype === undefined &&
				operation.retypeExpression === undefined) ||
				(operation.retypeCondition?.kind === "match-none" &&
					skippedRetypeGuardType(operation) === undefined))
		)
			return;
		const after =
			possibleCaseOperationResultTypes(operation, before ?? undefined) ??
			(retainOrigins ? before : null);
		current.set(
			target,
			operation.condition !== undefined &&
				operation.condition.kind !== "match-all"
				? join(before, after)
				: after,
		);
	};
	const walk = (
		nodes: readonly CaseEffectLayoutNode[],
		current: DirectCaseTypes,
	) => {
		for (const node of nodes) {
			if (node.kind === "positioned") {
				apply(current, node.operation);
			} else if (node.kind === "generated") {
				for (const operation of node.operations) apply(current, operation);
			} else if (node.kind === "relevant-group") {
				if (node.condition.kind === "match-none") continue;
				const entered = new Map(current);
				walk(node.children, entered);
				for (const [key, before] of current) {
					const after = entered.get(key);
					if (after !== undefined) current.set(key, join(before, after));
				}
			} else {
				const rowEntry = new Map(current);
				let grew: boolean;
				do {
					grew = false;
					const rowExit = new Map(rowEntry);
					walk(node.children, rowExit);
					// A create that first appears inside this row has a new ID
					// on the next row and cannot supply a case outside its scope.
					for (const [key, before] of rowEntry) {
						const after = rowExit.get(key);
						if (after === undefined) continue;
						const merged = join(before, after);
						if (!equal(before, merged)) {
							rowEntry.set(key, merged);
							grew = true;
						}
					}
				} while (grew);
				for (const [key, types] of rowEntry) current.set(key, types);
			}
		}
	};
	walk(layout, flow);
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
	return typesEnteringCaseChanges(doc, formUuid, operations, true);
}

export function analyzeCaseOperationTargetOrder(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	placements?: ReadonlyMap<
		Uuid | "own-close",
		{ readonly placement: NonNullable<CaseOperation["placement"]> }
	>,
): {
	readonly violations: CaseOperationTargetTypeOrderViolation[];
	readonly guards: ReadonlyMap<Uuid, ReadonlySet<Uuid>>;
	readonly directTargetTypes: ReadonlyMap<Uuid, ReadonlySet<string>>;
	readonly typeChangesMet: ReadonlyMap<Uuid, CaseChangeTypesMet>;
	readonly expressionSnapshotTypes: ReadonlyMap<
		Uuid,
		CaseOperationExpressionSnapshotTypes
	>;
} {
	const physical = caseOperationsInSubmissionOrder(doc, formUuid, operations);
	const physicalInputs = typesEnteringCaseChanges(doc, formUuid, operations);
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
					formCaseSelections(doc, route).flatMap((selection) =>
						selection.source.kind === "choose"
							? [[selection.uuid, selection.caseType]]
							: [],
					),
				),
			);
	}
	const openingSelections = formCaseSelections(doc, formUuid);
	const differentManualOpeningTypes = (
		left: KnownTarget,
		right: KnownTarget,
	) => {
		const leftIndex = chainLoadOfTarget(doc, formUuid, left);
		const rightIndex = chainLoadOfTarget(doc, formUuid, right);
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
			possibleAliasTypes.clear();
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
				link.target === null ||
				link.target.kind === "new" ||
				linksCaseIdWithoutTypeAssertion(link) ||
				advancedIndexHoldsSelectedId(
					placements?.get(operation.uuid)?.placement ?? operation.placement,
					link.target,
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
		const results =
			operation.retypeExpression === undefined
				? undefined
				: possibleCaseTypeFormulaOutputs(operation.retypeExpression);
		const calculated =
			operation.retypeExpression === undefined
				? operation.retype
				: results?.size === 1
					? [...results][0]
					: "";
		const skippedGuardType = skippedRetypeGuardType(operation);
		const guardExpression = guardTypeExpressionOf(operation);
		const guardTypes =
			guardExpression === undefined
				? undefined
				: possibleCaseTypeFormulaOutputs(guardExpression);
		const changedType =
			(guardExpression === undefined
				? fixedRetypeGuardType(operation)
				: guardTypes?.size === 1
					? [...guardTypes][0]
					: "") ??
			(operation.retypeCondition?.kind === "match-none"
				? skippedGuardType
				: operation.retypeCondition !== undefined &&
						operation.retypeCondition.kind !== "match-all" &&
						(calculated !== operation.caseType ||
							(skippedGuardType !== undefined &&
								skippedGuardType !== operation.caseType))
					? ""
					: calculated);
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
	const menuUuid = moduleUuidOfForm(doc, formUuid);
	// A shared update also submits each selected ID directly. Neither the
	// generated wire block nor the signed executor reselects it by case type.
	const sharedUpdate =
		formType !== undefined &&
		CASE_LOADING_FORM_TYPES.has(formType) &&
		menuUuid !== undefined &&
		caseSelectionCardinality(doc.modules[menuUuid]) === "multiple";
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

export function sameCaseOperationTargetIdentity(
	left: KnownTarget,
	right: KnownTarget,
): boolean {
	if (left.kind !== right.kind) {
		// `id-of(create)` is the expression spelling of the exact same
		// identity as an operation target. Validation rejects this alias in a
		// target slot so author intent stays typed, but identity-sensitive
		// safety (self-link/retype/remove/order) must still recognize it.
		if (left.kind === "op" && right.kind === "expression") {
			return isIdOf(right.expr, left.opUuid);
		}
		if (left.kind === "expression" && right.kind === "op") {
			return isIdOf(left.expr, right.opUuid);
		}
		return false;
	}
	switch (left.kind) {
		case "session":
		case "worker-record":
			return true;
		case "op":
			return right.kind === "op" && left.opUuid === right.opUuid;
		case "expression":
			return right.kind === "expression" && deepEqual(left.expr, right.expr);
	}
}

function isIdOf(expression: Expression, opUuid: Uuid): boolean {
	return expression.kind === "id-of" && expression.opUuid === opUuid;
}

function exactOperationTargetUuid(target: KnownTarget): Uuid | undefined {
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
function caseOperationTargetsProvablyDistinct(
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

/**
 * `caseOperationTargetsProvablyDistinct` over the cases blocks change,
 * the cases writes through `via` reach among them. A block through `via`
 * reaches the case the link path leads to in the case database as the form
 * opened (`app_manager/xform.py::get_case_parent_id_xpath`): never the
 * worker's record, nor a case a generated create of the form makes. Two
 * blocks through `via` may reach one case.
 */
function blockTargetsProvablyDistinct(
	left: BlockTarget,
	right: BlockTarget,
	createsByUuid: ReadonlyMap<Uuid, CaseOperation>,
): boolean {
	if (left.kind !== "via" && right.kind !== "via")
		return caseOperationTargetsProvablyDistinct(left, right, createsByUuid);
	if (left.kind === "via" && right.kind === "via") return false;
	const other = (left.kind === "via" ? right : left) as KnownTarget;
	if (other.kind === "worker-record") return true;
	const uuid = exactOperationTargetUuid(other);
	return uuid !== undefined && generatedCreate(createsByUuid.get(uuid));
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
		operation.forEach === undefined
	) {
		// A root key reads the same answer everywhere. A repeated key does
		// not: a different row can contain the full prefixed id.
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
function generatedCreate(operation: CaseOperation | undefined): boolean {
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

// ---------------------------------------------------------------------------
// The device's order and HQ's order of one submission's case blocks
// ---------------------------------------------------------------------------

/** HQ's server applies one case's blocks by the first action each holds,
 * equal ranks in document order (`casexml/apps/case/xform.py::
 * get_case_updates`, `order_updates`, `casexml/apps/case/const.py::
 * CASE_ACTIONS`). A device applies every block in document order (Core's
 * `CaseXmlParser`, on Android and in Formplayer). */
const SERVER_BLOCK_RANK = { create: 0, update: 1, index: 2, close: 3 } as const;

type ServerBlockRank = keyof typeof SERVER_BLOCK_RANK;

/**
 * Two blocks of one submission that may change one case, which a device
 * applies in one order and HQ's server in the other:
 *
 * - `device-refuses`: the earlier block updates, closes or links a case that
 *   only the later block creates, under an id no earlier submission can have
 *   made. Core refuses an update or close of a case it does not hold
 *   (`CaseXmlParser.loadCase`), so the worker cannot submit the form. HQ
 *   would apply the create first, but never receives the form.
 * - `after-sync`: both blocks set something of the case (a property, its
 *   name, owner or type, or a link) to values that may differ. The device
 *   keeps the later block's value until the worker syncs; HQ applies the
 *   later block first, so after sync the case holds the earlier block's.
 * - `same-order`: both blocks set something of the case to values that may
 *   differ, and HQ keeps the submitted order, so the device and HQ both keep
 *   the later block's value.
 */
export interface CaseEffectOrderDifference {
	readonly kind: "device-refuses" | "after-sync" | "same-order";
	/** The block the submission holds first. */
	readonly earlier: Uuid;
	/** The block HQ's server applies first. */
	readonly later: Uuid;
	/** What both set, for `after-sync`: a property name, `case_name`,
	 *  `owner_id`, `case_type`, or `index:<identifier>`. */
	readonly facets: readonly string[];
	/** Whether the two blocks are rows of one repeat, the earlier block in an
	 *  earlier row. */
	readonly acrossRows: boolean;
	/** Where one of the two blocks saves writes through `via`: the change
	 *  whose writes they are, and the links they follow from its case. */
	readonly through?: {
		readonly change: Uuid;
		readonly links: readonly string[];
	};
}

interface SubmittedCaseBlock {
	readonly operation: CaseOperation;
	readonly repeats: readonly Uuid[];
	/** The links a block of the operation's writes through `via` follows
	 *  from the operation's case (`withCasesAbove`). */
	readonly via?: CaseWriteVia;
	/** A guard block of the operation (`withGuardBlocks`). */
	readonly guard?: GuardKind;
}

/**
 * `blocks` with each guard block a Save to Case change writes after its own
 * block: an update-only block of the change's case that writes its type
 * (`xform/caseOps.ts`, the guard loop after the operation's block).
 */
function withGuardBlocks(
	blocks: readonly SubmittedCaseBlock[],
	placementOf: (operation: CaseOperation) => CasePlacement | undefined,
): SubmittedCaseBlock[] {
	return blocks.flatMap((block) =>
		block.via !== undefined ||
		placementOf(block.operation)?.kind !== "save-to-case"
			? [block]
			: [
					block,
					...operationGuardKinds(block.operation).map((guard) => ({
						...block,
						guard,
					})),
				],
	);
}

/** The type a guard block writes, where one expression or type names it
 *  (the guard loop of `xform/caseOps.ts`). */
function guardBlockType(
	operation: CaseOperation,
	guard: GuardKind,
	moduleCaseType: string | undefined,
): Expression | string | undefined {
	const expression = guardTypeExpressionOf(operation, guard);
	if (expression !== undefined) return expression;
	const fixed = fixedRetypeGuardType(operation, guard);
	if (fixed !== undefined) return fixed;
	if (operation.action === "own") return moduleCaseType;
	if (operation.action === "close") return operation.caseType;
	if (operation.retypeCondition !== undefined) return undefined;
	if (operation.retypeExpression !== undefined)
		return operation.retypeExpression;
	if (operation.retype !== undefined) return operation.retype;
	if (operation.action === "create") {
		if (operation.typeExpression !== undefined) return operation.typeExpression;
		if (
			operation.typeChoice !== undefined &&
			!operation.typeChoice.reapplyPrimaryAtEnd
		)
			return undefined;
	}
	return operation.caseType;
}

/** A guard block that writes back the type its change's case already has:
 * no saved guard type or type expression names another, and the change sets
 * no type of its own (`guardBlockType`'s own-type arms). Standing before
 * another change, it leaves that change's type as it was. */
function guardWritesOwnType({ operation, guard }: SubmittedCaseBlock): boolean {
	if (guard === undefined) return false;
	if (guardTypeExpressionOf(operation, guard) !== undefined) return false;
	if (fixedRetypeGuardType(operation, guard) !== undefined) return false;
	if (operation.action === "own" || operation.action === "close") return true;
	return (
		operation.action === "update" &&
		operation.retype === undefined &&
		operation.retypeExpression === undefined &&
		operation.retypeCondition === undefined
	);
}

/** The case a block changes: one an order proof names, or the case a link
 *  path reaches from one (a block of writes through `via`). */
type BlockTarget =
	| KnownTarget
	| {
			readonly kind: "via";
			readonly from: KnownTarget;
			readonly via: CaseWriteVia;
	  };

/**
 * `blocks` with a block of its own for each case above an operation's case
 * that its writes through `via` save to, one per link path in the order of
 * its path, as HQ's build writes them (`app_manager/xform.py::XForm.
 * _add_case_updates`, a `parents/<path>/case` update block per path, sorted).
 * A Basic change's `parents` element stands before the form's own case block
 * (`XForm._create_casexml` appends the own block to the data node last); an
 * Advanced change's stands after its own block inside the change's element
 * (`XForm._create_casexml_advanced`, `create_case_block`). Save to Case
 * refuses a write through `via` (`CASE_WRITE_VIA_INVALID`).
 */
function withCasesAbove(
	blocks: readonly SubmittedCaseBlock[],
	placementOf: (operation: CaseOperation) => CasePlacement | undefined,
): SubmittedCaseBlock[] {
	return blocks.flatMap((block) => {
		const paths = new Map<string, CaseWriteVia>();
		for (const write of block.operation.writes ?? [])
			if (write.via !== undefined)
				paths.set(write.via.map(({ identifier }) => identifier).join("/"), [
					...write.via,
				]);
		if (paths.size === 0) return [block];
		const above = [...paths]
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([, via]) => ({ ...block, via }));
		return placementOf(block.operation)?.kind === "advanced"
			? [block, ...above]
			: [...above, block];
	});
}

function sameVia(left: CaseWriteVia, right: CaseWriteVia): boolean {
	return (
		left.length === right.length &&
		left.every((step, index) => step.identifier === right[index]?.identifier)
	);
}

/** The blocks of `layout` in submitted order. HQ's build puts the case block
 * of a repeat's only Basic child case, and of an advanced open action kept in
 * a row, at the start of its row (`app_manager/xform.py::XForm.
 * _create_casexml`, `subcase_node.insert(0, …)`), ahead of the row's authored
 * blocks. */
function submittedCaseBlocks(
	layout: readonly CaseEffectLayoutNode[],
	placementOf: (operation: CaseOperation) => CasePlacement | undefined,
	repeats: readonly Uuid[] = [],
): SubmittedCaseBlock[] {
	return layout.flatMap((node): SubmittedCaseBlock[] => {
		if (node.kind === "generated")
			return node.operations.map((operation) => ({ operation, repeats }));
		if (node.kind === "positioned")
			return [{ operation: node.operation, repeats }];
		if (node.kind === "repeat") {
			const row = [...repeats, node.repeat];
			const blocks = submittedCaseBlocks(node.children, placementOf, row);
			const startsRow = (block: SubmittedCaseBlock) => {
				const placement = placementOf(block.operation);
				return (
					block.repeats.length === row.length &&
					((placement?.kind === "basic" && placement.slot === "subcase-row") ||
						(placement?.kind === "advanced" && placement.row === true))
				);
			};
			return [
				...blocks.filter(startsRow),
				...blocks.filter((block) => !startsRow(block)),
			];
		}
		return submittedCaseBlocks(node.children, placementOf, repeats);
	});
}

function serverBlockRank(
	{ operation, via, guard }: SubmittedCaseBlock,
	formType: string | undefined,
): ServerBlockRank {
	// A guard block holds a case id and an update of the case's type.
	if (guard !== undefined) return "update";
	// A block of writes through `via` is an update of the case it reaches
	// (`XFormCaseBlock.make_parent_case_block`: a case id and an update).
	if (via !== undefined) return "update";
	if (operation.action === "create") return "create";
	if (operation.action === "own") {
		if (formType === "registration") return "create";
		if (
			(operation.writes ?? []).some((write) => write.via === undefined) ||
			operation.name !== undefined ||
			operation.owner !== undefined
		)
			return "update";
		if (operation.links?.length) return "index";
		return formType === "close" ? "close" : "update";
	}
	if (
		(operation.writes ?? []).some((write) => write.via === undefined) ||
		operation.rename !== undefined ||
		operation.owner !== undefined ||
		operation.retype !== undefined ||
		operation.retypeExpression !== undefined
	)
		return "update";
	if (operation.action === "update" && operation.links?.length) return "index";
	return operation.action === "close" || operation.closeAfter === true
		? "close"
		: "update";
}

/** The case a block changes, as an order proof names it. */
function blockTarget(
	{ operation, via }: SubmittedCaseBlock,
	formType: string | undefined,
): BlockTarget {
	const own: KnownTarget =
		operation.action === "own"
			? formType === "registration"
				? { kind: "op", opUuid: operation.uuid }
				: { kind: "session" }
			: operation.action === "create"
				? { kind: "op", opUuid: operation.uuid }
				: (operation.target as KnownTarget);
	return via === undefined ? own : { kind: "via", from: own, via };
}

/** What one block sets of its case, with the value it sets where one
 *  expression or type names it. A block of writes through `via` sets only
 *  those writes of its link path. */
function blockFacets(
	{ operation, via, guard }: SubmittedCaseBlock,
	moduleCaseType: string | undefined,
): ReadonlyMap<string, Expression | string | undefined> {
	const facets = new Map<string, Expression | string | undefined>();
	const set = (facet: string, value: Expression | string | undefined) =>
		facets.set(facet, facets.has(facet) ? undefined : value);
	if (guard !== undefined) {
		set("case_type", guardBlockType(operation, guard, moduleCaseType));
		return facets;
	}
	if (via !== undefined) {
		for (const write of operation.writes ?? []) {
			if (write.via === undefined || !sameVia(write.via, via)) continue;
			// HQ's build writes `name` through a link as the reached case's
			// `case_name` (`XFormCaseBlock.add_case_updates`).
			const property = write.property === "name" ? "case_name" : write.property;
			set(property, write.condition === undefined ? write.value : undefined);
		}
		return facets;
	}
	if (operation.action === "create") {
		set("case_type", operation.typeExpression ?? operation.caseType);
		set("case_name", operation.name);
		set("owner_id", operation.owner);
	}
	if (operation.action === "own") {
		if (operation.name !== undefined) set("case_name", operation.name);
		if (operation.owner !== undefined) set("owner_id", operation.owner);
	}
	if (operation.action === "update" || operation.action === "create") {
		if (operation.rename !== undefined)
			set(
				"case_name",
				operation.renameCondition === undefined ? operation.rename : undefined,
			);
		if (operation.action === "update" && operation.owner !== undefined)
			set(
				"owner_id",
				operation.ownerCondition === undefined ? operation.owner : undefined,
			);
		if (
			operation.retype !== undefined ||
			operation.retypeExpression !== undefined
		)
			set(
				"case_type",
				operation.retypeCondition === undefined
					? (operation.retypeExpression ?? operation.retype)
					: undefined,
			);
	}
	for (const write of operation.writes ?? []) {
		if (write.via !== undefined) continue;
		const property = write.property === "name" ? "case_name" : write.property;
		set(property, write.condition === undefined ? write.value : undefined);
	}
	if (operation.action !== "close")
		for (const link of operation.links ?? [])
			set(`index:${link.identifier}`, undefined);
	return facets;
}

/**
 * Where the device's order and HQ's server order of one form's case blocks
 * can leave a case different, or stop the submission on the device
 * (`CaseEffectOrderDifference`). The blocks stand in the order the form
 * submits them (`caseEffectLayout`, with the blocks Case Management appends
 * after the authored content when `appendedRoot` names them). Two blocks of
 * one repeat are compared in both orders, since a block of an earlier row
 * precedes every block of a later row.
 *
 * Nova holds every such form as written: a worker sees the device's result
 * until sync, and the case holds HQ's result after it. Only `device-refuses`
 * is a submission CommCare refuses; `same-order` is where both keep one
 * result that depends on the blocks' order.
 */
export function caseEffectOrderDifferences(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[] = orderedCaseOperations(
		doc.forms[formUuid] ?? {},
	),
	appendedRoot?: readonly Uuid[],
	placements?: ReadonlyMap<Uuid, CasePlacement>,
): readonly CaseEffectOrderDifference[] {
	const formType = doc.forms[formUuid]?.type;
	const moduleUuid = moduleUuidOfForm(doc, formUuid);
	const moduleCaseType =
		moduleUuid === undefined ? undefined : doc.modules[moduleUuid]?.caseType;
	const layout = caseEffectLayout(
		doc,
		formUuid,
		operations,
		appendedRoot,
		true,
		placements,
	);
	const placementOf = (operation: CaseOperation) =>
		placements?.get(operation.uuid) ?? operation.placement;
	const blocks = withGuardBlocks(
		withCasesAbove(
			layout !== undefined &&
				caseOperationsInLayout(layout).length === operations.length
				? submittedCaseBlocks(layout, placementOf)
				: caseOperationsInSubmissionOrder(doc, formUuid, operations).map(
						(operation) => ({
							operation,
							repeats: operation.forEach ? [operation.forEach.repeat] : [],
						}),
					),
			placementOf,
		),
		placementOf,
	);
	const creates = new Map<Uuid, CaseOperation>(
		operations.flatMap((operation) =>
			operation.action === "create" ||
			(operation.action === "own" && formType === "registration")
				? [[operation.uuid, operation] as const]
				: [],
		),
	);
	const rootFields = fieldsOutsideRepeats(doc, formUuid);
	const rootTextFields = scalarTextFields(doc, rootFields);
	const differences: CaseEffectOrderDifference[] = [];
	// One pair of changes can meet in several blocks (a change's guard blocks
	// follow its own block): the pair is named once, with every facet.
	const record = (difference: CaseEffectOrderDifference) => {
		const index = differences.findIndex(
			(known) =>
				known.kind === difference.kind &&
				known.earlier === difference.earlier &&
				known.later === difference.later &&
				known.acrossRows === difference.acrossRows &&
				deepEqual(known.through, difference.through),
		);
		if (index < 0) {
			differences.push(difference);
			return;
		}
		const known = differences[index];
		differences[index] = {
			...known,
			facets: [
				...known.facets,
				...difference.facets.filter((facet) => !known.facets.includes(facet)),
			],
		};
	};
	const compare = (
		earlier: SubmittedCaseBlock,
		later: SubmittedCaseBlock,
		acrossRows: boolean,
	) => {
		const first = earlier.operation;
		const second = later.operation;
		// One change's blocks are one author's writes: its own case and the
		// cases above it that its writes through `via` reach are never
		// compared with each other.
		if (first.uuid === second.uuid) return;
		const reordered =
			SERVER_BLOCK_RANK[serverBlockRank(earlier, formType)] >
			SERVER_BLOCK_RANK[serverBlockRank(later, formType)];
		if (!reordered && acrossRows) return;
		const firstCondition = first.action === "own" ? undefined : first.condition;
		const secondCondition =
			second.action === "own" ? undefined : second.condition;
		if (
			disjointCaseOperationConditions(
				firstCondition,
				secondCondition,
				rootTextFields,
			)
		)
			return;
		const firstTarget = blockTarget(earlier, formType);
		const secondTarget = blockTarget(later, formType);
		if (blockTargetsProvablyDistinct(firstTarget, secondTarget, creates))
			return;
		const exactUuid = (target: BlockTarget) =>
			target.kind === "via" ? undefined : exactOperationTargetUuid(target);
		// The two blocks stand in different rows of the innermost repeat they
		// share. A fresh create in that repeat makes a new case in each of its
		// rows; one at the root, or in a repeat around it, makes one case that
		// the blocks of every such row reach.
		const sharedRows = earlier.repeats.filter(
			(repeat, depth) => later.repeats[depth] === repeat,
		);
		const innermostShared = sharedRows[sharedRows.length - 1];
		const freshPerRow = (target: BlockTarget) => {
			const uuid = exactUuid(target);
			const create = uuid === undefined ? undefined : creates.get(uuid);
			return (
				generatedCreate(create) &&
				innermostShared !== undefined &&
				create?.forEach?.repeat === innermostShared
			);
		};
		if (acrossRows && (freshPerRow(firstTarget) || freshPerRow(secondTarget)))
			return;
		if (
			reordered &&
			!acrossRows &&
			later.via === undefined &&
			generatedCreate(second) &&
			exactUuid(firstTarget) === second.uuid
		) {
			record({
				kind: "device-refuses",
				earlier: first.uuid,
				later: second.uuid,
				facets: [],
				acrossRows,
			});
			return;
		}
		const secondFacets = blockFacets(later, moduleCaseType);
		const invariant = (value: Expression | string) =>
			typeof value === "string" ||
			(earlier.repeats.length === 0 && later.repeats.length === 0) ||
			repeatInvariantValue(value, rootFields);
		// A guard that writes back its case's own type, ahead of a change the
		// device and HQ both apply after it, changes nothing that change saves.
		const earlierFacets =
			!reordered && guardWritesOwnType(earlier)
				? new Map<string, Expression | string | undefined>()
				: blockFacets(earlier, moduleCaseType);
		const shared = [...earlierFacets].flatMap(([facet, value]) => {
			if (!secondFacets.has(facet)) return [];
			const other = secondFacets.get(facet);
			return value !== undefined &&
				other !== undefined &&
				deepEqual(value, other) &&
				invariant(value)
				? []
				: [facet];
		});
		const through = [earlier, later].find((block) => block.via !== undefined);
		if (shared.length > 0)
			record({
				kind: reordered ? "after-sync" : "same-order",
				earlier: first.uuid,
				later: second.uuid,
				facets: shared,
				acrossRows,
				...(through?.via !== undefined && {
					through: {
						change: through.operation.uuid,
						links: through.via.map(({ identifier }) => identifier),
					},
				}),
			});
	};
	for (const [index, earlier] of blocks.entries()) {
		for (const later of blocks.slice(index + 1)) {
			compare(earlier, later, false);
			if (later.repeats.some((repeat) => earlier.repeats.includes(repeat)))
				compare(later, earlier, true);
		}
	}
	return differences;
}
