import { describe, expect, it } from "vitest";
import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
import { testUuid } from "@/__tests__/helpers/uuid";
import { expressionEditVerdict } from "@/lib/doc/hooks/predicateVerdicts";
import type { CaseType } from "@/lib/domain";
import {
	ancestorPath,
	and,
	checkExpression,
	coalesce,
	count,
	double,
	type Expression,
	eq,
	gt,
	ifExpr,
	input,
	literal,
	matchAll,
	not,
	or,
	relationStep,
	type SearchInputDecl,
	selfPath,
	subcasePath,
	term,
} from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import {
	countDefault,
	hasCountableRelation,
	searchAnswerCountOptions,
} from "../cards/expression/CountCard";
import { resolveExpressionType } from "../cards/reseed";
import { planCoalesceEdit } from "../coalesceModel";
import { expressionCardSchemas } from "../expressionEditorSchemas";
import { changeFunction, functionFitsConstraint } from "../functionCallModel";
import { planLiteralDraft } from "../literalDraft";
import { logicalClauses, planLogicalGroupEdit } from "../logicalGroupModel";
import { defaultExpressionForSlot } from "../primitives/ExpressionPicker";
import { expressionFocusTitle } from "../RuleFocusContext";
import { locateRuleNode, replaceRuleNodeAtPath } from "../ruleNavigation";
import { constraintAdmitsType, LITERAL_SHAPE_TYPE } from "../termEditorModel";
import { reorderByKeyboard } from "../useReorderableList";
import { workbenchExpressionAdmission } from "../workbenchAdmission";

const HOUSEHOLD: CaseType = { name: "household", properties: [] };
const PATIENT: CaseType = {
	name: "patient",
	parent_type: "household",
	properties: [],
};
const ORPHAN: CaseType = { name: "orphan", properties: [] };

describe("Count related cases — viable defaults", () => {
	it("starts with the declared parent when one exists", () => {
		expect(
			countDefault(
				expressionEditorFixture("calculated-column", {
					caseTypes: [HOUSEHOLD, PATIENT],
					currentCaseType: "patient",
					knownInputs: [],
				}).context,
			),
		).toEqual(count(ancestorPath(relationStep("parent"))));
	});

	it("starts with the first declared child when there is no parent", () => {
		expect(
			countDefault(
				expressionEditorFixture("calculated-column", {
					caseTypes: [HOUSEHOLD, PATIENT],
					currentCaseType: "household",
					knownInputs: [],
				}).context,
			),
		).toEqual(count(subcasePath("parent", "patient")));
	});

	it("keeps the total factory valid when no related case type exists", () => {
		expect(
			countDefault(
				expressionEditorFixture("calculated-column", {
					caseTypes: [ORPHAN],
					currentCaseType: "orphan",
					knownInputs: [],
				}).context,
			),
		).toEqual(count(selfPath()));
	});

	it("keeps new-target availability distinct from the total self fallback", () => {
		expect(
			hasCountableRelation(
				expressionEditorFixture("calculated-column", {
					caseTypes: [ORPHAN],
					currentCaseType: "orphan",
					knownInputs: [],
				}).context,
			),
		).toBe(false);
		expect(
			hasCountableRelation(
				expressionEditorFixture("calculated-column", {
					caseTypes: [HOUSEHOLD, PATIENT],
					currentCaseType: "household",
					knownInputs: [],
				}).context,
			),
		).toBe(true);
	});
});

it.each([24, 96])(
	"reads Search declarations and labels linearly for %i fully checked count options",
	(size) => {
		let labels = 0;
		let identities = 0;
		const knownInputs = Array.from({ length: size }, (_, index) => ({
			uuid: testUuid(`district-${index}`),
			name: `district_${index}`,
			get label() {
				labels++;
				return "District";
			},
		}));
		const { doc, slot } = expressionEditorFixture("search-required", {
			caseTypes: [ORPHAN],
			currentCaseType: "",
			knownInputs,
		});
		const saved = slotContext(doc, slot);
		if (!saved) throw new Error("Missing Search check");
		expect(Object.isFrozen(saved.profile.searchInputs)).toBe(true);
		// Count reads of the declarations, including the gate's own lookups
		// for each option. Give the measured list the saved list's lifetime.
		const searchInputs = Object.freeze(
			saved.profile.searchInputs.map((field) =>
				Object.freeze({
					...field,
					get uuid() {
						identities++;
						return field.uuid;
					},
				}),
			),
		);
		const context = { ...saved, profile: { ...saved.profile, searchInputs } };
		labels = 0;
		const options = searchAnswerCountOptions(knownInputs, searchInputs);
		expect(options).toHaveLength(size);
		expect(options[0].label).toBe("Search answer · District (District 0)");
		const rule = gt(count(options[0].rows), literal(0));
		for (const option of options) {
			const verdict = workbenchExpressionAdmission(
				rule,
				["left"],
				count(option.rows),
				context,
			);
			expect(verdict.admitted).toBe(true);
		}
		expect(labels).toBeLessThanOrEqual(2 * size);
		expect(identities).toBeLessThanOrEqual(8 * searchInputs.length);
	},
);

