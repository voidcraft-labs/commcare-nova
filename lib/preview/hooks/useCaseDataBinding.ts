// lib/preview/hooks/useCaseDataBinding.ts
//
// Client hooks wrapping the case-data Server Actions with
// effect-based load + reload triggers. Each hook returns
// `{ state, reload }` over a discriminated union with `idle` /
// `loading` prefatory arms. The Server Action + client hook pair
// is the canonical Next.js 16 shape for this case — `PreviewShell`'s
// screen subtree is wholly client (Activity, form engine, doc-store
// subscriptions all require client rendering), so lifting fetches
// to a Server Component above is structurally infeasible.
//
// `useCases` keeps the last settled rows on screen while a reload
// is in flight and reports the in-flight state through a separate
// `fetching` flag — typing into the search form re-queries on every
// debounced change, and blanking the table to a spinner for each
// ~100ms round-trip reads as flicker, not freshness. The `loading`
// arm appears only before the FIRST settle, when there is nothing
// truthful to show yet. No abort controllers — the actions are fast
// single SELECTs and the `cancelled` flag drops stale settles.

"use client";

import { useMemo, useSyncExternalStore } from "react";
import { shallow } from "zustand/shallow";
import { useReconcilerContext } from "@/lib/collab/context";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import type {
	BlueprintDoc,
	CaseListConfig,
	CaseType,
	Uuid,
} from "@/lib/domain";
import type { CalloutCommand } from "@/lib/domain/calloutCommand";
import type {
	CaseTileConnectionPredicate,
	CaseTileConnectionTest,
} from "@/lib/domain/caseTileConnectionTest";
import type { Expression } from "@/lib/domain/expression";
import { moduleFormsReadSearch } from "@/lib/domain/modules";
import type { CaseListSortChoice } from "@/lib/preview/caseListSortMenu";
import {
	loadCaseDataAction,
	loadCasesAction,
} from "@/lib/preview/engine/caseActions";
import {
	loadCaseCountAction,
	loadMissingConnectionCountAction,
	loadParkedValuesAction,
	populateSampleCasesAction,
	replaceParkedValueAction,
	resetSampleCasesAction,
	restoreParkedValuesAction,
	setParkedValuesDismissedAction,
} from "@/lib/preview/engine/caseDataBinding";
import { viewerTimeZone } from "@/lib/preview/engine/caseDataBindingClient";
import type {
	CaseQueryConstraintContext,
	DetailRecordPageRequest,
	JsonValue,
	LoadCaseCountResult,
	LoadCaseDataResult,
	LoadCasesResult,
	LoadParkedValuesResult,
	ParentCaseSelection,
	PinnedCaseDisplay,
	PopulateSampleCasesResult,
	ReplaceParkedValueResult,
	RestoreParkedValuesResult,
	SetParkedValuesDismissedResult,
} from "@/lib/preview/engine/caseDataBindingTypes";
import type { DeviceJournal } from "@/lib/preview/engine/deviceJournal";
import type { PriorAndroidListLookup } from "@/lib/preview/engine/entrySessionData";
import {
	previewDeviceKey,
	withNavigationWidth,
} from "@/lib/preview/engine/previewDevice";
import {
	type SearchInputValues,
	searchInputValuesToWire,
} from "@/lib/preview/engine/runtimeBindings";
import type { SearchCsqlRuntimeWire } from "@/lib/preview/engine/searchCsqlRuntime";
import { columnsReadHere } from "@/lib/preview/engine/viewerLocation";
import {
	invalidateCaseData,
	useCaseDataReplacementRevision,
	useCaseDataRevision,
} from "@/lib/preview/hooks/caseDataInvalidation";
import { useReloadableResource } from "@/lib/preview/hooks/useReloadableResource";
import { useViewerPositionMoves } from "@/lib/preview/hooks/useViewerPosition";
import {
	useAccessPhase,
	usePreviewDevice,
	usePreviewPersonaUuid,
	useProjectScopeEpoch,
} from "@/lib/session/hooks";
import { useOptionalBuilderSessionApi } from "@/lib/session/provider";
import { viewerPositionStore } from "@/lib/session/viewerPosition";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";
import { previewWorkerCaseListOrderPlan } from "../engine/caseListOrder";
import type { AndroidLookupOpening } from "../engine/formOpeningSnapshot";

const subscribeToNoJournal = () => () => undefined;
const noJournal = () => undefined;

export function useDeviceJournal() {
	const session = useOptionalBuilderSessionApi();
	return useSyncExternalStore(
		session?.subscribe ?? subscribeToNoJournal,
		() => {
			const state = session?.getState();
			return state?.previewing &&
				state.previewUnsyncedEntries?.run === state.previewSessionId &&
				state.previewUnsyncedEntries.hasLocalCases === true
				? state.previewUnsyncedEntries
				: undefined;
		},
		noJournal,
	);
}

function parentCaseSelectionKey(
	parentCase: ParentCaseSelection | undefined,
): string {
	return parentCase === undefined
		? "no-parent"
		: JSON.stringify([
				parentCase.caseType,
				parentCase.index ?? null,
				...parentCase.caseIds,
			]);
}

/** Mutation hooks also render in a few provider-light tests. In a live builder,
 * read the store imperatively so a reset-stack completion cannot invalidate the
 * destination generation before React updates hook closures. */
function useProjectActionAuthority(): {
	capture: () => number | null;
	isCurrent: (epoch: number) => boolean;
} {
	const session = useOptionalBuilderSessionApi();
	const renderedEpoch = useProjectScopeEpoch();
	const renderedPhase = useAccessPhase();
	return {
		capture: () => {
			if (!session)
				return renderedPhase === "authorized" ? renderedEpoch : null;
			const current = session.getState();
			return current.accessPhase === "authorized" && current.canEdit
				? current.scopeEpoch
				: null;
		},
		isCurrent: (epoch) => {
			if (!session) {
				return renderedPhase === "authorized" && renderedEpoch === epoch;
			}
			const current = session.getState();
			return (
				current.accessPhase === "authorized" &&
				current.canEdit &&
				current.scopeEpoch === epoch
			);
		},
	};
}

