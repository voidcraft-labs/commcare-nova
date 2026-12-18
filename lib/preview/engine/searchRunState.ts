// Search draft, submission and blueprint reconciliation state.

import {
	joinMultiSelectSearchAnswer,
	type Module,
	MULTI_SELECT_SEARCH_ANSWER_DELIMITER,
	type SearchInputDef,
	type SelectSearchInputDef,
	searchAddressReceiveExpression,
	searchAddressReceiverSources,
	searchChoiceExpressions,
	searchInputLookupSortColumnId,
	searchPromptStartingExpression,
	splitMultiSelectSearchAnswer,
	type Uuid,
} from "@/lib/domain";
import type { QuestionMessage } from "@/lib/preview/displayMessages";
import { PreviewDataRefusal } from "@/lib/preview/engine/dataRefusal";
import type { PreviewSearchSessionValues } from "@/lib/preview/engine/identity";
import {
	expressionLookupsCovered,
	lookupOptionsSourceCovered,
	predicateLookupsCovered,
} from "@/lib/preview/engine/lookupEvaluation";
import {
	type SearchInputValues,
	searchForBlankKey,
	searchInputInstanceValues,
} from "@/lib/preview/engine/runtimeBindings";
import {
	type PreviewSearchEnvironment,
	resolveSearchHiddenValues,
	resolveSearchInputChoices,
	resolveSearchInputDefaults,
	searchScreenInstances,
} from "@/lib/preview/engine/searchExpressionEvaluation";
import {
	readSearchScreenConditionsAtOpen,
	type SearchOpeningCheck,
} from "@/lib/preview/engine/searchInputConstraints";
import type { LookupChoice } from "@/lib/preview/engine/types";
import type { PreviewPlatformRules } from "@/lib/preview/platform";
import { managerChoiceDependencies } from "./searchChoiceReadings";
import {
	choiceReadingKey,
	isChoiceReading,
	searchDraftKey,
	searchDraftPart,
	writeSearchAnswerKey,
} from "./searchDraftKeys";
import {
	isPromptObservation,
	promptObservationKey,
} from "./searchPromptObservations";

export interface SearchRunState {
	readonly scopeKey: string;
	readonly revision: string;
	/** The hidden inputs' identity (name, uuid, value), so an edit to one
	 *  moves the revision even though nobody answers it. */
	readonly hiddenRevision: string;
	/** Resolve hidden values against the current session and lookup data.
	 * A query without a widget post also keeps the original address. */
	readonly resolveHidden: (
		automatic?: boolean,
		draft?: SearchInputValues,
	) => SearchInputValues;
	/** A Web Apps field change posts all widget values, including hidden ones. */
	readonly widgetAnswers: (
		draft: SearchInputValues,
		cleared?: boolean,
	) => SearchInputValues;
	readonly hiddenWidgetKeys?: ReadonlySet<string>;
	readonly allowedKeys: ReadonlySet<string>;
	readonly keyShapes: ReadonlyMap<string, string>;
	readonly defaults: SearchInputValues;
	readonly draft: SearchInputValues;
	/** The worker's answers as of the last Search. */
	readonly submitted: SearchInputValues;
	/** Answers carried outside the editable keys, including saved addresses. */
	readonly submittedHidden: SearchInputValues;
	readonly hasSubmitted: boolean;
	/** The worker has edited, cleared or posted this screen. Several
	 * changes can coalesce into a draft identical to the opening widgets. */
	readonly responseReplaced: boolean;
	/** A failed post keeps corrections live, including after a data refresh.
	 * The refreshed screen judges the draft again against the new data. */
	readonly hasPostedErrors: boolean;
	readonly touched: ReadonlySet<string>;
}

/** A field change or a post, even one with errors, replaces the opening
 * response. The reconciled run keeps its defaults by identity, while a
 * refreshed manager may supply new hidden values for those same defaults. */
export function untouchedSearchAnswers(run: SearchRunState, manager = run) {
	return run.responseReplaced
		? undefined
		: withHiddenValues(run.defaults, manager.resolveHidden(true));
}

/** On opening, even a blank default creates a node a check can count.
 * After a post, a cleared hidden widget holds "" to prevent reseeding,
 * but it contributes no node. Only prompt answers can be cleared. */
export function searchDraftActive(
	run: SearchRunState,
	manager = run,
	opening = untouchedSearchAnswers(run, manager),
): boolean {
	if (opening !== undefined) {
		for (const key of opening.keys()) if (isAnswerKey(key)) return true;
		return false;
	}
	return hasNonEmptyValue(manager.widgetAnswers(run.draft));
}

/** Web Apps query.js decodes the manager's opening value when it creates a
 * prompt view. It drops empty tokens, including a leading blank. Text and
 * single-choice widgets take exactly one token. Multiple-choice widgets keep
 * every nonempty token. A later keystroke is already a widget value. */
