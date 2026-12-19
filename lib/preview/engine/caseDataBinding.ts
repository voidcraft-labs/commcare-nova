// lib/preview/engine/caseDataBinding.ts
//
// Server Actions for the running-app view's case-data binding.
// Each action derives the acting `ResolvedPreviewIdentity` at its own
// boundary — never from a client-supplied identity. Persona-aware running
// paths use `resolveAuthorizedPreviewContext`, which proves the signed-in
// member's access before reading the committed blueprint, resolves a persona
// selector from that one authorized snapshot, and binds actor + owner
// explicitly. Member-only paths use `resolvePreviewIdentity` +
// `gatedCaseStore`. Both construct a Project-scoped `withProjectContext`
// store wrapped in `schemaHealingCaseStore` (every individual store call
// self-heals a missing or stale schema row and retries itself once) and
// delegate to an I/O helper in
// `./caseDataBindingHelpers.ts` (server-only) or an error mapper in
// `./caseDataBindingClient.ts` (client-bundle-safe). A membership
// denial surfaces as the IDOR-safe not-found `error` arm. Tests bypass
// the actions and inject a `CaseStore` directly. Centralizing identity
// + membership resolution in these two modules means a change to the
// auth strategy lands in one place.

"use server";

import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import {
	assertAndroidPreviewProject,
	getPreviewSession,
} from "@/lib/auth/androidPreviewSession";
import { getSession } from "@/lib/auth-utils";
import {
	buildCaseTypeMap,
	CASEDB_READING,
	CaptureSubmissionRejectedError,
	CaseNotFoundError,
	CasePropertiesValidationError,
	type CaseQueryReading,
	type CaseStore,
	type JsonValue,
	ParkedValueNotFoundError,
	type RestoreScope,
	SEARCH_READING,
	ViewerTimeZoneUnreadableError,
} from "@/lib/case-store";
import { TileGroupingAmbiguityError } from "@/lib/case-store/errors";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import {
	editPreviewSelection,
	type PreviewSelectionAudience,
	readPreviewSelectionPage,
	readSealedPreviewSelection,
} from "@/lib/case-store/postgres/previewCaseSelections";
import { prepareCaptureSubmissionBytes } from "@/lib/case-store/postgres/submissionAttachments";
import {
	type CaseSearchRequest,
	CaseSearchUnavailableError,
} from "@/lib/case-store/searchRequest";
import { resolveViewerTimeZone } from "@/lib/case-store/sql/viewerTimeZone";
import { adjudicateSubmissionReceipt } from "@/lib/case-store/submission";
import { requireExpressionContext } from "@/lib/commcare/expressionContext";
import {
	entrySelectionDatumSources,
	formLinkProjectionContext,
} from "@/lib/commcare/formLinkProjection";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import { excludedOwnerClauseWritten } from "@/lib/commcare/suite/case-list/nodesetFilter";
import { readAndroidPreviewCallout } from "@/lib/db/androidPreviewCallouts";
import { AppAccessError } from "@/lib/db/appAccess";
import {
	FormAttachmentWriteRejectedError,
	loadAuthorizedFormSubmissionSnapshot,
} from "@/lib/db/formAttachments";
import {
	previewProjectSpaceFor,
	previewRestoreSettingsForSubmission,
} from "@/lib/deployment/previewSpace";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import {
	extractLookupReferenceOccurrences,
	PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
} from "@/lib/doc/lookupReferences";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	CaseListConfig,
	CasePropertyDataType,
	CaseType,
	PersistableDoc,
	Uuid,
} from "@/lib/domain";
import {
	afterEmptySearchRegistrationFormOf,
	caseListConfigSchema,
	effectiveAppLocalization,
	formLinkEntries,
	ownRecordValue,
	personasOf,
	recordFromEntries,
	searchRuntimeGlobalValidationMessage,
	userPropertySlugsByUuid,
} from "@/lib/domain";
import { blueprintDocSchema } from "@/lib/domain/blueprint";
import { authoredBoundedFlatSelection } from "@/lib/domain/boundedFlatClose";
import {
	type CalloutCommand,
	calloutCommandSchema,
} from "@/lib/domain/calloutCommand";
import { resolveCaseFormContext } from "@/lib/domain/caseFormContext";
import { isAdvancedCaseIndexIdentifier } from "@/lib/domain/caseOperationIdentifiers";
import {
	previewCaseSelectionMaximum,
	STANDARD_CASE_SELECTION_MAXIMUM,
} from "@/lib/domain/caseSelectionLimits";
import {
	type CaseTileConnectionPredicate,
	type CaseTileConnectionTest,
	caseTileConnectionPredicateSchema,
	caseTileConnectionTestSchema,
} from "@/lib/domain/caseTileConnectionTest";
import { hasSearchRecordTabs } from "@/lib/domain/detailTabs";
import { unreadableViewerTimeZoneMessage } from "@/lib/domain/deviceTimeZone";
import type { Expression } from "@/lib/domain/expression";
import { unhandledKindMessage } from "@/lib/domain/expression/errors";
import { caseQueryReadingFor } from "@/lib/domain/expression/temporalType";
import {
	menuWithInheritedCaseSettings,
	routeContainsForm,
} from "@/lib/domain/listedForms";
import type { CaseListDeviceLookup } from "@/lib/domain/modules";
import {
	moduleFormsReadSearch,
	projectSearchOf,
	searchOwnerOverride,
} from "@/lib/domain/modules";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import {
	searchResultDetailColumns,
	showsSearchResultOnDetail,
} from "@/lib/domain/searchResultDetail";
import { CANONICAL_UUID_PATTERN, uuidSchema } from "@/lib/domain/uuid";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	type CaseListSortChoice,
	caseListSortChoiceSchema,
} from "../caseListSortMenu";
import { keepsAndroidSearchTile } from "../pinnedCaseTile";
import { previewPlatformRules, previewSearchResultStorage } from "../platform";
import { startingSearchIsDefaultSearch } from "../registrationReturnSearch";
import { dataRefusalCopy } from "../runtimeMessages";
import { INLINE_SEARCH_REFRESH_REQUIRED } from "../searchClaims";
import { androidCalloutInstanceScope } from "./androidCalloutInstanceScope";
import {
	androidCompanionListFrame,
	androidCompanionListFrameTexts,
	lookupArgumentsReadSearchResults,
	lookupReadsEarlierCompanionResults,
} from "./androidCompanionProtocol";
import {
	androidCalloutRecordKey,
	androidListLookupResult,
	rankAndroidCalloutFormulaRows,
} from "./androidListLookup";
import {
	androidSearchResultColumns,
	prepareAuthorizedAndroidSearchResultPage,
	projectAuthorizedAndroidSearchResultColumns,
} from "./androidSearchResultColumns";
import { validateCaptureSubmissionProjection } from "./captureSubmissionValidation";
import {
	mapFilterPreviewError,
	mapPopulateSampleCasesError,
	mapSubmitFormError,
} from "./caseDataBindingClient";
import {
	buildSubmissionOperationProgram,
	buildSubmissionReceiptIdentity,
	type CaseStoreOrder,
	collectConfigLookupTableIds,
	gatedCaseStore,
	gatedCaseStoreWithScope,
	loadExpressionLookupData,
	loadLookupDefinitionsFor,
	loadLookupTableSchemas,
	normalizeCaseListPage,
	projectedSearchColumns,
	readCaseData,
	readCaseDatabaseSnapshot,
	readCases,
	readDetailRecordsPage,
	readFilterPreview,
	resetSampleCases,
	runningCaseSelectionQuery,
	sampleParentLink,
	seedSampleCases,
	submissionEnvelopeArgs,
} from "./caseDataBindingHelpers";
import { reportUnexpectedActionError } from "./caseDataBindingTelemetry";
import type {
	ClaimSearchedCasesResult,
	ConversionImpactResult,
	CountClaimedCasesResult,
	DetailRecordPageRequest,
	LegacySingleCaseSubmissionMutation,
	LoadCaseCountResult,
	LoadCaseDataResult,
	LoadCasesResult,
	LoadFilterPreviewResult,
	LoadParkedValuesResult,
	LoadPersonaOwnedCaseCountResult,
	ParentCaseSelection,
	PinnedCaseDisplay,
	PopulateSampleCasesResult,
	ReleaseClaimedCasesResult,
	ReplaceParkedValueResult,
	RestoreParkedValuesResult,
	SetParkedValuesDismissedResult,
	SubmissionMutation,
	SubmissionResult,
	SubmissionWireMutation,
} from "./caseDataBindingTypes";
import { overlayCaseDatabasePatch } from "./caseDatabasePatch";
import {
	previewCaseListOrderLocale,
	previewCaseStoreOrder,
} from "./caseListOrder";
import { encodeCaseReply } from "./casePropertyTransport";
import { completedSearchRequest } from "./completedSearchRequest";
import { previewDataRefusalSubject } from "./dataRefusal";
import { SearchInputValuesError } from "./dateRangeInputValidation";
import type { DeviceJournal } from "./deviceJournal";
import {
	caseListStepSession,
	earlierCaseListSelections,
	type PriorAndroidListLookup,
} from "./entrySessionData";
import {
	EvaluationDeadlineError,
	withEvaluationDeadline,
} from "./evaluationDeadline";
import { expressionReadsPlaces } from "./expressionCaseReads";
import { STANDING_SEARCH_CHANGED } from "./formOpeningMessages";
import {
	type AndroidLookupOpening,
	androidLookupOpeningSchema,
	type FormSearchFrameReference,
	formNeedsOpeningEvidence,
	formReadsStartingTime,
	formSearchFrameReferencesSchema,
} from "./formOpeningSnapshot";
import { formNeedsWorkerHistory } from "./formWorkerHistory";
import type { PreviewSearchSessionValues } from "./identity";
import {
	previewAsMe,
	previewAsPersona,
	previewSessionValues,
	type ResolvedPreviewIdentity,
	withoutWorkerProfileRecords,
} from "./identity";
import { canQueueLinks } from "./pendingLinks";
import {
	defaultPreviewDevice,
	type PreviewDevice,
	previewDeviceInput,
	withRecordedWorkerRestore,
} from "./previewDevice";
import { mayReturnToPrevious, previousTaskRecordChoices } from "./previousTask";
import {
	previewCaseStoreBindings,
	type SearchInputValues,
	type SearchInputValuesWire,
	searchInputInstanceValues,
	searchInputValuesFromWire,
} from "./runtimeBindings";
import { matchesSavedSearchRanges } from "./savedSearchRanges";
import {
	type ClaimPriorSelection,
	claimAccessRefusal,
	claimPriorSelectionsSchema,
	SearchChoiceUnavailable,
	type SearchClaimSource,
	searchClaimFailure,
	searchClaimInputSchema,
	searchClaimMemberships,
	searchClaimSourceSchema,
} from "./searchClaimSelection";
import {
	parseChosenCaseIds,
	parseSearchCsqlRuntimeWire,
	SEARCH_CSQL_UNEVALUATED_MESSAGE,
	type SearchCsqlRuntimeWire,
	searchCsqlForRead,
	searchCsqlRejected,
} from "./searchCsqlRuntime";
import { readSearchAnswerKey } from "./searchDraftKeys";
import {
	evaluatePreviewSearchExpression,
	type PreviewSearchEnvironment,
	parseExcludedOwnerIds,
	searchConstraintsReadRestoredCases,
} from "./searchExpressionEvaluation";
import {
	searchFindsNothing,
	searchInputRuntimeGlobalError,
	searchInputRuntimeQuoteErrors,
	searchInputSubmissionErrors,
} from "./searchInputValidation";
import {
	hasSubmittedSearchResultAnswers,
	searchResultDetailProjection,
	submittedSearchResultDetailAnswers,
} from "./searchResultDetailProjection";
import {
	keepSearchResult,
	keepSearchResultDetail,
	readKeptSearchResult,
	readKeptSearchResultDetailFrame,
	SearchDetailFrameTooLarge,
	searchDocumentDigest,
} from "./searchResultReceipt";
import {
	detailSearchSnapshot,
	readSearchResultsSnapshot,
	searchResultsSnapshotFromInstance,
} from "./searchResultsSnapshot";
import { drawnSearchInputs } from "./searchRunState";
import { serverPreviewDataRefusalOf } from "./serverDataRefusal";
import type { ServerSearchWorld } from "./serverSearchRead";
import {
	openingCarryScope,
	previousChoicesDigest,
	requestedReceiptRun,
	verifyFormOpening,
	verifyFormOpeningEntry,
	verifyReceiptRunTransition,
} from "./signedFormOpening";
import {
	SUBMISSION_CHECK_TOO_LONG_MESSAGE,
	submissionRequestBudgetMs,
} from "./submissionReplayLimit";
import { readSubmissionSearchFrames } from "./submissionSearchFrames";
import { submittedDeviceCaseRead } from "./submittedDeviceCaseRead";
import type { ViewerLocation } from "./viewerLocation";
import { unpackSubmissionWorkerHistory } from "./workerHistoryArchive";
import { workerLocationFixture } from "./workerLocationFixture";
import { readPreviewLookup } from "./workerLookupScope";
import type {
	CaseDatabaseSnapshot,
	LoadCaseDatabaseSnapshotResult,
	LoadSearchResultsSnapshotResult,
	SearchResultsSnapshot,
} from "./xpathInstances";
import {
	formReadsSearchScore,
	searchSnapshotSelectableIds,
} from "./xpathInstances";

// Errors thrown by the case-store layer are caught and mapped to
// the `{ kind: "error" }` arm so an unhandled throw never tears
// down Next's RSC tree.

/**
 * Keep only the persisted keys of a document as it comes over the wire (the
 * same keys `toPersistableDoc` keeps), dropping the in-memory `fieldParent`
 * reverse index it carries: the persisted `blueprintDocSchema` is strict and
 * would reject the undeclared key. A non-object input (a malformed wire
 * payload: `null`, `undefined`, a bare string) passes through untouched so the
 * caller's strict `safeParse` reports it as the typed `invalid-blueprint` arm.
 */
function stripDerivedFieldParent(blueprint: unknown): unknown {
	if (typeof blueprint !== "object" || blueprint === null) return blueprint;
	return Object.fromEntries(
		Object.entries(blueprint).filter(
			([key, value]) =>
				Object.hasOwn(blueprintDocSchema.shape, key) && value !== undefined,
		),
	);
}

/** The live document a read names, as the server reads it; undefined when
 * the payload is no document. */
function candidateDocument(blueprint: unknown): BlueprintDoc | undefined {
	const parsed = blueprintDocSchema.safeParse(
		stripDerivedFieldParent(blueprint),
	);
	return parsed.success ? hydratePersistedBlueprint(parsed.data) : undefined;
}

/** A live list is evaluated against its exact candidate document. Membership and
 * worker identity are independently resolved from the saved app before this
 * read-only candidate reaches any expression or data query. A search's
 * response may be kept under that document's digest, as what its settings
 * find, so for a search (`exact`) each setting the read runs on is that
 * module's own, and one left out stands only for one the module lacks. */
function candidateSearchEnvironment(args: {
	blueprint?: BlueprintDocShape;
	moduleUuid?: string;
	caseType: string;
	caseListConfig?: CaseListConfig;
	excludedOwnerIdsExpression?: Expression;
	exact: boolean;
}):
	| { ok: true; environment: PreviewSearchEnvironment }
	| { ok: false; message: string } {
	const doc = candidateDocument(args.blueprint);
	if (doc === undefined || args.moduleUuid === undefined)
		return {
			ok: false,
			message:
				"We couldn't match these settings to the current app. Reload the app and try again.",
		};
	const module = doc.modules[args.moduleUuid];
	/* Outside a search, a setting left out is one the read does not apply. */
	const differs = (supplied: unknown, own: unknown) =>
		supplied === undefined
			? args.exact && own !== undefined
			: own === undefined ||
				canonicalJsonDigest(supplied) !== canonicalJsonDigest(own);
	if (
		module === undefined ||
		module.caseType !== args.caseType ||
		differs(args.caseListConfig, module.caseListConfig) ||
		differs(
			args.excludedOwnerIdsExpression,
			module.caseSearchConfig?.excludedOwnerIds,
		)
	)
		return {
			ok: false,
			message:
				"These settings changed while the cases were loading. Try again.",
		};
	return { ok: true, environment: { doc, moduleUuid: module.uuid } };
}

/**
 * Load every case row of a case type for the running-app view.
 *
 * The running-app case list renders the module's authored
 * `caseListConfig.columns`, including `kind: "calculated"` columns
 * — `readCases` threads each calc-arm column's expression into the
 * single `caseStore.query` call so calc expressions evaluate at
 * the SQL layer. Sort directives on each column thread through
 * `buildCaseStoreSortKeys` so the running-app rows arrive in the
 * same order CCHQ would render them.
 *
 * The args are optional. Callers without a `caseListConfig`
 * (registration / case-loading-form lookups, ad-hoc row inspection)
 * receive rows with an empty `calculated: {}` map per row —
 * `evaluateColumnValue` reads cleanly because any calc-keyed
 * lookup returns `undefined`.
 *
 * `inputValues` carries the running-app search form's per-input
 * value bag as a plain object ({@link SearchInputValuesWire}, not a
 * `Map`) — `composeRuntimeFilter` translates it into the input-driven
 * predicate contribution, which AND-composes with the unified
 * `caseListConfig.filter` slot inside `readCases`. Callers not
 * mounting a search form leave it undefined; the helper then skips
 * the runtime-bindings composition entirely.
 *
 * `excludedOwnerIdsExpression` stays authored until this authenticated
 * boundary. Evaluating it here gives `session-context(userid)` the real
 * current worker id, then `readCases` composes the resolved ids into the same
 * Postgres predicate as the always-on filter and submitted prompts.
 *
 * A list or excluded-owner expression comes with its actual live
 * `BlueprintDoc` and `moduleUuid`. After authorizing access and resolving
 * the worker from the saved app, the action parses that candidate and checks
 * that the named module owns the requested settings. Its expression slots,
 * effective case-type catalog and worker-property names therefore come from
 * one snapshot; a rename or retype reaches the expressions and their context
 * together. The candidate never supplies membership or worker identity.
 * Raw-row callers need no document; they may still pass `caseTypes` when
 * a typed property read needs the catalog.
 */
/**
 * The order of a Results read: the order plan of the module the call names,
 * resolved in the validated live candidate that owns the requested list,
 * with its keys' text in the language Preview shows. A call with no list
 * (the selection check by `caseIds`) has no order plan.
 */
function caseStoreOrder(
	doc: BlueprintDoc | undefined,
	args: {
		readonly caseType: string;
		readonly caseListConfig?: CaseListConfig;
		readonly moduleUuid?: string;
		readonly language?: string;
		readonly sortChoice?: CaseListSortChoice;
	},
	platform: PreviewDevice["platform"],
	searched = false,
): CaseStoreOrder | undefined {
	if (
		doc === undefined ||
		args.caseListConfig === undefined ||
		args.moduleUuid === undefined
	) {
		return undefined;
	}
	const mod = doc.modules[args.moduleUuid];
	if (mod === undefined) return undefined;
	return previewCaseStoreOrder(
		{ ...mod, caseType: args.caseType },
		doc,
		args.caseListConfig,
		args.language ?? effectiveAppLocalization(doc.localization).sourceLanguage,
		sortChoiceOf(args.sortChoice),
		searched && !moduleFormsReadSearch(mod) ? "search" : "case",
		platform,
	);
}

/** The Sort by choice a read sends, where it is one; anything else keeps the
 *  list's own order. */