/**
 * Adds `idle` / `loading` arms to a load result. `idle` covers
 * "call site hasn't asked for the load yet" (URL parsing in
 * flight, registration form with no caseId).
 */
type LoadingState<T extends { kind: string }> =
	| T
	| { kind: "idle" }
	| { kind: "loading" };

/**
 * Subscribe to case-list rows for `(appId, caseType)`. `reload`
 * re-runs the action without changing dependencies; successful case-data
 * writes also refresh it through the shared per-type revision signal.
 * `undefined` for either id keeps the hook in `idle`
 * — same shape `useFormEngine` uses for `formUuid`.
 *
 * Optional `caseListConfig` threads through to the Server Action so
 * calc-arm columns surface materialized values on each row's
 * `calculated[uuid]` slot, and the rows come in the order of the list's
 * order plan (`lib/preview/engine/caseListOrder.ts`), which the server
 * builds from the module `moduleUuid` names with this live list, its keys
 * read in `language`; the optional `filter` narrows the population. Hooks bound to the running-app case list pass it; hooks
 * loading raw rows for non-list-view consumers (case-loading form
 * lookups) leave it undefined and get the unchanged shape.
 *
 * Optional `caseTypes` is the live case-type catalog — the slice the
 * SQL compiler reads to cast `caseListConfig`'s predicate/sort/calc.
 * It travels with the config in the same call so the schemas stay
 * consistent with it (a property rename reaches both together), and a
 * fresh-reference `caseTypes` re-fires the load the instant the schema
 * changes. It is plain JSON, so the call stays off the multipart wire.
 * Raw-row consumers leave it undefined.
 *
 * Optional `inputValues` carries the per-input runtime-search bag
 * the running-app `SearchInputForm` builds as the user types. A
 * fresh-reference `inputValues` re-fires the effect's reload path
 * so the case-list re-queries against the AND-composed
 * `(filter, runtime-predicate)` shape. Callers that never mount
 * the search form leave it undefined and `readCases` short-circuits
 * to the existing filter-only path. It is a `Map` here and crosses
 * the wire as a plain object (`searchInputValuesToWire`) so the
 * Server Action call stays a plain-JSON body rather than multipart.
 *
 * Optional `excludedOwnerIdsExpression` remains a typed expression until the
 * authenticated Server Action so session-backed values (notably the current
 * worker id) resolve authoritatively before the local query is composed.
 *
 * The worker's claims are case rows it owns, so the server's restore holds
 * them: a device read includes the claimed cases, and a search's population
 * marks them held. A claim invalidates the case data revision, which re-reads.
 *
 * A list whose Results show a column that reads `here()` sends the viewer's
 * latest position with each read and records it as the one the list shows
 * (`lib/session/viewerPosition.ts`). A move that re-reads the list (the first
 * position, then each one past 30 metres) re-fires the load, keeping the
 * settled rows on screen while it runs, as any other query edit does. Other
 * lists send no position and never re-read for one.
 */
