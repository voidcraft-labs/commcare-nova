import type { RuntimeCsqlRejection } from "@/lib/commcare/csql/segment";
import {
	buildRuntimeCsqlPromptValidations,
	type ComposedXPathQuery,
} from "@/lib/commcare/suite/case-search/xpathQuery";
import { SEARCH_INPUT_ROWS } from "@/lib/commcare/xpath/wire/instances";
import {
	serializeWire,
	wireChildren,
} from "@/lib/commcare/xpath/wire/serialize";
import type { SerializedWire, WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type BlueprintDoc,
	materializableCaseTypes,
	type SearchInputDef,
	type Uuid,
} from "@/lib/domain";
import { documentAnswerBy, partAnswer } from "@/lib/domain/answers";
import { earlierSearchInputs } from "@/lib/domain/expression/context";
import { searchCheckNeedsWorker } from "@/lib/preview/xpath/asyncFunctions";
import { toBoolean } from "@/lib/preview/xpath/coerce";
import { evaluate } from "@/lib/preview/xpath/evaluator";
import {
	type XPathInstance,
	XPathInvalidPathError,
} from "@/lib/preview/xpath/runtimeValues";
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
import {
	SEARCH_INPUT_INSTANCE_ID,
	searchInputXPathInstance,
} from "./xpathInstances";

const earlierAnswerIds = documentAnswerBy(
	"earlier Search answer instance ids for Results",
	(moduleUuid: Uuid) => moduleUuid,
	(doc: BlueprintDoc, moduleUuid: Uuid) => {
		const suppliers = earlierSearchInputs(doc, moduleUuid)?.suppliers;
		const ids = new Set<string>();
		if (suppliers)
			for (const name of suppliers.values())
				ids.add(`${SEARCH_INPUT_INSTANCE_ID}:${name}`);
		return ids;
	},
);

/** Only the Results replay lacks the device's query history. Decide at
 * the actual read so a skipped branch cannot hide a failed check. Never
 * defer a broken reference in a loaded instance or an unknown source. */
export function earlierAnswerOnDevice(
	error: unknown,
	environment: PreviewSearchEnvironment,
): boolean {
	return (
		environment.replayingSubmission === true &&
		error instanceof XPathInvalidPathError &&
		error.missingInstance &&
		error.missedIn !== null &&
		earlierAnswerIds(environment.doc, environment.moduleUuid).has(
			error.missedIn,
		)
	);
}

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

/** One pass over the checks on the prompts or the pieces of a request.
 * A generated check for each field should read only that field, even on
 * Android where the request itself enforces the guard. */
export function searchCheckInstances(
	session: PreviewSearchSessionValues,
	environment: PreviewSearchEnvironment,
) {
	const screen = searchScreenInstances(session, environment);
	const suppliers = environment.earlierSearchAnswers?.size
		? earlierSearchInputs(environment.doc, environment.moduleUuid)?.suppliers
		: undefined;
	const named = new WeakMap<SearchInputValues, Map<string, XPathInstance>>();
	return function instancesFor(
		answers: SearchInputValues,
		needed: ReadonlySet<string>,
		test: WireExpr,
		caseTypes?: ReturnType<typeof materializableCaseTypes>,
	) {
		const instances = screen(answers, needed, caseTypes, suppliers);
		if (
			!answers.size ||
			(!needed.has(SEARCH_INPUT_INSTANCE_ID) && !needed.has("search-input"))
		)
			return instances;
		const names = namedAnswerReads(test);
		if (!names) return instances;
		let byName = named.get(answers);
		if (!byName) {
			byName = new Map();
			named.set(answers, byName);
		}
		const key = JSON.stringify([...names]);
		let instance = byName.get(key);
		if (!instance) {
			const selected = new Map<string, string>();
			for (const name of names) {
				const value = answers.get(name);
				if (value !== undefined) selected.set(name, value);
			}
			if (selected.size === answers.size) return instances;
			// A missing field among other answers is a valid empty node-set.
			// Preserve that path without sending another answer's value.
			if (!selected.size) {
				const first = answers.keys().next();
				if (!first.done) selected.set(first.value, "");
			}
			instance = searchInputXPathInstance(selected, SEARCH_INPUT_INSTANCE_ID);
			byName.set(key, instance);
		}
		const projected = new Map(instances);
		for (const id of [SEARCH_INPUT_INSTANCE_ID, "search-input"])
			if (needed.has(id)) projected.set(id, instance);
		return projected;
	};
}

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
	const instancesFor = searchCheckInstances(session, environment);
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
		instancesFor: (needed: ReadonlySet<string>, test: WireExpr) =>
			instancesFor(authored(), needed, test),
		evaluate(check: WireExpr, rejection?: RuntimeCsqlRejection) {
			if (environment.sessionData === undefined && readsSessionData(check))
				return undefined;
			const answers = rejection ? supplied() : authored();
			const printed = serializeWire(check, {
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
				check,
				needsCases ? generatedCases : undefined,
			);
			return evaluateCheck(check, printed, instances, session, environment);
		},
	};
}

