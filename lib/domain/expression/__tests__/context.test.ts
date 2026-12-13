import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	count,
	eq,
	exists,
	gt,
	literal,
	selfPath,
	subcasePath,
	term,
} from "../builders";
import { activeRowScope, slotContext } from "../context";
import {
	checkExpression,
	expressionContextAtPath,
	expressionRowScope,
	typeOf,
} from "../typeChecker";
import type { Expression } from "../types";
import { formFixture, ids, requireContext } from "./formFixture";

describe("an actual expression slot", () => {
	it("exists before optional source is written but requires its owner and member", () => {
		const doc = formFixture();
		expect(
			slotContext(
				doc,
				{ entity: "field", uuid: ids.text, slot: "relevant" },
				new Map(),
			),
		).toBeDefined();
		expect(
			slotContext(
				doc,
				{ entity: "field", uuid: testUuid("missing-field"), slot: "relevant" },
				new Map(),
			),
		).toBeUndefined();
		expect(
			slotContext(
				doc,
				{
					entity: "form",
					uuid: ids.form,
					slot: "form_link_condition",
					member: { linkUuid: testUuid("missing-link") },
				},
				new Map(),
			),
		).toBeUndefined();
	});
	it("rebinds a form predicate's lexical node without replacing its source slot", () => {
		const ctx = requireContext(formFixture(), {
			entity: "field",
			uuid: ids.hidden,
			slot: "calculate",
		});
		const expr: Expression = {
			kind: "term",
			term: {
				kind: "field",
				uuid: ids.inside,
				filters: [
					{
						step: { kind: "field", uuid: ids.repeat },
						where: [{ kind: "term", term: { kind: "literal", value: 1 } }],
					},
				],
			},
		};
		const nested = expressionContextAtPath(expr, ctx, [
			"field",
			"filters",
			0,
			"where",
			0,
		]);
		expect(nested.slot).toBe(ctx.slot);
		expect(nested.sourceNode).toEqual({ kind: "field", uuid: ids.hidden });
		expect(nested.contextNode).toEqual({ kind: "field", uuid: ids.repeat });
		expect(checkExpression(expr, ctx).errors).toEqual([]);
	});
	it("keeps the surrounding repeat or case filter in count(self)", () => {
		const doc = formFixture();
		const operationUuid = testUuid("repeated-appointment");
		const answer = term({
			kind: "field",
			uuid: ids.inside,
			spelling: "relative",
		});
		const condition = gt(
			count(selfPath(), eq(answer, literal("yes"))),
			literal(0),
		);
		doc.forms[ids.form].caseOperations = [
			{
				uuid: operationUuid,
				id: "save_appointment",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				forEach: { repeat: ids.repeat },
				writes: [
					{
						property: "appointment",
						value: term({ kind: "field", uuid: ids.time }),
						condition,
					},
				],
			},
		];
		const ctx = requireContext(doc, {
			entity: "form",
			uuid: ids.form,
			slot: "case_operation_write_condition",
			member: { operationUuid, property: "appointment" },
		});
		const path = ["left", "count", "where", "left"];
		expect(checkExpression(condition, ctx).errors).toEqual([]);
		const at = expressionContextAtPath(condition, ctx, path);
		expect(at.rows).toEqual(ctx.rows);
		expect(at.inRecordPredicate).toBeUndefined();

		const nested = exists(subcasePath("contact", "patient"), condition);
		const nestedPath = ["exists", "where", ...path];
		expect(checkExpression(nested, ctx).errors).toContainEqual(
			expect.objectContaining({
				path: nestedPath,
				reason: "relative-form-read-in-record",
			}),
		);
		const inside = expressionContextAtPath(nested, ctx, nestedPath);
		expect(inside.rows).toHaveLength(ctx.rows.length + 1);
		expect(inside.inRecordPredicate).toBe(true);
	});
	it("rejects a filter identity moved off its referenced path", () => {
		const ctx = requireContext(formFixture(), {
			entity: "field",
			uuid: ids.hidden,
			slot: "calculate",
		});
		const expr: Expression = {
			kind: "term",
			term: {
				kind: "field",
				uuid: ids.text,
				filters: [
					{
						step: { kind: "field", uuid: ids.repeat },
						where: [{ kind: "match-all" }],
					},
				],
			},
		};
		expect(checkExpression(expr, ctx).errors).toContainEqual(
			expect.objectContaining({
				code: "unknown-form-field",
				reason: "form-filter-step",
				path: ["field", "filters", 0],
			}),
		);
	});
	it("learns a queried row type from an explicit type predicate", () => {
		const ctx = requireContext(formFixture(), {
			entity: "field",
			uuid: ids.hidden,
			slot: "calculate",
		});
		const query: Expression = {
			kind: "cases",
			source: "casedb",
			where: [
				{
					kind: "eq",
					left: { kind: "term", term: { kind: "case-row-type" } },
					right: {
						kind: "term",
						term: { kind: "case-type", caseType: "patient" },
					},
				},
			],
		};
		expect(expressionRowScope(query, ctx)).toEqual({
			kind: "case",
			root: "casedb",
			caseType: "patient",
		});
		const nested = expressionContextAtPath(query, ctx, ["cases", "where", 0]);
		expect(activeRowScope(nested)).toEqual({
			kind: "case",
			root: "casedb",
			caseType: "patient",
		});
		expect(nested.slot).toBe(ctx.slot);
	});
	it("does not infer a query's row type from a property qualifier", () => {
		const ctx = requireContext(formFixture(), {
			entity: "field",
			uuid: ids.hidden,
			slot: "calculate",
		});
		const query: Expression = {
			kind: "cases",
			source: "casedb",
			where: [
				{
					kind: "eq",
					left: {
						kind: "term",
						term: {
							kind: "prop",
							caseType: "patient",
							property: "appointment",
						},
					},
					right: { kind: "term", term: { kind: "literal", value: "12:00" } },
				},
			],
		};
		expect(expressionRowScope(query, ctx)).toEqual({
			kind: "case",
			root: "casedb",
		});
		// The stored custom-property binding belongs to this read; it does not
		// turn an untyped query into a typed row or add a type predicate.
		expect(checkExpression(query, ctx).errors).toEqual([]);
	});
	it("keeps the form's selected record distinct from the row of a case-choice filter", () => {
		const base = formFixture();
		const choice = base.fields[ids.choice];
		if (choice.kind !== "single_select")
			throw new Error("The choice fixture is missing.");
		const filter: Expression = {
			kind: "eq",
			left: {
				kind: "term",
				term: { kind: "prop", caseType: "patient", property: "case_id" },
			},
			right: {
				kind: "term",
				term: { kind: "form-case", caseType: "patient", property: "case_id" },
			},
		};
		const doc = {
			...base,
			fields: {
				...base.fields,
				[ids.choice]: {
					...choice,
					optionsSource: {
						kind: "cases" as const,
						caseType: "patient",
						labelProperty: "case_name",
						filter,
					},
				},
			},
		};
		const choiceContext = requireContext(doc, {
			entity: "field",
			uuid: ids.choice,
			slot: "lookup_options_source",
		});
		expect(checkExpression(filter, choiceContext).errors).toEqual([]);
		const listContext = requireContext(doc, {
			entity: "module",
			uuid: ids.module,
			slot: "case_list_filter",
		});
		expect(checkExpression(filter, listContext).errors).toContainEqual(
			expect.objectContaining({ code: "arm-unavailable", reason: "form-case" }),
		);
	});
	it("keeps a multi-selection out of the scalar session-datum leaf", () => {
		const doc = formFixture();
		const config = doc.modules[ids.module].caseListConfig;
		if (config === undefined)
			throw new Error("The case list fixture is missing.");
		config.selection = { kind: "multiple", maximum: 5 };
		const ctx = requireContext(doc, {
			entity: "field",
			uuid: ids.hidden,
			slot: "calculate",
		});
		expect(
			checkExpression(
				{
					kind: "term",
					term: {
						kind: "session-datum",
						datum: { kind: "selected-case", module: ids.module },
					},
				},
				ctx,
			).errors,
		).toContainEqual(expect.objectContaining({ code: "datum-not-supplied" }));
	});
	it("reads worker properties independently of the worker-record datum", () => {
		const ctx = requireContext(formFixture(), {
			entity: "field",
			uuid: ids.hidden,
			slot: "calculate",
		});
		expect(
			checkExpression(
				{
					kind: "term",
					term: {
						kind: "session-user",
						field: "username",
						source: "worker-record",
					},
				},
				ctx,
			).errors,
		).toEqual([]);
		expect(
			checkExpression(
				{
					kind: "term",
					term: { kind: "session-datum", datum: { kind: "worker-record" } },
				},
				ctx,
			).errors,
		).toContainEqual(
			expect.objectContaining({
				code: "datum-not-supplied",
				reason: "worker-record",
			}),
		);
	});

	it("preserves selected-record identity in inference", () => {
		const ctx = requireContext(formFixture(), {
			entity: "field",
			uuid: ids.hidden,
			slot: "calculate",
		});
		expect(
			typeOf(
				{
					kind: "term",
					term: {
						kind: "session-datum",
						datum: { kind: "selected-case", module: ids.module },
					},
				},
				ctx,
			)?.caseIdOf,
		).toBe("patient");
	});
});
