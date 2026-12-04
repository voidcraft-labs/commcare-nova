import type { BlueprintDoc } from "@/lib/domain";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";

/** Reading the generated form learns the saved key namespace. Assert the
 * exact source namespace alongside the existing cases and slot comparison. */
export function withPublishedKeyOrigins(doc: BlueprintDoc): BlueprintDoc {
	const forms = { ...doc.forms };
	for (const form of Object.values(forms)) {
		if (!form.caseOperations?.length) continue;
		forms[form.uuid] = {
			...form,
			caseOperations: form.caseOperations.map((operation) => {
				if (
					operation.action !== "create" ||
					operation.target.kind !== "new" ||
					operation.target.idFrom === undefined ||
					operation.placement?.kind !== "save-to-case" ||
					operation.placement.keyedCaseOrigin !== undefined
				)
					return operation;
				const caseType = operation.caseType;
				return {
					...operation,
					placement: {
						...operation.placement,
						keyedCaseOrigin: {
							caseType,
							prefix: authoredCaseIdPrefix({
								appId: doc.appId,
								formUuid: form.uuid,
								operationUuid: operation.uuid,
								caseType,
							}),
						},
					},
				};
			}),
		};
	}
	return { ...doc, forms };
}
