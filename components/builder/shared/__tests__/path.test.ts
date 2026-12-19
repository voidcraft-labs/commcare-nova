import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
// components/builder/shared/__tests__/path.test.ts
//
// Path-encoding round-trips. Mirrors the walker shape in
// `lib/domain/expression/typeChecker.ts`: the editor's path-build
// helpers must reproduce the walker's emitted paths exactly so the
// validity index lookups land on the right cards.

import { describe, expect, it } from "vitest";
import type { CaseType, LookupColumnId, LookupTableId } from "@/lib/domain";
import {
	ANY_TYPE,
	arith,
	checkExpression,
	coalesce,
	concat,
	dateAdd,
	double,
	type Expression,
	eq,
	ifExpr,
	literal,
	matchAll,
	matchesPattern,
	now,
	prop,
	switchCase,
	switchExpr,
	tableColumn,
	tableLookup,
	term,
	today,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import {
	appendKind,
	appendKindIndex,
	appendKindIndexSlot,
	appendKindSlot,
	appendSlot,
	appendSlotIndex,
	serializePath,
} from "../path";
import {
	locateRuleNode,
	nearestRuleLocation,
	type RuleNavigationContext,
	replaceExpressionNodeAtPath,
	replaceRuleNodeAtPath,
} from "../ruleNavigation";

const CASE_TYPES: CaseType[] = [
	{
		name: "patient",
		properties: [
			{ name: "score", label: proseText("Score"), data_type: "decimal" },
			{ name: "dob", label: proseText("Date of birth"), data_type: "date" },
			{
				name: "last_seen",
				label: proseText("Last seen"),
				data_type: "datetime",
			},
		],
	},
];

const NAVIGATION_CONTEXT: RuleNavigationContext = expressionEditorFixture(
	"case-filter",
	{
		caseTypes: CASE_TYPES,
		currentCaseType: "patient",
		knownInputs: [],
	},
).context;

describe("path helpers — append shapes", () => {
	it("appendSlot pushes a slot name", () => {
		expect(appendSlot([], "left")).toEqual(["left"]);
		expect(appendSlot(["and", 0], "property")).toEqual(["and", 0, "property"]);
	});

	it("appendKindSlot pushes operator-kind + slot", () => {
		expect(appendKindSlot([], "not", "clause")).toEqual(["not", "clause"]);
	});

	it("appendKindIndex pushes operator-kind + array index", () => {
		expect(appendKindIndex([], "and", 1)).toEqual(["and", 1]);
	});

	it("appendSlotIndex pushes slot + array index for leaf operators", () => {
		expect(appendSlotIndex([], "values", 2)).toEqual(["values", 2]);
	});

	it("appendKind pushes only the operator-kind segment (no slot)", () => {
		// Used for operator-level errors emitted by the checker at
		// the kind boundary itself: `[..., "if"]` (branch type-
		// mismatch on `if`), `[..., "count"]` (count's "no current
		// case-type scope" error). Matches the checker's emission
		// path exactly without forcing a slot suffix.
		expect(appendKind([], "if")).toEqual(["if"]);
		expect(appendKind(["and", 0], "count")).toEqual(["and", 0, "count"]);
	});

	it("appendKindIndexSlot pushes kind + collection + index + slot", () => {
		// Mirrors the walker's `[...path, "switch", "cases", i, "then"]`
		// emission shape: used by `SwitchCard` for per-case sub-slot
		// paths.
		expect(appendKindIndexSlot([], "switch", "cases", 0, "when")).toEqual([
			"switch",
			"cases",
			0,
			"when",
		]);
		expect(
			appendKindIndexSlot(["and", 0], "switch", "cases", 2, "then"),
		).toEqual(["and", 0, "switch", "cases", 2, "then"]);
	});

	it("nested compositions reproduce the walker's path shape", () => {
		// Mirrors the walker's `[...path, "and", 0, "or", 1]`
		// pattern from `lib/domain/expression/typeChecker.ts`.
		const inAnd = appendKindIndex([], "and", 0);
		const inOr = appendKindIndex(inAnd, "or", 1);
		const inComparison = appendSlot(inOr, "left");
		expect(inComparison).toEqual(["and", 0, "or", 1, "left"]);
	});
});

describe("validity index path keys", () => {
	it("keeps neighboring and nested slots distinct while canonicalizing numeric segments", () => {
		expect(serializePath([])).toBe("");
		expect(serializePath(["and", 0, "left"])).not.toBe(
			serializePath(["and", 0, "right"]),
		);
		expect(serializePath(["and", 0, "left"])).not.toBe(
			serializePath(["and", 1, "left"]),
		);
		expect(serializePath(["values", 0])).toBe(serializePath(["values", "0"]));
	});
});

describe("mixed rule navigation", () => {
	const innermost = term(prop("patient", "score"));
	const untouchedInnerFallback = term(literal(0));
	const innerFallbacks = coalesce(innermost, untouchedInnerFallback);
	const untouchedMathRight = term(literal(1));
	const calculation = arith("+", double(innerFallbacks), untouchedMathRight);
	const untouchedOuterFallback = term(literal(2));
	const chosenValue = coalesce(calculation, untouchedOuterFallback);
	const untouchedElse = term(literal(3));
	const conditional = ifExpr(matchAll(), chosenValue, untouchedElse);
	const untouchedSubject = term(prop("patient", "score"));
	const root = eq(untouchedSubject, conditional);
	const deepPath = [
		"right",
		"if",
		"then",
		"values",
		0,
		"left",
		"value",
		"values",
		0,
	] as const;

	it("locates and replaces a six-level mixed subtree without rebuilding siblings", () => {
		const location = locateRuleNode(root, deepPath, NAVIGATION_CONTEXT);
		expect(location?.node).toEqual({
			family: "expression",
			value: innermost,
		});
		expect(location?.trail).toHaveLength(7);

		const replacement = term(literal(99));
		const next = replaceRuleNodeAtPath(root, deepPath, {
			family: "expression",
			value: replacement,
		});
		const replaced = locateRuleNode(next, deepPath, NAVIGATION_CONTEXT);
		expect(replaced?.node).toEqual({
			family: "expression",
			value: replacement,
		});

		// Only path ancestors are rebuilt. Every untouched branch keeps object
		// identity, which is the round-trip contract for authored subtrees.
		expect(next.kind).toBe("eq");
		if (next.kind !== "eq") return;
		expect(next.left).toBe(untouchedSubject);
		const nextConditional = next.right;
		expect(nextConditional.kind).toBe("if");
		if (nextConditional.kind !== "if") return;
		expect(nextConditional.else).toBe(untouchedElse);
		const nextChosenValue = nextConditional.then;
		expect(nextChosenValue.kind).toBe("coalesce");
		if (nextChosenValue.kind !== "coalesce") return;
		expect(nextChosenValue.values[1]).toBe(untouchedOuterFallback);
		const nextCalculation = nextChosenValue.values[0];
		expect(nextCalculation.kind).toBe("arith");
		if (nextCalculation.kind !== "arith") return;
		expect(nextCalculation.right).toBe(untouchedMathRight);
		expect(nextCalculation.left.kind).toBe("double");
		if (nextCalculation.left.kind !== "double") return;
		expect(nextCalculation.left.value.kind).toBe("coalesce");
		if (nextCalculation.left.value.kind !== "coalesce") return;
		expect(nextCalculation.left.value.values[1]).toBe(untouchedInnerFallback);
	});

	it("recovers focus to the nearest surviving mixed ancestor", () => {
		const replacement = term(literal(7));
		const shallower = replaceRuleNodeAtPath(root, ["right"], {
			family: "expression",
			value: replacement,
		});
		const recovered = nearestRuleLocation(
			shallower,
			deepPath,
			NAVIGATION_CONTEXT,
		);
		expect(recovered.path).toEqual(["right"]);
		expect(recovered.node).toEqual({
			family: "expression",
			value: replacement,
		});
	});

	it("locates and replaces values inside a table lookup row condition", () => {
		const tableId = "018f3e8a-7b2c-7def-8abc-1234567890ab" as LookupTableId;
		const resultColumnId =
			"018f3e8a-7b2c-7def-8abc-1234567890ac" as LookupColumnId;
		const filterColumnId =
			"018f3e8a-7b2c-7def-8abc-1234567890ad" as LookupColumnId;
		const amount = term(literal(1));
		const lookup = tableLookup(
			tableId,
			resultColumnId,
			eq(
				tableColumn(tableId, filterColumnId),
				dateAdd(today(), "days", amount),
			),
		);
		const lookupPath = [
			"right",
			"table-lookup",
			"where",
			"right",
			"quantity",
		] as const;
		const root = eq(prop("patient", "dob"), lookup);

		const location = locateRuleNode(root, lookupPath, NAVIGATION_CONTEXT);
		expect(location?.node).toEqual({ family: "expression", value: amount });
		expect(
			location?.trail.some(
				(entry) =>
					entry.node.family === "expression" && entry.node.value === lookup,
			),
		).toBe(true);
		const replacement = term(literal(2));
		const nextRule = replaceRuleNodeAtPath(root, lookupPath, {
			family: "expression",
			value: replacement,
		});
		expect(
			locateRuleNode(nextRule, lookupPath, NAVIGATION_CONTEXT)?.node,
		).toEqual({ family: "expression", value: replacement });

		const nextExpression = replaceExpressionNodeAtPath(
			lookup,
			lookupPath.slice(1),
			{ family: "expression", value: replacement },
		);
		expect(nextExpression.kind).toBe("table-lookup");
		if (nextExpression.kind !== "table-lookup") return;
		expect(nextExpression.where.kind).toBe("eq");
		if (nextExpression.where.kind !== "eq") return;
		expect(nextExpression.where.right.kind).toBe("date-add");
		if (nextExpression.where.right.kind !== "date-add") return;
		expect(nextExpression.where.right.quantity).toBe(replacement);
	});
});

describe("matches-pattern navigation", () => {
	// The one leaf the Search screen's constraint slots add: its subject is
	// addressable and replaceable like an `is-blank` subject, so the card's
	// operand editor can open on it.
	const subject = term(prop("patient", "score"));
	const root = matchesPattern(subject, "^[0-9]+$");
	const ctx = NAVIGATION_CONTEXT;

	it("locates the pattern's subject at `left`", () => {
		const location = locateRuleNode(root, ["left"], ctx);
		expect(location?.node).toEqual({ family: "expression", value: subject });
	});

	it("replaces only the subject and keeps the pattern", () => {
		const replacement = term(literal("42"));
		const next = replaceRuleNodeAtPath(root, ["left"], {
			family: "expression",
			value: replacement,
		});
		expect(next).toEqual(matchesPattern(replacement, "^[0-9]+$"));
		expect(locateRuleNode(next, ["left"], ctx)?.node).toEqual({
			family: "expression",
			value: replacement,
		});
	});
});

describe("focused expression constraints mirror inline branch rules", () => {
	function concreteAccepts(
		path: readonly (string | number)[],
		root: ReturnType<typeof eq>,
	) {
		const location = locateRuleNode(root, path, NAVIGATION_CONTEXT);
		expect(location?.node.family).toBe("expression");
		expect(location?.constraint.accepts).not.toBe("any");
		if (location === undefined || location.constraint.accepts === "any") {
			throw new Error("Expected a narrowed expression constraint");
		}
		return location.constraint.accepts;
	}

	it("narrows if, coalesce, and switch branches by their saved siblings", () => {
		const conditional = eq(
			prop("patient", "score"),
			ifExpr(matchAll(), term(literal(1)), term(literal(2))),
		);
		const ifThen = concreteAccepts(["right", "if", "then"], conditional);
		expect(ifThen).toEqual(new Set(["int", "decimal", ANY_TYPE]));

		const fallbacks = eq(
			prop("patient", "score"),
			coalesce(term(literal(1)), term(literal(2))),
		);
		const coalesceFirst = concreteAccepts(["right", "values", 0], fallbacks);
		expect(coalesceFirst).toEqual(new Set(["int", "decimal", ANY_TYPE]));

		const switched = eq(
			prop("patient", "score"),
			switchExpr(
				term(literal("risk")),
				[switchCase(literal("high"), term(literal(1)))],
				term(literal(1.5)),
			),
		);
		const switchThen = concreteAccepts(
			["right", "switch", "cases", 0, "then"],
			switched,
		);
		const switchFallback = concreteAccepts(
			["right", "switch", "fallback"],
			switched,
		);
		expect(switchThen).toEqual(new Set(["int", "decimal", ANY_TYPE]));
		expect(switchFallback).toEqual(new Set(["int", "decimal", ANY_TYPE]));
	});

	const column: RuleNavigationContext = {
		...expressionEditorFixture("calculated-column", {
			caseTypes: CASE_TYPES,
			currentCaseType: "patient",
			knownInputs: [],
		}).context,
		rootFamily: "expression",
	};

	it("keeps displayed results independent through nested choices and edits a displayed comparison as a condition", () => {
		const score = term(prop("patient", "score"));
		const number = term(literal(2));
		const text = term(literal("02"));
		const comparison = eq(score, number);
		const root = ifExpr(
			comparison,
			switchExpr(
				score,
				[switchCase(literal(1), coalesce(text, number))],
				comparison,
			),
			number,
		);
		const at = (...path: (string | number)[]) =>
			locateRuleNode(root, path, column);
		const branch = ["if", "then", "switch", "cases", 0, "then"];
		const fallback = ["if", "then", "switch", "fallback"];
		for (const location of [
			at("if", "else"),
			at(...branch),
			at(...branch, "values", 0),
			at(...branch, "values", 1),
		])
			expect(location?.constraint).toMatchObject({
				accepts: "any",
				columnOutput: true,
			});
		expect(at(...fallback)?.node).toEqual({
			family: "predicate",
			value: comparison,
		});
		expect(at(...fallback, "right")?.constraint.accepts).toEqual(
			new Set(["int", "decimal", ANY_TYPE]),
		);
		expect(
			at("if", "then", "switch", "on")?.constraint.columnOutput,
		).toBeUndefined();
		expect(at("if", "cond")?.node.family).toBe("predicate");
	});

	it("keeps printed choices editable through text conversions, including inside a column's test", () => {
		const score = term(prop("patient", "score"));
		const comparison = eq(score, literal(1));
		const text = term(literal("Found"));
		const printed = concat(text, {
			kind: "call",
			fn: "string",
			args: [ifExpr(comparison, comparison, term(literal(0)))],
		});
		const path = ["parts", 1, "call", "args", 0, "if"];
		expect(locateRuleNode(printed, [...path, "then"], column)?.node).toEqual({
			family: "predicate",
			value: comparison,
		});
		expect(
			locateRuleNode(printed, [...path, "else"], column)?.constraint,
		).toEqual({ accepts: "any", columnOutput: true });
		expect(
			locateRuleNode(printed, [...path, "cond", "right"], column)?.constraint
				.accepts,
		).toEqual(new Set(["int", "decimal", ANY_TYPE]));
		const guard = ifExpr(eq(printed, text), printed, text);
		expect(
			locateRuleNode(guard, ["if", "cond", "left", ...path, "then"], column)
				?.node,
		).toEqual({
			family: "predicate",
			value: comparison,
		});
		expect(
			locateRuleNode(guard, ["if", "cond", "left", ...path, "else"], column)
				?.constraint,
		).toEqual({ accepts: "any", columnOutput: true });
		expect(
			locateRuleNode(guard, ["if", "cond", "right"], column)?.constraint
				.columnOutput,
		).toBeUndefined();
	});

	it("opens numeric conversions in a column test without widening the comparison or whole-number division", () => {
		const score = term(prop("patient", "score"));
		const test = eq(score, literal(1));
		const mixed = ifExpr(test, term(literal("02")), term(literal(2)));
		const calculation = arith(
			"+",
			{ kind: "negate", value: double(mixed) },
			{
				kind: "call",
				fn: "round",
				args: [mixed],
			},
		);
		const root = ifExpr(eq(calculation, literal(1)), mixed, score);
		expect(checkExpression(root, column.expressionContext).errors).toEqual([]);
		const at = (...path: (string | number)[]) =>
			locateRuleNode(root, ["if", "cond", ...path], column);
		for (const side of [
			["left", "left"],
			["left", "left", "negate", "value"],
			["left", "right"],
			["left", "right", "call", "args", 0],
			["left", "right", "call", "args", 0, "if", "then"],
		])
			expect(at(...side)?.constraint).toEqual({
				accepts: "any",
				columnOutput: true,
				numericSeed: true,
			});
		// The source of an explicit text-to-number conversion still starts
		// as text, even when the result is negated.
		expect(at("left", "left", "negate", "value", "value")?.constraint).toEqual({
			accepts: "any",
			columnOutput: true,
		});
		expect(at("right")?.constraint.accepts).not.toBe("any");
		expect(
			at("left", "right", "call", "args", 0, "if", "cond", "right")?.constraint
				.accepts,
		).toEqual(new Set(["int", "decimal", ANY_TYPE]));
		const quotient = arith("quotient", term(literal(4)), term(literal(2)));
		expect(
			locateRuleNode(quotient, ["left"], column)?.constraint.accepts,
		).toEqual(new Set(["int", "decimal"]));
		const filter = eq(calculation, literal(1));
		expect(
			locateRuleNode(
				filter,
				["left", "right", "call", "args", 0],
				NAVIGATION_CONTEXT,
			)?.constraint.columnOutput,
		).toBeUndefined();
	});

	it("passes a column result through cond answers but keeps a Search collection whole", () => {
		const score = term(prop("patient", "score"));
		const test = eq(score, literal(1));
		const call: Expression = {
			kind: "call",
			fn: "cond",
			args: [test, test, score],
		};
		expect(locateRuleNode(call, ["call", "args", 0], column)?.node.family).toBe(
			"predicate",
		);
		expect(locateRuleNode(call, ["call", "args", 1], column)?.node.family).toBe(
			"predicate",
		);
		expect(
			locateRuleNode(call, ["call", "args", 2], column)?.constraint
				.columnOutput,
		).toBe(true);
		const tested = ifExpr(eq(call, score), score, score);
		expect(
			locateRuleNode(tested, ["if", "cond", "left", "call", "args", 2], column)
				?.constraint.columnOutput,
		).toBeUndefined();
		const sequence: Expression = {
			kind: "project",
			of: { kind: "cases", source: "search-results", where: [] },
			value: prop("patient", "score"),
		};
		for (const fn of ["min", "max"] as const) {
			const argument = (arg: Expression) =>
				locateRuleNode(
					{ kind: "call", fn, args: [arg] },
					["call", "args", 0],
					column,
				);
			expect(argument(sequence)?.node.value).toBe(sequence);
			expect(argument(sequence)?.constraint.columnOutput).toBeUndefined();
			expect(argument(score)?.constraint.columnOutput).toBe(true);
		}
	});

	it("narrows date-add's starting value to the parent's exact temporal type", () => {
		const dateRoot = eq(
			prop("patient", "dob"),
			dateAdd(today(), "days", term(literal(1))),
		);
		const dateAccepts = concreteAccepts(["right", "date"], dateRoot);
		expect(dateAccepts.has("date")).toBe(true);
		expect(dateAccepts.has("datetime")).toBe(false);

		const datetimeRoot = eq(
			prop("patient", "last_seen"),
			dateAdd(now(), "hours", term(literal(1))),
		);
		const datetimeAccepts = concreteAccepts(["right", "date"], datetimeRoot);
		expect(datetimeAccepts.has("datetime")).toBe(true);
		expect(datetimeAccepts.has("date")).toBe(false);
	});
});

describe("replacement paths", () => {
	it("refuses deleted indices without modifying the source", () => {
		const root = eq(
			prop("patient", "score"),
			coalesce(term(literal(1)), term(literal(2))),
		);
		const before = structuredClone(root);
		for (const index of [-1, 2, 0.5]) {
			const path = ["right", "values", index];
			expect(locateRuleNode(root, path, NAVIGATION_CONTEXT)).toBeUndefined();
			expect(() =>
				replaceRuleNodeAtPath(root, path, {
					family: "expression",
					value: term(literal(9)),
				}),
			).toThrow("editable node");
		}

		expect(root).toEqual(before);
	});

	it("replaces conditions through either presentation without changing siblings", () => {
		const before = eq(prop("patient", "score"), literal(1));
		const after = eq(prop("patient", "score"), literal(2));
		expect(
			replaceRuleNodeAtPath(before, [], { family: "expression", value: after }),
		).toBe(after);
		const yes = term(literal(3));
		const no = term(literal(4));
		const root = ifExpr(before, yes, no);
		const updated = replaceExpressionNodeAtPath(root, ["if", "cond"], {
			family: "expression",
			value: after,
		});
		expect(updated).toEqual(ifExpr(after, yes, no));
		if (updated.kind !== "if") throw new Error("Expected the same conditional");
		expect(updated.then).toBe(yes);
		expect(updated.else).toBe(no);
	});
});
