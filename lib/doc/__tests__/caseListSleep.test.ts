/**
 * `sleep()` in a case list's filter and calculated sort, through the commit
 * gate every editor shares (`mutationCommitVerdict`).
 *
 * CommCare runs both: Core tests each case of a list with the filter as its
 * predicate and works out each case's sort value once as the list loads, and
 * `XPathSleepFunc.evalBody` waits, then returns its second argument as it
 * evaluated. The owner's ruling holds them as CommCare runs them, and
 * Preview's case store returns the value without waiting. The plausible
 * failure is the refusal Nova had before (`detail-node-test` and
 * `detail-order` gave `sleep` no cell), which this suite tells apart from an
 * otherwise identical control by the findings each candidate adds.
 *
 * A menu whose Search sends the list filter to CommCare HQ's case search,
 * and the order of such a menu, keep `sleep()` out: HQ's case search
 * registers no `sleep` (`csql-fn:*`), and a calculated sort with Search is
 * later work. Each refusal says which.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CalculatedSort,
	type PlatformFeatureId,
	platformFeatureUses,
} from "@/lib/domain";
import {
	and,
	eq,
	gt,
	literal,
	lt,
	now,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { holdFixture, U } from "./placementHoldFixture";

const SORT = U("sleep-sort");

const sleep = (wait: Expression, value: Expression): Expression => ({
	kind: "call",
	fn: "sleep",
	args: [wait, value],
});

const AGE = term(prop("patient", "age"));
const ADULT = eq(term(prop("patient", "age")), term(literal("18")));

/** The fixture's patient list, with Search on when `searchable`. */
function base(searchable: boolean): BlueprintDoc {
	return produce(holdFixture().doc, (draft) => {
		const module = draft.modules[draft.moduleOrder[0]];
		if (searchable) module.caseSearchConfig = {};
	});
}

function withFilter(doc: BlueprintDoc, filter: Expression): BlueprintDoc {
	return produce(doc, (draft) => {
		const config = draft.modules[draft.moduleOrder[0]].caseListConfig;
		if (config === undefined) throw new Error("The fixture lists cases.");
		config.filter = filter;
	});
}

function withSort(doc: BlueprintDoc, expression: Expression): BlueprintDoc {
	return produce(doc, (draft) => {
		const config = draft.modules[draft.moduleOrder[0]].caseListConfig;
		if (config === undefined) throw new Error("The fixture lists cases.");
		const rule: CalculatedSort = {
			uuid: SORT,
			expression,
			direction: "asc",
			priority: 0,
		};
		config.calculatedSorts = [rule];
	});
}

/** The messages of the gate's findings for the edit from `from` to `to`. */
function findings(from: BlueprintDoc, to: BlueprintDoc): string[] {
	const verdict = mutationCommitVerdict(
		from,
		diffDocsToMutations(from, to),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	return verdict.ok ? [] : verdict.findings.map(({ message }) => message);
}

/** What `candidate` adds to the findings `control` already has. */
function added(
	from: BlueprintDoc,
	control: BlueprintDoc,
	candidate: BlueprintDoc,
): string[] {
	const kept = findings(from, control);
	return findings(from, candidate).filter((message) => !kept.includes(message));
}

describe("sleep() in a case list on a menu without Search", () => {
	const from = base(false);

	it("admits the list as the control admits it", () => {
		expect(findings(from, withFilter(from, ADULT))).toEqual([]);
		expect(findings(from, withSort(from, AGE))).toEqual([]);
	});

	it.each([
		["a test of each case", sleep(term(literal(250)), ADULT)],
		["a wait read from the case", sleep(AGE, ADULT)],
		["a blank wait", sleep(term(literal("")), ADULT)],
		["a wait that is no number", sleep(term(literal("soon")), ADULT)],
		[
			"a negative wait, which fails as the device does",
			sleep(term(literal(-1)), ADULT),
		],
		[
			"the value inside a comparison",
			eq(sleep(term(literal(5)), AGE), term(literal("18"))),
		],
	] satisfies [string, Expression][])(
		"holds %s in the filter",
		(_shape, filter) => {
			expect(findings(from, withFilter(from, filter))).toEqual([]);
		},
	);

	it.each([
		["a case's value", sleep(term(literal(250)), AGE)],
		["a wait read from the case", sleep(AGE, AGE)],
		// Core reads it as a wait of 0 (`FunctionUtils.toInt`).
		["a wait that is no number", sleep(term(literal("soon")), AGE)],
	] satisfies [string, Expression][])(
		"holds %s as the order",
		(_shape, expression) => {
			expect(findings(from, withSort(from, expression))).toEqual([]);
		},
	);
});

describe("sleep() in a case list on a menu with Search", () => {
	const from = base(true);

	it("keeps it out of the filter CommCare HQ's case search reads, and says why", () => {
		expect(
			added(
				from,
				withFilter(from, ADULT),
				withFilter(from, sleep(term(literal(250)), ADULT)),
			),
		).toContainEqual(
			expect.stringContaining(
				"This menu's Search sends the list filter to CommCare HQ's case search, which has no sleep(). You can remove it from this formula.",
			),
		);
	});

	it("keeps it out of the order, and says why", () => {
		expect(
			added(
				from,
				withSort(from, AGE),
				withSort(from, sleep(term(literal(250)), AGE)),
			),
		).toEqual([
			expect.stringContaining(
				"sleep() waits before it gives each case's value. Nova holds that in a list's order only on a menu without Search. You can remove it from this formula.",
			),
		]);
	});
});

// What Nova lists as differing by platform (`platformUses.ts`). The notes of
// `sleep()` and of `random()` and `uuid()` describe form logic, which Web
// Apps works out again each time the worker answers a question; a list's
// filter and order run once for each case as the list loads on both
// platforms, so those notes would be false there. The plausible failure: the
// notes listed for a menu whose only `sleep()` is in its list. The `now()`
// control shows the same filter and order are walked.
describe("what differs by platform for sleep() in a case list", () => {
	const from = base(false);
	const RANDOM: Expression = { kind: "call", fn: "random", args: [] };
	const uses = (doc: BlueprintDoc, feature: PlatformFeatureId) =>
		platformFeatureUses(doc, { features: new Set([feature]) }).map(
			(use) => use.site,
		);
	const control = (expression: Expression) => gt(expression, term(literal(0)));

	it("names no form logic note for the filter", () => {
		const doc = withFilter(
			from,
			and(
				sleep(term(literal(250)), ADULT),
				control(now()),
				lt(RANDOM, term(literal(0.5))),
			),
		);
		expect(uses(doc, "now")).toHaveLength(1);
		expect(uses(doc, "pause")).toEqual([]);
		expect(uses(doc, "random-and-unique-id")).toEqual([]);
	});

	it("names no form logic note for the order", () => {
		expect(uses(withSort(from, control(now())), "now")).toHaveLength(1);
		expect(
			uses(withSort(from, sleep(term(literal(250)), AGE)), "pause"),
		).toEqual([]);
		expect(uses(withSort(from, RANDOM), "random-and-unique-id")).toEqual([]);
	});
});
