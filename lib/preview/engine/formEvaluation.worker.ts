import { parentPort, workerData } from "node:worker_threads";
import { freeze } from "immer";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import type { BlueprintDoc, BlueprintDocShape } from "@/lib/domain/blueprint";
import {
	resolveDeviceTimeZone,
	unreadableViewerTimeZoneMessage,
} from "@/lib/domain/deviceTimeZone";
import { settledCopyOf } from "@/lib/domain/settled";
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
import type { SubmissionReplayAllowance } from "./submissionReplayLimit";
import { dataRefusalTransfer } from "./surfacedDataRefusal";
import {
	type CaseCalculationVerification,
	submissionCalculationEntries,
	verifyCaseCalculationAnswersAsync,
} from "./verifyCaseCalculationAnswers";

async function verifiedCalculationIndexes(
	input: CaseCalculationVerification,
	allowance: SubmissionReplayAllowance,
) {
	const entries = submissionCalculationEntries(input.answers);
	/* Each replayed action is reported, so the request earns the replay its
	 * next step (`evaluateForm.ts::runEvaluationWorker`). */
	const verified = await verifyCaseCalculationAnswersAsync(
		input,
		allowance,
		(replayed) => parentPort?.postMessage({ progress: replayed }),
	);
	return entries.flatMap((entry, index) => {
		const held = verified?.get(entry);
		return held === undefined ? [] : [[index, held] as const];
	});
}

const evaluateWorkerSearch: typeof evaluateSearchSnapshot = (
	doc,
	input,
	context,
) => {
	const run = () => evaluateSearchSnapshot(doc, input, context);
	if (input.viewerTimeZone === undefined) return run();
	const zone = resolveDeviceTimeZone(input.viewerTimeZone);
	if (zone === undefined)
		throw new FormEvaluationInputError(
			unreadableViewerTimeZoneMessage(input.viewerTimeZone),
		);
	return evaluateInIsolatedDeviceZone(zone, run);
};

/**
 * A document reaches this thread as a structured clone: an open copy only
 * this thread holds, whatever type its sender gave it. It is frozen where it
 * arrives, so it is the settled document every derivation here takes, and
 * the answers derived from it are kept for the length of the evaluation
 * (`lib/domain/answers.ts`).
 */
function arrived(doc: BlueprintDocShape): BlueprintDoc {
	return settledCopyOf(freeze(doc, true));
}

try {
	// A job carries its document beside its input, or inside it.
	const doc: BlueprintDoc = arrived(workerData.doc ?? workerData.input.doc);
	const evaluate =
		workerData.kind === "search"
			? evaluateWorkerSearch
			: workerData.kind === "after-submit"
				? evaluatePostSubmissionSnapshot
				: evaluateFormSnapshot;
	const result =
		workerData.kind === "verify-submission"
			? await verifiedCalculationIndexes(
					{ ...workerData.input, doc },
					workerData.allowance,
				)
			: workerData.kind === "opening-search-answers"
				? evaluateInDeviceZone(
						resolveDeviceTimeZone(workerData.input.viewerTimeZone) ?? "UTC",
						() =>
							openingSearchAnswers({
								...workerData.input,
								doc,
								lookup: previewLookupData(workerData.input.lookup),
							}),
					)
				: workerData.kind === "authorized-opening"
					? await evaluateInIsolatedDeviceZone(
							resolveDeviceTimeZone(workerData.authorized.viewerTimeZone) ??
								"UTC",
							() =>
								evaluateAuthorizedFormOpeningSnapshot(
									doc,
									workerData.input,
									workerData.context,
									workerData.authorized,
								),
						)
					: await evaluate(doc, workerData.input, workerData.context);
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
