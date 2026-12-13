import type { PersistableDoc } from "./blueprint";
import {
	type CaseTypeFlow,
	caseEffectLayout,
	type DirectCaseTypes,
	joinCaseTypes,
	walkCaseTypeFlow,
} from "./caseEffectLayout";
import { generatedCaseIdConditions } from "./caseOperationDependencies";
import { NUMERIC_DATA_TYPES } from "./casePropertyTypes";
import { fixedChoiceText } from "./expression/choiceValue";
import { visitAssignmentOutputs } from "./expression/typeChecker";
import type { Expression } from "./expression/types";
import {
	entrySelectionSettings,
	implicitFormSelectionId,
} from "./formEntryCases";
import { firstModuleListingForm } from "./formMembership";
import {
	type CaseOperation,
	caseOperationProtectsAuthoredKey,
	fixedRetypeGuardType,
	guardTypeExpressionOf,
	isSelectedEntryCaseTarget,
	omitsEmptyCaseUpdate,
	operationGuardKinds,
	orderedCaseOperations,
	skippedRetypeGuardType,
} from "./forms";
import type { Uuid } from "./uuid";

/** An overestimate of the type names a formula can emit. An open answer or
 * calculation can reach an undeclared type, so only identity-independent
 * text can narrow the possible results. */
export function possibleCaseTypeFormulaOutputs(
	expression: Expression,
): ReadonlySet<string> | undefined {
	const { names, open } = caseTypeFormulaOutputs(expression);
	return open || names.size === 0 ? undefined : names;
}

/** Known literal branches still name real destinations when another branch
 * takes the type from an answer. */
export function caseTypeFormulaOutputs(expression: Expression): {
	readonly names: ReadonlySet<string>;
	readonly open: boolean;
} {
	const names = new Set<string>();
	let open = false;
	visitAssignmentOutputs(expression, [], (output) => {
		// As in the source calculation, a concatenation names a single type
		// when every part has one result, even across conditional branches.
		if (output.kind === "concat") {
			const text: string[] = [];
			for (const part of output.parts) {
				const values = possibleCaseTypeFormulaOutputs(part);
				if (values?.size !== 1) {
					open = true;
					return;
				}
				text.push(...values);
			}
			names.add(text.join(""));
			return;
		}
		const name = fixedChoiceText(output);
		if (name === undefined) open = true;
		else names.add(name);
	});
	return { names, open };
}

/** Types that can receive this block's own property writes. An unbounded
 * calculation has no finite catalog contract. A type condition controls
 * only the type update, so a false branch can still write to the old type. */
export function possibleCaseOperationWriteTypes(
	operation: CaseOperation,
	startingType: string | ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
	return resolveCaseOperationTypes(operation, startingType);
}

/** Types after the block and any generated guard have run. */
export function possibleCaseOperationResultTypes(
	operation: CaseOperation,
	startingType: string | ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
	return resultTypes(operation, startingType, possibleCaseTypeFormulaOutputs);
}

/** A link is visible on every type its change can leave behind. When an
 * answer can supply another type, keep the declared type as a fallback
 * alongside every literal outcome. This is an index of known connections,
 * never a proof that the set of possible types is finite. */
export function caseOperationLinkTypes(
	operation: CaseOperation,
	startingType: string | ReadonlySet<string>,
): ReadonlySet<string> {
	const initial =
		typeof startingType === "string" ? [startingType] : startingType;
	return (
		resultTypes(operation, startingType, (expression) => {
			const { names, open } = caseTypeFormulaOutputs(expression);
			return open || names.size === 0 ? new Set([...initial, ...names]) : names;
		}) ?? new Set(initial)
	);
}

function targetsOpeningChoice(op: CaseOperation) {
	return (
		isSelectedEntryCaseTarget(op.target) &&
		(op.placement?.kind === "advanced" ||
			(op.placement?.kind === "save-to-case" && op.placement.directSelectionId))
	);
}

/** A link can address a case created here or one the worker selected.
 * Earlier changes to the same ID determine which type receives the link. */
