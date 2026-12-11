import type { BlueprintDoc } from "@/lib/domain";
import {
	explicitFormCaseSelections,
	ownFormSelectionIndex,
} from "@/lib/domain/advancedEntryDatums";
import type { PreviewEntryChoice } from "@/lib/session/types";
import {
	type FormEvaluationContext,
	type FormEvaluationInput,
	FormEvaluationInputError,
} from "./formEvaluationTypes";

/**
 * The entry choices and own record of a form that keeps its own opening
 * choices, from `input.openingRecords`: each names a choice the worker
 * makes from a list and an open record of that type in the worker’s restore.
 * The server verifies membership in the choice’s own list before evaluation.
 * Undefined for a form that keeps its menu's choice, which `caseIds` binds.
 */
export function openingRecordChoices(
	doc: BlueprintDoc,
	input: Pick<FormEvaluationInput, "formUuid" | "caseIds" | "openingRecords">,
	context: Pick<FormEvaluationContext, "cases">,
):
	| {
			readonly entryChoices: readonly PreviewEntryChoice[];
			readonly ownCaseIds: readonly string[];
	  }
	| undefined {
	const explicit = explicitFormCaseSelections(doc, input.formUuid);
	const named = input.openingRecords ?? [];
	if (explicit === undefined) {
		if (named.length > 0)
			throw new FormEvaluationInputError(
				"This form opens with its menu’s record. Select it with caseIds instead of openingRecords.",
			);
		return undefined;
	}
	if (input.caseIds?.length)
		throw new FormEvaluationInputError(
			"This form chooses its own opening records. Name each one in openingRecords instead of caseIds.",
		);
	const entryChoices: PreviewEntryChoice[] = [];
	for (const { name, caseId } of named) {
		const matches = explicit.filter(
			(row) => row.source.kind === "choose" && row.name === name,
		);
		if (matches.length !== 1)
			throw new FormEvaluationInputError(
				matches.length === 0
					? `“${name}” isn’t an opening record this form chooses from a list. Get the form to see its opening records.`
					: `This form has more than one opening record named “${name}”. Give each its own name to evaluate it.`,
			);
		const [row] = matches;
		if (entryChoices.some((choice) => choice.selectionUuid === row.uuid))
			throw new FormEvaluationInputError(`Name one record for “${name}”.`);
		const found = context.cases.rows.find((r) => r.case_id === caseId);
		if (found?.status !== "open" || found.case_type !== row.caseType)
			throw new FormEvaluationInputError(
				`The record named for “${name}” is unavailable to this worker or isn’t a ${row.caseType} record.`,
			);
		entryChoices.push({
			selectionUuid: row.uuid,
			caseId,
			...(found.case_name !== null && { caseName: found.case_name }),
		});
	}
	const ownIndex = ownFormSelectionIndex(doc, input.formUuid);
	const own =
		ownIndex === undefined
			? undefined
			: entryChoices.find(
					(choice) => choice.selectionUuid === explicit[ownIndex]?.uuid,
				);
	return { entryChoices, ownCaseIds: own ? [own.caseId] : [] };
}
