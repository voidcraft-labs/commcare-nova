"use client";

import { useMemo, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import type { CaseListConfig } from "@/lib/domain";
import { drawsPerCaseRowCheck } from "@/lib/domain/expression/vocabulary/caseRowDraws";
import type { SearchInputValues } from "../engine/runtimeBindings";
import type { PreviewPlatformRules } from "../platform";
import { useRestoreScopeKey } from "./useRestoreScopeKey";

/** Keep real case populations bounded in both the SQL payload and the DOM. */
export const CASE_LIST_PAGE_SIZE = 50;

/** A restore can change which cases the worker may choose without opening a
 * new list. Recheck the rows and retire selections on every restore change.
 * Android keeps the same draws for cases that still belong to this list,
 * including when the lookup manifest changes while reading a later page. */
export function useCaseListPage(args: {
	readonly appId: string;
	readonly scopeEpoch: number;
	readonly moduleUuid: string | undefined;
	readonly previewSessionId: string;
	readonly previewPersonaUuid: string | undefined;
	readonly standingSubmission: string;
	readonly listShown: boolean;
	readonly orderDraws: PreviewPlatformRules["orderDraws"];
	readonly config: CaseListConfig | undefined;
	readonly search: SearchInputValues | undefined;
	readonly replacementRevision: number;
	readonly pageIndex: number;
}) {
	const { config, search, replacementRevision } = args;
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
			config?.calculatedSorts?.some(({ expression }) =>
				drawsPerCaseRowCheck(expression),
			) === true,
		[config],
	);
	const scope =
		draws && args.listShown && args.orderDraws === "per-load"
			? listKey
			: undefined;
	const startLoad = () =>
		scope === undefined
			? undefined
			: { scope, config, search, replacementRevision, key: uuidv4() };
	const [load, setLoad] = useState(startLoad);
	if (
		load?.scope !== scope ||
		(load !== undefined &&
			(load.config !== config ||
				load.search !== search ||
				load.replacementRevision !== replacementRevision))
	)
		setLoad(startLoad);

	return {
		restoreScopeKey,
		selectionScopeKey,
		draws,
		orderDrawLoad: load?.key,
		page: {
			offset: args.pageIndex * CASE_LIST_PAGE_SIZE,
			limit: CASE_LIST_PAGE_SIZE,
		},
	};
}