export function linkTypesDependOnLayout(
	operations: readonly CaseOperation[],
): boolean {
	return operations.some(
		(op) =>
			op.links?.length &&
			(op.target?.kind === "op" ||
				op.target?.kind === "session" ||
				targetsOpeningChoice(op)),
	);
}

/** The assignment that can supply a type assertion on a later change.
 * An empty string denotes a calculation without a single known result.
 * A disabled change without a saved fallback assigns nothing. */
export function assignedCaseType(operation: CaseOperation): string | undefined {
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
	return (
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
				: calculated)
	);
}

type DirectLinkEffect = {
	readonly incoming: ReadonlySet<string>;
	readonly implicitType?: string;
};

/** A direct link can still run after a conditional change was skipped.
 * Keep the types that can actually reach the change separate from the
 * types that determined the shape of its generated update. */
export function directLinkEffects(
	doc: PersistableDoc,
	formUuid: Uuid,
	moduleType: string | undefined,
	directTargetTypes: ReadonlyMap<Uuid, ReadonlySet<string>>,
): ReadonlyMap<Uuid, DirectLinkEffect> {
	const effects = new Map<Uuid, DirectLinkEffect>();
	const operations = orderedCaseOperations(doc.forms[formUuid]);
	if (linkTypesDependOnLayout(operations))
		linkedCaseTypes(
			doc,
			formUuid,
			operations,
			moduleType,
			directTargetTypes,
			effects,
		);
	return effects;
}

/** The type at a link depends on which earlier changes have to run for
 * the link to run. Follow each ID once per distinct set of prerequisites
 * on its links. The first link's UUID identifies that set in the walk. */
