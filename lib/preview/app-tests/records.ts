import { randomUUID } from "node:crypto";
import type { AppTestScope } from "@/lib/db/appTests";
import {
	afterEmptySearchRegistrationFormOf,
	alwaysOfferedRegistrationOf,
	effectiveCaseSearchConfig,
	type Form,
	moduleUuidOfForm,
	type Uuid,
} from "@/lib/domain";
import {
	formCaseSelections,
	menuEmittedAdvanced,
	menuEntriesAreAdvanced,
} from "@/lib/domain/advancedEntryDatums";
import { hasSearchRecordTabs } from "@/lib/domain/detailTabs";
import { drawsPerCaseRowCheck } from "@/lib/domain/expression/vocabulary/caseRowDraws";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { moduleFormsReadSearch } from "@/lib/domain/modules";
import { searchResultDetailColumns } from "@/lib/domain/searchResultDetail";
import { settledEditOf } from "@/lib/domain/settled";
import type { PreviewEntryChoice } from "@/lib/session/types";
import { caseListStep } from "../caseListPhase";
import { caseListRegistrationAdmission } from "../caseListRegistration";
import {
	androidSearchResultColumns,
	prepareAndroidSearchResultPage,
} from "../engine/androidSearchResultColumns";
import {
	projectedSearchColumns,
	readCases,
	runningCaseMembershipQuery,
} from "../engine/caseDataBindingHelpers";
import type { LoadCasesResult } from "../engine/caseDataBindingTypes";
import { previewNavigationMedia } from "../engine/navigationMedia";
import { sharedMenuChoice } from "../engine/previousTask";
import { searchInputInstanceValues } from "../engine/runtimeBindings";
import { searchOutcomeFromLoad } from "../engine/searchPhase";
import {
	retainSearchCalculation,
	submittedSearchResultDetailAnswers,
} from "../engine/searchResultDetailProjection";
import { searchResultsSnapshotFromInstance } from "../engine/searchResultsSnapshot";
import {
	recordsReadSearch,
	type ServerSearchRequest,
	type ServerSearchWorld,
	serverRecordsRead,
} from "../engine/serverSearchRead";
import { keepsAndroidSearchTile } from "../pinnedCaseTile";
import { previewPlatformRules } from "../platform";
import { searchAfterClear } from "../searchStanding";
import type { WorkerListPurpose } from "../workerModule";
import {
	type AppTestContext,
	appTestFlatSelection,
	appTestSearchResultWorld,
} from "./context";
import { readingSurface } from "./dataRefusal";
import { AppTestActionError } from "./errors";
import {
	appTestCanContinue,
	appTestFormOpening,
	appTestParentRequestOf,
	isCaseListMenuItemList,
} from "./navigation";
import type { AppTestScreen, AppTestSessionState } from "./types";

type RecordsScreen = Extract<AppTestScreen, { kind: "records" }>;

/** An Advanced entry uses its load's browse population even when the
 * choice belongs to the menu. Resolve it from the requesting route on
 * every read, including the first list, Previous and its replacement. */
export function appTestListPurpose(
	context: AppTestContext,
	screen: RecordsScreen,
): WorkerListPurpose | undefined {
	if (
		isCaseListMenuItemList(context, screen) &&
		menuEmittedAdvanced(context.doc, screen.moduleUuid)
	)
		return "advanced-list-item";
	const route =
		screen.formEntry?.moduleUuid ??
		appTestParentRequestOf(screen)?.requestingModuleUuid ??
		screen.moduleUuid;
	return menuEntriesAreAdvanced(context.doc, route)
		? "form-selection"
		: undefined;
}

/** A keyed registration return and a standalone Search both show results,
 * but only Search carries a worker's answer to the remote request. */
export function appTestEntrySearch(
	context: AppTestContext,
	screen: RecordsScreen,
): boolean {
	const menu = context.doc.modules[screen.moduleUuid];
	return (
		!!screen.formEntry &&
		screen.registeredCaseId === undefined &&
		recordsReadSearch(menu, screen) &&
		!moduleFormsReadSearch(menu)
	);
}

