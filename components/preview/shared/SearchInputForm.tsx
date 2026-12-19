// components/preview/shared/SearchInputForm.tsx
//
// Running-app search-input form. Renders one widget per
// `SearchInputDef` mounted at the top of the case list when the
// module's `caseListConfig.searchInputs` is non-empty. The widget
// shape is the same regardless of `input.kind`: a user filling a
// search input doesn't see the simple-vs-advanced distinction; the
// runtime-bindings layer (`composeRuntimeFilter`) handles the
// per-arm value→predicate translation upstream.
//
// The form is fully controlled. `value` flows in from the parent's
// `useState<SearchInputValues>`; local typing buffers in `draft`
// and emits to `onChange` debounced at 300 ms so parent draft state
// stays current without a render per keystroke. When `onSubmit` is
// supplied, the authored button (or Enter) submits the latest local
// draft immediately; the running list does not race the debounce.
//
// Per-type widget dispatch:
//
//   text     → `<Input>` (shadcn Input: Base UI Input under the hood)
//   barcode  → Running as Web Apps, a plain `<Input>`, as Web Apps draws
//              it. Running as Android, `<Input>` + the progressively
//              enhanced camera scanner (`BarcodeScanner`). Manual entry
//              and paste always remain available. Scan appears only when
//              this secure browser exposes both BarcodeDetector and
//              camera capture; unsupported browsers get truthful
//              fallback copy, not a dead button.
//   date     → the shared `DatePicker` (shadcn date-picker composition):
//              value emits as ISO `YYYY-MM-DD` to match the
//              runtime-bindings layer's `parseDateBound` shape.
//   date-range → two `DatePicker`s
//                pickers (one per bound). Values emit under
//                `<name>:from` / `<name>:to`. Either bound may remain
//                as a draft while the worker edits, but Search requires
//                a complete, ordered pair because CommCare serializes
//                daterange as one indivisible answer.

"use client";
import { Icon } from "@iconify/react/offline";
import tablerAlertCircle from "@iconify-icons/tabler/alert-circle";
import tablerSearch from "@iconify-icons/tabler/search";
import {
	Fragment,
	type ReactNode,
	type Ref,
	useCallback,
	useEffect,
	useEffectEvent,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useBuilderLanguage } from "@/components/builder/localization/BuilderLocalizationProvider";
import { choiceKeysForAnswer } from "@/components/preview/shared/multiSelectChoiceKeys";
import { WorkerDatePicker } from "@/components/preview/shared/WorkerDatePicker";
import { Button } from "@/components/shadcn/button";
import { Checkbox } from "@/components/shadcn/checkbox";
import {
	Field,
	FieldDescription,
	FieldError,
	FieldLabel,
} from "@/components/shadcn/field";
import { Input } from "@/components/shadcn/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import {
	type CaseType,
	joinMultiSelectSearchAnswer,
	type SearchInputDef,
	type SearchInputGroup,
	searchInputGroupKeyIdentity,
	splitMultiSelectSearchAnswer,
	type VisibleSearchInputDef,
} from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression/types";
import { searchAddressMatchesBlankPicker } from "@/lib/domain/modules";
import { PLATFORMS } from "@/lib/domain/platforms";
import { searchConditionOf } from "@/lib/domain/searchConditions";
import { PREVIEW_LABEL_RENDERING, PreviewMarkdown } from "@/lib/markdown";
import type { QuestionMessage } from "@/lib/preview/displayMessages";
import {
	PreviewDataRefusal,
	type PreviewDataRefusalReason,
	previewDataRefusalOf,
	readPreviewScreen,
} from "@/lib/preview/engine/dataRefusal";
import {
	awaitsPreviewIdentity,
	type PreviewSearchSessionValues,
} from "@/lib/preview/engine/identity";
import type { LookupChoice } from "@/lib/preview/engine/lookupEvaluation";
import {
	type SearchInputValues,
	searchForBlankKey,
} from "@/lib/preview/engine/runtimeBindings";
import {
	type HeldCheckRefusal,
	heldCheckRefusal,
	type SearchCheckWorld,
} from "@/lib/preview/engine/searchCheckRefusal";
import {
	choiceEditHistory,
	managerChoiceDependencies,
} from "@/lib/preview/engine/searchChoiceReadings";
import {
	searchDraftKey,
	searchDraftPart,
} from "@/lib/preview/engine/searchDraftKeys";
import type {
	PreviewSearchEnvironment,
	SearchScreenXPath,
} from "@/lib/preview/engine/searchExpressionEvaluation";
import {
	searchInputRequiredMarks,
	searchInputRequiredMarksOnDevice,
} from "@/lib/preview/engine/searchInputConstraints";
import {
	androidSelectedRangeDay,
	androidStartingRangeLabel,
	webSearchRangeDraft,
} from "@/lib/preview/engine/searchRangeAnswer";
import {
	applySearchAddressMessage,
	drawnSearchInputs,
	refreshSearchChoices,
	webSearchChoices,
} from "@/lib/preview/engine/searchRunState";
import { useEarlierSearchAnswers } from "@/lib/preview/hooks/useEarlierSearchAnswers";
import {
	effectivePreviewPlatform,
	type PreviewPlatformRules,
	previewPlatformRules,
} from "@/lib/preview/platform";
import { runtimeMessage } from "@/lib/preview/runtimeMessages";
import { AddressEntryField } from "../form/fields/AddressEntryField";
import {
	LookupChoicesEmpty,
	LookupChoicesLoading,
} from "../form/fields/LookupChoiceStates";
import { BarcodeScanner, useBarcodeScanSupport } from "./BarcodeScanner";

function applyRefreshedAddressBlanks(
	candidate: SearchInputValues,
	changes: ReadonlyMap<string, boolean>,
): SearchInputValues {
	if (changes.size === 0) return candidate;
	const next = new Map(candidate);
	for (const [key, checked] of changes) {
		if (checked) next.set(key, "true");
		else next.delete(key);
	}
	return next;
}

function AddressSearchRow({
	input,
	value,
	error,
	onCommit,
	onRestore,
	onBlankChanged,
}: {
	readonly input: Extract<SearchInputDef, { kind: "address" }>;
	readonly value: string;
	readonly error?: string;
	readonly onRestore: (value: string) => void;
	readonly onBlankChanged: (checked: boolean) => void;
	readonly onCommit: (
		value: string,
		message?: QuestionMessage,
	) => Promise<boolean>;
}) {
	const label = useId();
	const [blankChecked, setBlankChecked] = useState(false);
	const [renderVersion, setRenderVersion] = useState(0);
	const selected = useRef<string | undefined>(undefined);
	return (
		<Field data-invalid={error !== undefined}>
			<FieldLabel id={label}>{input.label}</FieldLabel>
			<AddressEntryField
				key={renderVersion}
				context="search"
				field={input}
				state={{
					value,
					touched: error !== undefined,
					valid: error === undefined,
				}}
				labelledBy={label}
				onCommit={async (next, message) => {
					const accepted = await onCommit(next, message);
					if (accepted && message) selected.current = next;
					return accepted;
				}}
			/>
			{input.hint !== undefined && (
				<FieldDescription>{input.hint}</FieldDescription>
			)}
			<FieldError>{error}</FieldError>
			{input.allowBlank && (
				<SearchBlankCheckbox
					input={input}
					checked={blankChecked}
					onChange={(checked) => {
						setBlankChecked(checked);
						onBlankChanged(checked);
						if (selected.current !== undefined) {
							onRestore(selected.current);
							setRenderVersion((current) => current + 1);
						}
					}}
				/>
			)}
		</Field>
	);
}

type SearchInputValidationModule =
	typeof import("@/lib/preview/engine/searchInputValidation");

let searchInputValidationModule:
	| Promise<SearchInputValidationModule>
	| undefined;

/**
 * The exact runtime validator reaches the CSQL wire compiler. Keep that server-
 * sized dependency behind the first Search attempt: rendering or typing in a
 * running-app search form does not need to compile a query, and the resolved
 * module promise makes live follow-up validation synchronous apart from one
 * already-settled microtask.
 */
function loadSearchInputValidation(): Promise<SearchInputValidationModule> {
	searchInputValidationModule ??= import(
		"@/lib/preview/engine/searchInputValidation"
	);
	return searchInputValidationModule;
}

// ── Public surface ──────────────────────────────────────────────────

export interface SearchFormClear {
	clear(alsoSearch: boolean): void;
}

