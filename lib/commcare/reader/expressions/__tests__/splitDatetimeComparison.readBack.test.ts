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
import { type Expression, literal, term } from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import { coreNumericOrdering } from "@/lib/domain/expression/typeChecker";
import { wireTable } from "../../../lookup/__tests__/lookupWireCorpus";
import { lookupWireNaming } from "../../../lookup/naming";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../caseManagement/__tests__/heldReading";
import { readHqApp as readHqAppOverTables } from "../../index";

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
		// The orderings are Core's own, by each side's day, over the split
		// document's types; the equalities compare days as Core's text of a
		// Date does.
		const held = calculations(split);
		expect(
			SOURCES.map((_, index) => {
				const result = Object.values(split.fields).find(
					({ id }) => id === `result_${index}`,
				);
				if (result?.kind !== "hidden" || result.calculate?.kind !== "if")
					throw Error(`result_${index} holds no if().`);
				const ctx = slotContext(
					split,
					{ entity: "field", uuid: result.uuid, slot: "calculate" },
					new Map(),
				);
				if (ctx === undefined) throw Error(`result_${index} has no slot.`);
				return coreNumericOrdering(result.calculate.cond as Expression, ctx);
			}),
		).toEqual([true, true, true, true, false, false]);
		expect(await read(exportedBody(split)).then(calculations)).toEqual(held);
	});
});

describe("a choice query ordering a date and time against a date, after its question is split", () => {
	// A choice query's rows bind before the form's other slots (each row's
	// label and value resolve in their row), so the failure this catches is
	// the rows bound over a document that does not yet hold the Hidden
	// Value's own calculation: the ordering then loses Core's own ordering
	// and reads back as a refusal or a different tree.
	const table = wireTable("zones", [
		{ name: "code", type: "text" },
		{ name: "label", type: "text" },
		{ name: "opens", type: "date" },
	]);
	const nodeset = "instance(&apos;zones&apos;)/zones_list/zones";
	const FILTERS = [
		"string-length(label) &gt; 2 and /data/started_at &gt; today()",
		"string-length(label) &gt; 2 and opens &lt;= /data/started_at",
	] as const;

	function survey(): BlueprintDoc {
		return buildDoc({
			modules: [
				{
					name: "Visit",
					forms: [
						{
							name: "Site",
							type: "survey",
							fields: [
								f({
									kind: "datetime",
									id: "started_at",
									label: label("Started"),
								}),
								...FILTERS.map((_, index) =>
									f({
										kind: "single_select",
										id: `site_${index}`,
										label: label("Site"),
										optionsSource: {
											kind: "lookup",
											tableId: table.id,
											valueColumnId: table.columns[0].id,
											labelColumnId: table.columns[1].id,
										},
									}),
								),
							],
						},
					],
				},
			],
		});
	}

	async function readOver(
		body: Record<string, unknown>,
	): Promise<BlueprintDoc> {
		const answer = readHqAppOverTables(
			await inputFor(body, {
				lookup: {
					definitions: new Map([[table.id, table]]),
					table: (name) =>
						name === table.tag
							? {
									tableId: table.id,
									column: (candidate) =>
										table.columns.find(
											(column) => column.wireName === candidate,
										)?.id,
								}
							: undefined,
				},
			}),
			{ claims: "full" },
		);
		if (answer.kind !== "read")
			throw Error(
				answer.findings
					.map(({ code, detail }) => `${code} ${detail?.reason ?? ""}`)
					.join(", "),
			);
		return answer.draft.doc;
	}

	const expand = { lookupNaming: lookupWireNaming([table]) };

	/** Each select's choice query with field identities written as field
	 *  ids, so two readings compare by what they read. */
	function queries(doc: BlueprintDoc): readonly unknown[] {
		const ids = new Map(
			Object.values(doc.fields).map((field) => [field.uuid, field.id]),
		);
		return FILTERS.map((_, index) => {
			const site = Object.values(doc.fields).find(
				({ id }) => id === `site_${index}`,
			);
			const source =
				site !== undefined && "optionsSource" in site
					? site.optionsSource
					: undefined;
			if (source?.kind !== "query")
				throw Error(`site_${index} holds no choice query.`);
			return JSON.parse(
				JSON.stringify(source.rows, (key, value) =>
					key === "uuid" && typeof value === "string"
						? (ids.get(value as never) ?? value)
						: value,
				),
			);
		});
	}

	it("reads each query's ordering over the Hidden Value joining a date and a time as the split document holds it", async () => {
		const reading = await readOver(
			exportedBody(survey(), {
				expand,
				xml: (xml) =>
					FILTERS.reduce((written, filter) => {
						if (!written.includes(`nodeset="${nodeset}"`))
							throw Error("The export holds no itemset over the zones table.");
						return written.replace(
							`nodeset="${nodeset}"`,
							() => `nodeset="${nodeset}[${filter}]"`,
						);
					}, xml),
			}),
		);
		const started = Object.values(reading.fields).find(
			({ id }) => id === "started_at",
		);
		if (started === undefined) throw Error("The reading holds started_at.");
		const plan = planDatetimeSplit(reading, started.uuid);
		if (!plan.ok) throw Error(plan.message);
		const split = produce(reading, (draft) => {
			applyMutations(draft, plan.mutations);
		});
		const held = queries(split);
		// Each ordering prints as the bare operator Core runs, as written.
		const exported = exportedBody(split, { expand });
		const xform = Object.values(
			exported._attachments as Record<string, string>,
		).join("\n");
		expect(xform).toContain("/data/started_at &gt; today()");
		expect(xform).toContain("opens &lt;= /data/started_at");
		expect(await readOver(exported).then(queries)).toEqual(held);
	});
});