it("filters count options by supplier and matching use before checking the rule", () => {
	const first = { uuid: testUuid("north"), name: "north", label: "Area" };
	const other = { uuid: testUuid("south"), name: "south", label: "area" };
	const supplied = { uuid: testUuid("east"), name: "east" };
	const options = searchAnswerCountOptions(
		[first, other, supplied],
		[
			{ ...supplied, supplier: testUuid("earlier-search") },
			{ ...other, matchingOnly: true },
			first,
			// Later declarations cannot overrule the first for a UUID.
			other,
			supplied,
		],
	);
	expect(options).toEqual([
		{
			id: `input:${first.uuid}`,
			label: "Search answer · Area (North)",
			rows: term(input(first.uuid)),
		},
	]);
});

const SEARCH_CHECKS = [
	"search_input_required_when",
	"search_input_validation_rule",
] as const;

function searchCheck(slot: (typeof SEARCH_CHECKS)[number]) {
	const uuid = testUuid("district");
	const fixture = expressionEditorFixture("search-required", {
		caseTypes: [ORPHAN],
		currentCaseType: "",
		knownInputs: [
			{ uuid, name: "district" },
			{ uuid: testUuid("region"), name: "region" },
		],
	});
	const expressionContext = slotContext(
		fixture.doc,
		{
			entity: "module",
			uuid: fixture.doc.moduleOrder[0],
			slot,
			member: { searchInputUuid: uuid },
		},
		new Map(),
	);
	if (!expressionContext) throw new Error("Missing Search check");
	const answer = term(input(uuid));
	const contains: Expression = {
		kind: "call",
		fn: "contains",
		args: [answer, term(literal("a"))],
	};
	return {
		context: { ...fixture.context, expressionContext },
		accepts: (value: Expression) =>
			expressionEditVerdict(value, expressionContext).ok,
		contains,
		total: count(answer),
	};
}

it("rechecks open Search declarations in order without losing refusal reasons", () => {
	const { context, total } = searchCheck("search_input_validation_rule");
	const saved = context.expressionContext;
	const field = { uuid: testUuid("district"), name: "district" };
	const searchInputs: SearchInputDecl[] = [field];
	const check = () =>
		checkExpression(gt(total, literal(0)), {
			...saved,
			profile: { ...saved.profile, searchInputs },
		}).errors;
	expect(check()).toEqual([]);
	searchInputs.unshift({ ...field, matchingOnly: true });
	expect(check()[0]).toMatchObject({
		code: "arm-unavailable",
		reason: "search-input",
	});
	searchInputs[0] = { ...field, supplier: testUuid("earlier-search") };
	expect(check()[0]).toMatchObject({
		code: "search-answer-unavailable",
		reason: "supplier",
	});
	searchInputs.length = 0;
	expect(check()[0]).toMatchObject({
		code: "search-answer-unavailable",
		reason: "search-input",
	});
});

it.each(SEARCH_CHECKS)(
	"offers an editable answer count in %s and checks its position",
	(slot) => {
		const { context, contains, total, accepts } = searchCheck(slot);
		expect(hasCountableRelation(context)).toBe(true);
		expect(countDefault(context)).toEqual(total);
		const group = and(total, contains);
		for (const index of [0, 1]) {
			expect(locateRuleNode(group, ["and", index], context)?.node).toEqual({
				family: "expression",
				value: group.clauses[index],
			});
		}
		expect(accepts(group)).toBe(true);
		expect(accepts(gt(total, literal(0)))).toBe(true);
		expect(accepts(total)).toBe(false);
		expect(accepts({ kind: "and", clauses: [total] })).toBe(false);
		expect(accepts(gt(count(term(literal("a"))), literal(0)))).toBe(false);
		expect(
			accepts(gt(count(term(input(testUuid("missing")))), literal(0))),
		).toBe(false);
	},
);

