"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import { useBuilderLanguage } from "@/components/builder/localization/BuilderLocalizationProvider";
import { Button } from "@/components/shadcn/button";
import { useReconcilerContext } from "@/lib/collab/context";
import { useBlueprintDocApi } from "@/lib/doc/hooks/useBlueprintDoc";
import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import {
	CASE_LOADING_FORM_TYPES,
	caseListRegistrationReturnOf,
	type Uuid,
} from "@/lib/domain";
import { authoredBoundedFlatSelection } from "@/lib/domain/boundedFlatClose";
import type { ActivityFact } from "@/lib/domain/connectSubmissionFacts";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { menuOffersRecordType } from "@/lib/domain/modules";
import { previewRegisterAction } from "@/lib/preview/caseListRegistration";
import {
	parentCaseConstraint,
	previewCaseSelectionPath,
} from "@/lib/preview/caseSelectionNavigation";
import { loadSearchResultsSnapshotAction } from "@/lib/preview/engine/caseActions";
import {
	blueprintRevisionDigest,
	viewerTimeZone,
} from "@/lib/preview/engine/caseDataBindingClient";
import { decodeCaseReply } from "@/lib/preview/engine/casePropertyTransport";
import { entryWalksChoices } from "@/lib/preview/engine/entrySessionData";
import {
	claimFormSearchResultAction,
	readFormOpeningAction as requestOpening,
} from "@/lib/preview/engine/formOpeningAction";
import {
	FORM_RECORDS_UNLOADED,
	FORM_SEARCH_UNRUN,
} from "@/lib/preview/engine/formOpeningMessages";
import {
	type FormOpeningState,
	formNeedsOpeningEvidence,
	restoreOpeningCases,
} from "@/lib/preview/engine/formOpeningSnapshot";
import { withNavigationWidth } from "@/lib/preview/engine/previewDevice";
import {
	openingEntryChoices,
	previousTaskShortcutPicker,
	shortcutOpeningChoice,
} from "@/lib/preview/engine/previousTask";
import { readSharedMenuCase } from "@/lib/preview/engine/sharedMenuCase";
import type { PreviewScreen } from "@/lib/preview/engine/types";
import {
	usePreviewLookupReload,
	usePreviewLookupStatus,
} from "@/lib/preview/engine/useLookupPreviewData";
import { useCaseListRegistrationAdmission } from "@/lib/preview/hooks/useCaseListRegistrationAdmission";
import { documentDigest } from "@/lib/preview/hooks/useDocumentDigest";
import { usePreviewEntryAutoCases } from "@/lib/preview/hooks/usePreviewEntryAutoCases";
import { usePreviewMenuSource } from "@/lib/preview/hooks/usePreviewMenuSource";
import {
	usePreviewStandingSearchesForEntry,
	useSetPreviewStandingSearchState,
} from "@/lib/preview/hooks/usePreviewStandingSearch";
import { useRegistrationReturnSearch } from "@/lib/preview/hooks/useRegistrationReturnSearch";
import { useReloadableResource } from "@/lib/preview/hooks/useReloadableResource";
import { useRestoreScopeKey } from "@/lib/preview/hooks/useRestoreScopeKey";
import {
	dependentMenuSelectionUuids,
	previewCaseListReturn,
	previewMenuCaseContext,
	previewMenuSourceOf,
	previewSearchAgainReturn,
	searchListParentCase,
} from "@/lib/preview/menuProjection";
import { previewPlatformRules } from "@/lib/preview/platform";
import {
	formSearchFrames,
	registrationReturnMenu,
	startingSearchOutcome,
	startingSearchRequest,
} from "@/lib/preview/registrationReturnSearch";
import { runtimeMessage } from "@/lib/preview/runtimeMessages";
import { previewCaseChoiceOf } from "@/lib/preview/searchClaims";
import { standingSearchResponseStatus } from "@/lib/preview/standingSearchRunAgain";
import { searchResultsDocument } from "@/lib/preview/workerModule";
import { useNavigate } from "@/lib/routing/hooks";
import {
	pushBuilderHistory,
	readBuilderHistoryMove,
	useIsCurrentBuilderMove,
} from "@/lib/routing/useClientPath";
import {
	useAccessPhase,
	useAppId,
	useEditMode,
	usePreviewCaseListRegistrationEntry,
	usePreviewCaseTarget,
	usePreviewDevice,
	usePreviewEntryPointLaunch,
	usePreviewHasLocalCases,
	usePreviewMenuCaseSelections,
	usePreviewPersonaUuid,
	usePreviewResumedDraft,
	usePreviewSessionId,
	usePreviewTaskContinuation,
	useSetPreviewCaseTarget,
	useSetPreviewMenuCaseSelection,
	useSetPreviewSelectedCase,
} from "@/lib/session/hooks";
import { manualSearch } from "@/lib/session/previewSearchState";
import { useBuilderSessionApi } from "@/lib/session/provider";
import type { PreviewCaseChoice } from "@/lib/session/types";
import { PreviewDataRefusalPanel } from "../shared/PreviewDataRefusal";
import { CaseListRegistrationRefusal } from "./CaseListRegistrationRefusal";
import { CaseListScreen } from "./CaseListScreen";
import { FormScreen } from "./FormScreen";
import { FORM_PRIMARY_ACTION_CLS } from "./formActionButtonStyles";
import {
	previewEarlierListAgain,
	previewListsChosenAfter,
} from "./moduleScreenNavigation";

type Screen = Extract<PreviewScreen, { type: "form" }>;
interface FormEntryScreenProps {
	screen: Screen;
	onSubmittedActivities?: (facts: readonly ActivityFact[]) => void;
}
async function readFormOpeningAction(
	...args: Parameters<typeof requestOpening>
) {
	const result = await requestOpening(...args);
	return result.kind === "opening" ? decodeCaseReply(result) : result;
}

