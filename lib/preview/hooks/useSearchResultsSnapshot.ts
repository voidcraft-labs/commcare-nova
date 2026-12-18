/**
 * useSearchResultsSnapshot — what the completed search of a menu whose forms
 * read the search returned, for a form of that menu that reads it.
 *
 * The read is the completed attempt's own Results read without a page window
 * (`loadSearchResultsSnapshotAction`), so the form reads the cases Results
 * showed for that search, up to `SEARCH_RESULTS_CAP`. It is keyed by the
 * attempt, its answers, the worker, the parent selection and what the device
 * worked out for the search's `_xpath_query` rows when it sent the search
 * (`PreviewSearchState.deviceValues`, the value Results read with). A search
 * reads the Project's open cases, not the worker's restore, and those values
 * are kept with the search, so a claim the form's entry posts reads nothing
 * again. It is never keyed by the document's identity or the receipt either:
 * an edit elsewhere in the app, and the Search run again for it
 * (`lib/preview/standingSearchRunAgain.ts`), do not read the search again,
 * and the form keeps the snapshot it opened with for the whole entry, as a
 * device's session keeps its query step. A form that first reads it after an
 * edit waits for that run, and reads the response kept for the edited app.
 *
 * The values are the ones kept with the search, recorded on the session
 * from the Search press (`SearchDeviceValuesRecorder.tsx`), as the device
 * worked them out when it sent the search. The form never works them out
 * itself, which would read the device's cases as they stand after its own
 * claims: the read waits for that record and never runs without it.
 */
