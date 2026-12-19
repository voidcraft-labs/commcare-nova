import { freeze } from "immer";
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
import { type PreviewPlatformRules, previewPlatformRules } from "../platform";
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
import {
	type PreviewSearchSessionValues,
	previewSessionValues,
} from "./identity";
import { previewLookupData } from "./lookupEvaluation";
import { prepareOpeningSearchAnswers } from "./openingSearchAnswers";
import {
	type SearchInputValues,
	searchForBlankKey,
	searchInputInstanceValues,
} from "./runtimeBindings";
import {
	choiceEditHistory,
	managerAnswer,
	managerChoiceDependencies,
	restoreChoiceReadings,
} from "./searchChoiceReadings";
import {
	evaluateSearchCsqlRuntime,
	type SearchCsqlDeviceEvaluator,
	type SearchCsqlRuntimeWire,
} from "./searchCsqlRuntime";
import {
	isChoiceReading,
	RANGE_DRAFT_PARTS,
	readSearchAnswerKey,
	searchDraftKey,
	searchDraftPart,
	writeSearchAnswerKey,
} from "./searchDraftKeys";
import {
	evaluatePreviewSearchExpression,
	evaluatePreviewSearchPredicate,
	type PreviewSearchEnvironment,
	parseExcludedOwnerIds,
	resolveSearchInputChoices,
	type SearchScreenXPath,
	searchScreenInstances,
	searchScreenWorkerInstances,
} from "./searchExpressionEvaluation";
import {
	manualSearchSubmission,
	searchInputSubmissionErrorsOnDevice,
} from "./searchInputValidation";
import { isPromptObservation } from "./searchPromptObservations";
import {
	androidSelectedRangeDay,
	androidStartingRangeLabel,
	webSearchRangeDraft,
} from "./searchRangeAnswer";
import { isRangeWithDefault, needsRangeOpening } from "./searchRangeOpening";
import {
	buildSearchRunState,
	changeSearchRunDraft,
	drawnSearchInputs,
	initializeSearchRunState,
	openSearchRunState,
	refreshChoiceAnswers,
	refreshSearchChoices,
	restoreSearchRun,
	searchDraftActive,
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
	readonly viewerTimeZone?: string;
	readonly promptObservations?: "capture" | ReadonlyMap<string, string>;
	/** Complete the preceding Search when a form reads its Results. */
	completeForForm?: boolean;
	/** Rebuild a query from a registration or link with no posted widgets. */
	readonly replayQuery?: boolean;
	readonly listPurpose?: WorkerListPurpose;
	/** A registration return runs a remote query keyed to the new case. */
	readonly registeredResult?: boolean;
	/** The records read needs the device's query if this Search succeeds. */
	readonly prepareRequest?: boolean;
	language?: LanguageTag;
	moduleUuid: Uuid;
	/** The list step that supplies the request, including a form's own
	 * selection path when it differs from the menu's. */
	readonly sessionData?: Readonly<Record<string, string>>;
	/** A previous completed search, including its system-generated values. */
	submitted?: readonly { name: string; value: string }[];
	/** Search again opens the manual screen even on a skip-to-results menu. */
	readonly searchReopened?: boolean;
	/** Results without a pane can offer Clear only through Search again. */
	readonly checkSearchAgain?: boolean;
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
 * it on (`surfacedDataRefusal.ts`): the Search action's condition and the
 * Results request belong to the list, the prompts to the Search screen. */
export async function evaluateSearchSnapshot(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
) {
	try {
		return await withSearchWorker(
			input.moduleUuid,
			context.device,
			(check, evaluate) => searchSnapshot(doc, input, context, check, evaluate),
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

/** A form that reads only the answers still opens Core's query manager.
 * Finish its checks, then apply validated Android edits to that very
 * manager, without posting Web Apps widgets or fetching Results. */
export async function evaluateFormSearchDefaultsSnapshot(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
) {
	const { moduleUuid } = input;
	const { session, environment } = searchEnvironment(doc, input, context);
	const inputs = doc.modules[moduleUuid]?.caseListConfig?.searchInputs ?? [];
	const opened = openSearchRunState(moduleUuid, inputs, session, environment);
	if (opened.checkOpening)
		await withSearchWorker(moduleUuid, context.device, opened.checkOpening);
	const rules = previewPlatformRules(context.device.platform);
	let answers = opened.defaults;
	if (rules.searchAnswerSource === "manager" && input.answers?.length) {
		const edits = new Map(
			input.answers.map(({ name, value }) => [name, value]),
		);
		answers = managerEdits(inputs, answers, edits, rules, session, environment);
	}
	return { answers, hidden: opened.resolveHidden() };
}

/** A picker replaces the manager's saved range. A completed Search already
 * holds the worker's two formatted days and keeps any explicit blank. */
function writeSearchAnswer(
	draft: Map<string, string>,
	name: string,
	value: string,
	rules: PreviewPlatformRules,
	completed: boolean,
) {
	const part = searchDraftPart(name);
	const endpoint = part?.part === "from" || part?.part === "to";
	if (endpoint) {
		draft.delete(searchDraftKey(part.name, "starting"));
		draft.delete(searchDraftKey(part.name, "opening"));
	}
	const pickerDay =
		!completed && endpoint && rules.searchRangeChosenDay === "utc-midnight";
	if (value === "" && !completed) draft.delete(name);
	else draft.set(name, pickerDay ? androidSelectedRangeDay(value) : value);
	return part;
}

/** Core refreshes in screen order. Newly affected prompts before or at
 * the current one must wait for its next pass. A min-heap keeps a wide
 * set of dependants ordered without sorting it again after each loss. */
function choiceRefreshQueue(inputs: readonly SearchInputDef[]) {
	const queued = new Uint8Array(inputs.length);
	const heap: number[] = [];
	const deferred: number[] = [];
	let current = -1;

	function push(index: number) {
		let slot = heap.length;
		while (slot > 0) {
			const parent = Math.floor((slot - 1) / 2);
			if (heap[parent] < index) break;
			heap[slot] = heap[parent];
			slot = parent;
		}
		heap[slot] = index;
	}

	function pop() {
		const first = heap[0];
		const last = heap.pop();
		if (last !== undefined && heap.length > 0) {
			let slot = 0;
			while (2 * slot + 1 < heap.length) {
				let child = 2 * slot + 1;
				if (child + 1 < heap.length && heap[child + 1] < heap[child]) child++;
				if (last < heap[child]) break;
				heap[slot] = heap[child];
				slot = child;
			}
			heap[slot] = last;
		}
		return first;
	}

	return {
		add(index: number) {
			if (queued[index]) return;
			queued[index] = 1;
			if (index <= current) deferred.push(index);
			else push(index);
		},
		*prompts() {
			for (const index of deferred) push(index);
			deferred.length = 0;
			while (heap.length) {
				current = pop();
				queued[current] = 0;
				yield [current, inputs[current]] as const;
			}
			current = -1;
		},
	};
}

/** QueryRequestUiController writes text before comparing the old answer
 * with the new one. Its date picker also writes directly. Only a changed
 * spinner or checkbox calls refreshItemSetChoices. A later choice edit can
 * discard a selection made earlier, so apply edits in the supplied order. */
function managerEdits(
	inputs: readonly SearchInputDef[],
	initial: SearchInputValues,
	edits: ReadonlyMap<string, string>,
	rules: PreviewPlatformRules,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	// Only Results can be submitted for selection or resumed. An answer-only
	// form has no subsequent picker state to carry.
	resumed?: boolean,
) {
	const dependencies = managerChoiceDependencies(inputs);
	const { controls, readers, collections, sources } = dependencies;
	const capture =
		resumed === undefined
			? undefined
			: choiceEditHistory(dependencies, initial);
	const instancesFor = searchScreenInstances(session, environment);
	const ranges = new Map(
		inputs
			.filter((input) => input.kind !== "hidden" && input.type === "date-range")
			.map((input) => [input.name, input]),
	);
	const draft = new Map(initial);
	const projection = { searchAnswerSource: rules.searchAnswerSource };
	const empty = new Map<string, string>();
	let all: SearchInputValues | undefined;
	let visible: Map<string, string> | undefined;
	// A resumed draft can include prior text edits that have yet to cause
	// a refresh. Wait for a changed spinner or checkbox before checking.
	const pending = choiceRefreshQueue(inputs);
	if (resumed) {
		for (const index of sources.keys()) pending.add(index);
	}

	function changed(name: string) {
		all = undefined;
		for (const reader of readers.get(name) ?? []) pending.add(reader);
		for (const reader of collections) pending.add(reader);
		if (!visible) return;
		let answer = draft.get(name);
		const range = ranges.get(name);
		if (range) answer = managerAnswer(range, draft);
		if (answer === undefined) visible.delete(name);
		else visible.set(name, answer);
	}

	// A whole-collection read needs every field in device order. A named
	// read needs only its referenced answers, even across a long cascade.
	function answersFor(index: number) {
		if (collections.has(index)) {
			all ??= searchInputInstanceValues(inputs, draft, projection);
			return all;
		}
		const keys = sources.get(index);
		if (!keys) return empty;
		visible ??= new Map(searchInputInstanceValues(inputs, draft, projection));
		const selected = new Map<string, string>();
		for (const key of keys) {
			const value = visible.get(key);
			if (value !== undefined) selected.set(key, value);
		}
		// A named input's scalar expansion distinguishes a missing field
		// among other answers from a completely empty manager.
		if (!selected.size) {
			const other = visible.entries().next();
			if (!other.done) selected.set(...other.value);
		}
		return selected;
	}

	// Android's picker writes one answer. Apply both days at the first
	// endpoint so a spinner between them can never see half the edit.
	const paired = new Set<string>();
	for (const [name, value] of edits) {
		if (paired.has(name)) continue;
		const choice = controls.get(name);
		if (choice !== undefined && (draft.get(name) ?? "") === value) continue;
		capture?.(draft, draft, name);
		const part = writeSearchAnswer(draft, name, value, rules, false);
		if (part?.part === "from" || part?.part === "to") {
			const other = searchDraftKey(
				part.name,
				part.part === "from" ? "to" : "from",
			);
			const day = edits.get(other);
			if (day !== undefined) {
				writeSearchAnswer(draft, other, day, rules, false);
				paired.add(other);
			}
		}
		changed(part?.name ?? name);
		if (choice === undefined) continue;
		pending.add(choice);
		refreshChoiceAnswers(inputs.length, rules.searchChoiceOrder, {
			prompts: pending.prompts,
			read: (key) => draft.get(key),
			keep(key, kept) {
				if (kept === undefined) draft.delete(key);
				else draft.set(key, kept);
				changed(key);
			},
			rows(input, index) {
				return resolveSearchInputChoices(
					input,
					session,
					environment,
					answersFor(index),
					instancesFor,
				);
			},
		});
	}
	return draft;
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
		promptObservations: input.promptObservations,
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
		check: (xpath: SearchScreenXPath) => Promise<boolean>,
		evaluate: SearchCsqlDeviceEvaluator,
	) => Promise<T>,
) {
	let runtime: XPathRuntime | undefined;
	const evaluate: SearchCsqlDeviceEvaluator = async (xpath) => {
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
		return deserializeXPathWorkerValue(result.value);
	};
	try {
		// Prompt checks need a truth value. A query can also send text,
		// a number or a date computed by that same Pattern engine.
		return await read(
			async (xpath) => toBoolean(await evaluate(xpath)),
			evaluate,
		);
	} finally {
		runtime?.dispose();
	}
}

async function searchSnapshot(
	doc: BlueprintDoc,
	input: SearchEvaluationInput,
	context: FormEvaluationContext,
	evaluateOnDevice: (xpath: SearchScreenXPath) => Promise<boolean>,
	evaluateValue: SearchCsqlDeviceEvaluator,
) {
	const language = resolveAppLanguage(doc.localization, input.language);
	const menu = projectWorkerModule(doc, language, input.moduleUuid);
	const mod = workerListFor(menu, input.listPurpose);
	if (!mod) throw new FormEvaluationInputError("Menu not found.");
	const config = mod.caseListConfig;
	// The worker owns this localized projection. Opening and submitting
	// the same screen can share its prompt checks.
	if (config) freeze(config, true);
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
	// Clear and a rejected press keep a manual Search open. Merely
	// observing a list does not. Sync can make the Search action relevant
	// for the first time and launch a skip-to-results menu's default query.
	const errors = new Map<string, string>(
		relevant && input.entry ? Object.entries(input.entry.errors) : [],
	);
	const searchReopened =
		input.searchReopened === true ||
		input.entry?.cleared === true ||
		(input.submitted === undefined && errors.size > 0);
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
		searchReopened,
		hasSubmitted: false,
		rules,
	});
	let answers = input.answers;
	if (input.completeForForm) {
		if (!relevant) answers = undefined;
		else if (initialStep !== "results") answers ??= [];
	}
	// Formplayer's answerQueryPrompts leaves the manager untouched if a
	// frame replay supplies no query dictionary. A Search-first
	// menu still checks the manager's answers before running the query.
	const replayFromStart =
		input.replayQuery === true &&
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
	const continuation = relevant
		? (input.entry?.draft ?? input.submitted)
		: undefined;
	const held = continuation && fromCaller(continuation);
	let heldRanges: Map<Uuid, Record<string, string>> | undefined;
	if (held) {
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
	// With no widget post, the submission check below is the manager's
	// only validation. Default Search still opens and ignores field errors.
	const startRun: typeof openSearchRunState = replayFromStart
		? initializeSearchRunState
		: openSearchRunState;
	const openScreen = async (mode: "current" | "searchAgain") => {
		const fresh = mode === "searchAgain";
		const showWidgets = fresh || opensWidgets;
		// A resumed screen replays the device readings behind its defaults.
		// Search again has neither that clock nor the previous range widgets.
		const resume =
			!fresh &&
			held &&
			input.promptObservations === "capture" &&
			!input.entry?.cleared;
		let opened = readPreviewScreen(() =>
			startRun(
				input.moduleUuid,
				inputs,
				session,
				resume ? { ...environment, promptObservations: held } : environment,
				fresh ? undefined : (heldRanges ?? input.openedRanges),
				showWidgets ? rules.searchChoiceOrder : undefined,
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
			relevant &&
			!replayFromStart &&
			rules.searchRangeStartingValue === "date-picker"
		) {
			const widgets = webSearchOpeningState(inputs, opened.value);
			opened = readPreviewScreen(() => {
				// Automatic Results use the manager's defaults, including its
				// address, without displaying the manual date picker.
				if (!showWidgets) return widgets;
				const shown = webSearchRangeDraft(inputs, widgets.draft);
				if (shown.unavailable)
					throw new PreviewDataRefusal({
						kind: "unreadable-starting-range",
						...shown.unavailable,
					});
				return { ...widgets, draft: shown.draft };
			});
		}
		return opened;
	};
	const opened = await openScreen("current");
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
	if (relevant && opened.kind === "read" && input.submitted !== undefined)
		run = restoreSearchRun(run, run, fromCaller(input.submitted));
	if (opened.kind === "read" && input.entry && held)
		run = withSearchRunDraft(
			run,
			input.entry.cleared ? run.widgetAnswers(held, true) : held,
			input.entry.responseReplaced === true || input.entry.cleared === true,
		);
	if (paneRefusal !== undefined) errors.clear();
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
		const submitted =
			input.submittedForChoice && answers ? fromCaller(answers) : undefined;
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
		let values = initialized
			? withHiddenValues(initialized.submitted, initialized.submittedHidden)
			: cleared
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
		const editManager = !completed && rules.searchAnswerSource === "manager";
		const undrawn = completed
			? undefined
			: undrawnSearchAnswerKeys(inputs, rules);
		const checked = new Map<string, string>();
		for (const { name: suppliedName, value } of answers ?? []) {
			const name = readSearchAnswerKey(suppliedName, fieldNames);
			// Generated values are compared with the full submission by the
			// caller. They can never replace the server's own values here.
			if (completed && !answerKeys.has(name)) continue;
			if (
				searchDraftPart(name)?.part === "blank" &&
				(!rules.searchForBlank || value !== "true")
			) {
				const refusal = searchForBlankAnswerRefusal(inputs, rules, name, value);
				if (refusal !== undefined) throw new FormEvaluationInputError(refusal);
			}
			if (undrawn?.has(name)) {
				const refusal = undrawnSearchAnswerRefusal(inputs, rules, name);
				if (refusal !== undefined) throw new FormEvaluationInputError(refusal);
			}
			if (!answerKeys.has(name) || checked.has(name))
				throw new FormEvaluationInputError(
					`Search answer ${suppliedName} is unavailable or repeated.`,
				);
			checked.set(name, value);
			if (editManager) continue;
			const changed = completed ?? new Map(values);
			writeSearchAnswer(changed, name, value, rules, completed !== undefined);
			if (!completed) values = refresh(changed);
		}
		if (editManager && checked.size > 0)
			values = managerEdits(
				inputs,
				values,
				checked,
				rules,
				session,
				environment,
				input.entry !== undefined || input.submitted !== undefined,
			);
		if (completed && submitted) {
			if (rules.searchAnswerSource === "manager")
				restoreChoiceReadings(inputs, submitted, run.defaults, completed);
			values = refresh(completed);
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
					// Clearing the last prompt can produce an empty submission.
					// The claim rechecks only the values that reached Results.
					openingAnswers:
						!completed && answers?.length === 0
							? untouchedSearchAnswers(run)
							: undefined,
					choicesRefreshed: completed !== undefined || checked.size > 0,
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
		!run.hasSubmitted && answers === undefined && initialStep === "results";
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
			searchReopened,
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
	// Reuse the manager before draft restoration unless its held readings
	// can change which choices survive opening. A refusal on Search again
	// hides that Clear action without refusing the submitted Results.
	const fresh =
		input.checkSearchAgain &&
		run.hasSubmitted &&
		errors.size === 0 &&
		(continuation?.some(({ name }) => isPromptObservation(name)) ||
			inputs.some(
				(field) =>
					isRangeWithDefault(field) &&
					!field.startingValueInactive &&
					needsRangeOpening(field),
			))
			? await openScreen("searchAgain")
			: undefined;
	const opening =
		!fresh &&
		rules.searchClear &&
		opened.kind === "read" &&
		!display?.unavailable
			? untouchedSearchAnswers(opened.value)
			: undefined;
	const visible = new Map(display?.draft ?? run.draft);
	for (const key of visible.keys())
		if (isPromptObservation(key) || isChoiceReading(key)) visible.delete(key);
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
	// An invalid edit can retain an earlier submission. Only build a current
	// request, with the same answers and datums the prompt checks saw.
	const searchConfig = doc.modules[input.moduleUuid]?.caseListConfig;
	let requestValues: SearchCsqlRuntimeWire | undefined;
	if (
		input.prepareRequest &&
		relevant &&
		run.hasSubmitted &&
		errors.size === 0 &&
		searchConfig !== undefined
	) {
		try {
			requestValues = await evaluateSearchCsqlRuntime(
				{
					doc,
					moduleUuid: input.moduleUuid,
					caseListConfig: searchConfig,
					answers: values,
					earlierSearchAnswers: environment.earlierSearchAnswers,
					openingSearch,
					viewerTimeZone: input.viewerTimeZone,
					session,
					sessionData: environment.sessionData,
					caseDatabase: context.cases,
					lookup,
				},
				evaluateValue,
			);
		} catch (error) {
			throw surfacedRefusal(error, "list");
		}
	}
	const draft = toCaller(run.draft);
	// Before the first widget post the draft has no hidden answers.
	// An automatic Search also replaces the opening response, but the
	// worker can still edit these widgets beside Results. Keep just the
	// readings that produced their defaults, never the initial values.
	if (
		input.promptObservations === "capture" &&
		(!run.responseReplaced || defaultSearch) &&
		run.hiddenWidgetKeys?.size
	) {
		const hidden = defaultSearch
			? run.submittedHidden
			: run.resolveHidden(true);
		for (const [name, value] of hidden)
			if (isPromptObservation(name) && !run.draft.has(name))
				draft.push({ name, value });
	}
	return {
		requestValues,
		relevant,
		formActionRelevant,
		/** The Search pane's refusal on a list that opens first: the screen
		 *  refused data the worker's device lacks as it opened, so the list
		 *  holds no search and a Search press is refused. Plain data, so it
		 *  crosses the worker thread. */
		...(paneRefusal === undefined ? {} : { paneRefusal }),
		/** The module's search workflow; undefined with no effective search. */
		workflow,
		searchReopened,
		/** The menu's forms read the search (`moduleFormsReadSearch`). */
		formsReadSearch,
		hasSubmitted: run.hasSubmitted,
		// A hidden starting answer can be active before its first widget
		// post. Neither the displayed answers nor the saved draft includes it.
		draftActive: searchDraftActive(run),
		openingActive: fresh
			? fresh.kind === "read" && searchDraftActive(fresh.value)
			: opening !== undefined &&
				inputs.some(
					(field) =>
						opening.has(field.name) ||
						(isRangeWithDefault(field) && !field.startingValueInactive),
				),
		displayedAnswers: toCaller(visible),
		draft,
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
