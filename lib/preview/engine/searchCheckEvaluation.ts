import { numericInputRejectionGate } from "@/lib/commcare/csql/runtimeCsqlNumericSafety";
import type { RuntimeCsqlRejection } from "@/lib/commcare/csql/segment";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import { materializableCaseTypes, type SearchInputDef } from "@/lib/domain";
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
	withSeededHiddenValues,
} from "./searchExpressionEvaluation";
import { searchScreenXPathInstances } from "./xpathInstances";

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
export function evaluateCheck(
	check: WireExpr,
	caseListConfig: { readonly searchInputs: readonly SearchInputDef[] },
	values: SearchInputValues,
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
	rejection?: RuntimeCsqlRejection,
): boolean | SearchScreenXPath | undefined {
	if (environment.sessionData === undefined && readsSessionData(check))
		return undefined;
	const answers = searchInputInstanceValues(
		caseListConfig.searchInputs,
		rejection
			? values
			: withSeededHiddenValues(
					caseListConfig.searchInputs,
					values,
					session,
					environment,
				),
		{
			opening: environment.openingSearch,
			searchAnswerSource: session.searchAnswerSource,
		},
	);
	const test = rejection ? numericCheck(check, rejection, answers) : check;
	const printed = serializeWire(test, {
		target: rejection ? "suite" : "preview",
	});
	// Each question can have several checks. Build and transfer only the
	// restored records each check actually reads, even for a worker check.
	const requiredInstances = new Set(
		Array.from(printed.instances, ({ id }) => id),
	);
	const instances = searchScreenXPathInstances({
		requiredInstances,
		session,
		answers,
		sessionData: environment.sessionData,
		lookupData: environment.lookup,
		caseDatabase: environment.caseDatabase ?? undefined,
		caseTypes: requiredInstances.has("casedb")
			? materializableCaseTypes(environment.doc)
			: undefined,
		organization: environment.doc,
	});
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

const UNSIGNED_CSQL_NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
const SIGNED_CSQL_NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NEGATIVE_ZERO = /^-0(?:\.0*)?$/;

/** The CSQL printer prefixes a numeric rejection with its presence and
 * branch conditions. Only the last operand checks the number. A malformed
 * token fails there, while every selector still sees the original answer.
 * A prompt tests the negation of the request's rejection. */
function numericCheck(
	test: WireExpr,
	{ condition, kind, inputNames }: RuntimeCsqlRejection,
	answers: SearchInputValues,
): WireExpr {
	if (kind !== "whole-number" && kind !== "nonnegative-whole-number")
		return test;
	if (inputNames?.length !== 1) return test;
	const answer = answers.get(inputNames[0]);
	if (!answer) return test;
	const token = answer.trim();
	// A child count canonicalizes negative zero before sending it.
	const validSpelling =
		kind === "whole-number"
			? SIGNED_CSQL_NUMBER.test(token)
			: UNSIGNED_CSQL_NUMBER.test(token) || NEGATIVE_ZERO.test(token);
	if (validSpelling) return test;

	const rejected = numericInputRejectionGate(condition, kind, inputNames[0]);
	if (rejected === undefined) return test;
	return test === condition ? rejected : w.not(rejected);
}
