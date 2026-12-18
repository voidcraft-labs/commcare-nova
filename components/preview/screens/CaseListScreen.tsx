// components/preview/screens/CaseListScreen.tsx
//
// The case list as the running app shows it: the preview-mode screen
// for every case-list workspace URL (`results` / `search` / `details`).
// Search and detail are facets of the same list, so
// preview always shows the assembled artifact: the real
// `SearchInputForm` widgets submit to the real case store with the
// authored button, the list narrows through its own filter box (the same per-word,
// case-insensitive narrowing CommCare's case list runs), and rows open
// the case detail IN PLACE. From the detail, Continue carries the
// selected case into a CASE-LOADING form (followup / close, never
// registration), the same case-select → confirm → form flow the shipped
// app runs. When the module has more than one case-loading form and no
// specific form was chosen first (a case-first entry), Continue lands on
// a FORM MENU: the running app's post-selection "which form?" screen.
// Modules with no detail fields skip the confirm step; modules with no
// case-loading form have nowhere to continue, so the list is
// informational. The destination is read from the running app's
// navigation, never defaulted: see the `seededFormUuid` / `proceedWithCase`
// derivation and `isCaseFirstModule`.
//
// Composition is width-driven: search beside the results when the
// canvas is wide, stacked when it isn't: the same responsive truth
// the running app follows, so authors never pick an export mode. The
// result rows respond to THEIR OWN remaining width: compact canvases
// show labelled case cards, while roomy panes retain aligned columns.
//
// Two flicker guards, both deliberate:
//   - the canvas measures its width synchronously in the ref callback
//     (before first paint), so the side-by-side layout never flashes
//     through the stacked one;
//   - `useCases` keeps the previous rows rendered while a re-query is
//     in flight (`fetching`), so typing narrows the table in place
//     instead of blanking it to a spinner.

"use client";

