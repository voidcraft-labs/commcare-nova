import "server-only";

import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { z } from "zod";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import type { SubmissionWireMutation } from "./caseDataBindingTypes";
import { formWorkerHistorySchema } from "./formWorkerHistory";

const decompress = promisify(gunzip);
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;

/** Rebuild the original receipt input. Plain history written by earlier
 * clients and compressed history written by current clients hash identically. */
export async function unpackSubmissionWorkerHistory(
	mutation: SubmissionWireMutation,
	archive: string | undefined,
): Promise<SubmissionWireMutation> {
	if (archive === undefined) return mutation;
	try {
		if (
			!mutation.operationAnswers ||
			mutation.operationAnswers.workerHistory !== undefined
		)
			throw new Error("Malformed form history carrier.");
		const decoded = await decompress(
			Buffer.from(z.base64().parse(archive), "base64"),
			{
				maxOutputLength: MAX_HISTORY_BYTES,
			},
		);
		return {
			...mutation,
			operationAnswers: {
				...mutation.operationAnswers,
				workerHistory: formWorkerHistorySchema.parse(
					JSON.parse(decoded.toString("utf8")),
				),
			},
		};
	} catch {
		throw new CaptureSubmissionRejectedError(
			"We couldn't read the form’s earlier answers. You can reopen the form and try again.",
		);
	}
}
