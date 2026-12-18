/**
 * The search a form runs as it opens after a Register action's return chose
 * the case it registered, in Web Apps: one implementation for Preview's
 * running app (`FormEntryScreen.tsx`, `hooks/useSearchResultsSnapshot.ts`),
 * App Tests (`app-tests/submission.ts`, `app-tests/run.ts`) and the server
 * that keeps the search's response (`caseDataBinding.ts::
 * loadSearchResultsSnapshotAction` with `startingSearch`).
 *
 * The return frame lands the worker on the menu with the new case chosen,
 * and Web Apps clears every query's answers as it renders that screen
 * (`app.js`, `CloudcareUrl.onSubmit` before `renderResponse`). A form the
 * worker then opens replays the address without them, so Formplayer builds
 * the menu's Search screen afresh, answers it with nothing
 * (`MenuSessionRunnerService.answerQueryPrompts`) and runs it as the replay
 * passes it (`handleQueryScreen`, `replay`): every Search field holds its
 * starting value and every hidden field its value
 * (`RemoteQuerySessionManager.initUserAnswers`), and the form reads what
 * that search finds and those answers. On a menu whose query is its default
 * search (`default_search`, skip to results), the replay runs it as one
 * (`doQuery` with `isDefaultSearch`): no prompt's answer is sent
 * (`RemoteQuerySessionManager.getRawQueryParams(true)`), the hidden values
 * still read them, and a prompt's error stops nothing. The registration's
 * commit cleared the selections Formplayer held as confirmed
 * (`RestoreFactory.commit`), so it looks the chosen case up in what the run
 * finds, and a case the run lacks fails the step
 * (`EntityScreen.setSelectedEntity`). `proof/formplayer/test_search.py::
 * test_the_visit_after_empty_search_registration_reads_the_return_query`
 * and `proof/webapps/test_empty_search_registration.py` hold it.
 */

import type { BlueprintDoc, Uuid } from "@/lib/domain";
import {
	moduleSearchWorkflow,
	searchWorkflowRunsDefaultSearch,
} from "@/lib/domain/modules";
import type { Platform } from "@/lib/domain/platforms";
import type { PreviewSearchState } from "@/lib/session/types";
import type { PreviewDataRefusalReason } from "./engine/dataRefusal";
import type { FormSearchFrameReference } from "./engine/formOpeningSnapshot";
import { searchRequestLookupsCovered } from "./engine/lookupEvaluation";
import {
	type SearchInputValues,
	searchInputValuesToWire,
} from "./engine/runtimeBindings";
import type { SearchCsqlRuntimeWire } from "./engine/searchCsqlRuntime";
import {
	formOpeningSearches,
	formSearchReads,
	type LoadSearchResultsSnapshotResult,
	type SearchResultsSnapshot,
	searchSnapshotSelectableIds,
} from "./engine/xpathInstances";
import { previewPlatformRules } from "./platform";

/**
 * Whether a form opened past a registration's return runs the search of a
 * menu the return frame keyed to the registered case again from its
 * starting values: on the platform that runs a form's Search again as it
 * opens (`platform.ts::PreviewPlatformRules.formSearchRerun`, Web Apps),
 * where the form created that case and the frame goes on past the search to
 * choose it. A frame that ends on the
 * search (`listed` false) lists no row to go on from, and a form that
 * created nothing chose nothing.
 */
export function registrationReturnSearchesFromStart(args: {
	readonly platform: Platform;
	readonly created: boolean;
	readonly listed: boolean;
}): boolean {
	return (
		previewPlatformRules(args.platform).formSearchRerun &&
		args.created &&
		args.listed
	);
}

/** Whether the search a form runs past a registration's return is the
 *  menu's default search, which sends no prompt's answer and runs past a
 *  prompt's error. */
export function startingSearchIsDefaultSearch(
	module: Parameters<typeof moduleSearchWorkflow>[0] | undefined,
): boolean {
	return (
		module !== undefined &&
		searchWorkflowRunsDefaultSearch(moduleSearchWorkflow(module))
	);
}

/**
 * Whether the search a form ran past a registration's return found the
 * registered case among the cases a worker can choose. A run that lacks it
 * fails the step: Web Apps opens no form and shows "Could not select case"
 * (`proof/formplayer/test_search.py::
 * test_the_visit_after_registration_fails_where_the_starting_search_lacks_the_new_case`,
 * `proof/webapps/test_empty_search_registration.py`).
 */
export function searchFindsRegisteredCase(
	snapshot: SearchResultsSnapshot,
	caseId: string,
): boolean {
	return searchSnapshotSelectableIds(snapshot).includes(caseId);
}

export const REGISTERED_CASE_NOT_FOUND =
	"The new record isn't among the records this menu's search finds from its starting values, so Web Apps can't open the form on it. You can run Search again and choose the record from Results.";

/** The search a form runs after a registration's return, as the device
 *  works it out (`hooks/useRegistrationReturnSearch.ts`). */
export type RegistrationReturnSearch =
	/** No form here runs such a search. */
	| { readonly kind: "none" }
	/** The device's cases, the lookups or the worker are still loading. */
	| { readonly kind: "waiting" }
	/** The opening answers fail a check and there is no widget to edit. */
	| { readonly kind: "invalid-search"; readonly message: string }
	/** The Search screen reads data the worker's device lacks, so the
	 *  search the form runs stops as that screen does. */
	| { readonly kind: "refused"; readonly reason: PreviewDataRefusalReason }
	/** The device's cases this search reads didn't load. */
	| { readonly kind: "unavailable"; readonly retry: () => Promise<void> }
	/** A table needed to send the request didn't load. */
	| { readonly kind: "lookup-failed" }
	| {
			readonly kind: "ready";
			/** Every Search field's starting value and every hidden value. */
			readonly answers: SearchInputValues;
			readonly csqlRuntime: SearchCsqlRuntimeWire | undefined;
	  };

