import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import {
	type BlueprintDoc,
	effectiveCaseSearchConfig,
	moduleFormsReadSearch,
	moduleSearchWorkflow,
	moduleShowsFormsInMenuAbove,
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
import {
	PreviewDataRefusal,
	previewDataRefusalOf,
	readPreviewScreen,
	workerFailureError,
} from "./dataRefusal";
import { caseListStepSession } from "./entrySessionData";
import type { FormEvaluationContext } from "./formEvaluationTypes";
import { FormEvaluationInputError } from "./formEvaluationTypes";
import { previewSessionValues } from "./identity";
import { previewLookupData } from "./lookupEvaluation";
import { prepareOpeningSearchAnswers } from "./openingSearchAnswers";
import { searchInputInstanceValues } from "./runtimeBindings";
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
	type SearchScreenXPath,
	searchScreenWorkerInstances,
} from "./searchExpressionEvaluation";
import {
	manualSearchSubmission,
	searchInputSubmissionErrorsOnDevice,
} from "./searchInputValidation";
import {
	androidSelectedRangeDay,
	androidStartingRangeLabel,
	webSearchRangeDraft,
} from "./searchRangeAnswer";
import { isRangeWithDefault } from "./searchRangeOpening";
import {
	buildSearchRunState,
	changeSearchRunDraft,
	openSearchRunState,
	refreshSearchChoices,
	restoreSearchRun,
	searchForBlankAnswerRefusal,
	searchInputAnswerKeys,
	undrawnSearchAnswerKeys,
	undrawnSearchAnswerRefusal,
	untouchedSearchAnswers,
	webSearchOpeningState,
	withHiddenValues,
	withSearchRunDraft,
} from "./searchRunState";
import { readingSurfaceNow, surfacedRefusal } from "./surfacedDataRefusal";

export interface SearchEvaluationInput {
	/** Complete the preceding Search when a form reads its Results. */
	completeForForm?: boolean;
	/** A fresh query after registration, with no posted widget values. */
	readonly registrationReturn?: true;
	readonly listPurpose?: WorkerListPurpose;
	/** A registration return runs a remote query keyed to the new case. */
	readonly registeredResult?: boolean;
	language?: LanguageTag;
	moduleUuid: Uuid;
	/** The list step that supplies the request, including a form's own
	 * selection path when it differs from the menu's. */
	readonly sessionData?: Readonly<Record<string, string>>;
	/** A previous completed search, including its system-generated values. */
	submitted?: readonly { name: string; value: string }[];
	/** The current screen's draft and validation survive separate tool calls. */
	entry?: {
		/** A field edit or a posted validation replaced the opening response,
		 * even if the resulting widget values equal their starting values. */
		responseReplaced?: true;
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
		return await withSearchWorker(
			input.moduleUuid,
			context.device,
			(evaluate) => searchSnapshot(doc, input, context, evaluate),
		);
	} catch (error) {
		throw surfacedRefusal(error, "search");
	}
}

/** A linked form can build its own query manager without showing Search.
 * Run its pending checks before the opening records any starting answers. */
export async function evaluateOpeningSearchSnapshot(
	args: Parameters<typeof prepareOpeningSearchAnswers>[0],
) {
	const opening = prepareOpeningSearchAnswers(args);
	if (opening?.checkOpening)
		await withSearchWorker(
			args.startingFor ?? args.module,
			args.device,
			opening.checkOpening,
		);
	return opening?.value;
}

/** A form check that reads answers alone needs the raw prompts, including
 * range endpoints, before it applies supplied answers and builds the instance.
 * Finish the manager's checks without posting widgets or fetching Results. */
export async function evaluateFormSearchDefaultsSnapshot(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
) {
	const { moduleUuid } = input;
	const { session, environment } = searchEnvironment(doc, input, context);
	const opened = openSearchRunState(
		moduleUuid,
		doc.modules[moduleUuid]?.caseListConfig?.searchInputs ?? [],
		session,
		environment,
	);
	if (opened.checkOpening)
		await withSearchWorker(moduleUuid, context.device, opened.checkOpening);
	return { defaults: opened.defaults, hidden: opened.resolveHidden() };
}