interface SearchInputFormProps {
	readonly clearRef?: Ref<SearchFormClear>;
	/** Accessible name for the search landmark. The running case list passes
	 * the same authored title its visible heading shows. */
	readonly landmarkLabel?: string;
	/** Stable surface identity. Validation feedback belongs to one module and
	 * must not appear pre-emptively after the retained form switches modules. */
	readonly scopeKey?: string;
	/** The module's authored search inputs. Iteration order drives the
	 *  rendered field order; sibling uniqueness is enforced upstream
	 *  at the schema layer. */
	readonly searchInputs: ReadonlyArray<SearchInputDef>;
	readonly searchInputGroups?: readonly SearchInputGroup[];
	/** Keep the Search override distinct so the prompt guards are derived
	 * from the same condition and slot the exported query uses. */
	readonly filter?: Expression;
	readonly searchCondition?: Expression;
	/** The module's case type supplies the expression-evaluation context. */
	readonly caseType: CaseType | undefined;
	/** Session-backed values used by computed search expressions in the exact
	 * exported runtime validation condition. */
	readonly session?: PreviewSearchSessionValues;
	/**
	 * Runs one emitted on-device XPath where a Java Pattern engine is
	 * available (the running app hands it the Search screen's XPath worker).
	 * It judges a pattern-bearing required condition or check; without it
	 * such a constraint is left unjudged, as the server leaves it.
	 */
	readonly evaluateOnDevice?: (xpath: SearchScreenXPath) => Promise<boolean>;
	/** The actual module and held lookup snapshot own every evaluated slot. */
	readonly environment: PreviewSearchEnvironment;
	/** Controlled per-input value bag. `<name>:from` / `<name>:to`
	 *  for range bounds; bare `<name>` otherwise. Mirrors the
	 *  runtime-bindings layer's input-value contract verbatim. */
	readonly value: SearchInputValues;
	/** The manager's raw defaults until the worker edits or submits. */
	readonly openingAnswers?: SearchInputValues;
	/** After a refresh, check the rejected post against the new data. */
	readonly hasPostedErrors?: boolean;
	/** A rejected widget post, or undefined once corrected. */
	readonly onPostErrors?: (
		rejected: SearchInputValues | undefined,
		alreadyPublished?: boolean,
	) => void;
	readonly widgetAnswers?: (
		draft: SearchInputValues,
		cleared?: boolean,
	) => SearchInputValues;
	/** Fired with the new draft bag 300 ms after the user pauses typing. */
	readonly onChange: (next: SearchInputValues) => void;
	/** The pane can close for a refresh, Details or a form menu before
	 * the latest keystroke reaches the run. */
	readonly onInterruptedDraft?: (next: SearchInputValues) => void;
	/** Optional running-app submit action. When present, the form owns the
	 *  button so pressing Enter or clicking submits its latest local draft
	 *  immediately, without waiting for the typing debounce. */
	readonly onSubmit?: (value: SearchInputValues) => void;
	readonly submitLabel?: string;
	/** Project compiler-owned runtime validation copy through the selected locale. */
	readonly localizeValidationMessage?: (source: string) => string;
	/** The platform Preview plays: Android searches whatever the answers, so
	 *  its Search fields are checked for nothing and marked required for
	 *  nothing; it shows no Search field hints; and only Android scans a
	 *  barcode Search field, which Web Apps draws as a plain text box.
	 *  Defaults to the platform an app that runs on both plays. */
	readonly platformRules?: Pick<
		PreviewPlatformRules,
		| "searchFieldChecks"
		| "searchScreenText"
		| "searchAddressPicker"
		| "searchFieldGroups"
		| "barcodeSearchField"
		| "searchAnswerSource"
		| "searchChoiceOrder"
		| "searchForBlank"
		| "searchRangeStartingValue"
		| "searchRangeChosenDay"
		| "hiddenSearchField"
	>;
	/** What the screen shows in place of its fields where a required
	 *  condition or a check reads data the worker's device lacks (a place key
	 *  of a worker assigned nowhere), which a phone refuses as it shows the
	 *  screen. Without it the refusal is thrown for the boundary above. */
	readonly renderRefusal?: (reason: PreviewDataRefusalReason) => ReactNode;
}

const DEFAULT_SEARCH_RULES = previewPlatformRules(
	effectivePreviewPlatform(PLATFORMS, undefined),
);

const DEBOUNCE_MS = 300;

/**
 * Running-app search-input form. Mounts at the top of the case-list
 * screen when the module declares any search inputs; the form is the
 * single point where typed user values flow into the case-list
 * query.
 */