function webSearchOpeningValues(
	inputs: readonly SearchInputDef[],
	starting: SearchInputValues,
): SearchInputValues {
	let edited: Map<string, string> | undefined;
	for (const input of inputs) {
		const value = starting.get(input.name);
		if (input.kind === "address") {
			if (value !== undefined) {
				edited ??= new Map(starting);
				edited.delete(input.name);
			}
			continue;
		}
		if (
			value === undefined ||
			!value.includes(MULTI_SELECT_SEARCH_ANSWER_DELIMITER)
		)
			continue;
		const parts = splitMultiSelectSearchAnswer(value);
		const multiple =
			input.kind !== "hidden" &&
			(input.type === "multi-select" || input.type === "checkboxes");
		const decoded = multiple
			? joinMultiSelectSearchAnswer(parts)
			: parts.length === 1
				? parts[0]
				: undefined;
		if (decoded === value) continue;
		edited ??= new Map(starting);
		if (decoded) edited.set(input.name, decoded);
		else edited.delete(input.name);
	}
	return edited ?? starting;
}

/** A Web Apps post replaces every hidden answer, including one omitted
 * by query.js::getAnswers. Keep a cleared widget as "" while checking and
 * refreshing the draft so opening defaults cannot fill it again. Its
 * search-input instance and its submitted map both omit that field. */
export function fillHiddenSearchWidgets(
	inputs: readonly SearchInputDef[],
	draft: SearchInputValues,
	defaults?: SearchInputValues,
): SearchInputValues {
	let answers: Map<string, string> | undefined;
	for (const input of inputs) {
		if (input.kind !== "hidden" || draft.has(input.name)) continue;
		answers ??= new Map(draft);
		answers.set(input.name, defaults?.get(input.name) ?? "");
		const key = promptObservationKey(input.name);
		const observation = defaults?.get(key);
		if (observation !== undefined) answers.set(key, observation);
	}
	return answers ?? draft;
}

/** Keep Core's original defaults for a search launched directly into its
 * results. A search from the Web Apps screen sends its prompt views' values. */
export function webSearchOpeningState(
	inputs: readonly SearchInputDef[],
	opened: SearchRunState,
): SearchRunState {
	const hiddenWidgets = inputs.filter((input) => input.kind === "hidden");
	const hiddenWidgetKeys = new Set(
		hiddenWidgets.flatMap((input) => [
			input.name,
			promptObservationKey(input.name),
		]),
	);
	const keyShapes = new Map(opened.keyShapes);
	for (const input of hiddenWidgets) {
		keyShapes.set(input.name, input.uuid + ":hidden");
		keyShapes.set(promptObservationKey(input.name), input.uuid + ":hidden");
	}
	// The same opening supplies both the request and the values held for
	// Results. A render or a second read cannot draw a different time.
	const initialHidden = opened.resolveHidden();
	const widgetAnswers = (draft: SearchInputValues, cleared = false) => {
		if (hiddenWidgets.every((input) => draft.has(input.name))) return draft;
		return fillHiddenSearchWidgets(
			hiddenWidgets,
			draft,
			cleared
				? undefined
				: webSearchOpeningValues(hiddenWidgets, initialHidden),
		);
	};
	return {
		...opened,
		keyShapes,
		allowedKeys: new Set(keyShapes.keys()),
		hiddenWidgetKeys,
		widgetAnswers,
		draft: webSearchOpeningValues(inputs, opened.draft),
		resolveHidden: (automatic, draft = new Map()) => {
			if (automatic) {
				const manager = new Map(initialHidden);
				for (const input of inputs) {
					if (input.kind !== "address") continue;
					const start = opened.defaults.get(input.name);
					if (start !== undefined) manager.set(input.name, start);
				}
				return manager;
			}
			return new Map(
				[...widgetAnswers(draft)].filter(
					([key, value]) => hiddenWidgetKeys.has(key) && value !== "",
				),
			);
		},
	};
}

/** Web Apps iterates its value-to-label dictionary (query.js::_setItemset).
 * Duplicate values keep their final label at the first position, integer
 * keys come first and the inherited __proto__ setter stores no string. */
export function webSearchChoices(
	choices: readonly LookupChoice[],
): LookupChoice[] {
	return Object.values(
		Object.fromEntries(
			choices
				.filter((choice) => choice.value !== "__proto__")
				.map((choice) => [choice.value, choice]),
		),
	);
}

type AddressTarget = {
	readonly name: string;
	readonly kind: "text" | "hidden" | "select" | "multi-select";
	readonly options: readonly LookupChoice[];
};

/** Web Apps collects all controls with the same receive attribute. Text
 * controls receive the component directly. Among selects, the first widget
 * decides how to update the group, and matching labels span every widget. */