function sortChoiceOf(value: unknown): CaseListSortChoice | undefined {
	if (value === undefined) return undefined;
	const parsed = caseListSortChoiceSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/**
 * The reading of a read that names its module, for a surface not standing at
 * a device (the review dialog's Details): its effective Search decides
 * (`caseQueryReadingFor`). A read with no module (a raw-row read for a
 * form's case, the selection check by id) is a device's casedb read.
 */
function environmentReading(
	environment: PreviewSearchEnvironment | undefined,
): CaseQueryReading {
	const module =
		environment === undefined
			? undefined
			: environment.doc.modules[environment.moduleUuid];
	return module === undefined ? CASEDB_READING : caseQueryReadingFor(module);
}

/**
 * What one running read reads and how: a read of a search's population reads
 * HQ's search, then the results instance (`SEARCH_READING`); every other
 * running read is the worker's device, a casedb throughout
 * (`CASEDB_READING`), even in a module whose Search action sits beside its
 * browse list. The reading follows the read, never the module alone.
 */
function runningRead(
	searched: boolean,
	restoreScope: RestoreScope,
	request?: CaseSearchRequest,
):
	| {
			reading: CaseQueryReading;
			searchPopulation: { heldBy: RestoreScope; request?: CaseSearchRequest };
	  }
	| { reading: CaseQueryReading; restoreScope: RestoreScope } {
	// HQ's search reads the Project's open cases, not the restore
	// (`case_search/utils.py::CaseSearchQueryBuilder._get_initial_search_es`).
	return searched
		? {
				reading: SEARCH_READING,
				searchPopulation: {
					heldBy: restoreScope,
					...(request === undefined ? {} : { request }),
				},
			}
		: { reading: CASEDB_READING, restoreScope };
}

/**
 * Whether a running read stands for a search's population: the caller says
 * it reads a search of `moduleUuid` (its Results, or cases chosen from them),
 * and that module, in the document the read is checked against, has an
 * effective Search. A search reads every open case of the Project, which the
 * member may already read in the case workspace, so the caller's word only
 * chooses between two readings the member is entitled to; the module decides
 * whether a search exists to read.
 */
function readsSearchPopulation(
	doc: PersistableDoc | BlueprintDoc | undefined,
	moduleUuid: string | undefined,
	searched: boolean,
): boolean {
	if (!searched || doc === undefined || moduleUuid === undefined) return false;
	const module = ownRecordValue(doc.modules, moduleUuid);
	return module !== undefined && caseQueryReadingFor(module) === SEARCH_READING;
}

/** What a running list read asks: its live document and settings, the
 * worker it reads as and what that worker searched. */
/** A read the worker's time zone decides, which the server cannot read:
 * the screen says so in place of what it reads, with no Try again
 * (`caseDataBindingTypes.ts::ReadErrorResult`). */
function unreadableTimeZoneResult(err: ViewerTimeZoneUnreadableError): {
	readonly kind: "error";
	readonly message: string;
	readonly timeZone: string;
} {
	return {
		kind: "error",
		message: unreadableViewerTimeZoneMessage(err.reported),
		timeZone: err.reported,
	};
}

type RunningCaseReadArgs = {
	appId: string;
	androidLookupReceipt?: string;
	androidLookupDisplay?: "matches" | "all";
	androidLookupCommand?: CalloutCommand;
	androidLookupOpening?: AndroidLookupOpening;
	androidLookupSelectedCases?: Readonly<Record<string, readonly string[]>>;
	androidPriorLookupReceipts?: readonly PriorAndroidListLookup[];
	androidLookupProfile?: Uuid;
	caseType: string;
	/** Exact selected identities for a bounded, authoritative validation read. */
	caseIds?: readonly string[];
	/** The actual live document that owns an expression-bearing list read,
	 *  as the client sent it: read only through `candidateDocument`. */
	blueprint?: BlueprintDocShape;
	caseListConfig?: CaseListConfig;
	inputValues?: SearchInputValuesWire;
	excludedOwnerIdsExpression?: Expression;
	parentCase?: ParentCaseSelection;
	caseTypes?: readonly CaseType[];
	/** Bounded Results window. Omitted by the current unpaged form-selection caller. */
	page?: { offset: number; limit: number };
	/** Native automatic selection reads the whole datum, never a page. */
	automaticSelection?: true;
	/**
	 * The viewer's IANA timezone — drives `format-date` rendering in
	 * calculated columns (device-local parity). Omitted reads UTC; an id the
	 * server cannot read refuses the read (`ViewerTimeZoneUnreadableError`).
	 */
	viewerTimeZone?: string;
	/** Which persona Preview is running as, if any. A SELECTOR — the
	 *  identity itself is resolved server-side from the committed doc. */
	personaUuid?: string;
	/** The device Preview runs on (`previewDevice.ts`), plain JSON, with the
	 *  window width read when the read was made. Checked server-side against
	 *  the committed blueprint. */
	device?: PreviewDevice;
	/** The module in the live candidate that owns the requested list or
	 * excluded-owner expression. The action checks that the supplied settings
	 * match that module before evaluating them or building its order plan. */
	moduleUuid?: string;
	/** The language Preview is showing, which a sort key's option labels
	 *  and interval text read. */
	language?: string;
	/** The read is of a search of the module `moduleUuid` names: the Results
	 *  of a completed search, or a check of cases chosen from them. Submitted
	 *  `inputValues` say the same. */
	search?: boolean;
	/** The search is the menu's default search, run as the list opened:
	 *  its prompts' answers are not sent (`CaseSearchRequest.unsentPrompts`). */
	defaultSearch?: boolean;
	/** Identity of the submitted Search whose response this load serves. */
	searchSubmission?: string;
	/** The physical Preview run that ran this standalone Search. */
	previewRun?: string;
	deviceJournal?: DeviceJournal;
	/** The viewer's latest position, which a calculated column's `here()`
	 *  reads; `null` or omitted while the browser has shared none. It travels
	 *  in this request and the query's bound parameters only, and is never
	 *  stored or logged. */
	viewerLocation?: ViewerLocation | null;
	/** What the device worked out for the search's `_xpath_query` rows
	 *  (`searchCsqlRuntime.ts::evaluateSearchCsqlRuntime`), plain objects. */
	csqlRuntime?: SearchCsqlRuntimeWire;
	/** The case chosen in each menu before the list, by module UUID, which a
	 *  browse list's filter reads (`entrySessionData.ts::caseListStepSession`). */
	chosenCaseIds?: Readonly<Record<string, string>>;
	/** The worker's picks in the list's Sort by
	 *  (`lib/preview/caseListSortMenu.ts`), plain JSON. */
	sortChoice?: CaseListSortChoice;
	/** Formplayer compares matches only. The filter text stays in Preview. */
	filterBeforeSort?: true;
	/** Identifies an Android list load for ordering alone. */
	orderDrawLoad?: string;
};

/** A running read made ready: the store bound to the worker and the read's
 * complete arguments; or the answer it has already reached. */
type AuthorizedPreviewRead = Extract<
	Awaited<ReturnType<typeof resolveAuthorizedPreviewContext>>,
	{ kind: "ready" }
>;

/** Search reads the server population. Its prompt checks, Android columns
 * and companion formulas can also read the worker's device, including
 * writes awaiting Sync. Share one such snapshot within this action only. */
function runningDeviceCases(
	appId: string,
	context: AuthorizedPreviewRead,
	journal: DeviceJournal | undefined,
) {
	let pending: ReturnType<typeof submittedDeviceCaseRead> | undefined;
	let snapshot: Promise<CaseDatabaseSnapshot> | undefined;
	function patch() {
		pending ??= submittedDeviceCaseRead(appId, context, journal);
		return pending;
	}
	async function read() {
		const changes = await patch();
		const restored = await context.store.readDeviceCaseDatabase({
			appId,
			restoreScope: context.restoreScope,
		});
		return changes ? overlayCaseDatabasePatch(restored, changes) : restored;
	}
	return {
		patch,
		load() {
			snapshot ??= read();
			return snapshot;
		},
	};
}

type PreparedRunningCaseRead =
	| {
			readonly kind: "read";
			readonly store: CaseStore;
			readonly read: Parameters<typeof readCases>[1];
			readonly expressionInputValues: SearchInputValues;
			readonly resultColumns: ReturnType<typeof searchResultDetailColumns>;
			readonly templateNaming?: LookupWireNaming;
			readonly environment: PreviewSearchEnvironment | undefined;
			readonly loadDeviceCases: () => Promise<CaseDatabaseSnapshot>;
			readonly context: AuthorizedPreviewRead;
	  }
	| {
			readonly kind: "matched-none";
			readonly answer: Extract<LoadCasesResult, { kind: "empty" }>;
			readonly context: AuthorizedPreviewRead;
			readonly environment: PreviewSearchEnvironment;
			readonly expressionInputValues: SearchInputValues;
	  }
	| Exclude<LoadCasesResult, { kind: "rows" | "empty" }>;

/** Authorize, check the live settings against their module, evaluate the
 * search's checks and its excluded owners, and compose the read. Results and
 * the search snapshot of the forms of a menu whose forms read the search share
 * it, so a form
 * reads exactly the cases Results showed for the same search. */
async function prepareRunningCaseRead(
	args: RunningCaseReadArgs,
	fromStart = false,
): Promise<PreparedRunningCaseRead> {
	// A replay after registration has no widget post. Only a menu's default
	// search also skips prompt errors and leaves prompts out of its request.
	const openingSearch = fromStart || args.defaultSearch;
	const fieldNames = new Set(
		args.caseListConfig?.searchInputs.map(({ name }) => name),
	);
	const inputValues = args.inputValues
		? new Map(
				Array.from(
					searchInputValuesFromWire(args.inputValues),
					([key, value]) => [readSearchAnswerKey(key, fieldNames), value],
				),
			)
		: undefined;
	if (
		args.previewRun !== undefined &&
		inputValues !== undefined &&
		[...inputValues.values()].some((answer) => typeof answer !== "string")
	)
		return {
			kind: "invalid-search",
			message:
				"A Search answer could not be read as text. You can enter it again.",
			repair: "inputs",
		};
	const context = await resolveAuthorizedPreviewContext({
		workerSession: true,
		appId: args.appId,
		personaUuid: args.personaUuid,
		required: "view",
		loadBlueprint: true,
		device: args.device,
	});
	if (context.kind !== "ready") return context;
	const { identity, store, scope, device } = context;
	const rules = previewPlatformRules(device.platform);
	const session = previewSessionValues(identity, device);
	let environment: PreviewSearchEnvironment | undefined;
	if (
		args.caseListConfig !== undefined ||
		args.excludedOwnerIdsExpression !== undefined
	) {
		const candidate = candidateSearchEnvironment({
			...args,
			exact:
				args.search === true ||
				inputValues !== undefined ||
				args.searchSubmission !== undefined,
		});
		if (!candidate.ok)
			return {
				kind: "invalid-search",
				message: candidate.message,
				repair: "settings",
			};
		environment = {
			...candidate.environment,
			replayingSubmission: true,
			...(openingSearch && { openingSearch: true as const }),
		};
	}
	const requireEnvironment = (): PreviewSearchEnvironment => {
		if (environment === undefined)
			throw new Error("A search expression has no owning document and module.");
		return environment;
	};
	const caseTypeSchemas =
		environment === undefined
			? args.caseTypes && args.caseTypes.length > 0
				? new Map(args.caseTypes.map((ct) => [ct.name, ct]))
				: undefined
			: buildCaseTypeMap(environment.doc);
	const searchSession =
		environment === undefined
			? session
			: {
					...session,
					userPropertySlugs: recordFromEntries(
						userPropertySlugsByUuid(environment.doc),
					),
				};
	if (
		!matchesSavedSearchRanges(
			args,
			context,
			args.caseListConfig?.searchInputs ?? [],
			inputValues,
		)
	)
		return {
			kind: "invalid-search",
			repair: "inputs",
			message:
				"The starting dates changed. You can reopen Search or choose both dates.",
		};
	const csqlRuntime = parseSearchCsqlRuntimeWire(args.csqlRuntime);
	const searched = readsSearchPopulation(
		environment?.doc ?? context.blueprint,
		args.moduleUuid,
		args.search === true || inputValues !== undefined,
	);
	/* The case the no-matches form registered: the device shows it by its id
	 * (the wire's return frame), not by the search, so neither the search's
	 * checks nor its rows apply to the read. */
	const keyedSearch =
		searched && args.caseIds !== undefined && args.caseListConfig !== undefined;
	const checksReadCases =
		inputValues !== undefined &&
		args.caseListConfig !== undefined &&
		rules.searchFieldChecks &&
		searchConstraintsReadRestoredCases(args.caseListConfig.searchInputs);
	const deviceCases = runningDeviceCases(
		args.appId,
		context,
		args.deviceJournal,
	);
	const deviceCasePatch = searched ? undefined : await deviceCases.patch();
	if (args.caseListConfig !== undefined && !keyedSearch) {
		/* A runtime value of the search read data the worker's device lacks:
		 * Core refuses the request as it sends it, so the search stops on a
		 * phone. */
		if (csqlRuntime?.dataRefusal !== undefined)
			return {
				kind: "data-refused",
				reason: {
					kind: "empty-instance",
					instanceId: csqlRuntime.dataRefusal.instanceId,
				},
			};
		/* An obligation with no prompt that reads what only the browser holds
		 * (the device's cases, places, a lookup or a session datum) is judged
		 * there, and reaches this read as the search's `refusal`; its message
		 * is the same one the server's own pass gives. */
		if (rules.searchFieldChecks) {
			const refusal =
				searchInputRuntimeGlobalError(
					args.caseListConfig,
					args.caseType,
					inputValues ?? new Map(),
					searchSession,
					requireEnvironment(),
				) ??
				(csqlRuntime?.refusal === undefined
					? undefined
					: searchRuntimeGlobalValidationMessage(csqlRuntime.refusal).message);
			if (refusal !== undefined)
				return {
					kind: "invalid-search",
					message: refusal,
					repair: "settings",
				};
		}
		/* A row whose device value Preview's evaluator could not work out:
		 * answering without it would show cases the device's search would not
		 * find, or hide ones it would. */
		if (csqlRuntime?.unevaluated === true)
			return {
				kind: "invalid-search",
				message: SEARCH_CSQL_UNEVALUATED_MESSAGE,
				repair: "settings",
			};
	}
	if (inputValues !== undefined && args.caseListConfig !== undefined) {
		/* The full pass with the resolved worker. A pattern-bearing required
		 * condition or check stays unjudged here: the server holds no Java
		 * Pattern engine, so Preview's Search screen enforces those in its
		 * XPath worker, the way it alone enforces lookup-bearing ones. */
		const validationEnvironment = requireEnvironment();
		const environment = checksReadCases
			? { ...validationEnvironment, caseDatabase: await deviceCases.load() }
			: validationEnvironment;
		/* The menu's default search sends no prompt's answer and runs past a
		 * prompt's error (Formplayer's `doQuery` with `isDefaultSearch`); a
		 * hidden value's own rejection of what it reads still stops it. */
		const runtimeErrors =
			args.defaultSearch === true && rules.searchFieldChecks
				? searchInputRuntimeQuoteErrors(
						args.caseListConfig,
						args.caseType,
						inputValues,
						searchSession,
						environment,
					)
				: searchInputSubmissionErrors(
						rules,
						args.caseListConfig,
						args.caseType,
						inputValues,
						searchSession,
						environment,
					);
		const firstError = runtimeErrors.values().next().value;
		if (firstError !== undefined) {
			return {
				kind: "invalid-search",
				message: firstError,
				repair: "inputs",
			};
		}
	}
	// A worker can complete this request only in the connected project space.
	// Check the saved module as well as live Builder edits before querying local cases.
	if (
		searched &&
		!keyedSearch &&
		args.moduleUuid &&
		(projectSearchOf(context.blueprint?.modules[args.moduleUuid]) ||
			projectSearchOf(environment?.doc.modules[args.moduleUuid]))
	)
		return { kind: "data-refused", reason: { kind: "project-search" } };
	const chosenCaseIds = parseChosenCaseIds(args.chosenCaseIds);
	// The signed response keeps the same instance that supplied Results,
	// including when the request wrapper short-circuits to no matches.
	// A completed Search with no posted answers still runs its Results
	// calculations. Keep its empty instance separate from request filters.
	const expressionInputValues =
		inputValues === undefined || args.caseListConfig === undefined
			? (inputValues ?? new Map<string, string>())
			: searchInputInstanceValues(
					args.caseListConfig.searchInputs,
					inputValues,
					{
						opening: openingSearch,
						searchAnswerSource: rules.searchAnswerSource,
					},
				);
	/* Lookup carriers: the SQL-bound slots (filter / calc columns /
	 * advanced predicates) compile natively against a rows-free
	 * definitions snapshot; the excluded-owner expression evaluates
	 * scalar-side, so its carriers fold over loaded fixture rows. */
	const lookupDefinitions = await loadLookupDefinitionsFor(
		scope,
		collectConfigLookupTableIds(args.caseListConfig),
	);
	/* HQ compiles every _xpath_query row, even beside a match-none().
	 * A rejected row itself sends no bound for HQ to parse. */
	const searchCsql =
		searched && environment !== undefined && args.caseListConfig !== undefined
			? searchCsqlForRead({
					keyed: keyedSearch,
					doc: environment.doc,
					moduleUuid: environment.moduleUuid,
					caseListConfig: args.caseListConfig,
					wire: csqlRuntime,
					lookupNaming: lookupDefinitions?.naming,
				})
			: undefined;
	if (searchCsql?.nativeRefusal) {
		const inputUuid = searchCsql.nativeRefusalInputUuid;
		const editable =
			inputUuid !== undefined &&
			drawnSearchInputs(args.caseListConfig?.searchInputs ?? [], rules).some(
				(input) => input.uuid === inputUuid,
			);
		return {
			kind: "invalid-search",
			message: searchRuntimeGlobalValidationMessage(searchCsql.nativeRefusal)
				.message,
			repair: editable ? "inputs" : "settings",
		};
	}
	/* A blank value compared where CommCare's search cannot compare one, or
	 * a row whose obligations the device found holding: the exported search
	 * sends `match-none()` and finds nothing, with no message, so Preview
	 * answers the same before reaching the case store. A live edit can keep
	 * the submitted answers but change how a field matches. Recheck guards
	 * over those answers even with recorded device values. The worker's
	 * own reads stay as the device judged them at submission. */
	if (
		args.caseListConfig !== undefined &&
		!keyedSearch &&
		((csqlRuntime !== undefined && searchCsqlRejected(csqlRuntime)) ||
			((rules.searchFieldChecks || searched) &&
				searchFindsNothing(
					args.caseListConfig,
					args.caseType,
					inputValues ?? new Map(),
					searchSession,
					requireEnvironment(),
					{
						sessionIndependentOnly:
							!rules.searchFieldChecks && csqlRuntime !== undefined,
					},
				)))
	) {
		return {
			kind: "matched-none",
			answer: {
				kind: "empty",
				constraintSource:
					inputValues === undefined ? "authored-rules" : "worker-search",
			},
			context,
			environment: requireEnvironment(),
			expressionInputValues,
		};
	}
	const bindings = {
		...previewCaseStoreBindings(
			searchSession,
			rules,
			args.caseListConfig?.searchInputs,
			expressionInputValues,
			args.viewerTimeZone,
			args.viewerLocation ?? null,
			environment?.doc,
		),
		...(chosenCaseIds === undefined ? {} : { chosenCaseIds }),
	};
	const lookupTableSchemas = lookupDefinitions?.schemas;
	// A search with its own owner exclusion sends that one instead of the
	// shared rule (`searchOwnerOverride`); the assigned list keeps the rule.
	const ownerRule =
		searched && searchOwnerOverride(args.caseListConfig) !== undefined
			? undefined
			: args.excludedOwnerIdsExpression;
	const excludedLookupData = await loadExpressionLookupData(scope, [ownerRule]);
	const excludedTypes =
		ownerRule === undefined
			? undefined
			: requireExpressionContext(
					requireEnvironment().doc,
					{
						entity: "module",
						uuid: requireEnvironment().moduleUuid,
						slot: "excluded_owner_ids",
					},
					excludedLookupData?.naming,
				);
	const excludedOwnerIds =
		ownerRule === undefined || excludedTypes === undefined
			? undefined
			: parseExcludedOwnerIds(
					evaluatePreviewSearchExpression(
						ownerRule,
						excludedTypes,
						searchSession,
						inputValues,
						args.caseListConfig?.searchInputs ?? [],
						excludedLookupData,
						undefined,
						environment,
					),
				);
	const authoredExcludedOwnerIds =
		ownerRule === undefined || excludedTypes === undefined
			? undefined
			: parseExcludedOwnerIds(
					evaluatePreviewSearchExpression(
						ownerRule,
						excludedTypes,
						searchSession,
						undefined,
						args.caseListConfig?.searchInputs ?? [],
						excludedLookupData,
					),
				);
	const order = caseStoreOrder(
		environment?.doc ?? context.blueprint,
		args,
		device.platform,
		searched,
	);
	const drawLoad =
		rules.orderDraws === "per-load"
			? uuidSchema.safeParse(args.orderDrawLoad).data
			: undefined;
	/* A device read no value arrived for: the store can't read it, and
	 * answering without it would not be the device's search. */
	if (searchCsql?.unfoldedDeviceRead === true)
		return {
			kind: "invalid-search",
			message: SEARCH_CSQL_UNEVALUATED_MESSAGE,
			repair: "settings",
		};
	// Results, including a selection of the whole population, order the
	// same fields they display. The submitted instance distinguishes an
	// absent answer from a present empty one.
	const resultMenu =
		searched && !keyedSearch && environment
			? environment.doc.modules[environment.moduleUuid]
			: undefined;
	const resultColumns =
		environment &&
		resultMenu &&
		(rules.searchResultCalculations === "returned-records" ||
			rules.searchResultDetailText)
			? searchResultDetailColumns(environment.doc, resultMenu, device.platform)
			: [];
	const resultSearchAnswers =
		rules.searchResultCalculations === "case-read" && resultColumns.length > 0
			? submittedSearchResultDetailAnswers(
					resultColumns,
					expressionInputValues,
					resultMenu?.caseListConfig?.searchInputs,
				)
			: undefined;
	return {
		kind: "read",
		store,
		context,
		environment,
		expressionInputValues,
		resultColumns,
		templateNaming: lookupDefinitions?.naming,
		loadDeviceCases: deviceCases.load,
		read: {
			...(resultSearchAnswers && { resultSearchAnswers }),
			...(deviceCasePatch && !searched && { deviceCasePatch }),
			appId: args.appId,
			caseType: args.caseType,
			tileGrouping: rules.tileGrouping,
			...(environment && {
				searchResultStorage: previewSearchResultStorage(
					rules,
					environment.doc.appSettings,
				),
			}),
			caseIds: args.caseIds,
			caseTypeSchemas,
			caseListConfig: args.caseListConfig,
			...(order !== undefined && {
				order: drawLoad ? { ...order, drawLoad } : order,
			}),
			...(args.filterBeforeSort === true &&
				order?.deferSortWaits && { filterBeforeSort: true as const }),
			parentCase: args.parentCase,
			inputValues,
			...(searchCsql !== undefined && { searchCsql }),
			bindings,
			lookupTableSchemas,
			excludedOwnerIds,
			authoredExcludedOwnerIds,
			listOwnerClause:
				!searched &&
				ownerRule !== undefined &&
				excludedOwnerClauseWritten(ownerRule),
			// The running Results surface passes a bounded window. The form-selection
			// caller deliberately omits it because it needs the complete candidate set.
			page: args.page,
			...runningRead(
				searched,
				context.restoreScope,
				searched && !keyedSearch && environment !== undefined
					? completedSearchRequest(
							{
								...environment.doc.modules[environment.moduleUuid],
								caseListConfig:
									args.caseListConfig ??
									environment.doc.modules[environment.moduleUuid]
										.caseListConfig,
							},
							inputValues,
							csqlRuntime?.filterValues,
							device.searchConfiguration,
							{
								doc: environment.doc,
								caseType: args.caseType,
								moduleUuid: environment.moduleUuid,
							},
							{
								defaultSearch: args.defaultSearch,
								openingSearch,
								searchAnswerSource: rules.searchAnswerSource,
							},
							undefined,
							authoredExcludedOwnerIds,
						)
					: undefined,
			),
		},
	};
}

const selectionRequest = z.object({
	appId: z.string().min(1),
	moduleUuid: uuidSchema,
	previewRun: uuidSchema,
	blueprintDigest: z.string().regex(/^[a-f0-9]{64}$/),
	personaUuid: uuidSchema.optional(),
});

type SelectionRequest = z.input<typeof selectionRequest>;

function selectionAudience(
	args: z.output<typeof selectionRequest>,
	context: Extract<
		Awaited<ReturnType<typeof resolveAuthorizedPreviewContext>>,
		{ kind: "ready" }
	>,
): PreviewSelectionAudience | undefined {
	const doc = context.blueprint;
	if (
		!context.sessionId ||
		!doc ||
		!menuWithInheritedCaseSettings(doc, args.moduleUuid)?.caseListConfig
			?.selection ||
		!previewPlatformRules(context.device.platform).severalCaseSelection ||
		canonicalJsonDigest(toPersistableDoc(doc)) !== args.blueprintDigest
	)
		return;
	return {
		app: args.appId,
		project: context.scope.projectId,
		actor: context.identity.actorUserId,
		session: context.sessionId,
		worker: context.identity.ownerId,
		run: args.previewRun,
		module: args.moduleUuid,
		blueprintDigest: args.blueprintDigest,
	};
}

const expiredSelection = {
	kind: "error",
	message:
		"The case selection changed. Open the case list again to choose cases.",
} as const;

export async function openPreviewSelectionAction(
	args: RunningCaseReadArgs &
		SelectionRequest & {
			snapshotOf?: { id: string; editRevision: string };
		},
) {
	try {
		const request = selectionRequest
			.extend({
				snapshotOf: z
					.object({ id: uuidSchema, editRevision: uuidSchema })
					.optional(),
			})
			.safeParse(args);
		if (!request.success || args.caseIds !== undefined) return expiredSelection;
		const prepared = await prepareRunningCaseRead({ ...args, page: undefined });
		if (prepared.kind === "matched-none") return prepared.answer;
		if (prepared.kind !== "read") return prepared;
		const audience = selectionAudience(request.data, prepared.context);
		const committed = prepared.context.blueprint;
		const saved =
			committed &&
			menuWithInheritedCaseSettings(committed, request.data.moduleUuid)
				?.caseListConfig;
		if (
			!audience ||
			!saved?.selection ||
			!prepared.store.createPreviewSelection ||
			canonicalJsonDigest(saved) !==
				canonicalJsonDigest(prepared.read.caseListConfig)
		)
			return expiredSelection;
		const query = runningCaseSelectionQuery(prepared.read);
		const built = await prepared.store.createPreviewSelection(
			{
				...query,
				...(saved.selection.autoSelect && {
					sort: undefined,
					datumOrder: true as const,
				}),
			},
			audience,
			saved.selection.maximum,
			saved.selection.autoSelect === true,
			request.data.snapshotOf,
		);
		return built
			? { kind: "selection" as const, selection: built }
			: expiredSelection;
	} catch (error) {
		if (error instanceof AppAccessError) return expiredSelection;
		if (error instanceof CaptureSubmissionRejectedError)
			return { kind: "error" as const, message: error.message };
		reportUnexpectedActionError("loadCases", error, {
			appId: args.appId,
			caseType: args.caseType,
		});
		return expiredSelection;
	}
}

const selectionPage = z.object({
	kind: z.literal("page"),
	after: z.number().int().nonnegative(),
	size: z.number().int().min(1).max(100),
	chosenOnly: z.boolean().optional(),
});

const selectionEdit = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("choose"),
		caseId: z.string().min(1).max(255),
		checked: z.boolean(),
	}),
	z.object({
		kind: z.literal("choose-page"),
		caseIds: z.array(z.string().min(1).max(255)).min(1).max(100),
	}),
	z.object({ kind: z.literal("all") }),
	z.object({ kind: z.literal("clear") }),
]);