function linkedCaseTypes(
	doc: PersistableDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	moduleType: string | undefined,
	directTargetTypes: ReadonlyMap<Uuid, ReadonlySet<string>> | undefined,
	effects?: Map<Uuid, DirectLinkEffect>,
): ReadonlyMap<Uuid, CaseTypeFlow> {
	const observed = new Map<Uuid, CaseTypeFlow>();
	const layout = caseEffectLayout(doc, formUuid, operations, undefined, true);
	if (!layout) return observed;
	const own =
		doc.forms[formUuid].type === "registration"
			? operations.find((op) => op.action === "own")?.uuid
			: undefined;
	const conditions = operations.some(
		(op) => op.condition && op.condition.kind !== "match-all",
	)
		? generatedCaseIdConditions(layout, own, assignedCaseType)
		: undefined;
	type Id = Uuid | "session" | `selection:${Uuid}`;
	const selections = entrySelectionSettings(doc.forms[formUuid]);
	const address = (op: CaseOperation): Id | undefined => {
		const target = op.target;
		if (target?.kind === "op") return target.opUuid;
		if (target?.kind === "session") return "session";
		if (
			target?.kind !== "expression" ||
			!targetsOpeningChoice(op) ||
			target.expr.kind !== "term" ||
			target.expr.term.kind !== "session-datum"
		)
			return;
		const ref = target.expr.term.datum;
		if (ref.kind === "form-selection") return `selection:${ref.selection}`;
		if (ref.kind !== "selected-case") return;
		const chosen = selections?.find(
			(row) => row.source.kind === "choose" && row.source.module === ref.module,
		);
		return `selection:${chosen?.uuid ?? implicitFormSelectionId(formUuid, ref.module)}`;
	};
	const consumers = new Map<Id, Map<string, Uuid>>();
	const representative = new Map<Uuid, Uuid>();
	const producers = new Map<Id, CaseOperation>();
	const linkedIds = new Set(
		operations.filter((op) => op.links?.length).map(address),
	);
	const opening = new Map<Id, ReadonlySet<string>>();
	for (const op of operations) {
		if (op.action === "create") producers.set(op.uuid, op);
		const target = address(op);
		if (target === undefined || !linkedIds.has(target) || op.action === "own")
			continue;
		if (op.target.kind !== "op" && !opening.has(target)) {
			const selection = selections?.find(
				(row) => `selection:${row.uuid}` === target,
			);
			const menu =
				target === "session"
					? firstModuleListingForm(doc.formOrder, formUuid)
					: selection?.source.kind === "choose"
						? selection.source.module
						: undefined;
			const primary = target === "session" ? moduleType : selection?.caseType;
			const also =
				menu === undefined
					? undefined
					: doc.modules[menu]?.caseListConfig?.additionalCaseTypes;
			opening.set(target, new Set([primary ?? op.caseType, ...(also ?? [])]));
		}
		if (!effects && !op.links?.length) continue;
		const groups = consumers.get(target) ?? new Map<string, Uuid>();
		const key = [...(conditions?.get(op.uuid) ?? [])].sort().join(",");
		const first = groups.get(key) ?? op.uuid;
		groups.set(key, first);
		consumers.set(target, groups);
		representative.set(op.uuid, first);
	}
	const start = (flow: DirectCaseTypes, id: Id, types: ReadonlySet<string>) => {
		// The ID itself records the inputs the emitter uses to decide
		// whether to assign a type. The consumers below also account for
		// the conditions under which their changes can run.
		flow.set(id, types);
		for (const first of consumers.get(id)?.values() ?? [])
			flow.set(first, types);
	};
	const flow: DirectCaseTypes = new Map();
	for (const [id, initial] of opening) start(flow, id, initial);
	if (own && moduleType !== undefined) start(flow, own, new Set([moduleType]));
	walkCaseTypeFlow(layout, flow, (current, operation) => {
		if (operation.action === "create" && consumers.has(operation.uuid)) {
			const types = caseOperationLinkTypes(operation, operation.caseType);
			start(current, operation.uuid, types);
			observed.set(operation.uuid, types);
			return;
		}
		const id = address(operation);
		if (id === undefined || operation.action === "own") return;
		const groups = consumers.get(id);
		if (!groups) return;
		const ownGroup = representative.get(operation.uuid);
		const physical = current.get(id);
		const implicitType =
			operation.action !== "create" &&
			operation.rename === undefined &&
			operation.owner === undefined &&
			operation.retype === undefined &&
			operation.retypeExpression === undefined &&
			!operation.writes?.length &&
			!omitsEmptyCaseUpdate(
				operation,
				producers.get(id),
				directTargetTypes?.has(operation.uuid) ?? (physical?.size ?? 0) > 1,
				operation.action === "close" || operation.closeAfter === true,
			)
				? operation.caseType
				: undefined;
		const incoming = ownGroup && current.get(ownGroup);
		if (effects && incoming) {
			const prior = effects.get(operation.uuid);
			effects.set(operation.uuid, {
				incoming: prior ? new Set([...prior.incoming, ...incoming]) : incoming,
				...(implicitType !== undefined && { implicitType }),
			});
		}
		// A link alone observes the type of this ID for just its own
		// condition. Only a type change needs to advance the other groups.
		if (
			operation.retype === undefined &&
			operation.retypeExpression === undefined &&
			operationGuardKinds(operation).length === 0 &&
			implicitType === undefined
		) {
			if (incoming)
				observed.set(
					operation.uuid,
					joinCaseTypes(observed.get(operation.uuid), incoming),
				);
			return;
		}
		const required = conditions?.get(operation.uuid);
		const outcome = (before: ReadonlySet<string>) =>
			implicitType !== undefined && operationGuardKinds(operation).length === 0
				? new Set([implicitType])
				: caseOperationLinkTypes(operation, before);
		if (physical && operation.condition?.kind !== "match-none") {
			const after = caseOperationLinkTypes(operation, physical);
			current.set(
				id,
				operation.condition && operation.condition.kind !== "match-all"
					? joinCaseTypes(physical, after)
					: after,
			);
		}
		for (const first of groups.values()) {
			const before = current.get(first);
			if (!before) continue;
			const after = outcome(before);
			if (ownGroup === first)
				observed.set(
					operation.uuid,
					joinCaseTypes(observed.get(operation.uuid), after),
				);
			if (operation.condition?.kind === "match-none") continue;
			// A conversion can be skipped if it depends on another create
			// or condition the later link does not require.
			const maySkip =
				required &&
				[...required].some((id) => !conditions?.get(first)?.has(id));
			current.set(first, maySkip ? joinCaseTypes(before, after) : after);
		}
	});
	return observed;
}

