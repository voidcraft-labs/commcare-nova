// Record rules at the checker over real slots. Each admission sits beside the
// nearest shape the rule still refuses, so a widening past its class fails here.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import { parseQueryPredicate } from "@/lib/agent/authoring/queryExpressions";
import { recordSlotScope } from "@/lib/agent/authoring/recordRoundTrip";
import {
	childCreate,
	OWN,
	placementFixture,
	own as placementOwn,
	U,
} from "@/lib/commcare/__tests__/placementFixture";
import { planFormCaseWire } from "@/lib/commcare/casePlacementPlan";
import { planPlacements } from "@/lib/commcare/placement";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	calculatedColumn,
	type Uuid,
} from "@/lib/domain";
import type { CaseOperation } from "@/lib/domain/forms";
import { advancedSearchInputDef } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import { expressionSlotValue } from "@/lib/domain/referenceSlots";
import {
	and,
	arith,
	coalesce,
	concat,
	dateCoerce,
	eq,
	formatDate,
	formField,
	gt,
	ifExpr,
	isIn,
	literal,
	neq,
	not,
	prop,
	qualifiedLiteral,
	switchCase,
	switchExpr,
	term,
} from "../builders";
import { slotContext } from "../context";
import { branchConstraint, outputSlotConstraint } from "../slotConstraints";
import { checkExpression, typeOf } from "../typeChecker";
import type { Expression, ExpressionSlotRef } from "../types";

const MODULE = testUuid("record-coercions-module");
const SEARCH_MODULE = testUuid("record-coercions-search-module");
const FORM = testUuid("record-coercions-form");
const OPERATION = testUuid("record-coercions-operation");
const COLUMN = testUuid("record-coercions-column");
const INPUT = testUuid("record-coercions-input");
const FLAG = testUuid("record-coercions-flag");
const TEXT_HIDDEN = testUuid("record-coercions-text-hidden");
const NUMBER_HIDDEN = testUuid("record-coercions-number-hidden");
const NOTE = testUuid("record-coercions-note");
const CHOICE = testUuid("record-coercions-choice");
const MAYBE_CODES = testUuid("record-coercions-maybe-codes");

const SITE = {
	name: "site",
	properties: [
		{ name: "case_name", label: proseText("Name"), data_type: "text" as const },
		{ name: "repairs", label: proseText("Repairs"), data_type: "int" as const },
		{
			name: "weight",
			label: proseText("Weight"),
			data_type: "decimal" as const,
		},
		{ name: "note", label: proseText("Note"), data_type: "text" as const },
		{ name: "total", label: proseText("Total"), data_type: "text" as const },
		{ name: "day", label: proseText("Day"), data_type: "date" as const },
		{ name: "start", label: proseText("Start"), data_type: "time" as const },
		{
			name: "observed_at",
			label: proseText("Observed at"),
			data_type: "datetime" as const,
		},
		{
			name: "cut_water",
			label: proseText("Cut water"),
			data_type: "single_select" as const,
			options: [
				{ value: "1", label: proseText("Yes") },
				{ value: "0", label: proseText("No") },
			],
		},
		{
			name: "tags",
			label: proseText("Tags"),
			data_type: "multi_select" as const,
			options: [{ value: "1", label: proseText("One") }],
		},
	],
};

/** A follow-up form whose create's condition is the slot under test, a
 *  browse list with one calculated column, and a searching list with one
 *  advanced Search field. */
function fixture(
	condition: Expression,
	column: Expression,
	search: Expression,
	extraFields: FieldSpec[] = [],
) {
	const doc = buildDoc({
		connectRoles: extraFields.some((field) => field.kind === "connect_activity")
			? ["deliver"]
			: [],
		caseTypes: [SITE, { name: "referral", properties: [] }],
		modules: [
			{
				uuid: MODULE,
				name: "Sites",
				caseType: "site",
				caseListConfig: {
					...caseListConfig([]),
					columns: [calculatedColumn(COLUMN, "Work", column)],
					listColumnOrder: [COLUMN],
					detailColumnOrder: [COLUMN],
				},
				forms: [
					{
						uuid: FORM,
						name: "Inspection",
						type: "followup",
						fields: [
							f({ uuid: NOTE, kind: "text", id: "note", label: "Note" }),
							f({
								uuid: CHOICE,
								kind: "single_select",
								id: "choice",
								label: "Choice",
								options: [
									{ value: "1", label: "Yes" },
									{ value: "0", label: "No" },
								],
							}),
							f({
								uuid: FLAG,
								kind: "hidden",
								id: "create_referral",
								calculate: "#form/note != ''",
							}),
							f({
								uuid: TEXT_HIDDEN,
								kind: "hidden",
								id: "referral_text",
								calculate: "if(#form/note != '', '1', '0')",
							}),
							f({
								uuid: NUMBER_HIDDEN,
								kind: "hidden",
								id: "referral_count",
								calculate: "count(#form/note)",
							}),
							...extraFields,
						],
					},
				],
			},
			{
				uuid: SEARCH_MODULE,
				name: "Find sites",
				caseType: "site",
				caseListConfig: {
					...caseListConfig([]),
					searchInputs: [
						advancedSearchInputDef(INPUT, "kind", "Kind", "text", search),
					],
				},
				caseSearchConfig: {},
			},
		],
	});
	return editDoc(doc, (draft) => {
		const form = draft.forms[FORM];
		form.caseOperations = [
			...(form.caseOperations ?? []),
			{
				uuid: OPERATION,
				id: "referral",
				action: "create",
				caseType: "referral",
				target: { kind: "new" },
				name: term(literal("Referral")),
				condition,
			},
		];
	});
}

const CONDITION_SLOT: ExpressionSlotRef = {
	entity: "form",
	uuid: FORM,
	slot: "case_operation_condition",
	member: { operationUuid: OPERATION },
};
const COLUMN_SLOT: ExpressionSlotRef = {
	entity: "module",
	uuid: MODULE,
	slot: "case_list_column_expression",
	member: { columnUuid: COLUMN },
};
const SEARCH_SLOT: ExpressionSlotRef = {
	entity: "module",
	uuid: SEARCH_MODULE,
	slot: "search_input_predicate",
	member: { searchInputUuid: INPUT },
};

const PLAIN = term(literal("x"));
const ALWAYS = eq(prop("site", "note"), literal("x"));

/** The findings of `expression` in `slot`, as `code:reason`. */
function findings(
	slot: ExpressionSlotRef,
	expression: Expression,
): readonly string[] {
	const doc = fixture(
		slot === CONDITION_SLOT ? expression : ALWAYS,
		slot === COLUMN_SLOT ? expression : PLAIN,
		slot === SEARCH_SLOT ? expression : ALWAYS,
	);
	const context = slotContext(doc, slot, new Map());
	if (context === undefined)
		throw new Error("The fixture holds no slot the test names.");
	return checkExpression(expression, context).errors.map((error) =>
		[error.code, error.reason].filter(Boolean).join(":"),
	);
}

const read = (uuid: Uuid) => term(formField(uuid));