it.each(SEARCH_CHECKS)(
	"adds a peer to a contains check in %s and keeps its arguments as values",
	(slot) => {
		const { context, contains, total, accepts } = searchCheck(slot);
		expect(accepts(contains)).toBe(true);
		expect(locateRuleNode(contains, [], context)).toMatchObject({
			node: { family: "expression", value: contains },
			canAddPeer: true,
		});
		const argument = locateRuleNode(contains, ["call", "args", 0], context);
		expect(argument?.canAddPeer).toBe(false);
		const formula = locateRuleNode(contains, [], {
			...context,
			rootFamily: "expression",
		});
		expect(formula?.canAddPeer).toBe(false);
		const compared = gt(total, literal(0));
		expect(locateRuleNode(compared, [], context)?.canAddPeer).toBe(true);
		const subject = locateRuleNode(compared, ["left"], context);
		expect(subject?.canAddPeer).toBe(false);
		for (const group of [and(contains, compared), or(contains, compared)]) {
			expect(locateRuleNode(group, [], context)?.canAddPeer).toBe(false);
			expect(accepts(group)).toBe(true);
		}
	},
);

it.each(SEARCH_CHECKS)(
	"keeps a single Search count boolean after removing its peer in %s",
	(slot) => {
		const { contains, total, accepts } = searchCheck(slot);
		for (const group of [and(total, contains), or(contains, total)]) {
			expect(accepts(group)).toBe(true);
			expect(accepts(not(group))).toBe(true);
			const removal = planLogicalGroupEdit(group, {
				kind: "remove",
				index: group.clauses.indexOf(contains),
			});
			if (!removal) throw new Error("Missing removal");
			const collapsed = logicalClauses(group.kind, removal.clauses);
			expect(collapsed).toEqual(gt(total, literal(0)));
			expect(accepts(collapsed)).toBe(true);
			expect(accepts(not(collapsed))).toBe(true);
		}
	},
);

it.each(SEARCH_CHECKS)(
	"offers a peer only when a restored-case filter tests the count in %s",
	(slot) => {
		const { context, total, accepts } = searchCheck(slot);
		const type = eq(
			{ kind: "case-row-type" },
			{ kind: "case-type", caseType: ORPHAN.name },
		);
		const severalCases = (filter: Expression) => {
			const cases = count({
				kind: "cases",
				source: "casedb",
				where: [type, filter],
			});
			return gt(cases, literal(1));
		};
		const path = ["left", "count", "via", "cases", "where", 1] as const;
		const positional = severalCases(total);
		expect(accepts(positional)).toBe(true);
		expect(locateRuleNode(positional, path, context)).toMatchObject({
			node: { family: "expression", value: total },
			canAddPeer: false,
		});
		const deviceCount = count({
			kind: "cases",
			source: "casedb",
			where: [type],
		});
		const changed = severalCases(deviceCount);
		expect(accepts(changed)).toBe(true);
		expect(locateRuleNode(changed, path, context)).toMatchObject({
			node: { family: "expression", value: deviceCount },
			canAddPeer: false,
		});

		// A position can select at most one case. A group instead tests
		// every case in the district, so these two legal rules differ.
		const district = eq(
			{ kind: "restored-property", name: "district" },
			literal("north"),
		);
		const grouped = severalCases(and(total, district));
		expect(accepts(grouped)).toBe(true);
		const test = locateRuleNode(grouped, [...path, "and", 0], context);
		expect(test?.node.value).toBe(total);
		expect(test?.canAddPeer).toBe(true);
	},
);

const RESTORED_FILTERS = SEARCH_CHECKS.flatMap((slot) => {
	const type = eq(
		{ kind: "case-row-type" },
		{ kind: "case-type", caseType: ORPHAN.name },
	);
	const selection: Expression = {
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			restoredPosition: 2,
			where: [type],
		},
		value: { kind: "restored-property", name: "phone" },
	};
	return [
		{
			slot,
			target: "case",
			path: ["left", "count", "via", "cases", "where", 1],
			rule: (filter: Expression) =>
				gt(
					count({ kind: "cases", source: "casedb", where: [type, filter] }),
					literal(0),
				),
		},
		{
			slot,
			target: "property",
			path: ["left", "count", "via", "filtered-nodes", "where", 0],
			rule: (filter: Expression) =>
				gt(
					count({ kind: "filtered-nodes", of: selection, where: [filter] }),
					literal(0),
				),
		},
	];
});

