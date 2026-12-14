/**
 * A standing Search after an edit to the app.
 *
 * A form opens on a kept Search response only for the document that Search
 * ran on (`engine/searchResultReceipt.ts::searchDocumentDigest`), which the
 * session holds beside the receipt (`PreviewSearchState`'s `resultDocument`
 * and `previousResultDocument`). Once the builder holds another document (an
 * edit of the author's own, or one another member saved, arriving over the
 * realtime channel), the Search the worker stands on is run again on the
 * server for that document with the answers and device values the worker
 * searched with (`engine/caseDataBinding.ts::keepStandingSearchAction`), as
 * Web Apps runs a session's query again on every request
 * (`platform.ts::PreviewPlatformRules.formSearchRerun`), and its response is
 * kept for the edited app. A form opens on what that run finds: the case the
 * worker chose where the results still hold it, and the registration offered
 * after an empty Search where the run still finds nothing.
 *
 * What a run cannot cover stays with Search again: answers that name a field
 * the edited Search no longer has, a menu whose forms no longer read its
 * Search, device values worked out from Search rows, filter values or worker
 * values the edit changed (the device works them out as it sends the
 * request, so they hold only for what they were worked out from), and a
 * Search the server refuses for the edited app.
 *
 * Android keeps the response its step got and never runs it again
 * (`formSearchRerun` is false there). A companion whose arguments read the
 * Search's results reads that kept response (`CaseListScreen`'s
 * `companionResults`), so after an edit it is told the Search ran on an
 * earlier app (`SEARCH_RAN_ON_EARLIER_APP`) and offered Search again. A
 * Details frame is never such a response: a load that kept only a frame
 * leaves the search without `resultReceipt` (`engine/searchPhase.ts`).
 */

import type { BlueprintDoc, SearchInputDef, Uuid } from "@/lib/domain";
import { moduleFormsReadSearch } from "@/lib/domain/modules";
import type { Location } from "@/lib/routing/types";
import type { StandingSearchRunAgain } from "@/lib/session/previewSearchState";
import type {
	PreviewParentCaseRequest,
	PreviewSearchAnswers,
	PreviewSearchDeviceValues,
	PreviewSearchState,
} from "@/lib/session/types";
import { SEARCH_RAN_ON_EARLIER_APP } from "./engine/formOpeningMessages";
import type { PreviewSearchSessionValues } from "./engine/identity";
import { searchDeviceValuesSource } from "./engine/searchCsqlRuntime";
import { readSearchAnswerKey } from "./engine/searchDraftKeys";
import { searchPromptKeys } from "./engine/searchRunState";

type CompletedSearch = Extract<PreviewSearchState, { kind: "completed" }>;

/** The menu whose entry the worker is on, which decides the document each
 *  standing Search ran on (`workerModule.ts::searchResultsDocument`): the
 *  menu that asked for a parent case while its list is on show, as that
 *  list names it (`CaseListScreen`'s `requestingModuleUuid`), else the menu
 *  of the screen on show. */
export function previewSearchRoute(
	location: Location,
	parentRequest: PreviewParentCaseRequest | undefined,
): Uuid | undefined {
	if (!("moduleUuid" in location)) return undefined;
	if (
		location.kind === "cases" &&
		parentRequest?.selectingModuleUuid === location.moduleUuid
	)
		return parentRequest.returnModuleUuids.at(-1) ?? location.moduleUuid;
	return location.moduleUuid;
}

/** The response a completed search's forms open on, and the document it was
 *  kept for: the one that served its list once history ran the query again
 *  past it, else its own. A search keyed to a registered case keeps none. */
function keptResponse(search: CompletedSearch):
	| {
			readonly response: StandingSearchRunAgain["response"];
			readonly document: string | undefined;
	  }
	| undefined {
	if (search.rerunPastList)
		return search.previousResultReceipt === undefined
			? undefined
			: { response: "listed", document: search.previousResultDocument };
	return search.resultReceipt === undefined
		? undefined
		: { response: "results", document: search.resultDocument };
}

/** How a standing search's kept response stands for the document the
 *  builder holds: kept for it, being run again for it, or unable to supply a
 *  form there, with what the worker is told. */
export type StandingSearchResponseStatus =
	| { readonly kind: "current" }
	| { readonly kind: "running-again" }
	| { readonly kind: "refused"; readonly message: string };

export function standingSearchResponseStatus(
	search: PreviewSearchState | undefined,
	document: string,
	runsAgain: boolean,
): StandingSearchResponseStatus {
	const kept = search?.kind === "completed" ? keptResponse(search) : undefined;
	if (search?.kind !== "completed" || kept === undefined)
		return { kind: "current" };
	if (kept.document === document) return { kind: "current" };
	if (search.runAgainRefused?.document === document)
		return { kind: "refused", message: search.runAgainRefused.message };
	if (!runsAgain)
		return { kind: "refused", message: SEARCH_RAN_ON_EARLIER_APP };
	return { kind: "running-again" };
}

