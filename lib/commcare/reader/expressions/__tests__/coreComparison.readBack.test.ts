/**
 * A form comparison CommCare Core answers by its own coercion, brought in from
 * CommCare HQ: read as Nova's comparison (Core's numeric ordering where Core
 * orders by `FunctionUtils.toNumeric`), printed back as the source wrote it,
 * read again to the same tree, and run in Preview to the value Core gives.
 * The values are `proof/core/form-comparisons.json`'s, which
 * `proof/core/test_evaluate.py::test_form_comparisons_are_cores_own` holds
 * Core to.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { serializeXmlValue } from "@/lib/commcare/serializeXml";
import { formExpressionEmission } from "@/lib/commcare/xform/formExpressions";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { BlueprintDoc } from "@/lib/domain";
import { type Expression, literal, term } from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import { coreNumericOrdering } from "@/lib/domain/expression/typeChecker";
import { buildEngineInput } from "@/lib/preview/engine/engineInput";
import { FormEngine } from "@/lib/preview/engine/formEngine";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../caseManagement/__tests__/heldReading";
import { sourceFormExpression } from "../../syntaxCompare";

interface Vectors {
	readonly answers: Readonly<
		Record<string, { readonly type: string; readonly value?: string }>
	>;
	readonly vectors: readonly {
		readonly source: string;
		readonly core: "true" | "false";
		readonly numericOrdering: boolean;
	}[];
	readonly refused: readonly { readonly source: string }[];
}

const VECTORS = JSON.parse(
	readFileSync("proof/core/form-comparisons.json", "utf8"),
) as Vectors;

const label = (text: string) => ({ parts: [{ kind: "text" as const, text }] });
const KIND = {
	date: "date",
	datetime: "datetime",
	time: "time",
	int: "int",
	text: "text",
} as const;

/** The placeholder each result's calculate is exported with, replaced by
 * the vector's source as an HQ author would write it. */
const placeholder = (index: number) => 4_242_000 + index;

function sourceDoc(results = VECTORS.vectors.length): BlueprintDoc {
	return buildDoc({
		modules: [
			{
				name: "Checks",
				forms: [
					{
						name: "Survey",
						type: "survey",
						fields: [
							...Object.entries(VECTORS.answers).map(([id, answer]) =>
								f({
									kind: KIND[answer.type as keyof typeof KIND],
									id,
									label: label(id),
								}),
							),
							...Array.from({ length: results }, (_, index) =>
								f({
									kind: "hidden",
									id: `result_${index}`,
									calculate: term(literal(placeholder(index))),
								}),
							),
						],
					},
				],
			},
		],
	});
}

function body(
	doc: BlueprintDoc,
	sources: readonly string[] = VECTORS.vectors.map(({ source }) => source),
) {
	return exportedBody(doc, {
		xml: (xml) =>
			sources.reduce(
				(written, source, index) =>
					written.replace(
						`calculate="${placeholder(index)}"`,
						() =>
							`calculate="${serializeXmlValue(`if(${source}, 'true', 'false')`, true)}"`,
					),
				xml,
			),
	});
}

async function read(source: Record<string, unknown>): Promise<BlueprintDoc> {
	const answer = readHqApp(await inputFor(source), { claims: "full" });
	if (answer.kind !== "read") throw Error(JSON.stringify(answer.findings));
	return answer.draft.doc;
}

/** Each result's calculate with field identities written as field ids, so
 * two readings compare by what they read. */
function calculations(doc: BlueprintDoc): readonly unknown[] {
	const ids = new Map(
		Object.values(doc.fields).map((field) => [field.uuid, field.id]),
	);
	return VECTORS.vectors.map((_, index) => {
		const result = Object.values(doc.fields).find(
			({ id }) => id === `result_${index}`,
		);
		if (result?.kind !== "hidden" || result.calculate === undefined)
			throw Error(`result_${index} holds no calculate.`);
		return JSON.parse(
			JSON.stringify(result.calculate, (key, value) =>
				key === "uuid" && typeof value === "string"
					? (ids.get(value as never) ?? value)
					: value,
			),
		);
	});
}

