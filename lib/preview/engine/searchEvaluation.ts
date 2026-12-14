import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import {
	type BlueprintDoc,
	effectiveCaseSearchConfig,
	moduleFormsReadSearch,
	moduleSearchWorkflow,
	moduleShowsFormsInMenuAbove,
	SEARCH_ADDRESS_PARTS,
	type SearchInputDef,
	searchAddressMatchesBlankPicker,
	searchAddressReceiverSources,
	type Uuid,
} from "@/lib/domain";
import type { LanguageTag } from "@/lib/domain/localization";
import { resolveAppLanguage } from "@/lib/domain/localization";
import { caseListStep } from "../caseListPhase";
import { previewPlatformRules } from "../platform";
import {
	projectWorkerModule,
	type WorkerListPurpose,
	workerListExcludedOwners,
	workerListFor,
} from "../workerModule";
import { toBoolean } from "../xpath/coerce";
import { createInProcessXPathWorkerFactory } from "../xpath/inProcessWorkerClient";
import { XPathRuntime } from "../xpath/workerClient";
import { deserializeXPathWorkerValue } from "../xpath/workerProjection";
import { PreviewDataRefusal, readPreviewScreen } from "./dataRefusal";
import { caseListStepSession } from "./entrySessionData";
import type { FormEvaluationContext } from "./formEvaluationTypes";
import { FormEvaluationInputError } from "./formEvaluationTypes";
import { previewSessionValues } from "./identity";
import { previewLookupData } from "./lookupEvaluation";
import {
	searchForBlankKey,
	withSearchInputExpressionValues,
} from "./runtimeBindings";
import {
	RANGE_DRAFT_PARTS,
	readSearchAnswerKey,
	searchDraftKey,
	searchDraftPart,
	writeSearchAnswerKey,
} from "./searchDraftKeys";
import {
	evaluatePreviewSearchExpression,
	evaluatePreviewSearchPredicate,
	parseExcludedOwnerIds,
	searchScreenWorkerInstances,
} from "./searchExpressionEvaluation";
import { searchInputSubmissionErrorsOnDevice } from "./searchInputValidation";
import { isPromptObservation } from "./searchPromptObservations";
import {
	androidSelectedRangeDay,
	androidStartingRangeLabel,
	webSearchRangeDraft,
} from "./searchRangeAnswer";
import { isRangeWithDefault } from "./searchRangeOpening";
import {
	buildSearchRunState,
	changeSearchRunDraft,
	drawnSearchInputs,
	openSearchRunState,
	refreshSearchChoices,
	restoreSearchRun,
	searchForBlankAnswerRefusal,
	searchInputAnswerKeys,
	undrawnSearchAnswerKeys,
	undrawnSearchAnswerRefusal,
	webSearchOpeningState,
	withHiddenValues,
} from "./searchRunState";
import { readingSurfaceNow, surfacedRefusal } from "./surfacedDataRefusal";

export interface SearchEvaluationInput {
	readonly viewerTimeZone?: string;
	readonly promptObservations?: "capture" | ReadonlyMap<string, string>;
	/** Complete the preceding Search when a form reads its Results. */
	completeForForm?: boolean;
	readonly listPurpose?: WorkerListPurpose;
	/** A registration return runs a remote query keyed to the new case. */
	readonly registeredResult?: boolean;
	language?: LanguageTag;
	moduleUuid: Uuid;
	/** A previous completed search, including its system-generated values. */
	submitted?: readonly { name: string; value: string }[];
	/** The current screen's draft and validation survive separate tool calls. */
	entry?: {
		/** The worker cleared Search and remains on its manual screen until a successful submission. */
		cleared?: true;
		/** The search held is the menu's default search, which the list ran
		 *  as it opened, and no worker has searched since. */
		defaultSearch?: true;
		draft: readonly { name: string; value: string }[];
		errors: Readonly<Record<string, string>>;
	};
	/** Omitted observes the screen; an empty array presses Search with defaults. */
	answers?: readonly { name: string; value: string }[];
	/** Verify a result's complete submission instead of editing the screen. */
	readonly submittedForChoice?: boolean;
	/** The server verified these signed range answers for this worker. */
	readonly openedRanges?: ReadonlyMap<Uuid, Readonly<Record<string, string>>>;
}

/** A Web Apps address picker sends no answer of its own. Its pick or clear
 * can change hidden widgets, including after Clear reset the whole screen. */
