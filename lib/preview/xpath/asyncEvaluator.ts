import type { SyntaxNode, Tree } from "@lezer/common";
import { ASYNC_XPATH_FUNCTIONS } from "./asyncFunctions";
import { type ChoiceProjection, projectChoices } from "./choiceRows";
import { toBoolean, toNumber, xpathToString } from "./coerce";
import { type DayNumberEpoch, evaluateInDeviceZone } from "./coreDays";
import {
	applyContextualPathStep,
	casePath,
	caseProjection,
	DeferredCasePath,
	directExpressionChildren,
	evaluateArgument,
	evaluateSyntaxNode,
	filterCandidates,
	filterSteps,
	fixtureComparisonFallback,
	functionArguments,
	getBinaryOperands,
	isInstanceRootFilter,
	parseAdmittedXPath,
	planFixtureComparison,
	type XPathArgument,
} from "./evaluator";
import { fallbackScope, observeFallback } from "./fallbackReads";
import { invokeFormTextFunction, invokeFunction } from "./functions";
import { prepareOpenJdk17Pattern } from "./javaPatternNamedCharacters";
import { javaRosaRegex, javaRosaReplace } from "./javaPatternRuntime";
import { javaRosaDecryptString, javaRosaEncryptString } from "./javaRosaCrypto";
import { javaRosaSleep } from "./javaRosaSleep";
import {
	applyXPathBinaryOperation,
	isOrderedComparison,
	isXPathBinaryOperation,
	missingXPathBinaryOperand,
	prepareXPathLeftOperand,
} from "./operatorSemantics";
import {
	isXPathCoreNull,
	isXPathNodeSet,
	unpackXPathRuntimeValue,
	XPathNodeSet,
	type XPathRuntimeValue,
} from "./runtimeValues";
import { dayNumberEpochOf, type EvalContext, type XPathValue } from "./types";

export { ASYNC_XPATH_FUNCTIONS };

export interface XPathAsyncEvaluationTools {
	readonly deviceTimeZone?: string;
	readonly signal?: AbortSignal;
	readonly delay?: (milliseconds: number) => Promise<void>;
	readonly crypto?: Pick<Crypto, "getRandomValues" | "subtle">;
	readonly encryptString?: (
		message: string,
		keyBase64: string,
		algorithm: string,
	) => Promise<string>;
	readonly decryptString?: (
		payloadBase64: string,
		keyBase64: string,
		algorithm: string,
	) => Promise<string>;
}

type Evaluation = XPathAsyncEvaluationTools & {
	requiresAsync(node: SyntaxNode): boolean;
};

/** Async companion to evaluateRuntime. A subtree that contains no yielding
 * function is evaluated exactly once by the synchronous evaluator. */
export async function evaluateRuntimeAsync(
	expression: string,
	context: EvalContext,
	tools: XPathAsyncEvaluationTools = {},
): Promise<XPathRuntimeValue> {
	const source = expression.trim();
	if (source === "") return "";
	const tree = parseAdmittedXPath(source);
	return evaluateAsyncNode(tree.topNode, source, context, {
		...tools,
		requiresAsync: asyncSubtrees(tree, source),
	});
}

/** Evaluate every itemset reference in the requesting form's case tree.
 * The worker and signed replay must observe the very same row reads. */
export async function evaluateChoiceProjection(
	source: string,
	context: EvalContext,
	projection: ChoiceProjection,
	tools: XPathAsyncEvaluationTools,
) {
	const nodes = await evaluateRuntimeAsync(source, context, tools);
	const reads = projectChoices(nodes, context, projection);
	let step = reads.next();
	while (!step.done) {
		throwIfAborted(tools.signal);
		const value = await evaluateRuntimeAsync(
			step.value.source,
			step.value.context,
			tools,
		);
		step = reads.next(xpathToString(value));
	}
	return step.value;
}

export async function evaluateAsync(
	expression: string,
	context: EvalContext,
	tools: XPathAsyncEvaluationTools = {},
): Promise<XPathValue> {
	return unpackXPathRuntimeValue(
		await evaluateRuntimeAsync(expression, context, tools),
	);
}

