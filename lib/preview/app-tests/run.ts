import { CaptureSubmissionRejectedError } from "@/lib/case-store";
import { readAliasLinkWitnesses } from "@/lib/case-store/aliasLinkWitness";
import type { AppTestScope } from "@/lib/db/appTests";
import { workerWording } from "@/lib/doc/localizationWorkspace";
import {
	assignedLocationUuids,
	caseSelectionCardinality,
	effectiveCaseSearchConfig,
	orderedColumns,
	orderedOrganizationLevels,
	type Uuid,
} from "@/lib/domain";
import { normalizeCaseScalarTextValue } from "@/lib/domain/caseScalarText";
import { APP_TEST_RECORD_LIMIT } from "@/lib/domain/caseSelectionLimits";
import { formContentUuid } from "@/lib/domain/formEntryCases";
import { formSubmissionConfirmation } from "@/lib/domain/formSubmissionConfirmation";
import { formSubmitWording } from "@/lib/domain/formSubmitLabel";
import {
	formSubmitWordingId,
	type GeneratedWordingRole,
	generatedWordingId,
} from "@/lib/domain/generatedWording";
import { languageDirection } from "@/lib/domain/languageRegistry";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	effectiveAppLocalization,
	parseLanguageTag,
} from "@/lib/domain/localization";
import {
	projectLocalizedAppName,
	projectLocalizedForm,
} from "@/lib/domain/localizedBlueprintProjection";
import type { NavigationMedia } from "@/lib/domain/navigationMedia";
import { PLATFORM_LABELS, type Platform } from "@/lib/domain/platforms";
import {
	androidAppName,
	missingAndroidApps,
	type RequiredAndroidApp,
} from "@/lib/domain/requiredAndroidApps";
import { locationFixtureRows } from "@/lib/organization/footprint";
import type {
	PreviewCaseChoice,
	PreviewMenuCaseSelection,
} from "@/lib/session/types";
import { EMPTY_AFTER_SUBMIT_STACK } from "../afterSubmitStack";
import { caseListMenuItemDetailAction } from "../caseListMenuItemRoute";
import { caseListActionChoices } from "../caseListRegistration";
import { caseMapRows, workerMapFields, workerMapOffered } from "../caseMap";
import {
	caseSelectionRowAction,
	entryChoiceBehavior,
} from "../caseSelectionNavigation";
import { deviceHomeButtons } from "../deviceHome";
import { caseRowToFormPreload } from "../engine/caseDataBindingClient";
import type { CaseRowWithCalculated } from "../engine/caseDataBindingTypes";
import {
	localDeviceCasePatch,
	overlayCaseDatabasePatch,
} from "../engine/caseDatabasePatch";
import { evaluateForm } from "../engine/evaluateForm";
import { appReadsPlaces } from "../engine/expressionCaseReads";
import { allocatesEntryCases } from "../engine/formLinkEvaluation";
import { previewNavigationMedia } from "../engine/navigationMedia";
import {
	SearchChoiceUnavailable,
	type SearchClaimSource,
	searchClaimMemberships,
	searchClaimSelection,
} from "../engine/searchClaimSelection";
import { drawnSearchInputs, hasNonEmptyValue } from "../engine/searchRunState";
import { availablePages } from "../engine/sectionPaging";
import {
	recordsReadSearch,
	searchedReading,
	serverSearchResults,
} from "../engine/serverSearchRead";
import {
	type CaseDatabaseSnapshot,
	type CompletedFormSearch,
	formReadsSearchScore,
	formSearchReads,
} from "../engine/xpathInstances";
import { previewPlatformRules } from "../platform";
import {
	REGISTERED_CASE_NOT_FOUND,
	startingSearchOutcome,
} from "../registrationReturnSearch";
import { runtimeLanguage, runtimeMessage } from "../runtimeMessages";
import {
	claimableCaseIds,
	claimPostsAtResult,
	formEntryClaimChoices,
	previewCaseChoiceOf,
} from "../searchClaims";
import { previewSearchClearOffered, searchAfterClear } from "../searchStanding";
import { projectWorkerModule } from "../workerModule";
import {
	type AppTestContext,
	appTestFlatSelection,
	readAppTestDeviceCaseDatabase,
} from "./context";
import {
	appTestDataRefusal,
	appTestRefusalSentence,
	readingSurface,
} from "./dataRefusal";
import {
	appTestCellProjector,
	appTestDetails,
	appTestFormCaseContext,
} from "./details";
import { AppTestActionError, expectedAppTestRefusal } from "./errors";
import {
	appTestCanContinue,
	appTestCaseListMenuEntry,
	appTestCaseListScreen,
	appTestEntryScreen,
	appTestHistoryEntry,
	appTestMenuSelection,
	appTestMenus,
	appTestRecordsHaveDetails,
	appTestScreenCaseLists,
	appTestScreenForms,
	appTestSearchSource,
	appTestStepBack,
	caseListMenuItemLanding,
	enterAppTestForm,
	enterAppTestMenu,
	isCaseListMenuItemList,
	selectAppTestRecords,
} from "./navigation";
import {
	appTestChoiceRows,
	appTestEntrySearch,
	appTestFormEntryRead,
	appTestRecords,
	appTestSearchWorld,
	appTestStartingSearch,
	offeredAppTestRows,
	prepareAppTestRecords,
	recheckAppTestEntryChoice,
} from "./records";
import { retainSubmittedCases } from "./retainedState";
import { submitAppTest } from "./submission";
import type {
	AppTestAction,
	AppTestCaseSnapshot,
	AppTestScreen,
	AppTestSessionState,
} from "./types";

type Scope = AppTestScope & {
	role: string;
	blueprintSeq: number;
	blueprintDigest: string;
};
type Observation = Record<string, unknown>;

/** Choosing a row requires Android to draw it even in a journey without a viewport. */
function requireAndroidChoiceIcon(
	context: AppTestContext,
	platform: Platform,
	carrier: NavigationMedia | undefined,
): void {
	if (
		previewPlatformRules(platform).addressedMedia === "media-mount" &&
		previewNavigationMedia(context.doc, context.language).iconAddressAt(carrier)
	)
		throw new AppTestActionError(
			"CommCare for Android cannot open this choice because its icon uses a web address.",
		);
}

type FormScreen = Extract<AppTestScreen, { kind: "form" }>;
type CompletedFormObservation = {
	readonly screen: FormScreen;
	readonly result: Awaited<ReturnType<typeof evaluateForm>>;
};

function controlText(
	context: AppTestContext,
	owner: string,
	role: GeneratedWordingRole,
	overrideOnly = false,
) {
	return workerWording(
		context.doc,
		context.language,
		generatedWordingId(owner, role),
		overrideOnly,
	);
}

/** The entry's device world: its cases and, for an app whose forms read
 * places, the worker's `locations` fixture, which the session's restore
 * delivers beside them (as Preview's snapshot carries it). */
function appTestEntryCases(
	context: AppTestContext,
	state: AppTestSessionState,
	cases: CaseDatabaseSnapshot,
): CaseDatabaseSnapshot {
	const workerGroups = context.workerGroups;
	if (!appReadsPlaces(context.doc)) return { ...cases, workerGroups };
	const persona =
		state.personaUuid === null
			? undefined
			: context.doc.personas?.[state.personaUuid];
	return {
		...cases,
		workerGroups,
		locations:
			persona === undefined ||
			orderedOrganizationLevels(context.doc).length === 0
				? []
				: locationFixtureRows(context.doc, persona, context.locations),
	};
}

/**
 * What the search of a menu whose forms read the search returned to a form of
 * it that reads it: the latest search this session ran on that module's records,
 * read again unpaged and capped as Preview's form reads it
 * (`searchResultsSnapshot.ts`). A form reached without that search has none
 * to read, which the device never allows.
 */
async function appTestCompletedSearch(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	supplier: Uuid,
	needsResults: boolean,
	needsScore: boolean,
): Promise<CompletedFormSearch> {
	const refused = () =>
		new AppTestActionError(
			`${runtimeMessage(context.language, "searchResultsRefusalTitle")}. ${runtimeMessage(context.language, "searchResultsRefusalBody")}`,
		);
	for (let index = state.history.length - 1; index >= 0; index--) {
		const prior = state.history[index];
		if (prior.kind === "form" || prior.kind === "home") break;
		if (prior.kind !== "records" || prior.moduleUuid !== supplier) continue;
		if (
			prior.searchAnswers === undefined &&
			prior.registeredCaseId === undefined
		)
			throw refused();
		/* Past a registration's return that chose the registered case, the
		 * form runs the search again from its starting values and opens only
		 * on a case that run finds (`registrationReturnSearch.ts`). */
		if (prior.searchesFromStart && prior.registeredCaseId !== undefined) {
			const started = await appTestStartingSearch(
				context,
				scope,
				{ ...state, selections: prior.shownWith },
				supplier,
			);
			const [error] = Object.values(started.search.errors);
			if (error !== undefined) throw new AppTestActionError(error);
			if (started.refusal !== undefined)
				throw new AppTestActionError(started.refusal);
			const results = await readingSurface("search", () =>
				serverSearchResults(context.store, started.read, needsScore),
			);
			if (!results || started.search.submitted === undefined) throw refused();
			if (
				startingSearchOutcome(
					{ kind: "data", snapshot: results },
					prior.registeredCaseId,
				).kind !== "data"
			)
				throw new AppTestActionError(REGISTERED_CASE_NOT_FOUND);
			return {
				menu: supplier,
				submission: `${supplier}/${index}`,
				answers: [...started.search.expressionValues],
				...(needsResults && { results }),
			};
		}
		const { read, refusal, search } = await prepareAppTestRecords(
			context,
			scope,
			{
				...state,
				selections: prior.shownWith,
				screen: prior,
			},
		);
		if (refusal !== undefined) throw new AppTestActionError(refusal);
		const results = needsResults
			? await readingSurface("search", () =>
					serverSearchResults(context.store, read, needsScore),
				)
			: undefined;
		if (needsResults && !results) throw refused();
		return {
			menu: supplier,
			submission: `${supplier}/${index}`,
			answers: [...search.expressionValues],
			...(results && { results }),
		};
	}
	throw refused();
}

