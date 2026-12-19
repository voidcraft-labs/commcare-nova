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
import type { BlueprintDoc, LanguageTag, Uuid } from "@/lib/domain";
import { readPreviewScreen } from "@/lib/preview/engine/dataRefusal";
import { previewSessionValues } from "@/lib/preview/engine/identity";
import { withNavigationWidth } from "@/lib/preview/engine/previewDevice";
import type { SearchInputValues } from "@/lib/preview/engine/runtimeBindings";
import {
	moduleSearchReadsCaseDatabase,
	pendingSearchPromptData,
} from "@/lib/preview/engine/searchCsqlRuntime";
import { searchConstraintsReadRestoredCases } from "@/lib/preview/engine/searchExpressionEvaluation";
import { beginSearchInputSubmission } from "@/lib/preview/engine/searchInputValidation";
import {
	initializeSearchRunState,
	openSearchRunState,
	searchScreenOpeningCovered,
	withHiddenValues,
} from "@/lib/preview/engine/searchRunState";
import { usePreviewLookupStatus } from "@/lib/preview/engine/useLookupPreviewData";
import {
	useDeviceCaseDatabaseLoad,
	useNavigationDeviceCases,
} from "@/lib/preview/engine/useNavigationDeviceCases";
import { previewPlatformRules } from "@/lib/preview/platform";
import {
	type RegistrationReturnSearch,
	startingSearchIsDefaultSearch,
} from "@/lib/preview/registrationReturnSearch";
import { runtimeMessage } from "@/lib/preview/runtimeMessages";
import { projectWorkerModule } from "@/lib/preview/workerModule";
import { usePreviewDevice } from "@/lib/session/hooks";
import { useCompletedStandingSearchAnswers } from "./usePreviewStandingSearch";
import {
	searchWorld,
	useCaseListStepSession,
	useSubmittedSearchDeviceValues,
} from "./useSearchCsqlRuntime";
import {
	type OpeningCheck,
	useLinkedSearchOpening,
} from "./useSearchOpeningCheck";
import { useSelectedPreviewIdentity } from "./useSelectedPreviewIdentity";

interface RegistrationOpening {
	readonly answers: SearchInputValues;
	readonly checkOpening?: OpeningCheck<RegistrationOpening>;
	readonly error?: string;
}

/**
 * The search a form of `moduleUuid` runs after a registration's return:
 * `submission` is the module's search, whose return it follows, and
 * undefined where no form here runs one.
 */
export function useRegistrationReturnSearch(args: {
	readonly doc: BlueprintDoc;
	readonly language: LanguageTag;
	readonly profileUuid?: Uuid;
	readonly moduleUuid: Uuid | undefined;
	readonly submission: string | undefined;
}): RegistrationReturnSearch {
	const { doc, submission, language, profileUuid } = args;
	const earlierSearchAnswers = useCompletedStandingSearchAnswers(
		doc,
		submission !== undefined,
	);
	const moduleUuid = submission === undefined ? undefined : args.moduleUuid;
	const module = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	// Only the wording of an opening check follows the worker's language.
	// Keep the request and its identity on the original document.
	const promptConfig = useMemo(() => {
		if (!moduleUuid || !module?.caseListConfig?.searchInputs.length)
			return module?.caseListConfig;
		return (
			projectWorkerModule(doc, language, moduleUuid, profileUuid)
				?.caseListConfig ?? module.caseListConfig
		);
	}, [doc, language, moduleUuid, module, profileUuid]);
	const identity = useSelectedPreviewIdentity();
	const device = usePreviewDevice();
	const lookup = usePreviewLookupStatus();
	const lookupData = lookup.kind === "data" ? lookup.data : undefined;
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
					missingRequestLookup:
						lookup.kind === "error" &&
						(!searchScreenOpeningCovered(
							module.caseListConfig?.searchInputs ?? [],
							{},
						) ||
							pendingSearchPromptData(doc, module, {
								cases: false,
								lookup: true,
							}) === "lookup"),
				});
	const initial = useMemo(() => {
		if (moduleUuid === undefined || module === undefined || world !== "ready")
			return undefined;
		return readPreviewScreen<RegistrationOpening>(() => {
			const environment = {
				doc,
				moduleUuid,
				lookup: lookupData,
				sessionData: step.data,
				earlierSearchAnswers,
				caseDatabase: deviceCases.snapshot,
			};
			// Default Search still constructs its manager and can fail to
			// evaluate a check, but Formplayer ignores its field errors.
			const automatic = startingSearchIsDefaultSearch(module);
			const start: typeof openSearchRunState = automatic
				? openSearchRunState
				: initializeSearchRunState;
			const state = start(
				moduleUuid,
				(automatic ? promptConfig : module.caseListConfig)?.searchInputs ?? [],
				session,
				environment,
			);
			const answers = withHiddenValues(state.defaults, state.resolveHidden());
			if (automatic || !promptConfig?.searchInputs.length)
				return { answers, checkOpening: state.checkOpening };
			// With no widget post the manager's first validation is also its
			// submission gate. Keep exactly those answers for the query.
			const checks = beginSearchInputSubmission(
				previewPlatformRules(device.platform),
				promptConfig,
				module.caseType,
				answers,
				session,
				{ ...environment, openingSearch: true },
				{ language },
			);
			const checked = (
				errors: ReadonlyMap<string, string>,
			): RegistrationOpening => {
				const first = errors.entries().next().value;
				if (!first) return { answers };
				const [name, message] = first;
				if (message.trim()) return { answers, error: message };
				// A requirement with no message marks its field on Search.
				// This return has no visible field, so name it here.
				const input = promptConfig.searchInputs.find(
					(field) => field.name === name,
				);
				return {
					answers,
					error: runtimeMessage(language, "searchResultsMissingAnswer", {
						input: input?.label.trim() || name,
					}),
				};
			};
			if (typeof checks !== "function") return checked(checks);
			return {
				answers,
				checkOpening: async (evaluate) => ({
					kind: "read" as const,
					value: checked(await checks(evaluate)),
				}),
			};
		});
	}, [
		doc,
		moduleUuid,
		module,
		promptConfig,
		language,
		device.platform,
		world,
		session,
		lookupData,
		step.data,
		earlierSearchAnswers,
		deviceCases.snapshot,
	]);
	const opened = useLinkedSearchOpening(
		moduleUuid,
		initial,
		initial?.kind === "read" ? initial.value.checkOpening : undefined,
	);
	const deviceValues = useSubmittedSearchDeviceValues({
		doc,
		moduleUuid,
		earlierSearchAnswers,
		submission:
			submission !== undefined &&
			opened?.kind === "read" &&
			opened.value.error === undefined
				? {
						key: `${submission}\u0000starting`,
						answers: opened.value.answers,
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
		if (world === "lookup-failed") return { kind: "lookup-failed" };
		if (opened === undefined) return { kind: "waiting" };
		if (opened.kind === "refused")
			return { kind: "refused", reason: opened.refusal.reason };
		if (opened.value.error !== undefined)
			return { kind: "invalid-search", message: opened.value.error };
		if (valuesKind === "unavailable") return { kind: "unavailable", retry };
		if (valuesKind === "lookup-failed") return { kind: "lookup-failed" };
		if (valuesKind !== "ready") return { kind: "waiting" };
		return { kind: "ready", answers: opened.value.answers, csqlRuntime };
	}, [submission, world, opened, valuesKind, csqlRuntime, retry]);
}
