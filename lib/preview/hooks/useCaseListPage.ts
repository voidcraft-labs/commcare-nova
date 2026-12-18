"use client";

import { useCallback, useMemo, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import type { CaseListConfig } from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression/types";
import { drawsPerCaseRowCheck } from "@/lib/domain/expression/vocabulary/caseRowDraws";
import type { Platform } from "@/lib/domain/platforms";
import { caseListSearch } from "../caseListPhase";
import { type CaseListSortChoice, LIST_ORDER } from "../caseListSortMenu";
import type { SearchInputValues } from "../engine/runtimeBindings";
import type { PreviewPlatformRules } from "../platform";
import { useRestoreScopeKey } from "./useRestoreScopeKey";

/** Keep real case populations bounded in both the SQL payload and the DOM. */
export const CASE_LIST_PAGE_SIZE = 50;

/** Remember the last list the worker saw while a refresh can temporarily
 * stop its read. The screen uses the same transition for Back and Search. */
export function useCaseListSearch(
	shown: boolean,
	step: Parameters<typeof caseListSearch>[0],
	run: Parameters<typeof caseListSearch>[1],
) {
	const [previous, setPrevious] = useState<{
		readonly shown: boolean;
		readonly search: SearchInputValues | undefined;
	}>({ shown, search: undefined });
	const search = caseListSearch(step, run, previous.search);
	if (previous.shown !== shown || previous.search !== search.forPlace)
		setPrevious({ shown, search: search.forPlace });
	return { ...search, previous };
}

interface ListScope {
	readonly scopeEpoch: number;
	readonly moduleUuid: string | undefined;
	readonly caseTypeName: string | undefined;
	readonly config: CaseListConfig | undefined;
	readonly placeExclusions: Expression | undefined;
	readonly replacementRevision: number;
}

function sameList(a: ListScope, b: ListScope) {
	return (
		a.scopeEpoch === b.scopeEpoch &&
		a.moduleUuid === b.moduleUuid &&
		a.caseTypeName === b.caseTypeName &&
		a.config === b.config &&
		a.placeExclusions === b.placeExclusions &&
		a.replacementRevision === b.replacementRevision
	);
}

/** A restore can change which cases the worker may choose without opening a
 * new list. Recheck the rows and retire selections on every restore change.
 * Android keeps the same draws for cases that still belong to this list,
 * including when the lookup manifest changes while reading a later page. */
export function useCaseListPage(
	args: ListScope & {
		readonly appId: string;
		readonly previewSessionId: string;
		readonly previewPersonaUuid: string | undefined;
		readonly standingSubmission: string;
		readonly listShown: boolean;
		readonly platform: Platform;
		readonly orderDraws: PreviewPlatformRules["orderDraws"];
		/** The effective list on the device. Browse and Results can differ. */
		readonly orderConfig: CaseListConfig | undefined;
		readonly search: SearchInputValues | undefined;
	},
) {
	const {
		scopeEpoch,
		moduleUuid,
		caseTypeName,
		config,
		placeExclusions,
		replacementRevision,
		search,
		platform,
		orderConfig,
	} = args;
	const list = useMemo(
		() => ({
			scopeEpoch,
			moduleUuid,
			caseTypeName,
			config,
			placeExclusions,
			replacementRevision,
		}),
		[
			scopeEpoch,
			moduleUuid,
			caseTypeName,
			config,
			placeExclusions,
			replacementRevision,
		],
	);
	// Resolve the page during render. A new Search must never send even
	// one request at the previous offset. Picking a sort keeps the page.
	const [page, setPage] = useState({ list, search, index: 0 });
	const pageIndex =
		sameList(page.list, list) && page.search === search ? page.index : 0;
	const selectPage = useCallback(
		(index: number) => setPage({ list, search, index: Math.max(0, index) }),
		[list, search],
	);
	// Whether another Search keeps the pick is the platform's decision
	// (caseListPlaceOnSearch), independent of a change to the list itself.
	const [sort, setSort] = useState({ list, platform, choice: LIST_ORDER });
	const sortChoice =
		sort.platform === platform && sameList(sort.list, list)
			? sort.choice
			: LIST_ORDER;
	const chooseSort = useCallback(
		(choice: CaseListSortChoice) => setSort({ list, platform, choice }),
		[list, platform],
	);
	const restoreScopeKey = useRestoreScopeKey(args.previewPersonaUuid);
	// A worker, platform, or Search settings change starts a Preview session.
	const listKey = JSON.stringify([
		args.appId,
		args.scopeEpoch,
		args.moduleUuid,
		args.previewSessionId,
		args.standingSubmission,
	]);
	const selectionScopeKey = `${listKey}\u0000${restoreScopeKey}`;
	const draws = useMemo(
		() =>
			orderConfig?.calculatedSorts?.some(({ expression }) =>
				drawsPerCaseRowCheck(expression),
			) === true,
		[orderConfig],
	);
	const scope =
		draws && args.listShown && args.orderDraws === "per-load"
			? listKey
			: undefined;
	const startLoad = () =>
		scope === undefined
			? undefined
			: { scope, orderConfig, search, replacementRevision, key: uuidv4() };
	const [load, setLoad] = useState(startLoad);
	if (
		load?.scope !== scope ||
		(load !== undefined &&
			(load.orderConfig !== orderConfig ||
				load.search !== search ||
				load.replacementRevision !== replacementRevision))
	)
		setLoad(startLoad);

	return {
		restoreScopeKey,
		selectionScopeKey,
		pageIndex,
		selectPage,
		sortChoice,
		chooseSort,
		draws,
		orderDrawLoad: load?.key,
		page: {
			offset: pageIndex * CASE_LIST_PAGE_SIZE,
			limit: CASE_LIST_PAGE_SIZE,
		},
	};
}