function fillAddressTargets(
	next: Map<string, string>,
	targets: AddressTarget[],
	received: string | undefined,
) {
	let values: readonly string[];
	if (targets.some((t) => t.kind === "text" || t.kind === "hidden")) {
		values = [received ?? ""];
	} else {
		const matches = targets.flatMap((target) =>
			target.options.flatMap((choice, index) =>
				choice.label.trim() === received
					? [
							{
								value: choice.value,
								position: target.kind === "select" ? index : index - 1,
							},
						]
					: [],
			),
		);
		// A single-select's leading empty option is also included in the
		// label match and has position -1.
		if (received === "") {
			for (const t of targets)
				if (t.kind === "select") matches.push({ value: "", position: -1 });
		}
		const first = targets[0];
		if (first.kind === "multi-select") {
			const selected = splitMultiSelectSearchAnswer(next.get(first.name) ?? "");
			if (matches.length !== 1 || selected.includes(matches[0].value))
				return false;
			values = [...selected, matches[0].value];
		} else {
			values = [String(matches.length === 1 ? matches[0].position : -1)];
		}
	}
	const wanted = new Set(values);
	for (const target of targets) {
		let answer: string;
		if (target.kind === "text" || target.kind === "hidden")
			answer = values[0] ?? "";
		else {
			const available = target.options.filter((choice) =>
				wanted.has(choice.value),
			);
			answer =
				target.kind === "select"
					? (available[0]?.value ?? "")
					: joinMultiSelectSearchAnswer(
							available.map((choice) => choice.value),
						);
		}
		if (answer || target.kind === "hidden") next.set(target.name, answer);
		else next.delete(target.name);
	}
	return true;
}

/** A pick or clear updates the fields linked by identity to this picker. */
export function applySearchAddressMessage(
	previous: SearchInputValues,
	inputs: readonly SearchInputDef[],
	source: Uuid,
	message: QuestionMessage,
	choices: ReadonlyMap<string, readonly LookupChoice[] | undefined> | undefined,
	rules: Pick<PreviewPlatformRules, "searchAddressPicker">,
) {
	if (!rules.searchAddressPicker)
		return { answers: previous, changedField: false };
	const next = new Map(previous);
	const groups = new Map<
		string,
		{ targets: AddressTarget[]; received: string | undefined }
	>();
	for (const input of inputs) {
		if (input.kind === "address") continue;
		const receiver = input.addressReceiver;
		if (
			receiver === undefined ||
			receiver.kind === "unsubscribed" ||
			receiver.kind === "unsubscribed-topic" ||
			receiver.kind === "dormant-subscription" ||
			!searchAddressReceiverSources(receiver).includes(source)
		)
			continue;
		const kind = input.kind === "hidden" ? "hidden" : input.type;
		if (
			kind !== "hidden" &&
			kind !== "text" &&
			kind !== "select" &&
			kind !== "multi-select"
		)
			continue;
		const parts =
			receiver.kind === "address-clear" ? [receiver.component] : receiver.parts;
		// The reduced answer runner can pass just the recipients. A single
		// source is already known from the message in that case.
		const key =
			searchAddressReceiveExpression(receiver, inputs) ??
			(receiver.kind === "address-events"
				? undefined
				: JSON.stringify([source, parts.join("||"), receiver.suffix]));
		if (key === undefined) continue;
		let group = groups.get(key);
		if (!group) {
			const part = parts.find(
				(key) =>
					message && Object.hasOwn(message, key) && message[key] !== undefined,
			);
			group = {
				targets: [],
				received: part === undefined ? undefined : message?.[part],
			};
			groups.set(key, group);
		}
		group.targets.push({
			name: input.name,
			kind,
			options: webSearchChoices(choices?.get(input.uuid) ?? []),
		});
	}
	let changedField = false;
	for (const { targets, received } of groups.values()) {
		if (fillAddressTargets(next, targets, received)) changedField = true;
	}
	return { answers: next, changedField };
}

/** Admit the widget values and retain whether they replaced the opening
 * response. App Test restores both facts when resuming the same screen. */
export function withSearchRunDraft(
	base: SearchRunState,
	next: SearchInputValues,
	responseReplaced: boolean,
): SearchRunState {
	const admitted = retainAllowed(next, base.allowedKeys);
	// SearchInputForm recognizes its controlled acknowledgement by identity.
	// Copy only when admission actually removes a key, or an earlier echo can
	// replace a newer local answer that arrived during its debounce.
	const draft = admitted.size === next.size ? next : admitted;
	return {
		...base,
		draft,
		responseReplaced: base.responseReplaced || responseReplaced,
		touched: changedKeys(base.draft, draft, base.touched, base.keyShapes),
	};
}

/** Every field change refreshes Web Apps' checks (query.js::notifyFieldChange).
 * An edit followed by its reversal within the debounce is still an edit. */
export function changeSearchRunDraft(
	previous: SearchRunState,
	desired: SearchRunState,
	next: SearchInputValues,
	submit: boolean,
	automatic = false,
): SearchRunState {
	const changed = withSearchRunDraft(
		reconcileSearchRunState(previous, desired),
		next,
		true,
	);
	if (!submit) return changed;
	return {
		...changed,
		submitted: visibleSubmittedAnswers(changed, changed.draft),
		submittedHidden: desired.resolveHidden(automatic, changed.draft),
		hasSubmitted: true,
		hasPostedErrors: false,
	};
}