/** Formplayer rebuilds a frame on the original browse datum. Its full
 * nodeset decides membership, including the list filter, earlier choices,
 * parent index and excluded owners. A rejected ID restarts the step with
 * its normal Search and automatic selection behavior. */
export async function recheckAppTestEntryChoice(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	source: RecordsScreen,
	caseId: string,
): Promise<RecordsScreen | undefined> {
	const screen: RecordsScreen = {
		kind: "records",
		moduleUuid: source.moduleUuid,
		formEntry: source.formEntry,
		taskCases: source.taskCases,
	};
	// Only the membership check reads the local datum before auto-launch.
	// The screen returned on rejection still uses the authored workflow.
	const menu = context.doc.modules[screen.moduleUuid];
	const search = effectiveCaseSearchConfig(menu);
	const local =
		search && !search.formsReadSearch
			? {
					...context,
					doc: settledEditOf(context.doc, (draft) => {
						draft.modules[screen.moduleUuid] = {
							...menu,
							caseSearchConfig: { ...search, workflow: "listFirst" },
						};
					}),
				}
			: context;
	const { read } = await prepareAppTestRecords(local, scope, {
		...state,
		screen,
	});
	if (!read?.restoreScope) return screen;
	const rows = await readingSurface("list", () =>
		context.store.query({
			...runningCaseMembershipQuery(read),
			caseIds: [caseId],
		}),
	);
	if (rows.some((row) => row.case_id === caseId)) return;
	// MenuSessionFactory.rebuildSessionFromFrame checks the references,
	// but a rejected step leaves needsFullInit false. Only a submitted
	// frame gets this landing, separate from a worker's Search choice.
	if (!appTestEntrySearch(context, source)) screen.partialFrame = true;
	return screen;
}

/** Web Apps rebuilds link and Previous choices in order. If the list
 * rejects a common choice, the worker has not reached a form command yet.
 * A replacement therefore opens the menu even on a link to a form. */
export async function resumeAppTestEntry(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	target: {
		kind: "menu" | "form" | "record-selection";
		moduleUuid: Uuid;
		formUuid: Uuid;
	},
	carried: readonly PreviewEntryChoice[],
	cases: AppTestSessionState["deviceCases"],
): Promise<AppTestSessionState> {
	const open = (choices: readonly PreviewEntryChoice[]): AppTestScreen =>
		target.kind === "menu" && choices.length > 0
			? {
					kind: "menu",
					moduleUuid: target.moduleUuid,
					sharedFormUuid: target.formUuid,
					taskCases: cases,
				}
			: appTestFormOpening(
					context,
					state,
					target.moduleUuid,
					target.formUuid,
					choices,
					cases,
				);
	if (context.rules.automaticChoiceRewind === "keep-result" || !carried.length)
		return { ...state, screen: open(carried) };
	const pending = new Map(carried.map((row) => [row.selectionUuid, row]));
	let screen = open([]);
	while (screen.kind === "records" && screen.formEntry) {
		const entry = screen.formEntry;
		const choice = pending.get(entry.next.selectionUuid);
		if (!choice) break;
		const retry = await recheckAppTestEntryChoice(
			context,
			scope,
			state,
			screen,
			choice.caseId,
		);
		if (retry) {
			const selections = { ...state.selections };
			for (const row of formCaseSelections(context.doc, target.formUuid))
				if (row.source.kind === "choose" && pending.has(row.uuid))
					delete selections[row.source.module];
			// Even a frame retaining the command for a later picker can
			// stop before it when the shared choice no longer qualifies.
			const common = sharedMenuChoice(
				context.doc,
				target.formUuid,
				target.moduleUuid,
			);
			if (
				target.kind === "menu" ||
				(common?.menu === target.moduleUuid &&
					common.selection === choice.selectionUuid)
			) {
				// A shortcut keeps this choice on the listing menu, even
				// when the picker belongs to the menu that owns the forms.
				delete selections[target.moduleUuid];
				retry.formEntry = {
					...entry,
					opensMenu: true,
				};
			}
			return { ...state, screen: retry, selections };
		}
		pending.delete(choice.selectionUuid);
		screen = open([
			...entry.choices,
			{ ...choice, earlierValues: entry.values },
		]);
	}
	return { ...state, screen };
}