function hiddenAddressAnswerKeys(
	inputs: readonly SearchInputDef[],
	drawn: readonly SearchInputDef[],
	submitted: ReadonlyMap<string, string>,
) {
	const pickers = drawn.filter((input) => input.kind === "address");
	const keys = new Set<string>();
	if (!pickers.length) return keys;
	for (const input of inputs) {
		if (input.kind === "address" || !input.addressReceiver) continue;
		if (input.kind !== "hidden" && !input.hidden) continue;
		const receiver = input.addressReceiver;
		const sources = searchAddressReceiverSources(receiver);
		if (!pickers.some(({ uuid }) => sources.includes(uuid))) continue;
		// A subscription with no component the picker publishes can only
		// remove the initial value. A retained value must match that default.
		if (
			!submitted.has(input.name) ||
			((receiver.kind === "address" || receiver.kind === "address-events") &&
				SEARCH_ADDRESS_PARTS.some((part) => receiver.parts.includes(part)))
		)
			keys.add(input.name);
		if (
			input.kind !== "hidden" &&
			input.allowBlank &&
			pickers.some(
				({ uuid, allowBlank }) =>
					allowBlank && searchAddressMatchesBlankPicker(receiver, inputs, uuid),
			)
		)
			keys.add(searchForBlankKey(input.name));
	}
	return keys;
}

/** Runs the authored Search screen in the same bounded worker as FormEngine.
 * The caller supplies answers, never an expression or a replacement condition.
 * A read of data the device lacks is the refusal of the surface Preview shows
 * it on (`surfacedDataRefusal.ts`): the Search action's condition stops the
 * case list that offers the action, and every other read here is the Search
 * screen's. */
export async function evaluateSearchSnapshot(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
) {
	try {
		return await searchSnapshot(doc, input, context);
	} catch (error) {
		throw surfacedRefusal(error, "search");
	}
}