/** Web Apps updates its prompts on a failed post (query.js::updateModels).
 * A correction that clears the errors leaves the typing debounce alone. */
export function recordSearchPostErrors(
	previous: SearchRunState,
	desired: SearchRunState,
	rejected: SearchInputValues | undefined,
): SearchRunState {
	if (rejected === undefined)
		return previous.hasPostedErrors
			? { ...previous, hasPostedErrors: false }
			: previous;
	return {
		...changeSearchRunDraft(previous, desired, rejected, false),
		hasPostedErrors: true,
	};
}

function visibleSubmittedAnswers(
	state: SearchRunState,
	draft: SearchInputValues,
): SearchInputValues {
	// A Search press owns its own snapshot, even if the worker submits the
	// same draft again. Android remembers which submission found no rows.
	return state.hiddenWidgetKeys?.size
		? new Map([...draft].filter(([key]) => !state.hiddenWidgetKeys?.has(key)))
		: new Map(draft);
}

export function restoreSearchRun(
	previous: SearchRunState,
	desired: SearchRunState,
	values: SearchInputValues,
): SearchRunState {
	const base = reconcileSearchRunState(previous, desired);
	const draft = base.widgetAnswers(
		retainAllowed(values, base.allowedKeys),
		true,
	);
	return {
		...base,
		draft,
		submitted: visibleSubmittedAnswers(base, draft),
		submittedHidden: new Map(
			[...values].filter(
				([key]) =>
					!base.allowedKeys.has(key) || base.hiddenWidgetKeys?.has(key),
			),
		),
		hasSubmitted: true,
		hasPostedErrors: false,
		responseReplaced: true,
		touched: changedKeys(base.draft, draft, base.touched, base.keyShapes),
	};
}

export function clearSearchRun(
	previous: SearchRunState,
	desired: SearchRunState,
): SearchRunState {
	const base = reconcileSearchRunState(previous, desired);
	return {
		...base,
		draft: base.widgetAnswers(new Map(), true),
		submitted: new Map(),
		submittedHidden: new Map(),
		hasSubmitted: false,
		hasPostedErrors: false,
		responseReplaced: true,
		// An intentional clear must survive later default refreshes.
		touched: new Set(base.allowedKeys),
	};
}
export function buildSearchRunState(
	scopeKey: string,
	searchInputs: readonly SearchInputDef[],
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	/** The starting values the screen opened with, where its opening has
	 *  read them (`openSearchRunState`); otherwise each is read here. */
	startingValues?: SearchInputValues,
	/** The same manager reading used for choice rows and opening checks. */
	openingHidden?: SearchInputValues,
): SearchRunState {
	const keyShapes = new Map<string, string>();
	for (const input of searchInputs) {
		if (input.kind === "address") continue;
		if (input.kind === "hidden") {
			if (session.hiddenSearchField === "editable")
				keyShapes.set(input.name, `${input.uuid}:hidden`);
			continue;
		}
		const shape = `${input.uuid}:${input.type}`;
		if (input.type === "date-range") {
			keyShapes.set(searchDraftKey(input.name, "from"), shape);
			keyShapes.set(searchDraftKey(input.name, "to"), shape);
			keyShapes.set(searchDraftKey(input.name, "starting"), shape);
			keyShapes.set(searchDraftKey(input.name, "opening"), shape);
		} else {
			keyShapes.set(input.name, shape);
		}
		if (input.allowBlank === true)
			keyShapes.set(searchForBlankKey(input.name), shape);
	}
	const defaults =
		startingValues ??
		resolveSearchInputDefaults(searchInputs, session, environment);
	for (const input of searchInputs) {
		const key = promptObservationKey(input.name);
		if (defaults.has(key))
			keyShapes.set(key, keyShapes.get(input.name) ?? input.uuid + ":observed");
	}
	if (session.searchAnswerSource === "manager") {
		for (const field of managerChoiceDependencies(
			searchInputs,
		).delayed.values()) {
			const shape =
				keyShapes.get(field.name) ??
				keyShapes.get(searchDraftKey(field.name, "from"));
			if (shape) keyShapes.set(choiceReadingKey(field.name), shape);
		}
	}
	const allowedKeys = new Set(keyShapes.keys());
	const hiddenRevision = JSON.stringify(
		searchInputs
			.filter((input) => input.kind === "hidden")
			.map((input) => [
				input.name,
				input.uuid,
				searchPromptStartingExpression(input),
			])
			.sort(([left], [right]) => String(left).localeCompare(String(right))),
	);
	const revision = JSON.stringify({
		shapes: [...keyShapes].sort(([left], [right]) => left.localeCompare(right)),
		defaults: [...defaults].sort(([left], [right]) =>
			left.localeCompare(right),
		),
		hidden: hiddenRevision,
	});
	return {
		scopeKey,
		revision,
		hiddenRevision,
		widgetAnswers: (draft) => draft,
		resolveHidden: (automatic) => {
			if (session.hiddenSearchField === "editable") return new Map();
			const hidden =
				openingHidden ??
				resolveSearchHiddenValues(searchInputs, session, environment);
			if (!automatic) return hidden;
			// A manager can run before Web Apps draws any widgets. An address
			// belongs to the manager even though no editable key can carry it.
			const manager = new Map(hidden);
			for (const input of searchInputs) {
				if (input.kind !== "address") continue;
				const value = defaults.get(input.name);
				if (value !== undefined) manager.set(input.name, value);
			}
			return manager;
		},
		allowedKeys,
		keyShapes,
		defaults,
		draft: defaults,
		submitted: new Map(),
		submittedHidden: new Map(),
		hasSubmitted: false,
		hasPostedErrors: false,
		responseReplaced: false,
		touched: new Set(),
	};
}