export function appTestFormEntryRead(
	entry: NonNullable<RecordsScreen["formEntry"]>,
) {
	return {
		routeModuleUuid: entry.moduleUuid,
		sessionData: entry.sessionData,
		chosenCaseIds: entry.next.chosenCaseIds,
		under: entry.next.under,
	};
}

/** The session an App Test's server-side search reads. */
export function appTestSearchWorld(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
): ServerSearchWorld {
	return {
		doc: context.doc,
		language: context.language,
		appId: scope.appId,
		projectId: scope.projectId,
		identity: context.identity,
		device: context.device,
		deviceCases:
			state.screen.kind === "records" && state.screen.formEntry
				? (state.screen.taskCases ?? state.deviceCases)
				: state.deviceCases,
		lookup: context.lookup,
		caseTypeSchemas: context.caseTypeSchemas,
		timeZone: context.clock.timeZone,
		viewerLocation: context.viewerLocation,
		restoreScope: context.restoreScope,
		selections: state.selections,
		earlierSearchAnswers: appTestRouteSearchAnswers(context, state),
	};
}

/** Lists on this task's route, newest first. A submission may carry the
 * same case into another form. Its earlier Search belongs to Back alone. */
export function* appTestRouteLists(state: AppTestSessionState) {
	for (let index = state.history.length - 1; index >= 0; index--) {
		const frame = state.history[index];
		if (
			frame.kind === "form" ||
			frame.kind === "home" ||
			frame.kind === "device-home"
		)
			return;
		if (frame.kind === "records") yield { frame, index };
	}
}

/** The signed journey's navigation history owns the queries. A draft or
 * a failed search cannot supply an earlier answer instance. */
function appTestRouteSearchAnswers(
	context: AppTestContext,
	state: AppTestSessionState,
) {
	const answers = new Map<string, Readonly<Record<string, string>>>();
	for (const { frame } of appTestRouteLists(state)) {
		if (
			!frame.completedInlineSearch ||
			answers.has(frame.moduleUuid) ||
			!(state.selections[frame.moduleUuid]?.cases.length ?? 0)
		)
			continue;
		const inputs =
			context.doc.modules[frame.moduleUuid].caseListConfig?.searchInputs ?? [];
		const values = new Map(
			frame.searchAnswers?.map(({ name, value }) => [name, value]),
		);
		answers.set(
			frame.moduleUuid,
			Object.fromEntries(
				searchInputInstanceValues(inputs, values, {
					tool: true,
					opening: frame.searchEntry?.defaultSearch,
					searchAnswerSource: context.rules.searchAnswerSource,
				}),
			),
		);
	}
	return answers;
}

/** On desktop Web Apps the pane that searches after Clear stays beside
 * Results. An automatic selection has no such pane. */
export function appTestSearchAfterClear(
	context: AppTestContext,
	screen: RecordsScreen,
) {
	const module = menuWithInheritedCaseSettings(context.doc, screen.moduleUuid);
	if (!module) return false;
	const automaticSelection =
		!screen.formEntry &&
		module.caseListConfig?.selection?.autoSelect === true &&
		appTestCanContinue(context, screen);
	return searchAfterClear(
		effectiveCaseSearchConfig(module)?.searchOnClear === true &&
			!automaticSelection,
		context.rules,
		context.device.windowWidth,
	);
}

export function appTestNeedsSearchAgain(
	context: AppTestContext,
	screen: RecordsScreen,
) {
	return (
		screen.visibleList === "results" &&
		context.rules.searchAnswerSource === "widgets" &&
		!appTestSearchAfterClear(context, screen)
	);
}

/**
 * A records screen's search and the read its Results run, without the page
 * window (`engine/serverSearchRead.ts`). A search's form reads the same read
 * unpaged (`run.ts::appTestSearchResults`).
 */
