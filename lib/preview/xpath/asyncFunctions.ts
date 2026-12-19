/** Keep the dispatcher list usable on the caller's thread without loading
 * the worker's Java Pattern engine and crypto implementation. */
export const ASYNC_XPATH_FUNCTIONS: ReadonlySet<string> = new Set([
	"decrypt-string",
	"encrypt-string",
	"regex",
	"replace",
	"sleep",
]);

/** A submitted answer gets one verdict. The server has neither the worker's
 * asynchronous evaluator nor the random value drawn during that verdict. */
export function searchCheckNeedsWorker(name: string): boolean {
	return (
		ASYNC_XPATH_FUNCTIONS.has(name) || name === "random" || name === "uuid"
	);
}