async function evaluateAsyncNode(
	node: SyntaxNode,
	source: string,
	context: EvalContext,
	tools: Evaluation,
): Promise<XPathRuntimeValue> {
	throwIfAborted(tools.signal);
	if (!tools.requiresAsync(node)) {
		return evaluateInDeviceZone(tools.deviceTimeZone, () =>
			evaluateSyntaxNode(node, source, context),
		);
	}

	const type = node.type.name;
	if (type === "XPath") {
		const child = firstExpressionChild(node);
		return child === undefined
			? ""
			: evaluateAsyncNode(child, source, context, tools);
	}
	if (type === "Invoke") {
		return readArgument(
			await evaluateAsyncInvoke(node, source, context, tools),
			source,
			context,
			tools,
		);
	}
	if (type === "Filtered") {
		return evaluateAsyncFilter(node, source, context, tools);
	}
	if (type === "Child" || type === "Descendant") {
		if (type === "Descendant") {
			throw new Error("Unsupported XPath descendant axis in JavaRosa: //");
		}
		const projection = caseProjection(node, source, context);
		if (projection)
			return evaluateAsyncFilter(
				projection.filtered,
				source,
				context,
				tools,
				projection.expand,
			);
		const expressions = directExpressionChildren(node);
		const beginsAtRoot = node.firstChild?.type.name === "/";
		let base: XPathRuntimeValue;
		let step: SyntaxNode | undefined;
		if (beginsAtRoot) {
			if (!context.mainInstance) {
				throw new Error("Absolute XPath path has no main instance.");
			}
			base = new XPathNodeSet([context.mainInstance.root()]);
			step = expressions[0];
		} else {
			const baseNode = expressions[0];
			step = expressions[1];
			base = baseNode
				? await evaluateAsyncNode(baseNode, source, context, tools)
				: new XPathNodeSet([]);
		}
		if (!isXPathNodeSet(base)) {
			throw new Error("XPath path root did not evaluate to a nodeset.");
		}
		return step
			? applyContextualPathStep(base, node, step, source, context)
			: base;
	}
	if (type === "UnaryNegativeExpr") {
		const [operand] = getBinaryOperands(node);
		if (!operand) return 0;
		const value = await evaluateAsyncNode(operand, source, context, tools);
		return evaluateInDeviceZone(
			tools.deviceTimeZone,
			() => -toNumber(value, dayNumberEpochOf(context)),
		);
	}
	if (type === "AndExpr" || type === "OrExpr") {
		const [left, right] = getBinaryOperands(node);
		if (!left || !right) return false;
		const leftValue = toBoolean(
			await evaluateAsyncNode(left, source, context, tools),
		);
		if (type === "AndExpr" && !leftValue) return false;
		if (type === "OrExpr" && leftValue) return true;
		return toBoolean(await evaluateAsyncNode(right, source, context, tools));
	}
	if (type === "UnionExpr") {
		throw new Error("Unsupported XPath nodeset union operation in JavaRosa.");
	}
	if (isXPathBinaryOperation(type)) {
		const [left, right] = getBinaryOperands(node);
		if (!left || !right) return missingXPathBinaryOperand(type);
		const lhs = isOrderedComparison(type)
			? await evaluateAsyncArgument(left, source, context, tools)
			: prepareXPathLeftOperand(
					await evaluateAsyncNode(left, source, context, tools),
				);
		const rhs = await evaluateAsyncArgument(right, source, context, tools);
		const leftValue =
			lhs instanceof DeferredCasePath
				? prepareXPathLeftOperand(
						await evaluateAsyncNode(lhs.path, source, context, tools),
					)
				: lhs;
		const rightValue = await readArgument(rhs, source, context, tools);
		return evaluateInDeviceZone(tools.deviceTimeZone, () =>
			applyXPathBinaryOperation(
				type,
				leftValue,
				rightValue,
				dayNumberEpochOf(context),
			),
		);
	}

	const first = firstExpressionChild(node);
	return first === undefined
		? ""
		: evaluateAsyncNode(first, source, context, tools);
}

