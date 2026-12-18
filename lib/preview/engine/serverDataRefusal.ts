/**
 * Core's refusal of data the device lacks, as a server read meets it.
 *
 * A read compiled to SQL refuses a worker-data key the worker's device does
 * not hold while it compiles (`AbsentWorkerFieldError`, the place keys of a
 * worker assigned nowhere), as Core refuses the same read on a device; an
 * XPath read on the server refuses through `dataRefusal.ts` as in the
 * browser. A read that names the surface it refused on
 * (`surfacedDataRefusal.ts::SurfacedDataRefusal`, as the Search screen's
 * reads in the XPath worker do) stands for the refusal it carries. All are
 * the worker's data, never a fault: each read action returns
 * the refusal for its screen to show, and nothing reaches telemetry. This
 * module reads the case store's error type, so it stays out of the browser
 * bundle; the browser reads the refusal the action returns.
 */

import {
	AbsentWorkerFieldError,
	isInvalidCaseLocationError,
	isInvalidDistanceCenterError,
	isListReplayLimitError,
	isNegativeListWaitError,
	isSearchAnswersNotLoadedError,
	isUuidLengthOverLimitError,
	UnrepresentableSearchResultTextError,
} from "@/lib/case-store";
import {
	PreviewDataRefusal,
	previewDataRefusalOf,
	WORKER_INFORMATION_REFUSAL,
} from "./dataRefusal";
import { SurfacedDataRefusal } from "./surfacedDataRefusal";

/** The refusal a server read's error stands for, or `undefined` for every
 *  other error. */
export function serverPreviewDataRefusalOf(
	error: unknown,
): PreviewDataRefusal | undefined {
	if (error instanceof SurfacedDataRefusal) return error.refusal;
	if (error instanceof AbsentWorkerFieldError)
		return new PreviewDataRefusal(WORKER_INFORMATION_REFUSAL);
	if (error instanceof UnrepresentableSearchResultTextError)
		return new PreviewDataRefusal({ kind: "search-result-nul" });
	if (isInvalidCaseLocationError(error))
		return new PreviewDataRefusal({ kind: "invalid-case-location" });
	if (isInvalidDistanceCenterError(error))
		return new PreviewDataRefusal({ kind: "invalid-distance-center" });
	if (isNegativeListWaitError(error))
		return new PreviewDataRefusal({ kind: "negative-list-wait" });
	if (isSearchAnswersNotLoadedError(error))
		return new PreviewDataRefusal({ kind: "search-answers-not-loaded" });
	if (isListReplayLimitError(error))
		return new PreviewDataRefusal({ kind: "list-replay-limit" });
	if (isUuidLengthOverLimitError(error))
		return new PreviewDataRefusal({ kind: "uuid-length-over-limit" });
	return previewDataRefusalOf(error);
}