export function SearchInputForm({
	clearRef,
	landmarkLabel = "Search",
	scopeKey = "",
	searchInputs,
	searchInputGroups,
	filter,
	searchCondition,
	caseType,
	session,
	evaluateOnDevice,
	environment,
	value,
	openingAnswers,
	hasPostedErrors = false,
	onPostErrors,
	onChange,
	onInterruptedDraft,
	onSubmit,
	submitLabel = "Search",
	localizeValidationMessage = (source) => source,
	platformRules = DEFAULT_SEARCH_RULES,
	widgetAnswers = (draft) => draft,
	renderRefusal,
}: SearchInputFormProps) {
	const { language } = useBuilderLanguage();
	const [validationState, setValidationState] = useState({
		scopeKey,
		attempted: hasPostedErrors,
		openingBlocked: false,
		errors: new Map<string, string>() as ReadonlyMap<string, string>,
	});
	const validationAttempted =
		validationState.scopeKey === scopeKey && validationState.attempted;
	const submissionErrors =
		validationState.scopeKey === scopeKey
			? validationState.errors
			: new Map<string, string>();
	const validationRequestRef = useRef(0);
	const lastValidatedDraftRef = useRef<SearchInputValues | undefined>(
		undefined,
	);
	const [validating, setValidating] = useState(false);
	const groupPanelPrefix = useId();
	const [groupDisclosures, setGroupDisclosures] = useState<{
		readonly scopeKey: string;
		readonly collapsed: ReadonlySet<string>;
	}>({ scopeKey, collapsed: new Set() });
	const toggleGroup = (identity: string) => {
		setGroupDisclosures((previous) => {
			const collapsed = new Set(
				previous.scopeKey === scopeKey ? previous.collapsed : [],
			);
			if (!collapsed.delete(identity)) collapsed.add(identity);
			return { scopeKey, collapsed };
		});
	};
	/* A check the device could not run at all (a pattern Java refuses, or
	 * the Search worker gone). Distinct from a prompt error: nothing the
	 * worker types repairs it, so it names the builder instead. */
	const [validationFailure, setValidationFailure] = useState<
		{ readonly scopeKey: string; readonly message: string } | undefined
	>(undefined);
	const validationFailureMessage =
		validationFailure?.scopeKey === scopeKey
			? validationFailure.message
			: undefined;
	/* What the screen reads the worker's data from: none while the session
	 * still waits for its worker (`awaitsPreviewIdentity`), whose reads would
	 * be refused for a worker who holds every key they read. */
	const awaitingWorker =
		session !== undefined && awaitsPreviewIdentity(session);
	const readSession = awaitingWorker ? undefined : session;
	// Completing a query rebuilds route data. Keep checks stable unless
	// the earlier answers they read have changed. A withdrawn choice
	// changes the draft separately.
	const condition = searchConditionOf({ filter, searchCondition });
	const earlierSearchAnswers = useEarlierSearchAnswers(
		environment,
		searchInputs,
		session?.keepsSearchAnswersAfterQuery !== false,
		condition,
		false,
	);
	const { doc, moduleUuid, lookup, sessionData, caseDatabase, openingSearch } =
		environment;
	const checkEnvironment = useMemo<PreviewSearchEnvironment>(
		() => ({
			doc,
			moduleUuid,
			lookup,
			sessionData,
			caseDatabase,
			openingSearch,
			earlierSearchAnswers,
		}),
		[
			doc,
			moduleUuid,
			lookup,
			sessionData,
			caseDatabase,
			openingSearch,
			earlierSearchAnswers,
		],
	);
	const judgedWorld = useMemo<SearchCheckWorld>(
		() => ({
			scopeKey,
			searchInputs,
			filter: condition,
			environment: checkEnvironment,
			session,
		}),
		[scopeKey, searchInputs, condition, checkEnvironment, session],
	);
	/* A check that reads data the worker's device lacks (a place key of a
	 * worker assigned nowhere) is Core's refusal of the Search screen, which
	 * the screen shows in place of its fields until what it was judged
	 * against changes: an edit, new lookup data or another worker can give
	 * the device what it lacked, and the fields come back. */
	const [checkRefusal, setCheckRefusal] = useState<HeldCheckRefusal>();

	// `draft` is the form's local-typing buffer. Per-input change
	// handlers update it synchronously so the rendered inputs stay
	// responsive; one debounced effect emits upward.
	const [sourceDraft, setDraft] = useState<SearchInputValues>(value);
	// A local edit replaces the opening response before the debounce fires.
	// When the parent acknowledges it, the run retires openingAnswers even
	// if the worker has already returned every widget to its initial value.
	const opening =
		sourceDraft === value &&
		(!validationAttempted || validationState.openingBlocked)
			? openingAnswers
			: undefined;
	// A worker edit carries explicit answers only. Materialize the remaining
	// hidden widgets for this opening's choices, checks and post. Copying a
	// seed into the draft would pin it across a table or identity refresh.
	const widgets = useMemo(
		() => widgetAnswers(sourceDraft),
		[sourceDraft, widgetAnswers],
	);
	const androidChoices = useMemo(
		() =>
			platformRules.searchAnswerSource === "manager"
				? managerChoiceDependencies(searchInputs)
				: undefined,
		[platformRules.searchAnswerSource, searchInputs],
	);
	const choicesRead = useMemo(
		() =>
			readPreviewScreen(() =>
				readSession === undefined
					? {
							answers: widgets,
							choices: new Map<string, readonly LookupChoice[] | undefined>(),
						}
					: refreshSearchChoices(
							searchInputs,
							opening ?? widgets,
							readSession,
							opening ? { ...environment, openingSearch: true } : environment,
							platformRules.searchChoiceOrder,
						),
			),
		[
			searchInputs,
			widgets,
			readSession,
			environment,
			opening,
			platformRules.searchChoiceOrder,
		],
	);
	// The manager already checked the starting selection when it opened.
	// Copying its answers into the widgets would restore saved addresses
	// that Web Apps leaves out of a manual submission.
	if (
		!opening &&
		choicesRead.kind === "read" &&
		choicesRead.value.answers !== widgets
	) {
		// Choice repair can remove or normalize a selection. Keep the hidden
		// values the worker cleared or received from an address picker.
		const repaired = choicesRead.value.answers;
		setDraft(
			widgets === sourceDraft
				? repaired
				: new Map([...repaired].filter(([key]) => sourceDraft.has(key))),
		);
	}
	const [addressScope, setAddressScope] = useState<{
		readonly key: string;
		readonly values: ReadonlyMap<string, string>;
	}>({ key: scopeKey, values: new Map() });
	const [addressReset, setAddressReset] = useState(0);
	// A picker updates connected models first. Web Apps reads the visible
	// checkbox after a response repaints the receiver's choices or its error.
	const pendingAddressBlanks = useRef({
		scope: scopeKey,
		values: new Map<string, boolean>(),
		typed: new Set<string>(),
	});
	const addressBlanks = () => {
		if (pendingAddressBlanks.current.scope !== scopeKey)
			pendingAddressBlanks.current = {
				scope: scopeKey,
				values: new Map(),
				typed: new Set(),
			};
		return pendingAddressBlanks.current;
	};
	const changeAddressBlank = (
		source: SearchInputDef["uuid"],
		checked: boolean,
	) => {
		const { values } = addressBlanks();
		for (const input of searchInputs) {
			if (input.kind === "address" || input.allowBlank !== true) continue;
			if (
				searchAddressMatchesBlankPicker(
					input.addressReceiver,
					searchInputs,
					source,
				)
			)
				values.set(searchForBlankKey(input.name), checked);
		}
	};
	const readRefreshedAddressBlanks = () => {
		const applied = new Map<string, boolean>();
		const { values } = addressBlanks();
		if (!values.size || choicesRead.kind !== "read") return applied;
		for (const input of searchInputs) {
			const key = searchForBlankKey(input.name);
			const blank = values.get(key);
			if (
				blank === undefined ||
				choicesRead.value.choices.get(input.uuid) === undefined
			)
				continue;
			applied.set(key, blank);
		}
		return applied;
	};
	const previousValidation = useRef(validationState);
	// Repainting a checkbox after a validation response does not fire the
	// receiver's change event. Keep the current error until the next action.
	const addressRepaint = useRef<SearchInputValues | undefined>(undefined);
	useEffect(() => {
		const before = previousValidation.current;
		previousValidation.current = validationState;
		const pending = pendingAddressBlanks.current;
		if (
			before === validationState ||
			!pending.values.size ||
			pending.scope !== scopeKey ||
			before.scopeKey !== scopeKey ||
			validationState.scopeKey !== scopeKey
		)
			return;
		const changes = new Map<string, boolean>();
		for (const [key, checked] of pending.values) {
			const field = searchDraftPart(key)?.name;
			if (
				field !== undefined &&
				before.errors.get(field) !== validationState.errors.get(field) &&
				(sourceDraft.get(key) === "true") !== checked
			)
				changes.set(key, checked);
		}
		if (changes.size === 0) return;
		const refreshed = applyRefreshedAddressBlanks(sourceDraft, changes);
		addressRepaint.current = refreshed;
		setDraft(refreshed);
	}, [scopeKey, sourceDraft, validationState]);
	const displayed = useMemo<ReturnType<typeof webSearchRangeDraft>>(
		() =>
			platformRules.searchRangeStartingValue === "date-picker"
				? webSearchRangeDraft(searchInputs, widgets)
				: { draft: widgets },
		[platformRules.searchRangeStartingValue, searchInputs, widgets],
	);
	const draft = displayed.draft;
	// A parent render can replace these callbacks without retiring a check
	// or restarting the typing delay.
	// A slow rejection may return the exact widgets already published
	// by the typing delay. A normalized answer is a different post.
	const publishedWidgets = useRef<SearchInputValues | undefined>(undefined);
	const onChangeRef = useRef({
		onChange,
		onInterruptedDraft,
		onPostErrors,
		widgets,
	});
	useLayoutEffect(() => {
		onChangeRef.current = {
			onChange,
			onInterruptedDraft,
			onPostErrors,
			widgets,
		};
	}, [onChange, onInterruptedDraft, onPostErrors, widgets]);
	// Capture earlier answers when the worker presses Search. Resolving an
	// older request can rebuild them without changing this draft or its choices.
	const judgeSubmission = useCallback(
		async (
			candidate: SearchInputValues,
			submissionEnvironment: PreviewSearchEnvironment,
			action: "submit" | "clear" | "correction",
		) => {
			const quiet = action === "clear";
			const request = ++validationRequestRef.current;
			const superseded = () => request !== validationRequestRef.current;
			const caseListConfig = {
				columns: [],
				listColumnOrder: [],
				detailColumnOrder: [],
				searchInputs: [...searchInputs],
				...(filter !== undefined ? { filter } : {}),
				...(searchCondition !== undefined ? { searchCondition } : {}),
			};
			let result: Awaited<
				ReturnType<SearchInputValidationModule["manualSearchSubmission"]>
			>;
			try {
				const validation = await loadSearchInputValidation();
				if (superseded()) return undefined;
				result = await validation.manualSearchSubmission(
					platformRules,
					caseListConfig,
					caseType?.name,
					candidate,
					session,
					submissionEnvironment,
					{
						evaluateOnDevice,
						language,
						openingAnswers: quiet ? undefined : opening,
					},
				);
			} catch (error) {
				// A rejection from a request a later draft has already superseded
				// says nothing about the draft on screen: a retired worker runtime
				// or a slow pattern evaluation must not paint a failure over a
				// newer draft that judged clean.
				if (superseded()) return undefined;
				lastValidatedDraftRef.current = draft;
				const refused = previewDataRefusalOf(error);
				if (refused !== undefined) {
					setCheckRefusal({ world: judgedWorld, reason: refused.reason });
					return undefined;
				}
				setValidationFailure({
					scopeKey,
					message: searchCheckFailureMessage(error),
				});
				return undefined;
			}
			if (superseded()) return undefined;
			const { errors, openingBlocked } = result;
			if (platformRules.searchFieldChecks && !openingBlocked) {
				if (action === "submit" && errors.size > 0)
					onChangeRef.current.onPostErrors?.(
						result.values,
						publishedWidgets.current === result.values,
					);
				else if (action === "correction" && errors.size === 0)
					onChangeRef.current.onPostErrors?.(undefined);
			}
			lastValidatedDraftRef.current = draft;
			setValidationFailure(undefined);
			setCheckRefusal(undefined);
			/* A quiet judgment (the search Web Apps runs after Clear) paints
			 * nothing: Web Apps' `query.js::updateSearchResults` skips the
			 * request while a required field is blank and shows no error, and
			 * Clear has already removed every earlier one. */
			setValidationState(
				quiet
					? {
							scopeKey,
							attempted: false,
							openingBlocked: false,
							errors: new Map(),
						}
					: { scopeKey, attempted: errors.size > 0, openingBlocked, errors },
			);
			return result;
		},
		[
			caseType?.name,
			draft,
			language,
			opening,
			evaluateOnDevice,
			filter,
			searchCondition,
			judgedWorld,
			platformRules,
			scopeKey,
			searchInputs,
			session,
		],
	);

	// Only Search is disabled during a check. An edit or a replacement
	// opening retires the pending press as soon as the new inputs commit,
	// even before the first error, when no correction check will follow.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a request belongs to the draft, opening and device inputs captured by judgeSubmission.
	useLayoutEffect(() => {
		setValidating(false);
		return () => {
			validationRequestRef.current += 1;
		};
	}, [judgeSubmission, choicesRead.kind]);

	// Once feedback is visible, keep it in step with the corrected draft. This
	// path runs only after the worker has attempted Search; ordinary typing pays
	// no CSQL compilation cost.
	const correctionEnvironment = useEffectEvent(() => environment);
	useEffect(() => {
		if (
			awaitingWorker ||
			!validationAttempted ||
			addressRepaint.current === sourceDraft ||
			lastValidatedDraftRef.current === draft
		) {
			return;
		}
		void judgeSubmission(draft, correctionEnvironment(), "correction");
	}, [
		awaitingWorker,
		draft,
		judgeSubmission,
		sourceDraft,
		validationAttempted,
	]);

	/* Which prompts are required right now. The scalar thread judges every
	 * condition it can; a pattern-bearing one is judged in the Search
	 * worker against the same draft, and shows no mark until that verdict
	 * lands (never a guess). */
	const markAnswers = opening ?? draft;
	const markEnvironment = useMemo(
		() =>
			opening
				? { ...checkEnvironment, openingSearch: true as const }
				: checkEnvironment,
		[checkEnvironment, opening],
	);
	const requiredRead = useMemo(
		() =>
			readPreviewScreen(() =>
				readSession === undefined
					? undefined
					: searchInputRequiredMarks(
							platformRules,
							searchInputs,
							markAnswers,
							readSession,
							markEnvironment,
						),
			),
		[markAnswers, markEnvironment, platformRules, searchInputs, readSession],
	);
	const requiredMarks =
		requiredRead.kind === "read" ? requiredRead.value : undefined;
	const [deviceMarks, setDeviceMarks] = useState<
		| {
				readonly draft: SearchInputValues;
				readonly environment: typeof markEnvironment;
				readonly marks: ReadonlyMap<string, boolean>;
		  }
		| undefined
	>(undefined);
	const needsDeviceMarks =
		requiredMarks !== undefined &&
		[...requiredMarks.values()].some((mark) => mark === undefined);
	useEffect(() => {
		if (
			!needsDeviceMarks ||
			readSession === undefined ||
			evaluateOnDevice === undefined
		) {
			return;
		}
		let cancelled = false;
		void searchInputRequiredMarksOnDevice(
			platformRules,
			searchInputs,
			markAnswers,
			readSession,
			markEnvironment,
			{ evaluateOnDevice },
		).then(
			(marks) => {
				if (!cancelled)
					setDeviceMarks({
						draft: markAnswers,
						environment: markEnvironment,
						marks,
					});
			},
			() => {
				/* Left unmarked; the submit path reports the failure. */
			},
		);
		return () => {
			cancelled = true;
		};
	}, [
		evaluateOnDevice,
		markAnswers,
		markEnvironment,
		needsDeviceMarks,
		platformRules,
		readSession,
		searchInputs,
	]);
	const requiredNow = (input: VisibleSearchInputDef): boolean =>
		requiredMarks?.get(input.name) ??
		(deviceMarks?.draft === markAnswers &&
		deviceMarks.environment === markEnvironment
			? deviceMarks.marks.get(input.name)
			: undefined) ??
		false;

	// `lastEmittedRef` carries the value most recently treated as
	// "already emitted" by the form. Two writes land here:
	//   - The sync effect below stamps the parent's incoming `value`
	//     when an external update lands. Without that stamp the
	//     debounce effect would re-emit a fresh-reference Map the
	//     parent just pushed in (the realistic shape: parent calls
	//     `setValues(new Map(...))`), echoing parent updates back as
	//     user typing.
	//   - The debounce effect stamps the draft right before invoking
	//     `onChangeRef.current.onChange(draft)` so the parent's controlled
	//     echo doesn't trigger a second emission.
	const lastEmittedRef = useRef<SearchInputValues>(value);
	// Android builds its checkboxes once per opening, including when
	// restoring a saved Search. A draft acknowledgement keeps that opening.
	const [checkboxReload, setCheckboxReload] = useState(0);
	const checkboxOpening = useMemo(
		() =>
			platformRules.searchAnswerSource === "manager"
				? {
						judgedWorld,
						language,
						profile: environment.installationProfileUuid,
						checkboxReload,
					}
				: undefined,
		[
			platformRules.searchAnswerSource,
			judgedWorld,
			language,
			environment.installationProfileUuid,
			checkboxReload,
		],
	);

	// Sync external `value` changes into the local draft AND stamp
	// `lastEmittedRef` so the debounce effect's "draft already
	// emitted" guard recognizes the new reference and skips
	// scheduling. Without the stamp the parent's own `setValues(...)`
	// call would loop back through this form as a synthetic emission
	// 300 ms later.
	useLayoutEffect(() => {
		if (value !== lastEmittedRef.current) {
			lastEmittedRef.current = value;
			// A press before the typing delay can return the same widgets.
			if (value !== onChangeRef.current.widgets)
				setCheckboxReload((previous) => previous + 1);
			setDraft(value);
		}
	}, [value]);

	// Debounced upward emission. The cleanup-on-deps-change pattern
	// resets the timer on every keystroke (each render that mutates
	// `draft` reschedules): exactly the per-keystroke debounce
	// contract. Cleanup on unmount drops any pending fire so the
	// form doesn't emit after teardown.
	useEffect(() => {
		// Skip when `draft` is the same reference as the last upward
		// emission OR the most recent external value. Either way, no
		// real user change occurred: emitting again would loop.
		if (sourceDraft === lastEmittedRef.current) return;
		const handle = setTimeout(() => {
			// A fast response can acknowledge this same draft without
			// replacing its Map, leaving the original timer armed.
			if (sourceDraft === lastEmittedRef.current) return;
			lastEmittedRef.current = sourceDraft;
			publishedWidgets.current = onChangeRef.current.widgets;
			onChangeRef.current.onChange(sourceDraft);
		}, DEBOUNCE_MS);
		return () => {
			clearTimeout(handle);
			// Cleanup also runs on the next keystroke. Only the owning
			// run knows if a refresh or a covering screen interrupted it.
			if (sourceDraft !== lastEmittedRef.current)
				onChangeRef.current.onInterruptedDraft?.(sourceDraft);
		};
	}, [sourceDraft]);

	// One mutator routed through every per-input change handler.
	// Empty values delete the key: the runtime-bindings layer
	// short-circuits absent and empty alike, so dropping the key
	// keeps the emitted map tight + avoids spurious entries that
	// would only ever evaluate to "no clause" downstream.
	const setKey = (key: string, next: string, discard?: string) => {
		const pending = addressBlanks();
		const changed = searchInputs.find((input) => input.name === key);
		const typed =
			changed !== undefined &&
			"type" in changed &&
			(changed.type === "text" || changed.type === "barcode");
		if (typed && pending.values.size > 0) pending.typed.add(key);
		if (!typed && searchDraftPart(key)?.part === "blank")
			pending.values.delete(key);
		const refreshed = typed
			? new Map<string, boolean>()
			: readRefreshedAddressBlanks();
		setDraft((prev) => {
			const updated = new Map(
				platformRules.searchRangeStartingValue === "date-picker"
					? webSearchRangeDraft(searchInputs, prev).draft
					: prev,
			);
			if (androidChoices) {
				if (androidChoices.controls.has(key) && (prev.get(key) ?? "") === next)
					return prev;
				choiceEditHistory(androidChoices, prev)(prev, updated, key);
			}
			if (discard !== undefined) {
				updated.delete(discard);
				const part = searchDraftPart(discard);
				if (part?.part === "starting")
					updated.delete(searchDraftKey(part.name, "opening"));
			}
			if (next === "") {
				updated.delete(key);
			} else {
				updated.set(key, next);
			}
			return applyRefreshedAddressBlanks(updated, refreshed);
		});
	};
	const finishTyping = (name: string) => {
		if (!addressBlanks().typed.delete(name)) return;
		const refreshed = readRefreshedAddressBlanks();
		if (refreshed.size > 0)
			setDraft((previous) => applyRefreshedAddressBlanks(previous, refreshed));
	};
	const setAddress = (
		source: Extract<SearchInputDef, { kind: "address" }>,
		value: string,
		message?: QuestionMessage,
	) => {
		setAddressScope((previous) => {
			const values = new Map(previous.key === scopeKey ? previous.values : []);
			if (value === "") values.delete(source.uuid);
			else values.set(source.uuid, value);
			return { key: scopeKey, values };
		});
		// Web Apps emits nothing when the worker types after selecting an
		// address. A pick and an explicit clear publish one update.
		if (message === undefined) return;
		const refreshed = readRefreshedAddressBlanks();
		setDraft((previous) => {
			const applied = applySearchAddressMessage(
				previous,
				searchInputs,
				source.uuid,
				message,
				choicesRead.kind === "read" ? choicesRead.value.choices : undefined,
				platformRules,
			);
			return applied.changedField
				? applyRefreshedAddressBlanks(applied.answers, refreshed)
				: applied.answers;
		});
	};
	const submit = async (quiet = false) => {
		if (onSubmit === undefined || awaitingWorker) return;
		setValidating(true);
		// Only the newest validation can retire the busy state.
		const judged = judgeSubmission(
			draft,
			environment,
			quiet ? "clear" : "submit",
		);
		const request = validationRequestRef.current;
		try {
			const result = await judged;
			if (request === validationRequestRef.current && result?.errors.size === 0)
				onSubmit(result.values);
		} finally {
			if (request === validationRequestRef.current) setValidating(false);
		}
	};
	// Clear also resets the parent's run. Wait for that controlled draft
	// to reach the widgets before judging it, so its own acknowledgement
	// cannot retire the quiet search.
	const searchOnClear = useRef(false);
	const submitCleared = useEffectEvent(() => submit(true));
	useLayoutEffect(() => {
		if (!searchOnClear.current || sourceDraft !== lastEmittedRef.current)
			return;
		searchOnClear.current = false;
		void submitCleared();
	}, [sourceDraft]);
	useImperativeHandle(clearRef, () => ({
		clear(alsoSearch) {
			validationRequestRef.current += 1;
			searchOnClear.current = alsoSearch;
			const cleared = widgetAnswers(new Map(), true);
			lastEmittedRef.current = cleared;
			setDraft(cleared);
			setAddressScope({ key: scopeKey, values: new Map() });
			addressBlanks().values.clear();
			addressBlanks().typed.clear();
			setAddressReset((previous) => previous + 1);
			lastValidatedDraftRef.current = undefined;
			setValidationState({
				scopeKey,
				attempted: false,
				openingBlocked: false,
				errors: new Map(),
			});
			setCheckRefusal(undefined);
			setValidationFailure(undefined);
			setValidating(false);
		},
	}));
	const submitAvailable = onSubmit !== undefined;

	const visibleInputs = drawnSearchInputs(searchInputs, platformRules);

	const visibleById = new Map(
		visibleInputs.map((input) => [input.uuid, input]),
	);
	const groups: (SearchInputGroup & { inputs: SearchInputDef[] })[] = [];
	if (platformRules.searchFieldGroups && searchInputGroups !== undefined) {
		const headings = new Map(
			searchInputGroups.map((group) => [group.uuid, group]),
		);
		for (const input of searchInputs) {
			const heading =
				input.group === undefined ? undefined : headings.get(input.group);
			if (heading === undefined) continue;
			const previous = groups.at(-1);
			if (
				previous !== undefined &&
				searchInputGroupKeyIdentity(previous) ===
					searchInputGroupKeyIdentity(heading)
			)
				previous.inputs.push(input);
			else groups.push({ ...heading, inputs: [input] });
		}
	}
	// A hidden-only Web Apps form still submits and reports errors.
	// Never leave an empty search landmark when there's no action.
	const showCard = visibleInputs.length > 0 || groups.length > 0;
	if (
		!showCard &&
		(!submitAvailable ||
			!searchInputs.length ||
			!platformRules.searchFieldChecks)
	)
		return null;

	const refusalReason = displayed.unavailable
		? { kind: "unreadable-starting-range" as const, ...displayed.unavailable }
		: requiredRead.kind === "refused"
			? requiredRead.refusal.reason
			: choicesRead.kind === "refused"
				? choicesRead.refusal.reason
				: heldCheckRefusal(checkRefusal, judgedWorld);
	if (refusalReason !== undefined) {
		if (renderRefusal === undefined)
			throw new PreviewDataRefusal(refusalReason);
		return renderRefusal(refusalReason);
	}

	const fieldError = (input: SearchInputDef) => {
		if (!validationAttempted) return undefined;
		const source = submissionErrors.get(input.name);
		// A requirement with no message still marks the field invalid.
		// Web Apps reads HQ's no-break space as a message (query.js::getError).
		return source === undefined || source === ""
			? source
			: localizeValidationMessage(source);
	};
	const groupCollapsed = (group: SearchInputGroup) =>
		group.label.trim() !== "" &&
		groupDisclosures.scopeKey === scopeKey &&
		groupDisclosures.collapsed.has(searchInputGroupKeyIdentity(group));
	// Web Apps lists invalid prompts even when their row is out of view
	// (query.js::displayErrors). Keep each error in one visible place.
	const collapsedFields = new Map<string, string>();
	if (validationAttempted && submissionErrors.size > 0) {
		for (const group of groups) {
			if (!groupCollapsed(group)) continue;
			for (const input of group.inputs) {
				if (visibleById.has(input.uuid) && submissionErrors.has(input.name))
					collapsedFields.set(input.name, group.label);
			}
		}
	}
	const summaryErrors =
		validationAttempted && submissionErrors.size > 0
			? searchInputs.filter(
					(input) =>
						submissionErrors.has(input.name) &&
						(!visibleById.has(input.uuid) || collapsedFields.has(input.name)),
				)
			: [];

	const rowError = (input: SearchInputDef) =>
		collapsedFields.has(input.name) ? undefined : fieldError(input);
	const renderInput = (input: SearchInputDef) =>
		input.kind === "hidden" ? (
			<TextRow
				key={input.uuid}
				label={input.label}
				name={input.name}
				value={draft.get(input.name) ?? ""}
				onChange={(next) => setKey(input.name, next)}
				error={rowError(input)}
			/>
		) : input.kind === "address" ? (
			<AddressSearchRow
				key={JSON.stringify([scopeKey, addressReset, input.uuid])}
				input={input}
				error={rowError(input)}
				value={
					addressScope.key === scopeKey
						? (addressScope.values.get(input.uuid) ?? "")
						: ""
				}
				onRestore={(value) => setAddress(input, value)}
				onBlankChanged={(checked) => changeAddressBlank(input.uuid, checked)}
				onCommit={async (value, message) => {
					setAddress(input, value, message);
					return true;
				}}
			/>
		) : (
			<SearchInputRow
				key={input.uuid}
				input={input}
				draft={draft}
				startingLabel={displayed.labels?.get(input.name)}
				setKey={setKey}
				utcMidnightDays={platformRules.searchRangeChosenDay === "utc-midnight"}
				showHint={platformRules.searchScreenText}
				choiceOrder={platformRules.searchChoiceOrder}
				checkboxOpening={checkboxOpening}
				offerBlank={platformRules.searchForBlank}
				scanBarcode={platformRules.barcodeSearchField === "scan-or-text"}
				required={requiredNow(input)}
				choices={
					choicesRead.kind === "read"
						? choicesRead.value.choices.get(input.uuid)
						: undefined
				}
				error={rowError(input)}
			/>
		);

	return (
		<search aria-label={landmarkLabel}>
			<form
				onBlur={(event) => {
					if (event.target instanceof HTMLInputElement)
						finishTyping(event.target.name);
				}}
				onSubmit={async (event) => {
					event.preventDefault();
					if (!submitAvailable || validating || awaitingWorker) return;
					await submit();
				}}
			>
				<div
					data-search-input-card
					hidden={!showCard}
					className="rounded-lg border border-border bg-card/30 p-4"
				>
					<div className="flex flex-col gap-4">
						{groups.length === 0
							? visibleInputs.map(renderInput)
							: groups.map((group) => {
									const fields = group.inputs.map(({ uuid }) => {
										const input = visibleById.get(uuid);
										return input === undefined ? null : renderInput(input);
									});
									if (group.label.trim() === "")
										return (
											<Fragment key={group.inputs[0].uuid}>{fields}</Fragment>
										);
									const identity = searchInputGroupKeyIdentity(group);
									const collapsed = groupCollapsed(group);
									const panel = `${groupPanelPrefix}-${group.inputs[0].uuid}`;
									return (
										<div
											key={group.inputs[0].uuid}
											className="rounded-lg border border-border p-3"
										>
											<button
												type="button"
												aria-expanded={!collapsed}
												aria-controls={panel}
												className="w-full cursor-pointer text-left font-semibold"
												onClick={() => toggleGroup(identity)}
											>
												<PreviewMarkdown rendering={PREVIEW_LABEL_RENDERING}>
													{group.label}
												</PreviewMarkdown>
											</button>
											<div id={panel} hidden={collapsed}>
												<div className="mt-3 flex flex-col gap-4">{fields}</div>
											</div>
										</div>
									);
								})}
					</div>
				</div>
				{validationFailureMessage === undefined && summaryErrors.length > 0 && (
					<div role="alert" className="mt-3 text-sm text-destructive">
						<p>{runtimeMessage(language, "searchNeedsAttention")}</p>
						<ul className="mt-1 space-y-1">
							{summaryErrors.map((input) => {
								const group = collapsedFields.get(input.name);
								return (
									<li key={input.uuid}>
										<strong className="block">
											{input.label.trim() || input.name}
										</strong>
										{fieldError(input)}
										{group === undefined ? (
											<p>
												{runtimeMessage(language, "searchReviewHiddenField")}
											</p>
										) : (
											<p>
												{runtimeMessage(language, "searchReviewGroup")} “
												<PreviewMarkdown
													rendering={PREVIEW_LABEL_RENDERING}
													inline
												>
													{group}
												</PreviewMarkdown>
												”.
											</p>
										)}
									</li>
								);
							})}
						</ul>
					</div>
				)}
				{validationFailureMessage !== undefined && (
					<p
						role="alert"
						data-search-check-failure
						className="mt-3 flex items-start gap-2 text-sm text-destructive"
					>
						<Icon
							icon={tablerAlertCircle}
							width="16"
							height="16"
							className="mt-0.5 shrink-0"
						/>
						<span>{validationFailureMessage}</span>
					</p>
				)}
				{submitAvailable && (
					<Button
						type="submit"
						data-search-submit
						disabled={validating}
						aria-busy={validating}
						className={`${showCard || summaryErrors.length || validationFailureMessage !== undefined ? "mt-4" : ""} h-auto min-h-11 w-full whitespace-normal break-words rounded-md bg-pv-accent px-4 py-2.5 text-center text-sm font-semibold text-nova-void not-disabled:hover:bg-pv-accent not-disabled:hover:brightness-110`}
					>
						<Icon icon={tablerSearch} width="15" height="15" />
						{submitLabel}
					</Button>
				)}
			</form>
		</search>
	);
}

