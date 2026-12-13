/** Running-preview validation that mirrors exported CommCare search prompts. */

import { isSilentRuntimeCsqlRejection } from "@/lib/commcare/csql/segment";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { workerPromptCheck } from "@/lib/commcare/generatedSearchWording";
import { promptValidationTests } from "@/lib/commcare/suite/case-search/searchPrompts";
import {
	buildRuntimeCsqlPromptValidations,
	type ComposedXPathQuery,
} from "@/lib/commcare/suite/case-search/xpathQuery";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type CaseListConfig,
	searchInputValidationMessage,
	searchRuntimeGlobalValidationMessage,
} from "@/lib/domain";
import type { PreviewPlatformRules } from "../platform";
import { dateRangeInputErrors } from "./dateRangeInputValidation";
import type { PreviewSearchSessionValues } from "./identity";
import {
	type SearchInputValues,
	withSearchInputExpressionValues,
} from "./runtimeBindings";
import { evaluateCheck } from "./searchCheckEvaluation";
import { previewSearchChecks } from "./searchCsqlRuntime";
import {
	type PreviewSearchEnvironment,
	type SearchScreenXPath,
	searchScreenTree,
	withSeededHiddenValues,
} from "./searchExpressionEvaluation";
import {
	judgeable,
	type SearchInputConstraintOptions as RuntimeValidationOptions,
	type SearchInputConstraintDeviceOptions,
	searchInputConstraintErrors,
	searchInputConstraintErrorsOnDevice,
} from "./searchInputConstraints";
import {
	fillHiddenSearchWidgets,
	refreshSearchChoices,
} from "./searchRunState";

const EMPTY_SEARCH_SESSION: PreviewSearchSessionValues = {
	context: {},
	user: {},
	userPropertySlugs: {},
};

function skipSessionBackedRejection(
	rejection: RuntimeRejection,
	options: RuntimeValidationOptions | undefined,
): boolean {
	return (
		options?.sessionIndependentOnly === true &&
		[...serializeWire(rejection.condition, { target: "suite" }).instances].some(
			(instance) => instance.id === "commcaresession",
		)
	);
}

/**
 * Return per-prompt errors for the exact runtime state that the exported
 * `_xpath_query` wrapper rejects. The CSQL emitter owns the rejection
 * condition; suite XML, HQ JSON, and Preview all consume that same expression
 * instead of reconstructing quote rules from individual raw answers.
 *
 * A temporarily invalid or legacy config must not crash the running preview.
 * The document validator remains the authoritative authoring gate; this helper
 * simply declines to add a secondary runtime error when exact emission cannot
 * be composed yet.
 */
export function searchInputRuntimeQuoteErrors(
	caseListConfig: CaseListConfig,
	caseType: string | undefined,
	values: SearchInputValues,
	session: PreviewSearchSessionValues = EMPTY_SEARCH_SESSION,
	environment: PreviewSearchEnvironment,
	options?: RuntimeValidationOptions,
): ReadonlyMap<string, string> {
	return synchronousChecks(
		guardedPromptErrors(
			caseListConfig,
			caseType,
			values,
			session,
			environment,
			options,
		),
	);
}

type PromptChecks = Generator<
	SearchScreenXPath,
	Map<string, string>,
	boolean | undefined
>;

function synchronousChecks(checks: PromptChecks): Map<string, string> {
	let step = checks.next();
	while (!step.done) step = checks.next(undefined);
	return step.value;
}

/** Core evaluates one assertion per answered prompt. Test the operands of
 * that AND in the emitted order and stop at the first failure. A numeric
 * guard may need a stricter spelling than the authored rule, which always
 * sees the actual answer. Default Search asks for the guards alone. */