/**
 * The world a form evaluation of this session reads, and the form screen
 * holding what the module's search returned to the entry. That snapshot is
 * taken once, at the entry's first evaluation, and every later step and the
 * submission read the one the screen holds, as Preview's form keeps the
 * snapshot it opened with (`hooks/useSearchResultsSnapshot.ts`). A new entry
 * (Back to a form, a linked form, another search) carries none and takes its
 * own.
 */
async function readAppTestFlatClose(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	caseType: string,
	caseIds: readonly string[],
	automaticMaximum?: number,
) {
	try {
		const cases = await context.store.readFlatCloseSelection({
			appId: scope.appId,
			restoreScope: context.restoreScope,
			caseType,
			caseIds,
			automaticMaximum,
			deviceCasePatch: localDeviceCasePatch(state.deviceCases),
		});
		if (!cases)
			throw new AppTestActionError(
				"The selected records are no longer available.",
			);
		return retainSubmittedCases(cases, state.deviceCases);
	} catch (error) {
		if (error instanceof CaptureSubmissionRejectedError)
			throw new AppTestActionError(error.message);
		throw error;
	}
}

async function appTestFormContext(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	screen: FormScreen,
) {
	const flatClose = appTestFlatSelection(
		context.doc,
		screen.moduleUuid,
		screen.formUuid,
	);
	if (flatClose && !screen.entry) {
		const selected = await readAppTestFlatClose(
			context,
			scope,
			state,
			flatClose.caseType,
			screen.caseIds,
			flatClose.selection.autoSelect ? flatClose.previewMaximum : undefined,
		);
		screen = { ...screen, entryCases: selected };
	}
	if (
		!screen.entry &&
		context.doc.forms[
			formContentUuid(context.doc, screen.formUuid)
		]?.caseOperations?.some((operation) =>
			operation.writes?.some((write) => write.fromLinkedRecord),
		)
	) {
		const aliasLinks = await readAliasLinkWitnesses(
			context.store,
			scope.appId,
			screen.entryCases,
		);
		if (aliasLinks) screen = { ...screen, aliasLinks };
	}
	let searches = screen.searches;
	let searchResults = screen.searchResults;
	if (searches === undefined) {
		const frames: CompletedFormSearch[] = [];
		for (const [supplier, read] of formSearchReads(
			context.doc,
			screen.formUuid,
			screen.moduleUuid,
		)) {
			const own = supplier === screen.moduleUuid;
			const needsResults =
				read.readsResults && (!own || searchResults === undefined);
			// A no-matches form already carries its exact submitted answers.
			if (own && screen.searchAnswers !== undefined && !needsResults) continue;
			const completed = await appTestCompletedSearch(
				context,
				scope,
				state,
				supplier,
				needsResults,
				formReadsSearchScore(context.doc, screen.formUuid),
			);
			if (own && completed.results !== undefined)
				searchResults = completed.results;
			if (!own || screen.searchAnswers === undefined) frames.push(completed);
		}
		searches = frames;
	}

	return {
		screen:
			searches.length || searchResults !== undefined
				? { ...screen, searches, searchResults }
				: screen,
		formContext: {
			appTest: true as const,
			identity: context.identity,
			device: context.device,
			locationFix: state.locationFix,
			cases: appTestEntryCases(context, state, screen.entryCases),
			aliasLinks: screen.aliasLinks,
			lookup: context.lookup,
			entry: screen.entry,
			captureEntry: true,
			session: {
				appId: scope.appId,
				routeModuleUuid: screen.moduleUuid,
				menuSelections:
					screen.caseListRegistrationLaunch?.selections ?? state.selections,
				entryChoices: screen.entryChoices,
				heldEntryValues: screen.heldEntryValues,
			},
			searches,
			searchAnswers: screen.searchAnswers,
			...(searchResults === undefined ? {} : { searchResults }),
		},
	};
}

function appTestClearOffered(
	context: AppTestContext,
	search: Awaited<ReturnType<typeof prepareAppTestRecords>>["search"],
) {
	return (
		search.relevant &&
		search.paneRefusal === undefined &&
		previewSearchClearOffered({
			platformClears: context.rules.searchClear,
			searched: hasNonEmptyValue(search.inputValues),
			typed: search.draftActive,
		})
	);
}

/** On desktop Web Apps the pane that searches after Clear stays beside
 * Results. An automatic selection has no such pane. */