it.each(RESTORED_FILTERS)(
	"keeps a restored $target position numeric when switching between a fixed value and a count in $slot",
	({ slot, rule, path }) => {
		const { context, total, accepts } = searchCheck(slot);
		for (const value of [term(literal(1)), total]) {
			const saved = rule(value);
			expect(accepts(saved)).toBe(true);
			const location = locateRuleNode(saved, path, context);
			if (!location) throw new Error("Missing position");
			const { constraint, presentation } = location;
			for (const [shape, type] of Object.entries(LITERAL_SHAPE_TYPE)) {
				expect(constraintAdmitsType(constraint, type)).toBe(shape === "number");
			}
			const admit = (next: Expression) =>
				workbenchExpressionAdmission(
					saved,
					path,
					next,
					context.expressionContext,
				);
			for (const invalid of ["2", true, null]) {
				expect(admit(term(literal(invalid))).admitted).toBe(false);
			}
			const args = [context, constraint, presentation, admit] as const;
			const seed =
				value === total
					? defaultExpressionForSlot(expressionCardSchemas.term, ...args)
					: defaultExpressionForSlot(expressionCardSchemas.count, ...args);
			expect(seed).toEqual(value === total ? term(literal(0)) : total);
			expect(admit(seed).admitted).toBe(true);
		}
	},
);

it.each(RESTORED_FILTERS)(
	"keeps a cleared restored $target position local until corrected in $slot",
	({ slot, rule, path }) => {
		const { context } = searchCheck(slot);
		const value = literal(1);
		const saved = rule(term(value));
		const location = locateRuleNode(saved, path, context);
		if (!location) throw new Error("Missing position");
		const { nonEmpty } = location.constraint;
		const plan = (draft: string) =>
			planLiteralDraft({ value, draft, kind: "decimal", nonEmpty });
		for (const draft of ["", "   "]) {
			expect(plan(draft)).toEqual({
				kind: "rejected",
				reason: "Enter a number",
			});
		}
		expect(plan("1")).toEqual({ kind: "unchanged" });
		const edit = plan("2");
		if (edit.kind !== "commit") throw new Error("Missing corrected position");
		expect(edit.value).toEqual(literal(2));
		expect(
			workbenchExpressionAdmission(
				saved,
				path,
				term(edit.value),
				context.expressionContext,
			).admitted,
		).toBe(true);
	},
);

it.each(RESTORED_FILTERS)(
	"keeps a usable last fallback when removing or moving a restored $target position in $slot",
	({ slot, rule, path }) => {
		const { context, accepts } = searchCheck(slot);
		const answer = input(testUuid("district"));
		const first = ifExpr(
			eq(answer, literal("17")),
			term(literal(null)),
			term(literal(1)),
		);
		const last = term(literal(2));
		const initial = coalesce(first, last);
		const saved = rule(initial);
		expect(accepts(saved)).toBe(true);
		const { expressionContext } = context;
		const admit = (next: Expression) =>
			workbenchExpressionAdmission(saved, path, next, expressionContext);
		expect(
			planCoalesceEdit(initial, { kind: "remove", index: 1 }, admit),
		).toMatchObject({ admitted: false });
		expect(
			planCoalesceEdit(initial, { kind: "remove", index: 0 }, admit),
		).toEqual({
			admitted: true,
			next: coalesce(last),
			operation: { kind: "splice", index: 0, deleteCount: 1, insertCount: 0 },
		});

		// A constant supplies a value every time. A conversion of an
		// answer can leave the new final blank reachable.
		for (const fallback of [last, double(term(answer))]) {
			const chain = coalesce(first, fallback);
			expect(accepts(rule(chain))).toBe(true);
			const move = reorderByKeyboard(chain.values, 0, "End");
			if (!move) throw new Error("Missing fallback move");
			const plan = planCoalesceEdit(chain, { kind: "move", ...move }, admit);
			expect(plan?.admitted).toBe(fallback === last);
			if (plan?.admitted) {
				expect(plan.next).toEqual(coalesce(last, first));
				expect(plan.operation).toEqual({
					kind: "move",
					fromIndex: 0,
					toIndex: 1,
				});
			}
		}
	},
);