export function useCases(args: {
	appId: string | undefined;
	caseType: string | undefined;
	/** PreviewShell can still show this list while the next screen mounts.
	 * Never start a read for the next worker with the departing list's pick. */
	outgoing?: boolean;
	/** Exact case identities to read, inside every other constraint. The
	 * running list uses it after a no-matches registration: the wire's
	 * return frame re-keys the inline search to the new case, so Results
	 * shows that one case. */
	caseIds?: readonly string[];
	/** Exact live document that owns an expression-bearing list read. */
	blueprint?: BlueprintDoc;
	caseListConfig?: CaseListConfig;
	/** The module whose list `caseListConfig` is; passed with it. */
	moduleUuid?: string;
	/** The language Preview is showing; passed with `caseListConfig`. */
	language?: string;
	inputValues?: SearchInputValues;
	excludedOwnerIdsExpression?: Expression;
	/** A different-type parent selected by the containing menu. The server
	 * constrains this child list through its canonical `parent` case index. */
	parentCase?: ParentCaseSelection;
	caseTypes?: readonly CaseType[];
	/** Optional bounded server window for a real Results surface. */
	page?: { readonly offset: number; readonly limit: number };
	automaticSelection?: true;
	/** Stable caller identity for surfaces that may query the same case type
	 * with different modules/configuration. Rows stay stale only within this
	 * scope while prompt edits revalidate. */
	requestScopeKey?: string;
	/** The read is the Results of a completed search of `moduleUuid`
	 *  (submitted `inputValues` say the same), so it reads the search's
	 *  population rather than the worker's restore. */
	search?: boolean;
	/** The search is the menu's default search, run as the list opened,
	 *  which sends no prompt's answer (`CaseSearchRequest.unsentPrompts`). */
	defaultSearch?: boolean;
	searchSubmission?: string;
	previewRun?: string;
	androidLookupReceipt?: string;
	androidLookupDisplay?: "matches" | "all";
	androidLookupCommand?: CalloutCommand;
	androidLookupOpening?: AndroidLookupOpening;
	androidLookupSelectedCases?: Readonly<Record<string, readonly string[]>>;
	androidPriorLookupReceipts?: readonly PriorAndroidListLookup[];
	androidLookupProfile?: Uuid;
	retainSearchResult?: boolean;
	/** What the device worked out for the search's `_xpath_query` rows,
	 *  which the server folds (`useSearchCsqlRuntime`). */
	csqlRuntime?: SearchCsqlRuntimeWire;
	/** The case chosen in each menu before the list, by module UUID, which a
	 *  browse list's filter reads (`useCaseListStepSession`). */
	chosenCaseIds?: Readonly<Record<string, string>>;
	/** The worker's picks in the list's Sort by
	 *  (`lib/preview/caseListSortMenu.ts`). A new choice reads the list again
	 *  with the settled rows kept on screen, as any other query edit does. */
	sortChoice?: CaseListSortChoice;
	/** The filter is local. Sample its presence only on an actual read.
	 * Editing it requests a new read only for a full-list redraw. */
	filterBeforeSort?: boolean;
	filterRedraw?: number;
	orderDrawLoad?: string;
}): {
	state: LoadingState<LoadCasesResult>;
	/** The previous page belongs to an earlier sort or filter draw. Back
	 * must wait before focusing a row even before the effect marks it busy. */
	waitingForOrder: boolean;
	/** Replay can replace the answers under the very same submission.
	 * The settled page still on screen belongs to the previous answers. */
	waitingForAnswers: boolean;
	/** Server-derived cause of the effective query's narrowing. Blank prompt
	 *  values and empty evaluated owner expressions remain unconstrained. */
	queryConstraintSource: CaseQueryConstraintContext;
	/** A reload is in flight while settled data stays on screen.
	 *  Render the stale rows dimmed (or with an inline spinner)
	 *  rather than unmounting them. */
	fetching: boolean;
	/** Re-runs the load. The returned promise resolves only once the
	 *  re-fired load SETTLES, so the caller (the sample-data action) can
	 *  hold its pressed/spinning state until the fresh rows are on screen,
	 *  not merely until the write returned. */
	reload: () => Promise<void>;
} {
	const {
		appId,
		caseType,
		caseIds,
		blueprint,
		caseListConfig,
		moduleUuid,
		language,
		inputValues,
		excludedOwnerIdsExpression,
		parentCase,
		caseTypes,
		page,
		automaticSelection,
		requestScopeKey = "",
		search = false,
		defaultSearch = false,
		searchSubmission,
		previewRun,
		androidLookupReceipt,
		androidLookupDisplay,
		androidLookupCommand,
		androidLookupOpening,
		androidLookupSelectedCases,
		androidPriorLookupReceipts,
		androidLookupProfile,
		retainSearchResult,
		csqlRuntime,
		chosenCaseIds,
		sortChoice,
		filterBeforeSort,
		filterRedraw,
		orderDrawLoad,
	} = args;
	const journal = useDeviceJournal();
	const caseIdsKey = caseIds === undefined ? "all" : caseIds.join("\u0001");
	const pageOffset = page?.offset;
	const pageLimit = page?.limit;
	const scopeEpoch = useProjectScopeEpoch();
	const runtimeScopeId =
		useReconcilerContext()?.projectScopeId ?? "provider-light";
	const accessPhase = useAccessPhase();
	const caseDataRevision = useCaseDataRevision(appId, caseType);
	const replacementRevision = useCaseDataReplacementRevision(appId, caseType);
	/* Which persona Preview runs as. Read here rather than passed by every
	 * call site because it is the identity the whole running app shares, and
	 * it belongs in the request identity below: switching worker changes what
	 * the query returns (owner-scoped rules, session-backed prompt values),
	 * so it must re-fire the load, not reuse another worker's rows. */
	const personaUuid = usePreviewPersonaUuid();
	/* The device Preview runs on: its platform's search checks, tile
	 * grouping and session values decide what the read returns. */
	const device = usePreviewDevice();
	const deviceKey = previewDeviceKey(device);
	const orderPlan = useMemo(() => {
		if (!blueprint || !moduleUuid || !caseListConfig?.tile?.namedSlots)
			return undefined;
		const module = blueprint.modules[moduleUuid];
		return (
			module &&
			previewWorkerCaseListOrderPlan(module, blueprint, caseListConfig)
		);
	}, [blueprint, moduleUuid, caseListConfig]);
	// A keyed return from registration has no completed Search response.
	const listMenu = moduleUuid ? blueprint?.modules[moduleUuid] : undefined;
	const readsHere = columnsReadHere(
		caseListConfig,
		"list",
		orderPlan,
		search && caseIds === undefined,
		listMenu && moduleFormsReadSearch(listMenu),
	);
	const positionMoves = useViewerPositionMoves();
	const positionKey = readsHere ? positionMoves : "no-position";
	const ready = Boolean(appId && caseType && accessPhase === "authorized");
	/* Query edits within one case type deliberately keep settled rows visible,
	 * but an app/case-type change is an identity boundary. Keep that identity
	 * beside the result so the render that precedes the refetch effect can never
	 * project old rows through the new module's columns or row actions. A new
	 * claim is no such boundary: it only adds a case the device holds, so it
	 * re-reads through the case data revision and the settled rows stay on
	 * screen. A fresh Android order owns a different page of cases even
	 * when the same list has returned at exactly the same offset. */
	const requestIdentity = ready
		? `${runtimeScopeId}\u0000${scopeEpoch}\u0000${appId}\u0000${caseType}\u0000${requestScopeKey}\u0000${replacementRevision}\u0000${pageOffset ?? "default"}\u0000${pageLimit ?? "default"}\u0000${personaUuid ?? "me"}\u0000${parentCaseSelectionKey(parentCase)}\u0000${caseIdsKey}\u0000${search}\u0000${defaultSearch}\u0000${deviceKey}\u0000${automaticSelection === true}\u0000${searchSubmission ?? ""}\u0000${previewRun ?? ""}\u0000${androidLookupReceipt ?? ""}\u0000${androidLookupDisplay ?? ""}\u0000${androidLookupCommand ? JSON.stringify(androidLookupCommand) : ""}\u0000${androidLookupProfile ?? ""}\u0000${androidLookupOpening?.evidence.signature ?? ""}\u0000${androidLookupSelectedCases ? canonicalJsonText(androidLookupSelectedCases) : ""}\u0000${orderDrawLoad ?? ""}`
		: "";
	const reloadToken = useMemo(
		() => [
			requestIdentity,
			blueprint,
			caseListConfig,
			moduleUuid,
			language,
			inputValues,
			excludedOwnerIdsExpression,
			parentCase,
			caseTypes,
			caseDataRevision,
			journal,
			positionKey,
			csqlRuntime,
			chosenCaseIds,
			androidPriorLookupReceipts,
			sortChoice,
			filterRedraw,
		],
		[
			requestIdentity,
			blueprint,
			caseListConfig,
			moduleUuid,
			language,
			inputValues,
			excludedOwnerIdsExpression,
			parentCase,
			caseTypes,
			caseDataRevision,
			journal,
			positionKey,
			csqlRuntime,
			chosenCaseIds,
			androidPriorLookupReceipts,
			sortChoice,
			filterRedraw,
		],
	);
	interface KeyedCasesState {
		readonly kind: "cases";
		readonly key: string;
		readonly inputValues?: SearchInputValues;
		readonly sortChoice?: CaseListSortChoice;
		readonly filterRedraw?: number;
		readonly value: LoadingState<LoadCasesResult>;
	}
	const resource = useReloadableResource<KeyedCasesState>({
		prepare: () =>
			!ready || !appId || !caseType
				? {
						notReady: {
							kind: "cases",
							key: "",
							value: { kind: "idle" },
						},
					}
				: {
						fetch: async () => ({
							kind: "cases" as const,
							key: requestIdentity,
							inputValues,
							sortChoice,
							filterRedraw,
							value: await loadCasesAction({
								appId,
								caseType,
								...(caseIds === undefined ? {} : { caseIds }),
								blueprint:
									blueprint === undefined
										? undefined
										: toRscSerializableDoc(blueprint),
								caseListConfig,
								...(moduleUuid === undefined ? {} : { moduleUuid }),
								...(language === undefined ? {} : { language }),
								caseTypes,
								inputValues: inputValues
									? searchInputValuesToWire(inputValues)
									: undefined,
								excludedOwnerIdsExpression,
								parentCase,
								page:
									pageOffset === undefined || pageLimit === undefined
										? undefined
										: { offset: pageOffset, limit: pageLimit },
								...(automaticSelection && { automaticSelection }),
								viewerTimeZone: viewerTimeZone(),
								personaUuid,
								...(search && { search }),
								...(defaultSearch && { defaultSearch }),
								...(retainSearchResult &&
									searchSubmission !== undefined && {
										searchSubmission,
										...(previewRun !== undefined && { previewRun }),
									}),
								...(journal !== undefined && {
									deviceJournal: {
										run: journal.run,
										generation: journal.generation,
										last: journal.last,
									},
								}),
								...(androidLookupReceipt !== undefined && {
									androidLookupReceipt,
									androidLookupDisplay,
									androidLookupCommand,
									androidLookupOpening,
									androidLookupSelectedCases,
									androidPriorLookupReceipts,
									androidLookupProfile,
									previewRun,
								}),
								...(csqlRuntime !== undefined && { csqlRuntime }),
								...(chosenCaseIds !== undefined && { chosenCaseIds }),
								...(sortChoice !== undefined &&
									sortChoice.picks.length > 0 && { sortChoice }),
								...(filterBeforeSort && { filterBeforeSort: true as const }),
								...(orderDrawLoad && { orderDrawLoad }),
								viewerLocation: readsHere
									? viewerPositionStore.getState().takeForListRead()
									: null,
								device: withNavigationWidth(device),
							}),
						}),
					},
		loading: {
			kind: "cases",
			key: requestIdentity,
			value: { kind: "loading" },
		},
		toError: (err) => ({
			kind: "cases",
			key: requestIdentity,
			value: {
				kind: "error",
				message: err instanceof Error ? err.message : "Failed to load cases.",
			},
		}),
		keepStale: (prev) =>
			prev.key === requestIdentity &&
			(prev.value.kind === "rows" || prev.value.kind === "empty"),
		paused: args.outgoing,
		reloadToken,
	});
	const prior = resource.state;
	const priorOrderRows =
		prior.key === requestIdentity &&
		(prior.sortChoice !== sortChoice || prior.filterRedraw !== filterRedraw) &&
		prior.value.kind === "rows"
			? prior.value.rows
			: undefined;
	// A Web Apps filter edit can draw fresh values even with the same sort.
	// Reusing the old ties on Clear can report a comparison the new draw
	// skips. The first keystroke can also reach a deferred failure on a
	// previously unfiltered page, before any peer groups were requested.
	const staleComparisons = useMemo(
		() =>
			priorOrderRows?.some(
				(row) =>
					row.sortPeers !== undefined ||
					row.invalidWaits?.length ||
					row.replayLimits?.length,
			),
		[priorOrderRows],
	);
	const state: LoadingState<LoadCasesResult> =
		!ready || (args.outgoing && resource.state.key !== requestIdentity)
			? { kind: "idle" }
			: resource.state.key === requestIdentity && !staleComparisons
				? resource.state.value
				: { kind: "loading" };
	const queryConstraintSource =
		state.kind === "rows" || state.kind === "empty"
			? state.constraintSource
			: "unconstrained";
	return {
		state,
		waitingForOrder: priorOrderRows !== undefined,
		waitingForAnswers:
			(state.kind === "rows" || state.kind === "empty") &&
			!shallow(prior.inputValues, inputValues),
		fetching: resource.fetching,
		reload: resource.reload,
		queryConstraintSource,
	};
}

