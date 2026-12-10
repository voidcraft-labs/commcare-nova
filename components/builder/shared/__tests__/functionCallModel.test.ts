// components/builder/shared/__tests__/functionCallModel.test.ts
//
// The function card's state model against the admission cells and the
// commit gate, in every slot of the admission fixture documents: the menu
// lists exactly the functions the place offers, every edit the card makes
// (choose a function, add or remove an argument) keeps a call the gate
// admits as to its function and arity, and each argument is typed by the
// row. No React or DOM renderer.

import { describe, expect, it } from "vitest";
import {
	CALL_ROWS,
	type CallFunction,
	checkExpression,
	type Expression,
	type ExpressionContext,
	type ExpressionOfKind,
	eq,
	functionCallSeed,
	literal,
	offeredCalls,
	slotContext,
	term,
} from "@/lib/domain/expression";
import {
	admissionSites,
	siteKey,
} from "@/lib/domain/expression/vocabulary/__tests__/admissionFixture";
import { functionRow } from "@/lib/domain/expression/vocabulary/functions";
import { argumentName, FUNCTION_COPY } from "../functionCallCopy";
import {
	addArgument,
	argumentBounds,
	canAddArgument,
	canRemoveArgument,
	changeFunction,
	functionArguments,
	functionMenu,
	functionResultTypes,
	functionTextArgumentNote,
	removeArgument,
} from "../functionCallModel";

/** The refusals that say a call does not stand here: its function or its
 *  number of arguments, as opposed to a type the slot wants. */
function admissionRefusal(
	expression: Expression,
	ctx: ExpressionContext,
): string | undefined {
	return checkExpression(expression, ctx).errors.find(
		(error) => error.code === "arm-unavailable",
	)?.reason;
}

const placed = (call: Expression, ctx: ExpressionContext): Expression =>
	ctx.profile.expectation.kind === "condition" ? eq(call, call) : call;

const SITES = admissionSites().flatMap((site) => {
	const context = slotContext(site.doc, site.ref, site.lookupTypes);
	return context === undefined ? [] : [[siteKey(site), context] as const];
});

const admitsAt = (ctx: ExpressionContext) => (candidate: Expression) =>
	admissionRefusal(placed(candidate, ctx), ctx) === undefined;

/** Every argument count a card can reach from a function's seed by adding
 *  arguments, up to four more steps. */
function reachable(fn: CallFunction): ExpressionOfKind<"call">[] {
	const calls = [functionCallSeed(fn)];
	for (let step = 0; step < 4; step++) {
		const last = calls[calls.length - 1];
		if (last === undefined || !canAddArgument(last)) break;
		calls.push(addArgument(last));
	}
	return calls;
}