it.each(RESTORED_FILTERS)(
	"appends a working numeric or yes/no fallback to a restored $target filter in $slot",
	({ slot, rule, path }) => {
		const { context, contains, accepts } = searchCheck(slot);
		const district = term(input(testUuid("district")));
		const region = term(input(testUuid("region")));
		const numeric = coalesce(double(district), double(region));
		const test = { ...contains, args: [region, term(literal("b"))] };
		const logical = coalesce(contains, test);
		for (const chain of [numeric, logical]) {
			const saved = rule(chain);
			expect(accepts(saved)).toBe(true);
			const location = locateRuleNode(saved, path, context);
			if (!location) throw new Error("Missing fallback list");
			const admit = (next: Expression) =>
				workbenchExpressionAdmission(
					saved,
					path,
					next,
					context.expressionContext,
				);
			const [first, second] = chain.values;
			const blank = coalesce(first, second, term(literal(null)));
			// Both numeric conversions can return NaN. A contains test
			// supplies a value even when false, so it skips the final blank.
			expect(admit(blank).admitted).toBe(chain === logical);
			const plan = planCoalesceEdit(
				chain,
				{
					kind: "append",
					constraint: location.constraint,
					valueTypes: chain.values.map((item) =>
						resolveExpressionType(item, context),
					),
				},
				admit,
			);
			const seed = chain === numeric ? term(literal(0)) : test;
			expect(plan).toEqual({
				admitted: true,
				next: coalesce(first, second, seed),
				operation: { kind: "splice", index: 2, deleteCount: 0, insertCount: 1 },
			});
		}
	},
);

it.each(RESTORED_FILTERS)(
	"offers both numeric and Boolean functions on a restored $target filter in $slot",
	({ slot, rule, path }) => {
		const { context, contains, accepts } = searchCheck(slot);
		const answer = term(input(testUuid("district")));
		const length: Expression = {
			kind: "call",
			fn: "string-length",
			args: [answer],
		};
		const next = changeFunction(length, "contains");
		expect(next).toEqual(contains);
		for (const [from, to] of [
			[length, next],
			[next, length],
		] as const) {
			const saved = rule(from);
			expect(accepts(saved)).toBe(true);
			const location = locateRuleNode(saved, path, context);
			if (!location) throw new Error("Missing filter");
			const candidate = changeFunction(from, to.fn);
			expect(candidate).toEqual(to);
			expect(
				workbenchExpressionAdmission(
					saved,
					path,
					candidate,
					context.expressionContext,
				).admitted,
			).toBe(true);
			expect(functionFitsConstraint(to.fn, location.constraint)).toBe(true);
			expect(functionFitsConstraint("upper-case", location.constraint)).toBe(
				false,
			);
		}

		// The function's own text argument remains editable.
		const test = rule(contains);
		const text = [...path, "call", "args", 1];
		const argument = locateRuleNode(test, text, context);
		if (!argument) throw new Error("Missing text argument");
		expect(constraintAdmitsType(argument.constraint, "text")).toBe(true);
		expect(
			workbenchExpressionAdmission(
				test,
				text,
				term(literal("north")),
				context.expressionContext,
			).admitted,
		).toBe(true);

		// Both alternatives must still agree on the result type.
		const fallback = rule(
			coalesce(next, { ...next, args: [answer, term(literal("b"))] }),
		);
		expect(accepts(fallback)).toBe(true);
		for (const index of [0, 1]) {
			const branch = locateRuleNode(
				fallback,
				[...path, "values", index],
				context,
			);
			if (!branch) throw new Error("Missing Boolean fallback");
			expect(functionFitsConstraint("contains", branch.constraint)).toBe(true);
			expect(functionFitsConstraint("string-length", branch.constraint)).toBe(
				false,
			);
		}
	},
);

it.each(SEARCH_CHECKS)(
	"keeps a Search count from selecting a restored case by position in %s",
	(slot) => {
		const { context, total, accepts } = searchCheck(slot);
		const severalCases = (test: Expression) => {
			const cases = count({ kind: "cases", source: "casedb", where: [test] });
			return gt(cases, literal(1));
		};
		const group = and(total, matchAll());
		const rule = severalCases(group);
		const path = ["left", "count", "via", "cases", "where", 0] as const;
		expect(accepts(rule)).toBe(true);
		expect(locateRuleNode(rule, path, context)?.node.value).toBe(group);
		// A bare count is also legal, but would select one case by position.
		expect(accepts(severalCases(total))).toBe(true);
		const removal = planLogicalGroupEdit(group, { kind: "remove", index: 1 });
		if (!removal) throw new Error("Missing removal");
		const edited = replaceRuleNodeAtPath(rule, path, {
			family: "predicate",
			value: logicalClauses(group.kind, removal.clauses),
		});
		expect(edited).toEqual(severalCases(gt(total, literal(0))));
		expect(accepts(edited)).toBe(true);
	},
);