/** The answers a worker gives on a Search screen, by key: each field's
 *  name, a date range's two ends apart. Android also draws each hidden
 *  prompt as an editable text field. */
export function searchInputAnswerKeys(
	searchInputs: readonly SearchInputDef[],
	rules?: Pick<PreviewPlatformRules, "hiddenSearchField">,
): Set<string> {
	const keys = new Set<string>();
	for (const input of searchInputs) {
		if (input.kind === "address") continue;
		if (input.kind === "hidden") {
			if (rules?.hiddenSearchField === "editable") keys.add(input.name);
			continue;
		}
		if (input.type === "date-range") {
			keys.add(searchDraftKey(input.name, "from"));
			keys.add(searchDraftKey(input.name, "to"));
		} else keys.add(input.name);
		if (input.allowBlank === true) keys.add(searchForBlankKey(input.name));
	}
	return keys;
}

/** Why an answer supplied from outside a Search screen (an App Test, a form
 *  check) for a field's search for blank is refused, or `undefined` where the
 *  key is no such answer or is taken. Web Apps draws the box and sends it
 *  ticked; Android draws none and reads no `allow_blank_value`
 *  (`searchForBlank`), so an Android run takes no such answer. The box's
 *  answer is `true` alone: an unticked box is an answer left out. */
export function searchForBlankAnswerRefusal(
	searchInputs: readonly SearchInputDef[],
	rules: Pick<PreviewPlatformRules, "searchForBlank">,
	key: string,
	value: string,
): string | undefined {
	const field = searchInputs.find(
		(input) =>
			input.kind !== "hidden" &&
			input.allowBlank === true &&
			searchForBlankKey(input.name) === key,
	);
	if (field === undefined) return undefined;
	const name = writeSearchAnswerKey(
		key,
		new Set(searchInputs.map((input) => input.name)),
	);
	if (!rules.searchForBlank)
		return `Android's Search screen shows ${field.name} without the box to also find blank, so an Android run takes no ${name}. Leave it out, or run on Web Apps.`;
	if (value !== "true")
		return `Search answer ${name} says the worker also searched for blank, so its value is true. Leave it out where they did not.`;
	return undefined;
}

/** The inputs a Search screen draws on a platform: Web Apps hides a hidden
 *  value and a field marked hidden; Android draws each as an editable
 *  field holding its value. */
export function drawnSearchInputs(
	searchInputs: readonly SearchInputDef[],
	rules: Pick<
		PreviewPlatformRules,
		"hiddenSearchField" | "searchAddressPicker"
	>,
): readonly SearchInputDef[] {
	return searchInputs.filter((input) =>
		input.kind === "address"
			? rules.searchAddressPicker && input.hidden !== true
			: rules.hiddenSearchField === "editable" ||
				(input.kind !== "hidden" && input.hidden !== true),
	);
}

/** The answer keys of the fields a platform's Search screen does not draw
 *  though the worker would answer them where it did: on Web Apps, each
 *  field marked hidden (`query.js` adds `d-none` to its row), whose
 *  starting value the search sends as it stands. */
export function undrawnSearchAnswerKeys(
	searchInputs: readonly SearchInputDef[],
	rules: Pick<
		PreviewPlatformRules,
		"hiddenSearchField" | "searchAddressPicker"
	>,
): Set<string> {
	const drawn = new Set(drawnSearchInputs(searchInputs, rules));
	return searchInputAnswerKeys(
		searchInputs.filter((input) => !drawn.has(input)),
		{ hiddenSearchField: "editable" },
	);
}

/** Why an answer supplied from outside a Search screen (an App Test, a form
 *  check) for a field the platform does not draw is refused, or `undefined`
 *  where it is drawn. A Web Apps worker never sees a field marked hidden,
 *  so the widget supplies its value, including after an address message or a Clear. Android draws
 *  it, and takes the answer. */