function searchEnvironment(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
) {
	const session = previewSessionValues(context.identity, context.device);
	const lookup = previewLookupData(context.lookup);
	const environment = {
		doc,
		moduleUuid: input.moduleUuid,
		sessionData:
			input.sessionData ??
			caseListStepSession(doc, input.moduleUuid, {
				menuSelections: context.session?.menuSelections ?? {},
				caseDatabase: context.cases,
				session,
			}).data,
		lookup,
		caseDatabase: context.cases,
		earlierSearchAnswers: context.earlierSearchAnswers,
	};
	return { session, environment };
}

async function withSearchWorker<T>(
	moduleUuid: Uuid,
	device: FormEvaluationContext["device"],
	read: (
		evaluate: (xpath: SearchScreenXPath) => Promise<boolean>,
	) => Promise<T>,
) {
	let runtime: XPathRuntime | undefined;
	const evaluateOnDevice = async (xpath: SearchScreenXPath) => {
		runtime ??= new XPathRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const result = await runtime.request(
			{
				entryKey: `search:${moduleUuid}`,
				revision: 0,
				profile: "search",
				source: xpath.source,
				instances: searchScreenWorkerInstances(xpath),
				dayNumberEpoch: previewPlatformRules(device.platform).dayNumberEpoch,
			},
			{ signal: AbortSignal.timeout(30_000) },
		);
		if (!result.ok) {
			if (result.refusal !== undefined) throw workerFailureError(result);
			throw new FormEvaluationInputError(
				`The search check could not be evaluated (${result.error.code}).`,
			);
		}
		return toBoolean(deserializeXPathWorkerValue(result.value));
	};
	try {
		return await read(evaluateOnDevice);
	} finally {
		runtime?.dispose();
	}
}

