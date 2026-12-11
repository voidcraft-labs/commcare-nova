import "server-only";

import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { z } from "zod";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import type { SubmissionWireMutation } from "./caseDataBindingTypes";
import { formWorkerHistorySchema } from "./formWorkerHistory";

const decompress = promisify(gunzip);
/** The archive arrives inside one Server Action body, which Next caps at
 * 1 MB (`serverActions.bodySizeLimit`, unset in `next.config.ts`). A longer
 * string never came from Preview, so it is refused before any decoding. */
const MAX_ARCHIVE_CHARACTERS = 1024 * 1024;
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;

/** Rebuild the original receipt input. Plain history written by earlier
 * clients and compressed history written by current clients hash identically.
 * `submitFormAction` calls this only after it has authorized the caller for
 * the app, so a caller with no access never makes the server inflate or
 * parse anything. */
export async function unpackSubmissionWorkerHistory(
	mutation: SubmissionWireMutation,
	archive: string | undefined,
): Promise<SubmissionWireMutation> {
	if (archive === undefined) return mutation;
	try {
		if (
			typeof archive !== "string" ||
			archive.length > MAX_ARCHIVE_CHARACTERS ||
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