it.each(SEARCH_CHECKS)(
	"keeps case and property filters separate when changing a Search answer in %s",
	(slot) => {
		const { context, total, contains, accepts } = searchCheck(slot);
		const required = slot === "search_input_required_when";
		const selection: Expression = {
			kind: "project",
			of: {
				kind: "cases",
				source: "casedb",
				restoredPosition: 2,
				where: [
					eq(
						{ kind: "case-row-type" },
						{ kind: "case-type", caseType: ORPHAN.name },
					),
					gt(total, literal(0)),
				],
			},
			value: { kind: "restored-property", name: "phone" },
		};
		const owner = eq(
			{ kind: "restored-property", name: "region", parentRow: true },
			literal("north"),
		);
		const rule = (position: Expression) =>
			gt(
				count({
					kind: "filtered-nodes",
					of: selection,
					// Only a validation can read the owner with a relative step.
					where: [required ? contains : owner, position],
				}),
				literal(0),
			);
		const root = rule(total);
		expect(accepts(root)).toBe(true);
		const base = ["left", "count", "via", "filtered-nodes"];
		const row = [...base, "of", "project", "of", "cases", "where", 1, "left"];
		const property = [...base, "where", 1];
		expect(locateRuleNode(root, row, context)).toMatchObject({
			node: { family: "expression", value: total },
			currentCaseType: ORPHAN.name,
		});
		const deviceCount = count({
			kind: "cases",
			source: "casedb",
			where: [
				eq(
					{ kind: "case-row-type" },
					{ kind: "case-type", caseType: ORPHAN.name },
				),
			],
		});
		for (const filter of [total, deviceCount, term(literal(1))]) {
			const saved = rule(filter);
			expect(accepts(saved)).toBe(true);
			expect(locateRuleNode(saved, property, context)).toMatchObject({
				node: { family: "expression", value: filter },
				currentCaseType: "",
				canAddPeer: false,
				constraint: { nonEmpty: true },
			});
			expect(
				replaceRuleNodeAtPath(saved, property, {
					family: "expression",
					value: total,
				}),
			).toEqual(root);
		}
		const admitted = (next: Expression) =>
			workbenchExpressionAdmission(
				root,
				property,
				next,
				context.expressionContext,
			).admitted;
		const other = count(term(input(testUuid("region"))));
		expect(admitted(term(literal("north")))).toBe(false);
		expect(admitted(eq({ kind: "choice-row-node" }, literal("555")))).toBe(
			!required,
		);
		expect(admitted(count(term(input(testUuid("missing")))))).toBe(false);
		expect(admitted(other)).toBe(true);
		expect(
			replaceRuleNodeAtPath(root, property, {
				family: "expression",
				value: other,
			}),
		).toEqual(rule(other));
	},
);

it("keeps unsupported filters out of the restored property editor", () => {
	const { context, total } = searchCheck("search_input_required_when");
	const path = ["left", "count", "via", "filtered-nodes", "where", 0];
	const sources: Expression[] = [
		term({ kind: "session-context-nodes" }),
		{
			kind: "project",
			of: { kind: "cases", source: "search-results", where: [] },
			value: { kind: "prop", property: "case_name" },
		},
		{
			kind: "project",
			of: { kind: "cases", source: "casedb", where: [] },
			value: { kind: "restored-property", name: "phone", parentRow: true },
		},
	];
	for (const source of sources) {
		const saved = count({ kind: "filtered-nodes", of: source, where: [total] });
		expect(expressionFocusTitle(saved)).toBe("Saved count");
		expect(
			locateRuleNode(gt(saved, literal(0)), path, context),
		).toBeUndefined();
	}
});

it("offers device cases to a Search button without any record being selected", () => {
	const fixture = expressionEditorFixture("global-condition", {
		caseTypes: [ORPHAN],
		currentCaseType: "",
		knownInputs: [],
	});
	const expressionContext = slotContext(
		fixture.doc,
		{
			entity: "module",
			uuid: fixture.doc.moduleOrder[0],
			slot: "search_button_display_condition",
		},
		new Map(),
	);
	if (expressionContext === undefined)
		throw new Error("The Search button has no slot.");
	const context = { ...fixture.context, expressionContext };
	expect(hasCountableRelation(context)).toBe(true);
	expect(countDefault(context)).toEqual({
		kind: "count",
		via: { kind: "cases", source: "casedb", where: [] },
	});
});