export async function prepareAppTestRecords(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	press?: ServerSearchRequest["answers"] | "clearSearch" | "observe",
) {
	const screen = state.screen;
	if (screen.kind !== "records")
		throw new AppTestActionError("Open a record list first.");
	const reopen =
		press !== undefined &&
		press !== "observe" &&
		appTestNeedsSearchAgain(context, screen);
	const answers = typeof press === "string" ? undefined : press;
	const registeredCaseId =
		!reopen && answers === undefined ? screen.registeredCaseId : undefined;
	const listsNoRow =
		registeredCaseId !== undefined && screen.listsNoRow === true
			? (true as const)
			: undefined;
	const world = appTestSearchWorld(context, scope, state);
	// Search and Clear both need Search again when Results hides the pane.
	// Formplayer opens a fresh manager with null inputs in that case
	// (MenuSessionRunnerService.answerQueryPrompts). Sync can restore an
	// earlier submission only while the same Search still stands.
	const submitted = reopen
		? undefined
		: (screen.searchAnswers ?? screen.dormantSearch?.submitted);
	const entry = reopen
		? undefined
		: (screen.searchEntry ?? screen.dormantSearch?.entry);
	/* The Search evaluation names its own reads' surfaces (the Search
	 * action's condition the list's, the Search screen's the search's); what
	 * is left is the Results read, the list's, as Preview shows it. */
	const { search, searched, read, refusal } = await readingSurface("list", () =>
		serverRecordsRead(
			world,
			{
				moduleUuid: screen.moduleUuid,
				selectingForModuleUuid:
					appTestParentRequestOf(screen)?.requestingModuleUuid,
				...(screen.formEntry
					? { formEntry: appTestFormEntryRead(screen.formEntry) }
					: { listPurpose: appTestListPurpose(context, screen) }),
				submitted,
				entry,
				searchReopened: reopen,
				checkSearchAgain:
					press === "observe" &&
					submitted !== undefined &&
					context.rules.searchClear &&
					!appTestSearchAfterClear(context, screen),
				promptObservations: "capture",
				answers,
				registeredCaseId,
				...(listsNoRow !== undefined && { listsNoRow }),
			},
			(reason) =>
				new AppTestActionError(
					reason === "parent-required"
						? "Select the required parent record first."
						: "This menu has no record list.",
				),
		),
	);
	// A new submission or a change between Browse and Search replaces the
	// list. Neither checked cases nor the page belong to the replacement.
	const sameList =
		answers === undefined &&
		(screen.servedSearch === undefined || screen.servedSearch === searched);
	const next = {
		...state,
		screen: {
			...screen,
			// An auto-launched Search has its own prompts or actual Results.
			partialFrame:
				read?.restoreScope &&
				answers === undefined &&
				screen.offset === undefined
					? screen.partialFrame
					: undefined,
			searchAnswers: search.submitted,
			dormantSearch:
				!search.relevant && submitted !== undefined
					? { submitted, entry }
					: undefined,
			completedInlineSearch: undefined as true | undefined,
			resultDetails: undefined as Extract<
				AppTestSessionState["screen"],
				{ kind: "records" }
			>["resultDetails"],
			// Browsing alone never creates a Search entry or keeps a
			// rejected prompt in front of the local list.
			searchEntry:
				search.relevant && search.paneRefusal === undefined
					? {
							draft: search.draft,
							errors: search.errors,
							...(search.responseReplaced && {
								responseReplaced: true as const,
							}),
							...(search.defaultSearch && { defaultSearch: true as const }),
							...(screen.searchEntry?.cleared &&
								!search.hasSubmitted && { cleared: true as const }),
						}
					: undefined,
			registeredCaseId,
			listsNoRow,
			offset: sameList ? screen.offset : 0,
			checkedCaseIds: sameList ? screen.checkedCaseIds : undefined,
			drawnOrder: sameList ? screen.drawnOrder : undefined,
		},
	};
	return { state: next, search, searched, read, refusal, sameList };
}

/**
 * The search a form runs as it opens past a registration's return that
 * chose the case it registered (`searchesFromStart`): the menu's Search
 * screen built afresh and run as the replay runs it, from every field's
 * starting value and every hidden value, as the menu's default search where
 * its query is one (`registrationReturnSearch.ts`). Formplayer has no
 * posted widget dictionary on this replay, even on a Search-first menu.
 */
