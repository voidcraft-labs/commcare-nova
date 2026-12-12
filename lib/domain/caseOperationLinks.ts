import type { BlueprintDoc } from "./blueprint";
import {
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	type CaseOperationLink,
	linkRequiresTypeGuard,
} from "./forms";
import { caseSelectionCardinality } from "./modules";
import { moduleUuidOfForm } from "./postSubmit";
import type { Uuid } from "./uuid";

/** A follow-up or close form whose menu selects several cases. */
export function formSelectsSeveralCases(
	doc: BlueprintDoc,
	formUuid: Uuid,
): boolean {
	const form = doc.forms[formUuid];
	const moduleUuid = moduleUuidOfForm(doc, formUuid);
	const menu = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	return (
		form !== undefined &&
		CASE_LOADING_FORM_TYPES.has(form.type) &&
		menu !== undefined &&
		caseSelectionCardinality(menu) === "multiple"
	);
}

/** A miss clears this connection. The shared update has always used a
 * typed lookup without a guard, including in documents saved before an
 * individual link could record that choice. */
export function caseLinkUsesLookup(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	link: CaseOperationLink,
): boolean {
	return (
		link.nativeIndex === "lookup" ||
		(operation.action === "own" &&
			linkRequiresTypeGuard(link) &&
			formSelectsSeveralCases(doc, formUuid))
	);
}

/** Give consumers of a standalone operation its form's lookup behavior.
 * This is a projection. Loading a saved app never rewrites its links. */
export function operationWithSharedLookups(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
): CaseOperation {
	if (
		operation.action !== "own" ||
		!operation.links?.some(linkRequiresTypeGuard) ||
		!formSelectsSeveralCases(doc, formUuid)
	)
		return operation;
	return {
		...operation,
		links: operation.links.map((link) =>
			linkRequiresTypeGuard(link)
				? { ...link, nativeIndex: "lookup" as const }
				: link,
		),
	};
}
