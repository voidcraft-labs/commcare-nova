// lib/preview/engine/searchInputConstraints.ts
//
// The two author-facing constraints a Search prompt carries, evaluated over
// the worker's draft exactly as CommCare's query screen evaluates them
// (`RemoteQuerySessionManager.validateUserAnswers`):
//
//   - REQUIRED is evaluated for every prompt, even one with an answer.
//     Only a missing answer can trigger the required message.
//   - VALIDATION (the check) is skipped when the answer is blank and fires
//     when its rule evaluates false against the answer and its siblings.
//
// Both predicates read the search-input instance, so a bare `input(...)` of
// any sibling is meaningful here; an unanswered sibling holds no node there
// and reads blank. A required condition can count the worker’s restored
// cases, including across types. It reads the database without a selected row.
//
// A predicate is judged by whichever evaluator can run it. The scalar
// evaluator on the calling thread handles deterministic, synchronous
// functions. A check that needs the XPath worker is judged
// through the caller-supplied `evaluateOnDevice` and, without one, is left
// unjudged: it neither fires nor clears on that pass.
//
// The server action re-runs this gate before opening a case store so a
// request built by hand cannot skip a required prompt Preview enforced. It
// holds no XPath worker, so a worker-only constraint is Preview's to
// enforce, the same standing a lookup-bearing one has there.

import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { workerPromptCheck } from "@/lib/commcare/generatedSearchWording";
import { promptValidationTests } from "@/lib/commcare/suite/case-search/searchPrompts";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type Module,
	type SearchInputDef,
	searchInputRequiredMessage,
	searchInputValidationMessage,
	type Uuid,
	type VisibleSearchInputDef,
} from "@/lib/domain";
import {
	type Expression,
	walkExpressionNodes,
	walkExpressionTerms,
} from "@/lib/domain/expression";
import type { LanguageTag } from "@/lib/domain/localization";
import type { PreviewPlatformRules } from "../platform";
import { searchCheckNeedsWorker } from "../xpath/asyncFunctions";
import { PreviewDataRefusal, previewDataRefusalOf } from "./dataRefusal";
import { expressionReadsCaseDatabase } from "./expressionCaseReads";
import type { PreviewSearchSessionValues } from "./identity";
import { predicateLookupsCovered } from "./lookupEvaluation";
import {
	type SearchInputValues,
	withSearchInputExpressionValues,
} from "./runtimeBindings";
import {
	earlierAnswerOnDevice,
	searchCheckEvaluation,
	searchPromptGuards,
} from "./searchCheckEvaluation";
import { previewSearchChecks } from "./searchCsqlRuntime";
import {
	emitPreviewSearchPredicate,
	evaluatePreviewSearchPredicate,
	type PreviewSearchEnvironment,
	type SearchScreenXPath,
	searchScreenTree,
	withSeededHiddenValues,
} from "./searchExpressionEvaluation";

/** The platform's rule for a Search field's required condition and checks:
 *  Web Apps enforces them (manifest `case-search/required-test-text`,
 *  `validations-0-test-text`); Android searches whatever the answers, so
 *  every function here returns no errors and no marks there. */
type SearchFieldCheckRules = Pick<PreviewPlatformRules, "searchFieldChecks">;

export interface SearchInputConstraintOptions {
	readonly language?: LanguageTag;
	/** Checks already judged as part of the prompt's combined assertion. */
	readonly guardedPrompts?: ReadonlySet<string>;
	/** Web Apps also checks the required flag against the widget's encoded
	 * answer. The predicates still read the response's answer instance. */
	readonly widgetAnswers?: SearchInputValues;
	/**
	 * Evaluate only constraints whose predicates read no authenticated session
	 * data. The server action uses this pass before it has resolved the worker,
	 * then runs the full pass with the resolved session.
	 */
	readonly sessionIndependentOnly?: boolean;
}

export interface SearchInputConstraintDeviceOptions
	extends SearchInputConstraintOptions {
	/**
	 * Run one printed Search screen XPath over the instances it reads where a
	 * Java Pattern engine is available, and answer its boolean. Only a
	 * worker-only predicate takes this path; everything else stays on the
	 * calling thread's evaluator, over the same text and instances, so the two
	 * paths cannot disagree on plain rules.
	 */
	readonly evaluateOnDevice: (xpath: SearchScreenXPath) => Promise<boolean>;
}

/**
 * Per-prompt required / check errors over the draft, keyed by the prompt's
 * wire name. At most one message per prompt. A server error takes priority
 * over a missing required widget (`query.js::getError`). Pattern-bearing
 * constraints are left unjudged here.
 */
