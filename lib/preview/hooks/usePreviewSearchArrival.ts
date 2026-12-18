"use client";

import { useLayoutEffect, useRef } from "react";
import { useBlueprintDocApi } from "@/lib/doc/hooks/useBlueprintDoc";
import type { Uuid } from "@/lib/doc/types";
import type { Location } from "@/lib/routing/types";
import {
	readBuilderHistoryMove,
	readCurrentPreviewSearchContexts,
	readCurrentPreviewStandingSearches,
	recordPreviewStandingSearches,
	usePreviewHeldMenu,
	usePreviewSearchContexts,
	usePreviewStandingSearches,
} from "@/lib/routing/useClientPath";
import {
	usePreviewCaseTarget,
	usePreviewPlatformRules,
	usePreviewSessionId,
} from "@/lib/session/hooks";
import { searchInputsGivenIn } from "@/lib/session/previewSearchState";
import { useBuilderSessionApi } from "@/lib/session/provider";
import { previewSearchArrival, previewSearchScreenOf } from "../searchStanding";

/**
 * Arriving on a running screen, by a step forward or by Back and Forward,
 * lets go of every search whose list is not on the path to it: the entry
 * keeps only the searches that still stand there (`searchStanding.ts`), so a
 * step forward from it carries no search the worker left behind, as Web
 * Apps' address carries none past a screen above its list. A search that
 * still stands there and that the session has since replaced (the menu's
 * default search run again after a submission or a crumb) is the module's
 * search again (`previewSearchHistory.ts::previewSearchesOnEntry`), as Web
 * Apps answers the query the address it returns to still holds, and on Web
 * Apps the search of the list on show runs with the answers the worker last
 * gave its query (`searchStanding.ts::previewSearchArrival`). `listShown` is
 * the module whose case list the shell shows for the location
 * (`usePreviewScreenForLocation`), the one screen that runs that query.
 */
export function usePreviewSearchArrival(
	mode: "edit" | "preview",
	loc: Location,
	listShown: Uuid | undefined,
): void {
	const doc = useBlueprintDocApi();
	const session = useBuilderSessionApi();
	const replay = usePreviewPlatformRules().searchReplay;
	// A form can advance to a different list without changing its address.
	const opening = usePreviewCaseTarget()?.opening;
	// The form menu and the list behind it can share both the URL and
	// every Search record. Watch which one is showing. A menu keeps the
	// chosen case while the list counts the replay only on its return.
	const sessionId = usePreviewSessionId();
	const held = usePreviewHeldMenu(sessionId);
	const visibleList = held?.moduleUuid === listShown ? undefined : listShown;
	const standingOnEntry = usePreviewStandingSearches();
	const contextsOnEntry = usePreviewSearchContexts(sessionId);
	/* The history move the last arrival ran at, with the list it showed: a
	 * run at the same move on the same screen is the entry's record rewritten
	 * in place, no arrival, while the list coming on show at that move (its
	 * menu's condition read only now) is the arrival on it. */
	const arrivedAtRef = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		if (mode !== "preview") return;
		void opening;
		void standingOnEntry;
		void contextsOnEntry;
		const state = session.getState();
		const docState = doc.getState().doc;
		const selections = state.previewMenuCaseSelections;
		const screen = previewSearchScreenOf(docState, loc, {
			menuSelections: selections,
			caseTarget: state.previewCaseTarget,
			registrationEntry: state.previewCaseListRegistrationEntry,
			parentCaseRequest: state.previewParentCaseRequest,
			listShown: visibleList,
		});
		if (screen === undefined) return;
		const arrivedAt = `${readBuilderHistoryMove()} ${screen.listShown ?? ""} ${screen.formStep ?? ""}`;
		const moved = arrivedAtRef.current !== arrivedAt;
		arrivedAtRef.current = arrivedAt;
		const arrival = previewSearchArrival({
			source: docState,
			screen,
			selections,
			states: state.previewSearchStates,
			standing: readCurrentPreviewStandingSearches(),
			contexts: readCurrentPreviewSearchContexts(state.previewSessionId),
			replay,
			moved,
			latest: searchInputsGivenIn(
				state.previewSearchInputs,
				state.previewSessionId,
			),
		});
		recordPreviewStandingSearches(arrival.standing, state.previewSessionId);
		for (const [moduleUuid, search] of Object.entries(arrival.searches))
			state.setPreviewSearchState(moduleUuid, search);
	}, [
		contextsOnEntry,
		doc,
		loc,
		mode,
		opening,
		replay,
		session,
		standingOnEntry,
		visibleList,
	]);
}
