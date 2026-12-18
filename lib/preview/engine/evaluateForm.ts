import "server-only";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import type { ScalarHeld } from "@/lib/domain/expression/typeChecker";
import type {
	AuthorizedOpening,
	evaluateAuthorizedFormOpeningSnapshot,
	evaluateFormSnapshot,
} from "./evaluateFormSnapshot";
import {
	EvaluationDeadlineError,
	remainingEvaluationTime,
} from "./evaluationDeadline";
import type { EvaluationJob } from "./evaluationJob";
import {
	type FormEvaluationContext,
	type FormEvaluationFault,
	type FormEvaluationInput,
	FormEvaluationInputError,
	type FormRefusalDetails,
	FormRefusedError,
} from "./formEvaluationTypes";
import type {
	evaluatePostSubmissionSnapshot,
	PostSubmissionEvaluationInput,
} from "./postSubmissionEvaluation";
import type {
	evaluateFormSearchDefaultsSnapshot,
	evaluateOpeningSearchSnapshot,
	evaluateSearchSnapshot,
	SearchEvaluationInput,
} from "./searchEvaluation";
import {
	replayAllowedMs,
	SubmissionCheckTooLongError,
	submissionReplayAllowance,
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
/** A worker's report that it finished `progress` units of its work. */
interface WorkerProgress {
	readonly progress: number;
}

/** A read-only form run owns one bounded thread, including FormEngine and its
 * XPath evaluator. Join termination on every outcome before releasing the call. */
export async function evaluateForm(
	doc: BlueprintDoc,
	input: FormEvaluationInput,
	context: FormEvaluationContext,
): Promise<EvaluationResult> {
	return runEvaluationWorker<EvaluationResult>({
		kind: "form",
		doc,
		input,
		context: transferableContext(context),
	});
}

export async function evaluateAuthorizedFormOpening(
	doc: BlueprintDoc,
	input: FormEvaluationInput,
	context: FormEvaluationContext,
	authorized: AuthorizedOpening,
) {
	return runEvaluationWorker<
		Awaited<ReturnType<typeof evaluateAuthorizedFormOpeningSnapshot>>
	>({
		kind: "authorized-opening",
		doc,
		input,
		context: transferableContext(context),
		authorized,
	});
}

export async function evaluateSearch(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
) {
	return runEvaluationWorker<
		Awaited<ReturnType<typeof evaluateSearchSnapshot>>
	>({ kind: "search", doc, input, context: transferableContext(context) });
}

export async function evaluateFormSearchDefaults(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	{
		identity,
		device,
		cases,
		lookup,
	}: Pick<FormEvaluationContext, "identity" | "device" | "cases" | "lookup">,
	answers?: SearchEvaluationInput["answers"],
) {
	return runEvaluationWorker<
		Awaited<ReturnType<typeof evaluateFormSearchDefaultsSnapshot>>
	>({
		kind: "form-search-defaults",
		doc,
		input: { moduleUuid, answers },
		context: transferableContext({ identity, device, cases, lookup }),
	});
}

export async function evaluateOpeningSearchAnswers(
	input: Parameters<typeof evaluateOpeningSearchSnapshot>[0],
) {
	return runEvaluationWorker<
		Awaited<ReturnType<typeof evaluateOpeningSearchSnapshot>>
	>({
		kind: "opening-search-answers",
		input: { ...input, lookup: transferableLookupData(input.lookup) },
	});
}

export async function evaluatePostSubmission(
	doc: BlueprintDoc,
	input: PostSubmissionEvaluationInput,
	context: FormEvaluationContext,
) {
	return runEvaluationWorker<
		Awaited<ReturnType<typeof evaluatePostSubmissionSnapshot>>
	>({
		kind: "after-submit",
		doc,
		input,
		context: transferableContext(context),
	});
}

/** Signed calculation assertions also run off the request thread. A Java
 * pattern never owns the event loop that must enforce its deadline. */
export async function verifySubmissionCaseCalculations(
	input: CaseCalculationVerification,
) {
	if (!hasCaseCalculationsToVerify(input)) return undefined;
	const entries = submissionCalculationEntries(input.answers);
	const allowance = submissionReplayAllowance();
	const matched = await runEvaluationWorker<readonly [number, ScalarHeld][]>(
		{ kind: "verify-submission", input, allowance },
		{
			ms: replayAllowedMs(allowance, 0),
			earned: (replayed) => replayAllowedMs(allowance, replayed),
			error: () => new SubmissionCheckTooLongError(),
		},
	);
	return new Map(matched.map(([index, value]) => [entries[index], value]));
}

/** `context` as it crosses to the worker: its lookup data as the fixture
 *  snapshot alone. */
function transferableContext(
	context: FormEvaluationContext,
): FormEvaluationContext {
	return { ...context, lookup: transferableLookupData(context.lookup) };
}

function transferableLookupData(lookup: FormEvaluationContext["lookup"]) {
	return {
		projectRevision: lookup.projectRevision,
		definitions: lookup.definitions,
		rowsByTable: lookup.rowsByTable,
	};
}

/** An evaluation's own limit, and what reaching it means. The request's
 * deadline, when it comes first, ends the evaluation as that deadline. An
 * evaluation that reports its progress (`{ progress: n }` from the worker)
 * earns more time with it: `earned(n)` is its whole allowance, from its
 * start, once it has reported `n`. A worker that stalls reports nothing, so
 * its limit stays where its last report left it. */
interface EvaluationLimit {
	readonly ms: number;
	readonly earned?: (progress: number) => number;
	readonly error: () => Error;
}

const ORDINARY_LIMIT: EvaluationLimit = {
	ms: 30_000,
	error: () =>
		new FormEvaluationInputError("Evaluation exceeded its 30-second limit."),
};

async function runEvaluationWorker<T>(
	workerData: EvaluationJob,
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
		const started = performance.now();
		return await new Promise<T>((accept, reject) => {
			const limitAt = (allowedMs: number) => {
				clearTimeout(timer);
				let remaining: number;
				try {
					remaining = remainingEvaluationTime();
				} catch (error) {
					reject(error);
					return;
				}
				const ownMs = started + allowedMs - performance.now();
				timer = setTimeout(
					() =>
						reject(
							remaining <= ownMs
								? new EvaluationDeadlineError()
								: limit.error(),
						),
					Math.max(0, Math.min(ownMs, remaining)),
				);
			};
			limitAt(limit.ms);
			worker.once("error", reject);
			worker.once("exit", (code) =>
				reject(
					new Error(
						`Form evaluation stopped before returning a result (${code}).`,
					),
				),
			);
			worker.on("message", (message: WorkerResult<T> | WorkerProgress) => {
				if ("progress" in message) {
					if (limit.earned) limitAt(limit.earned(message.progress));
					return;
				}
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