export function searchInputConstraintErrors(
	rules: SearchFieldCheckRules,
	searchInputs: readonly SearchInputDef[],
	values: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	options?: SearchInputConstraintOptions,
	instancesFor?: ReturnType<typeof searchCheckEvaluation>["instancesFor"],
): ReadonlyMap<string, string> {
	if (!rules.searchFieldChecks) return new Map();
	const checksFor = searchConstraintsByPrompt(
		searchInputs,
		values,
		session,
		environment,
		options,
		"synchronous",
		instancesFor,
	);
	const errors = new Map<string, string>();
	for (const input of searchInputs) {
		const checks = checksFor(input);
		let step = checks.next();
		while (!step.done) step = checks.next(undefined);
		if (step.value !== undefined) errors.set(input.name, step.value);
	}
	return errors;
}

/**
 * The same gate with a Pattern engine in reach: pattern-bearing constraints
 * are judged through `evaluateOnDevice`, one request per constraint, so the
 * running Search screen enforces a pattern check exactly as the device does.
 */
export async function searchInputConstraintErrorsOnDevice(
	rules: SearchFieldCheckRules,
	searchInputs: readonly SearchInputDef[],
	values: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	options: SearchInputConstraintDeviceOptions,
	instancesFor?: ReturnType<typeof searchCheckEvaluation>["instancesFor"],
): Promise<ReadonlyMap<string, string>> {
	if (!rules.searchFieldChecks) return new Map();
	const checksFor = searchConstraintsByPrompt(
		searchInputs,
		values,
		session,
		environment,
		options,
		"device",
		instancesFor,
	);
	const errors = new Map<string, string>();
	for (const input of searchInputs) {
		const checks = checksFor(input);
		let step = checks.next();
		while (!step.done)
			step = checks.next(await options.evaluateOnDevice(step.value));
		if (step.value !== undefined) errors.set(input.name, step.value);
	}
	return errors;
}

/** Project the answers once. Submission can judge a prompt's required
 * condition immediately before its combined assertion, without judging
 * the authored part of that assertion separately. */
export function searchConstraintsByPrompt(
	searchInputs: readonly SearchInputDef[],
	values: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	options: SearchInputConstraintOptions | undefined,
	mode: "synchronous" | "device",
	instancesFor?: ReturnType<typeof searchCheckEvaluation>["instancesFor"],
) {
	const judge = constraintJudge(
		searchInputs,
		values,
		session,
		environment,
		options,
		instancesFor,
		mode,
	);
	const checksFor = constraintChecks(searchInputs, values, options);
	return function* (
		input: SearchInputDef,
		guarded = false,
	): Generator<SearchScreenXPath, string | undefined, boolean | undefined> {
		let message: string | undefined;
		for (const check of checksFor(input, guarded)) {
			const result = judge(check.predicate, input.uuid, check.slot);
			const holds = typeof result === "object" ? yield result : result;
			if (!check.fires(holds)) continue;
			message =
				check.slot === "search_input_validation_rule" && options?.language
					? (workerPromptCheck(
							environment.doc,
							environment.moduleUuid,
							input.uuid,
							options.language,
						) ?? check.message)
					: check.message;
		}
		return message;
	};
}

/**
 * Whether each visible prompt is required at this moment, keyed by the
 * prompt's wire name: `true` for an unconditional requirement, the
 * condition's verdict over the draft for a conditional one, and
 * `undefined` where this thread cannot judge the condition (a pattern, or
 * a lookup carrier whose rows the caller does not hold). The device
 * evaluates the same test on every answer change
 * (`RemoteQuerySessionManager.java::refreshInputDependentState`), and the
 * Search screen's required mark follows it.
 */
export function searchInputRequiredMarks(
	rules: SearchFieldCheckRules,
	searchInputs: readonly SearchInputDef[],
	values: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
): ReadonlyMap<string, boolean | undefined> {
	if (!rules.searchFieldChecks) return new Map();
	const judge = constraintJudge(
		searchInputs,
		values,
		session,
		environment,
		undefined,
	);
	const marks = new Map<string, boolean | undefined>();
	for (const input of searchInputs) {
		if (input.kind === "hidden" || input.required === undefined) continue;
		const required =
			input.required.when === undefined
				? true
				: judge(input.required.when, input.uuid, "search_input_required_when");
		marks.set(input.name, typeof required === "boolean" ? required : undefined);
	}
	return marks;
}

/**
 * The marks {@link searchInputRequiredMarks} leaves unjudged for want of an
 * XPath worker, judged on the device: one request per worker-only
 * condition. Conditions left unjudged for another reason (uncovered lookup
 * rows) stay absent.
 */
