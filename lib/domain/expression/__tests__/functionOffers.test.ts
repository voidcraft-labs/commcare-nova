/**
 * What every authoring surface offers of the function table equals what the
 * commit gate admits, in every slot of the admission fixture documents and
 * for every stored call: a function is offered at a place iff the checker
 * admits its seed there, and a function the place does not offer is refused
 * there in every probe the admission record holds of it.
 */
import { describe, expect, it } from "vitest";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type { Expression } from "@/lib/domain/expression/types";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import { eq } from "../builders";
import { expressionChildren } from "../children";
import type { ExpressionContext } from "../context";
import {
	CALL_ROWS,
	functionCallSeed,
	insideRowQuery,
	offeredCalls,
	offeredXPathFunctions,
} from "../functionOffers";
import { type CheckPath, expressionContextAtPath } from "../typeChecker";
import {
	admissionSites,
	siteKey,
} from "../vocabulary/__tests__/admissionFixture";
import { admissionProbes } from "../vocabulary/__tests__/admissionProbes";

/** The refusals that say a call does not stand here, as opposed to a type
 *  the surrounding slot wants. */
function admissionRefusal(
	expression: Expression,
	ctx: ExpressionContext,
): string | undefined {
	let errors: ReturnType<typeof checkExpression>["errors"];
	try {
		errors = checkExpression(expression, ctx).errors;
	} catch {
		// A probe below a function's least arity the checker cannot type
		// (`baseline.generated.json` records it as thrown).
		return "threw";
	}
	return errors.find((error) => error.code === "arm-unavailable")?.reason;
}

/** A seed where the slot's expectation puts a value: a condition compares
 *  it, any other slot holds it. */
function placed(seed: Expression, ctx: ExpressionContext): Expression {
	return ctx.profile.expectation.kind === "condition" ? eq(seed, seed) : seed;
}

/** The first call in `root`, its path and a rebuild of `root` with another
 *  expression in its place. */
function callPlace(root: Expression):
	| {
			readonly call: Extract<Expression, { kind: "call" }>;
			readonly path: CheckPath;
			readonly replace: (next: Expression) => Expression;
	  }
	| undefined {
	const visit = (
		node: Expression,
		path: CheckPath,
		rebuild: (next: Expression) => Expression,
	): ReturnType<typeof callPlace> => {
		if (node.kind === "call") return { call: node, path, replace: rebuild };
		for (const child of expressionChildren(node, path)) {
			if (child.kind !== "expression") continue;
			const value = child.value as Expression;
			const found = visit(value, child.path, (next) =>
				rebuild(swap(node, value, next) as Expression),
			);
			if (found !== undefined) return found;
		}
		return undefined;
	};
	return visit(root, [], (next) => next);
}

/** `node` with the object `from` (held somewhere inside it) replaced. */
function swap(node: unknown, from: unknown, to: unknown): unknown {
	if (node === from) return to;
	if (Array.isArray(node)) return node.map((item) => swap(item, from, to));
	if (node !== null && typeof node === "object")
		return Object.fromEntries(
			Object.entries(node).map(([key, value]) => [key, swap(value, from, to)]),
		);
	return node;
}

const admitsAt = (ctx: ExpressionContext) => (candidate: Expression) =>
	admissionRefusal(placed(candidate, ctx), ctx) === undefined;

describe("function offers", () => {
	const sites = admissionSites().flatMap((site) => {
		const context = slotContext(site.doc, site.ref, site.lookupTypes);
		return context === undefined ? [] : [[siteKey(site), context] as const];
	});

	it("resolves every fixture slot", () => {
		expect(sites.length).toBeGreaterThan(100);
	});

	it("offers a stored call exactly where the gate admits its seed", () => {
		const mismatches: string[] = [];
		for (const [key, context] of sites) {
			const offered = new Set(
				offeredCalls(context, admitsAt(context)).map((offer) => offer.name),
			);
			for (const [name] of CALL_ROWS) {
				const refusal = admissionRefusal(
					placed(functionCallSeed(name), context),
					context,
				);
				if (offered.has(name) !== (refusal === undefined))
					mismatches.push(
						`${key} ${name}: offered=${offered.has(name)} refusal=${refusal}`,
					);
			}
		}
		expect(mismatches).toEqual([]);
	});

	// Every recorded call probe at every site, each asking the gate about
	// every function the place could offer: 2.4 to 2.8 s where it finished on
	// a CI shard runner. A slower runner reached Vitest's 5 s default before
	// the work ended, so that is no ceiling. 15 s is about five times the
	// longest finish measured.
	it("offers, at the place each recorded probe's call stands, every call the gate admits there", () => {
		const probes = admissionProbes();
		const mismatches: string[] = [];
		for (const [key, context] of sites) {
			for (const [probe, expression] of probes) {
				if (!probe.startsWith("call:")) continue;
				const root = placed(expression, context);
				if (admissionRefusal(root, context) !== undefined) continue;
				const found = callPlace(root);
				if (found === undefined) continue;
				const at = expressionContextAtPath(root, context, found.path);
				const admits = (candidate: Expression) =>
					admissionRefusal(found.replace(candidate), context) === undefined;
				const offered = offeredCalls(at, admits, {
					nested: insideRowQuery(at, context),
				}).map((offer) => offer.name);
				if (!offered.includes(found.call.fn))
					mismatches.push(`${key} ${probe}`);
			}
		}
		expect(mismatches).toEqual([]);
	}, 15_000);

	it("completes in form logic exactly the names the place holds", () => {
		for (const [key, context] of sites) {
			if (context.ruleSet !== "form") continue;
			const names = offeredXPathFunctions(context, admitsAt(context));
			for (const name of FUNCTION_REGISTRY.keys()) {
				// A stored call is offered where the gate admits its seed;
				// every other name the form parser reads stands in form logic.
				const call = CALL_ROWS.find(([candidate]) => candidate === name);
				const admitted =
					call === undefined ||
					admissionRefusal(
						placed(functionCallSeed(call[0]), context),
						context,
					) === undefined;
				expect(names.has(name), `${key} ${name}`).toBe(admitted);
			}
		}
	});
});
