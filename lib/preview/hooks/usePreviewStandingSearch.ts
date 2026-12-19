"use client";

import { useCallback, useMemo } from "react";
import type { BlueprintDoc } from "@/lib/domain";
import {
	previewSearchesOnEntry,
	type RecordedPreviewSearch,
} from "@/lib/routing/previewSearchHistory";
import {
	beginPreviewStandingSearch,
	readCurrentPreviewSearchContexts,
	readCurrentPreviewStandingSearches,
	recordPreviewStandingSearches,
	usePreviewSearchContexts,
	usePreviewStandingSearches,
} from "@/lib/routing/useClientPath";
import {
	usePreviewSearchState,
	usePreviewSessionId,
	useSetPreviewSearchState,
} from "@/lib/session/hooks";
import {
	useBuilderSession,
	useBuilderSessionApi,
} from "@/lib/session/provider";
import type {
	PreviewSearchAnswers,
	PreviewSearchState,
} from "@/lib/session/types";
import { searchInputInstanceValues } from "../engine/runtimeBindings";
import { previewStandingSearch } from "../searchStanding";

/** A module's search as the screen on show holds it: the session's context
 *  for the module, or the one the current history entry's record holds where
 *  the session has since replaced it (`previewSearchHistory.ts::previewSearchesOnEntry`),
 *  where that search stands on the entry (`searchStanding.ts`), and none
 *  where the worker has left it behind. */
export function usePreviewStandingSearchState(
	moduleUuid: string | undefined,
	formStep?: string,
): PreviewSearchState | undefined {
	const state = usePreviewSearchState(moduleUuid);
	const standing = usePreviewStandingSearches();
	const session = usePreviewSessionId();
	const contexts = usePreviewSearchContexts(session);
	return useMemo(() => {
		if (moduleUuid === undefined) return undefined;
		const held = previewSearchesOnEntry(
			state === undefined ? {} : { [moduleUuid]: state },
			standing,
			contexts,
		);
		const search = previewStandingSearch(held[moduleUuid], standing);
		// A new choice can render before arrival prunes the previous one.
		if (search?.kind === "action" || search?.kind === "manual")
			return search.formStep === formStep ? search : undefined;
		return formStep === undefined ? search : undefined;
	}, [contexts, formStep, moduleUuid, standing, state]);
}

/** Completed query data retained by this navigation entry. */
export function useCompletedStandingSearchAnswers(
	doc: BlueprintDoc,
	enabled = true,
): ReadonlyMap<RecordedPreviewSearch["moduleUuid"], PreviewSearchAnswers> {
	const session = usePreviewSessionId();
	const contexts = usePreviewSearchContexts(session);
	return useMemo(
		() =>
			new Map(
				(enabled ? Object.values(contexts) : []).flatMap(
					({ moduleUuid, state }) =>
						state.kind === "completed"
							? [
									[
										moduleUuid,
										Object.fromEntries(
											searchInputInstanceValues(
												doc.modules[moduleUuid]?.caseListConfig?.searchInputs ??
													[],
												new Map(Object.entries(state.answers)),
												{ opening: state.automatic },
											),
										),
									] as const,
								]
							: [],
				),
			),
		[contexts, doc, enabled],
	);
}

/** The full query history that an entry can inherit, including the
 * historical response restored by Back and Forward. */
export function usePreviewStandingSearchesForEntry() {
	const current = useBuilderSession((state) => state.previewSearchStates);
	const standing = usePreviewStandingSearches();
	const session = usePreviewSessionId();
	const contexts = usePreviewSearchContexts(session);
	return useMemo(() => {
		const held = previewSearchesOnEntry(current, standing, contexts);
		return Object.fromEntries(
			Object.entries(held).map(([module, search]) => [
				module,
				previewStandingSearch(search, standing),
			]),
		);
	}, [contexts, current, standing]);
}

/** Set or clear a module's search. A search begun here stands on the
 *  current history entry, named there with its context in the entry's
 *  record before the session holds it, so no render sees the search without its standing, and
 *  a change of its context is recorded there too. */
export function useSetPreviewStandingSearchState(
	formStep?: string,
): (moduleUuid: string, state: PreviewSearchState | undefined) => void {
	const set = useSetPreviewSearchState();
	const session = useBuilderSessionApi();
	return useCallback(
		(moduleUuid, next) => {
			const state =
				formStep && (next?.kind === "action" || next?.kind === "manual")
					? { ...next, formStep }
					: next;
			const { previewSearchStates, previewSessionId } = session.getState();
			const recorded = readCurrentPreviewStandingSearches();
			const held = previewSearchesOnEntry(
				previewSearchStates,
				new Set(recorded),
				readCurrentPreviewSearchContexts(previewSessionId),
			);
			const live = new Set(
				Object.entries(held)
					.filter(([uuid]) => uuid !== moduleUuid)
					.map(([, search]) =>
						search.kind === "not-searched" ? "" : search.submission,
					),
			);
			const remaining = recorded.filter((submission) => live.has(submission));
			if (state === undefined || state.kind === "not-searched") {
				// A choice rejected on this entry retires its Search here too.
				// Let the menu decide whether to open on prompts or Results.
				recordPreviewStandingSearches(remaining, previewSessionId);
			} else {
				/* After a submission's end on this entry, a search written here
				 * (a registration re-keying its menu's search to the new case,
				 * the same search or a new one) is the landing's to carry on. */
				beginPreviewStandingSearch(
					remaining,
					{ moduleUuid, state },
					previewSessionId,
				);
			}
			set(moduleUuid, state);
		},
		[formStep, session, set],
	);
}