export async function updatePreviewSelectionAction(
	args: SelectionRequest & {
		selection: string;
		editRevision?: string;
		device?: PreviewDevice;
		operation: z.input<typeof selectionPage> | z.input<typeof selectionEdit>;
	},
) {
	try {
		const request = selectionRequest
			.extend({
				selection: uuidSchema,
				editRevision: uuidSchema.optional(),
				operation: z.union([selectionPage, selectionEdit]),
			})
			.safeParse(args);
		if (!request.success) return expiredSelection;
		const context = await resolveAuthorizedPreviewContext({
			workerSession: true,
			appId: request.data.appId,
			personaUuid: request.data.personaUuid,
			required: "view",
			loadBlueprint: true,
			device: args.device,
		});
		if (context.kind !== "ready") return context;
		const audience = selectionAudience(request.data, context);
		if (!audience) return expiredSelection;
		const db = await getCaseStoreDatabase();
		const { operation, selection, editRevision } = request.data;
		if (operation.kind === "page") {
			const page = await readPreviewSelectionPage(
				db,
				audience,
				selection,
				operation.after,
				operation.size,
				operation.chosenOnly,
			);
			return page ? { kind: "page" as const, ...page } : expiredSelection;
		}
		if (!editRevision) return expiredSelection;
		const updated = await editPreviewSelection(
			db,
			audience,
			{ id: selection, editRevision },
			operation,
		);
		return updated
			? { kind: "selection" as const, selection: updated }
			: expiredSelection;
	} catch (error) {
		if (!(error instanceof AppAccessError))
			reportUnexpectedActionError("loadCases", error, { appId: args.appId });
		return expiredSelection;
	}
}

async function signedAndroidListSession(
	read: RunningCaseReadArgs,
	context: Extract<AuthorizedPreviewContext, { kind: "ready" }>,
	lookupOwner: Uuid,
	run: string,
) {
	const command = read.androidLookupCommand;
	const form =
		command?.kind === "form"
			? command
			: command?.kind === "search"
				? command.forForm
				: undefined;
	if (!form) return undefined;
	const opening = androidLookupOpeningSchema.safeParse(
		read.androidLookupOpening,
	);
	if (!opening.success || !context.sessionId || context.baseSeq === undefined)
		throw new CaptureSubmissionRejectedError(
			"Reopen this form to verify its earlier case choices.",
		);
	const session = await verifyFormOpeningEntry(
		process.env.BETTER_AUTH_SECRET ?? "",
		{
			app: read.appId,
			project: context.scope.projectId,
			actor: context.identity.actorUserId,
			worker: context.identity.ownerId,
			session: context.sessionId,
			persona: context.identity.personaUuid ?? null,
			device: context.device,
			module: form.module,
			form: form.form,
			run,
			entry: opening.data.entry,
			revision: context.baseSeq,
			blueprintDigest: opening.data.blueprintDigest,
		},
		opening.data.evidence,
	);
	if (session.complete || session.pendingSelectionModule !== lookupOwner)
		throw new CaptureSubmissionRejectedError(
			"Reopen this form to verify its earlier case choices.",
		);
	return session;
}

const priorAndroidLookupSchema = z.strictObject({
	moduleUuid: uuidSchema,
	receipt: uuidSchema,
	command: calloutCommandSchema.optional(),
	chosenCaseIds: z.record(uuidSchema, z.string()),
	selectedCases: z.record(z.string(), z.array(z.string())),
});

async function countEarlierAndroidLookupResults(
	read: RunningCaseReadArgs,
	context: Extract<AuthorizedPreviewContext, { kind: "ready" }>,
	doc: BlueprintDoc,
	list: Uuid,
	run: Uuid,
) {
	if (!read.androidPriorLookupReceipts?.length) return [];
	const unavailable = () =>
		new CaptureSubmissionRejectedError(
			"Reopen this case list to verify the earlier Android lookup results.",
		);
	const suppliers = earlierCaseListSelections(doc, list);
	const sessionId = context.sessionId;
	if (!sessionId || read.androidPriorLookupReceipts.length > suppliers.length)
		throw unavailable();
	const parsed = z
		.array(priorAndroidLookupSchema)
		.safeParse(read.androidPriorLookupReceipts);
	if (!parsed.success) throw unavailable();
	const counts: number[] = [];
	let nextSelection = 0;
	const seen = new Set<Uuid>();
	for (const choice of parsed.data) {
		const at = suppliers.findIndex(
			(possible, index) =>
				index >= nextSelection && possible.includes(choice.moduleUuid),
		);
		const lookup = doc.modules[choice.moduleUuid]?.caseListConfig?.deviceLookup;
		if (
			at < 0 ||
			!lookup ||
			seen.has(choice.receipt) ||
			Object.entries(choice.chosenCaseIds).some(
				([module, caseId]) => read.chosenCaseIds?.[module] !== caseId,
			) ||
			Object.entries(choice.selectedCases).some(([datum, cases]) => {
				const current = read.androidLookupSelectedCases?.[datum];
				return (
					!current ||
					cases.length !== current.length ||
					cases.some((caseId, index) => current[index] !== caseId)
				);
			})
		)
			throw unavailable();
		const returned = await readAndroidPreviewCallout(
			{
				appId: read.appId,
				projectId: context.scope.projectId,
				actorId: context.identity.actorUserId,
				sessionId,
				previewRun: run,
				frame: await androidCompanionListFrame(
					...androidCompanionListFrameTexts(
						choice.moduleUuid,
						context.identity.personaUuid,
						choice.chosenCaseIds,
						lookup,
						choice.command,
						choice.selectedCases,
						counts,
					),
				),
			},
			choice.receipt,
			choice.moduleUuid,
		);
		if (returned.kind !== "ready" || returned.result.kind !== "case-list")
			throw unavailable();
		const projected = androidListLookupResult(
			{ ...returned.result, extras: new Map(returned.result.extras) },
			lookup.responses,
		);
		if (projected.kind !== "matches") throw unavailable();
		counts.push(projected.values.size);
		seen.add(choice.receipt);
		nextSelection = at + 1;
	}
	return counts;
}

async function keepAndroidCalloutFormulaPage(args: {
	readonly prepared: Extract<PreparedRunningCaseRead, { kind: "read" }>;
	readonly read: RunningCaseReadArgs;
	readonly moduleUuid: Uuid;
	readonly doc: BlueprintDoc;
	readonly lookup: CaseListDeviceLookup;
	readonly values: ReadonlyMap<string, string>;
	readonly result: LoadCasesResult;
	readonly searchResults?: SearchResultsSnapshot;
	readonly caseListLookupCounts?: readonly number[];
	readonly openingSession?: Awaited<
		ReturnType<typeof signedAndroidListSession>
	>;
}): Promise<LoadCasesResult> {
	const { prepared, read, doc, moduleUuid, lookup, values, result } = args;
	if (result.kind !== "rows") return result;
	const session = previewSessionValues(
		prepared.context.identity,
		prepared.context.device,
	);
	const snapshot = {
		...(await prepared.loadDeviceCases()),
		workerGroups: prepared.context.restoreScope.groups,
		...(lookup.resultFormula && expressionReadsPlaces(lookup.resultFormula)
			? {
					locations: await workerLocationFixture(
						read.appId,
						doc,
						prepared.context.identity.personaUuid,
					),
				}
			: {}),
	};
	const rows = new Map(snapshot.rows.map((row) => [row.case_id, row]));
	const menuSelections: Record<string, PreviewMenuCaseSelection> = {};
	for (const [menu, id] of Object.entries(read.chosenCaseIds ?? {})) {
		const row = rows.get(id);
		if (!row) continue;
		menuSelections[menu] = {
			caseType: row.case_type,
			cases: [{ caseId: id, caseName: row.case_name }],
		};
	}
	const sessionData =
		args.openingSession?.sessionData ??
		caseListStepSession(doc, moduleUuid, {
			session,
			caseDatabase: snapshot,
			menuSelections,
		}).data;
	const lookupData =
		lookup.resultFormula === undefined
			? undefined
			: await loadExpressionLookupData(prepared.context.scope, [
					lookup.resultFormula,
				]);
	const suiteScope = await androidCalloutInstanceScope(
		prepared.context,
		read.androidLookupCommand ?? { kind: "menu", module: moduleUuid },
		moduleUuid,
		read.androidLookupProfile,
	);

	const matched =
		lookup.resultHeading === undefined
			? []
			: rankAndroidCalloutFormulaRows({
					doc,
					moduleUuid,
					lookup,
					values,
					rows: result.rows,
					caseDatabase: snapshot,
					searchResults: args.searchResults,
					...(read.androidLookupCommand?.kind === "search" && {
						searchResultsInstance: "results",
					}),
					searchAnswers: prepared.read.inputValues,
					lookupData,
					suiteScope,
					selectedCases:
						args.openingSession?.selectedCases ??
						read.androidLookupSelectedCases,
					caseListLookupCounts: args.caseListLookupCounts,
					session,
					sessionData,
					timeZone: read.viewerTimeZone,
				});
	const projected =
		read.androidLookupDisplay === "all"
			? decorateAndroidCalloutStrengths(result.rows, matched)
			: matched;
	if (projected.length === 0)
		return { kind: "empty", constraintSource: result.constraintSource };
	const page = normalizeCaseListPage(read.page);
	if (!page)
		return { ...result, rows: projected, totalCount: projected.length };
	const limit = page.limit;
	const offset = Math.min(
		page.offset,
		Math.floor((projected.length - 1) / limit) * limit,
	);
	return {
		...result,
		rows: projected.slice(offset, offset + limit),
		totalCount: projected.length,
		pageOffset: offset,
		pageSize: limit,
	};
}

function decorateAndroidCalloutStrengths(
	rows: Extract<LoadCasesResult, { kind: "rows" }>["rows"],
	matched: Extract<LoadCasesResult, { kind: "rows" }>["rows"],
) {
	const byCaseId = new Map(matched.map((row) => [row.case_id, row]));
	return rows.map((row) => byCaseId.get(row.case_id) ?? row);
}

const startingSearchSchema = z.strictObject({ menu: uuidSchema });
/** The cases the worker chose on the list a replayed search served. */
const replayedSelectionSchema = z
	.array(z.string().min(1).max(255))
	.min(1)
	.max(1000)
	.refine((ids) => new Set(ids).size === ids.length);

/**
 * What a Search read keeps of its response: the response a form or a
 * Details screen reads, kept for the document it ran on
 * (`searchResultReceipt.ts::searchDocumentDigest`), and the Details frame of
 * the cases it offered, which names that response and that document. The
 * Results list and a standing Search run again for an edited app
 * (`keepStandingSearchAction`) keep both the same way, so a Details screen
 * and a pinned tile read the run the worker stands on.
 */