async function evaluateAsyncArgument(
	node: SyntaxNode,
	source: string,
	context: EvalContext,
	tools: Evaluation,
): Promise<XPathArgument> {
	throwIfAborted(tools.signal);
	if (!tools.requiresAsync(node))
		return evaluateInDeviceZone(tools.deviceTimeZone, () =>
			evaluateArgument(node, source, context),
		);
	if (casePath(node, source, context)) return new DeferredCasePath(node);
	return node.type.name === "Invoke"
		? evaluateAsyncInvoke(node, source, context, tools)
		: evaluateAsyncNode(node, source, context, tools);
}

function readArgument(
	value: XPathArgument,
	source: string,
	context: EvalContext,
	tools: Evaluation,
) {
	return value instanceof DeferredCasePath
		? evaluateAsyncNode(value.path, source, context, tools)
		: value;
}

async function evaluateAsyncInvoke(
	node: SyntaxNode,
	source: string,
	context: EvalContext,
	tools: Evaluation,
): Promise<XPathArgument> {
	const nameNode = node.getChild("FunctionName");
	const name = nameNode ? source.slice(nameNode.from, nameNode.to) : "";
	const argumentList = node.getChild("ArgumentList");
	const args = argumentList ? argumentNodes(argumentList) : [];

	if (name === "if") {
		const condition = args[0];
		const selected = toBoolean(
			condition
				? await evaluateAsyncNode(condition, source, context, tools)
				: "",
		)
			? args[1]
			: args[2];
		return selected
			? evaluateAsyncArgument(selected, source, context, tools)
			: "";
	}
	if (name === "cond") {
		for (let index = 0; index < args.length - 2; index += 2) {
			const predicate = args[index];
			if (
				predicate &&
				toBoolean(await evaluateAsyncNode(predicate, source, context, tools))
			) {
				const selected = args[index + 1];
				return selected
					? evaluateAsyncArgument(selected, source, context, tools)
					: "";
			}
		}
		const fallback = args.at(-1);
		return fallback
			? evaluateAsyncArgument(fallback, source, context, tools)
			: "";
	}
	if (name === "coalesce") {
		// As in the synchronous dispatcher, finish the eager pass in order.
		// Save only stable arguments. A deferred path stays unexpanded until
		// its turn, even if its predicate waits or draws.
		const scope = fallbackScope(context);
		const reads = scope.fallback;
		const eager: { value: XPathArgument; caseVersion: number }[] = [];
		for (const [i, arg] of args.entries()) {
			const observations = reads?.observations;
			const caseVersion = reads?.caseVersion;
			const value = await evaluateAsyncArgument(arg, source, scope, tools);
			if (caseVersion !== undefined && observations === reads?.observations)
				eager[i] = { value, caseVersion };
		}
		const saved = (i: number) => {
			const arg = eager[i];
			return arg && arg.caseVersion === reads?.caseVersion ? arg : undefined;
		};
		for (let i = 0; i + 1 < args.length; i++) {
			const stable = saved(i);
			const candidate = stable
				? await readArgument(stable.value, source, scope, tools)
				: await evaluateAsyncNode(args[i], source, scope, tools);
			// `XpathCoalesceFunc.isNull` skips Java's null as it skips a blank.
			if (isXPathCoreNull(candidate)) continue;
			const scalar = unpackXPathRuntimeValue(candidate);
			if (
				scalar !== "" &&
				!(typeof scalar === "number" && Number.isNaN(scalar))
			) {
				return scalar;
			}
		}
		const last = saved(args.length - 1);
		if (last) return last.value;
		const fallback = args.at(-1);
		return fallback
			? evaluateAsyncArgument(fallback, source, scope, tools)
			: "";
	}

	const raw: XPathArgument[] = [];
	for (const arg of args) {
		raw.push(await evaluateAsyncArgument(arg, source, context, tools));
	}

	if (name === "depend") return raw[0] ?? "";
	if (name === "sleep") {
		if (raw.length !== 2) throw new Error("sleep() requires two arguments.");
		const duration = await readArgument(raw[0], source, context, tools);
		const milliseconds = evaluateInDeviceZone(tools.deviceTimeZone, () =>
			javaInt32(duration, dayNumberEpochOf(context)),
		);
		if (milliseconds < 0) {
			throw new Error("Sleep duration must be a nonnegative integer.");
		}
		throwIfAborted(tools.signal);
		context.fallback?.observe(node.from, context.contextPath);
		if (tools.delay) await tools.delay(milliseconds);
		else await javaRosaSleep(milliseconds, undefined, tools.signal);
		throwIfAborted(tools.signal);
		return raw[1] ?? "";
	}
	const walk = functionArguments(name, raw);
	let step = evaluateInDeviceZone(tools.deviceTimeZone, () => walk.next());
	while (!step.done) {
		const value = await evaluateAsyncNode(step.value, source, context, tools);
		step = evaluateInDeviceZone(tools.deviceTimeZone, () => walk.next(value));
	}
	const values = step.value;
	if (name === "encrypt-string") {
		requireArity(name, values, 3);
		throwIfAborted(tools.signal);
		context.fallback?.observe(node.from, context.contextPath);
		const encrypted = await (
			tools.encryptString ??
			((message, key, algorithm) =>
				javaRosaEncryptString(message, key, algorithm, {
					crypto: tools.crypto,
					...(context.observeVolatile !== undefined && {
						randomBytes: (length) => {
							const sample = context.observeVolatile?.(
								"encrypt-iv",
								[length],
								() =>
									Array.from(
										(tools.crypto ?? globalThis.crypto).getRandomValues(
											new Uint8Array(length),
										),
										(byte) => byte.toString(16).padStart(2, "0"),
									).join(""),
							);
							if (typeof sample !== "string")
								throw new Error("Expected the worker's encryption nonce.");
							return Uint8Array.from({ length }, (_, index) =>
								Number.parseInt(sample.slice(index * 2, index * 2 + 2), 16),
							);
						},
					}),
				}))
		)(
			xpathToString(values[0] ?? ""),
			xpathToString(values[1] ?? ""),
			xpathToString(values[2] ?? ""),
		);
		throwIfAborted(tools.signal);
		return encrypted;
	}
	if (name === "decrypt-string") {
		requireArity(name, values, 3);
		throwIfAborted(tools.signal);
		const decrypted = await (
			tools.decryptString ??
			((payload, key, algorithm) =>
				javaRosaDecryptString(payload, key, algorithm, {
					crypto: tools.crypto,
				}))
		)(
			xpathToString(values[0] ?? ""),
			xpathToString(values[1] ?? ""),
			xpathToString(values[2] ?? ""),
		);
		throwIfAborted(tools.signal);
		return decrypted;
	}
	if (name === "regex") {
		requireArity(name, values, 2);
		throwIfAborted(tools.signal);
		const pattern = await prepareOpenJdk17Pattern(
			xpathToString(values[1] ?? ""),
		);
		throwIfAborted(tools.signal);
		return javaRosaRegex(xpathToString(values[0] ?? ""), pattern);
	}
	if (name === "replace") {
		requireArity(name, values, 3);
		throwIfAborted(tools.signal);
		const pattern = await prepareOpenJdk17Pattern(
			xpathToString(values[1] ?? ""),
		);
		throwIfAborted(tools.signal);
		return javaRosaReplace(
			xpathToString(values[0] ?? ""),
			pattern,
			xpathToString(values[2] ?? ""),
		);
	}
	if (name === "position") {
		if (values.length > 1) {
			throw new Error("position() accepts zero or one argument.");
		}
		if (values.length === 1) {
			const selected = values[0];
			if (!isXPathNodeSet(selected)) {
				throw new Error("position(reference) requires a nodeset.");
			}
			const first = selected.nodes[0];
			if (!first) {
				throw new Error("Unable to evaluate position() on an empty reference.");
			}
			return first.multiplicity;
		}
		context.checkPosition?.();
		if (context.position !== undefined) return context.position;
		// Core reads the context reference's last step
		// (`XPathPositionFunc.java::position`); a context with no node has
		// none, and Core fails there.
		if (context.contextNode === undefined)
			throw new Error("position() has no row or node to count here.");
		return context.contextNode.multiplicity;
	}

	const formTextInvocation = invokeFormTextFunction(
		name,
		values,
		context.formText,
	);
	if (formTextInvocation.kind === "handled") return formTextInvocation.value;
	const invocation = evaluateInDeviceZone(tools.deviceTimeZone, () =>
		invokeFunction(name, values, {
			locale: context.locale,
			dayNumberEpoch: dayNumberEpochOf(context),
			observeVolatile: observeFallback(context, node.from),
		}),
	);
	if (invocation.kind === "handled") return invocation.value;
	const generated = evaluateInDeviceZone(tools.deviceTimeZone, () =>
		context.invokeGeneratedFunction?.(
			name,
			values.map(unpackXPathRuntimeValue),
			node.from,
		),
	);
	if (generated?.kind === "handled") return generated.value;
	throw new Error(`Unsupported XPath function in Preview: ${name}()`);
}

