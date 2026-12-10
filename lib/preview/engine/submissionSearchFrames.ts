import "server-only";

import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { afterEmptySearchRegistrationFormOf } from "@/lib/domain/menuForms";
import { searchResultsDocument } from "../workerModule";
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

export const SEARCH_FRAME_UNAVAILABLE =
	"The Search that supplied this form is no longer available. You can run Search again and reopen the form.";

/** The Search ran again for the edited app, and its results no longer hold
 * the case the worker chose. */
export const SEARCH_CASE_NOT_IN_RESULTS =
	"The case you chose is no longer in this Search's results. You can choose a case from the results again.";

/** The Search ran again for the edited app and now finds cases, so the
 * registration it offered when it found none is offered no more. */
export const SEARCH_NOW_FINDS_CASES =
	"This Search now finds cases, so it no longer offers this form. You can choose a case from its results.";

/** Why a Search is no evidence for the form it supplied:
 * - `unavailable`: it ran on another version of the app, it is gone, or it
 *   is not the Search the form names. Reopening the form names it again, so
 *   the worker runs `menu`'s Search again instead.
 * - `case-not-in-results`: its results do not hold the case the form opened
 *   on, so the worker chooses again from them.
 * - `finds-cases`: the registration a menu offers after an empty Search,
 *   on a Search that found cases, so the worker chooses from its results. */
export type SearchFrameUnavailableReason =
	| "unavailable"
	| "case-not-in-results"
	| "finds-cases";

const REASON_MESSAGES: Record<SearchFrameUnavailableReason, string> = {
	unavailable: SEARCH_FRAME_UNAVAILABLE,
	"case-not-in-results": SEARCH_CASE_NOT_IN_RESULTS,
	"finds-cases": SEARCH_NOW_FINDS_CASES,
};

/** The Search a form stands on is no evidence for it, for `reason`. */
export class SearchFrameUnavailableError extends CaptureSubmissionRejectedError {
	readonly menu: Uuid;
	readonly reason: SearchFrameUnavailableReason;
	constructor(
		menu: Uuid,
		reason: SearchFrameUnavailableReason = "unavailable",
	) {
		super(REASON_MESSAGES[reason]);
		this.menu = menu;
		this.reason = reason;
	}
}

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
	const formMenu = args.moduleUuid;
	if (formMenu === undefined)
		throw new CaptureSubmissionRejectedError(SEARCH_FRAME_UNAVAILABLE);
	const invalid = (menu: Uuid = formMenu) =>
		new SearchFrameUnavailableError(menu);
	const parsed = formSearchFrameReferencesSchema.safeParse(args.references);
	if (!parsed.success) throw invalid();
	const needed = formOpeningSearches(args.doc, args.formUuid, formMenu);
	const requested = new Map(parsed.data.map((frame) => [frame.menu, frame]));
	if (
		requested.size !== parsed.data.length ||
		[...requested.keys()].some((menu) => !needed.has(menu))
	)
		throw invalid();
	// Reached only by a worker's form opening and submission, so the Android
	// Preview host's app-bound session reads it as those do.
	const context = await resolveAuthorizedPreviewContext({
		workerSession: true,
		appId: args.appId,
		personaUuid: args.personaUuid,
		device: args.device,
		required: "view",
	});
	if (context.kind !== "ready")
		throw new CaptureSubmissionRejectedError(SEARCH_FRAME_UNAVAILABLE);
	const result: CompletedFormSearch[] = [];
	for (const [menu, read] of needed) {
		const request = requested.get(menu);
		const offeredOnEmpty =
			menu === formMenu &&
			afterEmptySearchRegistrationFormOf(args.doc, menu) === args.formUuid;
		if (!request) {
			if (offeredOnEmpty) throw invalid(menu);
			continue;
		}
		/* The document the menu's Results list ran its Search on in this
		 * form's entry, and its case type there: a menu listing another
		 * menu's forms, or the parent list of such a menu's entry, runs it on
		 * its own (`workerModule.ts::searchResultsDocument`). */
		const listed = searchResultsDocument(args.doc, menu, formMenu);
		const caseType = listed.menu?.caseType;
		if (!caseType) throw invalid(menu);
		const snapshot = await readKeptSearchResult(
			{
				appId: args.appId,
				moduleUuid: menu,
				caseType,
				submission: request.submission,
				document: searchDocumentDigest(listed.doc),
			},
			context,
			request.resultReceipt,
		);
		if (
			!snapshot ||
			(read.readsAnswers && snapshot.formSearchAnswers === undefined)
		)
			throw invalid(menu);
		// Only a Search with no matches offers this registration. A genuine
		// receipt with matches is not evidence for that launch.
		if (offeredOnEmpty && snapshot.confirmedSelectionIds !== undefined)
			throw invalid(menu);
		if (offeredOnEmpty && snapshot.totalMatches !== 0)
			throw new SearchFrameUnavailableError(menu, "finds-cases");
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
				throw invalid(menu);
		} else if (selected?.length) {
			const matching = new Set(searchSnapshotSelectableIds(snapshot));
			if (selected.some((id) => !matching.has(id)))
				throw new SearchFrameUnavailableError(menu, "case-not-in-results");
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