function searchResponseRetention(
	args: Pick<
		RunningCaseReadArgs,
		| "appId"
		| "caseType"
		| "moduleUuid"
		| "searchSubmission"
		| "previewRun"
		| "caseIds"
		| "viewerTimeZone"
	>,
	prepared: Extract<PreparedRunningCaseRead, { kind: "read" }>,
	keepsLookupResults: boolean,
):
	| { readonly kind: "error"; readonly message: string }
	| {
			readonly kind: "retained";
			readonly retain: NonNullable<Parameters<typeof readCases>[2]>;
			readonly keptFor: (result: LoadCasesResult) => Promise<LoadCasesResult>;
			readonly listColumns: ReturnType<typeof searchResultDetailColumns>;
			/** The response's rows, once the read has run, for a lookup that
			 *  ranks them. */
			readonly lookupSearchResults: () => SearchResultsSnapshot | undefined;
	  } {
	const { appId, caseType, moduleUuid, searchSubmission: submission } = args;
	const doc = prepared.environment?.doc;
	const module =
		moduleUuid === undefined ? undefined : doc?.modules[moduleUuid];
	const androidResults =
		previewPlatformRules(prepared.context.device.platform)
			.searchResultCalculations === "returned-records";
	const { resultColumns } = prepared;
	const detailColumns = resultColumns.filter(showsSearchResultOnDetail);
	// Calculations already came from the case query. Only an earlier text
	// template needs the same submitted string added to every row.
	const listColumns = resultColumns.filter(
		(column) =>
			"onList" in column && column.onList && !("inputUuids" in column),
	);
	const scope =
		submission !== undefined && moduleUuid !== undefined
			? { appId, moduleUuid, caseType, submission }
			: undefined;
	const answers = prepared.read.inputValues;
	const submittedAnswers = prepared.read.resultSearchAnswers;
	const retain: NonNullable<Parameters<typeof readCases>[2]> = {};
	let displayLookupPage:
		| Awaited<
				ReturnType<typeof prepareAuthorizedAndroidSearchResultPage>
		  >["projectRows"]
		| undefined;
	// A Results-only column needs the response for this read, even when
	// nothing on Details or in a form needs a receipt to reopen it.
	if (
		androidResults &&
		doc &&
		module &&
		resultColumns.length > 0 &&
		prepared.read.searchPopulation?.request &&
		args.caseIds === undefined
	) {
		const columns = androidSearchResultColumns(
			module,
			"list",
			doc,
			prepared.read.order?.plan,
		);
		retain.projectedSearchColumns = projectedSearchColumns(
			module,
			prepared.context.device.platform,
		);
		if (columns.length > 0)
			retain.preparePage = async (sorted) => {
				const projection = await prepareAuthorizedAndroidSearchResultPage({
					deferDisplay: keepsLookupResults,
					appId,
					doc,
					menu: module,
					bindings: prepared.read.bindings,
					templateNaming: prepared.templateNaming,
					columns,
					sorted,
					loading: prepared.read.order?.loading,
					indexed:
						prepared.read.searchResultStorage === "indexed" ? true : undefined,
					context: prepared.context,
					loadDeviceCases: prepared.loadDeviceCases,
					locale: prepared.read.order?.locale,
					timeZone: args.viewerTimeZone,
				});
				if (!keepsLookupResults) return projection;
				// The companion ranks IDs, then slices the page. It doesn't need
				// every candidate's copy of a joined roster to make that choice.
				displayLookupPage = projection.projectRows;
				return {
					projectSort: projection.projectSort,
					projectRows: (rows) => [...rows],
				};
			};
	}
	let lookupSearchResults: SearchResultsSnapshot | undefined;
	const holdsDetailRecords = doc && module && hasSearchRecordTabs(doc, module);
	const androidDetailCalculations =
		androidResults &&
		(detailColumns.length > 0 ||
			(doc &&
				module &&
				keepsAndroidSearchTile(doc, module, prepared.read.order?.plan)));
	const deviceLookup = module?.caseListConfig?.deviceLookup;
	const keepWithoutDetails =
		module !== undefined &&
		(moduleFormsReadSearch(module) ||
			(deviceLookup !== undefined &&
				lookupArgumentsReadSearchResults(deviceLookup)));
	const keepSearchInstance =
		keepWithoutDetails || holdsDetailRecords || androidDetailCalculations;
	/* The document a kept response ran on, which the session holds
	 * beside its receipt. */
	const keptOn =
		scope && doc && keepSearchInstance ? searchDocumentDigest(doc) : undefined;
	const keepSnapshot =
		scope && module && keptOn !== undefined
			? (snapshot: SearchResultsSnapshot) =>
					keepSearchResult({ ...scope, document: keptOn }, prepared.context, {
						...snapshot,
						formSearchAnswers: [...prepared.expressionInputValues],
					})
			: undefined;
	if (
		keptOn !== undefined ||
		(keepsLookupResults && prepared.read.reading === SEARCH_READING)
	)
		retain.keepInstance = (instance, offeredPrimaryIds) => {
			// A Details-only response has no reader when the device offers
			// no primary case. A form can still open on an empty Search.
			const keepResponse =
				keepWithoutDetails || (offeredPrimaryIds?.length ?? 0) > 0;
			if (!keepResponse && !keepsLookupResults) return;
			const snapshot = searchResultsSnapshotFromInstance(
				instance,
				false,
				prepared.read.searchResultStorage === "indexed" ? true : undefined,
			);
			if (keepsLookupResults) {
				// A companion ranks an unpaged read. Only its final page
				// decides whether to keep this response and who can open it.
				lookupSearchResults = snapshot;
				return;
			}
			return keepSnapshot?.(snapshot);
		};
	if (
		scope &&
		prepared.read.searchPopulation?.request &&
		(holdsDetailRecords ||
			androidDetailCalculations ||
			(submittedAnswers && detailColumns.length > 0))
	) {
		const previewRun = args.previewRun;
		if (previewRun === undefined)
			return {
				kind: "error",
				message: "Preview restarted. You can run Search again.",
			} as const;
		const calculatedIds = androidResults
			? []
			: detailColumns.flatMap((column) =>
					"inputUuids" in column ? [column.columnUuid] : [],
				);
		retain.keepDetail = (visibleCaseIds, rows, resultInstanceReceipt) => {
			const visible = new Set(visibleCaseIds);
			return keepSearchResultDetail(
				{ ...scope, previewRun },
				prepared.context,
				{
					visibleCaseIds,
					...(holdsDetailRecords &&
						answers && { inputValues: Object.fromEntries(answers) }),
					...((holdsDetailRecords || androidDetailCalculations) &&
						resultInstanceReceipt &&
						keptOn !== undefined && {
							resultInstanceReceipt,
							resultDocument: keptOn,
						}),
					...(calculatedIds.length > 0 && {
						calculations: rows
							.filter((row) => visible.has(row.case_id))
							.map((row) => ({
								caseId: row.case_id,
								values: calculatedIds.map((columnUuid) => ({
									columnUuid,
									value: row.calculated[columnUuid] ?? null,
								})),
							})),
					}),
					answers: [...(submittedAnswers ?? [])].map(([inputUuid, answer]) => ({
						inputUuid,
						answer,
					})),
				},
			);
		};
	}
	const keptFor = async (ranked: LoadCasesResult): Promise<LoadCasesResult> => {
		// Even an empty page must check required off-page Android fields.
		if (ranked.kind === "empty") displayLookupPage?.([]);
		const result =
			displayLookupPage && ranked.kind === "rows"
				? { ...ranked, rows: displayLookupPage(ranked.rows) }
				: ranked;
		if (result.kind !== "rows" && result.kind !== "empty") return result;
		if (lookupSearchResults && keepSnapshot) {
			// The page can include supporting records. Only primary matches
			// the worker can see on this page can open Details.
			let offered: string[] = [];
			if (retain.keepDetail && result.kind === "rows") {
				const primary = new Set(
					searchSnapshotSelectableIds(lookupSearchResults),
				);
				offered = result.rows.flatMap(({ case_id }) =>
					primary.has(case_id) ? [case_id] : [],
				);
			}
			if (!keepWithoutDetails && !offered.length) return result;
			const resultReceipt = await keepSnapshot(lookupSearchResults);
			const resultDetailReceipt =
				retain.keepDetail && result.kind === "rows" && offered.length > 0
					? await retain.keepDetail(offered, result.rows, resultReceipt)
					: undefined;
			return {
				...result,
				resultReceipt,
				resultDocument: keptOn,
				...(resultDetailReceipt && { resultDetailReceipt }),
			};
		}
		return keptOn !== undefined && result.resultReceipt !== undefined
			? { ...result, resultDocument: keptOn }
			: result;
	};
	return {
		kind: "retained",
		// Capture the instance once. Do not collect all candidate IDs or
		// write the Details frame before the companion filters the page.
		retain: keepsLookupResults ? { ...retain, keepDetail: undefined } : retain,
		keptFor,
		listColumns,
		lookupSearchResults: () => lookupSearchResults,
	};
}

export async function loadCasesAction(
	...args: Parameters<typeof loadCases>
): Promise<LoadCasesResult> {
	return encodeCaseReply(await loadCases(...args));
}

async function loadCases(
	request: RunningCaseReadArgs,
): Promise<LoadCasesResult> {
	try {
		/* The worker's zone, read once for every date the read and its
		 * projections read. */
		const args = {
			...request,
			viewerTimeZone: resolveViewerTimeZone(request.viewerTimeZone),
		};
		const prepared = await prepareRunningCaseRead(args);
		const { searchSubmission: submission, appId, moduleUuid, caseType } = args;
		if (prepared.kind === "matched-none") {
			const module =
				prepared.environment.doc.modules[prepared.environment.moduleUuid];
			if (
				submission === undefined ||
				moduleUuid === undefined ||
				!moduleFormsReadSearch(module)
			)
				return prepared.answer;
			const resultDocument = searchDocumentDigest(prepared.environment.doc);
			const resultReceipt = await keepSearchResult(
				{ appId, caseType, moduleUuid, submission, document: resultDocument },
				prepared.context,
				{
					primaryIds: [],
					rows: [],
					totalMatches: 0,
					formSearchAnswers: [...prepared.expressionInputValues],
				},
			);
			return {
				...prepared.answer,
				resultReceipt,
				resultDocument,
				searchMatchCount: 0,
			};
		}
		if (prepared.kind !== "read") return prepared;
		const doc = prepared.environment?.doc;
		const module =
			moduleUuid === undefined ? undefined : doc?.modules[moduleUuid];
		/* A menu listing another menu's forms lists that menu's case types. */
		const listedModule =
			moduleUuid === undefined || doc === undefined
				? undefined
				: menuWithInheritedCaseSettings(doc, moduleUuid as Uuid);
		let formulaResult:
			| {
					lookup: CaseListDeviceLookup;
					values: ReadonlyMap<string, string>;
					owner: Uuid;
					caseListLookupCounts?: readonly number[];
					openingSession?: Awaited<ReturnType<typeof signedAndroidListSession>>;
			  }
			| undefined;
		if (args.androidLookupReceipt !== undefined) {
			const id = uuidSchema.safeParse(args.androidLookupReceipt).data;
			const run = uuidSchema.safeParse(args.previewRun).data;
			const lookupOwner = uuidSchema.safeParse(moduleUuid).data;
			const lookup = module?.caseListConfig?.deviceLookup;
			const { context } = prepared;
			if (
				!id ||
				!run ||
				!lookupOwner ||
				!lookup ||
				!doc ||
				!context.sessionId ||
				!previewPlatformRules(context.device.platform).caseListDeviceLookup
			)
				return {
					kind: "error",
					message: "This Android lookup has expired. You can open it again.",
				};
			const openingSession = await signedAndroidListSession(
				args,
				context,
				lookupOwner,
				run,
			);
			const caseListLookupCounts = openingSession
				? openingSession.caseListLookupCounts
				: lookupReadsEarlierCompanionResults(lookup)
					? await countEarlierAndroidLookupResults(
							args,
							context,
							doc,
							lookupOwner,
							run,
						)
					: undefined;
			const returned = await readAndroidPreviewCallout(
				{
					appId,
					projectId: context.scope.projectId,
					actorId: context.identity.actorUserId,
					sessionId: context.sessionId,
					previewRun: run,
					frame: await androidCompanionListFrame(
						...androidCompanionListFrameTexts(
							lookupOwner,
							context.identity.personaUuid,
							args.chosenCaseIds,
							lookup,
							args.androidLookupCommand,
							openingSession?.selectedCases ?? args.androidLookupSelectedCases,
							caseListLookupCounts,
						),
					),
				},
				id,
				lookupOwner,
			);
			if (returned.kind !== "ready" || returned.result.kind !== "case-list")
				return {
					kind: "error",
					message: "This Android lookup has expired. You can open it again.",
				};
			const projected = androidListLookupResult(
				{
					...returned.result,
					extras: new Map(returned.result.extras),
				},
				lookup.responses,
			);
			if (projected.kind !== "matches")
				return {
					kind: "error",
					message: "This Android reply did not return matching case keys.",
				};
			// A bare relative property can match a name on any of several case
			// types. Use the device projection when one typed SQL slot does not
			// describe all of the candidate values.
			const usesDeviceProperty =
				lookup.resultProperty !== undefined &&
				((listedModule?.caseListConfig?.additionalCaseTypes?.length ?? 0) > 0 ||
					(lookup.resultProperty !== "case_name" &&
						prepared.read.caseTypeSchemas
							?.get(caseType)
							?.properties.find(({ name }) => name === lookup.resultProperty)
							?.data_type !== "text"));
			if (
				lookup.resultFormula !== undefined ||
				usesDeviceProperty ||
				prepared.read.searchPopulation?.request ||
				args.androidLookupDisplay === "all"
			) {
				formulaResult = {
					lookup,
					values: projected.values,
					owner: lookupOwner,
					caseListLookupCounts,
					openingSession,
				};
			} else {
				return await readCases(prepared.store, {
					...prepared.read,
					androidMatches: {
						recordKey: androidCalloutRecordKey(caseType, lookup),
						values: projected.values,
					},
				});
			}
		}
		const retention = searchResponseRetention(
			args,
			prepared,
			formulaResult !== undefined && !args.automaticSelection,
		);
		if (retention.kind === "error") return retention;
		const { retain, keptFor, listColumns } = retention;
		if (!args.automaticSelection) {
			const projectedAnswers = prepared.read.resultSearchAnswers;
			const result = await readCases(
				prepared.store,
				{
					...prepared.read,
					...(formulaResult && { page: undefined }),
				},
				retain,
			);
			const ranked = await keptFor(
				formulaResult && doc
					? await keepAndroidCalloutFormulaPage({
							doc,
							moduleUuid: formulaResult.owner,
							lookup: formulaResult.lookup,
							values: formulaResult.values,
							prepared,
							read: args,
							result,
							openingSession: formulaResult.openingSession,
							caseListLookupCounts: formulaResult.caseListLookupCounts,
							searchResults: retention.lookupSearchResults(),
						})
					: result,
			);
			if (ranked.kind !== "rows" || projectedAnswers === undefined)
				return ranked;
			const calculated = searchResultDetailProjection(
				listColumns,
				projectedAnswers,
			);
			if (calculated === undefined) return ranked;
			return {
				...ranked,
				rows: ranked.rows.map((row) => ({
					...row,
					calculated: { ...row.calculated, ...calculated },
				})),
			};
		}
		const selection = prepared.read.caseListConfig?.selection;
		if (selection?.autoSelect !== true)
			return {
				kind: "error",
				message: "This list no longer chooses cases automatically.",
			};
		const boundedFlatClose =
			selection.maximum > STANDARD_CASE_SELECTION_MAXIMUM;
		if (boundedFlatClose) {
			const doc = prepared.context.blueprint;
			const savedModule =
				doc && moduleUuid ? doc.modules[moduleUuid] : undefined;
			const profile =
				doc && savedModule
					? authoredBoundedFlatSelection(
							doc,
							savedModule.uuid,
							doc.formOrder[savedModule.uuid]?.[0],
						)
					: undefined;
			if (
				!savedModule ||
				!profile?.selection.autoSelect ||
				profile.caseType !== caseType ||
				!previewPlatformRules(prepared.context.device.platform)
					.severalCaseSelection ||
				canonicalJsonDigest(savedModule.caseListConfig) !==
					canonicalJsonDigest(prepared.read.caseListConfig)
			)
				return {
					kind: "error",
					message:
						"The current list settings have not saved. Try again once they save.",
				};
		}
		return keptFor(
			await readCases(
				prepared.store,
				{
					...prepared.read,
					page: undefined,
					datumOrder: true,
					automaticMaximum: previewCaseSelectionMaximum(selection.maximum),
					...(boundedFlatClose && { boundedFlatClose: true }),
				},
				retain,
			),
		);
	} catch (err) {
		if (
			err instanceof SearchDetailFrameTooLarge ||
			err instanceof CaptureSubmissionRejectedError
		)
			return { kind: "error", message: err.message };
		// A Project-membership denial (`resolveAppScope` → `AppAccessError`)
		// is expected, not a fault: collapse it to the IDOR-safe not-found
		// `error` arm WITHOUT alerting (`reportUnexpectedActionError`).
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		if (err instanceof TileGroupingAmbiguityError)
			return { kind: "error", message: err.message };
		// Editable date-range drafts are validated in the running form, but the
		// action repeats the gate for stale/tampered callers. This is a repairable
		// input error, not an observability fault.
		if (err instanceof CaseSearchUnavailableError)
			return {
				kind: "invalid-search",
				message: err.message,
				reason: err.reason,
				repair: "settings",
			};
		if (err instanceof SearchInputValuesError) {
			return {
				kind: "invalid-search",
				message: err.message,
				repair: "inputs",
			};
		}
		// A time zone the server cannot read: the worker's dates would be read
		// in some other zone, so the screen says which zone and stops.
		if (err instanceof ViewerTimeZoneUnreadableError)
			return unreadableTimeZoneResult(err);
		// A read of data the worker's device lacks (a place key of a worker
		// assigned nowhere): the screen stops on a phone, so it shows the
		// refusal, and nothing is reported.
		const refusal = serverPreviewDataRefusalOf(err);
		if (refusal !== undefined)
			return { kind: "data-refused", reason: refusal.reason };
		reportUnexpectedActionError("loadCases", err, {
			appId: request.appId,
			caseType: request.caseType,
		});
		return {
			kind: "error",
			message: "We couldn't load the cases. Try again.",
		};
	}
}

/**
 * What the completed search of a menu whose forms read the search returned,
 * for its forms to read as `results:inline` (`searchResultsSnapshot.ts`). The
 * arguments are the completed search's own Results read without a page
 * window: the live document and the module's list settings, the answers the
 * worker searched with, and the persona. The read is always the search's
 * population, so a module with no effective Search has no results to give.
 */
export async function loadSearchResultsSnapshotAction(
	...args: Parameters<typeof loadSearchResultsSnapshot>
): Promise<LoadSearchResultsSnapshotResult> {
	return encodeCaseReply(await loadSearchResultsSnapshot(...args));
}

async function loadSearchResultsSnapshot(
	args: Omit<RunningCaseReadArgs, "page" | "search" | "viewerLocation"> & {
		readonly formUuid?: Uuid;
		readonly resultReceipt?: string;
		readonly replayedSearch?: FormSearchFrameReference;
		/** The cases the worker chose on the list `replayedSearch` served:
		 *  what the replay keeps as confirmed. */
		readonly replayedSelection?: readonly string[];
		/** A form of `menu` opened past a registration's return runs the
		 *  search again from its starting values (`inputValues`); what it finds
		 *  is kept for the form's opening. */
		readonly startingSearch?: { readonly menu: Uuid };
	},
): Promise<LoadSearchResultsSnapshotResult> {
	try {
		const { searchSubmission: submission, moduleUuid, appId, caseType } = args;
		if (
			submission !== undefined &&
			moduleUuid !== undefined &&
			args.caseIds === undefined &&
			args.replayedSearch === undefined &&
			args.replayedSelection === undefined &&
			args.startingSearch === undefined
		) {
			const context = await resolveAuthorizedPreviewContext({
				workerSession: true,
				appId,
				personaUuid: args.personaUuid,
				required: "view",
				loadBlueprint: true,
				device: args.device,
			});
			if (context.kind !== "ready") return context;
			/* A response is read for the document it ran on: after an edit,
			 * the form reads a Search run on the edited app. */
			const ranOn = candidateDocument(args.blueprint);
			const snapshot =
				ranOn &&
				(await readKeptSearchResult(
					{
						appId,
						caseType,
						moduleUuid,
						submission,
						document: searchDocumentDigest(ranOn),
					},
					context,
					args.resultReceipt,
				));
			if (snapshot === undefined)
				return {
					kind: "invalid-search",
					message:
						"These search results are no longer available. You can run Search again to open the form.",
				};
			if (
				snapshot.totalMatches > 0 &&
				args.formUuid &&
				ranOn &&
				formReadsSearchScore(ranOn, args.formUuid)
			)
				throw new CaseSearchUnavailableError({ kind: "hit-score-unavailable" });
			return { kind: "data", snapshot };
		}
		/* A form past the list whose search Web Apps runs again as it opens:
		 * history gave the search back with other answers (`replayedSearch`,
		 * the response that served the list the worker chose from, and
		 * `replayedSelection`, the choice they made there, which Formplayer
		 * still holds as confirmed), or a Register action's
		 * return chose its new case and cleared the answers
		 * (`startingSearch`), where the case is looked up in what the new run
		 * finds. Either run is kept for the form's opening. */
		const replay =
			args.replayedSearch === undefined
				? undefined
				: formSearchFrameReferencesSchema.element.safeParse(
						args.replayedSearch,
					);
		const starting =
			args.startingSearch === undefined
				? undefined
				: startingSearchSchema.safeParse(args.startingSearch);
		const selection =
			args.replayedSelection === undefined
				? undefined
				: replayedSelectionSchema.safeParse(args.replayedSelection);
		const rerunMenu = replay?.data?.menu ?? starting?.data?.menu;
		const rerun = replay !== undefined || starting !== undefined;
		const rerunRefused = {
			kind: "invalid-search",
			message:
				"The search that supplied this form changed. You can run Search again to open it.",
		} as const;
		if (
			rerun &&
			(replay?.success === false ||
				starting?.success === false ||
				(replay !== undefined && starting !== undefined) ||
				(replay === undefined) !== (selection === undefined) ||
				selection?.success === false ||
				args.caseIds !== undefined ||
				args.searchSubmission !== undefined ||
				rerunMenu !== moduleUuid)
		)
			return rerunRefused;
		const prepared = await prepareRunningCaseRead(
			{ ...args, search: true },
			starting !== undefined,
		);
		if (prepared.kind === "invalid-search")
			return { kind: "invalid-search", message: prepared.message };
		if (prepared.kind !== "read" && prepared.kind !== "matched-none")
			return prepared;
		let confirmedSelectionIds: readonly string[] | undefined;
		const environment = prepared.environment;
		const menu = rerunMenu;
		if (rerun) {
			if (
				menu === undefined ||
				!previewPlatformRules(prepared.context.device.platform)
					.formSearchRerun ||
				!environment ||
				menuWithInheritedCaseSettings(environment.doc, menu)?.caseType !==
					caseType ||
				!moduleFormsReadSearch(environment.doc.modules[menu]) ||
				/* A run from the start is the menu's default search exactly
				 * where its query is one. */
				(starting !== undefined &&
					(args.defaultSearch === true) !==
						startingSearchIsDefaultSearch(environment.doc.modules[menu]))
			)
				return rerunRefused;
			if (replay?.data !== undefined) {
				const original = await readKeptSearchResult(
					{
						appId,
						caseType,
						moduleUuid: menu,
						submission: replay.data.submission,
						document: searchDocumentDigest(environment.doc),
					},
					prepared.context,
					replay.data.resultReceipt,
				);
				const chosen = selection?.data;
				if (!original || !chosen) return rerunRefused;
				/* Formplayer confirms the selection the worker made: checked
				 * against the list that served it as they made it
				 * (`MenuSession.handleInput`, `EntityScreen.setSelectedEntity`),
				 * then held by its address alone
				 * (`RestoreFactory.isConfirmedSelection`). A response that was
				 * itself a replay served no list, so its choice stands as it
				 * was confirmed. */
				if (original.confirmedSelectionIds !== undefined) {
					const confirmed = new Set(original.confirmedSelectionIds);
					if (
						chosen.length !== confirmed.size ||
						chosen.some((id) => !confirmed.has(id))
					)
						return rerunRefused;
				} else {
					const served = new Set(searchSnapshotSelectableIds(original));
					if (chosen.some((id) => !served.has(id))) return rerunRefused;
				}
				confirmedSelectionIds = chosen;
			}
		}
		let snapshot: SearchResultsSnapshot;
		if (prepared.kind === "matched-none") {
			snapshot = { rows: [], totalMatches: 0 };
		} else {
			const {
				restoreScope: _restoreScope,
				searchPopulation,
				...read
			} = prepared.read;
			if (searchPopulation === undefined)
				return {
					kind: "error",
					message:
						"This module doesn't open on a search, so its forms have no search results to read.",
				};
			/* Whether the form reads a search score is asked of the document
			 * the read was checked against: the candidate the settings were
			 * matched in, or, for a read with no list settings, the payload
			 * hydrated the same way. A payload that is no document refuses as
			 * the settings check refuses it. */
			let readsScore = false;
			if (args.formUuid && args.blueprint !== undefined) {
				const scoredOn = environment?.doc ?? candidateDocument(args.blueprint);
				if (scoredOn === undefined)
					return {
						kind: "invalid-search",
						message:
							"We couldn't match these settings to the current app. Reload the app and try again.",
					};
				readsScore = formReadsSearchScore(scoredOn, args.formUuid);
			}
			snapshot = await readSearchResultsSnapshot(
				prepared.store,
				{ ...read, searchPopulation },
				readsScore,
			);
		}
		if (!rerun || menu === undefined || !environment)
			return { kind: "data", snapshot };
		const kept: SearchResultsSnapshot = {
			...snapshot,
			...(confirmedSelectionIds && { confirmedSelectionIds }),
			...(starting !== undefined && { fromStart: true }),
			formSearchAnswers: [...prepared.expressionInputValues],
		};
		const fresh = uuidv4();
		const resultReceipt = await keepSearchResult(
			{
				appId,
				caseType,
				moduleUuid: menu,
				submission: fresh,
				document: searchDocumentDigest(environment.doc),
			},
			prepared.context,
			kept,
		);
		return {
			kind: "data",
			snapshot: kept,
			keptFrame: { menu, submission: fresh, resultReceipt },
		};
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		if (err instanceof CaseSearchUnavailableError)
			return {
				kind: "invalid-search",
				message: err.message,
				reason: err.reason,
			};
		if (err instanceof SearchInputValuesError)
			return { kind: "invalid-search", message: err.message };
		// A time zone the server cannot read: the worker's dates would be read
		// in some other zone, so the screen says which zone and stops.
		if (err instanceof ViewerTimeZoneUnreadableError)
			return unreadableTimeZoneResult(err);
		const refusal = serverPreviewDataRefusalOf(err);
		if (refusal !== undefined)
			return { kind: "data-refused", reason: refusal.reason };
		reportUnexpectedActionError("loadSearchResultsSnapshot", err, {
			appId: args.appId,
			caseType: args.caseType,
		});
		return {
			kind: "error",
			message: "We couldn't load what the search found. Try again.",
		};
	}
}