describe("the value a calculated column displays", () => {
	const two = term(literal(2));
	const mixed = ifExpr(ALWAYS, two, PLAIN);
	const asText = (value: Expression): Expression => ({
		kind: "call",
		fn: "string",
		args: [value],
	});
	const selection = switchExpr(
		term(prop("site", "note")),
		[switchCase(literal("x"), dateCoerce(two))],
		coalesce(term(literal(null)), mixed),
	);

	it("uses text for the selected scalar across nested alternatives", () => {
		const expression = ifExpr(ALWAYS, selection, ALWAYS);
		const doc = fixture(ALWAYS, expression, ALWAYS);
		const context = slotContext(doc, COLUMN_SLOT, new Map());
		if (!context) throw new Error("Expected a calculated column.");
		const result = checkExpression(expression, context);
		expect(result.errors).toEqual([]);
		expect(result.type).toMatchObject({ data: "text", held: "string" });
		expect(typeOf(expression, context)).toEqual(result.type);
		const output = outputSlotConstraint(context);
		expect(branchConstraint(output, "int", "boolean")).toBe(output);
		expect(checkExpression(ifExpr(ALWAYS, two, two), context).type).toEqual({
			data: "int",
			held: "number",
		});
	});

	it("prints each chosen scalar in joined text and explicit text conversions", () => {
		const printed = concat(
			PLAIN,
			mixed,
			asText(selection),
			ifExpr(ALWAYS, ALWAYS, two),
		);
		const doc = fixture(ALWAYS, printed, ALWAYS);
		const context = slotContext(doc, COLUMN_SLOT);
		if (!context) throw new Error("Missing calculated column.");
		for (const value of [printed, asText(mixed), coalesce(printed, PLAIN)]) {
			const result = checkExpression(value, context);
			expect(result.errors).toEqual([]);
			expect(result.type).toEqual({ data: "text", held: "string" });
		}
	});

	it("converts the selected scalar even inside a guard and keeps typed operands and collections distinct", () => {
		const joined = concat(PLAIN, asText(mixed));
		const context = slotContext(fixture(ALWAYS, joined, ALWAYS), COLUMN_SLOT);
		if (!context) throw new Error("Missing calculated column.");
		const guard = ifExpr(eq(joined, PLAIN), joined, PLAIN);
		expect(checkExpression(guard, context).errors).toEqual([]);
		for (const converted of [
			arith("+", mixed, two),
			{ kind: "negate", value: mixed },
			{ kind: "double", value: mixed },
		] satisfies Expression[]) {
			expect(checkExpression(asText(converted), context).errors).toEqual([]);
			expect(checkExpression(eq(converted, two), context).errors).toEqual([]);
		}
		const length: Expression = {
			kind: "call",
			fn: "string-length",
			args: [mixed],
		};
		expect(checkExpression(length, context).errors).toEqual([]);
		for (const fn of [
			"number",
			"int",
			"abs",
			"floor",
			"ceiling",
			"round",
		] as const)
			expect(
				checkExpression({ kind: "call", fn, args: [mixed] }, context).errors,
			).toEqual([]);
		expect(
			checkExpression(asText(arith("quotient", mixed, two)), context).errors,
		).toContainEqual(expect.objectContaining({ reason: "branch-comparison" }));
		const names: Expression = {
			kind: "project",
			of: { kind: "cases", source: "casedb", where: [] },
			value: { kind: "prop", property: "case_name" },
		};
		const rows = ifExpr(ALWAYS, names, two);
		for (const value of [concat(PLAIN, rows), asText(rows)])
			expect(checkExpression(value, context).errors).toContainEqual(
				expect.objectContaining({ reason: "search-result-scalar" }),
			);
	});

	it("keeps the rules for operands, tests, missing properties and Search", () => {
		expect(findings(COLUMN_SLOT, arith("+", mixed, two))).toEqual([]);
		expect(findings(COLUMN_SLOT, ifExpr(PLAIN, two, PLAIN))).toContain(
			"record-position:condition-expected",
		);
		expect(
			findings(COLUMN_SLOT, ifExpr(ALWAYS, two, term(prop("site", "missing")))),
		).toContain("unknown-property");
		expect(findings(SEARCH_SLOT, eq(mixed, two))).toContain(
			"branch-values:branch-comparison",
		);
		for (const operand of [
			isIn(mixed, literal(2), literal("02")),
			switchExpr(mixed, [switchCase(literal(2), two)], PLAIN),
			ifExpr(eq(mixed, two), mixed, PLAIN),
		])
			expect(findings(COLUMN_SLOT, operand)).toContain(
				"branch-values:branch-comparison",
			);
		const unavailable: Expression[] = [
			{ kind: "call", fn: "random", args: [] },
			{ kind: "call", fn: "cond", args: [ALWAYS, two, PLAIN] },
		];
		for (const candidate of unavailable)
			expect(findings(COLUMN_SLOT, coalesce(PLAIN, candidate))).toContain(
				"arm-unavailable:call",
			);
	});

	it("keeps an independent sort typed when a displayed column can mix values", () => {
		const sortUuid = testUuid("independent-sort");
		const doc = editDoc(fixture(ALWAYS, mixed, ALWAYS), (draft) => {
			const list = draft.modules[MODULE].caseListConfig;
			if (!list) throw new Error("Missing case list.");
			list.calculatedSorts = [
				{ uuid: sortUuid, expression: two, direction: "asc", priority: 0 },
			];
		});
		const context = slotContext(doc, {
			entity: "module",
			uuid: MODULE,
			slot: "case_list_sort_expression",
			member: { sortUuid },
		});
		if (!context) throw new Error("Missing independent sort.");
		for (const value of [mixed, concat(PLAIN, mixed)])
			expect(checkExpression(value, context).errors).toMatchObject([
				{ code: "branch-values", reason: "branch-comparison" },
			]);
		expect(checkExpression(asText(mixed), context).errors).toMatchObject([
			{ code: "arm-unavailable", reason: "call" },
		]);
	});
});

