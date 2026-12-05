import { expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { serializeXmlValue } from "@/lib/commcare/serializeXml";
import { literal, term } from "@/lib/domain/expression";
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
			deviceNumeric: true,
			left: { kind: "term", term: { kind: "field", uuid: code.uuid } },
			right: term(literal(literalText)),
		};
		expect(result.calculate).toMatchObject({ kind: "if", cond: comparison });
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
	expect(hidden).toMatchObject({
		calculate: {
			cond: {
				deviceNumeric: true,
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