export function undrawnSearchAnswerRefusal(
	searchInputs: readonly SearchInputDef[],
	rules: Pick<
		PreviewPlatformRules,
		"hiddenSearchField" | "searchAddressPicker"
	>,
	key: string,
): string | undefined {
	if (!undrawnSearchAnswerKeys(searchInputs, rules).has(key)) return undefined;
	const field = searchInputs.find(
		(input) =>
			input.kind !== "hidden" && searchInputAnswerKeys([input]).has(key),
	);
	const name = field?.name ?? key;
	return `Web Apps doesn't show ${name} on the Search screen. You can leave ${key} out to use the value the screen supplies, or run on Android to enter an answer.`;
}

/** Every key a query's prompts answer by: the answers the worker gives
 *  (`searchInputAnswerKeys`) and each hidden field's name, since Nova emits a
 *  hidden field as a prompt of its own (`<prompt hidden="true">`), which Core
 *  answers as it answers any prompt (`QueryScreen.answerPrompts` walks every
 *  prompt). */
export function searchPromptKeys(
	searchInputs: readonly SearchInputDef[],
): Set<string> {
	const keys = searchInputAnswerKeys(searchInputs);
	for (const name of managerChoiceDependencies(searchInputs).delayed.keys())
		keys.add(choiceReadingKey(name));
	for (const input of searchInputs) {
		keys.add(promptObservationKey(input.name));
		if (input.kind === "hidden") keys.add(input.name);
		else if (input.type === "date-range") {
			keys.add(searchDraftKey(input.name, "starting"));
			keys.add(searchDraftKey(input.name, "opening"));
		}
	}
	return keys;
}

/**
 * The Search screen's run state as the screen opens, having made every read
 * Core's query manager makes there (`RemoteQuerySessionManager.java`'s
 * constructor): each prompt's starting value and each hidden value
 * (`initUserAnswers`), then each choice prompt's rows
 * (`refreshItemSetChoices` → `populateItemSetChoices`, through
 * `searchExpressionEvaluation.ts::resolveSearchInputChoices`: a table with no
 * rows, or a row filter over data the device lacks, is
 * `ItemSetUtils.populateDynamicChoices`' refusal), letting go of each chosen
 * value of a starting value the rows do not offer (`checkForValidSelectValue`,
 * `refreshSearchChoices`), then each required condition and the
 * check of each prompt a starting value still answers
 * (`validateUserAnswers`,
 * `searchInputConstraints.ts::readSearchScreenConditionsAtOpen`). A read of
 * data the worker's device lacks throws Core's refusal, which stops the
 * screen on Web Apps and Android alike, whatever the screen goes on to show:
 * Formplayer's `QueryScreen.init` builds the manager before an automatic
 * search runs, so skip to results refuses as search first does. The screen
 * opens only over lookup data that covers what it reads
 * (`searchScreenOpeningCovered`); a reader that cannot wait for it (the
 * running screen whose lookup load failed) gets the reads the data covers.
 */
export function openSearchRunState(
	scopeKey: string,
	searchInputs: readonly SearchInputDef[],
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	openedRanges?: ReadonlyMap<Uuid, Readonly<Record<string, string>>>,
	shownChoiceOrder?: PreviewPlatformRules["searchChoiceOrder"],
	menu?: Module,
): SearchRunState & { readonly checkOpening?: SearchOpeningCheck } {
	const opened = initializeSearchRunState(
		scopeKey,
		searchInputs,
		session,
		environment,
		openedRanges,
		shownChoiceOrder,
	);
	const checkOpening = readSearchScreenConditionsAtOpen(
		searchInputs,
		withHiddenValues(opened.defaults, opened.resolveHidden()),
		session,
		environment,
		menu,
	);
	return checkOpening ? { ...opened, checkOpening } : opened;
}

/** A Search-first registration return runs the submission checks directly
 * on the initialized manager. No widgets can change these answers. */
export function initializeSearchRunState(
	scopeKey: string,
	searchInputs: readonly SearchInputDef[],
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	openedRanges?: ReadonlyMap<Uuid, Readonly<Record<string, string>>>,
	shownChoiceOrder?: PreviewPlatformRules["searchChoiceOrder"],
): SearchRunState {
	const read = resolveSearchInputDefaults(
		searchInputs,
		session,
		environment,
		undefined,
		openedRanges,
	);
	const hidden =
		session.hiddenSearchField === "editable"
			? new Map<string, string>()
			: resolveSearchHiddenValues(searchInputs, session, environment);
	const refreshed = refreshSearchChoices(
		searchInputs,
		read,
		session,
		{ ...environment, openingSearch: true },
		shownChoiceOrder,
		hidden,
	);
	return buildSearchRunState(
		scopeKey,
		searchInputs,
		session,
		environment,
		refreshed.answers,
		hidden,
	);
}

/** Core rebuilds each select in prompt order from the current answer instance.
 * Losing an unoffered value triggers another pass, including earlier prompts
 * whose filters may have read it. The query allows one pass per prompt. */
