import { hasReceivedCaseTypeSpelling } from "@/lib/case-store/receivedDatetime";
import { workerLookupSchemas } from "@/lib/case-store/sql/compileLookup";
import type { AppTestScope } from "@/lib/db/appTests";
import { formContentUuid, type Uuid } from "@/lib/domain";
import {
	menuEntriesAreAdvanced,
	ownFormChoice,
} from "@/lib/domain/advancedEntryDatums";
import { isParentUserWritePath } from "@/lib/domain/caseWriteViews";
import { entryDatumCaseId } from "@/lib/domain/entryCaseIdentity";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { capturesDeviceLocation } from "@/lib/domain/locationCapture";
import {
	afterSubmitFrameLanding,
	appHomeLanding,
	carriedFormChoices,
	carriesNamedChoice,
	linkedCaseReplay,
} from "../afterSubmitRouting";
import {
	afterSubmitPath,
	completeAfterSubmit,
	type PendingAfterSubmitFrame,
} from "../afterSubmitStack";
import {
	caseListActionReturns,
	registeredCaseOnDevice,
	selectionsAfterRegistrationReturn,
} from "../caseListRegistration";
import { carriesSubmittedChild } from "../engine/automaticCaseCarry";
import { validateCaptureSubmissionProjection } from "../engine/captureSubmissionValidation";
import {
	buildSubmissionOperationProgram,
	submissionEnvelopeArgs,
} from "../engine/caseDataBindingHelpers";
import {
	localDeviceCasePatch,
	overlayCaseDatabasePatch,
	submissionWorkerValues,
} from "../engine/caseDatabasePatch";
import { entryWalksChoices } from "../engine/entrySessionData";
import { evaluateForm, evaluatePostSubmission } from "../engine/evaluateForm";
import type { FormEvaluationContext } from "../engine/formEvaluationTypes";
import { submittedEntryPath } from "../engine/formLinkEvaluation";
import {
	formReadsStartingTime,
	operationNeedsOpeningRecords,
} from "../engine/formOpeningSnapshot";
import {
	firstMenuSelections,
	linkedFirstMenuCases,
	moduleFirstMenuCases,
} from "../engine/frameLanding";
import type { PostSubmissionFrame } from "../engine/postSubmissionEvaluation";
import { registrationReturnSearchesFromStart } from "../registrationReturnSearch";
import { type AppTestContext, appTestFlatSelection } from "./context";
import { appTestDataRefusal } from "./dataRefusal";
import { AppTestActionError, expectedAppTestRefusal } from "./errors";
import { appTestHistoryEntry, enterAppTestMenu } from "./navigation";
import { recheckAppTestEntryChoice, resumeAppTestEntry } from "./records";
import { retainSubmittedCases } from "./retainedState";
import type {
	AppTestAfterSubmitRoute,
	AppTestScreen,
	AppTestSessionState,
} from "./types";