describe("a read standing as a case change's condition", () => {
	it("stands where its value is a yes or no CommCare holds", () => {
		expect(findings(CONDITION_SLOT, read(FLAG))).toEqual([]);
		expect(findings(CONDITION_SLOT, not(read(FLAG)))).toEqual([]);
		expect(
			findings(CONDITION_SLOT, and(read(FLAG), eq(read(NOTE), literal("a")))),
		).toEqual([]);
	});

	it.each([
		["a text answer", NOTE],
		["a choice answer", CHOICE],
		["a Hidden Value calculated as text", TEXT_HIDDEN],
		["a Hidden Value calculated as a number", NUMBER_HIDDEN],
	])("is refused where it reads %s, which no yes or no holds", (_, uuid) => {
		expect(findings(CONDITION_SLOT, read(uuid))).toEqual([
			"record-position:condition-expected",
		]);
	});

	it.each([
		["a text answer", NOTE],
		["a choice answer", CHOICE],
		["a Hidden Value calculated as text", TEXT_HIDDEN],
		["a Hidden Value calculated as a number", NUMBER_HIDDEN],
		["a yes or no", FLAG],
	])(
		"stands through boolean(...) where it reads %s, true wherever the answer is not empty",
		(_, uuid) => {
			expect(
				findings(CONDITION_SLOT, {
					kind: "call",
					fn: "boolean",
					args: [read(uuid)],
				}),
			).toEqual([]);
		},
	);

	it("admits boolean(...) of a question alone, and no other call, in a case change's condition", () => {
		expect(
			findings(CONDITION_SLOT, {
				kind: "call",
				fn: "boolean",
				args: [term(prop("site", "note"))],
			}),
		).toEqual(["arm-unavailable:call"]);
		expect(
			findings(CONDITION_SLOT, {
				kind: "call",
				fn: "contains",
				args: [read(NOTE), term(literal("a"))],
			}),
		).toEqual(["arm-unavailable:call"]);
	});

	it("carries boolean(...) as a value in a calculated column, as Core does", () => {
		// Core passes a calculated column's Boolean through as its value
		// (`expressionFunctions.ts::CASE_BOOLEAN_CALLS`, proven natively in
		// `proof/core/test_evaluate.py`).
		expect(
			findings(COLUMN_SLOT, {
				kind: "call",
				fn: "boolean",
				args: [term(literal("a"))],
			}),
		).toEqual([]);
	});

	it("is refused where it reads a case property, which a device holds as text", () => {
		expect(findings(CONDITION_SLOT, term(prop("site", "note")))).toEqual([
			"record-position:condition-expected",
		]);
	});
});

const mixed = "if(#form/note = 'x', #form/choice, #form/create_referral)";
function selectionDoc(...extraFields: FieldSpec[]) {
	return fixture(ALWAYS, PLAIN, ALWAYS, [
		f({
			kind: "multi_select",
			id: "codes",
			label: "Codes",
			options: [
				{ value: "1", label: "Yes" },
				{ value: "01", label: "Pending" },
				{ value: "0", label: "No" },
			],
		}),
		f({ kind: "hidden", id: "copy", calculate: "#form/choice" }),
		f({ kind: "hidden", id: "mixed", calculate: mixed }),
		f({
			kind: "hidden",
			id: "maybe_codes",
			uuid: MAYBE_CODES,
			calculate: "if(#form/note = 'x', #form/codes, number(#form/note))",
		}),
		...extraFields,
	]);
}
function selectionCondition(doc = selectionDoc(), uuid = FORM) {
	const slot = { ...CONDITION_SLOT, uuid };
	const scope = recordSlotScope(doc, slot, new Map());
	const context = slotContext(doc, slot, new Map());
	if (!scope || !context) throw new Error("Missing Save to Case condition.");
	return (source: string) =>
		checkExpression(parseQueryPredicate(source, scope), context).errors;
}

it("keeps a yes or no Hidden Value out of both sides of a Save to Case selection", () => {
	const check = selectionCondition();
	expect(check("selected-any(#form/codes, '1')")).toEqual([]);
	expect(check("selected-any(#form/codes, #form/copy)")).toEqual([]);
	expect(
		check(
			"selected-any(#form/codes, if(#form/note = 'x', #form/choice, #form/copy))",
		),
	).toEqual([]);
	for (const source of [
		"selected-any(#form/create_referral, '1')",
		`selected-any(#form/codes, ${mixed})`,
		"selected-any(#form/codes, #form/mixed)",
	])
		expect(check(source), source).toMatchObject([
			{ code: "incompatible-values" },
		]);
});

it("checks a numeric branch of a Hidden Value used as the selected codes", () => {
	const check = selectionCondition(
		selectionDoc(
			f({
				kind: "hidden",
				id: "text_codes",
				calculate: "if(#form/note = 'x', #form/codes, '1')",
			}),
		),
	);
	expect(check("selected-any(#form/text_codes, '1')")).toEqual([]);
	expect(check("selected-any(#form/maybe_codes, '1')")).toMatchObject([
		{ code: "incompatible-values" },
	]);
});