export function refreshSearchChoices(
	searchInputs: readonly SearchInputDef[],
	draft: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	shownChoiceOrder?: PreviewPlatformRules["searchChoiceOrder"],
	openingHidden?: SearchInputValues,
) {
	const hidden =
		openingHidden ??
		(session.hiddenSearchField === "editable"
			? new Map<string, string>()
			: resolveSearchHiddenValues(
					searchInputs.filter(
						(input) => input.kind === "hidden" && !draft.has(input.name),
					),
					session,
					environment,
				));
	const instancesFor = searchScreenInstances(session, environment);
	let answers: Map<string, string> | undefined;
	// Every choice sees the same instance until a preceding prompt drops
	// or normalizes its answer. Rebuild only after such a change.
	let instance: SearchInputValues | undefined;
	const choices = refreshChoiceAnswers(searchInputs.length, shownChoiceOrder, {
		prompts: () => searchInputs.entries(),
		read: (name) => (answers ?? draft).get(name),
		keep(name, value) {
			instance = undefined;
			answers ??= new Map(draft);
			if (value === undefined) answers.delete(name);
			else answers.set(name, value);
		},
		rows(input) {
			instance ??= searchInputInstanceValues(
				searchInputs,
				withHiddenValues(hidden, answers ?? draft),
				{
					opening: environment.openingSearch,
					searchAnswerSource: session.searchAnswerSource,
					forChoices: true,
				},
			);
			return resolveSearchInputChoices(
				input,
				session,
				environment,
				instance,
				instancesFor,
			);
		},
	});
	return { answers: answers ?? draft, choices };
}

/** Both the full opening and an Android edit check selections in prompt
 * order. An edit can skip unchanged lists, but has the same pass limit,
 * answer normalization, and spinner refusals as a full refresh. */
export function refreshChoiceAnswers(
	promptCount: number,
	shownChoiceOrder: PreviewPlatformRules["searchChoiceOrder"] | undefined,
	screen: {
		prompts(): Iterable<readonly [number, SearchInputDef]>;
		read(name: string): string | undefined;
		keep(name: string, value: string | undefined): void;
		rows(
			input: SelectSearchInputDef,
			index: number,
		): readonly LookupChoice[] | undefined;
	},
) {
	const choices = new Map<string, readonly LookupChoice[] | undefined>();
	const spinners = new Set<SelectSearchInputDef>();
	for (let pass = 0; pass < promptCount; pass++) {
		let discarded: SearchInputDef | undefined;
		for (const [index, input] of screen.prompts()) {
			if (!("options" in input)) continue;
			if (shownChoiceOrder === "rows" && input.type === "select")
				spinners.add(input);
			const rows = screen.rows(input, index);
			choices.set(input.uuid, rows);
			const value = screen.read(input.name);
			if (rows === undefined || value === undefined) continue;
			const selected = javaSplit(value, MULTI_SELECT_SEARCH_ANSWER_DELIMITER);
			const offered = new Set(rows.map((row) => row.value));
			const valid = selected.filter(
				(token) => token === "" || offered.has(token),
			);
			if (valid.length < selected.length) discarded = input;
			const kept = valid.length
				? joinMultiSelectSearchAnswer(valid)
				: undefined;
			if (kept !== value) screen.keep(input.name, kept);
		}
		if (discarded === undefined) break;
		if (pass + 1 === promptCount)
			throw new PreviewDataRefusal({
				kind: "unoffered-starting-choice",
				inputUuid: discarded.uuid,
				input: discarded.label || discarded.name,
			});
	}
	for (const input of spinners) {
		const saved = screen.read(input.name);
		if (!saved) continue;
		const selected = new Set(
			javaSplit(saved, MULTI_SELECT_SEARCH_ANSWER_DELIMITER),
		);
		const matches = choices
			.get(input.uuid)
			?.filter((row) => selected.has(row.value));
		if (matches && matches.length > 1)
			throw new PreviewDataRefusal({
				kind: "ambiguous-spinner-answer",
				input: input.label || input.name,
				inputUuid: input.uuid,
			});
	}
	return choices;
}

/** Java's String.split retains an empty input and drops trailing empty parts after a match. */
function javaSplit(value: string, separator: string): string[] {
	if (value === "") return [""];
	const parts = value.split(separator);
	while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	return parts;
}

/**
 * Whether the lookup data covers everything the Search screen reads as it
 * opens (`openSearchRunState`): each starting value, hidden value, choice
 * list, required condition and check. Until it does the screen has not
 * opened, as Core's query manager is built over the fixtures the device
 * holds: it holds no field, refuses nothing and runs no automatic search.
 */