/**
 * Subscribe to the reachable, unfiltered population size for one case type.
 * Unlike a Results query, this count never carries the module's authored
 * filter. The optional selected parent is runtime population scope, not an
 * authored filter: it keeps a nested Results probe aligned with the exact
 * direct non-extension children the paired row query can reach.
 */
/**
 * The shared per-`(appId, caseType)` keyed-resource scaffolding under
 * `useCaseCount` and `useParkedValues`: one Server Action call keyed
 * by the pair, re-fired by the shared case-data revision, keeping the
 * last settled value on screen through refetches (`settledKind`
 * names the success arm worth keeping) — and rendering `loading`
 * rather than a stale different-pair result when the identity moves.
 */
/**
 * One in-flight Server Action call per `(runtime provenance, scopeEpoch,
 * resource variant, appId, caseType, revision)`. Subscribers inside one
 * authorized runtime generation share the call; a remounted runtime or a
 * Project boundary never adopts another generation's promise. The Case data
 * badge and the review screen both list the same pair, and a shared
 * invalidation bumps both mounts in the same commit — without this,
 * each fires its own identical call. Entries evict on settle, so a
 * later explicit reload (same key, empty map) always refetches.
 */
const inFlightPerCaseTypeCalls = new Map<string, Promise<unknown>>();
function dedupedPerCaseTypeCall<T>(
	key: string,
	run: () => Promise<T>,
): Promise<T> {
	const existing = inFlightPerCaseTypeCalls.get(key);
	if (existing !== undefined) return existing as Promise<T>;
	const promise = run().finally(() => {
		inFlightPerCaseTypeCalls.delete(key);
	});
	inFlightPerCaseTypeCalls.set(key, promise);
	return promise;
}