// ── Per-row renderer ───────────────────────────────────────────────

/**
 * The sentence shown when a check could not be judged at all. The device
 * refuses a pattern Java cannot compile (the builder cannot compile Java
 * patterns, so this is where an author first learns of one), and the
 * Search worker can be unavailable; neither is the worker's to repair.
 */
function searchCheckFailureMessage(error: unknown): string {
	const detail =
		error instanceof Error && error.message !== "" ? ` (${error.message})` : "";
	return `Nova couldn't run one of this search's checks${detail}. Open the field's required condition or check in the builder and fix its pattern`;
}

interface SearchInputRowProps {
	readonly choiceOrder: PreviewPlatformRules["searchChoiceOrder"];
	readonly checkboxOpening?: object;
	readonly input: VisibleSearchInputDef;
	readonly draft: SearchInputValues;
	readonly startingLabel?: string;
	readonly setKey: (key: string, next: string, discard?: string) => void;
	/** Android shows no Search field hints (`searchScreenText`). */
	readonly showHint: boolean;
	/** Android's range picker gives each chosen day as UTC midnight
	 *  (`searchRangeChosenDay`). */
	readonly utcMidnightDays: boolean;
	/** Android scans a barcode Search field; Web Apps draws a text box. */
	readonly scanBarcode: boolean;
	/** Web Apps offers to search for blank under a field that allows it;
	 *  Android shows the field alone (`searchForBlank`). */
	readonly offerBlank: boolean;
	/** Required right now; the label carries the mark. */
	readonly required: boolean;
	/** A choice prompt's live rows; `undefined` while they load. */
	readonly choices: readonly LookupChoice[] | undefined;
	readonly error: string | undefined;
}