/** Narrow only exact field[@name = '…'] reads. The scalar guard emitted by
 * guardValue tests whether any field exists. A count used as a value, a
 * wildcard or any other collection read needs every field in device order. */
function namedAnswerReads(test: WireExpr): ReadonlySet<string> | undefined {
	const names = new Set<string>();
	function visit(node: WireExpr, existenceOnly = false): boolean {
		// position(reference) reads the node's original sibling index.
		// Selecting just the named field would move it to the front.
		if (node.k === "call" && node.fn === "position" && node.args.length)
			return false;
		if (
			node.k === "cmp" &&
			node.op === ">" &&
			node.right.k === "num" &&
			node.right.value === 0 &&
			node.left.k === "call" &&
			node.left.fn === "count" &&
			node.left.args.length === 1
		)
			return visit(node.left.args[0], true);
		if (
			node.k !== "path" ||
			node.root.k !== "instance" ||
			(node.root.decl.id !== SEARCH_INPUT_INSTANCE_ID &&
				node.root.decl.id !== "search-input")
		)
			return wireChildren(node).every((child) => visit(child));
		const [root, field] = node.steps;
		if (
			node.steps.length !== 2 ||
			root.axis !== "child" ||
			root.name !== SEARCH_INPUT_ROWS.root ||
			root.predicates.length ||
			field.axis !== "child" ||
			field.name !== SEARCH_INPUT_ROWS.row
		)
			return false;
		if (!field.predicates.length) return existenceOnly;
		const [filter] = field.predicates;
		if (
			field.predicates.length !== 1 ||
			filter.k !== "cmp" ||
			filter.op !== "=" ||
			filter.right.k !== "str" ||
			filter.left.k !== "path" ||
			filter.left.root.k !== "context" ||
			filter.left.steps.length !== 1
		)
			return false;
		const [attribute] = filter.left.steps;
		if (
			attribute.axis !== "attribute" ||
			attribute.name !== "name" ||
			attribute.predicates.length
		)
			return false;
		names.add(filter.right.value);
		return true;
	}
	return visit(test) ? names : undefined;
}

/** A generated pattern runs locally if reached. Other worker calls must
 * start there, without drawing entropy or evaluating an earlier operand
 * twice. This includes clauses of a combined, guarded assertion. */
function requiresWorker(test: WireExpr): boolean {
	if (
		test.k === "call" &&
		test.fn !== "regex" &&
		test.fn !== "replace" &&
		searchCheckNeedsWorker(test.fn)
	)
		return true;
	return wireChildren(test).some(requiresWorker);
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
	environment: PreviewSearchEnvironment,
): boolean | SearchScreenXPath | undefined {
	// A server replay can lack the device's snapshot. An earlier Search,
	// however, can be absent on the device itself. Only a path actually
	// reached by Core's lazy operators reads that instance. Let the evaluator
	// make the decision so a disabled branch cannot skip the entire rule.
	for (const instance of printed.instances)
		if (!instances.has(instance.id) && !instance.id.startsWith("search-input:"))
			return undefined;
	if (requiresWorker(test)) return { source: printed.text, instances };
	try {
		return toBoolean(
			evaluate(printed.text, {
				searchScreen: true,
				contextPath: "",
				position: 1,
				getValue: () => undefined,
				resolveXPathInstance: (id) => instances.get(id),
				invokeGeneratedFunction: wirePatternHandler(test, printed),
				dayNumberEpoch: dayNumberEpochOf(session),
			}),
		);
	} catch (error) {
		if (earlierAnswerOnDevice(error, environment)) return undefined;
		if (!(error instanceof WorkerPatternRequired)) throw error;
		return { source: printed.text, instances };
	}
}

/** Whether a condition reads a session datum, `session/data/<id>`. */
function readsSessionData(wire: WireExpr): boolean {
	return (
		(wire.k === "path" &&
			wire.root.k === "instance" &&
			wire.root.decl.id === "commcaresession" &&
			wire.steps[0]?.name === "session" &&
			wire.steps[1]?.name === "data") ||
		wireChildren(wire).some(readsSessionData)
	);
}
