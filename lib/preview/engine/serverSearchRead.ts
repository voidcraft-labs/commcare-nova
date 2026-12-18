import { workerLookupSchemas } from "@/lib/case-store/sql/compileLookup";
// lib/preview/engine/serverSearchRead.ts
//
// A records screen's search and the read its Results run, for the server-side
// runs of a worker's session: an App Test's steps and the form check
// (`evaluate_form`). The search screen runs in the bounded worker
// (`evaluateSearch`); the read is the one `readCases` runs, without a page
// window, so a paged Results read and a form's unpaged search-results read
// (`searchResultsSnapshot.ts`) both come from here.

import { searchOwnerOverride } from "@/lib/domain/modules";
import "server-only";
import type { RestoreScope } from "@/lib/case-store";
import { excludedOwnerClauseWritten } from "@/lib/commcare/suite/case-list/nodesetFilter";
import type { BlueprintDoc, CaseType, LanguageTag, Uuid } from "@/lib/domain";
import { menuEntriesAreAdvanced } from "@/lib/domain/advancedEntryDatums";
import {
	CASEDB_READING,
	type CaseQueryReading,
	caseQueryReadingFor,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import { projectSearchOf } from "@/lib/domain/modules";
import { searchRuntimeGlobalValidationMessage } from "@/lib/domain/searchRuntimeValidationMessages";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import { caseListStep } from "../caseListPhase";
import {
	formEntryParentCase,
	parentCaseConstraint,
	previewCaseSelectionPath,
} from "../caseSelectionNavigation";
import { previewMenuCaseContext, previewMenuSourceOf } from "../menuProjection";
import { previewPlatformRules } from "../platform";
import {
	menuWithWorkerSelection,
	projectWorkerModule,
	type WorkerListPurpose,
	workerListExcludedOwners,
	workerListFor,
	workerListReadConfig,
} from "../workerModule";
import type { readCases } from "./caseDataBindingHelpers";
import { localDeviceCasePatch } from "./caseDatabasePatch";
import { previewCaseStoreOrder } from "./caseListOrder";
import { completedSearchRequest } from "./completedSearchRequest";
import { PreviewDataRefusal } from "./dataRefusal";
import { caseListStepSession } from "./entrySessionData";
import { evaluateSearch } from "./evaluateForm";
import type { FormEvaluationContext } from "./formEvaluationTypes";
import { previewSessionValues } from "./identity";
import { previewLookupData } from "./lookupEvaluation";
import { previewCaseStoreBindings } from "./runtimeBindings";
import {
	SEARCH_CSQL_UNEVALUATED_MESSAGE,
	searchCsqlForRead,
} from "./searchCsqlRuntime";
import type { SearchEvaluationInput } from "./searchEvaluation";
import { readSearchResultsSnapshot } from "./searchResultsSnapshot";
import { SurfacedDataRefusal } from "./surfacedDataRefusal";
import type { ViewerLocation } from "./viewerLocation";
import type {
	CaseDatabaseSnapshot,
	SearchResultsSnapshot,
} from "./xpathInstances";

/** The session a server-side records read stands in. */
export interface ServerSearchWorld {
	readonly doc: BlueprintDoc;
	readonly language: LanguageTag;
	readonly appId: string;
	readonly projectId: string;
	readonly identity: FormEvaluationContext["identity"];
	/** The device the session runs on: its platform's search rules and
	 *  session values (`previewDevice.ts`). */
	readonly device: FormEvaluationContext["device"];
	/** The worker's device casedb, which the search screen reads. */
	readonly deviceCases: CaseDatabaseSnapshot;
	readonly lookup: FormEvaluationContext["lookup"];
	readonly caseTypeSchemas: ReadonlyMap<string, CaseType> | undefined;
	readonly timeZone: string;
	readonly viewerLocation?: ViewerLocation;
	readonly restoreScope: RestoreScope;
	readonly earlierSearchAnswers?: FormEvaluationContext["earlierSearchAnswers"];
	readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
}

/** What the worker did on the records screen. */
export interface ServerSearchRequest {
	readonly completeForForm?: boolean;
	/** Reopen the menu's query for a form after registering a case. */
	readonly registrationReturn?: true;
	readonly selectingForModuleUuid?: Uuid;
	/** Which datum supplies the list. A form selection can precede the
	 * commands on an Advanced menu, without a pending form entry. */
	readonly listPurpose?: WorkerListPurpose;
	readonly formEntry?: {
		/** The form's route can also be walking a Basic menu's own choice. */
		readonly routeModuleUuid?: Uuid;
		readonly chosenCaseIds: Readonly<Record<string, string>>;
		readonly sessionData: Readonly<Record<string, string>>;
		readonly under?: { caseId: string; caseType: string; identifier: string };
	};
	readonly moduleUuid: Uuid;
	/** The case IDs the link's frame supplied. A rebuilt query narrows to
	 * these before applying the normal Search request and its result limit. */
	readonly endpointCaseIds?: readonly string[];
	/** A previous completed search, including its system-generated values. */
	readonly submitted?: readonly { name: string; value: string }[];
	/** Open Search again without launching the menu's default query. */
	readonly searchReopened?: boolean;
	readonly checkSearchAgain?: boolean;
	readonly entry?: SearchEvaluationInput["entry"];
	/** Omitted observes the screen; an empty array presses Search with defaults. */
	readonly answers?: readonly { name: string; value: string }[];
	/** A result carries the completed answers for a membership check. */
	readonly submittedForChoice?: boolean;
	readonly openedRanges?: SearchEvaluationInput["openedRanges"];
	readonly promptObservations?: SearchEvaluationInput["promptObservations"];
	/** The case a no-matches form registered, which Results then show alone. */
	readonly registeredCaseId?: string;
	/** The return frame ended on this search: Results show no row
	 *  (`PreviewSearchState`'s `listsNoRow`). */
	readonly listsNoRow?: true;
}

export { formEntryParentCase };

/**
 * What a session's read stands for: a search's population reads HQ's search,
 * then the results instance; every other read is the session's device, a
 * casedb throughout, even in a module whose Search action sits beside its
 * browse list.
 */
export function searchedReading(searched: boolean): CaseQueryReading {
	return searched ? SEARCH_READING : CASEDB_READING;
}

/**
 * Whether a records screen shows a search's Results: the module has an
 * effective Search, and the screen holds a submitted search or the case its
 * no-matches form registered. Its Results, and the Details and selections of
 * cases chosen from them, read the search's population.
 */
export function recordsReadSearch(
	mod: Parameters<typeof caseQueryReadingFor>[0],
	screen: {
		readonly searchAnswers?: readonly unknown[];
		readonly registeredCaseId?: string;
	},
): boolean {
	return (
		caseQueryReadingFor(mod) === SEARCH_READING &&
		(screen.searchAnswers !== undefined ||
			screen.registeredCaseId !== undefined)
	);
}

/**
 * Run the module's search screen and compose its Results read. The read is
 * absent while Results stay hidden behind an unsubmitted or invalid search.
 * `refuse` gives the surface's own refusal for a menu with no record list or
 * one whose parent record is not chosen yet.
 */
export async function serverRecordsRead(
	world: ServerSearchWorld,
	request: ServerSearchRequest,
	refuse: (reason: "no-record-list" | "parent-required") => Error,
) {
	const menu = projectWorkerModule(
		world.doc,
		world.language,
		request.moduleUuid,
	);
	const source =
		request.selectingForModuleUuid &&
		previewCaseSelectionPath(world.doc, request.selectingForModuleUuid).find(
			({ detail }) => detail === request.moduleUuid,
		)?.source;
	const selected =
		source && source !== request.moduleUuid
			? world.doc.modules[source]
			: undefined;
	// Keep the entry's earlier choices and parent binding even on a
	// Basic list, whose browse includes its additional case types.
	const listPurpose =
		request.formEntry &&
		(request.formEntry.routeModuleUuid === undefined ||
			menuEntriesAreAdvanced(world.doc, request.formEntry.routeModuleUuid))
			? "form-selection"
			: request.listPurpose;
	const mod = workerListFor(
		menuWithWorkerSelection(menu, selected),
		listPurpose,
	);
	if (!mod?.caseType) throw refuse("no-record-list");
	const caseType = mod.caseType;
	const session = previewSessionValues(world.identity, world.device);
	// Search checks and the request must see the same earlier selections.
	// A form choosing a case can arrive by a different path from the menu.
	const step = request.formEntry
		? {
				data: request.formEntry.sessionData,
				chosenCaseIds: request.formEntry.chosenCaseIds,
			}
		: caseListStepSession(world.doc, request.moduleUuid, {
				menuSelections: world.selections,
				caseDatabase: world.deviceCases,
				session,
			});
	const caseContext = previewMenuCaseContext(
		previewMenuSourceOf(world.doc),
		request.moduleUuid,
		world.selections,
		request.selectingForModuleUuid,
	);
	// An implicit form choice still needs the menu's parent. Only an
	// explicit entry brings its own parent binding.
	const missingParent =
		!request.formEntry &&
		listPurpose !== "advanced-list-item" &&
		caseContext.requiredParentCase !== undefined;
	const registeredCaseId = request.registeredCaseId;
	// A registration reads by id. The connected project runs its own Search.
	// Neither needs the ordinary Search request from the evaluation worker.
	const projectSearch =
		registeredCaseId === undefined && projectSearchOf(mod) !== undefined;
	const { requestValues: wire, ...search } = await evaluateSearch(
		world.doc,
		{
			moduleUuid: request.moduleUuid,
			sessionData: step.data,
			listPurpose,
			registeredResult: registeredCaseId !== undefined,
			prepareRequest:
				!missingParent && registeredCaseId === undefined && !projectSearch,
			language: world.language,
			viewerTimeZone: world.timeZone,
			submitted: request.submitted,
			searchReopened: request.searchReopened,
			checkSearchAgain: request.checkSearchAgain,
			entry: request.entry,
			answers: request.answers,
			submittedForChoice: request.submittedForChoice,
			openedRanges: request.openedRanges,
			promptObservations: request.promptObservations,
			completeForForm: request.completeForForm,
			// Formplayer replays both frames without a query input dictionary.
			// The link supplies only the case IDs as extra query parameters.
			replayQuery:
				request.registrationReturn === true ||
				request.endpointCaseIds !== undefined,
		},
		{
			identity: world.identity,
			session: { appId: world.appId, menuSelections: world.selections },
			device: world.device,
			cases: world.deviceCases,
			lookup: world.lookup,
			earlierSearchAnswers: world.earlierSearchAnswers,
		},
	);
	const rules = previewPlatformRules(world.device.platform);
	/* Results stay hidden while the case list is on its Search screen with
	 * nothing submitted: no results query has run there. A registration's
	 * return runs its own query, keyed to the registered case, and shows
	 * its Results whatever the Search screen holds. */
	const resultVisible =
		registeredCaseId !== undefined ||
		search.hasSubmitted ||
		caseListStep({
			workflow: search.workflow,
			formsReadSearch: search.formsReadSearch,
			searchRelevant: search.relevant,
			searchReopened: search.searchReopened,
			hasSubmitted: false,
			rules,
		}) !== "search";
	if (missingParent) throw refuse("parent-required");
	/* A completed or submitted search's Results read HQ's search population,
	 * as the browser's do; a browse list reads the session's restore. */
	const searched = recordsReadSearch(mod, {
		searchAnswers:
			search.relevant && search.hasSubmitted ? search.submitted : undefined,
		registeredCaseId,
	});
	const readsList = resultVisible && Object.keys(search.errors).length === 0;
	if (readsList && searched && projectSearch)
		throw new PreviewDataRefusal({ kind: "project-search" });
	const searchConfig = world.doc.modules[request.moduleUuid]?.caseListConfig;
	const lookup = previewLookupData(world.lookup);
	if (wire?.dataRefusal !== undefined)
		throw new SurfacedDataRefusal(
			new PreviewDataRefusal({
				kind: "empty-instance",
				instanceId: wire.dataRefusal.instanceId,
			}),
			"list",
		);
	const searchCsql =
		readsList && searched && searchConfig !== undefined
			? searchCsqlForRead({
					keyed: registeredCaseId !== undefined,
					doc: world.doc,
					moduleUuid: request.moduleUuid,
					caseListConfig: searchConfig,
					wire,
					lookupNaming: lookup.naming,
				})
			: undefined;
	// Web Apps shows the rejection of a calculated value even when there
	// is no prompt to blame. Android sends that row as match-none.
	const refusal =
		rules.searchFieldChecks && wire?.refusal !== undefined
			? searchRuntimeGlobalValidationMessage(wire.refusal).message
			: wire?.unevaluated === true || searchCsql?.unfoldedDeviceRead === true
				? SEARCH_CSQL_UNEVALUATED_MESSAGE
				: searchCsql?.nativeRefusal
					? searchRuntimeGlobalValidationMessage(searchCsql.nativeRefusal)
							.message
					: undefined;
	const readsResults = readsList && refusal === undefined;
	/* The assigned-case exclusion is the Results read's rule: its refusal
	 * stops the list where Preview's Results read stops, and is the list's. */
	const inheritedOwnerRule =
		!searched || searchOwnerOverride(mod.caseListConfig) === undefined;
	const browseOwnerRule = searched
		? undefined
		: workerListExcludedOwners(mod, listPurpose, false);
	if (
		readsResults &&
		inheritedOwnerRule &&
		search.exclusionRefusal !== undefined
	)
		throw new SurfacedDataRefusal(
			new PreviewDataRefusal(search.exclusionRefusal),
			"list",
		);
	const read: Omit<Parameters<typeof readCases>[1], "page"> | undefined =
		!readsResults
			? undefined
			: {
					appId: world.appId,
					caseType,
					reading: searchedReading(searched),
					tileGrouping: rules.tileGrouping,
					searchResultStorage:
						rules.indexesCaseSearch &&
						world.doc.appSettings.searchResultMode === undefined
							? "indexed"
							: "xml",
					caseIds: registeredCaseId
						? request.listsNoRow === true
							? []
							: [registeredCaseId]
						: undefined,
					caseTypeSchemas: world.caseTypeSchemas,
					caseListConfig: workerListReadConfig(
						mod.caseListConfig,
						listPurpose,
						searched,
					),
					...(mod.caseListConfig !== undefined && {
						order: previewCaseStoreOrder(
							{ ...mod, caseType },
							world.doc,
							mod.caseListConfig,
							world.language,
							undefined,
							searched && !search.formsReadSearch ? "search" : "case",
							world.device.platform,
						),
					}),
					parentCase: request.formEntry
						? formEntryParentCase(
								request.formEntry.under,
								searched && !search.formsReadSearch && !registeredCaseId,
							)
						: listPurpose === "advanced-list-item"
							? undefined
							: parentCaseConstraint(
									world.doc,
									source ?? request.moduleUuid,
									caseContext.parentCase,
								),
					inputValues: registeredCaseId ? undefined : search.inputValues,
					...(searchCsql !== undefined && { searchCsql }),
					bindings: {
						...previewCaseStoreBindings(
							session,
							rules,
							mod.caseListConfig?.searchInputs,
							search.expressionValues,
							world.timeZone,
							world.viewerLocation,
							world.doc,
						),
						chosenCaseIds: step.chosenCaseIds,
					},
					lookupTableSchemas: workerLookupSchemas(
						world.projectId,
						world.lookup,
					),
					excludedOwnerIds: inheritedOwnerRule
						? search.excludedOwnerIds
						: undefined,
					authoredExcludedOwnerIds: inheritedOwnerRule
						? search.authoredExcludedOwnerIds
						: undefined,
					// The local datum joins this rule to its filter in one
					// bracket. Even a numeric filter is then a Boolean test.
					listOwnerClause:
						browseOwnerRule !== undefined &&
						excludedOwnerClauseWritten(browseOwnerRule),
					...(searched
						? {
								searchPopulation: {
									heldBy: world.restoreScope,
									...(registeredCaseId === undefined && {
										request: {
											...completedSearchRequest(
												mod,
												search.inputValues,
												wire?.filterValues,
												world.device.searchConfiguration,
												{
													doc: world.doc,
													caseType,
													moduleUuid: request.moduleUuid,
												},
												{
													defaultSearch: search.defaultSearch,
													openingSearch: search.openingSearch,
													searchAnswerSource: rules.searchAnswerSource,
												},
												request.endpointCaseIds,
												inheritedOwnerRule
													? search.authoredExcludedOwnerIds
													: undefined,
											),
										},
									}),
								},
							}
						: {
								restoreScope: world.restoreScope,
								deviceCasePatch: localDeviceCasePatch(world.deviceCases),
							}),
				};
	return { search, searched, read, refusal };
}

/**
 * What a completed search returned to the forms of its module, from the read
 * `serverRecordsRead` composed: undefined when that read is not a search's
 * (no completed search, or Results hidden behind an invalid one).
 */
export async function serverSearchResults(
	store: Parameters<typeof readSearchResultsSnapshot>[0],
	read: Awaited<ReturnType<typeof serverRecordsRead>>["read"],
	readsHitScore = false,
): Promise<SearchResultsSnapshot | undefined> {
	if (read?.searchPopulation === undefined) return undefined;
	const { restoreScope: _restore, searchPopulation, ...rest } = read;
	return readSearchResultsSnapshot(
		store,
		{ ...rest, searchPopulation },
		readsHitScore,
	);
}