function* guardedPromptErrors(
	caseListConfig: CaseListConfig,
	caseType: string | undefined,
	values: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	options: RuntimeValidationOptions | undefined,
	guardedPrompts?: Set<string>,
): PromptChecks {
	const errors = new Map<string, string>();
	const emission = composedSearch(caseListConfig, caseType, environment);
	if (!emission?.runtimeRejections?.length) return errors;
	const rejections = new Map<WireExpr, RuntimeRejection>();
	const guards = buildRuntimeCsqlPromptValidations(emission, rejections);
	if (!guards.size) return errors;
	const { searchInputs } = caseListConfig;
	const answers = withSearchInputExpressionValues(searchInputs, values, {
		opening: environment.openingSearch,
	});
	const contexts = moduleExpressionContexts(
		environment.doc,
		environment.moduleUuid,
		environment.lookup?.naming,
	);
	for (const input of searchInputs) {
		const guard = guards.get(input.name);
		if (!guard || !answers.get(input.name)) continue;
		guardedPrompts?.add(input.name);
		const validation = input.kind !== "hidden" ? input.validation : undefined;
		const rule = guardedPrompts && validation?.rule;
		const authored =
			rule && judgeable(rule, environment, options)
				? searchScreenTree(
						rule,
						contexts({
							slot: "search_input_validation_rule",
							member: { searchInputUuid: input.uuid },
						}),
						session,
						environment.lookup,
					)
				: undefined;
		// Results can recheck a retained submission after a live edit.
		// The server cannot judge every authored rule, but a generated
		// guard can independently rule out the same answer.
		let pending = false;
		for (const test of promptValidationTests(input, guard, authored)) {
			const rejection = rejections.get(test);
			if (pending && !rejection) continue;
			if (rejection && skipSessionBackedRejection(rejection, options)) {
				pending = true;
				continue;
			}
			const decision = evaluateCheck(
				test,
				caseListConfig,
				values,
				session,
				environment,
				rejection,
			);
			const holds =
				decision !== undefined && typeof decision !== "boolean"
					? yield decision
					: decision;
			if (holds === undefined) {
				pending = true;
				continue;
			}
			if (holds) continue;
			const wording =
				options?.language &&
				workerPromptCheck(
					environment.doc,
					environment.moduleUuid,
					input.uuid,
					options.language,
				);
			const nativeMessage =
				!rejection ||
				validation?.message === undefined ||
				validation.keepMessage
					? searchInputValidationMessage(input)
					: undefined;
			errors.set(input.name, wording ?? nativeMessage ?? guard.message);
			break;
		}
	}
	return errors;
}

/**
 * A runtime value sourced only from session/computed data has no prompt where
 * the worker can repair it. Preview must stop before Postgres in the same state
 * where the exported CSQL wrapper fail-closes; otherwise Preview can show rows
 * that the installed app can never return.
 */
export function searchInputRuntimeGlobalError(
	caseListConfig: CaseListConfig,
	caseType: string | undefined,
	values: SearchInputValues,
	session: PreviewSearchSessionValues = EMPTY_SEARCH_SESSION,
	environment: PreviewSearchEnvironment,
	options?: RuntimeValidationOptions,
): string | undefined {
	const emission = composedSearch(caseListConfig, caseType, environment);
	if (emission === null) return undefined;
	for (const rejection of emission?.runtimeRejections ?? []) {
		const kind = rejection.kind;
		if (isSilentRuntimeCsqlRejection(kind)) continue;
		if (skipSessionBackedRejection(rejection, options)) continue;
		if ((rejection.inputNames?.length ?? 0) > 0) continue;
		if (
			evaluateCheck(
				rejection.condition,
				caseListConfig,
				values,
				session,
				environment,
				rejection,
			) !== true
		)
			continue;
		return searchRuntimeGlobalValidationMessage(kind).message;
	}
	return undefined;
}

/**
 * Whether the exported search finds nothing for this state with no message:
 * a blank value compared where CommCare's search cannot compare one
 * (`lib/commcare/csql/runtimeCsqlDateSafety.ts`), or a list item that would
 * break its list, which the exported `_xpath_query` wrapper answers with
 * `match-none()`. Preview answers the search with no rows, before it reaches
 * the case store. Android sends the request even when a prompt or settings
 * check fails, so every rejected wrapper has this outcome there.
 */