/** The digests of the documents the standing Searches run on for one
 *  document the builder holds and one entry (`previewSearchRoute`), by menu
 *  (`hooks/useDocumentDigest.ts::useSearchDocumentDigests`). */
export interface SearchDocumentDigests {
	readonly doc: BlueprintDoc;
	readonly route: Uuid | undefined;
	readonly digests: Readonly<Record<string, string>>;
}

/** `previous` with the digests just worked out for `doc` and `route` added,
 *  by menu: every digest already worked out for the same document and entry
 *  stays, so a menu that comes to hold a response never takes the others
 *  out of the plan (`StandingSearchKeeper` would unmount their runs in
 *  flight and send them again). `previous` itself where nothing is new;
 *  only the new ones for another document or entry. */
export function withSearchDocumentDigests(
	previous: SearchDocumentDigests | undefined,
	doc: BlueprintDoc,
	route: Uuid | undefined,
	worked: readonly (readonly [string, string])[],
): SearchDocumentDigests {
	const kept =
		previous !== undefined && previous.doc === doc && previous.route === route
			? previous
			: undefined;
	if (
		kept !== undefined &&
		worked.every(([menu, digest]) => kept.digests[menu] === digest)
	)
		return kept;
	return {
		doc,
		route,
		digests: { ...kept?.digests, ...Object.fromEntries(worked) },
	};
}

/** One standing search to run again for the edited app, with what it ran
 *  with. */
export interface StandingSearchToRunAgain extends StandingSearchRunAgain {
	readonly moduleUuid: string;
	readonly deviceValues?: PreviewSearchDeviceValues;
	/** The menu's default search: its prompts' answers are not sent. */
	readonly automatic?: true;
}

/** Check the actual answer parts the edited prompt can still take. A
 * range replaced by a single field, or a disabled blank checkbox, would
 * otherwise lose the worker's filter while keeping the same name. */
function answersFitSearch(
	answers: PreviewSearchAnswers,
	inputs: readonly SearchInputDef[],
	automatic: boolean,
): boolean {
	const names = new Set(inputs.map(({ name }) => name));
	const keys = searchPromptKeys(inputs);
	// Only an automatic Search carries the address picker's starting value.
	if (automatic)
		for (const input of inputs)
			if (input.kind === "address") keys.add(input.name);
	return Object.keys(answers).every((key) =>
		keys.has(readSearchAnswerKey(key, names)),
	);
}

/**
 * The standing searches whose kept response was kept for a document other
 * than the one their menu's Search now runs on (`documentOf`, the digest of
 * `workerModule.ts::searchResultsDocument` for `doc` and the menu): each one
 * the edited app's Search can take (`run`), and each one it cannot
 * (`changed`: its menu no longer has a Search its forms read, its answers
 * name a field that Search no longer has, or its device values were worked
 * out from anything `doc` and the worker's `session` now give otherwise). A
 * search already refused for its document, or whose document is not worked
 * out yet, is in neither.
 */
export function standingSearchesToRunAgain(
	doc: BlueprintDoc,
	searches: Readonly<Record<string, PreviewSearchState | undefined>>,
	documentOf: (moduleUuid: string) => string | undefined,
	session: PreviewSearchSessionValues,
): {
	readonly run: readonly StandingSearchToRunAgain[];
	readonly changed: readonly StandingSearchToRunAgain[];
} {
	const run: StandingSearchToRunAgain[] = [];
	const changed: StandingSearchToRunAgain[] = [];
	for (const [moduleUuid, search] of Object.entries(searches)) {
		const document = documentOf(moduleUuid);
		if (
			document === undefined ||
			standingSearchResponseStatus(search, document, true).kind !==
				"running-again" ||
			search?.kind !== "completed"
		)
			continue;
		const kept = keptResponse(search);
		if (kept === undefined) continue;
		const listed = kept.response === "listed" ? search.listed : undefined;
		const answers =
			kept.response === "listed" ? listed?.answers : search.answers;
		const deviceValues =
			kept.response === "listed" ? listed?.deviceValues : search.deviceValues;
		const entry: StandingSearchToRunAgain = {
			moduleUuid,
			submission: search.submission,
			response: kept.response,
			answers: answers ?? {},
			...(deviceValues !== undefined && { deviceValues }),
			...(kept.response === "results" &&
				search.automatic && { automatic: true as const }),
		};
		const menu = doc.modules[moduleUuid];
		if (
			menu === undefined ||
			!moduleFormsReadSearch(menu) ||
			answers === undefined ||
			!answersFitSearch(
				answers,
				menu.caseListConfig?.searchInputs ?? [],
				entry.automatic === true,
			) ||
			(deviceValues !== undefined &&
				deviceValues.source !==
					searchDeviceValuesSource(doc, moduleUuid as Uuid, session))
		)
			changed.push(entry);
		else run.push(entry);
	}
	return { run, changed };
}