function appTestSearchAfterClear(
	context: AppTestContext,
	screen: Extract<AppTestScreen, { kind: "records" }>,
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

async function observeScreen(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	completedForm?: CompletedFormObservation,
): Promise<{
	state: AppTestSessionState;
	observation: Observation;
	canClearSearch?: boolean;
}> {
	const screen = state.screen;
	if (completedForm && completedForm.screen !== screen)
		throw new Error(
			"A completed form observation belongs to a different screen.",
		);
	const persona =
		state.personaUuid === null
			? undefined
			: context.doc.personas?.[state.personaUuid];
	const worker = {
		personaUuid: state.personaUuid,
		name:
			state.personaUuid === null
				? "Myself"
				: context.doc.personas?.[state.personaUuid]?.name,
		role: persona?.userTypeUuid
			? context.doc.userTypes?.[persona.userTypeUuid]?.name
			: undefined,
		places: assignedLocationUuids(persona?.locations).map((uuid) => ({
			uuid,
			name: context.locations.find((place) => place.id === uuid)?.name,
			testOnly: context.testPlaceIds.includes(uuid),
		})),
		assignmentTestOnly:
			state.personaUuid !== null &&
			context.testAssignmentPersonaIds.includes(state.personaUuid),
	};
	switch (screen.kind) {
		case "device-home":
			return {
				state,
				observation: {
					screen: "device-home",
					name: projectLocalizedAppName(context.doc, context.language),
					worker,
					buttons: deviceHomeButtons(
						context.doc.appSettings,
						context.language,
					).map(({ label, available, reason }) => ({
						label,
						available,
						...(reason === undefined ? {} : { reason }),
					})),
				},
			};
		case "home":
			return {
				state,
				observation: {
					screen: "home",
					name: projectLocalizedAppName(context.doc, context.language),
					worker,
					identities: Object.values(context.doc.personas ?? {}).map(
						(persona) => ({ uuid: persona.uuid, name: persona.name }),
					),
					menus: appTestMenus(context, null, state),
					/* The forms and case lists of menus that show their forms on
					 * the app's first menu, listed there in place. */
					forms: screenFormsObservation(context, state, null),
					caseLists: screenCaseListsObservation(context, state, null),
				},
			};
		case "menu":
			return {
				state,
				observation: {
					screen: "menu",
					name: controlText(context, screen.moduleUuid, "menuTitle"),
					worker,
					menus: appTestMenus(context, screen.moduleUuid, state),
					forms: screenFormsObservation(context, state, screen.moduleUuid),
					/* The case lists of menus that show their forms on this
					 * screen; the menu's own is `caseListEntry`. */
					caseLists: screenCaseListsObservation(
						context,
						state,
						screen.moduleUuid,
					).filter((item) => item.menuUuid !== screen.moduleUuid),
					/* The module's case list menu entry, listed after the forms
					 * while it still needs a case the screen has not chosen; the
					 * `records` action chooses it and opens its case list. */
					caseListEntry: (() => {
						const entry = appTestCaseListMenuEntry(
							context,
							state,
							screen.moduleUuid,
						);
						return entry === undefined
							? undefined
							: {
									name: controlText(
										context,
										screen.moduleUuid,
										"caseListEntry",
									),
								};
					})(),
					recordsAvailable:
						menuWithInheritedCaseSettings(context.doc, screen.moduleUuid)
							?.caseType !== undefined,
					// Search answers and replay inputs belong to the private
					// choice, not to the case a worker sees on the menu.
					selected: appTestMenuSelection(
						context,
						state,
						screen.moduleUuid,
					)?.cases.map(({ searchSource: _searchSource, ...row }) => row),
				},
			};
		case "after-submit":
			return {
				state,
				observation: {
					screen: "after-submit",
					worker,
					savedInTest: true,
					nextTaskError: screen.message,
				},
			};
		case "records": {
			const read = await appTestRecords(context, scope, state);
			const search = read.search;
			const mod = projectWorkerModule(
				context.doc,
				context.language,
				screen.moduleUuid,
			);
			if (!mod) throw new AppTestActionError("This menu is unavailable.");
			const registration = read.registration;
			const { checkedCaseIds } = read.state.screen;
			const checked = checkedCaseIds && new Set(checkedCaseIds);
			const cells = appTestCellProjector(
				context,
				screen.moduleUuid,
				"list",
				searchedReading(read.searched),
				read.completedSearch,
			);
			const mapFields =
				read.result?.kind === "rows"
					? workerMapFields(cells.listOrderedColumns, cells.orderPlan)
					: undefined;
			return {
				state: read.state,
				canClearSearch: appTestClearOffered(context, search),
				observation: {
					screen: read.step,
					worker,
					name: mod.name,
					/* A list that opens first whose Search screen refused data the
					 * device lacks as it opened shows the refusal in its Search
					 * pane, as Preview does, and offers no Search. */
					search: !search.relevant
						? undefined
						: search.paneRefusal !== undefined
							? {
									refusal: appTestRefusalSentence(
										context,
										"search",
										search.paneRefusal,
									),
								}
							: {
									/* The fields the platform's Search screen draws:
									 * Web Apps draws no field marked hidden. */
									questions: drawnSearchInputs(
										mod.caseListConfig?.searchInputs ?? [],
										context.rules,
									).map((input) => ({
										name: input.name,
										label: input.label,
										type: input.kind === "hidden" ? "text" : input.type,
										hint: input.kind === "hidden" ? undefined : input.hint,
									})),
									answers: search.displayedAnswers,
									errors: search.errors,
								},
					results: read.result,
					...(checkedCaseIds && {
						checkedCount: checkedCaseIds.length,
					}),
					renderedResults:
						read.result?.kind === "rows"
							? {
									...(mapFields &&
										workerMapOffered(
											state.platform,
											mapFields.locations.length > 0,
											read.result.rows.length > 0,
											null,
										) && {
											availableMap: caseMapRows(
												state.platform,
												mapFields,
												read.result.rows,
												searchedReading(read.searched).columns,
											).map(({ row, geometry }) => ({
												recordId: row.case_id,
												...geometry,
											})),
										}),
									rows: read.result.rows.map((row) => ({
										recordId: row.case_id,
										cells: cells(row),
										...(checked?.has(row.case_id) && {
											checked: true,
										}),
									})),
									groups: read.result.grouped?.groups.map((group) => ({
										key: group.key,
										selectedRecordId: group.rows[0]?.case_id,
										recordIds: group.rows.map((row) => row.case_id),
									})),
								}
							: undefined,
					registration: registration
						? {
								uuid: registration.form.uuid,
								name:
									controlText(context, screen.moduleUuid, "registerButton") ??
									registration.form.name,
							}
						: undefined,
				},
			};
		}
		case "details": {
			const read = await appTestDetails(context, scope, state);
			return {
				state,
				observation: {
					screen: "details",
					worker,
					name: controlText(context, screen.moduleUuid, "menuTitle"),
					record: read.result.kind === "row" ? read.result.row : undefined,
					unavailable: read.result.kind !== "row",
					fields: read.fields,
					...(read.records && { records: read.records }),
					...(read.tabs && { tabs: read.tabs }),
					canContinue:
						read.result.kind === "row" &&
						appTestCanContinue(context, screen.source),
					/* What `continue` presses here: Android's Done on a case list
					 * menu entry's detail, which returns to the list. The list's
					 * own Continue wording labels only Web Apps' several-case
					 * Continue (`multi_select_continue_button.html`), never a
					 * single case's detail. */
					continueLabel: runtimeMessage(
						context.language,
						isCaseListMenuItemList(context, screen.source)
							? caseListMenuItemDetailAction(context.rules).message
							: "continue",
					),
					title:
						controlText(context, "app", "caseTitle", true) ??
						((read.result.kind === "row" && read.result.row.case_name) ||
							runtimeMessage(context.language, "case")),
					actions:
						read.result.kind === "row" &&
						appTestCanContinue(context, screen.source)
							? ["continue", "back", "home"]
							: ["back", "home"],
				},
			};
		}
		case "form": {
			let renderedScreen = screen;
			let evaluated: Awaited<ReturnType<typeof evaluateForm>>;
			if (completedForm) evaluated = completedForm.result;
			else {
				const held = await appTestFormContext(context, scope, state, screen);
				renderedScreen = held.screen;
				evaluated = await evaluateForm(
					context.doc,
					{
						formUuid: screen.formUuid,
						language: context.language,
						caseIds: screen.caseIds,
						answers: [],
					},
					held.formContext,
				);
			}
			/* The form's pages are its screens on the session's platform: one
			 * on Web Apps, so no page turn is offered there. */
			const pages = availablePages(evaluated.screens);
			const currentPage = pages.findIndex((page) => page.current);
			const caseContext = await appTestFormCaseContext(context, scope, state);
			return {
				state: {
					...state,
					screen: { ...renderedScreen, entry: evaluated.entry },
				},
				observation: {
					screen: "form",
					...(caseContext && { caseContext }),
					worker,
					name: projectLocalizedForm(
						context.doc,
						context.language,
						screen.formUuid,
					)?.name,
					questions: evaluated.fields.filter((field) => field.onCurrentPage),
					presentation: {
						...evaluated.presentation,
						nodes: evaluated.presentation.nodes.filter(
							(node) => node.onCurrentPage,
						),
					},
					sections: evaluated.sections,
					pageNavigation: {
						canNext: currentPage >= 0 && currentPage + 1 < pages.length,
						canPrevious: currentPage > 0,
					},
					canSubmit: evaluated.canSubmit,
					valid: evaluated.valid,
					submission: "Not submitted",
				},
			};
		}
	}
}

/** Every screen states its language and current route without dumping a graph. */
export async function observeAppTest(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
): Promise<{ state: AppTestSessionState; observation: Observation }> {
	try {
		return await observeAppTestWithEvaluation(context, scope, state);
	} catch (error) {
		throw appTestDataRefusal(context, error);
	}
}

function requiredAppName(
	context: AppTestContext,
	app: RequiredAndroidApp,
): string {
	const code = effectiveAppLocalization(context.doc.localization).wireCodes[
		context.language
	];
	return androidAppName(app, code, context.androidAppLabels);
}

async function observeAppTestWithEvaluation(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	completedForm?: CompletedFormObservation,
): Promise<{ state: AppTestSessionState; observation: Observation }> {
	const missing = missingAndroidApps(
		state.platform,
		context.doc.appSettings.requiredAndroidApps,
		state.installedAndroidApps,
	);
	if (state.awaitingAndroidApps && missing.length > 0) {
		return {
			state,
			observation: {
				screen: "required-android-apps",
				missingApps: missing.map((app) => ({
					app,
					name: requiredAppName(context, app),
				})),
				actions: ["observe", "back", "finish"],
				platform: {
					selected: state.platform,
					label: PLATFORM_LABELS[state.platform],
				},
				recovery:
					"Start a test with the required apps in installedAndroidApps to try opening the app on this phone.",
			},
		};
	}
	const { canClearSearch, ...result } = await observeScreen(
		context,
		scope,
		state,
		completedForm,
	);
	const screen = result.state.screen;
	const identity = parseLanguageTag(context.language);
	const entry = appTestEntryScreen(result.state.platform).kind;
	const actions = [
		"observe",
		"identity",
		"language",
		"sync",
		"finish",
		...(screen.kind !== entry && screen.kind !== "device-home" ? ["home"] : []),
		...(result.state.history.length ? ["back", "routeBack"] : []),
	];
	/* Android's home screen: Start opens the module list. */
	if (screen.kind === "device-home") actions.push("continue");
	if (screen.kind === "home" || screen.kind === "menu") actions.push("menu");
	if (screen.kind === "menu") {
		if ((result.observation.forms as unknown[] | undefined)?.length)
			actions.push("form");
		if (result.observation.recordsAvailable) actions.push("records");
	}
	if (screen.kind === "records") {
		const search = result.observation.search as
			| { readonly refusal?: string }
			| undefined;
		if (search !== undefined && search.refusal === undefined)
			actions.push("search");
		if (canClearSearch) actions.push("clearSearch");
		if (screen.visibleList) {
			if (!screen.partialFrame) actions.push("select");
			actions.push("page");
			if (!screen.partialFrame && appTestManualSelection(context, screen)) {
				actions.push("checkRecords");
				if (screen.checkedCaseIds?.length) actions.push("continueSelection");
			}
			if (result.observation.registration) actions.push("form");
		}
	}
	if (
		screen.kind === "details" &&
		Array.isArray(result.observation.tabs) &&
		result.observation.tabs.length > 1
	)
		actions.push("detailTab");
	if (screen.kind === "details" && result.observation.canContinue)
		actions.push("continue", "routeContinue");
	if (screen.kind === "form") {
		actions.push("answer", "section");
		if (
			(result.observation.caseContext as { expandable?: boolean } | undefined)
				?.expandable
		)
			actions.push("caseContext");
		const pageNavigation = result.observation.pageNavigation as {
			canNext: boolean;
			canPrevious: boolean;
		};
		if (pageNavigation.canNext) actions.push("pageNext");
		if (pageNavigation.canPrevious) actions.push("pagePrevious");
		if (result.observation.canSubmit) actions.push("submit");
	}

	return {
		...result,
		observation: {
			...result.observation,
			actions,
			controls: Object.fromEntries(
				actions.flatMap((action) => {
					if (screen.kind === "device-home" && action === "continue")
						return [
							[action, runtimeMessage(context.language, "deviceHomeStart")],
						];
					if (screen.kind === "form" && action === "submit") {
						const fallback = runtimeMessage(
							context.language,
							context.rules.submitLabel,
						);
						if (context.rules.submitLabel !== "submit")
							return [[action, fallback]];
						const listing = context.doc.modules[screen.moduleUuid]
							?.formsFromMenu
							? screen.moduleUuid
							: undefined;
						const override = workerWording(
							context.doc,
							context.language,
							formSubmitWordingId(screen.formUuid, listing),
							true,
						);
						const ordinary =
							listing === undefined
								? formSubmitWording(
										context.doc,
										screen.formUuid,
										context.language,
									)
								: undefined;
						return [[action, override ?? ordinary ?? fallback]];
					}
					if (
						screen.kind === "details" &&
						(action === "continue" || action === "routeContinue")
					) {
						const label = result.observation.continueLabel;
						return [
							[
								action,
								typeof label === "string"
									? label
									: runtimeMessage(context.language, "continue"),
							],
						];
					}
					if (screen.kind === "records" && action === "search")
						return [
							[
								action,
								controlText(context, screen.moduleUuid, "searchButton") ??
									runtimeMessage(context.language, "search"),
							],
						];
					const label =
						action === "routeBack" || action === "pagePrevious"
							? "back"
							: action === "routeContinue"
								? "continue"
								: action === "pageNext"
									? "next"
									: action;
					return label === "back" ||
						label === "continue" ||
						label === "next" ||
						label === "submit" ||
						label === "clearSearch" ||
						label === "search"
						? [[action, runtimeMessage(context.language, label)]]
						: [];
				}),
			),
			platform: {
				selected: result.state.platform,
				label: PLATFORM_LABELS[result.state.platform],
			},
			language: {
				selected: identity,
				direction: languageDirection(identity, context.doc.localization),
				runtime: runtimeLanguage(context.language),
				available: effectiveAppLocalization(
					context.doc.localization,
				).languageOrder.map(parseLanguageTag),
			},
			route: {
				kind: screen.kind,
				...(screen.kind !== "home" && screen.kind !== "device-home"
					? { moduleUuid: screen.moduleUuid }
					: {}),
				...(screen.kind === "form"
					? { formUuid: screen.formUuid, selectedRecordIds: screen.caseIds }
					: {}),
				...(screen.kind === "details"
					? { selectedRecordId: screen.caseId }
					: {}),
				canGoBack: result.state.history.length > 0,
				ancestorSelections: Object.entries(result.state.selections).map(
					([moduleUuid, selection]) => ({
						moduleUuid,
						caseType: selection.caseType,
						records: selection.cases.map((row) => ({
							id: row.caseId,
							name: row.caseName,
						})),
					}),
				),
			},
		},
	};
}

/** A choice can continue a task that holds the submitting form's cases.
 * Keep those earlier answers and add the records restored by the claim. */
function afterSearchClaim(
	prior: AppTestCaseSnapshot,
	restored: AppTestCaseSnapshot,
	selected: readonly PreviewCaseChoice[],
	refreshed: boolean,
) {
	// A Sync while a form was open may have learned unrelated records.
	// Keep its own snapshot when every choice was already available.
	if (
		prior === restored ||
		(!refreshed && !missingSearchChoice(prior, selected))
	)
		return prior;
	return retainSubmittedCases(
		overlayCaseDatabasePatch(restored, prior),
		prior,
		restored.submittedCaseIds,
	);
}

function missingSearchChoice(
	cases: AppTestCaseSnapshot,
	selected: readonly PreviewCaseChoice[],
) {
	const known = new Set(cases.rows.map((row) => row.case_id));
	return selected.some(({ caseId }) => !known.has(caseId));
}

/**
 * Post the claims CommCare posts at this step, as the browser's Preview does
 * (`lib/preview/searchClaims.ts`): a search action's claim when its result is
 * chosen (`resultSource` names the records screen the choice was made on), and
 * in a menu whose forms read the search, the claim when its case-loading form
 * opens, with the entry's other case datums under a selected parent. Each
 * claim is a claim row the namespace store writes inside the step's
 * transaction (`claimCases`), owned by the session's worker; the session's
 * device snapshot is then read again, as a device restores after a new claim,
 * and a form entered at this step opens over that snapshot. Another session
 * of the same worker sees the claim at its next device read.
 */
async function postAppTestClaims(
	context: AppTestContext,
	scope: AppTestScope,
	before: AppTestSessionState,
	next: AppTestSessionState,
	chosen: readonly PreviewCaseChoice[],
	resultSource?: Extract<AppTestScreen, { kind: "records" }>,
): Promise<{ context: AppTestContext; state: AppTestSessionState }> {
	const sourceModule =
		resultSource === undefined
			? undefined
			: context.doc.modules[resultSource.moduleUuid];
	const atResult =
		resultSource !== undefined &&
		sourceModule !== undefined &&
		next.screen.kind !== "details" &&
		claimPostsAtResult(sourceModule) &&
		recordsReadSearch(sourceModule, resultSource)
			? chosen
			: [];
	const screen = next.screen;
	const atForm =
		screen.kind === "form" && before.screen.kind !== "form"
			? formEntryClaimChoices({
					doc: context.doc,
					moduleUuid: screen.moduleUuid,
					formUuid: screen.formUuid,
					chosen: chosen.filter((choice) =>
						screen.caseIds.includes(choice.caseId),
					),
					selections: next.selections,
				})
			: [];
	const selected = [...atResult, ...atForm];
	if (!selected.length) return { context, state: next };
	const posted = claimableCaseIds(selected);
	if (
		context.rules.inlineSearchCaseNotHeld === "refresh-required" &&
		claimableCaseIds(atForm).length > 0
	)
		return {
			context,
			state: {
				...next,
				screen: appTestEntryScreen(next.platform),
				history: [],
				selections: {},
				afterSubmitStack: EMPTY_AFTER_SUBMIT_STACK,
			},
		};
	const visited = [...before.history, ...next.history].reverse();
	const sourceFrame = (moduleUuid: Uuid) =>
		resultSource?.moduleUuid === moduleUuid
			? resultSource
			: visited.find(
					(frame): frame is Extract<typeof frame, { kind: "records" }> =>
						frame.kind === "records" &&
						frame.moduleUuid === moduleUuid &&
						frame.searchAnswers !== undefined,
				);
	const bySource = new Map<Uuid, SearchClaimSource>();
	for (const choice of selected) {
		if (!choice.claimable) continue;
		// A choice posted at Results still has its source screen. A later
		// form claim uses the Search retained with each selected record.
		const menu =
			choice.searchSource?.moduleUuid ??
			(atResult.includes(choice) ? resultSource?.moduleUuid : undefined) ??
			Object.values(context.doc.modules).find((mod) =>
				next.selections[mod.uuid]?.cases.some(
					(row) => row.caseId === choice.caseId,
				),
			)?.uuid ??
			(screen.kind === "form" ? screen.moduleUuid : undefined);
		const search =
			choice.searchSource ?? (menu && appTestSearchSource(sourceFrame(menu)));
		if (!search)
			throw new AppTestActionError(new SearchChoiceUnavailable().message);
		const group: SearchClaimSource = bySource.get(search.moduleUuid) ?? {
			...search,
			caseIds: [],
			answers: [...search.answers],
		};
		if (!group.caseIds.includes(choice.caseId))
			group.caseIds.push(choice.caseId);
		bySource.set(search.moduleUuid, group);
	}
	const memberships = [];
	for (const [moduleUuid, source] of bySource) {
		const frame = sourceFrame(moduleUuid);
		const selections =
			frame && "shownWith" in frame
				? (frame.shownWith as AppTestSessionState["selections"])
				: before.selections;
		const prior = Object.entries(selections).flatMap(([id, selection]) => {
			const menu = context.doc.modules[id];
			if (!menu || !selection.cases.length) return [];
			const search =
				selection.cases[0].searchSource ??
				(selection.cases.some((choice) => choice.claimable)
					? appTestSearchSource(sourceFrame(menu.uuid))
					: undefined);
			return [
				{
					moduleUuid: menu.uuid,
					caseIds: selection.cases.map((row) => row.caseId),
					...(search && {
						answers: [...search.answers],
						defaultSearch: search.defaultSearch,
					}),
				},
			];
		});
		try {
			const world = appTestSearchWorld(context, scope, before);
			if (frame === resultSource && frame?.formEntry) {
				memberships.push(
					await searchClaimSelection(
						world,
						source,
						appTestFormEntryRead(frame.formEntry),
					),
				);
				continue;
			}
			memberships.push(
				...(await searchClaimMemberships(world, [source], prior)),
			);
		} catch (error) {
			if (error instanceof SearchChoiceUnavailable)
				throw new AppTestActionError(error.message);
			throw error;
		}
	}
	const claim = posted.length
		? await context.store.claimCases({
				appId: scope.appId,
				caseIds: posted,
				fromSearches: memberships,
			})
		: undefined;
	// A sibling session may have claimed a result since this device's
	// last restore. After Back the device can also hold a result that
	// the earlier task doesn't yet have, with no second claim to post.
	const refresh =
		Boolean(claim && (claim.created.length || context.rules.claimThenSync)) ||
		missingSearchChoice(next.deviceCases, selected);
	const deviceCases = refresh
		? await context.store.readDeviceCaseDatabase({
				appId: scope.appId,
				restoreScope: context.restoreScope,
			})
		: next.deviceCases;
	let resumed = screen;
	if (screen.kind === "form")
		resumed = {
			...screen,
			entryCases:
				screen.entryCases === before.deviceCases
					? deviceCases
					: afterSearchClaim(screen.entryCases, deviceCases, selected, refresh),
		};
	else if (
		(screen.kind === "menu" || screen.kind === "records") &&
		screen !== resultSource &&
		screen.taskCases
	)
		// A named picker resumes in selectAppTestEntryRecord below. A
		// menu choice can lead to another list or a form menu first.
		resumed = {
			...screen,
			taskCases: afterSearchClaim(
				screen.taskCases,
				deviceCases,
				selected,
				refresh,
			),
		};
	return { context, state: { ...next, deviceCases, screen: resumed } };
}

/** Confirming a choice finishes Android's list activity
 * (EntitySelectActivity.returnWithResult). Back can revisit Details and
 * its saved Search snapshot, but the next list starts on a fresh page.
 * Immediate Back and view-only Done never confirm a choice. */
function historyAfterChoice(state: AppTestSessionState) {
	const history = [...state.history];
	const prior = history.at(-1);
	if (
		state.screen.kind === "details" &&
		prior?.kind === "records" &&
		prior.moduleUuid === state.screen.source.moduleUuid &&
		prior.drawnOrder?.load
	)
		history[history.length - 1] = {
			...prior,
			drawnOrder: undefined,
			offset: 0,
		};
	history.push(appTestHistoryEntry(state.screen, state.selections));
	return history;
}

/** Finish an Advanced choice only after the Search action's claim and
 * restore. Functions before this datum keep their values. Functions and
 * further choices after it must see the case the worker just claimed. */
async function selectAppTestEntryRecord(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
	source: Extract<AppTestScreen, { kind: "records" }>,
	row: CaseRowWithCalculated,
): Promise<AppTestSessionState> {
	const atList = { ...state, screen: source };
	let current: AppTestSessionState = atList;
	if (appTestEntrySearch(context, source)) {
		const selected = [previewCaseChoiceOf(row)];
		const claimed = await postAppTestClaims(
			context,
			scope,
			atList,
			atList,
			selected,
			source,
		);
		const priorCases = source.taskCases ?? state.deviceCases;
		const deviceCases = claimed.state.deviceCases;
		const taskCases = afterSearchClaim(
			priorCases,
			deviceCases,
			selected,
			deviceCases !== state.deviceCases,
		);
		const held = taskCases.rows.find(({ case_id }) => case_id === row.case_id);
		if (!held || normalizeCaseScalarTextValue(held.case_type) !== row.case_type)
			throw new AppTestActionError(new SearchChoiceUnavailable().message);
		const screen =
			taskCases === deviceCases ? source : { ...source, taskCases };
		current = { ...claimed.state, deviceCases, screen };
		const retry =
			context.rules.searchChoiceRewind === "recheck-list"
				? await recheckAppTestEntryChoice(
						context,
						scope,
						current,
						screen,
						row.case_id,
					)
				: undefined;
		if (retry) {
			// Continue leaves Details and its old Search results behind.
			const prior = state.history.at(-1);
			return {
				...current,
				screen: retry,
				history:
					state.screen.kind === "details" &&
					prior?.kind === "records" &&
					prior.formEntry?.next.selectionUuid ===
						source.formEntry?.next.selectionUuid
						? state.history.slice(0, -1)
						: state.history,
			};
		}
	}
	return {
		...selectAppTestRecords(context, current, [row]),
		history: historyAfterChoice(state),
	};
}

function appTestManualSelection(
	context: AppTestContext,
	screen: Extract<AppTestScreen, { kind: "records" }>,
) {
	if (screen.formEntry || !appTestCanContinue(context, screen))
		return undefined;
	const selection = menuWithInheritedCaseSettings(
		context.doc,
		screen.moduleUuid,
	)?.caseListConfig?.selection;
	return selection?.autoSelect ? undefined : selection;
}

/** Follow only automatic choices after a fresh navigation step. Back returns
 * the saved user-input boundary without selecting its single row again. */
async function advanceAutomaticChoices(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
): Promise<AppTestSessionState> {
	let cursor = state;
	while (cursor.screen.kind === "records") {
		const screen = cursor.screen;
		const selection = menuWithInheritedCaseSettings(
			context.doc,
			screen.moduleUuid,
		)?.caseListConfig?.selection;
		if (
			!screen.formEntry &&
			selection?.autoSelect &&
			appTestCanContinue(context, screen)
		) {
			const maximum = Math.min(selection.maximum, APP_TEST_RECORD_LIMIT);
			const read = await appTestRecords(
				context,
				scope,
				cursor,
				undefined,
				maximum,
			);
			if (read.result?.kind !== "rows") return read.state;
			const count = Math.max(
				read.result.totalCount ?? 0,
				read.result.rows.length,
			);
			if (count > maximum)
				throw new AppTestActionError(
					runtimeMessage(context.language, "automaticSelectionTooMany", {
						count,
						maximum,
					}),
				);
			if (isCaseListMenuItemList(context, read.state.screen))
				return caseListMenuItemLanding(context, read.state);
			const next = selectAppTestRecords(context, read.state, read.result.rows);
			({ context, state: cursor } = await postAppTestClaims(
				context,
				scope,
				cursor,
				next,
				read.result.rows.map(previewCaseChoiceOf),
				read.state.screen,
			));
			continue;
		}
		if (!appTestEntryChoiceBehavior(context, screen)?.autoSelectSingle)
			return cursor;
		const read = await appTestRecords(
			context,
			scope,
			cursor,
			undefined,
			screen.partialFrame ? 1 : undefined,
		);
		const behavior = appTestEntryChoiceBehavior(context, read.state.screen);
		if (
			!behavior?.autoSelectSingle ||
			read.result?.kind !== "rows" ||
			read.result.totalCount !== 1 ||
			read.result.rows.length !== 1
		)
			return read.state;
		const [row] = read.result.rows;
		if (behavior.confirms)
			return {
				...read.state,
				screen: {
					kind: "details",
					moduleUuid: cursor.screen.moduleUuid,
					caseId: row.case_id,
					source: read.state.screen,
				},
			};
		cursor = selectAppTestRecords(context, read.state, [row]);
	}
	return cursor;
}

function appTestEntryChoiceBehavior(
	context: AppTestContext,
	screen: Extract<AppTestScreen, { kind: "records" }>,
) {
	const mod = context.doc.modules[screen.moduleUuid];
	// Previous can stop on the menu's own Advanced load before any form
	// command. Web Apps admits automatic selection only without confirmation.
	if (!screen.formEntry)
		return screen.partialFrame && mod.autoSelectSingle
			? { autoSelectSingle: true, confirms: false }
			: undefined;
	return entryChoiceBehavior(
		screen.formEntry.next,
		appTestEntrySearch(context, screen),
		mod.caseListConfig?.columns.some(
			(column) => column.visibleInDetail !== false,
		) ?? false,
	);
}

function appTestRecordSelection(
	context: AppTestContext,
	screen: Extract<AppTestScreen, { kind: "records" }>,
) {
	const mod = menuWithInheritedCaseSettings(context.doc, screen.moduleUuid);
	const multiple =
		!screen.formEntry && caseSelectionCardinality(mod ?? {}) !== "single";
	const rowAction = caseSelectionRowAction({
		hasDetails:
			appTestEntryChoiceBehavior(context, screen)?.confirms ??
			appTestRecordsHaveDetails(
				context,
				screen,
				mod?.caseListConfig !== undefined &&
					orderedColumns(mod.caseListConfig, "detail").some(
						(column) => column.visibleInDetail !== false,
					),
			),
		multiple,
		canContinue: appTestCanContinue(context, screen),
	});
	return { multiple, rowAction };
}

function appTestOpenDetails(
	state: AppTestSessionState,
	screen: Extract<AppTestScreen, { kind: "records" }>,
	caseId: string,
): AppTestSessionState {
	return {
		...state,
		screen: {
			kind: "details",
			moduleUuid: screen.moduleUuid,
			caseId,
			// Back and Done resume the saved records frame. Keep the page's
			// choice evidence and Android's list identity there alone.
			source: {
				...screen,
				resultSnapshot: undefined,
				offeredResultIds: undefined,
				drawnOrder: undefined,
			},
		},
		history: [...state.history, appTestHistoryEntry(screen, state.selections)],
	};
}

export async function advanceAppTest(
	context: AppTestContext,
	scope: Scope,
	state: AppTestSessionState,
	action: AppTestAction,
): Promise<{ state: AppTestSessionState; observation: Observation }> {
	try {
		const missing = missingAndroidApps(
			state.platform,
			context.doc.appSettings.requiredAndroidApps,
			state.installedAndroidApps,
		);
		if (
			missing.length &&
			!state.awaitingAndroidApps &&
			state.screen.kind === "device-home" &&
			action.kind === "continue"
		) {
			return await observeAppTest(context, scope, {
				...state,
				awaitingAndroidApps: true,
			});
		}
		if (state.awaitingAndroidApps && missing.length) {
			if (action.kind === "back")
				return await observeAppTest(context, scope, {
					...state,
					awaitingAndroidApps: false,
				});
			if (action.kind !== "observe")
				throw new AppTestActionError(
					`This Android phone needs ${missing.map((app) => requiredAppName(context, app)).join(", ")} before the worker can open the app.`,
				);
		}
		return await advanceAppTestOnScreen(context, scope, state, action);
	} catch (error) {
		throw appTestDataRefusal(context, error);
	}
}

async function advanceAppTestOnScreen(
	context: AppTestContext,
	scope: Scope,
	state: AppTestSessionState,
	action: AppTestAction,
): Promise<{ state: AppTestSessionState; observation: Observation }> {
	let next = state;
	let extra: Observation = {};
	let completedForm: CompletedFormObservation | undefined;
	const screen = state.screen;
	// A direct action must come from a list the worker actually saw. In
	// particular, paging cannot start a new read to decide whether one was shown.
	if (
		screen.kind === "records" &&
		!screen.visibleList &&
		(action.kind === "page" ||
			action.kind === "select" ||
			action.kind === "checkRecords" ||
			action.kind === "continueSelection" ||
			action.kind === "form")
	)
		throw new AppTestActionError(
			"You can use this action when the record list opens.",
		);
	switch (action.kind) {
		case "language":
		case "observe":
			break;
		case "caseContext": {
			if (screen.kind !== "form")
				throw new AppTestActionError("Open a form with case context first.");
			const candidate = {
				...state,
				screen: {
					...screen,
					contextExpanded: action.expanded ? (true as const) : undefined,
					contextTabUuid: action.tabUuid,
				},
			};
			const contextView = await appTestFormCaseContext(
				context,
				scope,
				candidate,
			);
			if (
				!contextView?.expandable ||
				(action.tabUuid &&
					(!action.expanded ||
						!("details" in contextView) ||
						!contextView.details?.tabs?.some(
							(tab) => tab.uuid === action.tabUuid,
						)))
			)
				throw new AppTestActionError(
					"This form has no matching expandable case detail.",
				);
			next = candidate;
			break;
		}
		case "detailTab": {
			if (screen.kind !== "details")
				throw new AppTestActionError(
					"Open case details before choosing a tab.",
				);
			const read = await appTestDetails(context, scope, state);
			if (!read.tabs?.some((tab) => tab.uuid === action.tabUuid))
				throw new AppTestActionError(
					"This tab is unavailable for the selected case.",
				);
			next = {
				...state,
				screen: { ...screen, tabUuid: action.tabUuid, offset: undefined },
			};
			break;
		}
		case "routeBack":
		case "back": {
			next = appTestStepBack(state);
			// Back leaves the frame's allocated IDs behind. Even the same
			// registration opened a second time has a different ID.
			if (
				screen.kind === "form" &&
				state.afterSubmitStack.snapshot?.some(
					(step) =>
						step.kind === "form" &&
						step.formUuid === screen.formUuid &&
						step.moduleUuid === screen.moduleUuid,
				) &&
				allocatesEntryCases(context.doc, screen.formUuid)
			)
				next = { ...next, afterSubmitStack: EMPTY_AFTER_SUBMIT_STACK };
			if (
				next.screen.kind === "records" &&
				(screen.kind !== "details" ||
					screen.source.moduleUuid !== next.screen.moduleUuid) &&
				next.screen.drawnOrder?.load
			)
				next = {
					...next,
					screen: { ...next.screen, drawnOrder: undefined, offset: 0 },
				};
			break;
		}
		case "routeContinue":
		case "continue": {
			if (screen.kind === "device-home" && action.kind === "continue") {
				/* Start: the module list, which `StandardHomeActivity::enterRootModule`
				 * opens. */
				next = {
					...state,
					screen: { kind: "home" },
					history: [
						...state.history,
						appTestHistoryEntry(screen, state.selections),
					],
				};
				break;
			}
			if (
				screen.kind !== "details" ||
				!appTestCanContinue(context, screen.source)
			)
				throw new AppTestActionError(
					"The current screen has no Continue action.",
				);
			const read = await appTestDetails(context, scope, state);
			if (read.result.kind !== "row")
				throw new AppTestActionError("This record is no longer available.");
			if (screen.source.formEntry) {
				next = await selectAppTestEntryRecord(
					context,
					scope,
					state,
					screen.source,
					read.result.row,
				);
				break;
			}
			if (isCaseListMenuItemList(context, screen.source)) {
				/* Like Back, Done resumes the list that opened Details
				 * (EntitySelectActivity.onActivityResultSessionSafe in view
				 * mode). The saved frame owns the page and Android's draws.
				 * Web Apps' Continue takes the entry's route. */
				const last = state.history.at(-1);
				const atList =
					last?.kind === "records" &&
					last.moduleUuid === screen.source.moduleUuid
						? appTestStepBack(state)
						: { ...state, screen: screen.source };
				next =
					caseListMenuItemDetailAction(context.rules).kind === "return-to-list"
						? atList
						: caseListMenuItemLanding(context, atList);
				break;
			}
			next = selectAppTestRecords(
				context,
				{ ...state, screen: screen.source },
				[read.result.row],
			);
			next = {
				...next,
				history: historyAfterChoice(state),
			};
			({ context, state: next } = await postAppTestClaims(
				context,
				scope,
				state,
				next,
				[previewCaseChoiceOf(read.result.row)],
				screen.source,
			));
			break;
		}
		case "home":
			/* Home ends the task, and with it every frame still pending: Android
			 * resets its session at the phone's home screen
			 * (`HomeScreenBaseActivity.java::processCanceledGetCommandOrCase` →
			 * `currentState.reset()`), and Web Apps keeps none. */
			next = {
				...state,
				screen: appTestEntryScreen(state.platform),
				history: [],
				selections: {},
				afterSubmitStack: EMPTY_AFTER_SUBMIT_STACK,
			};
			break;
		case "sync": {
			const deviceCases = await readAppTestDeviceCaseDatabase(
				context,
				scope.appId,
			);
			const rowById = new Map(
				deviceCases.rows.map((row) => [row.case_id, row]),
			);
			const refreshSelection = (
				selection: PreviewMenuCaseSelection,
			): PreviewMenuCaseSelection => ({
				...selection,
				cases: selection.cases.map((choice) => {
					const row = rowById.get(choice.caseId);
					return {
						...choice,
						...(row && { caseName: row.case_name || "Case" }),
						caseProperties: row
							? Object.fromEntries(caseRowToFormPreload(row))
							: {},
					};
				}),
			});
			// A form already entered keeps its captured world. Retained menus and
			// selectors, including a menu reached by Back, use the explicit restore
			// before a new entry instead of overriding it with an older receipt.
			const refreshSelector = <
				T extends Extract<AppTestScreen, { kind: "menu" | "records" }>,
			>(
				task: T,
			): T => ({
				...task,
				...(task.taskCases !== undefined && { taskCases: deviceCases }),
				...(task.kind === "menu" &&
					task.selection !== undefined && {
						selection: refreshSelection(task.selection),
					}),
			});
			const refreshTask = (task: AppTestScreen): AppTestScreen =>
				task.kind === "details"
					? { ...task, source: refreshSelector(task.source) }
					: task.kind === "menu" || task.kind === "records"
						? refreshSelector(task)
						: task;
			const refreshSelections = (
				selections: AppTestSessionState["selections"],
			): AppTestSessionState["selections"] =>
				Object.fromEntries(
					Object.entries(selections).map(([uuid, selected]) => [
						uuid,
						refreshSelection(selected),
					]),
				);
			// A screen Back returns to holds the selections it was shown with,
			// whose records read as the device now holds them.
			next = {
				...state,
				deviceCases,
				screen: refreshTask(screen),
				history: state.history.map((entry) =>
					appTestHistoryEntry(
						refreshTask(entry),
						refreshSelections(entry.shownWith),
					),
				),
				selections: refreshSelections(state.selections),
			};
			extra = {
				synced: true,
				availableRecords: next.deviceCases.rows.map((row) => ({
					id: row.case_id,
					type: row.case_type,
				})),
			};
			break;
		}
		case "menu": {
			if (screen.kind !== "home" && screen.kind !== "menu")
				throw new AppTestActionError(
					"Return to a menu before opening another menu.",
				);
			if (
				!appTestMenus(
					context,
					screen.kind === "home" ? null : screen.moduleUuid,
					state,
				).some(
					(menu) =>
						menu.uuid === action.moduleUuid && menu.visibility === "shown",
				)
			)
				throw new AppTestActionError(
					"This menu is not available on the current screen.",
				);
			requireAndroidChoiceIcon(
				context,
				state.platform,
				context.doc.modules[action.moduleUuid],
			);
			next = {
				...state,
				screen: enterAppTestMenu(context, state, action.moduleUuid),
				history: [
					...state.history,
					appTestHistoryEntry(screen, state.selections),
				],
			};
			break;
		}
		case "records": {
			if (screen.kind !== "menu" && screen.kind !== "home")
				throw new AppTestActionError("The current menu has no record list.");
			/* A case list entry the screen lists, the screen's own menu's or
			 * that of a menu showing its forms here; on a menu screen with no
			 * menu named, the menu's own record list. */
			const listed = appTestScreenCaseLists(
				context,
				state,
				screen.kind === "home" ? null : screen.moduleUuid,
			).filter((item) => item.visibility === "shown");
			const named =
				action.moduleUuid ??
				(screen.kind === "menu"
					? screen.moduleUuid
					: listed.length === 1
						? listed[0].moduleUuid
						: undefined);
			if (named === undefined)
				throw new AppTestActionError(
					listed.length === 0
						? "This screen lists no case list."
						: "This screen lists several case lists. Name the menu whose list to open.",
				);
			const listedEntry = listed.find((item) => item.moduleUuid === named);
			if (
				(listedEntry === undefined &&
					!(screen.kind === "menu" && named === screen.moduleUuid)) ||
				!menuWithInheritedCaseSettings(context.doc, named)?.caseType
			)
				throw new AppTestActionError(
					"That case list is not available on the current screen.",
				);
			/* The menu's case list entry, where the screen lists it, opens its
			 * list, whose choice takes the entry's route. A list that asks for
			 * its parent case asks for it first, then opens. */
			const entry = appTestCaseListMenuEntry(context, state, named);
			if (listedEntry !== undefined)
				requireAndroidChoiceIcon(
					context,
					state.platform,
					context.doc.modules[named]?.caseListMenuItem,
				);
			next = {
				...state,
				screen: appTestCaseListScreen(context, state, {
					kind: "records",
					moduleUuid: named,
					...(entry !== undefined && {
						openedFrom: "case-list-menu-item" as const,
					}),
				}),
				history: [
					...state.history,
					appTestHistoryEntry(screen, state.selections),
				],
			};
			break;
		}
		case "page": {
			if (screen.kind !== "records" && screen.kind !== "details")
				throw new AppTestActionError(
					"Open a record list or Details tab before changing pages.",
				);
			if (
				screen.kind === "records" &&
				screen.partialFrame &&
				action.offset !== 0
			)
				throw new AppTestActionError(
					"This list needs its first page before another page is available.",
				);
			if (
				screen.kind === "details" &&
				!(await appTestDetails(context, scope, state)).records
			)
				throw new AppTestActionError(
					"Open a Details tab that lists records before changing pages.",
				);
			next = { ...state, screen: { ...screen, offset: action.offset } };
			break;
		}
		case "form": {
			if (screen.kind === "menu" || screen.kind === "home") {
				// The same form can appear on this screen through two menus.
				// Only a single visible route identifies the worker's list.
				const routes = appTestScreenForms(
					context,
					state,
					screen.kind === "home" ? null : screen.moduleUuid,
				).filter(
					(item) =>
						item.form.uuid === action.formUuid && item.visibility === "shown",
				);
				const [listed] = routes;
				if (listed === undefined)
					throw new AppTestActionError(
						"This form is not available on the current menu.",
					);
				if (routes.some((item) => item.moduleUuid !== listed.moduleUuid))
					throw new AppTestActionError(
						"This form appears more than once on this screen. App Tests can’t tell which menu to open it from.",
					);
				requireAndroidChoiceIcon(
					context,
					state.platform,
					context.doc.forms[action.formUuid],
				);
				next = {
					...state,
					screen: enterAppTestForm(
						context,
						state,
						listed.moduleUuid,
						action.formUuid,
					),
					// The browser's inline chooser is not a route. Back returns
					// to its original Results/Details screen with a fresh read.
					history:
						screen.kind === "menu" && screen.selection
							? state.history
							: [
									...state.history,
									appTestHistoryEntry(screen, state.selections),
								],
				};
				({ context, state: next } = await postAppTestClaims(
					context,
					scope,
					state,
					next,
					appTestMenuSelection(context, state, listed.moduleUuid)?.cases ?? [],
				));
			} else if (screen.kind === "records") {
				const read = await appTestRecords(context, scope, state);
				const registration = read.registration;
				if (registration?.form.uuid !== action.formUuid)
					throw new AppTestActionError(
						"This form is not offered by the current record list.",
					);
				const carrier =
					context.doc.modules[screen.moduleUuid]?.caseListRegistrationForm;
				if (registration.arm === "always" && carrier?.kind === "always")
					requireAndroidChoiceIcon(context, state.platform, carrier);
				const supplied = caseListActionChoices(
					context.doc,
					screen.moduleUuid,
					action.formUuid,
					state.selections,
				);
				/* A form offered after an empty search reads that search; a form
				 * the list always offers opens in its own menu, carrying the
				 * launch that decides where it returns. */
				next = {
					...read.state,
					screen:
						registration.arm === "after-empty-search"
							? {
									kind: "form",
									moduleUuid: screen.moduleUuid,
									formUuid: action.formUuid,
									caseIds: [],
									entryCases: state.deviceCases,
									searchAnswers: Array.from(
										read.search.expressionValues,
										([name, value]) => ({ name, value }),
									),
									caseListRegistrationLaunch: {
										hostModuleUuid: screen.moduleUuid,
									},
								}
							: {
									kind: "form",
									moduleUuid: registration.moduleUuid,
									formUuid: action.formUuid,
									caseIds: (supplied[registration.moduleUuid]?.cases ?? []).map(
										(choice) => choice.caseId,
									),
									entryCases: state.deviceCases,
									caseListRegistrationLaunch: {
										hostModuleUuid: screen.moduleUuid,
										selections: supplied,
									},
								},
					history: [
						...state.history,
						appTestHistoryEntry(read.state.screen, state.selections),
					],
				};
			} else
				throw new AppTestActionError("Open a menu before choosing a form.");
			break;
		}
		case "checkRecords": {
			const selection =
				screen.kind === "records"
					? appTestManualSelection(context, screen)
					: undefined;
			if (screen.kind !== "records" || !selection)
				throw new AppTestActionError(
					"Open a list where you can check several records.",
				);
			const read = await appTestChoiceRows(context, scope, state);
			const checked = new Set(screen.checkedCaseIds ?? []);
			if (action.checked) {
				const rows =
					read.result?.kind === "rows" ? offeredAppTestRows(read.result) : [];
				const visible = new Set(rows.map((row) => row.case_id));
				for (const id of action.caseIds) {
					if (!visible.has(id))
						throw new AppTestActionError(
							"A record is no longer on this page of results.",
						);
					checked.add(id);
				}
				if (checked.size > APP_TEST_RECORD_LIMIT)
					throw new AppTestActionError(
						"This app test cannot keep that many checked records.",
					);
			} else {
				for (const id of action.caseIds) checked.delete(id);
			}
			next = {
				...read.state,
				screen: { ...read.state.screen, checkedCaseIds: [...checked] },
			};
			break;
		}
		case "select":
		case "continueSelection": {
			const staged = action.kind === "continueSelection";
			if (
				staged &&
				(screen.kind !== "records" || !appTestManualSelection(context, screen))
			)
				throw new AppTestActionError(
					"Open a list where you can check several records.",
				);
			const caseIds =
				action.kind === "select"
					? action.caseIds
					: screen.kind === "records"
						? (screen.checkedCaseIds ?? [])
						: [];
			if (caseIds.length === 0)
				throw new AppTestActionError("Check at least one record to continue.");
			if (
				!staged &&
				screen.kind === "records" &&
				screen.resultSnapshot &&
				screen.offeredResultIds &&
				appTestRecordSelection(context, screen).rowAction === "detail"
			) {
				if (caseIds.length !== 1)
					throw new AppTestActionError("Choose one record on this screen.");
				const [caseId] = caseIds;
				if (!screen.offeredResultIds.includes(caseId))
					throw new AppTestActionError(
						"A selected record is not on this page of results.",
					);
				// Open the Results row the worker was offered. A fresh Search could
				// drop that identity or change the records visible inside Details.
				next = appTestOpenDetails(state, screen, caseId);
				const { result } = await appTestDetails(context, scope, next);
				if (result.kind !== "row")
					throw new AppTestActionError("This record is no longer available.");
				extra = {
					selected: [
						{
							id: caseId,
							name: result.row.case_name,
							values: Object.fromEntries(caseRowToFormPreload(result.row)),
						},
					],
				};
				break;
			}
			if (!staged && screen.kind === "records" && !screen.formEntry) {
				const flatClose = appTestFlatSelection(
					context.doc,
					screen.moduleUuid,
					context.doc.formOrder[screen.moduleUuid]?.[0],
				);
				if (flatClose?.selection.autoSelect)
					throw new AppTestActionError(
						"This list chooses eligible records automatically.",
					);
				if (flatClose) {
					const selected = await readAppTestFlatClose(
						context,
						scope,
						state,
						flatClose.caseType,
						caseIds,
					);
					const rows = new Map(selected.rows.map((row) => [row.case_id, row]));
					const ordered = caseIds.map((id) => {
						const row = rows.get(id);
						if (!row) throw new Error("An admitted flat-close row is missing.");
						return { ...row, calculated: {} };
					});
					next = {
						...selectAppTestRecords(context, state, ordered),
						history: [
							...state.history,
							appTestHistoryEntry(screen, state.selections),
						],
					};
					extra = {
						selected: ordered.map((row) => ({
							id: row.case_id,
							name: row.case_name,
							values: Object.fromEntries(caseRowToFormPreload(row)),
						})),
					};
					break;
				}
			}
			// A bounded selection above checks the whole set across pages.
			// Ordinary direct choices must come from the page the worker saw.
			if (!staged && screen.kind === "records" && screen.drawnOrder) {
				const offered = new Set(screen.drawnOrder.offered);
				if (caseIds.some((id) => !offered.has(id)))
					throw new AppTestActionError(
						"A selected record is not on this page of results.",
					);
			}
			const read = await appTestChoiceRows(
				context,
				scope,
				state,
				staged ? APP_TEST_RECORD_LIMIT : undefined,
			);
			if (read.state.screen.drawnOrder && read.result?.kind === "empty")
				throw new AppTestActionError(
					"A selected record is not on this page of results.",
				);
			if (
				read.result?.kind !== "rows" ||
				new Set(caseIds).size !== caseIds.length
			)
				throw new AppTestActionError(
					"Choose distinct records from the visible results.",
				);
			const rows = offeredAppTestRows(read.result);
			const eligible = new Map(rows.map((row) => [row.case_id, row]));
			const selected = caseIds.map((id) => {
				const row = eligible.get(id);
				if (!row)
					throw new AppTestActionError(
						staged
							? "A checked record is no longer available. Uncheck it to continue."
							: "A selected record is not on this page of results.",
					);
				return row;
			});
			const recordsScreen = read.state.screen;
			const mod = menuWithInheritedCaseSettings(
				context.doc,
				recordsScreen.moduleUuid,
			);
			if (
				!recordsScreen.formEntry &&
				mod?.caseListConfig?.selection?.autoSelect
			)
				throw new AppTestActionError(
					"This list chooses eligible records automatically.",
				);
			const { multiple, rowAction } = appTestRecordSelection(
				context,
				recordsScreen,
			);
			if (!multiple && selected.length !== 1)
				throw new AppTestActionError("Choose one record on this screen.");
			if (!multiple && rowAction === "detail")
				next = appTestOpenDetails(
					read.state,
					screen.kind === "records" &&
						screen.resultDetails?.some(
							({ caseId }) => caseId === selected[0].case_id,
						)
						? { ...recordsScreen, resultDetails: screen.resultDetails }
						: recordsScreen,
					selected[0].case_id,
				);
			else if (recordsScreen.formEntry)
				next = await selectAppTestEntryRecord(
					context,
					scope,
					read.state,
					recordsScreen,
					selected[0],
				);
			else if (isCaseListMenuItemList(context, recordsScreen))
				/* A case list menu entry's list holds no form: the choice takes
				 * the entry's route from the list with nothing chosen. */
				next = caseListMenuItemLanding(context, read.state);
			else
				next = {
					...selectAppTestRecords(context, read.state, selected),
					history: [
						...state.history,
						appTestHistoryEntry(read.state.screen, state.selections),
					],
				};
			if (!recordsScreen.formEntry)
				({ context, state: next } = await postAppTestClaims(
					context,
					scope,
					state,
					next,
					selected.map(previewCaseChoiceOf),
					recordsScreen,
				));
			extra = staged
				? { selectedCount: selected.length }
				: {
						selected: selected.map((row) => ({
							id: row.case_id,
							name: row.case_name,
							values: Object.fromEntries(caseRowToFormPreload(row)),
						})),
					};
			break;
		}
		case "clearSearch": {
			if (screen.kind !== "records" || !context.rules.searchClear)
				throw new AppTestActionError("This screen has no Clear button.");
			const current = await prepareAppTestRecords(context, scope, state);
			if (!appTestClearOffered(context, current.search))
				throw new AppTestActionError("This screen has no search to clear.");
			const alsoSearch = appTestSearchAfterClear(context, screen);
			const cleared = {
				...state,
				screen: {
					...screen,
					searchEntry: { cleared: true as const, draft: [], errors: {} },
					drawnOrder: undefined,
					searchAnswers: undefined,
					dormantSearch: undefined,
					registeredCaseId: undefined,
					offset: 0,
					checkedCaseIds: undefined,
				},
			};
			const read = await appTestRecords(
				context,
				scope,
				cleared,
				alsoSearch ? [] : undefined,
			);
			/* The search Web Apps runs after Clear is quiet: a blank required
			 * field stops it without an error (`query.js::updateSearchResults`),
			 * so the cleared screen shows none. */
			next =
				read.state.screen.kind === "records" &&
				read.state.screen.searchAnswers === undefined
					? {
							...read.state,
							screen: {
								...read.state.screen,
								searchEntry: {
									cleared: true as const,
									draft: read.state.screen.searchEntry?.draft ?? [],
									errors: {},
								},
							},
						}
					: read.state;
			extra = { completed: true };
			break;
		}
		case "search": {
			// Where Results hides the pane the worker first presses Search
			// again. Web Apps opens a fresh manager with null inputs
			// (router.js menu:select, MenuSessionRunnerService.answerQueryPrompts).
			// Other presses edit the widgets still on screen.
			const start =
				screen.kind === "records" &&
				screen.visibleList === "results" &&
				context.rules.searchAnswerSource === "widgets" &&
				!appTestSearchAfterClear(context, screen)
					? {
							...state,
							screen: {
								...screen,
								searchAnswers: undefined,
								searchEntry: undefined,
								dormantSearch: undefined,
							},
						}
					: state;
			const read = await appTestRecords(context, scope, start, action.answers);
			next = read.state;
			extra = {
				completed:
					read.result?.kind === "rows" || read.result?.kind === "empty",
			};
			break;
		}
		case "pageNext":
		case "pagePrevious": {
			if (screen.kind !== "form")
				throw new AppTestActionError("Open a form before turning its pages.");
			const held = await appTestFormContext(context, scope, state, screen);
			const evaluated = await evaluateForm(
				context.doc,
				{
					formUuid: screen.formUuid,
					language: context.language,
					caseIds: screen.caseIds,
					answers: [],
				},
				held.formContext,
			);
			const pages = availablePages(evaluated.screens);
			const current = pages.findIndex((page) => page.current);
			const target =
				current < 0
					? undefined
					: pages[current + (action.kind === "pageNext" ? 1 : -1)];
			if (!target)
				throw new AppTestActionError(
					"That page turn is not available on this form.",
				);
			const turned = await evaluateForm(
				context.doc,
				{
					formUuid: screen.formUuid,
					language: context.language,
					caseIds: screen.caseIds,
					answers: [],
					screenPath: target.path,
				},
				{ ...held.formContext, entry: evaluated.entry },
			);
			const nextScreen: FormScreen = { ...held.screen, entry: turned.entry };
			next = { ...state, screen: nextScreen };
			completedForm = { screen: nextScreen, result: turned };
			/* A forward turn stops on the first earlier screen that fails its
			 * checks, as Next does; the turn completed only when it landed on
			 * the page it was turning to. */
			extra = {
				completed:
					availablePages(turned.screens).find((page) => page.current)?.path ===
					target.path,
			};
			break;
		}
		case "section":
		case "answer": {
			if (screen.kind !== "form")
				throw new AppTestActionError("Open a form before answering questions.");
			const held = await appTestFormContext(context, scope, state, screen);
			const evaluated = await evaluateForm(
				context.doc,
				{
					formUuid: screen.formUuid,
					language: context.language,
					caseIds: screen.caseIds,
					answers: action.kind === "answer" ? action.answers : [],
					repeats: action.kind === "answer" ? action.repeats : undefined,
					sectionUuid:
						action.kind === "section" ? action.sectionUuid : undefined,
				},
				held.formContext,
			);
			const nextScreen: FormScreen = { ...held.screen, entry: evaluated.entry };
			next = { ...state, screen: nextScreen };
			completedForm = { screen: nextScreen, result: evaluated };
			if (action.kind === "section")
				extra = {
					/* On Web Apps every section is on the form's one screen, so
					 * each is current. */
					completed: evaluated.sections.some(
						(section) => section.uuid === action.sectionUuid && section.current,
					),
				};
			break;
		}
		case "submit": {
			if (screen.kind !== "form")
				throw new AppTestActionError(
					"Open and answer a form before submitting it.",
				);
			const { formContext } = await appTestFormContext(
				context,
				scope,
				state,
				screen,
			);
			const saved = await readingSurface("form", () =>
				submitAppTest(context, scope, state, formContext),
			);
			context = { ...context, identity: saved.identity };
			next = saved.state;
			const submissionConfirmation =
				saved.effects !== undefined && context.rules.submitLabel === "submit"
					? formSubmissionConfirmation(
							context.doc,
							screen.formUuid,
							context.language,
						)
					: undefined;
			extra = {
				savedInTest: saved.effects !== undefined,
				...(submissionConfirmation !== undefined && { submissionConfirmation }),
				effects: saved.effects,
				evidence: {
					collectionScope: "disposable-case-store",
					caseTransaction:
						saved.effects === undefined ? "not-committed" : "committed",
					submissionReceipt:
						saved.effects === undefined ? "not-created" : "persisted",
					casePatch:
						(saved.effects?.caseDatabasePatch?.rows.length ?? 0) > 0 ||
						(saved.effects?.caseDatabasePatch?.indices.length ?? 0) > 0
							? "persisted"
							: "none",
					answerDocumentArchive: "not-created",
					serializedSubmission: "not-observed",
					retainedReport: "not-observed",
				},
				validation: saved.validation,
			};
			break;
		}
		case "identity":
			throw new AppTestActionError(
				"Worker switching requires a fresh identity context.",
			);
		case "finish":
			throw new AppTestActionError(
				"Finishing requires disposal of the test namespace.",
			);
	}
	try {
		// Keep the saved device state separate from automatic choices.
		// A refused next screen also rolls back any claims it just made.
		const destination =
			action.kind !== "back" && next.screen !== state.screen
				? await advanceAutomaticChoices(context, scope, next)
				: next;
		const observed = await observeAppTestWithEvaluation(
			context,
			scope,
			destination,
			completedForm,
		);
		return { ...observed, observation: { ...observed.observation, ...extra } };
	} catch (error) {
		/* The form is saved, so the next screen's refusal of data the device
		 * lacks keeps it, as Preview shows the refusal after the save. */
		const refused = appTestDataRefusal(context, error);
		if (
			!expectedAppTestRefusal(refused) ||
			extra.savedInTest !== true ||
			screen.kind !== "form"
		)
			throw error;
		await context.nextTask.discard();
		const message = refused.message;
		return {
			state: {
				...next,
				screen: {
					kind: "after-submit",
					moduleUuid: screen.moduleUuid,
					message,
				},
			},
			observation: { ...extra, screen: "after-submit", nextTaskError: message },
		};
	}
}

/** A home (`null`) or menu screen's forms, each naming the menu that holds
 *  it, as the screen lists them (`navigation.ts::appTestScreenForms`). */
function screenFormsObservation(
	context: AppTestContext,
	state: AppTestSessionState,
	parent: Uuid | null,
) {
	return appTestScreenForms(context, state, parent).map(
		({ form, moduleUuid, visibility, badge }) => ({
			...(badge && { badge }),
			uuid: form.uuid,
			name: controlText(context, form.uuid, "formTitle"),
			menuUuid: moduleUuid,
			visibility,
		}),
	);
}

/** A home (`null`) or menu screen's case list entries, each naming its
 *  menu; choosing one opens that menu's case list. */
function screenCaseListsObservation(
	context: AppTestContext,
	state: AppTestSessionState,
	parent: Uuid | null,
) {
	return appTestScreenCaseLists(context, state, parent).map(
		({ moduleUuid, visibility }) => ({
			menuUuid: moduleUuid,
			name: controlText(context, moduleUuid, "caseListEntry"),
			visibility,
		}),
	);
}
