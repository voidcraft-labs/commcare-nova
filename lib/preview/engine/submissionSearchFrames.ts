import "server-only";

import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { afterEmptySearchRegistrationFormOf } from "@/lib/domain/menuForms";
import { formSearchFrameReferencesSchema } from "./formOpeningSnapshot";
import { resolveAuthorizedPreviewContext } from "./previewAuthorization";
import type { PreviewDevice } from "./previewDevice";
import {
	readKeptSearchResult,
	searchDocumentDigest,
} from "./searchResultReceipt";
import {
	type CompletedFormSearch,
	formOpeningSearches,
	searchSnapshotSelectableIds,
} from "./xpathInstances";

/** Read the answers and results of the Search the worker reached. Receipt
 * lookup checks the caller's session, worker, Search target and revision, and
 * the document `doc` is: a response kept while the app held other settings is
 * no evidence for this one. The registration a menu offers only after its
 * Search found nothing stands on that Search, named or not. */
export async function readSubmissionSearchFrames(args: {
	readonly doc: BlueprintDoc;
	readonly appId: string;
	readonly formUuid: Uuid;
	readonly moduleUuid: Uuid | undefined;
	readonly device: PreviewDevice;
	readonly personaUuid?: string;
	readonly references: unknown;
	readonly openedCases?: Readonly<Record<string, readonly string[]>>;
}): Promise<readonly CompletedFormSearch[]> {
	const invalid = () =>
		new CaptureSubmissionRejectedError(
			"The Search that supplied this form is no longer available. You can run Search again and reopen the form.",
		);
	const parsed = formSearchFrameReferencesSchema.safeParse(args.references);
	if (!parsed.success || args.moduleUuid === undefined) throw invalid();
	const needed = formOpeningSearches(args.doc, args.formUuid, args.moduleUuid);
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
	const ranOn = searchDocumentDigest(args.doc);
	const result: CompletedFormSearch[] = [];
	for (const [menu, read] of needed) {
		const request = requested.get(menu);
		const offeredOnEmpty =
			menu === args.moduleUuid &&
			afterEmptySearchRegistrationFormOf(args.doc, menu) === args.formUuid;
		if (!request) {
			if (offeredOnEmpty) throw invalid();
			continue;
		}
		const caseType = menuWithInheritedCaseSettings(args.doc, menu)?.caseType;
		if (!caseType) throw invalid();
		const snapshot = await readKeptSearchResult(
			{
				appId: args.appId,
				moduleUuid: menu,
				caseType,
				submission: request.submission,
				document: ranOn,
			},
			context,
			request.resultReceipt,
		);
		if (
			!snapshot ||
			(read.readsAnswers && snapshot.formSearchAnswers === undefined)
		)
			throw invalid();
		// Only a Search with no matches offers this registration. A genuine
		// receipt with matches is not evidence for that launch.
		if (
			offeredOnEmpty &&
			(snapshot.totalMatches !== 0 ||
				snapshot.confirmedSelectionIds !== undefined)
		)
			throw invalid();
		const selected = args.openedCases?.[menu];
		if (args.openedCases && snapshot.confirmedSelectionIds !== undefined) {
			// A replay confirmed exactly the cases the worker chose on the
			// list it replayed, so the form opens on those and no other.
			const confirmed = new Set(snapshot.confirmedSelectionIds);
			const opened = new Set(selected);
			if (
				selected?.length !== confirmed.size ||
				opened.size !== confirmed.size ||
				selected.some((id) => !confirmed.has(id))
			)
				throw invalid();
		} else if (selected?.length) {
			const matching = new Set(searchSnapshotSelectableIds(snapshot));
			if (selected.some((id) => !matching.has(id))) throw invalid();
		}
		result.push({
			menu,
			submission: request.submission,
			answers: snapshot.formSearchAnswers ?? [],
			...(read.readsResults && { results: snapshot }),
			...(snapshot.fromStart && { fromStart: true }),
		});
	}
	return result;
}