export async function appTestStartingSearch(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	moduleUuid: Uuid,
) {
	return readingSurface("search", () =>
		serverRecordsRead(
			appTestSearchWorld(context, scope, state),
			{ moduleUuid, registrationReturn: true, promptObservations: "capture" },
			(reason) =>
				new AppTestActionError(
					reason === "parent-required"
						? "Select the required parent record first."
						: "This menu has no record list.",
				),
		),
	);
}

export async function appTestRecords(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	press?: ServerSearchRequest["answers"] | "observe",
	automaticMaximum?: number,
) {
	const prepared = await prepareAppTestRecords(context, scope, state, press);
	return readPreparedRecords(context, prepared, automaticMaximum);
}

async function readPreparedRecords(
	context: AppTestContext,
	prepared: Awaited<ReturnType<typeof prepareAppTestRecords>>,
	automaticMaximum?: number,
) {
	const { state: next, search, searched, read, refusal } = prepared;
	const screen = next.screen;
	const menu = context.doc.modules[screen.moduleUuid];
	// The worker plan has already removed calculations a named tile drops.
	// A draw in one of those calculations cannot shuffle this list.
	const draws =
		automaticMaximum === undefined &&
		read?.order?.plan.calculations.some(({ sort }) =>
			drawsPerCaseRowCheck(sort.expression),
		);
	const drawLoad =
		draws && context.rules.orderDraws === "per-load"
			? (screen.drawnOrder?.load ?? randomUUID())
			: undefined;
	const completedSearch =
		searched && read?.searchPopulation?.request !== undefined;
	const resultColumns =
		completedSearch &&
		search.submitted !== undefined &&
		context.rules.searchResultDetailText
			? searchResultDetailColumns(context.doc, menu)
			: [];
	const resultSearchAnswers =
		resultColumns.length > 0
			? submittedSearchResultDetailAnswers(
					resultColumns,
					search.expressionValues,
					menu.caseListConfig?.searchInputs,
				)
			: undefined;
	const boundedFlatClose =
		automaticMaximum !== undefined &&
		!screen.formEntry &&
		!!appTestFlatSelection(
			context.doc,
			screen.moduleUuid,
			context.doc.formOrder[screen.moduleUuid]?.[0],
		);
	const captured: {
		snapshot?: typeof screen.resultSnapshot;
		primaryIds?: ReadonlySet<string>;
	} = {};
	screen.offeredResultIds = undefined;
	const androidResults =
		completedSearch &&
		previewPlatformRules(context.device.platform).searchResultCalculations ===
			"returned-records";
	const androidColumns =
		androidResults && automaticMaximum === undefined
			? androidSearchResultColumns(menu, "list", context.doc, read?.order?.plan)
			: [];
	const retainInstance =
		searched &&
		(hasSearchRecordTabs(context.doc, menu) ||
			(androidResults &&
				(androidSearchResultColumns(menu, "detail", context.doc).length > 0 ||
					keepsAndroidSearchTile(context.doc, menu, read?.order?.plan))));
	const result =
		refusal !== undefined
			? ({
					kind: "invalid-search",
					message: refusal,
					repair: "settings",
				} as const)
			: read === undefined
				? undefined
				: await readingSurface("list", () =>
						readCases(
							context.store,
							{
								...read,
								// EntityScreen.initListSubScreen gets no rows on a partial
								// frame. Automatic selection still sees the references.
								...(screen.partialFrame &&
									automaticMaximum === undefined && { caseIds: [] }),
								...(drawLoad &&
									read.order && {
										order: { ...read.order, drawLoad },
									}),
								...(resultSearchAnswers && { resultSearchAnswers }),
								...(automaticMaximum === undefined
									? { page: { offset: screen.offset ?? 0, limit: 50 } }
									: {
											datumOrder: true,
											automaticMaximum,
											...(boundedFlatClose && { boundedFlatClose: true }),
										}),
							},
							read.searchPopulation?.request &&
								(retainInstance || androidResults)
								? {
										...(androidResults && {
											projectedSearchColumns: projectedSearchColumns(
												menu,
												context.device.platform,
											),
										}),
										...(retainInstance && {
											keepInstance: async (instance) => {
												captured.snapshot = searchResultsSnapshotFromInstance(
													instance,
													false,
													read.searchResultStorage === "indexed"
														? true
														: undefined,
												);
												captured.primaryIds = new Set(instance.primaryIds);
												return undefined;
											},
										}),
										...(androidColumns.length > 0 && {
											preparePage: (sorted) =>
												prepareAndroidSearchResultPage({
													doc: context.doc,
													menu,
													bindings: read.bindings,
													columns: androidColumns,
													sorted,
													optimized: read.order?.normalizeSort === true,
													indexed:
														read.searchResultStorage === "indexed"
															? true
															: undefined,
													loadWorld: () =>
														appTestSearchResultWorld(
															context,
															next,
															screen.taskCases,
														),
													locale: read.order?.locale,
													timeZone: context.clock.timeZone,
												}),
										}),
									}
								: undefined,
						),
					);
	screen.resultSnapshot = captured.snapshot;
	const primary = captured.primaryIds;
	const offered =
		(draws || primary) &&
		result?.kind === "rows" &&
		automaticMaximum === undefined
			? offeredAppTestRows(result).map((row) => row.case_id)
			: undefined;
	screen.drawnOrder = draws
		? { load: drawLoad, offered: offered ?? [] }
		: undefined;
	if (primary && offered)
		screen.offeredResultIds = offered.filter((id) => primary.has(id));
	const detailIds = resultColumns.flatMap((column) =>
		"onDetail" in column && column.onDetail ? [column.columnUuid] : [],
	);
	if (
		result?.kind === "rows" &&
		detailIds.length > 0 &&
		automaticMaximum === undefined
	)
		screen.resultDetails = offeredAppTestRows(result).map((row) => ({
			caseId: row.case_id,
			values: detailIds.map((id) =>
				retainSearchCalculation(id, row.calculated[id] ?? null),
			),
		}));
	// Each action serializes a completed read, so its launch and search share
	// this one attempt. No caller can provide a stale or privileged launch.
	const outcome = result && searchOutcomeFromLoad(result);
	// A rejected edit keeps the earlier submission but yields no list to
	// act on. The worker stays on Search even when the menu opens on Results.
	const step =
		result === undefined
			? "search"
			: caseListStep({
					workflow: search.workflow,
					formsReadSearch: search.formsReadSearch,
					searchRelevant: search.relevant,
					searchReopened: screen.searchEntry?.cleared === true,
					hasSubmitted: search.hasSubmitted,
					submittedFoundNothing: result.kind === "empty",
					rules: context.rules,
				});
	if (searched && moduleFormsReadSearch(menu) && outcome?.kind === "completed")
		screen.completedInlineSearch = true;
	screen.visibleList = step === "search" ? undefined : step;
	screen.servedSearch = screen.visibleList ? searched : undefined;
	const records = {
		state: next,
		step,
		search,
		searched,
		completedSearch,
		result,
	};
	if (!screen.visibleList) return { ...records, registration: undefined };
	const candidateUuid = afterEmptySearchRegistrationFormOf(
		context.doc,
		screen.moduleUuid,
	);
	const candidate =
		candidateUuid === undefined ? undefined : context.doc.forms[candidateUuid];
	const emptySearch =
		search.hasSubmitted &&
		outcome?.kind === "completed" &&
		outcome.matchCount === 0 &&
		screen.registeredCaseId === undefined;
	const admission = caseListRegistrationAdmission({
		doc: context.doc,
		formUuid: candidateUuid,
		moduleUuid: screen.moduleUuid,
		launch: search.hasSubmitted
			? { moduleUuid: screen.moduleUuid, attempt: 0 }
			: undefined,
		searchState:
			search.hasSubmitted && outcome?.kind === "completed"
				? {
						kind: "completed",
						attempt: 0,
						submission: "app-test-read",
						answers: Object.fromEntries(
							(search.submitted ?? []).map(({ name, value }) => [name, value]),
						),
						matchCount: outcome.matchCount,
						// A search a registration's return keyed to its case is no
						// search that found nothing, whatever its list shows.
						...(screen.registeredCaseId !== undefined && {
							registeredCaseId: screen.registeredCaseId,
						}),
					}
				: undefined,
	});
	const regular = alwaysOfferedRegistrationOf(context.doc, screen.moduleUuid);
	const offerVisible =
		!(
			!previewPlatformRules(next.platform).searchResultListActions && searched
		) &&
		(regular?.showWhen?.kind === "empty-search"
			? emptySearch
			: search.formActionRelevant);
	// Android prepares this options-menu icon on the browse screen itself,
	// before a worker needs to choose Register or an existing record.
	if (
		previewPlatformRules(next.platform).addressedMedia === "media-mount" &&
		offerVisible &&
		regular !== undefined &&
		previewNavigationMedia(context.doc, context.language).iconAddressAt(regular)
	)
		throw new AppTestActionError(
			"CommCare for Android cannot open this record list because its Register icon uses a web address.",
		);
	return {
		...records,
		registration:
			admission.kind === "admitted" && candidate !== undefined
				? {
						form: candidate,
						moduleUuid: screen.moduleUuid,
						arm: "after-empty-search",
					}
				: offerVisible
					? alwaysOfferedRegistrationForm(context, screen.moduleUuid)
					: undefined,
	};
}

