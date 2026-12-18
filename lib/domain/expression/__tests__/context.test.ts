import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { calculatedColumn, simpleSearchInputDef } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import {
	ancestorPath,
	and,
	between,
	concat,
	count,
	eq,
	exists,
	gt,
	ifExpr,
	literal,
	prop,
	relationStep,
	selfPath,
	subcasePath,
	term,
} from "../builders";
import { activeRowScope, slotContext } from "../context";
import { formStructure } from "../formStructure";
import {
	checkExpression,
	expressionContextAtPath,
	expressionRowScope,
	typeOf,
} from "../typeChecker";
import type { Expression } from "../types";
import { formFixture, ids, requireContext } from "./formFixture";

function relatedWriteContext() {
	const fixture = formFixture();
	const patient = fixture.caseTypes?.[0];
	if (!patient) throw new Error("The patient type is missing.");
	const operationUuid = testUuid("update-appointment");
	const doc = editDoc(fixture, (doc) => {
		doc.caseTypes = [
			{ ...patient, parent_type: "household" },
			{
				name: "household",
				properties: [
					{ name: "size", label: proseText("Size"), data_type: "int" },
				],
			},
		];
		doc.forms[ids.form].caseOperations = [
			{
				uuid: operationUuid,
				id: "save_appointment",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{
						property: "appointment",
						value: term({ kind: "field", uuid: ids.time }),
					},
				],
			},
		];
	});
	return requireContext(doc, {
		entity: "form",
		uuid: ids.form,
		slot: "case_operation_write_condition",
		member: { operationUuid, property: "appointment" },
	});
}

