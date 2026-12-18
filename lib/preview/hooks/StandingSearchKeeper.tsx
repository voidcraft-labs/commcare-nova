/**
 * Runs each standing Search again for the document the builder now holds
 * (`lib/preview/standingSearchRunAgain.ts`), whichever screen is showing.
 *
 * It sits beside `SearchDeviceValuesRecorder`, above every screen, so an edit
 * that arrives while the worker is on Results, in a form or anywhere between
 * (their own, or another member's over the realtime channel) has the Search
 * they stand on run again for the edited app, and a form opens on what that
 * run finds without asking them to search again. A run that settles after
 * the builder moved on to yet another document is dropped, and the next
 * document's run replaces it.
 */
"use client";

import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { BlueprintAuthoringLanguageContext } from "@/lib/doc/authoringLanguageContext";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { previewPlatformRules } from "@/lib/preview/platform";
import { useLocation } from "@/lib/routing/hooks";
import { previewSearchesOnEntry } from "@/lib/routing/previewSearchHistory";
import {
	readCurrentPreviewSearchContexts,
	readCurrentPreviewStandingSearches,
} from "@/lib/routing/useClientPath";
import {
	useAccessPhase,
	useAppId,
	useEditMode,
	usePreviewDevice,
	usePreviewMenuCaseSelections,
	usePreviewParentCaseRequest,
	usePreviewPersonaUuid,
	usePreviewSessionId,
} from "@/lib/session/hooks";
import {
	type StandingSearchRunAgain,
	searchRanAgain,
	searchRunAgainRefused,
} from "@/lib/session/previewSearchState";
import { useBuilderSessionApi } from "@/lib/session/provider";
import type { PreviewSearchState } from "@/lib/session/types";
import {
	type KeepStandingSearchResult,
	keepStandingSearchAction,
} from "../engine/caseDataBinding";
import { viewerTimeZone } from "../engine/caseDataBindingClient";
import type { ParentCaseSelection } from "../engine/caseDataBindingTypes";
import {
	SEARCH_RUN_AGAIN_FAILED,
	STANDING_SEARCH_CHANGED,
} from "../engine/formOpeningMessages";
import {
	awaitsPreviewIdentity,
	previewSessionValues,
} from "../engine/identity";
import { withNavigationWidth } from "../engine/previewDevice";
import { searchListParentCase } from "../menuProjection";
import { previewStandingSearch } from "../searchStanding";
import {
	previewSearchRoute,
	type StandingSearchToRunAgain,
	standingSearchesToRunAgain,
} from "../standingSearchRunAgain";
import { searchResultsDocument } from "../workerModule";
import { useSearchDocumentDigests } from "./useDocumentDigest";
import { usePreviewMenuSource } from "./usePreviewMenuSource";
import {
	usePreviewStandingSearchesForEntry,
	useSetPreviewStandingSearchState,
} from "./usePreviewStandingSearch";
import { useSelectedPreviewIdentity } from "./useSelectedPreviewIdentity";

/** What the worker is told where a run for the edited app did not keep a
 *  response. */
function refusalMessage(
	result: Exclude<KeepStandingSearchResult, { kind: "kept" }>,
): string {
	if (result.kind === "invalid-search") return STANDING_SEARCH_CHANGED;
	// A time zone the server cannot read: the message says what to change.
	if (result.kind === "error" && result.timeZone !== undefined)
		return result.message;
	return SEARCH_RUN_AGAIN_FAILED;
}

