import { parentPort, workerData } from "node:worker_threads";
import { freeze } from "immer";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import type { BlueprintDoc, BlueprintDocShape } from "@/lib/domain/blueprint";
import {
	resolveDeviceTimeZone,
	unreadableViewerTimeZoneMessage,
} from "@/lib/domain/deviceTimeZone";
import { settledCopyOf } from "@/lib/domain/settled";
import { evaluateInIsolatedDeviceZone } from "../xpath/coreDays";
import {
	evaluateAuthorizedFormOpeningSnapshot,
	evaluateFormSnapshot,
} from "./evaluateFormSnapshot";
import type { EvaluationJob } from "./evaluationJob";
import {
	FormEvaluationInputError,
	FormRefusedError,
} from "./formEvaluationTypes";
import { previewLookupData } from "./lookupEvaluation";
import { evaluatePostSubmissionSnapshot } from "./postSubmissionEvaluation";
import {
	evaluateFormSearchDefaultsSnapshot,
	evaluateOpeningSearchSnapshot,
	evaluateSearchSnapshot,
} from "./searchEvaluation";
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
 * this thread holds, which the job types as the `BlueprintDocShape` it is
 * (`evaluationJob.ts`). It is frozen where it arrives, so it is the settled
 * document every derivation here takes, and the answers derived from it are
 * kept for the length of the evaluation (`lib/domain/answers.ts`).
 */
function arrived(doc: BlueprintDocShape): BlueprintDoc {
	return settledCopyOf(freeze(doc, true));
}

/** What `job` asks for, over its document settled where it arrives. */
async function evaluated(job: EvaluationJob): Promise<unknown> {
	switch (job.kind) {
		case "verify-submission":
			return verifiedCalculationIndexes(
				{ ...job.input, doc: arrived(job.input.doc) },
				job.allowance,
			);
		case "opening-search-answers": {
			const doc = arrived(job.input.doc);
			return evaluateInIsolatedDeviceZone(
				resolveDeviceTimeZone(job.input.viewerTimeZone) ?? "UTC",
				() =>
					evaluateOpeningSearchSnapshot({
						...job.input,
						doc,
						lookup: previewLookupData(job.input.lookup),
					}),
			);
		}
		case "authorized-opening": {
			const doc = arrived(job.doc);
			return evaluateInIsolatedDeviceZone(
				resolveDeviceTimeZone(job.authorized.viewerTimeZone) ?? "UTC",
				() =>
					evaluateAuthorizedFormOpeningSnapshot(
						doc,
						job.input,
						job.context,
						job.authorized,
					),
			);
		}
		case "search":
			return evaluateWorkerSearch(arrived(job.doc), job.input, job.context);
		case "form-search-defaults":
			return evaluateFormSearchDefaultsSnapshot(
				arrived(job.doc),
				job.input,
				job.context,
			);
		case "after-submit":
			return evaluatePostSubmissionSnapshot(
				arrived(job.doc),
				job.input,
				job.context,
			);
		case "form":
			return evaluateFormSnapshot(arrived(job.doc), job.input, job.context);
	}
}

/* `workerData` is what `evaluateForm.ts::runEvaluationWorker` sent. */
const job: EvaluationJob = workerData;

try {
	const result = await evaluated(job);
	parentPort?.postMessage({ ok: true, result });
} catch (error) {
	/* A refusal of data the device lacks crosses as its reason, since a
	 * structured clone drops the error's class; everything an after-submit
	 * evaluation reads is the links after the saved form. */
	const dataRefusal = dataRefusalTransfer(
		error,
		job.kind === "after-submit" ? "links" : undefined,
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
