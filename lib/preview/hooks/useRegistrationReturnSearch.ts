/**
 * The search a form runs as it opens after a Register action's return chose
 * the case it registered, in Web Apps (`lib/preview/registrationReturnSearch.ts`
 * holds what Web Apps does and the rest of the implementation).
 *
 * This works out what the Search screen holds as it opens, as Preview's
 * Search screen does (`searchRunState.ts::openSearchRunState`), and the
 * values the device works out as it sends that search
 * (`useSubmittedSearchDeviceValues`), once the device's cases, the lookups
 * and the worker are there.
 */
"use client";

import { useMemo } from "react";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { readPreviewScreen } from "@/lib/preview/engine/dataRefusal";
import { previewSessionValues } from "@/lib/preview/engine/identity";
import { withNavigationWidth } from "@/lib/preview/engine/previewDevice";
import { moduleSearchReadsCaseDatabase } from "@/lib/preview/engine/searchCsqlRuntime";
import { searchConstraintsReadRestoredCases } from "@/lib/preview/engine/searchExpressionEvaluation";
import {
	openSearchRunState,
	withHiddenValues,
} from "@/lib/preview/engine/searchRunState";
import { usePreviewLookupStatus } from "@/lib/preview/engine/useLookupPreviewData";
import {
	useDeviceCaseDatabaseLoad,
	useNavigationDeviceCases,
} from "@/lib/preview/engine/useNavigationDeviceCases";
import type { RegistrationReturnSearch } from "@/lib/preview/registrationReturnSearch";
import { usePreviewDevice } from "@/lib/session/hooks";
import {
	searchWorld,
	useCaseListStepSession,
	useSubmittedSearchDeviceValues,
} from "./useSearchCsqlRuntime";
import { useLinkedSearchOpening } from "./useSearchOpeningCheck";
import { useSelectedPreviewIdentity } from "./useSelectedPreviewIdentity";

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
					readsCaseDatabase:
						moduleSearchReadsCaseDatabase(module) ||
						searchConstraintsReadRestoredCases(
							module.caseListConfig?.searchInputs ?? [],
						),
					deviceCases: deviceCases.snapshot,
					deviceCasesLoad: deviceCasesLoad.status,
					lookup,
				});
	const initial = useMemo(() => {
		if (moduleUuid === undefined || module === undefined || world !== "ready")
			return undefined;
		return readPreviewScreen(() =>
			openSearchRunState(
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
			),
		);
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
	const ready = useLinkedSearchOpening(
		moduleUuid,
		initial,
		initial?.kind === "read" ? initial.value.checkOpening : undefined,
	);
	const opened = useMemo(() => {
		if (ready?.kind !== "read") return ready;
		const state = ready.value;
		return readPreviewScreen(() =>
			withHiddenValues(state.defaults, state.resolveHidden()),
		);
	}, [ready]);
	const deviceValues = useSubmittedSearchDeviceValues({
		doc,
		moduleUuid,
		submission:
			submission !== undefined && opened?.kind === "read"
				? {
						key: `${submission}\u0000starting`,
						answers: opened.value,
						openingSearch: true,
					}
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
		if (valuesKind === "lookup-failed") return { kind: "lookup-failed" };
		if (valuesKind !== "ready") return { kind: "waiting" };
		return { kind: "ready", answers: opened.value, csqlRuntime };
	}, [submission, world, opened, valuesKind, csqlRuntime, retry]);
}