import { Icon } from "@iconify/react/offline";
import tablerArrowRight from "@iconify-icons/tabler/arrow-right";
import tablerChevronLeft from "@iconify-icons/tabler/chevron-left";
import tablerChevronRight from "@iconify-icons/tabler/chevron-right";
import tablerCurrentLocation from "@iconify-icons/tabler/current-location";
import tablerLoader2 from "@iconify-icons/tabler/loader-2";
import tablerLogin2 from "@iconify-icons/tabler/login-2";
import tablerPlus from "@iconify-icons/tabler/plus";
import tablerRefresh from "@iconify-icons/tabler/refresh";
import tablerSearch from "@iconify-icons/tabler/search";
import tablerX from "@iconify-icons/tabler/x";
import type { ReactNode } from "react";
import {
	useCallback,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { ContentFrame } from "@/components/builder/ContentFrame";
import { renderColumnCell } from "@/components/builder/case-list-config/columnCellRenderer";
import { summarizeFilter } from "@/components/builder/case-list-config/predicateSummary";
import { useDeploymentTargetFacts } from "@/components/builder/DeploymentTargetProvider";
import {
	useBuilderLanguage,
	useLocalizedValues,
	useWorkerWordingOverride,
} from "@/components/builder/localization/BuilderLocalizationProvider";
import { ProjectMediaImage } from "@/components/builder/media/ProjectMediaResource";
import {
	previewParentCaseRequestAfterChoice,
	previewParentCaseStepBack,
	previewTargetKeptForParentCase,
} from "@/components/preview/screens/moduleScreenNavigation";
import { CaseDetailFields } from "@/components/preview/shared/CaseDetailFields";
import { CaseListSortMenu } from "@/components/preview/shared/CaseListSortMenu";
import { CaseTile } from "@/components/preview/shared/CaseTile";
import { CaseTileGroup } from "@/components/preview/shared/CaseTileGroup";
import { HiddenItemsReveal } from "@/components/preview/shared/HiddenItemsReveal";
import {
	ListFilterBox,
	rowsMatchingFilterText,
} from "@/components/preview/shared/listFilter";
import {
	PinnedCaseTile,
	usePinnedCaseTile,
} from "@/components/preview/shared/PinnedCaseTile";
import { PreviewDataRefusalPanel } from "@/components/preview/shared/PreviewDataRefusal";
import {
	type PreviewWorkerLabel,
	RestoreScopeNote,
	restoreScopeEmptyCopy,
} from "@/components/preview/shared/RestoreScopeNote";
import {
	type SearchFormClear,
	SearchInputForm,
} from "@/components/preview/shared/SearchInputForm";
import { useColumnDisplayContext } from "@/components/preview/shared/useColumnDisplayContext";
import { useImageReference } from "@/components/preview/shared/useImageReference";
import { Badge } from "@/components/shadcn/badge";
import { Button } from "@/components/shadcn/button";
import { Checkbox } from "@/components/shadcn/checkbox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/shadcn/dialog";
import { Skeleton } from "@/components/shadcn/skeleton";
import { useAuth } from "@/lib/auth/hooks/useAuth";
import { ANDROID_CALLOUT_STRENGTH } from "@/lib/case-store/store";
import { listIconSelectionModule } from "@/lib/doc/entryPointProjection";
import { useEntryCaseTypes } from "@/lib/doc/hooks/useCaseTypes";
import {
	useOrderedForms,
	useOrderedMenuForms,
} from "@/lib/doc/hooks/useModuleIds";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import { usePersonas } from "@/lib/doc/hooks/useUserCollections";
import { useWorkerModule } from "@/lib/doc/hooks/useWorkerModule";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import type { Uuid } from "@/lib/doc/types";
import {
	afterEmptySearchRegistrationFormOf,
	CASE_LOADING_FORM_TYPES,
	CASE_SEARCH_BUTTON_LABEL,
	type CaseListConfig,
	type CaseProperty,
	type Column,
	effectiveCaseSearchConfig,
	makeTranslationUnitId,
	moduleFormsReadSearch,
	moduleSearchWorkflow,
	moduleShowsFormsInMenuAbove,
	orderedColumns,
	reachableCaseTypes,
	SEARCH_RUNTIME_VALIDATION_MESSAGES,
	searchScreenTitleText,
} from "@/lib/domain";
import {
	menuEmittedAdvanced,
	menuEntriesAreAdvanced,
} from "@/lib/domain/advancedEntryDatums";
import { authoredBoundedFlatSelection } from "@/lib/domain/boundedFlatClose";
import type { CalloutCommand } from "@/lib/domain/calloutCommand";
import { resolveCaseFormContext } from "@/lib/domain/caseFormContext";
import { STANDARD_CASE_SELECTION_MAXIMUM } from "@/lib/domain/caseSelectionLimits";
import { hasSearchRecordTabs } from "@/lib/domain/detailTabs";
import { UNREADABLE_VIEWER_TIME_ZONE_TITLE } from "@/lib/domain/deviceTimeZone";
import { effectiveFilterForEmission } from "@/lib/domain/expression/simplify";
import type { Expression } from "@/lib/domain/expression/types";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
import {
	calculatedSortWordingId,
	generatedWordingId,
} from "@/lib/domain/generatedWording";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { searchConditionOf } from "@/lib/domain/searchConditions";
import {
	searchResultDetailColumns,
	showsSearchResultOnDetail,
} from "@/lib/domain/searchResultDetail";
import { uuidSchema } from "@/lib/domain/uuid";
import { PreviewMarkdown } from "@/lib/markdown";
import { caseColumnLabel } from "@/lib/preview/caseColumnLabel";
import {
	caseListMenuItemDetailAction,
	caseListMenuItemSelection,
} from "@/lib/preview/caseListMenuItemRoute";
import {
	caseListDefaultSearchLaunch,
	caseListDefaultSearchOpening,
	caseListLaunchesDefaultSearch,
	caseListReadsResults,
	caseListScreenStep,
	resultsConstraintContext,
} from "@/lib/preview/caseListPhase";
import {
	caseListActionChoices,
	previewRegisterAction,
} from "@/lib/preview/caseListRegistration";
import {
	type CaseListPlace,
	caseListPlaceOnReturn,
	caseListPlaceOnSearch,
} from "@/lib/preview/caseListReturn";
import {
	type CaseListSortChoice,
	caseListSortAfterFilterText,
	caseListSortOptions,
	LIST_ORDER,
	pickCaseListSort,
} from "@/lib/preview/caseListSortMenu";
import { caseListOwnWording } from "@/lib/preview/caseListWording";
import { ordinaryCaseResultCell } from "@/lib/preview/caseMap";
import {
	caseSelectionRouteCaseAction,
	caseSelectionRowAction,
	entryChoiceBehavior,
	formEntryParentCase,
	parentCaseConstraint as selectedParentConstraint,
} from "@/lib/preview/caseSelectionNavigation";
import {
	type GroupedTileProjection,
	groupedPageRows,
	splitTileGridByGroupHeader,
	type TileGroupCard,
	tileGroupCards,
} from "@/lib/preview/caseTileGrouping";
import {
	projectTileGrid,
	type TileGridProjection,
} from "@/lib/preview/caseTileLayout";
import {
	type TileResultsColumn,
	tileResultsColumns,
} from "@/lib/preview/caseTileRendering";
import {
	type ColumnDisplayContext,
	projectColumnDisplay,
} from "@/lib/preview/columnDisplay";
import { readAndroidCalloutInstanceScope } from "@/lib/preview/engine/androidCalloutInstanceAction";
import {
	ANDROID_COMPANION_VERSION,
	type AndroidCompanionLaunch,
	androidCompanionListFrame,
	androidCompanionListFrameTexts,
} from "@/lib/preview/engine/androidCompanionProtocol";
import {
	androidCalloutLegacyProject,
	androidListLookupExtraValues,
	androidListLookupResult,
	androidLookupEvaluatesArguments,
} from "@/lib/preview/engine/androidListLookup";
import {
	loadCasesAction,
	openPreviewSelectionAction,
	type PreviewSearchClaimHandle,
	updatePreviewSelectionAction,
} from "@/lib/preview/engine/caseDataBinding";
import {
	blueprintRevisionDigest,
	caseDatabaseToFormPreloads,
	caseRowToFormPreload,
	viewerTimeZone,
} from "@/lib/preview/engine/caseDataBindingClient";
import {
	type CaseQueryConstraintContext,
	type CaseRowWithCalculated,
	type ClaimSearchedCasesResult,
	isPreviewUnavailable,
} from "@/lib/preview/engine/caseDataBindingTypes";
import { readPreviewScreen } from "@/lib/preview/engine/dataRefusal";
import {
	formDisplayVisibility,
	navigationSelectedCase,
} from "@/lib/preview/engine/displayConditionEvaluation";
import { expressionReadsCaseDatabase } from "@/lib/preview/engine/expressionCaseReads";
import { previewExpressionContext } from "@/lib/preview/engine/expressionContext";
import type {
	AndroidLookupOpening,
	SealedPreviewSelection,
} from "@/lib/preview/engine/formOpeningSnapshot";
import {
	awaitsPreviewIdentity,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import {
	companionLookupDefinitionsCovered,
	predicateLookupsCovered,
} from "@/lib/preview/engine/lookupEvaluation";
import { previewParentCaseListHasDetails } from "@/lib/preview/engine/parentCaseSelection";
import { withNavigationWidth } from "@/lib/preview/engine/previewDevice";
import { previousTaskSelectionMenu } from "@/lib/preview/engine/previousTask";
import { useBuilderFormEngine } from "@/lib/preview/engine/provider";
import {
	evaluatePreviewSearchPredicate,
	type PreviewSearchEnvironment,
	type SearchScreenXPath,
	searchChoicesReadRestoredCases,
	searchConstraintsReadRestoredCases,
	searchDefaultsReadRestoredCases,
} from "@/lib/preview/engine/searchExpressionEvaluation";
import { searchOutcomeFromLoad } from "@/lib/preview/engine/searchPhase";
import type { PreviewScreen } from "@/lib/preview/engine/types";
import {
	usePreviewLookupReload,
	usePreviewLookupStatus,
} from "@/lib/preview/engine/useLookupPreviewData";
import {
	useDeviceCaseDatabaseLoad,
	useNavigationDeviceCases,
} from "@/lib/preview/engine/useNavigationDeviceCases";
import { columnsReadHere } from "@/lib/preview/engine/viewerLocation";
import { useCaseDataReplacementRevision } from "@/lib/preview/hooks/caseDataInvalidation";
import { useAndroidCompanion } from "@/lib/preview/hooks/useAndroidCompanion";
import {
	useCaseCount,
	useCaseData,
	useCases,
	useDeviceJournal,
} from "@/lib/preview/hooks/useCaseDataBinding";
import { useCaseListOrderPlan } from "@/lib/preview/hooks/useCaseListOrderPlan";
import { useClaimSearchedCases } from "@/lib/preview/hooks/useClaimSearchedCases";
import { useEntryPointLaunch } from "@/lib/preview/hooks/useEntryPointLaunch";
import { usePreviewMenuSource } from "@/lib/preview/hooks/usePreviewMenuSource";
import {
	useCompletedStandingSearchAnswers,
	usePreviewStandingSearchState,
	useSetPreviewStandingSearchState,
} from "@/lib/preview/hooks/usePreviewStandingSearch";
import { useRestoreScopeKey } from "@/lib/preview/hooks/useRestoreScopeKey";
import {
	useCaseListStepSession,
	useSubmissionKey,
	useSubmittedSearchDeviceValues,
} from "@/lib/preview/hooks/useSearchCsqlRuntime";
import { useSearchInputRunState } from "@/lib/preview/hooks/useSearchInputRunState";
import { useSearchResultsSnapshot } from "@/lib/preview/hooks/useSearchResultsSnapshot";
import { useSelectedPreviewIdentity } from "@/lib/preview/hooks/useSelectedPreviewIdentity";
import { useViewerPositionWatch } from "@/lib/preview/hooks/useViewerPosition";
import {
	dependentMenuSelectionUuids,
	previewCaseListContinuation,
	previewCaseListFormRequest,
	previewCaseListHeldChoices,
	previewCaseListMenuChoice,
	previewEntryBadge,
	previewMenuCaseContext,
	previewSelectionsBefore,
} from "@/lib/preview/menuProjection";
import {
	addVisiblePreviewCaseChoices,
	previewCaseSelectionMessage,
	reconcilePreviewCaseChoices,
	togglePreviewCaseChoice,
} from "@/lib/preview/orderedCaseSelection";
import { completedDetailAnswers } from "@/lib/preview/pinnedCaseTile";
import { searchScreenHeading } from "@/lib/preview/platform";
import {
	type RuntimeMessage,
	runtimeMessage,
} from "@/lib/preview/runtimeMessages";
import { parentCaseSelectorLocation } from "@/lib/preview/screenProjection";
import {
	claimableCaseIds,
	deviceCasesHoldingClaims,
	INLINE_SEARCH_REFRESH_REQUIRED,
	parentSelectClaimChoices,
	previewCaseChoiceOf,
} from "@/lib/preview/searchClaims";
import {
	formSearchStep,
	previewSearchAfterClear,
	previewSearchClearOffered,
	previewSearchReopened,
	previewSearchRunFollows,
	searchAfterClear,
} from "@/lib/preview/searchStanding";
import {
	menuWithWorkerSelection,
	projectWorkerColumn,
	searchResultsDocument,
	searchSelectionSource,
	type WorkerListPurpose,
	workerListDocument,
	workerListExcludedOwners,
	workerListFor,
} from "@/lib/preview/workerModule";
import { toBoolean } from "@/lib/preview/xpath/coerce";
import {
	useLocation,
	useNavigate,
	usePreviewHeldMenu,
} from "@/lib/routing/hooks";
import {
	readBuilderHistoryArrival,
	readBuilderHistoryMove,
	stepBackOffPreviewHeldMenu,
	useIsCurrentBuilderMove,
	usePreviewSearchResultDetail,
} from "@/lib/routing/useClientPath";
import {
	useAccessPhase,
	useAppId,
	useCanEdit,
	usePreviewCaseTarget,
	usePreviewDevice,
	usePreviewFrameChoices,
	usePreviewing,
	usePreviewMenuCaseSelections,
	usePreviewParentCaseRequest,
	usePreviewPersonaUuid,
	usePreviewPlatform,
	usePreviewPlatformRules,
	usePreviewSessionId,
	usePreviewTaskContinuation,
	usePreviewTaskId,
	useProjectScopeEpoch,
	useSetPreviewAtDeviceHome,
	useSetPreviewCaseListRegistrationEntry,
	useSetPreviewCaseTarget,
	useSetPreviewMenuCaseSelection,
	useSetPreviewParentCaseRequest,
	useSetPreviewSearchInputs,
	useSetPreviewSelectedCase,
} from "@/lib/session/hooks";
import {
	actionSearch,
	beginSearch,
	manualSearch,
	newSearchSubmission,
	noMatchesActionAvailable,
	type PreviewSubmittedSearch,
	searchAttemptOf,
	settleSearch,
	submittedSearchKey,
	submittedSearchOf,
} from "@/lib/session/previewSearchState";
import { useBuilderSessionApi } from "@/lib/session/provider";
import type { PreviewCaseChoice } from "@/lib/session/types";
import type { ViewerPositionStatus } from "@/lib/session/viewerPosition";
import {
	onNewFocusIntent,
	useDeferredFocus,
} from "@/lib/ui/hooks/useDeferredFocus";
import { showToast } from "@/lib/ui/toastStore";
import { CaseMap } from "../shared/CaseMap";
import { useWorkerMessage, WorkerText } from "../shared/WorkerText";
import { PreviewMenuChoice, PreviewMenuChoices } from "./MenuLayout";
import { PreviewFormChoiceIcon, PreviewNavigationIcon } from "./MenuScreenRows";

/** Canvas width where search sits beside the results instead of above
 *  them: the same responsive truth the running app follows. */
const SPLIT_MIN_WIDTH = 760;
/** Keep real case populations bounded in both the SQL payload and the DOM. */
const CASE_LIST_PAGE_SIZE = 50;
const UNEDITED_FILTER_BOX = { text: "", edited: false } as const;
const EMPTY_SEARCH_INPUT_VALUES: ReadonlyMap<string, string> = new Map();
/** Stable empty catalog slice: a fresh `[]` per render would defeat the
 *  display context's memo. */
const NO_CASE_PROPERTIES: readonly CaseProperty[] = [];
const NO_CLAIMED_CASES: readonly string[] = [];
/** The case the form menu is shown for: a row chosen on this visit, or the
 *  case a form chosen from the menu still holds as the worker steps back. */
type FormMenuCase = Pick<
	CaseRowWithCalculated,
	"case_id" | "case_name" | "heldOnDevice"
> &
	Partial<Pick<CaseRowWithCalculated, "case_type">> & {
		readonly searchSource?: PreviewCaseChoice["searchSource"];
	};
/** The Results while the device's cases a search reads have failed to load:
 * a cases-load failure, retried by reading the device's cases again. */
const CASES_LOAD_FAILED: ReturnType<typeof useCases>["state"] = {
	kind: "error",
	message: "The device's cases this search reads didn't load.",
};

/** Where the worker stood as a choice was made: the builder history's move
 *  count (`useClientPath.ts::readBuilderHistoryMove`) and the Preview
 *  session. */
interface PreviewChoiceStep {
	readonly move: number;
	readonly session: string;
}

function searchFormCommand(
	module: Uuid,
	step: Extract<CalloutCommand, { kind: "form" }> | undefined,
	form: Uuid | undefined,
): Extract<CalloutCommand, { kind: "form" }> | undefined {
	return (
		step ?? (form === undefined ? undefined : { kind: "form", module, form })
	);
}

interface CaseListScreenProps {
	readonly caseListMapConfirmed?: boolean | null;
	entryStep?: {
		readonly selectionUuid: Uuid;
		readonly command: Extract<CalloutCommand, { kind: "form" }>;
		readonly opening: AndroidLookupOpening;
		readonly chosenCaseIds: Readonly<Record<string, string>>;
		readonly sessionData: Readonly<Record<string, string>>;
		readonly caseListLookupCounts?: readonly number[];
		readonly selectedCases?: Readonly<Record<string, readonly string[]>>;
		readonly confirms: boolean;
		readonly autoSelectSingle: boolean;
		readonly under?: {
			readonly caseId: string;
			readonly caseType: string;
			readonly identifier: string;
		};
		readonly claimSearchResult: (
			choice: PreviewCaseChoice,
		) => Promise<ClaimSearchedCasesResult>;
		readonly onChoose: (choice: PreviewCaseChoice, automatic: boolean) => void;
	};
	/** Passed from PreviewShell so the component stays valid while Activity hides it. */
	screen: Extract<PreviewScreen, { type: "caseList" }>;
	/** The location on show is a list's. While a step away renders,
	 *  PreviewShell keeps this screen visible (`useDeferredValue`) over the
	 *  session the step already changed: a search the step let go must not
	 *  clear this screen's run state or launch the default search here. */
	current: boolean;
}

export function CaseListScreen({
	screen,
	current,
	caseListMapConfirmed,
	entryStep,
}: CaseListScreenProps) {
	const loc = useLocation();
	const navigate = useNavigate();
	const language = useBuilderLanguage();
	const menuSource = usePreviewMenuSource(
		language.language,
		language.profileUuid,
	);
	const menuCaseSelections = usePreviewMenuCaseSelections();
	const setPreviewMenuCaseSelection = useSetPreviewMenuCaseSelection();
	const previewParentCaseRequest = usePreviewParentCaseRequest();
	const setPreviewParentCaseRequest = useSetPreviewParentCaseRequest();
	/* The MATERIALIZABLE case-type view: derived property types
	 * included, implicit standard entries excluded. The same shape the
	 * running-app query compiler and stored insert schema derive from,
	 * so the list sorts/filters with the same casts and the sample
	 * generator emits keys the row validation accepts. */
	const caseTypes = useEntryCaseTypes();
	const appId = useAppId() ?? "";
	/* The platform Preview plays decides the search and list rules below
	 * (`lib/preview/platform.ts`). */
	const platformRules = usePreviewPlatformRules();
	const platform = usePreviewPlatform();
	const setPreviewAtDeviceHome = useSetPreviewAtDeviceHome();
	const canEdit = useCanEdit();
	const scopeEpoch = useProjectScopeEpoch();
	const accessPhase = useAccessPhase();
	const previewing = usePreviewing();

	/* All three case-list workspace URLs (`results` / `search` / `details`)
	 * render this screen in preview mode: search and
	 * detail are facets of the same case list, so the live preview is
	 * always the assembled artifact. */
	const moduleUuid =
		loc.kind === "cases" ||
		loc.kind === "search-config" ||
		loc.kind === "detail-config"
			? loc.moduleUuid
			: screen.moduleUuid;
	const routeCaseId = loc.kind === "cases" ? loc.caseId : undefined;

	/* Where selecting a case leads: read from the running app's own
	 * navigation, not a default. Selecting a case always continues into a
	 * CASE-LOADING form (followup / close: the form types that consume a
	 * case), never registration or survey:
	 *
	 *   - A form chosen before the case (a case-loading form tapped in a
	 *     forms-first menu, a link's form, a retained task's):
	 *     `previewCaseTarget` names it, and we go straight to it.
	 *   - Case-first entry (a case-first screen's landing, or Preview entered
	 *     from the case workspace): no form was chosen yet, so the app shows
	 *     the FORM MENU once the case is picked, however many forms it lists
	 *     (CommCare collects the shared case datum, then asks for a command:
	 *     `menuScreens.ts::screenChoosesCaseFirst`). A form the worker chose
	 *     from that menu sits above the case, so a route back to this list
	 *     holds no form (`menuProjection.ts::previewCaseListFormRequest`).
	 *
	 * A module with no case-loading form has nowhere to continue, so the
	 * list reads as informational. */
	const orderedForms = useOrderedForms(moduleUuid);
	/* Only a MENU form can continue from Results: the no-matches
	 * registration form is reached from the empty-search notice instead. */
	const menuForms = useOrderedMenuForms(moduleUuid);
	const previewCaseTarget = usePreviewCaseTarget();
	const setPreviewCaseTarget = useSetPreviewCaseTarget();
	const setPreviewCaseListRegistrationEntry =
		useSetPreviewCaseListRegistrationEntry();
	const caseLoadingForms = useMemo(
		() => menuForms.filter((f) => CASE_LOADING_FORM_TYPES.has(f.type)),
		[menuForms],
	);
	/** The form Results offers when a search finds nothing, if the module's
	 * `caseListRegistrationForm` names one. It is not a menu form:
	 * `orderedForms`, not `menuForms`. */
	const registrationFormUuid =
		moduleUuid === undefined
			? undefined
			: afterEmptySearchRegistrationFormOf(menuSource.doc, moduleUuid);
	const registrationForm = useMemo(
		() => orderedForms.find((form) => form.uuid === registrationFormUuid),
		[orderedForms, registrationFormUuid],
	);
	/* The module's search context in this Preview run. The screen writes it
	 * as the worker searches and the query settles; the no-matches form
	 * reads it to admit or refuse itself (`caseListRegistration.ts`). */
	/* The module's search where it stands on this history entry: one the
	 * worker left behind (a crumb above the list, a submission) is the menu's
	 * to run again (`searchStanding.ts`). */
	const formStep = entryStep
		? formSearchStep(entryStep.opening.entry, entryStep.selectionUuid)
		: undefined;
	const searchState = usePreviewStandingSearchState(moduleUuid, formStep);
	const setPreviewSearchState = useSetPreviewStandingSearchState(formStep);
	/* The answers the worker gives the module's query, which Web Apps keeps
	 * for it and runs a search history gives back with
	 * (`previewSearchState.ts::searchWithLatestInputs`). */
	const setPreviewSearchInputs = useSetPreviewSearchInputs();
	/** The form chosen before the case that brought the worker here, when
	 *  it's a real case-loading form in this module: otherwise undefined (a
	 *  case-first landing, or a list stepped back to past a form chosen after
	 *  its case). */
	const seededFormUuid = useMemo(
		() =>
			previewCaseListFormRequest(
				previewCaseTarget,
				caseLoadingForms.map((form) => form.uuid),
			),
		[previewCaseTarget, caseLoadingForms],
	);
	const taskContinuation = usePreviewTaskContinuation();
	const retainedFormUuid =
		taskContinuation?.moduleUuid === moduleUuid
			? taskContinuation.formUuid
			: undefined;
	const selectsForParentRequest =
		moduleUuid !== undefined &&
		previewParentCaseRequest?.selectingModuleUuid === moduleUuid;
	const parentResume = previewParentCaseRequest?.resumeLocation;
	const requestingModuleUuid = selectsForParentRequest
		? previewParentCaseRequest?.returnModuleUuids.at(-1)
		: undefined;
	/* The form whose entry asks for the parent: the leaf the request
	 * resumes, a retained command's, or the form the resumed list holds. */
	const parentRequestFormUuid =
		parentResume !== undefined && "formUuid" in parentResume
			? parentResume.formUuid
			: (taskContinuation?.formUuid ?? previewCaseTarget?.formUuid);
	/** Where choosing a case goes on to (`menuProjection.ts::previewCaseListContinuation`).
	 *  A list opened from the module's case list menu entry holds no form,
	 *  so choosing a case routes by `caseListMenuItemSelection`; a list whose
	 *  menu has submenus, or that another menu asked for a parent case, gives
	 *  its case to a menu; the screen's own list with no form chosen is its
	 *  case selection, which continues into its form menu. */
	const continuation = useMemo(
		() =>
			moduleUuid === undefined
				? "form-menu"
				: previewCaseListContinuation(menuSource.doc, moduleUuid, {
						seededFormUuid,
						retainedFormUuid,
						selectsForParentRequest,
					}),
		[
			menuSource.doc,
			moduleUuid,
			retainedFormUuid,
			seededFormUuid,
			selectsForParentRequest,
		],
	);
	const openedFromCaseListMenuItem = continuation === "menu-entry";
	const selectsForMenu = continuation === "menu-selection";
	/** The cases this list's form menu holds: the step the history entry
	 *  shows, opened by choosing them here (`holdFormMenu`), which a step back
	 *  off a form chosen from the menu lands on again and a step back off the
	 *  menu leaves, as CommCare's does
	 *  (`menuProjection.ts::previewCaseListHeldChoices`,
	 *  `lib/routing/previewHeldMenu.ts`). */
	/* The worker's Preview session, whose records hold the menu: a menu
	 * another session held (another worker, platform or Preview run) is not
	 * among them. */
	const previewSessionId = usePreviewSessionId();
	const sessionApi = useBuilderSessionApi();
	const frame = usePreviewFrameChoices();
	const frameMove =
		useIsCurrentBuilderMove(frame?.move) &&
		frame &&
		frame.moduleUuid === (entryStep?.command.module ?? moduleUuid) &&
		(frame.selectionUuids === undefined ||
			(entryStep !== undefined &&
				frame.selectionUuids.includes(entryStep.selectionUuid)))
			? frame.move
			: undefined;
	const requestFrameList = useCallback(() => {
		if (frame && frameMove === readBuilderHistoryMove())
			sessionApi
				.getState()
				.resolvePreviewFrame(
					{ ...frame, selectionUuid: entryStep?.selectionUuid },
					"request-list",
				);
	}, [entryStep?.selectionUuid, frame, frameMove, sessionApi]);
	const selectionJournal = useDeviceJournal();
	const heldMenu = usePreviewHeldMenu(previewSessionId);
	const heldChoices = useMemo(
		() =>
			moduleUuid === undefined
				? undefined
				: previewCaseListHeldChoices(heldMenu, {
						moduleUuid,
						continuation,
					}),
		[continuation, heldMenu, moduleUuid],
	);
	/** Whether selecting a case can continue at all. */
	const canContinue =
		entryStep !== undefined ||
		selectsForMenu ||
		openedFromCaseListMenuItem ||
		seededFormUuid !== undefined ||
		caseLoadingForms.length > 0;

	const message = useWorkerMessage();
	const workerMenu = useWorkerModule(
		language.language,
		moduleUuid,
		language.profileUuid,
	);
	const routeModuleUuid =
		entryStep?.command.module ?? requestingModuleUuid ?? moduleUuid;
	const selectionSourceUuid = searchSelectionSource(
		menuSource.doc,
		moduleUuid,
		requestingModuleUuid,
	);
	const advancedSelection =
		routeModuleUuid !== undefined &&
		menuEntriesAreAdvanced(menuSource.doc, routeModuleUuid);
	// A form's choice keeps its filter even on a menu with only a Browse
	// item. A signed retry still uses the original command's list. Only
	// an Advanced entry drops the additional types from its browse rows.
	const listPurpose: WorkerListPurpose | undefined =
		!entryStep &&
		openedFromCaseListMenuItem &&
		moduleUuid &&
		menuEmittedAdvanced(menuSource.doc, moduleUuid)
			? "advanced-list-item"
			: advancedSelection
				? "form-selection"
				: undefined;
	const mod = useMemo(
		() =>
			workerListFor(
				menuWithWorkerSelection(
					workerMenu,
					selectionSourceUuid === undefined ||
						selectionSourceUuid === moduleUuid
						? undefined
						: workerListDocument(menuSource.doc, selectionSourceUuid).modules[
								selectionSourceUuid
							],
				),
				listPurpose,
			),
		[listPurpose, workerMenu, menuSource.doc, moduleUuid, selectionSourceUuid],
	);
	const menuCaseContext = useMemo(
		() =>
			moduleUuid
				? previewMenuCaseContext(
						menuSource,
						moduleUuid,
						menuCaseSelections,
						requestingModuleUuid,
					)
				: undefined,
		[menuCaseSelections, menuSource, moduleUuid, requestingModuleUuid],
	);
	/* The parent's list's own Back (`previewParentCaseStepBack`): after a
	 * case chosen on an earlier selector of the request, that selector's list
	 * again with its case let go, in place of this one, as the chain moves
	 * forward in place; otherwise the screen the request was asked from
	 * (`cancelLocation`), reached by a step back where it is the entry behind
	 * the list (the menu that listed the form before asking for its parent,
	 * a tile's menu, Home), so history holds that screen once and the next
	 * Back goes on past it as a device's does (`CommCareSession.stepBack`). */
	const cancelParentCaseSelection = useCallback(() => {
		if (!selectsForParentRequest || !previewParentCaseRequest) return;
		const back = previewParentCaseStepBack(previewParentCaseRequest);
		if (back.kind === "earlier-selector") {
			setPreviewParentCaseRequest(back.request);
			setPreviewMenuCaseSelection(back.letGo, undefined);
			navigate.replace(back.location);
			return;
		}
		navigate.stepBackTo(
			back.location,
			() => {
				setPreviewParentCaseRequest(undefined);
				setPreviewCaseTarget(undefined);
			},
			previewSessionId,
		);
	}, [
		navigate,
		previewParentCaseRequest,
		previewSessionId,
		selectsForParentRequest,
		setPreviewCaseTarget,
		setPreviewMenuCaseSelection,
		setPreviewParentCaseRequest,
	]);
	const localizedValues = useLocalizedValues();
	const searchButton =
		useWorkerWordingOverride(generatedWordingId(moduleUuid, "searchButton")) ??
		CASE_SEARCH_BUTTON_LABEL;
	const selectWording = useWorkerWordingOverride(
		generatedWordingId(moduleUuid, "selectCase"),
	);
	const noItemsWording = useWorkerWordingOverride(
		generatedWordingId(moduleUuid, "emptyList"),
	);
	const caseTitle = useWorkerWordingOverride(
		generatedWordingId("app", "caseTitle"),
	);
	const caseType = caseTypes.find((ct) => ct.name === mod?.caseType);
	const config = mod?.caseListConfig;
	const ownWording = caseListOwnWording(platformRules, config);
	/* The document this list sends for its Search, which every reader of
	 * the response it keeps names the same way
	 * (`workerModule.ts::searchResultsDocument`). */
	const listDoc = useMemo(
		() =>
			searchResultsDocument(
				menuSource.doc,
				moduleUuid,
				requestingModuleUuid,
				listPurpose,
			).doc,
		[menuSource.doc, moduleUuid, listPurpose, requestingModuleUuid],
	);
	const resultDetailMenu = listDoc.modules[moduleUuid];
	const canonicalConfig = resultDetailMenu?.caseListConfig;
	const hasSearchResultDetail =
		resultDetailMenu !== undefined &&
		(hasSearchRecordTabs(listDoc, resultDetailMenu) ||
			searchResultDetailColumns(listDoc, resultDetailMenu).some(
				showsSearchResultOnDetail,
			));
	const searchConfig = mod ? effectiveCaseSearchConfig(mod) : undefined;
	const projectProse = useProseProjection();
	const { signIn } = useAuth();
	/* Whoever Preview is running as: the member, or the persona they
	 * picked. The hook owns the hydration rule, so search defaults and the
	 * assigned-case exclusion resolve against one identity. */
	const identity = useSelectedPreviewIdentity();
	const device = usePreviewDevice();
	const searchSession = useMemo(
		() => previewSessionValues(identity, withNavigationWidth(device)),
		[identity, device],
	);
	/* A pattern-bearing required condition or check on the Search screen is
	 * judged in the Search screen's XPath worker, where the device's Java
	 * Pattern engine runs; the module keys the worker so a module switch
	 * starts a fresh one. */
	const engine = useBuilderFormEngine();
	const evaluateSearchScreenXPath = useCallback(
		async (xpath: SearchScreenXPath) =>
			toBoolean(await engine.evaluateSearchScreenXPath(moduleUuid, xpath)),
		[engine, moduleUuid],
	);
	const lookupStatus = usePreviewLookupStatus();
	const retryLookupData = usePreviewLookupReload();
	const navigationDeviceCases = useNavigationDeviceCases(menuSource.caseTypes);
	const deviceCaseLoad = useDeviceCaseDatabaseLoad();
	/* The session at this list's step: the datums chosen before it, which
	 * its Search screen reads, and the cases chosen in earlier menus, which
	 * a browse filter reads. */
	const ordinaryStep = useCaseListStepSession(menuSource.doc, moduleUuid);
	const stepSession = useMemo(
		() =>
			entryStep
				? {
						chosenCaseIds: entryStep.chosenCaseIds,
						data: entryStep.sessionData,
						selectedCases: entryStep.selectedCases,
					}
				: ordinaryStep,
		[entryStep, ordinaryStep],
	);
	const priorLookupCounts =
		entryStep === undefined
			? ordinaryStep.caseListLookupCounts
			: entryStep.caseListLookupCounts;
	const priorLookupReceipts =
		entryStep === undefined ? ordinaryStep.priorLookupReceipts : undefined;
	const earlierSearchAnswers = useCompletedStandingSearchAnswers(
		menuSource.doc,
	);
	const searchEnvironment = useMemo<PreviewSearchEnvironment>(
		() => ({
			doc: menuSource.doc,
			moduleUuid,
			...(lookupStatus.kind === "data" && { lookup: lookupStatus.data }),
			sessionData: stepSession.data,
			caseDatabase: navigationDeviceCases.snapshot,
			earlierSearchAnswers,
			installationProfileUuid: language.profileUuid,
			...(mod &&
				moduleFormsReadSearch(mod) && {
					searchFormCommand: searchFormCommand(
						moduleUuid,
						entryStep?.command,
						seededFormUuid ?? retainedFormUuid,
					),
				}),
		}),
		[
			menuSource.doc,
			moduleUuid,
			lookupStatus,
			stepSession.data,
			navigationDeviceCases.snapshot,
			earlierSearchAnswers,
			language.profileUuid,
			mod,
			entryStep?.command,
			seededFormUuid,
			retainedFormUuid,
		],
	);

	/* Case-first form conditions evaluate at THIS screen, with the
	 * SELECTED row in the session under the form's datum and the device's
	 * cases to read it from: the wire's `<command relevant>` locus
	 * (a case-first module's form menu renders after selection). The
	 * decided list drives the post-selection menu AND whether a form chosen
	 * before the case opens, so a false condition suppresses both. Edit-mode canvases never
	 * reach this running-app pane, so no edit gate is needed here. A case
	 * the choice just claimed is read once the device holds it: until then a
	 * condition that reads the device's cases is still loading. */
	const {
		claim: claimSearchedCases,
		inFlightCaseIds,
		selectionWaitingForRestore,
	} = useClaimSearchedCases(entryStep?.claimSearchResult);
	const formMenuItem = useCallback(
		(
			form: (typeof caseLoadingForms)[number],
			row?: Pick<FormMenuCase, "case_id">,
			claimedCaseIds: readonly string[] = NO_CLAIMED_CASES,
			selectionWaiting = false,
		) => {
			const selectedCase = row
				? navigationSelectedCase(
						menuSource.doc,
						moduleUuid,
						form.uuid,
						row.case_id,
						stepSession.data,
					)
				: undefined;
			const deviceCases = selectionWaiting
				? { ...navigationDeviceCases, snapshot: null }
				: deviceCasesHoldingClaims(navigationDeviceCases, claimedCaseIds);
			const visibility = formDisplayVisibility({
				condition: form.displayCondition,
				hiddenFromMenu: form.hiddenFromMenu === true,
				session: searchSession,
				types: previewExpressionContext(
					menuSource.doc,
					{ entity: "form", uuid: form.uuid, slot: "form_display_condition" },
					searchEnvironment.lookup,
				),
				selectedCase,
				deviceCases,
				lookup: lookupStatus,
			});
			const badge =
				visibility === "shown"
					? previewEntryBadge({
							doc: menuSource.doc,
							entry: { kind: "form", moduleUuid, formUuid: form.uuid },
							selectedCase,
							session: searchSession,
							lookup: lookupStatus,
							deviceCases,
							platform: device.platform,
							localizedValues,
						})
					: "";
			return {
				form,
				badge,
				visibility: badge === undefined ? ("pending" as const) : visibility,
			};
		},
		[
			device.platform,
			lookupStatus,
			menuSource.doc,
			moduleUuid,
			navigationDeviceCases,
			localizedValues,
			searchEnvironment.lookup,
			searchSession,
			stepSession.data,
		],
	);
	const decideCaseLoadingForms = useCallback(
		(
			row: Pick<FormMenuCase, "case_id">,
			claimedCaseIds: readonly string[] = NO_CLAIMED_CASES,
		) =>
			caseLoadingForms.map((form) => formMenuItem(form, row, claimedCaseIds)),
		[caseLoadingForms, formMenuItem],
	);
	const decideMultiCaseLoadingForms = useCallback(
		(selectionWaiting = selectionWaitingForRestore) =>
			caseLoadingForms.map((form) =>
				formMenuItem(form, undefined, NO_CLAIMED_CASES, selectionWaiting),
			),
		[caseLoadingForms, formMenuItem, selectionWaitingForRestore],
	);

	// ── Responsive split: the canvas's own width decides ──
	// Measured synchronously in the ref callback so the very first
	// paint already has the real width; the ResizeObserver keeps it
	// fresh afterwards. (An effect-mounted observer measures only
	// AFTER first paint, which made the layout visibly jump from
	// stacked to side-by-side on every visit.)
	const [width, setWidth] = useState(0);
	const observerRef = useRef<ResizeObserver | null>(null);
	const containerRef = useCallback((el: HTMLDivElement | null) => {
		observerRef.current?.disconnect();
		observerRef.current = null;
		if (!el) return;
		setWidth(el.getBoundingClientRect().width);
		const ro = new ResizeObserver((entries) => {
			setWidth(entries[0]?.contentRect.width ?? 0);
		});
		ro.observe(el);
		observerRef.current = ro;
	}, []);
	const split = width >= SPLIT_MIN_WIDTH;

	// ── Live state ──
	/* The run belongs to one Preview session: a new worker, platform or
	 * Preview run starts the menu's search over (its answers and hidden
	 * values were another session's), as a device's new session holds no
	 * query. */
	const currentSearchScreen = useRef(current);
	currentSearchScreen.current = current;
	const clearFormRef = useRef<SearchFormClear>(null);
	const [searchOpening, setSearchOpening] = useState(0);
	/* Home starts a fresh Web Apps task even when Activity keeps this
	 * list mounted. A cleared prompt has no submission to retire. Back
	 * and Forward restore the task recorded on the popped address. */
	const previewTaskId = usePreviewTaskId();
	const searchTask =
		platformRules.poppedEntrySelections === "address"
			? previewTaskId
			: undefined;
	const heldSearchTask = useRef(searchTask);
	const waitsForConstraintCases =
		navigationDeviceCases.snapshot === null &&
		(searchConstraintsReadRestoredCases(config?.searchInputs ?? []) ||
			searchChoicesReadRestoredCases(config?.searchInputs ?? []) ||
			searchDefaultsReadRestoredCases(config?.searchInputs ?? []));
	const searchRun = useSearchInputRunState({
		onDraftAnswers: current ? setPreviewSearchInputs : undefined,
		scopeKey: JSON.stringify([
			scopeEpoch,
			previewSessionId,
			searchTask,
			moduleUuid,
			formStep,
			device.searchConfiguration?.revision,
			searchOpening,
		]),
		rangeTarget:
			current && appId && accessPhase === "authorized"
				? { appId, device, personaUuid: identity?.personaUuid }
				: undefined,
		searchInputs: config?.searchInputs ?? [],
		session: searchSession,
		environment: searchEnvironment,
		rules: platformRules,
		projectedModule: mod,
		evaluateOnDevice: current ? evaluateSearchScreenXPath : undefined,
		lookupLoading: lookupStatus.kind === "loading",
		lookupLoadFailed: lookupStatus.kind === "error",
		waitsForConstraintCases,
	});
	/* The submission whose search found nothing on a phone, which keeps the
	 * search screen with the answers as typed (`caseListStep`). */
	const [emptySubmission, setEmptySubmission] = useState<object>();
	/* Web Apps hides rows with CSS but still checks their answers on
	 * Search (`query.js::performSubmit`). Keep the form's submission gate
	 * even when the Search button is the only visible control. */
	const hasSearchInputs =
		searchRun.drawnInputs.length > 0 ||
		(platformRules.searchFieldChecks && (config?.searchInputs.length ?? 0) > 0);
	/* An inline Search runs before the list exists. A saved condition applies
	 * to a Search action on the ordinary list, which inline Search omits. */
	const formsReadSearch = mod !== undefined && moduleFormsReadSearch(mod);
	const detailAnswers = useMemo(
		() =>
			formsReadSearch && searchState?.kind === "completed"
				? completedDetailAnswers(config?.searchInputs ?? [], searchState)
				: undefined,
		[config, formsReadSearch, searchState],
	);
	const searchButtonCondition = formsReadSearch
		? undefined
		: searchConfig?.searchButtonDisplayCondition;
	const formActionRule =
		mod?.caseListRegistrationForm?.kind === "always"
			? mod.caseListRegistrationForm.showWhen
			: undefined;
	const formActionCondition =
		formActionRule?.kind === "condition" ? formActionRule.condition : undefined;
	const waitsForCases = (condition: typeof searchButtonCondition) =>
		condition !== undefined &&
		navigationDeviceCases.snapshot === null &&
		expressionReadsCaseDatabase(condition, menuSource.doc);
	const searchActionAvailable =
		searchConfig !== undefined && (!mod || !moduleShowsFormsInMenuAbove(mod));
	const actionWaitsForCases =
		(searchActionAvailable && waitsForCases(searchButtonCondition)) ||
		waitsForCases(formActionCondition);
	/* CommCare evaluates this predicate on the case-list Search action, before
	 * the prompt screen exists. Preview's combined Search + Results composition
	 * therefore gates the whole Search pane from the same session/global context;
	 * it must never make the pane's submit button react to its own draft. */
	/* No legacy fallback: the commit gate rejects a condition the on-device
	 * emitter can't lower, and stored pre-gate documents are migrated rather
	 * than tolerated, so a throw here is a Nova bug and must surface, not
	 * fail the action closed. */
	/* A condition that reads data the device lacks (a place key of a worker
	 * assigned nowhere) is Core's refusal of the list whose action it gates,
	 * held as the screen's state (`readPreviewScreen`). */
	const readAction = (
		condition: typeof searchButtonCondition,
		slot: "search_button_display_condition" | "case_list_action_condition",
	) =>
		readPreviewScreen((): boolean | "undecided" => {
			if (condition === undefined) return true;
			/* A session still waiting for its worker decides nothing
			 * (`awaitsPreviewIdentity`): the condition is undecided until the
			 * worker arrives, as it is while lookups load. */
			if (awaitsPreviewIdentity(searchSession)) return "undecided";
			if (waitsForCases(condition))
				return deviceCaseLoad.status === "error" ? false : "undecided";
			/* A condition whose carriers the held snapshot doesn't cover (still
			 * loading, or a valid edit the stale snapshot predates) is undecided:
			 * the Search pane stays withheld, and a step that depends on it waits
			 * (`caseListScreenStep`), rather than flashing a surface the decided
			 * value may retract. A lookup load that failed decides it false. */
			if (
				!predicateLookupsCovered(
					condition,
					lookupStatus.kind === "data" ? lookupStatus.data : undefined,
				)
			)
				return lookupStatus.kind === "error" ? false : "undecided";
			return evaluatePreviewSearchPredicate(
				condition,
				previewExpressionContext(
					menuSource.doc,
					{
						entity: "module",
						uuid: moduleUuid,
						slot,
					},
					searchEnvironment.lookup,
				),
				searchEnvironment,
				slot === "case_list_action_condition"
					? []
					: (config?.searchInputs ?? []),
				searchSession,
				EMPTY_SEARCH_INPUT_VALUES,
			);
		});
	const searchActionRead = searchActionAvailable
		? readAction(searchButtonCondition, "search_button_display_condition")
		: { kind: "read" as const, value: false };
	const formActionRead = readAction(
		formActionCondition,
		"case_list_action_condition",
	);
	const searchRelevant =
		searchActionRead.kind === "read" ? searchActionRead.value : false;
	const searchActionIsRelevant = searchRelevant === true;
	/* Search again on a skip-to-results menu opens the Search screen, which
	 * the menu otherwise passes by; the worker's next search closes it. The
	 * request stands and lets go as a search does (a crumb above the list, a
	 * submission, Home, a new session), so the menu runs its default search
	 * again then (`searchStanding.ts::previewSearchReopened`). */
	const searchReopened = previewSearchReopened(
		searchState,
		searchRun.hasSubmitted,
	);
	const unavailableEndpointCaseId =
		searchState?.kind === "completed"
			? searchState.unavailableEndpointCaseId
			: undefined;
	const step =
		unavailableEndpointCaseId !== undefined
			? "results"
			: caseListScreenStep({
					workflow: mod === undefined ? undefined : moduleSearchWorkflow(mod),
					formsReadSearch,
					searchRelevant,
					hasSubmitted: searchRun.hasSubmitted,
					submittedFoundNothing:
						emptySubmission !== undefined &&
						emptySubmission === searchRun.submitted,
					searchReopened,
					rules: platformRules,
				});
	/* Whether a Search has been pressed whose query has not yet been seen to
	 * start and end; read by the settlement effect below. */
	const awaitingSearchFetchRef = useRef(false);
	const sawSearchFetchRef = useRef(false);
	/* What the run last took (its own Search press, or a search it took
	 * back), as `submittedSearchKey` names it, none once it is cleared: what
	 * tells a search the run dropped on its own from one that stands again,
	 * or stands again with other answers
	 * (`searchStanding.ts::previewSearchRunFollows`). */
	const heldSearchRef = useRef<string | undefined>(undefined);
	/* The worker pressed Search (or the menu ran its default search as it
	 * opened): the module's search is now running with these answers. A menu
	 * whose forms read the search keeps it as an attempt until the Results
	 * query settles below; it is what admits the case list registration
	 * form, which only such a menu can carry. A Search action's search is
	 * held too, with its answers, so it stands and lets go as every search
	 * does (`searchStanding.ts`). Either replaces a Search screen asked for
	 * again. The answers a Search press sends, the hidden values among them,
	 * are the ones Web Apps keeps for the query (`query.js::getAnswers` into
	 * `utils.js::CloudcareUrl.setQueryData`); the menu's default search
	 * (`automatic`) uses the original answers of Core’s query manager. */
	const submitSearch = useCallback(
		(next: ReadonlyMap<string, string>, automatic = false) => {
			if (!currentSearchScreen.current || !searchRun.acceptsAnswers()) return;
			requestFrameList();
			searchRun.submit(next, automatic);
			if (moduleUuid === undefined) return;
			const answers = searchRun.requestAnswers(next, automatic);
			const submission = newSearchSubmission();
			if (!automatic) setPreviewSearchInputs(moduleUuid, answers);
			const search = (
				formsReadSearch
					? beginSearch(searchState, answers, submission, automatic)
					: actionSearch(answers, submission, automatic)
			) as PreviewSubmittedSearch;
			heldSearchRef.current = submittedSearchKey(search);
			sawSearchFetchRef.current = false;
			awaitingSearchFetchRef.current = formsReadSearch;
			setPreviewSearchState(moduleUuid, search);
		},
		[
			requestFrameList,
			searchRun,
			moduleUuid,
			formsReadSearch,
			searchState,
			setPreviewSearchState,
			setPreviewSearchInputs,
		],
	);
	/* The clear button retires the completed search so a later Results is a
	 * new attempt and the registration form closes its door; Search again
	 * (below) retires it the same way. A Search screen asked for again stays
	 * on show, and the answers the page keeps for the query are left as the
	 * worker last gave them (`searchStanding.ts::previewSearchAfterClear`). */
	const resetSearch = useCallback(() => {
		searchRun.clear();
		heldSearchRef.current = undefined;
		if (moduleUuid !== undefined)
			setPreviewSearchState(
				moduleUuid,
				searchConfig?.searchOnClear === true
					? manualSearch()
					: previewSearchAfterClear(searchState),
			);
	}, [
		searchRun,
		moduleUuid,
		searchState,
		searchConfig?.searchOnClear,
		setPreviewSearchState,
	]);
	/* Web Apps opens a fresh manager when a search stops standing or the
	 * worker asks for Search again. With null inputs Formplayer leaves the
	 * starting answers intact (MenuSessionRunnerService.answerQueryPrompts).
	 * A new opening also retires the old widgets and any checks in flight.
	 * Clear, above, instead blanks the widgets on the current screen. */
	const reopenSearch = useCallback(() => {
		heldSearchRef.current = undefined;
		if (platformRules.searchAnswerSource === "widgets")
			setSearchOpening((previous) => previous + 1);
		else searchRun.clear();
	}, [platformRules.searchAnswerSource, searchRun]);
	const searchAgain = useCallback(() => {
		reopenSearch();
		if (moduleUuid !== undefined)
			setPreviewSearchState(moduleUuid, manualSearch());
	}, [reopenSearch, moduleUuid, setPreviewSearchState]);
	/* The answer map starts empty, just like a Search submitted with every
	 * prompt blank. Until a Search runs, Android browses the worker's own
	 * cases. A retained submission applies only while its action is relevant. */
	const activeSearchInputValues =
		searchActionIsRelevant && searchRun.hasSubmitted
			? searchRun.submitted
			: undefined;
	/* Registration can return to a list containing only the new case.
	 * Formplayer can also return to an empty list after failing to select
	 * a supplied case from a link, even when the Search itself found rows. */
	const fixedResultCaseIds = useMemo(() => {
		if (searchState?.kind !== "completed") return undefined;
		if (searchState.listsNoRow === true) return [];
		if (searchState.registeredCaseId !== undefined)
			return [searchState.registeredCaseId];
		return undefined;
	}, [searchState]);
	/* A completed or submitted search's Results read HQ's search population,
	 * not the worker's restore; so do the reads of cases chosen from them. */
	const readsSearchResults =
		fixedResultCaseIds !== undefined || activeSearchInputValues !== undefined;
	/* A search action's claim is its remote request's own post, posted as
	 * soon as a result is chosen; a menu whose forms read the search posts
	 * as the form opens. */
	const claimsAtResult = !formsReadSearch && readsSearchResults;
	// A registration return can also display a single keyed row. Only a
	// standalone Search uses its own selection and rewinds into a form step.
	const standaloneSearch = claimsAtResult && fixedResultCaseIds === undefined;
	const readDoc = useMemo(
		() =>
			readsSearchResults
				? listDoc
				: workerListDocument(
						menuSource.doc,
						moduleUuid,
						listPurpose,
						false,
						selectionSourceUuid,
					),
		[
			readsSearchResults,
			listDoc,
			menuSource.doc,
			moduleUuid,
			listPurpose,
			selectionSourceUuid,
		],
	);
	const readConfig = readDoc.modules[moduleUuid]?.caseListConfig;
	/* Assigned-case exclusions constrain the Results population itself. They
	 * therefore apply on the first load, with or without a visible Search
	 * screen, and remain active when a worker clears or removes Search fields.
	 * Read the stored rule rather than the effective Search action: the private
	 * `searchActionEnabled: false` provenance marker suppresses Search without
	 * suppressing this independent Results rule. */
	const excludedOwnerIdsExpression = workerListExcludedOwners(
		mod,
		listPurpose,
		readsSearchResults,
	);
	const replacementRevision = useCaseDataReplacementRevision(
		appId,
		caseType?.name,
	);
	/* The filter box: its text, and whether the worker has changed it since the
	 * list opened, which an emptied box on Android depends on
	 * (`PreviewPlatformRules.listFilter`, `emptyText`). */
	const [filterBox, setFilterBox] = useState<{
		readonly text: string;
		readonly edited: boolean;
	}>(UNEDITED_FILTER_BOX);
	const filterText = filterBox.text;
	/* Paging belongs to the effective module query. A newly submitted Search or
	 * authored config changes that query identity and synchronously derives page
	 * zero; no effect-frame can briefly request a stale far-away page. */
	const [pageSelection, setPageSelection] = useState<{
		readonly scopeEpoch: number;
		readonly moduleUuid: Uuid | undefined;
		readonly caseTypeName: string | undefined;
		readonly config: CaseListConfig | undefined;
		readonly submitted: typeof activeSearchInputValues;
		readonly excludedOwnerIdsExpression: Expression | undefined;
		readonly replacementRevision: number;
		readonly index: number;
	}>({
		scopeEpoch,
		moduleUuid,
		caseTypeName: caseType?.name,
		config,
		submitted: activeSearchInputValues,
		excludedOwnerIdsExpression,
		replacementRevision,
		index: 0,
	});
	const pageScopeMatches =
		pageSelection.scopeEpoch === scopeEpoch &&
		pageSelection.moduleUuid === moduleUuid &&
		pageSelection.caseTypeName === caseType?.name &&
		pageSelection.config === config &&
		pageSelection.submitted === activeSearchInputValues &&
		pageSelection.excludedOwnerIdsExpression === excludedOwnerIdsExpression &&
		pageSelection.replacementRevision === replacementRevision;
	const requestedPageIndex = pageScopeMatches ? pageSelection.index : 0;
	const casePage = useMemo(
		() => ({
			offset: requestedPageIndex * CASE_LIST_PAGE_SIZE,
			limit: CASE_LIST_PAGE_SIZE,
		}),
		[requestedPageIndex],
	);
	/* The worker's picks in the list's Sort by belong to the list's query
	 * identity and to the platform Preview plays: an authored list or
	 * platform starts from the list's own order. A search run again keeps or
	 * lets go the pick as the platform does (below). A pick keeps the page,
	 * as both platforms keep the worker's place. */
	const [sortSelection, setSortSelection] = useState<{
		readonly scope: typeof pageSelection;
		readonly platform: typeof platform;
		readonly choice: CaseListSortChoice;
	}>({ scope: pageSelection, platform, choice: LIST_ORDER });
	const sortScopeMatches =
		sortSelection.platform === platform &&
		sortSelection.scope.scopeEpoch === scopeEpoch &&
		sortSelection.scope.moduleUuid === moduleUuid &&
		sortSelection.scope.caseTypeName === caseType?.name &&
		sortSelection.scope.config === config &&
		sortSelection.scope.excludedOwnerIdsExpression ===
			excludedOwnerIdsExpression &&
		sortSelection.scope.replacementRevision === replacementRevision;
	const sortChoice = sortScopeMatches ? sortSelection.choice : LIST_ORDER;
	const chooseSort = useCallback(
		(choice: CaseListSortChoice) => {
			setSortSelection({
				scope: {
					scopeEpoch,
					moduleUuid,
					caseTypeName: caseType?.name,
					config,
					submitted: activeSearchInputValues,
					excludedOwnerIdsExpression,
					replacementRevision,
					index: 0,
				},
				platform,
				choice,
			});
		},
		[
			caseType?.name,
			config,
			excludedOwnerIdsExpression,
			moduleUuid,
			platform,
			replacementRevision,
			scopeEpoch,
			activeSearchInputValues,
		],
	);
	/* The worker's place in the list (its page, filter text and pick) as
	 * they come back to it, and as a search runs again, is the platform's
	 * (`lib/preview/caseListReturn.ts`, `PreviewPlatformRules.caseListReturn`).
	 * The list is on show while its location is current and it holds no form
	 * menu; its own case details are part of it, so going to them and back
	 * moves nothing. A step back keeps the place in Web Apps and shows a new
	 * list on Android; a forward step (a submission landing here, a menu, a
	 * crumb, Home) starts it afresh on both. */
	const listShown = current && heldChoices === undefined;
	const [lookupVisit, setLookupVisit] = useState(0);
	const [textAtDetails, setTextAtDetails] = useState<string | undefined>(
		undefined,
	);
	const [placeSeen, setPlaceSeen] = useState<{
		readonly shown: boolean;
		readonly search: typeof activeSearchInputValues;
	}>({ shown: listShown, search: activeSearchInputValues });
	if (
		placeSeen.shown !== listShown ||
		placeSeen.search !== activeSearchInputValues
	) {
		setPlaceSeen({ shown: listShown, search: activeSearchInputValues });
		const place: CaseListPlace = {
			page: requestedPageIndex,
			filter: filterBox,
			sort: sortChoice,
		};
		let next = place;
		// Search again clears the submission but keeps the pick on Web Apps.
		if (placeSeen.search !== activeSearchInputValues)
			next = searchActionIsRelevant
				? caseListPlaceOnSearch(next, platformRules.caseListReturn)
				: { ...next, sort: LIST_ORDER };
		if (listShown && !placeSeen.shown) {
			const how = readBuilderHistoryArrival();
			next = caseListPlaceOnReturn(
				next,
				textAtDetails,
				how,
				platformRules.caseListReturn,
			);
			if (how === "forward") {
				setTextAtDetails(undefined);
				setLookupVisit(readBuilderHistoryMove());
				/* A fresh choice from a parent menu stays in the same task.
				 * Its Search opens with new widgets even if the worker left
				 * the earlier prompts without submitting them. */
				if (
					previewing &&
					platformRules.searchAnswerSource === "widgets" &&
					searchState === undefined &&
					!searchRun.hasSubmitted &&
					(config?.searchInputs.length ?? 0) > 0
				)
					setSearchOpening((previous) => previous + 1);
			}
		}
		if (next.filter !== filterBox) setFilterBox(next.filter);
		const scopeNow = {
			scopeEpoch,
			moduleUuid,
			caseTypeName: caseType?.name,
			config,
			submitted: activeSearchInputValues,
			excludedOwnerIdsExpression,
			replacementRevision,
		};
		if (next.page !== requestedPageIndex)
			setPageSelection({ ...scopeNow, index: next.page });
		if (next.sort !== sortChoice)
			setSortSelection({
				scope: { ...scopeNow, index: 0 },
				platform,
				choice: next.sort,
			});
	}
	const deferFocus = useDeferredFocus();
	const choosePage = useCallback(
		(index: number) => {
			setPageSelection({
				scopeEpoch,
				moduleUuid,
				caseTypeName: caseType?.name,
				config,
				submitted: activeSearchInputValues,
				excludedOwnerIdsExpression,
				replacementRevision,
				index: Math.max(0, index),
			});
			deferFocus(() => resultsTitleRef.current?.focus());
		},
		[
			caseType?.name,
			config,
			excludedOwnerIdsExpression,
			moduleUuid,
			replacementRevision,
			scopeEpoch,
			activeSearchInputValues,
			deferFocus,
		],
	);
	const [openCase, setOpenCase] = useState<{
		readonly row: CaseRowWithCalculated;
		readonly resultDetail?: {
			readonly scope: string;
			readonly submission: string;
			readonly receipt: string;
		};
	} | null>(null);
	const surfaceRef = useRef<HTMLDivElement>(null);
	const searchPaneRef = useRef<HTMLDivElement>(null);
	const detailBackRef = useRef<HTMLButtonElement>(null);
	const formMenuBackRef = useRef<HTMLButtonElement>(null);
	const routeBackRef = useRef<HTMLButtonElement>(null);
	const routeFallbackElementRef = useRef<HTMLDivElement>(null);
	const routeFallbackOwnedFocusRef = useRef<string | null>(null);
	const resultsTitleRef = useRef<HTMLHeadingElement>(null);
	const originatingCaseIdRef = useRef<string | null>(null);
	const previousRouteCaseIdRef = useRef(routeCaseId);
	const previousRouteModuleUuidRef = useRef(moduleUuid);
	const explicitRouteCloseRef = useRef<string | null>(null);
	const routeDrivenExit =
		previousRouteCaseIdRef.current !== undefined && routeCaseId === undefined;
	const focusNextFrame = useCallback(
		(target: () => HTMLElement | null) => {
			deferFocus(() => target()?.focus());
		},
		[deferFocus],
	);
	const routeFallbackPaneRef = useCallback((element: HTMLDivElement | null) => {
		if (element === null) return;
		routeFallbackElementRef.current = element;
		const caseId = element.dataset.detailCaseId;
		return () => {
			if (caseId !== undefined && element.contains(document.activeElement)) {
				routeFallbackOwnedFocusRef.current = caseId;
			}
			if (routeFallbackElementRef.current === element) {
				routeFallbackElementRef.current = null;
			}
		};
	}, []);
	const restoreResultsFocus = useCallback(() => {
		focusNextFrame(() => {
			const actions = Array.from(
				surfaceRef.current?.querySelectorAll<HTMLButtonElement>(
					"[data-case-result-action]",
				) ?? [],
			);
			return (
				actions.find(
					(action) =>
						action.dataset.caseResultAction === originatingCaseIdRef.current,
				) ??
				actions[0] ??
				resultsTitleRef.current
			);
		});
	}, [focusNextFrame]);
	const focusFirstSearchControl = useCallback(() => {
		focusNextFrame(
			() =>
				searchPaneRef.current?.querySelector<HTMLElement>(
					"[data-search-input-card] input:not([disabled]), [data-search-input-card] button:not([disabled]), [data-search-input-card] [tabindex='0'], [data-search-submit]:not([disabled])",
				) ?? null,
		);
	}, [focusNextFrame]);
	// A fresh Search may wait for the device to check its starting answers.
	// A new interaction during that wait owns the keyboard.
	const pendingSearchFocus = useRef<(() => void) | undefined>(undefined);
	const cancelSearchFocus = useCallback(() => {
		pendingSearchFocus.current?.();
		pendingSearchFocus.current = undefined;
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: focus belongs to the list and Preview session that requested it.
	useLayoutEffect(
		() => cancelSearchFocus,
		[cancelSearchFocus, current, moduleUuid, previewSessionId],
	);
	useLayoutEffect(() => {
		if (!pendingSearchFocus.current || searchRun.pending) return;
		cancelSearchFocus();
		if (current && step === "search") focusFirstSearchControl();
	}, [
		cancelSearchFocus,
		current,
		step,
		searchRun.pending,
		focusFirstSearchControl,
	]);
	/* The list stays mounted inside React Activity while authoring is visible.
	 * A record opened from Results therefore leaves its optimistic local row in
	 * memory after a URL-only preview exit unless we clear it when the record
	 * segment disappears. Without this boundary, re-entering Preview could show
	 * the old record under the plain `/results` URL. */
	useEffect(() => {
		const previousRouteCaseId = previousRouteCaseIdRef.current;
		const previousRouteModuleUuid = previousRouteModuleUuidRef.current;
		const exitedRouteDetail =
			previousRouteCaseId !== undefined && routeCaseId === undefined;
		previousRouteCaseIdRef.current = routeCaseId;
		previousRouteModuleUuidRef.current = moduleUuid;
		if (routeCaseId !== undefined) return;
		setOpenCase(null);
		if (exitedRouteDetail && previousRouteModuleUuid === moduleUuid) {
			const explicitlyClosed =
				explicitRouteCloseRef.current === previousRouteCaseId;
			explicitRouteCloseRef.current = null;
			if (!explicitlyClosed) restoreResultsFocus();
		}
	}, [moduleUuid, restoreResultsFocus, routeCaseId]);
	const routeRevisionRef = useRef({
		caseId: routeCaseId,
		revision: replacementRevision,
	});
	if (routeRevisionRef.current.caseId !== routeCaseId) {
		routeRevisionRef.current = {
			caseId: routeCaseId,
			revision: replacementRevision,
		};
	}
	const routeCaseReplaced =
		routeCaseId !== undefined &&
		routeRevisionRef.current.revision !== replacementRevision;
	const stateScopeKey = `${scopeEpoch}:${moduleUuid ?? ""}`;
	const stateScopeRef = useRef({ scopeEpoch, moduleUuid });
	const stateBelongsToModule =
		stateScopeRef.current.scopeEpoch === scopeEpoch &&
		stateScopeRef.current.moduleUuid === moduleUuid;
	useEffect(() => {
		const previous = stateScopeRef.current;
		if (
			previous.scopeEpoch === scopeEpoch &&
			previous.moduleUuid === moduleUuid
		)
			return;
		stateScopeRef.current = { scopeEpoch, moduleUuid };
		/* Quick-filter text can itself contain a copied case name or other source
		 * value. Clear it with rows/selections on every Project generation, even
		 * when a same-app move leaves the module UUID unchanged. */
		setFilterBox(UNEDITED_FILTER_BOX);
		setOpenCase(null);
		originatingCaseIdRef.current = null;
		routeFallbackOwnedFocusRef.current = null;
	}, [moduleUuid, scopeEpoch]);

	const setPreviewSelectedCase = useSetPreviewSelectedCase();
	useEffect(() => {
		if (!routeCaseReplaced || !moduleUuid) return;
		setOpenCase(null);
		setPreviewSelectedCase(undefined);
		navigate.replace({ kind: "cases", moduleUuid });
	}, [routeCaseReplaced, moduleUuid, navigate, setPreviewSelectedCase]);

	const previewPersonaUuid = usePreviewPersonaUuid();
	const lookup = canonicalConfig?.deviceLookup;
	const lookupRun = uuidSchema.safeParse(previewSessionId).data;
	const commandModule = requestingModuleUuid ?? moduleUuid;
	const directForm =
		requestingModuleUuid === undefined
			? (seededFormUuid ?? retainedFormUuid)
			: parentRequestFormUuid;
	const formCommand = entryStep?.command;
	const command: CalloutCommand | undefined =
		commandModule === undefined
			? undefined
			: step === "results" && !formsReadSearch && moduleUuid !== undefined
				? {
						kind: "search",
						module: moduleUuid,
						...(formCommand?.kind === "form" && {
							forForm: { module: formCommand.module, form: formCommand.form },
						}),
					}
				: (formCommand ??
					(directForm !== undefined
						? { kind: "form", module: commandModule, form: directForm }
						: {
								kind: openedFromCaseListMenuItem ? "list" : "menu",
								module: commandModule,
							}));
	const [lookupDefinition, lookupChoices] =
		moduleUuid && lookup
			? androidCompanionListFrameTexts(
					moduleUuid,
					previewPersonaUuid,
					stepSession.chosenCaseIds,
					lookup,
					command,
					stepSession.selectedCases,
					priorLookupCounts,
				)
			: [];
	const [retryLookupSetup, setRetryLookupSetup] = useState(0);
	const [resolvedLookupFrame, setResolvedLookupFrame] = useState<{
		definition: string;
		choices: string;
		frame?: string;
		attempt: number;
	}>();
	useEffect(() => {
		if (!lookupDefinition || !lookupChoices) return;
		const controller = new AbortController();
		void androidCompanionListFrame(lookupDefinition, lookupChoices)
			.then((frame) => {
				if (!controller.signal.aborted)
					setResolvedLookupFrame({
						definition: lookupDefinition,
						choices: lookupChoices,
						frame,
						attempt: retryLookupSetup,
					});
			})
			.catch(() => {
				if (!controller.signal.aborted)
					setResolvedLookupFrame({
						definition: lookupDefinition,
						choices: lookupChoices,
						attempt: retryLookupSetup,
					});
			});
		return () => controller.abort();
	}, [lookupDefinition, lookupChoices, retryLookupSetup]);
	const activeFrame =
		resolvedLookupFrame &&
		resolvedLookupFrame.definition === lookupDefinition &&
		resolvedLookupFrame.choices === lookupChoices &&
		resolvedLookupFrame.attempt === retryLookupSetup
			? resolvedLookupFrame
			: undefined;
	const lookupFrame = activeFrame?.frame;
	const lookupFrameFailed =
		activeFrame !== undefined && lookupFrame === undefined;
	const [lookupMatch, setLookupMatch] = useState<{
		frame: string;
		run: string;
		receipt: Uuid;
		resultCount: number;
		hasStrengths: boolean;
	}>();
	const [lookupUsesText, setLookupUsesText] = useState<{
		frame: string;
		run: string;
	}>();
	const handoff = useAndroidCompanion(
		platformRules.caseListDeviceLookup &&
			accessPhase === "authorized" &&
			lookup &&
			appId &&
			lookupRun &&
			lookupFrame &&
			(step === "browse" || step === "results")
			? { appId, previewRun: lookupRun, frame: lookupFrame }
			: undefined,
	);
	const lookupMatchesHere =
		lookupMatch?.frame === lookupFrame && lookupMatch?.run === lookupRun
			? lookupMatch
			: undefined;
	const lookupTextHere =
		lookupUsesText?.frame === lookupFrame && lookupUsesText?.run === lookupRun;
	const activeLookup = lookupTextHere ? undefined : lookupMatchesHere;
	// Android filters the complete restored entity list, and a returned
	// barcode can identify a case on any of Preview's pages. While running
	// that text filter, page its matches instead of filtering a server page.
	const filtersCompleteLookupList =
		platformRules.caseListDeviceLookup && lookupTextHere;
	const lastAutomaticLookup = useRef<string | undefined>(undefined);
	const legacyPlainText = androidCalloutLegacyProject(searchSession);
	const lookupArgumentFormulas =
		lookup && androidLookupEvaluatesArguments(lookup, legacyPlainText)
			? lookup.extras.flatMap((extra) =>
					"formula" in extra ? [extra.formula] : [],
				)
			: [];
	const lookupWaitsForCases =
		navigationDeviceCases.snapshot === null &&
		lookupArgumentFormulas.some((expression) =>
			expressionReadsCaseDatabase(expression, menuSource.doc),
		);
	const lookupWaitsForTables = lookupArgumentFormulas.some(
		(expression) =>
			!companionLookupDefinitionsCovered(expression, searchEnvironment.lookup),
	);
	const selectedParentCases = menuCaseContext?.parentCase;
	const isFormEntry = entryStep !== undefined;
	const under = entryStep?.under;
	const parentCaseConstraint = useMemo(
		() =>
			isFormEntry
				? formEntryParentCase(under, standaloneSearch)
				: selectedParentConstraint(
						menuSource.doc,
						selectionSourceUuid ?? moduleUuid,
						selectedParentCases,
					),
		[
			isFormEntry,
			under,
			standaloneSearch,
			menuSource.doc,
			moduleUuid,
			selectedParentCases,
			selectionSourceUuid,
		],
	);
	const lookupReadsResults = lookupArgumentFormulas.some((formula) => {
		let reads = false;
		walkExpressionNodes(formula, (node) => {
			if (node.kind === "cases" && node.source === "search-results")
				reads = true;
		});
		return reads;
	});
	const companionResults = useSearchResultsSnapshot({
		enabled: lookupReadsResults && step === "results" && current,
		appId,
		doc: menuSource.doc,
		moduleUuid,
		...(requestingModuleUuid !== undefined && { route: requestingModuleUuid }),
		...(listPurpose !== undefined && { purpose: listPurpose }),
		searchState,
		parentCase: parentCaseConstraint,
		caseTypes: menuSource.caseTypes,
		language: language.language,
	});
	const lookupResults =
		companionResults.state.kind === "data"
			? companionResults.state.snapshot
			: undefined;
	const lookupResultsFailed =
		companionResults.state.kind === "error" ||
		companionResults.state.kind === "invalid-search";
	const lookupWaiting =
		lookupWaitsForCases ||
		lookupWaitsForTables ||
		(lookupReadsResults &&
			step === "results" &&
			lookupResults === undefined &&
			!lookupResultsFailed);
	const lookupCasesFailed =
		lookupWaitsForCases && deviceCaseLoad.status === "error";
	const lookupTablesFailed =
		lookupWaitsForTables && lookupStatus.kind === "error";

	// Android constructs the Intent when the entity list opens. Freeze its
	// extras for that visit, including a failed instance resolution.
	const prepareLookup = useEffectEvent(
		async (signal: AbortSignal): Promise<AndroidCompanionLaunch> => {
			if (!lookup || !moduleUuid || !command || !appId)
				throw new Error("Open the case list again to use this lookup.");
			if (lookupResultsFailed)
				throw new Error("Run Search again to use this lookup.");
			const suiteScope = androidLookupEvaluatesArguments(
				lookup,
				legacyPlainText,
			)
				? new Map(
						await readAndroidCalloutInstanceScope({
							app: appId,
							persona: previewPersonaUuid,
							device,
							command,
							list: moduleUuid,
							profile: language.profileUuid,
						}),
					)
				: undefined;
			signal.throwIfAborted();
			return {
				protocol: ANDROID_COMPANION_VERSION,
				kind: "case-list",
				action: lookup.action,
				extras: await androidListLookupExtraValues({
					lookup,
					doc: menuSource.doc,
					moduleUuid,
					session: searchSession,
					sessionData: stepSession.data,
					caseListLookupCounts: priorLookupCounts,
					selectedCases: stepSession.selectedCases,
					caseDatabase: navigationDeviceCases.snapshot,
					lookupData: searchEnvironment.lookup,
					searchResults: lookupResults,
					...(command.kind === "search" && {
						searchResultsInstance: "results",
					}),
					searchAnswers:
						step === "results" && searchState?.kind === "completed"
							? new Map(Object.entries(searchState.answers))
							: undefined,
					suiteScope,
					legacyPlainText,
					evaluate: (xpath) =>
						engine.evaluateSearchScreenXPath(moduleUuid, xpath, signal),
				}),
				responseKeys: lookup.responses,
			};
		},
	);
	const lookupOpensHere =
		lookup !== undefined &&
		current &&
		previewing &&
		platformRules.caseListDeviceLookup &&
		(step === "browse" || step === "results");
	const lookupSetupKey =
		lookupOpensHere && lookupFrame && lookupRun && identity
			? JSON.stringify([
					lookupRun,
					lookupFrame,
					lookupVisit,
					step,
					submittedSearchOf(searchState)?.submission,
					retryLookupSetup,
				])
			: undefined;
	const [lookupSetup, setLookupSetup] = useState<
		| { key: string; launch: AndroidCompanionLaunch }
		| { key: string; error: true }
	>();
	const activeLookupSetup =
		lookupSetup?.key === lookupSetupKey ? lookupSetup : undefined;
	useEffect(() => {
		if (lookupSetupKey === undefined || activeLookupSetup || lookupWaiting)
			return;
		const controller = new AbortController();
		void prepareLookup(controller.signal).then(
			(launch) => {
				if (!controller.signal.aborted)
					setLookupSetup({ key: lookupSetupKey, launch });
			},
			() => {
				if (!controller.signal.aborted)
					setLookupSetup({ key: lookupSetupKey, error: true });
			},
		);
		return () => controller.abort();
	}, [lookupSetupKey, activeLookupSetup, lookupWaiting]);

	const requestLookup = async () => {
		if (
			!lookup ||
			!moduleUuid ||
			!lookupFrame ||
			!lookupRun ||
			!activeLookupSetup ||
			!("launch" in activeLookupSetup) ||
			handoff.pending
		)
			return;
		await handoff.start(
			moduleUuid,
			activeLookupSetup.launch,
			async (result, signal, receipt) => {
				if (result.kind === "unavailable") {
					if (result.reason === "cancelled") return;
					throw new Error(
						result.reason === "not-installed"
							? "The lookup app is not installed on this Android device."
							: "The lookup app did not return a result Preview could use.",
					);
				}
				if (result.kind !== "case-list") return;
				const projected = androidListLookupResult(
					{ ...result, extras: new Map(result.extras) },
					lookup.responses,
				);
				if (signal.aborted || projected.kind === "unchanged") return;
				if (projected.kind === "text") {
					setLookupUsesText({ frame: lookupFrame, run: lookupRun });
					setFilterBox({ text: projected.text, edited: true });
					choosePage(0);
					return;
				}
				setLookupUsesText(undefined);
				setLookupMatch({
					frame: lookupFrame,
					run: lookupRun,
					receipt,
					resultCount: projected.values.size,
					hasStrengths: projected.values.size > 0,
				});
				choosePage(0);
				return true; // Keep the verified receipt with the list's selection step.
			},
		);
	};
	const startAutomaticLookup = useEffectEvent(requestLookup);
	const automaticLookupKey =
		lookup?.automatic &&
		activeLookupSetup !== undefined &&
		"launch" in activeLookupSetup &&
		lookupFrame &&
		lookupRun &&
		identity &&
		current &&
		handoff.hosted &&
		(step === "browse" || step === "results")
			? JSON.stringify([lookupRun, lookupFrame, lookup.action, lookupVisit])
			: undefined;
	useEffect(() => {
		if (
			!automaticLookupKey ||
			lastAutomaticLookup.current === automaticLookupKey
		)
			return;
		lastAutomaticLookup.current = automaticLookupKey;
		void startAutomaticLookup();
	}, [automaticLookupKey]);
	// What this worker's device holds is derived from their assignment and the
	// place tree, and neither is an argument to the read. Sign both into the
	// request so an assignment edit or a place move re-asks instead of serving
	// the previous worker's rows.
	const restoreScopeKey = useRestoreScopeKey(previewPersonaUuid);
	/* A claim is a case row the store holds, so the restore scope follows
	 * what the worker owns and a claim never retires the choice that made
	 * it: the device's next read holds the claimed case. */
	const standingSearch = submittedSearchOf(searchState);
	const standingSubmission = standingSearch?.submission ?? "";
	const selectionScopeKey = `${standingSubmission}\u0000${stateScopeKey}\u0000${restoreScopeKey}\u0000${previewSessionId}`;
	const openedSearchResult = usePreviewSearchResultDetail(previewSessionId);
	const openEntryResult =
		openCase?.resultDetail?.scope === selectionScopeKey ? openCase : undefined;
	const detailCaseId = routeCaseId ?? openEntryResult?.row.case_id;
	const detailOpening =
		routeCaseId === undefined
			? openEntryResult?.resultDetail
			: openedSearchResult?.moduleUuid === moduleUuid &&
					openedSearchResult?.caseId === routeCaseId
				? openedSearchResult
				: undefined;
	const [multiSelectionState, setMultiSelectionState] = useState<{
		readonly scopeKey: string;
		readonly choices: readonly PreviewCaseChoice[];
	}>({ scopeKey: selectionScopeKey, choices: [] });
	const selectedChoices =
		multiSelectionState.scopeKey === selectionScopeKey
			? multiSelectionState.choices
			: [];
	const selectedCaseIds = useMemo(
		() => new Set(selectedChoices.map((choice) => choice.caseId)),
		[selectedChoices],
	);
	const [selectionAnnouncement, setSelectionAnnouncement] = useState<{
		message: RuntimeMessage;
		values?: Readonly<Record<string, string | number>>;
	}>();
	const announce = (
		message: RuntimeMessage,
		values?: Readonly<Record<string, string | number>>,
	) => setSelectionAnnouncement({ message, values });
	const announceSelectionBlocker = (count: number, maximum: number) =>
		announce(
			count === 0
				? "chooseAtLeastOne"
				: count - maximum === 1
					? "chooseFewerOne"
					: "chooseFewerMany",
			{ count: count - maximum },
		);
	const [reviewSelection, setReviewSelection] = useState(false);
	const [validatingSelection, setValidatingSelection] = useState(false);
	const selectionRevisionRef = useRef(0);
	const selectionScopeRef = useRef(selectionScopeKey);
	if (selectionScopeRef.current !== selectionScopeKey) {
		selectionScopeRef.current = selectionScopeKey;
		selectionRevisionRef.current += 1;
	}
	const multipleSelection = config?.selection;
	const automaticSelection =
		previewing &&
		canContinue &&
		entryStep === undefined &&
		multipleSelection?.autoSelect === true;
	const selectionMaximum = multipleSelection?.maximum ?? 1;
	const usesStoredSelection =
		selectionMaximum > STANDARD_CASE_SELECTION_MAXIMUM;
	const readsLegacyAutomaticSelection =
		automaticSelection && !usesStoredSelection;
	const manualMultipleSelection =
		multipleSelection !== undefined && !automaticSelection;
	/* A collaborator can replace the live case-list configuration while an
	 * authoritative selection read is in flight. Keep both the configuration
	 * identity and its projected limit in the attempt identity: neither the old
	 * query nor an old closure may authorize navigation for the new document. */
	const selectionConfiguration = useMemo(
		() => ({ config, maximum: selectionMaximum, selectionJournal }),
		[config, selectionMaximum, selectionJournal],
	);
	const selectionConfigurationRef = useRef(selectionConfiguration);
	const storedManualSelection = useRef<
		| {
				scopeKey: string;
				configuration: typeof selectionConfiguration;
				handle: NonNullable<Awaited<ReturnType<typeof openWorkerSelection>>>;
		  }
		| undefined
	>(undefined);
	const selectionValidationTokenRef = useRef<
		| {
				scopeKey: string;
				revision: number;
				configuration: typeof selectionConfiguration;
		  }
		| undefined
	>(undefined);
	if (selectionConfigurationRef.current !== selectionConfiguration) {
		/* Publish the new configuration during render, before a response can race
		 * the effect that releases the frozen UI. Keep the old token until either
		 * that committed effect or the request's `finally` retires it: an abandoned
		 * concurrent render must not strand `validatingSelection` without an owner.
		 * The comparison is identity-based because every committed case-list edit
		 * replaces its configuration object. */
		selectionConfigurationRef.current = selectionConfiguration;
	}
	const setSelectedChoices = useCallback(
		(next: readonly PreviewCaseChoice[]) => {
			selectionRevisionRef.current += 1;
			setMultiSelectionState({ scopeKey: selectionScopeKey, choices: next });
		},
		[selectionScopeKey],
	);
	useEffect(() => {
		if (
			!taskContinuation ||
			!moduleUuid ||
			!taskContinuation.selectingModuleUuids.includes(moduleUuid)
		)
			return;
		setOpenCase(null);
		storedManualSelection.current = undefined;
		setSelectedChoices([]);
	}, [taskContinuation, moduleUuid, setSelectedChoices]);
	useEffect(() => {
		/* A module, Project, or worker change retires the old validation attempt
		 * immediately. Its response may still settle, but it no longer owns either
		 * this screen's frozen state or its navigation. */
		selectionScopeRef.current = selectionScopeKey;
		selectionValidationTokenRef.current = undefined;
		setValidatingSelection(false);
		return () => {
			selectionValidationTokenRef.current = undefined;
		};
	}, [selectionScopeKey]);
	useEffect(() => {
		const activeToken = selectionValidationTokenRef.current;
		if (activeToken?.configuration === selectionConfiguration) return;
		/* The live ref retires stale navigation synchronously during render. This
		 * committed effect independently owns UI cleanup, so a StrictMode restart
		 * cannot consume a one-render change flag and leave the controls frozen. */
		selectionValidationTokenRef.current = undefined;
		setValidatingSelection(false);
	}, [selectionConfiguration]);
	useEffect(() => {
		if (previewing) return;
		storedManualSelection.current = undefined;
		selectionRevisionRef.current += 1;
		setMultiSelectionState({ scopeKey: selectionScopeKey, choices: [] });
		setSelectionAnnouncement(undefined);
		setReviewSelection(false);
	}, [previewing, selectionScopeKey]);
	/* Results and the Details opened from them are HQ's results rows; a
	 * browse list is the device's own cases. */
	const columnDisplayContext = useColumnDisplayContext(
		config,
		mod?.caseType,
		caseType?.properties ?? NO_CASE_PROPERTIES,
		{
			doc: menuSource.doc,
			moduleUuid,
			reading: readsSearchResults ? "results" : "casedb",
			searchOutput: claimsAtResult,
		},
	);
	/* Results rows and tiles, and the Quick Filter that matches what they
	 * say, read a link column as the platform's list draws it; the case
	 * detail keeps the link on both. */
	const detailDisplayContext = useMemo(
		() => ({ ...columnDisplayContext, ...columnDisplayContext.detailWording }),
		[columnDisplayContext],
	);

	/* A claim writes the worker's claim rows, then the device is read again
	 * as a restore after a claim would be (Android syncs after every claim).
	 * Until the device holds the claim's cases, a condition that reads them
	 * waits (`deviceCasesHoldingClaims`). */
	/* Where the worker is as a choice is made: the history entry on show
	 * and the Preview session. A choice that goes on after an await (a claim
	 * landing, the selected cases checked) goes on only where the worker
	 * still is, so a crumb, Back or Forward, leaving Preview or another
	 * worker meanwhile drops it rather than open the menu or the form from
	 * wherever the worker went. This screen stays mounted under `Activity`,
	 * so its closures outlive the screen being on show. */
	const choiceStep = (): PreviewChoiceStep => ({
		move: readBuilderHistoryMove(),
		session: sessionApi.getState().previewSessionId,
	});
	const choiceStands = (step: PreviewChoiceStep) => {
		const now = choiceStep();
		return now.move === step.move && now.session === step.session;
	};
	/* Post the claim for these ids; a claim with nothing to claim posts
	 * nothing. Resolves false when the claim did not land, with the reason
	 * shown, so the caller stays where it is, or when the worker has left
	 * the step the choice was made on (`step`) meanwhile. */
	const choiceOf = (row: FormMenuCase): PreviewCaseChoice => ({
		...previewCaseChoiceOf(row),
		...(lookupMatchesHere &&
			moduleUuid && {
				androidLookup: {
					moduleUuid,
					receipt: lookupMatchesHere.receipt,
					command,
				},
				androidLookupCount: lookupMatchesHere.resultCount,
			}),
		...(row.searchSource
			? { searchSource: row.searchSource }
			: moduleUuid &&
				row.heldOnDevice !== undefined &&
				activeSearchInputValues !== undefined && {
					searchSource: {
						moduleUuid,
						...(submittedSearchOf(searchState)?.automatic === true && {
							defaultSearch: true,
						}),
						answers: [...activeSearchInputValues].map(([name, value]) => ({
							name,
							value,
						})),
					},
				}),
	});
	const postClaim = async (
		caseIds: readonly string[],
		step: PreviewChoiceStep = choiceStep(),
		choices: readonly PreviewCaseChoice[] = [],
		selection?: PreviewSearchClaimHandle,
	): Promise<boolean> => {
		if (caseIds.length === 0 && selection === undefined)
			return choiceStands(step);
		const outcome = await claimSearchedCases(caseIds, choices, selection);
		/* A claim whose screen is gone (another app, scope or worker), or
		 * whose choice the worker has left, answers no one: nothing to say. */
		if (outcome.kind === "superseded" || !choiceStands(step)) return false;
		if (outcome.kind === "claimed" || outcome.kind === "claimed-selection")
			return true;
		showToast(
			"error",
			"message" in outcome
				? outcome.message
				: "Couldn't open this case. Try again in a moment.",
		);
		return false;
	};
	const claimChoices = (
		choices: readonly PreviewCaseChoice[],
		step?: PreviewChoiceStep,
		selection?: PreviewSearchClaimHandle,
	) => postClaim(claimableCaseIds(choices), step, choices, selection);
	const selectionClaim = (
		selection: SealedPreviewSelection | undefined,
		choices: readonly PreviewCaseChoice[],
	): PreviewSearchClaimHandle | undefined => {
		const source = choices[0]?.searchSource;
		if (selection === undefined || source === undefined) return;
		return {
			id: selection.id,
			revision: selection.revision,
			previewRun: previewSessionId,
			source: { ...source, answers: [...source.answers] },
		};
	};
	/* The cases choosing this row claims at the result: none in a module
	 * whose claim waits for the form. */
	const claimedAtResult = (row: CaseRowWithCalculated) =>
		claimsAtResult ? claimableCaseIds([choiceOf(row)]) : NO_CLAIMED_CASES;
	/* What the device works out for the submitted search's `_xpath_query`
	 * before HQ reads it, once, as it sends the search; the server folds the
	 * rows with it. A search-first module's search has it worked out and
	 * kept on the session (`SearchDeviceValuesRecorder.tsx`), so its forms
	 * read the same value and returning to Results does not work it out
	 * again; a search action works it out here, per Search press. Results
	 * wait for it. */
	const ownSubmissionKey = useSubmissionKey(activeSearchInputValues);
	const searchAttempt = formsReadSearch
		? searchAttemptOf(searchState)
		: undefined;
	const deviceValues = useSubmittedSearchDeviceValues({
		doc: menuSource.doc,
		moduleUuid,
		liveAction: !formsReadSearch,
		submission:
			fixedResultCaseIds !== undefined || activeSearchInputValues === undefined
				? undefined
				: {
						key:
							searchAttempt === undefined
								? (ownSubmissionKey ?? "")
								: searchAttempt.submission,
						answers: activeSearchInputValues,
						openingSearch: submittedSearchOf(searchState)?.automatic,
					},
		...(searchAttempt?.deviceValues === undefined
			? {}
			: {
					kept: {
						key: searchAttempt.submission,
						values: searchAttempt.deviceValues,
					},
				}),
		sessionData: stepSession.data,
		/* A module's search has them worked out on the session from its
		 * Search press (`SearchDeviceValuesRecorder.tsx`), so leaving
		 * Results before they are in loses nothing; the screen waits. */
		waitsForRecord: searchAttempt !== undefined,
	});
	const csqlRuntime =
		deviceValues.kind === "ready" ? deviceValues.value : undefined;
	/* Back can rebuild a list before its Search prompts open. Keep the
	 * worker's own cases and their actions off that Search while it restores. */
	const readsList = caseListReadsResults(step, {
		hasSubmitted: searchRun.hasSubmitted,
		readsRegisteredCase: fixedResultCaseIds !== undefined,
		standingSearch: standingSearch !== undefined,
		searchRelevant,
	});
	/* MenuSessionFactory.rebuildSessionFromFrame checks the case against
	 * the references. If it stops here, EntityScreen.initListSubScreen
	 * leaves the list empty. A filter or sort requests the full list.
	 * Search and selection of a single match still run on arrival. */
	const frameBrowse =
		frameMove !== undefined &&
		step === "browse" &&
		readsList &&
		!readsSearchResults &&
		accessPhase === "authorized";
	// Web Apps' changeLang requests the same screen in the new language.
	// Changing back must not restore the initial empty list.
	const changedLanguage = frameBrowse && frame?.language !== language.language;
	useEffect(() => {
		if (current && changedLanguage) requestFrameList();
	}, [current, changedLanguage, requestFrameList]);
	const unqueried = frameBrowse && !changedLanguage && !frame?.requested;
	const frameAutoSelect =
		unqueried && (entryStep?.autoSelectSingle ?? mod?.autoSelectSingle);
	const waitsForFilter = unqueried && !frameAutoSelect;
	const {
		state: listState,
		fetching,
		queryConstraintSource,
		reload: reloadCases,
	} = useCases({
		appId,
		...(lookupMatchesHere && {
			androidLookupReceipt: lookupMatchesHere.receipt,
			androidLookupDisplay: activeLookup ? "matches" : "all",
			androidLookupCommand: command,
			androidLookupOpening: entryStep?.opening,
			androidLookupSelectedCases: stepSession.selectedCases,
			androidPriorLookupReceipts: priorLookupReceipts,
			androidLookupProfile: language.profileUuid,
			previewRun: previewSessionId,
		}),
		/* No results query runs where the list does not exist yet: on the
		 * Search step until the worker's search completes, while the step
		 * waits for the Search action's condition, on Results before the
		 * menu's default search has run (`caseListReadsResults`), nor before
		 * the device has worked out what the search sends. */
		caseType:
			!readsList ||
			waitsForFilter ||
			deviceValues.kind === "pending" ||
			deviceValues.kind === "lookup-failed" ||
			deviceValues.kind === "unavailable"
				? undefined
				: caseType?.name,
		...(fixedResultCaseIds === undefined
			? {}
			: { caseIds: fixedResultCaseIds }),
		caseListConfig: readConfig,
		blueprint: readDoc,
		...(moduleUuid === undefined ? {} : { moduleUuid }),
		language: language.language,
		/* The registered case is the whole population (the wire's frame keys
		 * the search to its id), so the answers no longer narrow it. */
		inputValues:
			fixedResultCaseIds === undefined ? activeSearchInputValues : undefined,
		excludedOwnerIdsExpression,
		// The live case-type catalog: the schema slice the SQL compiler
		// casts the config's predicate/sort/calc against. Sent with the
		// config so a property rename/retype reaches both together, and a
		// fresh `caseTypes` reference re-fires the load on a schema edit.
		caseTypes,
		parentCase: parentCaseConstraint,
		page:
			readsLegacyAutomaticSelection || filtersCompleteLookupList
				? undefined
				: casePage,
		...(readsLegacyAutomaticSelection && { automaticSelection: true as const }),
		/* What the worker owns is the list's identity; a claim re-reads the
		 * list through the case data revision and keeps the settled rows on
		 * screen. */
		requestScopeKey: frameBrowse
			? `${selectionScopeKey}\u0000${frameMove}\u0000${unqueried}`
			: selectionScopeKey,
		search: readsSearchResults,
		searchSubmission:
			searchAttempt?.submission ??
			(hasSearchResultDetail &&
			readsSearchResults &&
			fixedResultCaseIds === undefined
				? standingSubmission || undefined
				: undefined),
		...(hasSearchResultDetail &&
			readsSearchResults &&
			fixedResultCaseIds === undefined && { previewRun: previewSessionId }),
		retainSearchResult:
			searchAttempt?.kind === "running" ||
			(hasSearchResultDetail &&
				readsSearchResults &&
				fixedResultCaseIds === undefined &&
				standingSubmission !== ""),
		/* The menu's default search sends no prompt's answer (Formplayer's
		 * `doQuery` with `isDefaultSearch`), so a starting value narrows only
		 * where a row or a hidden value reads it. */
		defaultSearch:
			activeSearchInputValues !== undefined &&
			submittedSearchOf(searchState)?.automatic === true,
		...(csqlRuntime !== undefined && { csqlRuntime }),
		chosenCaseIds: stepSession.chosenCaseIds,
		sortChoice,
	});
	const soleCase =
		listState.kind === "rows" &&
		listState.totalCount === 1 &&
		listState.rows.length === 1
			? listState.rows[0]
			: undefined;
	// An automatic choice may use a single reference. None of the rows
	// should appear on screen, even briefly before the choice takes effect.
	const heldFrame =
		waitsForFilter ||
		(unqueried && (listState.kind === "empty" || listState.kind === "rows"));
	const emptyFrame = heldFrame && !soleCase;
	const state = heldFrame ? { kind: "idle" as const } : listState;
	const launchListEntry = useEntryPointLaunch();
	const iconLaunchPending = useRef(false);
	const [launchingIcon, setLaunchingIcon] = useState(false);
	const [iconHiddenRows, setIconHiddenRows] = useState<{
		readonly scope: string;
		readonly ids: ReadonlySet<string>;
	}>();
	const resultsDisplayContext = useMemo<ColumnDisplayContext>(
		() => ({
			...columnDisplayContext,
			linkColumnInList: platformRules.linkColumnInList,
			...(platformRules.caseListIconActions &&
				entryStep === undefined && {
					listIconAction: {
						disabled: !canEdit || !current || launchingIcon,
						run(column, id) {
							const endpoint = column.entryPointUuid;
							if (
								!canEdit ||
								!current ||
								iconLaunchPending.current ||
								!endpoint ||
								!moduleUuid
							)
								return;
							const target = listIconSelectionModule(
								menuSource.doc,
								moduleUuid,
								column,
							);
							if (!target) {
								showToast("error", "This icon's form is unavailable.");
								return;
							}
							iconLaunchPending.current = true;
							setLaunchingIcon(true);
							void (async () => {
								try {
									const result = await launchListEntry(
										endpoint,
										[{ moduleUuid: target, caseIds: [id] }],
										previewPersonaUuid,
										undefined,
										{ moduleUuid, columnUuid: column.uuid },
									);
									if (result.kind === "refused")
										showToast("error", result.message);
									if (result.kind === "list-icon-stopped") {
										setIconHiddenRows((previous) => ({
											scope: selectionScopeKey,
											ids: new Set([
												...(previous?.scope === selectionScopeKey
													? previous.ids
													: []),
												result.caseId,
											]),
										}));
										await reloadCases();
									}
								} catch {
									showToast(
										"error",
										"The action couldn't open. You can try the icon again.",
									);
								} finally {
									iconLaunchPending.current = false;
									setLaunchingIcon(false);
								}
							})();
						},
					},
				}),
		}),
		[
			columnDisplayContext,
			platformRules.linkColumnInList,
			platformRules.caseListIconActions,
			canEdit,
			entryStep,
			current,
			launchingIcon,
			launchListEntry,
			menuSource.doc,
			moduleUuid,
			previewPersonaUuid,
			reloadCases,
			selectionScopeKey,
		],
	);
	/* A phone stays on the search screen after a search that found nothing,
	 * with a toast (`QueryRequestActivity.java::processSuccess`). */
	useEffect(() => {
		if (
			platformRules.zeroSearchResults !== "stay-on-search" ||
			!searchRun.hasSubmitted ||
			state.kind !== "empty" ||
			emptySubmission === searchRun.submitted
		)
			return;
		setEmptySubmission(searchRun.submitted);
		showToast("info", message("noSearchMatches"));
	}, [
		emptySubmission,
		message,
		platformRules.zeroSearchResults,
		searchRun.hasSubmitted,
		searchRun.submitted,
		state.kind,
	]);
	/* Results that show a column reading `here()` watch the viewer's
	 * position while they are on screen (`useViewerPositionWatch`). */
	const locationOrder = useCaseListOrderPlan(
		moduleUuid,
		canonicalConfig?.tile?.namedSlots ? canonicalConfig : undefined,
		claimsAtResult ? "search" : "case",
	);
	const resultsReadHere =
		step !== "search" &&
		step !== "waiting" &&
		columnsReadHere(canonicalConfig, "list", locationOrder);
	const viewerPosition = useViewerPositionWatch(resultsReadHere);
	/* Settle the module's search once the query the worker's Search fired has
	 * come back. `awaitingSearchFetchRef` is what makes "come back" exact: the
	 * submit commits before the query effect fires, so the first render after
	 * it still shows the previous settled result with `fetching` false, and
	 * settling there would grade the old answer. The search is running until
	 * a fetch has been seen to start and then end. */
	useEffect(() => {
		if (moduleUuid === undefined || searchState?.kind !== "running") return;
		if (fetching) {
			if (awaitingSearchFetchRef.current) sawSearchFetchRef.current = true;
			return;
		}
		if (!sawSearchFetchRef.current) return;
		const outcome = searchOutcomeFromLoad(state);
		if (outcome === undefined) return;
		awaitingSearchFetchRef.current = false;
		sawSearchFetchRef.current = false;
		setPreviewSearchState(
			moduleUuid,
			settleSearch(searchState, searchState.attempt, outcome),
		);
	}, [moduleUuid, fetching, state, searchState, setPreviewSearchState]);
	/* The Results query can be empty because there is no reachable data OR
	 * because the authored/search conditions exclude an existing population.
	 * Keep those states distinct: only the first should invite an author to
	 * create cases. The count bypasses every module-level condition but retains
	 * the selected-parent population scope, so another parent's children cannot
	 * make this list blame Cases available. */
	const authoredMatchingCount =
		state.kind === "empty" ? state.authoredMatchingCount : undefined;
	/* Cases the same query matches that this worker's device would not hold.
	 * Present only while previewing as a persona whose restore actually left
	 * something out, so the note appears exactly when there is something to
	 * say. */
	const outsideRestoreCount =
		state.kind === "rows" || state.kind === "empty"
			? state.outsideRestoreCount
			: undefined;
	const personas = usePersonas();
	/* A discriminant, not a name: previewing as yourself reads in the second
	 * person and previewing as a persona in the third, so one interpolated
	 * string cannot serve both. */
	const previewWorker = useMemo<PreviewWorkerLabel>(() => {
		if (previewPersonaUuid === undefined) return { kind: "me" };
		// A selected persona whose record is momentarily absent is still not
		// you: falling back to the second person would tell an author their
		// OWN device is missing cases that a worker's device is missing.
		const name = personas.find(
			(persona) => persona.uuid === previewPersonaUuid,
		)?.name;
		return { kind: "persona", name: name ?? "this worker" };
	}, [personas, previewPersonaUuid]);
	/* On a search-first module every result is the outcome of a search the
	 * worker ran, so an all-blank search that finds nothing reads as that
	 * search's empty answer, not as an invitation to add case data. */
	const resultsContext = resultsConstraintContext(step, queryConstraintSource);
	const workerSearchProvesUnderlyingRows =
		resultsContext === "worker-search" &&
		authoredMatchingCount !== undefined &&
		authoredMatchingCount > 0;
	const needsUnfilteredCount =
		state.kind === "empty" &&
		resultsContext !== "unconstrained" &&
		!workerSearchProvesUnderlyingRows;
	const { state: unfilteredCountState, reload: reloadUnfilteredCount } =
		useCaseCount({
			appId: needsUnfilteredCount ? appId : undefined,
			caseType: needsUnfilteredCount ? caseType?.name : undefined,
			parentCase: parentCaseConstraint,
		});
	/* A record deep link must not depend on the row surviving the authored
	 * Results filter or current 50-row page. Load it directly by identity while
	 * sending the same display config/catalog solely for calculated projection;
	 * when the list query also contains the row, prefer that existing projection. */
	const { state: routeCaseState, reload: reloadRouteCase } = useCaseData({
		language: language.language,
		appId,
		caseType: caseType?.name,
		caseId: detailCaseId,
		parentCase: parentCaseConstraint,
		ancestorDepth: 0,
		moduleUuid,
		caseListConfig: readConfig,
		blueprint: readDoc,
		caseTypes,
		// A canonical Details URL loads its case by identity rather than off
		// the page, so this is the one read that could otherwise open a case
		// the worker's device does not hold.
		deviceScoped: true,
		scopeKey: restoreScopeKey,
		search: readsSearchResults,
		positionScreen: "detail",
		...(detailOpening !== undefined && {
			resultDetail: { ...detailOpening, previewRun: previewSessionId },
		}),
		searchAnswers: detailAnswers,
	});
	const retryCasesWithFocus = useCallback(async () => {
		const pending = reloadCases();
		focusNextFrame(() => resultsTitleRef.current);
		await pending;
		focusNextFrame(() => resultsTitleRef.current);
	}, [focusNextFrame, reloadCases]);
	const retryDeviceCases =
		deviceValues.kind === "unavailable"
			? deviceValues.retry
			: actionWaitsForCases && deviceCaseLoad.status === "error"
				? deviceCaseLoad.retry
				: undefined;
	const retryDeviceCasesWithFocus = useCallback(async () => {
		const pending = retryDeviceCases?.();
		focusNextFrame(() => resultsTitleRef.current);
		await pending;
		focusNextFrame(() => resultsTitleRef.current);
	}, [focusNextFrame, retryDeviceCases]);
	const retryCountWithFocus = useCallback(async () => {
		const pending = reloadUnfilteredCount();
		focusNextFrame(() => resultsTitleRef.current);
		await pending;
		focusNextFrame(() => resultsTitleRef.current);
	}, [focusNextFrame, reloadUnfilteredCount]);
	const retryRouteCaseWithFocus = useCallback(
		async (trigger?: HTMLButtonElement) => {
			const pending = reloadRouteCase();
			await pending;
			focusNextFrame(
				() =>
					detailBackRef.current ??
					routeFallbackElementRef.current?.querySelector<HTMLButtonElement>(
						"[data-case-list-empty-action]",
					) ??
					(trigger?.isConnected ? trigger : routeBackRef.current),
			);
		},
		[focusNextFrame, reloadRouteCase],
	);

	/* Clear what the worker typed into the authored Search fields. The list's
	 * quick filter owns its own adjacent clear button; coupling the two produced
	 * two distant-looking ways to clear one filter and made the surfaces feel
	 * interchangeable when they are not. */
	const clearSearch = () => {
		resetSearch();
		const alsoSearch = searchAfterClear(
			searchConfig?.searchOnClear === true && !automaticSelection,
			platformRules,
			withNavigationWidth(device).windowWidth,
		);
		if (clearFormRef.current) clearFormRef.current.clear(alsoSearch);
		else if (alsoSearch && !hasSearchInputs)
			submitSearch(EMPTY_SEARCH_INPUT_VALUES);
		focusFirstSearchControl();
	};

	// Results and Details are independent compositions: each reads its OWN
	// sequence, so rearranging one running-app screen cannot silently
	// rearrange the other.
	const listOrderedColumns =
		config === undefined
			? []
			: orderedColumns(config, "list").map((column) =>
					projectWorkerColumn(column, claimsAtResult, false, localizedValues),
				);
	const shownColumns = listOrderedColumns.filter(
		(col) => col.visibleInList ?? true,
	);
	const visibleColumns = shownColumns.filter(ordinaryCaseResultCell);
	/* The quick filter matches what a device's search matches: every field's
	 * text, the hidden fields and the order plan's carriers included, an
	 * image map's field by the path a device holds for its image. */
	const orderConfig = useMemo(() => {
		if (!config?.calculatedSorts) return config;
		return {
			...config,
			calculatedSorts: config.calculatedSorts.map((rule) => {
				const value = localizedValues.get(
					calculatedSortWordingId(rule.uuid, claimsAtResult),
				);
				return typeof value === "string" ? { ...rule, label: value } : rule;
			}),
		};
	}, [claimsAtResult, config, localizedValues]);
	const orderPlan = useCaseListOrderPlan(
		moduleUuid,
		orderConfig,
		claimsAtResult ? "search" : "case",
	);
	/* The list's Sort by, as the platform Preview plays lists it, over the
	 * plan in the language Preview shows. */
	const sortOptions = useMemo(
		() =>
			orderPlan === undefined || config === undefined
				? []
				: caseListSortOptions({
						plan: orderPlan,
						columns: config.columns,
						rules: platformRules.sortMenu,
						tiled: config.tile !== undefined,
						choice: sortChoice,
					}),
		[config, orderPlan, platformRules.sortMenu, sortChoice],
	);
	const pickSort = useCallback(
		(column: string) => {
			if (orderPlan === undefined || config === undefined) return;
			requestFrameList();
			chooseSort(
				pickCaseListSort(
					sortChoice,
					column,
					orderPlan,
					config.columns,
					platformRules.sortMenu,
				),
			);
		},
		[
			chooseSort,
			config,
			orderPlan,
			platformRules.sortMenu,
			requestFrameList,
			sortChoice,
		],
	);
	const imageReference = useImageReference(menuSource.doc, visibleColumns);
	/* A tile carries the columns the short detail emits: the visible ones
	 * PLUS any hidden column that still orders the list. The hidden one holds
	 * NO square (the wire gives it no `<style>`, so the device draws an empty
	 * zero-size item); it is carried only so ordering keeps working, which is
	 * why the set is derived here rather than from `visibleColumns`. */
	const tileColumns = tileResultsColumns(listOrderedColumns, config?.tile);
	const tileProjection = projectTileGrid(tileColumns.map((c) => c.column));
	/* Presence of the layout is the switch; an unplaced tile has no geometry
	 * to draw, so Results keeps the row layout rather than rendering an empty
	 * grid. The commit gate places every emitted column, so this only guards
	 * a config whose columns are all gone. */
	const tileActive =
		config?.tile !== undefined && tileProjection.cells.length > 0;
	/* Grouping is a slot inside the tile layout, so a grouped list is always a
	 * tile list. The split is derived once here — the same geometry, cut into
	 * the header a group draws once and the body every member repeats. */
	const tileGrouping = config?.tile?.grouping;
	const drawsGroupedCards =
		tileGrouping !== undefined && tileGrouping.headerRows >= 0;
	const resultsTileLayout: ResultsTileLayout | undefined = !tileActive
		? undefined
		: {
				projection: tileProjection,
				columns: tileColumns,
				...(drawsGroupedCards && {
					grouped: splitTileGridByGroupHeader(
						tileProjection,
						tileGrouping.headerRows,
						platformRules,
					),
				}),
			};
	const detailColumns = (
		config === undefined ? [] : orderedColumns(config, "detail")
	)
		.filter((col) => col.visibleInDetail !== false)
		.map((column) =>
			projectWorkerColumn(column, claimsAtResult, true, localizedValues),
		);
	/* Clear lives with the search, where you would reach to start over, and
	 * shows only where the platform's Search screen has one and there is
	 * something to clear (`searchStanding.ts::previewSearchClearOffered`). */
	const clearOffered =
		searchRun.pending !== true &&
		previewSearchClearOffered({
			platformClears: platformRules.searchClear,
			searched: searchRun.queryActive,
			typed: searchRun.draftActive,
		});
	const loadedRows = state.kind === "rows" ? state.rows : [];
	const totalMatchingCases =
		state.kind === "rows" ? (state.totalCount ?? loadedRows.length) : 0;
	/* Present exactly when the case list groups its tile. `loadedRows` is
	 * still the flat page in clustered order, so everything that reads rows
	 * keeps working; this is the clustering on top of it. */
	const groupedResult = state.kind === "rows" ? state.grouped : undefined;
	/* A grouped list PAGES BY GROUP, so the pager's unit changes with it —
	 * `EntityListResponse::getEntitiesForCurrentPage` counts group
	 * boundaries, not rows. The window therefore comes off the grouped slot,
	 * whose numbers count groups, while `totalMatchingCases` keeps counting
	 * cases. A grouped page is unbounded in rows by construction: N groups
	 * arrive with however many cases they hold. */
	const serverPageOffset =
		groupedResult?.pageOffset ??
		(state.kind === "rows"
			? (state.pageOffset ?? requestedPageIndex * CASE_LIST_PAGE_SIZE)
			: requestedPageIndex * CASE_LIST_PAGE_SIZE);
	const serverPageSize =
		groupedResult?.pageSize ??
		(state.kind === "rows" ? (state.pageSize ?? CASE_LIST_PAGE_SIZE) : 0);
	const serverPageIndex =
		serverPageSize > 0
			? Math.floor(serverPageOffset / serverPageSize)
			: requestedPageIndex;
	/** What the pager counts: groups when the list is grouped, cases when not. */
	const serverUnitTotal = groupedResult?.totalGroupCount ?? totalMatchingCases;
	const serverUnitCount = groupedResult?.groups.length ?? loadedRows.length;
	const routeCase = useMemo<CaseRowWithCalculated | null>(() => {
		if (!routeCaseId || routeCaseReplaced) return null;
		const projected = loadedRows.find((row) => row.case_id === routeCaseId);
		/* Results already came from the exact selected-parent population. The
		 * identity read below carries the same server-side case-index constraint,
		 * so neither path guesses membership from denormalized parent_case_id. */
		if (projected && detailOpening === undefined) return projected;
		if (routeCaseState.kind !== "row") return null;
		return routeCaseState.row;
	}, [
		routeCaseId,
		routeCaseReplaced,
		loadedRows,
		routeCaseState,
		detailOpening,
	]);

	/* The running app's row click: a configured detail opens the confirm
	 * step in place; no detail fields means the row proceeds straight on;
	 * a module with no case-loading form has nowhere to go (the list is
	 * informational). A list another menu asked for its parent case chooses
	 * for that menu's entry, whose parent datum names no details screen on a
	 * basic menu, so the row goes on at once on both platforms
	 * (`parentCaseSelection.ts::previewParentCaseListHasDetails`). */
	const parentListHasDetails =
		selectsForParentRequest && previewParentCaseRequest !== undefined
			? previewParentCaseListHasDetails(menuSource.doc, {
					selectorModuleUuid: previewParentCaseRequest.selectingModuleUuid,
					requestingModuleUuid:
						requestingModuleUuid ??
						previewParentCaseRequest.selectingModuleUuid,
					...(parentRequestFormUuid !== undefined && {
						formUuid: parentRequestFormUuid,
					}),
				})
			: undefined;
	const inlineDetails =
		moduleUuid &&
		resolveCaseFormContext(menuSource.doc.modules, moduleUuid)
			?.inlineModuleUuid;
	const entryChoice =
		entryStep &&
		entryChoiceBehavior(entryStep, standaloneSearch, detailColumns.length > 0);
	const rowAction = caseSelectionRowAction({
		hasDetails: entryChoice
			? entryChoice.confirms
			: !inlineDetails &&
				parentListHasDetails !== false &&
				detailColumns.length > 0,
		multiple: multipleSelection !== undefined,
		canContinue,
	});
	/* A case the list's address names follows the row's rule: on a parent's
	 * list whose datum names no details screen it goes on as the row does,
	 * once it has loaded, and never shows its details
	 * (`caseSelectionNavigation.ts::caseSelectionRouteCaseAction`). */
	const routeCaseAction = caseSelectionRouteCaseAction({
		rowAction,
		selectsForParentRequest: selectsForParentRequest || !!inlineDetails,
	});
	const routeCaseGoesOnRef = useRef<
		((row: CaseRowWithCalculated, automatic?: boolean) => void) | null
	>(null);
	const routeCaseWentOnRef = useRef<string | null>(null);
	const displayedOpenCase = routeCaseId
		? routeCaseAction === "detail"
			? routeCase
			: null
		: stateBelongsToModule && !routeDrivenExit
			? openCase?.resultDetail
				? openEntryResult && routeCaseState.kind === "row"
					? routeCaseState.row
					: null
				: (openCase?.row ?? null)
			: null;
	/* A restored case first owns a loading/error fallback pane. If its Back
	 * action had focus when the automatic case read succeeds, transfer that
	 * ownership to the equivalent Back action in Details instead of letting the
	 * unmounted fallback drop focus to the document body. */
	useEffect(() => {
		if (
			displayedOpenCase === null ||
			detailCaseId === undefined ||
			routeFallbackOwnedFocusRef.current !== detailCaseId
		) {
			return;
		}
		routeFallbackOwnedFocusRef.current = null;
		focusNextFrame(() => detailBackRef.current);
	}, [focusNextFrame, displayedOpenCase, detailCaseId]);
	/* The filter text the list held when it last opened a case's details,
	 * which a new list on Android shows again after a step back
	 * (`caseListReturn.ts`). */
	const detailsOpen = displayedOpenCase !== null;
	const [detailsWereOpen, setDetailsWereOpen] = useState(detailsOpen);
	if (detailsOpen !== detailsWereOpen) {
		setDetailsWereOpen(detailsOpen);
		if (detailsOpen) setTextAtDetails(filterText);
	}
	/* The case the menu holds, on the history entry choosing it opened and
	 * each time the worker steps back to that entry off a form chosen there. */
	const heldFormMenuCase = useMemo<FormMenuCase | null>(() => {
		const [held, ...more] = heldChoices ?? [];
		if (held === undefined || more.length > 0 || multipleSelection) return null;
		return {
			case_id: held.caseId,
			case_name: held.caseName ?? "",
			case_type: held.caseType,
			searchSource: held.searchSource,
			...(held.claimable === true && { heldOnDevice: false }),
		};
	}, [heldChoices, multipleSelection]);
	const displayedFormMenuCase = stateBelongsToModule ? heldFormMenuCase : null;
	/* The several-case form menu, held for the cases chosen together. */
	const multiFormMenuChoices: readonly PreviewCaseChoice[] | undefined =
		multipleSelection && heldChoices !== undefined && stateBelongsToModule
			? heldChoices
			: undefined;
	/* The held menu takes focus as it shows, as a menu reached by choosing a
	 * case does. It shows again each time the worker steps back to it. */
	const heldMenuShown = stateBelongsToModule && heldChoices !== undefined;
	/* A step back off the menu, by its Back, the strip's or the browser's,
	 * returns focus to the case it was opened for, while the list is the
	 * screen on show. */
	const listOnScreen = loc.kind === "cases" && loc.moduleUuid === moduleUuid;
	const heldMenuWasShownRef = useRef(heldMenuShown);
	useEffect(() => {
		const wasShown = heldMenuWasShownRef.current;
		heldMenuWasShownRef.current = heldMenuShown;
		if (heldMenuShown) focusNextFrame(() => formMenuBackRef.current);
		else if (wasShown && listOnScreen) restoreResultsFocus();
	}, [focusNextFrame, heldMenuShown, listOnScreen, restoreResultsFocus]);
	/** Choosing the cases opens the menu as a step of its own, an entry at
	 *  the list's URL after the list (`navigate.holdPreviewMenu`). A choice
	 *  made on a case's details replaces them: a device leaves the details
	 *  behind once the case is chosen, so a step back off the menu reaches
	 *  the list (`CommCareSession.stepBack`). */
	const holdFormMenu = (
		cases: readonly PreviewCaseChoice[],
		replaceList = false,
		recordSelection?: SealedPreviewSelection,
		recordSelectionCount?: number,
	) => {
		if (!moduleUuid) return;
		if (routeCaseId !== undefined) explicitRouteCloseRef.current = routeCaseId;
		setOpenCase(null);
		navigate.holdPreviewMenu(
			{
				moduleUuid,
				cases,
				...(recordSelection && { recordSelection, recordSelectionCount }),
			},
			{
				replace: replaceList || routeCaseId !== undefined,
				session: previewSessionId,
			},
		);
	};
	/* The cases this screen's session holds, in the order they were chosen:
	 * those chosen before this list, and the case its form menu holds. They
	 * pin the tile of the first whose list keeps its tile on screen, above
	 * the list, its search where the platform draws one there, a case's
	 * details and the form menu (`lib/preview/pinnedCaseTile.ts`). Where none
	 * does, Android's details draw the case they show, as one case the list
	 * chooses, wherever this list keeps its tile on screen. */
	const heldCases = useMemo(
		() =>
			moduleUuid === undefined
				? []
				: [
						...previewSelectionsBefore(
							menuSource,
							moduleUuid,
							menuCaseSelections,
						),
						...(heldChoices === undefined || !stateBelongsToModule
							? []
							: [{ moduleUuid, cases: heldChoices }]),
					],
		[
			heldChoices,
			menuCaseSelections,
			menuSource,
			moduleUuid,
			stateBelongsToModule,
		],
	);
	const pinnedTile = usePinnedCaseTile(
		heldCases,
		multiFormMenuChoices !== undefined || displayedFormMenuCase !== null
			? "menu"
			: displayedOpenCase !== null
				? "case-details"
				: step === "search" && routeCaseId === undefined
					? "search"
					: "case-list",
		moduleUuid === undefined ||
			displayedOpenCase === null ||
			multipleSelection !== undefined
			? undefined
			: {
					moduleUuid,
					caseId: displayedOpenCase.case_id,
					/* A search action's results choose for its remote request's
					 * datum and a parent request for the asking list's, neither
					 * of which names this list's persistent detail. */
					datum: selectsForParentRequest
						? "parent"
						: claimsAtResult
							? "search-results"
							: "list",
				},
	);
	/* Mirror the URL-backed or local selection into session so the sibling
	 * breadcrumb names the same record the screen is actually showing. */
	const selectedCase = stateBelongsToModule
		? (displayedFormMenuCase ?? displayedOpenCase)
		: null;
	useEffect(() => {
		setPreviewSelectedCase(
			selectedCase
				? {
						caseId: selectedCase.case_id,
						caseName: selectedCase.case_name,
					}
				: undefined,
		);
	}, [selectedCase, setPreviewSelectedCase]);
	/* The one filter site. A grouped page is filtered as the list's own run of
	 * rows (`groupedPageRows`) and its cards are made from the matches
	 * (`tileGroupCards`), as Formplayer filters, sorts and then groups
	 * (`EntityScreenHelper.java::initEntities`): the groups stand in the order
	 * of each one's first match, and a card's heading and its one choice are
	 * that match. With no text the cards are the store's own groups. Fuzzy
	 * matching follows the reached project space's `cc-fuzzy-search-enabled`;
	 * with no facts it is off, which is Nova's own value. */
	const fuzzyListSearch = useDeploymentTargetFacts()?.fuzzyListSearch ?? false;
	const groupedRows = useMemo(
		() =>
			groupedResult === undefined ? undefined : groupedPageRows(groupedResult),
		[groupedResult],
	);
	const matchedRows = useMemo(() => {
		const allRows = groupedRows?.rows ?? loadedRows;
		// Web Apps refreshes the current list after a stopped icon action and
		// suppresses the rejected row during that visit.
		const rows =
			iconHiddenRows?.scope === selectionScopeKey
				? allRows.filter((row) => !iconHiddenRows.ids.has(row.case_id))
				: allRows;
		if (activeLookup) return rows;
		return rowsMatchingFilterText(
			visibleColumns,
			rows,
			filterText,
			resultsDisplayContext,
			orderPlan,
			{
				fuzzy: fuzzyListSearch,
				rules: platformRules.listFilter,
				edited: filterBox.edited,
				imageReference,
				sortChoice,
			},
		);
	}, [
		activeLookup,
		iconHiddenRows,
		selectionScopeKey,
		fuzzyListSearch,
		imageReference,
		sortChoice,
		groupedRows,
		loadedRows,
		visibleColumns,
		filterText,
		filterBox.edited,
		resultsDisplayContext,
		orderPlan,
		platformRules.listFilter,
	]);
	const matchingGroups = useMemo(
		() =>
			groupedRows === undefined
				? undefined
				: tileGroupCards(matchedRows, groupedRows.keyOf),
		[groupedRows, matchedRows],
	);
	const tileCards = drawsGroupedCards ? matchingGroups : undefined;
	// Negative heading rows still use the Core group order and group pager.
	// Web Apps gives every case in that ordered page its own tile and selection.
	const completeLookupPage = filtersCompleteLookupList
		? Math.min(
				requestedPageIndex,
				Math.max(0, Math.ceil(matchedRows.length / CASE_LIST_PAGE_SIZE) - 1),
			)
		: undefined;
	const settledPageIndex = completeLookupPage ?? serverPageIndex;
	const settledPageOffset =
		completeLookupPage === undefined
			? serverPageOffset
			: completeLookupPage * CASE_LIST_PAGE_SIZE;
	const settledPageSize =
		completeLookupPage === undefined ? serverPageSize : CASE_LIST_PAGE_SIZE;
	const filteredRows = useMemo(() => {
		if (completeLookupPage !== undefined)
			return matchedRows.slice(
				settledPageOffset,
				settledPageOffset + CASE_LIST_PAGE_SIZE,
			);
		if (!drawsGroupedCards && matchingGroups !== undefined)
			return matchingGroups.flatMap(({ rows }) => rows);
		return matchedRows;
	}, [
		completeLookupPage,
		drawsGroupedCards,
		matchingGroups,
		matchedRows,
		settledPageOffset,
	]);
	const pagedUnitTotal = filtersCompleteLookupList
		? matchedRows.length
		: serverUnitTotal;
	const pagedUnitCount = filtersCompleteLookupList
		? filteredRows.length
		: serverUnitCount;
	const pageStart = pagedUnitCount === 0 ? 0 : settledPageOffset + 1;
	const pageEnd = settledPageOffset + pagedUnitCount;
	const pageLocalFilter =
		!filtersCompleteLookupList && serverUnitTotal > serverUnitCount;
	/* Whether the filter narrows what the list shows: typed text, or an
	 * emptied box that still drops a row (Android runs it once edited). */
	const matchingFilterCount = filtersCompleteLookupList
		? matchedRows.length
		: filteredRows.length;
	const filterActive =
		!activeLookup &&
		(filterText !== "" || matchingFilterCount !== loadedRows.length);
	const caseCount = (count: number) =>
		message(count === 1 ? "caseCountOne" : "caseCountMany", {
			count: count.toLocaleString(),
		});
	const groupCount = (count: number) =>
		message(count === 1 ? "groupCountOne" : "groupCountMany", {
			count: count.toLocaleString(),
		});
	const range = message("resultRange", {
		start: pageStart.toLocaleString(),
		end: pageEnd.toLocaleString(),
		total:
			groupedResult !== undefined
				? groupCount(pagedUnitTotal)
				: caseCount(pagedUnitTotal),
	});
	const filteredCount = message("filteredCount", {
		shown: matchingFilterCount.toLocaleString(),
		total: caseCount(loadedRows.length),
	});
	const visibleResultCount = filterActive
		? pageLocalFilter
			? message("onThisPage", { count: filteredCount })
			: filteredCount
		: pageLocalFilter
			? range
			: groupedResult !== undefined
				? message("casesInGroups", {
						cases: caseCount(totalMatchingCases),
						groups: groupCount(pagedUnitTotal),
					})
				: caseCount(totalMatchingCases);
	const pagerSummary = message("showingResults", { count: range });
	const announcedResultCount = filterActive
		? visibleResultCount
		: message(pageLocalFilter ? "showingResults" : "resultsFound", {
				count: visibleResultCount,
			});
	// The title as the worker's language shows it: its own text, or none
	// where that language holds the title blank, which a search with no title
	// in its source language may leave beside a heading in another.
	const localizedSearchTitle =
		(localizedValues.get(
			makeTranslationUnitId("module", moduleUuid ?? "missing", "search-title"),
		) as string | undefined) ??
		searchScreenTitleText(searchConfig) ??
		"";
	const workerSearchTitle =
		(localizedValues.get(generatedWordingId(moduleUuid, "searchTitle")) as
			| string
			| undefined) ?? localizedSearchTitle;
	const { title, subtitle } = searchScreenHeading(platformRules, {
		title: workerSearchTitle === "" ? null : workerSearchTitle,
		subtitle:
			(localizedValues.get(
				generatedWordingId(moduleUuid, "searchDescription"),
			) as string | undefined) ??
			(localizedValues.get(
				makeTranslationUnitId(
					"module",
					moduleUuid ?? "missing",
					"search-subtitle",
				),
			) as string | undefined) ??
			searchConfig?.searchScreenSubtitle,
	});
	const localizedSearchValidationMessages = useMemo(
		() =>
			new Map(
				SEARCH_RUNTIME_VALIDATION_MESSAGES.map((message) => [
					message.message,
					(localizedValues.get(
						makeTranslationUnitId("system", "search-validation", message.key),
					) as string | undefined) ?? message.message,
				]),
			),
		[localizedValues],
	);
	const localizeSearchValidationMessage = useCallback(
		(source: string) => localizedSearchValidationMessages.get(source) ?? source,
		[localizedSearchValidationMessages],
	);
	const effectiveSearchFilter = effectiveFilterForEmission(
		searchConditionOf(config),
	);
	const zeroInputSearchActionIsRelevant =
		!hasSearchInputs && searchActionIsRelevant && searchRun.pending !== true;
	/* Skip to results runs its default search as the menu opens: the step
	 * is `results` with nothing submitted (`default_search`). A registered
	 * case's Results read that case instead, and a search the session holds
	 * for a menu whose forms read it is the standing query the restore
	 * effect below takes back with the worker's answers, so nothing launches
	 * then, and a Search screen refused as it opened runs none
	 * (`caseListLaunchesDefaultSearch`). */
	const automaticallyLaunchesDefaultSearch = caseListLaunchesDefaultSearch({
		step,
		hasSubmitted: searchRun.hasSubmitted,
		pending: searchRun.pending === true,
		refused: searchRun.refusal !== undefined,
		readsRegisteredCase: fixedResultCaseIds !== undefined,
		standingSearch: standingSearch !== undefined,
	});
	/* A hidden input is part of the search the automatic launch performs
	 * (the device seeds it on every query-screen build), so editing one
	 * launches again rather than leaving the previous values in the query. */
	const hiddenInputIdentity = (config?.searchInputs ?? [])
		.filter((input) => input.kind === "hidden")
		.map((input) => [input.name, input.uuid, input.value]);
	/* Each Preview session opens the menu afresh, so a new worker, platform
	 * or Preview run launches the default search again
	 * (`caseListDefaultSearchOpening`). */
	const automaticSearchToken = caseListDefaultSearchOpening({
		launches: automaticallyLaunchesDefaultSearch,
		session: previewSessionId,
		settings: {
			scopeEpoch,
			moduleUuid,
			filter: effectiveSearchFilter,
			condition: searchButtonCondition,
			workflow: searchConfig?.workflow,
			formsReadSearch,
			hidden: hiddenInputIdentity,
		},
	});
	/* The Register action the list offers, for either arm
	 * (`previewRegisterAction`). Offered only in the running app. The
	 * `after-empty-search` form opens carrying this search's attempt, which
	 * is what admits it there, on a completed search that found nothing. The
	 * `always` form opens in its own menu whenever this list shows, carrying
	 * the launch that decides where it returns. */
	const registerAction = useMemo(
		() =>
			moduleUuid === undefined
				? undefined
				: previewRegisterAction(menuSource.doc, moduleUuid, platform),
		[menuSource.doc, moduleUuid, platform],
	);
	const registerLabel =
		registerAction === undefined
			? undefined
			: ((localizedValues.get(
					generatedWordingId(moduleUuid, "registerButton"),
				) as string | undefined) ?? registerAction.label);
	const noMatchesAction = useMemo(() => {
		if (
			!previewing ||
			moduleUuid === undefined ||
			registerAction?.arm !== "after-empty-search" ||
			registerLabel === undefined ||
			registrationForm === undefined ||
			!noMatchesActionAvailable(searchState)
		) {
			return undefined;
		}
		const attempt = searchState.attempt;
		return {
			label: registerLabel,
			onClick: () => {
				setOpenCase(null);
				setPreviewCaseListRegistrationEntry({
					hostModuleUuid: moduleUuid,
					moduleUuid,
					formUuid: registrationForm.uuid,
				});
				setPreviewCaseTarget({
					formUuid: registrationForm.uuid,
					searchLaunch: { moduleUuid, attempt },
				});
				navigate.openForm(moduleUuid, registrationForm.uuid);
			},
		};
	}, [
		previewing,
		moduleUuid,
		registerAction,
		registerLabel,
		registrationForm,
		searchState,
		setPreviewCaseListRegistrationEntry,
		setPreviewCaseTarget,
		navigate,
	]);
	const showListForm =
		formActionRule?.kind === "empty-search"
			? noMatchesActionAvailable(searchState)
			: formActionRead.kind === "read" && formActionRead.value === true;
	const alwaysRegisterAction = useMemo(() => {
		if (
			!previewing ||
			moduleUuid === undefined ||
			registerAction?.arm !== "always" ||
			!showListForm ||
			registerLabel === undefined
		)
			return undefined;
		const { formUuid, formModuleUuid } = registerAction;
		const slot = menuSource.modules[moduleUuid]?.caseListRegistrationForm;
		const authored =
			menuSource.doc.modules[moduleUuid]?.caseListRegistrationForm;
		const media =
			platformRules.caseListActionMedia === "shown" && slot?.kind === "always"
				? slot
				: undefined;
		return {
			label: registerLabel,
			...(media !== undefined &&
				!tileActive &&
				authored?.kind === "always" &&
				menuSource.audioAt(authored)),
			icon: media?.icon,
			iconAddress:
				media !== undefined && authored?.kind === "always"
					? menuSource.iconAddressAt(authored)
					: undefined,
			onClick: () => {
				setOpenCase(null);
				const selections = caseListActionChoices(
					menuSource.doc,
					moduleUuid,
					formUuid,
					menuCaseSelections,
				);
				const cases = selections[formModuleUuid]?.cases;
				setPreviewCaseTarget({ formUuid, ...(cases && { cases }) });
				setPreviewCaseListRegistrationEntry({
					hostModuleUuid: moduleUuid,
					selections,
					moduleUuid: formModuleUuid,
					formUuid,
				});
				navigate.openForm(formModuleUuid, formUuid);
			},
		};
	}, [
		previewing,
		moduleUuid,
		registerAction,
		registerLabel,
		menuSource,
		platformRules.caseListActionMedia,
		tileActive,
		menuCaseSelections,
		showListForm,
		setPreviewCaseTarget,
		setPreviewCaseListRegistrationEntry,
		navigate,
	]);
	/* The module's search context in the session and this screen's run
	 * state describe one search, and this screen may mount after the context
	 * was written (a form of the module returned to its list, where the
	 * device re-runs the standing query), outlive it (a formless host's
	 * registration retired it, a Preview toggle cleared it, a submission, a
	 * crumb or Home let it go) or see it stand again (history returning to an
	 * entry it stood on). Every list's search follows it, a Search action's as
	 * well as one its menu's forms read, since every search lets go by one
	 * rule (`searchStanding.ts::previewSearchRunFollows`). */
	useEffect(() => {
		/* The run can commit a new task while Home is still opening and
		 * the old list remains visible with current=false. Forget what
		 * that run held so Back can restore even an unchanged submission. */
		if (heldSearchTask.current !== searchTask) {
			heldSearchTask.current = searchTask;
			heldSearchRef.current = undefined;
		}
		if (moduleUuid === undefined || !current) return;
		/* Follow the standing context only after any refreshed data has
		 * been reconciled with the answers this screen holds. */
		if (searchRun.pending === true || searchRun.refusal !== undefined) return;
		const follows = previewSearchRunFollows({
			standing: searchState,
			hasSubmitted: searchRun.hasSubmitted,
			held: heldSearchRef.current,
		});
		const submitted = submittedSearchOf(searchState);
		if (follows === "retire") {
			heldSearchRef.current = undefined;
			setPreviewSearchState(moduleUuid, undefined);
		} else if (follows === "restore" && submitted !== undefined) {
			heldSearchRef.current = submittedSearchKey(submitted);
			if (submitted.kind === "running") awaitingSearchFetchRef.current = true;
			searchRun.restore(new Map(Object.entries(submitted.answers)));
		} else if (follows === "clear") {
			reopenSearch();
		}
	}, [
		current,
		moduleUuid,
		searchTask,
		searchState,
		searchRun,
		setPreviewSearchState,
		reopenSearch,
	]);
	/* The Search screen shown with no search standing (a menu that asks
	 * first, Search again) gives its query no answers: Web Apps writes empty
	 * answers for the query as it draws the screen
	 * (`menus/utils.js::getMenuView`), so history then runs a search of that
	 * query with every prompt unanswered, a hidden one included, until the
	 * worker answers one (`previewSearchState.ts::searchWithLatestInputs`). A search that stands
	 * shows its results, never this screen. */
	const searchScreenShown =
		current &&
		step === "search" &&
		submittedSearchOf(searchState) === undefined &&
		(searchRun.pending !== true || searchRun.refreshing) &&
		searchRun.refusal === undefined;
	useEffect(() => {
		if (searchScreenShown && moduleUuid !== undefined)
			setPreviewSearchInputs(moduleUuid, {});
	}, [searchScreenShown, moduleUuid, setPreviewSearchInputs]);
	const launchedAutomaticSearchRef = useRef<string | undefined>(undefined);
	useEffect(() => {
		/* While the list holds a search, the next time it holds none (the
		 * worker's search let go by a submission or a crumb, on a list Preview
		 * only hid) is the menu opening on its default search again. */
		if (!current) return;
		/* The default search runs once per opening of the menu
		 * (`caseListDefaultSearchLaunch`): the ref makes that launch
		 * idempotent under React's development effect replay while a changed
		 * setting, a new Preview session, a search let go or a refusal lifted
		 * launches it again. */
		const pass = caseListDefaultSearchLaunch(
			launchedAutomaticSearchRef.current,
			automaticSearchToken,
		);
		launchedAutomaticSearchRef.current = pass.launched;
		if (pass.launch) submitSearch(searchRun.defaults, true);
	}, [automaticSearchToken, current, searchRun.defaults, submitSearch]);
	/* A case the list's address names on a parent's list whose datum names
	 * no details screen goes on once it has loaded, as its row would
	 * (`routeCaseAction`). The row's handler is the screen's own, which the
	 * render past the guards below hands over. */
	routeCaseGoesOnRef.current = null;
	useEffect(() => {
		const goOn = routeCaseGoesOnRef.current;
		if (
			routeCaseAction !== "continue" ||
			routeCase === null ||
			routeCaseId === undefined ||
			goOn === null ||
			routeCaseWentOnRef.current === routeCaseId
		)
			return;
		routeCaseWentOnRef.current = routeCaseId;
		explicitRouteCloseRef.current = routeCaseId;
		goOn(routeCase);
	}, [routeCase, routeCaseAction, routeCaseId]);
	const resultDetailRequired =
		readsSearchResults &&
		hasSearchResultDetail &&
		fixedResultCaseIds === undefined;
	const resultDetailReceipt =
		resultDetailRequired && state.kind === "rows"
			? (state.resultDetailReceipt ?? state.resultReceipt)
			: undefined;
	const openChosenDetail = useCallback(
		(row: CaseRowWithCalculated) => {
			if (!resultDetailRequired) {
				setOpenCase({ row });
				if (moduleUuid && !entryStep)
					navigate.openCaseDetail(moduleUuid, row.case_id);
				return true;
			}
			if (!resultDetailReceipt || !standingSubmission || !moduleUuid)
				return false;
			const opening = {
				receipt: resultDetailReceipt,
				submission: standingSubmission,
			};
			if (entryStep)
				setOpenCase({
					row,
					resultDetail: { ...opening, scope: selectionScopeKey },
				});
			else
				navigate.openCaseDetail(moduleUuid, row.case_id, {
					...opening,
					session: previewSessionId,
				});
			return true;
		},
		[
			entryStep,
			moduleUuid,
			navigate,
			previewSessionId,
			resultDetailReceipt,
			resultDetailRequired,
			selectionScopeKey,
			standingSubmission,
		],
	);
	// The entry's local list can choose a sole record even if it has a
	// confirmation screen. Standalone Search waits for the worker's choice.
	const autoSelectSingle = frameBrowse
		? frameAutoSelect
		: entryChoice?.autoSelectSingle;
	const automaticStep = frameMove ?? "entry";
	const automaticallyChosen = useRef<number | "entry" | undefined>(undefined);
	useEffect(() => {
		if (
			!autoSelectSingle ||
			!current ||
			automaticallyChosen.current === automaticStep ||
			!soleCase ||
			filterText
		)
			return;
		if (rowAction === "detail") {
			if (openChosenDetail(soleCase))
				automaticallyChosen.current = automaticStep;
		} else {
			automaticallyChosen.current = automaticStep;
			routeCaseGoesOnRef.current?.(soleCase, true);
		}
	}, [
		autoSelectSingle,
		automaticStep,
		current,
		soleCase,
		filterText,
		rowAction,
		openChosenDetail,
	]);

	const automaticSelectionCount =
		state.kind === "rows"
			? Math.max(state.totalCount ?? 0, state.rows.length)
			: 0;
	const [automaticSelectionFailure, setAutomaticSelectionFailure] =
		useState<string>();
	const autoBatch = useRef<
		{ scope: string; config: typeof selectionConfiguration } | undefined
	>(undefined);
	const advanceAutoBatch = useRef<
		((rows: readonly CaseRowWithCalculated[]) => void) | undefined
	>(undefined);
	advanceAutoBatch.current = undefined;
	useEffect(() => {
		if (
			!automaticSelection ||
			!current ||
			(lookupOpensHere &&
				(!activeLookupSetup || "error" in activeLookupSetup)) ||
			heldMenuShown ||
			fetching ||
			state.kind !== "rows" ||
			automaticSelectionCount === 0 ||
			automaticSelectionCount > selectionMaximum ||
			!advanceAutoBatch.current
		)
			return;
		const tried = autoBatch.current;
		if (
			tried?.scope === selectionScopeKey &&
			tried.config === selectionConfiguration
		)
			return;
		autoBatch.current = {
			scope: selectionScopeKey,
			config: selectionConfiguration,
		};
		advanceAutoBatch.current(state.rows);
	}, [
		automaticSelection,
		current,
		activeLookupSetup,
		lookupOpensHere,
		heldMenuShown,
		fetching,
		state,
		automaticSelectionCount,
		selectionMaximum,
		selectionScopeKey,
		selectionConfiguration,
	]);

	if (
		lookupOpensHere &&
		activeLookupSetup === undefined &&
		identity !== null &&
		lookupRun !== undefined &&
		lookupDefinition !== undefined &&
		!lookupFrameFailed &&
		!lookupCasesFailed &&
		!lookupTablesFailed
	) {
		return (
			<ContentFrame width="5xl" className="px-6 pt-6 pb-24">
				<CasesLoading />
			</ContentFrame>
		);
	}
	if (
		lookupOpensHere &&
		identity !== null &&
		(lookupFrameFailed || (activeLookupSetup && "error" in activeLookupSetup))
	) {
		return (
			<ContentFrame width="5xl" className="px-6 pt-6 pb-24">
				<CaseListEmptyNotice
					headingLevel={1}
					title="This list couldn’t open"
					description="The Android lookup couldn’t read the data available from this route."
					tone="error"
					action={{
						label: message("tryAgain"),
						onClick: () => {
							companionResults.retry();
							setRetryLookupSetup((attempt) => attempt + 1);
						},
					}}
				/>
			</ContentFrame>
		);
	}

	if (mod === undefined) {
		return (
			<ContentFrame width="5xl" className="px-6 pt-6 pb-24">
				<CaseListEmptyNotice
					headingLevel={1}
					title="This module is no longer available"
					description="Return to edit mode and choose another module"
				/>
			</ContentFrame>
		);
	}
	if (caseType === undefined) {
		return (
			<ContentFrame width="5xl" className="px-6 pt-6 pb-24">
				<CaseListEmptyNotice
					headingLevel={1}
					title="Results need a case type"
					description="Return to edit mode and choose one in module settings"
				/>
			</ContentFrame>
		);
	}
	if (shownColumns.length === 0) {
		return (
			<ContentFrame width="5xl" className="px-6 pt-6 pb-24">
				<CaseListEmptyNotice
					headingLevel={1}
					title="Results need information"
					description="Return to edit mode and add information to Results"
				/>
			</ContentFrame>
		);
	}

	/* Open a specific case-loading form with the selected case in hand:
	 * record the case datum on the preview target so PreviewShell preloads
	 * the form, then navigate. The preview's equivalent of CommCare passing
	 * the selected case down the navigation stack.
	 *
	 * Collapse this visit's detail / form-menu sub-screens first: they're the
	 * transient steps of THIS case selection, not a destination. The case
	 * list is retained (React 19 `<Activity>`), so without this reset,
	 * navigating back from the form would reveal a stale local screen. Where
	 * back lands is the session's instead: a form chosen before its case
	 * steps back to the list, which holds the form; a form chosen from the
	 * menu after its case steps back to that menu with the case held, which
	 * the history entry before the form holds (`holdFormMenu` pushed it, and
	 * `heldChoices` reads it through `usePreviewHeldMenu` and
	 * `previewCaseListHeldChoices`), as `CommCareSession.stepBack` pops only
	 * the form's command there. The target's `formChosenAfterCase` tells the
	 * session the form was chosen after its case, which the trail and the
	 * form's own reads follow.
	 * Search/filter persist (the list remembers what you were looking at). */
	const openFormWithCases = async (
		formUuid: Uuid,
		cases: readonly PreviewCaseChoice[],
		/** The worker chose the form from the menu listed after the case. */
		chosenAfterCase = false,
		/** Where the worker stood as they made the choice. */
		step: PreviewChoiceStep = choiceStep(),
		replaceList = false,
		recordSelection?: SealedPreviewSelection,
		recordSelectionCount?: number,
	) => {
		if (!moduleUuid) return;
		/* Web Apps claims unheld case datums at form entry. Android only
		 * posts from a separate remote request and resets this form session. */
		if (formsReadSearch) {
			const sealedSearch = selectionClaim(recordSelection, cases);
			const parents = parentSelectClaimChoices(
				menuSource.doc,
				moduleUuid,
				menuCaseSelections,
			);
			const choices = [...cases, ...parents];
			if (platformRules.inlineSearchCaseNotHeld === "refresh-required") {
				if (claimableCaseIds(choices).length > 0) {
					navigate.goHome();
					setPreviewAtDeviceHome(true);
					showToast("error", INLINE_SEARCH_REFRESH_REQUIRED);
					return;
				}
			} else if (
				!(await claimChoices(
					sealedSearch ? parents : choices,
					step,
					sealedSearch,
				))
			)
				return;
		}
		setOpenCase(null);
		const caseDatabase =
			retainedFormUuid === formUuid
				? taskContinuation?.caseDatabase
				: undefined;
		setPreviewCaseTarget({
			formUuid,
			cases,
			...(recordSelection && { recordSelection, recordSelectionCount }),
			...(chosenAfterCase && {
				formChosenAfterCase: previewCaseListMenuChoice(moduleUuid),
			}),
			// What the worker typed into this list's filter, which the form's
			// session holds as `stringquery`, as Android keeps a list's last
			// search on its frame.
			...(filterText !== "" && { caseListSearchText: filterText }),
			...(caseDatabase !== undefined && {
				caseDatabase,
				caseData:
					cases.length === 1 && recordSelection === undefined
						? caseDatabaseToFormPreloads(
								caseDatabase,
								cases[0].caseId,
								reachableCaseTypes(mod.caseType, menuSource.caseTypes),
							)
						: undefined,
			}),
		});
		if (replaceList) navigate.replace({ kind: "form", moduleUuid, formUuid });
		else navigate.openForm(moduleUuid, formUuid);
	};
	const openFormWithCase = (
		formUuid: Uuid,
		row: FormMenuCase,
		chosenAfterCase = false,
	) => openFormWithCases(formUuid, [choiceOf(row)], chosenAfterCase);

	const continueAfterMenuSelection = (
		cases: readonly (PreviewCaseChoice & {
			readonly caseProperties?: Readonly<Record<string, string>>;
		})[],
		recordSelection?: SealedPreviewSelection,
		selectedCount = cases.length,
	) => {
		if (!moduleUuid || !mod.caseType) return;
		setOpenCase(null);
		setPreviewSelectedCase(undefined);
		/* A parent case chosen for a list keeps the form that list holds,
		 * chosen before its cases (`previewTargetKeptForParentCase`). */
		if (taskContinuation?.formUuid === undefined)
			setPreviewCaseTarget(
				selectsForParentRequest && previewParentCaseRequest
					? previewTargetKeptForParentCase(
							menuSource,
							sessionApi.getState().previewCaseTarget,
							previewParentCaseRequest,
						)
					: undefined,
			);
		const selectedHere = {
			caseType: mod.caseType,
			cases,
			...(recordSelection && {
				recordSelection: { ...recordSelection, sourceModule: moduleUuid },
				recordSelectionCount: selectedCount,
			}),
		};
		const selectionMenu = previousTaskSelectionMenu(
			menuSource.doc,
			moduleUuid,
			selectsForParentRequest &&
				taskContinuation?.formUuid &&
				parentResume?.kind === "form" &&
				previewParentCaseRequest?.returnModuleUuids.length === 1
				? parentResume.moduleUuid
				: undefined,
		);
		setPreviewMenuCaseSelection(selectionMenu, selectedHere);
		const staleSelectionModuleUuids = dependentMenuSelectionUuids(
			menuSource,
			selectionMenu,
		);
		for (const staleModuleUuid of staleSelectionModuleUuids) {
			setPreviewMenuCaseSelection(staleModuleUuid, undefined);
		}
		if (selectsForParentRequest && previewParentCaseRequest) {
			const [nextModuleUuid, ...remainingModuleUuids] =
				previewParentCaseRequest.returnModuleUuids;
			setPreviewParentCaseRequest(
				previewParentCaseRequestAfterChoice(previewParentCaseRequest),
			);
			if (taskContinuation?.formUuid && nextModuleUuid) {
				if (
					remainingModuleUuids.length === 0 &&
					previewParentCaseRequest.resumeLocation?.kind === "form"
				) {
					const target = previewParentCaseRequest.resumeLocation;
					const selected = previewMenuCaseContext(
						menuSource,
						target.moduleUuid,
						{
							...menuCaseSelections,
							[selectionMenu]: selectedHere,
						},
					).selectedCase;
					setPreviewCaseTarget({
						formUuid: target.formUuid,
						...(selected?.recordSelection && {
							recordSelection: selected.recordSelection,
						}),
						cases: CASE_LOADING_FORM_TYPES.has(
							menuSource.forms[target.formUuid].type,
						)
							? (selected?.cases ?? [])
							: [],
						caseDatabase: taskContinuation.caseDatabase,
						caseData:
							selected?.cases.length === 1
								? caseDatabaseToFormPreloads(
										taskContinuation.caseDatabase,
										selected.cases[0].caseId,
										reachableCaseTypes(
											menuWithInheritedCaseSettings(
												menuSource.doc,
												target.moduleUuid,
											)?.caseType,
											menuSource.caseTypes,
										),
									)
								: undefined,
					});
					navigate.replace(target);
				} else navigate.replace({ kind: "cases", moduleUuid: nextModuleUuid });
			} else if (
				nextModuleUuid &&
				remainingModuleUuids.length === 0 &&
				previewParentCaseRequest.resumeLocation !== undefined
			) {
				navigate.replace(previewParentCaseRequest.resumeLocation);
			} else if (nextModuleUuid && remainingModuleUuids.length > 0) {
				navigate.replace(parentCaseSelectorLocation(nextModuleUuid));
			} else if (nextModuleUuid) {
				/* A case the list's address named goes on in place of that
				 * address, as a choice made at the row leaves the list behind. */
				if (routeCaseId !== undefined)
					navigate.replace({ kind: "module", moduleUuid: nextModuleUuid });
				else navigate.openModule(nextModuleUuid);
			} else {
				navigate.openModule(moduleUuid);
			}
		} else {
			navigate.openModule(moduleUuid);
		}
	};

	/* Proceed once a case is chosen (after the detail confirm, or directly
	 * when there's no detail). Forms-first → straight into the tapped form;
	 * case-first → the menu's forms, however many it shows: a menu's command
	 * names no entry, so CommCare lists the menu (`previewRequestedForm`). */
	const proceedWithCase = (row: CaseRowWithCalculated, automatic = false) => {
		const claimed = claimedAtResult(row);
		if (claimed.length === 0) {
			continueWithChosenCase(row, claimed, automatic);
			return;
		}
		/* The claim posts as the result is chosen, and the choice goes on once
		 * it has landed; one that did not land keeps the worker on the list
		 * with the reason shown. */
		void postClaim(claimed, choiceStep(), [choiceOf(row)]).then((landed) => {
			if (landed) continueWithChosenCase(row, claimed, automatic);
		});
	};
	routeCaseGoesOnRef.current = proceedWithCase;
	const continueWithChosenCase = (
		row: CaseRowWithCalculated,
		claimed: readonly string[],
		automatic = false,
	) => {
		if (entryStep) {
			const choice = choiceOf(row);
			entryStep.onChoose(
				standaloneSearch ? choice : { ...choice, searchSource: undefined },
				automatic,
			);
			return;
		}
		if (openedFromCaseListMenuItem) {
			/* The entry holds no form: nothing opens from the choice. */
			routeCaseListMenuItemSelection();
			return;
		}
		if (selectsForMenu && moduleUuid && mod.caseType) {
			continueAfterMenuSelection([
				{
					...choiceOf(row),
					caseProperties: Object.fromEntries(caseRowToFormPreload(row)),
				},
			]);
			return;
		}
		/* A form requested before the case names its entry, which needs
		 * nothing more once the case is chosen: it opens, and no menu is
		 * listed, so no condition is read (`previewRequestedForm`). */
		const requestedForm = retainedFormUuid ?? seededFormUuid;
		if (requestedForm !== undefined) {
			void openFormWithCase(requestedForm, row);
			return;
		}
		/* Otherwise Core lists the menu, reading its form conditions once the
		 * case is chosen (`MenuLoader.addRelevantCommandEntries`); one that
		 * reads data the device lacks fails the whole screen, which the form
		 * menu shows in its place. A condition that reads a claimed case the
		 * device does not hold yet shows as loading until it does. */
		const read = readPreviewScreen(() => decideCaseLoadingForms(row, claimed));
		if (read.kind === "refused" || read.value.length > 0)
			holdFormMenu([choiceOf(row)], automatic);
	};

	/* Where a choice made from the case list menu entry lands: Web Apps
	 * steps back over the choice, and the entry still needs it, so the list
	 * shows again with nothing chosen; Android ends the session at its home
	 * screen. */
	const routeCaseListMenuItemSelection = () => {
		const route = caseListMenuItemSelection(platformRules);
		if (route.kind === "device-home") {
			navigate.goHome();
			setPreviewAtDeviceHome(true);
			return;
		}
		if (displayedOpenCase !== null) closeCaseDetail();
	};

	const selectionBlocker = previewCaseSelectionMessage(
		selectedChoices.length,
		selectionMaximum,
		language.language,
	);
	const saveManualSelection = async (
		operation: Extract<
			Parameters<typeof updatePreviewSelectionAction>[0]["operation"],
			{ kind: "choose" | "choose-page" }
		>,
		choices: readonly PreviewCaseChoice[],
		afterSave: () => void,
	) => {
		if (!usesStoredSelection) {
			setSelectedChoices(choices);
			afterSave();
			return;
		}
		if (selectionValidationTokenRef.current !== undefined) return;
		const step = choiceStep();
		const token = {
			scopeKey: selectionScopeKey,
			revision: selectionRevisionRef.current,
			configuration: selectionConfiguration,
		};
		const draftStillStands = () =>
			sessionApi.getState().previewSessionId === step.session &&
			selectionScopeRef.current === token.scopeKey &&
			selectionConfigurationRef.current === token.configuration &&
			selectionRevisionRef.current === token.revision;
		selectionValidationTokenRef.current = token;
		setValidatingSelection(true);
		try {
			const open = storedManualSelection.current;
			if (
				open?.scopeKey === token.scopeKey &&
				open.configuration === token.configuration
			) {
				const saved = await open.handle.update(operation);
				if (!draftStillStands()) return;
				if (
					saved.kind !== "selection" ||
					saved.selection.selected !== choices.length
				) {
					storedManualSelection.current = undefined;
					announce("selectionUnavailable");
					return;
				}
			} else {
				const handle = await restoreWorkerChoices(choices, step);
				if (!draftStillStands() || !choiceStands(step)) return;
				if (!handle) {
					announce("selectionUnavailable");
					return;
				}
				storedManualSelection.current = {
					scopeKey: token.scopeKey,
					configuration: token.configuration,
					handle,
				};
			}
			setSelectedChoices(choices);
			if (choiceStands(step)) afterSave();
		} catch {
			if (draftStillStands() && choiceStands(step)) {
				storedManualSelection.current = undefined;
				announce("selectionUnavailable");
			}
		} finally {
			if (selectionValidationTokenRef.current === token) {
				selectionValidationTokenRef.current = undefined;
				setValidatingSelection(false);
			}
		}
	};
	const toggleMultipleCase = (row: CaseRowWithCalculated) => {
		if (validatingSelection) return;
		const choice = choiceOf(row);
		const alreadySelected = selectedChoices.some(
			(selected) => selected.caseId === choice.caseId,
		);
		const next = togglePreviewCaseChoice(selectedChoices, choice);
		void saveManualSelection(
			{ kind: "choose", caseId: choice.caseId, checked: !alreadySelected },
			next,
			() =>
				next.length > selectionMaximum
					? announceSelectionBlocker(next.length, selectionMaximum)
					: announce(alreadySelected ? "caseRemoved" : "caseSelected", {
							name: row.case_name,
							count: next.length,
						}),
		);
	};
	const chooseVisibleCases = () => {
		if (validatingSelection) return;
		const selectableRows =
			tileCards === undefined
				? filteredRows
				: tileCards.map((card) => card.rows[0]);
		const visibleChoices = selectableRows.map(choiceOf);
		const choices = addVisiblePreviewCaseChoices(
			selectedChoices,
			visibleChoices,
		);
		const announceVisible = () => {
			if (choices.length > selectionMaximum)
				announceSelectionBlocker(choices.length, selectionMaximum);
			else
				announce(
					choices.length === 1 ? "selectedCountOne" : "selectedCountMany",
					{ count: choices.length },
				);
		};
		const added = choices.slice(selectedChoices.length);
		if (added.length === 0) announceVisible();
		else
			void saveManualSelection(
				{ kind: "choose-page", caseIds: added.map((choice) => choice.caseId) },
				choices,
				announceVisible,
			);
	};
	const finishSelectedCaseNavigation = async (
		choices: readonly PreviewCaseChoice[],
		/** Where the worker stood as they pressed Continue. */
		step: PreviewChoiceStep,
		replaceList = false,
		recordSelection?: SealedPreviewSelection,
		selectedCount = choices.length,
	) => {
		if (!choiceStands(step)) return;
		/* Read the live limit at the final effect boundary. The async caller's
		 * render may predate a collaborator lowering it, and preserving the exact
		 * selected set is safer than silently trimming cases to make it fit. */
		const currentSelectionBlocker = previewCaseSelectionMessage(
			selectedCount,
			selectionConfigurationRef.current.maximum,
			language.language,
		);
		if (currentSelectionBlocker !== undefined) {
			announceSelectionBlocker(
				selectedCount,
				selectionConfigurationRef.current.maximum,
			);
			return;
		}
		const sealedSearch = claimsAtResult
			? selectionClaim(recordSelection, choices)
			: undefined;
		if (
			claimsAtResult &&
			!(await claimChoices(sealedSearch ? [] : choices, step, sealedSearch))
		)
			return;
		if (openedFromCaseListMenuItem) {
			routeCaseListMenuItemSelection();
			return;
		}
		if (selectsForMenu) {
			continueAfterMenuSelection(choices, recordSelection, selectedCount);
			return;
		}
		/* A form requested before the cases opens with them, and no menu is
		 * listed (`previewRequestedForm`). */
		const requestedForm = retainedFormUuid ?? seededFormUuid;
		if (requestedForm !== undefined) {
			await openFormWithCases(
				requestedForm,
				choices,
				false,
				step,
				replaceList,
				recordSelection,
				recordSelection ? selectedCount : undefined,
			);
			return;
		}
		/* Otherwise Core lists the menu, reading its form conditions once the
		 * cases are chosen (`MenuLoader.addRelevantCommandEntries`); one that
		 * reads data the device lacks fails the whole screen, which the form
		 * menu shows in its place. */
		const read = readPreviewScreen(() =>
			decideMultiCaseLoadingForms(sealedSearch !== undefined),
		);
		if (read.kind === "refused" || read.value.length > 0)
			holdFormMenu(
				recordSelection && !formsReadSearch ? choices.slice(0, 1) : choices,
				replaceList,
				recordSelection,
				recordSelection ? selectedCount : undefined,
			);
	};
	const openWorkerSelection = async (step: PreviewChoiceStep) => {
		if (!moduleUuid || !caseType || !canonicalConfig || !choiceStands(step))
			return;
		const scope = {
			appId,
			moduleUuid,
			previewRun: previewSessionId,
			blueprintDigest: await blueprintRevisionDigest(menuSource.doc),
			personaUuid: previewPersonaUuid,
			device: withNavigationWidth(device),
		};
		const request = {
			...scope,
			caseType: caseType.name,
			caseListConfig: readConfig,
			blueprint: toRscSerializableDoc(readDoc),
			language: language.language,
			parentCase: parentCaseConstraint,
			search: readsSearchResults,
			inputValues:
				activeSearchInputValues && Object.fromEntries(activeSearchInputValues),
			excludedOwnerIdsExpression,
			defaultSearch: submittedSearchOf(searchState)?.automatic === true,
			csqlRuntime,
			chosenCaseIds: stepSession.chosenCaseIds,
			sortChoice,
			viewerTimeZone: viewerTimeZone(),
			...(selectionJournal && {
				deviceJournal: {
					run: selectionJournal.run,
					generation: selectionJournal.generation,
					last: selectionJournal.last,
				},
			}),
		};
		const opened = await openPreviewSelectionAction(request);
		if (opened.kind !== "selection" || !choiceStands(step)) return;
		const selection = opened.selection;
		let editRevision = selection.editRevision;
		const update = async (
			operation: Parameters<
				typeof updatePreviewSelectionAction
			>[0]["operation"],
		) => {
			const result = await updatePreviewSelectionAction({
				...scope,
				selection: selection.id,
				editRevision,
				operation,
			});
			if (result.kind === "selection")
				editRevision = result.selection.editRevision;
			return result;
		};
		const snapshot = () =>
			openPreviewSelectionAction({
				...request,
				snapshotOf: { id: selection.id, editRevision },
			});
		return { selection, update, snapshot };
	};
	const restoreWorkerChoices = async (
		choices: readonly PreviewCaseChoice[],
		step: PreviewChoiceStep,
	) => {
		const opened = await openWorkerSelection(step);
		if (opened?.selection.selected !== 0) return;
		for (let offset = 0; offset < choices.length; offset += 100) {
			const ids = choices
				.slice(offset, offset + 100)
				.map((choice) => choice.caseId);
			const updated = await opened.update({
				kind: "choose-page",
				caseIds: ids,
			});
			if (
				updated.kind !== "selection" ||
				!choiceStands(step) ||
				updated.selection.selected !== offset + ids.length
			)
				return;
		}
		return opened;
	};
	const loadAutomaticChoices = async (position: PreviewChoiceStep) => {
		const opened = await openWorkerSelection(position);
		if (!opened?.selection.selected || !opened.selection.revision) return;
		const collection = {
			id: opened.selection.id,
			revision: opened.selection.revision,
		};
		// The local form or its menu can open from the ordered selection.
		// Keep the first tile for navigation. The complete record set is
		// needed only by routes that still pass the cases into a claim or
		// another menu.
		if (!openedFromCaseListMenuItem && !selectsForMenu && !formsReadSearch) {
			const page = await opened.update({
				kind: "page",
				after: 0,
				size: 1,
				chosenOnly: true,
			});
			if (page.kind !== "page" || !choiceStands(position)) return;
			const [first] = page.items;
			if (!first) return;
			return {
				choices: [
					choiceOf({
						case_id: first.caseId,
						case_type: first.caseType,
						case_name: first.caseName,
						heldOnDevice: first.heldOnDevice ?? undefined,
					}),
				],
				collection,
				selectedCount: opened.selection.selected,
			};
		}
		const choices: PreviewCaseChoice[] = [];
		for (let after = 0; after < opened.selection.offered; after += 100) {
			const page = await opened.update({ kind: "page", after, size: 100 });
			if (page.kind !== "page" || !choiceStands(position)) return;
			for (const item of page.items) {
				if (!item.checked) continue;
				choices.push(
					choiceOf({
						case_id: item.caseId,
						case_type: item.caseType,
						case_name: item.caseName,
						heldOnDevice: item.heldOnDevice ?? undefined,
					}),
				);
			}
		}
		if (choices.length !== opened.selection.selected) return;
		return {
			choices,
			collection,
			selectedCount: opened.selection.selected,
		};
	};
	advanceAutoBatch.current = (rows) => {
		const run = choiceStep();
		setAutomaticSelectionFailure(undefined);
		const continueWhenReady = async () => {
			const selected = usesStoredSelection
				? await loadAutomaticChoices(run)
				: {
						choices: rows.map(previewCaseChoiceOf),
						collection: undefined,
						selectedCount: rows.length,
					};
			if (!selected) return;
			await finishSelectedCaseNavigation(
				selected.choices,
				run,
				step === "browse" && !openedFromCaseListMenuItem,
				selected.collection,
				selected.selectedCount,
			);
		};
		void continueWhenReady().then(
			() => {
				if (choiceStands(run) && !openedFromCaseListMenuItem)
					setAutomaticSelectionFailure(selectionScopeKey);
			},
			() => {
				if (choiceStands(run)) setAutomaticSelectionFailure(selectionScopeKey);
			},
		);
	};
	const continueWithSelectedCases = async () => {
		if (
			selectionBlocker !== undefined ||
			validatingSelection ||
			selectionValidationTokenRef.current !== undefined ||
			caseType === undefined
		) {
			if (selectionBlocker !== undefined) {
				announceSelectionBlocker(selectedChoices.length, selectionMaximum);
			}
			return;
		}
		const flatClose =
			moduleUuid &&
			authoredBoundedFlatSelection(
				menuSource.doc,
				moduleUuid,
				menuSource.doc.formOrder[moduleUuid]?.[0],
			);
		if (
			flatClose ||
			(multipleSelection &&
				multipleSelection.maximum > STANDARD_CASE_SELECTION_MAXIMUM)
		) {
			const position = choiceStep();
			const attempt = {
				scopeKey: selectionScopeKey,
				revision: selectionRevisionRef.current,
				configuration: selectionConfiguration,
			};
			selectionValidationTokenRef.current = attempt;
			const stillChoosing = () =>
				choiceStands(position) &&
				selectionValidationTokenRef.current === attempt &&
				selectionScopeRef.current === attempt.scopeKey &&
				selectionConfigurationRef.current === attempt.configuration &&
				selectionRevisionRef.current === attempt.revision;
			setValidatingSelection(true);
			try {
				const open = storedManualSelection.current;
				const draft =
					open?.scopeKey === selectionScopeKey &&
					open.configuration === selectionConfiguration
						? open.handle
						: await restoreWorkerChoices(selectedChoices, position);
				if (!stillChoosing()) return;
				if (draft) {
					storedManualSelection.current = {
						scopeKey: selectionScopeKey,
						configuration: selectionConfiguration,
						handle: draft,
					};
				}
				const snapped = await draft?.snapshot();
				if (!stillChoosing()) return;
				if (
					snapped?.kind === "selection" &&
					snapped.selection.revision &&
					snapped.selection.selected === selectedChoices.length
				) {
					await finishSelectedCaseNavigation(selectedChoices, position, false, {
						id: snapped.selection.id,
						revision: snapped.selection.revision,
					});
				} else {
					storedManualSelection.current = undefined;
					announce("selectionUnavailable");
				}
			} catch {
				if (stillChoosing()) announce("selectionUnavailable");
			} finally {
				if (selectionValidationTokenRef.current === attempt) {
					selectionValidationTokenRef.current = undefined;
					setValidatingSelection(false);
				}
			}
			return;
		}
		const validationToken = {
			scopeKey: selectionScopeKey,
			revision: selectionRevisionRef.current,
			configuration: selectionConfiguration,
		};
		const step = choiceStep();
		selectionValidationTokenRef.current = validationToken;
		setValidatingSelection(true);
		try {
			const result = await loadCasesAction({
				appId,
				caseType: caseType.name,
				caseIds: selectedChoices.map((choice) => choice.caseId),
				parentCase: parentCaseConstraint,
				viewerTimeZone: viewerTimeZone(),
				personaUuid: previewPersonaUuid,
				/* Cases chosen from a search's Results are checked against the
				 * search's population, as HQ's claim accepts any case it finds. */
				...(readsSearchResults && moduleUuid !== undefined
					? { search: true, moduleUuid }
					: {}),
				device: withNavigationWidth(device),
			});
			const validationIsCurrent =
				selectionValidationTokenRef.current === validationToken &&
				selectionScopeRef.current === validationToken.scopeKey &&
				selectionRevisionRef.current === validationToken.revision &&
				selectionConfigurationRef.current === validationToken.configuration;
			if (!validationIsCurrent) return;
			if (result.kind === "rows") {
				const reconciled = reconcilePreviewCaseChoices(
					selectedChoices,
					result.rows,
				);
				if (reconciled.removed > 0) {
					setSelectedChoices(reconciled.choices);
					announce("selectionChanged", {
						count: reconciled.removed,
					});
					setReviewSelection(reconciled.choices.length > 0);
					return;
				}
				/* The check is the latest word on which choices the device holds. */
				await finishSelectedCaseNavigation(reconciled.rows.map(choiceOf), step);
				return;
			}
			if (result.kind === "empty") {
				setSelectedChoices([]);
				announce("selectionUnavailable");
				return;
			}
			announce("selectionCheckFailed");
		} catch {
			if (
				selectionValidationTokenRef.current === validationToken &&
				selectionScopeRef.current === validationToken.scopeKey &&
				selectionRevisionRef.current === validationToken.revision &&
				selectionConfigurationRef.current === validationToken.configuration
			) {
				announce("selectionCheckFailed");
			}
		} finally {
			if (selectionValidationTokenRef.current === validationToken) {
				selectionValidationTokenRef.current = undefined;
				setValidatingSelection(false);
			}
		}
	};

	const handleOpenCase = (
		row: CaseRowWithCalculated,
		trigger: HTMLButtonElement,
	) => {
		originatingCaseIdRef.current =
			trigger.dataset.caseResultAction ?? row.case_id;
		if (rowAction === "detail") {
			if (!openChosenDetail(row)) {
				showToast(
					"error",
					"This Search result is no longer available. You can run Search again.",
				);
				return;
			}
			focusNextFrame(() => detailBackRef.current ?? routeBackRef.current);
		} else if (rowAction === "form") proceedWithCase(row);
	};
	const closeCaseDetail = () => {
		// An automatic confirmation can open over the initial empty list.
		// Back to results requests that list on the same form step.
		if (entryStep) requestFrameList();
		if (routeCaseId !== undefined) {
			explicitRouteCloseRef.current = routeCaseId;
		}
		setOpenCase(null);
		if (moduleUuid && !entryStep) navigate.openCaseList(moduleUuid);
		restoreResultsFocus();
	};

	// ── Panes ──

	const searchDataFailure =
		(waitsForConstraintCases || searchRun.pendingPromptData === "cases") &&
		deviceCaseLoad.status === "error" ? (
			<CasesLoadFailureNotice
				onRetry={deviceCaseLoad.retry}
				deviceCasesFailed
			/>
		) : (searchRun.pendingPromptData === "lookup" ||
				deviceValues.kind === "lookup-failed") &&
			lookupStatus.kind === "error" ? (
			<CaseListEmptyNotice
				title={message("searchTableLoadFailed")}
				description={lookupStatus.message ?? message("searchTableNeeded")}
				tone="error"
				action={{ label: message("tryAgain"), onClick: retryLookupData }}
			/>
		) : undefined;

	/* Browse: the pane sits beside Results whenever the action applies.
	 * Search first: the pane IS the screen until a search completes, then it
	 * steps aside for Results, which carries Search again. A Search screen
	 * with no visible field holds only its Search button. */
	const searchPane =
		step === "search" ||
		(hasSearchInputs &&
			searchActionIsRelevant &&
			(step === "browse" ||
				(step === "results" &&
					searchAfterClear(
						searchConfig?.searchOnClear === true && !automaticSelection,
						platformRules,
						withNavigationWidth(device).windowWidth,
					)))) ? (
			<div
				ref={searchPaneRef}
				data-case-list-step={step}
				className={`${split && step !== "search" ? "w-72 shrink-0" : "w-full max-w-lg"} grid self-start gap-4 rounded-lg border border-pv-input-border bg-pv-surface p-4`}
			>
				<div>
					{/* A search with no title draws no heading; the row stays only
					 *  for its clear action. */}
					{(title !== null || clearOffered) && (
						<div className="flex min-h-11 min-w-0 items-center gap-2">
							{title !== null && (
								<>
									<Icon
										icon={tablerSearch}
										width="16"
										height="16"
										className="shrink-0 text-nova-text-secondary"
									/>
									<div
										data-search-pane-title
										className="min-w-0 flex-1 whitespace-normal break-words font-display tracking-tighter text-[15px] font-semibold leading-snug text-nova-text [overflow-wrap:anywhere]"
									>
										{title}
									</div>
								</>
							)}
							{clearOffered && (
								<Button
									type="button"
									variant="ghost"
									onClick={clearSearch}
									className="ml-auto shrink-0 gap-1 rounded-md px-2 text-[14px] text-nova-text-muted not-disabled:hover:bg-transparent"
								>
									<Icon icon={tablerX} width="13" height="13" />
									{message("clearSearch")}
								</Button>
							)}
						</div>
					)}
					{subtitle !== undefined && (
						<div className="preview-markdown mt-1 text-sm text-nova-text-secondary">
							<PreviewMarkdown rendering={platformRules.labelMarkdown}>
								{subtitle}
							</PreviewMarkdown>
						</div>
					)}
				</div>
				{accessPhase === "authorized" &&
					searchRun.pending === true &&
					(searchDataFailure ?? (
						<p
							role="status"
							data-search-waiting
							className="text-sm text-nova-text-muted"
						>
							{searchRun.openingMessage && (
								<span className="block">{searchRun.openingMessage}</span>
							)}
							{searchRun.retryOpening ? (
								<Button
									type="button"
									variant="outline"
									onClick={searchRun.retryOpening}
								>
									{message("retrySearchStartingDates")}
								</Button>
							) : searchRun.openingStopped ? null : (
								message("searchGettingReady")
							)}
						</p>
					))}
				{/* With no prompts to check the press can go straight to Results. */}
				{accessPhase === "authorized" &&
					!hasSearchInputs &&
					searchRun.refusal === undefined &&
					searchRun.pending !== true && (
						<Button
							type="button"
							data-search-submit
							onClick={() => submitSearch(searchRun.draft)}
							className="h-auto min-h-11 w-full whitespace-normal break-words rounded-md bg-pv-accent px-4 py-2.5 text-center text-sm font-semibold text-nova-void not-disabled:hover:bg-pv-accent not-disabled:hover:brightness-110"
						>
							<Icon icon={tablerSearch} width="15" height="15" />
							{searchButton}
						</Button>
					)}
				{accessPhase === "authorized" && searchRun.refusal !== undefined && (
					<PreviewDataRefusalPanel
						surface="search"
						reason={searchRun.refusal.reason}
						moduleUuid={moduleUuid}
					/>
				)}
				{accessPhase === "authorized" &&
					hasSearchInputs &&
					searchRun.refusal === undefined &&
					searchRun.pending !== true && (
						<SearchInputForm
							key={`${searchRun.scopeKey}:${current}`}
							clearRef={clearFormRef}
							landmarkLabel={title ?? undefined}
							scopeKey={moduleUuid}
							searchInputs={config?.searchInputs ?? []}
							searchInputGroups={config?.searchInputGroups}
							filter={config?.filter}
							searchCondition={config?.searchCondition}
							caseType={caseType}
							session={searchSession}
							evaluateOnDevice={evaluateSearchScreenXPath}
							environment={searchEnvironment}
							value={searchRun.draft}
							openingAnswers={searchRun.openingAnswers}
							hasPostedErrors={searchRun.hasPostedErrors}
							onPostErrors={searchRun.recordPostErrors}
							widgetAnswers={searchRun.widgetAnswers}
							onChange={searchRun.changeDraft}
							onInterruptedDraft={searchRun.holdDraft}
							onSubmit={submitSearch}
							submitLabel={searchButton}
							localizeValidationMessage={localizeSearchValidationMessage}
							platformRules={platformRules}
							renderRefusal={(reason) => (
								<PreviewDataRefusalPanel
									surface="search"
									reason={reason}
									{...(moduleUuid === undefined ? {} : { moduleUuid })}
								/>
							)}
						/>
					)}
				{state.kind === "invalid-search" && (
					<div
						role="alert"
						className="rounded-lg border border-nova-amber/30 bg-nova-amber/[0.06] p-3"
					>
						<p className="text-sm font-semibold text-nova-text">
							{message("searchNeedsAttention")}
						</p>
						<p className="mt-1 text-sm leading-relaxed text-nova-text-secondary">
							{localizeSearchValidationMessage(state.message)}
						</p>
						<p className="mt-1 text-xs leading-relaxed text-nova-text-muted">
							{state.reason?.kind === "link-history-unavailable"
								? `“${state.reason.field}” searches the “${state.reason.identifier}” link. You can change that search field or try newly created records in an isolated App Test.`
								: state.repair === "inputs"
									? message("retrySearchInformation")
									: "Return to edit mode and review Search settings"}
						</p>
					</div>
				)}
			</div>
		) : null;

	/* The detail's button when the list was opened from the case list menu
	 * entry: Continue and then the route, or Android's Done. */
	const menuItemDetailAction = openedFromCaseListMenuItem
		? caseListMenuItemDetailAction(platformRules)
		: undefined;

	const detailPane = displayedOpenCase !== null && (
		<div className="max-w-lg min-w-0 flex-1">
			<Button
				ref={detailBackRef}
				type="button"
				variant="ghost"
				onClick={closeCaseDetail}
				className="-ml-2 mb-3 gap-1.5 rounded-md px-2 py-1.5 text-[14px] text-nova-violet-bright not-disabled:hover:bg-nova-violet/[0.08] not-disabled:hover:text-nova-violet-bright"
			>
				<Icon icon={tablerChevronLeft} width="15" height="15" />
				<WorkerText message="backToResults" />
			</Button>
			<h1
				data-case-detail-title
				className="mb-4 min-w-0 font-display font-bold text-xl whitespace-normal break-words tracking-tighter text-nova-text [overflow-wrap:anywhere]"
			>
				{caseTitle ?? (displayedOpenCase.case_name || message("case"))}
			</h1>
			<CaseDetailFields
				config={config}
				columns={detailColumns}
				row={displayedOpenCase}
				displayContext={detailDisplayContext}
				search={claimsAtResult}
				recordRead={
					moduleUuid
						? {
								appId,
								moduleUuid,
								blueprint: readDoc,
								caseType: caseType?.name,
								language: language.language,
								caseListConfig: readConfig,
								ancestorDepth: 0,
								parentCase: parentCaseConstraint,
								deviceScoped: true,
								scopeKey: restoreScopeKey,
								search: readsSearchResults && fixedResultCaseIds === undefined,
								positionScreen: "detail",
								searchAnswers: detailAnswers,
								...(detailOpening && {
									resultDetail: {
										...detailOpening,
										previewRun: previewSessionId,
									},
								}),
							}
						: undefined
				}
			/>
			{/* The running app's confirm step ends in Continue: on to the
			 *  case-loading form (or the form menu, when the module has more
			 *  than one). A module with no case-loading form has nowhere to
			 *  continue, so the detail is the end of the road and no button
			 *  renders. Opened from the case list menu entry, Android's detail
			 *  ends in Done, which returns to the list with nothing chosen. */}
			{canContinue &&
				multipleSelection === undefined &&
				(menuItemDetailAction?.kind === "return-to-list" ? (
					<Button
						type="button"
						data-case-detail-done
						onClick={closeCaseDetail}
						className="mt-4 gap-2 rounded-lg bg-pv-accent px-4 text-[14px] font-semibold text-nova-void not-disabled:hover:bg-pv-accent not-disabled:hover:brightness-110"
					>
						<WorkerText message={menuItemDetailAction.message} />
					</Button>
				) : (
					<Button
						type="button"
						onClick={() => proceedWithCase(displayedOpenCase)}
						className="mt-4 gap-2 rounded-lg bg-pv-accent px-4 text-[14px] font-semibold text-nova-void not-disabled:hover:bg-pv-accent not-disabled:hover:brightness-110"
					>
						<WorkerText message="continue" />
						<Icon icon={tablerArrowRight} width="15" height="15" />
					</Button>
				))}
		</div>
	);

	const routeCaseFallbackPane = detailCaseId !== undefined &&
		displayedOpenCase === null &&
		(routeCase === null || routeCaseId === undefined) && (
			<div
				ref={routeFallbackPaneRef}
				data-detail-case-id={detailCaseId}
				className="max-w-lg min-w-0 flex-1"
			>
				<Button
					ref={routeBackRef}
					type="button"
					variant="ghost"
					onClick={closeCaseDetail}
					className="-ml-2 mb-3 gap-1.5 rounded-md px-2 py-1.5 text-[14px] text-nova-violet-bright not-disabled:hover:bg-nova-violet/[0.08] not-disabled:hover:text-nova-violet-bright"
				>
					<Icon icon={tablerChevronLeft} width="15" height="15" />
					<WorkerText message="backToResults" />
				</Button>
				{routeCaseState.kind === "missing" ? (
					<CaseListEmptyNotice
						headingLevel={1}
						title={message("caseUnavailable")}
						description={message("chooseAnotherCase")}
					/>
				) : routeCaseState.kind === "error" &&
					routeCaseState.timeZone !== undefined ? (
					<TimeZoneUnreadableNotice
						headingLevel={1}
						message={routeCaseState.message}
					/>
				) : routeCaseState.kind === "error" ? (
					<CaseListEmptyNotice
						headingLevel={1}
						title={message("caseLoadFailed")}
						description={message("retryCase")}
						tone="error"
						action={{
							label: message("tryAgain"),
							onClick: (trigger) => void retryRouteCaseWithFocus(trigger),
						}}
					/>
				) : routeCaseState.kind === "unauthenticated" ? (
					<SessionEndedNotice
						headingLevel={1}
						description={message("signInCase")}
						onSignIn={() => void signIn()}
					/>
				) : routeCaseState.kind === "data-refused" ? (
					<PreviewDataRefusalPanel
						surface="list"
						reason={routeCaseState.reason}
					/>
				) : (
					<CasesLoading />
				)}
			</div>
		);

	/* Form menu: the running app's post-selection screen for a case-first
	 *  module with more than one case-loading form: the worker picked a case,
	 *  now picks which form to run for it (Follow-up / Close / …). Mirrors
	 *  CommCare resolving the shared case datum and THEN asking for the
	 *  command. Each choice carries the chosen case into the form. */
	const formMenuRead = readPreviewScreen(() =>
		displayedFormMenuCase === null
			? []
			: decideCaseLoadingForms(displayedFormMenuCase, inFlightCaseIds),
	);
	const formMenuDecided =
		formMenuRead.kind === "read" ? formMenuRead.value : [];
	const formMenuHidden = formMenuDecided
		.filter((entry) => entry.visibility === "hidden")
		.map((entry) => ({
			key: entry.form.uuid,
			name:
				(localizedValues.get(
					makeTranslationUnitId("form", entry.form.uuid, "name"),
				) as string | undefined) ?? entry.form.name,
			summary: summarizeFilter(entry.form.displayCondition, {
				...(caseType !== undefined && { currentCaseType: caseType.name }),
				projectProse,
			}),
		}));
	const heldFormMenuChoice = stateBelongsToModule
		? heldChoices?.[0]
		: undefined;
	const formMenuPane = displayedFormMenuCase !== null &&
		heldFormMenuChoice !== undefined && (
			<div className="max-w-lg min-w-0 flex-1">
				{/* Back is a step back: it leaves the menu's history entries for
				 *  the list's, letting the case go, as CommCare's step back pops the
				 *  case (`CommCareSession.stepBack`). The case's details the choice
				 *  went through are no step of the session, and the menu's entry
				 *  replaced them (`holdFormMenu`). */}
				<Button
					ref={formMenuBackRef}
					type="button"
					variant="ghost"
					onClick={() => stepBackOffPreviewHeldMenu(previewSessionId)}
					className="-ml-2 mb-3 gap-1.5 rounded-md px-2 py-1.5 text-[14px] text-nova-violet-bright not-disabled:hover:bg-nova-violet/[0.08] not-disabled:hover:text-nova-violet-bright"
				>
					<Icon icon={tablerChevronLeft} width="15" height="15" />
					<WorkerText message="backToResults" />
				</Button>
				<h1
					data-form-menu-case-title
					className="mb-1 min-w-0 font-display font-bold text-xl whitespace-normal break-words tracking-tighter text-nova-text [overflow-wrap:anywhere]"
				>
					{displayedFormMenuCase.case_name || message("case")}
				</h1>
				{formMenuRead.kind === "refused" ? (
					<PreviewDataRefusalPanel
						surface="menu"
						reason={formMenuRead.refusal.reason}
					/>
				) : (
					<p className="mb-4 text-[13px] text-nova-text-muted">
						{message("chooseCaseTask")}
					</p>
				)}
				<PreviewMenuChoices
					doc={menuSource.doc}
					screen={{ kind: "menu", moduleUuid }}
				>
					{formMenuDecided.map(({ form, visibility, badge }) => {
						const localizedFormName =
							(localizedValues.get(
								generatedWordingId(form.uuid, "formTitle"),
							) as string | undefined) ?? form.name;
						if (visibility === "hidden") return null;
						if (visibility === "pending") {
							return (
								<Skeleton
									key={form.uuid}
									className="h-[58px] w-full rounded-lg"
								/>
							);
						}
						return (
							<PreviewMenuChoice
								key={form.uuid}
								{...menuSource.audioAt(menuSource.doc.forms[form.uuid])}
								label={localizedFormName}
							>
								<Button
									type="button"
									variant="outline"
									onClick={() =>
										void openFormWithCases(
											form.uuid,
											[heldFormMenuChoice],
											true,
										)
									}
									className="group h-auto min-h-11 w-full justify-start gap-3 whitespace-normal rounded-lg border-pv-input-border bg-pv-surface p-3 text-left duration-200 not-disabled:hover:border-pv-input-focus not-disabled:hover:bg-pv-surface not-disabled:hover:text-foreground"
								>
									<PreviewFormChoiceIcon
										form={menuSource.forms[form.uuid] ?? form}
										iconAddress={menuSource.iconAddressAt(
											menuSource.doc.forms[form.uuid],
										)}
									/>
									<span
										data-form-menu-choice-label
										className="min-w-0 flex-1 whitespace-normal break-words text-sm font-medium text-nova-text [overflow-wrap:anywhere]"
									>
										{localizedFormName}
									</span>
									{badge && <Badge variant="muted">{badge}</Badge>}
									<Icon
										icon={tablerArrowRight}
										width="15"
										height="15"
										className="text-nova-text-muted shrink-0"
									/>
								</Button>
							</PreviewMenuChoice>
						);
					})}
				</PreviewMenuChoices>
				<HiddenItemsReveal items={formMenuHidden} />
			</div>
		);
	const multiFormMenuRead = readPreviewScreen(() =>
		multiFormMenuChoices !== undefined ? decideMultiCaseLoadingForms() : [],
	);
	const multiFormMenuDecided =
		multiFormMenuRead.kind === "read" ? multiFormMenuRead.value : [];
	const multiFormMenuHidden = multiFormMenuDecided
		.filter((entry) => entry.visibility === "hidden")
		.map((entry) => ({
			key: entry.form.uuid,
			name:
				(localizedValues.get(
					makeTranslationUnitId("form", entry.form.uuid, "name"),
				) as string | undefined) ?? entry.form.name,
			summary: summarizeFilter(entry.form.displayCondition, {
				...(caseType !== undefined && { currentCaseType: caseType.name }),
				projectProse,
			}),
		}));
	const multiFormMenuCount =
		heldMenu?.recordSelectionCount ?? multiFormMenuChoices?.length ?? 0;
	const multiFormMenuPane = multiFormMenuChoices !== undefined && (
		<div className="max-w-lg min-w-0 flex-1">
			<Button
				ref={formMenuBackRef}
				type="button"
				variant="ghost"
				onClick={() => {
					if (automaticSelection && step === "browse") navigate.back();
					else stepBackOffPreviewHeldMenu(previewSessionId);
				}}
				className="-ml-2 mb-3 gap-1.5 rounded-md px-2 py-1.5 text-[14px] text-nova-violet-bright not-disabled:hover:bg-nova-violet/[0.08] not-disabled:hover:text-nova-violet-bright"
			>
				<Icon icon={tablerChevronLeft} width="15" height="15" />
				<WorkerText
					message={
						automaticSelection && step === "browse" ? "back" : "backToResults"
					}
				/>
			</Button>
			<h1 className="mb-1 min-w-0 font-display font-bold text-xl whitespace-normal break-words tracking-tighter text-nova-text [overflow-wrap:anywhere]">
				{message(
					multiFormMenuCount === 1 ? "selectedCountOne" : "selectedCountMany",
					{ count: multiFormMenuCount },
				)}
			</h1>
			{multiFormMenuRead.kind === "refused" ? (
				<PreviewDataRefusalPanel
					surface="menu"
					reason={multiFormMenuRead.refusal.reason}
				/>
			) : (
				<p className="mb-4 text-[13px] text-nova-text-muted">
					{message("chooseCasesForm")}
				</p>
			)}
			<PreviewMenuChoices
				doc={menuSource.doc}
				screen={{ kind: "menu", moduleUuid }}
			>
				{multiFormMenuDecided.map(({ form, visibility, badge }) => {
					const localizedFormName =
						(localizedValues.get(generatedWordingId(form.uuid, "formTitle")) as
							| string
							| undefined) ?? form.name;
					if (visibility === "hidden") return null;
					if (visibility === "pending") {
						return (
							<Skeleton
								key={form.uuid}
								className="h-[58px] w-full rounded-lg"
							/>
						);
					}
					return (
						<PreviewMenuChoice
							key={form.uuid}
							{...menuSource.audioAt(menuSource.doc.forms[form.uuid])}
							label={localizedFormName}
						>
							<Button
								type="button"
								variant="outline"
								onClick={() =>
									void openFormWithCases(
										form.uuid,
										multiFormMenuChoices,
										true,
										choiceStep(),
										false,
										heldMenu?.recordSelection,
										heldMenu?.recordSelectionCount,
									)
								}
								className="group h-auto min-h-11 w-full justify-start gap-3 whitespace-normal rounded-lg border-pv-input-border bg-pv-surface p-3 text-left duration-200 not-disabled:hover:border-pv-input-focus not-disabled:hover:bg-pv-surface not-disabled:hover:text-foreground"
							>
								<PreviewFormChoiceIcon
									form={menuSource.forms[form.uuid] ?? form}
									iconAddress={menuSource.iconAddressAt(
										menuSource.doc.forms[form.uuid],
									)}
								/>
								<span className="min-w-0 flex-1 whitespace-normal break-words text-sm font-medium text-nova-text [overflow-wrap:anywhere]">
									{localizedFormName}
								</span>
								{badge && <Badge variant="muted">{badge}</Badge>}
								<Icon
									icon={tablerArrowRight}
									width="15"
									height="15"
									className="shrink-0 text-nova-text-muted"
								/>
							</Button>
						</PreviewMenuChoice>
					);
				})}
			</PreviewMenuChoices>
			<HiddenItemsReveal items={multiFormMenuHidden} />
		</div>
	);

	const resultsPane = (
		<div className="flex-1 min-w-0">
			<div className="mb-3 flex min-w-0 items-baseline gap-3">
				<h1
					ref={resultsTitleRef}
					tabIndex={-1}
					data-results-title
					className="min-w-0 flex-1 font-display font-bold text-xl whitespace-normal break-words tracking-tighter text-nova-text [overflow-wrap:anywhere]"
				>
					{mod.name}
				</h1>
				{state.kind === "rows" && (
					<>
						<span
							data-results-count
							aria-hidden="true"
							className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-nova-text-muted"
						>
							{visibleResultCount}
							{/* Trailing, always-reserved spinner slot. The count text must
							 *  stay the span's FIRST flex item: the row aligns by baseline,
							 *  and a flex container's baseline comes from its first item:
							 *  an SVG's baseline is its bottom edge (~2px off the text
							 *  baseline), so a leading or unmounting spinner bounces the
							 *  count vertically every time fetching toggles. */}
							<Icon
								icon={tablerLoader2}
								width="12"
								height="12"
								className={fetching ? "animate-spin" : "invisible"}
							/>
						</span>
						<span
							role="status"
							aria-live="polite"
							aria-atomic="true"
							className="sr-only"
						>
							{fetching ? message("updatingCases") : announcedResultCount}
						</span>
					</>
				)}
			</div>
			{unavailableEndpointCaseId !== undefined && (
				<p role="alert" className="mb-4 text-sm text-nova-text-secondary">
					Search couldn't select case “{unavailableEndpointCaseId}” from this
					link.
				</p>
			)}
			{platformRules.caseListDeviceLookup &&
				(step === "browse" || step === "results") &&
				accessPhase === "authorized" &&
				config?.deviceLookup && (
					<div className="mb-4 space-y-1">
						{handoff.link ? (
							<a
								href={handoff.link}
								target="_blank"
								rel="noreferrer"
								className="text-nova-violet underline"
							>
								{config.deviceLookup.label}
							</a>
						) : (
							<Button
								type="button"
								variant="outline"
								disabled={
									!handoff.available ||
									handoff.pending ||
									activeLookupSetup === undefined
								}
								onClick={requestLookup}
							>
								{config.deviceLookup.icon !== undefined && (
									<ProjectMediaImage
										assetId={config.deviceLookup.icon}
										alt=""
										className="size-5 shrink-0 object-contain"
									/>
								)}
								{config.deviceLookup.label}
							</Button>
						)}
						{!handoff.available && (
							<p className="text-sm text-nova-text-muted">
								Open Preview on an Android device with the Nova companion to use
								this lookup.
							</p>
						)}
						{lookupCasesFailed && (
							<CasesLoadFailureNotice
								onRetry={deviceCaseLoad.retry}
								deviceCasesFailed
							/>
						)}
						{lookupTablesFailed && (
							<CaseListEmptyNotice
								title="Lookup data couldn’t load"
								description="Try again to load the choices this lookup uses."
								tone="error"
								action={{
									label: message("tryAgain"),
									onClick: retryLookupData,
								}}
							/>
						)}
						{handoff.error && <p role="alert">{handoff.error}</p>}
						{lookupMatchesHere && (activeLookup || filterText === "") && (
							<Button
								type="button"
								variant="ghost"
								onClick={() => {
									setLookupMatch(undefined);
									setLookupUsesText(undefined);
									setFilterBox(UNEDITED_FILTER_BOX);
								}}
							>
								{message("clearFilter")}
							</Button>
						)}
					</div>
				)}
			{step === "results" && hasSearchInputs && (
				<Button
					type="button"
					variant="ghost"
					data-search-again
					onClick={() => {
						cancelSearchFocus();
						pendingSearchFocus.current = onNewFocusIntent(cancelSearchFocus);
						searchAgain();
					}}
					className="-ml-2 mb-4 gap-1.5 rounded-md px-2 py-1.5 text-[14px] text-nova-violet-bright not-disabled:hover:bg-nova-violet/[0.08] not-disabled:hover:text-nova-violet-bright"
				>
					<Icon icon={tablerChevronLeft} width="15" height="15" />
					{message("searchAgain")}
				</Button>
			)}
			{/* A table used only when sending the request can fail while
			 * the prompts are still available for editing. */}
			{deviceValues.kind === "lookup-failed" &&
				searchRun.pending !== true &&
				searchDataFailure}
			{/* Results that open on the default search wait with the Search
			 * screen, which opens only once what it reads has arrived: Formplayer
			 * builds the screen's query manager before the automatic search runs
			 * (`QueryScreen.init`), so no search runs before its choice lists are
			 * judged. */}
			{searchPane === null &&
				(step === "results" || (step === "browse" && searchActionIsRelevant)) &&
				accessPhase === "authorized" &&
				searchRun.pending === true &&
				(searchDataFailure ?? (
					<p
						role="status"
						data-search-waiting
						className="mb-4 text-sm text-nova-text-muted"
					>
						{searchRun.openingMessage && (
							<span className="block">{searchRun.openingMessage}</span>
						)}
						{searchRun.retryOpening ? (
							<Button
								type="button"
								variant="outline"
								onClick={searchRun.retryOpening}
							>
								{message("retrySearchStartingDates")}
							</Button>
						) : searchRun.openingStopped ? null : (
							message("searchGettingReady")
						)}
					</p>
				))}
			{alwaysRegisterAction !== undefined &&
				(platformRules.searchResultListActions ||
					(readsList && !readsSearchResults)) &&
				step !== "search" &&
				step !== "waiting" && (
					<PreviewMenuChoice
						listRecording
						label={alwaysRegisterAction.label}
						audioLabel={alwaysRegisterAction.audioLabel}
						audioAddress={alwaysRegisterAction.audioAddress}
					>
						<Button
							type="button"
							variant="outline"
							data-case-list-register
							onClick={alwaysRegisterAction.onClick}
							className="mb-4 max-w-full self-start"
						>
							{platformRules.caseListActionMedia === "shown" && (
								<PreviewNavigationIcon
									assetId={alwaysRegisterAction.icon}
									address={alwaysRegisterAction.iconAddress}
									loadWithScreen
									className="size-6 shrink-0 rounded-md object-cover"
									fallback={<Icon icon={tablerPlus} width="16" height="16" />}
								/>
							)}
							{alwaysRegisterAction.label}
						</Button>
					</PreviewMenuChoice>
				)}
			{/* A Search screen with no field to fill in that refused data the
			 * device lacks as it opened holds no search: its hidden values were
			 * never worked out, so the action shows the refusal a press meets on
			 * a device rather than searching without them. */}
			{zeroInputSearchActionIsRelevant &&
				step === "browse" &&
				searchRun.refusal !== undefined && (
					<PreviewDataRefusalPanel
						surface="search"
						reason={searchRun.refusal.reason}
						moduleUuid={moduleUuid}
					/>
				)}
			{zeroInputSearchActionIsRelevant &&
				step === "browse" &&
				searchRun.refusal === undefined && (
					<Button
						type="button"
						onClick={() => {
							submitSearch(searchRun.draft);
							focusNextFrame(() => resultsTitleRef.current);
						}}
						className="mb-4 h-auto min-h-11 max-w-full gap-2 whitespace-normal break-words rounded-lg bg-pv-accent px-4 py-2.5 text-center text-[14px] font-semibold text-nova-void not-disabled:hover:bg-pv-accent not-disabled:hover:brightness-110 [overflow-wrap:anywhere]"
					>
						<Icon icon={tablerSearch} width="16" height="16" />
						{searchButton}
					</Button>
				)}
			{((state.kind === "rows" && loadedRows.length > 0) ||
				emptyFrame ||
				(frameBrowse && !unqueried)) && (
				<div className="mb-3">
					{sortOptions.length > 0 && (
						<div className="mb-2 flex justify-end">
							<CaseListSortMenu
								options={sortOptions}
								nameOf={(option) =>
									option.column.kind === "independent-calculation"
										? option.column.header
										: caseColumnLabel(
												option.column,
												caseType.properties,
												projectProse,
											)
								}
								onPick={pickSort}
							/>
						</div>
					)}
					<ListFilterBox
						value={filterText}
						onSubmit={emptyFrame ? requestFrameList : undefined}
						onChange={(text) => {
							requestFrameList();
							if (lookupFrame && lookupRun)
								setLookupUsesText({ frame: lookupFrame, run: lookupRun });
							setFilterBox({ text, edited: true });
							if (lookupFrame && text !== filterText) choosePage(0);
							const sortAfter = caseListSortAfterFilterText(
								sortChoice,
								platformRules.sortMenu,
							);
							if (text !== filterText && sortAfter !== sortChoice)
								chooseSort(sortAfter);
						}}
						resultCount={filterActive ? matchingFilterCount : undefined}
						scope={pageLocalFilter ? "page" : "results"}
					/>
					{pageLocalFilter && (
						<p className="mt-2 text-xs leading-relaxed text-nova-text-muted">
							{message("pageFilterScope", {
								count: caseCount(loadedRows.length),
							})}
						</p>
					)}
				</div>
			)}
			{multipleSelection !== undefined &&
				state.kind === "rows" &&
				filteredRows.length > 0 && (
					<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
						<p className="text-sm text-nova-text-secondary">
							{message("chooseCases")}
						</p>
						<Button
							type="button"
							variant="outline"
							onClick={chooseVisibleCases}
							disabled={fetching || validatingSelection}
						>
							{message("chooseAllShown")}
						</Button>
					</div>
				)}
			{outsideRestoreCount !== undefined && state.kind === "rows" && (
				<RestoreScopeNote count={outsideRestoreCount} worker={previewWorker} />
			)}
			{resultsReadHere && viewerPosition.status !== "sharing" && (
				<HereLocationNote
					status={viewerPosition.status}
					onShare={viewerPosition.share}
				/>
			)}
			{config &&
				state.kind === "rows" &&
				deviceValues.kind !== "unavailable" && (
					<CaseMap
						config={config}
						platform={platform}
						confirmed={caseListMapConfirmed}
						rows={filteredRows}
						context={resultsDisplayContext}
						onOpenCase={handleOpenCase}
					/>
				)}
			<ResultsBody
				emptyFrame={emptyFrame}
				state={
					/* The device's cases the search reads didn't load: the
					 * Results can't be read until they do. */
					deviceValues.kind === "unavailable" ||
					(actionWaitsForCases && deviceCaseLoad.status === "error")
						? CASES_LOAD_FAILED
						: state
				}
				unfilteredCountState={unfilteredCountState}
				authoredMatchingCount={authoredMatchingCount}
				outsideRestoreCount={outsideRestoreCount}
				previewWorker={previewWorker}
				fetching={fetching}
				onRetryCases={
					retryDeviceCases !== undefined
						? retryDeviceCasesWithFocus
						: retryCasesWithFocus
				}
				deviceCasesFailed={
					deviceValues.kind === "unavailable" ||
					(actionWaitsForCases && deviceCaseLoad.status === "error")
				}
				onRetryCount={retryCountWithFocus}
				onSignIn={() => void signIn()}
				rows={filteredRows}
				groups={tileCards}
				filterActive={filterActive}
				pageLocalFilter={pageLocalFilter}
				visibleColumns={visibleColumns}
				lookupHeading={
					lookupMatchesHere?.hasStrengths
						? config?.deviceLookup?.resultHeading
						: undefined
				}
				tile={resultsTileLayout}
				caseProperties={caseType.properties}
				columnDisplayContext={resultsDisplayContext}
				emptyResultContext={resultsContext}
				workerEmptyText={
					(platformRules.caseListDetailWording ? noItemsWording : undefined) ??
					ownWording.emptyText
				}
				parentScoped={parentCaseConstraint !== undefined}
				canEdit={canEdit}
				searchErrorShown={hasSearchInputs && searchActionIsRelevant}
				noMatchesAction={noMatchesAction}
				rowAction={rowAction}
				onOpenCase={handleOpenCase}
				selection={
					!manualMultipleSelection
						? undefined
						: {
								selectedCaseIds,
								onToggle: toggleMultipleCase,
								maximum: selectionMaximum,
							}
				}
				busy={fetching || validatingSelection}
			/>
			{manualMultipleSelection && (
				<MultiSelectionTray
					choices={selectedChoices}
					maximum={selectionMaximum}
					blocker={selectionBlocker}
					reviewMessage={
						selectionAnnouncement?.message === "selectionUnavailable"
							? message("selectionUnavailable")
							: undefined
					}
					reviewOpen={reviewSelection}
					onReviewOpenChange={setReviewSelection}
					onClear={() => {
						storedManualSelection.current = undefined;
						setSelectedChoices([]);
						setSelectionAnnouncement(undefined);
						setReviewSelection(false);
					}}
					onRemove={(caseId) => {
						if (validatingSelection) return;
						const next = selectedChoices.filter(
							(choice) => choice.caseId !== caseId,
						);
						void saveManualSelection(
							{ kind: "choose", caseId, checked: false },
							next,
							() =>
								announce(
									next.length === 1 ? "selectedCountOne" : "selectedCountMany",
									{ count: next.length },
								),
						);
					}}
					onContinue={continueWithSelectedCases}
					continueText={
						(platformRules.caseListDetailWording ? selectWording : undefined) ??
						ownWording.continueText
					}
					validating={validatingSelection}
				/>
			)}
			{multipleSelection !== undefined && (
				<p className="sr-only" role="status" aria-live="polite">
					{selectionAnnouncement &&
						message(selectionAnnouncement.message, {
							...selectionAnnouncement.values,
							...(selectionAnnouncement.values?.name === "" && {
								name: message("thisCase"),
							}),
						})}
				</p>
			)}
			{state.kind === "rows" && pagedUnitTotal > settledPageSize && (
				<nav
					aria-label={message("resultsPages")}
					className="mt-4 flex flex-wrap items-center justify-between gap-3"
				>
					<p className="text-xs text-nova-text-muted">{pagerSummary}</p>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							variant="outline"
							disabled={fetching || settledPageOffset === 0}
							onClick={() => choosePage(settledPageIndex - 1)}
							className=""
						>
							{message("previous")}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={fetching || pageEnd >= pagedUnitTotal}
							onClick={() => choosePage(settledPageIndex + 1)}
							className=""
						>
							<WorkerText message="next" />
						</Button>
					</div>
				</nav>
			)}
			{state.kind === "rows" &&
				filteredRows.length > 0 &&
				rowAction !== "none" && (
					<p className="mt-2.5 text-xs text-nova-text-muted">
						{rowAction === "detail"
							? message("chooseCaseDetails")
							: message("chooseCaseContinue")}
					</p>
				)}
		</div>
	);

	/* Right-hand pane priority mirrors the running app's screen stack: the
	 * form menu (post-selection) sits above the detail confirm, which sits
	 * above the results list. */
	const onSubScreen =
		multiFormMenuChoices !== undefined ||
		displayedFormMenuCase !== null ||
		displayedOpenCase !== null ||
		detailCaseId !== undefined;
	/* A read Core makes as this screen loads that refuses data the device
	 * lacks stops it on a phone: the Search action's condition stops the list,
	 * and a Search screen's starting or hidden value stops the search, which a
	 * menu that opens on its search or its results meets at once. A list that
	 * opens first keeps its cases, and its Search pane shows the refusal. */
	const screenRefusal =
		step !== "search" && formActionRead.kind === "refused"
			? { surface: "list" as const, refusal: formActionRead.refusal }
			: searchActionRead.kind === "refused"
				? { surface: "list" as const, refusal: searchActionRead.refusal }
				: searchRun.refusal !== undefined &&
						step !== "browse" &&
						step !== "waiting"
					? { surface: "search" as const, refusal: searchRun.refusal }
					: undefined;
	if (screenRefusal !== undefined)
		return (
			<ContentFrame ref={containerRef} width="5xl" className="px-6 pt-6 pb-24">
				<PreviewDataRefusalPanel
					surface={screenRefusal.surface}
					reason={screenRefusal.refusal.reason}
					moduleUuid={moduleUuid}
				/>
			</ContentFrame>
		);

	return (
		<>
			{pinnedTile !== undefined && <PinnedCaseTile pinned={pinnedTile} />}
			<ContentFrame ref={containerRef} width="5xl" className="px-6 pt-6 pb-24">
				{selectsForParentRequest && (
					<Button
						type="button"
						variant="ghost"
						onClick={cancelParentCaseSelection}
						className="-ml-2 mb-3 gap-1.5 rounded-md px-2 py-1.5 text-[14px] text-nova-violet-bright not-disabled:hover:bg-nova-violet/[0.08] not-disabled:hover:text-nova-violet-bright"
					>
						<Icon icon={tablerChevronLeft} width="15" height="15" />
						<WorkerText message="back" />
					</Button>
				)}
				<div
					ref={surfaceRef}
					className={`flex gap-5 ${split ? "flex-row items-start" : "flex-col"}`}
				>
					{/* Stacked + a sub-screen open = the narrow experience: the
					 *  sub-screen takes the whole canvas, search waits behind Back. */}
					{(split || !onSubScreen) && searchPane}
					{step === "search" && !onSubScreen ? null : multiFormMenuChoices !==
						undefined ? (
						multiFormMenuPane
					) : displayedFormMenuCase !== null ? (
						formMenuPane
					) : displayedOpenCase !== null ? (
						detailPane
					) : detailCaseId !== undefined ? (
						routeCaseFallbackPane
					) : automaticSelection &&
						state.kind === "rows" &&
						(!openedFromCaseListMenuItem ||
							automaticSelectionCount > selectionMaximum) ? (
						automaticSelectionCount > selectionMaximum ? (
							<CaseListEmptyNotice
								headingLevel={1}
								title={message("automaticSelectionTooMany", {
									count: automaticSelectionCount,
									maximum: selectionMaximum,
								})}
								description={message("automaticSelectionUnavailable")}
								tone="error"
							/>
						) : automaticSelectionFailure === selectionScopeKey ? (
							<CaseListEmptyNotice
								headingLevel={1}
								title={message("automaticSelectionFailed")}
								description={message("automaticSelectionUnavailable")}
								tone="error"
							/>
						) : (
							<CasesLoading />
						)
					) : (
						resultsPane
					)}
				</div>
			</ContentFrame>
		</>
	);
}

// ── Results body ──────────────────────────────────────────────────

/** What a list that shows `here()` says while the browser shares no
 *  position, with the one step that can change it. */
function HereLocationNote({
	status,
	onShare,
}: {
	readonly status: Exclude<ViewerPositionStatus, "sharing">;
	readonly onShare: () => void;
}) {
	const message = useWorkerMessage();
	const copy =
		status === "refused"
			? { text: message("hereColumnsRefused"), action: undefined }
			: status === "unsupported"
				? { text: message("hereColumnsUnsupported"), action: undefined }
				: status === "unavailable"
					? {
							text: message("hereColumnsUnavailable"),
							action: message("tryAgain"),
						}
					: {
							text: message("hereColumnsWaiting"),
							action: message("shareYourLocation"),
						};
	return (
		<div
			data-here-location-note={status}
			className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs leading-relaxed text-nova-text-muted"
		>
			<p className="flex min-w-0 flex-1 basis-64 items-start gap-2">
				<Icon
					icon={tablerCurrentLocation}
					width="14"
					height="14"
					className="mt-0.5 shrink-0"
					aria-hidden
				/>
				<span>{copy.text}</span>
			</p>
			{copy.action !== undefined && (
				<Button type="button" variant="outline" onClick={onShare}>
					{copy.action}
				</Button>
			)}
		</div>
	);
}

/** The list's loading arm: shown before the first settle and while a
 *  stale-empty view revalidates. */
function CasesLoading() {
	return (
		<div
			role="status"
			aria-live="polite"
			aria-atomic="true"
			className="flex items-center justify-center gap-2 py-12 text-sm text-nova-text-secondary"
		>
			<Icon
				icon={tablerLoader2}
				width="16"
				height="16"
				className="animate-spin"
				aria-hidden="true"
			/>
			<WorkerText message="loadingCases" />
		</div>
	);
}

/** Results, with the list's own empty text above an empty result where the
 *  platform draws it: Web Apps shows the worker that text on any empty list,
 *  and the author's notice stays beneath it. */
function ResultsBody({
	workerEmptyText,
	emptyFrame,
	...props
}: Parameters<typeof ResultsContent>[0] & {
	readonly workerEmptyText?: string;
	readonly emptyFrame: boolean;
}) {
	const message = useWorkerMessage();
	const stopped = emptyFrame && props.state.kind === "idle";
	const content = stopped ? (
		<CaseListEmptyNotice
			title={message("noCasesToShow")}
			description={message("filterAfterUnavailableCase")}
		/>
	) : (
		<ResultsContent {...props} />
	);
	if (
		workerEmptyText === undefined ||
		(!stopped && (props.state.kind !== "empty" || props.fetching))
	)
		return content;
	return (
		<div className="flex flex-col gap-3">
			<p
				className="text-sm text-nova-text-secondary"
				data-testid="case-list-empty-text"
			>
				{workerEmptyText}
			</p>
			{content}
		</div>
	);
}

function ResultsContent({
	state,
	unfilteredCountState,
	authoredMatchingCount,
	outsideRestoreCount,
	previewWorker,
	fetching,
	onRetryCases,
	onRetryCount,
	onSignIn,
	rows,
	groups,
	filterActive,
	pageLocalFilter,
	visibleColumns,
	lookupHeading,
	tile,
	caseProperties,
	columnDisplayContext,
	emptyResultContext,
	parentScoped,
	canEdit,
	searchErrorShown,
	noMatchesAction,
	rowAction,
	onOpenCase,
	selection,
	busy,
	deviceCasesFailed,
}: {
	readonly state: ReturnType<typeof useCases>["state"];
	/** Complete case-type population, before Results/search conditions. Keeping
	 * the loading/error arms prevents the copy from guessing before it settles. */
	readonly unfilteredCountState: ReturnType<typeof useCaseCount>["state"];
	readonly authoredMatchingCount: number | undefined;
	/** Cases of this type the project holds that this worker would not. */
	readonly outsideRestoreCount: number | undefined;
	readonly previewWorker: PreviewWorkerLabel;
	readonly fetching: boolean;
	readonly onRetryCases: () => Promise<void>;
	readonly onRetryCount: () => Promise<void>;
	readonly onSignIn: () => void;
	/** Rows after the list filter box's narrowing. */
	readonly rows: readonly CaseRowWithCalculated[];
	/** Present exactly when the list is grouped: the cards the rows above make. */
	readonly groups: readonly TileGroupCard<CaseRowWithCalculated>[] | undefined;
	readonly filterActive: boolean;
	readonly pageLocalFilter: boolean;
	readonly visibleColumns: CaseListConfig["columns"];
	readonly lookupHeading: string | undefined;
	/** Present when the case list is laid out as a tile; absent keeps rows. */
	readonly tile: ResultsTileLayout | undefined;
	readonly caseProperties: readonly CaseProperty[];
	readonly columnDisplayContext: ColumnDisplayContext;
	/** Why an empty server result may differ from a truly empty case type. */
	readonly emptyResultContext: CaseQueryConstraintContext;
	/** The reachable population is limited to one selected parent's direct cases. */
	readonly parentScoped: boolean;
	readonly canEdit: boolean;
	readonly searchErrorShown: boolean;
	/** The Register action an empty search offers, when the module has a
	 * no-matches registration form and this search found nothing. */
	readonly noMatchesAction: NoMatchesAction | undefined;
	readonly rowAction: "detail" | "form" | "none";
	readonly onOpenCase: (
		row: CaseRowWithCalculated,
		trigger: HTMLButtonElement,
	) => void;
	readonly selection: MultipleResultSelection | undefined;
	readonly busy: boolean;
	/** The device's cases the search reads didn't load. */
	readonly deviceCasesFailed: boolean;
}) {
	const message = useWorkerMessage();
	if (state.kind === "idle" || state.kind === "loading") {
		return <CasesLoading />;
	}

	/* The server cannot read the worker's time zone, which the list's dates
	 * are read in: reading again finds the same, so it says what to change
	 * and offers no Try again. */
	if (state.kind === "error" && state.timeZone !== undefined)
		return <TimeZoneUnreadableNotice message={state.message} />;
	if (state.kind === "error") {
		return (
			<CasesLoadFailureNotice
				onRetry={onRetryCases}
				deviceCasesFailed={deviceCasesFailed}
			/>
		);
	}
	/* The list's filter, a column, its order or its search reads data the
	 * worker's device lacks (a place key of a worker assigned nowhere): the
	 * list stops on a phone, so Preview shows why in its place. */
	if (state.kind === "data-refused") {
		return <PreviewDataRefusalPanel surface="list" reason={state.reason} />;
	}
	if (state.kind === "invalid-search") {
		return searchErrorShown ? (
			<CaseListEmptyNotice
				title={
					state.repair === "inputs"
						? message("changeSearch")
						: "Search settings need attention"
				}
				description={
					state.repair === "inputs"
						? message("changeSearchInformation")
						: "An app editor needs to review Search settings"
				}
			/>
		) : (
			<CaseListEmptyNotice
				title={message("searchNeedsAttention")}
				description={`${state.message.replace(/[.!?]+$/, "")}. Return to edit mode and review Search settings`}
				tone="warning"
			/>
		);
	}

	if (isPreviewUnavailable(state)) {
		return (
			<CaseListEmptyNotice
				title={
					state.kind === "persona-unavailable"
						? "Choose who Preview runs as"
						: "Choose how Preview runs"
				}
				description={state.message}
				tone="warning"
			/>
		);
	}

	if (state.kind === "unauthenticated") {
		return (
			<SessionEndedNotice
				description={message("signInCases")}
				onSignIn={onSignIn}
			/>
		);
	}

	if (state.kind === "empty") {
		// A retained empty result belongs to the previous request until the
		// authoritative action settles, so do not guess its new cause mid-fetch.
		if (fetching) {
			return <CasesLoading />;
		}
		// An authored registration action is admitted by the settled worker
		// search, including the first record and an empty restored population.
		// Population diagnostics must not hide that available next task.
		if (noMatchesAction !== undefined) {
			return <NoMatchNotice action={noMatchesAction} />;
		}
		// The RESTORE first, because every cause below it is read off a
		// TENANT-wide count and would misattribute. Left later in the chain,
		// an empty restore over a populated project reports "no case data" or
		// blames the worker's Search values — beside a note on the same screen
		// saying the project holds hundreds of these cases.
		if (outsideRestoreCount !== undefined && outsideRestoreCount > 0) {
			const copy = restoreScopeEmptyCopy(outsideRestoreCount, previewWorker);
			return (
				<CaseListEmptyNotice
					title={copy.title}
					description={copy.description}
				/>
			);
		}
		// An unconstrained empty query is an unfiltered population read of what
		// the caller asked for, so with no restore in play it proves no cases
		// exist without waiting for the sibling count. The restore arm above is
		// what keeps that inference honest once a device scope narrows it.
		if (emptyResultContext === "unconstrained") {
			return <NoCaseDataNotice canEdit={canEdit} parentScoped={parentScoped} />;
		}
		if (
			emptyResultContext === "worker-search" &&
			authoredMatchingCount !== undefined &&
			authoredMatchingCount > 0
		) {
			return <NoMatchNotice action={noMatchesAction} />;
		}
		if (
			unfilteredCountState.kind === "idle" ||
			unfilteredCountState.kind === "loading"
		) {
			return <CasesLoading />;
		}
		if (unfilteredCountState.kind === "unauthenticated") {
			return (
				<SessionEndedNotice
					description={message("signInCases")}
					onSignIn={onSignIn}
				/>
			);
		}
		if (unfilteredCountState.kind === "error") {
			return <CaseCountFailureNotice onRetry={onRetryCount} />;
		}
		if (unfilteredCountState.count === 0) {
			return <NoCaseDataNotice canEdit={canEdit} parentScoped={parentScoped} />;
		}
		if (emptyResultContext === "worker-search") {
			return authoredMatchingCount === 0 ? (
				<AvailabilityConditionsEmptyNotice />
			) : (
				<CaseListEmptyNotice
					title={message("noSearchCases")}
					description={
						canEdit
							? message("reviewSearchAvailability")
							: message("askReviewSearchAvailability")
					}
				/>
			);
		}
		if (emptyResultContext === "authored-rules") {
			return <AvailabilityConditionsEmptyNotice />;
		}
		return <NoCaseDataNotice canEdit={canEdit} parentScoped={parentScoped} />;
	}

	if (rows.length === 0) {
		if (filterActive) {
			return (
				<CaseListEmptyNotice
					title={
						pageLocalFilter
							? message("noPageFilterMatches")
							: message("noFilterMatches")
					}
					description={
						pageLocalFilter
							? message("retryPageFilter")
							: message("retryFilter")
					}
				/>
			);
		}
		if (emptyResultContext === "worker-search") {
			return <NoMatchNotice action={noMatchesAction} />;
		}
		if (emptyResultContext === "authored-rules") {
			return <AvailabilityConditionsEmptyNotice />;
		}
		return (
			<CaseListEmptyNotice
				title={message("noCasesToShow")}
				description={message("retryResults")}
			/>
		);
	}

	return (
		<div>
			{tile === undefined ? (
				<ResultsTable
					rows={rows}
					visibleColumns={visibleColumns}
					lookupHeading={lookupHeading}
					caseProperties={caseProperties}
					columnDisplayContext={columnDisplayContext}
					rowAction={rowAction}
					onOpenCase={onOpenCase}
					selection={selection}
					busy={busy}
				/>
			) : (
				<ResultsTiles
					rows={rows}
					groups={groups}
					tile={tile}
					caseProperties={caseProperties}
					columnDisplayContext={columnDisplayContext}
					rowAction={rowAction}
					onOpenCase={onOpenCase}
					selection={selection}
					busy={busy}
				/>
			)}
		</div>
	);
}

interface MultipleResultSelection {
	readonly selectedCaseIds: ReadonlySet<string>;
	readonly onToggle: (row: CaseRowWithCalculated) => void;
	readonly maximum: number;
}

function MultiSelectionTray({
	choices,
	maximum,
	blocker,
	reviewMessage,
	reviewOpen,
	onReviewOpenChange,
	onClear,
	onRemove,
	onContinue,
	continueText,
	validating,
}: {
	readonly choices: readonly PreviewCaseChoice[];
	readonly maximum: number;
	readonly blocker: string | undefined;
	readonly reviewMessage: string | undefined;
	readonly reviewOpen: boolean;
	readonly onReviewOpenChange: (open: boolean) => void;
	readonly onClear: () => void;
	readonly onRemove: (caseId: string) => void;
	readonly onContinue: () => void | Promise<void>;
	/** The list's own Continue label, where the platform draws it. */
	readonly continueText?: string;
	readonly validating: boolean;
}) {
	const message = useWorkerMessage();
	const [page, setPage] = useState(0);
	const lastPage = Math.max(
		0,
		Math.ceil(choices.length / CASE_LIST_PAGE_SIZE) - 1,
	);
	const shownPage = Math.min(page, lastPage);
	const start = shownPage * CASE_LIST_PAGE_SIZE;
	const end = Math.min(choices.length, start + CASE_LIST_PAGE_SIZE);
	const setReviewOpen = (open: boolean) => {
		if (open) setPage(0);
		onReviewOpenChange(open);
	};
	return (
		<>
			<div className="sticky bottom-3 z-popover mt-4 rounded-xl border border-pv-input-border bg-pv-surface/95 p-3 shadow-elevated backdrop-blur-md">
				<div className="flex flex-wrap items-center gap-2">
					<div className="min-w-0 flex-1">
						<p className="text-sm font-semibold text-nova-text">
							{message(
								choices.length === 1 ? "selectedCountOne" : "selectedCountMany",
								{ count: choices.length },
							)}
						</p>
						<p className="text-xs text-nova-text-muted">
							{message("upToCases", {
								count: message(
									maximum === 1 ? "caseCountOne" : "caseCountMany",
									{ count: maximum },
								),
							})}
						</p>
					</div>
					<Button
						type="button"
						variant="outline"
						disabled={choices.length === 0}
						onClick={() => setReviewOpen(true)}
					>
						{message("reviewSelectedCases")}
					</Button>
					<Button
						type="button"
						disabled={blocker !== undefined || validating}
						onClick={() => void onContinue()}
						className="bg-pv-accent text-nova-void not-disabled:hover:bg-pv-accent not-disabled:hover:brightness-110"
					>
						{!validating && continueText !== undefined ? (
							continueText
						) : (
							<WorkerText message={validating ? "checkingCases" : "continue"} />
						)}
					</Button>
				</div>
				{blocker !== undefined && (
					<p
						id="multi-case-selection-blocker"
						className="mt-2 text-xs font-medium text-nova-text-secondary"
					>
						{blocker}
					</p>
				)}
				{reviewMessage !== undefined && (
					<p className="mt-2 text-xs text-nova-text-secondary">
						{reviewMessage}
					</p>
				)}
			</div>

			<Dialog open={reviewOpen} onOpenChange={setReviewOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{message("selectedCases")}</DialogTitle>
						<DialogDescription>{message("selectionOrder")}</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<ol className="m-0 list-none divide-y divide-nova-violet/[0.08] p-0">
							{choices.slice(start, end).map((choice, index) => (
								<li
									key={choice.caseId}
									className="flex min-h-11 items-center gap-3 py-2"
								>
									<span className="w-6 shrink-0 text-right text-xs tabular-nums text-nova-text-muted">
										{start + index + 1}
									</span>
									<span className="min-w-0 flex-1 break-words text-sm text-nova-text">
										{choice.caseName || message("case")}
									</span>
									<Button
										type="button"
										variant="ghost"
										size="icon"
										aria-label={message("removeCase", {
											name: choice.caseName || message("thisCase"),
										})}
										disabled={validating}
										onClick={() => onRemove(choice.caseId)}
									>
										<Icon icon={tablerX} />
									</Button>
								</li>
							))}
						</ol>
						{lastPage > 0 && (
							<nav
								aria-label={message("selectedCases")}
								className="mt-3 flex items-center justify-between gap-3"
							>
								<p className="text-xs text-nova-text-muted">
									{message("showingResults", { count: `${start + 1}–${end}` })}
								</p>
								<div className="flex items-center gap-2">
									<Button
										type="button"
										variant="outline"
										disabled={validating || shownPage === 0}
										onClick={() => setPage(shownPage - 1)}
									>
										<WorkerText message="previous" />
									</Button>
									<Button
										type="button"
										variant="outline"
										disabled={validating || shownPage === lastPage}
										onClick={() => setPage(shownPage + 1)}
									>
										<WorkerText message="next" />
									</Button>
								</div>
							</nav>
						)}
					</DialogBody>
					<DialogFooter>
						<Button
							type="button"
							variant="ghost"
							disabled={validating || choices.length === 0}
							onClick={onClear}
						>
							<WorkerText message="clearCaseSelection" />
						</Button>
						<Button
							type="button"
							variant="outline"
							onClick={() => onReviewOpenChange(false)}
						>
							<WorkerText message="backToResults" />
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}

// ── No-match state ────────────────────────────────────────────────

/** One visual grammar for every settled empty Results state. The title carries
 * the outcome; the quieter second line gives the next useful action. */
function CaseListEmptyNotice({
	headingLevel = 2,
	title,
	description,
	tone = "neutral",
	action,
}: {
	readonly headingLevel?: 1 | 2;
	readonly title: string;
	readonly description: string;
	readonly tone?: "neutral" | "warning" | "error";
	readonly action?: {
		readonly label: string;
		readonly onClick: (trigger: HTMLButtonElement) => void;
		readonly icon?: typeof tablerRefresh;
	};
}) {
	const Heading = headingLevel === 1 ? "h1" : "h2";
	return (
		<div
			data-case-list-empty-notice
			role={tone === "error" ? "alert" : "status"}
			className={`rounded-lg border px-6 py-10 text-center ${
				tone === "error"
					? "border-nova-rose/30 bg-nova-rose/[0.06]"
					: tone === "warning"
						? "border-nova-amber/30 bg-nova-amber/[0.06]"
						: "border-pv-input-border bg-pv-surface/20"
			}`}
		>
			<Heading className="text-base font-semibold text-nova-text">
				{title}
			</Heading>
			<p className="mx-auto mt-2 max-w-lg text-sm leading-relaxed text-nova-text-secondary">
				{description}
			</p>
			{action && (
				<Button
					type="button"
					variant="outline"
					className="mt-4"
					data-case-list-empty-action
					onClick={(event) => action.onClick(event.currentTarget)}
				>
					<Icon icon={action.icon ?? tablerRefresh} />
					{action.label}
				</Button>
			)}
		</div>
	);
}

/** The complete reachable population is empty, not merely this Results query. */
function NoCaseDataNotice({
	canEdit,
	parentScoped,
}: {
	readonly canEdit: boolean;
	readonly parentScoped: boolean;
}) {
	const message = useWorkerMessage();
	if (parentScoped) {
		return (
			<CaseListEmptyNotice
				title={message("noRelatedCases")}
				description={
					canEdit ? message("createRelatedCase") : message("chooseOtherParent")
				}
			/>
		);
	}
	return (
		<CaseListEmptyNotice
			title={message("noCasesYet")}
			description={canEdit ? message("createCase") : message("askCreateCase")}
		/>
	);
}

/** Worker-facing zero-results guidance for a submitted search. */
/** The Register action an empty search offers (`caseListRegistration.ts`). */
interface NoMatchesAction {
	readonly label: string;
	readonly onClick: () => void;
}

function NoMatchNotice({
	action,
}: {
	readonly action: NoMatchesAction | undefined;
}) {
	const message = useWorkerMessage();
	return (
		<CaseListEmptyNotice
			title={message("noSearchMatches")}
			description={
				action === undefined
					? message("retrySearch")
					: message("retrySearchOrRegister")
			}
			{...(action === undefined
				? {}
				: {
						action: {
							label: action.label,
							onClick: action.onClick,
							icon: tablerPlus,
						},
					})}
		/>
	);
}

/** Existing cases are present, but the authored availability conditions
 * exclude all of them from this module. */
function AvailabilityConditionsEmptyNotice() {
	const message = useWorkerMessage();
	return (
		<CaseListEmptyNotice
			title={message("noTaskCases")}
			description={message("taskCasesUnavailable")}
		/>
	);
}

function CasesLoadFailureNotice({
	onRetry,
	deviceCasesFailed,
}: {
	readonly onRetry: () => Promise<void>;
	/** The device's cases the search reads didn't load, not the list. */
	readonly deviceCasesFailed: boolean;
}) {
	const message = useWorkerMessage();
	return (
		<CaseListEmptyNotice
			title={message("casesLoadFailed")}
			description={message(
				deviceCasesFailed ? "searchDeviceCasesLoadFailed" : "retryCases",
			)}
			tone="error"
			action={{ label: message("tryAgain"), onClick: () => void onRetry() }}
		/>
	);
}

/** A read the worker's time zone decides, which the server cannot read
 * (`caseDataBindingTypes.ts::ReadErrorResult`): what to change, with no Try
 * again, since reading again finds the same. */
function TimeZoneUnreadableNotice({
	message,
	headingLevel,
}: {
	readonly message: string;
	readonly headingLevel?: 1 | 2;
}) {
	return (
		<CaseListEmptyNotice
			{...(headingLevel !== undefined && { headingLevel })}
			title={UNREADABLE_VIEWER_TIME_ZONE_TITLE}
			description={message}
			tone="error"
		/>
	);
}

function CaseCountFailureNotice({
	onRetry,
}: {
	readonly onRetry: () => Promise<void>;
}) {
	const message = useWorkerMessage();
	return (
		<CaseListEmptyNotice
			title={message("countLoadFailed")}
			description={message("retryCount")}
			tone="error"
			action={{ label: message("tryAgain"), onClick: () => void onRetry() }}
		/>
	);
}

function SessionEndedNotice({
	headingLevel = 2,
	description,
	onSignIn,
}: {
	readonly headingLevel?: 1 | 2;
	readonly description: string;
	readonly onSignIn: () => void;
}) {
	const message = useWorkerMessage();
	return (
		<CaseListEmptyNotice
			headingLevel={headingLevel}
			title={message("signedOut")}
			description={description}
			tone="error"
			action={{
				label: message("signIn"),
				onClick: onSignIn,
				icon: tablerLogin2,
			}}
		/>
	);
}

// ── Responsive results ────────────────────────────────────────────

/**
 * Container-query classes for the point where a labelled result card can
 * become an aligned table row without squeezing or scrolling its fields.
 *
 * The results pane is narrower than the canvas whenever search sits beside
 * it, so viewport breakpoints (or the canvas's split boolean) are the wrong
 * measurement. These named container variants key off the result list
 * itself. The threshold rises with the number of configured columns; seven
 * or more stay as cards because this screen's 5xl frame can never give each
 * one a useful table-cell width.
 */
interface ResultsLayoutClasses {
	readonly header: string;
	readonly row: string;
	readonly cell: string;
	readonly label: string;
	readonly arrow: string;
}

const ALWAYS_STACKED_RESULTS: ResultsLayoutClasses = {
	header: "",
	row: "",
	cell: "",
	label: "",
	arrow: "",
};

const XL_RESULTS: ResultsLayoutClasses = {
	header: "@xl/results:grid",
	row: "@xl/results:grid @xl/results:py-0 @xl/results:pr-0",
	cell: "@xl/results:flex @xl/results:min-h-11 @xl/results:py-2.5",
	label: "@xl/results:sr-only",
	arrow: "@xl/results:static @xl/results:grid",
};

const TWO_XL_RESULTS: ResultsLayoutClasses = {
	header: "@2xl/results:grid",
	row: "@2xl/results:grid @2xl/results:py-0 @2xl/results:pr-0",
	cell: "@2xl/results:flex @2xl/results:min-h-11 @2xl/results:py-2.5",
	label: "@2xl/results:sr-only",
	arrow: "@2xl/results:static @2xl/results:grid",
};

const THREE_XL_RESULTS: ResultsLayoutClasses = {
	header: "@3xl/results:grid",
	row: "@3xl/results:grid @3xl/results:py-0 @3xl/results:pr-0",
	cell: "@3xl/results:flex @3xl/results:min-h-11 @3xl/results:py-2.5",
	label: "@3xl/results:sr-only",
	arrow: "@3xl/results:static @3xl/results:grid",
};

const FOUR_XL_RESULTS: ResultsLayoutClasses = {
	header: "@4xl/results:grid",
	row: "@4xl/results:grid @4xl/results:py-0 @4xl/results:pr-0",
	cell: "@4xl/results:flex @4xl/results:min-h-11 @4xl/results:py-2.5",
	label: "@4xl/results:sr-only",
	arrow: "@4xl/results:static @4xl/results:grid",
};

/** Visible row content sits above the stretched primary button. Ordinary text
 * passes pointer input through to that button; authored cell controls opt back
 * in as independent siblings with their own focus and touch behavior. */
const INTERACTIVE_RESULT_CELL_CLASSES =
	"pointer-events-none [&_a]:pointer-events-auto [&_a]:relative [&_a]:z-20 [&_button]:pointer-events-auto [&_button]:relative [&_button]:z-20";

const INTERACTIVE_RESULT_ROW_CLASSES =
	"nova-focusable cursor-pointer transition-colors hover:bg-nova-violet/[0.05] focus-within:bg-nova-violet/[0.05] [&_a]:rounded-lg";

function resultsLayoutClasses(columnCount: number): ResultsLayoutClasses {
	if (columnCount <= 3) return XL_RESULTS;
	if (columnCount === 4) return TWO_XL_RESULTS;
	if (columnCount === 5) return THREE_XL_RESULTS;
	if (columnCount === 6) return FOUR_XL_RESULTS;
	return ALWAYS_STACKED_RESULTS;
}

function ResultsTable({
	rows,
	visibleColumns,
	lookupHeading,
	caseProperties,
	columnDisplayContext,
	rowAction,
	onOpenCase,
	selection,
	busy,
}: {
	readonly rows: readonly CaseRowWithCalculated[];
	readonly visibleColumns: CaseListConfig["columns"];
	readonly lookupHeading: string | undefined;
	readonly caseProperties: readonly CaseProperty[];
	readonly columnDisplayContext: ColumnDisplayContext;
	readonly rowAction: "detail" | "form" | "none";
	readonly onOpenCase: (
		row: CaseRowWithCalculated,
		trigger: HTMLButtonElement,
	) => void;
	readonly selection: MultipleResultSelection | undefined;
	readonly busy: boolean;
}) {
	const clickable = rowAction !== "none";
	const message = useWorkerMessage();
	const layout = resultsLayoutClasses(
		visibleColumns.length + Number(lookupHeading !== undefined),
	);
	const widths = visibleColumns.map((column) =>
		column.kind === "overdue-marker" ? "11%" : "minmax(0, 1fr)",
	);
	if (lookupHeading !== undefined) widths.push("minmax(0, 1fr)");
	const gridTemplateColumns = [...widths, "36px"].join(" ");
	const cellClasses = `relative z-10 grid min-w-0 grid-cols-[minmax(84px,0.38fr)_minmax(0,1fr)] items-start gap-3 px-3.5 py-2 text-[14px] ${clickable ? INTERACTIVE_RESULT_CELL_CLASSES : ""} ${layout.cell}`;
	const labelClasses = `text-xs font-medium text-nova-text-muted ${layout.label}`;
	return (
		<div
			data-case-results="responsive"
			data-refreshing={busy || undefined}
			aria-busy={busy}
			inert={busy ? true : undefined}
			className={`@container/results overflow-clip rounded-lg border border-pv-input-border bg-pv-surface transition-opacity ${busy ? "opacity-60" : ""}`}
		>
			<div
				data-case-results-header
				aria-hidden="true"
				className={`hidden border-b border-pv-input-border bg-pv-bg/60 ${layout.header}`}
				style={{ gridTemplateColumns }}
			>
				{visibleColumns.map((col) => (
					<div
						key={col.uuid}
						className="min-w-0 px-3.5 py-2.5 text-[13px] font-semibold text-nova-text break-words"
					>
						{caseColumnLabel(
							col,
							caseProperties,
							columnDisplayContext.projectProse,
							"list",
						)}
					</div>
				))}
				{lookupHeading !== undefined && (
					<div className="min-w-0 break-words px-3.5 py-2.5 text-[13px] font-semibold text-nova-text">
						{lookupHeading}
					</div>
				)}
				<div aria-hidden="true" />
			</div>
			<ul className="m-0 list-none p-0" aria-label={message("cases")}>
				{rows.map((row) => {
					const strength = row.calculated[ANDROID_CALLOUT_STRENGTH];
					const selected = selection?.selectedCaseIds.has(row.case_id) ?? false;
					const selectionLabel = caseSelectionActionLabel(
						visibleColumns,
						row,
						columnDisplayContext,
						selected,
					);
					const content = (
						<>
							{visibleColumns.map((col, index) => (
								<span
									key={col.uuid}
									data-case-result-field={col.uuid}
									className={cellClasses}
								>
									<span className={labelClasses}>
										{caseColumnLabel(
											col,
											caseProperties,
											columnDisplayContext.projectProse,
											"list",
										)}
									</span>
									<span
										className={`min-w-0 break-words [overflow-wrap:anywhere] ${index === 0 ? "font-medium text-nova-text" : "text-nova-text-secondary"}`}
									>
										{renderColumnCell(col, row, columnDisplayContext)}
									</span>
								</span>
							))}
							{lookupHeading !== undefined && (
								<span className={cellClasses} data-android-lookup-strength>
									<span className={labelClasses}>{lookupHeading}</span>
									<span className="min-w-0 break-words text-nova-text-secondary">
										{typeof strength === "string" ? strength : ""}
									</span>
								</span>
							)}
							<span
								aria-hidden="true"
								className={`pointer-events-none absolute top-3 ${selection === undefined ? "right-3" : "right-12"} z-10 grid place-items-center text-nova-text-muted ${layout.arrow}`}
							>
								{clickable && (
									<Icon icon={tablerChevronRight} width="14" height="14" />
								)}
							</span>
							{selection !== undefined && (
								<span className="absolute top-3 right-3 z-20 grid size-5 place-items-center">
									<Checkbox
										checked={selected}
										onCheckedChange={() => selection.onToggle(row)}
										aria-label={selectionLabel}
										disabled={busy}
									/>
								</span>
							)}
						</>
					);
					const rowClassName = `relative block h-auto w-full min-w-0 whitespace-normal rounded-none border-x-0 border-t-0 border-b border-nova-violet/[0.07] py-1.5 ${selection === undefined ? "pr-9" : "pr-20"} pl-0 text-left font-normal last:border-b-0 ${layout.row}`;
					if (!clickable) {
						return (
							<li
								key={row.case_id}
								data-case-result-row={
									selection === undefined ? "informational" : "selectable"
								}
								className={rowClassName}
								style={{ gridTemplateColumns }}
							>
								{content}
							</li>
						);
					}
					const primaryActionLabel = primaryRowActionLabel(
						visibleColumns,
						row,
						columnDisplayContext,
						rowAction,
					);
					return (
						<li
							key={row.case_id}
							data-case-result-row="interactive"
							className={`${rowClassName} ${INTERACTIVE_RESULT_ROW_CLASSES}`}
							style={{ gridTemplateColumns }}
						>
							{/* Keep the primary row action and authored in-cell actions as
							 * siblings. A button cannot contain a phone link or a value-details
							 * button; the full-size action sits beneath the visible content while
							 * those cell actions opt back into pointer events above it. */}
							<Button
								type="button"
								variant="ghost"
								aria-label={primaryActionLabel}
								data-case-result-action={row.case_id}
								onClick={(event) => onOpenCase(row, event.currentTarget)}
								disabled={busy}
								className="nova-focusable-inset absolute inset-0 z-0 h-auto w-auto rounded-none border-0 p-0 not-disabled:hover:bg-transparent dark:not-disabled:hover:bg-transparent"
							/>
							{content}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function caseSelectionActionLabel(
	columns: readonly Column[],
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
	selected: boolean,
): string {
	const summary = columns
		.map((column) => projectColumnDisplay(column, row, context).text.trim())
		.filter(Boolean)
		.slice(0, 3)
		.join(", ");
	const caseReference =
		summary ||
		row.case_name.trim() ||
		runtimeMessage(context.language, "thisCase");
	return runtimeMessage(
		context.language,
		selected ? "removeCase" : "chooseCase",
		{ name: caseReference },
	);
}

/**
 * What the row's own action announces. The name comes from what the list
 * actually shows, so a worker hears the row they are choosing rather than
 * a stored id, and both row shapes (columns and tile) derive it the same
 * way, so switching layouts never changes what a screen reader says.
 */
function primaryRowActionLabel(
	columns: readonly Column[],
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
	rowAction: "detail" | "form" | "none",
): string {
	const summary = columns
		.map((column) => projectColumnDisplay(column, row, context).text.trim())
		.filter(Boolean)
		.slice(0, 3)
		.join(", ");
	const caseReference =
		summary ||
		row.case_name.trim() ||
		runtimeMessage(context.language, "thisCase");
	return runtimeMessage(
		context.language,
		rowAction === "detail" ? "viewCaseDetails" : "continueWithCase",
		{ name: caseReference },
	);
}

// ── Tile results ──────────────────────────────────────────────────

/** The geometry + column set one tile-laid-out list draws every row with. */
interface ResultsTileLayout {
	readonly projection: TileGridProjection;
	readonly columns: readonly TileResultsColumn[];
	/**
	 * Present when the case list groups its tile: the same geometry split
	 * into the header the group shows once and the body every member
	 * repeats. Absent keeps one tile per case.
	 */
	readonly grouped?: GroupedTileProjection;
}

/**
 * The Results list when the case list carries a tile layout: one tile per
 * row, drawn from the authored grid instead of a row of columns.
 *
 * ## Responsive behavior
 *
 * The tile does not reflow, collapse, or scale at any width. A tile is a
 * phone-first layout: the device that runs it is 360 CSS pixels wide, and
 * a preview that rearranged the grid to fit a builder canvas would stop
 * showing what a worker sees, which is the whole point of running the app
 * here. So width changes the tile's surroundings, never its geometry:
 *
 *   - **Compact (container under 600px, Material's first boundary).** The
 *     row's gutters tighten so the pane spends its width on content. The
 *     list holds a legibility floor of 18rem: below that the list scrolls
 *     horizontally inside its own container: the same containment wide
 *     content uses everywhere, rather than squeezing a 12-column grid to
 *     roughly a character per column. A builder canvas is wider than the
 *     floor even on a 320px handset, so the floor is a guarantee, not a
 *     state a worker normally meets.
 *   - **Medium and up (600 / 840 / 1200 / 1600).** The gutters relax and
 *     the tile is capped at a 48rem measure. A 12-column tile stretched to
 *     1600px gives a single-column cell 130px, which no device draws and
 *     which turns short values into isolated islands; the extra width
 *     becomes room around the list instead. Web Apps' own case list is
 *     likewise capped until its small-screen mode goes full-width.
 */
function ResultsTiles({
	rows,
	groups,
	tile,
	caseProperties,
	columnDisplayContext,
	rowAction,
	onOpenCase,
	selection,
	busy,
}: {
	readonly rows: readonly CaseRowWithCalculated[];
	/** Present exactly when the list is grouped; one entry per drawn card. */
	readonly groups: readonly TileGroupCard<CaseRowWithCalculated>[] | undefined;
	readonly tile: ResultsTileLayout;
	readonly caseProperties: readonly CaseProperty[];
	readonly columnDisplayContext: ColumnDisplayContext;
	readonly rowAction: "detail" | "form" | "none";
	readonly onOpenCase: (
		row: CaseRowWithCalculated,
		trigger: HTMLButtonElement,
	) => void;
	readonly selection: MultipleResultSelection | undefined;
	readonly busy: boolean;
}) {
	const clickable = rowAction !== "none";
	const message = useWorkerMessage();
	/* The action name reads the values a worker can actually see; a hidden
	 * sort carrier holds a square but shows nothing, so it names nothing. */
	const spokenColumns = tile.columns
		.filter((entry) => !entry.valueHidden)
		.map((entry) => entry.column);
	/* One drawn card and the ONE case choosing it opens. Grouped or not, a
	 * card is a single target: Web Apps keeps only the group's first model in
	 * the rendered collection, so its body rows carry no id and no handler
	 * (`views.js::CaseTileGroupedListView.initialize`). That model is the
	 * card's first case, `rows[0]`, which also draws its heading. */
	const groupedTile = groups === undefined ? undefined : tile.grouped;
	const cards: ReadonlyArray<{
		readonly key: string;
		readonly actionRow: CaseRowWithCalculated;
		readonly tile: ReactNode;
	}> =
		groups !== undefined && groupedTile !== undefined
			? groups.map((card) => ({
					key: `group:${card.key}`,
					actionRow: card.rows[0],
					tile: (
						<CaseTileGroup
							projection={groupedTile}
							groupCaseId={card.key}
							columns={tile.columns}
							rows={card.rows}
							caseProperties={caseProperties}
							displayContext={columnDisplayContext}
							className="relative z-10"
						/>
					),
				}))
			: rows.map((row) => ({
					key: row.case_id,
					actionRow: row,
					tile: (
						<CaseTile
							projection={tile.projection}
							columns={tile.columns}
							row={row}
							caseProperties={caseProperties}
							displayContext={columnDisplayContext}
							surface="results"
							className="relative z-10"
						/>
					),
				}));
	return (
		<div
			data-case-results="tile"
			data-case-results-grouped={groupedTile !== undefined || undefined}
			data-refreshing={busy || undefined}
			aria-busy={busy}
			inert={busy ? true : undefined}
			className={`@container/results overflow-x-auto overflow-y-clip rounded-lg border border-pv-input-border bg-pv-surface transition-opacity ${busy ? "opacity-60" : ""}`}
		>
			{groupedTile !== undefined && (
				/* Said plainly, permanently, and where a worker sees it: a
				 * grouped card is one choice. The rows beneath the header are
				 * there to read. */
				<p className="border-nova-violet/[0.07] border-b px-3 py-2 text-xs text-nova-text-muted @min-[37.5rem]/results:px-5">
					{message("groupSelection")}
				</p>
			)}
			<ul
				className="m-0 w-full min-w-[18rem] list-none p-0"
				aria-label={message("cases")}
			>
				{cards.map(({ key, actionRow: row, tile: drawnTile }) => {
					const selected = selection?.selectedCaseIds.has(row.case_id) ?? false;
					const content = (
						<>
							{drawnTile}
							<span
								aria-hidden="true"
								className={`pointer-events-none absolute top-3 ${selection === undefined ? "right-3" : "right-12"} z-10 grid place-items-center text-nova-text-muted`}
							>
								{clickable && (
									<Icon icon={tablerChevronRight} width="14" height="14" />
								)}
							</span>
							{selection !== undefined && (
								<span className="absolute top-3 right-3 z-20 grid size-5 place-items-center">
									<Checkbox
										checked={selected}
										onCheckedChange={() => selection.onToggle(row)}
										aria-label={caseSelectionActionLabel(
											spokenColumns,
											row,
											columnDisplayContext,
											selected,
										)}
										disabled={busy}
									/>
								</span>
							)}
						</>
					);
					const rowClassName = `relative block h-auto w-full min-w-0 whitespace-normal rounded-none border-x-0 border-t-0 border-b border-nova-violet/[0.07] py-3 ${selection === undefined ? "pr-9" : "pr-20"} pl-3 text-left font-normal last:border-b-0 @min-[37.5rem]/results:py-4 @min-[37.5rem]/results:pl-5`;
					if (!clickable) {
						return (
							<li
								key={key}
								data-case-result-row={
									selection === undefined ? "informational" : "selectable"
								}
								className={rowClassName}
							>
								{content}
							</li>
						);
					}
					return (
						<li
							key={key}
							data-case-result-row="interactive"
							className={`${rowClassName} ${INTERACTIVE_RESULT_ROW_CLASSES}`}
						>
							{/* Same sibling rule the column layout follows: the full-size
							 * row action sits beneath the tile, and an authored cell
							 * control (a phone link, a value explanation) opts back into
							 * pointer events above it. A tile changes a row's shape, not
							 * what may be nested inside its primary button. */}
							<Button
								type="button"
								variant="ghost"
								aria-label={primaryRowActionLabel(
									spokenColumns,
									row,
									columnDisplayContext,
									rowAction,
								)}
								data-case-result-action={row.case_id}
								onClick={(event) => onOpenCase(row, event.currentTarget)}
								disabled={busy}
								className="nova-focusable-inset absolute inset-0 z-0 h-auto w-auto rounded-none border-0 p-0 not-disabled:hover:bg-transparent dark:not-disabled:hover:bg-transparent"
							/>
							{content}
						</li>
					);
				})}
			</ul>
		</div>
	);
}