function usePerCaseTypeResource<T extends { kind: string }>(args: {
	appId: string | undefined;
	caseType: string | undefined;
	fetcher: (ids: { appId: string; caseType: string }) => Promise<T>;
	settledKind: T["kind"];
	/** Distinguishes callers whose fetchers differ beyond (appId,
	 * caseType) — the count's includeHeld variants, the connection name a
	 * missing-connection count measures. It is part of the REQUEST
	 * IDENTITY, not only the in-flight dedupe key: concurrent mounts of
	 * different variants must never share one call, and a variant that
	 * changes while mounted must re-fire and read `loading` in between
	 * rather than showing the previous variant's settled number as if it
	 * answered the new question. */
	variant?: string;
	errorMessage: string;
}): {
	state: LoadingState<T>;
	fetching: boolean;
	reload: () => Promise<void>;
} {
	const { appId, caseType, fetcher, settledKind, variant, errorMessage } = args;
	const scopeEpoch = useProjectScopeEpoch();
	const runtimeScopeId =
		useReconcilerContext()?.projectScopeId ?? "provider-light";
	const accessPhase = useAccessPhase();
	const caseDataRevision = useCaseDataRevision(appId, caseType);
	const ready = Boolean(appId && caseType && accessPhase === "authorized");
	const requestIdentity = ready
		? `${runtimeScopeId}\u0000${scopeEpoch}\u0000${appId}\u0000${caseType}\u0000${variant ?? ""}`
		: "";
	const reloadToken = useMemo(
		() => [requestIdentity, caseDataRevision],
		[requestIdentity, caseDataRevision],
	);
	interface KeyedState {
		readonly kind: "per-case-type";
		readonly key: string;
		readonly value: LoadingState<T>;
	}
	const resource = useReloadableResource<KeyedState>({
		prepare: () =>
			!ready || !appId || !caseType
				? {
						notReady: {
							kind: "per-case-type",
							key: "",
							value: { kind: "idle" },
						},
					}
				: {
						fetch: async () => ({
							kind: "per-case-type" as const,
							key: requestIdentity,
							value: await dedupedPerCaseTypeCall(
								`${settledKind}\u0000${requestIdentity}\u0000${caseDataRevision}`,
								() => fetcher({ appId, caseType }),
							),
						}),
					},
		loading: {
			kind: "per-case-type",
			key: requestIdentity,
			value: { kind: "loading" },
		},
		toError: (err) => ({
			kind: "per-case-type" as const,
			key: requestIdentity,
			value: {
				kind: "error",
				message: err instanceof Error ? err.message : errorMessage,
			} as LoadingState<T>,
		}),
		keepStale: (prev) =>
			prev.key === requestIdentity && prev.value.kind === settledKind,
		reloadToken,
	});
	return {
		state: !ready
			? { kind: "idle" }
			: resource.state.key === requestIdentity
				? resource.state.value
				: { kind: "loading" },
		fetching: resource.fetching,
		reload: resource.reload,
	};
}

export function useCaseCount(args: {
	appId: string | undefined;
	caseType: string | undefined;
	/** Exact selected-parent scope for a nested running Results probe. */
	parentCase?: ParentCaseSelection;
	/** The builder's Case data manager passes true — the full stored
	 * population it governs; the running app's probes leave it unset. */
	includeHeld?: boolean;
}): {
	state: LoadingState<LoadCaseCountResult>;
	fetching: boolean;
	reload: () => Promise<void>;
} {
	const includeHeld = args.includeHeld === true;
	const parentCase = args.parentCase;
	return usePerCaseTypeResource<LoadCaseCountResult>({
		appId: args.appId,
		caseType: args.caseType,
		fetcher: (ids) => loadCaseCountAction({ ...ids, includeHeld, parentCase }),
		// The variant is part of the dedupe identity — the manager's
		// population count (held included) and the running list's
		// empty-state probe (held excluded) may mount concurrently and
		// must never share one in-flight result.
		settledKind: "count",
		variant:
			parentCase === undefined
				? includeHeld
					? "held-included"
					: undefined
				: `selected-parents:${parentCaseSelectionKey(parentCase)}\u0000held:${includeHeld}`,
		errorMessage: "Failed to count cases.",
	});
}

