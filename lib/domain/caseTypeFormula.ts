import type { CaseType } from "./blueprint";
import { NUMERIC_DATA_TYPES } from "./casePropertyTypes";
import { fixedChoiceText } from "./expression/choiceValue";
import { visitAssignmentOutputs } from "./expression/typeChecker";
import type { Expression } from "./expression/types";
import {
	type CaseOperation,
	caseOperationProtectsAuthoredKey,
	fixedRetypeGuardType,
	guardTypeExpressionOf,
	operationGuardKinds,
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
	sessionGuardBlocks?: ReadonlySet<Uuid>,
): ReadonlySet<string> | undefined {
	return resultTypes(
		operation,
		startingType,
		possibleCaseTypeFormulaOutputs,
		sessionGuardBlocks,
	);
}

/** A link is visible on every type its change can leave behind. When an
 * answer can supply another type, keep the declared type as a fallback
 * alongside every literal outcome. This is an index of known connections,
 * never a proof that the set of possible types is finite. */
export function caseOperationLinkTypes(
	operation: CaseOperation,
	startingType: string | ReadonlySet<string>,
	sessionGuardBlocks?: ReadonlySet<Uuid>,
): ReadonlySet<string> {
	const initial =
		typeof startingType === "string" ? [startingType] : startingType;
	return (
		resultTypes(
			operation,
			startingType,
			(expression) => {
				const { names, open } = caseTypeFormulaOutputs(expression);
				return open || names.size === 0
					? new Set([...initial, ...names])
					: names;
			},
			sessionGuardBlocks,
		) ?? new Set(initial)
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

/** The last saved guard writes a type even when the update has no type
 * calculation. Its default is the declared type, which can differ from
 * the type a directly addressed case has on entry to the block. */
export function finalGuardLiteral(
	operation: CaseOperation,
	sessionGuardBlocks?: ReadonlySet<Uuid>,
): string | undefined {
	const fixed = fixedRetypeGuardType(operation);
	if (fixed !== undefined) return fixed;
	if (
		operation.action === "update" &&
		// A new ID or an index always needs a block. A prior update to
		// the selected case can also need one before its first publish.
		(operation.placement?.kind === "save-to-case" ||
			(operation.placement === undefined &&
				(operation.target.kind === "op" ||
					!!operation.links?.length ||
					sessionGuardBlocks?.has(operation.uuid)))) &&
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
	sessionGuardBlocks?: ReadonlySet<Uuid>,
): ReadonlySet<string> | undefined {
	const guardExpression = guardTypeExpressionOf(operation);
	if (guardExpression !== undefined) return formulaTypes(guardExpression);
	const fixedGuardType = finalGuardLiteral(operation, sessionGuardBlocks);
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

/** Whether a block can save text beside a number by the declarations
 * alone. An inferred number must still join other writers normally. */
export function declaredTextBesideNumber(
	caseTypes: readonly CaseType[] | null,
	several: ReadonlySet<string> | undefined,
	property: string,
): boolean {
	return (
		several !== undefined &&
		textHeldBesideNumber(
			[...several].map((type) =>
				textHoldDeclaration(
					caseTypes
						?.find(({ name }) => name === type)
						?.properties.find(({ name }) => name === property),
				),
			),
		)
	);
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