/** A direct link can inherit conditions that narrow the types reaching it.
 * The live catalog and the reader follow the same submission order. */
export function* caseOperationsWithLinkTypes(
	doc: PersistableDoc,
	formUuid: Uuid,
	moduleType: string | undefined,
	directTargetTypes?: ReadonlyMap<Uuid, ReadonlySet<string>>,
) {
	const form = doc.forms[formUuid];
	const operations = orderedCaseOperations(form);
	const observed = linkTypesDependOnLayout(operations)
		? linkedCaseTypes(doc, formUuid, operations, moduleType, directTargetTypes)
		: undefined;

	for (const operation of operations) {
		const declared =
			operation.action === "own" ? moduleType : operation.caseType;
		const initial = directTargetTypes?.get(operation.uuid) ?? declared;
		if (initial === undefined) continue;
		const types =
			observed?.get(operation.uuid) ??
			caseOperationLinkTypes(operation, initial);
		const creating =
			operation.action === "create" ||
			(operation.action === "own" && form.type === "registration");
		yield { operation, declared, creating, types };
	}
}

/** The last saved guard writes a type even when the update has no type
 * calculation. Its default is the declared type, which can differ from
 * the type a directly addressed case has on entry to the block. */
export function finalGuardLiteral(
	operation: CaseOperation,
): string | undefined {
	const fixed = fixedRetypeGuardType(operation);
	if (fixed !== undefined) return fixed;
	if (
		operation.action === "update" &&
		(operation.placement?.kind === "save-to-case" ||
			(operation.placement === undefined && operation.target.kind === "op")) &&
		operation.retype === undefined &&
		operation.retypeExpression === undefined &&
		operationGuardKinds(operation).length > 0 &&
		guardTypeExpressionOf(operation) === undefined
	)
		return operation.caseType;
	return undefined;
}

function resultTypes(
	operation: CaseOperation,
	startingType: string | ReadonlySet<string> | undefined,
	formulaTypes: typeof possibleCaseTypeFormulaOutputs,
): ReadonlySet<string> | undefined {
	const guardExpression = guardTypeExpressionOf(operation);
	if (guardExpression !== undefined) return formulaTypes(guardExpression);
	const fixedGuardType = finalGuardLiteral(operation);
	if (fixedGuardType !== undefined) return new Set([fixedGuardType]);
	return resolveCaseOperationTypes(
		operation,
		startingType,
		skippedRetypeGuardType(operation),
		formulaTypes,
	);
}

function resolveCaseOperationTypes(
	operation: CaseOperation,
	startingType: string | ReadonlySet<string> | undefined,
	guardType?: string,
	formulaTypes = possibleCaseTypeFormulaOutputs,
): ReadonlySet<string> | undefined {
	const initial =
		operation.action === "create" && operation.typeExpression !== undefined
			? formulaTypes(operation.typeExpression)
			: typeof startingType !== "string"
				? startingType
				: new Set(
						operation.action === "create" &&
							operation.typeChoice !== undefined &&
							!operation.typeChoice.reapplyPrimaryAtEnd
							? [startingType, operation.typeChoice.otherwise]
							: [startingType],
					);
	const whenSkipped = guardType === undefined ? initial : new Set([guardType]);
	if (operation.retypeCondition?.kind === "match-none") return whenSkipped;
	const changed =
		operation.retypeExpression !== undefined
			? formulaTypes(operation.retypeExpression)
			: operation.retype !== undefined
				? new Set([operation.retype])
				: undefined;
	if (
		operation.retypeExpression === undefined &&
		operation.retype === undefined
	)
		return initial;
	if (
		operation.retypeCondition === undefined ||
		operation.retypeCondition.kind === "match-all"
	)
		return changed;
	return whenSkipped === undefined || changed === undefined
		? undefined
		: new Set([...whenSkipped, ...changed]);
}

