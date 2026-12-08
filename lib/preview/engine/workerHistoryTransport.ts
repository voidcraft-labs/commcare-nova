import type { SubmissionWireMutation } from "./caseDataBindingTypes";

/** Unlike the final answers, the chronological inputs can contain many
 * copies of the same form paths. Carry that history as binary gzip. */
export async function packSubmissionWorkerHistory<
	Mutation extends SubmissionWireMutation,
>(mutation: Mutation): Promise<{ mutation: Mutation; historyData?: FormData }> {
	const history = mutation.operationAnswers?.workerHistory;
	if (!history || !mutation.operationAnswers) return { mutation };
	const { workerHistory: _, ...operationAnswers } = mutation.operationAnswers;
	const stream = new Blob([JSON.stringify(history)])
		.stream()
		.pipeThrough(new CompressionStream("gzip"));
	const historyData = new FormData();
	historyData.set("history", await new Response(stream).blob());
	return { mutation: { ...mutation, operationAnswers }, historyData };
}
