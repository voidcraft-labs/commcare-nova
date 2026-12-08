import { parentPort, workerData } from "node:worker_threads";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { resolveViewerTimeZone } from "@/lib/case-store/sql/viewerTimeZone";
import {
	evaluateInDeviceZone,
	evaluateInIsolatedDeviceZone,
} from "../xpath/coreDays";
import {
	evaluateAuthorizedFormOpeningSnapshot,
	evaluateFormSnapshot,
} from "./evaluateFormSnapshot";
import {
	FormEvaluationInputError,
	FormRefusedError,
} from "./formEvaluationTypes";
import { previewLookupData } from "./lookupEvaluation";
import { openingSearchAnswers } from "./openingSearchAnswers";
import { evaluatePostSubmissionSnapshot } from "./postSubmissionEvaluation";
import { evaluateSearchSnapshot } from "./searchEvaluation";
import { dataRefusalTransfer } from "./surfacedDataRefusal";
import {
	type CaseCalculationVerification,
	submissionCalculationEntries,
	verifyCaseCalculationAnswersAsync,
} from "./verifyCaseCalculationAnswers";

async function verifiedCalculationIndexes(input: CaseCalculationVerification) {
	const entries = submissionCalculationEntries(input.answers);
	const verified = await verifyCaseCalculationAnswersAsync(input);
	return entries.flatMap((entry, index) => {
		const held = verified?.get(entry);
		return held === undefined ? [] : [[index, held] as const];
	});
}

try {
	const evaluate =
		workerData.kind === "search"
			? evaluateSearchSnapshot
			: workerData.kind === "after-submit"
				? evaluatePostSubmissionSnapshot
				: evaluateFormSnapshot;
	const result =
		workerData.kind === "verify-submission"
			? await evaluateInIsolatedDeviceZone(
					resolveViewerTimeZone(workerData.input.viewerTimeZone),
					() => verifiedCalculationIndexes(workerData.input),
				)
			: workerData.kind === "opening-search-answers"
				? evaluateInDeviceZone(
						resolveViewerTimeZone(workerData.input.viewerTimeZone),
						() =>
							openingSearchAnswers({
								...workerData.input,
								lookup: previewLookupData(workerData.input.lookup),
							}),
					)
				: workerData.kind === "authorized-opening"
					? await evaluateInIsolatedDeviceZone(
							resolveViewerTimeZone(workerData.authorized.viewerTimeZone),
							() =>
								evaluateAuthorizedFormOpeningSnapshot(
									workerData.doc,
									workerData.input,
									workerData.context,
									workerData.authorized,
								),
						)
					: await evaluate(
							workerData.doc,
							workerData.input,
							workerData.context,
						);
	parentPort?.postMessage({ ok: true, result });
} catch (error) {
	/* A refusal of data the device lacks crosses as its reason, since a
	 * structured clone drops the error's class; everything an after-submit
	 * evaluation reads is the links after the saved form. */
	const dataRefusal = dataRefusalTransfer(
		error,
		workerData.kind === "after-submit" ? "links" : undefined,
	);
	parentPort?.postMessage({
		ok: false,
		...(dataRefusal === undefined ? {} : { dataRefusal }),
		inputError: error instanceof FormEvaluationInputError,
		...(error instanceof CaptureSubmissionRejectedError && {
			submissionRejected: true,
		}),
		...(error instanceof FormEvaluationInputError && error.fault
			? { fault: error.fault }
			: {}),
		...(error instanceof FormRefusedError ? { refusal: error.refusal } : {}),
		message: error instanceof Error ? error.message : "Form evaluation failed.",
		...(error instanceof Error ? { error } : {}),
	});
}
