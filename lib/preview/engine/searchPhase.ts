/**
 * How a settled Results load reads as a search outcome.
 *
 * The running case list asks the same `loadCasesAction` for a search as
 * for a browse; what makes the answer a SEARCH outcome is the module's
 * search state, kept in the builder session (`lib/session/previewSearchState.ts`).
 * This is the one mapping from the load's discriminated result to that
 * state's settlement: a settled row set or empty answer completes the
 * search with its match count, a deterministic or transport failure fails
 * it, and an in-flight load settles nothing.
 */

import type { PreviewSearchOutcome } from "@/lib/session/previewSearchState";
import type { LoadCasesResult } from "./caseDataBindingTypes";

export type SearchLoadState =
	| LoadCasesResult
	| { readonly kind: "idle" }
	| { readonly kind: "loading" };

export function searchOutcomeFromLoad(
	state: SearchLoadState,
): PreviewSearchOutcome | undefined {
	switch (state.kind) {
		case "rows":
			return {
				kind: "completed",
				matchCount: state.totalCount ?? state.rows.length,
				/* A load that kept only a Details frame names it as its receipt
				 * too (`readCases`); the search holds it as its Details frame
				 * alone, never as a response a form or a companion reads. */
				...(state.resultReceipt !== undefined &&
					state.resultReceipt !== state.resultDetailReceipt && {
						resultReceipt: state.resultReceipt,
					}),
				...(state.resultDetailReceipt && {
					resultDetailReceipt: state.resultDetailReceipt,
				}),
				...(state.resultReceipt !== state.resultDetailReceipt &&
					state.resultDocument !== undefined && {
						resultDocument: state.resultDocument,
					}),
			};
		case "empty":
			return {
				kind: "completed",
				matchCount: 0,
				...(state.resultReceipt !== undefined && {
					resultReceipt: state.resultReceipt,
				}),
				...(state.resultDocument !== undefined && {
					resultDocument: state.resultDocument,
				}),
			};
		case "invalid-search":
		case "error":
		case "unauthenticated":
		case "persona-unavailable":
		case "platform-unavailable":
		case "language-unavailable":
			return { kind: "failed", reason: state.kind };
		case "idle":
		case "loading":
			return undefined;
	}
}
