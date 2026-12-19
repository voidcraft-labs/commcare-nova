// Which arguments Preview evaluates, over the checked-in control
// `proof/native/core/resources/branch-evaluation/rows.json` that
// `proof/native/core/BranchEvaluationRuntimeTest.java` holds to Core's own
// answers: an arm `if()` or `cond()` does not select and an operand `and` or
// `or` does not need are never evaluated, every other function evaluates all
// its arguments, and `coalesce()` evaluates its arms again while it selects
// one. A refusal in an arm Core skips must not stop Preview, and a random()
// there must record no reading in the worker's history, which the server's
// replay draws from.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateAsync } from "../asyncEvaluator";
import { evaluate } from "../evaluator";
import { XPathReplayLimitError } from "../fallbackReads";
import type { EvalContext } from "../types";
import type { ObserveVolatile } from "../volatileValues";

interface BranchRow {
	readonly id: string;
	readonly xpath: string;
	readonly expect?: string;
	readonly throws?: "XPathTypeMismatchException";
	readonly draws: number;
}

/** Preview's refusal of `date('nope')`, where Core throws
 * XPathTypeMismatchException (`functions.ts`, `date`). */
const DATE_REFUSAL = "The XPath date() value is invalid in Preview.";

const control = JSON.parse(
	readFileSync(
		join(
			process.cwd(),
			"proof/native/core/resources/branch-evaluation/rows.json",
		),
		"utf8",
	),
) as { readonly random: number; readonly rows: readonly BranchRow[] };

/** A context whose random() answers the control's value and counts its draws. */
function counted(): { context: EvalContext; draws: () => number } {
	let draws = 0;
	const observeVolatile: ObserveVolatile = (name, _args, read) => {
		if (name !== "random") return read();
		draws++;
		return control.random;
	};
	return {
		context: {
			getValue: () => undefined,
			resolveInstance: () => ({ kind: "unsupported" }),
			contextPath: "/data",
			position: 1,
			observeVolatile,
		},
		draws: () => draws,
	};
}

function expectCore(result: unknown, row: BranchRow, name: string): void {
	const expected = row.expect ?? "";
	if (typeof result === "number") {
		expect(result, name).toBeCloseTo(Number(expected), 9);
	} else {
		expect(result, name).toBe(expected);
	}
}

function nested(value: string, depth: number) {
	let expression = value;
	for (let i = 0; i < depth; i++) expression = `coalesce('', ${expression})`;
	return expression;
}

describe("Search checks with nested fallbacks", () => {
	it("reads a stable answer once, even under a skipped wait", async () => {
		let reads = 0;
		const context: EvalContext = {
			searchScreen: true,
			contextPath: "/answer",
			position: 1,
			getValue: () => {
				reads++;
				return "ready";
			},
		};
		expect(evaluate(nested("string(.)", 12), context)).toBe("ready");
		expect(reads).toBe(1);
		await expect(
			evaluateAsync(
				nested("if(true(), string(.), sleep(-1, 'unused'))", 12),
				context,
			),
		).resolves.toBe("ready");
		expect(reads).toBe(2);
	});

	it("keeps the eager draw and wait order, including a later failure", async () => {
		const visits: string[] = [];
		const context: EvalContext = {
			...counted().context,
			searchScreen: true,
			observeVolatile: (name) => {
				visits.push(name);
				return name === "uuid" ? "later" : visits.length / 10;
			},
		};
		const tools = {
			delay: async (ms: number) => {
				visits.push(`wait ${ms}`);
			},
		};
		await expect(
			evaluateAsync("coalesce(sleep(2, random()), uuid())", context, tools),
		).resolves.toBe(0.4);
		expect(visits).toEqual(["random", "wait 2", "uuid", "random", "wait 2"]);
		visits.length = 0;
		await expect(
			evaluateAsync(
				"coalesce(sleep(2, random()), date('nope'))",
				context,
				tools,
			),
		).rejects.toThrow(DATE_REFUSAL);
		expect(visits).toEqual(["random", "wait 2"]);
	});

	it("allows 64 visits per reached call and stops before another wait", async () => {
		const { context, draws } = counted();
		const screen = { ...context, searchScreen: true };
		expect(evaluate(nested("random()", 6), screen)).toBe(control.random);
		expect(draws()).toBe(64);
		expect(() => evaluate(nested("random()", 7), screen)).toThrow(
			XPathReplayLimitError,
		);
		expect(draws()).toBe(128);
		let waits = 0;
		await expect(
			evaluateAsync(nested("sleep(1, 'ok')", 7), screen, {
				delay: async () => {
					waits++;
				},
			}),
		).rejects.toThrow(XPathReplayLimitError);
		expect(waits).toBe(64);
	});
});

describe("the arguments Preview evaluates, as Core evaluates them", () => {
	it("holds every row of the Core-checked control", () => {
		expect(control.rows.length).toBeGreaterThan(20);
	});

	it.each(control.rows.map((row) => [row.id, row] as const))(
		"%s (synchronous)",
		(_id, row) => {
			const { context, draws } = counted();
			const name = `${row.id}: ${row.xpath}`;
			if (row.throws) {
				expect(() => evaluate(row.xpath, context), name).toThrow(DATE_REFUSAL);
			} else {
				expectCore(evaluate(row.xpath, context), row, name);
			}
			expect(draws(), `${name}: random() draws`).toBe(row.draws);
		},
	);

	it.each(control.rows.map((row) => [row.id, row] as const))(
		"%s (worker)",
		async (_id, row) => {
			const { context, draws } = counted();
			const name = `${row.id}: ${row.xpath}`;
			if (row.throws) {
				await expect(evaluateAsync(row.xpath, context), name).rejects.toThrow(
					DATE_REFUSAL,
				);
			} else {
				expectCore(await evaluateAsync(row.xpath, context), row, name);
			}
			expect(draws(), `${name}: random() draws`).toBe(row.draws);
		},
	);
});