/**
 * One Search field: its widget, and under it, where the field allows it and
 * the platform draws it, Web Apps' "Include results where … is blank" box
 * (`query/item.html`). The box is its own answer (`searchForBlankKey`), so a
 * worker can tick it with the field empty, as Web Apps sends a blank alone.
 */
function SearchInputRow(props: SearchInputRowProps) {
	const { input, draft, setKey, offerBlank } = props;
	const widget = <SearchInputWidget {...props} />;
	if (!offerBlank || input.allowBlank !== true) return widget;
	const blankKey = searchForBlankKey(input.name);
	return (
		<div className="flex flex-col gap-2">
			{widget}
			<SearchBlankCheckbox
				input={input}
				checked={draft.get(blankKey) === "true"}
				onChange={(checked) => setKey(blankKey, checked ? "true" : "")}
			/>
		</div>
	);
}

function SearchBlankCheckbox({
	input,
	checked,
	onChange,
}: {
	readonly input: Pick<SearchInputDef, "name" | "label">;
	readonly checked: boolean;
	readonly onChange: (checked: boolean) => void;
}) {
	const { language } = useBuilderLanguage();
	const id = useId();
	return (
		<label
			htmlFor={id}
			className="flex cursor-pointer items-center gap-2 text-sm text-nova-text"
		>
			<Checkbox
				id={id}
				data-search-for-blank={input.name}
				checked={checked}
				onCheckedChange={onChange}
			/>
			{runtimeMessage(language, "searchForBlank", {
				label: input.label || input.name,
			})}
		</label>
	);
}

