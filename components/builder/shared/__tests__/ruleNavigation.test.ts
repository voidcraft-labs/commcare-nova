// components/builder/shared/__tests__/ruleNavigation.test.ts
//
// The condition workbench opens a summary row by locating its path. Every
// path a card mounts a child editor at must be located to that child, or the
// row's click falls back to the parent and the child can never be edited.

import { describe, expect, it } from "vitest";
import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
import { testUuid } from "@/__tests__/helpers/uuid";
import { expressionEditVerdict } from "@/lib/doc/hooks/predicateVerdicts";
import type { CaseType } from "@/lib/domain";
import {
	ANY_CONSTRAINT,
	arith,
	CALL_ROWS,
	concat,
	count,
	type Expression,
	eq,
	formatDate,
	functionCallSeed,
	input,
	literal,
	matchesPattern,
	prop,
	sessionContext,
	term,
	today,
	valueList,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { functionArguments } from "../functionCallModel";
import type { EditorPath } from "../path";
import { calculatedPatternSeed } from "../patternSourceModel";
import {
	locateRuleNode,
	nearestRuleLocation,
	type RuleNavigationContext,
	replaceRuleNodeAtPath,
} from "../ruleNavigation";

const CASE_TYPES: CaseType[] = [
	{
		name: "patient",
		properties: [
			{ name: "score", label: proseText("Score"), data_type: "decimal" },
			{ name: "status", label: proseText("Status"), data_type: "text" },
		],
	},
	{
		name: "visit",
		properties: [{ name: "kind", label: proseText("Kind"), data_type: "text" }],
	},
];

const CONTEXT: RuleNavigationContext = expressionEditorFixture("case-filter", {
	caseTypes: CASE_TYPES,
	currentCaseType: "patient",
	knownInputs: [],
}).context;

function located(root: Expression, path: EditorPath) {
	return locateRuleNode(root, path, CONTEXT);
}

describe("locateRuleNode inside a function call", () => {
	it("opens every argument path FunctionCallCard mounts, for every function", () => {
		for (const [fn] of CALL_ROWS) {
			if (fn === "position") continue; // ChoicePositionCard mounts no argument editor.
			const call = functionCallSeed(fn);
			const root = eq(prop("patient", "score"), call);
			const uses = functionArguments(fn, call.args.length);
			call.args.forEach((argument, index) => {
				const location = located(root, ["right", "call", "args", index]);
				expect(location?.node.value, `${fn} argument ${index}`).toBe(argument);
				expect(location?.breadcrumb).toBe(uses[index]?.name);
			});
		}
	});

	it("opens a cond() test as a condition and walks into it", () => {
		const test = eq(prop("patient", "status"), term(literal("open")));
		const cond: Expression = {
			kind: "call",
			fn: "cond",
			args: [test, term(literal("a")), term(literal("b"))],
		};
		const root = eq(prop("patient", "status"), cond);
		const testLocation = located(root, ["right", "call", "args", 0]);
		expect(testLocation?.node).toEqual({ family: "predicate", value: test });
		expect(
			located(root, ["right", "call", "args", 0, "right"])?.node.value,
		).toBe(test.right);
	});

	it("opens the operands of a calculation inside an argument", () => {
		const sum = arith("+", term(literal(1)), term(literal(2)));
		const root = eq(prop("patient", "score"), {
			kind: "call",
			fn: "round",
			args: [sum],
		});
		expect(located(root, ["right", "call", "args", 0])?.node.value).toBe(sum);
		expect(
			located(root, ["right", "call", "args", 0, "left"])?.node.value,
		).toBe(sum.left);
	});

	it("opens a function nested in a formula root", () => {
		const sum = arith("+", term(literal(1)), term(literal(2)));
		const root: Expression = { kind: "call", fn: "round", args: [sum] };
		const location = locateRuleNode(root, ["call", "args", 0, "right"], {
			...CONTEXT,
			rootFamily: "expression",
		});
		expect(location?.node.value).toBe(sum.right);
	});
});

describe("locateRuleNode inside other cards with child editors", () => {
	it("opens a device count's conditions, bound to the counted case type", () => {
		const condition = eq(prop("visit", "kind"), term(literal("home")));
		const root = eq(
			prop("patient", "score"),
			count({
				kind: "cases",
				source: "casedb",
				where: [
					eq(
						{ kind: "case-row-type" },
						{ kind: "case-type", caseType: "visit" },
					),
					condition,
				],
			}),
		);
		const path = ["right", "count", "via", "cases", "where", 1] as const;
		const location = located(root, path);
		expect(location?.node).toEqual({ family: "predicate", value: condition });
		expect(location?.currentCaseType).toBe("visit");
		expect(located(root, [...path, "right"])?.node.value).toBe(condition.right);
	});

	it("opens each value of a list of values", () => {
		const sum = arith("+", term(literal(1)), term(literal(2)));
		const root = eq(prop("patient", "score"), valueList(term(literal(0)), sum));
		expect(located(root, ["right", "items", 1])?.node.value).toBe(sum);
		expect(located(root, ["right", "items", 1, "left"])?.node.value).toBe(
			sum.left,
		);
	});

	it("opens and edits a calculated pattern in advanced Search", () => {
		const prefix = testUuid("prefix");
		const { context } = expressionEditorFixture("search-predicate", {
			caseTypes: CASE_TYPES,
			currentCaseType: "patient",
			knownInputs: [{ uuid: prefix, name: "prefix", data_type: "text" }],
		});
		const subject = sessionContext("username");
		const written = matchesPattern(subject, "^");
		expect(locateRuleNode(written, ["pattern"], context)).toBeUndefined();

		const seed = calculatedPatternSeed("^");
		const rule = matchesPattern(subject, seed);
		const focus = nearestRuleLocation(rule, ["pattern"], context);
		expect(focus).toMatchObject({
			path: ["pattern"],
			node: { family: "expression", value: seed },
			presentation: "value",
			constraint: ANY_CONSTRAINT,
			canAddPeer: false,
		});
		const pattern = concat(term(literal("^")), term(input(prefix)));
		const edited = replaceRuleNodeAtPath(rule, focus.path, {
			family: "expression",
			value: pattern,
		});
		expect(edited).toEqual(matchesPattern(subject, pattern));
		const verdict = expressionEditVerdict(edited, context.expressionContext);
		expect(verdict.ok).toBe(true);
		const left = locateRuleNode(edited, ["left"], context);
		expect(left?.node.value).toBe(rule.left);
		expect(left?.presentation).toBe("subject");
		const part = nearestRuleLocation(edited, ["pattern", "parts", 1], context);
		expect(part.node.value).toBe(pattern.parts[1]);
		const restored = replaceRuleNodeAtPath(edited, focus.path, {
			family: "expression",
			value: term(literal("^")),
		});
		expect(restored).toEqual(written);
		expect(nearestRuleLocation(restored, focus.path, context).path).toEqual([]);
	});

	it("opens a calculated date style", () => {
		const pattern = concat(term(literal("%d")), term(literal("/%m")));
		const root = eq(prop("patient", "status"), formatDate(today(), pattern));
		expect(located(root, ["right", "pattern"])?.node.value).toBe(pattern);
		expect(located(root, ["right", "pattern", "parts", 1])?.node.value).toBe(
			pattern.parts[1],
		);
	});
});
