/**
 * The order plan of the list Results shows, worked out from the whole
 * document in the doc store, over the live list the screen renders. The quick
 * filter reads it for the fields a row is matched by: a device's search
 * matches every field's text, hidden fields and carriers included
 * (commcare-core `util/EntitySortUtil.sortEntities`).
 *
 * The plan is a function of the whole document (the effective case-type
 * catalog it reads draws on forms too), so it is worked out on every document
 * change, and the host re-renders only when the plan itself changed.
 */

"use client";

import { useCallback } from "react";
import { useBlueprintDocEq } from "@/lib/doc/hooks/useBlueprintDoc";
import type {
	BlueprintDoc,
	CaseListConfig,
	CaseListOrderPlan,
} from "@/lib/domain";
import { deepEqual } from "@/lib/domain/deepEqual";
import { previewWorkerCaseListOrderPlan } from "@/lib/preview/engine/caseListOrder";

export function useCaseListOrderPlan(
	moduleUuid: string | undefined,
	config: CaseListConfig | undefined,
	target: "case" | "search" = "case",
): CaseListOrderPlan | undefined {
	const selector = useCallback(
		(doc: BlueprintDoc): CaseListOrderPlan | undefined => {
			const mod =
				moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
			if (mod === undefined || config === undefined) return undefined;
			const listed = mod.formsFromMenu
				? {
						...mod,
						caseType: doc.modules[mod.formsFromMenu.menuUuid]?.caseType,
					}
				: mod;
			return previewWorkerCaseListOrderPlan(listed, doc, config, target);
		},
		[moduleUuid, config, target],
	);
	return useBlueprintDocEq(selector, deepEqual);
}
