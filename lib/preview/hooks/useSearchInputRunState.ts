"use client";

import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type Module,
	ownRecordValue,
	SEARCH_ADDRESS_PARTS,
	type SearchInputDef,
	searchAddressReceiverSources,
	searchChoiceExpressions,
	searchInputScreenExpressions,
	searchPromptStartingExpression,
	type Uuid,
} from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { PLATFORMS } from "@/lib/domain/platforms";
import { searchConditionOf } from "@/lib/domain/searchConditions";
import { PreviewDataRefusal, readPreviewScreen } from "../engine/dataRefusal";
import {
	awaitsPreviewIdentity,
	type PreviewSearchSessionValues,
} from "../engine/identity";
import type { SearchInputValues } from "../engine/runtimeBindings";
import { pendingSearchPromptData } from "../engine/searchCsqlRuntime";
import type { PreviewSearchEnvironment } from "../engine/searchExpressionEvaluation";
import type { SearchInputConstraintDeviceOptions } from "../engine/searchInputConstraints";
import {
	buildSearchRunState,
	changeSearchRunDraft,
	clearSearchRun,
	drawnSearchInputs,
	hasNonEmptyValue,
	openSearchRunState,
	reconcileSearchRunState,
	recordSearchPostErrors,
	restoreSearchRun,
	type SearchRunState,
	searchDraftActive,
	searchScreenOpeningCovered,
	untouchedSearchAnswers,
	webSearchOpeningState,
	withHiddenValues,
} from "../engine/searchRunState";
import {
	effectivePreviewPlatform,
	type PreviewPlatformRules,
	previewPlatformRules,
} from "../platform";

import { useSearchOpeningCheck } from "./useSearchOpeningCheck";
import {
	type SearchRangeTarget,
	useSearchRangeOpening,
} from "./useSearchRangeOpening";
export interface SearchInputRunState {
	readonly scopeKey: string;
	readonly defaults: SearchInputValues;
	readonly openingAnswers?: SearchInputValues;
	readonly hasPostedErrors: boolean;
	readonly recordPostErrors: (
		rejected: SearchInputValues | undefined,
		alreadyPublished?: boolean,
	) => void;
	readonly openingMessage?: string;
	readonly retryOpening?: () => void;
	/** The starting values cannot open, and trying again finds the same
	 *  (a time zone the server cannot read): `openingMessage` says why. */
	readonly openingStopped?: boolean;
	readonly draft: SearchInputValues;
	/** Every value the last Search carried: the worker's answers plus the
	 *  hidden inputs' system-generated values, exactly as CommCare's
	 *  search-input instance would hold them. */
	readonly submitted: SearchInputValues;
	readonly draftActive: boolean;
	readonly queryActive: boolean;
	/** Whether the worker has performed the Search action, including a submit
	 *  with every prompt blank. Distinct from `queryActive`, which only reflects
	 *  non-empty criteria. */
	readonly hasSubmitted: boolean;
	/** The hidden inputs' values a search pressed now would carry. */
	readonly resolveHidden: SearchRunState["resolveHidden"];
	readonly widgetAnswers: SearchRunState["widgetAnswers"];
	readonly requestAnswers: (
		draft: SearchInputValues,
		automatic?: boolean,
	) => Record<string, string>;
	readonly changeDraft: (next: SearchInputValues) => void;
	/** Keep typing interrupted by a refresh or by a screen covering Search. */
	readonly holdDraft: (next: SearchInputValues, covered?: boolean) => void;
	/** A late check may still belong to the screen before a refresh. */
	readonly acceptsAnswers: () => boolean;
	readonly submit: (next: SearchInputValues, automatic?: boolean) => void;
	/** Re-enter the submitted phase with the values of a search this screen
	 *  did not press itself (the module's standing search context): the
	 *  visible prompts' answers and the hidden values as that search carried
	 *  them, so a `now()` search time is the time of that search. */
	readonly restore: (values: SearchInputValues) => void;
	readonly clear: () => void;
	/** The fields the Search screen draws, in order: every visible input,
	 *  and on Android every hidden input too, which a phone shows as an
	 *  ordinary field holding its starting value (manifest
	 *  `case-search/hidden-exclude-with-a-default-value-on-a-prompt-with-no-itemset`). */
	readonly drawnInputs: readonly SearchInputDef[];
	/** Core's refusal of the Search screen: a starting value, a hidden
	 *  value, a required condition or the check of a prompt its starting
	 *  value answers reads data the worker's device lacks (a place key of a
	 *  worker assigned nowhere), which Core's query manager reads as the
	 *  screen opens and stops on, on both platforms. The state then holds no
	 *  field, and the screen shows the refusal. */
	readonly refusal?: PreviewDataRefusal;
	/** The screen has not opened yet: the session is still waiting for its
	 *  worker (`identity.ts::awaitsPreviewIdentity`), or the lookup data that
	 *  covers what the screen reads as it opens has not arrived
	 *  (`searchRunState.ts::searchScreenOpeningCovered`). The screen reads
	 *  nothing, submits nothing and waits. An already opened screen keeps
	 *  its answers and last submission while that data refreshes. */
	readonly pending?: true;
	readonly refreshing: boolean;
	/** Which device load a generated prompt check still needs. */
	readonly pendingPromptData?: "cases" | "lookup";
}