/** What running a standing Search again for an edited app leaves the
 * session with (`keepStandingSearchAction`). */
export type KeepStandingSearchResult =
	| {
			readonly kind: "kept";
			readonly resultReceipt: string;
			/** `searchResultReceipt.ts::searchDocumentDigest` of the document
			 * the Search ran on. */
			readonly resultDocument: string;
			/** The Search's primary matches on that document. */
			readonly matchCount: number;
			/** The Details frame of the cases this run offers, kept beside
			 *  its response, where the menu's Details read the Search. */
			readonly resultDetailReceipt?: string;
	  }
	| { readonly kind: "invalid-search"; readonly message: string }
	| Exclude<
			LoadSearchResultsSnapshotResult,
			{ kind: "data" | "invalid-search" }
	  >;

/**
 * Run a standing Search of a menu whose forms read it again for the document
 * the builder now holds, with the answers and device values the worker
 * searched with, and keep its response under that document's digest. A
 * response is evidence only for the document it ran on
 * (`searchResultReceipt.ts::searchDocumentDigest`), so after an edit the
 * Search a worker stands on is run again as Web Apps runs it on every request
 * (`platform.ts::formSearchRerun`), and a form opens on what it finds for the
 * edited app. It is a Search like any other: authorized, checked against the
 * live document's own settings for the menu and run on the case store, and
 * kept under the search's own identity (`searchSubmission`).
 */
export async function keepStandingSearchAction(
	args: Omit<
		RunningCaseReadArgs,
		| "page"
		| "search"
		| "viewerLocation"
		| "caseIds"
		| "automaticSelection"
		| "sortChoice"
		| "chosenCaseIds"
	> & { readonly searchSubmission: string; readonly moduleUuid: string },
): Promise<KeepStandingSearchResult> {
	try {
		const { searchSubmission: submission, moduleUuid, appId, caseType } = args;
		const viewerTimeZone = resolveViewerTimeZone(args.viewerTimeZone);
		const changed = {
			kind: "invalid-search",
			message: STANDING_SEARCH_CHANGED,
		} as const;
		if (!z.uuid().safeParse(submission).success) return changed;
		/* Only the fields a standing Search carries reach the read. A Server
		 * Action's arguments are whatever the caller sent, and a read keyed by
		 * case ids (the case a no-matches form registered) skips the Search
		 * itself, so it must never arrive here and be kept as one. */
		const prepared = await prepareRunningCaseRead({
			appId,
			caseType,
			moduleUuid,
			search: true,
			searchSubmission: submission,
			blueprint: args.blueprint,
			caseListConfig: args.caseListConfig,
			inputValues: args.inputValues,
			excludedOwnerIdsExpression: args.excludedOwnerIdsExpression,
			parentCase: args.parentCase,
			caseTypes: args.caseTypes,
			viewerTimeZone,
			personaUuid: args.personaUuid,
			device: args.device,
			language: args.language,
			defaultSearch: args.defaultSearch,
			csqlRuntime: args.csqlRuntime,
		});
		if (prepared.kind === "invalid-search") return changed;
		if (prepared.kind !== "read" && prepared.kind !== "matched-none")
			return prepared;
		const environment = prepared.environment;
		const module = environment?.doc.modules[moduleUuid];
		if (
			!environment ||
			!module ||
			module.caseType !== caseType ||
			!moduleFormsReadSearch(module) ||
			!previewPlatformRules(prepared.context.device.platform).formSearchRerun
		)
			return changed;
		let snapshot: SearchResultsSnapshot;
		if (prepared.kind === "matched-none")
			snapshot = { primaryIds: [], rows: [], totalMatches: 0 };
		else {
			const {
				restoreScope: _restoreScope,
				searchPopulation,
				...read
			} = prepared.read;
			/* A response is kept as a Search's only when the server ran that
			 * Search's request: never for a read of named cases. */
			if (searchPopulation?.request === undefined || read.caseIds !== undefined)
				return changed;
			/* A menu whose Details read the Search keeps their frame again
			 * beside the new response, as the Results list keeps both: the
			 * whole run's offered cases, so a pinned tile and Details on any
			 * page read what this run found. */
			const retention =
				args.previewRun === undefined
					? undefined
					: searchResponseRetention(
							{ ...args, viewerTimeZone, searchSubmission: submission },
							prepared,
							false,
						);
			if (retention?.kind === "error") return retention;
			if (retention?.retain.keepDetail !== undefined) {
				const result = await retention.keptFor(
					await readCases(
						prepared.store,
						{
							...prepared.read,
							page: undefined,
						},
						retention.retain,
					),
				);
				if (
					(result.kind !== "rows" && result.kind !== "empty") ||
					result.resultReceipt === undefined ||
					result.resultDocument === undefined
				)
					return changed;
				return {
					kind: "kept",
					resultReceipt: result.resultReceipt,
					resultDocument: result.resultDocument,
					matchCount: result.searchMatchCount ?? 0,
					...(result.kind === "rows" &&
						result.resultDetailReceipt !== undefined && {
							resultDetailReceipt: result.resultDetailReceipt,
						}),
				};
			}
			snapshot = await readSearchResultsSnapshot(prepared.store, {
				...read,
				searchPopulation,
			});
		}
		const resultDocument = searchDocumentDigest(environment.doc);
		const resultReceipt = await keepSearchResult(
			{ appId, caseType, moduleUuid, submission, document: resultDocument },
			prepared.context,
			{
				...snapshot,
				formSearchAnswers: [...prepared.expressionInputValues],
			},
		);
		return {
			kind: "kept",
			resultReceipt,
			resultDocument,
			matchCount: snapshot.totalMatches,
		};
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		if (err instanceof SearchDetailFrameTooLarge)
			return { kind: "error", message: err.message };
		if (
			err instanceof CaseSearchUnavailableError ||
			err instanceof SearchInputValuesError
		)
			return { kind: "invalid-search", message: STANDING_SEARCH_CHANGED };
		// A time zone the server cannot read: the worker's dates would be read
		// in some other zone, so the screen says which zone and stops.
		if (err instanceof ViewerTimeZoneUnreadableError)
			return unreadableTimeZoneResult(err);
		const refusal = serverPreviewDataRefusalOf(err);
		if (refusal !== undefined)
			return { kind: "data-refused", reason: refusal.reason };
		reportUnexpectedActionError("keepStandingSearch", err, {
			appId: args.appId,
			caseType: args.caseType,
		});
		return {
			kind: "error",
			message: "We couldn't run the search again. Try again.",
		};
	}
}

/**
 * Count the reachable base population for one case type, with no authored
 * filter applied. The builder's case-data manager leaves `parentCase`
 * undefined and uses the app-wide count as its source of truth. A nested
 * running Results probe supplies the selected parent set so an empty child list
 * is compared with the union of those exact direct non-extension child
 * populations, never with children belonging to a different parent.
 */
export async function loadCaseCountAction(args: {
	appId: string;
	caseType: string;
	/** Exact selected-parent scope for a nested running Results probe. */
	parentCase?: ParentCaseSelection;
	/** The builder's Case data manager passes true — it reports the
	 * full stored population it governs (replace-all deletes held rows
	 * too), with the held count named separately beside it. The
	 * running app's empty-state probe leaves it unset so "no cases
	 * exist" vs "your conditions exclude cases" attributes against the
	 * population the app can actually reach. */
	includeHeld?: boolean;
}): Promise<LoadCaseCountResult> {
	try {
		/* The running list's empty-state probe is worker-facing, so the
		 * Android Preview host's session reads it. The Case data manager's
		 * count of every stored row, held ones included, is the builder's. */
		const store =
			args.includeHeld === true
				? await (async () => {
						const identity = await resolvePreviewIdentity();
						return identity && gatedCaseStore(args.appId, identity, "view");
					})()
				: await resolveWorkerCaseStore(args.appId, "view");
		if (!store) return { kind: "unauthenticated" };
		const count = await store.count({
			appId: args.appId,
			caseType: args.caseType,
			// No predicate: the count reads stored rows, so the stored truth.
			reading: SEARCH_READING,
			parentCases: args.parentCase,
			includeHeld: args.includeHeld === true,
		});
		return { kind: "count", count };
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		reportUnexpectedActionError("loadCaseCount", err, {
			appId: args.appId,
			caseType: args.caseType,
		});
		return {
			kind: "error",
			message: "We couldn't count the cases. Try again.",
		};
	}
}

/**
 * How many cases of one type carry NO connection with the given name.
 *
 * The measurement behind the grouping surface's second statement.
 * `string(./index/<id>)` evaluates to `""` for a case with no such
 * index, and the clustering map takes that as an ordinary key, so every
 * one of these lands in a single group on the device. Which cases those
 * are is runtime data, so the commit gate cannot speak to it
 * (`docs/architecture/contracts.md` § What the commit gate may
 * read) — the author is told the number instead.
 *
 * Held rows are counted: this answers a question about the stored data
 * an author governs, not about what the running app can currently reach.
 *
 * The identifier is caller-supplied, so it is checked here at the trust
 * boundary rather than trusted into a query. It reaches SQL as a bound
 * parameter either way; the check is what keeps a blank or malformed
 * name from quietly counting the whole population.
 */
export async function loadMissingConnectionCountAction(args: {
	appId: string;
	caseType: string;
	identifier: string;
	test?: CaseTileConnectionTest;
	predicates?: readonly CaseTileConnectionPredicate[];
}): Promise<LoadCaseCountResult> {
	const test = caseTileConnectionTestSchema.optional().safeParse(args.test);
	const predicates = z
		.array(caseTileConnectionPredicateSchema)
		.optional()
		.safeParse(args.predicates);
	if (!test.success || !predicates.success)
		return { kind: "error", message: "Check the connection filter." };
	if (
		args.identifier !== "*" &&
		!isAdvancedCaseIndexIdentifier(args.identifier)
	) {
		return {
			kind: "error",
			message:
				"A connection name starts with a letter or underscore and holds only letters, numbers, underscores, hyphens, and periods.",
		};
	}
	try {
		const identity = await resolvePreviewIdentity();
		if (!identity) return { kind: "unauthenticated" };
		const store = await gatedCaseStore(args.appId, identity, "view");
		const count = await store.count({
			appId: args.appId,
			caseType: args.caseType,
			missingIndexIdentifier: args.identifier,
			missingIndexTest: test.data,
			missingIndexPredicates: predicates.data,
		});
		return { kind: "count", count };
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		reportUnexpectedActionError("loadMissingConnectionCount", err, {
			appId: args.appId,
			caseType: args.caseType,
		});
		return {
			kind: "error",
			message: "We couldn't count the cases. Try again.",
		};
	}
}

/**
 * How many retained cases one persona owns, including rows whose case type is
 * no longer materialized by the current blueprint.
 *
 * `owner_id` is the CommCare case-owner axis — never a tenant filter — so
 * this reads the caller's own Project through the same membership gate as
 * every other action and simply compares that column. The persona is named
 * by uuid; nothing about it authorizes the read.
 *
 * The persona selector is resolved from the authorized committed snapshot.
 * Neither its owner id nor a client-provided case-type list is trusted.
 */
export async function countCasesOwnedByAction(args: {
	appId: string;
	personaUuid: string;
}): Promise<LoadPersonaOwnedCaseCountResult> {
	try {
		const context = await resolveAuthorizedPreviewContext({
			appId: args.appId,
			personaUuid: args.personaUuid,
			required: "view",
		});
		if (context.kind !== "ready") return context;
		const count = await context.store.count({
			appId: args.appId,
			ownerId: context.identity.ownerId,
			/* A held case is still owned. The confirmation is about what
			 * stays behind, and a row waiting in Data to review stays
			 * behind exactly like every other one. */
			includeHeld: true,
		});
		return { kind: "count", count };
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		reportUnexpectedActionError("countCasesOwnedBy", err, {
			appId: args.appId,
		});
		return {
			kind: "error",
			message: "We couldn't count the cases. Try again.",
		};
	}
}

const CLAIM_RELEASE_REFUSED_MESSAGE =
	"Couldn't release the claimed cases. Try again in a moment.";
const CLAIM_COUNT_REFUSED_MESSAGE =
	"Couldn't count the claimed cases. Try again in a moment.";
const CLAIM_RELEASE_VIEWER_MESSAGE =
	"Releasing claimed cases writes to the app's case data, and a viewer of this Project can't write there. A Project admin can give you edit access.";

/* The claim actions' plain JSON arguments (a Map, Set or File would make
 * React encode multipart). The store checks the ids' bounds
 * (`ClaimCasesInputError`) and the device its shape (`previewDeviceInput`). */
const claimSeal = z.strictObject({
	id: uuidSchema,
	revision: uuidSchema,
	previewRun: uuidSchema,
});
const searchClaimHandle = claimSeal.extend({ source: searchClaimInputSchema });
export type PreviewSearchClaimHandle = z.input<typeof searchClaimHandle>;

const priorClaimHandle = claimSeal.extend({
	moduleUuid: uuidSchema,
	sourceModule: uuidSchema,
	answers: searchClaimInputSchema.shape.answers.optional(),
	defaultSearch: z.literal(true).optional(),
});
export type PreviewPriorClaimHandle = z.input<typeof priorClaimHandle>;

const claimSearchedCasesArgs = z
	.strictObject({
		appId: z.string().min(1),
		caseIds: z.array(z.string().min(1).max(255)).max(1000),
		sources: z.array(searchClaimSourceSchema).max(100),
		selection: searchClaimHandle.optional(),
		selections: z.array(searchClaimHandle).max(100).optional(),
		prior: claimPriorSelectionsSchema.max(100),
		priorSelections: z.array(priorClaimHandle).max(100).optional(),
		viewerTimeZone: z.string().max(128).optional(),
		personaUuid: z.string().optional(),
		device: z.unknown().optional(),
	})
	.refine(
		(data) =>
			data.selection !== undefined ||
			(data.selections?.length ?? 0) > 0 ||
			(data.caseIds.length > 0 && data.sources.length > 0),
	);
const workerClaimsArgs = z.object({
	appId: z.string().min(1),
	personaUuid: z.string().optional(),
});

/**
 * Claim the cases the running worker chose from a search, as the claim
 * request CommCare posts at the chosen result, at a form's entry in a menu
 * whose forms read the search, or at a Web Apps entry point's launch
 * (`ota/views.py::claim`). Each claim is a `commcare-case-claim` row the
 * worker owns with a `host` extension index to the chosen case, so the
 * worker's restore holds the case from then on. `view` is enough: a claim is
 * what the running app's navigation does, and a viewer runs Preview.
 */
export async function claimSearchedCasesAction(args: {
	appId: string;
	caseIds: readonly string[];
	sources?: readonly SearchClaimSource[];
	prior?: readonly ClaimPriorSelection[];
	selection?: PreviewSearchClaimHandle;
	selections?: readonly PreviewSearchClaimHandle[];
	priorSelections?: readonly PreviewPriorClaimHandle[];
	viewerTimeZone?: string;
	personaUuid?: string;
	device?: PreviewDevice;
}): Promise<ClaimSearchedCasesResult> {
	try {
		const input = claimSearchedCasesArgs.safeParse(args);
		if (!input.success) throw new SearchChoiceUnavailable();
		const parsed = input.data;
		const context = await resolveAuthorizedPreviewContext({
			workerSession: true,
			appId: parsed.appId,
			personaUuid: parsed.personaUuid,
			required: "view",
			device: parsed.device,
			loadBlueprint: true,
		});
		if (context.kind !== "ready") return context;
		if (!context.blueprint || context.baseSeq === undefined)
			throw new SearchChoiceUnavailable();
		const doc = context.blueprint;
		const localization = effectiveAppLocalization(doc.localization);
		const language = localization.languageOrder.find(
			(tag) => localization.wireCodes[tag] === context.device.appLanguage,
		);
		if (!language) throw new SearchChoiceUnavailable();
		const menus = new Set(
			[...parsed.sources, ...parsed.prior].map((source) => source.moduleUuid),
		);
		const claimSelections = [
			...(parsed.selection ? [parsed.selection] : []),
			...(parsed.selections ?? []),
		];
		if (
			previewPlatformRules(context.device.platform).inlineSearchCaseNotHeld ===
				"refresh-required" &&
			[...parsed.sources, ...claimSelections.map(({ source }) => source)].some(
				({ moduleUuid }) => {
					const module = doc.modules[moduleUuid];
					return module && moduleFormsReadSearch(module);
				},
			)
		)
			return { kind: "refused", message: INLINE_SEARCH_REFRESH_REQUIRED };
		const priorSelections = parsed.priorSelections ?? [];
		for (const { source } of claimSelections) menus.add(source.moduleUuid);
		for (const { moduleUuid, sourceModule } of priorSelections) {
			menus.add(moduleUuid);
			menus.add(sourceModule);
		}
		const tableIds = new Set(
			extractLookupReferenceOccurrences(
				doc,
				PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
			)
				.filter(
					(occurrence) =>
						occurrence.location.scope === "module" &&
						menus.has(occurrence.carrierUuid),
				)
				.map((occurrence) => occurrence.tableId),
		);
		const snapshot = await context.store.readDeviceCaseDatabase({
			appId: parsed.appId,
			restoreScope: context.restoreScope,
		});
		const world: ServerSearchWorld = {
			doc,
			language,
			appId: parsed.appId,
			projectId: context.scope.projectId,
			identity: context.identity,
			device: context.device,
			deviceCases: {
				...snapshot,
				locations: await workerLocationFixture(
					parsed.appId,
					doc,
					context.identity.personaUuid,
				),
			},
			lookup: tableIds.size
				? await readPreviewLookup(context.scope, [...tableIds])
				: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
			caseTypeSchemas: buildCaseTypeMap(doc),
			timeZone:
				parsed.viewerTimeZone === undefined
					? Intl.DateTimeFormat().resolvedOptions().timeZone
					: resolveViewerTimeZone(parsed.viewerTimeZone),
			restoreScope: context.restoreScope,
			selections: {},
		};
		const appId = parsed.appId;
		const blueprintDigest = canonicalJsonDigest(toPersistableDoc(doc));
		const sealOf = (seal: z.output<typeof claimSeal>, sourceModule: Uuid) => {
			const maximum = menuWithInheritedCaseSettings(doc, sourceModule)
				?.caseListConfig?.selection?.maximum;
			const audience = selectionAudience(
				{
					appId,
					moduleUuid: sourceModule,
					previewRun: seal.previewRun,
					blueprintDigest,
				},
				context,
			);
			if (maximum === undefined || audience === undefined)
				throw new SearchChoiceUnavailable();
			return { id: seal.id, revision: seal.revision, audience, maximum };
		};
		const priorByModule = new Map(
			priorSelections.map((prior) => [
				prior.moduleUuid,
				{ request: prior, seal: sealOf(prior, prior.sourceModule) },
			]),
		);
		if (priorByModule.size !== priorSelections.length)
			throw new SearchChoiceUnavailable();
		const prior = [...parsed.prior];
		if (priorByModule.size > 0) {
			const db = await getCaseStoreDatabase();
			await db.transaction().execute(async (tx) => {
				for (const { request, seal } of priorByModule.values()) {
					const resolved = await readSealedPreviewSelection(
						tx,
						seal.audience,
						seal.id,
						seal.revision,
						seal.maximum,
					);
					if (!resolved) throw new SearchChoiceUnavailable();
					prior.push({
						moduleUuid: request.moduleUuid,
						caseIds: resolved.records.map(({ caseId }) => caseId),
						answers: request.answers,
						defaultSearch: request.defaultSearch,
					});
				}
			});
		}
		const fromSearches = await searchClaimMemberships(
			world,
			parsed.sources,
			prior,
		);
		const sealedSearches: NonNullable<
			Parameters<typeof context.store.claimCases>[0]["sealedSearches"]
		>[number][] = [];
		for (const selection of claimSelections) {
			const memberships = await searchClaimMemberships(
				world,
				[],
				prior,
				selection.source,
			);
			const own = memberships.pop();
			if (!own) throw new SearchChoiceUnavailable();
			fromSearches.push(...memberships);
			sealedSearches.push({
				...sealOf(selection, selection.source.moduleUuid),
				query: own.query,
			});
		}
		const securedParents = new Set<Uuid>();
		const unsealed = fromSearches.filter((membership) => {
			const module = membership.prerequisiteModule;
			if (module === undefined) return true;
			const prior = priorByModule.get(module);
			if (prior === undefined) return true;
			if (!securedParents.has(module)) {
				securedParents.add(module);
				sealedSearches.push({
					...prior.seal,
					query: membership.query,
					prerequisite: true,
				});
			}
			return false;
		});
		const { created, alreadyClaimed } = await context.store.claimCases({
			appId,
			caseIds: parsed.caseIds,
			fromSearches: unsealed,
			...(sealedSearches.length > 0 && { sealedSearches }),
			expectedAppMutationSeq: context.baseSeq,
		});
		return claimSelections.length > 0
			? { kind: "claimed-selection", created: created.length }
			: { kind: "claimed", created, alreadyClaimed };
	} catch (err) {
		return searchClaimFailure(err, args.appId);
	}
}

