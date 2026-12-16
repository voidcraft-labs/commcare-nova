import type { SubmissionEnvelopeResult } from "@/lib/case-store";
import {
	type BlueprintDoc,
	moduleUuidOfForm,
	reachableCaseTypes,
	type Uuid,
} from "@/lib/domain";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import {
	type AfterSubmitRoute,
	afterSubmitRoute,
	afterSubmitTargetVisibility,
	automaticLinkedCaseCollection,
	carriedCasesFromPatch,
	type PreviewTargetCaseCollection,
	previewMenuSelectionsAfterTargetCases,
	previewTargetHasSelectedCase,
} from "../afterSubmitRouting";
import {
	previewCaseFirstModuleUuids,
	previewMenuSourceOf,
} from "../menuProjection";
import { previewPlatformRules } from "../platform";
import { createInProcessXPathWorkerFactory } from "../xpath/inProcessWorkerClient";
import { XPathRuntime } from "../xpath/workerClient";
import { deserializeXPathWorkerValue } from "../xpath/workerProjection";
import { caseDatabaseToFormPreloads } from "./caseDataBindingClient";
import type { SubmissionMutation } from "./caseDataBindingTypes";
import { workerFailureError } from "./dataRefusal";
import { afterSubmitSessionDatums, entrySessionData } from "./entrySessionData";
import type { FormEvaluationContext } from "./formEvaluationTypes";
import { FormEvaluationInputError } from "./formEvaluationTypes";
import {
	carriedCaseFromSelections,
	createFormLinkWorkerWorld,
	evaluateAfterSubmitAsync,
	type FormLinkAsyncEvaluator,
	frameChoiceEntry,
	projectTargetCaseFrameAsync,
} from "./formLinkEvaluation";
import { previewSessionValues } from "./identity";
import { previewLookupData } from "./lookupEvaluation";
import {
	resolvePreviousTask,
	selectionsForModuleTask,
	selectionsForStaticModuleTask,
} from "./previousTask";

/** One frame the submission pushes, routed when it is pushed: where it
 *  goes, the menu selections its steps install, and the several-case
 *  selection an automatic link carries. Core fixes a frame's datums when it
 *  is pushed (`StackFrameStep.defineStep`), so a frame popped at a later
 *  completion still goes where it went here. */
export interface PostSubmissionFrame {
	readonly route: AfterSubmitRoute;
	readonly selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	readonly collection: PreviewTargetCaseCollection | undefined;
	/** Bind the implicit case as a choice of the destination form. */
	readonly replayChoice?: true;
}

export interface PostSubmissionEvaluationInput {
	formUuid: Uuid;
	/** Pre-save types of the choices the entry walked. */
	openingRows?: Parameters<typeof resolvePreviousTask>[0]["openingRows"];
	mutation: SubmissionMutation;
	result: SubmissionEnvelopeResult;
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
}

/** Resolve every frame the submission pushes, in push order, from the
 * actual receipt and patched device snapshot. These are Preview's after-submit
 * evaluator and navigation projections, run inside the bounded server worker
 * so authored Java patterns cannot block Node. Which of them runs is the
 * session's stack (`lib/preview/afterSubmitStack.ts`). */