async function evaluateAsyncFilter(
	node: SyntaxNode,
	source: string,
	context: EvalContext,
	tools: Evaluation,
	project?: (row: XPathNodeSet) => XPathNodeSet,
): Promise<XPathNodeSet> {
	const [baseNode, ...predicates] = filterSteps(node, source, context);
	const predicate = predicates[0];
	if (!baseNode || !predicate) return new XPathNodeSet([]);
	const base = await evaluateAsyncNode(baseNode, source, context, tools);
	if (!isXPathNodeSet(base)) {
		throw new Error(
			"Unsupported standalone XPath filter expression in JavaRosa.",
		);
	}
	if (isInstanceRootFilter(baseNode, source)) return base;
	const plan = planFixtureComparison(
		base,
		baseNode.type.name !== "Filtered" || base.batchedFixturePredicate,
		predicate,
		source,
		context,
	);
	if (plan) {
		try {
			const batch = plan.select(
				await evaluateAsyncNode(plan.right, source, context, tools),
			);
			if (batch) return batch;
		} catch (error) {
			if (!plan.fallbackOnInvalidPath || !fixtureComparisonFallback(error))
				throw error;
		}
	}
	const walk = filterCandidates(base, predicates, context, project);
	let step = walk.next();
	while (!step.done)
		step = walk.next(
			await evaluateAsyncNode(
				step.value.test,
				source,
				step.value.context,
				tools,
			),
		);
	return step.value;
}