describe("an actual expression slot", () => {
	it("shares submitted fields across Results columns and rechecks column membership after edits", () => {
		const first = testUuid("first-result");
		const second = testUuid("second-result");
		const prompt = testUuid("clinic");
		const resultSlot = (columnUuid: typeof first) => ({
			entity: "module" as const,
			uuid: ids.module,
			slot: "case_list_column_expression" as const,
			member: { columnUuid, branch: "search-result" as const },
		});
		const doc = editDoc(formFixture(), (draft) => {
			const config = draft.modules[ids.module].caseListConfig;
			if (!config) throw new Error("Missing case list");
			config.searchInputs = [
				simpleSearchInputDef(prompt, "clinic", "Clinic", "text", "village", {
					matching: "project-space",
					via: { kind: "ancestor", via: [{ identifier: "host" }] },
				}),
			];
			for (const uuid of [first, second]) {
				config.columns.push(calculatedColumn(uuid, "Visit", term(literal(2))));
				config.listColumnOrder.push(uuid);
				config.detailColumnOrder.push(uuid);
			}
		});
		const inputs = requireContext(doc, resultSlot(first)).profile.searchInputs;
		expect(inputs).toMatchObject([
			{ uuid: prompt, name: "clinic", wireName: "host/village" },
		]);
		expect(requireContext(doc, resultSlot(second)).profile.searchInputs).toBe(
			inputs,
		);
		const changed = editDoc(doc, (draft) => {
			const config = draft.modules[ids.module].caseListConfig;
			if (!config) throw new Error("Missing case list");
			config.columns.splice(1, 1);
			config.listColumnOrder.splice(1, 1);
			config.detailColumnOrder.splice(1, 1);
		});
		expect(slotContext(changed, resultSlot(first))).toBeUndefined();
		expect(
			requireContext(changed, resultSlot(second)).profile.searchInputs,
		).toBe(inputs);
	});

	it("shares Search declarations across validation slots and follows edits by field identity", () => {
		const name = testUuid("search-name");
		const code = testUuid("search-code");
		const slot = (searchInputUuid: typeof name) => ({
			entity: "module" as const,
			uuid: ids.module,
			slot: "search_input_validation_rule" as const,
			member: { searchInputUuid },
		});
		const doc = editDoc(formFixture(), (draft) => {
			const config = draft.modules[ids.module].caseListConfig;
			if (!config) throw new Error("Missing case list");
			config.searchInputs = [
				simpleSearchInputDef(name, "name", "Name", "text", "case_name"),
				simpleSearchInputDef(code, "code", "Code", "text", "external_id"),
			];
		});
		const fields = requireContext(doc, slot(name)).profile.searchInputs;
		expect(requireContext(doc, slot(code)).profile.searchInputs).toBe(fields);
		const changed = editDoc(doc, (draft) => {
			const config = draft.modules[ids.module].caseListConfig;
			if (!config) throw new Error("Missing case list");
			config.searchInputs.shift();
			config.searchInputs[0].name = "patient_code";
		});
		expect(slotContext(changed, slot(name))).toBeUndefined();
		expect(
			requireContext(changed, slot(code)).profile.searchInputs,
		).toMatchObject([{ uuid: code, name: "patient_code" }]);
		expect(fields.map((input) => input.name)).toEqual(["name", "code"]);
	});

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
		const fixture = formFixture();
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
		const doc = editDoc(fixture, (doc) => {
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
		});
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
	it("checks a related case comparison in the same scope as an explicit filter", () => {
		const ctx = relatedWriteContext();
		const parent = ancestorPath(relationStep("parent"));
		const name = prop("patient", "case_name", parent);
		const answer = term({
			kind: "field",
			uuid: ids.text,
			spelling: "relative",
		});
		const implicit = eq(name, answer);
		const explicit = exists(parent, eq(prop("household", "case_name"), answer));
		for (const [condition, path] of [
			[implicit, ["right"]],
			[explicit, ["exists", "where", "right"]],
			[eq(concat(answer, term(name)), literal("yes")), ["left", "parts", 0]],
		] as const) {
			expect(checkExpression(condition, ctx).errors).toEqual([
				expect.objectContaining({
					code: "arm-unavailable",
					reason: "relative-form-read-in-record",
					path,
				}),
			]);
			const at = expressionContextAtPath(condition, ctx, path);
			expect(at.inRecordPredicate).toBe(true);
		}

		const fullPath = term({
			kind: "field",
			uuid: ids.text,
			spelling: "absolute",
		});
		const related = eq(name, fullPath);
		const local = eq(answer, literal("yes"));
		expect(checkExpression(and(related, local), ctx).errors).toEqual([]);
		const reached = eq({ ...name, readReached: true }, answer);
		expect(checkExpression(reached, ctx).errors).toEqual([]);
		const branch = eq(ifExpr(related, answer, term(literal("no"))), answer);
		expect(checkExpression(branch, ctx).errors).toEqual([]);
	});
	it("checks each range bound only in the comparison that uses it", () => {
		const ctx = relatedWriteContext();
		const size = prop("patient", "size", ancestorPath(relationStep("parent")));
		const answer = term({
			kind: "field",
			uuid: ids.number,
			spelling: "relative",
		});
		const separate = between(literal(4), { lower: answer, upper: size });
		expect(checkExpression(separate, ctx).errors).toEqual([]);
		expect(
			expressionContextAtPath(separate, ctx, ["lower"]).inRecordPredicate,
		).toBeUndefined();
		expect(
			checkExpression(between(answer, { upper: size }), ctx).errors,
		).toContainEqual(
			expect.objectContaining({
				reason: "relative-form-read-in-record",
				path: ["left"],
			}),
		);
		expect(
			checkExpression(between(size, { lower: answer }), ctx).errors,
		).toContainEqual(
			expect.objectContaining({
				reason: "relative-form-read-in-record",
				path: ["lower"],
			}),
		);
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
		const doc = editDoc(formFixture(), (draft) => {
			const choice = draft.fields[ids.choice];
			if (choice.kind !== "single_select")
				throw new Error("The choice fixture is missing.");
			choice.optionsSource = {
				kind: "cases",
				caseType: "patient",
				labelProperty: "case_name",
				filter,
			};
		});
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
		const doc = editDoc(formFixture(), (doc) => {
			const config = doc.modules[ids.module].caseListConfig;
			if (config === undefined)
				throw new Error("The case list fixture is missing.");
			config.selection = { kind: "multiple", maximum: 5 };
		});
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

it("keeps a saved slot by address without taking ownership of its member or caller maps", () => {
	const doc = formFixture();
	const ref = {
		entity: "form",
		uuid: ids.form,
		slot: "form_link_condition",
		member: { linkUuid: ids.link },
	} as const;
	const saved = slotContext(doc, ref);
	expect(saved).toBeDefined();
	expect(slotContext(doc, structuredClone(ref))).toBe(saved);
	expect(Object.isFrozen(ref.member)).toBe(false);
	const tables = new Map();
	const open = slotContext(doc, ref, tables);
	expect(open?.lookupTables).toBe(tables);
	expect(slotContext(doc, ref, tables)).not.toBe(open);
	expect(Object.isFrozen(tables)).toBe(false);
	const changed = editDoc(doc, (draft) => {
		draft.forms[ids.form].formLinks = [];
	});
	expect(slotContext(changed, ref)).toBeUndefined();
});

it("keeps the parser's changing form separate from proposed and saved facts", () => {
	const doc = formFixture();
	const form = formStructure(doc, ids.form);
	if (!form) throw new Error("Missing form");
	const fields = new Map(form.fields);
	const pending = Object.freeze({ ...form, fields });
	const ref = { entity: "field", uuid: ids.choice, slot: "relevant" } as const;
	const read = () => slotContext(doc, ref, undefined, { form: pending });
	expect(read()).toBeDefined();
	fields.delete(ids.choice);
	expect(read()).toBeUndefined();
	expect(slotContext(doc, ref)).toBeDefined();
});

it("shares the menus' typing facts across field edits but refreshes edited options", () => {
	const doc = formFixture();
	const ref = { entity: "field", uuid: ids.choice, slot: "relevant" } as const;
	const before = slotContext(doc, ref);
	const changed = editDoc(doc, (draft) => {
		const field = draft.fields[ids.choice];
		if (field.kind !== "single_select" || field.optionsSource.kind !== "inline")
			throw new Error("Missing inline choices.");
		field.optionsSource.options[0].value = "updated";
	});
	const after = slotContext(changed, ref);
	expect(after?.facts.moduleCaseTypes).toBe(before?.facts.moduleCaseTypes);
	expect(after?.facts.options.get(ids.choice)?.[0].value).toBe("updated");
	expect(before?.facts.options.get(ids.choice)?.[0].value).toBe("yes");
});
