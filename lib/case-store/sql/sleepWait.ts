/** The text a failing cast carries when a case list's `sleep()` reads a
 *  negative wait (`compileExpression.ts::compileSleep`), where Core's
 *  `Thread.sleep` throws. It holds nothing of the row, so no case value
 *  reaches the error text. */
export const SLEEP_NEGATIVE = "nova_sleep_negative_wait";