export async function searchInputRequiredMarksOnDevice(
	rules: SearchFieldCheckRules,
	searchInputs: readonly SearchInputDef[],
	values: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	options: SearchInputConstraintDeviceOptions,
): Promise<ReadonlyMap<string, boolean>> {
	const marks = new Map<string, boolean>();
	if (!rules.searchFieldChecks) return marks;
	const { instancesFor } = searchCheckEvaluation(
		searchInputs,
		values,
		session,
		environment,
	);
	for (const input of searchInputs) {
		if (input.kind === "hidden") continue;
		const when = input.required?.when;
		if (when === undefined || !needsWorker(when)) continue;
		if (!judgeable(when, environment, options)) continue;
		marks.set(
			input.name,
			await options.evaluateOnDevice(
				emitPreviewSearchPredicate(
					when,
					moduleExpressionContexts(
						environment.doc,
						environment.moduleUuid,
						environment.lookup?.naming,
					)({
						slot: "search_input_required_when",
						member: { searchInputUuid: input.uuid },
					}),
					environment,
					searchInputs,
					session,
					values,
					instancesFor,
				),
			),
		);
	}
	return marks;
}

export type SearchOpeningCheck = (
	evaluate: SearchInputConstraintDeviceOptions["evaluateOnDevice"],
) => Promise<void>;

/** Core's query manager evaluates each requirement and each answered
 * prompt's full assertion on both platforms, before drawing any widgets.
 * A false assertion records a field error, so the screen still opens.
 * A failed evaluation stops it, even on Android. Keep the emitted AND
 * order, including imported checks that place a guard before a pattern. */
export function readSearchScreenConditionsAtOpen(
	searchInputs: readonly SearchInputDef[],
	startingValues: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	menu: Module | undefined = environment.doc.modules[environment.moduleUuid],
): SearchOpeningCheck | undefined {
	if (!searchInputs.length) return;
	const opening = { ...environment, openingSearch: true as const };
	const values = withSeededHiddenValues(
		searchInputs,
		startingValues,
		session,
		opening,
	);
	const evaluation = searchCheckEvaluation(
		searchInputs,
		values,
		session,
		opening,
	);
	const { answers } = evaluation;
	const contexts = moduleExpressionContexts(
		environment.doc,
		environment.moduleUuid,
		environment.lookup?.naming,
	);
	const config = menu?.caseListConfig;
	const emission =
		config && answers.size
			? previewSearchChecks(
					environment.doc,
					environment.moduleUuid,
					config,
					menu?.caseType,
					environment.lookup,
				)
			: undefined;
	const prompts = emission ? searchPromptGuards(emission) : undefined;

	function* reads(): Generator<
		{ input: SearchInputDef; xpath: SearchScreenXPath },
		void,
		boolean
	> {
		for (const input of searchInputs) {
			const tree = (predicate: Expression, slot: ConstraintCheck["slot"]) =>
				searchScreenTree(
					predicate,
					contexts({ slot, member: { searchInputUuid: input.uuid } }),
					session,
					environment.lookup,
				);
			const check = (test: WireExpr) =>
				evaluation.evaluate(test, prompts?.rejections.get(test));
			const when = input.kind !== "hidden" && input.required?.when;
			if (when && judgeable(when, opening, undefined)) {
				const result = check(tree(when, "search_input_required_when"));
				if (typeof result === "object") yield { input, xpath: result };
			}
			if (!answers.get(input.name)) continue;
			const rule = input.kind !== "hidden" && input.validation?.rule;
			if (rule && !judgeable(rule, opening, undefined)) continue;
			const authored = rule
				? tree(rule, "search_input_validation_rule")
				: undefined;
			for (const test of promptValidationTests(
				input,
				prompts?.guards.get(input.name),
				authored,
			)) {
				const result = check(test);
				const holds =
					typeof result === "object" ? yield { input, xpath: result } : result;
				if (!holds) break;
			}
		}
	}

	const initial = reads();
	const first = initial.next();
	if (first.done) return;
	// Each subscription owns its cursor. An obsolete screen can stop
	// sending checks without changing the next opening's answers.
	let resume = true;
	return async (evaluate) => {
		const checks = resume ? initial : reads();
		let step = resume ? first : checks.next();
		resume = false;
		while (!step.done) {
			const { input, xpath } = step.value;
			let holds: boolean;
			try {
				holds = await evaluate(xpath);
			} catch (error) {
				throw (
					previewDataRefusalOf(error) ??
					new PreviewDataRefusal({
						kind: "search-opening-check",
						input: input.label || input.name,
					})
				);
			}
			step = checks.next(holds);
		}
	};
}

/** One constraint to judge: which prompt, what it says, and how the
 *  predicate's verdict decides it. `predicate` is absent for an
 *  unconditional requirement, which fires on a blank answer outright. */
interface ConstraintCheck {
	readonly slot: "search_input_required_when" | "search_input_validation_rule";
	readonly message: string;
	readonly predicate: Expression | undefined;
	readonly fires: (holds: boolean | undefined) => boolean;
}

