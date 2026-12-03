/** The default and upper bound of Core's several-case datum. */
export const STANDARD_CASE_SELECTION_MAXIMUM = 100;
export const CASE_SELECTION_MAXIMUM = 2_147_483_647;

/** A close opened with the older bounded Preview evidence. */
export const BOUNDED_FLAT_CLOSE_MAXIMUM = 101;

/** Maximum materialized by the bounded Preview opening, independent of HQ's setting. */
export const PREVIEW_CASE_SELECTION_MAXIMUM = 500;

export function previewCaseSelectionMaximum(authoredMaximum: number): number {
	return Math.min(authoredMaximum, PREVIEW_CASE_SELECTION_MAXIMUM);
}

/** The maximum population of the disposable App Test case store. */
export const APP_TEST_RECORD_LIMIT = 2_000;