/** Close every claim the running worker holds in this app, Release claimed
 *  cases in the identity menu. A closed claim seeds nothing, so its host
 *  leaves the worker's device unless the worker holds it another way. */
export async function releaseClaimedCasesAction(args: {
	appId: string;
	personaUuid?: string;
}): Promise<ReleaseClaimedCasesResult> {
	try {
		const parsed = workerClaimsArgs.parse(args);
		const context = await resolveAuthorizedPreviewContext({
			appId: parsed.appId,
			personaUuid: parsed.personaUuid,
			required: "view",
		});
		if (context.kind !== "ready") return context;
		const { released } = await context.store.releaseClaims({
			appId: parsed.appId,
		});
		return { kind: "released", released };
	} catch (err) {
		if (err instanceof AppAccessError)
			return claimAccessRefusal(err, CLAIM_RELEASE_VIEWER_MESSAGE);
		reportUnexpectedActionError("releaseClaimedCases", err, {
			appId: args.appId,
		});
		return { kind: "refused", message: CLAIM_RELEASE_REFUSED_MESSAGE };
	}
}

/** How many open claims the running worker holds in this app. */
export async function countClaimedCasesAction(args: {
	appId: string;
	personaUuid?: string;
}): Promise<CountClaimedCasesResult> {
	try {
		const parsed = workerClaimsArgs.parse(args);
		const context = await resolveAuthorizedPreviewContext({
			appId: parsed.appId,
			personaUuid: parsed.personaUuid,
			required: "view",
		});
		if (context.kind !== "ready") return context;
		const count = await context.store.countClaims({ appId: parsed.appId });
		return { kind: "count", count };
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "refused", message: "App not found." };
		reportUnexpectedActionError("countClaimedCases", err, {
			appId: args.appId,
		});
		return { kind: "refused", message: CLAIM_COUNT_REFUSED_MESSAGE };
	}
}

/**
 * The consent preview for a failable kind conversion: what retyping
 * `(caseType, property)` to `toType` would do to the stored rows —
 * counts + samples computed with the migration's own cast over the
 * migration's own population (held cases included), so the impact
 * dialog and the migration can't disagree about the same data.
 * Read-only; the convert itself commits through the ordinary gated
 * mutation path after the user agrees.
 */
export async function conversionImpactAction(args: {
	appId: string;
	caseType: string;
	property: string;
	toType: CasePropertyDataType;
}): Promise<ConversionImpactResult> {
	try {
		const identity = await resolvePreviewIdentity();
		if (!identity) return { kind: "unauthenticated" };
		const store = await gatedCaseStore(args.appId, identity, "view");
		const impact = await store.conversionImpact({
			appId: args.appId,
			caseType: args.caseType,
			property: args.property,
			toType: args.toType,
		});
		return { kind: "impact", ...impact };
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		reportUnexpectedActionError("conversionImpact", err, {
			appId: args.appId,
			caseType: args.caseType,
		});
		return {
			kind: "error",
			message: "We couldn't check the saved data. Try again.",
		};
	}
}

/**
 * Load a single case row plus its ancestor chain for a case-loading
 * form or URL-backed Details screen. `ancestorDepth` is the form's reachable-chain depth
 * (`reachableCaseTypes(...).length - 1`) — how many parent hops any
 * `#<type>/<prop>` ref on the form can address. Client-supplied, so
 * `walkAncestors` clamps it server-side.
 *
 * Details may additionally send the live `caseListConfig` and the small
 * `caseTypes` catalog. Those values project calculated display columns for
 * this one identity-loaded row; they never apply the Results filter, sort,
 * or page. Form callers omit both and keep the raw-row path.
 */
export async function loadCaseDataAction(
	...args: Parameters<typeof loadCaseData>
): Promise<LoadCaseDataResult> {
	return encodeCaseReply(await loadCaseData(...args));
}

async function loadCaseData(
	appId: string,
	caseType: string,
	caseId: string,
	ancestorDepth: number,
	caseListConfig?: CaseListConfig,
	caseTypes?: readonly CaseType[],
	viewerTimeZone?: string,
	includeHeld?: boolean,
	/** Which persona Preview is running as, if any — a selector, never an
	 *  identity. */
	personaUuid?: string,
	/**
	 * True for the RUNNING app's screens, which may only open a case the
	 * worker's device would hold. The builder's review dialog leaves it unset
	 * and reads the tenant — it is looking at stored data on the author's
	 * behalf, not standing at a device.
	 *
	 * Explicit rather than inferred from `includeHeld`. A held case is
	 * definitionally not on a device, so today the two happen to coincide, but
	 * an authoring surface that opened an unheld case would then be scoped
	 * silently — and a case that quietly stops loading is the hardest kind of
	 * regression to attribute. Client-supplied is safe here: it can only
	 * narrow, and Project membership is what authorizes the read either way.
	 */
	deviceScoped?: boolean,
	/** Selected nested-menu parents. When present, the identity read must belong
	 * to their direct non-extension case-index population. */
	parentCase?: ParentCaseSelection,
	blueprint?: BlueprintDocShape,
	moduleUuid?: string,
	/** The case was chosen from the Results of a search of `moduleUuid`, so a
	 *  device-scoped read reads it as the search found it. */
	search?: boolean,
	/** The viewer's latest position for a Details column's `here()`; `null`
	 *  or omitted while the browser has shared none. Never stored or logged. */
	viewerLocation?: ViewerLocation | null,
	/** The device Preview runs on (`previewDevice.ts`), plain JSON. */
	device?: PreviewDevice,
	/** The completed search-input instance of a menu whose forms read the search.
	 * One value per present prompt, already projected by completedDetailAnswers. */
	searchAnswers?: Readonly<Record<string, string>>,
	language?: string,
	selectionMenuUuid?: string,
	resultDetail?: import("./caseDataBindingTypes").SearchResultDetailOpening,
	deviceJournal?: RunningCaseReadArgs["deviceJournal"],
	detailPage?: DetailRecordPageRequest,
	pinned?: PinnedCaseDisplay,
): Promise<LoadCaseDataResult> {
	try {
		/* The worker's zone, read once for every date these Details read. */
		const zone = resolveViewerTimeZone(viewerTimeZone);
		const context = await resolveAuthorizedPreviewContext({
			workerSession: true,
			appId,
			personaUuid,
			required: "view",
			loadBlueprint: true,
			device,
		});
		if (context.kind !== "ready") return context;
		const { identity, store, scope } = context;
		const rules = previewPlatformRules(context.device.platform);
		const androidResults =
			rules.searchResultCalculations === "returned-records";
		const session = previewSessionValues(identity, context.device);
		let environment: PreviewSearchEnvironment | undefined;
		if (caseListConfig !== undefined) {
			const candidate = candidateSearchEnvironment({
				blueprint,
				moduleUuid,
				caseType,
				caseListConfig,
				exact: false,
			});
			if (!candidate.ok) return { kind: "error", message: candidate.message };
			environment = candidate.environment;
		}
		let selectionOwner = environment?.moduleUuid;
		if (
			selectionMenuUuid !== undefined &&
			selectionMenuUuid !== selectionOwner
		) {
			const choosing = environment?.doc.modules[selectionMenuUuid];
			const source =
				choosing &&
				environment &&
				resolveCaseFormContext(environment.doc.modules, choosing.uuid);
			if (
				!source ||
				(environment?.moduleUuid !== source.sourceModuleUuid &&
					environment?.moduleUuid !== source.inlineModuleUuid)
			)
				return {
					kind: "error",
					message:
						"The case context has changed. Open the case again to see its current details.",
				};
			selectionOwner = choosing?.uuid;
		}
		const resultDetailRead =
			resultDetail === undefined
				? undefined
				: await (async () => {
						const menu =
							selectionOwner && environment?.doc.modules[selectionOwner];
						if (!menu || !environment || deviceScoped !== true) return;
						const columns =
							(rules.searchResultDetailText || androidResults) &&
							menu.uuid === environment.moduleUuid
								? searchResultDetailColumns(
										environment.doc,
										menu,
										context.device.platform,
									).filter(showsSearchResultOnDetail)
								: [];
						const frame = await readKeptSearchResultDetailFrame(
							{
								appId,
								moduleUuid: menu.uuid,
								caseType,
								submission: resultDetail.submission,
								previewRun: resultDetail.previewRun,
							},
							context,
							resultDetail.receipt,
							caseId,
						);
						if (!frame) return;
						const byInput = new Map(
							frame.answers.map(({ inputUuid, answer }) => [inputUuid, answer]),
						);
						const values = new Map(
							frame.calculations?.[0]?.values.map(({ columnUuid, value }) => [
								columnUuid,
								value,
							]),
						);
						if (
							!hasSubmittedSearchResultAnswers(columns, byInput) ||
							(!androidResults &&
								columns.some(
									(column) =>
										"inputUuids" in column && !values.has(column.columnUuid),
								))
						)
							return;
						/* Only this lookup uses the document and language of the
						 * original Search. Details display that response in the
						 * worker's current language until the Search runs again. */
						let resultSnapshot: SearchResultsSnapshot | undefined;
						if (frame.resultInstanceReceipt) {
							if (!frame.resultDocument || !frame.resultLanguage) return;
							resultSnapshot = await readKeptSearchResult(
								{
									appId,
									caseType,
									moduleUuid: menu.uuid,
									submission: resultDetail.submission,
									document: frame.resultDocument,
								},
								{
									...context,
									device: {
										...context.device,
										appLanguage: frame.resultLanguage,
									},
								},
								frame.resultInstanceReceipt,
							);
							if (!resultSnapshot) return;
						}
						return {
							values: {
								...Object.fromEntries(values),
								...searchResultDetailProjection(columns, byInput),
							},
							resultSnapshot,
							inputValues: frame.inputValues,
						};
					})();
		const resultProjection = resultDetailRead?.values;
		if (resultDetail !== undefined && resultProjection === undefined)
			return {
				kind: "error",
				message:
					"This Search result is no longer available. You can run Search again.",
			};

		const lookupTableSchemas = await loadLookupTableSchemas(
			scope,
			collectConfigLookupTableIds(caseListConfig),
		);
		const searchSession =
			environment === undefined
				? session
				: {
						...session,
						userPropertySlugs: recordFromEntries(
							userPropertySlugsByUuid(environment.doc),
						),
					};
		// A retained response already holds the completed instance. Rebuilding
		// it as a widget submission would drop an automatic Search's address.
		const retainedAnswers = resultDetailRead?.resultSnapshot?.formSearchAnswers;
		const expressionInputValues = retainedAnswers
			? new Map(retainedAnswers)
			: resultDetailRead?.inputValues && caseListConfig
				? searchInputInstanceValues(
						caseListConfig.searchInputs,
						searchInputValuesFromWire(resultDetailRead.inputValues),
						{ searchAnswerSource: rules.searchAnswerSource },
					)
				: searchInputValuesFromWire(searchAnswers ?? {});
		const readDoc = environment?.doc ?? context.blueprint;
		const searchRecord = readsSearchPopulation(
			readDoc,
			selectionOwner ?? moduleUuid,
			search === true || resultProjection !== undefined,
		);
		const deviceCases = runningDeviceCases(
			appId,
			context,
			deviceScoped === true ? deviceJournal : undefined,
		);
		const deviceCasePatch =
			deviceScoped === true &&
			(!searchRecord || (detailPage && resultDetailRead?.resultSnapshot))
				? await deviceCases.patch()
				: undefined;
		const readOptions: Parameters<typeof readCaseData>[1] = {
			...(!searchRecord && deviceCasePatch && { deviceCasePatch }),
			...(searchRecord &&
				readDoc && {
					searchResultStorage: previewSearchResultStorage(
						rules,
						readDoc.appSettings,
					),
				}),
			...(environment !== undefined && {
				locale: previewCaseListOrderLocale(
					environment.doc,
					caseType,
					language ??
						effectiveAppLocalization(environment.doc.localization)
							.sourceLanguage,
				),
			}),
			contextModuleUuid: environment?.moduleUuid,
			inlineSearch:
				environment &&
				moduleFormsReadSearch(environment.doc.modules[environment.moduleUuid]),
			appId,
			caseType,
			caseId,
			ancestorDepth,
			parentCase,
			caseListConfig,
			includeHeld: resultDetail === undefined && includeHeld,
			lookupTableSchemas,
			bindings: previewCaseStoreBindings(
				searchSession,
				rules,
				caseListConfig?.searchInputs,
				expressionInputValues,
				zone,
				viewerLocation ?? null,
				environment?.doc,
			),
			caseTypeSchemas:
				environment === undefined
					? caseTypes && caseTypes.length > 0
						? new Map(caseTypes.map((entry) => [entry.name, entry]))
						: context.blueprint && buildCaseTypeMap(context.blueprint)
					: buildCaseTypeMap(environment.doc),
			...(deviceScoped !== true
				? { reading: environmentReading(environment) }
				: runningRead(searchRecord, context.restoreScope)),
		};
		const detailResultSnapshot =
			resultDetailRead?.resultSnapshot &&
			detailSearchSnapshot(
				resultDetailRead.resultSnapshot,
				appId,
				scope.projectId,
				context.restoreScope,
			);
		const resultMenu =
			environment && selectionOwner === environment.moduleUuid
				? environment.doc.modules[environment.moduleUuid]
				: undefined;
		const result = await readCaseData(store, {
			...readOptions,
			pinned,
			detailResultSnapshot,
			...(resultMenu &&
				resultDetailRead && {
					projectedSearchColumns: projectedSearchColumns(
						resultMenu,
						context.device.platform,
					),
				}),
		});
		if (result.kind !== "row") return result;
		let row =
			resultProjection === undefined
				? result.row
				: {
						...result.row,
						calculated: { ...result.row.calculated, ...resultProjection },
					};
		if (
			androidResults &&
			environment &&
			resultMenu &&
			resultDetailRead?.resultSnapshot
		) {
			const columns =
				pinned === "line"
					? []
					: androidSearchResultColumns(
							resultMenu,
							pinned === "tile" ? "list" : "detail",
							environment.doc,
						);
			[row] = await projectAuthorizedAndroidSearchResultColumns({
				appId,
				doc: environment.doc,
				menu: resultMenu,
				bindings: readOptions.bindings,
				columns,
				rows: [row],
				results: resultDetailRead.resultSnapshot,
				context,
				loadDeviceCases: deviceCases.load,
				locale: readOptions.locale,
				timeZone: zone,
			});
		}
		if (detailPage === undefined) return { ...result, row };
		const tabId = uuidSchema.safeParse(detailPage.tabId).data;
		const { offset } = detailPage;
		const menu = environment?.doc.modules[environment.moduleUuid];
		if (
			!tabId ||
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!environment ||
			!menu ||
			deviceScoped !== true ||
			(!readOptions.restoreScope && !resultDetailRead?.resultSnapshot)
		) {
			return {
				kind: "error",
				message: "Open the case again to see these records.",
			};
		}
		const recordPage = await readDetailRecordsPage(store, {
			doc: environment.doc,
			module: menu,
			language:
				language ??
				effectiveAppLocalization(environment.doc.localization).sourceLanguage,
			selected: { ...readOptions, ...(deviceCasePatch && { deviceCasePatch }) },
			resultSnapshot: detailResultSnapshot,
			row,
			tabId,
			platform: context.device.platform,
			loadPlaces: () =>
				workerLocationFixture(
					appId,
					environment.doc,
					context.identity.personaUuid,
				),
			offset,
			limit: 40,
		});
		return { ...result, row, ...(recordPage && { recordPage }) };
	} catch (err) {
		// A Project-membership denial (`resolveAppScope` → `AppAccessError`)
		// is expected, not a fault: collapse it to the IDOR-safe not-found
		// `error` arm WITHOUT alerting (`reportUnexpectedActionError`).
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		if (err instanceof ViewerTimeZoneUnreadableError)
			return unreadableTimeZoneResult(err);
		const refusal = serverPreviewDataRefusalOf(err);
		if (refusal !== undefined)
			return { kind: "data-refused", reason: refusal.reason };
		reportUnexpectedActionError("loadCaseData", err, { appId, caseType });
		return {
			kind: "error",
			message: "We couldn't load the case. Try again.",
		};
	}
}

/** Load the selected worker's complete device casedb. The client supplies only
 * an app id, an optional persona selector and whether a form reads places;
 * authorization, committed topology, actor/owner separation, and
 * restore-scope expansion are all server-owned. The worker's claims are case
 * rows it owns, so the restore holds them and their hosts. */
export async function loadCaseDatabaseSnapshotAction(
	...args: Parameters<typeof loadCaseDatabaseSnapshot>
): Promise<LoadCaseDatabaseSnapshotResult> {
	return encodeCaseReply(await loadCaseDatabaseSnapshot(...args));
}

async function loadCaseDatabaseSnapshot(
	appId: string,
	personaUuid?: string,
	/** Some form reads places (`expressionCaseReads.ts::appReadsPlaces`, over
	 * the builder's document, which an edit reaches before its save), so the
	 * snapshot carries the worker's `locations` fixture. Places are the
	 * worker's own, so asking for them reveals nothing the worker's device
	 * would not hold. */
	includePlaces = false,
	device?: PreviewDevice,
): Promise<LoadCaseDatabaseSnapshotResult> {
	try {
		const context = await resolveAuthorizedPreviewContext({
			workerSession: true,
			appId,
			personaUuid,
			device,
			required: "view",
			loadBlueprint: true,
		});
		if (context.kind !== "ready") return context;
		const cases = await readCaseDatabaseSnapshot(context.store, {
			appId,
			restoreScope: context.restoreScope,
		});
		const snapshot = { ...cases, workerGroups: context.restoreScope.groups };
		if (!includePlaces) return { kind: "data", snapshot };
		return {
			kind: "data",
			snapshot: {
				...snapshot,
				locations: await workerLocationFixture(
					appId,
					context.blueprint,
					context.identity.personaUuid,
				),
			},
		};
	} catch (err) {
		if (err instanceof AppAccessError) {
			return { kind: "error", message: "App not found." };
		}
		reportUnexpectedActionError("loadCaseDatabaseSnapshot", err, { appId });
		return {
			kind: "error",
			message: "We couldn't load the case data. Try again.",
		};
	}
}

