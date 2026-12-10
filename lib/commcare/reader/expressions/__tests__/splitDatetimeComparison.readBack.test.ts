/**
 * A date and time compared with a date, read again after Nova splits the
 * date-and-time question it reads.
 *
 * Contract: a form comparison of a date and time with a date that CommCare
 * HQ's source holds (an ordering Core answers by each side's day,
 * `XPathCmpExpr.evalRaw` through `FunctionUtils.toNumeric`, and an equality
 * Core answers by each side's ISO day, `XPathEqExpr.testEquality` through
 * `FunctionUtils.toString`) reads to the same tree when the question it
 * reads is a Hidden Value joining a date and a time (`datetimeSplit.ts`),
 * whose `date()` Core holds as a Date. A reading never stops on it.
 *
 * Plausible failure: the reader binding a slot over a document that does not
 * yet hold the Hidden Value's own calculation, so the Hidden Value's type is
 * unknown there: the ordering then loses Core's own ordering and the checker
 * refuses it as a date against a date and time, and `date()` of it gains a
 * device reading the document never held.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { serializeXmlValue } from "@/lib/commcare/serializeXml";
import { planDatetimeSplit } from "@/lib/doc/datetimeSplit";
import { applyMutations } from "@/lib/doc/mutations";
import type { BlueprintDoc } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../caseManagement/__tests__/heldReading";

const SOURCES = [
	"/data/started_at > today()",
	"today() < /data/started_at",
	"/data/started_at >= /data/visit_day",
	"/data/started_at > date('2020-01-01')",
	"date(/data/started_at) = today()",
	"/data/started_at = /data/visit_day",
] as const;

/** The placeholder each result's calculate is exported with, replaced by
 *  the source as an HQ author writes it. */
const placeholder = (index: number) => 4_243_000 + index;

const label = (text: string) => ({ parts: [{ kind: "text" as const, text }] });

/** A survey asking a date and time and a date, with one result per source. */
function sourceBody(): Record<string, unknown> {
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
								kind: "datetime",
								id: "started_at",
								label: label("Started"),
							}),
							f({ kind: "date", id: "visit_day", label: label("Visit day") }),
							...SOURCES.map((_, index) =>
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
	return exportedBody(doc, {
		xml: (xml) =>
			SOURCES.reduce(
				(written, source, index) =>
					written.replace(
						`calculate="${placeholder(index)}"`,
						() =>
							`calculate="${serializeXmlValue(`if(${source}, 'after', 'not after')`, true)}"`,
					),
				xml,
			),
	});
}

async function read(body: Record<string, unknown>): Promise<BlueprintDoc> {
	const answer = readHqApp(await inputFor(body), { claims: "full" });
	if (answer.kind !== "read")
		throw Error(
			answer.findings
				.map(({ code, detail }) => `${code} ${detail?.reason ?? ""}`)
				.join(", "),
		);
	return answer.draft.doc;
}

/** Each result's calculate with field identities written as field ids, so
 *  two readings compare by what they read. */
function calculations(doc: BlueprintDoc): readonly unknown[] {
	const ids = new Map(
		Object.values(doc.fields).map((field) => [field.uuid, field.id]),
	);
	return SOURCES.map((_, index) => {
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

describe("a date and time compared with a date, after its question is split", () => {
	it("reads each comparison over the Hidden Value joining a date and a time as the split document holds it", async () => {
		const reading = await read(sourceBody());
		const started = Object.values(reading.fields).find(
			({ id }) => id === "started_at",
		);
		if (started === undefined) throw Error("The reading holds started_at.");
		const plan = planDatetimeSplit(reading, started.uuid);
		if (!plan.ok) throw Error(plan.message);
		const split = produce(reading, (draft) => {
			applyMutations(draft, plan.mutations);
		});
		expect(
			Object.values(split.fields).find(({ id }) => id === "started_at")?.kind,
		).toBe("hidden");
		// The orderings are Core's own, by each side's day; the equalities
		// compare days as Core's text of a Date does.
		const held = calculations(split);
		expect(
			held.map(
				(tree) =>
					(tree as { cond: { deviceNumeric?: true } }).cond.deviceNumeric ===
					true,
			),
		).toEqual([true, true, true, true, false, false]);
		expect(await read(exportedBody(split)).then(calculations)).toEqual(held);
	});
});