// A nested fallback can contain one yielding call at the very bottom.
// Scanning all descendants again at each level makes even the first pass
// quadratic. For each start keep the shortest subtree containing a call.
// A shared start can belong to a synchronous left operand and its async
// parent, so the end matters too.
function asyncSubtrees(tree: Tree, source: string) {
	const ends = new Map<number, number>();
	let last = -1;
	tree.iterate({
		enter(node) {
			if (
				node.type.name === "FunctionName" &&
				ASYNC_XPATH_FUNCTIONS.has(source.slice(node.from, node.to))
			)
				last = node.from;
		},
		leave({ from, to }) {
			if (last >= from && !ends.has(from)) ends.set(from, to);
		},
	});
	return (node: SyntaxNode) => (ends.get(node.from) ?? Infinity) <= node.to;
}

function argumentNodes(argumentList: SyntaxNode): SyntaxNode[] {
	const args: SyntaxNode[] = [];
	let child = argumentList.firstChild;
	while (child) {
		if (!["(", ")", ","].includes(child.type.name)) args.push(child);
		child = child.nextSibling;
	}
	return args;
}

function firstExpressionChild(node: SyntaxNode): SyntaxNode | undefined {
	let child = node.firstChild;
	while (child && ["(", ")"].includes(child.type.name)) {
		child = child.nextSibling;
	}
	return child ?? undefined;
}

function requireArity(
	name: string,
	values: readonly XPathRuntimeValue[],
	expected: number,
): void {
	if (values.length !== expected) {
		throw new Error(`${name}() requires ${expected} arguments.`);
	}
}

/** FunctionUtils.toInt(...).intValue(), used by Core's sleep(). */
function javaInt32(value: XPathRuntimeValue, epoch: DayNumberEpoch): number {
	const number = toNumber(value, epoch);
	if (Number.isNaN(number)) return 0;
	if (number >= 2_147_483_647) return 2_147_483_647;
	if (number <= -2_147_483_648) return -2_147_483_648;
	return Math.trunc(number);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (!signal?.aborted) return;
	throw signal.reason ?? new DOMException("Cancelled", "AbortError");
}
