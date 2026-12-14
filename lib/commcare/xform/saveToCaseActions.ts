import type { CaseOperation, FormType } from "@/lib/domain";
import { omitsEmptyCaseUpdate, operationGuardKinds } from "@/lib/domain/forms";
import type { FormBuilderCaseAction } from "@/lib/domain/questionId";

/** The direct action elements in the source block that carries this operation's links. */
export function saveToCaseActions(
	operation: CaseOperation,
	formType: FormType,
	ownCloseInBlock: boolean,
): Record<FormBuilderCaseAction, boolean> {
	return {
		create:
			operation.action === "create" ||
			(operation.action === "own" && formType === "registration"),
		close:
			operation.action === "close" ||
			operation.closeAfter === true ||
			(operation.action === "own" && ownCloseInBlock),
	};
}

/** Type assignments added by a physical Save to Case block. A shared
 * entry can replace the selected case. It cannot change the type written
 * by the original form. Use the original leaves, even when the worker's
 * answers later make all of them irrelevant. */
export function generatedCaseTypes(
	operation: CaseOperation,
	formType: FormType,
	declaredType: string | undefined,
	layout: {
		readonly severalOwn: boolean;
		readonly sharesClose: boolean;
		readonly producer: CaseOperation | undefined;
		readonly severalTypes: boolean;
	},
) {
	const { create, close } = saveToCaseActions(
		operation,
		formType,
		layout.sharesClose,
	);
	const sharedRow = operation.action === "own" && layout.severalOwn;
	// An empty several-case row is emitted only for links. Its separate
	// close-only block never assigns a type.
	const implicit =
		!create &&
		operation.name === undefined &&
		operation.rename === undefined &&
		operation.owner === undefined &&
		operation.retype === undefined &&
		operation.retypeExpression === undefined &&
		!operation.writes?.length &&
		(sharedRow
			? (operation.links?.length ?? 0) > 0
			: !omitsEmptyCaseUpdate(
					operation,
					layout.producer,
					layout.severalTypes,
					close,
				));
	return {
		create,
		implicitType: implicit ? declaredType : undefined,
		guardCaseType:
			!sharedRow && operationGuardKinds(operation).length > 0
				? declaredType
				: undefined,
	};
}