export async function evaluatePostSubmissionSnapshot(
	doc: BlueprintDoc,
	args: PostSubmissionEvaluationInput,
	context: FormEvaluationContext,
): Promise<{ readonly frames: readonly PostSubmissionFrame[] }> {
	const moduleUuid = moduleUuidOfForm(doc, args.formUuid);
	const form = doc.forms[args.formUuid];
	if (!moduleUuid || !form)
		throw new FormEvaluationInputError("The submitted form is unavailable.");
	const routeModuleUuid = context.session?.routeModuleUuid ?? moduleUuid;
	const caseType = doc.modules[moduleUuid].caseType;
	const ids = args.result.primaryCaseIds;
	let caseData =
		ids.length === 1
			? caseDatabaseToFormPreloads(
					context.cases,
					ids[0],
					reachableCaseTypes(caseType, doc.caseTypes ?? []),
				)
			: new Map<string, Map<string, string>>();
	// A registration whose open condition did not hold names the id its entry
	// minted and created no case, so none reads back.
	if (caseData === undefined && form.type === "registration")
		caseData = new Map<string, Map<string, string>>();
	if (caseData === undefined)
		throw new FormEvaluationInputError(
			"The saved record is unavailable for the next task.",
		);
	const submission = {
		...(ids.length === 1
			? {
					caseId: ids[0],
					caseName: caseType
						? caseData.get(caseType)?.get("case_name")
						: undefined,
				}
			: {}),
		childCases: carriedCasesFromPatch({
			caseDatabasePatch: args.result.caseDatabasePatch,
			primaryCaseIds: ids,
		}),
	};
	const menuSource = previewMenuSourceOf(doc);
	/* The entry's own session map, rebuilt from its entry key: the device's
	 * session does not change when the form closes, so a link reads the ids
	 * the form read, created cases included. */
	const entry = entrySessionData(doc, args.formUuid, {
		appId: context.session?.appId,
		routeModuleUuid,
		lookupData: previewLookupData(context.lookup),
		entryKey: args.mutation.entryKey,
		entryChoices: context.session?.entryChoices,
		heldEntryValues: context.session?.heldEntryValues,
		boundCases:
			"caseIds" in args.mutation
				? args.mutation.caseIds.map((caseId) => ({ caseId }))
				: [],
		menuSelections: args.selections,
		...(context.searches === undefined ? {} : { searches: context.searches }),
		...(context.searchResults === undefined
			? {}
			: { searchResults: context.searchResults }),
		caseDatabase: context.cases,
		session: previewSessionValues(context.identity, context.device),
	});
	const rules = previewPlatformRules(context.device.platform);
	const input = {
		doc,
		formUuid: args.formUuid,
		routeMenuUuid: routeModuleUuid,
		session: previewSessionValues(context.identity, context.device),
		usercase: context.identity.usercase,
		sessionDatums: afterSubmitSessionDatums(
			entry,
			submission,
			args.mutation.kind === "registration" ? ids[0] : undefined,
		),
		caseDatabase: context.cases,
		lookupData: previewLookupData(context.lookup),
		...(entry.searches === undefined ? {} : { searches: entry.searches }),
		...(entry.searchResults === undefined
			? {}
			: { searchResults: entry.searchResults }),
	};
	const runtime = new XPathRuntime({
		workerFactory: createInProcessXPathWorkerFactory(),
	});
	try {
		const evaluate: FormLinkAsyncEvaluator = async (source, instances) => {
			const result = await runtime.request(
				{
					entryKey: args.mutation.entryKey,
					revision: 0,
					profile: "form-link",
					source,
					instances,
					dayNumberEpoch: rules.dayNumberEpoch,
				},
				{ signal: AbortSignal.timeout(30_000) },
			);
			if (!result.ok) {
				/* A read of data the device lacks (a worker key the worker has
				 * none of, a table with no rows) is Core's refusal of the links,
				 * which a phone stops on after the save, never a failed check. */
				if (result.refusal !== undefined) throw workerFailureError(result);
				throw new FormEvaluationInputError(
					`The next-task condition could not be evaluated (${result.error.code}).`,
				);
			}
			return deserializeXPathWorkerValue(result.value);
		};
		const world = createFormLinkWorkerWorld(
			input,
			`after:${args.mutation.entryKey}`,
		);
		const choices = await evaluateAfterSubmitAsync({
			input,
			evaluate,
			world,
		});
		const caseFirstModules = previewCaseFirstModuleUuids(doc);
		const submittedCases =
			"caseIds" in args.mutation
				? args.mutation.caseIds.map((caseId) => ({
						caseId,
						caseName:
							context.cases.rows.find((row) => row.case_id === caseId)
								?.case_name ?? "Case",
					}))
				: [];
		const frames: PostSubmissionFrame[] = [];
		const primary =
			rules.automaticChoiceRewind === "keep-result" &&
			ids.length === 1 &&
			submittedCases.length === 1 &&
			submittedCases[0].caseId === ids[0]
				? ids[0]
				: undefined;
		/* Every frame reads the one post-submit world, each with its own
		 * selections, as Core pushes each frame with its own datums. */
		for (const choice of choices) {
			const entry = frameChoiceEntry(choice);
			const frame =
				entry === undefined
					? undefined
					: await projectTargetCaseFrameAsync(
							input,
							args.formUuid,
							entry,
							evaluate,
							world,
						);
			const projected = frame?.selections ?? [];
			const collection = automaticLinkedCaseCollection({
				choice,
				doc,
				sourceModuleUuid: routeModuleUuid,
				sourceFormType: form.type,
				sourceFormUuid: args.formUuid,
				submittedCases,
				resultCaseIds: ids,
				caseDatabase: context.cases,
			});
			const collections = collection ? [collection] : [];
			const route = afterSubmitRoute({
				previousTask: () =>
					resolvePreviousTask({
						platform: context.device.platform,
						doc,
						formUuid: args.formUuid,
						routeModuleUuid,
						submittedCaseIds: ids,
						submittedRows: args.result.caseDatabasePatch?.rows,
						openingRows: args.openingRows,
						selections: args.selections,
						entryChoices: context.session?.entryChoices,
						caseDatabase: context.cases,
					}),
				choice,
				sourceFormUuid: args.formUuid,
				doc,
				caseFirstModules,
				caseSelections: () => projected,
				carriedCase: (linkEntry) =>
					carriedCaseFromSelections(input, linkEntry, projected),
				rules,
				targetVisibility: (target) =>
					afterSubmitTargetVisibility({
						doc,
						target,
						session: input.session,
						lookup: { kind: "data", data: input.lookupData },
						deviceCases: {
							snapshot: context.cases,
							caseTypes: doc.caseTypes ?? [],
						},
						caseSelections: projected,
					}),
				hasSelectedCase: (targetModuleUuid, selections) =>
					previewTargetHasSelectedCase({
						menuSource,
						current: selectionsForModuleTask(
							doc,
							targetModuleUuid,
							args.selections,
						),
						targetModuleUuid,
						projected: selections,
						collections,
					}),
			});
			/* The server holds every case and table the target's visibility
			 * reads, so it never waits. */
			if (route.kind === "pending")
				throw new FormEvaluationInputError(
					"The next task's menu could not be read from the saved device state.",
				);
			let frameCaseData = caseData;
			for (const selected of projected) {
				if (selected.caseId === "") continue;
				const loaded = caseDatabaseToFormPreloads(
					context.cases,
					selected.caseId,
					reachableCaseTypes(selected.caseType, doc.caseTypes ?? []),
				);
				if (!loaded)
					throw new FormEvaluationInputError(
						"The next task requires a record absent from the saved device state.",
					);
				frameCaseData = new Map([...frameCaseData, ...loaded]);
			}
			const selections =
				route.kind === "previous-task"
					? route.task.selections
					: previewMenuSelectionsAfterTargetCases(
							menuSource,
							args.selections,
							projected,
							frameCaseData,
							collections,
						);
			const moduleDestination =
				route.kind === "module"
					? route.moduleUuid
					: route.kind === "post-submit" && route.destination === "module"
						? routeModuleUuid
						: route.kind === "post-submit" && route.destination === "parentMenu"
							? doc.modules[routeModuleUuid]?.parentModuleUuid
							: undefined;
			frames.push({
				route,
				// A pending Android frame belongs to the submission that
				// pushed it. A later form may submit a different primary.
				...(primary &&
					!collection &&
					route.kind === "form" &&
					route.carried.kind === "carried" &&
					route.carried.caseId === primary &&
					frame?.carriesPrimary() && { replayChoice: true as const }),
				selections:
					moduleDestination === undefined
						? selections
						: route.kind === "post-submit"
							? selectionsForStaticModuleTask(
									doc,
									moduleDestination,
									selections,
									input.sessionDatums,
									context.cases,
								)
							: selectionsForModuleTask(doc, moduleDestination, selections),
				collection,
			});
		}
		return { frames };
	} finally {
		runtime.dispose();
	}
}
