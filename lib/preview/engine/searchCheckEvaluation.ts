import { searchCountTokenRejection } from "@/lib/commcare/csql/runtimeCsqlNumericSafety";
import type { RuntimeCsqlRejection } from "@/lib/commcare/csql/segment";
import {
	buildRuntimeCsqlPromptValidations,
	type ComposedXPathQuery,
} from "@/lib/commcare/suite/case-search/xpathQuery";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { SerializedWire, WireExpr } from "@/lib/commcare/xpath/wire/tree";
import { materializableCaseTypes, type SearchInputDef } from "@/lib/domain";
import { partAnswer } from "@/lib/domain/answers";
import { searchCountThreshold } from "@/lib/domain/expression/searchSubcaseCount";
import { toBoolean } from "@/lib/preview/xpath/coerce";
import { evaluate } from "@/lib/preview/xpath/evaluator";
import { dayNumberEpochOf } from "@/lib/preview/xpath/types";
import {
	WorkerPatternRequired,
	wirePatternHandler,
} from "@/lib/preview/xpath/wirePatterns";
import type { PreviewSearchSessionValues } from "./identity";
import {
	type SearchInputValues,
	searchInputInstanceValues,
} from "./runtimeBindings";
import {
	type PreviewSearchEnvironment,
	type SearchScreenXPath,
	searchScreenInstances,
	withSeededHiddenValues,
} from "./searchExpressionEvaluation";

/** The same static guards and their exact test identities are used on
 * opening and on submission. No answer or device data belongs here. */
export const searchPromptGuards = partAnswer(
	"preview search prompt guards",
	(emission: Pick<ComposedXPathQuery, "runtimeRejections">) => {
		const rejections = new Map<WireExpr, RuntimeCsqlRejection>();
		const guards = buildRuntimeCsqlPromptValidations(emission, rejections);
		return { guards, rejections };
	},
);

/** One validation pass over one set of answers, as in Core's
 * RemoteQuerySessionManager.validateUserAnswers. A generated rejection
 * reads exactly what was posted. An authored check can also see a missing
 * hidden default. Usually these are the same bag. Never keep either
 * projection across an edit, an opening or a change of worker. */
export function searchCheckEvaluation(
	searchInputs: readonly SearchInputDef[],
	values: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
) {
	const instancesFor = searchScreenInstances(session, environment);
	const project = (input: SearchInputValues) =>
		searchInputInstanceValues(searchInputs, input, {
			opening: environment.openingSearch,
			searchAnswerSource: session.searchAnswerSource,
		});
	let posted: SearchInputValues | undefined;
	let seeded: SearchInputValues | undefined;
	let generatedCases: ReturnType<typeof materializableCaseTypes> | undefined;
	const supplied = () => {
		posted ??= project(values);
		return posted;
	};
	const authored = () => {
		if (seeded) return seeded;
		const input = withSeededHiddenValues(
			searchInputs,
			values,
			session,
			environment,
		);
		seeded = input === values ? supplied() : project(input);
		return seeded;
	};

	return {
		get answers() {
			return supplied();
		},
		instancesFor: (needed: ReadonlySet<string>) =>
			instancesFor(authored(), needed),
		evaluate(check: WireExpr, rejection?: RuntimeCsqlRejection) {
			if (environment.sessionData === undefined && readsSessionData(check))
				return undefined;
			const answers = rejection ? supplied() : authored();
			const test = rejection
				? searchCountCheck(check, rejection, answers)
				: check;
			const printed = serializeWire(test, {
				target: rejection ? "suite" : "preview",
			});
			const needed = new Set(Array.from(printed.instances, ({ id }) => id));
			const needsCases = needed.has("casedb");
			if (needsCases) {
				generatedCases ??= materializableCaseTypes(environment.doc);
			}
			const instances = instancesFor(
				answers,
				needed,
				needsCases ? generatedCases : undefined,
			);
			return evaluateCheck(test, printed, instances, session);
		},
	};
}

/**
 * Whether an obligation holds over the Search screen's world: the answers,
 * the session with the datums supplied before the list, and, where the
 * environment holds them, the device's cases, places and lookup tables.
 *
 * An obligation that reads part of that world the environment does not hold
 * (the server holds no device snapshot) is not judged here: the browser,
 * which holds it, judges it with the search's runtime values
 * (`searchCsqlRuntime.ts`), and a row it finds rejected finds nothing.
 * If evaluation reaches a worker-only pattern, return the whole check
 * with these same bindings for the Search screen. Global and silent
 * rejections reach the server through the evaluated query wrapper.
 */
function evaluateCheck(
	test: WireExpr,
	printed: SerializedWire,
	instances: SearchScreenXPath["instances"],
	session: PreviewSearchSessionValues,
): boolean | SearchScreenXPath | undefined {
	// A supplied, empty groups instance is available. A missing instance
	// is the device's to judge.
	for (const instance of printed.instances)
		if (!instances.has(instance.id)) return undefined;
	try {
		return toBoolean(
			evaluate(printed.text, {
				contextPath: "",
				position: 1,
				getValue: () => undefined,
				resolveXPathInstance: (id) => instances.get(id),
				invokeGeneratedFunction: wirePatternHandler(test, printed),
				dayNumberEpoch: dayNumberEpochOf(session),
			}),
		);
	} catch (error) {
		if (!(error instanceof WorkerPatternRequired)) throw error;
		return { source: printed.text, instances };
	}
}

/** Whether a condition reads a session datum, `session/data/<id>`. */
function readsSessionData(wire: WireExpr): boolean {
	switch (wire.k) {
		case "path":
			return (
				(wire.root.k === "instance" &&
					wire.root.decl.id === "commcaresession" &&
					wire.steps[0]?.name === "session" &&
					wire.steps[1]?.name === "data") ||
				wire.steps.some((step) => step.predicates.some(readsSessionData))
			);
		case "cmp":
		case "arith":
			return readsSessionData(wire.left) || readsSessionData(wire.right);
		case "and":
		case "or":
			return wire.items.some(readsSessionData);
		case "neg":
			return readsSessionData(wire.value);
		case "call":
			return wire.args.some(readsSessionData);
		case "expansion":
		case "paren":
			return readsSessionData(wire.expr);
		default:
			return false;
	}
}

/** Core's number() and HQ's double() both convert dates to day counts.
 * Only subcase-count sends the input as a bare numeric token. The printer
 * normalizes every zero, and its presence and branch conditions still
 * decide whether the token is sent. Prompt assertions negate the rejection. */
export function searchCountCheck(
	test: WireExpr,
	{ condition, kind, inputNames }: RuntimeCsqlRejection,
	answers: SearchInputValues,
): WireExpr {
	if (kind !== "nonnegative-whole-number" || inputNames?.length !== 1)
		return test;
	const answer = answers.get(inputNames[0]);
	if (!answer) return test;
	if (
		searchCountThreshold({ kind: "number", text: answer.trim() }) !== undefined
	)
		return test;

	const rejected = searchCountTokenRejection(condition, inputNames[0]);
	if (rejected === undefined) return test;
	return test === condition ? rejected : w.not(rejected);
}
