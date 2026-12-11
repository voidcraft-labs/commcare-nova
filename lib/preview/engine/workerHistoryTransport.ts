import type { SubmissionWireMutation } from "./caseDataBindingTypes";

/** Unlike the final answers, the chronological inputs can contain many
 * copies of the same form paths. Carry that history as binary gzip. */
export async function packSubmissionWorkerHistory<
	Mutation extends SubmissionWireMutation,
>(mutation: Mutation): Promise<{ mutation: Mutation; historyData?: string }> {
	const history = mutation.operationAnswers?.workerHistory;
	if (!history || !mutation.operationAnswers) return { mutation };
	const { workerHistory: _, ...operationAnswers } = mutation.operationAnswers;
	const stream = new Blob([JSON.stringify(history)])
		.stream()
		.pipeThrough(new CompressionStream("gzip"));
	// The submission action's ingress accepts the ordinary JSON carrier.
	const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
	const chars = [];
	for (let offset = 0; offset < bytes.length; offset += 8192)
		chars.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
	const historyData = btoa(chars.join(""));
	return { mutation: { ...mutation, operationAnswers }, historyData };
}
