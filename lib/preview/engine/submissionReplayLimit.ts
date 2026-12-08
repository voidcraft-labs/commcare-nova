import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";

/** What the server keeps of a submission request for its own work after the
 * form's checks: saving the answers and choosing the next screen. */
const REQUEST_RESERVE_MS = 30_000;

/** The time one submission request may spend on its checks: Cloud Run's
 * request limit (`config/runtime-capabilities.json`) less the reserve. */
export function submissionRequestBudgetMs(): number {
	return Math.max(
		1000,
		RUNTIME_CAPABILITIES.cloudRunRequestSeconds * 1000 - REQUEST_RESERVE_MS,
	);
}

/** The replay's fixed allowance, for rebuilding the entry from its opening. */
const REPLAY_BASE_MS = 30_000;
/** The replay's allowance for each recorded worker action. The hosted check
 * measures the replay of a Web Apps form with a few hundred calculations,
 * conditions and checks at about REPLAY_MEASURED_STEP_MS per action
 * (`workerHistoryReplay.test.ts`); the allowance keeps a wide margin above
 * that for slower forms and a busier server. */
const REPLAY_STEP_MS = 50;

/** How long the server may spend replaying a recorded history: an allowance
 * that grows with each action the worker took, so a long honest entry is
 * never held to a fixed limit it outgrew, capped by the request's own time. */
export function submissionReplayLimitMs(actionCount: number): number {
	return Math.min(
		REPLAY_BASE_MS + Math.max(0, actionCount) * REPLAY_STEP_MS,
		submissionRequestBudgetMs(),
	);
}

export const SUBMISSION_CHECK_TOO_LONG_MESSAGE =
	"I ran out of time checking this form’s answers, so nothing was saved. You can reopen the form and enter its answers again, and a shorter entry checks in time.";

/** The replay, or the request around it, ran out of time. Nothing was saved,
 * and the worker is told so plainly; this is not a fault in Nova. */
export class SubmissionCheckTooLongError extends CaptureSubmissionRejectedError {
	constructor() {
		super(SUBMISSION_CHECK_TOO_LONG_MESSAGE);
	}
}
