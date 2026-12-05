"use client";

import { useMemo } from "react";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import type { ParentCaseSelection } from "@/lib/preview/engine/caseDataBindingTypes";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import { workerListDocument, workerListExcludedOwners } from "../workerModule";
import { useCases } from "./useCaseDataBinding";

/** Direct Preview opens the first case from the executing menu's list. */
export function usePreviewEntryAutoCases(args: {
	doc: BlueprintDoc;
	moduleUuid: Uuid;
	appId: string | undefined;
	enabled: boolean;
	parentCase: ParentCaseSelection | undefined;
	menuSelections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	requestScopeKey: string;
}) {
	const { doc, moduleUuid, enabled, menuSelections } = args;
	const blueprint = useMemo(
		() => (enabled ? workerListDocument(doc, moduleUuid) : undefined),
		[doc, enabled, moduleUuid],
	);
	const module = blueprint?.modules[moduleUuid];
	const chosenCaseIds = useMemo(
		() =>
			Object.fromEntries(
				Object.entries(menuSelections).flatMap(([uuid, selection]) => {
					const [selected] = selection.cases;
					return selected ? [[uuid, selected.caseId]] : [];
				}),
			),
		[menuSelections],
	);
	return useCases({
		appId: args.appId,
		caseType: module?.caseType,
		blueprint,
		caseListConfig: module?.caseListConfig,
		excludedOwnerIdsExpression: workerListExcludedOwners(
			module,
			undefined,
			false,
		),
		moduleUuid,
		parentCase: args.parentCase,
		chosenCaseIds,
		page: { offset: 0, limit: 1 },
		requestScopeKey: args.requestScopeKey,
	});
}
