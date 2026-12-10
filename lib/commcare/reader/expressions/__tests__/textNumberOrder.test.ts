import { expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { serializeXmlValue } from "@/lib/commcare/serializeXml";
import type { BlueprintDoc } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import { coreNumericOrdering } from "@/lib/domain/expression/typeChecker";
import type { Expression } from "@/lib/domain/expression/types";
import { evaluateAsync } from "@/lib/preview/xpath/asyncEvaluator";
import { evaluate } from "@/lib/preview/xpath/evaluator";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../caseManagement/__tests__/heldReading";

function calculationFixture() {
	const doc = buildDoc({
		modules: [
			{
				name: "Checks",
				forms: [
					{
						name: "Survey",
						type: "survey",
						fields: [
							f({
								kind: "text",
								id: "code",
								label: { parts: [{ kind: "text", text: "Code" }] },
							}),
							f({
								kind: "text",
								id: "code_again",
								label: { parts: [{ kind: "text", text: "Code again" }] },
							}),
							f({
								kind: "hidden",
								id: "result",
								calculate: term(literal(424242)),
							}),
						],
					},
				],
			},
		],
	});
	return doc;
}

function calculationBody(calculate: string) {
	return exportedBody(calculationFixture(), {
		xml: (xml) =>
			xml.replace(
				'calculate="424242"',
				() => `calculate="${serializeXmlValue(calculate, true)}"`,
			),
	});
}

/** Whether the `if` condition the hidden value `result` calculates is Core's
 *  own numeric ordering there (`typeChecker.ts::coreNumericOrdering`). */
function coreOrdering(doc: BlueprintDoc): boolean {
	const result = Object.values(doc.fields).find(({ id }) => id === "result");
	if (result?.kind !== "hidden" || result.calculate?.kind !== "if")
		throw Error("Expected the hidden value's if()");
	const ctx = slotContext(
		doc,
		{ entity: "field", uuid: result.uuid, slot: "calculate" },
		new Map(),
	);
	if (ctx === undefined) throw Error("Expected the hidden value's slot");
	return coreNumericOrdering(result.calculate.cond as Expression, ctx);
}

function context(value: string) {
	return {
		getValue: (path: string) => (path === "/data/code" ? value : undefined),
		resolveInstance: () => ({ kind: "unsupported" as const }),
		contextPath: "/data/result",
		position: 1,
	};
}

it.each([
	["m", ["late", "late", "late", "late", "late"]],
	["20", ["late", "early", "late", "early", "early"]],
	["1970-01-02", ["late", "late", "late", "early", "late"]],
])(
	"keeps Core's direct numeric ordering against %s",
	async (literalText, expected) => {
		const implicit = `if(/data/code < '${literalText}', 'early', 'late')`;
		const answer = readHqApp(await inputFor(calculationBody(implicit)), {
			claims: "full",
		});
		if (answer.kind !== "read") throw Error(JSON.stringify(answer.findings));
		const fields = Object.values(answer.draft.doc.fields);
		const code = fields.find(({ id }) => id === "code");
		const result = fields.find(({ id }) => id === "result");
		if (code === undefined || result?.kind !== "hidden")
			throw Error("Expected the typed code and hidden value");
		const comparison = {
			kind: "lt",
			left: { kind: "term", term: { kind: "field", uuid: code.uuid } },
			right: term(literal(literalText)),
		};
		expect(result.calculate).toMatchObject({ kind: "if", cond: comparison });
		// A text answer's ordering is Core's by its types; the reading stores
		// nothing of its own for it.
		expect(coreOrdering(answer.draft.doc)).toBe(true);
		expect(JSON.stringify(result.calculate)).not.toContain("heldCoreOrdering");
		const republished = exportedBody(answer.draft.doc);
		const attachments = republished._attachments as Record<string, string>;
		expect(Object.values(attachments)[0]).toContain(
			serializeXmlValue(implicit, true),
		);
		const reread = readHqApp(await inputFor(republished), { claims: "full" });
		if (reread.kind !== "read") throw Error(JSON.stringify(reread.findings));
		const rereadFields = Object.values(reread.draft.doc.fields);
		const rereadCode = rereadFields.find(({ id }) => id === "code");
		expect(rereadCode?.uuid).toBeDefined();
		expect(rereadFields.find(({ id }) => id === "result")).toMatchObject({
			calculate: {
				kind: "if",
				cond: {
					...comparison,
					left: {
						kind: "term",
						term: { kind: "field", uuid: rereadCode?.uuid },
					},
				},
			},
		});
		expect(coreOrdering(reread.draft.doc)).toBe(true);
		for (const [index, value] of [
			"",
			" 2 ",
			"23",
			"1970-01-01",
			"1970-01-03",
		].entries()) {
			expect(evaluate(implicit, context(value))).toBe(expected[index]);
			expect(await evaluateAsync(implicit, context(value))).toBe(
				expected[index],
			);
		}
	},
);

it("keeps all three concatenated parts without changing Core's operator", async () => {
	const implicit =
		"if(concat(/data/code, '-', /data/code) < 'm', 'early', 'late')";
	const result = readHqApp(await inputFor(calculationBody(implicit)), {
		claims: "full",
	});
	if (result.kind !== "read") throw Error(JSON.stringify(result.findings));
	const hidden = Object.values(result.draft.doc.fields).find(
		({ id }) => id === "result",
	);
	expect(coreOrdering(result.draft.doc)).toBe(true);
	expect(hidden).toMatchObject({
		calculate: {
			cond: {
				left: {
					kind: "concat",
					parts: [
						{ kind: "term", term: { kind: "field" } },
						term(literal("-")),
						{ kind: "term", term: { kind: "field" } },
					],
				},
			},
		},
	});
});

// The assembled orderings `proof/matrix/variants.json` reads from CommCare
// HQ's own form builder (`hq-expressions/*-assembled-*`,
// `*-literal-prefix-*`): the reading keeps Core's ordering, which its tree
// states through its operands' types alone, and Nova prints it back bare.
it.each([
	"concat(/data/code, 'x') < 'm'",
	"concat(/data/code, /data/code_again) < 'm'",
	"concat(/data/code, '-', /data/code_again) < 'm'",
	"concat('prefix', /data/code) < 'm'",
	"concat('prefix', /data/code) > 'm'",
])("keeps Core's ordering of %s and prints it bare", async (comparison) => {
	const implicit = `if(${comparison}, 'early', 'late')`;
	const result = readHqApp(await inputFor(calculationBody(implicit)), {
		claims: "full",
	});
	if (result.kind !== "read") throw Error(JSON.stringify(result.findings));
	const hidden = Object.values(result.draft.doc.fields).find(
		({ id }) => id === "result",
	);
	expect(hidden).toMatchObject({
		calculate: {
			kind: "if",
			cond: {
				kind: comparison.includes(">") ? "gt" : "lt",
				left: { kind: "concat" },
				right: term(literal("m")),
			},
		},
	});
	expect(coreOrdering(result.draft.doc)).toBe(true);
	expect(JSON.stringify(hidden)).not.toContain("heldCoreOrdering");
	const attachments = exportedBody(result.draft.doc)._attachments as Record<
		string,
		string
	>;
	expect(Object.values(attachments)[0]).toContain(
		serializeXmlValue(implicit, true),
	);
});

it.each([
	["concat('1', /data/code) < '12'", ["early", "late", "late", "late"]],
	["concat('1', /data/code) <= '12'", ["early", "early", "late", "late"]],
	["'12' > concat('1', /data/code)", ["early", "late", "late", "late"]],
	["'12' >= concat('1', /data/code)", ["early", "early", "late", "late"]],
	["concat('prefix', /data/code) > 'm'", ["late", "late", "late", "late"]],
])("retains %s in nested form logic", async (comparison, expected) => {
	const implicit = `if(/data/code = '', 'blank', if(${comparison}, 'early', 'late'))`;
	const result = readHqApp(await inputFor(calculationBody(implicit)), {
		claims: "full",
	});
	if (result.kind !== "read") throw Error(JSON.stringify(result.findings));
	const attachments = exportedBody(result.draft.doc)._attachments as Record<
		string,
		string
	>;
	expect(Object.values(attachments)[0]).toContain(
		serializeXmlValue(implicit, true),
	);
	for (const [index, value] of ["1", "2", "3", "a"].entries()) {
		expect(evaluate(implicit, context(value))).toBe(expected[index]);
		expect(await evaluateAsync(implicit, context(value))).toBe(expected[index]);
	}
});

it("reports the native time-of-day ordering limitation", async () => {
	const read = readHqApp(
		await inputFor(
			calculationBody("if(/data/code < '15:00', 'early', 'late')"),
		),
		{
			claims: "full",
		},
	);
	if (read.kind !== "account")
		throw Error("Expected the time ordering finding");
	expect(read.findings.map(({ code }) => code)).toEqual([
		"expressions-and-data/or-with-a-time-on-either-side-a-time-answer-property-or-string",
	]);
});