"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import type { BlueprintDoc, CaseType, LanguageTag, Uuid } from "@/lib/domain";
import { loadSearchResultsSnapshotAction } from "@/lib/preview/engine/caseDataBinding";
import { viewerTimeZone } from "@/lib/preview/engine/caseDataBindingClient";
import type { ParentCaseSelection } from "@/lib/preview/engine/caseDataBindingTypes";
import { previewDataRefusalSubject } from "@/lib/preview/engine/dataRefusal";
import type { PreviewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import { withNavigationWidth } from "@/lib/preview/engine/previewDevice";
import {
	usePreviewLookupReload,
	usePreviewLookupStatus,
} from "@/lib/preview/engine/useLookupPreviewData";
import type {
	LoadSearchResultsSnapshotResult,
	SearchResultsSnapshot,
} from "@/lib/preview/engine/xpathInstances";
import {
	useAccessPhase,
	usePreviewDevice,
	usePreviewPersonaUuid,
} from "@/lib/session/hooks";
import type { PreviewSearchState } from "@/lib/session/types";
import { previewPlatformRules } from "../platform";
import {
	type RegistrationReturnSearch,
	startingSearchOutcome,
	startingSearchRequest,
} from "../registrationReturnSearch";
import { dataRefusalCopy, runtimeMessage } from "../runtimeMessages";
import {
	type StandingSearchResponseStatus,
	standingSearchResponseStatus,
} from "../standingSearchRunAgain";
import { searchResultsDocument, type WorkerListPurpose } from "../workerModule";
import { useDocumentDigest } from "./useDocumentDigest";
import { useRegistrationReturnSearch } from "./useRegistrationReturnSearch";
import {
	type SubmissionValuesState,
	useCaseListStepSession,
	useSubmittedSearchDeviceValues,
} from "./useSearchCsqlRuntime";

export type SearchResultsSnapshotState =
	| { readonly kind: "idle" }
	| { readonly kind: "loading" }
	| { readonly kind: "data"; readonly snapshot: SearchResultsSnapshot }
	/** The search itself cannot run (its inputs or settings refuse it): the
	 * same search fails again, so the worker goes back to Search. */
	| { readonly kind: "invalid-search"; readonly message: string }
	| {
			readonly kind: "error";
			readonly message: string;
			/** `device-cases` and `lookup`: retry the failed device load
			 * before asking for results. `time-zone`:
			 * the server cannot read the worker's time zone, which the
			 * results are read in, so the form shows `message` and offers no
			 * Try again, since reading again finds the same. */
			readonly reason?: "device-cases" | "lookup" | "time-zone";
	  };

/** Who and what a refusal's copy names: the language the worker reads, the
 *  persona the session runs as (absent previewing as oneself), and the
 *  lookup data a table is named from, as Preview's refusal panel names
 *  them (`PreviewDataRefusal.tsx`). */
export interface SearchRefusalNames {
	readonly language?: LanguageTag;
	readonly worker?: string;
	readonly lookup?: PreviewLookupData;
}

/** What one load of the snapshot leaves the form with. A search its inputs
 * or settings refuse keeps its own message and is not retried; any other
 * failure can be tried again. */
export function searchResultsLoadState(
	loaded: LoadSearchResultsSnapshotResult,
	names: SearchRefusalNames = {},
): Exclude<SearchResultsSnapshotState, { kind: "idle" | "loading" }> {
	switch (loaded.kind) {
		case "data":
			return { kind: "data", snapshot: loaded.snapshot };
		case "invalid-search":
			return { kind: "invalid-search", message: loaded.message };
		case "unauthenticated":
			return {
				kind: "error",
				message: "You're signed out, so what the search found can't load.",
			};
		/* The search read data the worker's device lacks: a phone stops it,
		 * and trying again finds the same. */
		case "data-refused": {
			const copy = dataRefusalCopy(
				names.language,
				"search",
				previewDataRefusalSubject(loaded.reason, names.lookup),
				names.worker === undefined ? {} : { worker: names.worker },
			);
			return { kind: "invalid-search", message: `${copy.title}. ${copy.body}` };
		}
		case "error":
			return loaded.timeZone === undefined
				? { kind: "error", message: loaded.message }
				: { kind: "error", message: loaded.message, reason: "time-zone" };
		default:
			return { kind: "error", message: loaded.message };
	}
}

/**
 * The identity of one snapshot load, or `undefined` while no load can start.
 * The device's runtime values are part of it unless the search is the one
 * case the case list registration form registered, whose read sends none; any
 * other search's load waits until its values are ready.
 */
export function searchResultsSnapshotKey(args: {
	readonly ready: boolean;
	readonly appId: string | undefined;
	readonly moduleUuid: Uuid | undefined;
	readonly formUuid?: Uuid;
	readonly caseType: string | undefined;
	readonly searchState: PreviewSearchState | undefined;
	readonly personaUuid: string | undefined;
	readonly parentCase: ParentCaseSelection | undefined;
	readonly deviceValues: SubmissionValuesState;
	readonly retries: number;
	readonly configurationRevision?: string;
	readonly keptFrame?: import("../engine/formOpeningSnapshot").FormSearchFrameReference;
	/** The search a form runs after a registration's return chose its case
	 *  (`useRegistrationReturnSearch`), where this read is one. */
	readonly registrationReturn?: RegistrationReturnSearch;
}): string | undefined {
	const completed =
		args.searchState?.kind === "completed" ? args.searchState : undefined;
	if (
		!args.ready ||
		args.appId === undefined ||
		args.caseType === undefined ||
		completed === undefined
	)
		return undefined;
	const registered = completed.registeredCaseId !== undefined;
	if (args.keptFrame)
		return JSON.stringify([
			args.keptFrame,
			args.appId,
			args.personaUuid,
			args.retries,
			args.configurationRevision,
		]);
	const restart = args.registrationReturn;
	if (restart !== undefined && restart.kind !== "none")
		return restart.kind === "ready"
			? JSON.stringify([
					"registration-return",
					args.appId,
					args.moduleUuid,
					args.formUuid,
					args.caseType,
					completed.submission,
					completed.registeredCaseId ?? null,
					[...restart.answers],
					restart.csqlRuntime ?? null,
					args.personaUuid ?? null,
					args.parentCase ?? null,
					args.retries,
					args.configurationRevision,
				])
			: undefined;
	if (!registered && args.deviceValues.kind !== "ready") return undefined;
	return JSON.stringify([
		args.appId,
		args.moduleUuid,
		args.formUuid,
		args.caseType,
		completed.submission,
		completed.answers,
		completed.registeredCaseId ?? null,
		args.personaUuid ?? null,
		args.parentCase ?? null,
		!registered && args.deviceValues.kind === "ready"
			? (args.deviceValues.value ?? null)
			: null,
		args.retries,
		args.configurationRevision,
	]);
}

export function useSearchResultsSnapshot(args: {
	/** The form reads what its module's search found. */
	readonly enabled: boolean;
	readonly appId: string | undefined;
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid | undefined;
	/** The menu whose form or list the worker is on, where it is not
	 *  `moduleUuid`, and the purpose of the list that ran the Search: with
	 *  them, the document that list sent (`workerModule.ts::searchResultsDocument`). */
	readonly route?: Uuid;
	readonly purpose?: WorkerListPurpose;
	readonly formUuid?: Uuid;
	readonly searchState: PreviewSearchState | undefined;
	readonly keptFrame?: import("../engine/formOpeningSnapshot").FormSearchFrameReference;
	readonly parentCase?: ParentCaseSelection;
	readonly caseTypes: readonly CaseType[];
	readonly language: LanguageTag;
	readonly profileUuid?: Uuid;
}): { readonly state: SearchResultsSnapshotState; readonly retry: () => void } {
	const accessPhase = useAccessPhase();
	const personaUuid = usePreviewPersonaUuid();
	const device = usePreviewDevice();
	const [retries, setRetries] = useState(0);
	/* The document the menu's Results list ran its Search on, which its
	 * kept response names, and the menu as it reads there: a menu listing
	 * another menu's forms reads that menu's case type. */
	const listed =
		args.moduleUuid === undefined
			? undefined
			: searchResultsDocument(
					args.doc,
					args.moduleUuid,
					args.route,
					args.purpose,
				);
	const module = listed?.menu;
	const completed =
		args.searchState?.kind === "completed" ? args.searchState : undefined;
	const stepSession = useCaseListStepSession(args.doc, args.moduleUuid);
	const submissionKey = completed?.submission;
	const answers = completed?.answers;
	const submission = useMemo(
		() =>
			submissionKey === undefined || answers === undefined
				? undefined
				: { key: submissionKey, answers: new Map(Object.entries(answers)) },
		[submissionKey, answers],
	);
	const deviceValues = useSubmittedSearchDeviceValues({
		doc: args.doc,
		moduleUuid: args.moduleUuid,
		submission:
			args.enabled &&
			!args.keptFrame &&
			completed?.registeredCaseId === undefined
				? submission
				: undefined,
		...(completed?.deviceValues === undefined
			? {}
			: {
					kept: {
						key: completed.submission,
						values: completed.deviceValues,
					},
				}),
		sessionData: stepSession.data,
		waitsForRecord: true,
	});
	const restart = useRegistrationReturnSearch({
		doc: args.doc,
		language: args.language,
		profileUuid: args.profileUuid,
		moduleUuid: args.moduleUuid,
		submission:
			args.enabled &&
			args.formUuid !== undefined &&
			!args.keptFrame &&
			completed?.searchesFromStart
				? completed.submission
				: undefined,
	});
	const key = searchResultsSnapshotKey({
		ready: args.enabled && accessPhase === "authorized",
		appId: args.appId,
		moduleUuid: args.moduleUuid,
		formUuid: args.formUuid,
		caseType: module?.caseType,
		searchState: args.searchState,
		personaUuid,
		parentCase: args.parentCase,
		deviceValues,
		retries,
		configurationRevision: device.searchConfiguration?.revision,
		keptFrame: args.keptFrame,
		registrationReturn: restart,
	});
	/* A response kept for another document than the builder holds is read
	 * only once the Search has run again for this one, unless the form
	 * already holds what it read. */
	const readsKeptResponse =
		args.enabled &&
		completed !== undefined &&
		!args.keptFrame &&
		!completed.rerunPastList &&
		completed.registeredCaseId === undefined &&
		completed.resultReceipt !== undefined;
	const document = useDocumentDigest(
		readsKeptResponse ? listed?.doc : undefined,
	);
	const responseStatus: StandingSearchResponseStatus | { kind: "waiting" } =
		!readsKeptResponse
			? { kind: "current" }
			: document === undefined
				? { kind: "waiting" }
				: standingSearchResponseStatus(
						completed,
						document,
						previewPlatformRules(device.platform).formSearchRerun,
					);
	const [result, setResult] = useState<{
		readonly key: string;
		readonly state: SearchResultsSnapshotState;
	}>();
	const held = result?.state.kind === "data" && result.key === key;
	const gated = key !== undefined && !held && responseStatus.kind !== "current";
	const loadKey = gated ? undefined : key;
	/* The latest inputs, read when a load starts; the key alone decides
	 * whether one starts. */
	const csqlRuntime =
		deviceValues.kind === "ready" ? deviceValues.value : undefined;
	const lookupStatus = usePreviewLookupStatus();
	const retryLookup = usePreviewLookupReload();
	const lookup = lookupStatus.kind === "data" ? lookupStatus.data : undefined;
	const latest = useRef({
		...args,
		personaUuid,
		csqlRuntime,
		device,
		lookup,
	});
	latest.current = {
		...args,
		personaUuid,
		csqlRuntime,
		device,
		lookup,
	};
	const latestRestart = useRef(restart);
	latestRestart.current = restart;

	useEffect(() => {
		const key = loadKey;
		if (key === undefined) return;
		let current = true;
		const input = latest.current;
		if (input.appId === undefined || input.moduleUuid === undefined) return;
		const listed = searchResultsDocument(
			input.doc,
			input.moduleUuid,
			input.route,
			input.purpose,
		);
		const mod = listed.menu;
		const search =
			input.searchState?.kind === "completed" ? input.searchState : undefined;
		if (mod?.caseType === undefined || search === undefined) return;
		const restarted = latestRestart.current;
		const returned =
			restarted.kind === "ready" && search.searchesFromStart
				? restarted
				: undefined;
		setResult({ key, state: { kind: "loading" } });
		loadSearchResultsSnapshotAction({
			appId: input.appId,
			caseType: mod.caseType,
			moduleUuid: input.moduleUuid,
			formUuid: input.formUuid,
			blueprint: toRscSerializableDoc(listed.doc),
			caseListConfig: mod.caseListConfig,
			excludedOwnerIdsExpression: mod.caseSearchConfig?.excludedOwnerIds,
			/* After the case list registration form registers a case, the search is that
			 * one case, as the wire's return frame keys it; in Web Apps a form
			 * past it runs the search again from its starting values. */
			...(input.keptFrame
				? {
						searchSubmission: input.keptFrame.submission,
						resultReceipt: input.keptFrame.resultReceipt,
					}
				: returned
					? startingSearchRequest(input.doc, input.moduleUuid, returned)
					: search.registeredCaseId === undefined
						? {
								inputValues: { ...search.answers },
								/* Web Apps history can issue a new query past the list after the
								 * worker changed its answers. That new query had no served page. */
								...(!search.rerunPastList && {
									searchSubmission: search.submission,
									resultReceipt: search.resultReceipt,
								}),
								...(search.automatic === true && { defaultSearch: true }),
							}
						: { caseIds: [search.registeredCaseId] }),
			...(input.parentCase === undefined
				? {}
				: { parentCase: input.parentCase }),
			...(input.csqlRuntime === undefined ||
			input.keptFrame ||
			returned ||
			search.registeredCaseId !== undefined
				? {}
				: { csqlRuntime: input.csqlRuntime }),
			caseTypes: input.caseTypes,
			language: input.language,
			viewerTimeZone: viewerTimeZone(),
			...(input.personaUuid === undefined
				? {}
				: { personaUuid: input.personaUuid }),
			device: withNavigationWidth(input.device),
		}).then(
			(loaded) => {
				if (!current) return;
				const worker =
					input.personaUuid === undefined
						? undefined
						: input.doc.personas?.[input.personaUuid]?.name;
				setResult({
					key,
					state: searchResultsLoadState(
						returned && search.registeredCaseId !== undefined
							? startingSearchOutcome(loaded, search.registeredCaseId)
							: loaded,
						{
							language: input.language,
							...(worker === undefined ? {} : { worker }),
							...(input.lookup === undefined ? {} : { lookup: input.lookup }),
						},
					),
				});
			},
			() => {
				if (current)
					setResult({
						key,
						state: {
							kind: "error",
							message: "We couldn't load what the search found. Try again.",
						},
					});
			},
		);
		return () => {
			current = false;
		};
	}, [loadKey]);

	if (deviceValues.kind === "lookup-failed" || restart.kind === "lookup-failed")
		return {
			state: {
				kind: "error",
				reason: "lookup",
				message: runtimeMessage(args.language, "searchTableLoadFailed"),
			},
			retry: retryLookup,
		};
	if (restart.kind === "invalid-search")
		return { state: restart, retry: () => setRetries((count) => count + 1) };
	const state: SearchResultsSnapshotState =
		restart.kind === "refused"
			? searchResultsLoadState(
					{ kind: "data-refused", reason: restart.reason },
					{ language: args.language },
				)
			: deviceValues.kind === "unavailable" || restart.kind === "unavailable"
				? {
						kind: "error",
						message: runtimeMessage(
							args.language,
							"searchDeviceCasesLoadFailed",
						),
						reason: "device-cases",
					}
				: key === undefined
					? args.enabled &&
						(deviceValues.kind === "pending" || restart.kind === "waiting")
						? { kind: "loading" }
						: { kind: "idle" }
					: gated
						? responseStatus.kind === "refused"
							? { kind: "invalid-search", message: responseStatus.message }
							: { kind: "loading" }
						: result?.key === key
							? result.state
							: { kind: "loading" };
	return {
		state,
		retry: () => {
			if (restart.kind === "unavailable") void restart.retry();
			else if (deviceValues.kind === "unavailable") void deviceValues.retry();
			else setRetries((count) => count + 1);
		},
	};
}
