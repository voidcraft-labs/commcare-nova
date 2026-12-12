/**
 * Storage 9 reports the HTTP response on GaxiosError.status. A transport
 * error can carry a code without a response. It cannot establish that an
 * object is missing or that a create-only write hit a precondition.
 */
export function storageHttpStatus(error: unknown): number | undefined {
	return error !== null &&
		typeof error === "object" &&
		"status" in error &&
		typeof error.status === "number"
		? error.status
		: undefined;
}
