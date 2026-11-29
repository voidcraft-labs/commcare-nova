/** Authoring allowances; PostgreSQL and submission have separate resource budgets. */
export const STANDARD_CASE_SELECTION_MAXIMUM = 100;
export const BOUNDED_FLAT_CLOSE_MAXIMUM = 101;
export const BOUNDED_FLAT_FOLLOWUP_MAXIMUM = 2_147_483_647;

/** Maximum materialized by the bounded Preview opening, independent of HQ's setting. */
export const PREVIEW_CASE_SELECTION_MAXIMUM = 500;

export function previewCaseSelectionMaximum(authoredMaximum: number): number {
	return Math.min(authoredMaximum, PREVIEW_CASE_SELECTION_MAXIMUM);
}