function condition(calculate: unknown): Expression {
	const tree = calculate as Expression;
	if (tree.kind !== "if") throw Error("The result is not the if() written.");
	return tree.cond;
}

describe("a form comparison Core answers by its own coercion", () => {
	it("reads each as Core's comparison, prints it as written, reads it again alike and runs it in Preview as Core does", async () => {
		const doc = await read(body(sourceDoc()));
		const read1 = calculations(doc);
		for (const [index, vector] of VECTORS.vectors.entries()) {
			const result = Object.values(doc.fields).find(
				({ id }) => id === `result_${index}`,
			);
			if (result?.kind !== "hidden" || result.calculate === undefined)
				throw Error(`result_${index} holds no calculate.`);
			const ctx = slotContext(
				doc,
				{ entity: "field", uuid: result.uuid, slot: "calculate" },
				new Map(),
			);
			if (ctx === undefined) throw Error(`result_${index} has no slot.`);
			expect(
				coreNumericOrdering(condition(result.calculate), ctx),
				vector.source,
			).toBe(vector.numericOrdering);
		}

		// Nova's print is the source as Core parses it: the reader compares
		// the two trees, so a redundant parenthesis is the one difference.
		const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
		const emission = formExpressionEmission(doc, formUuid, undefined, {});
		for (const [index, vector] of VECTORS.vectors.entries()) {
			const result = Object.values(doc.fields).find(
				({ id }) => id === `result_${index}`,
			);
			if (result?.kind !== "hidden" || result.calculate === undefined)
				throw Error(`result_${index} holds no calculate.`);
			const printed = serializeWire(
				emission.lower(result.calculate, {
					entity: "field",
					uuid: result.uuid,
					slot: "calculate",
				}),
				{ target: "xform", constraint: false },
			).text;
			expect(sourceFormExpression(printed), vector.source).toBe(
				sourceFormExpression(`if(${vector.source}, 'true', 'false')`),
			);
		}
		const republished = body(doc, []);
		expect(calculations(await read(republished))).toEqual(read1);

		const input = buildEngineInput(doc, formUuid, null);
		if (input === undefined) throw Error("The form cannot open in Preview.");
		const engine = new FormEngine(input);
		for (const [id, answer] of Object.entries(VECTORS.answers))
			if (answer.value !== undefined)
				engine.setValue(`/data/${id}`, answer.value);
		expect(
			VECTORS.vectors.map(
				(_, index) => engine.getState(`/data/result_${index}`).value,
			),
		).toEqual(VECTORS.vectors.map(({ core }) => core));
	});

	it.each(VECTORS.refused)(
		"still refuses a clock in the ordering $source",
		async ({ source }) => {
			const answer = readHqApp(await inputFor(body(sourceDoc(1), [source])), {
				claims: "full",
			});
			expect(answer.kind).toBe("account");
			if (answer.kind === "read") return;
			expect(answer.findings.map(({ code }) => code)).toEqual([
				"expressions-and-data/or-with-a-time-on-either-side-a-time-answer-property-or-string",
			]);
		},
	);

	it("keeps a missing answer visible beside a quoted timestamp", async () => {
		const source = "/data/absent > '2020-01-01T10:00:00.1234'";
		const answer = readHqApp(await inputFor(body(sourceDoc(1), [source])), {
			claims: "full",
		});
		expect(answer.kind).toBe("account");
		if (answer.kind === "read") return;
		expect(
			answer.findings.map(({ code, detail }) => [code, detail?.reason]),
		).toEqual([
			[
				"expressions-and-data/an-expression-core-cannot-evaluate-as-its-author-meant",
				"parse:unknown-field",
			],
		]);
	});
});
