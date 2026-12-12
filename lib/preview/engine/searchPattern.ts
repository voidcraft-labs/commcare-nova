import { wireChildren } from "@/lib/commcare/xpath/wire/serialize";
import type { SerializedWire, WireExpr } from "@/lib/commcare/xpath/wire/tree";
import { parseAdmittedXPath } from "../xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "../xpath/generatedJavaRosaFunctions";
import type { EvalContext } from "../xpath/types";

export class WorkerPatternRequired extends Error {}

/** The printer preserves regex and replace calls in tree order, including
 * repeated uses of a shared subtree. Pair them with the evaluator's parsed
 * call sites before execution: a predicate can visit one site many times,
 * and a short circuit can skip another altogether. */
function generatedPatternOffsets(wire: WireExpr, source: string): Set<number> {
	const calls: Extract<WireExpr, { k: "call" }>[] = [];
	function visit(node: WireExpr) {
		if (node.k === "call" && (node.fn === "regex" || node.fn === "replace"))
			calls.push(node);
		for (const child of wireChildren(node)) visit(child);
	}
	visit(wire);
	const generated = new Set<number>();
	let index = 0;
	parseAdmittedXPath(source).iterate({
		enter(node) {
			if (node.name !== "FunctionName") return;
			const name = source.slice(node.from, node.to);
			if (name !== "regex" && name !== "replace") return;
			const call = calls[index++];
			if (call?.fn !== name) throw new WorkerPatternRequired();
			if (!call.authoredPattern) generated.add(node.from);
		},
	});
	if (index !== calls.length) throw new WorkerPatternRequired();
	return generated;
}

/** A written or calculated pattern always needs Java, even if its text
 * happens to equal one of the constants Nova uses in generated XPath. */
export function searchPatternHandler(
	wire: WireExpr,
	printed: SerializedWire,
): NonNullable<EvalContext["invokeGeneratedFunction"]> {
	const generated = printed.usesAuthoredPattern
		? generatedPatternOffsets(wire, printed.text)
		: undefined;
	return (name, args, offset) => {
		if (name !== "regex" && name !== "replace") return { kind: "unsupported" };
		if (generated && !generated.has(offset)) throw new WorkerPatternRequired();
		const result = invokeGeneratedJavaRosaFunction(name, args);
		if (result.kind === "unsupported") throw new WorkerPatternRequired();
		return result;
	};
}