/**
 * Resolves the input's effective widget shape and dispatches the
 * matching control. The widget shape is the same regardless of
 * `input.kind`: the simple/advanced distinction only affects how
 * the value flows into the predicate, which the runtime-bindings
 * layer owns.
 */
function SearchInputWidget({
	input,
	draft,
	startingLabel,
	setKey,
	showHint,
	utcMidnightDays,
	scanBarcode,
	required,
	choiceOrder,
	checkboxOpening,
	choices: rows,
	error,
}: SearchInputRowProps) {
	const choices = useMemo(
		() => (rows && choiceOrder === "values" ? webSearchChoices(rows) : rows),
		[choiceOrder, rows],
	);
	const chrome = {
		label: input.label,
		hint: showHint ? input.hint : undefined,
		required,
	};
	switch (input.type) {
		case "text":
			return (
				<TextRow
					{...chrome}
					name={input.name}
					value={draft.get(input.name) ?? ""}
					onChange={(next) => setKey(input.name, next)}
					error={error}
				/>
			);
		case "barcode":
			return scanBarcode ? (
				<BarcodeRow
					{...chrome}
					name={input.name}
					value={draft.get(input.name) ?? ""}
					onChange={(next) => setKey(input.name, next)}
					error={error}
				/>
			) : (
				<TextRow
					{...chrome}
					name={input.name}
					value={draft.get(input.name) ?? ""}
					onChange={(next) => setKey(input.name, next)}
					error={error}
				/>
			);
		case "date":
			return (
				<DatePopoverField
					{...chrome}
					value={draft.get(input.name) ?? ""}
					onChange={(next) => setKey(input.name, next)}
					error={error}
				/>
			);
		case "date-range":
			return (
				<DateRangeRow
					{...chrome}
					fromValue={draft.get(searchDraftKey(input.name, "from")) ?? ""}
					toValue={draft.get(searchDraftKey(input.name, "to")) ?? ""}
					startingText={
						startingLabel ??
						(!draft.has(searchDraftKey(input.name, "from"))
							? androidStartingRangeLabel(
									draft.get(searchDraftKey(input.name, "starting")),
								)
							: undefined)
					}
					onChangeFrom={(next) =>
						setKey(
							searchDraftKey(input.name, "from"),
							utcMidnightDays ? androidSelectedRangeDay(next) : next,
							searchDraftKey(input.name, "starting"),
						)
					}
					onChangeTo={(next) =>
						setKey(
							searchDraftKey(input.name, "to"),
							utcMidnightDays ? androidSelectedRangeDay(next) : next,
							searchDraftKey(input.name, "starting"),
						)
					}
					error={error}
				/>
			);
		case "select":
			return (
				<SelectRow
					{...chrome}
					name={input.name}
					value={draft.get(input.name) ?? ""}
					choices={choices}
					onChange={(next) => setKey(input.name, next)}
					error={error}
				/>
			);
		case "multi-select":
			return (
				<MultipleChoiceList
					{...chrome}
					name={input.name}
					value={draft.get(input.name) ?? ""}
					choices={choices}
					onChange={(next) => setKey(input.name, next)}
					error={error}
				/>
			);
		case "checkboxes":
			return (
				<MultiSelectRow
					{...chrome}
					opening={checkboxOpening}
					name={input.name}
					value={draft.get(input.name) ?? ""}
					choices={choices}
					onChange={(next) => setKey(input.name, next)}
					error={error}
				/>
			);
	}
}