async function searchSnapshot(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
	evaluateOnDevice: (xpath: SearchScreenXPath) => Promise<boolean>,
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
	const rules = previewPlatformRules(context.device.platform);
	const { session, environment } = searchEnvironment(doc, input, context);
	const { lookup } = environment;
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
	// Formplayer's answerQueryPrompts leaves the manager untouched if a
	// registration replay supplies no query dictionary. A Search-first
	// menu still checks the manager's answers before running the query.
	const replayFromStart =
		input.registrationReturn === true &&
		rules.formSearchRerun &&
		relevant &&
		answers === undefined &&
		initialStep !== "results";
	const opensWidgets =
		relevant &&
		!replayFromStart &&
		(initialStep !== "results" || answers !== undefined);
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
	let opened = readPreviewScreen(() =>
		openSearchRunState(
			input.moduleUuid,
			inputs,
			session,
			environment,
			heldRanges,
			opensWidgets ? rules.searchChoiceOrder : undefined,
			mod,
		),
	);
	if (opened.kind === "read" && opened.value.checkOpening) {
		try {
			await opened.value.checkOpening(evaluateOnDevice);
		} catch (error) {
			const refusal = previewDataRefusalOf(error);
			if (!refusal) throw error;
			opened = { kind: "refused", refusal };
		}
	}
	if (
		opened.kind === "read" &&
		opensWidgets &&
		rules.searchRangeStartingValue === "date-picker"
	) {
		const widgets = webSearchOpeningState(inputs, opened.value);
		opened = readPreviewScreen(() => {
			const shown = webSearchRangeDraft(inputs, widgets.draft);
			if (shown.unavailable)
				throw new PreviewDataRefusal({
					kind: "unreadable-starting-range",
					...shown.unavailable,
				});
			return { ...widgets, draft: shown.draft };
		});
	}
	if (
		opened.kind === "refused" &&
		(initialStep !== "browse" ||
			replayFromStart ||
			(relevant && answers !== undefined))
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
		run = withSearchRunDraft(
			run,
			input.entry.cleared
				? run.widgetAnswers(fromCaller(input.entry.draft), true)
				: fromCaller(input.entry.draft),
			input.entry.responseReplaced === true || input.entry.cleared === true,
		);
	const errors = new Map<string, string>(
		Object.entries(input.entry?.errors ?? {}),
	);
	if (answers !== undefined || replayFromStart) {
		errors.clear();
		if (!relevant || !config)
			throw new FormEvaluationInputError(
				"Search is not available on this screen.",
			);
		const initialized = replayFromStart
			? changeSearchRunDraft(run, run, run.defaults, true, true)
			: undefined;
		const projected =
			!initialized && rules.searchRangeStartingValue === "date-picker"
				? webSearchRangeDraft(inputs, run.draft)
				: { draft: run.draft };
		if (projected.unavailable)
			throw new PreviewDataRefusal({
				kind: "unreadable-starting-range",
				...projected.unavailable,
			});
		let values = initialized
			? withHiddenValues(initialized.submitted, initialized.submittedHidden)
			: run.widgetAnswers(projected.draft);
		const answerKeys = searchInputAnswerKeys(inputs, rules);
		const seen = new Set<string>();
		for (const { name: suppliedName, value } of answers ?? []) {
			const name = readSearchAnswerKey(suppliedName, fieldNames);
			const blankRefusal = searchForBlankAnswerRefusal(
				inputs,
				rules,
				name,
				value,
			);
			if (blankRefusal !== undefined)
				throw new FormEvaluationInputError(blankRefusal);
			const undrawn = undrawnSearchAnswerRefusal(inputs, rules, name);
			if (undrawn !== undefined) throw new FormEvaluationInputError(undrawn);
			if (!answerKeys.has(name) || seen.has(name))
				throw new FormEvaluationInputError(
					`Search answer ${suppliedName} is unavailable or repeated.`,
				);
			seen.add(name);
			const changed = new Map(values);
			const draft = searchDraftPart(name);
			const rangeEnd = draft?.part === "from" || draft?.part === "to";
			if (rangeEnd) {
				changed.delete(searchDraftKey(draft.name, "starting"));
				changed.delete(searchDraftKey(draft.name, "opening"));
			}
			if (value === "") changed.delete(name);
			else
				changed.set(
					name,
					rangeEnd && rules.searchRangeChosenDay === "utc-midnight"
						? androidSelectedRangeDay(value)
						: value,
				);
			values = refreshSearchChoices(
				inputs,
				changed,
				session,
				environment,
				rules.searchChoiceOrder,
			).answers;
		}
		if (initialized) {
			const found = await searchInputSubmissionErrorsOnDevice(
				rules,
				config,
				mod.caseType,
				values,
				session,
				{ ...environment, openingSearch: true },
				{ language, evaluateOnDevice },
			);
			for (const [key, value] of found) errors.set(key, value);
			if (errors.size === 0) run = initialized;
		} else {
			const found = await manualSearchSubmission(
				rules,
				config,
				mod.caseType,
				values,
				session,
				environment,
				{
					language,
					openingAnswers:
						answers?.length === 0 ? untouchedSearchAnswers(run) : undefined,
					evaluateOnDevice,
				},
			);
			for (const [key, value] of found.errors) errors.set(key, value);
			if (!found.openingBlocked)
				run = changeSearchRunDraft(run, run, found.values, errors.size === 0);
		}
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
	const openingSearch = defaultSearch || replayFromStart;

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
					environment,
					[],
					session,
				),
			));
	const values = relevant
		? withHiddenValues(run.submitted, run.submittedHidden)
		: new Map<string, string>();
	const expressionValues = searchInputInstanceValues(inputs, values, {
		opening: openingSearch,
		searchAnswerSource: rules.searchAnswerSource,
	});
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
						undefined,
						{ doc, ...(openingSearch && { openingSearch: true as const }) },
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
		excludedOwnerIds: excluded(values),
		authoredExcludedOwnerIds: excluded(new Map()),
	}));
	// The journey's private continuation keeps the original answer keys. Its
	// public observation shows the same field text as the worker's screen.
	const display =
		rules.searchRangeStartingValue === "date-picker"
			? webSearchRangeDraft(inputs, run.draft)
			: undefined;
	const visible = new Map(display?.draft ?? run.draft);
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
		responseReplaced: run.responseReplaced,
		submitted: run.hasSubmitted
			? toCaller(withHiddenValues(run.submitted, run.submittedHidden))
			: undefined,
		errors: Object.fromEntries(errors),
		inputValues: values,
		/** The menu's default search ran as the list opened, which sends no
		 *  prompt's answer (`CaseSearchRequest.unsentPrompts`). */
		defaultSearch,
		/** No widget values were posted, including a Search-first replay. */
		openingSearch,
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