/** The search's request: its starting and hidden values, kept for the
 *  form's opening as a run of `menu` from its start, sent as the menu's
 *  default search where its query is one. */
export function startingSearchRequest(
	doc: Pick<BlueprintDoc, "modules">,
	menu: Uuid,
	run: Extract<RegistrationReturnSearch, { kind: "ready" }>,
) {
	return {
		inputValues: searchInputValuesToWire(run.answers),
		startingSearch: { menu },
		...(startingSearchIsDefaultSearch(doc.modules[menu]) && {
			defaultSearch: true as const,
		}),
		...(run.csqlRuntime && { csqlRuntime: run.csqlRuntime }),
	};
}

/** What the search's load leaves the form with: a run that lacks the
 *  registered case stops the form as Web Apps stops the step. */
export function startingSearchOutcome(
	loaded: LoadSearchResultsSnapshotResult,
	registeredCaseId: string,
): LoadSearchResultsSnapshotResult {
	return loaded.kind === "data" &&
		!searchFindsRegisteredCase(loaded.snapshot, registeredCaseId)
		? { kind: "invalid-search", message: REGISTERED_CASE_NOT_FOUND }
		: loaded;
}

type CompletedSearch = Extract<PreviewSearchState, { kind: "completed" }>;

/**
 * The one menu a form reads whose search a registration's return keyed in
 * Web Apps (`searchesFromStart`): the form runs it again from its starting
 * values. A form opened directly (a form link or an entry point) is rebuilt
 * without the return's search, so it runs none.
 */
export function registrationReturnMenu(args: {
	readonly doc: BlueprintDoc;
	readonly formUuid: Uuid;
	readonly moduleUuid: Uuid;
	readonly direct: boolean;
	readonly standingSearches: Readonly<
		Record<string, PreviewSearchState | undefined>
	>;
}): Uuid | undefined {
	if (args.direct) return undefined;
	return [
		...formSearchReads(args.doc, args.formUuid, args.moduleUuid).keys(),
	].find((menu) => {
		const search = args.standingSearches[menu];
		return search?.kind === "completed" && search.searchesFromStart === true;
	});
}

/** The searches a form's opening reads, by how each is read. */
export interface FormSearchFrames {
	/** Kept responses the form reads as they are. */
	readonly references: FormSearchFrameReference[];
	/** Searches history ran again past their list with other answers. */
	readonly replays: readonly { menu: Uuid; search: CompletedSearch }[];
	/** Searches a registration's return keyed, run again from their start. */
	readonly returns: readonly {
		menu: Uuid;
		search: CompletedSearch;
		run: Exclude<
			RegistrationReturnSearch,
			{ kind: "none" | "waiting" | "lookup-failed" }
		>;
	}[];
}

/**
 * The searches a form's opening stands on, or `null` while one is still
 * running or still being worked out, and `undefined` for a form that stands
 * on none. A failed load of a table needed for a new request can be
 * retried here, even when history passed the list that would offer retry.
 */
export function formSearchFrames(args: {
	readonly doc: BlueprintDoc;
	readonly formUuid: Uuid;
	readonly moduleUuid: Uuid;
	readonly direct: boolean;
	readonly standingSearches: Readonly<
		Record<string, PreviewSearchState | undefined>
	>;
	readonly returnMenu: Uuid | undefined;
	readonly startingRun: RegistrationReturnSearch;
	readonly lookupFailed?: boolean;
}): FormSearchFrames | "lookup-failed" | null | undefined {
	/* The registration a menu offers after an empty Search opens on that
	 * Search, read or not (`formOpeningSearches`). */
	const needed = formOpeningSearches(args.doc, args.formUuid, args.moduleUuid);
	if (needed.size === 0) return undefined;
	const references: FormSearchFrameReference[] = [];
	const replays: { menu: Uuid; search: CompletedSearch }[] = [];
	const returns: FormSearchFrames["returns"][number][] = [];
	const waitingForValues = (menu: Uuid): "lookup-failed" | null => {
		const config = args.doc.modules[menu]?.caseListConfig;
		return args.lookupFailed &&
			config &&
			!searchRequestLookupsCovered(config, undefined)
			? "lookup-failed"
			: null;
	};
	if (!args.direct)
		for (const menu of needed.keys()) {
			const search = args.standingSearches[menu];
			if (search?.kind === "running")
				return search.deviceValues ? null : waitingForValues(menu);
			if (search?.kind !== "completed") continue;
			if (search.searchesFromStart) {
				if (menu !== args.returnMenu) continue;
				const run = args.startingRun;
				if (run.kind === "none" || run.kind === "waiting") return null;
				if (run.kind === "lookup-failed") return "lookup-failed";
				returns.push({ menu, search, run });
			} else if (
				search.rerunPastList &&
				search.previousResultReceipt !== undefined
			) {
				if (!search.deviceValues) return waitingForValues(menu);
				replays.push({ menu, search });
			} else if (search.resultReceipt !== undefined) {
				references.push({
					menu,
					submission: search.submission,
					resultReceipt: search.resultReceipt,
				});
			}
		}
	return { references, replays, returns };
}
