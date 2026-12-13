import type { BlueprintDoc } from "./blueprint";
import { normalizeCaseScalarTextValue } from "./caseScalarText";
import { visitAssignmentOutputs } from "./expression/typeChecker";
import type { Expression } from "./expression/types";
import { isDeviceCaseOptionsSource } from "./fields";
import {
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	type CaseOperationLink,
	linkRequiresTypeGuard,
} from "./forms";
import { caseSelectionCardinality } from "./modules";
import { declaresWebApps } from "./platforms";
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

function alwaysTrue(condition: Expression): boolean {
	return (
		condition.kind === "match-all" ||
		(condition.kind === "term" &&
			condition.term.kind === "literal" &&
			condition.term.value === true)
	);
}

/** A required choice supplies a case ID or a nonempty choice value. Only
 * Android's StringWidget trims free text before checking required. Web
 * Apps can submit spaces, which Core trims when applying the index. */
function requiresNonblankAnswer(
	doc: BlueprintDoc,
	form: Uuid,
	repeat: Uuid | undefined,
	uuid: Uuid,
): boolean {
	const field = doc.fields[uuid];
	if (field?.kind === "single_select") {
		const source = field.optionsSource;
		if (source.kind !== "inline" && !isDeviceCaseOptionsSource(source))
			return false;
	} else if (field?.kind !== "text" || declaresWebApps(doc)) return false;
	if (!field.required || !alwaysTrue(field.required)) return false;
	// A required answer can still be absent under a display condition or
	// inside a repeat with no row. The operation's own row already exists.
	const seen = new Set<Uuid>();
	for (let id = uuid; id !== form; id = doc.fieldParent[id]) {
		if (repeat !== undefined && id === repeat) return true;
		const node = doc.fields[id];
		if (
			!node ||
			seen.has(id) ||
			node.kind === "repeat" ||
			node.submissionPlacement ||
			("relevant" in node && node.relevant && !alwaysTrue(node.relevant))
		)
			return false;
		seen.add(id);
	}
	return true;
}

/** Core's CaseXmlParser.indexCase removes an index by name when the
 * submitted text trims to empty. A guarded ID must resolve or the whole
 * submission fails. A saved direct formula can submit an empty ID. */
export function caseLinkCanClear(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	link: CaseOperationLink,
): boolean {
	if (
		link.target === null ||
		caseLinkUsesLookup(doc, formUuid, operation, link)
	)
		return true;
	if (link.target.kind !== "expression" || !link.keepTargetId) return false;

	function suppliesId(output: Expression): boolean {
		if (output.kind === "concat") return output.parts.some(alwaysSuppliesId);
		if (output.kind !== "term") return false;
		const term = output.term;
		switch (term.kind) {
			case "literal":
				return (
					term.value !== null &&
					normalizeCaseScalarTextValue(String(term.value)) !== ""
				);
			case "session-datum":
			case "selected-case-row-id":
			case "choice":
				return true;
			case "prop":
				return (
					term.property === "case_id" &&
					(term.via === undefined || term.via.kind === "self")
				);
			case "form-case": {
				const menu = moduleUuidOfForm(doc, formUuid);
				return (
					term.property === "case_id" &&
					menu !== undefined &&
					term.caseType === doc.modules[menu]?.caseType
				);
			}
			case "field":
				return (
					!term.filters &&
					!term.role &&
					requiresNonblankAnswer(
						doc,
						formUuid,
						operation.forEach?.repeat,
						term.uuid,
					)
				);
			default:
				return false;
		}
	}
	function alwaysSuppliesId(expression: Expression): boolean {
		let supplied = true;
		visitAssignmentOutputs(
			expression,
			[],
			(output) => {
				if (!suppliesId(output)) supplied = false;
			},
			true,
		);
		return supplied;
	}
	return !alwaysSuppliesId(link.target.expr);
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