const DEFAULT_RULES = previewPlatformRules(
	effectivePreviewPlatform(PLATFORMS, undefined),
);

/** A Search press, Clear and the arrival of Results all rebuild the route's
 * answer map and form command. Choices, checks and the device's request
 * guards can all read answers from a completed named Search.
 * A named field reads its own value, while a collection reads the entire
 * record in order, including explicitly blank answers. */
export function useEarlierSearchAnswers(
	environment: PreviewSearchEnvironment,
	inputs: readonly SearchInputDef[],
	keepsAnswers: boolean,
	condition: Expression | undefined,
	includeChoices: boolean,
) {
	const { doc, earlierSearchAnswers, moduleUuid } = environment;
	const filters = doc.modules[moduleUuid]?.caseListConfig?.searchFilters;
	const suppliers = useMemo(() => {
		if (!keepsAnswers) return [];
		const reads = new Map<Uuid, Set<Uuid> | "all">();
		const include = (expression: Expression) => {
			walkExpressionTerms(expression, (ref) => {
				if (
					(ref.kind !== "input" && ref.kind !== "search-field-nodes") ||
					ref.supplier === undefined
				)
					return;
				const fields = reads.get(ref.supplier);
				if (fields === "all") return;
				if (ref.kind === "search-field-nodes") {
					// The whole collection already includes every named read.
					reads.set(ref.supplier, "all");
					return;
				}
				if (fields) fields.add(ref.searchInputUuid);
				else reads.set(ref.supplier, new Set([ref.searchInputUuid]));
			});
		};
		for (const field of inputs) {
			if (
				includeChoices &&
				"options" in field &&
				field.options.kind === "query"
			)
				for (const expression of searchChoiceExpressions(field.options))
					include(expression);
			for (const check of searchInputScreenExpressions(field))
				include(check.predicate);
			if (field.kind === "advanced") include(field.predicate);
		}
		if (condition) include(condition);
		for (const filter of filters ?? [])
			if ("value" in filter) include(filter.value);
		return Array.from(reads, ([supplier, fields]) => {
			if (fields === "all") return { supplier, fields: undefined };
			const source = doc.modules[supplier]?.caseListConfig;
			const names = new Map(
				source?.searchInputs.map((input) => [input.uuid, input.name] as const),
			);
			return { supplier, fields: Array.from(fields, (id) => names.get(id)) };
		});
	}, [doc, inputs, keepsAnswers, condition, filters, includeChoices]);
	const earlierValues = useMemo(
		() =>
			JSON.stringify(
				suppliers.map(({ supplier, fields }) => {
					const answers = earlierSearchAnswers?.get(supplier);
					if (!fields || !answers) return answers;
					// A missing response has no instance. An empty response has
					// no field path. A sibling alone can supply that path.
					return [
						Object.keys(answers).length > 0,
						...fields.map((name) =>
							name === undefined ? undefined : ownRecordValue(answers, name),
						),
					];
				}),
			),
		[earlierSearchAnswers, suppliers],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only the answer values identified above reach the check.
	return useMemo(
		() => (suppliers.length ? earlierSearchAnswers : undefined),
		[suppliers, earlierValues],
	);
}

function useOpeningEnvironment(
	scopeKey: string,
	environment: PreviewSearchEnvironment,
	inputs: readonly SearchInputDef[],
	keepsAnswers: boolean,
	config: Module["caseListConfig"],
) {
	const { doc, searchFormCommand } = environment;
	const earlierSearchAnswers = useEarlierSearchAnswers(
		environment,
		inputs,
		keepsAnswers,
		searchConditionOf(config),
		true,
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the route contributes the values above and the form's two identities.
	return useMemo(
		() => ({ ...environment, earlierSearchAnswers }),
		[
			scopeKey,
			doc,
			inputs,
			environment.moduleUuid,
			environment.openingSearch,
			environment.lookup,
			environment.sessionData,
			environment.caseDatabase,
			environment.installationProfileUuid,
			searchFormCommand?.module,
			searchFormCommand?.form,
			earlierSearchAnswers,
		],
	);
}

/** React owns subscription timing; searchRunState owns the search commands. */
export function useSearchInputRunState(args: {
	readonly scopeKey: string;
	/** Answers a field edit gives the standing query, even without a press. */
	readonly onDraftAnswers?: (
		moduleUuid: PreviewSearchEnvironment["moduleUuid"],
		answers: Record<string, string>,
	) => void;
	readonly rangeTarget?: SearchRangeTarget;
	readonly searchInputs: readonly SearchInputDef[];
	readonly session: PreviewSearchSessionValues;
	readonly environment: PreviewSearchEnvironment;
	/** The platform Preview plays; defaults to an app's default platform. */
	readonly rules?: Pick<
		PreviewPlatformRules,
		"hiddenSearchField" | "searchAddressPicker"
	>;
	/** The effective menu can omit Search for a particular selection. */
	readonly projectedModule?: Module;
	readonly evaluateOnDevice?: SearchInputConstraintDeviceOptions["evaluateOnDevice"];
	readonly lookupLoading?: boolean;
	/** An ordinary choice list can open over the data it holds. A generated
	 *  guard needs its table to decide whether to allow the request. */
	readonly lookupLoadFailed?: boolean;
	readonly waitsForConstraintCases?: boolean;
}): SearchInputRunState {
	/* The screen reads what Core's query manager reads as it opens (its
	 * starting values, hidden values, choice lists, required conditions and
	 * the checks its starting values answer), so a read any of them makes of
	 * data the device lacks is the screen's refusal on both platforms, held as state. A
	 * session still waiting for its worker, or for the lookup data those
	 * reads read, is read not at all. */
	const waitingForWorker = awaitsPreviewIdentity(args.session);
	const menu =
		args.projectedModule ??
		args.environment.doc.modules[args.environment.moduleUuid];
	const environment = useOpeningEnvironment(
		args.scopeKey,
		args.environment,
		args.searchInputs,
		args.session.keepsSearchAnswersAfterQuery !== false,
		menu?.caseListConfig,
	);
	const { doc, moduleUuid } = environment;
	const rules = args.rules ?? DEFAULT_RULES;
	const drawnInputs = useMemo(
		() => drawnSearchInputs(args.searchInputs, rules),
		[args.searchInputs, rules],
	);
	const casesMissing = environment.caseDatabase === null;
	const lookup = environment.lookup;
	const lookupMissing =
		args.lookupLoading === true || args.lookupLoadFailed === true;
	const pendingPromptData = useMemo(() => {
		if (!casesMissing && !lookupMissing) return;
		// Even without a starting value, a hidden prompt can receive
		// a nonempty answer from a picker the worker can reach.
		const drawn = new Set(drawnInputs);
		const pickers = new Set<Uuid>();
		for (const input of drawnInputs)
			if (input.kind === "address") pickers.add(input.uuid);
		return pendingSearchPromptData(
			doc,
			menu,
			{
				cases: casesMissing,
				lookup: lookupMissing,
			},
			lookup,
			args.searchInputs.filter((input) => {
				if (
					drawn.has(input) ||
					searchPromptStartingExpression(input) !== undefined
				)
					return true;
				if (!pickers.size || input.kind === "address") return false;
				const receiver = input.addressReceiver;
				return (
					(receiver?.kind === "address" ||
						receiver?.kind === "address-events") &&
					SEARCH_ADDRESS_PARTS.some((part) => receiver.parts.includes(part)) &&
					searchAddressReceiverSources(receiver).some((id) => pickers.has(id))
				);
			}),
		);
	}, [
		doc,
		menu,
		casesMissing,
		lookupMissing,
		lookup,
		args.searchInputs,
		drawnInputs,
	]);
	const ranges = useSearchRangeOpening(
		args.scopeKey,
		moduleUuid,
		doc.modules[moduleUuid]?.caseListConfig?.searchInputs ?? args.searchInputs,
		args.rangeTarget,
		!waitingForWorker,
	);
	const waitingForData =
		waitingForWorker ||
		args.waitsForConstraintCases === true ||
		pendingPromptData !== undefined ||
		ranges.pending ||
		ranges.retry !== undefined ||
		(args.lookupLoadFailed !== true &&
			!searchScreenOpeningCovered(
				args.searchInputs,
				environment,
				ranges.opened,
				args.session.searchAddressPicker,
			));

	const initialized = useMemo(
		() =>
			ranges.refusal
				? {
						kind: "refused" as const,
						refusal: new PreviewDataRefusal(ranges.refusal),
					}
				: waitingForData
					? undefined
					: readPreviewScreen(() =>
							openSearchRunState(
								args.scopeKey,
								args.searchInputs,
								args.session,
								{ ...environment, promptObservations: "capture" },
								ranges.opened,
								undefined,
								menu,
							),
						),
		[
			waitingForData,
			menu,
			ranges.refusal,
			ranges.opened,
			args.scopeKey,
			args.searchInputs,
			args.session,
			environment,
		],
	);
	const read = useSearchOpeningCheck(
		initialized,
		initialized?.kind === "read" ? initialized.value.checkOpening : undefined,
		args.evaluateOnDevice,
	);
	const pending = waitingForData || read === undefined;
	/* An initial wait or refusal holds no field. A refresh within an open
	 * screen has no new revision to reconcile until its data arrives. */
	const webWidgets = rules.hiddenSearchField === "hidden";
	const desired = useMemo(() => {
		if (read?.kind === "read")
			return webWidgets
				? webSearchOpeningState(args.searchInputs, read.value)
				: read.value;
		return buildSearchRunState(args.scopeKey, [], args.session, environment);
	}, [
		read,
		webWidgets,
		args.searchInputs,
		args.scopeKey,
		args.session,
		environment,
	]);
	const [stored, setStored] = useState(desired);
	const refreshing =
		read === undefined &&
		!waitingForWorker &&
		stored.scopeKey === args.scopeKey &&
		(stored.allowedKeys.size > 0 || stored.hasSubmitted);
	/* The new scope or revision is projected before the synchronization
	 * effect can commit, once per stored and desired state: a projection
	 * rebuilds its draft and submission, so a render that projected again
	 * would hand the screen a new query reference each time, and a screen
	 * that adjusts its own state to a new query during render would never
	 * settle. The effect then stores that same projection, so the reference
	 * the screen rendered is the one it keeps. */
	const current = useMemo(
		() => (refreshing ? stored : reconcileSearchRunState(stored, desired)),
		[stored, desired, refreshing],
	);
	useEffect(() => {
		if (refreshing) return;
		setStored((previous) =>
			previous === stored
				? current
				: reconcileSearchRunState(previous, desired),
		);
	}, [stored, current, desired, refreshing]);
	/* Commit the opening a callback belongs to. A check sent before a
	 * reload cannot post its old verdict during the wait or after recovery.
	 * The unmounting form's debounce cleanup may still save typing. */
	const opening = useMemo(
		() => ({
			scopeKey: args.scopeKey,
			ready: read?.kind === "read",
			refreshing,
		}),
		[args.scopeKey, read?.kind, refreshing],
	);
	const active = useRef<typeof opening | undefined>(undefined);
	useLayoutEffect(() => {
		active.current = opening;
		return () => {
			active.current = undefined;
		};
	}, [opening]);
	const acceptsAnswers = () => opening.ready && active.current === opening;
	const requestAnswers = useCallback(
		(draft: SearchInputValues, automatic?: boolean) =>
			Object.fromEntries([
				...[...draft].filter(([key]) => !desired.hiddenWidgetKeys?.has(key)),
				...desired.resolveHidden(automatic, draft),
			]),
		[desired],
	);
	const { onDraftAnswers } = args;
	// An interruption before the debounce retained the edit locally. Only
	// the same run can publish it, with the reconciled prompts and the hidden
	// values available when the screen opens again. Consume it once.
	const interrupted = useRef<
		{ previous: SearchRunState; held: SearchRunState } | undefined
	>(undefined);
	useEffect(() => {
		const edit = interrupted.current;
		// The pane's cleanup queues its draft before this effect runs. A
		// menu can cover a ready Search without a pending data load, so
		// the first effect can still see the state before that edit.
		if (!edit || opening.refreshing || stored === edit.previous) return;
		interrupted.current = undefined;
		if (
			edit.held === stored &&
			opening.ready &&
			stored.scopeKey === opening.scopeKey &&
			current.responseReplaced
		)
			onDraftAnswers?.(moduleUuid, requestAnswers(current.draft));
	}, [opening, stored, current, onDraftAnswers, moduleUuid, requestAnswers]);
	// The query reload identity must remain stable during unrelated renders.
	const submitted = useMemo(
		() => withHiddenValues(current.submitted, current.submittedHidden),
		[current.submitted, current.submittedHidden],
	);
	// Keep the answer identity stable while a Search press is in flight.
	const openingAnswers = useMemo(
		() => untouchedSearchAnswers(current, desired),
		[current, desired],
	);
	return {
		scopeKey: current.scopeKey,
		refreshing,
		acceptsAnswers,
		pendingPromptData,
		retryOpening: ranges.retry,
		openingMessage: ranges.message,
		openingStopped: ranges.stopped,
		defaults: current.defaults,
		openingAnswers,
		hasPostedErrors: current.hasPostedErrors,
		draft: current.draft,
		submitted,
		draftActive: searchDraftActive(current, desired, openingAnswers),
		queryActive: hasNonEmptyValue(submitted),
		hasSubmitted: current.hasSubmitted,
		resolveHidden: desired.resolveHidden,
		widgetAnswers: desired.widgetAnswers,
		requestAnswers,
		holdDraft: (next, covered) => {
			if (
				active.current?.scopeKey !== args.scopeKey ||
				(!active.current.refreshing && !(covered && acceptsAnswers()))
			)
				return;
			const held = changeSearchRunDraft(current, current, next, false);
			interrupted.current = { previous: current, held };
			setStored((previous) => (previous === current ? held : previous));
		},
		changeDraft: (next) => {
			if (!acceptsAnswers()) return;
			setStored((previous) =>
				changeSearchRunDraft(previous, desired, next, false),
			);
			onDraftAnswers?.(moduleUuid, requestAnswers(next));
		},
		recordPostErrors: (rejected, alreadyPublished) => {
			if (!acceptsAnswers()) return;
			setStored((previous) =>
				recordSearchPostErrors(previous, desired, rejected),
			);
			// The rejected post replaces the widgets and can cancel an
			// unsent edit. Back needs those answers, but Results stays put.
			if (rejected && !alreadyPublished)
				onDraftAnswers?.(moduleUuid, requestAnswers(rejected));
		},
		submit: (next, automatic) => {
			if (!acceptsAnswers()) return;
			setStored((previous) =>
				changeSearchRunDraft(previous, desired, next, true, automatic),
			);
		},
		restore: (values) => {
			if (!acceptsAnswers()) return;
			setStored((previous) => restoreSearchRun(previous, desired, values));
		},
		clear: () =>
			setStored((previous) =>
				clearSearchRun(previous, refreshing ? previous : desired),
			),
		drawnInputs,
		...(read?.kind === "refused" ? { refusal: read.refusal } : {}),
		...(pending ? { pending: true as const } : {}),
	};
}