/**
 * Subscribe to how many cases of one type carry NO connection with the
 * given name — the measurement the grouping surface states beside its
 * "cases with no connection land in one group" line.
 *
 * The identifier rides the resource variant, so changing the connection
 * name re-fires the read and shows `loading` in between rather than
 * presenting the previous name's answer as this one's. `idle` while the
 * caller has no identifier to ask about: unknown stays unknown, and a
 * count of zero is a measured fact the surface must be able to say.
 */
export function useMissingConnectionCount(args: {
	appId: string | undefined;
	caseType: string | undefined;
	identifier: string | undefined;
	test?: CaseTileConnectionTest;
	predicates?: readonly CaseTileConnectionPredicate[];
}): {
	state: LoadingState<LoadCaseCountResult>;
	fetching: boolean;
	reload: () => Promise<void>;
} {
	const identifier = args.identifier;
	return usePerCaseTypeResource<LoadCaseCountResult>({
		appId: args.appId,
		caseType: identifier === undefined ? undefined : args.caseType,
		fetcher: (ids) =>
			loadMissingConnectionCountAction({
				...ids,
				identifier: identifier ?? "",
				test: args.test,
				predicates: args.predicates,
			}),
		settledKind: "count",
		variant: `missing-connection:${JSON.stringify([identifier, args.test, args.predicates])}`,
		errorMessage: "Failed to count cases.",
	});
}

/**
 * Subscribe to a single case row — plus its ancestor chain, walked
 * server-side — for case-loading forms and canonical Details URLs. `idle` for any undefined id
 * (URL not yet parsed; registration / survey /
 * followup-without-case) — `idle` reads cleaner than `loading`
 * because the action is simply not applicable.
 *
 * A Details caller supplies `caseListConfig` and the live `caseTypes`
 * catalog to request calculated display projections for this one row.
 * Form callers omit them. Projection references are part of the keyed
 * result identity so a live config/catalog edit cannot render an older
 * calculated map for one frame while the replacement read starts.
 */
