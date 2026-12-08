import "server-only";

import { z } from "zod";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { type BlueprintDoc, type Uuid, uuidSchema } from "@/lib/domain";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { resolveAuthorizedPreviewContext } from "./previewAuthorization";
import type { PreviewDevice } from "./previewDevice";
import { readKeptSearchResult } from "./searchResultReceipt";
import { type CompletedFormSearch, formSearchReads } from "./xpathInstances";

const referencesSchema = z
	.array(
		z.strictObject({
			menu: uuidSchema,
			submission: z.uuid(),
			resultReceipt: z.string().regex(/^[a-f0-9]{64}$/),
		}),
	)
	.max(64);

/** Read the answers and results of the Search the worker reached. Receipt
 * lookup checks the caller's session, worker, Search target and revision. */
export async function readSubmissionSearchFrames(args: {
	readonly doc: BlueprintDoc;
	readonly appId: string;
	readonly formUuid: Uuid;
	readonly moduleUuid: Uuid | undefined;
	readonly device: PreviewDevice;
	readonly personaUuid?: string;
	readonly references: unknown;
}): Promise<readonly CompletedFormSearch[]> {
	const invalid = () =>
		new CaptureSubmissionRejectedError(
			"The Search that supplied this form is no longer available. You can run Search again and reopen the form.",
		);
	const parsed = referencesSchema.safeParse(args.references);
	if (!parsed.success || args.moduleUuid === undefined) throw invalid();
	const needed = formSearchReads(args.doc, args.formUuid, args.moduleUuid);
	const requested = new Map(parsed.data.map((frame) => [frame.menu, frame]));
	if (
		requested.size !== parsed.data.length ||
		[...requested.keys()].some((menu) => !needed.has(menu))
	)
		throw invalid();
	const context = await resolveAuthorizedPreviewContext({
		appId: args.appId,
		personaUuid: args.personaUuid,
		device: args.device,
		required: "view",
	});
	if (context.kind !== "ready") throw invalid();
	const result: CompletedFormSearch[] = [];
	for (const [menu, read] of needed) {
		const request = requested.get(menu);
		if (!request) continue;
		const caseType = menuWithInheritedCaseSettings(args.doc, menu)?.caseType;
		if (!caseType) throw invalid();
		const snapshot = await readKeptSearchResult(
			{
				appId: args.appId,
				moduleUuid: menu,
				caseType,
				submission: request.submission,
			},
			context,
			request.resultReceipt,
		);
		if (
			!snapshot ||
			(read.readsAnswers && snapshot.formSearchAnswers === undefined)
		)
			throw invalid();
		result.push({
			menu,
			submission: request.submission,
			answers: snapshot.formSearchAnswers ?? [],
			...(read.readsResults && { results: snapshot }),
		});
	}
	return result;
}