describe("the function card's state model", () => {
	it("lists exactly the functions each place offers, once, by family", () => {
		for (const [key, context] of SITES) {
			const admits = admitsAt(context);
			const listed = functionMenu(context, admits, false).flatMap((group) =>
				group.offers.map((offer) => offer.name),
			);
			expect([...listed].sort(), key).toEqual(
				offeredCalls(context, admits)
					.map((offer) => offer.name)
					.sort(),
			);
			expect(new Set(listed).size, key).toBe(listed.length);
		}
	});

	it("keeps every function the menu changes to admitted at its place", () => {
		for (const [key, context] of SITES) {
			const admits = admitsAt(context);
			const offered = offeredCalls(context, admits).map((offer) => offer.name);
			const from = offered[0];
			if (from === undefined) continue;
			// From a call with several arguments, so the carried arguments are
			// exercised too.
			const start = reachable(from).at(-1) ?? functionCallSeed(from);
			for (const fn of offered) {
				const next = changeFunction(start, fn);
				const { least, most } = argumentBounds(fn);
				expect(next.args.length, `${key} ${fn}`).toBeGreaterThanOrEqual(least);
				if (most !== undefined)
					expect(next.args.length, `${key} ${fn}`).toBeLessThanOrEqual(most);
				expect(
					admissionRefusal(placed(next, context), context),
					`${key} ${fn}`,
				).toBeUndefined();
			}
		}
	});

	it("adds and removes arguments only within each row's arity", () => {
		// Form logic holds every stored call but the Date and time default,
		// so each row's arity is the only rule the gate applies there.
		const form = SITES.find(([key]) => key === "form/calculate:h")?.[1];
		if (form === undefined) throw new Error("Missing the form fixture slot.");
		for (const [fn] of CALL_ROWS) {
			if (fn === "device-datetime-default") continue;
			for (const call of reachable(fn)) {
				expect(
					admissionRefusal(call, form),
					`${fn} with ${call.args.length}`,
				).toBeUndefined();
				for (let index = 0; index < call.args.length; index++) {
					if (!canRemoveArgument(call, index)) continue;
					const removed = removeArgument(call, index);
					expect(removed.args.length).toBeLessThan(call.args.length);
					expect(
						admissionRefusal(removed, form),
						`${fn} without argument ${index} of ${call.args.length}`,
					).toBeUndefined();
				}
			}
			// The least arity is never removed below.
			const seed = functionCallSeed(fn);
			for (let index = 0; index < seed.args.length; index++)
				if (
					seed.args.length - argumentBounds(fn).step <
					argumentBounds(fn).least
				)
					expect(canRemoveArgument(seed, index), `${fn} ${index}`).toBe(false);
		}
	});

	it("removes the group the removed argument belongs to, keeping every other argument where it was", () => {
		const named = (fn: CallFunction, names: readonly string[]) =>
			({
				kind: "call",
				fn,
				args: names.map((name) => term(literal(name))),
			}) as ExpressionOfKind<"call">;
		const kept = (call: ExpressionOfKind<"call">) =>
			call.args.map((arg) =>
				arg.kind === "term" && arg.term.kind === "literal"
					? arg.term.value
					: undefined,
			);
		// `cond`'s pairs lead and its fallback is last: removing a test or
		// its value removes that pair and keeps the fallback.
		const cond = named("cond", ["t0", "v0", "t1", "v1", "else"]);
		const condAfter: readonly (readonly string[])[] = [
			["t1", "v1", "else"],
			["t1", "v1", "else"],
			["t0", "v0", "else"],
			["t0", "v0", "else"],
		];
		for (const [index, expected] of condAfter.entries()) {
			expect(canRemoveArgument(cond, index), `cond ${index}`).toBe(true);
			expect(kept(removeArgument(cond, index)), `cond ${index}`).toEqual(
				expected,
			);
		}
		expect(canRemoveArgument(cond, 4)).toBe(false);
		// A weighted checklist's two leading arguments are fixed; each later
		// condition and weight is one group.
		const checklist = named("weighted-checklist", [
			"min",
			"max",
			"c0",
			"w0",
			"c1",
			"w1",
		]);
		expect(kept(removeArgument(checklist, 2))).toEqual([
			"min",
			"max",
			"c1",
			"w1",
		]);
		expect(kept(removeArgument(checklist, 5))).toEqual([
			"min",
			"max",
			"c0",
			"w0",
		]);
	});

	it("types each argument by the row and names it", () => {
		for (const [fn, row] of CALL_ROWS) {
			const count = Math.max(row.minArgs, 3);
			const uses = functionArguments(fn, count);
			for (const [index, use] of uses.entries()) {
				expect(use.name, `${fn} ${index}`).toBe(argumentName(fn, index, count));
				if (fn === "cond") {
					expect(use.kind).toBe(
						index % 2 === 0 && index < count - 1 ? "condition" : "value",
					);
					continue;
				}
				expect(use.kind).toBe("value");
				if (use.kind !== "value") continue;
				expect(use.constraint.accepts === "any", `${fn} ${index}`).toBe(
					row.paramTypes?.[index] !== "number",
				);
			}
			expect(FUNCTION_COPY[fn].label.length).toBeGreaterThan(0);
		}
		expect(functionArguments("cond", 5).map((use) => use.name)).toEqual([
			"When",
			"Use",
			"When",
			"Use",
			"Otherwise",
		]);
	});

	it("says what each function gives as the checker types it", () => {
		const form = SITES.find(([key]) => key === "form/calculate:h")?.[1];
		if (form === undefined) throw new Error("Missing the form fixture slot.");
		for (const [fn] of CALL_ROWS) {
			const types = functionResultTypes(fn);
			if (types === undefined || fn === "device-datetime-default") continue;
			const checked = checkExpression(functionCallSeed(fn), form).type;
			const data = checked?.data;
			if (typeof data !== "string") continue;
			expect(types, `${fn} gives ${data}`).toContain(data);
		}
	});

	it("says beside a function which of its arguments CommCare stops on when one is not text", () => {
		let noted = 0;
		for (const [fn] of CALL_ROWS) {
			const positions = functionRow(fn)?.textArguments ?? [];
			const note = functionTextArgumentNote(fn);
			if (positions.length === 0) {
				expect(note, fn).toBeUndefined();
				continue;
			}
			noted++;
			const uses = functionArguments(fn, argumentBounds(fn).least);
			for (const position of positions)
				expect(note, fn).toContain(uses[position]?.name);
			expect(note, fn).toContain("CommCare stops with an error");
		}
		expect(noted).toBeGreaterThan(0);
		expect(functionTextArgumentNote("count-selected")).toBe(
			"CommCare stops with an error when Selected choices is a number, a yes or no or a date. You can wrap such a value in string().",
		);
	});
});