async function searchSnapshot(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
) {
	const language = resolveAppLanguage(doc.localization, input.language);
	const menu = projectWorkerModule(doc, language, input.moduleUuid);
	const mod = workerListFor(menu, input.listPurpose);
	if (!mod) throw new FormEvaluationInputError("Menu not found.");
	const config = mod.caseListConfig;
	const inputs = config?.searchInputs ?? [];
	const fieldNames = new Set(inputs.map(({ name }) => name));
	const fromCaller = (answers: readonly { name: string; value: string }[]) =>
		new Map(
			answers.map(({ name, value }) => [
				readSearchAnswerKey(name, fieldNames),
				value,
			]),
		);
	const toCaller = (values: ReadonlyMap<string, string>) =>
		[...values].map(([key, value]) => ({
			name: writeSearchAnswerKey(key, fieldNames),
			value,
		}));
	const search = effectiveCaseSearchConfig(mod);
	const session = previewSessionValues(context.identity, context.device);
	const rules = previewPlatformRules(context.device.platform);
	const lookup = previewLookupData(context.lookup);
	const environment = {
		doc,
		moduleUuid: input.moduleUuid,
		promptObservations: input.promptObservations,
		lookup,
		caseDatabase: context.cases,
		earlierSearchAnswers: context.earlierSearchAnswers,
	};
	const expressions = moduleExpressionContexts(
		doc,
		input.moduleUuid,
		lookup.naming,
	);
	const slot = mod.caseListRegistrationForm;
	const rule = slot?.kind === "always" ? slot.showWhen : undefined;
	const formsReadSearch = moduleFormsReadSearch(mod);
	const actionCondition = formsReadSearch
		? undefined
		: search?.searchButtonDisplayCondition;
	const relevant =
		search !== undefined &&
		!moduleShowsFormsInMenuAbove(mod) &&
		(actionCondition === undefined ||
			readingSurfaceNow("list", () =>
				evaluatePreviewSearchPredicate(
					actionCondition,
					expressions({ slot: "search_button_display_condition" }),
					environment,
					inputs,
					session,
					new Map(),
				),
			));
	const workflow = moduleSearchWorkflow(mod);
	/* The Search screen opens as Preview opens it (`openSearchRunState`),
	 * making every read Core's query manager makes as it is built. A read of
	 * data the device lacks stops a menu that opens on its search or its
	 * results (the step is not `browse`); a list that opens first keeps its
	 * cases, holds no field and no search, and its Search pane is the
	 * refusal, so the worker's Search is refused as the device refuses it
	 * when the press builds the query screen (`CaseListScreen`'s
	 * `screenRefusal` and its refused pane). */
	const initialStep = caseListStep({
		workflow,
		formsReadSearch,
		searchRelevant: relevant,
		hasSubmitted: false,
		rules,
	});
	let answers = input.answers;
	if (input.completeForForm) {
		if (!relevant) answers = undefined;
		else if (initialStep !== "results") answers ??= [];
	}
	// App Test resumes this manager across tool calls. Its held answer can be
	// blank or a partial replacement, even when today's default cannot open.
	const continuation = input.entry?.draft ?? input.submitted;
	let heldRanges: Map<Uuid, Record<string, string>> | undefined;
	if (continuation) {
		const held = fromCaller(continuation);
		heldRanges = new Map();
		for (const field of inputs.filter(isRangeWithDefault)) {
			const answer: Record<string, string> = {};
			for (const part of RANGE_DRAFT_PARTS) {
				const key = searchDraftKey(field.name, part);
				const value = held.get(key);
				if (value !== undefined) answer[key] = value;
			}
			heldRanges.set(field.uuid, answer);
		}
	}
	const opened = readPreviewScreen(() => {
		const initial = openSearchRunState(
			input.moduleUuid,
			inputs,
			session,
			environment,
			heldRanges ?? input.openedRanges,
			relevant && (initialStep !== "results" || answers !== undefined)
				? rules.searchChoiceOrder
				: undefined,
		);
		if (!relevant || rules.searchRangeStartingValue !== "date-picker")
			return initial;
		const widgets = webSearchOpeningState(inputs, initial);
		// Automatic Results use the manager's defaults, including its address,
		// without attempting to display the manual date picker.
		if (initialStep === "results" && answers === undefined) return widgets;
		const shown = webSearchRangeDraft(inputs, widgets.draft);
		if (shown.unavailable)
			throw new PreviewDataRefusal({
				kind: "unreadable-starting-range",
				...shown.unavailable,
			});
		return { ...widgets, draft: shown.draft };
	});
	if (
		opened.kind === "refused" &&
		(initialStep !== "browse" || (relevant && answers !== undefined))
	)
		throw opened.refusal;

	const paneRefusal =
		opened.kind === "refused" && relevant ? opened.refusal.reason : undefined;
	let run =
		opened.kind === "read"
			? opened.value
			: buildSearchRunState(input.moduleUuid, [], session, environment);
	if (opened.kind === "read" && input.submitted !== undefined)
		run = restoreSearchRun(run, run, fromCaller(input.submitted));
	if (opened.kind === "read" && input.entry)
		run = changeSearchRunDraft(
			run,
			run,
			input.entry.cleared
				? run.widgetAnswers(fromCaller(input.entry.draft), true)
				: fromCaller(input.entry.draft),
			false,
		);
	const errors = new Map<string, string>(
		Object.entries(input.entry?.errors ?? {}),
	);
	if (answers !== undefined) {
		errors.clear();
		if (!relevant || !config)
			throw new FormEvaluationInputError(
				"Search is not available on this screen.",
			);
		const projected =
			rules.searchRangeStartingValue === "date-picker"
				? webSearchRangeDraft(inputs, run.draft)
				: { draft: run.draft };
		if (projected.unavailable)
			throw new PreviewDataRefusal({
				kind: "unreadable-starting-range",
				...projected.unavailable,
			});
		const submitted = input.submittedForChoice
			? fromCaller(answers)
			: undefined;
		const drawn = submitted ? drawnSearchInputs(inputs, rules) : inputs;
		const answerKeys = searchInputAnswerKeys(drawn, rules);
		// A completed Search has no edit order. Start with the screen's
		// generated answers and replace the editable values together before
		// refreshing dependent choices. A missing key means the worker cleared
		// that prompt. An empty starting node can still be present.
		// Web Apps' Clear resets every hidden widget together. A partially
		// omitted set still has to match the screen's generated answers.
		const undrawnKeys =
			submitted && rules.searchClear && undrawnSearchAnswerKeys(inputs, rules);
		if (submitted && undrawnKeys) {
			for (const key of hiddenAddressAnswerKeys(inputs, drawn, submitted)) {
				answerKeys.add(key);
				undrawnKeys.delete(key);
			}
		}
		const cleared =
			submitted &&
			undrawnKeys &&
			undrawnKeys.size > 0 &&
			// A blank generated answer can still carry the device reading
			// that produced it. Clear removes every reading along with the
			// values, including those for visible starting answers.
			![...submitted.keys()].some(isPromptObservation) &&
			![...undrawnKeys].some((key) => submitted.has(key));
		let values = cleared
			? run.widgetAnswers(new Map(), true)
			: run.widgetAnswers(projected.draft);
		const completed = submitted && new Map(values);
		if (submitted && completed) {
			for (const key of answerKeys) {
				const part = searchDraftPart(key);
				if (part?.part === "from" || part?.part === "to") {
					const start = searchDraftKey(part.name, "starting");
					if (submitted.has(start)) {
						// Only the server can supply an untouched starting range.
						answerKeys.delete(key);
						continue;
					}
					completed.delete(start);
					completed.delete(searchDraftKey(part.name, "opening"));
				}
				// An explicit blank stops a hidden widget reseeding its default.
				if (run.hiddenWidgetKeys?.has(key)) completed.set(key, "");
				else completed.delete(key);
			}
		}
		const refresh = (draft: typeof values) =>
			refreshSearchChoices(
				inputs,
				draft,
				session,
				environment,
				rules.searchChoiceOrder,
			).answers;
		const seen = new Set<string>();
		for (const { name: suppliedName, value } of answers) {
			const name = readSearchAnswerKey(suppliedName, fieldNames);
			// Generated values are compared with the full submission by the
			// caller. They can never replace the server's own values here.
			if (completed && !answerKeys.has(name)) continue;
			const blankRefusal = searchForBlankAnswerRefusal(
				inputs,
				rules,
				name,
				value,
			);
			if (blankRefusal !== undefined)
				throw new FormEvaluationInputError(blankRefusal);
			if (!completed) {
				const undrawn = undrawnSearchAnswerRefusal(inputs, rules, name);
				if (undrawn !== undefined) throw new FormEvaluationInputError(undrawn);
			}
			if (!answerKeys.has(name) || seen.has(name))
				throw new FormEvaluationInputError(
					`Search answer ${suppliedName} is unavailable or repeated.`,
				);
			seen.add(name);
			const changed = completed ?? new Map(values);
			const draft = searchDraftPart(name);
			const rangeEnd = draft?.part === "from" || draft?.part === "to";
			if (rangeEnd) {
				changed.delete(searchDraftKey(draft.name, "starting"));
				changed.delete(searchDraftKey(draft.name, "opening"));
			}
			// Android has already formatted the posted days in the worker's zone.
			const pickerDay =
				!completed && rangeEnd && rules.searchRangeChosenDay === "utc-midnight";
			if (value === "" && !completed) changed.delete(name);
			else
				changed.set(name, pickerDay ? androidSelectedRangeDay(value) : value);
			if (!completed) values = refresh(changed);
		}
		if (completed) values = refresh(completed);
		const runtime = new XPathRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		try {
			const found = await searchInputSubmissionErrorsOnDevice(
				rules,
				config,
				mod.caseType,
				values,
				session,
				environment,
				{
					language,
					evaluateOnDevice: async (xpath) => {
						const result = await runtime.request(
							{
								entryKey: `search:${input.moduleUuid}`,
								revision: 0,
								profile: "search",
								source: xpath.source,
								instances: searchScreenWorkerInstances(xpath),
								dayNumberEpoch: rules.dayNumberEpoch,
							},
							{ signal: AbortSignal.timeout(30_000) },
						);
						if (!result.ok)
							throw new FormEvaluationInputError(
								`The search check could not be evaluated (${result.error.code}).`,
							);
						return toBoolean(deserializeXPathWorkerValue(result.value));
					},
				},
			);
			for (const [key, value] of found) errors.set(key, value);
		} finally {
			runtime.dispose();
		}
		run = changeSearchRunDraft(run, run, values, errors.size === 0);
	}
	/* The case list's step decides what the worker sees, as on the running
	 * app: where it is Results with nothing submitted, the default search
	 * runs as the menu opens (skip to results). */
	const launchesDefaultSearch =
		input.entry?.cleared !== true &&
		!run.hasSubmitted &&
		answers === undefined &&
		initialStep === "results";
	if (launchesDefaultSearch)
		run = changeSearchRunDraft(run, run, run.defaults, true, true);
	/* The default search stands until the worker searches: a later step
	 * reads the same Results, which no prompt answer narrows. */
	const defaultSearch =
		launchesDefaultSearch ||
		(answers === undefined &&
			run.hasSubmitted &&
			input.entry?.defaultSearch === true);

	const listVisible =
		caseListStep({
			workflow,
			formsReadSearch,
			searchRelevant: relevant,
			hasSubmitted: run.hasSubmitted,
			rules,
		}) !== "search";
	const formActionRelevant =
		listVisible &&
		(rule?.kind !== "condition" ||
			readingSurfaceNow("list", () =>
				evaluatePreviewSearchPredicate(
					rule.condition,
					expressions({ slot: "case_list_action_condition" }),
					{
						...environment,
						sessionData: caseListStepSession(doc, input.moduleUuid, {
							menuSelections: context.session?.menuSelections ?? {},
							caseDatabase: context.cases,
							session,
						}).data,
					},
					[],
					session,
				),
			));
	const values = relevant
		? withHiddenValues(run.submitted, run.submittedHidden)
		: new Map<string, string>();
	const expressionValues = withSearchInputExpressionValues(inputs, values);
	const excludedOwners = workerListExcludedOwners(
		mod,
		input.listPurpose,
		(relevant && run.hasSubmitted) || input.registeredResult === true,
	);
	const excluded = (answers: ReadonlyMap<string, string>) =>
		excludedOwners === undefined
			? undefined
			: parseExcludedOwnerIds(
					evaluatePreviewSearchExpression(
						excludedOwners,
						expressions({ slot: "excluded_owner_ids" }),
						session,
						answers,
						inputs,
						lookup,
					),
				);
	/* The assigned-case exclusion is a rule of the Results read, which
	 * Preview evaluates as it reads Results (`caseDataBinding.ts::
	 * prepareRunningCaseRead`) and shows a refusal of as the list's. So a
	 * refusal here is held as data, and the records read throws it, named
	 * the list's, only where it reads Results
	 * (`serverSearchRead.ts::serverRecordsRead`): a menu on its Search
	 * screen reads no Results and refuses nothing for it. */
	const exclusion = readPreviewScreen(() => ({
		excludedOwnerIds: excluded(expressionValues),
		authoredExcludedOwnerIds: excluded(
			withSearchInputExpressionValues(inputs, new Map()),
		),
	}));
	// The journey's private continuation keeps the original answer keys. Its
	// public observation shows the same field text as the worker's screen.
	const display =
		rules.searchRangeStartingValue === "date-picker"
			? webSearchRangeDraft(inputs, run.draft)
			: undefined;
	const visible = new Map(display?.draft ?? run.draft);
	for (const key of visible.keys())
		if (isPromptObservation(key)) visible.delete(key);
	/* A field the platform does not draw shows nothing on the screen; the
	 * draft and the search still carry its starting value. */
	for (const key of undrawnSearchAnswerKeys(inputs, rules)) visible.delete(key);
	for (const field of inputs) {
		if (field.kind === "hidden" || field.type !== "date-range") continue;
		const starting = visible.get(searchDraftKey(field.name, "starting"));
		visible.delete(searchDraftKey(field.name, "starting"));
		visible.delete(searchDraftKey(field.name, "opening"));
		if (
			starting !== undefined &&
			!visible.has(searchDraftKey(field.name, "from"))
		)
			visible.set(
				field.name,
				display?.labels?.get(field.name) ??
					androidStartingRangeLabel(starting) ??
					starting,
			);
	}
	return {
		relevant,
		formActionRelevant,
		/** The Search pane's refusal on a list that opens first: the screen
		 *  refused data the worker's device lacks as it opened, so the list
		 *  holds no search and a Search press is refused. Plain data, so it
		 *  crosses the worker thread. */
		...(paneRefusal === undefined ? {} : { paneRefusal }),
		/** The module's search workflow; undefined with no effective search. */
		workflow,
		/** The menu's forms read the search (`moduleFormsReadSearch`). */
		formsReadSearch,
		hasSubmitted: run.hasSubmitted,
		displayedAnswers: toCaller(visible),
		draft: toCaller(run.draft),
		submitted: run.hasSubmitted
			? toCaller(withHiddenValues(run.submitted, run.submittedHidden))
			: undefined,
		errors: Object.fromEntries(errors),
		inputValues: values,
		/** The menu's default search ran as the list opened, which sends no
		 *  prompt's answer (`CaseSearchRequest.unsentPrompts`). */
		defaultSearch,
		expressionValues,
		excludedOwnerIds:
			exclusion.kind === "read" ? exclusion.value.excludedOwnerIds : undefined,
		authoredExcludedOwnerIds:
			exclusion.kind === "read"
				? exclusion.value.authoredExcludedOwnerIds
				: undefined,
		/** The exclusion's refusal of data the worker's device lacks, which
		 *  the Results read throws as the list's. Plain data, so it crosses
		 *  the worker thread. */
		exclusionRefusal:
			exclusion.kind === "refused" ? exclusion.refusal.reason : undefined,
	};
}
