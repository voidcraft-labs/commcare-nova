/**
 * Named hook: where CommCare HQ keeps each of one form's case changes, the
 * form's placement view (`casePlacements.ts::formCasePlacementView`, an
 * answer of the document per form). The subscription compares the view by its
 * primitive key, so an edit that moves no placement of this form does not
 * re-render the sections that read it.
 */

"use client";

import { answerOver } from "@/lib/domain/answers";
import {
	type CaseChangeOrderNote,
	caseChangeOrderNotes,
	type FormCasePlacementView,
	formCasePlacementView,
} from "../casePlacements";
import type { Uuid } from "../types";
import { useBlueprintDocEq } from "./useBlueprintDoc";

/** The view as one string, computed once per view the table gave out
 *  (`lib/domain/answers.ts::answerOver`). */
export const casePlacementViewKey = answerOver(
	"case placement view key",
	(view: FormCasePlacementView) => JSON.stringify(view),
);

export function useCasePlacements(formUuid: Uuid): FormCasePlacementView {
	return useBlueprintDocEq(
		(doc) => formCasePlacementView(doc, formUuid),
		(a, b) => a === b || casePlacementViewKey(a) === casePlacementViewKey(b),
	);
}

/** Which value a case keeps where this case change and another change of
 *  the form set one thing of it, before and after sync where the worker's
 *  device and CommCare HQ keep different results
 *  (`casePlacements.ts::caseChangeOrderNotes`). */
export function useCaseChangeOrderNote(
	formUuid: Uuid,
	operationUuid: Uuid,
): CaseChangeOrderNote | undefined {
	return useBlueprintDocEq(
		(doc) => caseChangeOrderNotes(doc, formUuid).get(operationUuid),
		(a, b) => a === b || (a?.kind === b?.kind && a?.text === b?.text),
	);
}
