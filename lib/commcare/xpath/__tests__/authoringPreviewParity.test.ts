import { describe, expect, it } from "vitest";
import { functionRow } from "@/lib/domain/expression/vocabulary/functions";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import { ASYNC_XPATH_FUNCTIONS } from "@/lib/preview/xpath/asyncEvaluator";
import { PREVIEW_EXECUTABLE_PATH_INITIALIZERS } from "@/lib/preview/xpath/evaluator";
import { PREVIEW_EXECUTABLE_FUNCTIONS } from "@/lib/preview/xpath/functions";
import { JAVAROSA_PATH_INITIALIZERS } from "../functionCapabilities";

// Registration is a separate invariant from execution. Native value and Preview
// function tests own behavioral compatibility; these sets detect missing wiring.
describe("XPath admission and Preview registration agreement", () => {
	const registered = new Set([
		...PREVIEW_EXECUTABLE_FUNCTIONS,
		...ASYNC_XPATH_FUNCTIONS,
	]);
	const admitted = [...FUNCTION_REGISTRY.keys()].filter(
		(name) => !JAVAROSA_PATH_INITIALIZERS.has(name),
	);

	it("evaluates every ordinary function admitted for authored XPath", () => {
		// Preview evaluates the text Nova prints, so a lowered spelling is
		// evaluated through the functions it prints as: a starting date and
		// time prints as its argument alone and needs none
		// (`formExpressionRuntime.ts` reads `default_value` through
		// `fromExpression.ts::toWire`).
		const missing = admitted.filter((name) => {
			if (registered.has(name)) return false;
			const surface = functionRow(name)?.surface;
			return !(
				surface?.kind === "lowered" &&
				surface.to.every((target) => registered.has(target))
			);
		});
		expect(missing).toEqual([]);
	});

	it("registers no function authored XPath does not admit", () => {
		expect([...registered].filter((name) => !admitted.includes(name))).toEqual(
			[],
		);
	});

	it("registers each admitted path initializer", () => {
		expect([...PREVIEW_EXECUTABLE_PATH_INITIALIZERS].sort()).toEqual(
			[...JAVAROSA_PATH_INITIALIZERS].sort(),
		);
	});
});