type OpeningResult = Awaited<ReturnType<typeof readFormOpeningAction>>;
type RequestResult =
	| { kind: "loading" }
	| Exclude<OpeningResult, { kind: "opening" }>
	| { kind: "ready"; opening: FormOpeningState };

interface ChoiceVisit {
	readonly move: number;
	readonly signature: string;
}

/** A form opens through its signed opening where it needs one
 * (`formNeedsOpeningEvidence`) or where it walks its entry choice by choice
 * because a datum opens its single match automatically
 * (`entryWalksChoices`), unless the running session already bound its
 * cases (a case-first menu or a link), which the form opens on as usual. */
export function FormEntryScreen({
	screen,
	onSubmittedActivities,
}: FormEntryScreenProps) {
	const { doc } = usePreviewMenuSource();
	const mode = useEditMode();
	const run = usePreviewSessionId();
	const resumed = usePreviewResumedDraft();
	const session = useBuilderSessionApi();
	const device = usePreviewDevice();
	const access = useAccessPhase();
	const documentState = useBlueprintDocApi().getState().doc;
	const target = usePreviewCaseTarget();
	const continuation = usePreviewTaskContinuation();
	const menus = usePreviewMenuCaseSelections();
	const carried = previewMenuCaseContext(
		previewMenuSourceOf(doc),
		screen.moduleUuid,
		menus,
	).selectedCase;
	// The previous menu may offer an additional type, or a case may
	// have changed type. Even if the local and restored rows agree, the
	// signed opening must check the link before accepting an unlisted type.
	const linkedType =
		target?.formUuid === screen.formUuid &&
		(target.openedByLink || target.opening) &&
		target.cases?.length === 1
			? target.cases[0].caseType
			: undefined;
	const hasCarriedSelection =
		carried?.firstMenuSupplier !== undefined ||
		carried?.recordSelection !== undefined ||
		(linkedType !== undefined &&
			!menuOffersRecordType(
				menuWithInheritedCaseSettings(doc, screen.moduleUuid),
				linkedType,
			));
	const hasLocalCases = usePreviewHasLocalCases();
	const rules = previewPlatformRules(device.platform);
	// Android can keep a case the registration immediately closes. Sign
	// the list's return only for the entry opened by its Register button.
	const launch = usePreviewCaseListRegistrationEntry();
	let registrationHost: Uuid | undefined;
	if (
		rules.automaticChoiceRewind === "keep-result" &&
		launch?.moduleUuid === screen.moduleUuid &&
		launch.formUuid === screen.formUuid
	) {
		const host = launch.hostModuleUuid;
		const action = previewRegisterAction(doc, host, device.platform);
		if (
			action?.arm === "always" &&
			action.formModuleUuid === screen.moduleUuid &&
			action.formUuid === screen.formUuid
		) {
			const destination = caseListRegistrationReturnOf(doc, host);
			if (destination && destination.kind !== "own") registrationHost = host;
		}
	}
	// A Basic form can link to a parent it never reads. Android can
	// also reach a pending link after this form finishes.
	const carriesParents =
		(rules.afterSubmitFrames === "stack" ||
			!!doc.forms[screen.formUuid]?.formLinks?.length) &&
		previewCaseSelectionPath(doc, screen.moduleUuid).length > 1;
	const walks =
		target?.formUuid === screen.formUuid &&
		// Restore the picker while a choice is pending. A completed
		// selection alone must not reuse an earlier submission's entry.
		((target.opening?.next !== undefined &&
			target.opening.binding.run === run &&
			target.opening.binding.module === screen.moduleUuid) ||
			target.menuChoiceOnRewind !== undefined ||
			(target.entryChoices !== undefined &&
				(target.openedByLink || entryWalksChoices(doc, screen.formUuid))));
	const noMatchesAdmission = useCaseListRegistrationAdmission(
		screen.moduleUuid,
		screen.formUuid,
	);
	const navigate = useNavigate();
	const { language } = useBuilderLanguage();
	/* The link stopped at its menu's query step: that Search screen refused
	 * data the worker's device lacks as the launch rebuilt it, so the form
	 * never opens and its place shows the refusal. Back ends the link's task
	 * and returns to the menu. */
	if (
		mode === "preview" &&
		target?.formUuid === screen.formUuid &&
		target.searchRefusal !== undefined
	)
		return (
			<PreviewDataRefusalPanel
				surface="search"
				reason={target.searchRefusal}
				moduleUuid={screen.moduleUuid}
				action={{
					label: runtimeMessage(language, "back"),
					onClick: () => {
						session.setState({ previewCaseTarget: undefined });
						navigate.openModule(screen.moduleUuid);
					},
				}}
			/>
		);
	if (
		mode === "preview" &&
		resumed?.formUuid === screen.formUuid &&
		resumed.moduleUuid === screen.moduleUuid
	) {
		if (
			access !== "authorized" ||
			resumed.opened.documentState !== documentState
		)
			return (
				<p role="status" className="p-6 text-sm text-nova-text-muted">
					This app changed since the form was saved. You can start another form
					from the app's home screen.
				</p>
			);
		const opening = resumed.target.opening;
		if (opening && resumed.device.appLanguage !== device.appLanguage)
			return (
				<p role="status" className="p-6 text-sm text-nova-text-muted">
					This form was opened in another language. You can switch back to that
					language or start another form.
				</p>
			);
		return (
			<FormScreen
				key={resumed.entryKey}
				screen={screen}
				draft={resumed}
				opening={opening}
				projection={opening?.projection}
				onReopen={() => {
					session.getState().removePreviewFormRecord(resumed.entryKey);
					session.setState({
						previewResumedDraft: undefined,
						previewCaseTarget: { ...resumed.target, opening: undefined },
					});
				}}
				onSubmittedActivities={onSubmittedActivities}
			/>
		);
	}
	/* The registration a case list offers only after its search found
	 * nothing, reached without that empty search, is refused before any
	 * opening is asked for: there is no Search for the server to sign it
	 * on, and the refusal says how to reach it. */
	if (mode === "preview" && noMatchesAdmission.kind === "refused")
		return (
			<CaseListRegistrationRefusal
				reason={noMatchesAdmission.reason}
				moduleUuid={screen.moduleUuid}
			/>
		);
	// A form link can allocate the next entry before it opens, even
	// when a plain registration needs no signed case selection.
	const linkedEntryKey =
		mode === "preview" &&
		target?.formUuid === screen.formUuid &&
		target.openedByLink
			? target.formEntryKey
			: undefined;
	if (
		mode !== "preview" ||
		!(
			walks ||
			(target?.formUuid === screen.formUuid &&
				target.recordSelection !== undefined) ||
			hasCarriedSelection ||
			registrationHost !== undefined ||
			carriesParents ||
			hasLocalCases ||
			authoredBoundedFlatSelection(doc, screen.moduleUuid, screen.formUuid) ||
			formNeedsOpeningEvidence(doc, screen.formUuid)
		)
	)
		return (
			<FormScreen
				key={linkedEntryKey}
				linkedEntryKey={linkedEntryKey}
				screen={screen}
				onSubmittedActivities={onSubmittedActivities}
			/>
		);
	// A retained screen can start the same form again after a save.
	const taskEntry =
		continuation?.formUuid === screen.formUuid &&
		continuation.moduleUuid === screen.moduleUuid
			? continuation.formEntryKey
			: undefined;
	const continuedEntry =
		(target?.formUuid === screen.formUuid ? target.formEntryKey : undefined) ??
		taskEntry;
	return (
		<ConfiguredFormEntry
			key={`${screen.moduleUuid}/${screen.formUuid}/${run}/${continuedEntry ?? ""}/${registrationHost ?? ""}`}
			screen={screen}
			run={run}
			registrationHost={registrationHost}
			continuedEntry={continuedEntry}
			onSubmittedActivities={onSubmittedActivities}
		/>
	);
}