export async function populateSampleCasesAction(
	appId: string,
	caseType: CaseType,
	personaUuid?: string,
): Promise<PopulateSampleCasesResult> {
	try {
		const context = await resolveAuthorizedPreviewContext({
			appId,
			personaUuid,
			required: "edit",
			loadBlueprint: true,
		});
		if (context.kind !== "ready") return context;
		// The LIVE `CaseType` definition comes straight from the client —
		// the generator reads only its property declarations + `parent_type`.
		// The index each child names its parent by comes from the committed
		// blueprint, the one a submission's links come from, so a form's read
		// of the parent finds a generated child's parent as it finds a
		// submitted one's. `resolveAuthorizedPreviewContext` verifies the actor
		// holds `edit` on the app's Project before binding the store, so a
		// crafted `appId` for another Project is rejected — the client-supplied
		// id is otherwise unchecked — and generated rows land in that shared
		// Project's store.
		return await seedSampleCases(context.store, {
			appId,
			caseType,
			...sampleParentLink(context.blueprint, caseType),
		});
	} catch (err) {
		// A Project-membership denial (`resolveAppScope` → `AppAccessError`)
		// is expected, not a fault: collapse it to the IDOR-safe not-found
		// `error` arm WITHOUT alerting (`reportUnexpectedActionError`).
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		// Sample-data generation: a `CasePropertiesValidationError`
		// here means the GENERATOR produced data its own schema
		// rejects (a bug), so it alerts alongside any raw DB error.
		reportUnexpectedActionError(
			"populateSampleCases",
			err,
			{
				appId,
				caseType: caseType.name,
			},
			{ treatValidationAsBug: true },
		);
		return mapPopulateSampleCasesError(err);
	}
}

/**
 * Drop every existing case row for `(appId, caseType)` and regenerate
 * a fresh sample population. Structural mirror of
 * `populateSampleCasesAction` — same session resolution, same LIVE
 * client-supplied `CaseType`, same typed-error mapping through
 * `mapPopulateSampleCasesError`. Delegates to `resetSampleCases`
 * which wraps the case-store's atomic `resetSampleData` (delete +
 * regenerate in one transaction).
 *
 * The success arm carries `inserted: number` (the count of
 * regenerated rows). The deleted count is intentionally absent from
 * the result shape — the user-facing UX names the action "Reset
 * sample data", and exposing the two-step composition would leak
 * the atomic contract the case-store was designed to hide.
 */
export async function resetSampleCasesAction(
	appId: string,
	caseType: CaseType,
	personaUuid?: string,
): Promise<PopulateSampleCasesResult> {
	try {
		const context = await resolveAuthorizedPreviewContext({
			appId,
			personaUuid,
			required: "edit",
			loadBlueprint: true,
		});
		if (context.kind !== "ready") return context;
		return await resetSampleCases(context.store, {
			appId,
			caseType,
			...sampleParentLink(context.blueprint, caseType),
		});
	} catch (err) {
		// A Project-membership denial (`resolveAppScope` → `AppAccessError`)
		// is expected, not a fault: collapse it to the IDOR-safe not-found
		// `error` arm WITHOUT alerting (`reportUnexpectedActionError`).
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		// See `populateSampleCasesAction` — a validation failure on
		// generated rows is a generator bug, so it alerts too.
		reportUnexpectedActionError(
			"resetSampleCases",
			err,
			{
				appId,
				caseType: caseType.name,
			},
			{ treatValidationAsBug: true },
		);
		return mapPopulateSampleCasesError(err);
	}
}

/**
 * List a case type's kept values (`parked_case_values` joined to
 * their live cases, verdicts computed server-side) for the review
 * screen AND the discovery surfaces — the Case data badge/popover
 * derive their active count from the same list so one invalidation
 * refreshes every representation. Timestamps cross as ISO strings to
 * keep the payload plain JSON.
 */
export async function loadParkedValuesAction(args: {
	appId: string;
	caseType: string;
}): Promise<LoadParkedValuesResult> {
	try {
		const identity = await resolvePreviewIdentity();
		if (!identity) return { kind: "unauthenticated" };
		const store = await gatedCaseStore(args.appId, identity, "view");
		const entries = await store.listParkedValues({
			appId: args.appId,
			caseType: args.caseType,
		});
		return {
			kind: "entries",
			entries: entries.map((entry) => ({
				...entry,
				createdAt: entry.createdAt.toISOString(),
				dismissedAt: entry.dismissedAt?.toISOString() ?? null,
			})),
		};
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		reportUnexpectedActionError("loadParkedValues", err, {
			appId: args.appId,
			caseType: args.caseType,
		});
		return {
			kind: "error",
			message: "We couldn't load the data to review. Try again.",
		};
	}
}

/**
 * Restore kept values onto their cases. The store re-proves
 * every entry safe (row exists, key free, value conforms to the
 * CURRENT schema) — a blocked entry counts in `kept`, so a stale
 * client racing a teammate degrades to an honest partial rather than
 * an error. The client re-lists afterwards either way.
 */
export async function restoreParkedValuesAction(args: {
	appId: string;
	ids: string[];
}): Promise<RestoreParkedValuesResult> {
	try {
		const identity = await resolvePreviewIdentity();
		if (!identity) return { kind: "unauthenticated" };
		const store = await gatedCaseStore(args.appId, identity, "edit");
		const result = await store.restoreParkedValues({
			appId: args.appId,
			ids: args.ids,
		});
		return { kind: "restored", ...result };
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		reportUnexpectedActionError("restoreParkedValues", err, {
			appId: args.appId,
		});
		return {
			kind: "error",
			message: "We couldn't restore the values. Try again.",
		};
	}
}

/**
 * Toggle the soft archive on kept entries — `dismissed: true`
 * for Dismiss (and its bulk form), `false` for the undo toast's
 * un-dismiss. Never deletes.
 */
export async function setParkedValuesDismissedAction(args: {
	appId: string;
	ids: string[];
	dismissed: boolean;
}): Promise<SetParkedValuesDismissedResult> {
	try {
		const identity = await resolvePreviewIdentity();
		if (!identity) return { kind: "unauthenticated" };
		const store = await gatedCaseStore(args.appId, identity, "edit");
		const count = await store.setParkedValuesDismissed({
			appId: args.appId,
			ids: args.ids,
			dismissed: args.dismissed,
		});
		return { kind: "toggled", count };
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		reportUnexpectedActionError("setParkedValuesDismissed", err, {
			appId: args.appId,
		});
		return {
			kind: "error",
			message: "We couldn't update the entries. Try again.",
		};
	}
}

/**
 * The Replace path: write a typed replacement value to the entry's case
 * through the standard validated update, then archive the entry (its
 * original value stays readable under Dismissed). Validation
 * failures come back as the typed `invalid-value` arm for inline
 * rendering in the Replace editor; a vanished entry (teammate restored
 * it, case row replaced) is the `not-found` arm — both expected
 * control flow, not faults.
 */
export async function replaceParkedValueAction(args: {
	appId: string;
	id: string;
	value: JsonValue;
}): Promise<ReplaceParkedValueResult> {
	try {
		const identity = await resolvePreviewIdentity();
		if (!identity) return { kind: "unauthenticated" };
		const store = await gatedCaseStore(args.appId, identity, "edit");
		await store.replaceParkedValue({
			appId: args.appId,
			id: args.id,
			value: args.value,
		});
		return { kind: "replaced" };
	} catch (err) {
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		if (err instanceof CasePropertiesValidationError)
			return { kind: "invalid-value", failures: err.failures };
		if (err instanceof ParkedValueNotFoundError) return { kind: "not-found" };
		// The entry lookup and the row write run in separate transactions,
		// so the case can vanish between them (a sample-data replace's
		// cascade) — the same "moved on" outcome as a vanished entry, not
		// a fault to surface raw.
		if (err instanceof CaseNotFoundError) return { kind: "not-found" };
		reportUnexpectedActionError("replaceParkedValue", err, {
			appId: args.appId,
		});
		return {
			kind: "error",
			message: "We couldn't save the replacement. Try again.",
		};
	}
}

/**
 * Load Filters-section authoring-surface live-preview rows + the
 * full matching count. Resolves the request's session, constructs
 * a Project-scoped `CaseStore` via `gatedCaseStore` (view),
 * and delegates to `readFilterPreview` which routes through
 * `caseStore.query` (row sample) + `caseStore.count`
 * (totality figure) — both compile the same predicate through the
 * same stack so the count + row-list pair is internally consistent.
 *
 * At the wire boundary, both the case-list config and blueprint are
 * parsed before they reach the predicate compiler. Session resolution
 * happens first, matching every other action in this file, so an expired
 * session returns `unauthenticated` without doing parse or store work.
 *
 * Authoring-surface contract: the caller MUST suppress the action
 * while the filter editor reports `valid: false`. An invalid
 * predicate AST reaching `compileExpression` would throw at the SQL
 * layer; the editor's validity gate is the primary defense, and
 * the typed-error arms surface only the structural failures the
 * gate cannot catch.
 */
export async function loadFilterPreviewAction(
	...args: Parameters<typeof loadFilterPreview>
): Promise<LoadFilterPreviewResult> {
	return encodeCaseReply(await loadFilterPreview(...args));
}

async function loadFilterPreview(args: {
	appId: string;
	caseType: string;
	blueprint: BlueprintDocShape;
	caseListConfig: CaseListConfig;
	/** The module whose list this is, so the sample follows its order. */
	moduleUuid?: string;
	excludedOwnerIdsExpression?: Expression;
	limit?: number;
	/** Viewer IANA timezone for `format-date` rendering; UTC when omitted. */
	viewerTimeZone?: string;
}): Promise<LoadFilterPreviewResult> {
	try {
		// Session-first matches every other action in this file. An
		// unauthenticated request short-circuits before the parse
		// work runs. The session is read ONCE and the identity rebuilt
		// from it below once the project space is known, so the two
		// resolutions cannot disagree about who is asking.
		const session = await getSession();
		if (session === null) return { kind: "unauthenticated" };
		const identity = previewAsMe(session.user);
		if (!identity) return { kind: "unauthenticated" };

		// Wire-boundary parse. `caseListConfig` comes first because its
		// shape is structurally independent of the blueprint.
		const parsedConfig = caseListConfigSchema.safeParse(args.caseListConfig);
		if (!parsedConfig.success) {
			const firstIssue = parsedConfig.error.issues[0];
			const message =
				firstIssue !== undefined
					? `${firstIssue.path.join(".") || "<root>"}: ${firstIssue.message}`
					: "Case-list configuration is malformed.";
			return { kind: "invalid-config", message };
		}
		// Strip the in-memory `fieldParent` index before the strict
		// parse. The helper is
		// null-safe so a malformed wire payload surfaces as the typed
		// `invalid-blueprint` arm rather than a thrown destructure.
		const parsedBlueprint = blueprintDocSchema.safeParse(
			stripDerivedFieldParent(args.blueprint),
		);
		if (!parsedBlueprint.success) {
			const firstIssue = parsedBlueprint.error.issues[0];
			const message =
				firstIssue !== undefined
					? `${firstIssue.path.join(".") || "<root>"}: ${firstIssue.message}`
					: "Blueprint is malformed.";
			return { kind: "invalid-blueprint", message };
		}
		const candidateDoc = hydratePersistedBlueprint(parsedBlueprint.data);

		const {
			store,
			scope,
			projectId,
			role: accessRole,
		} = await gatedCaseStoreWithScope(args.appId, identity, "view");
		/* The filter preview compiles the SAME `#user/...` references the
		 * running app does, so it must bind the same project space. Left on
		 * the unthreaded identity, `commcare_project` compiled to empty here
		 * and to the real domain in the app, and an author would tune a
		 * filter against an answer their app never gives. */
		const projectSpace = await previewProjectSpaceFor({
			appId: args.appId,
			projectId,
			role: accessRole,
			actorUserId: identity.actorUserId,
		});
		/* The SAME session user, re-projected with the project space now
		 * that it is known. Rebuilding from the held session rather than
		 * re-resolving means there is no second read to fail and no
		 * fallback to an unthreaded identity — a fallback would compile
		 * `#user/commcare_project` as absent and show the author a row set
		 * the running app never shows, with no sign anything degraded. */
		const boundIdentity = previewAsMe(session.user, undefined, projectSpace);
		if (!boundIdentity) return { kind: "unauthenticated" };
		const lookupTableSchemas = await loadLookupTableSchemas(
			{
				...scope,
				worker: {
					scope: {
						appId: args.appId,
						projectId,
						actorUserId: identity.actorUserId,
					},
					grant: { kind: "session", sessionId: session.session.id },
				},
			},
			collectConfigLookupTableIds(parsedConfig.data),
		);
		const excludedLookupData = await loadExpressionLookupData(
			{
				...scope,
				worker: {
					scope: {
						appId: args.appId,
						projectId,
						actorUserId: identity.actorUserId,
					},
					grant: { kind: "session", sessionId: session.session.id },
				},
			},
			[args.excludedOwnerIdsExpression],
		);
		/* The builder's sample is the author's view of stored data, read with
		 * the session values of the platform the app previews on by default. */
		const sampleDevice = defaultPreviewDevice(candidateDoc, undefined);
		const searchSession: PreviewSearchSessionValues = {
			...previewSessionValues(boundIdentity, sampleDevice),
			// This action intentionally previews the parsed candidate document,
			// so immutable worker references must resolve through that candidate's
			// catalog. Authorization still belongs to the server-resolved member.
			userPropertySlugs: recordFromEntries(
				userPropertySlugsByUuid(candidateDoc),
			),
		};
		const candidateModule =
			args.moduleUuid === undefined
				? undefined
				: candidateDoc.modules[args.moduleUuid];
		if (
			args.excludedOwnerIdsExpression !== undefined &&
			candidateModule === undefined
		)
			return {
				kind: "invalid-config",
				message:
					"The availability expression has no current menu. Reload the app and try again.",
			};
		const excludedOwnerIds =
			args.excludedOwnerIdsExpression === undefined ||
			candidateModule === undefined
				? undefined
				: parseExcludedOwnerIds(
						evaluatePreviewSearchExpression(
							args.excludedOwnerIdsExpression,
							requireExpressionContext(
								candidateDoc,
								{
									entity: "module",
									uuid: candidateModule.uuid,
									slot: "excluded_owner_ids",
								},
								excludedLookupData?.naming,
							),
							searchSession,
							undefined,
							undefined,
							excludedLookupData,
						),
					);
		return await readFilterPreview(store, {
			appId: args.appId,
			caseType: args.caseType,
			// The list being previewed is the draft configuration, read the way
			// its module's Search (or its absence) makes the running list read.
			reading: caseQueryReadingFor({
				caseListConfig: parsedConfig.data,
				caseSearchConfig: candidateModule?.caseSearchConfig,
			}),
			limit: args.limit,
			caseListConfig: parsedConfig.data,
			lookupTableSchemas,
			bindings: previewCaseStoreBindings(
				searchSession,
				previewPlatformRules(sampleDevice.platform),
				parsedConfig.data.searchInputs,
				new Map(),
				args.viewerTimeZone,
				/* The builder's sample is the author's view of stored data, not
				 * a worker standing somewhere: `here()` reads blank. */
				null,
				candidateDoc,
			),
			excludedOwnerIds,
			listOwnerClause:
				args.excludedOwnerIdsExpression !== undefined &&
				excludedOwnerClauseWritten(args.excludedOwnerIdsExpression),
			caseTypeSchemas: buildCaseTypeMap(candidateDoc),
			order: caseStoreOrder(
				candidateDoc,
				{
					caseType: args.caseType,
					caseListConfig: parsedConfig.data,
					moduleUuid: args.moduleUuid,
				},
				sampleDevice.platform,
			),
		});
	} catch (err) {
		// A Project-membership denial (`resolveAppScope` → `AppAccessError`)
		// is expected, not a fault: collapse it to the IDOR-safe not-found
		// `error` arm WITHOUT alerting (`reportUnexpectedActionError`).
		if (err instanceof AppAccessError)
			return { kind: "error", message: "App not found." };
		/* The sample reads as the author, who is assigned nowhere: a rule
		 * that reads a place stops this list on a phone for such a worker,
		 * which is no fault to report. */
		const refusal = serverPreviewDataRefusalOf(err);
		if (refusal) {
			const subject = previewDataRefusalSubject(refusal.reason, undefined);
			return {
				kind: "error",
				message:
					subject.kind === "worker-information" || subject.kind === "places"
						? "These rules read a place, and you're assigned nowhere, so a phone would stop this list for you. You can preview the list as a persona who has a place."
						: dataRefusalCopy("eng", "list", subject).body,
			};
		}
		reportUnexpectedActionError("loadFilterPreview", err, {
			appId: args.appId,
			caseType: args.caseType,
		});
		return mapFilterPreviewError(err);
	}
}

/**
 * Apply one form submission through the case-store's atomic envelope.
 * `submissionEnvelopeArgs` projects the engine's `SubmissionMutation`
 * onto `CaseStore.applySubmission`, which lands the whole submission —
 * primary write, every child insert, and close's lifecycle transition
 * — in ONE Postgres transaction; partial success is unobservable and
 * the running-app view re-queries one settled state on resolve.
 * An authorized, committed operation- and attachment-free survey still crosses
 * the atomic envelope so a receipt committed after the action snapshot is
 * adjudicated before it returns. An attachment-bearing survey uses that same
 * envelope so its durable capture intent commits with the submission receipt.
 *
 * Caller-supplied `appId` is passed through verbatim, matching the
 * shape the other Server Actions in this file use. The bound
 * `CaseStore` enforces tenant scoping at the SQL layer; the action
 * does not re-check `appId` against `mutation.caseIds` for
 * followup / close.
 */
/** Normalize the only retired submission slot that must survive a deploy for
 * an already-open FormScreen. The raw object remains separate: receipt hashes
 * are protocol history, so a response-lost request has to hash exactly as the
 * deployment that first accepted it did. */
function normalizeSubmissionWireMutation(
	mutation: SubmissionWireMutation,
): SubmissionMutation {
	if (mutation.kind !== "followup" && mutation.kind !== "close") {
		return mutation;
	}
	const record = mutation as unknown as Record<string, unknown>;
	const hasCaseIds = Object.hasOwn(record, "caseIds");
	const hasCaseId = Object.hasOwn(record, "caseId");
	if (record.selectionFromOpening === true) {
		if (hasCaseIds || hasCaseId || !record.formOpening)
			throw new CaptureSubmissionRejectedError(
				"Reopen the form with its saved case choices.",
			);
		return { ...mutation, caseIds: [] };
	}
	if (hasCaseIds && hasCaseId) {
		throw new CaptureSubmissionRejectedError(
			"A form submission cannot name both one case and a case selection.",
		);
	}
	if (hasCaseIds) return mutation as SubmissionMutation;
	if (
		!hasCaseId ||
		typeof record.caseId !== "string" ||
		record.caseId.length === 0
	) {
		throw new CaptureSubmissionRejectedError(
			"A followup or close submission requires at least one selected case.",
		);
	}
	const legacyMutation = mutation as LegacySingleCaseSubmissionMutation;
	if (legacyMutation.kind === "followup") {
		const { caseId, ...canonicalSlots } = legacyMutation;
		return { ...canonicalSlots, caseIds: [caseId] };
	}
	const { caseId, ...canonicalSlots } = legacyMutation;
	return { ...canonicalSlots, caseIds: [caseId] };
}

/** The place ids a submission says its entry opened with, checked as the
 * untrusted Server Action JSON they are: absent, or the canonical UUIDs carried by the entry. */
function submittedPlaceIds(value: unknown): readonly string[] | undefined {
	if (value === undefined) return undefined;
	if (
		Array.isArray(value) &&
		value.every(
			(id) => typeof id === "string" && CANONICAL_UUID_PATTERN.test(id),
		)
	)
		return value;
	throw new CaptureSubmissionRejectedError(
		"We couldn't read the places this form opened with. Reload the form and submit again.",
	);
}

/** One submission request has the time Cloud Run gives a request, less a
 * reserve (`submissionReplayLimit.ts`); every evaluation it runs shares that
 * deadline, and reaching it tells the worker plainly that nothing was saved. */
export async function submitFormAction(
	...args: Parameters<typeof submitFormWithinRequest>
): Promise<SubmissionResult> {
	return withEvaluationDeadline(Date.now() + submissionRequestBudgetMs(), () =>
		submitFormWithinRequest(...args),
	).then(encodeCaseReply);
}

