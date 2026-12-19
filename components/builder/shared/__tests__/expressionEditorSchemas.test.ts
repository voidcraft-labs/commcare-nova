import { describe, expect, it } from "vitest";
import { expressionEditorFixture } from "@/__tests__/helpers/expressionEditorFixture";
import { caseChoiceDoc, choiceUuid } from "@/lib/__tests__/caseChoiceFixture";
import { lookupColumnIdSchema, lookupTableIdSchema } from "@/lib/domain";
import {
	arith,
	checkExpression,
	coalesce,
	type ExpressionOfKind,
	literal,
	literalType,
	lt,
	matchAll,
	prop,
	type ScalarType,
	term,
} from "@/lib/domain/expression";
import { pushRowScope, slotContext } from "@/lib/domain/expression/context";
import { proseText } from "@/lib/domain/prose";
import { editorExpressionContext } from "../editorTypeContext";
import {
	type ExpressionEditContext,
	expressionCardSchemas,
	isAuthorableExpressionKind,
	isCardValue,
} from "../expressionEditorSchemas";
import { addArgument } from "../functionCallModel";
import { defaultExpressionForSlot } from "../primitives/ExpressionPicker";
import { locateRuleNode } from "../ruleNavigation";
import { buildTermDefault } from "../termEditorModel";

describe("expression contextual authorability", () => {
	it("offers the source row position only where a form choice filter reads its candidate", () => {
		const source = slotContext(
			caseChoiceDoc(),
			{
				entity: "field",
				uuid: choiceUuid("members"),
				slot: "lookup_options_source",
			},
			new Map(),
		);
		if (source === undefined || source.rows[0] === undefined)
			throw new Error("Expected the member choice filter.");
		const nested = pushRowScope(source, source.rows[0]);
		const position = expressionCardSchemas.call.defaultValue({
			...context,
			expressionContext: source,
		});
		expect(isCardValue(position)).toBe(true);
		// Every stored function is edited by the function card, offered where
		// its cell holds it.
		expect(isCardValue({ kind: "call", fn: "pi", args: [] })).toBe(true);
		expect(isAuthorableExpressionKind("call")).toBe(false);
		expect(
			isAuthorableExpressionKind("call", { expressionContext: source }),
		).toBe(true);
		expect(
			isAuthorableExpressionKind("call", { expressionContext: nested }),
		).toBe(false);
		const expression = lt(position, literal(3));
		expect(checkExpression(expression, source).errors).toEqual([]);
		expect(checkExpression(expression, nested).errors).not.toEqual([]);
	});

	it("requires a populated lookup catalog and refuses nested row lookups", () => {
		const table = {
			id: lookupTableIdSchema.parse("00000000-0000-7000-8000-000000000001"),
			name: "Clinics",
			columns: [
				{
					id: lookupColumnIdSchema.parse(
						"00000000-0000-7000-8000-000000000002",
					),
					label: "Code",
					wireName: "code",
					dataType: "text" as const,
				},
			],
		};
		expect(isAuthorableExpressionKind("table-lookup")).toBe(false);
		expect(
			isAuthorableExpressionKind("table-lookup", { lookupTables: [] }),
		).toBe(false);
		expect(
			isAuthorableExpressionKind("table-lookup", {
				lookupTables: [{ ...table, columns: [] }],
			}),
		).toBe(false);
		expect(
			isAuthorableExpressionKind("table-lookup", { lookupTables: [table] }),
		).toBe(true);
		expect(
			isAuthorableExpressionKind("table-lookup", {
				lookupTables: [table],
				tableScope: { tableId: table.id, columns: table.columns },
			}),
		).toBe(false);
	});
});

const context: ExpressionEditContext = expressionEditorFixture(
	"calculated-column",
	{
		caseTypes: [],
		currentCaseType: "",
		knownInputs: [],
	},
).context;
describe("actual slot defaults used by expression menus", () => {
	it("starts new arithmetic answers at zero without replacing existing text in a column", () => {
		const text = term(literal("02"));
		const number = term(literal(7));
		const zero = term(literal(0));
		const choices: ExpressionOfKind<"call"> = {
			kind: "call",
			fn: "cond",
			args: [matchAll(), text, number],
		};
		const column = arith("+", choices, number);
		const at = (...path: (string | number)[]) => {
			const location = locateRuleNode(column, path, {
				...context,
				rootFamily: "expression",
			});
			if (!location) throw new Error("Missing arithmetic operand");
			return location.constraint;
		};
		const next = addArgument(choices, at("left"));
		expect(next.args).toEqual([matchAll(), text, matchAll(), zero, number]);
		expect(
			checkExpression(arith("+", next, number), context.expressionContext)
				.errors,
		).toEqual([]);
		const answer = at("left", "call", "args", 1);
		expect(
			buildTermDefault("literal", { ...context, userProperties: [] }, answer),
		).toEqual(literal(0));
		expect(
			defaultExpressionForSlot(
				expressionCardSchemas.coalesce,
				context,
				answer,
				"value",
			),
		).toEqual(coalesce(zero, zero));
	});

	it.each(["if", "switch", "coalesce"] as const)(
		"seeds all %s result branches for an integer slot",
		(kind) => {
			const constraint = { accepts: new Set<ScalarType>(["int"]) };
			const next =
				kind === "if"
					? defaultExpressionForSlot(
							expressionCardSchemas.if,
							context,
							constraint,
							"value",
						)
					: kind === "switch"
						? defaultExpressionForSlot(
								expressionCardSchemas.switch,
								context,
								constraint,
								"value",
							)
						: defaultExpressionForSlot(
								expressionCardSchemas.coalesce,
								context,
								constraint,
								"value",
							);
			expect(
				checkExpression(next, editorExpressionContext(context)),
			).toMatchObject({ errors: [] });
			const branches =
				next.kind === "if"
					? [next.then, next.else]
					: next.kind === "switch"
						? [...next.cases.map((c) => c.then), next.fallback]
						: next.kind === "coalesce"
							? next.values
							: [];
			expect(branches.length).toBeGreaterThan(0);
			for (const branch of branches) {
				if (branch.kind !== "term" || branch.term.kind !== "literal")
					throw new Error("Expected a typed initial literal");
				expect(literalType(branch.term)).toBe("int");
			}
		},
	);
	it("adapts date addition to a datetime-only slot while retaining its interval", () => {
		const next = defaultExpressionForSlot(
			expressionCardSchemas["date-add"],
			context,
			{ accepts: new Set<ScalarType>(["datetime"]) },
			"value",
		);
		expect(next).toEqual({
			...expressionCardSchemas["date-add"].defaultValue(context),
			date: { kind: "now" },
		});
		expect(
			checkExpression(next, editorExpressionContext(context)),
		).toMatchObject({ errors: [] });
	});
	it("prefers a compatible case property for subjects and a typed literal for ordinary values", () => {
		const ctx: ExpressionEditContext = {
			...context,
			currentCaseType: "patient",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "age", label: proseText("Age"), data_type: "int" },
					],
				},
			],
		};
		const constraint = { accepts: new Set<ScalarType>(["int"]) };
		expect(
			defaultExpressionForSlot(
				expressionCardSchemas.term,
				ctx,
				constraint,
				"subject",
			),
		).toEqual(term(prop("patient", "age")));
		expect(
			defaultExpressionForSlot(
				expressionCardSchemas.term,
				ctx,
				constraint,
				"value",
			),
		).toEqual(term(literal(0)));
	});
});
