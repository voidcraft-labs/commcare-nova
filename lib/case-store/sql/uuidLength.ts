/** The text a failing cast carries when `uuid(n)` asks for more than
 *  `uuidLength.ts::PREVIEW_UUID_LENGTH_LIMIT` (lib/domain) characters (`compileExpression.ts::randomBase36`).
 *  It holds nothing of the row, so no case value reaches the error text. */
export const UUID_TOO_LONG = "nova_uuid_length_over_limit";

/** Whether `error` is the store's stop for a `uuid(n)` longer than
 *  `PREVIEW_UUID_LENGTH_LIMIT` characters. */
export function isUuidLengthOverLimitError(error: unknown): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		error.code === "22P02" &&
		error.message.endsWith(`"${UUID_TOO_LONG}"`)
	);
}