// ── Shared prompt chrome ───────────────────────────────────────────

interface PromptChrome {
	readonly label: string;
	/** Authored help under the label, the `<hint>` the device shows. */
	readonly hint?: string;
	/** Required right now; marks the label the way form questions are marked. */
	readonly required?: boolean;
}

function PromptLabelText({
	label,
	required,
}: Pick<PromptChrome, "label" | "required">) {
	const { language } = useBuilderLanguage();
	return (
		<>
			{label}
			{required ? (
				<>
					<span aria-hidden="true" className="shrink-0 text-xs text-nova-rose">
						*
					</span>
					<span className="sr-only">
						{" "}
						{runtimeMessage(language, "requiredLabel")}
					</span>
				</>
			) : null}
		</>
	);
}

function PromptHint({
	id,
	hint,
}: {
	readonly id: string;
	readonly hint?: string;
}) {
	if (hint === undefined) return null;
	return <FieldDescription id={id}>{hint}</FieldDescription>;
}

/** `aria-describedby` over the hint and error ids that are present. */
function describedBy(
	hintId: string,
	hint: string | undefined,
	errorId: string,
	error: string | undefined,
): string | undefined {
	const ids = [
		...(hint === undefined ? [] : [hintId]),
		...(error === undefined || error === "" ? [] : [errorId]),
	];
	return ids.length === 0 ? undefined : ids.join(" ");
}

// ── Per-widget rows ────────────────────────────────────────────────

interface TextRowProps extends PromptChrome {
	readonly name: string;
	readonly value: string;
	readonly onChange: (next: string) => void;
	readonly error?: string;
}

/**
 * Text-input row. Used for text inputs and every fallback arm of the
 * select dispatch. Barcode has a separate row because it adds a
 * feature-detected scanner without changing the underlying string value.
 */
function TextRow({
	name,
	label,
	hint,
	required,
	value,
	onChange,
	error,
}: TextRowProps) {
	const id = useId();
	const errorId = `${id}-error`;
	const hintId = `${id}-hint`;
	return (
		<Field data-invalid={error !== undefined}>
			<FieldLabel htmlFor={id}>
				<PromptLabelText label={label} required={required} />
			</FieldLabel>
			<PromptHint id={hintId} hint={hint} />
			<Input
				id={id}
				name={name}
				type="text"
				value={value}
				onChange={(e) => onChange(e.target.value)}
				aria-invalid={error !== undefined}
				aria-describedby={describedBy(hintId, hint, errorId, error)}
				className="min-h-11"
				autoComplete="off"
				data-1p-ignore
			/>
			<FieldError id={errorId}>{error}</FieldError>
		</Field>
	);
}

type BarcodeRowProps = TextRowProps;

/** Manual entry remains the primary durable control. Camera scanning is a
 * capability-gated enhancement, never a replacement or an inert promise. */
function BarcodeRow({
	name,
	label,
	hint,
	required,
	value,
	onChange,
	error,
}: BarcodeRowProps) {
	const id = useId();
	const supportDescriptionId = `${id}-scan-support`;
	const errorId = `${id}-error`;
	const hintId = `${id}-hint`;
	const support = useBarcodeScanSupport();
	const describedBy = [
		hint !== undefined ? hintId : undefined,
		support.kind === "unsupported" ? supportDescriptionId : undefined,
		error !== undefined ? errorId : undefined,
	]
		.filter((candidate): candidate is string => candidate !== undefined)
		.join(" ");
	return (
		<Field data-invalid={error !== undefined}>
			<FieldLabel htmlFor={id}>
				<PromptLabelText label={label} required={required} />
			</FieldLabel>
			<PromptHint id={hintId} hint={hint} />
			<div className="flex items-start gap-2">
				<Input
					id={id}
					name={name}
					type="text"
					value={value}
					onChange={(event) => onChange(event.target.value)}
					aria-invalid={error !== undefined}
					aria-describedby={describedBy !== "" ? describedBy : undefined}
					className="min-h-11 min-w-0 flex-1"
					autoComplete="off"
					data-1p-ignore
				/>
				{support.kind === "supported" && (
					<BarcodeScanner label={label} support={support} onScan={onChange} />
				)}
			</div>
			{support.kind === "unsupported" && (
				<FieldDescription id={supportDescriptionId}>
					Your browser doesn&apos;t support camera scanning. Enter or paste the
					barcode
				</FieldDescription>
			)}
			<FieldError id={errorId}>{error}</FieldError>
		</Field>
	);
}

interface ChoiceRowProps extends PromptChrome {
	readonly name: string;
	readonly value: string;
	/** Live rows from the lookup table; `undefined` while they load. */
	readonly choices: readonly LookupChoice[] | undefined;
	readonly onChange: (next: string) => void;
	readonly error?: string;
}

/**
 * Single-choice row: the shadcn `Select` over the lookup table's live rows,
 * the one dropdown Web Apps renders for a `select1` prompt. Choice
 * identity is the source row id because lookup rows guarantee neither
 * unique nor non-blank values; a blank value is offered but never reads
 * as selected, matching the device's "no selection" for an unanswered
 * prompt.
 */
function SelectRow({
	name,
	label,
	hint,
	required,
	value,
	choices,
	onChange,
	error,
}: ChoiceRowProps) {
	const id = useId();
	const errorId = `${id}-error`;
	const hintId = `${id}-hint`;
	const selected = choices?.find(
		(choice) => choice.value !== "" && choice.value === value,
	);
	return (
		<Field data-invalid={error !== undefined}>
			<FieldLabel htmlFor={id}>
				<PromptLabelText label={label} required={required} />
			</FieldLabel>
			<PromptHint id={hintId} hint={hint} />
			{choices === undefined ? (
				<LookupChoicesLoading />
			) : (
				<Select
					name={name}
					value={value}
					onValueChange={(next) => {
						if (typeof next !== "string") return;
						onChange(next);
					}}
					items={choices.map((choice) => ({
						value: choice.value,
						label: choice.label,
					}))}
				>
					<SelectTrigger
						id={id}
						wrapValue
						aria-invalid={error !== undefined}
						aria-describedby={describedBy(hintId, hint, errorId, error)}
						className="w-full"
					>
						<SelectValue placeholder="Choose one">
							{selected?.label}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{choices.length === 0 ? (
							<LookupChoicesEmpty />
						) : (
							choices.map((choice) => (
								<SelectItem key={choice.key} value={choice.value}>
									{choice.label}
								</SelectItem>
							))
						)}
					</SelectContent>
				</Select>
			)}
			<FieldError id={errorId}>{error}</FieldError>
		</Field>
	);
}

/** The Web Apps multiple-selection list sends the selected options in list order. */
function MultipleChoiceList({
	name,
	label,
	hint,
	required,
	value,
	choices,
	onChange,
	error,
}: ChoiceRowProps) {
	const id = useId();
	const errorId = `${id}-error`;
	const hintId = `${id}-hint`;
	return (
		<Field data-invalid={error !== undefined}>
			<FieldLabel htmlFor={id}>
				<PromptLabelText label={label} required={required} />
			</FieldLabel>
			<PromptHint id={hintId} hint={hint} />
			{choices === undefined ? (
				<LookupChoicesLoading />
			) : choices.length === 0 ? (
				<LookupChoicesEmpty />
			) : (
				<select
					multiple
					id={id}
					name={name}
					aria-required={required}
					aria-invalid={error !== undefined}
					aria-describedby={describedBy(hintId, hint, errorId, error)}
					className="rounded-lg border border-pv-input-border bg-pv-input-bg p-2 text-sm text-nova-text focus-visible:outline-pv-input-focus"
					value={splitMultiSelectSearchAnswer(value)}
					onChange={(event) =>
						onChange(
							joinMultiSelectSearchAnswer(
								Array.from(
									event.currentTarget.selectedOptions,
									(option) => option.value,
								),
							),
						)
					}
				>
					{choices.map((choice) => (
						<option key={choice.key} value={choice.value}>
							{choice.label}
						</option>
					))}
				</select>
			)}
			<FieldError id={errorId}>{error}</FieldError>
		</Field>
	);
}