export function searchFindsNothing(
	caseListConfig: CaseListConfig,
	caseType: string | undefined,
	values: SearchInputValues,
	session: PreviewSearchSessionValues = EMPTY_SEARCH_SESSION,
	environment: PreviewSearchEnvironment,
	options?: RuntimeValidationOptions,
): boolean {
	const emission = composedSearch(caseListConfig, caseType, environment);
	if (emission === null) return false;
	return (emission?.runtimeRejections ?? []).some(
		(rejection) =>
			(session.searchFieldChecks === false ||
				isSilentRuntimeCsqlRejection(rejection.kind)) &&
			!skipSessionBackedRejection(rejection, options) &&
			evaluateCheck(
				rejection.condition,
				caseListConfig,
				values,
				session,
				environment,
				rejection,
			) === true,
	);
}

type RuntimeRejection = NonNullable<
	ComposedXPathQuery["runtimeRejections"]
>[number];

/**
 * The module's composed search as the export writes it: each source in its
 * own slot's context, and each case chosen before the module's case list
 * step printed under the id the step holds. `null` when a temporarily
 * invalid or legacy config cannot be composed: the document validator stays
 * the authoring gate, so the running preview adds no error of its own.
 */
function composedSearch(
	caseListConfig: CaseListConfig,
	caseType: string | undefined,
	environment: PreviewSearchEnvironment,
): ReturnType<typeof previewSearchChecks> {
	return previewSearchChecks(
		environment.doc,
		environment.moduleUuid,
		caseListConfig,
		caseType,
		environment.lookup,
	);
}

/**
 * One submission gate for every search-value constraint the running app
 * enforces before a query is sent.
 *
 * Quote safety is derived from the exact exported CSQL expression. Daterange
 * pair/order validation mirrors CommCare's indivisible range answer. The
 * authored required condition and check are the prompt's `<required>` /
 * `<validation>`, evaluated over the draft with its siblings. Keeping all of
 * them in one map gives the form one error location per prompt without
 * duplicating any setting or semantic rule in the component; an authored
 * message wins over a system one on the same prompt, because the worker can
 * act on it directly.
 */
export function searchInputSubmissionErrors(
	rules: Pick<PreviewPlatformRules, "searchFieldChecks">,
	caseListConfig: CaseListConfig,
	caseType: string | undefined,
	values: SearchInputValues,
	session: PreviewSearchSessionValues = EMPTY_SEARCH_SESSION,
	environment: PreviewSearchEnvironment,
	options?: RuntimeValidationOptions,
): ReadonlyMap<string, string> {
	// Android's QueryRequestActivity sends getRawQueryParams(false) even
	// with a failing check. The query wrapper still applies in Results.
	if (!rules.searchFieldChecks)
		return dateRangeInputErrors(caseListConfig.searchInputs, values);
	const answers = environment.openingSearch
		? values
		: fillHiddenSearchWidgets(caseListConfig.searchInputs, values);
	const guardedPrompts = new Set<string>();
	const errors = synchronousChecks(
		guardedPromptErrors(
			caseListConfig,
			caseType,
			answers,
			session,
			environment,
			options,
			guardedPrompts,
		),
	);
	const constraints = searchInputConstraintErrors(
		rules,
		caseListConfig.searchInputs,
		answers,
		session,
		environment,
		{ ...options, guardedPrompts },
	);
	return mergePromptErrors(
		errors,
		constraints,
		caseListConfig,
		values,
		environment,
		options,
	);
}

/**
 * The same gate for the running Search screen, which can reach the XPath
 * worker: a pattern-bearing required condition, check or guard is judged there
 * instead of being left unjudged. Every other constraint is decided exactly
 * as in `searchInputSubmissionErrors`, so the two gates differ only in what
 * a Pattern engine adds.
 */