export function StandingSearchKeeper() {
	const menuSource = usePreviewMenuSource();
	const { doc } = menuSource;
	const searches = usePreviewStandingSearchesForEntry();
	const device = usePreviewDevice();
	const runsAgain = previewPlatformRules(device.platform).formSearchRerun;
	const accessPhase = useAccessPhase();
	const appId = useAppId();
	const persona = usePreviewPersonaUuid();
	const selections = usePreviewMenuCaseSelections();
	const session = useBuilderSessionApi();
	const setStanding = useSetPreviewStandingSearchState();
	/* Runs wait for the running app to be on show: an author editing the
	 * app runs nothing until they preview it again. Only a completed search
	 * keeps a response a form opens on. */
	const previewing = useEditMode() === "preview";
	const holding = Object.entries(searches).flatMap(([menu, search]) =>
		search?.kind === "completed" &&
		(search.resultReceipt !== undefined ||
			search.previousResultReceipt !== undefined)
			? [menu as Uuid]
			: [],
	);
	/* Each menu's Search runs on a document of its own for the entry the
	 * worker is on (`workerModule.ts::searchResultsDocument`), which its
	 * kept response names. */
	const location = useLocation();
	const parentRequest = usePreviewParentCaseRequest();
	const route = previewSearchRoute(location, parentRequest);
	const documents = useSearchDocumentDigests(
		previewing && holding.length > 0 && runsAgain ? doc : undefined,
		holding,
		route,
	);
	/* The worker's values the search's device values read, as the recorder
	 * reads them (`useSubmittedSearchDeviceValues`): nothing is planned until
	 * the worker has arrived. */
	const identity = useSelectedPreviewIdentity();
	const workerSession = useMemo(
		() => previewSessionValues(identity, device),
		[identity, device],
	);
	const plan = useMemo(
		() =>
			documents === undefined || awaitsPreviewIdentity(workerSession)
				? undefined
				: standingSearchesToRunAgain(
						doc,
						searches,
						(menu) => documents[menu],
						workerSession,
					),
		[doc, documents, searches, workerSession],
	);
	/* Each result is written onto the search as it stands when the result
	 * arrives, read then rather than captured, so a run that settles after
	 * the worker searched again changes nothing. */
	const apply = useCallback(
		(
			moduleUuid: string,
			reduce: (
				search: PreviewSearchState | undefined,
			) => PreviewSearchState | undefined,
		) => {
			const state = session.getState();
			const standing = new Set(readCurrentPreviewStandingSearches());
			const held = previewSearchesOnEntry(
				state.previewSearchStates,
				standing,
				readCurrentPreviewSearchContexts(state.previewSessionId),
			);
			const current = previewStandingSearch(held[moduleUuid], standing);
			const next = reduce(current);
			if (next !== current && next !== undefined) setStanding(moduleUuid, next);
		},
		[session, setStanding],
	);
	const changed = plan?.changed;
	useEffect(() => {
		if (documents === undefined || !changed) return;
		for (const run of changed) {
			const document = documents[run.moduleUuid];
			if (document === undefined) continue;
			apply(run.moduleUuid, (search) =>
				searchRunAgainRefused(search, run, document, STANDING_SEARCH_CHANGED),
			);
		}
	}, [apply, changed, documents]);
	if (
		plan === undefined ||
		documents === undefined ||
		appId === undefined ||
		accessPhase !== "authorized"
	)
		return null;
	return (
		<>
			{plan.run.flatMap((run) => {
				/* The plan holds only searches whose document is worked out. */
				const document = documents[run.moduleUuid];
				if (document === undefined) return [];
				return [
					<StandingSearchRunAgainJob
						key={JSON.stringify([
							run.moduleUuid,
							run.submission,
							run.response,
							document,
						])}
						run={run}
						doc={doc}
						route={route}
						document={document}
						appId={appId}
						persona={persona}
						parentCase={searchListParentCase(
							menuSource,
							run.moduleUuid as Uuid,
							selections,
							route,
						)}
						onSettled={apply}
					/>,
				];
			})}
		</>
	);
}

function StandingSearchRunAgainJob({
	run,
	doc,
	route,
	document,
	appId,
	persona,
	parentCase,
	onSettled,
}: {
	readonly run: StandingSearchToRunAgain;
	readonly doc: BlueprintDoc;
	readonly route: Uuid | undefined;
	readonly document: string;
	readonly appId: string;
	readonly persona: string | undefined;
	readonly parentCase: ParentCaseSelection | undefined;
	readonly onSettled: (
		moduleUuid: string,
		reduce: (
			search: PreviewSearchState | undefined,
		) => PreviewSearchState | undefined,
	) => void;
}) {
	const device = usePreviewDevice();
	const language = useContext(BlueprintAuthoringLanguageContext);
	/* The Preview run a Details frame kept beside the new response belongs
	 * to, as the Results list keeps one. */
	const previewRun = usePreviewSessionId();
	/* One job per search, response and document (its key): it runs once,
	 * with the inputs it mounted with. */
	const [request] = useState(() => {
		/* The document the menu's Results list ran its Search on: a menu
		 * listing another menu's forms reads that menu's case type there. */
		const listed = searchResultsDocument(doc, run.moduleUuid as Uuid, route);
		const menu = listed.menu;
		return menu?.caseType === undefined
			? undefined
			: {
					appId,
					caseType: menu.caseType,
					moduleUuid: run.moduleUuid,
					blueprint: toRscSerializableDoc(listed.doc),
					caseListConfig: menu.caseListConfig,
					excludedOwnerIdsExpression: menu.caseSearchConfig?.excludedOwnerIds,
					inputValues: { ...run.answers },
					...(run.deviceValues?.value !== undefined && {
						csqlRuntime: run.deviceValues.value,
					}),
					...(run.automatic && { defaultSearch: true }),
					...(parentCase !== undefined && { parentCase }),
					searchSubmission: run.submission,
					language: language ?? undefined,
					previewRun,
					viewerTimeZone: viewerTimeZone(),
					...(persona !== undefined && { personaUuid: persona }),
					device: withNavigationWidth(device),
				};
	});
	const [ran] = useState<StandingSearchRunAgain>(() => ({
		submission: run.submission,
		response: run.response,
		answers: run.answers,
	}));
	const moduleUuid = run.moduleUuid;
	useEffect(() => {
		if (request === undefined) return;
		let live = true;
		const refuse = (message: string) =>
			onSettled(moduleUuid, (search) =>
				searchRunAgainRefused(search, ran, document, message),
			);
		keepStandingSearchAction(request).then(
			(result) => {
				if (!live) return;
				if (result.kind !== "kept") {
					refuse(refusalMessage(result));
					return;
				}
				onSettled(moduleUuid, (search) =>
					searchRanAgain(search, ran, {
						document: result.resultDocument,
						resultReceipt: result.resultReceipt,
						matchCount: result.matchCount,
						...(result.resultDetailReceipt !== undefined && {
							resultDetailReceipt: result.resultDetailReceipt,
						}),
					}),
				);
			},
			() => {
				if (live) refuse(SEARCH_RUN_AGAIN_FAILED);
			},
		);
		return () => {
			live = false;
		};
	}, [document, moduleUuid, onSettled, ran, request]);
	return null;
}