export function useCaseData(args: {
	appId: string | undefined;
	caseType: string | undefined;
	caseId: string | undefined;
	/** Selected nested-menu parent whose direct non-extension case-index
	 * population contains this row. */
	parentCase?: ParentCaseSelection;
	/** Parent hops the form's refs can address —
	 *  `reachableCaseTypes(...).length - 1`. Bounds the server-side
	 *  ancestor walk. */
	ancestorDepth: number;
	/** Optional one-row display projection for canonical Details URLs. */
	caseListConfig?: CaseListConfig;
	language?: string;
	/** Exact live document and menu that own the calculated projection. */
	blueprint?: BlueprintDoc;
	moduleUuid?: string;
	selectionMenuUuid?: string;
	/** Live compiler catalog paired with `caseListConfig`. */
	caseTypes?: readonly CaseType[];
	/** The review surface's View case dialog reads a HELD case by
	 * design; running-app callers leave this unset. */
	includeHeld?: boolean;
	/** True for the running app's screens — they may only open a case the
	 * worker's device would hold. Builder chrome leaves it unset and reads
	 * the tenant. */
	deviceScoped?: boolean;
	/** Extra identity from the caller. A device-scoped read depends on the
	 * worker's restore, whose inputs live in the document and in the place
	 * tree rather than in any argument here — `useRestoreScopeKey` signs them
	 * and the running surfaces pass it. */
	scopeKey?: string;
	/** A device-scoped read of a case chosen from the Results of a search of
	 *  `moduleUuid`: it reads the case as the search found it. */
	search?: boolean;
	/** The running screen that shows this row's calculated columns: `"detail"`
	 *  for Details, `"list"` for the tile pinned above a form. When that
	 *  screen shows a column that reads `here()`, the read sends the viewer's
	 *  latest position. It is not part of the read's identity: like Android's
	 *  Details, the row does not re-read as the position moves. */
	positionScreen?: "list" | "detail";
	/** The completed search answers of a menu whose forms read the search, which its list and
	 *  detail columns read from the inline query's input instance. */
	searchAnswers?: Readonly<Record<string, string>>;
	resultDetail?: import("../engine/caseDataBindingTypes").SearchResultDetailOpening;
	pinned?: PinnedCaseDisplay;
	detailPage?: DetailRecordPageRequest;
}): {
	state: LoadingState<LoadCaseDataResult>;
	reload: () => Promise<void>;
} {
	const {
		appId,
		caseType,
		caseId,
		parentCase,
		ancestorDepth,
		caseListConfig,
		blueprint,
		moduleUuid,
		selectionMenuUuid,
		caseTypes,
		includeHeld,
		deviceScoped,
		scopeKey = "",
		search = false,
		positionScreen,
		pinned,
		searchAnswers,
		resultDetail,
		detailPage,
		language,
	} = args;
	const journal = useDeviceJournal();
	const searchAnswersKey =
		searchAnswers === undefined ? "" : JSON.stringify(searchAnswers);
	const display = pinned === "tile" ? "list" : (pinned ?? positionScreen);
	const displayMenu = moduleUuid ? blueprint?.modules[moduleUuid] : undefined;
	const sendsPosition =
		deviceScoped === true &&
		display !== undefined &&
		columnsReadHere(
			caseListConfig,
			display,
			undefined,
			resultDetail !== undefined &&
				(selectionMenuUuid === undefined || selectionMenuUuid === moduleUuid),
			displayMenu && moduleFormsReadSearch(displayMenu),
		);
	const scopeEpoch = useProjectScopeEpoch();
	const accessPhase = useAccessPhase();
	const caseDataRevision = useCaseDataRevision(appId, caseType);
	/* The acting worker is part of the read: a Details projection can carry
	 * calculated columns that read the session, so two personas asking for
	 * the same row are two different requests. */
	const personaUuid = usePreviewPersonaUuid();
	const device = usePreviewDevice();
	const deviceKey = previewDeviceKey(device);
	const ready = Boolean(
		appId && caseType && caseId && accessPhase === "authorized",
	);
	/* Keep the request identity beside its result. A dependency change renders
	 * before this hook's effect can set `loading`; returning a row from the prior
	 * case/revision for that one render would let a case-loading form submit an
	 * identity that has already been replaced. */
	const requestKey = ready
		? `${scopeEpoch}\u0000${appId}\u0000${caseType}\u0000${caseId}\u0000${parentCaseSelectionKey(parentCase)}\u0000${ancestorDepth}\u0000${includeHeld === true}\u0000${deviceScoped === true}\u0000${scopeKey}\u0000${caseDataRevision}\u0000${search}\u0000${deviceKey}\u0000${searchAnswersKey}\u0000${resultDetail?.submission ?? ""}\u0000${resultDetail?.receipt ?? ""}\u0000${resultDetail?.previewRun ?? ""}\u0000${language ?? ""}\u0000${selectionMenuUuid ?? ""}\u0000${detailPage?.tabId ?? ""}\u0000${detailPage?.offset ?? ""}`
		: "";
	const personaRequestKey = ready
		? `${requestKey}\u0000${personaUuid ?? "me"}\u0000${pinned ?? ""}`
		: "";
	const reloadToken = useMemo(
		() => [
			personaRequestKey,
			caseListConfig,
			caseTypes,
			blueprint,
			moduleUuid,
			journal,
		],
		[
			personaRequestKey,
			caseListConfig,
			caseTypes,
			blueprint,
			moduleUuid,
			journal,
		],
	);
	interface KeyedCaseDataState {
		readonly kind: "case-data";
		readonly key: string;
		readonly caseListConfig: CaseListConfig | undefined;
		readonly caseTypes: readonly CaseType[] | undefined;
		readonly blueprint: BlueprintDoc | undefined;
		readonly moduleUuid: string | undefined;
		readonly value: LoadingState<LoadCaseDataResult>;
	}
	const deviceJournal =
		deviceScoped === true && journal !== undefined
			? { run: journal.run, generation: journal.generation, last: journal.last }
			: undefined;
	const detailArguments: [
		language?: string,
		selectionMenuUuid?: string,
		resultDetail?: typeof resultDetail,
		deviceJournal?: DeviceJournal,
		detailPage?: DetailRecordPageRequest,
		pinned?: PinnedCaseDisplay,
	] =
		pinned !== undefined
			? [
					language,
					selectionMenuUuid,
					resultDetail,
					deviceJournal,
					detailPage,
					pinned,
				]
			: detailPage !== undefined
				? [language, selectionMenuUuid, resultDetail, deviceJournal, detailPage]
				: deviceJournal !== undefined
					? [language, selectionMenuUuid, resultDetail, deviceJournal]
					: resultDetail !== undefined
						? [language, selectionMenuUuid, resultDetail]
						: language === undefined && selectionMenuUuid === undefined
							? []
							: [language, selectionMenuUuid];
	const resource = useReloadableResource<KeyedCaseDataState>({
		prepare: () =>
			!ready || !appId || !caseType || !caseId
				? {
						notReady: {
							kind: "case-data",
							key: "",
							caseListConfig,
							caseTypes,
							blueprint,
							moduleUuid,
							value: { kind: "idle" },
						},
					}
				: {
						fetch: async () => ({
							kind: "case-data" as const,
							key: personaRequestKey,
							caseListConfig,
							caseTypes,
							blueprint,
							moduleUuid,
							value: await loadCaseDataAction(
								appId,
								caseType,
								caseId,
								ancestorDepth,
								caseListConfig,
								caseTypes,
								viewerTimeZone(),
								includeHeld,
								personaUuid,
								deviceScoped,
								parentCase,
								blueprint === undefined
									? undefined
									: toRscSerializableDoc(blueprint),
								moduleUuid,
								search,
								sendsPosition
									? viewerPositionStore.getState().latestLocation()
									: null,
								withNavigationWidth(device),
								searchAnswers,
								...detailArguments,
							),
						}),
					},
		loading: {
			kind: "case-data",
			key: personaRequestKey,
			caseListConfig,
			caseTypes,
			blueprint,
			moduleUuid,
			value: { kind: "loading" },
		},
		toError: (err) => ({
			kind: "case-data",
			key: personaRequestKey,
			caseListConfig,
			caseTypes,
			blueprint,
			moduleUuid,
			value: {
				kind: "error",
				message: err instanceof Error ? err.message : "Failed to load case.",
			},
		}),
		keepStale: () => false,
		reloadToken,
	});

	if (!ready) return { state: { kind: "idle" }, reload: resource.reload };
	return {
		state:
			resource.state.key === personaRequestKey &&
			resource.state.caseListConfig === caseListConfig &&
			resource.state.caseTypes === caseTypes &&
			resource.state.blueprint === blueprint &&
			resource.state.moduleUuid === moduleUuid
				? resource.state.value
				: { kind: "loading" },
		reload: resource.reload,
	};
}

/**
 * Curried action callback for the "Generate sample data" button.
 * The hook owns no loading state — the consuming component owns
 * pressed-state and toast UX. A fresh closure per render is fine for
 * a one-shot button callback, so it is intentionally not memoized.
 *
 * `caseType` is the live `CaseType` definition (the generator reads
 * its property declarations), passed straight through — the hook never
 * ships the whole blueprint.
 */