function ConfiguredFormEntry({
	screen,
	run,
	registrationHost,
	continuedEntry,
	onSubmittedActivities,
}: FormEntryScreenProps & {
	run: string;
	registrationHost?: Uuid;
	continuedEntry?: string;
}) {
	const menuSource = usePreviewMenuSource();
	const docApi = useBlueprintDocApi();
	const { doc } = menuSource;
	const collab = useReconcilerContext();
	const app = useAppId();
	const persona = usePreviewPersonaUuid();
	const device = usePreviewDevice();
	const current = usePreviewCaseTarget();
	const entryPoint = usePreviewEntryPointLaunch();
	const task = usePreviewTaskContinuation();
	const setTarget = useSetPreviewCaseTarget();
	const setSelectedCase = useSetPreviewSelectedCase();
	const setMenuSelection = useSetPreviewMenuCaseSelection();
	const setSearchState = useSetPreviewStandingSearchState();
	/* The submissions this run's device holds, read when the opening is
	 * asked for: a later submission changes no opening already loaded. */
	const receiptRange = () => {
		const held = session.getState().previewUnsyncedEntries;
		return held?.run === run
			? { generation: held.generation, last: held.last }
			: undefined;
	};
	const navigate = useNavigate();
	const session = useBuilderSessionApi();
	const target = current?.formUuid === screen.formUuid ? current : undefined;
	const entrySupplies = target?.entrySupplies;
	const caseListSearchText = target?.caseListSearchText;
	const standingSearches = usePreviewStandingSearchesForEntry();
	const direct =
		target?.openedByLink ||
		entryPoint?.formTarget?.formUuid === screen.formUuid;
	const returnMenu = useMemo(
		() =>
			registrationReturnMenu({
				doc,
				formUuid: screen.formUuid,
				moduleUuid: screen.moduleUuid,
				direct: direct === true,
				standingSearches,
			}),
		[doc, direct, screen.formUuid, screen.moduleUuid, standingSearches],
	);
	const returnSearch =
		returnMenu === undefined ? undefined : standingSearches[returnMenu];
	const { language, profileUuid } = useBuilderLanguage();
	const startingRun = useRegistrationReturnSearch({
		doc,
		language,
		profileUuid,
		moduleUuid: returnMenu,
		submission: returnSearch?.submission,
	});
	const lookupFailed = usePreviewLookupStatus().kind === "error";
	const retryLookup = usePreviewLookupReload();
	const frames = useMemo(
		() =>
			formSearchFrames({
				doc,
				formUuid: screen.formUuid,
				moduleUuid: screen.moduleUuid,
				direct: direct === true,
				standingSearches,
				returnMenu,
				startingRun,
				lookupFailed,
			}),
		[
			doc,
			direct,
			screen.formUuid,
			screen.moduleUuid,
			standingSearches,
			returnMenu,
			startingRun,
			lookupFailed,
		],
	);
	const searchFrames = frames === "lookup-failed" ? null : frames;
	const stored =
		target?.opening?.binding.run === run &&
		target.opening.binding.module === screen.moduleUuid &&
		target.opening.projection.registrationHost === registrationHost
			? target.opening
			: undefined;
	const [entry, setEntry] = useState(() => continuedEntry ?? uuidv4());
	const [failedChoice, setFailedChoice] = useState<
		ChoiceVisit & { result: RequestResult }
	>();
	const pending = useRef<ChoiceVisit | undefined>(undefined);
	const issuedHere = useRef<string | undefined>(undefined);
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const selections = usePreviewMenuCaseSelections();
	const menuCaseContext = useMemo(
		() => previewMenuCaseContext(menuSource, screen.moduleUuid, selections),
		[menuSource, screen.moduleUuid, selections],
	);
	const form = doc.forms[screen.formUuid];
	const menu = menuWithInheritedCaseSettings(doc, screen.moduleUuid);
	// A second entry keeps its own choices, as a form with its own does.
	const ownChoices = entrySelectionSettings(form) !== undefined;
	const held = ownChoices
		? undefined
		: (screen.cases ?? menuCaseContext.selectedCase?.cases ?? target?.cases);
	/* Opened with no case in hand (from the structure tree rather than its
	 * case list), a form that loads a case binds the first one its list
	 * holds, as `FormScreen` does for a form that needs no opening. A
	 * rewound menu is waiting for the worker to choose a replacement. */
	const autoSelect =
		!stored &&
		held === undefined &&
		target?.menuChoiceOnRewind === undefined &&
		!ownChoices &&
		form !== undefined &&
		CASE_LOADING_FORM_TYPES.has(form.type) &&
		menu?.caseListConfig?.selection === undefined &&
		!entryWalksChoices(doc, screen.formUuid);
	const autoParentCase = useMemo(
		() =>
			autoSelect
				? parentCaseConstraint(
						doc,
						screen.moduleUuid,
						menuCaseContext.parentCase,
					)
				: undefined,
		[autoSelect, doc, screen.moduleUuid, menuCaseContext.parentCase],
	);
	const restoreScopeKey = useRestoreScopeKey(persona);
	const autoCases = usePreviewEntryAutoCases({
		doc,
		moduleUuid: screen.moduleUuid,
		appId: app,
		enabled: autoSelect,
		parentCase: autoParentCase,
		menuSelections: selections,
		requestScopeKey: `${screen.moduleUuid}\u0000${screen.formUuid}\u0000${restoreScopeKey}`,
	});
	const autoRow =
		autoSelect && autoCases.state.kind === "rows"
			? autoCases.state.rows[0]
			: undefined;
	const autoBound = useMemo(
		() =>
			autoRow === undefined
				? undefined
				: [{ caseId: autoRow.case_id, caseName: autoRow.case_name || "Case" }],
		[autoRow],
	);
	const autoSettled =
		!autoSelect ||
		(autoCases.state.kind !== "loading" && autoCases.state.kind !== "idle");
	const bound = held ?? autoBound;
	const endpointOpenedForm =
		entryPoint?.location.kind === "form" &&
		entryPoint.location.formUuid === screen.formUuid &&
		entryPoint.location.moduleUuid === screen.moduleUuid;
	const linkedChoices =
		target?.openedByLink ||
		target?.menuChoiceOnRewind ||
		endpointOpenedForm ||
		(task?.previousFormUuid && task.formUuid === screen.formUuid)
			? target?.entryChoices
			: undefined;
	const androidEntryPoint =
		endpointOpenedForm && linkedChoices?.length
			? entryPoint.androidOpening
			: undefined;
	const firstMenuSupplier = menuCaseContext.selectedCase?.firstMenuSupplier;
	const recordSelection =
		target?.recordSelection ?? menuCaseContext.selectedCase?.recordSelection;
	// A retained command may just have asked for the case on its
	// original menu. Replay that exact picker. A fresh shortcut launch
	// binds its own list's choice, as does Android's retained receipt.
	const walkedPicker =
		!endpointOpenedForm &&
		!recordSelection &&
		!firstMenuSupplier &&
		held?.length === 1
			? shortcutOpeningChoice(
					doc,
					screen.moduleUuid,
					screen.formUuid,
					held[0].caseId,
					linkedChoices,
					task,
					device.platform,
				)
			: undefined;
	const carried =
		walkedPicker && held
			? [{ selectionUuid: walkedPicker.selectionUuid, caseId: held[0].caseId }]
			: linkedChoices;
	const selectingMenu =
		recordSelection?.sourceModule ??
		firstMenuSupplier ??
		walkedPicker?.moduleUuid ??
		screen.moduleUuid;
	const parentChoices = useMemo(() => {
		const chosen: Record<string, string[]> = {};
		for (const { detail } of previewCaseSelectionPath(doc, selectingMenu).slice(
			0,
			-1,
		)) {
			const selected = selections[detail];
			if (selected?.cases.length)
				chosen[detail] = selected.cases.map((row) => row.caseId);
		}
		return chosen;
	}, [doc, selectingMenu, selections]);
	const androidLookup = useMemo(
		() =>
			[
				...Object.keys(parentChoices).flatMap((menu) =>
					(selections[menu]?.cases ?? []).flatMap((row) =>
						row.androidLookup ? [row.androidLookup] : [],
					),
				),
				...(bound ?? []).flatMap((row) =>
					"androidLookup" in row && row.androidLookup
						? [row.androidLookup]
						: [],
				),
			].filter(
				(lookup, index, all) =>
					all.findIndex((other) => other.receipt === lookup.receipt) === index,
			),
		[parentChoices, selections, bound],
	);
	const token = useMemo(
		() => ({
			app,
			persona,
			device,
			doc,
			entry,
			stored,
			bound,
			autoSettled,
			parentChoices,
			firstMenuSupplier,
			selectionUuid: walkedPicker?.selectionUuid,
			recordSelection,
			linkedChoices,
			androidEntryPoint,
			androidLookup,
			searchFrames,
			caseListSearchText,
			entrySupplies,
		}),
		[
			app,
			persona,
			device,
			doc,
			entry,
			stored,
			bound,
			autoSettled,
			parentChoices,
			firstMenuSupplier,
			walkedPicker?.selectionUuid,
			recordSelection,
			linkedChoices,
			androidEntryPoint,
			androidLookup,
			searchFrames,
			caseListSearchText,
			entrySupplies,
		],
	);
	const initial = useReloadableResource<RequestResult>({
		reloadToken: token,
		loading: { kind: "loading" },
		keepStale: () => false,
		toError: () => ({
			kind: "error",
			message: "The opening records could not be loaded.",
		}),
		prepare: () => {
			if (stored && issuedHere.current === stored.binding.evidence.signature)
				return { notReady: { kind: "ready", opening: stored } };
			if (!app || (!stored && (!autoSettled || searchFrames === null)))
				return { notReady: { kind: "loading" } };
			return {
				fetch: async () => {
					/* The server signs the opening for the revision it holds, so
					 * an edit still saving is saved first (as a submission
					 * waits), or its digest would name a revision it lacks. */
					const saved = await collab?.reconciler.waitForHumanSaveBarrier();
					if (saved !== undefined && saved.kind !== "saved")
						return {
							kind: "error",
							message:
								"Your latest edit hasn't saved yet, so the form can't open. Try again once it saves.",
						};
					const blueprintDigest = await blueprintRevisionDigest(doc);
					/* A kept Search response is evidence only for the document it
					 * ran on: after an edit the form waits while the Search it
					 * stands on runs again for the edited app
					 * (`StandingSearchKeeper`), and says so where it cannot. */
					if (!stored && searchFrames) {
						const runsAgain = previewPlatformRules(
							device.platform,
						).formSearchRerun;
						for (const menu of [
							...searchFrames.references.map((frame) => frame.menu),
							...searchFrames.replays.map((replay) => replay.menu),
						]) {
							/* Each menu's Search ran on its own document
							 * (`workerModule.ts::searchResultsDocument`). */
							const status = standingSearchResponseStatus(
								standingSearches[menu],
								await documentDigest(
									searchResultsDocument(doc, menu, screen.moduleUuid).doc,
								),
								runsAgain,
							);
							if (status.kind === "running-again") return { kind: "loading" };
							if (status.kind === "refused")
								return {
									kind: "search-unavailable",
									menu,
									reason: "unavailable",
									message: status.message,
								};
						}
					}
					const calculationSearches = searchFrames?.references.slice();
					if (!stored && calculationSearches && searchFrames?.replays.length) {
						for (const { menu, search } of searchFrames.replays) {
							/* The document the menu's Results list ran its Search on. */
							const listed = searchResultsDocument(
								doc,
								menu,
								screen.moduleUuid,
							);
							const mod = listed.menu;
							/* The cases the worker chose on the list the earlier
							 * response served, which Web Apps keeps confirmed. */
							const chosen =
								menu === screen.moduleUuid
									? bound?.map((choice) => choice.caseId)
									: parentChoices[menu];
							if (
								!mod?.caseType ||
								search.previousResultReceipt === undefined ||
								!chosen?.length
							)
								return { kind: "reopen", message: FORM_RECORDS_UNLOADED };
							const replayed = await loadSearchResultsSnapshotAction({
								appId: app,
								moduleUuid: menu,
								caseType: mod.caseType,
								formUuid: screen.formUuid,
								blueprint: toRscSerializableDoc(listed.doc),
								caseListConfig: mod.caseListConfig,
								excludedOwnerIdsExpression:
									mod.caseSearchConfig?.excludedOwnerIds,
								inputValues: { ...search.answers },
								csqlRuntime: search.deviceValues?.value,
								parentCase: searchListParentCase(
									menuSource,
									menu,
									selections,
									screen.moduleUuid,
								),
								viewerTimeZone: viewerTimeZone(),
								personaUuid: persona,
								device: withNavigationWidth(device),
								replayedSearch: {
									menu,
									submission: search.submission,
									resultReceipt: search.previousResultReceipt,
								},
								replayedSelection: chosen,
							});
							if (replayed.kind !== "data" || !replayed.keptFrame)
								return replayed.kind === "data-refused"
									? replayed
									: {
											kind: "error",
											message:
												replayed.kind === "invalid-search"
													? replayed.message
													: FORM_SEARCH_UNRUN,
										};
							calculationSearches.push(replayed.keptFrame);
						}
					}
					if (!stored && calculationSearches && searchFrames?.returns.length) {
						for (const {
							menu,
							search,
							run: starting,
						} of searchFrames.returns) {
							const listed = searchResultsDocument(
								doc,
								menu,
								screen.moduleUuid,
							);
							const mod = listed.menu;
							if (starting.kind === "refused")
								return { kind: "data-refused", reason: starting.reason };
							if (starting.kind === "invalid-search")
								return { kind: "error", message: starting.message };
							if (starting.kind === "unavailable")
								return {
									kind: "error",
									message:
										"The device's cases this form's search reads didn't load. You can reopen the form to load them again.",
								};
							if (!mod?.caseType || search.registeredCaseId === undefined)
								return { kind: "reopen", message: FORM_RECORDS_UNLOADED };
							const restarted = startingSearchOutcome(
								await loadSearchResultsSnapshotAction({
									appId: app,
									moduleUuid: menu,
									caseType: mod.caseType,
									formUuid: screen.formUuid,
									blueprint: toRscSerializableDoc(listed.doc),
									caseListConfig: mod.caseListConfig,
									excludedOwnerIdsExpression:
										mod.caseSearchConfig?.excludedOwnerIds,
									...startingSearchRequest(doc, menu, starting),
									parentCase: searchListParentCase(
										menuSource,
										menu,
										selections,
										screen.moduleUuid,
									),
									viewerTimeZone: viewerTimeZone(),
									personaUuid: persona,
									device: withNavigationWidth(device),
								}),
								search.registeredCaseId,
							);
							if (restarted.kind !== "data" || !restarted.keptFrame)
								return restarted.kind === "data-refused"
									? restarted
									: {
											kind: "error",
											message:
												restarted.kind === "invalid-search"
													? restarted.message
													: FORM_SEARCH_UNRUN,
										};
							calculationSearches.push(restarted.keptFrame);
						}
					}
					const result = await readFormOpeningAction(
						{
							app,
							form: screen.formUuid,
							module: screen.moduleUuid,
							run,
							entry: stored?.entry ?? entry,
							blueprintDigest,
							persona,
							viewerTimeZone: viewerTimeZone(),
							navigationWidth: withNavigationWidth(device).windowWidth,
							...(stored
								? { previous: stored.binding.evidence, restore: true as const }
								: {
										...(recordSelection
											? { recordSelection }
											: !walkedPicker && {
													bound: bound?.map((choice) => choice.caseId),
												}),
										firstMenuSupplier,
										...(registrationHost && { registrationHost }),
										parentChoices,
										...(androidLookup.length && { androidLookup }),
										calculationSearches,
										caseListSearchText,
										entrySupplies: entrySupplies && {
											...entrySupplies,
											creations: [...entrySupplies.creations],
										},
										carried: carried?.map((row) => ({
											selection: row.selectionUuid,
											caseId: row.caseId,
										})),
										androidEntryPoint,
										receiptRange: receiptRange(),
									}),
						},
						device,
					);
					if (result.kind === "opening")
						issuedHere.current = result.evidence.signature;
					return result.kind === "opening"
						? {
								kind: "ready",
								opening: {
									entry: stored?.entry ?? entry,
									blueprintDigest,
									projection: result.projection,
									binding: {
										run,
										module: screen.moduleUuid,
										evidence: result.evidence,
									},
									activityNotice:
										result.activityNotice ?? stored?.activityNotice,
									next: result.next,
								},
							}
						: result;
				},
			};
		},
	});
	const loaded =
		initial.state.kind === "ready" ? initial.state.opening : undefined;
	const opening = stored
		? loaded?.binding.evidence.signature === stored.binding.evidence.signature
			? loaded
			: undefined
		: loaded?.entry === entry
			? loaded
			: undefined;
	const projection = opening?.projection;
	// A separate Browse command puts the choice after the form command.
	// The link's rejected record must disappear from the trail. Back
	// restores the signed picker without launching the link again.
	const linkedPicker =
		opening?.next &&
		previousTaskShortcutPicker(doc, screen.moduleUuid, screen.formUuid);
	const retriesOwner =
		linkedPicker &&
		opening?.next?.moduleUuid === linkedPicker.moduleUuid &&
		opening.next.selectionUuid === linkedPicker.selectionUuid;
	const retryingLinkedCase =
		(target?.openedByLink || stored?.next !== undefined) &&
		!ownChoices &&
		(opening?.next?.moduleUuid === screen.moduleUuid || retriesOwner);
	/* Each opening this entry loads is saved on the session once. A later
	 * session change that drops it (a submission's next task, a new case)
	 * leaves it dropped, rather than handing the next entry of this form the
	 * records this one opened with. */
	const savedOpening = useRef<string | undefined>(undefined);
	useEffect(() => {
		// Save the empty prefix too: Android Back can return to the first choice.
		if (
			opening &&
			!stored &&
			savedOpening.current !== opening.binding.evidence.signature &&
			session.getState().previewSessionId === run
		) {
			savedOpening.current = opening.binding.evidence.signature;
			const rewound =
				retryingLinkedCase ||
				(opening.next &&
					opening.next.selectionUuid === target?.menuChoiceOnRewind);
			if (rewound) {
				setMenuSelection(screen.moduleUuid, undefined);
				if (retriesOwner && opening.next)
					setMenuSelection(opening.next.moduleUuid, undefined);
			}
			setTarget({
				...target,
				...(rewound && { cases: undefined, caseData: undefined }),
				formUuid: screen.formUuid,
				entryChoices: openingEntryChoices(opening.projection),
				opening,
			});
		}
	}, [
		opening,
		stored,
		retryingLinkedCase,
		retriesOwner,
		session,
		run,
		setTarget,
		setMenuSelection,
		target,
		screen.formUuid,
		screen.moduleUuid,
	]);
	const resetSelection = walkedPicker?.selectionUuid;
	const restart = useCallback(() => {
		setFailedChoice(undefined);
		setEntry(uuidv4());
		setTarget({
			...target,
			formUuid: screen.formUuid,
			opening: undefined,
			entryChoices:
				resetSelection && bound
					? [
							{
								selectionUuid: resetSelection,
								caseId: bound[0].caseId,
							},
						]
					: [],
			cases: bound,
		});
	}, [target, screen.formUuid, setTarget, bound, resetSelection]);
	// Back can restore an earlier choice at this same form address. Forward
	// can revisit the same signed opening, with its Search still standing.
	const choiceFailure =
		useIsCurrentBuilderMove(failedChoice?.move) &&
		failedChoice?.signature === stored?.binding.evidence.signature
			? failedChoice
			: undefined;
	const isCurrentChoice = ({ move, signature }: ChoiceVisit) => {
		const state = session.getState();
		return (
			mounted.current &&
			readBuilderHistoryMove() === move &&
			state.previewSessionId === run &&
			state.previewCaseTarget?.opening?.binding.evidence.signature === signature
		);
	};
	const failure =
		choiceFailure?.result ??
		(initial.state.kind !== "ready" ? initial.state : undefined);
	if (!stored && frames === "lookup-failed")
		return (
			<div className="space-y-3 p-4">
				<p role="alert">{runtimeMessage(language, "searchTableLoadFailed")}</p>
				<Button onClick={retryLookup}>
					{runtimeMessage(language, "tryAgain")}
				</Button>
			</div>
		);
	if (
		failure?.kind === "record-unavailable" ||
		failure?.kind === "record-not-selectable"
	) {
		const refused =
			failure.kind === "record-not-selectable" ? failure : undefined;
		const earlier = refused?.refused === "parent";
		const searchRewind = refused && "searchRewind" in refused;
		/* Back to the list the refused record was chosen on: a form step's
		 * list where the worker chose it inside the form, the earlier list
		 * with that choice and every choice made under it dropped where a
		 * parent was refused, asking for its case again on the way to this
		 * form (`moduleScreenNavigation.ts::previewEarlierListAgain`), and the
		 * form's own list otherwise. */
		const chooseAnother = () => {
			if (choiceFailure && !isCurrentChoice(choiceFailure)) return;
			if (refused?.refused === "form-step") {
				if (searchRewind) setSearchState(refused.menu, undefined);
				if (choiceFailure) setFailedChoice(undefined);
				else restart();
				return;
			}
			setSelectedCase(undefined);
			const formLocation = {
				moduleUuid: screen.moduleUuid,
				formUuid: screen.formUuid,
			};
			const caseTarget = session.getState().previewCaseTarget;
			if (refused && earlier) {
				setMenuSelection(refused.menu, undefined);
				for (const below of dependentMenuSelectionUuids(
					menuSource,
					refused.menu,
				))
					setMenuSelection(below, undefined);
			}
			if (refused && earlier) {
				const again = previewEarlierListAgain({
					target: caseTarget,
					form: formLocation,
					list: refused.menu,
					laterLists: refused.laterLists,
					opensOnChosenCase: (bound?.length ?? 0) > 0,
				});
				setTarget(again.target);
				session.getState().setPreviewParentCaseRequest(again.request);
				navigate.replace(again.location);
				return;
			}
			const back = previewCaseListReturn(caseTarget, formLocation);
			setTarget(back.target);
			navigate.replace({ kind: "cases", moduleUuid: back.moduleUuid });
		};
		return (
			<div className="flex h-full flex-col items-center justify-center gap-4 px-6">
				<div role="status" className="max-w-xs space-y-2 text-center">
					{refused && earlier ? (
						<>
							<h3 className="text-sm font-medium text-nova-text">
								Web Apps couldn't select an earlier record
							</h3>
							<p className="text-sm text-nova-text-muted">
								{refused.filterDraws
									? "Web Apps checks each record chosen on the way to this form against its list's filter again, and the record chosen on an earlier list didn't pass this time. That list's filter uses random() or uuid(), which draw a new value on every check. You can choose another record on that list."
									: "Web Apps checks each record chosen on the way to this form against its list's filter again, and the record chosen on an earlier list no longer passes it. The record may have changed since that list loaded. You can choose another record on that list."}
							</p>
						</>
					) : refused ? (
						<>
							<h3 className="text-sm font-medium text-nova-text">
								Web Apps couldn't select this record
							</h3>
							<p className="text-sm text-nova-text-muted">
								{refused.filterDraws
									? "Web Apps checks a chosen record against the list's filter again, and this record didn't pass this time. This filter uses random() or uuid(), which draw a new value on every check. Another record can be selected to continue."
									: searchRewind
										? "Search found this record, but Web Apps couldn't find it on the list for this step. You can choose another record from that list."
										: "Web Apps checks a chosen record against the list's filter again, and this record no longer passes it. The record may have changed since the list loaded. Another record can be selected to continue."}
							</p>
						</>
					) : (
						<>
							<h3 className="text-sm font-medium text-nova-text">
								This record is no longer available
							</h3>
							<p className="text-sm text-nova-text-muted">
								The record may have changed or moved out of this worker's
								access. Another record can be selected to continue.
							</p>
						</>
					)}
				</div>
				<button
					type="button"
					className={FORM_PRIMARY_ACTION_CLS}
					onClick={chooseAnother}
				>
					Choose another record
				</button>
			</div>
		);
	}
	/* The Search the form stood on cannot supply it. Where it is gone, ran on
	 * an app it could not run again for, or is not the Search the form names,
	 * reopening would name it again, so the worker runs that menu's Search
	 * again, from its Search screen as Search again on Results does. Where it
	 * ran again for the edited app and its results no longer hold the case
	 * the worker chose, or now find cases where the form was offered on
	 * finding none, the worker goes back to those results, which still
	 * stand. */
	if (failure?.kind === "search-unavailable") {
		const searchAgain = failure.reason === "unavailable";
		return (
			<div className="space-y-3 p-4">
				<p role="status">{failure.message}</p>
				<Button
					onClick={() => {
						if (searchAgain) setSearchState(failure.menu, manualSearch());
						setSelectedCase(undefined);
						const caseTarget = session.getState().previewCaseTarget;
						const formLocation = {
							moduleUuid: screen.moduleUuid,
							formUuid: screen.formUuid,
						};
						/* A Search run on an earlier list on the way to this form
						 * is run there again as that list asked for its case. */
						const laterLists = previewListsChosenAfter(
							menuSource.doc,
							screen.moduleUuid,
							failure.menu,
						);
						if (laterLists !== undefined) {
							const again = previewEarlierListAgain({
								target: caseTarget,
								form: formLocation,
								list: failure.menu,
								laterLists,
								opensOnChosenCase: (bound?.length ?? 0) > 0,
							});
							setTarget(again.target);
							session.getState().setPreviewParentCaseRequest(again.request);
							navigate.replace(again.location);
							return;
						}
						const back = previewSearchAgainReturn(
							caseTarget,
							formLocation,
							failure.menu,
						);
						setTarget(back.target);
						navigate.replace({ kind: "cases", moduleUuid: back.moduleUuid });
					}}
				>
					{searchAgain ? "Search again" : "Back to results"}
				</Button>
			</div>
		);
	}
	if (failure?.kind === "data-refused")
		return (
			<PreviewDataRefusalPanel
				surface="form"
				reason={failure.reason}
				moduleUuid={screen.moduleUuid}
			/>
		);
	if (failure && failure.kind !== "loading" && failure.kind !== "ready") {
		return (
			<div className="space-y-3 p-4">
				<p role="status">
					{"message" in failure ? failure.message : "Sign in to open the form."}
				</p>
				<Button onClick={restart}>Reopen form</Button>
			</div>
		);
	}
	if (!app || !opening || !projection)
		return (
			<p role="status" className="p-4 text-sm text-nova-text-muted">
				Opening the form
			</p>
		);
	const next = opening.next;
	if (next) {
		const choiceRequest = (row: PreviewCaseChoice) => ({
			app,
			form: screen.formUuid,
			module: screen.moduleUuid,
			run,
			entry: opening.entry,
			blueprintDigest: opening.blueprintDigest,
			persona,
			viewerTimeZone: viewerTimeZone(),
			navigationWidth: withNavigationWidth(device).windowWidth,
			previous: opening.binding.evidence,
			choice: {
				selection: next.selectionUuid,
				caseId: row.caseId,
				androidLookup: row.androidLookup,
				...(row.searchSource && {
					search: {
						...row.searchSource,
						answers: [...row.searchSource.answers],
						caseType: row.caseType ?? "",
					},
				}),
			},
		});
		const choose = async (row: PreviewCaseChoice, automatic: boolean) => {
			if (pending.current && isCurrentChoice(pending.current)) return;
			const visit = {
				move: readBuilderHistoryMove(),
				signature: opening.binding.evidence.signature,
			};
			pending.current = visit;
			const picker = {
				session: run,
				move: visit.move,
				moduleUuid: screen.moduleUuid,
				selectionUuid: next.selectionUuid,
			};
			// The candidate has been checked, even if it was the only match
			// and the worker never typed into the list. Reopening this picker
			// after refusal must not replay or auto-select that candidate.
			const refuse = (failure: RequestResult) => {
				session.getState().resolvePreviewFrame(picker, "refused");
				setFailedChoice({ ...visit, result: failure });
			};
			const isCurrent = () =>
				pending.current === visit && isCurrentChoice(visit);
			try {
				if (next.selectionUuid === target?.menuChoiceOnRewind) {
					// The command is still ahead of this choice. Search may have
					// claimed the case, but it still has to be on the browse list.
					const journal = session.getState().previewUnsyncedEntries;
					const documentState = docApi.getState().doc;
					const checked = await readSharedMenuCase({
						appId: app,
						doc,
						moduleUuid: next.moduleUuid,
						implicit: !ownChoices,
						caseId: row.caseId,
						chosenCaseIds: next.chosenCaseIds,
						device,
						personaUuid: persona,
						journal: journal?.run === run ? journal : undefined,
					});
					if (
						!isCurrent() ||
						docApi.getState().doc !== documentState ||
						session.getState().accessPhase !== "authorized" ||
						session.getState().previewUnsyncedEntries !== journal
					)
						return;
					if (checked.kind === "missing") {
						refuse({
							kind: "record-not-selectable",
							refused: "form-step",
							menu: next.moduleUuid,
							filterDraws: checked.filterDraws,
							laterLists: [],
							...(row.searchSource && { searchRewind: true as const }),
						});
						return;
					}
					if (checked.kind !== "selected") {
						refuse(
							checked.kind === "invalid-search"
								? { kind: "error", message: checked.message }
								: checked,
						);
						return;
					}
					setSelectedCase(undefined);
					setTarget(undefined);
					setMenuSelection(screen.moduleUuid, {
						...checked.selection,
						...(ownChoices && {
							sharedChoice: {
								formUuid: screen.formUuid,
								selectionUuid: next.selectionUuid,
							},
						}),
					});
					session.getState().setPreviewTaskContinuation({
						moduleUuid: screen.moduleUuid,
						previousFormUuid: screen.formUuid,
						selectingModuleUuids: [],
						caseDatabase: restoreOpeningCases(projection.cases),
					});
					if (automatic)
						navigate.replace({ kind: "module", moduleUuid: screen.moduleUuid });
					else navigate.openModule(screen.moduleUuid);
					return;
				}
				const result = await readFormOpeningAction(choiceRequest(row), device);
				if (!isCurrent()) return;
				if (result.kind !== "opening") {
					refuse(result);
					return;
				}
				issuedHere.current = result.evidence.signature;
				if (!automatic) pushBuilderHistory(window.location.href, false);
				else session.getState().resolvePreviewFrame(picker, "selected");
				const replacement = retryingLinkedCase
					? result.projection.cases.rows.find(
							(record) =>
								record.case_id === result.projection.primaryCaseIds[0],
						)
					: undefined;
				setTarget({
					...target,
					...(replacement && { cases: [previewCaseChoiceOf(replacement)] }),
					formUuid: screen.formUuid,
					entryChoices: openingEntryChoices(result.projection),
					opening: {
						...opening,
						projection: result.projection,
						binding: { ...opening.binding, evidence: result.evidence },
						activityNotice: result.activityNotice,
						next: result.next,
					},
				});
			} catch {
				if (isCurrent())
					refuse({
						kind: "error",
						message: "The chosen record could not be opened.",
					});
			} finally {
				if (pending.current === visit) pending.current = undefined;
			}
		};
		return (
			<section aria-label={next.name}>
				<header className="flex items-center gap-3 px-4 pt-3">
					{projection.choices.length > 0 && (
						<Button variant="ghost" onClick={() => window.history.back()}>
							Back
						</Button>
					)}
					<h1 className="font-display text-lg font-semibold">{next.name}</h1>
				</header>
				<CaseListScreen
					key={next.selectionUuid}
					screen={{ type: "caseList", moduleUuid: next.moduleUuid }}
					current
					entryStep={{
						...next,
						command: {
							kind: "form",
							module: screen.moduleUuid,
							form: screen.formUuid,
						},
						opening: {
							entry: opening.entry,
							blueprintDigest: opening.blueprintDigest,
							evidence: opening.binding.evidence,
						},
						sessionData: projection.sessionData,
						caseListLookupCounts: projection.caseListLookupCounts,
						selectedCases: projection.selectedCases,
						claimSearchResult: (row) =>
							claimFormSearchResultAction(choiceRequest(row), device),
						onChoose: (row, automatic) => {
							void choose(row, automatic);
						},
					}}
				/>
			</section>
		);
	}
	return (
		<FormScreen
			key={opening.entry}
			screen={screen}
			opening={opening}
			projection={projection}
			onReopen={restart}
			onSubmittedActivities={onSubmittedActivities}
		/>
	);
}
