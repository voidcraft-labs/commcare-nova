import type { AppTestScope } from "@/lib/db/appTests";
import {
	afterEmptySearchRegistrationFormOf,
	alwaysOfferedRegistrationOf,
	type Form,
	moduleUuidOfForm,
	type Uuid,
} from "@/lib/domain";
import { menuEmittedAdvanced } from "@/lib/domain/advancedEntryDatums";
import { authoredBoundedFlatSelection } from "@/lib/domain/boundedFlatClose";
import { caseListRegistrationAdmission } from "../caseListRegistration";
import { readCases } from "../engine/caseDataBindingHelpers";
import { searchOutcomeFromLoad } from "../engine/searchPhase";
import {
	type ServerSearchWorld,
	serverRecordsRead,
} from "../engine/serverSearchRead";
import type { AppTestContext } from "./context";
import { readingSurface } from "./dataRefusal";
import { AppTestActionError } from "./errors";
import { isCaseListMenuItemList } from "./navigation";
import type { AppTestSessionState } from "./types";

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
		deviceCases: state.deviceCases,
		lookup: context.lookup,
		caseTypeSchemas: context.caseTypeSchemas,
		timeZone: context.clock.timeZone,
		restoreScope: context.restoreScope,
		selections: state.selections,
	};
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
	answers?: readonly { name: string; value: string }[],
) {
	const screen = state.screen;
	if (screen.kind !== "records")
		throw new AppTestActionError("Open a record list first.");
	const registeredCaseId =
		answers === undefined ? screen.registeredCaseId : undefined;
	const listsNoRow =
		registeredCaseId !== undefined && screen.listsNoRow === true
			? (true as const)
			: undefined;
	/* The Search evaluation names its own reads' surfaces (the Search
	 * action's condition the list's, the Search screen's the search's); what
	 * is left is the Results read, the list's, as Preview shows it. */
	const { search, searched, read, refusal } = await readingSurface("list", () =>
		serverRecordsRead(
			appTestSearchWorld(context, scope, state),
			{
				moduleUuid: screen.moduleUuid,
				advancedListItem:
					isCaseListMenuItemList(context, screen) &&
					menuEmittedAdvanced(context.doc, screen.moduleUuid),
				...(screen.formEntry && {
					formEntry: {
						sessionData: screen.formEntry.sessionData,
						chosenCaseIds: screen.formEntry.next.chosenCaseIds,
						under: screen.formEntry.next.under,
					},
				}),
				submitted: screen.searchAnswers,
				entry: screen.searchEntry,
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
	const next = {
		...state,
		screen: {
			...screen,
			searchAnswers: search.submitted,
			searchEntry: {
				draft: search.draft,
				errors: search.errors,
				...(search.defaultSearch && { defaultSearch: true as const }),
				...(screen.searchEntry?.cleared &&
					!search.hasSubmitted && { cleared: true as const }),
			},
			registeredCaseId,
			listsNoRow,
			offset: answers === undefined ? screen.offset : 0,
		},
	};
	return { state: next, search, searched, read, refusal };
}

/**
 * The search a form runs as it opens past a registration's return that
 * chose the case it registered (`searchesFromStart`): the menu's Search
 * screen built afresh and run as the replay runs it, from every field's
 * starting value and every hidden value, as the menu's default search where
 * its query is one (`registrationReturnSearch.ts`). The Search screen
 * completes for the form (`completeForForm`) with no answer given, which is
 * exactly that run.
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
			{ moduleUuid, completeForForm: true },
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
	answers?: readonly { name: string; value: string }[],
	automaticMaximum?: number,
) {
	const prepared = await prepareAppTestRecords(context, scope, state, answers);
	const { state: next, search, searched, read, refusal } = prepared;
	const screen = next.screen;
	const boundedFlatClose =
		!screen.formEntry &&
		!!authoredBoundedFlatSelection(
			context.doc,
			screen.moduleUuid,
			context.doc.formOrder[screen.moduleUuid]?.[0],
		);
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
						readCases(context.store, {
							...read,
							...(automaticMaximum === undefined
								? { page: { offset: screen.offset ?? 0, limit: 50 } }
								: {
										datumOrder: true,
										automaticMaximum,
										...(boundedFlatClose && { boundedFlatClose: true }),
									}),
						}),
					);
	const candidateUuid = afterEmptySearchRegistrationFormOf(
		context.doc,
		screen.moduleUuid,
	);
	const candidate =
		candidateUuid === undefined ? undefined : context.doc.forms[candidateUuid];
	// Each action serializes a completed read, so its launch and search share
	// this one attempt. No caller can provide a stale or privileged launch.
	const outcome = result && searchOutcomeFromLoad(result);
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
		regular?.showWhen?.kind === "empty-search"
			? emptySearch
			: search.formActionRelevant;
	return {
		state: next,
		search,
		searched,
		result,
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