export function usePopulateSampleCases(args: {
	appId: string | undefined;
	caseType: CaseType | undefined;
}): () => Promise<PopulateSampleCasesResult> {
	const { appId, caseType } = args;
	const authority = useProjectActionAuthority();
	const personaUuid = usePreviewPersonaUuid();

	return async () => {
		const operationEpoch = authority.capture();
		if (!appId || !caseType) {
			return {
				kind: "error",
				message: "App or case type not yet available.",
			};
		}
		if (operationEpoch === null) {
			return { kind: "error", message: "Project access is refreshing." };
		}
		const result = await populateSampleCasesAction(
			appId,
			caseType,
			personaUuid,
		);
		if (result.kind === "ok" && authority.isCurrent(operationEpoch))
			invalidateCaseData(appId, caseType.name);
		return result;
	};
}

/**
 * Curried action callback for the "Reset sample data" affordance.
 * Mirror of `usePopulateSampleCases` over `resetSampleCasesAction` —
 * delete the existing rows for the bound `(appId, caseType)` and
 * regenerate a fresh population in one atomic case-store transaction.
 * The consuming component owns pressed-state, the confirmation
 * dialog, and toast UX.
 *
 * Not memoized for the same reason `usePopulateSampleCases` isn't —
 * a fresh closure per render is fine for a one-shot button callback —
 * and it likewise passes the live `CaseType` definition straight
 * through, never the whole blueprint.
 */
export function useResetSampleCases(args: {
	appId: string | undefined;
	caseType: CaseType | undefined;
}): () => Promise<PopulateSampleCasesResult> {
	const { appId, caseType } = args;
	const authority = useProjectActionAuthority();
	const personaUuid = usePreviewPersonaUuid();

	return async () => {
		const operationEpoch = authority.capture();
		if (!appId || !caseType) {
			return {
				kind: "error",
				message: "App or case type not yet available.",
			};
		}
		if (operationEpoch === null) {
			return { kind: "error", message: "Project access is refreshing." };
		}
		const result = await resetSampleCasesAction(appId, caseType, personaUuid);
		if (result.kind === "ok" && authority.isCurrent(operationEpoch))
			invalidateCaseData(appId, caseType.name, "replacement");
		return result;
	};
}

/**
 * Subscribe to a case type's kept values. One list serves every
 * representation — the review screen renders the entries; the Case
 * data badge + popover section derive their active count and property
 * names from the same state — and all of them ride the shared
 * per-type revision, so a restore/replace/dismiss (or any case-data
 * write, including a schema conversion's park) refreshes each
 * surface without manual reloads. Mirrors `useCaseCount`'s
 * keyed-state shape: a stale settle for a different `(app, type)`
 * renders as `loading`, never as the wrong list.
 */
export function useParkedValues(args: {
	appId: string | undefined;
	caseType: string | undefined;
}): {
	state: LoadingState<LoadParkedValuesResult>;
	fetching: boolean;
	reload: () => Promise<void>;
} {
	return usePerCaseTypeResource<LoadParkedValuesResult>({
		...args,
		fetcher: loadParkedValuesAction,
		settledKind: "entries",
		errorMessage: "Couldn't load the data to review.",
	});
}

/**
 * Curried action callback for the review screen's Restore (single
 * and restore-all). Any success invalidates the shared per-type
 * revision — restored values changed case rows AND the entry list.
 * The consuming component owns pressed-state and toast UX, like the
 * sample-data hooks.
 */
export function useRestoreParkedValues(args: {
	appId: string | undefined;
	caseType: string | undefined;
}): (ids: string[]) => Promise<RestoreParkedValuesResult> {
	const { appId, caseType } = args;
	const authority = useProjectActionAuthority();
	return async (ids) => {
		const operationEpoch = authority.capture();
		if (!appId || !caseType) {
			return { kind: "error", message: "App or case type not yet available." };
		}
		if (operationEpoch === null) {
			return { kind: "error", message: "Project access is refreshing." };
		}
		const result = await restoreParkedValuesAction({ appId, ids });
		if (result.kind === "restored" && authority.isCurrent(operationEpoch))
			invalidateCaseData(appId, caseType);
		return result;
	};
}

/**
 * Curried action callback for Dismiss / bulk dismiss and the undo
 * toast's un-dismiss. Invalidation keeps the badge count and the
 * Dismissed filter's tallies honest everywhere at once.
 */
export function useSetParkedValuesDismissed(args: {
	appId: string | undefined;
	caseType: string | undefined;
}): (
	ids: string[],
	dismissed: boolean,
) => Promise<SetParkedValuesDismissedResult> {
	const { appId, caseType } = args;
	const authority = useProjectActionAuthority();
	return async (ids, dismissed) => {
		const operationEpoch = authority.capture();
		if (!appId || !caseType) {
			return { kind: "error", message: "App or case type not yet available." };
		}
		if (operationEpoch === null) {
			return { kind: "error", message: "Project access is refreshing." };
		}
		const result = await setParkedValuesDismissedAction({
			appId,
			ids,
			dismissed,
		});
		if (result.kind === "toggled" && authority.isCurrent(operationEpoch))
			invalidateCaseData(appId, caseType);
		return result;
	};
}

/**
 * Curried action callback for the Replace editor's "Save to case". The
 * typed `invalid-value` arm stays with the caller for inline
 * rendering; only a successful replacement invalidates.
 */
export function useReplaceParkedValue(args: {
	appId: string | undefined;
	caseType: string | undefined;
}): (id: string, value: JsonValue) => Promise<ReplaceParkedValueResult> {
	const { appId, caseType } = args;
	const authority = useProjectActionAuthority();
	return async (id, value) => {
		const operationEpoch = authority.capture();
		if (!appId || !caseType) {
			return { kind: "error", message: "App or case type not yet available." };
		}
		if (operationEpoch === null) {
			return { kind: "error", message: "Project access is refreshing." };
		}
		const result = await replaceParkedValueAction({ appId, id, value });
		if (result.kind === "replaced" && authority.isCurrent(operationEpoch))
			invalidateCaseData(appId, caseType);
		return result;
	};
}