export function offeredAppTestRows(
	result: Extract<LoadCasesResult, { kind: "rows" }>,
) {
	return result.grouped
		? result.grouped.groups.flatMap((group) => group.rows.slice(0, 1))
		: result.rows;
}

/** Revalidate the identities on the page actually offered to this session.
 * The store applies caseIds after the Search cutoff and the device predicate.
 * Restricting the query to the page's first row per group also keeps another
 * group member from becoming a choice on a redraw. */
export async function appTestChoiceRows(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	checkedMaximum?: number,
) {
	const screen = state.screen;
	const prepared = await prepareAppTestRecords(context, scope, state);
	// A clock condition can switch Browse and Search between the page
	// and a choice. Even a case in both lists needs the right claim and
	// submitted answers. The worker must see that new list first.
	if (!prepared.sameList)
		throw new AppTestActionError(
			"The record list changed. You can check it again before choosing a record.",
		);
	// Checked records can span pages. Verify them against the complete
	// current datum, only after confirming it is still the one they came from.
	if (screen.kind !== "records" || checkedMaximum !== undefined)
		return readPreparedRecords(context, prepared, checkedMaximum);
	// Replaying a page to select a case would replace its Web Apps calculations
	// or Android response before the worker can expand Details above a form.
	const offered =
		screen.offeredResultIds ??
		screen.drawnOrder?.offered ??
		screen.resultDetails?.map(({ caseId }) => caseId);
	if (!offered) return readPreparedRecords(context, prepared);
	const { read, refusal } = prepared;
	const allowed = read?.caseIds && new Set(read.caseIds);
	const result =
		read && refusal === undefined && offered.length > 0
			? await readingSurface("list", () =>
					readCases(context.store, {
						...read,
						datumOrder: true,
						caseIds: allowed
							? offered.filter((id) => allowed.has(id))
							: offered,
					}),
				)
			: undefined;
	return { state: { ...state, screen }, result };
}

/** A registration a records screen offers: the form, the menu that holds
 *  it, and the arm that offers it. */
export interface AppTestRecordsRegistration {
	readonly form: Form;
	readonly moduleUuid: Uuid;
	readonly arm: "after-empty-search" | "always";
}

/** The form the host's list always offers, on every read of its records,
 *  with no search and no admission to pass: the Register action shows
 *  wherever the list shows, and the form opens in its own menu. */
function alwaysOfferedRegistrationForm(
	context: AppTestContext,
	hostModuleUuid: Uuid,
): AppTestRecordsRegistration | undefined {
	const slot = alwaysOfferedRegistrationOf(context.doc, hostModuleUuid);
	if (slot === undefined) return undefined;
	const form = context.doc.forms[slot.formUuid];
	const moduleUuid = moduleUuidOfForm(context.doc, slot.formUuid);
	return form === undefined || moduleUuid === undefined
		? undefined
		: { form, moduleUuid, arm: "always" };
}