/**
 * The types a block's own writes may reach where the block itself may leave
 * its case under more than one: a type change under a condition or one a
 * calculation chooses, and a create whose own type a condition
 * (`typeChoice`) or a calculation (`typeExpression`) chooses. `undefined`
 * for any other block, and where the types are not known or are one. A
 * condition-chosen create's two types may declare a property it writes only
 * as text beside a number (`validator/rules/caseOperations.ts::
 * validateCreateTypeChoice`).
 */
export function severalTypesOfBlockWrites(
	operation: CaseOperation,
	startingType: string | ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
	const choosesOwnType =
		operation.action === "create" &&
		(operation.typeExpression !== undefined ||
			(operation.typeChoice !== undefined &&
				!operation.typeChoice.reapplyPrimaryAtEnd));
	if (!choosesOwnType) {
		if (operation.retypeCondition?.kind === "match-none") return undefined;
		const conditional =
			operation.retype !== undefined &&
			operation.retypeCondition !== undefined &&
			operation.retypeCondition.kind !== "match-all";
		if (!conditional && operation.retypeExpression === undefined)
			return undefined;
	}
	const types = possibleCaseOperationWriteTypes(operation, startingType);
	return types !== undefined && types.size > 1 ? types : undefined;
}

/**
 * Whether a text write to a property is held on a case that may hold several
 * types, given the property's declaration on each: `undefined` where a type
 * declares it nowhere, its data type, or `"choices"` where it declares
 * choices. Held where one type declares it a number and every other declares
 * it as text, as a number, or nowhere, and some type holds it as text or
 * nowhere. A device and CommCare HQ's server save the text as written
 * whatever the case's type (Core's `CaseXmlParser.updateCase`, HQ's
 * `update_strategy.py::_apply_update_action`), and a type that declares the
 * property a number reads `007` as seven and `blue` as no number, as a
 * retype's retained text does (the 2026-12-08 retype ruling).
 */
export function textHeldBesideNumber(
	declarations: readonly (string | undefined)[],
): boolean {
	const declared = declarations.filter(
		(one): one is string => one !== undefined,
	);
	return (
		declared.some((one) => NUMERIC_DATA_TYPES.has(one)) &&
		declared.every((one) => one === "text" || NUMERIC_DATA_TYPES.has(one)) &&
		(declared.length < declarations.length || declared.includes("text"))
	);
}

/** A property's declaration on a catalog type, as `textHeldBesideNumber`
 *  reads it. */
export function textHoldDeclaration(
	property:
		| {
				readonly data_type?: string;
				readonly options?: readonly unknown[];
		  }
		| undefined,
): string | undefined {
	if (property === undefined) return undefined;
	return (property.options?.length ?? 0) > 0
		? "choices"
		: (property.data_type ?? "text");
}

/** The guard rejects an active change of a keyed case. On a successful
 * submission its inactive branch and the producer's complete block must
 * leave one type before the two effects can trade places across rows.
 * The caller establishes that the two blocks can address the same case. */
export function preservesAuthoredCreateType(
	operation: CaseOperation,
	producer: CaseOperation,
): boolean {
	if (
		operation.action !== "update" ||
		producer.action !== "create" ||
		producer.target.kind !== "new" ||
		producer.target.idFrom === undefined
	)
		return false;
	const producerTypes = possibleCaseOperationResultTypes(
		producer,
		producer.caseType,
	);
	if (producerTypes?.size !== 1 || !producerTypes.has(producer.caseType))
		return false;
	const consumerTypes = possibleCaseOperationResultTypes(
		operation,
		producer.caseType,
	);
	if (consumerTypes?.size === 1 && consumerTypes.has(producer.caseType))
		return true;
	if (guardTypeExpressionOf(operation) !== undefined) return false;
	const fixed = fixedRetypeGuardType(operation);
	if (fixed !== undefined) return fixed === producer.caseType;
	const skipped = skippedRetypeGuardType(operation);
	return (
		caseOperationProtectsAuthoredKey(operation) && skipped === producer.caseType
	);
}