/** Core evaluates each required condition before testing whether the
 * answer is present. A failing expression can stop an answered prompt.
 * Web Apps also checks a missing or whitespace-only widget, accepting
 * an explicitly encoded "" from Search for blank. A validation error
 * takes precedence over that widget error (`query.js::getError`). */
function constraintChecks(
	searchInputs: readonly SearchInputDef[],
	values: SearchInputValues,
	options?: SearchInputConstraintOptions,
) {
	const expressionValues = withSearchInputExpressionValues(
		searchInputs,
		values,
	);
	const widgetAnswers = options?.widgetAnswers;
	const widgets =
		widgetAnswers === values
			? expressionValues
			: widgetAnswers &&
				withSearchInputExpressionValues(searchInputs, widgetAnswers);
	return (
		input: SearchInputDef,
		guarded: boolean,
	): readonly ConstraintCheck[] => {
		if (input.kind === "hidden" || input.kind === "address") return [];
		const checks: ConstraintCheck[] = [];
		const answer = expressionValues.get(input.name) ?? "";
		const widget = widgets?.get(input.name);
		const missingWidget =
			widgets !== undefined &&
			(widget === undefined || (widget !== "" && widget.trim() === ""));
		const required = requiredCheck(input, answer === "" || missingWidget);
		if (required !== undefined) checks.push(required);
		if (
			answer !== "" &&
			input.validation !== undefined &&
			!guarded &&
			!options?.guardedPrompts?.has(input.name)
		) {
			checks.push({
				slot: "search_input_validation_rule",
				message: searchInputValidationMessage(input) ?? "",
				predicate: input.validation.rule,
				fires: (holds) => holds === false,
			});
		}
		return checks;
	};
}

function requiredCheck(
	input: VisibleSearchInputDef,
	missing: boolean,
): ConstraintCheck | undefined {
	const message = searchInputRequiredMessage(input);
	if (message === undefined || input.required === undefined) return undefined;
	const when = input.required.when;
	if (!missing && when === undefined) return undefined;
	return {
		slot: "search_input_required_when",
		message,
		predicate: when,
		fires: (holds) => missing && (when === undefined || holds === true),
	};
}

/**
 * Return the scalar verdict or a pattern to judge on the device. A session
 * read before the worker is resolved, missing lookup rows, or a pattern
 * without an engine leaves the condition unjudged.
 */
function constraintJudge(
	searchInputs: readonly SearchInputDef[],
	values: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	options: SearchInputConstraintOptions | undefined,
	instancesFor = searchCheckEvaluation(
		searchInputs,
		values,
		session,
		environment,
	).instancesFor,
	mode: "synchronous" | "device" = "synchronous",
): (
	predicate: Expression | undefined,
	inputUuid: Uuid,
	slot: ConstraintCheck["slot"],
) => boolean | SearchScreenXPath | undefined {
	const contexts = moduleExpressionContexts(
		environment.doc,
		environment.moduleUuid,
		environment.lookup?.naming,
	);
	return (predicate, inputUuid, slot) => {
		if (predicate === undefined) return undefined;
		if (!judgeable(predicate, environment, options)) return undefined;
		const worker = needsWorker(predicate);
		if (worker && mode === "synchronous") return undefined;
		const evaluate = worker
			? emitPreviewSearchPredicate
			: evaluatePreviewSearchPredicate;
		try {
			return evaluate(
				predicate,
				contexts({ slot, member: { searchInputUuid: inputUuid } }),
				environment,
				searchInputs,
				session,
				values,
				instancesFor,
			);
		} catch (error) {
			if (earlierAnswerOnDevice(error, environment)) return undefined;
			throw error;
		}
	};
}

function needsWorker(expression: Expression): boolean {
	let found = false;
	walkExpressionNodes(expression, (node) => {
		if (
			node.kind === "matches-pattern" ||
			(node.kind === "call" && searchCheckNeedsWorker(node.fn))
		)
			found = true;
	});
	return found;
}

export function judgeable(
	predicate: Expression,
	environment: PreviewSearchEnvironment,
	options: SearchInputConstraintOptions | undefined,
): boolean {
	if (
		options?.sessionIndependentOnly === true &&
		predicateReadsSession(predicate)
	) {
		return false;
	}
	return (
		(environment.caseDatabase != null ||
			!expressionReadsCaseDatabase(predicate)) &&
		predicateLookupsCovered(predicate, environment.lookup)
	);
}

function predicateReadsSession(predicate: Expression): boolean {
	let reads = false;
	walkExpressionTerms(predicate, (term) => {
		if (
			term.kind === "session-user" ||
			term.kind === "session-user-property" ||
			term.kind === "session-context"
		) {
			reads = true;
		}
	});
	return reads;
}