/** Android's QueryRequestUiController.refreshView redraws only spinners.
 * The original checkbox views keep their labels, values and checked rows
 * even when Core drops a choice from the answer. A toggle reads those
 * displayed rows again. Web Apps redraws the checkboxes from each reply. */
function MultiSelectRow({
	name,
	label,
	hint,
	required,
	value,
	choices: rows,
	opening,
	onChange,
	error,
}: ChoiceRowProps & { readonly opening?: object }) {
	const groupId = useId();
	const errorId = `${groupId}-error`;
	const hintId = `${groupId}-hint`;
	const restore = () =>
		opening && rows
			? { opening, choices: rows, keys: choiceKeysForAnswer(value, rows) }
			: undefined;
	const [selection, setSelection] = useState(restore);
	if (selection?.opening !== (rows && opening)) setSelection(restore());
	const choices = selection?.choices ?? rows;
	const chosen = selection?.keys ?? choiceKeysForAnswer(value, choices);
	const toggle = (choice: LookupChoice) => {
		if (choices === undefined || choice.value === "") return;
		const next = new Set(chosen);
		if (next.has(choice.key)) {
			next.delete(choice.key);
		} else {
			next.add(choice.key);
		}
		const nextValue = joinMultiSelectSearchAnswer(
			choices
				.filter((candidate) => next.has(candidate.key))
				.map((candidate) => candidate.value),
		);
		if (selection) setSelection({ ...selection, keys: next });
		onChange(nextValue);
	};
	return (
		<fieldset
			aria-labelledby={groupId}
			aria-describedby={describedBy(hintId, hint, errorId, error)}
			data-invalid={error !== undefined}
			className="m-0 flex min-w-0 w-full flex-col gap-2 border-0 p-0"
		>
			<legend
				id={groupId}
				className="flex gap-2 text-sm leading-none font-medium"
			>
				<PromptLabelText label={label} required={required} />
			</legend>
			<PromptHint id={hintId} hint={hint} />
			{choices === undefined ? (
				<LookupChoicesLoading />
			) : choices.length === 0 ? (
				<LookupChoicesEmpty />
			) : (
				<div className="space-y-1.5">
					{choices.map((choice) => {
						const isSelected = choice.value !== "" && chosen.has(choice.key);
						return (
							<label
								key={choice.key}
								className={`pv-choice-row flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 transition-colors ${
									isSelected
										? "border border-pv-accent/30 bg-pv-accent/10 hover:border-pv-accent/50 hover:bg-pv-accent/15"
										: "border border-pv-input-border bg-pv-input-bg hover:border-pv-input-focus"
								}`}
							>
								<input
									type="checkbox"
									name={name}
									value={choice.value}
									checked={isSelected}
									onChange={() => toggle(choice)}
									className="sr-only"
								/>
								<div
									className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border-2 ${
										isSelected
											? "border-pv-accent bg-pv-accent"
											: "border-nova-text-muted"
									}`}
								>
									{isSelected && (
										<div className="h-2 w-2 rounded-sm bg-nova-void" />
									)}
								</div>
								<span className="text-sm text-nova-text">{choice.label}</span>
							</label>
						);
					})}
				</div>
			)}
			<FieldError id={errorId}>{error}</FieldError>
		</fieldset>
	);
}

interface DatePopoverFieldProps extends PromptChrome {
	readonly value: string;
	readonly onChange: (next: string) => void;
	readonly error?: string;
	/** Group-owned invalid state (date range) without duplicating the same
	 * message beneath both bound controls. */
	readonly invalid?: boolean;
	readonly describedBy?: string;
	/** Optional override for the `FieldLabel`'s className: date-range
	 *  bounds shrink their per-bound label so the parent legend reads
	 *  as the primary heading. Top-level single-date pickers omit the
	 *  override and inherit the default `FieldLabel` styling. */
	readonly labelClassName?: string;
	/** Optional explicit `aria-label` on the trigger button. Date-
	 *  range bounds set this to disambiguate "from" vs "to" for
	 *  screen readers: `FieldLabel htmlFor` already wires the
	 *  accessible name, but the trigger's button role benefits from
	 *  an explicit label inside a grid where ATs may flatten the
	 *  visual hierarchy. Top-level pickers omit it and rely on the
	 *  label association alone. */
	readonly ariaLabel?: string;
}

/**
 * Date picker row: the shared `DatePicker` component (the shadcn
 * composition, `components/shadcn/date-picker.tsx`) wrapped in the form's
 * `Field` chrome: label association, group-owned invalid state, and the
 * error slot. The picker owns the trigger/calendar/Clear behavior and the
 * wire-form `yyyy-MM-dd` contract that matches the binding layer's
 * `ISO_DATE_PATTERN`; this wrapper only wires the form plumbing.
 *
 * Used as the single-date row AND as each bound of the date-range row. The
 * two callers differ only in label styling + the explicit trigger
 * `aria-label`; both knobs are optional props.
 */
function DatePopoverField({
	label,
	hint,
	required,
	value,
	onChange,
	error,
	invalid = false,
	describedBy: groupDescribedBy,
	labelClassName,
	ariaLabel,
}: DatePopoverFieldProps) {
	const id = useId();
	const errorId = `${id}-error`;
	const hintId = `${id}-hint`;
	const isInvalid = invalid || error !== undefined;
	return (
		<Field className="min-w-0" data-invalid={isInvalid}>
			<FieldLabel htmlFor={id} className={labelClassName}>
				<PromptLabelText label={label} required={required} />
			</FieldLabel>
			<PromptHint id={hintId} hint={hint} />
			<WorkerDatePicker
				id={id}
				value={value}
				onValueChange={onChange}
				aria-label={ariaLabel}
				aria-invalid={isInvalid || undefined}
				aria-describedby={
					describedBy(hintId, hint, errorId, error) ?? groupDescribedBy
				}
				className="w-full"
			/>
			<FieldError id={errorId}>{error}</FieldError>
		</Field>
	);
}

interface DateRangeRowProps extends PromptChrome {
	readonly startingText?: string;
	readonly fromValue: string;
	readonly toValue: string;
	readonly onChangeFrom: (next: string) => void;
	readonly onChangeTo: (next: string) => void;
	readonly error?: string;
}

/**
 * Date-range row. Two independent single-date pickers: one per
 * bound: labeled `<label> from` / `<label> to`. The parent
 * dispatcher owns the `<name>:from` / `<name>:to` key shape on the
 * value map; this row only sees per-bound values + change handlers
 * so it can't accidentally drift from the binding layer's key
 * convention.
 *
 * A `mode="range"` Calendar would visually unify the two pickers
 * but couples them at the UX layer: touching only the upper
 * bound would require navigating the range Calendar past the
 * lower-bound's anchor. Two single pickers keep each bound's
 * lifecycle independent and let the test suite assert "clearing
 * one bound leaves the other intact" against the structural
 * shape rather than a runtime invariant.
 */
function DateRangeRow({
	startingText,
	label,
	hint,
	required,
	fromValue,
	toValue,
	onChangeFrom,
	onChangeTo,
	error,
}: DateRangeRowProps) {
	const groupId = useId();
	const errorId = `${groupId}-error`;
	const hintId = `${groupId}-hint`;
	const fromLabel = `${label} from`;
	const toLabel = `${label} to`;
	return (
		<fieldset
			aria-labelledby={groupId}
			aria-describedby={describedBy(hintId, hint, errorId, error)}
			data-date-range
			data-invalid={error !== undefined}
			className="@container/date-range m-0 flex min-w-0 w-full flex-col gap-2 border-0 p-0"
		>
			<legend
				id={groupId}
				className="flex gap-2 text-sm leading-none font-medium"
			>
				<PromptLabelText label={label} required={required} />
			</legend>
			<PromptHint id={hintId} hint={hint} />
			{startingText !== undefined && (
				<p className="text-sm text-muted-foreground">{startingText}</p>
			)}
			<div
				data-date-range-fields
				className="grid min-w-0 grid-cols-1 gap-2 @sm/date-range:grid-cols-2"
			>
				<DatePopoverField
					label={fromLabel}
					value={fromValue}
					onChange={onChangeFrom}
					labelClassName="text-[13px] font-normal text-muted-foreground"
					ariaLabel={fromLabel}
					invalid={error !== undefined}
					describedBy={error !== undefined ? errorId : undefined}
				/>
				<DatePopoverField
					label={toLabel}
					value={toValue}
					onChange={onChangeTo}
					labelClassName="text-[13px] font-normal text-muted-foreground"
					ariaLabel={toLabel}
					invalid={error !== undefined}
					describedBy={error !== undefined ? errorId : undefined}
				/>
			</div>
			<FieldError id={errorId}>{error}</FieldError>
		</fieldset>
	);
}