it("admits calculated dates held as choice text on both sides of a Save to Case selection", () => {
	const codes = testUuid("calculated-codes");
	const token = testUuid("calculated-token");
	const fields = [
		f({ kind: "date", id: "day" }),
		f({ kind: "hidden", id: "raw_day", calculate: "today()" }),
		f({
			uuid: codes,
			kind: "hidden",
			id: "codes",
			answerType: "multi_select",
			calculate: "#form/raw_day",
		}),
		f({
			uuid: token,
			kind: "hidden",
			id: "token",
			answerType: "single_select",
			calculate: "if(#form/day = '', today(), #form/day)",
		}),
	];
	const built = buildDoc({
		caseTypes: [{ name: "referral", properties: [] }],
		modules: [
			{
				name: "Visits",
				forms: [{ uuid: FORM, name: "Visit", type: "survey", fields }],
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		doc.forms[FORM].caseOperations = [
			{
				uuid: OPERATION,
				id: "referral",
				action: "create",
				caseType: "referral",
				target: { kind: "new" },
				name: term(literal("Referral")),
				condition: {
					kind: "multi-select-contains",
					property: read(codes),
					values: [read(token)],
					quantifier: "any",
				},
			},
		];
	});
	expectAdmittedDoc(doc);
});

it("keeps numbers, Booleans and a second path to a date outside the choice cast", () => {
	const check = selectionCondition(
		selectionDoc(
			f({
				kind: "hidden",
				id: "raw",
				calculate: "if(#form/note = 'x', today(), '1')",
			}),
			f({
				kind: "hidden",
				id: "cast",
				answerType: "multi_select",
				calculate: "#form/raw",
			}),
			f({
				kind: "hidden",
				id: "both",
				calculate: "if(#form/note = 'y', #form/cast, #form/raw)",
			}),
			...["number(#form/note)", "#form/create_referral"].map((value, i) =>
				f({
					kind: "hidden",
					id: `bad_${i}`,
					answerType: "multi_select",
					calculate: `if(#form/note = 'x', today(), ${value})`,
				}),
			),
		),
	);
	expect(check("selected-any(#form/cast, '1')")).toEqual([]);
	for (const id of ["both", "bad_0", "bad_1"])
		expect(check(`selected-any(#form/${id}, '1')`), id).toMatchObject([
			{ code: "incompatible-values", path: ["property"] },
		]);
});

const saveAmount = {
	uuid: testUuid("save-amount"),
	id: "save_amount",
	action: "update",
	caseType: "site",
	target: { kind: "session" },
} as const;

it("keeps the operands of a text case write separate from its returned alternatives", () => {
	const value = ifExpr(ALWAYS, term(literal(2)), PLAIN);
	const doc = editDoc(fixture(ALWAYS, PLAIN, ALWAYS), (draft) => {
		draft.forms[FORM].caseOperations?.splice(-1, 0, {
			...saveAmount,
			writes: [{ property: "total", value }],
		});
	});
	const context = slotContext(doc, {
		entity: "form",
		uuid: FORM,
		slot: "case_operation_write_value",
		member: { operationUuid: saveAmount.uuid, property: "total" },
	});
	if (!context) throw new Error("Missing text case write.");
	expect(checkExpression(value, context).errors).toEqual([]);
	expect(checkExpression(concat(PLAIN, value), context).errors).toMatchObject([
		{ reason: "branch-comparison", path: ["parts", 1, "if"] },
	]);
});

const total = term({
	kind: "form-node",
	node: {
		kind: "form-case-effect",
		operation: saveAmount.uuid,
		facet: { role: "property", name: "total" },
	},
	spelling: "absolute",
});
const withFallback = (fallback: string) =>
	`selected-any(#form/codes, if(#form/note = 'yes', #form/choice, ${fallback}))`;
const generatedChoice = (property: string) =>
	withFallback(
		`case-change-property('save_amount', '${property}', 'absolute')`,
	);
const numericNote: Expression = {
	kind: "call",
	fn: "number",
	args: [read(NOTE)],
};
const numericSave = {
	...saveAmount,
	writes: [{ property: "total", value: numericNote }],
};
function afterSave(operation: CaseOperation) {
	const doc = editDoc(selectionDoc(), (doc) => {
		doc.forms[FORM].caseOperations?.splice(-1, 0, operation);
	});
	return selectionCondition(doc);
}

it("checks selection through copies of a generated property with a named or wildcard root", () => {
	const withTotal = (value: Expression) => {
		const built = selectionDoc(
			f({ kind: "hidden", id: "copied_total", calculate: total }),
			f({
				kind: "hidden",
				id: "wildcard_total",
				calculate: term({
					kind: "form-node",
					node: {
						kind: "form-case-effect",
						operation: saveAmount.uuid,
						facet: { role: "property", name: "total" },
					},
					spelling: "absolute",
					rootWildcard: true,
				}),
			}),
		);
		const doc = editDoc(built, (doc) => {
			doc.forms[FORM].caseOperations?.splice(-1, 0, {
				...saveAmount,
				writes: [
					{ property: "total", value },
					{ property: "note", value: total },
					{ property: "observed_at", value: total },
				],
			});
		});
		return selectionCondition(doc);
	};
	const text = withTotal(read(NOTE));
	const number = withTotal(numericNote);
	const mixedCodes = withTotal(read(MAYBE_CODES));
	for (const source of [
		"selected-any(#form/copied_total, '1')",
		generatedChoice("total"),
		generatedChoice("note"),
		generatedChoice("observed_at"),
		withFallback("#form/copied_total"),
		withFallback("#form/wildcard_total"),
	]) {
		expect(text(source), source).toEqual([]);
		for (const check of [number, mixedCodes])
			expect(check(source), source).toMatchObject([
				{ code: "incompatible-values" },
			]);
	}
});

it("checks both selection operands copied from a raw case ID and admits a lookup result", () => {
	const operation = testUuid("edit-site");
	const id = term({
		kind: "form-node",
		node: { kind: "form-case-effect", operation, facet: { role: "case-id" } },
		spelling: "absolute",
	});
	const check = (raw: boolean) => {
		const built = selectionDoc(
			f({ kind: "hidden", id: "id_copy", calculate: id }),
			f({
				kind: "hidden",
				id: "id_codes",
				answerType: "multi_select",
				calculate: id,
			}),
		);
		const doc = editDoc(built, (doc) => {
			doc.forms[FORM].caseOperations?.splice(-1, 0, numericSave, {
				uuid: operation,
				id: "edit_site",
				action: "update",
				caseType: "site",
				target: { kind: "expression", expr: total },
				placement: {
					kind: "save-to-case",
					path: ["edit_site"],
					...(raw && { keepTargetId: true as const }),
				},
				rename: term(literal("Visited")),
			});
		});
		const context = slotContext(doc, CONDITION_SLOT, new Map());
		if (!context) throw new Error("Missing condition.");
		expect(checkExpression(eq(id, literal("1")), context).errors).toMatchObject(
			[{ code: "arm-unavailable", reason: "form-node" }],
		);
		return selectionCondition(doc);
	};
	const lookup = check(false);
	const raw = check(true);
	for (const source of [
		"selected-any(#form/id_codes, '1')",
		withFallback("#form/id_copy"),
	]) {
		expect(lookup(source), source).toEqual([]);
		expect(raw(source), source).toMatchObject([
			{ code: "incompatible-values" },
		]);
	}
});

it("checks selection by id-of for a calculated case ID in a repeat and at opening", () => {
	const repeat = testUuid("selection-rows");
	const check = (repeated: boolean) => {
		const built = selectionDoc(
			f({
				uuid: repeat,
				kind: "repeat",
				id: "rows",
				children: [f({ kind: "text", id: "item" })],
			}),
		);
		const doc = editDoc(built, (doc) => {
			const operations = doc.forms[FORM].caseOperations;
			const referral = operations?.find((op) => op.uuid === OPERATION);
			if (!operations || !referral) throw new Error("Missing referral.");
			referral.forEach = { repeat };
			operations.splice(-1, 0, numericSave, {
				uuid: testUuid("make-site"),
				id: "make_site",
				action: "create",
				caseType: "site",
				target: { kind: "new", expr: total },
				...(repeated && { forEach: { repeat } }),
				name: term(literal("Site")),
			});
		});
		return selectionCondition(doc)(withFallback("id-of('make_site')"));
	};
	expect(check(false)).toEqual([]);
	expect(check(true)).toMatchObject([
		{ code: "incompatible-values", path: ["values", 0, "if", "else"] },
	]);
});

it("checks selection through the result branches of a Connect delivery calculation", () => {
	const activity = testUuid("selection-visit");
	const check = (fallback: Expression) => {
		const doc = selectionDoc(
			f({
				uuid: activity,
				kind: "connect_activity",
				id: "visit",
				activity: {
					kind: "delivery",
					name: "Visit",
					entityName: ifExpr(
						eq(read(NOTE), literal("x")),
						read(NOTE),
						fallback,
					),
				},
			}),
			f({
				kind: "hidden",
				id: "recipient",
				calculate: term({
					kind: "form-node",
					node: { kind: "connect-delivery", activity, role: "entity-name" },
					spelling: "absolute",
				}),
			}),
		);
		return selectionCondition(doc)(withFallback("#form/recipient"));
	};
	expect(check(term(literal("1")))).toEqual([]);
	expect(check(numericNote)).toMatchObject([{ code: "incompatible-values" }]);
});

it("checks selection through a relationship copied from an Advanced answer", () => {
	const source = withFallback(
		"case-change-link-relationship('open_child', 'parent', 'absolute')",
	);
	const relationship = testUuid("relationship");
	const check = (answer?: Uuid) => {
		const built = selectionDoc(
			f({
				kind: "hidden",
				uuid: relationship,
				id: "relationship",
				calculate: "if(#form/note = '', 0, 'child')",
			}),
		);
		const doc = editDoc(built, (doc) => {
			doc.modules[MODULE].heldKind = "advanced";
			doc.forms[FORM].caseOperations?.splice(-1, 0, {
				uuid: testUuid("open-child"),
				id: "open_child",
				action: "create",
				target: { kind: "new" },
				placement: { kind: "advanced", tag: "child" },
				caseType: "referral",
				name: term(literal("Child")),
				links: [
					{
						identifier: "parent",
						target: { kind: "session" },
						targetType: "site",
						relationship: "child",
						...(answer && { relationshipQuestion: answer }),
					},
				],
			});
		});
		return selectionCondition(doc)(source);
	};
	expect(check()).toEqual([]);
	expect(check(NOTE)).toEqual([]);
	expect(check(relationship)).toMatchObject([{ code: "incompatible-values" }]);
});

it("checks selection through index-of on either side even when the other branch is a choice", () => {
	const check = selectionCondition(
		selectionDoc(
			f({
				kind: "hidden",
				id: "token",
				calculate:
					"if(#form/note = 'x', #form/choice, index-of('red blue', 'red'))",
			}),
			f({
				kind: "hidden",
				id: "positions",
				calculate:
					"if(#form/note = 'x', #form/codes, index-of('red blue', 'red'))",
			}),
			f({
				kind: "hidden",
				id: "position_text",
				answerType: "single_select",
				calculate: "string(index-of('red blue', 'red'))",
			}),
		),
	);
	expect(check("selected-any(#form/codes, #form/position_text)")).toEqual([]);
	for (const source of [
		"selected-any(#form/positions, '1')",
		withFallback("#form/token"),
	])
		expect(check(source), source).toMatchObject([
			{ code: "incompatible-values" },
		]);
});

it("checks selection through a Time answer that gives a date as text", () => {
	const start = testUuid("time-answer");
	const check = (calculate: string) => {
		const built = selectionDoc(
			f({
				uuid: start,
				kind: "hidden",
				id: "start",
				answerType: "time",
				calculate,
			}),
		);
		const doc = editDoc(built, (doc) => {
			doc.forms[FORM].caseOperations?.splice(-1, 0, {
				...saveAmount,
				writes: [{ property: "start", value: read(start) }],
			});
		});
		return selectionCondition(doc)(generatedChoice("start"));
	};
	expect(check("today()")).toEqual([]);
	expect(check("number(#form/note)")).toMatchObject([
		{ code: "incompatible-values" },
	]);
});

it("distinguishes a generated Save to Case link lookup from a raw target ID", () => {
	const link = (raw: boolean) =>
		afterSave({
			...numericSave,
			links: [
				{
					identifier: "parent",
					targetType: "referral",
					relationship: "child",
					target: { kind: "expression", expr: total },
					...(raw && { keepTargetId: true as const }),
				},
			],
		});
	const source = withFallback(
		"case-change-link('save_amount', 'parent', 'absolute')",
	);
	expect(link(false)(source)).toEqual([]);
	expect(link(true)(source)).toMatchObject([{ code: "incompatible-values" }]);
});

it("checks the generated Save to Case rename and owner calculations independently", () => {
	const update = (raw: "name" | "owner") =>
		afterSave({
			...numericSave,
			rename: total,
			owner: total,
			placement: {
				kind: "save-to-case",
				path: ["save_amount"],
				...(raw === "name"
					? { rawRename: true as const, noRenameGuard: true as const }
					: { nativeOwnerUpdate: { position: 1, raw: true as const } }),
			},
		});
	const rawName = update("name");
	const rawOwner = update("owner");
	const name = generatedChoice("case_name");
	const owner = generatedChoice("owner_id");
	expect(rawName(name)).toMatchObject([{ code: "incompatible-values" }]);
	expect(rawName(owner)).toEqual([]);
	expect(rawOwner(name)).toEqual([]);
	expect(rawOwner(owner)).toMatchObject([{ code: "incompatible-values" }]);
});

it("checks the generated Save to Case name and owner on a create", () => {
	const create = (raw: "name" | "owner") =>
		afterSave({
			...numericSave,
			action: "create",
			target: { kind: "new" },
			name: total,
			owner: total,
			placement: {
				kind: "save-to-case",
				path: ["save_amount"],
				createScalars: raw === "name" ? { rawName: true } : { rawOwner: true },
			},
		});
	const rawName = create("name");
	const rawOwner = create("owner");
	const name = withFallback("case-change-name('save_amount', 'absolute')");
	const owner = withFallback("case-change-owner('save_amount', 'absolute')");
	expect(rawName(name)).toMatchObject([{ code: "incompatible-values" }]);
	expect(rawName(owner)).toEqual([]);
	expect(rawOwner(name)).toEqual([]);
	expect(rawOwner(owner)).toMatchObject([{ code: "incompatible-values" }]);
});

it.each([
	["age", "placed"],
	["age", "unplaced"],
	["age", "with child"],
	["name", "placed"],
] as const)(
	"checks both selection operands against the Basic update's %s answer (%s)",
	(question, mode) => {
		const answer = read(U(question));
		const numeric = question === "age";
		const child = mode === "with child";
		const { doc: base, formUuid } = placementFixture("followup", {
			operations: (type) => [
				placementOwn({
					...(mode !== "unplaced" && {
						placement: { kind: "basic" as const, slot: "own" as const },
					}),
					name: answer,
					owner: answer,
					writes: ["external_id", "location_id"].map((property) => ({
						property,
						value: answer,
					})),
				}),
				...(child
					? [
							childCreate("child", type, {
								writes: [{ property: "hq_user_id", value: answer }],
							}),
						]
					: []),
				{
					uuid: OPERATION,
					action: "create",
					id: "make_household",
					caseType: "household",
					target: { kind: "new" },
					name: term(literal("Household")),
				},
			],
		});
		const doc = editDoc(base, (draft) => {
			if (!child) return;
			// HQ also copies this ordinary property into the child's external
			// ID. Only the child update should read a trimmed copy of age.
			const kid = draft.caseTypes?.find((type) => type.name === "kid");
			if (!kid) throw new Error("Missing kid case type.");
			kid.properties.push({
				name: "hq_user_id",
				label: proseText("User ID"),
				data_type: "int",
			});
		});
		if (child) expectAdmittedDoc(doc);
		const plan = planFormCaseWire(doc, formUuid);
		if (plan.kind !== "basic") throw new Error("Expected a Basic update.");
		if (child)
			expect(
				plan.actions.subcases[0]?.case_properties.hq_user_id?.question_path,
			).toBe("/data/nova_trimmed_age");
		const context = slotContext(doc, { ...CONDITION_SLOT, uuid: formUuid });
		if (!context) throw new Error("Missing Save to Case condition.");
		const check = selectionCondition(doc, formUuid);
		for (const name of [
			"case_name",
			"owner_id",
			"external_id",
			"location_id",
		]) {
			const key = name === "case_name" ? "name" : name;
			expect(plan.actions.update_case.update[key]?.question_path).toBe(
				numeric || name === "owner_id"
					? `/data/${question}`
					: "/data/nova_trimmed_name",
			);
			const first = checkExpression(
				{
					kind: "multi-select-contains",
					property: term({
						kind: "form-node",
						spelling: "absolute",
						node: {
							kind: "form-case-effect",
							operation: OWN,
							facet: { role: "property", name },
						},
					}),
					quantifier: "any",
					values: [literal("7")],
				},
				context,
			).errors;
			const second = check(
				`selected-any(#form/tags, if(#form/name = 'x', #form/status, case-change-property('patient', '${name}', 'absolute')))`,
			);
			if (numeric) {
				expect(first, name).toMatchObject([
					{ code: "incompatible-values", path: ["property"] },
				]);
				expect(second, name).toMatchObject([
					{ code: "incompatible-values", path: ["values", 0, "if", "else"] },
				]);
			} else {
				expect(first, name).toEqual([]);
				expect(second, name).toEqual([]);
			}
		}
	},
);

it.each([
	["registration", "basic"],
	["registration", "advanced"],
	["registration", "save-to-case"],
	["followup", "basic"],
] as const)("checks a %s calendar day name at its %s source", (type, mode) => {
	const day = dateCoerce(read(U("seen")));
	const { doc, formUuid, moduleUuid } = placementFixture(type, {
		extraRoot: [f({ kind: "datetime", id: "seen" })],
		operations: () => [
			placementOwn({
				name: formatDate(day, "%Y-%m-%d"),
				...(type === "followup" && {
					writes: [{ property: "external_id", value: day }],
				}),
				placement:
					mode === "basic"
						? {
								kind: "basic",
								slot: "own",
								...(type === "followup" && {
									externalIdCalendarDayField: U("seen"),
								}),
							}
						: mode === "advanced"
							? { kind: "advanced", tag: "patient" }
							: { kind: "save-to-case", path: ["changes", "patient"] },
			}),
			{
				uuid: OPERATION,
				action: "create",
				id: "make_household",
				caseType: "household",
				target: { kind: "new" },
				name: term(literal("Household")),
			},
		],
	});
	const held = editDoc(doc, (doc) => {
		if (mode === "advanced") doc.modules[moduleUuid].heldKind = "advanced";
	});
	const candidate = expectAdmittedDoc(held);
	const plan = planFormCaseWire(candidate, formUuid);
	const check = selectionCondition(candidate, formUuid);
	const codes = (value: string) =>
		check(
			`selected-any(#form/tags, if(#form/name = 'x', #form/status, ${value}))`,
		);
	const refused = [
		{ code: "incompatible-values", path: ["values", 0, "if", "else"] },
	];
	if (type === "followup") {
		if (plan.kind !== "basic") throw new Error("Expected a Basic update.");
		for (const [key, name] of [
			["name", "case_name"],
			["external_id", "external_id"],
		]) {
			expect(plan.actions.update_case.update[key]?.question_path).toBe(
				"/data/seen",
			);
			expect(
				codes(`case-change-property('patient', '${name}', 'absolute')`),
			).toMatchObject(refused);
		}
		return;
	}
	const name = codes("case-change-name('patient', 'absolute')");
	if (mode === "save-to-case") {
		expect(name).toEqual([]);
		return;
	}
	const open =
		plan.kind === "advanced"
			? plan.actions.open_cases[0]
			: plan.actions.open_case;
	expect(open?.name_update.question_path).toBe("/data/seen");
	expect(name).toMatchObject(refused);
});

it("accepts a formatted generated Save to Case datetime and refuses a raw date", () => {
	const instant = testUuid("observed-at");
	const day = testUuid("day");
	const built = selectionDoc(
		f({ uuid: instant, kind: "datetime", id: "observed_at" }),
		f({ uuid: day, kind: "date", id: "day" }),
	);
	const doc = editDoc(built, (doc) => {
		doc.forms[FORM].caseOperations?.splice(-1, 0, {
			...saveAmount,
			writes: [
				{ property: "observed_at", value: read(instant) },
				{ property: "day", value: read(day) },
			],
		});
	});
	const check = selectionCondition(doc);
	expect(check(generatedChoice("observed_at"))).toEqual([]);
	expect(check(generatedChoice("day"))).toMatchObject([
		{ code: "incompatible-values" },
	]);
});

function selectionDocWithParent(...fields: FieldSpec[]): BlueprintDoc {
	return editDoc(selectionDoc(...fields), (doc) => {
		doc.caseTypes = [
			{ ...SITE, parent_type: "district" },
			{ ...SITE, name: "district" },
			{ name: "referral", properties: [] },
		];
	});
}

const copied = testUuid("copied-total");
/** The parent-site app with a numeric save before the referral, and what
 *  `edit` writes to it besides: `own` and `operations` are the form's own
 *  case change and case changes in the document `edit` writes to. */
function ownerFixture(
	edit: (
		doc: BlueprintDocShape,
		own: CaseOperation,
		operations: CaseOperation[],
	) => void = () => {},
) {
	const doc = editDoc(
		selectionDocWithParent(
			f({ uuid: copied, kind: "hidden", id: "copied_total", calculate: total }),
		),
		(doc) => {
			const operations = doc.forms[FORM].caseOperations;
			const own = operations?.find((operation) => operation.action === "own");
			if (!operations || !own) throw new Error("Missing own case.");
			operations.splice(-1, 0, numericSave);
			edit(doc, own, operations);
		},
	);
	const own = doc.forms[FORM].caseOperations?.find(
		(operation) => operation.action === "own",
	);
	if (!own) throw new Error("Missing own case.");
	return { doc, own };
}
const ownerChoice = (id: string) =>
	withFallback(`case-change-property('${id}', 'owner_id', 'absolute')`);
const renameChoice = (id: string) =>
	withFallback(`case-change-property('${id}', 'case_name', 'absolute')`);

it("checks a Hidden Value saved as the owner in Case Management and Save to Case", () => {
	const check = (
		mode: "basic" | "shared" | "save-to-case" | "new" | "advanced",
	) => {
		const { doc } = ownerFixture((doc, own) => {
			own.id = "save_site";
			own.owner = read(copied);
			if (mode === "basic") {
				own.placement = { kind: "basic", slot: "own" };
				own.writes = [
					{
						property: "owner_id",
						via: [{ identifier: "parent" }],
						value: read(copied),
					},
					{
						property: "case_name",
						via: [{ identifier: "parent" }],
						value: read(copied),
					},
				];
			} else if (mode === "shared") {
				const config = doc.modules[MODULE].caseListConfig;
				if (!config) throw new Error("Missing case list.");
				config.selection = { kind: "multiple", maximum: 3 };
			} else if (mode === "advanced") {
				doc.modules[MODULE].heldKind = "advanced";
				own.placement = { kind: "advanced", tag: "site" };
			} else if (mode === "save-to-case") {
				own.placement = {
					kind: "save-to-case",
					path: ["updates", "save_site"],
				};
			}
		});
		return selectionCondition(doc);
	};
	const owner = ownerChoice("save_site");
	const parent = (property: string) =>
		withFallback(
			`case-change-property('save_site', '${property}', 'absolute', 'parent')`,
		);
	const basic = check("basic");
	const incompatible = [{ code: "incompatible-values" }];
	expect(check("save-to-case")(owner)).toEqual([]);
	expect(basic(owner)).toMatchObject(incompatible);
	expect(basic(parent("owner_id"))).toMatchObject(incompatible);
	expect(basic(parent("case_name"))).toEqual([]);
	expect(check("new")(owner)).toMatchObject(incompatible);
	expect(check("advanced")(owner)).toMatchObject(incompatible);
	expect(check("shared")(owner)).toMatchObject(incompatible);
});

it("reads the first worker update's name and owner in Case Management and the next in Save to Case", () => {
	const worker = (id: string): CaseOperation => ({
		uuid: testUuid(id),
		id,
		action: "update",
		caseType: "commcare-user",
		target: { kind: "worker-record" },
		owner: read(copied),
		rename: read(copied),
	});
	const first = worker("first_worker");
	const second = worker("second_worker");
	const { doc } = ownerFixture((_doc, _own, operations) => {
		operations.splice(-1, 0, first, second);
	});
	const { placements } = planPlacements(doc, FORM);
	expect(placements.get(numericSave.uuid)?.placement.kind).toBe("save-to-case");
	expect(placements.get(first.uuid)?.placement).toEqual({
		kind: "basic",
		slot: "usercase",
	});
	expect(placements.get(second.uuid)?.placement.kind).toBe("save-to-case");
	const plan = planFormCaseWire(doc, FORM);
	if (plan.kind !== "basic") throw new Error("Expected a Basic worker update.");
	expect(plan.actions.usercase_update.update.name?.question_path).toBe(
		"/data/copied_total",
	);
	const check = selectionCondition(doc);
	for (const choice of [ownerChoice, renameChoice]) {
		expect(check(choice(first.id))).toMatchObject([
			{ code: "incompatible-values", path: ["values", 0, "if", "else"] },
		]);
		expect(check(choice(second.id))).toEqual([]);
	}

	// Both actions name the same answer. The own update generates a
	// trimmed sibling that the worker update then reads as text.
	const trimmed = ownerFixture((_doc, own, operations) => {
		own.name = read(copied);
		operations.splice(-1, 0, first);
	});
	const shared = planFormCaseWire(trimmed.doc, FORM);
	if (shared.kind !== "basic") throw new Error("Expected a Basic update.");
	expect(shared.actions.usercase_update.update.name?.question_path).toBe(
		"/data/nova_trimmed_copied_total",
	);
	expect(selectionCondition(trimmed.doc)(renameChoice(first.id))).toEqual([]);
});

it.each(["basic", "advanced"] as const)(
	"checks the answer a %s worker update reads for fixed text columns",
	(kind) => {
		const properties = ["location_id", "external_id", "hq_user_id"];
		const worker = (id: string): CaseOperation => ({
			uuid: testUuid(id),
			id,
			action: "update",
			caseType: "commcare-user",
			target: { kind: "worker-record" },
			writes: properties.map((property) => ({ property, value: read(copied) })),
		});
		for (const trimmed of [false, true]) {
			const { doc } = ownerFixture((doc, own, operations) => {
				if (kind === "advanced") doc.modules[MODULE].heldKind = "advanced";
				if (trimmed) own.name = read(copied);
				operations.splice(
					-1,
					0,
					worker("first_worker"),
					worker("second_worker"),
				);
			});
			const plan = planFormCaseWire(doc, FORM);
			expect(plan.kind).toBe(kind);
			const update =
				plan.kind === "basic"
					? plan.actions.usercase_update.update
					: plan.actions.load_update_cases.find(
							(load) => load.auto_select?.mode === "usercase",
						)?.case_properties;
			const check = selectionCondition(doc);
			for (const property of properties) {
				expect(update?.[property]?.question_path).toBe(
					trimmed ? "/data/nova_trimmed_copied_total" : "/data/copied_total",
				);
				const choice = (id: string) =>
					check(
						withFallback(
							`case-change-property('${id}', '${property}', 'absolute')`,
						),
					);
				const errors = choice("first_worker");
				if (trimmed) expect(errors).toEqual([]);
				else
					expect(errors).toMatchObject([
						{ code: "incompatible-values", path: ["values", 0, "if", "else"] },
					]);
				// The second worker update trims its own Save to Case value.
				expect(choice("second_worker")).toEqual([]);
			}
		}
	},
);

it("reads a shared Advanced load's name and owner apart from a conditional update", () => {
	const update: CaseOperation = {
		...saveAmount,
		uuid: testUuid("save-owner"),
		id: "save_owner",
		owner: read(copied),
		rename: read(copied),
	};
	const conditional: CaseOperation = {
		...update,
		uuid: testUuid("conditional-owner"),
		id: "conditional_owner",
		ownerCondition: eq(read(NOTE), literal("yes")),
	};
	const { doc, own } = ownerFixture((doc, _own, operations) => {
		doc.modules[MODULE].heldKind = "advanced";
		operations.splice(-1, 0, update, conditional);
	});
	const { placements } = planPlacements(doc, FORM);
	expect(placements.get(numericSave.uuid)?.placement.kind).toBe("save-to-case");
	expect(placements.get(own.uuid)?.placement.kind).toBe("advanced");
	expect(placements.get(update.uuid)).toMatchObject({
		placement: { kind: "advanced" },
		sharesWith: own.uuid,
	});
	expect(placements.get(conditional.uuid)?.placement.kind).toBe("save-to-case");
	const check = selectionCondition(doc);
	for (const choice of [ownerChoice, renameChoice]) {
		expect(check(choice(own.id))).toMatchObject([
			{ code: "incompatible-values" },
		]);
		expect(check(choice(conditional.id))).toEqual([]);
	}
});

it("reads a formatted generated Save to Case datetime on a parent and preserves the raw day", () => {
	const instant = testUuid("visit-instant");
	const day = testUuid("visit-day");
	const built = selectionDocWithParent(
		f({ uuid: instant, kind: "datetime", id: "visit_time" }),
		f({ uuid: day, kind: "date", id: "visit_day" }),
	);
	const doc = editDoc(built, (doc) => {
		doc.forms[FORM].caseOperations?.splice(-1, 0, {
			action: "own",
			uuid: testUuid("visit-own"),
			id: "update_district",
			writes: [
				{
					property: "observed_at",
					via: [{ identifier: "parent" }],
					value: read(instant),
				},
				{ property: "day", via: [{ identifier: "parent" }], value: read(day) },
			],
		});
	});
	const check = selectionCondition(doc);
	const saved = (property: string) =>
		check(
			withFallback(
				`case-change-property('update_district', '${property}', 'absolute', 'parent')`,
			),
		);
	expect(saved("observed_at")).toEqual([]);
	expect(saved("day")).toMatchObject([{ code: "incompatible-values" }]);
});

// Cycle detection runs separately. Type inference must still terminate.
function calculationType(doc: BlueprintDoc, slot: ExpressionSlotRef) {
	const context = slotContext(doc, slot, new Map());
	const value = expressionSlotValue(doc, slot);
	if (!context || !value) throw new Error("Missing calculation.");
	return checkExpression(value, context).type;
}

it("finishes typing a generated Save to Case write that tests its own selection", () => {
	const value = concat(
		term(literal("x")),
		ifExpr(
			{
				kind: "multi-select-contains",
				property: total,
				values: [literal("1")],
				quantifier: "any",
			},
			term(literal("a")),
			term(literal("b")),
		),
	);
	const doc = editDoc(selectionDoc(), (doc) => {
		doc.forms[FORM].caseOperations?.splice(-1, 0, {
			...saveAmount,
			writes: [{ property: "total", value }],
		});
	});
	expect(
		calculationType(doc, {
			entity: "form",
			uuid: FORM,
			slot: "case_operation_write_value",
			member: { operationUuid: saveAmount.uuid, property: "total" },
		}),
	).toMatchObject({ data: "text", held: "string" });
});

it("finishes checking a Hidden Value that tests its own selection", () => {
	const uuid = testUuid("self-selection");
	const doc = selectionDoc(
		f({
			kind: "hidden",
			uuid,
			id: "x",
			calculate: "concat('', selected(#form/x, 'red'))",
		}),
	);
	expect(
		calculationType(doc, { entity: "field", uuid, slot: "calculate" }),
	).toMatchObject({ data: "text", held: "string" });
});

it("reads a guarded generated Save to Case external ID as text and a raw number as numeric", () => {
	const check = (nativeScalar?: "raw" | "trimmed") => {
		const doc = editDoc(selectionDoc(), (doc) => {
			doc.forms[FORM].caseOperations?.splice(-1, 0, {
				uuid: testUuid("save-id"),
				id: "save_id",
				action: "update",
				caseType: "site",
				target: { kind: "session" },
				writes: [
					{
						property: "external_id",
						value: { kind: "call", fn: "number", args: [read(NOTE)] },
						...(nativeScalar && { nativeScalar }),
					},
				],
			});
		});
		return selectionCondition(doc)(
			"selected-any(#form/codes, if(#form/note = 'yes', #form/choice, case-change-property('save_id', 'external_id', 'absolute')))",
		);
	};
	expect(check()).toEqual([]);
	expect(check("trimmed")).toEqual([]);
	expect(check("raw")).toMatchObject([{ code: "incompatible-values" }]);
});

it("compares a whole multi-select answer by its quoted codes even through branches", () => {
	const check = selectionCondition();
	const comparisons = (code: string) => [
		`#form/codes = literal(${code}, 'multi_select')`,
		`literal(${code}, 'text') != #form/codes`,
		`in(#form/codes, '0', literal(${code}, 'text'))`,
		`switch(#form/codes, literal(${code}, 'multi_select'), 'yes', 'no') = 'yes'`,
		`#form/codes != if(#form/note = 'x', '0', literal(${code}, 'text'))`,
		`if(#form/note = 'x', '0', #form/codes) = literal(${code}, 'text')`,
		`in(if(#form/note = 'x', #form/codes, literal(${code}, 'text')), '1', '0')`,
		`switch(coalesce(#form/codes, literal(${code}, 'text')), '1', 'yes', 'no') = 'yes'`,
	];
	for (const source of comparisons("'01'"))
		expect(check(source), source).toEqual([]);
	for (const source of comparisons("1"))
		expect(check(source), source).toMatchObject([
			{ code: "incompatible-values" },
		]);
	expect(check("#form/note = 1")).toEqual([]);
	expect(check("1 != #form/choice")).toEqual([]);
	expect(check("1 = if(#form/note = 'x', '0', #form/codes)")).toEqual([]);
	expect(check("in(if(#form/note = 'x', '0', #form/codes), 1)")).toEqual([]);
});

it("keeps server Search comparisons on the indexed value", () => {
	const tags = prop("site", "tags");
	const number = qualifiedLiteral(1, "multi_select");
	expect(findings(SEARCH_SLOT, eq(tags, number))).toEqual([]);
	expect(findings(SEARCH_SLOT, isIn(tags, number))).toEqual([]);
});

describe("the comparisons CommCare coerces", () => {
	const repairs = term(prop("site", "repairs"));
	const cutWater = term(prop("site", "cut_water"));

	it("admits a whole number against the text of one, as CommCare writes it", () => {
		expect(
			findings(COLUMN_SLOT, ifExpr(eq(repairs, literal("1")), PLAIN, PLAIN)),
		).toEqual([]);
		expect(
			findings(COLUMN_SLOT, ifExpr(neq(literal("-12"), repairs), PLAIN, PLAIN)),
		).toEqual([]);
		expect(
			findings(
				CONDITION_SLOT,
				isIn(prop("site", "repairs"), literal("0"), literal("1")),
			),
		).toEqual([]);
	});

	it.each(["01", "1.0", "+1", " 1", "-0", "2147483648", "one", ""])(
		"refuses a whole number against '%s', which a property's text never equals",
		(text) => {
			expect(
				findings(COLUMN_SLOT, ifExpr(eq(repairs, literal(text)), PLAIN, PLAIN)),
			).toEqual(["incompatible-values"]);
		},
	);

	it("refuses a decimal against the text of a whole number", () => {
		expect(
			findings(
				COLUMN_SLOT,
				ifExpr(eq(term(prop("site", "weight")), literal("1")), PLAIN, PLAIN),
			),
		).toEqual(["incompatible-values"]);
	});

	it("admits a choice or text against a number literal", () => {
		expect(
			findings(COLUMN_SLOT, ifExpr(eq(cutWater, literal(1)), PLAIN, PLAIN)),
		).toEqual([]);
		expect(
			findings(
				COLUMN_SLOT,
				ifExpr(neq(literal(1.5), term(prop("site", "note"))), PLAIN, PLAIN),
			),
		).toEqual([]);
		expect(
			findings(
				CONDITION_SLOT,
				isIn(prop("site", "cut_water"), literal(1), literal(0)),
			),
		).toEqual([]);
	});

	it("refuses a list of choices, and a computed number, against the other side", () => {
		expect(
			findings(
				COLUMN_SLOT,
				ifExpr(eq(term(prop("site", "tags")), literal(1)), PLAIN, PLAIN),
			),
		).toEqual(["incompatible-values"]);
		expect(
			findings(
				COLUMN_SLOT,
				ifExpr(eq(cutWater, term(prop("site", "repairs"))), PLAIN, PLAIN),
			),
		).toEqual(["incompatible-values"]);
	});

	it("keeps refusing an ordering", () => {
		expect(
			findings(COLUMN_SLOT, ifExpr(gt(cutWater, literal(0)), PLAIN, PLAIN)),
		).toEqual(["ordered-values"]);
	});

	it("lets HQ Search compare the saved keyword across property declarations", () => {
		expect(findings(SEARCH_SLOT, eq(cutWater, literal(1)))).toEqual([]);
		expect(findings(SEARCH_SLOT, eq(repairs, literal("1")))).toEqual([]);
	});

	it("leaves a concat of the two untouched, since it compares nothing", () => {
		expect(findings(COLUMN_SLOT, concat(cutWater, term(literal(1))))).toEqual(
			[],
		);
	});
});