export function searchScreenOpeningCovered(
	searchInputs: readonly SearchInputDef[],
	environment: Pick<PreviewSearchEnvironment, "lookup">,
	openedRanges?: ReadonlyMap<Uuid, Readonly<Record<string, string>>>,
	searchAddressPicker = true,
): boolean {
	const lookup = environment.lookup;
	for (const input of searchInputs) {
		if (input.kind === "address" && !searchAddressPicker) continue;
		const start = searchPromptStartingExpression(input);
		if (input.kind === "hidden") {
			if (start !== undefined && !expressionLookupsCovered(start, lookup))
				return false;
			continue;
		}
		if (
			start !== undefined &&
			!openedRanges?.has(input.uuid) &&
			!expressionLookupsCovered(start, lookup)
		)
			return false;
		if (
			"options" in input &&
			input.options.kind === "lookup" &&
			!lookupOptionsSourceCovered(
				input.options,
				lookup,
				searchInputLookupSortColumnId(input.options),
			)
		)
			return false;
		if (
			"options" in input &&
			input.options.kind === "query" &&
			searchChoiceExpressions(input.options).some(
				(expression) => !expressionLookupsCovered(expression, lookup),
			)
		)
			return false;
		const when = input.required?.when;
		if (when !== undefined && !predicateLookupsCovered(when, lookup))
			return false;
		const rule = input.validation?.rule;
		if (rule !== undefined && !predicateLookupsCovered(rule, lookup))
			return false;
	}
	return true;
}

/** Pure reconciliation shared by render-time and effect-time stale guards. */
export function reconcileSearchRunState(
	previous: SearchRunState,
	desired: SearchRunState,
): SearchRunState {
	if (previous.scopeKey !== desired.scopeKey) return desired;
	// Removing the final prompt removes the Search surface itself. A prior
	// submission belongs to that surface and must not survive as a phase-only
	// flag: CaseListScreen uses it to activate advanced search settings such as
	// owner exclusions. Genuine filter-only launch is derived independently
	// from the effective filter and needs no synthetic submission.
	if (previous.revision === desired.revision) return previous;
	if (desired.allowedKeys.size === 0) return desired;

	const keyIsCompatible = (key: string) =>
		previous.keyShapes.get(key) === desired.keyShapes.get(key);
	// A refreshed starting answer can update the draft. It is not a Search
	// press. Keep the submission that owns the page, order and empty result.
	const sameFields =
		previous.hiddenRevision === desired.hiddenRevision &&
		previous.keyShapes.size === desired.keyShapes.size &&
		[...desired.keyShapes.keys()].every(keyIsCompatible);
	const touched = new Set(
		[...previous.touched].filter(
			(key) => desired.allowedKeys.has(key) && keyIsCompatible(key),
		),
	);
	const draft = new Map<string, string>();
	for (const key of desired.allowedKeys) {
		if (touched.has(key)) {
			const value = previous.draft.get(key);
			if (value !== undefined) draft.set(key, value);
			continue;
		}
		const nextDefault = desired.draft.get(key);
		if (nextDefault !== undefined) draft.set(key, nextDefault);
	}

	return {
		...desired,
		draft,
		submitted: sameFields
			? previous.submitted
			: new Map(
					[...previous.submitted].filter(
						([key]) => desired.allowedKeys.has(key) && keyIsCompatible(key),
					),
				),
		// A hidden input that was removed or renamed must not keep feeding
		// its old name into the query, and one that was added or re-authored
		// should carry what the device would seed on the next screen build.
		// The last search stands, so its hidden values are re-resolved rather
		// than dropped.
		submittedHidden:
			previous.hasSubmitted &&
			previous.hiddenRevision !== desired.hiddenRevision
				? desired.resolveHidden()
				: previous.submittedHidden,
		hasSubmitted: previous.hasSubmitted,
		hasPostedErrors: previous.hasPostedErrors,
		responseReplaced: previous.responseReplaced,
		touched,
	};
}

export function withHiddenValues(
	submitted: SearchInputValues,
	hidden: SearchInputValues,
): SearchInputValues {
	if (hidden.size === 0) return submitted;
	return new Map([...submitted, ...hidden]);
}

function retainAllowed(
	values: SearchInputValues,
	allowedKeys: ReadonlySet<string>,
): SearchInputValues {
	return new Map([...values].filter(([key]) => allowedKeys.has(key)));
}

function changedKeys(
	previous: SearchInputValues,
	next: SearchInputValues,
	priorTouched: ReadonlySet<string>,
	keyShapes: ReadonlyMap<string, string>,
): ReadonlySet<string> {
	const changed = new Set<string>();
	for (const [key, shape] of keyShapes)
		if (previous.get(key) !== next.get(key)) changed.add(shape);
	// Both ends belong to the same answer. Refreshing the worker's untouched
	// end from a different starting expression would construct a new range.
	const touched = new Set(priorTouched);
	for (const [key, shape] of keyShapes)
		if (changed.has(shape)) touched.add(key);
	return touched;
}

function isAnswerKey(key: string): boolean {
	return (
		!isPromptObservation(key) &&
		!isChoiceReading(key) &&
		searchDraftPart(key)?.part !== "opening"
	);
}

export function hasNonEmptyValue(values: SearchInputValues): boolean {
	for (const [key, value] of values)
		if (value !== "" && isAnswerKey(key)) return true;
	return false;
}
