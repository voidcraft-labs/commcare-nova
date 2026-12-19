import { expect, it, vi } from "vitest";
import {
	coalesce,
	concat,
	count,
	eq,
	ifExpr,
	literal,
	prop,
	term,
} from "../builders";
import { priorCaseChildren } from "../caseChildCount";
import type { Expression } from "../types";

const property = (name: string) => term(prop("visit", name));
const size = () => count(term({ kind: "choice-row-node", detail: "children" }));
const text = (value: Expression): Expression => ({
	kind: "call",
	fn: "string",
	args: [value],
});

it("walks a wide cond once and counts only properties read by the selected path", () => {
	const args: Expression[] = [];
	const otherwise = size();
	const counts: Expression[] = [];
	const width = 4096;
	for (let i = 0; i < width; i++) {
		const current = size();
		counts.push(current);
		args.push(
			eq(property(`question_${i}`), literal("yes")),
			concat(text(property(`answer_${i}`)), current),
		);
	}
	args.push(text(otherwise));
	const before = priorCaseChildren({ kind: "call", fn: "cond", args });
	expect(before?.size).toBe(width + 1);
	// All tests prior to this answer form one shared prefix, even in
	// the final fallback. No answer inherits a sibling's scalar reads.
	let tail = before?.get(otherwise);
	for (let i = width - 1; i >= 0; i--) {
		const answer = before?.get(counts[i]);
		if (
			answer?.name !== `answer_${i}` ||
			tail?.name !== `question_${i}` ||
			answer.previous !== tail
		)
			throw new Error(`Lost the shared test prefix at arm ${i}.`);
		tail = tail.previous;
	}
	expect(tail).toBeNull();
});

it("combines a read in the first answer with the same read in the next test", () => {
	const after = size();
	const choice = (early: Expression): Expression => ({
		kind: "call",
		fn: "cond",
		args: [
			eq(property("case_name"), literal("Ada")),
			early,
			eq(property("phone"), literal("")),
			term(literal("none")),
			term(literal("set")),
		],
	});
	expect(
		priorCaseChildren(concat(choice(text(property("phone"))), after))?.get(
			after,
		),
	).toEqual({ name: "phone", previous: null });
	expect(
		priorCaseChildren(concat(choice(term(literal("known"))), after)),
	).toBeUndefined();
});

it("summarizes nested eager fallbacks without replaying the inner calculation at every level", () => {
	const after = size();
	let reads = 0;
	const forced = text(property("phone"));
	Object.defineProperty(forced, "kind", {
		get() {
			reads++;
			return "call";
		},
	});
	let value: Expression = forced;
	for (let i = 0; i < 48; i++) value = coalesce(value, term(literal("")));
	expect(priorCaseChildren(concat(value, after))?.get(after)).toEqual({
		name: "phone",
		previous: null,
	});
	expect(reads).toBeLessThan(100);
});

it("combines direct and lazy reads only once the surrounding scalar consumes the result", () => {
	const phone = property("phone");
	const same = ifExpr(
		eq(property("case_name"), literal("Ada")),
		text(phone),
		phone,
	);
	const after = size();
	const field = (value: Expression) => concat(value, term(literal("/")), after);
	expect(priorCaseChildren(field(text(same)))?.get(after)).toEqual({
		name: "phone",
		previous: null,
	});
	expect(priorCaseChildren(field(same))).toBeUndefined();
	// A read by the guard and a lazy read in the same answer cannot
	// stand in for the branch which returned without touching phone.
	const skipped = ifExpr(
		eq(property("case_name"), literal("Ada")),
		term(literal("known")),
		ifExpr(eq(phone, literal("yes")), phone, phone),
	);
	expect(priorCaseChildren(field(text(skipped)))).toBeUndefined();
});

it("compares a fallback's branch keys once for an entire run of child counts", () => {
	const width = 256;
	const fields = Array.from({ length: width }, (_, i) =>
		text(property(`field_${i}`)),
	);
	const counts = Array.from({ length: width }, size);
	const branch = ifExpr(
		eq(property("case_name"), literal("Ada")),
		concat(text(property("phone")), ...fields),
		concat(
			fields[width - 1],
			...fields.slice(0, -1).reverse(),
			text(property("phone")),
			...counts.map(text),
		),
	);
	const fallback = coalesce(branch, term(literal("x")));
	// The two passes see the same names in different orders. Measure
	// actual name comparisons without a machine-dependent time budget.
	let additions = 0;
	class MeteredSet<T> extends Set<T> {
		override add(value: T) {
			if (typeof value === "string" && value.startsWith("field_")) additions++;
			return super.add(value);
		}
	}
	vi.stubGlobal("Set", MeteredSet);
	try {
		const planned = priorCaseChildren(fallback);
		expect(planned?.size).toBe(width);
		expect(additions).toBeLessThan(width * 4);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("stops at the first ambiguous count in an alternating fallback", () => {
	let reads = 0;
	const width = 256;
	const pairs = Array.from({ length: width }, (_, i) => [
		text(
			term({
				kind: "prop",
				caseType: "visit",
				get property() {
					reads++;
					return `field_${i}`;
				},
			}),
		),
		text(size()),
	]);
	const fallback = coalesce(
		concat(term(literal("x")), ...pairs.flat()),
		term(literal("x")),
	);
	expect(priorCaseChildren(fallback)).toBeUndefined();
	expect(reads).toBe(width + 1);
});
