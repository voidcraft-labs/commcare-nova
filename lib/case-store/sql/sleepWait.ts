/** The text a failing cast carries when a case list's `sleep()` reads a
 *  negative wait (`compileExpression.ts::compileSleep`), where Core's
 *  `Thread.sleep` throws. It holds nothing of the row, so no case value
 *  reaches the error text. */
export const SLEEP_NEGATIVE = "nova_sleep_negative_wait";

/** A simulation limit, distinct from a wait that fails on the worker. */
export const LIST_REPLAY_LIMIT = "nova_list_replay_limit";

/** Six doublings allow one occurrence to run 64 times per row.
 * Stable values and arguments visited only by the eager pass cost no level. */
export const MAX_LIST_REPLAYS = 6;

function isWaitError(error: unknown, token: string): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		error.code === "22P02" &&
		error.message.endsWith(`"${token}"`)
	);
}

export function isNegativeListWaitError(error: unknown): boolean {
	return isWaitError(error, SLEEP_NEGATIVE);
}

export function isListReplayLimitError(error: unknown): boolean {
	return isWaitError(error, LIST_REPLAY_LIMIT);
}
