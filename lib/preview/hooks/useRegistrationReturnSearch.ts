/**
 * The search a form runs as it opens after a Register action's return chose
 * the case it registered, in Web Apps.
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
 * that search finds and those answers. `proof/formplayer/test_search.py::
 * test_the_visit_after_empty_search_registration_reads_the_return_query`
 * and `proof/webapps/test_empty_search_registration.py` hold it.
 *
 * So this works out what the Search screen holds as it opens, as Preview's
 * Search screen does (`searchRunState.ts::openSearchRunState`), and the
 * values the device works out as it sends that search
 * (`useSubmittedSearchDeviceValues`), once the device's cases, the lookups
 * and the worker are there.
 */
"use client";

import { useMemo } from "react";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import {
	type PreviewDataRefusalReason,
	readPreviewScreen,
} from "@/lib/preview/engine/dataRefusal";
import { previewSessionValues } from "@/lib/preview/engine/identity";
import { withNavigationWidth } from "@/lib/preview/engine/previewDevice";
import type { SearchInputValues } from "@/lib/preview/engine/runtimeBindings";
import type { SearchCsqlRuntimeWire } from "@/lib/preview/engine/searchCsqlRuntime";
import { moduleSearchReadsCaseDatabase } from "@/lib/preview/engine/searchCsqlRuntime";
import {
	openSearchRunState,
	withHiddenValues,
} from "@/lib/preview/engine/searchRunState";
import { usePreviewLookupStatus } from "@/lib/preview/engine/useLookupPreviewData";
import {
	useDeviceCaseDatabaseLoad,
	useNavigationDeviceCases,
} from "@/lib/preview/engine/useNavigationDeviceCases";
import {
	type SearchResultsSnapshot,
	searchSnapshotSelectableIds,
} from "@/lib/preview/engine/xpathInstances";
import { usePreviewDevice } from "@/lib/session/hooks";
import {
	searchWorld,
	useCaseListStepSession,
	useSubmittedSearchDeviceValues,
} from "./useSearchCsqlRuntime";
import { useSelectedPreviewIdentity } from "./useSelectedPreviewIdentity";

/**
 * Whether the search a form ran past a registration's return found the
 * registered case. The registration's commit cleared the selections
 * Formplayer held as confirmed (`RestoreFactory.commit`), so it looks the
 * chosen case up in what the new run finds, and a case the run lacks fails
 * the step (`EntityScreen.setSelectedEntity`): Web Apps opens no form and
 * shows "Could not select case" (`proof/formplayer/test_search.py::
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

export type RegistrationReturnSearch =
	/** No form here runs such a search. */
	| { readonly kind: "none" }
	/** The device's cases, the lookups or the worker are still loading. */
	| { readonly kind: "waiting" }
	/** The Search screen reads data the worker's device lacks, so the
	 *  search the form runs stops as that screen does. */
	| { readonly kind: "refused"; readonly reason: PreviewDataRefusalReason }
	/** The device's cases this search reads didn't load. */
	| { readonly kind: "unavailable"; readonly retry: () => Promise<void> }
	| {
			readonly kind: "ready";
			readonly answers: SearchInputValues;
			readonly csqlRuntime: SearchCsqlRuntimeWire | undefined;
	  };

/**
 * The search a form of `moduleUuid` runs after a registration's return:
 * `submission` is the module's search, whose return it follows, and
 * undefined where no form here runs one.
 */
export function useRegistrationReturnSearch(args: {
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid | undefined;
	readonly submission: string | undefined;
}): RegistrationReturnSearch {
	const { doc, submission } = args;
	const moduleUuid = submission === undefined ? undefined : args.moduleUuid;
	const module = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	const identity = useSelectedPreviewIdentity();
	const device = usePreviewDevice();
	const lookup = usePreviewLookupStatus();
	const deviceCases = useNavigationDeviceCases(doc.caseTypes ?? undefined);
	const deviceCasesLoad = useDeviceCaseDatabaseLoad();
	const step = useCaseListStepSession(doc, moduleUuid);
	const session = useMemo(
		() => previewSessionValues(identity, withNavigationWidth(device)),
		[identity, device],
	);
	const world =
		module === undefined
			? "waiting"
			: searchWorld({
					session,
					readsCaseDatabase: moduleSearchReadsCaseDatabase(module),
					deviceCases: deviceCases.snapshot,
					deviceCasesLoad: deviceCasesLoad.status,
					lookup,
				});
	const opened = useMemo(() => {
		if (moduleUuid === undefined || module === undefined || world !== "ready")
			return undefined;
		return readPreviewScreen(() => {
			const state = openSearchRunState(
				moduleUuid,
				module.caseListConfig?.searchInputs ?? [],
				session,
				{
					doc,
					moduleUuid,
					...(lookup.kind === "data" && { lookup: lookup.data }),
					sessionData: step.data,
					caseDatabase: deviceCases.snapshot,
				},
			);
			return withHiddenValues(state.defaults, state.resolveHidden());
		});
	}, [
		doc,
		moduleUuid,
		module,
		world,
		session,
		lookup,
		step.data,
		deviceCases.snapshot,
	]);
	const deviceValues = useSubmittedSearchDeviceValues({
		doc,
		moduleUuid,
		submission:
			submission !== undefined && opened?.kind === "read"
				? { key: `${submission}\u0000starting`, answers: opened.value }
				: undefined,
		sessionData: step.data,
	});
	const valuesKind = deviceValues.kind;
	const csqlRuntime =
		deviceValues.kind === "ready" ? deviceValues.value : undefined;
	const retry = deviceCasesLoad.retry;
	/* One value per state, so a reader keyed by it reads again only when
	 * the search it runs changes. */
	return useMemo((): RegistrationReturnSearch => {
		if (submission === undefined) return { kind: "none" };
		if (world === "failed") return { kind: "unavailable", retry };
		if (opened === undefined) return { kind: "waiting" };
		if (opened.kind === "refused")
			return { kind: "refused", reason: opened.refusal.reason };
		if (valuesKind === "unavailable") return { kind: "unavailable", retry };
		if (valuesKind !== "ready") return { kind: "waiting" };
		return { kind: "ready", answers: opened.value, csqlRuntime };
	}, [submission, world, opened, valuesKind, csqlRuntime, retry]);
}
