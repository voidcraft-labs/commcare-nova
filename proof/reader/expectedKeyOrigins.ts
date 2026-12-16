import { produce } from "immer";
import type { BlueprintDoc } from "@/lib/domain";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";

/** Reading the generated form learns the saved key namespace. Assert the
 * exact source namespace alongside the existing cases and slot comparison. */
export function withPublishedKeyOrigins(doc: BlueprintDoc): BlueprintDoc {
	return produce(doc, (draft) => {
		for (const form of Object.values(draft.forms)) {
			for (const operation of form.caseOperations ?? []) {
				if (
					operation.action !== "create" ||
					operation.target.kind !== "new" ||
					operation.target.idFrom === undefined ||
					operation.placement?.kind !== "save-to-case" ||
					operation.placement.keyedCaseOrigin !== undefined
				)
					continue;
				const caseType = operation.caseType;
				operation.placement.keyedCaseOrigin = {
					caseType,
					prefix: authoredCaseIdPrefix({
						appId: doc.appId,
						formUuid: form.uuid,
						operationUuid: operation.uuid,
						caseType,
					}),
				};
			}
		}
	});
}
