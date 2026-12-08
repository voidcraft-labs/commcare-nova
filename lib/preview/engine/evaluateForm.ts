import "server-only";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import type { BlueprintDoc } from "@/lib/domain";
import type {
	AuthorizedOpening,
	evaluateAuthorizedFormOpeningSnapshot,
	evaluateFormSnapshot,
} from "./evaluateFormSnapshot";
import {
	EvaluationDeadlineError,
	remainingEvaluationTime,
} from "./evaluationDeadline";
import {
	type FormEvaluationContext,
	type FormEvaluationFault,
	type FormEvaluationInput,
	FormEvaluationInputError,
	type FormRefusalDetails,
	FormRefusedError,
} from "./formEvaluationTypes";
import type { openingSearchAnswers } from "./openingSearchAnswers";
import type {
	evaluatePostSubmissionSnapshot,
	PostSubmissionEvaluationInput,
} from "./postSubmissionEvaluation";
import type {
	evaluateSearchSnapshot,
	SearchEvaluationInput,
} from "./searchEvaluation";
import {
	SubmissionCheckTooLongError,
	submissionReplayLimitMs,
} from "./submissionReplayLimit";
import {
	type DataRefusalTransfer,
	dataRefusalFromTransfer,
} from "./surfacedDataRefusal";
import {
	type CaseCalculationVerification,
	hasCaseCalculationsToVerify,
	submissionCalculationEntries,
} from "./verifyCaseCalculationAnswers";

export {
	FormEvaluationInputError,
	FormRefusedError,
} from "./formEvaluationTypes";

type EvaluationResult = Awaited<ReturnType<typeof evaluateFormSnapshot>>;
type WorkerResult<T> =
	| { ok: true; result: T }
	| {
			ok: false;
			inputError: boolean;
			submissionRejected?: true;
			message: string;
			error?: Error;
			fault?: FormEvaluationFault;
			refusal?: FormRefusalDetails;
			dataRefusal?: DataRefusalTransfer;
	  };

/** A read-only form run owns one bounded thread, including FormEngine and its
 * XPath evaluator. Join termination on every outcome before releasing the call. */
export async function evaluateForm(
	doc: BlueprintDoc,
	input: FormEvaluationInput,
	context: FormEvaluationContext,
): Promise<EvaluationResult> {
	return evaluateInWorker<EvaluationResult>("form", doc, input, context);
}

export async function evaluateAuthorizedFormOpening(
	doc: BlueprintDoc,
	input: FormEvaluationInput,
	context: FormEvaluationContext,
	authorized: AuthorizedOpening,
) {
	return evaluateInWorker<
		Awaited<ReturnType<typeof evaluateAuthorizedFormOpeningSnapshot>>
	>("authorized-opening", doc, input, context, authorized);
}

export async function evaluateSearch(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
) {
	return evaluateInWorker<Awaited<ReturnType<typeof evaluateSearchSnapshot>>>(
		"search",
		doc,
		input,
		context,
	);
}

export async function evaluateOpeningSearchAnswers(
	input: Parameters<typeof openingSearchAnswers>[0],
) {
	return runEvaluationWorker<ReturnType<typeof openingSearchAnswers>>({
		kind: "opening-search-answers",
		input: { ...input, lookup: transferableLookupData(input.lookup) },
	});
}

export async function evaluatePostSubmission(
	doc: BlueprintDoc,
	input: PostSubmissionEvaluationInput,
	context: FormEvaluationContext,
) {
	return evaluateInWorker<
		Awaited<ReturnType<typeof evaluatePostSubmissionSnapshot>>
	>("after-submit", doc, input, context);
}

/** Signed calculation assertions also run off the request thread. A Java
 * pattern never owns the event loop that must enforce its deadline. */
export async function verifySubmissionCaseCalculations(
	input: CaseCalculationVerification,
) {
	if (!hasCaseCalculationsToVerify(input)) return undefined;
	const entries = submissionCalculationEntries(input.answers);
	// The replay parses the history itself; a malformed one counts as none.
	const actions: unknown = input.answers.workerHistory?.actions;
	const limitMs = submissionReplayLimitMs(
		Array.isArray(actions) ? actions.length : 0,
	);
	const matched = await runEvaluationWorker<
		readonly [number, "number" | "string"][]
	>(
		{ kind: "verify-submission", input, limitMs },
		{ ms: limitMs, error: () => new SubmissionCheckTooLongError() },
	);
	return new Map(matched.map(([index, value]) => [entries[index], value]));
}

function evaluateInWorker<T>(
	kind: "form" | "search" | "after-submit" | "authorized-opening",
	doc: BlueprintDoc,
	input:
		| FormEvaluationInput
		| SearchEvaluationInput
		| PostSubmissionEvaluationInput,
	context: FormEvaluationContext,
	authorized?: AuthorizedOpening,
): Promise<T> {
	return runEvaluationWorker<T>({
		kind,
		doc,
		input,
		authorized,
		context: {
			...context,
			lookup: transferableLookupData(context.lookup),
		},
	});
}

function transferableLookupData(lookup: FormEvaluationContext["lookup"]) {
	return {
		projectRevision: lookup.projectRevision,
		definitions: lookup.definitions,
		rowsByTable: lookup.rowsByTable,
	};
}

/** An evaluation's own limit, and what reaching it means. The request's
 * deadline, when it comes first, ends the evaluation as that deadline. */
interface EvaluationLimit {
	readonly ms: number;
	readonly error: () => Error;
}

const ORDINARY_LIMIT: EvaluationLimit = {
	ms: 30_000,
	error: () =>
		new FormEvaluationInputError("Evaluation exceeded its 30-second limit."),
};

async function runEvaluationWorker<T>(
	workerData: unknown,
	limit: EvaluationLimit = ORDINARY_LIMIT,
): Promise<T> {
	remainingEvaluationTime();
	const worker = new Worker(
		resolve(process.cwd(), "public/form-evaluation/worker.mjs"),
		{
			workerData,
			resourceLimits: { maxOldGenerationSizeMb: 128 },
		},
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const remaining = remainingEvaluationTime();
		const limitedByCall = remaining <= limit.ms;
		return await new Promise<T>((accept, reject) => {
			timer = setTimeout(
				() =>
					reject(limitedByCall ? new EvaluationDeadlineError() : limit.error()),
				Math.min(limit.ms, remaining),
			);
			worker.once("error", reject);
			worker.once("exit", (code) =>
				reject(
					new Error(
						`Form evaluation stopped before returning a result (${code}).`,
					),
				),
			);
			worker.once("message", (message: WorkerResult<T>) => {
				if (message.ok) {
					try {
						remainingEvaluationTime();
						accept(message.result);
					} catch (error) {
						reject(error);
					}
				} else
					reject(
						message.dataRefusal !== undefined
							? dataRefusalFromTransfer(message.dataRefusal)
							: message.refusal !== undefined
								? new FormRefusedError(message.refusal)
								: message.submissionRejected
									? new CaptureSubmissionRejectedError(message.message)
									: message.inputError
										? new FormEvaluationInputError(
												message.message,
												message.fault,
											)
										: (message.error ?? new Error(message.message)),
					);
			});
		});
	} finally {
		clearTimeout(timer);
		await worker.terminate();
	}
}