async function submitFormWithinRequest(
	mutation:
		| SubmissionMutation
		| import("./caseDataBindingTypes").StoredSelectionSubmission,
	appId: string,
	expectedBlueprintDigest: string,
	viewerTimeZone?: string,
	/** Which persona Preview is running as, if any. This one matters most:
	 *  the resolved identity's `ownerId` is stamped on every case the
	 *  submission creates, so a persona's work belongs to that persona. */
	personaUuid?: string,
	/** The ids of the places the entry's device snapshot held when the form
	 *  opened, so an owner moved to a place is resolved among exactly the
	 *  places the form read. They are the selected worker's own, which the
	 *  author previewing as that worker may already read. */
	workerPlaceIds?: readonly string[],
	/** The device Preview runs on (`previewDevice.ts`), plain JSON: a case
	 *  operation writing a session context value writes the platform's. */
	device?: PreviewDevice,
	entryGroupOwner?: string,
	previewRun?: string,
	receiptRunTransition?: unknown,
	journalGeneration?: string,
	workerHistoryArchive?: string,
): Promise<SubmissionResult> {
	try {
		const entryPlaceIds = submittedPlaceIds(workerPlaceIds);
		const suppliedDevice =
			device === undefined ? undefined : previewDeviceInput(device);
		/* This runtime boundary is mandatory even though the TypeScript surface
		 * is required: Server Action payloads are untrusted JSON. Consume the
		 * normalized projection below so missing/stale clients cannot bypass
		 * receipt, capture-intent, or committed-operation derivation. */
		const projection = validateCaptureSubmissionProjection(mutation);
		if (!/^[a-f0-9]{64}$/.test(expectedBlueprintDigest)) {
			return {
				kind: "blueprint-changed",
				message:
					"This app changed before the form could submit. Wait for it to finish saving, then try again.",
			};
		}
		const session = await getPreviewSession(appId);
		if (!session) return { kind: "unauthenticated" };
		const generation = z.uuid().optional().parse(journalGeneration);
		const journalRun = requestedReceiptRun(receiptRunTransition, previewRun);
		const journalScope = (
			project: string,
			identity: ResolvedPreviewIdentity,
			device: PreviewDevice | undefined,
		) =>
			previewRun === undefined || !device
				? undefined
				: journalRun
					? openingCarryScope({
							app: appId,
							project,
							actor: identity.actorUserId,
							session: session.session.id,
							worker: identity.ownerId,
							persona: identity.personaUuid ?? null,
							device,
							run: journalRun,
							journalGeneration: generation,
						})
					: "";
		const authorized = await loadAuthorizedFormSubmissionSnapshot({
			appId,
			actorUserId: session.user.id,
			entryKey: projection.entryKey,
		});
		assertAndroidPreviewProject(session, authorized.projectId);
		/* Only a caller who may edit this app reaches the history: inflating
		 * and parsing it is the costliest step of reading the request. */
		const wireMutation = await unpackSubmissionWorkerHistory(
			mutation as unknown as SubmissionWireMutation,
			workerHistoryArchive,
		);
		let normalizedMutation = normalizeSubmissionWireMutation(wireMutation);
		if (authorized.kind === "replay") {
			/* Receipt identity deliberately does not consult today's topology.
			 * Try the selected persona identity first, then the only fallback a
			 * prior submission could have used when that selection named
			 * nothing. This preserves an exact replay after either the persona or
			 * the capture question is removed without accepting changed input. */
			const previewAsMember = previewAsMe(session.user);
			if (previewAsMember === null) return { kind: "unauthenticated" };
			const replayIdentities =
				personaUuid === undefined
					? [previewAsMember]
					: [
							{
								...previewAsMember,
								ownerId: personaUuid,
								personaUuid,
							},
							previewAsMember,
						];
			for (const replayIdentity of replayIdentities) {
				const receipt = buildSubmissionReceiptIdentity({
					appId,
					identity: replayIdentity,
					mutation: wireMutation,
					projection,
					viewerTimeZone,
				});
				const verdict = adjudicateSubmissionReceipt(
					receipt,
					authorized.receipt,
				);
				if (verdict.kind === "replay") {
					return submissionResultFromEnvelope(
						normalizedMutation,
						verdict.result,
						expectedBlueprintDigest,
						journalScope(authorized.projectId, replayIdentity, suppliedDevice),
					);
				}
			}
			throw new CaptureSubmissionRejectedError(
				"This form entry was already submitted with different answers. Start a new form entry before submitting again.",
			);
		}
		if (
			canonicalJsonDigest(stripDerivedFieldParent(authorized.app.blueprint)) !==
			expectedBlueprintDigest
		) {
			return {
				kind: "blueprint-changed",
				message:
					"This app changed before the form could submit. Wait for it to finish saving, then try again.",
			};
		}
		/* Same project space the rest of Preview resolves, so a submission's
		 * conditions read `commcare_project` exactly as the form engine did
		 * when it showed them. The receipt digest covers only the actor,
		 * owner, and persona, so this cannot disturb replay. */
		const restore = await previewRestoreSettingsForSubmission(
			{
				appId,
				projectId: authorized.projectId,
				role: authorized.role,
				actorUserId: session.user.id,
			},
			suppliedDevice?.searchConfiguration,
		);
		if (restore === undefined)
			return {
				kind: "error",
				message:
					"The project space changed while this form was open. Reopen the form and try again.",
			};
		const { projectSpace, workerRecords } = restore;
		let identity: ResolvedPreviewIdentity | null;
		if (personaUuid === undefined) {
			identity = previewAsMe(
				session.user,
				authorized.app.blueprint,
				projectSpace,
			);
		} else {
			const persona = ownRecordValue(
				personasOf(authorized.app.blueprint),
				personaUuid,
			);
			if (persona === undefined) {
				return {
					kind: "persona-unavailable",
					message: PERSONA_UNAVAILABLE_MESSAGE,
				};
			}
			identity = previewAsPersona(
				session.user,
				persona,
				authorized.app.blueprint,
				projectSpace,
			);
		}
		if (!identity) return { kind: "unauthenticated" };
		if (workerRecords === false)
			identity = withoutWorkerProfileRecords(identity);
		const admitted = admitPreviewDevice(
			authorized.app.blueprint,
			withRecordedWorkerRestore(suppliedDevice, workerRecords),
		);
		if (admitted.kind !== "device") return admitted;
		/* Membership BEFORE the program build: the build reads the
		 * committed doc, and the survey short-circuit below reflects that
		 * doc's contents — distinguishable arms a non-member must never
		 * reach, or the IDOR-safe not-found collapse leaks whether a
		 * foreign form carries operations. The same call yields the
		 * `LookupScope` the program's definition snapshot loads under. */
		const { store, scope } = await gatedCaseStoreWithScope(
			appId,
			identity,
			"edit",
		);
		assertAndroidPreviewProject(session, scope.projectId);
		const binding = projection.formOpening;
		const committed = hydratePersistedBlueprint(authorized.app.blueprint);
		const module =
			binding?.module ?? moduleUuidOfForm(committed, projection.formUuid);
		if (
			binding &&
			!routeContainsForm(committed, binding.module, projection.formUuid)
		)
			throw new CaptureSubmissionRejectedError(
				"Reopen this form from the menu that lists it.",
			);
		const boundedFlatClose =
			module !== undefined &&
			!!authoredBoundedFlatSelection(committed, module, projection.formUuid);
		/* Every entry whose case changes read a numeric Hidden Value records
		 * the worker's actions, and submission replays them. A tab whose
		 * runtime predates that record has nothing to replay, so the worker
		 * opens the form again in a refreshed page. */
		if (
			formNeedsWorkerHistory(committed, projection.formUuid) &&
			normalizedMutation.operationAnswers?.workerHistory === undefined
		)
			throw new CaptureSubmissionRejectedError(
				"This form was opened in an earlier version of Preview, so we couldn't check its calculated values. You can refresh the page and open the form again to submit it.",
			);
		if (
			!binding &&
			(boundedFlatClose ||
				normalizedMutation.operationAnswers?.workerHistory !== undefined ||
				formNeedsOpeningEvidence(committed, projection.formUuid))
		) {
			throw new CaptureSubmissionRejectedError(
				"Reopen this form to load its opening records before submitting.",
			);
		}
		const opening =
			binding &&
			(await verifyFormOpening(
				process.env.BETTER_AUTH_SECRET ?? "",
				{
					app: appId,
					project: authorized.projectId,
					actor: identity.actorUserId,
					worker: identity.ownerId,
					session: session.session.id,
					persona: identity.personaUuid ?? null,
					device: admitted.device,
					module: binding.module,
					form: projection.formUuid,
					run: binding.run,
					entry: projection.entryKey,
					revision: authorized.app.mutation_seq,
					blueprintDigest: expectedBlueprintDigest,
				},
				binding.evidence,
			));
		if (
			formReadsStartingTime(committed, projection.formUuid) &&
			opening?.startedAt === undefined
		)
			throw new CaptureSubmissionRejectedError(
				"Reopen this form to record when it starts, then submit again.",
			);
		const recordSelection = opening?.recordSelection;
		const usesSavedSelection = "selectionFromOpening" in wireMutation;
		if (!!recordSelection !== usesSavedSelection)
			throw new CaptureSubmissionRejectedError(
				"Reopen the form with its saved case choices.",
			);
		if (recordSelection && opening && "caseIds" in normalizedMutation) {
			normalizedMutation = {
				...normalizedMutation,
				caseIds: opening.primaryCaseIds,
			};
		}
		if (
			opening &&
			(!opening.complete ||
				binding?.module !== module ||
				("caseIds" in normalizedMutation &&
					(normalizedMutation.caseIds.length !==
						opening.primaryCaseIds.length ||
						normalizedMutation.caseIds.some(
							(id, index) => id !== opening.primaryCaseIds[index],
						))))
		) {
			throw new CaptureSubmissionRejectedError(
				"The selected records changed. Reopen the form to choose them again.",
			);
		}
		if (binding && !opening)
			throw new CaptureSubmissionRejectedError(
				"Reopen this form to load its opening records before submitting.",
			);
		if (
			opening &&
			canonicalJsonDigest(opening.entrySupplies ?? null) !==
				canonicalJsonDigest(normalizedMutation.entrySupplies ?? null)
		)
			throw new CaptureSubmissionRejectedError(
				"The deep link values changed. You can open the link again to use its values.",
			);
		const boundedOpening = opening?.boundedFlatClose;
		if (
			(!recordSelection &&
				boundedFlatClose !== (boundedOpening !== undefined)) ||
			(boundedOpening &&
				(!previewPlatformRules(admitted.device.platform).severalCaseSelection ||
					boundedOpening.expiresAt <= Date.now()))
		)
			throw new CaptureSubmissionRejectedError(
				"Reopen this form to choose the records again.",
			);
		/* The searches a replay reads are the ones the signed opening named,
		 * never ones the submission names: an opening whose form reads no
		 * Search signs none, and its submission reads none. The registration a
		 * menu offers only after its Search found nothing stands on that
		 * Search whatever its opening named. */
		const searchReferences = opening?.calculationSearches;
		const searchFrames =
			searchReferences?.length ||
			(opening &&
				module !== undefined &&
				afterEmptySearchRegistrationFormOf(committed, module) ===
					projection.formUuid)
				? await readSubmissionSearchFrames({
						doc: committed,
						appId,
						formUuid: projection.formUuid,
						moduleUuid: module,
						device: admitted.device,
						personaUuid,
						references: searchReferences ?? [],
					})
				: undefined;
		const built = await buildSubmissionOperationProgram({
			opening,
			searchFrames,
			appId,
			committedApp: {
				blueprint: committed,
				mutation_seq: authorized.app.mutation_seq,
			},
			blueprintDigest: expectedBlueprintDigest,
			identity,
			device: admitted.device,
			lookupScope: {
				...scope,
				worker: {
					scope: {
						appId,
						projectId: scope.projectId,
						actorUserId: identity.actorUserId,
					},
					grant: { kind: "session", sessionId: session.session.id },
					personaUuid: uuidSchema.optional().parse(identity.personaUuid),
				},
			},
			mutation: normalizedMutation,
			receiptMutation: wireMutation,
			projection,
			viewerTimeZone,
			...(opening
				? {
						workerPlaceIds:
							opening.cases.locations?.map((place) => place.id) ?? [],
					}
				: entryPlaceIds === undefined
					? {}
					: { workerPlaceIds: entryPlaceIds }),
			entryGroupOwner,
		});
		if (built.captureIntent !== undefined) {
			await prepareCaptureSubmissionBytes({
				appId,
				projectId: authorized.projectId,
				actorUserId: identity.actorUserId,
				intent: built.captureIntent,
			});
		}
		// The schema heal wraps `applySubmission` at the envelope
		// boundary: the whole submission is one transaction, so a heal
		// retry re-runs the whole envelope with nothing partial persisted.
		const envelope = submissionEnvelopeArgs(normalizedMutation, appId, built);
		// The accepted write belongs to the device run that will keep it. An
		// action opened from a case list returns to that list's run, and a resumed
		// draft keeps its original signed opening even after a new run starts.
		const sourceRun = binding?.run ?? z.uuid().optional().parse(previewRun);
		const receiptAudience = {
			app: appId,
			project: authorized.projectId,
			actor: identity.actorUserId,
			session: session.session.id,
			worker: identity.ownerId,
			persona: identity.personaUuid ?? null,
			device: admitted.device,
			form: projection.formUuid,
			revision: authorized.app.mutation_seq,
		};
		const run =
			receiptRunTransition === undefined
				? sourceRun
				: verifyReceiptRunTransition(
						process.env.BETTER_AUTH_SECRET ?? "",
						receiptAudience,
						receiptRunTransition,
						sourceRun,
						projection.entryKey,
					);
		// Previous can retain a choice other than the submitted primary.
		// Bind that exact prefix to the entry which actually committed.
		const retained =
			run && generation && opening && !recordSelection && opening.choices.length
				? previousTaskRecordChoices(
						committed,
						projection.formUuid,
						opening.choices,
						undefined,
						binding?.module,
					)
				: undefined;
		const source = committed.forms[projection.formUuid];
		const stacked = !!(
			generation &&
			run &&
			!recordSelection &&
			previewPlatformRules(admitted.device.platform).afterSubmitFrames ===
				"stack" &&
			canQueueLinks(committed)
		);
		const selections =
			opening &&
			binding &&
			!recordSelection &&
			generation &&
			run &&
			(source.formLinks?.length ||
				stacked ||
				opening.registrationHost ||
				mayReturnToPrevious(committed, source))
				? entrySelectionDatumSources(
						committed,
						formLinkProjectionContext(committed, { entryMetadataOnly: true }),
						binding.module,
						projection.formUuid,
					).map(({ id }) => opening.sessionData[id] || null)
				: undefined;
		// A later form can change a case before Android returns to the
		// link. Preserve only the inputs to HQ's ID and type guards.
		const guardIds =
			stacked && formLinkEntries(source).some(({ link }) => link.datums?.length)
				? new Set(selections)
				: undefined;
		const result = await store.applySubmission({
			...envelope,
			...(opening?.boundedFlatClose && ({ boundedFlatClose: true } as const)),
			...(recordSelection &&
				binding && {
					recordSelection: {
						...recordSelection,
						audience: {
							...receiptAudience,
							run: uuidSchema.parse(binding.run),
							endpoint: recordSelection.endpoint,
							module:
								recordSelection.sourceModule ??
								opening?.firstMenuSupplier ??
								binding.module,
							blueprintDigest: expectedBlueprintDigest,
						},
					},
				}),
			submissionReceipt: {
				...envelope.submissionReceipt,
				...(binding &&
					retained?.length && {
						previousChoicesDigest: previousChoicesDigest(
							binding.module,
							retained,
						),
					}),
				...(opening &&
					binding && {
						openingModuleUuid: binding.module,
					}),
				openingSelections: selections,
				...(opening?.registrationHost && {
					registrationHost: opening.registrationHost,
				}),
				...(guardIds && {
					linkGuardTypes: (opening?.cases.rows ?? []).flatMap((row) =>
						guardIds.has(row.case_id)
							? [[row.case_id, row.case_type] as const]
							: [],
					),
				}),
				openingCarryScope: run
					? openingCarryScope({
							...receiptAudience,
							run,
							journalGeneration: generation,
						})
					: undefined,
			},
			...(previewPlatformRules(admitted.device.platform).recentFormActivity &&
				opening?.webActivity && {
					webActivity: opening.webActivity,
				}),
		});

		return submissionResultFromEnvelope(
			normalizedMutation,
			result,
			expectedBlueprintDigest,
			journalScope(authorized.projectId, identity, admitted.device),
		);
	} catch (err) {
		// A Project-membership denial (`resolveAppScope` → `AppAccessError`)
		// is expected, not a fault: collapse it to the IDOR-safe not-found
		// `error` arm WITHOUT alerting (`reportUnexpectedActionError`).
		if (
			err instanceof AppAccessError ||
			err instanceof FormAttachmentWriteRejectedError
		)
			return { kind: "error", message: "App not found." };
		// Running out of the request's time is the worker's honest outcome,
		// not a fault: say nothing was saved, and page no one.
		if (err instanceof EvaluationDeadlineError)
			return { kind: "error", message: SUBMISSION_CHECK_TOO_LONG_MESSAGE };
		// Form submit: `CasePropertiesValidationError` is ordinary
		// user error (the submitted values failed the schema), so it
		// stays un-alerted — only raw DB / invariant failures report.
		reportUnexpectedActionError("submitForm", err, { appId });
		return mapSubmitFormError(err);
	}
}

function submissionResultFromEnvelope(
	mutation: SubmissionMutation,
	result: Awaited<ReturnType<CaseStore["applySubmission"]>>,
	expectedBlueprintDigest: string,
	requestedCarryScope?: string,
): SubmissionResult {
	if (result.blueprintDigest !== expectedBlueprintDigest) {
		return {
			kind: "blueprint-changed",
			message:
				"Your answers were saved, but this app changed before the next screen could be chosen. Reload the app to continue.",
		};
	}
	/* New receipts always carry this exact in-transaction patch. Historical
	 * receipts do not: keep their replay deterministic with an empty patch
	 * rather than reading today's rows and pretending they were submission-time
	 * state. */
	const caseDatabasePatch = result.caseDatabasePatch;
	const journal =
		requestedCarryScope !== undefined &&
		requestedCarryScope !== result.openingCarryScope
			? { receiptOutsideRun: true as const }
			: requestedCarryScope !== undefined && result.deviceJournalOrder
				? {
						deviceJournal: {
							order: result.deviceJournalOrder,
							hasLocalCases: result.deviceJournalHasLocalCases,
						},
					}
				: {};
	const childCaseIds =
		result.legacyChildCaseIds ??
		result.createdChildren.map((createdChild) => createdChild.caseId);
	if (mutation.kind === "survey") {
		return {
			kind: "survey",
			...journal,
			...(caseDatabasePatch === undefined ? {} : { caseDatabasePatch }),
			...(result.submissionLocation !== undefined && {
				submissionLocation: result.submissionLocation,
			}),
			...(result.activities === undefined
				? {}
				: { activities: result.activities }),
		};
	}
	if (result.primaryCaseIds.length === 0) {
		throw new Error(
			unhandledKindMessage({
				where: "preview.caseDataBinding.submitFormAction",
				family: "SubmissionEnvelopeResult",
				received: "no primaryCaseIds on a case-bearing submission",
				knownKinds: ["registration", "followup", "close"],
			}),
		);
	}
	if (mutation.kind === "registration") {
		if (result.primaryCaseIds.length !== 1) {
			throw new Error(
				"A registration submission returned more than one primary case.",
			);
		}
		return {
			kind: "registration",
			...journal,
			caseId: result.primaryCaseIds[0] as string,
			childCaseIds,
			...(result.legacyChildCaseIds === undefined
				? { createdChildren: result.createdChildren }
				: {}),
			...(caseDatabasePatch === undefined ? {} : { caseDatabasePatch }),
			...(result.submissionLocation !== undefined && {
				submissionLocation: result.submissionLocation,
			}),
			...(result.activities === undefined
				? {}
				: { activities: result.activities }),
		};
	}
	return {
		kind: mutation.kind,
		...journal,
		caseIds: result.primaryCaseIds,
		...(result.primaryCaseIds.length === 1
			? { caseId: result.primaryCaseIds[0] as string }
			: {}),
		childCaseIds,
		...(result.legacyChildCaseIds === undefined
			? { createdChildren: result.createdChildren }
			: {}),
		...(caseDatabasePatch === undefined ? {} : { caseDatabasePatch }),
		...(result.submissionLocation !== undefined && {
			submissionLocation: result.submissionLocation,
		}),
		...(result.activities === undefined
			? {}
			: { activities: result.activities }),
	};
}

import {
	type AuthorizedPreviewContext,
	admitPreviewDevice,
	PERSONA_UNAVAILABLE_MESSAGE,
	resolveAuthorizedPreviewContext,
	resolvePreviewIdentity,
	resolveWorkerCaseStore,
} from "./previewAuthorization";
