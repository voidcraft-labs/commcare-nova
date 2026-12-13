import type {
	BlueprintDoc,
	CaseOperation,
	CasePlacement,
	CaseWriteVia,
	GuardKind,
	Uuid,
} from "@/lib/domain";
import {
	fixedRetypeGuardType,
	guardTypeExpressionOf,
	moduleUuidOfForm,
	operationGuardKinds,
	operationWithSharedLookups,
	orderedCaseOperations,
} from "@/lib/domain";
import {
	type CaseEffectLayoutNode,
	caseEffectLayout,
} from "@/lib/domain/caseEffectLayout";
import {
	caseOperationsInLayout,
	caseOperationsInSubmissionOrder,
	caseOperationTargetsProvablyDistinct,
	disjointCaseOperationConditions,
	exactOperationTargetUuid,
	fieldsOutsideRepeats,
	generatedCreate,
	type KnownTarget,
	scalarTextFields,
	targetedOperations,
} from "@/lib/domain/caseTargetOrder";
import type { Expression } from "@/lib/domain/expression";
import { isConditionArm } from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import { submissionLayout } from "@/lib/domain/submissionLayout";
import { deepEqual } from "./deepEqual";
import { orderedFieldUuids } from "./fieldWalk";

export {
	caseOperationDependencyUuids,
	sameCaseOperationTargetIdentity,
} from "@/lib/domain/caseOperationDependencies";
export {
	analyzeCaseOperationTargetOrder,
	type CaseChangeTypesMet,
	type CaseOperationExpressionSnapshotTypes,
	type CaseOperationTargetTypeOrderViolation,
	caseOperationConditionalGuardUuids,
	caseOperationExpressionSnapshotTypes,
	caseOperationsInSubmissionOrder,
	caseTypeSourcesAtCaseChanges,
	fieldsOutsideRepeats,
	ownOperationRequiresSessionType,
	possibleFinalSessionCaseTypes,
} from "@/lib/domain/caseTargetOrder";
export { caseEffectLayout };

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

/** A concrete answer outside all repeats triggers each row's calculation.
 * A wildcard root can leave an earlier calculation unchanged when that
 * answer changes, while a new row starts with the new answer. */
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
					term.rootWildcard === undefined &&
					rootFields.has(term.uuid));
		},
	});
	return invariant;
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
	doc: BlueprintDoc,
	formUuid: Uuid,
): SubmittedCaseBlock[] {
	return blocks.flatMap((block) =>
		block.via !== undefined ||
		placementOf(block.operation)?.kind !== "save-to-case"
			? [block]
			: [
					block,
					...operationGuardKinds(
						operationWithSharedLookups(doc, formUuid, block.operation),
					).map((guard) => ({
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
		doc,
		formUuid,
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