export async function submitAppTest(
	context: AppTestContext,
	scope: AppTestScope & {
		blueprintSeq: number;
		blueprintDigest: string;
		role: string;
	},
	state: AppTestSessionState,
	/** The entry's world as the session's form evaluations read it
	 * (`run.ts::appTestFormContext`): its cases with the worker's places, and
	 * what the module's search returned. The after-submit links read it too. */
	formContext: FormEvaluationContext,
) {
	const screen = state.screen;
	if (screen.kind !== "form" || !screen.entry)
		throw new AppTestActionError(
			"Open and answer a form before submitting it.",
		);
	const evaluated = await evaluateForm(
		context.doc,
		{
			formUuid: screen.formUuid,
			language: context.language,
			caseIds: screen.caseIds,
			answers: [],
		},
		{ ...formContext, submitEntry: true },
	);
	if (!evaluated.valid || !evaluated.submission)
		return {
			state: { ...state, screen: { ...screen, entry: evaluated.entry } },
			identity: context.identity,
			effects: undefined,
			validation: evaluated.fields,
		};
	const mutation =
		state.locationFix !== undefined &&
		context.rules.automaticLocation &&
		capturesDeviceLocation(
			context.doc,
			context.doc.forms[formContentUuid(context.doc, screen.formUuid)],
		)
			? { ...evaluated.submission, locationFix: state.locationFix }
			: evaluated.submission;
	const projection = validateCaptureSubmissionProjection(mutation);
	if (projection.attachmentRefs.length > 0)
		throw new AppTestActionError(
			"Media capture needs a check in the running app. This test cannot submit attachment bytes.",
		);
	const form = context.doc.forms[formContentUuid(context.doc, screen.formUuid)];
	const boundedFlatClose = !!appTestFlatSelection(
		context.doc,
		screen.moduleUuid,
		screen.formUuid,
	);
	const firstMenuSupplier =
		state.selections[screen.moduleUuid]?.firstMenuSupplier;
	// A calculated target or link can change with an answer. Its lookup
	// still runs over the records the worker had when the form opened.
	const retainsOpening =
		firstMenuSupplier !== undefined ||
		// Web Apps can recheck an ordinary menu's case using a temporary
		// choice. That alone doesn't give write conditions a frozen view.
		(!!screen.entryChoices?.length &&
			entryWalksChoices(context.doc, screen.formUuid)) ||
		boundedFlatClose ||
		formReadsStartingTime(context.doc, screen.formUuid) ||
		formContext.cases.rows.some(
			(row) =>
				row.deviceReceivedCaseId !== undefined ||
				hasReceivedCaseTypeSpelling(row),
		) ||
		form?.caseOperations?.some(
			(operation) =>
				operationNeedsOpeningRecords(operation) ||
				operation.writes?.some(
					(write) => write.fromLinkedRecord || isParentUserWritePath(write.via),
				),
		);

	const reads = {
		cases: formContext.cases,
		aliasLinks: formContext.aliasLinks,
		locations: formContext.cases.locations,
		currentOwnerIds: context.restoreScope.ownerIds,
		...(context.restoreScope.withoutWorkerProfileRecords && {
			withoutWorkerProfileRecords: true as const,
		}),
		submittedCaseIds: screen.entryCases.submittedCaseIds,
	};
	const built = await buildSubmissionOperationProgram({
		appId: scope.appId,
		committedApp: { blueprint: context.doc, mutation_seq: scope.blueprintSeq },
		blueprintDigest: scope.blueprintDigest,
		identity: context.identity,
		device: context.device,
		viewerTimeZone: context.clock.timeZone,
		lookupScope: {
			projectId: scope.projectId,
			actorId: scope.actorUserId,
			role: scope.role,
		},
		testWorkerGroups: context.workerGroups,
		serverEvaluatedAnswers: true,
		...((retainsOpening || screen.caseIds.length > 0) && {
			testOpening: {
				primaryCaseIds: screen.caseIds,
				reads,
				...(retainsOpening
					? {
							startedAt: screen.entry.checkpoint.startedAt,
							firstMenuSupplier,
							datums: evaluated.entryDatums,
							createIds: screen.entry.checkpoint.caseCreateIds,
						}
					: { selectionOnly: true as const }),
			},
		}),
		lookupTableSchemas: workerLookupSchemas(
			scope.projectId,
			formContext.lookup,
		),
		mutation,
		projection,
		/* The places of the test's own snapshot, which the form read. An
		 * owner moved to a place is a read of places (`appReadsPlaces`), so a
		 * form that moves one always opened with them. */
		workerPlaceIds: (formContext.cases.locations ?? []).map(
			(place) => place.id,
		),
	});
	const result = await context.store.applySubmission({
		...submissionEnvelopeArgs(mutation, scope.appId, built),
		...(boundedFlatClose && { boundedFlatClose: true }),
	});
	if (!result.caseDatabasePatch)
		throw new Error("The submission did not return its saved record state.");
	await context.nextTask.begin();
	// Like Preview's device journal, count only rows with a case action.
	// A receipt may repeat an unchanged selected case from the opening.
	const patch = result.caseDatabasePatch;
	const unchanged = new Set(
		patch.unchangedCaseIds === "all"
			? patch.rows.map((row) => row.case_id)
			: patch.unchangedCaseIds,
	);
	const changed = patch.rows.flatMap(({ case_id }) =>
		unchanged.has(case_id) ? [] : [case_id],
	);
	const cases = retainSubmittedCases(
		overlayCaseDatabasePatch(screen.entryCases, patch),
		screen.entryCases,
		changed,
	);
	// A linked task sees the submitting entry plus its own committed effects.
	// The session catalog also retains unrelated records learned by later Sync.
	const retainedPatch = boundedFlatClose ? localDeviceCasePatch(patch) : patch;
	const deviceCases = retainedPatch
		? retainSubmittedCases(
				overlayCaseDatabasePatch(state.deviceCases, retainedPatch),
				state.deviceCases,
				changed,
			)
		: state.deviceCases;
	const identity = {
		...context.identity,
		usercase: submissionWorkerValues(
			result.caseDatabasePatch,
			context.identity.ownerId,
			context.identity.usercase,
		),
	};
	/* The path of the entry this submission completes: its menus, the cases
	 * its entry selected (the form's own from the screen, an inline chooser's
	 * included), and its form. The stack keeps what is pending only while
	 * this path begins with the last landing. */
	const reachedCaseIds = new Map<Uuid, string>(
		screen.entryChoices?.map((row) => [row.selectionUuid, row.caseId]),
	);
	const submittedPath = submittedEntryPath({
		doc: context.doc,
		moduleUuid: screen.moduleUuid,
		formUuid: screen.formUuid,
		reachedCaseIds,
		caseIdsOf: (moduleUuid) =>
			moduleUuid === screen.moduleUuid
				? screen.caseIds
				: (state.selections[moduleUuid]?.cases.map((row) => row.caseId) ?? []),
	});
	try {
		const launch = screen.caseListRegistrationLaunch;
		const enteredKey = screen.entry.entryKey;
		const caseIdFor = (operationUuid: Uuid | undefined) => {
			const key =
				operationUuid === undefined
					? undefined
					: built.program?.entryCaseKeys?.get(operationUuid);
			return key === undefined
				? undefined
				: entryDatumCaseId(scope.appId, enteredKey, key);
		};
		const createdFor = (caseId: string | undefined, caseType: string) =>
			caseId === undefined
				? undefined
				: registeredCaseOnDevice(result.caseDatabasePatch, caseId, caseType);
		const registrations = caseListActionReturns(
			context.doc,
			screen.formUuid,
			launch,
			(_datumId, caseType, operationUuid) =>
				createdFor(caseIdFor(operationUuid), caseType)?.caseId,
		);
		/* A menu listing another menu's forms holds that menu's case type. */
		const heldCaseType = menuWithInheritedCaseSettings(
			context.doc,
			screen.moduleUuid,
		)?.caseType;
		const registrationFrames: PendingAfterSubmitFrame<AppTestAfterSubmitRoute>[] =
			registrations.map(
				({
					landing: registrationLanding,
					hostModuleUuid,
					caseType,
					registeredOperationUuid,
				}) => {
					const registeredCaseId = caseIdFor(registeredOperationUuid);
					const createdCase = createdFor(registeredCaseId, caseType);
					const selections = selectionsAfterRegistrationReturn(
						state.selections,
						registrationLanding,
						hostModuleUuid,
						caseType,
						createdCase,
						heldCaseType
							? {
									caseType: heldCaseType,
									cases: screen.caseIds.map((caseId) => ({ caseId })),
								}
							: undefined,
						(operationUuid, type) => createdFor(caseIdFor(operationUuid), type),
					);
					const landingScreen = registrationLanding.screen;
					const path =
						landingScreen.kind === "first-menu"
							? []
							: afterSubmitPath(
									context.doc,
									{ moduleUuid: landingScreen.moduleUuid },
									Object.entries(selections).map(([moduleUuid, selection]) => ({
										moduleUuid: moduleUuid as Uuid,
										caseIds: selection.cases.map((row) => row.caseId),
									})),
								);
					/* Where the frame runs a menu's search again keyed to the
					 * registered case (a host whose forms read the search), that
					 * menu's records hold that case alone, under the answers its
					 * last search was run with, as the browser records it. The
					 * landing's own list is that read; a menu the frame passes
					 * through on its way holds it as the screen Back returns to,
					 * which its forms read what the search found from. Where the
					 * frame goes on past the search, a form opened there runs it
					 * again from its starting values on the platform that does
					 * (`searchesFromStart`), as the browser records it
					 * (`previewSearchState.ts::recordRegisteredCase`). */
					const keyedRecords = (
						moduleUuid: Uuid,
						caseId: string,
					): Extract<AppTestScreen, { kind: "records" }> => {
						const searched = [
							state.screen,
							...[...state.history].reverse(),
						].find(
							(prior): prior is Extract<AppTestScreen, { kind: "records" }> =>
								prior.kind === "records" &&
								prior.moduleUuid === moduleUuid &&
								prior.searchAnswers !== undefined,
						);
						return {
							kind: "records",
							moduleUuid,
							...(searched?.searchAnswers !== undefined && {
								searchAnswers: searched.searchAnswers,
							}),
							registeredCaseId: caseId,
							...(registrationLanding.endsOnSearchOf === moduleUuid && {
								listsNoRow: true as const,
							}),
							...(registrationReturnSearchesFromStart({
								platform: state.platform,
								created: createdCase !== undefined,
								listed: registrationLanding.endsOnSearchOf !== moduleUuid,
							}) && { searchesFromStart: true as const }),
						};
					};
					const keyed =
						registeredCaseId === undefined
							? []
							: registrationLanding.newCaseSearchModuleUuids.map((moduleUuid) =>
									keyedRecords(moduleUuid, registeredCaseId),
								);
					const home = firstMenuSelections(
						registrationLanding.firstMenuCases,
						selections,
						context.rules,
					);
					const returned: AppTestSessionState = {
						...state,
						selections:
							landingScreen.kind === "first-menu" ? (home ?? {}) : selections,
						deviceCases,
						history: [],
					};
					const entered: AppTestScreen =
						landingScreen.kind === "first-menu"
							? { kind: "home" as const }
							: enterAppTestMenu(
									{ ...context, identity },
									returned,
									landingScreen.moduleUuid,
								);
					const keyedLanding =
						entered.kind === "records"
							? keyed.find(
									(records) => records.moduleUuid === entered.moduleUuid,
								)
							: undefined;
					const landing: AppTestScreen =
						entered.kind === "records" && keyedLanding !== undefined
							? { ...entered, ...keyedLanding }
							: entered;
					return {
						landing: path,
						route: {
							route: {
								kind: "registration",
								screen: landing,
								history: [
									...(home && landing.kind !== "home"
										? [appTestHistoryEntry({ kind: "home" }, home)]
										: []),
									...keyed
										.filter((records) => records !== keyedLanding)
										.map((records) => appTestHistoryEntry(records, selections)),
								],
							},
							selections: returned.selections,
							collection: undefined,
						},
					};
				},
			);
		if (registrationFrames.length > 0) {
			const completed = completeAfterSubmit(
				state.afterSubmitStack,
				submittedPath,
				registrationFrames,
				context.rules.afterSubmitFrames,
			);
			const next = completed.next;
			if (next?.route.kind === "registration")
				return {
					state: {
						...state,
						deviceCases,
						afterSubmitStack: completed.state,
						selections: next.selections,
						screen: next.route.screen,
						history: next.route.history,
					},
					identity,
					effects: result,
					validation: undefined,
				};
		}
		const pushed = await evaluatePostSubmission(
			context.doc,
			{
				formUuid: screen.formUuid,
				openingRows: formContext.cases.rows.filter((row) =>
					formContext.session?.entryChoices?.some(
						(choice) => choice.caseId === row.case_id,
					),
				),
				mutation,
				result,
				selections: state.selections,
			},
			{
				identity,
				device: context.device,
				// The places travel with the device's cases; the session state
				// keeps the cases alone, as it does before the submission.
				cases: formContext.cases.locations
					? { ...cases, locations: formContext.cases.locations }
					: cases,
				lookup: context.lookup,
				session: formContext.session,
				searches: formContext.searches,
				...(formContext.searchResults === undefined
					? {}
					: { searchResults: formContext.searchResults }),
			},
		);
		// Decide while we have the receipt that supplied this frame. A
		// pending Android link can run after another form has submitted.
		const prepareFrame = (frame: PostSubmissionFrame): PostSubmissionFrame => {
			const target = frame.route;
			if (
				frame.replayChoice ||
				frame.collection ||
				target.kind !== "form" ||
				target.carried.kind !== "carried" ||
				!target.carried.caseId ||
				entryWalksChoices(context.doc, target.formUuid)
			)
				return frame;
			const linkedId = target.carried.caseId;
			// A registration or child datum can allocate an ID even when
			// the create never runs. Only a saved case can supply the list.
			const created =
				(mutation.kind === "registration" &&
					result.primaryCaseIds.length === 1 &&
					result.primaryCaseIds[0] === linkedId &&
					patch.rows.some((row) => row.case_id === linkedId)) ||
				(built.program?.entryCaseKeys?.size &&
					carriesSubmittedChild(
						context.doc,
						{
							app: scope.appId,
							form: screen.formUuid,
							module: screen.moduleUuid,
							key: enteredKey,
							operations: result.operations,
							suppliedCaseIds: built.program.suppliedCaseIds,
						},
						linkedId,
					));
			const selected =
				mutation.kind === "registration" ? [] : result.primaryCaseIds;
			const replay =
				context.rules.automaticChoiceRewind === "keep-result"
					? created || carriesNamedChoice(target)
					: linkedCaseReplay(
							context.doc,
							target,
							created ? [linkedId] : selected,
							context.rules,
						);
			return replay ? { ...frame, replayChoice: true } : frame;
		};
		/* The session's platform decides which pushed frame runs: Android
		 * runs the top one and keeps the rest pending, Web Apps opens the top
		 * one alone (`afterSubmitStack.ts`). */
		const completed = completeAfterSubmit(
			state.afterSubmitStack,
			submittedPath,
			pushed.frames.map((frame) => ({
				route: prepareFrame(frame),
				landing: afterSubmitFrameLanding({
					doc: context.doc,
					route: frame.route,
					collection: frame.collection,
					sourceModuleUuid: screen.moduleUuid,
					selections: frame.selections,
				}),
			})),
			context.rules.afterSubmitFrames,
		);
		/* Nothing left to run is the app home: the app's first screen in Web
		 * Apps and the phone's home screen on Android (`postSubmitAppHome`). */
		const next: AppTestAfterSubmitRoute = completed.next ?? {
			route: { kind: "post-submit", destination: "app_home" },
			selections: state.selections,
			collection: undefined,
		};
		if (next.route.kind === "registration")
			return {
				state: {
					...state,
					deviceCases,
					afterSubmitStack: completed.state,
					selections: next.selections,
					screen: next.route.screen,
					history: next.route.history,
				},
				identity,
				effects: result,
				validation: undefined,
			};
		/* The back stack records destinations; Back opens a fresh entry,
		 * which takes its own search results. */
		const {
			searchResults: _taken,
			searches: _searches,
			...retiredScreen
		} = screen;
		const home =
			next.route.kind === "module" || next.route.kind === "form"
				? firstMenuSelections(
						linkedFirstMenuCases(next.route.caseSelections),
						next.selections,
						context.rules,
					)
				: next.route.kind === "post-submit" &&
						next.route.destination === "module"
					? firstMenuSelections(
							moduleFirstMenuCases(context.doc, screen.moduleUuid),
							next.selections,
							context.rules,
						)
					: undefined;
		const linkedHistory = home
			? [appTestHistoryEntry({ kind: "home" }, home)]
			: [
					...state.history,
					appTestHistoryEntry(retiredScreen, state.selections),
				];
		let nextState: AppTestSessionState = {
			...state,
			selections: next.selections,
			deviceCases,
			afterSubmitStack: completed.state,
		};
		switch (next.route.kind) {
			case "previous-task": {
				const { destination, entryChoices, sourceFormUuid, recheckMenuChoice } =
					next.route.task;
				if (destination.kind === "menu" && recheckMenuChoice === "implicit") {
					// Replay the menu choice on its own browse screen. Its
					// route determines which record types the list offers.
					const { moduleUuid } = destination;
					const selections = { ...nextState.selections };
					const [held] = selections[moduleUuid].cases;
					// An Advanced shortcut still asks the source form's
					// picker. Keep the command's route for a replacement.
					if (
						sourceFormUuid &&
						context.doc.modules[moduleUuid]?.formsFromMenu &&
						menuEntriesAreAdvanced(context.doc, moduleUuid)
					) {
						const own = ownFormChoice(context.doc, sourceFormUuid);
						if (own?.source.kind !== "choose")
							throw new AppTestActionError(
								"The preceding record selector is unavailable.",
							);
						nextState = await resumeAppTestEntry(
							{ ...context, identity },
							scope,
							nextState,
							{ ...destination, formUuid: sourceFormUuid },
							[{ selectionUuid: own.uuid, caseId: held.caseId }],
							cases,
						);
						break;
					}
					delete selections[moduleUuid];
					const retry = await recheckAppTestEntryChoice(
						{ ...context, identity },
						scope,
						{ ...nextState, selections },
						{ kind: "records", moduleUuid, taskCases: cases },
						held.caseId,
					);
					if (retry) {
						nextState = { ...nextState, selections, screen: retry };
						break;
					}
				}
				const entry =
					destination.kind === "record-selection"
						? destination
						: destination.kind === "menu" && sourceFormUuid
							? { ...destination, formUuid: sourceFormUuid }
							: undefined;
				if (entry && entryChoices.length) {
					nextState = await resumeAppTestEntry(
						{ ...context, identity },
						scope,
						nextState,
						entry,
						entryChoices,
						cases,
					);
					break;
				}
				nextState = {
					...nextState,
					screen:
						destination.kind === "home"
							? { kind: "home" }
							: destination.kind === "menu"
								? {
										kind: "menu",
										moduleUuid: destination.moduleUuid,
										sharedFormUuid: sourceFormUuid,
										taskCases: cases,
									}
								: {
										kind: "records",
										moduleUuid: destination.selectingModuleUuids[0],
										formUuid:
											destination.selectingModuleUuids[0] ===
											destination.moduleUuid
												? destination.formUuid
												: undefined,
										returnModules: destination.selectingModuleUuids.slice(1),
										retainedFormTarget: {
											moduleUuid: destination.moduleUuid,
											formUuid: destination.formUuid,
										},
										taskCases: cases,
									},
				};
				break;
			}
			case "unresolvable":
				throw new AppTestActionError(next.route.reason);
			case "post-submit":
				switch (next.route.destination) {
					/* `app_home` opens the app's first screen in Web Apps and the
					 * phone's home screen on Android; `firstMenu` opens the app's
					 * first screen on both. */
					case "app_home":
						nextState = {
							...nextState,
							screen:
								appHomeLanding(context.rules) === "device-home"
									? { kind: "device-home" }
									: { kind: "home" },
							history: [],
						};
						break;
					case "firstMenu":
						nextState = { ...nextState, screen: { kind: "home" }, history: [] };
						break;
					case "previous":
						throw new AppTestActionError(
							"The preceding task was not resolved from the saved entry.",
						);
					case "parentMenu": {
						const parentUuid =
							context.doc.modules[screen.moduleUuid]?.parentModuleUuid;
						if (parentUuid === undefined)
							throw new AppTestActionError(
								"The parent module this form returns to is not in the app.",
							);
						nextState = {
							...nextState,
							screen: enterAppTestMenu(
								{ ...context, identity },
								nextState,
								parentUuid,
							),
						};
						break;
					}
					case "module":
						nextState = {
							...nextState,
							...(home && { history: linkedHistory }),
							screen: enterAppTestMenu(
								{ ...context, identity },
								nextState,
								screen.moduleUuid,
							),
						};
						break;
				}
				break;
			case "module":
				nextState = {
					...nextState,
					screen: enterAppTestMenu(
						{ ...context, identity },
						nextState,
						next.route.moduleUuid,
					),
					history: linkedHistory,
				};
				break;
			case "form": {
				const target = next.route;
				const walks = entryWalksChoices(context.doc, target.formUuid);
				if (walks || ("replayChoice" in next && next.replayChoice)) {
					// An implicit menu choice has no named selection on the
					// frame. Bind its single carried ID to the form's own datum.
					const own = ownFormChoice(context.doc, target.formUuid);
					const carried =
						carriedFormChoices(target.caseSelections).entryChoices ??
						(own?.source.kind === "choose" && target.carried.kind === "carried"
							? [{ selectionUuid: own.uuid, caseId: target.carried.caseId }]
							: []);
					nextState = await resumeAppTestEntry(
						{ ...context, identity },
						scope,
						{ ...nextState, history: linkedHistory },
						target,
						carried,
						cases,
					);
					break;
				}
				const ids =
					next.collection?.cases.map((row) => row.caseId) ??
					(target.carried.kind === "carried" ? [target.carried.caseId] : []);
				nextState = {
					...nextState,
					screen: {
						kind: "form",
						moduleUuid: target.moduleUuid,
						formUuid: target.formUuid,
						caseIds: ids,
						entryCases: cases,
					},
					history: linkedHistory,
				};
				break;
			}
		}
		// Like EngineController activation, returning to a form starts a new
		// entry. The back stack records destinations, never resumable answers.
		if (nextState.screen.kind === "form")
			nextState = {
				...nextState,
				screen: {
					...nextState.screen,
					entry: undefined,
					entryCases: cases,
					searchResults: undefined,
					searches: undefined,
				},
			};
		return {
			state: nextState,
			identity,
			effects: result,
			validation: undefined,
		};
	} catch (error) {
		// Production saves first and reports a next-screen failure afterward.
		// Preserve that distinction rather than rolling back a successful save.
		// A refusal of data the device lacks after the save (a link's condition
		// over a worker key the worker has none of) is such a failure, which
		// Preview shows on the saved form's links.
		const refused = appTestDataRefusal(context, error);
		if (!expectedAppTestRefusal(refused)) throw error;
		await context.nextTask.discard();
		return {
			state: {
				...state,
				deviceCases,
				screen: {
					kind: "after-submit" as const,
					moduleUuid: screen.moduleUuid,
					message: refused.message,
				},
			},
			effects: result,
			identity,
			validation: undefined,
		};
	}
}