export async function searchInputSubmissionErrorsOnDevice(
	rules: Pick<PreviewPlatformRules, "searchFieldChecks">,
	caseListConfig: CaseListConfig,
	caseType: string | undefined,
	values: SearchInputValues,
	session: PreviewSearchSessionValues = EMPTY_SEARCH_SESSION,
	environment: PreviewSearchEnvironment,
	options: RuntimeValidationOptions &
		Pick<SearchInputConstraintDeviceOptions, "evaluateOnDevice">,
): Promise<ReadonlyMap<string, string>> {
	if (!rules.searchFieldChecks)
		return dateRangeInputErrors(caseListConfig.searchInputs, values);
	const answers = environment.openingSearch
		? values
		: fillHiddenSearchWidgets(caseListConfig.searchInputs, values);
	const guardedPrompts = new Set<string>();
	const checks = guardedPromptErrors(
		caseListConfig,
		caseType,
		answers,
		session,
		environment,
		options,
		guardedPrompts,
	);
	let step = checks.next();
	while (!step.done)
		step = checks.next(await options.evaluateOnDevice(step.value));
	const constraints = await searchInputConstraintErrorsOnDevice(
		rules,
		caseListConfig.searchInputs,
		answers,
		session,
		environment,
		{ ...options, guardedPrompts },
	);
	return mergePromptErrors(
		step.value,
		constraints,
		caseListConfig,
		values,
		environment,
		options,
	);
}

function mergePromptErrors(
	errors: Map<string, string>,
	constraints: ReadonlyMap<string, string>,
	config: CaseListConfig,
	values: SearchInputValues,
	environment: PreviewSearchEnvironment,
	options: RuntimeValidationOptions | undefined,
) {
	// A pair of dates must be representable when sent. The manager's raw
	// opening answer can still be replaced by the visible date pickers.
	if (!environment.openingSearch || !options?.widgetAnswers) {
		for (const [name, message] of dateRangeInputErrors(
			config.searchInputs,
			values,
		))
			errors.set(name, constraints.get(name) ?? message);
	}
	// query.js::getError shows an existing validation error before a
	// required message for a blank or whitespace-only widget.
	for (const [name, message] of constraints) {
		if (!errors.has(name)) errors.set(name, message);
	}
	return errors;
}

/**
 * Web Apps checks the errors from the opening QueryResponseBean before
 * sending anything (query.js::performSubmit). A field change refreshes that
 * response. Once the screen allows a request, Formplayer judges the posted
 * widget values, which can omit a blank default or an address.
 */
export async function manualSearchSubmission(
	rules: Pick<PreviewPlatformRules, "searchFieldChecks" | "searchChoiceOrder">,
	config: CaseListConfig,
	caseType: string | undefined,
	posted: SearchInputValues,
	session: PreviewSearchSessionValues = EMPTY_SEARCH_SESSION,
	environment: PreviewSearchEnvironment,
	options: RuntimeValidationOptions & {
		readonly openingAnswers?: SearchInputValues;
		readonly evaluateOnDevice?: SearchInputConstraintDeviceOptions["evaluateOnDevice"];
	},
) {
	const { openingAnswers, evaluateOnDevice, ...runtime } = options;
	const check = (
		answers: SearchInputValues,
		world: PreviewSearchEnvironment,
		widgetAnswers: SearchInputValues,
	) => {
		const settings = { ...runtime, widgetAnswers };
		return evaluateOnDevice
			? searchInputSubmissionErrorsOnDevice(
					rules,
					config,
					caseType,
					answers,
					session,
					world,
					{ ...settings, evaluateOnDevice },
				)
			: searchInputSubmissionErrors(
					rules,
					config,
					caseType,
					answers,
					session,
					world,
					settings,
				);
	};
	let values = rules.searchFieldChecks
		? fillHiddenSearchWidgets(config.searchInputs, posted)
		: posted;
	if (openingAnswers && rules.searchFieldChecks) {
		const opening = { ...environment, openingSearch: true as const };
		const initialized = withSeededHiddenValues(
			config.searchInputs,
			openingAnswers,
			session,
			opening,
		);
		const errors = await check(initialized, opening, posted);
		if (errors.size > 0) return { errors, openingBlocked: true, values };
	}
	// QueryScreen.answerPrompts refreshes dependent choices on the posted
	// widgets. A choice supplied by a saved address can disappear even on
	// the first manual Search from Results, with no opening checks left.
	if (
		rules.searchFieldChecks &&
		config.searchInputs.some((field) => "options" in field)
	)
		values = refreshSearchChoices(
			config.searchInputs,
			values,
			session,
			environment,
			rules.searchChoiceOrder,
		).answers;
	const errors = await check(values, environment, values);
	return { errors, openingBlocked: false, values };
}
