import { describe, expect, it } from "vitest";
import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
import { testUuid } from "@/__tests__/helpers/uuid";
import { expressionEditVerdict } from "@/lib/doc/hooks/predicateVerdicts";
import type { CaseType } from "@/lib/domain";
import {
	ancestorPath,
	and,
	count,
	gt,
	input,
	literal,
	relationStep,
	selfPath,
	subcasePath,
	term,
} from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import {
	countDefault,
	hasCountableRelation,
} from "../cards/expression/CountCard";
import { locateRuleNode } from "../ruleNavigation";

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

it.each([
	"search_input_required_when",
	"search_input_validation_rule",
] as const)(
	"offers an editable answer count in %s and checks its position",
	(slot) => {
		const uuid = testUuid("district");
		const fixture = expressionEditorFixture("search-required", {
			caseTypes: [ORPHAN],
			currentCaseType: "",
			knownInputs: [{ uuid, name: "district" }],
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
		const context = { ...fixture.context, expressionContext };
		const answer = term(input(uuid));
		const total = count(answer);
		expect(hasCountableRelation(context)).toBe(true);
		expect(countDefault(context)).toEqual(total);
		const group = and(total, {
			kind: "call",
			fn: "contains",
			args: [answer, term(literal("a"))],
		});
		for (const index of [0, 1]) {
			expect(locateRuleNode(group, ["and", index], context)?.node).toEqual({
				family: "expression",
				value: group.clauses[index],
			});
		}
		const accepts = (value: Parameters<typeof expressionEditVerdict>[0]) =>
			expressionEditVerdict(value, expressionContext).ok;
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
