import { fixedChoiceText } from "./expression/choiceValue";
import { visitAssignmentOutputs } from "./expression/typeChecker";
import type { Expression } from "./expression/types";
import {
	type CaseOperation,
	caseOperationProtectsAuthoredKey,
	fixedRetypeGuardType,
	skippedRetypeGuardType,
} from "./forms";

/** An overestimate of the type names a formula can emit. An open answer or
 * calculation can reach an undeclared type, so only identity-independent
 * text can narrow the possible results. */
export function possibleCaseTypeFormulaOutputs(
	expression: Expression,
): ReadonlySet<string> | undefined {
	const names = new Set<string>();
	let open = false;
	visitAssignmentOutputs(expression, [], (output) => {
		const name = fixedChoiceText(output);
		if (name === undefined) open = true;
		else names.add(name);
	});
	return open || names.size === 0 ? undefined : names;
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
	const fixedGuardType = fixedRetypeGuardType(operation);
	if (fixedGuardType !== undefined) return new Set([fixedGuardType]);
	return resolveCaseOperationTypes(
		operation,
		startingType,
		skippedRetypeGuardType(operation),
	);
}

function resolveCaseOperationTypes(
	operation: CaseOperation,
	startingType: string | ReadonlySet<string> | undefined,
	guardType?: string,
): ReadonlySet<string> | undefined {
	const initial =
		operation.action === "create" && operation.typeExpression !== undefined
			? possibleCaseTypeFormulaOutputs(operation.typeExpression)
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
			? possibleCaseTypeFormulaOutputs(operation.retypeExpression)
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

/** The guard rejects an active change of a keyed case. On a successful
 * submission its inactive branch and the producer's complete block must
 * leave one type before the two effects can trade places across rows. */
export function preservesAuthoredCreateType(
	operation: CaseOperation,
	producer: CaseOperation,
): boolean {
	if (
		operation.action !== "update" ||
		producer.action !== "create" ||
		producer.target.kind !== "new" ||
		producer.target.idFrom === undefined ||
		operation.target.kind !== "op" ||
		operation.target.opUuid !== producer.uuid
	)
		return false;
	const producerTypes = possibleCaseOperationResultTypes(
		producer,
		producer.caseType,
	);
	if (producerTypes?.size !== 1 || !producerTypes.has(producer.caseType))
		return false;
	const fixed = fixedRetypeGuardType(operation);
	const skipped = skippedRetypeGuardType(operation);
	if (
		operation.retypeExpression === undefined &&
		(operation.retype === undefined || operation.retype === producer.caseType)
	)
		return (
			(fixed ?? producer.caseType) === producer.caseType &&
			(skipped ?? producer.caseType) === producer.caseType
		);
	return (
		caseOperationProtectsAuthoredKey(operation) && skipped === producer.caseType
	);
}
