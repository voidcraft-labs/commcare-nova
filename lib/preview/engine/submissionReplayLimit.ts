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
/** The replay's allowance for each recorded worker action. On a hosted
 * runner, a Web Apps form with 300 calculations and conditions replayed 404
 * actions at 50 to 100 ms each, since each answer reruns every one of them
 * (`workerHistoryReplay.test.ts`, run with `NOVA_REPLAY_BENCHMARK=1`);
 * the allowance is five to ten times that, for heavier forms and a busier
 * server. */
const REPLAY_STEP_MS = 500;
/** The most one replay may take, whatever its history: five minutes. It is
 * fixed here, never derived from Cloud Run's request limit (an hour), so no
 * submission holds a server thread for longer. An honest heavy form at
 * 100 ms an action replays about 2,700 actions in it. */
export const REPLAY_CEILING_MS = 300_000;

/** What a replay may spend, as plain data the evaluation worker receives. */
export interface SubmissionReplayAllowance {
	readonly baseMs: number;
	readonly stepMs: number;
	readonly ceilingMs: number;
}

/** The allowance for one submission request's replay: the ceiling, or the
 * request's own time when that is shorter. */
export function submissionReplayAllowance(): SubmissionReplayAllowance {
	return {
		baseMs: REPLAY_BASE_MS,
		stepMs: REPLAY_STEP_MS,
		ceilingMs: Math.min(REPLAY_CEILING_MS, submissionRequestBudgetMs()),
	};
}

/** How long, from its start, a replay may run once it has replayed
 * `actionsReplayed` actions: the base, then one step for each action replayed
 * and one for the action now running, up to the ceiling. The allowance is
 * earned as the replay moves, never claimed from the history's length, so a
 * history padded with actions after one that stalls buys that stall nothing:
 * it ends one step after the last action that finished. */
export function replayAllowedMs(
	allowance: SubmissionReplayAllowance,
	actionsReplayed: number,
): number {
	return Math.min(
		allowance.baseMs + (Math.max(0, actionsReplayed) + 1) * allowance.stepMs,
		allowance.ceilingMs,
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
